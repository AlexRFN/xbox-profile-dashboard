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
        g.classList.add('seg');
        const thumb = document.createElement('span');
        thumb.className = 'seg-thumb';
        thumb.setAttribute('aria-hidden', 'true');
        g.insertBefore(thumb, g.firstChild);
        items(g).forEach((b) => b.setAttribute('data-no-press', ''));
        if (window.LiquidGlass && LiquidGlass.supported) {
            thumb.setAttribute('data-liquid', 'lens');
            LiquidGlass.attach(thumb, 'lens');
        }
        const st = { g, thumb, drag: null, lastActive: null };
        st.spring = LiquidMotion.edgeSpring((x, w, speed) => {
            thumb.style.translate = x.toFixed(2) + 'px 0';
            thumb.style.width = w.toFixed(2) + 'px';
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
