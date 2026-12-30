// === watch.js ===
// The flight recorder. The page notes its last steps; a worker keeps them, and writes them to
// the app's own log (data/logs/app.log, routers/diag.py) when something goes wrong:
//   stuck - the page has not answered for a while. The worker is a thread of its own and still can.
//   back  - it answers again, and how long that took
//   error - a script failed
//   slow  - frames that took far too long, with the scripts that filled them
//   felt  - what was clicked or scrolled was not answered smoothly: its frames, whoever held them up
//   busy  - for ten seconds the page had hardly a free moment: something piles up
// Nothing leaves this computer. Notes say what was clicked and which page came, never what was typed
// or the part of an address after "?".
// First in the bundle, so that it sees the others fail. Tests: tests/test_watch.py
// globals: Watch (note)

const Watch = (() => {
    const BEAT = 1000, STUCK = 5000;    // ms between signs of life, and without one until it counts as stuck
    const SLOW = 120;                   // ms a frame may take before it is written down
    const FELT = 1200, LONG = 5000;     // ms after a click that are looked at, and at most while it goes on (scrolling)
    const LATE = 25, LOST = 50;         // ms: a late frame, and how much they must have lost together to be written down
    const SPAN = 10, BUSY = 0.6;        // beats, and the share of them spent in long frames
    const path = (u) => { try { return new URL(u, location.href).pathname; } catch (_) { return '?'; } };

    // The worker. `beats`: time of the last sign of life; asleep: nobody looks, and Chrome slows the page's timers.
    function keeper(BEAT, STUCK) {
        const KEEP = 60, notes = [], out = [];
        let last = performance.now(), seen = last, asleep = false, stuck = 0, state = {}, url = '', sending = false;
        const entry = (kind, more) => ({ kind, at: new Date().toISOString(), ...state, ...more });
        async function send() {
            if (sending || !out.length) return;
            sending = true;
            // The server may be away just then: they wait, the oldest go first.
            try { if ((await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(out.slice(0, 20)) })).ok) out.splice(0, 20); } catch (_) { /* again later */ }
            sending = false;
        }
        self.onmessage = ({ data: [what, a, b] }) => {
            const now = performance.now();
            if (what === 'note') { notes.push([Math.round(a), b]); if (notes.length > KEEP) notes.shift(); return; }
            if (what === 'url') { url = a; return; }
            if (what === 'asleep') asleep = a;
            if (what === 'say') { out.push(entry(a, { ...b, notes: a === 'slow' || a === 'felt' ? undefined : notes.slice(-15) })); if (out.length > 100) out.shift(); }
            if (what === 'beat') state = a;
            last = now;
            if (stuck && what === 'beat') { out.push(entry('back', { after: Math.round(now - stuck) })); stuck = 0; }
        };
        setInterval(() => {
            const now = performance.now();
            if (now - seen > BEAT * 3) last = now;      // the computer slept, not the page
            seen = now;
            if (!stuck && !asleep && now - last > STUCK) {
                stuck = last;
                out.push(entry('stuck', { for: Math.round(now - last), notes: notes.slice() }));
            }
            send();
        }, BEAT);
    }

    // A frame that took too long, and on what: scripts before it, scripts in it (requestAnimationFrame), then
    // style, layout and paint. What is missing from the sum of a late frame was the graphics card's.
    // "(layout 40ms)" behind a script: it asked for a place or a size and had the page laid out for that.
    function slowFrame(f, warmup) {
        const end = f.startTime + f.duration, draw = f.renderStart || end, style = f.styleAndLayoutStart || end;
        const ms = (v) => Math.max(0, Math.round(v));
        return { ms: ms(f.duration), at: ms(f.startTime), warmup,
            before: ms(Math.min(draw, end) - f.startTime), inside: ms(style - draw), style: ms(end - style),
            scripts: f.scripts.slice().sort((a, b) => b.duration - a.duration).slice(0, 3).map((s) => `${s.sourceFunctionName || s.invoker || '?'} ${ms(s.duration)}ms`
                + (s.forcedStyleAndLayoutDuration >= 1 ? ` (layout ${ms(s.forcedStyleAndLayoutDuration)}ms)` : '')) };
    }

    let worker = null, slow = [], worst = 0, long = 0, quiet = 0;
    const spans = [];
    const by = new Map();       // script → ms in the frames of these beats
    const tell = (...m) => { if (worker) worker.postMessage(m); };
    // What the page is about to do: written down before, because a page that hangs in it cannot any more.
    function note(what) { tell('note', performance.now(), what); }
    // A frame the graphics card held up is in no script's time (slow): here the frames themselves are counted, only
    // for a moment after a hand did something. `well`: how often it went smoothly since the last one that did not.
    let hand = null, well = 0;
    function felt(did) {
        const now = performance.now();
        if (hand && hand.did === did && now - hand.from < LONG) { hand.till = now + FELT; return; }
        if (hand) told();
        const h = hand = { did, page: location.pathname, from: now, till: now + FELT, last: now, frames: 0, late: 0, longest: 0, lost: 0, warmup: false };
        requestAnimationFrame(function look(t) {
            if (hand !== h) return;
            const d = t - h.last;
            h.last = Math.max(h.last, t);
            h.frames++;
            if (d > LATE) { h.late++; h.lost += d - 1000 / 60; h.longest = Math.max(h.longest, d); h.warmup = h.warmup || (typeof Rehearse !== 'undefined' && Rehearse.playing()); }
            if (document.hidden) hand = null; else if (t > h.till) told(); else requestAnimationFrame(look);
        });
    }
    function told() {
        const { did, page, from, last, frames, late, longest, lost, warmup } = hand;
        hand = null;
        if (lost < LOST) { well++; return; }
        tell('say', 'felt', { did, on: page, late, frames, longest: Math.round(longest), lost: Math.round(lost), for: Math.round(last - from), warmup, well });
        well = 0;
    }
    const named = (el) => (el && el.closest ? ((n) => (n ? n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') + [...n.classList].slice(0, 2).map((c) => '.' + c).join('') : 'page'))(el.closest('a, button, tr, [onclick], [role], article')) : 'page');
    const error = (e) => { const x = e.error || e.reason || {}; tell('say', 'error', { text: String(x.message || e.message || x).slice(0, 300), stack: String(x.stack || '').replace(/\?[^\s:)]*/g, '').slice(0, 1500) }); };

    if (typeof window !== 'undefined' && typeof Worker !== 'undefined') try {
        worker = new Worker(URL.createObjectURL(new Blob([`(${keeper})(${BEAT},${STUCK})`], { type: 'text/javascript' })));
        worker.onerror = () => { worker = null; };
        tell('url', location.origin + '/api/diag');
        note('opened ' + location.pathname);
        window.addEventListener('error', error);
        window.addEventListener('unhandledrejection', error);
        for (const t of ['pointerdown', 'contextmenu']) window.addEventListener(t, (e) => { note(`${t} on ${named(e.target)}`); felt(`${t} on ${named(e.target)}`); }, { capture: true, passive: true });
        window.addEventListener('keydown', (e) => { if (e.key.length === 1 && !e.ctrlKey) return; note('key ' + (e.ctrlKey ? 'Ctrl+' : '') + e.key); if (!/^(Control|Shift|Alt|Meta)/.test(e.key)) felt('key ' + (e.ctrlKey ? 'Ctrl+' : '') + e.key); }, { capture: true, passive: true });
        window.addEventListener('wheel', () => felt('scrolling'), { capture: true, passive: true });
        window.addEventListener('popstate', () => note('back or forward to ' + location.pathname), true);
        document.addEventListener('visibilitychange', () => { note(document.hidden ? 'out of sight' : 'in sight'); tell('asleep', document.hidden); });
        document.addEventListener('htmx:beforeSwap', (e) => { const d = e.detail || {}; if (d.target && d.target.id === 'main') note('new page ' + path(d.requestConfig && d.requestConfig.path)); }, true);
        // Frames that took far too long, a few a beat, the worst first.
        if (typeof PerformanceObserver !== 'undefined' && (PerformanceObserver.supportedEntryTypes || []).includes('long-animation-frame')) {
            new PerformanceObserver((l) => l.getEntries().forEach((f) => {
                worst = Math.max(worst, f.duration);
                long += f.duration;
                f.scripts.forEach((s) => { const k = `${s.sourceFunctionName || '?'} (${s.invoker || s.invokerType})`.replace(/https?:\/\/[^/]+|\?[^\s)]*/g, ''); by.set(k, (by.get(k) || 0) + s.duration); });
                if (f.duration < SLOW || document.hidden) return;
                slow.push(slowFrame(f, typeof Rehearse !== 'undefined' && Rehearse.playing()));
            })).observe({ type: 'long-animation-frame', buffered: true });
        }
        setInterval(() => {
            const m = performance.memory;
            tell('beat', { page: location.pathname, open: Math.round(performance.now() / 1000), heap: m ? Math.round(m.usedJSHeapSize / 1048576) : undefined, worst: Math.round(worst) });
            worst = 0;
            spans.push(long);
            long = 0;
            if (spans.length > SPAN) spans.shift();
            const spent = spans.reduce((a, b) => a + b, 0);
            if (--quiet < 0 && !document.hidden && spans.length === SPAN && spent > SPAN * BEAT * BUSY) {
                quiet = 30;         // beats until it is said again
                tell('say', 'busy', { spent: Math.round(spent), of: SPAN * BEAT, nodes: document.getElementsByTagName('*').length, animations: document.getAnimations().length,
                    movers: window.glassMovers ? glassMovers.size : 0, scripts: [...by].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, ms]) => `${k} ${Math.round(ms)}ms`) });
            }
            if (spans.length === SPAN && !(quiet % SPAN)) by.clear();
            if (slow.length) tell('say', 'slow', { frames: slow.sort((a, b) => b.ms - a.ms).splice(0, 5) });
            slow = [];
        }, BEAT);
    } catch (_) { worker = null; }
    return { note };
})();
