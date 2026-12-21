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
 * WebGPU-only. Where WebGPU is unavailable (or software-backed) the renderer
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
        if (err) console.warn('Glass: WebGPU unavailable (' + reason + ') — using CSS glass', err);
        else console.info('Glass: WebGPU unavailable (' + reason + ') — using CSS glass');
    }

    if (!navigator.gpu) { useCssFallback('no navigator.gpu'); return; }

    (async function init() {


    var adapter, device, ctx;
    try {
        adapter = await navigator.gpu.requestAdapter();
        if (!adapter) { useCssFallback('no adapter'); return; }
        // A fallback adapter is software rendering (SwiftShader-Vulkan): the full
        // blur pipeline would run on the CPU (profiled at 200ms+/frame). The static
        // CSS aurora + acrylic is strictly better there.
        if (adapter.isFallbackAdapter) { useCssFallback('software adapter'); return; }
        device = await adapter.requestDevice();
        if (!device) { useCssFallback('no device'); return; }
        ctx = canvas.getContext('webgpu');
        if (!ctx) { useCssFallback('no webgpu context'); return; }
    } catch (e) {
        useCssFallback('init failed', e);
        return;
    }

    // HDR speculars. On an HDR display the swapchain is rgba16float with
    // extended tone mapping, so the glass rim crest can exceed SDR white the way
    // real specular glints do. Everything else stays clamped to [0,1], so the
    // material itself is unchanged — only the highlights gain headroom. SDR
    // displays keep the 8-bit preferred format: bit-identical to before, no
    // extra bandwidth. `localStorage['glass-hdr']='1'` forces the HDR path for
    // debugging on SDR hardware (extended mode clips >1 there, so it looks the same).
    var _forceHdr = false;
    try { _forceHdr = localStorage.getItem('glass-hdr') === '1'; } catch (_) {}
    var _hdr = _forceHdr || window.matchMedia('(dynamic-range: high)').matches;
    var presentFormat = _hdr ? 'rgba16float' : navigator.gpu.getPreferredCanvasFormat();
    var HDR_SPEC_GAIN = _hdr ? 2.2 : 1.0;   // crest peak ≈ 2.2× SDR white on HDR panels
    try {
        ctx.configure(_hdr
            ? { device: device, format: presentFormat, alphaMode: 'opaque', toneMapping: { mode: 'extended' } }
            : { device: device, format: presentFormat, alphaMode: 'opaque' });
    } catch (e) {
        // Extended tone mapping unsupported — fall back to plain SDR.
        _hdr = false; HDR_SPEC_GAIN = 1.0;
        presentFormat = navigator.gpu.getPreferredCanvasFormat();
        ctx.configure({ device: device, format: presentFormat, alphaMode: 'opaque' });
    }
    window.__glassHdr = _hdr;

    document.documentElement.classList.add('glass-refract');


    // ====================================================================
    // Shared core — single source of truth for constants, selectors, tier system.
    // ====================================================================
    var core = window.__glassCore;
    if (!core) { console.error('Glass: glass-core.js must load before this script'); return; }
    var PI = Math.PI, TAU = PI * 2;
    var HALF_RES = core.HALF_RES;
    var MAX_PANELS = core.MAX_PANELS;
    var MAX_CACHED = core.MAX_CACHED;
    // IOR / THICKNESS / BEZEL / SPECULAR / SHADOW_MARGIN / REVEAL_MULT are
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

    // -- Aurora fragment --
    var AURORA_FS_WGSL = /* wgsl */`
struct AuroraUniforms {
    nodes: array<vec4f, 5>,   // xy = position, zw = unused
    colors: array<vec4f, 5>,  // rgb = linear color, w = k falloff
};

@group(0) @binding(0) var<uniform> u: AuroraUniforms;

fn s2l(c: f32) -> f32 {
    if (c <= 0.04045) { return c / 12.92; }
    return pow((c + 0.055) / 1.055, 2.4);
}

fn l2s(c: f32) -> f32 {
    if (c <= 0.0031308) { return c * 12.92; }
    return 1.055 * pow(c, 1.0 / 2.4) - 0.055;
}

@fragment fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
    let BASE_W: f32 = 0.16;
    var wSum: f32 = BASE_W;
    let bgL = vec3f(0.0, s2l(1.0 / 255.0), 0.0);
    var acc = bgL * BASE_W;
    var bloom = vec3f(0.0);

    for (var i = 0u; i < 5u; i++) {
        let nodePos = u.nodes[i].xy;
        let nodeColor = u.colors[i].rgb;
        let k = u.colors[i].w;
        let d = uv - nodePos;
        let d2 = dot(d, d);
        let w = exp(-d2 * k);
        wSum += w;
        acc += nodeColor * w;
        bloom += nodeColor * w * 0.01;
    }

    let m = acc / wSum;
    var col = vec3f(l2s(m.r), l2s(m.g), l2s(m.b)) + bloom;
    let inf = clamp(wSum - BASE_W, 0.0, 1.0);
    let cv = uv - 0.5;
    let dd = length(cv) * 1.28;
    let vig = max(1.0 - pow(min(dd, 1.0), 1.6), 0.24);
    col *= vig * (0.12 + 0.88 * inf) * 0.94;

    return vec4f(clamp(col, vec3f(0.0), vec3f(1.0)), 1.0);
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
const HDR_SPEC_GAIN: f32 = ${HDR_SPEC_GAIN.toFixed(2)};
struct GlassUniforms {
    viewport: vec2f,
    mouse: vec2f,
    time: f32,
    scrollY: f32,   // doc-space scroll offset; VS subtracts this per stable panel
};

struct PanelData {
    rect: vec4f,        // x, docY-or-screenY, w, h. y is doc-relative when scrollMul=1, viewport-relative when scrollMul=0.
    extra: vec4f,       // radius, saturation, brightness, tintAlpha
    opacReveal: vec2f,  // opacity, reveal
    scrollPad: vec2f,   // x = scrollMul (0 fixed/sticky/animating/exit, 1 stable), y = blurLod (tier mip LOD)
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
    @location(9) reveal: f32,
    @location(10) blurLod: f32,
};

@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VSOutput {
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
    out.opacity = panel.opacReveal.x;
    out.reveal = panel.opacReveal.y;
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
`;

    // -- Glass fragment (GlassUniforms + PanelData structs defined in VS above) --
    var GLASS_FS_WGSL = /* wgsl */`
@group(0) @binding(2) var blurSampler: sampler;
@group(0) @binding(3) var blurTex: texture_2d<f32>;
@group(0) @binding(4) var backdropTex: texture_2d<f32>;
@group(0) @binding(5) var slopeTex: texture_2d<f32>;

// Tuning constants are emitted at the top of GLASS_VS_WGSL — both shaders
// share the same WebGPU module so the const block is visible here too.

// Signed-distance to a rounded box centered at origin, half-extents b, radius r.
// Negative inside, zero on the boundary, positive outside.
fn rboxSDF(p: vec2f, b: vec2f, r: f32) -> f32 {
    let q = abs(p) - b + r;
    return min(max(q.x, q.y), 0.0) + length(max(q, vec2f(0.0))) - r;
}

// Quartic dome profile — radial slope from 0 at center to vertical at edge.
fn surfaceHeight(t: f32) -> f32 {
    let s = 1.0 - t;
    return sqrt(sqrt(1.0 - s * s * s * s));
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
    @location(9) reveal: f32,
    @location(10) blurLod: f32,
) -> @location(0) vec4f {
${core.buildGlassFSBody()}
}
`;

    // -- Slope-field fragment (per-panel bevel normal prepass, liquid-dom-style) --
    // Reuses the glass VS (same instanced panel data). Writes the 2D surface slope
    // (SDF gradient × profile derivative) encoded + premultiplied by fill into a
    // screen-space field. The renderer blurs this so the glass pass reads a clean,
    // de-quantized normal instead of an inline 1px finite-difference gradient.
    var SLOPE_FS_WGSL = /* wgsl */`
fn rboxSDF(p: vec2f, b: vec2f, r: f32) -> f32 {
    let q = abs(p) - b + r;
    return min(max(q.x, q.y), 0.0) + length(max(q, vec2f(0.0))) - r;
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
    @location(9) reveal: f32,
    @location(10) blurLod: f32,
) -> @location(0) vec4f {
    let sd = rboxSDF(localPos, panelSize, radius);
    let distFromEdge = -sd;
    let fill = smoothstep(0.0, EDGE_AA_PX, distFromEdge);
    if (fill <= 0.0) { return vec4f(0.0); }
    // liquid-dom DISPLACEMENT_FIELD_SHADER: slope = SDF gradient × convexSquircle
    // derivative over their bezelWidth, clamped at ~tan85°. Premultiplied by fill.
    let bezelProg = clamp(distFromEdge / REFRACT_BEZEL, 0.0, 1.0);
    let u = 1.0 - bezelProg;
    let inside = max(1.0 - u * u * u * u, 0.0001);
    let deriv = 2.0 * u * u * u / sqrt(inside);        // convexSquircle derivative
    let dh = min(deriv, SLOPE_ENCODE_MAX);
    let sd_dx = rboxSDF(localPos + vec2f(0.5, 0.0), panelSize, radius);
    let sd_dy = rboxSDF(localPos + vec2f(0.0, 0.5), panelSize, radius);
    // Length-guard the normalize: on a wide panel's horizontal medial axis the
    // forward +0.5 diff straddles the abs() vertex symmetrically → both components
    // exactly 0 → normalize(0,0) = NaN. The NaN then gets Gaussian-blurred into a
    // band and the glass pass renders it black (NaN→black). Flat medial axis = slope 0.
    let gradVec = vec2f(sd_dx - sd, sd_dy - sd);
    let gradLen = length(gradVec);
    let grad = select(vec2f(0.0, 0.0), gradVec / gradLen, gradLen > 1e-5);
    let surfaceSlope = grad * dh;
    // Raw signed slope, premultiplied by fill (float field — coverage-weighted blur).
    return vec4f(surfaceSlope * fill, 0.0, fill);
}
`;

    // -- Backdrop pass (per-panel art image into the full-res RT_BACKDROP) --
    // Operates in full-res screen-pixel space: the glass shader later samples this
    // target sharp for art panels (blurLod < 0), so the art bypasses the quarter-res
    // blurred aurora. SDF mask + cover-style UV + pre-multiplied alpha output.
    var BACKDROP_WGSL = /* wgsl */`
struct BackdropU {
    rect: vec4f,        // x, y, w, h — half-res pixels
    radii: vec4f,       // radius (half-res px), opacity, texAspect, _pad
    vp: vec4f,          // halfW, halfH, _pad, _pad
};
@group(0) @binding(0) var<uniform> u: BackdropU;
@group(0) @binding(1) var s: sampler;
@group(0) @binding(2) var t: texture_2d<f32>;

struct VSOut {
    @builtin(position) position: vec4f,
    @location(0) localPos: vec2f,
    @location(1) baseUv: vec2f,
    @location(2) panelHalfSize: vec2f,
    @location(3) radius: f32,
    @location(4) opacity: f32,
    @location(5) texAspect: f32,
};

@vertex fn vs(@builtin(vertex_index) vi: u32) -> VSOut {
    let x = f32((vi & 1u)) * 2.0 - 1.0;
    let y = f32((vi >> 1u) & 1u) * 2.0 - 1.0;
    let q = vec2f(x, y);

    let halfSize = u.rect.zw * 0.5;
    let center = u.rect.xy + halfSize;
    let pos = center + q * halfSize;            // half-res pixel position

    var out: VSOut;
    out.localPos = q * halfSize;
    out.panelHalfSize = halfSize;
    out.baseUv = vec2f((q.x + 1.0) * 0.5, (q.y + 1.0) * 0.5);
    out.radius = u.radii.x;
    out.opacity = u.radii.y;
    out.texAspect = u.radii.z;
    var ndc = (pos / u.vp.xy) * 2.0 - 1.0;
    ndc.y = -ndc.y;
    out.position = vec4f(ndc, 0.0, 1.0);
    return out;
}

fn rboxSDF(p: vec2f, b: vec2f, r: f32) -> f32 {
    let q = abs(p) - b + r;
    return min(max(q.x, q.y), 0.0) + length(max(q, vec2f(0.0))) - r;
}

@fragment fn fs(
    @location(0) localPos: vec2f,
    @location(1) baseUv: vec2f,
    @location(2) panelHalfSize: vec2f,
    @location(3) radius: f32,
    @location(4) opacity: f32,
    @location(5) texAspect: f32,
) -> @location(0) vec4f {
    // Inset half a quarter-res pixel (~2 screen px) so the whole edge ramp sits
    // inside the geometric panel — without this the Kawase blur smears the
    // half-alpha pixels outward past the glass shader's clip and the image
    // appears to bleed past the rounded edge.
    let sd = rboxSDF(localPos, panelHalfSize, radius) + 0.5;
    if (sd > 0.0) { discard; }
    // Cover-style UV sampling, mirroring CSS background-size:cover. The texture
    // already has the image's native aspect; we shrink the sampled UV range along
    // whichever axis would otherwise letterbox so the image fills the panel and the
    // overflow is symmetrically cropped.
    let panelAspect = panelHalfSize.x / panelHalfSize.y;
    var uvMul = vec2f(1.0, 1.0);
    if (panelAspect > texAspect) {
        uvMul.y = texAspect / panelAspect;
    } else {
        uvMul.x = panelAspect / texAspect;
    }
    let uv = (baseUv - 0.5) * uvMul + 0.5;
    // Derivative-based edge AA — feather width auto-scales to screen-pixel
    // size (via fwidth) so corner stair-steps in the quarter-res rasterization
    // dissolve into a smooth ramp. The whole gradient sits inside the geometric
    let edge = smoothstep(0.0, 1.5, -sd);
    let col = textureSample(t, s, uv).rgb;
    let a = edge * opacity;
    return vec4f(col * a, a);   // pre-multiplied
}
`;

    // ====================================================================
    // Pipeline creation helpers
    // ====================================================================
    function createFullscreenPipelineAsync(label, fsCode, bindGroupLayout, targetFormat, blend) {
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
        return device.createRenderPipelineAsync(desc);
    }

    // ====================================================================
    // Bind group layouts
    // ====================================================================

    // Aurora: uniform buffer
    var auroraLayout = device.createBindGroupLayout({
        label: 'aurora',
        entries: [
            { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }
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

    // Backdrop: per-panel uniform + sampler + texture
    var backdropLayout = device.createBindGroupLayout({
        label: 'backdrop',
        entries: [
            { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: {} }
        ]
    });

    // Glass: uniform + storage + sampler + blur + sharp backdrop + slope field
    var glassLayout = device.createBindGroupLayout({
        label: 'glass',
        entries: [
            { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
            { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
            { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: {} }
        ]
    });

    // Slope prepass: uniform + panel storage (reuses the glass VS, no textures).
    var slopeLayout = device.createBindGroupLayout({
        label: 'slope',
        entries: [
            { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
            { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } }
        ]
    });

    // ====================================================================
    // Pipelines
    // ====================================================================
    // Aurora + blur pyramid run in rgba16float: an 8-bit pyramid re-quantizes at
    // every downsample/Gaussian step, which is what produced the stepped banding in
    // the dark aurora falloff seen through glass. At quarter-res the extra bandwidth
    // is negligible (~64K texels at 1536×674). The full-res art backdrop stays 8-bit
    // (backdropFormat) — it is sampled once, sharp, and is the big target.
    var halfResFormat = 'rgba16float';
    var backdropFormat = 'rgba8unorm';

    // Shader modules are cheap to create synchronously; pipeline compilation is the
    // expensive GPU JIT step — kick all four off in parallel via createRenderPipelineAsync
    // so the JS thread is never blocked waiting for the driver to compile shaders.
    var glassModule = device.createShaderModule({
        label: 'glass',
        code: GLASS_VS_WGSL + '\n' + GLASS_FS_WGSL
    });

    // Declared here, assigned inside Promise.all below.
    var auroraPipeline, blitPipeline, gaussPipeline, glassPipeline, backdropPipeline, slopePipeline, gaussFloatPipeline;

    var backdropModule = device.createShaderModule({
        label: 'backdrop',
        code: BACKDROP_WGSL
    });

    // Slope prepass shares the glass vertex shader (instanced panel geometry).
    var slopeModule = device.createShaderModule({
        label: 'slope',
        code: GLASS_VS_WGSL + '\n' + SLOPE_FS_WGSL
    });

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
    // Aurora uniforms: 5 * vec4 (nodes xy + pad) + 5 * vec4 (color rgb + k) = 160 bytes
    var auroraUniformBuf = device.createBuffer({
        label: 'aurora uniforms',
        size: 160,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    var auroraUniformData = new Float32Array(40); // 10 vec4s

    // Glass uniforms: vec2 viewport + vec2 mouse + f32 time + f32 scrollY = 24 bytes (round to 32)
    var glassUniformBuf = device.createBuffer({
        label: 'glass uniforms',
        size: 32,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    var glassUniformData = new Float32Array(8);

    // Panel storage buffer: each panel = rect(4) + extra(4) + opacReveal(2) + pad(2) = 12 floats = 48 bytes
    var PANEL_STRIDE = 12; // floats per panel
    var panelStorageBuf = device.createBuffer({
        label: 'panel storage',
        size: MAX_PANELS * PANEL_STRIDE * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    var panelStorageData = new Float32Array(MAX_PANELS * PANEL_STRIDE);

    // Backdrop uniforms: rect(4) + radii(4) + vp(4) = 48 bytes per panel.
    // Pool sized to match the texture cache cap.
    var BACKDROP_UBO_STRIDE = 48;
    var BACKDROP_POOL_SIZE = core.BACKDROP_MAX_TEXTURES;
    var backdropUniformBufs = [];
    var backdropScratch = new Float32Array(12);
    for (var bi = 0; bi < BACKDROP_POOL_SIZE; bi++) {
        backdropUniformBufs.push(device.createBuffer({
            label: 'backdrop uniforms ' + bi,
            size: BACKDROP_UBO_STRIDE,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        }));
    }

    // Per-frame backdrop draw list — packed by _collectBackdrops, consumed in render.
    var _backdropDrawCount = 0;
    // Use BACKDROP_POOL_SIZE here (early-declared) — BACKDROP_MAX_TEXTURES is hoisted
    // but assigned later, so referencing it here would yield empty TypedArrays.
    var _backdropDrawRect    = new Float32Array(BACKDROP_POOL_SIZE * 4);
    var _backdropDrawRadius  = new Float32Array(BACKDROP_POOL_SIZE);
    var _backdropDrawOpacity = new Float32Array(BACKDROP_POOL_SIZE);
    var _backdropDrawTex     = new Array(BACKDROP_POOL_SIZE);

    // ====================================================================
    // Render targets (half-res)
    // ====================================================================
    var vpW = 0, vpH = 0, halfW = 0, halfH = 0;
    var texAurora = null, viewAurora = null;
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

    // Sharp backdrop target — full-res, screen-space. Backdrop-art panels sample this
    // (not the quarter-res blurred aurora), so product art reads crisp under the glass.
    var texBackdrop = null, viewBackdrop = null;

    // Slope field (liquid-dom-style): per-panel bevel slope rendered + blurred so the
    // glass pass reads a clean normal. Half-res; rebuilt every frame (panels move).
    // NOTE: the slope-blur kernel is in TEXELS, so screen-space blur radius scales with
    // SLOPE_RES (~pairOffset × SLOPE_RES). At RES=2 the ~11px blur spreads the bevel
    // slope inward so displacement warps a broad rim; RES=1 halves it (~5px) and
    // collapses displacement to a thin edge strip. Keep 2 — do NOT "match" their
    // full-res field without also widening the blur, or the displacement dies.
    var SLOPE_RES = 2;
    var slopeW = 0, slopeH = 0;
    var texSlope = null, viewSlope = null;            // blurred result (glass binding 5)
    var texSlopeScratch = null, viewSlopeScratch = null; // H-pass scratch
    // Slope-field validity: the field is a pure function of (panel buffer cells,
    // scrollY, viewport) — SLOPE_FS reads no time/mouse uniforms. Re-render only
    // when one of those inputs changed; on idle aurora frames (static panels,
    // animated background) the cached texture is reused, skipping 3 passes over
    // a half-res rgba16float target — the largest per-frame bandwidth item on
    // iGPUs with shared memory.
    var _slopeValid = false, _slopeScrollY = -1, _slopePanelCount = -1;
    var slopeBindGroup = null;                        // slope prepass (uniform + storage)
    var slopeBlurBindH = null, slopeBlurBindV = null; // gauss H/V over the slope field
    var slopeBlurBufH = null, slopeBlurBufV = null;

    function createRT(w, h, mips, format) {
        var tex = device.createTexture({
            size: [w, h],
            format: format || halfResFormat,
            mipLevelCount: mips || 1,
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
        });
        return tex;
    }

    // Slope field stores raw signed slope premultiplied by fill — needs a signed
    // (float) format. rgba16float is filterable + renderable in core WebGPU.
    var slopeFormat = 'rgba16float';

    // Half-res dimensions of a given pyramid level.
    function mipDims(level) {
        return [
            Math.max(1, Math.floor(halfW / Math.pow(2, level))),
            Math.max(1, Math.floor(halfH / Math.pow(2, level)))
        ];
    }

    // Track canvas size via ResizeObserver to avoid forced reflow every frame
    var _pendingW = 0, _pendingH = 0, _resizePending = false;
    if (typeof ResizeObserver !== 'undefined') {
        new ResizeObserver(function (entries) {
            var cr = entries[0].contentRect;
            var rw = Math.round(cr.width);
            var rh = Math.round(cr.height);
            if (rw !== vpW || rh !== vpH) {
                _pendingW = rw; _pendingH = rh; _resizePending = true;
            }
        }).observe(canvas);
    }

    function resizeTargets() {
        // Use cached ResizeObserver values to avoid forced reflow from clientWidth/clientHeight
        var newW, newH;
        if (_resizePending) {
            newW = _pendingW; newH = _pendingH; _resizePending = false;
        } else if (vpW === 0) {
            // First call — no observer data yet, must read DOM
            newW = canvas.clientWidth; newH = canvas.clientHeight;
        } else {
            return; // No resize detected
        }
        if (newW === vpW && newH === vpH) return;
        vpW = newW; vpH = newH;

        canvas.width = vpW;
        canvas.height = vpH;

        halfW = Math.max(Math.round(vpW / HALF_RES), 1);
        halfH = Math.max(Math.round(vpH / HALF_RES), 1);

        // Force aurora pass on the next render — new textures are empty/black and the
        // blit would show a blank frame if the render happens to be a non-aurora frame.
        _auroraFrame = 0;

        // Destroy old textures + uniform buffers
        if (texAurora) texAurora.destroy();
        if (texBlurA) texBlurA.destroy();
        if (texBlurB) texBlurB.destroy();
        if (texBackdrop) texBackdrop.destroy();
        for (var ob = 0; ob < blurStepBufs.length; ob++) blurStepBufs[ob].destroy();
        blurStepBufs = [];
        blurSteps = [];

        // Full-res screen-space backdrop target (art panels sample this sharp).
        texBackdrop = device.createTexture({
            size: [vpW, vpH],
            format: backdropFormat,
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
        });
        viewBackdrop = texBackdrop.createView();

        // Slope field (half-res) + H-pass scratch.
        if (texSlope) texSlope.destroy();
        if (texSlopeScratch) texSlopeScratch.destroy();
        slopeW = Math.max(Math.round(vpW / SLOPE_RES), 1);
        slopeH = Math.max(Math.round(vpH / SLOPE_RES), 1);
        texSlope = createRT(slopeW, slopeH, 1, slopeFormat);
        texSlopeScratch = createRT(slopeW, slopeH, 1, slopeFormat);
        viewSlope = texSlope.createView();
        viewSlopeScratch = texSlopeScratch.createView();
        _slopeValid = false; // fresh textures hold garbage — force a slope render

        // Pyramid level count — capped, and bounded by the half-res dimensions. >=1.
        blurMipCount = Math.max(1, Math.min(
            BLUR_MIP_MAX,
            Math.floor(Math.log2(Math.max(halfW, halfH))) + 1
        ));

        // Aurora source + A (final pyramid, glass samples it) + B (H-pass scratch).
        // A and B both carry the full mip chain; pyramid level L lives in mip L.
        texAurora = createRT(halfW, halfH);
        viewAurora = texAurora.createView();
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
        addGauss(viewAurora,      viewBlurBMip[0], 1.0 / halfW, 1.0 / halfH, 1.0, 0.0);
        addGauss(viewBlurBMip[0], viewBlurAMip[0], 1.0 / halfW, 1.0 / halfH, 0.0, 1.0);
        // Higher levels: H reads the finer level A.mip(L-1) at the coarser level's
        // texel size (downsample folded in) → B.mipL; V blurs B.mipL → A.mipL.
        for (var L = 1; L < blurMipCount; L++) {
            var td = mipDims(L);
            addGauss(viewBlurAMip[L - 1], viewBlurBMip[L], 1.0 / td[0], 1.0 / td[1], 1.0, 0.0);
            addGauss(viewBlurBMip[L], viewBlurAMip[L], 1.0 / td[0], 1.0 / td[1], 0.0, 1.0);
        }

        // Rebuild bind groups that reference these textures
        auroraBindGroup = device.createBindGroup({
            layout: auroraLayout,
            entries: [{ binding: 0, resource: { buffer: auroraUniformBuf } }]
        });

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
                { binding: 4, resource: viewBackdrop },
                { binding: 5, resource: viewSlope }
            ]
        });

        // Slope prepass bind group (reuses glass VS bindings) + slope blur (H/V).
        slopeBindGroup = device.createBindGroup({
            layout: slopeLayout,
            entries: [
                { binding: 0, resource: { buffer: glassUniformBuf } },
                { binding: 1, resource: { buffer: panelStorageBuf } }
            ]
        });
        if (!slopeBlurBufH) {
            slopeBlurBufH = device.createBuffer({ label: 'slope blur H', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
            slopeBlurBufV = device.createBuffer({ label: 'slope blur V', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        }
        device.queue.writeBuffer(slopeBlurBufH, 0, new Float32Array([1.0 / slopeW, 1.0 / slopeH, 1.0, 0.0]));
        device.queue.writeBuffer(slopeBlurBufV, 0, new Float32Array([1.0 / slopeW, 1.0 / slopeH, 0.0, 1.0]));
        slopeBlurBindH = device.createBindGroup({
            layout: blurLayout,
            entries: [
                { binding: 0, resource: linearSampler },
                { binding: 1, resource: viewSlope },
                { binding: 2, resource: { buffer: slopeBlurBufH } }
            ]
        });
        slopeBlurBindV = device.createBindGroup({
            layout: blurLayout,
            entries: [
                { binding: 0, resource: linearSampler },
                { binding: 1, resource: viewSlopeScratch },
                { binding: 2, resource: { buffer: slopeBlurBufV } }
            ]
        });
    }

    // ====================================================================
    // Node physics
    // ====================================================================
    function srgbToLinear(c) {
        return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    }

    var nodes = [
        { r: 0,   g: 200, b: 70,  ax: 0.15, ay: 0.20 },
        { r: 0,   g: 180, b: 220, ax: 0.75, ay: 0.30 },
        { r: 130, g: 20,  b: 210, ax: 0.85, ay: 0.80 },
        { r: 20,  g: 160, b: 80,  ax: 0.10, ay: 0.85 },
        { r: 200, g: 120, b: 0,   ax: 0.50, ay: 0.55 }
    ];

    var SOFT_MIN = -0.08, SOFT_MAX = 1.08;
    var SPRING = 0.055, DAMPING = 0.885, MAX_SPEED = 0.008;

    var saved = null;
    try { saved = JSON.parse(sessionStorage.getItem('aurora')); } catch (e) {}

    nodes.forEach(function (n, idx) {
        n.x = n.ax; n.y = n.ay;
        n.phaseX = Math.random() * TAU;
        n.phaseY = Math.random() * TAU;
        n.freqX = 0.24 + idx * 0.030 + Math.random() * 0.06;
        n.freqY = 0.22 + idx * 0.026 + Math.random() * 0.06;
        n.ampX = 0.13 + Math.random() * 0.10;
        n.ampY = 0.11 + Math.random() * 0.09;
        n.k = 24 + Math.random() * 16;
        n.lr = srgbToLinear(n.r / 255);
        n.lg = srgbToLinear(n.g / 255);
        n.lb = srgbToLinear(n.b / 255);
        if (saved && saved.length === nodes.length) {
            if (Number.isFinite(saved[idx].x)) n.x = saved[idx].x;
            if (Number.isFinite(saved[idx].y)) n.y = saved[idx].y;
            n.vx = Number.isFinite(saved[idx].vx) ? saved[idx].vx : 0;
            n.vy = Number.isFinite(saved[idx].vy) ? saved[idx].vy : 0;
        } else {
            var spd = 0.003 + Math.random() * 0.002;
            var ang = Math.random() * TAU;
            n.vx = Math.cos(ang) * spd;
            n.vy = Math.sin(ang) * spd;
        }
        n.x = Math.max(SOFT_MIN, Math.min(SOFT_MAX, n.x));
        n.y = Math.max(SOFT_MIN, Math.min(SOFT_MAX, n.y));
    });

    // True while any blob still visibly moves. With the drift clock stopped
    // (see AURORA_AWAKE_MS) the springs settle onto fixed targets, and once
    // they have, the aurora is a still image and needs no more frames.
    var _nodesMoving = true;
    function updatePhysics(ts) {
        var dtRatio = _frameDt * 60;
        var dampingDt = Math.pow(DAMPING, dtRatio);
        var maxSpd = MAX_SPEED * dtRatio;
        var vmax = 0;
        for (var i = 0; i < nodes.length; i++) {
            var n = nodes[i];
            var tx = n.ax + Math.sin((ts * n.freqX * TAU) + n.phaseX) * n.ampX;
            var ty = n.ay + Math.cos((ts * n.freqY * TAU) + n.phaseY) * n.ampY;
            n.vx += (tx - n.x) * SPRING * dtRatio;
            n.vy += (ty - n.y) * SPRING * dtRatio;
            n.vx *= dampingDt; n.vy *= dampingDt;
            var s = Math.sqrt(n.vx * n.vx + n.vy * n.vy);
            if (s > maxSpd) { n.vx = (n.vx / s) * maxSpd; n.vy = (n.vy / s) * maxSpd; }
            n.x += n.vx * dtRatio; n.y += n.vy * dtRatio;
            if (n.x < SOFT_MIN) { n.x = SOFT_MIN; n.vx = Math.abs(n.vx) * 0.55; }
            if (n.x > SOFT_MAX) { n.x = SOFT_MAX; n.vx = -Math.abs(n.vx) * 0.55; }
            if (n.y < SOFT_MIN) { n.y = SOFT_MIN; n.vy = Math.abs(n.vy) * 0.55; }
            if (n.y > SOFT_MAX) { n.y = SOFT_MAX; n.vy = -Math.abs(n.vy) * 0.55; }
            vmax = Math.max(vmax, Math.abs(n.vx), Math.abs(n.vy));
        }
        // ~1e-5/frame of a unit-square canvas is far below a pixel per second.
        _nodesMoving = vmax > 1e-5;
    }

    // ====================================================================
    // Theme-aware tier system — values + functions live in glass-core.js.
    // ====================================================================
    var detectTheme = core.detectTheme;
    var getTierName = core.getTierName;
    var getTierValues = core.getTierValues;

    var _themeObserver = new MutationObserver(function () {
        detectTheme();
        _layoutDirty = true;
    });
    _themeObserver.observe(document.documentElement, {
        attributes: true, attributeFilter: ['data-theme']
    });

    // ====================================================================
    // Key light (was: mouse tracking)
    // ====================================================================
    // Highlights no longer follow the cursor (2026-12-14). The shader's
    // `mouse` uniform is now a fixed point far along the upper-left key light
    // — the liquid layer's LIGHT (−0.62, −0.78) — so every panel's rim light
    // falls the same way (top-left curve, with its bottom-right bounce), and
    // the hover reveal glow (which needs the cursor over the panel) never
    // shows. A moving mouse no longer re-renders the canvas.
    var _mouseX = -62000, _mouseY = -78000;


    // ====================================================================
    // Panel position tracking — selectors live in glass-core.js
    // ====================================================================
    var GLASS_SEL = core.GLASS_SEL;
    var REVEAL_SEL = core.REVEAL_SEL;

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
    var _cachedReveal = new Uint8Array(MAX_CACHED);
    // Effective opacity per cached panel, written by collectPanels each frame.
    // Used by _collectBackdrops so the backdrop fades during tab-exit / page-fade
    // alongside the glass panel that contains it.
    var _cachedOpacity = new Float32Array(MAX_CACHED);
    var _revealAnim = new Float32Array(MAX_CACHED);   // smooth 0→1 reveal intensity per panel
    var _cachedZIndex = new Float32Array(MAX_CACHED);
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
                opacity: el && getComputedStyle(el).opacity, fullyOpaque: _fullyOpaque[_wakeBy[1]], reveal: _revealAnim[_wakeBy[1]],
                drawn: _drawnNow[_wakeBy[1]], animActive: _animActive[_wakeBy[1]], inViewport: _inViewport[_wakeBy[1]],
                rect: el && (function (r) { return [r.top | 0, r.width | 0, r.height | 0]; })(el.getBoundingClientRect()) },
            jsMoving: _jsMoving.size, forceFrames: _forceFrames, backdrops: _backdropDrawCount,
            drift: _drift, nodesMoving: _nodesMoving, paused: _glassPaused,
        };
    };
    var _jsMoving = new Set();   // elements under JS-driven motion (trackGlassMotion)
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
    var _rectScrollY = 0;
    var _rectValid = false;
    // Per-panel freshness: 1 means this panel's rect was read by our own
    // getBoundingClientRect() call (time-consistent with the frame's scrollY).
    // 0 means "never read" or "invalidated" — forces a fresh read before first render,
    // preventing the spawn-snap where a new panel renders one frame at stale/zero coords.
    var _rectFresh = new Uint8Array(MAX_CACHED);
    // 1 once this panel's rect has been read since the last cacheElements(). Unlike
    // _rectFresh it survives invalidation; until it is set the rect slots hold the
    // previous page's values (culled panels are never read), so _collectBackdrops
    // ignores the panel rather than prefetch its image from a stale position.
    var _rectKnown = new Uint8Array(MAX_CACHED);

    // Viewport culling: IntersectionObserver marks panels that are offscreen so
    // collectPanels can skip their per-frame getBoundingClientRect entirely.
    // Sticky/fixed panels bypass this check (they always stay visible).
    var _inViewport = new Uint8Array(MAX_CACHED);
    // Per-panel keyframe-animation flag. Set when @keyframes runs on the panel
    // (or on an ancestor that wraps it). Forces per-frame rect re-read ONLY for
    // panels whose visual position is actually moving.
    var _animActive = new Uint8Array(MAX_CACHED);
    var _elIndex = new Map(); // element → current index in _cachedEls
    var _ancestorToIdx = new Map(); // ancestor el → Array<idx> of panels nested under it

    // ====================================================================
    // Backdrop image system
    //
    // Panels with `data-glass-backdrop="<url>"` register an image that gets
    // pre-blurred on upload, then painted into the aurora source texture each
    // frame before refraction runs — so Snell's law + per-channel CA distort
    // the image as if it were behind real glass.
    //
    // Cache is URL-keyed and refcounted: multiple panels showing the same art
    // share one GPU texture. LRU eviction caps memory at BACKDROP_MAX_TEXTURES.
    // ====================================================================
    // BACKDROP_MAX_TEXTURES is shared with the uniform buffer pool above
    // (BACKDROP_POOL_SIZE) — both point at core.BACKDROP_MAX_TEXTURES.
    // Pre-blur is light noise-reduction at the texture's native resolution; the
    // shader's bezel refraction and Kawase aurora blur do the rest. 512 max-side
    // keeps hero panels (typically 1280–1920 px wide) within a ~3× upscale.
    // Memory: 16 panels × 512² × 4 B RGBA ≈ 16 MB worst case.
    var BACKDROP_MAX_TEXTURES = core.BACKDROP_MAX_TEXTURES;
    var BACKDROP_TEX_SIZE = core.BACKDROP_TEX_SIZE;
    var BACKDROP_PREBLUR_PX = core.BACKDROP_PREBLUR_PX;
    // Tonal handling stays at 1.0 — the glass shader's per-tier brightness
    // (~0.78 dark surface) and saturation (~1.8) are the single source of truth.
    var BACKDROP_BRIGHTNESS = core.BACKDROP_BRIGHTNESS;
    var BACKDROP_SATURATE = core.BACKDROP_SATURATE;

    // URL→texture cache lives in glass-core; driver supplies the WebGPU bits.
    var _backdrop = core.createBackdropManager({
        createTexture: function (canvas, tw, th, url) {
            var tex = device.createTexture({
                label: 'backdrop:' + url,
                size: [tw, th, 1],
                format: 'rgba8unorm-srgb',
                usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT
            });
            device.queue.copyExternalImageToTexture({ source: canvas }, { texture: tex }, [tw, th, 1]);
            return tex;
        },
        destroyTexture: function (tex) { if (tex && tex.destroy) tex.destroy(); },
        // A new texture only needs a frame: _collectBackdrops finds it by URL.
        // (Rebuilding the layout here re-bound every panel per arrival.)
        onImageLoaded: function () { if (_forceFrames < 2) _forceFrames = 2; }
    });
    // Per-panel texture-bind-group id cache — WebGPU-specific (lazy view cached
    // on the entry by the render pass, so this array is currently unused but
    // kept for symmetry with potential future bind-group pooling).
    var _cachedBackdropTexId = new Int32Array(MAX_CACHED);
    _cachedBackdropTexId.fill(-1);

    // Diagnostic surface (window.__glassBackdrops). Removed once feature is stable.
    window.__glassBackdrops = {
        cache: _backdrop.cache,
        pending: _backdrop.pending,
        failed: _backdrop.failed,
        cachedUrl: _backdrop.cachedUrl,
        get drawCount() { return _backdropDrawCount; },
        get drawList() {
            var out = [];
            for (var i = 0; i < _backdropDrawCount; i++) {
                out.push({
                    rect: [_backdropDrawRect[i*4], _backdropDrawRect[i*4+1], _backdropDrawRect[i*4+2], _backdropDrawRect[i*4+3]],
                    radius: _backdropDrawRadius[i],
                    opacity: _backdropDrawOpacity[i]
                });
            }
            return out;
        }
    };

    // Pack visible backdropped panels into a draw list, and request the images
    // of panels within a viewport of the screen (loading is on demand — see
    // createBackdropManager). Walks _cachedEls only when some panel has a
    // backdrop; otherwise O(1) — "feature has zero cost when nobody opted in".
    //
    // Geometry is stored in full-res screen pixels: the backdrop pass renders into
    // RT_BACKDROP (full viewport size), and the backdrop shader's SDF + UV math
    // share that coordinate space.
    function _collectBackdrops(curScrollY) {
        _backdropDrawCount = 0;
        if (!_backdrop.hasBound()) return;
        var n = _cachedEls.length;
        var inv = 1.0; // RT_BACKDROP is full-res screen-space (was 1/HALF_RES for the aurora)
        for (var i = 0; i < n; i++) {
            var url = _backdrop.cachedUrl[i];
            if (!url) continue;
            var elCl = _cachedEls[i].classList;
            if (!_rectKnown[i]) { elCl.remove('glass-bd-on'); continue; }
            var pTop = _cachedFixed[i] ? _rectDocTop[i] : (_rectDocTop[i] - curScrollY);
            if (pTop + _rectHeight[i] < -vpH || pTop > 2 * vpH) { elCl.remove('glass-bd-on'); continue; }
            var entry = _backdrop.want(url);
            // Toggle per-panel class so each backdrop's CSS overlay only hides while
            // its own GPU draw is firing — panels still loading, or past the
            // per-frame draw cap, keep the CSS overlay visible.
            if (!entry || !entry.tex || _backdropDrawCount >= BACKDROP_MAX_TEXTURES) {
                elCl.remove('glass-bd-on');
                continue;
            }
            // _rectDocTop stores doc-relative top for everything except fixed panels
            // (which cache viewport-top because their rect is scroll-invariant). Subtract
            // scroll for the rest so the backdrop draws at the panel's *current* viewport
            // position — sticky / animating panels included. Without this the rect locked
            // to its doc coordinate and the image stayed pinned during scroll.
            // Skip panels that haven't entered yet (collectPanels skips these too,
            // so their _cachedOpacity is stale at 0 — wasteful to issue a 0-alpha draw).
            if (_cachedHasAnim[i] && !_cachedAnimIn[i]) continue;
            var rTop = pTop;
            var rLeft = _rectLeft[i];
            var rW = _rectWidth[i];
            var rH = _rectHeight[i];
            if (rTop + rH < -50 || rTop > vpH + 50) { elCl.remove('glass-bd-on'); continue; }
            if (rLeft + rW < -50 || rLeft > vpW + 50) { elCl.remove('glass-bd-on'); continue; }
            var op = _cachedOpacity[i];
            if (op < 0.01) { elCl.remove('glass-bd-on'); continue; }
            elCl.add('glass-bd-on');
            var d4 = _backdropDrawCount * 4;
            _backdropDrawRect[d4]     = rLeft * inv;
            _backdropDrawRect[d4 + 1] = rTop  * inv;
            _backdropDrawRect[d4 + 2] = rW    * inv;
            _backdropDrawRect[d4 + 3] = rH    * inv;
            _backdropDrawRadius[_backdropDrawCount]  = Math.min(_cachedRadius[i], rW * 0.5, rH * 0.5) * inv;
            _backdropDrawOpacity[_backdropDrawCount] = op;
            _backdropDrawTex[_backdropDrawCount]     = entry;
            _backdropDrawCount++;
        }
    }
    function _markAnim(target, val) {
        var idx = _elIndex.get(target);
        if (idx !== undefined) {
            _animActive[idx] = val;
            if (val) { _fullyOpaque[idx] = 0; _anyAnimating = true; }
            else _fullyOpaque[idx] = 1;
            return;
        }
        var arr = _ancestorToIdx.get(target);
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
    function _onTransitionStart(e) {
        if (e.propertyName && e.propertyName !== 'opacity') return;
        var idx = _elIndex.get(e.target);
        if (idx === undefined) return;
        _fullyOpaque[idx] = 0;
        _anyAnimating = true;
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
        ? new ResizeObserver(function () {
            if (_cachedEls.length === 0) return;
            _rectFresh.fill(0);
            _anyAnimating = true;  // wake the render loop…
            _forceFrames = 2;      // …and draw: the idle skip only knows entrances/reveals
        })
        : null;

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
    // elements). Cleared on resize (breakpoints can change radii); tier VALUES
    // stay a live lookup so theme switches keep working.
    var _elStaticMemo = new WeakMap();
    window.addEventListener('resize', function () { _elStaticMemo = new WeakMap(); }, { passive: true });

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
            tierName: getTierName(el),
            reveal: el.matches(REVEAL_SEL) ? 1 : 0
        };
        // Ancestor position detection — static children of sticky parents need
        // the stuck-offset compensation (see collectPanels), and static children
        // of FIXED parents (captures select-bar buttons) are viewport-anchored:
        // without inheriting the fixed flag they get doc-space coordinates
        // (rect.top + scrollY) and render as glass pinned mid-document.
        if (!m.sticky && !m.fixed) {
            var anc = el.parentElement;
            while (anc && anc !== document.body) {
                var ancPos = getComputedStyle(anc).position;
                if (ancPos === 'sticky') { m.stickyAnc = 1; break; }
                if (ancPos === 'fixed') { m.fixed = 1; break; }
                anc = anc.parentElement;
            }
        }
        _elStaticMemo.set(el, m);
        return m;
    }

    function cacheElements() {
        _anyAnimating = true;         // DOM changed — stay awake until collectPanels confirms idle
        _layoutDirty = false;
        _rectValid = false;           // invalidate rect cache on layout change
        _rectFresh.fill(0);           // every panel must be re-read before first render
        _rectKnown.fill(0);
        _cachedEls = [];
        _cachedTierValues = [];
        _fullyOpaque.fill(0);
        _revealAnim.fill(0);
        _cachedAnimAncestor = [];
        _backdrop.resetBindings();
        _cachedBackdropTexId.fill(-1);
        if (_glassIO) _glassIO.disconnect();
        if (_glassRO) _glassRO.disconnect();
        _elIndex.clear();
        _ancestorToIdx.clear();
        // Default to visible so cold-start first frame renders all panels before
        // IO callback fires. IO will downgrade offscreen panels to 0 shortly after.
        _inViewport.fill(1);
        _animActive.fill(0);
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
            _cachedReveal[idx] = st.reveal;
            _cachedZIndex[idx] = st.z;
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
            _cachedInMain[idx] = (_mainEl && _mainEl.contains(el)) ? 1 : 0;
            _backdrop.bindPanel(idx, el);
            _cachedEls.push(el);
            _elIndex.set(el, idx);
            if (_cachedAnimAncestor[idx]) {
                var anc = _cachedAnimAncestor[idx];
                var alist = _ancestorToIdx.get(anc);
                if (!alist) { alist = []; _ancestorToIdx.set(anc, alist); }
                alist.push(idx);
            }
            if (_glassIO) _glassIO.observe(el);
            if (_glassRO) _glassRO.observe(el);
        }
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
                        continue;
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
    }

    // Temp arrays for z-sorted panel collection
    var _sortIndices = new Int32Array(MAX_PANELS);
    var _sortZ = new Float32Array(MAX_PANELS);
    // Temp storage for unsorted panel data before packing into GPU buffer
    var _sortRects = new Float32Array(MAX_PANELS * 4);
    var _sortExtra = new Float32Array(MAX_PANELS * 4);
    var _sortOR = new Float32Array(MAX_PANELS * 2);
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

        var mainSlideAnimating = _mainEl && (
            _mainEl.classList.contains('tab-exit-forward') ||
            _mainEl.classList.contains('tab-exit-back') ||
            _mainEl.classList.contains('tab-switch-forward') ||
            _mainEl.classList.contains('tab-switch-back'));
        var mainFadeExiting = _mainEl && !mainSlideAnimating && _mainEl.style.opacity === '0';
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
                        _animActive[i] = 1; _rectFresh[i] = 0; _anyAnimating = true;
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
                }
            }
            if (_cachedAnimAncestor[i]) {
                var ancHasAnimIn = _cachedAnimAncestor[i].classList.contains('animate-in');
                if (!ancHasAnimIn) continue;
                // Ancestor just revealed — same async-animationstart race as above.
                // Mark child panel active so its rect is re-read every frame while
                // the ancestor's entrance keyframes play.
                if (!_animActive[i]) { _animActive[i] = 1; _rectFresh[i] = 0; _anyAnimating = true; }
            }
            // Skip main children only when fully invisible (opacity ≈ 0)
            if (mainExiting && _cachedInMain[i] && mainOpacity < 0.01) continue;

            // Viewport cull: IntersectionObserver has marked this panel offscreen.
            // Sticky panels bypass because their viewport position can change on scroll
            // even when the intersection state is stale between callbacks.
            if (!_inViewport[i] && !_cachedSticky[i]) continue;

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
                var rect = _cachedEls[i].getBoundingClientRect();
                rLeft = rect.left; rTop = rect.top; rWidth = rect.width; rHeight = rect.height;
                // Normal flow + sticky panels cache doc-relative top so scroll-only frames
                // can derive viewport top cheaply. Fixed panels cache viewport top directly.
                // curScrollY here is live window.scrollY (read at top of render path) so
                // it's frame-consistent with rect.top above — no cache pollution.
                _rectLeft[i]   = rLeft;
                _rectDocTop[i] = _cachedFixed[i] ? rTop : (rTop + curScrollY);
                _rectWidth[i]  = rWidth;
                _rectHeight[i] = rHeight;
                _rectFresh[i]  = 1;   // time-consistent rect/scrollY pair now cached
                _rectKnown[i]  = 1;
            } else if (stickyArith) {
                // Refresh sticky doc geometry once after layout-dirty (also primes width/height/left).
                if (!_rectFresh[i]) {
                    _refreshStickyDocGeom(i, _cachedEls[i]);
                    var sRect = _cachedEls[i].getBoundingClientRect();
                    _rectLeft[i]   = sRect.left;
                    _rectWidth[i]  = sRect.width;
                    _rectHeight[i] = sRect.height;
                    _rectFresh[i]  = 1;
                    _rectKnown[i]  = 1;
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
            if (rTop + rHeight < -50 || rTop > vpH + 50) continue;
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

            var tv = _cachedTierValues[i];
            // Backdrop-bearing panels show real product imagery — soften the
            // per-tier sat/bright/tint so the picture comes through close to its
            // source instead of being darkened and oversaturated by the glass pass.
            var _tvSat = tv.sat, _tvBright = tv.bright, _tvTint = tv.tint, _tvBlur = tv.blur;
            if (_backdrop.cachedUrl[i]) {
                _tvSat = Math.min(_tvSat, 1.20);
                _tvBright = Math.max(_tvBright, 0.92);
                _tvTint = Math.min(_tvTint, 0.02);
                _tvBlur = -1.0; // sentinel: sample the sharp full-res RT_BACKDROP, not the blurred aurora
            }
            _sortExtra[idx4]     = Math.min(_cachedRadius[i], rWidth * 0.5, rHeight * 0.5);
            _sortExtra[idx4 + 1] = _tvSat;
            _sortExtra[idx4 + 2] = _tvBright;
            _sortExtra[idx4 + 3] = _tvTint;
            _sortBlur[visCount]  = _tvBlur;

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
                if (cached >= 0.99) _fullyOpaque[i] = 1;
            } else {
                _sortOR[or2] = 1.0;
            }
            // Apply main's exit opacity so glass fades with page transition
            if (mainExiting && _cachedInMain[i]) {
                _sortOR[or2] *= mainOpacity;
                _fullyOpaque[i] = 0;
            }
            _cachedOpacity[i] = _sortOR[or2];
            // Smooth reveal fade — lerp toward 1 when mouse inside, 0 when outside.
            // With the fixed key light (_mouseX far off-screen) it stays 0.
            var revealTarget = 0;
            if (_cachedReveal[i] && _mouseX > -9000) {
                if (_mouseX >= rLeft && _mouseX <= rLeft + rWidth &&
                    _mouseY >= rTop && _mouseY <= rTop + rHeight) {
                    revealTarget = 1;
                }
            }
            var revealSpeed = revealTarget ? 3.0 : 4.0;
            _revealAnim[i] += (revealTarget - _revealAnim[i]) * Math.min(revealSpeed * _frameDt, 1.0);
            if (_revealAnim[i] < 0.002) _revealAnim[i] = 0;
            _sortOR[or2 + 1] = _revealAnim[i];

            _sortZ[visCount] = _cachedZIndex[i];
            _sortIndices[visCount] = visCount;
            visCount++;
        }

        // Mark rect cache valid after a full read
        if (freshRead) {
            _rectValid = true;
            _rectScrollY = curScrollY;
        }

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

        // Pack into storage buffer format: rect(4) + extra(4) + opacReveal(2) + scrollPad(2) = 12 floats.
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
            }
        }
    }

    // ====================================================================
    // Render pipeline
    // ====================================================================
    var _auroraFrame = 0;
    var _lastRenderMouseX = -9999, _lastRenderMouseY = -9999;
    var _lastRenderScrollY = 0;

    function render(doAurora, frameScrollY) {
        var canvasTexture;
        try {
            canvasTexture = ctx.getCurrentTexture();
        } catch (e) {
            return; // Canvas lost / swap chain not ready — skip frame
        }
        var canvasView = canvasTexture.createView();

        var encoder = device.createCommandEncoder({ label: 'frame' });

        // Pass 1+2: Aurora + Blur (every 2nd frame, controlled by frame())
        if (doAurora) {
            // Upload aurora uniforms
            for (var i = 0; i < 5; i++) {
                // nodes: vec4(x, y, 0, 0)
                auroraUniformData[i * 4]     = nodes[i].x;
                auroraUniformData[i * 4 + 1] = nodes[i].y;
                auroraUniformData[i * 4 + 2] = 0;
                auroraUniformData[i * 4 + 3] = 0;
                // colors: vec4(lr, lg, lb, k)
                auroraUniformData[20 + i * 4]     = nodes[i].lr;
                auroraUniformData[20 + i * 4 + 1] = nodes[i].lg;
                auroraUniformData[20 + i * 4 + 2] = nodes[i].lb;
                auroraUniformData[20 + i * 4 + 3] = nodes[i].k;
            }
            device.queue.writeBuffer(auroraUniformBuf, 0, auroraUniformData);

            // Pass 1: Aurora → RT_AURORA
            var auroraPass = encoder.beginRenderPass({
                label: 'aurora',
                colorAttachments: [{
                    view: viewAurora,
                    loadOp: 'clear',
                    storeOp: 'store',
                    clearValue: { r: 0, g: 0, b: 0, a: 1 }
                }]
            });
            auroraPass.setPipeline(auroraPipeline);
            auroraPass.setBindGroup(0, auroraBindGroup);
            auroraPass.draw(4);
            auroraPass.end();

            // Pass 1b: Backdrop images → RT_AURORA (preserves aurora via loadOp:'load')
            // Each backdropped panel draws its pre-blurred image into the panel rect with
            // a rounded-rect mask. The subsequent blur passes treat the composite as one
            // image, and the glass shader's refraction + CA samples through it naturally.
            // Backdrop art → RT_BACKDROP (full-res, screen-space), cleared transparent
            // each aurora frame. Art panels sample this sharp instead of the quarter-res
            // blurred aurora; the aurora itself stays a pure gradient (blurs cleanly).
            {
                var bdPass = encoder.beginRenderPass({
                    label: 'backdrop',
                    colorAttachments: [{
                        view: viewBackdrop,
                        loadOp: 'clear',
                        storeOp: 'store',
                        clearValue: { r: 0, g: 0, b: 0, a: 0 }
                    }]
                });
                if (_backdropDrawCount > 0 && backdropPipeline) {
                    bdPass.setPipeline(backdropPipeline);
                    for (var bd = 0; bd < _backdropDrawCount; bd++) {
                        var d4 = bd * 4;
                        backdropScratch[0]  = _backdropDrawRect[d4];
                        backdropScratch[1]  = _backdropDrawRect[d4 + 1];
                        backdropScratch[2]  = _backdropDrawRect[d4 + 2];
                        backdropScratch[3]  = _backdropDrawRect[d4 + 3];
                        backdropScratch[4]  = _backdropDrawRadius[bd];
                        backdropScratch[5]  = _backdropDrawOpacity[bd];
                        backdropScratch[6]  = _backdropDrawTex[bd].aspect || 1.0;
                        backdropScratch[7]  = 0;
                        backdropScratch[8]  = vpW;
                        backdropScratch[9]  = vpH;
                        backdropScratch[10] = 0;
                        backdropScratch[11] = 0;
                        device.queue.writeBuffer(backdropUniformBufs[bd], 0, backdropScratch);
                        var entry = _backdropDrawTex[bd];
                        if (!entry._view) entry._view = entry.tex.createView();
                        var bg = device.createBindGroup({
                            layout: backdropLayout,
                            entries: [
                                { binding: 0, resource: { buffer: backdropUniformBufs[bd] } },
                                { binding: 1, resource: linearSampler },
                                { binding: 2, resource: entry._view }
                            ]
                        });
                        bdPass.setBindGroup(0, bg);
                        bdPass.draw(4);
                    }
                }
                bdPass.end();
            }
            // Signal CSS layer that GPU is currently drawing the backdrop. Re-evaluated
            // every aurora frame so LRU eviction or panel removal flips the class back
            // off and the CSS overlay re-takes over.
            var clsHas = document.documentElement.classList.contains('glass-refract-bd-active');
            var clsWant = _backdropDrawCount > 0;
            if (clsWant && !clsHas) document.documentElement.classList.add('glass-refract-bd-active');
            else if (!clsWant && clsHas) document.documentElement.classList.remove('glass-refract-bd-active');

            // Pass 2: Adaptive Gaussian blur pyramid. blurSteps is the pre-built
            // ordered list: level-0 H/V over the aurora, then per level a box
            // downsample + Gaussian H/V. Each step renders one fullscreen quad into
            // its destination mip; uniforms are baked at resize.
            for (var bs = 0; bs < blurSteps.length; bs++) {
                var step = blurSteps[bs];
                var blurPass = encoder.beginRenderPass({
                    label: 'blur-step ' + bs,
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

        // Upload glass uniforms + panel storage now so BOTH the slope prepass and
        // the glass pass read this frame's scroll/positions (slope VS reuses the
        // glass VS, so a stale upload would lag the slope field by one frame).
        // Capture buffer dirtiness BEFORE the upload consumes it — it's one of
        // the slope field's staleness inputs.
        var panelsChanged = _buffDirty;
        if (panelCount > 0) {
            glassUniformData[0] = vpW;
            glassUniformData[1] = vpH;
            glassUniformData[2] = _mouseX;
            glassUniformData[3] = _mouseY;
            glassUniformData[4] = _time;
            glassUniformData[5] = frameScrollY;   // VS subtracts scrollY * scrollMul
            device.queue.writeBuffer(glassUniformBuf, 0, glassUniformData);
            if (_buffDirty) {
                device.queue.writeBuffer(panelStorageBuf, 0,
                    panelStorageData, 0, panelCount * PANEL_STRIDE);
                _lastBuffPanelCount = panelCount;
                _buffDirty = false;
            }
        }

        // Pass 2c: Slope field — prepass renders each panel's bevel slope into
        // texSlope, then a separable Gaussian (H→scratch, V→texSlope) so the glass
        // pass reads a clean, pre-blurred normal. Gated on its actual inputs
        // (panel cells / scrollY / panelCount / RT recreation): on idle aurora
        // frames panels are static and the cached field is byte-identical, so the
        // three half-res rgba16float passes are skipped entirely.
        if (panelCount > 0 && slopePipeline &&
            (panelsChanged || !_slopeValid ||
             _slopeScrollY !== frameScrollY || _slopePanelCount !== panelCount)) {
            _slopeValid = true;
            _slopeScrollY = frameScrollY;
            _slopePanelCount = panelCount;
            var slopePass = encoder.beginRenderPass({
                label: 'slope',
                colorAttachments: [{
                    view: viewSlope, loadOp: 'clear', storeOp: 'store',
                    clearValue: { r: 0, g: 0, b: 0, a: 0 }
                }]
            });
            slopePass.setPipeline(slopePipeline);
            slopePass.setBindGroup(0, slopeBindGroup);
            slopePass.draw(4, panelCount);
            slopePass.end();

            var slopeH2 = encoder.beginRenderPass({
                label: 'slope-blur-h',
                colorAttachments: [{
                    view: viewSlopeScratch, loadOp: 'clear', storeOp: 'store',
                    clearValue: { r: 0, g: 0, b: 0, a: 0 }
                }]
            });
            slopeH2.setPipeline(gaussFloatPipeline);
            slopeH2.setBindGroup(0, slopeBlurBindH);
            slopeH2.draw(4);
            slopeH2.end();

            var slopeV2 = encoder.beginRenderPass({
                label: 'slope-blur-v',
                colorAttachments: [{
                    view: viewSlope, loadOp: 'clear', storeOp: 'store',
                    clearValue: { r: 0, g: 0, b: 0, a: 0 }
                }]
            });
            slopeV2.setPipeline(gaussFloatPipeline);
            slopeV2.setBindGroup(0, slopeBlurBindV);
            slopeV2.draw(4);
            slopeV2.end();
        }

        // Pass 3: Composite → screen
        // 3a: Blit aurora
        var compositePass = encoder.beginRenderPass({
            label: 'composite',
            colorAttachments: [{
                view: canvasView,
                loadOp: 'clear',
                storeOp: 'store',
                clearValue: { r: 0, g: 0, b: 0, a: 1 }
            }]
        });
        compositePass.setPipeline(blitPipeline);
        compositePass.setBindGroup(0, blitBindGroup);
        compositePass.draw(4);

        // 3b: Glass panels (instanced) — uniforms + storage already uploaded above.
        if (panelCount > 0) {
            compositePass.setPipeline(glassPipeline);
            compositePass.setBindGroup(0, glassBindGroup);
            compositePass.draw(4, panelCount);
        }

        compositePass.end();

        device.queue.submit([encoder.finish()]);
    }

    // ====================================================================
    // Animation loop
    // ====================================================================
    var reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var _prevFrameTime = 0;
    var _frameDt = 0.016;
    var _time = 0;
    // Simulation time: accumulates only capped frame deltas so blob targets never jump
    // ahead of what the spring integrator has actually stepped through. Prevents the
    // "pauses then accelerates" artifact when the main thread drops frames during SPA nav.
    var _simTime = 0;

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
    var AURORA_AWAKE_MS = 5000;
    // Held still while a modal overlay is open (command palette, shortcuts):
    // the page behind sits under a blurred scrim, and typing in the palette
    // would otherwise keep the aurora drifting — every drifting frame re-runs
    // the scrim's blur and the sheet's lens. Set via window.holdAurora(on).
    var _auroraHeld = false;
    window.holdAurora = function (on) { _auroraHeld = !!on; if (!on) wakeAurora(); };
    var _lastActive = performance.now();
    var _drift = 1;                       // 0..1 multiplier on the drift clock
    function wakeAurora() { _lastActive = performance.now(); }
    ['wheel', 'keydown', 'pointerdown', 'touchstart'].forEach(function (ev) {
        window.addEventListener(ev, wakeAurora, { passive: true, capture: true });
    });
    document.addEventListener('htmx:afterSwap', wakeAurora);
    window.addEventListener('resize', wakeAurora);
    window.wakeAurora = wakeAurora;

    function frame(t) {
        if (!reduced) requestAnimationFrame(frame);
        if (document.hidden) return; // rAF barely fires here anyway — belt and braces

        // Drive Lenis and drain queued row mutations BEFORE the pause gate:
        // pauseGlass() exists to keep GPU work off the nav critical path, but the
        // pause spans the whole SPA fetch window (exit anim -> response -> swap) —
        // scroll must stay alive through it. lenis.raf is ~free when not scrolling.
        window.__glassDrivesLenis = true;
        if (window.lenis && !window.__lenisOwnRaf) window.lenis.raf(t);
        var q = window.__rowMutationQueue;
        if (q && q.length) {
            for (var mi = 0; mi < q.length; mi++) { try { q[mi](); } catch (_) {} }
            q.length = 0;
        }

        // Skip all GPU/render work while paused (SPA nav) or hidden (tab switch).
        // Canvas holds its last presented frame — no blank flash, zero GPU submissions.
        if (_glassPaused) return;

        _frameDt = _prevFrameTime ? Math.min((t - _prevFrameTime) * 0.001, 0.1) : 0.016;
        _prevFrameTime = t;
        _time = t * 0.001;

        // Scrolling counts as activity (Lenis owns wheel → scroll, so read its value).
        var lenisNow = window.lenis;
        var syNow = lenisNow ? lenisNow.scroll : _cachedScrollY;
        if (syNow !== _lastRenderScrollY) _lastActive = performance.now();
        var awake = !_auroraHeld && performance.now() - _lastActive < AURORA_AWAKE_MS;
        // Ease in quickly on input, out slowly at rest (time constants in s).
        // Held (a modal overlay opening): settle in ~0.3s, not ~3s. A drifting
        // aurora presents a frame every other vsync, and each one re-runs the
        // scrim's full-screen blur and the morph ghost's lens on top of the
        // morph's own frames — on the iGPU that alone dropped ~1 frame in 8 of
        // the Ctrl+K open. Under the scrim's blur fading in, the quicker
        // settle doesn't read.
        var tau = awake ? 0.4 : (_auroraHeld ? 0.1 : 1.1);
        _drift += ((awake ? 1 : 0) - _drift) * (1 - Math.exp(-_frameDt / tau));
        if (!awake && _drift < 0.002) _drift = 0;
        _simTime += _frameDt * _drift;  // ≤100ms per frame — never wall-clock jumps

        resizeTargets();
        var auroraLive = _drift > 0 || _nodesMoving;
        if (auroraLive) updatePhysics(_simTime);

        // Determine aurora parity before any early-return so the counter stays accurate.
        // When a backdrop panel *moves* (scroll, entrance), run the aurora block
        // every frame: the backdrop draw lives inside it and tracks the panel's
        // position, so a half-rate aurora produces visible lag where the glass
        // panel moves at full rate but the refracted image inside still
        // references the previous frame's RT_BLUR. A panel at rest is fine at the
        // drift's 30Hz, and a still aurora needs no pass at all.
        var parity = (_auroraFrame++ & 1) === 0;
        var doAurora = (auroraLive && parity) ||
            (_backdropDrawCount > 0 && (_anyAnimating || syNow !== _lastRenderScrollY));

        // Cooldown: skip heavy layout work for a few frames after DOM changes
        if (_layoutCooldown > 0) { _layoutCooldown--; render(doAurora, _cachedScrollY); return; }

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
        var jsMotion = _jsMoving.size > 0 || _forceFrames > 0;
        if (!doAurora && !_anyAnimating && !jsMotion &&
            frameScrollY === _lastRenderScrollY &&
            _mouseX === _lastRenderMouseX && _mouseY === _lastRenderMouseY) return;

        // Rebuild the panel cache only on frames that will actually render. Aurora
        // frames bypass the early-return above, so cache stays in sync within ≤16ms
        // of any DOM mutation that flipped _layoutDirty.
        // Windowed registry (infinite scroll): when the cache was capped to a
        // window around the viewport, re-center it as the user nears its edge.
        // Scroll frames never take the idle early-return above, so this check
        // runs on every frame where it could possibly flip.
        if (core.cacheWindowStale(frameScrollY, window.innerHeight)) _layoutDirty = true;
        if (_layoutDirty) cacheElements();

        collectPanels(frameScrollY);
        _collectBackdrops(frameScrollY);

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
            if (_revealAnim[_ai] > 0.002) { _anyAnimating = true; _wakeBy = ['reveal', _ai]; break; }
        }


        // Secondary render-skip: ran collectPanels but output would still be identical.
        if (!doAurora) {
            // Compare against scroll at last render, not at last rect-read — _rectScrollY
            // is updated inside collectPanels() so it would match window.scrollY on the
            // same frame, masking the position change and skipping visible scroll updates.
            var canSkip = frameScrollY === _lastRenderScrollY;
            if (canSkip) {
                for (var _sci = 0; _sci < _cachedEls.length; _sci++) {
                    if (_revealAnim[_sci] > 0.002) { canSkip = false; break; }
                    if (_cachedAnimIn[_sci] && !_fullyOpaque[_sci] && _drawnNow[_sci]) { canSkip = false; break; }
                }
            }
            if (canSkip && (_mouseX !== _lastRenderMouseX || _mouseY !== _lastRenderMouseY)) canSkip = false;
            if (canSkip && jsMotion) canSkip = false;
            if (canSkip) return;
        }

        if (_forceFrames > 0) _forceFrames--;
        render(doAurora, frameScrollY);
        _lastRenderScrollY = frameScrollY;
        _lastRenderMouseX = _mouseX;
        _lastRenderMouseY = _mouseY;
    }

    // ====================================================================
    // All four pipelines compile in parallel off the JS thread.
    // The initial render is deferred until they all resolve — on iGPU this avoids
    // blocking the main thread during driver JIT compilation (can be 100-500ms).
    // The CSS aurora background remains visible underneath the hidden canvas,
    // so the page is never blank while shaders compile.
    // ====================================================================
    Promise.all([
        createFullscreenPipelineAsync('aurora', AURORA_FS_WGSL, auroraLayout, halfResFormat, null),
        createFullscreenPipelineAsync('blit',   BLIT_FS_WGSL,   blitLayout,   presentFormat, null),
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
            primitive: { topology: 'triangle-strip' }
        }),
        device.createRenderPipelineAsync({
            label: 'backdrop',
            layout: device.createPipelineLayout({ bindGroupLayouts: [backdropLayout] }),
            vertex: { module: backdropModule, entryPoint: 'vs' },
            fragment: {
                module: backdropModule,
                entryPoint: 'fs',
                targets: [{
                    format: backdropFormat,
                    blend: {
                        // Pre-multiplied alpha — color already includes alpha factor
                        color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
                        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }
                    }
                }]
            },
            primitive: { topology: 'triangle-strip' }
        }),
        device.createRenderPipelineAsync({
            label: 'slope',
            layout: device.createPipelineLayout({ bindGroupLayouts: [slopeLayout] }),
            vertex: { module: slopeModule, entryPoint: 'vs' },
            fragment: {
                module: slopeModule,
                entryPoint: 'fs',
                targets: [{
                    format: slopeFormat,
                    blend: {
                        // Pre-multiplied alpha — slope is stored × fill, so non-fill
                        // fragments (alpha 0) leave the field untouched.
                        color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
                        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }
                    }
                }]
            },
            primitive: { topology: 'triangle-strip' }
        }),
        // Gaussian blur targeting the float slope field.
        createFullscreenPipelineAsync('gaussFloat', GAUSS_FS_WGSL, blurLayout, slopeFormat, null)
    ]).then(function (pipelines) {
        auroraPipeline    = pipelines[0];
        blitPipeline      = pipelines[1];
        gaussPipeline     = pipelines[2];
        glassPipeline     = pipelines[3];
        backdropPipeline  = pipelines[4];
        slopePipeline     = pipelines[5];
        gaussFloatPipeline = pipelines[6];

        // First render — deferred one frame so the browser can paint LCP first.
        requestAnimationFrame(function () {
            resizeTargets();
            updatePhysics(0);
            cacheElements();
            var initScY = window.scrollY;
            collectPanels(initScY);
            _auroraFrame = 0; // ensure first render includes aurora pass
            render(true, initScY);

            // Fade in canvas over the CSS aurora now that glass is ready
            canvas.style.opacity = '1';
            var _hideStyle = document.getElementById('aurora-canvas-hide');
            if (_hideStyle) _hideStyle.remove();

            if (!reduced) requestAnimationFrame(frame);
        });
    }).catch(function (err) {
        console.error('[glass-webgpu] pipeline compilation failed:', err);
        // CSS aurora background remains visible — page is still usable without glass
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
            updatePhysics(_simTime);  // resume from where simulation left off — no jump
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
            sessionStorage.setItem('aurora', JSON.stringify(nodes.map(function (n) {
                return { x: n.x, y: n.y, vx: n.vx, vy: n.vy };
            })));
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
        if (_glassPaused) return;
        _layoutDirty = false;
        _layoutCooldown = 0;
        cacheElements();
        collectPanels();
    };
    window.pauseGlass = function () { _glassPaused = true; };
    window.resumeGlass = function () {
        _glassPaused = false;
        _layoutDirty = true;
        _prevFrameTime = 0; // discard gap so first resumed frame gets a clean 16ms delta
    };
    // Lightweight rect-only invalidation — use for show/hide toggles where the
    // element list hasn't changed. Avoids the expensive cacheElements re-scan.
    window.invalidateGlassRects = function () { _rectValid = false; _rectFresh.fill(0); _forceFrames = 2; };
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
            else if (el && typeof el.contains === 'function') {
                for (var k = 0; k < _cachedEls.length; k++) if (el.contains(_cachedEls[k])) _rectFresh[k] = 0;
            }
            _forceFrames = 2;   // draw the resting position
        }
        _anyAnimating = true;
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
        } else {
            document.documentElement.classList.add('glass-refract');
        }
        _layoutDirty = true;
    }
    handleMobile(mobileQuery);
    mobileQuery.addEventListener('change', handleMobile);

    })(); // end async init()
})();
