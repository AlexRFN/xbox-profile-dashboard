import asyncio
import logging
from datetime import UTC, datetime, timedelta

from config import GAME_NUMBERS_BATCH, PLAYTIME_BATCH, REFRESH_AFTER_DAYS, REFRESH_GAMES
from database import (
    can_make_requests,
    create_sync_log,
    get_game,
    mark_game_fetched,
    set_game_numbers,
    update_playtimes,
    update_sync_log,
)
from models import SyncResult
from xbox_api import get_game_numbers, get_playtimes

from .achievements import (
    _check_x360,
    _merge_modern_achievements,
    _merge_x360_achievements,
)
from .core import close_sync_log

log = logging.getLogger("xbox.sync")


def games_out_of_date(api_games: list[dict], changes: list[dict], db_snapshot: dict) -> list[dict]:
    """The unchanged games fetched longest ago, as changes. Xbox 360 games have no rarity that could change."""
    changed = {c["game"]["title_id"] for c in changes}
    limit = f"{datetime.now(UTC) - timedelta(days=REFRESH_AFTER_DAYS):%Y-%m-%d %H:%M:%S}"
    old = [
        (fetched, g)
        for g in api_games
        if g["title_id"] not in changed
        and not _check_x360(g.get("devices"))
        and (fetched := (db_snapshot.get(g["title_id"]) or {}).get("stats_last_fetched") or limit) < limit
    ]
    old.sort(key=lambda o: o[0])
    return [{"game": g, "sync_type": "full", "api_cost": 1, "reason": "out of date"} for _, g in old[:REFRESH_GAMES]]


def playtimes_to_ask(api_games: list[dict], changes: list[dict], db_snapshot: dict) -> list[str]:
    """The changed games, and in the room their last call has left those without a playtime, then the last played."""
    changed = [c["game"]["title_id"] for c in changes]
    room = -len(changed) % PLAYTIME_BATCH if changed else PLAYTIME_BATCH
    others = [g for g in api_games if g["title_id"] not in set(changed)]
    others.sort(key=lambda g: g.get("last_played") or "", reverse=True)
    others.sort(key=lambda g: bool((db_snapshot.get(g["title_id"]) or {}).get("minutes_played")))
    return changed + [g["title_id"] for g in others[:room]]


async def sync_playtimes(title_ids: list[str]) -> tuple[set[str], int]:
    """Fetch and store playtimes, a hundred games a call. Returns (the games asked for with success, api_calls)."""
    done: set[str] = set()
    api_calls = 0
    for i in range(0, len(title_ids), PLAYTIME_BATCH):
        part = title_ids[i : i + PLAYTIME_BATCH]
        try:
            await update_playtimes(await get_playtimes(part))
        except Exception as e:
            log.error("Playtimes failed after %d of %d games: %s", len(done), len(title_ids), e, exc_info=True)
            break
        api_calls += 1
        done.update(part)
    return done, api_calls


async def sync_game_numbers(title_ids: list[str]) -> int:
    """The games' own statistics. An extra: without them a game is still up to date. Returns the API calls."""
    api_calls = 0
    for i in range(0, len(title_ids), GAME_NUMBERS_BATCH):
        try:
            await set_game_numbers(await get_game_numbers(title_ids[i : i + GAME_NUMBERS_BATCH]))
        except Exception as e:
            log.warning("Game numbers not fetched from game %d of %d on: %s", i + 1, len(title_ids), e)
            break
        api_calls += 1
    return api_calls


async def sync_game_details(title_id: str, devices=None, playtimes: set[str] | None = None) -> SyncResult:
    """`playtimes`: the games whose playtime this sync has fetched already. Without it, it is fetched here."""
    if devices is not None:
        is_x360 = _check_x360(devices)
    else:
        game = await get_game(title_id)
        is_x360 = _check_x360(game.get("devices", "[]")) if game else False
    needed_calls = 3 if playtimes is None else 1
    log.info("sync_game_details(%s) — x360=%s, need %d calls", title_id, is_x360, needed_calls)

    if not can_make_requests(needed_calls):
        log.warning("sync_game_details(%s) — not enough budget", title_id)
        return SyncResult(
            success=False,
            message="Not enough API budget. Try again later.",
        )

    sync_id = await create_sync_log("game_details", title_id)
    api_calls = 0
    errors = []

    async def _fetch_stats():
        if playtimes is None:
            await update_playtimes(await get_playtimes([title_id]))
            return 1 + await sync_game_numbers([title_id])
        if title_id not in playtimes:
            raise RuntimeError("playtime not fetched")
        return 0

    async def _fetch_achievements():
        if is_x360:
            ach_count, ach_api = await _merge_x360_achievements(title_id)
        else:
            ach_count, ach_api = await _merge_modern_achievements(title_id)
        log.debug("%s: %d achievements merged (%d API calls)", title_id, ach_count, ach_api)
        return ach_api

    # Run stats and achievements in parallel — they hit different endpoints and are independent.
    # return_exceptions=True lets one failure not cancel the other.
    try:
        results = await asyncio.gather(
            _fetch_stats(),
            _fetch_achievements(),
            return_exceptions=True,
        )
    except asyncio.CancelledError:  # stream closed, or the time for one game is up
        await close_sync_log(sync_id)
        raise
    for i, result in enumerate(results):
        label = "Stats" if i == 0 else "Achievements"
        if isinstance(result, Exception):
            log.error("%s: %s fetch failed: %s", title_id, label.lower(), result, exc_info=result)
            errors.append(f"{label}: {result}")
        else:
            api_calls += result  # type: ignore[operator]

    status = "success" if not errors else "partial"
    msg = f"Fetched details ({api_calls} API calls)."
    if errors:
        msg += " Errors: " + "; ".join(errors)

    if not errors:
        await mark_game_fetched(title_id)

    await update_sync_log(
        sync_id, status, api_calls_used=api_calls, error_message="; ".join(errors) if errors else None
    )
    log.info("sync_game_details(%s) — %s (%d API calls)", title_id, status, api_calls)
    return SyncResult(
        success=len(errors) == 0,
        message=msg,
        api_calls_used=api_calls,
    )


def keep_progress(api_games: list[dict], db_snapshot: dict) -> None:
    """Put back what Xbox has lost. Call it before the games are stored or compared.

    For minutes at a time its list says 0 gamerscore, 0 achievements and not Mythic for every game (seen on
    2026-12-31). Stored, that emptied the library, and every game was due again. Nothing is ever un-earned.
    """
    lost = 0
    for game in api_games:
        known = db_snapshot.get(game["title_id"])
        if not known or game.get("current_gamerscore") or game.get("current_achievements"):
            continue
        if known["current_gamerscore"] or known["current_achievements"]:
            for field in ("current_gamerscore", "current_achievements", "progress_percentage", "is_mythic"):
                game[field] = known[field]
            lost += 1
    if lost:
        log.warning("Xbox gave no progress for %d games that have some: kept ours", lost)


def detect_changed_games(api_games: list[dict], db_snapshot: dict) -> list[dict]:
    """Compare API game data against a pre-upsert DB snapshot to decide what needs syncing.

    The snapshot is taken BEFORE upserting so we can diff the API response against
    the previous state. After upsert the DB would match the API, making diff useless.
    """
    changes = []
    skipped = 0

    FIELDS = [
        ("current_gamerscore", None),
        ("total_gamerscore", None),
        ("current_achievements", None),
        # Skip total_achievements if API returns 0 — API quirk, not a real change
        ("total_achievements", lambda api_val, _db_val: api_val == 0),
        # progress_percentage is omitted: it's derived from current/total achievements
        # (which are already watched above) and the title history API returns 0 for all
        # Xbox 360 games, causing perpetual false-positive syncs after recalc writes
        # the correct calculated value to the DB.
    ]

    for game in api_games:
        tid = game["title_id"]
        db = db_snapshot.get(tid)

        if db is None:
            changes.append({"game": game, "sync_type": "full", "api_cost": 1, "reason": "new game"})
            continue

        if db["stats_last_fetched"] is None:
            changes.append({"game": game, "sync_type": "full", "api_cost": 1, "reason": "never fetched"})
            continue

        diffs = []
        for field, ignore_fn in FIELDS:
            api_val = game.get(field) or 0
            db_val = db.get(field) or 0
            if api_val != db_val:
                if ignore_fn and ignore_fn(api_val, db_val):
                    continue
                diffs.append(f"{field}: {db_val}->{api_val}")

        if diffs:
            changes.append(
                {
                    "game": game,
                    "sync_type": "full",
                    "api_cost": 1,
                    "reason": ", ".join(diffs),
                }
            )
            continue

        if game.get("last_played") != db["last_played"]:
            changes.append({"game": game, "sync_type": "stats_only", "api_cost": 0, "reason": "last_played changed"})
            continue

        # Catch games played after our last detail fetch even when numeric stats haven't
        # changed yet (e.g., launched but no achievements earned since last sync).
        # Both are UTC; Xbox writes "2024-05-01T18:00:00.123Z", SQLite "2024-05-01 18:00:00".
        db_played = (db.get("last_played") or "")[:19].replace("T", " ")
        db_fetched = (db.get("stats_last_fetched") or "")[:19].replace("T", " ")
        if db_played and db_fetched and db_played > db_fetched:
            changes.append(
                {
                    "game": game,
                    "sync_type": "full",
                    "api_cost": 1,
                    "reason": f"played after last detail sync ({db_played} > {db_fetched})",
                }
            )
            continue

        skipped += 1

    changes.sort(key=lambda c: c["game"].get("last_played") or "", reverse=True)

    log.info("Change detection: %d changes, %d skipped, %d total", len(changes), skipped, len(api_games))
    return changes


async def sync_game_selective(title_id: str, sync_type: str, playtimes: set[str]) -> SyncResult:
    """What is left to do for a changed game once sync_playtimes() has run."""
    log.debug("sync_game_selective(%s, %s)", title_id, sync_type)
    if sync_type == "full":
        return await sync_game_details(title_id, playtimes=playtimes)
    if title_id not in playtimes:
        return SyncResult(success=False, message="Playtime not fetched.")
    await mark_game_fetched(title_id)
    return SyncResult(success=True, message="Playtime fetched.")
