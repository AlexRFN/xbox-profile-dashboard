// === utils.js ===
// Shared utilities: htmx guards, perf guards, CSS duration helper, common helpers.

// --- Browser-extension noise suppression ---------------------------------
// Some Chrome extensions (Torrent Scanner, MetaMask, Honey, password managers,
// etc.) attach `chrome.runtime.onMessage` listeners to page DOM, return `true`
// to keep the channel open for an async response, and then never call
// sendResponse — typically because the extension's popup or background context
// closes before the listener finishes. Chrome surfaces the abandoned promise as
// an `unhandledrejection` *attributed to the page* (e.g. `timeline:1`), even
// though the page never called the chrome.runtime API. We can't fix the
// extension, but we can stop it from polluting our own console output.
//
// Filter is targeted: matches the exact message string and nothing else, so
// real errors from the page still surface normally.
window.addEventListener('unhandledrejection', (e) => {
    const r = e && e.reason;
    const msg = r && (r.message || (typeof r === 'string' ? r : ''));
    if (msg && msg.indexOf('A listener indicated an asynchronous response by returning true') !== -1) {
        e.preventDefault();
    }
});

// Add SPA header to all htmx requests targeting #main (including history restores)
document.body.addEventListener('htmx:configRequest', (evt) => {
    if (evt.detail.target && evt.detail.target.id === 'main') {
        evt.detail.headers['X-SPA-Nav'] = 'true';
    }
});

// --- Guard: detect full-page response swapped into #main (nesting bug) ---
// If the server returns a full HTML document instead of a partial (e.g. due to
// missing htmx headers after a redirect, SW cache mismatch, or race condition),
// extract just the <main> content instead of nesting the entire document.
document.body.addEventListener('htmx:beforeSwap', (evt) => {
    if (evt.detail.target.id !== 'main') return;
    const text = evt.detail.xhr?.responseText;
    if (text && text.trimStart().substring(0, 50).includes('<!DOCTYPE')) {
        // Response is a full HTML page — extract <main> content and swap that instead
        const doc = new DOMParser().parseFromString(text, 'text/html');
        const mainContent = doc.querySelector('#main');
        if (mainContent) {
            evt.detail.serverResponse = mainContent.innerHTML;
        }
        // If no #main found, let it swap as-is (shouldn't happen but safer than reload)
    }
});

// --- Shared perf guards for reveal + glass update batching ---
// Reveal highlights no longer follow the cursor (2026-12-14): no mousemove
// listeners are attached, and the CSS glow keeps its default anchor off the
// top-left corner — the same upper-left key light the GPU glass now uses.
const _REVEAL_TRACK_CURSOR = false;
const _revealFinePointer = _REVEAL_TRACK_CURSOR && (window.matchMedia('(pointer: fine)').matches
    || window.matchMedia('(any-pointer: fine)').matches);
let _revealScrollWatchInit = false;
let _revealScrollSuppressUntil = 0;
let _glassPanelsUpdateQueued = false;

function _initRevealScrollWatch() {
    if (_revealScrollWatchInit) return;
    _revealScrollWatchInit = true;
    window.addEventListener('scroll', () => {
        _revealScrollSuppressUntil = performance.now() + 90;
    }, { passive: true });
}

function _revealCanTrack() {
    return _revealFinePointer && performance.now() >= _revealScrollSuppressUntil;
}

function requestGlassPanelsUpdate() {
    if (typeof window.updateGlassPanels !== 'function') return;
    if (_glassPanelsUpdateQueued) return;
    _glassPanelsUpdateQueued = true;
    requestAnimationFrame(() => {
        _glassPanelsUpdateQueued = false;
        window.updateGlassPanels();
    });
}

// --- CSS duration helper ---
// Read a CSS duration token (e.g. '--dur-fast') as milliseconds — cached.
// Used by animations, nav, and captures.
const _cssDurCache = {};
function _cssDur(prop) {
    if (prop in _cssDurCache) return _cssDurCache[prop];
    const raw = getComputedStyle(document.documentElement).getPropertyValue(prop).trim();
    let v = parseFloat(raw) || 0;
    if (raw.endsWith('s') && !raw.endsWith('ms')) v *= 1000;
    _cssDurCache[prop] = v;
    return v;
}

// Prevent browser from restoring scroll position on reload — always start at top.
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
window.scrollTo(0, 0);
if (window.lenis) window.lenis.scrollTo(0, { immediate: true });

// --- Global image error handler (replaces inline onerror attributes) ---
document.addEventListener('error', (e) => {
    if (e.target.tagName !== 'IMG') return;
    const img = e.target;
    // Skip lightbox img — it starts with src="" which triggers a spurious error
    if (img.id === 'lightbox-img') return;
    // Grid cards: add fallback class to parent
    if (img.closest('.lib-grid-art')) {
        img.parentElement.classList.add('no-img');
    }
    img.style.display = 'none';
}, true);

// --- Soft page refresh (after sync operations) ---
// Swaps fresh content into <main> with the SPA exit/entrance (preload.js
// refreshMain) instead of a full reload, which blanked the whole window.
function softRefresh(delayMs = 0) {
    setTimeout(() => {
        if (typeof window.refreshMain === 'function') window.refreshMain();
        else location.reload();
    }, delayMs);
}

// --- Page scroll lock ---
// Overlays can lie on top of each other (Ctrl+K over the viewer): closing one must not
// free the page under the other.
function syncScrollLock() {
    const open = _cmdOpen || _shortcutsOpen || document.querySelector('.lightbox.active');
    document.body.style.overflow = open ? 'hidden' : '';
}

// --- Toggle slider helper ---
// Used by library view toggle and captures view toggle.
function updateToggleSlider(container) {
    if (!container) return;
    requestAnimationFrame(function() {
        const active = container.querySelector('.view-btn.active');
        if (!active) return;
        // Batch all reads before any writes to avoid interleaved forced reflows.
        const x = active.offsetLeft, w = active.offsetWidth, h = active.offsetHeight, top = active.offsetTop;
        container.style.setProperty('--slider-x', x + 'px');
        container.style.setProperty('--slider-w', w + 'px');
        container.style.setProperty('--slider-h', h + 'px');
        container.style.setProperty('--slider-top', top + 'px');
        if (!container.classList.contains('slider-ready')) {
            requestAnimationFrame(() => container.classList.add('slider-ready'));
        }
    });
}

// htmx fires afterSwap and afterSettle once PER INSERTED NODE: 48 cards arriving ran every
// listener 98 times, each searching the whole page again. This runs `fn` once per batch,
// with the events' targets, right after htmx is done and before anything is painted.
function onSwapBatch(fn) {
    let targets = null;
    const on = (e) => {
        if (!targets) {
            targets = new Set();
            queueMicrotask(() => { const batch = [...targets]; targets = null; fn(batch); });
        }
        targets.add(e.target);
    };
    document.addEventListener('htmx:afterSwap', on);
    document.addEventListener('htmx:afterSettle', on);
}
