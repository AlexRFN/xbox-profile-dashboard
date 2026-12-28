import json
import logging
import os
import re
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from functools import lru_cache
from pathlib import Path
from urllib.parse import quote

import brotli
from fastapi import Request
from fastapi.responses import StreamingResponse
from fastapi.templating import Jinja2Templates
from jinja2 import FileSystemBytecodeCache
from markupsafe import Markup

import database as db
import xbox_api

log = logging.getLogger("xbox.helpers")
BASE_DIR = Path(__file__).parent

# Dev mode (uvicorn --reload + asset watcher) is signalled via XBOX_DEV.
_DEV_MODE = bool(os.environ.get("XBOX_DEV"))

_bytecode_dir = BASE_DIR / "data" / "jinja_cache"
_bytecode_dir.mkdir(parents=True, exist_ok=True)
_bytecode_cache = FileSystemBytecodeCache(str(_bytecode_dir))

templates = Jinja2Templates(directory=str(BASE_DIR / "templates"))
templates.env.bytecode_cache = _bytecode_cache
# auto_reload stats every template file on every render — only worth paying
# for in dev, where templates change under a running server.
templates.env.auto_reload = _DEV_MODE


# --- Asset bundling ---


def _build_bundle(files: list[str], out_path: Path, file_header: str) -> str:
    """Concatenate source files into a bundle, write the bundle + a pre-compressed
    Brotli companion (quality 11) alongside it, and return a versioned URL.

    The .br companion is served by PrecompressedStaticFiles when the client
    advertises `Accept-Encoding: br` — removes per-request Brotli CPU cost
    (BrotliMiddleware passes through when Content-Encoding is already set)
    and the max-quality setting gives smaller bytes than the middleware's
    default streaming-grade quality.
    """
    static_dir = BASE_DIR / "static"
    parts, max_mtime = [], 0
    for f in files:
        p = static_dir / f
        if p.exists():
            parts.append(file_header.format(f) + "\n" + p.read_text(encoding="utf-8"))
            max_mtime = max(max_mtime, int(p.stat().st_mtime))
    body = "\n".join(parts)
    url = f"/static/{out_path.relative_to(static_dir).as_posix()}?v={max_mtime}"
    br_path = out_path.with_suffix(out_path.suffix + ".br")

    # Skip the quality-11 Brotli pass (the expensive part of startup) when the
    # bundle content is byte-identical to what's already on disk.
    try:
        if br_path.exists() and out_path.read_text(encoding="utf-8") == body:
            log.info("Bundle unchanged, reusing: %s", url)
            return url
    except OSError:
        pass  # unreadable previous bundle — rebuild it

    out_path.write_text(body, encoding="utf-8")
    compressed = brotli.compress(body.encode("utf-8"), quality=11)
    br_path.write_bytes(compressed)
    # Match mtime so the .br and the original share a ctag — prevents the
    # server from holding a stale .br when the bundle is rebuilt.
    os.utime(br_path, (out_path.stat().st_atime, out_path.stat().st_mtime))
    log.info(
        "Bundle built: %s (%d files, %d bytes raw, %d bytes br)",
        url,
        len(parts),
        out_path.stat().st_size,
        br_path.stat().st_size,
    )
    return url


_CSS_FILES = [
    "css/tokens.css",
    "css/base.css",
    "css/layout.css",
    "css/animations.css",
    "css/library.css",
    "css/profile.css",
    "css/profile-hero.css",
    "css/profilecharts.css",
    "css/trophywall.css",
    "css/game-detail.css",
    "css/achievements.css",
    "css/timeline.css",
    "css/friends.css",
    "css/captures.css",
    "css/heatmap.css",
    "css/toast.css",
    "css/palette.css",
    "css/responsive.css",
    "css/overhaul.css",
    "css/labels.css",
    "css/liquid.css",
    "css/drop.css",
    "css/filterbar.css",
    "css/corners.css",
    "css/waiting.css",
    "css/vendor/lenis.css",
]
_bundle_url: str | None = None


def build_css_bundle() -> None:
    global _bundle_url
    _bundle_url = _build_bundle(_CSS_FILES, BASE_DIR / "static" / "css" / "bundle.css", "/* {} */")


def get_bundle_url() -> str | None:
    return _bundle_url


_JS_SRC_FILES = [
    "js/src/watch.js",
    "js/src/utils.js",
    "js/src/frame.js",
    "js/src/gamut.js",
    "js/src/liquid.js",
    "js/src/press.js",
    "js/src/hover.js",
    "js/src/unfold.js",
    "js/src/roll.js",
    "js/src/drop.js",
    "js/src/segmented.js",
    "js/src/morph.js",
    "js/src/pour.js",
    "js/src/materialize.js",
    "js/src/lift.js",
    "js/src/filterbar.js",
    "js/src/toast.js",
    "js/src/reveal.js",
    "js/src/animations.js",
    "js/src/trophywall.js",
    "js/src/infinite.js",
    "js/src/nav.js",
    "js/src/preload.js",
    "js/src/dive.js",
    "js/src/waiting.js",
    "js/src/charts.js",
    "js/src/profilecharts.js",
    "js/src/blurhash.js",
    "js/src/library.js",
    "js/src/tracking.js",
    "js/src/sync.js",
    "js/src/timeline.js",
    "js/src/datepicker.js",
    "js/src/heatmap.js",
    "js/src/captures.js",
    "js/src/zoom.js",
    "js/src/lightbox.js",
    "js/src/cmd-palette.js",
    "js/src/rehearse.js",
    "js/src/init.js",
]


def build_js_bundle() -> None:
    _build_bundle(_JS_SRC_FILES, BASE_DIR / "static" / "js" / "app.js", "// === {} ===")


_static_url_cache: dict[str, str] = {}


def static_url(path: str) -> str:
    """Return a versioned static URL using file mtime for cache-busting.
    e.g. static_url('css/base.css') → '/static/css/base.css?v=1708345600'
    Combined with the cache middleware this allows immutable caching with automatic invalidation.

    Memoized outside dev mode: it's called several times per page render and
    static mtimes only change on deploy (which restarts the process).
    """
    cached = _static_url_cache.get(path)
    if cached is not None:
        return cached
    try:
        mtime = int((BASE_DIR / "static" / path).stat().st_mtime)
    except OSError:
        return f"/static/{path}"  # missing file — don't cache, it may appear later
    url = f"/static/{path}?v={mtime}"
    if not _DEV_MODE:
        _static_url_cache[path] = url
    return url


# --- Jinja2 filters ---

# Captured once at startup — local timezone is stable for the lifetime of the process
_LOCAL_TZ = datetime.now(UTC).astimezone().tzinfo


@lru_cache(maxsize=4096)
def _parse_iso(iso_str: str) -> datetime | None:
    """Parse ISO datetime string, handling Z suffix. Returns local-time datetime.

    lru_cache because timeline rendering parses each event's timestamp once
    while grouping by month and again while batching same-day unlocks —
    datetimes are immutable, so sharing the parsed instance is safe.
    """
    if not iso_str:
        return None
    try:
        dt = datetime.fromisoformat(iso_str.replace("Z", "+00:00"))
        if not dt.tzinfo:
            dt = dt.replace(tzinfo=UTC)
        return dt.astimezone(_LOCAL_TZ)
    except (ValueError, TypeError):
        return None


def format_playtime(minutes):
    if not minutes:
        return None
    hours = minutes // 60
    mins = minutes % 60
    if hours > 0:
        return f"{hours:,}h {mins}m"
    return f"{mins}m"


def format_date(iso_str):
    dt = _parse_iso(iso_str)
    if dt:
        return dt.strftime("%b %d, %Y")
    if iso_str and len(iso_str) >= 10:
        return iso_str[:10]
    return iso_str if iso_str else None


def format_timeago(iso_str):
    if not iso_str:
        return "Never"
    dt = _parse_iso(iso_str)
    if not dt:
        return iso_str
    diff = datetime.now(UTC) - dt
    seconds = int(diff.total_seconds())
    if seconds < 60:
        return "just now"
    minutes = seconds // 60
    if minutes < 60:
        return f"{minutes}m ago"
    hours = minutes // 60
    if hours < 24:
        return f"{hours}h ago"
    days = hours // 24
    if days < 7:
        return f"{days}d ago"
    return dt.strftime("%b %d, %Y")


# Xbox words "last seen" in the account's own language, with the time at the end, where a
# card cuts it off: "Last seen 60d ago: Netflix", "Τελευταία εμφάνιση πριν από 60 ημ.: Netflix".
_LAST_SEEN = re.compile(r"\D*?(\d+)\s*(m|h|d|λ|ώρ|ημ)[\w.]*(?:\s+ago)?\s*(?::\s*(.+))?")
_SEEN_HOURS = {"m": 1 / 60, "λ": 1 / 60, "h": 1, "ώρ": 1, "d": 24, "ημ": 24}
_SEEN_UNITS = (("year", 365 * 24), ("month", 30 * 24), ("day", 24), ("hour", 1), ("minute", 1 / 60))


def last_seen(text):
    """'2 months ago · Netflix' from Xbox's own sentence; wording it doesn't know is left alone."""
    text = (text or "").replace("\u200d", "").strip()
    if text in ("", "Offline", "Εκτός σύνδεσης"):
        return "Offline"
    m = _LAST_SEEN.fullmatch(text)
    if not m:
        return text
    hours = int(m[1]) * _SEEN_HOURS[m[2]]
    unit, size = next((u for u in _SEEN_UNITS if hours >= u[1]), _SEEN_UNITS[-1])
    n = max(1, int(hours / size + 1e-6))
    return f"{n} {unit}{'' if n == 1 else 's'} ago" + (f" · {m[3]}" if m[3] else "")


def from_json(value):
    if isinstance(value, str):
        try:
            return json.loads(value)
        except (json.JSONDecodeError, TypeError):
            return []
    return value if value else []


_PLATFORMS = {
    "XboxSeries": "Xbox Series",
    "Scarlett": "Xbox Series",  # its codename, which presence still sends
    "XboxOne": "Xbox One",
    "Durango": "Xbox One",
    "Xbox360": "Xbox 360",
    "WindowsOneCore": "PC",
    "Win32": "PC",
}


def platform_name(device):
    """What people call it: the API sends one-word names and codenames."""
    return _PLATFORMS.get(device, device)


def thumb(url, size=240):
    """Resize Xbox-origin image URLs to the requested width.

    All Xbox CDN hosts route through `/img`, which re-encodes to WebP at the
    requested width and caches to disk. `store-images.s-microsoft.com` does
    support native `?w=&h=` resize, but proxying it too means game art is
    pre-warmable at sync time (`backfill_game_art`) and served same-origin
    from local disk — no cold CDN fetch on first page view. We pass
    `size * 2` for retina-quality source on standard 48-px icons.
    Anything else passes through unchanged.
    """
    if not url:
        return ""
    if "store-images.s-microsoft.com" in url or "images-eds-ssl.xboxlive.com" in url or ".media.xboxlive.com" in url:
        return f"/img?u={quote(url, safe='')}&w={size * 2}"
    return url


_BETWEEN_TAGS = re.compile(r">\s*\n\s*<")


def tight(html):
    """Drop the line breaks between tags: in a long list they were half of the page's nodes."""
    return Markup(_BETWEEN_TAGS.sub("><", str(html)))


def register_filters() -> None:
    """Attach Jinja2 filters and globals to the templates environment."""
    templates.env.filters["playtime"] = format_playtime
    templates.env.filters["shortdate"] = format_date
    templates.env.filters["fromjson"] = from_json
    templates.env.filters["timeago"] = format_timeago
    templates.env.filters["lastseen"] = last_seen
    templates.env.filters["thumb"] = thumb
    templates.env.filters["platform"] = platform_name
    templates.env.filters["tight"] = tight
    templates.env.globals["static_url"] = static_url
    templates.env.globals["css_bundle_url"] = get_bundle_url


# --- Shared helpers ---


def normalize_image_url(url: str) -> str:
    """Ensure Xbox image URLs use https://."""
    if not url:
        return ""
    if url.startswith("http://"):
        return "https://" + url[7:]
    if not url.startswith("https://") and not url.startswith("/"):
        return "https://" + url
    return url


def is_spa_nav(request: Request) -> bool:
    """True when the request is an htmx inner-main swap or history-restore XHR.

    Both cases want the SPA fragment from base.html, not a full-page render —
    so streaming routes fall back to a conventional TemplateResponse.
    """
    h = request.headers
    return h.get("hx-request") == "true" and (
        h.get("hx-target") == "main" or h.get("hx-history-restore-request") == "true"
    )


async def page_ctx(request: Request) -> dict:
    """Common template context for all full-page routes."""
    ctx = await db.get_page_context_data()
    ctx["gamertag"] = xbox_api.GAMERTAG
    ctx["rate_limit"] = db.get_rate_limit()
    ctx["is_spa_nav"] = is_spa_nav(request)
    return ctx


def stream_shell_response(
    request: Request,
    *,
    title: str,
    content_template: str,
    data_factory: Callable[[], Awaitable[dict]],
    body_class: str = "",
    head_extra: str = "",
    overlay_template: str | None = None,
    extra_scripts_template: str | None = None,
    status_code: int = 200,
) -> StreamingResponse:
    """Render a full page in three streamed phases to shave FCP.

    Phase 1 — yields _shell_head.html (DOCTYPE, <head>, open <body>). No DB
    work runs here, so the browser starts fetching CSS/JS preloads while the
    server does the DB round-trips.

    Phase 2 — awaits `data_factory()` for the full template context (expected
    to already include page_ctx keys: gamertag, gamerpic, rate_used, last_sync).
    The caller runs all DB queries in parallel inside the factory.

    Phase 3 — yields _shell_nav_open.html, the content template, and
    _shell_main_close.html with the awaited context. overlay_template and
    extra_scripts_template (if set) are rendered with the same ctx and
    injected into the shell close.

    `head_extra` is a pre-rendered string (no ctx access) flushed in phase 1.
    Use it for static preload/script tags that don't depend on DB data —
    e.g. `<script defer src="{static_url('js/vendor/confetti.browser.min.js')}"></script>`.

    Callers MUST check `is_spa_nav(request)` first and return a conventional
    TemplateResponse for SPA partials — streaming has no benefit on an inner
    #main fragment and would produce a broken shell.

    If the data factory raises, the head has already been flushed, so we can't
    redirect to an error page. The error is logged and the stream terminates;
    the browser sees a truncated document that the user can refresh.
    """
    head_template = templates.get_template("_shell_head.html")
    nav_template = templates.get_template("_shell_nav_open.html")
    content_tpl = templates.get_template(content_template)
    overlay_tpl = templates.get_template(overlay_template) if overlay_template else None
    scripts_tpl = templates.get_template(extra_scripts_template) if extra_scripts_template else None
    close_template = templates.get_template("_shell_main_close.html")

    async def generate() -> AsyncIterator[bytes]:
        # Phase 1: head (synchronous, no DB). Globals like static_url and
        # css_bundle_url are already registered on the Jinja env.
        head_ctx = {
            "request": request,
            "page_title": title,
            "body_class_html": body_class,
            "head_html": head_extra,
        }
        yield head_template.render(head_ctx).encode("utf-8")

        # Phase 2: DB work. Run inside try so we log any failure before the
        # generator unwinds — the head is already on the wire, so we can't
        # serve a proper 500 page, but we can at least record the failure.
        try:
            ctx = await data_factory()
        except Exception:
            log.exception("Stream data_factory failed for %s", request.url.path)
            yield b"<!-- stream: data fetch failed -->\n</body></html>"
            return

        # Phase 3: body. Overlay / extra_scripts templates (if provided) are
        # rendered with the same ctx so child-template blocks can reference
        # data like stats or static_url.
        ctx = {**ctx, "request": request}
        try:
            yield nav_template.render(ctx).encode("utf-8")
            yield content_tpl.render(ctx).encode("utf-8")
            close_ctx = {
                **ctx,
                "overlay_html": overlay_tpl.render(ctx) if overlay_tpl else "",
                "extra_scripts_html": scripts_tpl.render(ctx) if scripts_tpl else "",
            }
            yield close_template.render(close_ctx).encode("utf-8")
        except Exception:
            log.exception("Stream body render failed for %s", request.url.path)
            yield b"<!-- stream: body render failed -->\n</body></html>"

    return StreamingResponse(
        generate(),
        status_code=status_code,
        media_type="text/html; charset=utf-8",
    )


@dataclass
class LibraryFilters:
    """Shared filter params for library table, grid, and export routes."""

    q: str = ""
    status: str = ""
    completion: str = ""
    platform: str = ""
    gamepass: str = ""
    sort_by: str = "last_played"
    sort_dir: str = "desc"


def get_filters(
    q: str = "",
    status: str = "",
    completion: str = "",
    platform: str = "",
    gamepass: str = "",
    sort_by: str = "last_played",
    sort_dir: str = "desc",
) -> LibraryFilters:
    return LibraryFilters(
        q=q,
        status=status,
        completion=completion,
        platform=platform,
        gamepass=gamepass,
        sort_by=sort_by,
        sort_dir=sort_dir,
    )


def timeline_active_preset(date_from: str, date_to: str) -> str:
    """Match date_from/date_to to a preset range key for the quick-nav pills.

    Returns one of 'all', 'this-month', 'last-month', 'this-year', or ''
    (empty = a custom range that doesn't match a preset). Keeps parity with
    the client-side logic in setTimelineRange() so refresh/SPA-restore
    highlights the same pill the user originally clicked.
    """
    if not date_from and not date_to:
        return "all"
    today = date.today()
    today_s = today.isoformat()
    this_month_from = today.replace(day=1).isoformat()
    if date_from == this_month_from and date_to == today_s:
        return "this-month"
    last_month_end = today.replace(day=1) - timedelta(days=1)
    last_month_from = last_month_end.replace(day=1).isoformat()
    if date_from == last_month_from and date_to == last_month_end.isoformat():
        return "last-month"
    this_year_from = today.replace(month=1, day=1).isoformat()
    if date_from == this_year_from and date_to == today_s:
        return "this-year"
    return ""


def _batch_events(events: list[dict], threshold: int = 3) -> list[dict]:
    """Batch consecutive same-game same-day achievements into batch events.
    Achievements from the same game on the same calendar day with 3+ entries
    get collapsed into a single 'achievement_batch' event."""
    result = []
    i = 0
    while i < len(events):
        ev = events[i]
        if ev.get("event_type") != "achievement":
            result.append(ev)
            i += 1
            continue

        # Collect consecutive achievements from same game on same day
        dt = _parse_iso(ev.get("event_date", ""))
        day_str = dt.strftime("%Y-%m-%d") if dt else ""
        title_id = ev.get("title_id", "")
        batch = [ev]
        j = i + 1
        while j < len(events):
            nxt = events[j]
            if nxt.get("event_type") != "achievement" or nxt.get("title_id") != title_id:
                break
            ndt = _parse_iso(nxt.get("event_date", ""))
            nday = ndt.strftime("%Y-%m-%d") if ndt else ""
            if nday != day_str:
                break
            batch.append(nxt)
            j += 1

        if len(batch) >= threshold:
            batch_gs = sum(b.get("event_value") or 0 for b in batch)
            result.append(
                {
                    "event_type": "achievement_batch",
                    "event_date": ev.get("event_date"),
                    "game_name": ev.get("game_name", ""),
                    "game_image": ev.get("game_image", ""),
                    "title_id": title_id,
                    "batch_count": len(batch),
                    "batch_gamerscore": batch_gs,
                    "batch_events": batch,
                }
            )
            i = j
        else:
            for b in batch:
                result.append(b)
            i = j
    return result


# Public alias — same callable, no underscore prefix for cross-module imports.
batch_events = _batch_events


def group_events_by_month(events: list[dict], month_counts: dict | None = None) -> list[dict]:
    """Group timeline events by month/year with per-month stats and achievement batching.
    If month_counts is provided (from db.get_timeline_stats_and_months()), use real totals
    instead of page-subset counts.
    Returns [{label, month_key, events, event_count, achievement_count, completion_count,
              first_played_count, gamerscore}, ...]."""
    groups = []
    current_label = None
    current_key = None
    current_events = []
    for ev in events:
        dt = _parse_iso(ev.get("event_date", ""))
        label = dt.strftime("%B %Y") if dt else "Unknown"
        key = dt.strftime("%Y-%m") if dt else "unknown"
        if label != current_label:
            if current_events:
                groups.append({"label": current_label, "month_key": current_key, "events": current_events})
            current_label = label
            current_key = key
            current_events = []
        current_events.append(ev)
    if current_events:
        groups.append({"label": current_label, "month_key": current_key, "events": current_events})

    # Compute per-month stats and batch achievements
    for group in groups:
        evts = group["events"]
        key = group["month_key"]
        if month_counts and key in month_counts:
            mc = month_counts[key]
            group["achievement_count"] = mc["achievement_count"]
            group["completion_count"] = mc["completion_count"]
            group["first_played_count"] = mc["first_played_count"]
            group["gamerscore"] = mc["gamerscore"]
            group["event_count"] = mc["event_count"]
        else:
            group["achievement_count"] = sum(1 for e in evts if e.get("event_type") == "achievement")
            group["completion_count"] = sum(1 for e in evts if e.get("event_type") == "completion")
            group["first_played_count"] = sum(1 for e in evts if e.get("event_type") == "first_played")
            group["gamerscore"] = sum(e.get("event_value") or 0 for e in evts if e.get("event_type") == "achievement")
            group["event_count"] = len(evts)
        group["events"] = _batch_events(evts)

    return groups


def sse_response(async_gen):
    """Wrap an async generator as an SSE StreamingResponse."""

    async def generate():
        async for item in async_gen:
            yield f"data: {item}\n\n"

    return StreamingResponse(generate(), media_type="text/event-stream")


# --- Heatmap grid builder ---


def _heatmap_date_range(year: int | None, today: "date") -> tuple["date", "date", "date", "date"]:
    """Return (grid_start, grid_end, range_start, range_end) for the heatmap window."""
    if year is not None:
        jan1 = date(year, 1, 1)
        dec31 = date(year, 12, 31)
        start = jan1 - timedelta(days=(jan1.weekday() + 1) % 7)
        end = dec31 + timedelta(days=(5 - dec31.weekday()) % 7)
        return start, end, jan1, dec31
    current_sun = today - timedelta(days=(today.weekday() + 1) % 7)
    start = current_sun - timedelta(weeks=52)
    end = current_sun + timedelta(days=6)
    return start, end, start, today


def _quartile_level_fn(counts: dict) -> Callable[[int], int]:
    """Return a function mapping an achievement count to intensity level 0-4."""
    nonzero = sorted(c for c in counts.values() if c > 0)
    if nonzero:
        n = len(nonzero)
        q1 = nonzero[n // 4] if n >= 4 else nonzero[0]
        q2 = nonzero[n // 2]
        q3 = nonzero[3 * n // 4]
    else:
        q1 = q2 = q3 = 1

    def _level(c: int) -> int:
        if c == 0:
            return 0
        if c <= q1:
            return 1
        if c <= q2:
            return 2
        if c <= q3:
            return 3
        return 4

    return _level


def _compute_streaks(all_counts: list[int]) -> tuple[int, int]:
    """Return (current_streak, longest_streak) from an ordered list of daily counts."""
    longest = _running = 0
    for c in all_counts:
        if c > 0:
            _running += 1
            longest = max(longest, _running)
        else:
            _running = 0

    # Current streak: if today has no achievements yet, skip it (day is still in progress)
    reversed_counts = list(reversed(all_counts))
    if reversed_counts and reversed_counts[0] == 0:
        reversed_counts = reversed_counts[1:]
    current = 0
    for c in reversed_counts:
        if c > 0:
            current += 1
        else:
            break

    return current, longest


def build_heatmap_grid(heatmap_rows: list[dict], year: int | None = None) -> dict:
    """Build a week x 7-day grid from daily achievement counts.
    year=None: rolling 53 weeks ending at current week.
    year=int: calendar year Jan 1 - Dec 31."""
    today_date = date.today()
    start, end, range_start, range_end = _heatmap_date_range(year, today_date)
    num_weeks = (end - start).days // 7 + 1
    counts = {r["day"]: r["count"] for r in heatmap_rows}
    level = _quartile_level_fn(counts)

    grid = []
    months = []
    seen_months: set[tuple[int, int]] = set()
    total = 0
    all_counts = []

    for week_idx in range(num_weeks):
        week = []
        for dow in range(7):
            d = start + timedelta(weeks=week_idx, days=dow)
            ds = d.isoformat()
            c = counts.get(ds, 0)
            hidden = not (range_start <= d <= range_end) or d > today_date

            if hidden:
                week.append({"date": ds, "count": 0, "level": 0, "hidden": True})
            else:
                total += c
                week.append({"date": ds, "count": c, "level": level(c), "hidden": False})
                all_counts.append(c)
                month_key = (d.year, d.month)
                if month_key not in seen_months:
                    seen_months.add(month_key)
                    # The window can open on the last days of a month: with no room for its
                    # name, "Dec" and "Jan" were printed on top of each other.
                    if months and week_idx - months[-1]["col"] < 3:
                        months.pop()
                    months.append({"label": d.strftime("%b"), "col": week_idx})
        grid.append(week)

    streak_current, streak_longest = _compute_streaks(all_counts)
    return {
        "grid": grid,
        "months": months,
        "num_weeks": num_weeks,
        "total_achievements": total,
        "streak_current": streak_current,
        "streak_longest": streak_longest,
    }
