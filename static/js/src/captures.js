// === captures.js ===
// Captures page: view toggle (all/by-game), expand/collapse per-game groups,
// select mode, bulk download, sync captures SSE.
// globals: setCapturesView, expandCaptureGame, collapseCaptureGame,
//          toggleSelectMode, toggleCaptureCard, selectAllCaptures,
//          clearCaptureSelection, updateSelectCount, downloadSelectedCaptures,
//          syncCaptures, prewarmCapturesOffView

// Background-populate the off-view (by-game) on idle so the first toggle is instant.
// Only fires when the active view is 'all' — if the user saved 'by-game', the inline
// script in captures.html already loads it.
function prewarmCapturesOffView() {
    const byGameWrap = document.getElementById('captures-by-game-wrap');
    const allWrap = document.getElementById('captures-all-wrap');
    if (!byGameWrap || !allWrap) return;
    if (byGameWrap.children.length > 0) return;  // already populated
    if (localStorage.getItem('capturesView') === 'by-game') return;  // inline script owns it

    const run = () => {
        fetch('/api/captures/by-game')
            .then(r => r.ok ? r.text() : null)
            .then(html => {
                if (html == null || byGameWrap.children.length > 0) return;
                byGameWrap.innerHTML = html;
                byGameWrap.style.display = 'none';  // stay hidden until toggled
                if (typeof _lightboxDirty !== 'undefined') _lightboxDirty = true;
                if (typeof initRevealHighlight === 'function') initRevealHighlight(byGameWrap);
            })
            .catch(() => {});
    };
    if (window.requestIdleCallback) requestIdleCallback(run, { timeout: 3000 });
    else setTimeout(run, 1200);
}

// FLIP helper: makes a button travel from fromTop (old viewport Y) to its natural position.
// Record fromTop BEFORE the layout change, call this AFTER the button is in the DOM.
function _flipButton(btn, fromTop) {
    if (!btn || fromTop == null) return;
    const toTop = btn.getBoundingClientRect().top;
    const deltaY = fromTop - toTop;
    if (Math.abs(deltaY) < 2) return; // no meaningful movement
    const dur = _cssDur('--dur-normal');
    const easeSoft = getComputedStyle(document.documentElement).getPropertyValue('--ease-spring-soft').trim();
    // Place button at its old position (fully visible: it's the same button,
    // it moves rather than reappearing)
    btn.style.transition = 'none';
    btn.style.transform = `translateY(${deltaY}px)`;
    btn.offsetWidth; // commit initial state
    // Glide to the natural position
    btn.style.transition = `transform ${dur}ms ${easeSoft}`;
    btn.style.transform = '';
    btn.addEventListener('transitionend', () => { btn.style.transition = ''; }, { once: true });
}

function _pressBtn(btn) {
    if (!btn) return;
    btn.classList.add('btn-press');
    btn.addEventListener('animationend', () => btn.classList.remove('btn-press'), { once: true });
}

// --- Captures game expand/collapse ---
function expandCaptureGame(titleId, btn) {
    const grid = document.getElementById(`game-captures-${titleId}`);
    if (!grid || grid.dataset.expanding) return;
    grid.dataset.expanding = '1';

    _pressBtn(btn);

    // Record button position BEFORE layout changes (grid.innerHTML shifts everything down)
    const fromTop = btn ? btn.getBoundingClientRect().top : null;
    const prevCount = grid.querySelectorAll('.capture-card').length;

    fetch(`/api/captures/game/${encodeURIComponent(titleId)}`)
        .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.text(); })
        .then(html => {
            grid.innerHTML = html;
            const allCards = Array.from(grid.querySelectorAll('.capture-card'));

            // Already-visible preview cards: instant, no re-animation
            const alreadyShown = allCards.slice(0, prevCount);
            if (alreadyShown.length) {
                alreadyShown.forEach(el => el.style.transition = 'none');
                alreadyShown.forEach(el => el.classList.add('animate-in'));
                alreadyShown[0].offsetHeight; // single reflow
                alreadyShown.forEach(el => el.style.transition = '');
            }

            // New cards: rapid stagger — quick cascade, clearly sequential
            const unit = 15;
            allCards.slice(prevCount).forEach((el, idx) => {
                el.style.transitionDelay = '0ms';
                setTimeout(() => el.classList.add('animate-in'), idx * unit);
            });

            initRevealHighlight(grid);
            _lightboxDirty = true;

            // Same button, new label: it morphs to "Show less" while it glides
            // from where it was to below the grown grid (no replacement button
            // fading in from nothing).
            const wrap = grid.closest('.captures-game-group');
            const sab = wrap?.querySelector('.captures-show-all');
            if (sab) {
                sab.onclick = () => collapseCaptureGame(titleId, sab);
                Morph.label(sab, 'Show less');
                _flipButton(sab, fromTop);
                requestGlassPanelsUpdate();
            }
            delete grid.dataset.expanding;
        })
        .catch(() => { delete grid.dataset.expanding; });
}

function collapseCaptureGame(titleId, btn) {
    const grid = document.getElementById(`game-captures-${titleId}`);
    if (!grid) return;
    if (grid.dataset.collapsing) return;

    _pressBtn(btn);

    const fromTop = btn ? btn.getBoundingClientRect().top : null;

    const allCards = Array.from(grid.querySelectorAll('.capture-card'));
    const cardsToRemove = allCards.slice(6);
    if (!cardsToRemove.length) { _finishCollapse(titleId, grid, fromTop); return; }

    grid.dataset.collapsing = '1';

    const unit = 8;
    const reversed = [...cardsToRemove].reverse();

    reversed.forEach((el, idx) => {
        setTimeout(() => {
            el.style.transitionDelay = '0ms';
            el.classList.remove('animate-in');
        }, idx * unit);
    });

    const animDur = _cssDur('--dur-normal');
    setTimeout(() => {
        cardsToRemove.forEach(el => el.remove());
        delete grid.dataset.collapsing;
        _finishCollapse(titleId, grid, fromTop);
    }, (reversed.length - 1) * unit + animDur + 30);
}

function _finishCollapse(titleId, grid, fromTop) {
    const wrap = grid.closest('.captures-game-group');
    const sab = wrap?.querySelector('.captures-show-all');
    if (!sab) return;
    sab.onclick = () => expandCaptureGame(titleId, sab);
    Morph.label(sab, `Show all ${sab.dataset.total}`);
    _flipButton(sab, fromTop);
    requestGlassPanelsUpdate();
}

// --- Captures view toggle ---
function setCapturesView(view) {
    localStorage.setItem('capturesView', view);
    if (_selectMode) toggleSelectMode();
    const allWrap = document.getElementById('captures-all-wrap');
    const byGameWrap = document.getElementById('captures-by-game-wrap');
    if (!allWrap || !byGameWrap) return;

    const capToggle = document.querySelector('.view-toggle-captures');
    if (capToggle) {
        capToggle.querySelectorAll('.view-btn').forEach(b => {
            b.classList.toggle('active', b.dataset.view === view);
        });
        updateToggleSlider(capToggle);
    }

    // Show the target view and re-trigger scroll animations
    const showWrap = view === 'by-game' ? byGameWrap : allWrap;
    const hideWrap = view === 'by-game' ? allWrap : byGameWrap;
    hideWrap.style.display = 'none';
    showWrap.style.display = '';

    // Lazy-load by-game content on first toggle
    if (view === 'by-game' && !byGameWrap.children.length) {
        fetch('/api/captures/by-game')
            .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.text(); })
            .then(html => {
            byGameWrap.innerHTML = html;
            _lightboxDirty = true;
            initRevealHighlight(byGameWrap);
            requestAnimationFrame(() => {
                initCaptureGroupAnimations(byGameWrap);
                requestGlassPanelsUpdate();
            });
        })
            .catch(() => {});
        return;
    }

    // Reset and replay entrance animations on the incoming view
    showWrap.querySelectorAll('.animate-in').forEach(el => {
        el.classList.remove('animate-in');
    });
    if (view === 'by-game') {
        requestAnimationFrame(() => {
            initCaptureGroupAnimations(showWrap);
            requestGlassPanelsUpdate();
        });
    } else {
        requestAnimationFrame(() => {
            initScrollAnimations(showWrap, true);
            requestGlassPanelsUpdate();
        });
    }
}

// --- Capture Select Mode ---
let _selectMode = false;
let _selectedCaptures = new Set();
const _SELECT_IDLE_HTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" class="icon-inline"><rect x="3" y="3" width="18" height="18" rx="2"/><polyline points="9 11 12 14 22 4"/></svg>Select';
const _SELECT_CANCEL_HTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" class="icon-inline"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>Cancel';
let _downloadStaggerCancel = null;

let _selExitTimer = 0;

// Leaving the page in select mode left body.select-mode (and the module flag)
// on for the next page.
document.body.addEventListener('htmx:beforeSwap', (evt) => {
    if (!evt.detail || !evt.detail.target || evt.detail.target.id !== 'main') return;
    if (!_selectMode) return;
    _selectMode = false;
    _selectedCaptures.clear();
    document.body.classList.remove('select-mode', 'select-exiting');
});

function toggleSelectMode() {
    _selectMode = !_selectMode;
    // Leaving: .select-exiting carries the cards' transitions for the way out
    // (they lived only under .select-mode, so dimming, rings and checks snapped).
    clearTimeout(_selExitTimer);
    document.body.classList.toggle('select-mode', _selectMode);
    document.body.classList.toggle('select-exiting', !_selectMode);
    if (!_selectMode) {
        _selExitTimer = setTimeout(() => document.body.classList.remove('select-exiting'), _cssDur('--dur-normal') + 50);
    }
    const btn = document.getElementById('select-mode-btn');
    const bar = document.getElementById('captures-select-bar');
    // Select ⇄ Cancel morphs (label crossfade + width spring); the header's
    // Download button grows out of the row beside it instead of popping in.
    if (btn) Morph.label(btn, { html: _selectMode ? _SELECT_CANCEL_HTML : _SELECT_IDLE_HTML });
    // aria-hidden hides the closed bar from assistive tech AND from the glass
    // renderer, whose cacheElements skips [aria-hidden="true"] subtrees —
    // without it the bar's outline buttons render as orphan glass pills.
    if (bar) {
        bar.setAttribute('aria-hidden', String(!_selectMode));
        // The count is only touched while the bar is (becoming) visible: the
        // leaving bar keeps its "n selected" rather than flipping to 0 on its
        // way out; it resets here, as the arriving bar starts its slide in.
        if (_selectMode) {
            const countEl = document.getElementById('select-count');
            if (countEl) Morph.label(countEl, _selectedCaptures.size + ' selected');
        }
        // The bar slides up from the bottom (CSS, on .is-open).
        bar.classList.toggle('is-open', _selectMode);
    }
    const topDl = document.getElementById('download-selected-top');
    if (topDl) Morph.show(topDl, _selectMode, { display: 'inline-flex' });
    // Force a synchronous re-scan: the bar's inner outline buttons transition
    // from offscreen (translated down + opacity 0, _inViewport often 0) into the
    // viewport. invalidateGlassRects alone leaves _inViewport stale until the
    // IntersectionObserver catches up async — and the panels stay culled in the
    // meantime. updateGlassPanelsNow forces cacheElements on the next frame so
    // IO re-observes with the bar in its open position.
    if (window.updateGlassPanelsNow) window.updateGlassPanelsNow();
    else if (window.invalidateGlassRects) window.invalidateGlassRects();
    if (!_selectMode) clearCaptureSelection();
}

function toggleCaptureCard(card) {
    const id = card.dataset.contentId;
    if (!id) return;
    if (_selectedCaptures.has(id)) {
        _selectedCaptures.delete(id);
        card.classList.remove('selected');
    } else {
        _selectedCaptures.add(id);
        card.classList.add('selected');
    }
    updateSelectCount();
}

function selectAllCaptures() {
    document.querySelectorAll('.capture-card[data-content-id]').forEach(card => {
        if (card.offsetParent !== null) { // only visible cards
            _selectedCaptures.add(card.dataset.contentId);
            card.classList.add('selected');
        }
    });
    updateSelectCount();
}

function clearCaptureSelection() {
    _selectedCaptures.clear();
    document.querySelectorAll('.capture-card.selected').forEach(c => c.classList.remove('selected'));
    updateSelectCount();
}

function updateSelectCount() {
    const countEl = document.getElementById('select-count');
    const dlBtn = document.getElementById('download-selected-btn');
    const topDl = document.getElementById('download-selected-top');
    const n = _selectedCaptures.size;
    if (countEl && _selectMode) Morph.label(countEl, n + ' selected');
    if (dlBtn) dlBtn.disabled = n === 0;
    if (topDl) {
        topDl.disabled = n === 0;
        const span = topDl.querySelector('.dl-count');
        if (span) Morph.label(span, n > 0 ? '(' + n + ')' : '');
    }
    // Count text width changes shift the select-bar's inner outline buttons via flex
    // layout — a translation, not a resize, so ResizeObserver doesn't fire on them
    // and their cached rects go stale. Invalidate rects so collectPanels re-reads
    // the buttons' viewport positions on the next frame and the shader glass tracks
    // the new layout.
    if (window.invalidateGlassRects) window.invalidateGlassRects();
}

function _captureFilename(game, dateStr) {
    const safeName = (game || 'capture').replace(/[<>:"/\\|?*]+/g, '').trim().replace(/\s+/g, '_');
    let datePart = '';
    try {
        const dt = new Date(dateStr);
        datePart = `_${dt.getFullYear()}-${String(dt.getMonth()+1).padStart(2,'0')}-${String(dt.getDate()).padStart(2,'0')}_${String(dt.getHours()).padStart(2,'0')}-${String(dt.getMinutes()).padStart(2,'0')}-${String(dt.getSeconds()).padStart(2,'0')}`;
    } catch (e) {}
    return safeName + datePart + '.png';
}

function _downloadCapture(url, filename) {
    const anchor = document.createElement('a');
    anchor.href = '/api/captures/download?url=' + encodeURIComponent(url) + '&filename=' + encodeURIComponent(filename);
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
}

function downloadSelectedCaptures() {
    const cards = document.querySelectorAll('.capture-card[data-content-id]');
    const toDownload = [];
    cards.forEach(card => {
        if (_selectedCaptures.has(card.dataset.contentId)) {
            toDownload.push({
                url: card.dataset.full,
                filename: _captureFilename(card.dataset.game, card.dataset.date),
            });
        }
    });
    if (toDownload.length === 0) return;
    let i = 0;
    let timer = null;
    _downloadStaggerCancel = () => { clearTimeout(timer); _downloadStaggerCancel = null; };
    const tick = () => {
        if (i >= toDownload.length) {
            _downloadStaggerCancel = null;
            showToast('Downloaded ' + toDownload.length + ' capture' + (toDownload.length > 1 ? 's' : ''));
            return;
        }
        _downloadCapture(toDownload[i].url, toDownload[i].filename);
        i++;
        timer = setTimeout(tick, 300);
    };
    tick();
}

// --- Sync Captures (SSE streaming) ---
async function syncCaptures() {
    const btn = document.getElementById('sync-captures-btn');
    if (!btn) return;

    if (Morph.isBusy(btn)) return;

    _abortActiveStream();
    const ctl = new AbortController();
    _activeStreamAbort = ctl;

    Morph.busy(btn, true);
    Morph.label(btn, 'Fetching…');

    let result = null;
    try {
        await _readSSEStream('/api/sync/screenshots', (data) => {
            if (data.type === 'phase') {
                Morph.label(btn, data.message.replace(/\.\.\.$/, '…'));
            } else if (data.type === 'progress') {
                Morph.label(btn, `Page ${data.page} (${data.fetched} screenshots)…`);
            } else if (data.type === 'finished') {
                result = data;
                updateRateBadge(data.rate_used);
            }
        }, ctl.signal);
    } catch (e) {
        if (e.name !== 'AbortError') result = { ok: false, message: 'Error: ' + e.message };
    } finally {
        if (_activeStreamAbort === ctl) _activeStreamAbort = null;
    }

    if (!result) { Morph.reset(btn); return; }
    if (result.ok === false) {
        showToast(result.message, true);
        Morph.finish(btn, 'Sync failed', 'err', 2600);
        return;
    }
    // Result on the button; the full message is its tooltip (a toast would
    // land over the button).
    btn.title = result.message || '';
    const n = result.total_screenshots || 0;
    if (n > 0) {
        Morph.finish(btn, _syncResultLabel(0, n), 'ok', -1);
        softRefresh(1600);
    } else {
        Morph.finish(btn, _syncResultLabel(0, 0), 'ok', 2400);
    }
}
