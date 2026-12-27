// === profilecharts.js ===
// What the pointer reads off the profile page's charts (_profile_charts.html). The charts
// themselves are drawn by the server. globals: initProfileCharts

function initProfileCharts(root) {
    (root || document).querySelectorAll('[data-year-chart]').forEach(_yearChart);
    (root || document).querySelectorAll('.pc-covers').forEach(_mostPlayed);
}

function _readout(el, parts) {
    el.replaceChildren(...parts.map(([tag, text]) => {
        const node = document.createElement(tag);
        node.textContent = text;
        return node;
    }));
}

// The month nearest the pointer, or picked with the arrow keys; the best one otherwise.
function _yearChart(card) {
    if (card.dataset.ready) return;
    card.dataset.ready = '1';
    const months = JSON.parse(card.dataset.yearChart), best = +card.dataset.best;
    const plot = card.querySelector('.pc-plot'), cross = card.querySelector('.pc-cross'), read = card.querySelector('.pc-read');
    const names = [...card.querySelectorAll('.pc-months span')];
    let width = 0, height = 0, left = 0, at = -1, frame = 0, x = 0;

    const show = (i) => {
        if (i === at) return;
        at = i;
        const m = months[i];
        _readout(read, [['strong', m.long], ['i', m.gs.toLocaleString('en-US') + 'G'], ['em', m.n + (m.n === 1 ? ' achievement' : ' achievements')]]);
        names.forEach((n, k) => n.classList.toggle('on', k === i));
        place();
    };
    const place = () => {
        if (!width) return;
        cross.style.transform = `translateX(${(at / (months.length - 1) * width).toFixed(1)}px)`;
        cross.style.setProperty('--y', (height - months[at].y * height).toFixed(1) + 'px');
    };
    new ResizeObserver(([entry]) => {
        width = entry.contentRect.width;
        height = entry.contentRect.height;
        place();
    }).observe(plot);
    show(best);

    // The line first, then the point on it.
    const settle = () => cross.classList.add('on');
    const line = plot.querySelector('.pc-wipe');
    if (_reducedMotion) settle();
    else {
        line.addEventListener('animationend', settle, { once: true });
        const seen = new IntersectionObserver((entries) => {
            if (!entries.some((e) => e.isIntersecting)) return;
            seen.disconnect();
            setTimeout(() => { if (!line.getAnimations().length) settle(); }, 400);   // came in without its entrance
        });
        seen.observe(plot);
    }

    plot.addEventListener('pointerenter', () => { left = plot.getBoundingClientRect().left; });
    plot.addEventListener('pointermove', (e) => {
        x = e.clientX;
        if (!frame) frame = requestAnimationFrame(() => {
            frame = 0;
            const i = Math.round((x - left) / width * (months.length - 1));
            show(Math.max(0, Math.min(months.length - 1, i)));
        });
    }, { passive: true });
    plot.addEventListener('pointerleave', () => { cancelAnimationFrame(frame); frame = 0; show(best); });
    plot.addEventListener('keydown', (e) => {
        const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
        if (!step) return;
        e.preventDefault();
        show(Math.max(0, Math.min(months.length - 1, at + step)));
    });
    plot.addEventListener('blur', () => show(best));
}

// The cover being pointed at, or focused, is named in the header; the most played one otherwise.
function _mostPlayed(covers) {
    if (covers.dataset.ready) return;
    covers.dataset.ready = '1';
    const read = covers.parentElement.querySelector('.pc-read');
    const name = (cover) => _readout(read, [['strong', cover.dataset.name], ['em', cover.querySelector('b').textContent]]);
    const show = (e) => { const cover = e.target.closest('.pc-cover'); if (cover) name(cover); };
    const rest = () => name(covers.firstElementChild);
    covers.addEventListener('pointerover', (e) => { if (e.pointerType !== 'touch') show(e); });
    covers.addEventListener('pointerleave', rest);
    covers.addEventListener('focusin', show);
    covers.addEventListener('focusout', rest);
}
