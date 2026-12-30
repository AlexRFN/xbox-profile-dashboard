// === lightbox.js ===
// Screenshot lightbox: open/close, prev/next navigation, keyboard shortcuts,
// fullscreen with auto-hide controls, download.
// globals: openLightboxFromCard, openLightboxAt, closeLightbox, closeLightboxOutside,
//          lightboxPrev, lightboxNext, updateLightboxArrows, downloadLightboxCapture,
//          lightboxFullscreen
// sets: _lightboxDirty (read by captures.js htmx swap handlers and captures view toggle)

let _lightboxItems = [];
let _lightboxIndex = 0;
let _lightboxDirty = true;
let _lightboxPreload = null;
let _lightboxAhead = null;   // the next shot in the direction of travel, loading early

// A light passes over the thumb (waiting.css) while the sharp picture takes longer than a moment.
let _shotWait = 0;
function _shotWaiting(on) {
    clearTimeout(_shotWait);
    const crop = document.querySelector('#lightbox .lightbox-crop');
    if (!crop) return;
    if (on) _shotWait = setTimeout(() => crop.classList.add('is-waiting'), 600);
    else crop.classList.remove('is-waiting');
}

function _cancelLightboxPreload() {
    if (!_lightboxPreload) return;
    _lightboxPreload.onload = _lightboxPreload.onerror = null;
    _lightboxPreload.src = '';
    _lightboxPreload = null;
}

function _buildLightboxItems() {
    const cards = _captureCards();
    _lightboxItems = cards.map(c => ({
        contentId: c.dataset.contentId,
        game: c.dataset.game,
        date: c.dataset.date,
        res: c.dataset.res,
        full: c.dataset.full,
        thumb: c.dataset.thumb,
        img: c.querySelector('img'),
        size: parseInt(c.dataset.size) || 0,
    }));
    _lightboxDirty = false;
    return cards;
}

function openLightboxFromCard(card) {
    if (_selectMode) { toggleCaptureCard(card); return; }
    // Rebuild items list only if dirty (htmx swap or first open)
    const cards = _lightboxDirty ? _buildLightboxItems()
        : _captureCards();
    const idx = cards.indexOf(card);
    if (idx >= 0) openLightboxAt(idx);
}

// The page as it lies behind the viewer: blurred once, not in every frame (blur.js). As the button goes down, some 80ms
// before the click: that has enough to do.
let _blurred = null;        // { card, y, at }: what it shows
function _blurBehind(lb, card) {
    if (_blurred && _blurred.card === card && _blurred.y === scrollY && performance.now() - _blurred.at < 600) return;
    _blurred = { card, y: scrollY, at: performance.now() };
    Blur.page(lb.querySelector('.lightbox-page'), { px: 24, saturate: 1.4, without: card });
}
document.addEventListener('pointerdown', (e) => {
    const card = !e.button && e.target.closest?.('.capture-card'), lb = document.getElementById('lightbox');
    if (!card || !lb || _selectMode || lb.matches('.active, .is-flying')) return;
    _unpackShot(card);
    _warm.pressed = true;
    _loadShot(lb);
    _blurBehind(lb, card);
}, { capture: true, passive: true });

// The sharp picture, ready before it takes off. It came as the thumb had all but arrived, and going to the graphics
// chip (8 MB) held a frame or two in the middle of that. Unpacked while the card is pointed at, it goes there as the
// button is down: drawn once, unseen, as large as it will be. So it flies sharp from the start.
let _warm = {};             // { src, img, pressed, there }
function _unpackShot(card) {
    const src = card.dataset.full && _lightboxSrc(card.dataset);
    if (!src || !src.includes('/img?') || _warm.src === src) return;       // not the original: 10 MB for a look
    _warm.at?.remove();
    const w = _warm = { src, img: new Image() };
    w.img.src = src;
    w.img.decode().then(() => { w.ok = w.img.naturalWidth > 8; _loadShot(document.getElementById('lightbox')); }, () => {});
}
function _loadShot(lb) {
    const w = _warm;
    if (!w.ok || !w.pressed || w.at || !lb || lb.classList.contains('active')) return;
    const most = Math.min(innerWidth * 0.9 / w.img.naturalWidth, innerHeight * 0.8 / w.img.naturalHeight);
    w.at = w.img;
    w.img.className = 'lightbox-warm';
    w.img.style.width = Math.round(w.img.naturalWidth * most) + 'px';
    document.body.append(w.img);
    requestAnimationFrame(() => requestAnimationFrame(() => { w.there = true; }));
    setTimeout(() => { w.at.remove(); if (_warm === w) _warm = {}; }, 1200);       // the next time, anew
}
window.addEventListener('resize', () => {
    const lb = document.querySelector('#lightbox.active');
    if (lb && !document.fullscreenElement && _lightboxItems[_lightboxIndex]) _blurBehind(lb, _lightboxItems[_lightboxIndex].img?.closest('.capture-card'));
});

function _formatFileSize(bytes) {
    if (!bytes || bytes === 0) return '';
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
    if (bytes >= 1024) return (bytes / 1024).toFixed(0) + ' KB';
    return bytes + ' B';
}

function _formatDateTime(isoStr) {
    if (!isoStr) return '';
    try {
        const dt = new Date(isoStr);
        return dt.toLocaleDateString() + ' ' + dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch (e) { return isoStr; }
}

// Captures are 3840x2160 PNGs of ~10MB. In a window they show at a fraction of that, and
// each one arriving cost the GPU a run of late frames. So a 1920px copy is shown wherever
// it has pixels enough, and the original where it hasn't (fullscreen, a very large window).
const _LIGHTBOX_COPY_W = 1920;
function _lightboxSrc(item) {
    if (!item.full || !/^https:\/\/[^/?#@]+\.media\.xboxlive\.com\//.test(item.full)) return item.full;
    const [w, h] = (item.res || '').split('x').map(Number);
    const fs = !!document.fullscreenElement, aspect = w > 0 && h > 0 ? w / h : 16 / 9;
    const shown = Math.min(innerWidth * (fs ? 1 : 0.9), innerHeight * (fs ? 1 : 0.8) * aspect) * (window.devicePixelRatio || 1);
    // Absolute, to compare with an image's own src.
    return shown <= _LIGHTBOX_COPY_W ? location.origin + '/img?u=' + encodeURIComponent(item.full) + '&w=' + _LIGHTBOX_COPY_W : item.full;
}
// Entering fullscreen: the original takes the copy's place once it is decoded.
function _lightboxSharpen() {
    const at = _lightboxIndex, item = _lightboxItems[at], img = document.getElementById('lightbox-img');
    if (!item || !item.full || _lightboxSrc(item) !== item.full || img.src === item.full) return;
    const big = new Image();
    big.src = item.full;
    big.decode().then(() => {
        if (at !== _lightboxIndex || !document.fullscreenElement) return;
        _cancelLightboxPreload();
        img.src = big.src;
        img.style.opacity = '1';
    }, () => {});
}

// Fetch and decode the one that comes next while this one is being looked at, so
// stepping on doesn't wait for it.
function _lightboxLoadAhead(step) {
    const item = _lightboxItems[_lightboxIndex + step];
    const src = item && _lightboxSrc(item);
    if (!src || (_lightboxAhead && _lightboxAhead.src === src)) return;
    const img = new Image();
    img.src = src;          // fetched only: decoding it as well held up a frame of the one just opened
    _lightboxAhead = img;
}

// --- Ready before it is opened ---
// The copy is made from the original, and Xbox takes over 2 s to send that: a capture never opened before
// stayed soft for 3 s. So the one that is pointed at is fetched, and at rest those in sight, one at a time.
const _ready = { busy: 0, timer: 0 };
function _readyShot(card) {
    const src = card.dataset.full && _lightboxSrc(card.dataset);
    if (card.dataset.ready || !src || !src.includes('/img?')) return false;      // the original itself is not kept
    card.dataset.ready = '1';
    _ready.busy++;
    fetch(src, { priority: 'low' }).then((r) => r.blob()).catch(() => {}).then(() => { _ready.busy--; _askReady(300); });
    return true;
}
function _askReady(ms) {
    clearTimeout(_ready.timer);
    _ready.timer = setTimeout(() => {
        if (_ready.busy || navigator.connection?.saveData) return;
        if (document.hidden || document.querySelector('.lightbox.active')) { _askReady(2000); return; }     // later
        _readyViewer();
        // Not on the profile: everybody starts there, and hardly to open a capture. There it is the pointer that asks.
        for (const card of document.querySelectorAll('#main .capture-card:not([data-ready], .profile-captures *)')) {
            const r = card.getBoundingClientRect();
            if (r.width && r.top > 0 && r.bottom < innerHeight && _readyShot(card)) return;
        }
    }, ms);
}
document.addEventListener('pointerover', (e) => {
    const card = e.target.closest?.('.capture-card');
    if (!card || e.target.closest('.capture-card') === e.relatedTarget?.closest?.('.capture-card')) return;
    setTimeout(() => {
        if (!card.matches(':hover')) return;
        if (!card.dataset.ready) { if (_ready.busy < 2) _readyShot(card); } else if (!document.querySelector('.lightbox.active')) _unpackShot(card);
    }, 90);
}, { passive: true });
window.addEventListener('scroll', () => _askReady(1200), { passive: true });
onSwapBatch(() => _askReady(1500));
document.addEventListener('DOMContentLoaded', () => _askReady(2500));
// The first click set up the format of a date and laid out the viewer, 10ms of it, as the picture was to take off.
function _readyViewer() {
    const lb = document.getElementById('lightbox');
    if (!lb || lb.dataset.ready) return;
    lb.dataset.ready = '1';
    _formatDateTime(new Date().toISOString());
    void lb.querySelector('.lightbox-frame').offsetWidth;
}

function openLightboxAt(index) {
    const step = index < _lightboxIndex ? -1 : 1;
    _lightboxIndex = index;
    const item = _lightboxItems[index];
    if (!item) return;

    const lb = document.getElementById('lightbox');
    const frame = document.getElementById('lightbox-frame'), shot = document.getElementById('lightbox-shot');
    const img = document.getElementById('lightbox-img');
    const gameEl = document.getElementById('lightbox-game');
    const dateEl = document.getElementById('lightbox-date');
    const resEl = document.getElementById('lightbox-res');
    const sizeEl = document.getElementById('lightbox-size');
    const sizeSep = document.getElementById('lightbox-size-sep');
    const dlBtn = document.getElementById('lightbox-download');

    _cancelLightboxPreload();

    const fullUrl = item.full || item.thumb || '';
    const thumbUrl = item.thumb || '';
    if (!fullUrl && !thumbUrl) { img.style.opacity = '0'; _shotWaiting(false); return; }

    // The card's own thumb fills the shot's place at once; the full image fades in over
    // it. Stepping on, the last shot fades out over the new thumb.
    const [rw, rh] = (item.res || '').split('x').map(Number);
    frame.style.setProperty('--w', rw > 0 && rh > 0 ? rw : 1920);
    frame.style.setProperty('--h', rw > 0 && rh > 0 ? rh : 1080);
    const small = item.img ? item.img.currentSrc || item.img.src : thumbUrl;
    shot.style.backgroundImage = small ? `url("${small}")` : '';
    // The full image can take seconds the first time: meanwhile the 754px thumb, soon.
    const mid = item.img && item.img.getAttribute('src');
    if (mid && !small.endsWith(mid)) {
        const m = new Image();
        m.src = mid;
        m.decode().then(() => { if (_lightboxItems[_lightboxIndex] === item && m.naturalWidth > 8) shot.style.backgroundImage = `url("${m.src}")`; }, () => {});
    }
    const opening = !lb.classList.contains('active');
    let land;
    const landed = opening ? new Promise((res) => { land = res; }) : null;
    const shotUrl = _lightboxSrc(item) || thumbUrl, sharp = opening && _warm.there && _warm.src === shotUrl;
    img.style.display = '';
    img.style.transition = sharp ? 'none' : '';
    if (sharp) img.src = shotUrl; else if (opening) img.removeAttribute('src');
    img.style.opacity = sharp ? '1' : '0';
    _shotWaiting(!sharp);

    // Image preload: try full-res first, fall back to thumbnail.
    // onload fires when the bytes are ready, NOT when pixels are decoded —
    // swapping src at that point forces a synchronous main-thread decode of a
    // full-res screenshot (1080p+, unproxied CDN original) right as the fade-in
    // transition starts. decode() finishes the decode off-thread first, so the
    // swap composites already-rasterized pixels. Falls through to an immediate
    // show when decode() is unavailable or rejects (same behavior as before).
    const ahead = _lightboxAhead && _lightboxAhead.src === shotUrl ? _lightboxAhead : null;
    _lightboxAhead = null;
    const preload = ahead || new Image();
    preload.decoding = 'async';
    _lightboxPreload = preload;
    const show = async () => {
        if (landed) await landed;     // in flight it stays what it is: a new picture there cost a frame
        if (_lightboxPreload !== preload) return; // stale
        img.src = preload.src;
        img.style.opacity = '1';
        _shotWaiting(false);
        setTimeout(() => { if (_lightboxPreload === preload) _lightboxLoadAhead(step); }, 700);   // it is there, and at rest
    };
    preload.onload = () => {
        if (_lightboxPreload !== preload) return; // stale
        // The image proxy answers a failed download with an 8px blank.
        if (preload.src !== fullUrl && preload.naturalWidth <= 8) { preload.onerror(); return; }
        if (preload.decode) preload.decode().then(show, show);
        else show();
    };
    preload.onerror = () => {
        if (_lightboxPreload !== preload) return; // stale
        if (preload.src === shotUrl && shotUrl !== fullUrl) {
            preload.src = fullUrl;
        } else if (preload.src !== thumbUrl && thumbUrl) {
            preload.src = thumbUrl;
        } else {
            img.src = fullUrl;
            img.style.opacity = '1';
            _shotWaiting(false);
        }
    };
    if (!ahead) preload.src = shotUrl;
    else if (preload.complete) (preload.naturalWidth ? preload.onload : preload.onerror)();

    // Metadata
    gameEl.textContent = item.game || '';
    dateEl.textContent = _formatDateTime(item.date);
    resEl.textContent = item.res || '';
    const sizeStr = _formatFileSize(item.size);
    if (sizeEl) sizeEl.textContent = sizeStr;
    if (sizeSep) sizeSep.style.display = sizeStr ? '' : 'none';

    // Store download info for blob download
    if (dlBtn) {
        dlBtn.dataset.url = fullUrl;
        dlBtn.dataset.filename = _captureFilename(item.game, item.date);
    }

    // Opened right after the page came in: the buttons' glass may still be waiting for an idle moment.
    if (window.LiquidGlass) lb.querySelectorAll('[data-liquid]').forEach((b) => LiquidGlass.attach(b, b.dataset.liquid));
    lb.classList.add('active');
    syncScrollLock();
    updateLightboxArrows();
    const card = item.img && item.img.closest('.capture-card');
    _restBackground(true);
    if (opening) _blurBehind(lb, card);
    if (opening) Zoom.open(lb, card, (up) => { if (up) land(); });
    else {
        Zoom.step(card);
        _blurBehind(lb, card);      // it may have scrolled there, and another place is empty
        if (_shotOnScreen && document.fullscreenElement) _noteShot(Zoom.place(lb));
    }
}

// `atOnce`: its page is leaving, there is nothing to go back into.
function closeLightbox(atOnce) {
    const lb = document.getElementById('lightbox');
    if (!lb) return;
    clearTimeout(_fsHideTimer);
    _cancelLightboxPreload();
    _shotWaiting(false);
    _lightboxAhead = null;
    const full = document.fullscreenElement && document.exitFullscreen().catch(() => {});
    lb.classList.remove('active');
    syncScrollLock();
    if (atOnce === true) { Zoom.stop(); _restBackground(false); return; }
    // Out of fullscreen the page is laid out anew first: it flies from there (fullscreenchange).
    if (full) lb.classList.add('is-flying');
    else _lightboxBack(lb);
}

// It goes back into the card of the shot it shows.
function _lightboxBack(lb, from) {
    const item = _lightboxItems[_lightboxIndex];
    Zoom.close(lb, item && item.img && item.img.closest('.capture-card'), () => {
        if (!lb.classList.contains('active')) _restBackground(false);       // not if it was opened again on the way
    }, from);
}

// Another page takes the viewer away with it (Back, a sync's refresh): the scroll lock
// and fullscreen would stay behind.
document.body.addEventListener('htmx:beforeSwap', (evt) => {
    if (evt.detail?.target?.id === 'main' && (document.querySelector('.lightbox.active') || document.querySelector('.lightbox.is-flying'))) closeLightbox(true);
});

onPageLeave(() => { _lightboxItems = []; _lightboxDirty = true; });

function closeLightboxOutside(event) {
    // Close only when clicking the backdrop or the content area (not the image itself)
    if (event.target.id === 'lightbox' || event.target.classList.contains('lightbox-content')) {
        closeLightbox();
    }
}

function lightboxPrev() {
    if (_lightboxIndex > 0) openLightboxAt(_lightboxIndex - 1);
}

function lightboxNext() {
    if (_lightboxIndex < _lightboxItems.length - 1) openLightboxAt(_lightboxIndex + 1);
}

function updateLightboxArrows() {
    const prev = document.getElementById('lightbox-prev');
    const next = document.getElementById('lightbox-next');
    const hidePrev = _lightboxIndex <= 0;
    const hideNext = _lightboxIndex >= _lightboxItems.length - 1;
    if (prev) { prev.style.opacity = hidePrev ? '0' : ''; prev.style.pointerEvents = hidePrev ? 'none' : ''; }
    if (next) { next.style.opacity = hideNext ? '0' : ''; next.style.pointerEvents = hideNext ? 'none' : ''; }
}

function downloadLightboxCapture() {
    const dlBtn = document.getElementById('lightbox-download');
    if (!dlBtn || !dlBtn.dataset.url) return;
    _downloadCapture(dlBtn.dataset.url, dlBtn.dataset.filename);
}

let _fsHideTimer = null;

// The page's moving background rests as long as the viewer is there. In fullscreen nobody sees it, and in the window it
// lies under a blur as large as that, which Chrome worked out anew for each of its frames: 200 in the 10s after a key.
function _restBackground(on) { if (window.holdAurora) window.holdAurora(on, 'viewer'); }

// Where the picture was before the browser changed its size, on the screen.
let _shotOnScreen = null;
function _pageOnScreen() {
    const side = (outerWidth - innerWidth) / 2;
    return [screenX + side, screenY + outerHeight - innerHeight - side];
}
function _noteShot(at) {
    const [x, y] = _pageOnScreen();
    _shotOnScreen = { ...at, x: at.x + x, y: at.y + y };
}
function _shotFrom() {
    const [x, y] = _pageOnScreen(), at = _shotOnScreen;
    return at && { ...at, x: at.x - x, y: at.y - y };
}

function lightboxFullscreen() {
    const lb = document.getElementById('lightbox');
    if (!lb) return;
    lb.classList.add('is-turning');     // the controls make room before the size changes
    if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => lb.classList.remove('is-turning'));
    } else {
        _noteShot(Zoom.place(lb));
        lb.requestFullscreen().catch(() => lb.classList.remove('is-turning'));
    }
}

// Auto-hide controls in fullscreen after 2s of inactivity
function _fsShowControls() {
    const lb = document.getElementById('lightbox');
    if (!lb || !document.fullscreenElement) return;
    lb.classList.remove('controls-hidden');
    document.body.style.cursor = '';
    clearTimeout(_fsHideTimer);
    _fsHideTimer = setTimeout(() => {
        if (document.fullscreenElement) {
            lb.classList.add('controls-hidden');
            document.body.style.cursor = 'none';
        }
    }, 2000);
}

function _fsMouseMove() { _fsShowControls(); }

// The new size and this event come in the same frame, before it is drawn.
document.addEventListener('fullscreenchange', () => {
    // (Asked of the page with :has(), all of it was searched for a full screen again and again while a list scrolled.)
    document.documentElement.classList.toggle('is-fullscreen', !!document.fullscreenElement);
    const viewer = document.getElementById('lightbox'), from = viewer && _shotOnScreen && _shotFrom();
    if (viewer) viewer.classList.remove('is-turning');
    if (from && document.fullscreenElement === viewer) {
        _noteShot(Zoom.full(viewer, from, true, _lightboxSharpen));
    } else if (viewer && !document.fullscreenElement) {
        if (viewer.classList.contains('active') && from) Zoom.full(viewer, from, false);
        else if (viewer.classList.contains('is-flying')) _lightboxBack(viewer, from);
        // Closed while it still grew into fullscreen, that flight may have landed since: nothing takes it back then, and
        // the background rested for good, its slot in the grid empty.
        else if (!viewer.classList.contains('active')) { Zoom.stop(); _restBackground(false); }
        _shotOnScreen = null;
    }
    if (document.fullscreenElement) {
        document.addEventListener('mousemove', _fsMouseMove, { passive: true });
        _fsShowControls();
    } else {
        document.removeEventListener('mousemove', _fsMouseMove);
        document.getElementById('lightbox')?.classList.remove('controls-hidden');   // gone with its page?
        document.body.style.cursor = '';
        clearTimeout(_fsHideTimer);
    }
});

// Keyboard navigation for lightbox + select mode
document.addEventListener('keydown', (e) => {
    if (_cmdOpen || _shortcutsOpen) return;   // they are on top, and Escape is theirs (initHotkeys)
    const lb = document.getElementById('lightbox');
    if (lb && lb.classList.contains('active')) {
        if (e.key === 'Escape') { e.preventDefault(); closeLightbox(); }
        if (e.ctrlKey || e.metaKey || e.altKey || _isInInput()) return;
        if (e.key === 'ArrowLeft') lightboxPrev();
        if (e.key === 'ArrowRight') lightboxNext();
        if (e.key === 'f' || e.key === 'F') lightboxFullscreen();
        return;
    }
    if (e.key === 'Escape' && _selectMode) { e.preventDefault(); toggleSelectMode(); }
});
