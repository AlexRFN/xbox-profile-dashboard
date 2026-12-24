// === rehearse.js ===
// The first time an effect is drawn after the browser starts, the GPU driver builds it
// on the spot and holds that frame 60-150ms: the first click on any button, the first
// filter menu, calendar, toast or screenshot viewer hitched, every later one did not.
// So each is drawn once at an opacity nobody can see, one at a time, while nothing on
// the page is moving. Ctrl+K has its own (cmd-palette.js _cmdRehearse).
// globals: Rehearse (schedule, playing, done)

const Rehearse = (() => {
    const QUIET = 600;          // ms without input before one may start
    const HOLD = 140;           // ms on screen: a few frames, also when they are long
    const UNSEEN = '0.004';     // drawn, but below one 8-bit level; 0 is skipped
    const INPUT = ['pointermove', 'pointerdown', 'keydown', 'wheel', 'scroll', 'touchstart'];
    const done = new Set();
    let timer = 0, last = 0, stop = null;

    // A stage nobody can see, for a stand-in that plays the real thing's motion: glass
    // being scaled is a different job for the GPU than glass at rest.
    function stage(html, act) {
        const box = document.createElement('div');
        box.setAttribute('aria-hidden', 'true');
        box.inert = true;
        box.style.cssText = `position:fixed;inset:0;z-index:99;pointer-events:none;opacity:${UNSEEN}`;
        box.innerHTML = html;
        document.body.appendChild(box);
        const el = box.firstElementChild, undo = act(el);
        return () => { if (undo) undo(); box.remove(); };
    }
    function glass(el, preset) {
        const lens = LiquidGlass.attach(el, preset);
        return lens && { lens, off: () => lens.destroy() };
    }

    // `hold`: ms on stage when it has a motion to play.
    const ACTS = [
        // A game's art behind a card (glass-core.js createBackdropManager)
        { name: 'art', here: 'html.glass-refract', play: () => { if (window.rehearseCardArt) window.rehearseCardArt(); return () => {}; } },
        // The touch light and sink of the first click anywhere
        { name: 'press', here: 'body', hold: 480, play: () => stage(
            '<button type="button" class="outline" style="position:absolute;left:30vw;top:30vh">Select</button>',
            (el) => { Press.tap(el); return () => Press.cancel(el); }) },
        // Filter menus, calendars
        { name: 'panel', here: '.filters-inline, .date-field, .calendar-dropdown', hold: 520, play: () => stage(
            '<div class="fmenu is-opening" data-liquid="panel" style="position:absolute;left:30vw;top:30vh;width:240px;height:300px"><div class="fmenu-item">Any</div></div>',
            (el) => glass(el, 'panel')?.off) },
        { name: 'viewer', here: '#lightbox', play() {
            const lb = document.getElementById('lightbox');
            lb.classList.add('is-rehearsing');
            return () => lb.classList.remove('is-rehearsing');
        } },
        // The captures selection bar itself
        { name: 'select', here: '#captures-select-bar:not(.is-open)', hold: 520, play() {
            const bar = document.getElementById('captures-select-bar');
            bar.style.setProperty('opacity', UNSEEN, 'important');
            bar.style.setProperty('pointer-events', 'none', 'important');
            bar.classList.add('is-open');
            return () => {
                bar.classList.remove('is-open');
                const show = () => { bar.style.removeProperty('opacity'); bar.style.removeProperty('pointer-events'); };
                // Input ended it: the click may be opening the bar right now.
                if (performance.now() - last < 50) show(); else setTimeout(show, 260);   // its exit
            };
        } },
        // The sliding drop of the tabs and other pick-one controls. Lifting takes its
        // blur down to 0.3px (segmented.js), through two sizes with a GPU program of their
        // own: 140 and 300ms to build, on whichever frame first needed them.
        { name: 'lens', here: '.xbox-nav', hold: 460, play: () => stage(
            '<div style="position:absolute;left:30vw;top:30vh;width:90px;height:34px;border-radius:17px"></div>',
            (el) => {
                const g = glass(el, 'lens');
                if (!g) return null;
                const base = LiquidGlass.PRESETS.lens, clear = Object.assign({}, base, { blur: 0.3, rimBlur: 0.3 });
                const at = [0.2, 0.55, 1];
                g.lens.setLifted(true);
                const step = () => { g.lens.blendLook(base, clear, at.shift()); };
                step();
                const t = setInterval(() => { if (at.length) step(); }, 110);
                return () => { clearInterval(t); g.off(); };
            }) },
        // A button changing its text (morph.js)
        { name: 'label', here: 'body', hold: 420, play: () => stage(
            '<button type="button" style="position:absolute;left:30vw;top:30vh">Show all</button>',
            (el) => { Morph.label(el, 'Show less'); }) },
        { name: 'toast', here: 'body', hold: 520, play: () => stage(
            '<div class="toast info" data-liquid="bar" style="position:absolute;left:30vw;top:30vh"><span>Saved</span></div>',
            (el) => { const g = glass(el, 'bar'); el.offsetWidth; el.classList.add('show'); return g?.off; }) },
    ];
    const next = () => ACTS.find((a) => !done.has(a.name) && document.querySelector(a.here));

    function end() {
        if (!stop) return;
        const s = stop;
        stop = null;
        s();
    }
    // Real input always wins: whatever is being rehearsed leaves before it is handled.
    function seen(e) {
        last = performance.now();
        if (e.type !== 'pointermove' && e.type !== 'scroll') end();
    }

    function look() {
        const act = next();
        if (!act) return;       // until a page brings something new (schedule)
        const busy = performance.now() - last < QUIET || document.hidden
            || document.documentElement.classList.contains('lenis-scrolling')
            || (typeof _cmdRehearsal !== 'undefined' && _cmdRehearsal)
            || document.querySelector('.lightbox.active');
        if (busy) { timer = setTimeout(look, 250); return; }
        done.add(act.name);
        stop = act.play();
        timer = setTimeout(() => { end(); timer = setTimeout(look, 200); }, act.hold || HOLD);
    }

    return {
        // After a page's entrance: rehearse what it can open and hasn't been drawn yet.
        schedule(delay) {
            if (!window.LiquidGlass || !LiquidGlass.supported || !next()) return;
            if (!last) INPUT.forEach((t) => window.addEventListener(t, seen, { capture: true, passive: true }));
            last = performance.now();
            clearTimeout(timer);
            end();
            timer = setTimeout(look, delay);
        },
        playing: () => !!stop,
        done: () => [...done],
    };
})();
