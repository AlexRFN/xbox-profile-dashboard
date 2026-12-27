"""routers/img.py _encode: a request and the warmer can encode the same thumb at the same moment."""

import threading
from io import BytesIO

import pytest
from PIL import Image

from routers.img import _encode


def _png() -> bytes:
    buf = BytesIO()
    Image.new("RGB", (640, 360), (0, 128, 255)).save(buf, format="PNG")
    return buf.getvalue()


def test_two_threads_encoding_one_thumb_use_their_own_temp_files(tmp_path, monkeypatch):
    out = tmp_path / "key.webp"
    both_writing = threading.Barrier(2, timeout=3)
    temp_files, errors = [], []
    save = Image.Image.save

    def save_together(self, fp, *args, **kwargs):
        temp_files.append(fp)
        save(self, fp, *args, **kwargs)
        both_writing.wait()

    data = _png()
    monkeypatch.setattr(Image.Image, "save", save_together)

    def run():
        try:
            _encode(data, 320, out)
        except Exception as e:
            errors.append(e)

    threads = [threading.Thread(target=run) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert errors == []
    assert len(set(temp_files)) == 2
    assert [p.name for p in tmp_path.iterdir()] == ["key.webp"]
    assert Image.open(out).size == (320, 180)


def test_no_temp_file_left_when_it_cannot_be_put_in_place(tmp_path):
    out = tmp_path / "key.webp"
    out.mkdir()  # a folder in the way: the encode works, the replace fails
    with pytest.raises(OSError):
        _encode(_png(), 320, out)
    assert [p.name for p in tmp_path.iterdir()] == ["key.webp"]
