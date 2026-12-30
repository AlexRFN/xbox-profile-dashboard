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
// What is away is also left alone by everyone who watches cards (watch): the glass, the entrances and the pictures
// had each of them looked at in every frame, and took one that was put away for one that had changed.
//
// Pages that don't grow (the profile, friends, a game) cost the same wherever they are scrolled to, and are
// left alone.
// globals: Sight (look, now, rect, show, all, laid)
// depends on: utils.js (onSwapBatch, onPageLeave), animations.js (_scrollingFast, unwatchReveal), infinite.js
// (_appendRevealObserver), blurhash.js (watchBlurhash), glass-webgpu.js (glassSight)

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
    const SOON = 1.3;               // screens: from here on a part is back at once. Further off one a frame comes, or a turn
                                    // of the wheel brought six of them into one frame.
    const RESTING = 4;              // parts put away in one frame, once the page is still: the browser has to lay it out for that.
    const MANY = 60;                // parts there (three times what is needed) before one also goes while the page moves
    const DRIFT = 120;              // px a list may change its size before its parts are measured again: it does with every
                                    // card that is filled in, by a fraction of one

    const lists = new Map();        // list → { item, parts, end, width, laid, spots }, of the page that is there
    const partOf = new WeakMap();   // item → its part, { list, items, room, at, spare }
    let search = true, asked = false, held = false, later = 0;

    const isAway = (part) => !!part.room;
    const boxOf = (part) => {
        if (part.room) return part.room.getBoundingClientRect();
        const { top } = part.items[0].getBoundingClientRect(), { bottom } = part.items[part.items.length - 1].getBoundingClientRect();
        return { top, bottom };
    };

    // Where the parts of a list are, from its top. Measured when the list has changed its size, and then only the list
    // itself is asked where it is: a hundred parts were asked in every frame.
    const sized = new ResizeObserver((entries) => {
        for (const { target, contentRect } of entries) {
            const rec = target._sight;
            if (rec && Math.abs(contentRect.height - rec.tall) > DRIFT) { rec.spots = null; rec.tall = contentRect.height; }
        }
        look();
    });
    function spotsOf(rec, from) {
        return rec.spots || (rec.spots = rec.parts.map((part) => { const b = boxOf(part); return [b.top - from, b.bottom - from]; }));
    }

    // Everyone who watches single cards.
    function watch(items, on) {
        if (window.glassSight) glassSight(items, on);
        for (const item of items) {
            watchBlurhash(item, on);
            if (item.classList.contains('game-row')) { if (on) item.dataset.revealed = '1'; continue; }
            for (const el of [item, ...item.querySelectorAll(ANIM_SEL)]) {
                if (!el.matches(ANIM_SEL) || el.classList.contains('animate-in')) continue;
                // It has not had its entrance yet. What waits for it to come into view may have passed it by.
                if (on) _appendRevealObserver().observe(el); else unwatchReveal(el);
            }
        }
    }

    // ---- away and back ----------------------------------------------------------------
    // Some parts at once: all is read, then all changed, then looked at once. One after the other the browser laid the
    // page out for each.
    function putAway(some) {
        const after = (part) => part.items[part.items.length - 1].nextElementSibling, topOf = (el) => el.getBoundingClientRect().top;
        const plan = some.map(({ rec, part }) => {
            const { list, items } = part, first = topOf(items[0]);
            part.at = new Map(items.map((el) => { const b = el.getBoundingClientRect(); return [el, [b.top - first, el.offsetHeight]]; }));
            return { rec, part, was: topOf(after(part)) - topOf(list), steps: after(part).offsetTop - items[0].offsetTop };
        });
        for (const p of plan) {
            const { rec, part } = p, tall = p.tall = p.steps - (rec.spare || 0);
            const { list, items } = part, room = part.room = document.createElement(list.tagName === 'TBODY' ? 'tr' : 'div');
            room.className = 'sight-room';
            room.setAttribute('aria-hidden', 'true');
            room.style.height = tall + 'px';
            items[0].before(room);
            for (const el of items) el.classList.add('put-away');
            watch(items, false);
            rec.laid = null;
        }
        // What follows stays where it is, to a fraction of a pixel: gaps and margins differ from list to list. What is put
        // right further up in a list moves what is below it.
        const moved = new Map(), off = plan.map(({ part, was }) => was - (topOf(after(part)) - topOf(part.list)));
        plan.map((p, i) => [p, off[i]]).sort(([a], [b]) => a.was - b.was).forEach(([{ rec, part, tall, steps }, by]) => {
            by -= moved.get(part.list) || 0;
            if (Math.abs(by) <= 0.02) return;
            moved.set(part.list, (moved.get(part.list) || 0) + by);
            part.room.style.height = (tall + by) + 'px';
            rec.spare = steps - Math.round(tall + by);      // the gap that is in it once too often
        });
    }
    function putBack(part) {
        if (!part.room) return;
        part.room.remove();
        part.room = part.at = null;
        for (const el of part.items) el.classList.remove('put-away');
        watch(part.items, true);
        part.list._sight.laid = null;
    }

    // ---- the lists ----------------------------------------------------------------------
    function find() {
        search = false;
        for (const list of lists.keys()) if (!list.isConnected) { lists.delete(list); sized.unobserve(list); }
        const main = document.getElementById('main');
        if (!main) return;
        for (const [sel, item] of LISTS) {
            for (const list of main.querySelectorAll(sel)) {
                // A page that was kept comes back with its parts (dive.js).
                if (lists.has(list)) continue;
                lists.set(list, list._sight || (list._sight = { item, parts: [], end: null, width: 0, laid: null, spots: null, tall: 0 }));
                sized.observe(list);
            }
        }
    }
    // New whole rows make new parts. The last row never does: more may join it.
    function divide(list, rec) {
        if (rec.end === list.lastElementChild) return;
        rec.end = list.lastElementChild;
        rec.laid = rec.spots = null;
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
        rec.end = rec.laid = rec.spots = null;
        rec.spare = 0;
    }

    function update() {
        asked = false;
        if (held) return;
        if (search) find();
        const H = innerHeight, back = [], away = [];
        let there = 0;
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
            const from = list.getBoundingClientRect().top, spots = spotsOf(rec, from);
            for (let i = 0; i < rec.parts.length; i++) {
                const part = rec.parts[i], far = Math.max(-from - spots[i][1], from + spots[i][0] - H) / H;
                if (isAway(part)) { if (far < NEAR) back.push([far, part]); continue; }
                there++;
                if (far > FAR) away.push({ far, rec, part });
            }
        }
        // The nearest first; what is not needed soon comes one by one.
        back.sort((a, b) => a[0] - b[0]);
        let n = 0;
        for (const [far, part] of back) {
            if (far > SOON && n) { requestAnimationFrame(look); break; }
            putBack(part);
            n++;
        }
        if (!away.length) return;
        // Not while the page moves: that is no time for what can wait.
        const moving = _scrollingFast() || pageMoves();
        if (moving && (there < MANY || n || _scrollingFast())) { clearTimeout(later); later = setTimeout(look, 150); return; }
        const focus = document.activeElement;
        const some = away.filter(({ part }) => !focus || focus === document.body || !part.items.some((el) => el.contains(focus)))      // the keyboard is there
            .sort((a, b) => b.far - a.far);
        if (!some.length) return;
        putAway(some.slice(0, moving ? 1 : RESTING));
        if (some.length > RESTING) requestAnimationFrame(look);      // the rest from the next frame on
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
    onPageLeave(() => { lists.clear(); sized.disconnect(); search = true; held = false; });
    // The browser's own search finds only what is rendered: until the page changes, everything is.
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'F3' && !((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f')) return;
        held = true;
        all(document);
    }, true);

    return { look, now, rect, show, all, laid };
})();
