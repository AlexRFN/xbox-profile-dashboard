// === segmented.js ===
// Segmented controls (library table/grid, captures All/By Game, timeline
// ranges) behave as ONE control, the way Apple's do — not as a row of separate
// buttons that each press on their own:
//
//   - One thumb, a real element (a liquid lens in glass mode), slides between
//     segments on LiquidMotion.edgeSpring — the same spring + stretch as the
//     nav selection — whenever the active segment changes, however it changes
//     (click, keyboard, page script restoring a saved view).
//   - Pressing the selected segment lifts the thumb (it swells and brightens)
//     and it follows the pointer along the track; releasing over another
//     segment selects it. Pressing any other segment lifts the thumb in place
//     and the click slides it over.
//   - Segments are excluded from press.js; the control responds as a whole.
//
// Markup stays as it was: a group element whose child buttons toggle `.active`.

const Segmented = (() => {
    const GROUPS = '.view-toggle, .view-toggle-captures, .quick-nav-pills';
    const ITEM = ':scope > button';
    const _live = new WeakMap();

    function items(g) { return [...g.querySelectorAll(ITEM)]; }
    function activeOf(g) { return g.querySelector(':scope > button.active'); }
    const reduced = () => !!(window.LiquidMotion && LiquidMotion.reduced());

    function setup(g) {
        if (_live.has(g) || !items(g).length || !window.LiquidMotion) return;
        // The control's resting label colour, read before .seg's colour rule applies.
        const off = items(g).find((b) => !b.classList.contains('active')) || items(g)[0];
        const offRGB = (getComputedStyle(off).color.match(/[\d.]+/g) || [160, 160, 170]).slice(0, 3).map(Number);
        g.classList.add('seg');
        const thumb = document.createElement('span');
        thumb.className = 'seg-thumb';
        thumb.setAttribute('aria-hidden', 'true');
        g.insertBefore(thumb, g.firstChild);
        items(g).forEach((b) => {
            b.setAttribute('data-no-press', '');
            // No per-segment hover glow either (reveal.js skips initialised
            // items): a lit border around one segment splits the track back
            // into separate buttons.
            b.dataset.revealInit = '1';
        });
        adoptEntrance(g);
        if (window.LiquidGlass && LiquidGlass.supported) {
            thumb.setAttribute('data-liquid', 'lens');
            LiquidGlass.attach(thumb, 'lens');
        }
        const st = { g, thumb, drag: null, lastActive: null };
        // Labels light up as the thumb passes over them (--seg-cover = share of
        // the segment the thumb covers), not the instant the class flips — a
        // label turning white before the thumb has even left the old one is
        // what made the control read as separate buttons.
        st.spring =LiquidMotion.edgeSpring((x, w, speed) => {
            thumb.style.translate = x.toFixed(2) + 'px 0';
            thumb.style.width = w.toFixed(2) + 'px';
            for (const b of items(g)) {
                const l = b.offsetLeft, bw = b.offsetWidth || 1;
                const f = Math.max(0, Math.min(x + w, l + bw) - Math.max(x, l)) / bw;
                const k = f > 0.995 ? 1 : f < 0.005 ? 0 : f;
                // Mixed here, not with CSS color-mix(calc(max(...))): Chromium
                // resolved that to color(srgb NaN ...) for fractional values.
                const c = 'rgb(' + offRGB.map((o) => Math.round(o + (255 - o) * k)).join(',') + ')';
                if (b.style.getPropertyValue('--seg-c') !== c) b.style.setProperty('--seg-c', c);
            }
            // The lens reads clearer while it travels, like the nav selection.
            g.style.setProperty('--seg-speed', Math.min(1, speed / 900).toFixed(3));
            const lens = window.LiquidGlass && LiquidGlass.get(thumb);
            if (lens) lens.setStrength(0.75 + 0.5 * Math.min(1, speed / 900));
        });
        _live.set(g, st);
        place(st, false);
        new MutationObserver(() => {
            const a = activeOf(g);
            if (a !== st.lastActive && !st.drag) place(st, true);
        }).observe(g, { subtree: true, attributes: true, attributeFilter: ['class'] });
        new ResizeObserver(() => { if (!st.drag) place(st, false); }).observe(g);
        g.addEventListener('pointerdown', (e) => down(st, e));
        // After a tab switch the GPU renderer has already cached its panels —
        // including this group, with the box and corner radius it had *before*
        // it became a track — so it drew a square slab ~14px above the control.
        // Drop its memoised shape and re-scan now that the geometry is final.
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
        const dropping = items(g).filter((b) => b.classList.contains('anim-drop'));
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
        requestAnimationFrame(() => requestAnimationFrame(() => g.classList.add('animate-in')));
    }

    // Park the thumb on the active segment (vertical box set directly; the
    // horizontal motion rides the spring).
    function place(st, animate) {
        const a = activeOf(st.g);
        st.lastActive = a;
        if (!a) { st.thumb.style.opacity = '0'; return; }
        st.thumb.style.opacity = '';
        const top = a.offsetTop, h = a.offsetHeight;
        const rowChanged = st.top !== undefined && Math.abs(st.top - top) > 2;
        st.top = top;
        st.thumb.style.top = top + 'px';
        st.thumb.style.height = h + 'px';
        st.thumb.style.borderRadius = getComputedStyle(a).borderTopLeftRadius;
        st.spring.to(a.offsetLeft, a.offsetWidth, animate && !rowChanged && !reduced());
    }

    function segAt(st, clientX, clientY) {
        let best = null, bd = Infinity;
        for (const b of items(st.g)) {
            const r = b.getBoundingClientRect();
            if (clientY < r.top - 12 || clientY > r.bottom + 12) continue;
            const d = clientX < r.left ? r.left - clientX : clientX > r.right ? clientX - r.right : 0;
            if (d < bd) { bd = d; best = b; }
        }
        return best;
    }

    function lift(st, on) {
        st.g.classList.toggle('seg-lifted', on);
    }

    function down(st, e) {
        if (e.button !== 0 || e.isPrimary === false) return;
        const seg = e.target.closest(ITEM.replace(':scope > ', ''));
        if (!seg || seg.parentElement !== st.g) return;
        lift(st, true);
        const a = activeOf(st.g);
        if (seg === a && !reduced()) {
            // Grab the thumb: it follows the pointer along the track.
            const gr = st.g.getBoundingClientRect();
            st.drag = { id: e.pointerId, grab: e.clientX - (gr.left + a.offsetLeft + a.offsetWidth / 2), moved: false, over: a };
        }
        const move = (ev) => {
            if (!st.drag || ev.pointerId !== st.drag.id) return;
            const gr = st.g.getBoundingClientRect();
            const all = items(st.g);
            const first = all[0], last = all[all.length - 1];
            const lo = first.offsetLeft + first.offsetWidth / 2, hi = last.offsetLeft + last.offsetWidth / 2;
            let c = ev.clientX - gr.left - st.drag.grab;
            // Past the ends it rubber-bands instead of stopping dead.
            if (c < lo) c = lo - 10 * Math.tanh((lo - c) / 30);
            if (c > hi) c = hi + 10 * Math.tanh((c - hi) / 30);
            if (Math.abs(ev.clientX - e.clientX) > 3) st.drag.moved = true;
            const over = segAt(st, ev.clientX, ev.clientY) || st.drag.over;
            if (over !== st.drag.over) {
                if (st.drag.over) st.drag.over.classList.remove('seg-over');
                over.classList.add('seg-over');
                st.drag.over = over;
            }
            // Width eases toward the segment under the pointer.
            st.spring.to(c - over.offsetWidth / 2, over.offsetWidth, true);
        };
        const up = (ev) => {
            if (ev.pointerId !== e.pointerId) return;
            window.removeEventListener('pointermove', move, true);
            window.removeEventListener('pointerup', up, true);
            window.removeEventListener('pointercancel', up, true);
            lift(st, false);
            const d = st.drag;
            st.drag = null;
            if (d) {
                if (d.over) d.over.classList.remove('seg-over');
                const target = ev.type === 'pointerup' ? segAt(st, ev.clientX, ev.clientY) : null;
                // Released over another segment: select it. (The browser sends
                // the click to the common ancestor, so nothing fires on its own.)
                if (d.moved && target && target !== activeOf(st.g)) target.click();
                else place(st, true);
            }
        };
        window.addEventListener('pointermove', move, true);
        window.addEventListener('pointerup', up, true);
        window.addEventListener('pointercancel', up, true);
    }

    function scan(root) {
        (root || document).querySelectorAll(GROUPS).forEach(setup);
    }

    function init() {
        scan(document);
        document.addEventListener('htmx:afterSettle', (e) => { if (e.target) scan(e.target); });
    }

    return { init, scan };
})();
window.Segmented = Segmented;
