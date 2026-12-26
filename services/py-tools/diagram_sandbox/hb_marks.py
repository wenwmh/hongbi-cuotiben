"""Geometric annotation marks (right angle, angle arc, ticks, parallel arrows) for hb_draw."""

from __future__ import annotations

import math
from typing import Callable

from diagram_sandbox.hb_geom import fmt_num as _fmt, safe_color as _safe_color

Point2D = tuple[float, float]
ToPxFn = Callable[[Point2D], Point2D]
AddElemFn = Callable[[str], None]
EmitMathFn = Callable[[float, float, str, float, str, str], None]


def draw_right_angle_mark(
    to_px: ToPxFn,
    add_elem: AddElemFn,
    vertex: Point2D,
    p1: Point2D,
    p2: Point2D,
    *,
    size: float = 10.0,
    color: str = "#111827",
) -> None:
    vx, vy = to_px(vertex)
    x1, y1 = to_px(p1)
    x2, y2 = to_px(p2)
    d1, d2 = math.hypot(x1 - vx, y1 - vy), math.hypot(x2 - vx, y2 - vy)
    if d1 < 1e-6 or d2 < 1e-6:
        return
    u1x, u1y = (x1 - vx) / d1 * size, (y1 - vy) / d1 * size
    u2x, u2y = (x2 - vx) / d2 * size, (y2 - vy) / d2 * size
    a, b, c_pt = (vx + u1x, vy + u1y), (vx + u1x + u2x, vy + u1y + u2y), (vx + u2x, vy + u2y)
    add_elem(
        f'<polyline points="{_fmt(a[0])},{_fmt(a[1])} {_fmt(b[0])},{_fmt(b[1])} {_fmt(c_pt[0])},{_fmt(c_pt[1])}" '
        f'fill="none" stroke="{_safe_color(color)}" stroke-width="1.2"/>'
    )


def draw_angle_arc(
    to_px: ToPxFn,
    add_elem: AddElemFn,
    emit_math: EmitMathFn,
    vertex: Point2D,
    p1: Point2D,
    p2: Point2D,
    *,
    radius: float = 20.0,
    label: str = "",
    arcs: int = 1,
    color: str = "#111827",
    label_offset: float = 14.0,
) -> None:
    vx, vy = to_px(vertex)
    x1, y1 = to_px(p1)
    x2, y2 = to_px(p2)
    a1, a2 = math.atan2(y1 - vy, x1 - vx), math.atan2(y2 - vy, x2 - vx)
    diff = (a2 - a1 + math.pi) % (2.0 * math.pi) - math.pi
    c = _safe_color(color)
    for k in range(max(1, min(3, int(arcs)))):
        r = radius + k * 3.5
        pts = [(vx + r * math.cos(a1 + diff * (i / 24)), vy + r * math.sin(a1 + diff * (i / 24))) for i in range(25)]
        d = "M " + " L ".join(f"{_fmt(px)} {_fmt(py)}" for px, py in pts)
        add_elem(f'<path d="{d}" fill="none" stroke="{c}" stroke-width="1.2"/>')
    if label:
        mid_ang = a1 + diff * 0.5
        lr = radius + (max(1, int(arcs)) - 1) * 3.5 + label_offset
        emit_math(vx + lr * math.cos(mid_ang), vy + lr * math.sin(mid_ang) + 4.0, label, 12.5, "middle", c)


def draw_tick_marks(
    to_px: ToPxFn,
    add_elem: AddElemFn,
    p1: Point2D,
    p2: Point2D,
    *,
    count: int = 1,
    size: float = 5.0,
    color: str = "#111827",
) -> None:
    x1, y1 = to_px(p1)
    x2, y2 = to_px(p2)
    dx, dy = x2 - x1, y2 - y1
    dist = math.hypot(dx, dy)
    if dist < 1e-6:
        return
    ux, uy = dx / dist, dy / dist
    nx, ny = -uy * size, ux * size
    mx, my = (x1 + x2) * 0.5, (y1 + y2) * 0.5
    c, n = _safe_color(color), max(1, min(3, int(count)))
    for i in range(n):
        shift = (i - (n - 1) * 0.5) * 4.5
        cx, cy = mx + ux * shift, my + uy * shift
        add_elem(
            f'<line x1="{_fmt(cx - nx)}" y1="{_fmt(cy - ny)}" '
            f'x2="{_fmt(cx + nx)}" y2="{_fmt(cy + ny)}" stroke="{c}" stroke-width="1.3"/>'
        )


def draw_parallel_arrows(
    to_px: ToPxFn,
    add_elem: AddElemFn,
    p1: Point2D,
    p2: Point2D,
    *,
    count: int = 1,
    size: float = 5.5,
    color: str = "#111827",
) -> None:
    x1, y1 = to_px(p1)
    x2, y2 = to_px(p2)
    dx, dy = x2 - x1, y2 - y1
    dist = math.hypot(dx, dy)
    if dist < 1e-6:
        return
    ux, uy = dx / dist, dy / dist
    nx, ny = -uy, ux
    mx, my = (x1 + x2) * 0.5, (y1 + y2) * 0.5
    c, n = _safe_color(color), max(1, min(3, int(count)))
    for i in range(n):
        shift = (i - (n - 1) * 0.5) * 6.0
        cx, cy = mx + ux * shift, my + uy * shift
        pa = (cx - ux * size + nx * size * 0.65, cy - uy * size + ny * size * 0.65)
        pb = (cx + ux * size * 0.2, cy + uy * size * 0.2)
        pc = (cx - ux * size - nx * size * 0.65, cy - uy * size - ny * size * 0.65)
        add_elem(
            f'<polyline points="{_fmt(pa[0])},{_fmt(pa[1])} {_fmt(pb[0])},{_fmt(pb[1])} {_fmt(pc[0])},{_fmt(pc[1])}" '
            f'fill="none" stroke="{c}" stroke-width="1.3"/>'
        )
