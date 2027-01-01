// === captures.js ===
// Captures page: view toggle (all/by-game), expand/collapse per-game groups,
// select mode, bulk download, sync captures SSE.
// globals: setCapturesView, expandCaptureGame, collapseCaptureGame,
//          toggleSelectMode, toggleCaptureCard, selectAllCaptures,
//          clearCaptureSelection, updateSelectCount, downloadSelectedCaptures,
//          syncCaptures, prewarmCapturesOffView

// The idle build and the button share one job on this page. A click can come while
// the request is in flight, or with some groups already built off the page.
function prewarmCapturesOffView() {
    const wrap = document.getElementById('captures-by-game-wrap');
    if (!wrap || wrap.children.length || wrap._byGame || localStorage.getItem('capturesView') === 'by-game') return;
    const run = () => {
        if (wrap.isConnected && wrap.closest('#main') && wrap.style.display === 'none') _loadByGame(wrap);
    };
    if (window.requestIdleCallback) requestIdleCallback(run, { timeout: 3000 });
    else setTimeout(run, 1200);
}

async function _loadByGame(wrap, enter) {
    if (wrap.children.length) return;
    if (wrap._byGame) {
        if (enter !== undefined) {
            wrap._byGame.enter = enter;
            wrap._byGame.resume?.();     // don't wait for an idle callback with the view open
        }
        return;
    }
    const job = wrap._byGame = { enter };
    const here = () => wrap.isConnected && wrap.closest('#main');
    const shown = () => here() && wrap.style.display !== 'none';
    try {
        const r = await fetch('/api/captures/by-game');
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const html = await r.text();
        if (!here()) return;

        if (shown()) wrap.innerHTML = html;
        else {
            // All at once took ~40ms in the middle of the entrance. Keep what is
            // built if the button wins the race, and put the groups in together.
            const [first, rest = ''] = html.split(/(?=<template data-rest)/);
            const games = first.split(/(?=<div class="captures-game-group">)/);
            const built = document.createDocumentFragment(), tpl = document.createElement('template');
            while (games.length) {
                await new Promise(resolve => { job.resume = resolve; _appendIdle(resolve); });
                if (!here()) return;
                tpl.innerHTML = games.splice(0, shown() ? games.length : 6).join('');
                built.append(tpl.content);
            }
            tpl.innerHTML = rest;
            wrap.append(built, tpl.content);
        }
        Sight.look(true);
        initRest();
        _lightboxDirty = true;
        initRevealHighlight(wrap);
        if (shown()) requestAnimationFrame(() => {
            if (!shown()) return;
            _gamesComeIn(wrap, job.enter);
            requestGlassPanelsUpdate();
        });
    } catch (_) {
        if (shown()) showToast('Could not load captures', true);
    } finally {
        delete wrap._byGame;
    }
}

// How tall `grid` will be with `n` cards; no further than the bottom of the window, below which
// nobody sees it go.
function _shotsHeight(grid, n) {
    const cs = getComputedStyle(grid), cols = cs.gridTemplateColumns.split(' ').length, rows = Math.ceil(n / cols);
    const gap = parseFloat(cs.rowGap) || 0, r = grid.getBoundingClientRect();
    return Math.min(rows * (grid.firstElementChild.offsetHeight + gap) - gap, Math.max(window.innerHeight - r.top, 0));
}

// --- Captures game expand/collapse ---
// A game can have hundreds of captures. Inserted together, 713 cards froze the page for
// 300ms and kept it busy for 11s. Now they are fetched in pages, wait in grid._more.rest
// as loose elements, and join the grid a few at a time: at once near the reader, in idle
// moments further down.
const _SHOT_PREVIEWS = 6;    // cards a closed game shows (get_screenshots_by_game)
const _SHOT_PAGE = 60;       // cards per request
const _SHOT_BATCH = 12;      // cards added per frame
const _SHOT_FIRST = 36;      // cards that cascade in as the game opens: a screenful
const _nextFrame = () => new Promise((r) => requestAnimationFrame(r));

// Every capture of the view that is shown, in reading order, with the ones still waiting to be added. (The other one is
// there as well, hidden: a capture in both was downloaded twice, and the viewer went on into it.)
function _captureCards() {
    const hidden = [...document.querySelectorAll('#captures-all-wrap, #captures-by-game-wrap')].find((el) => el.style.display === 'none');
    const shown = (el) => !hidden?.contains(el), other = new Set(hidden && Sight.every(hidden, '.capture-card'));
    const cards = Sight.every(document, '.capture-card[data-content-id]').filter((el) => !other.has(el));
    Array.from(document.querySelectorAll('.captures-more-end')).filter(shown).forEach((end) => {
        const rest = end.parentElement._more?.rest;
        if (rest?.length) cards.splice(cards.indexOf(end.previousElementSibling) + 1, 0, ...rest);
    });
    return cards;
}

function _openShots(grid, titleId) {
    const more = { rest: [], loaded: false, near: true, queued: false, added: 0 };
    const end = document.createElement('div');
    end.className = 'captures-more-end';
    const io = new IntersectionObserver((entries) => {
        more.near = entries[entries.length - 1].isIntersecting;
        fill();
    }, { rootMargin: _INF_MARGIN });
    // Every card waiting to be revealed costs time on every frame, 700 of them ~0.6ms. So one
    // per batch is watched, and the batch itself once the reader is near.
    const batches = new Map();   // first card → its batch
    const firsts = new IntersectionObserver((entries) => {
        for (const { isIntersecting, target } of entries) {
            if (!isIntersecting) continue;
            firsts.unobserve(target);
            batches.get(target).forEach((el) => _appendRevealObserver().observe(el));
            batches.delete(target);
        }
    }, { rootMargin: _INF_MARGIN });

    more.close = () => { io.disconnect(); end.remove(); if (grid._more === more) delete grid._more; };
    function fill() {
        if (more.queued || grid._more !== more) return;
        if (!more.rest.length) { if (more.loaded) more.close(); return; }
        more.queued = true;
        // Near the reader: next frame. Further down: whenever the browser has nothing to
        // do, so that a later fling finds the cards there and only loads pictures.
        const soon = more.near ? requestAnimationFrame : (window.requestIdleCallback || ((f) => setTimeout(f, 60)));
        soon(() => {
            more.queued = false;
            if (grid._more !== more) return;
            const batch = more.rest.splice(0, _SHOT_BATCH);
            end.before(...batch);
            if (_arriveFinished(batch)) {
                // nothing left to reveal
            } else if (more.added < _SHOT_FIRST) {
                const from = more.added;
                batch.forEach((el, i) => setTimeout(() => { if (el.isConnected) _queueReveal(el); }, (from + i) * 15));
            } else {
                batches.set(batch[0], batch);
                firsts.observe(batch[0]);
            }
            more.added += batch.length;
            // Observed afresh, it reports where the end is now without a layout read here.
            io.unobserve(end);
            io.observe(end);
        });
    }

    grid._more = more;
    grid.append(end);
    let offset = Sight.every(grid, '.capture-card').length;
    more.start = (async () => {
        const page = async () => {
            const r = await fetch(`/api/captures/game/${encodeURIComponent(titleId)}?offset=${offset}&limit=${_SHOT_PAGE}`);
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            const tpl = document.createElement('template');
            tpl.innerHTML = await r.text();
            const cards = Array.from(tpl.content.children);
            if (grid._more !== more || !grid.isConnected) return false;
            offset += cards.length;
            more.rest.push(...cards);
            more.loaded = cards.length < _SHOT_PAGE;
            _lightboxDirty = true;
            fill();
            return !more.loaded;
        };
        if (!await page()) return;
        // The rest in the background, so the viewer and Select All know every capture.
        (async () => {
            do await new Promise((r) => _appendIdle(r)); while (await page());
        })().catch(() => { more.loaded = true; fill(); showToast('Could not load all captures', true); });
    })();
    return more;
}

async function expandCaptureGame(titleId, btn) {
    const grid = document.getElementById(`game-captures-${titleId}`);
    if (!grid || grid._more || grid.dataset.collapsing) return;
    const from = grid.offsetHeight;
    const more = _openShots(grid, titleId);
    try {
        await more.start;
    } catch {
        more.close();
        showToast('Could not load captures', true);
        return;
    }
    await _nextFrame();     // the first cards are in
    const sab = grid.closest('.captures-game-group')?.querySelector('.captures-show-all');
    if (!sab || !grid.isConnected) return;
    sab.onclick = () => collapseCaptureGame(titleId, sab);
    Morph.label(sab, 'Show less');
    // The button and the games below ride down on it.
    const to = _shotsHeight(grid, Number(sab.dataset.total));
    if (to > from) Unfold.slide(grid, () => {}, { from, to, overflow: 'clip' });
    requestGlassPanelsUpdate();
}

// What of the games is in the window: not what lies just above it.
function _shotsInSight() {
    const { own, where } = _inSightOf(document.getElementById('captures-by-game-wrap'));
    return new Set(own.filter((el) => where.get(el).bottom > 0 && where.get(el).top < innerHeight));
}

function collapseCaptureGame(titleId, btn) {
    const grid = document.getElementById(`game-captures-${titleId}`);
    if (!grid || grid.dataset.collapsing) return;
    if (grid._more) grid._more.close();
    _lightboxDirty = true;

    Sight.all(grid);
    const cards = Array.from(grid.querySelectorAll('.capture-card'));
    const extra = cards.slice(_SHOT_PREVIEWS);
    // With the game's first row in sight all that is seen stays where it is, and the list folds up. From further down the
    // button stays, under the pointer: held there with two rows, the title and the first row jumped down by the second.
    const folds = cards[0].getBoundingClientRect().bottom > _PAGE_TOP;
    const fromTop = btn && !folds ? btn.getBoundingClientRect().top : null;
    if (!extra.length) { _finishCollapse(titleId, grid, fromTop); return; }
    grid.dataset.collapsing = '1';

    // Only the ones on screen are seen leaving, last first. The rest go with them.
    const there = _shotsInSight(), seen = extra.filter((el) => there.has(el)).reverse();
    const unit = Math.min(8, 120 / (seen.length || 1)), gone = { ..._REST, z: _FRONT_OUT.size };
    let ms = 0;
    if (!LiquidMotion.reduced()) seen.forEach((el, i) => {
        if (_moving.has(el)) { _turnBack(el, gone, 0); ms = Math.max(ms, _TURNS.fade); return; }     // it was only just coming in
        _move(el, _REST, gone, _FRONT_OUT.spring, 0, _FRONT_OUT.fade, [1, 0], i * unit);
        ms = Math.max(ms, i * unit + _FRONT_OUT.fade);
    });
    if (folds) Unfold.slide(grid, () => {}, { from: grid.offsetHeight, to: cards[Math.min(_SHOT_PREVIEWS, cards.length) - 1].offsetTop + cards[0].offsetHeight, overflow: 'clip' });
    setTimeout(() => {
        extra.forEach((el) => _settle(el));
        const range = document.createRange();
        range.setStartAfter(cards[_SHOT_PREVIEWS - 1]);
        range.setEndAfter(grid.lastChild);
        range.deleteContents();
        delete grid.dataset.collapsing;
        _finishCollapse(titleId, grid, fromTop, folds ? null : there);      // folded up, what comes into sight rides up with it
    }, ms);
}

function _finishCollapse(titleId, grid, fromTop, there) {
    const wrap = grid.closest('.captures-game-group');
    const sab = wrap?.querySelector('.captures-show-all');
    if (!sab) return;
    sab.onclick = () => expandCaptureGame(titleId, sab);
    Morph.label(sab, `Show all ${Number(sab.dataset.total).toLocaleString('en-US')}`);
    // The button stays under the pointer. The page used to keep its scroll position
    // while thousands of pixels above it went away, and landed among other games.
    const moved = fromTop == null ? 0 : sab.getBoundingClientRect().top - fromTop;
    if (Math.abs(moved) > 1) {
        if (window.lenis) {
            window.lenis.dimensions.resize();
            window.lenis.scrollTo(window.scrollY + moved, { immediate: true });
        } else window.scrollBy(0, moved);
    }
    // What lay above the window until now comes down into it, the nearest first: it stood there from one frame to the next.
    if (there && !LiquidMotion.reduced()) {
        Sight.look();
        Sight.now();
        const own = [..._shotsInSight()].filter((el) => !there.has(el)).reverse();
        own.forEach((el, i) => _risesIn(el, -1, i * Math.min(24, 200 / own.length)));
    }
    // What the page was too short to scroll, the button and all below it glide up.
    const left = fromTop == null ? 0 : fromTop - sab.getBoundingClientRect().top;
    if (left > 1) Unfold.slide(grid, () => {}, { from: grid.offsetHeight + left, overflow: 'clip' });
    requestGlassPanelsUpdate();
}

// The games of the by-game view: sideways with the front, as all that a tab or a view brings; and those further down
// as they are scrolled to.
function _gamesComeIn(wrap, enter) {
    if (_getMain().style.opacity === '0') return;       // fetched before their page is shown: they come in with it (nav.js _enterMain)
    if (enter) { _enterDir = enter; _enterWithin = 240; initScrollAnimations(wrap, true, true); } else _reapplyEntranceDir(wrap);
    initCaptureGroupAnimations(wrap);
}

// --- Captures view toggle ---
function setCapturesView(view) {
    // The one that is there stays as it is, as with a tab. If it could not be loaded, it is asked for again.
    const there = document.getElementById(view === 'by-game' ? 'captures-by-game-wrap' : 'captures-all-wrap');
    if (there?.children.length && document.querySelector('.view-toggle-captures .view-btn.active')?.dataset.view === view) return;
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
    }

    // Show the target view and re-trigger scroll animations
    const showWrap = view === 'by-game' ? byGameWrap : allWrap;
    const hideWrap = view === 'by-game' ? allWrap : byGameWrap;
    leaveView(hideWrap, showWrap, view === 'by-game', (enter) => {
        hideWrap.style.display = 'none';
        showWrap.style.display = '';
        _lightboxDirty = true;

        // Lazy-load by-game content on first toggle
        if (view === 'by-game' && !byGameWrap.children.length) {
            _loadByGame(byGameWrap, enter);
            return;
        }

        // Reset and replay entrance animations on the incoming view
        const all = [...showWrap.querySelectorAll(ANIM_SEL)];
        all.forEach(el => el.classList.remove('animate-in'));
        requestAnimationFrame(() => {
            if (view === 'by-game') _gamesComeIn(showWrap, enter);
            else {
                if (enter) { _enterDir = enter; _enterWithin = 240; }
                initScrollAnimations(showWrap, true);
            }
            requestGlassPanelsUpdate();
        });
    });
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

// Rings, dimming and ticks animate on the cards in sight; the rest just change.
let _farCards = null;       // still for now: leaving select mode clears the selection as well
function _stillFarCards() {
    if (_farCards) return;
    _farCards = Array.from(document.querySelectorAll('.capture-card')).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.bottom < -100 || r.top > window.innerHeight + 100;
    });
    _farCards.forEach((el) => el.classList.add('is-far'));
    requestAnimationFrame(() => requestAnimationFrame(() => {
        _farCards.forEach((el) => el.classList.remove('is-far'));
        _farCards = null;
    }));
}

function toggleSelectMode() {
    _selectMode = !_selectMode;
    _stillFarCards();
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
        // way out; it resets here, as the bar starts to form.
        if (_selectMode) {
            const countEl = document.getElementById('select-count');
            if (countEl) Morph.label(countEl, _selectedCaptures.size.toLocaleString('en-US') + ' selected');
        }
        Materialize[_selectMode ? 'show' : 'hide'](bar, 'is-open');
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
    _stillFarCards();
    // Only the open view's cards, those put away too; one still waiting to be added is off the page.
    // All are looked at before the first is changed: in turns, each look had the page worked out anew (20,000 took 5.7s).
    const cards = _captureCards().filter((card) => !card.isConnected || Sight.rect(card).height);
    for (const card of cards) {
        _selectedCaptures.add(card.dataset.contentId);
        card.classList.add('selected');
    }
    updateSelectCount();
}

function clearCaptureSelection() {
    _stillFarCards();
    _selectedCaptures.clear();
    _captureCards().forEach(c => c.classList.remove('selected'));
    updateSelectCount();
}

function updateSelectCount() {
    const countEl = document.getElementById('select-count');
    const dlBtn = document.getElementById('download-selected-btn');
    const topDl = document.getElementById('download-selected-top');
    const n = _selectedCaptures.size;
    if (countEl && _selectMode) Morph.label(countEl, n.toLocaleString('en-US') + ' selected');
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
    anchor.download = filename;   // or nav.js takes it for a page and fades this one out
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
}

function downloadSelectedCaptures() {
    const toDownload = [];
    _captureCards().forEach(card => {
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
