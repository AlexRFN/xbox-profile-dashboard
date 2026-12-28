// === rehearse.js ===
// The first time an effect is drawn after the browser starts, the GPU driver builds it
// on the spot and holds that frame 60-150ms: the first click on any button, the first
// filter menu, calendar, toast or screenshot viewer hitched, every later one did not.
// So each is drawn once at an opacity nobody can see, one at a time, while nothing on
// the page is moving. Ctrl+K has its own (cmd-palette.js _cmdRehearse).
// globals: Rehearse (schedule, playing, moving, done)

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

    // Forming and dissolving. Both, because building the first frames holds the way in for so long
    // that it skips some strengths of blur; the way out passes them all.
    function inAndOut(el, cls) {
        Materialize.show(el, cls);
        const t = setTimeout(() => Materialize.hide(el, cls), 700);
        return () => { clearTimeout(t); Materialize.stop(el, cls); };
    }

    // A picture that is on the page already, so a stand-in never loads anything.
    function someCover() {
        const img = [...document.images].find((i) => i.complete && i.naturalWidth > 20 && i.src.includes('/img?'));
        return img ? img.src : '';
    }

    // `hold`: ms on stage when it has a motion to play.
    const ACTS = [
        // The touch light and sink of the first click anywhere
        { name: 'press', here: 'body', hold: 480, play: () => stage(
            '<button type="button" class="outline" style="position:absolute;left:30vw;top:30vh">Select</button>',
            (el) => { Press.tap(el); return () => Press.cancel(el); }) },
        // The first game opened: its rounded covers, the greyed-out icons of locked
        // achievements, the captures' cards and the 100% diamond each need a program, and
        // building them held four frames of the entrance for 90-170ms. The pieces wear the
        // page's own classes and really move, because a layer in motion is drawn differently.
        { name: 'game', here: '[href^="/game/"], [data-href^="/game/"]', hold: 620, play() {
            const src = someCover();
            const card = (cls, img, extra = 'common') => `<div class="${cls}" style="position:relative;width:240px;margin:8px"><div class="ach-grid-body"><div class="ach-grid-icon-wrap"><img class="${img}" src="${src}" width="85" height="48" alt=""><div class="ach-grid-icon-glow ach-grid-icon-glow-${extra}"></div></div></div></div>`;
            return stage('<div style="position:absolute;left:12vw;top:14vh;width:60vw">'
                // The hero: the glow behind the cover, the 100% diamond
                + `<article class="game-hero"><div class="game-hero-grid">`
                + `<div class="hero-image-wrap" style="background:url('${src}') center/cover"><img class="hero-image" src="${src}" alt=""></div><div class="game-hero-info"><h1>Game <span class="completion-diamond completion-diamond-lg">`
                + '<svg viewBox="0 0 24 24" width="28" height="28"><defs><linearGradient id="rh-dg" x1="12" y1="2" x2="12" y2="22" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#67e8f9"/><stop offset="100%" stop-color="#06b6d4"/></linearGradient></defs><path d="M12 2L2 9l10 13L22 9z" fill="url(#rh-dg)"/></svg></span></h1>'
                + '<div class="profile-hero-milestone"><div class="profile-hero-milestone-bar"><i style="width:100%"></i></div></div></div></div></article>'
                // A finished game's bar and its rare achievements, and a row's cover growing under the pointer
                + '<div class="progress-bar-track" style="width:200px"><div class="progress-bar-fill progress-bar-complete" style="width:100%"></div></div>'
                + `<div style="width:60px"><img class="game-thumb" src="${src}" width="40" height="40" alt=""></div>`
                + card('ach-grid-card ach-grid-locked', 'ach-grid-icon ach-grid-icon-locked') + card('ach-grid-card ach-grid-unlocked ach-grid-rarity-legendary', 'ach-grid-icon', 'legendary')
                + card('ach-grid-card ach-grid-unlocked ach-grid-rarity-epic', 'ach-grid-icon', 'epic')
                + `<div class="capture-card" style="width:240px"><div class="capture-thumb"><img src="${src}" alt=""></div></div>`
                // The status switch: its label is cut away under the sliding glass
                + '<div class="view-toggle track-status" data-seg-instant><button type="button" class="view-btn active">None</button><button type="button" class="view-btn">Backlog</button></div>'
                + '</div>', (el) => {
                Segmented.scan(el);
                const moves = [...el.children].map((c, i) => c.animate(
                    [{ transform: 'translateY(16px) scale(0.98)', opacity: 0.2 }, { transform: 'none', opacity: 1 }],
                    { duration: 480, delay: i * 20, fill: 'both' }));
                const grow = el.querySelector('.game-thumb').animate([{ transform: 'scale(1)' }, { transform: 'scale(1.08)' }], { duration: 480, fill: 'both' });
                return () => { moves.forEach((m) => m.cancel()); grow.cancel(); };
            });
        } },
        // Filter menus, calendars
        { name: 'panel', here: '.filters-inline, .date-field, .calendar-dropdown', hold: 620, play: () => stage(
            '<div style="position:absolute;left:30vw;top:30vh"><button type="button" class="outline" style="width:90px;height:32px">Any</button>'
            + '<div class="fmenu" data-liquid="panel" style="left:0;top:38px;width:240px;height:300px"><div class="fmenu-item">Any</div></div></div>',
            (el) => {
                const menu = el.lastElementChild, g = glass(menu, 'panel');
                Pour.open(menu, el.firstElementChild);
                return () => { Pour.stop(menu); g?.off(); };
            }) },
        // The screenshot viewer. Pages that only link to games play a stand-in: waiting for
        // the first page that has one put its 200-300ms right after the first game opened.
        { name: 'viewer', here: '#lightbox, [href^="/game/"], [data-href^="/game/"]', play() {
            const real = document.getElementById('lightbox'), lb = real || document.createElement('div');
            if (!real) {
                lb.className = 'lightbox';
                lb.inert = true;
                lb.setAttribute('aria-hidden', 'true');
                lb.innerHTML = `<div class="lightbox-content"><div class="lightbox-frame"><img src="${someCover()}" alt=""></div></div>`
                    + `<div class="lightbox-blur-bar">${'<div class="blur-layer"></div>'.repeat(4)}<div class="blur-gradient"></div></div>`;
                document.body.appendChild(lb);
            }
            lb.classList.add('is-rehearsing');
            return () => { if (real) lb.classList.remove('is-rehearsing'); else lb.remove(); };
        } },
        // The captures selection bar itself
        { name: 'select', here: '#captures-select-bar:not(.is-open)', hold: 1500, play() {
            const bar = document.getElementById('captures-select-bar');
            bar.style.setProperty('opacity', UNSEEN, 'important');
            bar.style.setProperty('pointer-events', 'none', 'important');
            const off = inAndOut(bar, 'is-open');
            return () => {
                off();
                const show = () => { bar.style.removeProperty('opacity'); bar.style.removeProperty('pointer-events'); };
                // Input ended it: the click may be opening the bar right now.
                if (performance.now() - last < 50) show(); else setTimeout(show, 260);   // its exit
            };
        } },
        // The selection drop of the tabs and other pick-one controls turning to glass
        { name: 'lens', here: '.xbox-nav', hold: 460, play: () => stage(
            '<div class="view-toggle" style="position:absolute;left:30vw;top:30vh"><button type="button" class="view-btn active">One</button><button type="button" class="view-btn">Two</button></div>',
            (el) => { const drop = Segmented.lift(el, 200); return () => drop.destroy(); }) },
        // A button changing its text (morph.js)
        { name: 'label', here: 'body', hold: 420, play: () => stage(
            '<button type="button" style="position:absolute;left:30vw;top:30vh">Show all</button>',
            (el) => { Morph.label(el, 'Show less'); }) },
        // A message, the real one: a simpler stand-in left the driver with work for the first.
        { name: 'toast', here: 'body', hold: 1500, play: () => stage('<div class="toast-container"></div>', (box) => {
            const el = _makeToast('Downloaded your captures', 'info');
            el.removeAttribute('role');     // an alert is read aloud
            box.append(el);
            el.setAttribute('data-liquid', 'bar');
            const g = glass(el, 'bar'), off = inAndOut(el, 'show');
            return () => { off(); g?.off(); };
        }) },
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

    // Something on the page is still arriving or leaving. No input is not enough: the trophy
    // wall lands for a second after the last turn of the wheel, and a rehearsal in the middle of
    // that held its frames for 60-380ms.
    function moving() {
        return document.getAnimations().some((a) => a.playState === 'running'
            && a.effect && a.effect.getComputedTiming().iterations !== Infinity);
    }

    function look() {
        const act = next();
        if (!act) return;       // until a page brings something new (schedule)
        const busy = performance.now() - last < QUIET || document.hidden
            || document.documentElement.classList.contains('lenis-scrolling')
            || (typeof _cmdRehearsal !== 'undefined' && _cmdRehearsal)
            || document.querySelector('.lightbox.active') || moving();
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
        moving,
        done: () => [...done],
    };
})();
