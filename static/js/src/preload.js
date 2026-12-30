// === preload.js ===
// Nav-link hover prefetch: warm the SPA response into an in-memory cache, then
// short-circuit the real XHR when the user clicks. On cache hit, we replace
// #main innerHTML directly, call htmx.process to wire hx-* on new nodes, and
// dispatch a synthetic htmx:afterSwap so nav.js's re-init pipeline (exit-state
// cleanup, entrance, glass prewarm, reveal, blurhash, etc.) runs unchanged.
//
// All nav links use plain URLs (no query params), so preloaded responses match
// what the XHR would fetch. Client-side filter/view restoration runs in
// nav.js's idle cascade AFTER the swap, independent of cache vs network source.

(function () {
    'use strict';
    if (!window.htmx) return;

    // Own the whole history pipeline ourselves. htmx's default pipeline
    // (cache in localStorage, restore via Wt/Gt) doesn't mesh with our
    // beforeRequest short-circuit — the cache never fills from short-circuit
    // navs, and on Back htmx falls into Gt which historically mis-targeted
    // the swap. Disabling it forces every pushState/replaceState through us
    // and routes popstate through the handler below.
    try { htmx.config.historyEnabled = false; } catch (_) {}
    // historyEnabled=false does NOT stop htmx 2 snapshotting: every hx-push-url
    // swap still clones #main, reads + JSON-parses the whole localStorage cache
    // (grew to 1.8MB), re-stringifies it and writes it back — ~40-60ms inside
    // the swap task, a frozen frame on every tab switch, for a cache nothing
    // reads (popstate is ours). Any [hx-history="false"] element in the
    // document skips the clone and the write; size 0 is belt and braces.
    try { htmx.config.historyCacheSize = 0; } catch (_) {}
    document.documentElement.setAttribute('hx-history', 'false');
    try { localStorage.removeItem('htmx-history-cache'); } catch (_) {}
    // htmx installs window.onpopstate unconditionally at load; clear it so our
    // addEventListener below is the only popstate path.
    try { window.onpopstate = null; } catch (_) {}

    // A new entry in the history. A game's knows the page and the tab it was opened from, also after a reload.
    const entryFor = (url) => (url.startsWith('/game/')
        ? { spa: true, from: location.pathname + location.search, tab: _navActivePath(url) } : { spa: true });
    function nameBackLink() {
        const a = document.querySelector('#main .back-link'), from = history.state && history.state.from;
        if (!a || !from) return;
        const tab = [...document.querySelectorAll('.nav-link')].find((l) => l.getAttribute('href') === from.split('?')[0]);
        a.textContent = '\u2190 ' + (tab ? tab.textContent.trim() : 'Back');
        a.href = from;
    }

    const TTL_MS = 30_000;
    const HOVER_DEBOUNCE_NAV_MS = 40;
    const HOVER_DEBOUNCE_GAME_MS = 150;
    const MAX_CACHE = 24;
    const NAV_SEL = '.nav-link[hx-get], .nav-brand[hx-get], .nav-profile-chip[hx-get], .back-link[hx-get]';
    const GAME_SEL = '[hx-get^="/game/"][hx-target="#main"]';
    const LINK_SEL = NAV_SEL + ', ' + GAME_SEL;

    const cache = new Map(); // url -> { text, ts, pending } — insertion order = LRU
    let hoverTimer = null;
    let hoverTargetUrl = null;

    function trimCache() {
        while (cache.size > MAX_CACHE) {
            const oldest = cache.keys().next().value;
            if (oldest === undefined) break;
            cache.delete(oldest);
        }
    }

    function isFresh(entry) {
        return entry && (Date.now() - entry.ts) <= TTL_MS;
    }

    function prefetch(url) {
        const existing = cache.get(url);
        if (existing && (existing.pending || isFresh(existing))) return;

        const entry = { text: null, ts: Date.now(), pending: null };
        const req = fetch(url, {
            headers: {
                'X-SPA-Nav': 'true',
                'HX-Request': 'true',
                'HX-Target': 'main'
            },
            credentials: 'same-origin'
        })
            .then(r => r.ok ? r.text() : null)
            .catch(() => null)
            .then(text => {
                entry.text = text;
                // Read into elements now, while the pointer is still on its way: 4-8ms less for the
                // frame that swaps the page in. (A game's page: dive.js, from the text.)
                if (text && !url.startsWith('/game/')) { entry.page = document.createElement('template'); entry.page.innerHTML = text; }
                // The cover on its page, which the card is about to grow into (dive.js).
                const cover = text && url.startsWith('/game/') && /<img src="([^"]+)"[^>]*class="hero-image"/.exec(text);
                if (cover) new Image().src = cover[1].replace(/&amp;/g, '&');
                entry.ts = Date.now();
                entry.pending = null;
                if (text == null) cache.delete(url);
                return text;
            });
        entry.pending = req;
        cache.set(url, entry);
        trimCache();
    }

    window.dropPrefetched = () => cache.clear();
    window.prefetchPage = prefetch;
    // The page at `url`: the one fetched ahead, if there is one.
    window.pageText = (url) => {
        const text = takeFresh(url), on = cache.get(url);
        if (text != null) return Promise.resolve(text);
        if (on && on.pending) return on.pending.then(() => takeFresh(url));
        return fetchPartial(url).catch(() => null);
    };

    // Its text, or with `built` its elements if there are any.
    function takeFresh(url, built) {
        const entry = cache.get(url);
        if (!entry || entry.pending || !isFresh(entry) || entry.text == null) return null;
        cache.delete(url); // one-shot — prevent stale reuse after nav
        return built && entry.page ? entry.page.content : entry.text;
    }

    document.body.addEventListener('mouseover', (e) => {
        const link = e.target.closest(LINK_SEL);
        if (!link) return;
        const url = link.getAttribute('hx-get');
        if (!url || url === location.pathname) return;
        if (hoverTargetUrl === url) return;
        hoverTargetUrl = url;
        const delay = link.matches(NAV_SEL) ? HOVER_DEBOUNCE_NAV_MS : HOVER_DEBOUNCE_GAME_MS;
        clearTimeout(hoverTimer);
        // Not for what only passes below the pointer; the press asks for it at the latest (dive.js).
        hoverTimer = setTimeout(() => { if (!pageMoves()) prefetch(url); }, delay);
    }, { passive: true });

    document.body.addEventListener('mouseout', (e) => {
        const link = e.target.closest(LINK_SEL);
        if (!link) return;
        if (hoverTargetUrl === link.getAttribute('hx-get')) hoverTargetUrl = null;
    }, { passive: true });

    // Touch devices: prime on touchstart (press-in before release).
    document.body.addEventListener('touchstart', (e) => {
        const link = e.target.closest(LINK_SEL);
        if (!link) return;
        const url = link.getAttribute('hx-get');
        if (!url || url === location.pathname) return;
        prefetch(url);
    }, { passive: true });

    // Short-circuit htmx XHR when cache has a fresh response. The real request
    // would fire ~250ms after click (post-exit animation); by then the fetch
    // started on hover is usually complete.
    //
    // We dispatch a synthetic htmx:afterSwap instead of calling htmx.swap —
    // htmx.swap's event shape differs from the XHR-driven path enough that
    // nav.js's afterSwap handler doesn't run (entrance, opacity clear, glass
    // prewarm all skipped), which leaves <main> stuck in its exit state.
    document.body.addEventListener('htmx:beforeRequest', (evt) => {
        const cfg = evt.detail && evt.detail.requestConfig;
        if (!cfg || !cfg.elt) return;
        if (cfg.elt.getAttribute('hx-target') !== '#main') return;

        const url = cfg.path;
        const page = takeFresh(url, true);
        if (page == null) return;

        let main = document.getElementById('main');
        if (!main) return;

        evt.preventDefault();

        if (cfg.elt.getAttribute('hx-push-url') === 'true') {
            // Not { htmx: true }: htmx answers Back to its own entries as well, and the page came twice.
            try { history.pushState(entryFor(url), '', url); } catch (_) {}
        }

        try {
            // Synthetic beforeSwap first: IntersectionObserver cleanup walkers
            // (infinite.js sentinels, animations.js offscreen-pause) key on it
            // to drop observations on the outgoing subtree — without it every
            // short-circuit nav leaks the detached nodes the observers pin.
            main.dispatchEvent(new CustomEvent('htmx:beforeSwap', {
                bubbles: true,
                cancelable: false,
                detail: { target: main, elt: main, requestConfig: cfg }
            }));
            main = document.getElementById('main');         // the old page may keep its own (nav.js _keepLeaving)
            if (typeof page === 'string') main.innerHTML = page; else main.replaceChildren(page);
            main.dispatchEvent(new CustomEvent('htmx:afterSwap', {
                bubbles: true,
                cancelable: false,
                detail: { target: main, elt: main, requestConfig: cfg, process: () => htmx.process(main) }
            }));
        } catch (_) {
            // Recover: fire a fresh request without the cache short-circuit.
            htmx.ajax('GET', url, { target: '#main', swap: 'innerHTML' });
        }
    });

    // With htmx.historyEnabled=false, htmx won't push URLs for the non-short-circuit
    // path (cache miss, normal XHR). Mirror that behaviour ourselves by pushing on
    // afterSwap when the initiating element asked for it.
    document.body.addEventListener('htmx:afterSwap', (evt) => {
        const cfg = evt.detail && evt.detail.requestConfig;
        if (!cfg || !cfg.elt || !cfg.elt.getAttribute) return;
        if (cfg.elt.getAttribute('hx-push-url') !== 'true') return;
        const path = cfg.path;
        if (!path) return;
        const current = location.pathname + location.search;
        if (current === path) return;
        try { history.pushState(entryFor(path), '', path); } catch (_) {}
    });
    // After it, so the entry is there.
    document.body.addEventListener('htmx:afterSwap', (evt) => { if (evt.target.id === 'main') nameBackLink(); });

    // Stamp the initial entry so Back from page #2 lands here (otherwise
    // popstate sees state=null and does nothing, and the browser just shows
    // a stale bfcache-ish main).
    try {
        if (!history.state || !history.state.spa) {
            history.replaceState({ spa: true }, '', location.href);
        }
        nameBackLink();
    } catch (_) {}

    // Own popstate: fetch a fresh SPA partial and swap it into #main.
    // Never a full-page reload (which would lose client state); never a
    // DOM diff against potentially-stale cache (which gave us nested navs).
    let popInFlight = 0;   // generation shared by popstate and refreshMain: newest wins

    // `page`: its text or its elements. `kept`: elements that have been on the page before (dive.js).
    function swapMain(main, page, url, { elt = main, kept = null } = {}) {
        const detail = { target: main, elt: main, requestConfig: { path: url, elt, verb: 'get' }, kept };
        try {
            // Same synthetic beforeSwap as the short-circuit path — lets
            // observer-cleanup walkers release the outgoing subtree.
            main.dispatchEvent(new CustomEvent('htmx:beforeSwap', { bubbles: true, cancelable: false, detail }));
            if (typeof page === 'string') main.innerHTML = page; else main.replaceChildren(page);
            if (!kept) detail.process = () => htmx.process(main);       // nav.js, a frame later
            main.dispatchEvent(new CustomEvent('htmx:afterSwap', { bubbles: true, cancelable: false, detail }));
        } catch (_) {
            location.reload();
        }
    }

    // For dive.js. It is a new entry in the history as soon as it takes off: Back a moment later went to the page before.
    window.enterHistory = (url) => history.pushState(entryFor(url), '', url);
    window.showPage = (url, page, opts) => swapMain(document.getElementById('main'), page, url, opts);

    function fetchPartial(url) {
        return fetch(url, {
            headers: {
                'X-SPA-Nav': 'true',
                'HX-Request': 'true',
                'HX-Target': 'main'
            },
            credentials: 'same-origin',
            cache: 'no-store'
        }).then(r => r.ok ? r.text() : null);
    }

    window.addEventListener('popstate', (e) => {
        if (e.state && !e.state.spa && !e.state.htmx) return;
        const main = document.getElementById('main');
        if (!main) return;
        const url = location.pathname + location.search;
        const gen = ++popInFlight;

        if (Dive.turn(url) || Dive.back(url)) return;     // the page this game was opened from, as it was left
        Dive.stop();
        // A page clicked on just before, and not asked for yet: it came after all, over this one.
        clearTimeout(_pendingSpaNavTimer);
        _pendingSpaNavTimer = null;
        _spaNavInFlight = false;
        _spaNavGen++;

        const run = (text) => {
            if (gen !== popInFlight) return; // superseded by a newer pop
            swapMain(main, text, url);
        };

        const cached = takeFresh(url, true);
        if (cached != null) { run(cached); return; }

        fetchPartial(url)
            .then(text => { if (text != null) run(text); else location.reload(); })
            .catch(() => location.reload());
    });

    // Re-render the current page in place after a sync changed its data: the
    // page retracts (the same fade as a game-page nav) while the fresh partial
    // loads, then swaps in and plays its normal entrance — instead of
    // location.reload() blanking the whole window, chrome included. Prefetched
    // pages are dropped: they hold pre-sync data.
    // `own`: only the game on this page changed; the page kept behind it stays (Dive.renew).
    window.refreshMain = function (own) {
        const main = document.getElementById('main');
        if (!main) { location.reload(); return; }
        const url = location.pathname + location.search;
        const gen = ++popInFlight;
        cache.clear();
        Dive.stop();
        if (!own) Dive.forget();      // the page kept behind this one has old numbers
        const exitMs = typeof _cssDur === 'function' ? _cssDur('--dur-micro') : 180;
        main.style.transition = 'opacity var(--dur-micro) var(--ease-out)';
        main.style.opacity = '0';
        const exited = new Promise(r => setTimeout(r, exitMs));
        // A note still being typed is saved first, or the fresh page comes without it.
        Promise.all([Promise.resolve(_trackNotesFlush()).then(() => fetchPartial(url)), exited])
            .then(([text]) => {
                if (gen !== popInFlight) return;   // a back/forward nav took over
                if (text == null) { location.reload(); return; }
                swapMain(main, text, url);
            })
            .catch(() => location.reload());
    };
})();
