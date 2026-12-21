// === tracking.js ===
// Game tracking: status pill cycling, star rating, save tracking form,
// per-game detail fetch, random backlog picker.
// globals: cycleStatus, setRating, saveTracking, fetchGameDetails, randomBacklogGame

const statusCycle = ['unset', 'backlog', 'playing', 'finished', 'dropped'];
const statusLabels = { unset: '—', backlog: 'Backlog', playing: 'Playing', finished: 'Finished', dropped: 'Dropped' };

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
function setRating(value) {
    const container = document.getElementById('track-rating');
    if (!container) return;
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
        clearBtn.onclick = () => setRating(0);
        clearBtn.style.display = 'none';
        container.appendChild(clearBtn);
        Morph.show(clearBtn, true);
    } else if (value === 0 && clearBtn) {
        clearBtn.classList.add('is-leaving');
        Morph.remove(clearBtn);
    }
}

// --- Save tracking from game detail page ---
async function saveTracking(titleId) {
    const btn = document.getElementById('track-save-btn');
    if (btn && Morph.isBusy(btn)) return;
    if (btn) { Morph.busy(btn, true); Morph.label(btn, 'Saving…'); }
    // The button reports the result in place (it used to be a toast).
    const done = (ok, msg) => {
        if (!btn) { showToast(msg, !ok); return; }
        if (ok) Morph.finish(btn, { html: _CHECK_ICON + '<span>Saved</span>' }, 'ok', 1600);
        else { showToast(msg, true); Morph.finish(btn, 'Not saved', 'err', 2600); }
    };
    const status = document.getElementById('track-status').value;
    const notes = document.getElementById('track-notes').value;
    const finishedDate = document.getElementById('track-finished').value;
    const ratingEl = document.getElementById('track-rating');
    const rating = ratingEl ? parseInt(ratingEl.dataset.rating) || null : null;

    try {
        const resp = await fetch(`/api/game/${titleId}/tracking`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                status,
                notes,
                finished_date: finishedDate || null,
                rating,
            }),
        });
        done(resp.ok, 'Failed to save');
    } catch (e) {
        done(false, 'Error: ' + e.message);
    }
}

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
