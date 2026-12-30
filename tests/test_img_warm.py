"""Tests for sync-time thumb warming — `warm_thumbs` / `missing_warm_widths`
in routers/img.py and the selection logic in sync/profile.py.

CACHE_DIR is monkeypatched to a tmp dir so these tests never touch the real
disk cache and need no cleanup.
"""

from io import BytesIO
from pathlib import Path

import pytest
from PIL import Image, UnidentifiedImageError

from routers import img as img_module
from routers.img import _cache_key, is_proxied_url, missing_warm_widths, warm_thumbs
from sync.profile import _select_games_needing_art

PROXIED_URL = "https://images-eds-ssl.xboxlive.com/image?url=WARM_TEST"
STORE_URL = "https://store-images.s-microsoft.com/image/apps.123"
UNPROXIED_URL = "https://example.com/img.png"
WIDTHS = (96, 320)


def _png_bytes(size=(640, 360)) -> bytes:
    buf = BytesIO()
    Image.new("RGB", size, (0, 128, 255)).save(buf, format="PNG")
    return buf.getvalue()


@pytest.fixture
def cache_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(img_module, "CACHE_DIR", tmp_path)
    return tmp_path


def _thumb_path(cache_dir, url, width):
    return cache_dir / f"{_cache_key(url, width)}.webp"


class TestIsProxiedUrl:
    def test_xbox_cdn_hosts_proxied(self):
        assert is_proxied_url(PROXIED_URL)
        assert is_proxied_url(STORE_URL)
        assert is_proxied_url("https://screenshotscontent-t5001.media.xboxlive.com/x/a.png")

    def test_foreign_hosts_and_junk_not_proxied(self):
        assert not is_proxied_url(UNPROXIED_URL)
        assert not is_proxied_url("http://images-eds-ssl.xboxlive.com/insecure")
        assert not is_proxied_url("not a url")


class TestMissingWarmWidths:
    def test_all_missing_when_cache_empty(self, cache_dir):
        assert missing_warm_widths(PROXIED_URL, WIDTHS) == list(WIDTHS)

    def test_partial_when_one_width_cached(self, cache_dir):
        _thumb_path(cache_dir, PROXIED_URL, 96).write_bytes(b"x")
        assert missing_warm_widths(PROXIED_URL, WIDTHS) == [320]

    def test_empty_for_unproxied_host(self, cache_dir):
        assert missing_warm_widths(UNPROXIED_URL, WIDTHS) == []


class TestWarmThumbs:
    def test_writes_all_missing_widths(self, cache_dir):
        written = warm_thumbs(PROXIED_URL, _png_bytes(), WIDTHS)
        assert written == 2
        for w in WIDTHS:
            path = _thumb_path(cache_dir, PROXIED_URL, w)
            assert path.exists()
            img = Image.open(path)
            assert img.format == "WEBP"
            assert img.width <= w

    def test_skips_existing_widths(self, cache_dir):
        _thumb_path(cache_dir, PROXIED_URL, 96).write_bytes(b"existing")
        written = warm_thumbs(PROXIED_URL, _png_bytes(), WIDTHS)
        assert written == 1
        # Pre-existing file untouched.
        assert _thumb_path(cache_dir, PROXIED_URL, 96).read_bytes() == b"existing"

    def test_noop_for_unproxied_host(self, cache_dir):
        assert warm_thumbs(UNPROXIED_URL, _png_bytes(), WIDTHS) == 0
        assert list(cache_dir.iterdir()) == []

    def test_store_images_host_warmable(self, cache_dir):
        assert warm_thumbs(STORE_URL, _png_bytes(), WIDTHS) == 2

    def test_raises_on_corrupt_bytes(self, cache_dir):
        with pytest.raises(UnidentifiedImageError):
            warm_thumbs(PROXIED_URL, b"not an image", WIDTHS)

    def test_idempotent_second_call_writes_nothing(self, cache_dir):
        assert warm_thumbs(PROXIED_URL, _png_bytes(), WIDTHS) == 2
        assert warm_thumbs(PROXIED_URL, _png_bytes(), WIDTHS) == 0


class TestSelectGamesNeedingArt:
    def _warm_all(self, url, monkeypatch_widths):
        warm_thumbs(url, _png_bytes(), monkeypatch_widths)

    def test_fully_warm_game_not_selected(self, cache_dir, monkeypatch):
        monkeypatch.setattr("sync.profile.IMG_WARM_WIDTHS", WIDTHS)
        self._warm_all(PROXIED_URL, WIDTHS)
        games = [{"title_id": "1", "display_image": PROXIED_URL, "blurhash": "LKO2?U%2Tw=w"}]
        assert _select_games_needing_art(games, 50) == []

    def test_missing_blurhash_selected(self, cache_dir, monkeypatch):
        monkeypatch.setattr("sync.profile.IMG_WARM_WIDTHS", WIDTHS)
        self._warm_all(PROXIED_URL, WIDTHS)
        games = [{"title_id": "1", "display_image": PROXIED_URL, "blurhash": None}]
        todo = _select_games_needing_art(games, 50)
        assert len(todo) == 1
        _game, needs_blurhash, needs_thumbs = todo[0]
        assert needs_blurhash and not needs_thumbs

    def test_missing_thumbs_selected(self, cache_dir, monkeypatch):
        monkeypatch.setattr("sync.profile.IMG_WARM_WIDTHS", WIDTHS)
        games = [{"title_id": "1", "display_image": PROXIED_URL, "blurhash": "LKO2?U%2Tw=w"}]
        todo = _select_games_needing_art(games, 50)
        assert len(todo) == 1
        _game, needs_blurhash, needs_thumbs = todo[0]
        assert needs_thumbs and not needs_blurhash

    def test_unproxied_host_only_triggers_on_blurhash(self, cache_dir, monkeypatch):
        monkeypatch.setattr("sync.profile.IMG_WARM_WIDTHS", WIDTHS)
        games = [
            {"title_id": "1", "display_image": UNPROXIED_URL, "blurhash": "LKO2?U%2Tw=w"},
            {"title_id": "2", "display_image": UNPROXIED_URL, "blurhash": None},
        ]
        todo = _select_games_needing_art(games, 50)
        assert [g["title_id"] for g, _, _ in todo] == ["2"]

    def test_max_count_respected(self, cache_dir, monkeypatch):
        monkeypatch.setattr("sync.profile.IMG_WARM_WIDTHS", WIDTHS)
        games = [{"title_id": str(i), "display_image": PROXIED_URL, "blurhash": None} for i in range(10)]
        assert len(_select_games_needing_art(games, 3)) == 3


class TestEncodeFromCache:
    def test_small_thumb_comes_from_the_large_one_on_disk(self, cache_dir):
        warm_thumbs(PROXIED_URL, _png_bytes((754, 424)), (1508,))
        out = _thumb_path(cache_dir, PROXIED_URL, 320)
        assert img_module._encode_from_cache(PROXIED_URL, 320, out)
        assert Image.open(out).size == (320, 180)

    def test_nothing_on_disk_or_corrupt_falls_through_to_a_download(self, cache_dir):
        out = _thumb_path(cache_dir, PROXIED_URL, 320)
        assert not img_module._encode_from_cache(PROXIED_URL, 320, out)
        _thumb_path(cache_dir, PROXIED_URL, 1508).write_bytes(b"junk")
        assert not img_module._encode_from_cache(PROXIED_URL, 320, out)
        assert not out.exists()


class TestCaptureThumbs:
    async def _run(self, cache_dir, monkeypatch, urls, max_downloads=5, status=200):
        from types import SimpleNamespace

        from sync import screenshots as shots

        fetched = []

        class Client:
            async def get(self, url):
                fetched.append(url)
                return SimpleNamespace(status_code=status, content=_png_bytes((754, 424)))

        async def client():
            return Client()

        async def listed():
            return urls

        async def no_wait(_):
            return None

        monkeypatch.setattr(shots, "get_capture_thumb_urls", listed)
        monkeypatch.setattr(img_module, "_get_client", client)
        monkeypatch.setattr(img_module, "last_request_at", -1e9)
        monkeypatch.setattr(shots.asyncio, "sleep", no_wait)
        return await shots.warm_capture_thumbs(max_downloads), fetched

    async def test_made_from_disk_without_a_download(self, cache_dir, monkeypatch):
        warm_thumbs(PROXIED_URL, _png_bytes((754, 424)), (1508,))
        made, fetched = await self._run(cache_dir, monkeypatch, [PROXIED_URL])
        assert (made, fetched) == (1, [])
        assert missing_warm_widths(PROXIED_URL, (320, 480, 1508)) == []

    async def test_downloads_stop_at_the_cap(self, cache_dir, monkeypatch):
        urls = [f"{PROXIED_URL}{i}" for i in range(4)]
        made, fetched = await self._run(cache_dir, monkeypatch, urls, max_downloads=2)
        assert made == 2
        assert fetched == urls[:2]

    async def test_a_thumb_xbox_no_longer_has_is_asked_for_once(self, cache_dir, monkeypatch):
        assert await self._run(cache_dir, monkeypatch, [PROXIED_URL], status=404) == (0, [PROXIED_URL])
        assert await self._run(cache_dir, monkeypatch, [PROXIED_URL], status=404) == (0, [])
        monkeypatch.setattr(img_module, "_GONE_TTL", -1)  # a week later
        assert await self._run(cache_dir, monkeypatch, [PROXIED_URL]) == (1, [PROXIED_URL])

    async def test_a_cover_gets_its_new_sizes_from_the_copy_on_disk(self, cache_dir, monkeypatch):
        from config import IMG_WARM_WIDTHS
        from sync import screenshots as shots

        async def games():
            return [{"title_id": "1", "display_image": STORE_URL, "blurhash": "x"}]

        monkeypatch.setattr(shots, "get_games_with_art", games)
        warm_thumbs(STORE_URL, _png_bytes((2000, 2000)), (960,))
        assert await self._run(cache_dir, monkeypatch, []) == (1, [])
        assert missing_warm_widths(STORE_URL, IMG_WARM_WIDTHS) == []

    async def test_icons_without_any_copy_come_first_then_the_newest(self, cache_dir, monkeypatch):
        from config import ICON_WARM_WIDTHS
        from sync import screenshots as shots

        small, new, old, ready = (f"{PROXIED_URL}{n}" for n in ("small", "new", "old", "ready"))
        warm_thumbs(small, _png_bytes(), (96,))
        warm_thumbs(ready, _png_bytes(), ICON_WARM_WIDTHS)

        async def unlocked():
            return [small, ready, new, old]

        monkeypatch.setattr(shots, "get_unlocked_icon_urls", unlocked)
        monkeypatch.setattr(shots, "warm_capture_thumbs", lambda n: shots.warm_achievement_icons(n))
        assert await self._run(cache_dir, monkeypatch, [], max_downloads=2) == (2, [new, old])
        assert missing_warm_widths(new, ICON_WARM_WIDTHS) == []
        assert await self._run(cache_dir, monkeypatch, []) == (1, [small])

    async def test_the_newest_are_ready_for_the_viewer(self, cache_dir, monkeypatch):
        from config import CAPTURE_VIEWER_WIDTH
        from sync import screenshots as shots

        async def newest(limit):
            return [PROXIED_URL]

        monkeypatch.setattr(shots, "get_newest_capture_urls", newest)
        assert await self._run(cache_dir, monkeypatch, []) == (1, [PROXIED_URL])
        assert missing_warm_widths(PROXIED_URL, (CAPTURE_VIEWER_WIDTH,)) == []
        lightbox = Path(__file__).resolve().parent.parent / "static/js/src/lightbox.js"
        assert f"_LIGHTBOX_COPY_W = {CAPTURE_VIEWER_WIDTH};" in lightbox.read_text(encoding="utf-8")
