// === liquid.js ===
// Liquid Glass for the chrome layer: real refraction of the live DOM behind
// floating controls (nav capsules, chips, back-to-top, command palette).
//
// WHY THIS EXISTS ALONGSIDE THE WEBGPU RENDERER
//   The WebGPU canvas sits *behind* the DOM, so its panels can only refract the
//   aurora — a smooth, blurred gradient with nothing to bend. Liquid Glass reads
//   as glass because it lenses high-frequency content (text, art, edges) as it
//   scrolls underneath. The only way to sample the composited DOM behind an
//   element is the compositor's own backdrop, so this module drives
//   `backdrop-filter: url(#svg-filter)` with an feDisplacementMap whose map is
//   generated from a fold-free magnifying rim profile (see bendAt) and
//   supersampled where the rim shows sharp content, because Chromium's
//   feDisplacementMap point-samples. Chromium-only; every other engine keeps
//   the existing CSS acrylic (no class, no change).
//
// NINE-SLICE MAPS
//   A rounded rect's displacement field is fully described by four corner tiles
//   (c×c, c = max(radius, bezel)) plus four 1-D edge strips — the straight edges
//   only vary across their thickness, so a 1px strip stretched with
//   preserveAspectRatio="none" is *exact*, and the interior is neutral (no bend).
//   Tiles are cached per (corner, radius, bezel, optics) and shared between every
//   element with that profile. Resizing an element — including every frame of a
//   spring animation — is just a handful of SVG attribute writes, never a map
//   regeneration or PNG encode.
//
// BACKDROP ROOT GOTCHA
//   An ancestor with backdrop-filter / filter / opacity<1 / mask / clip-path
//   becomes the Backdrop Root: descendants' backdrop-filters only see up to it.
//   That's why the nav *bar* must not carry a backdrop-filter in liquid mode — the
//   capsules inside it would refract an empty bar instead of the page.

const LiquidGlass = (() => {
    const NS = 'http://www.w3.org/2000/svg';
    // One tile set carries both fields: R,G = displacement, B = specular mask.
    // (Separate spec tiles cost 8 more feImage passes + a merge in every filter,
    // re-run on every composited frame — measured as the bulk of the filter's
    // GPU time.) 3 texels/CSS px: the fine gleam needs it; the bend is smooth.
    const SS = 3;                 // tile resolution (texels per CSS px)
    const AA = 3;                 // specular mask: AA×AA box-filter sub-samples near the rim
    // Corner tiles extend this far (CSS px) past their quadrant on the inner
    // sides, so neighbouring tiles always overlap (see place()).
    const TILE_OV = 1;
    // Key light from the upper left, ~50° — the way Apple lights its glass. With
    // a sharp falloff (specAt) the light pools on the top-left curve and, as a
    // bounce through the slab, on the bottom-right one; the long straight edges
    // only glow faintly. A near-overhead light (the previous one) lit the whole
    // top *and* bottom edge of a wide capsule evenly — on a nav pill that read
    // as a drawn outline, not as glass catching light.
    const SLOPE_MAX = 12.0;       // ≈ tan(85°) — the rim's steepest slope (smooth-clamped)
    const SQUEEZE_MAX = 2.6;      // the fold may compress the backdrop at most this much
    const LIGHT = (() => {
        const x = -0.62, y = -0.78, l = Math.hypot(x, y);
        return [x / l, y / l];
    })();

    // Optical presets.
    //   bezel     — width of the curved rim band (px).
    //   thickness — slab height the refracted ray travels through (px) at a 40px
    //               reference size; scaled with the element's short side so big
    //               sheets bend more. ~26px is where content visibly bends and
    //               slides at the edge.
    //   ior       — index of refraction of the slab.
    //   ss        — displacement sub-samples (4 = jittered box filter). 1 everywhere:
    //               the frost blur runs *after* the displacement and anti-aliases
    //               it for free; 4× measured ~2× the GPU cost of the whole nav.
    //   blur      — frost σ for the body of the glass (legibility).
    //   rimBlur   — σ for the bezel band. Equal to `blur` everywhere: frost is
    //               the surface of the pane, so the rim bends the *same* frosted
    //               image the body shows. A crisper rim (the old capsule look)
    //               read as a sharp strip glued around a frosted middle. Equal
    //               blurs also skip the rim path entirely (fewer filter passes).
    //   rimGain   — how fast the bezel band hands over to the body.
    //   tone      — brightness of the transmitted image (<1 dims for legibility).
    //   knee      — highlight compression above 35% luminance (1 = none). Glass
    //               over a bright screenshot must dim far more than over the dark
    //               aurora; a soft-knee curve does that per pixel, so labels stay
    //               legible on light content without muddying dark content.
    //   specWhite — share of the rim light that is plain white vs. backdrop colour.
    //   ca        — chromatic aberration: R/B displacement = (1 ± ca) × G. Only
    //               on frosted bars/sheets, where the blur turns it into a soft
    //               prismatic hint. On capsules the rim is near-sharp, so even
    //               7% split a hard white/black edge behind a lightbox button
    //               into a crisp blue/cyan crescent (isolated by A/B: gone with
    //               ca 0, unchanged with the specular off). 0 also skips the
    //               per-channel path entirely (two fewer displacement passes).
    const PRESETS = {
        // Nav pill / chips / small buttons. Near-clear: Liquid Glass reads as
        // glass because you see *through* it and the rim bends what you see.
        // At 3.2px of frost the pane read as fog or plastic and buried the
        // bend. Label legibility over busy art is the job of the knee and the
        // labels' own dark halo (liquid.css), not of fogging the glass.
        // Tone 1: glass passes light, it doesn't smoke it.
        capsule: { bezel: 15, thickness: 26, ior: 1.5, ss: 1, blur: 1.1, rimBlur: 1.1,  rimGain: 3.2, saturate: 1.6,  tone: 1.0,  knee: 0.4,  spec: 1.0,  specWhite: 0.3,  ca: 0 },
        // Sliding selection indicator: the clearest glass in the app — a magnifier.
        lens:    { bezel: 12, thickness: 26, ior: 1.5, ss: 1, caLive: 1, lift: { mag: 2.2, fall: 1.4 }, blur: 0.9, rimBlur: 0.9,  rimGain: 3.2, saturate: 1.3,  tone: 0.98, knee: 0.42, spec: 1.1,  specWhite: 0.3,  ca: 0 },
        // Floating bars with body text (toasts, captures selection bar): light frost.
        bar:     { bezel: 17, thickness: 24, ior: 1.5, ss: 1, blur: 1.6, rimBlur: 1.6,  rimGain: 2.2, saturate: 1.6,  tone: 0.9,  knee: 0.42, spec: 0.95, specWhite: 0.3,  ca: 0.05 },
        // Large floating panels (command palette): the most frost, since
        // lists of text sit on it — still half what it was (8px read as fog).
        panel:   { bezel: 24, thickness: 30, ior: 1.5, ss: 1, blur: 4,   rimBlur: 4,    rimGain: 1.3, saturate: 1.65, tone: 0.7,  knee: 0.45, spec: 0.9,  specWhite: 0.25, ca: 0.05 },
    };

    function detect() {
        try {
            if (!window.CSS || !CSS.supports('backdrop-filter', 'url(#a)')) return false;
            const brands = (navigator.userAgentData && navigator.userAgentData.brands) || [];
            // Only Chromium actually renders SVG reference filters in backdrop-filter;
            // WebKit/Gecko parse it and render nothing, which would be worse than acrylic.
            // userAgentData.brands is empty in some embedded/automation builds;
            // fall back to the UA token, which only Chromium engines carry.
            const chromium = brands.length
                ? brands.some((b) => /Chromium/i.test(b.brand))
                : /\bChrom(e|ium)\//.test(navigator.userAgent);
            if (!chromium) return false;
            if (window.matchMedia('(prefers-reduced-transparency: reduce)').matches) return false;
            return true;
        } catch (_) {
            return false;
        }
    }

    const supported = detect();
    const root = document.documentElement;
    if (!supported) root.classList.remove('liquid-glass');
    else root.classList.add('liquid-glass');

    const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

    // ------------------------------------------------------------------ optics
    // Inward sample offset (px) at distance d from the edge. Convex-squircle rim
    // (liquid-dom profile): slope from vertical at the edge to flat at the bezel;
    // refract a straight-down ray at IOR and project it through the local slab.
    // This is the bend that makes the rim read as thick glass: near the edge
    // the backdrop wraps around and folds into a compressed, mirrored band —
    // what a real glass edge (and Apple's) shows. Kept as physics; only its
    // two numerical defects are removed (bendAt):
    //   - the hard slope clamp made a kink in the outermost half pixel (ds/dd
    //     jumped +2.3 → −0.5), drawn as a hard line right on the edge — now a
    //     smooth (tanh) clamp;
    //   - on large shapes the fold squeezed the backdrop up to 8.7× (palette),
    //     far past what any sampling can resolve — it shimmered. The squeeze
    //     is capped (|ds/dd| ≤ SQUEEZE_MAX) by integrating the clamped
    //     derivative inward-out, so the shape of the fold is kept exactly
    //     where it is well-behaved (the nav pill's −0.8 is untouched).
    function bendPhys(d, o) {
        const u = 1 - d / o.bezel;
        const inside = Math.max(1 - u * u * u * u, 1e-4);
        const raw = (2 * u * u * u) / Math.sqrt(inside);
        const slope = SLOPE_MAX * Math.tanh(raw / SLOPE_MAX);
        const nl = Math.hypot(slope, 1);
        const nOut = slope / nl, nz = 1 / nl;
        const eta = 1 / o.ior;
        const k = 1 - eta * eta * (1 - nz * nz);
        const c = eta * nz - Math.sqrt(Math.max(k, 0));   // < 0: ray tilts inward
        const rOut = c * nOut;
        const rz = -eta + c * nz;
        const profH = Math.sqrt(Math.sqrt(inside));        // squircle height 0→1
        const height = o.thickness + profH * o.bezel * 0.35;
        const m = (-rOut / Math.max(-rz, 1e-4)) * height;    // positive = inward
        // Never sample past the middle of the shape: beyond ~42% of the short
        // side the rim would show a mirrored copy of the far edge, not a bend.
        // Soft-clamped (tanh) so the profile stays smooth up to the cap.
        return o.maxBend ? o.maxBend * Math.tanh(m / o.maxBend) : m;
    }
    function bendAt(d, o) {
        if (d >= o.bezel || d < 0) return 0;
        let L = o._bendLut;
        if (!L) {
            // s(d) = d + m(d) sampled finely; walk from the flat interior
            // (s = d at the bezel) toward the edge, clamping each step's
            // slope to ±SQUEEZE_MAX.
            const N = 600, hstep = o.bezel / N;
            L = new Float64Array(N + 1);
            let sPrev = o.bezel, rawPrev = o.bezel;
            L[N] = 0;
            for (let i = N - 1; i >= 0; i--) {
                const di = i * hstep;
                const raw = di + bendPhys(di, o);
                const lim = SQUEEZE_MAX * hstep;
                const ds = Math.max(-lim, Math.min(lim, rawPrev - raw));
                const si = sPrev - ds;
                L[i] = si - di;
                sPrev = si;
                rawPrev = raw;
            }
            o._bendLut = L;
        }
        const x = (d / o.bezel) * (L.length - 1), i0 = Math.floor(x), f = x - i0;
        return i0 >= L.length - 1 ? L[L.length - 1] : L[i0] * (1 - f) + L[i0 + 1] * f;
    }

    // The lifted drop's profile: a pure magnifier (it never folds). Parked, the
    // selection lens uses the physical fold above, which shows content from
    // ~12px in at its rim; lifted — bigger, stronger — that fold reached so far
    // inward that the bar's own edge, a few px inside the drop, was never
    // sampled at all and simply vanished inside it. A magnifying rim shows
    // everything beneath it, swelling toward the edge, so the bar's outline
    // bends along the drop's curve. ds/dd = 1 − (1 − 1/mag)·q^fall ≥ 1/mag.
    // Any inward lens hides the band [0, m(0)) beneath its own rim, so m(0)
    // (×strength×the drop's lift scale) must stay under the gap between the
    // drop's edge and the bar's (≈6px on the nav): mag 2.2 puts the bar's edge
    // ~3px inside the drop's rim, magnified ~1.8×.
    function bendMag(d, o) {
        if (d >= o.bezel || d < 0) return 0;
        const q = 1 - d / o.bezel, L = o.lift;
        return o.bezel * (1 - 1 / L.mag) * Math.pow(q, L.fall + 1) / (L.fall + 1);
    }

    // Specular *mask* (0..1) at distance d (px inside the edge), outward normal n.
    // It only says where light lands. The colour comes from the live backdrop in
    // the filter (see buildFilter), so the rim glints with what is behind it.
    //   gleam - a fine line just inside the edge: strong where the rim faces the
    //           light, a dim bounce on the opposite rim, almost nothing on the
    //           flanks. Centred ~0.8px in so it never sits on the clipped,
    //           anti-aliased boundary pixels (that is what made it look jagged).
    //   sheen - a soft falloff across the bezel (the curved slab glowing with
    //           internal reflection), weighted toward the lit side for volume.
    // Callers area-average this over AA x AA sub-samples, so d <= 0 (outside the
    // shape) contributes coverage 0 and the boundary is properly filtered.
    //   gleam - the hairline: concentrated where the rim faces the light (key,
    //           a high power so it pools on the corner curve) and, dimmer, on
    //           the opposite corner (the bounce through the slab).
    //   sheen - a soft band a few px deep inside the rim, weighted the same
    //           way — the curved slab glowing, which gives the edge volume.
    function specAt(d, nx, ny, o) {
        if (d <= 0) return 0;
        const ndl = nx * LIGHT[0] + ny * LIGHT[1];
        const key = Math.pow(Math.max(ndl, 0), 4);
        const bounce = Math.pow(Math.max(-ndl, 0), 5) * 0.55;
        const g = d - 0.8;
        const gleam = Math.exp(-(g * g) / (2 * 0.6 * 0.6));
        const t = Math.min(d / (o.bezel * 0.6), 1);
        const sheen = (1 - t) * (1 - t) * 0.16 * (0.12 + key + 0.6 * bounce);
        return clamp((gleam * (0.05 + 0.9 * key + bounce) + sheen) * o.spec, 0, 1);
    }

    // Corner geometry (top-left corner, element coords, corner circle centre at
    // (r, r)). Returns [distInside, outwardNx, outwardNy]. Exact for points within
    // c of both near edges as long as the element is ≥ 2c in both dimensions.
    function cornerSample(x, y, r) {
        const qx = r - x, qy = r - y;
        if (qx > 0 && qy > 0) {
            const L = Math.hypot(qx, qy) || 1e-6;
            return [r - L, -qx / L, -qy / L];
        }
        return qx > qy ? [r - qx, -1, 0] : [r - qy, 0, -1];
    }

    // The tile profile for an element of size w×h. Integer radius/corner and a
    // 0.1-step thickness scale keep the cache small; the same function serves
    // live layout and a morph's pinned profile, so a morph that lands on its
    // target produces the *identical* tiles the target element uses.
    function profileFor(o, w, h, cssRadius) {
        const r = Math.floor(Math.min(cssRadius, w / 2, h / 2));
        const c = Math.floor(Math.min(Math.max(r, o.bezel), w / 2, h / 2));
        const k = Math.round(clamp(Math.min(w, h) / 40, 0.85, 1.6) * 10) / 10;
        const maxBend = Math.round(Math.min(w, h) * 0.42);
        const oo = Object.assign({}, o, { bezel: Math.min(o.bezel, Math.max(c, 1)), thickness: o.thickness * k, maxBend });
        return { r, c, oo, key: c + '|' + r + '|' + k + '|' + maxBend };
    }

    const _tileCache = new Map();

    // ---- Persistent tile cache. Tiles are a pure function of (profile, optics
    // code), so they survive page loads in localStorage instead of being rebuilt
    // on every navigation. The storage key embeds a hash of the optics functions'
    // own source plus the resolution constants: changing the maths invalidates
    // stale tiles automatically — nothing to remember to bump.
    const _codeSig = (() => {
        const src = bendPhys.toString() + bendAt.toString() + bendMag.toString() + specAt.toString() + cornerSample.toString() +
            tilePixels.toString() + '|' + SS + '|' + AA + '|' + TILE_OV + '|' + LIGHT.join(',');
        let h = 2166136261;
        for (let i = 0; i < src.length; i++) { h ^= src.charCodeAt(i); h = Math.imul(h, 16777619); }
        return (h >>> 0).toString(36);
    })();
    const STORE_KEY = 'lg-tiles:' + _codeSig;
    const STORE_MAX = 48;          // profiles kept (≈30-60KB each as PNG data URLs)
    let _store = null, _saveTimer = 0;
    function tileStore() {
        if (_store) return _store;
        _store = {};
        try {
            const raw = localStorage.getItem(STORE_KEY);
            if (raw) _store = JSON.parse(raw) || {};
            for (let i = localStorage.length - 1; i >= 0; i--) {     // drop other code versions
                const k = localStorage.key(i);
                if (k && k.indexOf('lg-tiles:') === 0 && k !== STORE_KEY) localStorage.removeItem(k);
            }
        } catch (_) { /* storage blocked / corrupt — memory cache only */ }
        return _store;
    }
    function persistTiles(key, tiles) {
        const st = tileStore();
        if (Object.keys(st).length >= STORE_MAX) for (const k in st) delete st[k];
        st[key] = tiles;
        if (_saveTimer) return;
        _saveTimer = setTimeout(() => {
            _saveTimer = 0;
            try { localStorage.setItem(STORE_KEY, JSON.stringify(_store)); } catch (_) { /* quota — fine */ }
        }, 1200);
    }

    // Pixels for one profile's 8 nine-slice tiles. Pure (reads only its
    // arguments and the optics functions/constants), so the same source runs
    // in the tile worker — see _worker below — and, as a fallback, here.
    //   R,G  displacement: feDisplacementMap offset = scale × (C − ½)
    //   B    specular mask (where the rim catches light; colour comes from the
    //        backdrop in the filter)
    //   A    255 — tiles are opaque so overlapping slices never blend
    function tilePixels(c, r, o) {
        // With o.lift a second set (the lifted profile) is built alongside,
        // encoded on the SAME scale so the filter can blend the two maps
        // linearly (a displacement field mixes exactly; encodings with
        // different scales would not).
        let maxBend = 0;
        for (let d = 0; d < o.bezel; d += 0.25) {
            maxBend = Math.max(maxBend, bendAt(d, o));
            if (o.lift) maxBend = Math.max(maxBend, bendMag(d, o));
        }
        const scale = Math.max(1, maxBend * 2 * 1.02);
        const enc = (v) => Math.max(0, Math.min(255, Math.round(255 * (0.5 + v / scale))));
        const n = Math.max(1, Math.round(c * SS));
        // Corners carry TILE_OV extra px on their two inner sides: on a capsule
        // the two corners at each end meet edge to edge with no strip between
        // them, and two anti-aliased tile borders on a fractional device pixel
        // let the neutral flood through — a hairline with no bend and no rim
        // light across the middle of each end (a cross through a round button).
        // cornerSample is exact past the quadrant (it continues the straight
        // edge, which is where the arc's normal is heading), so the overlap
        // carries the right values.
        const nc = Math.max(1, Math.round((c + TILE_OV) * SS));
        const inv = 1 / (AA * AA);

        // Mirrored corners: flipping an axis negates that axis's displacement and
        // normal component. Spec is re-evaluated from the mirrored normal because
        // the light direction is not symmetric.
        let bend = (d) => bendAt(d, o);
        function corner(flipX, flipY) {
            const px = new Uint8ClampedArray(nc * nc * 4);
            for (let j = 0; j < nc; j++) for (let i = 0; i < nc; i++) {
                const si = flipX ? nc - 1 - i : i, sj = flipY ? nc - 1 - j : j;
                const fx = flipX ? -1 : 1, fy = flipY ? -1 : 1;
                const [dc, ncx, ncy] = cornerSample((si + 0.5) / SS, (sj + 0.5) / SS, r);
                // Outside the arc the edge's bend is *continued*, not dropped to
                // zero: the map is bilinearly scaled, and a full-bend → no-bend
                // step right on the silhouette made the edge pixels sample
                // half-bent positions — a noisy, aliased outline. Those pixels
                // are clipped by the border-radius anyway.
                const m = bend(Math.max(dc, 0));
                // Specular: area-average the mask over the texel (box filter) so
                // curved rims and the boundary resolve without stair-steps. Only
                // the thin gleam ring near the boundary has detail worth
                // supersampling; the bezel sheen is smooth, one sample is exact.
                let a;
                if (dc < -0.25) a = 0;
                else if (dc > 2.6) a = specAt(dc, fx * ncx, fy * ncy, o);
                else {
                    let acc = 0;
                    for (let sy = 0; sy < AA; sy++) for (let sx = 0; sx < AA; sx++) {
                        const [d, nx, ny] = cornerSample((si + (sx + 0.5) / AA) / SS, (sj + (sy + 0.5) / AA) / SS, r);
                        acc += specAt(d, fx * nx, fy * ny, o);
                    }
                    a = acc * inv;
                }
                const p = (j * nc + i) * 4;
                px[p] = enc(-fx * ncx * m);          // inward = −outward normal
                px[p + 1] = enc(-fy * ncy * m);
                px[p + 2] = Math.round(clamp(a, 0, 1) * 255);
                px[p + 3] = 255;
            }
            return { w: nc, h: nc, px };
        }

        // Edge strips: 1 texel along the edge, n texels across it.
        // axis 'v' = top/bottom (varies in y), 'h' = left/right (varies in x).
        function edge(axis, far) {
            const nx = axis === 'h' ? (far ? 1 : -1) : 0;
            const ny = axis === 'v' ? (far ? 1 : -1) : 0;
            const px = new Uint8ClampedArray(n * 4);
            for (let t = 0; t < n; t++) {
                const d = far ? (n - t - 0.5) / SS : (t + 0.5) / SS;
                const m = bend(d);
                let acc = 0;   // area-average the gleam across the strip's thickness
                for (let k = 0; k < AA; k++) {
                    acc += specAt(far ? (n - t - (k + 0.5) / AA) / SS : (t + (k + 0.5) / AA) / SS, nx, ny, o);
                }
                const p = t * 4;
                px[p] = enc(-nx * m); px[p + 1] = enc(-ny * m);
                px[p + 2] = Math.round(clamp(acc / AA, 0, 1) * 255); px[p + 3] = 255;
            }
            return axis === 'h' ? { w: n, h: 1, px } : { w: 1, h: n, px };
        }

        const set = () => ({
            tl: corner(false, false), tr: corner(true, false),
            bl: corner(false, true),  br: corner(true, true),
            t: edge('v', false), b: edge('v', true),
            l: edge('h', false), r: edge('h', true),
        });
        const out = Object.assign({ scale }, set());
        if (o.lift) {
            bend = (d) => bendMag(d, o);
            out.alt = set();
        }
        return out;
    }

    // ---- Tile worker. Building a profile is ~1-3ms of maths plus 8 PNG
    // encodes; a page's first-ever load needs ~8 profiles, which used to be a
    // ~190ms main-thread freeze right in the load path. The worker runs the very
    // same functions (their source is shipped to it), so its output is
    // bit-identical. Elements whose tiles are still cooking wear the CSS
    // fallback material and switch to the lens the frame their tiles land.
    let _worker = null, _workerDead = false;
    const _waiting = new Map();          // key → [callbacks]
    function worker() {
        if (_worker || _workerDead) return _worker;
        try {
            if (typeof OffscreenCanvas === 'undefined' || typeof Worker === 'undefined') throw 0;
            const src = [
                'const SS=' + SS + ',AA=' + AA + ',TILE_OV=' + TILE_OV + ',SLOPE_MAX=' + SLOPE_MAX + ',SQUEEZE_MAX=' + SQUEEZE_MAX + ',LIGHT=[' + LIGHT.join(',') + '];',
                'const clamp=' + clamp.toString() + ';',
                bendPhys.toString(), bendAt.toString(), bendMag.toString(), specAt.toString(), cornerSample.toString(), tilePixels.toString(),
                // One OffscreenCanvas per tile size is cheap and lets the encodes
                // of a profile run concurrently.
                `const SL=['t','b','l','r','tl','tr','bl','br'];
                const rd=new FileReaderSync();
                onmessage=async(e)=>{const{key,c,r,o}=e.data;try{
                  const t=tilePixels(c,r,o),out={scale:t.scale};
                  const encSet=(src,dst)=>Promise.all(SL.map(async(s)=>{const{w,h,px}=src[s];
                    const cv=new OffscreenCanvas(w,h),cx=cv.getContext('2d');
                    cx.putImageData(new ImageData(px,w,h),0,0);
                    dst[s]=rd.readAsDataURL(await cv.convertToBlob({type:'image/png'}));}));
                  await encSet(t,out);
                  if(t.alt){out.alt={};await encSet(t.alt,out.alt);}
                  postMessage({key,tiles:out});
                }catch(err){postMessage({key,error:String(err)});}};`,
            ].join('\n');
            _worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
            _worker.onmessage = (e) => {
                const { key, tiles } = e.data;
                const job = _waiting.get(key);
                _waiting.delete(key);
                if (!tiles) { failWorker(); if (job) finish(key, buildSync(job.args), job.cbs); return; }
                finish(key, tiles, job ? job.cbs : []);
            };
            _worker.onerror = failWorker;
        } catch (_) {
            _workerDead = true; _worker = null;
        }
        return _worker;
    }
    // The worker can't run (CSP, OOM, unsupported encode): everything still
    // waiting is built here instead, and later requests skip the worker.
    function failWorker() {
        _workerDead = true;
        if (_worker) { try { _worker.terminate(); } catch (_) { /* gone */ } }
        _worker = null;
        const jobs = [..._waiting];
        _waiting.clear();
        for (const [key, job] of jobs) finish(key, buildSync(job.args), job.cbs);
    }
    function finish(key, tiles, cbs) {
        _tileCache.set(key, tiles);
        persistTiles(key, tiles);
        for (const cb of cbs) cb(tiles);
    }
    const buildSync = (args) => encodeSync(tilePixels(args[0], args[1], args[2]));

    // Synchronous fallback (no OffscreenCanvas / worker failed): encode here.
    let _scratch = null, _scratchCtx = null;
    function encodeSync(t) {
        if (!_scratch) {
            _scratch = document.createElement('canvas');
            _scratchCtx = _scratch.getContext('2d', { willReadFrequently: true });
        }
        const encSet = (src) => {
            const res = {};
            for (const s of SLICES) {
                const { w, h, px } = src[s];
                _scratch.width = w; _scratch.height = h;
                _scratchCtx.putImageData(new ImageData(px, w, h), 0, 0);
                res[s] = _scratch.toDataURL('image/png');
            }
            return res;
        };
        const out = Object.assign({ scale: t.scale }, encSet(t));
        if (t.alt) out.alt = encSet(t.alt);
        return out;
    }

    const tileKey = (c, r, o) =>
        [c, r, o.bezel, o.thickness, o.ior, o.spec, o.maxBend || 0, SS, AA, SQUEEZE_MAX,
            o.lift ? o.lift.mag : 0, o.lift ? o.lift.fall : 0].map((v) => v.toFixed(2)).join('|');

    // Tiles for a profile: returned immediately when cached (memory or
    // localStorage); otherwise null, and `cb(tiles)` fires when the worker
    // delivers them. `sync` forces an immediate main-thread build.
    function tilesFor(c, r, o, cb, sync) {
        const key = tileKey(c, r, o);
        const hit = _tileCache.get(key);
        if (hit) return hit;
        const stored = tileStore()[key];
        if (stored) { _tileCache.set(key, stored); return stored; }
        const w = !sync && worker();
        if (w) {
            const job = _waiting.get(key);
            if (job) { if (cb) job.cbs.push(cb); return null; }
            _waiting.set(key, { args: [c, r, o], cbs: cb ? [cb] : [] });
            w.postMessage({ key, c, r, o });
            return null;
        }
        const tiles = buildSync([c, r, o]);
        finish(key, tiles, []);
        return tiles;
    }

    // ----------------------------------------------------------------- filters
    let _svg = null;
    let _seq = 0;
    function svgRoot() {
        if (_svg && _svg.isConnected) return _svg;
        _svg = document.createElementNS(NS, 'svg');
        _svg.setAttribute('aria-hidden', 'true');
        _svg.setAttribute('width', '0');
        _svg.setAttribute('height', '0');
        // Not display:none — Chromium drops filters defined inside a non-rendered SVG.
        _svg.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
        document.body.appendChild(_svg);
        return _svg;
    }

    function mk(tag, attrs) {
        const e = document.createElementNS(NS, tag);
        for (const k in attrs) e.setAttribute(k, attrs[k]);
        return e;
    }

    const SLICES = ['t', 'b', 'l', 'r', 'tl', 'tr', 'bl', 'br'];  // edges first, corners on top

    // frost → lens (per-channel when ca > 0) → saturate → tone → + specular.
    // Chromatic aberration: the R and B channels are displaced (1 ± ca)× as far as
    // G, isolated with colour matrices and summed back with arithmetic composites,
    // so text and edges crossing the rim pick up the faint prismatic fringe of a
    // real lens instead of a clean digital warp.
    // Tone curve: linear to 35%, then a soft knee that compresses highlights
    // (see PRESETS.knee) — dark content passes nearly untouched, a white
    // screenshot behind the glass drops to ~60% so light labels on it stay
    // legible. No flat tint, so there's no milky fog over dark content.
    function toneTable(o) {
        const KNEE_AT = 0.35, N = 12, table = [];
        for (let i = 0; i <= N; i++) {
            const x = i / N;
            const y = x <= KNEE_AT ? x : KNEE_AT + (x - KNEE_AT) * o.knee;
            table.push(clamp(y * o.tone, 0, 1).toFixed(4));
        }
        return table.join(' ');
    }
    const liftAmp = (o) => (1.25 * (1 - o.specWhite)).toFixed(4);
    const liftOff = (o) => (0.06 * (1 - o.specWhite) + o.specWhite).toFixed(4);
    const rimGainRow = (g) => '0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  ' + g + ' ' + g + ' 0 0 -0.02';

    // `full` builds every optional path (crisp rim + chromatic aberration) even
    // when this preset would skip them, so a morph ghost can blend between
    // presets that differ in topology (see handle.blendLook).
    function buildFilter(id, o, full) {
        const f = mk('filter', {
            id, x: 0, y: 0, width: 1, height: 1,
            filterUnits: 'userSpaceOnUse', primitiveUnits: 'userSpaceOnUse',
            'color-interpolation-filters': 'sRGB',
        });
        // Every primitive here re-runs on every composited frame in which the
        // backdrop changes (scrolling, anything animating behind the glass), so
        // the graph is kept as short as the look allows: ~22 steps for a
        // capsule, down from ~37.
        const imgs = {};
        // Neutral map: R,G = ½ (no bend), B = 0 (no specular) for the interior.
        f.appendChild(mk('feFlood', { 'flood-color': '#808000', result: 'zero' }));
        for (const s of SLICES) {
            imgs[s] = mk('feImage', { preserveAspectRatio: 'none', result: 'd_' + s });
            f.appendChild(imgs[s]);
        }
        const mapMerge = mk('feMerge', { result: o.lift ? 'map0' : 'map' });
        mapMerge.appendChild(mk('feMergeNode', { in: 'zero' }));
        for (const s of SLICES) mapMerge.appendChild(mk('feMergeNode', { in: 'd_' + s }));
        f.appendChild(mapMerge);
        // Lifted profile (o.lift): a second tile set, mixed with the first by
        // setProfileMix — both encoded on one scale, so the mix is exact.
        let imgs2 = null;
        const mixNodes = {};
        if (o.lift) {
            imgs2 = {};
            for (const s of SLICES) {
                imgs2[s] = mk('feImage', { preserveAspectRatio: 'none', result: 'e_' + s });
                f.appendChild(imgs2[s]);
            }
            const m2 = mk('feMerge', { result: 'map1' });
            m2.appendChild(mk('feMergeNode', { in: 'zero' }));
            for (const s of SLICES) m2.appendChild(mk('feMergeNode', { in: 'e_' + s }));
            f.appendChild(m2);
            mixNodes.mix = mk('feComposite', { in: 'map0', in2: 'map1', operator: 'arithmetic', k1: 0, k2: 1, k3: 0, k4: 0, result: 'map' });
            f.appendChild(mixNodes.mix);
        }

        // Two lens paths, as real glass reads: a *crisp* refraction in the curved
        // bezel band (with chromatic fringing) over a *frosted* body. The bezel
        // mask comes from the displacement map itself — |R−½| + |G−½| is the
        // bend magnitude, folded with a V-shaped table and summed into alpha —
        // so it hugs every shape exactly with no extra tiles.
        const disps = [];   // [{node, k}] — scale = base × strength × k
        const dmap = (src, result, k, map) => {
            const n = mk('feDisplacementMap', { in: src, in2: map || 'map', scale: 1, xChannelSelector: 'R', yChannelSelector: 'G', result });
            f.appendChild(n);
            const e = { node: n, k };
            disps.push(e);
            return e;
        };
        const nodes = {};   // nodes a look blend rewrites (see blendLook)
        // feDisplacementMap point-samples (Chromium, measured: a 0.64px shift
        // moves a hard edge by exactly 1px, no grey). Through a magnifying rim
        // over near-clear glass that turns every edge behind it into
        // stair-steps that crawl as content scrolls. With o.ss > 1 a
        // displacement runs four times, each with its map nudged by a sub-pixel
        // offset (intercepts track the live scale — applyStrength), and the
        // four are averaged: a box filter over one device pixel. The nudged
        // maps are built once and shared.
        // Rotated-grid offsets (device px): four distinct x *and* y positions,
        // so near-horizontal edges — capsule rims, text baselines — resolve in
        // four steps, where an ordered 2×2 grid gives two. Zero mean: no bias.
        const J = [[-0.375, -0.125], [0.125, -0.375], [0.375, 0.125], [-0.125, 0.375]];
        let jitMaps = null;
        // Returns the displacement entries it made (dispersion retunes their k).
        const displace = (src, result, k = 1) => {
            if (!(o.ss > 1)) return [dmap(src, result, k)];
            if (!jitMaps) {
                nodes.jit = [];
                jitMaps = J.map(([jx, jy], i) => {
                    const m = 'jm' + i;
                    const ct = mk('feComponentTransfer', { in: 'map', result: m });
                    const fr = mk('feFuncR', { type: 'linear', slope: 1, intercept: 0 });
                    const fg = mk('feFuncG', { type: 'linear', slope: 1, intercept: 0 });
                    ct.appendChild(fr);
                    ct.appendChild(fg);
                    f.appendChild(ct);
                    nodes.jit.push({ fr, fg, jx, jy });
                    return m;
                });
            }
            const made = jitMaps.map((m, i) => dmap(src, result + '_' + i, k, m));
            const avg = (a, b, r) => f.appendChild(mk('feComposite', { in: a, in2: b, operator: 'arithmetic', k1: 0, k2: 0.5, k3: 0.5, k4: 0, result: r }));
            avg(result + '_0', result + '_1', result + '_a');
            avg(result + '_2', result + '_3', result + '_b');
            avg(result + '_a', result + '_b', result);
            return made;
        };
        // Refract, THEN frost. The frost blur after the (point-sampled)
        // displacement is the anti-aliasing: it reconstructs the stair-stepped
        // bend in screen space, so the rim needs no supersampled passes — which
        // measured as the bulk of the GPU cost: every filter primitive is a
        // render pass re-run on every frame the backdrop moves (≈0.05-0.08ms
        // each per element), and 4× supersampling plus a supersampled
        // dispersion path took the nav to ~24ms of GPU per frame (vs 7.7 without).
        // It is also the evener material: frost on the pane's surface, the same
        // everywhere in screen space, however hard the rim bends behind it.
        displace('SourceGraphic', 'bent');
        nodes.frost = mk('feGaussianBlur', { in: 'bent', stdDeviation: o.blur, edgeMode: 'duplicate', result: 'lensFrost' });
        f.appendChild(nodes.frost);
        // caLive: the dispersion path is built even at ca 0 so it can be ramped
        // live (the lifted selection drop — see setDispersion).
        const withCA = full || o.ca > 0 || !!o.caLive;
        let lensOut = 'lensFrost';
        if (withCA) {
            // Dispersion as a small *extra* bend of the already-refracted image:
            // R pushed a further +ca of the local bend, B −ca, G as is. Two
            // passes, and no rim mask needed — the extra bend is proportional to
            // the bend itself, so the middle of the pane (no bend) stays clean.
            nodes.caR = [dmap('lensFrost', 'lr', o.ca)];
            nodes.caB = [dmap('lensFrost', 'lb', -o.ca)];
            f.appendChild(mk('feColorMatrix', { in: 'lr', type: 'matrix', values: '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0', result: 'cr' }));
            f.appendChild(mk('feColorMatrix', { in: 'lensFrost', type: 'matrix', values: '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0', result: 'cg' }));
            f.appendChild(mk('feColorMatrix', { in: 'lb', type: 'matrix', values: '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0', result: 'cb' }));
            f.appendChild(mk('feComposite', { in: 'cr', in2: 'cg', operator: 'arithmetic', k1: 0, k2: 1, k3: 1, k4: 0, result: 'crg' }));
            f.appendChild(mk('feComposite', { in: 'crg', in2: 'cb', operator: 'arithmetic', k1: 0, k2: 1, k3: 1, k4: 0, result: 'lens' }));
            lensOut = 'lens';
        }
        nodes.sat = mk('feColorMatrix', { in: lensOut, type: 'saturate', values: o.saturate, result: 'sat' });
        f.appendChild(nodes.sat);
        const ct = mk('feComponentTransfer', { in: 'sat', result: 'tone' });
        nodes.tone = [];
        for (const ch of ['feFuncR', 'feFuncG', 'feFuncB']) {
            const fn = mk(ch, { type: 'table', tableValues: toneTable(o) });
            nodes.tone.push(fn);
            ct.appendChild(fn);
        }
        f.appendChild(ct);
        // ---- Specular: light that takes its colour from what is behind the glass.
        // The map's B channel is only a mask (where the rim catches light). The
        // light itself is the refracted, frosted backdrop, saturated harder and
        // lifted toward bright, with a share of white folded into the same curve
        // (gamma(x)·(1−w) + w) so it still reads as a glint over near-black
        // content. Cut out by the mask and screen-blended onto the glass (the way
        // light adds): a green card behind the rim gives a green glint and a
        // white screenshot a white one.
        f.appendChild(mk('feColorMatrix', { in: 'map', type: 'matrix', values: '0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 1 0 0', result: 'specMask' }));
        f.appendChild(mk('feColorMatrix', { in: 'sat', type: 'saturate', values: 1.6, result: 'glowSat' }));
        const lift = mk('feComponentTransfer', { in: 'glowSat', result: 'rimColor' });
        nodes.lift = [];
        for (const ch of ['feFuncR', 'feFuncG', 'feFuncB']) {
            const fn = mk(ch, { type: 'gamma', amplitude: liftAmp(o), exponent: 0.55, offset: liftOff(o) });
            nodes.lift.push(fn);
            lift.appendChild(fn);
        }
        f.appendChild(lift);
        f.appendChild(mk('feComposite', { in: 'rimColor', in2: 'specMask', operator: 'in', result: 'rimLight' }));
        f.appendChild(mk('feBlend', { in: 'rimLight', in2: 'tone', mode: 'screen' }));
        svgRoot().appendChild(f);
        nodes.mix = mixNodes.mix || null;
        return { f, imgs, imgs2, disps, nodes };
    }

    function setRect(e, x, y, w, h) {
        e.setAttribute('x', x);
        e.setAttribute('y', y);
        e.setAttribute('width', Math.max(0, w));
        e.setAttribute('height', Math.max(0, h));
    }

    // ------------------------------------------------------------------ handles
    const _handles = new Map();   // el → handle
    let _ro = null;

    function radiusOf(el) {
        const cs = getComputedStyle(el);
        return parseFloat(cs.borderTopLeftRadius) || 0;
    }

    function attach(el, presetName, full) {
        if (!supported || !el || _handles.has(el)) return _handles.get(el) || null;
        const o = Object.assign({}, PRESETS[presetName] || PRESETS.capsule);
        const id = 'lg-' + (++_seq);
        const fx = buildFilter(id, o, full);
        // A lens with lifted-only paths (dispersion, the magnifier profile)
        // also gets a light twin without them, worn at rest: an unreferenced
        // filter costs nothing, but a referenced one re-runs every primitive
        // on every frame the backdrop moves — and parked, those paths are
        // exact no-ops (dispersion 0, mix 0) that measured ~17 of the lens's
        // 36 steps. setLifted swaps the reference; at the swap the two render
        // identically, so it never pops.
        const fxRest = !full && (o.caLive || o.lift)
            ? buildFilter(id + '-rest', Object.assign({}, o, { caLive: 0, lift: null }), false) : null;
        const fxs = fxRest ? [fx, fxRest] : [fx];
        const ref = (lifted) => 'url(#' + (lifted || !fxRest ? id : id + '-rest') + ')';
        // Per-frame work (spring-driven layout, lens strength) touches only the
        // filter being worn — every SVG filter attribute write rebuilds that
        // filter on the main thread. The other is synced when it is swapped in.
        const worn = () => (!fxRest ? fxs : [h.lifted ? fx : fxRest]);
        const h = {
            el, o, id, fx, fxRest, lifted: false,
            w: 0, h: 0, key: '',
            cssRadius: radiusOf(el),
            // A pinned profile ({r, c, oo, key}) — set by morph() so growing through
            // dozens of sizes never regenerates tiles mid-flight.
            lock: null,
            layout(w, hgt) {
                w = Math.round(w * 2) / 2;
                hgt = Math.round(hgt * 2) / 2;
                if (w <= 0 || hgt <= 0) return;
                if (w === this.w && hgt === this.h) return;
                this.w = w; this.h = hgt;
                const p = this.lock || profileFor(o, w, hgt, this.cssRadius);
                if (p.key !== this.key) {
                    this.key = p.key;
                    const tiles = tilesFor(p.c, p.r, p.oo, (t) => {
                        // Still the profile this element wants? (It may have
                        // resized again while the worker was busy.)
                        if (this.key === p.key && _handles.get(el) === this) this.applyTiles(t, p);
                    }, this.lock && this.lock.sync);
                    if (tiles) this.applyTiles(tiles, p);
                    else if (!this.c) return;   // nothing to lay out until the first tiles land
                }
                this.place();
            },
            // Swap in a profile's tiles. The first set also switches the element
            // from the CSS fallback material to the lens.
            applyTiles(tiles, p) {
                for (const x of fxs) {
                    for (const s of SLICES) x.imgs[s].setAttribute('href', tiles[s]);
                    if (x.imgs2 && tiles.alt) for (const s of SLICES) x.imgs2[s].setAttribute('href', tiles.alt[s]);
                }
                this.c = p.c;
                this.baseScale = tiles.scale;
                this._appliedScale = -1;
                this.applyStrength();
                this.place(true);
                if (!this.live) {
                    this.live = true;
                    el.style.backdropFilter = ref(this.lifted);
                    el.setAttribute('data-liquid-on', '');
                }
            },
            // Lay the nine slices out for the current size (a handful of attribute
            // writes — cheap enough for every frame of a spring).
            place(all) {
                const c = this.c, w = this.w, hgt = this.h;
                if (!c || !w) return;
                const set = all ? fxs : worn();
                for (const x of set) {
                    x.f.setAttribute('width', w);
                    x.f.setAttribute('height', hgt);
                }
                // Tiles are opaque and every border is covered twice: edges
                // overlap corners by 1px, corners overlap each other by TILE_OV
                // (their tiles are built that much larger) — no anti-aliased tile
                // border ever reads the neutral flood beneath. A zero-length edge
                // (capsule ends) is dropped rather than drawn as a 2px stub.
                const ov = 1, co = c + TILE_OV;
                const ew = w - 2 * c, eh = hgt - 2 * c;
                const ewo = ew > 0.01 ? ew + 2 * ov : 0, eho = eh > 0.01 ? eh + 2 * ov : 0;
                for (const im of set.flatMap((x) => (x.imgs2 ? [x.imgs, x.imgs2] : [x.imgs]))) {
                    setRect(im.t, c - ov, 0, ewo, c);
                    setRect(im.b, c - ov, hgt - c, ewo, c);
                    setRect(im.l, 0, c - ov, c, eho);
                    setRect(im.r, w - c, c - ov, c, eho);
                    setRect(im.tl, 0, 0, co, co);
                    setRect(im.tr, w - co, 0, co, co);
                    setRect(im.bl, 0, hgt - co, co, co);
                    setRect(im.br, w - co, hgt - co, co, co);
                }
            },
            // 0 = the preset's own (fold) profile, 1 = its lifted (magnifier) one.
            setProfileMix(t) {
                const mx = fx.nodes.mix;
                if (!mx) return;
                const q = Math.round(clamp(t, 0, 1) * 200) / 200;
                if (q === this._mix) return;
                this._mix = q;
                mx.setAttribute('k2', (1 - q).toFixed(3));
                mx.setAttribute('k3', q.toFixed(3));
            },
            _mix: 0,
            // Wear the full filter (lifted) or its light twin (rest).
            setLifted(on) {
                on = !!on;
                if (!fxRest || on === this.lifted) return;
                this.lifted = on;
                // Bring the filter being swapped in up to date first.
                this.place();
                this._appliedScale = -1;
                this.applyStrength();
                if (this.live) el.style.backdropFilter = ref(on);
            },
            c: 0, live: false,
            // Lens strength multiplier (0..1+). Animating it is a few attribute
            // writes per frame — used to intensify the nav selection lens only
            // while it travels.
            strength: 1, baseScale: 1, _appliedScale: -1,
            setStrength(k) { this.strength = k; this.applyStrength(); },
            applyStrength() {
                const sc = Math.round(this.baseScale * this.strength * 100) / 100;
                if (sc === this._appliedScale) return;
                this._appliedScale = sc;
                for (const x of worn()) for (const d of x.disps) d.node.setAttribute('scale', (sc * d.k).toFixed(2));
                // Supersample jitter: offsets are in device px, expressed in map units.
                if (fx.nodes.jit) {
                    const step = sc > 0 ? (1 / (window.devicePixelRatio || 1)) / sc : 0;
                    for (const j of fx.nodes.jit) {
                        j.fr.setAttribute('intercept', (j.jx * step).toFixed(5));
                        j.fg.setAttribute('intercept', (j.jy * step).toFixed(5));
                    }
                }
            },
            // Material somewhere between two presets (t 0 → a, 1 → b): frost,
            // rim, saturation, tone, specular and fringing. ~15 attribute writes;
            // a morph ghost calls it every frame so a capsule-sized ghost wears
            // the capsule's material and a sheet-sized one the sheet's.
            blendLook(a, b, t) {
                const L = (k) => a[k] + (b[k] - a[k]) * t;
                const look = { tone: L('tone'), knee: L('knee'), specWhite: L('specWhite') };
                const tt = toneTable(look);
                for (const x of fxs) {
                    const n = x.nodes;
                    n.frost.setAttribute('stdDeviation', L('blur').toFixed(3));
                    if (n.crisp) n.crisp.setAttribute('stdDeviation', L('rimBlur').toFixed(3));
                    if (n.rimMask) n.rimMask.setAttribute('values', rimGainRow(L('rimGain').toFixed(3)));
                    n.sat.setAttribute('values', L('saturate').toFixed(3));
                    for (const fn of n.tone) fn.setAttribute('tableValues', tt);
                    for (const fn of n.lift) { fn.setAttribute('amplitude', liftAmp(look)); fn.setAttribute('offset', liftOff(look)); }
                }
                if (fx.nodes.caR) this.setDispersion(L('ca'));
            },
            // Chromatic dispersion: R bends (1 + ca)× as far as G, B (1 − ca)×.
            // Only shows in the rim band (the dispersion path is masked there).
            setDispersion(ca) {
                const n = fx.nodes;
                if (!n.caR) return;
                // Coarse steps, and only the two dispersion nodes are touched:
                // every SVG filter attribute write rebuilds and repaints the
                // filter on the main thread, and a per-frame dispersion change
                // through applyStrength (all displacements, both filters) was
                // most of a drag frame's JS + layerize time.
                const q = Math.round(ca * 100) / 100;
                if (q === this._ca) return;
                this._ca = q;
                const sc = this._appliedScale > 0 ? this._appliedScale : Math.round(this.baseScale * this.strength * 100) / 100;
                for (const e of n.caR) { e.k = q; e.node.setAttribute('scale', (sc * q).toFixed(2)); }   // extra bend on top of the lens (see buildFilter)
                for (const e of n.caB) { e.k = -q; e.node.setAttribute('scale', (-sc * q).toFixed(2)); }
            },
            _ca: -1,
            refreshRadius() { this.cssRadius = radiusOf(el); this.w = 0; },
            destroy() {
                if (_ro) _ro.unobserve(el);
                for (const x of fxs) x.f.remove();
                el.style.backdropFilter = '';
                el.removeAttribute('data-liquid-on');
                _handles.delete(el);
            },
        };
        _handles.set(el, h);
        const rect = el.getBoundingClientRect();
        h.layout(el.offsetWidth || rect.width, el.offsetHeight || rect.height);
        if (!_ro) {
            _ro = new ResizeObserver((entries) => {
                for (const en of entries) {
                    const hd = _handles.get(en.target);
                    if (!hd) continue;
                    const b = en.borderBoxSize && en.borderBoxSize[0];
                    if (b) hd.layout(b.inlineSize, b.blockSize);
                    else hd.layout(en.target.offsetWidth, en.target.offsetHeight);
                }
            });
        }
        _ro.observe(el, { box: 'border-box' });
        return h;
    }

    // Attach every [data-liquid] under root; drop handles whose element left the
    // DOM. Elements visible right now attach immediately; hidden or offscreen
    // ones (back-to-top before it shows, overlays) attach in idle time so their
    // tile builds never sit on the load path. Until then they wear the CSS
    // fallback material, which matches the lens closely.
    const _idle = window.requestIdleCallback || ((cb) => setTimeout(cb, 120));
    function visibleNow(el) {
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1 || r.bottom < 0 || r.top > innerHeight) return false;
        return getComputedStyle(el).opacity !== '0';
    }
    function scan(rootEl) {
        if (!supported) return;
        for (const [el, h] of _handles) if (!el.isConnected) h.destroy();
        const later = [];
        (rootEl || document).querySelectorAll('[data-liquid]').forEach((el) => {
            if (_handles.has(el)) return;
            if (visibleNow(el)) attach(el, el.getAttribute('data-liquid') || 'capsule');
            else later.push(el);
        });
        if (later.length) {
            _idle(() => later.forEach((el) => {
                if (el.isConnected) attach(el, el.getAttribute('data-liquid') || 'capsule');
            }));
        }
    }

    // Breakpoints can change radii/padding — re-read radius on resize (rAF-coalesced).
    let _resizeRaf = 0;
    window.addEventListener('resize', () => {
        if (_resizeRaf) return;
        _resizeRaf = requestAnimationFrame(() => {
            _resizeRaf = 0;
            for (const h of _handles.values()) {
                h.refreshRadius();
                h._appliedScale = -1;   // zoom changes the device-pixel jitter step
                h.applyStrength();
                h.layout(h.el.offsetWidth, h.el.offsetHeight);
            }
        });
    }, { passive: true });

    const get = (el) => _handles.get(el) || null;

    // Morph: grow a lens out of one rect into another (or back), the Liquid Glass
    // "control becomes a sheet" transition. A ghost element carries the glass for
    // the whole flight; every frame its box is a spring sample and the nine-slice
    // map just re-lays out.
    //
    // Seamless handoff: the ghost's tile profile is pinned to the *large* end
    // (the sheet), computed with the same profileFor() the sheet itself uses, so
    // when the ghost lands it renders pixel-identically to the real element and
    // the caller can swap them in the same frame without a pop.
    //
    // Width leads height (stiffer x/w springs): the glass widens first, then pours
    // downward — reads as liquid rather than a scaled rectangle.
    //   opts: { from, to: DOMRect-like, fromRadius, toRadius, preset, parent, before,
    //           onProgress(p, ghost) — p≈0→1 along the height (may overshoot);
    //           the caller crossfades content and the ghost itself from it }
    // Returns { done: Promise<boolean finished>, cancel() }.
    //
    // v2 — one object, not a swap:
    //   - Material: the ghost wears the small end's preset at the small end and
    //     the large end's at the large end (blendLook, by size), and switches
    //     from the small end's own tile profile to the large end's once it's
    //     big enough for it. At either end it is therefore pixel-identical to
    //     the real control it stands in for — the caller hides that control and
    //     shows the ghost in the same frame, no crossfade.
    //   - Interruptible: opts.start (a previous morph's state()) starts the
    //     flight from wherever the last one was, velocity included.
    //   opts: { from, to (DOMRect-like), fromRadius, toRadius, fromPreset, toPreset,
    //           start, parent, before,
    //           onProgress(p, ghost, look) — p 0→1 along the height (may overshoot),
    //           look 0 (small-end material) → 1 (large-end material) }
    // Returns { done: Promise<boolean finished>, cancel(), state() }.
    function morph(opts) {
        const ghost = document.createElement('div');
        ghost.className = 'lg-morph-ghost';
        ghost.setAttribute('aria-hidden', 'true');
        const f = opts.from, t = opts.to;
        const s0 = opts.start;
        const st = s0 ? Object.assign({}, s0) : {
            x: f.left, y: f.top, w: f.width, h: f.height, r: opts.fromRadius,
            vx: 0, vy: 0, vw: 0, vh: 0, vr: 0,
        };
        const tgt = { x: t.left, y: t.top, w: t.width, h: t.height, r: opts.toRadius };
        // Width leads height: the glass widens first, then pours downward.
        const K = { x: 420, w: 420, y: 300, h: 300, r: 340 };
        const Z = { x: 0.84, w: 0.82, y: 0.86, h: 0.84, r: 0.95 };
        let raf = 0, last = 0, settled = false, handle = null, resolve;
        const done = new Promise((res) => { resolve = res; });

        // Which end is the control and which the sheet.
        const fArea = f.width * f.height, tArea = t.width * t.height;
        const smallIsFrom = fArea <= tArea;
        const S = smallIsFrom ? f : t, B = smallIsFrom ? t : f;
        const sR = smallIsFrom ? opts.fromRadius : opts.toRadius;
        const bR = smallIsFrom ? opts.toRadius : opts.fromRadius;
        const sP = PRESETS[(smallIsFrom ? opts.fromPreset : opts.toPreset) || 'panel'];
        const bP = PRESETS[(smallIsFrom ? opts.toPreset : opts.fromPreset) || 'panel'];
        const half = (v) => Math.round(v * 2) / 2;
        const profS = profileFor(sP, half(S.width), half(S.height), sR);
        const profB = profileFor(bP, half(B.width), half(B.height), bR);
        profS.sync = profB.sync = true;   // a ghost can't wait for the worker: it's on screen now
        const lookAt = (h) => clamp((h - S.height) / Math.max(1, B.height - S.height), 0, 1);

        function apply() {
            const w = Math.max(1, st.w), h = Math.max(1, st.h);
            ghost.style.left = st.x + 'px';
            ghost.style.top = st.y + 'px';
            ghost.style.width = w + 'px';
            ghost.style.height = h + 'px';
            ghost.style.borderRadius = Math.max(0, st.r) + 'px';
            const look = lookAt(h);
            if (handle) {
                // The sheet's profile needs room for its corners; below that the
                // control's own (cached) tiles carry the ghost.
                handle.lock = Math.min(w, h) >= 2 * profB.c ? profB : profS;
                handle.layout(w, h);
                handle.blendLook(sP, bP, look);
            }
            if (opts.onProgress) {
                const span = tgt.h - f.height;
                opts.onProgress(Math.abs(span) < 1 ? 1 : (st.h - f.height) / span, ghost, look);
            }
        }
        function tick(now) {
            const dt = Math.max(0, Math.min(0.05, last ? (now - last) / 1000 : 1 / 60));
            last = now;
            const steps = Math.max(1, Math.ceil(dt / 0.004)), hs = dt / steps;
            let moving = false;
            for (const k of ['x', 'y', 'w', 'h', 'r']) {
                const vk = 'v' + k, kk = K[k], c = 2 * Math.sqrt(kk) * Z[k];
                for (let i = 0; i < steps; i++) {
                    st[vk] += (kk * (tgt[k] - st[k]) - c * st[vk]) * hs;
                    st[k] += st[vk] * hs;
                }
                if (Math.abs(tgt[k] - st[k]) > 0.25 || Math.abs(st[vk]) > 2) moving = true;
            }
            if (!moving) { for (const k in tgt) st[k] = tgt[k]; settled = true; }
            apply();
            if (settled) { raf = 0; ghost.remove(); if (handle) handle.destroy(); resolve(true); return; }
            raf = requestAnimationFrame(tick);
        }

        // Insert *before* `opts.before` (the real element) so the ghost paints
        // beneath it at equal z-index — the content fading in must sit on top of
        // the glass, never under it.
        (opts.parent || document.body).insertBefore(ghost, opts.before || null);
        if (supported) {
            handle = attach(ghost, (smallIsFrom ? opts.toPreset : opts.fromPreset) || 'panel', true);
            if (handle) handle.w = 0;
        }
        apply();
        raf = requestAnimationFrame(tick);
        return {
            done,
            ghost,
            state: () => Object.assign({}, st),
            cancel() {
                if (settled) return;
                settled = true;
                if (raf) cancelAnimationFrame(raf);
                ghost.remove();
                if (handle) handle.destroy();
                resolve(false);
            },
        };
    }

    return { supported, attach, scan, get, morph, PRESETS, _tileCache, _handles, _bendAt: bendAt };
})();
window.LiquidGlass = LiquidGlass;

// ─── Motion primitives ───────────────────────────────────────────────────────
// Springs integrated per frame (semi-implicit Euler, substeps ≤4ms that sum to
// the real frame time, so feel is identical at 60/120/144Hz). Interruptible:
// retarget at any time and velocity carries through — the thing CSS transitions
// can't do.
const LiquidMotion = (() => {
    const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    // Selection capsule. Position and width each ride their own spring; while
    // the capsule travels it stretches along the motion in proportion to its
    // speed (capped), with the stretch biased toward the leading side, then
    // relaxes back to its exact target shape. Reads as a liquid droplet sliding,
    // without the rubber-band overshoot of independently sprung edges.
    function edgeSpring(onFrame) {
        const s = { c: 0, w: 0, vc: 0, vw: 0, tc: 0, tw: 0, raf: 0, last: 0, init: false };
        const KC = 430, ZC = 0.84;       // position: quick, one faint overshoot
        const KW = 380, ZW = 0.95;       // width: settles without wobble
        const STRETCH = 0.016;           // px of stretch per px/s of speed
        const STRETCH_MAX = 0.42;        // ≤42% of the width

        function emit() {
            const sp = Math.abs(s.vc);
            const stretch = Math.min(sp * STRETCH, s.w * STRETCH_MAX);
            const dir = s.vc > 0 ? 1 : -1;
            const w = s.w + stretch;
            const x = s.c - w / 2 + dir * stretch * 0.3;
            onFrame(x, w, sp);
        }
        function tick(t) {
            const dt = Math.max(0, Math.min(0.05, s.last ? (t - s.last) / 1000 : 1 / 60));
            s.last = t;
            const steps = Math.max(1, Math.ceil(dt / 0.004)), hs = dt / steps;
            const dc = 2 * Math.sqrt(KC) * ZC, dw = 2 * Math.sqrt(KW) * ZW;
            for (let i = 0; i < steps; i++) {
                s.vc += (KC * (s.tc - s.c) - dc * s.vc) * hs; s.c += s.vc * hs;
                s.vw += (KW * (s.tw - s.w) - dw * s.vw) * hs; s.w += s.vw * hs;
            }
            const done = Math.abs(s.tc - s.c) < 0.05 && Math.abs(s.tw - s.w) < 0.05 &&
                Math.abs(s.vc) < 1 && Math.abs(s.vw) < 1;
            if (done) { s.c = s.tc; s.w = s.tw; s.vc = s.vw = 0; }
            emit();
            if (done) { s.raf = 0; s.last = 0; return; }
            s.raf = requestAnimationFrame(tick);
        }

        return {
            to(x, w, animate) {
                const tc = x + w / 2;
                // A snap request for the target we're already flying to (htmx
                // settle, ResizeObserver) must not cut the flight short.
                if (!animate && s.raf && Math.abs(tc - s.tc) < 0.5 && Math.abs(w - s.tw) < 0.5) return;
                s.tc = tc; s.tw = w;
                if (!animate || !s.init || reduced()) {
                    if (s.raf) cancelAnimationFrame(s.raf);
                    s.raf = 0; s.last = 0; s.init = true;
                    s.c = s.tc; s.w = s.tw; s.vc = s.vw = 0;
                    emit();
                    return;
                }
                if (!s.raf) s.raf = requestAnimationFrame(tick);
            },
            get running() { return !!s.raf; },
            // Hand-over between two springs (a control re-rendered by an htmx
            // swap continues the flight its predecessor was in, velocity included).
            state() { return s.init ? { c: s.c, w: s.w, vc: s.vc, vw: s.vw } : null; },
            seed(st) {
                if (!st) return;
                s.c = st.c; s.w = st.w; s.vc = st.vc; s.vw = st.vw; s.init = true;
                emit();
            },
            stop() { if (s.raf) cancelAnimationFrame(s.raf); s.raf = 0; s.last = 0; },
        };
    }

    return { edgeSpring, reduced };
})();
window.LiquidMotion = LiquidMotion;

// The nav's capsules refract the page *as it is*, not the scroll-edge effect
// behind them: the progressive blur and its dim are cut away under each
// capsule (a mask with one rounded hole per capsule), so each lens gets the
// raw image and applies only its own optics. Elsewhere the scroll edge is
// unchanged. Holes follow the capsules' layout (ResizeObserver + resize).
function initScrollEdgeHoles() {
    const edge = document.querySelector('.xbox-nav .nav-blur-down');
    const nav = document.querySelector('.xbox-nav');
    if (!edge || !nav) return;
    // Top-level capsules only: the pill's glass layer, not the selection lens
    // that rides inside the pill (it lifts *above* the pill's rim — a hole
    // measured while it was lifted let the raw page show above the bar).
    const caps = () => [...nav.querySelectorAll('[data-liquid]')].filter((el) =>
        el.classList.contains('nav-pill-glass') || !el.closest('.nav-pill, .xbox-nav [data-liquid] [data-liquid]'));
    let raf = 0;
    const build = () => {
        raf = 0;
        const box = edge.getBoundingClientRect();
        if (box.width < 1 || box.height < 1) return;
        const W = Math.ceil(box.width), H = Math.ceil(box.height);
        let holes = '';
        for (const el of caps()) {
            // Layout box, not the transformed one: a capsule caught mid-press
            // (press.js swells it) must not leave a swollen hole behind.
            const r = el.getBoundingClientRect();
            const w = el.offsetWidth, h = el.offsetHeight;
            if (w < 1 || h < 1) continue;
            const x = r.left + r.width / 2 - w / 2 - box.left, y = r.top + r.height / 2 - h / 2 - box.top;
            const rad = Math.min(parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0, w / 2, h / 2);
            holes += '<rect x="' + x.toFixed(2) + '" y="' + y.toFixed(2) +
                '" width="' + w + '" height="' + h + '" rx="' + rad.toFixed(2) + '" fill="black"/>';
        }
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '">' +
            '<defs><mask id="h"><rect width="100%" height="100%" fill="white"/>' + holes + '</mask></defs>' +
            '<rect width="100%" height="100%" fill="black" mask="url(#h)"/></svg>';
        edge.style.setProperty('--edge-holes', 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '")');
    };
    const queue = () => { if (!raf) raf = requestAnimationFrame(build); };
    const ro = new ResizeObserver(queue);
    ro.observe(edge);
    caps().forEach((el) => ro.observe(el));
    const inner = nav.querySelector('.nav-inner');
    if (inner) ro.observe(inner);
    window.addEventListener('resize', queue, { passive: true });
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(queue);
    queue();
}

function initLiquidGlass() {
    if (!LiquidGlass.supported) return;
    LiquidGlass.scan(document);
    // Content swapped into #main may carry its own [data-liquid] controls.
    // afterSwap too: preload.js's cache-hit and back/forward swaps dispatch
    // only a synthetic afterSwap, never afterSettle. (scan is idempotent.)
    const rescanMain = (e) => {
        if (e.target && e.target.id === 'main') LiquidGlass.scan(e.target);
    };
    document.addEventListener('htmx:afterSwap', rescanMain);
    document.addEventListener('htmx:afterSettle', rescanMain);
    initScrollEdgeHoles();
    // Page overlays (captures lightbox) are injected into #spa-overlay-container
    // by SPA nav outside htmx's swap lifecycle — rescan when its children change.
    const overlays = document.getElementById('spa-overlay-container');
    if (overlays) {
        new MutationObserver(() => LiquidGlass.scan(overlays)).observe(overlays, { childList: true });
    }
}
