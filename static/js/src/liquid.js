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
    const SS = 2;                 // corner-tile supersample (map texels per CSS px)
    const SLOPE_MAX = 12.0;       // ≈ tan(85°) — matches SLOPE_ENCODE_MAX in glass-core
    const LIGHT = (() => {        // fixed key light, upper-left, slightly above
        const x = -0.55, y = -0.83, l = Math.hypot(x, y);
        return [x / l, y / l];
    })();

    // Optical presets. thickness = slab height the refracted ray travels through
    // (px) — the main "how much does it bend" dial. bezel = width of the curved
    // rim band (px). blur = backdrop Gaussian σ before lensing (legibility).
    const PRESETS = {
        // Nav pill / chips / small buttons: crisp lensing, light frost.
        capsule: { bezel: 14, thickness: 16, ior: 1.5, blur: 1.4, saturate: 1.55, tone: 0.86, spec: 1.0 },
        // Sliding selection indicator: near-clear magnifier.
        lens:    { bezel: 12, thickness: 26, ior: 1.5, blur: 0.3, saturate: 1.25, tone: 1.08, spec: 1.15 },
        // Floating bars with body text (toasts, captures selection bar): mid frost.
        bar:     { bezel: 16, thickness: 20, ior: 1.5, blur: 4,   saturate: 1.6,  tone: 0.72, spec: 0.95 },
        // Large floating panels (command palette): heavier frost so text stays legible.
        panel:   { bezel: 22, thickness: 30, ior: 1.5, blur: 9,   saturate: 1.7,  tone: 0.62, spec: 0.85 },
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
        const height = o.thickness + profH * o.bezel * 0.5;
        return (-rOut / Math.max(-rz, 1e-4)) * height;      // positive = inward
    }

    // Specular alpha at distance d with outward normal (nx, ny): a ~1px rim lit
    // by the key light, a dimmer antipodal kick (light passing through the slab
    // and catching the far rim — the signature Liquid Glass double highlight),
    // and a faint bezel sheen that sells thickness.
    function specAt(d, nx, ny, o) {
        if (d < 0) return 0;
        const ndl = nx * LIGHT[0] + ny * LIGHT[1];
        const rim = Math.exp(-(d * d) / (2 * 0.75 * 0.75));
        const key = Math.pow(Math.max(ndl, 0), 2.2);
        const back = Math.pow(Math.max(-ndl, 0), 3.0) * 0.45;
        const sheen = d < o.bezel ? (1 - d / o.bezel) * (1 - d / o.bezel) * 0.07 : 0;
        return Math.min(1, (rim * (0.16 + 0.7 * key + back) + sheen) * o.spec);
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

    const _tileCache = new Map();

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
        const key = [c, r, o.bezel, o.thickness, o.ior, o.spec].map((v) => v.toFixed(2)).join('|');
        const hit = _tileCache.get(key);
        if (hit) return hit;

        // Displacement scale: feDisplacementMap offset = scale * (C - 0.5).
        let maxBend = 0;
        for (let d = 0; d < o.bezel; d += 0.25) maxBend = Math.max(maxBend, bendAt(d, o));
        const scale = Math.max(1, maxBend * 2 * 1.02);

        const n = Math.max(1, Math.round(c * SS));
        // Top-left corner fields, sampled at texel centres.
        const cdx = new Float32Array(n * n), cdy = new Float32Array(n * n), csp = new Float32Array(n * n);
        for (let j = 0; j < n; j++) {
            for (let i = 0; i < n; i++) {
                const [d, nx, ny] = cornerSample((i + 0.5) / SS, (j + 0.5) / SS, r);
                const m = d > 0 ? bendAt(d, o) : 0;
                const k = j * n + i;
                cdx[k] = -nx * m;            // inward = −outward normal
                cdy[k] = -ny * m;
                csp[k] = d > 0 ? specAt(d, nx, ny, o) : 0;
            }
        }
        const enc = (v) => Math.max(0, Math.min(255, Math.round(255 * (0.5 + v / scale))));

        // Mirrored corners: flipping an axis negates that axis's displacement and
        // normal component. Spec is re-evaluated from the mirrored normal because
        // the light direction is not symmetric.
        function corner(flipX, flipY) {
            const disp = canvasURL(n, n, (px) => {
                for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
                    const si = flipX ? n - 1 - i : i, sj = flipY ? n - 1 - j : j;
                    const k = sj * n + si, p = (j * n + i) * 4;
                    px[p] = enc(flipX ? -cdx[k] : cdx[k]);
                    px[p + 1] = enc(flipY ? -cdy[k] : cdy[k]);
                    px[p + 2] = 128; px[p + 3] = 255;
                }
            });
            const spec = canvasURL(n, n, (px) => {
                for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
                    const si = flipX ? n - 1 - i : i, sj = flipY ? n - 1 - j : j;
                    const [d, nx, ny] = cornerSample((si + 0.5) / SS, (sj + 0.5) / SS, r);
                    const a = d > 0 ? specAt(d, flipX ? -nx : nx, flipY ? -ny : ny, o) : 0;
                    const p = (j * n + i) * 4;
                    px[p] = px[p + 1] = px[p + 2] = 255;
                    px[p + 3] = Math.round(a * 255);
                }
            });
            return { disp, spec };
        }

        // Edge strips: 1 texel along the edge, n texels across it.
        // axis 'v' = top/bottom (varies in y), 'h' = left/right (varies in x).
        function edge(axis, far) {
            const w = axis === 'h' ? n : 1, h = axis === 'v' ? n : 1;
            const nx = axis === 'h' ? (far ? 1 : -1) : 0;
            const ny = axis === 'v' ? (far ? 1 : -1) : 0;
            const sample = (t) => {               // t = texel index across the strip
                const d = far ? (n - t - 0.5) / SS : (t + 0.5) / SS;
                return [d, bendAt(d, o), specAt(d, nx, ny, o)];
            };
            const disp = canvasURL(w, h, (px) => {
                for (let t = 0; t < n; t++) {
                    const [, m] = sample(t), p = t * 4;
                    px[p] = enc(-nx * m); px[p + 1] = enc(-ny * m); px[p + 2] = 128; px[p + 3] = 255;
                }
            });
            const spec = canvasURL(w, h, (px) => {
                for (let t = 0; t < n; t++) {
                    const [, , a] = sample(t), p = t * 4;
                    px[p] = px[p + 1] = px[p + 2] = 255; px[p + 3] = Math.round(a * 255);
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

        f.appendChild(mk('feGaussianBlur', { in: 'SourceGraphic', stdDeviation: o.blur, edgeMode: 'duplicate', result: 'frost' }));
        const disp = mk('feDisplacementMap', { in: 'frost', in2: 'map', scale: 1, xChannelSelector: 'R', yChannelSelector: 'G', result: 'lens' });
        f.appendChild(disp);
        f.appendChild(mk('feColorMatrix', { in: 'lens', type: 'saturate', values: o.saturate, result: 'sat' }));
        // Tone: scale toward a dark neutral so light labels stay legible over
        // bright content without the milky white fog of a flat tint.
        const ct = mk('feComponentTransfer', { in: 'sat', result: 'tone' });
        for (const ch of ['feFuncR', 'feFuncG', 'feFuncB']) {
            ct.appendChild(mk(ch, { type: 'linear', slope: o.tone, intercept: o.tone > 1 ? 0 : 0.012 }));
        }
        f.appendChild(ct);
        for (const s of SLICES) {
            imgs.spec[s] = mk('feImage', { preserveAspectRatio: 'none', result: 's_' + s });
            f.appendChild(imgs.spec[s]);
        }
        const out = mk('feMerge', {});
        out.appendChild(mk('feMergeNode', { in: 'tone' }));
        for (const s of SLICES) out.appendChild(mk('feMergeNode', { in: 's_' + s }));
        f.appendChild(out);
        svgRoot().appendChild(f);
        return { f, imgs, disp };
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
            lock: null,
            layout(w, hgt) {
                w = Math.round(w * 2) / 2;
                hgt = Math.round(hgt * 2) / 2;
                if (w <= 0 || hgt <= 0) return;
                if (w === this.w && hgt === this.h) return;
                this.w = w; this.h = hgt;
                // Integer radius/corner sizes keep the tile cache small when an
                // element grows through many sizes (a morph from a 26px capsule).
                let r = Math.floor(Math.min(this.cssRadius, w / 2, hgt / 2));
                let c = Math.floor(Math.min(Math.max(r, o.bezel), w / 2, hgt / 2));
                // A morph pins one tile profile for its whole flight so growing
                // through dozens of sizes never regenerates (≈2ms each) mid-animation.
                if (this.lock) { r = this.lock.r; c = this.lock.c; }
                const oo = c < o.bezel ? Object.assign({}, o, { bezel: c }) : o;
                const tiles = tilesFor(c, r, oo);
                const key = c + '|' + r;
                if (key !== this.key) {
                    this.key = key;
                    for (const s of SLICES) {
                        fx.imgs.disp[s].setAttribute('href', tiles[s].disp);
                        fx.imgs.spec[s].setAttribute('href', tiles[s].spec);
                    }
                    this.baseScale = tiles.scale;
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
            // Lens strength multiplier (0..1+). Animating it is one attribute
            // write per frame — used to "materialize" glass and to intensify the
            // nav selection lens only while it travels.
            strength: 1, baseScale: 1, _appliedScale: -1,
            setStrength(k) { this.strength = k; this.applyStrength(); },
            applyStrength() {
                const sc = Math.round(this.baseScale * this.strength * 100) / 100;
                if (sc === this._appliedScale) return;
                this._appliedScale = sc;
                fx.disp.setAttribute('scale', sc);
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

    // Attach every [data-liquid] under root; drop handles whose element left the DOM.
    function scan(rootEl) {
        if (!supported) return;
        for (const [el, h] of _handles) if (!el.isConnected) h.destroy();
        (rootEl || document).querySelectorAll('[data-liquid]').forEach((el) => {
            attach(el, el.getAttribute('data-liquid') || 'capsule');
        });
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
    // "control becomes a sheet" transition. A ghost element carries its own filter;
    // every frame its box is a spring sample, so the rim, bevel and refraction stay
    // physically shaped the whole way (the nine-slice map just re-lays out).
    // Width leads height (stiffer x/w springs): the glass widens first, then pours
    // downward — reads as liquid rather than a scaled rectangle.
    //   opts: { from, to: DOMRect-like, fromRadius, toRadius, preset, parent,
    //           onProgress(p) — p≈0→1 along the height, may overshoot }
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
        const K = { x: 420, w: 420, y: 260, h: 260, r: 300 };
        const Z = { x: 0.80, w: 0.78, y: 0.86, h: 0.80, r: 0.9 };
        const H = 1 / 250;
        let raf = 0, last = 0, settled = false, handle = null, resolve;
        const done = new Promise((res) => { resolve = res; });

        function apply() {
            ghost.style.left = st.x + 'px';
            ghost.style.top = st.y + 'px';
            ghost.style.width = Math.max(1, st.w) + 'px';
            ghost.style.height = Math.max(1, st.h) + 'px';
            const r = Math.max(0, Math.round(st.r));
            ghost.style.borderRadius = r + 'px';
            if (handle) {
                handle.cssRadius = r;
                handle.layout(Math.max(1, st.w), Math.max(1, st.h));
            }
            if (opts.onProgress) {
                const span = tgt.h - f.height;
                opts.onProgress(Math.abs(span) < 1 ? 1 : (st.h - f.height) / span);
            }
        }
        function tick(now) {
            const dt = Math.min(0.05, last ? (now - last) / 1000 : 1 / 60);
            last = now;
            let moving = false;
            for (const k of ['x', 'y', 'w', 'h', 'r']) {
                const vk = 'v' + k, kk = K[k], c = 2 * Math.sqrt(kk) * Z[k];
                for (let a = 0; a < dt; a += H) {
                    st[vk] += (kk * (tgt[k] - st[k]) - c * st[vk]) * H;
                    st[k] += st[vk] * H;
                }
                if (Math.abs(tgt[k] - st[k]) > 0.3 || Math.abs(st[vk]) > 2) moving = true;
            }
            if (!moving) { for (const k in tgt) st[k] = tgt[k]; settled = true; }
            apply();
            if (settled) { raf = 0; ghost.remove(); if (handle) handle.destroy(); resolve(true); return; }
            raf = requestAnimationFrame(tick);
        }

        (opts.parent || document.body).appendChild(ghost);
        apply();
        if (supported) {
            handle = attach(ghost, opts.preset || 'panel');
            if (handle) {
                // Lock to the profile that fits the *smaller* end of the morph.
                const small = f.width * f.height < t.width * t.height ? f : t;
                const lr = Math.floor(Math.min(opts.fromRadius, opts.toRadius, small.height / 2, small.width / 2));
                const lc = Math.floor(Math.min(Math.max(lr, handle.o.bezel), small.width / 2, small.height / 2));
                handle.lock = { r: lr, c: lc };
                handle.cssRadius = Math.round(st.r);
                handle.w = 0;
                handle.layout(st.w, st.h);
            }
        }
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
// Critically-tuned springs integrated per frame (semi-implicit Euler, fixed
// 4ms substeps so feel is identical at 60/120/144Hz). Interruptible: retarget
// at any time and velocity carries through — the thing CSS transitions can't do.
const LiquidMotion = (() => {
    const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    // Two-edge "jelly" capsule: leading edge on a stiff spring, trailing edge on a
    // soft one, so a moving selection stretches toward its destination and then
    // snaps back to shape — volume-preserving squash/stretch without transforms.
    function edgeSpring(onFrame) {
        const s = { l: 0, r: 0, vl: 0, vr: 0, tl: 0, tr: 0, raf: 0, last: 0, init: false };
        const STIFF_LEAD = 640, STIFF_TRAIL = 230;
        const DAMP_LEAD = 2 * Math.sqrt(STIFF_LEAD) * 0.74;   // ζ≈0.74 — one soft overshoot
        const DAMP_TRAIL = 2 * Math.sqrt(STIFF_TRAIL) * 0.92;
        const H = 1 / 250;

        function tick(t) {
            const dt = Math.min(0.05, s.last ? (t - s.last) / 1000 : 1 / 60);
            s.last = t;
            const movingRight = (s.tl + s.tr) > (s.l + s.r);
            const kL = movingRight ? STIFF_TRAIL : STIFF_LEAD, cL = movingRight ? DAMP_TRAIL : DAMP_LEAD;
            const kR = movingRight ? STIFF_LEAD : STIFF_TRAIL, cR = movingRight ? DAMP_LEAD : DAMP_TRAIL;
            for (let acc = 0; acc < dt; acc += H) {
                s.vl += (kL * (s.tl - s.l) - cL * s.vl) * H; s.l += s.vl * H;
                s.vr += (kR * (s.tr - s.r) - cR * s.vr) * H; s.r += s.vr * H;
            }
            const done = Math.abs(s.tl - s.l) < 0.05 && Math.abs(s.tr - s.r) < 0.05 &&
                Math.abs(s.vl) < 0.5 && Math.abs(s.vr) < 0.5;
            if (done) { s.l = s.tl; s.r = s.tr; s.vl = s.vr = 0; }
            onFrame(s.l, s.r - s.l, Math.abs(s.vl) + Math.abs(s.vr));
            if (done) { s.raf = 0; s.last = 0; return; }
            s.raf = requestAnimationFrame(tick);
        }

        return {
            to(x, w, animate) {
                s.tl = x; s.tr = x + w;
                if (!animate || !s.init || reduced()) {
                    if (s.raf) cancelAnimationFrame(s.raf);
                    s.raf = 0; s.last = 0; s.init = true;
                    s.l = s.tl; s.r = s.tr; s.vl = s.vr = 0;
                    onFrame(s.l, s.r - s.l, 0);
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
