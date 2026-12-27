"""fire_and_forget tasks run to their end."""

import asyncio
import gc
import weakref

from sync.core import fire_and_forget


async def test_background_task_survives_garbage_collection():
    async def wait_forever():
        await asyncio.get_running_loop().create_future()

    task = weakref.ref(fire_and_forget(wait_forever()))
    await asyncio.sleep(0)
    gc.collect()
    alive = task()
    assert alive is not None
    alive.cancel()
