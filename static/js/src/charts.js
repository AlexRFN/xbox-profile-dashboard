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
// Its badge gives a kick, and from it a light runs out in the glass: the one that follows the pointer
// (glass-touch.js). Once for each game, when it lies there.
const _finishedShown = new Set();
function showFinished(there) {
    const badge = document.body.classList.contains('page-game-detail') && document.querySelector('.game-hero .mythic');
    if (!badge || (Dive.busy && !there) || _finishedShown.has(location.pathname)) return;     // busy: it is still on its way, and says so itself
    _finishedShown.add(location.pathname);
    if (LiquidMotion.reduced()) return;
    const r = badge.getBoundingClientRect();
    Motion.play(badge, Motion.curve(0, 9, 0, { w: Motion.RISE.w, z: 0.62 }), (x) => ({ scale: (1 + x).toFixed(4) }));
    if (window.flareGlass) flareGlass(r.left + r.width / 2, r.top + r.height / 2);
}
