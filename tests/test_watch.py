"""The flight recorder: what the page's worker writes down (watch.js, run in Node), and where it goes."""

import asyncio
import json
import logging
import shutil
import subprocess
from logging.handlers import RotatingFileHandler
from pathlib import Path

import pytest

from logging_config import log_to_file

SRC = (Path(__file__).resolve().parent.parent / "static/js/src/watch.js").read_text(encoding="utf-8")

# The worker by itself: a clock turned by hand, and a server that notes what it gets.
WORKER = """
let now = 0, tick, up = true; const got = [];
Object.defineProperty(globalThis, 'performance', { value: { now: () => now } });
globalThis.self = globalThis;
globalThis.setInterval = (f) => { tick = f; };
globalThis.fetch = async (u, o) => { if (!up) throw new Error('away'); got.push(...JSON.parse(o.body)); return { ok: true }; };
const say = (...m) => self.onmessage({ data: m });
const wait = async (s, alive) => { for (let i = 0; i < s; i++) { now += 1000; if (alive) say('beat', { page: '/' }); tick(); await null; await null; await null; } };
"""


def _worker(code: str):
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    page = f"{SRC}\n(async () => {{ {WORKER} const keeper = {_keeper()}; keeper(1000, 5000); say('url', '/api/diag'); {code} }})();"
    out = subprocess.run([node, "-"], input=page, capture_output=True, encoding="utf-8", check=True, timeout=20)
    return json.loads(out.stdout)


def _keeper() -> str:
    start = SRC.index("function keeper(")
    return SRC[start : SRC.index("\n    }\n", start) + 6]


def test_a_page_that_hangs_is_written_down_with_its_last_steps():
    got = _worker("""
        await wait(3, true);
        say('note', 3100, 'pointerdown on a.pc-cover'); say('note', 3200, 'flight in');
        await wait(9, false);
        const during = got.length;
        await wait(2, true);
        console.log(JSON.stringify([during, got]));
    """)
    during, (stuck, back) = got
    assert during == 1, "once, while it still hangs: the worker is a thread of its own"
    assert stuck["kind"] == "stuck" and stuck["page"] == "/" and stuck["for"] > 5000
    assert stuck["notes"] == [[3100, "pointerdown on a.pc-cover"], [3200, "flight in"]]
    assert back["kind"] == "back" and back["after"] >= 9000


def test_a_page_nobody_looks_at_or_a_sleeping_computer_is_not_stuck():
    assert (
        _worker("""
        await wait(2, true);
        say('asleep', true); await wait(60, false); say('asleep', false);
        await wait(2, true);
        now += 3600000; tick(); await wait(3, true);
        console.log(JSON.stringify(got));
    """)
        == []
    )


def test_what_could_not_be_sent_is_sent_later():
    got = _worker("""
        up = false;
        await wait(2, true); say('say', 'error', { text: 'x' }); await wait(3, true);
        const before = got.length;
        up = true; await wait(1, true);
        console.log(JSON.stringify([before, got.map((e) => [e.kind, e.text])]));
    """)
    assert got == [0, [["error", "x"]]]


def test_it_ends_up_in_the_log_one_line_each(client, caplog):
    with caplog.at_level(logging.INFO, logger="page"):
        r = client.post(
            "/api/diag",
            json=[
                {"kind": "stuck", "notes": [[1, "a\nb"]]},
                {"type": "crash", "body": {"reason": "unresponsive", "stack": "at f"}},
                "x",
            ],
        )
        assert r.status_code == 204
        assert (client.post("/api/diag", content="{", headers={"Content-Type": "application/json"})).status_code == 400
        assert (
            client.post("/api/diag", content="x" * 70_000, headers={"Content-Type": "application/json"})
        ).status_code == 413
    lines = [(m.levelname, m.getMessage()) for m in caplog.records if m.name == "page"]
    assert [m[0] for m in lines] == ["ERROR", "ERROR"] and all("\n" not in m[1] for m in lines)
    assert "unresponsive" in lines[1][1]


def test_nobody_else_writes_in_the_log(client, caplog):
    with caplog.at_level(logging.INFO, logger="page"):
        assert (
            client.post("/api/diag", content='[{"kind": "error"}]', headers={"Content-Type": "text/plain"}).status_code
            == 415
        )
        assert (
            client.post("/api/diag", json=[{"kind": "error"}], headers={"Sec-Fetch-Site": "cross-site"}).status_code
            == 403
        )
        assert not [m for m in caplog.records if m.name == "page"]
        client.post("/api/diag", json=[{"kind": "x\nERROR made up"}, {"kind": ["stuck"]}])
        report = {"Content-Type": "application/reports+json", "Sec-Fetch-Site": "same-origin"}
        assert client.post("/api/diag", content='[{"type": "crash"}]', headers=report).status_code == 204
    lines = [m.getMessage() for m in caplog.records if m.name == "page"]
    assert lines == ["? {}", "? {}", "crash {}"]


def test_chrome_is_asked_where_a_page_hung(client):
    r = client.get("/")
    assert r.headers["Document-Policy"] == "include-js-call-stacks-in-crash-reports"
    assert r.headers["Reporting-Endpoints"].endswith('/api/diag"')


def test_the_log_file_does_not_grow_for_ever(tmp_path):
    root = logging.getLogger()
    had = root.handlers[:]
    root.handlers = []
    try:
        log_to_file(tmp_path / "logs")
        log_to_file(tmp_path / "logs")
        (handler,) = root.handlers
        assert isinstance(handler, RotatingFileHandler) and handler.maxBytes > 0 and handler.backupCount > 0
        handler.close()
    finally:
        root.handlers = had


def test_a_slow_frame_says_what_it_was_spent_on():
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    start = SRC.index("function slowFrame(")
    code = SRC[start : SRC.index("\n    }\n", start) + 6]
    out = subprocess.run(
        [node, "-"],
        input=code
        + """
        const script = (sourceFunctionName, duration, forcedStyleAndLayoutDuration) => ({ sourceFunctionName, duration, forcedStyleAndLayoutDuration });
        console.log(JSON.stringify([
            slowFrame({ startTime: 1000, duration: 200, renderStart: 1050, styleAndLayoutStart: 1130, scripts: [script('tiny', 1, 0), script('build', 78.4, 40.2)] }, false),
            slowFrame({ startTime: 1000, duration: 150, renderStart: 0, styleAndLayoutStart: 0, scripts: [] }, true),   // nothing was drawn
        ]));""",
        capture_output=True,
        encoding="utf-8",
        check=True,
        timeout=20,
    )
    drawn, not_drawn = json.loads(out.stdout)
    assert (drawn["before"], drawn["inside"], drawn["style"]) == (50, 80, 70) and drawn["ms"] == 200
    assert drawn["scripts"] == ["build 78ms (layout 40ms)", "tiny 1ms"]
    assert (not_drawn["before"], not_drawn["inside"], not_drawn["style"], not_drawn["warmup"]) == (150, 0, 0, True)


async def test_slow_pictures_share_a_line_and_other_requests_keep_theirs(monkeypatch, caplog):
    """A screenful of new pictures wrote a line each: 195 of them in one log, and nothing else to be found."""
    import httpx

    import main

    monkeypatch.setattr(main, "SLOW_REQUEST_MS", -1)
    monkeypatch.setattr(main, "SLOW_PICTURES_S", 0.3)
    with caplog.at_level("INFO", logger="xbox.app"):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://test") as client:
            for _ in range(3):
                await client.get("/img")  # refused, there is no address in it: that is enough here
            await client.get("/static/css/tokens.css")
        for _ in range(100):  # not a fixed time: on a busy machine it was over before the line was written
            if any("slow pictures" in r.getMessage() for r in caplog.records):
                break
            await asyncio.sleep(0.05)
    said = [r.getMessage() for r in caplog.records if r.name == "xbox.app"]
    assert [m for m in said if "/img" in m] == []
    assert [m.split(",")[0] for m in said if "slow pictures" in m] == ["3 slow pictures"]
    assert any(m.startswith("GET /static/css/tokens.css took") for m in said)
    assert not main._slow_pictures


FELT = """
let now = 0, frame; const said = [], heard = {};
Object.defineProperty(globalThis, 'performance', { value: { now: () => now } });
globalThis.location = { pathname: '/captures', origin: '', href: 'http://localhost/' };
globalThis.document = { hidden: false, addEventListener() {} };
globalThis.window = { addEventListener: (t, f) => { (heard[t] ||= []).push(f); } };
globalThis.requestAnimationFrame = (f) => { frame = f; };
globalThis.setInterval = () => {};
URL.createObjectURL = () => '';
globalThis.Worker = class { postMessage(m) { if (m[0] === 'say') said.push(m.slice(1)); } };
const frames = (...ms) => { for (const d of ms) { now += d; const f = frame; frame = null; if (f) f(now); } };
const hand = (t, e = {}) => heard[t].forEach((f) => f({ target: null, key: '', ...e }));
const smooth = Array(90).fill(16);
"""


def _felt(code: str):
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    page = f"{FELT}{SRC}\n{code}\nconsole.log(JSON.stringify([said, !!frame]));"
    out = subprocess.run([node, "-"], input=page, capture_output=True, encoding="utf-8", check=True, timeout=20)
    return json.loads(out.stdout)


def test_a_click_that_was_not_answered_smoothly_is_written_down():
    # The owner's hitches were 33 to 100ms of the graphics card's: no script was slow, and the log said nothing.
    said, looking = _felt(
        "hand('pointerdown'); frames(...smooth); hand('pointerdown'); frames(16, 50, 33, 16, 100, ...smooth);"
    )
    assert [kind for kind, _ in said] == ["felt"] and not looking, "only while there is something to see"
    entry = said[0][1]
    assert entry["did"] == "pointerdown on page" and entry["on"] == "/captures"
    assert (entry["late"], entry["longest"], entry["lost"], entry["well"]) == (3, 100, 133, 1)


def test_one_scroll_is_one_entry_and_a_letter_is_none():
    said, _ = _felt("for (let i = 0; i < 20; i++) { hand('wheel'); frames(16, 40); } frames(...smooth);")
    assert [e["did"] for _, e in said] == ["scrolling"] and said[0][1]["late"] == 20
    said, looking = _felt("hand('keydown', { key: 'a' }); hand('keydown', { key: 'Shift' }); frames(200);")
    assert said == [] and not looking
