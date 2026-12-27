// === init.js ===
// Single DOMContentLoaded handler: bootstraps all page modules.
// Must be the last file in the concat order.

// Run `start` once the page draws smoothly: two frames in a row on time. A full
// load does its heavy one-time work right here (script setup, the first glass
// pass, the GPU renderer's first frame), and an entrance started meanwhile got a
// handful of frames. Capped, so content is never held back for long.
const SETTLE_CAP = 350;
function whenSettled(start) {
    let last = 0, smooth = 0, done = false;
    const go = () => { if (!done) { done = true; start(); } };
    const frame = (t) => {
        if (done) return;
        smooth = last && t - last < 24 ? smooth + 1 : 0;
        last = t;
        if (smooth >= 2) go(); else requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    setTimeout(go, SETTLE_CAP);   // also when no frames come (background tab)
}

document.addEventListener('DOMContentLoaded', () => {
    // Match the SPA re-init priority split on full page loads:
    // shell + entrance now, visual helpers next frame, heavier page utilities
    // after the entrance cascade has had room to breathe.
    const idle = window.requestIdleCallback || ((cb) => setTimeout(cb, 16));
    const CASCADE_WAIT = 680;

    initLiquidGlass();
    Press.init();
    Segmented.init();   // before the GPU glass scan below: it adds the .seg track
    initNavPillTrack();
    initScrollNav();
    initCmdPalette();
    initHotkeys();

    if (window.resumeGlass) window.resumeGlass();
    if (window.prewarmGlassPanels) window.prewarmGlassPanels();

    initPageEntrance();
    // Restore saved table/grid state before entrance classes are applied so the
    // first visible library view is the user's chosen view.
    restoreLibraryView();
    whenSettled(() => {
        initScrollAnimations();
        initCaptureGroupAnimations();
        initTrophyWall();
    });

    whenSettled(() => requestAnimationFrame(() => {
        initRevealHighlight();
        fireCompletionConfetti();

        Rehearse.schedule(1500);   // after the entrance
        animateCountUp();
        initHeatmapTooltip();
        initProfileCharts();
        initClickableRows();
        initBlurhash();
        initAmbientGlow();
        initOffscreenAnimationPause();

        setTimeout(() => idle(() => {
            initRowScrollReveal();
            initEdgeScale();
            initTimelineCalendar();
            initTimelineContinuationFix();
            if (typeof prewarmCapturesOffView === 'function') prewarmCapturesOffView();
            if (typeof updateExportLinks === 'function') updateExportLinks();
            if (document.body.classList.contains('auto-fetch-friends')) fetchFriends();
        }), CASCADE_WAIT);
    }));
});
