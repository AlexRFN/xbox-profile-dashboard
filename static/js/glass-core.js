/**
 * Glass renderer shared core — pipeline-agnostic helpers.
 *
 * Loaded before glass-webgpu.js. Exposes window.__glassCore with constants,
 * selectors, the tier values, the WGSL stage library and a few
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
        // 0.35 of the original kernel's reach (1.458430, 3.403984, 5.351689), which frosted
        // the cards by ~8.6 CSS px while the floating glass beside them has 3 (liquid.js
        // `header`) and an iPhone's folders hardly any. Text reads the same either way.
        pairOffset: [0.510450, 1.191394, 1.873091]
    };

    var MAX_CACHED = 512;
    var IOR = 1.5;   // liquid-dom Container.ior default (ground truth; was 3.0 stylized)
    var SHADOW_MARGIN = 1.6;     // quad overdraw past the panel: room for the dark hairline on its sides

    // ====================================================================
    // Panel selectors
    // ====================================================================
    var GLASS_SEL = [
        'article', '.friend-card',
        '.timeline-event-card', '.ach-grid-card',
        '.ach-card', '.showcase-card', '.near-completion-row',
        '.grid-rows .game-row', '.lib-grid-card',
        '.captures-game-header',
        '.sidebar-widget',
        '.cmd-panel', '.shortcuts-panel',
        'button.outline', 'button.secondary', '.lamp',
        '[role="button"].outline', '[role="button"].secondary',
        'input[type="search"]', 'select',
        '.tracking-form select', '.tracking-form textarea', '.tracking-form input[type="date"]',
        '.view-toggle', '.view-toggle-captures',
        '.hm-seg', '.hm-year-btn', '.calendar-toggle-btn',
        '.filters-inline button',
        '.cal-nav', '.quick-nav-pills',
        '.calendar-dropdown'
    ].join(',');

    // ====================================================================
    // Theme-aware tier system
    // Hierarchy: surface (recessive) < nested < chrome (persistent)
    //          < overlay (floating) < button (interactive)
    // ====================================================================
    var TIER_NAME_MAP = {
        'article': 'surface', '.friend-card': 'surface',
        '.timeline-event-card': 'surface', '.ach-grid-card': 'surface', '.ach-card': 'surface',
        '.showcase-card': 'surface', '.near-completion-row': 'surface', '.lib-grid-card': 'surface',
        '.grid-rows .game-row': 'nested',
        '.captures-game-header': 'surface',
        '.sidebar-widget': 'chrome',
        '.cmd-panel': 'overlay', '.shortcuts-panel': 'overlay', '.calendar-dropdown': 'overlay',
        'button.outline': 'button', 'button.secondary': 'button', '.lamp': 'button',
        '[role="button"].outline': 'button', '[role="button"].secondary': 'button',
        '.tracking-form select': 'control', '.tracking-form textarea': 'control', '.tracking-form input[type="date"]': 'control',
        'input[type="search"]': 'button', 'select': 'button',
        '.view-toggle': 'button', '.view-toggle-captures': 'button',
        '.hm-seg': 'button', '.hm-year-btn': 'button', '.calendar-toggle-btn': 'button',
        '.filters-inline button': 'button',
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

    var _reducedTransparency = global.matchMedia('(prefers-reduced-transparency: reduce)').matches;

    function getTierValues(tierName) {
        var v = TIER_VALUES.dark[tierName] || TIER_VALUES.dark.surface;
        var tint = _reducedTransparency ? 0.92 : v.tint;
        // Radius → fractional pyramid level (their selection: log2(radius/denseRadius)).
        var r = v.blurRadius || DENSE_RADIUS_PX;
        var blurLod = Math.max(0, Math.log2(r / DENSE_RADIUS_PX));
        return { sat: v.sat, bright: v.bright, tint: tint, blur: blurLod };
    }

    function getTierName(el) {
        for (var sel in TIER_NAME_MAP) {
            if (el.matches(sel)) return TIER_NAME_MAP[sel];
        }
        return 'surface';
    }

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

        EDGE_AA_PX:                   { type: 'float', value: 1.0 },

        // Bend: liquid.js bendPhys, sized for cards (see the refraction stage).
        REFRACT_THICKNESS:            { type: 'float', value: 72.0 },
        REFRACT_BEZEL:                { type: 'float', value: 24.0 }, // liquid.js `sheet`
        // Big panels read as thicker glass: the bezel grows with the short side.
        BEZEL_SCALE_SMALL:            { type: 'float', value: 0.8 },
        BEZEL_SCALE_LARGE:            { type: 'float', value: 1.35 },
        SIZE_SMALL_PX:                { type: 'float', value: 30.0 },  // half the short side
        SIZE_LARGE_PX:                { type: 'float', value: 130.0 },
        REFRACT_CAP:                  { type: 'float', value: 0.84 }, // of the half short side = 0.42 of the side
        FROST_PX:                     { type: 'float', value: 3.0 },  // the pyramid's level 0 (GAUSS), CSS px
        EDGE_SOFT_PX:                 { type: 'float', value: 1.2 },  // the least of it the bend may leave, CSS px
        SLOPE_MAX:                    { type: 'float', value: 12.0 }, // rim's steepest slope, ~tan 85°

        // Rim light: the curve of liquid.js specAt, but thin and uneven. A strong, even
        // line reads as a drawn outline and hides the fold that gives the glass its depth.
        RIM_SPEC:                     { type: 'float', value: 0.7 },
        RIM_EDGE:                     { type: 'float', value: 0.24 },
        RIM_WHITE:                    { type: 'float', value: 0.34 },
        RIM_TINT:                     { type: 'float', value: 1.1 },
        RIM_INSET_PX:                 { type: 'float', value: 0.8 },
        RIM_SIGMA_PX:                 { type: 'float', value: 0.55 }, // one bright pixel and a fainter one, as wide as an iPhone's line; any thinner and it breaks up on curves
        RIM_LINE:                     { type: 'float', value: 0.16 }, // fine line, only as bright as the light the edge catches
        RIM_BOTTOM:                   { type: 'float', value: 0.75 }, // the bottom's light, as a share of the top's
        RIM_SIDES:                    { type: 'float', value: 0.03 }, // what the sides keep of that line
        RIM_WRAP:                     { type: 'float', value: 2.7 },  // how fast the light fades round a corner...
        RIM_CREST:                    { type: 'float', value: 0.25 }, // ...with this share of it only on the straight part and just past it (both fitted to an iPhone's search bar)
        RIM_LINE_FLOOR:               { type: 'float', value: 0.05 }, // over a black page: just enough to close the edge

        // Dark hairline on the sides, where a lens turns away from you (iOS 27, measured on
        // an iPhone). It takes light off the page behind it instead of painting black over
        // it, so it is a deeper shade of the page. One device pixel wide, with the glass
        // starting right beside it: any wider, or a soft step between them, looks drawn on.
        SIDE_LINE:                    { type: 'float', value: 0.92 },
        SIDE_OUT:                     { type: 'float', value: 0.25 },   // px further out round the corners
        SIDE_TAKE:                    { type: 'float', value: 0.32 },  // light it takes off each colour
        SIDE_KEEP:                    { type: 'float', value: 0.42 },  // but never more than leaves this share: it must not turn black

        // Cover light (glass-light.js): covers light the page around them and the glass on it.
        LIGHT_REACH:                  { type: 'float', value: 190.0 }, // px from a cover to where its light ends
        LIGHT_FALL:                   { type: 'float', value: 26.0 },  // px over which most of it fades
        LIGHT_GLOW_MAX:               { type: 'float', value: 0.98 },  // glass-light.js GLOW_MAX
        HIDDEN_INSET:                 { type: 'float', value: 6.0 },   // px in from a cover's edge that nothing is drawn behind it
        WASH:                         { type: 'float', value: 0.80 },  // how much of a card's glass is its own cover's colour
        WASH_LEVEL:                   { type: 'float', value: 0.95 },
        WIDE_DARK:                    { type: 'float', value: 0.42 },  // wide panels: brightness of a hollow
        WIDE_FOLDS:                   { type: 'float', value: 1.5 },   // how much brighter the ridges are
        WIDE_FAR:                     { type: 'float', value: 0.55 },  // share of the light left at the far end
        EDGE_OWN:                     { type: 'float', value: 0.55 },  // how much of a lit card's edge is its own colour, not the page's
        LIGHT_FAR:                    { type: 'float', value: 0.30 },  // brightness left where it thins out
        LIGHT_CHROMA:                 { type: 'float', value: 1.60 },  // makes up for neighbours' colours averaging out
        LIGHT_POWER:                  { type: 'float', value: 5.0 },   // how far it takes the page over
        LIGHT_LEVEL:                  { type: 'float', value: 1.00 },  // brightness; makes up for the glass tier's dimming
        // The light under the pointer (glass-touch.js): soft and wide, with the edge catching it.
        TOUCH_GLOW:                   { type: 'float', value: 0.30 },  // under the pointer, pressed
        TOUCH_CORE_PX:                { type: 'float', value: 46.0 },  // its bright middle...
        TOUCH_CORE:                   { type: 'float', value: 0.55 },  // ...and the share of the light in it
        TOUCH_COLOUR:                 { type: 'float', value: 0.62 },  // how much it is the glass's own colour, brought out
        TOUCH_LIFT:                   { type: 'float', value: 0.055 }, // all of what is pressed
        TOUCH_BESIDE:                 { type: 'float', value: 0.55 },  // what the glass beside it gets of it
        TOUCH_EDGE:                   { type: 'float', value: 0.55 },
        TOUCH_OWN:                    { type: 'float', value: 0.6 },   // how much a lit card gives it its cover's colour
        // The light you point with, on its own canvas (glass-webgpu.js fsSpot).
        SPOT_CORE:                    { type: 'float', value: 0.10 },  // right under the pointer...
        SPOT_CORE_PX:                 { type: 'float', value: 38.0 },
        SPOT_GLOW:                    { type: 'float', value: 0.085 }, // ...and what spreads through the glass
        SPOT_GLOW_PX:                 { type: 'float', value: 120.0 },
        SPOT_BESIDE:                  { type: 'float', value: 0.45 },  // of the glow, on the glass beside it
        SPOT_RIM:                     { type: 'float', value: 0.62 },  // the fine line along an edge that faces it
        SPOT_FOLD:                    { type: 'float', value: 0.13 },  // and the light in the fold behind that
        SPOT_EDGE_PX:                 { type: 'float', value: 95.0 },  // how far along the edges it runs
        // Glass over black stays faintly visible instead of vanishing.
        BLACK_LIFT:                   { type: 'float', value: 0.032 },
        BLACK_LIFT_END:               { type: 'float', value: 0.30 },
        CALM_FROM:                    { type: 'float', value: 0.18 },
        CALM_HOLD:                    { type: 'float', value: 0.55 },  // share of what is above that it takes away

        // Fresnel (Schlick) — F0 is dielectric base reflectance; F90 ≈ 1−F0.
        FRESNEL_F0:                   { type: 'float', value: 0.04 },

        // Continuous corners, as on Apple's panels: how much further along the edge the curve
        // reaches than a circle's (measured on an iPhone's folders), and its exponent there.
        // Pictures get the same curve from corners.css. CSS outlines and small fills stay circles, a
        // fraction of a pixel away: Chrome draws corner-shape in 3 shades, and it came out stepped.
        CORNER_REACH:                 { type: 'float', value: 1.296 },
        CORNER_N:                     { type: 'float', value: 2.706 },
        DEEP_RADIUS:                  { type: 'float', value: 1.35 },  // of the bezel: how round the inner end of the bend is

        // Edge mirror: the curved edge shows what is around the panel, from further away
        // the further out on the curve, plus a little light carried across the slab. This
        // is what makes the edge look thick, and it differs on every side by itself.
        EDGE_NEAR_PX:                 { type: 'float', value: 14.0 },
        EDGE_FAR_PX:                  { type: 'float', value: 110.0 },
        EDGE_ACROSS:                  { type: 'float', value: 0.22 },
        EDGE_ACROSS_MAX_PX:           { type: 'float', value: 150.0 },
        EDGE_STRENGTH:                { type: 'float', value: 0.60 },
        EDGE_SIDES:                   { type: 'float', value: 0.2 },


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
    //     edgeSetup    produces  distFromEdge, alpha, inEdge, invVp
    //     refraction   produces  grad, bend, squeeze, grazing (all zero in the flat middle)
    //     backdropSample produces blurred
    //     colorGrade   produces  lum, col (then shaded, mirrored and lit)
    //     edgeMirror OPENS an inEdge block that envReflection closes.
    //   Reordering stages will break later ones — assume forward dependencies.
    //
    // IDENTIFIER CONVENTIONS
    //   localPos, panelSize, blurUV, screenPos, radius, saturation,
    //   brightness, tintAlpha, opacity, blurLod,
    //   shortHalf, bezelW (flat, per panel, from the vertex shader),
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
            wgsl: `    let rad = edge.z;            // where the corner's curve starts, and its exponent (2 = circle)
    let shape = edge.w;
    let outline = cornerField(localPos, panelSize, rad, shape);
    let sdTrue = outline.x;
    let px = max(fwidth(localPos.x), 0.001);      // one device pixel
    // How far this part of the edge faces sideways: 1 at the left and right, 0 at the top and bottom.
    let across = abs(outline.y);
    // A straight edge between two pixels smears its hairline and glint over both, so two cards
    // with the same light looked different. The straight parts count from the nearest pixel,
    // easing off into the corners. (0.49: an edge exactly between two must not pick both.)
    let off = (abs(localPos) - panelSize) / px;
    let slip = (off - floor(off + 0.49)) * px;
    let sd = sdTrue - (1.0 - smoothstep(4.0, 8.0, -sdTrue))
        * (slip.x * smoothstep(0.90, 1.0, across) + slip.y * (1.0 - smoothstep(0.0, 0.44, across)));
`
        },
        {
            name: 'outside',
            wgsl: `
    // No shadow, outside or in: only the hairline on the sides, fading all the way round the corners.
    var line = 0.0;
    var lineCol = vec3f(0.0);
    var sideways = 0.0;          // 1 at the left and right edges, 0 along the top and bottom
    var crisp = 0.0;             // how much of this pixel the glass covers there
    if (sd > -2.0) {
        sideways = 1.0 - acos(clamp(across, 0.0, 1.0)) / 1.5708;
        let s = sd / px;             // device pixels from the edge
        crisp = clamp(-s, 0.0, 1.0);
        // On a straight side it fills the pixel beside the glass. Round a corner the glass's own
        // soft edge covered half of it, so there it sits a little further out.
        let further = SIDE_OUT * smoothstep(0.0, 0.2, 1.0 - sideways);
        line = SIDE_LINE * sideways * clamp(1.1 - abs(s - further), 0.0, 1.0);
        if (line > 0.004) {
            var behind = textureSampleLevel(blurTex, blurSampler, blurUV, 0.0).rgb;
            if (lit > 0.0) { behind = lightPage(behind, textureSampleLevel(lightField, blurSampler, blurUV, 0.0)); }
            lineCol = max(behind - vec3f(SIDE_TAKE), behind * SIDE_KEEP);
        }
        if (sd > 0.0) {
            if (line <= 0.004) { discard; }
            return vec4f(lineCol, line * opacity);
        }
    }
`
        },
        {
            // Everything about the edge (bend, mirror, rim light) lives in the
            // outer `bezelW` px. Most of a panel is its flat middle, where all of it comes
            // out as nothing, so the middle skips it. bezelW and shortHalf are
            // the same for every pixel of a panel and come from the vertex shader.
            name: 'edgeSetup',
            wgsl: `
    let distFromEdge = -sd;
    // Soft along the top and bottom, where the glint is; a clean step beside the hairline.
    // Along the top and bottom the edge lies on a pixel, so its first row is all glass: at the
    // soft edge's 60% the glint lost its brightest row and looked two rows wide.
    let soft = mix(clamp(distFromEdge * 2.0, 0.0, 1.0), clamp(distFromEdge / EDGE_AA_PX, 0.0, 1.0), smoothstep(0.0, 0.2, across));
    let alpha = mix(soft, select(crisp, 1.0, sd <= -2.0), smoothstep(0.0, 0.5, sideways));
    // Depth for the bend and the reflection. A bezel wider than the corner's radius reaches
    // past the corner's centre, where the plain distance folds into a crease along the
    // diagonal, so going in it hands over to a corner that is rounder than the bezel is wide.
    var depth = distFromEdge;
    var facing = outline.yz;     // outward surface normal, in the plane of the page
    if (depth < bezelW * DEEP_RADIUS) {
        let deepR = min(max(rad, bezelW * DEEP_RADIUS), shortHalf);
        let deep = cornerField(localPos, panelSize, deepR, max(shape, select(2.0, CORNER_N, deepR > rad + 0.5)));
        let into = smoothstep(0.0, bezelW * 0.45, depth);
        depth = mix(depth, -deep.x, into);
        facing = normalize(mix(facing, deep.yz, into) + vec2f(0.00001, 0.0));
    }
    let inEdge = depth < bezelW;
    let invVp = 1.0 / uniforms.viewport;
    var grad = vec2f(0.0);       // facing, inside the edge band only
    var bend = vec2f(0.0);       // how far this pixel looks, px
    var squeeze = 1.0;           // page px per screen px, along the bend
    var grazing = 0.0;           // Schlick term: 1 where the curve is steepest
`
        },
        {
            // The bend of the DOM liquid layer (liquid.js bendPhys), exact per pixel:
            // a convex squircle bezel over a slab, Snell once on the way in, smoothly
            // capped so the rim never samples past the middle of a thin panel.
            name: 'refraction',
            wgsl: `
    if (inEdge) {
        grad = facing;
        let here = edgeBend(depth, bezelW, shortHalf);
        bend = -grad * here.x;
        // Page px one screen px covers here: the bend squeezes up to ~6 into one.
        squeeze = abs(1.0 + (edgeBend(depth + 0.5, bezelW, shortHalf).x - here.x) * 2.0);
        let omc = 1.0 - here.y;
        grazing = (1.0 - FRESNEL_F0) * omc * omc * omc * omc * omc;
    }
`
        },
        {
            name: 'backdropSample',
            wgsl: `
    // === Backdrop, refracted ===
    // blurTex is the page's blur pyramid, read at the tier's LOD. One fetch: the colours are
    // not split, which drew coloured fringes in the corners (an iPhone shows none).
    let at = blurUV + bend * invVp;
    var blurred = textureSampleLevel(blurTex, blurSampler, at, blurLod).rgb;
    // The bend squeezes the frost along with the page: beside a soft middle the edge looked
    // hard and pixelated. What is missing to EDGE_SOFT_PX is averaged along the bend, from
    // nothing where it starts to be missing, so there is no line where this sets in.
    let left = FROST_PX / max(squeeze, 0.001);
    let missing = EDGE_SOFT_PX * EDGE_SOFT_PX - left * left;
    if (missing > 0.0) {
        let strip = grad * sqrt(missing) * squeeze * 1.07 * invVp;
        let lod = blurLod + clamp(log2(squeeze / 3.0), 0.0, 1.0);    // the samples lie further apart
        blurred = textureSampleLevel(blurTex, blurSampler, at, lod).rgb * 0.30
            + (textureSampleLevel(blurTex, blurSampler, at + strip * 0.75, lod).rgb + textureSampleLevel(blurTex, blurSampler, at - strip * 0.75, lod).rgb) * 0.23
            + (textureSampleLevel(blurTex, blurSampler, at + strip * 1.6, lod).rgb + textureSampleLevel(blurTex, blurSampler, at - strip * 1.6, lod).rgb) * 0.12;
    }
`
        },
        {
            // Covers light the page (glass-light.js), so the glass shows it lit.
            name: 'coverLight',
            wgsl: `
    if (lit > 0.0) { blurred = lightPage(blurred, textureSampleLevel(lightField, blurSampler, at, 0.0)); }
    if (wash.a > 0.0) {
        let page = dot(blurred, LUMA_WEIGHTS);
        let plain = mix(blurred, wash.rgb * (0.86 + 0.4 * page), wash.a);
        if (washB.a <= 0.0) {
            blurred = plain;
        } else {
            // A wide panel would be a slab in one even colour. The light thins out across it,
            // and the page's own folds stay, recoloured: hollows in one of the cover's
            // colours, ridges in the other. By how wide it is: a card growing into a game's
            // page (dive.js) went from one to the other in a single frame.
            let across = clamp((abs(localPos.x - lampX.x) - lampX.y) / max(panelSize.x * 2.0 - lampX.y * 2.0, 1.0), 0.0, 1.0);
            let folds = min(WIDE_DARK + WIDE_FOLDS * page, 1.12);
            let own = mix(wash.rgb, washB.rgb, smoothstep(0.12, 0.5, page) * 0.55 + across * 0.45);
            blurred = mix(plain, mix(blurred, own * folds, wash.a * mix(1.0, WIDE_FAR, across * (2.0 - across))), washB.a);
        }
    }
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
    // Calmer glass (a setting, off by default): a bright patch behind small text gives way,
    // the more the brighter it is. It works from the glass itself, whatever the game's
    // colours, and leaves everything darker than CALM_FROM exactly as it is.
    if (uniforms.calm > 0.0) {
        let shine = dot(col, LUMA_WEIGHTS);
        let over = max(shine - CALM_FROM, 0.0);
        col *= 1.0 - uniforms.calm * CALM_HOLD * over * over / (over + 0.06) / max(shine, 0.001);
    }
`
        },
        {
            // It lights the glass from inside: the text and the pictures lie above the canvas.
            name: 'touchLight',
            wgsl: `
    // Nearly always nothing is touched, and all of this came to nought for every pixel of glass.
    var touched = 0.0;
    var touchHue = vec3f(0.0);
    if (uniforms.touch.z > 0.0 || uniforms.touchLift > 0.0) {
        let touchAway = screenPos - uniforms.touch.xy;
        let touchReach = max(uniforms.touch.w, 1.0);
        let touchShare = mix(TOUCH_BESIDE, 1.0, touchOwn);
        let touchD2 = dot(touchAway, touchAway);
        touched = uniforms.touch.z * touchShare * mix(exp(-touchD2 / (2.0 * touchReach * touchReach)),
            exp(-touchD2 / (2.0 * TOUCH_CORE_PX * TOUCH_CORE_PX)), TOUCH_CORE);
        // White laid over it was a grey highlight. Light brings out the colour that is in the glass.
        let touchOf = max(max(col.r, col.g), max(col.b, 0.05));
        let touchGlass = mix(vec3f(0.94, 1.0, 0.97), pow(col / touchOf, vec3f(1.3)), TOUCH_COLOUR * smoothstep(0.04, 0.16, touchOf));
        touchHue = mix(touchGlass, min(wash.rgb * 1.9, vec3f(1.0)), wash.a * TOUCH_OWN);
        // Where the glass is bright already there is less to add, or it turns to milk.
        col += touchHue * (TOUCH_GLOW * touched + TOUCH_LIFT * uniforms.touchLift * touchOwn) * (1.0 - 0.8 * smoothstep(0.15, 0.6, lum));
    }
`
        },
        {
            name: 'edgeMirror',
            wgsl: `
    if (inEdge) {
        let curve = clamp(1.0 - depth / bezelW, 0.0, 1.0);
        let pageLod = blurLod + curve * curve;       // the mirror squeezes even harder towards the edge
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
        // Less at the sides, or the mirrored light fills in the dark hairline there.
        col = mix(col, caught * (1.10 + 0.25 * curve - 0.15 * smoothstep(0.35, 0.70, lum)), EDGE_STRENGTH * mix(EDGE_SIDES, 1.0, pow(abs(grad.y), RIM_WRAP)) * (0.10 * curve + 0.90 * curve2 * curve2));
        let up = max(-grad.y, 0.0);
`
        },
        {
            // Rim light of the DOM liquid layer (liquid.js specAt): a hairline along the top and
            // a weaker one along the bottom, each fading round the corners to nothing at the
            // sides, where the dark hairline is (measured on an iPhone, see RIM_WRAP), over a fine line that follows the light
            // the edge catches.
            // Coloured by what is behind the glass, and held back where that is bright.
            // It never darkens: a dark band here covered the fold.
            name: 'rimLight',
            wgsl: `
        let gd = distFromEdge - RIM_INSET_PX;
        let gleam = exp(-gd * gd / (2.0 * RIM_SIGMA_PX * RIM_SIGMA_PX));
        if (gleam > 0.002) {
            let caughtLum = dot(caught, LUMA_WEIGHTS);
            let level = abs(grad.y);
            let wrap = mix(pow(level, RIM_WRAP), pow(level, 12.0), RIM_CREST);
            let key = select(0.0, wrap * 0.45, grad.y < 0.0);
            let bounce = select(wrap * 0.405 * RIM_BOTTOM, 0.0, grad.y < 0.0);
            // Eases off over a bright page: feeding it there turned half the edge to pure white.
            let rimFed = 1.05 - 0.72 * smoothstep(0.10, 0.65, lum);
            let rimLit = clamp(gleam * (0.9 * key + bounce) * rimFed * RIM_SPEC, 0.0, 1.0);
            let rimDark = RIM_EDGE * exp(-distFromEdge / (bezelW * 0.3)) * (1.0 - 0.35 * up) * (1.0 - gleam);
            let rimAmt = max(rimLit - rimDark * (1.0 - rimLit), 0.0);
            let facing = mix(RIM_SIDES, 1.0, wrap);
            // Cards, rows and panels: about the same light at every brightness, as an iPhone's
            // folders have. Buttons and search fields keep more, as its search bar does.
            let even = 1.0 - 0.46 * smoothstep(0.12, 0.36, lum) + 0.18 * smoothstep(0.50, 0.85, lum);
            let steady = mix(even, 1.0, smoothstep(1.17, 1.20, saturation));
            col += steady * (rimAmt * (RIM_TINT * col + vec3f(RIM_WHITE)) + gleam * facing * (RIM_LINE_FLOOR * (1.0 - 0.7 * up)
                + RIM_LINE * smoothstep(0.02, 0.45, caughtLum) * (1.0 - 0.6 * smoothstep(0.35, 0.70, lum)) * (0.25 * caught / max(caughtLum, 0.06) * min(caughtLum * 4.0, 1.0) + 0.9 * col)));
            col += touchHue * gleam * touched * TOUCH_EDGE;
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
    // Where the outermost pixel of the glass is see-through, the hairline shows under it.
    let under = line * (1.0 - alpha);
    let cover = alpha + under;
    return vec4f((clamp(col, vec3f(0.0), vec3f(1.0)) * alpha + lineCol * under) / max(cover, 0.001), cover * opacity);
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
    // helper fn (cornerField); this dumps only the function body.
    function dumpGlassFS() {
        var body = buildGlassFSBody();
        if (typeof console !== 'undefined' && console.log) console.log(body);
        return body;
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
            if (!r.width && typeof Sight !== 'undefined') r = Sight.rect(els[i]);     // put away: where it would be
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
        LIGHT_REACH_PX: GLASS_TUNING.LIGHT_REACH.value,
        // Selectors
        GLASS_SEL: GLASS_SEL,
        // Cache-window selection (infinite scroll)
        selectCacheWindow: selectCacheWindow,
        cacheWindowStale: cacheWindowStale,
        // Tiers
        TIER_VALUES: TIER_VALUES,
        reducedTransparency: _reducedTransparency,
        getTierName: getTierName,
        getTierValues: getTierValues,
        GLASS_TUNING: GLASS_TUNING,
        emitGlassConstsWGSL: emitGlassConstsWGSL,
        GLASS_STAGES: GLASS_STAGES,
        buildGlassFSBody: buildGlassFSBody,
        dumpGlassFS: dumpGlassFS
    };
})(window);
