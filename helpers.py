import json
import logging
import math
import os
import re
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from functools import lru_cache
from itertools import count, groupby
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
from config import IN_USE_MINUTES, RARITY_STEPS, THUMB_URL_CACHE_SIZE, VERY_RARE_PCT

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
    parts = []
    for f in files:
        p = static_dir / f
        if p.exists():
            text = p.read_text(encoding="utf-8")
            # What a stylesheet names gets its version too: without one the font was asked for again on every
            # load, and the one preloaded (_shell_head.html) would have been another file.
            for name in re.findall(r"url\('/static/([^'?]+)'\)", text):
                text = text.replace(f"url('/static/{name}')", f"url('{static_url(name)}')")
            parts.append(file_header.format(f) + "\n" + text)
    body = "\n".join(parts)

    def url() -> str:  # its own time, not its parts': without one of them, or in another order, it is another file too
        return f"/static/{out_path.relative_to(static_dir).as_posix()}?v={int(out_path.stat().st_mtime)}"

    br_path = out_path.with_suffix(out_path.suffix + ".br")

    # Skip the quality-11 Brotli pass (the expensive part of startup) when the
    # bundle content is byte-identical to what's already on disk.
    try:
        if br_path.exists() and out_path.read_text(encoding="utf-8") == body:
            log.info("Bundle unchanged, reusing: %s", url())
            return url()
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
        url(),
        len(parts),
        out_path.stat().st_size,
        br_path.stat().st_size,
    )
    return url()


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
    "css/meter.css",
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
    "js/src/motion.js",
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
    "js/src/sight.js",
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
    "js/src/blur.js",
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
        return dt.astimezone()  # by the clock of that day: with today's offset, summer evenings were a day early
    except (ValueError, TypeError, OSError):  # OSError: Windows, before 1970
        return None


def format_game_number(number: dict) -> str:
    """A statistic of a game's own, as Xbox means it: {"value": "3723", "format": "Integer"} -> 3,723."""
    value, kind = str(number["value"]), number.get("format") or ""
    try:
        n = round(float(value), 2)
    except ValueError:  # "$100,250": the game wrote it out itself
        return value
    if kind.endswith("TimeSpan"):  # seconds
        return format_playtime(round(n / 60)) or "0m"
    return (f"{n:,.0f}" if n == int(n) else f"{n:,}") + "%" * (kind == "Percentage")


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
_LAST_SEEN = re.compile(r"\D*?(\d+)\s*(m|h|d|λ|ώρ|ημ)[\w.]*(?:\s+ago)?\s*(?::\s*(.*))?")
_SEEN_HOURS = {"m": 1 / 60, "λ": 1 / 60, "h": 1, "ώρ": 1, "d": 24, "ημ": 24}
_SEEN_UNITS = (("year", 365 * 24), ("month", 30 * 24), ("day", 24), ("hour", 1), ("minute", 1 / 60))
# Where somebody was who played nothing. Their console says so in its own language only for "offline".
_NOWHERE = {"", "home", "online", "xbox app", "microsoft store", "tv", "xbox"}


def last_seen(text):
    """(hours ago, what they did) from Xbox's own sentence; None for what it doesn't say."""
    m = _LAST_SEEN.fullmatch((text or "").replace("\u200d", "").strip())
    if not m:
        return None, None
    what = (m[3] or "").strip()
    return int(m[1]) * _SEEN_HOURS[m[2]], None if what.lower() in _NOWHERE else what


def hours_ago(hours):
    unit, size = next((u for u in _SEEN_UNITS if hours >= u[1]), _SEEN_UNITS[-1])
    n = max(1, int(hours / size + 1e-6))
    return f"{n} {unit}{'' if n == 1 else 's'} ago"


_SEEN_GROUPS = (
    (24, "Last 24 hours"),
    (7 * 24, "Last 7 days"),
    (30 * 24, "Last 30 days"),
    (365 * 24, "Last 12 months"),
    (float("inf"), "Longer ago"),
)


def friends_view(friends: list[dict], games: list[dict], me: dict, now: datetime | None = None) -> dict:
    """The Friends page: what is played now, everybody else by when they were last there, and the ranking.

    `me`: gamertag, gamerpic and gamerScore of whose page this is.
    """
    by_id = {str(g["title_id"]): g for g in games}
    by_name = {(g["name"] or "").lower(): g for g in games}
    # "4m ago" was true when Xbox said it: it has been longer since.
    updated = next((f["updatedAt"] for f in friends if f.get("updatedAt")), None)
    said = _parse_iso(updated) if updated else None
    since = max(0.0, ((now or datetime.now(UTC)) - said).total_seconds() / 3600) if said else 0.0

    playing: dict[str, dict] = {}
    groups: dict[str, list[dict]] = {name: [] for name in (*(g[1] for g in _SEEN_GROUPS), "Last seen not shared")}
    for f in friends:
        if f["presenceState"] == "Online" and f["presenceGame"]:
            game = by_id.get(f["presenceTitleId"]) or by_name.get(f["presenceGame"].lower())
            card = playing.setdefault(f["presenceTitleId"] or f["presenceGame"], {"game": game, "friends": []})
            card["name"] = game["name"] if game else f["presenceGame"]
            card["friends"].append(f)
        elif f["presenceState"] == "Online":
            groups[_SEEN_GROUPS[0][1]].append({"friend": f, "hours": 0, "ago": "Online", "online": True})
        else:
            hours, what = last_seen(f["presenceText"])
            row = {"friend": f, "hours": hours, "ago": None, "what": what, "game": by_name.get((what or "").lower())}
            if hours is not None:
                row["hours"] = hours + since
                row["ago"] = hours_ago(row["hours"])
            name = "Last seen not shared" if hours is None else next(g[1] for g in _SEEN_GROUPS if row["hours"] < g[0])
            groups[name].append(row)
    for rows in groups.values():
        rows.sort(key=lambda r: (r["hours"] or 0, -r["friend"]["gamerScore"]))

    return {
        # Games of yours first, then those with the most friends in them.
        "playing": sorted(playing.values(), key=lambda c: (not c["game"], -len(c["friends"]))),
        "groups": [{"name": name, "rows": rows} for name, rows in groups.items() if rows],
        "updated": updated,
        **ranking([*friends, {**me, "me": True}], "gamerScore"),
    }


def ranking(people: list[dict], by: str) -> dict:
    """Who has the most, and where the one with `me` stands."""
    everyone = sorted(people, key=lambda p: -p[by])
    top = everyone[0][by] or 1
    ranks = [{"rank": n + 1, "who": p, "share": round(p[by] / top * 100, 1)} for n, p in enumerate(everyone)]
    at = next(n for n, p in enumerate(everyone) if p.get("me"))
    return {
        # The first eight, or the first three and whoever is around you.
        "ranks": ranks[:8] if at < 7 else ranks[:3] + ranks[at - 2 : at + 3],
        "my_rank": at + 1,
        "ranked": len(everyone),
        "ahead": everyone[at - 1] if at else None,
        "to_pass": everyone[at - 1][by] - everyone[at][by] + 1 if at else 0,
    }


def friends_unlocks_view(unlocks: list[dict], friends: list[dict], games: list[dict], most: int = 6) -> list[dict]:
    """What friends unlocked last, a line for each friend and game: {friend, game (yours, or None), title, what,
    rarity (of the rarest), at}. `unlocks` come the newest first."""
    by_xuid = {f["xuid"]: f for f in friends}
    by_id = {str(g["title_id"]): g for g in games}
    together: dict[tuple, list[dict]] = {}
    for u in unlocks:
        if u["xuid"] in by_xuid:
            together.setdefault((u["xuid"], u["title_id"]), []).append(u)
    lines = []
    for (xuid, title_id), those in list(together.items())[:most]:
        # What a secret one is called can give the game away.
        name = next((u["name"] for u in those if not u["secret"]), None)
        more = len(those) - 1
        if name:
            what = f"{name} and {more} more" if more else name
        else:
            what = f"{more + 1} secret achievements" if more else "a secret achievement"
        lines.append(
            {
                "friend": by_xuid[xuid],
                "game": by_id.get(title_id),
                "title": those[0]["game"],
                "what": what,
                "rarity": min(u["rarity"] for u in those),
                "at": those[0]["at"],
            }
        )
    return lines


def rarity_step(pct):
    """Which of config.RARITY_STEPS a share of players (%) is in; rarity_step_sql() says the same of a row."""
    return next(name for name, below, _ in RARITY_STEPS if (pct or 100) < below)


def achievement_groups(achievements: list[dict], group: str, sort: str, in_game: bool = False) -> list[dict] | None:
    """[{key, step, rows}] of achievements in their order, or None: then they stand on their own.

    By the time they were unlocked, one game after another has a run of them: a group as well. On a game's own
    page (`in_game`) there are two, what is unlocked and what is not."""
    labels = {}
    if in_game:
        labels = {"unlocked": "Unlocked", "locked": "Still locked"}
        of = lambda a: "unlocked" if a["progress_state"] == "Achieved" else "locked"  # noqa: E731
    elif group == "rarity":
        labels = {name: label for name, _, label in RARITY_STEPS}
        of = lambda a: rarity_step(a["rarity_percentage"])  # noqa: E731
    elif group == "game" or (not group and sort in ("date_desc", "date_asc")):
        of = lambda a: a["title_id"]  # noqa: E731
    else:
        return None
    return [{"key": key, "step": labels.get(key), "rows": list(rows)} for key, rows in groupby(achievements, of)]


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


@lru_cache(maxsize=THUMB_URL_CACHE_SIZE)
def _quoted_image_url(url: str) -> str:
    # Each capture needs the same escaped source four times (src and three srcset entries).
    return quote(url, safe="")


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
        return f"/img?u={_quoted_image_url(url)}&w={size * 2}"
    return url


def on_disk(url: str, size: int) -> bool:
    """Whether `thumb(url, size)` is served at once, or has to be downloaded from Xbox first."""
    from routers.img import missing_warm_widths  # it imports nothing of ours, but routers/ imports this file

    return not missing_warm_widths(url, (size * 2,))


_BETWEEN_TAGS = re.compile(r">\s*\n\s*<")


def tight(html):
    """Drop the line breaks between tags: in a long list they were half of the page's nodes."""
    return Markup(_BETWEEN_TAGS.sub("><", str(html)))


def register_filters() -> None:
    """Attach Jinja2 filters and globals to the templates environment."""
    templates.env.filters["playtime"] = format_playtime
    templates.env.filters["game_number"] = format_game_number
    templates.env.filters["shortdate"] = format_date
    templates.env.filters["on_disk"] = on_disk
    templates.env.filters["fromjson"] = from_json
    templates.env.filters["rarity_step"] = rarity_step
    templates.env.filters["weekday"] = lambda day: f"{date.fromisoformat(day):%a}"
    templates.env.globals["RARITY_STEPS"] = RARITY_STEPS
    templates.env.filters["timeago"] = format_timeago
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


_page_opened_at = -math.inf


def in_use() -> bool:
    """Whether somebody has opened a page lately: nobody else needs anything from Xbox."""
    return time.monotonic() - _page_opened_at < IN_USE_MINUTES * 60


async def page_ctx(request: Request) -> dict:
    """Common template context for all full-page routes."""
    global _page_opened_at
    _page_opened_at = time.monotonic()
    ctx = await db.get_page_context_data()
    ctx["gamertag"] = xbox_api.GAMERTAG
    ctx["rate_used"] = db.get_api_calls_last_hour()  # not from the cache above: it kept an old count for 30 s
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


def group_events_by_day(events: list[dict]) -> list[dict]:
    """Timeline events (newest first) as [{day, date, cards}]: one card for each game played that day.

    A card holds the game, its `achievements` and their `gamerscore`, whether it was `started` that day,
    the `completion` event if it was finished, and the `star`: its rarest achievement, if hardly anybody
    has it. The last two make it a large card."""
    days: list[dict] = []
    for ev in events:
        if not days or days[-1]["day"] != ev["event_day"]:
            days.append({"day": ev["event_day"], "date": date.fromisoformat(ev["event_day"]), "cards": {}})
        day = days[-1]
        card = day["cards"].setdefault(
            ev["title_id"],
            {
                **{k: ev.get(k) for k in ("title_id", "game_name", "game_image", "game_blurhash")},
                "date": day["date"],
                "achievements": [],
                "gamerscore": 0,
                "started": False,
                "completion": None,
                "star": None,
            },
        )
        if ev["event_type"] == "completion":
            card["completion"] = ev
        elif ev["event_type"] == "first_played":
            card["started"] = True
        else:
            card["achievements"].append(ev)
            card["gamerscore"] += ev.get("event_value") or 0
            if 0 < (ev.get("rarity_pct") or 0) < min(VERY_RARE_PCT, (card["star"] or {}).get("rarity_pct", 100)):
                card["star"] = ev
    for day in days:
        day["cards"] = list(day["cards"].values())
    return days


def group_events_by_month(events: list[dict], month_counts: dict, summaries: dict) -> list[dict]:
    """[{label, month_key, days, summary, + that month's totals}], from `db.get_timeline_stats_and_months()`
    and `db.get_month_summaries()`: a page may hold only a part of a month."""
    months: list[dict] = []
    for day in group_events_by_day(events):
        key = day["day"][:7]
        if not months or months[-1]["month_key"] != key:
            label = day["date"].strftime("%B %Y")
            before = (day["date"].replace(day=1) - timedelta(days=1)).strftime("%B")
            summary = {"label": label, "before_label": before, **summaries.get(key, {})}
            months.append(
                {"label": label, "month_key": key, "days": [], "summary": summary, **month_counts.get(key, {})}
            )
        months[-1]["days"].append(day)
    return months


def group_captures(shots: list[dict], months: list[dict]) -> list[dict]:
    """[{month, label, count, games, runs}] in the order of `shots`, `count` and `games` from
    `db.get_capture_months()`; a run is what one game has in that month: {days, shots}."""
    totals = {m["month"]: m for m in months}
    at = count()  # which of the page it is: the first are fetched at once
    out = []
    for key, of_month in groupby(shots, lambda s: s["month"]):
        runs = []
        for _, run in groupby(of_month, lambda s: s["title_id"]):
            run = [{**s, "at": next(at)} for s in run]
            first, last = (date.fromisoformat(run[0][k]) for k in ("first_day", "last_day"))
            days = f"{last:%b} {last.day}" if first == last else f"{first:%b} {first.day} to {last.day}"
            runs.append({"days": days, "shots": run})
        out.append({**totals.get(key, {}), "month": key, "label": month_label(key), "runs": runs})
    return out


def month_label(key: str) -> str:
    return date.fromisoformat(key + "-01").strftime("%B %Y")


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
                    months.append({"label": d.strftime("%b"), "col": week_idx, "key": d.strftime("%Y-%m")})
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
