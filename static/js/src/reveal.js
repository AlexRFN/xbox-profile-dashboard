// === reveal.js ===
// Marks the elements that answer to the pointer; the CSS (animations.css, base.css) does the rest.
// globals: initRevealHighlight

function initRevealHighlight(root) {
    const scope = root || document;
    // Cards and rows carry reveal-item in their markup; buttons, nav and badges get it here.
    // segmented.js opts its segments out with revealInit.
    scope.querySelectorAll('.nav-link, .nav-profile-chip, .view-btn, button.outline, a.outline, .theme-toggle, .rate-limit-badge, .library-filter-input, .ach-card, .rarity-strip-item, .captures-game-header, .quick-nav-pill, .hm-tab, .hm-year-btn').forEach(item => {
        if (!item.dataset.revealInit) item.classList.add('reveal-item');
    });
    scope.querySelectorAll('input[type="search"], input[type="text"], input[type="date"], select, textarea').forEach(input => {
        input.classList.add('reveal-focus');
    });
}
