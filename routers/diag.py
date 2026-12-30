"""What the page's flight recorder has to say (static/js/src/watch.js), written to the app's own log."""

import json
import logging

from fastapi import APIRouter, Request, Response

from config import DIAG_MAX_BYTES

router = APIRouter()
log = logging.getLogger("page")
_BAD = {"stuck", "error", "crash"}
_KINDS = _BAD | {"back", "slow", "felt", "busy"}
# Another site can only send these after asking the app, which says no.
_TYPES = {"application/json", "application/reports+json"}


@router.post("/api/diag", status_code=204, include_in_schema=False)
async def api_diag(request: Request):
    """The recorder's entries, or a report of Chrome's own (Reporting-Endpoints, main.py)."""
    if request.headers.get("content-type", "").split(";")[0].strip().lower() not in _TYPES:
        return Response(status_code=415)
    if request.headers.get("sec-fetch-site") == "cross-site":
        return Response(status_code=403)
    body = bytearray()
    async for part in request.stream():
        body += part
        if len(body) > DIAG_MAX_BYTES:
            return Response(status_code=413)
    try:
        entries = json.loads(bytes(body))
    except ValueError:
        return Response(status_code=400)
    for entry in (entries if isinstance(entries, list) else [entries])[:20]:
        if not isinstance(entry, dict):
            continue
        kind = entry.pop("kind", None) or entry.pop("type", None)
        if not isinstance(kind, str) or kind not in _KINDS:
            kind = "?"
        # json.dumps keeps it on one line, whatever is in it.
        log.log(logging.ERROR if kind in _BAD else logging.INFO, "%s %s", kind, json.dumps(entry, ensure_ascii=True))
    return Response(status_code=204)
