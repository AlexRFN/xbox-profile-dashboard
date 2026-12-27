import asyncio
import logging
from contextlib import aclosing, asynccontextmanager

import anyio

from database import fail_running_syncs
from json_text import dumps

log = logging.getLogger("xbox.sync")


def _json(obj) -> str:
    """JSON text for one SSE event."""
    return dumps(obj)


# Shared async gate for every foreground and scheduled sync entrypoint.
# A single lock prevents concurrent syncs from racing on API budget and DB state.
# Both user-triggered SSE streams and APScheduler jobs acquire this before any work.
# Lazily created so the lock always belongs to the running event loop (pytest-asyncio
# creates a fresh loop per test, so a module-level Lock() would hang).
_sync_gate: asyncio.Lock | None = None
_active_sync_name: str | None = None


def _get_sync_gate() -> asyncio.Lock:
    global _sync_gate
    if _sync_gate is None:
        _sync_gate = asyncio.Lock()
    return _sync_gate


def reset_sync_gate() -> None:
    """Reset the sync gate (for test isolation)."""
    global _sync_gate
    _sync_gate = None


def log_task_err(fut: asyncio.Future) -> None:
    """Done-callback that logs exceptions from fire-and-forget tasks."""
    if not fut.cancelled() and (exc := fut.exception()):
        log.error("Background task failed: %s", exc)


# asyncio itself holds tasks weakly: one that nobody else refers to can be collected mid-run.
_background: set[asyncio.Task] = set()


def fire_and_forget(coro) -> asyncio.Task:
    """Schedule a coroutine as a background task with error logging."""
    task = asyncio.create_task(coro)
    _background.add(task)
    task.add_done_callback(_background.discard)
    task.add_done_callback(log_task_err)
    return task


def is_sync_running() -> bool:
    return _sync_gate is not None and _sync_gate.locked()


@asynccontextmanager
async def sync_guard(sync_name: str = ""):
    """Try to claim the global sync slot. Yields True when acquired, else False.

    Non-blocking by design: callers check the yielded bool and return immediately
    rather than queuing up. This prevents request pile-up when many users click
    "Sync" simultaneously — only one proceeds, the rest get a 409 / skip message.
    """
    global _active_sync_name
    gate = _get_sync_gate()
    if gate.locked():
        yield False
        return

    await gate.acquire()
    _active_sync_name = sync_name or None
    try:
        yield True
    finally:
        _active_sync_name = None
        gate.release()


def fit_changes_to_budget(changes: list[dict], budget: int) -> tuple[list[dict], int]:
    """Select as many changes as fit within an API call budget.

    Changes are expected to be pre-sorted by priority (most recently played first).
    The greedy first-fit approach works well here because all items have the same
    cost (3 calls for full sync, 1 for stats-only), so no bin-packing needed.
    """
    batch = []
    cost = 0
    for change in changes:
        c = change["api_cost"]
        if cost + c <= budget:
            batch.append(change)
            cost += c
        else:
            break
    return batch, cost


async def _guarded_sync(inner_gen, busy_payload: dict):
    """Wrap an SSE async generator with the sync-active mutex."""
    async with sync_guard("stream") as acquired:
        if not acquired:
            yield _json({"type": "finished", "ok": False, **busy_payload})
            return
        # Closed here, not whenever it is garbage collected: its work must end before the lock is released.
        async with aclosing(inner_gen):
            async for item in inner_gen:
                yield item


# A closed stream ends as a cancelled request, and anyio then cancels every await of that
# task again. The two cleanups below are shielded from it.


async def cancel_tasks(tasks: list[asyncio.Task]) -> None:
    """Stop the tasks and wait until they have stopped."""
    for task in tasks:
        task.cancel()
    with anyio.CancelScope(shield=True):
        await asyncio.gather(*tasks, return_exceptions=True)


async def close_sync_log(sync_id: int) -> None:
    """Mark a sync's log row as failed if the sync ended without writing its result."""
    with anyio.CancelScope(shield=True):
        await fail_running_syncs("Stopped before it finished", sync_id)
