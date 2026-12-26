"""Pure-math geometry utilities and SVG formatting helpers for hb_draw."""

from __future__ import annotations

import math
import re

MAX_PRIMITIVES = 2000
MAX_SVG_BYTES = 100_000
MAX_CANVAS_DIM = 2400
DEFAULT_FONT_FAMILY = "Noto Sans CJK SC, STIX Math, DejaVu Sans, sans-serif"

_LATEX_SYMBOL_MAP = {
    r"\angle": "∠",
    r"\triangle": "△",
    r"\perp": "⊥",
    r"\parallel": "∥",
    r"\circ": "°",
    r"\pi": "π",
    r"\alpha": "α",
    r"\beta": "β",
    r"\gamma": "γ",
    r"\theta": "θ",
    r"\phi": "φ",
    r"\omega": "ω",
    r"\Delta": "Δ",
    r"\pm": "±",
    r"\times": "×",
    r"\cdot": "·",
    r"\div": "÷",
    r"\leq": "≤",
    r"\le": "≤",
    r"\geq": "≥",
    r"\ge": "≥",
    r"\neq": "≠",
    r"\ne": "≠",
    r"\approx": "≈",
    r"\cong": "≅",
    r"\sim": "∼",
    r"\infty": "∞",
    r"\therefore": "∴",
    r"\because": "∵",
}

_SAFE_COLOR_RE = re.compile(r"^(?:#[0-9a-fA-F]{3,8}|none|black|white|red|blue|green|gray|grey)$")
_LATEX_KEYS_SORTED = tuple(sorted(_LATEX_SYMBOL_MAP, key=len, reverse=True))


def fmt_num(val: float) -> str:
    if not isinstance(val, (int, float)) or not math.isfinite(val):
        raise ValueError(f"Non-finite coordinate or dimension: {val!r}")
    if abs(val) > 1e6:
        raise ValueError(f"Coordinate out of safe bounds: {val!r}")
    s = f"{val:.2f}"
    if "." in s:
        s = s.rstrip("0").rstrip(".")
    return "0" if s == "-0" else s


def safe_color(color: str) -> str:
    if not isinstance(color, str) or not _SAFE_COLOR_RE.fullmatch(color.strip()):
        return "#111827"
    return color.strip()


def normalize_math_symbols(expr: str) -> str:
    out = expr.replace("-", "−") if expr.strip().startswith("-") and len(expr.strip()) <= 6 else expr
    out = re.sub(r"\^\{?\\circ\}?", "°", out)
    for k in _LATEX_KEYS_SORTED:
        out = out.replace(k, _LATEX_SYMBOL_MAP[k])
    return out


def estimate_text_box(
    cx: float, cy: float, text: str, font_size: float, anchor: str = "middle"
) -> tuple[float, float, float, float]:
    width = 0.0
    for ch in text:
        width += font_size * (1.02 if ord(ch) > 127 else 0.62)
    height = font_size * 1.15
    if anchor == "start":
        x0, x1 = cx, cx + width
    elif anchor == "end":
        x0, x1 = cx - width, cx
    else:
        x0, x1 = cx - width / 2.0, cx + width / 2.0
    y0, y1 = cy - height * 0.72, cy + height * 0.28
    return (x0, y0, x1, y1)


def point_to_seg_dist(px: float, py: float, x1: float, y1: float, x2: float, y2: float) -> float:
    dx, dy = x2 - x1, y2 - y1
    l2 = dx * dx + dy * dy
    if l2 < 1e-9:
        return math.hypot(px - x1, py - y1)
    t = max(0.0, min(1.0, ((px - x1) * dx + (py - y1) * dy) / l2))
    return math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))


def boxes_overlap_area(
    a: tuple[float, float, float, float], b: tuple[float, float, float, float]
) -> float:
    ox = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    oy = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    return ox * oy


def arrowhead_polygon(
    x1: float, y1: float, x2: float, y2: float, head_len: float, head_w: float, color: str
) -> str:
    dx, dy = x2 - x1, y2 - y1
    dist = math.hypot(dx, dy)
    if dist < 1e-6:
        return ""
    ux, uy = dx / dist, dy / dist
    px, py = -uy, ux
    bx, by = x2 - ux * head_len, y2 - uy * head_len
    p1 = f"{fmt_num(x2)},{fmt_num(y2)}"
    p2 = f"{fmt_num(bx + px * head_w * 0.5)},{fmt_num(by + py * head_w * 0.5)}"
    p3 = f"{fmt_num(bx - px * head_w * 0.5)},{fmt_num(by - py * head_w * 0.5)}"
    return f'<polygon points="{p1} {p2} {p3}" fill="{safe_color(color)}" stroke="none"/>'


def proj3d(
    x: float,
    y: float,
    z: float,
    angle_deg: float = 35.0,
    depth_scale: float = 0.55,
) -> tuple[float, float]:
    """Oblique axonometric projection (x right, y depth back-right, z up)."""
    rad = math.radians(angle_deg)
    px = float(x) + float(y) * float(depth_scale) * math.cos(rad)
    py = float(z) + float(y) * float(depth_scale) * math.sin(rad)
    return (px, py)


def lerp(p1: tuple[float, float], p2: tuple[float, float], t: float) -> tuple[float, float]:
    return (p1[0] + (p2[0] - p1[0]) * t, p1[1] + (p2[1] - p1[1]) * t)


def midpoint(p1: tuple[float, float], p2: tuple[float, float]) -> tuple[float, float]:
    return ((p1[0] + p2[0]) * 0.5, (p1[1] + p2[1]) * 0.5)


def rotate(p: tuple[float, float], center: tuple[float, float], deg: float) -> tuple[float, float]:
    rad = math.radians(deg)
    c, s = math.cos(rad), math.sin(rad)
    dx, dy = p[0] - center[0], p[1] - center[1]
    return (center[0] + dx * c - dy * s, center[1] + dx * s + dy * c)


def foot_of_perpendicular(
    p: tuple[float, float], a: tuple[float, float], b: tuple[float, float]
) -> tuple[float, float]:
    dx, dy = b[0] - a[0], b[1] - a[1]
    l2 = dx * dx + dy * dy
    if l2 < 1e-12:
        return a
    t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2
    return (a[0] + t * dx, a[1] + t * dy)
