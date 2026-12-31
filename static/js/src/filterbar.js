// === filterbar.js ===
// Filter rows as chips + glass menus (Library, Achievements, Timeline).
// globals: FilterBar
// Spec: docs/superpowers/specs/2026-12-19-filter-row-design.md
//
// Enhances `.filters-inline[data-filterbar]`. The native <select>s stay in the
// form, hidden; picking from a menu sets the select and fires its own `change`,
// so htmx (hx-trigger="change", hx-include), the library view switch, exports,
// and every restore path keep reading the same fields. Roles are declared on
// the selects:
//
//   data-fb="filter" data-fb-label="Status"   filter chip: unset = label + ▾ (quiet);
//                                             set = value + ✕, tinted; ✕ clears it
//   data-fb="sort" [data-fb-dir="sort_dir"]   sort chip at the end. With data-fb-dir the
//        [data-fb-asc="name,…"]               named select holds the direction: picking
//                                             the current field reverses it, a new field
//                                             starts ascending if listed, else descending
//   data-fb="display" data-fb-label="Group"   display chip at the end: value + ▾, never
//                                             tinted, no ✕, left alone by Clear all
//   data-fb="dir"                             hidden, no chip
//   data-fb-search                            (filter) its menu gets a search field
//                                             (long lists: every game)
//
// Page code can add chips that aren't selects (Timeline's Date):
//   FilterBar.addChip(root, { label, isSet(), value(), onOpen(btn), onClear(), className? })
//   FilterBar.addSource(root, { isSet() })      counts toward Clear all, no chip
//   FilterBar.refresh(root)                      re-label after page-side state changes
//   row event 'filterbar:clearall' (cancelable): preventDefault() = the page cleared
//
// Narrow rows: when the filter chips don't fit beside the search (and the
// display chips), they fold into one "Filters · n ▾" chip whose menu lists each
// facet as a section (row class fb-folded). ≤768px the search already takes its
// own line (responsive.css), so only the chips must fit.
//
// Motion: labels morph (Morph.label: crossfade + width spring), Clear all grows in
// and out (Morph.show), the menu grows out of its chip (liquid 'panel' glass, the
// calendar's material) and fades out quickly.

const FilterBar = (() => {
    const ICON = (d, w = 14, sw = 2.2) =>
        `<svg class="fchip-ico" viewBox="0 0 24 24" width="${w}" height="${w}" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
    const CHEVRON = ICON('M6 9l6 6 6-6');
    const CROSS = ICON('M17 7L7 17M7 7l10 10', 13, 2.4).replace('fchip-ico', 'fchip-ico fchip-x');
    const ARROW = (dir) => ICON(dir === 'asc' ? 'M12 19V5M6 11l6-6 6 6' : 'M12 5v14M6 13l6 6 6-6');
    const CHECK = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg>';
    const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

    let current = null;   // the bar on the page (one row per page)

    // "Backlog (12)" → { text: 'Backlog', count: 12 }
    function parseOption(o) {
        const raw = o.textContent.trim();
        const m = raw.match(/^(.*?)\s*\((\d+)\)$/);
        return { value: o.value, text: m ? m[1] : raw, count: m ? +m[2] : null };
    }
    const optionsOf = (sel) => [...sel.options].map(parseOption);
    const selectedText = (sel) => {
        const o = sel.options[sel.selectedIndex];
        return o ? parseOption(o).text : '';
    };

    // ---- Chips ---------------------------------------------------------------
    // A chip: { kind: 'filter'|'display'|'sort'|'custom', btn, sel?, label?, spec? }
    const isSet = (c) => c.kind === 'filter' ? !!c.sel.value : c.kind === 'custom' ? !!c.spec.isSet() : false;
    const facets = (st) => st.chips.filter((c) => c.kind === 'filter' || c.kind === 'custom');
    const foldCount = (st) => facets(st).filter(isSet).length;

    function chipView(st, c) {
        if (c.kind === 'fold') {
            const n = foldCount(st);
            return {
                key: 'fold:' + n,
                html: `<span class="fchip-text">${n ? `Filters · ${n}` : 'Filters'}</span>${CHEVRON}`,
                aria: n ? `Filters, ${n} active` : 'Filters',
            };
        }
        if (c.kind === 'sort') {
            const dir = st.dirSel ? st.dirSel.value : null;
            const text = esc(selectedText(c.sel));
            return {
                key: c.sel.value + '|' + (dir || ''),
                html: (dir ? ARROW(dir) : '') + `<span class="fchip-text">${text}</span>` + (dir ? '' : CHEVRON),
                aria: `Sort: ${selectedText(c.sel)}${dir ? (dir === 'asc' ? ', ascending' : ', descending') : ''}`,
            };
        }
        if (c.kind === 'display') {
            return {
                key: c.sel.value,
                html: `<span class="fchip-text">${esc(selectedText(c.sel))}</span>${CHEVRON}`,
                aria: `${c.label}: ${selectedText(c.sel)}`,
            };
        }
        const on = isSet(c);
        const value = on ? (c.kind === 'custom' ? c.spec.value() : selectedText(c.sel)) : '';
        return {
            key: on ? 'set:' + value : 'unset',
            html: on ? `<span class="fchip-text">${esc(value)}</span>${CROSS}`
                     : `<span class="fchip-text">${esc(c.label)}</span>${CHEVRON}`,
            aria: on ? `${c.label}: ${value}. Press Delete to clear` : `${c.label} filter`,
        };
    }

    function anyActive(st) {
        if (st.chips.some(isSet)) return true;
        if (st.sources.some((s) => s.isSet())) return true;
        return !!(st.search && st.search.value.trim());
    }

    function sync(st, animate = true) {
        for (const c of st.chips) {
            const v = chipView(st, c);
            c.btn.classList.toggle('is-set', c.kind === 'fold' ? foldCount(st) > 0 : isSet(c));
            c.btn.setAttribute('aria-label', v.aria);
            if (c.btn._fbKey === v.key) continue;
            c.btn._fbKey = v.key;
            if (animate && (typeof Morph !== 'undefined')) Morph.label(c.btn, { html: v.html });
            else c.btn.innerHTML = v.html;
        }
        const any = anyActive(st);
        if (st.clearOn !== any) {
            st.clearOn = any;
            if (any) joinEntrance(st, st.clearBtn);
            if (animate && (typeof Morph !== 'undefined')) Morph.show(st.clearBtn, any, { display: 'inline-flex' });
            else st.clearBtn.style.display = any ? 'inline-flex' : 'none';
        }
        checkFit(st);
    }

    // ---- Entrance / exit -------------------------------------------------------
    // Every chip is .anim-drop: it drops in with the page entrance (the scroll
    // observer adds .animate-in) and slides out with the tab exit (which only
    // moves .anim-*.animate-in). An element that appears AFTER the entrance ran
    // (Clear all, the fold chip, the Date chip) takes .animate-in itself —
    // otherwise it would sit at the entrance's hidden state, or stay put while
    // the rest of the page slides away.
    function joinEntrance(st, el) {
        if (el.classList.contains('animate-in')) return;
        if (st.root.querySelector('.fchip.animate-in, input[type="search"].animate-in')) el.classList.add('animate-in');
    }

    // ---- Overflow fold ---------------------------------------------------------
    // Widths of the facet chips are cached while they're shown (and not mid width
    // spring), so the decision to unfold can be made while they're hidden.
    const SEARCH_MIN = 200;
    const narrow = () => window.matchMedia('(max-width: 768px)').matches;
    function checkFit(st) {
        if (!st.foldBtn) return;
        if (!st.root.isConnected) return;       // kept behind a game: it comes back
        const folded = st.root.classList.contains('fb-folded');
        const gap = parseFloat(getComputedStyle(st.root).columnGap) || 8;
        if (!folded) {
            for (const c of facets(st)) if (!c.btn.style.width && c.btn.offsetWidth) c.w = c.btn.offsetWidth;
        }
        const ends = st.chips.filter((c) => c.kind === 'display' || c.kind === 'sort');
        const clearW = st.clearOn ? (st.clearBtn.offsetWidth || 72) : 0;
        let need = facets(st).reduce((a, c) => a + (c.w || 90), 0) + ends.reduce((a, c) => a + c.btn.offsetWidth, 0) + clearW;
        let items = facets(st).length + ends.length + (st.clearOn ? 1 : 0);
        if (st.search && !narrow()) { need += SEARCH_MIN; items++; }
        need += gap * Math.max(0, items - 1);
        // 24px of hysteresis: a label morph near the edge mustn't flap the fold.
        const avail = st.root.clientWidth;
        const fold = folded ? need > avail - 24 : need > avail;
        if (fold === folded) return;
        if (fold && st.open && st.open.kind !== 'fold' && st.open.kind !== 'display' && st.open.kind !== 'sort') close(st, { instant: true });
        if (!fold && st.open && st.open.kind === 'fold') close(st, { instant: true });
        if (fold) joinEntrance(st, st.foldBtn);
        // Built folded (narrow load), the entrance skipped the hidden facet chips:
        // they'd unfold at its hidden state (opacity 0) — join them now.
        else for (const c of facets(st)) joinEntrance(st, c.btn);
        st.root.classList.toggle('fb-folded', fold);
        if (window.invalidateGlassRects) window.invalidateGlassRects();
    }

    // Set a select and let its own change event drive htmx and everything else.
    function commit(sel) {
        sel.dispatchEvent(new Event('change', { bubbles: true }));
    }

    // ---- Menu ----------------------------------------------------------------
    // One for each chip that is on its way: with a single one for the row, a menu that was still opening or closing was
    // cut off as another chip was clicked. `c`: the chip; its own, one that is free, or a new one.
    function ensureMenu(st, c) {
        const there = st.menus.filter((m) => m.isConnected);
        const m = there.find((e) => e._for === c) || there.find((e) => e.hidden) || makeMenu(st);
        m._for = c;
        return (st.menu = m);
    }
    function makeMenu(st) {
        const m = document.createElement('div');
        m.className = 'fmenu';
        m.setAttribute('role', 'listbox');
        m.tabIndex = -1;
        m.hidden = true;
        st.root.appendChild(m);
        if (window.LiquidGlass && LiquidGlass.supported) {
            m.setAttribute('data-liquid', 'panel');
            LiquidGlass.attach(m, 'panel');
        }
        m.addEventListener('click', (e) => {
            const item = e.target.closest('.fmenu-item');
            if (item) choose(st, item);
        });
        m.addEventListener('pointermove', (e) => {
            const item = e.target.closest('.fmenu-item:not(.is-active)');
            if (item) setActive(st, st.win ? +item.dataset.at : items(st).indexOf(item), false);
        });
        m.addEventListener('keydown', (e) => menuKey(st, e));
        st.menus.push(m);
        return m;
    }

    function itemsFor(st, c) {
        if (c.kind === 'fold') {
            // One section per facet; a custom chip (Date) is one item that opens its own picker.
            const out = [];
            facets(st).forEach((f, fi) => {
                out.push({ head: f.label });
                if (f.kind === 'custom') {
                    const on = isSet(f);
                    out.push({ value: '', chip: fi, text: on ? f.spec.value() : `${f.label}…`, selected: on, trail: '' });
                    return;
                }
                optionsOf(f.sel).forEach((o, i) => {
                    const placeholder = i === 0 && o.value === '';
                    out.push({
                        value: o.value, chip: fi,
                        text: placeholder && !/^(All|No) /.test(o.text) ? `Any ${f.label.toLowerCase()}` : o.text,
                        selected: o.value === f.sel.value,
                        trail: o.count != null ? `<span class="fmenu-count">${o.count}</span>` : '',
                    });
                });
            });
            return out;
        }
        if (c.kind === 'sort' && st.dirSel) {
            const dir = st.dirSel.value;
            return optionsOf(c.sel).map((o) => ({
                value: o.value, text: o.text,
                selected: o.value === c.sel.value,
                trail: o.value === c.sel.value ? ARROW(dir) : '',
            }));
        }
        return optionsOf(c.sel).map((o, i) => {
            const placeholder = c.kind === 'filter' && i === 0 && o.value === '';
            return {
                value: o.value,
                // The placeholder option ("Completion") reads as "Any …" in a menu.
                text: placeholder && !/^(All|No) /.test(o.text) ? `Any ${c.label.toLowerCase()}` : o.text,
                selected: o.value === c.sel.value,
                trail: o.count != null ? `<span class="fmenu-count">${o.count}</span>` : '',
                sepAfter: placeholder,
            };
        });
    }

    // The items the keyboard and pointer act on.
    const items = (st) => [...st.menu.querySelectorAll('.fmenu-item')];

    // `at`: its place among those that match (only in a list with a search field).
    function itemHtml(st, it, i, at, of) {
        return `<div class="fmenu-item" role="option" id="fmenu-opt-${st.menus.indexOf(st.menu)}-${i}" data-value="${esc(it.value)}"` +
            (it.chip != null ? ` data-chip="${it.chip}"` : '') +
            (at != null ? ` data-at="${at}" aria-setsize="${of}" aria-posinset="${at + 1}"` : '') + ` aria-selected="${it.selected}">` +
            // Only the current option carries the check SVG: the selection never
            // changes while the menu is open, and 460 inline SVGs cost ~25ms to parse.
            `<span class="fmenu-check">${it.selected ? CHECK : ''}</span><span class="fmenu-label" title="${esc(it.text)}">${esc(it.text)}</span>${it.trail}</div>`;
    }

    // ---- Every game: only the rows around those in sight are there ----
    // With 5,000 games 20,000 elements were made for the twelve that are seen. All rows are equally high, so where one is
    // follows from its number. `keep`: the placeholder ("All Games"), always the first; `rows`: what matches.
    const WINDOW = 40, STEP = 8;
    function drawWindow(st, anew) {
        const w = st.win, x = Math.floor((w.box.scrollTop - w.lead) / w.tall / STEP) * STEP - STEP;
        const first = Math.max(0, Math.min(x, w.rows.length - WINDOW));
        if (!anew && first === w.first) return;
        w.first = first;
        const k = w.keep.length, of = k + w.rows.length;
        w.room.style.height = w.rows.length * w.tall + 'px';
        w.room.style.paddingTop = first * w.tall + 'px';
        w.room.innerHTML = w.rows.slice(first, first + WINDOW).map((it, i) => itemHtml(st, it, w.all.indexOf(it), k + first + i, of)).join('');
        mark(st);
    }
    const rowAt = (st, i) => st.win.box.querySelector(`[data-at="${i}"]`);
    function mark(st) {
        const el = rowAt(st, st.active);
        if (el) { el.classList.add('is-active'); st.menu.setAttribute('aria-activedescendant', el.id); }
        else st.menu.removeAttribute('aria-activedescendant');
    }
    function reach(st, i) {
        const w = st.win, k = w.keep.length, top = i < k ? 0 : w.lead + (i - k) * w.tall, end = i < k ? w.lead : top + w.tall;
        if (top < w.box.scrollTop) w.box.scrollTop = top;
        else if (end > w.box.scrollTop + w.box.clientHeight) w.box.scrollTop = end - w.box.clientHeight;
        drawWindow(st);
    }

    // Case-insensitive substring of the option text; the placeholder always stays; the first match becomes active.
    function filterItems(st, query) {
        const w = st.win, q = query.trim().toLowerCase(), k = w.keep.length;
        w.rows = w.all.filter((it) => !w.keep.includes(it) && (!q || it.text.toLowerCase().includes(q)));
        st.active = -1;
        drawWindow(st, true);
        const sep = st.menu.querySelector('.fmenu-sep');
        if (sep) sep.hidden = !w.rows.length;
        st.menu.querySelector('.fmenu-empty').hidden = w.rows.length > 0;
        // No matches: nothing active, so Enter doesn't pick the kept "All" item and silently clear the filter.
        if (q) setActive(st, w.rows.length ? k : -1);
        else setActive(st, Math.max(0, [...w.keep, ...w.rows].findIndex((it) => it.selected)));
    }

    function open(st, c) {
        if (c.kind === 'custom') { close(st); c.spec.onOpen(c.btn); return; }
        if (st.open && st.open !== c) close(st);
        const m = ensureMenu(st, c);
        st.open = c;

        const list = itemsFor(st, c);
        // Long lists (every game) get a search field above their own scroll area.
        const searchable = c.kind === 'filter' && c.sel.hasAttribute('data-fb-search');
        const noun = c.label.toLowerCase();
        m.innerHTML =
            (searchable
                ? `<div class="fmenu-searchwrap"><input type="search" class="fmenu-search" placeholder="Find a ${esc(noun)}…" aria-label="Find a ${esc(noun)}" autocomplete="off" spellcheck="false"></div>`
                : '') +
            '<div class="fmenu-list">' +
            (searchable ? list.filter((it) => it.sepAfter) : list).map((it, i) => it.head != null
                ? `<div class="fmenu-head" role="presentation">${esc(it.head)}</div>`
                : itemHtml(st, it, i, searchable ? 0 : null, list.length) + (it.sepAfter ? '<div class="fmenu-sep" role="separator"></div>' : '')
            ).join('') +
            (searchable ? '<div class="fmenu-rows" role="presentation"></div>' : '') +
            (searchable ? `<div class="fmenu-empty" hidden>No ${esc(noun)}s match</div>` : '') +
            '</div>';
        m.setAttribute('aria-label', c.kind === 'sort' ? 'Sort by' : c.kind === 'fold' ? 'Filters' : c.label);
        const box = m.querySelector('.fmenu-list'), room = m.querySelector('.fmenu-rows');
        const keep = list.filter((it) => it.sepAfter);
        st.win = searchable ? { box, room, all: list, keep, rows: list.filter((it) => !it.sepAfter), first: -1, tall: 34, lead: 0 } : null;
        if (searchable) box.addEventListener('scroll', () => { if (st.win && st.win.box === box) drawWindow(st); }, { passive: true });
        const find = m.querySelector('.fmenu-search');
        if (find) find.addEventListener('input', () => Unfold.slide(box, () => filterItems(st, find.value), { whole: false }));

        // In the chip's place: the chip becomes the menu (pour.js). Left-aligned with it,
        // right-aligned when it would overflow the row.
        m.hidden = false;
        if (searchable) {
            st.active = -1;
            drawWindow(st, true);
            st.win.tall = room.firstElementChild?.getBoundingClientRect().height || 34;
            st.win.lead = room.offsetTop - box.firstElementChild.offsetTop;
            drawWindow(st, true);
        }
        const rr = st.root.getBoundingClientRect(), br = c.btn.getBoundingClientRect();
        const mw = m.offsetWidth;
        let left = br.left - rr.left;
        if (left + mw > rr.width) left = Math.max(0, br.right - rr.left - mw);
        m.style.left = left + 'px';
        m.style.top = (br.top - rr.top) + 'px';
        Pour.open(m, c.btn);

        c.btn.setAttribute('aria-expanded', 'true');
        c.btn.classList.add('is-open');
        // Index among the options only (the fold menu's section heads aren't items).
        const sel = list.filter((it) => it.head == null).findIndex((it) => it.selected);
        setActive(st, sel < 0 ? 0 : sel);
        (find || m).focus({ preventScroll: true });
        if (window.invalidateGlassRects) window.invalidateGlassRects();
    }

    function close(st, { instant = false, focusChip = false } = {}) {
        const c = st.open;
        if (!c) return;
        st.open = null;
        c.btn.setAttribute('aria-expanded', 'false');
        c.btn.classList.remove('is-open');
        if (focusChip) c.btn.focus({ preventScroll: true });
        const m = st.menu;
        if (!m) return;
        if (instant) { Pour.stop(m, c.btn); m.hidden = true; return; }
        Pour.close(m, c.btn, () => { if (!st.open || st.menu !== m) m.hidden = true; });
    }

    function setActive(st, i, scroll = true) {
        st.menu.querySelectorAll('.fmenu-item.is-active').forEach((el) => el.classList.remove('is-active'));
        const list = st.win ? { length: st.win.keep.length + st.win.rows.length } : items(st);
        if (!list.length || i < 0) { st.active = -1; st.menu.removeAttribute('aria-activedescendant'); return; }
        i = Math.max(0, Math.min(list.length - 1, i));
        if (st.win) {
            st.active = i;
            if (scroll) reach(st, i);
            mark(st);
            return;
        }
        list[i].classList.add('is-active');
        st.active = i;
        st.menu.setAttribute('aria-activedescendant', list[i].id);
        if (scroll) {
            // The list only: scrollIntoView would also move the page when the
            // menu runs past the viewport.
            const box = list[i].parentElement, r = list[i].getBoundingClientRect(), b = box.getBoundingClientRect();
            if (r.top < b.top) box.scrollTop -= b.top - r.top;
            else if (r.bottom > b.bottom) box.scrollTop += r.bottom - b.bottom;
        }
    }

    function choose(st, item) {
        const c = st.open;
        if (!c) return;
        const v = item.dataset.value;
        if (c.kind === 'fold') {
            const f = facets(st)[+item.dataset.chip];
            close(st, { focusChip: true });
            if (!f) return;
            if (f.kind === 'custom') { f.spec.onOpen(c.btn); return; }   // its picker, under the fold chip
            if (f.sel.value !== v) { f.sel.value = v; commit(f.sel); }
            return;
        }
        close(st, { focusChip: true });
        if (c.kind === 'sort' && st.dirSel) {
            st.dirSel.value = v === c.sel.value
                ? (st.dirSel.value === 'asc' ? 'desc' : 'asc')        // same field: reverse
                : (st.ascFields.has(v) ? 'asc' : 'desc');            // new field: its natural way
            c.sel.value = v;
            commit(c.sel);
            return;
        }
        if (c.sel.value !== v) { c.sel.value = v; commit(c.sel); }
    }

    function menuKey(st, e) {
        if (!st.open) return;
        const n = st.win ? st.win.keep.length + st.win.rows.length : items(st).length;
        // In the search field, Space / Home / End edit the text.
        const typing = e.target.classList && e.target.classList.contains('fmenu-search');
        if (e.key === 'ArrowDown') { e.preventDefault(); if (n) setActive(st, (st.active + 1) % n); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); if (n) setActive(st, (st.active - 1 + n) % n); }
        else if (e.key === 'Home' && !typing) { e.preventDefault(); setActive(st, 0); }
        else if (e.key === 'End' && !typing) { e.preventDefault(); setActive(st, n - 1); }
        else if (e.key === 'Enter' || (e.key === ' ' && !typing)) {
            e.preventDefault();
            if (st.win && st.active >= 0) reach(st, st.active);      // scrolled away from
            const it = st.win ? rowAt(st, st.active) : items(st)[st.active];
            if (it) choose(st, it);
        } else if (e.key === 'Escape') {
            // Only the menu: not the lightbox / palette / select mode behind it.
            e.preventDefault(); e.stopPropagation();
            close(st, { focusChip: true });
        } else if (e.key === 'Tab') close(st);
    }

    // ---- Build ---------------------------------------------------------------
    function makeChip(cls, i) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = cls + ' anim-drop';
        b.style.setProperty('--i', String(i));
        b.setAttribute('aria-haspopup', 'listbox');
        b.setAttribute('aria-expanded', 'false');
        return b;
    }

    function clearChip(st, c) {
        close(st);
        if (c.kind === 'custom') { c.spec.onClear(); return; }
        c.sel.value = '';
        commit(c.sel);
    }

    function build(root) {
        if (root._fbar) { sync(current = root._fbar, false); return; }
        const st = {
            root, chips: [], sources: [], open: null, menu: null, menus: [], active: 0, clearOn: null,
            search: root.querySelector('input[type="search"]'),
            dirSel: null, ascFields: new Set(), nextIndex: 1,
        };
        root._fbar = st;
        root.classList.add('fbar');

        const ends = [];
        let lastFilter = st.search;
        for (const sel of root.querySelectorAll('select[data-fb]')) {
            const role = sel.getAttribute('data-fb');
            if (role === 'dir') continue;
            const label = sel.getAttribute('data-fb-label') || '';
            if (role === 'filter') {
                const btn = makeChip('fchip fchip-facet', st.nextIndex++);
                sel.after(btn);
                lastFilter = btn;
                st.chips.push({ kind: 'filter', sel, btn, label });
            } else if (role === 'display' || role === 'sort') {
                const btn = makeChip(role === 'sort' ? 'fchip fchip-sort' : 'fchip fchip-display', 0);
                const c = { kind: role, sel, btn, label };
                if (role === 'sort') {
                    const dirName = sel.getAttribute('data-fb-dir');
                    st.dirSel = dirName ? root.querySelector(`select[name="${dirName}"]`) : null;
                    (sel.getAttribute('data-fb-asc') || '').split(',').map((s) => s.trim()).filter(Boolean)
                        .forEach((f) => st.ascFields.add(f));
                }
                st.chips.push(c);
                ends.push(btn);
            }
        }

        st.clearBtn = document.createElement('button');
        st.clearBtn.type = 'button';
        st.clearBtn.className = 'fchip fchip-clear anim-drop';
        st.clearBtn.textContent = 'Clear all';
        st.clearBtn.style.display = 'none';
        if (lastFilter) lastFilter.after(st.clearBtn); else root.prepend(st.clearBtn);

        // The fold chip stands in for the facet chips when they don't fit.
        const firstFacet = st.chips.find((c) => c.kind === 'filter');
        if (firstFacet) {
            st.foldBtn = makeChip('fchip fchip-fold', 0);
            firstFacet.btn.before(st.foldBtn);
            st.chips.push({ kind: 'fold', btn: st.foldBtn, label: 'Filters' });
        }

        st.clearBtn.style.setProperty('--i', String(st.nextIndex++));

        // Display + sort chips close the row, pushed to the far end.
        ends.forEach((btn, k) => {
            btn.style.setProperty('--i', String(st.nextIndex++));
            if (k === 0) btn.classList.add('fchip-end');
            root.appendChild(btn);
        });
        sync(st, false);

        root.addEventListener('click', (e) => {
            const btn = e.target.closest('button');
            if (!btn || !root.contains(btn) || btn.closest('.fmenu')) return;
            if (btn === st.clearBtn) { clearAll(st); return; }
            const c = st.chips.find((x) => x.btn === btn);
            if (!c) return;
            // ✕ on a set chip clears it; anywhere else opens its menu.
            if (isSet(c) && e.target.closest('.fchip-x')) { clearChip(st, c); return; }
            st.open === c ? close(st) : open(st, c);
        });
        root.addEventListener('keydown', (e) => {
            const c = st.chips.find((x) => x.btn === e.target);
            if (!c) return;
            if (e.key === 'ArrowDown') { e.preventDefault(); open(st, c); }
            else if (isSet(c) && (e.key === 'Delete' || e.key === 'Backspace')) { e.preventDefault(); clearChip(st, c); }
        });
        // Any change to the fields — ours, or code restoring filters — re-labels.
        // Capture phase: before the select's own htmx handler dims the results;
        // measuring a chip after that forced the whole table's restyle (27ms)
        // into the click instead of the frame.
        root.addEventListener('change', () => sync(st), true);
        if (st.search) st.search.addEventListener('input', () => sync(st));

        if (st.foldBtn && typeof ResizeObserver !== 'undefined') {
            // Next frame: toggling the fold inside the callback resizes the row
            // again in the same frame ("ResizeObserver loop" error).
            let raf = 0;
            st.ro = new ResizeObserver(() => {
                if (!raf) raf = Motion.frame(() => { raf = 0; checkFit(st); });
            });
            st.ro.observe(root);
        }

        current = st;
        if (window.updateGlassPanelsNow) window.updateGlassPanelsNow();
        // The menu element and its lens are built in idle time, not on the first
        // open (attaching the liquid panel was ~15ms of that first click).
        const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 200));
        idle(() => { while (root.isConnected && st.menus.length < 2) makeMenu(st); });      // one closes as another opens
    }

    function clearAll(st) {
        close(st);
        const ev = new CustomEvent('filterbar:clearall', { bubbles: true, cancelable: true });
        if (!st.root.dispatchEvent(ev)) {   // the page did its own clear
            sync(st);
            if (st.search) st.search.focus({ preventScroll: true });
            return;
        }
        let first = null;
        for (const c of st.chips) {
            if (c.kind === 'filter' && c.sel.value) { c.sel.value = ''; first = first || c.sel; }
            else if (c.kind === 'custom' && c.spec.isSet()) c.spec.onClear();
        }
        const anyFilter = st.chips.find((c) => c.kind === 'filter');
        if (st.search && st.search.value) { st.search.value = ''; first = first || (anyFilter && anyFilter.sel); }
        if (first) commit(first);   // one request: hx-include sends the whole row
        else sync(st);
        if (st.search) st.search.focus({ preventScroll: true });
    }

    // ---- Public --------------------------------------------------------------
    function scan(scope) {
        (scope || document).querySelectorAll('.filters-inline[data-filterbar]').forEach(build);
    }

    function refresh(root) {
        if (root && root._fbar) sync(root._fbar);
    }

    function addChip(root, spec) {
        const st = root && root._fbar;
        if (!st) return null;
        const btn = makeChip('fchip fchip-facet', st.nextIndex++);
        if (spec.className) btn.classList.add(...spec.className.split(/\s+/).filter(Boolean));
        const c = { kind: 'custom', btn, label: spec.label, spec };
        st.chips.push(c);
        st.clearBtn.before(btn);
        sync(st, false);
        if (window.updateGlassPanelsNow) window.updateGlassPanelsNow();
        // Before the page entrance: it enters with the others. After it (page
        // code adding a chip later): drop in like the neighbours did, a frame on.
        if (st.root.querySelector('.fchip.animate-in, input[type="search"].animate-in')) {
            requestAnimationFrame(() => requestAnimationFrame(() => btn.classList.add('animate-in')));
        }
        return btn;
    }

    function addSource(root, src) {
        const st = root && root._fbar;
        if (!st) return;
        st.sources.push(src);
        sync(st, false);
    }

    // A page navigation (nav pill, Ctrl+K, a game link) closes the menu at once:
    // it isn't part of the tab exit and would hang there while the page slides.
    // htmx:confirm is where nav.js starts the tab exit (the request comes after
    // it); beforeRequest covers navigations that skip confirm (preload cache).
    const isPageNav = (d) => !!d && ((d.target && d.target.id === 'main') ||
        (d.elt && d.elt.getAttribute && d.elt.getAttribute('hx-target') === '#main'));
    ['htmx:confirm', 'htmx:beforeRequest'].forEach((type) => document.addEventListener(type, (e) => {
        if (isPageNav(e.detail) && current && current.open) close(current, { instant: true });
    }, true));

    // Outside click / focus leaving closes the menu.
    document.addEventListener('pointerdown', (e) => {
        const st = current;
        if (!st || !st.open) return;
        if (st.menu.contains(e.target) || st.open.btn.contains(e.target)) return;
        close(st);
    }, true);

    // Build before the page entrance runs, so the chips enter with the row:
    // DOMContentLoaded here is registered ahead of animations.js / init.js, and
    // after a page swap nav.js calls enter() before it shows the page.
    document.addEventListener('DOMContentLoaded', () => scan(document));
    function enter(main) { current = null; scan(main); }

    return { scan, enter, refresh, addChip, addSource };
})();
