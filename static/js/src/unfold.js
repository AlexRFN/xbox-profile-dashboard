// === unfold.js ===
// What opens, shuts or gets more or less in it goes to its new height a little past it, and settles:
// on the spring everything rises on (hover.js). Turned round half way, it goes back from where it is.
//
//   toggle   a Timeline group. The stylesheet has the two ends (`.open`: height auto, or 0). It used
//            to transition max-height to 2000px: a group of three was open in two frames, and waited
//            before it shut.
//   slide    something whose contents have just changed, from the height it had: the search panel's
//            results, a menu's list as you type, a game's captures.
//
// A Web Animation, though it is layout: it is applied before the frame's scripts run, so the glass
// (glass-webgpu.js) reads the height this very frame will have.
// Tests run the real motion (tests/test_unfold.py).
// globals: Unfold (toggle, set, slide)

const Unfold = (() => {
    const PAST = 12;        // px it goes past its height at most, however far it went
    const SHARE = 0.11;     // and as a share of the way, for a short one
    const live = new WeakMap();

    // The damping that goes past the end by this share of the way.
    function dampingFor(share) {
        const l = Math.log(share);
        return -l / Math.sqrt(Math.PI * Math.PI + l * l);
    }
    // From `from` to `to` px. `v`: px/s it has already. `look`: more for a keyframe, by height.
    function run(list, from, to, v, look, { also = [], each, whole = true } = {}) {
        const way = to - from, z = way > 0 ? dampingFor(Math.min(SHARE, PAST / way)) : 1;
        const { xs, vs } = Hover.curve(from, v, to, z, 0.3), o = { duration: Math.max(1, (xs.length - 1) * 1000 / 60) };
        const all = [list.animate(xs.map((h) => ({ height: Math.max(0, h).toFixed(1) + 'px', ...look(h) })), o),
            ...also.map(([el, frame]) => el.animate(xs.map(frame), o))];
        // Everything below is pushed along, so all the glass on the page is read anew.
        const page = whole && document.getElementById('main');
        if (page && window.trackGlassMotion) trackGlassMotion(page, true);
        const next = { to, xs, vs, anim: all[0], stop() { all.forEach((a) => a.cancel()); } };
        live.set(list, next);
        if (each) { const tick = () => { each(); if (live.get(list) === next) requestAnimationFrame(tick); }; tick(); }
        all[0].onfinish = () => {
            if (live.get(list) !== next) return;
            live.delete(list);
            if (page && window.trackGlassMotion) trackGlassMotion(page, false);
        };
    }
    // Where it is and how fast, if it is moving; and it stops.
    function halt(list) {
        const was = live.get(list);
        if (!was) return null;
        const at = Hover.now(was);
        was.stop();
        live.delete(list);
        return at;
    }

    // `group` holds .open, `list` is what unfolds, `mark` the arrow that turns with it.
    function set(group, open, list, mark) {
        const full = list.scrollHeight, [h, v] = halt(list) || [open ? 0 : full, 0];
        group.classList.toggle('open', open);
        if (LiquidMotion.reduced() || !full) return;
        run(list, h, open ? full : 0, v, (y) => ({ opacity: Math.min(1, Math.max(0, y / full * 1.6)).toFixed(3), visibility: 'visible' }),
            { also: mark ? [[mark, (y) => ({ rotate: (y / full * 180).toFixed(1) + 'deg' })]] : [] });
    }

    // The button in a Timeline group's head.
    function toggle(btn) {
        const group = btn.closest('.timeline-batch'), open = !group.classList.contains('open');
        btn.setAttribute('aria-expanded', String(open));
        set(group, open, group.querySelector('.timeline-batch-list'), btn.firstElementChild);
    }

    // `change` alters what is in `list`; the list goes from the height it had to the one it has then.
    // `each` runs every frame, for what follows its size. `whole`: it pushes the page along.
    function slide(list, change, opts = {}) {
        const seen = list.getBoundingClientRect().height, was = halt(list);
        change();
        const to = opts.to ?? list.getBoundingClientRect().height, from = opts.from ?? (was ? was[0] : seen);
        if (LiquidMotion.reduced() || Math.abs(to - from) < 1) { if (opts.each) opts.each(); return; }
        run(list, from, to, was ? was[1] : 0, () => ({ overflow: opts.overflow || 'hidden' }), opts);
    }

    return { toggle, set, slide };
})();
