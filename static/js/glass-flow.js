/*
 * Flow background — the page's colour, taken from a game's cover and folded slowly.
 *
 * Loaded between glass-core.js and glass-webgpu.js; the renderer draws FS_WGSL into the
 * quarter-res source texture that the glass then blurs and bends.
 *
 * Which cover: an element in <main> with data-flow-art (the game page's hero), else the
 * canvas's own data-flow-art (the last played game, from get_page_context_data()).
 */
(function (global) {
    'use strict';

    var SIZE = 64;          // field texels per side; it is a soft blur, more shows nothing
    var BLUR = 5;           // px at SIZE

    // Every cover has to work behind text, so its lightness is evened out around MEAN.
    var MEAN = 0.45, CONTRAST = 1.15, L_MIN = 0.08, L_MAX = 0.68;
    // Colours never get closer to the edge of what the screen can show than this: past
    // it they collapse into one flat primary.
    var GAMUT_KNEE = 0.60, GAMUT_TOP = 0.85;

    function s2l(c) { return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
    function l2s(c) { return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055; }
    var _rgb = [0, 0, 0];
    function fromLab(L, a, b) {
        var l = Math.pow(L + 0.3963377774 * a + 0.2158037573 * b, 3);
        var m = Math.pow(L - 0.1055613458 * a - 0.0638541728 * b, 3);
        var s = Math.pow(L - 0.0894841775 * a - 1.2914855480 * b, 3);
        _rgb[0] = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
        _rgb[1] = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
        _rgb[2] = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
        return _rgb;
    }
    function fits(L, a, b) {
        var c = fromLab(L, a, b);
        return Math.min(c[0], c[1], c[2]) >= 0 && Math.max(c[0], c[1], c[2]) <= 1;
    }

    // Cover pixels (RGBA, in place) → the field the shader folds.
    function toField(d) {
        var n = d.length / 4, lab = new Float32Array(n * 3), mean = 0, i, k;
        for (i = 0; i < n; i++) {
            var r = s2l(d[i * 4] / 255), g = s2l(d[i * 4 + 1] / 255), b = s2l(d[i * 4 + 2] / 255);
            var l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
            var m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
            var s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
            lab[i * 3] = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
            lab[i * 3 + 1] = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
            lab[i * 3 + 2] = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
            mean += lab[i * 3];
        }
        mean /= n;
        for (i = 0; i < n; i++) {
            var L = lab[i * 3], A = lab[i * 3 + 1], B = lab[i * 3 + 2];
            var L2 = Math.min(L_MAX, Math.max(L_MIN, MEAN + (L - mean) * CONTRAST));
            // Colour scales with lightness, as exposure does. Darkening a colour at full
            // strength is what made embers into pure red.
            var f = Math.min(L2 / Math.max(L, 0.02), 1.6) * 1.08;
            if (!fits(L2, A * f / GAMUT_KNEE, B * f / GAMUT_KNEE)) {
                var lo = 0, hi = f / GAMUT_KNEE;
                for (k = 0; k < 9; k++) { var q = (lo + hi) / 2; if (fits(L2, A * q, B * q)) lo = q; else hi = q; }
                var rel = f / Math.max(lo, 1e-6), room = GAMUT_TOP - GAMUT_KNEE;
                if (rel > GAMUT_KNEE) f = lo * (GAMUT_KNEE + room * (1 - Math.exp(-(rel - GAMUT_KNEE) / room)));
            }
            var c = fromLab(L2, A * f, B * f);
            for (k = 0; k < 3; k++) d[i * 4 + k] = Math.round(255 * l2s(Math.min(1, Math.max(0, c[k]))));
            d[i * 4 + 3] = 255;
        }
        return d;
    }

    function drawField(paint) {
        var c = new OffscreenCanvas(SIZE, SIZE), x = c.getContext('2d', { willReadFrequently: true });
        paint(x);
        return toField(x.getImageData(0, 0, SIZE, SIZE).data);
    }

    // No cover (or it failed to load): the app's own greens.
    function defaultField() {
        return drawField(function (x) {
            var g = x.createLinearGradient(0, 0, SIZE, SIZE);
            g.addColorStop(0, '#0f6b3a'); g.addColorStop(0.45, '#07150f'); g.addColorStop(0.75, '#0d4f5c'); g.addColorStop(1, '#10241c');
            x.fillStyle = g; x.fillRect(0, 0, SIZE, SIZE);
        });
    }

    function loadField(url) {
        return fetch(url).then(function (r) {
            if (!r.ok) throw new Error('flow art ' + r.status);
            return r.blob();
        }).then(function (b) { return createImageBitmap(b); }).then(function (img) {
            // /img answers a failed cover with an 8px transparent stand-in.
            if (img.width < 16) throw new Error('flow art missing');
            return drawField(function (x) {
                x.filter = 'blur(' + BLUR + 'px)';
                x.drawImage(img, -BLUR, -BLUR, SIZE + 2 * BLUR, SIZE + 2 * BLUR);
                img.close();
            });
        });
    }

    // What a half-finished blend is showing, as a field of its own (mixed in linear light,
    // like the shader), so the next cover can take over from there.
    function blendFields(a, b, m) {
        var out = new Uint8ClampedArray(a.length);
        for (var i = 0; i < out.length; i++) {
            out[i] = i % 4 === 3 ? 255 : 255 * l2s(s2l(a[i] / 255) * (1 - m) + s2l(b[i] / 255) * m);
        }
        return out;
    }

    function currentArt() {
        var el = document.querySelector('#main [data-flow-art]') || document.getElementById('aurora-canvas');
        return (el && el.getAttribute('data-flow-art')) || '';
    }

    // The cover under the pointer gives its colours to the background (glass-light.js). They
    // are not laid over it: they go in where the page's own colours do, so the same currents
    // carry and fold them, and the folds swell a little around the cover. Up to INKS at once,
    // because the one just left is still fading.
    var INKS = 4;

    // Colours looked up at positions that are themselves moved by noise, twice: folds and
    // currents rather than round blobs. Output is gamma-encoded, like the rest of the
    // renderer's intermediate textures.
    var FS_WGSL = /* wgsl */`
struct Ink { box: vec4f, look: vec4f };     // cover centre, half size (viewport heights) | layer, strength
struct Flow { aspect: f32, time: f32, scroll: f32, mixT: f32, inks: array<Ink, ${INKS}> };
@group(0) @binding(0) var<uniform> u: Flow;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var artA: texture_2d<f32>;
@group(0) @binding(3) var artB: texture_2d<f32>;
@group(0) @binding(4) var covers: texture_2d_array<f32>;       // glass-light.js

const INK_LEVEL: f32 = 1.25;  // covers' colours are evened out already (glass-light.js LUM)
const LEVEL: f32 = 0.62;      // of the cover's evened-out light: titles sit straight on this

fn hash2(p: vec2f) -> vec2f {
    var q = fract(vec3f(p.xyx) * vec3f(0.1031, 0.1030, 0.0973));
    q += dot(q, q.yzx + 33.33);
    return fract((q.xx + q.yz) * q.zy) * 2.0 - 1.0;
}
fn noise(p: vec2f) -> f32 {
    let i = floor(p); let f = p - i; let w = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    return mix(mix(dot(hash2(i), f), dot(hash2(i + vec2f(1.0, 0.0)), f - vec2f(1.0, 0.0)), w.x),
               mix(dot(hash2(i + vec2f(0.0, 1.0)), f - vec2f(0.0, 1.0)), dot(hash2(i + vec2f(1.0, 1.0)), f - vec2f(1.0, 1.0)), w.x), w.y);
}
fn folds(p: vec2f) -> f32 { return noise(p) + 0.45 * noise(p * 2.03 + 17.1); }

@fragment fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
    let t = u.time;
    let here = vec2f(uv.x * u.aspect, uv.y);
    var p = vec2f(here.x, here.y + u.scroll) * 0.95;
    for (var i = 0; i < ${INKS}; i++) {
        let ink = u.inks[i];
        if (ink.look.y <= 0.0) { continue; }
        let to = here - ink.box.xy;
        let away = length(max(abs(to) - ink.box.zw, vec2f(0.0)));
        let push = to / (length(to) + 0.12) * ink.look.y * exp(-away * away * 9.0);
        p -= push * 0.20 + vec2f(-push.y, push.x) * 0.12;      // outwards, with a slight turn
    }
    let q = vec2f(folds(p + vec2f(t * 0.05, 0.0)), folds(p + vec2f(5.2, 1.3 - t * 0.04)));
    let r = vec2f(folds(p + 1.9 * q + vec2f(1.7, 9.2 + t * 0.06)), folds(p + 1.9 * q + vec2f(8.3 - t * 0.05, 2.8)));
    let h = folds(p * 1.1 + 2.1 * r);
    let at = uv * 0.8 + 0.1 + 0.75 * r + 0.2 * q;
    let c = mix(textureSampleLevel(artA, smp, at, 0.0).rgb, textureSampleLevel(artB, smp, at, 0.0).rgb, u.mixT);
    let body = 0.16 + 1.05 * smoothstep(-0.55, 0.6, h);
    let sheen = pow(max(0.0, 1.0 - abs(h - 0.08) * 3.2), 3.0);      // light along each fold
    let d = length((uv - 0.5) * vec2f(1.0, 0.9));
    var lit = c * (body + 0.55 * sheen) * mix(1.0, 0.5, smoothstep(0.25, 0.8, d)) * LEVEL;
    var dye = vec3f(0.0); var dyes = 0.0; var clear = 1.0;
    for (var i = 0; i < ${INKS}; i++) {
        let ink = u.inks[i];
        if (ink.look.y <= 0.0) { continue; }
        // How far the ink got: measured from where the current brought this point from, and
        // further along the ridges than in the hollows between them.
        let origin = here + 0.34 * r + 0.10 * q - ink.box.xy;
        let away = length(max(abs(origin) - ink.box.zw, vec2f(0.0)));
        let run = (0.14 + 0.30 * ink.look.y) * (0.50 + 1.00 * smoothstep(-0.45, 0.45, h));
        // Next to the cover itself there is always some, or a current could leave a bare side.
        let touch = length(max(abs(here - ink.box.xy) - ink.box.zw, vec2f(0.0)));
        let m = ink.look.y * max(exp(-pow(away / run, 1.8)), 0.8 * exp(-touch / 0.045));
        let layer = i32(ink.look.x);
        let own = textureSampleLevel(covers, smp, 0.5 + 0.5 * r + 0.3 * q + 0.35 * origin, layer, 1.0).rgb;
        let all = textureSampleLevel(covers, smp, vec2f(0.5), layer, 4.0).rgb;
        dye += mix(max(own, all * 0.6), all, 0.35) * m; dyes += m; clear *= 1.0 - min(m, 1.0);
    }
    if (dyes > 0.0) {
        let mixed = dye / dyes;      // folding averages a cover's colours; give the lost strength back
        let ink = max(mix(vec3f(dot(mixed, vec3f(0.2126, 0.7152, 0.0722))), mixed, 1.35), vec3f(0.0));
        let wet = ink * (0.16 + 0.95 * body + 0.9 * sheen) * INK_LEVEL;
        // Bright ridges level off: the page's titles and small grey text sit on this.
        let held = wet / (1.0 + 3.5 * dot(wet, vec3f(0.2126, 0.7152, 0.0722)));
        lit = mix(lit, held, 1.0 - clear);
    }
    return vec4f(pow(clamp(lit, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / 2.2)), 1.0);
}
`;

    // The folds are drawn at half the size of the page texture (their noise is the costly
    // part) and brought up to it with a cubic B-spline: four bilinear reads, no grid.
    var UPSCALE_FS_WGSL = /* wgsl */`
@group(0) @binding(0) var smp: sampler;
@group(0) @binding(1) var small: texture_2d<f32>;
@fragment fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
    let size = vec2f(textureDimensions(small));
    let p = uv * size - 0.5; let base = floor(p) + 0.5; let f = p - floor(p); let f2 = f * f; let f3 = f2 * f;
    let w0 = (1.0 - f) * (1.0 - f) * (1.0 - f) / 6.0; let w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
    let w3 = f3 / 6.0; let w2 = 1.0 - w0 - w1 - w3;
    let g0 = w0 + w1; let g1 = w2 + w3;
    let a = (base - 1.0 + w1 / g0) / size; let b = (base + 1.0 + w3 / g1) / size;
    return (textureSampleLevel(small, smp, a, 0.0) * g0.x + textureSampleLevel(small, smp, vec2f(b.x, a.y), 0.0) * g1.x) * g0.y
         + (textureSampleLevel(small, smp, vec2f(a.x, b.y), 0.0) * g0.x + textureSampleLevel(small, smp, b, 0.0) * g1.x) * g1.y;
}
`;

    global.__glassFlow = {
        SIZE: SIZE, INKS: INKS, FS_WGSL: FS_WGSL, UPSCALE_FS_WGSL: UPSCALE_FS_WGSL,
        loadField: loadField, blendFields: blendFields, defaultField: defaultField, currentArt: currentArt
    };
})(window);
