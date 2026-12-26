// === segmented.js ===
// Every "pick one of N in a row" control is the same control, modelled on
// Liquid Glass segmented controls / tab bars:
//
//   main nav · library table/grid · captures All/By Game · timeline ranges ·
//   Gaming Activity rolling/year
//
//   Rest   — the selected segment sits under a quiet tinted lens; its label
//            reads green *through* the thumb (a counter-slid copy of the labels
//            clipped by the thumb, so the colour hands over exactly at the
//            thumb's edge as it slides).
//   Press  — the thumb lifts: it grows past the track on a spring, its tint
//            clears and the lens goes to full strength with a crisper, brighter
//            material, so it reads as a drop of glass picked up off the bar.
//            The copy of the labels inside it scales with it — the selected
//            label is magnified under the drop.
//   Drag   — grab the selected segment and the drop follows the pointer
//            (rubber-banding past the ends, width easing toward the segment
//            under it); release over another segment selects it.
//   Settle — any selection change slides the thumb on LiquidMotion.edgeSpring
//            (stretch along the motion); the drop stays lifted until it lands,
//            then sets down with one soft wobble.
//   Keys   — arrow keys / Home / End move between segments.
//
// One engine, two kinds of owner:
//   - Managed groups (content toggles): this file builds the thumb, places it
//     and watches the segments' `.active` class.
//   - The main nav (bind() from nav.js): nav.js keeps ownership of placement
//     (first-paint script, cross-tab slide, narrow-screen centring) and of the
//     spring's writes; this file adds the gesture, the lift and the keys.

const Segmented = (() => {
    const GROUPS = '.view-toggle, .view-toggle-captures, .quick-nav-pills, .hm-seg';
    const _live = new WeakMap();      // group → controller
    const _byKey = new Map();         // data-seg-key → controller (hand-over across re-renders)

    const LENS_REST = 0.18;           // lens strength while the thumb is parked
    // Picked up, the drop is a stronger lens than anything else on the bar:
    // its bend rises from the parked 0.18 to full strength on its lifted
    // (magnifier) profile — a different refraction in this drop only, the
    // track around it is untouched — and its rim disperses, red and blue
    // pulling apart, more as it is dragged faster. Not past 1: the magnifier's
    // edge offset must stay under the drop-to-bar gap or the bar's own edge
    // vanishes inside the drop (liquid.js bendMag).
    const LIFT_BEND = 1.0;            // lens strength at full lift
    const DISP_LIFT = 0.12;           // dispersion at full lift (R/B = 1 ± this × G)
    const DISP_TRAVEL = 0.05;         // extra dispersion at full travel speed
    const SPEED_FULL = 1800;          // px/s at which a travelling thumb is a full lens
    // Picked up, the drop outgrows the bar: LIFT_OVER × the bar's height. It
    // inflates by the same px on every side (uniform scale + a narrower layout
    // width), so it stays a true capsule — scaling y more than x would squash
    // its round ends into ellipses — and its tile profile never changes
    // mid-gesture. Extending past the bar, its rim bends and folds the bar's
    // own edge (it refracts the bar's glass beneath it), as Apple's does.
    const LIFT_OVER = 1.3;
    // The label copy inside the drop scales with it; counter-scaled so the
    // selected label reads magnified this much — not by the drop's whole
    // inflation, which grew it past the drop's own edges.
    const LABEL_MAG = 0.14;
    const MIN_HOLD = 140;             // ms a tap keeps the drop lifted at minimum
    const LIFT_IN = { k: 640, z: 0.8 };    // quick pick-up, the faintest overshoot
    const LIFT_OUT = { k: 230, z: 0.46 };  // set-down: one soft wobble
    const ITEM_SEL = 'button, a';

    const reduced = () => !!(window.LiquidMotion && LiquidMotion.reduced());
    const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

    // Lifted material: the parked lens, frost cleared and the rim brighter.
    let _liftLook = null;
    function looks() {
        if (_liftLook || !window.LiquidGlass || !LiquidGlass.PRESETS) return _liftLook;
        const base = LiquidGlass.PRESETS.lens;
        _liftLook = {
            base,
            lifted: Object.assign({}, base, { blur: 0.3, rimBlur: 0.3, rimGain: 4.4, saturate: 1.5, tone: 1.03, specWhite: 0.6 }),
        };
        return _liftLook;
    }

    // ------------------------------------------------------------------ core
    // o: { thumb, items(), active(), write(x, w), place(animate),
    //      select(item), nav: bool, key }
    function bind(g, o) {
        if (_live.has(g)) return _live.get(g);
        const st = {
            g, o, thumb: o.thumb,
            drag: null, pressed: false, holdUntil: 0, swallow: false,
            speed: 0, w: 0, h: 0,
            lift: { v: 0, vel: 0, target: 0, raf: 0, last: 0 },
            lookT: 0, scaleStr: '', speedStr: '', liftStr: '',
            dead: false,
        };
        st.spring = LiquidMotion.edgeSpring((x, w, speed) => {
            if (st.dead) return;
            st.x = x;
            st.w = w;
            st.speed = speed;
            render(st);
        });
        _live.set(g, st);

        g.classList.add('seg-ctl');
        for (const it of o.items()) {
            it.setAttribute('data-no-press', '');      // the control presses as a whole
            it.dataset.revealInit = '1';               // and never lights up one segment's border
            if (it.tagName === 'A') it.setAttribute('draggable', 'false');
        }
        g.addEventListener('pointerdown', (e) => down(st, e));
        g.addEventListener('dragstart', (e) => e.preventDefault());
        // A drag that moved ends in a click the browser sends to whatever is
        // under the pointer (or the common ancestor): swallow it. Our own
        // synthetic select click is untrusted and passes.
        g.addEventListener('click', (e) => {
            if (st.swallow && e.isTrusted) { e.preventDefault(); e.stopImmediatePropagation(); }
        }, true);
        g.addEventListener('keydown', (e) => key(st, e));
        // Last interaction with the control or its neighbours (the heatmap's
        // year arrows re-render it too) — gates the re-render hand-over.
        st.touchedAt = -Infinity;
        (g.parentElement || g).addEventListener('pointerdown', () => { st.touchedAt = performance.now(); }, true);
        (g.parentElement || g).addEventListener('keydown', () => { st.touchedAt = performance.now(); }, true);
        // Re-measure the thumb and the segments' boxes (label cut-outs) when
        // the control's layout changes or the web font lands.
        const remeasure = () => { st.h = 0; st.S = 0; st.boxes = null; if (st.x !== undefined) render(st); };
        new ResizeObserver(remeasure).observe(g);
        if (document.fonts && document.fonts.ready) document.fonts.ready.then(remeasure);
        return st;
    }

    // Lift spring: 0 = parked, 1 = picked up (overshoots a little either way).
    function liftTo(st, on) {
        st.lift.target = on ? 1 : 0;
        if (!st.lift.raf) { st.lift.last = 0; st.lift.raf = requestAnimationFrame((t) => liftTick(st, t)); }
    }
    function liftTick(st, t) {
        const L = st.lift;
        L.raf = 0;
        if (st.dead) return;
        // Set the drop down once it's released, held long enough to read as a
        // press, and has arrived wherever the selection sent it.
        if (L.target === 1 && !st.pressed && performance.now() >= st.holdUntil && !st.spring.running) L.target = 0;
        const dt = Math.max(0, Math.min(0.05, L.last ? (t - L.last) / 1000 : 1 / 60));
        L.last = t;
        const p = L.target ? LIFT_IN : LIFT_OUT;
        const c = 2 * Math.sqrt(p.k) * p.z;
        const steps = Math.max(1, Math.ceil(dt / 0.004)), hs = dt / steps;
        for (let i = 0; i < steps; i++) {
            L.vel += (p.k * (L.target - L.v) - c * L.vel) * hs;
            L.v += L.vel * hs;
        }
        const done = Math.abs(L.target - L.v) < 0.002 && Math.abs(L.vel) < 0.02;
        if (done) { L.v = L.target; L.vel = 0; }
        render(st);
        if (!done || L.target === 1) L.raf = requestAnimationFrame((tt) => liftTick(st, tt));
        else L.last = 0;
    }

    // Everything the thumb's look depends on, from (travel speed, lift).
    function render(st) {
        const th = st.thumb;
        const l = st.lift.v, lc = clamp(l, 0, 1);
        const travel = Math.min(1, (st.speed / SPEED_FULL) * 1.6);
        if (!st.h) st.h = th.offsetHeight;
        const w = st.w || th.offsetWidth, h = st.h;
        if (!st.S && h > 0) st.S = clamp(LIFT_OVER * st.g.offsetHeight / h, 1.1, 1.8);
        // Uniform scale (dips a touch below 1 in the set-down wobble) and the
        // layout box that makes the *visual* box w + 2·grow by h + 2·grow.
        const lift = reduced() || !(h > 0) ? 0 : l;
        const sc = 1 + ((st.S || 1) - 1) * lift;
        const grow = (sc - 1) * h / 2;
        if (st.x !== undefined && w > 0) {
            const lw = Math.max(1, (w + 2 * grow) / sc);
            const lx = st.x + (w - lw) / 2;
            const box = lx.toFixed(2) + ' ' + lw.toFixed(2);
            if (box !== st.boxStr) { st.boxStr = box; st.o.write(lx, lw); }
        }
        const scale = Math.abs(sc - 1) > 0.0005 ? sc.toFixed(4) : '';
        if (scale !== st.scaleStr) {
            st.scaleStr = scale; th.style.scale = scale;
            if (st.o.scaled) st.o.scaled(scale ? sc : 1);
        }
        const gl = st.o.glow && st.o.glow();
        if (gl && st.x !== undefined && w > 0) {
            const k = (1 + LABEL_MAG * lift) / sc;
            const ks = scale ? k.toFixed(4) : '';
            if (ks !== st.glowStr) {
                st.glowStr = ks;
                gl.style.scale = ks;
                if (ks) {
                    const lw = (w + 2 * grow) / sc, lx = st.x + (w - lw) / 2;
                    const [ox, oy] = st.o.glowOrigin(lx, lw, h);
                    gl.style.transformOrigin = ox.toFixed(2) + 'px ' + oy.toFixed(2) + 'px';
                }
            } else if (ks) {
                const lw = (w + 2 * grow) / sc, lx = st.x + (w - lw) / 2;
                const [ox, oy] = st.o.glowOrigin(lx, lw, h);
                gl.style.transformOrigin = ox.toFixed(2) + 'px ' + oy.toFixed(2) + 'px';
            }
        }
        cut(st, grow);
        const sp = Math.min(1, st.speed / SPEED_FULL).toFixed(2);
        if (sp !== st.speedStr) { st.speedStr = sp; th.style.setProperty('--seg-speed', sp); }
        const ls = lc.toFixed(3);
        if (ls !== st.liftStr) { st.liftStr = ls; th.style.setProperty('--seg-lift', ls); }
        const lens = window.LiquidGlass && LiquidGlass.get(th);
        if (lens) {
            lens.setStrength(Math.max(LENS_REST + (1 - LENS_REST) * travel, LENS_REST + (LIFT_BEND - LENS_REST) * lc));
            const lk = looks();
            if (lk && Math.abs(lc - st.lookT) > 0.004) {
                lens.blendLook(lk.base, lk.lifted, lc);
                st.lookT = lc;
            }
            // The full lens filter only while picked up (its lifted-only paths
            // are no-ops at rest); the light twin otherwise.
            if (lens.setLifted) lens.setLifted(lift > 0.002 || st.lift.target === 1);
            // After blendLook (which resets dispersion to the look's own 0).
            if (lens.setDispersion && !reduced()) lens.setDispersion(DISP_LIFT * lc + DISP_TRAVEL * travel * lc);
            // Lifted, the rim turns from the parked fold into a magnifier, so
            // the bar's own edge under the drop bends along it instead of
            // vanishing (liquid.js bendMag).
            if (lens.setProfileMix) lens.setProfileMix(lc);
        }
    }

    // The real labels are cut away wherever the thumb (lifted size included)
    // covers them; inside it only the green copy shows. Otherwise the lens
    // bends — and a lifted drop magnifies — the white label underneath, and
    // the same word reads twice, slightly apart. Each segment gets a
    // horizontal mask window [--seg-a, --seg-b] in its own coordinates.
    function boxes(st) {
        if (!st.boxes) st.boxes = st.o.items().map((b) => ({ b, l: b.offsetLeft, w: b.offsetWidth, a: '', on: false }));
        return st.boxes;
    }
    function cut(st, grow) {
        if (st.x === undefined) return;
        const x0 = st.x - grow, x1 = st.x + st.w + grow;
        for (const bx of boxes(st)) {
            const a = x0 - bx.l, b = x1 - bx.l;
            const on = b > 1.5 && a < bx.w - 1.5;   // a 1px brush with a neighbour is no cover
            if (on !== bx.on) { bx.on = on; bx.b.classList.toggle('seg-cut', on); }
            if (!on) continue;
            const key = a.toFixed(1) + ' ' + b.toFixed(1);
            if (key === bx.a) continue;
            bx.a = key;
            bx.b.style.setProperty('--seg-a', a.toFixed(1) + 'px');
            bx.b.style.setProperty('--seg-b', b.toFixed(1) + 'px');
        }
    }

    // ------------------------------------------------------------------ gesture
    function segAt(st, clientX, clientY) {
        let best = null, bd = Infinity;
        for (const b of st.o.items()) {
            const r = b.getBoundingClientRect();
            if (clientY < r.top - 16 || clientY > r.bottom + 16) continue;
            const d = clientX < r.left ? r.left - clientX : clientX > r.right ? clientX - r.right : 0;
            if (d < bd) { bd = d; best = b; }
        }
        return best;
    }

    function down(st, e) {
        if (e.button !== 0 || e.isPrimary === false) return;
        const seg = e.target.closest(ITEM_SEL);
        if (!seg || !st.o.items().includes(seg)) return;
        st.pressed = true;
        liftTo(st, true);
        const a = st.o.active();
        if (seg === a && !reduced()) {
            // Grab the drop: it follows the pointer along the track.
            const gl = st.g.getBoundingClientRect().left - st.g.scrollLeft;
            st.drag = { id: e.pointerId, x0: e.clientX, grab: e.clientX - (gl + a.offsetLeft + a.offsetWidth / 2), moved: false, over: a };
        }
        const move = (ev) => {
            const d = st.drag;
            if (!d || ev.pointerId !== d.id) return;
            if (!d.moved && Math.abs(ev.clientX - d.x0) <= 4) return;
            d.moved = true;
            const all = st.o.items();
            const first = all[0], last = all[all.length - 1];
            const lo = first.offsetLeft + first.offsetWidth / 2, hi = last.offsetLeft + last.offsetWidth / 2;
            const gl = st.g.getBoundingClientRect().left - st.g.scrollLeft;
            let c = ev.clientX - gl - d.grab;
            // Past the ends it rubber-bands instead of stopping dead.
            if (c < lo) c = lo - 12 * Math.tanh((lo - c) / 36);
            if (c > hi) c = hi + 12 * Math.tanh((c - hi) / 36);
            const over = segAt(st, ev.clientX, ev.clientY) || d.over;
            if (over !== d.over) {
                d.over.classList.remove('seg-over');
                over.classList.add('seg-over');
                d.over = over;
            }
            // Width eases toward the segment under the pointer.
            st.spring.to(c - over.offsetWidth / 2, over.offsetWidth, true);
        };
        const up = (ev) => {
            if (ev.pointerId !== e.pointerId) return;
            window.removeEventListener('pointermove', move, true);
            window.removeEventListener('pointerup', up, true);
            window.removeEventListener('pointercancel', up, true);
            st.pressed = false;
            // Let the click that follows start the slide before the drop sets down.
            st.holdUntil = performance.now() + MIN_HOLD;
            const d = st.drag;
            st.drag = null;
            if (!d) return;
            d.over.classList.remove('seg-over');
            if (!d.moved) return;
            const target = ev.type === 'pointerup' ? segAt(st, ev.clientX, ev.clientY) : null;
            if (target && target !== st.o.active()) st.o.select(target);
            else st.o.place(true);
            st.swallow = true;
            setTimeout(() => { st.swallow = false; }, 0);
        };
        window.addEventListener('pointermove', move, true);
        window.addEventListener('pointerup', up, true);
        window.addEventListener('pointercancel', up, true);
    }

    function key(st, e) {
        const k = e.key;
        if (k !== 'ArrowLeft' && k !== 'ArrowRight' && k !== 'Home' && k !== 'End') return;
        const all = st.o.items();
        const cur = all.indexOf(document.activeElement);
        if (cur === -1) return;
        let i = k === 'Home' ? 0 : k === 'End' ? all.length - 1 : cur + (k === 'ArrowRight' ? 1 : -1);
        i = clamp(i, 0, all.length - 1);
        if (i === cur) return;
        e.preventDefault();
        all[i].focus();
        // Toggles follow focus; the nav only moves focus (Enter navigates).
        if (!st.o.nav) st.o.select(all[i]);
    }

    // ------------------------------------------------------------------ managed groups
    function itemsOf(g) { return [...g.querySelectorAll(':scope > button')]; }
    function activeOf(g) { return g.querySelector(':scope > button.active'); }

    // The selected label's colour, as a copy of every segment laid over the
    // track and clipped by the thumb — the nav's .nav-pill-glow, generalised.
    function buildGlow(st) {
        const glow = document.createElement('span');
        glow.className = 'seg-glow';
        glow.setAttribute('aria-hidden', 'true');
        // Plain spans with the label's own type, never clones of the buttons:
        // a copy carrying the segment's classes would match every selector
        // aimed at the real thing (GPU glass panels, page scripts' queries).
        // Each copy has the segment's exact box and centres its content, as
        // the buttons do.
        const FONT = ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing', 'lineHeight', 'textTransform', 'fontFeatureSettings'];
        for (const b of itemsOf(st.g)) {
            const c = document.createElement('span');
            c.className = 'seg-ghost';
            const cs = getComputedStyle(b);
            for (const k of FONT) c.style[k] = cs[k];
            for (const n of b.childNodes) c.appendChild(n.cloneNode(true));
            c.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
            glow.appendChild(c);
        }
        st.thumb.appendChild(glow);
        st.glow = glow;
        layoutGlow(st);
    }
    function layoutGlow(st) {
        if (!st.glow) return;
        const segs = itemsOf(st.g), ghosts = st.glow.children;
        for (let i = 0; i < segs.length && i < ghosts.length; i++) {
            const b = segs[i], gs = ghosts[i].style;
            gs.left = b.offsetLeft + 'px';
            gs.top = b.offsetTop + 'px';
            gs.width = b.offsetWidth + 'px';
            gs.height = b.offsetHeight + 'px';
        }
    }

    function setup(g) {
        if (_live.has(g) || !itemsOf(g).length || !window.LiquidMotion) return;
        // The control's resting label colour, read before .seg's rules apply:
        // the selected segment's own label takes it (the green comes from the glow).
        const off = itemsOf(g).find((b) => !b.classList.contains('active')) || itemsOf(g)[0];
        g.style.setProperty('--seg-off', getComputedStyle(off).color);
        g.classList.add('seg');
        const thumb = document.createElement('span');
        thumb.className = 'seg-thumb';
        thumb.setAttribute('aria-hidden', 'true');
        g.insertBefore(thumb, g.firstChild);
        itemsOf(g).forEach((b) => {
            // No per-segment hover glow either (reveal.js skips initialised
            // items): a lit border around one segment splits the track back
            // into separate buttons.
            b.dataset.revealInit = '1';
        });
        adoptEntrance(g);
        const st = bind(g, {
            thumb,
            key: g.dataset.segKey || '',
            items: () => itemsOf(g),
            active: () => activeOf(g),
            write(x, w) {
                thumb.style.translate = x.toFixed(2) + 'px 0';
                thumb.style.width = w.toFixed(2) + 'px';
                if (st.glow) st.glow.style.translate = (-x).toFixed(2) + 'px ' + (-(st.top || 0)) + 'px';
            },
            place: (animate) => place(st, animate),
            glow: () => st.glow,
            glowOrigin: (lx, lw, h) => [lx + lw / 2, (st.top || 0) + h / 2],
            select(b) {
                // Server-rendered toggles (heatmap) re-render on the response;
                // move the selection now so the drop slides on the tap, not
                // on the network.
                if (g.hasAttribute('data-seg-instant')) {
                    for (const s of itemsOf(g)) s.classList.toggle('active', s === b);
                }
                b.click();
            },
        });
        if (g.hasAttribute('data-seg-instant')) {
            g.addEventListener('click', (e) => {
                const b = e.target.closest('button');
                if (!b || b.parentElement !== g || b.classList.contains('active')) return;
                for (const s of itemsOf(g)) s.classList.toggle('active', s === b);
            });
        }
        buildGlow(st);
        if (window.LiquidGlass && LiquidGlass.supported) {
            thumb.setAttribute('data-liquid', 'lens');
            LiquidGlass.attach(thumb, 'lens');
        }
        // A re-render (htmx swap) of a keyed control continues its
        // predecessor's flight and lift instead of popping to the new spot.
        const key = st.o.key;
        const prev = key && _byKey.get(key);
        if (prev && prev !== st && !prev.g.isConnected) {
            const s0 = performance.now() - prev.touchedAt < 2500 ? prev.spring.state() : null;
            prev.dead = true;
            prev.spring.stop();
            if (prev.lift.raf) cancelAnimationFrame(prev.lift.raf);
            // Lift first: every render below must already wear it, or the
            // new thumb shows one parked frame mid-flight.
            if (s0) {
                st.lift.v = prev.lift.v;
                st.lift.vel = prev.lift.vel;
            }
            place(st, false);
            if (s0) {
                st.spring.seed(s0);
                st.holdUntil = performance.now() + MIN_HOLD;
                if (prev.lift.v > 0.01) liftTo(st, true);
                place(st, true);
            }
        } else {
            place(st, false);
        }
        if (key) _byKey.set(key, st);
        new MutationObserver(() => {
            const a = activeOf(g);
            itemsOf(g).forEach((b) => b.setAttribute('aria-pressed', b === a ? 'true' : 'false'));
            if (a !== st.lastActive && !st.drag) place(st, true);
        }).observe(g, { subtree: true, attributes: true, attributeFilter: ['class'] });
        itemsOf(g).forEach((b) => b.setAttribute('aria-pressed', b === activeOf(g) ? 'true' : 'false'));
        new ResizeObserver(() => {
            st.h = 0;
            st.S = 0;
            st.boxes = null;
            layoutGlow(st);
            if (!st.drag) place(st, false);
        }).observe(g);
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
        if (st.h !== h) st.S = 0;
        st.h = h;
        st.thumb.style.top = top + 'px';
        st.thumb.style.height = h + 'px';
        st.thumb.style.borderRadius = getComputedStyle(a).borderTopLeftRadius;
        st.spring.to(a.offsetLeft, a.offsetWidth, animate && !rowChanged && !reduced());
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

    return { init, scan, bind };
})();
window.Segmented = Segmented;
