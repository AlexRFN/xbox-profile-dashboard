// === pour.js ===
// A button that becomes its menu or calendar, and turns back into the button, as on iOS 27.
// It is one piece of glass all the way:
//
//   Open  - the button pulls together into a drop while its label fades. The drop swells into
//           a round bubble that shoots a little too far, and only when it is nearly full size
//           does it relax into the panel, which rests in the button's place. The contents come
//           in half way, out of focus at first.
//   Close - the panel rounds up, runs back to where the button was, overshoots with a small
//           kick and spreads out into the button; its label comes back.
//
// Springs carry it, so it can turn round at any moment and keeps its speed. Springs, timing and
// shape are fitted to 60fps recordings of iOS 27's UIMenu.
//
// While it moves the panel itself only shows its contents, cut to the bubble; the glass is a
// stand-in behind it (.pour) with the bubble's real box, so its rim and corners stay sharp. It is
// the same glass from the button to the panel (LiquidGlass.plain): only the shape changes. Once
// square it wears the panel's own lens, whose bend grows in: switched on at the end, the page
// behind its edge jumped.
// globals: Pour (open, close, stop)

const Pour = (() => {
    const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
    const mix = (a, b, t) => a + (b - a) * t;
    const smooth = (t) => { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); };
    const reduced = () => !window.LiquidMotion || LiquidMotion.reduced();

    const SIZE_OPEN = { w: 18, z: 0.74 }, SIZE_CLOSE = { w: 18, z: 0.86 };    // rad/s, damping
    const PINCH = { w: 25, z: 0.94 }, SPREAD = { w: 13, z: 0.795 };           // the button's width: to a drop, and back
    // Too far and back: pushed for a moment, so it starts softly and is furthest after 0.11s.
    const AWAY = { w: 18, z: 0.7 }, PUSH = 0.08, PUSHED = 1.638;             // s, and the push that takes it 1px off
    const AWAY_OPEN = [25, 44], AWAY_CLOSE = 18;            // px too far: a 104px panel, a 250px one
    const HOLD = 0.14, RELAX = 0.145;       // s it stays a bubble, s it takes to square up
    const SQUARE = 250;                     // px: short panels start out taller than they end
    const LAND = [0.3, 0.44];               // s: what is left of the swing is taken out
    const BEND = 0.11;                      // s for the lens to bend, or to let go
    const INK = 0.09;                       // s: the contents begin to come into focus (Motion.sharp)
    const READABLE = 0.16;                  // s: from here on a click on an option counts
    const THREAD = 0.13;                    // s it still hangs on the button's place, drawn out
    const LABEL = 0.08;                     // s for the button's label to go
    const CATCH = 10;                       // px it runs past the button's place, coming home
    const HOME = 0.56;                      // s until that has settled
    const LATE = 0.022;                     // s the GPU's glass lags behind the page
    const SWAP = 0.1;                       // s: the button's own glass is back, before HOME

    const _live = new WeakMap(), _of = new WeakMap();       // panel → its motion; button → the one it is in
    const GOING = 48;                       // z-index: under every panel that opens meanwhile

    function begin(panel, btn) {
        const glass = document.createElement('div');
        glass.className = 'pour';
        glass.setAttribute('aria-hidden', 'true');
        const cs = getComputedStyle(panel);
        // Of the glass its panel is: a menu's, or the search sheet's.
        const kind = panel.getAttribute('data-liquid') || 'panel', look = window.LiquidGlass ? LiquidGlass.plain(kind) : null, rim = look && document.createElement('div');
        if (look) {
            rim.className = 'pour-rim';
            rim.setAttribute('aria-hidden', 'true');
            rim.style.backdropFilter = look.rim;
            rim.style.mask = look.mask;
            glass.style.backdropFilter = look.glass;
            glass.append(look.side);
        }
        // Its shadow, painted once at the panel's size and only scaled from there: painted anew for each size it took
        // the graphics chip, on battery, past what a frame has.
        const shade = document.createElement('div');
        shade.className = 'pour-shade';
        shade.setAttribute('aria-hidden', 'true');
        const st = {
            panel, btn, glass, shade, kind, look, rim, height: parseInt(cs.zIndex, 10) || 1, up: true, t: 0, c: 1, vc: 0, label: 1, raf: 0, last: 0, beat: 1 / 60, done: null,
            r: 0, vr: 0, d: 0, vd: 0, push: 0, far: 0, tx: 0, ty: 0, round: 1, f: 0, vf: 0, bend: 0, own: null, radius: parseFloat(cs.borderTopLeftRadius) || 14,
        };
        // On whole screen pixels, or its text hops when it stops being scaled (drop.js PIXELS).
        const d = window.devicePixelRatio || 1, b = panel.getBoundingClientRect();
        // (A hair past the line: Chrome cuts positions down to 1/64px, and just short of it a letter
        // between two pixels falls to the other side.)
        const off = (v) => Math.round(v * d) / d - v + 0.02;
        panel.style.marginLeft = (parseFloat(cs.marginLeft) || 0) + off(b.left) + 'px';
        panel.style.marginTop = (parseFloat(cs.marginTop) || 0) + off(b.top + window.scrollY) + 'px';
        panel.before(shade, glass);
        if (rim) panel.before(rim);
        const lens = window.LiquidGlass && LiquidGlass.get(panel);
        if (lens) { st.lens = lens; lens.hold(true); }
        panel.classList.add('is-pouring');
        // The press that opened it still springs back, on the same `translate` the label rides with: the bubble took
        // its place from there, and jumped by up to 65px half way.
        if (window.Press) Press.cancel(btn);
        btn.classList.add('pours');
        btn._glassFade = 0;
        moving(btn, true);
        // Too soon to read, a click on it is the second of a double click: on the button's place it
        // turns round, elsewhere it does nothing. Never does it reach the page behind.
        st.early = (e) => {
            if (!st.up || st.t > READABLE || !e.isTrusted) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            const b = btn.getBoundingClientRect(), x = e.clientX + st.tx - b.left, y = e.clientY + st.ty - b.top;     // its place, not where the label rides
            if (x >= 0 && x <= b.width && y >= 0 && y <= b.height) btn.click();
        };
        panel.addEventListener('click', st.early, true);
        _live.set(panel, st);
        _of.set(btn, st);
        return st;
    }
    // The glass right under its panel, the label right over it. At one height for all the glass lay over the calendars: it
    // frosted their words all the way, and they snapped as it went.
    function lie(st, z) {
        st.panel.style.zIndex = z;
        st.glass.style.zIndex = z - 1;
        st.shade.style.zIndex = z - 1;
        if (st.rim) st.rim.style.zIndex = z - 1;
        st.btn.style.zIndex = z + 1;
    }
    function moving(btn, on) { if (window.trackGlassMotion) window.trackGlassMotion(btn, on); }
    // btn._glassFade is the button's own glass, drawn by the WebGPU renderer: 0 off, 1 as ever.
    // While it is off the stand-in is the button's glass, and the button only shows its label.

    // A button again, its colours at once (a set chip's green faded in anew).
    function restore(btn) {
        btn._glassFade = 1;
        btn.classList.add('pour-back');
        btn.classList.remove('pours', 'poured');
        for (const k of ['opacity', 'translate', '--ride-x', '--ride-y', '--back']) btn.style.removeProperty(k);
        moving(btn, false);
        getComputedStyle(btn).opacity;      // settled without a transition
        requestAnimationFrame(() => btn.classList.remove('pour-back'));
    }
    // Out of the way: the panel lies where the button was.
    function away(btn) {
        btn._glassFade = 0;
        btn.classList.remove('pours');
        btn.classList.add('poured');
        moving(btn, false);
    }
    function land(st) {
        const { btn, follow } = st;
        end(st);
        if (follow) follow(null);       // it has landed
        // Chrome rounds text to pixels differently without a transform: a line hopped by one.
        st.panel.style.transform = 'translate(0px)';
        away(btn);
    }
    function end(st) {
        if (st.raf) LiquidMotion.unframe(st.raf);
        if (st.own) st.own.destroy();
        st.glass.remove();
        st.shade.remove();
        if (st.look) { st.rim.remove(); st.look.destroy(); }
        st.panel.removeEventListener('click', st.early, true);
        st.panel.classList.remove('is-pouring', 'is-leaving');
        for (const k of ['opacity', 'translate', '--ride-x', '--ride-y', '--back']) st.btn.style.removeProperty(k);
        st.tx = st.ty = 0;
        for (const k of ['transform', 'transformOrigin', 'clipPath', 'opacity', 'filter', 'zIndex']) st.panel.style[k] = '';
        st.btn.style.zIndex = '';
        if (_of.get(st.btn) === st) _of.delete(st.btn);
        if (st.lens) st.lens.hold(false);
        _live.delete(st.panel);
    }

    // The button's box in the px the panel is placed in.
    function origin(st) {
        const at = st.panel.offsetParent || document.body, p = at.getBoundingClientRect(), b = st.btn.getBoundingClientRect();
        const x0 = p.left + at.clientLeft - at.scrollLeft, y0 = p.top + at.clientTop - at.scrollTop;      // where that is in the window
        return { x: b.left - st.tx - x0, y: b.top - st.ty - y0, w: b.width, h: b.height, x0, y0 };
    }

    function tick(st, now) {
        st.raf = 0;
        // A late frame is no leap (motion.js). All of it goes by this one clock: springs, holds and landing.
        const dt = Motion.beat(st, now, true), pushed = clamp(st.push, 0, dt);        // the push may end within the frame
        st.t += dt;
        st.push -= dt;
        Motion.step(st, 'r', 'vr', st.up ? 1 : 0, st.up ? SIZE_OPEN : SIZE_CLOSE, dt);
        Motion.step(st, 'd', 'vd', st.far * PUSHED, AWAY, pushed);
        Motion.step(st, 'd', 'vd', 0, AWAY, dt - pushed);
        Motion.step(st, 'c', 'vc', st.up ? 0 : 1, st.up ? PINCH : SPREAD, dt);
        const { panel } = st, W = panel.offsetWidth, H = panel.offsetHeight;
        if (!W || !H) { finish(st); return; }
        const rest = clamp(st.radius / (Math.min(W, H) / 2), 0, 1);
        const round = st.up ? mix(rest, 1, Math.pow(1 - clamp((st.t - HOLD) / RELAX, 0, 1), 1.3))
            : 1 - (1 - rest) * Math.pow(clamp(st.r, 0, 1), 2.2);
        if (!st.up || st.t > INK || st.f) Motion.step(st, 'f', 'vf', st.up ? 1 : 0, Motion.FOCUS, dt);
        const near = 1 - Math.exp(-dt / 0.014);       // a turn half way never jumps
        st.round += (round - st.round) * near;
        st.label += ((st.up ? 1 - smooth(st.t / LABEL) : 1 - smooth((st.r - 0.02) / 0.3)) - st.label) * near;
        const square = st.round < rest + 0.04;
        st.bend = clamp(st.bend + (st.up && square ? dt : -2 * dt) / BEND, 0, 1);
        if (st.lens) {
            if (square && !st.own) wear(st, W, H);
            else if (!square && st.own && !st.bend) { st.own.destroy(); st.own = null; bare(st); }
        }
        if (st.up && st.t > 0.3 && st.t >= LAND[1] && st.f > 0.985 && (st.bend === 1 || !st.own)) {
            land(st);
            return;
        }
        if (!st.up && st.t > HOME) { finish(st); return; }
        draw(st, W, H);
        st.raf = LiquidMotion.frame(st.panel, (t) => tick(st, t));
    }
    function wear(st, W, H) {
        st.own = LiquidGlass.attach(st.glass, st.kind, true);
        if (!st.own) return;
        st.own.cssRadius = st.radius;
        st.own.pin(W, H);
        st.own.setStrength(0);
        if (st.rim) st.rim.style.display = 'none';      // the lens draws its own
    }
    // Out of the panel's lens again: the same glass, without the bend.
    function bare(st) {
        if (!st.look) return;
        st.glass.style.backdropFilter = st.look.glass;
        st.rim.style.display = '';
    }
    function finish(st) {
        const { done, btn } = st;
        end(st);
        restore(btn);
        if (done) done();
    }

    function draw(st, W, H) {
        // Home in on the resting place: no jump, however much swing is left.
        const swing = 1 - (st.up ? smooth((st.t - LAND[0]) / (LAND[1] - LAND[0])) : smooth((st.t - HOME + SWAP + 0.12) / 0.12));
        const { panel, glass } = st, o = origin(st), r = Math.max(st.up ? 1 + (st.r - 1) * swing : st.r * swing, 0);
        const x = panel.offsetLeft, y = panel.offsetTop, below = y + H / 2 >= o.y + o.h / 2 ? 1 : -1;
        // From the button's own box: pinched to a drop as wide as it is high, then swelling.
        const core = mix(Math.min(o.w, o.h), o.w, st.up ? st.c : 1 + (st.c - 1) * swing), tall = clamp(SQUARE, H - 310, H * 2.25);
        const w = mix(core, W, r), bounds = mix(tall, H, r), thread = st.up ? st.d * swing * (1 - smooth(st.t / THREAD)) : 0;
        const h = Math.max(1, bounds * mix(o.h / tall, 1, r)) + thread;
        const cx = mix(o.x + o.w / 2, x + W / 2, r), straight = mix(o.h, H, r);
        const back = st.up ? 0 : -below * CATCH * recoil(st.t);
        const cy = mix(o.y + o.h / 2, y + H / 2, r) + below * (0.5 * (h - thread - straight) + 0.5 * r * (H - bounds) + st.d * swing - thread / 2) + back;
        const left = cx - w / 2, top = cy - h / 2, rad = Math.min(w, h) / 2 * st.round;
        for (const e of st.rim ? [glass, st.rim] : [glass]) Object.assign(e.style, {
            left: (left + 0.03).toFixed(3) + 'px', top: (top + 0.03).toFixed(3) + 'px',      // as in begin(): past the line, not short of it
            width: w.toFixed(2) + 'px', height: h.toFixed(2) + 'px',
            borderRadius: rad.toFixed(2) + 'px',
        });
        // One comes as much as the other goes: both at full strength was glass on glass, a flash.
        const own = st.up ? 0 : smooth((st.t - HOME + SWAP) / SWAP);
        st.btn.style.setProperty('--back', own.toFixed(3));
        glass.style.opacity = (1 - own).toFixed(3);
        const tint = st.btn.classList.contains('is-set') ? st.label : 0;
        // Lit, the stand-in covers more than clear glass does, and the GPU's glass is on the screen two
        // frames after it: the green went dark for a moment. So it is there sooner.
        const lead = st.up ? 0 : smooth((st.t - HOME + SWAP + LATE * tint) / SWAP);
        st.btn._glassFade = Math.min(1, lead * (1 + 0.35 * tint));
        glass.style.setProperty('--tint', tint.toFixed(3));
        glass.style.setProperty('--pour', smooth(r / 0.25).toFixed(3));
        // It has the panel's corners: round the bubble it stood out as a box. So it comes as the shape squares up.
        const rest = clamp(st.radius / (Math.min(W, H) / 2), 0, 1), square = rest < 1 ? 1 - smooth((st.round - rest) / (1 - rest)) : 1;
        Object.assign(st.shade.style, {
            width: W + 'px', height: H + 'px', borderRadius: st.radius + 'px', opacity: ((1 - own) * smooth(r / 0.25) * square).toFixed(3),
            transform: `translate(${left.toFixed(2)}px, ${top.toFixed(2)}px) scale(${(w / W).toFixed(4)}, ${(h / H).toFixed(4)})`,
        });
        if (st.look) {
            st.rim.style.opacity = ((1 - own) * (1 - 0.42 * tint)).toFixed(3);      // a set chip's outline lies over its glint
            st.look.size(w, h, rad, o.x0 + left + 0.03, o.y0 + top + 0.03);
        }
        // The label rides in the middle of the drop; once gone it stays, for the pointer. (No blur on
        // it: the graphics driver took 200ms to build that at the first menu.)
        st.tx = st.label > 0.01 ? cx - o.x - o.w / 2 : 0;
        st.ty = st.label > 0.01 ? cy - o.y - o.h / 2 : 0;
        Object.assign(st.btn.style, { opacity: st.label.toFixed(3), translate: `${st.tx.toFixed(2)}px ${st.ty.toFixed(2)}px` });
        st.btn.style.setProperty('--ride-x', st.tx.toFixed(2) + 'px');
        st.btn.style.setProperty('--ride-y', st.ty.toFixed(2) + 'px');
        if (st.own) { st.own.layout(w, h); st.own.setStrength(st.bend); }
        if (st.follow) st.follow({ x: o.x0 + left, y: o.y0 + top, w, h, rad, out: r, own });
        // The last hair of scaling goes while it still moves: at rest a line of text hopped by a pixel.
        const s = Math.abs(w / W - 1) < 0.004 ? 1 : w / W;
        Object.assign(panel.style, {
            transformOrigin: '0 0',
            transform: `translate(${(left - x).toFixed(2)}px, ${(top - y).toFixed(2)}px)${s === 1 ? '' : ` scale(${s.toFixed(4)})`}`,
            clipPath: `inset(0 0 ${Math.max(0, H - h / s).toFixed(2)}px 0 round ${(rad / s).toFixed(2)}px)`,
            ...Motion.sharp(st.f, s),
        });
    }

    // Running past the button's place and coming back: 1 after 0.18s, over at HOME.
    function recoil(t) {
        const [a] = Motion.at(1, 0, 0, { w: 17, z: 0.7 }, t), [b] = Motion.at(1, 0, 0, { w: 18, z: 1 }, t);
        return (b - a) / 0.14 * (1 - smooth((t - 0.38) / (HOME - SWAP - 0.38)));
    }

    function go(st) {
        st.last = 0;
        if (!st.raf) st.raf = LiquidMotion.frame(st.panel, (t) => tick(st, t));
    }
    return {
        // `panel` is shown and in its place already, wherever that is. `follow` is told where the glass is, every frame:
        // its box in the window, `out` (0 the button, 1 the panel) and `own` (how much of the button's own glass is back).
        open(panel, btn, follow = null) {
            let st = _live.get(panel);
            if (reduced() || !btn) { if (st) end(st); if (btn) away(btn); return; }
            // Its button is still on the way back from another panel: there is one button, so that ends here.
            const other = _of.get(btn);
            if (other && other.panel !== panel) { const { done } = other; end(other); if (done) done(); }
            if (!st) st = begin(panel, btn);
            lie(st, st.height);
            const from = clamp(st.r, 0, 1), H = panel.offsetHeight;
            panel.classList.remove('is-leaving');
            Object.assign(st, { btn, follow, up: true, done: null, t: from * (HOLD + RELAX) });
            st.far = mix(AWAY_OPEN[0], AWAY_OPEN[1], clamp((H - 104) / 146, 0, 1)) * clamp((H - 48) / 56, 0, 1) * (1 - from);
            st.push = PUSH;
            draw(st, panel.offsetWidth, H);
            go(st);
        },
        // `done` hides it.
        close(panel, btn, done, follow = null) {
            let st = _live.get(panel);
            if (reduced() || !btn || !panel.offsetWidth) { if (st) end(st); panel.style.transform = ''; if (btn) restore(btn); done(); return; }
            if (!st) {
                st = begin(panel, btn);
                btn.classList.remove('poured');
                Object.assign(st, { r: 1, c: 0, label: 0, f: 1, bend: 1, round: clamp(st.radius / (Math.min(panel.offsetWidth, panel.offsetHeight) / 2), 0, 1) });
                if (st.lens) wear(st, panel.offsetWidth, panel.offsetHeight);
            }
            panel.classList.add('is-leaving');
            lie(st, GOING);
            Object.assign(st, { btn, follow, up: false, done, t: 0 });
            st.far = AWAY_CLOSE * clamp(st.r, 0, 1);
            st.push = PUSH;
            draw(st, panel.offsetWidth, panel.offsetHeight);
            go(st);
        },
        // At once, without the motion.
        stop(panel, btn) { const st = _live.get(panel); if (st) end(st); panel.style.transform = ''; if (btn) restore(btn); },
    };
})();
window.Pour = Pour;
