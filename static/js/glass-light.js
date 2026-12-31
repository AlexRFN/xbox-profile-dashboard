/*
 * Cover light — covers light the page around them, and the glass shows the lit page.
 *
 * Opt in from a template: put data-light on the element that holds the cover <img>
 * (data-light="green": Xbox green from there, whatever the picture),
 * anywhere inside a GPU glass panel (glass-core.js GLASS_SEL).
 *
 * Loaded before glass-core.js, whose shader includes it. This file owns the covers' colours
 * (a texture array, one small layer each) and how brightly each one glows. The renderer
 * draws them into one small layer, the light field (FIELD_WGSL); the page and the glass both
 * read it through lightPage() (MIX_WGSL), so a card shows its neighbours' light as well.
 */
(function (global) {
    'use strict';

    var SIZE = 16, MIPS = 5;            // 16px of cover, down to the one colour that stands for it
    var LAYERS = 96;                    // covers held at once: about three screens of the grid
    var IN_FLIGHT = 4;                  // covers read at a time, in a worker
    var EASE_S = 0.22;                  // how fast a glow comes on
    var UP_S = 0.30, DOWN_S = 0.75;     // under the pointer: it spreads quickly and lingers, like ink
    var REST = 0.36;                    // a cover nobody points at; the one under the pointer is at 1
    var DIMMED = 0.20;                  // the others while one is pointed at, so its colour has the room
    var GLOW_MAX = 0.98;                // the glow travels as the fraction behind a layer number
    var LUM = 0.17;                     // luminance of a glow, whatever its hue: white text on it keeps ~4.5:1

    // Lamps: a panel lit from inside in green, no cover needed. A filter that is set, the one button
    // a page is about (.lamp). LAMP: what can be lit; LIT: when it is. Soft enough to see the page
    // through it: from a glow of 0.36 on, a panel is all colour (washOf).
    var LAMP = '.fchip, .lamp', LIT = '.fchip.is-set, .lamp', LAMP_COLOUR = [0, 205, 122];
    var LAMP_LUM = 0.25, LAMP_REST = 0.29, LAMP_HOT = 0.44, LAMP_OFF = 0.1;   // its luminance; its glow, pointed at, disabled

    function s2l(c) { return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
    function l2s(c) { return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055; }
    function lum(r, g, b) { return 0.2126 * r + 0.7152 * g + 0.0722 * b; }

    // Cover pixels → the mip levels of its layer. Exposed as a whole, so a dark cover still
    // lights its card and a white one doesn't wash it out; the hues stay the cover's own.
    // The last level is its signature colour: the average of its strongest family of hues.
    // Averaged over all of it, a cover in teal and orange came out grey-brown.
    function toLevels(d) {
        var n = SIZE * SIZE, lin = new Float32Array(n * 3), lums = new Float32Array(n), i, k;
        for (i = 0; i < n; i++) {
            for (k = 0; k < 3; k++) lin[i * 3 + k] = s2l(d[i * 4 + k] / 255);
            lums[i] = lum(lin[i * 3], lin[i * 3 + 1], lin[i * 3 + 2]);
        }
        var bright = lums.slice().sort()[Math.floor(n * 0.9)];
        var expose = Math.min(2.5, LUM * 1.15 / Math.max(bright, 0.01));
        var sig = [0, 0, 0], sum = 0;
        for (i = 0; i < n * 3; i++) lin[i] = Math.min(1, lin[i] * expose);
        var FAM = 12, fam = new Float32Array(FAM * 4), k3;
        for (i = 0; i < n; i++) {
            var r = lin[i * 3], g = lin[i * 3 + 1], b = lin[i * 3 + 2], hi = Math.max(r, g, b), c = hi - Math.min(r, g, b);
            var chroma = c / Math.max(hi, 0.001), w = chroma * chroma * hi + 0.001;
            var h = c < 0.0001 ? 0 : hi === r ? ((g - b) / c + 6) % 6 : hi === g ? (b - r) / c + 2 : (r - g) / c + 4;
            var f4 = (Math.floor(h * FAM / 6) % FAM) * 4;
            fam[f4] += r * w; fam[f4 + 1] += g * w; fam[f4 + 2] += b * w; fam[f4 + 3] += w;
        }
        // The heaviest three neighbours; a cover split down the middle keeps one side whole.
        var best = 0, most = -1;
        for (i = 0; i < FAM; i++) {
            var around = fam[i * 4 + 3] + 0.8 * (fam[((i + 1) % FAM) * 4 + 3] + fam[((i + FAM - 1) % FAM) * 4 + 3]);
            if (around > most) { most = around; best = i; }
        }
        for (k3 = -1; k3 <= 1; k3++) {
            var o = ((best + k3 + FAM) % FAM) * 4;
            sig[0] += fam[o]; sig[1] += fam[o + 1]; sig[2] += fam[o + 2]; sum += fam[o + 3];
        }
        var top = Math.max(sig[0], sig[1], sig[2]) / sum;
        // Even by luminance, not by the brightest channel: yellow would glare where red glows.
        var lift = Math.min(6, 0.85 / Math.max(top, 0.02), LUM / Math.max(lum(sig[0], sig[1], sig[2]) / sum, 0.004)) / sum;
        var levels = [], size = SIZE, cur = lin;
        for (var m = 0; m < MIPS; m++) {
            if (m > 0) {
                var half = size >> 1, next = new Float32Array(half * half * 3);
                for (var y = 0; y < half; y++) for (var x = 0; x < half; x++) for (k = 0; k < 3; k++) {
                    var a = (y * 2 * size + x * 2) * 3 + k;
                    next[(y * half + x) * 3 + k] = (cur[a] + cur[a + 3] + cur[a + size * 3] + cur[a + size * 3 + 3]) / 4;
                }
                cur = next; size = half;
            }
            var out = new Uint8Array(size * size * 4);
            for (i = 0; i < size * size; i++) {
                for (k = 0; k < 3; k++) out[i * 4 + k] = Math.round(255 * l2s(m === MIPS - 1 ? sig[k] * lift : cur[i * 3 + k]));
                out[i * 4 + 3] = 255;
            }
            levels.push({ size: size, data: out });
        }
        return levels;
    }

    // Exponential, but never slower than `least` a second, so it arrives.
    function ease(v, to, dt, tau, least) {
        var gap = to - v, step = Math.max(Math.abs(gap) * (1 - Math.exp(-dt / tau)), least * dt);
        return Math.abs(gap) <= step ? to : v + Math.sign(gap) * step;
    }

    // hooks: upload(layer, levels), wake() — ask for frames
    function create(hooks) {
        var memo = new WeakMap();       // panel → its light, or null
        var boxes = new Map();          // kind and shape of card → where its cover sits
        var layers = new Map();         // cover url → { layer, used } ; layer -1 while loading
        var free = [], queue = [], busyLoads = 0, hot = null, rest = REST;
        // The first three are for the two greens and the mixture: after 93 covers there was none left for them, and a frame
        // without its green threw, each time.
        for (var i = LAYERS - 1; i >= 3; i--) free.push(i);
        // Reading a cover on the page's own thread cost a fast scroll a dozen frames.
        var worker = null, waiting = new Map();
        function read(url, done) {
            if (!worker) {
                worker = new Worker(URL.createObjectURL(new Blob([
                    'var SIZE=' + SIZE + ',MIPS=' + MIPS + ',LUM=' + LUM + ';',
                    'var s2l=' + s2l + ',l2s=' + l2s + ',lum=' + lum + ',toLevels=' + toLevels + ';',
                    'var ctx=new OffscreenCanvas(SIZE,SIZE).getContext("2d",{willReadFrequently:true});' +
                    // Its smallest file will do for 16px: the one shown was decoded a second time, 3ms each.
                    'onmessage=function(e){fetch(/store-images/.test(e.data)?e.data.replace(/&w=\\d+/,"&w=96"):e.data).then(function(r){return r.blob();})' +
                    '.then(function(b){return createImageBitmap(b,{resizeWidth:SIZE,resizeHeight:SIZE,resizeQuality:"medium"});})' +
                    '.then(function(b){ctx.clearRect(0,0,SIZE,SIZE);ctx.drawImage(b,0,0);b.close();' +
                    'postMessage({url:e.data,levels:toLevels(ctx.getImageData(0,0,SIZE,SIZE).data)});})' +
                    '.catch(function(){postMessage({url:e.data});});};'
                ], { type: 'text/javascript' })));
                worker.onmessage = function (e) {
                    var cb = waiting.get(e.data.url);
                    waiting.delete(e.data.url);
                    if (cb) cb(e.data.levels);
                };
            }
            waiting.set(url, done);
            worker.postMessage(url);
        }
        function takeLayer() {
            if (free.length) return free.pop();
            var oldest = null, key = null, now = performance.now();
            layers.forEach(function (e, k) { if (e.layer >= 0 && (!oldest || e.used < oldest.used)) { oldest = e; key = k; } });
            if (!oldest || now - oldest.used < 1000) return -1;     // all on screen: do without
            layers.delete(key);
            return oldest.layer;
        }
        function pump() {
            while (busyLoads < IN_FLIGHT && queue.length) {
                busyLoads++;
                start(queue.pop());             // newest first: that is what is on screen
            }
        }
        function start(job) {
            read(job.key, function (levels) {
                var layer = levels ? takeLayer() : -1;  // a cover that can't be read stays unlit
                if (layer >= 0) {
                    hooks.upload(layer, levels);
                    job.entry.layer = layer;
                    job.entry.levels = levels;      // to blend it with another's
                    job.entry.used = performance.now();
                    hooks.wake();
                } else if (levels) layers.delete(job.key);
                busyLoads--;
                pump();
            });
        }

        // A cover's colours by their address; asked for if they are not there yet.
        function coloursOf(key) {
            var e = layers.get(key);
            if (!e) { e = { layer: -1, used: 0 }; layers.set(key, e); queue.push({ key: key, entry: e }); pump(); }
            return e;
        }
        // Two covers in one layer, `t` of the second: what a card turns into on its way to another
        // picture's light. One went out before the other came on, and the page flared through.
        function blend(a, b, t) {
            hooks.upload(2, a.levels.map(function (l, i) {
                var d = new Uint8Array(l.data.length), o = b.levels[i].data;
                for (var n = 0; n < d.length; n++) d[n] = Math.round(l.data[n] + (o[n] - l.data[n]) * t);
                return { size: l.size, data: d };
            }));
            return 2;
        }

        // One layer of green, as bright as asked, for as long as the page lives.
        var greens = {};
        function greenLayer(bright) {
            if (greens[bright] >= 0) return greens[bright];
            var c = LAMP_COLOUR.map(function (v) { return s2l(v / 255); }), k = bright / lum(c[0], c[1], c[2]), levels = [];
            c = c.map(function (v) { return Math.round(255 * l2s(Math.min(1, v * k))); });
            for (var size = SIZE; size >= 1; size >>= 1) {
                var d = new Uint8Array(size * size * 4);
                for (var i = 0; i < size * size; i++) d.set([c[0], c[1], c[2], 255], i * 4);
                levels.push({ size: size, data: d });
            }
            greens[bright] = Object.keys(greens).length;
            hooks.upload(greens[bright], levels.slice(0, MIPS));
            return greens[bright];
        }
        var switched = new MutationObserver(function () { hooks.wake(); });

        var api = {
            busy: false,                // some glow is still on its way
            // Covers whose colour is in the background now (drawn by glass-flow.js). They live
            // on their own, so the colour fades out even when its card is gone with the page.
            inks: [],
            place: function (l, x, y, hw, hh) {
                var ink = l.ink;
                if (ink.up <= 0) return;
                if (api.inks.indexOf(ink) < 0) api.inks.push(ink);
                if (ink.x !== x || ink.y !== y || ink.layer !== l.layer) ink.moved = true;
                ink.x = x; ink.y = y; ink.hw = hw; ink.hh = hh; ink.layer = l.layer; ink.placed = true;
            },
            // Once a frame, before the panels.
            // Fades end: a pure exponential kept the whole page drawing for 3-4s after the
            // pointer left, the last two of them for changes too small to see.
            begin: function (dt) {
                api.busy = false;
                var want = hot && !hot.lamp && hot.panel.isConnected && hot.on > 0 ? DIMMED : REST;
                rest = ease(rest, want, dt, DOWN_S, 0.05);
                if (rest !== want) api.busy = true;
            },
            // Once a frame, after the panels: true if the background has to be drawn again.
            settle: function (dt) {
                var moved = false;
                for (var i = api.inks.length - 1; i >= 0; i--) {
                    var ink = api.inks[i];
                    if (!ink.placed) { ink.up = ease(ink.up, 0, dt, DOWN_S, 0.15); ink.moved = true; }
                    if (ink.moved) { moved = true; api.busy = true; }
                    ink.placed = ink.moved = false;
                    if (ink.up <= 0) api.inks.splice(i, 1);
                }
                return moved;
            },
            of: function (panel) {
                var l = memo.get(panel);
                if (l !== undefined) return l;
                if (panel.matches(LAMP)) {
                    l = { panel: panel, lamp: true, on: 0, ink: { up: 0 }, layer: greenLayer(LAMP_LUM), box: null };
                    switched.observe(panel, { attributes: true, attributeFilter: ['class', 'disabled'] });
                    memo.set(panel, l);
                    return l;
                }
                var cover = panel.hasAttribute('data-light') ? panel : panel.querySelector('[data-light]');
                var img = cover && (cover.tagName === 'IMG' ? cover : cover.querySelector('img'));
                var green = cover && cover.getAttribute('data-light') === 'green';
                l = img || green ? { panel: panel, cover: cover, img: img, green: green, awaited: false, on: 0, ink: { up: 0 }, layer: -1, box: null } : null;
                memo.set(panel, l);
                return l;
            },
            // Once a frame for each lit panel that is drawn. The glow, eased; 0 = unlit.
            step: function (l, dt) {
                if (l.lamp) {
                    var to = !l.panel.matches(LIT) ? 0 : l.panel.disabled ? LAMP_OFF : hot === l ? LAMP_HOT : LAMP_REST;
                    if (l.on !== to) { l.on = ease(l.on, to, dt, to > l.on ? 0.09 : 0.16, 0.4); api.busy = true; }
                    return l.on;
                }
                var want = hot === l ? 1 : 0, ink = l.ink;
                // A game's panel on its way in has the light of the card it grows out of (dive.js).
                var key = l.green ? '' : l.panel._lightKey || l.img.currentSrc || l.img.src, e = l.green ? { layer: greenLayer(LUM) } : layers.get(key);
                if (!e && l.img.complete && l.img.naturalWidth > 8) {
                    e = { layer: -1, used: 0 };
                    layers.set(key, e);
                    queue.push({ key: key, entry: e });
                    pump();
                } else if (!e && !l.awaited) {
                    l.awaited = true;           // nothing else may be drawing when it arrives
                    l.img.addEventListener('load', hooks.wake, { once: true });
                }
                if (e && e.layer >= 0) { e.used = performance.now(); l.layer = e.layer; } else l.layer = -1;
                var mix = l.panel._lightMix, other = mix && coloursOf(mix[0]);      // [the other cover, how much of it]
                if (other && other.layer >= 0) {
                    other.used = performance.now();
                    l.layer = l.layer < 0 ? other.layer : e.levels && other.levels ? blend(e, other, mix[1]) : l.layer;
                }
                if (l.layer < 0) { l.on = 0; return 0; }
                if (l.panel._lightOn) { l.on = 1; l.panel._lightOn = false; }
                if (l.on < 1) { l.on += (1 - l.on) * (1 - Math.exp(-dt / EASE_S)); if (l.on > 0.996) l.on = 1; else api.busy = true; }
                if (ink.up !== want) {
                    ink.up = ease(ink.up, want, dt, want ? UP_S : DOWN_S, 0.15);
                    if (ink.up !== want) api.busy = true;
                    ink.moved = true;
                }
                // On its way into a game or back, a panel's light comes and goes with it (dive.js).
                return l.on * (rest + (1 - rest) * ink.up) * (l.panel._lightShare === undefined ? 1 : l.panel._lightShare);
            },
            // One panel takes another's place, with the glow it had from being pointed at.
            hand: function (from, to) {
                var a = api.of(from), b = api.of(to);
                if (!a || !b || a.lamp || b.lamp) return;
                b.ink = a.ink;
                a.ink = { up: 0 };
            },
            // Where the cover sits in its panel, as shares of the panel's size, so an entrance
            // that scales the card needs no second look. [centre x, centre y, half w, half h]
            box: function (l, aspect) {
                if (l.panel._lightBox) return l.panel._lightBox;
                if (l.box && Math.abs(l.box[4] - aspect) < 0.01) return l.box;
                // A tube along the middle: what spreads from it is round like the pill, not square.
                if (l.lamp) return (l.box = [0, 0, Math.max(0.02, 0.5 - 0.5 / Math.max(aspect, 1)), 0.03, aspect]);
                // Cards of one kind and shape hold their cover in the same place.
                var kind = l.cover.className + '|' + aspect.toFixed(2);
                if (boxes.has(kind)) return (l.box = boxes.get(kind));
                var p = l.panel.getBoundingClientRect(), c = l.cover.getBoundingClientRect();
                if (!(p.width > 0) || !(c.width > 0)) return null;
                // Behind a round picture the light is the square that fits in it: its corners showed.
                var fit = getComputedStyle(l.cover).borderTopLeftRadius === '50%' ? 0.7 : 1;
                l.box = [((c.left + c.right) - (p.left + p.right)) / 2 / p.width, ((c.top + c.bottom) - (p.top + p.bottom)) / 2 / p.height,
                    fit * c.width / 2 / p.width, fit * c.height / 2 / p.height, aspect];
                if (boxes.size > 40) boxes.clear();
                boxes.set(kind, l.box);
                return l.box;
            }
        };
        function point(e) {
            var to = null;
            if (e && e.pointerType !== 'touch') {
                for (var el = e.target, i = 0; el && el.nodeType === 1 && i < 8; el = el.parentElement, i++) { if (memo.get(el)) { to = memo.get(el); break; } }
            }
            if (to === hot) return;
            hot = to;
            hooks.wake();
        }
        document.addEventListener('pointerover', point, { passive: true });
        document.addEventListener('focusin', function (e) { if (e.target.matches(':focus-visible')) point(e); });
        document.documentElement.addEventListener('pointerleave', function () { point(null); });
        return api;
    }

    // The light field: one quad per lit cover, the light right around it and in the glass of
    // its card. (What the cover under the pointer does to the background further out is in
    // glass-flow.js.) Every point gathers the covers near it, each weighted by how close it
    // is: rgb = colour × weight, a = weight.
    //   near a cover's edge  — the colours along that stretch of the edge
    //   further away         — wider and wider parts of the cover, towards its signature colour
    var FIELD_WGSL = /* wgsl */`
@group(0) @binding(5) var covers: texture_2d_array<f32>;
@group(0) @binding(6) var coverSampler: sampler;
struct FieldOut {
    @builtin(position) position: vec4f,
    @location(0) q: vec2f,
    @location(1) @interpolate(flat) halfSize: vec2f,
    @location(2) @interpolate(flat) lit: f32,
    @location(3) @interpolate(flat) power: f32,
    @location(4) @interpolate(flat) spread: vec2f,     // px: where it ends, over which most of it fades
    @location(5) @interpolate(flat) all: vec3f,        // the cover's signature colour
};
@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> FieldOut {
    let panel = panels[ii];
    var out: FieldOut;
    out.position = vec4f(2.0, 2.0, 0.0, 1.0);         // unlit: off screen
    out.lit = panel.opac.y;
    if (out.lit <= 0.0) { return out; }
    let corner = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u)) * 2.0 - 1.0;
    let ctr = vec2f(panel.rect.x, panel.rect.y - uniforms.scrollY * panel.scrollPad.x) + panel.rect.zw * 0.5 + panel.light.xy;
    out.halfSize = panel.light.zw;
    let glow = fract(out.lit) / LIGHT_GLOW_MAX;
    // A small cover lights a small place: an avatar with the reach of a grid cover glowed
    // well past its own card.
    out.spread = vec2f(LIGHT_REACH, LIGHT_FALL) * clamp(min(panel.light.z, panel.light.w) / 90.0, 0.35, 1.0);
    out.all = textureSampleLevel(covers, coverSampler, vec2f(0.5), i32(out.lit) - 1, 4.0).rgb;
    out.power = panel.opac.x * glow;
    out.q = corner * (panel.light.zw + out.spread.x);
    let ndc = (ctr + out.q) / uniforms.viewport * 2.0 - 1.0;
    out.position = vec4f(ndc.x, -ndc.y, 0.0, 1.0);
    return out;
}
@fragment fn fs(in: FieldOut) -> @location(0) vec4f {
    let on = clamp(in.q, -in.halfSize, in.halfSize);
    let away = length(in.q - on);
    let x = min(away / in.spread.x, 1.0);
    let uv = clamp(on / in.halfSize * 0.5 + 0.5, vec2f(0.03), vec2f(0.97));
    let layer = i32(in.lit) - 1;
    let edge = textureSampleLevel(covers, coverSampler, uv, layer, clamp(log2(1.0 + away / 16.0) + 0.3, 0.0, 3.0)).rgb;
    let all = in.all;
    // A black strip along a cover's edge sheds no light, but it doesn't put any out either.
    let shed = pow(mix(max(edge, all * 0.7), all, 0.04 + 0.5 * x), vec3f(1.0 / 2.2));
    let window = 1.0 - x * x;
    // Falls from the very edge of the cover: any plateau there draws a box around it.
    let weight = in.power * window * window
        * (0.68 * exp(-away / in.spread.y) + 0.32 * exp(-away / (in.spread.y * 3.2)));
    return vec4f(shed * weight, weight);
}
`;
    // Pixels nobody sees: a cover is an opaque picture over the canvas, and in the grid it
    // hides most of its card. Its box is drawn first, at a depth the page and the glass
    // can't pass, so the GPU drops those pixels before running their shaders. In a little
    // from the edge: past the cover's round corners, and with room for a card being lifted.
    // Painted in the card's own colour, not left empty, should a frame ever show it.
    var HIDDEN_WGSL = /* wgsl */`
struct HiddenOut { @builtin(position) position: vec4f, @location(0) @interpolate(flat) colour: vec3f };
@vertex fn vsHidden(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> HiddenOut {
    let panel = panels[ii];
    var out: HiddenOut;
    out.position = vec4f(2.0, 2.0, 0.0, 1.0);
    // Lit means its picture is there; anything fading or arriving may still show the glass.
    // Small ones save nothing, and an avatar is round.
    if (panel.opac.y <= 0.0 || panel.opac.x < 0.999 || min(panel.light.z, panel.light.w) < 60.0) { return out; }
    let corner = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u)) * 2.0 - 1.0;
    let ctr = vec2f(panel.rect.x, panel.rect.y - uniforms.scrollY * panel.scrollPad.x) + panel.rect.zw * 0.5 + panel.light.xy;
    let ndc = (ctr + corner * max(panel.light.zw - HIDDEN_INSET, vec2f(0.0))) / uniforms.viewport * 2.0 - 1.0;
    out.position = vec4f(ndc.x, -ndc.y, 1.0, 1.0);
    out.colour = washOf(panel.opac.y).rgb * 0.8;
    return out;
}
@fragment fn fsHidden(in: HiddenOut) -> @location(0) vec4f { return vec4f(in.colour, 1.0); }
`;

    // The page under the light. Near a cover the page's own colours give way to the light:
    // added on top of a bright page it only made grey. The light then fades with distance, so
    // it pools around the covers and what is behind the text stays bounded.
    var MIX_WGSL = /* wgsl */`
fn lightPage(page: vec3f, field: vec4f) -> vec3f {
    let hue = field.rgb / max(field.a, 0.001);
    let rich = max(mix(vec3f(dot(hue, vec3f(0.2126, 0.7152, 0.0722))), hue, LIGHT_CHROMA), vec3f(0.0));
    // Squared where it is thin, or the faint tail would only darken the page around the glow.
    let taken = 1.0 - exp(-field.a * field.a / (field.a + 0.2) * LIGHT_POWER);
    let level = LIGHT_LEVEL * (LIGHT_FAR + (1.0 - LIGHT_FAR) * (1.0 - exp(-1.5 * field.a)));
    // The page's own folds stay in the light: it recolours the background, not covers it.
    let folds = 0.74 + 0.8 * dot(page, vec3f(0.2126, 0.7152, 0.0722));
    return mix(page, rich * level * folds, taken);
}
`;

    // The glass of a cover's own card: an even wash of the one colour that stands for the
    // cover. Reading only the light around it, the panel was bright under the picture and
    // faded downwards, as if a lamp were hidden behind it. The colour is looked up once per
    // panel, in the vertex shader; what is left of the page and its light still shows through.
    var WASH_VS_WGSL = /* wgsl */`
fn washOf(lit: f32) -> vec4f {
    if (lit <= 0.0) { return vec4f(0.0); }
    let glow = fract(lit) / LIGHT_GLOW_MAX;
    let sign = textureSampleLevel(covers, coverSampler, vec2f(0.5), i32(lit) - 1, 4.0).rgb;
    return vec4f(pow(sign, vec3f(1.0 / 2.2)) * WASH_LEVEL, WASH * smoothstep(0.0, 0.36, glow));
}
// A second colour of the cover, for wide panels: of its four quarters, the one least like
// the first. a = how wide the panel is, 0 for the grid's cards.
fn washToo(lit: f32, first: vec3f, half: vec2f) -> vec4f {
    let wide = smoothstep(1.2, 2.2, half.x / max(half.y, 1.0));
    if (lit <= 0.0 || wide <= 0.0) { return vec4f(first, 0.0); }
    var best = first; var most = 0.0;
    for (var i = 0; i < 4; i++) {
        let at = vec2f(f32(i & 1), f32(i >> 1)) * 0.5 + 0.25;
        let c = pow(textureSampleLevel(covers, coverSampler, at, i32(lit) - 1, 3.0).rgb, vec3f(1.0 / 2.2)) * WASH_LEVEL;
        let unlike = distance(c / max(max(c.r, max(c.g, c.b)), 0.05), first / max(max(first.r, max(first.g, first.b)), 0.05)) * dot(c, vec3f(0.4));
        if (unlike > most) { most = unlike; best = c; }
    }
    return vec4f(best, wide);
}
`;

    global.__glassLight = {
        WASH_VS_WGSL: WASH_VS_WGSL, HIDDEN_WGSL: HIDDEN_WGSL,
        GLOW_MAX: GLOW_MAX,
        SIZE: SIZE, MIPS: MIPS, LAYERS: LAYERS, create: create,
        FIELD_WGSL: FIELD_WGSL, MIX_WGSL: MIX_WGSL
    };
})(window);
