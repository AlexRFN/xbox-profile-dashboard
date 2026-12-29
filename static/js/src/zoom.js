// === zoom.js ===
// A capture opens by growing out of its card into the viewer, and goes back into it, as in Photos
// on iOS. It is the picture itself that flies: from the card's place, crop and corner to its own.
// The page darkens behind it, the card's slot stays empty until it is back, and the controls come
// last and go first. Springs carry it, so a turn half way keeps its speed: one for its size, and one
// each for sideways and up and down, a little apart, so it swings along a curve. It arrives a little
// too large. Going back it runs past its slot, is squeezed there and springs back: the catch.
// The springs are a game's (dive.js): it is the same movement.
// Into fullscreen and out of it, it flies the same way from where it was on the screen.
// Tests run the real motion (tests/test_zoom.py).
// globals: Zoom (open, close, full, place, step, stop)

const Zoom = (() => {
    const spring = (time, bounce) => ({ w: 2 * Math.PI / time, z: 1 - bounce });
    const OPEN = { size: spring(0.5, 0.28), x: spring(0.46, 0.28), y: spring(0.53, 0.3) };
    const CLOSE = { size: spring(0.46, 0.26), x: spring(0.43, 0.32), y: spring(0.49, 0.34) };
    const PAST = 22, CATCH = 16;    // px it runs past its place at most: in the viewer, in the grid
    const SQUEEZE = 0.045;          // of its size, in its slot
    const UI = 0.6;                 // of the way: the controls start to come
    const CAPTION = 0.25;           // of the way: the card's caption has gone
    const SWITCH = 80, SWITCH_MAX = 350, CALM = 25;     // ms: see waiting()
    const FADE = 0.15;              // s, when there is nothing to grow out of, or motion is reduced
    const clamp = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
    const lerp = (a, b, t) => a + (b - a) * t;
    // From a to b, and softly held back beyond them.
    function swing(a, b, t) {
        const over = t < 0 ? t : t > 1 ? t - 1 : 0, most = t < 0 ? CATCH : PAST;
        return lerp(a, b, clamp(t)) + most * Math.tanh((b - a) * over / most);
    }
    const THERE = 0.97;             // of the way: as good as arrived, the sharp picture may come
    const SAME = 0.3;               // of the way: from here down it is the card's own image
    let st = null, away = null;

    const grid = (v) => Math.round(v * (devicePixelRatio || 1)) / (devicePixelRatio || 1);
    // Where Chrome paints it: on whole pixels of the screen. In between, the swap with the card was a hop.
    function painted(el) {
        const r = el.getBoundingClientRect(), left = grid(r.left), top = grid(r.top), width = grid(r.right) - left, height = grid(r.bottom) - top;
        return { x: left + width / 2, y: top + height / 2, w: width, h: height };
    }

    // The card whose picture is in the viewer: its slot is empty.
    function leave(card) {
        if (away) away.classList.remove('is-away');
        away = card || null;
        if (away) away.classList.add('is-away');
    }
    const inSight = (card) => {
        if (!card || !card.isConnected || !card.offsetWidth) return false;
        const r = card.getBoundingClientRect();
        return r.bottom > 0 && r.top < innerHeight;
    };

    // The picture in its frame, which in fullscreen is the whole screen and may have bars beside it.
    function place(lb) {
        const frame = lb.querySelector('.lightbox-frame'), b = painted(frame), v = getComputedStyle(frame);
        const [w, h] = ['--w', '--h'].map((k) => parseFloat(v.getPropertyValue(k)) || 1), wide = Math.min(b.w, b.h * w / h);
        // Within a pixel of the frame's shape it is the frame's.
        const bars = b.w - wide > 1 || b.h - wide * h / w > 1;
        return { x: b.x, y: b.y, w: bars ? wide : b.w, h: bars ? wide * h / w : b.h, round: parseFloat(v.borderTopLeftRadius) || 0 };
    }

    // `from`: where it lies, if not where the viewer has it. `near`: what it flies out of or into, if not the card.
    function begin(lb, card, p, from, near) {
        const q = (s) => lb.querySelector(s), frame = q('.lightbox-frame');
        const s = st = { lb, card, frame, crop: q('.lightbox-crop'), shot: q('.lightbox-shot'), p, x: p, y: p, v: { size: 0, x: 0, y: 0 }, up: true, raf: 0, last: 0, beat: 1 / 60, done: null, caption: null };
        s.near = near || null;
        s.plain = LiquidMotion.reduced() || (!near && !inSight(card));
        s.rest = from || place(lb);
        lb.classList.add('is-flying');
        return s;
    }
    const shotImg = (s) => s.shot.querySelector('img');
    const go = (s) => { if (!s.raf) s.raf = LiquidMotion.frame(s.lb, (t) => tick(s, t)); };

    // While Windows switches the window to fullscreen or back, one frame hangs for 50-170ms, on any
    // page. Nobody sees that as long as nothing moves: the picture stays where it was until it is over.
    function waiting(s, now) {
        const h = s.hold, gap = now - (h.last || now);
        h.from = h.from || now;
        h.last = now;
        h.calm = gap && gap < CALM ? h.calm + 1 : 0;
        return now - h.from < SWITCH_MAX && (now - h.from < SWITCH || h.calm < 2);
    }

    function tick(s, now) {
        s.raf = 0;
        if (s.hold && waiting(s, now)) { go(s); return; }
        s.hold = null;
        // A late frame is not made up for in one step (dive.js).
        const real = Math.min(s.last ? (now - s.last) / 1000 : 1 / 60, 0.05);
        s.beat += (real - s.beat) * 0.2;
        const dt = Math.min(real, s.beat), n = Math.ceil(dt / 0.004), to = s.up ? 1 : 0;
        s.last = now;
        if (!s.plain && !s.near && !s.card.isConnected) s.plain = true;
        if (s.plain) {
            s.p = clamp(s.p + (s.up ? dt : -dt) / FADE);
            if (s.p === to) { end(s); return; }
        } else {
            const run = (at, name) => {
                const { w, z } = (s.up ? OPEN : CLOSE)[name];
                for (let i = 0; i < n; i++) {
                    s.v[name] += (w * w * (to - s[at]) - 2 * z * w * s.v[name]) * dt / n;
                    s[at] += s.v[name] * dt / n;
                }
                return Math.abs(s[at] - to) < 0.0003 && Math.abs(s.v[name]) < 0.01;
            };
            const still = [run('p', 'size'), run('x', 'x'), run('y', 'y')];
            if (still.every(Boolean)) { end(s); return; }
        }
        draw(s);
        if (s.up && !s.near && s.p > THERE && s.done) { s.done(true); s.done = null; }
        go(s);
    }

    // The card where it is now: it may be scrolled, or still settle from being pointed at.
    function cardNow({ card, rest }) {
        const c = painted(card), i = painted(card.querySelector('img'));
        // `whole`: it shows a part of the picture, which is this wide.
        return { c, whole: Math.max(i.w, i.h * rest.w / rest.h), round: parseFloat(getComputedStyle(card).borderTopLeftRadius) * c.w / card.offsetWidth };
    }

    function draw(s) {
        const { lb, frame, crop, shot, rest, p } = s, on = clamp(p);
        if (s.plain) {
            frame.style.opacity = on.toFixed(3);
        } else {
            const { c, whole, round } = s.near ? { c: s.near, whole: s.near.w, round: s.near.round } : cardNow(s);
            const held = p < 0 ? 1 - SQUEEZE * Math.tanh(-p / 0.02) : 1, k = Math.max(p, 0);
            const size = lerp(whole, rest.w, k) * held / rest.w, cx = swing(c.x, rest.x, s.x), cy = swing(c.y, rest.y, s.y);
            // In flight it lies on whole pixels itself: Chrome rounds a scaled box in ways of its own.
            const w = grid(lerp(c.w, rest.w, k) * held / size), h = grid(lerp(c.h, rest.h, k) * held / size), x = grid(rest.x - w / 2), y = grid(rest.y - h / 2);
            Object.assign(frame.style, { position: 'fixed', left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px', maxWidth: 'none', aspectRatio: 'auto' });
            shot.style.inset = `${(h - rest.h) / 2}px ${(w - rest.w) / 2}px`;
            frame.style.transform = `translate(${(cx - x - w / 2).toFixed(3)}px, ${(cy - y - h / 2).toFixed(3)}px) scale(${size.toFixed(6)})`;
            const corner = lerp(round, rest.round, on) / size;
            s.seen = { x: cx, y: cy, w: w * size, h: h * size, round: corner * size };
            frame.style.borderRadius = corner.toFixed(2) + 'px';
            crop.style.setProperty('--g2', corner.toFixed(2) + 'px');
            if (s.full) s.full.style.opacity = clamp(p / SAME).toFixed(3);
            if (s.caption) {
                s.caption.style.transform = `scale(${(w / s.card.offsetWidth).toFixed(4)})`;
                s.caption.style.opacity = clamp(1 - p / CAPTION).toFixed(3);
            }
        }
        lb.style.setProperty('--scrim', s.near ? '1' : on.toFixed(3));
        // Behind it in fullscreen it is black.
        if (s.near) lb.style.setProperty('--full', (s.black ? on : 1 - on).toFixed(3));
        lb.style.setProperty('--ui', clamp((p - UI) / (1 - UI)).toFixed(3));
    }

    function end(s) {
        if (s.raf) LiquidMotion.unframe(s.raf);
        const { lb, frame, crop, shot, up, done } = s;
        st = null;
        lb.classList.remove('is-flying');
        for (const k of ['position', 'left', 'top', 'width', 'height', 'maxWidth', 'aspectRatio', 'transform', 'borderRadius', 'opacity']) frame.style[k] = '';
        shot.style.inset = '';
        crop.style.removeProperty('--g2');
        lb.style.removeProperty('--scrim');
        lb.style.removeProperty('--ui');
        lb.style.removeProperty('--full');
        if (s.full) s.full.style.transition = '';
        if (s.caption) s.caption.remove();
        if (!up) leave(null);
        if (done) done(up);
    }

    return {
        // The viewer is laid out with the picture in it. `done(true)` when it has arrived.
        open(lb, card, done) {
            // Clicked again while it went back: it turns round where it is.
            if (st && (st.lb !== lb || st.card !== card)) { st.up = false; end(st); }
            const s = st || begin(lb, card, 0);
            s.up = true;
            s.done = done || null;
            if (s.full) { s.full.style.transition = ''; s.full = null; }     // the sharp picture fades in anew
            // The caption of a card that is pointed at goes along for a moment.
            const text = !s.plain && !s.caption && s.p === 0 && card.querySelector('.capture-overlay');
            if (text && text.offsetWidth) {
                s.caption = document.createElement('div');
                s.caption.className = 'lightbox-caption';
                Object.assign(s.caption.style, { width: card.offsetWidth + 'px', height: card.offsetHeight + 'px' });
                const t = s.caption.appendChild(text.cloneNode(true));
                Object.assign(t.style, { display: 'flex', opacity: getComputedStyle(text).opacity, transition: 'none' });
                s.crop.append(s.caption);
            }
            leave(card);
            draw(s);
            go(s);
        },
        // `from`: where it is, if fullscreen has just ended.
        close(lb, card, done, from) {
            if (st && st.near) { from = from || st.seen; end(st); }
            const s = st && st.lb === lb ? st : begin(lb, card, 1, from);
            s.up = false;
            s.done = done || null;
            // Under the full image, unseen: the one the card shows.
            const full = shotImg(s), own = !s.plain && s.card.querySelector('img');
            if (own && full.style.opacity === '1') {
                s.full = full;
                full.style.transition = 'none';
                s.shot.style.backgroundImage = `url("${own.currentSrc || own.src}")`;
            }
            draw(s);
            go(s);
        },
        // Fullscreen has begun or ended (`on`): from where it was, in today's coordinates, to its place now.
        // Returns that place. `done` when it lies still: the original that comes then is four times the pixels.
        full(lb, from, on, done) {
            if (st) end(st);
            const s = begin(lb, null, 0, null, from);
            s.black = on;
            s.hold = { calm: 0 };
            s.done = done || null;
            if (s.plain) end(s); else { draw(s); go(s); }
            return s.rest;
        },
        place,
        // Another picture is in the viewer: it will go back to its own card, so that one is in sight.
        step(card) {
            if (st) end(st);
            leave(card);
            if (!card || !card.isConnected || !card.offsetWidth) return;
            const r = card.getBoundingClientRect();
            if (r.top < 80 || r.bottom > innerHeight - 20) card.scrollIntoView({ block: 'center', behavior: 'instant' });
        },
        // Gone at once.
        stop() {
            if (st) { st.up = false; st.done = null; end(st); }
            leave(null);
        },
    };
})();
