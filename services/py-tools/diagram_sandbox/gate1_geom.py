"""Inherited SVG paint visibility, path/Bezier subdivision, and visible text helpers for Gate 1."""

from __future__ import annotations

from dataclasses import dataclass
import math
import re
import xml.etree.ElementTree as ET

from diagram_sandbox.svg_sanitize import SVGSanitizeError

_BEZIER_STEPS = 8
_PATH_TOKEN_RE = re.compile(r"[MmLlHhVvCcQqZz]|[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?")


@dataclass(frozen=True)
class PaintState:
    opacity: float = 1.0
    fill: str = "black"
    fill_opacity: float = 1.0
    stroke: str = "none"
    stroke_opacity: float = 1.0
    stroke_width: float = 1.0


def pfloat(val: str | None, default: float = 0.0) -> float:
    if val is None:
        return default
    try:
        num = float(val)
        return num if math.isfinite(num) else default
    except ValueError:
        return default


def inherit_paint(el: ET.Element, parent: PaintState) -> PaintState:
    return PaintState(
        opacity=parent.opacity * pfloat(el.attrib.get("opacity"), 1.0),
        fill=el.attrib.get("fill", parent.fill).strip().lower(),
        fill_opacity=pfloat(el.attrib.get("fill-opacity"), parent.fill_opacity),
        stroke=el.attrib.get("stroke", parent.stroke).strip().lower(),
        stroke_opacity=pfloat(el.attrib.get("stroke-opacity"), parent.stroke_opacity),
        stroke_width=pfloat(el.attrib.get("stroke-width"), parent.stroke_width),
    )


def color_alpha(color: str) -> float:
    c = color.strip().lower()
    if c in ("", "none", "transparent"):
        return 0.0
    if c.startswith("#"):
        hex_part = c[1:]
        if len(hex_part) == 4:
            try:
                return int(hex_part[3] * 2, 16) / 255.0
            except ValueError:
                return 0.0
        if len(hex_part) == 8:
            try:
                return int(hex_part[6:8], 16) / 255.0
            except ValueError:
                return 0.0
    return 1.0


def has_visible_fill(paint: PaintState) -> bool:
    return paint.opacity > 0.01 and (paint.fill_opacity * paint.opacity * color_alpha(paint.fill)) > 0.01


def has_visible_stroke(paint: PaintState) -> bool:
    return (
        paint.opacity > 0.01
        and paint.stroke_width > 0.01
        and (paint.stroke_opacity * paint.opacity * color_alpha(paint.stroke)) > 0.01
    )


def is_paint_visible(paint: PaintState) -> bool:
    return has_visible_fill(paint) or has_visible_stroke(paint)


def segs_have_fill_area(segs: list[tuple[float, float, float, float]]) -> bool:
    if len(segs) < 2:
        return False
    x0, y0 = segs[0][0], segs[0][1]
    x1, y1 = segs[0][2], segs[0][3]
    for _, _, x2, y2 in segs[1:]:
        if abs((x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0)) > 0.5:
            return True
    return False


def collect_visible_text(el: ET.Element, paint: PaintState) -> str:
    parts: list[str] = []
    if el.text and is_paint_visible(paint):
        parts.append(el.text)
    for child in el:
        child_paint = inherit_paint(child, paint)
        parts.append(collect_visible_text(child, child_paint))
        if child.tail and is_paint_visible(paint):
            parts.append(child.tail)
    return "".join(parts)


def parse_points(pts_str: str, ox: float, oy: float) -> list[tuple[float, float]]:
    out: list[tuple[float, float]] = []
    for tok in pts_str.strip().split():
        parts = tok.split(",")
        if len(parts) == 2:
            out.append((pfloat(parts[0]) + ox, pfloat(parts[1]) + oy))
    return out


def _append_nonzero(segs: list[tuple[float, float, float, float]], x1: float, y1: float, x2: float, y2: float) -> None:
    if math.hypot(x2 - x1, y2 - y1) > 0.1:
        segs.append((x1, y1, x2, y2))


def extract_path_subpaths(d_str: str, ox: float, oy: float) -> list[list[tuple[float, float, float, float]]]:
    """Parse M/m/L/l/H/h/V/v/C/c/Q/q/Z/z into per-subpath non-zero segments (with Bezier subdivision)."""
    tokens = _PATH_TOKEN_RE.findall(d_str)
    subpaths: list[list[tuple[float, float, float, float]]] = []
    cur_segs: list[tuple[float, float, float, float]] = []
    cx = cy = sx = sy = 0.0
    cmd = ""
    i = 0

    def _flush() -> None:
        nonlocal cur_segs
        if cur_segs:
            subpaths.append(cur_segs)
            cur_segs = []

    def _is_num(idx: int) -> bool:
        return idx < len(tokens) and not tokens[idx].isalpha()

    def _take(n: int) -> list[float]:
        nonlocal i
        if i + n > len(tokens) or any(tokens[i + k].isalpha() for k in range(n)):
            raise SVGSanitizeError(f"Malformed SVG path command {cmd!r}: incomplete arguments")
        vals = [float(tokens[i + k]) for k in range(n)]
        i += n
        return vals

    while i < len(tokens):
        if tokens[i].isalpha():
            cmd = tokens[i]
            i += 1
        elif not cmd:
            raise SVGSanitizeError("Malformed SVG path: coordinates before initial command")

        if cmd in ("Z", "z"):
            _append_nonzero(cur_segs, cx + ox, cy + oy, sx + ox, sy + oy)
            cx, cy = sx, sy
            _flush()
            cmd = ""
        elif cmd in ("M", "m"):
            _flush()
            x, y = _take(2)
            nx, ny = (cx + x, cy + y) if cmd == "m" else (x, y)
            sx, sy = nx, ny
            cx, cy = nx, ny
            cmd = "L" if cmd == "M" else "l"
        elif cmd in ("L", "l"):
            x, y = _take(2)
            nx, ny = (cx + x, cy + y) if cmd == "l" else (x, y)
            _append_nonzero(cur_segs, cx + ox, cy + oy, nx + ox, ny + oy)
            cx, cy = nx, ny
        elif cmd in ("H", "h"):
            (x,) = _take(1)
            nx = cx + x if cmd == "h" else x
            _append_nonzero(cur_segs, cx + ox, cy + oy, nx + ox, cy + oy)
            cx = nx
        elif cmd in ("V", "v"):
            (y,) = _take(1)
            ny = cy + y if cmd == "v" else y
            _append_nonzero(cur_segs, cx + ox, cy + oy, cx + ox, ny + oy)
            cy = ny
        elif cmd in ("Q", "q"):
            x1, y1, x2, y2 = _take(4)
            if cmd == "q":
                x1, y1, x2, y2 = cx + x1, cy + y1, cx + x2, cy + y2
            px, py = cx, cy
            for step in range(1, _BEZIER_STEPS + 1):
                t = step / _BEZIER_STEPS
                mt = 1.0 - t
                nx = mt * mt * cx + 2.0 * mt * t * x1 + t * t * x2
                ny = mt * mt * cy + 2.0 * mt * t * y1 + t * t * y2
                _append_nonzero(cur_segs, px + ox, py + oy, nx + ox, ny + oy)
                px, py = nx, ny
            cx, cy = x2, y2
        elif cmd in ("C", "c"):
            x1, y1, x2, y2, x3, y3 = _take(6)
            if cmd == "c":
                x1, y1, x2, y2, x3, y3 = cx + x1, cy + y1, cx + x2, cy + y2, cx + x3, cy + y3
            px, py = cx, cy
            for step in range(1, _BEZIER_STEPS + 1):
                t = step / _BEZIER_STEPS
                mt = 1.0 - t
                nx = mt**3 * cx + 3.0 * mt**2 * t * x1 + 3.0 * mt * t**2 * x2 + t**3 * x3
                ny = mt**3 * cy + 3.0 * mt**2 * t * y1 + 3.0 * mt * t**2 * y2 + t**3 * y3
                _append_nonzero(cur_segs, px + ox, py + oy, nx + ox, ny + oy)
                px, py = nx, ny
            cx, cy = x3, y3
        else:
            raise SVGSanitizeError(f"Disallowed path command: {cmd!r}")

        if cmd and i < len(tokens) and not _is_num(i):
            cmd = ""
    _flush()
    return subpaths
