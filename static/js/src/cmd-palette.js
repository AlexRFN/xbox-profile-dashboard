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

// ── Liquid morph: the search capsule *becomes* the palette ───────────────────
// One object, not three. The capsule is hidden the same frame a ghost lens
// takes its exact place and material (LiquidGlass.morph v2 blends capsule →
// sheet material by size), so nothing crossfades. As the glass grows:
//   - the palette's content is already laid out at its final place and is
//     revealed by the glass itself (clip-path = the ghost's live shape), so text
//     is only ever seen *inside* the moving glass;
//   - the capsule's own parts travel to their counterparts in the sheet — the
//     magnifier to the search field's magnifier, the Ctrl K hint to the ESC hint —
//     so the eye can follow the button into the panel and back out again.
// Closing is the same flight reversed; either direction can be interrupted
// and reversed mid-air, carrying the glass's position and velocity.
let _cmdMorph = null;
let _cmdMorphGen = 0;
let _cmdTravel = null;          // live traveller elements of the current flight

function _cmdMorphSource() {
    const btn = document.querySelector('.nav-search-btn');
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return r.width > 0 && r.bottom > 0 ? { btn, rect: r } : null;
}

function _cmdCanMorph() {
    return window.LiquidGlass && LiquidGlass.supported && !LiquidMotion.reduced();
}

function _cmdRadius(el, rect) {
    return Math.min(parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0, rect.height / 2, rect.width / 2);
}

const _clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

// The scrim blurs the page *around* the sheet only: a full-screen rect minus the
// sheet's rounded rect, as an even-odd clip-path, so the sheet's glass refracts
// the sharp page (the nav's scroll-edge blur is cut away under its capsules the
// same way). A clip-path update is a cheap style write, so the hole can follow
// the morph's glass every frame. Inset 1px: the sheet's rim covers the seam.
function _cmdHole(backdrop, x, y, w, h, r) {
    if (!backdrop) return;
    if (w == null) { backdrop.style.clipPath = ''; return; }
    x += 1; y += 1; w -= 2; h -= 2;
    r = Math.max(0, Math.min(r - 1, w / 2, h / 2));
    const W = innerWidth + 2, H = innerHeight + 2, f = (v) => v.toFixed(1);
    const a = (ex, ey) => `A${f(r)} ${f(r)} 0 0 1 ${f(ex)} ${f(ey)}`;
    backdrop.style.clipPath = w <= 0 || h <= 0 ? '' :
        `path(evenodd, 'M-1 -1H${W}V${H}H-1Z` +
        `M${f(x + r)} ${f(y)}H${f(x + w - r)}${a(x + w, y + r)}V${f(y + h - r)}${a(x + w - r, y + h)}` +
        `H${f(x + r)}${a(x, y + h - r)}V${f(y + r)}${a(x + r, y)}Z')`;
}
// Hole at an element's layout box (not a transformed mid-entrance box).
function _cmdHoleAt(backdrop, el) {
    if (!el) return _cmdHole(backdrop);
    // Mid-entrance (the shortcuts sheet drops in from 6px up) the box is not where
    // it will rest: measured then, the hole left a sharp strip above the sheet.
    // It opens in this same frame, so restarting the entrance is invisible.
    const entering = el.getAnimations().some((a) => a.animationName && a.playState === 'running');
    if (entering) el.style.animation = 'none';
    const r = el.getBoundingClientRect();
    if (entering) el.style.animation = '';
    const w = el.offsetWidth, h = el.offsetHeight;
    _cmdHole(backdrop, r.left + r.width / 2 - w / 2, r.top + r.height / 2 - h / 2, w, h,
        parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0);
}
window.addEventListener('resize', () => {
    for (const [ov, sel] of [['cmd-palette', '.cmd-panel'], ['shortcuts-overlay', '.shortcuts-panel']]) {
        const el = document.getElementById(ov);
        if (el && el.style.display !== 'none' && !el.classList.contains('lg-morphing')) {
            _cmdHoleAt(el.querySelector('.cmd-backdrop'), el.querySelector(sel));
        }
    }
}, { passive: true });
const _lerp = (a, b, t) => a + (b - a) * t;

// While a morph flies, the ghost alone carries the glass: the real panel drops
// its own lens and fill (.lg-morphing + backdropFilter none) so the two never
// stack into a double frost. At the sheet end the ghost is pixel-identical to
// the panel, so the swap on landing happens in one frame.
function _cmdPanelLens(panel, on) {
    // attach() returns the existing handle, or binds now if the idle-time scan
    // hasn't reached the (initially hidden) panel yet.
    const h = window.LiquidGlass && (LiquidGlass.get(panel) || LiquidGlass.attach(panel, 'sheet'));
    if (h) h.hold(!on);
}

// Ghost fill + shadow, blended capsule → sheet (look 0 → 1). The capsule end is
// read live from the button (it may be in its hover/pressed tint). The sheet end
// must match .cmd-panel's fill and shadow in liquid.css exactly (same-frame swap).
const _CMD_SHEET_FILL = [255, 255, 255, 0.04];
// The shadow is handed from the ghost to a static sheet shadow as the glass
// grows. A 60px-blur box-shadow on the ghost is repainted at a new size every
// frame — on the iGPU that alone cost ~1 dropped frame in 15 of the open. The
// ghost keeps its live (capsule-like) shadow only while it is small, which is
// cheap; .cmd-morph-shadow is the sheet's exact shadow, rastered once at the
// rest box and mapped onto the ghost's box by a compositor transform. At the
// sheet end it is the panel's own shadow at scale 1, so landing can't pop.
let _cmdShadow = null;
function _cmdGhostSkin(ghost, look, capBg, rest) {
    const F = _CMD_SHEET_FILL;
    const r = Math.round(_lerp(capBg[0], F[0], look)), g = Math.round(_lerp(capBg[1], F[1], look));
    const b = Math.round(_lerp(capBg[2], F[2], look)), a = _lerp(capBg[3], F[3], look);
    ghost.style.backgroundColor = `rgba(${r},${g},${b},${a.toFixed(3)})`;
    const k = _cmdShadow ? _clamp01((look - 0.1) / 0.3) : 0;   // live → static
    // The hairline on the glass's sides stays with the ghost all the way: it is part of the glass.
    ghost.style.boxShadow = k >= 1 ? 'var(--lg-side)' :
        `var(--lg-side), 0 ${_lerp(12, 24, look).toFixed(1)}px ${_lerp(28, 60, look).toFixed(1)}px ${_lerp(-12, -20, look).toFixed(1)}px rgba(0,0,0,${(_lerp(0.55, 0.35, look) * (1 - k)).toFixed(3)})`;
    if (_cmdShadow) {
        const gl = parseFloat(ghost.style.left), gt = parseFloat(ghost.style.top);
        const sx = parseFloat(ghost.style.width) / rest.width, sy = parseFloat(ghost.style.height) / rest.height;
        _cmdShadow.style.transform = `translate(${(gl - rest.left).toFixed(2)}px,${(gt - rest.top).toFixed(2)}px) scale(${sx.toFixed(4)},${sy.toFixed(4)})`;
        _cmdShadow.style.opacity = k.toFixed(3);
    }
}
// Beneath the ghost (inserted before the panel's clip; morph() then puts the
// ghost between the two). Outer shadows never paint inside their own box, so
// nothing is drawn under the glass.
function _cmdShadowAt(el, before, rest, radius) {
    if (_cmdShadow) _cmdShadow.remove();
    const s = document.createElement('div');
    s.className = 'cmd-morph-shadow';
    s.setAttribute('aria-hidden', 'true');
    s.style.cssText = `left:${rest.left}px;top:${rest.top}px;width:${rest.width}px;height:${rest.height}px;` +
        `border-radius:${radius}px;opacity:0`;
    el.insertBefore(s, before);
    _cmdShadow = s;
}
function _cmdParseBg(el) {
    const m = getComputedStyle(el).backgroundColor.match(/[\d.]+/g) || [];
    return [+m[0] || 255, +m[1] || 255, +m[2] || 255, m[3] !== undefined ? +m[3] : 0.022];
}

// The capsule's parts and their counterparts in the sheet.
function _cmdPairs(btn, panel) {
    return [
        [btn.querySelector('svg'), panel.querySelector('.cmd-search-icon')],
        [btn.querySelector('.nav-search-hint'), panel.querySelector('.cmd-esc-hint')],
    ].filter(([a, b]) => a && b && a.getClientRects().length);   // phones show no key hint
}

// Travellers: a clone of each part (button side) and of its counterpart (sheet
// side), stacked at one interpolated box and crossfaded, so Ctrl K turns into ESC
// and the 15px magnifier into the 18px one while they fly. Each keeps to its side of
// the glass, the magnifier left and the key right (see _cmdTravelFrame).
function _cmdTravellers(el, pairs, openDir, btnRect, rest) {
    if (_cmdTravel) _cmdTravel.forEach((t) => t.wrap.remove());
    _cmdTravel = pairs.map(([a, b]) => {
        const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
        const wrap = document.createElement('div');
        wrap.className = 'cmd-traveller';
        wrap.setAttribute('aria-hidden', 'true');
        const ca = a.cloneNode(true), cb = b.cloneNode(true);
        for (const [c, src, r] of [[ca, a, ra], [cb, b, rb]]) {
            const cs = getComputedStyle(src);
            c.removeAttribute('id');
            c.style.cssText = `position:absolute;left:0;top:0;margin:0;width:${r.width}px;height:${r.height}px;` +
                `color:${cs.color};font:${cs.font};letter-spacing:${cs.letterSpacing};opacity:0;transform-origin:0 0`;
        }
        wrap.append(ca, cb);
        el.appendChild(wrap);
        a.style.visibility = 'hidden';
        b.style.visibility = 'hidden';
        const mid = (r) => [r.left + r.width / 2, r.top + r.height / 2];
        const [ax, ay] = mid(ra), [bx, by] = mid(rb), right = bx > rest.left + rest.width / 2;
        // How far in from its edge, and from the top, on the button and on the sheet.
        return { wrap, a, b, ca, cb, ra, rb, right,
            inA: right ? btnRect.right - ax : ax - btnRect.left, inB: right ? rest.right - bx : bx - rest.left,
            topA: ay - btnRect.top, topB: by - rest.top };
    });
    // In place before the first frame of the flight: the real ones are hidden from here on.
    const r = openDir ? btnRect : rest;
    _cmdTravelFrame({ left: r.left, top: r.top, width: r.width }, btnRect.width, rest.width);
}
// Held by the glass, not flown beside it: a straight path of their own took the magnifier across
// the sheet's text at half its size. `glass`: its live left, top and width.
function _cmdTravelFrame(glass, btnWidth, restWidth) {
    if (!_cmdTravel) return;
    const k = _clamp01((glass.width - btnWidth) / Math.max(1, restWidth - btnWidth));   // 0 button, 1 sheet
    const s = glass.width / restWidth;      // the sheet's content is drawn at this scale
    const fade = _clamp01((k - 0.15) / 0.4);
    for (const t of _cmdTravel) {
        const inset = _lerp(t.inA, t.inB * s, k);
        const x = t.right ? glass.left + glass.width - inset : glass.left + inset;
        const y = glass.top + _lerp(t.topA, t.topB * s, k);
        for (const [clone, r] of [[t.ca, t.ra], [t.cb, t.rb]]) {
            const z = _lerp(t.ra.height, t.rb.height, k) / r.height;
            clone.style.transform = `translate(${(x - r.width * z / 2).toFixed(2)}px,${(y - r.height * z / 2).toFixed(2)}px) scale(${z.toFixed(4)})`;
        }
        t.ca.style.opacity = String(1 - fade);
        t.cb.style.opacity = String(fade);
    }
}
function _cmdTravelEnd() {
    if (_cmdShadow) { _cmdShadow.remove(); _cmdShadow = null; }
    _cmdTravelLand();
}
// The flying parts become the real ones (also early, once the content is home).
function _cmdTravelLand() {
    if (!_cmdTravel) return;
    for (const t of _cmdTravel) { t.wrap.remove(); t.a.style.visibility = ''; t.b.style.visibility = ''; }
    _cmdTravel = null;
}

// The panel's content rides *inside* the glass: its rest box is mapped onto
// the ghost's live box (scaled by the glass's width — width leads, so the
// content zooms with the glass as it widens — and pinned to its top-left),
// then clipped to the glass's shape for the part the slower height hasn't
// poured into yet. So the content travels out of the button and back into it
// with the glass, never waiting at its final place.
// The clip is .cmd-clip (the panel's wrapper) pinned to the glass's live box
// with an overflow clip; the panel inside is only scaled from its top-left.
// Both are compositor-side changes for the (will-change) panel layer. A
// per-frame clip-path on the panel repainted and re-rastered all of its
// content every frame instead (measured: ~1 dropped frame in 4 on the open).
function _cmdFit(panel, rest, ghost) {
    const clip = panel.parentElement;
    const gw = parseFloat(ghost.style.width);
    // Within half a pixel of home the content takes its exact resting place while
    // the glass eases the rest of the way, and drops will-change: that keeps the
    // raster made mid-flight, so the text was only redrawn on its true pixels on
    // the landing frame — all of it jumped by one.
    const gl = parseFloat(ghost.style.left), gt = parseFloat(ghost.style.top), gh = parseFloat(ghost.style.height);
    // (Moving slowly too: the height springs a few px past home and back.)
    const slow = Math.abs(gh - (parseFloat(clip.dataset.gh) || 0)) < 0.5;
    clip.dataset.gh = gh;
    const home = slow && Math.abs(gw - rest.width) < 0.6 && Math.abs(gh - rest.height) < 0.6 &&
        Math.abs(gl - rest.left) < 0.5 && Math.abs(gt - rest.top) < 0.5;
    const s = home ? 1 : Math.max(0.02, gw / rest.width);
    const cs = clip.style;
    cs.position = 'fixed';
    cs.overflow = 'hidden';
    cs.left = home ? rest.left + 'px' : ghost.style.left;
    cs.top = home ? rest.top + 'px' : ghost.style.top;
    cs.width = home ? rest.width + 'px' : ghost.style.width;
    cs.height = home ? rest.height + 'px' : ghost.style.height;
    cs.borderRadius = ghost.style.borderRadius;
    const ps = panel.style;
    if (ps.position !== 'absolute') {
        ps.position = 'absolute';
        ps.left = '0px';
        ps.top = '0px';
        ps.width = rest.width + 'px';
        ps.transformOrigin = '0 0';
    }
    ps.scale = home ? '' : s.toFixed(4);
    ps.willChange = home ? 'auto' : '';
    return home;
}
function _cmdUnfit(panel) {
    const cs = panel.parentElement.style;
    cs.position = cs.overflow = cs.left = cs.top = cs.width = cs.height = cs.borderRadius = '';
    const ps = panel.style;
    ps.position = ps.left = ps.top = ps.width = ps.scale = ps.transformOrigin = ps.willChange = '';
}

function _cmdMorphStart(el, opening) {
    const src = _cmdMorphSource();
    const panel = el.querySelector('.cmd-panel');
    const backdrop = el.querySelector('.cmd-backdrop');
    if (!src || !panel) return false;
    // Mid-flight reversal: continue from the current glass, velocity included.
    const start = _cmdMorph ? _cmdMorph.state() : null;
    if (_cmdMorph) _cmdMorph.cancel();
    _cmdTravelEnd();
    const gen = ++_cmdMorphGen;
    if (window.Press) Press.cancel(src.btn);   // the press becomes the morph
    // Class first: it disables the legacy CSS slide-in, whose first frame
    // would otherwise be what getBoundingClientRect measures.
    el.classList.add('lg-morphing');
    _cmdUnfit(panel);   // measure the true rest box, not a mid-flight fit
    const rest = panel.getBoundingClientRect();
    const btnRect = src.btn.getBoundingClientRect();   // after Press.cancel: at rest
    const capBg = _cmdParseBg(src.btn);
    _cmdPanelLens(panel, false);
    _cmdTravellers(el, _cmdPairs(src.btn, panel), opening, btnRect, rest);
    src.btn.style.visibility = 'hidden';               // the ghost *is* the button now
    el.style.pointerEvents = opening ? '' : 'none';    // closing: clicks fall through
    const capR = _cmdRadius(src.btn, btnRect), panR = _cmdRadius(panel, rest);
    _cmdShadowAt(el, panel.parentElement, rest, panR);
    // Opening from rest: the glass starts exactly where the (possibly still
    // swollen, mid-press) capsule was on screen. Profiles and the material
    // blend key off the capsule's resting box, whose tiles are already cached.
    const pr = src.rect;
    const from0 = start || !opening ? start : {
        x: pr.left, y: pr.top, w: pr.width, h: pr.height,
        r: capR * (pr.height / btnRect.height), vx: 0, vy: 0, vw: 0, vh: 0, vr: 0,
    };
    _cmdMorph = LiquidGlass.morph({
        from: opening ? btnRect : rest,
        to: opening ? rest : btnRect,
        fromRadius: opening ? capR : panR,
        toRadius: opening ? panR : capR,
        fromPreset: opening ? 'capsule' : 'sheet',
        toPreset: opening ? 'sheet' : 'capsule',
        start: from0, parent: el, before: panel.parentElement,
        onProgress(p, ghost, look) {
            _cmdGhostSkin(ghost, look, capBg, rest);
            if (_cmdFit(panel, rest, ghost) && opening) _cmdTravelLand();
            // The content is drawn at the glass's scale: it fades in once that is large
            // enough to read beside the magnifier, and out as early on the way back.
            const wide = parseFloat(ghost.style.width) / rest.width;
            panel.style.opacity = String(_clamp01((wide - 0.5) / 0.32));
            if (backdrop) backdrop.style.opacity = String(_clamp01(look * 1.6));
            _cmdHole(backdrop, parseFloat(ghost.style.left), parseFloat(ghost.style.top),
                parseFloat(ghost.style.width), parseFloat(ghost.style.height), parseFloat(ghost.style.borderRadius) || 0);
            _cmdTravelFrame({ left: parseFloat(ghost.style.left), top: parseFloat(ghost.style.top),
                width: parseFloat(ghost.style.width) }, btnRect.width, rest.width);
        },
    });
    _cmdMorph.done.then((finished) => {
        if (gen !== _cmdMorphGen || !finished) return;   // superseded: the new flight owns cleanup
        _cmdMorph = null;
        _cmdTravelEnd();
        el.classList.remove('lg-morphing');
        _cmdUnfit(panel);
        panel.style.opacity = '';
        if (backdrop) backdrop.style.opacity = '';
        if (opening) {
            _cmdPanelLens(panel, true);       // same material as the ghost: no pop
            _cmdHoleAt(backdrop, panel);
        } else {
            _cmdHole(backdrop);
            src.btn.style.visibility = '';    // the ghost landed as the button
            el.style.display = 'none';
            el.style.pointerEvents = '';
            _cmdPanelLens(panel, true);
            if (window.invalidateGlassRects) window.invalidateGlassRects();
        }
    });
    return true;
}

function _cmdMorphOpen(el) { _cmdMorphStart(el, true); }
function _cmdMorphClose(el) { return _cmdMorphStart(el, false); }

// ---- Rehearsal ------------------------------------------------------------------
// The first open after Chrome starts lost ~300ms: the graphics driver compiles the
// panel's effects (page blur, sheet glass, the morphing ghost) when they are first
// drawn, in one 130-230ms block. So they are drawn once beforehand, on a copy of the
// palette at an opacity nobody can see, when nothing has moved for a moment. The
// real palette, focus, scrolling and the search button are never touched.
const REHEARSE_QUIET = 700;    // ms without any input before it may start
const REHEARSE_OPACITY = '0.004';   // drawn, but below one 8-bit level; 0 is skipped
let _cmdRehearsal = null, _cmdRehearsed = false;

function _cmdRehearse() {
    const real = document.getElementById('cmd-palette');
    const src = _cmdMorphSource();
    if (!real || !src || !_cmdCanMorph() || !document.documentElement.classList.contains('liquid-glass')) return;
    renderCmdResults('');
    const stage = real.cloneNode(true);
    stage.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
    stage.removeAttribute('id');
    stage.removeAttribute('role');
    stage.removeAttribute('aria-modal');
    stage.setAttribute('aria-hidden', 'true');
    stage.inert = true;
    stage.classList.add('lg-morphing');
    stage.style.cssText = 'display:flex;pointer-events:none;opacity:' + REHEARSE_OPACITY;
    document.body.appendChild(stage);
    const panel = stage.querySelector('.cmd-panel'), backdrop = stage.querySelector('.cmd-backdrop');
    const rest = panel.getBoundingClientRect(), capBg = _cmdParseBg(src.btn);
    const glass = LiquidGlass.get(panel) || LiquidGlass.attach(panel, 'sheet');
    if (glass) glass.hold(true);
    let timer = 0;
    const stop = () => {
        _cmdRehearsal = null;
        clearTimeout(timer);
        flight.cancel();
        if (glass) glass.destroy();
        stage.remove();
    };
    const flight = LiquidGlass.morph({
        from: src.rect, to: rest,
        fromRadius: _cmdRadius(src.btn, src.rect), toRadius: _cmdRadius(panel, rest),
        fromPreset: 'capsule', toPreset: 'sheet',
        parent: stage, before: panel.parentElement,
        onProgress(p, ghost, look) {
            _cmdGhostSkin(ghost, look, capBg, rest);
            _cmdFit(panel, rest, ghost);
            _cmdHole(backdrop, parseFloat(ghost.style.left), parseFloat(ghost.style.top),
                parseFloat(ghost.style.width), parseFloat(ghost.style.height), parseFloat(ghost.style.borderRadius) || 0);
        },
    });
    _cmdRehearsal = { stop };
    flight.done.then((landed) => {
        if (!landed || !_cmdRehearsal) return;
        stage.classList.remove('lg-morphing');
        _cmdUnfit(panel);
        if (glass) glass.hold(false);
        timer = setTimeout(stop, 120);   // the landed panel, for a few frames
    });
}

// Once per page load, at the first quiet moment.
function _cmdScheduleRehearsal() {
    let last = performance.now();
    const seen = () => { last = performance.now(); };
    const EV = ['pointermove', 'pointerdown', 'keydown', 'wheel', 'scroll', 'touchstart'];
    const off = () => EV.forEach((t) => window.removeEventListener(t, seen, true));
    EV.forEach((t) => window.addEventListener(t, seen, { capture: true, passive: true }));
    const look = () => {
        if (_cmdRehearsed) { off(); return; }   // opened for real meanwhile
        if (performance.now() - last < REHEARSE_QUIET || document.hidden || Rehearse.playing() || Rehearse.moving() || document.documentElement.classList.contains('lenis-scrolling')) {
            setTimeout(look, 250);
            return;
        }
        off();
        _cmdRehearsed = true;
        _cmdRehearse();
    };
    setTimeout(look, 2200);   // after the page entrance: compiling holds one frame ~100ms
}

function openCmdPalette() {
    const el = document.getElementById('cmd-palette');
    const input = document.getElementById('cmd-input');
    if (!el || !input) return;
    _cmdRehearsed = true;
    if (_cmdRehearsal) _cmdRehearsal.stop();
    _cmdOpen = true;
    _cmdActive = -1;
    el.style.display = 'flex';
    el.style.pointerEvents = '';
    const bd = el.querySelector('.cmd-backdrop');
    if (bd) bd.getAnimations().forEach((a) => { if (a.effect && !a.animationName) a.cancel(); });
    // Render results before measuring: the morph targets the panel's final rect.
    input.value = '';
    renderCmdResults('');
    if (_cmdCanMorph()) _cmdMorphOpen(el);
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
    if (wasOpen && el.style.display !== 'none' && _cmdCanMorph() && _cmdMorphClose(el)) return;
    el.style.display = 'none';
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
            const results = _miniSearch.search(query.trim(), { limit: 8 });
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
    container.innerHTML = html || '<div class="cmd-empty">No results</div>';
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

    _cmdScheduleRehearsal();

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

function openShortcuts() {
    const el = document.getElementById('shortcuts-overlay');
    if (!el) return;
    _shortcutsOpen = true;
    el.style.display = 'flex';
    if (document.documentElement.classList.contains('liquid-glass')) {
        _cmdHoleAt(el.querySelector('.cmd-backdrop'), el.querySelector('.shortcuts-panel'));
    }
    if (window.holdAurora) window.holdAurora(true);
    if (window.invalidateGlassRects) window.invalidateGlassRects();
    syncScrollLock();
}

function closeShortcuts() {
    const el = document.getElementById('shortcuts-overlay');
    if (!el) return;
    _shortcutsOpen = false;
    el.style.display = 'none';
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
