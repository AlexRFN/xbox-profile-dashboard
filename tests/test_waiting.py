"""One look for waiting: a light through the glass (static/js/src/waiting.js, static/css/waiting.css)."""

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent


def _read(path: str) -> str:
    return (ROOT / path).read_text(encoding="utf-8").replace("\r\n", "\n")


PAGE = """
let clock = 0, timers = [], ids = 0;
globalThis.setTimeout = (f, ms, ...a) => { timers.push([++ids, clock + ms, () => f(...a)]); return ids; };
globalThis.clearTimeout = (id) => { timers = timers.filter((t) => t[0] !== id); };
const pass = (ms) => { clock += ms; const due = timers.filter((t) => t[1] <= clock); timers = timers.filter((t) => t[1] > clock); due.forEach((t) => t[2]()); };
const heard = {}, cls = new Set(), main = { busy: null, setAttribute(k, v) { this.busy = v; }, removeAttribute() { this.busy = null; } };
const bar = { classList: { toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)) } };
globalThis.document = { addEventListener: (t, f) => { heard[t] = f; }, querySelector: () => bar, getElementById: () => main };
// What asks, and the end of its request, whatever that is (loadend).
const ask = (name = 'nav-link') => { const xhr = { addEventListener(t, f) { this.end = f; } }; heard['htmx:beforeSend']({ detail: { xhr, elt: { classList: { contains: (c) => c === name } } } }); return xhr; };
const lit = () => cls.has('is-waiting') && main.busy === 'true';
"""


def _run(code: str):
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    page = f"{PAGE}{_read('static/js/src/waiting.js')}\n{code}"
    out = subprocess.run([node, "-"], input=page, capture_output=True, encoding="utf-8", check=True, timeout=20)
    return json.loads(out.stdout)


def test_only_what_takes_longer_than_a_moment_shows():
    quick, soon, slow, after, busy = _run("""
        const a = ask(); pass(200); a.end(); pass(500); const quick = lit();
        const b = ask(); pass(290); const soon = lit(); pass(20); const slow = lit(); b.end();
        console.log(JSON.stringify([quick, soon, slow, lit(), main.busy]));
    """)
    assert (quick, soon, slow, after, busy) == (False, False, True, False, None)


def test_it_shines_until_the_last_answer_is_there():
    # A new filter cancels the one before: that one ends first.
    assert _run("""
        const a = ask(); pass(400); const b = ask(); a.end(); const still = lit(); b.end();
        const c = ask(); pass(100); c.end(); pass(1000);
        console.log(JSON.stringify([still, lit(), timers.length]));
    """) == [True, False, 0]


def test_a_list_that_goes_on_by_itself_is_not_waiting():
    assert _run("ask('inf-sentinel'); pass(2000); console.log(JSON.stringify([lit(), timers.length]));") == [False, 0]


def test_there_is_one_look():
    # Two spinners, a green shimmer and a sheen, and for a slow page nothing at all.
    css = "".join(_read(f"static/css/{f.name}") for f in (ROOT / "static/css").glob("*.css") if f.name != "bundle.css")
    assert (
        not re.search(r"@keyframes (?:spin|lb-spin|skeleton-pulse|bm-sheen)\b", css) and "lightbox-spinner" not in css
    )
    assert css.count("@keyframes sweep ") == 1
    for f in ("templates/_shell_nav_open.html", "templates/captures_overlay.html"):
        assert '<div class="sweep" aria-hidden="true"></div>' in _read(f)
    assert "sheen.className = 'sweep';" in _read("static/js/src/morph.js")
    assert "name: 'light'" in _read("static/js/src/rehearse.js"), "its first time held the picture for 128ms"
