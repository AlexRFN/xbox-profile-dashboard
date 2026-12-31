// === heatmap.js ===
// What a day brought, on a small glass above it; and drag-to-range selection.
// Delegated on .heatmap-card — survives htmx content swaps.
// globals: initHeatmapTooltip

let _hmDrag = null;
let _hmObsRef = null;
let _hmFinishDrag = null;   // the current card's; the page's one mouseup listener below calls it
document.addEventListener('mouseup', () => { if (_hmDrag) _hmFinishDrag(); });
// The one that is there stays as it is, as with a tab.
document.addEventListener('htmx:confirm', (e) => { if (e.detail.elt.matches('.hm-tab.active')) e.preventDefault(); });

// It forms over the first day and glides along from day to day. One width for all it says: another would be another
// map for its glass, at every day.
const _dayTip = (() => {
    const REST = 90;                    // ms at one day at least: chasing each of a sweep made every fourth frame late
    let el = null, x = 0, y = 0, going = 0, next = 0, moved = 0;
    function make() {
        el = document.createElement('div');
        el.className = 'hm-tip';
        el.setAttribute('role', 'status');
        el.appendChild(document.createElement('span'));
        document.body.appendChild(el);
        if (window.LiquidGlass && LiquidGlass.supported) {
            el.setAttribute('data-liquid', 'bar');
            LiquidGlass.attach(el, 'bar');
        }
    }
    function show(cell, text) {
        clearTimeout(going);
        clearTimeout(next);
        if (!cell.isConnected) return;      // the year was changed meanwhile
        if (!el) make();
        const wait = moved + REST - performance.now();
        if (wait > 0 && el.classList.contains('show')) { next = setTimeout(show, wait, cell, text); return; }
        moved = performance.now();
        el.firstChild.textContent = text;
        const r = cell.getBoundingClientRect(), w = el.offsetWidth, h = el.offsetHeight, was = el.classList.contains('show');
        const nx = Math.round(Math.max(8, Math.min(r.left + r.width / 2 - w / 2, innerWidth - w - 8)));
        const ny = Math.round(r.top - h - 12 < 56 ? r.bottom + 12 : r.top - h - 12);
        if (was && !LiquidMotion.reduced()) {
            const [sx, sy] = (getComputedStyle(el).translate.match(/-?[\d.]+/g) || [0, 0]).map(Number), dx = x - nx + sx, dy = y - ny + (sy || 0);
            el.getAnimations().forEach((a) => a.cancel());
            Motion.play(el, Motion.curve(1, 0, 0, { w: Motion.RISE.w, z: 0.8 }, 0.004), (k) => ({ translate: `${(dx * k).toFixed(2)}px ${(dy * k).toFixed(2)}px` }));
        }
        x = nx;
        y = ny;
        Object.assign(el.style, { left: x + 'px', top: y + 'px' });
        if (!was) Materialize.show(el, 'show');
    }
    // `now`: the page moves, or a day is held. Else a moment later: between two days there is a gap.
    function hide(now) {
        clearTimeout(going);
        clearTimeout(next);
        if (el && el.classList.contains('show')) going = setTimeout(() => Materialize.hide(el, 'show'), now ? 0 : 90);
    }
    window.addEventListener('scroll', () => hide(true), { passive: true });
    return { show, hide };
})();

onPageLeave(() => {
    _dayTip.hide(true);
    if (_hmObsRef) _hmObsRef.disconnect();
    _hmObsRef = _hmFinishDrag = _hmDrag = null;
});

function initHeatmapTooltip() {
    if (_hmObsRef) { _hmObsRef.disconnect(); _hmObsRef = null; }
    const card = document.querySelector('.heatmap-card');
    if (!card) return;
    if (card._hmWatch) { card._hmWatch(); return; }     // this very card, back on the page (dive.js)
    function getCell(el) {
        return el?.closest?.('.hm-cell:not(.hm-hidden):not(.hm-legend-cell)') || null;
    }

    // --- Tooltip ---
    card.addEventListener('mouseover', (e) => {
        if (_hmDrag || pageMoves()) return;
        const cell = getCell(e.target);
        if (!cell || !cell.dataset.date) return;
        const count = parseInt(cell.dataset.count, 10) || 0;
        const day = new Date(cell.dataset.date + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
        _dayTip.show(cell, `${count || 'No'} achievement${count === 1 ? '' : 's'} on ${day}`);
    }, { passive: true });

    card.addEventListener('mouseout', (e) => {
        if (e.target.closest('.hm-cell')) _dayTip.hide();
    }, { passive: true });

    // --- Drag selection helpers ---
    // Cache heatmap cells — re-query only when content swaps (MutationObserver)
    let _hmCells = Array.from(card.querySelectorAll('.hm-cell[data-date]'));
    card._hmWatch = () => {
        _hmObsRef = new MutationObserver(() => {
            _hmCells = Array.from(card.querySelectorAll('.hm-cell[data-date]'));
        });
        _hmObsRef.observe(card, { childList: true, subtree: true });
        _hmFinishDrag = finishDrag;
    };
    card._hmWatch();

    function highlightRange(from, to) {
        const [lo, hi] = from <= to ? [from, to] : [to, from];
        for (let i = 0; i < _hmCells.length; i++) {
            const cell = _hmCells[i];
            cell.classList.toggle('hm-selected',
                !cell.classList.contains('hm-hidden') && cell.dataset.date >= lo && cell.dataset.date <= hi);
        }
    }

    function clearHighlight() {
        _hmCells.forEach(cell => cell.classList.remove('hm-selected'));
    }

    function finishDrag() {
        if (!_hmDrag) return;
        const { start, end } = _hmDrag;
        _hmDrag = null;
        card.classList.remove('hm-dragging');
        clearHighlight();
        // On the timeline a day is a place in the list (timeline.js); a stretch of days filters it.
        if (start === end && card.closest('.timeline-sidebar')) { timelineGoTo(start); return; }
        const [from, to] = start <= end ? [start, end] : [end, start];
        const hasAct = Array.from(card.querySelectorAll('.hm-cell[data-count]')).some(c =>
            c.dataset.date >= from && c.dataset.date <= to && parseInt(c.dataset.count) > 0);
        if (hasAct) {
            startSpaNav('/timeline?date_from=' + from + '&date_to=' + to);
        }
    }

    // --- Desktop: mousedown → drag → mouseup ---
    card.addEventListener('mousedown', (e) => {
        // Between two days is the one before.
        const cell = getCell(e.target) || (e.target.closest('.heatmap-grid') && getCell(document.elementFromPoint(e.clientX - 2, e.clientY - 2)));
        if (!cell) return;
        e.preventDefault();
        _dayTip.hide(true);
        _hmDrag = { start: cell.dataset.date, end: cell.dataset.date };
        card.classList.add('hm-dragging');
        highlightRange(cell.dataset.date, cell.dataset.date);
    });

    card.addEventListener('mousemove', (e) => {
        if (!_hmDrag) return;
        const cell = getCell(e.target);
        if (!cell || cell.dataset.date === _hmDrag.end) return;
        _hmDrag.end = cell.dataset.date;
        highlightRange(_hmDrag.start, _hmDrag.end);
    });

    // --- Mobile: longpress (400ms) → drag ---
    let longPressTimer = null;

    card.addEventListener('touchstart', (e) => {
        const cell = getCell(e.target);
        if (!cell) return;
        const startDate = cell.dataset.date;
        clearTimeout(longPressTimer);
        longPressTimer = setTimeout(() => {
            _hmDrag = { start: startDate, end: startDate };
            card.classList.add('hm-dragging');
            highlightRange(startDate, startDate);
            if (navigator.vibrate) navigator.vibrate(30);
        }, 400);
    }, { passive: true });

    card.addEventListener('touchmove', (e) => {
        if (!_hmDrag) { clearTimeout(longPressTimer); return; }
        e.preventDefault();
        const touch = e.touches[0];
        const el = document.elementFromPoint(touch.clientX, touch.clientY);
        const cell = getCell(el);
        if (!cell || cell.dataset.date === _hmDrag.end) return;
        _hmDrag.end = cell.dataset.date;
        highlightRange(_hmDrag.start, _hmDrag.end);
    }, { passive: false });

    card.addEventListener('touchend', () => {
        clearTimeout(longPressTimer);
        if (_hmDrag) finishDrag();
    });

    card.addEventListener('touchcancel', () => {
        clearTimeout(longPressTimer);
        _hmDrag = null;
        card.classList.remove('hm-dragging');
        clearHighlight();
    });
}
