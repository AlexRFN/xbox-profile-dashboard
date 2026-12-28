// === waiting.js ===
// While the page, or a part of it, is on its way, a light passes through the topbar (waiting.css).
// Opening a game from a slow server showed an empty page and nothing else.
// Only for what takes longer than a moment, and not for what comes by itself further down a list.
// globals: Waiting (show, MOMENT), for what is not asked for through htmx (dive.js)

const Waiting = (() => {
    const MOMENT = 300;         // ms
    const open = new Set();     // requests on their way
    let timer = 0;

    function show(on) {
        const bar = document.querySelector('.nav-pill'), main = document.getElementById('main');
        if (bar) bar.classList.toggle('is-waiting', on);
        if (main) { if (on) main.setAttribute('aria-busy', 'true'); else main.removeAttribute('aria-busy'); }
    }
    function done(xhr) {
        if (!open.delete(xhr) || open.size) return;
        clearTimeout(timer);
        timer = 0;
        show(false);
    }
    document.addEventListener('htmx:beforeSend', (e) => {
        const { xhr, elt } = e.detail;
        if (!xhr || (elt && elt.classList.contains('inf-sentinel'))) return;
        open.add(xhr);
        // However it ends, and whether or not what asked for it is still there.
        xhr.addEventListener('loadend', () => done(xhr), { once: true });
        if (!timer) timer = setTimeout(show, MOMENT, true);
    });
    return { show, MOMENT };
})();
