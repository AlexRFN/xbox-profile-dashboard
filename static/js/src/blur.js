// === blur.js ===
// The page, blurred, as one small picture. What lies over a page at rest shows that: it is worked out once, and coming
// and going costs no more than any picture. Chrome's own blur (backdrop-filter) finishes all of the page, copies it and
// blurs that anew in every frame, although nothing behind it moves: a third of what a capture's flight cost.
// The ground is the renderer's (glass-webgpu.js glassPicture), with all glass on it; pictures and words are laid on top, and what is filled with a colour.
// Not for a lens over something that moves: no page can read what it shows, so that stays Chrome's.
// globals: Blur (page)

const Blur = (() => {
    const K = 8;            // px of the page to one of the picture: a blur leaves nothing smaller to be seen
    const INK = 0.32, BOLD = 0.42;      // of a line of text's box is letters
    const shown = (r) => r.width > 1 && r.height > 1 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;

    // Into the canvas `to`, as it looks now. `px`, `saturate`: as in a stylesheet.
    // `without`: something that is not there.
    function page(to, { px = 24, saturate = 1.4, without = null } = {}) {
        // Wider than the window by what the blur reaches, or it would run out into nothing at the edges.
        // (Without the scrollbar: what lies over the window ends there. And it is stretched to that size, not to whole K.)
        const wide = document.documentElement.clientWidth, w = Math.ceil(wide / K), h = Math.ceil(innerHeight / K), kx = wide / w, ky = innerHeight / h, rim = Math.ceil(px * 3 / K);
        const all = document.createElement('canvas');
        all.width = w + 2 * rim;
        all.height = h + 2 * rim;
        const c = all.getContext('2d', { alpha: false });
        c.imageSmoothingQuality = 'high';       // a picture of 750px on 30
        const ground = window.glassPicture && window.glassPicture();
        c.fillStyle = getComputedStyle(document.body).backgroundColor;
        c.fillRect(0, 0, all.width, all.height);
        if (ground) {
            const seen = ground.width * Math.min(1, wide / ground.getBoundingClientRect().width);      // it goes on under the scrollbar
            c.drawImage(ground, 0, 0, seen, ground.height, 0, 0, all.width, all.height);
            c.drawImage(ground, 0, 0, seen, ground.height, rim, rim, w, h);
        }
        // The page from back to front, in one go: what is out of sight is left out with all that is in it.
        const box = (r, round = 0) => { c.beginPath(); c.roundRect(rim + r.left / kx, rim + r.top / ky, r.width / kx, r.height / ky, round / K); };
        const range = document.createRange(), see = new Map();      // element → how much of it is to be seen
        const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (n) => {
            if (n.nodeType === 3) return n.data.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
            if (n.parentElement === document.body) return n.matches('#main, .xbox-nav, main, header, nav') || n.querySelector('#main') ? NodeFilter.FILTER_SKIP : NodeFilter.FILTER_REJECT;
            if (n === without || n.matches('.nav-pill-glass, .nav-pill, script, style, template') || !shown(n.getBoundingClientRect())) return NodeFilter.FILTER_REJECT;
            const v = getComputedStyle(n), o = (see.get(n.parentElement) ?? 1) * v.opacity;
            if (o < 0.05 || v.visibility === 'hidden') return NodeFilter.FILTER_REJECT;
            see.set(n, o);
            c.globalAlpha = o;
            const r = n.getBoundingClientRect(), round = Math.min(parseFloat(v.borderTopLeftRadius) || 0, r.height / 2) * (/%$/.test(v.borderTopLeftRadius) ? r.height / 100 : 1);
            if (v.backgroundColor !== 'rgba(0, 0, 0, 0)') { box(r, round); c.fillStyle = v.backgroundColor; c.fill(); }
            if (n.localName === 'img' && n.complete && n.naturalWidth) {
                // Cut as `object-fit: cover` cuts it.
                const s = Math.max(r.width / n.naturalWidth, r.height / n.naturalHeight), sw = r.width / s, sh = r.height / s;
                c.save();
                box(r, round);
                c.clip();
                c.drawImage(n, (n.naturalWidth - sw) / 2, (n.naturalHeight - sh) / 2, sw, sh, rim + r.left / kx, rim + r.top / ky, r.width / kx, r.height / ky);
                c.restore();
            } else if (n.localName === 'svg') {
                c.globalAlpha = o * INK;
                box(r);
                c.fillStyle = v.color;
                c.fill();
                return NodeFilter.FILTER_REJECT;
            }
            return NodeFilter.FILTER_SKIP;
        });
        while (walk.nextNode()) {
            const el = walk.currentNode.parentElement, v = getComputedStyle(el);
            range.selectNodeContents(walk.currentNode);
            c.globalAlpha = (see.get(el) ?? 1) * (+v.fontWeight >= 600 ? BOLD : INK);
            c.fillStyle = v.color;
            for (const r of range.getClientRects()) { box(r); c.fill(); }
        }
        c.globalAlpha = 1;
        to.width = w;
        to.height = h;
        const out = to.getContext('2d', { alpha: false });
        out.filter = `blur(${px / K}px) saturate(${saturate})`;
        out.drawImage(all, -rim, -rim);
    }
    return { page };
})();
