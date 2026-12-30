"""The engine of everything that springs (static/js/src/motion.js), run in Node; and that nothing has one of its own."""

import json
import re
import shutil
import subprocess
from itertools import pairwise
from pathlib import Path

import pytest

import helpers

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "static/js/src"


def _read(path: str) -> str:
    return (ROOT / path).read_text(encoding="utf-8").replace("\r\n", "\n")


def _run(code: str):
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    page = "globalThis.window = globalThis; const say = (x) => console.log(JSON.stringify(x));\n"
    out = subprocess.run(
        [node, "-"],
        input=page + _read("static/js/src/motion.js") + code,
        capture_output=True,
        encoding="utf-8",
        check=True,
        timeout=20,
    )
    return json.loads(out.stdout)


def test_it_is_the_spring_itself():
    """Against the slow way, in steps of a hundredth of a millisecond."""
    off = _run("""
        let worst = 0;
        for (const p of [Motion.RISE, Motion.OPEN.size, Motion.spring(0.2, 0.1), Motion.stiff(420, 1)]) for (const v0 of [0, 9, -30]) {
            let x = 0.3, v = v0; const h = 1e-5;
            for (let i = 1; i <= 60000; i++) {
                v += (p.w * p.w * (1 - x) - 2 * p.z * p.w * v) * h; x += v * h;
                if (i % 5000) continue;
                const [a, b] = Motion.at(0.3, v0, 1, p, i * h);
                worst = Math.max(worst, Math.abs(a - x), Math.abs(b - v) / 30);
            }
        }
        say(worst);
    """)
    assert off < 0.002


def test_a_slow_screen_and_a_fast_one_see_the_same_motion():
    ends = _run("""
        say([1, 6, 20, 48].map((n) => { const s = { x: 0, v: 4 }; for (let i = 0; i < n; i++) Motion.step(s, 'x', 'v', 1, Motion.RISE, 0.2 / n); return [s.x, s.v]; }));
    """)
    for x, v in ends[1:]:
        assert (x, v) == pytest.approx(tuple(ends[0]), abs=1e-9)


def test_turned_round_it_goes_on_from_where_it_is_and_as_fast():
    at, start, late, held = _run("""
        const el = { animate: (frames, o) => ({ frames, o, currentTime: 0 }) };
        const up = Motion.play(el, Motion.curve(0, 0, 1, Motion.RISE), (x) => ({ x }), { delay: 40, fill: 'both' });
        up.anim.currentTime = 20; const waits = Motion.now(up);
        up.anim.currentTime = 40 + 87.3; const at = Motion.now(up);
        const down = Motion.curve(...at, 0, Motion.RISE);
        up.anim.currentTime = 5000;
        say([[at, Motion.at(0, 0, 1, Motion.RISE, 0.0873)], [down.xs[0], down.xs[1] > down.xs[0]], Motion.now(up), waits]);
    """)
    assert at[0] == at[1] and at[0][1] > 5, "not of the nearest keyframe: of this very moment"
    assert start == [at[0][0], True], "it still goes on a little before it turns"
    assert late == [1, 0] and held == [0, 0]


def test_a_motion_ends_when_nobody_sees_it_any_more():
    for near, longest in ((0.01, 27), (0.3, 16)):
        xs, left = _run(f"""
            const c = Motion.curve(0, 0, 1, Motion.RISE, {near});
            let left = 0; for (let t = c.ms / 1000; t < 2; t += 0.004) left = Math.max(left, Math.abs(Motion.at(0, 0, 1, Motion.RISE, t)[0] - 1));
            say([c.xs, left]);
        """)
        assert xs[-1] == 1 and len(xs) <= longest and left <= near


def test_a_late_frame_is_not_made_up_for_in_one_leap():
    even, late, plain, slow = _run("""
        const go = (gaps, even) => { const s = { beat: 1 / 60 }; let t = 1000; return gaps.map((g) => +(Motion.beat(s, t += g, even) * 1000).toFixed(2)); };
        say([go([16, 16, 16], true), go([16, 16, 50, 16], true), go([16, 16, 50, 400], false), go(Array(40).fill(40), true).at(-1)]);
    """)
    assert max(even) < 17 and late[2] < 25 and plain[2:] == [50, 50]
    assert slow == pytest.approx(40, abs=0.1), "slow all the time, it gets all of its time"


def test_one_clock_for_all_that_is_moved_by_script():
    seen, busy, woken = _run("""
        let woken = 0; const seen = []; console.error = () => {};
        window.wakeFrames = () => woken++;
        let c;
        Motion.frame((t) => { seen.push(['a', t]); Motion.unframe(c); Motion.frame((t) => seen.push(['next', t])); });
        Motion.frame(() => { throw new Error('one of them fails'); });
        c = Motion.frame(() => seen.push(['called off']));
        Motion.frame((t) => seen.push(['b', t]));
        Motion.tick(16); const busy = [Motion.busy()];
        Motion.tick(32); busy.push(Motion.busy());
        say([seen, busy, woken]);
    """)
    assert seen == [["a", 16], ["b", 16], ["next", 32]], "each sees the same moment, once a frame"
    assert busy == [True, False] and woken == 5, "and the page's loop is awake for as long as there is something"
    # After the scroll, before the glass is drawn: in frames of their own the glass came a frame late.
    loop = _read("templates/_shell_main_close.html").split("function tick(t) {", 1)[1]
    assert (
        loop.index("lenis.raf(t)")
        < loop.index("movers.forEach")
        < loop.index("window.Motion.tick(t)")
        < loop.index("window.__glassFrame(t)")
    )
    assert "window.Motion.busy()) return;" in loop


def test_nothing_has_a_spring_of_its_own():
    """Ten files did, in steps of 2, 4 and 8 ms."""
    assert helpers._JS_SRC_FILES.index("js/src/motion.js") < helpers._JS_SRC_FILES.index("js/src/hover.js")
    for f in sorted(SRC.glob("*.js")):
        if f.name == "motion.js":
            continue
        src = re.sub(r"//.*", "", f.read_text(encoding="utf-8"))
        assert not re.search(r"Math\.sqrt\(1 - \w+ \* \w+\)|2 \* Math\.sqrt\(k|2 \* Math\.PI / (time|response)", src), (
            f.name
        )
        assert not re.search(r"v\w*(\[\w+\])? \+= \([^;]*\* \(to - ", src), f.name
        assert "requestAnimationFrame(tick" not in src, f"{f.name}: a clock of its own"
        # What is worked out once a frame is in the page's loop as well. (frame.js measures the frames themselves.)
        own = re.findall(r"if \(!\w+(?:\.\w+)*\)[^;]*= requestAnimationFrame", src)
        assert not own or f.name == "frame.js", (f.name, own)


def test_words_come_into_focus_and_never_snap():
    """How much is seen of them and how sharp they are is one thing, to the very end; three modules had each a cut-off."""
    looks = _run("say(Array.from({ length: 101 }, (_, i) => Object.values(Motion.sharp(i / 100))));")
    blurs = [0 if f == "none" else float(f[5:-3]) for _, f in looks]
    assert blurs[0] == 8 and blurs[-1] == 0 and max(a - b for a, b in pairwise(blurs)) <= 0.17
    assert [float(o) for o, _ in looks] == [round(i / 100, 3) for i in range(101)]
    for name in ("pour", "materialize", "lift"):
        src = _read(f"static/js/src/{name}.js")
        assert "Motion.sharp(" in src and "blur(${" not in src, name
    for name in ("morph", "cmd-palette", "timeline"):
        assert "Motion.focus(" in _read(f"static/js/src/{name}.js"), name


def test_what_turns_back_into_focus_goes_on_from_there():
    got = _run("""
    let t = 0; const el = { animate: (f, o) => ({ f, o, currentTime: 0, cancel() { this.oncancel?.(); } }) };
    const a = Motion.focus(el, true), at = (x) => a.f[x].opacity; a.currentTime = 100;
    const half = +a.f[6].opacity, b = Motion.focus(el, false); b.currentTime = 400; b.cancel();
    const c = Motion.focus(el, true); say([half, +b.f[0].opacity, +b.f[1].opacity, +b.f.at(-1).opacity, +c.f[0].opacity, c.f.at(-1).filter]);""")
    assert abs(got[0] - got[1]) < 0.01 and abs(got[2] - got[1]) < 0.12, "no jump"
    assert got[3:] == [0, 0, "none"], "and once it is over it begins anew"


def test_there_are_two_curves_beside_the_springs():
    """One for what fades, itself a spring that never goes past, and one for colours. There were eleven."""
    assert _run("say(Motion.OUT);") in _read("static/css/tokens.css")
    endless = "waiting.css"  # the light that sweeps through what waits: it goes round, it arrives nowhere
    for f in helpers._CSS_FILES:
        css = re.sub(r"/\*.*?\*/", "", _read(f"static/{f}"), flags=re.S)
        if "vendor" in f or f.endswith(endless):
            continue
        # But a row that leaves at the top of the window: it starts gently (tests/test_rows.py).
        css = re.sub(r"(:not\(\.animate-in\) \{\s*transition-timing-function:)[^;]*", r"\1", css)
        found = re.findall(r"cubic-bezier\([^)]*\)", css)
        assert len(found) == (1 if f.endswith("tokens.css") else 0), (f, found)
        for value in re.findall(r"(?:transition|animation)[a-z-]*:([^;}]*)", css):
            assert not re.search(r"(?<![-\w])ease(-in|-out|-in-out)?(?![-\w])", value), (f, value)
    for f in sorted(SRC.glob("*.js")):
        assert not re.search(r"cubic-bezier|easing: '(ease|linear)", f.read_text(encoding="utf-8")), f.name


@pytest.mark.parametrize(
    ("name", "damping", "turns", "points"),
    [("--ease-spring", 0.65, 7, 41), ("--ease-spring-soft", 0.75, 7.6, 41), ("--ease-out", 1, 7.6, 33)],
)
def test_the_stylesheets_curves_are_the_engines(name, damping, turns, points):
    has = re.findall(rf"{name}: (linear\(.*?\));", _read("static/css/tokens.css"))
    assert has == [_run(f"say(Motion.ease({damping}, {turns}, {points}));")]
    seen = [float(p) for p in has[0][7:-1].split(",")]
    assert abs(seen[-2] - 1) < 0.01, "it has come to rest when it ends"
    assert damping < 1 or max(seen) <= 1, "what fades never goes past"


def test_nothing_comes_in_with_a_jump():
    """Headers were 43% of the way in after one frame, and fades 26 to 36%: the curves started at full speed."""
    ms = {k: float(v) for k, v in re.findall(r"(--dur-[a-z-]+): (\d+)ms", _read("static/css/tokens.css"))}
    css = re.sub(r"/\*.*?\*/", "", _read("static/css/animations.css"), flags=re.S)
    curves = {
        k: [float(p) for p in v.split(",")]
        for k, v in re.findall(r"(--ease-[a-z-]+): linear\((.*?)\);", _read("static/css/tokens.css"))
    }
    comes = re.findall(r"(opacity|transform|clip-path) var\((--dur-[a-z-]+)\) var\((--ease-[a-z-]+)\)", css)
    assert len(comes) == 12
    for prop, dur, ease in comes:
        pts = curves[ease]
        at = 1000 / 60 / ms[dur] * (len(pts) - 1)
        first = pts[int(at)] + (pts[int(at) + 1] - pts[int(at)]) * (at % 1)
        assert first < 0.08, (prop, dur, ease, first)
