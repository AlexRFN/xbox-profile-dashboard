// === timeline.js ===
// Timeline: quick nav pills, date filters, calendar picker (cross-month range),
// a card's opening, where the list is (calendar, month card) and going to a day.
// globals: setTimelineRange, clearTimelineFilters, clearDateFilter,
//          initTimelineCalendar, timelineGoTo,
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
    // The one that is there stays as it is, as with a tab. (All Time is lit with days of the calendar too, and clears them.)
    const days = fromEl.value || document.getElementById('timeline-until').value;
    if (btn.classList.contains('active') && !(range === 'all' && days)) return;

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
    document.getElementById('timeline-until').value = '';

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
    const to = document.getElementById('timeline-date-to')?.value || from, until = document.getElementById('timeline-until')?.value;
    if (until) return 'From ' + _fmtShortDate(until) + ' back';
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
        isSet: () => !!(document.getElementById('timeline-date-from')?.value || document.getElementById('timeline-until')?.value) && _activeRange() === 'all',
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

function clearDateFilter() { _setUntil(''); }

// The dates go, and the list starts at `day`, or at the newest.
function _setUntil(day) {
    for (const [id, v] of [['timeline-date-from', ''], ['timeline-date-to', ''], ['timeline-until', day]]) document.getElementById(id).value = v;
    _resetQuickNavPills();
    _refreshTimelineChips();
    const url = new URL(window.location);
    ['date', 'date_from', 'date_to'].forEach((k) => url.searchParams.delete(k));
    history.replaceState(history.state, '', url);
    htmx.trigger(document.querySelector('#timeline-filters [name="event_type"]'), 'change');
}

// --- Where the list is, and going to a day ---
// The calendar beside the list marks the days in sight, and the card under it tells about their month.
// No observers: the days are in order, so a few looks find the first and the last one in sight.
// Of a header that is there: far months are put away. Kept, or the whole page was searched for one in every frame.
let _tlHead = 0;
const _tlPin = () => (_tlHead ||= [...document.querySelectorAll('.timeline-month-header')].find((h) => h.offsetHeight)?.offsetHeight || 0) + (_tlHead ? 0 : 42) + 80;     // px the header takes at the top
window.addEventListener('resize', () => { _tlHead = 0; }, { passive: true });
// Kept until something is swapped: whenever a class changed anywhere, the browser counted all of them anew.
let _tlAll = null;
const _tlDays = () => _tlAll || (_tlAll = (document.getElementById('timeline') ? Sight.every(document.getElementById('timeline'), '.tl-day') : []));
const _tlDate = (day) => day.firstElementChild.dateTime;
// The first of `list` for which `is` holds; it holds for all after it too.
function _firstOf(list, is) {
    let lo = 0, hi = list.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (is(list[mid])) hi = mid; else lo = mid + 1; }
    return lo;
}

const _here = { cells: null, grid: null, from: '', to: '', raf: 0, timer: 0 };
onPageLeave(() => { _tlHead = 0; _tlAll = null; clearTimeout(_here.timer); Object.assign(_here, { cells: null, grid: null, from: '', to: '' }); });

function _followTimeline(scrolled) {
    _here.raf = 0;
    const days = _tlDays(), pin = _tlPin();
    if (!days.length) return;
    // A page that is still being put in has no sizes yet: none of its days was in sight, and it told about the last one's month.
    const first = Sight.rect(days[0]);
    if (first.top === first.bottom) { _askWhere(scrolled); return; }
    const a = Math.min(_firstOf(days, (d) => Sight.rect(d).bottom > pin), days.length - 1);
    const b = Math.max(_firstOf(days, (d) => Sight.rect(d).top > innerHeight - 40) - 1, a);
    const to = _tlDate(days[a]), from = _tlDate(days[b]), grid = document.getElementById('heatmap-grid');
    if (grid && (grid !== _here.grid || from !== _here.from || to !== _here.to)) {
        // The grid is in weekday order. Read the dates once, then touch only the cells
        // entering or leaving the window. A grid kept behind a game can have old marks.
        if (grid !== _here.grid) {
            _here.grid = grid;
            _here.cells = Array.from(grid.querySelectorAll('.hm-cell[data-date]'), el => ({ el, date: el.dataset.date }));
        }
        for (const c of _here.cells) {
            const here = c.date >= from && c.date <= to;
            if (here !== c.here) c.el.classList.toggle('hm-here', c.here = here);
        }
        Object.assign(_here, { from, to });
    }
    // The month's card and another year wait until the list is not flying by.
    clearTimeout(_here.timer);
    _here.timer = setTimeout(() => {
        _showMonth(days[a]?.closest('.timeline-month'));
        if (scrolled && grid && grid.isConnected && !_here.cells?.some((c) => c.date === to))
            htmx.ajax('GET', '/api/heatmap?year=' + to.slice(0, 4), { target: '#heatmap-content', swap: 'innerHTML' });
    }, 140);
}
const _askWhere = (scrolled) => { if (!_here.raf && document.getElementById('timeline')) _here.raf = Motion.frame(() => _followTimeline(scrolled)); };
window.addEventListener('scroll', () => _askWhere(true), { passive: true });
onSwapBatch(() => { _tlAll = null; _askWhere(false); });
document.addEventListener('DOMContentLoaded', () => _askWhere(false));

// --- Pictures that have to come from Xbox first ---
// The browser has six connections to the server, and a screenful of these held all of them for seconds: the
// list and the calendar waited behind. Four at a time, the nearest first, and none while the list flies by.
const _late = { busy: 0, timer: 0 };
function _fetchLate() {
    if (Dive.busy) { _askLate(); return; }          // not beside a game that opens or closes
    const mid = innerHeight / 2, far = (el) => { const r = el.getBoundingClientRect(); return Math.abs(r.top + r.height / 2 - mid); };
    const next = [...document.querySelectorAll('#main img[data-late]:not([data-late=""])')].filter((el) => el.offsetWidth && far(el) < innerHeight * 1.5).sort((a, b) => far(a) - far(b));
    for (const img of next.slice(0, 4 - _late.busy)) {
        _late.busy++;
        const empty = img.src;
        const done = (e) => {
            _late.busy--;
            if (e.type === 'error') img.src = empty;
            else {
                img.removeAttribute('data-late');
                img.animate([{ opacity: 0.2 }, {}], { duration: 260, easing: Motion.OUT });
            }
            _askLate();
        };
        img.addEventListener('load', done, { once: true });
        img.addEventListener('error', done, { once: true });
        img.loading = 'eager';                  // or it could wait again, and hold its place here
        img.src = img.dataset.late;
        img.dataset.late = '';                  // the cup stays until it is here
    }
}
const _askLate = () => { clearTimeout(_late.timer); _late.timer = setTimeout(_fetchLate, 120); };
window.addEventListener('scroll', _askLate, { passive: true });
onSwapBatch(_askLate);
document.addEventListener('DOMContentLoaded', _askLate);

// Its words go and the next month's come, the way the list goes; its points turn to theirs.
function _showMonth(month) {
    const box = document.getElementById('month-summary');
    if (!box || !month || box.dataset.month === month.dataset.month) return;
    const next = month.querySelector(':scope > template'), older = month.dataset.month < box.dataset.month;
    box.dataset.month = month.dataset.month;
    const was = box.querySelector('.ms-gs'), before = was ? Roll.read(was) : [];
    box.querySelector('.ms-old')?.remove();
    const old = document.createElement('div');
    old.className = 'ms-old';
    old.setAttribute('aria-hidden', 'true');
    Unfold.slide(box, () => {
        old.append(...box.childNodes);
        box.append(next.content.cloneNode(true));
    }, { whole: false, overflow: 'clip' });
    htmx.process(box);
    initBlurhash(box);
    _askLate();
    const score = box.querySelector('.ms-gs');
    if (LiquidMotion.reduced()) return;
    old.querySelector('.ms-gs')?.remove();
    const fresh = [...box.children].flatMap((el) => (el.className === 'ms-score' ? [...el.children].filter((k) => k !== score) : [el]));
    box.append(old);
    Motion.focus(old, false).onfinish = () => old.remove();
    const y = older ? 10 : -10;
    fresh.forEach((el, i) => Motion.focus(el, true, { delay: 60 + i * 35, pose: (p) => ({ translate: `0 ${(y * (1 - p)).toFixed(2)}px` }) }));
    if (score) Roll.play(score, before);
}

// A click on a day of the calendar. A day without anything is the one before it.
function timelineGoTo(day) {
    const days = _tlDays(), dates = [document.getElementById('timeline-date-from').value, document.getElementById('timeline-date-to').value];
    const until = document.getElementById('timeline-until').value, i = _firstOf(days, (d) => _tlDate(d) <= day);
    const inside = !dates[0] || (day >= dates[0] && day <= dates[1]);
    // It is in the list that is there, or newer than anything.
    if (inside && i < days.length && (i > 0 || !until || day <= until)) {
        Sight.show(days[i]);
        lenis.scrollTo(Math.max(0, scrollY + days[i].getBoundingClientRect().top - _tlPin() - 8), { duration: 0.9 });
        return;
    }
    _setUntil(day);
    // Under the calendar, in a narrow window, the list's own top.
    const top = matchMedia('(max-width: 1200px)').matches ? scrollY + document.getElementById('timeline').getBoundingClientRect().top - 72 : 0;
    lenis.scrollTo(Math.max(0, top), { duration: 0.6 });
}
document.addEventListener('click', (e) => {
    const key = e.target.closest?.('.timeline-sidebar .hm-month')?.dataset.month;
    if (key) timelineGoTo(_localDateStr(new Date(+key.slice(0, 4), +key.slice(5), 0)));       // the last of the month: the list goes backwards
});

// --- One game's card ---
// More than one achievement is a row of pictures; a click on the card sends each to its line in the list,
// and back. The two layouts are the stylesheet's (`.open`): here is only the way between them.
document.addEventListener('click', (e) => {
    const card = e.target.closest?.('.tl-card.has-list');
    if (card && !e.target.closest('a') && !String(getSelection())) _toggleTimelineCard(card);
});
const TL_LINE = 42;         // px: a line of the open list and the gap under it, or more
function _toggleTimelineCard(card) {
    const list = card.querySelector('.tl-list'), items = [...list.children].filter((el) => el.localName !== 'template'), open = !card.classList.contains('open');
    // Give the words their closed style before the first measurement, so they can fade in.
    list.classList.add('has-text');
    const from = items.map((el) => {
        const [x = 0, y = 0] = getComputedStyle(el).translate.split(' ').map(parseFloat).map((n) => n || 0);     // half way there
        return [el.offsetLeft + x, el.offsetTop + y];
    });
    list.style.setProperty('--w', list.clientWidth + 'px');
    // Only the lines in sight are sent, or fade: those further down are there, or gone. 857 on one day stood still for a second.
    const top = list.getBoundingClientRect().top, far = items.map((el, i) => i >= 12 && top + (open ? i * TL_LINE : from[i][1]) > innerHeight + 100);
    items.forEach((el, i) => el.classList.toggle('is-far', far[i]));
    card.querySelector('.tl-toggle').setAttribute('aria-expanded', String(open));
    // Open at the sides: the pictures swing up to 12px past their column, and its edge cut them beside the cover.
    Unfold.slide(list, () => card.classList.toggle('open', open), { overflow: 'visible clip' });
    _askLate();                 // the pictures behind "+26"
    const rest = list.querySelector('template');
    if (open && rest) watchRest(rest);
    if (LiquidMotion.reduced()) return;
    const to = items.map((el) => [el.offsetLeft, el.offsetTop]);        // all of them before the first moves, or each is laid out anew
    items.forEach((el, i) => {
        if (el._flight) el._flight.cancel();
        const dx = from[i][0] - to[i][0], dy = from[i][1] - to[i][1], way = Math.hypot(dx, dy);
        if (way < 1 || far[i]) return;
        el._flight = Motion.play(el, Motion.curve(1, 0, 0, { w: Motion.RISE.w, z: open ? Unfold.damping(way) : 1 }, 0.3 / way),
            (p) => ({ translate: `${(dx * p).toFixed(1)}px ${(dy * p).toFixed(1)}px` })).anim;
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
    return d.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' });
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
    Morph.turn(_cal.dropdown, ['.cal-title', '.cal-days'], renderCal);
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
const _calDot = (n) => '<span class="cal-dot" title="' + n + ' achievement' + (n !== 1 ? 's' : '') + '"></span>';
// A sync ends in a fresh #main (softRefresh), and may have brought new unlocks.
onSwapBatch((targets) => { if (targets.some((t) => t.id === 'main')) _cal.cache = {}; });

// The days at once, their dots when they are known: the panel opened empty until then, and its days were just there.
function renderCal() {
    const { year, month } = _cal, known = _cal.cache[year + '-' + month], activity = known || {};
    if (!known) _calActivity(year, month).then((got) => {
        if (_cal.year !== year || _cal.month !== month || !_cal.dropdown) return;   // moved on while this month loaded
        _cal.dropdown.querySelectorAll('.cal-days:not(.bm-was) .cal-day[data-date]').forEach((el) => {
            const n = parseInt(got[+el.dataset.date.slice(8)], 10) || 0;
            if (!n || el.querySelector('.cal-dot')) return;
            el.classList.add('cal-active');
            el.dataset.count = n;
            el.insertAdjacentHTML('beforeend', _calDot(n));
        });
    });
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
            (count > 0 ? _calDot(count) : '') +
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
