/**
 * WebGPU Liquid Glass — single GPU pipeline for aurora + glass material.
 *
 * Architecture:
 *   Pass 1: Aurora → RT_AURORA (half-res)
 *   Pass 2: Kawase Blur → RT_BLUR (half-res, ping-pong, 2 passes)
 *   Pass 3: Composite → Screen (full viewport)
 *            - Full-screen quad draws aurora from RT_AURORA
 *            - Glass panel quads: complete glass material (blur + saturate + tint + specular)
 *
 * WebGPU-only. Where WebGPU is unavailable (or software-backed), and for people
 * who ask for reduced motion (this glass only follows the page by redrawing), it
 * simply never claims the canvas: html stays without .glass-refract and the
 * CSS acrylic path (overhaul.css `html:not(.glass-refract)` rules + the static
 * .aurora gradient) is the fallback. The former WebGL2 mirror (glass.js) was
 * retired — every shader stage had to be written twice for a shrinking tail of
 * browsers, and that tail is better served by CSS than by a second GPU path.
 */
(function () {
    'use strict';

    // ====================================================================
    // WebGPU init — synchronous capability check, then async setup
    // ====================================================================
    var canvas = document.getElementById('aurora-canvas');
    if (!canvas) return;

    // Already initialised (script evaluated twice) — nothing to do.
    if (document.documentElement.classList.contains('glass-refract')) return;

    // No GPU glass: leave the canvas hidden and let the CSS acrylic path render.
    function useCssFallback(reason, err) {
        if (err) console.warn('Glass: no GPU glass (' + reason + ') — using CSS glass', err);
        else console.info('Glass: no GPU glass (' + reason + ') — using CSS glass');
    }

    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { useCssFallback('reduced motion'); return; }
    if (!navigator.gpu) { useCssFallback('no navigator.gpu'); return; }

    (async function init() {


    var adapter, device, ctx;
    try {
        adapter = await navigator.gpu.requestAdapter();
        if (!adapter) { useCssFallback('no adapter'); return; }
        // A fallback adapter is software rendering (SwiftShader-Vulkan): the full
        // blur pipeline would run on the CPU (profiled at 200ms+/frame). The static
        // CSS aurora + acrylic is strictly better there.
        // The flag moved to adapter.info; older browsers still have it on the adapter.
        if ((adapter.info && adapter.info.isFallbackAdapter) || adapter.isFallbackAdapter) { useCssFallback('software adapter'); return; }
        // Only when asked for (gpuTimer below): anything asked of the device is part of what its shaders are kept under.
        var timed = false;
        try { timed = localStorage.getItem('gpu-times') === '1' && adapter.features.has('timestamp-query'); } catch (e) { /* storage blocked */ }
        device = await (timed ? adapter.requestDevice({ requiredFeatures: ['timestamp-query'] }) : adapter.requestDevice());
        if (!device) { useCssFallback('no device'); return; }
        ctx = canvas.getContext('webgpu');
        if (!ctx) { useCssFallback('no webgpu context'); return; }
    } catch (e) {
        useCssFallback('init failed', e);
        return;
    }

    // 8-bit on every display. HDR screens used to get a float canvas (twice the memory and
    // bandwidth of every frame) so the rim could go past white; the calmer rim never does.
    var presentFormat = navigator.gpu.getPreferredCanvasFormat();
    ctx.configure({ device: device, format: presentFormat, alphaMode: 'opaque' });

    // A driver reset or a sleeping laptop can take the device away for good. Hand the page
    // to the CSS glass (the canvas would otherwise sit there frozen) until the next load.
    var _lost = false;
    var _under = document.querySelector('.aurora');
    function handBack(reason, err) {
        _lost = true;
        canvas.style.opacity = '0';
        if (spotCanvas) spotCanvas.remove();
        if (_under) _under.style.visibility = '';
        document.documentElement.classList.remove('glass-refract');
        useCssFallback(reason, err);
    }
    device.lost.then(function (info) {
        if (info && info.reason === 'destroyed') return;
        handBack('device lost: ' + ((info && info.message) || 'unknown'));
    });

    document.documentElement.classList.add('glass-refract');


    // ====================================================================
    // Shared core — single source of truth for constants, selectors, tier system.
    // ====================================================================
    var core = window.__glassCore;
    if (!core) { console.error('Glass: glass-core.js must load before this script'); return; }
    var lightKit = window.__glassLight;
    if (!lightKit) { console.error('Glass: glass-light.js must load before this script'); return; }
    var flow = window.__glassFlow;
    if (!flow) { console.error('Glass: glass-flow.js must load before this script'); return; }
    var HALF_RES = core.HALF_RES;
    var LEVEL0_SPREAD = 0.55;
    var MAX_CANVAS_SCALE = 2;
    var MAX_PANELS = core.MAX_PANELS;
    var MAX_CACHED = core.MAX_CACHED;
    // The tuning constants (GLASS_TUNING) are
    // emitted into the shader const block via core.emitGlassConstsWGSL().

    // ====================================================================
    // WGSL Shaders
    // ====================================================================

    // -- Fullscreen quad vertex (shared by aurora, blit, blur) --
    var QUAD_VS_WGSL = /* wgsl */`
struct VSOutput {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
};

@vertex fn vs(@builtin(vertex_index) vi: u32) -> VSOutput {
    // Triangle strip: 0=(-1,-1), 1=(1,-1), 2=(-1,1), 3=(1,1)
    let x = f32((vi & 1u)) * 2.0 - 1.0;
    let y = f32((vi >> 1u) & 1u) * 2.0 - 1.0;
    var out: VSOutput;
    out.position = vec4f(x, y, 0.0, 1.0);
    // UV: x maps normally (0→1), y is flipped because WebGPU viewport Y=0 is top
    // but clip Y=-1 is bottom. UV(0,0) = top-left of texture = viewport top = clip Y=+1.
    out.uv = vec2f(x * 0.5 + 0.5, 1.0 - (y * 0.5 + 0.5));
    return out;
}
`;

    // -- Blit fragment (with dithering) --
    // Prepend the full tuning block — shader compiler dead-strips unused consts.
    var BLIT_FS_WGSL = /* wgsl */`
@group(0) @binding(0) var texSampler: sampler;
@group(0) @binding(1) var tex: texture_2d<f32>;

${core.emitGlassConstsWGSL()}
fn ign(p: vec2f) -> f32 {
    return fract(IGN_HASH * fract(dot(p, IGN_DOT)));
}

@fragment fn fs(@builtin(position) fragCoord: vec4f, @location(0) uv: vec2f) -> @location(0) vec4f {
    var col = textureSampleLevel(tex, texSampler, uv, 0.0).rgb;
    let n = ign(fragCoord.xy);
    col += (n - 0.5) / 255.0;
    return vec4f(col, 1.0);
}
`;

    // The same page, lit by the covers on it.
    var BLIT_LIT_FS_WGSL = BLIT_FS_WGSL
        .replace('fn ign(', '@group(0) @binding(2) var lightField: texture_2d<f32>;\n' + lightKit.MIX_WGSL + 'fn ign(')
        .replace('let n = ign(', 'col = lightPage(col, textureSampleLevel(lightField, texSampler, uv, 0.0));\n    let n = ign(');

    // -- Separable Gaussian fragment (σ=2, 7 bilinear fetches) --
    // Ported from liquid-dom. `dir` is (1,0) for the horizontal pass, (0,1) for
    // vertical; offsets are in source texels. Run H then V for a full 2D Gaussian.
    var GAUSS_FS_WGSL = /* wgsl */`
struct GaussUniforms {
    texelSize: vec2f,
    dir: vec2f,
};

@group(0) @binding(0) var texSampler: sampler;
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var<uniform> params: GaussUniforms;

@fragment fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
    let d = params.dir * params.texelSize;
    var acc = textureSampleLevel(tex, texSampler, uv, 0.0) * ${core.GAUSS.center};
    let o0 = d * ${core.GAUSS.pairOffset[0]};
    acc += (textureSampleLevel(tex, texSampler, uv + o0, 0.0) + textureSampleLevel(tex, texSampler, uv - o0, 0.0)) * ${core.GAUSS.pairWeight[0]};
    let o1 = d * ${core.GAUSS.pairOffset[1]};
    acc += (textureSampleLevel(tex, texSampler, uv + o1, 0.0) + textureSampleLevel(tex, texSampler, uv - o1, 0.0)) * ${core.GAUSS.pairWeight[1]};
    let o2 = d * ${core.GAUSS.pairOffset[2]};
    acc += (textureSampleLevel(tex, texSampler, uv + o2, 0.0) + textureSampleLevel(tex, texSampler, uv - o2, 0.0)) * ${core.GAUSS.pairWeight[2]};
    return acc;
}
`;

    // -- Glass vertex (instanced panels) --
    // Tuning constants — synthesized from core.GLASS_TUNING (single source of truth).
    // Emitted at the top of the VS so they're visible to the FS too, since
    // WebGPU concatenates VS+FS into one shader module below.
    var GLASS_VS_WGSL = /* wgsl */`
${core.emitGlassConstsWGSL()}
struct GlassUniforms {
    viewport: vec2f,
    scrollY: f32,   // doc-space scroll offset; VS subtracts this per stable panel
    lit: f32,           // 1 = covers light this page
    calm: f32,          // 0..1, the "Calmer glass" setting
    touchLift: f32,     // 0..1, something is pressed
    touch: vec4f,       // the flare of a press (glass-touch.js): where, how strong, how far
    glow: vec4f,        // for the pointer's own canvas (fsSpot): its glow's place, how strong, where it ends
    spot: vec4f,        // and that canvas: its middle, its size, device pixels per px
};

struct PanelData {
    rect: vec4f,        // x, docY-or-screenY, w, h. y is doc-relative when scrollMul=1, viewport-relative when scrollMul=0.
    extra: vec4f,       // radius, saturation, brightness, tintAlpha
    opac: vec2f,        // opacity, cover light: (layer + 1) + glow / 2, 0 = none
    scrollPad: vec2f,   // x = scrollMul (0 fixed/sticky/animating/exit, 1 stable), y = blurLod (tier mip LOD)
    light: vec4f,       // the cover, from the panel's centre: centre xy, half size
};

@group(0) @binding(0) var<uniform> uniforms: GlassUniforms;
@group(0) @binding(1) var<storage, read> panels: array<PanelData>;

struct VSOutput {
    @builtin(position) position: vec4f,
    @location(0) localPos: vec2f,
    @location(1) panelSize: vec2f,
    @location(2) blurUV: vec2f,
    @location(3) screenPos: vec2f,
    @location(4) radius: f32,
    @location(5) saturation: f32,
    @location(6) brightness: f32,
    @location(7) tintAlpha: f32,
    @location(8) opacity: f32,
    @location(9) blurLod: f32,
    @location(10) @interpolate(flat) edge: vec4f,   // shortHalf, bezelW; the corner's reach and exponent
    @location(11) @interpolate(flat) lit: f32,
    @location(12) @interpolate(flat) wash: vec4f,   // this card's own cover: colour, share
    @location(13) @interpolate(flat) washB: vec4f,  // wide panels: a second colour, how wide
    @location(14) @interpolate(flat) lampX: vec2f,  // and where the cover is: centre x, half width
    @location(15) @interpolate(flat) touchOwn: f32, // 1 = the pointer is on this panel, less just beside it
};

fn panelCorner(vi: u32, ii: u32) -> VSOutput {
    let x = f32((vi & 1u)) * 2.0 - 1.0;
    let y = f32((vi >> 1u) & 1u) * 2.0 - 1.0;
    let aPos = vec2f(x, y);

    let panel = panels[ii];
    // Stable panels store doc-relative y; shader subtracts scrollY each frame so the
    // CPU never repacks their rect on scroll. Non-stable (animating/sticky/fixed/exit)
    // store viewport-y and ride with scrollMul=0.
    let panelY = panel.rect.y - uniforms.scrollY * panel.scrollPad.x;
    let hs = panel.rect.zw * 0.5;
    let ctr = vec2f(panel.rect.x, panelY) + hs;
    let hsExpanded = hs + SHADOW_MARGIN;
    let pos = ctr + aPos * hsExpanded;

    var out: VSOutput;
    out.localPos = aPos * hsExpanded;
    out.panelSize = hs;
    out.screenPos = pos;
    out.radius = panel.extra.x;
    out.saturation = panel.extra.y;
    out.brightness = panel.extra.z;
    out.tintAlpha = panel.extra.w;
    out.opacity = panel.opac.x;
    out.lit = uniforms.lit;
    let touchIn = abs(uniforms.touch.xy - ctr) - hs;
    out.touchOwn = 1.0 - smoothstep(0.0, 24.0, max(touchIn.x, touchIn.y));   // a hard step flicked from row to row
    out.wash = washOf(panel.opac.y);
    out.washB = washToo(panel.opac.y, out.wash.rgb, hs);
    out.lampX = vec2f(panel.light.x, panel.light.z);
    let shortHalf = min(hs.x, hs.y);
    // The curve reaches up to 1.296x as far along the edge as the CSS radius; where the panel
    // has no room it falls back towards a circle, so pills stay round. The exponent keeps the
    // circle's depth at the diagonal: the corner is as big as it was, whatever its size.
    let reach = clamp(shortHalf / max(panel.extra.x, 0.001), 1.0, CORNER_REACH);
    out.edge = vec4f(shortHalf,
        min(REFRACT_BEZEL * mix(BEZEL_SCALE_SMALL, BEZEL_SCALE_LARGE, smoothstep(SIZE_SMALL_PX, SIZE_LARGE_PX, shortHalf)), shortHalf),
        panel.extra.x * reach, -1.0 / log2(1.0 - 0.292893 / reach));
    out.blurLod = panel.scrollPad.y;
    // UV into blur texture: viewport-relative (WebGPU: no Y-flip needed,
    // texture UV(0,0) = top-left = viewport Y=0)
    out.blurUV = vec2f(pos.x / uniforms.viewport.x, pos.y / uniforms.viewport.y);
    // To NDC
    var ndc = (pos / uniforms.viewport) * 2.0 - 1.0;
    ndc.y = -ndc.y;
    out.position = vec4f(ndc, 0.0, 1.0);
    return out;
}
@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VSOutput {
    return panelCorner(vi, ii);
}
// The same panels, on the small canvas round the pointer.
@vertex fn vsSpot(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VSOutput {
    var out = panelCorner(vi, ii);
    let at = (out.screenPos - uniforms.spot.xy) / (uniforms.spot.z * 0.5);
    out.position = vec4f(at.x, -at.y, 0.0, 1.0);
    return out;
}
`;

    // -- Glass fragment (GlassUniforms + PanelData structs defined in VS above) --
    var GLASS_FS_WGSL = /* wgsl */`
@group(0) @binding(2) var blurSampler: sampler;
@group(0) @binding(3) var blurTex: texture_2d<f32>;
@group(0) @binding(5) var lightField: texture_2d<f32>;
${lightKit.MIX_WGSL}

// Tuning constants are emitted at the top of GLASS_VS_WGSL — both shaders
// share the same WebGPU module so the const block is visible here too.

// Distance to a rounded box (negative inside) and the way its edge faces: (d, nx, ny).
// n = 2 is a circular corner. Above 2 the curve starts gently, as Apple's continuous corner
// does: with a circle the edge starts turning all at
// once, and light and bending, which follow its direction, broke visibly at that point.
fn cornerField(p: vec2f, b: vec2f, r: f32, n: f32) -> vec3f {
    let q = abs(p) - b + r;
    let way = select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
    if (q.x <= 0.0 || q.y <= 0.0) {
        return select(vec3f(q.y - r, 0.0, way.y), vec3f(q.x - r, way.x, 0.0), q.x > q.y);
    }
    let g = pow(pow(q.x, n) + pow(q.y, n), 1.0 / n);
    let slope = pow(q / g, vec2f(n - 1.0));
    let steep = length(slope);
    return vec3f((g - r) / steep, slope / steep * way);
}

// The bend of the DOM liquid layer (liquid.js bendPhys): how far a pixel this deep in the
// bezel looks inwards, px, and how flat the glass is there (1 = lying flat).
fn edgeBend(depth: f32, bezelW: f32, shortHalf: f32) -> vec2f {
    let u = clamp(1.0 - depth / bezelW, 0.0, 1.0);
    let u3 = u * u * u;
    let inside = sqrt(max(1.0 - u3 * u, 0.0001));
    let slope = SLOPE_MAX * tanh(2.0 * u3 / inside / SLOPE_MAX);
    let normal = normalize(vec3f(slope, 0.0, 1.0));
    let ray = refract(vec3f(0.0, 0.0, -1.0), normal, 1.0 / IOR);
    let slab = REFRACT_THICKNESS + inside * bezelW * 0.35;
    let cap = shortHalf * REFRACT_CAP;
    return vec2f(cap * tanh(abs(ray.x) / max(-ray.z, 0.0001) * slab / cap), normal.z);
}

@fragment fn fs(
    @location(0) localPos: vec2f,
    @location(1) panelSize: vec2f,
    @location(2) blurUV: vec2f,
    @location(3) screenPos: vec2f,
    @location(4) radius: f32,
    @location(5) saturation: f32,
    @location(6) brightness: f32,
    @location(7) tintAlpha: f32,
    @location(8) opacity: f32,
    @location(9) blurLod: f32,
    @location(10) @interpolate(flat) edge: vec4f,
    @location(11) @interpolate(flat) lit: f32,
    @location(12) @interpolate(flat) wash: vec4f,
    @location(13) @interpolate(flat) washB: vec4f,
    @location(14) @interpolate(flat) lampX: vec2f,
    @location(15) @interpolate(flat) touchOwn: f32,
) -> @location(0) vec4f {
    let shortHalf = edge.x;
    let bezelW = edge.y;
${core.buildGlassFSBody()}
}

// The light you point with: only what it adds to the glass that is there, so it is all that has to be drawn while
// the pointer moves. A small core, a glow that comes after it, and the edges that face it.
fn spread(d: f32, px: f32) -> f32 { let q = d / px; let t = 1.0 + q * q; return 1.0 / (t * sqrt(t)); }     // as light falls off, with no end to be seen
@fragment fn fsSpot(
    @builtin(position) at: vec4f,
    @location(0) localPos: vec2f,
    @location(1) panelSize: vec2f,
    @location(2) blurUV: vec2f,
    @location(3) screenPos: vec2f,
    @location(8) opacity: f32,
    @location(9) blurLod: f32,
    @location(10) @interpolate(flat) edge: vec4f,
    @location(12) @interpolate(flat) wash: vec4f,
    @location(15) @interpolate(flat) touchOwn: f32,
) -> @location(0) vec4f {
    let field = cornerField(localPos, panelSize, edge.z, edge.w);
    let cover = clamp(0.5 - field.x * uniforms.spot.w, 0.0, 1.0) * opacity * uniforms.glow.z;
    if (cover <= 0.0) { discard; }
    let depth = max(-field.x, 0.0);
    let to = uniforms.touch.xy - screenPos;
    let far = length(to);
    let glowFar = distance(uniforms.glow.xy, screenPos);
    let brim = 1.0 - smoothstep(0.55, 1.0, max(far, glowFar) / uniforms.glow.w);      // gone before the canvas ends
    // It brings out the colour that is in the glass; where that is bright already there is less to add.
    let glass = mix(textureSampleLevel(blurTex, blurSampler, blurUV, blurLod).rgb, wash.rgb, wash.a * 0.7);
    let most = max(max(glass.r, glass.g), max(glass.b, 0.05));
    let hue = mix(vec3f(0.95, 1.0, 0.98), pow(glass / most, vec3f(1.25)), TOUCH_COLOUR * smoothstep(0.04, 0.16, most));
    let room = 1.0 - 0.78 * smoothstep(0.15, 0.65, dot(glass, LUMA_WEIGHTS));
    let inside = SPOT_CORE * exp(-far * far / (2.0 * SPOT_CORE_PX * SPOT_CORE_PX)) * touchOwn
        + SPOT_GLOW * spread(glowFar, SPOT_GLOW_PX) * mix(SPOT_BESIDE, 1.0, touchOwn);
    var light = hue * inside * room;
    if (depth < edge.y) {
        let facing = abs(dot(field.yz, to / max(far, 0.5)));       // from within or from beside: it glints where it is met head on
        let runs = spread(far, SPOT_EDGE_PX) * (0.12 + 0.88 * facing * facing);
        let line = (depth - RIM_INSET_PX) / RIM_SIGMA_PX;
        let fold = 1.0 - depth / edge.y;
        light += runs * (mix(hue, vec3f(1.0), 0.45) * SPOT_RIM * exp(-0.5 * line * line) * (0.35 + 0.65 * room) + hue * SPOT_FOLD * fold * fold * fold * room);
    }
    // So soft a slope shows its steps in 8 bits: a grain finer than one of them hides those.
    let grain = fract(52.9829189 * fract(dot(floor(at.xy), vec2f(0.06711056, 0.00583715)))) - 0.5;
    let sum = light * cover * brim;
    let lit = max(sum + grain / 255.0 * min(sum * 255.0, vec3f(1.0)), vec3f(0.0));
    return vec4f(lit, max(lit.r, max(lit.g, lit.b)));       // as opaque as it is bright: Chrome drops colour without any
}
`;

    // ====================================================================
    // Pipeline creation helpers
    // ====================================================================
    function createFullscreenPipelineAsync(label, fsCode, bindGroupLayout, targetFormat, blend, depth) {
        var module = device.createShaderModule({
            label: label,
            code: QUAD_VS_WGSL + '\n' + fsCode
        });
        var desc = {
            label: label,
            layout: device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] }),
            vertex: { module: module, entryPoint: 'vs' },
            fragment: {
                module: module,
                entryPoint: 'fs',
                targets: [{ format: targetFormat }]
            },
            primitive: { topology: 'triangle-strip' }
        };
        if (blend) {
            desc.fragment.targets[0].blend = blend;
        }
        if (depth) desc.depthStencil = depth;
        return device.createRenderPipelineAsync(desc);
    }

    // ====================================================================
    // Bind group layouts
    // ====================================================================

    // Aurora: uniform buffer
    var auroraLayout = device.createBindGroupLayout({
        label: 'flow',
        entries: [
            { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
            { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
            { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
            { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array' } }
        ]
    });

    // Blit + Blur: sampler + texture (+ optional uniform for blur)
    var blitLayout = device.createBindGroupLayout({
        label: 'blit',
        entries: [
            { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} }
        ]
    });

    var blurLayout = device.createBindGroupLayout({
        label: 'blur',
        entries: [
            { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }
        ]
    });

    // Glass: uniform + storage + sampler + blur + covers' light
    var glassLayout = device.createBindGroupLayout({
        label: 'glass',
        entries: [
            { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
            { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
            { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: 6, visibility: GPUShaderStage.VERTEX, texture: { viewDimension: '2d-array' } },
            { binding: 7, visibility: GPUShaderStage.VERTEX, sampler: {} }
        ]
    });

    // The page, lit by the covers on it
    var blitLitLayout = device.createBindGroupLayout({
        label: 'blit-lit',
        entries: [
            { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: {} }
        ]
    });
    var fieldLayout = device.createBindGroupLayout({
        label: 'light',
        entries: [
            { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
            { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
            { binding: 5, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array' } },
            { binding: 6, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, sampler: {} }
        ]
    });

    // ====================================================================
    // Pipelines
    // ====================================================================
    // Aurora + blur pyramid run in rgba16float: an 8-bit pyramid re-quantizes at
    // every downsample/Gaussian step, which is what produced the stepped banding in
    // the dark aurora falloff seen through glass. At quarter-res the extra bandwidth
    // is negligible (~64K texels at 1536×674).
    var halfResFormat = 'rgba16float';

    // Shader modules are cheap to create synchronously; pipeline compilation is the
    // expensive GPU JIT step — kick them all off in parallel via createRenderPipelineAsync
    // so the JS thread is never blocked waiting for the driver to compile shaders.
    var glassModule = device.createShaderModule({
        label: 'glass',
        code: GLASS_VS_WGSL + '\n@group(0) @binding(6) var covers: texture_2d_array<f32>;\n@group(0) @binding(7) var coverSampler: sampler;\n'
            + lightKit.WASH_VS_WGSL + lightKit.HIDDEN_WGSL + GLASS_FS_WGSL
    });
    // Shares the panel structs with the glass shader; only the bindings differ in visibility.
    var fieldModule = device.createShaderModule({ label: 'light', code: core.emitGlassConstsWGSL()
        + GLASS_VS_WGSL.slice(GLASS_VS_WGSL.indexOf('struct GlassUniforms'), GLASS_VS_WGSL.indexOf('struct VSOutput'))
        + lightKit.FIELD_WGSL });

    // Declared here, assigned inside Promise.all below.
    var auroraPipeline, upscalePipeline, blitPipeline, gaussPipeline, glassPipeline;

    // ====================================================================
    // Shared sampler
    // ====================================================================
    // mipmapFilter 'linear' lets the glass shader's textureSampleLevel sample
    // fractional LODs across the blur mip chain (per-tier backdrop blur). Single-
    // mip-view consumers (aurora blit, Kawase, downsample) are unaffected.
    var linearSampler = device.createSampler({
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge'
    });

    // ====================================================================
    // Uniform buffers
    // ====================================================================
    // Flow background uniforms: aspect, time, scroll, mix between the two covers.
    var auroraUniformBuf = device.createBuffer({
        label: 'flow uniforms',
        size: 16 + flow.INKS * 32,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    var auroraUniformData = new Float32Array(4 + flow.INKS * 8);

    // Glass uniforms: vec2 viewport + vec2 mouse + f32 time + f32 scrollY = 24 bytes (round to 32)
    var glassUniformBuf = device.createBuffer({
        label: 'glass uniforms',
        size: 80,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    var glassUniformData = new Float32Array(12);

    // The pointer's own canvas: right above the glass, below all that is on it.
    var SPOT_PX = 600, SPOT_STRIDE = 80;
    var spotUniformBuf = device.createBuffer({ label: 'spot uniforms', size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    var spotUniformData = new Float32Array(20), spotBindGroup = null, spotPipeline = null;
    var spotCanvas = document.createElement('canvas'), spotCtx = spotCanvas.getContext('webgpu');
    spotCanvas.id = 'spot-canvas';
    spotCanvas.setAttribute('aria-hidden', 'true');
    canvas.after(spotCanvas);
    spotCtx.configure({ device: device, format: presentFormat, alphaMode: 'premultiplied' });

    // Panel storage buffer: each panel = rect(4) + extra(4) + opac(2) + pad(2) + light(4) = 16 floats = 64 bytes
    var PANEL_STRIDE = 16; // floats per panel
    // Cover light (glass-light.js): the covers' colours, one small mipped layer each
    var coverTex = device.createTexture({
        label: 'covers', size: [lightKit.SIZE, lightKit.SIZE, lightKit.LAYERS], mipLevelCount: lightKit.MIPS, format: 'rgba8unorm-srgb',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    var coverView = coverTex.createView({ dimension: '2d-array' });
    var coverSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' });
    var lights = lightKit.create({
        upload: function (layer, levels) {
            _coversNew = true;
            levels.forEach(function (l, mip) {
                device.queue.writeTexture({ texture: coverTex, mipLevel: mip, origin: [0, 0, layer] }, l.data, { bytesPerRow: l.size * 4 }, [l.size, l.size]);
            });
        },
        wake: function () { if (_forceFrames < 2) _forceFrames = 2; wakeFrames(); }
    });
    var touch = window.__glassTouch.create({ glass: core.GLASS_SEL, passing: window.pageMoves, wake: wakeFrames });
    window.flareGlass = touch.flare;
    var _litCount = 0;           // lit panels drawn this frame
    var _coversNew = false;      // a cover's colours have changed since the last frame drawn
    var _inksMoved = false;      // a cover's colour in the background has, and that is not drawn yet
    var _fieldDirty = false, _fieldScrollY = -1, _fieldShown = false;
    var texField = null, viewField = null, blitLitBindGroup = null, fieldBindGroup = null;
    var fieldPipeline = null, blitLitPipeline = null, hiddenPipeline = null;
    // What covers hide (glass-light.js HIDDEN_WGSL): cleared to 0, their boxes at 1. The
    // page and the glass are drawn at 0 and only where nothing nearer is.
    var DEPTH_FORMAT = 'depth16unorm', texDepth = null, viewDepth = null;
    var BEHIND_COVERS = { format: DEPTH_FORMAT, depthCompare: 'greater-equal', depthWriteEnabled: false };
    var panelStorageBuf = device.createBuffer({
        label: 'panel storage',
        size: MAX_PANELS * PANEL_STRIDE * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    var panelStorageData = new Float32Array(MAX_PANELS * PANEL_STRIDE);

    // ====================================================================
    // Render targets (half-res)
    // ====================================================================
    var vpW = 0, vpH = 0, halfW = 0, halfH = 0;
    var texAurora = null, viewAurora = null;
    var texFlow = null, viewFlow = null, upscaleBindGroup = null;
    var auroraBindGroup = null;
    var blitBindGroup = null;
    var glassBindGroup = null; // cached — only recreated on resize

    // Adaptive Gaussian blur pyramid (liquid-dom ADAPTIVE_BLUR_PERF.md).
    //   texBlurA — the final pyramid (glass samples it by per-tier LOD).
    //   texBlurB — scratch, holds the horizontal-pass result between H and V.
    // Level 0 is a separable Gaussian over the aurora; each higher level is a
    // box-downsample of the level below followed by the same Gaussian. All passes
    // run at the target level's resolution via per-mip single-level views.
    var BLUR_MIP_MAX = core.BLUR_MIP_MAX;
    var blurMipCount = 1;
    var texBlurA = null, texBlurB = null;
    var viewBlurAAll = null;           // all-mips view of A — glass tier-LOD sampling
    var viewBlurAMip = [];             // per-level single-mip views of A
    var viewBlurBMip = [];             // per-level single-mip views of B (H-pass scratch)
    // Ordered blur passes built at resize. Each: { kind:'gauss'|'box', bindGroup, dstView }.
    var blurSteps = [];
    var blurStepBufs = [];             // uniform buffers (lifetime owner; destroyed on resize)

    function createRT(w, h, mips, format) {
        var tex = device.createTexture({
            size: [w, h],
            format: format || halfResFormat,
            mipLevelCount: mips || 1,
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
        });
        return tex;
    }

    // Half-res dimensions of a given pyramid level.
    function mipDims(level) {
        return [
            Math.max(1, Math.floor(halfW / Math.pow(2, level))),
            Math.max(1, Math.floor(halfH / Math.pow(2, level)))
        ];
    }

    // The canvas must have exactly the pixels it covers on screen: one too many and the browser
    // squeezes the whole picture to fit, which softens every hairline. Only the browser knows
    // that number (device-pixel-content-box): rounding the CSS size and then multiplying it by
    // the scale was a pixel out for one window size in five at 125%.
    // The observer also saves a forced reflow every frame.
    var _pendingW = 0, _pendingH = 0, _resizePending = false;   // device px
    var _cssW = 0, _cssH = 0;
    var _sizedAt = 0;            // the scale the canvas was last sized for
    if (typeof ResizeObserver !== 'undefined') {
        new ResizeObserver(function (entries) {
            var box = entries[0].devicePixelContentBoxSize[0];
            _pendingW = box.inlineSize; _pendingH = box.blockSize; _resizePending = true;
            _cssW = entries[0].contentRect.width; _cssH = entries[0].contentRect.height;
            wakeFrames();
        }).observe(canvas, { box: 'device-pixel-content-box' });
    }

    function resizeTargets() {
        var dpr = window.devicePixelRatio || 1;
        var devW, devH;
        if (_resizePending) {
            devW = _pendingW; devH = _pendingH; _resizePending = false;
            // DevTools' device emulation reports a scale its pixel count doesn't follow.
            if (Math.abs(devW - _cssW * dpr) > 1.5) devW = Math.round(_cssW * dpr);
            if (Math.abs(devH - _cssH * dpr) > 1.5) devH = Math.round(_cssH * dpr);
        } else if (vpW === 0 || dpr !== _sizedAt) {
            // First call, or a page zoom: that changes the scale and can leave the pixels alone,
            // so nothing is observed. The DOM's fractional size is the closest.
            var box = canvas.getBoundingClientRect();
            devW = Math.round(box.width * dpr); devH = Math.round(box.height * dpr);
        } else {
            return; // No resize detected
        }
        // Drawn at the screen's own resolution: at one pixel per CSS px the browser
        // stretched the canvas on a scaled display and the thin rim came out jagged.
        // Everything else (panels, blur, art) stays in CSS px, fractions included, or the
        // glass drifts off its element towards the far side of the screen.
        _sizedAt = dpr;
        var scale = Math.min(dpr, MAX_CANVAS_SCALE) / dpr;
        var cw = Math.max(Math.round(devW * scale), 1), ch = Math.max(Math.round(devH * scale), 1);
        if (cw === canvas.width && ch === canvas.height && vpW === devW / dpr && vpH === devH / dpr) return;
        vpW = devW / dpr; vpH = devH / dpr;
        canvas.width = cw;
        canvas.height = ch;
        if (texDepth) texDepth.destroy();
        texDepth = device.createTexture({ label: 'depth', size: [canvas.width, canvas.height], format: DEPTH_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT });
        viewDepth = texDepth.createView();

        // A quarter of the screen's pixels, not of CSS px: on a scaled display the coarser
        // grid softened the page before the glass ever bent it.
        halfW = Math.max(Math.round(canvas.width / HALF_RES), 1);
        halfH = Math.max(Math.round(canvas.height / HALF_RES), 1);

        // Force aurora pass on the next render — new textures are empty/black and the
        // blit would show a blank frame if the render happens to be a non-aurora frame.
        _lastFlowAt = -1e9;

        // Destroy old textures + uniform buffers
        if (texAurora) texAurora.destroy();
        if (texFlow) texFlow.destroy();
        if (texField) texField.destroy();
        if (texBlurA) texBlurA.destroy();
        if (texBlurB) texBlurB.destroy();
        for (var ob = 0; ob < blurStepBufs.length; ob++) blurStepBufs[ob].destroy();
        blurStepBufs = [];
        blurSteps = [];

        // Pyramid level count — capped, and bounded by the half-res dimensions. >=1.
        blurMipCount = Math.max(1, Math.min(
            BLUR_MIP_MAX,
            Math.floor(Math.log2(Math.max(halfW, halfH))) + 1
        ));

        // Aurora source + A (final pyramid, glass samples it) + B (H-pass scratch).
        // A and B both carry the full mip chain; pyramid level L lives in mip L.
        texAurora = createRT(halfW, halfH);
        viewAurora = texAurora.createView();
        texFlow = createRT(Math.max(halfW >> 1, 1), Math.max(halfH >> 1, 1));
        viewFlow = texFlow.createView();
        // Two thirds of that will do for the light. At half, the small glow round a friend's picture showed it.
        texField = createRT(Math.max(Math.round(halfW / 1.5), 1), Math.max(Math.round(halfH / 1.5), 1));
        viewField = texField.createView();
        _fieldDirty = true;
        upscaleBindGroup = device.createBindGroup({
            layout: blitLayout,
            entries: [
                { binding: 0, resource: linearSampler },
                { binding: 1, resource: viewFlow }
            ]
        });
        texBlurA = createRT(halfW, halfH, blurMipCount);
        texBlurB = createRT(halfW, halfH, blurMipCount);
        viewBlurAAll = texBlurA.createView();
        viewBlurAMip = [];
        viewBlurBMip = [];
        for (var mv = 0; mv < blurMipCount; mv++) {
            viewBlurAMip.push(texBlurA.createView({ baseMipLevel: mv, mipLevelCount: 1 }));
            viewBlurBMip.push(texBlurB.createView({ baseMipLevel: mv, mipLevelCount: 1 }));
        }

        // Append one separable-Gaussian pass (uniform buffer + bind group + dst view).
        // texW/texH are the *destination* texel sizes; the H pass that crosses levels
        // reads the finer source at these (coarser) offsets, folding the box
        // downsample into the blur — a standard separable-Gaussian pyramid step.
        function addGauss(srcView, dstView, texW, texH, dirX, dirY) {
            var buf = device.createBuffer({ label: 'gauss u', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
            device.queue.writeBuffer(buf, 0, new Float32Array([texW, texH, dirX, dirY]));
            blurStepBufs.push(buf);
            blurSteps.push({ dstView: dstView, bindGroup: device.createBindGroup({
                layout: blurLayout,
                entries: [
                    { binding: 0, resource: linearSampler },
                    { binding: 1, resource: srcView },
                    { binding: 2, resource: { buffer: buf } }
                ]
            }) });
        }

        // Level 0: separable Gaussian over the aurora — H (→B.mip0) then V (→A.mip0).
        // LEVEL0_SPREAD < 1 keeps the page crisp enough for the edge to have something to bend.
        addGauss(viewAurora,      viewBlurBMip[0], 1.0 / halfW, 1.0 / halfH, LEVEL0_SPREAD, 0.0);
        addGauss(viewBlurBMip[0], viewBlurAMip[0], 1.0 / halfW, 1.0 / halfH, 0.0, LEVEL0_SPREAD);
        // Higher levels: H reads the finer level A.mip(L-1) at the coarser level's
        // texel size (downsample folded in) → B.mipL; V blurs B.mipL → A.mipL.
        for (var L = 1; L < blurMipCount; L++) {
            var td = mipDims(L);
            addGauss(viewBlurAMip[L - 1], viewBlurBMip[L], 1.0 / td[0], 1.0 / td[1], 1.0, 0.0);
            addGauss(viewBlurBMip[L], viewBlurAMip[L], 1.0 / td[0], 1.0 / td[1], 0.0, 1.0);
        }

        // Rebuild bind groups that reference these textures

        blitBindGroup = device.createBindGroup({
            layout: blitLayout,
            entries: [
                { binding: 0, resource: linearSampler },
                { binding: 1, resource: viewAurora }
            ]
        });

        // Glass bind group references the all-mips view of A so the shader can
        // select a per-panel (fractional) pyramid level via LOD.
        glassBindGroup = device.createBindGroup({
            layout: glassLayout,
            entries: [
                { binding: 0, resource: { buffer: glassUniformBuf } },
                { binding: 1, resource: { buffer: panelStorageBuf } },
                { binding: 2, resource: linearSampler },
                { binding: 3, resource: viewBlurAAll },
                { binding: 5, resource: viewField },
                { binding: 6, resource: coverView },
                { binding: 7, resource: coverSampler }
            ]
        });
        spotBindGroup = device.createBindGroup({
            layout: glassLayout,
            entries: [
                { binding: 0, resource: { buffer: spotUniformBuf } },
                { binding: 1, resource: { buffer: panelStorageBuf } },
                { binding: 2, resource: linearSampler },
                { binding: 3, resource: viewBlurAAll },
                { binding: 5, resource: viewField },
                { binding: 6, resource: coverView },
                { binding: 7, resource: coverSampler }
            ]
        });
        blitLitBindGroup = device.createBindGroup({
            layout: blitLitLayout,
            entries: [
                { binding: 0, resource: linearSampler },
                { binding: 1, resource: viewAurora },
                { binding: 2, resource: viewField }
            ]
        });
        fieldBindGroup = device.createBindGroup({
            layout: fieldLayout,
            entries: [
                { binding: 0, resource: { buffer: glassUniformBuf } },
                { binding: 1, resource: { buffer: panelStorageBuf } },
                { binding: 5, resource: coverView },
                { binding: 6, resource: coverSampler }
            ]
        });

    }

    // ====================================================================
    // Flow background (glass-flow.js): two covers, and the mix between them
    // ====================================================================
    var FLOW_SPEED = 1.5, FLOW_MIX_S = 1.1;
    // Scrolling carries the folds along: by its speed, never by its position. Tied to the
    // position, every jump of the page (a tab change sends it to the top) was a jump of the
    // background, 150px in one frame. Speed is eased and capped, so nothing can snap it.
    var FLOW_CARRY = 0.08;       // share of the scroll speed
    var FLOW_CARRY_MAX = 0.28;   // viewport heights per second
    var FLOW_CARRY_EASE = 0.12;  // s
    var _flowTime = 40, _flowOffset = 0, _flowVel = 0, _flowScrollY = 0;
    try {
        var _flowSaved = (sessionStorage.getItem('flow-at') || '').split(',').map(parseFloat);
        if (_flowSaved.length === 2 && isFinite(_flowSaved[0]) && isFinite(_flowSaved[1])) { _flowTime = _flowSaved[0]; _flowOffset = _flowSaved[1]; }
    } catch (e) {}
    function advanceFlow(scrollY) {
        // After a held frame the folds go on at their own pace instead of catching up.
        var dt = Math.min(_frameDt, 0.034);
        var speed = (scrollY - _flowScrollY) / Math.max(vpH, 1) / Math.max(_frameDt, 0.001) * FLOW_CARRY;
        _flowScrollY = scrollY;
        speed = Math.max(-FLOW_CARRY_MAX, Math.min(FLOW_CARRY_MAX, speed));
        _flowVel += (speed - _flowVel) * (1 - Math.exp(-dt / FLOW_CARRY_EASE));
        if (Math.abs(_flowVel) < 0.0005) _flowVel = 0;
        _flowOffset += _flowVel * dt;
        _flowTime += dt * _drift * FLOW_SPEED;
        if (_flowMix < 1) _flowMix = Math.min(1, _flowMix + _frameDt / FLOW_MIX_S);
    }
    var _flowSampler = device.createSampler({
        magFilter: 'linear', minFilter: 'linear', addressModeU: 'mirror-repeat', addressModeV: 'mirror-repeat'
    });
    function flowTexture(field) {
        var tex = device.createTexture({
            label: 'flow art', size: [flow.SIZE, flow.SIZE], format: 'rgba8unorm-srgb',
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
        });
        device.queue.writeTexture({ texture: tex }, field, { bytesPerRow: flow.SIZE * 4 }, [flow.SIZE, flow.SIZE]);
        return tex;
    }
    var _flowField = flow.defaultField(), _flowFieldFrom = _flowField;      // what the two textures hold
    var _flowFrom = flowTexture(_flowField), _flowTo = _flowFrom;
    var _flowMix = 1, _flowUrl = null, _flowShown = false;
    function bindFlow() {
        auroraBindGroup = device.createBindGroup({
            layout: auroraLayout,
            entries: [
                { binding: 0, resource: { buffer: auroraUniformBuf } },
                { binding: 1, resource: _flowSampler },
                { binding: 2, resource: _flowFrom.createView() },
                { binding: 3, resource: _flowTo.createView() },
                { binding: 4, resource: coverView }
            ]
        });
    }
    bindFlow();
    // Take the colours of whatever cover the page names now. Resolves once they are in.
    function syncFlowArt() {
        var url = flow.currentArt();
        if (url === _flowUrl) return Promise.resolve();
        _flowUrl = url;
        var got = url ? flow.loadField(url).catch(function () { return flow.defaultField(); }) : Promise.resolve(flow.defaultField());
        return got.then(function (field) {
            if (url !== _flowUrl) return;           // a newer page asked meanwhile
            var oldFrom = _flowFrom, oldTo = _flowTo;
            if (_flowMix > 0 && _flowMix < 1) {
                // Another page before the last blend finished: carry on from what is on screen.
                _flowFieldFrom = flow.blendFields(_flowFieldFrom, _flowField, _flowMix * _flowMix * (3 - 2 * _flowMix));
                _flowFrom = flowTexture(_flowFieldFrom);
                oldTo.destroy();
            } else if (_flowMix >= 1) {
                _flowFieldFrom = _flowField;
                _flowFrom = oldTo;
            } else if (oldTo !== oldFrom) {
                oldTo.destroy();
            }
            if (oldFrom !== _flowFrom) oldFrom.destroy();
            _flowField = field;
            _flowTo = flowTexture(field);
            _flowMix = _flowShown ? 0 : 1;
            bindFlow();
            wakeAurora();
        });
    }
    document.addEventListener('htmx:afterSwap', function (e) {
        if (e.target && e.target.id === 'main') syncFlowArt();
    });

    // ====================================================================
    // Tiers — values + functions live in glass-core.js.
    // ====================================================================
    var getTierName = core.getTierName;
    var getTierValues = core.getTierValues;

    // ====================================================================
    // Panel position tracking — selectors live in glass-core.js
    // ====================================================================
    var GLASS_SEL = core.GLASS_SEL;

    var _isMobile = false;
    var _cachedEls = [];
    var _cachedRadius = new Float32Array(MAX_CACHED);
    var _cachedTierValues = [];
    var _cachedHasAnim = new Uint8Array(MAX_CACHED);
    var _cachedAnimIn = new Uint8Array(MAX_CACHED);
    var _cachedInMain = new Uint8Array(MAX_CACHED);
    var _cachedAnimAncestor = [];
    var _fullyOpaque = new Uint8Array(MAX_CACHED);
    // 1 when collectPanels drew the panel this frame (reached its opacity read).
    // Culled panels (off-screen, zero-size, past the cap) never confirm
    // _fullyOpaque — transitions are only confirmed there — so the idle check
    // must not wait on them: a row revealed 50-120px below the fold (the entrance
    // reveals to +120, the cull stops at +50) or a card in the hidden grid view
    // kept the loop drawing every frame until the user scrolled.
    var _drawnNow = new Uint8Array(MAX_CACHED);
    var _cachedZIndex = new Float32Array(MAX_CACHED);
    var _cachedLight = [];                              // cover light per panel (glass-light.js), or null
    var _cachedSticky = new Uint8Array(MAX_CACHED);   // 1 = sticky, viewport top derived arithmetically each frame
    var _cachedFixed  = new Uint8Array(MAX_CACHED);   // 1 = fixed, viewport rect is scroll-invariant
    var _cachedStickyAnc = new Uint8Array(MAX_CACHED); // 1 = has a sticky ancestor — visual position drifts with scroll independent of own docTop, so stable-cache path is unsafe
    // Sticky-specific cache: doc-relative geometry of the natural (un-stuck) position
    // and the bottom of the containing block. Allows arithmetic per-frame viewport-top
    // computation: clamp(stickyOffset, naturalDocTop - scrollY, parentDocBottom - h - scrollY).
    // Avoids one getBoundingClientRect per sticky panel per frame.
    var _stickyTopOffset      = new Float32Array(MAX_CACHED);
    var _stickyNaturalDocTop  = new Float32Array(MAX_CACHED);
    var _stickyParentDocBottom = new Float32Array(MAX_CACHED);
    var _mainEl = null;
    var _layoutDirty = true;
    var _wakeBy = null;          // [reason, panel index] that kept the last rendered frame awake
    // Diagnostic: why the loop is drawing at rest (null = it isn't, by panels).
    window.__glassWhy = function () {
        var el = _wakeBy && _cachedEls[_wakeBy[1]];
        return {
            panel: _wakeBy && { reason: _wakeBy[0], el: el && (el.tagName + '.' + String(el.className).split(' ').slice(0, 3).join('.')),
                opacity: el && getComputedStyle(el).opacity, fullyOpaque: _fullyOpaque[_wakeBy[1]], 
                drawn: _drawnNow[_wakeBy[1]], animActive: _animActive[_wakeBy[1]], inViewport: _inViewport[_wakeBy[1]],
                rect: el && (function (r) { return [r.top | 0, r.width | 0, r.height | 0]; })(el.getBoundingClientRect()) },
            jsMoving: _jsMoving.size, forceFrames: _forceFrames,
            drift: _drift, flowMix: _flowMix, paused: _glassPaused,
        };
    };
    var _jsMoving = new Set();   // elements under JS-driven motion (trackGlassMotion)
    // The "Calmer glass" setting (cmd-palette.js) fades in and out over a few frames.
    var _calmTo = document.documentElement.classList.contains('calm-glass') ? 1 : 0, _calm = _calmTo;
    window.setGlassCalm = function (on) { _calmTo = on ? 1 : 0; _forceFrames = Math.max(_forceFrames, 2); wakeFrames(); };
    var _forceFrames = 0;        // frames still to draw after JS motion ends
    var _anyAnimating = false; // true while any panel is mid-entrance or reveal-fading
    var panelCount = 0;
    // Panel storage buffer dirty tracking. Pack site uses conditional
    // cell writes (only overwrite a cell when its new value differs from what's
    // already in panelStorageData, which mirrors the GPU's current contents).
    // Any difference flips _buffDirty=true; on render we upload only if dirty.
    // Sticky-stuck panels write the same rTop frame after frame, so they cost
    // 12 comparisons but no writes and no upload — exactly the win we want.
    var _buffDirty = true;            // first frame must upload
    var _lastBuffPanelCount = -1;

    // Rect cache: avoid getBoundingClientRect on every frame during scroll-only updates.
    // Normal-flow + sticky panels store doc-relative top (top += scrollY); fixed panels
    // store viewport top because their visual position does not track scroll.
    var _rectDocTop = new Float32Array(MAX_CACHED);
    var _rectLeft   = new Float32Array(MAX_CACHED);
    var _rectWidth  = new Float32Array(MAX_CACHED);
    var _rectHeight = new Float32Array(MAX_CACHED);
    var _rectValid = false;
    // Per-panel freshness: 1 means this panel's rect was read by our own
    // getBoundingClientRect() call (time-consistent with the frame's scrollY).
    // 0 means "never read" or "invalidated" — forces a fresh read before first render,
    // preventing the spawn-snap where a new panel renders one frame at stale/zero coords.
    var _rectFresh = new Uint8Array(MAX_CACHED);
    // Viewport culling: IntersectionObserver marks panels that are offscreen so
    // collectPanels can skip their per-frame getBoundingClientRect entirely.
    // Sticky/fixed panels bypass this check (they always stay visible).
    var _inViewport = new Uint8Array(MAX_CACHED);
    // Per-panel keyframe-animation flag. Set when @keyframes runs on the panel
    // (or on an ancestor that wraps it). Forces per-frame rect re-read ONLY for
    // panels whose visual position is actually moving.
    var _animActive = new Uint8Array(MAX_CACHED);
    // Frames such a panel has stood still. The entrances are transitions, which `animationend` knows
    // nothing of: every card that had come in was measured in every frame from then on, and sent to
    // the graphics card again with every step of a scroll.
    var _stillFor = new Uint8Array(MAX_CACHED);
    var STILL_FRAMES = 10;
    var _putAway = new Uint8Array(MAX_CACHED);      // far out of sight and not rendered (sight.js)
    var _ancestorIn = new Uint8Array(MAX_CACHED);   // the entrance of what it lies in has been seen
    var _elIndex = new Map(); // element → current index in _cachedEls
    var _ancestorToIdx = new Map(); // ancestor el → Array<idx> of panels nested under it

    // It has stood still for a while: is it there, or only waiting for its turn (a delay), or about to turn?
    function _atRest(el) {
        var moves = false;
        _jsMoving.forEach(function (m) { if (m && (m === el || m.contains && m.contains(el))) moves = true; });
        for (var a = el; a && !moves; a = a.parentElement) {
            moves = a.getAnimations().some(function (m) {
                return (m.playState === 'running' || m.pending) && m.effect && m.effect.getComputedTiming().iterations !== Infinity;
            });
        }
        return !moves;
    }

    function _markAnim(target, val) {
        if (val) wakeFrames();
        var idx = _elIndex.get(target);
        var arr = _ancestorToIdx.get(target);
        if (idx !== undefined) {
            _animActive[idx] = val;
            if (val) { _fullyOpaque[idx] = 0; _anyAnimating = true; }
            else _fullyOpaque[idx] = 1;
            if (!arr) return;       // or a card with fields in it (the notes of a game): they go with it
        }
        if (arr) {
            for (var ai = 0; ai < arr.length; ai++) {
                _animActive[arr[ai]] = val;
                if (val) _fullyOpaque[arr[ai]] = 0;
                else _fullyOpaque[arr[ai]] = 1;
            }
            if (val) _anyAnimating = true;
            return;
        }
        // Fallback: target is an unregistered ancestor (e.g. <main> running
        // tab-switch keyframes). Walk cached panels and mark any that are
        // descendants. Covers SPA navigation, reflow-inducing ancestor anims,
        // and any wrapper not tracked in _ancestorToIdx.
        if (!target || typeof target.contains !== 'function') return;
        for (var i = 0; i < _cachedEls.length; i++) {
            if (target.contains(_cachedEls[i])) {
                _animActive[i] = val;
                if (val) { _fullyOpaque[i] = 0; _rectFresh[i] = 0; }
                else _fullyOpaque[i] = 1;
            }
        }
        if (val) _anyAnimating = true;
    }
    // It is about to move, or has just been moved, by its style: followed until it stands still.
    window.followGlass = function (el) {
        var idx = _elIndex.get(el);
        if (idx !== undefined) { _animActive[idx] = 1; _stillFor[idx] = 0; }
        var inside = _ancestorToIdx.get(el);
        if (inside) for (var k = 0; k < inside.length; k++) { _animActive[inside[k]] = 1; _stillFor[inside[k]] = 0; }
    };
    function _onTransitionStart(e) {
        if (e.propertyName === 'transform' || e.propertyName === 'translate' || e.propertyName === 'scale') {
            if (!e.pseudoElement) window.followGlass(e.target);
            return;
        }
        if (e.propertyName && e.propertyName !== 'opacity') return;
        var idx = _elIndex.get(e.target);
        if (idx === undefined) return;
        _fullyOpaque[idx] = 0;
        _anyAnimating = true;
        wakeFrames();
    }
    function _onAnimStart(e) { _markAnim(e.target, 1); }
    function _onAnimEnd(e) { _markAnim(e.target, 0); }
    if (typeof document !== 'undefined') {
        // transitionend/transitioncancel are not observed — collectPanels lazily
        // detects the fully-opaque state from getComputedStyle on the trailing
        // frame and sets _fullyOpaque[i], so a listener here adds no signal.
        document.addEventListener('transitionrun', _onTransitionStart, true);
        document.addEventListener('transitionstart', _onTransitionStart, true);
        document.addEventListener('animationstart', _onAnimStart, true);
        document.addEventListener('animationend', _onAnimEnd, true);
        document.addEventListener('animationcancel', _onAnimEnd, true);
    }
    var _glassIO = (typeof IntersectionObserver !== 'undefined')
        ? new IntersectionObserver(function (entries) {
            for (var e = 0; e < entries.length; e++) {
                var entry = entries[e];
                var i = _elIndex.get(entry.target);
                if (i === undefined) continue;
                _inViewport[i] = entry.isIntersecting ? 1 : 0;
                // Do NOT prime from entry.boundingClientRect: that rect is captured when
                // the intersection state changed (past), while window.scrollY is "now" —
                // combining them yields a time-desynced doc-relative top. collectPanels
                // will read a fresh rect via _rectFresh[i] = 0 on first eligible frame.
                if (!entry.isIntersecting) _rectFresh[i] = 0;
            }
        }, { rootMargin: '200px 0px', threshold: 0 })
        : null;

    // Panel-level ResizeObserver: catches layout changes not covered by
    // animation / transition / scroll events — e.g. a glass button whose
    // text content changes (sync button: "Sync" -> "Updating 5/100 games…"),
    // reflowing itself and shifting its flex siblings. Any panel resize
    // invalidates ALL _rectFresh: a single flex reflow can shift every
    // sibling's position without resizing them, so own-resize alone isn't
    // enough. Uint8Array.fill is effectively free.
    var _glassRO = (typeof ResizeObserver !== 'undefined')
        ? new ResizeObserver(function (changed) {
            if (_cachedEls.length === 0) return;
            // The first word about one that has just come back is no change of anything.
            if (changed.every(function (e) { return _cameBack.delete(e.target); })) return;
            _rectFresh.fill(0);
            _anyAnimating = true;  // wake the render loop…
            _forceFrames = 2;      // …and draw: the idle skip only knows entrances/reveals
            wakeFrames();
        })
        : null;

    // Cards that are put away far out of sight, or come back (sight.js). Watched like the others, each that went looked like
    // a card that changes its size: all were measured anew and two whole frames were drawn. And one that comes back after a
    // jump is in sight in this very frame, not when the observer gets round to it.
    var _cameBack = new Set();
    window.glassSight = function (items, on) {
        for (var n = 0; n < items.length; n++) {
            var its = [items[n]].concat(Array.from(items[n].querySelectorAll(GLASS_SEL)));
            for (var k = 0; k < its.length; k++) {
                var i = _elIndex.get(its[k]);
                if (i === undefined || _putAway[i] === (on ? 0 : 1)) continue;
                _putAway[i] = on ? 0 : 1;
                _inViewport[i] = on ? 1 : 0;
                _rectFresh[i] = _animActive[i] = 0;
                if (on) { _cameBack.add(its[k]); if (_glassIO) _glassIO.observe(its[k]); if (_glassRO) _glassRO.observe(its[k]); }
                else { _cameBack.delete(its[k]); if (_glassIO) _glassIO.unobserve(its[k]); if (_glassRO) _glassRO.unobserve(its[k]); }
            }
        }
    };

    // Walks offsetParents to compute document-relative top. offsetTop is unaffected
    // by sticky displacement (which is a paint-time effect), so this gives the
    // panel's "at-rest" position regardless of current scroll.
    function _refreshStickyDocGeom(idx, el) {
        var top = 0;
        var node = el;
        while (node) { top += node.offsetTop || 0; node = node.offsetParent; }
        _stickyNaturalDocTop[idx] = top;
        var parent = el.parentElement || document.body;
        var pTop = 0;
        var pNode = parent;
        while (pNode) { pTop += pNode.offsetTop || 0; pNode = pNode.offsetParent; }
        _stickyParentDocBottom[idx] = pTop + (parent.offsetHeight || 0);
    }

    // Style-derived statics memo: radius, z-index, sticky/fixed, sticky-ancestor
    // and tier name never change for an element's lifetime here, but deriving
    // them costs getComputedStyle calls — including an ancestor walk that paid
    // ~5 of them PER ELEMENT. At 512 registered panels that was ~2,500
    // getComputedStyle calls (~48ms) on every re-cache, which infinite-scroll
    // appends now trigger routinely. The memo drops re-cache cost to O(new
    // elements). Cleared on resize (breakpoints can change radii).
    var _elStaticMemo = new WeakMap();
    window.addEventListener('resize', function () { _elStaticMemo = new WeakMap(); }, { passive: true });

    // What holds an element in the window: 'sticky', 'fixed' or ''. Cards of one list have all their
    // ancestors in common, and each asked every one of them: 447 times for the 151 panels of a new page.
    var _held = new Map();      // for as long as one cacheElements takes
    function _heldBy(anc) {
        if (!anc || anc === document.body) return '';
        var by = _held.get(anc);
        if (by === undefined) {
            by = getComputedStyle(anc).position;
            if (by !== 'sticky' && by !== 'fixed') by = _heldBy(anc.parentElement);
            _held.set(anc, by);
        }
        return by;
    }

    function _elStatics(el) {
        var m = _elStaticMemo.get(el);
        if (m) return m;
        var style = getComputedStyle(el);
        var pos = style.position;
        m = {
            radius: ((parseFloat(style.borderTopLeftRadius) || 0) +
                (parseFloat(style.borderTopRightRadius) || 0) +
                (parseFloat(style.borderBottomLeftRadius) || 0) +
                (parseFloat(style.borderBottomRightRadius) || 0)) * 0.25,
            z: parseFloat(style.zIndex) || 0,
            sticky: pos === 'sticky' ? 1 : 0,
            fixed: pos === 'fixed' ? 1 : 0,
            stickyTop: pos === 'sticky' ? (parseFloat(style.top) || 0) : 0,
            stickyAnc: 0,
            tierName: getTierName(el)
        };
        // Ancestor position detection — static children of sticky parents need
        // the stuck-offset compensation (see collectPanels), and static children
        // of FIXED parents (captures select-bar buttons) are viewport-anchored:
        // without inheriting the fixed flag they get doc-space coordinates
        // (rect.top + scrollY) and render as glass pinned mid-document.
        if (!m.sticky && !m.fixed) {
            var held = _heldBy(el.parentElement);
            if (held === 'sticky') m.stickyAnc = 1;
            else if (held === 'fixed') m.fixed = 1;
        }
        _elStaticMemo.set(el, m);
        return m;
    }

    function cacheElements() {
        _anyAnimating = true;         // DOM changed — stay awake until collectPanels confirms idle
        wakeFrames();
        _layoutDirty = false;
        _rectValid = false;           // invalidate rect cache on layout change
        _rectFresh.fill(0);           // every panel must be re-read before first render
        _cachedEls = [];
        _cachedTierValues = [];
        _cachedLight = [];
        _fullyOpaque.fill(0);
        _cachedAnimAncestor = [];
        if (_glassIO) _glassIO.disconnect();
        if (_glassRO) _glassRO.disconnect();
        _elIndex.clear();
        _ancestorToIdx.clear();
        _cameBack.clear();
        // Default to visible so cold-start first frame renders all panels before
        // IO callback fires. IO will downgrade offscreen panels to 0 shortly after.
        _inViewport.fill(1);
        _animActive.fill(0);
        _stillFor.fill(0);
        if (_isMobile) { panelCount = 0; return; }
        if (!_mainEl) _mainEl = document.querySelector('main');

        // Over MAX_CACHED (deep infinite scroll), keep the candidates nearest
        // the viewport instead of the first 512 in document order — otherwise
        // every row/card below ~page 9 silently renders without glass.
        var _liquidChrome = document.documentElement.classList.contains('liquid-glass');
        var els = core.selectCacheWindow(document.querySelectorAll(GLASS_SEL), MAX_CACHED);
        for (var i = 0; i < els.length && _cachedEls.length < MAX_CACHED; i++) {
            var el = els[i];
            var closestArt = el.closest('article');
            if (closestArt && el !== closestArt && el.matches('select, input, textarea') && !el.closest('.tracking-form')) continue;
            // aria-hidden subtrees are invisible-but-laid-out UI (e.g. the closed
            // captures select bar) — drawing glass for them produces orphan pills.
            if (el.closest('[aria-hidden="true"]')) continue;
            // Liquid Glass chrome (liquid.js) owns this element's material via a DOM
            // backdrop refraction filter — drawing GPU glass under it would double it.
            // Controls *inside* a liquid bar/panel are skipped too: no glass on glass
            // (they'd render as canvas pills seen blurred through the parent's lens);
            // liquid.css gives them a flat tinted fill instead.
            if (_liquidChrome && el.closest('[data-liquid]')) continue;
            var idx = _cachedEls.length;
            // Style-derived statics come from the per-element memo (see
            // _elStatics) — only elements never seen before pay getComputedStyle.
            var st = _elStatics(el);
            _cachedRadius[idx] = st.radius;
            _cachedTierValues[idx] = getTierValues(st.tierName);
            _cachedZIndex[idx] = st.z;
            _cachedLight[idx] = lights.of(el);
            _cachedSticky[idx] = st.sticky;
            _cachedFixed[idx] = st.fixed;
            if (st.sticky) {
                _stickyTopOffset[idx] = st.stickyTop;
                _refreshStickyDocGeom(idx, el);
            }
            _cachedStickyAnc[idx] = st.stickyAnc;
            var cl = el.classList;
            _cachedHasAnim[idx] = (cl.contains('anim-blur-rise') || cl.contains('anim-drop') ||
                cl.contains('anim-pop') || cl.contains('anim-blur-scale') ||
                cl.contains('anim-slide-blur') || cl.contains('anim-grow')) ? 1 : 0;
            _cachedAnimIn[idx] = cl.contains('animate-in') ? 1 : 0;
            _cachedAnimAncestor[idx] = _cachedHasAnim[idx] ? null
                : el.parentElement && el.parentElement.closest('.anim-blur-rise,.anim-drop,.anim-pop,.anim-blur-scale,.anim-slide-blur,.anim-grow');
            _ancestorIn[idx] = _cachedAnimAncestor[idx] && _cachedAnimAncestor[idx].classList.contains('animate-in') ? 1 : 0;
            _cachedInMain[idx] = (_mainEl && _mainEl.contains(el)) ? 1 : 0;
            _cachedEls.push(el);
            _elIndex.set(el, idx);
            if (_cachedAnimAncestor[idx]) {
                var anc = _cachedAnimAncestor[idx];
                var alist = _ancestorToIdx.get(anc);
                if (!alist) { alist = []; _ancestorToIdx.set(anc, alist); }
                alist.push(idx);
            }
            _putAway[idx] = el.closest('.put-away') ? 1 : 0;
            if (_putAway[idx]) { _inViewport[idx] = 0; continue; }
            if (_glassIO) _glassIO.observe(el);
            if (_glassRO) _glassRO.observe(el);
        }
        _held.clear();
        // Observe layout container(s) too: catches content that appears/disappears
        // BETWEEN glass panels (e.g. sync-progress text span filling in during a
        // running sync). No glass panel resizes, but its siblings shift — only a
        // container-height change reveals that. Prefer <main>; fall back to body.
        if (_glassRO) {
            var _layoutRoot = _mainEl || document.body;
            if (_layoutRoot) _glassRO.observe(_layoutRoot);
        }
        // Cold start: CSS animations can begin before this module evaluates, so
        // animationstart events were missed. Seed per-panel _animActive from
        // currently-running animations; animationend events drain it naturally.
        if (document.getAnimations) {
            try {
                var running = document.getAnimations();
                for (var ga = 0; ga < running.length; ga++) {
                    var anim = running[ga];
                    var ps = anim.playState;
                    if (ps !== 'running' && ps !== 'pending') continue;
                    var eff = anim.effect;
                    var tgt = eff && eff.target;
                    if (!tgt) continue;
                    var ti = _elIndex.get(tgt);
                    if (ti !== undefined) {
                        _animActive[ti] = 1;
                        _fullyOpaque[ti] = 0;
                    }
                    var alist2 = _ancestorToIdx.get(tgt);
                    if (alist2) {
                        for (var aj = 0; aj < alist2.length; aj++) {
                            _animActive[alist2[aj]] = 1;
                            _fullyOpaque[alist2[aj]] = 0;
                        }
                    }
                }
            } catch (e) { /* ignore */ }
        }
        // What script moves goes on moving: it stood still from here on, while its element went on.
        _jsMoving.forEach(function (el) { _markAnim(el, 1); });
    }

    // Temp arrays for z-sorted panel collection
    var _sortIndices = new Int32Array(MAX_PANELS);
    var _sortZ = new Float32Array(MAX_PANELS);
    // Temp storage for unsorted panel data before packing into GPU buffer
    var _sortRects = new Float32Array(MAX_PANELS * 4);
    var _sortExtra = new Float32Array(MAX_PANELS * 4);
    var _sortOR = new Float32Array(MAX_PANELS * 2);
    var _sortLight = new Float32Array(MAX_PANELS * 4);
    // scrollMul per visible panel — 1.0 for stable (rect.y stored as docTop, shader
    // subtracts scrollY each frame), 0.0 for animating/sticky/fixed/exit (rect.y is
    // viewport-relative). Lets stable panels' buffer entries be scroll-invariant.
    var _sortMul = new Float32Array(MAX_PANELS);
    var _sortBlur = new Float32Array(MAX_PANELS); // per-panel tier blur LOD → PanelData slot 11

    // Per-frame opacity cache. When N glass panels share the same animTarget (e.g.
    // children of one animated parent during entrance), each previously paid its own
    // getComputedStyle().opacity — N forced style recalcs on the same node per frame.
    // Map<HTMLElement, number>; reused across frames, cleared each collectPanels call.
    var _opacityCache = new Map();

    function collectPanels(curScrollY) {
        // Six non-frame() call sites (initial render, visibilitychange, prewarmGlassPanels
        // in both renderers) invoke this bare. Without a default, curScrollY is undefined
        // and `rTop + undefined = NaN` poisons _rectDocTop — next frame reads back NaN,
        // which survives the viewport cull (all NaN comparisons are false) and uploads
        // to the GPU as garbage rect coords.
        if (curScrollY === undefined) curScrollY = window.scrollY;
        var visCount = 0;
        _litCount = 0;
        lights.begin(_frameDt);

        var mainSlideAnimating = _mainEl && (
            _mainEl.classList.contains('tab-exit-forward') ||
            _mainEl.classList.contains('tab-exit-back') ||
            _mainEl.classList.contains('tab-switch-forward') ||
            _mainEl.classList.contains('tab-switch-back'));
        // Going, or coming back as it was left (nav.js _restoreMain).
        var mainFadeExiting = _mainEl && !mainSlideAnimating && _mainEl.style.opacity !== '';
        // "Exiting" here means any main-level animation where child panel rects need
        // fresh per-frame reads (main is transforming, so children's visual position moves).
        var mainExiting = mainSlideAnimating || mainFadeExiting;
        // Tab-exit is a pure transform animation — opacity stays 1.0 throughout.
        // Only call getComputedStyle for fade-exit (opacity transition) so we don't
        // pay a forced style recalculation on every frame during the common directional
        // tab switch (which accounts for the vast majority of SPA navigations).
        var mainOpacity = mainFadeExiting ? parseFloat(getComputedStyle(_mainEl).opacity) : 1.0;

        _drawnNow.fill(0);

        // Rect cache: reuse cached document-relative rects when only scroll changed.
        // Global freshRead only for main-element fade/slide or cache invalidation.
        // Per-panel animation tracking (_animActive) handles entrance cascades, and
        // _rectFresh[i]=0 invalidation covers spawns, IO-driven visibility changes,
        // and ancestor-anim fallbacks — so no periodic safety-net re-read is needed.
        var freshRead = !_rectValid || mainExiting;

        // Reset the per-frame opacity cache. .clear() retains the underlying hash
        // table so we don't churn allocations every frame.
        _opacityCache.clear();

        for (var i = 0; i < _cachedEls.length; i++) {
            if (visCount >= MAX_PANELS) break;
            if (_putAway[i]) continue;
            // Out of sight, says the observer: nothing more is asked of it. (Whether it has come in was asked of each of up
            // to 512 first; it is found out when it is in sight.) A sticky one's place changes between its reports.
            if (!_inViewport[i] && !_cachedSticky[i]) continue;
            if (_cachedHasAnim[i]) {
                var hasAnimIn = _cachedEls[i].classList.contains('animate-in');
                if (!_cachedAnimIn[i]) {
                    // Not yet revealed — skip until animate-in appears
                    if (hasAnimIn) {
                        _cachedAnimIn[i] = 1; _fullyOpaque[i] = 0;
                        // CSS animation is about to run but `animationstart` fires async
                        // (next frame). Mark active + invalidate rect NOW so every frame of
                        // the entrance keyframes re-reads the moving rect. Without this,
                        // subsequent frames read stale cache until animationstart lands,
                        // producing the spawn-snap.
                        _animActive[i] = 1; _stillFor[i] = 0; _rectFresh[i] = 0; _anyAnimating = true;
                    } else continue;
                } else if (!hasAnimIn) {
                    // animate-in was revealed and is now gone. Two cases:
                    //   1) Page-exit (tab switch): animate-in actually stays — exit rule fades
                    //      the element via CSS. We don't reach this branch (hasAnimIn=true).
                    //   2) Class-removal (e.g. _resetAnimations on library view toggle): the
                    //      class is physically gone. We must reset _cachedAnimIn[i] to 0 so
                    //      the next animate-in re-add is detected as a 0→1 transition above
                    //      and re-arms _animActive + _rectFresh for per-frame rect reads.
                    //      Without the reset, the panel stays parked at the start-of-entrance
                    //      rect through the entire re-entrance — visible as "stuck glass" while
                    //      CSS animates fine.
                    _fullyOpaque[i] = 0;
                    _cachedAnimIn[i] = 0;
                    // And it has moved: down to where its entrance starts.
                    _animActive[i] = 1; _stillFor[i] = 0; _rectFresh[i] = 0;
                }
            }
            if (_cachedAnimAncestor[i]) {
                var ancHasAnimIn = _cachedAnimAncestor[i].classList.contains('animate-in');
                if (!ancHasAnimIn) { _ancestorIn[i] = 0; continue; }
                // Ancestor just revealed — same async-animationstart race as above.
                // Mark child panel active so its rect is re-read every frame while
                // the ancestor's entrance keyframes play.
                if (!_ancestorIn[i]) { _ancestorIn[i] = 1; _animActive[i] = 1; _stillFor[i] = 0; _rectFresh[i] = 0; _anyAnimating = true; }
            }
            // Skip main children only when fully invisible (opacity ≈ 0)
            if (mainExiting && _cachedInMain[i] && mainOpacity < 0.01) continue;

            // Exiting elements (e.g. toast dismiss): read computed opacity so glass fades with CSS transition
            var isExiting = _cachedEls[i].classList.contains('exit');

            // Use cached rects when scroll-only; always re-read for fresh frames or animating panels.
            // Fixed panels keep the same viewport rect across scroll, so their cached
            // viewport-space top can be reused until some other invalidation lands.
            // Sticky panels: refresh doc geometry on layout-dirty, then derive viewport-top
            // arithmetically each frame (no per-frame getBoundingClientRect).
            var rLeft, rTop, rWidth, rHeight;
            var stickyArith = _cachedSticky[i] && !_animActive[i] && !isExiting && !freshRead;
            // PERF NOTE (measured 2026-11-28): DevTools' "Forced reflow" insight pins
            // ~490ms on this getBoundingClientRect across two tab switches. That is
            // misattribution, not waste: this is merely the *first* reader in each
            // frame of style/layout the browser computes before paint anyway (CSS
            // entrance keyframes + count-up text dirty style every frame). A controlled
            // A/B over the same 3.6s window with the glass loop paused: Layout 158 vs
            // 170ms (no change), style 625 vs 538ms (+87ms ≈ 0.4ms/frame, transitions
            // only). Don't "fix" this by having the renderer re-implement CSS motion
            // in JS — there's <0.5ms/frame to win and a lot of correctness to lose.
            if (!stickyArith && (freshRead || isExiting || _animActive[i] || _cachedStickyAnc[i] || !_rectFresh[i])) {
                var rect = _cachedEls[i]._glassRect || _cachedEls[i].getBoundingClientRect();
                rLeft = rect.left; rTop = rect.top; rWidth = rect.width; rHeight = rect.height;
                // Normal flow + sticky panels cache doc-relative top so scroll-only frames
                // can derive viewport top cheaply. Fixed panels cache viewport top directly.
                // curScrollY here is live window.scrollY (read at top of render path) so
                // it's frame-consistent with rect.top above — no cache pollution.
                var docTop = _cachedFixed[i] ? rTop : (rTop + curScrollY);
                if (_animActive[i]) {
                    // A pixel up or down is the scroll's own rounding.
                    var still = _rectFresh[i] && Math.abs(rLeft - _rectLeft[i]) < 0.05 && Math.abs(docTop - _rectDocTop[i]) < 1 &&
                        Math.abs(rWidth - _rectWidth[i]) < 0.05 && Math.abs(rHeight - _rectHeight[i]) < 0.05;
                    if (!still) _stillFor[i] = 0;
                    else if (++_stillFor[i] >= STILL_FRAMES) {
                        _stillFor[i] = 0;
                        if (_atRest(_cachedEls[i])) _animActive[i] = 0;
                    }
                }
                _rectLeft[i]   = rLeft;
                _rectDocTop[i] = docTop;
                _rectWidth[i]  = rWidth;
                _rectHeight[i] = rHeight;
                _rectFresh[i]  = 1;   // time-consistent rect/scrollY pair now cached
            } else if (stickyArith) {
                // Refresh sticky doc geometry once after layout-dirty (also primes width/height/left).
                if (!_rectFresh[i]) {
                    _refreshStickyDocGeom(i, _cachedEls[i]);
                    var sRect = _cachedEls[i].getBoundingClientRect();
                    _rectLeft[i]   = sRect.left;
                    _rectWidth[i]  = sRect.width;
                    _rectHeight[i] = sRect.height;
                    _rectFresh[i]  = 1;
                }
                rLeft   = _rectLeft[i];
                rWidth  = _rectWidth[i];
                rHeight = _rectHeight[i];
                // viewportTop = clamp(stickyOffset, naturalDocTop - scrollY, parentDocBottom - h - scrollY)
                var unstuckTop = _stickyNaturalDocTop[i] - curScrollY;
                var pushedTop  = _stickyParentDocBottom[i] - rHeight - curScrollY;
                var stuckTop   = _stickyTopOffset[i];
                var capped     = stuckTop < pushedTop ? stuckTop : pushedTop;
                rTop           = unstuckTop > capped ? unstuckTop : capped;
            } else {
                rLeft   = _rectLeft[i];
                rTop    = _cachedFixed[i] ? _rectDocTop[i] : (_rectDocTop[i] - curScrollY);
                rWidth  = _rectWidth[i];
                rHeight = _rectHeight[i];
            }
            if (rWidth < 10 || rHeight < 10) continue;
            // A cover past the edge of the screen still lights the page inside it.
            var margin = _cachedLight[i] ? core.LIGHT_REACH_PX : 50;
            if (rTop + rHeight < -margin || rTop > vpH + margin) continue;
            if (rLeft + rWidth < -50 || rLeft > vpW + 50) continue;

            // Stable = no per-frame rect drift on the CPU. Buffer entry stores doc-top
            // and scrollMul=1; shader subtracts uScrollY each frame. Cull/hit-test still
            // use viewport rTop locally on the CPU.
            var stable = !_cachedSticky[i] && !_cachedFixed[i] && !_animActive[i] && !isExiting && !_cachedStickyAnc[i];
            var idx4 = visCount * 4;
            _sortRects[idx4]     = rLeft;
            _sortRects[idx4 + 1] = stable ? _rectDocTop[i] : rTop;
            _sortRects[idx4 + 2] = rWidth;
            _sortRects[idx4 + 3] = rHeight;
            _sortMul[visCount]   = stable ? 1.0 : 0.0;

            var tv = _cachedEls[i]._glassTier || _cachedTierValues[i];
            _sortExtra[idx4]     = Math.min(_cachedEls[i]._glassRadius !== undefined ? _cachedEls[i]._glassRadius : _cachedRadius[i], rWidth * 0.5, rHeight * 0.5);
            _sortExtra[idx4 + 1] = tv.sat;
            _sortExtra[idx4 + 2] = tv.bright;
            _sortExtra[idx4 + 3] = tv.tint;
            _sortBlur[visCount]  = tv.blur;

            _drawnNow[i] = 1;
            var animTarget = isExiting ? _cachedEls[i]
                : (_cachedHasAnim[i] ? _cachedEls[i] : _cachedAnimAncestor[i]);
            var or2 = visCount * 2;
            if (isExiting) {
                // Always read opacity during exit — element is fading out
                _fullyOpaque[i] = 0;
                // Exit elements are unique targets per panel (the panel itself), so
                // cache here is functionally a passthrough but keeps the lookup path
                // uniform — no extra cost.
                var exitEl = _cachedEls[i];
                var cachedExit = _opacityCache.get(exitEl);
                if (cachedExit === undefined) {
                    cachedExit = parseFloat(getComputedStyle(exitEl).opacity);
                    _opacityCache.set(exitEl, cachedExit);
                }
                _sortOR[or2] = cachedExit;
            } else if (animTarget && !_fullyOpaque[i]) {
                // Cached read: when N panels share an animation ancestor (entrance
                // cascade in a captures-game-group, dashboard region, etc.), the
                // first panel pays the gCS cost and the remaining N-1 panels reuse
                // the parsed value. On idle frames _fullyOpaque[i] is 1 and we never
                // enter this branch, so steady-state cost is unchanged.
                var cached = _opacityCache.get(animTarget);
                if (cached === undefined) {
                    cached = parseFloat(getComputedStyle(animTarget).opacity);
                    _opacityCache.set(animTarget, cached);
                }
                _sortOR[or2] = cached;
                // Not one that has begun to leave: it is as good as whole in its first frame, and its glass stayed
                // behind, empty, when a view made way for another (animations.js leaveView).
                if (cached >= 0.99 && !animTarget.classList.contains('leaving')) _fullyOpaque[i] = 1;
            } else {
                _sortOR[or2] = 1.0;
            }
            // Its glass alone, while something stands in for it (pour.js).
            if (_cachedEls[i]._glassFade !== undefined) _sortOR[or2] *= _cachedEls[i]._glassFade;
            // Apply main's exit opacity so glass fades with page transition
            if (mainExiting && _cachedInMain[i]) {
                _sortOR[or2] *= mainOpacity;
                _fullyOpaque[i] = 0;
            }
            var lamp = _cachedLight[i], glow = lamp ? lights.step(lamp, _frameDt) : 0;
            var box = glow > 0.004 ? lights.box(lamp, rWidth / rHeight) : null;
            _sortOR[or2 + 1] = box ? lamp.layer + 1 + Math.min(glow, 1) * lightKit.GLOW_MAX : 0;
            _sortLight[idx4]     = box ? box[0] * rWidth : 0;
            _sortLight[idx4 + 1] = box ? box[1] * rHeight : 0;
            _sortLight[idx4 + 2] = box ? box[2] * rWidth : 0;
            _sortLight[idx4 + 3] = box ? box[3] * rHeight : 0;
            if (box) {
                _litCount++;
                lights.place(lamp, rLeft + rWidth * (0.5 + box[0]), rTop + rHeight * (0.5 + box[1]), rWidth * box[2], rHeight * box[3]);
            }

            _sortZ[visCount] = _cachedZIndex[i];
            _sortIndices[visCount] = visCount;
            visCount++;
        }

        // Mark rect cache valid after a full read
        if (freshRead) _rectValid = true;

        // Z-sort (painter's algorithm)
        var needsSort = false;
        for (var zi = 0; zi < visCount; zi++) {
            if (_sortZ[zi] !== 0) { needsSort = true; break; }
        }

        panelCount = visCount;
        // Cells beyond the previous upload boundary hold stale data that
        // was never on the GPU. Conditional-compare would falsely register them as
        // unchanged. Force-upload whenever panelCount grows.
        if (panelCount > _lastBuffPanelCount) _buffDirty = true;

        // Pack into storage buffer format: rect(4) + extra(4) + opac(2) + scrollPad(2) + light(4) = 16 floats.
        // CONTRACT: keep the cell list below in sync across BOTH branches here
        // (sorted + unsorted pack). Also update PANEL_STRIDE,
        // the WGSL PanelData struct, and panelStorageBuf size if cell count changes.
        if (needsSort) {
            for (var a = 1; a < visCount; a++) {
                var keyIdx = _sortIndices[a];
                var keyZ = _sortZ[keyIdx];
                var b = a - 1;
                while (b >= 0 && _sortZ[_sortIndices[b]] > keyZ) {
                    _sortIndices[b + 1] = _sortIndices[b];
                    b--;
                }
                _sortIndices[b + 1] = keyIdx;
            }
            // Conditional writes — only overwrite a cell if its new value
            // differs from the existing one (which mirrors the GPU's current contents).
            // Any miss flips _buffDirty=true; render() uploads only if dirty.
            for (var s = 0; s < visCount; s++) {
                var si = _sortIndices[s];
                var dOff = s * PANEL_STRIDE;
                var s4 = si * 4, s2 = si * 2;
                var nv;
                nv = _sortRects[s4];      if (panelStorageData[dOff]      !== nv) { panelStorageData[dOff]      = nv; _buffDirty = true; }
                nv = _sortRects[s4 + 1];  if (panelStorageData[dOff + 1]  !== nv) { panelStorageData[dOff + 1]  = nv; _buffDirty = true; }
                nv = _sortRects[s4 + 2];  if (panelStorageData[dOff + 2]  !== nv) { panelStorageData[dOff + 2]  = nv; _buffDirty = true; }
                nv = _sortRects[s4 + 3];  if (panelStorageData[dOff + 3]  !== nv) { panelStorageData[dOff + 3]  = nv; _buffDirty = true; }
                nv = _sortExtra[s4];      if (panelStorageData[dOff + 4]  !== nv) { panelStorageData[dOff + 4]  = nv; _buffDirty = true; }
                nv = _sortExtra[s4 + 1];  if (panelStorageData[dOff + 5]  !== nv) { panelStorageData[dOff + 5]  = nv; _buffDirty = true; }
                nv = _sortExtra[s4 + 2];  if (panelStorageData[dOff + 6]  !== nv) { panelStorageData[dOff + 6]  = nv; _buffDirty = true; }
                nv = _sortExtra[s4 + 3];  if (panelStorageData[dOff + 7]  !== nv) { panelStorageData[dOff + 7]  = nv; _buffDirty = true; }
                nv = _sortOR[s2];         if (panelStorageData[dOff + 8]  !== nv) { panelStorageData[dOff + 8]  = nv; _buffDirty = true; }
                nv = _sortOR[s2 + 1];     if (panelStorageData[dOff + 9]  !== nv) { panelStorageData[dOff + 9]  = nv; _buffDirty = true; }
                nv = _sortMul[si];        if (panelStorageData[dOff + 10] !== nv) { panelStorageData[dOff + 10] = nv; _buffDirty = true; }
                nv = _sortBlur[si];       if (panelStorageData[dOff + 11] !== nv) { panelStorageData[dOff + 11] = nv; _buffDirty = true; }
                for (var lk = 0; lk < 4; lk++) { nv = _sortLight[s4 + lk]; if (panelStorageData[dOff + 12 + lk] !== nv) { panelStorageData[dOff + 12 + lk] = nv; _buffDirty = true; } }
            }
        } else {
            for (var p = 0; p < visCount; p++) {
                var pOff = p * PANEL_STRIDE;
                var p4 = p * 4, p2 = p * 2;
                var nv2;
                nv2 = _sortRects[p4];      if (panelStorageData[pOff]      !== nv2) { panelStorageData[pOff]      = nv2; _buffDirty = true; }
                nv2 = _sortRects[p4 + 1];  if (panelStorageData[pOff + 1]  !== nv2) { panelStorageData[pOff + 1]  = nv2; _buffDirty = true; }
                nv2 = _sortRects[p4 + 2];  if (panelStorageData[pOff + 2]  !== nv2) { panelStorageData[pOff + 2]  = nv2; _buffDirty = true; }
                nv2 = _sortRects[p4 + 3];  if (panelStorageData[pOff + 3]  !== nv2) { panelStorageData[pOff + 3]  = nv2; _buffDirty = true; }
                nv2 = _sortExtra[p4];      if (panelStorageData[pOff + 4]  !== nv2) { panelStorageData[pOff + 4]  = nv2; _buffDirty = true; }
                nv2 = _sortExtra[p4 + 1];  if (panelStorageData[pOff + 5]  !== nv2) { panelStorageData[pOff + 5]  = nv2; _buffDirty = true; }
                nv2 = _sortExtra[p4 + 2];  if (panelStorageData[pOff + 6]  !== nv2) { panelStorageData[pOff + 6]  = nv2; _buffDirty = true; }
                nv2 = _sortExtra[p4 + 3];  if (panelStorageData[pOff + 7]  !== nv2) { panelStorageData[pOff + 7]  = nv2; _buffDirty = true; }
                nv2 = _sortOR[p2];         if (panelStorageData[pOff + 8]  !== nv2) { panelStorageData[pOff + 8]  = nv2; _buffDirty = true; }
                nv2 = _sortOR[p2 + 1];     if (panelStorageData[pOff + 9]  !== nv2) { panelStorageData[pOff + 9]  = nv2; _buffDirty = true; }
                nv2 = _sortMul[p];         if (panelStorageData[pOff + 10] !== nv2) { panelStorageData[pOff + 10] = nv2; _buffDirty = true; }
                nv2 = _sortBlur[p];        if (panelStorageData[pOff + 11] !== nv2) { panelStorageData[pOff + 11] = nv2; _buffDirty = true; }
                for (var lj = 0; lj < 4; lj++) { nv2 = _sortLight[p4 + lj]; if (panelStorageData[pOff + 12 + lj] !== nv2) { panelStorageData[pOff + 12 + lj] = nv2; _buffDirty = true; } }
            }
        }
    }

    // ====================================================================
    // Render pipeline
    // ====================================================================
    var FLOW_INTERVAL_MS = 1000 / 30, INK_INTERVAL_MS = 1000 / 60;
    var _lastFlowAt = -1e9;
    var _pausedFrames = 0;
    var _lastRenderScrollY = 0;

    // How long the graphics card takes, for measuring only. In the console:
    //   localStorage.setItem('gpu-times', '1')    then reload, and use the page
    //   gpuTimes()                                the average and the worst since the last time, ms
    // Chrome rounds to 0.1 ms, so passes that belong together are timed together. A card with little to
    // do runs slower: compare the same scroll with the same scroll, and nothing with a page at rest.
    var GROUPS = ['background', 'light', 'screen', 'pointer'];
    var timer = timed ? gpuTimer() : null;
    function gpuTimer() {
        var set = device.createQuerySet({ type: 'timestamp', count: GROUPS.length * 2 });
        var stamps = device.createBuffer({ size: GROUPS.length * 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
        // Two a frame when the glass and the pointer's canvas are both drawn, and they come back some frames later.
        var free = [0, 1, 2, 3, 4, 5].map(function () { return device.createBuffer({ size: GROUPS.length * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }); });
        var sums, since, drew = [], out = null;
        function reset() { sums = GROUPS.map(function () { return { n: 0, ms: 0, worst: 0 }; }); since = performance.now(); }
        reset();
        window.gpuTimes = function () {
            var said = {}, s = (performance.now() - since) / 1000;
            GROUPS.forEach(function (name, i) {
                var g = sums[i];
                said[name] = { 'average ms': g.n ? +(g.ms / g.n).toFixed(3) : 0, 'worst ms': +g.worst.toFixed(1), 'times a second': +(g.n / s).toFixed(1) };
            });
            reset();
            if (console.table) console.table(said);
            return said;
        };
        return {
            begin: function () { out = free.pop() || null; drew.length = 0; },
            // For a pass's timestampWrites. A group of several passes: from the first's start to the last's end.
            pass: function (name, first, last) {
                if (!out) return undefined;
                var i = GROUPS.indexOf(name), at = { querySet: set };
                if (first) at.beginningOfPassWriteIndex = i * 2;
                if (last) { at.endOfPassWriteIndex = i * 2 + 1; drew.push(i); }
                return first || last ? at : undefined;
            },
            copy: function (encoder) {
                if (!out) return;
                encoder.resolveQuerySet(set, 0, GROUPS.length * 2, stamps, 0);
                encoder.copyBufferToBuffer(stamps, 0, out, 0, GROUPS.length * 16);
            },
            read: function () {
                if (!out) return;
                var buf = out, groups = drew.slice();
                buf.mapAsync(GPUMapMode.READ).then(function () {
                    var t = new BigInt64Array(buf.getMappedRange());
                    groups.forEach(function (i) {
                        var ms = Number(t[i * 2 + 1] - t[i * 2]) / 1e6;
                        if (ms < 0) return;         // the card's clock started over
                        sums[i].n++; sums[i].ms += ms; sums[i].worst = Math.max(sums[i].worst, ms);
                    });
                    buf.unmap();
                    free.push(buf);
                }, function () { /* the device is gone */ });
            }
        };
    }

    // Drawn last: the numbers the shaders got, and what else decides the picture.
    var _drawnUniforms = new Float32Array(12), _drawnPanels = -1, _drawnHidden = false;

    // Everything the last pass reads. True if any of it is not as it was drawn last.
    function setGlassUniforms(frameScrollY, lightOn) {
        glassUniformData[0] = vpW;
        glassUniformData[1] = vpH;
        glassUniformData[2] = frameScrollY;   // VS subtracts scrollY * scrollMul
        glassUniformData[3] = lightOn ? 1 : 0;
        glassUniformData[4] = _calm;
        glassUniformData[5] = touch.lift;
        glassUniformData[8] = touch.on ? touch.x : 0;       // moved without a flare: nothing new here
        glassUniformData[9] = touch.on ? touch.y : 0;
        glassUniformData[10] = touch.on;
        glassUniformData[11] = touch.on ? touch.reach : 0;
        var news = _buffDirty || _coversNew || panelCount !== _drawnPanels || _glassPaused !== _drawnHidden ||
            lightOn !== _fieldShown || lightOn && _fieldDirty;
        for (var u = 0; u < 12; u++) if (glassUniformData[u] !== _drawnUniforms[u]) news = true;
        return news;
    }

    function render(doAurora, frameScrollY) {
        var lightOn = _litCount > 0 && fieldPipeline !== null;
        // The same picture again: one frame in seven, while something moved that has no glass here (a topbar
        // button under the pointer). A new one costs more than itself: Chrome does all the glass above it again.
        if (!setGlassUniforms(frameScrollY, lightOn) && !doAurora) return;
        var canvasTexture;
        try {
            canvasTexture = ctx.getCurrentTexture();
        } catch (e) {
            return; // Canvas lost / swap chain not ready — skip frame
        }
        var canvasView = canvasTexture.createView();

        var encoder = device.createCommandEncoder({ label: 'frame' });
        if (timer) timer.begin();

        // Pass 1+2: Aurora + Blur (every 2nd frame, controlled by frame())
        if (doAurora) {
            auroraUniformData[0] = vpW / Math.max(vpH, 1);
            auroraUniformData[1] = _flowTime;
            auroraUniformData[2] = _flowOffset;
            auroraUniformData[3] = _flowMix * _flowMix * (3 - 2 * _flowMix);
            // The strongest covers in the background, in viewport heights.
            var inks = lights.inks;
            if (inks.length > flow.INKS) inks.sort(function (a, b) { return b.up - a.up; });
            for (var ik = 0; ik < flow.INKS; ik++) {
                var ink = inks[ik], io = 4 + ik * 8;
                auroraUniformData[io + 5] = ink ? ink.up : 0;
                if (!ink) continue;
                auroraUniformData[io] = ink.x / vpH; auroraUniformData[io + 1] = ink.y / vpH;
                auroraUniformData[io + 2] = ink.hw / vpH; auroraUniformData[io + 3] = ink.hh / vpH;
                auroraUniformData[io + 4] = ink.layer;
            }
            device.queue.writeBuffer(auroraUniformBuf, 0, auroraUniformData);

            // Pass 1: the folds at half size, then brought up to the page texture.
            var steps = [[viewFlow, auroraPipeline, auroraBindGroup, 'flow'], [viewAurora, upscalePipeline, upscaleBindGroup, 'flow-up']];
            for (var fs = 0; fs < 2; fs++) {
                var flowPass = encoder.beginRenderPass({
                    label: steps[fs][3],
                    timestampWrites: timer ? timer.pass('background', fs === 0, false) : undefined,
                    colorAttachments: [{
                        view: steps[fs][0],
                        loadOp: 'clear',
                        storeOp: 'store',
                        clearValue: { r: 0, g: 0, b: 0, a: 1 }
                    }]
                });
                flowPass.setPipeline(steps[fs][1]);
                flowPass.setBindGroup(0, steps[fs][2]);
                flowPass.draw(4);
                flowPass.end();
            }

            // Pass 2: Adaptive Gaussian blur pyramid. blurSteps is the pre-built
            // ordered list: level-0 H/V over the aurora, then per level a box
            // downsample + Gaussian H/V. Each step renders one fullscreen quad into
            // its destination mip; uniforms are baked at resize.
            for (var bs = 0; bs < blurSteps.length; bs++) {
                var step = blurSteps[bs];
                var blurPass = encoder.beginRenderPass({
                    label: 'blur-step ' + bs,
                    timestampWrites: timer ? timer.pass('background', false, bs === blurSteps.length - 1) : undefined,
                    colorAttachments: [{
                        view: step.dstView,
                        loadOp: 'clear',
                        storeOp: 'store',
                        clearValue: { r: 0, g: 0, b: 0, a: 1 }
                    }]
                });
                blurPass.setPipeline(gaussPipeline);
                blurPass.setBindGroup(0, step.bindGroup);
                blurPass.draw(4);
                blurPass.end();
            }
        }

        // Glass uniforms + panel storage for this frame's scroll and positions.
        if (panelCount > 0) {
            device.queue.writeBuffer(glassUniformBuf, 0, glassUniformData);
            if (_buffDirty) {
                device.queue.writeBuffer(panelStorageBuf, 0,
                    panelStorageData, 0, panelCount * PANEL_STRIDE);
                _lastBuffPanelCount = panelCount;
                _buffDirty = false;
                _fieldDirty = true;
            }
        }

        // The covers' light, a sixth of the size: redrawn when a lit card moved or changed.
        if (lightOn && (_fieldDirty || _coversNew || !_fieldShown || frameScrollY !== _fieldScrollY)) {
            var fieldPass = encoder.beginRenderPass({
                label: 'light',
                timestampWrites: timer ? timer.pass('light', true, true) : undefined,
                colorAttachments: [{ view: viewField, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }]
            });
            fieldPass.setPipeline(fieldPipeline);
            fieldPass.setBindGroup(0, fieldBindGroup);
            fieldPass.draw(4, panelCount);
            fieldPass.end();
            _fieldDirty = false;
            _fieldScrollY = frameScrollY;
        }
        _fieldShown = lightOn;

        // Pass 3: Composite → screen
        // 3a: Blit aurora
        var compositePass = encoder.beginRenderPass({
            label: 'composite',
            timestampWrites: timer ? timer.pass('screen', true, true) : undefined,
            colorAttachments: [{
                view: canvasView,
                loadOp: 'clear',
                storeOp: 'store',
                clearValue: { r: 0, g: 0, b: 0, a: 1 }
            }],
            depthStencilAttachment: { view: viewDepth, depthLoadOp: 'clear', depthStoreOp: 'discard', depthClearValue: 0 }
        });
        // Not while a page is being swapped: its cards may be gone from under their glass.
        if (lightOn && !_glassPaused) {
            compositePass.setPipeline(hiddenPipeline);
            compositePass.setBindGroup(0, glassBindGroup);
            compositePass.draw(4, panelCount);
        }
        compositePass.setPipeline(lightOn ? blitLitPipeline : blitPipeline);
        compositePass.setBindGroup(0, lightOn ? blitLitBindGroup : blitBindGroup);
        compositePass.draw(4);

        // 3b: Glass panels (instanced) — uniforms + storage already uploaded above.
        if (panelCount > 0) {
            compositePass.setPipeline(glassPipeline);
            compositePass.setBindGroup(0, glassBindGroup);
            compositePass.draw(4, panelCount);
        }

        compositePass.end();

        if (timer) timer.copy(encoder);
        device.queue.submit([encoder.finish()]);
        if (timer) timer.read();
        _drawnUniforms.set(glassUniformData);
        _spotStale = true;      // the glass it lies on is not as it was
        _drawnPanels = panelCount;
        _drawnHidden = _glassPaused;
        _coversNew = false;
        if (doAurora) _inksMoved = false;
    }

    // The light you point with, after all else of a frame: the panels are where they were just drawn.
    var _spotShown = false, _spotStale = true, _spotLeft = -1, _spotTop = -1;
    var _spotLast = new Float32Array(20);
    function drawSpot(scrollY) {
        if (_lost || _glassPaused || !spotPipeline) return;      // paused: it holds still with the glass
        var on = touch.point > 0 && panelCount > 0;
        if (on !== _spotShown) {
            _spotShown = on;
            spotCanvas.style.visibility = on ? 'visible' : 'hidden';
        }
        if (!on) return;
        var dpr = vpW ? canvas.width / vpW : 1, side = Math.round(SPOT_PX * dpr), size = side / dpr;
        if (spotCanvas.width !== side) {
            spotCanvas.width = spotCanvas.height = side;
            spotCanvas.style.width = spotCanvas.style.height = size + 'px';
            _spotLeft = -1;
        }
        // It goes in strides, the light moves within it: a new place is work for the page. And on whole
        // pixels of the screen, or its fine lines go soft.
        var left = Math.round((Math.round(touch.x / SPOT_STRIDE) * SPOT_STRIDE - size / 2) * dpr) / dpr;
        var top = Math.round((Math.round(touch.y / SPOT_STRIDE) * SPOT_STRIDE - size / 2) * dpr) / dpr;
        var u = spotUniformData, same = !_spotStale;
        u[0] = vpW; u[1] = vpH; u[2] = scrollY; u[3] = glassUniformData[3];
        u[8] = touch.x; u[9] = touch.y; u[10] = 1; u[11] = 1;
        u[12] = touch.glowX; u[13] = touch.glowY; u[14] = touch.point; u[15] = (SPOT_PX - SPOT_STRIDE) / 2;
        u[16] = left + size / 2; u[17] = top + size / 2; u[18] = size; u[19] = dpr;
        for (var n = 0; n < 20 && same; n++) same = u[n] === _spotLast[n];
        if (same) return;
        _spotStale = false;
        _spotLast.set(u);
        device.queue.writeBuffer(spotUniformBuf, 0, u);
        var encoder = device.createCommandEncoder({ label: 'spot' });
        if (timer) timer.begin();
        var pass = encoder.beginRenderPass({
            label: 'spot',
            timestampWrites: timer ? timer.pass('pointer', true, true) : undefined,
            colorAttachments: [{ view: spotCtx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }]
        });
        pass.setPipeline(spotPipeline);
        pass.setBindGroup(0, spotBindGroup);
        pass.draw(4, panelCount);
        pass.end();
        if (timer) timer.copy(encoder);
        device.queue.submit([encoder.finish()]);
        if (timer) timer.read();
        if (left !== _spotLeft || top !== _spotTop) {
            _spotLeft = left; _spotTop = top;
            spotCanvas.style.transform = 'translate(' + left + 'px, ' + top + 'px)';
        }
    }

    // ====================================================================
    // Animation loop
    // ====================================================================
    var _prevFrameTime = 0;
    var _frameDt = 0.016;

    // ---- Ambient drift only while the user is active.
    // The aurora used to wander forever, so the canvas changed every other frame
    // even on an untouched page — and every [data-liquid] control's SVG backdrop
    // filter (liquid.js) re-ran on every one of those frames, because its
    // backdrop had changed. Measured idle on the profile page: 60 frames/s and
    // ~830ms of GPU-process time per second; with the canvas still, ~0.
    // Now the drift clock eases to a stop AURORA_AWAKE_MS after the last real
    // input (scroll, key, click, touch, navigation — not bare mouse movement),
    // the blobs settle, and the loop stops presenting frames. Input eases the
    // drift back in, so it never visibly starts or stops.
    var AURORA_AWAKE_MS = 5000, ON_BATTERY_MS = 1500;
    // Every frame it shows costs the browser some 9ms of the processor's time, whatever is drawn in it: a third of a core
    // for as long as it drifts, and somebody who scrolls and reads never let it come to rest. On battery it does so sooner.
    var _awakeFor = AURORA_AWAKE_MS;
    if (navigator.getBattery) navigator.getBattery().then(function (battery) {
        function plugged() { _awakeFor = battery.charging ? AURORA_AWAKE_MS : ON_BATTERY_MS; }
        battery.addEventListener('chargingchange', plugged);
        plugged();
    }, function () { /* not told: as if it were plugged in */ });
    // Held still while a modal overlay is open (command palette, shortcuts):
    // the page behind sits under a blurred scrim, and typing in the palette
    // would otherwise keep the aurora drifting — every drifting frame re-runs
    // the scrim's blur and the sheet's lens. Set via window.holdAurora(on).
    // Also while the first use of everything is rehearsed (rehearse.js), from the first frame.
    var _auroraHeld = document.documentElement.classList.contains('rehearsing');
    // `who`: it flows again once all have let go. The palette can be opened over a capture.
    var _holders = new Set(_auroraHeld ? ['page'] : []);
    window.holdAurora = function (on, who) {
        if (on) _holders.add(who || 'page'); else _holders.delete(who || 'page');
        _auroraHeld = _holders.size > 0;
        if (!_auroraHeld) wakeAurora();
    };
    var _lastActive = performance.now();
    var _drift = _auroraHeld ? 0 : 1;     // 0..1 multiplier on the drift clock
    function wakeAurora() { _lastActive = performance.now(); wakeFrames(); }
    ['wheel', 'keydown', 'pointerdown', 'touchstart'].forEach(function (ev) {
        window.addEventListener(ev, wakeAurora, { passive: true, capture: true });
    });
    document.addEventListener('htmx:afterSwap', wakeAurora);
    window.addEventListener('resize', wakeAurora);
    window.wakeAurora = wakeAurora;

    // Would another frame do anything? If not, the loop (_shell_main_close.html) sleeps.
    // Everything frame() acts on has to be here, and whatever sets it from outside a frame
    // has to call wakeFrames(), or the glass freezes until the next scroll or click.
    function moreFrames() {
        if (_lost) return false;
        if (_glassPaused) return _drift > 0;
        return _drift > 0 || touch.pointing || _flowMix < 1 || _flowVel !== 0 || _layoutCooldown > 0 || _resizePending ||
            _anyAnimating || _jsMoving.size > 0 || _forceFrames > 0 || _inksMoved || lights.busy || touch.busy ||
            (window.lenis ? window.lenis.scroll : window.scrollY) !== _lastRenderScrollY;
    }

    // A glow that comes or goes changes the whole window's glass, and nothing else moves: sixty times a
    // second is enough for that too (INK_INTERVAL_MS). A 144Hz screen had it all drawn 144 times.
    var _drawnAt = -1e9, _heldDt = 0;
    function glowWaits(t, scrollY) {
        return (lights.busy || _inksMoved) && t - _drawnAt < INK_INTERVAL_MS - 4 && scrollY === _lastRenderScrollY &&
            !_anyAnimating && !_jsMoving.size && !_forceFrames && !touch.busy && !_layoutDirty && _rectValid;
    }

    // What is seen of it now, for as long as this task runs: once it is shown, a canvas reads as empty (blur.js).
    window.glassPicture = function () {
        if (_lost || !glassPipeline || !vpW) return null;
        var y = window.lenis ? window.lenis.scroll : window.scrollY;
        if (!_glassPaused) { if (_layoutDirty) cacheElements(); collectPanels(y); }
        _drawnPanels = -1;      // even if nothing is new
        render(false, y);
        return canvas;
    };

    // Once a frame, after lenis.raf (_shell_main_close.html).
    function frame(t) {
        if (_lost || document.hidden) return;
        _frameDt = _prevFrameTime ? Math.min((t - _prevFrameTime) * 0.001, 0.1) : 0.016;
        _prevFrameTime = t;

        // Paused while a page is being swapped: the panels hold still where they were last
        // drawn, but the background goes on. It used to stop dead with them, for as long as
        // the new page took to arrive, and then lurch. The first paused frame stays free: it
        // is the one a click is waiting for.
        if (_glassPaused) {
            if (_pausedFrames++ > 0 && glassPipeline && _drift > 0 && t - _lastFlowAt >= FLOW_INTERVAL_MS - 4) {
                _flowScrollY = window.lenis ? window.lenis.scroll : _flowScrollY;   // the jump to the top is not scrolling
                _frameDt = Math.min((t - _lastFlowAt) * 0.001, 0.034);
                _lastFlowAt = t;
                advanceFlow(_flowScrollY);
                lights.settle(_frameDt);
                render(true, _lastRenderScrollY);
            }
            return;
        }
        _pausedFrames = 0;

        // Scrolling counts as activity (Lenis owns wheel → scroll, so read its value).
        var lenisNow = window.lenis;
        var syNow = lenisNow ? lenisNow.scroll : _cachedScrollY;
        if (syNow !== _lastRenderScrollY) _lastActive = performance.now();
        var awake = !_auroraHeld && performance.now() - _lastActive < _awakeFor;
        // Ease in quickly on input, out slowly at rest (time constants in s).
        // Held (a modal overlay opening): settle in ~0.3s, not ~3s. A drifting
        // aurora presents a frame every other vsync, and each one re-runs the
        // scrim's full-screen blur and the morph ghost's lens on top of the
        // morph's own frames — on the iGPU that alone dropped ~1 frame in 8 of
        // the Ctrl+K open. Under the scrim's blur fading in, the quicker
        // settle doesn't read.
        var tau = awake ? 0.4 : (_auroraHeld ? 0.1 : 1.1);
        _drift += ((awake ? 1 : 0) - _drift) * (1 - Math.exp(-_frameDt / tau));
        // What is left under a fiftieth moves a redraw by one 8-bit level at most, and was 2.5s of them: the
        // whole window each time, and the topbar's glass above it.
        if (!awake && _drift < 0.02) _drift = 0;
        advanceFlow(syNow);

        resizeTargets();
        var auroraLive = _drift > 0 || _flowMix < 1 || _flowVel !== 0;

        // The background redraws 30 times a second whatever the screen's refresh rate: every
        // other frame would be 72 on a 144Hz display. The slack lets 60Hz hit every second one.
        // As the drift eases off the frames thin out with it, down to half: the last seconds
        // hardly move, and every frame makes the browser redo the topbar's glass as well. No
        // lower: a few steps a second read as ticks, however small each one is.
        var pace = _flowMix < 1 || _flowVel !== 0 ? 1 : Math.max(_drift, 0.5);
        // At rest as well after a new size (resizeTargets): the textures are empty then, and the page
        // stayed black until something moved.
        var doAurora = _lastFlowAt < 0 || (auroraLive && t - _lastFlowAt >= FLOW_INTERVAL_MS / pace - 4);
        if (doAurora) _lastFlowAt = t;

        // Cooldown: skip heavy layout work for a few frames after DOM changes
        // But what flies while the page behind it is changed goes on (dive.js): then only the new
        // list of panels waits.
        var waits = _layoutCooldown > 0;
        if (waits) _layoutCooldown--;
        if (waits && !(window.glassMovers && window.glassMovers.size)) { render(doAurora, _cachedScrollY); return; }

        // Read scroll from Lenis's tracked value. Reading window.scrollY here forces
        // a synchronous layout because lenis.raf above has dirtied style state with
        // smooth-scroll writes (~1.5s/7s of activity in traces). lenis.scroll is the
        // animated scroll target Lenis just settled to in its rAF tick — a plain
        // number property, no layout query, and bit-for-bit what the next paint will
        // show. Fallback to window.scrollY only when Lenis isn't loaded yet (first
        // ~ms of page life or in environments without smooth-scroll).
        var lenis = window.lenis;
        var frameScrollY = lenis ? lenis.scroll : window.scrollY;
        // Cache for the cooldown path next frame.
        _cachedScrollY = frameScrollY;

        // Fast-path idle skip: if no animations are running, scroll/mouse are unchanged,
        // and this isn't an aurora frame, skip collectPanels + render entirely.
        // Done BEFORE cacheElements() so idle frames don't pay the layout-flush cost
        // of getComputedStyle on every cached panel — they aren't going to render anyway.
        if (_jsMoving.size) _jsMoving.forEach(function (el) { if (!el.isConnected) _jsMoving.delete(el); });
        touch.step(_frameDt);
        // Not every frame of a fast screen for a glow alone. Its fade takes as long: the time adds up.
        if (!doAurora && glowWaits(t, frameScrollY)) { _heldDt += _frameDt; return; }
        _frameDt += _heldDt;
        _heldDt = 0;
        var jsMotion = _jsMoving.size > 0 || _forceFrames > 0 || _inksMoved || lights.busy || touch.busy;
        if (!doAurora && !_anyAnimating && !jsMotion &&
            frameScrollY === _lastRenderScrollY) return;

        // Rebuild the panel cache only on frames that will actually render. Aurora
        // frames bypass the early-return above, so cache stays in sync within ≤16ms
        // of any DOM mutation that flipped _layoutDirty.
        // Windowed registry (infinite scroll): when the cache was capped to a
        // window around the viewport, re-center it as the user nears its edge.
        // Scroll frames never take the idle early-return above, so this check
        // runs on every frame where it could possibly flip.
        if (core.cacheWindowStale(frameScrollY, window.innerHeight)) _layoutDirty = true;
        if (_layoutDirty && !waits) cacheElements();

        collectPanels(frameScrollY);
        // A cover's colour spreading, fading or scrolling along: the background can't wait its turn.
        // Sixty times a second is enough for it: a 144Hz screen had all of it drawn 144 times.
        if (lights.settle(_frameDt)) _inksMoved = true;
        if (_inksMoved && !doAurora && t - _lastFlowAt >= INK_INTERVAL_MS - 4) { doAurora = true; _lastFlowAt = t; }
        if (_calm !== _calmTo) {
            _calm = Math.abs(_calmTo - _calm) < 0.01 ? _calmTo : _calm + (_calmTo - _calm) * (1 - Math.exp(-_frameDt / 0.09));
            _forceFrames = Math.max(_forceFrames, 2);
        }

        // Update idle flag: false once all visible panels confirm fully opaque and no reveals.
        _anyAnimating = false;
        _wakeBy = null;
        for (var _ai = 0; _ai < _cachedEls.length; _ai++) {
            // Only panels drawn this frame count: a culled one has no glass on
            // screen to keep animating. (Its entrance may never end while culled —
            // animations.js pauses off-screen animations, and a hidden grid view's
            // cards never run theirs — so _animActive can't be trusted for it.) It
            // is drawn, and checked again, the frame it comes into view.
            if (_cachedAnimIn[_ai] && !_fullyOpaque[_ai] && _drawnNow[_ai]) { _anyAnimating = true; _wakeBy = ['entrance', _ai]; break; }
        }


        // Secondary render-skip: ran collectPanels but output would still be identical.
        if (!doAurora) {
            // Compare against scroll at last render, not at last rect-read: that one
            // is this frame's, which would mask the position change.
            var canSkip = frameScrollY === _lastRenderScrollY;
            if (canSkip) {
                for (var _sci = 0; _sci < _cachedEls.length; _sci++) {
                    if (_cachedAnimIn[_sci] && !_fullyOpaque[_sci] && _drawnNow[_sci]) { canSkip = false; break; }
                }
            }
            if (canSkip && jsMotion) canSkip = false;
            if (canSkip) return;
        }

        if (_forceFrames > 0) _forceFrames--;
        render(doAurora, frameScrollY);
        _lastRenderScrollY = frameScrollY;
        _drawnAt = t;
    }

    // ====================================================================
    // All four pipelines compile in parallel off the JS thread.
    // The initial render is deferred until they all resolve — on iGPU this avoids
    // blocking the main thread during driver JIT compilation (can be 100-500ms).
    // The CSS aurora background remains visible underneath the hidden canvas,
    // so the page is never blank while shaders compile.
    // ====================================================================
    Promise.all([
        createFullscreenPipelineAsync('flow', flow.FS_WGSL, auroraLayout, halfResFormat, null),
        createFullscreenPipelineAsync('flow-up', flow.UPSCALE_FS_WGSL, blitLayout, halfResFormat, null),
        createFullscreenPipelineAsync('blit',   BLIT_FS_WGSL,   blitLayout,   presentFormat, null, BEHIND_COVERS),
        createFullscreenPipelineAsync('gauss',  GAUSS_FS_WGSL,  blurLayout,   halfResFormat, null),
        device.createRenderPipelineAsync({
            label: 'glass',
            layout: device.createPipelineLayout({ bindGroupLayouts: [glassLayout] }),
            vertex: { module: glassModule, entryPoint: 'vs' },
            fragment: {
                module: glassModule,
                entryPoint: 'fs',
                targets: [{
                    format: presentFormat,
                    blend: {
                        color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
                        alpha: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' }
                    }
                }]
            },
            depthStencil: BEHIND_COVERS,
            primitive: { topology: 'triangle-strip' }
        }),
        createFullscreenPipelineAsync('blit-lit', BLIT_LIT_FS_WGSL, blitLitLayout, presentFormat, null, BEHIND_COVERS),
        device.createRenderPipelineAsync({
            label: 'light',
            layout: device.createPipelineLayout({ bindGroupLayouts: [fieldLayout] }),
            vertex: { module: fieldModule, entryPoint: 'vs' },
            fragment: {
                module: fieldModule,
                entryPoint: 'fs',
                targets: [{ format: halfResFormat, blend: { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'one', dstFactor: 'one' } } }]
            },
            primitive: { topology: 'triangle-strip' }
        }),
        device.createRenderPipelineAsync({
            label: 'hidden',
            layout: device.createPipelineLayout({ bindGroupLayouts: [glassLayout] }),
            vertex: { module: glassModule, entryPoint: 'vsHidden' },
            fragment: { module: glassModule, entryPoint: 'fsHidden', targets: [{ format: presentFormat }] },
            depthStencil: { format: DEPTH_FORMAT, depthCompare: 'always', depthWriteEnabled: true },
            primitive: { topology: 'triangle-strip' }
        }),
        device.createRenderPipelineAsync({
            label: 'spot',
            layout: device.createPipelineLayout({ bindGroupLayouts: [glassLayout] }),
            vertex: { module: glassModule, entryPoint: 'vsSpot' },
            fragment: {
                module: glassModule,
                entryPoint: 'fsSpot',
                targets: [{ format: presentFormat, blend: { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'one', dstFactor: 'one' } } }]
            },
            primitive: { topology: 'triangle-strip' }
        })
    ]).then(function (pipelines) {
        auroraPipeline    = pipelines[0];
        upscalePipeline   = pipelines[1];
        blitPipeline      = pipelines[2];
        gaussPipeline     = pipelines[3];
        glassPipeline     = pipelines[4];
        blitLitPipeline   = pipelines[5];
        fieldPipeline     = pipelines[6];
        hiddenPipeline    = pipelines[7];
        spotPipeline      = pipelines[8];

        // First render — deferred one frame so the browser can paint LCP first.
        // The cover is a small local file, so it is nearly always here first; if not, the
        // page starts on the default colours and blends over.
        Promise.race([syncFlowArt(), new Promise(function (ok) { setTimeout(ok, 400); })]).then(function () { requestAnimationFrame(function () {
            resizeTargets();
            _flowShown = true;
            cacheElements();
            var initScY = window.scrollY;
            collectPanels(initScY);
            render(true, initScY);

            // Fade in canvas over the CSS aurora now that glass is ready
            canvas.style.opacity = '1';
            var _hideStyle = document.getElementById('aurora-canvas-hide');
            if (_hideStyle) _hideStyle.remove();
            // Under an opaque canvas it is two whole-window layers nobody sees.
            setTimeout(function () { if (_under && !_lost) _under.style.visibility = 'hidden'; }, 900);

            window.__glassFrame = function (t) {
                frame(t);
                drawSpot(window.lenis ? window.lenis.scroll : window.scrollY);
                var more = moreFrames();
                if (!more) _prevFrameTime = 0;      // or the first frame back counts the whole rest
                return more;
            };
            wakeFrames();
        }); });
    }).catch(function (err) {
        // Cards would be left with neither glass: the CSS one was switched off for this one.
        handBack('shaders failed', err);
    });

    // ====================================================================
    // Events
    // ====================================================================
    window.addEventListener('resize', function () { _layoutDirty = true; });

    // Font-swap layout-dirty trigger. font-display:swap can repaint text after the
    // ResizeObserver-on-<main> has settled — if main height stays constant but
    // sibling widths shift, the RO fire is unreliable. fonts.ready settles after
    // every font-loading round, so a one-shot rect invalidation here closes the
    // gap. Re-arms via fonts.addEventListener('loadingdone') for late web fonts.
    if (document.fonts) {
        document.fonts.ready.then(function () { _rectValid = false; _rectFresh.fill(0); });
        document.fonts.addEventListener('loadingdone', function () {
            _rectValid = false; _rectFresh.fill(0);
        });
    }

    // _cachedScrollY's only consumer today is the brief _layoutCooldown path. frame()
    // updates it once per tick from the same window.scrollY read it does for itself,
    // so the previous external listeners (scroll/htmx:afterSwap/pageshow) that used
    // to keep this in sync are gone — they were reading window.scrollY during
    // layout-dirty windows and forcing reflows.
    var _cachedScrollY = window.scrollY;

    document.addEventListener('visibilitychange', function () {
        if (!document.hidden && glassPipeline) {
            resizeTargets();
            _layoutDirty = true;
            // _prevFrameTime reset so the next frame() call recomputes _frameDt from scratch
            // rather than treating the hidden duration as one giant delta.
            _prevFrameTime = 0;
            // One-time layout flush on visibility resume; pass scrollY through everywhere
            // so render(true) doesn't get undefined and write NaN into glassUniformData[5].
            var scY = window.scrollY;
            cacheElements();
            collectPanels(scY);
            render(true, scY); // force aurora on visibility resume for a fresh frame
            _cachedScrollY = scY;
        }
    });

    // ====================================================================
    // sessionStorage persistence
    // ====================================================================
    window.addEventListener('pagehide', function () {
        try {
            sessionStorage.setItem('flow-at', _flowTime + ',' + _flowOffset);
        } catch (e) {}
    });

    // ====================================================================
    // Public API
    // ====================================================================
    var _glassPaused = false;
    var _layoutCooldown = 0;
    var _panelUpdateQueued = false;
    window.updateGlassPanels = function () {
        if (_panelUpdateQueued) return;
        _panelUpdateQueued = true;
        requestAnimationFrame(function () {
            _panelUpdateQueued = false;
            // Defer glass recalculation by a few frames after major DOM changes
            // so the browser can paint new content first without layout thrashing
            _layoutDirty = true;
            if (_layoutCooldown < 3) _layoutCooldown = 3;
            wakeFrames();
        });
    };
    // Synchronous variant: sets dirty flags immediately so the glass loop picks up
    // new panels on its very next RAF tick (~16ms) rather than after 5 frames (~83ms).
    // Safe to call when the DOM swap has already settled (e.g. htmx:afterSwap).
    window.updateGlassPanelsNow = function () { _layoutDirty = true; _layoutCooldown = 0; };
    // Pre-warm: synchronously scan + build GPU panel list so compositor layers are
    // allocated before animations start. Call immediately after a DOM swap when the
    // new elements are already laid out. Eliminates the first-frame stutter caused by
    // getBoundingClientRect + GPU buffer allocation coinciding with animate-in.
    window.prewarmGlassPanels = function () {
        if (_glassPaused || _lost) return;
        _layoutDirty = false;
        _layoutCooldown = 0;
        cacheElements();
        collectPanels();
    };
    window.pauseGlass = function () { _glassPaused = true; };
    window.handGlassLight = function (from, to) { lights.hand(from, to); };
    window.resumeGlass = function () {
        _glassPaused = false;
        _layoutDirty = true;
        _prevFrameTime = 0; // discard gap so first resumed frame gets a clean 16ms delta
        wakeFrames();
    };
    // Lightweight rect-only invalidation — use for show/hide toggles where the
    // element list hasn't changed. Avoids the expensive cacheElements re-scan.
    window.invalidateGlassRects = function () { _rectValid = false; _rectFresh.fill(0); _forceFrames = 2; wakeFrames(); };
    // JS-driven motion (press.js springs, WAAPI) fires no animation events, so
    // the owner flags it here: while on, the panel's rect is re-read every frame
    // and the loop keeps rendering; off re-reads it once more at rest.
    // An element whose radius / z-index / position changed after it was first
    // cached (segmented.js turns a plain group into a rounded track) must drop
    // its memoised statics, or the GPU glass keeps the old shape.
    window.invalidateGlassStatics = function (el) {
        _elStaticMemo.delete(el);
        _layoutDirty = true;
    };
    // The loop must also DRAW while JS motion runs: the idle checks only know
    // entrance fades and reveal glows, so a panel moved by a spring (or shoved
    // along by a growing neighbour — morph.js flags the whole row) got its new
    // rect read and then the frame skipped, leaving the glass behind until the
    // next scroll / mouse move / aurora frame. A Set, not a counter, so an
    // unbalanced on/off can't keep the loop awake forever; detached elements
    // are pruned by the loop.
    window.trackGlassMotion = function (el, on) {
        _markAnim(el, on ? 1 : 0);
        if (on) { if (el) _jsMoving.add(el); }
        else {
            _jsMoving.delete(el);
            var i = _elIndex.get(el);
            if (i !== undefined) _rectFresh[i] = 0;
            if (el && typeof el.contains === 'function' && (i === undefined || _ancestorToIdx.has(el))) {
                for (var k = 0; k < _cachedEls.length; k++) if (el.contains(_cachedEls[k])) _rectFresh[k] = 0;
            }
            _forceFrames = 2;   // draw the resting position
        }
        _anyAnimating = true;
        wakeFrames();
    };

    // ====================================================================
    // Mobile toggle
    // ====================================================================
    var mobileQuery = window.matchMedia('(max-width: 768px)');
    function handleMobile(mq) {
        _isMobile = mq.matches;
        if (_isMobile) {
            document.documentElement.classList.remove('glass-refract');
            _cachedEls = []; panelCount = 0;
        } else if (!_lost) {        // or a wider window brought the class back, and no glass
            document.documentElement.classList.add('glass-refract');
        }
        _layoutDirty = true;
    }
    handleMobile(mobileQuery);
    mobileQuery.addEventListener('change', handleMobile);

    })(); // end async init()
})();
