// === motion.js ===
// The one engine for everything that springs. A spring has an exact answer to "where is it, and how fast,
// after t seconds" (`at`). Ten files had each their own loop that crept there in steps of 2 to 8ms.
//
//   at, step      where a spring is after a while; a state taken there, once a frame, however long that was
//   curve, play   all of a motion at once, handed to the compositor: it runs on while the page is busy
//   now           where such a motion is this moment, and how fast: turned round half way, it goes on from there
//   ease          a spring as a stylesheet's linear(): tokens.css has its curves from here (tests/test_motion.py)
//   OUT           the one for what fades, for a fade by script: --ease-out
//   sharp, focus  what stands on glass, and words that change: they come into focus and go out of it, never plainly
//                 faded. As in iOS 27's bars: how much is seen and how sharp it is are one thing, all the way to the end
//   beat          the time since the last frame, for what is moved by script
//   frame         the next frame for that, in the page's one loop, after the scroll and before the glass is
//                 drawn (_shell_main_close.html). In frames of their own, some came after it and the glass trailed.
//                 Also for what is worked out once a frame, however often it is asked for
//
// What to use: `play` for what goes from here to there, `step` for what follows the pointer, carries a lens
// (its map has to fit in the very frame, liquid.js) or moves other things along. Colours and shadows don't
// spring: --ease-effect. What fades doesn't bounce either: --ease-out.
// Tests run it for real (tests/test_motion.py).
// globals: Motion

const Motion = (() => {
    const STEP = 1 / 60, MOST = 90;         // s between a curve's points; so many at most
    const LATE = 0.05;                      // s: a frame that was held longer counts as this long

    // A spring is { w: rad/s, z: damping }. By Apple's two numbers (s, and 0 to 0.4 of bounce), or by its stiffness.
    const spring = (time, bounce) => ({ w: 2 * Math.PI / time, z: 1 - bounce });
    const stiff = (k, z) => ({ w: Math.sqrt(k), z });
    // What rises under the pointer, and what a press lets go of: 0.34s and a bounce of 0.35, as an iPhone lets go of
    // what was pressed. Over 0.4 Apple finds a bounce too much; it was 0.5.
    const RISE = stiff(341, 0.65);
    // What flies out of its place and back, a game (dive.js) or a capture (zoom.js): one spring for its size and one each for
    // sideways and up and down, a little apart, so it swings along a curve. (Apple's own, if nothing else is said: 0.5
    // and 0.175.) In 0.38s every late frame was a leap; on a bounce of 0.2 it felt dead.
    const OPEN = { size: spring(0.5, 0.28), x: spring(0.46, 0.28), y: spring(0.53, 0.3) };
    const CLOSE = { size: spring(0.46, 0.26), x: spring(0.43, 0.32), y: spring(0.49, 0.34) };
    // Such a flight always takes as long, so what comes from further away (d px) arrives faster, and gives more: 0.75 from
    // right there, 1 from 190px, 1.3 from 800. Never much more than that, or it is rubber.
    const force = (d) => 0.75 + 0.9 * d / (d + 500);

    // From x at speed v towards `to`, t seconds on. Into X and V: this runs a dozen times a frame, and makes nothing.
    // Damped fully (z = 1) or more, it gets there without going past.
    let X = 0, V = 0;
    function solve(x, v, to, { w, z }, t) {
        const y = x - to;
        if (z < 1) {
            const d = w * Math.sqrt(1 - z * z), a = Math.exp(-z * w * t), c = Math.cos(d * t), s = Math.sin(d * t), b = (v + z * w * y) / d;
            X = to + a * (y * c + b * s);
            V = a * ((b * d - z * w * y) * c - (y * d + z * w * b) * s);
        } else {
            const a = Math.exp(-w * t), b = v + w * y;
            X = to + a * (y + b * t);
            V = a * (b - w * (y + b * t));
        }
    }
    function at(x, v, to, p, t) { solve(x, v, to, p, t); return [X, V]; }
    // The same for s[x] and s[v], in place.
    function step(s, x, v, to, p, dt) {
        if (!(dt > 0)) return;
        solve(s[x], s[v], to, p, dt);
        s[x] = X;
        s[v] = V;
    }

    // Where it will be at every 60th of a second until it is `near` enough to be there. What nobody can see any
    // more is left out: as long as something moves, its glass is measured and drawn in every frame.
    function curve(x, v, to, p, near = 0.01) {
        const xs = [x];
        for (let i = 1, there = Math.abs(x - to) <= near && Math.abs(v) <= near * 15; !there && i < MOST; i++) {
            solve(x, v, to, p, i * STEP);
            xs.push(X);
            there = Math.abs(X - to) <= near && Math.abs(V) <= near * 15;
        }
        xs[xs.length - 1] = to;
        return { x, v, to, p, xs, ms: Math.max(1, (xs.length - 1) * STEP * 1000) };
    }
    // `pose` says how `el` looks at x. The motion is the curve, with its `anim`.
    function play(el, motion, pose, opts) {
        motion.wait = (opts && opts.delay) || 0;
        motion.anim = el.animate(motion.xs.map(pose), { duration: motion.ms, ...opts });
        return motion;
    }
    function now(m) {
        const t = (m.anim.currentTime || 0) - m.wait;
        return t <= 0 ? [m.x, m.v] : t >= m.ms ? [m.to, 0] : at(m.x, m.v, m.to, m.p, t / 1000);
    }

    // From 0 to 1, as linear() of so many points. `turns`: how long, in w * t.
    function ease(z, turns, points) {
        const all = Array.from({ length: points }, (_, i) => +at(0, 0, 1, { w: 1, z }, turns * i / (points - 1))[0].toFixed(4));
        all[points - 1] = 1;
        return `linear(${all.join(', ')})`;
    }
    const OUT = ease(1, 7.6, 33);

    // Into focus, and out of it. (Its own menus Apple sharpens in a tenth of a second: that looked switched on.) Cut off
    // at some blur, words snapped; all widths of it are drawn once at the start (rehearse.js `tiles`).
    const FOCUS = spring(0.37, 0), LEAVE = spring(0.24, 0), SOFT = 8;       // px at the most
    // `scale`: how large it is drawn. Its blur would shrink with it, and small words were sharp again.
    const sharp = (p, scale = 1) => ({ opacity: Math.min(1, Math.max(0, p)).toFixed(3), filter: p > 0.985 ? 'none' : `blur(${(SOFT * (1 - Math.max(0, p)) / Math.max(scale, 0.25)).toFixed(2)}px)` });
    // All of it at once. Asked again on the way, it goes on from there. `pose`: what else it does.
    const focused = new WeakMap();
    function focus(el, on, { delay = 0, pose = () => null } = {}) {
        const was = focused.get(el), [p, v] = was ? now(was) : [on ? 0 : 1, 0];
        if (was) was.anim.cancel();
        const m = play(el, curve(p, v, on ? 1 : 0, on ? FOCUS : LEAVE, 0.008), (x) => ({ ...sharp(x), ...pose(x) }), { delay, fill: on ? 'backwards' : 'both' });
        focused.set(el, m);
        const over = () => { if (focused.get(el) === m) focused.delete(el); };
        m.anim.oncancel = over;
        if (on) m.anim.onfinish = over;
        return m.anim;
    }

    // Seconds since the last frame of `s`. `even`: a late frame is not made up for in one leap, it goes on from where
    // it was seen, a little later. A screen or a computer that is slow all the time still gets all of its time.
    // (The rehearsal goes in large steps on purpose: they are taken whole.)
    let whole = false;
    function beat(s, t, even) {
        const real = Math.max(0, Math.min(s.last ? (t - s.last) / 1000 : STEP, LATE));
        s.last = t;
        if (!even || whole) return real;
        s.beat = (s.beat || STEP) + (real - (s.beat || STEP)) * 0.2;
        return Math.min(real, s.beat);
    }

    // ---- one clock --------------------------------------------------------------
    let due = new Map(), running = null, ids = 0, raf = 0;
    function frame(f) {
        due.set(++ids, f);
        if (window.wakeFrames) window.wakeFrames();
        else if (!raf) raf = requestAnimationFrame((t) => { raf = 0; tick(t); });    // no page around it
        return ids;
    }
    function unframe(id) { due.delete(id); if (running) running.delete(id); }     // also from another one's frame
    function tick(t) {
        if (!due.size) return;
        running = due;
        due = new Map();        // what they ask for now is the next frame's
        for (const f of running.values()) { try { f(t); } catch (e) { console.error(e); } }
        running = null;
    }

    return { RISE, OPEN, CLOSE, OUT, FOCUS, LEAVE, sharp, focus, force, spring, stiff, at, step, curve, play, now, ease, beat, inSteps: (on) => { whole = on; }, frame, unframe, tick, busy: () => due.size > 0 };
})();
if (typeof window !== 'undefined') window.Motion = Motion;      // for the page's loop
