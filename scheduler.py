"""Scheduled background sync using APScheduler.

Those that ask Xbox:
  1. Smart detail sync — the library and what changed in it, every 2 hours (variable API calls)
  2. Friends refresh — every 30 minutes (1 API call)

All jobs respect rate limits, skip if a user-triggered sync is running,
and only consume up to 50% of remaining budget.
"""

import asyncio
import logging
from datetime import UTC, datetime, timedelta

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.interval import IntervalTrigger

from config import (
    MIN_SYNC_BUDGET,
    SCHEDULED_GAME_BUDGET_CAP,
    SCHEDULED_GAME_BUDGET_PCT,
    SCHEDULED_SYNC_CONCURRENCY,
)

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
        upsert_games_bulk,
    )
    from sync import (
        backfill_game_art,
        detect_changed_games,
        fire_and_forget,
        fit_changes_to_budget,
        sync_game_selective,
        sync_guard,
    )
    from xbox_api import get_all_games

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
        await upsert_games_bulk(api_games)
        fire_and_forget(backfill_game_art(30))  # covers of new games

        # Detect what changed (comparing pre-upsert snapshot vs fresh API)
        changes = detect_changed_games(api_games, db_snapshot)
        if not changes:
            log.debug("Scheduled detail sync — no changes detected")
            return

        # Budget: use at most 30 calls or 50% of remaining (minus the 1 we just used)
        used_now = get_api_calls_last_hour()
        budget = min(SCHEDULED_GAME_BUDGET_CAP, int((get_rate_limit_budget() - used_now) * SCHEDULED_GAME_BUDGET_PCT))
        if budget < 2:
            log.info("Scheduled detail sync — budget too low after library scan")
            return

        batch, batch_cost = fit_changes_to_budget(changes, budget)
        log.info("Scheduled detail sync: %d/%d games, %d API calls budgeted", len(batch), len(changes), batch_cost)

        sem = asyncio.Semaphore(SCHEDULED_SYNC_CONCURRENCY)

        async def _run(change):
            async with sem:
                try:
                    result = await sync_game_selective(change["game"]["title_id"], change["sync_type"])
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
    """Friends refresh — cheap (1 API call), runs every 30 minutes."""
    from database import can_make_requests
    from sync import sync_friends, sync_guard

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
        # At every odd hour, not two hours after the start: the app is seldom open that long.
        trigger=IntervalTrigger(hours=2, start_date="2000-01-01 01:00:00"),
        id="detail_sync",
        name="Smart detail sync (2h)",
        replace_existing=True,
    )
    scheduler.add_job(
        scheduled_friends_sync,
        # The first a moment after the start: who is playing was known from the evening before.
        trigger=IntervalTrigger(minutes=30, start_date=datetime.now(UTC) + timedelta(seconds=20)),
        id="friends_sync",
        name="Friends refresh (30m)",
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
