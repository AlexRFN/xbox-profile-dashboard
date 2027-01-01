// === drop.js ===
// The selection drop: the one thumb of every "pick one of N" control (segmented.js, nav.js).
// Modelled on iOS 27's tab bar and segmented control.
//
//   Rest   - a calm, flat, dark pill. No lens and no backdrop filter, so it costs nothing.
//   Press  - it turns into clear glass and outgrows the bar, which glows under the pointer.
//            Pressing any segment brings the drop there, and it can be dragged on.
//   Travel - long and flat while it speeds up, short and tall while it brakes.
//   Land   - it starts to set down while still moving and relaxes for about half a second.
// The bar itself never moves. Apple's tab bar swells a little; here that took the bar's glass out
// of the nav's shared pass and back, a fraction of a pixel apart, and the whole topbar shook.
//
// LENS: two filters, because Apple bends the page and the labels in opposite directions.
//   page   (backdrop-filter) the rim samples further OUT: the surroundings are pulled in and
//          the bar's own outline curves inside the drop.
//   labels (filter on the green copy) the rim samples further IN: letters and icons fold at the
//          edge.
//   Over both, near the rim, white light comes apart into its colours (`split` for the labels, `hue` for the page): what
//   lies just outside the bar is drawn into the rim as a band of rainbows. Seen on a recording of iOS 27.2's own tab bar;
//   the amounts are those read out of its lens.
//   Both bends are 0 in the middle, and the glass has no blur or tint of its own: it shows what
//   is under it, the bar's glass and glint included, as clearly as beside it.
//   Chromium's feDisplacementMap takes the nearest pixel. Each bend is therefore read several
//   times, a fraction of a pixel apart, and averaged, and the colours part in seven overlapping
//   steps: smooth at the rim, untouched in the middle.
// Maps are grey planes for the reason given in liquid.js ("Colour-proof encoding").

const Drop = (() => {
    const NS = 'http://www.w3.org/2000/svg';
    const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
    const reduced = () => LiquidMotion.reduced();

    // ------------------------------------------------------------------ tuning
    const { spring } = Motion;
    const TAP = spring(0.37, 0.10), DRAG = spring(0.20, 0.10), RELEASE = spring(0.41, 0.12);
    const LIFT_IN = spring(0.27, 0.15), LIFT_OUT = spring(0.38, 0.10);
    const FLEX = spring(0.455, 0.37);
    const MIN_LIFT = 220;           // ms a tap keeps it lifted
    // Flex follows the change of speed, not the speed: at a steady pace it keeps its shape.
    const ACC_FULL = 2100;          // px/s2 for a full flex
    const SPEEDING = { long: 0.12, cross: -0.17 }, BRAKING = { long: -0.13, cross: 0.13 };
    const LIFT_NAV = 1.2, LIFT_SEG = 1.30;      // lifted height, x the bar's
    const LABEL_MAG = 0.15;
    const DRAG_SLOP = 4;            // px before a press becomes a drag
    const LET_GO = 60;              // px above or below the bar where letting go changes nothing
    // Bends as a share of the drop's height: how far the rim reaches, over how wide a band.
    // UIKit's own lens in its real size (iOS 27.2: 9 over 36 and 2.7 over 14 points) on our 47px drop.
    // Shrunk along with the drop, which is 73.5 points high there, the bend and the rainbow all but
    // vanished. The labels' fold is as large as the drop is (17.5 over 11.2 of 73.5): ours are words,
    // not icons twice their height, and folded in its real size they were a green blot.
    const PAGE = { reach: 0.192, band: 0.49 }, LABEL = { reach: 0.238, band: 0.20 }, SPLIT = { reach: 0.058, band: 0.24 };
    // While the drop is no taller than its bar the page bends this much, then up to 1 over the
    // first OUT px past it. At full strength the rim smeared the bar's glint into a thick white
    // band for the one frame in which the two edges met.
    const BEND_IN = 0.3, OUT = 1.4;
    // Chromium's displacement takes the nearest pixel. Read eight times, moved by eighths of ONE
    // screen pixel in x and y, and averaged, that is what smooth sampling gives; where nothing
    // bends every read still lands on the same pixel, so the middle stays exactly as sharp.
    const JITTER = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [(i - 3.5) / 8, ((i * 3 + 1) % 8 - 3.5) / 8]);

    // White light comes apart into its colours: seven reads from one side to the other, red for the most on the one,
    // blue on the other, green between them. Each is a seventh of the picture, so that see-through edges stay as they
    // are, and `full` brings each colour back to its strength. READS: red's middle and blue's lie as far out as UIKit's.
    const SPECTRUM = [-1, -2 / 3, -1 / 3, 0, 1 / 3, 2 / 3, 1].map((t) => [t, ...[1, 0, -1].map((c) => Math.max(0, 1 - Math.abs(t - c) / 1.2))]);
    const sumOf = (c) => SPECTRUM.reduce((sum, row) => sum + row[c], 0), READS = sumOf(1) / SPECTRUM.reduce((sum, [t, r]) => sum + t * r, 0);

    // ------------------------------------------------------------------ maps
    // A quarter circle with its infinite slope at the rim taken off: that crushed whole letters
    // into one row of pixels.
    const curve = (t) => (1.0198 - Math.sqrt(1.04 - t * t)) / 0.8198;
    // Offset along the outward normal at depth d. Near the rim the page bend is held to a share
    // of the depth, so what is seen always moves on with where one looks. At full pull a whole
    // strip along the rim showed one and the same point: the bar's outline came in flat, dipped
    // and went up to the rim in a straight stroke, an S where there should be one curve.
    const HOLD = 0.8;
    function pageBend(d, h) {
        const band = PAGE.band * h;
        if (d >= band || d <= 0) return 0;
        const pull = PAGE.reach * h * curve(1 - d / band), most = HOLD * d;
        return pull * most / Math.pow(Math.pow(pull, 4) + Math.pow(most, 4), 0.25);     // the smaller, without a corner
    }
    function labelBend(d, h) {
        const band = LABEL.band * h;
        return d >= band ? 0 : -LABEL.reach * h * curve(1 - d / band);
    }
    // [x, y] offsets at u px from an end and y px from the top; side -1 is the left end.
    // Bends point along the rim's normal, leant half way to that of an ellipse, as Apple's do.
    // EASE: the page's pull lets off over the round ends, or a straight line dips before it turns
    // up to the rim (tests/test_drop.py follows one).
    const EASE = 0.1;
    const bent = (bend, ease) => (g, h, side) => {
        const lean = 0.5 * g.in, x = g.nx * (1 - lean) + g.ex * lean, y = g.ny * (1 - lean) + g.ey * lean;
        const m = bend(g.d, h) * (1 - ease * 4 * g.in * (1 - g.in)) / (Math.hypot(x, y) || 1);
        return [side * x * m, y * m];
    };
    // The colours part along the rim at the ends and the long sides, across it in between.
    function parted(g, h, side) {
        const m = SPLIT.reach * h * clamp(1 - g.d / (SPLIT.band * h), 0, 1), l = Math.hypot(g.in, g.ry) || 1;
        return [g.ry / l * m, side * g.in / l * m];
    }
    // A point u px from an end and y px from the top: its depth, the rim's normal there, an
    // ellipse's, and how far into the round end it is (1 at the end, 0 where the middle starts).
    function spotAt(u, y, h, r) {
        const mid = h / 2, ay = Math.abs(y - mid), qx = r - u, qy = ay - (mid - r), up = y < mid ? -1 : 1;
        const g = { in: clamp(1 - u / mid, 0, 1), ry: (y - mid) / mid, d: 0, nx: 0, ny: up };
        if (qx > 0 && qy > 0) { const l = Math.hypot(qx, qy); Object.assign(g, { d: r - l, nx: qx / l, ny: up * qy / l }); }
        else if (u < mid - ay) Object.assign(g, { d: u, nx: 1, ny: 0 });
        else g.d = mid - ay;
        g.d = Math.max(g.d, 0);
        const l = Math.hypot(g.in, g.ry) || 1;
        g.ex = g.in / l;
        g.ey = g.ry / l;
        return g;
    }
    const FIELDS = { page: bent(pageBend, EASE), label: bent(labelBend, 0), split: parted, hue: partedOutside };
    // On the page only what lies outside the bar parts, to the left and right. The bar's own border runs through the drop as
    // well, curving up to the rim: wherever a read touched it, it turned into blue and orange dashes, most of all on the
    // small switches, whose border is brighter. So each point parts as far as all its reads stay above that line.
    // at: the point, the corner and how far inside the drop's edge the bar's lies.
    const LINE = 0.35, SOFT = 0.5;     // px, before the drop is scaled: kept clear of the line, and over how much the colours set in
    const _lines = new Map();
    // At u px from an end: where the drop's own edge is, and where the bar's line is seen.
    function edgesAt(u, h, r, e) {
        const x = Math.round(u * 8) / 8, key = [x, h, r, e].join();
        if (_lines.has(key)) return _lines.get(key);
        const rim = x <= 0 ? h : x < r ? r - Math.sqrt(r * r - (r - x) ** 2) : 0;
        let line = rim;
        while (line < h / 2 && line + FIELDS.page(spotAt(x, line, h, r), h, -1)[1] < e - LINE) line += 0.05;
        _lines.set(key, [rim, line]);
        return [rim, line];
    }
    function partedOutside(g, h, side, { u, y, r, e }) {
        const high = Math.min(y, h - y), above = (x) => { const [rim, line] = edgesAt(x, h, r, e); return high < rim ? -1 : line - high; };
        if (above(u) <= 0) return [0, 0];
        const free = (m) => [-1, -0.5, 0.5, 1].every((k) => above(u + k * m * READS) > 0);
        let m = SPLIT.reach * h * clamp(1 - g.d / (SPLIT.band * h), 0, 1);
        if (!free(m)) {
            let lo = 0, hi = m;
            for (let i = 0; i < 7; i++) { const mid = (lo + hi) / 2; if (free(mid)) lo = mid; else hi = mid; }
            m = lo;
        }
        return [Math.sign(y - h / 2) * m * clamp(above(u) / SOFT, 0, 1), 0];
    }
    // The most each one bends, x the height: the tighter the range, the finer a map's 255 steps.
    const PEAK = { page: 0, label: LABEL.reach, split: SPLIT.reach, hue: SPLIT.reach };
    for (let d = 0; d < 0.5; d += 0.005) PEAK.page = Math.max(PEAK.page, pageBend(d, 1));

    // One map per field, height and corner: two end caps and a middle column that stretches, so
    // a new width is a few attributes and never a new map.
    // Worked out once, in short turns while nothing else goes on, and kept in the browser: done for
    // every bar as the page opened, it held the whole page back by 100-600ms, each time.
    const _maps = new Map(), _jobs = [];
    const SAVED = 'drop-maps:' + (() => {
        const src = [curve, pageBend, labelBend, bent, parted, edgesAt, partedOutside, spotAt].join() + JSON.stringify([PAGE, LABEL, SPLIT, HOLD, EASE, LINE, SOFT]);
        let n = 5381;
        for (let i = 0; i < src.length; i++) n = (Math.imul(n, 33) ^ src.charCodeAt(i)) >>> 0;
        return n.toString(36);
    })();
    let _saved = null, _working = false;
    function saved() {
        if (_saved) return _saved;
        _saved = {};
        try {
            _saved = JSON.parse(localStorage.getItem(SAVED)) || {};
            for (const k of Object.keys(localStorage)) if (k.startsWith('drop-maps:') && k !== SAVED) localStorage.removeItem(k);
        } catch (_) { /* storage blocked or broken: worked out again */ }
        return _saved;
    }
    function work(until) {
        while (_jobs.length && until()) _jobs.shift()();
        if (_jobs.length || !_saved) return;
        try { localStorage.setItem(SAVED, JSON.stringify(_saved)); } catch (_) { /* full */ }
    }
    function later() {
        if (_working) return;
        _working = true;
        const turn = (d) => {
            let first = true;
            work(() => { const go = first || (d && d.timeRemaining() > 8); first = false; return go; });
            if (_jobs.length) idle(turn); else _working = false;
        };
        const idle = (f) => (window.requestIdleCallback ? requestIdleCallback(f, { timeout: 400 }) : setTimeout(f, 30));
        idle(turn);
    }
    function mapFor(kind, h, r, e = 0) {
        const S = Math.max(2, (window.devicePixelRatio || 1) * 2), key = [kind, h, r, e.toFixed(2), S].join('|');
        if (_maps.has(key)) return _maps.get(key);
        const mid = h / 2, nx = Math.round((mid + 1) * S), ny = Math.round(h * S), W = nx / S;
        const scale = PEAK[kind] * h * 4.08;      // only the middle half of the codes is used, see liquid.js tilePixels
        // Both planes, across and down, of one part of the drop.
        const planes = (w, spot, side) => {
            const cv = document.createElement('canvas');
            cv.width = w; cv.height = ny;
            // In the computer's memory: read back from the graphics card, each of these held the page for
            // 15-50ms, right when somebody made the first clicks.
            const c = cv.getContext('2d', { willReadFrequently: true }), both = [c.createImageData(w, ny), c.createImageData(w, ny)];
            for (let j = 0, p = 0; j < ny; j++) for (let i = 0; i < w; i++, p += 4) {
                const u = spot((i + 0.5) / S), y = (j + 0.5) / ny * h, v = FIELDS[kind](spotAt(u, y, h, r), h, side, { u, y, r, e });
                both.forEach(({ data }, a) => {
                    data[p] = data[p + 1] = data[p + 2] = clamp(Math.round(255 * (0.5 + v[a] / scale)), 0, 255);
                    data[p + 3] = 255;
                });
            }
            return both.map((im) => { c.putImageData(im, 0, 0); return cv.toDataURL(); });
        };
        const m = { scale, src: saved()[key] || null };
        // Decoded before use: a map that is still loading bends nothing.
        const decoded = () => Promise.all(Object.values(m.src).map((u) => { const i = new Image(); i.src = u; return i.decode().catch(() => {}); }));
        m.ready = m.src ? decoded() : new Promise((done) => {
            const src = {}, part = (name, ...a) => () => { [src['x' + name], src['y' + name]] = planes(...a); };
            _jobs.push(part('m', 1, () => mid, 1), part('l', nx, (x) => x, -1), part('r', nx, (x) => W - x, 1), () => {
                m.src = src;
                const all = saved();
                if (Object.keys(all).length >= 48) for (const k in all) delete all[k];
                all[key] = src;
                done(decoded());
            });
            later();
        });
        _maps.set(key, m);
        if (_maps.size > 48) _maps.delete(_maps.keys().next().value);
        return m;
    }

    // ------------------------------------------------------------------ filters
    let _svg = null, _seq = 0;
    function mk(tag, attrs) {
        const e = document.createElementNS(NS, tag);
        for (const k in attrs) e.setAttribute(k, attrs[k]);
        return e;
    }
    // One filter with a bend's map in it. Every result read twice is run twice (liquid.js
    // STAGES), so the colour split is a filter of its own after the bend.
    function filterStage(id) {
        if (!_svg) {
            _svg = mk('svg', { 'aria-hidden': 'true', style: 'position:absolute;width:0;height:0;overflow:hidden' });
            document.body.appendChild(_svg);
        }
        const f = _svg.appendChild(mk('filter', {
            id, x: 0, y: 0, width: 1, height: 1, filterUnits: 'userSpaceOnUse', primitiveUnits: 'userSpaceOnUse', 'color-interpolation-filters': 'sRGB',
        }));
        const add = (tag, attrs) => f.appendChild(mk(tag, attrs));
        const matrix = (from, values, result) => add('feColorMatrix', { in: from, type: 'matrix', values, result });
        const blend = (a, b, k2, k3, result) => add('feComposite', { in: a, in2: b, operator: 'arithmetic', k1: 0, k2, k3, k4: 0, result });
        const img = {}, bends = [];
        let middle = null;
        add('feFlood', { 'flood-color': 'rgb(128,128,128)', result: 'zero' });
        for (const k of ['xm', 'xl', 'xr', 'ym', 'yl', 'yr']) img[k] = add('feImage', { preserveAspectRatio: 'none', result: k });
        const merge = (result, parts) => { const m = add('feMerge', { result }); for (const p of parts) m.appendChild(mk('feMergeNode', { in: p })); };
        merge('mx', ['zero', 'xm', 'xl', 'xr']);
        merge('my', ['zero', 'ym', 'yl', 'yr']);
        return {
            f, matrix, blend,
            // One read, from a map of its own: the grey planes with y in alpha and x in grey (alpha
            // keeps all its steps, and the bar's long edges bend up and down), moved by `jitter`.
            bend(k, result, from = 'SourceGraphic', jitter = [0, 0]) {
                const y = matrix('my', '0', result + 'a'), x = matrix('mx', '0', result + 'o');
                add('feComposite', { in: result + 'o', in2: result + 'a', operator: 'in', result: result + 'm' });
                const read = add('feDisplacementMap', { in: from, in2: result + 'm', scale: 0, xChannelSelector: 'G', yChannelSelector: 'A', result });
                bends.push({ read, x, y, k, jitter });
            },
            // The mean of the eight reads of a bend, in pairs.
            average(from) {
                let row = JITTER.map((by, i) => { this.bend(1, 't' + i, from, by); return 't' + i; });
                while (row.length > 1) row = row.filter((_, i) => i % 2 === 0).map((a, i) => {
                    const to = row.length === 2 ? 'out' : a + 'm';
                    blend(a, row[i * 2 + 1], 0.5, 0.5, to);
                    return to;
                });
            },
            soften(result, by) { add('feGaussianBlur', { in: 'SourceGraphic', stdDeviation: by, result }); },
            // `rim` along the edges, the untouched picture inside them. inset: [ends, long
            // sides], x the height.
            keepMiddle(rim, inset, feather) {
                middle = { f: add('feFlood', { 'flood-color': '#000', result: 'box' }), inset };
                add('feGaussianBlur', { in: 'box', stdDeviation: feather, result: 'inner' });
                add('feComposite', { in: 'SourceGraphic', in2: 'inner', operator: 'in', result: 'sharp' });
                add('feComposite', { in: rim, in2: 'inner', operator: 'out', result: 'edge' });
                blend('sharp', 'edge', 1, 1, 'all');
            },
            use(map) { for (const k in img) img[k].setAttribute('href', map.src[k]); },
            // off: where the filter's own origin lies against the drop's corner (liquid.js edgeOffset).
            place(w, h, off = [0, 0]) {
                const c = h / 2, at = {};
                for (const k of ['x', 'y']) Object.assign(at, { [k + 'l']: [0, c + 1], [k + 'r']: [w - c - 1, c + 1], [k + 'm']: [c, w - h] });
                const [ex, ey] = off;
                f.setAttribute('width', (w + ex + 1).toFixed(2));
                f.setAttribute('height', (h + ey + 1).toFixed(2));
                if (middle) {
                    const [ix, iy] = middle.inset.map((v) => v * h);
                    middle.f.setAttribute('x', ix.toFixed(2));
                    middle.f.setAttribute('y', iy.toFixed(2));
                    middle.f.setAttribute('width', Math.max(0.01, w - 2 * ix).toFixed(2));
                    middle.f.setAttribute('height', Math.max(0.01, h - 2 * iy).toFixed(2));
                }
                for (const k in img) {
                    img[k].setAttribute('x', (at[k][0] + ex).toFixed(3));
                    img[k].setAttribute('y', ey.toFixed(3));
                    img[k].setAttribute('width', Math.max(0.01, at[k][1]).toFixed(2));
                    img[k].setAttribute('height', h);
                }
            },
            // zoom: screen pixels per px of the drop, across and down.
            strength(s, zoom) {
                for (const { read, x, y, k, jitter } of bends) {
                    read.setAttribute('scale', (s * k).toFixed(3));
                    // Neutral grey is 128 of 255, a hair over the half that means "stay".
                    const move = (i) => (clamp(jitter[i] / zoom[i] / Math.max(Math.abs(s * k), 0.01), -0.2, 0.2) - 0.5 / 255).toFixed(5);
                    const gx = '1 0 0 0 ' + move(0);
                    x.setAttribute('values', `${gx}  ${gx}  ${gx}  0 0 0 0 1`);
                    y.setAttribute('values', `0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  1 0 0 0 ${move(1)}`);
                }
            },
        };
    }

    // The drop's glass: worn only while it is lifted.
    function lensFor(st) {
        const id = 'drop-' + (++_seq), page = filterStage(id + '-page'), split = filterStage(id + '-split'), hue = filterStage(id + '-hue'), label = filterStage(id + '-label');
        page.average();
        for (const stage of [split, hue]) {
            SPECTRUM.forEach(([t, r, g, b], i) => {
                if (t) stage.bend(t * READS, 's' + i);
                stage.matrix(t ? 's' + i : 'SourceGraphic', `${r.toFixed(3)} 0 0 0 0  0 ${g.toFixed(3)} 0 0 0  0 0 ${b.toFixed(3)} 0 0  0 0 0 ${(1 / 7).toFixed(5)} 0`, 'c' + i);
                if (i) stage.blend(i > 1 ? 'sum' + (i - 1) : 'c0', 'c' + i, 1, 1, 'sum' + i);
            });
            const full = [1, 2, 3].map((c) => (7 / sumOf(c)).toFixed(3));
            stage.matrix('sum6', `${full[0]} 0 0 0 0  0 ${full[1]} 0 0 0  0 0 ${full[2]} 0 0  0 0 0 1 0`, 'whole');
        }
        // The fold squeezes several rows of a letter into one, and Chromium picks a single pixel of
        // them: specks. Folded letters are read from a soft copy; the sharp ones cover the middle.
        label.soften('soft', 0.3);
        label.average('soft');
        label.keepMiddle('out', [LABEL.band, -0.2], 0.8);
        const all = [page, label, split, hue];
        let pm = null, lm = null, sm = null, hm = null, worn = false, box = '', bent = '';
        const lens = {
            ready: false,
            // e: how far inside the lifted drop's edge the bar's own lies; full: the same on the screen.
            shape(h, r, e, full) {
                lens.full = full;
                const p = mapFor('page', h, r), l = mapFor('label', h, r), c = mapFor('split', h, r), u = mapFor('hue', h, r, e);
                if (p === pm && l === lm && u === hm) return;
                pm = p; lm = l; sm = c; hm = u;
                Promise.all([p.ready, l.ready, c.ready, u.ready]).then(() => {
                    if (pm !== p || lm !== l || hm !== u) return;
                    page.use(p); hue.use(u); split.use(c); label.use(l);
                    box = bent = '';
                    lens.ready = true;
                });
            },
            // edge: how far into a screen pixel its left and top edges fall, in its own px.
            draw(w, h, lift, out, zoom, edge) {
                const on = lift > 0.003 && lens.ready;
                if (on) {
                    const past = clamp(out / OUT, 0, 1), apart = lens.full > 0 ? clamp((out / lens.full - 0.7) / 0.3, 0, 1) : 0,       // flatter than it is meant to be, the bar's line is elsewhere
                         bend = lift * (BEND_IN + (1 - BEND_IN) * past * past * (3 - 2 * past));
                    const b = [w, h, ...edge].map((v) => v.toFixed(2)).join(' '), s = lift.toFixed(3) + ' ' + bend.toFixed(3) + ' ' + apart.toFixed(2) + ' ' + zoom.map((z) => z.toFixed(2)).join(' ');
                    if (b !== box) { box = b; page.place(w, h, edge); hue.place(w, h, edge); split.place(w, h); label.place(w, h); }
                    if (s !== bent) { bent = s; page.strength(pm.scale * bend, zoom); hue.strength(hm.scale * lift * apart, zoom); split.strength(sm.scale * lift, zoom); label.strength(lm.scale * lift, zoom); }
                }
                if (on === worn) return;
                worn = on;
                // Unbent at lift 0, and it does nothing else: putting it on or off never shows.
                st.thumb.style.backdropFilter = on ? `url(#${page.f.id}) url(#${hue.f.id})` : '';
                st.labels.style.filter = on ? `url(#${label.f.id}) url(#${split.f.id})` : '';
            },
            destroy() { for (const f of all) f.f.remove(); },
        };
        return lens;
    }

    // ------------------------------------------------------------------ parts
    // Plain spans with the label's own type, never clones of the buttons: a copy carrying the
    // segment's classes would match every selector aimed at the real thing.
    const FONT = ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing', 'lineHeight', 'textTransform', 'fontFeatureSettings'];
    function span(cls, parent) {
        const e = document.createElement('span');
        e.className = cls;
        e.setAttribute('aria-hidden', 'true');
        return parent.appendChild(e);
    }
    function build(st) {
        const th = st.thumb;
        th.classList.add('drop');
        th.textContent = '';                // the first-paint parts (_shell_nav_open.html)
        span('drop-fill', th);
        st.labels = span('drop-labels', th);
        st.strip = span('drop-strip', st.labels);
        span('drop-rim', th);
        st.copies = st.o.items().map((b) => {
            const c = span('drop-label', st.strip), cs = getComputedStyle(b);
            for (const k of FONT) c.style[k] = cs[k];
            const word = span('', c);
            for (const n of b.childNodes) word.appendChild(n.cloneNode(true));
            c.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
            return c;
        });
        const glow = span('drop-glow', st.g);
        st.g.insertBefore(glow, th);
        st.light = glow.appendChild(document.createElement('i'));
    }
    // PIXELS: Chrome keeps lines of text on whole screen pixels, and drops the fraction of a
    // pixel an element starts at as soon as the element is scaled. The pill, its label and its
    // rim therefore jumped by up to a pixel as a motion began and ended. So:
    //   - every scaled part starts on a whole pixel, and a label's own fraction sits inside it;
    //   - the pill rests on the grid, and its layout box is always whole pixels wide (render);
    //   - labels grow from their baseline, which then never changes rows.
    let _text = null;
    // Where a segment's text stands, as a share of its height.
    function baselineOf(e) {
        const r = document.createRange(), cs = getComputedStyle(e), box = e.getBoundingClientRect();
        r.selectNodeContents(e);
        const line = r.getBoundingClientRect();
        if (!e.textContent.trim() || !line.height) return 0.5;     // an icon
        _text = _text || document.createElement('canvas').getContext('2d');
        _text.font = cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily;
        const m = _text.measureText('x'), up = m.fontBoundingBoxAscent;
        return (line.top - box.top + line.height * up / (up + m.fontBoundingBoxDescent)) / box.height;
    }
    // Every box the frames need, read once: nothing is measured while it moves.
    function measure(st) {
        const g = st.g, th = st.thumb, gs = getComputedStyle(g), px = (v) => parseFloat(v) || 0;
        const items = st.o.items(), on = st.o.active() || items[0];
        // clientLeft rounds the 0.8px a 1px border really is at 125%, and the copies sat a pixel off.
        // A card growing into place scales every rect in it: taken out again, or the pill stays
        // a few px too narrow. (bind measures once more when entrances are over.)
        const G = g.getBoundingClientRect(), grown = G.width / g.offsetWidth, zoom = Math.abs(grown - 1) > 0.01 ? grown : 1;
        const rectOf = (e) => {
            const r = e.getBoundingClientRect();
            return { left: G.left + (r.left - G.left) / zoom, top: G.top + (r.top - G.top) / zoom, width: r.width / zoom, height: r.height / zoom };
        };
        const box = rectOf(on);
        if (!(box.height > 0)) return false;
        const ox = px(gs.borderLeftWidth) - g.scrollLeft, oy = px(gs.borderTopWidth);
        const dpr = st.dpr = window.devicePixelRatio || 1;
        // The bar's px to the nearest that lie on a screen pixel. Scrolling moves whole pixels.
        const grid = (from) => (v) => Math.round((from + v) * dpr) / dpr - from;
        st.onGrid = grid(G.left + ox);
        st.x0 = st.onGrid(0);
        const down = grid(G.top + oy + (st.o.nav ? 0 : window.scrollY)), top = down(box.top - G.top - oy);
        st.h = +(down(box.top + box.height - G.top - oy) - top).toFixed(3);
        const radius = getComputedStyle(on).borderTopLeftRadius;
        st.from = [G.left + ox, G.top + oy + top];      // where the bar's px start on the screen, and the pill's top
        Object.assign(th.style, { left: st.x0.toFixed(3) + 'px', top: top.toFixed(3) + 'px', bottom: 'auto', height: st.h + 'px', borderRadius: radius });
        st.segs = items.map((b, i) => {
            const r = rectOf(b), copy = st.copies[i], x = r.left - G.left - ox;
            const l = st.onGrid(x), right = st.onGrid(x + r.width);
            if (copy) {
                const y = r.top - G.top - oy, t = down(y);
                Object.assign(copy.style, {
                    left: (l - st.x0).toFixed(3) + 'px', top: (t - top).toFixed(3) + 'px',
                    width: r.width.toFixed(3) + 'px', height: r.height.toFixed(3) + 'px',
                    transformOrigin: '50% ' + (y - t + baselineOf(b) * r.height).toFixed(2) + 'px',
                });
                Object.assign(copy.firstChild.style, { left: (x - l).toFixed(3) + 'px', top: (y - t).toFixed(3) + 'px' });
            }
            return { b, l: b.offsetLeft, w: b.offsetWidth, x: l, xw: right - l, cut: '', on: b.classList.contains('seg-cut') };
        });
        // A bar that scrolls (narrow window) clips what sticks out: there it fills the bar at most.
        const scrolls = g.scrollWidth > g.clientWidth + 1, over = scrolls ? g.clientHeight / g.offsetHeight : st.o.nav ? LIFT_NAV : LIFT_SEG;
        st.bar = g.offsetHeight;
        st.grow = Math.max(0, (over * st.bar - st.h) / 2);
        // Braking makes it taller, as far as the window's edge above the topbar leaves room.
        const room = 2 * (G.top + g.offsetHeight / 2) / (st.h + 2 * st.grow) - 1;
        st.tall = scrolls ? 0 : st.o.nav ? clamp(room / BRAKING.cross, 0, 1) : 1;
        if (st.lens) st.lens.shape(st.h, Math.min(px(radius), st.h / 2), st.h * (1 - 1 / over) / 2, st.bar * (over - 1) / 2);
        return true;
    }

    // ------------------------------------------------------------------ motion
    // Every target can change in flight, and the speed carries over. In substeps of at most 4ms that add up
    // to the real frame time: what flexes it is the change of its speed, which is only known step by step.
    function step(st, dt) {
        Motion.step(st, 'c', 'vc', st.tc, st.travel, dt);
        Motion.step(st, 'w', 'vw', st.tw, st.travel, dt);
        Motion.step(st, 'lift', 'vlift', st.up ? 1 : 0, st.up ? LIFT_IN : LIFT_OUT, dt);
        const q = 1 - Math.pow(0.7, dt * 120), was = Math.abs(st.speed);
        st.speed += (st.vc - st.speed) * q;
        st.acc += ((Math.abs(st.speed) - was) / dt - st.acc) * q;
        Motion.step(st, 'flex', 'vflex', Math.abs(st.acc) < 60 ? 0 : Math.tanh(st.acc / ACC_FULL), FLEX, dt);
    }
    const near = (x, to, v, dx, dv) => Math.abs(to - x) < dx && Math.abs(v) < dv;
    function settled(st) {
        return near(st.c, st.tc, st.vc, 0.05, 1) && near(st.w, st.tw, st.vw, 0.05, 1)
            && near(st.lift, st.up ? 1 : 0, st.vlift, 0.002, 0.02) && near(st.flex, 0, st.vflex, 0.004, 0.05);
    }
    function rest(st) {
        Object.assign(st, { c: st.tc, w: st.tw, lift: st.up ? 1 : 0 });
        st.flex = st.speed = st.acc = st.vc = st.vw = st.vlift = st.vflex = 0;
    }
    function tick(st, t) {
        st.raf = 0;
        if (st.dead) return;
        if (st.up && !st.pressed && performance.now() >= st.holdUntil) st.up = false;
        // Under a finger it has to keep up; on its own way a late frame is no leap. A page change makes the most of them.
        const dt = Motion.beat(st, t, !st.pressed), n = Math.ceil(dt / 0.004);
        for (let i = 0; i < n; i++) step(st, dt / n);
        const still = settled(st);
        if (still) rest(st);
        render(st);
        if (!still || (st.up && !st.pressed)) st.raf = LiquidMotion.frame(st.g, (now) => tick(st, now));
    }
    function wake(st) {
        if (st.raf || st.dead) return;
        st.last = 0;
        st.raf = LiquidMotion.frame(st.g, (t) => tick(st, t));
    }

    function render(st) {
        if (!(st.w > 0) || (!st.segs && !measure(st))) return;
        const { o, h, thumb: th } = st, calm = reduced();
        const lift = calm ? 0 : st.lift, lc = clamp(lift, 0, 1), flex = calm ? 0 : clamp(st.flex, -1.25, 1.25);
        const shape = flex > 0 ? SPEEDING : BRAKING, f = Math.abs(flex);
        const long = 1 + shape.long * f, tall = 1 + shape.cross * f * (flex < 0 ? st.tall : 1);
        // Lifting grows it by the same px on every side: an even scale over a narrower box, so
        // its ends stay round and one map serves the whole flight. Flex stretches the result.
        const grow = st.grow * lift, sc = 1 + 2 * grow / h, box = Math.max(h, (st.w + 2 * grow) / sc);
        const w = Math.round(box * st.dpr) / st.dpr, sx = sc * long * box / w, sy = sc * tall, half = w * sx / 2;
        const cx = st.c - st.x0;
        o.write(cx - w / 2, w);
        th.style.scale = sx.toFixed(5) + ' ' + sy.toFixed(5);
        // The green labels stay where the real ones are, whatever the drop does around them.
        // (0.004: a baseline right between two rows falls the way the real label's does.)
        st.strip.style.transform = `translate(${(w / 2 - cx / sx).toFixed(4)}px, ${(h / 2 * (1 - 1 / sy) + 0.004).toFixed(4)}px) scale(${(1 / sx).toFixed(6)}, ${(1 / sy).toFixed(6)})`;
        const ls = lc.toFixed(3);
        if (ls !== st.shown) {
            st.shown = ls;
            th.style.setProperty('--drop-lift', ls);
            for (const c of st.copies) c.style.scale = (1 + LABEL_MAG * lc).toFixed(4);
        }
        if (st.lens) {
            const edge = [LiquidGlass.edgeOffset(st.from[0] + st.c - half, sx), LiquidGlass.edgeOffset(st.from[1] + h / 2 * (1 - sy), sy)];
            st.lens.draw(w, h, lc, (h * sy - st.bar) / 2, [sx * st.dpr, sy * st.dpr], edge);
        }
        cut(st, st.c - half, st.c + half);
    }
    // The real labels are cut away under the drop: inside it only the green copies show, or a
    // word would read twice. [--seg-a, --seg-b] is the window in each segment's own px.
    function cut(st, x0, x1) {
        for (const s of st.segs) {
            const a = x0 - s.l, b = x1 - s.l, on = b > 1.5 && a < s.w - 1.5;   // a 1px brush is no cover
            if (on !== s.on) { s.on = on; s.b.classList.toggle('seg-cut', on); }
            const key = on ? a.toFixed(1) + ' ' + b.toFixed(1) : s.cut;
            if (key === s.cut) continue;
            s.cut = key;
            s.b.style.setProperty('--seg-a', a.toFixed(1) + 'px');
            s.b.style.setProperty('--seg-b', b.toFixed(1) + 'px');
        }
    }

    // ------------------------------------------------------------------ gesture
    // Client x to the bar's own px (it may be scrolled).
    function barX(st, x) {
        return x - st.g.getBoundingClientRect().left + st.g.scrollLeft - st.g.clientLeft;
    }
    function nearest(st, x) {
        const far = (s) => Math.max(s.l - x, x - s.l - s.w, 0);
        return st.segs.reduce((a, s) => (far(s) < far(a) ? s : a)).b;
    }
    function moveLight(st, e) {
        const r = st.g.getBoundingClientRect();
        st.light.style.left = (e.clientX - r.left).toFixed(1) + 'px';
        st.light.style.top = (e.clientY - r.top).toFixed(1) + 'px';
    }
    // It comes up under the pointer, and spreads through the bar as it goes.
    function shine(st, on) {
        if (reduced()) return;
        if (st.shining) st.shining.cancel();
        const a = st.shining = st.light.animate(
            on ? [{ opacity: 0, scale: 0.6 }, { opacity: 1, scale: 1 }] : [{ opacity: 1, scale: 1 }, { opacity: 0, scale: 3 }],
            { duration: on ? 110 : 520, easing: Motion.OUT, fill: on ? 'forwards' : 'none' });
        if (!on) a.onfinish = () => { st.shining = null; };
    }
    function down(st, e) {
        // With a modifier the click opens a new tab: nothing here is being picked.
        if (e.button !== 0 || !e.isPrimary || e.ctrlKey || e.metaKey || e.shiftKey) return;
        const seg = e.target.closest('button, a'), g = st.g;
        if (!st.o.items().includes(seg) || (!st.segs && !measure(st))) return;
        if (_jobs.length) work(() => true);      // picked up before its lens was worked out: now
        st.pressed = st.up = true;
        st.holdUntil = performance.now() + MIN_LIFT;
        moveLight(st, e);
        shine(st, true);
        // On a bar that scrolls (narrow window), a swipe on any other tab scrolls it.
        const swipe = e.pointerType === 'touch' && g.scrollWidth > g.clientWidth + 1;
        if (!reduced() && (seg === st.o.active() || !swipe)) {
            st.drag = { x0: e.clientX, grab: barX(st, e.clientX) - seg.offsetLeft - seg.offsetWidth / 2, moved: false };
            to(st, seg.offsetLeft, seg.offsetWidth, true);
        }
        wake(st);
        const move = (ev) => {
            const d = st.drag;
            if (!d || ev.pointerId !== e.pointerId || (!d.moved && Math.abs(ev.clientX - d.x0) <= DRAG_SLOP)) return;
            if (!st.segs && !measure(st)) return;       // a late font or a resize, in the middle of the drag
            d.moved = true;
            const mid = (s) => s.l + s.w / 2, lo = mid(st.segs[0]), hi = mid(st.segs[st.segs.length - 1]);
            const x = barX(st, ev.clientX) - d.grab, inside = clamp(x, lo, hi), past = x - inside;
            const over = nearest(st, inside);
            moveLight(st, ev);
            // Past the ends it rubber-bands.
            to(st, inside + 12 * Math.tanh(past / 36) - over.offsetWidth / 2, over.offsetWidth, true, DRAG);
        };
        const up = (ev) => {
            if (ev.pointerId !== e.pointerId) return;
            window.removeEventListener('pointermove', move, true);
            window.removeEventListener('pointerup', up, true);
            window.removeEventListener('pointercancel', up, true);
            const d = st.drag;
            st.pressed = false;
            st.drag = null;
            shine(st, false);
            wake(st);
            if (!d) return;
            const r = g.getBoundingClientRect();
            const kept = ev.type === 'pointerup' && ev.clientY > r.top - LET_GO && ev.clientY < r.bottom + LET_GO;
            if (kept && !d.moved && seg.contains(ev.target)) return;    // a tap: its click selects
            const target = kept && d.moved ? nearest(st, st.c) : st.o.active();
            if (target) to(st, target.offsetLeft, target.offsetWidth, true, RELEASE);
            if (target && target !== st.o.active()) st.o.select(target);
            // The click a drag ends in goes to whatever is under the pointer: swallow it. Our
            // own select click is untrusted and passes.
            st.swallow = true;
            setTimeout(() => { st.swallow = false; }, 0);
        };
        window.addEventListener('pointermove', move, true);
        window.addEventListener('pointerup', up, true);
        window.addEventListener('pointercancel', up, true);
    }

    // ------------------------------------------------------------------ control
    // Send the drop to a box in the bar's px, or put it there.
    function to(st, x, w, animate, travel) {
        if (!st.segs && !measure(st)) return;
        // Asked for in whole px (offsetLeft); it rests on the segment's real box, on the grid.
        const seg = travel !== DRAG && st.segs.find((s) => Math.abs(s.l - x) < 1 && Math.abs(s.w - w) < 1);
        if (seg) { x = seg.x; w = seg.xw; st.aim = seg.b; }
        const c = x + w / 2, same = Math.abs(c - st.tc) < 0.5 && Math.abs(w - st.tw) < 0.5;
        // A late "put it there" for where it is already flying must not cut the flight short.
        if (same && st.raf && !travel) return;
        st.tc = c;
        st.tw = w;
        st.travel = travel || TAP;
        if (animate && st.w > 0 && !reduced()) { wake(st); return; }
        Object.assign(st, { c, w, vc: 0, vw: 0, speed: 0, acc: 0 });
        render(st);
    }

    const _all = new Set();
    function destroy(st) {
        st.dead = true;
        if (st.raf) LiquidMotion.unframe(st.raf);
        if (st.lens) st.lens.destroy();
        _all.delete(st);
    }
    // Controls come and go, with their page or drawn anew on it. Not those of the page that is kept (dive.js):
    // they came back dead, and their thumb no longer moved.
    const sweep = () => { for (const st of _all) if (!st.g.isConnected && !Dive.holds(st.g)) destroy(st); };
    onPageGone(sweep);
    // The boxes changed (a late font, a zoom): measure again, and stay on the same segment.
    function forget(st) {
        st.segs = null;
        if (!(st.w > 0) || st.drag) return;
        const a = st.aim;
        if (a) to(st, a.offsetLeft, a.offsetWidth, !!st.raf); else to(st, st.tc - st.tw / 2, st.tw, !!st.raf);
    }
    window.addEventListener('resize', () => { for (const st of _all) forget(st); }, { passive: true });

    // o: { thumb, items(), active(), write(x, w), select(item), nav }
    function bind(g, o) {
        sweep();
        const st = {
            g, o, thumb: o.thumb, segs: null, dpr: 1, onGrid: null, x0: 0, from: [0, 0], h: 0, bar: 0, grow: 0, tall: 1, lens: null, dead: false,
            c: 0, w: 0, vc: 0, vw: 0, tc: 0, tw: 0, travel: TAP,
            lift: 0, vlift: 0, up: false, holdUntil: 0,
            flex: 0, vflex: 0, speed: 0, acc: 0,
            pressed: false, drag: null, aim: null, swallow: false, raf: 0, last: 0, shown: '',
        };
        _all.add(st);
        g.classList.add('seg-ctl');
        for (const it of o.items()) {
            it.setAttribute('data-no-press', '');      // the control presses as a whole
            it.dataset.revealInit = '1';               // and never lights up one segment's border
            if (it.tagName === 'A') it.setAttribute('draggable', 'false');
        }
        build(st);
        if (LiquidGlass.supported) st.lens = lensFor(st);
        g.addEventListener('pointerdown', (e) => down(st, e));
        g.addEventListener('dragstart', (e) => e.preventDefault());
        g.addEventListener('click', (e) => {
            if (st.swallow && e.isTrusted) { e.preventDefault(); e.stopImmediatePropagation(); }
        }, true);
        new ResizeObserver(() => forget(st)).observe(g);
        if (document.fonts) document.fonts.ready.then(() => forget(st));
        setTimeout(() => { if (!st.dead && g.isConnected) forget(st); }, 1300);      // entrances are over
        return {
            // While it is held it follows the pointer; letting go puts it right.
            to(x, w, animate) { if (!st.drag) to(st, x, w, animate); },
            // Picked up and let go without a pointer, light and all (rehearse.js).
            pick() {
                if (_jobs.length) work(() => true);
                const r = g.getBoundingClientRect();
                moveLight(st, { clientX: r.left + r.width / 4, clientY: r.top + r.height / 2 });
                shine(st, true);
                st.up = true;
                st.holdUntil = Infinity;
                wake(st);
            },
            leave() { shine(st, false); st.holdUntil = 0; wake(st); },
            ready: () => !st.lens || st.lens.ready,
            forget: () => forget(st),
            destroy: () => destroy(st),
            // A control re-rendered by an htmx swap goes on where its predecessor was.
            state: () => ({ c: st.c, w: st.w, vc: st.vc, vw: st.vw, lift: st.lift, vlift: st.vlift, flex: st.flex, vflex: st.vflex, speed: st.speed, up: st.up, holdUntil: st.holdUntil }),
            resume(s) { Object.assign(st, s); render(st); wake(st); },
        };
    }

    return { bind };
})();
window.Drop = Drop;
