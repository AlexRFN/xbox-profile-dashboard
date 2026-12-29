// === press.js ===
// Tactile press for everything clickable — one physical model, two materials.
//
//   glass    [data-liquid] capsules. Pressing *swells* the glass (Apple's
//            Liquid Glass response: the control grows under the finger, it
//            doesn't sink), lets it stretch like a gel toward the pointer
//            while held, lights it from the touch point, and deepens the lens.
//   content  cards, rows, buttons, links. The surface *sinks* a few px toward
//            the pressed point (that point keeps still, so the far side travels
//            most), is lit where touched, and springs back on the spring it
//            rises on when pointed at (hover.js): one motion, not two.
//
// Depth is set in px, not as a fixed scale: a 1200px row and a 40px button both
// move their edges a similar, felt distance (scale(0.97) on a wide row is 36px
// of travel — a lurch, not a press).
//
// MOTION
//   Press-in and drag run on a critically-damped-ish spring in rAF (it has to
//   follow the pointer). Release is the interesting half: the remaining spring
//   motion — from the current offset *and velocity* to rest — is baked into a
//   keyframe list and handed to the compositor (WAAPI). Clicks usually start a
//   page swap that keeps the main thread busy for the next ~100ms; a rAF
//   release would stutter right through it, the compositor one doesn't.
//   Glass is the exception: it stays in rAF, because the map of its lens has to
//   be corrected in the very frame its edges move (liquid.js follow).
//   A tap shorter than MIN_HOLD still plays the full press before releasing, so
//   a quick click reads as a press, not a flicker. Re-pressing mid-release
//   picks the motion up from the baked curve, velocity included.
//
// Individual `scale` / `translate` properties are used (never `transform`), so
// a press composes with whatever transform an element already animates
// (row reveals, back-to-top's slide, lightbox prev/next centring).

const Press = (() => {
    const SEL = [
        'a[href]', 'button', 'summary', 'label[for]',
        '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]', '[role="option"]',
        '.cmd-item', '.capture-card', '[data-press]',
        // Not links, but they rise and light up like the ones that are (hover.js, glass-touch.js).
        '.friend-card', '.ach-grid-card', '.timeline-event-card', '.profile-kpi',
    ].join(',');
    // Text inputs and drag surfaces keep native behaviour; whole-page scrims
    // and the nav pill (a container, its links press individually) never press.
    const SKIP = 'input, textarea, select, [contenteditable], [data-no-press], .nav-pill, .nav-pill-glass, .cmd-backdrop, :disabled, [aria-disabled="true"]';
    const MIN_HOLD = 110;         // ms a press is held at minimum, even for a flick of a click
    const HOLD_SLOP = 12;         // px around a held glass button where letting go still clicks it
    const DT = 1 / 120;           // spring integration step (s)

    const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
    // Soft limit: linear near 0, approaches ±max (rubber band).
    const rubber = (x, max) => (max <= 0 ? 0 : max * Math.tanh(x / max));

    // ---- Material, per element ------------------------------------------------
    // Tuned for restraint: the press-in never overshoots (ζ ≥ 0.86 — a press
    // that bounces on the way *in* reads as a toy), the release settles with
    // one soft overshoot on glass (ζ 0.68), a livelier one on content (ζ 0.65, as in hover.js).
    // Glass swells ≤10%, content sinks ≤5%.
    // Cards and rows give way under the finger, and spring back past where they were: at 9px over a
    // whole row, and hardly a bounce, nobody saw that a row answered at all.
    function materialOf(el, r) {
        const glass = el.matches('[data-liquid="capsule"]');
        const sum = r.width + r.height;
        return glass
            ? { glass: true, depth: 1 + clamp(12 / sum, 0.03, 0.10), lean: 0.22, stretch: 0.45,
                pressK: 520, pressZ: 0.86, relK: 300, relZ: 0.68, light: 0.17, lens: 1.22 }
            : { glass: false, depth: 1 - clamp(22 / sum, 0.012, 0.05), lean: 0.05, stretch: 0,
                pressK: 560, pressZ: 0.86, relK: 341, relZ: 0.65, light: lightOn(el), lens: 1 };
    }

    // GPU glass is lit from inside (glass-touch.js). Pictures and plain links have the light laid on them.
    // A game card is mostly its cover, which lies over the glass.
    function lightOn(el) {
        if (el.matches('.lib-grid-card')) return 0.13;
        if (window.__glassCore && document.documentElement.classList.contains('glass-refract') && el.matches(__glassCore.GLASS_SEL)) return 0;
        return el.matches('.capture-card, .tw-cover, .pc-cover') ? 0.16 : el.matches('tr') ? 0 : 0.1;
    }

    // ---- Spring state --------------------------------------------------------
    // Four channels: sx, sy (scale), tx, ty (translate px). One shared (k, ζ).
    function makeState() {
        return { sx: 1, sy: 1, tx: 0, ty: 0, vsx: 0, vsy: 0, vtx: 0, vty: 0 };
    }
    function step(s, t, k, z, dt) {
        const c = 2 * Math.sqrt(k) * z;
        for (const ch of ['sx', 'sy', 'tx', 'ty']) {
            const v = 'v' + ch;
            s[v] += (k * (t[ch] - s[ch]) - c * s[v]) * dt;
            s[ch] += s[v] * dt;
        }
    }
    function atRest(s, t) {
        return Math.abs(s.sx - t.sx) < 1e-4 && Math.abs(s.sy - t.sy) < 1e-4 &&
            Math.abs(s.tx - t.tx) < 0.02 && Math.abs(s.ty - t.ty) < 0.02 &&
            Math.abs(s.vsx) < 1e-3 && Math.abs(s.vsy) < 1e-3 && Math.abs(s.vtx) < 0.1 && Math.abs(s.vty) < 0.1;
    }
    // Glass let go stops a hundredth of a pixel short. Closer, one side is written as exactly at rest
    // and the other not, and which pixel its map starts at is anyone's guess (liquid.js edgeOffset).
    const glassAtRest = (s) => Math.abs(s.sx - 1) < 3e-4 && Math.abs(s.sy - 1) < 3e-4 && Math.abs(s.tx) < 0.02 && Math.abs(s.ty) < 0.02 &&
        Math.abs(s.vsx) < 6e-3 && Math.abs(s.vsy) < 6e-3 && Math.abs(s.vtx) < 0.4 && Math.abs(s.vty) < 0.4;
    const fmtScale = (s) => s.sx.toFixed(4) + ' ' + s.sy.toFixed(4);
    // Content sinks around the finger, (fx, fy) from its scale origin. That was the origin itself, but
    // a card that has risen is scaled around it: moving it threw the card up to 5px aside.
    const fmtTrans = (s, rec) => (s.tx + (1 - s.sx) * rec.fx).toFixed(2) + 'px ' + (s.ty + (1 - s.sy) * rec.fy).toFixed(2) + 'px';

    // ---- Touch light -----------------------------------------------------------
    // A soft spot of light inside the element's shape. Structure: a clip layer
    // (inset 0, the element's radius, overflow hidden) holding one round
    // gradient "dot" placed by `translate` — so it can follow the pointer and
    // grow/fade by `scale`/`opacity`, all compositor work, never a repaint of
    // the gradient. It blooms out from the touch point on press, trails the
    // pointer while held (eased, so it glides rather than sticks), and on
    // release widens as it fades, like light spreading out of the glass.
    // Not for table rows (a <span> in a <tr> is invalid table structure).
    function makeLight(el, m, x, y, w, h) {
        if (!m.light || el.matches('tr, img, svg')) return null;
        const cs = getComputedStyle(el);
        const clip = document.createElement('span');
        clip.className = 'press-light' + (m.glass ? ' press-light--glass' : '');
        clip.setAttribute('aria-hidden', 'true');
        const dot = document.createElement('span');
        dot.className = 'press-light-dot';
        // Big enough to wash the whole control from any touch point, but the
        // falloff keeps the bright core about finger-sized.
        const D = Math.round(clamp(Math.max(w, h) * 1.5, 56, 420));
        dot.style.cssText = `width:${D}px;height:${D}px;margin:${-D / 2}px 0 0 ${-D / 2}px;--pa:${m.light}`;
        dot.style.translate = x.toFixed(1) + 'px ' + y.toFixed(1) + 'px';
        clip.appendChild(dot);
        let restorePos = null;
        if (cs.position === 'static') { restorePos = el.style.position; el.style.position = 'relative'; }
        el.appendChild(clip);
        dot.animate([{ opacity: 0, scale: 0.35 }, { opacity: 1, scale: 1 }],
            { duration: 280, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', fill: 'forwards' });
        return { clip, dot, restorePos, x, y, tx: x, ty: y };
    }
    // Ease the light toward where the pointer is now (called from the press tick).
    function trailLight(light, dt) {
        const k = 1 - Math.exp(-dt / 0.06);   // ~60ms time constant: glides, keeps up
        light.x += (light.tx - light.x) * k;
        light.y += (light.ty - light.y) * k;
        light.dot.style.translate = light.x.toFixed(1) + 'px ' + light.y.toFixed(1) + 'px';
    }
    function dropLight(el, light) {
        if (!light) return;
        const { clip, dot, restorePos } = light;
        const cs = getComputedStyle(dot);
        const a = dot.animate([
            { opacity: cs.opacity, scale: cs.scale === 'none' ? 1 : cs.scale },
            { opacity: 0, scale: 1.35 },
        ], { duration: 520, easing: 'cubic-bezier(0.25, 0.1, 0.25, 1)', fill: 'forwards' });
        a.onfinish = () => {
            clip.remove();
            if (restorePos !== null && !el.querySelector('.press-light')) el.style.position = restorePos;
        };
    }

    // ---- Active presses ----------------------------------------------------------
    const _live = new WeakMap();   // el → press record (pressing or releasing)
    let _cur = null;               // the press the pointer currently holds

    function begin(el, e) {
        const r = el.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) return;
        // A whole-screen element is a scrim or layout wrapper, not a control.
        if (r.width * r.height > innerWidth * innerHeight * 0.6) return;
        const red = reduced();
        let rec = _live.get(el);
        const fresh = !rec;
        if (rec) {
            // Re-press during a release: continue from the baked curve.
            if (rec.anim) {
                const samp = rec.sampleAt(rec.anim.currentTime || 0);
                rec.anim.cancel();
                rec.anim = null;
                Object.assign(rec.s, samp);
                el.style.scale = fmtScale(rec.s);
                el.style.translate = fmtTrans(rec.s, rec);
            }
            if (rec.light) dropLight(el, rec.light);
        } else {
            rec = { el, s: makeState(), gen: 0, restoreTr: null, fx: 0, fy: 0 };
            _live.set(el, rec);
            // `transition: all` (or one naming scale/translate) would smooth every
            // spring sample into lag and hijack the release. Later entries win,
            // so append zero-length ones for the two properties we drive.
            const cs = getComputedStyle(el);
            if (/\ball\b|scale|translate/.test(cs.transitionProperty) && parseFloat(cs.transitionDuration) > 0) {
                const { transition, transitionDelay, transitionDuration } = el.style;      // '' if only the delay is set (hover.js wear)
                rec.restoreTr = { transition, transitionDelay, transitionDuration };
                el.style.transition = (el.style.transition || cs.transition) + ', scale 0s, translate 0s';
            }
            if (window.trackGlassMotion) window.trackGlassMotion(el, true);
        }
        // Pointer position inside the element's *untransformed* box: the rect
        // includes any press scale still in flight, so normalise by it.
        const ps = rec.s.sx || 1;
        const w = r.width / ps, h = r.height / ps;
        const lx = clamp((e.clientX - r.left) / ps, 0, w);
        const ly = clamp((e.clientY - r.top) / ps, 0, h);
        const m = materialOf(el, { width: w, height: h });
        Object.assign(rec, {
            m, w, h, x0: e.clientX, y0: e.clientY, pointerId: e.pointerId,
            held: true, t0: performance.now(), dx: 0, dy: 0, red, gen: rec.gen + 1, lx, ly,
            light: makeLight(el, m, lx, ly, w, h),
            lensH: m.glass && window.LiquidGlass ? LiquidGlass.get(el) : null,
        });
        // Chosen from rest only: moving it while the element is still scaled would make it jump.
        if (!red && fresh) {
            const cs = getComputedStyle(el), o = (cs.transformOrigin || '').split(' ').map(parseFloat);
            const v = (cs.transform || 'none') === 'none' ? [] : cs.transform.match(/-?[\d.e]+/g).map(Number);
            // Its own `transform`: a rise, or the translateY(-50%) that centres the viewer's arrows.
            const [zoom, ex, ey] = v.length === 6 ? [v[0], v[4], v[5]] : v.length === 16 ? [v[0], v[12], v[13]] : [1, 0, 0];
            if (m.glass) {
                // Glass swells from just off its centre towards the finger: anchored fully at the
                // finger it looks like a slide, not a swell.
                el.style.transformOrigin = (w / 2 + (lx - w / 2) * 0.35 + ex).toFixed(1) + 'px ' + (h / 2 + (ly - h / 2) * 0.35 + ey).toFixed(1) + 'px';
            } else {
                rec.fx = lx - zoom * (o[0] || 0) + ex;
                rec.fy = ly - zoom * (o[1] || 0) + ey;
            }
        }
        _cur = rec;
        if (rec.lensH && !red) rec.lensH.follow(true);
        run(rec);
    }

    function target(rec) {
        const m = rec.m;
        if (!rec.held || rec.red) return { sx: 1, sy: 1, tx: 0, ty: 0 };
        // Lean: the surface follows the pointer a little (glass a lot more — a
        // gel pulled by the finger), rubber-banded so it never detaches.
        const px = rubber(rec.dx * m.lean, m.glass ? rec.w * 0.14 : 3);
        const py = rubber(rec.dy * m.lean, m.glass ? rec.h * 0.22 : 3);
        // Stretch along the pull, thin across it (rough volume conservation).
        const ax = Math.abs(px) / rec.w * m.stretch, ay = Math.abs(py) / rec.h * m.stretch;
        const tx = px, ty = py;
        return { sx: m.depth * (1 + ax - ay * 0.4), sy: m.depth * (1 + ay - ax * 0.4), tx, ty };
    }

    function run(rec) {
        if (rec.raf) return;
        let last = 0;
        const tick = (now) => {
            const dt = Math.max(0, Math.min(0.05, last ? (now - last) / 1000 : 1 / 60));
            last = now;
            const t = target(rec);
            const n = Math.max(1, Math.round(dt / DT));
            const [k, z] = rec.held ? [rec.m.pressK, rec.m.pressZ] : [rec.m.relK, rec.m.relZ];
            for (let i = 0; i < n; i++) step(rec.s, t, k, z, dt / n);
            if (!rec.held && glassAtRest(rec.s)) {
                rec.raf = 0;
                rec.s = makeState();
                rec.el.style.scale = '';
                rec.el.style.translate = '';
                if (rec.lensH) rec.lensH.setStrength(1);
                finish(rec);
                return;
            }
            rec.el.style.scale = fmtScale(rec.s);
            rec.el.style.translate = fmtTrans(rec.s, rec);
            if (rec.light && rec.held) {
                // Where the pointer is in the element's own box now: it moved by
                // (dx, dy) on screen while the element itself leaned by (tx, ty).
                rec.light.tx = clamp(rec.lx + (rec.dx - rec.s.tx) / rec.s.sx, 0, rec.w);
                rec.light.ty = clamp(rec.ly + (rec.dy - rec.s.ty) / rec.s.sy, 0, rec.h);
                trailLight(rec.light, dt);
            }
            if (rec.lensH) {
                if (!rec.red) rec.lensH.follow(true);
                const k = 1 + (rec.m.lens - 1) * clamp((rec.s.sx - 1) / (rec.m.depth - 1 || 1), 0, 1.2);
                rec.lensH.setStrength(k);
            }
            rec.raf = LiquidMotion.frame(rec.el, tick);
        };
        rec.raf = LiquidMotion.frame(rec.el, tick);
    }

    function release(rec) {
        if (!rec.held) return;
        if (_cur === rec) _cur = null;
        const wait = MIN_HOLD - (performance.now() - rec.t0);
        if (wait > 0) {
            // Keep pressing until the minimum hold, unless a newer press on the
            // same element has taken over by then.
            const gen = rec.gen;
            setTimeout(() => { if (rec.gen === gen) release(rec); }, wait);
            return;
        }
        rec.held = false;
        dropLight(rec.el, rec.light);
        rec.light = null;
        // Glass goes on in the same loop: its map has to be corrected in the very frame its edges
        // move (liquid.js follow), and a compositor animation is always a frame ahead of that.
        if (rec.lensH && !rec.red) { run(rec); return; }
        if (rec.raf) { LiquidMotion.unframe(rec.raf); rec.raf = 0; }
        bakeRelease(rec);
    }

    // Simulate the release spring from the current state to rest and play it
    // as a compositor animation (linear between 60Hz samples).
    function bakeRelease(rec) {
        const el = rec.el, m = rec.m;
        const rest = { sx: 1, sy: 1, tx: 0, ty: 0 };
        const s = Object.assign({}, rec.s);
        const frames = [{ scale: fmtScale(s), translate: fmtTrans(s, rec) }];
        const samples = [Object.assign({}, s)];
        const FR = 1 / 60;
        for (let i = 0; i < 90 && !atRest(s, rest); i++) {
            for (let j = 0; j < 2; j++) step(s, rest, m.relK, m.relZ, FR / 2);
            frames.push({ scale: fmtScale(s), translate: fmtTrans(s, rec) });
            samples.push(Object.assign({}, s));
        }
        frames.push({ scale: '1 1', translate: '0px 0px' });
        samples.push(makeState());
        const dur = (frames.length - 1) * FR * 1000;
        // Rest values go inline *first*, so the element is already at rest
        // underneath when the animation finishes (fill: none — nothing lingers).
        el.style.scale = '';
        el.style.translate = '';
        rec.s = makeState();
        rec.sampleAt = (ms) => {
            const f = clamp(ms / 1000 / FR, 0, samples.length - 1);
            const i = Math.floor(f), j = Math.min(i + 1, samples.length - 1), u = f - i;
            const out = {};
            for (const k of Object.keys(samples[i])) out[k] = samples[i][k] + (samples[j][k] - samples[i][k]) * u;
            return out;
        };
        if (dur < 1) { finish(rec); return; }
        rec.anim = el.animate(frames, { duration: dur, easing: 'linear' });
        rec.anim.onfinish = () => { if (rec.anim) { rec.anim = null; finish(rec); } };
    }

    function finish(rec) {
        if (rec.held || rec.anim) return;
        rec.el.style.transformOrigin = '';
        if (rec.lensH && !rec.red) rec.lensH.follow(false);
        if (rec.restoreTr !== null) Object.assign(rec.el.style, rec.restoreTr);
        _live.delete(rec.el);
        if (window.trackGlassMotion) window.trackGlassMotion(rec.el, false);
    }

    // Stop a press dead (the element is about to morph into something else —
    // e.g. the search capsule becoming the command palette).
    function cancel(el) {
        const rec = _live.get(el);
        if (!rec) return;
        rec.held = false;
        if (_cur === rec) _cur = null;
        if (rec.raf) LiquidMotion.unframe(rec.raf);
        if (rec.anim) rec.anim.cancel();
        rec.raf = 0; rec.anim = null;
        if (rec.light) { rec.light.clip.remove(); if (rec.light.restorePos !== null) el.style.position = rec.light.restorePos; }
        if (rec.lensH) rec.lensH.setStrength(1);
        el.style.scale = '';
        el.style.translate = '';
        finish(rec);
    }

    function pressable(t) {
        const el = t && t.closest ? t.closest(SEL) : null;
        if (!el || el.matches(SKIP) || el.closest('[data-no-press]')) return null;
        // Inline text links press as text, i.e. not at all — scaling a run of
        // text mid-paragraph reads as a glitch.
        const d = getComputedStyle(el).display;
        // A game's name in its row is the row, and what is on a Timeline card is the card.
        const row = el.matches('.game-name') ? el.closest('.game-row') : el.closest('.tl-card');
        if (row) return row;
        if (d === 'inline' || d === 'contents') return null;
        return el;
    }

    function onDown(e) {
        if (e.button !== 0 || e.isPrimary === false) return;
        const el = pressable(e.target);
        if (!el) return;
        begin(el, e);
        if (el.matches('[data-liquid="capsule"]')) hold(el, e.pointerId);
    }
    // Stretched glass owns the pointer until it is let go. Uncaptured, dragging off
    // a button hovered whatever was behind it, and the click of a release out there
    // went to the common ancestor: in the screenshot viewer, the backdrop, which
    // closes it. Let go away from the button, nothing is clicked (as on iOS).
    let _held = null;
    function hold(el, id) {
        try { el.setPointerCapture(id); } catch (err) { return; }
        _held = { el, id };
    }
    function letGo(e) {
        const h = _held;
        if (!h || e.pointerId !== h.id) return;
        _held = null;
        const r = h.el.getBoundingClientRect(), m = HOLD_SLOP;
        const over = e.type === 'pointerup' && e.clientX > r.left - m && e.clientX < r.right + m &&
            e.clientY > r.top - m && e.clientY < r.bottom + m;
        if (over) return;
        const eat = (c) => { c.preventDefault(); c.stopImmediatePropagation(); };
        window.addEventListener('click', eat, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', eat, { capture: true }), 0);
    }
    function onMove(e) {
        const rec = _cur;
        if (!rec || e.pointerId !== rec.pointerId) return;
        rec.dx = e.clientX - rec.x0;
        rec.dy = e.clientY - rec.y0;
    }
    function onUp(e) {
        letGo(e);
        const rec = _cur;
        if (rec && (e.pointerId === rec.pointerId || e.type === 'blur')) release(rec);
    }
    // Keyboard activation gets the same press, as a pulse.
    function onKey(e) {
        if (e.repeat || (e.key !== 'Enter' && e.key !== ' ')) return;
        const el = pressable(document.activeElement);
        if (el && el === document.activeElement) tap(el);
    }
    // One quick press in the middle of `el`.
    function tap(el) {
        const rec = middle(el);
        if (rec) release(rec);
    }
    function middle(el) {
        const r = el.getBoundingClientRect();
        begin(el, { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerId: -1 });
        return _live.get(el);
    }
    // Held, pulled aside by `pull` px, and let go, by hand (rehearse.js).
    function down(el, pull) {
        const rec = middle(el);
        if (rec) Object.assign(rec, { dx: pull, dy: pull, t0: -Infinity });
    }
    function up(el) {
        const rec = _live.get(el);
        if (rec) release(rec);
    }

    function init() {
        document.addEventListener('pointerdown', onDown, { passive: true, capture: true });
        document.addEventListener('pointermove', onMove, { passive: true, capture: true });
        document.addEventListener('pointerup', onUp, { passive: true, capture: true });
        document.addEventListener('pointercancel', onUp, { passive: true, capture: true });
        document.addEventListener('keydown', onKey, { capture: true });
        // A held glass link stretches; it is not dragged out as a URL.
        document.addEventListener('dragstart', (e) => { if (_held) e.preventDefault(); }, true);
        window.addEventListener('blur', onUp);
    }

    // takes: is there something to press here, or elsewhere in this panel? Only then does the light in the
    // glass flare: as on Apple's, a panel with buttons answers all over, one that only tells you something doesn't.
    // The same light, fainter, for as long as something is pointed at (hover.js). From (x, y) in the element.
    function shine(el, strength, x, y) {
        const r = el.getBoundingClientRect(), light = makeLight(el, { light: strength }, x, y, r.width, r.height);
        return light && { move(tx, ty) { light.dot.style.translate = tx.toFixed(1) + 'px ' + ty.toFixed(1) + 'px'; }, off() { dropLight(el, light); } };
    }

    return { init, shine, cancel, tap, down, up, takes: (t, panel) => !!(pressable(t) || panel.querySelector(SEL)), _live };
})();
window.Press = Press;
