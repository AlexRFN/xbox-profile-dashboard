// === blur.js ===
// The page, blurred, as one small picture. What lies over a page at rest shows that: it is worked out once, and coming
// and going costs no more than any picture. Chrome's own blur (backdrop-filter) finishes all of the page, copies it and
// blurs that anew in every frame, although nothing behind it moves: a third of what a capture's flight cost.
// The ground is the renderer's (glass-webgpu.js glassPicture), with all glass on it; pictures and words are laid on top.
// Not for a lens over something that moves: no page can read what it shows, so that stays Chrome's.
// globals: Blur (page)

const Blur = (() => {
    const K = 8;            // px of the page to one of the picture: a blur leaves nothing smaller to be seen
    const INK = 0.32;       // of a line of text's box is letters
    const shown = (r) => r.width > 1 && r.height > 1 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;

    // Into the canvas `to`, as it looks now. `px`, `saturate`: as in a stylesheet. `without`: something that is not there.
    function page(to, { px = 24, saturate = 1.4, without = null } = {}) {
        // Wider than the window by what the blur reaches, or it would run out into nothing at the edges.
        const w = Math.ceil(innerWidth / K), h = Math.ceil(innerHeight / K), rim = Math.ceil(px * 3 / K);
        const all = document.createElement('canvas');
        all.width = w + 2 * rim;
        all.height = h + 2 * rim;
        const c = all.getContext('2d', { alpha: false });
        c.imageSmoothingQuality = 'high';       // a picture of 750px on 30
        const ground = window.glassPicture && window.glassPicture();
        c.fillStyle = getComputedStyle(document.body).backgroundColor;
        c.fillRect(0, 0, all.width, all.height);
        if (ground) {
            c.drawImage(ground, 0, 0, all.width, all.height);
            c.drawImage(ground, rim, rim, w, h);
        }
        const at = (r) => [rim + r.left / K, rim + r.top / K, r.width / K, r.height / K];
        const main = document.getElementById('main'), there = (el) => !(without && without.contains(el));
        for (const i of main.querySelectorAll('img')) {
            const r = i.getBoundingClientRect();
            if (!shown(r) || !i.complete || !i.naturalWidth || !there(i)) continue;
            // Cut as `object-fit: cover` cuts it.
            const s = Math.max(r.width / i.naturalWidth, r.height / i.naturalHeight), sw = r.width / s, sh = r.height / s;
            c.drawImage(i, (i.naturalWidth - sw) / 2, (i.naturalHeight - sh) / 2, sw, sh, ...at(r));
        }
        const words = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT), range = document.createRange();
        while (words.nextNode()) {
            const el = words.currentNode.parentElement;
            if (!words.currentNode.data.trim() || !el.closest('#main, .xbox-nav') || !there(el) || !shown(el.getBoundingClientRect())) continue;
            if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
            range.selectNodeContents(words.currentNode);
            c.fillStyle = getComputedStyle(el).color;
            c.globalAlpha = INK;
            for (const r of range.getClientRects()) c.fillRect(...at(r));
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
