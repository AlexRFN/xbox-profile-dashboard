"""Tests for Jinja2 filter functions and event grouping helpers in helpers.py."""

from datetime import UTC, datetime

import pytest

from helpers import (
    format_date,
    format_playtime,
    format_timeago,
    friends_view,
    from_json,
    group_events_by_day,
    group_events_by_month,
    hours_ago,
    last_seen,
    normalize_image_url,
    thumb,
)

# ---------------------------------------------------------------------------
# format_playtime
# ---------------------------------------------------------------------------


class TestFormatPlaytime:
    def test_none_returns_none(self):
        assert format_playtime(None) is None

    def test_zero_returns_none(self):
        assert format_playtime(0) is None

    def test_minutes_only(self):
        assert format_playtime(45) == "45m"

    def test_hours_and_minutes(self):
        assert format_playtime(90) == "1h 30m"

    def test_exact_hours(self):
        assert format_playtime(120) == "2h 0m"

    def test_large_value(self):
        result = format_playtime(10000)
        assert result is not None and "h" in result


# ---------------------------------------------------------------------------
# format_date
# ---------------------------------------------------------------------------


class TestFormatDate:
    def test_none_returns_none(self):
        assert format_date(None) is None

    def test_empty_returns_none(self):
        assert format_date("") is None

    def test_iso_datetime(self):
        result = format_date("2024-05-15T10:00:00Z")
        assert isinstance(result, str)
        assert "2024" in result
        assert "May" in result

    def test_date_only_string(self):
        result = format_date("2024-05-15")
        # Pure date strings parse as datetime and get formatted
        assert result is not None
        assert "2024" in result

    def test_invalid_string_returned_as_is(self):
        result = format_date("not-a-date")
        # 10 chars, so len >= 10 → returns str[:10] = "not-a-date"
        assert result == "not-a-date"


# ---------------------------------------------------------------------------
# format_timeago
# ---------------------------------------------------------------------------


class TestFormatTimeago:
    def test_none_returns_never(self):
        assert format_timeago(None) == "Never"

    def test_empty_returns_never(self):
        assert format_timeago("") == "Never"

    def test_recent_timestamp_returns_ago_string(self):
        from datetime import UTC, datetime, timedelta

        recent = (datetime.now(UTC) - timedelta(minutes=5)).isoformat()
        result = format_timeago(recent)
        assert "ago" in result or "just now" in result

    def test_very_recent_returns_just_now(self):
        from datetime import UTC, datetime, timedelta

        recent = (datetime.now(UTC) - timedelta(seconds=10)).isoformat()
        assert format_timeago(recent) == "just now"

    def test_old_date_returns_formatted(self):
        result = format_timeago("2020-01-01T00:00:00Z")
        assert "2020" in result

    def test_invalid_string_returned_as_is(self):
        assert format_timeago("garbage") == "garbage"


# ---------------------------------------------------------------------------
# from_json
# ---------------------------------------------------------------------------


class TestFromJson:
    def test_valid_json_string(self):
        assert from_json('["a", "b"]') == ["a", "b"]

    def test_invalid_json_returns_empty_list(self):
        assert from_json("not json") == []

    def test_none_returns_empty_list(self):
        assert from_json(None) == []

    def test_already_list_passthrough(self):
        assert from_json(["x"]) == ["x"]

    def test_empty_string_returns_empty_list(self):
        assert from_json("") == []


# ---------------------------------------------------------------------------
# thumb
# ---------------------------------------------------------------------------


class TestThumb:
    def test_microsoft_url_routes_through_proxy(self):
        url = "https://store-images.s-microsoft.com/image/abc123"
        result = thumb(url, 120)
        assert result.startswith("/img?u=")
        assert "w=240" in result  # 2x retina

    def test_non_microsoft_url_unchanged(self):
        url = "https://example.com/img.png"
        assert thumb(url) == url

    def test_none_returns_empty_string(self):
        assert thumb(None) == ""

    def test_url_with_query_params_also_proxied(self):
        url = "https://store-images.s-microsoft.com/image/abc?existing=1"
        result = thumb(url, 48)
        assert result.startswith("/img?u=")
        assert "existing%3D1" in result  # original query survives, URL-encoded

    def test_xboxlive_image_routes_through_proxy(self):
        url = "https://images-eds-ssl.xboxlive.com/image?url=ABC"
        result = thumb(url, 48)
        assert result.startswith("/img?u=")
        assert "w=96" in result  # 2x retina

    def test_sizes_share_one_escaped_url(self, monkeypatch):
        import helpers

        url = "https://example.media.xboxlive.com/shot ?id=1&n=2"
        calls = []
        quote = helpers.quote

        def counted(value, safe):
            calls.append(value)
            return quote(value, safe=safe)

        monkeypatch.setattr(helpers, "quote", counted)
        for size in (754, 160, 240, 754):
            assert thumb(url, size) == f"/img?u={quote(url, safe='')}&w={2 * size}"
        assert calls == [url]

    def test_screenshot_thumb_routes_through_proxy(self):
        url = "https://screenshotscontent-t5001.media.xboxlive.com/xuid-1/abc_Thumbnail.PNG"
        result = thumb(url, 754)
        assert result.startswith("/img?u=")
        assert "w=1508" in result


# ---------------------------------------------------------------------------
# normalize_image_url
# ---------------------------------------------------------------------------


class TestNormalizeImageUrl:
    def test_http_rewritten_to_https(self):
        assert normalize_image_url("http://example.com/img.png") == "https://example.com/img.png"

    def test_https_unchanged(self):
        assert normalize_image_url("https://example.com/img.png") == "https://example.com/img.png"

    def test_empty_returns_empty(self):
        assert normalize_image_url("") == ""

    def test_relative_url_unchanged(self):
        assert normalize_image_url("/static/img.png") == "/static/img.png"

    def test_bare_domain_gets_https(self):
        result = normalize_image_url("example.com/img.png")
        assert result.startswith("https://")


# ---------------------------------------------------------------------------
# group_events_by_day / group_events_by_month
# ---------------------------------------------------------------------------


def _event(day="2024-05-15", title_id="G1", kind="achievement", **over):
    base = {"event_type": kind, "event_day": day, "event_date": f"{day}T10:00:00Z", "title_id": title_id}
    return {**base, "game_name": f"Game {title_id}", "event_value": 10, "rarity_pct": 40.0, **over}


def test_a_day_has_one_card_per_game():
    # Played by turns, a game still has one card, and what it started or finished is on it.
    evs = [_event(kind="completion"), _event(), _event(title_id="G2"), _event(), _event(kind="first_played")]
    days = group_events_by_day([*evs, _event("2024-05-14")])
    assert [(d["day"], len(d["cards"])) for d in days] == [("2024-05-15", 2), ("2024-05-14", 1)]
    first = days[0]["cards"][0]
    assert (len(first["achievements"]), first["gamerscore"], first["started"]) == (2, 20, True)
    assert first["completion"] is evs[0] and not days[0]["cards"][1]["started"]
    assert group_events_by_day([]) == []


def test_only_what_hardly_anybody_has_is_a_star():
    pcts = [40.0, 0.9, 0.2, None, 0.5]
    star = group_events_by_day([_event(rarity_pct=p) for p in pcts])[0]["cards"][0]["star"]
    assert star["rarity_pct"] == 0.2
    for pct in (1.0, None, 0):
        assert group_events_by_day([_event(rarity_pct=pct)])[0]["cards"][0]["star"] is None


def test_months_carry_their_own_totals():
    months = group_events_by_month(
        [_event(), _event("2024-04-30")], {"2024-05": {"achievement_count": 99}}, {"2024-05": {"before": 5}}
    )
    assert [m["label"] for m in months] == ["May 2024", "April 2024"]
    assert months[0]["achievement_count"] == 99 and len(months[0]["days"]) == 1
    assert months[0]["summary"] == {"label": "May 2024", "before_label": "April", "before": 5}


def test_playtime_has_a_thousands_comma():
    assert format_playtime(13628 * 60 + 11) == "13,628h 11m"


@pytest.mark.parametrize(
    ("said", "shown"),
    [
        ("Last seen 60d ago: Netflix", ("2 months ago", "Netflix")),
        ("Last seen 1h ago", ("1 hour ago", None)),
        ("Last seen 326d ago: ", ("10 months ago", None)),
        ("Last seen 25m ago: Halo: Reach", ("25 minutes ago", "Halo: Reach")),
        ("Τελευταία εμφάνιση πριν από 1286 ημ.: Microsoft \u200dStore", ("3 years ago", None)),
        ("Τελευταία εμφάνιση πριν από 13 ώρ.: Online", ("13 hours ago", None)),
        ("Τελευταία εμφάνιση πριν από 36 λ.: Home", ("36 minutes ago", None)),
        ("Εκτός σύνδεσης", (None, None)),
        (None, (None, None)),
        ("Last seen: yesterday", (None, None)),
    ],
)
def test_last_seen_reads_xboxs_sentence(said, shown):
    hours, what = last_seen(said)
    assert (hours_ago(hours) if hours is not None else None, what) == shown


def _friend(name, score, text="Offline", **more):
    return {
        "xuid": name, "gamertag": name, "displayPicRaw": "", "gamerScore": score, "presenceState": "Offline",
        "presenceText": text, "presenceGame": None, "presenceTitleId": None, "updatedAt": "2026-01-10 12:00:00", **more,
    }  # fmt: skip


def test_friends_page_by_game_by_time_and_by_score():
    halo = {"presenceState": "Online", "presenceGame": "Halo", "presenceTitleId": "7"}
    friends = [
        _friend("Unknown", 1, **{**halo, "presenceGame": "Elsewhere", "presenceTitleId": "9"}),
        _friend("InHalo", 500, **halo),
        _friend("AlsoInHalo", 90, **halo),
        _friend("Idle", 80, presenceState="Online"),
        _friend("Yesterday", 70, "Last seen 20h ago: Forza"),
        _friend("Hidden", 60),
        _friend("Lately", 50, "Last seen 2h ago: Home"),
    ]
    games = [{"title_id": 7, "name": "Halo Infinite"}, {"title_id": 8, "name": "FORZA"}]
    at = datetime(2026, 1, 10, 18, tzinfo=UTC)  # six hours after Xbox said so
    v = friends_view(friends, games, {"gamertag": "Me", "displayPicRaw": "", "gamerScore": 85}, at)
    # One card a game, a game of mine first and under the name it has there.
    assert [(c["name"], [f["gamertag"] for f in c["friends"]]) for c in v["playing"]] == [
        ("Halo Infinite", ["InHalo", "AlsoInHalo"]),
        ("Elsewhere", ["Unknown"]),
    ]
    rows = {g["name"]: [(r["friend"]["gamertag"], r["ago"], r.get("what")) for r in g["rows"]] for g in v["groups"]}
    assert rows == {
        "Last 24 hours": [("Idle", "Online", None), ("Lately", "8 hours ago", None)],
        "Last 7 days": [("Yesterday", "1 day ago", "Forza")],
        "Last seen not shared": [("Hidden", None, None)],
    }
    assert v["groups"][1]["rows"][0]["game"]["title_id"] == 8
    assert (v["my_rank"], v["ahead"]["gamertag"], v["to_pass"]) == (3, "AlsoInHalo", 6)


def test_the_ranking_shows_the_top_and_whoever_is_around_you():
    friends = [_friend(f"F{n}", 1000 - n) for n in range(20)]
    me = {"gamertag": "Me", "displayPicRaw": ""}
    ranks = lambda score: [r["rank"] for r in friends_view(friends, [], {**me, "gamerScore": score})["ranks"]]  # noqa: E731
    assert ranks(5000) == [1, 2, 3, 4, 5, 6, 7, 8]
    assert ranks(989.5) == [1, 2, 3, 10, 11, 12, 13, 14]
    assert ranks(0) == [1, 2, 3, 19, 20, 21]
    alone = friends_view([], [], {**me, "gamerScore": 0})
    assert alone["my_rank"] == 1 and alone["ahead"] is None and alone["groups"] == []
