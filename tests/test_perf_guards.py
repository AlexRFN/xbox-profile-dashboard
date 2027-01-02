"""Performance regression guards.

Pins the load-bearing performance properties of the app so a future change
can't silently undo them. The guards are deliberately deterministic — SQL
shape captured via sqlite trace callbacks, EXPLAIN QUERY PLAN output, and
rendered-payload content — because latency assertions flake on shared CI.
The single timing test uses an order-of-magnitude budget as a catastrophe
net, not a benchmark.

Properties pinned here (and the commit that introduced each):
  1. Timeline request path reads the materialized timeline_events table via
     its indexes — never re-runs the UNION ALL over achievements per request.
  2. The unfiltered timeline page is served from the in-memory cache with
     zero SQL on a warm hit.
  3. Request-path reads run on the read pool, not the write connection.
  4. The profile charts are drawn by the server: no chart library, no numbers inlined.
  5. The trophy wall requests 320px proxy thumbs, which are made ahead of time.
  6. The shell ships the provisional Lenis driver (scroll alive pre-GPU-init).
  7. The glass renderer bails out to CSS on software rasterizers.
  8. HTML is no-store; versioned static assets are immutable.
  9. CSS reveal pseudos don't match under the GPU renderer (subtree restyles).
"""

import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

import database as db
import helpers

BASE_DIR = Path(__file__).parent.parent

# ── Seed helpers ──────────────────────────────────────────────────────────────

_N_GAMES = 40
_ACH_PER_GAME = 25


async def _seed():
    games = []
    for i in range(_N_GAMES):
        pct = 100 if i % 5 == 0 else (0 if i % 5 == 1 else 7 + (i * 13) % 90)
        games.append(
            {
                "title_id": f"PG{i:04d}",
                "name": f"Perf Game {i}",
                "display_image": f"https://store-images.s-microsoft.com/image/apps.{i}.png",
                "devices": ["XboxSeries"],
                "current_gamerscore": pct * 10,
                "total_gamerscore": 1000,
                "progress_percentage": pct,
                "is_mythic": pct == 100,
                "current_achievements": pct * _ACH_PER_GAME // 100,
                "total_achievements": _ACH_PER_GAME,
                "last_played": f"20{10 + i % 16}-{1 + i % 12:02d}-15T12:00:00Z",
                "is_gamepass": i % 3 == 0,
            }
        )
    await db.upsert_games_bulk(games)
    for i, g in enumerate(games):
        unlocked = g["current_achievements"]
        rows = []
        for a in range(_ACH_PER_GAME):
            done = a < unlocked
            rows.append(
                {
                    "achievement_id": str(a + 1),
                    "name": f"Ach {a} g{i}",
                    "description": "desc",
                    "locked_description": "???",
                    "gamerscore": 10,
                    "progress_state": "Achieved" if done else "NotStarted",
                    "time_unlocked": f"20{10 + i % 16}-{1 + a % 12:02d}-10T08:00:00Z"
                    if done
                    else "0001-01-01T00:00:00.0000000Z",
                    "is_secret": False,
                    "rarity_category": "Common",
                    "rarity_percentage": 40.0,
                    "media_assets": [],
                }
            )
        await db.upsert_achievements(g["title_id"], rows)


async def _trace_sql(coro_factory):
    """Run a coroutine while capturing every SQL statement executed on the
    write connection and all read-pool connections. Returns (result, stmts)."""
    from database.connection import get_connection, get_read_connection

    conns = {await get_connection()}
    for _ in range(4):  # round-robin guarantees full pool coverage
        conns.add(await get_read_connection())
    stmts: list[str] = []
    for c in conns:
        await c.set_trace_callback(stmts.append)
    try:
        result = await coro_factory()
    finally:
        for c in conns:
            await c.set_trace_callback(None)
    return result, stmts


async def _explain(stmt: str) -> str:
    from database.connection import get_connection

    conn = await get_connection()
    params = [None] * stmt.count("?")
    cursor = await conn.execute("EXPLAIN QUERY PLAN " + stmt, params)
    rows = await cursor.fetchall()
    return " | ".join(r[3] for r in rows)


def _selects(stmts: list[str]) -> list[str]:
    return [s for s in stmts if s.lstrip().upper().startswith("SELECT")]


@pytest.mark.asyncio
async def test_by_game_reads_full_capture_rows_only_for_previews():
    """Don't sort every download URL and thumbnail when only six per game reach the page."""
    conn = await db.get_connection()
    await conn.executemany("INSERT INTO games (title_id, name) VALUES (?, ?)", [("a", "One"), ("b", "Two")])
    await conn.executemany(
        "INSERT INTO screenshots (content_id, title_id, title_name, capture_date, download_uri) VALUES (?,?,?,?,?)",
        [(f"{g}{n}", g, g, f"2026-01-0{n}", "url" + g) for g in "ab" for n in range(1, 9)],
    )
    await conn.commit()
    groups, sql = await _trace_sql(db.get_screenshots_by_game)
    assert len(groups) == 2
    for group in groups:
        key = group["title_id"]
        assert group["count"] == 8
        assert [p["content_id"] for p in group["previews"]] == [f"{key}{n}" for n in range(8, 2, -1)]
        assert all(p["download_uri"] == "url" + key for p in group["previews"])
    ranked = [s for s in sql if "ROW_NUMBER" in s.upper()]
    assert len(ranked) == 1
    assert "USING INTEGER PRIMARY KEY" in await _explain(ranked[0])


# ── 1+2: timeline request path — materialized, indexed, cached ────────────────


@pytest.mark.asyncio
async def test_timeline_request_path_never_runs_the_union():
    """Per-request timeline reads must hit timeline_events, not re-aggregate
    the achievements table (the pre-materialization design this replaced)."""
    await _seed()
    await db.get_timeline_events()  # triggers materialization

    # Page 2 is never cached — this is the steady-state "Load More" path.
    (_, _), stmts = await _trace_sql(lambda: db.get_timeline_events(page=2))
    selects = _selects(stmts)
    assert selects, "expected the page query to run"
    for s in selects:
        assert "timeline_events" in s, f"timeline read bypassed the materialized table: {s[:120]}"
        assert "UNION" not in s.upper(), "the UNION ALL is back on the request path"
        assert "FROM achievements" not in s, "timeline read re-aggregates achievements per request"

        # And it must be index-served with no sort step.
        plan = await _explain(s)
        assert "idx_timeline_events" in plan, f"timeline page not index-served: {plan}"
        assert "TEMP B-TREE" not in plan.upper(), f"timeline page pays a per-request sort: {plan}"


@pytest.mark.asyncio
async def test_timeline_warm_unfiltered_page_runs_zero_sql():
    await _seed()
    await db.get_timeline_events()  # populate cache
    (_, _), stmts = await _trace_sql(lambda: db.get_timeline_events())
    assert _selects(stmts) == [], f"warm unfiltered timeline page hit the DB: {stmts[:2]}"


@pytest.mark.asyncio
async def test_timeline_stats_grouping_reads_materialized_table():
    await _seed()
    await db.get_timeline_stats_and_months(event_type="achievement")  # uncached variant
    (_, _), stmts = await _trace_sql(lambda: db.get_timeline_stats_and_months(event_type="achievement"))
    selects = _selects(stmts)
    assert selects and all("timeline_events" in s for s in selects)


# ── 3: request-path reads stay off the write connection ──────────────────────


@pytest.mark.asyncio
async def test_request_path_reads_use_the_read_pool():
    """get_dashboard_stats (cache-miss) must not run SELECTs on the write
    connection — that serialization is what the read pool exists to remove."""
    from database.cache import _cache_clear_all
    from database.connection import get_connection, get_read_connection

    await _seed()
    await db.get_timeline_events()  # materialize first (that write is allowed)
    _cache_clear_all()

    write_conn = await get_connection()
    await get_read_connection()  # ensure pool exists before tracing
    stmts: list[str] = []
    await write_conn.set_trace_callback(stmts.append)
    try:
        await db.get_dashboard_stats()
    finally:
        await write_conn.set_trace_callback(None)
    assert _selects(stmts) == [], f"dashboard stats queried the WRITE connection: {_selects(stmts)[:1]}"


# ── 4+5+6: rendered payload guards ────────────────────────────────────────────


@pytest.mark.asyncio
async def test_profile_charts_come_drawn_with_the_page(client):
    # They were four canvases, a 222 KB chart library, a worker and the numbers as a script.
    await _seed()
    conn = await db.get_connection()
    await conn.execute("UPDATE games SET minutes_played = 60 + rowid")
    await conn.commit()
    db._cache_clear_all()
    html = client.get("/").text
    for gone in ("chart.umd", "_statsData", "mostPlayedChart"):
        assert gone not in html
    covers = html.split('<div class="pc-covers">', 1)[1].split("</article>", 1)[0]
    assert covers.count('class="pc-cover"') == 7 and covers.count('loading="lazy"') == 7


@pytest.mark.asyncio
async def test_trophy_wall_requests_warmed_thumbs(client):
    from config import IMG_WARM_WIDTHS

    await _seed()
    html = client.get("/").text
    tags = re.findall(r"<img[^>]*tw-img[^>]*>", html)
    assert tags, "trophy wall missing from seeded dashboard"
    assert min(w for w in IMG_WARM_WIDTHS if w >= 260) == 320, "sharp at 2x, and made ahead of time"
    for tag in tags:
        assert "w=320" in tag and 'loading="lazy"' in tag, f"trophy wall thumb: {tag[:160]}"
        assert "w=160 160w" in tag and 'sizes="auto, ' in tag, "about 100px are shown: the browser takes the small one"
        assert 'width="160"' in tag and 'height="160"' in tag, "it must reserve its place"


def test_every_size_of_a_cover_is_made_ahead_of_time():
    from config import IMG_WARM_WIDTHS

    root = Path(__file__).resolve().parent.parent
    calls = [
        [int(n) for n in m]
        for f in (root / "templates").glob("*.html")
        for m in re.findall(r"cover\([\w.]+, (\d+), (\d+), \d+", f.read_text(encoding="utf-8"))
    ]
    assert len(calls) >= 5
    assert all(n * 2 in IMG_WARM_WIDTHS for pair in calls for n in pair)
    # The light reads 16px of a cover: its smallest file will do.
    assert '"&w=96"' in (root / "static/js/glass-light.js").read_text(encoding="utf-8") and 96 in IMG_WARM_WIDTHS


@pytest.mark.asyncio
async def test_trophy_wall_goes_by_the_day_a_game_was_finished(client):
    await _seed()
    conn = await db.get_connection()
    await conn.execute("UPDATE games SET progress_percentage = 0, is_mythic = 0")
    rows = [
        ("w1", "Old one", "2016-05-05T12:00:00Z", "2026-12-01T12:00:00Z", 60),
        ("w2", "New one", "2026-02-02T12:00:00.1234567Z", "2026-02-03T12:00:00Z", 90),
        ("w3", "Newest", "2026-03-03T12:00:00Z", "2026-03-03T12:00:00Z", None),
        ("w4", "No date", "0001-01-01T00:00:00Z", "2026-12-05T12:00:00Z", 30),
    ]
    await conn.executemany(
        """INSERT INTO games (title_id, name, last_achievement_unlock, last_played, minutes_played,
                              progress_percentage, is_mythic, current_gamerscore)
           VALUES (?, ?, ?, ?, ?, 100, 1, 1000)""",
        rows,
    )
    await conn.commit()
    db._cache_clear_all()
    html = client.get("/").text
    wall = html.split('<div class="tw-wall">', 1)[1].split("</article>", 1)[0]
    order = re.findall(r"tw-year\"><b>([^<]+)</b><span>([^<]+)<|<img[^>]*alt=\"([^\"]+)\"", wall)
    assert [y or n for y, _, n in order] == ["2026", "Newest", "New one", "2016", "Old one", "Earlier", "No date"]
    assert [c for y, c, _ in order if y] == ["2 games", "1 game", "1 game"]
    assert 'data-tw-count="3"' in html and 'data-tw-count="4000"' in html, "180 minutes, 4 x 1000G"


def test_shell_drives_scrolling_without_the_gpu(client):
    html = client.get("/").text
    assert "window.lenis.raf(t)" in html, "scroll would be dead until GPU init, and for good without a GPU"


def test_frame_loop_sleeps_and_everything_that_needs_it_wakes_it(client):
    """An endless loop kept a page at rest busy: each empty frame makes the browser go over all of it."""
    html = client.get("/").text
    gpu = (BASE_DIR / "static/js/glass-webgpu.js").read_text(encoding="utf-8")
    assert "cancelAnimationFrame(raf)" in html, "the page's frame loop never stops"
    assert "requestAnimationFrame(frame)" not in gpu, "the glass has a loop of its own again"
    # Lenis has to keep calling the hook the loop hangs on, or wheel scrolling dies at rest.
    assert "window.lenis.startRaf = wake" in html
    assert "this.startRaf()" in (BASE_DIR / "static/js/vendor/lenis.min.js").read_text(encoding="utf-8")
    # Whatever asks for frames from outside one also starts the loop.
    more = gpu.split("function moreFrames() {", 1)[1].split("\n    }", 1)[0]
    for flag in [
        "_drift",
        "_flowMix",
        "_layoutCooldown",
        "_resizePending",
        "_anyAnimating",
        "_jsMoving",
        "_forceFrames",
        "lights.busy",
    ]:
        assert flag in more, f"{flag} no longer keeps the loop awake"
    for start in (
        "wake: function () {",
        "new ResizeObserver(function (entries) {",
        "window.setGlassCalm = function",
        "function _markAnim(",
        "function _onTransitionStart(",
        "new ResizeObserver(function (changed) {",
        "function cacheElements() {",
        "function wakeAurora() {",
        "window.updateGlassPanels = function",
        "window.resumeGlass = function",
        "window.invalidateGlassRects = function",
        "window.trackGlassMotion = function",
    ):
        body = re.split(r"\n    }|\n        }\)|};\r?\n", gpu.split(start, 1)[1], maxsplit=1)[0]
        assert "wakeFrames()" in body, f"{start} asks for frames but leaves the loop asleep"


# ── 7: glass software-rasterizer bail-outs ────────────────────────────────────


@pytest.mark.parametrize(
    ("adapter", "uses_gpu"),
    [
        ("{ info: { isFallbackAdapter: true } }", False),  # current browsers
        ("{ info: {}, isFallbackAdapter: true }", False),  # older ones: the flag on the adapter itself
        ("{ info: { isFallbackAdapter: false } }", True),
        ("{}", True),
    ],
)
def test_glass_renderer_guards_against_software_rasterizers(adapter, uses_gpu):
    """On a software adapter the full blur pipeline would run on the CPU: CSS glass instead."""
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    webgpu = (BASE_DIR / "static" / "js" / "glass-webgpu.js").read_text(encoding="utf-8")
    # requestDevice gives nothing, so the renderer stops right after the check.
    page = f"""
    let asked = false;
    const said = [], adapter = {adapter};
    adapter.requestDevice = async () => {{ asked = true; return null; }};
    console.info = (text) => said.push(text);
    globalThis.window = {{ matchMedia: () => ({{ matches: false }}) }};
    globalThis.document = {{ getElementById: () => ({{}}), documentElement: {{ classList: {{ contains: () => false }} }} }};
    Object.defineProperty(globalThis, 'navigator', {{ configurable: true, value: {{ gpu: {{ requestAdapter: async () => adapter }} }} }});
    """
    report = "setTimeout(() => console.log(JSON.stringify({ asked, said: said.join() })), 20);"
    done = subprocess.run(
        [node, "-"], input=page + webgpu + report, capture_output=True, encoding="utf-8", check=True, timeout=20
    )
    got = json.loads(done.stdout)
    assert got["asked"] is uses_gpu
    assert ("software adapter" in got["said"]) is not uses_gpu


def test_glass_renderer_has_no_second_gpu_path():
    assert not (BASE_DIR / "static" / "js" / "glass.js").exists(), "WebGL2 renderer was retired"


# ── 8: caching headers ────────────────────────────────────────────────────────


def test_html_is_no_store_and_versioned_static_is_immutable(client):
    page = client.get("/library")
    assert "no-store" in page.headers.get("cache-control", ""), "HTML lost no-store (stale pages after sync)"
    asset = client.get("/static/css/tokens.css?v=123")
    assert "immutable" in asset.headers.get("cache-control", ""), "versioned static lost immutable caching"


# ── Catastrophe net: order-of-magnitude latency budget ────────────────────────


@pytest.mark.asyncio
async def test_warm_pages_stay_under_catastrophe_budget(client):
    """NOT a benchmark — pages render in <25ms here. The 2s budget only trips
    on order-of-magnitude regressions (sync blocking a request, an accidental
    network call, a per-request full-table rebuild)."""
    import time

    await _seed()
    for path in ("/", "/library", "/timeline", "/achievements"):
        client.get(path)  # warm
        t0 = time.perf_counter()
        r = client.get(path)
        elapsed = time.perf_counter() - t0
        assert r.status_code == 200
        assert elapsed < 2.0, f"{path} took {elapsed:.2f}s warm — catastrophic regression"


def test_reveal_pseudos_do_not_match_under_the_gpu_renderer():
    # Any ::before/::after rule matching an animating card made Chromium restyle the
    # card's whole subtree on every animation tick: the profile page's first scroll
    # (46 completed-game cards popping in) spent ~100ms/s in style with 6-7ms
    # recalcs. Under .glass-refract the WebGPU renderer draws the reveal glow, so the
    # CSS pseudos must not *match* there (scoped out, not hidden with display:none).
    css = (Path(__file__).parent.parent / "static" / "css").glob("*.css")
    for p in css:
        if p.name == "bundle.css":
            continue
        src = re.sub(r"/\*.*?\*/", "", p.read_text(encoding="utf-8"), flags=re.S)
        for sel in re.findall(r"([^{}]+)\{", src):
            for s in sel.split(","):
                s = " ".join(s.split())
                if ".reveal-item" in s and re.search(r"::(before|after)", s) and not s.startswith(".lightbox"):
                    assert s.startswith(":where(html:not(.glass-refract))"), f"{p.name}: {s}"


def test_first_visit_hitches_stay_fixed():
    root = Path(__file__).resolve().parent.parent
    read = lambda f: (root / f).read_text(encoding="utf-8")  # noqa: E731
    # A GPU canvas read back per blurhash placeholder froze a first Library visit ~550ms.
    assert "canvas.getContext('2d', { willReadFrequently: true })" in read("static/js/src/blurhash.js")
    # Pages without sticky headers must not re-measure the fixed nav for 1.2s per loaded batch.
    assert "if (headers().length) burst(1200); else queue();" in read("static/js/src/liquid.js")
    # Capture cards decode an image near the size they show, not the 754px file.
    card = read("templates/macros.html")
    assert "srcset=" in card and "thumb(160)" in card and "auto, {% endif %}" in card


def test_opening_a_game_with_hundreds_of_captures_stays_smooth():
    root = Path(__file__).resolve().parent.parent
    js = (root / "static/js/src/captures.js").read_text(encoding="utf-8")
    # 713 cards inserted at once froze the page for 300ms: a few join per frame, near the reader.
    assert "more.rest.splice(0, _SHOT_BATCH)" in js
    assert "grid.innerHTML" not in js
    # A card whose height comes from its contents re-lays out the whole grid as it scrolls in.
    css = (root / "static/css/captures.css").read_text(encoding="utf-8")
    assert "contain: strict;" in css.split(".capture-card {")[1].split("}")[0]


def test_first_use_effects_are_rehearsed():
    # Measured with an empty graphics cache, the programs still built at a first use: a topbar
    # button 6 (half a second), a menu 1 (0.1s), a tab 7. After these, none.
    root = Path(__file__).resolve().parent.parent
    src = (root / "static/js/src/rehearse.js").read_text(encoding="utf-8")
    # Copies of the real controls, in their place; the topbar's pressed, pulled and as the group they are.
    assert "real.cloneNode(true)" in src and "left: r.x + 'px', top: r.y + 'px'" in src
    assert "LiquidGlass.group(box, all, 'capsule')" in src and "shared.destroy()" in src
    assert "Press.down(b, i % 2 ? 110 : 0)" in src
    # Every act has a turn, or it would never be played.
    acts = re.findall(r"\{ name: '(\w+)', here:", src)
    turns = re.findall(r"const TURNS = (\[\[.*?\]\]);", src)[0]
    turns = re.findall(r"'(/?\w*)'", turns)
    assert sorted(acts) == sorted(t for t in turns if t[0] != "/") and len(acts) >= 11
    # And every other tab, as it really is: on a first visit Profile and Timeline held 35-55ms frames.
    assert "...PAGES.map((path) => ({ name: path," in src
    tabs = re.findall(r"'(/\w*)': \d", (root / "static/js/src/nav.js").read_text(encoding="utf-8"))
    assert sorted(re.findall(r"'(/\w*)'", src.split("const PAGES = ", 1)[1].split(";", 1)[0])) == sorted(tabs)
    assert sorted(t for t in turns if t[0] == "/") == sorted(tabs)
    # Once a page's content is coming in; nothing moves until it is done, so a held frame cannot be seen.
    for f in ("init.js", "nav.js"):
        assert re.search(r"Rehearse\.schedule\b", (root / "static/js/src" / f).read_text(encoding="utf-8")), f
    assert "Rehearse.open();" in (root / "static/js/src/init.js").read_text(encoding="utf-8")
    assert "|| moving();" in src and "holdAurora(on, 'rehearsal')" in src
    gpu = (root / "static/js/glass-webgpu.js").read_text(encoding="utf-8")
    assert "var _auroraHeld = document.documentElement.classList.contains('rehearsing');" in gpu


def test_the_drop_does_not_hold_the_page_back():
    # Its lens was worked out for every bar as a page opened: 100-600ms, each time.
    src = (Path(__file__).resolve().parent.parent / "static/js/src/drop.js").read_text(encoding="utf-8")
    assert "localStorage.setItem(SAVED" in src and "requestIdleCallback(f, { timeout: 400 })" in src
    assert "if (_jobs.length) work(() => true);      // picked up before" in src
    # A late font or a resize forgets the segments; a drag going on then ran into nothing.
    assert "if (!st.segs && !measure(st)) return;       // a late font" in src


def test_the_trophy_wall_comes_in_as_every_other_card_does():
    # It used to tip up in 3D with a glint over each row, in a motion nothing else had.
    root = Path(__file__).resolve().parent.parent
    css = (root / "static/css/trophywall.css").read_text(encoding="utf-8")
    js = (root / "static/js/src/trophywall.js").read_text(encoding="utf-8")
    assert not re.search(r"tw-(cover|tile)[^{]*::(before|after)|perspective|tw-sweep", css) and "weep" not in js
    pop = (
        (root / "static/css/animations.css")
        .read_text(encoding="utf-8")
        .split(".scroll-ready .anim-pop {", 1)[1]
        .split("}", 1)[0]
    )
    for part in ("scale(var(--scale-pop))", "var(--dur-spring) var(--ease-spring)"):
        assert part in pop and part in css, part
    # And they are put away a row at a time, once all are down.
    assert "down.every((el) => el.dataset.twDown)" in js and "WALL_TIDY_MS" in js


def test_every_width_of_the_blur_on_words_is_drawn_beforehand():
    # Below ~0.67px Chromium uses two other blur programs; building them held the first Select / Show all / Sync of a
    # session for 140 and 300ms. Words were cut off at 0.9px for that, and snapped.
    src = (Path(__file__).resolve().parent.parent / "static/js/src/rehearse.js").read_text(encoding="utf-8")
    assert "[{ filter: 'blur(8px)' }, { filter: 'blur(0px)' }]" in src


def test_viewer_shows_a_screen_sized_copy():
    # Every 3840x2160 original cost the GPU a run of late frames as it arrived.
    src = (Path(__file__).resolve().parent.parent / "static/js/src/lightbox.js").read_text(encoding="utf-8")
    assert "preload.src = shotUrl" in src
    assert "Zoom.full(viewer, from, true, _lightboxSharpen)" in src, "fullscreen must still get the original"


def test_one_rule_decides_what_animates():
    # Each path deciding for itself animated hundreds of cards nobody saw, one after the
    # other: Library rows, By Game, added cards (357), select mode (3900), exits (1489).
    root = Path(__file__).resolve().parent.parent
    src = {
        f: (root / f"static/js/src/{f}.js").read_text(encoding="utf-8")
        for f in ("animations", "infinite", "captures", "nav")
    }
    for f in ("animations", "infinite"):
        assert "_revealTogether(entries," in src[f], f
    for f in ("infinite", "captures"):
        assert "_arriveFinished(" in src[f], f
    assert "{ own, where } = _inSightOf(main)" in src["nav"] and "= _inSightOf(view);" in src["animations"]


def test_captures_scroll_as_a_grid_under_the_month_header():
    # Promoting each picture made hundreds of layers. will-change on the grid shifted alternate
    # rows by a screen pixel at 125%. The month header must keep seeing the live page behind it.
    css = (BASE_DIR / "static/css/captures.css").read_text(encoding="utf-8")
    grid = css.split(".captures-month > .captures-grid {", 1)[1].split("}", 1)[0]
    assert "transform: translateZ(0);" in grid and "will-change:" not in grid


def test_select_mode_animates_only_the_cards_in_sight():
    # With a 713-capture game open it was up to 3900 animations, and 170-270ms frames.
    root = Path(__file__).resolve().parent.parent
    src = (root / "static/js/src/captures.js").read_text(encoding="utf-8")
    assert "el.classList.add('is-far')" in src
    for name in ("toggleSelectMode", "selectAllCaptures", "clearCaptureSelection"):  # 774 of 990 were out of sight
        assert "_stillFarCards();" in src.split(f"function {name}() {{", 1)[1].split("\n}\n", 1)[0], name
    css = (root / "static/css/captures.css").read_text(encoding="utf-8")
    # A compositor fade inside each fading card tripled its layers on Select All.
    # The tick still fades on its own clock. Four independent border transitions
    # per ring also cost 108 extra animations on a screen of 36 cards.
    tick = css.split(".capture-select-check svg {", 1)[1].split("}", 1)[0]
    assert "opacity: var(--capture-tick)" in tick
    assert "transition: --capture-tick var(--dur-micro) var(--ease-effect)" in tick
    ring = css.split(".capture-select-check {", 1)[1].split("}", 1)[0]
    assert "currentColor" in ring and "border-color var(" not in ring
    # Keep only the changing ring on a layer, and only while displayed. A separate layer for the
    # entire thumbnail changed the outline, most visibly around the corners of selected cards.
    assert "display: none;" in ring
    assert "transform: translateZ(0);" in css.split(".liquid-glass .capture-select-check {", 1)[1].split("}", 1)[0]
    # Matching every descendant restyled pictures and captions twice per switch.
    assert ".capture-card.is-far *" not in css
    rules = re.findall(r"(\.capture-card\.is-far[^{}]+)\{\s*transition:\s*none\s*!important;\s*\}", css)
    stopped = {s.strip() for rule in rules for s in rule.split(",")}
    assert {
        ".capture-card.is-far" + child for child in ("", " .capture-select-check", " .capture-select-check svg")
    } <= stopped


def test_only_the_open_viewer_takes_clicks():
    # Rehearsed or closing, it is invisible but covers the page: it swallowed a click.
    css = (Path(__file__).resolve().parent.parent / "static/css/captures.css").read_text(encoding="utf-8")
    assert ".lightbox:not(.active) * { pointer-events: none; }" in css


def test_entrance_waits_for_the_page_to_settle():
    # Started inside the start-up burst, the entrance lost ~400ms of its first 900.
    src = (Path(__file__).resolve().parent.parent / "static/js/src/init.js").read_text(encoding="utf-8")
    assert "whenSettled(() => {\n        initScrollAnimations();" in src.replace("\r\n", "\n")
    assert "setTimeout(go, SETTLE_CAP)" in src, "content must appear even when no frames come"


async def test_startup_warms_every_main_page_and_survives_a_failure(monkeypatch):
    # The first home page of a fresh server took ~250ms to build, against ~35 after.
    from fastapi import FastAPI

    import main

    seen = []
    app = FastAPI()

    @app.get("/{path:path}")
    async def page(path: str):
        seen.append("/" + path)
        if path == "library":
            raise RuntimeError("broken page")
        return {}

    await main._warm_pages(app)
    assert seen == list(main._WARM_PAGES), "one broken page must not stop the server or the rest"


def test_fast_scroll_starts_no_row_or_hover_transitions():
    # One library flick started ~3100 transitions, each restyled on every frame it ran.
    root = Path(__file__).resolve().parent.parent
    src = (root / "static/js/src/animations.js").read_text(encoding="utf-8")
    assert "dur = (_scrollingFast() ? 0 : ms) + 'ms';" in src
    assert "_hoverShield.style.display = 'none'" in src, "the pointer must come back once the scroll slows"
    assert ".hover-shield {" in (root / "static/css/animations.css").read_text(encoding="utf-8")


def test_a_new_page_does_not_wait_for_the_old_one_to_leave():
    # A 340ms exit was most of the time between a tab click and a preloaded page. Now both are there at once.
    root = Path(__file__).resolve().parent.parent
    nav = (root / "static/js/src/nav.js").read_text(encoding="utf-8")
    assert "const exitDelay = travels ? 0 : _cssDur('--dur-micro');" in nav
    behind = re.search(r"const NEW_BEHIND = (\d+);", nav)
    assert behind and int(behind.group(1)) <= 120


def test_clicking_back_to_the_current_tab_restores_the_page():
    # Click away, then back before the swap: the page had slid out and stayed blank.
    src = (Path(__file__).resolve().parent.parent / "static/js/src/nav.js").read_text(encoding="utf-8")
    same_page = src.split("if (toPath === location.pathname) {", 1)[1].split("return;", 1)[0]
    assert "_clearExitState(main);" in same_page


def test_superseded_entrance_still_reveals_elements_left_on_the_page():
    # A second click on a tab, or a view switch, dropped the timers of the first cascade: filter chips stayed invisible
    # until the next page load. Nothing waits for a timer any more: all is in its last state at once, and what moves it
    # is laid over that.
    src = (Path(__file__).resolve().parent.parent / "static/js/src/animations.js").read_text(encoding="utf-8")
    cascade = src.split("function _cascadeAboveFold(", 1)[1].split("\n}\n", 1)[0]
    assert "leaders.forEach(el => { el.style.transition = 'none'; el.classList.add('animate-in'); });" in cascade
    assert "setTimeout" not in cascade


def test_background_fades_in_instead_of_flashing():
    css = (Path(__file__).resolve().parent.parent / "static/css/base.css").read_text(encoding="utf-8")
    rule = css.split("#aurora-canvas {", 1)[1].split("}", 1)[0]
    assert "transition: opacity" in rule
    # As wide as the window, not as the page: it changed size with the scrollbar, twice in every page change.
    assert "width: calc(100vw + 16px)" in rule and "max-width: none" in rule
    assert "overflow-x: clip" in css.split("\nbody {", 1)[1].split("}", 1)[0]


def test_palette_rehearsal_is_invisible_and_yields_to_a_real_open():
    # The first Ctrl+K after a Chrome start lost ~300ms to shader compilation.
    src = (Path(__file__).resolve().parent.parent / "static/js/src/cmd-palette.js").read_text(encoding="utf-8")
    rehearse = src.split("function _cmdRehearse() {", 1)[1].split("function openCmdPalette() {", 1)[0]
    # Rehearse.adopt makes it inert and hides it from readers; any key or click ends it first (rehearse.js seen).
    assert "real.cloneNode(true)" in rehearse and "Rehearse.adopt(stage);" in rehearse and "stage.remove();" in rehearse
    assert ".focus(" not in rehearse and "body.style.overflow" not in rehearse
    # It draws the change to the blur at rest as well, and takes the filter of its own hole away again.
    assert "_cmdFollow(backdrop, panel)" in rehearse and "_cmdHole(backdrop);" in rehearse.split("return () => {", 1)[1]


def test_card_glass_shares_the_liquid_rim_and_needs_no_normal_prepass():
    # Three half-res passes per scroll frame fed the cards a blurred edge normal; the
    # bend is exact per pixel now, with the light of the DOM liquid layer.
    root = Path(__file__).resolve().parent.parent
    core = (root / "static/js/glass-core.js").read_text(encoding="utf-8")
    gpu = (root / "static/js/glass-webgpu.js").read_text(encoding="utf-8")
    assert "slopeTex" not in core + gpu and "slopePipeline" not in gpu
    assert "name: 'rimLight'" in core
    # Same curve on both layers: a light from straight above.
    liquid = (root / "static/js/src/liquid.js").read_text(encoding="utf-8")
    assert "wrap * 0.45" in liquid and "wrap * 0.45" in core
    # The flat middle of a card takes one sample, not one per colour channel.
    sample = core.split("name: 'backdropSample'", 1)[1].split("name: 'coverLight'", 1)[0]
    assert sample.split("if (missing > 0.0) {")[0].count("textureSampleLevel(") == 1, (
        "one read outside the squeezed edge"
    )


def test_text_stays_readable_on_lit_cards():
    # Small grey and green text over a cover's colours needs the lighter steps.
    root = Path(__file__).resolve().parent.parent
    css = (root / "static/css/overhaul.css").read_text(encoding="utf-8")
    rule = css.split(":has([data-light]) {", 1)[1].split("}", 1)[0]
    for name in ("--text-secondary", "--text-tertiary", "--muted-color", "--xbox-green"):
        assert name in rule


def test_top_blur_is_never_inside_a_fade():
    # A parent below full opacity is a Backdrop Root: the blur in it sees no page. It was
    # missing for the 0.55s fade after every scroll start, then popped in.
    root = Path(__file__).resolve().parent.parent
    css = (root / "static/css/liquid.css").read_text(encoding="utf-8")
    strip = css.split(".liquid-glass .nav-blur-down {", 1)[1].split("}", 1)[0]
    assert "opacity: 1;" in strip and "transition: none;" in strip
    assert "classList.toggle('over-page', overPage)" in (root / "static/js/src/nav.js").read_text(encoding="utf-8")


def test_no_full_screen_layer_costs_more_than_it_shows():
    # The film grain moved 99% of pixels by at most 1 level of 255 and took a fifth of the GPU
    # time while scrolling: a blend mode over the page re-reads the whole screen every frame.
    root = Path(__file__).resolve().parent.parent
    base = (root / "static/css/base.css").read_text(encoding="utf-8")
    assert "body::after" not in base and "body::before" not in base
    # The blur along the top edge: every layer costs again, wherever its mask lets it show.
    nav = (root / "templates/_shell_nav_open.html").read_text(encoding="utf-8")
    strip = nav.split('<div class="nav-blur-down">', 1)[1].split("</div>", 1)[0]
    assert strip.count("<span></span>") == 2


def test_swap_listeners_run_once_per_batch():
    # htmx fires afterSwap and afterSettle once per inserted node: 48 cards ran page-wide
    # searches 98 times over. With a 4x slower CPU: 365ms of searching in five batches, now 75.
    js = Path(__file__).resolve().parent.parent / "static/js/src"
    src = {f: (js / f"{f}.js").read_text(encoding="utf-8") for f in ("utils", "infinite", "liquid", "library")}
    helper = src["utils"].split("function onSwapBatch(fn) {", 1)[1]
    assert "queueMicrotask(" in helper, "before the new content is painted, not a frame later"
    for event in ("htmx:afterSwap", "htmx:afterSettle"):
        assert f"document.addEventListener('{event}', on);" in helper
        for f in ("infinite", "liquid"):
            assert f"addEventListener('{event}'" not in src[f], f
    assert "onSwapBatch(() => initInfiniteScroll(document));" in src["infinite"]
    # The topbar asks for the section headers on every scroll frame.
    assert "const headers = () => (_headers || (_headers =" in src["liquid"] and "_headers = null;" in src["liquid"]


def test_work_after_an_append_is_split_glass_first():
    src = (Path(__file__).resolve().parent.parent / "static/js/src/library.js").read_text(encoding="utf-8")
    body = src.split("function _handleInfiniteAppend(", 1)[1].split("\n}\n", 1)[0]
    groups = body.split("_appendSteps(")[1:]
    assert len(groups) == 5
    for g in groups:
        assert g.split("=>")[1].strip().startswith("requestGlassPanelsUpdate()"), "or a fling shows cards without glass"


def test_long_lists_do_not_cost_more_the_deeper_you_scroll():
    # The browser checks every observed element on every frame. 517 library rows in three
    # observers (none now: initEdgeScale looks up the few near the window) and 713 waiting captures in one took 1-2ms of each frame.
    src = Path(__file__).resolve().parent.parent / "static/js/src"
    js = (src / "animations.js").read_text(encoding="utf-8")
    edge = js.split("function initEdgeScale() {", 1)[1].split("\n}\n", 1)[0]
    assert "IntersectionObserver(" not in edge and "querySelectorAll" not in edge
    # Nor does loading more rows start over with all of them.
    append = (src / "library.js").read_text(encoding="utf-8").split("function _handleInfiniteAppend(", 1)[1]
    assert "initEdgeScale();" not in append.split("\n}\n", 1)[0]
    assert "firsts.observe(batch[0]);" in (src / "captures.js").read_text(encoding="utf-8")


def test_a_page_change_is_spread_over_frames():
    # Inserting, measuring and showing a page in one task held a 40-65ms frame at every tab
    # switch, with the tab highlight and the background standing still.
    js = Path(__file__).resolve().parent.parent / "static/js/src"
    nav = (js / "nav.js").read_text(encoding="utf-8")
    swap = nav.split("function _reinitMain(main, process) {", 1)[1].split("\n}\n", 1)[0]
    assert "main.style.opacity = '0';" in swap, "unseen until it is ready"
    # The cards a few at a time: Chrome lays them out as it draws, 8ms after the Timeline's first part that no step knew of.
    assert "..._shapeSteps(main), () => _measureMain(main), () => _enterMain(main)];" in swap
    assert "[...parts, ...(flying ? [] : _cardSteps(main))," in swap
    assert swap.index("main.classList.remove('is-staged');") < swap.index("_cardSteps(main)"), "a change cut short"
    assert "{ rank: 0, alive: () => swap === _mainSwap }" in swap, "first in the queue, until a newer page change"
    assert "main.getBoundingClientRect();" in swap, "or the budget does not see the layout"
    # Laid out whole, a page held one frame for 20-50ms more: nothing is, in the swap itself.
    assert swap.index("_parts(main)") < swap.index("window.scrollTo(0, 0);")
    # A click on another tab in between: this page must not flash up over its exit.
    assert "if (!_spaNavInFlight) _clearExitState(main);" in nav
    # These used to set themselves up in the swap itself, which is what made it long.
    order = nav.split("const _shapeSteps = ", 1)[1].split("function _enterMain", 1)[0]
    chips, date, tabs, glass = (
        order.index(s)
        for s in ("FilterBar.enter(main)", "_initTimelineDateChip()", "Segmented.scan(main)", "prewarmGlassPanels()")
    )
    assert chips < date < tabs < glass
    assert "htmx:afterSwap'" not in (js / "filterbar.js").read_text(encoding="utf-8")
    assert "e.detail?.target?.id !== 'main'" in (js / "segmented.js").read_text(encoding="utf-8")


def test_a_tab_click_does_not_restyle_the_whole_page():
    # What is set on <main> and inherited, or a class on all in it, is a new style for everything: 13-25ms at every click.
    nav = (Path(__file__).resolve().parent.parent / "static/js/src/nav.js").read_text(encoding="utf-8")
    keep = re.sub(r"//.*", "", nav.split("function _keepLeaving(main) {", 1)[1].split("\n}", 1)[0])
    assert "'page-cover'" in keep and not re.search(r"inert|pointerEvents|setProperty|querySelectorAll", keep)


def test_starting_to_scroll_does_not_pay_for_loading():
    # The first batch ends 1-2 screens down, so the first scroll crossed the 1200px margin and
    # loaded the next one in its first frames: 165ms lost over four pages on battery, now 49.
    root = Path(__file__).resolve().parent.parent
    src = (root / "static/js/src/infinite.js").read_text(encoding="utf-8")
    top_up = src.split("function _restTopUp() {", 1)[1].split("\n}\n", 1)[0]
    assert "> _INF_REST_PX) continue;" in top_up, "it has to stop by itself"
    assert "!el.offsetParent" in top_up, "not for the library view that isn't shown"
    assert "window.addEventListener('scroll', () => _scheduleTopUp(_INF_REST_MS)" in src, "only once scrolling stops"
    # Nor for building the top blur: its layers are there before the first pixel.
    css = (root / "static/css/liquid.css").read_text(encoding="utf-8")
    assert ":not(.over-page) .nav-blur-down" not in css


def test_long_lists_have_no_blank_nodes():
    # The line breaks between tags were half of a list's nodes: 7200 of 12088 on Captures.
    from helpers import templates, tight

    assert tight("<b>a</b>\n  <i>b </i> <u>c\nd</u>") == "<b>a</b><i>b </i> <u>c\nd</u>", "a space in a line stays"
    shot = {"content_id": "x", "game_name": "A <b>", "thumbnail_url": "", "full_image_url": ""}
    page = templates.env.get_template("captures_grid.html").render(screenshots=[shot, shot], page=1, has_more=False)
    assert not re.search(r">\s*\n\s*<", page) and "<b>" not in page, "and names are still escaped"
    root = Path(__file__).resolve().parent.parent / "templates"
    for name in ("library_table", "library_grid", "achievements_grid", "captures_by_game", "captures_game_expand"):
        assert "{% filter tight %}" in (root / f"{name}.html").read_text(encoding="utf-8"), name


def test_the_library_lets_go_of_its_list():
    # The whole table stayed in memory for as long as the app was open.
    js = (Path(__file__).resolve().parent.parent / "static/js/src/animations.js").read_text(encoding="utf-8")
    cleanup = js.split("_edgeScaleCleanup = () => {", 1)[1].split("};", 1)[0]
    for held in ("moved.disconnect();", "'scroll', look)", "'resize', look)", "lenis.off('scroll', look)"):
        assert held in cleanup, held


def test_a_page_put_back_makes_no_entrance():
    # The stylesheet's entrances start over with the elements: the covers on the profile tipped up again, and
    # the panel on its way back into one of them landed 40px beside it, 80px too large.
    nav = (Path(__file__).resolve().parent.parent / "static/js/src/nav.js").read_text(encoding="utf-8")
    restore = nav.split("function _restoreMain(main, kept) {", 1)[1].split("\n}\n", 1)[0]
    assert "a instanceof CSSAnimation && a.effect.getComputedTiming().endTime !== Infinity) a.finish();" in restore
    assert restore.index("a.finish()") < restore.index("Dive.align(kept)") < restore.index("Dive.arrived()")


def test_no_digit_is_left_showing_beside_a_number_at_rest():
    # On a tight line the digits over and under it showed until the drums were taken away, and then popped out.
    css = (Path(__file__).resolve().parent.parent / "static/css/library.css").read_text(encoding="utf-8")
    fade = float(re.search(r"\.roll \{.*?padding-block: ([\d.]+)em", css, re.S)[1])
    apart = float(re.search(r"\.roll-strip > span \{[^}]*padding-block: ([\d.]+)em", css)[1])
    assert f"top: -{apart}em" in re.search(r"\.roll-strip \{([^}]*)\}", css)[1], "or the digit stands off its line"
    # A digit is 0.73em high; the tightest line it stands on is 1em.
    assert 1 + 2 * apart - 0.73 / 2 > 0.5 + fade


def test_no_card_throws_a_shadow_under_the_pointer():
    # It rises, and the light in it answers. A shadow of the stylesheet's came on top, on some cards only.
    root = Path(__file__).resolve().parent.parent / "static/css"
    for f in ("achievements", "library", "timeline", "friends", "profile", "profile-hero", "captures", "layout"):
        css = re.sub(r"/\*.*?\*/", "", (root / f"{f}.css").read_text(encoding="utf-8"), flags=re.S)
        assert not re.search(r":hover[^{}]*\{[^}]*(box-shadow|drop-shadow)", css), f


def test_nothing_glows_by_the_stylesheet():
    # Light is the renderer's. Soft glows round a full bar, a full score and a diamond had each a drawing program of
    # their own, built the first time one came into sight.
    root = Path(__file__).resolve().parent.parent / "static/css"
    for f in sorted(root.glob("*.css")):
        if f.name == "bundle.css":
            continue
        css = re.sub(r"/\*.*?\*/", "", f.read_text(encoding="utf-8"), flags=re.S)
        for value in re.findall(r"(?:box-shadow|text-shadow|filter)\s*:([^;}]*)", css):
            for one in re.split(r",(?![^(]*\))", value):
                glow = re.match(r"(?:drop-shadow\()?0 0 (\d+)px (?!\d|-)", one.strip())
                assert not glow or "inset" in one or int(glow[1]) < 3, (f.name, one.strip())


def test_everything_that_comes_in_has_somewhere_to_come_from():
    # A clean-up cut the first of these out, and for a morning nearly every card of the app just stood there.
    root = Path(__file__).resolve().parent.parent
    js = (root / "static/js/src/animations.js").read_text(encoding="utf-8")
    kinds = set(re.findall(r"\.(anim-[a-z-]+)", re.search(r"const ANIM_SEL = ([^;]+);", js)[1]))
    assert {"anim-blur-rise", "anim-pop", "anim-drop", "anim-slide-blur"} <= kinds
    css = re.sub(r"/\*.*?\*/", "", (root / "static/css/animations.css").read_text(encoding="utf-8"), flags=re.S)
    rules = {" ".join(sel.split()): body for sel, body in re.findall(r"([^{};]+)\{([^{}]*)\}", css)}
    for kind in kinds:
        before, there = rules[f".scroll-ready .{kind}"], rules[f".scroll-ready .{kind}.animate-in"]
        assert "opacity: 0" in before and "transition:" in before, kind
        assert re.search(r"transform:|clip-path:", before), kind
        assert "opacity: 1" in there, kind


def test_a_day_is_told_on_glass():
    # A flat dark box that faded. The glass forms once and glides from day to day; of a sweep it takes the latest.
    root = Path(__file__).resolve().parent.parent
    js = (root / "static/js/src/heatmap.js").read_text(encoding="utf-8")
    assert "Materialize.show(el, 'show')" in js and "Motion.curve(1, 0, 0," in js
    assert "_hmDrag || pageMoves()" in js and "_dayTip.hide(true);" in js.split("onPageLeave(", 1)[1][:60]
    assert "setTimeout(show, wait, cell, text)" in js, "every day of a sweep made each fourth frame late"
    css = (root / "static/css/heatmap.css").read_text(encoding="utf-8")
    assert "width: 268px;" in css.split(".hm-tip {", 1)[1].split("}", 1)[0], (
        "another width is another map for its glass"
    )


def test_a_list_that_waits_stays_as_it_is():
    # That it waits shows in the topbar (waiting.js). It went grey as well, and all the glass on the page stood still.
    root = Path(__file__).resolve().parent.parent
    src = "".join(f.read_text(encoding="utf-8") for f in (root / "static/js/src").glob("*.js"))
    assert "table-loading" not in src and "fb-loading" not in src
    assert "htmx:beforeSend" in (root / "static/js/src/waiting.js").read_text(encoding="utf-8")


def test_there_is_one_bar():
    # Six kinds of them, each with its own height, colour and way to move; and a shine, a pulse and a flash that ran
    # beside the light and the springs the rest of the app has.
    root = Path(__file__).resolve().parent.parent
    pages = "".join(f.read_text(encoding="utf-8") for f in (root / "templates").glob("*.html"))
    for old in ("progress-bar-", "milestone-bar", "profile-np-bar", 'class="rarity-bar"'):
        assert old not in pages, old
    css = {f.name: f.read_text(encoding="utf-8") for f in (root / "static/css").glob("*.css") if f.name != "bundle.css"}
    for old in ("bar-shine", "online-pulse", "row-flash", "btn-press", "toast-progress", "nav-liquid-sweep"):
        assert not any(old in text for text in css.values()), old
    bar = css["meter.css"]
    assert ".animate-in .meter.flows > i" in bar, "it fills as its card comes in"
    for name in ("library_table", "library_grid", "macros"):
        rows = (root / f"templates/{name}.html").read_text(encoding="utf-8")
        assert "meter flows" not in rows, "a layer for every row's bar was half the late frames of a fling"


def test_the_topbars_drop_is_practised_as_large_as_it_is():
    act = (Path(__file__).resolve().parent.parent / "static/js/src/rehearse.js").read_text(encoding="utf-8")
    lens = act.split("name: 'lens'", 1)[1].split("name: 'panel'", 1)[0]
    assert "querySelectorAll('.nav-pill .nav-link')" in lens and "bar.height" in lens


async def test_closing_the_app_is_no_crash(monkeypatch):
    import asyncio

    import scheduler
    import sync

    async def stopped():
        raise asyncio.CancelledError

    monkeypatch.setattr(sync, "warm_capture_thumbs", stopped)
    await scheduler.scheduled_capture_thumbs()


def test_a_picture_is_only_a_picture():
    # Glows, rings, blurred copies and a shadow of its own under the pointer, each in another way: the light
    # on a card is the renderer's (glass-light.js), and a picture has its corners and nothing else.
    root = Path(__file__).resolve().parent.parent
    pictures = (
        "hero-image|hero-image-wrap|showcase-icon|ach-grid-icon|game-thumb|lib-grid-art|pc-cover|tw-cover|tw-img|"
        "capture-thumb|profile-hero-pic|profile-np-art|nav-avatar|friend-avatar|near-completion-img|ms-pic|"
        "timeline-event-img|tl-pic|playing-game-img|captures-game-icon|ach-group-img"
    )
    old = re.compile(r"(?<![\w-])(box-shadow|filter|animation|border)\s*:")
    for f in sorted((root / "static/css").glob("*.css")):
        if f.name == "bundle.css":
            continue
        css = re.sub(r"/\*.*?\*/", "", f.read_text(encoding="utf-8"), flags=re.S)
        for sel, body in re.findall(r"([^{}]+)\{([^{}]*)\}", css):
            if f.name == "corners.css" and "border-image: var(--rim, var(--rim-l)) 64 stretch;" in body:
                continue  # the light at its edge: one rule and one small image for all of them
            for one in sel.split(","):
                if not re.search(rf"\.({pictures})(?![\w-])[^\s>]*( img)?$", one.strip()):
                    continue
                # Grey says that it is not unlocked yet, and the wall's covers come in (trophywall.css).
                assert not old.search(body) or "tw-land" in one, (f.name, one.strip(), old.search(body)[0])


def test_nothing_on_a_card_stays_behind_when_it_flies():
    # A card is hidden while its copy flies (dive.js). What is `visible` by itself is not hidden with it: the
    # texts of an unfolded Timeline card were seen twice on the way back.
    root = Path(__file__).resolve().parent.parent
    for f in sorted((root / "static/css").glob("*.css")):
        if f.name == "bundle.css":
            continue
        css = re.sub(r"/\*.*?\*/", "", f.read_text(encoding="utf-8"), flags=re.S)
        for sel, _ in re.findall(r"([^{}]+)\{[^{}]*(?<!content-)visibility:\s*(visible)", css):
            assert re.search(r"\.(lightbox|hm-tip)\b", sel), (f.name, sel.strip())  # these lie on no card


def test_no_page_is_held_once_it_is_gone():
    # One element in a variable keeps its whole page: after two rounds through the app 35,000 nodes were in
    # memory, for a page of 1,500. Each of these held one: the viewer two thirds, the renderer, the calendars.
    js = Path(__file__).resolve().parent.parent / "static/js"
    src = {
        f: (js / f"src/{f}.js").read_text(encoding="utf-8") for f in ("lightbox", "heatmap", "timeline", "segmented")
    }
    assert "onPageLeave(() => { _lightboxItems = []; _lightboxDirty = true; _blurred = null; });" in src["lightbox"]
    assert "_hmObsRef = _hmFinishDrag = _hmDrag = null;" in src["heatmap"].split("onPageLeave(", 1)[1]
    assert "el: null, dropdown: null, from: null" in src["timeline"].split("onPageLeave(", 1)[1]
    assert "onPageGone((gone) =>" in src["segmented"]
    gpu = (js / "glass-webgpu.js").read_text(encoding="utf-8")
    fresh = gpu.split("function cacheElements() {", 1)[1].split("querySelectorAll(GLASS_SEL)", 1)[0]
    for name in ("_cachedEls", "_cachedLight", "_cachedAnimAncestor"):
        assert f"{name} = [];" in fresh, name
    assert (
        "initTimelineCalendar();"
        in (js / "src/nav.js")
        .read_text(encoding="utf-8")
        .split("function _restoreMain", 1)[1]
        .split("Rehearse.schedule();", 1)[0]
    ), "a kept page's calendar is back at work"


def test_a_header_keeps_its_glass():
    root = Path(__file__).resolve().parent.parent / "static"
    # In a page that fades, or is told that it will, a backdrop filter sees nothing of what is under the page.
    base = (root / "css/base.css").read_text(encoding="utf-8")
    assert "main.is-behind { will-change: transform; }" in base
    dive = (root / "js/src/dive.js").read_text(encoding="utf-8")
    assert "heads: headers(main, at)" in dive and dive.count("drop(scene);") == 2 and dive.count("drop(mine);") == 1


def test_a_card_that_has_come_in_is_let_go():
    # Entrances are transitions, and only an animation's end was listened for: every card that had come in
    # was measured in every frame after that (6400 times in one small scroll on Friends, now 80).
    gpu = (BASE_DIR / "static/js/glass-webgpu.js").read_text(encoding="utf-8")
    panels = gpu.split("function collectPanels(", 1)[1].split("\n    }\n", 1)[0]
    assert "if (_atRest(_cachedEls[i])) _animActive[i] = 0;" in panels
    # What lies in a card that came in is taken up once, not again in every frame.
    assert "if (!_ancestorIn[i]) { _ancestorIn[i] = 1; _animActive[i] = 1;" in panels
    # A card that is glass itself takes the glass in it along (the notes field in a game's card): also when it
    # is still on its way as the list of panels is made anew.
    mark = gpu.split("function _markAnim(target, val) {", 1)[1].split("\n    }\n", 1)[0]
    assert "if (!arr) return;" in mark and mark.index("_ancestorToIdx.get(target)") < mark.index("if (!arr) return;")
    seeded = gpu.split("var ti = _elIndex.get(tgt);", 1)[1].split("var alist2", 1)[0]
    assert "continue" not in seeded
    # A row at the edge of the window shrinks: its glass has to come along (it was 48px too wide).
    rows = (BASE_DIR / "static/js/src/animations.js").read_text(encoding="utf-8")
    assert "if (window.followGlass) followGlass(row);" in rows.split("'--edge-scale'", 1)[1][:120]

    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    at_rest = "function _atRest(el) {" + gpu.split("function _atRest(el) {", 1)[1].split("\n    }\n", 1)[0] + "\n}"
    script = """
    const el = (anims, parentElement = null) => ({ parentElement, getAnimations: () => anims });
    const anim = (playState, iterations = 1, pending = false) => ({ playState, pending, effect: { getComputedTiming: () => ({ iterations }) } });
    let _jsMoving = new Set();
    const said = [
        _atRest(el([])), _atRest(el([anim('finished')])), _atRest(el([anim('running', Infinity)])),
        _atRest(el([anim('running')])),                     // also one still waiting for its turn: it reads 'running'
        _atRest(el([], el([anim('running')]))),             // what it lies in is on its way
        _atRest(el([anim('paused', 1, true)])),
    ];
    const card = { parentElement: null, getAnimations: () => [], contains: (x) => x === inner }, inner = el([], card);
    _jsMoving.add(card);
    said.push(_atRest(card), _atRest(inner));               // moved by script (press.js, dive.js)
    console.log(JSON.stringify(said));
    """
    done = subprocess.run([node, "-"], input=at_rest + script, capture_output=True, encoding="utf-8", check=True)
    assert json.loads(done.stdout) == [True, True, True, False, False, False, False, False]


def test_the_same_picture_is_not_drawn_twice():
    # A topbar button moves by script and has no glass here: the whole window was drawn a hundred times over for
    # six presses, and Chrome did all the glass above the canvas again each time.
    gpu = (BASE_DIR / "static/js/glass-webgpu.js").read_text(encoding="utf-8")
    render = gpu.split("function render(doAurora, frameScrollY) {", 1)[1].split("\n    }\n", 1)[0]
    asks = "if (!setGlassUniforms(frameScrollY, lightOn) && !doAurora) return;"
    assert render.index(asks) < render.index("getCurrentTexture()"), "taking the canvas's next picture means drawing it"
    assert "_coversNew = true;" in gpu.split("upload: function (layer, levels) {", 1)[1].split("},", 1)[0]
    # The covers' colours in the background: sixty times a second, not as often as the screen can.
    assert "if (lights.settle(_frameDt)) _inksMoved = true;" in gpu and "INK_INTERVAL_MS = 1000 / 60;" in gpu
    assert "_inksMoved ||" in gpu.split("function moreFrames() {", 1)[1].split("\n    }", 1)[0], (
        "the last step has to come"
    )
    # The light under the pointer costs nothing while there is none.
    core = (BASE_DIR / "static/js/glass-core.js").read_text(encoding="utf-8")
    light = core.split("name: 'touchLight'", 1)[1].split("name: 'edgeMirror'", 1)[0]
    assert light.index("if (uniforms.touch.z > 0.0 || uniforms.touchLift > 0.0) {") < light.index("exp(")

    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    news = "function setGlassUniforms(" + gpu.split("function setGlassUniforms(", 1)[1].split("\n    }\n", 1)[0] + "\n}"
    script = """
    let vpW = 1536, vpH = 864, _calm = 0, touch = { lift: 0, x: 5, y: 5, on: 0, reach: 90 };
    let _buffDirty = false, _coversNew = false, panelCount = 7, _glassPaused = false, _fieldShown = true, _fieldDirty = false;
    let _drawnPanels = 7, _drawnHidden = false;
    const glassUniformData = new Float32Array(12), _drawnUniforms = new Float32Array(12);
    const drawn = () => { setGlassUniforms(100.3, true); _drawnUniforms.set(glassUniformData); };
    const after = (change, undo) => { drawn(); change(); const n = setGlassUniforms(100.3, true); undo(); return n; };
    drawn();
    console.log(JSON.stringify([
        setGlassUniforms(100.3, true),
        setGlassUniforms(101, true), setGlassUniforms(100.3, false),
        after(() => { _buffDirty = true; }, () => { _buffDirty = false; }),
        after(() => { _coversNew = true; }, () => { _coversNew = false; }),
        after(() => { panelCount = 6; }, () => { panelCount = 7; }),
        after(() => { touch.on = 0.5; }, () => { touch.on = 0; }),
        after(() => { _calm = 0.2; }, () => { _calm = 0; }),
        after(() => { _fieldDirty = true; }, () => { _fieldDirty = false; }),
        after(() => { _glassPaused = true; }, () => { _glassPaused = false; }),
        after(() => { vpW = 1500; }, () => { vpW = 1536; }),
    ]));
    // Only the background: it doesn't move with the page, but it does fill the window.
    panelCount = _drawnPanels = 0; _fieldShown = false;
    setGlassUniforms(100.3, false); _drawnUniforms.set(glassUniformData);
    const scrolled = setGlassUniforms(900, false); vpH = 700;
    console.log(JSON.stringify([scrolled, setGlassUniforms(100.3, false)]));
    """
    done = subprocess.run([node, "-"], input=news + script, capture_output=True, encoding="utf-8", check=True)
    full, bare = map(json.loads, done.stdout.splitlines())
    same, *changed = full
    assert same is False and all(changed)
    # Deep in Captures no glass is in sight: of 60 pictures a second 30 were the one before.
    assert bare == [False, True]


def test_the_css_glass_comes_back_when_the_gpus_cannot():
    # It was switched off before the shaders were there. One that would not build left cards with neither.
    gpu = (BASE_DIR / "static/js/glass-webgpu.js").read_text(encoding="utf-8")
    back = gpu.split("function handBack(reason, err) {", 1)[1].split("\n    }\n", 1)[0]
    assert "_lost = true;" in back and "classList.remove('glass-refract')" in back
    failed = gpu.split("window.__glassFrame = function (t) {", 1)[1].split(".catch(function (err) {", 1)[1]
    assert "handBack('shaders failed', err);" in failed.split("\n    });", 1)[0]
    assert "handBack('device lost: '" in gpu
    # Nor may a window that gets wide again bring the class back without the glass.
    assert "} else if (!_lost) {" in gpu.split("function handleMobile(mq) {", 1)[1].split("\n    }\n", 1)[0]


def test_an_instant_page_up_lands_on_visible_rows():
    # A 646 px step on a 788 px window left nine rows below half opacity.
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    src = (BASE_DIR / "static/js/src/animations.js").read_text(encoding="utf-8")
    speed = src[src.index("const _REVEAL_FAST_SCROLL_V") : src.index("// While the page flies past")]
    script = """
    globalThis.window = globalThis;
    window.addEventListener = () => {};
    window.lenis = { on() {}, animatedScroll: 0, velocity: 0 };
    const innerHeight = 788, frameMs = () => 1000 / 60;
    let t = 0;
    const performance = {now: () => t};
    SPEED
    function land(y, v = 0) {
        t += 250;
        lenis.animatedScroll = y;
        lenis.velocity = v;
        _seeLeap();
        return _scrollingFast();
    }
    console.log(JSON.stringify([land(2000), land(1354), land(1330), land(1976), land(0), land(280), land(260, -20)]));
    """.replace("SPEED", speed)
    done = subprocess.run([node, "-"], input=script, capture_output=True, encoding="utf-8", check=True)
    assert json.loads(done.stdout) == [True, True, False, True, False, False, False]


def test_fast_is_as_fast_on_every_screen(client):
    # Lenis says how far the page went in a frame. At 144Hz that is less than half, and a fling was never fast:
    # what is left out while the page flies past was all done, on the screens with the least time for it.
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    html = client.get("/").text
    loop = "var raf = 0, woken" + html.split("var raf = 0, woken", 1)[1].split("    })();", 1)[0]
    speed = (BASE_DIR / "static/js/src/animations.js").read_text(encoding="utf-8")
    speed = "const _REVEAL_FAST" + speed.split("const _REVEAL_FAST", 1)[1].split("\n\n", 1)[0]
    script = """
    let next = null, busy = true;
    globalThis.requestAnimationFrame = (f) => { next = f; return 1; };
    globalThis.cancelAnimationFrame = () => { next = null; };
    globalThis.window = globalThis;
    globalThis.addEventListener = () => {}; globalThis.scrollY = 0; globalThis.innerHeight = 800;
    window.lenis = { on() {}, raf() {}, time: 0, isAnimating: false, velocity: 0 };
    window.__glassFrame = () => busy;
    """
    run = """
    let t = 1000;
    const turn = (ms, n) => { for (let i = 0; i < n; i++) { t += ms; const f = next; f(t); } };
    const said = [];
    const look = (perSecond) => { lenis.velocity = perSecond * frameMs() / 1000; said.push([+frameMs().toFixed(1), _scrollingFast()]); };
    wakeFrames();
    turn(1, 1); look(6000);                     // nothing known yet: 60Hz
    turn(1000 / 144, 20); look(6000); look(1200);
    turn(30, 3); look(6000);                    // a few late frames say nothing
    busy = false; turn(1000 / 144, 1); busy = true; t += 5000; wakeFrames(); turn(1000 / 144, 2); look(6000);     // nor does a rest
    turn(40, 20); look(6000); look(1200);       // a slow computer is no slow screen
    console.log(JSON.stringify(said));
    """
    done = subprocess.run(
        [node, "-"], input=script + loop + speed + run, capture_output=True, encoding="utf-8", check=True
    )
    fast, slow = [6.9, True], [6.9, False]
    assert json.loads(done.stdout) == [[16.7, True], fast, slow, fast, fast, [16.7, True], [16.7, False]]
    wall = (BASE_DIR / "static/js/src/trophywall.js").read_text(encoding="utf-8")
    assert "lenis.velocity" not in wall and "_scrollSpeed() > 20" in wall


def test_the_font_is_fetched_once_and_early(client):
    # It had no version, so it was asked for again on every load, and only once the stylesheet was in.
    import helpers

    html = client.get("/").text
    url = helpers.static_url("fonts/inter.woff2")
    assert "?v=" in url and f'<link rel="preload" href="{url}" as="font" type="font/woff2" crossorigin>' in html
    helpers.build_css_bundle()
    css = (BASE_DIR / "static/css/bundle.css").read_text(encoding="utf-8")
    assert f"url('{url}')" in css and "url('/static/fonts/inter.woff2')" not in css, "or it is loaded twice"
    # Every picture comes through /img: connections to Xbox's own hosts were opened for nothing.
    assert 'rel="preconnect"' not in html and 'rel="dns-prefetch"' not in html


def test_ancestors_are_asked_once_and_timing_is_only_there_when_asked_for():
    gpu = (BASE_DIR / "static/js/glass-webgpu.js").read_text(encoding="utf-8")
    # Timing changes what the device is, and with that what its shaders are kept under on disk.
    assert "timed ? adapter.requestDevice({ requiredFeatures: ['timestamp-query'] }) : adapter.requestDevice()" in gpu
    assert "localStorage.getItem('gpu-times') === '1' && adapter.features.has('timestamp-query')" in gpu
    assert "var timer = timed ? gpuTimer() : null;" in gpu

    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    held = "function _heldBy(anc) {" + gpu.split("function _heldBy(anc) {", 1)[1].split("\n    }\n", 1)[0] + "\n}"
    script = """
    let asked = 0;
    const _held = new Map(), el = (position, parentElement) => ({ position, parentElement });
    globalThis.getComputedStyle = (e) => { asked++; return e; };
    const body = el('static', null);
    globalThis.document = { body };
    const main = el('relative', body), list = el('static', main), bar = el('fixed', body), row = el('static', bar), head = el('sticky', list);
    const said = [_heldBy(list), _heldBy(list), _heldBy(main), _heldBy(row), _heldBy(row), _heldBy(el('static', head)), _heldBy(body)];
    console.log(JSON.stringify([said, asked]));
    """
    done = subprocess.run([node, "-"], input=held + script, capture_output=True, encoding="utf-8", check=True)
    assert json.loads(done.stdout) == [["", "", "", "fixed", "fixed", "sticky", ""], 6]
    assert "_held.clear();" in gpu.split("function cacheElements() {", 1)[1].split("\n    }\n", 1)[0]


@pytest.mark.parametrize("hz", [60, 120, 144])
def test_a_glow_alone_is_drawn_sixty_times_a_second_on_a_fast_screen(hz):
    # A 144Hz screen had the whole window's glass drawn 144 times a second for a cover's light fading.
    gpu = (BASE_DIR / "static/js/glass-webgpu.js").read_text(encoding="utf-8")
    loop = gpu.split("    function frame(t) {", 1)[1].split("\n    }\n", 1)[0]
    waits = "if (!doAurora && glowWaits(t, frameScrollY)) { _heldDt += _frameDt; return; }"
    assert loop.index("touch.step(_frameDt);") < loop.index(waits) < loop.index("_frameDt += _heldDt;")
    assert loop.index("_frameDt += _heldDt;") < loop.index("collectPanels(frameScrollY);"), "the fade would take longer"
    assert loop.rstrip().endswith("_drawnAt = t;")

    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    asks = "function glowWaits(" + gpu.split("function glowWaits(", 1)[1].split("\n    }\n", 1)[0] + "\n}"
    script = """
    const INK_INTERVAL_MS = 1000 / 60, lights = { busy: true }, touch = { busy: false }, _jsMoving = new Set();
    let _drawnAt = -1e9, _inksMoved = false, _lastRenderScrollY = 0, _anyAnimating = false, _forceFrames = 0;
    let _layoutDirty = false, _rectValid = true;
    const second = () => {
        let drawn = 0;
        _drawnAt = -1e9;
        for (let i = 0; i < HZ; i++) { const t = i * 1000 / HZ; if (!glowWaits(t, 0)) { drawn++; _drawnAt = t; } }
        return drawn;
    };
    const glow = second(), all = [];
    // Whatever moves, or has to be measured again, goes at the screen's own pace.
    _jsMoving.add(1); all.push(second()); _jsMoving.clear();
    touch.busy = true; all.push(second()); touch.busy = false;
    _anyAnimating = true; all.push(second()); _anyAnimating = false;
    _forceFrames = 2; all.push(second()); _forceFrames = 0;
    _layoutDirty = true; all.push(second()); _layoutDirty = false;
    _rectValid = false; all.push(second()); _rectValid = true;
    _lastRenderScrollY = 5; all.push(second()); _lastRenderScrollY = 0;
    lights.busy = false; all.push(second());
    console.log(JSON.stringify([glow, all]));
    """
    done = subprocess.run(
        [node, "-"], input=f"const HZ = {hz};" + asks + script, capture_output=True, encoding="utf-8", check=True
    )
    glow, everything_else = json.loads(done.stdout)
    assert 55 <= glow <= 75 and everything_else == [hz] * 8


def test_the_background_rests_under_an_open_capture():
    # It lies under a blur as large as the window there, which was worked out anew 200 times in the 10s after a key.
    gpu = (BASE_DIR / "static/js/glass-webgpu.js").read_text(encoding="utf-8").replace("\r\n", "\n")
    viewer = (BASE_DIR / "static/js/src/lightbox.js").read_text(encoding="utf-8")
    assert viewer.count("_restBackground(true);") == 1 and viewer.count("_restBackground(false);") == 3
    assert "holdAurora(on, 'viewer')" in viewer
    opens = viewer.split("lb.classList.add('active');", 1)[1].split("Zoom.open(", 1)[0]
    assert "_restBackground(true);" in opens, "before it flies"
    back = viewer.split("function _lightboxBack(", 1)[1].split("\n}", 1)[0]
    assert back.index("Zoom.close(") < back.index("_restBackground(false)"), "and until it is back in its card"

    left = viewer.split("addEventListener('fullscreenchange'", 1)[1]
    assert "else if (!viewer.classList.contains('active')) { Zoom.stop(); _restBackground(false); }" in left, (
        "closed as it still grew into fullscreen, it rested for good"
    )

    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    hold = "var _holders" + gpu.split("    var _holders", 1)[1].split("\n    };\n", 1)[0] + "\n};"
    script = """
    globalThis.window = globalThis; let _auroraHeld = false, woken = 0; const wakeAurora = () => woken++;
    HOLD
    const seen = [], now = () => seen.push([_auroraHeld, woken]);
    holdAurora(true, 'viewer'); now(); holdAurora(true); now(); holdAurora(false); now(); holdAurora(false, 'viewer'); now();
    console.log(JSON.stringify(seen));
    """.replace("HOLD", hold)
    done = subprocess.run([node, "-"], input=script, capture_output=True, encoding="utf-8", check=True)
    assert json.loads(done.stdout) == [[True, 0], [True, 0], [True, 0], [False, 1]], "the palette closed over it"


def test_rehearsals_resume_the_clock_without_counting_as_input():
    # The long breaks between the last acts used to start a fresh run of the background each time.
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    gpu = (BASE_DIR / "static/js/glass-webgpu.js").read_text(encoding="utf-8")
    hold = gpu[gpu.index("    var _holders") : gpu.index("    ['wheel', 'keydown'")]
    script = """
    globalThis.window = globalThis;
    let _auroraHeld = true, ticks = 0, t = 10;
    const wakeFrames = () => ticks++, performance = {now: () => t};
    HOLD
    const seen = [], now = () => seen.push([_auroraHeld, _lastActive, ticks]);
    t = 8000; holdAurora(false, 'rehearsal'); now();
    holdAurora(true, 'rehearsal');
    t = 8500; wakeAurora();
    t = 8550; holdAurora(false, 'rehearsal'); now();
    holdAurora(true); holdAurora(true, 'rehearsal'); holdAurora(false, 'rehearsal'); now();
    t = 9200; holdAurora(false); now();
    console.log(JSON.stringify(seen));
    """.replace("HOLD", hold)
    done = subprocess.run([node, "-"], input=script, capture_output=True, encoding="utf-8", check=True)
    assert json.loads(done.stdout) == [[False, 10, 1], [False, 8500, 3], [True, 8500, 3], [False, 9200, 4]]


def test_background_only_spaces_out_the_last_steps_towards_rest():
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    gpu = (BASE_DIR / "static/js/glass-webgpu.js").read_text(encoding="utf-8")
    pace = gpu[gpu.index("        var minPace = awake") : gpu.index("        var doAurora =")]
    script = """
    function rate(_drift, awake = false, _auroraHeld = false, _flowMix = 1, _flowVel = 0) {
        PACE
        return pace;
    }
    const normal = [0, 0.02, 0.1, 0.3, 0.5, 0.8, 1];
    const active = normal.map(d => rate(d, true));
    const held = normal.map(d => rate(d, false, true));
    const coast = normal.map(d => rate(d));
    const moving = [rate(.02, false, false, .9), rate(.02, false, false, 1, -.01)];
    console.log(JSON.stringify({active, held, coast, moving}));
    """.replace("PACE", pace)
    done = subprocess.run([node, "-"], input=script, capture_output=True, encoding="utf-8", check=True)
    got = json.loads(done.stdout)
    assert got["active"] == got["held"] == [0.5, 0.5, 0.5, 0.5, 0.5, 0.8, 1]
    assert got["moving"] == [1, 1], "scroll carry and a change of art must keep up"
    assert got["coast"] == pytest.approx([0.2, 0.2, 0.3, 0.5, 0.5, 0.8, 1])


def test_only_the_panels_need_the_blur_pyramid():
    # A stretch of captures has no WebGPU panels. The first one back can arrive
    # between background updates, or after the background has gone to sleep.
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    gpu = (BASE_DIR / "static/js/glass-webgpu.js").read_text(encoding="utf-8")
    body = gpu.split("function render(doAurora, frameScrollY) {", 1)[1]
    passes = body[body.index("if (doAurora) _blurPending") : body.index("// Glass uniforms + panel storage")]
    script = """
    let _blurPending = false;
    const auroraUniformData = [], lights = { inks: [] }, flow = { INKS: 0 };
    const vpW = 1, vpH = 1, _flowTime = 0, _flowOffset = 0, _flowMix = 0;
    const device = { queue: { writeBuffer() {} } }, auroraUniformBuf = {};
    const viewFlow = {}, auroraPipeline = {}, auroraBindGroup = {};
    const viewAurora = {}, upscalePipeline = {}, upscaleBindGroup = {};
    const blurSteps = [{}, {}, {}], softPipeline = {}, gaussPipeline = {};
    function draw(doAurora, panelCount) {
        const labels = [], stamps = [];
        const timer = {pass(name, first, last) { if (first) stamps.push('start'); if (last) stamps.push('end'); }};
        const encoder = {beginRenderPass({label}) {
            labels.push(label);
            return {setPipeline() {}, setBindGroup() {}, draw() {}, end() {}};
        }};
        PASSES
        if (stamps.join() !== (labels.length ? 'start,end' : '')) throw Error('unpaired timestamps');
        return labels;
    }
    console.log(JSON.stringify([draw(true,0), draw(true,0), draw(false,1), draw(false,1),
                                draw(true,2), draw(false,0), draw(false,1)]));
    """.replace("PASSES", passes)
    done = subprocess.run([node, "-"], input=script, capture_output=True, encoding="utf-8", check=True)
    background = ["flow", "flow-up"]
    blur = [f"blur-step {i}" for i in range(3)]
    assert json.loads(done.stdout) == [background, background, blur, [], background + blur, [], []]
    soft = gpu.split("var SOFT_FS_WGSL", 1)[1].split("`;", 1)[0]
    assert soft.count("textureSampleLevel(") == 4, "level 0 is one pass of four reads, not two of seven"


def test_the_pointers_canvas_is_timed_apart_from_the_glass():
    # It is drawn on its own. Left out, the glass seemed to cost less than it does while the pointer moves.
    gpu = (BASE_DIR / "static/js/glass-webgpu.js").read_text(encoding="utf-8")
    spot = gpu.split("function drawSpot(scrollY) {", 1)[1].split("\n    }\n", 1)[0]
    steps = [
        "if (same) return;",
        "timer.begin()",
        "timer.pass('pointer', true, true)",
        "timer.copy(encoder)",
        "queue.submit(",
        "timer.read()",
    ]
    at = [spot.index(step) for step in steps]
    assert at == sorted(at)

    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    timer = "var GROUPS = " + gpu.split("var GROUPS = ", 1)[1].split(";", 1)[0] + ";\n"
    timer += "function gpuTimer() {" + gpu.split("function gpuTimer() {", 1)[1].split("\n    }\n", 1)[0] + "\n}"
    script = """
    globalThis.window = globalThis;
    globalThis.GPUBufferUsage = {}; globalThis.GPUMapMode = {};
    console.table = undefined;
    // A card whose passes take what they are told to, and whose answers come only at the end.
    const waiting = [], device = {
        createQuerySet: ({ count }) => new BigInt64Array(count),
        createBuffer: ({ size }) => ({
            data: new BigInt64Array(size / 8), unmap() {}, getMappedRange() { return this.data.buffer; },
            mapAsync() { return new Promise((done) => waiting.push(done)); },
        }),
    };
    const encoder = {
        resolveQuerySet: (set, from, n, to) => to.data.set(set),
        copyBufferToBuffer: (from, a, to) => to.data.set(from.data),
    };
    const timer = gpuTimer();
    const draw = (name, ms) => {
        timer.begin();
        const at = timer.pass(name, true, true);
        if (at) { at.querySet[at.beginningOfPassWriteIndex] = 0n; at.querySet[at.endOfPassWriteIndex] = BigInt(ms * 1e6); }
        timer.copy(encoder);
        timer.read();
    };
    for (let i = 0; i < 3; i++) { draw('screen', 4); draw('pointer', 1); }     // three frames before the first answer
    const asked = waiting.length;
    waiting.forEach((done) => done());
    setTimeout(() => {
        const said = gpuTimes();
        console.log(JSON.stringify([asked, said.screen['average ms'], said.pointer['average ms'], said.background['average ms']]));
    });
    """
    done = subprocess.run([node, "-"], input=timer + script, capture_output=True, encoding="utf-8", check=True)
    assert json.loads(done.stdout) == [6, 4, 1, 0]


def test_sync_is_rehearsed_before_what_is_rarely_opened():
    # It is pressed within seconds of opening the app; its turn came after 19s, and it froze for up to 550ms.
    src = (BASE_DIR / "static/js/src/rehearse.js").read_text(encoding="utf-8")
    turns = re.findall(r"\[([^\[\]]*)\]", src.split("const TURNS = [", 1)[1].split("]];", 1)[0] + "]")
    at = {name: i for i, turn in enumerate(turns) for name in re.findall(r"'([^']+)'", turn)}
    assert at["game"] < at["label"] < min(at[n] for n in ("viewer", "panel", "palette", "lift", "sheet", "toast"))


def test_a_view_leaves_before_the_other_comes_and_can_turn_round():
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    src = (BASE_DIR / "static/js/src/animations.js").read_text(encoding="utf-8").replace("\r\n", "\n")
    code = "let _viewExit = null;" + src.split("let _viewExit = null;", 1)[1].split("onPageLeave(", 1)[0]
    page = """
        const timers = [], shown = [];
        let reduced = false;
        const Sight = { look() {} }, back = [];
        const LiquidMotion = { reduced: () => reduced }, _markLeaving = (v) => { v.on = true; return 180; }, _settle = () => {}, _turnBack = (el) => back.push(el);
        const requestAnimationFrame = (f) => f(), setTimeout = (f, ms) => timers.push([f, ms]), run = () => timers.splice(0).forEach(([f]) => f());
        const view = (offsetWidth) => { const c = new Set(); return { offsetWidth, c, querySelectorAll() { return this.on ? (this.on = false, [this]) : []; }, classList: { add: (n) => c.add(n), remove: (...n) => n.forEach((x) => c.delete(x)) } }; };
        const table = view(900), grid = view(0), say = (n) => (enter) => shown.push([n, enter]), out = {};
        const take = () => [shown.splice(0), [...table.c], [...grid.c]];
        leaveView(table, grid, true, say('grid')); out.leaving = [...take(), timers[0][1]]; run(); out.there = take();
        leaveView(table, grid, true, say('grid')); leaveView(grid, table, false, say('table')); out.round = take(); out.glides = back.splice(0).length; run(); out.after = take();
        leaveView(table, grid, true, say('grid')); leaveView(table, grid, true, say('grid')); run(); out.twice = take();
        leaveView(grid, table, false, say('table')); out.unseen = take();
        reduced = true; leaveView(table, grid, true, say('grid')); out.still = take(); out.others = back.length;
        console.log(JSON.stringify(out));
    """
    got = json.loads(
        subprocess.run([node, "-"], input=code + page, capture_output=True, encoding="utf-8", check=True).stdout
    )
    assert got["leaving"] == [[], [], [], 168], "nothing is shown yet, and nothing cut off while it fades"
    assert got["there"] == [[["grid", 1]], [], []]
    assert got["round"] == got["after"] == [[], [], []], "turned round, it just goes back"
    assert got["glides"] == 1 and got["others"] == 0, "from where it is: it was set in its place, in one frame"
    assert got["twice"][0] == [["grid", 1]], "once"
    assert got["unseen"][0] == [["table", 0]] and got["still"][0] == [["grid", 0]], "at once"


def test_a_bundle_that_changed_has_another_address(tmp_path, monkeypatch):
    # By the newest of its parts: with one taken out it was the same address, which a browser keeps for a year.
    monkeypatch.setattr(helpers, "BASE_DIR", tmp_path)
    (tmp_path / "static").mkdir()
    out = tmp_path / "static" / "out.css"
    for name in ("a.css", "b.css"):
        (tmp_path / "static" / name).write_text(name)
        os.utime(tmp_path / "static" / name, (100, 100))
    helpers._build_bundle(["a.css", "b.css"], out, "/* {} */")
    os.utime(out, (1, 1))
    both = helpers._build_bundle(["a.css", "b.css"], out, "/* {} */")
    assert both == helpers._build_bundle(["a.css", "b.css"], out, "/* {} */"), "one that did not change keeps it"
    assert helpers._build_bundle(["a.css"], out, "/* {} */") != both


def test_a_list_that_is_replaced_goes_at_once():
    # htmx took leave of every element in it, one by one: 24,566 of a long Timeline, 0.2s in which nothing moved.
    root = Path(__file__).resolve().parent.parent
    pages = "".join(p.read_text(encoding="utf-8") for p in (root / "templates").glob("*.html"))
    library = (root / "static/js/src/library.js").read_text(encoding="utf-8")
    replaced = set(re.findall(r'hx-target="(#[\w-]+)"', pages)) | set(re.findall(r"target: '(#[\w-]+)'", library))
    src = (root / "static/js/src/infinite.js").read_text(encoding="utf-8")
    lists = set(re.search(r"const LISTS = '([^']+)'", src)[1].split(", "))
    assert lists == replaced - {"#main", "#heatmap-content"}  # a page is kept (nav.js), the calendar is small
    assert "if (shouldSwap && target.matches(LISTS)) target.replaceChildren();" in src


def test_the_wheel_belongs_to_what_scrolls_by_itself():
    # Over the menu of 463 games, and over a long note, it scrolled the page.
    root = Path(__file__).resolve().parent.parent
    shell = (root / "templates/_shell_main_close.html").read_text(encoding="utf-8")
    css = "".join(p.read_text(encoding="utf-8") for p in (root / "static/css").glob("*.css") if p.name != "bundle.css")
    own = {
        m.split("{")[0].strip()
        for m in re.findall(r"[^{}]+\{[^{}]*overflow-y:\s*(?:auto|scroll)", re.sub(r"/\*.*?\*/", "", css, flags=re.S))
    }
    assert own == {".fmenu-list", ".cmd-results"}, (
        "a new one has to be said in lenisOpts.prevent, or wear data-lenis-prevent"
    )
    assert "el.localName === 'textarea' || el.className === 'fmenu-list'" in shell and 'id="cmd-palette"' in shell


def test_all_are_looked_at_before_the_first_is_changed():
    # In turns, every look has the page worked out anew: Select All of 20,000 captures took 5.7s, closing a day of
    # 2,143 achievements 4.8s.
    src = Path(__file__).resolve().parent.parent / "static/js/src"
    select = (
        (src / "captures.js")
        .read_text(encoding="utf-8")
        .split("function selectAllCaptures() {", 1)[1]
        .split("\n}\n", 1)[0]
    )
    assert select.index("Sight.rect(card)") < select.index("for (const card of cards)") < select.index("classList.add")
    card = (
        (src / "timeline.js")
        .read_text(encoding="utf-8")
        .split("function _toggleTimelineCard(card) {", 1)[1]
        .split("\n}\n", 1)[0]
    )
    moves = card.split("const to = items.map(", 1)[1].split("items.forEach(", 1)[1]
    assert "offsetLeft" not in moves and "offsetTop" not in moves and "|| far[i]) return;" in moves


def test_the_top_bar_rests_under_the_search_sheets_blur_and_always_gets_its_glass_back():
    # Nobody sees its lenses there, and on battery they cost the graphics chip every second frame.
    root = Path(__file__).resolve().parent.parent / "static"
    js = (root / "js/src/cmd-palette.js").read_text(encoding="utf-8")
    css = (root / "css/liquid.css").read_text(encoding="utf-8")
    assert ".xbox-nav.is-covered :is(.lg-group, .nav-blur-down > span) { backdrop-filter: none !important; }" in css
    assert (
        "if (nav) nav.classList.toggle('is-covered', +backdrop.style.opacity === 1)" in js
    )  # only while the blur is whole
    closing = js.split("function closeCmdPalette()", 1)[1].split("\n}", 1)[0]
    assert "classList.remove('is-covered')" in closing  # closed without the movement


def test_a_pane_of_glass_never_sticks_itself():
    # Chrome builds the whole filter of a sticking pane anew in every frame of a scroll: a tenth or more of the page's work.
    # What sticks is a box round it.
    root = Path(__file__).resolve().parent.parent
    css = (root / "static/css/timeline.css").read_text(encoding="utf-8")
    pin = css.split(".timeline-month-pin {", 1)[1].split("}", 1)[0]
    assert "position: sticky;" in pin and "filter" not in pin and "opacity" not in pin  # either would blind the glass
    assert "sticky" not in css.split("\n.timeline-month-header {", 1)[1].split("}", 1)[0]
    macros = (root / "templates/macros.html").read_text(encoding="utf-8")
    assert macros.count('<div class="timeline-month-pin"><div class="timeline-month-header') == 2
    assert macros.count('class="timeline-month-header') == 2
