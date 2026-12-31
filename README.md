# Xbox Profile Dashboard

A self-hosted Xbox gaming dashboard built on the [OpenXBL API](https://www.openxbl.com/). It pulls your entire game library, achievements, screenshots, and friends list into a fast, searchable web interface with a WebGPU glass renderer, and a fully chronological timeline of your gaming history.

No React. No Node.js. Server-rendered HTML, htmx for SPA-like interactivity, and a single Python process.

## Features

- **Library** — searchable, sortable, filterable game table with filter chips, grid view and CSV/JSON export
- **Game Detail** — per-game achievement grid, hero image, and manual tracking (status, notes, rating, finish date)
- **Timeline** — chronological gaming history: one card per game per day, with unlocks, Mythic games and first-played events, beside a calendar that follows along
- **Achievements** — paginated achievement browser with rarity tiers (Common / Rare / Epic / Legendary)
- **Screenshots** — gallery of Xbox clips and captures grouped by game
- **Friends** — online presence status and gamerscore, sorted by activity
- **Activity heatmap** — GitHub-style calendar of your achievement unlocks, by month or year
- **Background sync** — while you use the app, APScheduler looks every 30 minutes for what changed in the library and every 15 minutes which friends are online. Everything else is asked for only when it can have changed: about 6 API calls an hour, and none while nobody uses the app
- **Installable** — as an app of its own (manifest)
- **WebGPU glass renderer** — physically-based glass panels with refraction, Fresnel and rim light, a slowly folding background in the colours of a game's cover, and covers that light the page around them; CSS acrylic fallback where WebGPU is unavailable or reduced motion is asked for; iOS 27-style Liquid Glass chrome that refracts the live page

## Quick Start

**Prerequisites:** Python 3.12+, a free [OpenXBL API key](https://www.openxbl.com/) (150 req/hour)

```bash
# 1. Install dependencies
pip install -r requirements.txt

# 2. Configure — only one variable is required
cp .env.example .env
# Edit .env and set OPENXBL_API_KEY=your_key_here

# 3. Start the server
uvicorn main:app --port 8000
```

**Windows:** double-click `start.bat` — it sets up its own Python environment (in `%LOCALAPPDATA%\xbox-dashboard\venv`), installs or updates deps when `requirements.txt` changes, starts the server, and opens the browser once it is ready. To edit the code, run `start.bat dev` instead: it restarts and rebuilds as files change.

Open http://localhost:8000. The SQLite database is created automatically on first run. Your XUID and gamertag are resolved from the API — no manual lookup needed.

> **Note:** `bundle.css` and `app.js` are built automatically on server startup. If the server fails to start (missing dependency, wrong Python version), these files won't exist and the UI will appear broken. Check the terminal for errors.

## Configuration

| Variable | Required | Description |
|----------|----------|-------------|
| `OPENXBL_API_KEY` | Yes | Free key from openxbl.com |
| `XBOX_GAMERTAG` | No | Override auto-resolved gamertag |
| `XBOX_XUID` | No | Override auto-resolved XUID |
| `XBOX_DEV` | No | Set to `1` to enable CSS/JS hot-rebuild during development |

All other behaviour (rate budgets, sync concurrency, pagination sizes) is configured in `config.py`.

## Pages

| Route | Description |
|-------|-------------|
| `/` | Profile — stats cards, charts, activity heatmap, recently completed |
| `/library` | Library — searchable/sortable table with filters, grid view, CSV/JSON export |
| `/game/{title_id}` | Game Detail — hero image, achievement grid, manual tracking form |
| `/timeline` | Timeline — chronological gaming history (unlocks, completions, first-played) |
| `/achievements` | Achievements — filterable, paginated browser with rarity tiers |
| `/captures` | Screenshots — gallery grouped by game |
| `/friends` | Friends — online presence and gamerscore |

## API Rate Limits

OpenXBL free tier: **150 requests/hour**. The app auto-detects your plan's limit from API response headers and keeps a 5-call safety buffer. Current usage is shown in the nav bar.

| Operation | API calls |
|-----------|-----------|
| Library scan (library + profile) | 2 |
| Per-game detail (stats + achievements + player progress) | 3 |
| Friends sync | 1 |

With a large library, per-game detail fetches are spread across multiple scheduler runs to stay within budget.

## Architecture

```mermaid
graph TD
    Browser["Browser\nhtmx · WebGPU · SSE"]

    subgraph Entry["Entry Point"]
        main["main.py\nFastAPI · Brotli · lifespan"]
    end

    subgraph Routers["Routers"]
        pages["pages.py"] 
        library["library.py"]
        game["game.py"]
        sync_r["sync_routes.py"]
        stats["stats.py"]
        captures["captures.py"]
        friends["friends.py"]
        img["img.py\nimage proxy · WebP · disk cache"]
        diag["diag.py\npage's own log"]
    end

    subgraph Logic["Business Logic"]
        helpers["helpers.py\nJinja2 · page_ctx · bundles"]
        sync["sync/\n6 modules"]
        scheduler["scheduler.py\nsync, backup, thumbnails"]
    end

    subgraph Data["Data Layer"]
        db["database/\n14 modules · SQLite WAL"]
        xbox["xbox_api.py\nOpenXBL v2"]
    end

    sqlite[("%LOCALAPPDATA%/xbox-dashboard/xbox.db")]
    imgcache[("%LOCALAPPDATA%/xbox-dashboard/img_cache\nWebP")]
    openxbl(["OpenXBL API\nxbl.io"])
    xboxcdn(["Xbox image CDN\nxboxlive.com"])

    Browser -->|HTTP| main
    main --> Routers
    pages & library & game & captures --> helpers
    helpers -->|TemplateResponse| Browser
    sync_r --> sync
    scheduler -.->|background| sync
    sync --> db & xbox
    helpers & stats --> db
    img -->|fetch once| xboxcdn
    img -->|WebP| Browser
    db --- sqlite
    img --- imgcache
    xbox --- openxbl
```

The app is a single FastAPI process. Routers handle HTTP — pages render Jinja2 templates, API routes return JSON or SSE streams. The `database/` layer is 14 domain-focused modules behind a clean async interface (`aiosqlite`, WAL mode). The `sync/` layer is 6 modules that orchestrate OpenXBL API calls, budget them against the rate limit, and upsert results without touching manual tracking fields. The `img.py` router is a same-origin image proxy: it fetches each Xbox CDN image once (hostname-allowlisted), resizes and re-encodes to WebP with Pillow, and serves it from `data/img_cache/` with immutable cache headers — so a 1.5 MB achievement PNG becomes a few-KB WebP and the browser never talks to xboxlive.com directly.

### Key Patterns

- **Repository pattern** — all database access through `database/` modules; import from `database`, not submodules
- **Service pattern** — sync orchestration in `sync/`; a single async mutex prevents concurrent syncs
- **Config-driven** — all policy constants (rate limits, concurrency, budget percentages, page sizes) in `config.py`
- **Upsert preserves manual data** — `status`, `notes`, `rating`, `finished_date` are never overwritten by sync
- **Change detection** — only games that differ from the last fetch are re-synced
- **TTL cache** — in-memory cache with coordinated invalidation on writes; all keys are constants in `CacheKey`

## Project Structure

```
├── main.py              # FastAPI app, lifespan, middleware, router includes
├── config.py            # All policy constants (rate limits, concurrency, page sizes)
├── helpers.py           # Jinja2 filters, page_ctx(), CSS/JS bundle builder
├── json_text.py         # Compact JSON text for the database and SSE (standard library)
├── xbox_api.py          # OpenXBL API client (httpx async, identity auto-resolve)
├── scheduler.py         # APScheduler background jobs
├── models.py            # Pydantic models (ApiError, TrackingUpdate, SyncResult)
├── charts.py            # Charts, drawn as SVG by the server
├── database/            # 14 async aiosqlite modules (import from `database`, not submodules)
│   ├── connection.py    # Global connection pool, PRAGMA tuning
│   ├── setup.py         # Schema creation and ALTER TABLE migrations
│   ├── games.py         # Upsert preserving manual tracking, game queries
│   ├── achievements.py  # Achievement upsert, pagination
│   ├── stats.py         # Dashboard stats, rarity breakdown (cached)
│   ├── timeline.py      # UNION ALL query (unlocks + completions + first-played)
│   └── ...              # heatmap, screenshots, friends, sync, rate_limit, cache, settings, validators
├── sync/                # 6 sync orchestration modules (import from `sync`, not submodules)
│   ├── core.py          # sync_guard mutex, budget fitting, fire_and_forget
│   ├── orchestrator.py  # Unified SSE sync (4 phases)
│   ├── games.py         # Library sync, per-game detail, change detection
│   └── ...              # achievements, profile, screenshots
├── routers/             # One FastAPI router per domain (incl. img.py CDN proxy)
├── templates/           # 37 Jinja2 templates (base, macros, pages, partials, _shell_* fragments)
└── static/
    ├── css/             # 27 source CSS files → bundle.css (built at startup)
    └── js/
        ├── src/             # 43 JS modules → app.js (built at startup)
        ├── glass-core.js    # Shared glass renderer core
        ├── glass-flow.js    # Page background in the colours of a game's cover
        ├── glass-light.js   # Covers light the page and glass around them (data-light)
        ├── glass-touch.js   # The light under the pointer
        ├── glass-webgpu.js  # WebGPU renderer (primary)
        └── vendor/          # Vendored libs (htmx, lenis, minisearch, hotkeys)
```

## Database Schema

Ten tables: `games`, `achievements`, `screenshots`, `friends`, `sync_log`, `sync_failures` (no longer used), `rate_limit_log`, `settings`, `timeline_events` (rebuilt from the others), `schema_migrations`.

**`games`** — `title_id` (PK), `name`, `display_image`, `devices` (JSON), `current/total_gamerscore`, `progress_percentage`, `minutes_played`, `last_played`, `is_gamepass`, `leaves_gamepass`, `numbers` (JSON: the game's own statistics), `store` (JSON: genre and studio), `friends_checked`, `is_mythic` (every achievement the game came with: that is what counts as finished), `blurhash`
Manual tracking (never overwritten by sync): `status` (unset/backlog/playing/finished/dropped), `notes`, `rating`, `finished_date`

**`achievements`** — `achievement_id` + `title_id` (composite PK), `name`, `gamerscore`, `progress_state` (Achieved/NotStarted/InProgress), `time_unlocked`, `rarity_category` (Common/Rare/Epic/Legendary), `rarity_percentage`, `is_secret`

**`screenshots`** — `content_id` (PK), `title_id`, `capture_date`, `download_uri`, `thumbnail_small_uri`, `thumbnail_large_uri`, `resolution_width/height`, `file_size`

**`friends`** — `xuid` (PK), `gamertag`, `display_pic`, `gamer_score`, `presence_state`, `presence_text`

To add a column: add an `ALTER TABLE` entry to the `MIGRATIONS` list in `database/setup.py`. `CREATE TABLE IF NOT EXISTS` will not add missing columns to existing tables.

## OpenXBL API Notes

**Useful endpoints:**
- `/titles/{xuid}` — full game list with achievements, Game Pass flag and `isMythic`
- `/achievements/player/{xuid}/{titleId}` — achievements with rarity, media, progress and `time_unlocked` (`/achievements/title/{titleId}` gives the same list)
- `POST /player/stats` — `MinutesPlayed` of a hundred games in one call, or what up to six games count themselves (kills, wins: the `Hero` group)
- `POST /player/stats` with several `xuids` — how long each friend has played a game, one call for all of them
- `/activity/feed` — what friends unlocked last
- `/marketplace/title/{titleId}` — genre and studio (its release date is the newest edition's)
- `/gamepass/leaving` and `POST /gamepass/products` — the games that leave Game Pass soon

**Gotchas:**
- `displayImage` URLs come back as `http://` — rewritten to `https://` on ingest
- `totalAchievements` can be `0` even when achievements exist — use `progressPercentage` instead
- `time_unlocked` is `"0001-01-01T00:00:00Z"` for locked achievements — use `valid_ts_sql()` to filter
- For minutes at a time `/titles` gives 0 gamerscore, 0 achievements and not Mythic for every game — `keep_progress()` keeps what is known
- There is no "first played" or "game started" endpoint — the app approximates it from the earliest achievement unlock

## Design

- **Fluent Design System** inspired (Xbox/Windows), with an Apple Liquid Glass material system
- **Xbox green:** `#00d26a`
- **Rarity:** Common (gray) · Rare (blue) · Epic (purple) · Legendary (amber)
- **Tracking status:** Unset (gray) · Backlog (blue) · Playing (green) · Finished (purple) · Dropped (red)
- **Theme:** one dark theme
- **Glass renderer:** WebGPU (`glass-webgpu.js`, CSS acrylic fallback) — convex-bezel refraction (IOR 1.5) and top rim light shared with the Liquid Glass layer, adaptive Gaussian blur pyramid, edge reflection, a slowly folding background
- **Liquid Glass chrome:** `static/js/src/liquid.js` — floating nav/controls refract the live DOM via SVG `backdrop-filter` displacement maps (Chromium), lit from the top with a dark inner edge, spring-driven motion and a search→palette morph. Other browsers get a CSS material

## Credits

The glass renderer's refraction model is adapted from [**liquid-dom**](https://github.com/AndrewPrifer/liquid-dom) by Andrew Prifer — specifically the displacement (`refract()` + slab projection), the adaptive separable-Gaussian blur pyramid, and the luma-gated edge reflection. The shader logic was re-derived and re-tuned for this project's quarter-resolution aurora backdrop and WebGPU pipeline (and reused for the DOM-refraction chrome layer's displacement maps) rather than copied verbatim. Thanks to Andrew for the reference implementation and the writeups (`ADAPTIVE_BLUR_PERF.md`, `ADAPTIVE_TINT.md`) in that repo.

## Testing

```bash
pip install pytest pytest-cov pytest-asyncio
python -m pytest
```

About 730 tests: the sync, change detection, the database, filters and routes, and the interface's motion and glass, whose real JavaScript runs in Node (tests that need it are skipped where Node is missing). `tests/test_perf_guards.py` holds on to what was won in speed.

```bash
# Smoke test against a running server
python scripts/smoke_test.py                  # defaults to http://localhost:8000
python scripts/smoke_test.py https://myhost   # against a remote host
python scripts/smoothness.py                  # tours the app in Chrome: fails on wasted animations, cards rendered out of sight, blank cards, lost clicks, work at rest
python scripts/smoothness.py captures         # one page only; --cost adds the work per frame
```

## Development

```bash
# CSS/JS hot-rebuild (watches the source CSS and JS files, rebuilds the bundles)
XBOX_DEV=1 uvicorn main:app --reload --port 8000

# Production, open to your network (see below)
uvicorn main:app --host 0.0.0.0 --port 8000
```

> **There is no login.** With `--host 0.0.0.0`, anyone on your network can read and change everything. Leave `--host` out to keep the app on this machine only. It answers to `localhost`, IP addresses and names of your network (`my-pc`, `my-pc.local`), not to a public domain.

**Windows:** `start.bat dev` does the same as the first command and opens the browser. Without `dev`, changes to the code show after a restart.

**The database** is `%LOCALAPPDATA%\xbox-dashboard\xbox.db` on Windows, outside this folder: OneDrive would upload it while it is in use. Elsewhere, in a download without Git and in a Git worktree it is `data/xbox.db`. One that is still in `data/` moves by itself at the next start; the old file stays as `data/xbox.db.before-move.bak`.

**Backups:** once a day, and again before each Sync, a copy goes to `data/` as a dated `.bak` file, the last seven kept. To go back to one:

1. Close the app.
2. Delete `xbox.db`, `xbox.db-wal` and `xbox.db-shm` where the database is. **All three:** a backup next to an old `-wal` counts as damaged.
3. Copy the `.bak` file there as `xbox.db`, and start the app.

For continuous backups there is a ready `litestream.yml` (local files, or any S3-compatible storage once you uncomment that section), but nothing runs it for you: install [Litestream](https://litestream.io) and start it yourself with `litestream replicate -config litestream.yml`.

If `--reload` misses changes across multiple files, delete `__pycache__/` and restart.

**How long the graphics card takes:** in the browser console, `localStorage.setItem('gpu-times', '1')` and reload. After some scrolling, `gpuTimes()` says the average and worst time of the background, the covers' light, the screen and the pointer's light. `localStorage.removeItem('gpu-times')` ends it. Slow frames are written to `%LOCALAPPDATA%\xbox-dashboard\logs\app.log` by themselves, with what they were spent on.

## Gotchas

**htmx tbody swaps** — Only `<tr>` elements are accepted in tbody replacements. SVG `<defs>` must live in the parent template, not the partial.

**Glass + animation** — Never wrap glass elements in an animated container. The parent's `transform` transition creates a compositor layer that breaks `backdrop-filter` on children. Animate each glass element individually.

## Further Reading

`architecture.html` (open locally in a browser) contains an interactive diagram of the full system — hover any box for what is in it and how the data flows.

