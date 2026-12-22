// === datepicker.js ===
// One date in the glass calendar of the timeline (same panel, days and activity dots),
// instead of the browser's own. Markup: date_field macro (macros.html).
// The value lives in a hidden input; a pick fires its `change`.
// globals: DatePicker (toggle, clear, nav). Uses _cal.cache, _calMonths, _fmtShortDate,
//          _localDateStr from timeline.js.

const DatePicker = (() => {
    let cur = null;   // { root, btn, panel, input, y, m, focus }
    const parts = (root) => ({
        root,
        btn: root.querySelector('.date-btn'),
        panel: root.querySelector('.calendar-dropdown'),
        input: root.querySelector('input[type="hidden"]'),
    });
    const parse = (iso) => new Date(iso + 'T00:00:00');
    const chevron = (d) => '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5"><path d="' + d + '"/></svg>';

    async function activity(y, m) {
        const key = y + '-' + m;
        if (!_cal.cache[key]) {
            try {
                const r = await fetch('/api/activity/month?year=' + y + '&month=' + (m + 1));
                if (!r.ok) throw new Error(`HTTP ${r.status}`);
                _cal.cache[key] = await r.json();
            } catch { return {}; }   // the dots are a hint; try again next time
        }
        return _cal.cache[key];
    }

    function draw() {
        const c = cur, { y, m } = c;
        const today = _localDateStr(new Date()), picked = c.input.value;
        const now = new Date(), last = y > now.getFullYear() || (y === now.getFullYear() && m >= now.getMonth());
        const nav = (months, label, path, off) => '<button type="button" class="cal-nav" data-nav="' + months + '" aria-label="' + label + '"' + (off ? ' disabled' : '') + '>' + chevron(path) + '</button>';
        let html = '<div class="cal-header">' +
            '<span class="cal-navs">' + nav(-12, 'Previous year', 'M18 18l-6-6 6-6M11 18l-6-6 6-6') + nav(-1, 'Previous month', 'M15 18l-6-6 6-6') + '</span>' +
            '<span class="cal-title" aria-live="polite">' + _calMonths[m] + ' ' + y + '</span>' +
            '<span class="cal-navs">' + nav(1, 'Next month', 'M9 18l6-6-6-6', last) + nav(12, 'Next year', 'M6 18l6-6-6-6M13 18l6-6-6-6', y >= now.getFullYear()) + '</span>' +
            '</div><div class="cal-weekdays">' + ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].map((d) => '<span>' + d + '</span>').join('') + '</div><div class="cal-days">';
        html += '<div class="cal-day cal-empty"></div>'.repeat(new Date(y, m, 1).getDay());
        const days = new Date(y, m + 1, 0).getDate();
        for (let d = 1; d <= days; d++) {
            const ds = _localDateStr(new Date(y, m, d));
            const cls = 'cal-day' + (ds > today ? ' cal-future' : '') + (ds === today ? ' cal-today' : '') + (ds === picked ? ' cal-selected' : '');
            html += '<button type="button" class="' + cls + '" data-date="' + ds + '" data-day="' + d + '" tabindex="' + (ds === c.focus ? 0 : -1) + '"' +
                ' aria-label="' + _fmtShortDate(ds) + '"' + (ds === picked ? ' aria-pressed="true"' : '') + (ds > today ? ' disabled' : '') + '>' +
                '<span class="cal-day-num">' + d + '</span></button>';
        }
        c.panel.innerHTML = html + '</div>';
        activity(y, m).then((days_) => {
            if (cur !== c || c.y !== y || c.m !== m) return;
            c.panel.querySelectorAll('.cal-day[data-day]').forEach((el) => {
                const n = parseInt(days_[el.dataset.day], 10) || 0;
                if (!n || el.disabled || el.querySelector('.cal-dot')) return;
                const dot = document.createElement('span');
                dot.className = 'cal-dot';
                dot.title = n + ' achievement' + (n !== 1 ? 's' : '');
                el.appendChild(dot);
            });
        });
    }

    // Shows the month of `iso` with that day as the keyboard's position.
    function goTo(iso, focus) {
        const today = _localDateStr(new Date());
        const d = parse(iso > today ? today : iso);
        cur.focus = _localDateStr(d);
        cur.y = d.getFullYear();
        cur.m = d.getMonth();
        draw();
        if (focus) cur.panel.querySelector('[data-date="' + cur.focus + '"]')?.focus({ preventScroll: true });
    }
    function shift(iso, months) {
        const d = parse(iso), day = d.getDate();
        d.setDate(1);
        d.setMonth(d.getMonth() + months);
        d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
        return _localDateStr(d);
    }

    function open(root) {
        close();
        cur = parts(root);
        goTo(cur.input.value || _localDateStr(new Date()));
        cur.panel.classList.add('open');
        cur.btn.setAttribute('aria-expanded', 'true');
        if (window.invalidateGlassRects) window.invalidateGlassRects();
    }
    function close(refocus) {
        if (!cur) return;
        const c = cur;
        cur = null;
        c.panel.classList.remove('open');
        c.btn.setAttribute('aria-expanded', 'false');
        if (refocus) c.btn.focus({ preventScroll: true });
        if (window.invalidateGlassRects) window.invalidateGlassRects();
    }
    function set(root, iso) {
        const p = parts(root);
        if (p.input.value === iso) return;
        p.input.value = iso;
        Morph.label(p.btn.querySelector('.date-label'), iso ? _fmtShortDate(iso) : p.btn.dataset.empty);
        root.classList.toggle('is-set', !!iso);
        p.input.dispatchEvent(new Event('change', { bubbles: true }));
    }

    document.addEventListener('click', (e) => {
        if (!cur) return;
        if (!cur.root.contains(e.target)) { if (e.target.isConnected) close(); return; }
        const nav = e.target.closest('.cal-nav'), day = e.target.closest('.cal-day[data-date]');
        if (nav) {
            const step = nav.dataset.nav;
            goTo(shift(cur.focus, +step));
            cur.panel.querySelector('[data-nav="' + step + '"]:not(:disabled)')?.focus({ preventScroll: true });
        } else if (day) {
            const root = cur.root;
            close(true);
            set(root, day.dataset.date);
        }
    });
    document.addEventListener('keydown', (e) => {
        if (!cur) return;
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); return; }
        if (!e.target.closest || !cur.root.contains(e.target)) return;
        if (e.target === cur.btn && e.key === 'ArrowDown') { e.preventDefault(); goTo(cur.focus, true); return; }
        if (!e.target.classList.contains('cal-day')) return;
        const days = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
        const months = { PageUp: -1, PageDown: 1 }[e.key];
        if (!days && !months) return;
        e.preventDefault();
        if (months) { goTo(shift(cur.focus, months * (e.shiftKey ? 12 : 1)), true); return; }
        const d = parse(cur.focus);
        d.setDate(d.getDate() + days);
        goTo(_localDateStr(d), true);
    }, true);
    // Not left hanging over a page that slides away.
    document.addEventListener('htmx:confirm', () => close(), true);

    return {
        toggle(btn) {
            const root = btn.closest('.date-field');
            if (cur && cur.root === root) close(); else open(root);
        },
        clear(btn) { close(); set(btn.closest('.date-field'), ''); },
    };
})();
