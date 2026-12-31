import asyncio
import logging
import mimetypes
import os
import time
from contextlib import asynccontextmanager
from ipaddress import ip_address
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from brotli_asgi import BrotliMiddleware
from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.datastructures import Headers, MutableHeaders
from starlette.responses import Response
from starlette.staticfiles import NotModifiedResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

import database as db
import xbox_api
from config import SLOW_PICTURES_S, SLOW_REQUEST_MS
from helpers import build_css_bundle, build_js_bundle, register_filters, templates
from logging_config import configure_logging, log_to_file
from models import ApiError
from xbox_api import API_KEY, close_client, init_client

configure_logging()
log = logging.getLogger("xbox.app")

BASE_DIR = Path(__file__).parent


def _startup_check() -> None:
    """Validate essential configuration. Logs warnings/errors; raises only on fatal issues."""
    if not API_KEY:
        log.warning("OPENXBL_API_KEY not set in .env — API calls will fail until configured")

    db_dir = BASE_DIR / "data"
    if not db_dir.exists():
        try:
            db_dir.mkdir(parents=True)
            log.info("Created data directory: %s", db_dir)
        except OSError as e:
            log.critical("Cannot create data directory %s: %s", db_dir, e)
            raise RuntimeError(f"Cannot create data dir: {e}") from e
    else:
        probe = db_dir / ".write_probe"
        try:
            probe.write_text("ok")
            probe.unlink()
        except OSError as e:
            log.critical("Data directory is not writable: %s", e)
            raise RuntimeError(f"Data dir not writable: {e}") from e

    log.info("Startup checks passed")


def _start_asset_watcher():
    """In dev mode (uvicorn --reload), watch CSS/JS source files and rebuild bundles on change."""
    if not os.environ.get("XBOX_DEV"):
        return None
    css_dir = BASE_DIR / "static" / "css"
    js_src_dir = BASE_DIR / "static" / "js" / "src"

    def _get_mtimes():
        css = {p: p.stat().st_mtime for p in css_dir.rglob("*.css") if p.name != "bundle.css"}
        js = {p: p.stat().st_mtime for p in js_src_dir.rglob("*.js")} if js_src_dir.exists() else {}
        return {**css, **js}

    _last_mtimes = _get_mtimes()

    async def _poll():
        nonlocal _last_mtimes
        while True:
            await asyncio.sleep(2)
            try:
                current = _get_mtimes()
                if current != _last_mtimes:
                    changed = {p for p in current if current[p] != _last_mtimes.get(p)}
                    _last_mtimes = current
                    if any(str(p).endswith(".css") for p in changed):
                        build_css_bundle()
                        log.info("CSS bundle auto-rebuilt")
                    if any(str(p).endswith(".js") for p in changed):
                        build_js_bundle()
                        log.info("JS bundle auto-rebuilt")
            except Exception:
                log.warning("Asset bundle auto-rebuild failed", exc_info=True)

    return asyncio.create_task(_poll())


_WARM_PAGES = ("/", "/library", "/achievements", "/timeline", "/captures", "/friends")


async def _warm_pages(app: FastAPI) -> None:
    """Render each main page once before the server accepts visitors.

    The first render of a page loads its templates, runs its queries on a cold
    SQLite cache and fills the response caches: ~250ms for the home page against
    ~35ms after. Pages only read the database, so nothing here calls the Xbox API.
    """
    start = time.perf_counter()
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://warmup") as client:
        for path in _WARM_PAGES:
            try:
                await client.get(path)
            except Exception as e:
                log.warning("Could not warm %s: %s", path, e)
    log.info("Pages warmed in %.0f ms", (time.perf_counter() - start) * 1000)


@asynccontextmanager
async def lifespan(app: FastAPI):
    from scheduler import register_jobs, scheduler

    log_to_file(db.connection.DB_PATH.parent / "logs")  # beside the database: OneDrive sent it off with every line
    log.info("Starting Xbox Profile Dashboard")
    _startup_check()
    build_css_bundle()
    build_js_bundle()
    _css_watcher = _start_asset_watcher()
    db.move_db()
    await db.init_db()
    init_client()
    if API_KEY and (not xbox_api.XUID or not xbox_api.GAMERTAG):
        try:
            await xbox_api.resolve_identity()
        except Exception as e:
            log.warning("Could not auto-resolve identity from /account: %s", e)
            if not xbox_api.XUID:
                log.warning("XBOX_XUID not set — add it to .env to skip auto-resolve")
    register_jobs()
    scheduler.start()
    log.info("Scheduler started with %d jobs", len(scheduler.get_jobs()))
    await _warm_pages(app)
    yield
    if _css_watcher:
        _css_watcher.cancel()
    scheduler.shutdown(wait=False)
    await close_client()
    from routers.img import close_http_client as close_img_client

    await close_img_client()
    await db.close_connection()
    _tell_slow_pictures()
    log.info("Shutting down")


_CSP = (
    "default-src 'self'; "
    "img-src 'self' https://*.xboxlive.com https://store-images.s-microsoft.com data:; "
    "style-src 'self' 'unsafe-inline'; "
    "script-src 'self' 'unsafe-inline'; "
    "connect-src 'self'; "
    "worker-src 'self' blob:; "
    "font-src 'self'"
)


class PrecompressedStaticFiles(StaticFiles):
    """Serve a pre-generated `<path>.br` companion when the client advertises
    `Accept-Encoding: br`, otherwise fall back to the uncompressed file.

    BrotliMiddleware already skips responses whose headers carry a
    Content-Encoding, so the `.br` body flows through untouched and we save
    the per-request Brotli CPU on the two largest static assets
    (bundle.css + app.js). The companions are produced at startup by
    helpers._build_bundle at quality 11.
    """

    def file_response(self, full_path, stat_result, scope, status_code=200):
        request_headers = Headers(scope=scope)
        if "br" in request_headers.get("accept-encoding", "").lower():
            br_path = f"{full_path}.br"
            try:
                br_stat = os.stat(br_path)
            except OSError:
                br_stat = None
            if br_stat is not None:
                content_type, _ = mimetypes.guess_type(str(full_path))
                response = FileResponse(
                    br_path,
                    status_code=status_code,
                    stat_result=br_stat,
                    media_type=content_type,
                )
                response.headers["Content-Encoding"] = "br"
                response.headers["Vary"] = "Accept-Encoding"
                if self.is_not_modified(response.headers, request_headers):
                    return NotModifiedResponse(response.headers)
                return response
        return super().file_response(full_path, stat_result, scope, status_code)


app = FastAPI(lifespan=lifespan)
# The proxy has already encoded every picture as WebP. Compressing it again blocks
# the event loop and can even make the response larger.
app.add_middleware(BrotliMiddleware, minimum_size=500, excluded_handlers=[r"^/img$"])
app.mount("/static", PrecompressedStaticFiles(directory=str(BASE_DIR / "static")), name="static")
register_filters()


@app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception):
    log.error("Unhandled exception on %s %s: %s", request.method, request.url.path, exc, exc_info=True)
    if request.url.path.startswith("/api/"):
        return JSONResponse(ApiError(error="Internal server error").model_dump(), status_code=500)
    try:
        return templates.TemplateResponse(
            "error.html", {"request": request, "error": "Something went wrong."}, status_code=500
        )
    except Exception:
        return Response("Internal server error", status_code=500, media_type="text/plain")


# Pictures that Xbox took its time for, ms each: a screenful of new ones wrote a line each, and hid all else.
_slow_pictures: list[float] = []


def _note_slow_picture(took: float) -> None:
    if not _slow_pictures:
        asyncio.get_running_loop().call_later(SLOW_PICTURES_S, _tell_slow_pictures)
    _slow_pictures.append(took)


def _tell_slow_pictures() -> None:
    if _slow_pictures:
        log.info("%d slow pictures, the slowest took %.0f ms", len(_slow_pictures), max(_slow_pictures))
        _slow_pictures.clear()


def _own_address(host: str) -> bool:
    """localhost, an IP address or a name of the home network. The app has no login: a website that points its own domain
    at this computer would be the app's own page to a browser, and could read and change everything."""
    name = urlsplit(f"//{host}").hostname or ""
    if "." not in name or name.endswith(".local"):
        return True
    try:
        return bool(ip_address(name))
    except ValueError:
        return False


class ResponseHeaders:
    """Edit the start message in place. A task and a stream per thumbnail cost more than reading it."""

    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        # A page of another website may not start a sync or change a game here. Browsers say with every such request where
        # it comes from (Sec-Fetch-Site only on localhost and https); what is no browser has no other page open.
        sent = Headers(scope=scope)
        host, origin = sent.get("host", ""), sent.get("origin")
        foreign = scope["method"] not in ("GET", "HEAD") and origin and urlsplit(origin).netloc != host
        if foreign or not _own_address(host):
            await Response(status_code=403)(scope, receive, send)
            return
        start = time.perf_counter()

        async def send_with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                _set_headers(scope, MutableHeaders(scope=message), (time.perf_counter() - start) * 1000)
            await send(message)

        await self.app(scope, receive, send_with_headers)


def _set_headers(scope: Scope, headers: MutableHeaders, took: float) -> None:
    path = scope["path"]
    if took > SLOW_REQUEST_MS:
        if path == "/img":
            _note_slow_picture(took)
        else:
            log.warning("%s %s took %.0f ms", scope["method"], path, took)
    # Security headers
    headers["X-Content-Type-Options"] = "nosniff"
    headers["X-Frame-Options"] = "DENY"
    headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
    headers["Content-Security-Policy"] = _CSP
    # Tell caches that HTML responses vary by htmx headers (full page vs SPA partial).
    # no-store prevents the browser HTTP cache from serving stale HTML on htmx hx-get
    # cross-page nav after a sync — pages re-render from DB on every request.
    if "text/html" in headers.get("content-type", ""):
        # A page that hangs and is closed with "Exit page": Chrome says in which function it was.
        headers["Reporting-Endpoints"] = f'crash-reporting="{Request(scope).base_url}api/diag"'
        headers["Document-Policy"] = "include-js-call-stacks-in-crash-reports"
        headers.setdefault("Vary", "HX-Request, HX-Target, HX-History-Restore-Request")
        headers.setdefault("Cache-Control", "no-store")
    # Static files with ?v=<hash> are immutable (1 year); without it, revalidate every request.
    # The hash is injected at startup by helpers.static_url(), ensuring cache busting on deploy.
    if path.startswith("/static/"):
        if Request(scope).query_params.get("v"):
            headers["Cache-Control"] = "public, max-age=31536000, immutable"
        else:
            headers["Cache-Control"] = "no-cache"


app.add_middleware(ResponseHeaders)


@app.get("/sw.js", include_in_schema=False)
async def service_worker():
    # The app has none any more; this one removes the old one from browsers that still have it (static/sw.js).
    return FileResponse(
        BASE_DIR / "static" / "sw.js",
        media_type="application/javascript",
        headers={"Cache-Control": "no-cache", "Service-Worker-Allowed": "/"},
    )


# Routers imported after app creation to avoid circular import (routers → helpers → app)
from routers import captures, diag, friends, game, img, library, pages, stats, sync_routes  # noqa: E402

app.include_router(pages.router)
app.include_router(library.router)
app.include_router(game.router)
app.include_router(sync_routes.router)
app.include_router(stats.router)
app.include_router(diag.router)
app.include_router(captures.router)
app.include_router(friends.router)
app.include_router(img.router)
