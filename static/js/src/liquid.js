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
    // One tile set carries both fields: R,G = displacement, B = rim plane.
    // (Separate spec tiles cost 8 more feImage passes + a merge in every filter,
    // re-run on every composited frame — measured as the bulk of the filter's
    // GPU time.) 3 texels/CSS px: the fine gleam needs it; the bend is smooth.
    // A whole number of texels per screen pixel: at an uneven 2.4 to 1 (3 per CSS px at 125%)
    // the thin glint fell between samples, weaker on one control than on the next.
    const _dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    const SS = +(_dpr * Math.max(1, Math.ceil(2.4 / _dpr))).toFixed(4);
    // What Chromium gets of a whole map: one texel per screen pixel, so nothing is stretched.
    // On denser screens 1.5 per CSS px has to do (these maps are re-sent every frame).
    const MAP_D = _dpr <= 1.5 ? _dpr : 1.5;
    const AA = 3;                 // rim plane: AA×AA box-filter sub-samples near the rim
    // Corner tiles extend this far (CSS px) past their quadrant on the inner
    // sides, so neighbouring tiles always overlap (see place()).
    const TILE_OV = 1;
    const CORNER_N = 2.706, CORNER_REACH = 1.296;   // continuous corners, as glass-core.js
    const SLOPE_MAX = 12.0;       // ≈ tan(85°) — the rim's steepest slope (smooth-clamped)
    const SQUEEZE_MAX = 2.6;      // the fold may compress the backdrop at most this much

    // Optical presets.
    //   bezel     — width of the curved rim band (px).
    //   thickness — slab height the refracted ray travels through (px) at a 40px
    //               reference size; scaled with the element's short side so big
    //               sheets bend more. ~26px is where content visibly bends and
    //               slides at the edge.
    //   ior       — index of refraction of the slab.
    //   ss        — displacement sub-samples (4 = jittered box filter). 1 in every
    //               preset (only a held lens gets 4, see LIFT_SS):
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
    //   knee      — how much of the light above 75% is left (1 = all). The page behind never
    //               gets there, a white screenshot does: light labels must stay legible on it.
    //   spec      — strength of the rim light (lit from straight above, see specAt).
    //   edge      — how dark the band just inside the rim light gets (0..1). Light
    //               alone can't outline glass over bright content; dark next to
    //               light reads over anything (iOS 27's darkened edge).
    //   glow      — the soft light just inside the edge, all round (0 = none).
    //   specWhite — white in the rim light, on top of the backdrop's own colour.
    //   ca        — chromatic aberration: R/B displacement = (1 ± ca) × G. 0 on every pane,
    //               as on the cards and on an iPhone: even 5% left coloured fringes along the
    //               edges and in the corners. Only the lifted selection drop ramps it up.
    //
    // Everything here matches the GPU cards (glass-core.js), measured on even pages, so both
    // glasses read as one: colour, glint, glow, hairline and, size for size, the bend (their
    // REFRACT_BEZEL and REFRACT_THICKNESS). Frost is the one difference: small controls stay
    // clearer, because at 3px they read as fog.
    // No shade inside the edge, as on the iPhone: the dark hairline on the sides is --lg-side
    // (liquid.css), and `edge`, a wide dark band, stays at 0.
    const PRESETS = {
        // Nav pill / chips / small buttons. Near-clear: Liquid Glass reads as
        // glass because you see *through* it and the rim bends what you see.
        // At 3.2px of frost the pane read as fog or plastic and buried the
        // bend. Label legibility over busy art is the job of the knee and the
        // labels' own dark halo (liquid.css), not of fogging the glass.
        // Tone 1: glass passes light, it doesn't smoke it.
        capsule: { bezel: 17, thickness: 56, ior: 1.5, ss: 1, blur: 1.1, rimBlur: 1.1,  rimGain: 3.2, saturate: 1.17,  tone: 0.86,  knee: 0.1,  spec: 1.85,  edge: 0, specWhite: 0.145, glow: 0.2,  ca: 0 },
        // Sliding selection indicator: the clearest glass in the app — a magnifier.
        lens:    { bezel: 12, thickness: 26, ior: 1.5, ss: 1, caLive: 1, lift: { mag: 2.2, fall: 1.4 }, blur: 0.9, rimBlur: 0.9,  rimGain: 3.2, saturate: 1.17,  tone: 0.86, knee: 0.1, spec: 1.65,  edge: 0, specWhite: 0.145, glow: 0,  ca: 0 },
        // Floating bars with body text (toasts, captures selection bar): light frost.
        bar:     { bezel: 19, thickness: 50, ior: 1.5, ss: 1, blur: 3,   rimBlur: 3,    rimGain: 2.2, saturate: 1.17,  tone: 0.86,  knee: 0.1, spec: 2, edge: 0, specWhite: 0.145, glow: 0.2,  ca: 0 },
        // Sticky section headers (timeline months, the library column header):
        // the bar's optics with a little more frost and shade (3px, tone 0.92) —
        // rows scroll right under small column labels, and at the bar's 1.6px a
        // status pill behind "STATUS" read as part of the label. On sliced maps. A wide, short bar is almost all
        // neutral interior; whole maps on two pinned month headers took the
        // compositor from 3 to 9ms a frame while scrolling (44fps on the iGPU),
        // sliced 5ms at 60fps. Scrolling re-sends a header's map every frame —
        // the content under it moves — so it pays where a toast never does.
        header:  { even: 1, bezel: 19, thickness: 50, ior: 1.5, ss: 1, blur: 3,   rimBlur: 3,    rimGain: 2.2, saturate: 1.17,  tone: 0.86, knee: 0.1, spec: 2, edge: 0, specWhite: 0.145, glow: 0.2,  ca: 0, sliced: 1 },
        // Large floating panels (command palette): the most frost, since
        // lists of text sit on it — still half what it was (8px read as fog).
        // sliced: a sheet's whole map is mostly neutral interior, and Chromium
        // re-sends every map pixel to the compositor on every frame the page
        // submits (a caret blink, a keystroke): the palette's whole maps were
        // ~3.2M texels a frame, ~25ms of compositor time — 13fps while typing.
        // Its nine-slice tiles carry ~1/27 of that: 60fps, same glass.
        panel:   { even: 1, bezel: 28, thickness: 45, ior: 1.5, ss: 1, blur: 4,   rimBlur: 4,    rimGain: 1.3, saturate: 1.17, tone: 0.86,  knee: 0.1, spec: 2,  edge: 0, specWhite: 0.145, glow: 0.2, ca: 0, sliced: 1 },
        // Modal sheets (command palette, shortcuts) — iOS Control Center: the
        // page around the sheet is blurred by the overlay's scrim, which is cut
        // away under the sheet (cmd-palette.js _cmdHole), so the sheet refracts
        // the sharp page under a light frost and passes light rather than
        // dimming it (tone ~1; the knee still tames a bright screenshot). Text
        // contrast comes from the content modules on the sheet (liquid.css),
        // not from fogging the glass: at frost 6 the sheet matched the blurred
        // page around it and lost its edge.
        sheet:   { even: 1, bezel: 30, thickness: 45, ior: 1.5, ss: 1, blur: 4.5, rimBlur: 4.5,    rimGain: 1.3, saturate: 1.17,  tone: 0.92, knee: 0.1,  spec: 2,  edge: 0, specWhite: 0.145, glow: 0.2,  ca: 0, sliced: 1 },
    };

    // How strongly the rim light and dark edge follow the glass's own colour, against the white
    // in specWhite. Fitted to the cards on a black, a medium and a bright page: with more white
    // the glint was twice theirs over black, and the glow a grey haze.
    const RIM_TINT = 1.6;
    const presetFor = (name) => PRESETS[name] || PRESETS.capsule;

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

    // Rim light minus dark edge (−1..1) at distance d (px inside the edge), outward
    // normal n. It only says where; the colour comes from the live backdrop in the
    // filter (see buildFilter), so the rim glints with what is behind it.
    //   gleam - a fine line centred ~0.8px in, so it never sits on the clipped,
    //           anti-aliased boundary pixels (that is what made it look jagged).
    //   dark  - the darkened edge: clear of the gleam's hairline (so the unlit
    //           sides keep their outline), deepest right inside it, gone by
    //           mid-bezel, a little lighter on the lit side.
    // Lit along the top and, a little less, along the bottom, as iOS 27 is; it fades round
    // the ends (half gone by 40°, as on an iPhone's search bar) to nothing at the sides, where the dark hairline is (--lg-side, liquid.css).
    // Kept under full strength and the top above the bottom: an even ring of light reads as
    // a drawn outline, not as glass catching light.
    // Callers area-average this over AA x AA sub-samples, so d <= 0 (outside the
    // shape) contributes 0 and the boundary is properly filtered.
    function specAt(d, nx, ny, o) {
        if (d <= 0) return 0;
        const up = Math.max(-ny, 0);
        // How the light fades round a corner: RIM_WRAP and RIM_CREST in glass-core.js.
        const wrap = 0.75 * Math.pow(Math.abs(ny), 2.7) + 0.25 * Math.pow(Math.abs(ny), 12);
        const key = ny < 0 ? wrap * 0.45 : 0;
        const bounce = ny > 0 ? wrap * 0.405 * 0.9 : 0;
        // The cards' line: one bright row and a fainter one inside it, about 0.8px wide as on an
        // iPhone. It can be that thin because every map lies on whole screen pixels.
        const g = d - 0.52;
        const gleam = Math.exp(-(g * g) / (2 * 0.32 * 0.32));
        // The soft glow inside the edge that the cards get from mirroring what is around them.
        const glow = o.glow * (0.2 + 0.8 * Math.pow(Math.abs(ny), 2.7)) * Math.exp(-d / 4.8);
        const light = clamp(gleam * (0.004 + 0.9 * key + bounce) * o.spec + glow * (1 - gleam), 0, 1);
        const dark = o.edge * Math.exp(-d / (o.bezel * 0.3)) * (1 - 0.35 * up) * (1 - gleam);
        return clamp(light - dark * (1 - light), -1, 1);
    }

    // Corner geometry (top-left corner, element coords, corner circle centre at
    // (r, r)). Returns [distInside, outwardNx, outwardNy]. Exact for points within
    // c of both near edges as long as the element is ≥ 2c in both dimensions.
    // n = 2 is a circular corner; above it the curve starts gently, as Apple's continuous
    // corner does (glass-core.js CORNER_REACH, CORNER_N).
    function cornerSample(x, y, r, n) {
        const qx = r - x, qy = r - y;
        if (qx > 0 && qy > 0) {
            const L = Math.pow(Math.pow(qx, n) + Math.pow(qy, n), 1 / n) || 1e-6;
            const gx = Math.pow(qx / L, n - 1), gy = Math.pow(qy / L, n - 1), k = Math.hypot(gx, gy);
            return [(r - L) / k, -gx / k, -gy / k];
        }
        return qx > qy ? [r - qx, -1, 0] : [r - qy, 0, -1];
    }
    // What the bend follows. A bezel wider than the corner's radius reaches past the corner's
    // centre, where the plain distance folds into a crease along the diagonal, so going in it
    // hands over to a corner rounder than the bezel is wide (o.deep). As in glass-core.js.
    function bendSample(x, y, r, o) {
        const a = cornerSample(x, y, r, o.n);
        if (o.deep <= r || a[0] <= 0) return a;
        const b = cornerSample(x, y, o.deep, o.nDeep);
        const s = clamp(a[0] / (o.bezel * 0.45), 0, 1), t = s * s * (3 - 2 * s);
        const nx = a[1] + (b[1] - a[1]) * t, ny = a[2] + (b[2] - a[2]) * t, k = Math.hypot(nx, ny) || 1e-6;
        return [a[0] + (b[0] - a[0]) * t, nx / k, ny / k];
    }

    // The tile profile for an element of size w×h. Integer radius/corner and a
    // 0.1-step thickness scale keep the cache small; the same function serves
    // live layout and a morph's pinned profile, so a morph that lands on its
    // target produces the *identical* tiles the target element uses.
    function profileFor(o, w, h, cssRadius) {
        const round = Math.min(cssRadius, w / 2, h / 2);
        // As the cards' corners (glass-webgpu.js): the curve reaches further along the edge
        // than the circle and keeps its depth; a pill has no room for that and stays round.
        const reach = clamp(Math.min(w, h) / 2 / Math.max(round, 1), 1, CORNER_REACH);
        const r = Math.floor(round * reach);
        const n = Math.round(-100 / Math.log2(1 - 0.292893 / reach)) / 100;
        const deep = r < o.bezel * 1.35 ? Math.floor(Math.min(o.bezel * 1.35, w / 2, h / 2)) : r;
        const c = Math.floor(Math.min(Math.max(r, deep, o.bezel), w / 2, h / 2));
        const k = Math.round(clamp(Math.min(w, h) / 40, 0.85, 1.6) * 10) / 10;
        const maxBend = Math.round(Math.min(w, h) * 0.42);
        const oo = Object.assign({}, o, { bezel: Math.min(o.bezel, Math.max(c, 1)), thickness: o.thickness * k, maxBend, n, deep, nDeep: deep > r ? CORNER_N : n });
        return { r, c, oo, key: c + '|' + r + '|' + k + '|' + maxBend + '|' + n };
    }

    const _tileCache = new Map();

    // ---- Persistent tile cache. Tiles are a pure function of (profile, optics
    // code), so they survive page loads in localStorage instead of being rebuilt
    // on every navigation. The storage key embeds a hash of the optics functions'
    // own source plus the resolution constants: changing the maths invalidates
    // stale tiles automatically — nothing to remember to bump.
    const _codeSig = (() => {
        const src = bendPhys.toString() + bendAt.toString() + bendMag.toString() + specAt.toString() + cornerSample.toString() + bendSample.toString() +
            tilePixels.toString() + wholePixels.toString() + cutPlanes.toString() + planeTree.toString() +
            '|' + SS + '|' + MAP_D + '|' + AA + '|' + TILE_OV;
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
    //   B    rim plane, light − dark around ½ (see specAt; colour comes from the
    //        backdrop in the filter)
    //   A    255 — tiles are opaque so overlapping slices never blend
    // (The filter does not read this RGBA directly: planeTree splits it into
    // grey planes and buildFilter repacks them colour-proof — dx into alpha.)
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
        // ×4, not ×2: displacements use only the middle half of the code range,
        // ¼..¾. dx ends up in the map's alpha and dy in its premultiplied grey,
        // so dy's precision scales with alpha — keeping alpha ≥ ¼ keeps dy to
        // ≥ 32 levels across the full bend even where dx is at its extreme.
        const scale = Math.max(1, maxBend * 4 * 1.02);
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
        const encS = (a) => Math.round((0.5 + 0.5 * clamp(a, -1, 1)) * 255);

        // Mirrored corners: flipping an axis negates that axis's displacement and
        // normal component. Spec is re-evaluated from the mirrored normal because
        // the light direction is not symmetric.
        let bend = (d) => bendAt(d, o);
        function corner(flipX, flipY) {
            const px = new Uint8ClampedArray(nc * nc * 4);
            for (let j = 0; j < nc; j++) for (let i = 0; i < nc; i++) {
                const si = flipX ? nc - 1 - i : i, sj = flipY ? nc - 1 - j : j;
                const fx = flipX ? -1 : 1, fy = flipY ? -1 : 1;
                const [dc, ncx, ncy] = cornerSample((si + 0.5) / SS, (sj + 0.5) / SS, r, o.n);
                const [db, bnx, bny] = bendSample((si + 0.5) / SS, (sj + 0.5) / SS, r, o);
                // Outside the arc the edge's bend is *continued*, not dropped to
                // zero: the map is bilinearly scaled, and a full-bend → no-bend
                // step right on the silhouette made the edge pixels sample
                // half-bent positions — a noisy, aliased outline. Those pixels
                // are clipped by the border-radius anyway.
                const m = bend(Math.max(db, 0));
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
                        const [d, nx, ny] = cornerSample((si + (sx + 0.5) / AA) / SS, (sj + (sy + 0.5) / AA) / SS, r, o.n);
                        acc += specAt(d, fx * nx, fy * ny, o);
                    }
                    a = acc * inv;
                }
                const p = (j * nc + i) * 4;
                px[p] = enc(-fx * bnx * m);          // inward = −outward normal
                px[p + 1] = enc(-fy * bny * m);
                px[p + 2] = encS(a);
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
                px[p + 2] = encS(acc / AA); px[p + 3] = 255;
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

    // ---- Colour-proof encoding. Chromium colour-manages every image and colour
    // constant in a filter into the *display's* colour space before the filter
    // reads it. On a wide-gamut screen an RGB triple that means (dx, dy, spec)
    // comes out mixed: measured on a P3-class OLED, a map asking for 25.5px moved
    // 20px, and the neutral #808000 read back with B ≥ 0.1, so the specular mask
    // was on across every pane (a milky fog). Only the grey axis survives any
    // calibrated profile (white → white, grey → grey, up to a sub-level tone-curve
    // difference), so each quantity ships as its own *grey* image — a plane.
    // Repacking the planes into a coloured (R dx, G dy) map is NOT enough: once
    // any feImage feeds a result, Chromium colour-converts that whole result as
    // a colour when feDisplacementMap reads it — however many matrices,
    // composites, blurs or offsets sit in between (measured: a pure dy of 16px
    // also moved x by 3.2px, and a pure dx of 16px moved 13.6px — the
    // reflection leaned a few degrees). Only maths-born maps (feFlood +
    // transfers) escape, and only two things survive the conversion exactly:
    // alpha, and a grey colour. So the map the displacement reads is
    // (dy, dy, dy) with alpha dx, selected as A and G — see buildFilter.
    //   x: R = dx   y: R = dy   s: R = rim plane (½ = neither light nor dark)
    // Two layouts:
    //   whole  — one image per plane covering the element (static glass): no
    //            nine-slice merge, fewer filter steps than the old single tile set.
    //   sliced — nine-slice tiles per plane (glass that resizes every frame: the
    //            segmented lens, morph ghosts). x skips the top/bottom strips and
    //            y the side strips — that component is zero there.
    const XS = ['l', 'r', 'tl', 'tr', 'bl', 'br'];
    const YS = ['t', 'b', 'tl', 'tr', 'bl', 'br'];

    // The nine-slice tiles composed into one W×H texel map (SS texels / CSS px),
    // exactly as place() lays them out, minus the overlaps (no AA seams here).
    function wholePixels(t, W, H) {
        const n = t.t.h, nc = t.tl.w;
        const px = new Uint8ClampedArray(W * H * 4);
        for (let i = 0; i < W * H; i++) { px[i * 4] = 128; px[i * 4 + 1] = 128; px[i * 4 + 2] = 128; px[i * 4 + 3] = 255; }
        const put = (X, Y, src, si) => {
            if (X < 0 || Y < 0 || X >= W || Y >= H) return;
            const p = (Y * W + X) * 4;
            px[p] = src[si]; px[p + 1] = src[si + 1]; px[p + 2] = src[si + 2];
        };
        for (let X = n; X < W - n; X++) for (let j = 0; j < n; j++) { put(X, j, t.t.px, j * 4); put(X, H - n + j, t.b.px, j * 4); }
        for (let Y = n; Y < H - n; Y++) for (let i = 0; i < n; i++) { put(i, Y, t.l.px, i * 4); put(W - n + i, Y, t.r.px, i * 4); }
        // Corner tiles are nc ≥ n texels (their inner overlap); only the n×n
        // quadrant at the element's own corner is used.
        const k = nc - n;
        for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
            put(i, j, t.tl.px, (j * nc + i) * 4);
            put(W - n + i, j, t.tr.px, (j * nc + k + i) * 4);
            put(i, H - n + j, t.bl.px, ((k + j) * nc + i) * 4);
            put(W - n + i, H - n + j, t.br.px, ((k + j) * nc + k + i) * 4);
        }
        return { w: W, h: H, px };
    }

    // Whole planes → the same picture in fewer texels: a bar's long middle is one column
    // repeated, so it is kept once and stretched between the two ends. Chromium copies
    // every map texel again on each frame the page submits; the nav's capsules went from
    // 156K texels to a fifth of that. The middle is found by comparing columns, not from
    // the shape. Ends overlap it by 2 texels, so no seam reads the flood underneath.
    // null for short shapes: five more pieces cost about what 16K texels do (measured),
    // so it takes a nav bar, not a chip. m is left out where it is neutral.
    function cutPlanes(pl) {
        const w = pl.x.w, all = [pl.x, pl.y, pl.s], mid = w >> 1;
        const same = (c) => all.every((n) => {
            for (let y = 0; y < n.h; y++) if (n.px[(y * w + c) * 4] !== n.px[(y * w + mid) * 4]) return false;
            return true;
        });
        let a = mid, b = mid;
        while (a > 0 && same(a - 1)) a--;
        while (b < w - 1 && same(b + 1)) b++;
        if ((b - a) * pl.x.h * 3 < 30000) return null;
        const crop = (n, from, cw) => {
            const px = new Uint8ClampedArray(cw * n.h * 4);
            for (let y = 0; y < n.h; y++) px.set(n.px.subarray((y * w + from) * 4, (y * w + from + cw) * 4), y * cw * 4);
            return { w: cw, h: n.h, px };
        };
        const out = { w, a, b: b + 1 };
        for (const k in pl) {
            const m = crop(pl[k], mid, 1);
            out[k] = { l: crop(pl[k], 0, a + 2), r: crop(pl[k], b - 1, w - b + 1) };
            if (m.px.some((v, i) => i % 4 < 3 && v !== 128)) out[k].m = m;
        }
        return out;
    }

    // tilePixels' RGBA (R,G = displacement, B = specular) → grey planes, in the
    // whole (W given) or sliced layout. Leaves are {w, h, px}; encodeTree turns
    // them into PNG data URLs.
    // d: texels per CSS px of a whole map (1.5 unless given).
    function planeTree(t, W, H, d) {
        const grey = (src, ch) => {
            const m = src.w * src.h, px = new Uint8ClampedArray(m * 4);
            for (let i = 0; i < m; i++) {
                const v = src.px[i * 4 + ch];
                px[i * 4] = v; px[i * 4 + 1] = v; px[i * 4 + 2] = v; px[i * 4 + 3] = 255;
            }
            return { w: src.w, h: src.h, px };
        };
        // Whole maps are built at SS and then resampled down to 1.5 texels/CSS
        // px. Chromium re-processes a backdrop filter's feImage pixels on every
        // frame the backdrop moves — measured while scrolling, the nav pill's
        // three SS=3 planes (431K px) cost ~2.5ms of compositor and ~4ms of main
        // thread per frame; at 1.5 (~108K px) the glass is indistinguishable
        // (mean |Δ| ≈ 1 level on real content). The planes stay separate greys:
        // dx carried in an image's own alpha, or in a coloured image, broke
        // (edge coverage / colour conversion — see buildFilter's pack).
        // Area-weighted resample to round(size / k) texels: every output texel
        // spans the same width of the element. (A plain k×k box with a partial
        // last block put the rim's most extreme row in a full-size bottom texel
        // and visibly pushed the bottom fold.)
        const box = (src, ch, k) => {
            const w = Math.max(1, Math.round(src.w / k)), h = Math.max(1, Math.round(src.h / k));
            const fx = src.w / w, fy = src.h / h;
            const span = (i, f, n) => {   // [[sourceIndex, weight]...] for output texel i
                const a = i * f, b = Math.min(n, (i + 1) * f), out = [];
                for (let s = Math.floor(a); s < b; s++) out.push([s, Math.min(b, s + 1) - Math.max(a, s)]);
                return out;
            };
            const tmp = new Float32Array(w * src.h);
            for (let i = 0; i < w; i++) {
                const sp = span(i, fx, src.w);
                for (let y = 0; y < src.h; y++) {
                    let acc = 0, wt = 0;
                    for (const [s, c] of sp) { acc += c * src.px[(y * src.w + s) * 4 + ch]; wt += c; }
                    tmp[y * w + i] = acc / wt;
                }
            }
            const px = new Uint8ClampedArray(w * h * 4);
            for (let j = 0; j < h; j++) {
                const sp = span(j, fy, src.h);
                for (let i = 0; i < w; i++) {
                    let acc = 0, wt = 0;
                    for (const [s, c] of sp) { acc += c * tmp[s * w + i]; wt += c; }
                    const v = Math.round(acc / wt), p = (j * w + i) * 4;
                    px[p] = v; px[p + 1] = v; px[p + 2] = v; px[p + 3] = 255;
                }
            }
            return { w, h, px };
        };
        if (W) {
            const all = wholePixels(t, W, H);
            const k = SS / (d || MAP_D);
            const x = box(all, 0, k), y = box(all, 1, k), s = box(all, 2, k);
            return { scale: t.scale, x, y, s, cut: cutPlanes({ x, y, s }) };
        }
        const pick = (set, names, ch) => { const o = {}; for (const s of names) o[s] = grey(set[s], ch); return o; };
        const out = { scale: t.scale, x: pick(t, XS, 0), y: pick(t, YS, 1), s: pick(t, SLICES, 2) };
        // The lifted profile only changes the bend; the rim plane is shared.
        if (t.alt) out.alt = { x: pick(t.alt, XS, 0), y: pick(t.alt, YS, 1) };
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
                'const SS=' + SS + ',AA=' + AA + ',TILE_OV=' + TILE_OV + ',SLOPE_MAX=' + SLOPE_MAX + ',SQUEEZE_MAX=' + SQUEEZE_MAX + ',MAP_D=' + MAP_D + ';',
                'const clamp=' + clamp.toString() + ';',
                'const SLICES=' + JSON.stringify(SLICES) + ',XS=' + JSON.stringify(XS) + ',YS=' + JSON.stringify(YS) + ';',
                bendPhys.toString(), bendAt.toString(), bendMag.toString(), specAt.toString(), cornerSample.toString(), bendSample.toString(), tilePixels.toString(),
                wholePixels.toString(), cutPlanes.toString(), planeTree.toString(),
                // One OffscreenCanvas per image is cheap and lets the encodes
                // run concurrently. A profile's pixels are kept for the whole
                // maps of every size an element of that profile takes.
                // PNGs are written here (8-bit grey, deflated by the native
                // CompressionStream) rather than by convertToBlob: Chromium
                // parks that encode while a page is loading, so finished maps
                // sat ~1s and glass showed up at ~1.6s on a first visit.
                `const rd=new FileReaderSync(),px=new Map();
                const CRC=new Int32Array(256).map((_,i)=>{for(let k=0;k<8;k++)i=i&1?(i>>>1)^0xEDB88320:i>>>1;return i;});
                const chunk=(type,data)=>{
                  const b=new Uint8Array(data.length+12),v=new DataView(b.buffer);v.setUint32(0,data.length);
                  for(let i=0;i<4;i++)b[4+i]=type.charCodeAt(i);
                  b.set(data,8);let c=-1;for(let i=4;i<8+data.length;i++)c=CRC[(c^b[i])&255]^(c>>>8);
                  v.setUint32(8+data.length,~c>>>0);return b;};
                const greyPng=async(n)=>{
                  const raw=new Uint8Array((n.w+1)*n.h);
                  for(let y=0,o=0,p=0;y<n.h;y++){raw[o++]=0;for(let x=0;x<n.w;x++,p+=4)raw[o++]=n.px[p];}
                  const z=new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
                  const h=new Uint8Array(13),v=new DataView(h.buffer);v.setUint32(0,n.w);v.setUint32(4,n.h);h[8]=8;
                  return new Blob([new Uint8Array([137,80,78,71,13,10,26,10]),chunk('IHDR',h),chunk('IDAT',z),chunk('IEND',new Uint8Array(0))],{type:'image/png'});};
                const enc=async(n)=>{
                  if(n&&n.px&&typeof CompressionStream!=='undefined')return rd.readAsDataURL(await greyPng(n));
                  if(n&&n.px){const cv=new OffscreenCanvas(n.w,n.h);cv.getContext('2d').putImageData(new ImageData(n.px,n.w,n.h),0,0);
                    return rd.readAsDataURL(await cv.convertToBlob({type:'image/png'}));}
                  if(n&&typeof n==='object'){const o={};await Promise.all(Object.keys(n).map(async(k)=>{o[k]=await enc(n[k]);}));return o;}
                  return n;};
                onmessage=async(e)=>{const{key,pkey,c,r,o,W,H,D}=e.data;try{
                  let t=px.get(pkey);
                  if(!t){t=tilePixels(c,r,o);px.set(pkey,t);if(px.size>24)px.delete(px.keys().next().value);}
                  postMessage({key,tiles:await enc(planeTree(t,W,H,D))});
                }catch(err){postMessage({key,error:String(err)});}};`,
            ].join('\n');
            _worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
            _worker.onmessage = (e) => {
                const { key, tiles } = e.data;
                const job = _waiting.get(key);
                _waiting.delete(key);
                _building = false;
                if (!tiles) { failWorker(); if (job) finish(key, buildSync(job.args), job.cbs); return; }
                finish(key, tiles, job ? job.cbs : []);
                pump();
            };
            _worker.onerror = failWorker;
        } catch (_) {
            _workerDead = true; _worker = null;
        }
        return _worker;
    }
    // One map at a time, start to finish, the most needed first. Posted all at
    // once, every map's maths ran before the first encode, so all the glass waited
    // for the last map — including maps for hidden lightbox buttons, and for sizes
    // the page's fonts had already changed. cb.rank(): 2 on screen, 1 not, 0 stale.
    let _building = false, _pumpQueued = false;
    function pump() {
        _pumpQueued = false;
        if (_building || !_worker) return;
        let best = null, bestRank = 0;
        for (const [key, job] of _waiting) {
            const rank = job.cbs.length ? Math.max(...job.cbs.map((cb) => (cb.rank ? cb.rank() : 1))) : 1;
            if (!rank) { _waiting.delete(key); continue; }
            if (rank > bestRank) { best = key; bestRank = rank; }
        }
        if (best === null) return;
        const [c, r, o, W, H, D] = _waiting.get(best).args;
        _building = true;
        _worker.postMessage({ key: best, pkey: tileKey(c, r, o), c, r, o, W, H, D });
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
        // Whole maps are per size (a window resize mints new ones): bound it.
        if (_tileCache.size > 96) _tileCache.delete(_tileCache.keys().next().value);
        persistTiles(key, tiles);
        for (const cb of cbs) cb(tiles);
    }
    // args: [c, r, o, W, H, D] — W/H only for a whole map, D its texels per CSS px.
    const _syncPx = new Map();
    function buildSync(args) {
        const pk = tileKey(args[0], args[1], args[2]);
        let t = _syncPx.get(pk);
        if (!t) { t = tilePixels(args[0], args[1], args[2]); _syncPx.set(pk, t); if (_syncPx.size > 8) _syncPx.delete(_syncPx.keys().next().value); }
        return encodeSync(planeTree(t, args[3], args[4], args[5]));
    }

    // Synchronous fallback (no OffscreenCanvas / worker failed): encode here.
    let _scratch = null, _scratchCtx = null;
    function encodeSync(n) {
        if (n && n.px) {
            if (!_scratch) {
                _scratch = document.createElement('canvas');
                _scratchCtx = _scratch.getContext('2d', { willReadFrequently: true });
            }
            _scratch.width = n.w; _scratch.height = n.h;
            _scratchCtx.putImageData(new ImageData(n.px, n.w, n.h), 0, 0);
            return _scratch.toDataURL('image/png');
        }
        if (n && typeof n === 'object') {
            const o = {};
            for (const k in n) o[k] = encodeSync(n[k]);
            return o;
        }
        return n;
    }

    const tileKey = (c, r, o) =>
        [c, r, o.bezel, o.thickness, o.ior, o.spec, o.maxBend || 0, SS, AA, SQUEEZE_MAX, o.edge, o.glow, o.n, o.deep,
            o.lift ? o.lift.mag : 0, o.lift ? o.lift.fall : 0].map((v) => v.toFixed(2)).join('|');

    // Planes for a profile — sliced tiles, or (W, H given) one whole W×H-texel
    // map: returned immediately when cached (memory or localStorage); otherwise
    // null, and `cb(tiles)` fires when the worker delivers them. `sync` forces
    // an immediate main-thread build.
    function tilesFor(c, r, o, cb, sync, W, H, D) {
        const pkey = tileKey(c, r, o);
        const key = W ? pkey + '|W' + W + 'x' + H + (D ? '@' + D : '') : pkey;
        const hit = _tileCache.get(key);
        if (hit) return hit;
        const stored = tileStore()[key];
        if (stored) { _tileCache.set(key, stored); return stored; }
        const w = !sync && worker();
        if (w) {
            const job = _waiting.get(key);
            if (job) { if (cb) job.cbs.push(cb); return null; }
            _waiting.set(key, { args: [c, r, o, W, H, D], cbs: cb ? [cb] : [] });
            // After the current task, so a whole scan is ranked together.
            if (!_pumpQueued) { _pumpQueued = true; queueMicrotask(pump); }
            return null;
        }
        const tiles = buildSync([c, r, o, W, H, D]);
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
    // Tone curve: fitted to the cards' (glass-core.js colorGrade) over 9000 colours, together
    // with saturate 1.17. Theirs looks at the whole colour and a table at one channel, so a
    // plain 0.86 line was up to 8 levels off in strong or dark colours; this halves that.
    // It starts above 0: never fully black, as on the cards (BLACK_LIFT).
    const CARD_TONE = [0.034, 0.099, 0.163, 0.2265, 0.293, 0.362, 0.432, 0.503, 0.575, 0.646];
    // Only near white, which the page never reaches but a screenshot does, a knee holds it
    // back (see PRESETS.knee), so light labels on it stay legible.
    function toneTable(o) {
        const KNEE_AT = 0.75, N = 12, table = [];
        for (let i = 0; i <= N; i++) {
            const x = i / N;
            const y = x <= KNEE_AT ? CARD_TONE[i] : CARD_TONE[9] + (x - KNEE_AT) * 0.86 * o.knee;
            table.push(clamp(y * o.tone / 0.86, 0, 1).toFixed(4));
        }
        return table.join(' ');
    }
    // The colour stage's last step — out = glass + (light − dark) × (RIM_TINT × glass
    // + specWhite) — as feComposite arithmetic over the signed plane (½ = neither).
    // soft: only the light, halved around ½ (see softRim).
    const rimK = (o, soft) => (soft
        ? { k1: 1, k2: 0, k3: -0.5, k4: 0.5 }      // ½ + light × CATCH(glass) / 2
        : { k1: 2 * RIM_TINT, k2: 2 * o.specWhite, k3: 1 - RIM_TINT, k4: -o.specWhite });
    // Light at the edge for glass of brightness 0, 0.1 … 1: fitted to the cards (their rim over
    // a black, a medium and a bright page: 33, 92 and 120 of 255).
    const CATCH = '0.14 0.308 0.468 0.614 0.68 0.60 0.44 0.36 0.33 0.32 0.32';
    // Headers, menus and sheets: the cards' steadier light (glass-core.js, `even`).
    const CATCH_EVEN = '0.13 0.30 0.40 0.43 0.43 0.40 0.385 0.36 0.33 0.32 0.32';
    const rimGainRow = (g) => '0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  ' + g + ' ' + g + ' 0 0 -0.02';

    // `full` builds every optional path (crisp rim + chromatic aberration) even
    // when this preset would skip them, so a morph ghost can blend between
    // presets that differ in topology (see handle.blendLook).
    // `mode` — 'whole' or 'sliced' map layout (see planeTree), or 'group': one
    // filter for several glass shapes (see group()), `grp` = [{x, y, w, h, tiles,
    // k}] — each member's whole planes placed at its offset over the neutral
    // flood, its codes rescaled by k (its map scale / the group's) so one
    // displacement scale serves all of them.
    //
    // STAGES — one graph: a single <filter> without dispersion, three chained with it
    //   (`backdrop-filter: url(#id-a) url(#id-b) url(#id-c)`):
    //     a  lens        map → refract → frost
    //     b  dispersion  (only with chromatic aberration) its own copy of the map
    //     c  colour      saturate → tone → rim light, from stage b's output
    //                    (without dispersion: the tail of stage a)
    // Chromium sends a backdrop filter to the compositor as a *tree*: every
    // result read by two primitives is written out (and run) once per reader,
    // map images included, on every frame the page submits — the aurora
    // drifting, a caret blinking, a scroll. In the one-graph version the
    // rim light re-read the lens and the dispersion re-read the frost, so the
    // palette panel shipped its three map planes 21 times a frame (~80ms of
    // compositor time each repaint, measured). Across a stage boundary the
    // previous stage arrives as SourceGraphic — a finished image, free to read
    // any number of times. Same primitives, same order: pixel-identical
    // (measured: 0 levels of difference on the panel, dispersion included).
    function buildFilter(id, o, full, mode, grp) {
        const stage = (sid) => mk('filter', {
            id: sid, x: 0, y: 0, width: 1, height: 1,
            filterUnits: 'userSpaceOnUse', primitiveUnits: 'userSpaceOnUse',
            'color-interpolation-filters': 'sRGB',
        });
        const fa = stage(id + '-a');
        let f = fa;   // the stage the helpers below append to
        // Every primitive here re-runs on every composited frame in which the
        // backdrop changes (scrolling, anything animating behind the glass), so
        // the graph is kept as short as the look allows: ~15 steps for a
        // (whole-map) capsule, down from ~37.
        // ---- The map: grey planes (see planeTree) repacked into 'map' =
        // grey dy with alpha dx, read by feDisplacementMap as G and A: the only
        // two things the display colour conversion leaves alone (see the
        // colour-proof note above planeTree). The rim plane goes straight
        // to the colour stage.
        // Sliced planes sit on a neutral grey flood (a grey constant survives
        // colour management like the tiles' own neutral texels do); so
        // does the rim plane, where mid-grey means neither light nor dark.
        // planes: every feImage, by the tile set it shows — {k: x|y|s, alt, els}
        // (els: one element for a whole map, {slice: element} for sliced).
        const planes = [];
        const img = (result) => f.appendChild(mk('feImage', { preserveAspectRatio: 'none', result }));
        const merge = (result, base, ins) => {
            const m = mk('feMerge', { result });
            if (base) m.appendChild(mk('feMergeNode', { in: base }));
            for (const i of ins) m.appendChild(mk('feMergeNode', { in: i }));
            f.appendChild(m);
        };
        // x plane's grey → alpha, the y plane made opaque grey, then cut 'in'
        // that alpha: premultiplied (dy·dx, dy·dx, dy·dx, dx), which the
        // displacement reads unpremultiplied as G = dy, A = dx.
        // Both matrices read the planes' *unpremultiplied* grey and write a
        // fixed alpha, so image coverage never reaches the map. It must not:
        // the filter is pixel-snapped at the element's top-left, so its
        // bottom/right edge rows are only partly covered by the feImage
        // (~78% at DPR 1.25), and a y plane at 78% alpha cut 'in' dx gave
        // A = 0.78·dx — a leftward bend of ~7px along the bottom row: the
        // rim light dragged each colour ~10px right of where it belongs.
        const pack = (x, y, result) => {
            f.appendChild(mk('feColorMatrix', { in: x, type: 'matrix', values: '0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  1 0 0 0 0', result: x + 'A' }));
            f.appendChild(mk('feColorMatrix', { in: y, type: 'matrix', values: '1 0 0 0 0  1 0 0 0 0  1 0 0 0 0  0 0 0 0 1', result: y + 'O' }));
            return f.appendChild(mk('feComposite', { in: y + 'O', in2: x + 'A', operator: 'in', result }));
        };
        // Planes are opaque greys, so an arithmetic blend of two is exact (a
        // blend of packed maps would not be: their grey is premultiplied by dx).
        const mixPlanes = (a, b, result) => f.appendChild(mk('feComposite', { in: a, in2: b, operator: 'arithmetic', k1: 0, k2: 1, k3: 0, k4: 0, result }));
        const sliceSet = (p, alt) => {
            const x = {}, y = {};
            for (const s of XS) x[s] = img(p + 'x_' + s);
            for (const s of YS) y[s] = img(p + 'y_' + s);
            planes.push({ k: 'x', alt, els: x }, { k: 'y', alt, els: y });
            merge(p + 'mx', 'zero', XS.map((s) => p + 'x_' + s));
            merge(p + 'my', 'zero', YS.map((s) => p + 'y_' + s));
        };
        const mixNodes = [];
        // The displacement map, built into the current stage (a, and b again
        // when there is dispersion — a stage can't read another stage's results).
        // Member planes for a group: placed, hrefs set now (a group is rebuilt
        // when its members' maps change), rescaled toward neutral when k < 1.
        // Returns the results to merge, one per piece (see cutPlanes).
        const groupPlane = (k, i, m) => {
            const id = 'g' + k + i, cut = m.tiles.cut, names = [];
            const put = (name, url, x, w) => {
                const e = img(name);
                setRect(e, +x.toFixed(3), m.y, +w.toFixed(3), m.h);
                e.setAttribute('href', url);
                names.push(name);
            };
            if (cut) {
                const u = m.w / cut.w, c = cut[k];
                if (c.m) put(id + 'm', c.m, m.x + cut.a * u, (cut.b - cut.a) * u);
                put(id + 'l', c.l, m.x, (cut.a + 2) * u);
                put(id + 'r', c.r, m.x + (cut.b - 2) * u, (cut.w - cut.b + 2) * u);
            } else put(id, m.tiles[k], m.x, m.w);
            return names;
        };
        // One displacement plane of the whole group. Members that need the same rescaling
        // share it: one merge and one transfer for all of them.
        const groupMap = (k) => {
            const byScale = new Map(), ins = [];
            grp.forEach((m, i) => {
                const s = Math.abs(m.k - 1) < 1e-3 ? '1' : m.k.toFixed(5);
                byScale.set(s, (byScale.get(s) || []).concat(groupPlane(k, i, m)));
            });
            for (const [s, names] of byScale) {
                if (s === '1') { ins.push(...names); continue; }
                const id = 'g' + k + '@' + ins.length;
                merge(id, null, names);
                const ct = mk('feComponentTransfer', { in: id, result: id + 'k' });
                for (const ch of ['feFuncR', 'feFuncG', 'feFuncB']) {
                    ct.appendChild(mk(ch, { type: 'linear', slope: s, intercept: (0.5 * (1 - s)).toFixed(5) }));
                }
                f.appendChild(ct);
                ins.push(id + 'k');
            }
            return ins;
        };
        const buildMap = () => {
            if (mode === 'group') {
                f.appendChild(mk('feFlood', { 'flood-color': 'rgb(128,128,128)', result: 'zero' }));
                merge('gmx', 'zero', groupMap('x'));
                merge('gmy', 'zero', groupMap('y'));
                pack('gmx', 'gmy', 'map');
                return;
            }
            if (mode === 'whole') {
                planes.push({ k: 'x', alt: false, els: img('px') }, { k: 'y', alt: false, els: img('py') });
                pack('px', 'py', 'map');
                return;
            }
            f.appendChild(mk('feFlood', { 'flood-color': 'rgb(128,128,128)', result: 'zero' }));
            sliceSet('a', false);
            if (!o.lift) { pack('amx', 'amy', 'map'); return; }
            // Lifted profile (o.lift): a second tile set, mixed with the first by
            // setProfileMix — both encoded on one scale, so the mix is exact.
            sliceSet('b', true);
            mixNodes.push(mixPlanes('amx', 'bmx', 'mx'), mixPlanes('amy', 'bmy', 'my'));
            pack('mx', 'my', 'map');
        };
        buildMap();

        // Two lens paths, as real glass reads: a *crisp* refraction in the curved
        // bezel band (with chromatic fringing) over a *frosted* body. The bezel
        // mask comes from the displacement map itself — |R−½| + |G−½| is the
        // bend magnitude, folded with a V-shaped table and summed into alpha —
        // so it hugs every shape exactly with no extra tiles.
        const disps = [];   // [{node, k}] — scale = base × strength × k
        const dmap = (src, result, k, map) => {
            const n = mk('feDisplacementMap', { in: src, in2: map || 'map', scale: 1, xChannelSelector: 'A', yChannelSelector: 'G', result });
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
                    // x nudges alpha; y nudges R, G and B alike — the map's
                    // grey must stay grey to stay out of colour conversion.
                    const ct = mk('feComponentTransfer', { in: 'map', result: m });
                    const fa = mk('feFuncA', { type: 'linear', slope: 1, intercept: 0 });
                    const fy = ['feFuncR', 'feFuncG', 'feFuncB'].map((ch) => mk(ch, { type: 'linear', slope: 1, intercept: 0 }));
                    for (const fn of [...fy, fa]) ct.appendChild(fn);
                    f.appendChild(ct);
                    nodes.jit.push({ fa, fy, jx, jy });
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
        const stages = [fa];
        if (withCA) {
            // Dispersion as a small *extra* bend of the already-refracted image:
            // the further colours are pushed along the local bend, one as is. Two
            // passes, and no rim mask needed — the extra bend is proportional to
            // the bend itself, so the middle of the pane (no bend) stays clean.
            // Its own stage: the frosted lens arrives as SourceGraphic, so the
            // three channel reads don't each re-run the lens (see STAGES).
            f = stage(id + '-b');
            stages.push(f);
            buildMap();
            // Panes bend inwards: R by 2ca more, G by ca, B stays. Around G (R +ca, B −ca)
            // blue read past the pane's edge, where there is nothing, and every header,
            // menu and sheet had a yellow line round it. The selection drop is a magnifier
            // and keeps the split around G.
            nodes.around = !!o.caLive;
            nodes.caR = [dmap('SourceGraphic', 'lr', nodes.around ? o.ca : 2 * o.ca)];
            nodes.caB = [dmap('SourceGraphic', 'lb', nodes.around ? -o.ca : o.ca)];
            // The frost leaves the pane a little see-through along its edge, and the three
            // colours are read at different distances from it: each at full strength, or
            // blue, read nearest, came out weaker.
            const alpha = nodes.around ? '0 0 0 1 0' : '0 0 0 0 1';
            const [gIn, bIn] = nodes.around ? ['SourceGraphic', 'lb'] : ['lb', 'SourceGraphic'];
            f.appendChild(mk('feColorMatrix', { in: 'lr', type: 'matrix', values: '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  ' + alpha, result: 'cr' }));
            f.appendChild(mk('feColorMatrix', { in: gIn, type: 'matrix', values: '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  ' + alpha, result: 'cg' }));
            f.appendChild(mk('feColorMatrix', { in: bIn, type: 'matrix', values: '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  ' + alpha, result: 'cb' }));
            f.appendChild(mk('feComposite', { in: 'cr', in2: 'cg', operator: 'arithmetic', k1: 0, k2: 1, k3: 1, k4: 0, result: 'crg' }));
            f.appendChild(mk('feComposite', { in: 'crg', in2: 'cb', operator: 'arithmetic', k1: 0, k2: 1, k3: 1, k4: 0, result: 'lens' }));
            // The colour split is point-sampled too, after the frost: without
            // this its fringes are single coloured specks along the rim.
            if (o.ss > 1) f.appendChild(mk('feGaussianBlur', { in: 'lens', stdDeviation: 0.35, edgeMode: 'duplicate', result: 'lensAA' }));
        }
        // ---- Colour stage: the lens (a, or b with dispersion) is SourceGraphic.
        // Without dispersion every result is read once, so nothing is gained by
        // a stage boundary: the colour steps join the lens filter.
        const fc = withCA ? stage(id + '-c') : fa;
        if (withCA) stages.push(fc);
        f = fc;
        if (mode === 'group') {
            f.appendChild(mk('feFlood', { 'flood-color': 'rgb(128,128,128)', result: 'noEdge' }));
            merge('ps', 'noEdge', grp.flatMap((m, i) => groupPlane('s', i, m)));
        } else if (mode === 'whole') {
            planes.push({ k: 's', alt: false, els: img('pr') });
            // Opaque again where the last pixel row is only partly covered.
            f.appendChild(mk('feColorMatrix', { in: 'pr', type: 'matrix', values: '1 0 0 0 0  1 0 0 0 0  1 0 0 0 0  0 0 0 0 1', result: 'ps' }));
        } else {
            const s = {};
            for (const sl of SLICES) s[sl] = img('ps_' + sl);
            planes.push({ k: 's', alt: false, els: s });
            f.appendChild(mk('feFlood', { 'flood-color': 'rgb(128,128,128)', result: 'noEdge' }));
            merge('ps', 'noEdge', SLICES.map((sl) => 'ps_' + sl));
        }
        nodes.sat = mk('feColorMatrix', { in: withCA ? 'SourceGraphic' : 'lensFrost', type: 'saturate', values: o.saturate, result: 'sat' });
        f.appendChild(nodes.sat);
        const ct = mk('feComponentTransfer', { in: 'sat', result: 'tone' });
        nodes.tone = [];
        for (const ch of ['feFuncR', 'feFuncG', 'feFuncB']) {
            const fn = mk(ch, { type: 'table', tableValues: toneTable(o) });
            nodes.tone.push(fn);
            ct.appendChild(fn);
        }
        // The frost leaves a pane a little see-through along its edge, which let the page's
        // black in: a dark band all round. Solid again, in a step that runs anyway. (A group
        // reads past its members' edges, and the held drop needs its soft one.) Nothing at all
        // stays nothing: inside a control that is fading in, the browser gives the glass an empty
        // backdrop, and solid black there made the green pills dark until the fade was over.
        if (!o.caLive && mode !== 'group') ct.appendChild(mk('feFuncA', { type: 'table', tableValues: '0 0 1 1 1 1 1' }));
        f.appendChild(ct);
        // ---- Rim: light and dark edge, coloured by what is behind the glass (a
        // green card gives a green glint, a white screenshot a white one). One step
        // and one read of the signed plane: a second reader re-sends its images
        // every frame (a separate dark layer took Ctrl+K's close from 17.3 to
        // 20.3ms a frame).
        // Panes: how much light their edge gives for how bright the glass is (CATCH), the cards'
        // own curve. In one straight line it was right on a medium page only: too white over
        // black, and over a bright page it burnt out and looked a third thicker. The light is
        // signed, so it travels as ½ + light/2 between the two steps.
        const softRim = !o.caLive;
        if (softRim) {
            const ca = mk('feComponentTransfer', { in: 'tone', result: 'tint' });
            for (const ch of ['feFuncR', 'feFuncG', 'feFuncB']) ca.appendChild(mk(ch, { type: 'table', tableValues: o.even ? CATCH_EVEN : CATCH }));
            f.appendChild(ca);
        }
        nodes.rimSoft = softRim;
        nodes.rim = mk('feComposite', Object.assign({ in: 'ps', in2: softRim ? 'tint' : 'tone', operator: 'arithmetic', result: softRim ? 'light' : 'lit' }, rimK(o, softRim)));
        f.appendChild(nodes.rim);
        if (softRim) f.appendChild(mk('feComposite', { in: 'tone', in2: 'light', operator: 'arithmetic', k1: 0, k2: 1, k3: 2, k4: -1, result: 'lit' }));
        // Wide-gamut screens: the colour chain (frost onward) runs on sRGB
        // numbers as designed, between a P3 → sRGB and an sRGB → P3 step
        // (see gamut.js). Refraction is geometry, so it runs on the raw backdrop.
        // P3 → sRGB sits in the lens stage (before the frost), sRGB → P3 at the
        // end of the colour stage; between stages the image is passed as is
        // (measured: the chain is pixel-identical to the one-graph filter).
        fa._lgGamut = { frost: nodes.frost, fc, toS: null, toW: null };
        setGamut(fa, !!(window.Gamut && Gamut.wide()));
        const root = svgRoot();
        for (const s of stages) root.appendChild(s);
        nodes.mix = mixNodes.length ? mixNodes : null;
        return {
            f: stages, planes, disps, nodes, mode,
            ref: stages.map((s) => 'url(#' + s.id + ')').join(' '),
        };
    }

    // Insert (wide) or take out (sRGB screen) the two conversion steps — out
    // means out of the graph, not identity matrices: two fewer passes per frame.
    // f is a lens stage (the one carrying _lgGamut); the output step goes at the
    // end of its colour stage.
    function setGamut(f, wide) {
        const g = f._lgGamut;
        if (!g) return;
        if (wide) {
            if (!g.toS) {
                g.toS = Gamut.toSrgb({ in: 'bent', result: 'bentS' });
                g.toW = Gamut.toDisplay({ in: 'lit' });
            }
            f.insertBefore(g.toS, g.frost);
            g.frost.setAttribute('in', 'bentS');
            g.fc.appendChild(g.toW);   // the last primitive is the filter's output
        } else {
            g.frost.setAttribute('in', 'bent');
            if (g.toS) { g.toS.remove(); g.toW.remove(); }
        }
    }
    // Window dragged to a screen of the other kind: rewire every filter.
    if (window.Gamut) Gamut.onChange((wide) => { for (const f of svgRoot().querySelectorAll('filter')) setGamut(f, wide); });

    function setRect(e, x, y, w, h) {
        e.setAttribute('x', x);
        e.setAttribute('y', y);
        e.setAttribute('width', Math.max(0, w));
        e.setAttribute('height', Math.max(0, h));
    }

    // ------------------------------------------------------------------ handles
    const _handles = new Map();   // el → handle
    let _ro = null, _io = null;

    function radiusOf(el) {
        const cs = getComputedStyle(el);
        return parseFloat(cs.borderTopLeftRadius) || 0;
    }

    const LIFT_SS = 4;
    const TINT_BLUR = 2.5;
    function attach(el, presetName, full) {
        if (!supported || !el || _handles.has(el)) return _handles.get(el) || null;
        const o = Object.assign({}, presetFor(presetName));
        const id = 'lg-' + (++_seq);
        // Glass that resizes every frame (the segmented lens travelling, morph
        // ghosts) keeps the nine-slice layout — a resize is a few attribute
        // writes. Everything else wears one whole map per size: fewer filter
        // steps, rebuilt off-thread only when the element's size changes.
        const mode = full || o.caLive || o.lift || o.sliced ? 'sliced' : 'whole';
        // A lifted lens is nearly clear, so its frost no longer hides the
        // point-sampled bend: straight lines behind it broke into stair-steps.
        // Only the filter worn while held is supersampled; the rest twin is not.
        const fx = buildFilter(id, o.lift ? Object.assign({}, o, { ss: LIFT_SS }) : o, full, mode);
        // A lens with lifted-only paths (dispersion, the magnifier profile)
        // also gets a light twin without them, worn at rest: an unreferenced
        // filter costs nothing, but a referenced one re-runs every primitive
        // on every frame the backdrop moves — and parked, those paths are
        // exact no-ops (dispersion 0, mix 0) that measured ~17 of the lens's
        // 36 steps. setLifted swaps the reference; at the swap the two render
        // identically, so it never pops.
        // The twin wears the lens's own nine-slice tiles, so at rest it is the
        // full filter minus its no-op paths — pixel for pixel. (It used to wear
        // a whole map downsampled to 1.5 texels/px, which differed by up to ~18
        // levels at the rim: the lens visibly changed 120ms after it settled.)
        const fxRest = !full && (o.caLive || o.lift)
            ? buildFilter(id + '-rest', Object.assign({}, o, { caLive: 0, lift: null }), false, 'sliced') : null;
        const fxs = fxRest ? [fx, fxRest] : [fx];
        const restOn = () => fxRest && !h.lifted && h.restReady;
        // Once parked at a size for a moment, the twin's 20 slices are pasted into three
        // whole planes (16 steps instead of 35). At 2 texels/px they match the slices to
        // within a few levels on a few dozen pixels; at 1.5 the swap showed.
        const fxFlat = fxRest
            ? buildFilter(id + '-flat', Object.assign({}, o, { caLive: 0, lift: null }), false, 'whole') : null;
        const flatOn = () => restOn() && h.flatReady;
        const ref = () => (flatOn() ? fxFlat.ref : restOn() ? fxRest.ref : fx.ref);
        // Per-frame work (spring-driven layout, lens strength) touches only the
        // filter being worn — every SVG filter attribute write rebuilds that
        // filter on the main thread. The other is synced when it is swapped in.
        const worn = () => (!fxRest ? fxs : [flatOn() ? fxFlat : restOn() ? fxRest : fx]);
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
                this.unflatten();
                const p = this.lock || profileFor(o, w, hgt, this.cssRadius);
                // A whole map is per size (in map texels); sliced tiles per profile.
                const [pw, ph] = mode === 'whole' ? this.painted() : [w, hgt];
                const W = mode === 'whole' ? Math.max(1, Math.round(pw * SS)) : 0;
                const H = mode === 'whole' ? Math.max(1, Math.round(ph * SS)) : 0;
                const key = W ? p.key + '|' + W + 'x' + H : p.key;
                if (key !== this.key) {
                    this.key = key;
                    const want = () => {
                        // Still the map this element wants? (It may have
                        // resized again while the worker was busy.)
                        const current = () => this.key === key && _handles.get(el) === this;
                        const land = (t) => { if (current()) this.applyTiles(t, p); };
                        land.rank = () => {
                            if (!current()) return 0;
                            const seen = !el.checkVisibility || el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
                            const b = el.getBoundingClientRect();
                            return seen && b.width > 0 && b.bottom > 0 && b.top < innerHeight ? 2 : 1;
                        };
                        const tiles = tilesFor(p.c, p.r, p.oo, land, this.lock && this.lock.sync, W, H);
                        if (tiles) this.applyTiles(tiles, p);
                        return tiles;
                    };
                    clearTimeout(this._wt);
                    // A live whole map just stretches while its size is still
                    // changing (a window drag) — only the size it settles on is built.
                    if (W && this.live && !_tileCache.has(key)) this._wt = setTimeout(() => { if (this.key === key) want(); }, 120);
                    else if (!want() && !this.c) return;   // nothing to lay out until the first map lands
                }
                this.place();
                // Once more where it came to rest: an entrance may have been under way.
                clearTimeout(this._pt);
                if (!fxRest && !this.lock) this._pt = setTimeout(() => { if (_handles.get(el) === this) this.place(true); }, 1100);
            },
            _wt: 0,
            // The rest twin shares the lens's tiles (applyTiles): ready with them.
            restReady: false,
            // The flat twin: any change of size or a lift drops it, and it is asked for
            // again once the glass has kept still (its map is per size).
            flatReady: false, _ft: 0,
            unflatten() {
                if (!fxFlat) return;
                clearTimeout(this._ft);
                if (this.flatReady) { this.flatReady = false; this.sync(); this.wear(); }
                if (!this.lifted && !this.lock) this._ft = setTimeout(() => this.flatten(), 260);
            },
            flatten() {
                if (this.lifted || this.lock || !this.restReady || _handles.get(el) !== this) return;
                const w = this.w, hgt = this.h, p = profileFor(o, w, hgt, this.cssRadius);
                const land = (tiles) => {
                    if (this.lifted || this.w !== w || this.h !== hgt || _handles.get(el) !== this) return;
                    for (const pl of fxFlat.planes) pl.els.setAttribute('href', tiles[pl.k]);
                    this.flatReady = true;
                    this.sync();
                    this.wear();
                };
                const tiles = tilesFor(p.c, p.r, p.oo, land, false, Math.max(1, Math.round(w * SS)), Math.max(1, Math.round(hgt * SS)), 2);
                if (tiles) land(tiles);
            },
            // Bring the filter being swapped in up to date.
            sync() {
                this.place();
                this._appliedScale = -1;
                this.applyStrength();
            },
            // Point the element at the filter it should wear now.
            // Off-screen glass wears no filter (see _io below).
            onScreen: true,
            // Shown: see data-liquid-show below.
            shown: true, _ht: 0,
            // A member a group currently draws wears none of its own (see group()).
            wear() {
                if (!this.live) return;
                if (this.held) { el.style.backdropFilter = 'none'; return; }
                const g = _groupOf.get(el);
                el.style.backdropFilter = this.onScreen && this.shown && !(g && g.draws(el)) ? ref() : 'none';
            },
            // Held: a morph ghost is standing in for this glass, so it wears none —
            // whatever else calls wear() meanwhile (its tiles landing, the
            // observer seeing it appear). Setting the style from outside was
            // undone by those: the palette flew in under two panes of glass and
            // visibly changed when the ghost left.
            held: false,
            hold(on) {
                this.held = !!on;
                if (on) el.style.backdropFilter = 'none';
                else { this.onScreen = true; this.wear(); }
            },
            // The backdrop-filter value this glass wears now (its chained stages).
            filterRef() { return ref(); },
            // Swap in a profile's tiles. The first set also switches the element
            // from the CSS fallback material to the lens.
            applyTiles(tiles, p) {
                this.tiles = tiles;
                for (const x of fxs) {
                    for (const p of x.planes) {
                        const urls = p.alt ? tiles.alt && tiles.alt[p.k] : tiles[p.k];
                        if (!urls) continue;
                        if (mode === 'whole') p.els.setAttribute('href', urls);
                        else for (const s in p.els) p.els[s].setAttribute('href', urls[s]);
                    }
                }
                this.c = p.c;
                this.restReady = !!fxRest;
                this.unflatten();
                this.baseScale = tiles.scale;
                this._appliedScale = -1;
                this.applyStrength();
                this.place(true);
                if (!this.live) {
                    this.live = true;
                    this.wear();
                    el.setAttribute('data-liquid-on', '');
                }
                const g = _groupOf.get(el);
                if (g) g.refresh();
            },
            // The size Chrome paints the element at: its edges fall on whole screen pixels, and
            // the light has to end where they do. Laid out by the fractional size it missed the
            // bottom edge by up to half a pixel and spread over two rows. (A lens moves every
            // frame, a morph ghost has its own size: they keep theirs.)
            _pt: 0,
            painted() {
                if (fxRest || this.lock || this.lifted) return [this.w, this.h];
                const r = el.getBoundingClientRect(), d = window.devicePixelRatio || 1;
                if (Math.abs(r.width - this.w) > 1 || Math.abs(r.height - this.h) > 1) return [this.w, this.h];   // mid-animation
                return [(Math.round(r.right * d) - Math.round(r.left * d)) / d, (Math.round(r.bottom * d) - Math.round(r.top * d)) / d];
            },
            // Lay the nine slices out for the current size (a handful of attribute
            // writes — cheap enough for every frame of a spring).
            place(all) {
                const c = this.c, [w, hgt] = this.painted();
                if (!c || !w) return;
                const set = all ? fxs : worn();
                for (const x of set) {
                    for (const st of x.f) {
                        st.setAttribute('width', w);
                        st.setAttribute('height', hgt);
                    }
                }
                // Whole maps (static glass, a lens's rest twin) just cover the element.
                for (const x of set) if (x.mode === 'whole') for (const p of x.planes) setRect(p.els, 0, 0, w, hgt);
                if (!set.some((x) => x.mode !== 'whole')) return;
                // Tiles are opaque and every border is covered twice: edges
                // overlap corners by 1px, corners overlap each other by TILE_OV
                // (their tiles are built that much larger) — no anti-aliased tile
                // border ever reads the neutral flood beneath. A zero-length edge
                // (capsule ends) is dropped rather than drawn as a 2px stub.
                const ov = 1, co = c + TILE_OV;
                const ew = w - 2 * c, eh = hgt - 2 * c;
                const ewo = ew > 0.01 ? ew + 2 * ov : 0, eho = eh > 0.01 ? eh + 2 * ov : 0;
                const R = {
                    t: [c - ov, 0, ewo, c], b: [c - ov, hgt - c, ewo, c],
                    l: [0, c - ov, c, eho], r: [w - c, c - ov, c, eho],
                    tl: [0, 0, co, co], tr: [w - co, 0, co, co],
                    bl: [0, hgt - co, co, co], br: [w - co, hgt - co, co, co],
                };
                for (const x of set) {
                    if (x.mode === 'whole') continue;
                    for (const p of x.planes) for (const s in p.els) setRect(p.els[s], ...R[s]);
                }
            },
            // 0 = the preset's own (fold) profile, 1 = its lifted (magnifier) one.
            setProfileMix(t) {
                const mx = fx.nodes.mix;
                if (!mx) return;
                const q = Math.round(clamp(t, 0, 1) * 200) / 200;
                if (q === this._mix) return;
                this._mix = q;
                for (const n of mx) {
                    n.setAttribute('k2', (1 - q).toFixed(3));
                    n.setAttribute('k3', q.toFixed(3));
                }
            },
            _mix: 0,
            // Wear the full filter (lifted) or its light twin (rest).
            setLifted(on) {
                on = !!on;
                if (!fxRest || on === this.lifted) return;
                this.lifted = on;
                this.unflatten();
                this.sync();
                this.wear();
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
                        j.fa.setAttribute('intercept', (j.jx * step).toFixed(5));
                        for (const fn of j.fy) fn.setAttribute('intercept', (j.jy * step).toFixed(5));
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
                    const rk = rimK(look, n.rimSoft);
                    // Grows with the lift, so picking the drop up doesn't jump.
                    n.rim.setAttribute('k2', rk.k2.toFixed(3));
                    n.rim.setAttribute('k4', rk.k4.toFixed(3));
                }
                if (fx.nodes.caR) this.setDispersion(L('ca'));
            },
            // Chromatic dispersion: R bends furthest, then G, then B, ca apart.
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
                // Extra bend on top of the lens (see buildFilter).
                const kr = n.around ? q : 2 * q, kb = n.around ? -q : q;
                for (const e of n.caR) { e.k = kr; e.node.setAttribute('scale', (sc * kr).toFixed(2)); }
                for (const e of n.caB) { e.k = kb; e.node.setAttribute('scale', (sc * kb).toFixed(2)); }
            },
            _ca: -1,
            refreshRadius() { this.cssRadius = radiusOf(el); this.w = 0; },
            destroy() {
                clearTimeout(this._wt);
                clearTimeout(this._ht);
                clearTimeout(this._ft);
                if (_ro) _ro.unobserve(el);
                if (_io) _io.unobserve(el);
                for (const x of fxFlat ? [...fxs, fxFlat] : fxs) for (const st of x.f) st.remove();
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
        // Glass scrolled out of view drops its backdrop filter, and gets it back
        // (64px ahead) before it re-enters. Chromium kept evaluating the filter
        // of a lens that had scrolled away — the profile page's heatmap toggle
        // thumb — and since its backdrop is the WebGPU canvas, every canvas
        // present then stalled ~4-13ms (measured: 0.1ms once the filter was
        // re-applied). Unreferenced, an off-screen filter costs nothing at all.
        if (!_io && 'IntersectionObserver' in window) {
            _io = new IntersectionObserver((entries) => {
                for (const en of entries) {
                    const hd = _handles.get(en.target);
                    if (!hd || hd.onScreen === en.isIntersecting) continue;
                    hd.onScreen = en.isIntersecting;
                    hd.wear();
                }
            }, { rootMargin: '64px' });
        }
        if (_io) _io.observe(el);
        // data-liquid-show="CLASS": glass that sits in the page invisible until a
        // class shows it (the captures selection bar at opacity 0, back-to-top)
        // wears its filter only while shown. Chromium runs a backdrop filter at
        // opacity 0 like any other — the hidden selection bar alone measured
        // ~4.5ms of compositor time per frame on the captures page. On hide the
        // filter stays through the exit fade (≤ 250ms in liquid.css/layout.css).
        const showCls = el.getAttribute('data-liquid-show');
        if (showCls) {
            h.shown = el.classList.contains(showCls);
            if (!_mo) {
                _mo = new MutationObserver((recs) => {
                    for (const r of recs) {
                        const hd = _handles.get(r.target);
                        const cls = hd && r.target.getAttribute('data-liquid-show');
                        if (!cls) continue;
                        const want = r.target.classList.contains(cls);
                        clearTimeout(hd._ht);
                        if (want) { if (!hd.shown) { hd.shown = true; hd.wear(); } }
                        else if (hd.shown) hd._ht = setTimeout(() => { hd.shown = false; hd.wear(); }, SHOW_GRACE_MS);
                    }
                });
            }
            _mo.observe(el, { attributes: true, attributeFilter: ['class'] });
        }
        return h;
    }
    const SHOW_GRACE_MS = 400;
    let _mo = null;

    // ------------------------------------------------------------------ groups
    // Chromium runs every backdrop filter as its own pass — a readback of what
    // is behind the element plus its whole filter chain — on every frame the
    // page draws, and that per-element cost dominates: 8 capsules cost 3.3x one
    // capsule of the same total area (measured). A group draws several static
    // capsules of one preset as ONE pass: an element under them (container's
    // first layer, z-index −1) wearing one filter whose map places each member's
    // planes at its offset, masked to the members' shapes. Members keep their
    // handles, tiles and CSS; they just stop wearing their own filter.
    // A member goes back to its own filter ("solo") whenever the shared layer
    // can't follow it: pressed (scale/translate), transformed, fading
    // (opacity < 1), hidden. It rejoins once it is still again — same planes,
    // same material, so the hand-over doesn't show.
    // opts.hole: { el, sink } — the nav pill's glass is cut away under the
    //   selection drop (nav.js cutHole writes --hole-* onto el and every
    //   el.__lgHoleSinks entry); the group subtracts the same capsule, offset
    //   to where that member sits in the group.
    const _groupOf = new WeakMap();   // member el → group
    let _groupingOn = true;
    const _groups = new Set();
    function group(container, els, presetName, opts) {
        if (!supported || !container || !els.length) return null;
        const o = Object.assign({}, presetFor(presetName));
        const layer = document.createElement('div');
        layer.className = 'lg-group';
        layer.setAttribute('aria-hidden', 'true');
        layer.style.cssText = 'position:absolute;z-index:-1;pointer-events:none;left:0;top:0;width:0;height:0';
        container.insertBefore(layer, container.firstChild);
        const holeEl = opts && opts.hole ? opts.hole : null;
        if (holeEl) {
            (holeEl.__lgHoleSinks || (holeEl.__lgHoleSinks = [])).push(layer);
            for (const v of ['--hole-l', '--hole-r', '--hole-m', '--hole-t', '--hole-d', '--hole-mw']) {
                const val = holeEl.style.getPropertyValue(v);
                if (val) layer.style.setProperty(v, val);
            }
        }
        let fx = null, fxKey = '', maskKey = '', raf = 0, drawn = new Set();
        const solo = (el) => {
            if (!_groupingOn) return true;
            for (let a = el; a && a !== container; a = a.parentElement) {
                const cs = getComputedStyle(a);
                if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 1) return true;
                if (a === el && (cs.transform !== 'none' || (cs.scale && cs.scale !== 'none') || (cs.translate && cs.translate !== 'none'))) return true;
            }
            return false;
        };
        const g = {
            layer, els,
            draws: (el) => drawn.has(el),
            refresh() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; g.build(); }); },
            build() {
                const box = container.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
                const px = (v) => Math.round(v * dpr) / dpr;
                const live = [];
                for (const el of els) {
                    const h = _handles.get(el);
                    if (!h || !h.live || !h.tiles || !el.isConnected || solo(el)) continue;
                    // Where Chrome paints it: on whole screen pixels (transformed members went solo).
                    const r = el.getBoundingClientRect();
                    if (r.width < 1 || r.height < 1) continue;
                    const x = px(r.left) - box.left, y = px(r.top) - box.top;
                    live.push({ el, h, x, y, w: px(r.right) - px(r.left), hh: px(r.bottom) - px(r.top) });
                }
                const before = drawn;
                drawn = new Set(live.map((m) => m.el));
                if (!live.length) {
                    layer.style.backdropFilter = 'none';
                    for (const el of before) { const h = _handles.get(el); if (h) h.wear(); }
                    return;
                }
                // Room round the members: at the layer's own edge the frost thins out, and the glint of
                // a member that ends there lost half its light.
                const pad = Math.ceil(6 * dpr) / dpr;
                const L = Math.min(...live.map((m) => m.x)) - pad, T = Math.min(...live.map((m) => m.y)) - pad;
                const R = Math.max(...live.map((m) => m.x + m.w)) + pad, B = Math.max(...live.map((m) => m.y + m.hh)) + pad;
                const W = +(R - L).toFixed(3), H = +(B - T).toFixed(3);
                const S = Math.max(...live.map((m) => m.h.tiles.scale));
                const grp = live.map((m) => ({ x: +(m.x - L).toFixed(3), y: +(m.y - T).toFixed(3), w: +m.w.toFixed(3), h: +m.hh.toFixed(3), tiles: m.h.tiles, k: m.h.tiles.scale / S, rad: m.h.cssRadius }));
                // The filter only changes with the members' maps and places.
                const key = W + 'x' + H + '|' + grp.map((m) => [m.x, m.y, m.w, m.h, m.tiles.x.length, m.tiles.scale].join(',')).join(';');
                if (key !== fxKey) {
                    fxKey = key;
                    const old = fx;
                    fx = buildFilter('lg-g' + (++_seq), o, false, 'group', grp);
                    for (const st of fx.f) { st.setAttribute('width', W); st.setAttribute('height', H); }
                    for (const d of fx.disps) d.node.setAttribute('scale', (S * d.k).toFixed(2));
                    if (old) for (const st of old.f) st.remove();
                }
                Object.assign(layer.style, { left: L + 'px', top: T + 'px', width: W + 'px', height: H + 'px' });
                // Mask: the members' rounded shapes, minus the pill's drop hole.
                let rects = '', hx = 0, hy = 0;
                for (const m of grp) {
                    const rad = Math.min(m.rad || 0, m.w / 2, m.h / 2);
                    rects += '<rect x="' + m.x + '" y="' + m.y + '" width="' + m.w + '" height="' + m.h + '" rx="' + rad.toFixed(2) + '" fill="white"/>';
                }
                const hole = holeEl && drawn.has(holeEl) ? live.find((m) => m.el === holeEl) : null;
                if (hole) { hx = +(hole.x - L).toFixed(2); hy = +(hole.y - T).toFixed(2); }
                const mk2 = rects + '|' + (hole ? hx + ',' + hy : '');
                if (mk2 !== maskKey) {
                    maskKey = mk2;
                    const svg = 'url("data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '">' + rects + '</svg>') + '")';
                    const st = layer.style;
                    if (hole) {
                        st.setProperty('--lg-hx', hx + 'px');
                        st.setProperty('--lg-hy', hy + 'px');
                        st.maskImage = svg + ', radial-gradient(closest-side, #000 calc(100% - 0.8px), transparent), radial-gradient(closest-side, #000 calc(100% - 0.8px), transparent), linear-gradient(transparent, #000 0.8px, #000 calc(100% - 0.8px), transparent)';
                        st.maskSize = '100% 100%, var(--hole-d, 0px) var(--hole-d, 0px), var(--hole-d, 0px) var(--hole-d, 0px), var(--hole-mw, 0px) var(--hole-d, 0px)';
                        st.maskPosition = '0 0, calc(var(--hole-l, -9999px) + var(--lg-hx)) calc(var(--hole-t, 0px) + var(--lg-hy)), calc(var(--hole-r, -9999px) + var(--lg-hx)) calc(var(--hole-t, 0px) + var(--lg-hy)), calc(var(--hole-m, -9999px) + var(--lg-hx)) calc(var(--hole-t, 0px) + var(--lg-hy))';
                        st.maskRepeat = 'no-repeat';
                        st.maskComposite = 'subtract, add, add';
                    } else {
                        st.maskImage = svg;
                        st.maskSize = '100% 100%'; st.maskPosition = '0 0'; st.maskRepeat = 'no-repeat'; st.maskComposite = '';
                    }
                }
                // Hand over in the same frame: the group starts (or stops) drawing
                // a member exactly when the member stops (or starts).
                layer.style.backdropFilter = fx.ref;
                for (const el of new Set([...before, ...drawn])) {
                    if (before.has(el) !== drawn.has(el)) { const h = _handles.get(el); if (h) h.wear(); }
                }
            },
        };
        for (const el of els) _groupOf.set(el, g);
        // Members move or change: re-measure. Style/class writes cover a press
        // (individual scale/translate), a fade, a morph hiding the search capsule.
        const ro = new ResizeObserver(() => g.refresh());
        ro.observe(container);
        const mo = new MutationObserver(() => g.refresh());
        for (const el of els) { ro.observe(el); mo.observe(el, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] }); }
        for (const el of els) el.addEventListener('transitionend', () => g.refresh());
        window.addEventListener('resize', () => g.refresh(), { passive: true });
        if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => g.refresh());
        _groups.add(g);
        g.refresh();
        return g;
    }
    // A/B switch: off = every member wears its own filter again.
    function grouping(on) {
        _groupingOn = !!on;
        for (const g of _groups) g.build();
        return _groupingOn;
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
        const sP = presetFor((smallIsFrom ? opts.fromPreset : opts.toPreset) || 'panel');
        const bP = presetFor((smallIsFrom ? opts.toPreset : opts.fromPreset) || 'panel');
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

    return { supported, attach, scan, get, morph, group, grouping, PRESETS, _tileCache, _handles, _bendAt: bendAt };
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
// Sticky section headers (data-liquid="header": timeline months, the library
// column header) get holes too, for the part of them inside the strip: they are
// glass like the capsules, and the strip would otherwise fog the header and the
// page it refracts. Unlike the capsules they move with scrolling (sliding up to
// their pin, pushed out by the next month), so the holes are re-measured on
// scroll — a few rect reads; the mask is only rewritten when a hole changes.
function initScrollEdgeHoles() {
    const edge = document.querySelector('.xbox-nav .nav-blur-down');
    const nav = document.querySelector('.xbox-nav');
    if (!edge || !nav) return;
    // Top-level capsules only: the pill's glass layer, not the selection lens
    // that rides inside the pill (it lifts *above* the pill's rim — a hole
    // measured while it was lifted let the raw page show above the bar).
    const caps = () => [...nav.querySelectorAll('[data-liquid]')].filter((el) =>
        el.classList.contains('nav-pill-glass') || !el.closest('.nav-pill, .xbox-nav [data-liquid] [data-liquid]'));
    const main = document.getElementById('main');
    // Kept between swaps, which is when headers come and go: this is asked for on every
    // scroll frame, and searching a long page for them was the scroll's costliest search.
    let _headers = null;
    const headers = () => (_headers || (_headers = main ? main.querySelectorAll('[data-liquid="header"]') : []));
    let raf = 0, last = '', burstUntil = 0;
    let capHoles = null;   // the capsules' holes; null = measure them again
    const build = () => {
        raf = 0;
        if (performance.now() < burstUntil) raf = requestAnimationFrame(build);
        const box = edge.getBoundingClientRect();
        if (box.width < 1 || box.height < 1) return;
        const W = Math.ceil(box.width), H = Math.ceil(box.height);
        let holes = '';
        for (const el of headers()) {
            const r = el.getBoundingClientRect();
            if (r.width < 1 || r.bottom <= box.top || r.top >= box.bottom) continue;
            const rad = Math.min(parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0, r.width / 2, r.height / 2);
            holes += '<rect x="' + (r.left - box.left).toFixed(1) + '" y="' + (r.top - box.top).toFixed(1) +
                '" width="' + r.width.toFixed(1) + '" height="' + r.height.toFixed(1) + '" rx="' + rad.toFixed(1) + '" fill="black"/>';
        }
        // The nav is fixed: its capsules only move when they resize.
        const measured = capHoles === null;
        if (measured) capHoles = '';
        for (const el of measured ? caps() : []) {
            // Layout box, not the transformed one: a capsule caught mid-press
            // (press.js swells it) must not leave a swollen hole behind.
            const r = el.getBoundingClientRect();
            const w = el.offsetWidth, h = el.offsetHeight;
            if (w < 1 || h < 1) continue;
            const x = r.left + r.width / 2 - w / 2 - box.left, y = r.top + r.height / 2 - h / 2 - box.top;
            const rad = Math.min(parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0, w / 2, h / 2);
            capHoles += '<rect x="' + x.toFixed(2) + '" y="' + y.toFixed(2) +
                '" width="' + w + '" height="' + h + '" rx="' + rad.toFixed(2) + '" fill="black"/>';
        }
        holes += capHoles;
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '">' +
            '<defs><mask id="h"><rect width="100%" height="100%" fill="white"/>' + holes + '</mask></defs>' +
            '<rect width="100%" height="100%" fill="black" mask="url(#h)"/></svg>';
        if (svg === last) return;
        last = svg;
        edge.style.setProperty('--edge-holes', 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '")');
    };
    const queue = () => { if (!raf) raf = requestAnimationFrame(build); };
    const remeasure = () => { capHoles = null; queue(); };
    // Re-measure every frame for a while: page entrances / exits move headers
    // without scrolling.
    const burst = (ms) => { burstUntil = Math.max(burstUntil, performance.now() + ms); queue(); };
    window.addEventListener('scroll', () => { if (headers().length) queue(); }, { passive: true });
    onSwapBatch((targets) => { if (main && targets.some((t) => t === main || main.contains(t) || !t.isConnected)) {
        _headers = null;
        // No headers, nothing moves: one pass, not a layout read every frame for
        // 1.2s after each batch the captures grid loads mid-scroll.
        if (headers().length) burst(1200); else queue();
    } });
    // A swap aimed at #main or inside it (tab exit, filter dim) moves headers too.
    document.addEventListener('htmx:beforeRequest', (e) => {
        const t = e.detail && e.detail.target;
        if (main && t && (t === main || main.contains(t)) && headers().length) burst(700);
    });
    const ro = new ResizeObserver(remeasure);
    ro.observe(edge);
    caps().forEach((el) => ro.observe(el));
    const inner = nav.querySelector('.nav-inner');
    if (inner) ro.observe(inner);
    window.addEventListener('resize', remeasure, { passive: true });
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(remeasure);
    queue();
}

function initLiquidGlass() {
    if (!LiquidGlass.supported) return;
    LiquidGlass.scan(document);
    // Content swapped into #main may carry its own [data-liquid] controls.
    // afterSwap too: preload.js's cache-hit and back/forward swaps dispatch
    // only a synthetic afterSwap, never afterSettle. (scan is idempotent.)
    // Swaps inside #main count too: a timeline filter swap or infinite-scroll
    // page brings new month headers. An outerHTML swap's target is already
    // detached, so scan #main itself — a few [data-liquid] nodes, cheap.
    onSwapBatch((targets) => {
        const main = document.getElementById('main');
        if (main && targets.some((t) => t === main || !t.isConnected || main.contains(t))) LiquidGlass.scan(main);
    });
    initScrollEdgeHoles();
    // The nav's static capsules (the pill's bar glass, rate badge, search,
    // profile chip) share one glass pass. The selection lens moves every frame
    // and keeps its own.
    const navInner = document.querySelector('.xbox-nav .nav-inner');
    if (navInner) {
        const caps = [...navInner.querySelectorAll('[data-liquid="capsule"]')]
            .filter((el) => el.classList.contains('nav-pill-glass') || !el.closest('.nav-pill'));
        LiquidGlass.group(navInner, caps, 'capsule', { hole: navInner.querySelector('.nav-pill-glass') });
    }
    // Page overlays (captures lightbox) are injected into #spa-overlay-container
    // by SPA nav outside htmx's swap lifecycle — rescan when its children change.
    const overlays = document.getElementById('spa-overlay-container');
    if (overlays) {
        new MutationObserver(() => LiquidGlass.scan(overlays)).observe(overlays, { childList: true });
    }
}
