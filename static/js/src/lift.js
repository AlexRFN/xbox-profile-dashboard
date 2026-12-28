// === lift.js ===
// Right-click (or a long press) on a game or a capture, as on iOS 27: it lifts off the page, the
// page dims, and its menu grows out of it. Closing, the menu runs back in and the card catches it.
// It is the real card, not a copy: the dim around it has a hole in its shape (.lift-dim), so its
// glass, its cover's light and its place are what they were.
// Shift leaves the browser's own menu. Tests run the real motion (tests/test_lift.py).
// globals: Lift (open, close, stop)

const Lift = (() => {
    // From recordings of iOS 27: springs in rad/s and damping, times in s.
    const OPEN = { w: 17, z: 0.76 }, CLOSE = { w: 18, z: 0.86 };
    const LIFT = 0.126, LARGER = 0.038, SMALL = 0.25, GONE = 0.2, DIM_IN = 0.11, DIM_OUT = 0.28, SHADOW_OUT = 0.145, OVER = 0.48;
    const GAP = 14, EDGE = 12, CATCH = 35;
    const clamp = (v, a = 0, b = 1) => Math.min(Math.max(v, a), b);
    const out3 = (t) => 1 - Math.pow(1 - clamp(t), 3);
    // Two springs from 0 to 1, one behind the other: a push that comes and goes (peak at 0.18s).
    const wave = (t, w, z) => { const d = w * Math.sqrt(1 - z * z); return 1 - Math.exp(-z * w * t) * (Math.cos(d * t) + z * w / d * Math.sin(d * t)); };
    const nudge = (t) => clamp(wave(t, 17, 0.7) - (1 - Math.exp(-18 * t) * (1 + 18 * t)), 0, 0.2);

    const icon = (d) => `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
    const OPENS = icon('<path d="M7 17L17 7M9 7h8v8"/>'), SAVES = icon('<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>'), CHECK = icon('<path d="M20 6L9 17l-5-5"/>');
    const STATUS = [['playing', 'Playing', '#34d399'], ['backlog', 'Backlog', '#60a5fa'], ['finished', 'Finished', '#a78bfa'], ['dropped', 'Dropped', '#f87171'], ['unset', 'No status', 'transparent']];     // labels.css
    let st = null;

    // What can be lifted, and what its menu offers.
    function subject(target) {
        const shot = target.closest('.capture-card');
        if (shot) return document.body.classList.contains('select-mode') ? null : { el: shot, items: [
            { icon: OPENS, text: 'Open', act: () => openLightboxFromCard(shot) },
            { icon: SAVES, text: 'Download', act: () => _downloadCapture(shot.dataset.full, _captureFilename(shot.dataset.game, shot.dataset.date)) },
        ] };
        const el = target.closest('.lib-grid-card, .game-row[data-href]');
        if (!el) return null;
        const id = (el.dataset.href || el.getAttribute('href')).split('/').pop(), pill = el.querySelector('.status-pill');
        const now = (pill || el).dataset.status || 'unset', name = el.querySelector('.game-name, .lib-grid-name')?.textContent.trim();
        const set = (to, label) => {
            if (to === now) return;
            const show = (s) => {
                (pill || el).dataset.status = s;
                if (!pill) return;
                statusCycle.forEach((x) => pill.classList.remove(`status-pill-${x}`));
                pill.classList.add(`status-pill-${s}`);
                pill.setAttribute('onclick', `cycleStatus(event, '${id}', '${s}')`);
                Morph.label(pill, statusLabels[s]);
            };
            show(to);
            _putTracking(id, { status: to }).then(() => { if (!pill) showToast(`${name}: ${label}`, 'success'); })
                .catch(() => { show(now); showToast('Failed to update status', true); });
        };
        return { el, items: [
            { icon: OPENS, text: 'Open', act: () => (el.querySelector('a.game-name') || el).click() }, null,
            ...STATUS.map(([s, text, hue]) => ({ hue, text, on: s === now, act: () => set(s, text) })),
        ] };
    }

    // `on`: the rehearsal's stage (rehearse.js), which takes neither the focus nor the scrolling.
    function open(sub, at, on) {
        if (st) return;
        const { el, items } = sub, r = el.getBoundingClientRect(), wrap = document.createElement('div');
        wrap.className = 'lift';
        const dim = wrap.appendChild(document.createElement('div')), menu = wrap.appendChild(document.createElement('div'));
        dim.className = 'lift-dim';
        menu.className = 'fmenu lift-menu is-open';
        menu.setAttribute('role', 'menu');
        menu.tabIndex = -1;
        menu.innerHTML = items.map((it, i) => (it ? `<div class="fmenu-item" role="menuitem" tabindex="-1" data-i="${i}">${it.hue
            ? `<span class="lift-dot" style="--dot:${it.hue}"></span>` : `<span class="lift-ico">${it.icon}</span>`}<span class="fmenu-label"></span>${it.on ? `<span class="lift-ico lift-on">${CHECK}</span>` : ''}</div>`
            : '<div class="fmenu-sep"></div>')).join('');
        menu.querySelectorAll('.fmenu-item').forEach((m) => { m.querySelector('.fmenu-label').textContent = items[m.dataset.i].text; });
        (on || document.body).append(wrap);

        // Beside a card, under (or over) a row; always whole on the screen.
        const W = menu.offsetWidth, H = menu.offsetHeight, wide = r.width > innerWidth * 0.5;
        const d = devicePixelRatio || 1, px = (v) => Math.round(v * d) / d + 0.02;
        let x, y, side;
        if (wide) {
            side = r.bottom + GAP + H < innerHeight - EDGE ? [0, 1] : [0, -1];
            x = clamp(at.x - W / 2, EDGE, innerWidth - W - EDGE);
            y = side[1] > 0 ? r.bottom + GAP : r.top - GAP - H;
        } else {
            side = r.right + GAP + W < innerWidth - EDGE ? [1, 0] : [-1, 0];
            x = side[0] > 0 ? r.right + GAP : r.left - GAP - W;
            y = clamp(r.top, EDGE, innerHeight - H - EDGE);
        }
        Object.assign(menu.style, { left: px(x) + 'px', top: px(Math.max(y, EDGE)) + 'px' });
        const from = wide ? [clamp(at.x - x, 0, W), side[1] > 0 ? 0 : H] : [side[0] > 0 ? 0 : W, clamp(at.y - y, 0, H)];
        menu.style.transformOrigin = from.map((v) => v.toFixed(1) + 'px').join(' ');

        let lens = null;
        if (LiquidGlass.supported) { menu.setAttribute('data-liquid', 'panel'); lens = LiquidGlass.attach(menu, 'panel'); lens.follow(true); }
        // As it is under the pointer, whatever the pointer does next.
        const was = el.getAttribute('style');
        Object.assign(el.style, { transform: getComputedStyle(el).transform, transition: 'none' });
        el.classList.add('is-lifted');
        dim.style.borderRadius = getComputedStyle(el).borderTopLeftRadius;
        if (window.trackGlassMotion) trackGlassMotion(el, true);
        if (window.lenis && !on) lenis.stop();
        const s = st = { el, was, items, on, back: on ? null : document.activeElement, turn: 0, seen: null, wrap, dim, menu, side, lens, t: 0, r: 0, v: 0, up: true, raf: 0, last: 0, still: LiquidMotion.reduced() };
        draw(s);
        go(s);
        if (!on) menu.focus({ preventScroll: true });
    }
    const go = (s) => { if (!s.raf) s.raf = LiquidMotion.frame(s.wrap, (t) => tick(s, t)); };
    function close() {
        if (!st || !st.up) return;
        Object.assign(st, { up: false, t: 0, r0: st.r });
        if (window.trackGlassMotion) trackGlassMotion(st.el, true);
        go(st);
    }
    // Open again, half way through closing: it goes on from what is seen.
    function turn() { Object.assign(st, { up: true, t: LIFT, turn: 1, from: st.seen }); }

    function tick(s, now) {
        s.raf = 0;
        const dt = Math.min(s.last ? (now - s.last) / 1000 : 1 / 60, 0.05), n = Math.ceil(dt / 0.004);
        s.last = now;
        s.t += dt;
        s.turn *= Math.exp(-dt / 0.05);
        // The menu waits until the card is off the page.
        if (!s.up || s.t > LIFT) for (let i = 0; i < n; i++) {
            const p = s.up ? OPEN : CLOSE;
            s.v += (p.w * p.w * ((s.up ? 1 : 0) - s.r) - 2 * p.z * p.w * s.v) * dt / n;
            s.r += s.v * dt / n;
        }
        if (s.still) { s.r = s.up ? 1 : 0; s.t = 9; }
        if (s.up && s.t > LIFT + 0.5 && Math.abs(s.r - 1) < 0.0005 && Math.abs(s.v) < 0.01) {
            s.r = 1;
            s.v = s.last = 0;
            draw(s);
            if (window.trackGlassMotion) trackGlassMotion(s.el, false);
            return;
        }
        if (!s.up && s.t > OVER) { end(s); return; }
        draw(s);
        go(s);
    }
    function draw(s) {
        const { el, menu, side } = s, m = clamp(s.r);
        let scale, shadow, dim, glass, ink, size, dx = 0, dy = 0;
        if (s.up) {
            scale = s.t < LIFT ? 1 + LARGER * out3(s.t / LIFT) : 1 + LARGER * (1 - m);
            shadow = out3(s.t / LIFT);
            dim = out3((s.t - LIFT) / DIM_IN);
            size = SMALL + (1 - SMALL) * s.r;
            glass = clamp(s.r * 2.2);
            ink = clamp(s.r);
        } else {
            const n = nudge(s.t);
            scale = 1 + LARGER * (1 - clamp(s.r0)) * (1 - clamp(s.t / 0.15)) - 0.09 * n;
            [dx, dy] = side.map((v) => -v * CATCH * n);
            shadow = Math.pow(1 - clamp(s.t / SHADOW_OUT), 2);
            dim = clamp(1 - s.t / DIM_OUT) * clamp(s.r0 * 2);
            size = GONE + (1 - GONE) * s.r;
            glass = clamp(s.r / 0.65);
            ink = clamp(s.r);
        }
        if (s.turn > 0.01) [scale, dx, dy, shadow, dim] = [scale, dx, dy, shadow, dim].map((v, i) => v + (s.from[i] - v) * s.turn);
        s.seen = [scale, dx, dy, shadow, dim];
        el.style.scale = scale.toFixed(4);
        el.style.translate = `${dx.toFixed(2)}px ${dy.toFixed(2)}px`;
        const b = el.getBoundingClientRect();
        Object.assign(s.dim.style, { left: b.left + 'px', top: b.top + 'px', width: b.width + 'px', height: b.height + 'px' });
        s.dim.style.setProperty('--dim', dim.toFixed(3));
        s.dim.style.setProperty('--lifted', shadow.toFixed(3));
        const rest = s.up && s.r === 1;
        menu.classList.toggle('forming', !rest);
        menu.style.setProperty('--formed', glass.toFixed(3));
        menu.style.setProperty('--ink', ink.toFixed(3));
        const soft = 6 * (1 - ink);
        menu.style.setProperty('--soft', soft > 0.7 ? `blur(${soft.toFixed(2)}px)` : 'none');
        menu.style.transform = rest ? 'translate(0px)' : `scale(${Math.max(size, 0.05).toFixed(4)})`;
        if (s.lens) { s.lens.form(glass); s.lens.follow(true); }
    }
    function end(s) {
        if (s.raf) LiquidMotion.unframe(s.raf);
        st = null;
        const { el } = s, moved = el.style.transform;
        el.classList.remove('is-lifted');
        if (s.was === null) el.removeAttribute('style'); else el.setAttribute('style', s.was);
        // Back from where the pointer had it, on its own transition.
        if (moved && moved !== 'none' && !el.matches(':hover')) el.animate([{ transform: moved }, { transform: 'none' }], { duration: 220, easing: 'ease-out' });
        if (window.trackGlassMotion) trackGlassMotion(el, false);
        if (s.lens) s.lens.destroy();
        s.wrap.remove();
        if (s.on) return;
        if (window.lenis) lenis.start();
        if (s.back && s.back.isConnected && s.back !== document.body) s.back.focus({ preventScroll: true });
    }
    const stop = () => { if (st) end(st); };

    // The pointer and the arrow keys light up the same row.
    const rows = () => [...st.menu.querySelectorAll('.fmenu-item')];
    function light(row) { for (const r of rows()) r.classList.toggle('is-active', r === row); if (row) row.focus({ preventScroll: true }); }
    function pick(row) {
        const i = +row.dataset.i, { act } = st.items[i];
        close();
        setTimeout(act, i ? 0 : 180);       // what is opened comes when the page is itself again
    }

    document.addEventListener('contextmenu', (e) => {
        if (st && st.up) { e.preventDefault(); close(); return; }
        if (e.shiftKey) return;                 // the browser's own menu
        // (Still closing, its layer lies over the page.)
        const under = document.elementsFromPoint(e.clientX, e.clientY).find((n) => !n.closest('.lift')), sub = under && subject(under);
        if (!sub) return;
        e.preventDefault();
        if (st && st.el === sub.el) { turn(); return; }
        stop();
        open(sub, { x: e.clientX, y: e.clientY });
    });
    document.addEventListener('click', (e) => {
        if (!st || !e.isTrusted) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        const row = st.up && e.target.closest('.lift-menu .fmenu-item');
        if (row) pick(row); else close();
    }, true);
    document.addEventListener('pointermove', (e) => {
        if (!st || !st.up || st.on) return;
        const row = e.target.closest?.('.lift-menu .fmenu-item');
        if (row !== st.menu.querySelector('.is-active')) light(row || null);
    }, { passive: true });
    document.addEventListener('keydown', (e) => {
        if (!st || st.on) return;
        const all = rows(), at = all.findIndex((r) => r.classList.contains('is-active')), n = all.length;
        const to = { ArrowDown: (at + 1) % n, ArrowUp: (at < 0 ? n : at + n) - 1, Home: 0, End: n - 1 }[e.key];
        if (to !== undefined) light(all[to % n]);
        else if ((e.key === 'Enter' || e.key === ' ') && at >= 0) pick(all[at]);
        else if (['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return;
        else close();
        e.preventDefault();
        e.stopImmediatePropagation();
    }, true);
    window.addEventListener('wheel', () => close(), { passive: true });
    window.addEventListener('blur', () => close());
    window.addEventListener('resize', () => close());
    return { open, close, stop };
})();
window.Lift = Lift;
