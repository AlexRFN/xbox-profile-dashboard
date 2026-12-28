// === charts.js ===
// Stat tiles' numbers, confetti. (The charts: profilecharts.js.)
// globals: animateCountUp, fireCompletionConfetti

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

// --- Confetti burst for 100% completed games ---
const _confettiFired = new Set();

function fireCompletionConfetti() {
    if (typeof confetti === 'undefined') return;
    if (!document.body.classList.contains('page-game-detail')) return;
    const diamond = document.querySelector('.completion-diamond-lg');
    if (!diamond || Dive.busy) return;      // it is still on its way there

    const titleId = location.pathname.split('/game/')[1];
    if (!titleId || _confettiFired.has(titleId)) return;
    _confettiFired.add(titleId);

    const rect = diamond.getBoundingClientRect();
    const x = (rect.left + rect.width / 2) / window.innerWidth;
    const y = (rect.top + rect.height / 2) / window.innerHeight;

    const colors = ['#107c10', '#06b6d4', '#67e8f9', '#fbbf24', '#a78bfa', '#f472b6'];
    const shared = { colors, disableForReducedMotion: true, ticks: 150, gravity: 1.2, scalar: 0.85 };

    confetti({ ...shared, particleCount: 100, spread: 80, origin: { x, y }, startVelocity: 35 });
    setTimeout(() => {
        confetti({ ...shared, particleCount: 60, spread: 50, origin: { x, y }, startVelocity: 30, angle: 135 });
    }, 80);
    setTimeout(() => {
        confetti({ ...shared, particleCount: 60, spread: 50, origin: { x, y }, startVelocity: 30, angle: 45 });
    }, 80);
    setTimeout(() => {
        confetti({ ...shared, particleCount: 80, spread: 120, origin: { x, y }, startVelocity: 25, scalar: 0.6, gravity: 1.4 });
    }, 200);
}
