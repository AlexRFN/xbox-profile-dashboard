import asyncio
import json
import logging
import time
from collections.abc import Iterable, Sequence
from contextlib import aclosing
from datetime import UTC, datetime

from PIL import UnidentifiedImageError

from config import (
    CAPTURE_VIEWER_WIDTH,
    CAPTURE_WARM_DOWNLOADS,
    CAPTURE_WARM_NEWEST,
    CAPTURE_WARM_WIDTHS,
    ICON_WARM_DOWNLOADS,
    ICON_WARM_WIDTHS,
    IMG_WARM_WIDTHS,
)
from database import (
    can_make_requests,
    create_sync_log,
    get_api_calls_last_hour,
    get_capture_thumb_urls,
    get_existing_screenshot_ids,
    get_games_for_change_detection,
    get_games_with_art,
    get_newest_capture_urls,
    get_setting,
    get_unlocked_icon_urls,
    set_setting,
    update_sync_log,
    upsert_screenshots,
)
from xbox_api import RateLimitExceeded, get_screenshots

from .core import _guarded_sync, _json, close_sync_log, fire_and_forget

log = logging.getLogger("xbox.sync")


_WARM_QUIET = 3.0  # seconds without an image request before the next one is made
_warming: set[str] = set()  # what a run is on, or waits its turn, for
_one_run = asyncio.Lock()

# Settings: a run stopped before the end of the history ("1", or "" when none did), and the captures left out
# because their game is not in the library ({capture id: title id}).
_INCOMPLETE = "captures_incomplete"
_SKIPPED = "captures_skipped"


async def warm_pictures(name: str, todo: Iterable[tuple[str, Sequence[int]]], max_downloads: int) -> int:
    """Make the missing copies of `todo`, (address, widths) each, before anyone scrolls to them.

    Made on demand they compete with the scroll for the CPU, and the cards stay
    blank meanwhile. One picture at a time, and only while no page is loading
    images. Downloads come from Xbox's image servers, not the rate-limited API.
    """
    from routers import img

    if name in _warming:
        return 0
    _warming.add(name)
    made = downloads = 0
    try:
        async with _one_run:
            for url, widths in todo:
                if not await asyncio.to_thread(img.missing_warm_widths, url, widths):
                    continue
                while time.monotonic() - img.last_request_at < _WARM_QUIET:
                    await asyncio.sleep(1)
                try:
                    if not await asyncio.to_thread(img.warm_from_disk, url, widths):
                        if downloads >= max_downloads or await asyncio.to_thread(img.is_gone, url):
                            continue
                        downloads += 1
                        resp = await (await img._get_client()).get(url)
                        if resp.status_code != 200:
                            if resp.status_code in img.GONE_STATUS:
                                await asyncio.to_thread(img.mark_gone, url)
                            continue
                        await asyncio.to_thread(img.warm_thumbs, url, resp.content, widths)
                    made += 1
                except Exception as e:
                    if isinstance(e, UnidentifiedImageError):  # not a picture: don't download it again each run
                        await asyncio.to_thread(img.mark_gone, url)
                    log.debug("Warming %s failed for %s: %s", name, url, e)
                await asyncio.sleep(0.1)
    finally:
        _warming.discard(name)
    if made:
        log.info("Pictures warmed, %s: %d (%d downloaded)", name, made, downloads)
    return made


async def warm_capture_thumbs(max_downloads: int = CAPTURE_WARM_DOWNLOADS) -> int:
    """The small thumbs capture cards show, the viewer's copy of the newest, and before them the covers' sizes."""
    todo = [(g["display_image"], IMG_WARM_WIDTHS) for g in await get_games_with_art()]
    todo += [(url, CAPTURE_WARM_WIDTHS) for url in await get_capture_thumb_urls()]
    todo += [(url, (CAPTURE_VIEWER_WIDTH,)) for url in await get_newest_capture_urls(CAPTURE_WARM_NEWEST)]
    return await warm_pictures("covers and captures", todo, max_downloads)


async def warm_achievement_icons(max_downloads: int = ICON_WARM_DOWNLOADS) -> int:
    """The icons of unlocked achievements, the newest first. Those with no copy at all go before those with a small one."""
    from routers.img import missing_warm_widths

    urls = await get_unlocked_icon_urls()
    missing = await asyncio.to_thread(lambda: [(u, len(missing_warm_widths(u, ICON_WARM_WIDTHS))) for u in urls])
    todo = [(u, ICON_WARM_WIDTHS) for u, n in sorted(missing, key=lambda m: -m[1]) if n]
    return await warm_pictures("achievement icons", todo, max_downloads)


def sync_screenshots():
    """SSE stream for screenshot sync."""
    return _guarded_sync(
        _sync_screenshots_inner(),
        {
            "message": "A sync is already in progress. Please wait.",
            "total_screenshots": 0,
            "api_calls_used": 0,
        },
    )


async def sync_new_captures(max_api_calls: int) -> None:
    """The same without a page that listens, for the scheduler, which holds the lock."""
    async with aclosing(_sync_screenshots_inner(max_api_calls)) as steps:
        async for _ in steps:
            pass


async def _sync_screenshots_inner(max_api_calls: int = 0):
    """Inner screenshot sync logic. max_api_calls=0 means unlimited (rate-limit only)."""
    log.info("Screenshot sync started (budget=%s)", max_api_calls or "unlimited")
    sync_id = await create_sync_log("screenshots")
    try:
        async with aclosing(_screenshot_steps(sync_id, max_api_calls)) as steps:
            async for item in steps:
                yield item
    finally:
        await close_sync_log(sync_id)


async def _screenshot_steps(sync_id: int, max_api_calls: int):
    api_calls = 0
    count = 0
    page_num = 0
    caught_up = False
    complete = False
    started = datetime.now(UTC).isoformat()

    yield _json({"type": "phase", "phase": "captures", "message": "Fetching screenshots..."})

    try:
        existing_ids = await get_existing_screenshot_ids()
        log.info("Screenshot sync: %d existing screenshots in DB", len(existing_ids))

        # Captures of games that are not in the library can't be stored (foreign key). They count
        # as seen, like stored ones, until their game shows up.
        games = await get_games_for_change_detection()
        remembered = json.loads(await get_setting(_SKIPPED) or "{}")
        skipped = {cid: title for cid, title in remembered.items() if title not in games}

        # Older captures may be missing behind pages that are already stored: read to the end.
        # Also when never set: runs from before this mark left no trace of stopping early.
        # shortcut: starts over from the newest page, keep the continuation token if the whole
        # history ever needs more calls than one hour allows.
        to_the_end = await get_setting(_INCOMPLETE) != "" or len(skipped) < len(remembered)

        continuation = None
        while True:
            if not can_make_requests():
                log.warning("Screenshot sync: rate limit reached after %d pages", page_num)
                break

            if max_api_calls > 0 and api_calls >= max_api_calls:
                log.info("Screenshot sync: budget exhausted (%d calls)", api_calls)
                break

            values, next_token = await get_screenshots(continuation)
            api_calls += 1
            page_num += 1

            page_new = [
                v for v in values if v.get("screenshotId") not in existing_ids and v.get("screenshotId") not in skipped
            ]

            if page_num == 1 and len(values) > 0 and len(page_new) == len(values) and existing_ids:
                sample_api_id = values[0].get("screenshotId", "<missing>")
                sample_db_id = next(iter(existing_ids))
                log.warning(
                    "Screenshot sync: page 1 had 0 matches against %d existing IDs — "
                    "possible field mismatch (API id=%s, DB sample=%s)",
                    len(existing_ids),
                    sample_api_id,
                    sample_db_id,
                )

            if page_new:
                # Saved page by page, so a run that stops early keeps what it has. The mark goes
                # first: these captures would otherwise hide the older ones from the next run.
                await set_setting(_INCOMPLETE, "1")
                known = [v for v in page_new if str(v.get("titleId", "")) in games]
                if known:
                    count += await upsert_screenshots(known)
                if len(known) < len(page_new):
                    log.info(
                        "Screenshot sync: skipped %d captures of games not in the library", len(page_new) - len(known)
                    )
                    skipped |= {
                        v.get("screenshotId", ""): str(v.get("titleId", ""))
                        for v in page_new
                        if str(v.get("titleId", "")) not in games
                    }
                await set_setting(_SKIPPED, _json(skipped))

            yield _json(
                {
                    "type": "progress",
                    "phase": "captures",
                    "page": page_num,
                    "fetched": count,
                    "new": len(page_new),
                    "api_calls": api_calls,
                }
            )

            # API returns newest screenshots first. If an entire page contains no new items,
            # everything older is also already synced — stop paginating.
            if len(page_new) == 0 and len(values) > 0 and not to_the_end:
                log.info("Screenshot sync: caught up at page %d (all %d items already synced)", page_num, len(values))
                caught_up = complete = True
                break

            if not next_token or len(values) == 0:
                complete = True
                break
            continuation = next_token

        if complete:
            await set_setting(_SKIPPED, _json(skipped))
            await set_setting(_INCOMPLETE, "")
            await set_setting("captures_looked_at", started)

    except Exception as e:
        if isinstance(e, RateLimitExceeded):
            log.warning("Screenshot sync blocked by rate limit: %s", e)
            msg = str(e)
        else:
            log.error("Screenshot sync failed: %s", e, exc_info=True)
            msg = f"Failed: {e}"
        await update_sync_log(sync_id, "failed", games_updated=count, error_message=str(e), api_calls_used=api_calls)
        yield _json(
            {
                "type": "finished",
                "ok": False,
                "phase": "captures",
                "message": msg,
                "total_screenshots": count,
                "api_calls_used": api_calls,
            }
        )
        return

    if count > 0:
        msg = f"Synced {count} new screenshots ({api_calls} API calls)."
    elif caught_up:
        msg = f"Already up to date ({api_calls} API call)."
    else:
        msg = f"No new screenshots found ({api_calls} API calls)."
    if not complete:
        msg += " Stopped at the request limit, the next sync gets the rest."

    await update_sync_log(sync_id, "success" if complete else "partial", games_updated=count, api_calls_used=api_calls)
    log.info("Screenshot sync complete: %d new screenshots, %d API calls", count, api_calls)

    fire_and_forget(warm_capture_thumbs())  # without new ones too: the last run may have been cut short

    rate_used = get_api_calls_last_hour()
    yield _json(
        {
            "type": "finished",
            "phase": "captures",
            "message": msg,
            "total_screenshots": count,
            "api_calls_used": api_calls,
            "rate_used": rate_used,
        }
    )
