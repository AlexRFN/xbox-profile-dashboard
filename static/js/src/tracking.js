// === tracking.js ===
// Game tracking: status pill cycling, star rating, self-saving tracking card,
// per-game detail fetch, random backlog picker.
// globals: cycleStatus, setRating, trackSave, trackNotes, fetchGameDetails, randomBacklogGame

const statusCycle = ['unset', 'backlog', 'playing', 'finished', 'dropped'];
const statusLabels = { unset: 'Set', backlog: 'Backlog', playing: 'Playing', finished: 'Finished', dropped: 'Dropped' };

async function updateStatus(titleId, status) {
    const resp = await fetch(`/api/game/${titleId}/tracking`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
}

// --- Cycle status via pill click ---
function cycleStatus(event, titleId, currentStatus) {
    event.stopPropagation();
    const idx = statusCycle.indexOf(currentStatus);
    const next = statusCycle[(idx + 1) % statusCycle.length];
    const btn = event.currentTarget;
    const prevOnclick = btn.getAttribute('onclick');

    // Optimistic update. The pill morphs: its colour transitions, the label
    // crossfades while the width springs, and it swells once like a released
    // glass press. (It used to re-spawn from 60% scale — pill-pop — and a toast
    // confirmed every click.)
    const setPill = (status) => {
        statusCycle.forEach(s => btn.classList.remove(`status-pill-${s}`));
        btn.classList.add(`status-pill-${status}`);
        btn.dataset.status = status;
        Morph.label(btn, statusLabels[status]);
    };
    setPill(next);
    Morph.swell(btn);
    btn.setAttribute('onclick', `cycleStatus(event, '${titleId}', '${next}')`);

    updateStatus(titleId, next).catch(() => {
        showToast('Failed to update status', true);
        setPill(currentStatus);
        btn.setAttribute('onclick', prevOnclick);
    });
}

// --- Star rating ---
function setRating(value, save) {
    const container = document.getElementById('track-rating');
    if (!container) return;
    if (save) trackSave({ rating: value || null });
    container.dataset.rating = value;
    container.querySelectorAll('.star').forEach(star => {
        const v = parseInt(star.dataset.value);
        const svg = star.querySelector('svg');
        if (v <= value) {
            star.classList.add('active');
            svg.setAttribute('fill', 'currentColor');
        } else {
            star.classList.remove('active');
            svg.setAttribute('fill', 'none');
        }
    });
    // Show/hide clear button: it grows in beside the stars and collapses away.
    let clearBtn = container.querySelector('.star-clear:not(.is-leaving)');
    if (value > 0 && !clearBtn) {
        clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'star-clear';
        clearBtn.textContent = '\u00d7';
        clearBtn.title = 'Clear rating';
        clearBtn.onclick = () => setRating(0, true);
        clearBtn.style.display = 'none';
        container.appendChild(clearBtn);
        Morph.show(clearBtn, true);
    } else if (value === 0 && clearBtn) {
        clearBtn.classList.add('is-leaving');
        Morph.remove(clearBtn);
    }
}

// --- Tracking on the game page: every change saves itself ---
// Only the changed field is sent; the server leaves the rest as it is.
let _trackHide = 0;
async function trackSave(fields) {
    const card = document.getElementById('track-card');
    if (!card) return;
    const state = document.getElementById('track-state');
    const say = (text, cls) => {
        clearTimeout(_trackHide);
        if (!state || !state.isConnected) return;
        state.textContent = text;
        state.className = 'track-state small is-on' + (cls ? ' ' + cls : '');
        if (cls !== 'is-err') _trackHide = setTimeout(() => state.classList.remove('is-on'), 1800);
    };
    try {
        // keepalive: a note typed just before leaving the page still arrives.
        const resp = await fetch(`/api/game/${card.dataset.titleId}/tracking`, {
            method: 'PUT',
            keepalive: true,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(fields),
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        say('Saved');
    } catch (e) {
        say('Not saved: ' + e.message, 'is-err');
    }
}

// Notes: saved shortly after typing stops, or at once on leaving the field.
let _trackNotesTimer = 0, _trackNotesPending = null;
function _trackNotesFlush() {
    clearTimeout(_trackNotesTimer);
    if (_trackNotesPending === null) return;
    const notes = _trackNotesPending;
    _trackNotesPending = null;
    trackSave({ notes });
}
function trackNotes(el, now) {
    if (!now) {
        _trackNotesPending = el.value;
        clearTimeout(_trackNotesTimer);
        _trackNotesTimer = setTimeout(_trackNotesFlush, 700);
    } else _trackNotesFlush();
}
window.addEventListener('pagehide', _trackNotesFlush);

// --- Fetch game details (stats + achievements) ---
// Same morph as Sync: busy fill on the button, result in place, then the page
// swaps in fresh (softRefresh). The status line under it fades with its text.
async function fetchGameDetails(titleId) {
    const btn = document.getElementById('fetch-details-btn');
    const statusEl = document.getElementById('fetch-status');
    if (btn && Morph.isBusy(btn)) return;
    if (btn) { Morph.busy(btn, true); Morph.label(btn, 'Fetching…'); }
    Morph.caption(statusEl, '');

    const fail = (msg) => {
        Morph.caption(statusEl, msg, 'err');
        if (btn) Morph.finish(btn, 'Fetch failed', 'err', 2600);
        else showToast(msg, true);
    };
    try {
        const resp = await fetch(`/api/sync/game/${titleId}`, { method: 'POST' });
        const data = await resp.json();

        if (data.success) {
            updateRateBadge(data.rate_used);
            Morph.caption(statusEl, data.message);
            if (btn) Morph.finish(btn, { html: _CHECK_ICON + '<span>Updated</span>' }, 'ok', -1);
            softRefresh(1200);
        } else {
            fail(data.message);
        }
    } catch (e) {
        fail('Error: ' + e.message);
    }
}

// --- Random backlog game ---
async function randomBacklogGame() {
    try {
        const resp = await fetch('/api/random-backlog');
        const data = await resp.json();
        if (data.found) {
            startSpaNav('/game/' + data.title_id);
        } else {
            showToast('No backlog games found. Mark some games as "backlog" first.');
        }
    } catch (e) {
        showToast('Error: ' + e.message, true);
    }
}
