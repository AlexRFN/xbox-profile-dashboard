// === infinite.js ===
// Infinite scroll: a single shared IntersectionObserver watches .inf-sentinel
// elements and fires their htmx request (hx-trigger="inf-load once") when they
// come within _INF_MARGIN of the viewport, or earlier while the page is at rest
// (_restTopUp) — content is fetched well before the
// user reaches the bottom, so scrolling never waits on the network.
//
// Each sentinel replaces ITSELF (hx-swap="outerHTML") with the next page of
// items plus a fresh sentinel pointing at the page after — or nothing when the
// list is exhausted. No OOB swaps, and no race with filter changes: a filter's
// innerHTML swap detaches any in-flight sentinel, so a late append response
// lands on a disconnected node and is a harmless no-op.
//
// Sentinels inside a display:none view (library table/grid toggle) have no
// layout box, so the observer never reports them intersecting; they arm
// automatically when their view becomes visible.
// globals: initRest, watchRest, takeAllRest, initInfiniteScroll, revealAppended, _mergeAchGroupContinuations, _mergeTimelineMonths, _mergeCaptureMonths
// depends on: animations.js (ANIM_SEL, _revealTogether, _arriveFinished)

const _INF_MARGIN = '1200px 0px';
let _infObs = null;
const _infSeen = new WeakSet();

// Fire a sentinel's htmx request, retrying until the swap replaces it.
// htmx attaches the inf-load listener during SETTLE (~20ms after the swap
// inserts the sentinel), but IntersectionObserver callbacks can run in the
// next rendering frame — triggering into that window loses the event and the
// append chain silently dies (reproduced: chain stalled at page 4 with an
// armed-but-deaf sentinel). Retrying is safe: hx-trigger="once" removes the
// listener after the first real fire, so extra triggers are no-ops, and a
// successful swap detaches the element, which stops the loop.
function _fireSentinel(el) {
    let tries = 0;
    const attempt = () => {
        if (!el.isConnected || typeof htmx === 'undefined') return;
        htmx.trigger(el, 'inf-load');
        if (++tries < 8) setTimeout(attempt, 150);
    };
    attempt();
}

function _infObserver() {
    if (_infObs) return _infObs;
    _infObs = new IntersectionObserver((entries) => {
        for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const el = entry.target;
            _infObs.unobserve(el);
            if (!el.isConnected) continue;
            _fireSentinel(el);
        }
    }, { rootMargin: _INF_MARGIN });
    return _infObs;
}

// Topping up at rest. The first batch ends 1-2 screens down, so the first scroll on
// nearly every page crossed the margin above and paid for the next batch in its first
// frames: that was the stutter when starting to scroll. A page that has been still for a
// moment fetches what a scroll is about to need; the observer remains for the rest.
const _INF_REST_PX = 3000;      // list left below the screen
const _INF_REST_MS = 600;
let _infRestTimer = 0;
function _restTopUp() {
    _infRestTimer = 0;
    if (document.hidden) return;
    for (const el of document.querySelectorAll('.inf-sentinel[hx-get]')) {
        const r = el.getBoundingClientRect();
        // No box: the list's other view, not shown.
        if ((!r.width && !r.height && !el.offsetParent) || r.top - window.innerHeight > _INF_REST_PX) continue;
        if (_infObs) _infObs.unobserve(el);
        _fireSentinel(el);      // its batch brings the next sentinel, and this runs again
    }
}
function _scheduleTopUp(delay) {
    clearTimeout(_infRestTimer);
    _infRestTimer = setTimeout(() => {
        if (window.requestIdleCallback) requestIdleCallback(_restTopUp, { timeout: 400 });
        else _restTopUp();
    }, delay);
}
window.addEventListener('scroll', () => _scheduleTopUp(_INF_REST_MS), { passive: true });

function initInfiniteScroll(root) {
    _scheduleTopUp(1200);       // past the entrance
    const scope = root || document;
    if (!scope.querySelectorAll) return;
    const els = scope.querySelectorAll('.inf-sentinel[hx-get]');
    for (let i = 0; i < els.length; i++) {
        const el = els[i];
        if (_infSeen.has(el)) continue;
        _infSeen.add(el);
        _infObserver().observe(el);
    }
}

// New sentinels arrive via htmx swaps (appends, filter swaps, SPA navs) and
// preload.js's short-circuit navigations. Scanning the whole document is
// cheap — at most a handful of sentinels exist at once, and the WeakSet
// skips already-observed ones.
//
// BOTH afterSwap and afterSettle are required (onSwapBatch listens to the two). preload.js's hover-cache
// short-circuit and popstate restore dispatch a synthetic afterSwap and never
// settle — listening only on afterSettle left every preload-path navigation
// with an unobserved (dead) sentinel until refresh. The afterSwap path is
// race-safe: preload.js runs htmx.process() synchronously before dispatching,
// and on the real XHR path _fireSentinel's retry covers the ~20ms settle gap.
onSwapBatch(() => initInfiniteScroll(document));
document.addEventListener('DOMContentLoaded', () => initInfiniteScroll(document));

// Drop observations for sentinels about to be removed by a swap — the IO holds
// strong refs to its targets, which would keep the detached subtree alive

document.body.addEventListener('htmx:beforeSwap', (evt) => {
    if (!_infObs) return;
    const target = evt.target;
    if (!target || !target.querySelectorAll) return;
    if (target.classList && target.classList.contains('inf-sentinel')) _infObs.unobserve(target);
    const stale = target.querySelectorAll('.inf-sentinel');
    for (let i = 0; i < stale.length; i++) { _infObs.unobserve(stale[i]); _infSeen.delete(stale[i]); }   // it may come back (dive.js)
});

// A list that is replaced goes at once, just before the new one comes. htmx says goodbye to every element in it, with an
// event each: 24,566 of a Timeline read far down, and the page stood still for 0.2s. On window: after all who look at the old one.
const LISTS = '#timeline, #game-table-body, #library-grid-wrap, #ach-grid-wrap, #captures-grid';
window.addEventListener('htmx:beforeSwap', ({ detail: { target, shouldSwap } }) => {
    if (shouldSwap && target.matches(LISTS)) target.replaceChildren();
});

// ─── Append reveal pipeline ───────────────────────────────────────────────────
// initScrollAnimations() is the wrong tool after an infinite-scroll append: it
// disconnects the page-wide scroll observer and bumps the generation counter,
// which (a) orphans every below-fold element OUTSIDE the appended container —
// their observer is gone, animate-in never arrives, they stay invisible — and
// (b) cancels the entrance cascade's pending timers when an append lands during
// page entry. The 1200px prefetch margin makes mid-entrance appends the common
// case (the timeline fires page 2 on load), so appends get their own purely
// ADDITIVE observer: it only ever watches not-yet-animated elements inside
// appended content and reveals them through the same rAF-capped queue
// (_queueReveal, 4 mutations/frame) the global pipeline uses.
let _appendRevealObs = null;
const _appendRevealSeen = new WeakSet();

function _appendRevealObserver() {
    if (_appendRevealObs) return _appendRevealObs;
    _appendRevealObs = new IntersectionObserver((entries) => {
        _revealTogether(entries, _appendRevealObs, Math.round((_cssDur('--stagger') || 50) * 0.8), (el) => el.isConnected);
    }, { threshold: 0, rootMargin: '0px 0px -40px 0px' });
    return _appendRevealObs;
}

function revealAppended(container, added) {
    const els = added || container.querySelectorAll(ANIM_SEL);
    const arriving = [];
    for (let i = 0; i < els.length; i++) {
        const el = els[i];
        if (el.classList.contains('animate-in') || _appendRevealSeen.has(el)) continue;
        _appendRevealSeen.add(el);
        if (el.classList.contains('game-row')) {
            // A row of the library comes in by its place in the window, once it is marked (initEdgeScale).
            el.dataset.revealed = '1';
        } else {
            arriving.push(el);
        }
    }
    if (!_arriveFinished(arriving)) arriving.forEach((el) => _appendRevealObserver().observe(el));
}

// Filter swaps replace containers holding observed-but-unrevealed elements;
// drop those observations so the IO doesn't pin the detached subtree in memory.
document.body.addEventListener('htmx:beforeSwap', (evt) => {
    if (!_appendRevealObs) return;
    const target = evt.target;
    if (!target || !target.querySelectorAll) return;
    const stale = target.querySelectorAll(ANIM_SEL);
    for (let i = 0; i < stale.length; i++) _appendRevealObs.unobserve(stale[i]);
});

// ─── What waits in a <template> ─────────────────────────────────────────────
// A list that came whole (macros.html `in_parts`): 1,000 friends, every game with captures, the covers of all finished
// games. All of it was styled and laid out for the few that are seen. The last one that is there is watched, and as it
// comes near the next ones follow it. Without a request, so they are there before they are looked for.
const _restLast = new Set();            // the elements watched
const _restObs = new IntersectionObserver((entries) => {
    for (const { isIntersecting, target } of entries) {
        if (!isIntersecting) continue;
        _restObs.unobserve(target);
        _restLast.delete(target);
        // A closed day of the Timeline: its lines are wanted once it is open (timeline.js).
        if (target.nextElementSibling?.dataset.rest && !target.closest('.tl-card:not(.open)')) _takeRest(target.nextElementSibling);
    }
}, { rootMargin: _INF_MARGIN });
function watchRest(tpl) {
    const last = tpl.previousElementSibling;
    if (!last || _restLast.has(last)) return;
    _restLast.add(last);
    _restObs.observe(last);
}
function _takeRest(tpl, all) {
    const list = tpl.parentElement, added = [...tpl.content.children].slice(0, all ? undefined : +tpl.dataset.rest);
    tpl.before(...added);
    if (tpl.content.childElementCount) watchRest(tpl); else tpl.remove();
    added.forEach((el) => { htmx.process(el); initBlurhash(el); });
    if (list.matches('.tw-wall')) initTrophyWall();
    else revealAppended(list, added.flatMap((el) => [el, ...el.querySelectorAll(ANIM_SEL)]).filter((el) => el.matches(ANIM_SEL)));
    if (list.id === 'captures-by-game-wrap') { _lightboxDirty = true; initRevealHighlight(list); }
    // To everybody else it is a list that has grown.
    list.dispatchEvent(new CustomEvent('htmx:afterSwap', { bubbles: true, detail: { target: list, elt: list } }));
}
const initRest = () => document.querySelectorAll('#main template[data-rest]').forEach(watchRest);
const takeAllRest = () => document.querySelectorAll('#main template[data-rest]').forEach((tpl) => _takeRest(tpl, true));
onSwapBatch(initRest);
document.addEventListener('DOMContentLoaded', initRest);
onPageGone((gone) => { for (const el of _restLast) if (gone(el)) { _restObs.unobserve(el); _restLast.delete(el); } });

// After a grouped-achievements append, the new batch can start with the same
// group (game/rarity) the previous page ended with. Merge adjacent duplicate
// groups so the header doesn't repeat at page boundaries — move the new
// group's cards into the previous group's grid and drop the duplicate shell.
function _mergeAchGroupContinuations(wrap) {
    const groups = wrap.querySelectorAll(':scope > [data-key]');
    for (let i = 1; i < groups.length; i++) {
        const prev = groups[i - 1];
        const cur = groups[i];
        if (prev.dataset.key !== cur.dataset.key || !prev.isConnected) continue;
        const prevGrid = prev.querySelector(':scope > :is(.ach-grid, .ach-rows)');
        const curGrid = cur.querySelector(':scope > :is(.ach-grid, .ach-rows)');
        if (prevGrid && curGrid) {
            while (curGrid.firstChild) prevGrid.appendChild(curGrid.firstChild);
        }
        cur.remove();
    }
}

// ─── Append-failure recovery ──────────────────────────────────────────────────
// `inf-load once` burns its trigger on the first fire regardless of outcome, and
// the observer unobserves the sentinel after firing — so a failed append (5xx or
// dropped connection) leaves a deaf, unobserved sentinel and the chain is dead
// until a full reload. Recover by re-arming: a sentinel CLONE is a fresh node
// with no consumed-`once` state, so cloning + htmx.process + re-observe revives
// the chain (a re-observed sentinel still in view re-fires next frame). One
// silent auto-retry absorbs a transient blip; a second failure swaps in a visible
// Retry control. responseError = HTTP non-2xx, sendError = network failure —
// both leave the sentinel un-swapped.
const _INF_RETRY_DELAY = 1500;

function _reviveSentinel(dead) {
    const fresh = dead.cloneNode(true);
    fresh.dataset.infRetries = String(parseInt(dead.dataset.infRetries || '0', 10) + 1);
    dead.replaceWith(fresh);
    if (typeof htmx !== 'undefined') htmx.process(fresh);
    _infObserver().observe(fresh);
    _infSeen.add(fresh);
}

function _showInfRetry(dead) {
    const isRow = dead.tagName === 'TR';
    // A fresh sentinel kept aside for when the user clicks Retry (counter reset).
    const reborn = dead.cloneNode(true);
    reborn.dataset.infRetries = '0';

    const retry = document.createElement(isRow ? 'tr' : 'div');
    retry.className = 'inf-retry';
    let host = retry;
    if (isRow) {
        const td = document.createElement('td');
        const oldTd = dead.querySelector('td');
        td.colSpan = oldTd ? oldTd.colSpan : 7;
        retry.appendChild(td);
        host = td;
    }
    host.innerHTML = '<span>Couldn’t load more.</span><button type="button" class="inf-retry-btn">Retry</button>';
    dead.replaceWith(retry);

    host.querySelector('.inf-retry-btn').addEventListener('click', () => {
        retry.replaceWith(reborn);
        if (typeof htmx !== 'undefined') htmx.process(reborn);
        _infObserver().observe(reborn);
        _infSeen.add(reborn);
        _fireSentinel(reborn);  // user asked for it — fire now, don't wait for re-intersect
    }, { once: true });
}

function _onSentinelError(evt) {
    const el = evt.detail && evt.detail.elt;
    if (!el || !el.classList || !el.classList.contains('inf-sentinel') || !el.isConnected) return;
    if (parseInt(el.dataset.infRetries || '0', 10) < 1) {
        setTimeout(() => { if (el.isConnected) _reviveSentinel(el); }, _INF_RETRY_DELAY);
    } else {
        _showInfRetry(el);
    }
}

document.body.addEventListener('htmx:responseError', _onSentinelError);
document.body.addEventListener('htmx:sendError', _onSentinelError);

// The Timeline's next page may go on with the month the last one ended in: its days join it, under one header.
function _mergeTimelineMonths(timeline) {
    for (const cur of timeline.querySelectorAll(':scope > .timeline-month')) {
        const prev = cur.previousElementSibling;
        if (!prev || prev.dataset.month !== cur.dataset.month) continue;
        prev.append(...cur.querySelectorAll(':scope > .tl-day'));
        cur.remove();
    }
}

// The same for captures: a month may go on, and in it the run of one game's day.
function _mergeCaptureMonths(list) {
    for (const cur of list.querySelectorAll(':scope > .captures-month')) {
        const prev = cur.previousElementSibling;
        if (!prev || prev.dataset.month !== cur.dataset.month) continue;
        const grid = prev.lastElementChild, more = cur.lastElementChild, run = more.firstElementChild;
        if ([...grid.querySelectorAll(':scope > .captures-run')].at(-1).dataset.run === run.dataset.run) run.remove();
        grid.append(...more.children);
        cur.remove();
    }
}
