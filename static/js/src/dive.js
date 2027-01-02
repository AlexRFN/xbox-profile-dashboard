// === dive.js ===
// Into a game and out again, as iOS opens an app. The card or row that was clicked grows into the
// panel at the top of the game's page, and on Back it goes into its place again, on the page as it
// was left: same scroll position, same rows loaded.
//
// What flies is that panel itself (.game-hero): it starts at the size of the card, with its cover
// where the card's was, and is put into the page when it lies still. Nothing is swapped on the way,
// so nothing can pop. Its cover and text are one layout, scaled around the cover. The page behind
// it is changed while it flies (nav.js); it comes towards you and goes, as if you moved into it.
// Springs carry it, so a turn half way keeps its speed: one for its size, one each for sideways and
// up and down. Whatever shows no picture of the game, or nothing in sight, opens as pages do.
//
// The page left behind is kept: its elements, not a copy (keep, back). One page, until another game
// is opened, or a sync has new numbers (forget).
// Tests run the real motion (tests/test_dive.py).
// globals: Dive (open, turn, back, leaving, pieces, parts, arrived, entered, show, still, align, stop, forget, holds, patch, renew, then, busy)

const Dive = (() => {
    const PAST = 14;                // px it runs past its place or its size at most
    // All of it gives as one, glass and what is on it: a share of its size, growing as it comes in and shrinking as it goes
    // back. That is a soft spring of its own (GIVE), drawn along by the speed of the flight: it swells while the panel still
    // flies and dies down with it. As a bounce past the end it was a second movement after the first: the cover drifted to
    // its place and was then pushed.
    const GIVE = { w: 13, z: 0.9 }, TOP = 3.7;     // and what it comes to in a whole flight
    const GROWS = 0.032, SHRINKS = 0.068;
    const DEEP = 390, EASE = 0.012; // px, and of the way: past its end what comes from far goes on as fast as it arrives, then as if from here
    // ms until the page behind it is changed. Sooner, that fell in its fastest frames, and a late one is seen by how far it
    // leaps: at 110, half as much again. Going back there is less to change.
    const SWAP = 210, SWAP_BACK = 160;
    const LEAVE = 200;              // ms the old one takes to go: nearly all of it before the panel's text comes, which would lie over it
    const NEARER = 1.05;            // the page behind comes this much nearer as you go in
    const FACE = 0.3, TEXT = [0.3, 0.8];    // of the way: what was on the card has gone; the panel's text comes in
    const CALM = 500;               // px/s of its fastest part: a late frame is no longer seen
    const LAST = 0.03;              // s in which the last pixel goes
    const EVEN = { w: 22, z: 1 };   // the spring on which it makes up for an end that was moved (glide): off gently, or it was a hop
    const KEEP = 60 * 60 * 1000;    // ms a page is kept
    const clamp = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
    const lerp = (a, b, t) => a + (b - a) * t;
    // The renderer gives a glow a soft curve of its own (glass-light.js washOf). Undone here, what is seen of a
    // light grows as evenly as the panel: with a curve on a curve it went out in two frames.
    const unsoft = (v) => 0.5 - Math.sin(Math.asin(1 - 2 * clamp(v)) / 3);
    const soft = (t) => { const v = clamp(t); return v * v * (3 - 2 * v); };
    // From a to b, and softly held back beyond them: at first with the speed it has there.
    function swing(a, b, t, hard = 1, past = PAST) {
        const over = t < 0 ? t : t > 1 ? t - 1 : 0, way = b - a, as = Math.max(-DEEP, Math.min(DEEP, way)) * hard, still = EASE / (EASE + Math.abs(over));
        return lerp(a, b, clamp(t)) + past * hard * Math.tanh((as + (way - as) * still) * over / (past * hard));
    }
    // The glass of a row is a little brighter than a panel's (glass-core.js TIER_VALUES).
    const blend = (a, b, t) => Object.fromEntries(Object.keys(a).map((k) => [k, typeof a[k] === 'number' ? lerp(a[k], b[k], t) : a[k]]));
    let st = null, left = null, kept = null, last = null, after = [];

    // ---- where from -------------------------------------------------------------
    // Rows open through a link made for the moment (startSpaNav): what was really clicked is this.
    document.addEventListener('click', (e) => { if (e.target.getClientRects().length) last = e.target; }, true);
    // The press comes ~80ms before the click: the game's page is asked for, and this one becomes a layer.
    document.addEventListener('pointerdown', (e) => {
        const at = !e.button && e.target.closest && (e.target.closest('.game-row[data-href]') || e.target.closest('[hx-get^="/game/"]'));
        if (!at || e.target.closest('button, select') || LiquidMotion.reduced()) return;
        const main = _getMain();
        prefetchPage(at.dataset.href || at.getAttribute('hx-get'));
        main.classList.add('is-behind');
        setTimeout(() => { if (!scene && !st) main.classList.remove('is-behind'); }, 900);
    }, { capture: true, passive: true });
    document.addEventListener('keydown', () => { last = document.activeElement; }, true);

    const seen = (r) => r.width > 0 && r.bottom > 0 && r.top < innerHeight;
    // The picture's address at Xbox: the same one comes in several sizes (helpers.py thumb).
    function pictureOf(img) {
        const u = new URL(img.getAttribute('src') || '', location.href);
        return u.searchParams.get('u') || u.href;
    }
    function cardFor(el, path) {
        const hit = el.getClientRects().length ? el : last;
        if (!hit || !hit.closest) return null;
        const card = hit.closest('.game-row') || hit.closest('[hx-get^="/game/"]');
        return card && (card.dataset.href || card.getAttribute('hx-get')) === path && seen(card.getBoundingClientRect()) ? card : null;
    }
    const isGlass = (el) => !!window.__glassCore && document.documentElement.classList.contains('glass-refract') && el.matches(__glassCore.GLASS_SEL);
    // What grows, out of the link that was clicked: { card, img, same }. A card of glass, with whatever
    // picture is on it; or a picture of the game by itself. `same`: it shows the cover (`shot`).
    function sourceOf(link, shot) {
        const all = [...link.querySelectorAll('img')], fits = (i) => pictureOf(i) === pictureOf(shot) && Math.abs(i.offsetWidth - i.offsetHeight) <= 2 && seen(i.getBoundingClientRect());
        // The link may lie over its card, or have the card in it.
        const card = isGlass(link) ? link : (__glassCore && link.querySelector(__glassCore.GLASS_SEL)) || link.closest('.timeline-event-card') || (!all.length && link.closest('article')) || null;
        if (card && isGlass(card)) {
            const on = [...card.querySelectorAll('img')], img = on.find(fits) || on.find((i) => Math.min(i.offsetWidth, i.offsetHeight) >= 24);
            if (img) return { card, img, same: fits(img) };
        }
        const img = all.find(fits), other = all.find((i) => Math.min(i.offsetWidth, i.offsetHeight) >= 24 && seen(i.getBoundingClientRect()));
        // Another picture, of an achievement, or the star it has instead: that one grows, and fades into the game's.
        return img ? { card: link, img, same: true } : other ? { card: other, img: other, same: false } : null;
    }
    // Where the layout has it in the window, whatever it is doing at the moment.
    function topOf(el) {
        let top = -scrollY;
        for (let at = el; at; at = at.offsetParent) top += at.offsetTop;
        return top;
    }
    function roundOf(img) {
        const own = getComputedStyle(img), cut = /^([\d.]+)px$/.exec(own.getPropertyValue('--g2').trim());     // corners.css
        return cut ? +cut[1] : parseFloat(own.borderTopLeftRadius) || parseFloat(getComputedStyle(img.parentElement).borderTopLeftRadius) || 0;
    }
    // The card as it lies there: its glass, if it has any, and its picture in it.
    // `rest`: where it will lie once the page behind has stopped zooming. Followed as it was seen, its place ran away from
    // the panel while that came down on it, and the icon was thrown 3px aside in one frame.
    function placeOf(card, img, rest) {
        const glass = isGlass(card), z0 = (rest && scene && scene.zoom) || 1;
        const m = z0 === 1 ? null : scene.main.getBoundingClientRect(), box = (el) => {
            const b = el.getBoundingClientRect();
            if (!m) return b;
            const x = m.left + scene.o[0] * z0, y = m.top + scene.o[1] * z0;
            return new DOMRect(x + (b.left - x) / z0, y + (b.top - y) / z0, b.width / z0, b.height / z0);
        };
        const i = box(img), r = glass ? box(card) : i, corner = roundOf(img) * (i.width / (img.offsetWidth || i.width));
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, round: glass ? (parseFloat(getComputedStyle(card).borderTopLeftRadius) || 0) * r.width / (card.offsetWidth || r.width) : corner,
            tier: glass ? __glassCore.getTierValues(__glassCore.getTierName(card)) : null, px: i.left + i.width / 2 - r.left - r.width / 2, py: i.top + i.height / 2 - r.top - r.height / 2, size: Math.min(i.width, i.height), corner, glass,
            // All of the card goes: glass, or a cover that is nothing but its picture (and what is written on it).
            whole: glass || (Math.abs(card.offsetWidth - img.offsetWidth) < 3 && Math.abs(card.offsetHeight - img.offsetHeight) < 3) };
    }
    // What carries the light at a picture's edge (corners.css). It is hidden and scaled with its picture: where there is
    // none under it, that light is a white line.
    const FRAME = '.pic, .lib-grid-art, .tw-cover, .pc-cover, .showcase-icon, .ach-grid-icon-wrap';
    // Its slot is empty while it is away.
    function slot(c, empty) {
        if (!c) return;
        const el = c.at.whole ? c.card : c.img;
        (el.closest(FRAME) || el).style.visibility = empty ? 'hidden' : '';
        if (c.at.glass) { if (empty) c.card._glassFade = 0; else delete c.card._glassFade; }
        if (window.invalidateGlassRects) invalidateGlassRects();
    }

    // Chrome puts text on whole pixels of the screen, and a moving layer on none: at its place the panel's
    // text jumped by the fraction it stands at. So the layer rests on whole pixels, and the fraction is in it.
    // Layout counts in 64ths of a pixel and cuts off the rest: a measured size came out one too small.
    const px = (v) => (v + 0.003).toFixed(4) + 'px';
    const rest = (v) => { const d = devicePixelRatio || 1; return (v * d - Math.floor(v * d + 0.001)) / d; };

    // What is on the card goes along and fades: its name, its progress, its badge, and its picture,
    // over the page's larger one, so that both ends are drawn as the card is. A copy, which looks as the
    // card does while it is pointed at.
    function faceOf(c) {
        if (!c.at.whole) return null;
        const { card, img } = c, face = document.createElement('div');
        let copy = card.cloneNode(true);
        const all = [card, ...card.querySelectorAll('*')], its = [copy, ...copy.querySelectorAll('*')], looks = all.map((el) => { const v = getComputedStyle(el); return [v.color, v.textShadow, v.opacity, v.transform, v.translate, v.scale]; });
        its.forEach((el, i) => {
            for (const a of [...el.attributes]) if (a.name === 'id' || a.name === 'href' || a.name.startsWith('hx-') || a.name === 'onclick') el.removeAttribute(a.name);
            el.classList.remove(...[...el.classList].filter((n) => /^(anim-|animate-in|reveal-)/.test(n)));     // it makes no entrance
            // (Its picture is larger while the card is pointed at, hover.js: without that it shrank as it took off.)
            [el.style.color, el.style.textShadow, el.style.opacity, el.style.transform, el.style.translate, el.style.scale] = looks[i];
            el.style.transition = 'none';
        });
        const v = getComputedStyle(card), w = parseFloat(v.width), h = parseFloat(v.height);
        // What its place in the page gives it, and the copy's does not. (Never narrower than it is: as the panel gives, it is
        // smaller than a picture for a moment, which was squeezed to it, and the game's cover stood out beside it.)
        for (const k of ['display', 'flexDirection', 'justifyContent', 'alignItems', 'gap', 'padding', 'fontSize', 'textAlign']) copy.style[k] = v[k];
        Object.assign(copy.style, { visibility: '', transform: 'none', opacity: 1, translate: 'none', scale: 'none', margin: 0, width: px(w), maxWidth: 'none', height: px(h), background: 'none', boxShadow: 'none', border: '0 solid transparent', borderWidth: v.borderWidth });
        let own = 1;
        if (card.matches('tr')) {
            // Shrunk near the edge of the window as the row itself is, or Chrome puts the two on other whole pixels.
            own = card.__edgeScaleQ || 1;
            copy.style.transform = `scale(${own})`;
            copy.style.gridTemplateColumns = v.gridTemplateColumns;
            copy.style.gap = v.gap;
            const table = document.createElement('table');
            table.className = 'game-table';
            table.appendChild(document.createElement('tbody')).append(copy);
            copy = table;
            face.className = 'grid-rows';
        }
        face.classList.add('dive-face');
        // The panel has lighter greens and greys of its own (overhaul.css): the card keeps its.
        for (const k of v) if (k.startsWith('--')) face.style.setProperty(k, v.getPropertyValue(k));
        face.setAttribute('aria-hidden', 'true');       // no glass of its own (glass-webgpu.js cacheElements)
        // The first of a row may look different from the others (profilecharts.css): it is only the first if the card was.
        if (card.previousElementSibling) face.append(document.createElement('i'));
        face.append(copy);
        // Its picture's middle and size in it, at its own scale.
        const r = card.getBoundingClientRect(), i = img.getBoundingClientRect(), z = r.width / w / own, fx = rest(r.left + r.width / 2 - w / 2), fy = rest(r.top + r.height / 2 - h / 2);
        face.style.padding = `${px(fy)} 0 0 ${px(fx)}`;
        const frame = img.closest(FRAME) || img;
        Object.assign(face, { pic: frame === card ? null : its[all.indexOf(frame)], ix: (i.left + i.width / 2 - r.left - r.width / 2) / z + w / 2 + fx, iy: (i.top + i.height / 2 - r.top - r.height / 2) / z + h / 2 + fy, size: Math.min(i.width, i.height) / z });
        return face;
    }
    function wear(s, face) {
        if (s.face) s.face.remove();
        s.face = face;
        if (face) s.hero.append(face);
    }

    // ---- where to ---------------------------------------------------------------
    // The panel laid out in `box`, as shares of nothing: px from its own corner.
    function layout(hero) {
        const h = hero.getBoundingClientRect(), g = hero.querySelector('.game-hero-grid').getBoundingClientRect(), i = hero.querySelector('.hero-image').getBoundingClientRect();
        return { left: h.left, top: h.top, w: h.width, h: h.height, round: parseFloat(getComputedStyle(hero).borderTopLeftRadius) || 0,
            gx: g.left - h.left, gy: g.top - h.top, gw: g.width, gh: g.height, cx: i.left + i.width / 2 - h.left, cy: i.top + i.height / 2 - h.top, size: i.width, corner: roundOf(hero.querySelector('.hero-image')) };
    }
    // Where the new page will have it, before that page is there: its top, laid out unseen.
    function ahead(content, hero) {
        const main = _getMain(), cs = getComputedStyle(main), m = main.getBoundingClientRect(), num = (k) => parseFloat(cs[k]) || 0;
        const probe = document.createElement('div'), top = content.querySelector('.game-topline');
        probe.style.cssText = `position:absolute;visibility:hidden;left:0;top:0;width:${m.width - num('paddingLeft') - num('paddingRight') - num('borderLeftWidth') - num('borderRightWidth')}px`;
        if (top) probe.append(top.cloneNode(true));
        probe.append(hero);
        main.append(probe);
        const p = probe.getBoundingClientRect(), to = layout(hero);
        const margins = getComputedStyle(hero), space = document.createElement('div');
        // Its place in the page until it lands. The background takes its colours from there as well.
        space.style.cssText = `height:${to.h}px;margin:${margins.marginTop} 0 ${margins.marginBottom}`;
        if (hero.dataset.flowArt) space.dataset.flowArt = hero.dataset.flowArt;
        probe.remove();
        to.left += m.left + num('paddingLeft') - p.left;
        to.top += m.top + scrollY + num('paddingTop') - p.top;
        return { to, space };
    }

    // ---- the flight ---------------------------------------------------------------
    // `at`: 0 in its card, 1 in the page.
    function dress(hero, c, to, space, at) {
        const layer = document.createElement('div');
        layer.className = 'dive';
        space = space || document.createElement('div');
        hero.classList.add('animate-in', 'is-diving');
        hero.style.transition = 'none';
        const s = { hero, c, to, space, layer, p: at, x: at, y: at, give: 0, giving: 0, melt: {}, v: { size: 0, x: 0, y: 0 }, up: !at, off: {}, move: null, far: null, parts: [], last: 0, beat: 1 / 60, near: 1, speed: Infinity, scroll: 0, entered: false,
            grid: hero.querySelector('.game-hero-grid'), wrap: hero.querySelector('.hero-image-wrap'), shot: hero.querySelector('.hero-image'), fill: hero.querySelector('.meter > i'), text: hero.querySelectorAll('.game-hero-info, .game-hero-stats') };
        s.wrapStyle = s.wrap.getAttribute('style');
        s.tier = c.at.tier && __glassCore.getTierValues(__glassCore.getTierName(hero));
        s.fx = rest(to.left + to.gx);
        s.fy = rest(to.top + to.gy);
        Object.assign(s.grid.style, { left: '0', top: '0', boxSizing: 'content-box', padding: `${px(s.fy)} 0 0 ${px(s.fx)}`, width: px(to.gw), height: px(to.gh) });
        // Until its own, larger picture is there, the card's.
        if (c.same) s.wrap.style.backgroundImage = `url("${c.img.currentSrc || c.img.src}")`;
        if (!s.shot.complete) { s.shot.style.opacity = '0'; s.shot.addEventListener('load', () => { s.shot.style.opacity = ''; }, { once: true }); }
        // The glass is lit by the cover from the start, if the card's was (glass-light.js).
        hero._lightOn = c.lit;
        layer.append(hero);
        wear(s, c.face);
        return s;
    }
    function begin(hero, c, to, space, at) {
        Watch.note(`flight ${at ? 'back' : 'in'}`);
        const s = st = dress(hero, c, to, space, at);
        document.body.append(s.layer);
        draw(s);
        if (window.trackGlassMotion) trackGlassMotion(hero, true);
        if (window.invalidateGlassStatics) invalidateGlassStatics(hero);
        if (window.updateGlassPanelsNow) updateGlassPanelsNow();
        // In the page's frame loop, just before the glass is drawn (_shell_main_close.html).
        s.move = (t) => tick(s, t);
        glassMovers.add(s.move);
        wakeFrames();
        return s;
    }

    function tick(s, now) {
        // (What is written on it is scaled around the cover: at the far end of a row that is 20 times as much.)
        s.far = s.far || { size: Math.max(DEEP * 1.5, Math.abs(s.to.w - s.c.at.w), Math.abs(s.to.h - s.c.at.h), Math.abs(s.to.size / s.c.at.size - 1) * s.c.at.w, Math.abs(s.c.at.size / s.to.size - 1) * s.to.w), x: Math.max(1, Math.abs(s.to.left + s.to.cx - s.c.at.x - s.c.at.px)), y: Math.max(1, Math.abs(s.to.top + s.to.cy - s.c.at.y - s.c.at.py)) };
        // A late frame is not made up for in one step: it leapt by twice as much. It goes on from where it was seen, a
        // little later; a screen or a computer that is slow all the time still gets all of its time.
        const dt = Motion.beat(s, now, true), to = s.up ? 1 : 0;
        for (const o of Object.values(s.off)) Motion.step(o, 'x', 'v', 0, EVEN, dt);
        // Its slot is where it is now: a row may shrink near the edge of the window, or make room.
        if (!s.up && s.entered && s.c.card.isConnected) {
            const track = () => { s.c.at = placeOf(s.c.card, s.c.img, true); };
            if (s.live) track(); else glide(s, track);
            s.live = true;
        }
        let speed0;
        const run = (at, name) => {
            [s[at], s.v[name]] = Motion.at(s[at], s.v[name], to, (s.up ? Motion.OPEN : Motion.CLOSE)[name], dt);
            const off = Math.abs(s[at] - to) * s.far[name], speed = Math.abs(s.v[name]) * s.far[name];
            s.near = Math.max(s.near, off);
            speed0 = Math.max(speed0, speed);
            // The last pixels melt away, from the speed it has: at one of their own they began with a hop.
            const home = (to - s[at]) * s.v[name] > 0, pace = off / speed, m = s.melt[name];
            if (m && m.to === to) {
                m.pace += (LAST - m.pace) * (1 - Math.exp(-dt / 0.06));
                s[at] = to + (m.at - to) * Math.exp(-dt / m.pace);
                s.v[name] = (to - s[at]) / m.pace;
                m.at = s[at];
            } else s.melt[name] = home && off < 2.5 && speed < 160 && pace < 0.055 ? { to, pace, at: s[at] } : null;
            return off < 0.06 && speed < 8;
        };
        s.near = 0;
        speed0 = 0;
        const there = [run('p', 'size'), run('x', 'x'), run('y', 'y')].every(Boolean);
        Motion.step(s, 'give', 'giving', s.v.size, GIVE, dt);
        if (there && Math.abs(s.give / TOP) * PAST < 0.6) { const q = Math.exp(-dt / LAST); s.give *= q; s.giving *= q; }     // the last of it melts away, as above
        const gives = Math.abs(s.give / TOP) * PAST;        // px
        s.near = Math.max(s.near, gives);
        speed0 = Math.max(speed0, Math.abs(s.giving / TOP) * PAST);
        const still = there && gives < 0.06 && Math.abs(s.giving) < 0.6 && Object.values(s.off).every((o) => Math.abs(o.x) < 0.05);
        s.speed = speed0;
        if (s.up && s.entered && speed0 < CALM) showFinished(true);     // as its bar is full
        // Let go where it lies. Half a pixel sooner, its text jumped by up to 0.8px, each word by another amount.
        if (still && s.entered) finish(s); else draw(s);
    }

    // Where it is between its two ends.
    function pose(s) {
        const { to, c: { at: a }, p } = s, on = clamp(p), moved = s.up || s.entered ? 0 : scrollY - s.scroll;
        // The page may be scrolled while it flies: its place there moves along. (Going in, only once that is the
        // new page: how far the old one was scrolled says nothing about it.)
        // At the swap the page is still being reset. Once it has entered, take the position
        // used by the renderer instead of flushing all the entrances to read scrollY.
        const down = s.up && s.space.isConnected ? (s.entered && window.glassPageY ? glassPageY() : scrollY) : 0;
        const hard = Motion.force(Math.hypot(to.left + to.w / 2 - a.x, to.top + to.h / 2 - down - a.y));
        const give = s.give / TOP * hard, most = s.up ? GROWS : SHRINKS, alone = !s.up && a.w - a.size < 4;
        // By how much something this large gives; what has far to go swings by itself, and needs only the rest.
        const by = (from, till, all) => {
            const end = s.up ? till : from, own = all ? 0 : Math.min(PAST, Math.abs(till - from) * 0.035);
            return 1 + Math.max(0, Math.min(most * end, PAST) - own) / end * give;
        };
        const w = swing(a.w, to.w, p, hard, alone ? 3 : PAST) * by(a.w, to.w, alone), h = swing(a.h, to.h, p, hard) * by(a.h, to.h), of = lerp(a.size, to.size, on);
        // What is on the glass keeps its place on it. A cover that is all of its card is that card.
        const size = alone && p < 0 ? of * w / lerp(a.w, to.w, on) : swing(a.size, to.size, p, hard) * by(a.size, to.size, alone);
        // As far from the glass's left edge as it is at the two ends, in proportion while that gives: it keeps its margin.
        const cx = swing(a.px + a.w / 2, to.cx, alone ? on : p, hard) * w / lerp(a.w, to.w, on) - w / 2;
        const cy = swing(a.py, to.cy - to.h / 2, alone ? on : p, hard) * h / lerp(a.h, to.h, on);
        // The cover flies on a path of its own, and the glass lies around it. As the sum of two springs that end at different
        // times, where the glass is and where on it the cover is, it swerved aside and back.
        return { w, h, size, field: alone ? size : of * by(a.w, to.w, true), cx, cy,
            x: swing(a.x + a.px, to.left + to.cx, s.x, hard) - cx, y: swing(a.y - moved + a.py, to.top + to.cy - down, s.y, hard) - cy, round: lerp(a.round, to.round, on), corner: lerp(a.corner, to.corner, on) };
    }
    // `change` moves one of its ends: a card had been measured under the pointer and pressed, and lies there at rest
    // when the page is back. It goes on from where it is seen; it used to jump by the difference.
    function glide(s, change) {
        const was = pose(s);
        change();
        const is = pose(s);
        for (const k of Object.keys(is)) (s.off[k] ||= { x: 0, v: 0 }).x += was[k] - is[k];
    }

    function draw(s) {
        const { to, hero, c } = s, a = c.at, p = s.p, on = clamp(p), at = pose(s);
        for (const k of Object.keys(s.off)) at[k] += s.off[k].x;
        const w = Math.max(8, at.w), h = Math.max(8, at.h), size = Math.max(4, at.size), field = Math.max(4, at.field), k = field / to.size, { x, y } = at;
        // The element lies on whole pixels of the screen, or Chrome rounds its place for the layers in it. The
        // glass has the exact one.
        const d = devicePixelRatio || 1, l = Math.floor((x - w / 2) * d) / d, t = Math.floor((y - h / 2) * d) / d;
        const cx = at.cx + w / 2, cy = at.cy + h / 2, ox = cx + x - w / 2 - l, oy = cy + y - h / 2 - t, round = Math.min(at.round, h / 2);
        Object.assign(hero.style, { left: px(l), top: px(t), width: px(Math.ceil((x + w / 2 - l) * d) / d), height: px(Math.ceil((y + h / 2 - t) * d) / d), borderRadius: round.toFixed(2) + 'px' });
        s.grid.style.transform = `translate(${(ox - (to.cx - to.gx + s.fx) * k).toFixed(3)}px, ${(oy - (to.cy - to.gy + s.fy) * k).toFixed(3)}px) scale(${k.toFixed(6)})`;
        const corner = (at.corner / k).toFixed(2) + 'px', more = Math.abs(size / field - 1) < 1e-4 ? '' : `scale(${(size / field).toFixed(5)})`;
        // Each breathes where it is. On one scale round the cover, what is far from it swung by ten times as much.
        for (const el of [s.wrap, ...s.text]) el.style.transform = more;
        s.wrap.style.setProperty('--g2', corner);
        s.wrap.style.borderRadius = s.shot.style.borderRadius = corner;
        if (s.face) {
            // Chrome puts text at rest on whole pixels, and not in a layer that is being scaled: at its place it all
            // snapped. So it is drawn as at rest a little sooner, while its last half pixel still hides that.
            const there = !s.up && s.entered && s.near < 0.5, f = there ? 1 : field / s.face.size, seen = there ? 1 : clamp(1 - p / FACE);
            s.face.style.willChange = there ? 'auto' : '';
            s.face.style.opacity = seen.toFixed(3);
            if (!c.same) s.wrap.style.opacity = seen === 1 ? 0 : 1;      // the game's cover, under another picture
            // Its row can grow to several times the window's width. Once faded out, leave it
            // alone until the first frame in which it shows again, even if the flight turns back.
            if (seen > 0) {
                if (s.face.pic) s.face.pic.style.transform = more;
                s.face.style.transform = `translate(${(ox - s.face.ix * f).toFixed(3)}px, ${(oy - s.face.iy * f).toFixed(3)}px) scale(${f.toFixed(6)})`;
            }
        }
        const text = clamp((p - TEXT[0]) / (TEXT[1] - TEXT[0])).toFixed(3);
        s.text.forEach((el) => { el.style.opacity = text; });
        // How far the game is: the bar fills as the panel grows, and runs a little past it with it (meter.css).
        if (s.fill) s.fill.style.scale = Math.max(0, (p - TEXT[0]) / (1 - TEXT[0])).toFixed(4) + ' 1';
        // For the renderer: its corner, how much of it there is, and where in it the cover is.
        hero._glassRect = { left: x - w / 2, top: y - h / 2, width: w, height: h };
        hero._glassRadius = round;
        hero._glassTier = a.tier && blend(a.tier, s.tier, on);
        hero._glassFade = a.glass ? 1 : clamp(p / 0.35);
        // Its light comes and goes with it: from nothing if the card has none; out of the card's own into the
        // game's if the card shows another picture.
        const url = (i) => i.currentSrc || i.src;
        hero._lightKey = url(c.same || c.lit ? c.img : s.shot);
        hero._lightMix = c.lit && !c.same ? [url(s.shot), soft(p)] : null;
        hero._lightShare = c.lit ? 1 : unsoft(on);
        hero._lightBox = [cx / w - 0.5, cy / h - 0.5, size / 2 / w, size / 2 / h];
    }

    // It lies still: part of the page now, or of its card again.
    function finish(s) {
        Watch.note('landed');
        glassMovers.delete(s.move);
        if (st === s) st = null;
        const { hero } = s;
        wear(s, null);
        if (window.trackGlassMotion) trackGlassMotion(hero, false);
        for (const k of ['_glassRect', '_glassRadius', '_glassFade', '_glassTier', '_lightBox', '_lightOn', '_lightShare', '_lightMix']) delete hero[k];
        // The game's own light from here on. (Of the same picture it has it already: another size of it would have
        // to be read first, and the light went out.)
        if (s.up && !s.c.same) hero._lightKey = s.shot.currentSrc || s.shot.src;
        if (s.up && s.space.isConnected) {
            hero.classList.remove('is-diving');
            hero.removeAttribute('style');
            s.grid.removeAttribute('style');
            s.shot.style.borderRadius = '';
            s.text.forEach((el) => { el.style.opacity = el.style.transform = ''; });
            if (s.fill) s.fill.style.scale = '';
            if (s.wrapStyle === null) s.wrap.removeAttribute('style'); else s.wrap.setAttribute('style', s.wrapStyle);
            s.space.replaceWith(hero);
        } else {
            if (s.c.lit && s.c.card.isConnected && window.handGlassLight) handGlassLight(hero, s.c.card);
            slot(s.c, false);
        }
        s.layer.remove();
        Hover.hush();       // it lies where it was going: growing at once, it looked like a miss
        after.splice(0).forEach((f) => f());
        if (window.invalidateGlassStatics) invalidateGlassStatics(hero);
        if (window.updateGlassPanelsNow) updateGlassPanelsNow();
    }

    // ---- the page behind ------------------------------------------------------------
    // It is one layer meanwhile (is-behind, base.css): drawn anew at every step of its zoom, and with a hole
    // cut where the panel was, it took the GPU twice as long as all the rest, and it could not keep up.
    // It fades, and comes nearer around `at` as you go in, or goes back as you come out. By hand as well,
    // before the glass is drawn: a CSS transition ran ahead of it, and covers stood beside their cards.
    let scene = null;
    // A header's glass (a table's, a month's) bends the page behind it, and in a page that fades it sees none of
    // the glass and light under the page: the bar went out and left blots of text, and snapped back at the end.
    // So a copy above the page takes its place meanwhile, with the same filter, and goes the page's way.
    const LOOK = ['display', 'backgroundColor', 'backgroundImage', 'gridTemplateColumns', 'alignItems', 'justifyContent', 'gap', 'padding', 'margin', 'color', 'font', 'textAlign', 'textShadow', 'whiteSpace', 'border', 'borderRadius', 'boxShadow'];
    function headers(main, at) {
        const all = [];
        if (!LiquidGlass.supported) return all;
        for (const el of main.querySelectorAll('[data-liquid="header"]')) {
            const r = el.getBoundingClientRect();
            if (!seen(r)) continue;
            LiquidGlass.attach(el, 'header');       // the page may have come back a moment ago
            const copy = el.cloneNode(true), its = [copy, ...copy.querySelectorAll('*')];
            [el, ...el.querySelectorAll('*')].forEach((from, i) => { const v = getComputedStyle(from); for (const k of LOOK) its[i].style[k] = v[k]; });
            copy.removeAttribute('data-liquid');
            copy.setAttribute('aria-hidden', 'true');
            Object.assign(copy.style, { position: 'fixed', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px', boxSizing: 'border-box', margin: 0, zIndex: 1, pointerEvents: 'none',
                transition: 'none', transformOrigin: `${(at.x - r.left).toFixed(1)}px ${(at.y - r.top).toFixed(1)}px` });
            main.after(copy);
            el.style.visibility = 'hidden';
            all.push([el, copy]);
        }
        return all;
    }
    function drop(old) { if (old) for (const [el, copy] of old.heads.splice(0)) { el.style.visibility = ''; copy.remove(); } }
    function behind(main, at, [o0, o1], [z0, z1], ms, done) {
        main.classList.add('is-behind');
        main.style.transform = '';
        drop(scene);
        const m = main.getBoundingClientRect(), o = [at.x - m.left, at.y - m.top], mine = { heads: headers(main, at), main, o, zoom: z0 };
        if (scene) glassMovers.delete(scene.move);
        main.style.transition = 'none';
        main.style.transformOrigin = `${o[0].toFixed(1)}px ${o[1].toFixed(1)}px`;
        const set = (t) => {
            const e = 1 - (1 - t) ** 3;
            // Coming back it begins softly: every cover on it brings its light.
            main.style.opacity = lerp(o0, o1, o1 ? soft(t) : Math.min(1, e * 1.05)).toFixed(3);
            const z = mine.zoom = lerp(z0, z1, e);
            main.style.transform = `scale(${z.toFixed(5)})`;
            // The header is whole until the page is nearly gone: half there, the sharp text showed through its frost.
            for (const [, copy] of mine.heads) { copy.style.opacity = Math.min(1, 3 * main.style.opacity).toFixed(3); copy.style.transform = main.style.transform; }
        };
        let from = 0;
        mine.move = (now) => {
            from = from || now - 1000 / 60;
            const t = clamp((now - from) / ms);
            set(t);
            if (t < 1) return;
            glassMovers.delete(mine.move);
            scene = null;
            if (done) done();
            drop(mine);
        };
        scene = mine;
        set(0);
        if (window.trackGlassMotion) trackGlassMotion(main, true);
        glassMovers.add(mine.move);
        wakeFrames();
    }
    // The page has been changed: whatever was going on with the old one is over.
    function still() { if (scene) glassMovers.delete(scene.move); drop(scene); scene = null; }
    // The page that was kept is laid out and comes in around its card.
    function show(main, k) {
        const plain = LiquidMotion.reduced();
        behind(main, k.c ? k.c.at : { x: innerWidth / 2, y: innerHeight / 2 }, [0, 1], plain ? [1, 1] : [NEARER, 1], 340, () => _clearExitState(main));
        entered();
    }

    // ---- in ---------------------------------------------------------------------------
    // From nav.js, for every way into a game: the page about to be left.
    function leaving(path) {
        haltScroll();       // it takes off from where the row is seen
        left = { to: path, url: location.pathname + location.search, y: scrollY, title: document.title, body: PAGE_BODY_CLASSES.filter((c) => document.body.classList.contains(c)), c: null };
    }
    // `el`: the link to `path`. False: nothing here that can grow into the page.
    function open(el, path) {
        const card = LiquidMotion.reduced() ? null : cardFor(el, path);
        if (!card) return false;
        const gen = _spaNavGen;
        _spaNavInFlight = true;
        const slow = setTimeout(Waiting.show, Waiting.MOMENT, true);
        pageText(path).then((text) => {
            clearTimeout(slow);
            Waiting.show(false);
            if (gen !== _spaNavGen) return;
            if (text) launch(card, el, path, text, gen); else location.assign(path);
        });
        return true;
    }
    function launch(card, el, path, text, gen) {
        const page = document.createElement('template'), main = _getMain();
        page.innerHTML = text;
        const hero = page.content.querySelector('.game-hero'), shot = hero && hero.querySelector('.hero-image');
        const from = shot && sourceOf(card, shot);
        if (!from) {
            if (st) finish(st);
            _fadePage(main);
        } else if (st && !st.up && st.c.link === card) {
            // On its way back into this very card: it turns round where it is.
            glide(st, () => { st.up = true; st.entered = st.live = false; });
            hero.replaceWith(st.space);
            left.c = st.c;
            behind(main, st.c.at, [1, 0], [1, NEARER], LEAVE);
        } else {
            if (st) finish(st);
            const c = left.c = { ...from, link: card, top: topOf(from.card), at: placeOf(from.card, from.img), lit: isGlass(from.card) && !!from.card.querySelector('[data-light]') };
            c.face = faceOf(c);
            const mark = document.createComment('');
            hero.replaceWith(mark);
            hero.classList.add('animate-in');
            const { to, space } = ahead(page.content, hero);
            mark.replaceWith(space);
            begin(hero, c, to, space, 0);
            if (c.lit && window.handGlassLight) handGlassLight(c.card, hero);
            // What is under the panel waits: each part is laid out in a frame of its own (pieces).
            for (let el = space.nextElementSibling; el; el = el.nextElementSibling) if (!/^(TEMPLATE|SCRIPT)$/.test(el.tagName)) { el.style.display = 'none'; st.parts.push(el); }
            slot(c, true);
            behind(main, c.at, [1, 0], [1, NEARER], LEAVE);
        }
        enterHistory(path);
        _pendingSpaNavTimer = setTimeout(() => {
            _pendingSpaNavTimer = null;
            if (gen === _spaNavGen) showPage(path, page.content, { elt: el });
        }, SWAP);
    }

    // ---- kept -------------------------------------------------------------------------
    // After everybody else has let go of the page's elements, and before they are thrown away.
    window.addEventListener('htmx:beforeSwap', (e) => {
        const d = e.detail || {}, main = d.target;
        if (!main || main.id !== 'main' || d.kept) return;
        const to = d.requestConfig && d.requestConfig.path;
        if (!left && kept && kept.to === to) return;     // the game's own page, refreshed
        kept = null;
        if (!left || left.to !== to || left.url.startsWith('/game/')) { left = null; return; }
        kept = { ...left, at: Date.now(), nodes: document.createDocumentFragment(), over: document.createDocumentFragment() };
        left = null;
        holdHeights([main]);
        kept.nodes.append(...main.childNodes);
        const over = document.getElementById('spa-overlay-container');
        if (over) kept.over.append(...over.childNodes);
    });
    // A kept page put back took 25ms for its style alone, in the middle of the flight: it comes without its cards
    // (is-staged, base.css), and those near the window follow, a few a frame, the one it flies to first.
    function parts(main) {
        const near = [...main.querySelectorAll(GUESSED)].filter((el) => { const r = el.getBoundingClientRect(); return r.width && r.bottom > -150 && r.top < innerHeight + 150; });
        const to = st && !st.up && st.c.card.closest(GUESSED), steps = [];
        if (near.includes(to)) near.unshift(...near.splice(near.indexOf(to), 1));
        while (near.length) { const some = near.splice(0, 7); steps.push(() => some.forEach((el) => el.classList.add('is-here'))); }
        steps.push(() => { main.classList.remove('is-staged'); main.querySelectorAll('.is-here').forEach((el) => el.classList.remove('is-here')); });
        return steps;
    }
    // Outside the window a long list's parts have a guessed height (content-visibility), and one they had is
    // forgotten once they leave the page. It came back up to 500px longer, and every step nearer changed it
    // again. So each keeps the height it has now as its guess. What is put away (sight.js) has none to ask for: it is
    // held as it goes, or a card came back with the height of its day, and the list jumped by up to 1000px.
    const GUESSED = '.game-row, .lib-grid-card, .timeline-event-card, .ach-grid-card';
    // `exact`: to the fraction of a pixel, for what comes back above what is being read. (Not in a flight: it asks each.)
    function holdHeights(roots, exact) {
        const frames = new Map(), sizes = [];
        for (const el of roots.flatMap((root) => [...(root.matches(GUESSED) ? [root] : []), ...root.querySelectorAll(GUESSED)])) {
            if (!el.offsetHeight) continue;
            let f = frames.get(el.className);
            if (f === undefined) {
                const v = getComputedStyle(el), n = (k) => parseFloat(v[k]) || 0;
                f = v.contentVisibility === 'auto' ? n('paddingTop') + n('paddingBottom') + n('borderTopWidth') + n('borderBottomWidth') : null;
                frames.set(el.className, f);
            }
            if (f !== null) {
                const v = exact && getComputedStyle(el);
                sizes.push([el, v ? parseFloat(v.height) - (v.boxSizing === 'border-box' ? f : 0) : el.offsetHeight - f]);
            }
        }
        for (const [el, h] of sizes) if (h > 0) el.style.containIntrinsicBlockSize = `auto ${h.toFixed(2)}px`;
    }

    // ---- out ----------------------------------------------------------------------------
    // Back, and the address is `url` already. False: it is not the page that was kept.
    // Back before the page behind has been changed: it turns round, and what is behind comes back.
    function turn(url) {
        const main = _getMain();
        if (!st || !st.up || !left || left.url !== url || !_pendingSpaNavTimer) return false;
        clearTimeout(_pendingSpaNavTimer);
        _pendingSpaNavTimer = left = null;
        _spaNavInFlight = false;
        _spaNavGen++;
        const zoom = new DOMMatrix(main.style.transform || 'none').a, seen = main.style.opacity === '' ? 1 : +main.style.opacity;
        behind(main, st.c.at, [seen, 1], [zoom, 1], 260, () => _clearExitState(main));
        glide(st, () => { st.up = st.live = false; st.entered = true; st.scroll = scrollY; });
        return true;
    }
    function back(url) {
        if (!kept || kept.url !== url || Date.now() - kept.at > KEEP) return false;
        haltScroll();
        const k = kept, main = _getMain(), hero = main.querySelector('.game-hero'), gen = ++_spaNavGen;
        kept = null;
        clearTimeout(_pendingSpaNavTimer);
        if (st && st.up && st.c === k.c) {
            glide(st, () => { st.up = st.entered = st.live = false; st.scroll = scrollY; });      // still on its way in: it turns round
        } else {
            if (st) finish(st);
            if (k.c && hero && !LiquidMotion.reduced()) {
                const to = layout(hero), space = document.createElement('div');
                space.style.cssText = `height:${to.h}px;margin-bottom:${getComputedStyle(hero).marginBottom}`;
                // Scrolled far down, it comes from just above the window.
                to.top = Math.max(to.top, -to.h - 40);
                hero.replaceWith(space);
                begin(hero, k.c, to, space, 1);
            }
        }
        if (st) st.scroll = scrollY;
        behind(main, { x: innerWidth / 2, y: innerHeight / 2 }, [1, 0], [1, 0.96], LEAVE);
        const by = st;
        setTimeout(() => {
            if (gen !== _spaNavGen) { if (by && st === by) finish(by); return; }
            showPage(url, k.nodes, { kept: k });
        }, SWAP_BACK);
        return true;
    }

    // All at once the page took 55ms, in the middle of the flight. So one part of it a frame, unseen
    // under the panel, before it is measured and shown (nav.js).
    function pieces() {
        if (!st || !st.up) return [];
        const parts = st.parts.splice(0);
        return parts.map((el) => () => { el.style.display = ''; });
    }

    // The page it flies to is there. Turned round in between, it is still told about the other one: its card,
    // which was nowhere, measured nothing, and the panel leapt 300px aside.
    const there = (s) => (s.up ? s.space : s.c.card).isConnected;

    // The page behind has been laid out, still unseen (nav.js).
    function arrived() {
        const s = st;
        if (!s || !there(s)) return;
        if (s.up) {
            const r = s.space.getBoundingClientRect();
            glide(s, () => { s.to.left = r.left; s.to.top = r.top + scrollY; });
        } else {
            const { card, img } = s.c;
            Sight.show(card);
            if (!seen(card.getBoundingClientRect())) card.scrollIntoView({ block: 'center', behavior: 'instant' });
            glide(s, () => { s.c.at = placeOf(card, img); s.scroll = scrollY; });
            wear(s, s.c.face = faceOf(s.c));     // its status may be another one now
            draw(s);        // this frame's move may have been: it lay there for one, wherever it was put
        }
    }
    // And now it is shown.
    function entered() { if (st && there(st)) st.entered = true; }

    return {
        open, turn, back, leaving, pieces, parts, arrived, entered, show, still, holdHeights,
        // For the rehearsal (rehearse.js): a flight out of `card` into `hero`, on a stage of its own.
        // Returns what puts it `p` of the way.
        model(box, card, hero) {
            const img = [...card.querySelectorAll('img')].find((i) => Math.abs(i.offsetWidth - i.offsetHeight) <= 2 && i.offsetWidth);
            if (!img) return null;
            const c = { card, img, same: true, at: placeOf(card, img), lit: false }, to = layout(hero);
            c.face = faceOf(c);
            // The light of the press that opened it goes along (press.js).
            if (c.face && !card.matches('tr')) c.face.lastChild.insertAdjacentHTML('beforeend', '<span class="press-light"><span class="press-light-dot" style="width:290px;height:290px;opacity:0.7;--pa:0.13"></span></span>');
            const s = dress(hero, c, to, null, 0);
            box.append(s.layer);
            return (p) => { s.p = s.x = s.y = p; draw(s); };
        },
        get busy() { return !!st; },
        get calm() { return !!st && st.speed < CALM; },
        // Now, or when it has landed. The title: Chrome draws the tab anew, on the same GPU thread, and the
        // first time that held the flight for 180ms.
        then(f) { if (st) after.push(f); else f(); },
        // The page may be laid out a little differently when it comes back: its card is where it was, whatever
        // the number of the scroll position.
        align(k) {
            const by = k.c && k.c.card.isConnected ? topOf(k.c.card) - k.c.top : 0;
            if (Math.abs(by) > 1) window.scrollBy({ top: by, behavior: 'instant' });
            if (window.lenis) window.lenis.scrollTo(scrollY, { immediate: true, force: true });
            if (st && !st.up) st.scroll = scrollY;      // the slot it flies to is where it was
        },
        // Another page is asked for: it is where it was going at once.
        stop() {
            if (!st) return;
            clearTimeout(_pendingSpaNavTimer);      // the page it was flying to, if that is not there yet
            _spaNavGen++;
            finish(st);
        },
        forget() { kept = left = null; },
        // Part of the page that is kept: it comes back.
        holds: (el) => !!kept && (kept.nodes.contains(el) || kept.over.contains(el)),
        // A game's status was changed on its page: the kept one shows it too.
        patch(titleId, status) {
            if (!kept) return;
            Sight.every(kept.nodes, `[data-href="/game/${titleId}"] .status-pill`).forEach((pill) => showStatus(pill, titleId, status));
            Sight.every(kept.nodes, `.lib-grid-card[href="/game/${titleId}"]`).forEach((card) => { card.dataset.status = status; });
        },
        // Its numbers were fetched anew: in the kept library they are too, in the table and in the
        // grid. Both can be there, one of them hidden.
        renew(titleId, name) {
            const path = `/game/${titleId}`;
            return Promise.all([['table', `.game-row[data-href="${path}"]`, 'td:nth-child(n + 3)'], ['grid', `.lib-grid-card[href="${path}"]`, '.lib-grid-info']].map(async ([view, sel, parts]) => {
                const old = kept && Sight.every(kept.nodes, sel)[0];
                if (!old) return;
                const res = await fetch(`/api/library/${view}?q=${encodeURIComponent(name)}`).catch(() => null);
                if (!res || !res.ok) return;
                const box = document.createElement('template');
                box.innerHTML = await res.text();
                const now = box.content.querySelector(sel);
                if (!now) return;
                const fresh = now.querySelectorAll(parts);
                old.querySelectorAll(parts).forEach((el, n) => { el.innerHTML = fresh[n].innerHTML; });
            }));
        },
    };
})();
