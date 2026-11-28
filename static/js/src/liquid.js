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
//   generated from the same convex-squircle bevel profile + Snell refraction the
//   WebGPU shader uses (see glass-core.js `refraction` stage). Chromium-only;
//   every other engine keeps the existing CSS acrylic (no class, no change).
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
    const SSD = 2;                // displacement tile resolution (texels per CSS px) — smooth field
    const SS = 3;                 // specular mask resolution — the fine gleam needs more
    const AA = 3;                 // specular mask: AA×AA box-filter sub-samples near the rim
    const SLOPE_MAX = 12.0;       // ≈ tan(85°) — matches SLOPE_ENCODE_MAX in glass-core
    // Key light: overhead, a touch to the left — the way Apple lights its glass.
    // The top rim catches it, the bottom rim gets a dimmer bounce, the flanks stay
    // dark. (A uniform ring reads as a drawn stroke, not as an edge catching light.)
    const LIGHT = (() => {
        const x = -0.26, y = -0.97, l = Math.hypot(x, y);
        return [x / l, y / l];
    })();

    // Optical presets.
    //   thickness — slab height the refracted ray travels through (px) at a 40px
    //               reference size; scaled with the element's short side so big
    //               sheets bend more. Measured, not guessed: at 9-13px the bend on
    //               a 38px pill changed the rim by ~1/255 on average — invisible.
    //               ~26px is where content visibly bends and slides at the edge.
    //   bezel     — width of the curved rim band (px).
    //   blur      — frost σ for the body of the glass (legibility).
    //   rimBlur   — σ for the bezel band, kept near-sharp so the refraction at the
    //               edge reads crisply through an otherwise frosted pane.
    //               Only small capsules use a crisper rim than body (it is what
    //               makes their bend visible at all). Bars and sheets use ONE
    //               blur for both: there the edge must bend the *same* frosted
    //               image the body shows, or the rim reads as a sharper border
    //               strip pasted onto frost instead of one material curving.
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
        // Nav pill / chips / small buttons. Apple's "regular" toolbar glass is
        // frostier than it first looks: with less blur, big display type
        // scrolling underneath (the profile hero title) collides with the
        // labels. The bend still reads at the rim through the frost.
        capsule: { bezel: 15, thickness: 26, ior: 1.5, blur: 3.2, rimBlur: 0.35, rimGain: 3.2, saturate: 1.5,  tone: 0.9,  knee: 0.32, spec: 1.0,  specWhite: 0.3,  ca: 0 },
        // Sliding selection indicator: a magnifier, but frosted enough that big
        // type passing behind it never fights the green label on top.
        lens:    { bezel: 12, thickness: 26, ior: 1.5, blur: 2.6, rimBlur: 0.3,  rimGain: 3.2, saturate: 1.3,  tone: 0.98, knee: 0.42, spec: 1.1,  specWhite: 0.3,  ca: 0 },
        // Floating bars with body text (toasts, captures selection bar): mid frost.
        bar:     { bezel: 17, thickness: 24, ior: 1.5, blur: 3.5, rimBlur: 3.5,  rimGain: 2.2, saturate: 1.55, tone: 0.82, knee: 0.4,  spec: 0.95, specWhite: 0.3,  ca: 0.05 },
        // Large floating panels (command palette): heavier frost so text stays legible.
        panel:   { bezel: 24, thickness: 30, ior: 1.5, blur: 8,   rimBlur: 8,    rimGain: 1.3, saturate: 1.65, tone: 0.7,  knee: 0.45, spec: 0.9,  specWhite: 0.25, ca: 0.05 },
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
    function bendAt(d, o) {
        if (d >= o.bezel || d < 0) return 0;
        const u = 1 - d / o.bezel;
        const inside = Math.max(1 - u * u * u * u, 1e-4);
        const slope = Math.min((2 * u * u * u) / Math.sqrt(inside), SLOPE_MAX);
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
    function specAt(d, nx, ny, o) {
        if (d <= 0) return 0;
        const ndl = nx * LIGHT[0] + ny * LIGHT[1];
        const key = Math.pow(Math.max(ndl, 0), 1.6);
        const bounce = Math.pow(Math.max(-ndl, 0), 2.4) * 0.38;
        const g = d - 0.8;
        const gleam = Math.exp(-(g * g) / (2 * 0.55 * 0.55));
        const t = Math.min(d / o.bezel, 1);
        const sheen = (1 - t) * (1 - t) * 0.085 * (0.3 + 0.7 * key);
        return clamp((gleam * (0.035 + 0.8 * key + bounce) + sheen) * o.spec, 0, 1);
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
        const src = bendAt.toString() + specAt.toString() + cornerSample.toString() +
            '|' + SSD + '|' + SS + '|' + AA + '|' + LIGHT.join(',');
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

    // One scratch canvas + context for every tile encode. Creating a fresh 2D
    // context per tile (16 per profile) was a large share of tile-build time;
    // resizing resets the bitmap but keeps the context. CPU-backed: a GPU canvas
    // pays a readback stall per toDataURL — measured ~1.1ms vs ~0.12ms per tile
    // encode on an AMD iGPU.
    let _scratch = null, _scratchCtx = null;
    function canvasURL(w, h, fill) {
        if (!_scratch) {
            _scratch = document.createElement('canvas');
            _scratchCtx = _scratch.getContext('2d', { willReadFrequently: true });
        }
        _scratch.width = w; _scratch.height = h;
        const img = _scratchCtx.createImageData(w, h);
        fill(img.data);
        _scratchCtx.putImageData(img, 0, 0);
        return _scratch.toDataURL('image/png');
    }

    // Build (or fetch) the 8 displacement + 8 specular tiles for a profile.
    function tilesFor(c, r, o) {
        const key = [c, r, o.bezel, o.thickness, o.ior, o.spec, o.maxBend || 0, SSD, SS, AA].map((v) => v.toFixed(2)).join('|');
        const hit = _tileCache.get(key);
        if (hit) return hit;
        const stored = tileStore()[key];
        if (stored) { _tileCache.set(key, stored); return stored; }

        // Displacement scale: feDisplacementMap offset = scale * (C - 0.5).
        let maxBend = 0;
        for (let d = 0; d < o.bezel; d += 0.25) maxBend = Math.max(maxBend, bendAt(d, o));
        const scale = Math.max(1, maxBend * 2 * 1.02);

        const nd = Math.max(1, Math.round(c * SSD));   // displacement tile texels
        const n = Math.max(1, Math.round(c * SS));     // specular tile texels
        // Top-left corner displacement field, sampled at texel centres.
        const cdx = new Float32Array(nd * nd), cdy = new Float32Array(nd * nd);
        for (let j = 0; j < nd; j++) {
            for (let i = 0; i < nd; i++) {
                const [d, nx, ny] = cornerSample((i + 0.5) / SSD, (j + 0.5) / SSD, r);
                const m = d > 0 ? bendAt(d, o) : 0;
                const k = j * nd + i;
                cdx[k] = -nx * m;            // inward = −outward normal
                cdy[k] = -ny * m;
            }
        }
        const enc = (v) => Math.max(0, Math.min(255, Math.round(255 * (0.5 + v / scale))));

        // Mirrored corners: flipping an axis negates that axis's displacement and
        // normal component. Spec is re-evaluated from the mirrored normal because
        // the light direction is not symmetric.
        function corner(flipX, flipY) {
            const disp = canvasURL(nd, nd, (px) => {
                for (let j = 0; j < nd; j++) for (let i = 0; i < nd; i++) {
                    const si = flipX ? nd - 1 - i : i, sj = flipY ? nd - 1 - j : j;
                    const k = sj * nd + si, p = (j * nd + i) * 4;
                    px[p] = enc(flipX ? -cdx[k] : cdx[k]);
                    px[p + 1] = enc(flipY ? -cdy[k] : cdy[k]);
                    px[p + 2] = 128; px[p + 3] = 255;
                }
            });
            const spec = canvasURL(n, n, (px) => {
                const inv = 1 / (AA * AA);
                for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
                    const si = flipX ? n - 1 - i : i, sj = flipY ? n - 1 - j : j;
                    // Area-average the mask over the texel (box filter): curved
                    // rims and the shape boundary resolve without stair-steps.
                    // Only the thin gleam ring near the boundary has detail worth
                    // supersampling; the bezel sheen is smooth, one sample is exact.
                    const [dc, ncx, ncy] = cornerSample((si + 0.5) / SS, (sj + 0.5) / SS, r);
                    let a;
                    if (dc < -0.25) {
                        a = 0;                       // texel wholly outside the shape
                    } else if (dc > 2.6) {
                        a = specAt(dc, flipX ? -ncx : ncx, flipY ? -ncy : ncy, o);
                    } else {
                        let acc = 0;
                        for (let sy = 0; sy < AA; sy++) for (let sx = 0; sx < AA; sx++) {
                            const [d, nx, ny] = cornerSample((si + (sx + 0.5) / AA) / SS, (sj + (sy + 0.5) / AA) / SS, r);
                            acc += specAt(d, flipX ? -nx : nx, flipY ? -ny : ny, o);
                        }
                        a = acc * inv;
                    }
                    const p = (j * n + i) * 4;
                    px[p] = px[p + 1] = px[p + 2] = 255;
                    px[p + 3] = Math.round(clamp(a, 0, 1) * 255);
                }
            });
            return { disp, spec };
        }

        // Edge strips: 1 texel along the edge, n texels across it.
        // axis 'v' = top/bottom (varies in y), 'h' = left/right (varies in x).
        function edge(axis, far) {
            const nx = axis === 'h' ? (far ? 1 : -1) : 0;
            const ny = axis === 'v' ? (far ? 1 : -1) : 0;
            const dw = axis === 'h' ? nd : 1, dh = axis === 'v' ? nd : 1;
            const disp = canvasURL(dw, dh, (px) => {
                for (let t = 0; t < nd; t++) {
                    const d = far ? (nd - t - 0.5) / SSD : (t + 0.5) / SSD;
                    const m = bendAt(d, o), p = t * 4;
                    px[p] = enc(-nx * m); px[p + 1] = enc(-ny * m); px[p + 2] = 128; px[p + 3] = 255;
                }
            });
            const w = axis === 'h' ? n : 1, h = axis === 'v' ? n : 1;
            const spec = canvasURL(w, h, (px) => {
                for (let t = 0; t < n; t++) {
                    let acc = 0;   // area-average across the strip's thickness
                    for (let k = 0; k < AA; k++) {
                        const d = far ? (n - t - (k + 0.5) / AA) / SS : (t + (k + 0.5) / AA) / SS;
                        acc += specAt(d, nx, ny, o);
                    }
                    const p = t * 4;
                    px[p] = px[p + 1] = px[p + 2] = 255; px[p + 3] = Math.round(clamp(acc / AA, 0, 1) * 255);
                }
            });
            return { disp, spec };
        }

        const tiles = {
            scale,
            tl: corner(false, false), tr: corner(true, false),
            bl: corner(false, true),  br: corner(true, true),
            t: edge('v', false), b: edge('v', true),
            l: edge('h', false), r: edge('h', true),
        };
        _tileCache.set(key, tiles);
        persistTiles(key, tiles);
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
    function buildFilter(id, o) {
        const f = mk('filter', {
            id, x: 0, y: 0, width: 1, height: 1,
            filterUnits: 'userSpaceOnUse', primitiveUnits: 'userSpaceOnUse',
            'color-interpolation-filters': 'sRGB',
        });
        const imgs = { disp: {}, spec: {} };
        f.appendChild(mk('feFlood', { 'flood-color': '#808080', result: 'zero' }));
        for (const s of SLICES) {
            imgs.disp[s] = mk('feImage', { preserveAspectRatio: 'none', result: 'd_' + s });
            f.appendChild(imgs.disp[s]);
        }
        const mapMerge = mk('feMerge', { result: 'map' });
        mapMerge.appendChild(mk('feMergeNode', { in: 'zero' }));
        for (const s of SLICES) mapMerge.appendChild(mk('feMergeNode', { in: 'd_' + s }));
        f.appendChild(mapMerge);

        // Two lens paths, as real glass reads: a *crisp* refraction in the curved
        // bezel band (with chromatic fringing) over a *frosted* body. The bezel
        // mask comes from the displacement map itself — |R−½| + |G−½| is the
        // bend magnitude, folded with a V-shaped table and summed into alpha —
        // so it hugs every shape exactly with no extra tiles.
        const disps = [];   // [{node, k}] — scale = base × strength × k
        const dmap = (src, result, k) => {
            const n = mk('feDisplacementMap', { in: src, in2: 'map', scale: 1, xChannelSelector: 'R', yChannelSelector: 'G', result });
            f.appendChild(n);
            disps.push({ node: n, k });
        };
        // Frosted body.
        f.appendChild(mk('feGaussianBlur', { in: 'SourceGraphic', stdDeviation: o.blur, edgeMode: 'duplicate', result: 'frost' }));
        dmap('frost', 'lensFrost', 1);
        // Rim lens (per-channel when ca > 0 — chromatic aberration).
        f.appendChild(mk('feGaussianBlur', { in: 'SourceGraphic', stdDeviation: o.rimBlur, edgeMode: 'duplicate', result: 'crisp' }));
        if (o.ca > 0) {
            dmap('crisp', 'lr', 1 + o.ca);
            dmap('crisp', 'lg', 1);
            dmap('crisp', 'lb', 1 - o.ca);
            f.appendChild(mk('feColorMatrix', { in: 'lr', type: 'matrix', values: '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0', result: 'cr' }));
            f.appendChild(mk('feColorMatrix', { in: 'lg', type: 'matrix', values: '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0', result: 'cg' }));
            f.appendChild(mk('feColorMatrix', { in: 'lb', type: 'matrix', values: '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0', result: 'cb' }));
            f.appendChild(mk('feComposite', { in: 'cr', in2: 'cg', operator: 'arithmetic', k1: 0, k2: 1, k3: 1, k4: 0, result: 'crg' }));
            f.appendChild(mk('feComposite', { in: 'crg', in2: 'cb', operator: 'arithmetic', k1: 0, k2: 1, k3: 1, k4: 0, result: 'lensCrisp' }));
        } else {
            dmap('crisp', 'lensCrisp', 1);
        }
        // Bezel mask from the bend magnitude.
        const fold = mk('feComponentTransfer', { in: 'map', result: 'mabs' });
        fold.appendChild(mk('feFuncR', { type: 'table', tableValues: '1 0 1' }));
        fold.appendChild(mk('feFuncG', { type: 'table', tableValues: '1 0 1' }));
        fold.appendChild(mk('feFuncB', { type: 'discrete', tableValues: '0' }));
        f.appendChild(fold);
        f.appendChild(mk('feColorMatrix', { in: 'mabs', type: 'matrix', values: '0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  ' + o.rimGain + ' ' + o.rimGain + ' 0 0 -0.02', result: 'rimMask' }));
        f.appendChild(mk('feComposite', { in: 'lensCrisp', in2: 'rimMask', operator: 'in', result: 'rimPart' }));
        f.appendChild(mk('feComposite', { in: 'rimPart', in2: 'lensFrost', operator: 'over', result: 'lens' }));
        f.appendChild(mk('feColorMatrix', { in: 'lens', type: 'saturate', values: o.saturate, result: 'sat' }));
        // Tone: linear to 35%, then a soft knee that compresses highlights (see
        // PRESETS.knee) — dark content passes nearly untouched, a white screenshot
        // behind the glass drops to ~60% so light labels on it stay legible. No
        // flat tint, so there's no milky fog over dark content.
        const KNEE_AT = 0.35, N = 12, table = [];
        for (let i = 0; i <= N; i++) {
            const x = i / N;
            const y = x <= KNEE_AT ? x : KNEE_AT + (x - KNEE_AT) * o.knee;
            table.push(clamp(y * o.tone, 0, 1).toFixed(4));
        }
        const ct = mk('feComponentTransfer', { in: 'sat', result: 'tone' });
        for (const ch of ['feFuncR', 'feFuncG', 'feFuncB']) {
            ct.appendChild(mk(ch, { type: 'table', tableValues: table.join(' ') }));
        }
        f.appendChild(ct);
        // ---- Specular: light that takes its colour from what is behind the glass.
        // The tiles are only an alpha mask (where the rim catches light). The light
        // itself is the backdrop, heavily blurred (the rim gathers light from a
        // wide area), saturated and lifted toward bright, then mixed with a touch
        // of white so it still reads as a glint over near-black content. That
        // colour is cut out by the mask and screen-blended onto the glass (the way
        // light adds), so a green card behind the rim gives a green glint and a
        // white screenshot a white one.
        for (const s of SLICES) {
            imgs.spec[s] = mk('feImage', { preserveAspectRatio: 'none', result: 's_' + s });
            f.appendChild(imgs.spec[s]);
        }
        const maskMerge = mk('feMerge', { result: 'specMask' });
        for (const s of SLICES) maskMerge.appendChild(mk('feMergeNode', { in: 's_' + s }));
        f.appendChild(maskMerge);
        f.appendChild(mk('feGaussianBlur', { in: 'SourceGraphic', stdDeviation: o.blur + 6, edgeMode: 'duplicate', result: 'glowSrc' }));
        f.appendChild(mk('feColorMatrix', { in: 'glowSrc', type: 'saturate', values: 2.1, result: 'glowSat' }));
        const lift = mk('feComponentTransfer', { in: 'glowSat', result: 'glowLift' });
        for (const ch of ['feFuncR', 'feFuncG', 'feFuncB']) {
            lift.appendChild(mk(ch, { type: 'gamma', amplitude: 1.25, exponent: 0.55, offset: 0.06 }));
        }
        f.appendChild(lift);
        f.appendChild(mk('feFlood', { 'flood-color': '#ffffff', result: 'white' }));
        f.appendChild(mk('feComposite', { in: 'glowLift', in2: 'white', operator: 'arithmetic', k1: 0, k2: 1 - o.specWhite, k3: o.specWhite, k4: 0, result: 'rimColor' }));
        f.appendChild(mk('feComposite', { in: 'rimColor', in2: 'specMask', operator: 'in', result: 'rimLight' }));
        f.appendChild(mk('feBlend', { in: 'rimLight', in2: 'tone', mode: 'screen' }));
        svgRoot().appendChild(f);
        return { f, imgs, disps };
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

    function attach(el, presetName) {
        if (!supported || !el || _handles.has(el)) return _handles.get(el) || null;
        const o = Object.assign({}, PRESETS[presetName] || PRESETS.capsule);
        const id = 'lg-' + (++_seq);
        const fx = buildFilter(id, o);
        const h = {
            el, o, id, fx,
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
                const c = p.c;
                if (p.key !== this.key) {
                    this.key = p.key;
                    const tiles = tilesFor(p.c, p.r, p.oo);
                    for (const s of SLICES) {
                        fx.imgs.disp[s].setAttribute('href', tiles[s].disp);
                        fx.imgs.spec[s].setAttribute('href', tiles[s].spec);
                    }
                    this.baseScale = tiles.scale;
                    this._appliedScale = -1;
                    this.applyStrength();
                }
                fx.f.setAttribute('width', w);
                fx.f.setAttribute('height', hgt);
                // Displacement tiles are opaque, so edges may overlap corners by
                // 1px (corners merge on top) — that hides the bilinear seam where
                // tiles meet, which would otherwise read the neutral flood. Spec
                // tiles are alpha: overlap would double the rim into bright seams,
                // so they abut exactly. A zero-length edge (capsule ends) is
                // dropped entirely rather than drawn as a 2px stub.
                const ew = w - 2 * c, eh = hgt - 2 * c;
                for (const kind of ['disp', 'spec']) {
                    const im = fx.imgs[kind];
                    const ov = kind === 'disp' ? 1 : 0;
                    const ewo = ew > 0.01 ? ew + 2 * ov : 0, eho = eh > 0.01 ? eh + 2 * ov : 0;
                    setRect(im.t, c - ov, 0, ewo, c);
                    setRect(im.b, c - ov, hgt - c, ewo, c);
                    setRect(im.l, 0, c - ov, c, eho);
                    setRect(im.r, w - c, c - ov, c, eho);
                    setRect(im.tl, 0, 0, c, c);
                    setRect(im.tr, w - c, 0, c, c);
                    setRect(im.bl, 0, hgt - c, c, c);
                    setRect(im.br, w - c, hgt - c, c, c);
                }
            },
            // Lens strength multiplier (0..1+). Animating it is a few attribute
            // writes per frame — used to intensify the nav selection lens only
            // while it travels.
            strength: 1, baseScale: 1, _appliedScale: -1,
            setStrength(k) { this.strength = k; this.applyStrength(); },
            applyStrength() {
                const sc = Math.round(this.baseScale * this.strength * 100) / 100;
                if (sc === this._appliedScale) return;
                this._appliedScale = sc;
                for (const d of fx.disps) d.node.setAttribute('scale', (sc * d.k).toFixed(2));
            },
            refreshRadius() { this.cssRadius = radiusOf(el); this.w = 0; },
            destroy() {
                if (_ro) _ro.unobserve(el);
                fx.f.remove();
                el.style.backdropFilter = '';
                el.removeAttribute('data-liquid-on');
                _handles.delete(el);
            },
        };
        _handles.set(el, h);
        const rect = el.getBoundingClientRect();
        h.layout(el.offsetWidth || rect.width, el.offsetHeight || rect.height);
        el.style.backdropFilter = 'url(#' + id + ')';
        el.setAttribute('data-liquid-on', '');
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
    function morph(opts) {
        const ghost = document.createElement('div');
        ghost.className = 'lg-morph-ghost';
        ghost.setAttribute('aria-hidden', 'true');
        const f = opts.from, t = opts.to;
        const st = {
            x: f.left, y: f.top, w: f.width, h: f.height, r: opts.fromRadius,
            vx: 0, vy: 0, vw: 0, vh: 0, vr: 0,
        };
        const tgt = { x: t.left, y: t.top, w: t.width, h: t.height, r: opts.toRadius };
        const K = { x: 380, w: 380, y: 250, h: 250, r: 300 };
        const Z = { x: 0.86, w: 0.84, y: 0.9, h: 0.86, r: 0.95 };
        let raf = 0, last = 0, settled = false, handle = null, resolve;
        const done = new Promise((res) => { resolve = res; });

        function apply() {
            ghost.style.left = st.x + 'px';
            ghost.style.top = st.y + 'px';
            ghost.style.width = Math.max(1, st.w) + 'px';
            ghost.style.height = Math.max(1, st.h) + 'px';
            ghost.style.borderRadius = Math.max(0, st.r) + 'px';
            if (handle) handle.layout(Math.max(1, st.w), Math.max(1, st.h));
            if (opts.onProgress) {
                const span = tgt.h - f.height;
                opts.onProgress(Math.abs(span) < 1 ? 1 : (st.h - f.height) / span, ghost);
            }
        }
        function tick(now) {
            const dt = Math.min(0.05, last ? (now - last) / 1000 : 1 / 60);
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
            handle = attach(ghost, opts.preset || 'panel');
            if (handle) {
                const big = f.width * f.height >= t.width * t.height ? f : t;
                const bigR = big === f ? opts.fromRadius : opts.toRadius;
                handle.lock = profileFor(handle.o, Math.round(big.width * 2) / 2, Math.round(big.height * 2) / 2, bigR);
                handle.w = 0;
            }
        }
        apply();
        raf = requestAnimationFrame(tick);
        return {
            done,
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
            const dt = Math.min(0.05, s.last ? (t - s.last) / 1000 : 1 / 60);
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
        };
    }

    return { edgeSpring, reduced };
})();
window.LiquidMotion = LiquidMotion;

function initLiquidGlass() {
    if (!LiquidGlass.supported) return;
    LiquidGlass.scan(document);
    // Content swapped into #main may carry its own [data-liquid] controls.
    document.addEventListener('htmx:afterSettle', (e) => {
        if (e.target && e.target.id === 'main') LiquidGlass.scan(e.target);
    });
    // Page overlays (captures lightbox) are injected into #spa-overlay-container
    // by SPA nav outside htmx's swap lifecycle — rescan when its children change.
    const overlays = document.getElementById('spa-overlay-container');
    if (overlays) {
        new MutationObserver(() => LiquidGlass.scan(overlays)).observe(overlays, { childList: true });
    }
}
