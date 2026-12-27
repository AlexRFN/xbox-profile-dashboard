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
    img.decoding = 'async';
    img.src = src;
    if (img.decode) img.decode().catch(() => {});
    _lightboxAhead = img;
}

function openLightboxAt(index) {
    const step = index < _lightboxIndex ? -1 : 1;
    _lightboxIndex = index;
    const item = _lightboxItems[index];
    if (!item) return;

    const lb = document.getElementById('lightbox');
    const frame = document.getElementById('lightbox-frame');
    const img = document.getElementById('lightbox-img');
    const loading = document.getElementById('lightbox-loading');
    const gameEl = document.getElementById('lightbox-game');
    const dateEl = document.getElementById('lightbox-date');
    const resEl = document.getElementById('lightbox-res');
    const sizeEl = document.getElementById('lightbox-size');
    const sizeSep = document.getElementById('lightbox-size-sep');
    const dlBtn = document.getElementById('lightbox-download');

    _cancelLightboxPreload();

    const fullUrl = item.full || item.thumb || '';
    const thumbUrl = item.thumb || '';
    if (!fullUrl && !thumbUrl) { img.style.opacity = '0'; if (loading) loading.style.display = 'none'; return; }

    // The card's own thumb fills the shot's place at once; the full image fades in over
    // it. Stepping on, the last shot fades out over the new thumb.
    const [rw, rh] = (item.res || '').split('x').map(Number);
    frame.style.setProperty('--w', rw > 0 && rh > 0 ? rw : 1920);
    frame.style.setProperty('--h', rw > 0 && rh > 0 ? rh : 1080);
    const small = item.img ? item.img.currentSrc || item.img.src : thumbUrl;
    frame.style.backgroundImage = small ? `url("${small}")` : '';
    // The full image can take seconds the first time: meanwhile the 754px thumb, soon.
    const mid = item.img && item.img.getAttribute('src');
    if (mid && !small.endsWith(mid)) {
        const m = new Image();
        m.src = mid;
        m.decode().then(() => { if (_lightboxItems[_lightboxIndex] === item && m.naturalWidth > 8) frame.style.backgroundImage = `url("${m.src}")`; }, () => {});
    }
    if (!lb.classList.contains('active')) img.removeAttribute('src');
    img.style.opacity = '0';
    img.style.display = '';
    if (loading) loading.style.display = 'flex';

    // Image preload: try full-res first, fall back to thumbnail.
    // onload fires when the bytes are ready, NOT when pixels are decoded —
    // swapping src at that point forces a synchronous main-thread decode of a
    // full-res screenshot (1080p+, unproxied CDN original) right as the fade-in
    // transition starts. decode() finishes the decode off-thread first, so the
    // swap composites already-rasterized pixels. Falls through to an immediate
    // show when decode() is unavailable or rejects (same behavior as before).
    const shotUrl = _lightboxSrc(item) || thumbUrl;
    const ahead = _lightboxAhead && _lightboxAhead.src === shotUrl ? _lightboxAhead : null;
    _lightboxAhead = null;
    const preload = ahead || new Image();
    preload.decoding = 'async';
    _lightboxPreload = preload;
    const show = () => {
        if (_lightboxPreload !== preload) return; // stale
        img.src = preload.src;
        img.style.opacity = '1';
        if (loading) loading.style.display = 'none';
        setTimeout(() => { if (_lightboxPreload === preload) _lightboxLoadAhead(step); }, 400);   // after the fade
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
            if (loading) loading.style.display = 'none';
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
}

function closeLightbox() {
    const lb = document.getElementById('lightbox');
    if (!lb) return;
    clearTimeout(_fsHideTimer);
    _cancelLightboxPreload();
    _lightboxAhead = null;
    // Exit fullscreen if active
    if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
    }
    lb.classList.remove('active');
    syncScrollLock();
}

// Another page takes the viewer away with it (Back, a sync's refresh): the scroll lock
// and fullscreen would stay behind.
document.body.addEventListener('htmx:beforeSwap', (evt) => {
    if (evt.detail?.target?.id === 'main' && document.querySelector('.lightbox.active')) closeLightbox();
});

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

function lightboxFullscreen() {
    const lb = document.getElementById('lightbox');
    if (!lb) return;
    if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
    } else {
        lb.requestFullscreen().catch(() => {});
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

document.addEventListener('fullscreenchange', () => {
    if (document.fullscreenElement) {
        document.addEventListener('mousemove', _fsMouseMove, { passive: true });
        _lightboxSharpen();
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
