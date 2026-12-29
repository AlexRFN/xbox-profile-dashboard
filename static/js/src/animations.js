// === animations.js ===
// Scroll-triggered animations, row scroll-reveal, edge scale, capture group animations,
// and directional page entrance. Depends on: utils.js (_cssDur).
// globals: initScrollAnimations, initEdgeScale,
//          initCaptureGroupAnimations, _resetAnimations, _reapplyEntranceDir, leaveView, enterFrom

// ─── Shared selector ──────────────────────────────────────────────────────────
const ANIM_SEL = '.anim-blur-rise, .anim-blur-scale, .anim-slide-blur, .anim-drop, .anim-pop, .anim-grow';

// ─── Directional entrance state ───────────────────────────────────────────────
// Written by initPageEntrance() (nav.js) before initScrollAnimations() runs.
// _tabEnterClass     — consumed by the first initScrollAnimations call for above-fold leaders.
// _lastTabEnterClass — survives that call so async content (grid fetched after SPA nav)
//                     can still receive the correct direction via _reapplyEntranceDir.
// Scroll-revealed elements never receive this — they always animate vertically.
let _tabEnterClass = null;
let _lastTabEnterClass = null;
let _enterWithin = 0;            // ms: all of the next cascade has begun by then (a view switch; a page takes its time)

// Re-apply the saved entrance direction for async content (e.g. grid fetched after SPA nav).
// Passes keepGen=true so the global _scrollAnimGen is NOT incremented — this prevents
// cancelling the still-in-flight stagger cascade for the main page elements that were
// queued by the earlier initScrollAnimations(main, true) call.
function _reapplyEntranceDir(root) {
    if (_lastTabEnterClass) {
        _tabEnterClass = _lastTabEnterClass;
        _lastTabEnterClass = null;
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
const _scrollingFast = () => _scrollSpeed() > _REVEAL_FAST_SCROLL_V;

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
    if (el.style.transitionDelay !== '0ms') el.style.transitionDelay = '0ms';
    el.classList.add('animate-in');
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

// The page is leaving sideways: only what is in sight slides (animations.css .leaving).
function _markLeaving(main) {
    Hover.stop();       // what is held up has a transform of its own, and would stay behind
    const seen = Array.from(main.querySelectorAll('.animate-in')).filter(_inSight);
    seen.forEach((el) => el.classList.add('leaving'));
}

// One view makes way for another on the same page (table and grid, All and By Game): what is in sight of `from`
// slides out as it does with a tab, and then `show` puts `to` in its place; it gets the class to come in by, or
// null if nothing left. Switched back before that, `from` slides back and nothing else has happened.
let _viewExit = null;       // { from, to } while something leaves
function leaveView(from, to, forward, show) {
    const was = _viewExit;
    if (was && was.to === to) return;
    _viewExit = null;
    if (was) {
        _stopLeaving(was.from);
        if (was.from === to) return;
    }
    if (!from.offsetWidth || LiquidMotion.reduced()) { show(null); return; }
    const mine = _viewExit = { from, to };
    _markLeaving(from);
    from.classList.add(forward ? TAB_EXIT_FWD : TAB_EXIT_BACK);
    // Counted from the first frame that shows it, or a slow one swallows it. It has faded after two thirds of
    // its time: waiting for the rest left the page empty.
    requestAnimationFrame(() => setTimeout(() => {
        if (_viewExit !== mine) return;
        _viewExit = null;
        show(forward ? 'tab-enter-forward' : 'tab-enter-back');
        _stopLeaving(from);         // it is hidden by now
    }, _cssDur('--dur-exit') * 2 / 3));
}
function _stopLeaving(view) {
    view.classList.remove(TAB_EXIT_FWD, TAB_EXIT_BACK);
    view.querySelectorAll('.leaving').forEach((el) => el.classList.remove('leaving'));
}
onPageLeave(() => { _viewExit = null; });

// Where an entrance starts, for elements that are not revealed yet.
function enterFrom(els, cls) {
    if (!cls) return;
    els.forEach((el) => { el.style.transition = 'none'; el.classList.add(cls); });
    requestAnimationFrame(() => els.forEach((el) => { el.style.transition = ''; }));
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
            if (el.closest('.captures-game-group')) return; // sequenced by initCaptureGroupAnimations
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 && rect.height === 0) return; // skip display:none containers

            const isGameRow = el.classList.contains('game-row');
            const topEdge = isGameRow ? _scrollRevealTopExit : 0;
            const botEdge = isGameRow ? viewH : viewH + 120;

            if (rect.top > topEdge && rect.top < botEdge) {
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
    const MAX_CASCADE = 500;
    const aboveFoldSet = new Set(aboveFold);
    const enterClass = _tabEnterClass;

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
        if (enterClass) dependents.forEach(el => el.classList.add(enterClass));
        dependents.forEach(el => el.style.transition = 'none');
        dependents.forEach(el => el.classList.add('animate-in'));
        requestAnimationFrame(() => {
            dependents.forEach(el => {
                el.style.transition = '';
                el.style.transitionDelay = '0ms';
            });
        });
    }

    // A newer pass (a second click on the tab, a view switch) drops this one, but only
    // for elements that left with their page. One still here has nobody else to
    // reveal it: filter chips stayed invisible until the next page load.
    const stale = (el) => _scrollAnimGen !== gen && !el.isConnected;

    // Leaders: stagger sequentially in DOM order, compressed to fit MAX_CASCADE when many.
    const leaderUnit = _enterWithin ? Math.min(40, _enterWithin / leaders.length)
        : leaders.length <= 8 ? Math.max(unit, 80)
        : Math.max(Math.floor(MAX_CASCADE / leaders.length), 12);

    // Snap leaders to the directional entry position before re-enabling transitions.
    // Adding tab-enter-forward/back changes transform from translateY → translateX, which
    // fires the CSS transition between the two hidden states. When animate-in is added
    // milliseconds later, the interrupted position is still essentially translateY, so
    // the entrance plays as the vertical "fresh load" animation instead of horizontal.
    // transition:none + next-frame restore locks in the translateX start position first.
    function startLeaders() {
        leaders.forEach((el, idx) => {
            el.style.transitionDelay = '0ms';
            if (idx === 0 && isFirstPaint) {
                el.classList.add('animate-in'); // first element fires synchronously on true page load
            } else {
                const ms = idx * leaderUnit;
                if (ms === 0) {
                    // rAF instead of setTimeout(0): fires in the same vsync as the first glass
                    // frame so glass and content begin their entrance transitions together,
                    // eliminating the ~16ms window where content moves without glass behind it.
                    requestAnimationFrame(() => {
                        if (stale(el)) return;
                        el.classList.add('animate-in');
                    });
                } else {
                    setTimeout(() => {
                        if (stale(el)) return;
                        el.classList.add('animate-in');
                    }, ms);
                }
            }
        });
    }

    if (enterClass && leaders.length) {
        leaders.forEach(el => {
            el.style.transition = 'none';
            el.classList.add(enterClass);
        });
        requestAnimationFrame(() => {
            leaders.forEach(el => el.style.transition = '');
            if (leaders.every(stale)) return;
            startLeaders();
        });
    } else {
        startLeaders();
    }

    _enterWithin = 0;
    _tabEnterClass = null; // consumed — only the first initScrollAnimations call per nav uses it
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

const ROW_REENTER_MS = 420;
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
    const topBound = _cachedNavH + _cachedTheadH + 60;
    const FADE_ZONE = 160;
    const MIN_SCALE = 0.96;
    const ACTIVE_MARGIN = 220;

    const STRIP = 60;               // px at the edge in which a row comes and goes
    let ticking = false, lastY = window.scrollY, were = new Set();

    // Quicker than a first entrance: every running transition costs a restyle of its row in every frame. Flying
    // past, a row has a few frames on screen: it is simply there or not.
    function put(row, shown, atTop, ms) {
        const { classList: c, style } = row, dur = (_scrollingFast() ? 0 : ms) + 'ms';
        if (style.transitionDelay !== '0ms') style.transitionDelay = '0ms';
        if (style.transitionDuration !== dur) style.transitionDuration = dur;
        c.toggle('reveal-top', atTop);      // the way it slides
        c.toggle('animate-in', shown);
        if (!shown) { c.remove('tab-enter-forward', 'tab-enter-back'); row.dataset.revealed = '1'; }
    }

    // After Lenis has moved the page, and before the glass is drawn (__rowMutationQueue, _shell_main_close.html).
    function update() {
        ticking = false;
        if (!tbody.isConnected || tableWrap.style.display === 'none') return;
        const first = tbody.querySelector('.game-row');
        if (!first) return;

        const vpH = window.innerHeight, y = window.scrollY, dy = y - lastY;
        const ahead = Math.max(-400, Math.min(400, dy * 2));     // a jump is not a speed
        const botBound = vpH - 60, topOut = _scrollRevealTopExit;
        lastY = y;

        // offsetTop is the LAYOUT position: getBoundingClientRect has the entrance slide
        // and the shrink itself in it. The rows share their offsetParent chain (the list
        // and everything above it), so walk it once. Reads first, then writes.
        let listTop = -y;
        for (let cur = first.offsetParent; cur; cur = cur.offsetParent) listTop += cur.offsetTop;
        const all = tbody.children, margin = ACTIVE_MARGIN + Math.abs(ahead);
        let lo = 0, hi = all.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (listTop + all[mid].offsetTop + all[mid].offsetHeight < -margin) lo = mid + 1;
            else hi = mid;
        }
        const near = new Map();   // row → [top, bottom] in the window
        for (let row = all[lo]; row; row = row.nextElementSibling) {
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
            else if (dy > 0) show = bottom > topOut && (shown || top < vpH + ahead);
            else if (dy < 0) show = top < vpH - STRIP && (shown || bottom > topOut - 12 + ahead);
            else if (bottom < _cachedNavH || top > vpH) show = false;
            // One that has not been shown yet has its turn in the first cascade.
            if (show !== shown && (shown || row.dataset.revealed)) put(row, show, (top + bottom) / 2 < (topBound + vpH) / 2, show ? ROW_REENTER_MS : ROW_EXIT_MS);
        }
        for (const row of were) if (!near.has(row) && row.classList.contains('animate-in')) put(row, false, false, 0);
        were = new Set(near.keys());

        for (const [row, [top, bottom]] of near) {
            const mid = (top + bottom) / 2, closest = Math.min(mid - topBound, botBound - mid);

            let s;
            if (closest >= FADE_ZONE) {
                s = 1;
            } else if (closest <= 0) {
                s = MIN_SCALE;
            } else {
                const t = closest / FADE_ZONE;
                s = MIN_SCALE + (1 - MIN_SCALE) * (1 - (1 - t) * (1 - t));
            }

            // Quantize to ~13 discrete levels across the 0.96→1.0 range.
            // Visually seamless at 60fps but cuts per-frame style-property writes
            // ~30× vs toFixed(4) — edge-scale writes were the bulk of library-scroll
            // UpdateLayoutTree cost because Lenis's sub-pixel scroll made every
            // in-zone row produce a fresh value every frame.
            const quant = Math.round(s * 333) / 333;
            if (row.__edgeScaleQ !== quant) {
                row.__edgeScaleQ = quant;
                row.style.setProperty('--edge-scale', quant.toFixed(4));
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
        '.animate-in, .reveal-top, .tab-enter-forward, .tab-enter-back, [data-revealed]'
    ));
    if (!els.length) {
        if (typeof onReady === 'function') onReady();
        return;
    }
    const gen = ++_resetAnimGen;
    els.forEach(el => {
        el.style.transition = 'none';
        el.classList.remove('animate-in', 'reveal-top', 'tab-enter-forward', 'tab-enter-back');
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

// ─── Off-screen animation pause ──────────────────────────────────────────────
// Toggles `paused-offscreen` class on elements with infinite decorative animations
// (bar-shine, online-pulse) so
// the browser pauses their compositor work when they leave the viewport. CSS rule
// in animations.css uses animation-play-state: paused on this class + its pseudos.
// A single module-level observer is reused across SPA navigations; new elements are
// observed on each init call (WeakSet guards against double-observe).
const _PAUSE_OFFSCREEN_SEL = '.progress-bar-complete, .friend-status-ring.online, .ach-rarity-glow-legendary, .rarity-legendary';
let _pauseOffscreenObs = null;
const _pauseOffscreenSeen = new WeakSet();

function initOffscreenAnimationPause(scope) {
    if (!_pauseOffscreenObs) {
        _pauseOffscreenObs = new IntersectionObserver((entries) => {
            for (const entry of entries) {
                entry.target.classList.toggle('paused-offscreen', !entry.isIntersecting);
            }
        }, { rootMargin: '100px 0px' });
    }
    const root = scope || document;
    const els = root.querySelectorAll(_PAUSE_OFFSCREEN_SEL);
    for (let i = 0; i < els.length; i++) {
        const el = els[i];
        if (_pauseOffscreenSeen.has(el)) continue;
        _pauseOffscreenSeen.add(el);
        _pauseOffscreenObs.observe(el);
    }
}

// Drop IO observations for nodes that are about to be removed by an htmx swap.
// IntersectionObserver holds strong refs to its targets, so without this the
// detached subtree can't be GC'd until the IO itself is collected — which never
// happens for this module-singleton. Walking the outgoing subtree on beforeSwap
// is cheaper than maintaining a parallel iterable Set alongside the WeakSet.
document.body.addEventListener('htmx:beforeSwap', (evt) => {
    if (!_pauseOffscreenObs) return;
    const target = evt.target;
    if (!target || !target.querySelectorAll) return;
    const stale = target.querySelectorAll(_PAUSE_OFFSCREEN_SEL);
    for (let i = 0; i < stale.length; i++) {
        _pauseOffscreenObs.unobserve(stale[i]);
        _pauseOffscreenSeen.delete(stale[i]);       // it may come back (dive.js)
    }
});
