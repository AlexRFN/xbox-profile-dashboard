"""Central configuration — all policy constants live here.

Import from this module instead of hardcoding values throughout the codebase.
To tune sync behaviour, rate limits, or cache lifetimes, change only this file.
"""

# ── Language ───────────────────────────────────────────────────────────────────
# Left to itself Xbox answers in the account's own language where a game has it, and in English elsewhere.
API_LANGUAGE = "en-US"

# ── Rate Limiting ──────────────────────────────────────────────────────────────
RATE_LIMIT_MAX = 150  # OpenXBL hard cap per hour, until a response header says otherwise
RATE_LIMIT_BUFFER = 5  # Calls never spent, as a safety margin
RATE_LIMIT_WINDOW = 3600  # Seconds; the count starts anew at every full hour

# ── Sync Policy ────────────────────────────────────────────────────────────────
UNIFIED_SYNC_CONCURRENCY = 5  # Parallel game syncs during user-triggered sync
SCHEDULED_SYNC_CONCURRENCY = 3  # Parallel game syncs during background scheduled sync
UNIFIED_GAME_BUDGET_PCT = 0.85  # Fraction of remaining budget for game details phase
SCHEDULED_GAME_BUDGET_PCT = 0.50  # Fraction of remaining budget for scheduled detail sync
SCHEDULED_GAME_BUDGET_CAP = 30  # Hard cap on API calls per scheduled detail sync run
MIN_SYNC_BUDGET = 5  # Minimum remaining calls required to start any sync
PLAYTIME_BATCH = 100  # Games whose playtime one call asks for: 5 s. All 517 took 29 s, and a request may take 30
NUMBERS_BATCH = 6  # With what the games count themselves in the same call. Xbox refuses twelve
NUMBERS_A_SYNC = 60  # Changed games that are asked for with it; the rest of a first sync gets its playtime only

# As few calls as possible: none while nobody uses the app, and none for what can't have changed.
IN_USE_MINUTES = 30  # since a page was last opened
DETAIL_SYNC_MINUTES = 30  # The library, for what has changed (1 call)
FRIENDS_SYNC_MINUTES = 15  # Who is online and what they play (1 call)
CAPTURES_LATE_HOURS = (
    3  # New captures come from playing, up to so long after it: asked for if one played since the last look
)
SCHEDULED_CAPTURE_CALLS = 3  # Pages of a hundred captures one scheduled run may read
REFRESH_AFTER_DAYS = 90  # A game nobody plays is fetched again after this: how rare its achievements are changes
REFRESH_GAMES = 10  # so many of them a day (1 call each)
PLAYTIME_DAYS = 30  # Games without a playtime: asked for it all together (1 call)
GAMEPASS_DAYS = 3  # Which games leave Game Pass (2 calls); Xbox changes the list twice a month
FRIENDS_PLAYTIME_DAYS = (
    30  # How long friends have played a game: asked for when its page is opened, after so long again
)
CALLS_KEPT_FOR_SYNC = 20  # An opened page asks for nothing when there are only so many left in the hour

# ── Image proxy warming ────────────────────────────────────────────────────────
# Proxy widths pre-encoded into the /img disk cache at sync time so first page
# views never pay the upstream-fetch + encode cost. Mirrors the template
# `thumb()` sizes for game art (48/80/120/160/200/240 → size * 2); the others are made from 960.
IMG_WARM_WIDTHS = (96, 160, 240, 320, 400, 480, 960)

# Achievement icons: the lists' width and the cards'. Xbox sends each as a picture of up to 4 MB and in no
# other size, so one download makes both, and a sync fetches this many of the newest unlocked ones.
ICON_WARM_WIDTHS = (96, 128)
ICON_WARM_DOWNLOADS = 100

# Widths a capture card asks for (macros.html capture_card: 160/240/754 → size * 2).
CAPTURE_WARM_WIDTHS = (320, 480, 1508)
# Captures with no copy on disk that one warming run may download (~0.5 MB each).
CAPTURE_WARM_DOWNLOADS = 50
# The viewer's copy (lightbox.js _LIGHTBOX_COPY_W) is made from the original, 5-10 MB: ready for the newest.
CAPTURE_VIEWER_WIDTH = 1920
CAPTURE_WARM_NEWEST = 60
THUMB_URL_CACHE_SIZE = 2048  # recent sources, shared across all requested widths

# ── Log file ───────────────────────────────────────────────────────────────────
LOG_FILE_BYTES = 1_000_000  # logs/app.log, beside the database, starts anew at this size
LOG_FILE_KEEP = 3  # older ones kept beside it
DIAG_MAX_BYTES = 64_000  # one report from the page (routers/diag.py)
SLOW_REQUEST_MS = 1000  # a request that took longer is written down
SLOW_PICTURES_S = 60  # those for pictures together, once in so many seconds

# ── Pagination ─────────────────────────────────────────────────────────────────
LIBRARY_PAGE_SIZE = 50
ACHIEVEMENTS_PAGE_SIZE = 60
CAPTURES_PAGE_SIZE = 50
TIMELINE_PAGE_SIZE = 50  # events; a page ends with a whole day
# How rare an achievement is: its name, below what share of players (%), and how it reads. Xbox itself knows
# only Common and Rare. Without a share it is common.
RARITY_STEPS = (
    ("legendary", 1, "Under 1%"),
    ("epic", 5, "1 to 5%"),
    ("rare", 10, "5 to 10%"),
    ("common", 101, "Over 10%"),
)
VERY_RARE_PCT = 1.0  # an achievement fewer players have than this gets a large timeline card
LIBRARY_EXPORT_LIMIT = 10_000


class CacheKey:
    """String constants for in-memory cache keys.

    Use these instead of bare string literals so typos are caught at import
    time and all invalidation sites stay in sync automatically.
    """

    CAPTURES_BY_GAME = "captures_by_game"
    DASHBOARD_STATS = "dashboard_stats"
    ACHIEVEMENT_STATS = "achievement_stats"
    PAGE_CONTEXT = "page_context"
    HEATMAP_ROLLING = "heatmap_rolling"
    HEATMAP_YEAR_RANGE = "heatmap_year_range"
    FRIENDS = "friends"
    GAMES_WITH_ACHIEVEMENTS = "games_with_achievements"
    TIMELINE_STATS = "timeline_stats"
    TIMELINE_MONTHS = "timeline_months"

    # Prefixes covering the dynamically-keyed entries below (heatmap_year/activity),
    # for use with _cache_invalidate_prefix. HEATMAP_PREFIX also matches
    # HEATMAP_ROLLING and HEATMAP_YEAR_RANGE by construction; TIMELINE_PREFIX
    # matches TIMELINE_STATS and the per-page-size timeline event entries.
    HEATMAP_PREFIX = "heatmap_"
    ACTIVITY_PREFIX = "activity_"
    TIMELINE_PREFIX = "timeline_"

    @staticmethod
    def timeline_events(per_page: int) -> str:
        return f"timeline_events_p1_{per_page}"

    @staticmethod
    def heatmap_year(year: int) -> str:
        return f"heatmap_{year}"

    @staticmethod
    def activity(year: int, month: int) -> str:
        return f"activity_{year}_{month}"
