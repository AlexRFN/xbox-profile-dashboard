// === sync.js ===
// SSE stream reader, unified sync (syncAll), friends refresh.
// globals: syncAll, fetchFriends
// uses: _abortActiveStream, _activeStreamAbort (module-level state), _readSSEStream

// Active AbortController for any running SSE stream. Cancelled on new stream start or page unload.
let _activeStreamAbort = null;

function _abortActiveStream() {
    if (_activeStreamAbort) {
        _activeStreamAbort.abort();
        _activeStreamAbort = null;
    }
}

// Abort any active stream when the user navigates away.
window.addEventListener('pagehide', _abortActiveStream);

// Shared logic for POST-based SSE endpoints (bulk details, smart sync, captures sync).
// Calls onMessage(data) for each parsed SSE event; returns when stream ends.
// Pass signal from an AbortController to support cancellation.
async function _readSSEStream(url, onMessage, signal = null) {
    const resp = await fetch(url, { method: 'POST', signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop();

            for (const line of lines) {
                if (!line.startsWith('data: ')) continue;
                try { onMessage(JSON.parse(line.slice(6))); }
                catch (e) { /* ignore parse errors */ }
            }
        }
    } finally {
        reader.releaseLock();
    }
}

// Short result label for a finished sync: "✓ 12 games · 30 captures" / "✓ Up to date".
const _CHECK_ICON = '<svg class="icon" width="14" height="14" aria-hidden="true"><use href="/static/img/icons.svg#icon-check"></use></svg>';
function _syncResultLabel(games, shots, whole = true) {
    const parts = [];
    if (games > 0) parts.push(`${games} game${games === 1 ? '' : 's'}`);
    if (shots > 0) parts.push(`${shots} capture${shots === 1 ? '' : 's'}`);
    const span = document.createElement('span');
    span.textContent = parts.length ? parts.join(' · ') : whole ? 'Up to date' : 'Not complete';
    return { html: (whole ? _CHECK_ICON : '') + span.outerHTML };
}

// --- Unified Sync (single button: library + friends + games + captures) ---
// The button morphs through the run (morph.js): label + width spring between
// phases, progress fills the capsule, the result swells in, and a run that
// changed data swaps the page in place (softRefresh) instead of reloading it.
async function syncAll() {
    const btn = document.getElementById('sync-btn');
    const progress = document.getElementById('sync-progress');
    if (!btn) return;
    if (Morph.isBusy(btn)) return;   // e.g. Ctrl+K "Sync" while one is running

    _abortActiveStream();
    const ctl = new AbortController();
    _activeStreamAbort = ctl;

    Morph.busy(btn, true);
    Morph.label(btn, 'Scanning…');
    Morph.caption(progress, '');

    let result = null;
    try {
        await _readSSEStream('/api/sync', (data) => {
            if (data.type === 'phase') {
                Morph.label(btn, data.message.replace(/\.\.\.$/, '…'));
                if (data.phase !== 'games') Morph.progress(btn, null);
            } else if (data.type === 'progress') {
                if (data.phase === 'games') {
                    Morph.label(btn, `Updating ${data.done}/${data.total} games…`);
                    Morph.progress(btn, data.total ? data.done / data.total : null);
                    Morph.caption(progress, `${data.game} (${data.reason})`);
                } else if (data.phase === 'captures') {
                    Morph.label(btn, `Captures page ${data.page}…`);
                    Morph.caption(progress, `${data.fetched} screenshots`);
                }
            } else if (data.type === 'finished') {
                result = data;
                updateRateBadge(data.rate_used);
                _invalidateGameIndex();
            }
        }, ctl.signal);
    } catch (e) {
        if (e.name !== 'AbortError') result = { ok: false, message: 'Error: ' + e.message };
    } finally {
        if (_activeStreamAbort === ctl) _activeStreamAbort = null;
    }

    Morph.caption(progress, '');
    if (!result) { Morph.reset(btn); return; }   // aborted (navigated away)

    if (result.ok === false) {
        // The reason goes under the button when there's a caption line; a toast
        // would cover the button for its whole 8s.
        if (progress) Morph.caption(progress, result.message, 'err');
        else showToast(result.message, true);
        btn.title = result.message;
        await Morph.finish(btn, 'Sync failed', 'err', 5000);
        if (!Morph.isBusy(btn)) { Morph.caption(progress, ''); btn.removeAttribute('title'); }
        return;
    }

    // The result lives on the button, with the full summary in the caption under
    // it. A toast only for a partial run (failed / remaining games): it lands in
    // the top-right corner, right over this button and its result.
    if (result.status === 'partial') showToast(result.message, 'warning');
    Morph.caption(progress, result.message);
    const whole = result.status !== 'partial', games = result.games_updated || 0, shots = result.screenshots_synced || 0;
    if (games > 0 || shots > 0) {
        // Hold the result, then the page swaps itself out (the button arrives
        // idle with the fresh content).
        Morph.finish(btn, _syncResultLabel(games, shots, whole), whole ? 'ok' : 'warn', -1);
        softRefresh(1600);
    } else {
        await Morph.finish(btn, _syncResultLabel(0, 0, whole), whole ? 'ok' : 'warn', 2400);
        if (!Morph.isBusy(btn)) Morph.caption(progress, '');
    }
}

// --- Friends refresh ---
async function fetchFriends() {
    const btn = document.getElementById('sync-friends-btn');
    if (!btn || Morph.isBusy(btn)) return;
    Morph.busy(btn, true);
    Morph.label(btn, 'Loading…');
    try {
        const resp = await fetch('/api/friends/refresh', { method: 'POST' });
        const data = await resp.json();
        if (data.success) {
            // "Loaded 42 friends." becomes the button's result; no toast over it.
            const span = document.createElement('span');
            span.textContent = String(data.message || 'Updated').replace(/\.$/, '');
            updateRateBadge(data.rate_used);
            Morph.finish(btn, { html: _CHECK_ICON + span.outerHTML }, 'ok', -1);
            if (data.count) softRefresh(1200);      // with none the page asks for them as it loads: again and again
        } else {
            showToast(data.message, true);
            Morph.finish(btn, 'Failed', 'err', 2600);
        }
    } catch (e) {
        showToast('Error: ' + e.message, true);
        Morph.finish(btn, 'Failed', 'err', 2600);
    }
}
