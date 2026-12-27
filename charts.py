"""Geometry for the charts the server draws (templates/_profile_charts.html). Pure functions."""

from collections.abc import Sequence
from itertools import pairwise


def nice_scale(top: float, steps: int = 3) -> list[int]:
    """Round tick values from 0 to at least `top`: 7030 -> [0, 2500, 5000, 7500]."""
    if top <= 0:
        return [0, 1]
    rough = top / steps
    power = 1
    while power * 10 <= rough:
        power *= 10
    step = next(m * power for m in (1, 2, 2.5, 5, 10) if m * power >= rough and m * power == int(m * power))
    count = -(-top // step)
    return [int(step * i) for i in range(int(count) + 1)]


def smooth_line(values: Sequence[float], top: float, width: float = 1000, height: float = 100) -> str:
    """An SVG path through `values`, curved but never above or below the points it joins
    (monotone cubic): a plain spline dips under zero beside a steep month."""
    n = len(values)
    if n < 2:
        return ""
    gap = width / (n - 1)
    ys = [height - v / top * height for v in values]
    slopes = [(ys[i + 1] - ys[i]) / gap for i in range(n - 1)]
    tangents = [slopes[0]]
    for a, b in pairwise(slopes):
        tangents.append(0 if a * b <= 0 else 2 * a * b / (a + b))
    tangents.append(slopes[-1])
    path = f"M0,{ys[0]:.2f}"
    for i in range(n - 1):
        x, third = i * gap, gap / 3
        path += (
            f"C{x + third:.2f},{ys[i] + third * tangents[i]:.2f}"
            f" {x + gap - third:.2f},{ys[i + 1] - third * tangents[i + 1]:.2f} {x + gap:.2f},{ys[i + 1]:.2f}"
        )
    return path
