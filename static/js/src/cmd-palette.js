// === cmd-palette.js ===
// Command palette (Ctrl+K) with MiniSearch game index,
// keyboard shortcuts overlay, global hotkeys.
// globals: openCmdPalette, closeCmdPalette, renderCmdResults,
//          openShortcuts, closeShortcuts, initCmdPalette, initHotkeys

const _cmdIcon = (inner) => `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
const CMD_NAV = [
    { name: 'Profile',      sub: 'Your gaming stats',          href: '/',             icon: _cmdIcon('<circle cx="12" cy="8" r="4"/><path d="M4.5 20.5a7.5 7.5 0 0 1 15 0"/>') },
    { name: 'Library',      sub: 'All your games',             href: '/library',      icon: _cmdIcon('<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/>') },
    { name: 'Achievements', sub: 'Recent & rare achievements', href: '/achievements', icon: _cmdIcon('<path d="M8 21h8M12 16.5V21M7 4h10v6.5a5 5 0 0 1-10 0z"/><path d="M7 6H4v1.5A3.5 3.5 0 0 0 7.2 11M17 6h3v1.5a3.5 3.5 0 0 1-3.2 3.5"/>') },
    { name: 'Timeline',     sub: 'Your gaming journey',        href: '/timeline',     icon: _cmdIcon('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>') },
    { name: 'Captures',     sub: 'Screenshots & clips',        href: '/captures',     icon: _cmdIcon('<rect x="3.5" y="5" width="17" height="14" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="M20.5 15.5 16 11.5 8 19"/>') },
    { name: 'Friends',      sub: 'Online now & friends list',  href: '/friends',      icon: _cmdIcon('<circle cx="9" cy="8.5" r="3.5"/><path d="M2.8 19.5a6.3 6.3 0 0 1 12.4 0M15.5 5.4a3.5 3.5 0 0 1 0 6.2M17.6 14.3a6.3 6.3 0 0 1 3.7 5.2"/>') },
];

// Settings: an entry that does something instead of going somewhere.
function calmGlass(on) {
    const root = document.documentElement;
    if (on === undefined) return root.classList.contains('calm-glass');
    root.classList.toggle('calm-glass', on);
    try { localStorage.setItem('calm-glass', on ? '1' : '0'); } catch (e) {}
    if (window.setGlassCalm) window.setGlassCalm(on);
    return on;
}
const CMD_SETTINGS = [
    { name: 'Calmer glass', icon: _cmdIcon('<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor"/>'), words: 'calm calmer glass contrast readable text accessibility eyes setting',
        sub: () => (calmGlass() ? 'On · easier to read over bright colours' : 'Off · turn on for easier reading'), run: () => calmGlass(!calmGlass()) },
];
function _cmdSettingsHtml(list, items) {
    if (!list.length) return '';
    return '<div class="cmd-section-label">Settings</div>' + list.map((item) => {
        const idx = items.push({ run: item.run }) - 1;
        return `<a href="#" role="button" class="cmd-item${idx === _cmdActive ? ' active' : ''}" data-cmd-idx="${idx}">
            <div class="cmd-item-icon">${item.icon}</div>
            <div class="cmd-item-text">
                <div class="cmd-item-name">${item.name}</div>
                <div class="cmd-item-sub">${item.sub()}</div>
            </div>
        </a>`;
    }).join('');
}

let _cmdOpen = false;
let _cmdActive = -1;
let _cmdItems = [];
let _cmdSearchTimer = null;
let _miniSearch = null;
let _miniSearchLoading = false;
let _miniSearchGen = 0;         // goes up when the games change: an index being built then is old

const _MS_OPTS = {
    fields: ['name'],
    storeFields: ['name', 'title_id', 'display_image', 'progress_percentage', 'status'],
    searchOptions: { fuzzy: 0.2, prefix: true },
};

async function _buildIndexInWorker() {
    return new Promise((resolve, reject) => {
        const worker = new Worker('/static/js/minisearch.worker.js');
        worker.onmessage = (e) => {
            worker.terminate();
            if (e.data.type === 'ready') resolve(e.data.json);
            else reject(new Error(e.data.message || 'worker error'));
        };
        worker.onerror = (err) => { worker.terminate(); reject(err); };
        worker.postMessage({ type: 'build', url: '/api/games/index' });
    });
}

async function _buildIndexOnMain() {
    const res = await fetch('/api/games/index', { cache: 'no-cache' });
    const games = await res.json();
    const index = new MiniSearch(_MS_OPTS);
    index.addAll(games.map((g, i) => ({ id: i, ...g })));
    return index;
}

async function _ensureGameIndex() {
    if (_miniSearch || _miniSearchLoading) return;
    if (typeof MiniSearch === 'undefined') return;
    _miniSearchLoading = true;
    const gen = _miniSearchGen;
    let index = null;
    try {
        if (typeof Worker !== 'undefined') {
            const json = await _buildIndexInWorker();
            index = MiniSearch.loadJSON(json, _MS_OPTS);
        } else {
            index = await _buildIndexOnMain();
        }
    } catch (_) {
        // Worker path failed — try main-thread fallback once, then give up silently.
        try { index = await _buildIndexOnMain(); } catch (__) { /* server-side search remains */ }
    } finally {
        _miniSearchLoading = false;
    }
    if (gen !== _miniSearchGen) { if (_cmdOpen) _ensureGameIndex(); return; }
    _miniSearch = index;
    if (index && _cmdOpen) _cmdShowGames();
}

function _invalidateGameIndex() {
    _miniSearch = null;
    _miniSearchGen++;
    if (_cmdOpen) _ensureGameIndex();
}

// The index arrived after the query was typed: the games join the results. They go in
// above "Search library", so the chosen row is found again by what it does.
function _cmdShowGames() {
    const query = document.getElementById('cmd-input').value;
    if (!query.trim()) return;
    // The index can arrive within the input's 120ms delay. This draws that same
    // query now, so don't search and replace all its rows again a frame later.
    clearTimeout(_cmdSearchTimer);
    const was = _cmdItems[_cmdActive];
    _cmdActive = -1;
    renderCmdResults(query);
    if (!was) return;
    _cmdActive = _cmdItems.findIndex((i) => i.href === was.href && i.run === was.run);
    document.querySelector(`#cmd-results [data-cmd-idx="${_cmdActive}"]`)?.classList.add('active');
}

// helpers.thumb(url, 48): the same address as the Library's thumbs, so the same cached file.
function _cmdThumb(url) {
    if (!/store-images\.s-microsoft\.com|images-eds-ssl\.xboxlive\.com|\.media\.xboxlive\.com/.test(url)) return url;
    const u = encodeURIComponent(url).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    return `/img?u=${u}&w=96`;
}

function _escHtml(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const _STATUS_LABELS = { playing: 'Playing', backlog: 'Backlog', finished: 'Finished', dropped: 'Dropped' };

// ── The search button becomes the palette ─────────────────────────────────────
// The way a filter chip becomes its menu (pour.js), only that the sheet rests in the middle of the page.
// The button lies under the page's blur, so a copy of it, above, makes the way: `_cmdCopy`.
let _cmdCopy = null;

function _cmdButton() {
    const btn = document.querySelector('.nav-search-btn');
    return btn && btn.getClientRects().length ? btn : null;
}

function _cmdCanPour() {
    return window.LiquidGlass && LiquidGlass.supported && !LiquidMotion.reduced() && !!_cmdButton();
}

const _clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

// The scrim blurs the page *around* the sheet only: a full-screen rect minus the
// sheet's rounded rect, as an even-odd clip-path, so the sheet's glass refracts
// the sharp page (the nav's scroll-edge blur is cut away under its capsules the
// same way). Inset 1px: the sheet's rim covers the seam. While the glass is `moving` the hole is made
// in the blur itself, out of rectangles (LiquidGlass.holed), and exact again as soon as it rests.
function _cmdHole(backdrop, x, y, w, h, r, moving) {
    if (!backdrop) return;
    x += 1; y += 1; w -= 2; h -= 2;
    r = Math.max(0, Math.min(r - 1, w / 2, h / 2));
    if (moving && w > 0 && h > 0) {
        if (!backdrop._holed) {
            const cs = getComputedStyle(backdrop), last = (v) => +v.match(/[\d.]+/g).pop();      // blur(14px), rgba(0, 0, 0, 0.06)
            backdrop._holed = LiquidGlass.holed(CMD_PIECES, last(cs.backdropFilter), last(cs.backgroundColor));
            Object.assign(backdrop.style, { clipPath: '', background: 'none', backdropFilter: backdrop._holed.ref });
        }
        backdrop._holed.cut(_cmdPieces(x, y, w, h, r));
        return;
    }
    if (backdrop._holed) {
        backdrop._holed.destroy();
        backdrop._holed = null;
        backdrop.style.background = backdrop.style.backdropFilter = '';
    }
    const W = innerWidth + 2, H = innerHeight + 2, f = (v) => v.toFixed(1);
    const a = (ex, ey) => `A${f(r)} ${f(r)} 0 0 1 ${f(ex)} ${f(ey)}`;
    backdrop.style.clipPath = !(w > 0 && h > 0) ? '' :
        `path(evenodd, 'M-1 -1H${W}V${H}H-1Z` +
        `M${f(x + r)} ${f(y)}H${f(x + w - r)}${a(x + w, y + r)}V${f(y + h - r)}${a(x + w - r, y + h)}` +
        `H${f(x + r)}${a(x, y + h - r)}V${f(y + r)}${a(x + r, y)}Z')`;
}
// Rectangles that nearly fill a rounded one and never reach out of it: their corners lie on its arcs. A round shape has no
// straight sides for the outermost to reach, so there they keep away from the arcs' ends. On whole screen pixels, or the
// filter would round them, outwards.
const CMD_PIECES = 5;
function _cmdPieces(x, y, w, h, r) {
    const d = window.devicePixelRatio || 1, end = 0.52 * r / Math.min(w, h);
    return Array.from({ length: CMD_PIECES }, (_, i) => {
        const a = end + (Math.PI / 2 - 2 * end) * i / (CMD_PIECES - 1), dx = r * (1 - Math.cos(a)), dy = r * (1 - Math.sin(a));
        const left = Math.ceil((x + dx) * d), top = Math.ceil((y + dy) * d);
        return [left, top, Math.floor((x + w - dx) * d) - left, Math.floor((y + h - dy) * d) - top].map((v) => v / d);
    });
}
// Hole at an element's layout box, whatever its transform; `scale`: as large as its glass is now.
function _cmdHoleAt(backdrop, el, scale = 1) {
    if (!el) return _cmdHole(backdrop);
    const r = el.getBoundingClientRect(), w = el.offsetWidth * scale, h = el.offsetHeight * scale;
    _cmdHole(backdrop, r.left + r.width / 2 - w / 2, r.top + r.height / 2 - h / 2, w, h,
        parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0, scale !== 1);
}
window.addEventListener('resize', () => {
    for (const [ov, sel] of [['cmd-palette', '.cmd-panel'], ['shortcuts-overlay', '.shortcuts-panel']]) {
        const el = document.getElementById(ov);
        if (el && el.style.display !== 'none' && !el.querySelector('.is-pouring')) {
            _cmdHoleAt(el.querySelector('.cmd-backdrop'), el.querySelector(sel));
        }
    }
}, { passive: true });
// A copy of the search button where the button is.
function _cmdCopyOf(btn, parent) {
    const copy = btn.cloneNode(true), r = btn.getBoundingClientRect();
    copy.removeAttribute('data-liquid');
    copy.removeAttribute('data-liquid-on');
    copy.setAttribute('aria-hidden', 'true');
    copy.tabIndex = -1;
    copy.style.visibility = '';        // the button itself is hidden while the sheet is open
    const place = document.createElement('div');        // Pour puts its own `position` on the copy
    place.className = 'cmd-from';
    place.style.cssText = `left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px`;
    place.append(copy);
    parent.append(place);
    return { copy, away() { place.remove(); } };
}
// The blur of the page comes with the sheet, and is cut away where its glass is. On battery it comes once the sheet has
// landed (`seen`): a hole across the whole window drawn anew beside the sheet's glass is more than the graphics chip
// gets done in a frame there.
const BLUR_IN = 0.24;       // s
const BLUR_LATE = () => window.__onBattery;      // () => false: with the sheet on battery too
function _cmdFollow(backdrop, panel, nav) {
    const st = backdrop._blur || (backdrop._blur = { seen: 1, raf: 0 });
    const show = (out) => {
        const opacity = out * st.seen * (2 - st.seen);
        backdrop.style.opacity = opacity.toFixed(3);
        backdrop.style.visibility = opacity ? '' : 'hidden';        // Chrome works a blur out at opacity 0 as at any other
        // Under the whole blur nobody sees the top bar's lenses, and the chip drew them in every frame.
        if (nav) nav.classList.toggle('is-covered', +backdrop.style.opacity === 1);
    };
    return (at) => {
        cancelAnimationFrame(st.raf);
        if (at) {
            if (st.seen) _cmdHole(backdrop, at.x, at.y, at.w, at.h, at.rad, true);
            show(_clamp01(at.out * 1.6));
        } else {        // landed
            _cmdHoleAt(backdrop, panel);
            if (st.seen === 1) return;
            let last = 0;
            const on = (t) => {
                if (last) st.seen = _clamp01(st.seen + (t - last) / 1000 / BLUR_IN);
                last = t;
                show(1);
                if (st.seen < 1) st.raf = requestAnimationFrame(on);
            };
            st.raf = requestAnimationFrame(on);
        }
    };
}

function _cmdPour(el, opening) {
    const btn = _cmdButton(), panel = el.querySelector('.cmd-panel'), backdrop = el.querySelector('.cmd-backdrop');
    if (opening && !panel.classList.contains('is-pouring')) backdrop._blur = { seen: BLUR_LATE() ? 0 : 1, raf: 0 };
    const follow = _cmdFollow(backdrop, panel, document.getElementById('xbox-nav'));
    if (!panel.classList.contains('is-pouring')) {
        if (_cmdCopy) {
            // Closing a sheet that landed: it already played the whole opening for real.
            // A reversal while it is still pouring could have missed the last part.
            if (!opening) Rehearse.drawn('palette');
            _cmdCopy.away();
        }
        if (window.Press) Press.cancel(btn);        // the copy is of the button at rest
        _cmdCopy = _cmdCopyOf(btn, el);
    }
    btn.style.visibility = 'hidden';
    el.style.pointerEvents = opening ? '' : 'none';     // closing: clicks fall through
    if (opening) { Pour.open(panel, _cmdCopy.copy, follow); return; }
    Pour.close(panel, _cmdCopy.copy, () => {
        _cmdCopy.away();
        _cmdCopy = null;
        btn.style.visibility = '';
        el.style.display = 'none';
        el.style.pointerEvents = '';
        backdrop.style.opacity = backdrop.style.visibility = '';
        _cmdHole(backdrop);
        if (window.invalidateGlassRects) window.invalidateGlassRects();
    }, (at) => {
        follow(at);
        if (at.own > 0) btn.style.visibility = '';      // its own glass comes as the other goes
    });
}

// Drawn once beforehand, on a copy nobody can see (rehearse.js): the first one after Chrome starts lost ~300ms.
function _cmdRehearse() {
    const real = document.getElementById('cmd-palette');
    if (!real || !_cmdCanPour() || !document.documentElement.classList.contains('liquid-glass')) return;
    if (_cmdOpen) return;       // it would put the first list in place of what is being searched for
    renderCmdResults('');
    const stage = real.cloneNode(true);
    stage.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
    for (const name of ['id', 'role', 'aria-modal']) stage.removeAttribute(name);
    Rehearse.adopt(stage);      // unseen, inert, on the rehearsal's clock
    stage.style.cssText = 'display:flex;pointer-events:none;opacity:' + REHEARSE_OPACITY;
    document.body.appendChild(stage);
    const panel = stage.querySelector('.cmd-panel'), from = _cmdCopyOf(_cmdButton(), stage);
    panel.removeAttribute('data-liquid-on');
    const glass = LiquidGlass.attach(panel, 'sheet');
    const backdrop = stage.querySelector('.cmd-backdrop');
    Pour.open(panel, from.copy, _cmdFollow(backdrop, panel));
    return () => {
        Pour.stop(panel);
        _cmdHole(backdrop);
        if (glass) glass.destroy();
        stage.remove();
    };
}
const REHEARSE_OPACITY = '0.004';   // drawn, but below one 8-bit level; 0 is skipped

function openCmdPalette() {
    const el = document.getElementById('cmd-palette');
    const input = document.getElementById('cmd-input');
    if (!el || !input) return;
    _cmdOpen = true;
    _cmdActive = -1;
    el.style.display = 'flex';
    el.style.pointerEvents = '';
    const bd = el && el.querySelector('.cmd-backdrop');
    if (bd) bd.getAnimations().forEach((a) => { if (a.effect && !a.animationName) a.cancel(); });
    // Before the way is measured: it ends at the panel's final size.
    input.value = '';
    renderCmdResults('');
    if (_cmdCanPour()) _cmdPour(el, true);
    else if (el.classList.contains('cmd-palette') && document.documentElement.classList.contains('liquid-glass')) {
        _cmdHoleAt(el.querySelector('.cmd-backdrop'), el.querySelector('.cmd-panel'));
    }
    if (window.invalidateGlassRects) window.invalidateGlassRects();
    requestAnimationFrame(() => input.focus());
    syncScrollLock();
    if (window.holdAurora) window.holdAurora(true);
    _ensureGameIndex();
}

function closeCmdPalette() {
    const el = document.getElementById('cmd-palette');
    if (!el) return;
    const wasOpen = _cmdOpen;
    _cmdOpen = false;
    syncScrollLock();
    if (window.holdAurora) window.holdAurora(false);
    if (wasOpen && el.style.display !== 'none' && _cmdCanPour()) { _cmdPour(el, false); return; }
    el.style.display = 'none';
    document.getElementById('xbox-nav').classList.remove('is-covered');
    if (window.invalidateGlassRects) window.invalidateGlassRects();
}

function renderCmdResults(query) {
    const container = document.getElementById('cmd-results');
    if (!container) return;

    const q = query.trim().toLowerCase();
    let html = '';
    const items = [];

    if (!q) {
        html += '<div class="cmd-section-label">Navigation</div>';
        CMD_NAV.forEach((item, i) => {
            const active = i === _cmdActive ? ' active' : '';
            html += `<a href="${item.href}" class="cmd-item${active}" data-cmd-idx="${i}">
                <div class="cmd-item-icon">${item.icon}</div>
                <div class="cmd-item-text">
                    <div class="cmd-item-name">${item.name}</div>
                    <div class="cmd-item-sub">${item.sub}</div>
                </div>
                <span class="cmd-item-arrow">→</span>
            </a>`;
            items.push({ href: item.href });
        });
        html += _cmdSettingsHtml(CMD_SETTINGS, items);
    } else {
        // Nav matches
        const navMatches = CMD_NAV.filter(n => n.name.toLowerCase().includes(q));
        if (navMatches.length) {
            html += '<div class="cmd-section-label">Navigation</div>';
            navMatches.forEach(item => {
                const idx = items.length;
                const active = idx === _cmdActive ? ' active' : '';
                html += `<a href="${item.href}" class="cmd-item${active}" data-cmd-idx="${idx}">
                    <div class="cmd-item-icon">${item.icon}</div>
                    <div class="cmd-item-text">
                        <div class="cmd-item-name">${item.name}</div>
                        <div class="cmd-item-sub">${item.sub}</div>
                    </div>
                    <span class="cmd-item-arrow">→</span>
                </a>`;
                items.push({ href: item.href });
            });
        }

        if (q.length > 1) html += _cmdSettingsHtml(CMD_SETTINGS.filter((s) => s.words.split(' ').some((w) => w.startsWith(q)) || s.name.toLowerCase().startsWith(q)), items);

        // MiniSearch game results
        if (_miniSearch) {
            const results = _miniSearch.search(query.trim()).slice(0, 8);
            if (results.length) {
                html += '<div class="cmd-section-label">Games</div>';
                results.forEach(r => {
                    const idx = items.length;
                    const active = idx === _cmdActive ? ' active' : '';
                    const img = r.display_image
                        ? `<img src="${_escHtml(_cmdThumb(r.display_image))}" alt="" width="32" height="32" style="border-radius:4px;object-fit:cover" loading="lazy">`
                        : '<div style="width:32px;height:32px;border-radius:4px;background:var(--surface-card)"></div>';
                    const pct = r.progress_percentage || 0;
                    const status = _STATUS_LABELS[r.status] || '';
                    const sub = [pct + '%', status].filter(Boolean).join(' · ');
                    html += `<a href="/game/${_escHtml(r.title_id)}" class="cmd-item${active}" data-cmd-idx="${idx}">
                        <div class="cmd-item-icon cmd-item-thumb">${img}</div>
                        <div class="cmd-item-text">
                            <div class="cmd-item-name">${_escHtml(r.name)}</div>
                            <div class="cmd-item-sub">${_escHtml(sub)}</div>
                        </div>
                        <span class="cmd-item-arrow">→</span>
                    </a>`;
                    items.push({ href: `/game/${r.title_id}` });
                });
            }
        }

        // Fallback: search library server-side
        const searchHref = `/library?q=${encodeURIComponent(query.trim())}`;
        const idx = items.length;
        const active = idx === _cmdActive ? ' active' : '';
        html += '<div class="cmd-section-label">Search library</div>';
        html += `<a href="${searchHref}" class="cmd-item${active}" data-cmd-idx="${idx}">
            <div class="cmd-item-icon">
                ${_cmdIcon('<circle cx="11" cy="11" r="7"/><path d="m20.5 20.5-4.6-4.6"/>')}
            </div>
            <div class="cmd-item-text">
                <div class="cmd-item-name">Search for "<strong>${_escHtml(query.trim())}</strong>"</div>
                <div class="cmd-item-sub">Full library search with filters</div>
            </div>
            <span class="cmd-item-arrow">→</span>
        </a>`;
        items.push({ href: searchHref });
    }

    _cmdItems = items;
    const fill = () => { container.innerHTML = html || '<div class="cmd-empty">No results</div>'; };
    const el = document.getElementById('cmd-palette'), bd = el && el.querySelector('.cmd-backdrop');
    // Open and at rest, it goes to its new height, and the hole in the blur around it goes along.
    if (!bd || !bd.style.clipPath || el.querySelector('.is-pouring')) { fill(); return; }
    Unfold.slide(container, fill, { whole: false, each: () => {
        if (_cmdOpen && !el.querySelector('.is-pouring')) _cmdHoleAt(bd, el.querySelector('.cmd-panel'));
    } });
}

function _cmdNavigate() {
    if (_cmdActive >= 0 && _cmdItems[_cmdActive]) {
        const item = _cmdItems[_cmdActive];
        closeCmdPalette();
        if (item.run) item.run();
        else startSpaNav(item.href);
    }
}

let _cmdPaletteInit = false;
function initCmdPalette() {
    if (_cmdPaletteInit) return;
    const input = document.getElementById('cmd-input');
    if (!input) return;
    _cmdPaletteInit = true;

    input.addEventListener('input', () => {
        clearTimeout(_cmdSearchTimer);
        _cmdActive = -1;
        _cmdSearchTimer = setTimeout(() => renderCmdResults(input.value), 120);
    });

    input.addEventListener('keydown', (e) => {
        const count = _cmdItems.length;
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            const container = document.getElementById('cmd-results');
            const prev = container?.querySelector('.cmd-item.active');
            _cmdActive = (_cmdActive + 1) % count;
            if (prev) prev.classList.remove('active');
            const next = container?.querySelector('[data-cmd-idx="' + _cmdActive + '"]');
            if (next) { next.classList.add('active'); next.scrollIntoView({ block: 'nearest' }); }
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            const container = document.getElementById('cmd-results');
            const prev = container?.querySelector('.cmd-item.active');
            _cmdActive = (_cmdActive - 1 + count) % count;
            if (prev) prev.classList.remove('active');
            const next = container?.querySelector('[data-cmd-idx="' + _cmdActive + '"]');
            if (next) { next.classList.add('active'); next.scrollIntoView({ block: 'nearest' }); }
        } else if (e.key === 'Enter') {
            e.preventDefault();
            if (_cmdActive >= 0) {
                _cmdNavigate();
            } else if (input.value.trim()) {
                closeCmdPalette();
                startSpaNav(`/library?q=${encodeURIComponent(input.value.trim())}`);
            }
        }
    });


    // Click on results
    document.getElementById('cmd-results')?.addEventListener('click', (e) => {
        const item = e.target.closest('.cmd-item');
        if (!item) return;
        const idx = +item.dataset.cmdIdx, run = _cmdItems[idx]?.run;
        if (run) e.preventDefault();
        else if (_modifiedClick(e)) return;   // a new tab: the palette stays
        else e.preventDefault();              // or nav.js loads the whole page anew
        _cmdActive = idx;
        _cmdNavigate();
    });
}

// --- Keyboard Shortcuts Overlay ---
let _shortcutsOpen = false;

// The sheet forms out of nothing and dissolves (materialize.js), and the blur of the page round it
// comes and goes with it.
function _shortcutsForm(el, act, done) {
    const panel = el.querySelector('.shortcuts-panel'), scrim = el.querySelector('.cmd-backdrop');
    if (!document.documentElement.classList.contains('liquid-glass')) { if (done) done(); return; }
    Materialize[act](panel, 'is-open', done);
    Materialize.along(panel, (glass, scale) => {
        scrim.style.opacity = glass.toFixed(3);
        _cmdHoleAt(scrim, panel, scale);
    });
}

function openShortcuts() {
    const el = document.getElementById('shortcuts-overlay');
    if (!el) return;
    _shortcutsOpen = true;
    el.style.display = 'flex';
    el.style.pointerEvents = '';
    _shortcutsForm(el, 'show');
    if (window.holdAurora) window.holdAurora(true);
    if (window.invalidateGlassRects) window.invalidateGlassRects();
    syncScrollLock();
}

function closeShortcuts() {
    const el = document.getElementById('shortcuts-overlay');
    if (!el) return;
    _shortcutsOpen = false;
    el.style.pointerEvents = 'none';    // the page is there again at once
    _shortcutsForm(el, 'hide', () => { el.style.display = 'none'; });
    if (window.holdAurora) window.holdAurora(false);
    if (window.invalidateGlassRects) window.invalidateGlassRects();
    syncScrollLock();
}

// --- Global keyboard shortcuts (hotkeys-js) ---
function initHotkeys() {
    if (typeof hotkeys === 'undefined') return;

    // Allow hotkeys to fire even when focus is in input/textarea/select
    // (we handle scoping per-binding below)
    hotkeys.filter = function () { return true; };

    // Ctrl+K / Cmd+K — Command palette (always, even in inputs)
    hotkeys('ctrl+k, command+k', (e) => {
        e.preventDefault();
        if (document.fullscreenElement) return;   // only the viewer is drawn then
        if (_cmdOpen) closeCmdPalette(); else openCmdPalette();
    });

    // Ctrl+Shift+S — Sync library (always)
    hotkeys('ctrl+shift+s, command+shift+s', (e) => {
        e.preventDefault();
        if (typeof syncAll === 'function') syncAll();
    });

    // Escape — close overlays (always)
    hotkeys('escape', (e) => {
        if (_cmdOpen) { e.preventDefault(); closeCmdPalette(); return; }
        if (_shortcutsOpen) { e.preventDefault(); closeShortcuts(); return; }
    });

    // / — Focus library search (not in inputs)
    hotkeys('/', (e) => {
        if (_isInInput()) return;
        const search = document.querySelector('.library-filter-input[name="q"]');
        if (search) { e.preventDefault(); search.focus(); }
    });

    // ? — Show keyboard shortcuts (not in inputs)
    hotkeys('shift+/', (e) => {
        if (_isInInput() || document.fullscreenElement) return;
        e.preventDefault();
        if (_shortcutsOpen) closeShortcuts(); else openShortcuts();
    });

    // Focus trap for command palette Tab key
    hotkeys('tab, shift+tab', (e) => {
        if (!_cmdOpen) return;
        const panel = document.querySelector('.cmd-panel');
        if (!panel) return;
        const focusable = panel.querySelectorAll('input, a[href], button, [tabindex]:not([tabindex="-1"])');
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) {
            e.preventDefault(); last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault(); first.focus();
        }
    });
}

function _isInInput() {
    const tag = document.activeElement?.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable;
}
