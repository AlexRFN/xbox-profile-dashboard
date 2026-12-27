// === charts.js ===
// Count-up animation, confetti. (The charts: profilecharts.js.)
// globals: animateCountUp, fireCompletionConfetti

// --- Count-up animation for stat cards ---
function animateCountUp() {
    document.querySelectorAll('[data-countup]').forEach(el => {
        if (el.dataset.countupInit) return;
        el.dataset.countupInit = '1';

        const text = el.textContent.trim();
        const match = text.match(/^[\d,]+/);
        if (!match) return;

        const target = parseInt(match[0].replace(/,/g, ''), 10);
        if (isNaN(target) || target === 0) return;

        const suffix = text.slice(match[0].length);

        function startCount() {
            const duration = 1200;
            const start = performance.now();
            function step(now) {
                const elapsed = now - start;
                const progress = Math.min(elapsed / duration, 1);
                const eased = 1 - Math.pow(1 - progress, 3);
                el.textContent = Math.round(target * eased).toLocaleString() + suffix;
                if (progress < 1) requestAnimationFrame(step);
                else el.textContent = target.toLocaleString() + suffix;
            }
            requestAnimationFrame(step);
        }

        // Start counting the moment the card's entrance animation fires.
        // The stat card is article.anim-blur-rise — watch for animate-in on that ancestor.
        const container = el.closest('.anim-blur-rise, .anim-drop, .anim-pop, .anim-blur-scale, .anim-slide-blur, .anim-grow');
        el.textContent = '0' + suffix;

        if (!container || container.classList.contains('animate-in')) {
            startCount();
            return;
        }

        const obs = new MutationObserver(() => {
            if (container.classList.contains('animate-in')) {
                obs.disconnect();
                startCount();
            }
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
    if (!diamond) return;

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
