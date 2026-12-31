import asyncio
import json

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import HTMLResponse

import database as db
from config import ACHIEVEMENTS_PAGE_SIZE, CAPTURES_PAGE_SIZE, LIBRARY_PAGE_SIZE, TIMELINE_PAGE_SIZE
from helpers import (
    LibraryFilters,
    achievement_groups,
    build_heatmap_grid,
    friends_unlocks_view,
    friends_view,
    get_filters,
    group_captures,
    group_events_by_month,
    is_spa_nav,
    month_label,
    page_ctx,
    ranking,
    stream_shell_response,
    templates,
    timeline_active_preset,
)
from routers.img import is_gone
from sync import fetch_friends_playtimes, fetch_store_details, friends_playtimes_due

router = APIRouter()


def _apply_heatmap(ctx: dict, heatmap_rows: list, year_range) -> None:
    """Add rolling heatmap data to template context."""
    if year_range:
        ctx["heatmap"] = build_heatmap_grid(heatmap_rows)
        ctx["heatmap_mode"] = "rolling"
        ctx["heatmap_year"] = None
        ctx["heatmap_min_year"] = year_range[0]
        ctx["heatmap_max_year"] = year_range[1]
    else:
        ctx["heatmap"] = None


@router.get("/", response_class=HTMLResponse)
async def dashboard(request: Request):
    async def fetch_ctx() -> dict:
        ctx_task = asyncio.create_task(page_ctx(request))
        stats, heatmap_rows, year_range, captures, friends = await asyncio.gather(
            db.get_dashboard_stats(),
            db.get_heatmap_data(),
            db.get_heatmap_year_range(),
            db.get_newest_captures(5),
            db.get_friends(),
        )
        ctx = await ctx_task
        ctx["stats"] = stats
        ctx["captures"] = captures
        ctx["friends_total"] = len(friends)
        ctx["friends_rank"] = 1 + sum(f["gamerScore"] > (stats["total_gamerscore"] or 0) for f in friends)
        _apply_heatmap(ctx, heatmap_rows, year_range)
        return ctx

    if is_spa_nav(request):
        ctx = await fetch_ctx()
        return templates.TemplateResponse(request, "index.html", ctx)

    return stream_shell_response(
        request,
        title="Profile - Xbox",
        content_template="index_content.html",
        data_factory=fetch_ctx,
        overlay_template="captures_overlay.html",
    )


@router.get("/library", response_class=HTMLResponse)
async def library(request: Request, f: LibraryFilters = Depends(get_filters)):
    async def fetch_ctx() -> dict:
        ctx_task = asyncio.create_task(page_ctx(request))
        (games, total), status_counts = await asyncio.gather(
            db.get_all_games(f.q, f.status, f.completion, f.platform, f.gamepass, f.sort_by, f.sort_dir),
            db.get_status_counts(),
        )
        ctx = await ctx_task
        ctx.update(
            {
                "games": games,
                "total": total,
                "page": 1,
                "per_page": LIBRARY_PAGE_SIZE,
                "q": f.q,
                "status_filter": f.status,
                "completion": f.completion,
                "platform": f.platform,
                "gamepass": f.gamepass,
                "sort_by": f.sort_by,
                "sort_dir": f.sort_dir,
                "status_counts": status_counts,
            }
        )
        return ctx

    if is_spa_nav(request):
        ctx = await fetch_ctx()
        return templates.TemplateResponse(request, "library.html", ctx)

    return stream_shell_response(
        request,
        title="Library - Xbox",
        content_template="library_content.html",
        data_factory=fetch_ctx,
    )


@router.get("/game/{title_id}", response_class=HTMLResponse)
async def game_detail(request: Request, title_id: str):
    # get_game is a single PK lookup (sub-ms) — running it before streaming
    # is cheap and lets us early-exit on 404 with a real error page rather
    # than mid-stream HTML.
    game = await db.get_game(title_id)
    if not game:
        ctx = await page_ctx(request)
        ctx["message"] = f"No game found with title ID: {title_id}"
        return templates.TemplateResponse(request, "404.html", ctx, status_code=404)

    async def fetch_ctx() -> dict:
        ctx_task = asyncio.create_task(page_ctx(request))
        screenshots, (achievements, ach_total), (unlocked, total), screenshot_count, left = await asyncio.gather(
            db.get_screenshots_for_game(title_id, 10),
            db.get_achievements_page(1, ACHIEVEMENTS_PAGE_SIZE, game=title_id),
            db.get_achievement_counts(title_id),
            db.get_screenshot_count(title_id),
            db.get_next_achievements(title_id),
        )
        ctx = await ctx_task
        ctx.update(
            {
                "game": game,
                "players": await _playtime_ranking(game, ctx),
                "players_due": friends_playtimes_due(game),
                # The browse grid's own context (achievements_grid.html), for this game.
                "achievements": achievements,
                "groups": achievement_groups(achievements, "", "date_desc", in_game=True),
                "left": left,
                "ach_total": ach_total,
                "ach_page": 1,
                "ach_per_page": ACHIEVEMENTS_PAGE_SIZE,
                "in_game": True,
                "ach_unlocked": unlocked,
                "ach_total_all": total,
                "screenshots": screenshots,
                "screenshot_count": screenshot_count,
            }
        )
        return ctx

    if is_spa_nav(request):
        ctx = await fetch_ctx()
        return templates.TemplateResponse(request, "game_detail.html", ctx)

    return stream_shell_response(
        request,
        title=f"{game['name']} - Xbox",
        content_template="game_detail_content.html",
        data_factory=fetch_ctx,
        overlay_template="captures_overlay.html",
        body_class="page-game-detail",
    )


async def _game_or_404(title_id: str) -> dict:
    game = await db.get_game(title_id)
    if not game:
        raise HTTPException(404)
    return game


@router.get("/api/game/{title_id}/players", response_class=HTMLResponse)
async def game_players(request: Request, title_id: str):
    """The friends in this game. The page asks when what is stored is missing or old; only then is Xbox asked."""
    await fetch_friends_playtimes(await _game_or_404(title_id))
    game, ctx = await asyncio.gather(_game_or_404(title_id), page_ctx(request))
    ctx.update(
        {"game": game, "players": await _playtime_ranking(game, ctx), "players_due": False, "with_numbers": True}
    )
    return templates.TemplateResponse(request, "game_players.html", ctx)


@router.get("/api/game/{title_id}/store", response_class=HTMLResponse)
async def game_store(request: Request, title_id: str):
    """Genre and studio, the first time a game is opened."""
    await fetch_store_details(await _game_or_404(title_id))
    return templates.TemplateResponse(request, "game_store.html", {"game": await _game_or_404(title_id)})


@router.get("/timeline", response_class=HTMLResponse)
async def timeline_page(
    request: Request,
    event_type: str = "",
    game_search: str = "",
    date: str = "",
    date_from: str = "",
    date_to: str = "",
):
    # Backwards compat: single 'date' param → both from/to
    if date and not date_from:
        date_from = date
        date_to = date

    async def fetch_ctx() -> dict:
        # page_ctx runs as a separate task so it runs concurrently with the
        # gather below without blowing past the 6-argument typed overload of
        # asyncio.gather. page_ctx's get_page_context_data is TTL-cached, so
        # on a warm cache `await ctx_task` is near-instant.
        ctx_task = asyncio.create_task(page_ctx(request))
        (
            (events, has_more),
            (timeline_stats, month_counts),
            heatmap_rows,
            year_range,
            summaries,
        ) = await asyncio.gather(
            db.get_timeline_events(1, TIMELINE_PAGE_SIZE, event_type, game_search, date_from, date_to),
            db.get_timeline_stats_and_months(event_type, game_search, date_from, date_to),
            db.get_heatmap_data(),
            db.get_heatmap_year_range(),
            db.get_month_summaries(),
        )
        ctx = await ctx_task
        ctx.update(
            {
                "grouped_events": group_events_by_month(events, month_counts, summaries),
                "has_more": has_more,
                "page": 1,
                "event_type": event_type,
                "game_search": game_search,
                "date_from": date_from,
                "date_to": date_to,
                "timeline_stats": {**timeline_stats, "active_months": len(month_counts)},
                "active_range": timeline_active_preset(date_from, date_to),
            }
        )
        _apply_heatmap(ctx, heatmap_rows, year_range)
        return ctx

    # SPA partial: htmx targeting #main only needs the content fragment;
    # streaming would produce a broken document shell. Use the conventional
    # TemplateResponse path (base.html's is_spa_nav branch emits a fragment).
    if is_spa_nav(request):
        ctx = await fetch_ctx()
        return templates.TemplateResponse(request, "timeline.html", ctx)

    # Full page: stream the <head> before running the DB work.
    return stream_shell_response(
        request,
        title="Timeline - Xbox",
        content_template="timeline_content.html",
        data_factory=fetch_ctx,
    )


@router.get("/achievements", response_class=HTMLResponse)
async def achievements_page(
    request: Request,
    q: str = "",
    rarity: str = "",
    game: str = "",
    status: str = "",
    sort: str = "date_desc",
    group: str = "",
    page: int = 1,
):
    async def fetch_ctx() -> dict:
        ctx_task = asyncio.create_task(page_ctx(request))
        stats, games_list, near_completion, (achievements, total) = await asyncio.gather(
            db.get_achievement_stats(),
            db.get_games_with_achievements(),
            db.get_near_completion_games(),
            db.get_achievements_page(page, ACHIEVEMENTS_PAGE_SIZE, q, rarity, game, status, sort, group),
        )
        ctx = await ctx_task
        ctx.update(
            {
                "stats": stats,
                "games_list": games_list,
                "near_completion": near_completion,
                "achievements": achievements,
                "groups": achievement_groups(achievements, group, sort),
                "ach_total": total,
                "ach_page": page,
                "ach_per_page": ACHIEVEMENTS_PAGE_SIZE,
                "q": q,
                "rarity": rarity,
                "game_filter": game,
                "status_filter": status,
                "sort": sort,
                "group": group,
            }
        )
        return ctx

    if is_spa_nav(request):
        ctx = await fetch_ctx()
        return templates.TemplateResponse(request, "achievements.html", ctx)

    return stream_shell_response(
        request,
        title="Achievements - Xbox",
        content_template="achievements_content.html",
        data_factory=fetch_ctx,
    )


@router.get("/api/achievements/grid", response_class=HTMLResponse)
async def achievements_grid(
    request: Request,
    q: str = "",
    rarity: str = "",
    game: str = "",
    status: str = "",
    sort: str = "date_desc",
    group: str = "",
    page: int = 1,
    in_game: bool = False,
):
    achievements, total = await db.get_achievements_page(
        page, ACHIEVEMENTS_PAGE_SIZE, q, rarity, game, status, sort, group
    )
    return templates.TemplateResponse(
        request,
        "achievements_grid.html",
        {
            "achievements": achievements,
            "groups": achievement_groups(achievements, group, sort, in_game),
            "ach_total": total,
            "ach_page": page,
            "ach_per_page": ACHIEVEMENTS_PAGE_SIZE,
            "q": q,
            "rarity": rarity,
            "game_filter": game,
            "status_filter": status,
            "sort": sort,
            "group": group,
            "in_game": in_game,
        },
    )


@router.get("/captures", response_class=HTMLResponse)
async def captures_page(request: Request, game: str = ""):
    async def fetch_ctx() -> dict:
        (screenshots, _, has_more), months, all_months, games, ctx = await asyncio.gather(
            db.get_all_screenshots(1, CAPTURES_PAGE_SIZE, game),
            db.get_capture_months(game),
            db.get_capture_months(),
            db.get_capture_games(),
            page_ctx(request),
        )
        ctx.update(
            {
                "months": group_captures(screenshots, months),
                "capture_games": games,
                "all_months": [{**m, "label": month_label(m["month"])} for m in all_months],
                "game_filter": game,
                "total_screenshots": sum(m["count"] for m in all_months),
                "has_more": has_more,
                "view": "all",
            }
        )
        return ctx

    if is_spa_nav(request):
        ctx = await fetch_ctx()
        return templates.TemplateResponse(request, "captures.html", ctx)

    return stream_shell_response(
        request,
        title="Captures - Xbox",
        content_template="captures_content.html",
        data_factory=fetch_ctx,
        overlay_template="captures_overlay.html",
        extra_scripts_template="captures_scripts.html",
    )


async def _with_pictures(friends: list[dict]) -> list[dict]:
    """A picture Xbox no longer has: their initial instead of an empty spot."""
    gone = await asyncio.to_thread(lambda: {f["xuid"] for f in friends if is_gone(f["displayPicRaw"])})
    return [{**f, "displayPicRaw": ""} if f["xuid"] in gone else f for f in friends]


async def _playtime_ranking(game: dict, ctx: dict) -> dict | None:
    """You and the friends who played this game, by how long."""
    minutes, friends = await asyncio.gather(db.get_friends_playtimes(game["title_id"]), db.get_friends())
    players = [{**f, "minutes": minutes[f["xuid"]]} for f in friends if f["xuid"] in minutes]
    if not players:
        return None
    me = {"gamertag": ctx["gamertag"] or "You", "displayPicRaw": ctx["gamerpic"], "me": True}
    return ranking([*await _with_pictures(players), {**me, "minutes": game["minutes_played"] or 0}], "minutes")


@router.get("/friends", response_class=HTMLResponse)
async def friends_page(request: Request):
    ctx, friends, games, stats = await asyncio.gather(
        page_ctx(request),
        db.get_friends(),
        db.get_game_index(),
        db.get_dashboard_stats(),
    )
    friends = await _with_pictures(friends)
    me = {
        "gamertag": ctx["gamertag"] or "You",
        "displayPicRaw": ctx["gamerpic"],
        "gamerScore": int(stats.get("total_gamerscore") or 0),
    }
    ctx.update(friends_view(friends, games, me))
    # auto_fetch: fetches them as the page loads when there are none (e.g. first run), so it isn't blank.
    unlocks = json.loads(await db.get_setting("friends_unlocks") or "[]")
    ctx.update(
        {"friends": friends, "auto_fetch": not friends, "unlocks": friends_unlocks_view(unlocks, friends, games)}
    )
    return templates.TemplateResponse(request, "friends.html", ctx)
