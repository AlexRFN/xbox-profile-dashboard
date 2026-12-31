import logging

from fastapi import APIRouter
from fastapi.responses import JSONResponse

import database as db
from sync import sync_friends
from xbox_api import RateLimitExceeded

log = logging.getLogger("xbox.friends")
router = APIRouter()


@router.post("/api/friends/refresh")
async def api_friends_refresh():
    try:
        count = await sync_friends()
        rate_used = db.get_api_calls_last_hour()
        return {
            "success": True,
            "message": f"Loaded {count} friends.",
            "count": count,
            "rate_used": rate_used,
        }
    except RateLimitExceeded as e:
        log.warning("Friends refresh blocked by rate limit: %s", e)
        return JSONResponse({"success": False, "message": str(e)}, status_code=429)
    except Exception as e:
        log.error("Friends refresh failed: %s", e, exc_info=True)
        return JSONResponse({"success": False, "message": f"Failed: {e}"}, status_code=502)
