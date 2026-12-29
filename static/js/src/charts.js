// === charts.js ===
// Stat tiles' numbers, a finished game. (The charts: profilecharts.js.)
// globals: animateCountUp, showFinished

// --- Stat tiles: their numbers turn up to themselves as the tile comes in (roll.js) ---
function animateCountUp() {
    document.querySelectorAll('[data-countup]').forEach(el => {
        if (el.dataset.countupInit) return;
        el.dataset.countupInit = '1';

        const container = el.closest('.anim-blur-rise, .anim-drop, .anim-pop, .anim-blur-scale, .anim-slide-blur, .anim-grow');
        if (!container || container.classList.contains('animate-in')) { Roll.arrive(el); return; }
        const obs = new MutationObserver(() => {
            if (!container.classList.contains('animate-in')) return;
            obs.disconnect();
            Roll.arrive(el);
        });
        obs.observe(container, { attributes: true, attributeFilter: ['class'] });
    });
}

// --- A finished game ---
// Its diamond gives a kick, and from it a light runs out in the glass: the one that follows the pointer
// (glass-touch.js). Once for each game, when it lies there.
const _finishedShown = new Set();
function showFinished(there) {
    const diamond = document.body.classList.contains('page-game-detail') && document.querySelector('.game-hero .completion-diamond-lg');
    if (!diamond || (Dive.busy && !there) || _finishedShown.has(location.pathname)) return;     // busy: it is still on its way, and says so itself
    _finishedShown.add(location.pathname);
    if (LiquidMotion.reduced()) return;
    const { xs } = Hover.curve(0, 9, 0, 0.62), r = diamond.getBoundingClientRect();
    diamond.animate(xs.map((x) => ({ scale: (1 + x).toFixed(4) })), (xs.length - 1) * 1000 / 60);
    if (window.flareGlass) flareGlass(r.left + r.width / 2, r.top + r.height / 2);
}
