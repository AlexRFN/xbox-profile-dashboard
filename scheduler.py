"""Scheduled background sync using APScheduler.

Those that ask Xbox do so only while the app is in use:
  1. Smart detail sync — the library, every 30 minutes (1 API call). More only for what has changed: a call for the
     playtimes, one for each changed game, one for new captures after playing; ten long untouched games once a day
  2. Friends refresh — every 15 minutes (1 API call, 1 more when one of them unlocked something)

All jobs respect rate limits, skip if a user-triggered sync is running,
and only consume up to 50% of remaining budget.
"""

import asyncio
import logging
from datetime import UTC, datetime, timedelta

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.interval import IntervalTrigger

from config import (
    CAPTURES_LATE_HOURS,
    DETAIL_SYNC_MINUTES,
    FRIENDS_SYNC_MINUTES,
    MIN_SYNC_BUDGET,
    PLAYTIME_BATCH,
    PLAYTIME_DAYS,
    SCHEDULED_CAPTURE_CALLS,
    SCHEDULED_GAME_BUDGET_CAP,
    SCHEDULED_GAME_BUDGET_PCT,
    SCHEDULED_SYNC_CONCURRENCY,
)
from helpers import in_use

log = logging.getLogger("xbox.scheduler")

scheduler = AsyncIOScheduler(timezone="UTC")


async def scheduled_detail_sync():
    """Smart detail sync — detects changed games and fetches only what's needed.

    Budget: min(30, 50% of remaining) API calls per run.
    """
    from database import (
        get_api_calls_last_hour,
        get_games_for_change_detection,
        get_rate_limit_budget,
        get_setting,
        upsert_games_bulk,
    )
    from sync import (
        backfill_game_art,
        detect_changed_games,
        done,
        due,
        fire_and_forget,
        fit_changes_to_budget,
        games_out_of_date,
        keep_progress,
        sync_game_selective,
        sync_guard,
        sync_leaving_gamepass,
        sync_new_captures,
        sync_playtimes,
    )
    from xbox_api import get_all_games

    if not in_use():
        return
    async with sync_guard("scheduled_detail") as acquired:
        if not acquired:
            log.debug("Skipping scheduled detail sync — another sync is in progress")
            return

        used = get_api_calls_last_hour()
        remaining = get_rate_limit_budget() - used

        # Need at least 1 call for library scan + 2 for one game detail
        if remaining < MIN_SYNC_BUDGET:
            log.info("Skipping scheduled detail sync — insufficient budget (%d remaining)", remaining)
            return

        # Fetch current library (1 API call)
        try:
            api_games = await get_all_games()
        except Exception as e:
            log.warning("Scheduled detail sync — library fetch failed: %s", e)
            return

        # Snapshot DB before upserting, then upsert library data so the games table stays
        # current. The upsert keeps changed games due until their details are fetched.
        db_snapshot = await get_games_for_change_detection()
        no_progress = keep_progress(api_games, db_snapshot)
        await upsert_games_bulk(api_games)
        fire_and_forget(backfill_game_art(30))  # covers of new games

        # Detect what changed (comparing pre-upsert snapshot vs fresh API)
        changes = detect_changed_games(api_games, db_snapshot, no_progress)
        if await due("rarity"):
            changes += games_out_of_date(api_games, changes, db_snapshot)
            await done("rarity")
        looked = datetime.fromisoformat(await get_setting("captures_looked_at") or "2000-01-01T00:00:00+00:00")
        since = f"{looked - timedelta(hours=CAPTURES_LATE_HOURS):%Y-%m-%dT%H:%M:%S}"
        if any((g.get("last_played") or "") > since for g in api_games):
            await sync_new_captures(SCHEDULED_CAPTURE_CALLS)
        await sync_leaving_gamepass()
        if await due("playtimes", PLAYTIME_DAYS):
            without = [g for g in api_games if not (db_snapshot.get(g["title_id"]) or {}).get("minutes_played")]
            without.sort(key=lambda g: g.get("last_played") or "", reverse=True)
            await sync_playtimes([g["title_id"] for g in without[:PLAYTIME_BATCH]], with_numbers=0)
            await done("playtimes")
        playtimes, _ = await sync_playtimes([c["game"]["title_id"] for c in changes])
        if not changes:
            log.debug("Scheduled detail sync — no changes detected")
            return

        # Budget: use at most 30 calls or 50% of what is left now
        used_now = get_api_calls_last_hour()
        budget = min(SCHEDULED_GAME_BUDGET_CAP, int((get_rate_limit_budget() - used_now) * SCHEDULED_GAME_BUDGET_PCT))
        batch, batch_cost = fit_changes_to_budget(changes, budget)
        log.info("Scheduled detail sync: %d/%d games, %d API calls budgeted", len(batch), len(changes), batch_cost)

        sem = asyncio.Semaphore(SCHEDULED_SYNC_CONCURRENCY)

        async def _run(change):
            async with sem:
                try:
                    result = await sync_game_selective(change["game"]["title_id"], change["sync_type"], playtimes)
                    return result.success
                except asyncio.CancelledError:
                    raise
                except Exception as e:
                    log.warning("Scheduled detail sync — %s failed: %s", change["game"]["name"], e)
                    return False

        results = await asyncio.gather(*[_run(c) for c in batch])
        fetched = sum(1 for r in results if r)
        log.info("Scheduled detail sync complete: %d/%d games updated", fetched, len(batch))


async def scheduled_friends_sync():
    """Friends refresh — cheap (1 API call)."""
    from database import can_make_requests
    from sync import sync_friends, sync_guard

    if not in_use():
        return
    async with sync_guard("scheduled_friends") as acquired:
        if not acquired:
            return
        if not can_make_requests():
            return

        try:
            count = await sync_friends()
            log.debug("Scheduled friends sync: %d friends", count)
        except Exception as e:
            log.warning("Scheduled friends sync failed: %s", e)


async def scheduled_db_optimize():
    """Run PRAGMA optimize to keep query planner stats fresh."""
    import database as db

    try:
        await db.run_optimize()
        log.debug("PRAGMA optimize completed")
    except Exception as e:
        log.warning("PRAGMA optimize failed: %s", e)


async def scheduled_backup():
    """One copy of the database a day. What was typed in after the last press on Sync was in none."""
    import database as db

    if not db.has_backup_of_today():
        await db.snapshot_db()


async def scheduled_capture_thumbs():
    """Make missing capture card thumbs. No Xbox API calls."""
    from sync import warm_capture_thumbs

    try:
        await warm_capture_thumbs()
    except asyncio.CancelledError:  # the app is closed: APScheduler logged it as a crash
        log.info("Capture thumbs: stopped, the app is closing")


def register_jobs():
    """Register all scheduled jobs. Called once during app startup."""
    scheduler.add_job(
        scheduled_detail_sync,
        # The first a moment after the start: the app is seldom open long.
        trigger=IntervalTrigger(minutes=DETAIL_SYNC_MINUTES, start_date=datetime.now(UTC) + timedelta(seconds=30)),
        id="detail_sync",
        name="Smart detail sync",
        replace_existing=True,
    )
    scheduler.add_job(
        scheduled_friends_sync,
        # The first a moment after the start: who is playing was known from the evening before.
        trigger=IntervalTrigger(minutes=FRIENDS_SYNC_MINUTES, start_date=datetime.now(UTC) + timedelta(seconds=20)),
        id="friends_sync",
        name="Friends refresh",
        replace_existing=True,
    )
    scheduler.add_job(
        scheduled_db_optimize,
        trigger=IntervalTrigger(hours=6),
        id="db_optimize",
        name="SQLite optimize (6h)",
        replace_existing=True,
    )
    scheduler.add_job(
        scheduled_backup,
        trigger=IntervalTrigger(hours=1, start_date=datetime.now(UTC) + timedelta(seconds=40)),
        id="backup",
        name="Backup of the day",
        replace_existing=True,
    )
    scheduler.add_job(
        scheduled_capture_thumbs,
        # First run a minute after start, once the first pages are open.
        trigger=IntervalTrigger(hours=6, start_date=datetime.now(UTC) + timedelta(minutes=1)),
        id="capture_thumbs",
        name="Capture thumbs (6h)",
        replace_existing=True,
    )
    log.info("Registered %d scheduled jobs", len(scheduler.get_jobs()))
