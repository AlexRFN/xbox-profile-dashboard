// === unfold.js ===
// What opens, shuts or gets more or less in it goes to its new height a little past it, and settles:
// on a spring (motion.js). Turned round half way, it goes back from where it is.
//
//   slide    something whose contents have just changed, from the height it had: the search panel's
//            results, a menu's list as you type, a game's captures, a Timeline card's list.
//
// A Web Animation, though it is layout: it is applied before the frame's scripts run, so the glass
// (glass-webgpu.js) reads the height this very frame will have.
// Tests run the real motion (tests/test_unfold.py).
// globals: Unfold (slide, damping)

const Unfold = (() => {
    const PAST = 12;        // px it goes past its height at most, however far it went
    const SHARE = 0.11;     // and as a share of the way, for a short one
    const CALM = 11;        // rad/s, for what comes by itself: half a second, and not past its height
    const live = new WeakMap();

    // The damping that goes past the end by this share of the way.
    function dampingFor(share) {
        const l = Math.log(share);
        return -l / Math.sqrt(Math.PI * Math.PI + l * l);
    }
    const damping = (way) => dampingFor(Math.min(SHARE, PAST / way));
    // Its own height, whatever it is drawn at. A card is pressed as it opens, a hundredth smaller: measured as it was drawn,
    // it stopped up to 6px early, and had its full height with a jump at the end.
    const tallOf = (el) => parseFloat(getComputedStyle(el).height) || el.getBoundingClientRect().height;

    // Past its height and back to it, and there it stays. The spring went on to 1px short of it, and the foot of a small card
    // stood there for a moment and then slipped down.
    function once(motion) {
        const { x, to, xs } = motion, over = xs.findIndex((h) => (h - to) * (to - x) > 0);
        const back = over < 0 ? -1 : xs.findIndex((h, i) => i > over && (h - to) * (to - x) <= 0);
        if (back < 0) return motion;
        motion.ms *= back / (xs.length - 1);
        xs.length = back + 1;
        xs[back] = to;
        return motion;
    }
    // From `from` to `to` px. `v`: px/s it has already. `overflow`: the list's on the way.
    function run(list, from, to, v, overflow, { each, whole = true, calm = false } = {}) {
        const way = to - from, z = way > 0 && !calm ? damping(way) : 1;
        const next = Motion.play(list, once(Motion.curve(from, v, to, { w: calm ? CALM : Motion.RISE.w, z }, 0.3)), (h) => ({ height: Math.max(0, h).toFixed(1) + 'px', overflow }));
        // Everything below is pushed along, so all the glass on the page is read anew.
        const page = whole && document.getElementById('main');
        if (page && window.trackGlassMotion) trackGlassMotion(page, true);
        live.set(list, next);
        if (each) { const tick = () => { each(); if (live.get(list) === next) Motion.frame(tick); }; tick(); }
        next.anim.onfinish = () => {
            if (live.get(list) !== next) return;
            live.delete(list);
            if (page && window.trackGlassMotion) trackGlassMotion(page, false);
        };
    }
    // Where it is and how fast, if it is moving; and it stops.
    function halt(list) {
        const was = live.get(list);
        if (!was) return null;
        const at = Motion.now(was);
        was.anim.cancel();
        live.delete(list);
        return at;
    }

    // `change` alters what is in `list`; the list goes from the height it had to the one it has then.
    // `each` runs every frame, for what follows its size. `whole`: it pushes the page along. `calm`: nobody asked for it
    // just now, and half a page that sprang back after it looked jerky.
    function slide(list, change, opts = {}) {
        const seen = tallOf(list), was = halt(list);
        change();
        const to = opts.to ?? tallOf(list), from = opts.from ?? (was ? was[0] : seen);
        if (LiquidMotion.reduced() || Math.abs(to - from) < 1) {
            if (was && opts.whole !== false && window.trackGlassMotion) trackGlassMotion(document.getElementById('main'), false);    // halt() ended what would have said so
            if (opts.each) opts.each();
            return;
        }
        run(list, from, to, was ? was[1] : 0, opts.overflow || 'hidden', opts);
    }

    return { slide, damping };
})();
