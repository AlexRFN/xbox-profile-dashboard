/*
 * The light under the pointer. As on Apple's glass it starts right where you touch, spreads
 * through the element and onto the glass beside it, and runs along the edges that face it.
 * It is in the glass: under the text and the pictures, so a table row can have it too.
 *
 * Two lights. The one you point with (`point`) has a small canvas of its own that goes along
 * with it (glass-webgpu.js drawSpot): while only the pointer moves, nothing else is drawn. The
 * flare of a press (`on`) is part of the glass itself, which moves then anyway.
 *
 * This file only knows where the light is and how strong. Nothing is drawn while it is still.
 */
(function (global) {
    'use strict';

    var PRESS = 0.95;                   // how strong the flare is
    var NEAR = 88, WIDE = 250;          // px it reaches (one sigma), as it starts and spread
    var FOLLOW_S = 0.028, TRAIL_S = 0.085;      // the light keeps up with the pointer, its glow comes after
    var ON_S = 0.09, FLARE_S = 0.05, OFF_S = 0.13, REACH_S = 0.13;   // over when the springs are (hover.js, press.js)
    var LEAST = 0.11;                   // s a press shines, however short the click: as long as it sinks (press.js MIN_HOLD)

    function toward(v, to, dt, tau, eps) {
        var n = v + (to - v) * (1 - Math.exp(-dt / tau));
        return Math.abs(to - n) < eps ? to : n;
    }

    // hooks: glass (selector of what has GPU glass), wake() - ask for frames, passing() - the page scrolls: what is
    // under the pointer only passes by
    function create(hooks) {
        var tx = 0, ty = 0, over = false, held = 0;
        var api = {
            x: 0, y: 0, glowX: 0, glowY: 0, point: 0, on: 0, reach: NEAR, lift: 0,      // for the shaders
            busy: false, pointing: false,       // the glass has to be drawn; only the pointer's own light has
            // A light of its own, not under the pointer: it comes up at (x, y), spreads, and goes.
            flare: function (x, y) {
                if (held > 0) return;           // somebody presses
                tx = api.x = api.glowX = x;
                ty = api.y = api.glowY = y;
                held = 0.32;
                hooks.wake();
            },
            // Once a frame.
            step: function (dt) {
                if (held > 0) held -= dt;
                var down = held > 0, to = down ? PRESS : 0, seen = over && !hooks.passing() ? 1 : 0;
                api.x = toward(api.x, tx, dt, FOLLOW_S, 0.1);
                api.y = toward(api.y, ty, dt, FOLLOW_S, 0.1);
                api.glowX = toward(api.glowX, tx, dt, TRAIL_S, 0.2);
                api.glowY = toward(api.glowY, ty, dt, TRAIL_S, 0.2);
                api.point = toward(api.point, seen, dt, seen ? ON_S : OFF_S, 0.004);
                api.on = toward(api.on, to, dt, down ? FLARE_S : OFF_S, 0.004);
                api.reach = toward(api.reach, down ? WIDE : NEAR, dt, down ? REACH_S : OFF_S, 0.5);
                api.lift = toward(api.lift, down ? 1 : 0, dt, down ? FLARE_S : OFF_S, 0.004);
                var moves = api.x !== tx || api.y !== ty;
                api.busy = api.on !== to || held > 0 && held < 1e6 || api.on > 0 && (moves || api.reach !== (down ? WIDE : NEAR));
                api.pointing = api.point !== seen || api.point > 0 && (moves || api.glowX !== tx || api.glowY !== ty);
            }
        };
        function onGlass(t) {
            return t && t.closest && !t.closest('[data-liquid], [inert]') && t.closest(hooks.glass);
        }
        function at(e) {
            tx = e.clientX;
            ty = e.clientY;
            if (api.on < 0.02 && api.point < 0.02) { api.x = api.glowX = tx; api.y = api.glowY = ty; }      // it comes up where the pointer is
        }
        function move(e) {
            var was = over;
            if (held === Infinity && !e.buttons) held = 0.001;      // let go outside the window
            over = (e.pointerType !== 'touch' || held > 0) && !!onGlass(e.target);
            if (!over && !was && !api.on && !api.point) return;
            at(e);
            hooks.wake();
        }
        function down(e) {
            var panel = !e.button && onGlass(e.target);
            if (!panel || (global.Press && !Press.takes(e.target, panel))) return;
            at(e);
            held = Infinity;
            hooks.wake();
        }
        function up(e) {
            if (!(held > 0)) return;
            held = Math.max(0.001, LEAST - (e.timeStamp - since) / 1000);
            if (e.pointerType === 'touch') over = false;
            hooks.wake();
        }
        var since = 0;
        document.addEventListener('pointerover', move, { passive: true });
        document.addEventListener('pointermove', move, { passive: true });
        document.addEventListener('pointerdown', function (e) { since = e.timeStamp; down(e); }, { passive: true });
        ['pointerup', 'pointercancel'].forEach(function (t) { document.addEventListener(t, up, { passive: true }); });
        document.documentElement.addEventListener('pointerleave', function () { over = false; hooks.wake(); });
        return api;
    }

    global.__glassTouch = { create: create };
})(window);
