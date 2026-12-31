"""Image proxy with disk cache + WebP re-encode.

Xbox CDNs (`images-eds-ssl.xboxlive.com`, `screenshotscontent-*.media.xboxlive.com`)
serve raw PNGs at native resolution with no URL-based resize support — a 48-px
achievement icon arrives as a 1.47 MB PNG, a 754x424 capture thumbnail as a
490 KB PNG. This router fetches once, resizes with Pillow, encodes to WebP, and
serves from disk on every subsequent request with `immutable` cache headers.

`store-images.s-microsoft.com` (game box art) does support native resize, but is
proxied anyway so sync-time warming (`backfill_game_art`) can pre-encode the
thumbs — first page views then hit warm local disk instead of a cold CDN fetch.

Security: hostname allowlist prevents this from acting as an open image proxy.
Concurrency: per-key asyncio lock dedupes simultaneous first-fetches for the
same image so we don't pay the upstream + encode cost twice.
"""

import asyncio
import hashlib
import logging
import os
import stat
import threading
import time
from collections.abc import Sequence
from io import BytesIO
from pathlib import Path
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import FileResponse, Response
from PIL import Image

from config import ICON_WARM_WIDTHS

log = logging.getLogger("xbox.img")
router = APIRouter()

# Beside the app's packages (start.bat), not in its folder: that one may lie in OneDrive, which uploaded 14,000 copies
# of pictures that can be made again. On other systems: data/.
_LOCAL = os.getenv("LOCALAPPDATA")
CACHE_DIR = (Path(_LOCAL) / "xbox-dashboard" if _LOCAL else Path(__file__).parent.parent / "data") / "img_cache"
CACHE_DIR.mkdir(parents=True, exist_ok=True)


def _build_placeholder() -> bytes:
    """Tiny transparent WebP served on upstream errors. Inline so the response
    never redirects — a 302 to xboxlive.com would re-route through CSP's
    `connect-src` when the service worker is the initiator, which our policy
    blocks. Inline placeholder keeps everything same-origin."""
    img = Image.new("RGBA", (8, 8), (0, 0, 0, 0))
    buf = BytesIO()
    img.save(buf, format="WEBP", quality=82)
    return buf.getvalue()


_PLACEHOLDER = _build_placeholder()


def _placeholder_response() -> Response:
    # Short cache so a transient upstream 5xx doesn't pin the placeholder for a
    # year. One hour is long enough to keep traffic off Xbox if its CDN is
    # genuinely down for that image, short enough to recover automatically.
    return Response(
        content=_PLACEHOLDER,
        media_type="image/webp",
        headers={"Cache-Control": "public, max-age=3600"},
    )


# Min/max sanity bounds — stops abuse via huge widths.
_MIN_WIDTH = 16
_MAX_WIDTH = 2048

# Per-key locks dedupe concurrent fetches for the same image.
_locks: dict[str, asyncio.Lock] = {}

# A fling past new images asked for dozens of encodes at once, and they took the CPU
# the browser needed to draw the scroll. Two at a time; the rest wait their turn.
_encode_slots = asyncio.Semaphore(2)

# When an image was last asked for, so background warming can stay out of the way.
last_request_at = 0.0

# Module-level client reused across requests so connections stay warm.
_http_client: httpx.AsyncClient | None = None

# Negative cache for URLs we've already learned are broken upstream
# (returns 4xx/5xx, network error, or undecodable bytes). Each browser visit
# would otherwise refetch upstream every hour once the placeholder's HTTP
# cache expires, generating both upstream traffic and a server log line.
# Bounded so a flood of unique broken URLs can't grow this without limit.
_NEGATIVE_TTL = 3600  # seconds — matches the placeholder's max-age
_NEGATIVE_MAX = 1024
_negative_cache: dict[str, float] = {}


def _negative_cache_hit(key: str) -> bool:
    expiry = _negative_cache.get(key)
    if expiry is None:
        return False
    if time.monotonic() > expiry:
        _negative_cache.pop(key, None)
        return False
    return True


def _negative_cache_add(key: str) -> None:
    if len(_negative_cache) >= _NEGATIVE_MAX:
        # dict iteration is insertion order — pop the oldest entry.
        _negative_cache.pop(next(iter(_negative_cache)), None)
    _negative_cache[key] = time.monotonic() + _NEGATIVE_TTL


# What Xbox answers for a picture it no longer has, or no longer gives out. Kept on disk: every start of the app
# asked for the same ones again.
GONE_STATUS = (400, 403, 404, 410)
_GONE_TTL = 7 * 24 * 3600


def _gone_mark(url: str) -> Path:
    return CACHE_DIR / f"{hashlib.sha1(url.encode()).hexdigest()}.gone"


def mark_gone(url: str) -> None:
    _gone_mark(url).touch()


def is_gone(url: str) -> bool:
    try:
        return time.time() - _gone_mark(url).stat().st_mtime < _GONE_TTL
    except FileNotFoundError:
        return False


def _allowed(host: str) -> bool:
    """Hostname allowlist. Anything else is rejected before fetch."""
    h = host.lower()
    return (
        h == "images-eds-ssl.xboxlive.com" or h == "store-images.s-microsoft.com" or h.endswith(".media.xboxlive.com")
    )


def _cache_key(url: str, width: int) -> str:
    return hashlib.sha1(f"{url}|{width}".encode()).hexdigest()


async def _get_client() -> httpx.AsyncClient:
    global _http_client
    if _http_client is None:
        _http_client = httpx.AsyncClient(timeout=15.0, follow_redirects=True)
    return _http_client


async def close_http_client() -> None:
    global _http_client
    if _http_client is not None:
        await _http_client.aclose()
        _http_client = None


def _encode(data: bytes, width: int, out_path: Path) -> None:
    """Resize to max-width `width` (preserving aspect) and write WebP atomically.

    The tmp name includes the process and the thread: a request-time encode and the
    sync-time warmer run in threads of one process, and racing on the same key they
    must not write into each other's half-written file.
    """
    img = Image.open(BytesIO(data))
    if img.mode == "P":
        img = img.convert("RGBA" if "transparency" in img.info else "RGB")
    elif img.mode not in ("RGB", "RGBA"):
        img = img.convert("RGB")
    # The viewer's screen-sized copy (lightbox.js): looked at closely, so higher quality,
    # and waited for, so quicker settings (0.3s instead of 0.9 for a 4K capture).
    large = width >= 1600
    if img.width > width:
        new_h = max(1, round(img.height * (width / img.width)))
        img = img.resize((width, new_h), Image.Resampling.LANCZOS, reducing_gap=2.0 if large else None)
    tmp = out_path.with_suffix(f".{os.getpid()}-{threading.get_ident()}.webp.tmp")
    try:
        # A small one is shown pixel for pixel, where nothing hides what the encoder left out.
        img.save(tmp, format="WEBP", quality=92 if large else 88 if width <= 240 else 82, method=1 if large else 4)
        tmp.replace(out_path)
    except PermissionError:
        # Windows refuses to replace a file in use: the other encode, or a page reading
        # its result, got there first. That file is the same thumb.
        if not out_path.is_file():
            raise
    finally:
        tmp.unlink(missing_ok=True)


# Widths other thumbs of the same image are made from when already on disk:
# a capture card's small sizes come from its 754px thumb without a new download, a cover's from its largest.
_SOURCE_WIDTHS = (1508, 960)


def _encode_from_cache(url: str, width: int, out_path: Path) -> bool:
    """Make a smaller thumb from a larger cached one. False = nothing usable on disk."""
    for w in _SOURCE_WIDTHS:
        src = CACHE_DIR / f"{_cache_key(url, w)}.webp"
        if w <= width or not src.exists():
            continue
        try:
            _encode(src.read_bytes(), width, out_path)
            return True
        except Exception as e:
            log.warning("could not derive a %dpx thumb from %s: %s", width, src.name, e)
    return False


def is_proxied_url(url: str) -> bool:
    """True if `thumb()` routes this URL through /img (i.e. warming applies)."""
    parsed = urlparse(url)
    return parsed.scheme == "https" and _allowed(parsed.hostname or "")


def missing_warm_widths(url: str, widths: Sequence[int]) -> list[int]:
    """Widths whose cached thumb file doesn't exist yet for `url`."""
    if not is_proxied_url(url):
        return []
    return [w for w in widths if not (CACHE_DIR / f"{_cache_key(url, w)}.webp").exists()]


def warm_thumbs(url: str, data: bytes, widths: Sequence[int]) -> int:
    """Pre-encode WebP thumbs for `url` from already-downloaded source bytes.

    CPU-bound (Pillow) — callers on the event loop must wrap in a thread.
    Skips widths already cached on disk; returns how many files were written.
    Raises on undecodable bytes (callers log and move on).
    """
    written = 0
    for w in missing_warm_widths(url, widths):
        _encode(data, w, CACHE_DIR / f"{_cache_key(url, w)}.webp")
        written += 1
    return written


def warm_from_disk(url: str, widths: Sequence[int]) -> bool:
    """Make `url`'s missing thumbs from a larger one on disk. False = it needs a download."""
    for w in missing_warm_widths(url, widths):
        if not _encode_from_cache(url, w, CACHE_DIR / f"{_cache_key(url, w)}.webp"):
            return False
    return True


def _serve_cached(out_path: Path) -> FileResponse:
    return FileResponse(
        out_path,
        media_type="image/webp",
        headers={"Cache-Control": "public, max-age=31536000, immutable"},
    )


def _cache_hit(path: Path, ranged: bool) -> Response | None:
    """Open, read and close a thumbnail in one worker trip. Keep ranges and large files streaming."""
    try:
        info = path.stat()
        if ranged or info.st_size > FileResponse.chunk_size or not stat.S_ISREG(info.st_mode):
            return _serve_cached(path)
        with path.open("rb") as f:
            # A cache fill may replace the file between checking its size and opening it.
            info = os.fstat(f.fileno())
            if info.st_size > FileResponse.chunk_size:
                return _serve_cached(path)
            body = f.read(info.st_size)
    except FileNotFoundError:
        return None
    response = _serve_cached(path)
    response.set_stat_headers(info)
    return Response(body, headers=response.headers)


@router.get("/img")
async def image_proxy(
    request: Request,
    u: str = Query(..., description="upstream image URL"),
    w: int = Query(96, description="target max width"),
):
    global last_request_at
    last_request_at = time.monotonic()
    if w < _MIN_WIDTH or w > _MAX_WIDTH:
        raise HTTPException(400, "invalid width")
    parsed = urlparse(u)
    if parsed.scheme != "https" or not _allowed(parsed.hostname or ""):
        raise HTTPException(400, "host not allowed")

    key = _cache_key(u, w)
    out_path = CACHE_DIR / f"{key}.webp"

    # Fast paths — no lock, no upstream call.
    cached = await asyncio.to_thread(_cache_hit, out_path, "range" in request.headers)
    if cached is not None:
        return cached
    if _negative_cache_hit(key):
        return _placeholder_response()
    if await asyncio.to_thread(is_gone, u):
        _negative_cache_add(key)
        return _placeholder_response()

    # Slow path — dedupe concurrent first-fetches under a per-key lock.
    lock = _locks.setdefault(key, asyncio.Lock())
    try:
        async with lock:
            # Re-check both caches after acquiring; another request may have
            # populated either while we waited for the lock.
            if out_path.exists():
                return _serve_cached(out_path)
            if _negative_cache_hit(key):
                return _placeholder_response()

            async with _encode_slots:
                if await asyncio.to_thread(_encode_from_cache, u, w, out_path):
                    return _serve_cached(out_path)

            try:
                client = await _get_client()
                r = await client.get(u)
            except httpx.HTTPError as e:
                log.warning("img fetch failed for %s: %s — caching as broken for %ds", u, e, _NEGATIVE_TTL)
                _negative_cache_add(key)
                return _placeholder_response()
            if r.status_code != 200:
                log.warning("img upstream %s for %s — caching as broken for %ds", r.status_code, u, _NEGATIVE_TTL)
                _negative_cache_add(key)
                if r.status_code in GONE_STATUS:
                    await asyncio.to_thread(mark_gone, u)
                return _placeholder_response()
            try:
                async with _encode_slots:
                    await asyncio.to_thread(
                        warm_thumbs, u, r.content, ICON_WARM_WIDTHS if w in ICON_WARM_WIDTHS else (w,)
                    )
            except Exception as e:
                log.warning("img encode failed for %s: %s — caching as broken for %ds", u, e, _NEGATIVE_TTL)
                _negative_cache_add(key)
                return _placeholder_response()
    finally:
        _locks.pop(key, None)

    return _serve_cached(out_path)
