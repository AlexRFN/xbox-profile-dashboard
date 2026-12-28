"""One corner everywhere: pictures get the curve the glass has (static/css/corners.css)."""

import base64
import io
import re
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent


def _read(path: str) -> str:
    return (ROOT / path).read_text(encoding="utf-8")


def test_pictures_have_the_corner_of_the_glass():
    core, css = _read("static/js/glass-core.js"), _read("static/css/corners.css")
    reach, n = (
        re.findall(name + r":\s*\{ type: 'float', value: ([\d.]+)", core)[0] for name in ("CORNER_REACH", "CORNER_N")
    )
    assert f"var(--g2) * {reach}" in css
    images = [
        Image.open(io.BytesIO(base64.b64decode(b))).getchannel("A") for b in re.findall(r"base64,([\w+/=]+)\)", css)
    ]
    assert len(images) == 4
    w = images[0].width
    for right, bottom, image in zip((0, 1, 0, 1), (0, 0, 1, 1), images, strict=True):
        cut = image.tobytes()
        for y in range(w):
            for x in range(w):
                p, q = (w - x - 0.5) / w, (w - y - 0.5) / w  # the pixel's middle, from the curve's centre
                out = (p ** float(n) + q ** float(n)) ** (1 / float(n)) - 1
                if abs(out) * w > 1.5:  # clear of the edge: all or nothing
                    assert cut[(w - 1 - y if bottom else y) * w + (w - 1 - x if right else x)] == (
                        255 if out > 0 else 0
                    )
        assert len(set(cut)) > 30, "smooth: many shades along the edge"
    # The first layer is the whole picture, the other four are cut out of it together.
    assert "mask-composite: subtract, add, add, add, add;" in css


def test_nothing_shows_between_a_picture_and_its_edge():
    # A clear border let the card's dark fill through: a black line round every capture.
    css = _read("static/css/captures.css").replace("\r\n", "\n")
    card = re.findall(r"\n\.capture-card \{(.*?)\n\}", css, re.S)[0]
    assert "border:" not in card and "background" not in card
    # The ring of select mode starts under the picture and ends outside it, where it can be seen.
    assert css.count("outline-offset: -1px;") == css.count("outline: 2.5px solid") == 2


def test_the_corner_pieces_are_whole_pixels_of_the_screen():
    # Chrome rounds their places and sizes one by one. 32.4px wide on a cover of 221.7px, the right
    # and bottom ones ended a pixel early, and a strip of the picture stood beside the curve.
    css, head = _read("static/css/corners.css"), _read("templates/_shell_head.html")
    assert "--g2-edge: round(nearest, var(--g2) * 1.296, var(--px, 1px));" in css
    assert "--g2-size: var(--g2-edge) var(--g2-edge);" in css
    assert "setProperty('--px',1/(devicePixelRatio||1)+'px')" in head, "before the first paint"
    assert "addEventListener('resize',px)" in head, "a page zoom changes it"
