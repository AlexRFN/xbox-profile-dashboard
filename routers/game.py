import asyncio
import logging
from datetime import date

from fastapi import APIRouter, Request
from fastapi.responses import HTMLResponse, JSONResponse

import database as db
from config import TIMELINE_PAGE_SIZE
from helpers import build_heatmap_grid, group_events_by_month, templates
from models import ApiError, TrackingUpdate

log = logging.getLogger("xbox.game")
router = APIRouter()


@router.get("/api/timeline/events", response_class=HTMLResponse)
async def timeline_events(
    request: Request,
    page: int = 2,
    event_type: str = "",
    game_search: str = "",
    date_from: str = "",
    date_to: str = "",
    until: str = "",
):
    (events, has_more), (timeline_stats, month_counts), summaries = await asyncio.gather(
        db.get_timeline_events(page, TIMELINE_PAGE_SIZE, event_type, game_search, date_from, date_to, until),
        db.get_timeline_stats_and_months(event_type, game_search, date_from, date_to),
        db.get_month_summaries(),
    )
    # The subtitle's totals change with the filters only, not with the next page (None: not sent).
    timeline_stats = {**timeline_stats, "active_months": len(month_counts)} if page == 1 else None
    return templates.TemplateResponse(
        request,
        "timeline_events.html",
        {
            "grouped_events": group_events_by_month(events, month_counts, summaries),
            "has_more": has_more,
            "page": page,
            "event_type": event_type,
            "game_search": game_search,
            "date_from": date_from,
            "date_to": date_to,
            "until": until,
            "timeline_stats": timeline_stats,
        },
    )


@router.get("/api/heatmap", response_class=HTMLResponse)
async def heatmap_partial(request: Request, year: str = "rolling"):
    # Validate year param up front so we can fire both queries concurrently below.
    y: int | None = None
    if year != "rolling":
        try:
            y = int(year)
        except (ValueError, TypeError):
            return JSONResponse({"error": "Invalid year parameter"}, status_code=400)
    heatmap_rows, year_range = await asyncio.gather(
        db.get_heatmap_data(y) if y is not None else db.get_heatmap_data(),
        db.get_heatmap_year_range(),
    )
    if y is None:
        heatmap = build_heatmap_grid(heatmap_rows)
        heatmap_year = None
        heatmap_mode = "rolling"
    else:
        heatmap = build_heatmap_grid(heatmap_rows, y)
        heatmap_year = y
        heatmap_mode = "year"
    return templates.TemplateResponse(
        request,
        "heatmap_content.html",
        {
            "heatmap": heatmap,
            "heatmap_mode": heatmap_mode,
            "heatmap_year": heatmap_year,
            "heatmap_min_year": year_range[0] if year_range else date.today().year,
            "heatmap_max_year": year_range[1] if year_range else date.today().year,
        },
    )


@router.put("/api/game/{title_id}/tracking")
async def api_update_tracking(title_id: str, update: TrackingUpdate):
    try:
        # exclude_unset=True ensures only explicitly provided fields are forwarded —
        # omitted fields stay unchanged in the DB rather than being cleared.
        payload = update.model_dump(exclude_unset=True)
        await db.update_tracking(title_id, **payload)
        return {"success": True}
    except Exception as e:
        log.error("Tracking update failed for %s: %s", title_id, e, exc_info=True)
        return JSONResponse(ApiError(error="Internal server error").model_dump(), status_code=500)
