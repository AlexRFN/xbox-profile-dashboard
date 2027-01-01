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
        Image.open(io.BytesIO(base64.b64decode(b))).getchannel("A")
        for b in re.findall(r"image/png;base64,([\w+/=]+)\)", css)
    ]
    whole = images.pop()  # the opened picture's: all four in one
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
    size, far = whole.width, whole.width - 64
    assert size == whole.height == 132 and whole.getpixel((66, 66)) == 255
    for at, image in zip(((0, 0), (far, 0), (0, far), (far, far)), images, strict=True):
        piece = whole.crop((*at, at[0] + 64, at[1] + 64)).tobytes()
        cut = image.resize((64, 64), Image.Resampling.BOX).tobytes()
        assert all(a + b == 255 for a, b in zip(piece, cut, strict=True)), "what is left where they cut"
    # The first layer is the whole picture, the other four are cut out of it together.
    assert "mask-composite: subtract, add, add, add, add;" in css


def test_the_light_at_the_edge_of_a_picture_is_an_iphones():
    # Its shape is measured on an iOS 27 icon: a line on top, two thirds of it at the bottom, none at the sides.
    css = _read("static/css/corners.css")
    rims = re.findall(r"--rim-(\w+): url\(data:image/webp;base64,([\w+/=]+)\);", css)
    assert [name for name, _ in rims] == ["s", "m", "l", "xl"]
    for name, data in rims:
        im = Image.open(io.BytesIO(base64.b64decode(data))).convert("RGBA")
        assert im.size == (130, 130), "64 px a corner: border-image cuts it there"
        line = lambda spots: max((im.getpixel(at) for at in spots), key=lambda c: c[3])  # noqa: E731, B023
        top, bottom, side = (
            line((65, d) for d in range(20)),
            line((65, 129 - d) for d in range(20)),
            line((d, 65) for d in range(20)),
        )
        assert abs(top[3] / 255 - 0.42) < 0.02 and abs(bottom[3] / 255 - 0.28) < 0.02 and side[3] == 0, name
        assert im.getpixel((65, 65))[3] == 0 and im.getpixel((0, 0))[3] == 0, "nothing in the middle or outside"
    # White laid over a black picture was a grey haze: the light only brings out what is there, and only in the picture.
    assert "mix-blend-mode: overlay;" in css and "{ isolation: isolate; }" in css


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


def test_what_grows_under_the_pointer_is_a_round_frame_and_the_cut_is_on_its_picture():
    # Cut on the frame itself, a cover had a faint square line round its corners once it had grown.
    css = (Path(__file__).resolve().parent.parent / "static/css/corners.css").read_text(encoding="utf-8")
    cut = css.split("    mask:", 1)[0].rsplit("\n:is(", 1)[1].split("{", 1)[0]
    frames = ":is(.profile-np-art, .friend-cover, .playing-game-img)"
    assert f"{frames} > img" in cut and f"{frames} {{ border-radius: var(--g2); overflow: hidden; }}" in css
