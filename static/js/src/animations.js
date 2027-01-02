// === animations.js ===
// Scroll-triggered animations, row scroll-reveal, edge scale, capture group animations,
// and directional page entrance. Depends on: utils.js (_cssDur).
// globals: initScrollAnimations, initEdgeScale,
//          initCaptureGroupAnimations, _resetAnimations, _reapplyEntranceDir, leaveView

// ─── Shared selector ──────────────────────────────────────────────────────────
const ANIM_SEL = '.anim-blur-rise, .anim-blur-scale, .anim-slide-blur, .anim-drop, .anim-pop';

// ─── Directional entrance state ───────────────────────────────────────────────
// Written by initPageEntrance() (nav.js) before initScrollAnimations() runs.
// 1 from the right, -1 from the left, 0 from below.
// _enterDir     — consumed by the first initScrollAnimations call for above-fold leaders.
// _lastEnterDir — survives that call so async content (grid fetched after SPA nav)
//                 can still receive the correct direction via _reapplyEntranceDir.
// Scroll-revealed elements never receive this — they always animate vertically.
let _enterDir = 0;
let _lastEnterDir = 0;
let _enterWithin = 0;            // ms: all of the next cascade has begun by then (a view switch; a page takes its time)

// Re-apply the saved entrance direction for async content (e.g. grid fetched after SPA nav).
// Passes keepGen=true so the global _scrollAnimGen is NOT incremented — this prevents
// cancelling the still-in-flight stagger cascade for the main page elements that were
// queued by the earlier initScrollAnimations(main, true) call.
function _reapplyEntranceDir(root) {
    // Fetched so quickly that its page is not even shown yet: it comes in with that. (With the direction of the page
    // before, the grid's covers came from the wrong side, and ahead of the title.)
    if (_getMain().style.opacity === '0') return;
    if (_lastEnterDir) {
        _enterDir = _lastEnterDir;
        _lastEnterDir = 0;
        // The front that brought the page's title and filters brings this as well.
        if (_wave && performance.now() - _wave.at < 700) { _enterFar = _wave.far; _enterAfter = _wave.at - performance.now(); }
    }
    initScrollAnimations(root, true, true);
}

// ─── Scroll-triggered animations ─────────────────────────────────────────────
// scroll-ready is set on <html> in base.html so elements start hidden from first paint.
// animate-in is triggered via rAF (htmx swaps) or synchronously (initial DCL) to
// guarantee the hidden state is composited before transitioning.
//
// Generation counter: incremented on every initScrollAnimations call. Each rAF callback
// and every setTimeout it creates captures the generation at scheduling time and bails
// early if a newer call has since superseded it. This prevents stale timer callbacks
// from firing on old DOM after rapid navigations, and eliminates the observer self-
// reference bug (no module-level unobserve() — each call uses a captured local obs).

let _scrollAnimObs = null;
let _scrollAnimGen = 0;

// rAF-coalesced reveal queue: setTimeout stagger produces time-separated firings, but
// when the main thread is busy (lenis scroll rAF, htmx swap, etc.) multiple timers can
// land in the same frame. Queuing the mutations and flushing them in one rAF collapses
// N style-invalidation batches into 1 — the style recalc cost stays ~constant per frame
// instead of scaling with the number of coincident reveals.
let _revealQueue = null;
let _revealFlushScheduled = false;
const _REVEAL_FLUSH_CAP = 4; // cap mutations per frame to spread style-recalc cost
const _reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
// Above this Lenis velocity, reveals snap straight to settled instead of playing
// their entrance. A card mid-entrance forces the glass renderer to sync its
// transformed geometry every frame (setScroll + collectPanels forced reflows —
// ~28% of frames over budget on a deep timeline scroll, vs ~4% when cards are
// already settled). Snapping during fast scroll removes the mid-entrance panel —
// and you can't see a 16ms entrance while blasting past it anyway. Measured: fast
// scroll runs ~80-140, gentle scroll ~15-30, so 50 cleanly separates them. The
// entrance still plays at low velocity and when idle, where it's both visible and
// cheap.
const _REVEAL_FAST_SCROLL_V = 50;
// Lenis counts per frame, and a 144Hz screen has more of them: the same fling read 33-58 there, and next to
// none was fast. This is what it would be at 60Hz, where these limits come from.
const _scrollSpeed = () => (window.lenis ? Math.abs(window.lenis.velocity || 0) * (1000 / 60) / frameMs() : 0);
// A leap (the scroll bar dragged, End) has no speed, and what it lands on faded in from nothing: half a second of an empty
// page. To the very top is no leap: every page begins there, and comes in.
let _leapFrom = 0, _leapt = -Infinity;
// (Lenis knows where the page is. Asked for in a scroll event, `scrollY` makes Chrome work out the styles first, once more a frame.)
const _seeLeap = () => {
    const y = window.lenis ? lenis.animatedScroll : scrollY;
    // An immediate jump has zero Lenis velocity even when it replaces most of the window.
    // Waiting a whole screen left the rows at a Page Up landing fading in for 340 ms.
    const limit = window.lenis && lenis.velocity === 0 ? innerHeight / 2 : innerHeight;
    if (y > 0 && Math.abs(y - _leapFrom) > limit) _leapt = performance.now();
    _leapFrom = y;
};
if (window.lenis) lenis.on('scroll', _seeLeap);
window.addEventListener('scroll', _seeLeap, { passive: true });
const _scrollingFast = () => _scrollSpeed() > _REVEAL_FAST_SCROLL_V || performance.now() - _leapt < 200;

// While the page flies past, rows and cards slide under a resting cursor and each
// one played its hover transitions: ~1000 of the 2400 transitions of one library
// flick. A clear sheet over the content takes the pointer until it slows down (the
// wheel still scrolls the page through it; the nav sits above it).
let _hoverShield = null, _hoverShieldTimer = 0;
window.addEventListener('scroll', () => {
    if (!_scrollingFast()) return;
    if (!_hoverShield) {
        _hoverShield = document.createElement('div');
        _hoverShield.className = 'hover-shield';
        _hoverShield.setAttribute('aria-hidden', 'true');
        document.body.appendChild(_hoverShield);
    }
    _hoverShield.style.display = 'block';
    clearTimeout(_hoverShieldTimer);
    _hoverShieldTimer = setTimeout(() => { _hoverShield.style.display = 'none'; }, 90);
}, { passive: true });
function _applyReveal(el, snap) {
    if (snap) {
        el.style.transition = 'none'; // jump to the animate-in state, no entrance tween
        el.classList.add('animate-in', 'flown-past');
        // Clear the inline override next frame: the card is now settled, so removing
        // it changes no property (no animation fires) but restores CSS-driven
        // transitions so the card's EXIT animation still plays on later SPA nav.
        requestAnimationFrame(() => { el.style.transition = ''; });
        return;
    }
    // A row of the library: by its stylesheet, as it comes and goes at the edges (initEdgeScale).
    if (_reducedMotion || el.classList.contains('game-row')) {
        if (el.style.transitionDelay !== '0ms') el.style.transitionDelay = '0ms';
        el.classList.add('animate-in');
        return;
    }
    el.style.transition = 'none';
    el.classList.add('animate-in');
    // Not on its own in a panel that is coming in, or is about to: the title of the wall lay over its first covers on the way.
    let on = el.parentElement;
    while (on && !_moving.has(on) && !(on.matches(ANIM_SEL) && !on.classList.contains('animate-in'))) on = on.parentElement;
    if (!on) _risesIn(el, window.lenis && lenis.direction < 0 && scrollY > 1 ? -1 : 1);
    requestAnimationFrame(() => { el.style.transition = ''; el.style.transitionDelay = '0ms'; });
}
// ─── What gets to animate ────────────────────────────────────────────────────
// One rule for everything that appears, arrives while scrolling or leaves with its
// page: only what is in sight animates, and nothing does while the page flies past.
// Whatever is out of sight is simply put in its final state. Each of these used to
// decide for itself, and each at some point animated hundreds of cards nobody saw
// (scripts/smoothness.py counts them).
const _SIGHT_MARGIN = 120;
function _inSight(el) {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.bottom > -_SIGHT_MARGIN && r.top < window.innerHeight + _SIGHT_MARGIN;
}

const _REVEAL_SETTLE_CAP = 40;   // cards put in place per frame: cheap, but not free
function _drainReveals() {
    if (!_revealQueue || !_revealQueue.length) return;
    // Reads first, then writes. In sight goes first: after a long fling the cards on
    // screen waited behind hundreds that had gone by, and stayed blank for a second.
    const fast = _scrollingFast();
    const seen = [], passed = [];
    for (const el of _revealQueue) {
        if (el.isConnected && !el.classList.contains('animate-in')) (_inSight(el) ? seen : passed).push(el);
    }
    const now = seen.splice(0, fast ? _REVEAL_SETTLE_CAP : _REVEAL_FLUSH_CAP);
    const done = passed.splice(0, _REVEAL_SETTLE_CAP);
    now.forEach((el) => _applyReveal(el, fast));
    done.forEach((el) => _applyReveal(el, true));
    _revealQueue = seen.concat(passed);
    if (!_revealQueue.length) { _revealQueue = null; return; }
    _revealFlushScheduled = true;
    requestAnimationFrame(_flushRevealQueue);
}
function _flushRevealQueue() {
    _revealFlushScheduled = false;
    if (!_revealQueue || !_revealQueue.length) return;
    // Apply animate-in AFTER lenis.raf, not in this standalone rAF. The reveal
    // class writes invalidate layout/style; when they land BEFORE Lenis's
    // per-frame scroll write, scrollTo() forces a synchronous reflow to flush
    // them (traced at ~498ms over a 4s timeline scroll, charged to setScroll —
    // plus per-frame getBoundingClientRect on the entrance-animating panels in
    // collectPanels). The page's frame loop (_shell_main_close.html) drains
    // __rowMutationQueue immediately after lenis.raf — the same post-scroll
    // phase the edge-scale effect already exploits — so the invalidation flushes
    // in the browser's natural layout step instead of forcing one. Reduced motion
    // has no smooth-scroll write to thrash against, so apply directly there.
    if (_reducedMotion) {
        const all = _revealQueue;
        _revealQueue = null;
        all.forEach((el) => _applyReveal(el, false));
    } else {
        (window.__rowMutationQueue = window.__rowMutationQueue || []).push(_drainReveals);
    }
}
function _queueReveal(el) {
    if (!_revealQueue) _revealQueue = [];
    _revealQueue.push(el);
    if (!_revealFlushScheduled) {
        _revealFlushScheduled = true;
        requestAnimationFrame(_flushRevealQueue);
    }
}

// Observer entries that came into view together: top to bottom, `unit` ms apart. A whole
// screenful shares 400ms, or its last card stayed blank for seconds; flying past, there
// is no cascade to see. `alive` says whether the page they belong to is still the one.
function _revealTogether(entries, obs, unit, alive) {
    const visible = entries.filter((e) => e.isIntersecting)
        .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
    if (!visible.length) return;
    const step = _scrollingFast() ? 0 : Math.min(unit, 400 / visible.length);
    visible.forEach((entry, idx) => {
        obs.unobserve(entry.target);
        const go = () => { if (alive(entry.target)) _queueReveal(entry.target); };
        if (idx * step === 0) go(); else setTimeout(go, idx * step);
    });
}

// Cards joining the page below (infinite scroll, Show all). At speed they arrive
// finished; otherwise the caller lets them cascade in as they come into view.
// Snapped, not just marked: the page may have been measured with them already, and
// then the class alone plays every card's whole entrance.
function _arriveFinished(els) {
    if (!_scrollingFast()) return false;
    for (const el of els) _applyReveal(el, true);
    return true;
}

// ─── All that comes in and goes out ──────────────────────────────────────────
// One movement for a tab, another view of the same page, a page's first load and what is scrolled to: it springs in from
// one side, from below or from above, a little past its place and its size. All of it rides on the same spring: a button
// and the card under it had springs of their own once, and the page came in as a crowd.
//   A tab or a view: one front runs over the page, from the top down and aslant; where it passes, what was there goes out
//   to one side, and what comes instead springs in from the other. When something sets off depends on where it lies, and
//   on nothing else. `far` 0 is the tab next to it, 1 the furthest: from there it comes faster, smaller, swings further.
//   Scrolling: from where the page is going, one after another as they come into sight (_revealTogether).
// Rows of the library come and go at the window's edges by the scroll itself (initEdgeScale); their stylesheet's curve is
// this spring (tokens.css --ease-spring-soft).
const _FROM_SIDE = { way: [110, 220], speed: [2.6, 3.4], small: [0.89, 0.82], bounce: [0.24, 0.3] };
const _FROM_BELOW = { way: 76, speed: 2.2, small: 0.94, bounce: 0.24 };
const _SPRING_S = 0.5;                  // s of that spring
const _FRONT_IN = { fade: 190, down: 400, across: 280 };    // ms: the fade; what the front takes from the top of the window to its bottom, and
                                                            // across it: one by one goes for the cards of a row as well, 38ms each
const _FRONT_OUT = { fade: 110, down: 90, across: 60, size: 0.92, spring: Motion.spring(0.42, 0) };
const _VIEW_OUT = { ..._FRONT_OUT, down: 45, across: 30 };       // a view: nothing comes while it goes, so all of it is gone sooner
const _TURNS = { fade: 190, spring: Motion.spring(0.85, 0) };       // what was still coming in: it slows down before it goes the other way
const _SHOWN = 10;                      // ms from the click on another tab until what is changed there is on the screen
const _PAGE_TOP = 64;                   // px: under the topbar, where a page begins
let _enterFar = 0, _enterAfter = 0;     // for the next cascade: how far it comes from, and ms it waits (nav.js)
let _wave = null;                       // { far, at }: when a new page's front set off. What is fetched after the page joins it (_reapplyEntranceDir)
const _moving = new Map();              // element → its motion
const _mix = ([a, b], t) => a + (b - a) * t;
const _REST = { x: 0, y: 0, z: 1, vx: 0, vy: 0, vz: 0 };    // px, px, size; and how fast each changes

// [[element, ms until the front is there]]. `top`: where it sets off.
function _inTurn(els, dir, k, top, where) {
    const at = els.map((el) => [el, where ? where.get(el) : el.getBoundingClientRect()]), from = top ?? Math.min(...at.map(([, r]) => r.top));
    return at.map(([el, r]) => {
        const x = Math.max(0, Math.min(1, (dir > 0 ? r.left : innerWidth - r.right) / innerWidth));
        return [el, k.down * Math.max(0, r.top - from) / innerHeight + k.across * x];
    });
}
// The way from 0 to 1 on `spring`, setting off at `speed` of it a second: once for each, as a curve for the stylesheet's
// engine. With its 60 poses written out for each card, Chrome took 0.19ms to read them; so it is 0.02.
const _ways = new Map();
function _wayOf(spring, speed) {
    const key = spring.w + ' ' + spring.z + ' ' + speed;
    let way = _ways.get(key);
    if (!way) {
        const c = Motion.curve(0, speed, 1, spring, 0.001);
        _ways.set(key, way = { ms: c.ms, easing: `linear(${c.xs.map((v) => +v.toFixed(4)).join(', ')})` });
    }
    return way;
}
// With the page and not ahead of it: Chrome's compositor runs a plain transform on a clock of its own, and in a tab change,
// with the page at work, words were a frame before their glass, up to 9px. It leaves alone what holds a property it
// can't move by itself. (It is told to keep the picture it has, as the rows are: otherwise it is
// drawn anew at every size.)
const _WITH_PAGE = { outlineOffset: ['0px', '0.01px'] };
const _pose = ({ x, y, z }) => `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px) scale(${z.toFixed(4)})`;
function _move(el, from, to, spring, speed, fade, [o0, o1], delay) {
    const { ms, easing } = _wayOf(spring, speed);
    return _under(el, { from, to, spring, speed, wait: delay, dims: [o0, o1, fade], anim: el.animate({ transform: [_pose(from), _pose(to)], ..._WITH_PAGE }, { duration: ms, delay, easing, fill: 'both' }) });
}
// From the middle of another movement: each of the three has a speed of its own there, and no one curve is right for all.
function _turn(el, from, to, spring, fade, [o0, o1]) {
    const c = ['x', 'y', 'z'].map((k) => Motion.curve(from[k], from['v' + k], to[k], spring, k === 'z' ? 0.0008 : 0.12).xs), n = Math.max(2, ...c.map((q) => q.length)), at = (q, i) => q[Math.min(i, q.length - 1)];
    return _under(el, { from, to, spring, speed: null, wait: 0, dims: [o0, o1, fade], anim: el.animate({ transform: Array.from({ length: n }, (_, i) => _pose({ x: at(c[0], i), y: at(c[1], i), z: at(c[2], i) })), ..._WITH_PAGE }, { duration: (n - 1) * 1000 / 60, fill: 'both' }) });
}
function _under(el, mine) {
    el.style.willChange = 'transform';
    const [o0, o1, ms] = mine.dims;
    mine.fade = el.animate({ opacity: [o0, o1], ..._WITH_PAGE }, { duration: ms, delay: mine.wait, ...(o1 ? { easing: Motion.OUT } : {}), fill: 'both' });
    mine.out = !o1;
    // When it began, noted once: an animation that is asked for its time has all that moves styled anew for the answer.
    mine.t0 = null;
    mine.anim.ready.then(() => { mine.t0 ??= mine.anim.startTime; }, () => {});
    _moving.set(el, mine);
    if (window.trackGlassMotion) trackGlassMotion(el, true);
    return mine;
}
const _elapsed = (mine) => (mine.t0 === null ? 0 : document.timeline.currentTime - mine.t0);        // ms, its wait included
// Where it is and how fast, `ahead` ms from the last frame.
function _where(mine, ahead) {
    const { wait, from, to, spring, speed } = mine, t = (_elapsed(mine) + ahead - wait) / 1000;
    if (t <= 0) return from;
    const at = {};
    if (speed !== null) {
        const [p, v] = Motion.at(0, speed, 1, spring, t);
        for (const k of ['x', 'y', 'z']) { at[k] = from[k] + (to[k] - from[k]) * p; at['v' + k] = (to[k] - from[k]) * v; }
    } else for (const k of ['x', 'y', 'z']) [at[k], at['v' + k]] = Motion.at(from[k], from['v' + k], to[k], spring, t);
    return at;
}
// Where a panel's glass is while it, or what it lies on, moves: worked out from the spring. Asked of the page in every
// frame, all that moves was styled anew each time, 84ms of the 750 a tab takes. `o`: how much of it there is.
// The renderer has already found the page's position for this frame. Reading scrollY again after
// the panel and its cover moved makes Chrome update their styles in the middle of drawing.
window.glassPoseOf = (el, pageY = scrollY) => {
    if (!_moving.size) return null;
    let by = el;
    while (by && !_moving.has(by)) by = by.parentElement;
    if (!by) return null;
    const mine = _moving.get(by), at = _where(mine, 0), rest = (mine.rest ||= new Map());
    let r = rest.get(el);
    if (!r) {
        // Its place at rest, and the middle it is scaled around: asked once, and the movement taken out of it.
        const b = el.getBoundingClientRect(), c = by === el ? b : by.getBoundingClientRect(), cx = c.left + c.width / 2 - at.x, cy = c.top + c.height / 2 - at.y;
        r = { x: (b.left - c.left - c.width / 2) / at.z, y: (b.top - c.top - c.height / 2) / at.z, w: b.width / at.z, h: b.height / at.z, cx, cy, sy: pageY, held: !!by.closest('.page-past') };
        rest.set(el, r);
    }
    return { left: r.cx + at.x + r.x * at.z, top: r.cy + at.y + r.y * at.z - (r.held ? 0 : pageY - r.sy), width: r.w * at.z, height: r.h * at.z, o: _seen(mine, 0), out: mine.out };
};
const _FADES = { w: 1, z: 1 };          // Motion.OUT, as a spring
function _seen(mine, ahead) {
    const [o0, o1, ms] = mine.dims, p = Math.max(0, Math.min(1, (_elapsed(mine) + ahead - mine.wait) / ms));
    return p >= 1 ? o1 : o0 + (o1 - o0) * (o1 ? Motion.at(0, 0, 1, _FADES, 7.6 * p)[0] : p);
}

function _settle(el, mine = _moving.get(el)) {
    if (!mine || _moving.get(el) !== mine) return;
    _moving.delete(el);
    mine.anim.cancel();
    mine.fade.cancel();
    el.style.willChange = '';
    if (window.trackGlassMotion) trackGlassMotion(el, false);
}
function _comeIn(el, from, speed, bounce, delay) {
    _settle(el);
    const mine = _move(el, { ..._REST, ...from }, _REST, Motion.spring(_SPRING_S, bounce), speed, _FRONT_IN.fade, [0, 1], Math.max(0, delay));
    mine.anim.onfinish = () => _settle(el, mine);
}
// With the front, from the side `dir` (1: from the right, the next tab); 0 on a first load: from below.
function _allComeIn(els, dir, far, after, { top, within } = {}) {
    const k = within ? { ..._FRONT_IN, down: within, across: within } : _FRONT_IN, way = _mix(_FROM_SIDE.way, far);
    for (const [el, wait] of _inTurn(els, dir || 1, k, top)) {
        if (dir) _comeIn(el, { x: dir * way, z: _mix(_FROM_SIDE.small, far) }, _mix(_FROM_SIDE.speed, far), _mix(_FROM_SIDE.bounce, far), after + wait);
        else _risesIn(el, 1, after + wait);
    }
}
// `up` 1: from below, the page is scrolled down; -1 from above.
function _risesIn(el, up, delay = 0) {
    const { way, speed, small, bounce } = _FROM_BELOW;
    _comeIn(el, { y: up * way, z: small }, speed, bounce, delay);
}
// Out of the way, with the front. Returns ms until they are gone.
// A page that is still coming in goes from where it is, as fast and as large as it is, and all of it now: made to wait
// for the front, what was moving stood still first and then shot off.
function _allGoOut(els, dir, far, where, k = _FRONT_OUT) {
    const to = { ..._REST, x: -dir * _mix(_FROM_SIDE.way, far), z: _FRONT_OUT.size };
    if (els.some((el) => _moving.has(el))) {
        // The screen goes on while the page is at work, and here it is still the time of the last frame: cards that were half
        // in already were taken for not there yet, and went out. So all is asked where it will be as this is shown.
        const then = performance.now() + _SHOWN, ahead = then - document.timeline.currentTime;
        for (const el of els) {
            const was = _moving.get(el), from = was ? _where(was, ahead) : _REST, o = was ? _seen(was, ahead) : 1;
            _settle(el);
            const now = _turn(el, from, to, _TURNS.spring, _TURNS.fade, [o, 0]);
            // From that very moment. By itself it begins with the next frame that is drawn, and all of it stood still for two.
            now.anim.startTime = now.fade.startTime = now.t0 = then;
        }
        return _TURNS.fade;
    }
    const turns = _inTurn(els, dir, k, _PAGE_TOP, where);
    for (const [el, wait] of turns) _move(el, _REST, to, _FRONT_OUT.spring, 0, _FRONT_OUT.fade, [1, 0], wait);
    return Math.max(0, ...turns.map(([, wait]) => wait)) + _FRONT_OUT.fade;
}

// What of a page or a view is in sight and moves by itself: the topmost of all that has come in, and where each lies.
function _inSightOf(root) {
    Hover.stop();       // what is held up has a transform of its own, and would stay behind
    const where = new Map(), seen = [...root.querySelectorAll('.animate-in')].filter((el) => {
        const r = el.getBoundingClientRect();
        where.set(el, r);
        return r.width > 0 && r.bottom > -_SIGHT_MARGIN && r.top < window.innerHeight + _SIGHT_MARGIN;
    }), all = new Set(seen);
    return { seen, where, own: seen.filter((el) => { for (let p = el.parentElement; p && p !== root; p = p.parentElement) if (all.has(p)) return false; return true; }) };
}
// A view is leaving sideways, only what is in sight of it. Returns ms until it is gone.
function _markLeaving(view, dir) {
    const { seen, own, where } = _inSightOf(view);      // asked before it is marked: after that, all of it is styled anew for the answer
    seen.forEach((el) => el.classList.add('leaving'));
    view.classList.add('view-leaves');      // what only comes in sight now, on the way to the top, is not shown any more
    return _allGoOut(own, dir, 0, where, _VIEW_OUT);
}

// It was on its way out and is wanted after all: back from where it is, as fast as it is. Or the other way round (`to`, `o1`).
function _turnBack(el, to = _REST, o1 = 1) {
    const was = _moving.get(el);
    if (!was) return;
    const then = performance.now() + _SHOWN, ahead = then - document.timeline.currentTime, from = _where(was, ahead), o = _seen(was, ahead);
    _settle(el);
    const now = _turn(el, from, to, _TURNS.spring, _TURNS.fade, [o, o1]);
    now.anim.startTime = now.fade.startTime = now.t0 = then;
    if (o1) now.anim.onfinish = () => _settle(el, now);
}

// One view makes way for another on the same page (table and grid, All and By Game): what is in sight of `from`
// slides out as it does with a tab, and then `show` puts `to` in its place; it gets the side to come in from, or
// 0 if nothing left. Switched back before that, `from` slides back and nothing else has happened.
let _viewExit = null;       // { from, to } while something leaves
function leaveView(from, to, forward, show) {
    const was = _viewExit;
    if (was && was.to === to) return;
    _viewExit = null;
    if (was) {
        const back = was.from === to;
        _stopLeaving(was.from, back ? _turnBack : _settle);
        if (back) return;
    }
    if (!from.offsetWidth || LiquidMotion.reduced()) { show(0); Sight.look(); return; }
    const mine = _viewExit = { from, to };
    const gone = _markLeaving(from, forward ? 1 : -1);
    // Counted from the first frame that shows it, or a slow one swallows it. Not before all of it has faded: after two
    // thirds of the time the last cards were cut off at 70%.
    requestAnimationFrame(() => setTimeout(() => {
        if (_viewExit !== mine) return;
        _viewExit = null;
        show(forward ? 1 : -1);
        _stopLeaving(from);         // it is hidden by now
        Sight.look();               // what was away in the other has stayed away: what is needed of it now is put back
    }, gone - 12));
}
function _stopLeaving(view, how = _settle) {
    view.classList.remove('view-leaves');
    view.querySelectorAll('.leaving').forEach((el) => { el.classList.remove('leaving'); how(el); });
}
onPageLeave(() => { _viewExit = null; });

// It is put away, far out of sight (sight.js): neither waits for it any more.
function unwatchReveal(el) {
    if (_scrollAnimObs) _scrollAnimObs.unobserve(el);
    if (_appendRevealObs) _appendRevealObs.unobserve(el);
}

function _layoutTop(el) {
    let top = -window.scrollY;
    for (let e = el; e; e = e.offsetParent) top += e.offsetTop;
    return top;
}

function initScrollAnimations(root, forceStagger = false, keepGen = false) {
    if (_scrollAnimObs) { _scrollAnimObs.disconnect(); _scrollAnimObs = null; }

    const scope = root || document;
    const isInitialLoad = !root || forceStagger;
    const els = scope.querySelectorAll(ANIM_SEL);
    if (!els.length) return;

    // keepGen: don't increment the global counter. Used by _reapplyEntranceDir for async
    // sub-page content (e.g. grid fetched after SPA nav) so it doesn't cancel the still-
    // in-flight stagger cascade for the main page elements (filters, header, etc.).
    if (!keepGen) ++_scrollAnimGen;
    const gen = _scrollAnimGen;

    // Initial DCL: first paint already happened — run synchronously.
    // htmx swaps: use rAF so new DOM is composited before reading rects.
    const schedule = (isInitialLoad && !root) ? fn => fn() : fn => requestAnimationFrame(fn);

    schedule(() => {
        if (_scrollAnimGen !== gen) return; // superseded by a newer initScrollAnimations call

        const viewH = window.innerHeight;

        // CSS --i stagger is suppressed (transitionDelay forced to '0ms') so JS setTimeout
        // is the sole timing source. Without this, CSS delay stacks on top of observer fire
        // time — visible lag on deeply-indexed rows (e.g. row 15 → 750ms wait).
        const stagger = _cssDur('--stagger') || 50;
        const unit = Math.round(stagger * 0.8); // ~48ms per step, above 50ms perception threshold

        const obs = new IntersectionObserver((entries) => {
            _revealTogether(entries, obs, unit, () => _scrollAnimGen === gen);   // captured local — never stale
        }, { threshold: 0, rootMargin: '0px 0px -40px 0px' });
        _scrollAnimObs = obs;

        const aboveFold = [];

        els.forEach(el => {
            if (el.classList.contains('animate-in')) return;
            const rect = el.getBoundingClientRect();
            // Sequenced by initCaptureGroupAnimations, but for what a tab brings in with the page.
            if (el.closest('.captures-game-group') && !(_enterDir && rect.bottom > 0 && rect.top < viewH + 120)) return;
            if (rect.width === 0 && rect.height === 0) return; // skip display:none containers

            const isGameRow = el.classList.contains('game-row');
            const topEdge = isGameRow ? _scrollRevealTopExit : 0;
            const botEdge = isGameRow ? viewH : viewH + 120;
            // A row by its place in the layout, as initEdgeScale does: it waits lower than it will lie, so the last one
            // in the window was taken for one outside, and was there before those above it.
            const top = isGameRow ? _layoutTop(el) : rect.top;

            if (top > topEdge && top < botEdge) {
                aboveFold.push(el);
            } else if (!isGameRow) {
                obs.observe(el);
            } else {
                el.dataset.revealed = '1';
            }
        });

        if (isInitialLoad && aboveFold.length > 0) {
            _cascadeAboveFold(aboveFold, unit, !root, gen);
        } else {
            // Set transitionDelay to '0ms' to suppress the CSS --i stagger before adding
            // animate-in. Without this, the CSS calc(var(--i) * var(--stagger)) rule on
            // .anim-stagger children persists and staggers the EXIT animation when the user
            // navigates away — the same fix applied to grid cards in the htmx:afterSwap handler.
            aboveFold.forEach(el => {
                el.style.transitionDelay = '0ms';
                el.classList.add('animate-in');
            });
        }
    });
}

// Staggered entrance cascade for above-fold elements on initial load or tab switch.
// Splits elements into leaders (top-level animated elements) and dependents (animated
// children of other animated elements). Leaders stagger in DOM order; dependents commit
// instantly, hidden behind their parent's opacity until the parent animates in.
// gen is passed through to setTimeout guards so stale timers from superseded calls bail early.
function _cascadeAboveFold(aboveFold, unit, isFirstPaint, gen) {
    const aboveFoldSet = new Set(aboveFold);
    const dir = _enterDir;

    const leaders = [];
    const dependents = [];
    for (const el of aboveFold) {
        let ancestor = el.parentElement;
        let isDependent = false;
        while (ancestor) {
            if (aboveFoldSet.has(ancestor)) { isDependent = true; break; }
            ancestor = ancestor.parentElement;
        }
        (isDependent ? dependents : leaders).push(el);
    }

    // Dependents: commit to animate-in instantly with no transition (hidden by parent opacity).
    // After the rAF restores `transition: ''`, lock transitionDelay to '0ms' inline — same
    // reason as leaders and _queueReveal. CSS rules like
    //   .achievements-grid.anim-stagger > .ach-card { transition-delay: calc(var(--i)*25ms) }
    // would otherwise persist and stagger the EXIT transition. With many cards (var(--i)=50+)
    // the exit delay exceeds the SPA nav duration and the bottom rows never visibly fade —
    // they vanish with the page. Order matters: setting transitionDelay BEFORE the
    // `style.transition = ''` shorthand clear gets wiped, since clearing the shorthand
    // resets every transition-* longhand. Set it AFTER the restore for it to stick.
    if (dependents.length) {
        dependents.forEach(el => el.style.transition = 'none');
        dependents.forEach(el => el.classList.add('animate-in'));
        requestAnimationFrame(() => {
            dependents.forEach(el => {
                el.style.transition = '';
                el.style.transitionDelay = '0ms';
            });
        });
    }

    if (_reducedMotion) leaders.forEach((el) => el.classList.add('animate-in'));
    else {
        // In their last state at once: what moves them is laid over it. (The title of a page just loaded is there from the
        // first moment, animations.css: it would go out and come in again.)
        leaders.forEach(el => { el.style.transition = 'none'; el.classList.add('animate-in'); });
        _allComeIn(isFirstPaint ? leaders.filter((el) => !el.matches('hgroup')) : leaders, dir, _enterFar, _enterAfter, { top: _enterWithin ? undefined : _PAGE_TOP, within: _enterWithin });
        requestAnimationFrame(() => leaders.forEach(el => { el.style.transition = ''; el.style.transitionDelay = '0ms'; }));
    }

    _enterWithin = _enterFar = _enterAfter = 0;
    _enterDir = 0; // consumed — only the first initScrollAnimations call per nav uses it
}

// ─── Rows of the library ──────────────────────────────────────────────────────
// They come in and go out at the edges of the window, and shrink towards them. Both go by one thing: where the
// layout has a row, in this very frame (initEdgeScale). Two observers used to say when; they went by where a row
// is drawn, which the slide itself changes, and spoke late, and once: a row that slid just then stayed away for
// good, and on the way to the top the first four rows were missing.
// _scrollRevealTopExit is also used by initScrollAnimations for the first cascade.

let _cachedNavH = 56;
let _cachedTheadH = 35;
let _scrollRevealTopExit = _cachedNavH + _cachedTheadH + 60;

function _refreshScrollRevealHeights() {
    const nav = document.querySelector('.xbox-nav');
    const thead = document.querySelector('.game-table thead');
    _cachedNavH = nav ? nav.offsetHeight : 56;
    _cachedTheadH = thead ? thead.offsetHeight : 35;
    _scrollRevealTopExit = _cachedNavH + _cachedTheadH + 60;
}

// Debounce the resize handler: _refreshScrollRevealHeights reads offsetHeight on two
// elements — firing on every resize event (up to 60/s during window drag) causes
// unnecessary forced layout reads. A 120ms trailing debounce fires once the user
// pauses, which is sufficient for the scroll-reveal threshold to stay accurate.
let _rrResizeTimer = 0;
window.addEventListener('resize', () => {
    clearTimeout(_rrResizeTimer);
    _rrResizeTimer = setTimeout(_refreshScrollRevealHeights, 120);
}, { passive: true });
// Defer the initial offsetHeight reads off the DCL critical path via rAF.
document.addEventListener('DOMContentLoaded', () => {
    requestAnimationFrame(_refreshScrollRevealHeights);
});

const ROW_REENTER_MS = 340;
const ROW_EXIT_MS = 240;

// Continuously scales game rows down as they approach the top/bottom viewport edges.
// Each scroll frame finds the rows near the window by halving the list, so the cost does
// not grow with its length, and rows added later need no setup. --edge-scale is written
// to a row only when the value changes.

let _edgeScaleCleanup = null;

function initEdgeScale() {
    if (_edgeScaleCleanup) _edgeScaleCleanup();

    const tbody = document.getElementById('game-table-body');
    if (!tbody) return;
    const tableWrap = document.getElementById('library-table-wrap');

    // _cachedNavH/_cachedTheadH are kept fresh by _refreshScrollRevealHeights (DOMContentLoaded
    // + debounced resize). Reading offsetHeight here would duplicate the same forced layout.
    const topBound = _cachedNavH + _cachedTheadH;
    const FADE_ZONE = 207;          // from where its middle is as it appears, 13px inside, to its full size
    const MIN_SCALE = 0.96;
    const ACTIVE_MARGIN = 220;

    const RESTED = 150;             // ms without a step: the scroll is over
    const STRIP = 60, SEEN = 48;    // px at the edge in which a row goes; and that are to be seen of it as it comes
    let ticking = false, lastY = window.scrollY, were = new Set();

    // While its size changes a row keeps the pixels it has: Chrome drew all of it anew at every step, most of what a
    // scroll had it draw. At rest it is drawn at the size it has. Only one that lies there: what was still small as it
    // came in went on with those pixels, and its text was soft.
    const kept = new Set(), came = new WeakMap();       // row → when it came or went last
    let rests = 0;
    function keep(row) {
        if (!row.classList.contains('animate-in') || performance.now() - (came.get(row) || 0) < ROW_REENTER_MS + 60) return;
        if (!kept.has(row)) { kept.add(row); row.style.willChange = 'scale'; }
        clearTimeout(rests);
        rests = setTimeout(() => kept.forEach(letGo), RESTED);
    }
    function letGo(row) {
        kept.delete(row);
        row.style.willChange = '';
    }

    // Quicker than a first entrance: every running transition costs a restyle of its row in every frame. Flying
    // past, a row has a few frames on screen: it is simply there or not.
    function put(row, shown, atTop, ms) {
        const { classList: c, style } = row, dur = (_scrollingFast() ? 0 : ms) + 'ms';
        if (style.transitionDelay !== '0ms') style.transitionDelay = '0ms';
        if (style.transitionDuration !== dur) style.transitionDuration = dur;
        c.toggle('reveal-top', atTop);      // the way it slides
        c.toggle('animate-in', shown);
        came.set(row, performance.now());
        if (!shown) row.dataset.revealed = '1';
    }

    // After Lenis has moved the page, and before the glass is drawn (__rowMutationQueue, _shell_main_close.html).
    function update() {
        ticking = false;
        if (!tbody.isConnected || tableWrap.style.display === 'none') return;
        Sight.now();        // the rows near the window are there
        const all = Sight.laid(tbody);
        let first = null;
        for (const el of all) if (el.offsetParent && el.classList.contains('game-row')) { first = el; break; }
        if (!first) return;

        const vpH = window.innerHeight, y = window.scrollY, dy = y - lastY;
        const ahead = Math.max(-400, Math.min(400, dy * 2));     // a jump is not a speed
        const botBound = vpH, topOut = _scrollRevealTopExit;
        lastY = y;

        // offsetTop is the LAYOUT position: getBoundingClientRect has the entrance slide
        // and the shrink itself in it. The rows share their offsetParent chain (the list
        // and everything above it), so walk it once, from a row that is there: the list's first child is not
        // rendered and has none, and every row came and went 48px too low. (The list itself has another one than its
        // rows.) Reads first, then writes.
        let listTop = -y;
        for (let cur = first.offsetParent; cur; cur = cur.offsetParent) listTop += cur.offsetTop;
        const margin = ACTIVE_MARGIN + Math.abs(ahead);
        let lo = 0, hi = all.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (listTop + all[mid].offsetTop + all[mid].offsetHeight < -margin) lo = mid + 1;
            else hi = mid;
        }
        const near = new Map();   // row → [top, bottom] in the window
        for (let i = lo, row; (row = all[i]); i++) {
            const top = listTop + row.offsetTop;
            if (top > vpH + margin) break;
            if (row.classList.contains('game-row')) near.set(row, [top, top + row.offsetHeight]);
        }

        for (const [row, [top, bottom]] of near) {
            const shown = row.classList.contains('animate-in');
            let show = shown;
            if (bottom > topOut && top < vpH - STRIP) show = true;
            // At an edge it depends on the way: what comes in is there (two frames early), what leaves goes. Once in
            // it stays in: the look ahead shrinks as the scroll slows down, and a row went on, off and on again.
            else if (dy > 0) show = bottom > topOut && (shown || top < vpH - SEEN + ahead);
            else if (dy < 0) show = top < vpH - STRIP && (shown || bottom > topBound + SEEN + ahead);
            else if (bottom < _cachedNavH || top > vpH) show = false;
            // One that has not been shown yet has its turn in the first cascade.
            if (show !== shown && (shown || row.dataset.revealed)) put(row, show, (top + bottom) / 2 < (topBound + vpH) / 2, show ? ROW_REENTER_MS : ROW_EXIT_MS);
        }
        for (const row of were) if (!near.has(row) && row.classList.contains('animate-in')) put(row, false, false, 0);
        for (const row of kept) if (!near.has(row)) letGo(row);
        were = new Set(near.keys());

        for (const [row, [top, bottom]] of near) {
            const mid = (top + bottom) / 2, closest = Math.min(mid - topBound, botBound - mid) - 13;

            let s;
            if (closest >= FADE_ZONE) {
                s = 1;
            } else if (closest <= 0) {
                s = MIN_SCALE;
            } else {
                const t = closest / FADE_ZONE;
                s = MIN_SCALE + (1 - MIN_SCALE) * (1 - (1 - t) * (1 - t));
            }

            // In steps of a third of a pixel at either end: nothing smooths them, and coarser ones are seen.
            const quant = Math.round(s * 2000) / 2000;
            if (row.__edgeScaleQ !== quant) {
                const lay = row.__edgeScaleQ !== undefined;      // or it has just been put there
                row.__edgeScaleQ = quant;
                row.style.setProperty('--edge-scale', quant.toFixed(4));
                if (lay) keep(row);
                if (window.followGlass) followGlass(row);
            }
        }
    }

    function look() { if (!ticking) { ticking = true; window.__rowMutationQueue.push(update); } }

    // The page also moves without a scroll: a filter's chips take a second line, new rows arrive.
    const main = _getMain(), moved = new ResizeObserver(look);
    if (main) moved.observe(main);
    window.addEventListener('scroll', look, { passive: true });
    window.addEventListener('resize', look, { passive: true });
    if (window.lenis) lenis.on('scroll', look);     // in the frame it moves the page, not in the next
    look();         // the rows in the window now

    // Or it keeps its list in memory long after the page is gone. So would any function made in here.
    _edgeScaleCleanup = () => {
        moved.disconnect();
        clearTimeout(rests);
        window.removeEventListener('scroll', look);
        window.removeEventListener('resize', look);
        if (window.lenis) lenis.off('scroll', look);
        _edgeScaleCleanup = null;
    };
}

// ─── Captures by-game group animations ───────────────────────────────────────
// The by-game view sequences each group's elements individually rather than via
// initScrollAnimations — required because animated parent containers would create
// stacking contexts that break backdrop-filter compositing on glass children.
//
// Same gen-counter pattern: incremented on each initCaptureGroupAnimations call,
// passed to _fireGroupElements so stale timers from superseded calls bail early.

let _captureGroupObs = null;
let _captureGroupGen = 0;

function _fireGroupElements(group, baseDelay, itemUnit, gen) {
    const animEls = Array.from(group.querySelectorAll(ANIM_SEL))
        .filter(el => !el.classList.contains('animate-in'));
    if (!animEls.length) return;

    // Pre-read all rects before the sort comparator runs.
    // Sorting with getBoundingClientRect() inside the comparator triggers O(n log n) layout
    // reads — one per comparison. Batching them first reduces that to a single O(n) flush.
    const rectOf = new Map(animEls.map(el => [el, el.getBoundingClientRect()]));
    animEls.sort((a, b) => {
        const ra = rectOf.get(a), rb = rectOf.get(b);
        return (ra.top - rb.top) || (ra.left - rb.left);
    });
    // Through the shared queue: a few per frame, and no entrance while the page flies past.
    if (_scrollingFast()) { animEls.forEach(_queueReveal); return; }
    animEls.forEach((el, idx) => {
        setTimeout(() => {
            if (_captureGroupGen !== gen) return; // stale — discard
            _queueReveal(el);
        }, baseDelay + idx * itemUnit);
    });
}

function initCaptureGroupAnimations(scope) {
    if (_captureGroupObs) { _captureGroupObs.disconnect(); _captureGroupObs = null; }

    const groups = Array.from((scope || document).querySelectorAll('.captures-game-group'));
    if (!groups.length) return;

    const gen = ++_captureGroupGen;

    requestAnimationFrame(() => {
        if (_captureGroupGen !== gen) return; // superseded

        const stagger = _cssDur('--stagger') || 60;
        const groupUnit = Math.max(stagger, 80);
        const itemUnit  = Math.round(stagger * 0.8);
        const viewH = window.innerHeight;

        const aboveGroups = [];
        const belowGroups = [];
        for (const group of groups) {
            const rect = group.getBoundingClientRect();
            if (rect.width === 0 && rect.height === 0) continue;
            (rect.top < viewH + 40 ? aboveGroups : belowGroups).push(group);
        }

        aboveGroups.forEach((group, gIdx) => _fireGroupElements(group, gIdx * groupUnit, itemUnit, gen));

        const captureObs = new IntersectionObserver((entries) => {
            for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                captureObs.unobserve(entry.target); // captured local — never stale
                _fireGroupElements(entry.target, 0, itemUnit, gen);
            }
        }, { threshold: 0, rootMargin: '0px 0px -40px 0px' });
        _captureGroupObs = captureObs;

        belowGroups.forEach(group => captureObs.observe(group));
    });
}

// ─── Reset animations ─────────────────────────────────────────────────────────
// Clears animate-in state before re-triggering (used by library view toggle).
// The hidden state is committed over two rAFs instead of a synchronous layout read,
// which preserves the same replayed entrance animations without blocking the toggle.
let _resetAnimGen = 0;
function _resetAnimations(scope, onReady) {
    // Narrow to elements actually IN a visible/triggered state — untouched
    // hidden elements don't need class removal or a transition override,
    // which shrinks the pending-style-invalidation batch the staged reset must commit.
    const els = Array.from(scope.querySelectorAll(
        ':is(.animate-in, .reveal-top, [data-revealed]):not(.put-away)'
    ));
    if (!els.length) {
        if (typeof onReady === 'function') onReady();
        return;
    }
    const gen = ++_resetAnimGen;
    els.forEach(el => {
        el.style.transition = 'none';
        el.classList.remove('animate-in', 'reveal-top');
        el.style.transitionDelay = '';
        delete el.dataset.revealed;
    });
    requestAnimationFrame(() => {
        if (_resetAnimGen !== gen) return;
        requestAnimationFrame(() => {
            if (_resetAnimGen !== gen) return;
            els.forEach(el => el.style.transition = '');
            if (typeof onReady === 'function') onReady();
        });
    });
}

