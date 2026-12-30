// === hover.js ===
// What the pointer is on rises towards you: small cards and covers, stars, labels. One spring for all
// of it, the topbar buttons' (press.js) with more bounce, and moving on half way keeps its speed.
// Wide rows rise a little, large panels keep still; the picture in them grows.
//
// Not in the stylesheet: an entrance leaves `transform: none` on every card, and that beat the :hover
// rules, so no card had moved for a long time. It moves `translate` and `scale`, and never `transform`: that is where things come in, leave, and shrink near the edge, by
// transitions, and Chrome shows none of a transition while anything animates the same property.
// While the page scrolls or a game opens or closes, nothing under the pointer rises: things pass below it, and
// are being moved already. What it is on by then rises once the page rests.
// Chrome's compositor takes no animation that adds to what is there (`composite: 'add'`): every rise ran on the page's
// own thread, and drew its card anew in each frame. So it only adds while a press or a menu moves the same card (meet).
// Tests run the real motion (tests/test_hover.py).
// globals: Hover (settle, stop, hush, meet, rise, fall)

const Hover = (() => {
    // Under the pointer: how far it rises (px) and grows; and a part of it that grows as well, if it
    // leads somewhere: a picture that does nothing keeps still. Never
    // a picture inside its frame: with the frame moving that is two motions for one thing.
    const RISE = [
        ['.lib-grid-card', { y: 5, grow: 0.02 }],
        ['a.friend-card', { y: 4, grow: 0.015 }, '.friend-cover', 0.06],
        ['.friend-card', { y: 4, grow: 0.015 }],
        ['.showcase-card', { y: 4, grow: 0.012 }, '.showcase-icon', 0.05],
        ['.ach-grid-card', { y: 3, grow: 0.01 }],
        ['.capture-card', { y: 0, grow: 0.05 }],
        ['.tw-cover', { y: 0, grow: 0.09 }],
        ['.pc-cover:first-child', { y: 0, grow: 0.03 }],
        ['.pc-cover', { y: 0, grow: 0.06 }],
        ['.status-pill', { y: 0, grow: 0.06 }],
        ['.star-rating .star', { y: 0, grow: 0.2 }],
        ['.nav-brand', { y: 0, grow: 0.08 }],
        // Wide ones only a little: the light in them does the rest (glass-touch.js).
        ['.game-row', { y: 1.5, grow: 0.006 }, '.game-thumb', 0.12],
        ['a.ach-row', null, '.ach-grid-icon-wrap', 0.1],
        ['.ach-group-header', null, '.ach-group-img', 0.1],
        ['.captures-run', null, '.captures-run-pic', 0.05],
        ['.timeline-event-card', { y: 1.5, grow: 0.006 }, '.timeline-event-img', 0.1],
        ['.playing-game-card', null, '.playing-game-img', 0.06],
        ['.profile-np', { y: 2, grow: 0.008 }, '.profile-np-art', 0.06],
        ['.ms-row', null, '.ms-pic', 0.1],
        ['.profile-now-row a.entry', null, '.ms-pic', 0.1],
        ['.profile-np-before .pic', { y: 0, grow: 0.1 }],
        ['.hm-cell[data-date]', { y: 0, grow: 0.4 }],
        ['.tl-toggle, .toast-close, .date-clear, .star-clear', { y: 0, grow: 0.2 }],
        // A lens (liquid.js) and what is on one: there is no glass of the renderer's for its light to shine in.
        ['[data-liquid="capsule"]:not(.nav-pill-glass), .lightbox [data-liquid], [data-liquid] :is(button.outline, button.secondary, .cal-nav)', null, null, 0, 0.16],
    ];
    const ALL = RISE.map(([s]) => s).join(',');
    const moving = new WeakMap();           // element → its motion
    let on = [];                            // what is up now, the innermost first
    let px = 0, py = 0, still = null;       // the pointer in the window; where it was when all was to keep still
    let rests = 0;                          // timer: the page may have come to rest
    const RESTS = 120;                      // ms
    const underWay = () => pageMoves() || (typeof Dive !== 'undefined' && Dive.busy);

    // The GPU draws a card's glass anew in every frame it is told about. Told about captures and covers,
    // which have none, it did that for nothing: right through the opening of the capture clicked on.
    function follow(el, moves) {
        if (window.trackGlassMotion && window.__glassCore && el.matches(__glassCore.GLASS_SEL)) trackGlassMotion(el, moves);
    }

    // Up and still, it stands there by its own style: as long as the animation holds it, Chrome shows the small
    // picture stretched, a third of its detail gone. Not if its transform has something else to do as well.
    function wear(el, pose) {
        // Each by itself: `transition` reads '' if only its delay is set, and to put that back wiped the 0ms an
        // entrance leaves (animations.js). Every card the pointer had rested on came and went late from then on.
        const { transition, transitionDelay, transitionDuration } = el.style;
        el.style.transition = 'none';       // an entrance's would take it there once more
        el.style.transform = pose;
        void getComputedStyle(el).transform;
        Object.assign(el.style, { transition, transitionDelay, transitionDuration });
    }
    function hold(el, m) {
        // A row of the library comes and goes at the edges of the window by its `transform`, also right under the pointer.
        if (el.matches('.game-row')) return;
        if (el.style.transform || !new DOMMatrix(getComputedStyle(el).transform).isIdentity) return;
        m.held = true;
        wear(el, `translateY(${-m.y}px) scale(${1 + m.grow})`);
        m.anim.cancel();
    }

    // At h of the way. A row of the library has a size of its own near the edge of the window (animations.js initEdgeScale):
    // what doesn't add to it has it in.
    const pose = (el, y, grow, h, adds) => ({ translate: `0 ${(-y * h).toFixed(3)}px`,
        scale: !adds && el.matches('.game-row') ? `calc(var(--edge-scale) * ${(1 + grow * h).toFixed(5)})` : (1 + grow * h).toFixed(5) });
    // Something else is about to move `el` by the same properties: from here on what is on its way adds to that.
    // True if something is.
    function meet(el) {
        const m = moving.get(el);
        if (!m || m.held) return false;
        if (!m.adds) {
            m.adds = true;
            m.anim.effect.setKeyframes(m.xs.map((h) => pose(el, m.y, m.grow, h, true)));
            m.anim.effect.composite = 'add';
        }
        return true;
    }

    function send(el, to, how) {
        const m = moving.get(el);
        if (m ? m.to === to : !to) return;
        const { y, grow } = how || m, [x, v] = !m ? [0, 0] : m.held ? [m.to, 0] : Motion.now(m);
        if (m && m.held) wear(el, '');
        const adds = Press.on(el), next = Motion.play(el, { ...Motion.curve(x, v, to, Motion.RISE), y, grow, adds }, (h) => pose(el, y, grow, h, adds),
            { fill: 'forwards', composite: adds ? 'add' : 'replace' });
        if (m) m.anim.cancel();
        moving.set(el, next);
        follow(el, true);
        next.anim.onfinish = () => {
            if (moving.get(el) !== next) return;
            follow(el, false);
            if (to) hold(el, next); else { moving.delete(el); next.anim.cancel(); }
        };
    }

    function rise(el) {
        const [, how, inner, grow, light] = RISE.find(([s]) => el.matches(s)), part = inner && el.querySelector(inner);
        const r = el.getBoundingClientRect();
        if (how) send(el, 1, how);
        if (part) send(part, 1, { y: 0, grow });
        return { el, part, light: light && Press.shine(el, light, px - r.left, py - r.top), x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height };
    }
    function fall({ el, part, light }) {
        if (light) light.off();
        if (el.classList.contains('is-lifted')) return;     // its menu is open (lift.js)
        send(el, 0);
        if (part) send(part, 0);
    }
    // Still over the place it has at rest: a card that rises away from the pointer at its lower edge
    // fell back under it, and rose, and fell.
    const inPlace = (o, x, y) => x >= o.x && x <= o.x + o.w && y >= o.y && y <= o.y + o.h;

    function point(target, x, y) {
        const next = [];
        for (let el = target && target.closest && target.closest(ALL); el; el = el.parentElement && el.parentElement.closest(ALL)) {
            if (!(document.body.classList.contains('select-mode') && el.matches('.capture-card'))) next.push(el);
        }
        const shield = target && target.classList && target.classList.contains('hover-shield');    // the page flies past
        const kept = on.filter((o) => o.el.isConnected && (next.includes(o.el) || (!next.length && target && !shield && inPlace(o, x, y))));
        on.filter((o) => !kept.includes(o)).forEach(fall);
        on = [...kept, ...next.filter((el) => !kept.some((o) => o.el === el)).map(rise)];
    }

    function moved(e) {
        if (e.pointerType !== 'mouse' || LiquidMotion.reduced()) return;
        px = e.clientX;
        py = e.clientY;
        if (underWay()) { wait(); return; }
        if (still) {
            if (Math.hypot(px - still.x, py - still.y) < 3) return;
            still = null;
        // With nothing up, only another element under the pointer can change that.
        } else if (e.type === 'pointermove' && !on.length) return;
        point(e.target, e.pageX, e.pageY);
        for (const o of on) if (o.light) o.light.move(e.pageX - o.x, e.pageY - o.y);
    }
    function wait() {
        if (on.length) point(null);
        clearTimeout(rests);
        rests = setTimeout(() => {
            if (underWay()) wait();
            else if (!still) { const at = document.elementFromPoint(px, py); if (at) point(at, px + scrollX, py + scrollY); }
        }, RESTS);
    }
    window.addEventListener('scroll', () => { if (on.length && underWay()) wait(); }, { passive: true });
    document.addEventListener('pointerover', moved, { passive: true });
    document.addEventListener('pointermove', moved, { passive: true });
    document.documentElement.addEventListener('pointerleave', () => point(null));

    return {
        // Its menu has closed: down again, unless the pointer is on it.
        settle(el) { if (!on.some((o) => o.el === el)) { const o = RISE.find(([s]) => el.matches(s)); fall({ el, part: o && o[2] && el.querySelector(o[2]) }); } },
        stop() { point(null); },
        // Something has just come to lie under the pointer: it rises once the pointer is really moved.
        hush() { still = { x: px, y: py }; },
        meet,
        rise, fall,     // for the rehearsal's copies (rehearse.js)
    };
})();
window.Hover = Hover;
