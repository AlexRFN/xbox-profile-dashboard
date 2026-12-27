"""The capture download route: file names in any script, https only, and no API key sent to the CDN."""

import re
from urllib.parse import quote

import httpx
import pytest

import xbox_api
from routers import img

URL = "https://gameclips.xboxlive.com/shot.png"


class _Body(httpx.AsyncByteStream):
    closed = False

    async def __aiter__(self):
        yield b"PNG"

    async def aclose(self):
        self.closed = True


@pytest.fixture
def cdn(monkeypatch):
    """Both HTTP clients answered by one fake CDN; `requests` is what reached it."""

    class Cdn:
        requests: list[httpx.Request]
        body: _Body
        response: dict

    cdn = Cdn()
    cdn.requests, cdn.body, cdn.response = [], _Body(), {"status_code": 200, "headers": {"Content-Type": "image/png"}}

    def answer(request):
        cdn.requests.append(request)
        return httpx.Response(stream=cdn.body, **cdn.response)

    transport = httpx.MockTransport(answer)
    monkeypatch.setattr(img, "_http_client", httpx.AsyncClient(transport=transport, follow_redirects=True))
    monkeypatch.setattr(
        xbox_api, "_client", httpx.AsyncClient(transport=transport, headers={"X-Authorization": "secret"})
    )
    return cdn


def _get(client, url=URL, filename="shot.png"):
    return client.get("/api/captures/download", params={"url": url, "filename": filename})


@pytest.mark.parametrize(
    ("filename", "fallback"),
    [
        ("shot_2026-01-01.png", "shot_2026-01-01.png"),
        ("METAL GEAR SOLID Δ SNAKE EATER.png", "METAL GEAR SOLID _ SNAKE EATER.png"),
        ("原神.png", "__.png"),
        ("a\r\nX-Evil: 1.png", "aX-Evil 1.png"),
    ],
)
def test_filename_in_any_script(client, cdn, filename, fallback):
    resp = _get(client, filename=filename)
    assert resp.status_code == 200
    assert resp.content == b"PNG"
    full = quote(re.sub(r"[\r\n:]", "", filename))
    assert resp.headers["content-disposition"] == f"attachment; filename=\"{fallback}\"; filename*=UTF-8''{full}"


def test_api_key_never_reaches_the_cdn(client, cdn):
    _get(client)
    assert len(cdn.requests) == 1
    assert "x-authorization" not in cdn.requests[0].headers


def test_http_url_is_fetched_over_https(client, cdn):
    assert _get(client, "http" + URL.removeprefix("https")).status_code == 200
    assert [str(r.url) for r in cdn.requests] == [URL]


def test_redirect_is_not_followed_off_the_allow_list(client, cdn):
    cdn.response = {"status_code": 302, "headers": {"Location": "https://evil.example/x"}}
    assert _get(client).status_code == 502
    assert [str(r.url) for r in cdn.requests] == [URL]
    assert cdn.body.closed


def test_upstream_is_closed_when_the_response_cannot_be_built(client, cdn):
    cdn.response = {"status_code": 200, "headers": [(b"Content-Type", "image/Δ".encode())]}
    with pytest.raises(UnicodeEncodeError):
        _get(client)
    assert cdn.body.closed
