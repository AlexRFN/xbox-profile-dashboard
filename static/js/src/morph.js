// === morph.js ===
// Button state morphs: a button that changes what it says (Sync → "Scanning
// library…" → "Updating 3/40 games…" → "✓ 12 games") morphs instead of popping.
// globals: Morph
//
//   label     the old label lifts out (up, blurred, fading) while the new one
//             rises in, and the capsule's width springs from the old size to
//             the new one with one soft overshoot, the same material as a
//             glass press release. A change that only touches digits ("3/40" →
//             "4/40") turns just those (roll.js).
//   busy      the capsule fills with progress from the left (determinate) and a
//             light sweeps through it (waiting.css); no spinner popping in beside
//             the label. While busy the width only grows, so a long phase
//             message followed by a short one doesn't make the row breathe.
//   finish    progress completes, the result label morphs in with a tone
//             (ok / err), the capsule swells once like a released glass press,
//             and after a hold it morphs back to its idle label.
//   caption   a detail line beside the button fades and slides in and out
//             instead of appearing and vanishing with its text.
//
// Width is animated with WAAPI on `width` (layout, but one capsule in a short
// flex row). The WebGPU glass follows it: its ResizeObserver re-reads every
// panel rect on any panel resize, siblings included. The swell is JS-driven
// motion, so it is flagged with trackGlassMotion.

const Morph = (() => {
    const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const state = new WeakMap();

    // Critically-damped-ish spring baked to 60Hz keyframes (integrated at 120Hz).
    function bake(from, to, k, z, v0, eps) {
        const dt = 1 / 120, c = 2 * Math.sqrt(k) * z;
        let x = from, v = v0, t = 0;
        const out = [x];
        while (t < 1.5) {
            for (let i = 0; i < 2; i++) { v += (k * (to - x) - c * v) * dt; x += v * dt; }
            t += 2 * dt;
            out.push(x);
            if (Math.abs(x - to) < eps && Math.abs(v) < eps * 10) break;
        }
        out[out.length - 1] = to;
        return { values: out, duration: Math.round(t * 1000) };
    }

    function st(btn) {
        let s = state.get(btn);
        if (s) return s;
        s = { idle: null, cur: null, widthAnim: null, fixed: false, floor: 0, timer: 0, gen: 0 };
        // Wrap the current contents (text, or icon + text) as the first label.
        const label = document.createElement('span');
        label.className = 'bm-label';
        while (btn.firstChild) label.appendChild(btn.firstChild);
        // Trim the template's indentation whitespace so the idle label is exact.
        if (label.firstChild && label.firstChild.nodeType === 3) label.firstChild.data = label.firstChild.data.replace(/^\s+/, '');
        if (label.lastChild && label.lastChild.nodeType === 3) label.lastChild.data = label.lastChild.data.replace(/\s+$/, '');
        s.idle = label.innerHTML;
        const fill = document.createElement('span');
        fill.className = 'bm-fill';
        fill.setAttribute('aria-hidden', 'true');
        const sheen = document.createElement('span');
        sheen.className = 'sweep';
        sheen.setAttribute('aria-hidden', 'true');
        btn.append(fill, sheen, label);
        btn.classList.add('bm');
        s.cur = label;
        state.set(btn, s);
        return s;
    }

    const shape = (text) => text.replace(/\d+/g, '#');
    const saying = (label) => ({ html: label.innerHTML, text: label.textContent, plain: label.children.length === 0 });

    // A width change slides its row-mates. Those may be WebGPU glass panels, and
    // the renderer only notices a panel that resizes itself (ResizeObserver),
    // not one shoved along by a non-glass neighbour (the captures Download
    // button growing "(12)" left the view toggle's glass behind). Flag the
    // whole row as moving for the run: every glass panel inside it re-reads
    // its rect each frame. Ref-counted: two morphs in one row overlap.
    // The row: the parent, or the grandparent when the parent itself sits in a
    // row (a flex/grid item, or inline) — a label inside a button grows the
    // button, which shoves the button's row-mates, so "Download (12)"'s count
    // flags the header row, not the button. One hop only: climbing further
    // could reach <main> and re-read every card's rect each frame.
    const rowRuns = new WeakMap();
    function rowOf(el) {
        const row = el.parentElement;
        if (!row || !row.parentElement) return row;
        const inRow = /flex|grid/.test(getComputedStyle(row.parentElement).display) ||
            /^inline/.test(getComputedStyle(row).display);
        return inRow ? row.parentElement : row;
    }
    function rowMoving(el, on) {
        if (!window.trackGlassMotion) return;
        const row = on ? rowOf(el) : el._bmRow;
        if (on) el._bmRow = row;
        if (!row) return;
        const n = (rowRuns.get(row) || 0) + (on ? 1 : -1);
        rowRuns.set(row, Math.max(0, n));
        if (on && n === 1) window.trackGlassMotion(row, true);
        else if (!on && n <= 0) window.trackGlassMotion(row, false);
    }

    // Spring the width from w0 to the button's natural width (or the grow-only
    // floor while busy). Leaves an explicit width while busy, none when idle.
    function springWidth(btn, s, w0) {
        btn.style.width = '';
        let w1 = btn.offsetWidth;
        if (s.fixed) { w1 = Math.max(w1, s.floor); s.floor = w1; }
        const settle = () => { btn.style.width = s.fixed ? w1 + 'px' : ''; };
        if (Math.abs(w1 - w0) < 0.5 || reduced()) { settle(); return; }
        btn.style.width = w1 + 'px';
        const sp = bake(w0, w1, 260, 0.74, 0, 0.25);
        const anim = btn.animate({ width: sp.values.map(v => v.toFixed(2) + 'px') },
            { duration: sp.duration, easing: 'linear' });
        s.widthAnim = anim;
        rowMoving(btn, true);
        let ended = false;
        const end = () => { if (!ended) { ended = true; rowMoving(btn, false); } };
        anim.onfinish = () => { end(); if (s.widthAnim === anim) { s.widthAnim = null; settle(); } };
        anim.oncancel = end;
    }

    // The blur never goes below 0.9px: under ~0.67 Chromium switches to two other blur
    // programs, and the GPU driver built each on first use, holding the frame 140 and
    // 300ms (the first Select, Show all or Sync after a browser start). It comes and
    // goes while the label is still moving, where the last pixel can't be seen.
    const LEAST = 0.9;
    const OUT = [
        { opacity: 1, transform: 'translateY(0)', filter: `blur(${LEAST}px)` },
        { opacity: 0, transform: 'translateY(-60%)', filter: 'blur(3px)' },
    ];
    const IN = [
        { offset: 0, opacity: 0, transform: 'translateY(60%)', filter: 'blur(3px)' },
        { offset: 0.8, opacity: 0.8, transform: 'translateY(12%)', filter: `blur(${LEAST}px)` },
        { offset: 0.8, filter: 'none' },
        { offset: 1, opacity: 1, transform: 'translateY(0)', filter: 'none' },
    ];

    // Set the label. `content` is text, or {html} for markup (icons).
    function label(btn, content) {
        const s = st(btn);
        const isHtml = content && typeof content === 'object';
        const html = isHtml ? content.html : null;
        const text = isHtml ? null : String(content);
        const cur = s.cur;

        // What it says; not what is in it, which is drums while a number turns (roll.js).
        const said = cur._said || saying(cur);
        if (isHtml ? said.html === html : said.text === text) return;

        // Digits-only change: swap in place, no crossfade (markup labels too:
        // "Download (3)" → "(4)" must not crossfade its icon into itself).
        const digitsOnly = isHtml
            ? shape(said.html) === shape(html)
            : said.plain && shape(said.text) === shape(text);
        if (digitsOnly) {
            const w0 = btn.offsetWidth, numbers = Roll.read(cur);
            if (isHtml) cur.innerHTML = html; else cur.textContent = text;
            cur._said = saying(cur);
            if (cur._said.text.length !== said.text.length) {
                if (s.widthAnim) { s.widthAnim.cancel(); s.widthAnim = null; }
                springWidth(btn, s, w0);
            }
            Roll.play(cur, numbers, { still: true });
            return;
        }

        const w0 = btn.offsetWidth;   // includes any width spring in flight
        if (s.widthAnim) { s.widthAnim.cancel(); s.widthAnim = null; }

        const next = document.createElement('span');
        next.className = 'bm-label';
        if (isHtml) next.innerHTML = html; else next.textContent = text;

        // Old label leaves the flow (abspos in a centred flex box stays centred)
        // so the natural width measured next is the new label's.
        cur.classList.add('bm-out');
        cur.setAttribute('aria-hidden', 'true');
        btn.appendChild(next);
        s.cur = next;
        springWidth(btn, s, w0);

        if (reduced()) { cur.remove(); return; }
        const out = cur.animate(OUT, { duration: 190, easing: 'cubic-bezier(0.4, 0, 1, 1)', fill: 'forwards' });
        out.onfinish = () => cur.remove();
        out.oncancel = () => cur.remove();
        next.animate(IN, { duration: 340, delay: 60, easing: 'cubic-bezier(0.2, 0.9, 0.25, 1)', fill: 'backwards' });
    }

    function busy(btn, on) {
        const s = st(btn);
        clearTimeout(s.timer);
        s.gen++;
        btn.classList.toggle('bm-busy', on);
        btn.classList.toggle('is-waiting', on);
        btn.classList.remove('bm-ok', 'bm-err');
        btn.setAttribute('aria-busy', on ? 'true' : 'false');
        if (on) {
            btn.setAttribute('aria-disabled', 'true');
            s.fixed = true;
            s.floor = btn.offsetWidth;
            progress(btn, null);
        } else {
            btn.removeAttribute('aria-disabled');
        }
    }

    // 0..1 fills the capsule; null = indeterminate (sheen only).
    function progress(btn, frac) {
        st(btn);
        const p = frac == null ? 0 : Math.max(0, Math.min(1, frac));
        btn.style.setProperty('--bm-p', p.toFixed(4));
    }

    function swell(btn) {
        if (reduced() || typeof btn.animate !== 'function') return;
        const sp = bake(1, 1, 300, 0.5, 0.85, 0.0004);
        if (window.trackGlassMotion) window.trackGlassMotion(btn, true);
        const anim = btn.animate({ scale: sp.values.map(v => v.toFixed(4)) },
            { duration: sp.duration, easing: 'linear', composite: 'replace' });
        const done = () => { if (window.trackGlassMotion) window.trackGlassMotion(btn, false); };
        anim.onfinish = done;
        anim.oncancel = done;
    }

    // Back to the idle label: drop the grow-only floor so the capsule springs
    // down to its own size.
    function reset(btn) {
        const s = st(btn);
        busy(btn, false);
        s.fixed = false;
        label(btn, { html: s.idle });
    }

    // Result state: completes the fill, morphs to `content` in a tone, swells,
    // and resets after `hold` ms (hold < 0 keeps it, e.g. before a page swap).
    function finish(btn, content, tone, hold) {
        const s = st(btn);
        progress(btn, 1);
        const gen = ++s.gen;
        btn.classList.remove('bm-busy', 'is-waiting');
        btn.classList.toggle('bm-ok', tone === 'ok');
        btn.classList.toggle('bm-err', tone === 'err');
        btn.setAttribute('aria-busy', 'false');
        label(btn, content);
        swell(btn);
        return new Promise((resolve) => {
            if (hold < 0) { resolve(); return; }
            s.timer = setTimeout(() => {
                if (gen !== s.gen) { resolve(); return; }
                reset(btn);
                resolve();
            }, hold);
        });
    }

    // Enter / leave without popping: the element grows out of (or collapses
    // into) nothing along its container's axis while fading and scaling, so its
    // neighbours slide aside instead of jumping. 'x' = a flex row (width, inline
    // padding, and the gap it occupies), 'y' = a column (height, block padding).
    // Resolves true when it ran to the end, false if a later call took over.
    const running = new WeakMap();
    const saved = new WeakMap();
    const hiddenNow = (el) => el.style.display === 'none' || getComputedStyle(el).display === 'none';
    function show(el, on, opts = {}) {
        if (!el) return Promise.resolve(false);
        const X = (opts.axis || 'x') === 'x';
        const prev = running.get(el);
        if (prev) { running.delete(el); prev.cancel(); }
        if (!prev && on !== hiddenNow(el)) return Promise.resolve(true);   // already there
        el.style.display = opts.display || '';
        if (reduced() || typeof el.animate !== 'function') {
            if (!on) el.style.display = 'none';
            return Promise.resolve(true);
        }

        const cs = getComputedStyle(el);
        // Up to the element's own opacity: a disabled button came in bright and dimmed at
        // the end, when the run let go of it.
        const full = parseFloat(cs.opacity) || 1;
        const size = X ? el.offsetWidth : el.offsetHeight;
        const [pS, pE] = X ? [cs.paddingLeft, cs.paddingRight] : [cs.paddingTop, cs.paddingBottom];
        const [bS, bE] = X ? [cs.borderLeftWidth, cs.borderRightWidth] : [cs.borderTopWidth, cs.borderBottomWidth];
        const [mS, mE] = X ? [cs.marginLeft, cs.marginRight] : [cs.marginTop, cs.marginBottom];
        const pcs = el.parentElement ? getComputedStyle(el.parentElement) : null;
        const gap = pcs ? parseFloat(X ? pcs.columnGap : pcs.rowGap) || 0 : 0;
        // The flex gap sits before the item unless it's the first one shown.
        let sib = el.previousElementSibling;
        while (sib && hiddenNow(sib)) sib = sib.previousElementSibling;
        const startSide = !!sib;
        // At p = 0 the item's whole footprint (border + margins + gap) is
        // cancelled by a negative margin on the gap's side.
        const foot = parseFloat(bS) + parseFloat(bE) + parseFloat(mS) + parseFloat(mE) + gap;
        const mOn = startSide ? parseFloat(mS) : parseFloat(mE);
        const m0 = mOn - foot;
        // A hide ends at 1% (a critically damped tail spends ~200ms within a
        // pixel of zero, holding up whatever waits on the removal).
        const sp = on ? bake(0, 1, 280, 0.78, 0, 0.002) : bake(1, 0, 420, 1, 0, 0.01);
        const P = X ? ['width', 'paddingLeft', 'paddingRight', startSide ? 'marginLeft' : 'marginRight']
                    : ['height', 'paddingTop', 'paddingBottom', startSide ? 'marginTop' : 'marginBottom'];
        const frames = sp.values.map((p) => {
            const q = Math.max(0, p);
            const f = {
                [P[0]]: (size * q).toFixed(2) + 'px',
                [P[1]]: 'calc(' + pS + ' * ' + q.toFixed(4) + ')',
                [P[2]]: 'calc(' + pE + ' * ' + q.toFixed(4) + ')',
                [P[3]]: (m0 + (mOn - m0) * Math.min(1, q)).toFixed(2) + 'px',
                opacity: (full * Math.max(0, Math.min(1, (p - 0.12) / 0.6))).toFixed(3),
            };
            // A control in a row buds out of the gap; a full-width row in a
            // column just unrolls (scaling it reads as a zoom).
            if (X) f.scale = (0.72 + 0.28 * p).toFixed(4);
            return f;
        });
        // Inline styles held for the run; saved once, so an interrupted run
        // doesn't save the previous run's temporary values as the originals.
        if (!prev) saved.set(el, { overflow: el.style.overflow, ws: el.style.whiteSpace });
        el.style.overflow = 'clip';
        if (X) el.style.whiteSpace = 'nowrap';
        rowMoving(el, true);
        const anim = el.animate(frames, { duration: sp.duration, easing: 'linear', fill: 'forwards' });
        running.set(el, anim);
        let settled = false;
        return new Promise((resolve) => {
            const end = (finished) => {
                if (settled) return;
                settled = true;
                rowMoving(el, false);
                if (running.get(el) === anim) running.delete(el);
                if (!running.has(el)) {   // no newer run took over: restore
                    const o = saved.get(el) || { overflow: '', ws: '' };
                    el.style.overflow = o.overflow;
                    el.style.whiteSpace = o.ws;
                    if (finished && !on) el.style.display = 'none';
                }
                resolve(finished);
            };
            anim.onfinish = () => { end(true); anim.cancel(); };
            anim.oncancel = () => end(false);
        });
    }

    // Leave, then detach.
    function remove(el, opts) {
        return show(el, false, opts).then((done) => { if (done) el.remove(); return done; });
    }

    // Detail line: fades/slides with its text; keeps the old text while fading out.
    function caption(el, text, tone) {
        if (!el) return;
        clearTimeout(el._bmTimer);
        if (!el.classList.contains('bm-caption')) {
            el.classList.add('bm-caption');
            void el.offsetWidth;   // commit the hidden state so the first show transitions
        }
        if (text) {
            el.textContent = text;
            el.classList.toggle('is-err', tone === 'err');
            el.classList.add('is-on');
        } else if (el.classList.contains('is-on')) {
            el.classList.remove('is-on');
            el._bmTimer = setTimeout(() => { if (!el.classList.contains('is-on')) el.textContent = ''; }, 260);
        } else {
            el.textContent = '';
        }
    }

    const isBusy = (btn) => btn.classList.contains('bm-busy');

    return { label, busy, progress, finish, reset, swell, caption, show, remove, isBusy };
})();
