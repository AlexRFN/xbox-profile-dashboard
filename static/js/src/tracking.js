// === tracking.js ===
// Game tracking: status pill cycling, star rating, self-saving tracking card,
// per-game detail fetch, random backlog picker.
// globals: cycleStatus, setRating, trackSave, trackNotes, openNotes, fetchGameDetails, randomBacklogGame

const statusCycle = ['unset', 'backlog', 'playing', 'finished', 'dropped'];
const statusLabels = { unset: 'Set', backlog: 'Backlog', playing: 'Playing', finished: 'Finished', dropped: 'Dropped' };

// Only the changed fields are sent; the server leaves the rest as it is.
async function _putTracking(titleId, fields) {
    const resp = await fetch(`/api/game/${titleId}/tracking`, {
        method: 'PUT',
        keepalive: true,   // a note typed just before leaving the page still arrives
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fields),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    // Ctrl+K's list and the pages fetched ahead still hold the old values.
    if ('status' in fields) _invalidateGameIndex();
    if (window.dropPrefetched) window.dropPrefetched();
}

function showStatus(pill, titleId, status) {
    statusCycle.forEach(s => pill.classList.remove(`status-pill-${s}`));
    pill.classList.add(`status-pill-${status}`);
    pill.dataset.status = status;
    Morph.label(pill, statusLabels[status]);
    pill.setAttribute('onclick', `cycleStatus(event, '${titleId}', '${status}')`);
}

// --- Cycle status via pill click ---
function cycleStatus(event, titleId, currentStatus) {
    event.stopPropagation();
    const idx = statusCycle.indexOf(currentStatus);
    const next = statusCycle[(idx + 1) % statusCycle.length];
    const btn = event.currentTarget;

    // Optimistic update. The pill morphs: its colour transitions, the label
    // crossfades while the width springs, and it swells once like a released
    // glass press. (It used to re-spawn from 60% scale — pill-pop — and a toast
    // confirmed every click.)
    showStatus(btn, titleId, next);
    Morph.swell(btn);

    _putTracking(titleId, { status: next }).catch(() => {
        showToast('Failed to update status', true);
        showStatus(btn, titleId, currentStatus);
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
        clearBtn.innerHTML = '<svg class="icon" width="14" height="14" aria-hidden="true"><use href="/static/img/icons.svg#icon-x"/></svg>';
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
let _trackHide = 0;
async function trackSave(fields, titleId = document.getElementById('track-card')?.dataset.titleId) {
    if (!titleId) return;
    const state = document.querySelector(`#track-card[data-title-id="${titleId}"] #track-state`);
    const say = (text, cls) => {
        if (!state || !state.isConnected) {   // the page went on to something else
            if (cls === 'is-err') showToast(text, true);
            return;
        }
        clearTimeout(_trackHide);
        state.textContent = text;
        state.className = 'track-state small is-on' + (cls ? ' ' + cls : '');
        if (cls !== 'is-err') _trackHide = setTimeout(() => state.classList.remove('is-on'), 1800);
    };
    try {
        await _putTracking(titleId, fields);
        if ('status' in fields) {
            Dive.patch(titleId, fields.status);
            // The day it was finished is asked for once it is; one that is set stays in sight.
            const when = document.getElementById('track-when'), on = fields.status === 'finished' || !!when?.querySelector('.is-set');
            if (when && on !== (when.style.display !== 'none')) {
                Morph.show(when, on);
                // Its glass goes by the button's own opacity, and hidden as the page came in it never had its entrance.
                when.querySelector('.date-btn').classList.toggle('animate-in', on);
            }
        }
        say('Saved');
    } catch (e) {
        if ('notes' in fields) _trackNotesPending ??= { titleId, notes: fields.notes };     // again on leaving the field or the page
        say('Not saved: ' + e.message, 'is-err');
    }
}

// The note's field unfolds under the row the first time; the button for it closes up.
function openNotes() {
    const card = document.getElementById('track-card'), field = card.querySelector('textarea');
    field.classList.add('animate-in');
    Unfold.slide(card, () => card.classList.add('has-notes'));
    Motion.focus(field, true);
    field.focus({ preventScroll: true });
    Morph.show(card.querySelector('.track-note-btn'), false);
    requestGlassPanelsUpdate();
}

// Notes: saved shortly after typing stops, or at once on leaving the field or the page.
let _trackNotesTimer = 0, _trackNotesPending = null;   // { titleId, notes }
function _trackNotesFlush() {
    clearTimeout(_trackNotesTimer);
    if (!_trackNotesPending) return;
    const { titleId, notes } = _trackNotesPending;
    _trackNotesPending = null;
    return trackSave({ notes }, titleId);
}
function trackNotes(el, now) {
    if (!now) {
        _trackNotesPending = { titleId: el.closest('#track-card').dataset.titleId, notes: el.value };
        clearTimeout(_trackNotesTimer);
        _trackNotesTimer = setTimeout(_trackNotesFlush, 700);
    } else _trackNotesFlush();
}
window.addEventListener('pagehide', _trackNotesFlush);
document.body.addEventListener('htmx:beforeSwap', (evt) => {
    if (evt.detail?.target?.id === 'main') _trackNotesFlush();
});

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
            Dive.renew(titleId, document.querySelector('.hero-image')?.alt || '');
            softRefresh(1200, true);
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
