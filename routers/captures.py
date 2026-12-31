import asyncio
import logging
import re
from urllib.parse import quote, urlparse

from fastapi import APIRouter, Query, Request
from fastapi.responses import HTMLResponse, Response, StreamingResponse
from starlette.background import BackgroundTask

import database as db
from config import CAPTURES_PAGE_SIZE, CacheKey
from helpers import group_captures, templates

from . import img

log = logging.getLogger("xbox.captures")
router = APIRouter()


@router.get("/api/captures/grid", response_class=HTMLResponse)
async def captures_grid(request: Request, page: int = 1, game: str = "", month: str = "", sort: str = "date_desc"):
    (screenshots, _, has_more), months = await asyncio.gather(
        db.get_all_screenshots(page, CAPTURES_PAGE_SIZE, game, month, sort), db.get_capture_months(game)
    )
    return templates.TemplateResponse(
        request,
        "captures_grid.html",
        {
            "months": group_captures(screenshots, months),
            "has_more": has_more,
            "page": page,
        },
    )


@router.get("/api/captures/by-game", response_class=HTMLResponse)
async def captures_by_game(request: Request):
    # The same fragment is prepared on every visit. Keep only the rendered bytes:
    # each request still gets its own headers and compression, and dev sees template edits.
    key = CacheKey.CAPTURES_BY_GAME
    pending = None
    if not templates.env.auto_reload:
        cached = db._cache_get(key)
        if isinstance(cached, bytes):
            return HTMLResponse(cached)
        # A sync that finishes during the read removes this marker too.
        pending = object()
        db._cache_set(key, pending)
    by_game = await db.get_screenshots_by_game()
    response = templates.TemplateResponse(request, "captures_by_game.html", {"by_game": by_game})
    if pending is not None and db._cache_get(key) is pending:
        db._cache_set(key, response.body)
    return response


@router.get("/api/captures/game/{title_id}", response_class=HTMLResponse)
async def captures_game_expand(
    request: Request, title_id: str, offset: int = Query(0, ge=0), limit: int = Query(0, ge=0, le=200)
):
    screenshots = await db.get_screenshots_for_game(title_id, limit, offset)
    return templates.TemplateResponse(
        request,
        "captures_game_expand.html",
        {
            "screenshots": screenshots,
        },
    )


@router.get("/api/captures/download")
async def proxy_capture_download(url: str = Query(...), filename: str = Query("capture.png")):
    """Stream-proxy Xbox CDN image for same-origin download with a custom filename."""
    # SSRF guard: only proxy requests to Xbox CDN domains.
    # Check both hostname and userinfo — a URL like https://evil.com@gameclips.xboxlive.com/
    # has hostname "gameclips.xboxlive.com" but routes to evil.com.
    parsed = urlparse(url)
    host = parsed.hostname or ""
    if parsed.scheme not in ("http", "https"):
        return Response(status_code=403, content="Forbidden host")
    if parsed.username or parsed.password:
        return Response(status_code=403, content="Forbidden host")
    if not (host.endswith(".xboxlive.com") or host.endswith(".xbox.com")):
        return Response(status_code=403, content="Forbidden host")
    # Stored URLs are whatever Xbox sent, and it sends http for some images.
    url = parsed._replace(scheme="https").geturl()
    # Strip path traversal chars and shell-unsafe characters from the filename
    safe_filename = re.sub(r"[^\w \-\.]", "", filename).strip() or "capture.png"
    # Headers are latin-1: the real name goes in filename*, this one is for clients that can't read it.
    ascii_filename = re.sub(r"[^ -~]", "_", safe_filename)
    # The image proxy's client, not xbox_api's: that one sends the OpenXBL key with every request.
    client = await img._get_client()
    # Stream upstream → client instead of buffering: captures are multi-MB PNGs,
    # so this keeps memory flat and starts the download on the first chunk.
    try:
        # A redirect could leave the hosts allowed above, so it counts as a failed fetch.
        upstream = await client.send(client.build_request("GET", url, timeout=30), stream=True, follow_redirects=False)
    except Exception as e:
        log.warning("Capture download failed: %s", e)
        return Response(status_code=502, content="Failed to fetch from Xbox CDN")
    if upstream.status_code != 200:
        await upstream.aclose()
        log.warning("Capture download upstream %d for %s", upstream.status_code, url)
        return Response(status_code=502, content="Failed to fetch from Xbox CDN")
    headers = {
        "Content-Disposition": f"attachment; filename=\"{ascii_filename}\"; filename*=UTF-8''{quote(safe_filename)}"
    }
    content_length = upstream.headers.get("Content-Length")
    if content_length:
        headers["Content-Length"] = content_length

    async def _stream():
        # try/finally (not only BackgroundTask) so the upstream response is
        # released even when the client disconnects mid-download and the
        # iterator is closed early — background-task timing on aborted
        # responses varies across Starlette versions.
        try:
            async for chunk in upstream.aiter_bytes():
                yield chunk
        finally:
            await upstream.aclose()

    try:
        return StreamingResponse(
            _stream(),
            media_type=upstream.headers.get("Content-Type", "image/png"),
            headers=headers,
            background=BackgroundTask(upstream.aclose),  # aclose is idempotent
        )
    except Exception:
        await upstream.aclose()
        raise
