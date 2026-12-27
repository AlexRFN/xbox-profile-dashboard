// === nav.js ===
// SPA navigation: htmx:confirm exit animation, htmx:afterSwap re-init,
// non-SPA link exit, nav pill slide, scroll-aware nav, page entrance direction.
// globals: initNavPillTrack, initScrollNav
// sets: _tabEnterClass, _lastTabEnterClass (consumed by animations.js)

const NAV_ORDER = { '/': 0, '/library': 1, '/achievements': 2, '/timeline': 3, '/captures': 4, '/friends': 5 };

const TAB_EXIT_FWD  = 'tab-exit-forward';
const TAB_EXIT_BACK = 'tab-exit-back';
const ALL_EXIT_CLASSES = [TAB_EXIT_FWD, TAB_EXIT_BACK];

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
    if (path.startsWith('/game/')) return '/library';
    if (path.startsWith('/timeline')) return '/timeline';
    return path;
}

// Page entrance — two modes, same per-element stagger, different axis:
//   Fresh load  → vertical (rise/drop/pop as defined in CSS)
//   Tab switch  → horizontal (per-element .tab-enter-forward / .tab-enter-back)
function initPageEntrance() {
    const dir = sessionStorage.getItem('nav-dir');
    sessionStorage.removeItem('nav-dir');
    _tabEnterClass = dir === 'forward' ? 'tab-enter-forward'
                   : dir === 'back'    ? 'tab-enter-back'
                   : null;
    _lastTabEnterClass = _tabEnterClass;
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

let _pillSpring = null;
let _pillInsetPx = null;   // --nav-pill-inset, read once (tokens.css)
function _pillInset() {
    if (_pillInsetPx === null) _pillInsetPx = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--nav-pill-inset')) || 2;
    return _pillInsetPx;
}
function _pillSpringFor(track) {
    if (_pillSpring && _pillSpring.track === track) return _pillSpring;
    const pill = track.closest('.nav-pill');
    const links = () => [...pill.querySelectorAll(':scope > .nav-link')];
    // The nav is one of the app's segmented controls (segmented.js): same lens,
    // same lift, same drag, same keys. This file keeps what is nav-specific —
    // placement (first-paint park, cross-tab slide, narrow-screen centring)
    // and navigating on select.
    // The bar's glass is cut away under the selection drop (liquid.css,
    // .nav-pill-glass mask). The drop sat on the bar's glass and re-bent and
    // re-frosted an image the bar had already bent and frosted: glass through
    // glass. Through the lifted drop (which magnifies) a 2-device-px stripe
    // pattern kept ~1% of its contrast vs ~19% for the bar alone; with the bar
    // cut away under it, the drop refracts the page itself, the way it does
    // everywhere else. Same filters, less area: no extra cost. The hole is the
    // drop's *visual* capsule (layout box × lift scale about its centre), 1px
    // inside its rim so the drop's own edge covers the seam. Both layers sit in
    // the pill's padding box, so no layout is read per frame.
    // The hole never reaches the bar's own top/bottom edges: HOLE_EDGE px of the
    // bar's glass (its rim light and the start of its fold) stay under the
    // drop, so the lifted drop, which outgrows the bar, still shows the bar's
    // glass edges bending inside it. Only the bar's flat interior, where the
    // double frost did the damage, is cut. Parked, the drop fits inside that
    // band, so the band changes nothing at rest.
    const glass = pill.querySelector('.nav-pill-glass');
    const hole = { x: 0, w: 0, sc: 1, top: -1, h: 0, gh: 0, key: '' };
    const HOLE_INSET = 1, HOLE_EDGE = 3;
    const cutHole = () => {
        if (!glass || !(hole.w > 0)) return;
        if (hole.top < 0) {
            hole.top = track.offsetTop;
            hole.h = track.getBoundingClientRect().height;
            hole.gh = glass.getBoundingClientRect().height;
        }
        if (!(hole.h > 0)) return;
        const cx = hole.x + hole.w / 2, cy = hole.top + hole.h / 2;
        const top = Math.max(cy - hole.h * hole.sc / 2 + HOLE_INSET, HOLE_EDGE);
        const bot = Math.min(cy + hole.h * hole.sc / 2 - HOLE_INSET, hole.gh - HOLE_EDGE);
        const vh = Math.max(0, bot - top);
        const vw = Math.max(vh, hole.w * hole.sc - 2 * HOLE_INSET);
        const l = cx - vw / 2, t = top;
        const key = l.toFixed(2) + ' ' + t.toFixed(2) + ' ' + vw.toFixed(2) + ' ' + vh.toFixed(2);
        if (key === hole.key) return;
        hole.key = key;
        // The bar's glass may be drawn by the nav's shared glass layer
        // (LiquidGlass.group): it subtracts the same hole, so it gets the vars too.
        for (const tgt of [glass, ...(glass.__lgHoleSinks || [])]) {
            const s = tgt.style;
            s.setProperty('--hole-l', l.toFixed(2) + 'px');            // left cap
            s.setProperty('--hole-r', (l + vw - vh).toFixed(2) + 'px'); // right cap
            s.setProperty('--hole-m', (l + vh / 2).toFixed(2) + 'px');  // middle band
            s.setProperty('--hole-t', t.toFixed(2) + 'px');
            s.setProperty('--hole-d', vh.toFixed(2) + 'px');            // cap diameter = height
            s.setProperty('--hole-mw', (vw - vh).toFixed(2) + 'px');    // middle band width
        }
    };
    window.addEventListener('resize', () => { hole.top = -1; hole.key = ''; cutHole(); }, { passive: true });
    const ctl = Segmented.bind(pill, {
        nav: true,
        thumb: track,
        items: links,
        active: () => pill.querySelector(':scope > .nav-link.active'),
        write(x, w) {
            track.style.setProperty('--pill-x', x.toFixed(2) + 'px');
            track.style.setProperty('--pill-w', w.toFixed(2) + 'px');
            hole.x = x; hole.w = w;
            cutHole();
        },
        // Segmented's lift scale (the drop inflates about its centre).
        scaled(sc) { hole.sc = sc; cutHole(); },
        place(animate) {
            // The thumb was dragged off its cached spot: re-place for real.
            _invalidatePillCache();
            const a = pill.querySelector(':scope > .nav-link.active');
            if (a) _positionPill(a, animate);
        },
        // Released over another tab: navigate there (htmx:confirm slides the
        // thumb on from where the drag left it).
        select: (link) => link.click(),
        // The green label overlay counter-slides inside the track
        // (left: inset − --pill-x); the drop's centre in its coordinates.
        glow: () => track.querySelector('.nav-pill-glow'),
        glowOrigin: (lx, lw, h) => [lx + lw / 2 - 1 - _pillInset(), h / 2 - 1],
    });
    const sp = ctl.spring;
    // Seed from the first-paint position (inline script in _shell_nav_open.html
    // parks the track — possibly at the FROM link for a cross-tab slide).
    const px = parseFloat(track.style.getPropertyValue('--pill-x'));
    const pw = parseFloat(track.style.getPropertyValue('--pill-w'));
    if (!Number.isNaN(px) && !Number.isNaN(pw)) sp.to(px, pw, false);
    sp.track = track;
    _pillSpring = sp;
    return sp;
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
    // Motion is LiquidMotion.edgeSpring (liquid.js), not a CSS transition: position
    // and width ride their own springs and the capsule stretches along the motion
    // in proportion to its speed, then relaxes to the exact target; a second
    // click mid-flight retargets with velocity preserved. The glow overlay
    // counter-slides off the same --pill-x, frame for frame.
    _pillSpringFor(track).to(x, w, wantAnimate);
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

    const main = _getMain();
    if (main) {
        main.style.transition = 'opacity var(--dur-micro) var(--ease-exit)';
        main.style.opacity = '0';
    }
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
    // Must outlive htmx's confirm→exit-delay→issueRequest chain. Directional
    // nav waits --dur-fast (~250ms) before firing the request; removing the
    // source element before then aborts the flow mid-exit (frozen page).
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

// ─── Same-page navigation (e.g. Library → Library) ───────────────────────────
// Fades out, resets library state, then fades back in — no actual htmx request.
function _handleSamePageNav(gen) {
    const main = _getMain();
    if (main) {
        main.style.transition = 'opacity var(--dur-micro) var(--ease-exit)';
        main.style.opacity = '0';
    }
    _pendingSpaNavTimer = setTimeout(() => {
        _pendingSpaNavTimer = null;
        if (gen !== _spaNavGen) return;
        if (main) { main.style.opacity = ''; main.style.transition = ''; }
        _gridDirty = true;
        _tableDirty = true;
        if (window.resumeGlass) window.resumeGlass();
        setLibraryView(_currentLibView);
    }, _cssDur('--dur-micro'));
}

// ─── SPA exit animation ───────────────────────────────────────────────────────
// Directional nav: slide main off-screen via CSS class (per-child translate+opacity).
// Non-directional nav (game detail): zoom out + fade <main> as a whole — scale
// mirrors the entrance --scale-rise so the page "retracts" before the game page's
// own entrance animation lands. Applied inline to avoid per-child selectors
// interfering with the htmx confirm → issueRequest handshake.
function _applySpaExitAnimation(main, dir) {
    if (!main) return;
    if (dir) {
        _markLeaving(main);
        main.classList.add(dir === 'forward' ? TAB_EXIT_FWD : TAB_EXIT_BACK);
    } else {
        main.style.transition = 'opacity var(--dur-micro) var(--ease-out)';
        main.style.opacity = '0';
    }
}

// ─── htmx:confirm — intercept SPA nav clicks ─────────────────────────────────
document.body.addEventListener('htmx:confirm', (evt) => {
    const el = evt.detail.elt;
    // Match any SPA link: must target #main. Covers nav bar, game cards, and any
    // future SPA-routed element. Non-SPA hx-get calls (filters, partial swaps)
    // target other elements and are ignored here.
    if (!el.hasAttribute('hx-get') || el.getAttribute('hx-target') !== '#main') return;

    evt.preventDefault();

    if (_pendingSpaNavTimer) { clearTimeout(_pendingSpaNavTimer); _pendingSpaNavTimer = null; }
    _spaNavGen++;

    const main = _getMain();
    const toPath = el.getAttribute('hx-get');

    if (el.closest('.nav-pill')) _positionPill(el, true);

    // Same-page nav (e.g. clicking Library while already on Library).
    if (toPath === location.pathname) {
        // Clicked away and straight back: the timer that would have swapped the page
        // was just cancelled, but this page is already sliding out. Bring it back, or
        // it stays blank.
        if (_spaNavInFlight && main) {
            _clearExitState(main);
            _spaNavInFlight = false;
            sessionStorage.removeItem('nav-dir');
        }
        if (document.getElementById('library-table-wrap')) _handleSamePageNav(_spaNavGen);
        return;
    }

    // Game detail is a deep-link, not a sibling tab — fade in/out instead of
    // the horizontal tab slide. Leaving a game page via nav still uses slide.
    const isToGameDetail = toPath && toPath.startsWith('/game/');
    const dir = isToGameDetail ? null : _navDirection(location.pathname, toPath);
    if (dir) sessionStorage.setItem('nav-dir', dir);
    else sessionStorage.removeItem('nav-dir');

    // Pause glass before the exit animation starts — removes GPU glass work from
    // the INP presentation-delay critical path on nav interactions.
    if (window.pauseGlass) window.pauseGlass();
    _applySpaExitAnimation(main, dir);
    // Resume in the next rAF so glass still tracks panels during the slide/fade out.
    requestAnimationFrame(() => { if (window.resumeGlass) window.resumeGlass(); });

    _spaNavInFlight = true;
    // The new page waits for this, and it is usually preloaded already: at 340ms the
    // exit was most of the time between a tab click and the page. Both stay under
    // htmx's ~200ms issueRequest invalidation window.
    // The ease-out has the old page all but gone (~5%) at 0.62 of its 180ms; the rest was
    // a blank screen. The new page needs that time: it is set up over three frames.
    const exitDelay = dir ? _cssDur('--dur-exit') * 0.62 : _cssDur('--dur-micro');
    _pendingSpaNavTimer = setTimeout(() => {
        _pendingSpaNavTimer = null;
        // Scroll reset deferred to end of exit animation — so the slide/fade plays
        // from the user's current scroll position instead of teleporting to top first.
        // Jump lands under cover of the imminent innerHTML swap, so no visible flash:
        // what was out of sight didn't slide away, so the whole page is hidden first.
        if (dir && main) { main.style.transition = 'none'; main.style.opacity = '0'; }
        window.scrollTo(0, 0);
        if (window.lenis) window.lenis.scrollTo(0, { immediate: true });
        if (window.pauseGlass) window.pauseGlass();
        evt.detail.issueRequest();
    }, exitDelay);
});

// ─── SPA post-swap: re-initialize page modules after htmx swaps <main> ───────
const PAGE_BODY_CLASSES = ['page-game-detail', 'auto-fetch-friends'];

// Fallback used by historyRestore when the cached HTML predates #spa-meta (e.g.
// the page was first reached via full-page SSR, not an htmx swap).
function _bodyClassesForPath(path) {
    const classes = [];
    if (path.startsWith('/game/')) classes.push('page-game-detail');
    if (path === '/friends') classes.push('auto-fetch-friends');
    return classes;
}

function _applyBodyClasses(classes) {
    PAGE_BODY_CLASSES.forEach(cls => document.body.classList.remove(cls));
    classes.forEach(cls => document.body.classList.add(cls));
}

function _processSPAMeta(main) {
    const meta = main.querySelector('#spa-meta');
    if (!meta) return;
    document.title = meta.dataset.title || 'Xbox Profile';
    _applyBodyClasses((meta.dataset.bodyClass || '').split(' ').filter(Boolean));
    updateRateBadge(meta.dataset.rateUsed || '0');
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

// Clear all exit-animation state left behind by _applySpaExitAnimation. Called
// from both afterSwap (forward nav) and htmx:historyRestore (back/forward nav).
function _clearExitState(main) {
    if (!main) return;
    main.classList.remove(...ALL_EXIT_CLASSES);
    main.querySelectorAll('.leaving').forEach((el) => el.classList.remove('leaving'));
    main.style.opacity = '';
    main.style.transition = '';
}

// Run the full re-init pipeline on a freshly-swapped <main>. Shared by afterSwap
// and historyRestore so cached back-nav content gets glass, entrance, reveal, and
// idle-deferred modules just like a forward nav does.
//
// Over three frames, <main> hidden until the last. Done in one, it held a 40-65ms frame at
// every tab switch: the page showed no sooner, and the tab highlight and the background
// stood still meanwhile.
//   1. the swap itself (the caller) and this: the page is laid out, unseen
//   2. measuring and glass: the layout is there already
//   3. shown, with its entrance
let _mainSwap = 0;      // newest swap; an older one's frames stop
function _reinitMain(main) {
    const swap = ++_mainSwap;
    const inFrame = (fn) => requestAnimationFrame(() => { if (swap === _mainSwap) fn(); });

    main.classList.remove(...ALL_EXIT_CLASSES);
    main.classList.add('swapped');      // headers enter like everything else from here on (animations.css)
    main.style.transition = 'none';
    main.style.opacity = '0';

    _gridDirty = true;
    _tableDirty = false;

    window.scrollTo(0, 0);
    // Skip .anim-persist — bottom-of-page elements whose
    // anim-blur-rise hidden state translates them off the document, so the IO can
    // never see them cross into view to re-add animate-in. Keeping animate-in
    // pinned means they stay visible across SPA navs but still participate in
    // tab-exit transforms (selector requires .anim-blur-rise.animate-in).
    main.querySelectorAll('.animate-in:not(.anim-persist)').forEach(el => el.classList.remove('animate-in'));
    _lightboxDirty = true;

    inFrame(() => {
        _measureMain(main);
        inFrame(() => _enterMain(main));
    });
}

function _measureMain(main) {
    if (typeof FilterBar !== 'undefined') FilterBar.enter(main);
    if (typeof _initTimelineDateChip === 'function') _initTimelineDateChip();   // a chip in that row
    if (window.lenis) {
        window.lenis.scrollTo(0, { immediate: true });
        // New page = new height; don't leave the scroll limit stale for the
        // ~250ms Lenis ResizeObserver debounce.
        window.lenis.resize();
    }

    // Segmented controls turn their plain button row into a fit-width rounded
    // track. Do it here, before the GPU prewarm measures the page and before
    // anything is shown, the same order as a full load (init.js).
    // Waiting for htmx:afterSettle was wrong twice over: on a real htmx request
    // the full-width row was visible (and measured as GPU glass) for ~140ms,
    // and preload.js's cache-hit / back-forward swaps dispatch only a synthetic
    // afterSwap, so the control was never set up and stayed a full-width slab.
    if (window.Segmented) Segmented.scan(main);

    // Re-initialize page modules in priority order:
    //   This frame: glass resume + prewarm
    //   Next rAF:   entrance direction + scroll animations (_enterMain)
    //   Then:       reveal highlight + blurhash
    //   Idle:       non-visual-critical modules
    //
    // Glass must prewarm BEFORE initPageEntrance so the GPU panel list is populated
    // when the tab-switch class triggers the CSS entrance. Deferring prewarm past it
    // left glass 1 frame behind CSS on tab switches.
    if (window.resumeGlass) window.resumeGlass();
    if (window.prewarmGlassPanels) window.prewarmGlassPanels();

    // Synchronously restore saved /library view BEFORE entrance animations.
    // Without this, the table view paints first and restoreLibraryView() in
    // the idle-deferred bucket switches to grid ~680ms later, producing a
    // visible table-flash on SPA nav. Mirrors the SSR-time inline script.
    if (typeof applyEarlyLibraryView === 'function') applyEarlyLibraryView();
}

function _enterMain(main) {
    // Another tab was clicked in between: this page stays hidden for that swap to replace.
    // (_recoverSpaNav shows it again if the request fails.)
    if (!_spaNavInFlight) _clearExitState(main);

    initPageEntrance();
    initScrollAnimations(main, true);
    initCaptureGroupAnimations(main);
    initTrophyWall(main);

    const gen = _spaNavGen;
    requestAnimationFrame(() => {
        if (gen !== _spaNavGen) return;
        // Scope to new content only — nav elements are already initialized from DOMContentLoaded
        initRevealHighlight(main);
        fireCompletionConfetti();

        Rehearse.schedule(1300);   // after the entrance

        // Run immediately in this rAF — lightweight, starts as cards become visible.
        animateCountUp();
        initHeatmapTooltip();
        initProfileCharts(main);
        initClickableRows();
        // Blurhash: O(1) dominant-color fast path per image + async Worker dispatch.
        // Safe to call here — nothing blocks; full decode happens off-thread.
        initBlurhash(main);
        // Pause infinite decorative animations when off-screen (idempotent, scoped).
        initOffscreenAnimationPause(main);

        // Delay truly CPU-heavy idle tasks until AFTER the entrance cascade completes.
        // Worst case: ≤8 above-fold leaders × 80ms/step = ~640ms. Without this guard,
        // requestIdleCallback fires between the first few steps (browser idle between
        // 80ms gaps) and heavy tasks (scroll reveal) cause a visible
        // mid-cascade pause — "1-3 tiles appear, freeze, then the rest animate".
        const CASCADE_WAIT = 680;
        const idle = window.requestIdleCallback || ((cb) => setTimeout(cb, 16));
        setTimeout(() => idle(() => {
            if (gen !== _spaNavGen) return;
            initRowScrollReveal();
            initEdgeScale();
            initTimelineCalendar();
            initTimelineContinuationFix();
            restoreLibraryView();
            if (typeof prewarmCapturesOffView === 'function') prewarmCapturesOffView();
            if (typeof updateExportLinks === 'function') updateExportLinks();
            if (document.body.classList.contains('auto-fetch-friends')) fetchFriends();
        }), CASCADE_WAIT);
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

    _processSPAMeta(main);
    _processSPAOverlay(main);
    _executeSPAScripts(main);

    _reinitMain(main);
});

// Back/forward nav: htmx swaps cached HTML into the history target and fires
// historyRestore (NOT afterSwap). Without this handler, the exit classes from
// the forward nav stay on <main>, body classes from the previous page remain,
// and no entrance animation fires — children stay invisible and the dark aurora
// shows through = "black flash on back". Mirror the afterSwap pipeline here.
document.body.addEventListener('htmx:historyRestore', () => {
    _spaNavGen++;
    _spaNavInFlight = false;
    const main = _getMain();
    if (!main) return;
    // Prefer #spa-meta if cached (SPA-swapped entry); otherwise derive body classes
    // from URL so pages first reached via SSR (no #spa-meta in cache) still look right.
    const hasMeta = !!main.querySelector('#spa-meta');
    if (hasMeta) {
        _processSPAMeta(main);
    } else {
        _applyBodyClasses(_bodyClassesForPath(location.pathname));
        _setNavClasses(location.pathname);
    }
    _processSPAOverlay(main);
    _executeSPAScripts(main);
    sessionStorage.removeItem('nav-dir'); // back-nav shouldn't replay a tab-slide entrance
    _reinitMain(main);
});

document.body.addEventListener('htmx:afterSettle', (evt) => {
    if (evt.detail.target?.id !== 'main') return;   // Back sends one without a target
    _setNavClasses(location.pathname);
});

// ─── SPA navigation error recovery ───────────────────────────────────────────
// If the htmx request for #main fails, htmx:afterSwap never fires so _spaNavInFlight
// stays true — the pill ResizeObserver silently ignores all resize events until the
// next successful nav. Main is also left in its exit state (opacity 0 or tab-exit
// class). Restore both here so the page remains usable after network errors.
function _recoverSpaNav(evt) {
    if (evt.detail.target?.id !== 'main') return;
    _spaNavInFlight = false;
    _clearExitState(_getMain());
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
        link.getAttribute('href').startsWith('javascript') ||
        link.hasAttribute('hx-get') || link.hasAttribute('hx-post')) return;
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
    if (navTrack) _pillSpringFor(navTrack);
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
                backTop.classList.toggle('visible', show);
            }
        }
    }

    if (backTop) {
        backTop.addEventListener('click', () => {
            if (window.lenis) window.lenis.scrollTo(0);
            else window.scrollTo({ top: 0, behavior: 'smooth' });
        });
    }

    // Defer initial scrollY read off the critical path; reading window.scrollY
    // synchronously at init time forces layout if styles are dirty.
    requestAnimationFrame(() => check(window.scrollY));

    // Scroll-idle gate for always-visible nav animations (nav-liquid-sweep; the old nav-glow-pulse is now a static glow).
    // Adds is-scrolling on the nav while scrolling; removes after 200ms idle. CSS pauses
    // the persistent loops while present — the user's eye is on scrolling content, not the nav.
    // The class goes on the nav element, NOT <html>: a root class change invalidates
    // style for the entire document (measured ~4ms full-page recalc per toggle on a
    // 50-row library), and every scroll stop/start pays the toggle twice.
    //
    // Deadline-based instead of clearTimeout+setTimeout per event: Lenis emits 'scroll'
    // every animation frame for the whole smooth-scroll ease (~120/s on high-Hz displays),
    // so per-event timer churn was ~2 timer syscalls per frame for the entire scroll.
    // Here each event is two property writes; the single timer re-arms itself until the
    // deadline passes. Same observable behavior (class drops SCROLL_IDLE_MS after the
    // last scroll event, within timer precision).
    let scrollIdleTimer = 0;
    let scrollIdleDeadline = 0;
    let isScrolling = false;
    const SCROLL_IDLE_MS = 200;
    function onScrollIdleTimer() {
        const remaining = scrollIdleDeadline - performance.now();
        if (remaining > 0) {
            scrollIdleTimer = setTimeout(onScrollIdleTimer, remaining);
            return;
        }
        scrollIdleTimer = 0;
        isScrolling = false;
        nav.classList.remove('is-scrolling');
    }
    function bumpScrollIdle() {
        if (!isScrolling) { isScrolling = true; nav.classList.add('is-scrolling'); }
        scrollIdleDeadline = performance.now() + SCROLL_IDLE_MS;
        if (!scrollIdleTimer) scrollIdleTimer = setTimeout(onScrollIdleTimer, SCROLL_IDLE_MS);
    }

    if (window.lenis) {
        window.lenis.on('scroll', ({ scroll }) => { check(scroll); bumpScrollIdle(); });
    } else {
        let scrollRaf = false;
        window.addEventListener('scroll', () => {
            bumpScrollIdle();
            if (!scrollRaf) {
                scrollRaf = true;
                requestAnimationFrame(() => { scrollRaf = false; check(window.scrollY); });
            }
        }, { passive: true });
    }
}
