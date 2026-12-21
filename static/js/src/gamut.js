// === gamut.js ===
// Colour-correct filters on wide-gamut screens.
//
// On a wide-gamut display Chromium rasters and composites the page in
// Display P3 (measured on a P3 OLED: sRGB red reaches the screen as P3
// 234,51,34), and runs every filter — SVG primitives and CSS saturate()
// alike — on those P3 numbers, `color-interpolation-filters: sRGB`
// notwithstanding. Per-channel steps then mean something else: saturate(1.6)
// turned sRGB green 61,255,0 instead of 117,251,76 (past the sRGB gamut), a
// tone/gamma curve lifted its zero channels into a minty wash (195,255,156),
// and hues leaned toward the P3 primaries. Every look was designed on sRGB
// numbers, so on such screens each colour chain is wrapped:
// P3 → sRGB, the designed steps, → P3. Each conversion is ONE feColorMatrix
// run in linearRGB (Chromium linearises, applies the 3×3 and re-encodes in a
// single pass — no 8-bit linear intermediate, measured: no banding in the
// darks). The wrapped steps then match the sRGB spec to 1-3 levels.
//
// `(color-gamut: p3)` is exactly the switch: with --force-color-profile=srgb
// or --force-raster-color-profile=srgb Chromium rasters in sRGB, filters are
// already right, and the query reports false — nothing is wrapped.
//
// Not fixable from the page: opacity and mix-blend-mode compositing also
// happen on P3 numbers (50% of two saturated colours lands up to ~47 levels
// off the sRGB answer). Only --force-raster-color-profile=srgb changes that.
const Gamut = (() => {
    const NS = 'http://www.w3.org/2000/svg';
    // Linear-light D65 matrices between the sRGB and Display P3 primaries.
    const P3_TO_SRGB = '1.224940 -0.224940 0 0 0  -0.042057 1.042057 0 0 0  -0.019638 -0.078636 1.098274 0 0  0 0 0 1 0';
    const SRGB_TO_P3 = '0.822462 0.177538 0 0 0  0.033194 0.966806 0 0 0  0.017083 0.072397 0.910520 0 0  0 0 0 1 0';

    const chromium = (() => {
        const brands = (navigator.userAgentData && navigator.userAgentData.brands) || [];
        return brands.length ? brands.some((b) => /Chromium/i.test(b.brand)) : /\bChrom(e|ium)\//.test(navigator.userAgent);
    })();
    const mq = window.matchMedia ? window.matchMedia('(color-gamut: p3)') : null;
    const wide = () => !!(chromium && mq && mq.matches);

    const mk = (tag, attrs) => {
        const e = document.createElementNS(NS, tag);
        for (const k in attrs) e.setAttribute(k, attrs[k]);
        return e;
    };
    // Conversion primitives for an SVG filter graph (attrs: in / result).
    const toSrgb = (attrs) => mk('feColorMatrix', Object.assign({ type: 'matrix', values: P3_TO_SRGB, 'color-interpolation-filters': 'linearRGB' }, attrs));
    const toDisplay = (attrs) => mk('feColorMatrix', Object.assign({ type: 'matrix', values: SRGB_TO_P3, 'color-interpolation-filters': 'linearRGB' }, attrs));

    const subs = new Set();
    const onChange = (fn) => subs.add(fn);

    // ---- CSS saturate(). Stylesheets write `var(--satf-NAME, saturate(X))`:
    // the fallback is the plain function, and on a P3-raster Chromium the
    // variable points at a wrapped SVG saturate instead. NAME is the amount
    // with '_' for '.', or a glass token (amount from --glass-sat-NAME).
    // tests/test_liquid_glass.py keeps this list and the stylesheets in step.
    const SAT_NAMES = ['1_2', '1_3', '1_4', '1_5', '1_55', '1_65', '2',
        'substrate', 'surface', 'chrome', 'control', 'overlay', 'button'];
    let svg = null;
    function satDefs() {
        if (svg && svg.isConnected) return svg;
        svg = mk('svg', { 'aria-hidden': 'true', width: '0', height: '0' });
        // Not display:none — Chromium drops filters defined inside a non-rendered SVG.
        svg.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
        const rootCs = getComputedStyle(document.documentElement);
        for (const name of SAT_NAMES) {
            const amount = /^\d/.test(name)
                ? parseFloat(name.replace('_', '.'))
                : parseFloat(rootCs.getPropertyValue('--glass-sat-' + name));
            if (!(amount >= 0)) continue;
            // Generous region: element filters (blurred hero art) spill past the box.
            const f = mk('filter', { id: 'gsat-' + name, x: -1, y: -1, width: 3, height: 3, 'color-interpolation-filters': 'sRGB' });
            f.appendChild(toSrgb({ result: 's' }));
            f.appendChild(mk('feColorMatrix', { in: 's', type: 'saturate', values: amount, result: 't' }));
            f.appendChild(toDisplay({ in: 't' }));
            svg.appendChild(f);
        }
        document.body.appendChild(svg);
        return svg;
    }
    function applyCss() {
        const st = document.documentElement.style;
        const on = wide();
        if (on) satDefs();
        for (const name of SAT_NAMES) {
            if (on) st.setProperty('--satf-' + name, 'url(#gsat-' + name + ')');
            else st.removeProperty('--satf-' + name);
        }
    }

    const init = () => {
        applyCss();
        if (mq && mq.addEventListener) {
            mq.addEventListener('change', () => {
                applyCss();
                const w = wide();
                for (const fn of subs) fn(w);
            });
        }
    };
    if (document.body) init();
    else document.addEventListener('DOMContentLoaded', init, { once: true });

    return { wide, toSrgb, toDisplay, onChange, SAT_NAMES };
})();
window.Gamut = Gamut;
