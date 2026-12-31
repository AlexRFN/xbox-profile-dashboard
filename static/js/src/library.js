// === library.js ===
// Library view toggle (table/grid), clickable rows, export links,
// htmx event handlers for library/table swaps.
// globals: restoreLibraryView, setLibraryView, initClickableRows, updateExportLinks
// sets: _gridDirty, _tableDirty (read by nav.js htmx:afterSwap handler)

let _currentLibView = localStorage.getItem('libraryView') || 'table';
let _viewToggleSwap = false;
// Dirty flags: true = content needs re-fetch, false = cached content is current.
// Table starts clean (server-rendered); grid starts dirty (never fetched).
let _gridDirty = true;
let _tableDirty = false;
const LIBRARY_VIEW_CONFIG = {
    table: { endpoint: '/api/library/table', target: '#game-table-body' },
    grid: { endpoint: '/api/library/grid', target: '#library-grid-wrap' },
};

function _currentLibraryFilters() {
    return Object.fromEntries(
        Array.from(document.querySelectorAll('#filters [name]'))
            .filter(el => el.name && el.value)
            .map(el => [el.name, el.value])
    );
}

function _libraryViewConfig(view) {
    return LIBRARY_VIEW_CONFIG[view] || LIBRARY_VIEW_CONFIG.table;
}

function _libraryViewElements() {
    return {
        tableWrap: document.getElementById('library-table-wrap'),
        gridWrap: document.getElementById('library-grid-wrap'),
        toggle: document.getElementById('view-toggle'),
        filtersEl: document.getElementById('filters'),
    };
}

function _setLibraryToggleState(toggle, view) {
    if (!toggle) return;
    toggle.querySelectorAll('.view-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.view === view);
    });
}

function _syncLibraryRequestBindings(view, filtersEl) {
    // Bail on non-library pages. `.library-filter-input` is the shared chrome class
    // for any filter control (timeline/achievements reuse it); the library's own
    // filter container is `#filters` (aliased to filtersEl). If it's missing we're
    // on a different page and must not touch inputs that look similar.
    // Infinite-scroll sentinels need no retargeting — each view's sentinel is a
    // fixed element baked with its own endpoint and swap target.
    if (!filtersEl) return;
    const { endpoint, target } = _libraryViewConfig(view);
    filtersEl.querySelectorAll('.library-filter-input').forEach(el => {
        el.setAttribute('hx-get', endpoint);
        el.setAttribute('hx-target', target);
    });

    requestAnimationFrame(() => {
        htmx.process(filtersEl);
    });
}

// The header comes in with its rows, just before the first.
function _headComesIn(tableWrap, dir) {
    const head = tableWrap.querySelector('thead .anim-drop');
    head.style.transition = 'none';
    head.classList.add('animate-in');
    _allComeIn([head], dir, 0, 0, { within: _enterWithin });
    requestAnimationFrame(() => { head.style.transition = ''; });
}
function _ensureLibraryTableHeadVisible(tableWrap) {
    const thead = tableWrap?.querySelector('thead .anim-drop');
    if (thead && !thead.classList.contains('animate-in')) {
        thead.style.transitionDelay = '0ms';
        thead.classList.add('animate-in');
    }
}

function _loadLibraryGridView(gridWrap) {
    gridWrap.innerHTML = '';
    // Detached elements remain in _cachedEls — force a fresh rect read so stale glass
    // panels don't linger at old positions until the periodic _RECT_MAX_AGE flush.
    if (window.invalidateGlassRects) window.invalidateGlassRects();
    gridWrap.style.display = '';
    gridWrap.style.minHeight = '100vh';

    return htmx.ajax('GET', '/api/library/grid', {
        target: '#library-grid-wrap',
        swap: 'innerHTML',
        values: _currentLibraryFilters(),
    }).finally(() => {
        gridWrap.style.minHeight = '';
        _viewToggleSwap = false;
    });
}

function _loadLibraryTableView(tableWrap, gridWrap) {
    tableWrap.style.display = '';
    gridWrap.style.display = 'none';
    _ensureLibraryTableHeadVisible(tableWrap);

    return htmx.ajax('GET', '/api/library/table', {
        target: '#game-table-body',
        swap: 'innerHTML',
        values: _currentLibraryFilters(),
    }).finally(() => {
        _viewToggleSwap = false;
    });
}

// Synchronous early-restore for the saved view. Mirrors the inline <script> in
// library_content.html so the SSR and SPA-nav paths behave identically: hide the
// table wrap, show the (empty) grid wrap with reserved height, and kick off the
// /api/library/grid prefetch. Call this BEFORE entrance animations run so the
// user never sees the table flash on SPA navigation back to /library when grid
// is the saved preference. Idempotent: bails if grid is already populated.
function applyEarlyLibraryView() {
    if (localStorage.getItem('libraryView') !== 'grid') return;
    const tableWrap = document.getElementById('library-table-wrap');
    const gw = document.getElementById('library-grid-wrap');
    if (!tableWrap || !gw) return;  // not on /library
    const toggle = document.getElementById('view-toggle');

    tableWrap.style.display = 'none';
    gw.style.display = '';
    if (toggle) {
        toggle.querySelectorAll('.view-btn').forEach(b => {
            b.classList.toggle('active', b.dataset.view === 'grid');
        });
    }

    // Already populated (e.g. cached restore via history) — no fetch needed.
    if (gw.children.length || gw._firstGrid) return;

    gw.style.minHeight = '100vh';
    const params = new URLSearchParams();
    document.querySelectorAll('#filters [name]').forEach(el => {
        if (el.name && el.value) params.set(el.name, el.value);
    });
    const qs = params.toString();
    gw._firstGrid = fetch('/api/library/grid' + (qs ? '?' + qs : ''))
        .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.text(); })
        .then(html => {
            if (!gw.isConnected || !gw.closest('#main') || gw.children.length) return;
            gw.innerHTML = html;
            gw.style.minHeight = '';
            if (typeof htmx !== 'undefined') htmx.process(gw);
            if (typeof onInlineGridLoad === 'function') onInlineGridLoad(gw);
        })
        // No message here: restoreLibraryView() asks again and shows its own.
        .catch(() => { gw.style.minHeight = ''; });
}

function restoreLibraryView() {
    _prewarmTried = false;
    const { gridWrap, tableWrap, filtersEl } = _libraryViewElements();
    if (!gridWrap || !tableWrap) return;
    // The inline request can even finish before app.js exists. In that case the
    // page's entrance takes care of the cards. Never empty them and ask again.
    const first = gridWrap._firstGrid;
    if (first) {
        if (gridWrap.children.length) _gridDirty = false;
        first.then(() => {
            delete gridWrap._firstGrid;
            // A failed fetch still gets the usual htmx retry and its error message.
            if (gridWrap.isConnected && gridWrap.closest('#main') && _currentLibView === 'grid' && !gridWrap.children.length)
                setLibraryView('grid');
        });
    }
    if (_currentLibView === 'grid' && !first && (_gridDirty || !gridWrap.children.length)) setLibraryView('grid');
    else _syncLibraryRequestBindings(_currentLibView, filtersEl);
    prewarmLibraryOffView();
}

// Background-populate the off-view so the first toggle is instant.
// Runs once per library page load; filter/page changes invalidate via dirty flags.
let _prewarmTried = false;
function prewarmLibraryOffView() {
    if (_prewarmTried) return;
    const { tableWrap, gridWrap } = _libraryViewElements();
    if (!tableWrap || !gridWrap) return;
    _prewarmTried = true;

    const run = () => {
        const values = _currentLibraryFilters();
        // Suppress dirty-flag cross-flip inside the swap handlers.
        _viewToggleSwap = true;
        // Re-sync filter bindings to the currently visible view after the swap —
        // the prewarm response was for the off-view endpoint.
        const restore = () => {
            _viewToggleSwap = false;
            const { filtersEl } = _libraryViewElements();
            _syncLibraryRequestBindings(_currentLibView, filtersEl);
        };

        if (_currentLibView === 'table' && _gridDirty) {
            // gridWrap is display:none at rest — htmx.ajax only updates innerHTML,
            // so it stays hidden throughout the swap. Its sentinel hides with it
            // and arms when the grid view is shown.
            htmx.ajax('GET', '/api/library/grid', {
                target: '#library-grid-wrap',
                swap: 'innerHTML',
                values,
            }).finally(() => { gridWrap.style.display = 'none'; restore(); });
        } else if (_currentLibView === 'grid' && !document.querySelector('#game-table-body .game-row')) {
            htmx.ajax('GET', '/api/library/table', {
                target: '#game-table-body',
                swap: 'innerHTML',
                values,
            }).finally(() => { tableWrap.style.display = 'none'; restore(); });
        } else {
            _viewToggleSwap = false;
        }
    };
    if (window.requestIdleCallback) requestIdleCallback(run, { timeout: 3000 });
    else setTimeout(run, 1200);
}

function setLibraryView(view) {
    const asked = document.querySelector(_libraryViewConfig(view).target);
    // The one that is there: it stays as it is, as with a tab (nav.js). One that is still to be fetched, or failed, is not.
    if (view === _currentLibView) {
        if (asked?._firstGrid) return;
        if (asked?.children.length && !(view === 'grid' ? _gridDirty : _tableDirty)) return;
    }
    _currentLibView = view;
    localStorage.setItem('libraryView', view);

    const { tableWrap, gridWrap, toggle, filtersEl } = _libraryViewElements();
    if (!tableWrap || !gridWrap) return;

    _setLibraryToggleState(toggle, view);
    _syncLibraryRequestBindings(view, filtersEl);

    const grid = view === 'grid';
    const old = grid ? tableWrap : gridWrap, far = window.lenis && scrollY > innerHeight;
    // Up while the old view leaves: done with the new one there, its rows came in on a page that still moved.
    if (window.lenis && !far) lenis.scrollTo(0, { duration: 0.25 });
    leaveView(old, grid ? gridWrap : tableWrap, grid, (enter) => {
        if (far) {
            // From further down it goes out where it is. Its first rows are put back while it is still laid out: for when it returns.
            lenis.scrollTo(0, { immediate: true });
            Sight.look();
            Sight.now();
        }
        old.style.display = 'none';
        // The title and the filters were out of sight: they come with the new view.
        if (far && enter) _allComeIn(_inSightOf(_getMain()).own, enter, 0, 0, { within: 240 });
        if (grid) {
            if (enter) { _lastEnterDir = enter; _enterWithin = 240; }
            if (!_gridDirty && gridWrap.children.length > 0) {
                gridWrap.style.display = '';
                _showCachedGridView(gridWrap);
            } else {
                _viewToggleSwap = true;
                _loadLibraryGridView(gridWrap);
            }
        } else {
            if (enter) { _enterDir = enter; _enterWithin = 240; }
            if (!_tableDirty && document.querySelector('#game-table-body .game-row')) {
                tableWrap.style.display = '';
                if (enter) _headComesIn(tableWrap, enter); else _ensureLibraryTableHeadVisible(tableWrap);
                _showCachedTableView(tableWrap);
            } else {
                _viewToggleSwap = true;
                _loadLibraryTableView(tableWrap, gridWrap);
            }
        }
    });
}

// --- Clickable game rows with click flash (delegated) ---
let _clickableRowsDelegated = false;

function initClickableRows() {
    // Delegate once on document.body — survives htmx swaps
    if (_clickableRowsDelegated) return;
    _clickableRowsDelegated = true;
    document.body.addEventListener('click', (e) => {
        const row = e.target.closest('.game-row[data-href]');
        if (!row) return;
        if (e.target.closest('select') || e.target.closest('a') || e.target.closest('button')) return;
        startSpaNav(row.dataset.href);
    });
    document.body.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const row = e.target;           // not a button in it: its status can be changed by keyboard too
        if (!row.matches('.game-row[data-href]')) return;
        e.preventDefault();
        startSpaNav(row.dataset.href);
    });
}

// --- Update export links with current filters ---
function updateExportLinks() {
    const filtersEl = document.getElementById('filters');
    if (!filtersEl) return;
    const params = new URLSearchParams();
    filtersEl.querySelectorAll('input, select').forEach(el => {
        if (el.name && el.value) params.set(el.name, el.value);
    });
    const qs = params.toString();
    const csvLink = document.getElementById('export-csv');
    const jsonLink = document.getElementById('export-json');
    if (csvLink) csvLink.href = '/api/export/csv' + (qs ? '?' + qs : '');
    if (jsonLink) jsonLink.href = '/api/export/json' + (qs ? '?' + qs : '');
}

function _syncLibraryResultCount(target) {
    const hidden = target.querySelector('[data-total]');
    const countEl = document.getElementById('result-count');
    if (hidden && countEl) {
        Roll.to(countEl, Number(hidden.dataset.total).toLocaleString('en-US'));
    }
}
// The achievements' and the Timeline's totals come with their lists, as elements that would take
// the old ones' place.
document.addEventListener('htmx:oobBeforeSwap', (evt) => {
    const { target, fragment } = evt.detail;
    // What a game counts itself comes a moment after its page, the first time: the page makes room for it.
    if (target.matches('.game-numbers-place')) {
        evt.detail.shouldSwap = false;
        const fresh = fragment.querySelector('.game-numbers-place').childNodes;
        if (target.childElementCount) {         // it has some, from the last time: they are new, not the place
            target.replaceChildren(...fresh);
            target.querySelectorAll('.anim-drop').forEach((el) => el.classList.remove('anim-drop'));
            return;
        }
        // First the room, then what is in it, each in its place. Cut off at the edge of the room it came out from behind a
        // wall, and on the way up it lay across the achievements.
        Unfold.slide(target, () => {
            target.replaceChildren(...fresh);
            target.querySelectorAll('.anim-drop').forEach((el, i) => {
                el.classList.remove('anim-drop');
                Motion.focus(el, true, { delay: 200 + i * 45 });
                const number = el.querySelector('[data-countup]');
                if (!number) return;
                number.dataset.countupInit = '1';       // turned up here, not once more with the page's others (charts.js)
                setTimeout(Roll.arrive, 200 + i * 45, number);
            });
        }, { calm: true, overflow: 'visible' });
        return;
    }
    if (target.id !== 'ach-result-count' && target.id !== 'timeline-subtitle') return;
    evt.detail.shouldSwap = false;
    Roll.to(target, fragment.textContent.replace(/\s+/g, ' ').trim());
});
// The friends in a game come a moment after its page as well: their card grows to them.
document.addEventListener('htmx:beforeSwap', ({ detail: { target } }) => { if (target.matches('.friends-ranks')) target._was = target.offsetHeight; });
document.addEventListener('htmx:afterSwap', ({ detail: { target } }) => {
    if (!target._was) return;
    const from = target._was;
    target._was = 0;            // it is said once for every element that came
    Unfold.slide(target, () => {}, { from, calm: true });
});
// The calendar's come with the calendar.
document.addEventListener('htmx:beforeSwap', (evt) => {
    const box = evt.detail.target;
    if (box.id === 'heatmap-content') box._totals = Array.from(box.querySelectorAll('.heatmap-stat-value'), Roll.read);
});

function _resumeLibraryGlassAfterTableSwap() {
    requestAnimationFrame(() => requestAnimationFrame(() => {
        if (window.resumeGlass) window.resumeGlass();
        // resumeGlass() sets _layoutDirty=true — cacheElements() runs on the next glass
        // frame without any cooldown. requestGlassPanelsUpdate() would add a 3-frame
        // delay, making glass lag behind the newly visible table rows.
    }));
}

// Filter swaps settle in place (filter-row design): only when the results' top
// edge has scrolled above the viewport does the page move — just far enough to
// show the filter row again, never all the way to the top.
function _revealFilterRowIfNeeded(target) {
    const row = document.querySelector('.filters-inline[data-filterbar]');
    if (!row || !target || target.getBoundingClientRect().top >= 0) return;
    const navH = (typeof _cachedNavH !== 'undefined' ? _cachedNavH : 56) + 12;
    // A pixel target, not the element: Lenis's element targets landed the
    // Achievements row a nav-height too high (behind the nav).
    const y = Math.max(0, row.getBoundingClientRect().top + window.scrollY - navH);
    if (window.lenis) window.lenis.scrollTo(y);
    else window.scrollTo({ top: y, behavior: 'smooth' });
}

function _showCachedGridView(gridWrap) {
    _resetAnimations(gridWrap, () => {
        if (_currentLibView !== 'grid' || !gridWrap.isConnected || gridWrap.style.display === 'none') return;
        updateExportLinks();
        if (window.updateGlassPanelsNow) window.updateGlassPanelsNow();      // the other view's are hidden now
        initRevealHighlight(gridWrap);
        _reapplyEntranceDir(gridWrap);
        initBlurhash(gridWrap);
    });
}

function _showCachedTableView(tableWrap) {
    const tbody = document.getElementById('game-table-body');
    if (!tbody) return;
    _resetAnimations(tbody, () => {
        if (_currentLibView !== 'table' || !tbody.isConnected || tableWrap.style.display === 'none') return;
        initScrollAnimations(tbody, true);
        initEdgeScale();
        _syncLibraryResultCount(tbody);
        updateExportLinks();
        if (window.updateGlassPanelsNow) window.updateGlassPanelsNow();
        initRevealHighlight(tbody);
        initBlurhash(tbody);
    });
}

// What a filter found: one by one from below, and all of it soon.
function _filteredIn(target) {
    _enterDir = _lastEnterDir = 0;
    _enterWithin = 240;
    initScrollAnimations(target, true);
    // What was there is gone: its glass stood empty for the frames the renderer waits after a change.
    if (window.updateGlassPanelsNow) window.updateGlassPanelsNow();
}

function _handleLibraryTableSwap(target) {
    _tableDirty = false;
    if (!_viewToggleSwap) _gridDirty = true; // filter change → grid is now stale
    if (_viewToggleSwap) initScrollAnimations(target, true); else _filteredIn(target);
    initEdgeScale();
    _syncLibraryResultCount(target);
    updateExportLinks();
    _resumeLibraryGlassAfterTableSwap();
    _revealFilterRowIfNeeded(target);
}

function _handleLibraryGridSwap(target, initial = false) {
    if (!_viewToggleSwap) _revealFilterRowIfNeeded(target);
    _gridDirty = false;
    _syncLibraryResultCount(target);
    if (!_viewToggleSwap && !initial) _tableDirty = true; // a filter changed, not the initial view
    updateExportLinks();
    // updateGlassPanelsNow() skips the 3-frame cooldown — the htmx swap is complete so
    // getBoundingClientRect() is stable. Eliminates the ~66ms "stale panels" window.
    if (window.updateGlassPanelsNow) window.updateGlassPanelsNow();
    else requestGlassPanelsUpdate();
}

// Called by library.html's inline grid fetch — equivalent to an htmx grid swap
// but without firing htmx:afterSwap. Keeps dirty flags, glass, and animations in sync.
window.onInlineGridLoad = function(gw) {
    _handleLibraryGridSwap(gw, true);
    _reapplyEntranceDir(gw);  // apply SPA nav entrance direction if available
    initRevealHighlight(gw);
    initBlurhash(gw);
    // The inline fetch bypasses htmx's response pipeline, so the sentinel that
    // arrived in the HTML was never seen by the htmx:afterSwap rescan — observe it.
    if (typeof initInfiniteScroll === 'function') initInfiniteScroll(gw);
    // The user may have switched back to the table while this was in flight.
    const { filtersEl } = _libraryViewElements();
    _syncLibraryRequestBindings(_currentLibView, filtersEl);
};

// Show a toast for failed htmx partial requests (filter changes, etc.). Append
// failures are owned by infinite.js's inline retry UX — skip them here so the
// generic toast doesn't stack on top of the Retry control.
document.body.addEventListener('htmx:responseError', (evt) => {
    if (evt.detail.elt?.classList?.contains('inf-sentinel')) return;
    const status = evt.detail.xhr?.status;
    showToast(status ? `Request failed (${status})` : 'Request failed', true);
});

document.body.addEventListener('htmx:sendError', (evt) => {
    if (evt.detail.elt?.classList?.contains('inf-sentinel')) return;
    showToast('Network error — check your connection', true);
});

// Re-init modules after an infinite-scroll append. The sentinel swapped ITSELF
// (outerHTML) for the new items, so evt.detail.target is the detached sentinel,
// not the list container — which conveniently keeps appends out of the filter-
// swap handlers below (no scroll-to-top, no dirty-flag
// flips).
//
// Appends land mid-scroll, so the budget is one frame: only revealAppended
// (observer setup — required before the new items can scroll into view) runs
// in the swap task; everything else defers to idle. The new content sits
// ≥1200px below the viewport (sentinel prefetch margin), so observers and
// decorations arriving a few frames late are unobservable.
// Two pipelines are deliberately NOT re-run here:
//   initScrollAnimations — destructive (disconnects the page-wide observer,
//     bumps the generation), which orphans below-fold elements outside the
//     container and cancels the entrance cascade when a prefetch lands during
//     page entry. revealAppended (infinite.js) is the additive equivalent.
//   initRevealHighlight — items carry reveal-item in markup.
function _appendIdle(fn, timeout = 500) {
    if (window.requestIdleCallback) requestIdleCallback(fn, { timeout });
    else setTimeout(fn, 50);
}
// One step per idle moment, while `root` is still on the page: run together, they made one
// long task in the middle of a scroll. The glass comes first, it is what a fling could miss.
function _appendSteps(root, ...steps) {
    const next = () => {
        const step = steps.shift();
        if (!step || !root.isConnected) return;
        step();
        if (steps.length) _appendIdle(next, 150);
    };
    _appendIdle(next);
}

function _handleInfiniteAppend(sentinelId) {
    if (sentinelId === 'library-table-sentinel') {
        const tbody = document.getElementById('game-table-body');
        if (!tbody) return;
        revealAppended(tbody);
        _appendSteps(tbody,
            () => requestGlassPanelsUpdate(),
            () => initEdgeScale(),   // new rows in sight already, with no scroll to notice them
            () => initBlurhash(tbody));
    } else if (sentinelId === 'library-grid-sentinel') {
        const wrap = document.getElementById('library-grid-wrap');
        if (!wrap) return;
        revealAppended(wrap);
        _appendSteps(wrap,
            () => requestGlassPanelsUpdate(),
            () => initBlurhash(wrap));
    } else if (sentinelId === 'captures-sentinel') {
        const grid = document.getElementById('captures-grid');
        if (!grid) return;
        _mergeCaptureMonths(grid);
        revealAppended(grid);
        _lightboxDirty = true;
        _appendSteps(grid,
            () => requestGlassPanelsUpdate(),
            () => initBlurhash(grid));
    } else if (sentinelId === 'ach-sentinel') {
        const wrap = document.getElementById('ach-grid-wrap');
        if (!wrap) return;
        // Merge before animations init so the moved cards' positions are final.
        if (typeof _mergeAchGroupContinuations === 'function') _mergeAchGroupContinuations(wrap);
        revealAppended(wrap);
        _appendSteps(wrap,
            () => requestGlassPanelsUpdate(),
            () => initBlurhash(wrap));
    } else if (sentinelId === 'timeline-sentinel') {
        const timeline = document.getElementById('timeline');
        if (!timeline) return;
        _mergeTimelineMonths(timeline);
        revealAppended(timeline);
        _appendSteps(timeline,
            () => requestGlassPanelsUpdate(),
            () => initBlurhash(timeline));
    }
}

// htmx 2 fires htmx:afterSwap once PER INSERTED NODE — a 50-row append or
// filter swap dispatches it 51 times, all in the same task, all with the same
// detail.target (measured live). Without coalescing, every branch below runs
// 51× per swap and the stacked re-init work lands as a 50–110ms long task.
// One handling per target per synchronous batch; the microtask reset re-arms
// before any genuinely separate swap (always ≥1 task away) can occur.
const _swapHandled = new WeakSet();
function _alreadyHandledThisSwap(target) {
    if (_swapHandled.has(target)) return true;
    _swapHandled.add(target);
    queueMicrotask(() => _swapHandled.delete(target));
    return false;
}

// Re-init rows + update result count + retrigger animations after htmx swaps
document.body.addEventListener('htmx:afterSwap', (evt) => {
    // SPA page swaps (#main) are fully handled by the dedicated handler in nav.js — skip here
    if (!evt.detail.target || evt.detail.target.id === 'main') return;   // Back sends one without a target

    if (_alreadyHandledThisSwap(evt.detail.target)) return;

    // Lenis debounces its ResizeObserver ~250ms, so a swap that grows the page
    // (infinite-scroll append) leaves wheel input clamped to the stale scroll
    // limit — measured up to ~270ms of dead scroll pinned at the old bottom.
    // Refresh Lenis dimensions in the same task as the DOM change — but via
    // dimensions.resize(), NOT the public resize(): the latter also runs
    // `animatedScroll = targetScroll = actualScroll`, which collapses any
    // in-flight scroll tween to the current position. Appends prefetch ~1200px
    // before the bottom, so they almost always land mid-glide; the full resize()
    // was snapping targetScroll back and killing scroll momentum on every append.
    // dimensions.resize() refreshes width/height/scrollHeight (and thus the wheel
    // limit) without touching the animation. Verified: target preserved, limit
    // updated. nav.js's resize() stays — it's paired with scrollTo(0, immediate).
    if (window.lenis && window.lenis.dimensions) window.lenis.dimensions.resize();

    // Infinite-scroll appends route to the dedicated light-weight re-init.
    if (evt.detail.target.classList && evt.detail.target.classList.contains('inf-sentinel')) {
        _handleInfiniteAppend(evt.detail.target.id);
        return;
    }

    if (evt.detail.target.id === 'game-table-body') {
        _handleLibraryTableSwap(evt.detail.target);
    }
    // Grid view swap — reinit animations + glow + glass panels
    if (evt.detail.target.id === 'library-grid-wrap') {
        _handleLibraryGridSwap(evt.detail.target);
    }
    // Achievements/timeline filter swaps replace glass panel content
    if (evt.detail.target.id === 'ach-grid-wrap' || evt.detail.target.id === 'timeline' || evt.detail.target.id === 'captures-grid') {
        _lightboxDirty = true;
        _revealFilterRowIfNeeded(evt.detail.target);
        requestGlassPanelsUpdate();
    }
    // Heatmap year/rolling toggle re-emits the nav buttons (.hm-tab, .hm-year-btn).
    // Without a rescan, the old buttons stay in _cachedEls (DOM-detached, invisible)
    // and the new buttons have no GPU panel entry — only the CSS backdrop-filter
    // fallback paints, which reads visually as the buttons "dropping behind" the
    // article's GPU glass.
    if (evt.detail.target.id === 'heatmap-content') {
        evt.detail.target.querySelectorAll('.heatmap-stat-value').forEach((el, i) => Roll.play(el, evt.detail.target._totals?.[i] || []));
        requestGlassPanelsUpdate();
    }
    // Timeline filter swap — fresh h3 nodes arrive via OOB; re-run countup
    if (evt.detail.target.id === 'timeline') {
        animateCountUp();
    }
    // Re-init reveal highlight, scroll animations, and blurhash on swapped content
    initRevealHighlight(evt.detail.target);
    if (evt.detail.target.id === 'library-grid-wrap') {
        const _gridTarget = evt.detail.target;
        // Fetched ahead it is hidden, and makes its entrance when it is shown.
        if (!_viewToggleSwap) _filteredIn(_gridTarget);
        else if (_gridTarget.style.display !== 'none') _reapplyEntranceDir(_gridTarget);
        initBlurhash(_gridTarget);
    } else if (evt.detail.target.id !== 'game-table-body'
            && evt.detail.target.id !== 'heatmap-content') {
        // initScrollAnimations() is destructive: it disconnects the global scroll
        // observer + bumps _scrollAnimGen, invalidating any in-flight reveal timers.
        // Skip for swap targets that hold no .anim-* elements (heatmap-content's
        // children are static — only nav buttons + grid cells). Without this skip,
        // a heatmap swap orphans every below-fold card on the page.
        _filteredIn(evt.detail.target);
        initBlurhash(evt.detail.target);
    } else {
        initBlurhash(evt.detail.target);
    }
});
