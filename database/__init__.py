from .achievements import (
    get_achievement_counts,
    get_achievements,
    get_achievements_page,
    get_games_with_achievements,
    get_near_completion_games,
    get_next_achievements,
    get_unlocked_icon_urls,
    upsert_achievements,
    warm_stats_cache,
)
from .cache import _cache_clear_all, _cache_get, _cache_invalidate, _cache_invalidate_prefix, _cache_set
from .connection import close_connection, get_connection, has_backup_of_today, move_db, run_optimize, snapshot_db
from .friends import get_friends, get_friends_playtimes, set_friends_playtimes, upsert_friends
from .games import (
    get_all_games,
    get_game,
    get_game_index,
    get_games_for_change_detection,
    get_games_with_art,
    get_random_backlog_game,
    mark_game_fetched,
    recalc_game_from_achievements,
    set_game_numbers,
    set_leaving_gamepass,
    set_store_details,
    update_game_blurhash,
    update_playtimes,
    update_tracking,
    upsert_games_bulk,
)
from .heatmap import get_heatmap_data, get_heatmap_year_range, get_monthly_activity
from .rate_limit import (
    can_make_requests,
    get_api_calls_last_hour,
    get_rate_limit,
    get_rate_limit_budget,
    sync_rate_limit_from_headers,
)
from .screenshots import (
    get_all_screenshots,
    get_capture_games,
    get_capture_months,
    get_capture_thumb_urls,
    get_existing_screenshot_ids,
    get_newest_capture_urls,
    get_newest_captures,
    get_screenshot_count,
    get_screenshots_by_game,
    get_screenshots_for_game,
    upsert_screenshots,
)
from .settings import get_setting, set_setting
from .setup import init_db
from .stats import get_achievement_stats, get_dashboard_stats, get_page_context_data, get_status_counts
from .sync import (
    create_sync_log,
    fail_running_syncs,
    update_sync_log,
)
from .timeline import (
    get_month_summaries,
    get_timeline_events,
    get_timeline_stats_and_months,
    invalidate_timeline,
    mark_timeline_dirty,
)

__all__ = [
    # cache
    "_cache_clear_all",
    "_cache_get",
    "_cache_invalidate",
    "_cache_invalidate_prefix",
    "_cache_set",
    "can_make_requests",
    "close_connection",
    # sync
    "create_sync_log",
    "fail_running_syncs",
    "get_achievement_counts",
    "get_achievement_stats",
    # achievements
    "get_achievements",
    "get_achievements_page",
    "get_all_games",
    "get_all_screenshots",
    "get_api_calls_last_hour",
    "get_capture_games",
    "get_capture_months",
    "get_capture_thumb_urls",
    # connection
    "get_connection",
    # stats
    "get_dashboard_stats",
    "get_existing_screenshot_ids",
    "get_friends",
    "get_friends_playtimes",
    "get_game",
    "get_game_index",
    "get_games_for_change_detection",
    "get_games_with_achievements",
    "get_games_with_art",
    # heatmap
    "get_heatmap_data",
    "get_heatmap_year_range",
    # timeline
    "get_month_summaries",
    "get_monthly_activity",
    "get_near_completion_games",
    "get_newest_capture_urls",
    "get_newest_captures",
    "get_next_achievements",
    "get_page_context_data",
    "get_random_backlog_game",
    "get_rate_limit",
    "get_rate_limit_budget",
    "get_screenshot_count",
    "get_screenshots_by_game",
    "get_screenshots_for_game",
    # settings
    "get_setting",
    "get_status_counts",
    "get_timeline_events",
    "get_timeline_stats_and_months",
    "get_unlocked_icon_urls",
    "has_backup_of_today",
    # setup
    "init_db",
    "invalidate_timeline",
    "mark_game_fetched",
    "mark_timeline_dirty",
    "move_db",
    "recalc_game_from_achievements",
    "run_optimize",
    "set_friends_playtimes",
    "set_game_numbers",
    "set_leaving_gamepass",
    "set_setting",
    "set_store_details",
    "snapshot_db",
    # rate_limit
    "sync_rate_limit_from_headers",
    "update_game_blurhash",
    "update_playtimes",
    "update_sync_log",
    "update_tracking",
    "upsert_achievements",
    # friends
    "upsert_friends",
    # games
    "upsert_games_bulk",
    # screenshots
    "upsert_screenshots",
    "warm_stats_cache",
]
