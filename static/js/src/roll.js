// === roll.js ===
// A number whose digits turn to their new value like drums: up when it grew, down when it shrank.
// Digits it no longer has turn to nothing and close up, new ones open. Changed again while they
// turn, they go on from where they are.
//
// For numbers that change before your eyes: counts after a filter, "3 selected", "Updating 3/40"
// (all of morph.js's labels), the topbar's requests, the calendar's totals; and stat tiles as they
// come in. Not for what follows the pointer: that has to be readable at once.
// At rest it is plain text again: the drums are only there while they turn.
// Tests run the real motion (tests/test_unfold.py).
// globals: Roll (to, arrive, read, play)

const Roll = (() => {
    const K = 110, Z = 0.78;        // softer than a rise: up to nine digits pass by
    const LATER = 45;               // ms each column starts after the one on its right
    const NUMBER = /\d[\d,]*/g;
    const live = new WeakMap();     // element → [{ text, cols }] of the numbers in it, columns from the right

    const mod = (n) => ((n % 10) + 10) % 10;
    const digitsOf = (text) => text.replace(/,/g, '').split('').reverse().map(Number);
    const valueOf = (text) => Number(text.replace(/,/g, ''));
    const span = (cls, text) => { const s = document.createElement('span'); s.className = cls; s.textContent = text; return s; };
    const resting = (text) => ({ text, cols: digitsOf(text).map((d) => ({ turn: [d, 0], room: [1, 0] })) });

    // The numbers in `el` as they are now, and how fast they turn: asked before its text is changed.
    function read(el) {
        const now = live.get(el);
        if (!now) return (el.textContent.match(NUMBER) || []).map(resting);
        return now.map((n) => (n.rest ? resting(n.text) : { text: n.text, moving: true,
            cols: n.cols.map((c) => ({ turn: Hover.now(c.turn), room: c.room ? Hover.now(c.room) : [1, 0] })) }));
    }

    // Where a column stands is a digit that is never wrapped (12.4 is on its way from 2 to 3), so it
    // can turn past 9 either way. The nearest place, that way round, where it shows `digit`:
    function place(at, digit, up) {
        const from = up ? Math.ceil(at - 0.001) : Math.floor(at + 0.001);
        return up ? from + mod(digit - from) : from - mod(from - digit);
    }
    // One spring on its way, that can be asked where it is (Hover.now).
    function motion([x, v], to, z, near, late, el, frame) {
        const { xs, vs } = Hover.curve(x, v, to, z, near, K);
        return { to, xs, vs, anim: el.animate(xs.map(frame), { duration: Math.max(1, (xs.length - 1) * 1000 / 60), delay: late, fill: 'both' }) };
    }

    // `there`: it stays. `holds`: the digit that keeps its place and its line, so nothing shifts at the end.
    function column(was, to, there, holds, late, still) {
        const { turn } = was, room = still ? [1, 0] : was.room;
        const { xs } = Hover.curve(...turn, to, Z, 0.01, K), hi = Math.ceil(Math.max(...xs)), lo = Math.floor(Math.min(...xs));
        const el = span('roll-col', holds), strip = span('roll-strip', '');
        for (let d = lo; d <= hi; d++) strip.appendChild(span('', mod(d)));
        el.appendChild(strip);
        return { el, run(comma) {
            const opens = room[0] !== 1 || !there, parts = opens ? [el, comma].filter(Boolean) : [];
            const rooms = parts.map((e) => [e, e.getBoundingClientRect().width]).map(([e, w]) => {
                e.classList.add('roll-opens');
                return motion(room, there ? 1 : 0, 1, 0.01, 0, e,
                    (s) => ({ width: (Math.max(0, s) * w).toFixed(2) + 'px', opacity: Math.min(1, Math.max(0, s)).toFixed(3) }));
            });
            return { room: rooms[0], rooms, turn: motion(turn, to, Z, 0.01, late, strip,
                (x) => ({ transform: `translateY(${((lo - x) * 100 / (hi - lo + 1)).toFixed(3)}%)` })) };
        } };
    }

    // The drums for one number in place of its text. `still`: its width is somebody else's (morph.js).
    function reel(was, text, still) {
        const up = valueOf(text) > valueOf(was.text) || (was.moving && valueOf(text) === valueOf(was.text) && was.cols[0].turn[1] >= 0);
        const next = digitsOf(text), grouped = /,/.test(text) || (!still && /,/.test(was.text)), cols = [];
        for (let i = 0; i < (still ? next.length : Math.max(next.length, was.cols.length)); i++) {
            const from = was.cols[i] || { turn: [0, 0], room: [0, 0] }, there = i < next.length;
            cols.push(column(from, place(from.turn[0], next[i] ?? 0, up), there, there ? next[i] : mod(Math.round(from.turn[0])), was.moving ? 0 : i * LATER, still));
        }
        const el = span('roll', '');
        el.setAttribute('role', 'img');         // read out as one number
        el.setAttribute('aria-label', text);
        const commas = cols.map((c, i) => (grouped && i && i % 3 === 0 ? span('roll-comma', ',') : null));   // each goes with the digit before it
        for (let i = cols.length - 1; i >= 0; i--) el.append(...[cols[i].el, commas[i]].filter(Boolean));
        return { el, run: () => cols.map((c, i) => c.run(commas[i])) };
    }

    // `el` has its new text; its numbers turn to it from `before` (read).
    function play(el, before, { still = false } = {}) {
        live.delete(el);
        if (LiquidMotion.reduced() || !before.length) return;
        const texts = [], walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), all = [], reels = [], lines = [];
        while (walk.nextNode()) texts.push(walk.currentNode);
        for (const node of texts) {
            const parts = [];
            let end = 0;
            for (const m of node.data.matchAll(NUMBER)) {
                const was = before[all.length];
                if (!was || (was.text === m[0] && !was.moving)) { all.push({ text: m[0], rest: true }); continue; }
                const r = reel(was, m[0], still);
                parts.push(node.data.slice(end, m.index), r.el);
                end = m.index + m[0].length;
                const n = { text: m[0] };
                all.push(n);
                reels.push([n, r]);
            }
            if (!parts.length) continue;
            // One element for the lot: in a flex row each would be an item of its own, with a gap.
            const line = document.createElement('span');
            line.append(...parts, node.data.slice(end));
            node.replaceWith(line);
            lines.push([line, node]);
        }
        if (!reels.length) return;
        for (const [n, r] of reels) n.cols = r.run();
        live.set(el, all);
        Promise.all(reels.flatMap(([n]) => n.cols.flatMap((c) => [c.turn, ...c.rooms])).map((m) => m.anim.finished)).then(() => {
            if (live.get(el) !== all) return;
            live.delete(el);
            for (const [line, node] of lines) line.replaceWith(node);
        }, () => {});       // its page has gone
    }

    // New text for `el`.
    function to(el, text) {
        const before = read(el);
        el.textContent = text;
        play(el, before);
    }
    // A number that comes in turns up to itself. Not one that is turning: its text is drums then, "0123456789",
    // which would get drums of their own. Three at once made 5000 animations of two numbers.
    function arrive(el) {
        if (live.has(el)) return;
        play(el, (el.textContent.match(NUMBER) || []).map((t) => resting(t.replace(/\d/g, '0'))));
    }

    return { to, arrive, read, play };
})();
