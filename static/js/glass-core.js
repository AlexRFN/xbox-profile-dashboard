/**
 * Glass renderer shared core — pipeline-agnostic helpers.
 *
 * Loaded before glass-webgpu.js. Exposes window.__glassCore with constants,
 * selectors, the tier-aware theme system, the WGSL stage library and a few
 * pure helpers. (It once also served a WebGL2 driver — hence the split.)
 *
 * Drivers destructure into local vars at the top of their IIFE so the rest of
 * their code is unchanged — single source of truth, zero rename churn.
 *
 * Refraction model (convex-squircle bezel, adaptive Gaussian blur pyramid,
 * luma-gated edge reflection) adapted from liquid-dom
 * by Andrew Prifer — https://github.com/AndrewPrifer/liquid-dom. Re-derived and
 * re-tuned for this project's quarter-res aurora backdrop; not a verbatim copy.
 */
(function (global) {
    'use strict';

    // ====================================================================
    // Algorithm constants — must match the values baked into shader strings.
    // ====================================================================
    var HALF_RES = 4;            // quarter-res aurora + blur
    var MAX_PANELS = 128;

    // Adaptive blur pyramid (ported from AndrewPrifer/liquid-dom — ADAPTIVE_BLUR_PERF.md).
    // Level 0 is a separable 13-tap σ=3 Gaussian at half-res; each higher level is a
    // box-downsample (one level at a time) followed by the same Gaussian, so effective
    // full-res radius ≈ DENSE_RADIUS_PX * 2^level. Per-tier blur radii select a level via
    // log2(radius / DENSE_RADIUS_PX); panels sample that (fractional) level by LOD.
    // Max pyramid levels (bounded again by the actual half-res dimensions at runtime).
    // Two: the frostiest tier (overlay, 9.4px) reads LOD 0.65, so nothing ever reaches a third.
    var BLUR_MIP_MAX = 2;
    var DENSE_RADIUS_PX = 6;     // radius represented by level 0 (their 13-tap dense radius)
    // Separable Gaussian — liquid-dom's 13-tap σ=3 default. Collapsed to 7 texture
    // fetches via bilinear tap pairing: one centre sample + three symmetric pairs.
    // Weights are normalized to sum to 1; offsets are in texels of the source level.
    var GAUSS = {
        center: 0.137020,
        pairWeight: [0.239336, 0.139439, 0.052710],
        pairOffset: [1.458430, 3.403984, 5.351689]
    };

    var MAX_CACHED = 512;
    var IOR = 1.5;   // liquid-dom Container.ior default (ground truth; was 3.0 stylized)
    var SHADOW_MARGIN = 1.0;     // quad overdraw past the panel; the glass casts no outer shadow

    // Backdrop image cache
    // Art behind text: soft enough that lettering in a cover can't be read as text.
    // At this blur 256px holds all the detail there is, for a quarter of the memory.
    var BACKDROP_TEX_SIZE = 256;
    var BACKDROP_PREBLUR_PX = 5;
    var BACKDROP_BRIGHTNESS = 1.0;
    var BACKDROP_SATURATE = 1.0;
    var BACKDROP_MAX_TEXTURES = 16;     // backdrop draws per frame (uniform pool size)
    // Textures kept resident. Above the draw cap so the images just outside the
    // viewport (prefetched for scrolling) fit beside the visible ones.
    var BACKDROP_CACHE_TEXTURES = 32;
    // A texture drawn or prefetched within this window is never evicted: evicting
    // one that is still wanted only reloads it on the next frame.
    var BACKDROP_KEEP_MS = 1000;

    // ====================================================================
    // Panel selectors
    // ====================================================================
    var GLASS_SEL = [
        'article', '.friend-card', '.stat-card',
        '.timeline-event-card', '.ach-grid-card',
        '.ach-card', '.showcase-card', '.near-completion-row',
        '.grid-rows .game-row', '.grid-rows .recent-row', '.lib-grid-card',
        '.captures-game-header',
        '.sidebar-widget',
        '.cmd-panel', '.shortcuts-panel',
        'button.outline', 'button.secondary',
        '[role="button"].outline', '[role="button"].secondary',
        'input[type="search"]', 'select',
        '.tracking-form select', '.tracking-form textarea', '.tracking-form input[type="date"]',
        '.view-toggle', '.view-toggle-captures',
        '.hm-seg', '.hm-year-btn', '.calendar-toggle-btn',
        '.filters-inline button', '.rarity-strip-item',
        '.cal-nav', '.quick-nav-pills',
        '.calendar-dropdown'
    ].join(',');

    // ====================================================================
    // Theme-aware tier system
    // Hierarchy: surface (recessive) < nested < chrome (persistent)
    //          < overlay (floating) < button (interactive)
    // ====================================================================
    var TIER_NAME_MAP = {
        'article': 'surface', '.friend-card': 'surface', '.stat-card': 'surface',
        '.timeline-event-card': 'surface', '.ach-grid-card': 'surface', '.ach-card': 'surface',
        '.showcase-card': 'surface', '.near-completion-row': 'surface', '.lib-grid-card': 'surface',
        '.grid-rows .game-row': 'nested', '.grid-rows .recent-row': 'nested',
        '.captures-game-header': 'surface',
        '.sidebar-widget': 'chrome',
        '.cmd-panel': 'overlay', '.shortcuts-panel': 'overlay', '.calendar-dropdown': 'overlay',
        'button.outline': 'button', 'button.secondary': 'button',
        '[role="button"].outline': 'button', '[role="button"].secondary': 'button',
        '.tracking-form select': 'control', '.tracking-form textarea': 'control', '.tracking-form input[type="date"]': 'control',
        'input[type="search"]': 'button', 'select': 'button',
        '.view-toggle': 'button', '.view-toggle-captures': 'button',
        '.hm-seg': 'button', '.hm-year-btn': 'button', '.calendar-toggle-btn': 'button',
        '.filters-inline button': 'button', '.rarity-strip-item': 'button',
        '.cal-nav': 'button', '.quick-nav-pills': 'button'
    };

    // `blurRadius` is the desired backdrop blur radius in CSS px, mirroring the
    // per-tier radii declared in tokens.css that the GPU path previously ignored.
    // getTierValues() converts it to a pyramid level via log2(radius/DENSE_RADIUS_PX)
    // (their radius→level selection); panels sample that fractional level by LOD.
    // DENSE_RADIUS_PX (6) is the level-0 radius, so radii <= 6 read the base level.
    var TIER_VALUES = {
        dark: {
            // sat ~1.14 only makes up for the colour the blur takes out: the glass shows
            // the backdrop's own colours. The old 1.8-2.6 pushed them to flat primaries.
            surface: {sat:1.14, bright:0.90, tint:0.04, blurRadius:6.0},
            nested:  {sat:1.16, bright:0.94, tint:0.07, blurRadius:6.0},
            control: {sat:1.14, bright:0.92, tint:0.05, blurRadius:6.0},
            chrome:  {sat:1.16, bright:0.95, tint:0.06, blurRadius:7.6},
            overlay: {sat:1.20, bright:0.97, tint:0.08, blurRadius:9.4},
            button:  {sat:1.24, bright:1.00, tint:0.07, blurRadius:7.4}
        }
    };

    // P3 gamut: cap saturation on sRGB displays to avoid oversaturation
    var SRGB_SAT_CAP = { button: 3.50, overlay: 3.10, chrome: 2.80, control: 2.60, nested: 3.20, surface: 2.40 };

    var _hasP3 = global.matchMedia('(color-gamut: p3)').matches;
    var _reducedTransparency = global.matchMedia('(prefers-reduced-transparency: reduce)').matches;
    var _currentTheme = 'dark';

    function detectTheme() {
        _currentTheme = document.documentElement.getAttribute('data-theme') || 'dark';
    }

    function getTierValues(tierName) {
        var themeVals = TIER_VALUES[_currentTheme] || TIER_VALUES.dark;
        var v = themeVals[tierName] || themeVals.surface;
        var sat = v.sat;
        if (!_hasP3 && SRGB_SAT_CAP[tierName] !== undefined) {
            sat = Math.min(sat, SRGB_SAT_CAP[tierName]);
        }
        var tint = _reducedTransparency ? 0.92 : v.tint;
        // Radius → fractional pyramid level (their selection: log2(radius/denseRadius)).
        var r = v.blurRadius || DENSE_RADIUS_PX;
        var blurLod = Math.max(0, Math.log2(r / DENSE_RADIUS_PX));
        return { sat: sat, bright: v.bright, tint: tint, blur: blurLod };
    }

    function getTierName(el) {
        for (var sel in TIER_NAME_MAP) {
            if (el.matches(sel)) return TIER_NAME_MAP[sel];
        }
        return 'surface';
    }

    detectTheme();

    // ====================================================================
    // Glass FS tuning constants — single source of truth for the shaders.
    //
    // Each entry is { type: 'float'|'vec3', value: number | [r,g,b] }. The
    // emitter synthesizes the WGSL const block; the driver prepends it to its
    // shader source before compile.
    // Keep keys ordered intentionally — emission order matches insertion order
    // (ES2015+ string-key iteration), which preserves the section grouping.
    // ====================================================================
    var GLASS_TUNING = {
        // Geometry + optics (also exported as plain JS — see top of file).
        IOR:                          { type: 'float', value: IOR },
        SHADOW_MARGIN:                { type: 'float', value: SHADOW_MARGIN },

        EDGE_AA_PX:                   { type: 'float', value: 1.5 },

        // Bend: liquid.js bendPhys, sized for cards (see the refraction stage).
        REFRACT_THICKNESS:            { type: 'float', value: 72.0 },
        REFRACT_BEZEL:                { type: 'float', value: 24.0 }, // liquid.js `sheet`
        // Big panels read as thicker glass: the bezel grows with the short side.
        BEZEL_SCALE_SMALL:            { type: 'float', value: 0.8 },
        BEZEL_SCALE_LARGE:            { type: 'float', value: 1.35 },
        SIZE_SMALL_PX:                { type: 'float', value: 30.0 },  // half the short side
        SIZE_LARGE_PX:                { type: 'float', value: 130.0 },
        REFRACT_CAP:                  { type: 'float', value: 0.84 }, // of the half short side = 0.42 of the side
        ART_KNEE:                     { type: 'float', value: 0.18 },
        ART_KNEE_SLOPE:               { type: 'float', value: 0.32 },
        SLOPE_MAX:                    { type: 'float', value: 12.0 }, // rim's steepest slope, ~tan 85°

        // Rim light: the curve of liquid.js specAt, but thin and uneven. A strong, even
        // line reads as a drawn outline and hides the fold that gives the glass its depth.
        RIM_SPEC:                     { type: 'float', value: 1.0 },
        RIM_EDGE:                     { type: 'float', value: 0.24 },
        RIM_WHITE:                    { type: 'float', value: 0.34 },
        RIM_TINT:                     { type: 'float', value: 1.1 },
        RIM_INSET_PX:                 { type: 'float', value: 1.1 },
        RIM_SIGMA_PX:                 { type: 'float', value: 0.72 }, // any thinner and it breaks up on curves
        RIM_LINE:                     { type: 'float', value: 0.16 }, // fine line, only as bright as the light the edge catches
        RIM_LINE_FLOOR:               { type: 'float', value: 0.05 }, // over a black page: just enough to close the edge

        // Inner shade: the panel's own outline slid downwards, so it wraps the corners.
        INNER_REACH:                  { type: 'float', value: 0.15 }, // of the short side
        INNER_REACH_MIN:              { type: 'float', value: 10.0 },
        INNER_REACH_MAX:              { type: 'float', value: 48.0 },
        INNER_SLIDE:                  { type: 'float', value: 0.42 }, // of the reach
        INNER_DENSITY:                { type: 'float', value: 0.39 },
        // Cover light (glass-light.js): covers light the page around them and the glass on it.
        LIGHT_REACH:                  { type: 'float', value: 190.0 }, // px from a cover to where its light ends
        LIGHT_FALL:                   { type: 'float', value: 26.0 },  // px over which most of it fades
        LIGHT_GLOW_MAX:               { type: 'float', value: 0.98 },  // glass-light.js GLOW_MAX
        HIDDEN_INSET:                 { type: 'float', value: 6.0 },   // px in from a cover's edge that nothing is drawn behind it
        WASH:                         { type: 'float', value: 0.80 },  // how much of a card's glass is its own cover's colour
        WASH_LEVEL:                   { type: 'float', value: 0.95 },
        EDGE_OWN:                     { type: 'float', value: 0.55 },  // how much of a lit card's edge is its own colour, not the page's
        LIGHT_FAR:                    { type: 'float', value: 0.30 },  // brightness left where it thins out
        LIGHT_CHROMA:                 { type: 'float', value: 1.60 },  // makes up for neighbours' colours averaging out
        LIGHT_POWER:                  { type: 'float', value: 5.0 },   // how far it takes the page over
        LIGHT_LEVEL:                  { type: 'float', value: 1.00 },  // brightness; makes up for the glass tier's dimming
        // Glass over black stays faintly visible instead of vanishing.
        BLACK_LIFT:                   { type: 'float', value: 0.032 },
        BLACK_LIFT_END:               { type: 'float', value: 0.30 },

        // Fresnel (Schlick) — F0 is dielectric base reflectance; F90 ≈ 1−F0.
        FRESNEL_F0:                   { type: 'float', value: 0.04 },

        // Chromatic aberration strength — R/B sample the backdrop at (1 ± CA_STRENGTH)×
        // the green refraction offset. NOTE: physical per-channel dispersion (refract at
        // IOR ± δ) is invisible here — the backdrop is the heavily-blurred low-frequency
        // aurora (σ ≈ 12px screen), so the sub-σ per-channel offset difference carries no
        // color to split, and IOR−δ caps out near 1.0 (~δ=0.4) before it could overcome
        // the blur. A direct ± multiplier on the offset is what actually reads. It grows
        // towards the corners and is zero along the middle of an edge, where it drew
        // coloured streaks that are not in the backdrop.
        CA_STRENGTH:                  { type: 'float', value: 0.24 },
        CA_EPSILON:                   { type: 'float', value: 0.004 }, // below this one sample serves all three channels
        CA_CORNER_LO:                 { type: 'float', value: 0.35 },
        CA_CORNER_HI:                 { type: 'float', value: 0.95 },

        // Edge mirror: the curved edge shows what is around the panel, from further away
        // the further out on the curve, plus a little light carried across the slab. This
        // is what makes the edge look thick, and it differs on every side by itself.
        EDGE_NEAR_PX:                 { type: 'float', value: 14.0 },
        EDGE_FAR_PX:                  { type: 'float', value: 110.0 },
        EDGE_ACROSS:                  { type: 'float', value: 0.22 },
        EDGE_ACROSS_MAX_PX:           { type: 'float', value: 150.0 },
        EDGE_STRENGTH:                { type: 'float', value: 0.60 },


        // Adaptive tint (liquid-dom ADAPTIVE_TINT.md). The frosted-glass tint target
        // is a NEUTRAL grayscale whose brightness tracks the backdrop luminance instead
        // of a fixed white — so dark backdrops get dark tint (no milky fog) and bright
        // backdrops brighten to match. luminance → smoothstep(LO,HI) → LEVEL_MIN + n*RANGE.
        // We do it per-pixel in-shader (we already have `lum`), so no CPU metrics/debounce.
        TINT_LUM_LO:                  { type: 'float', value: 0.08 },
        TINT_LUM_HI:                  { type: 'float', value: 0.92 },
        TINT_LEVEL_MIN:               { type: 'float', value: 0.10 },
        TINT_LEVEL_RANGE:             { type: 'float', value: 0.75 },
        // Their "optional floor": above this backdrop luminance, don't let the tint be
        // darker than the backdrop itself (tintLevel = max(mapped, lum)). Keeps bright
        // backdrops from being dulled by the tint. Below it, use the mapped value as-is.
        TINT_FLOOR_LUM:               { type: 'float', value: 0.50 },


        // Fraction of bezel width across which the inner shadow fades.

        // Cursor-driven rim highlight band.
        // Backdrop-adaptive highlight intensity smoothstep band.


        // How much of the crest takes its colour from what's behind the glass
        // (same idea as the DOM liquid layer's rim): 0 = flat white, 1 = pure
        // backdrop colour. The backdrop sample is lifted so a dark aurora still
        // yields a visible, faintly tinted glint rather than none.

        // Directional dark falloff (perpendicular to light direction).

        // Inner rim hairline ramp (px from edge).

        ENV_COLOR_LOW:                { type: 'vec3',  value: [0.6, 0.65, 0.75] },
        ENV_COLOR_HIGH:               { type: 'vec3',  value: [0.85, 0.9, 1.0] },
        ENV_INTENSITY:                { type: 'float', value: 0.03 },

        // Surface grain. Kept deliberately faint: Liquid Glass reads as a clean
        // optical material, not frosted plastic. The blur pyramid is rgba16float
        // and the blit dithers, so grain is no longer needed to hide banding —
        // it only adds a touch of tooth. (The old time-driven "breathing" and
        // caustic-interference layers were removed: a lens shouldn't pulse.)
        GRAIN_INTENSITY:              { type: 'float', value: 0.015 },

        // Shared math constants used in the FS body (luminance weights, IGN hash).
        LUMA_WEIGHTS:                 { type: 'vec3',  value: [0.2126, 0.7152, 0.0722] },
        IGN_DOT:                      { type: 'vec2',  value: [0.06711056, 0.00583715] },
        IGN_HASH:                     { type: 'float', value: 52.9829189 }
    };

    // WGSL requires float literals like `1.0`, not `1` — toString drops the
    // decimal point on integer-valued floats.
    function fmtFloat(v) {
        var s = v.toString();
        if (s.indexOf('.') === -1) s += '.0';
        return s;
    }

    function emitGlassConstsWGSL() {
        var out = '';
        for (var name in GLASS_TUNING) {
            var c = GLASS_TUNING[name];
            if (c.type === 'float') {
                out += 'const ' + name + ': f32 = ' + fmtFloat(c.value) + ';\n';
            } else if (c.type === 'vec2') {
                out += 'const ' + name + ': vec2f = vec2f(' +
                    fmtFloat(c.value[0]) + ', ' + fmtFloat(c.value[1]) + ');\n';
            } else if (c.type === 'vec3') {
                out += 'const ' + name + ': vec3f = vec3f(' +
                    fmtFloat(c.value[0]) + ', ' + fmtFloat(c.value[1]) + ', ' + fmtFloat(c.value[2]) + ');\n';
            }
        }
        return out;
    }

    // ====================================================================
    // Glass FS body — WGSL chunks for each pipeline stage.
    //
    // HOW THIS WORKS
    //   Each entry is { name, wgsl }. buildGlassFSBody() concatenates the chunks
    //   in array order; the driver's GLASS_FS template substitutes the result
    //   into a single function body. (Stages used to carry a GLSL twin for the
    //   WebGL2 renderer; that path was retired — WebGPU-only now.)
    //
    // STAGE FLOW
    //   Stages run in one shared function scope. Variables declared in earlier
    //   stages are visible in later ones:
    //     edgeSetup    produces  distFromEdge, alpha, inEdge, invVp, isArt
    //     refraction   produces  grad, bend, split, grazing (all zero in the flat middle)
    //     backdropSample produces blurred
    //     colorGrade   produces  lum, col (then shaded, mirrored and lit)
    //     edgeMirror OPENS an inEdge block that envReflection closes.
    //   Reordering stages will break later ones — assume forward dependencies.
    //
    // IDENTIFIER CONVENTIONS
    //   localPos, panelSize, blurUV, screenPos, radius, saturation,
    //   brightness, tintAlpha, opacity, blurLod,
    //   shortHalf, bezelW, shadeReach (flat, per panel, from the vertex shader),
    //   uniforms.viewport
    //
    // ADDING A NEW STAGE
    //   1. Insert { name, wgsl } in the right position (mind dependencies).
    //   2. 4-space indent.
    //   3. Each chunk starts with '\n' (blank-line separator from prior stage)
    //      except `preamble` which is the very first content in the function.
    //   4. Each chunk ends with '\n' so the next stage begins on a fresh line.
    //   5. If you need a new tunable constant, add it to GLASS_TUNING — do not
    //      inline numeric literals.
    //
    // INSPECTING THE COMPILED BODY
    //   In DevTools: __glassCore.dumpGlassFS()
    //   That returns the exact string the driver pastes into its FS template.
    // ====================================================================
    var GLASS_STAGES = [
        {
            name: 'preamble',
            wgsl: `    let sd = rboxSDF(localPos, panelSize, radius);
`
        },
        {
            name: 'outside',
            wgsl: `
    // No outer shadow: depth comes from the shading inside the panel.
    if (sd > 0.0) { discard; }
`
        },
        {
            // Everything about the edge (bend, colour split, mirror, rim light) lives in the
            // outer `bezelW` px. Most of a panel is its flat middle, where all of it comes
            // out as nothing, so the middle skips it. bezelW, shadeReach and shortHalf are
            // the same for every pixel of a panel and come from the vertex shader.
            name: 'edgeSetup',
            wgsl: `
    let distFromEdge = -sd;
    let alpha = smoothstep(0.0, EDGE_AA_PX, distFromEdge);
    let inEdge = distFromEdge < bezelW;
    let invVp = 1.0 / uniforms.viewport;
    let isArt = blurLod < 0.0;
    var grad = vec2f(0.0);       // outward surface normal, in the plane of the page
    var bend = vec2f(0.0);       // how far this pixel looks, px
    var split = 0.0;             // colour splitting
    var grazing = 0.0;           // Schlick term: 1 where the curve is steepest
`
        },
        {
            // The bend of the DOM liquid layer (liquid.js bendPhys), exact per pixel:
            // a convex squircle bezel over a slab, Snell once on the way in, smoothly
            // capped so the rim never samples past the middle of a thin panel.
            // The normal is a finite difference: the analytical one shows an axis-switch
            // seam near diagonals. Guarded, because on a wide panel's middle line both
            // differences are exactly 0 and normalize(0) is NaN.
            name: 'refraction',
            wgsl: `
    if (inEdge) {
        let gradVec = vec2f(rboxSDF(localPos + vec2f(0.5, 0.0), panelSize, radius) - sd,
                            rboxSDF(localPos + vec2f(0.0, 0.5), panelSize, radius) - sd);
        let gradLen = length(gradVec);
        grad = select(vec2f(0.0, 0.0), gradVec / gradLen, gradLen > 1e-5);
        let csU = 1.0 - distFromEdge / bezelW;
        let csU3 = csU * csU * csU;
        let csInside = sqrt(max(1.0 - csU3 * csU, 0.0001));
        let slope = SLOPE_MAX * tanh(2.0 * csU3 / csInside / SLOPE_MAX);
        let refractNormal = normalize(vec3f(grad * slope, 1.0));
        let ray = refract(vec3f(0.0, 0.0, -1.0), refractNormal, 1.0 / IOR);
        let slab = REFRACT_THICKNESS + csInside * bezelW * 0.35;
        let bendCap = shortHalf * REFRACT_CAP;
        bend = -grad * bendCap * tanh(length(ray.xy) / max(-ray.z, 0.0001) * slab / bendCap);
        split = CA_STRENGTH * smoothstep(CA_CORNER_LO, CA_CORNER_HI, abs(localPos.x * localPos.y) / (panelSize.x * panelSize.y));
        let omc = 1.0 - refractNormal.z;
        grazing = (1.0 - FRESNEL_F0) * omc * omc * omc * omc * omc;
    }
`
        },
        {
            name: 'backdropSample',
            wgsl: `
    // === Backdrop, refracted ===
    // blurTex is the page's blur pyramid, read at the tier's LOD; blurLod < 0 marks an art
    // panel, whose image comes from the full-res backdropTex on top. One fetch serves all
    // three channels, except in the corners where the colours split.
    let at = blurUV + bend * invVp;
    var blurred = textureSampleLevel(blurTex, blurSampler, at, blurLod).rgb;
    var art = vec4f(0.0);
    if (isArt) { art = textureSampleLevel(backdropTex, blurSampler, at, 0.0); }
    if (split > CA_EPSILON) {
        let uvR = blurUV + bend * (1.0 + split) * invVp;
        let uvB = blurUV + bend * (1.0 - split) * invVp;
        blurred.r = textureSampleLevel(blurTex, blurSampler, uvR, blurLod).r;
        blurred.b = textureSampleLevel(blurTex, blurSampler, uvB, blurLod).b;
        if (isArt) {
            art.r = textureSampleLevel(backdropTex, blurSampler, uvR, 0.0).r;
            art.b = textureSampleLevel(backdropTex, blurSampler, uvB, 0.0).b;
        }
    }
    if (isArt) { blurred = blurred * (1.0 - art.a) + art.rgb; }
`
        },
        {
            // Covers light the page (glass-light.js), so the glass shows it lit.
            name: 'coverLight',
            wgsl: `
    if (lit > 0.0) { blurred = lightPage(blurred, textureSampleLevel(lightField, blurSampler, at, 0.0)); }
    if (wash.a > 0.0) { blurred = mix(blurred, wash.rgb * (0.86 + 0.4 * dot(blurred, LUMA_WEIGHTS)), wash.a); }
`
        },
        {
            name: 'colorGrade',
            wgsl: `
    // === Color grading ===
    let lum = dot(blurred, LUMA_WEIGHTS);
    let saturated = mix(vec3f(lum), blurred, saturation);
    let transmitted = saturated * brightness;
    // Adaptive frosted tint (liquid-dom ADAPTIVE_TINT.md): tint toward a NEUTRAL gray
    // whose level follows the backdrop luminance, not fixed white — dark backdrop gets
    // dark tint (no white fog), bright backdrop brightens to match.
    // Squaring is close enough to linear light for a 4-8% tint.
    let tintLum = dot(blurred * blurred, LUMA_WEIGHTS);
    let tintMapped = TINT_LEVEL_MIN + smoothstep(TINT_LUM_LO, TINT_LUM_HI, tintLum) * TINT_LEVEL_RANGE;
    // Their floor: on bright backdrops (lum >= TINT_FLOOR_LUM) don't tint darker than the backdrop.
    let tintLevel = select(tintMapped, max(tintMapped, tintLum), tintLum >= TINT_FLOOR_LUM);
    var col = mix(transmitted, vec3f(tintLevel), tintAlpha);
    col += BLACK_LIFT * (1.0 - smoothstep(0.0, BLACK_LIFT_END, dot(col, LUMA_WEIGHTS)));
    // Art panels carry text: compress only the bright part of the picture, hue kept,
    // so a white logo can't sit at the brightness of a title. Dark art is untouched.
    if (isArt) {
        let artLum = dot(col, LUMA_WEIGHTS);
        let artTone = select(artLum, ART_KNEE + (artLum - ART_KNEE) * ART_KNEE_SLOPE, artLum > ART_KNEE);
        col *= mix(1.0, artTone / max(artLum, 0.001), art.a);
    }
`
        },
        {
            // Light travels further through a thick slab under its top lip: the panel's
            // outline, slid down, darkens what is behind it. Denser in the colours the
            // backdrop lacks, so the shade keeps its hue instead of going grey.
            name: 'innerShade',
            wgsl: `
    if (distFromEdge < shadeReach * (1.0 + INNER_SLIDE)) {
        let sdSlid = rboxSDF(localPos - vec2f(0.0, shadeReach * INNER_SLIDE), panelSize, radius);
        let shade = smoothstep(-shadeReach, shadeReach * INNER_SLIDE, sdSlid);
        let hue = blurred / max(max(blurred.r, max(blurred.g, blurred.b)), 0.04);
        col *= exp(-INNER_DENSITY * shade * (1.35 - 0.75 * hue));
    }
`
        },
        {
            name: 'edgeMirror',
            wgsl: `
    if (inEdge) {
        let curve = 1.0 - distFromEdge / bezelW;
        let pageLod = max(blurLod, 0.0);
        let awayUV = blurUV + grad * (EDGE_NEAR_PX + EDGE_FAR_PX * curve * curve) * invVp;
        let acrossUV = blurUV - grad * min(shortHalf * 1.5, EDGE_ACROSS_MAX_PX) * invVp;
        var away = textureSampleLevel(blurTex, blurSampler, awayUV, pageLod).rgb;
        var across = textureSampleLevel(blurTex, blurSampler, acrossUV, pageLod).rgb;
        // The page it mirrors is lit by the covers, and what comes from across is the inside
        // of this card: without either, a lit card had the bare background's colours round it.
        if (lit > 0.0) {
            away = lightPage(away, textureSampleLevel(lightField, blurSampler, awayUV, 0.0));
            across = mix(lightPage(across, textureSampleLevel(lightField, blurSampler, acrossUV, 0.0)), wash.rgb, wash.a);
            away = mix(away, wash.rgb, wash.a * EDGE_OWN);
        }
        let caught = away * (1.0 - 0.5 * EDGE_ACROSS) + across * EDGE_ACROSS;
        let curve2 = curve * curve;
        col = mix(col, caught * (1.10 + 0.25 * curve), EDGE_STRENGTH * (0.10 * curve + 0.90 * curve2 * curve2));
        let up = max(-grad.y, 0.0);
`
        },
        {
            // Rim light of the DOM liquid layer (liquid.js specAt): one light from
            // straight above — a hairline along the top, a faint bounce at the bottom —
            // over a fine line that follows the light the edge catches.
            // Coloured by what is behind the glass, and held back where that is bright.
            // It never darkens: a dark band here covered the fold.
            name: 'rimLight',
            wgsl: `
        let gd = distFromEdge - RIM_INSET_PX;
        let gleam = exp(-gd * gd / (2.0 * RIM_SIGMA_PX * RIM_SIGMA_PX));
        if (gleam > 0.002) {
            let caughtLum = dot(caught, LUMA_WEIGHTS);
            let key = pow(up, 2.2) * 0.45;
            let down = max(grad.y, 0.0);
            let bounce = down * down * down * 0.13;
            // Eases off over a bright page: feeding it there turned half the edge to pure white.
            let rimFed = 1.05 - 0.35 * smoothstep(0.10, 0.55, lum);
            let rimLit = clamp(gleam * (0.02 + 0.9 * key + bounce) * rimFed * RIM_SPEC, 0.0, 1.0);
            let rimDark = RIM_EDGE * exp(-distFromEdge / (bezelW * 0.3)) * (1.0 - 0.35 * up) * (1.0 - gleam);
            let rimAmt = max(rimLit - rimDark * (1.0 - rimLit), 0.0);
            col += rimAmt * (RIM_TINT * col + vec3f(RIM_WHITE)) + gleam * (RIM_LINE_FLOOR * (1.0 - 0.7 * up)
                + RIM_LINE * smoothstep(0.02, 0.45, caughtLum) * (0.25 * caught / max(caughtLum, 0.06) * min(caughtLum * 4.0, 1.0) + 0.9 * col));
        }
`
        },
        {
            name: 'envReflection',
            wgsl: `
        // Subtle sky gradient at grazing angles.
        col += mix(ENV_COLOR_LOW, ENV_COLOR_HIGH, grad.y * -0.5 + 0.5) * grazing * ENV_INTENSITY;
    }
`
        },
        {
            name: 'ambient',
            wgsl: `
    // === Surface grain (Interleaved Gradient Noise) ===
    // Static and faint — the material must not shimmer or pulse.
    let grain = fract(IGN_HASH * fract(dot(screenPos, IGN_DOT)));
    col += col * (grain - 0.5) * GRAIN_INTENSITY;
`
        },
        {
            name: 'output',
            wgsl: `
    return vec4f(clamp(col, vec3f(0.0), vec3f(1.0)), alpha * opacity);
`
        }
    ];

    function buildGlassFSBody() {
        var out = '';
        for (var i = 0; i < GLASS_STAGES.length; i++) {
            out += GLASS_STAGES[i].wgsl;
        }
        return out;
    }

    // Debug helper — call from DevTools to inspect the exact FS body string
    // the driver pastes into its template. Returns the body (also logs it,
    // so `__glassCore.dumpGlassFS()` is one line in the console).
    // For the full compilable source you also need the driver's bindings +
    // helper fn (rboxSDF); this dumps only the function body.
    function dumpGlassFS() {
        var body = buildGlassFSBody();
        if (typeof console !== 'undefined' && console.log) console.log(body);
        return body;
    }

    // ====================================================================
    // Backdrop image cache (URL-keyed + LRU, loaded on demand).
    //
    // Driver supplies texture create/destroy callbacks; the rest is shared.
    // Returns a per-driver instance — drivers never share GPU texture handles.
    //
    // bindPanel only records a panel's URL. Images load when the driver asks
    // for them with want(url) — for panels on or near the screen — never for
    // every panel in the page: a timeline of 50 completion cards once bound 50
    // URLs against a 16-texture cache, every new texture was evicted on arrival
    // (it was the only unpinned entry), and each arrival rebuilt the layout,
    // which re-requested the evicted images — 200-500 texture builds a second
    // for as long as anything moved.
    //
    // driver.createTexture(canvas, w, h, url) → texHandle
    // driver.destroyTexture(texHandle)
    // driver.onImageLoaded()  // called when an async image finishes; the
    //                            driver only needs to draw a frame (the draw
    //                            list looks textures up by URL every frame).
    // ====================================================================
    function createBackdropManager(driver) {
        var cache = new Map();    // url → { tex, lastUsed, aspect }
        var pending = new Map();  // url → { promise }
        var failed = new Set();   // urls that failed to load (CORS, 404) — never retry
        var cachedUrl = new Array(MAX_CACHED);

        // Drop least-recently-wanted textures down to the cap. Never the one just
        // added, never one wanted within BACKDROP_KEEP_MS; if everything is still
        // wanted the cache runs over the cap until some of it scrolls away.
        function evictLRU(keepUrl) {
            var keepAfter = performance.now() - BACKDROP_KEEP_MS;
            while (cache.size > BACKDROP_CACHE_TEXTURES) {
                var oldestUrl = null, oldestT = keepAfter;
                cache.forEach(function (entry, url) {
                    if (url === keepUrl) return;
                    if (entry.lastUsed < oldestT) { oldestT = entry.lastUsed; oldestUrl = url; }
                });
                if (!oldestUrl) return;
                var victim = cache.get(oldestUrl);
                if (victim.tex) driver.destroyTexture(victim.tex);
                cache.delete(oldestUrl);
            }
        }

        // Softened and dimmed art, as the texture source.
        function drawArt(img, tw, th) {
            var canvas = ('OffscreenCanvas' in global)
                ? new OffscreenCanvas(tw, th)
                : Object.assign(document.createElement('canvas'), { width: tw, height: th });
            var cctx = canvas.getContext('2d');
            cctx.filter = 'blur(' + BACKDROP_PREBLUR_PX + 'px) brightness(' + BACKDROP_BRIGHTNESS + ') saturate(' + BACKDROP_SATURATE + ')';
            // Past the edges by the blur's reach: it would fade them out otherwise.
            var bleed = BACKDROP_PREBLUR_PX * 2;
            cctx.drawImage(img, -bleed, -bleed, tw + bleed * 2, th + bleed * 2);
            return canvas;
        }

        // The first art of a session made the GPU set up the blur and the upload in the
        // middle of the first game page's entrance (~40ms). Once on a blank picture,
        // in a quiet moment (rehearse.js), and that page finds them ready.
        function rehearse() {
            if (cache.size) return;
            var blank = document.createElement('canvas');
            blank.width = blank.height = 64;
            blank.getContext('2d').fillRect(0, 0, 64, 64);
            driver.destroyTexture(driver.createTexture(drawArt(blank, 64, 64), 64, 64, 'rehearsal'));
        }

        function loadImage(url) {
            var existing = cache.get(url);
            if (existing) { existing.lastUsed = performance.now(); return Promise.resolve(existing); }
            if (failed.has(url)) return Promise.resolve(null);
            var p = pending.get(url);
            if (p) return p.promise;

            // <img> path (img-src CSP) instead of fetch (connect-src CSP). Must be
            // CORS-clean for copyExternalImageToTexture / texImage2D. CDN failures
            // land in `failed` and never retry.
            var promise = new Promise(function (resolve, reject) {
                var img = new Image();
                img.crossOrigin = 'anonymous';
                img.decoding = 'async';
                img.referrerPolicy = 'no-referrer';
                img.onload = function () { resolve(img); };
                img.onerror = function () { reject(new Error('image load failed')); };
                img.src = url;
            })
                .then(function (img) { return img.decode ? img.decode().then(function () { return img; }) : img; })
                .then(function (img) {
                    // Idle gate: the finalize below (canvas pre-blur + GPU texture
                    // upload) is main-thread work that otherwise lands mid-entrance-
                    // animation on first page view. The fetch/decode above already
                    // overlapped the animation; only the CPU tail waits for idle.
                    return new Promise(function (resolve) {
                        if (global.requestIdleCallback) {
                            global.requestIdleCallback(function () { resolve(img); }, { timeout: 600 });
                        } else {
                            setTimeout(function () { resolve(img); }, 200);
                        }
                    });
                })
                .then(function (img) {
                    // Preserve native aspect — texture tracks the image's natural ratio
                    // (max side = BACKDROP_TEX_SIZE). Shader uses texAspect for
                    // cover-style UV sampling, matching CSS background-size:cover.
                    var iw = img.naturalWidth || img.width || 1;
                    var ih = img.naturalHeight || img.height || 1;
                    var scale = BACKDROP_TEX_SIZE / Math.max(iw, ih);
                    var tw = Math.max(1, Math.round(iw * scale));
                    var th = Math.max(1, Math.round(ih * scale));
                    var tex = driver.createTexture(drawArt(img, tw, th), tw, th, url);
                    var entry = { tex: tex, lastUsed: performance.now(), aspect: tw / th };
                    cache.set(url, entry);
                    pending.delete(url);
                    evictLRU(url);
                    if (driver.onImageLoaded) driver.onImageLoaded();
                    return entry;
                })
                .catch(function () {
                    pending.delete(url);
                    failed.add(url);   // permanent — silent CSS-overlay fallback
                    return null;
                });
            pending.set(url, { promise: promise });
            return promise;
        }

        function resolveUrl(el) {
            var raw = el.getAttribute('data-glass-backdrop');
            if (!raw) return null;
            return new URL(raw, document.baseURI).href;
        }

        var boundCount = 0;
        function bindPanel(idx, el) {
            var url = resolveUrl(el) || undefined;
            cachedUrl[idx] = url;
            if (url) boundCount++;
        }

        // The panel showing `url` is on or near the screen: return its texture
        // entry (marking it recently wanted), or start loading it and return null.
        function want(url) {
            var entry = cache.get(url);
            if (entry) { entry.lastUsed = performance.now(); return entry; }
            loadImage(url);
            return null;
        }

        function resetBindings() {
            for (var i = 0; i < MAX_CACHED; i++) cachedUrl[i] = undefined;
            boundCount = 0;
            document.documentElement.classList.remove('glass-refract-bd-active');
        }

        return {
            cache: cache,
            pending: pending,
            failed: failed,
            cachedUrl: cachedUrl,
            bindPanel: bindPanel,
            want: want,
            rehearse: rehearse,
            hasBound: function () { return boundCount > 0; },
            resetBindings: resetBindings,
            getUrl: function (idx) { return cachedUrl[idx]; },
            getEntry: function (url) { return cache.get(url); }
        };
    }

    // ====================================================================
    // Cache-window selection — infinite scroll can put thousands of glass
    // candidates in the DOM (library rows, timeline events, achievement
    // cards), far past MAX_CACHED. Registering the first 512 in document
    // order means everything below ~page 9 silently loses glass. Instead,
    // when over budget, keep the MAX_CACHED candidates nearest the viewport
    // center; a per-frame staleness check (cacheWindowStale) re-caches when
    // the user scrolls toward the edge of the kept window.
    //
    // Under budget (every page at normal depth) this is a length check and
    // an early return — zero added cost. Over budget it costs one
    // getBoundingClientRect per candidate at cacheElements time only; the
    // per-frame draw path is untouched. Fixed/sticky chrome reads as
    // viewport-relative, so it always scores near the center and is kept.
    // ====================================================================
    var _winLimited = false;
    var _winCenter = 0;   // doc-space viewport center at selection time
    var _winRadius = 0;   // distance of the farthest kept candidate

    function selectCacheWindow(els, max) {
        if (els.length <= max) { _winLimited = false; return els; }
        var scrollY = global.scrollY || 0;
        var viewCenter = scrollY + (global.innerHeight || 0) / 2;
        var scored = new Array(els.length);
        for (var i = 0; i < els.length; i++) {
            var r = els[i].getBoundingClientRect();
            scored[i] = { i: i, el: els[i], d: Math.abs(scrollY + r.top + r.height / 2 - viewCenter) };
        }
        scored.sort(function (a, b) { return a.d - b.d; });
        var keep = scored.slice(0, max);
        _winLimited = true;
        _winCenter = viewCenter;
        _winRadius = keep[keep.length - 1].d;
        // Restore document order — downstream code assumes DOM-ish ordering
        // for things like first/last-row radius styling heuristics.
        keep.sort(function (a, b) { return a.i - b.i; });
        var out = new Array(keep.length);
        for (var k = 0; k < keep.length; k++) out[k] = keep[k].el;
        return out;
    }

    // True when the viewport center has drifted past half the kept window's
    // radius — time to re-center the registry. Hysteresis of radius/2 keeps
    // re-caches rare (a 512-row window spans ~14k px → one re-cache per ~7k
    // px of scroll, and appends re-cache anyway via the layout-dirty path).
    function cacheWindowStale(scrollY, viewportH) {
        if (!_winLimited) return false;
        return Math.abs(scrollY + viewportH / 2 - _winCenter) > _winRadius * 0.5;
    }

    global.__glassCore = {
        // Algorithm constants
        HALF_RES: HALF_RES,
        BLUR_MIP_MAX: BLUR_MIP_MAX,
        DENSE_RADIUS_PX: DENSE_RADIUS_PX,
        GAUSS: GAUSS,
        MAX_PANELS: MAX_PANELS,
        MAX_CACHED: MAX_CACHED,
        IOR: IOR,
        SHADOW_MARGIN: SHADOW_MARGIN,
        BACKDROP_TEX_SIZE: BACKDROP_TEX_SIZE,
        BACKDROP_PREBLUR_PX: BACKDROP_PREBLUR_PX,
        BACKDROP_BRIGHTNESS: BACKDROP_BRIGHTNESS,
        BACKDROP_SATURATE: BACKDROP_SATURATE,
        BACKDROP_MAX_TEXTURES: BACKDROP_MAX_TEXTURES,
        LIGHT_REACH_PX: GLASS_TUNING.LIGHT_REACH.value,
        // Selectors
        GLASS_SEL: GLASS_SEL,
        // Cache-window selection (infinite scroll)
        selectCacheWindow: selectCacheWindow,
        cacheWindowStale: cacheWindowStale,
        // Theme/tier
        TIER_VALUES: TIER_VALUES,
        SRGB_SAT_CAP: SRGB_SAT_CAP,
        hasP3: _hasP3,
        reducedTransparency: _reducedTransparency,
        detectTheme: detectTheme,
        getTierName: getTierName,
        getTierValues: getTierValues,
        createBackdropManager: createBackdropManager,
        GLASS_TUNING: GLASS_TUNING,
        emitGlassConstsWGSL: emitGlassConstsWGSL,
        GLASS_STAGES: GLASS_STAGES,
        buildGlassFSBody: buildGlassFSBody,
        dumpGlassFS: dumpGlassFS
    };
})(window);
