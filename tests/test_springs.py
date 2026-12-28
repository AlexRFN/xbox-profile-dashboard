"""What springs, springs alike: one place for each kind of movement, and none beyond Apple's advice."""

import math
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent


def _read(path: str) -> str:
    return (ROOT / path).read_text(encoding="utf-8").replace("\r\n", "\n")


def test_a_game_and_a_capture_open_on_the_same_springs():
    for way in ("OPEN", "CLOSE"):
        dive, zoom = (re.findall(rf"const {way} = (.*?);", _read(f"static/js/src/{f}.js"))[0] for f in ("dive", "zoom"))
        assert dive == zoom, way


def test_nothing_bounces_more_than_apple_advises():
    # "Be cautious about using values higher than around 0.4" (WWDC23, Animate with springs): damping below 0.6.
    for f in sorted((ROOT / "static/js/src").glob("*.js")):
        src = f.read_text(encoding="utf-8")
        found = re.findall(r"\b(?:z|relZ|pressZ|Z)(?: = |: )(0\.\d+)", src) + re.findall(
            r"spring\([\d.]+, (0\.\d+)\)", src
        )
        assert all(float(z) >= 0.6 for z in found), (f.name, found)


@pytest.mark.parametrize(
    ("name", "damping", "turns"), [("--ease-spring", 0.65, 8.6), ("--ease-spring-soft", 0.75, 9.4)]
)
def test_the_stylesheets_springs_are_springs(name, damping, turns):
    points = re.findall(rf"{name}: linear\((.*?)\);", _read("static/css/tokens.css"))[0]
    seen = [float(p) for p in points.split(",")]
    way = math.sqrt(1 - damping**2)
    for i, p in enumerate(seen[:-1]):
        t = turns * i / (len(seen) - 1)
        assert p == pytest.approx(
            1 - math.exp(-damping * t) * (math.cos(way * t) + damping / way * math.sin(way * t)), abs=1e-4
        )
    assert seen[-1] == 1 and abs(seen[-2] - 1) < 0.01, "it has come to rest when it ends"
