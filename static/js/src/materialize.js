// === materialize.js ===
// Glass that forms out of nothing and dissolves again, as on iOS 27: pop-up messages, the captures
// selection bar, back to top.
//
//   Forms     - the page starts to bend and frost where the glass will be, a little too large, and
//               settles to its size. What is on it comes later, blurred, and sharpens last.
//   Dissolves - what is on it goes first. The empty glass swells a little and lets the page go.
//
// Nothing is faded: a see-through copy of glass over the page is a double image. The glass itself
// lets go: bend, frost, colour, light and shadow all go to nothing together (liquid.js form).
// Sizes and spring are from 120Hz recordings of iOS 27.0's navigation bar.
// globals: Materialize (show, hide, along, stop, nudge)

const Materialize = (() => {
    const SPRING = Motion.spring(0.4, 0.23);
    const LARGER = 0.2, WIDER = 17.8;       // starts this much larger, but never more than this many px wider
    const FORMED = 0.92, INK_IN = 0.35;     // the glass is there; its contents begin to come into focus (Motion.sharp)
    const INK_OUT = 0.6;                    // so much of them is left when the glass begins to go
    const FADE = 0.15;                      // s, with reduced motion: a plain fade
    const WAIT = 250;                       // ms for the glass's map to be ready

    const clamp = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
    const _live = new WeakMap();
    const glassy = () => !!(window.LiquidGlass && LiquidGlass.supported);

    function begin(el, p) {
        const lens = LiquidGlass.get(el) || LiquidGlass.attach(el, el.getAttribute('data-liquid'));
        const from = Math.min(LARGER, WIDER / Math.max(el.offsetWidth, 1));
        const st = {
            el, lens, from, plain: LiquidMotion.reduced(),
            p, v: 0, f: p, vf: 0, to: p, leaving: false, y: 0, vy: 0, raf: 0, last: 0, since: 0, done: null,
        };
        _live.set(el, st);
        measure(st);
        return st;
    }
    // Where it is at rest: the map is kept on the glass's edges from there (liquid.js follow).
    function measure(st) {
        st.el.style.transform = '';
        if (!st.lens) return;
        st.lens.follow(false);
        st.lens.follow(true);
    }

    // How much of the glass is there, and of what is on it. A turn half way runs the same way back.
    function channels(st) {
        const p = st.p;
        if (st.plain) return [p, p];
        return [st.leaving ? p : clamp(p / FORMED), st.f];
    }

    function tick(st, now) {
        st.raf = 0;
        if (!st.el.isConnected) { end(st); return; }
        if (!st.since) st.since = now;
        // Its first map is made in a worker: until then it would be the plain stand-in material.
        if (st.lens && !st.lens.live && now - st.since < WAIT) { go(st); return; }
        const dt = Motion.beat(st, now, true);
        if (dt > 0) {
            if (st.plain) { st.p += Math.sign(st.to - st.p) * dt / FADE; st.f = st.to; }
            else {
                if (st.to ? st.p >= INK_IN || st.f : st.f) Motion.step(st, 'f', 'vf', st.to, st.to ? Motion.FOCUS : Motion.LEAVE, dt);
                if (Math.abs(st.to - st.f) < 0.008) { st.f = st.to; st.vf = 0; }
                if (st.p !== st.to && (st.to || st.f < INK_OUT)) Motion.step(st, 'p', 'v', st.to, SPRING, dt);
            }
            // No visible bounce: it is there, or gone, the moment it gets there.
            if (st.to ? st.p >= 1 : st.p <= 0) { st.p = st.to; st.v = 0; }
            Motion.step(st, 'y', 'vy', 0, SPRING, dt);
            if (Math.abs(st.y) < 0.1 && Math.abs(st.vy) < 4) st.y = st.vy = 0;
        }
        if (st.p === st.to && st.f === st.to && !st.y) { end(st); return; }
        draw(st);
        go(st);
    }
    function go(st) { if (!st.raf) st.raf = LiquidMotion.frame(st.el, (t) => tick(st, t)); }

    function draw(st) {
        const { el, lens } = st, [glass, ink] = channels(st), look = Motion.sharp(ink);
        const s = st.plain ? 1 : 1 + st.from * (1 - glass);
        el.classList.toggle('forming', st.p < 1 || st.f < 1 || !st.to);
        el.style.setProperty('--formed', glass.toFixed(3));
        el.style.setProperty('--ink', look.opacity);
        el.style.setProperty('--soft', st.plain ? 'none' : look.filter);
        el.style.transform = `translateY(${st.y.toFixed(2)}px) scale(${s.toFixed(4)})`;
        if (st.along) st.along(glass, s);
        if (!lens) return;
        lens.form(glass);
        if (!lens._still) { measure(st); el.style.transform = `translateY(${st.y.toFixed(2)}px) scale(${s.toFixed(4)})`; }     // a press let go of it
        lens.follow(true);
    }
    function end(st) {
        const { el, lens, done } = st;
        if (st.raf) LiquidMotion.unframe(st.raf);
        _live.delete(el);
        el.classList.remove('forming');
        for (const k of ['--formed', '--ink', '--soft', 'transform']) el.style.removeProperty(k);
        if (lens) { lens.follow(false); lens.form(1); }
        if (st.along) st.along(st.p, 1);
        if (done) done();
    }

    return {
        // `cls` is the class that means "shown"; the page's own styles hang on it.
        show(el, cls) {
            if (!glassy()) { el.offsetHeight; el.classList.add(cls); return; }
            const st = _live.get(el) || begin(el, el.classList.contains(cls) ? 1 : 0);
            el.classList.add(cls);
            if (st.p === 0) st.leaving = false;
            st.to = 1;
            st.done = null;
            draw(st);
            go(st);
        },
        // `done` once it has gone.
        hide(el, cls, done) {
            if (!glassy()) { el.classList.remove(cls); if (done) setTimeout(done, 350); return; }
            const st = _live.get(el) || begin(el, el.classList.contains(cls) ? 1 : 0);
            el.classList.remove(cls);
            if (st.p === 1) st.leaving = true;
            st.to = 0;
            st.done = done || null;
            draw(st);
            go(st);
        },
        // Right after show or hide: `f` hears every frame how much glass there is, and how large (1 = its size).
        along(el, f) {
            const st = _live.get(el);
            if (st) { st.along = f; draw(st); }
        },
        // Hidden at once.
        stop(el, cls) {
            const st = _live.get(el);
            el.classList.remove(cls);
            if (st) { st.done = null; end(st); }
        },
        // It has been moved by -dy px in the page: let it glide there.
        nudge(el, dy) {
            if (!dy || !glassy() || LiquidMotion.reduced()) return;
            const st = _live.get(el) || begin(el, 1);
            st.y += dy;
            measure(st);
            draw(st);
            go(st);
        },
    };
})();
window.Materialize = Materialize;
