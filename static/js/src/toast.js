// === toast.js ===
// Toast notifications and rate-limit badge.
// globals: showToast, updateRateBadge, refreshRateBadge

function updateRateBadge(rateUsed) {
    if (rateUsed == null) return; // intentional loose equality — catches both null and undefined
    const badge = document.querySelector('.rate-limit-badge');
    if (!badge) return;
    const val = parseInt(rateUsed, 10);
    if (isNaN(val) || badge.textContent.trim() === val + '/' + badge.dataset.limit) return;
    const numbers = Roll.read(badge);
    // Build safely: SVG via innerHTML (static), text via textContent
    const svg = document.createElement('span');
    svg.innerHTML = '<svg class="icon" width="12" height="12"><use href="/static/img/icons.svg#icon-clock"></use></svg>';
    const text = document.createTextNode(' ' + val + '/' + badge.dataset.limit);
    badge.textContent = '';
    badge.appendChild(svg);
    badge.appendChild(text);
    Roll.play(badge, numbers);
}

// The server is asked for the count (not Xbox). A page that was loaded ahead or kept says an old one, and put it back; and
// what the scheduler or an opened game asked Xbox for showed nowhere.
async function refreshRateBadge() {
    if (document.hidden) return;
    try {
        const { used, limit } = await (await fetch('/api/rate-limit')).json();
        const badge = document.querySelector('.rate-limit-badge');
        if (badge) badge.dataset.limit = limit;
        updateRateBadge(used);
    } catch (_) { /* the app is closed */ }
}
setInterval(refreshRateBadge, 30_000);
document.addEventListener('visibilitychange', refreshRateBadge);
document.addEventListener('htmx:afterRequest', (e) => { if (/^\/api\/game\//.test(e.detail.pathInfo?.requestPath || '')) refreshRateBadge(); });

function showToast(message, isError = false) {
    // Legacy compat: map boolean to type string
    const type = isError === true ? 'error' : (typeof isError === 'string' ? isError : 'info');
    _showToast(message, type);
}

const TOAST_DELAY_ERROR_MS = 8000;
const TOAST_DELAY_INFO_MS = 4000;
const TOAST_ICONS = {
    info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
    success: '<path d="M20 6L9 17l-5-5"/>',
    warning: '<path d="M12 9v4M12 17h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/>',
    error: '<path d="M18 6L6 18M6 6l12 12"/>',
};
const _toastIcon = (type) => `<svg class="toast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">${TOAST_ICONS[type] || TOAST_ICONS.info}</svg>`;

function _makeToast(message, type) {
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.setAttribute('role', 'alert');
    toast.innerHTML = _toastIcon(type);
    const span = document.createElement('span');
    span.textContent = message;
    toast.appendChild(span);

    const close = document.createElement('button');
    close.className = 'toast-close';
    close.setAttribute('aria-label', 'Dismiss');
    close.innerHTML = '<svg class="icon" width="16" height="16" aria-hidden="true"><use href="/static/img/icons.svg#icon-x"/></svg>';
    close.onclick = () => _dismissToast(toast);
    toast.appendChild(close);
    return toast;
}

function _showToast(message, type = 'info') {
    let container = document.getElementById('toast-container');
    if (!container) {
        container = document.createElement('div');
        container.id = 'toast-container';
        container.className = 'toast-container';
        container.setAttribute('aria-live', 'assertive');
        container.setAttribute('aria-relevant', 'additions');
        document.body.appendChild(container);
    }

    const toast = _makeToast(message, type);
    container.appendChild(toast);
    // Floating notification = navigation-layer glass: refract the live page.
    if (window.LiquidGlass && LiquidGlass.supported) {
        toast.setAttribute('data-liquid', 'bar');
        LiquidGlass.attach(toast, 'bar');
    }

    Materialize.show(toast, 'show');

    // Auto-dismiss: longer for errors/warnings
    const delay = (type === 'error' || type === 'warning') ? TOAST_DELAY_ERROR_MS : TOAST_DELAY_INFO_MS;
    toast._timeout = setTimeout(() => _dismissToast(toast), delay);
}

function _dismissToast(toast) {
    if (toast._dismissed) return;
    toast._dismissed = true;
    clearTimeout(toast._timeout);
    toast.classList.add('exit');
    Materialize.hide(toast, 'show', () => {
        const lens = window.LiquidGlass && LiquidGlass.get(toast);
        if (lens) lens.destroy();   // drop its SVG filter + observer with the node
        // The ones below close the gap: they glide up instead of jumping.
        const others = [...toast.parentNode.children].filter((t) => t !== toast), was = others.map((t) => t.offsetTop);
        toast.remove();
        others.forEach((t, i) => Materialize.nudge(t, was[i] - t.offsetTop));
    });
}
