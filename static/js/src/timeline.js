// === timeline.js ===
// Timeline: quick nav pills, date filters, calendar picker (cross-month range),
// continuation fix (adopts loose events after Load More).
// globals: setTimelineRange, clearTimelineFilters, clearDateFilter,
//          initTimelineContinuationFix, initTimelineCalendar,
//          calGo, calNav, openCal, closeCal, calCancelRange, updateCalStatus, highlightCalRange

// --- Timeline quick nav pills ---
function _localDateStr(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function setTimelineRange(btn) {
    const range = btn.dataset.range;
    const fromEl = document.getElementById('timeline-date-from');
    const toEl = document.getElementById('timeline-date-to');
    if (!fromEl || !toEl) return;

    const now = new Date();
    let dateFrom = '', dateTo = '';

    if (range === 'this-month') {
        dateFrom = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-01';
        dateTo = _localDateStr(now);
    } else if (range === 'last-month') {
        const lm = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        const lmEnd = new Date(now.getFullYear(), now.getMonth(), 0);
        dateFrom = _localDateStr(lm);
        dateTo = _localDateStr(lmEnd);
    } else if (range === 'this-year') {
        dateFrom = now.getFullYear() + '-01-01';
        dateTo = _localDateStr(now);
    }
    // 'all' clears both

    fromEl.value = dateFrom;
    toEl.value = dateTo;

    // Update active pill
    btn.closest('.quick-nav-pills').querySelectorAll('.quick-nav-pill').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');


    // Persist in URL so reload/share/back preserve the preset range.
    try {
        const url = new URL(window.location);
        if (dateFrom) url.searchParams.set('date_from', dateFrom); else url.searchParams.delete('date_from');
        if (dateTo) url.searchParams.set('date_to', dateTo); else url.searchParams.delete('date_to');
        history.replaceState(history.state || { spa: true }, '', url);
    } catch (_) {}

    // A preset replaces any calendar range: the Date chip goes back to unset.
    _refreshTimelineChips();

    // Trigger htmx reload via the event_type select (has hx-trigger="change" + hx-include)
    const typeSelect = document.querySelector('#timeline-filters [name="event_type"]');
    if (typeSelect) {
        htmx.trigger(typeSelect, 'change');
    }
}

function _resetQuickNavPills() {
    document.querySelectorAll('.quick-nav-pill').forEach(p => p.classList.toggle('active', p.dataset.range === 'all'));
}

// --- Date chip (filterbar.js) ---
// The calendar range is a FilterBar chip: unset "Date ▾", set "May 1, 2024 –
// May 9, 2024 ✕". It opens the calendar dropdown under itself. A range pill
// other than All Time is a filter too (it counts toward Clear all), but it
// isn't the chip's: picking one leaves the chip unset.
function _timelineRow() { return document.getElementById('timeline-filters'); }
function _activeRange() {
    const p = document.querySelector('.quick-nav-pill.active');
    return p ? p.dataset.range : 'all';
}
function _refreshTimelineChips() {
    const row = _timelineRow();
    if (row && typeof FilterBar !== 'undefined') FilterBar.refresh(row);
}
function _calendarRangeLabel() {
    const from = document.getElementById('timeline-date-from')?.value;
    const to = document.getElementById('timeline-date-to')?.value || from;
    if (!from) return '';
    return from === to ? _fmtShortDate(from) : _fmtShortDate(from) + ' \u2013 ' + _fmtShortDate(to);
}

// The Date chip becomes the calendar (pour.js), in its place: left-aligned with it,
// right-aligned when it would run past the row.
function _placeCalUnder(btn) {
    const dd = _cal.dropdown, row = _timelineRow();
    if (!dd || !row || !btn) return;
    const rr = row.getBoundingClientRect(), br = btn.getBoundingClientRect();
    const w = dd.offsetWidth || 260;
    let left = br.left - rr.left;
    if (left + w > rr.width) left = Math.max(0, br.right - rr.left - w);
    dd.style.right = 'auto';
    dd.style.left = left + 'px';
    dd.style.top = (br.top - rr.top) + 'px';
    _cal.from = btn;
}

// The calendar isn't part of the tab exit either: close it when a page
// navigation starts instead of leaving it hanging over the sliding page.
['htmx:confirm', 'htmx:beforeRequest'].forEach((type) => document.addEventListener(type, (e) => {
    const d = e.detail;
    const nav = d && ((d.target && d.target.id === 'main') ||
        (d.elt && d.elt.getAttribute && d.elt.getAttribute('hx-target') === '#main'));
    if (nav && _cal.visible) closeCal();
}, true));

// The Date chip is built with the row, right after filterbar.js builds it (this listener
// is registered after its own; nav.js does the same after a page swap), so it enters with
// the other chips instead of popping in when the deferred calendar init runs.
document.addEventListener('DOMContentLoaded', () => _initTimelineDateChip());

function _initTimelineDateChip() {
    const row = _timelineRow();
    if (!row || typeof FilterBar === 'undefined' || !row._fbar || row._fbDate) return;
    row._fbDate = FilterBar.addChip(row, {
        label: 'Date',
        className: 'fchip-date',
        isSet: () => !!document.getElementById('timeline-date-from')?.value && _activeRange() === 'all',
        value: _calendarRangeLabel,
        onOpen: (btn) => {
            // The calendar is set up in idle time; a click before that sets it up now.
            if (!_cal.el || _cal.el !== document.getElementById('timeline-calendar')) initTimelineCalendar();
            if (!_cal.dropdown) return;
            if (_cal.visible) { closeCal(); return; }
            _placeCalUnder(btn);
            openCal();
        },
        onClear: clearDateFilter,
    });
    FilterBar.addSource(row, { isSet: () => _activeRange() !== 'all' });
    // Clear all keeps the old Clear: search, event type, dates, pills to All Time.
    row.addEventListener('filterbar:clearall', (e) => { e.preventDefault(); clearTimelineFilters(); });
}

// --- Clear timeline filters ---
function clearTimelineFilters() {
    const filters = document.getElementById('timeline-filters');
    if (!filters) return;
    filters.querySelectorAll('input, select').forEach(el => { el.value = ''; });
    _resetQuickNavPills();
    _refreshTimelineChips();
    // The date params too (as clearDateFilter does): a reload after Clear all
    // used to bring the old range back.
    try {
        const url = new URL(window.location);
        ['date', 'date_from', 'date_to'].forEach((k) => url.searchParams.delete(k));
        history.replaceState(history.state || { spa: true }, '', url);
    } catch (_) {}
    const typeSelect = filters.querySelector('[name="event_type"]');
    if (typeSelect) htmx.trigger(typeSelect, 'change');
}

function clearDateFilter() {
    const from = document.getElementById('timeline-date-from');
    const to = document.getElementById('timeline-date-to');
    if (from) from.value = '';
    if (to) to.value = '';
    _resetQuickNavPills();
    _refreshTimelineChips();
    // Also clear URL params
    const url = new URL(window.location);
    url.searchParams.delete('date');
    url.searchParams.delete('date_from');
    url.searchParams.delete('date_to');
    history.replaceState(null, '', url);
    const typeSelect = document.querySelector('#timeline-filters [name="event_type"]');
    if (typeSelect) htmx.trigger(typeSelect, 'change');
}

// --- Floating timeline month header ---
// After Load More, the htmx partial appends continuation events as loose children
// of #timeline (outside any .timeline-month). This function moves them into the
// last .timeline-month so the sticky header keeps working naturally — no floating
// clone needed.
let _timelineContFixInit = false;
function initTimelineContinuationFix() {
    if (_timelineContFixInit) return;
    if (!document.getElementById('timeline')) return;
    _timelineContFixInit = true;

    function adoptLooseEvents() {
        const timeline = document.getElementById('timeline');
        if (!timeline) return;
        // Find all .timeline-event that are direct children of #timeline (not inside .timeline-month)
        const loose = timeline.querySelectorAll(':scope > .timeline-event');
        if (!loose.length) return;

        // Find the last .timeline-month that precedes the first loose event
        let target = null;
        let node = loose[0].previousElementSibling;
        while (node) {
            if (node.classList.contains('timeline-month')) { target = node; break; }
            node = node.previousElementSibling;
        }
        if (!target) return;

        // Move each loose event into the target month container
        for (const ev of loose) {
            target.appendChild(ev);
        }
    }

    let queued = false;     // one event per inserted node: once per batch is enough
    document.body.addEventListener('htmx:afterSettle', () => {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => { queued = false; adoptLooseEvents(); });
    });
}

// --- Timeline calendar picker ---
// rangeStart: date string when first click of a cross-month range is pending
const _cal = { el: null, dropdown: null, visible: false, year: 0, month: 0, cache: {}, drag: null, rangeStart: null, hoverKey: null };
const _calMonths = ['January','February','March','April','May','June','July','August','September','October','November','December'];

onPageLeave(() => { Object.assign(_cal, { el: null, dropdown: null, from: null, visible: false, drag: null, rangeStart: null, hoverKey: null }); });

let _calDocClickInit = false;
let _calMouseupInit = false;
function initTimelineCalendar() {
    const container = document.getElementById('timeline-calendar');
    if (!container) return;
    // Once per calendar: the Date chip may set it up on a click before the idle
    // init gets here, and a second pass would double every listener below.
    _cal.el = container;
    _cal.dropdown = container.querySelector('.calendar-dropdown');
    if (container._calInit) { _initTimelineDateChip(); return; }
    container._calInit = true;
    const now = new Date();
    _cal.year = now.getFullYear();
    _cal.month = now.getMonth();

    container.querySelector('.calendar-toggle-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        _cal.visible ? closeCal() : openCal();
    });

    if (!_calDocClickInit) {
        _calDocClickInit = true;
        document.addEventListener('click', (e) => {
            // The Date chip (or the fold menu's "Date…") opens the calendar from outside the container.
            if (_cal.visible && _cal.el && _cal.el.isConnected && e.target.isConnected && !_cal.el.contains(e.target)
                && !e.target.closest('.fchip-date, .fchip-fold, .fmenu')) closeCal();
        });
    }

    function getDay(el) {
        return el?.closest?.('.cal-day:not(.cal-empty):not(.cal-future)') || null;
    }

    // Click: first click sets rangeStart, second click completes range.
    // If both clicks are same day, navigate as single day.
    // Drag within a month still works for quick same-month ranges.
    _cal.dropdown.addEventListener('mousedown', (e) => {
        const day = getDay(e.target);
        if (!day) return;
        e.preventDefault();
        _cal.drag = { start: day.dataset.date, end: day.dataset.date, moved: false };
        highlightCalRange(day.dataset.date, day.dataset.date);
    });

    _cal.dropdown.addEventListener('mousemove', (e) => {
        if (!_cal.drag) {
            // Hover preview when rangeStart is pending
            if (_cal.rangeStart) {
                const day = getDay(e.target);
                if (!day) return;
                // Skip when neither anchor nor hovered day changed since the last
                // event — mousemove fires per pointer step (120+/s on high-Hz mice)
                // while the preview only changes when the hovered CELL changes.
                // Without this, every event re-toggles classes on all ~40 day cells.
                const hoverKey = _cal.rangeStart + '|' + day.dataset.date;
                if (hoverKey === _cal.hoverKey) return;
                _cal.hoverKey = hoverKey;
                highlightCalRange(_cal.rangeStart, day.dataset.date);
            }
            return;
        }
        const day = getDay(e.target);
        if (!day || day.dataset.date === _cal.drag.end) return;
        _cal.drag.moved = true;
        _cal.drag.end = day.dataset.date;
        // If rangeStart pending, extend from that instead
        const from = _cal.rangeStart || _cal.drag.start;
        highlightCalRange(from, day.dataset.date);
    });

    if (!_calMouseupInit) {
        _calMouseupInit = true;
        document.addEventListener('mouseup', () => {
            if (!_cal.drag) return;
            const { start, end, moved } = _cal.drag;
            _cal.drag = null;

            if (moved) {
                // Dragged within month — complete the range (include rangeStart if pending)
                const from = _cal.rangeStart || start;
                _cal.rangeStart = null;
                const [lo, hi] = from <= end ? [from, end] : [end, from];
                calGo(lo, hi);
            } else {
                // Simple click
                if (_cal.rangeStart) {
                    // Second click — complete cross-month range
                    const [lo, hi] = _cal.rangeStart <= start ? [_cal.rangeStart, start] : [start, _cal.rangeStart];
                    _cal.rangeStart = null;
                    calGo(lo, hi);
                } else {
                    // First click — set as range start, wait for second
                    _cal.rangeStart = start;
                    highlightCalRange(start, start);
                    updateCalStatus();
                }
            }
        });
    }

    // Touch: quick tap = single day or range end, longpress = begin drag
    let calLP = null;
    _cal.dropdown.addEventListener('touchstart', (e) => {
        const day = getDay(e.target);
        if (!day) return;
        const d = day.dataset.date;
        clearTimeout(calLP);
        calLP = setTimeout(() => {
            calLP = null;
            _cal.drag = { start: d, end: d, moved: false };
            const from = _cal.rangeStart || d;
            highlightCalRange(from, d);
            if (navigator.vibrate) navigator.vibrate(30);
        }, 400);
    }, { passive: true });

    _cal.dropdown.addEventListener('touchmove', (e) => {
        if (!_cal.drag) { clearTimeout(calLP); return; }
        e.preventDefault();
        const touch = e.touches[0];
        const day = getDay(document.elementFromPoint(touch.clientX, touch.clientY));
        if (!day || day.dataset.date === _cal.drag.end) return;
        _cal.drag.moved = true;
        _cal.drag.end = day.dataset.date;
        const from = _cal.rangeStart || _cal.drag.start;
        highlightCalRange(from, day.dataset.date);
    }, { passive: false });

    _cal.dropdown.addEventListener('touchend', (e) => {
        if (_cal.drag) {
            const { start, end, moved } = _cal.drag;
            _cal.drag = null;
            if (moved) {
                const from = _cal.rangeStart || start;
                _cal.rangeStart = null;
                const [lo, hi] = from <= end ? [from, end] : [end, from];
                calGo(lo, hi);
            } else {
                // Longpress without drag = set range start
                if (_cal.rangeStart) {
                    const [lo, hi] = _cal.rangeStart <= start ? [_cal.rangeStart, start] : [start, _cal.rangeStart];
                    _cal.rangeStart = null;
                    calGo(lo, hi);
                } else {
                    _cal.rangeStart = start;
                    highlightCalRange(start, start);
                    updateCalStatus();
                }
            }
        } else if (calLP) {
            clearTimeout(calLP);
            calLP = null;
            const day = getDay(e.target);
            if (!day) return;
            if (_cal.rangeStart) {
                const [lo, hi] = _cal.rangeStart <= day.dataset.date ? [_cal.rangeStart, day.dataset.date] : [day.dataset.date, _cal.rangeStart];
                _cal.rangeStart = null;
                calGo(lo, hi);
            } else {
                calGo(day.dataset.date, day.dataset.date);
            }
        }
    });

    _initTimelineDateChip();
}

function calGo(from, to) {
    const fromEl = document.getElementById('timeline-date-from');
    const toEl = document.getElementById('timeline-date-to');
    const typeSelect = document.querySelector('#timeline-filters [name="event_type"]');
    // If we're not on the timeline tab (filter inputs missing), fall back to SPA nav.
    if (!fromEl || !toEl || !typeSelect) {
        startSpaNav('/timeline?date_from=' + from + '&date_to=' + to);
        return;
    }
    fromEl.value = from;
    toEl.value = to;
    _resetQuickNavPills();
    closeCal();
    _refreshTimelineChips();
    // Persist the picked range in the URL so reload/share/back preserve it.
    // The partial-target request below won't push (hx-target is #timeline, not
    // #main) so we replaceState ourselves.
    try {
        const params = new URLSearchParams(location.search);
        params.set('date_from', from);
        params.set('date_to', to);
        history.replaceState(history.state || { spa: true }, '', location.pathname + '?' + params.toString());
    } catch (_) {}
    htmx.trigger(typeSelect, 'change');
}

function _fmtShortDate(iso) {
    // Match Python shortdate filter ("Apr 18, 2026")
    const d = new Date(iso + 'T00:00:00');
    if (isNaN(d)) return iso;
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

let _calDayCache = null;
function highlightCalRange(from, to) {
    const [lo, hi] = from <= to ? [from, to] : [to, from];
    if (!_calDayCache) _calDayCache = _cal.dropdown.querySelectorAll('.cal-day[data-date]');
    _calDayCache.forEach(d => {
        const inRange = d.dataset.date >= lo && d.dataset.date <= hi;
        const isAnchor = _cal.rangeStart && d.dataset.date === _cal.rangeStart;
        d.classList.toggle('cal-selected', inRange);
        d.classList.toggle('cal-range-anchor', isAnchor);
    });
}

function updateCalStatus() {
    let bar = _cal.dropdown.querySelector('.cal-status:not(.is-leaving)');
    if (_cal.rangeStart) {
        const d = new Date(_cal.rangeStart + 'T00:00:00');
        const label = _calMonths[d.getMonth()].slice(0, 3) + ' ' + d.getDate() + ', ' + d.getFullYear();
        const fresh = !bar;
        if (fresh) {
            bar = document.createElement('div');
            bar.className = 'cal-status';
            bar.style.display = 'none';
            _cal.dropdown.appendChild(bar);
        }
        bar.textContent = '';
        const fromEl = document.createElement('span');
        fromEl.innerHTML = 'From <strong>' + label + '</strong> — click end date ';
        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'cal-cancel-range';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.addEventListener('click', calCancelRange);
        bar.appendChild(fromEl);
        bar.appendChild(cancelBtn);
        // A new hint grows in under the grid instead of appearing in place.
        if (fresh) Morph.show(bar, true, { axis: 'y', display: 'flex' });
    } else if (bar && !bar.classList.contains('is-leaving')) {
        bar.classList.add('is-leaving');
        Morph.remove(bar, { axis: 'y' });
    }
}

function calCancelRange() {
    _cal.rangeStart = null;
    _cal.dropdown.querySelectorAll('.cal-day').forEach(d => {
        d.classList.remove('cal-selected', 'cal-range-anchor');
    });
    const bar = _cal.dropdown.querySelector('.cal-status:not(.is-leaving)');
    if (bar) { bar.classList.add('is-leaving'); Morph.remove(bar, { axis: 'y' }); }
}

function _dateChipOpen(on) {
    const chip = _timelineRow()?._fbDate;
    if (!chip) return;
    chip.classList.toggle('is-open', on);
    chip.setAttribute('aria-expanded', String(on));
}

function openCal() {
    _dateChipOpen(true);
    _cal.visible = true;
    _cal.rangeStart = null;
    _cal.dropdown.classList.add('open');
    if (window.invalidateGlassRects) window.invalidateGlassRects();
    renderCal();
    Pour.open(_cal.dropdown, _cal.from);
}

function closeCal() {
    _dateChipOpen(false);
    _cal.visible = false;
    _cal.rangeStart = null;
    const dd = _cal.dropdown;
    Pour.close(dd, _cal.from, () => {
        if (_cal.visible && _cal.dropdown === dd) return;
        dd.classList.remove('open');
        if (window.invalidateGlassRects) window.invalidateGlassRects();
    });
    _calDayCache = null;
}

function calNav(delta) {
    _cal.month += delta;
    if (_cal.month < 0) { _cal.month = 11; _cal.year--; }
    if (_cal.month > 11) { _cal.month = 0; _cal.year++; }
    renderCal();
}

// Unlocks per day of one month (0-based), for the dots. datepicker.js uses it too.
async function _calActivity(year, month) {
    const key = year + '-' + month, cache = _cal.cache;
    if (!cache[key]) {
        try {
            const r = await fetch('/api/activity/month?year=' + year + '&month=' + (month + 1));
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            cache[key] = await r.json();
        } catch { return {}; }   // the dots are a hint; try again next time
    }
    return cache[key];
}
// A sync ends in a fresh #main (softRefresh), and may have brought new unlocks.
onSwapBatch((targets) => { if (targets.some((t) => t.id === 'main')) _cal.cache = {}; });

async function renderCal() {
    const { year, month } = _cal;
    const activity = await _calActivity(year, month);
    if (_cal.year !== year || _cal.month !== month) return;   // moved on while this month loaded
    const firstDow = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const todayStr = _localDateStr(new Date());
    const mm = String(month + 1).padStart(2, '0');

    let html = '<div class="cal-header">' +
        '<button class="cal-nav" onclick="calNav(-1)"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M15 18l-6-6 6-6"/></svg></button>' +
        '<span class="cal-title">' + _calMonths[month] + ' ' + year + '</span>' +
        '<button class="cal-nav" onclick="calNav(1)"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M9 18l6-6-6-6"/></svg></button>' +
        '</div><div class="cal-weekdays"><span>Su</span><span>Mo</span><span>Tu</span><span>We</span><span>Th</span><span>Fr</span><span>Sa</span></div><div class="cal-days">';

    for (let i = 0; i < firstDow; i++) html += '<div class="cal-day cal-empty"></div>';

    for (let d = 1; d <= daysInMonth; d++) {
        const ds = year + '-' + mm + '-' + String(d).padStart(2, '0');
        const count = parseInt(activity[d], 10) || 0;
        const future = ds > todayStr;
        const today = ds === todayStr;
        let cls = 'cal-day';
        if (future) cls += ' cal-future';
        if (today) cls += ' cal-today';
        if (count > 0) cls += ' cal-active';
        // Mark as selected/anchor if rangeStart is pending and this day is in range
        if (_cal.rangeStart) {
            if (ds === _cal.rangeStart) cls += ' cal-range-anchor cal-selected';
        }
        html += '<div class="' + cls + '" data-date="' + ds + '" data-count="' + count + '">' +
            '<span class="cal-day-num">' + d + '</span>' +
            (count > 0 ? '<span class="cal-dot" title="' + count + ' achievement' + (count !== 1 ? 's' : '') + '"></span>' : '') +
            '</div>';
    }
    html += '</div>';
    // Keep the range hint across month changes: rebuilt, it would rise in again.
    const keepBar = _cal.dropdown.querySelector('.cal-status:not(.is-leaving)');
    _cal.dropdown.innerHTML = html;
    if (keepBar && _cal.rangeStart) _cal.dropdown.appendChild(keepBar);
    _calDayCache = null; // invalidate cached NodeList after DOM rebuild
    updateCalStatus();
}
