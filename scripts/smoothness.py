#!/usr/bin/env python3
"""Smoothness check: tours the whole app in a browser and fails on wasted work.

Usage (from the project folder; takes about two minutes and opens a browser window):
    python scripts/smoothness.py                 # everything
    python scripts/smoothness.py captures        # one stop: see STOPS
    python scripts/smoothness.py --cost          # and the work per frame while scrolling

It starts its own copy of the app on a spare port, without the scheduler or an Xbox key,
and on a copy of your database that is thrown away.

What fails is counted, not timed. Timings change from run to run (one fling measured
16ms and 1400ms with the same code); "357 animations still running after a fling" does
not. Late frames, 1% lows and the cost table are for reading, and never fail the check.

Exits 0 on pass, 1 on any failure.
"""

import base64
import contextlib
import json
import math
import os
import shutil
import socket
import sqlite3
import struct
import subprocess
import sys
import tempfile
import time
import urllib.request
from collections import Counter
from collections.abc import Callable, Iterator
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROBE = Path(__file__).with_name("smoothness_probe.js")
BROWSERS = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
]

# ── Limits ────────────────────────────────────────────────────────────────────
MAX_UNSEEN = 40  # animations one step may start on things out of sight
MAX_RUNNING_AFTER_FLING = 60  # animations still going as a fast scroll ends
MAX_RUNNING_AT_WALL = 100  # the profile's fling ends on the trophy wall: ~74 covers, all in sight, land once
MAX_WAITING = 12  # cards in sight still coming in just after a fast scroll stops
MAX_FAR = 60  # cards rendered more than four screens away: a list's last rows are, whatever its length
MAX_ENDLESS = 0  # endless animations in sight at rest: the page never goes idle
MAX_AT_REST = 1  # frames asked for, or layouts, in a second nobody touches the page
REST_WITHIN = 25  # seconds until such a second has to come: the background drifts on for a while

GREEN, RED, YELLOW, DIM, RESET = "\033[92m", "\033[91m", "\033[93m", "\033[2m", "\033[0m"


# ── The app ───────────────────────────────────────────────────────────────────
def serve(port: int) -> None:
    """Child process: the app, with nothing in it that calls Xbox."""
    os.environ["OPENXBL_API_KEY"] = ""
    os.chdir(ROOT)
    sys.path.insert(0, str(ROOT))
    import uvicorn

    import scheduler

    _own_database(port)

    scheduler.register_jobs = lambda: None
    # A log of its own: among the owner's visits nobody could tell which was which.
    import logging_config

    write = logging_config.log_to_file
    logging_config.log_to_file = lambda folder: write(folder / "tests")
    import main

    uvicorn.run(main.app, host="127.0.0.1", port=port, log_level="error")


def _own_database(port: int) -> None:
    """A copy that is thrown away. A test server that was left behind had the owner's open for hours."""
    from database import connection

    home = Path(tempfile.gettempdir()) / "xbox-test-db"
    for old in home.glob("*"):
        shutil.rmtree(old, ignore_errors=True)  # one still in use stays
    mine = home / str(port) / "xbox.db"
    mine.parent.mkdir(parents=True, exist_ok=True)
    source = next((p for p in (connection.DB_PATH, ROOT / "data" / "xbox.db") if p.exists()), None)
    if source:
        with contextlib.closing(sqlite3.connect(f"{source.as_uri()}?mode=ro", uri=True)) as db:
            db.execute("VACUUM INTO ?", (str(mine),))
    connection.DB_PATH = mine


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def get(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=5) as r:
        return r.read()


def wait_for(url: str, seconds: float) -> bytes:
    end = time.time() + seconds
    while True:
        try:
            return get(url)
        except OSError:
            if time.time() > end:
                raise SystemExit(f"{RED}Nothing answered at {url}{RESET} (try: smoothness.py --serve 8099)") from None
            time.sleep(0.15)


# ── The browser ───────────────────────────────────────────────────────────────
class Browser:
    """The few DevTools calls needed, over a plain socket (no extra package)."""

    def __init__(self, ws_url: str):
        host, path = ws_url.removeprefix("ws://").split("/", 1)
        name, port = host.split(":")
        self.sock = socket.create_connection((name, int(port)), timeout=60)
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall(
            f"GET /{path} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n".encode()
        )
        self.file = self.sock.makefile("rb")
        while self.file.readline().strip():
            pass
        self.n = 0
        self.events: list[dict] = []

    def _send(self, text: str) -> None:
        data = text.encode()
        size = len(data)
        head = b"\x81" + (
            bytes([0x80 | size])
            if size < 126
            else b"\xfe" + struct.pack(">H", size)
            if size < 65536
            else b"\xff" + struct.pack(">Q", size)
        )
        mask = os.urandom(4)
        pad = (mask * (size // 4 + 1))[:size]
        self.sock.sendall(
            head + mask + (int.from_bytes(data, "big") ^ int.from_bytes(pad, "big")).to_bytes(size, "big")
        )

    def _receive(self) -> dict:
        parts = []
        while True:
            a, b = self.file.read(2)
            size = b & 0x7F
            if size == 126:
                size = struct.unpack(">H", self.file.read(2))[0]
            elif size == 127:
                size = struct.unpack(">Q", self.file.read(8))[0]
            body = self.file.read(size)
            if a & 0x0F in (0, 1):
                parts.append(body)
                if a & 0x80:
                    return json.loads(b"".join(parts))

    def call(self, method: str, **params) -> dict:
        self.n += 1
        self._send(json.dumps({"id": self.n, "method": method, "params": params}))
        while True:
            m = self._receive()
            if m.get("id") == self.n:
                if "error" in m:
                    raise RuntimeError(f"{method}: {m['error'].get('message')}")
                return m["result"]
            self.events.append(m)

    def until(self, method: str) -> None:
        while not any(e.get("method") == method for e in self.events):
            self.events.append(self._receive())

    def js(self, code: str):
        r = self.call("Runtime.evaluate", expression=code, returnByValue=True, awaitPromise=True)
        if "exceptionDetails" in r:
            raise RuntimeError(r["exceptionDetails"].get("exception", {}).get("description", "script error")[:300])
        return r["result"].get("value")


def one_percent_low(frames: list[float]) -> float:
    """Frames a second over the slowest hundredth of them (at least one): what a stutter does to the average."""
    worst = sorted(frames, reverse=True)[: max(1, math.ceil(len(frames) / 100))]
    return 1000 * len(worst) / sum(worst) if worst else 0.0


class Tour:
    def __init__(self, page: Browser, base: str):
        self.page, self.base = page, base
        self.rows: list[tuple[str, dict, dict, list[str]]] = []
        self.frames: list[float] = []  # ms, of every step so far
        self.holes: list[str] = []

    # What a visitor can do
    def load(self, path: str, wait: float = 2.0) -> None:
        self.page.call("Page.navigate", url=self.base + path)
        time.sleep(wait)

    def _mouse(self, kind: str, x: float, y: float, **extra) -> None:
        self.page.call("Input.dispatchMouseEvent", type=kind, x=x, y=y, **extra)

    def click(self, selector: str, nth: int = 0) -> None:
        find = f"[...document.querySelectorAll({json.dumps(selector)})].filter((e) => e.checkVisibility() && e.offsetWidth)[{nth}]"
        spot = self.page.js(
            f"(() => {{ const e = {find}; if (!e) return null; const r = e.getBoundingClientRect();"
            "return [r.x + r.width / 2, r.y + r.height / 2]; })()"
        )
        if not spot:
            raise RuntimeError(f"nothing to click at {selector}")
        self._mouse("mouseMoved", *spot)
        time.sleep(0.1)
        self._mouse("mousePressed", *spot, button="left", buttons=1, clickCount=1)
        self._mouse("mouseReleased", *spot, button="left", clickCount=1)

    def tab(self, name: str) -> None:
        self.click(f'#xbox-nav .nav-link[href="/{name}"]')

    def key(self, key: str, code: int, ctrl: bool = False) -> None:
        for kind in ("rawKeyDown", "keyUp"):
            self.page.call(
                "Input.dispatchKeyEvent",
                type=kind,
                key=key,
                code=f"Key{key.upper()}" if len(key) == 1 else key,
                windowsVirtualKeyCode=code,
                modifiers=2 if ctrl else 0,
            )

    def leaps(self) -> None:
        """As the scroll bar is dragged: what it lands on has to be there at once."""
        for part in (0.7, 0.2, 0.9, 0.45, 0.05, 0.6):
            self.page.js(f"lenis.scrollTo(document.documentElement.scrollHeight * {part}, {{ immediate: true }}); 1")
            time.sleep(0.12)
            rest = self.page.js("__smooth.rest()")
            self.holes += [f"{hole} after a leap to {part}" for hole in rest["holes"] + rest["blank"]]

    def fling(self) -> None:
        self._mouse("mouseMoved", 640, 500)
        for _ in range(16):
            self._mouse("mouseWheel", 640, 500, deltaX=0, deltaY=600)
            time.sleep(0.04)
        self._mouse("mouseMoved", 640, 4)  # off the rows: a finished game's bar shines while hovered

    def top(self) -> None:
        self.page.js("lenis.scrollTo(0, { immediate: true }); 1")
        time.sleep(0.3)

    # One step of the tour, and what it cost
    def step(
        self,
        name: str,
        do: Callable[[], object],
        settle: float = 0.9,
        fling: bool = False,
        max_running: int = MAX_RUNNING_AFTER_FLING,
    ) -> None:
        self.page.js("__smooth.reset(); 1")
        do()
        after = self.page.js("__smooth.now()") if fling else None
        time.sleep(settle)
        waiting = 0
        if fling:
            waiting = len(self.page.js("__smooth.rest()")["blank"])
            # still gliding; what comes into view last gets the time of its entrance
            for _ in range(20):
                if self.page.js("Math.abs(lenis.velocity) < 0.5"):
                    break
                time.sleep(0.1)
            time.sleep(0.6)
        now, rest = self.page.js("__smooth.now()"), self.page.js("__smooth.rest()")
        wrong = []
        unseen = sum(now["unseen"].values())
        if unseen > MAX_UNSEEN:
            most = ", ".join(f"{k} {n}" for k, n in Counter(now["unseen"]).most_common(3))
            wrong.append(f"{unseen} animations on things out of sight (at most {MAX_UNSEEN}): {most}")
        if after and after["running"] > max_running:
            wrong.append(f"{after['running']} animations still running after the fling (at most {max_running})")
        if waiting > MAX_WAITING:
            wrong.append(f"{waiting} cards in sight still blank as the page stopped (at most {MAX_WAITING})")
        if rest["blank"]:
            wrong.append(
                f"{len(rest['blank'])} things in sight are still blank: " + ", ".join(sorted(set(rest["blank"]))[:3])
            )
        if len(rest["endless"]) > MAX_ENDLESS:
            wrong.append("never comes to rest: " + ", ".join(sorted(set(rest["endless"]))))
        if holes := rest["holes"] + self.holes:
            wrong.append(f"{len(holes)} places in sight are empty: {', '.join(holes[:4])}")
        self.holes = []
        if rest["far"] > MAX_FAR:
            wrong.append(f"{rest['far']} cards rendered far out of sight (at most {MAX_FAR})")
        now["unseen"] = unseen
        self.rows.append((name, now, rest, wrong))
        self.frames += now["frames"]
        mark = f"{RED}FAIL{RESET}" if wrong else f"{GREEN}ok{RESET}  "
        print(
            f"{mark} {name:<34}{now['started']:>9}{unseen:>9}{rest['glass']:>7}{rest['elements']:>10}"
            f"{DIM}{now['late']:>7}{now['longest']:>6} ms{one_percent_low(now['frames']):>8.0f}{RESET}",
            flush=True,
        )
        for w in wrong:
            print(f"     {RED}{w}{RESET}")

    def faults(self) -> list[str]:
        f = self.page.js("__smooth.faults()")
        out = [f"script error: {e}" for e in dict.fromkeys(f["errors"])]
        return out + [f"{k} is invisible but takes clicks ({n} looks in a row)" for k, n in f["covers"].items()]


# ── The stops ─────────────────────────────────────────────────────────────────
def stop_profile(t: Tour) -> None:
    t.step("profile: scroll", t.fling, fling=True, max_running=MAX_RUNNING_AT_WALL)
    t.step("Ctrl+K: open", lambda: t.key("k", 75, ctrl=True))
    t.step("Ctrl+K: close", lambda: t.key("Escape", 27))


def stop_library(t: Tour) -> None:
    t.step("library: open", lambda: t.tab("library"), 1.6)
    t.step("library table: fast scroll", t.fling, fling=True)
    t.step("library table: leaps", t.leaps)
    t.top()
    t.step("library: filter menu", lambda: t.click(".fchip"))
    t.key("Escape", 27)
    t.step("library: grid view", lambda: t.click("#view-toggle .view-btn", 1), 1.4)
    t.step("library grid: fast scroll", t.fling, fling=True)
    t.top()
    t.step("game page: open", lambda: t.click(".lib-grid-card", 1), 1.7)
    t.step("game page: fast scroll", t.fling, fling=True)
    t._mouse("mouseMoved", 640, 4)  # off the rows: a hovered one shines on purpose
    t.step("back to the library", lambda: t.page.js("history.back(); 1"), 1.6)


def stop_achievements(t: Tour) -> None:
    t.step("achievements: open", lambda: t.tab("achievements"), 1.6)
    t.step("achievements: fast scroll", t.fling, fling=True)


def stop_timeline(t: Tour) -> None:
    t.step("timeline: open", lambda: t.tab("timeline"), 1.6)
    t.step("timeline: fast scroll", t.fling, fling=True)
    t.step("timeline: leaps", t.leaps)


def stop_captures(t: Tour) -> None:
    t.step("captures: open", lambda: t.tab("captures"), 1.6)
    t.step("captures: fast scroll", t.fling, fling=True)
    t.step("captures: leaps", t.leaps)
    t.top()
    t.step("viewer: open", lambda: t.click(".capture-card", 1), 1.0)
    t.step("viewer: next", lambda: t.key("ArrowRight", 39))
    t.step("viewer: close", lambda: t.key("Escape", 27))
    t.step("captures: by game", lambda: t.click(".view-toggle-captures .view-btn", 1), 1.4)
    t.step("by game: fast scroll", t.fling, fling=True)
    # The game with the most captures: whatever goes wrong with many cards does here.
    big = t.page.js(
        "(() => { const b = [...document.querySelectorAll('.captures-show-all')].sort((a, b) => b.dataset.total - a.dataset.total)[0];"
        "if (!b) return null; b.id = 'biggest'; Sight.show(b); lenis.scrollTo(scrollY + b.getBoundingClientRect().top - 420, { immediate: true });"
        "return b.dataset.total; })()"
    )
    if big:
        time.sleep(0.7)
        t.step(f"show all {big}", lambda: t.click("#biggest"), 4.5)  # the far ones are put away one by one
        t.step("select mode: on", lambda: t.page.js("toggleSelectMode(); 1"))
        t.step("select all", lambda: t.page.js("selectAllCaptures(); 1"))
        t.step("select none", lambda: t.page.js("clearCaptureSelection(); 1"))
        t.step("select mode: off", lambda: t.page.js("toggleSelectMode(); 1"))
        t.step(f"through all {big}: fast scroll", t.fling, fling=True)


def stop_friends(t: Tour) -> None:
    t.step("friends: open", lambda: t.tab("friends"), 1.6)
    t.step("friends: scroll", t.fling, fling=True)


STOPS = {
    "profile": stop_profile,
    "library": stop_library,
    "achievements": stop_achievements,
    "timeline": stop_timeline,
    "captures": stop_captures,
    "friends": stop_friends,
}


# ── Sharpness at any window size ──────────────────────────────────────────────
CANVAS = """new Promise(r => {
    const c = document.getElementById('aurora-canvas');
    if (!document.documentElement.classList.contains('glass-refract')) return r(null);
    const o = new ResizeObserver(e => {
        o.disconnect();
        const s = e[0].devicePixelContentBoxSize[0];
        r([c.width, c.height, s.inlineSize, s.blockSize]);
    });
    o.observe(c, { box: 'device-pixel-content-box' });
})"""


def resized(b: Browser) -> Iterator[None]:
    """Eight window sizes, a pixel apart; then the one it had."""
    window = b.call("Browser.getWindowForTarget")
    bounds = {k: window["bounds"][k] for k in ("width", "height")}
    try:
        for step in range(1, 9):
            size = {"width": bounds["width"] - step, "height": bounds["height"] - step}
            b.call("Browser.setWindowBounds", windowId=window["windowId"], bounds=size)
            time.sleep(0.45)
            yield
    finally:
        b.call("Browser.setWindowBounds", windowId=window["windowId"], bounds=bounds)


def window_sizes(t: Tour) -> list[str]:
    """The glass canvas has exactly the pixels it covers, whatever the window's size.

    A pixel too many and the browser squeezes the picture to fit: every hairline goes soft.
    That hit one window size in five, and for a day not the one this check happened to use.
    """
    b = t.page
    t.load("/friends", 2.0)
    wrong = []
    for _ in resized(b):
        got = b.js(CANVAS)
        if got is None:
            break  # no WebGPU here: nothing to compare
        if got[:2] != got[2:]:
            wrong.append(f"{got[0]}x{got[1]} drawn for {got[2]}x{got[3]} on screen")
    return [f"glass is stretched at {len(wrong)} of 8 window sizes ({wrong[0]})"] if wrong else []


# ── A page nobody touches ─────────────────────────────────────────────────────
def work_at_rest(b: Browser, hold: bool) -> str:
    """What the page does in seconds without input, once it had time to settle; "" = nothing.

    `hold` stops the background's drift, which otherwise goes on for some ten seconds by design.
    """

    def layouts() -> int:
        return next(m["value"] for m in b.call("Performance.getMetrics")["metrics"] if m["name"] == "LayoutCount")

    end = time.time() + REST_WITHIN
    while True:
        if hold:
            b.js("window.holdAurora && holdAurora(true); 1")  # every time: the warm-up lets go of it as it ends
        before = layouts()
        second = b.js("__smooth.second()")
        laid_out, asked = layouts() - before, sum(second["asked"].values())
        if second["drawn"] and max(laid_out, asked) <= MAX_AT_REST:
            return ""
        if time.time() > end:
            if not second["drawn"]:
                return "the window draws no frames, so this can't be checked (is it minimised?)"
            who = max(second["asked"], key=second["asked"].get, default="nobody, so the stylesheet or an observer")
            return f"{asked:.0f} frames asked for and {laid_out:.0f} layouts a second, most by {who}"


def comes_to_rest(t: Tour, stops: list[str]) -> list[str]:
    """A page nobody touches does nothing at all.

    The topbar's glass once built itself again in every frame for as long as the app was open. No
    animation ran, so nothing here saw it, and only some window sizes had it: hence the eight.
    """
    b = t.page
    b.call("Performance.enable")
    t._mouse("mouseMoved", 640, 4)
    wrong = []
    for i, name in enumerate(stops):
        t.load("/" + ("" if name == "profile" else name), 1.5)
        # The first page also has to let the background drift out by itself.
        if work := work_at_rest(b, hold=i > 0):
            wrong.append(f"{name} never comes to rest: {work}")
    if wrong:
        return wrong  # the sizes would only say the same again, slowly
    for step, _ in enumerate(resized(b), 1):
        if work := work_at_rest(b, hold=True):
            return [f"{stops[-1]} never comes to rest in a window {step} px smaller: {work}"]
    return []


# ── Work per frame while scrolling ────────────────────────────────────────────
def frame_cost(t: Tour, page_name: str) -> str:
    """Work per frame of the page and the compositor, on this computer.

    The graphics chip is left out on purpose: its thread also waits, for the chip and for
    the screen, and that reads as work. Friends scrolls without a late frame at "98%".
    """
    b = t.page
    t.load("/" + ("" if page_name == "profile" else page_name), 2.6)
    b.events.clear()
    b.call(
        "Tracing.start",
        traceConfig={"includedCategories": ["toplevel", "blink.user_timing"], "traceBufferSizeInKb": 200000},
        transferMode="ReportEvents",
    )
    b.js("performance.mark('smooth-a'); 1")
    t._mouse("mouseMoved", 640, 500)
    for i in range(40):
        t._mouse("mouseWheel", 640, 500, deltaX=0, deltaY=120 if i < 30 else -160)
        time.sleep(0.03)
    b.js("performance.mark('smooth-b'); 1")
    now = b.js("__smooth.now()")
    b.call("Tracing.end")
    b.until("Tracing.tracingComplete")
    ev = [e for m in b.events if m.get("method") == "Tracing.dataCollected" for e in m["params"]["value"]]
    names = {(e["pid"], e["tid"]): e["args"]["name"] for e in ev if e.get("name") == "thread_name"}
    mark = {e["name"]: e for e in ev if str(e.get("name", "")).startswith("smooth-")}
    a, z = mark["smooth-a"], mark["smooth-b"]
    count = (z["ts"] - a["ts"]) / 1e6 * 60
    busy: Counter = Counter()
    for e in ev:
        if e.get("ph") == "X" and a["ts"] <= e["ts"] < z["ts"] and str(e.get("name")).endswith("::RunTask"):
            thread = names.get((e["pid"], e["tid"]), "")
            if thread == "CrRendererMain" and e["pid"] != a["pid"]:
                continue
            busy[thread] += e.get("dur", 0) / 1000
    page, compositor = (busy[k] / count for k in ("CrRendererMain", "VizCompositorThread"))
    return f"{page_name:<16}{page:>8.1f} ms{compositor:>9.1f} ms{DIM}{now['late']:>8}{one_percent_low(now['frames']):>8.0f}{RESET}"


def main() -> int:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    unknown = [a for a in args if a not in STOPS]
    if unknown:
        raise SystemExit(f"Unknown stop {unknown[0]!r}. Choose from: {', '.join(STOPS)}")
    browser = next((p for p in BROWSERS if Path(p).exists()), None)
    if not browser:
        raise SystemExit("No Chrome or Edge found.")
    stops = args or list(STOPS)
    port, debug = free_port(), free_port()
    base = f"http://127.0.0.1:{port}"
    # A profile of its own, kept so that repeat runs start with the same warm caches.
    profile = Path(os.environ.get("LOCALAPPDATA", Path.home() / ".cache")) / "xbox-dashboard" / "smoothness-browser"
    started = time.time()
    server = subprocess.Popen(
        [sys.executable, __file__, "--serve", str(port)], cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    )
    window = None
    try:
        wait_for(base + "/library", 40)
        window = subprocess.Popen(
            [
                browser,
                f"--user-data-dir={profile}",
                f"--remote-debugging-port={debug}",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-extensions",
                "--window-position=0,0",
                "--window-size=1536,960",
                # Keep drawing at full speed when another window covers this one.
                "--disable-features=CalculateNativeWinOcclusion",
                "--disable-backgrounding-occluded-windows",
                "--disable-renderer-backgrounding",
                "about:blank",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        tabs = json.loads(wait_for(f"http://127.0.0.1:{debug}/json", 20))
        page = Browser(next(t["webSocketDebuggerUrl"] for t in tabs if t["type"] == "page"))
        page.call("Page.enable")
        page.call("Page.addScriptToEvaluateOnNewDocument", source=PROBE.read_text(encoding="utf-8"))
        tour = Tour(page, base)
        tour.load("/", 1.5)
        page.js("localStorage.clear(); 1")
        tour.load("/", 5.5)  # entrance and rehearsals done

        print(f"{DIM}     {'':<34}animations   unseen  glass  elements   late  longest  1% low{RESET}")
        faults = []
        for name in stops:
            try:
                STOPS[name](tour)
            except RuntimeError as e:
                faults.append(f"{name}: {e}")
        faults += tour.faults()
        faults += window_sizes(tour)
        faults += comes_to_rest(tour, stops)
        for f in faults:
            print(f"{RED}FAIL{RESET} {f}")
        if tour.frames:
            average = 1000 * len(tour.frames) / sum(tour.frames)
            print(
                f"{DIM}Frames a second over all steps: {average:.0f} on average,"
                f" 1% low {one_percent_low(tour.frames):.0f} ({len(tour.frames)} frames){RESET}"
            )

        if "--cost" in sys.argv:
            print(f"\n{DIM}Work per frame while scrolling, of the 16.7 ms there are (this computer, for reading)")
            print(f"{'':<16}{'page':>11}{'compositor':>12}{'late':>8}{'1% low':>8}{RESET}")
            for name in stops:
                print(frame_cost(tour, name), flush=True)
        page.call("Browser.close")
        window = None
    finally:
        if window:
            window.terminate()
        server.terminate()
    failed = sum(bool(r[3]) for r in tour.rows) + len(faults)
    print(
        f"\n{f'{RED}{failed} problems' if failed else f'{GREEN}No wasted work'}{RESET}"
        f" in {len(tour.rows)} steps, {time.time() - started:.0f} s"
    )
    return 1 if failed else 0


if __name__ == "__main__":
    if "--serve" in sys.argv:
        serve(int(sys.argv[-1]))
    else:
        if os.name == "nt":
            os.system("")  # colours in the Windows console
        sys.exit(main())
