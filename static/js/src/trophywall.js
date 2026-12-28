// === trophywall.js ===
// The wall of completed games on the profile page (_trophy_wall.html): how its covers land,
// and the details of the one being pointed at.
// Depends on: animations.js (_scrollingFast, _reducedMotion). globals: initTrophyWall

// The wave: along a row, then down, each row starting before the one above is done. A whole
// screenful shares WALL_CAP, or its last cover would keep you waiting.
const WALL_COL = 34, WALL_ROW = 95, WALL_CAP = 700;
const WALL_PICTURE_WAIT = 400;   // a cover lands with its picture in it, but not at any price
const WALL_TIDY_MS = 80;

let _wallObs = null;

function initTrophyWall(root) {
    if (_wallObs) { _wallObs.disconnect(); _wallObs = null; }
    const wall = (root || document).querySelector('.tw-wall');
    if (!wall) return;
    _wallDetails(wall);

    const settle = (el) => { el.classList.add('tw-in'); el.classList.remove('tw-land'); el.style.removeProperty('--d'); };
    if (!wall.dataset.twInit) {
        wall.dataset.twInit = '1';
        // Landed covers wait in their final pose until the last one is down, then are put away a
        // row at a time. Each on its own repainted the wall as the wave was ending; all at once
        // was one long repaint (60 to 160ms) just after it.
        let tidying = 0;
        const tidy = () => {
            tidying = 0;
            const down = [...wall.querySelectorAll('.tw-land')];
            if (!down.length || !down.every((el) => el.dataset.twDown)) return;   // more are landing
            const top = down[0].offsetTop;
            down.filter((el) => el.offsetTop === top).forEach((el) => { delete el.dataset.twDown; settle(el); });
            tidying = setTimeout(tidy, WALL_TIDY_MS);
        };
        wall.addEventListener('animationend', (e) => {
            e.target.dataset.twDown = '1';
            if (!tidying) tidying = setTimeout(tidy, WALL_TIDY_MS);
        });
    }
    const tiles = [...wall.querySelectorAll('.tw-tile:not(.tw-in)')];
    if (_reducedMotion) { tiles.forEach(settle); return; }

    // Lands what came into view together. The same rule as everything else that appears
    // (animations.js): only what is in sight moves, and nothing does while the page flies past.
    let nextRow = 0;   // when the next row of the wave is due
    // A flick puts the covers it passes straight in place, and goes on doing so until the page
    // has nearly stopped.
    let flungAt = -Infinity;
    const justFlung = () => performance.now() - flungAt < 700;
    const passing = () => {
        if (_scrollingFast()) flungAt = performance.now();
        return justFlung() && Math.abs((window.lenis && window.lenis.velocity) || 0) > 20;
    };
    const land = (els) => {
        if (!wall.isConnected) return;
        if (passing()) { els.forEach(settle); return; }
        // Reads first, then one round of writes.
        const at = els.map((el) => [el, el.offsetTop, el.offsetLeft]);
        const rows = [...new Set(at.map((a) => a[1]))].sort((a, b) => a - b);
        const step = Math.max(1, wall.firstElementChild.offsetWidth);
        // A row that comes into view a moment later goes on with the same wave: starting its
        // own, it landed before the row above it was done.
        const now = performance.now(), wait = Math.min(Math.max(0, nextRow - now), WALL_CAP);
        const wave = at.map(([, top, left]) => rows.indexOf(top) * WALL_ROW + Math.round(left / step) * WALL_COL);
        const squeeze = Math.min(1, WALL_CAP / Math.max(...wave, 1));
        nextRow = now + wait + rows.length * WALL_ROW * squeeze;
        at.forEach(([el], i) => {
            el.style.setProperty('--d', Math.round(wait + wave[i] * squeeze) + 'ms');
            el.classList.add('tw-land');
        });
    };
    _wallObs = new IntersectionObserver((entries, obs) => {
        const els = entries.filter((e) => e.isIntersecting).map((e) => e.target);
        if (!els.length) return;
        els.forEach((el) => obs.unobserve(el));
        if (passing()) { els.forEach(settle); return; }
        const pictures = els.map((el) => el.querySelector('img')).filter((img) => img && !img.complete)
            .map((img) => new Promise((done) => { img.onload = img.onerror = done; }));
        if (!pictures.length) { land(els); return; }
        Promise.race([Promise.all(pictures), new Promise((done) => setTimeout(done, WALL_PICTURE_WAIT))]).then(() => land(els));
    // Most of a cover is in the window before it lands, or a slow scroll would miss it. In px: the
    // last row must get there too, and it can only rise as far as the page's end lets it.
    }, { rootMargin: '0px 0px -64px 0px' });
    tiles.forEach((el) => _wallObs.observe(el));

    // Once for as long as the page lives: it comes back from a game with its elements, and with a lookout
    // more each time. They all went off together as the wall came into view.
    const head = wall.parentElement.querySelector('.tw-head');
    if (head.dataset.twCounts || !tiles.length) return;
    head.dataset.twCounts = '1';
    const countObs = new IntersectionObserver((entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        countObs.disconnect();
        if (!_scrollingFast()) head.querySelectorAll('[data-tw-count]').forEach(Roll.arrive);
    });
    countObs.observe(head);
}

// The cover under the pointer, or with keyboard focus, is described in the header.
function _wallDetails(wall) {
    if (wall.dataset.twDetails) return;
    wall.dataset.twDetails = '1';
    const now = wall.parentElement.querySelector('.tw-now'), detail = now.querySelector('.tw-detail');
    let leave = 0;
    const show = (e) => {
        const cover = e.target.closest('.tw-cover');
        if (!cover) return;
        clearTimeout(leave);
        const part = (tag, text) => { const n = document.createElement(tag); n.textContent = text; return n; };
        detail.replaceChildren(part('strong', cover.querySelector('img').alt), part('i', cover.dataset.gs),
            ...[cover.dataset.played, cover.dataset.done].filter(Boolean).map((t) => part('em', t)));
        now.classList.add('has-detail');
    };
    // A moment's grace, so crossing the gap between two covers doesn't flash the totals.
    const hide = () => { clearTimeout(leave); leave = setTimeout(() => now.classList.remove('has-detail'), 140); };
    wall.addEventListener('pointerover', (e) => { if (e.pointerType !== 'touch') (e.target.closest('.tw-cover') ? show : hide)(e); });
    wall.addEventListener('pointerleave', hide);
    wall.addEventListener('focusin', show);
    wall.addEventListener('focusout', hide);
}
