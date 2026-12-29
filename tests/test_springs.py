"""What springs, springs alike: one place for each kind of movement, and none beyond Apple's advice."""

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def _read(path: str) -> str:
    return (ROOT / path).read_text(encoding="utf-8").replace("\r\n", "\n")


def test_a_game_and_a_capture_open_on_the_same_calm_springs():
    # As wide as the window, on 0.38 s and a bounce of 0.26 every late frame was a leap. Apple's own is 0.5 and 0.175.
    engine = _read("static/js/src/motion.js")
    for name in ("dive.js", "zoom.js"):
        assert "(s.up ? Motion.OPEN : Motion.CLOSE)[name]" in _read(f"static/js/src/{name}"), name
    for way in ("OPEN", "CLOSE"):
        found = re.findall(r"spring\(([\d.]+), ([\d.]+)\)", re.findall(rf"const {way} = (.*?);", engine)[0])
        assert len(found) == 3
        for time, bounce in found:
            assert 0.4 <= float(time) <= 0.55 and 0.25 <= float(bounce) <= 0.35, way


def test_nothing_bounces_more_than_apple_advises():
    # "Be cautious about using values higher than around 0.4" (WWDC23, Animate with springs): damping below 0.6.
    seen = 0
    for f in sorted((ROOT / "static/js/src").glob("*.js")):
        src = f.read_text(encoding="utf-8")
        damping = re.findall(r"\bz: (0\.\d+)", src) + re.findall(r"stiff\([\d.]+, ([\d.]+)\)", src)
        bounce = re.findall(r"spring\([\d.]+, (0\.\d+)\)", src)
        assert all(float(z) >= 0.6 for z in damping) and all(float(b) <= 0.4 for b in bounce), f.name
        seen += len(damping) + len(bounce)
    assert seen > 30
