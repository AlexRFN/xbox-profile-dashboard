// Runs inside every page scripts/smoothness.py visits. Counts work, not milliseconds:
// the same code always starts the same animations, on any computer, however busy.
(() => {
    const NEAR = 120;       // px outside the window that still counts as in sight
    const ANIM = '.anim-blur-rise, .anim-blur-scale, .anim-slide-blur, .anim-drop, .anim-pop';
    let seen, started, unseen, frames, last = 0, tick = 0;
    const errors = [], covers = {};
    const reset = () => { seen = new WeakSet(document.getAnimations ? document.getAnimations() : []); started = 0; unseen = {}; frames = []; };

    // The tour must never change anything: writes and syncs get a made-up answer.
    const realFetch = window.fetch;
    window.fetch = (url, opts) => ((opts && opts.method) || 'GET').toUpperCase() !== 'GET' || /\/api\/(sync|friends)/.test(String(url && url.url || url))
        ? Promise.resolve(new Response('{"success":true}', { status: 200, headers: { 'Content-Type': 'application/json' } }))
        : realFetch(url, opts);
    addEventListener('error', (e) => { if (e.message) errors.push(e.message); });

    // Frames the page asks for, and who asked: a page at rest asks for none. This probe's own don't count.
    const realFrame = window.requestAnimationFrame.bind(window);
    let asking = null;
    window.requestAnimationFrame = (f) => {
        if (asking) {
            const who = (new Error().stack || '').split('\n').slice(2, 4)
                .map((l) => l.trim().replace(/^at /, '').replace(/https?:\/\/[^/]+\/(static\/js\/)?|\?v=\w+/g, '')).join(' < ');
            asking[who] = (asking[who] || 0) + 1;
        }
        return realFrame(f);
    };

    const inSight = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.bottom > -NEAR && r.top < innerHeight + NEAR && r.right > -NEAR && r.left < innerWidth + NEAR;
    };
    const nameOf = (a) => {
        const t = a.effect.target;
        const cls = (t.getAttribute('class') || '').split(/\s+/).find((c) => c && !/^(anim-|animate-in|reveal-)/.test(c));
        return (cls ? '.' + cls : t.tagName.toLowerCase()) + (a.effect.pseudoElement || '') + ' ' + (a.transitionProperty || a.animationName || 'script');
    };
    const shown = (el) => { let o = 1; for (let n = el; n; n = n.parentElement) o *= +getComputedStyle(n).opacity; return o; };

    // Something nobody can see that takes the pointer: a click there is lost. Only when it
    // stays that way: an overlay fading in is invisible for a frame or two, rightly.
    const POINTS = [[0.5, 0.04], [0.25, 0.35], [0.5, 0.6], [0.8, 0.5], [0.7, 0.85]];
    let covering = {};      // id → looks in a row
    function lookForCovers() {
        const now = new Set();
        for (const [x, y] of POINTS) {
            const top = document.elementFromPoint(x * innerWidth, y * innerHeight);
            if (top && !top.closest('main') && shown(top) < 0.05) {
                const id = top.id ? '#' + top.id : '.' + (top.getAttribute('class') || top.tagName).split(' ')[0];
                now.add(id);
            }
        }
        covering = Object.fromEntries([...now].map((id) => [id, (covering[id] || 0) + 1]));
        for (const id of now) if (covering[id] >= 3) covers[id] = Math.max(covers[id] || 0, covering[id]);
    }

    function frame(t) {
        if (last) frames.push(t - last);
        last = t;
        for (const a of document.getAnimations()) {
            if (seen.has(a) || !a.effect || !a.effect.target) continue;
            seen.add(a);
            started++;
            if (!inSight(a.effect.target)) { const n = nameOf(a); unseen[n] = (unseen[n] || 0) + 1; }
        }
        if (++tick % 4 === 0) lookForCovers();
        realFrame(frame);
    }

    window.__smooth = {
        reset,
        now: () => ({
            started,
            unseen,
            running: document.getAnimations().filter((a) => a.playState === 'running').length,
            late: frames.filter((d) => d > 25).length,
            longest: Math.round(Math.max(0, ...frames)),
            frames: frames.map((d) => +d.toFixed(2)),
        }),
        // Once things have settled.
        rest: () => ({
            blank: [...document.querySelectorAll('main :is(' + ANIM + ')')].filter((el) => {
                if (el.matches('.pours, .poured')) return false;     // it has become its menu (pour.js)
                if (el.closest('[data-rehearsal]')) return false;    // unseen on purpose (rehearse.js)
                // Where it will stand: a row that waits below the table's edge is moved up while it does.
                const r = el.getBoundingClientRect(), moved = new DOMMatrix(getComputedStyle(el).transform).m42, top = r.top - moved;
                // One that leaves at the top is out before it is under the table's head (animations.js initEdgeScale).
                if (el.matches('.game-row') && r.bottom - moved <= _scrollRevealTopExit) return false;
                return r.height && top < innerHeight - 60 && r.bottom > 90 && el.checkVisibility() && shown(el) < 0.5;
            }).map((el) => (el.getAttribute('class') || el.tagName).slice(0, 60)),
            endless: document.getAnimations().filter((a) => a.playState === 'running' && a.effect.getComputedTiming().iterations === Infinity && !a.effect.target.closest('[data-rehearsal]') && inSight(a.effect.target)).map(nameOf),
            glass: [...document.querySelectorAll('body *')].filter((el) => {
                const f = getComputedStyle(el).backdropFilter;
                return f && f !== 'none' && el.checkVisibility({ visibilityProperty: true }) && inSight(el);
            }).length,
            // Cards of long lists that are rendered though they are screens away (sight.js).
            far: [...document.querySelectorAll('main :is(.game-row, .lib-grid-card, .ach-grid-card, .tl-card, .capture-card, .ach-row)')].filter((el) => {
                if (!el.offsetWidth) return false;
                const r = el.getBoundingClientRect();
                return r.bottom < -4 * innerHeight || r.top > 5 * innerHeight;
            }).length,
            // Where cards were taken out (sight.js) there is an empty room. Nobody may ever see one.
            holes: [...document.querySelectorAll('.sight-room')].filter((el) => {
                const r = el.getBoundingClientRect();
                return r.height && r.top < innerHeight && r.bottom > 0;
            }).map((el) => {
                const r = el.getBoundingClientRect(), list = el.parentElement;
                return `${list.id || list.className.split(' ')[0]} ${Math.round(r.top)} to ${Math.round(r.bottom)}`;
            }),
            elements: document.getElementsByTagName('*').length,
        }),
        faults: () => ({ errors, covers }),
        // One second of doing nothing: the frames that were drawn, and the ones the page asked for.
        second: () => new Promise((done) => {
            const from = tick;
            asking = {};
            setTimeout(() => { const asked = asking; asking = null; done({ drawn: tick - from, asked }); }, 1000);
        }),
    };
    reset();
    realFrame(frame);
})();
