// === nav.js ===
// SPA navigation: htmx:confirm exit animation, htmx:afterSwap re-init,
// non-SPA link exit, nav pill slide, scroll-aware nav, page entrance direction.
// globals: initNavPillTrack, initScrollNav
// sets: _enterDir, _lastEnterDir (consumed by animations.js)

const NAV_ORDER = { '/': 0, '/library': 1, '/achievements': 2, '/timeline': 3, '/captures': 4, '/friends': 5 };

function _navPathname(urlish) {
    if (!urlish) return window.location.pathname;
    try {
        return new URL(urlish, window.location.origin).pathname || window.location.pathname;
    } catch {
        const clean = String(urlish).split('#')[0].split('?')[0];
        return clean.startsWith('/') ? clean : window.location.pathname;
    }
}

function _navActivePath(urlish) {
    const path = _navPathname(urlish);
    // A game belongs to the tab it was opened from (preload.js entryFor), and to Library by its address alone.
    if (path.startsWith('/game/')) {
        if (!location.pathname.startsWith('/game/')) return _navActivePath(location.pathname);
        return (history.state && history.state.tab) || '/library';
    }
    if (path.startsWith('/timeline')) return '/timeline';
    return path;
}

// Page entrance: a tab from its side, a first load from below (animations.js, "All that comes in and goes out").
function initPageEntrance() {
    const dir = sessionStorage.getItem('nav-dir');
    sessionStorage.removeItem('nav-dir');
    _enterDir = _lastEnterDir = dir === 'forward' ? 1 : dir === 'back' ? -1 : 0;
}

function _navDirection(fromPath, toPath) {
    const fromIdx = NAV_ORDER[_navActivePath(fromPath)] ?? -1;
    const toIdx = NAV_ORDER[_navActivePath(toPath)] ?? -1;
    return (fromIdx >= 0 && toIdx >= 0 && fromIdx !== toIdx)
        ? (toIdx > fromIdx ? 'forward' : 'back')
        : null;
}

// ─── Navigation state ─────────────────────────────────────────────────────────
let _mainEl = null;
function _getMain() { return _mainEl || (_mainEl = document.querySelector('main')); }

let _pendingSpaNavTimer = null;
let _spaNavGen = 0;
let _spaNavInFlight = false;
let _spaNavEl = null;           // the link that asked last

// Position the pill track over `el`. Uses offsetLeft/offsetWidth (integer layout
// values, stable across font swaps) and drives the --pill-x/--pill-w custom
// properties through a spring. `animate` false (initial paint, ResizeObserver)
// snaps; true (click/popstate) springs.
//
// Geometry is cached per (element, animate-flag). Trace attribution showed ~272ms of
// forced reflow accumulated across the trace from offsetLeft/offsetWidth reads after
// nav-pill mutations had dirtied layout. ResizeObserver and focus paths repeatedly
// fire for the same element with the same geometry — re-reading offsets walks the
// box tree for no semantic change. The first read for a given element pays the
// reflow once; subsequent calls with matching el+animate are pure no-ops. Cache is
// invalidated on every mutation that can shift the pill layout (window resize,
// font swap, nav DOM swap) via _invalidatePillCache().
let _lastPillEl = null;
let _lastPillAnimate = null;
function _invalidatePillCache() { _lastPillEl = null; }

let _pillDrop = null;
// The nav is one of the app's segmented controls (segmented.js, drop.js). This file keeps
// what is nav-specific: placement (first-paint park, cross-tab slide, narrow-screen
// centring) and navigating on select.
function _pillDropFor(track) {
    if (_pillDrop && _pillDrop.track === track) return _pillDrop.drop;
    const pill = track.closest('.nav-pill');
    const drop = Segmented.bind(pill, {
        nav: true,
        thumb: track,
        items: () => [...pill.querySelectorAll(':scope > .nav-link')],
        active: () => pill.querySelector(':scope > .nav-link.active'),
        write(x, w) {
            track.style.setProperty('--pill-x', x.toFixed(2) + 'px');
            track.style.setProperty('--pill-w', w.toFixed(2) + 'px');
        },
        // Navigate there (htmx:confirm finds the drop already on its way).
        select: (link) => link.click(),
    });
    // Seed from the first-paint position (inline script in _shell_nav_open.html
    // parks the track — possibly at the FROM link for a cross-tab slide).
    const x = parseFloat(track.style.getPropertyValue('--pill-x')), w = parseFloat(track.style.getPropertyValue('--pill-w'));
    if (!Number.isNaN(x) && !Number.isNaN(w)) drop.to(x, w, false);
    _pillDrop = { track, drop };
    return drop;
}
function _positionPill(el, animate) {
    const track = document.getElementById('nav-pill-track');
    if (!track || !el) return;
    const wantAnimate = !!animate;
    // Same element + same animate flag → geometry is what we last wrote (cache
    // is invalidated by resize/font/swap below, so a stale match means nothing
    // moved). Skipping here avoids the offsetLeft/offsetWidth reads that would
    // otherwise force a synchronous layout flush after the click handler's
    // earlier DOM mutations.
    if (el === _lastPillEl && wantAnimate === _lastPillAnimate) return;
    // Read geometry first, then write — custom-property writes invalidate style,
    // and reading offsetLeft/offsetWidth after a write forces a synchronous
    // reflow. Reads first means a single layout pass for both values.
    const x = el.offsetLeft;
    const w = el.offsetWidth;
    // Interruptible: a second click mid-flight changes the target and keeps the speed.
    _pillDropFor(track).to(x, w, wantAnimate);
    // Narrow screens: the pill scrolls horizontally, and the active tab could sit
    // off-screen inside it (you couldn't see which page you were on). Centre it.
    const pill = el.closest('.nav-pill');
    if (pill && pill.scrollWidth > pill.clientWidth + 1) {
        const target = Math.max(0, Math.min(x - (pill.clientWidth - w) / 2, pill.scrollWidth - pill.clientWidth));
        if (Math.abs(pill.scrollLeft - target) > 1) {
            const smooth = wantAnimate && !(window.LiquidMotion && LiquidMotion.reduced());
            pill.scrollTo({ left: target, behavior: smooth ? 'smooth' : 'auto' });
        }
    }
    _lastPillEl = el;
    _lastPillAnimate = wantAnimate;
}
window.addEventListener('resize', _invalidatePillCache, { passive: true });
document.addEventListener('htmx:afterSwap', (e) => {
    if (e.target && e.target.id === 'main') _invalidatePillCache();
});

function _setNavClasses(path) {
    const pill = document.querySelector('.nav-pill');
    if (!pill) return;
    const activePath = _navActivePath(path);
    pill.querySelectorAll('.nav-link').forEach(link => {
        const href = link.getAttribute('href');
        const isActive = href === activePath;
        link.classList.toggle('active', isActive);
        if (isActive) link.setAttribute('aria-current', 'page');
        else link.removeAttribute('aria-current');
    });
}

function startFullNav(urlish) {
    const href = String(urlish);
    const dir = _navDirection(window.location.href, href);
    if (dir) sessionStorage.setItem('nav-dir', dir);
    else sessionStorage.removeItem('nav-dir');

    try { sessionStorage.setItem('pill-from-path', _navActivePath(location.pathname)); } catch (e) {}

    _fadePage(_getMain());
    setTimeout(() => { window.location.href = href; }, _cssDur('--dur-micro'));
}

// Programmatic SPA nav — used by row clicks on tables that can't host an <a>.
// Builds a temporary hx-get anchor, processes it, clicks it, then cleans up.
// This runs the full htmx flow (confirm → exit anim → issueRequest → afterSwap)
// so entrance animations, glass prewarm, and preload cache all behave identically
// to clicking a real nav/game link.
function startSpaNav(urlish) {
    const href = String(urlish);
    if (!window.htmx) { startFullNav(href); return; }
    const a = document.createElement('a');
    a.setAttribute('hx-get', href);
    a.setAttribute('hx-target', '#main');
    a.setAttribute('hx-swap', 'innerHTML show:window:top');
    a.setAttribute('hx-push-url', 'true');
    a.setAttribute('hx-headers', '{"X-SPA-Nav":"true"}');
    a.style.display = 'none';
    document.body.appendChild(a);
    try { htmx.process(a); } catch (_) {}
    a.click();
    // Must outlive htmx's confirm→issueRequest chain: removed before, it takes the request with it.
    setTimeout(() => { try { a.remove(); } catch (_) {} }, 2000);
}
window.startSpaNav = startSpaNav;

function _bindHistoryNavSync() {
    if (window.__navHistorySyncBound) return;
    window.__navHistorySyncBound = true;

    // Intercept pushState/replaceState to update .active classes only — the pill was
    // already positioned by the htmx:confirm handler, re-sliding would restart the transition.
    const wrapHistoryMethod = (methodName) => {
        const original = history[methodName];
        history[methodName] = function(...args) {
            const result = original.apply(this, args);
            _setNavClasses(window.location.href);
            return result;
        };
    };

    wrapHistoryMethod('pushState');
    wrapHistoryMethod('replaceState');
    // popstate (back/forward): full update with animation — no confirm handler fires.
    window.addEventListener('popstate', () => _updateNavActive(window.location.href, true));
}

// ─── SPA exit ─────────────────────────────────────────────────────────────────
// To a game by its address, or no motion wanted.
function _fadePage(main) {
    if (!main) return;
    main.style.transition = 'opacity var(--dur-micro) var(--ease-out)';
    main.style.opacity = '0';
}

// Both pages are there while one takes the other's place. The old one stays where it is and how it is, in its own <main>,
// held in the window (.page-past), and leaves from there; the new one gets a fresh <main> beside it. (It used to go
// first, and nothing was to be seen for a tenth of a second. Then its elements moved over into another layer: all of it
// was laid out and painted anew for that, 40 to 70ms in the first frame after the click.)
// Whoever holds on to <main> listens to `newmain` (onNewMain, utils.js).
const NEW_BEHIND = 100;         // ms the new page follows the old one: both to be read at once are a blur
let _leavesTo = null, _leaving = null;      // { dir, far }: clicked; { far, at }: on its way out
function _keepLeaving(main) {
    const to = _leavesTo;
    _leavesTo = null;
    if (!to) return;
    _leaving = { far: to.far, at: performance.now() };
    if (main.style.opacity === '0') return;         // the one before is not even there yet: nothing to be seen of it
    const r = main.getBoundingClientRect(), next = main.cloneNode(false), { own, where } = _inSightOf(main), cover = document.createElement('div');
    _allGoOut(own, to.dir, to.far, where);
    if (_edgeScaleCleanup) { _edgeScaleCleanup(); _edgeScaleCleanup = null; }      // its rows: the window is no longer theirs
    main.removeAttribute('id');
    main.classList.add('page-past');
    // It can't be clicked any more, by one pane over it. Nothing that is inherited is set on it (`inert`, `pointer-events`, a
    // class on all in it): 1200 elements were styled anew for that, 21ms.
    cover.className = 'page-cover';
    main.append(cover);
    Object.assign(main.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', opacity: '', transition: '' });
    next.removeAttribute('style');
    main.before(next);          // before it: what is looked for is found in the new page
    _mainEl = next;
    document.dispatchEvent(new CustomEvent('newmain', { detail: next }));
    // Once the last of it has faded, not by the clock: a late frame, and some of it went out at half its strength.
    Promise.allSettled(own.map((el) => _moving.get(el)?.fade.finished)).then(() => { own.forEach((el) => _settle(el)); main.remove(); });
}
document.addEventListener('htmx:beforeSwap', (e) => {
    if (e.detail?.target?.id !== 'main') return;
    _keepLeaving(e.detail.target);
    e.detail.target = _getMain();       // htmx puts the page in there; so does preload.js
});

// A page asked for before may still be coming, and took the place of the one asked for now: also of the page Back led
// to, of a game that was opened meanwhile, and of the one whose own tab was clicked.
function _callOffPage() {
    if (_spaNavEl) htmx.trigger(_spaNavEl, 'htmx:abort');
    _spaNavEl = _leavesTo = null;
}

// ─── htmx:confirm — intercept SPA nav clicks ─────────────────────────────────
document.body.addEventListener('htmx:confirm', (evt) => {
    const el = evt.detail.elt;
    // Match any SPA link: must target #main. Covers nav bar, game cards, and any
    // future SPA-routed element. Non-SPA hx-get calls (filters, partial swaps)
    // target other elements and are ignored here.
    if (!el.hasAttribute('hx-get') || el.getAttribute('hx-target') !== '#main') return;

    evt.preventDefault();

    const toPath = el.getAttribute('hx-get');
    // From a game back to where it was opened: that page as it was (dive.js). Its tab does the same.
    const from = history.state && history.state.from;
    if (from && (el.matches('.back-link') || (el.matches('.nav-link') && from.split('?')[0] === toPath))) { history.back(); return; }

    if (_pendingSpaNavTimer) { clearTimeout(_pendingSpaNavTimer); _pendingSpaNavTimer = null; }
    _spaNavGen++;
    if (_spaNavEl !== el) _callOffPage();

    const main = _getMain();

    if (el.closest('.nav-pill')) _positionPill(el, true);

    // Same-page nav (e.g. clicking Library while already on Library).
    if (toPath === location.pathname) {
        // Clicked away and straight back: the other page is called off, and this one may be fading already.
        if (_spaNavInFlight && main) {
            _clearExitState(main);
            _spaNavInFlight = false;
            sessionStorage.removeItem('nav-dir');
        }
        return;     // the page that is there stays as it is
    }

    // Game detail is a deep-link, not a sibling tab — fade in/out instead of
    // the horizontal tab slide. Leaving a game page via nav still uses slide.
    const isToGameDetail = toPath && toPath.startsWith('/game/');
    const dir = isToGameDetail ? null : _navDirection(location.pathname, toPath);
    if (dir) sessionStorage.setItem('nav-dir', dir);
    else sessionStorage.removeItem('nav-dir');

    // The card that was clicked grows into the game's page.
    if (isToGameDetail) {
        Dive.leaving(toPath);
        if (Dive.open(el, toPath)) return;
    }
    Dive.stop();

    // The old page leaves once the new one is there, beside it (_keepLeaving).
    const travels = !!dir && !_reducedMotion;
    _leavesTo = travels ? { dir: dir === 'forward' ? 1 : -1, far: Math.min(1, (Math.abs(NAV_ORDER[_navActivePath(toPath)] - NAV_ORDER[_navActivePath(location.pathname)]) - 1) / 4) } : null;
    _spaNavEl = el;

    // Pause glass before the exit animation starts — removes GPU glass work from
    // the INP presentation-delay critical path on nav interactions.
    if (window.pauseGlass && !travels) window.pauseGlass();
    if (!travels) _fadePage(main);
    // Resume in the next rAF so glass still tracks panels during the fade out.
    if (!travels) requestAnimationFrame(() => { if (window.resumeGlass) window.resumeGlass(); });

    if (scrollY < 1) _restTopBlur(true);
    _spaNavInFlight = true;
    // The new page waits for this, and it is usually there already. Under htmx's ~200ms issueRequest invalidation window.
    const exitDelay = travels ? 0 : _cssDur('--dur-micro');
    _pendingSpaNavTimer = setTimeout(() => {
        _pendingSpaNavTimer = null;
        if (travels) { evt.detail.issueRequest(); return; }       // the old page is there until the new one is
        // Scroll reset deferred to end of exit animation — so the slide/fade plays
        // from the user's current scroll position instead of teleporting to top first.
        haltScroll();
        window.scrollTo(0, 0);
        if (window.lenis) window.lenis.scrollTo(0, { immediate: true });
        if (window.pauseGlass) window.pauseGlass();
        evt.detail.issueRequest();
    }, exitDelay);
});

// ─── SPA post-swap: re-initialize page modules after htmx swaps <main> ───────
const PAGE_BODY_CLASSES = ['page-game-detail', 'auto-fetch-friends'];

function _applyBodyClasses(classes) {
    PAGE_BODY_CLASSES.forEach(cls => document.body.classList.remove(cls));
    classes.forEach(cls => document.body.classList.add(cls));
}

function _processSPAMeta(main) {
    const meta = main.querySelector('#spa-meta');
    if (!meta) return;
    Dive.then(() => { document.title = meta.dataset.title || 'Xbox Profile'; });
    _applyBodyClasses((meta.dataset.bodyClass || '').split(' ').filter(Boolean));
    refreshRateBadge();
    // The background's colours are the last played game's. Its canvas lies outside what is swapped: after a sync
    // they stayed the old game's until a reload. (glass-webgpu.js looks right after this.)
    if (meta.dataset.lastArt) document.getElementById('aurora-canvas')?.setAttribute('data-flow-art', meta.dataset.lastArt);
    // Update classes + reposition pill. For nav-pill clicks the pill was already
    // pre-slid in htmx:confirm (no-op here). For programmatic nav via startSpaNav
    // (heatmap, calendar, cmd-palette, tracking) the click source is outside
    // .nav-pill, so this is the only chance to move the pill to the new tab.
    _updateNavActive(meta.dataset.pagePath, true);
    meta.remove();
}

function _processSPAOverlay(main) {
    const overlayContainer = document.getElementById('spa-overlay-container');
    if (!overlayContainer) return;
    overlayContainer.innerHTML = '';
    const overlayContent = main.querySelector('#lightbox');
    if (overlayContent) overlayContainer.appendChild(overlayContent);
}

function _executeSPAScripts(main) {
    const scriptTpl = main.querySelector('#spa-scripts');
    if (!scriptTpl) return;
    const scripts = scriptTpl.content
        ? scriptTpl.content.querySelectorAll('script')
        : scriptTpl.querySelectorAll('script');
    scripts.forEach(oldScript => {
        const s = document.createElement('script');
        const cleanup = () => s.remove();
        if (oldScript.src) {
            s.src = oldScript.src;
            if (oldScript.defer) s.defer = true;
            s.onload = cleanup;
            s.onerror = cleanup;
        } else {
            s.textContent = oldScript.textContent;
        }
        document.body.appendChild(s);
        if (!oldScript.src) cleanup(); // inline scripts execute synchronously
    });
    scriptTpl.remove();
}

function _updateNavActive(path, animate) {
    _setNavClasses(path);
    const active = document.querySelector('.nav-pill .nav-link.active');
    if (active) _positionPill(active, animate);
}

// Shown again: what a page that was fading, or lay behind a game, was given.
function _clearExitState(main) {
    if (!main) return;
    main.style.opacity = '';
    main.style.transition = '';
    main.classList.remove('is-behind');
    if (main.style.transformOrigin) {       // it came nearer, or went (dive.js)
        main.style.transform = main.style.transformOrigin = '';
        if (window.trackGlassMotion) trackGlassMotion(main, false);
    }
}

// Run the full re-init pipeline on a freshly-swapped <main>: glass, entrance, reveal
// and idle-deferred modules. Back and forward come through here too (preload.js).
//
// In steps, as many a frame as there is time for (frame.js), <main> hidden until the last. Done in one, it held a 40-65ms frame at
// every tab switch: the page showed no sooner, and the tab highlight and the background
// stood still meanwhile.
//   1. the swap itself (the caller) and this: nothing is laid out yet
//   2. the page's parts (_parts), and its links get to work (`process`)
//   3. its controls take their shape, then glass and measuring
//   4. shown, with its entrance
const PARTS = 6, PART_MIN = 120;    // elements
// Laying out a whole page took 20-50ms. All of it is put out of the way; each step returned
// brings one part back. A game's page has parts of its own (dive.js).
function _parts(main) {
    const list = [], size = (el) => el.getElementsByTagName('*').length + 1;
    const shown = (el) => [...el.children].filter((c) => c.style.display !== 'none' && !/^(SCRIPT|TEMPLATE)$/.test(c.tagName));
    const all = shown(main).reduce((n, c) => n + size(c), 0), share = Math.max(all / PARTS, PART_MIN);
    (function walk(el) {
        for (const c of shown(el)) {
            const n = size(c);
            if (n > share && c.children.length > 1 && c instanceof HTMLElement) walk(c); else list.push([c, n]);
        }
    })(main);
    const parts = [];
    let sum = 0;
    for (const [el, n] of list) {
        const i = Math.min(Math.floor(sum / share), PARTS - 1);
        sum += n;
        (parts[i] ||= []).push([el, el.style.display]);
        el.style.display = 'none';
    }
    return parts.filter(Boolean).map((part) => () => part.forEach(([el, was]) => { el.style.display = was; }));
}

// The blur under the topbar costs two passes a frame, and at the top of a page there is
// nothing under it. It rests while pages change; it is back before anyone scrolls (or with
// the first pixel), because building it in a scroll's first frames was felt.
let _blurBack = 0;
function _restTopBlur(on) {
    const nav = document.getElementById('xbox-nav');
    clearTimeout(_blurBack);
    nav.classList.toggle('is-changing', on);
    if (on) _blurBack = setTimeout(_restTopBlur, 1100, false);
}
let _mainSwap = 0;      // newest swap; an older one's frames stop
function _reinitMain(main, process) {
    const swap = ++_mainSwap;

    main.classList.add('swapped');      // headers enter like everything else from here on (animations.css)
    main.style.transition = 'none';
    main.style.opacity = '0';
    main.style.transform = '';          // the old page's: this one is measured
    Dive.still();

    _gridDirty = true;
    _tableDirty = false;

    // The saved /library view, before it is laid out: the table showed first and turned into
    // the grid ~680ms later. Mirrors the SSR-time inline script.
    if (typeof applyEarlyLibraryView === 'function') applyEarlyLibraryView();
    const parts = Dive.pieces();
    if (!parts.length) parts.push(..._parts(main));

    haltScroll();       // or the old page's glide goes on in this one: the panel flew 110px too high and back
    window.scrollTo(0, 0);
    _restTopBlur(true);
    // Skip .anim-persist — bottom-of-page elements whose
    // anim-blur-rise hidden state translates them off the document, so the IO can
    // never see them cross into view to re-add animate-in. Keeping animate-in
    // pinned means they stay visible across SPA navs and still leave with the page (_inSightOf).
    main.querySelectorAll('.animate-in:not(.anim-persist)').forEach(el => el.classList.remove('animate-in'));
    _lightboxDirty = true;

    // Under a card in flight (dive.js) a frame has no room for more than one, and its controls
    // are few: they go with the measuring.
    const flying = Dive.busy;
    main.classList.remove('is-staged');     // another tab was clicked before that page's cards were all there
    let steps = [...parts, ...(flying ? [] : _cardSteps(main)), ..._shapeSteps(main), () => _measureMain(main), () => _enterMain(main)];
    if (flying) steps = [...parts, () => { _shapeSteps(main).forEach((f) => f()); _measureMain(main); }, () => _enterMain(main)];
    // A step of its own while the old page is still there to be seen; or it goes with the first, for the page to come sooner.
    if (process && _leaving) steps.unshift(process);
    else if (process) {
        const first = steps[0];
        steps[0] = () => { process(); first(); };
    }
    const laidOut = () => { if (!flying) main.getBoundingClientRect(); };      // now, so the clock sees it
    Frame.add(steps.map((step, i) => (i < steps.length - 1 ? () => { step(); laidOut(); } : step)), { rank: 0, alive: () => swap === _mainSwap });
}

// Cards in a list are laid out only once they are in sight (content-visibility), and Chrome finds that out as it draws:
// after the first part of the Timeline it did 8ms more that no step knew of, and the frame was late. So they come a few at
// a time here as well, as on the way back from a game (dive.js parts).
const CARD_STEPS = 4;
function _cardSteps(main) {
    if (!main.querySelector('.game-row, .lib-grid-card, .timeline-event-card, .ach-grid-card')) return [];
    main.classList.add('is-staged');
    let cards = null;
    return Array.from({ length: CARD_STEPS }, (_, i) => () => {
        cards ||= Dive.parts(main);
        if (i === CARD_STEPS - 1) cards.splice(0).forEach((f) => f()); else if (cards.length > 1) cards.shift()();
    });
}

// Its controls take their shape, a step each: chips, the date chip in that row, and the
// segmented controls, which turn their plain button row into a fit-width rounded track.
// Before the GPU prewarm measures the page and before anything is shown, the same order as
// a full load (init.js). Waiting for htmx:afterSettle was wrong twice over: on a real htmx
// request the full-width row was visible (and measured as GPU glass) for ~140ms, and
// preload.js's cache-hit / back-forward swaps dispatch only a synthetic afterSwap, so the
// control was never set up and stayed a full-width slab.
const _shapeSteps = (main) => [
    () => { if (typeof FilterBar !== 'undefined') FilterBar.enter(main); },
    () => { if (typeof _initTimelineDateChip === 'function') _initTimelineDateChip(); },
    () => { if (window.Segmented) Segmented.scan(main); },
];

function _measureMain(main) {
    if (window.lenis) {
        window.lenis.scrollTo(0, { immediate: true });
        // New page = new height; don't leave the scroll limit stale for the
        // ~250ms Lenis ResizeObserver debounce.
        window.lenis.resize();
    }
    // Its own glass controls, if they came in a later part than the swap's own scan saw.
    if (window.LiquidGlass) LiquidGlass.scan(main);

    // Re-initialize page modules in priority order:
    //   This frame: glass resume + prewarm
    //   Next rAF:   entrance direction + scroll animations (_enterMain)
    //   Then:       reveal highlight + blurhash
    //   Idle:       non-visual-critical modules
    //
    // Glass must prewarm BEFORE initPageEntrance so the GPU panel list is populated
    // when the entrance begins. Deferring prewarm past it
    // left glass 1 frame behind CSS on tab switches.
    if (window.resumeGlass) window.resumeGlass();
    if (window.prewarmGlassPanels) window.prewarmGlassPanels();
    Dive.arrived();
}

function _enterMain(main) {
    // Another tab was clicked in between: this page stays hidden for that swap to replace.
    // (_recoverSpaNav shows it again if the request fails.)
    if (!_spaNavInFlight) _clearExitState(main);
    Dive.entered();

    // Behind a panel in flight it was changed late (dive.js SWAP): what is on it follows close together.
    _enterWithin = Dive.busy ? 120 : 0;     // (a filter that found nothing had left its own)
    if (_leaving) { _enterFar = _leaving.far; _enterAfter = Math.max(0, NEW_BEHIND - (performance.now() - _leaving.at)); _wave = { far: _enterFar, at: performance.now() + _enterAfter }; _leaving = null; }
    initPageEntrance();
    initScrollAnimations(main, true);
    initEdgeScale();        // with the entrance, not after it: a row near the edge came in at full size and was then made smaller on its way
    initCaptureGroupAnimations(main);
    initTrophyWall(main);

    const gen = _spaNavGen, alive = () => gen === _spaNavGen;
    Frame.add([
        // Blurhash: O(1) dominant-color fast path per image + async Worker dispatch.
        () => initBlurhash(main),
        // Scope to new content only — nav elements are already initialized from DOMContentLoaded
        () => initRevealHighlight(main),
        initClickableRows,
        animateCountUp,
        showFinished,
        initHeatmapTooltip,
        () => initProfileCharts(main),
        Rehearse.schedule,      // after the entrance
    ], { rank: 1, alive });

    // Delay truly CPU-heavy idle tasks until AFTER the entrance cascade completes.
    // Worst case: ≤8 above-fold leaders × 80ms/step = ~640ms. Without this guard,
    // requestIdleCallback fires between the first few steps (browser idle between
    // 80ms gaps) and heavy tasks (scroll reveal) cause a visible
    // mid-cascade pause — "1-3 tiles appear, freeze, then the rest animate".
    const CASCADE_WAIT = 680;
    setTimeout(() => Frame.add([
        () => { LiquidGlass.scan(main); requestGlassPanelsUpdate(); },      // lets go of the page that was left
        initTimelineCalendar,
        restoreLibraryView,
        () => { if (typeof prewarmCapturesOffView === 'function') prewarmCapturesOffView(); },
        () => { if (typeof updateExportLinks === 'function') updateExportLinks(); },
        () => { if (document.body.classList.contains('auto-fetch-friends')) fetchFriends(); },
    ], { alive }), CASCADE_WAIT);
}

// Back on the page a game was opened from: its own elements, as they were left (dive.js). Nothing
// is set up twice and nothing makes an entrance; what watched them watches them again.
function _restoreMain(main, kept) {
    const swap = ++_mainSwap;
    const inFrame = (fn) => requestAnimationFrame(() => { if (swap === _mainSwap) fn(); });

    Dive.still();
    if (window.trackGlassMotion) trackGlassMotion(main, false);     // the flight says so again. Or a tab clicked now left it moving for good: 60 frames a second
    _restTopBlur(false);        // it comes back scrolled
    Object.assign(main.style, { transition: 'none', opacity: '0', transform: '', transformOrigin: '' });
    main.classList.add('is-staged');
    Dive.then(() => { document.title = kept.title; });
    _applyBodyClasses(kept.body);
    _updateNavActive(location.pathname, true);
    document.getElementById('spa-overlay-container')?.replaceChildren(...kept.over.childNodes);
    _lightboxDirty = true;

    // Put back into the page, every entrance made by the stylesheet starts over: the covers on the profile
    // tipped up once more, and the panel flew to where one of them was just then.
    for (const a of main.getAnimations({ subtree: true })) {
        if (a instanceof CSSAnimation && a.effect.getComputedTiming().endTime !== Infinity) a.finish();
    }
    haltScroll();
    if (window.lenis) window.lenis.resize();
    window.scrollTo(0, kept.y);
    Dive.align(kept);
    initEdgeScale();

    // Parts of a long page have a guessed height in their first frame (content-visibility): aligned again.
    inFrame(() => {
        Dive.align(kept);
        if (window.resumeGlass) window.resumeGlass();
        if (window.prewarmGlassPanels) window.prewarmGlassPanels();
        const parts = Dive.parts(main), next = () => {
            if (parts.length) { parts.shift()(); inFrame(next); return; }
            if (_spaNavInFlight) return;
            Dive.align(kept);
            initEdgeScale();        // its row has the size it keeps, before it is measured (now, not in the next frame)
            window.__rowMutationQueue.splice(0).forEach((f) => f());
            Dive.arrived();
            Dive.show(main, kept);
            initScrollAnimations(main);
            initCaptureGroupAnimations(main);
            initTrophyWall(main);
            initHeatmapTooltip();
            initTimelineCalendar();
            FilterBar.enter(main);
            Rehearse.schedule();
        };
        inFrame(next);
    });
}

// htmx 2 fires afterSwap once per inserted top-level node — a page swap into
// #main dispatches it dozens of times in one task. Run the (expensive) re-init
// pipeline once per swap batch; the microtask reset re-arms for the next nav.
let _mainSwapHandled = false;
document.body.addEventListener('htmx:afterSwap', (evt) => {
    if (evt.detail.target?.id !== 'main') return;   // Back sends one without a target
    if (_mainSwapHandled) return;
    _mainSwapHandled = true;
    queueMicrotask(() => { _mainSwapHandled = false; });

    const main = evt.detail.target;
    _spaNavInFlight = false;
    if (evt.detail.kept) { _restoreMain(main, evt.detail.kept); return; }

    _processSPAMeta(main);
    _processSPAOverlay(main);
    _executeSPAScripts(main);

    _reinitMain(main, evt.detail.process);
});

document.body.addEventListener('htmx:afterSettle', (evt) => {
    if (evt.detail.target?.id !== 'main') return;   // Back sends one without a target
    _setNavClasses(location.pathname);
});

// ─── SPA navigation error recovery ───────────────────────────────────────────
// If the htmx request for #main fails, htmx:afterSwap never fires so _spaNavInFlight
// stays true — the pill ResizeObserver silently ignores all resize events until the
// next successful nav. Main may also be left faded out (opacity 0).
// Restore both here so the page remains usable after network errors.
function _recoverSpaNav(evt) {
    if (evt.detail.target?.id !== 'main') return;
    _spaNavInFlight = false;
    _leavesTo = null;
    sessionStorage.removeItem('nav-dir');
    _clearExitState(_getMain());
    _updateNavActive(location.pathname, true);      // the pill was on its way to the page that failed
    if (window.resumeGlass) window.resumeGlass();   // paused for it: it stood still, and was drawn all the time
}

document.body.addEventListener('htmx:responseError', _recoverSpaNav);
document.body.addEventListener('htmx:sendError', _recoverSpaNav);

// ─── Non-SPA link exit (game detail, external pages) ─────────────────────────
// Ctrl, Cmd, Shift or Alt on a link is the browser's: a new tab, window or download.
const _modifiedClick = (e) => e.ctrlKey || e.metaKey || e.shiftKey || e.altKey;

// htmx listens on the link itself and would open the page here, so it never gets to see one.
document.addEventListener('click', (e) => {
    if (_modifiedClick(e) && e.target.closest('a[hx-get], button')?.matches('a')) e.stopPropagation();
}, true);

document.addEventListener('click', (e) => {
    if (e.defaultPrevented || _modifiedClick(e)) return;
    const link = e.target.closest('a[href]');
    if (!link || link.target || link.hasAttribute('download') ||
        link.getAttribute('href').startsWith('#') ||
        link.getAttribute('href').startsWith('javascript')) return;
    // htmx has not taken this one: it connects a link a moment after it is put in, and never if it was moved meanwhile,
    // like the days that go on with a month (infinite.js). Over half the games of a scrolled Timeline loaded a new page.
    if (link.hasAttribute('hx-get') && link.getAttribute('hx-target') === '#main') {
        e.preventDefault();
        startSpaNav(link.getAttribute('hx-get'));
        return;
    }
    if (link.hasAttribute('hx-get') || link.hasAttribute('hx-post')) return;
    const href = link.getAttribute('href');
    if (!href.startsWith('/')) return;
    e.preventDefault();
    startFullNav(href);
});

// ─── Nav pill track ───────────────────────────────────────────────────────────
// Single ResizeObserver handles font swaps and window resizes. If the user arrived
// via startFullNav (which saves 'pill-from-path'), the inline first-paint script
// parked the track at the FROM link — we schedule a slide to the active link so
// the pill appears to travel across tabs visually.
let _pillInitialSlidePending = false;

function initNavPillTrack() {
    const pill = document.querySelector('.nav-pill');
    if (!pill) return;
    _bindHistoryNavSync();
    // Bind the shared control now (not on first placement) so a drag works
    // from the first frame.
    const navTrack = document.getElementById('nav-pill-track');
    if (navTrack) _pillDropFor(navTrack);
    // Narrow screens scroll the pill sideways; its glass layer is an
    // absolutely positioned child and would scroll away with the labels.
    const pillGlass = pill.querySelector(':scope > .nav-pill-glass');
    if (pillGlass) {
        pill.addEventListener('scroll', () => {
            pillGlass.style.translate = pill.scrollLeft ? pill.scrollLeft + 'px 0' : '';
        }, { passive: true });
    }

    const fromPath = sessionStorage.getItem('pill-from-path');
    sessionStorage.removeItem('pill-from-path');
    const currentNavPath = _navActivePath(location.pathname);
    const shouldSlideIn = fromPath && _navActivePath(fromPath) !== currentNavPath;

    if (shouldSlideIn) {
        _pillInitialSlidePending = true;
        // Double rAF: let the browser commit the FROM position from the inline
        // script before flipping to TO and starting the transition.
        requestAnimationFrame(() => requestAnimationFrame(() => {
            const active = pill.querySelector('.nav-link.active');
            if (active) _positionPill(active, true);
            setTimeout(() => { _pillInitialSlidePending = false; }, _cssDur('--dur-pill') + 32);
        }));
    }

    // Measure again, never from the cache: a font arriving after the first placement widens
    // the tabs, and the selection stayed up to 28px off its label.
    const replace = () => {
        _invalidatePillCache();
        if (_spaNavInFlight || _pillInitialSlidePending) return;
        const active = pill.querySelector('.nav-link.active');
        if (active) _positionPill(active, false);
    };
    new ResizeObserver(replace).observe(pill);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(replace);
}

// ─── Scroll-aware nav ─────────────────────────────────────────────────────────
let _scrollNavInit = false;

function initScrollNav() {
    if (_scrollNavInit) return;
    const nav = document.getElementById('xbox-nav');
    if (!nav) return;
    _scrollNavInit = true;

    const THRESHOLD = 20;
    let scrolled = false, overPage = false;

    // Back-to-top button lives outside <main> (persists across SPA nav). Driven
    // from the same scroll signal as the nav, so there's one scroll subscription.
    const backTop = document.getElementById('back-to-top');
    let backVisible = false;

    function check(scrollY) {
        // The dim along the top edge (liquid.css) starts with the first pixel, before
        // anything has reached it.
        if ((scrollY > 0.5) !== overPage) {
            overPage = !overPage;
            nav.classList.toggle('over-page', overPage);
            if (overPage) _restTopBlur(false);
        }
        const isScrolled = scrollY > THRESHOLD;
        if (isScrolled !== scrolled) {
            scrolled = isScrolled;
            nav.classList.toggle('scrolled', scrolled);
        }
        if (backTop) {
            const show = scrollY > window.innerHeight * 1.5;
            if (show !== backVisible) {
                backVisible = show;
                Materialize[show ? 'show' : 'hide'](backTop, 'visible');
            }
        }
    }

    if (backTop) {
        backTop.addEventListener('click', () => {
            if (!window.lenis) { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
            // From far away the first frame already passes screens of the page: they are skipped, or every row on the way
            // was rendered for the one frame it is in sight, and put away again when the page had arrived.
            const flies = 8 * innerHeight;
            if (scrollY > flies) lenis.scrollTo(flies, { immediate: true });
            lenis.scrollTo(0);
        });
    }

    // Defer initial scrollY read off the critical path; reading window.scrollY
    // synchronously at init time forces layout if styles are dirty.
    requestAnimationFrame(() => check(window.scrollY));

    if (window.lenis) {
        window.lenis.on('scroll', ({ scroll }) => check(scroll));
    } else {
        let scrollRaf = false;
        window.addEventListener('scroll', () => {
            if (!scrollRaf) {
                scrollRaf = true;
                Motion.frame(() => { scrollRaf = false; check(window.scrollY); });
            }
        }, { passive: true });
    }
}
