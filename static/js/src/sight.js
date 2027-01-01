// === sight.js ===
// What gets rendered: only what can be seen, and a little around it.
//
// Lists only ever grow (infinite.js), and the browser goes over every card there is in every frame it
// draws. `content-visibility` spares it what is IN a card far away, never the card: a thousand of them
// made a frame of scrolling three times the work of the first screenful. So whole rows far from the
// window are put away: taken out of the page, and one empty element as tall as they were holds their place. (Until
// 2027 they were only hidden. The browser went past every one of them whenever something in sight changed.)
// They are back long before they come into view, in the very frame the page has moved.
//
// Who looks for cards that may be away, or asks where one is, has to ask here:
//   every(root, sel)  all that match, in order: querySelectorAll finds only those in the page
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
// globals: Sight (look, now, rect, show, all, every, laid)
// depends on: utils.js (onSwapBatch, onPageLeave), animations.js (_scrollSpeed, unwatchReveal), infinite.js
// (_appendRevealObserver), blurhash.js (watchBlurhash), glass-webgpu.js (glassSight), dive.js (holdHeights)

const Sight = (() => {
    // Every list that grows, and what it is made of. The outer one first.
    const LISTS = [
        ['#game-table-body', 'game-row'],
        ['#library-grid-wrap', 'lib-grid-card'],
        ['.ach-grid', 'ach-grid-card ach-group'],
        ['.ach-rows', 'ach-row'],
        ['#timeline', 'timeline-month'],
        ['.timeline-month', 'tl-day'],
        ['#captures-by-game-wrap', 'captures-game-group'],
        ['#captures-grid', 'captures-month'],
        ['.captures-grid, .captures-preview-grid', 'capture-card captures-run'],
    ];
    // Screens above and below: what is nearer is there, what is further goes. The browser fills a card in at 1.5: one that
    // came back after that did both in one frame, and a fling had its longest frames there. And no further out than it has
    // to be: at 2.2 and 2.9 every frame of a scroll was a quarter more work among the captures and the achievements.
    const NEAR = 1.6, FAR = 2;
    const PART = 300;               // px: the least that comes and goes together. 700 at once was a late frame.
    const SOON = 1.3;               // screens: from here on a part is back at once. Further off one a frame comes, or a turn
                                    // of the wheel brought six of them into one frame.
    const MANY = 60;                // parts there (three times what is needed) before one also goes while the page moves
    const DRIFT = 120;              // px a list may change its size before its parts are measured again: it does with every
                                    // card that is filled in, by a fraction of one

    const ANY = LISTS.map(([sel]) => sel).join(', ');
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
            if (rec && contentRect.height && Math.abs(contentRect.height - rec.tall) > DRIFT) { rec.spots = null; rec.tall = contentRect.height; }
        }
        look();
    });
    function spotsOf(rec, from) {
        return rec.spots || (rec.spots = rec.parts.map((part) => { const b = boxOf(part); return [b.top - from, b.bottom - from]; }));
    }

    // Everyone who watches single cards.
    function watch(items, on) {
        // A month comes back with days in it that stay away.
        // (Not a game's pane of achievements: it is one piece of glass, and nothing on its rows is watched.)
        if (on) items = items.flatMap((item) => (!item.matches('.ach-group') && item.querySelector('.put-away') ? [...item.querySelectorAll('.timeline-month-header, .captures-game-header, .tl-day:not(.put-away), .captures-run:not(.put-away), .capture-card:not(.put-away)')] : [item]));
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
    // One after the other, and the same element is looked at before and after: with several at once a row that was still
    // sliding in was compared with a room, which never does. Rooms came out 42px wrong, and the page jumped as rows came back.
    function putAway(rec, part) {
        const { list, items } = part, next = items[items.length - 1].nextElementSibling, topOf = (el) => el.getBoundingClientRect().top;
        const was = topOf(next) - topOf(list), first = topOf(items[0]), whole = next.offsetTop - items[0].offsetTop, exact = topOf(next) - first;
        // To the fraction, or it is corrected below and the list laid out once more. Not if one of the two is just sliding in.
        const steps = Math.abs(exact - whole) < 1 ? exact : whole, tall = steps - (rec.spare || 0);
        part.at = new Map(items.map((el) => {
            const b = el.getBoundingClientRect(), y = el.offsetTop - items[0].offsetTop;
            return [el, [Math.abs(b.top - first - y) > 1 ? y : b.top - first, el.offsetHeight]];      // or it is just sliding in
        }));
        Dive.holdHeights(items, true);
        const room = part.room = document.createElement(list.tagName === 'TBODY' ? 'tr' : 'div');
        room.className = 'sight-room';
        room.setAttribute('aria-hidden', 'true');
        room.style.height = tall + 'px';
        items[0].before(room);
        room._items = items;
        watch(items, false);
        // Out of the page, not only hidden: the browser went past every hidden card whenever one in sight changed. With
        // 3,000 rows of the Library a moving pointer cost seven times as much. The class says to everybody what it is.
        for (const el of items) { el.classList.add('put-away'); el.remove(); }
        rec.count += 1 - items.length;
        rec.laid = null;
        // What follows stays where it is, to a fraction of a pixel: gaps and margins differ from list to list.
        const off = was - (topOf(next) - topOf(list));
        if (Math.abs(off) <= 0.02) return;
        room.style.height = (tall + off) + 'px';
        rec.spare = steps - (tall + off);      // the gap that is in it once too often
    }
    function putBack(part) {
        if (!part.room) return;
        const { room, items, list } = part;
        part.room = part.at = null;
        if (!room.parentNode) return;       // the list has been replaced: nobody waits for them
        for (const el of items) el.classList.remove('put-away');
        room.replaceWith(...items);
        list._sight.count += items.length - 1;
        watch(items, true);
        list._sight.laid = null;
        if (items.some((el) => el.matches(ANY) || el.querySelector(ANY))) search = true;       // a month is a list too, of its days
    }

    // ---- the lists ----------------------------------------------------------------------
    function find() {
        search = false;
        for (const list of lists.keys()) if (!list.isConnected || list.closest('.page-past')) { lists.delete(list); sized.unobserve(list); }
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
        // (Behind the last one there may be a <template> with the rest, which stays the last: infinite.js.)
        const end = list.lastElementChild?.localName === 'template' ? list.lastElementChild.previousElementSibling : list.lastElementChild;
        if (rec.end === end) return;
        rec.end = end;
        rec.laid = rec.spots = null;
        const last = rec.parts[rec.parts.length - 1];
        let el = last ? (last.room || last.items[last.items.length - 1]).nextElementSibling : list.firstElementChild;
        let items = [], top = 0, row = 0;
        for (; el; el = el.nextElementSibling) {
            if (!rec.item.split(' ').some((c) => el.classList.contains(c))) continue;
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
        const searched = search;
        if (search) find();
        const H = innerHeight, back = [], away = [];
        let there = 0;
        for (const [list, rec] of lists) {
            if (list.closest('.put-away')) continue;                            // it went with the list it is in
            if (!list.offsetWidth) continue;                                    // the page's other view: it stays divided. All of it was put back,
                                                                                // laid out and put away again at every switch
            if (list.dataset.collapsing) continue;                              // captures.js takes cards out
            // Other columns, or cards taken out: it is divided anew, as soon as it is laid out.
            const count = list.childElementCount, changed = searched || count !== rec.count;       // or nobody has to look
            rec.count = count;
            if (rec.width !== list.offsetWidth || changed && !rec.parts.every((p) => (p.room || p.items[0]).isConnected && (p.room || p.items[p.items.length - 1]).isConnected)) {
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
        if (search) { asked = true; now(); return; }        // a month is back: its days too, in this very frame
        if (!away.length) return;
        // Not while the page moves: that is no time for what can wait.
        const flies = _scrollSpeed() > _REVEAL_FAST_SCROLL_V;       // (a leap is over at once: _scrollingFast)
        if ((flies || pageMoves()) && (there < MANY || n || flies)) { clearTimeout(later); later = setTimeout(look, 150); return; }
        const focus = document.activeElement;
        const some = away.filter(({ part }) => !focus || focus === document.body || !part.items.some((el) => el.contains(focus)))      // the keyboard is there
            .sort((a, b) => b.far - a.far);
        if (!some.length) return;
        // The browser lays the list out for each: as many as fit into 3ms of a frame. One a frame took 8s after 2,500 rows.
        const until = performance.now() + 3;
        let gone = 0;
        do putAway(some[gone].rec, some[gone].part); while (++gone < some.length && performance.now() < until);
        if (gone < some.length) requestAnimationFrame(look);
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
        // In something that is away itself (a day, in its month): where that is.
        if (h[0].room.closest('.put-away')) return rect(h[0].room);
        const room = h[0].room.getBoundingClientRect(), [y, height] = h[0].at.get(h[1]), top = room.top + y;
        return { top, bottom: top + height, height, left: room.left, right: room.right, width: room.width };
    }
    function show(el) { for (let h = el && holder(el); h; h = holder(el)) putBack(h[0]); }
    function all(root) {
        for (let more = true; more;) {
            more = false;
            for (const [list, rec] of lists) if (root.contains(list)) for (const part of rec.parts) if (part.room) { putBack(part); more = true; }
            if (search) find();
        }
    }
    // All that match, those that are away as well, in their order: querySelectorAll finds only what is in the page.
    function every(root, sel) {
        return [...root.querySelectorAll(`:is(${sel}), .sight-room`)].flatMap((el) => (el._items
            ? el._items.flatMap((item) => [...(item.matches(sel) ? [item] : []), ...every(item, sel)]) : [el]));
    }
    function laid(list) {
        const rec = lists.get(list), n = list.childElementCount;
        if (!rec) return list.children;
        if (!rec.laid || rec.n !== n) { rec.laid = [...list.children].filter((el) => !el.classList.contains('put-away')); rec.n = n; }
        return rec.laid;
    }

    // ---- when ------------------------------------------------------------------------------
    document.addEventListener('DOMContentLoaded', () => {
        const grown = new ResizeObserver(() => look());             // cards came, or something above them grew
        onNewMain((main) => { grown.disconnect(); grown.observe(main); search = true; });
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
        takeAllRest();
        all(document);
    }, true);

    return { look, now, rect, show, all, every, laid };
})();
