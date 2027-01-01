// === rehearse.js ===
// The first time an effect is drawn after the browser starts, the graphics driver builds small
// programs for it on the spot and holds that frame: 60ms to half a second. So everything a first
// click can bring is drawn once before, at an opacity nobody can see.
//
//   When   - right after a page's content has come in, a few at a time (schedule). A held frame
//            cannot be seen while nothing moves: from the moment the page opens (open) until it is
//            done, the background rests and the finished bars wait with their shine (still). Not
//            before the content: the page's own graphics start up then, and it came 0.5s later.
//            Real input always wins.
//   What   - copies of the real controls, where they are: for the driver the same thing at
//            another place, or of another size, can be another job.
//   How    - on a clock of its own, one STEP a frame. In real time a held frame skipped a part of
//            the motion, and what was skipped was not built.
// globals: Rehearse (open, schedule, playing, frame, unframe, adopt, done)

const Rehearse = (() => {
    const QUIET = 250;          // ms without input before one may start
    const AFTER = 2000;             // ms more, once a game has opened or closed
    const STEP = 50, FINE = 25; // ms of a motion per frame: the most its springs take in one go, and half
    const PATIENCE = 9000;      // ms the background rests at most
    const FRESH = 10 * 60000;   // ms after which a browser may have been started anew
    const MAPS = 200;           // ms to wait for the lenses' maps, made in a worker
    const UNSEEN = '0.004';     // drawn, but below one 8-bit level; 0 is skipped
    const INPUT = ['pointermove', 'pointerdown', 'keydown', 'wheel', 'scroll', 'touchstart'];
    const FLAG = 'rehearsed';
    // A blur's program goes by its size in the screen's own pixels, and a wide-gamut screen adds steps to
    // every filter: after a zoom, or on another screen, it is all to be built again.
    const screenNow = () => (window.devicePixelRatio || 1) + (window.matchMedia && matchMedia('(color-gamut: p3)').matches ? ' p3' : '');
    // In the order they are likely to be needed. Sync is pressed within seconds of opening the app: its label
    // came last, after 19s, and the first press held a frame for 300-550ms. What covers the whole window (HEAVY) takes
    // 100-280MB of graphics memory, which the browser gives back 2s later. One after another they
    // took 950MB, and graphics without memory of their own spilled over into the computer's.
    const PAGES = ['/', '/timeline', '/library', '/achievements', '/captures', '/friends'];
    // The owner opens a game 2 to 4s after the start (data/logs): at its old place, 4.9s, that came too late.
    const TURNS = [['dive', 'game'], ['press', 'lens'], ['hover', 'top', 'select'], ['charts'], ['label'], ['viewer'], ['/'], ['/timeline'], ['panel', 'bar'], ['tiles'], ['/library', '/achievements'], ['/captures', '/friends'], ['tap', 'light'], ['palette'], ['lift'], ['sheet'], ['toast']];
    const HEAVY = ['palette', 'lift', 'sheet', 'toast'], GIVEN = 2200;    // ms. The viewer comes early enough to have room
    // They push out of that memory what a flight has there: a capture opened up to 3s after one lost 60-250ms. So they
    // wait until the pointer has rested so long (ms), and four times as long on something that opens.
    const IDLE = 2500, OPENS = ':is(.capture-card, .lib-grid-card, .game-row, .tl-card, .tw-cover, .pc-cover, a.friend-card, a.ach-row, .captures-run):hover';
    const done = new Set();
    let timer = 0, last = 0, moved = 0, run = null, ids = 0, wakes = 0, free = 0;

    // ---- the stage ------------------------------------------------------------
    // An element whose motions follow the rehearsal's clock (LiquidMotion.frame).
    function adopt(el) {
        el.setAttribute('data-rehearsal', '');
        el.setAttribute('aria-hidden', 'true');
        el.inert = true;
        run.stages.push(el);
        return el;
    }
    // A stage nobody can see. Returns what takes it away again.
    function stage(html, act) {
        const box = document.createElement('div');
        box.style.cssText = `position:fixed;inset:0;z-index:99;pointer-events:none;opacity:${UNSEEN}`;
        box.innerHTML = html;
        document.body.appendChild(adopt(box));
        const undo = act(box.firstElementChild);
        return () => { if (undo) undo(); box.remove(); };
    }
    function glass(el, preset) {
        const lens = LiquidGlass.attach(el, preset);
        run.wait.push(() => !lens || lens.live);
        return { off: () => { if (lens) lens.destroy(); } };
    }
    // `f` when the act has come to step `n`.
    const at = (n, f) => run.cues.push([n, f]);

    const inSight = (sel) => [...document.querySelectorAll(sel)].filter((e) => e.offsetWidth && !e.closest('[data-rehearsal]') && e.getBoundingClientRect().top < innerHeight);
    function copyOf(real) {
        const r = real.getBoundingClientRect(), c = real.cloneNode(true);
        for (const n of [c, ...c.querySelectorAll('[id]')]) n.removeAttribute('id');
        c.removeAttribute('data-liquid-on');
        c.classList.add('animate-in');      // the real one may not have come in yet
        Object.assign(c.style, { position: 'absolute', margin: 0, left: r.x + 'px', top: r.y + 'px', width: r.width + 'px', height: r.height + 'px', backdropFilter: '' });
        return c;
    }
    // `act` gets the copies of `reals` on a stage of their own. `cls`: what their styles hang on.
    function withCopies(reals, act, cls) {
        return stage('<div></div>', (box) => {
            box.style.cssText = 'position:absolute;inset:0;margin:0;padding:0;overflow:visible';
            const all = reals.map(copyOf);
            box.className = cls || '';
            box.append(...all);
            return act(all, box);
        });
    }
    // Forming and dissolving. In FINE steps: the last wisp of glass is drawn in a way of its own.
    function inAndOut(el, cls, preset) {
        const g = glass(el, preset);
        at(0, () => Materialize.show(el, cls));
        at(16, () => Materialize.hide(el, cls));
        return () => { Materialize.stop(el, cls); g.off(); };
    }

    // A picture that is on the page already, so a stand-in never loads anything.
    function someCover() {
        const img = [...document.images].find((i) => i.complete && i.naturalWidth > 20 && i.src.includes('/img?'));
        return img ? img.currentSrc || img.src : '';
    }

    // `n` copies of the page's first button to be pressed, or plain ones.
    function buttons(n, act) {
        const [real] = inSight('.fchip-facet, .fchip-date, .date-btn, #main button.outline');
        const go = (all) => { act(all); return () => all.forEach(Press.cancel); };
        return real ? withCopies(Array(n).fill(real), go, real.closest('.filters-inline') ? 'filters-inline' : '')
            : stage(`<div style="position:absolute;left:30vw;top:30vh">${'<button type="button" class="outline">Select</button>'.repeat(n)}</div>`, (el) => go([...el.children]));
    }

    // ---- the acts --------------------------------------------------------------
    // `here`: the page can bring it. `steps`: how long it plays. `step`: ms, if not STEP.
    const ACTS = [
        // The first click anywhere: a button or chip sinks under the light, held and tapped
        { name: 'press', here: 'body', steps: 22, play: () => buttons(2, ([held, tapped]) => {
            at(0, () => Press.down(held, 0));
            at(6, () => Press.up(held));
            at(12, () => Press.tap(tapped));
        }) },
        // A card, a cover or a row rising under the pointer. Early: the pointer is always on the move, and the first
        // thing it lifted held a frame for up to 147ms.
        { name: 'hover', here: '.lib-grid-card, .capture-card, .friend-card, .showcase-card, .tw-cover, .game-row[data-href], .tl-card', steps: 24, step: FINE, play: () => withCopies(
            inSight('.lib-grid-card, .capture-card, .friend-card, .showcase-card, .tw-cover, .game-row[data-href], .tl-card').slice(0, 2), (all) => {
                let up = [];
                at(0, () => { up = all.map(Hover.rise); });
                at(14, () => up.forEach(Hover.fall));
            }, 'hovering') },
        // The profile below its first screen, the charts and the wall of finished games: all in it was new at once as it came
        // in (the curve that is uncovered, wide panels rising, large digits that roll, covers landing in a wave).
        // Not to be told from the back to top button, which forms at the same place in the scroll ('top') and held it longer.
        { name: 'charts', here: '.pc-year', steps: 26, play: () => stage('<div></div>', (box) => {
            const real = document.querySelector('.pc-grid:not([data-rehearsal] *)'), r = real.getBoundingClientRect(), wall = document.querySelector('.tw:not([data-rehearsal] *)');
            // As wide as they are, and each in the window: what lies outside is not drawn. (They may lie over each other.)
            const all = [[real.querySelector('.pc-year'), 40], [wall, 460], [real.querySelector('.pc:not(.pc-year)'), 300]].filter(([e]) => e).map(([e, top]) => {
                const c = e.cloneNode(true);
                c.classList.remove('animate-in', 'flown-past');
                Object.assign(c.style, { position: 'absolute', margin: 0, left: r.x + 'px', top: top + 'px', width: e.offsetWidth + 'px', transitionDelay: '0ms' });
                c.querySelectorAll('.pc-cross').forEach((x) => x.classList.remove('on'));
                [...c.querySelectorAll('.tw-tile')].forEach((t, n) => { if (n > 21) t.remove(); else t.classList.remove('tw-in', 'tw-land'); });
                c.querySelectorAll('img').forEach((m) => { m.loading = 'eager'; });
                return c;
            });
            box.append(...all);
            at(1, () => all.forEach((c) => [c, ...c.querySelectorAll('.anim-drop')].forEach((e) => e.classList.add('animate-in'))));
            at(3, () => box.querySelectorAll('[data-countup], [data-tw-count]').forEach((n) => Roll.arrive(n)));
            at(5, () => box.querySelectorAll('.tw-tile').forEach((t, n) => { t.style.setProperty('--d', n * 20 + 'ms'); t.classList.add('tw-land'); }));
            at(12, () => box.querySelectorAll('.pc-cross').forEach((e) => e.classList.add('on')));
            return undefined;
        }) },
        // The light that passes through the topbar while something is on its way
        { name: 'light', here: '.nav-pill', steps: 32, step: FINE, play() {
            const r = document.querySelector('.nav-pill').getBoundingClientRect();
            return stage(`<div style="position:absolute;left:${r.x}px;top:${r.y}px;width:${r.width}px;height:${r.height}px;border-radius:20px"><div class="sweep"></div></div>`,
                (bar) => { at(1, () => bar.classList.add('is-waiting')); at(28, () => bar.classList.remove('is-waiting')); });
        } },
        // Once more after all that is light. This one runs in real time (step), and a held frame, which there
        // are plenty of at first, swallows the light's short fade
        { name: 'tap', here: 'body', steps: 32, step: FINE, play: () => buttons(2, (all) => all.forEach((b, i) => at(i * 14, () => Press.tap(b)))) },
        // The topbar's buttons: glass that swells and, pulled, stretches (its map is enlarged). It
        // leaves the layer they share for that and is taken back, which draws that one anew
        { name: 'bar', here: '.nav-search-btn', steps: 20, play: () => withCopies(
            inSight('.rate-limit-badge, .nav-search-btn, .nav-profile-chip'), (all, box) => {
                const lenses = all.map((b) => glass(b, 'capsule')), shared = LiquidGlass.group(box, all, 'capsule');
                at(1, () => all.forEach((b, i) => Press.down(b, i % 2 ? 110 : 0)));
                at(7, () => all.forEach(Press.up));
                return () => { all.forEach(Press.cancel); if (shared) shared.destroy(); lenses.forEach((g) => g.off()); };
            }) },
        // The selection drop of the tabs and other pick-one controls: lifted, lit, and flown over
        { name: 'lens', here: '.xbox-nav', steps: 18, play() {
            const fly = (g) => {
                const drop = Segmented.dropOf(g), b = g.querySelectorAll('button')[1];
                run.wait.push(drop.ready);
                at(0, drop.pick);
                at(2, () => { if (b) drop.to(b.offsetLeft, b.offsetWidth, true); });
                at(9, drop.leave);
                return drop.destroy;
            };
            // As large as the topbar's own: a drop's shadow is blurred by another program for every size of it, and
            // with only a page's small switch practised, the first click on a tab built two.
            const bar = document.querySelector('.nav-pill').getBoundingClientRect(), tabs = [...document.querySelectorAll('.nav-pill .nav-link')].slice(0, 2);
            const [real] = inSight('.view-toggle');
            const large = stage(`<div class="view-toggle" style="position:absolute;left:${bar.x}px;top:${bar.y}px;height:${bar.height}px">${
                tabs.map((t, i) => `<button type="button" class="view-btn${i ? '' : ' active'}" style="width:${t.offsetWidth}px;height:${t.offsetHeight}px">${t.textContent.trim()}</button>`).join('')}</div>`, fly);
            if (!real) return large;
            const small = withCopies([real], ([g]) => fly(g));
            return () => { large(); small(); };
        } },
        // Filter menus, calendars. On any page: waiting for one that has them put it into the first look at Captures
        { name: 'panel', here: 'body', steps: 14, play: () => stage(
            // A long one, with all it can have: the field and the list that scrolls held Captures' first for up to 117ms.
            '<div class="filters-inline fbar" style="position:absolute;left:30vw;top:20vh"><button type="button" class="outline" style="width:90px;height:32px">Any</button>'
            + '<div class="fmenu" data-liquid="panel" style="left:0;top:38px;width:300px"><div class="fmenu-searchwrap"><input type="search" class="fmenu-search" placeholder="Find a game"></div><div class="fmenu-list">'
            + `<div class="fmenu-item" aria-selected="true"><span class="fmenu-check"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.6"><path d="M5 12l5 5 9-10"/></svg></span><span class="fmenu-label">Any</span><span class="fmenu-count">1</span></div>`.repeat(20) + '</div></div></div>',
            (el) => {
                const menu = el.lastElementChild, g = glass(menu, 'panel');
                at(0, () => Pour.open(menu, el.firstElementChild));
                return () => { Pour.stop(menu); g.off(); };
            }) },
        // A right-click: a game or capture lifts off the page, which dims, and its menu grows out of it
        { name: 'lift', here: '.lib-grid-card, .game-row[data-href], .capture-card', steps: 26, play() {
            const [real] = inSight('.lib-grid-card, .capture-card, .game-row[data-href] .game-thumb');
            return real ? withCopies([real], ([el], box) => {
                at(0, () => Lift.open({ el, items: [{ icon: '', text: 'Open' }, null, { hue: '#34d399', text: 'Playing', on: true }] }, { x: 0, y: 0 }, box));
                at(15, Lift.close);
                return Lift.stop;
            }) : null;
        } },
        // Ctrl+K: the topbar's search button becomes the sheet
        { name: 'palette', here: '#cmd-palette', steps: 24, step: FINE, play: () => _cmdRehearse() },
        // The first game opened: its rounded covers, the greyed-out icons of locked
        // achievements, the captures' cards and the Mythic badge each need a program, and
        // building them held four frames of the entrance for 90-170ms. The pieces wear the
        // page's own classes and really move, because a layer in motion is drawn differently.
        { name: 'game', here: 'body', steps: 13, play() {
            const src = someCover();
            const card = (cls, img) => `<div class="${cls}" style="position:relative;width:240px;margin:8px"><div class="ach-grid-body"><div class="ach-grid-icon-wrap"><img class="${img}" src="${src}" width="85" height="48" alt=""></div></div></div>`;
            return stage('<div style="position:absolute;left:12vw;top:14vh;width:60vw">'
                // The hero: its cover, the Mythic badge
                + `<article class="game-hero"><div class="game-hero-grid">`
                + `<div class="hero-image-wrap" style="background:url('${src}') center/cover"><img class="hero-image" src="${src}" alt=""></div><div class="game-hero-info"><h1>Game <span class="mythic" style="--size:36px"></span></h1>`
                + '<div class="profile-hero-milestone"><div class="meter"><i style="width:100%"></i></div></div></div></div></article>'
                // A finished game's bar and its rare achievements, and a row's cover growing under the pointer
                + '<div class="meter" style="width:200px"><i style="width:100%"></i></div>'
                + `<div style="width:60px"><span class="pic game-thumb"><img src="${src}" width="40" height="40" alt=""></span></div>`
                + card('ach-grid-card ach-grid-locked', 'ach-grid-icon ach-grid-icon-locked') + card('ach-grid-card ach-grid-unlocked ach-grid-rarity-legendary', 'ach-grid-icon')
                + card('ach-grid-card ach-grid-unlocked ach-grid-rarity-epic', 'ach-grid-icon')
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
        // The other tabs: the first screenful of each real page. On a first visit Profile and Timeline
        // still held frames for 35-55ms when all else was done.
        ...PAGES.map((path) => ({ name: path, here: 'body', steps: 8, play: () => stage('<main class="container swapped" style="height:100%;overflow:hidden"></main>', (main) => {
            let there = false;
            run.wait.push(() => there);
            fetch(path, { headers: { 'X-SPA-Nav': 'true', 'HX-Request': 'true', 'HX-Target': 'main' } }).then((r) => (r.ok ? r.text() : '')).then((text) => {
                const page = document.createElement('template');
                page.innerHTML = text;
                page.content.querySelectorAll('script, template, #spa-meta, #lightbox').forEach((e) => e.remove());
                // Its names belong to the page that is shown; those inside a drawing are its own.
                page.content.querySelectorAll('[id]:not(svg [id])').forEach((e) => e.removeAttribute('id'));
                page.content.querySelectorAll(ANIM_SEL).forEach((e) => e.classList.add('animate-in'));
                if (main.isConnected) main.append(page.content);
                // As its cards come in, a little smaller than they are: a picture that is not on whole pixels is drawn by another program.
                at(run.n + 2, () => { main.style.transform = 'scale(0.985)'; });
                at(run.n + 5, () => { main.style.transform = ''; });
            }).catch(() => {}).then(() => { there = true; });
        }) })),
        // Into a game: the panel of its page grows out of a card or a row that is there, and the page
        // behind, with a hole where it is, fades and comes nearer (dive.js)
        { name: 'dive', here: '.lib-grid-card, .game-row[data-href], .tw-cover, .pc-cover, .tl-card, a.friend-card', steps: 15, play: () => stage('<div></div>', (box) => {
            const src = someCover(), all = inSight('.lib-grid-card, .game-row[data-href], .tw-cover, .pc-cover, .tl-card, a.friend-card')
                .filter((e) => e.querySelector('img')?.complete)
                .sort((a, b) => !!b.querySelector('.mythic') - !!a.querySelector('.mythic'));     // a finished game's has more to draw
            box.innerHTML = '<div style="position:absolute;inset:0"></div><div style="position:absolute;left:7vw;top:12vh;width:80vw">'
                + `<article class="game-hero"><div class="game-hero-grid"><div class="hero-image-wrap" style="background:url('${src}') center/cover"><img class="hero-image" src="${src}" alt=""></div>`
                + '<div class="game-hero-info"><h1>Game</h1><div class="device-tags"><span class="tag">PC</span></div><div class="profile-hero-milestone"><div class="meter"><i style="width:60%"></i></div><div class="profile-hero-milestone-label"><span>600G</span></div></div></div>'
                + '<div class="profile-hero-stats game-hero-stats"><div class="profile-hero-stat"><div class="v gold">60%</div><div class="l">Complete</div></div></div></div></article></div>';
            const [behind] = box.children, pose = all[0] && Dive.model(box, all[0], box.querySelector('.game-hero'));
            if (!pose) return undefined;
            behind.append(...all.slice(0, 3).map(copyOf));
            // Slowly while the card's own face is there: it fades in the first third.
            [0, 0.03, 0.06, 0.1, 0.14, 0.18, 0.22, 0.26, 0.4, 0.6, 0.8, 0.95, 1, 1.01].forEach((p, n) => {
                at(n, () => {
                    pose(p);
                    Object.assign(behind.style, { opacity: (1 - 0.9 * p).toFixed(2), transform: `scale(${1 + p / 20})`,
                        clipPath: `path(evenodd, 'M-999 -999H9999V9999H-999ZM${200 - 90 * p} 150H700A20 20 0 0 1 720 170V${400 + 40 * p}A20 20 0 0 1 700 ${420 + 40 * p}H${200 - 90 * p}Z')` });
                });
            });
            return undefined;
        }) },
        // The screenshot viewer: a capture grows out of its card and goes back. Pages without any
        // play a stand-in: waiting for the first page that has one put its 200-300ms into the first
        // capture or game opened. Then as if it came out of fullscreen.
        { name: 'viewer', here: 'body', steps: 32, play: () => stage('<div></div>', (box) => {
            const real = document.getElementById('lightbox'), [near] = inSight('.capture-card'), shot = near && near.querySelector('img');
            const src = (shot && shot.naturalWidth > 20 && shot.currentSrc) || someCover();
            const make = (cls, html) => { const e = document.createElement('div'); e.className = cls; e.innerHTML = html; return e; };
            const lb = real ? real.cloneNode(true) : make('lightbox', '<div class="lightbox-scrim"><canvas class="lightbox-page"></canvas></div><div class="lightbox-content"><div class="lightbox-frame"><div class="lightbox-crop"><div class="lightbox-shot"><img alt=""></div></div></div></div>'
                + `<div class="lightbox-blur-bar">${'<div class="blur-layer"></div>'.repeat(4)}<div class="blur-gradient"></div></div>`);
            const card = near ? copyOf(near) : make('capture-card', `<div class="capture-thumb"><img src="${src}" alt=""></div>`);
            if (!near) card.style.cssText = 'position:absolute;left:20vw;top:30vh;width:240px';
            for (const n of [lb, ...lb.querySelectorAll('[id]')]) n.removeAttribute('id');
            lb.className = 'lightbox active';
            // As large as a real one: without a size of its own it flew as a dot, and nothing was built.
            lb.querySelector('.lightbox-frame').style.cssText = '--w:3840;--h:2160';
            lb.querySelector('.lightbox-shot').style.backgroundImage = `url("${src}")`;
            const img = lb.querySelector('.lightbox-shot img');
            img.src = src;
            img.style.opacity = '0';
            box.append(card, lb);
            const lenses = [...lb.querySelectorAll('[data-liquid]')].map((b) => { b.removeAttribute('data-liquid-on'); return glass(b, b.dataset.liquid); });
            at(0, () => { Blur.page(lb.querySelector('.lightbox-page')); Zoom.open(lb, card); });
            at(6, () => { img.style.opacity = '1'; });
            at(13, () => Zoom.full(lb, { x: innerWidth / 2, y: innerHeight / 2, w: innerWidth, h: innerHeight, round: 0 }, false));
            at(22, () => Zoom.close(lb, card));
            return () => { Zoom.stop(); lenses.forEach((g) => g.off()); };
        }) },
        // The selection bar and back to top form in place. Warm them together on Captures.
        // Waiting for the last heavy act left the first Select building its glass.
        { name: 'select', here: '#captures-select-bar:not(.is-open)', steps: 32, step: FINE, play: () => withCopies(
            [document.getElementById('captures-select-bar')], ([b]) => inAndOut(b, 'is-open', 'bar')) },
        // Pressed as it goes, which is what a click does: glass that swells and dissolves at once took five programs more, 0.5s.
        { name: 'top', here: '#back-to-top:not(.visible)', steps: 32, step: FINE, play: () => withCopies(
            [document.getElementById('back-to-top')], ([b]) => {
                const leave = inAndOut(b, 'visible', 'capsule');
                at(12, () => Press.down(b, 0));
                at(18, () => Press.up(b));
                return () => { Press.cancel(b); leave(); };
            }) },
        // A program goes by how a thing is drawn, not by what it is or how large: a layer between two pixels, a blur
        // of the next width, a clip that is round. So these few pixels stand for all the places that need one.
        { name: 'tiles', here: 'body', steps: 10, play: () => stage('<div style="position:absolute;left:40vw;top:40vh"></div>', (box) => {
            let n = 0;
            const tile = (css, tag = 'div') => `<${tag} style="position:absolute;width:28px;height:28px;color:#fff;${css}">${tag === 'div' ? 'Ab' : ''}</${tag}>`;
            const put = (html, css = '') => `<div style="position:absolute;left:${(n % 12) * 40}px;top:${Math.floor(n++ / 12) * 40}px;width:28px;height:28px;${css}">${html}</div>`;
            const round = 'border-radius:9px;overflow:hidden', between = 'will-change:transform;transform:translate(0.37px,0.41px) scale(0.985);';
            box.innerHTML = [
                ...['', round].flatMap((css) => [put('<div style="height:28px;background:#357;' + between + '"></div>', css), put(tile('will-change:transform', 'canvas'), css)]),
                put(tile('background:#357') + tile(between + 'mix-blend-mode:overlay;background:linear-gradient(#fff,#000)')),
                put(tile('will-change:filter;filter:blur(0.2px)')),
                put(tile('background:#345', 'div')),
                ...[2, 4, 6, 8, 12, 18, 28, 40].flatMap((r) => [put(tile(`will-change:transform;border-radius:9px;background:#246;box-shadow:0 2px ${r}px #000`)), put(tile(`will-change:transform;text-shadow:0 1px ${r}px #000`))]),
            ].join('') + `<div style="position:absolute;left:-30vw;top:-30vh;width:880px;height:600px;border-radius:24px;overflow:hidden"><div style="height:600px;background:linear-gradient(#123,#456)">Ab</div></div>`;
            // Larger than one of the pieces a layer is drawn in, only its outer edges are smoothed.
            box.lastChild.firstChild.animate([{ transform: 'scale(0.93)', opacity: 0.1 }, { transform: 'scale(1.001)', opacity: 1 }], 350);
            box.querySelectorAll('canvas').forEach((c) => c.getContext('2d').fillRect(0, 0, 14, 14));
            box.children[6].firstChild.animate([{ filter: 'blur(8px)' }, { filter: 'blur(0px)' }], 350);     // through all the widths
        }) },
        // The shortcuts sheet, and the blur of the page round it
        { name: 'sheet', here: '#shortcuts-overlay', steps: 32, step: FINE, play: () => stage('<div></div>', (box) => {
            const all = document.getElementById('shortcuts-overlay').cloneNode(true), panel = all.querySelector('.shortcuts-panel');
            all.removeAttribute('id');
            all.style.display = 'flex';
            panel.removeAttribute('data-liquid-on');
            box.append(all);
            const g = glass(panel, 'sheet');
            at(0, () => _shortcutsForm(all, 'show'));
            at(16, () => _shortcutsForm(all, 'hide'));
            return () => { Materialize.stop(panel, 'is-open'); g.off(); };
        }) },
        // A button changing its text and at work, as Sync is: a light passes through it (morph.js)
        { name: 'label', here: 'body', steps: 18, step: FINE, play: () => stage(
            '<button type="button" class="outline" style="position:absolute;left:30vw;top:30vh">Show all</button>',
            (el) => { at(0, () => { Morph.busy(el, true); Morph.label(el, 'Show less'); }); }) },
        // A message, the real one: a simpler stand-in left the driver with work for the first.
        { name: 'toast', here: 'body', steps: 32, step: FINE, play: () => stage('<div class="toast-container"></div>', (box) => {
            const el = _makeToast('Downloaded your captures', 'info');
            el.removeAttribute('role');     // an alert is read aloud
            el.setAttribute('data-liquid', 'bar');
            box.append(el);
            return inAndOut(el, 'show', 'bar');
        }) },
    ];
    const due = () => ACTS.filter((a) => !done.has(a.name) && document.querySelector(a.here));
    function nextTurn() {
        const all = due();
        // Where there are filters they are what is clicked first: 3s after the page came, and the menu was ninth.
        const first = document.querySelector('.fchip') ? [TURNS[0], TURNS.find((names) => names.includes('panel'))] : [];
        // Among captures the next click opens one, and the first held a frame for 120ms. On a quick
        // way there its turn had not come yet.
        const viewer = all.find((a) => a.name === 'viewer');
        if (viewer && location.pathname === '/captures' && inSight('.capture-card').length) return [viewer];
        for (const names of [...first, ...TURNS]) {
            const turn = all.filter((a) => names.includes(a.name));
            if (turn.length) return turn;
        }
        return [];
    }

    // ---- playing ----------------------------------------------------------------
    // The motions' own frames, on the stage's clock (LiquidMotion.frame). Ids are negative.
    function frame(f) {
        if (run) run.queue.set(--ids, f);
        return ids;
    }
    function unframe(id) { if (run) run.queue.delete(id); }

    // All of `acts` side by side, a step every frame.
    function play(acts) {
        const r = run = { queue: new Map(), stages: [], wait: [], cues: [], clock: 0, n: 0, raf: 0, step: Math.min(...acts.map((a) => a.step || STEP)) };
        Watch.note('warm-up ' + acts.map((a) => a.name).join(' '));
        const t0 = performance.now(), length = Math.max(...acts.map((a) => a.steps));
        const undo = new Map();
        const selecting = _selectMode;
        for (const a of acts) {
            try { undo.set(a, a.play()); } catch (e) { console.warn('[rehearse]', a.name, e); }
        }
        const leave = (a) => { const u = undo.get(a); undo.delete(a); if (u) u(); };
        return new Promise((res) => {
            r.end = () => {
                if (run !== r) return;
                cancelAnimationFrame(r.raf);
                for (const a of [...undo.keys()]) leave(a);
                run = null;
                res();
            };
            const turn = () => {
                // A switch made by script has no pointerdown to interrupt us. The bar at
                // rest, though, can stay open for minutes while other first uses get ready.
                if (occupied() || selecting !== _selectMode) { r.end(); return; }
                r.raf = requestAnimationFrame(turn);
                if (!r.n && performance.now() - t0 < MAPS && r.wait.some((ok) => !ok())) return;
                step(r);
                for (const a of acts) if (a.steps === r.n) { leave(a); done.add(a.name); }
                if (r.n > length) r.end();
            };
            r.raf = requestAnimationFrame(turn);
        });
    }
    function step(r) {
        for (const s of r.stages) for (const a of s.getAnimations({ subtree: true })) {
            if (a.playState === 'finished') continue;
            // A pressed button and the light on it, or a picture fading in, are layers of their own only
            // while they really run.
            if (s.querySelector('.press-light, .lightbox, .hovering, .is-waiting')) { if (a.playbackRate === 1) a.updatePlaybackRate(2.5); continue; }
            const t = (+a.currentTime || 0) + r.step;
            a.pause();
            if (t >= a.effect.getComputedTiming().endTime) a.finish(); else a.currentTime = t;
        }
        for (const [n, f] of r.cues) if (n === r.n) f();
        const now = [...r.queue.values()];
        r.queue.clear();
        r.clock += r.step;
        Motion.inSteps(true);
        try { for (const f of now) f(r.clock); } finally { Motion.inSteps(false); }
        r.n++;
    }
    const end = () => { if (run) run.end(); };

    // Nothing on the page moves by itself while there is something to rehearse.
    function still(on) {
        clearTimeout(wakes);
        // Said again and again while a heavy act waits for the pointer to rest, it woke the background each time: with a hand
        // on the mouse the page drew 54 frames a second for good.
        if (!on && !document.documentElement.classList.contains('rehearsing')) return;
        document.documentElement.classList.toggle('rehearsing', on);
        if (window.holdAurora) window.holdAurora(on, 'rehearsal');
        if (on) wakes = setTimeout(still, PATIENCE, false);
    }

    // Real input always wins: whatever is being rehearsed leaves before it is handled.
    function seen(e) {
        // Just moving the pointer changes nothing that could stutter, and it comes right before the
        // first click: waiting for it to rest, nothing was ready then.
        if (e.type === 'pointermove') {
            moved = performance.now();
            if (run && run.heavy) end();
            return;
        }
        last = performance.now();
        if (e.type === 'scroll') return;
        end();
        if (document.documentElement.classList.contains('rehearsing')) still(false);
    }

    // Something on the page is still arriving or leaving. No input is not enough: the trophy
    // wall lands for a second after the last turn of the wheel, and a rehearsal in the middle of
    // that held its frames for 60-380ms.
    function moving() {
        return document.getAnimations().some((a) => a.playState === 'running'
            && a.effect && a.effect.getComputedTiming().iterations !== Infinity);
    }

    // A real opening can also come from script. Leave the page to it until it closes.
    const occupied = () => _cmdOpen || _shortcutsOpen;

    function look() {
        if (run) return;
        // Not before it has been quiet for so long. What is due is looked for all over the page: while it scrolled that was
        // done every 60ms, for nothing.
        const wait = last + QUIET - performance.now();
        if (wait > 0) { timer = setTimeout(look, wait); return; }
        // No need to search the lists for the next act while a sheet is open.
        if (occupied()) { still(false); timer = setTimeout(look, QUIET); return; }
        const acts = nextTurn();
        if (!acts.length) { still(false); return; }       // until a page brings something new (schedule)
        // Somebody who has just come back looks at the page, and goes on: not in the first moments after a flight.
        if (Dive.busy) last = performance.now() + AFTER;
        // A menu or sheet on its way moves by script, which getAnimations doesn't see.
        else if (Motion.busy()) last = performance.now();
        const busy = performance.now() - last < QUIET || document.hidden || Dive.busy || glassMovers.size > 0 || Frame.busy
            || pageMoves()
            || document.querySelector('.lightbox.active:not([data-rehearsal] *), .lightbox.is-flying:not([data-rehearsal] *)') || moving();
        if (busy) { timer = setTimeout(look, 60); return; }
        const now = performance.now(), heavy = acts.some((a) => HEAVY.includes(a.name));
        if (heavy && (now < free || now - moved < IDLE * (document.querySelector(OPENS) ? 4 : 1))) {
            still(false);
            timer = setTimeout(look, 100);
            return;
        }
        still(true);
        const ended = play(acts);
        if (run) run.heavy = heavy;
        ended.then(() => {
            if (!TURNS[0].includes(acts[0].name)) free = performance.now() + GIVEN;
            timer = setTimeout(look, 30);      // cut short: again
        });
    }
    const able = () => window.LiquidGlass && LiquidGlass.supported && due().length > 0;

    return {
        // As the page opens.
        open() {
            if (!able()) return;
            [...INPUT, 'popstate'].forEach((t) => window.addEventListener(t, seen, { capture: true, passive: true }));
            // A reload in the same browser: the driver has it all.
            try {
                const [when, names, on] = JSON.parse(sessionStorage.getItem(FLAG)) || [0, []];
                if (Date.now() - when < FRESH && on === screenNow()) names.forEach((n) => done.add(n));
            } catch (_) { /* storage blocked */ }
            window.addEventListener('pagehide', () => {
                try { sessionStorage.setItem(FLAG, JSON.stringify([Date.now(), [...done], screenNow()])); } catch (_) { /* storage blocked */ }
            });
            // So it has with another tab open: all of them are drawn by one process. A tab that
            // answers is the proof; a note kept somewhere would outlive the browser.
            if (typeof BroadcastChannel !== 'undefined') {
                const tabs = new BroadcastChannel(FLAG);
                tabs.onmessage = ({ data: [on, names] }) => {
                    if (on !== screenNow()) return;
                    if (names) names.forEach((n) => done.add(n));
                    else if (done.size) tabs.postMessage([on, [...done]]);
                };
                if (due().length) tabs.postMessage([screenNow()]);
            }
            let shownOn = screenNow();
            window.addEventListener('resize', () => {
                if (screenNow() === shownOn) return;
                shownOn = screenNow();
                done.clear();
                this.schedule();
            });
            if (due().length) still(true);
        },
        // The page's content is coming in: rehearse what it can open and hasn't been drawn yet.
        schedule() {
            clearTimeout(timer);
            end();
            done.add(location.pathname);        // it is being drawn for real
            if (!able()) { still(false); return; }
            last = performance.now();
            timer = setTimeout(look, QUIET);
        },
        playing: () => !!run,
        adopt, frame, unframe,
        drawn(name) { done.add(name); },
        done: () => [...done],
    };
})();
