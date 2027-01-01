"""State that outlives a page swap: notes being typed, the viewer, Ctrl+K, failed views.

The browser code runs under node with a stub page where a test needs its behaviour;
those tests are skipped on a machine without node.
"""

import re
import shutil
import subprocess
from pathlib import Path

import pytest

import database as db
from config import IMG_WARM_WIDTHS
from helpers import thumb

ROOT = Path(__file__).resolve().parent.parent
NODE = shutil.which("node")
needs_node = pytest.mark.skipif(not NODE, reason="node is not installed")

# A page of nothing: listeners can be fired, elements are looked up in `els`.
STUBS = r"""
const assert = require('node:assert');
const target = () => ({ on: {}, addEventListener(t, f) { (this.on[t] ||= []).push(f); },
    removeEventListener() {}, fire(t, e = {}) { (this.on[t] || []).forEach((f) => f(e)); return e; } });
const event = (o = {}) => ({ defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...o });
const classes = (...c) => { const s = new Set(c); return { add: (x) => s.add(x), remove: (x) => s.delete(x), contains: (x) => s.has(x),
    toggle: (x, on) => (on ? s.add(x) : s.delete(x)) }; };
const els = {}, toasts = [], calls = [];
globalThis.window = Object.assign(target(), { matchMedia: () => ({ matches: false }), scrollTo() {} });
globalThis.document = Object.assign(target(), { body: Object.assign(target(), { style: {}, classList: classes() }),
    documentElement: { classList: classes() }, fullscreenElement: null, activeElement: null,
    getElementById: (id) => els['#' + id] || null, querySelectorAll: () => [],
    querySelector: (s) => (s === '.lightbox.active' ? (els['#lightbox']?.classList.contains('active') ? els['#lightbox'] : null) : els[s] || null) });
globalThis.history = {};
globalThis.localStorage = { getItem: () => null, setItem() {} };
const settle = () => new Promise((r) => setTimeout(r, 5));
function showToast(m, err) { toasts.push([m, err]); }
"""


def _read(path: str) -> str:
    return (ROOT / path).read_text(encoding="utf-8")


def _run(files: list[str], script: str) -> None:
    src = [STUBS, *(_read(f"static/js/src/{f}.js") for f in files), f"(async () => {{ {script} }})()"]
    done = subprocess.run(
        [NODE, "--unhandled-rejections=strict", "-"],
        input="\n".join(src),
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
    )
    assert done.returncode == 0, done.stderr


# ── Notes ─────────────────────────────────────────────────────────────────────

TRACK = r"""
const card = (id) => {
    const state = { isConnected: true, textContent: '', classList: classes() };
    const c = { dataset: { titleId: id }, state };
    els['#track-card'] = c;
    els[`#track-card[data-title-id="${id}"] #track-state`] = state;
    return c;
};
const gone = (c) => { c.state.isConnected = false; delete els[`#track-card[data-title-id="${c.dataset.titleId}"] #track-state`]; };
let ok = true;
globalThis.fetch = async (url, o) => { calls.push([url, o.body, o.keepalive]); return { ok, status: ok ? 200 : 500 }; };
globalThis._invalidateGameIndex = () => calls.push('index');
window.dropPrefetched = () => calls.push('prefetched');
const swap = () => document.body.fire('htmx:beforeSwap', { detail: { target: { id: 'main' } } });
"""


@needs_node
def test_a_pending_note_is_saved_to_its_own_game():
    # Typed, then Back to another game's page within the 700ms: it went to that game.
    _run(
        ["tracking"],
        TRACK
        + r"""
        const a = card('A');
        trackNotes({ value: 'about A', closest: () => a });
        swap();
        gone(a);
        const b = card('B');
        await settle();
        assert.deepStrictEqual(calls[0], ['/api/game/A/tracking', '{"notes":"about A"}', true]);
        assert.strictEqual(b.state.textContent, '', 'B must not say Saved');
        trackNotes({}, true);
        window.fire('pagehide');
        assert.strictEqual(calls.filter(Array.isArray).length, 1, 'saved once');

        // Lost with the page it was typed on: say so somewhere.
        ok = false;
        trackNotes({ value: 'about B', closest: () => b });
        swap();
        gone(b);
        await settle();
        assert.deepStrictEqual(toasts, [['Not saved: HTTP 500', true]]);
        """,
    )


@needs_node
def test_a_new_status_drops_what_still_shows_the_old_one():
    _run(
        ["tracking"],
        TRACK
        + r"""
        card('A');
        await trackSave({ status: 'playing' });
        assert.deepStrictEqual(calls.slice(1), ['index', 'prefetched']);
        calls.length = 0;
        await trackSave({ rating: 3 });
        assert.deepStrictEqual(calls.slice(1), ['prefetched']);
        """,
    )
    src = _read("static/js/src/tracking.js")
    assert "_putTracking(titleId, { status: next })" in src, "the Library's status pill saves the same way"
    assert "window.dropPrefetched = () => cache.clear();" in _read("static/js/src/preload.js")


def test_a_refresh_waits_for_the_note_being_typed():
    refresh = _read("static/js/src/preload.js").split("window.refreshMain = function", 1)[1]
    assert "Promise.resolve(_trackNotesFlush()).then(() => fetchPartial(url))" in refresh


# ── The viewer and what lies over it ──────────────────────────────────────────

VIEWER = r"""
els['#lightbox'] = { classList: classes('active') };
let _selectMode = false;
const moves = [];
globalThis.Zoom = { open() {}, close() {}, step() {}, stop() {} };
lightboxPrev = () => moves.push('prev');
lightboxNext = () => moves.push('next');
lightboxFullscreen = () => moves.push('fullscreen');
const key = (k, o) => document.fire('keydown', event({ key: k, ...o }));
"""


@needs_node
def test_leaving_the_page_closes_the_viewer():
    # Back emptied the overlay without closing it: the next page could not scroll.
    _run(
        ["utils", "lightbox", "cmd-palette"],
        VIEWER
        + r"""
        let left = 0;
        document.exitFullscreen = async () => { left++; };
        syncScrollLock();
        assert.strictEqual(document.body.style.overflow, 'hidden');
        document.fullscreenElement = els['#lightbox'];
        document.body.style.cursor = 'none';
        document.body.fire('htmx:beforeSwap', { detail: { target: { id: 'library-grid-wrap' } } });
        assert.strictEqual(document.body.style.overflow, 'hidden', 'only a page change closes it');
        document.body.fire('htmx:beforeSwap', { detail: { target: { id: 'main' } } });
        assert.strictEqual(document.body.style.overflow, '');
        assert.strictEqual(left, 1);
        // The browser reports the end of fullscreen after the viewer is gone.
        delete els['#lightbox'];
        document.fullscreenElement = null;
        document.fire('fullscreenchange');
        assert.strictEqual(document.body.style.cursor, '');
        """,
    )


@needs_node
def test_the_viewer_ignores_keys_meant_for_something_else():
    _run(
        ["utils", "lightbox", "cmd-palette"],
        VIEWER
        + r"""
        key('f', { ctrlKey: true }); key('ArrowLeft', { altKey: true }); key('f', { metaKey: true });
        document.activeElement = { tagName: 'INPUT' };
        key('f');
        document.activeElement = null;
        _cmdOpen = true; key('f'); key('ArrowRight'); key('Escape');
        _cmdOpen = false; _shortcutsOpen = true; key('Escape');
        assert.deepStrictEqual(moves, []);
        assert(els['#lightbox'].classList.contains('active'), 'Escape closes the top layer only');
        // The palette closes, the viewer stays: so does the lock.
        syncScrollLock();
        _shortcutsOpen = false;
        syncScrollLock();
        assert.strictEqual(document.body.style.overflow, 'hidden');
        key('ArrowLeft'); key('ArrowRight'); key('F');
        assert.deepStrictEqual(moves, ['prev', 'next', 'fullscreen']);
        key('Escape');
        assert(!els['#lightbox'].classList.contains('active'));
        assert.strictEqual(document.body.style.overflow, '');
        """,
    )


def test_only_one_place_locks_the_page_scroll():
    for f in (ROOT / "static/js/src").glob("*.js"):
        assert len(re.findall(r"body\.style\.overflow\s*=", f.read_text(encoding="utf-8"))) == (f.name == "utils.js"), f


# ── Ctrl+K ────────────────────────────────────────────────────────────────────


@needs_node
def test_only_a_completed_palette_opening_can_replace_its_rehearsal():
    _run(
        ["utils", "cmd-palette"],
        """
        const panel = { classList: classes('is-pouring') };
        const el = { style: {}, querySelector: () => panel };
        globalThis.Rehearse = { drawn: (name) => calls.push(name) };
        globalThis.Pour = { open() {}, close() {} };
        _cmdButton = () => ({ style: {} });
        _cmdCopyOf = () => ({ copy: {}, away() {} });
        _cmdCopy = _cmdCopyOf();
        _cmdPour(el, false);  // interrupted
        _cmdPour(el, true);   // reversed
        assert.deepStrictEqual(calls, []);
        panel.classList.remove('is-pouring');
        _cmdPour(el, false);
        assert.deepStrictEqual(calls, ['palette']);
        """,
    )


PALETTE = r"""
const input = Object.assign(target(), { value: '' }), box = Object.assign(target(), { innerHTML: '' });
els['#cmd-input'] = input;
els['#cmd-results'] = box;
globalThis.setTimeout = ((real) => (f, ms) => real(f, Math.min(ms, 5)))(setTimeout);
closeCmdPalette = () => { _cmdOpen = false; calls.push('closed'); };
globalThis.startSpaNav = (href) => calls.push(href);
let games = [{ title_id: '7', name: 'Halo', status: 'backlog', display_image: 'https://store-images.s-microsoft.com/image/a' }], land;
globalThis.MiniSearch = class { addAll(g) { this.g = g; } search(q) { return this.g.filter((x) => x.name.toLowerCase().includes(q.toLowerCase())); } };
globalThis.fetch = (url, o) => { calls.push([url, o.cache]); return new Promise((r) => { land = () => r({ json: async () => games }); }); };
globalThis.Worker = undefined;
"""


@needs_node
def test_a_fast_index_does_not_draw_the_same_query_twice():
    _run(
        ["utils", "cmd-palette"],
        PALETTE
        + r"""
        initCmdPalette();
        _cmdOpen = true;
        const queries = [];
        const draw = renderCmdResults;
        renderCmdResults = q => { queries.push(q); draw(q); };
        _ensureGameIndex();
        input.value = 'hal';
        input.fire('input');
        land();  // the index answers before the input timer
        await settle();
        assert.deepStrictEqual(queries, ['hal']);
        assert.strictEqual(_cmdItems[0].href, '/game/7');
        input.value = 'halo';
        input.fire('input');
        await settle();
        assert.deepStrictEqual(queries, ['hal', 'halo']);
        """,
    )


@needs_node
def test_games_join_a_query_typed_before_the_index_was_ready():
    _run(
        ["utils", "cmd-palette"],
        PALETTE
        + r"""
        _cmdOpen = true;
        _ensureGameIndex();
        assert.deepStrictEqual(calls.pop(), ['/api/games/index', 'no-cache']);
        input.value = 'halo';
        renderCmdResults('halo');
        _cmdActive = 0;                         // "Search for halo"
        const chosen = _cmdItems[0].href;
        const lit = [];
        els['#cmd-results [data-cmd-idx="1"]'] = { classList: { add: (c) => lit.push(c) } };
        land(); await settle();
        assert.deepStrictEqual(_cmdItems.map((i) => i.href), ['/game/7', '/library?q=halo']);
        assert.strictEqual(_cmdItems[_cmdActive].href, chosen);
        assert.deepStrictEqual(lit, ['active']);

        // The games change while an index is being built: that one is thrown away.
        _invalidateGameIndex();
        const old = land;
        games = [{ ...games[0], status: 'finished' }];
        _invalidateGameIndex();
        old(); await settle();
        assert.strictEqual(_miniSearch, null);
        land(); await settle();
        assert(box.innerHTML.includes('Finished'));
        // One letter matches half the library: only the best few are drawn.
        _miniSearch.g = Array.from({ length: 79 }, (_, i) => ({ title_id: String(i), name: 'Halo ' + i }));
        renderCmdResults('halo');
        assert.strictEqual(_cmdItems.length, 9);     // eight games, and the library search
        """,
    )
    assert "fetch(msg.url, { cache: 'no-cache' })" in _read("static/js/minisearch.worker.js")


@needs_node
def test_clicking_a_result_goes_the_way_enter_does():
    _run(
        ["utils", "nav", "cmd-palette"],
        PALETTE
        + r"""
        startFullNav = (href) => calls.push('full ' + href);
        startSpaNav = (href) => calls.push(href);
        initCmdPalette();
        renderCmdResults('');
        const link = (href, idx) => ({ dataset: { cmdIdx: idx }, target: '', matches: () => false, getAttribute: () => href, hasAttribute: () => false });
        // Bubbles as in the page: the result list first, then the document.
        const click = (el, o, inPalette = true) => {
            const e = event({ target: { closest: () => el }, ...o });
            if (inPalette) box.fire('click', e);
            document.fire('click', e);
            return e.defaultPrevented;
        };
        assert.strictEqual(click(link('/library', '1')), true);
        assert.deepStrictEqual(calls, ['closed', '/library']);
        calls.length = 0;
        for (const mod of ['ctrlKey', 'metaKey', 'shiftKey']) {
            assert.strictEqual(click(link('/library', '1'), { [mod]: true }), false, mod);
            assert.strictEqual(click(link('/library'), { [mod]: true }, false), false, mod);
        }
        assert.deepStrictEqual(calls, []);
        // A setting acts, whatever key is held: its "#" is no address.
        const at = _cmdItems.findIndex((i) => i.run);
        _cmdItems[at].run = () => calls.push('ran');
        assert.strictEqual(click(link('#', String(at)), { ctrlKey: true }), true);
        assert.deepStrictEqual(calls, ['closed', 'ran']);
        calls.length = 0;
        click(link('/library'), {}, false);
        assert.deepStrictEqual(calls, ['full /library'], 'a plain link elsewhere is as before');
        """,
    )


@needs_node
def test_a_link_that_htmx_has_not_connected_opens_in_the_app():
    """The days that go on with a month are moved into it, and htmx never connected them: 140 of 270 games of a
    scrolled Timeline opened as a whole new page."""
    _run(
        ["utils", "nav"],
        r"""
        const calls = [];
        startFullNav = (href) => calls.push('full ' + href);
        startSpaNav = (href) => calls.push('app ' + href);
        const link = (target) => ({ target: '', matches: () => true, hasAttribute: (k) => k === 'hx-get', getAttribute: (k) => (k === 'hx-target' ? target : '/game/1') });
        const click = (el, o) => { const e = event({ target: { closest: () => el }, stopPropagation() {}, ...o }); document.fire('click', e); return e.defaultPrevented; };
        assert.strictEqual(click(link('#main')), true);
        assert.deepStrictEqual(calls, ['app /game/1']);
        click(link('#main'), { ctrlKey: true });
        click(link('#main'), { defaultPrevented: true });
        assert.strictEqual(click(link('#list')), false, 'part of a page is not for this');
        assert.strictEqual(calls.length, 1, 'nor one that htmx or the browser has');
        """,
    )


@needs_node
def test_a_link_clicked_with_a_key_held_is_left_to_the_browser():
    _run(
        ["utils", "nav"],
        r"""
        const el = (tag, parent) => ({ matches: (s) => tag.startsWith(s), closest(s) { return s.split(', ').includes(tag) ? this : parent?.closest(s) || null; } });
        const link = el('a[hx-get]'), card = el('img', link), button = el('button', link), row = el('td');
        const stopped = (at, o) => { let s = false; document.fire('click', event({ target: at, stopPropagation() { s = true; }, ...o })); return s; };
        for (const key of ['ctrlKey', 'metaKey', 'shiftKey']) {
            assert.strictEqual(stopped(link, { [key]: true }), true, key);
            assert.strictEqual(stopped(card, { [key]: true }), true, key);
            assert.strictEqual(stopped(button, { [key]: true }), false, 'a button in a link does its own thing');
            assert.strictEqual(stopped(row, { [key]: true }), false);
        }
        """,
    )
    # In the capture phase: htmx listens on the link itself.
    assert re.search(r"closest\('a\[hx-get\], button'\).*\n\}, true\);", _read("static/js/src/nav.js"))


@needs_node
def test_a_slow_month_does_not_draw_over_a_newer_one():
    _run(
        ["utils", "timeline"],
        r"""
        const answers = {}, dots = [];
        _calActivity = (y, m) => new Promise((r) => { answers[m] = () => r({ 1: m }); });
        globalThis.Morph = { turn: (box, parts, change) => change() };
        const first = { dataset: { date: '2026-04-01' }, classList: { add() {} }, querySelector: () => null, insertAdjacentHTML: (at, html) => dots.push(html) };
        updateCalStatus = () => {};
        _cal.dropdown = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [first] };
        Object.assign(_cal, { year: 2026, month: 5 });
        calNav(-1); calNav(-1);
        assert(_cal.dropdown.innerHTML.includes('April 2026'), 'its days are there at once, the dots follow');
        answers[3](); await settle();
        assert(dots.length === 1 && dots[0].includes('3 achievements'));
        answers[4](); await settle();
        assert(_cal.dropdown.innerHTML.includes('April 2026') && dots.length === 1, 'May came late');
        """,
    )


@needs_node
@pytest.mark.parametrize(
    "url",
    [
        "https://store-images.s-microsoft.com/image/apps.1.2(a)'b*c!~?q=x y&w=2",
        "https://images-eds-ssl.xboxlive.com/image?url=8Oaj9Ryq1G1_p3lLnXlsaZ",
        "https://example.com/img.png",
    ],
)
def test_palette_thumbs_share_the_librarys_files(url):
    _run(["utils", "cmd-palette"], f"assert.strictEqual(_cmdThumb({url!r}), {thumb(url, 48)!r});")
    assert 96 in IMG_WARM_WIDTHS, "warmed at sync time"


# ── Downloads and the Library page ────────────────────────────────────────────


def test_downloads_are_not_taken_for_pages(client):
    # nav.js fades the page out before following a link; a download never replaces it.
    html = client.get("/library").text
    for kind in ("csv", "json"):
        link = re.search(rf'<a [^>]*id="export-{kind}"[^>]*>', html)[0]
        assert " download " in link and f'href="/api/export/{kind}"' in link
    captures = _read("static/js/src/captures.js").split("function _downloadCapture(", 1)[1].split("\n}", 1)[0]
    assert "anchor.download = filename;" in captures


async def test_library_filters_xbox_360(client):
    base = {
        "display_image": "",
        "current_gamerscore": 0,
        "total_gamerscore": 1000,
        "progress_percentage": 0,
        "current_achievements": 0,
        "total_achievements": 0,
        "last_played": "2012-01-01T00:00:00Z",
        "is_gamepass": False,
    }
    await db.upsert_games_bulk(
        [
            {**base, "title_id": "360", "name": "Old Game", "devices": ["Xbox360"]},
            {**base, "title_id": "720", "name": "New Game", "devices": ["XboxOne"]},
        ]
    )
    page = client.get("/library?platform=Xbox360").text
    assert '<option value="Xbox360" selected>Xbox 360</option>' in page
    for html in (page, client.get("/api/library/grid?platform=Xbox360").text):
        assert "Old Game" in html and "New Game" not in html


# ── Views that fail to load ───────────────────────────────────────────────────


def _inline_script(path: str) -> str:
    return re.search(r"<script>(.*?)</script>", _read(path), re.S)[1]


@needs_node
def test_a_failed_view_is_never_put_in_the_page():
    page = r"""
    const wrap = () => ({ style: {}, children: [], innerHTML: '', isConnected: true, closest: () => true });
    localStorage.getItem = (k) => (k === 'libraryView' ? 'grid' : 'by-game');
    for (const id of ['library-table-wrap', 'library-grid-wrap', 'captures-all-wrap', 'captures-by-game-wrap']) els['#' + id] = wrap();
    globalThis.leaveView = (from, to, forward, show) => show(null);
    globalThis.fetch = async (url) => { calls.push(url); return { ok: false, status: 500, text: async () => '<h1>Error</h1>' }; };
    const grid = els['#library-grid-wrap'], byGame = els['#captures-by-game-wrap'];
    const blank = (el) => assert.strictEqual(el.innerHTML + (el.style.minHeight || ''), '');
    """
    library = _inline_script("templates/library_content.html")
    captures = _inline_script("templates/captures_scripts.html")
    # Loaded by the page itself; the Library then asks again through htmx, which reports failures.
    _run([], page + library + "await settle(); blank(grid); assert.strictEqual(calls.length, 1);")
    _run(["library"], page + "applyEarlyLibraryView(); await settle(); blank(grid);")
    once = "assert.deepStrictEqual(toasts, [['Could not load captures', true]]);"
    _run([], page + captures + "await settle(); blank(byGame);" + once)
    # The same before app.js has run: the message waits for it.
    late = "const later = showToast; showToast = undefined;" + captures + "await settle(); showToast = later;"
    _run([], page + late + "assert.deepStrictEqual(toasts, []); document.fire('DOMContentLoaded');" + once)
    # Clicking By Game again asks again.
    twice = "setCapturesView('by-game'); await settle(); setCapturesView('by-game'); await settle();"
    _run(
        ["captures"],
        page + twice + "blank(byGame); assert.strictEqual(calls.length, 2); assert.strictEqual(toasts.length, 2);",
    )


def test_back_is_answered_once():
    # htmx restores entries marked { htmx: true } itself, on top of preload.js.
    assert not re.search(r"(push|replace)State\(\{ htmx", _read("static/js/src/preload.js"))


@needs_node
def test_a_note_that_was_not_saved_is_sent_again():
    _run(
        ["tracking"],
        TRACK
        + r"""
        const a = card('A');
        ok = false;
        trackNotes({ value: 'kept', closest: () => a });
        trackNotes({}, true); await settle();
        ok = true; calls.length = 0;
        swap(); await settle();
        assert.deepStrictEqual(calls[0], ['/api/game/A/tracking', '{"notes":"kept"}', true]);
        // But never over what was typed since.
        ok = false;
        trackNotes({ value: 'old', closest: () => a }); trackNotes({}, true);
        trackNotes({ value: 'new', closest: () => a }); await settle();
        ok = true; calls.length = 0; trackNotes({}, true); await settle();
        assert.strictEqual(calls[0][1], '{"notes":"new"}');
        """,
    )


@needs_node
def test_a_page_no_longer_wanted_is_called_off():
    """Its answer came all the same: over the page Back led to, over a game that was opened, over the page one had stayed on."""
    _run(
        ["utils", "nav"],
        r"""
        const link = (path, o = {}) => ({ hasAttribute: () => true, getAttribute: (k) => (k === 'hx-get' ? path : '#main'), matches: () => false, closest: () => null, ...o });
        const aborted = [], opened = [];
        globalThis.htmx = { trigger: (el, what) => aborted.push([el, what]) };
        globalThis.location = { pathname: '/library', search: '' };
        globalThis.sessionStorage = { setItem() {}, removeItem() {}, getItem: () => null };
        globalThis.requestAnimationFrame = () => 0; globalThis.scrollY = 9;
        globalThis.Dive = { leaving() {}, open: (el, p) => { opened.push(p); return true; }, stop() {} };
        globalThis._cssDur = () => 1; globalThis._reducedMotion = false;
        els['#main'] = els.main = { style: {}, classList: classes() };
        const go = (el) => document.body.fire('htmx:confirm', event({ detail: { elt: el, issueRequest() {} } }));
        const timeline = link('/timeline'), called = () => aborted.splice(0).map(([el, what]) => [el === timeline, what]);

        go(timeline); assert.deepStrictEqual(called(), []);
        go(link('/library')); assert.deepStrictEqual(called(), [[true, 'htmx:abort']], 'the tab one is on');
        go(timeline); called();
        go(link('/game/1')); assert.deepStrictEqual([called(), opened], [[[true, 'htmx:abort']], ['/game/1']], 'a game');
        go(timeline); called();
        go(link('/friends')); assert.deepStrictEqual(called(), [[true, 'htmx:abort']], 'another tab');
        """,
    )
    back = (
        _read("static/js/src/preload.js")
        .split("window.addEventListener('popstate'", 1)[1]
        .split("Dive.turn(url)", 1)[0]
    )
    assert "_callOffPage();" in back


@needs_node
def test_a_capture_that_is_in_both_views_is_taken_once():
    _run(
        ["captures"],
        r"""
        const shot = (id) => ({ dataset: { contentId: id } }), a = shot('1'), b = shot('2'), c = shot('1');
        const wrap = (display, cards) => ({ style: { display }, cards }), all = wrap('', [a, b]), games = wrap('none', [c]);
        document.querySelectorAll = (s) => (s.startsWith('#captures-all-wrap') ? [all, games] : []);
        globalThis.Sight = { every: (root) => root.cards || [a, b, c] };
        assert.deepStrictEqual(_captureCards().map((c) => c.dataset.contentId), ['1', '2']);
        """,
    )


@needs_node
@pytest.mark.parametrize("when", ["before", "after", "failed", "left"])
def test_library_restores_the_first_grid_once(when):
    # The inline script can finish before app.js exists, or after it tries to restore the saved view.
    _run(
        ["library"],
        r"""
        _currentLibView = 'grid';
        localStorage.getItem = () => 'grid';
        const table = els['#library-table-wrap'] = {style:{}};
        const grid = els['#library-grid-wrap'] = {
            children: [], style: {}, isConnected: true, closest: () => true,
            set innerHTML(html) { this.children = html ? [html] : []; }
        };
        let send;
        globalThis.fetch = () => { calls.push('first'); return new Promise(resolve => { send = resolve; }); };
        globalThis.requestAnimationFrame = () => {};
        window.requestIdleCallback = globalThis.requestIdleCallback = () => {};
        globalThis.leaveView = (from, to, grid, show) => show(0);
        globalThis.htmx = { process() {}, ajax: async () => { calls.push('retry'); } };
        """
        + _inline_script("templates/library_content.html")
        + f"const when = '{when}';"
        + r"""
        if (when !== 'before') {
            restoreLibraryView();
            assert.deepStrictEqual(calls, ['first']);
        }
        if (when === 'left') grid.isConnected = false;
        globalThis.onInlineGridLoad = when === 'before' ? undefined : () => { _gridDirty = false; };
        send({ok: when !== 'failed' && when !== 'left', text: async () => '<div>card</div>'});
        await settle();
        if (when === 'before') restoreLibraryView();
        await settle();
        assert.deepStrictEqual(calls, when === 'failed' ? ['first', 'retry'] : ['first']);
        if (when === 'before' || when === 'after') {
            assert.strictEqual(_gridDirty, false);
            assert.deepStrictEqual(grid.children, ['<div>card</div>']);
        }
        assert.strictEqual(table.style.display, 'none');
        assert.strictEqual(grid.style.display, '');
        """,
    )


@needs_node
def test_saved_by_game_and_the_button_share_the_first_request():
    _run(
        ["captures"],
        r"""
        const games = els['#captures-by-game-wrap'] = {
            children: [], style: {}, isConnected: true, closest: () => true, innerHTML: ''
        };
        els['#captures-all-wrap'] = {style:{}};
        localStorage.getItem = () => 'by-game';
        globalThis.leaveView = (from, to, forward, show) => show(0);
        const frames = [];
        globalThis.requestAnimationFrame = fn => frames.push(fn);
        let reply, entrances = 0, looks = [];
        globalThis.Sight = { look: (anew) => looks.push(anew) };
        _gamesComeIn = () => { entrances++; };
        globalThis.fetch = url => { calls.push(url); return new Promise(r => { reply = r; }); };
        """
        + _inline_script("templates/captures_scripts.html")
        + r"""
        setCapturesView('by-game');
        assert.deepStrictEqual(calls, ['/api/captures/by-game']);
        reply({ok:true, text:async () => '<div>group</div>'});
        await settle();
        frames.forEach(fn => fn());
        assert.strictEqual(games.innerHTML, '<div>group</div>');
        assert.strictEqual(entrances, 1);
        // Or all 713 cards of an opened game stayed laid out: nobody knew of its list.
        assert.deepStrictEqual(looks, [true]);
        assert.deepStrictEqual(toasts, []);
        """,
    )


@needs_node
def test_by_game_switch_uses_the_work_already_under_way():
    """Fetch once, even during the idle build. Nothing left to do on a detached or outgoing page."""
    _run(
        ["captures"],
        r"""
        const idle = [], frames = [], replies = [], groups = Array.from({length: 9}, (_,i) => '<div class="captures-game-group">'+i+'</div>');
        let parsed = '', enters = 0;
        globalThis._lightboxDirty = false;
        globalThis.Sight = { look() {} };
        globalThis.initRest = globalThis.initRevealHighlight = globalThis.requestGlassPanelsUpdate = () => {};
        globalThis.requestAnimationFrame = cb => frames.push(cb);
        globalThis.leaveView = (from, to, forward, show) => show(1);
        window.requestIdleCallback = globalThis.requestIdleCallback = globalThis._appendIdle = cb => idle.push(cb);
        _gamesComeIn = () => { enters++; };
        const drain = async q => { while (q.length) { q.shift()(); await settle(); } };
        globalThis.fetch = url => {
            calls.push(url);
            return new Promise(resolve => replies.push((ok=true) => resolve({ok, text: async () => groups.join('')})));
        };
        document.createElement = () => ({ set innerHTML(html) { parsed += html; this.content = html; } });
        document.createDocumentFragment = () => ({ html:'', append(s) { this.html += s; } });
        function page() {
            parsed = ''; enters = 0; calls.length = 0;
            els['#captures-all-wrap'] = {style:{}, children:[1]};
            return els['#captures-by-game-wrap'] = {
                isConnected:true, style:{display:'none'}, children:[], closest(s) {return this.current ? this : null;}, current:true,
                append(fragment) { this.children.push(fragment.html); },
                set innerHTML(s) { parsed += s; this.children.push(s); }
            };
        }
        for (const stage of ['queued', 'fetch', 'building', 'done']) {
            const wrap = page();
            prewarmCapturesOffView();
            if (stage !== 'queued') idle.shift()();
            if (stage === 'building' || stage === 'done') {
                replies.shift()(); await settle(); idle.shift()(); await settle();
                assert(parsed.length && parsed.length < groups.join('').length);
                if (stage === 'done') await drain(idle);
            }
            wrap.querySelectorAll = () => [];
            globalThis.ANIM_SEL = '.anim-pop';
            setCapturesView('by-game');
            if (stage !== 'done') setCapturesView('by-game');
            assert.deepStrictEqual(calls, ['/api/captures/by-game'], stage);
            if (replies.length) replies.shift()();
            await settle(); await drain(idle); await drain(frames);
            assert.strictEqual(calls.length, 1, stage);
            assert.strictEqual(parsed, groups.join(''), stage);
            assert.deepStrictEqual(wrap.children, [parsed]);
            assert.strictEqual(enters, 1);
        }
        const old = page(); prewarmCapturesOffView(); old.current = false;
        await drain(idle); assert.strictEqual(calls.length, 0);
        const gone = page(); prewarmCapturesOffView(); idle.shift()(); gone.current = gone.isConnected = false;
        replies.shift()(); await settle(); await drain(idle); assert.strictEqual(parsed,'');
        page(); prewarmCapturesOffView(); idle.shift()(); replies.shift()(false); await settle();
        assert.deepStrictEqual(toasts, []);
        setCapturesView('by-game'); replies.shift()(false); await settle();
        assert.strictEqual(calls.length, 2); assert.deepStrictEqual(toasts, [['Could not load captures', true]]);
        """,
    )


@needs_node
def test_the_same_view_again_does_nothing():
    """As with a tab. It went out and came in again, table, captures and ranges alike."""
    page = r"""
    const left = [], wrap = (n, display = '') => ({ style: { display }, children: Array(n), querySelectorAll: () => [], querySelector: () => null });
    globalThis.leaveView = (from, to) => left.push(to);
    globalThis.innerHeight = 700; globalThis.scrollY = 0; globalThis.requestAnimationFrame = () => 0;
    """
    _run(
        ["library"],
        page
        + r"""
        els['#library-table-wrap'] = wrap(1); els['#game-table-body'] = wrap(9);
        const grid = els['#library-grid-wrap'] = wrap(0, 'none');
        setLibraryView('table'); assert.strictEqual(left.length, 0);
        setLibraryView('grid'); assert.deepStrictEqual(left.splice(0), [grid]);
        // Not there yet, or gone stale: it is asked for.
        setLibraryView('grid'); assert.strictEqual(left.splice(0).length, 1);
        grid.children = Array(5); setLibraryView('grid'); assert.strictEqual(left.splice(0).length, 1);
        _gridDirty = false; setLibraryView('grid'); assert.strictEqual(left.length, 0);
        setLibraryView('table'); assert.strictEqual(left.length, 1, 'the other one, also half way');
        """,
    )
    _run(
        ["captures"],
        page
        + r"""
        const all = els['#captures-all-wrap'] = wrap(9), games = els['#captures-by-game-wrap'] = wrap(0, 'none'), lit = { dataset: { view: 'all' } };
        els['.view-toggle-captures .view-btn.active'] = lit;
        setCapturesView('all'); assert.strictEqual(left.length, 0);
        setCapturesView('by-game'); assert.deepStrictEqual(left.splice(0), [games]);
        lit.dataset.view = 'by-game'; setCapturesView('by-game'); assert.strictEqual(left.splice(0).length, 1, 'it could not be loaded');
        games.children = Array(3); setCapturesView('by-game'); assert.strictEqual(left.length, 0);
        """,
    )
    _run(
        ["utils", "timeline"],
        r"""
        for (const id of ['timeline-date-from', 'timeline-date-to', 'timeline-until']) els['#' + id] = { value: '' };
        const all = { dataset: { range: 'all' }, classList: classes('active'), closest: () => ({ querySelectorAll: () => [] }) };
        els['#timeline-filters [name="event_type"]'] = 'list'; globalThis.htmx = { trigger: () => calls.push('list') };
        globalThis.location = 'http://localhost/timeline'; window.location = location; history.replaceState = () => {};
        setTimelineRange(all); assert.strictEqual(calls.length, 0);
        // It is lit with days of the calendar too, and is the way out of them.
        els['#timeline-date-from'].value = '2026-01-01'; setTimelineRange(all);
        assert.strictEqual(calls.length, 1); assert.strictEqual(els['#timeline-date-from'].value, '');
        """,
    )
    seg = _read("static/js/src/segmented.js").split("select(b) {", 1)[1].split("},", 1)[0]
    assert "pick(" not in seg, "lit before its click, the calendar's switch would take itself for the one that is there"
    assert "matches('.hm-tab.active')) e.preventDefault()" in _read("static/js/src/heatmap.js")
