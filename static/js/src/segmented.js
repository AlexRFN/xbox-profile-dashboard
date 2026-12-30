// === segmented.js ===
// Every "pick one of N in a row" control is the same control:
//
//   main nav · library table/grid · captures All/By Game · timeline ranges ·
//   Gaming Activity rolling/year · a game's status
//
// The thumb, its glass, its motion and the gesture are drop.js. Two kinds of owner:
//   - Managed groups (content toggles): this file builds the thumb, places it
//     and watches the segments' `.active` class.
//   - The main nav (bind() from nav.js): nav.js keeps ownership of placement
//     (first-paint script, cross-tab slide, narrow-screen centring).
// Keys: arrow keys / Home / End move between segments.

const Segmented = (() => {
    const GROUPS = '.view-toggle, .view-toggle-captures, .quick-nav-pills, .hm-seg';
    const _live = new WeakMap();      // group → its drop
    const _byKey = new Map();         // data-seg-key → {g, drop, touchedAt} (hand-over across re-renders)
    onPageGone((gone) => { for (const [k, o] of _byKey) if (gone(o.g)) _byKey.delete(k); });
    const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

    function bind(g, o) {
        if (_live.has(g)) return _live.get(g);
        const drop = Drop.bind(g, o);
        _live.set(g, drop);
        g.addEventListener('keydown', (e) => key(o, e));
        return drop;
    }

    function key(o, e) {
        const k = e.key;
        if (k !== 'ArrowLeft' && k !== 'ArrowRight' && k !== 'Home' && k !== 'End') return;
        const all = o.items();
        const cur = all.indexOf(document.activeElement);
        if (cur === -1) return;
        let i = k === 'Home' ? 0 : k === 'End' ? all.length - 1 : cur + (k === 'ArrowRight' ? 1 : -1);
        i = clamp(i, 0, all.length - 1);
        if (i === cur) return;
        e.preventDefault();
        all[i].focus();
        // Toggles follow focus; the nav only moves focus (Enter navigates).
        if (!o.nav) o.select(all[i]);
    }

    // ------------------------------------------------------------------ managed groups
    function itemsOf(g) { return [...g.querySelectorAll(':scope > button')]; }
    function activeOf(g) { return g.querySelector(':scope > button.active'); }

    function setup(g) {
        if (_live.has(g) || !itemsOf(g).length) return;
        // The control's resting label colour, read before .seg's rules apply:
        // the selected segment's own label takes it (the green comes from the glow).
        const off = itemsOf(g).find((b) => !b.classList.contains('active')) || itemsOf(g)[0];
        g.style.setProperty('--seg-off', getComputedStyle(off).color);
        g.classList.add('seg');
        const thumb = document.createElement('span');
        thumb.className = 'seg-thumb';
        thumb.setAttribute('aria-hidden', 'true');
        g.insertBefore(thumb, g.firstChild);
        adoptEntrance(g);
        let lastActive = null, row = -1;
        const drop = bind(g, {
            thumb,
            items: () => itemsOf(g),
            active: () => activeOf(g),
            write(x, w) {
                thumb.style.translate = x.toFixed(2) + 'px 0';
                thumb.style.width = w.toFixed(2) + 'px';
            },
            select(b) {
                // Server-rendered toggles (heatmap) re-render on the response;
                // move the selection now so the drop slides on the tap, not
                // on the network.
                if (g.hasAttribute('data-seg-instant')) pick(b);
                b.click();
            },
        });
        const pick = (b) => { for (const s of itemsOf(g)) s.classList.toggle('active', s === b); };
        if (g.hasAttribute('data-seg-instant')) {
            g.addEventListener('click', (e) => {
                const b = e.target.closest('button');
                if (b && b.parentElement === g && !b.classList.contains('active')) pick(b);
            });
        }
        // Put the thumb on the active segment.
        const place = (animate) => {
            const a = lastActive = activeOf(g);
            thumb.style.opacity = a ? '' : '0';
            if (!a) return;
            // Another row of a control that wrapped: straight there.
            const sameRow = a.offsetTop === row;
            if (!sameRow) { row = a.offsetTop; drop.forget(); }
            drop.to(a.offsetLeft, a.offsetWidth, animate && sameRow);
        };
        const state = () => itemsOf(g).forEach((b) => b.setAttribute('aria-pressed', b === activeOf(g) ? 'true' : 'false'));
        place(false);
        state();
        // A re-render (htmx swap) of a keyed control continues its predecessor's flight and
        // lift instead of popping to the new spot, if someone has just used it (or its
        // neighbours: the heatmap's year arrows re-render it too).
        const key = g.dataset.segKey, me = { g, drop, touchedAt: -Infinity };
        if (key) {
            const touch = () => { me.touchedAt = performance.now(); };
            for (const type of ['pointerdown', 'keydown']) (g.parentElement || g).addEventListener(type, touch, true);
            const prev = _byKey.get(key);
            if (prev && !prev.g.isConnected && performance.now() - prev.touchedAt < 2500) drop.resume(prev.drop.state());
            _byKey.set(key, me);
        }
        new MutationObserver(() => {
            state();
            if (activeOf(g) !== lastActive) place(true);
        }).observe(g, { subtree: true, attributes: true, attributeFilter: ['class'] });
        new ResizeObserver(() => place(false)).observe(g);
        // After a tab switch the GPU renderer may already have cached this
        // group with the box and corner radius it had *before* it became a
        // track. Drop its memoised shape and re-scan now that the geometry is final.
        if (window.invalidateGlassStatics) window.invalidateGlassStatics(g);
        if (window.updateGlassPanels) window.updateGlassPanels();
    }

    // Segments that each drop in on their own (timeline pills carry anim-drop)
    // leave the thumb sitting alone in place while its label is still falling
    // in from above — measured: at 150ms the active pill was 30px up at
    // opacity 0, the thumb already parked and opaque. The control enters as
    // one piece instead: the segments lose their entrance and the group takes
    // it (thumb included). If the segments have already arrived (a late scan
    // after navigation), there's nothing to hand over and nothing re-animates.
    function adoptEntrance(g) {
        const dropping = itemsOf(g).filter((b) => b.classList.contains('anim-drop'));
        if (!dropping.length) return;
        // Pending = not revealed yet, *or* revealed but still on its way in
        // (the page entrance often adds animate-in before this runs).
        const pending = dropping.some((b) => !b.classList.contains('animate-in') ||
            parseFloat(getComputedStyle(b).opacity) < 0.98);
        dropping.forEach((b) => b.classList.remove('anim-drop', 'animate-in'));
        if (!pending || g.classList.contains('anim-drop')) return;
        // Jump to the hidden start state (anim-drop carries a transition, so
        // adding it to a visible element would *fade toward* hidden and the
        // reveal two frames later would just reverse that — no drop at all),
        // then release the transition and play the entrance.
        g.style.transition = 'none';
        g.classList.add('anim-drop');
        void g.offsetWidth;
        g.style.transition = '';
        // The track is a GPU glass panel; this entrance is ours, not the page
        // entrance the renderer already knows about, so flag the motion or its
        // glass stays where the group was when it was first measured.
        if (window.trackGlassMotion) window.trackGlassMotion(g, true);
        let ended = false;
        const end = () => {
            if (ended) return;
            ended = true;
            if (window.trackGlassMotion) window.trackGlassMotion(g, false);
        };
        g.addEventListener('transitionend', (e) => { if (e.target === g && e.propertyName === 'transform') end(); });
        setTimeout(end, 1200);   // safety: transitionend can be skipped (tab hidden, interrupted)
        // A page that is not shown yet brings it in with all else (animations.js): on its own it stood there before the wave came.
        if (document.getElementById('main')?.style.opacity === '0') return;
        requestAnimationFrame(() => requestAnimationFrame(() => g.classList.add('animate-in')));
    }

    function scan(root) {
        if (!root || !root.querySelectorAll) return;
        if (root.matches && root.matches(GROUPS)) setup(root);
        root.querySelectorAll(GROUPS).forEach(setup);
    }

    function init() {
        scan(document);
        // afterSwap: set up before the swapped content's first paint (the
        // settle delay would show the plain button row for a frame or two);
        // afterSettle stays as a backstop for anything laid out later.
        // Not for a whole page: nav.js sets that up in the frame after the swap (_measureMain).
        const onSwap = (e) => { if (e.target && e.detail?.target?.id !== 'main') scan(e.target); };
        document.addEventListener('htmx:afterSwap', onSwap);
        document.addEventListener('htmx:afterSettle', onSwap);
    }

    // A stand-in control's drop, to be picked up without a pointer (rehearse.js).
    function dropOf(g) {
        setup(g);
        return _live.get(g);
    }

    return { init, scan, bind, dropOf };
})();
window.Segmented = Segmented;
