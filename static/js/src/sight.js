// === sight.js ===
// What gets rendered: only what can be seen, and a little around it.
//
// Lists only ever grow (infinite.js), and the browser goes over every card there is in every frame it
// draws. `content-visibility` spares it what is IN a card far away, never the card: a thousand of them
// made a frame of scrolling three times the work of the first screenful. So whole rows far from the
// window are put away, `display: none`, and one empty element as tall as they were holds their place.
// They are back long before they come into view, in the very frame the page has moved.
//
// The cards stay in the page. Whoever looks for one finds it; only what asks where it IS has to ask here:
//   rect(el)   where it is, or would be
//   show(el)   it is needed now: it is put back
//   all(root)  so is everything in `root`
//   now()      what waits for this frame is done at once
//   laid(list) the children of a list that are laid out, in order
// And whether it can be seen is not whether it has a size: away, it has none.
//
// Pages that don't grow (the profile, friends, a game) cost the same wherever they are scrolled to, and are
// left alone.
// globals: Sight (look, now, rect, show, all, laid)
// depends on: utils.js (onSwapBatch, onPageLeave), animations.js (_scrollingFast), infinite.js (_appendRevealObserver)

const Sight = (() => {
    // Every list that grows, and what it is made of. The outer one first.
    const LISTS = [
        ['#game-table-body', 'game-row'],
        ['#library-grid-wrap', 'lib-grid-card'],
        ['.ach-grid', 'ach-grid-card'],
        ['.timeline-month', 'tl-day'],
        ['#captures-by-game-wrap', 'captures-game-group'],
        ['.captures-grid, .captures-preview-grid', 'capture-card'],
    ];
    // Screens above and below: what is nearer is there, what is further goes. The browser fills a card in at 1.5.
    // Rows that came back just before that did both in one frame, and a fling had its longest frames there.
    const NEAR = 2.2, FAR = 2.9;
    const PART = 300;               // px: the least that comes and goes together. 700 at once was a late frame.
    const MOVING = 1, RESTING = 4;  // parts put away in one frame. Coming back is never put off.

    const lists = new Map();        // list → { item, parts, end, width, laid }, of the page that is there
    const partOf = new WeakMap();   // item → its part, { list, items, room, at, spare }
    let search = true, asked = false, held = false, later = 0;

    const isAway = (part) => !!part.room;
    const boxOf = (part) => {
        if (part.room) return part.room.getBoundingClientRect();
        const { top } = part.items[0].getBoundingClientRect(), { bottom } = part.items[part.items.length - 1].getBoundingClientRect();
        return { top, bottom };
    };

    // ---- away and back ----------------------------------------------------------------
    function putAway(rec, part) {
        const { list, items } = part, next = items[items.length - 1].nextElementSibling;
        const from = list.getBoundingClientRect().top, first = items[0].getBoundingClientRect().top;
        const was = next.getBoundingClientRect().top - from;
        part.at = new Map(items.map((el) => { const r = el.getBoundingClientRect(); return [el, [r.top - first, el.offsetHeight]]; }));
        const room = part.room = document.createElement(list.tagName === 'TBODY' ? 'tr' : 'div');
        room.className = 'sight-room';
        room.setAttribute('aria-hidden', 'true');
        const tall = next.offsetTop - items[0].offsetTop - (rec.spare || 0);
        room.style.height = tall + 'px';
        items[0].before(room);
        for (const el of items) el.classList.add('put-away');
        // What follows stays where it is, to a fraction of a pixel: gaps and margins differ from list to list.
        const off = was - (next.getBoundingClientRect().top - list.getBoundingClientRect().top);
        if (Math.abs(off) > 0.02) {
            room.style.height = (tall + off) + 'px';
            rec.spare = (rec.spare || 0) - Math.round(off);
        }
        rec.laid = null;
    }
    function putBack(part) {
        if (!part.room) return;
        part.room.remove();
        part.room = part.at = null;
        for (const el of part.items) {
            el.classList.remove('put-away');
            // One that has not had its entrance yet. What waits for it to come into view may have passed it by.
            if (el.classList.contains('game-row')) { el.dataset.revealed = '1'; continue; }
            for (const e of [el, ...el.querySelectorAll(ANIM_SEL)]) {
                if (e.matches(ANIM_SEL) && !e.classList.contains('animate-in')) _appendRevealObserver().observe(e);
            }
        }
        part.list._sight.laid = null;
    }

    // ---- the lists ----------------------------------------------------------------------
    function find() {
        search = false;
        for (const list of lists.keys()) if (!list.isConnected) lists.delete(list);
        const main = document.getElementById('main');
        if (!main) return;
        for (const [sel, item] of LISTS) {
            for (const list of main.querySelectorAll(sel)) {
                // A page that was kept comes back with its parts (dive.js).
                if (!lists.has(list)) lists.set(list, list._sight || (list._sight = { item, parts: [], end: null, width: 0, laid: null }));
            }
        }
    }
    // New whole rows make new parts. The last row never does: more may join it.
    function divide(list, rec) {
        if (rec.end === list.lastElementChild) return;
        rec.end = list.lastElementChild;
        rec.laid = null;
        const last = rec.parts[rec.parts.length - 1];
        let el = last ? last.items[last.items.length - 1].nextElementSibling : list.firstElementChild;
        let items = [], top = 0, row = 0;
        for (; el; el = el.nextElementSibling) {
            if (!el.classList.contains(rec.item)) continue;
            const y = el.offsetTop;
            if (!items.length) top = y;
            else if (y !== row && y - top >= PART) {
                const part = { list, items, room: null, at: null };
                items.forEach((i) => partOf.set(i, part));
                rec.parts.push(part);
                items = [];
                top = y;
            }
            row = y;
            items.push(el);
        }
    }
    function undo(rec) {
        rec.parts.forEach(putBack);
        rec.parts = [];
        rec.end = rec.laid = null;
        rec.spare = 0;
    }

    function update() {
        asked = false;
        if (held) return;
        if (search) find();
        const H = innerHeight, back = [], away = [];
        for (const [list, rec] of lists) {
            if (list.closest('.put-away')) continue;                            // it went with the list it is in
            if (!list.offsetWidth) { undo(rec); continue; }                     // the page's other view
            if (list.dataset.collapsing) continue;                              // captures.js takes cards out
            // Other columns, or cards taken out: it is divided anew, as soon as it is laid out.
            if (rec.width !== list.offsetWidth || !rec.parts.every((p) => p.items[0].isConnected && p.items[p.items.length - 1].isConnected)) {
                undo(rec);
                rec.width = list.offsetWidth;
            }
            divide(list, rec);
            for (const part of rec.parts) {
                const { top, bottom } = boxOf(part), far = Math.max(-bottom, top - H) / H;
                if (isAway(part)) { if (far < NEAR) back.push(part); }
                else if (far > FAR) away.push([far, rec, part]);
            }
        }
        back.forEach(putBack);
        if (!away.length) return;
        // Not while the page flies past: that is no time for what can wait.
        if (_scrollingFast()) { clearTimeout(later); later = setTimeout(look, 150); return; }
        const focus = document.activeElement, some = pageMoves() ? MOVING : RESTING;
        away.sort((a, b) => b[0] - a[0]);
        let n = 0;
        for (const [, rec, part] of away) {
            if (focus && focus !== document.body && part.items.some((el) => el.contains(focus))) continue;     // the keyboard is there
            if (n++ === some) { requestAnimationFrame(look); break; }     // the rest from the next frame on
            putAway(rec, part);
        }
    }

    // In the frame that moves the page, once it is there (__rowMutationQueue, _shell_main_close.html).
    // `anew`: there may be other lists.
    function look(anew) {
        if (anew === true) search = true;
        if (asked) return;
        asked = true;
        window.__rowMutationQueue.push(now);
    }
    function now() { if (asked) update(); }

    // ---- where things are ----------------------------------------------------------------
    function holder(el) {
        const item = el.closest('.put-away'), part = item && partOf.get(item);
        return part && part.room ? [part, item] : null;
    }
    function rect(el) {
        const h = holder(el);
        if (!h) return el.getBoundingClientRect();
        const room = h[0].room.getBoundingClientRect(), [y, height] = h[0].at.get(h[1]), top = room.top + y;
        return { top, bottom: top + height, height, left: room.left, right: room.right, width: room.width };
    }
    function show(el) { for (let h = el && holder(el); h; h = holder(el)) putBack(h[0]); }
    function all(root) { for (const [list, rec] of lists) if (root.contains(list)) rec.parts.forEach(putBack); }
    function laid(list) {
        const rec = lists.get(list), n = list.childElementCount;
        if (!rec) return list.children;
        if (!rec.laid || rec.n !== n) { rec.laid = [...list.children].filter((el) => !el.classList.contains('put-away')); rec.n = n; }
        return rec.laid;
    }

    // ---- when ------------------------------------------------------------------------------
    document.addEventListener('DOMContentLoaded', () => {
        const main = document.getElementById('main');
        if (main) new ResizeObserver(() => look(true)).observe(main);          // cards came, or something above them grew
        if (window.lenis) lenis.on('scroll', look);
        look(true);
    });
    window.addEventListener('scroll', look, { passive: true });
    window.addEventListener('resize', look, { passive: true });
    onSwapBatch(() => look(true));
    onPageLeave(() => { lists.clear(); search = true; held = false; });
    // The browser's own search finds only what is rendered: until the page changes, everything is.
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'F3' && !((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f')) return;
        held = true;
        all(document);
    }, true);

    return { look, now, rect, show, all, laid };
})();
