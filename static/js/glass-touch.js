/*
 * The light under the pointer. As on Apple's glass it starts right where you touch, spreads
 * through the element and onto the glass beside it: faint while you point, a flare while you
 * press. It is in the glass (glass-core.js, stage touchLight), under the text and the pictures,
 * so a table row can have it too, and the edge of the glass catches it.
 *
 * This file only knows where the light is and how strong. Nothing is drawn while it is still.
 */
(function (global) {
    'use strict';

    var POINT = 0.62, PRESS = 1.25;        // how strong, pointed at and pressed
    var NEAR = 88, WIDE = 250;          // px it reaches (one sigma)
    var FOLLOW_S = 0.045;               // it glides after the pointer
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
            x: 0, y: 0, on: 0, reach: NEAR, lift: 0,    // for the shader
            busy: false,
            // A light of its own, not under the pointer: it comes up at (x, y), spreads, and goes.
            flare: function (x, y) {
                if (held > 0) return;           // somebody presses
                tx = api.x = x;
                ty = api.y = y;
                held = 0.32;
                hooks.wake();
            },
            // Once a frame.
            step: function (dt) {
                if (held > 0) held -= dt;
                var down = held > 0, to = down ? PRESS : over && !hooks.passing() ? POINT : 0;
                api.x = toward(api.x, tx, dt, FOLLOW_S, 0.2);
                api.y = toward(api.y, ty, dt, FOLLOW_S, 0.2);
                api.on = toward(api.on, to, dt, down ? FLARE_S : to > api.on ? ON_S : OFF_S, 0.004);
                api.reach = toward(api.reach, down ? WIDE : NEAR, dt, down ? REACH_S : OFF_S, 0.5);
                api.lift = toward(api.lift, down ? 1 : 0, dt, down ? FLARE_S : OFF_S, 0.004);
                api.busy = api.on !== to || held > 0 && held < 1e6 || api.on > 0 && (api.x !== tx || api.y !== ty || api.reach !== (down ? WIDE : NEAR));
            }
        };
        function onGlass(t) {
            return t && t.closest && !t.closest('[data-liquid], [inert]') && t.closest(hooks.glass);
        }
        function at(e) {
            tx = e.clientX;
            ty = e.clientY;
            if (api.on < 0.02) { api.x = tx; api.y = ty; }      // it comes up where the pointer is
        }
        function move(e) {
            var was = over;
            if (held === Infinity && !e.buttons) held = 0.001;      // let go outside the window
            over = (e.pointerType !== 'touch' || held > 0) && !!onGlass(e.target);
            if (!over && !was && !api.on) return;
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
