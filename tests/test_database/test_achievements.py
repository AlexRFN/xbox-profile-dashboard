import pytest

from database.achievements import (
    get_achievements,
    get_achievements_page,
    get_near_completion_games,
    update_achievement_progress,
    upsert_achievements,
)
from database.games import upsert_games_bulk


def _achs(n_total: int, n_unlocked: int) -> list[dict]:
    return [
        {
            "achievement_id": f"a{i}",
            "name": f"Ach {i}",
            "progress_state": "Achieved" if i < n_unlocked else "NotStarted",
            "time_unlocked": "2023-01-01T12:00:00Z" if i < n_unlocked else None,
        }
        for i in range(n_total)
    ]


@pytest.mark.asyncio
async def test_near_completion_remaining_uses_stored_achievements_when_api_total_is_zero():
    # Xbox reports totalAchievements=0 for some titles (Hades II: 46 unlocked of 49);
    # "left" was total - current = -46.
    await upsert_games_bulk(
        [
            {
                "title_id": "NC1",
                "name": "Zero Total",
                "progress_percentage": 94,
                "current_achievements": 46,
                "total_achievements": 0,
            }
        ]
    )
    await upsert_achievements("NC1", _achs(49, 46))
    games = await get_near_completion_games(80, 10)
    row = next(g for g in games if g["title_id"] == "NC1")
    assert row["remaining_achievements"] == 3


@pytest.mark.asyncio
async def test_near_completion_remaining_keeps_valid_api_total_over_stored_dlc_rows():
    # The stored list includes DLC achievements the API total leaves out
    # (Assassin's Creed Shadows: total 72, 75 rows, 70 unlocked). A valid total
    # wins, so "left" matches the Library's 70/72.
    await upsert_games_bulk(
        [
            {
                "title_id": "NC4",
                "name": "With DLC",
                "progress_percentage": 97,
                "current_achievements": 70,
                "total_achievements": 72,
            }
        ]
    )
    await upsert_achievements("NC4", _achs(75, 70))
    games = await get_near_completion_games(80, 10)
    row = next(g for g in games if g["title_id"] == "NC4")
    assert row["remaining_achievements"] == 2


@pytest.mark.asyncio
async def test_near_completion_remaining_never_negative_and_unknown_when_no_total():
    await upsert_games_bulk(
        [
            # Stale total one below the unlocked count, no achievement rows stored.
            {
                "title_id": "NC2",
                "name": "Stale",
                "progress_percentage": 90,
                "current_achievements": 13,
                "total_achievements": 12,
            },
            # No total and nothing stored: unknown, not a number.
            {
                "title_id": "NC3",
                "name": "Unknown",
                "progress_percentage": 85,
                "current_achievements": 5,
                "total_achievements": 0,
            },
        ]
    )
    games = {g["title_id"]: g for g in await get_near_completion_games(80, 10)}
    assert games["NC2"]["remaining_achievements"] == 0
    assert games["NC3"]["remaining_achievements"] is None


@pytest.mark.asyncio
async def test_upsert_and_get_achievements():
    await upsert_games_bulk([{"title_id": "1", "name": "Game A"}])

    achievements = [
        {
            "achievement_id": "a1",
            "name": "First Blood",
            "gamerscore": 10,
            "progress_state": "Achieved",
            "time_unlocked": "2023-01-01T12:00:00Z",
        },
        {
            "achievement_id": "a2",
            "name": "Master",
            "gamerscore": 50,
            "progress_state": "NotStarted",
            "time_unlocked": None,
        },
    ]

    upserted = await upsert_achievements("1", achievements)
    assert upserted == 2

    saved = await get_achievements("1")
    assert len(saved) == 2
    assert saved[0]["achievement_id"] == "a1"
    assert saved[0]["progress_state"] == "Achieved"


@pytest.mark.asyncio
async def test_update_achievement_progress():
    await upsert_games_bulk([{"title_id": "2", "name": "Game B"}])
    await upsert_achievements("2", [{"achievement_id": "a1", "name": "Test", "progress_state": "NotStarted"}])

    await update_achievement_progress(
        "2",
        [
            {
                "achievement_id": "a1",
                "progress_state": "Achieved",
                "gamerscore": 20,
                "time_unlocked": "2023-01-02T00:00:00Z",
            }
        ],
    )

    saved = await get_achievements("2")
    assert saved[0]["progress_state"] == "Achieved"
    assert saved[0]["gamerscore"] == 20
    assert saved[0]["time_unlocked"] == "2023-01-02T00:00:00Z"


@pytest.mark.asyncio
async def test_get_achievements_page():
    await upsert_games_bulk([{"title_id": "3", "name": "Game C"}])
    await upsert_achievements(
        "3",
        [
            {
                "achievement_id": "1",
                "name": "Find me",
                "description": "Hidden item",
                "progress_state": "Achieved",
                "gamerscore": 5,
            },
            {
                "achievement_id": "2",
                "name": "Ignore me",
                "description": "Nothing",
                "progress_state": "NotStarted",
                "gamerscore": 10,
            },
        ],
    )

    results, total = await get_achievements_page(q="Find")
    assert total == 1
    assert results[0]["name"] == "Find me"

    results, total = await get_achievements_page(status="locked")
    assert total == 1
    assert results[0]["name"] == "Ignore me"
