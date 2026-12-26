"""Trusted pure-Python geometry drawing library (hb_draw) for Hongbi vNext.

Zero matplotlib, zero numpy, pure Python stdlib `math` only.
Emits passive, whitelist-compliant SVG (no <style>, no <use>, no xlink, no url(#...),
no external URIs, no scripts, no CSS) passing all three Hongbi SVG sanitizers.
"""

from __future__ import annotations

import math
import re
from xml.sax.saxutils import escape as xml_escape

from diagram_sandbox.hb_geom import (
    DEFAULT_FONT_FAMILY, MAX_CANVAS_DIM, MAX_PRIMITIVES, MAX_SVG_BYTES,
    arrowhead_polygon, boxes_overlap_area, estimate_text_box, fmt_num as _fmt,
    foot_of_perpendicular, lerp, midpoint, normalize_math_symbols,
    point_to_seg_dist, proj3d, rotate, safe_color as _safe_color,
)
from diagram_sandbox.hb_marks import draw_angle_arc, draw_parallel_arrows, draw_right_angle_mark, draw_tick_marks
from diagram_sandbox.hb_text import emit_math_px, emit_raw_text

__all__ = ["Canvas", "MultiPanel", "foot_of_perpendicular", "lerp", "midpoint", "proj3d", "rotate"]

_DIR_MAP = {
    "N": (0.0, -1.0), "NE": (0.72, -0.72), "E": (1.0, 0.0), "SE": (0.72, 0.72),
    "S": (0.0, 1.0), "SW": (-0.72, 0.72), "W": (-1.0, 0.0), "NW": (-0.72, -0.72),
}


class Canvas:
    """2D mathematical geometry canvas emitting passive whitelist-safe SVG."""

    def __init__(
        self,
        width: float = 420,
        height: float = 320,
        xmin: float = -5.0,
        xmax: float = 5.0,
        ymin: float = -4.0,
        ymax: float = 4.0,
        padding: float = 24.0,
        title: str = "",
        background: str = "#ffffff",
        equal_aspect: bool = True,
    ) -> None:
        if not (40 <= width <= MAX_CANVAS_DIM and 40 <= height <= MAX_CANVAS_DIM):
            raise ValueError("Canvas dimensions out of bounds")
        if xmax <= xmin or ymax <= ymin:
            raise ValueError("Invalid world bounds")
        self.width, self.height = float(width), float(height)
        self.xmin, self.xmax = float(xmin), float(xmax)
        self.ymin, self.ymax = float(ymin), float(ymax)
        self.padding = float(padding)
        self.title = str(title)
        self.background = _safe_color(background)
        self.equal_aspect = bool(equal_aspect)
        self._elements: list[str] = []
        self._segments_px: list[tuple[float, float, float, float]] = []
        self._text_boxes_px: list[tuple[float, float, float, float]] = []
        self._labels: list[str] = []
        self._bottom_pad = self.padding + (22.0 if self.title else 0.0)
        usable_w = max(10.0, self.width - 2.0 * self.padding)
        usable_h = max(10.0, self.height - self.padding - self._bottom_pad)
        if self.equal_aspect:
            scale = min(usable_w / (self.xmax - self.xmin), usable_h / (self.ymax - self.ymin))
            self._sx = scale
            self._sy = scale
            self._ox = self.padding + (usable_w - (self.xmax - self.xmin) * scale) * 0.5
            self._oy = self.padding + (usable_h - (self.ymax - self.ymin) * scale) * 0.5
        else:
            self._sx = usable_w / (self.xmax - self.xmin)
            self._sy = usable_h / (self.ymax - self.ymin)
            self._ox = self.padding
            self._oy = self.padding

    def _add(self, elem: str) -> None:
        if len(self._elements) >= MAX_PRIMITIVES:
            raise ValueError(f"Primitive limit exceeded ({MAX_PRIMITIVES})")
        if elem:
            self._elements.append(elem)

    def to_px(self, p: tuple[float, float]) -> tuple[float, float]:
        px = self._ox + (float(p[0]) - self.xmin) * self._sx
        py = self._oy + (self.ymax - float(p[1])) * self._sy
        return (px, py)

    def _dash_attr(self, dashed: bool | str) -> str:
        if not dashed:
            return ""
        pattern = dashed if isinstance(dashed, str) and re.fullmatch(r"[0-9., ]+", dashed) else "5,4"
        return f' stroke-dasharray="{pattern}"'

    def _emit_raw_text(
        self, px: float, py: float, s: str, size: float = 14.0, anchor: str = "middle",
        color: str = "#111827", italic: bool = False, weight: str = "normal",
    ) -> None:
        emit_raw_text(
            self._add, self._text_boxes_px, self._labels, px, py, s,
            size=size, anchor=anchor, color=color, italic=italic, weight=weight,
        )

    def _emit_math_px(
        self, px: float, py: float, expr: str, size: float = 14.0, anchor: str = "middle",
        color: str = "#111827",
    ) -> None:
        emit_math_px(
            self._add, self._text_boxes_px, self._labels, px, py, expr,
            size=size, anchor=anchor, color=color,
        )

    def point(
        self, x: float, y: float, label: str = "", pos: str | None = None, dot: bool = True,
        r: float = 2.6, color: str = "#111827", offset: float = 14.0, font_size: float = 14.0,
    ) -> tuple[float, float]:
        pt = (float(x), float(y))
        px, py = self.to_px(pt)
        if dot:
            self._add(
                f'<circle cx="{_fmt(px)}" cy="{_fmt(py)}" r="{_fmt(r)}" '
                f'fill="{_safe_color(color)}" stroke="none"/>'
            )
        if label:
            self.label_point(pt, label, offset=offset, prefer=pos, font_size=font_size, color=color)
        return pt

    def segment(
        self, p1: tuple[float, float], p2: tuple[float, float], dashed: bool | str = False,
        color: str = "#111827", width: float = 1.6, ticks: int = 0, parallel: int = 0,
    ) -> None:
        x1, y1 = self.to_px(p1)
        x2, y2 = self.to_px(p2)
        c = _safe_color(color)
        self._add(
            f'<line x1="{_fmt(x1)}" y1="{_fmt(y1)}" x2="{_fmt(x2)}" y2="{_fmt(y2)}" '
            f'stroke="{c}" stroke-width="{_fmt(width)}" stroke-linecap="round"{self._dash_attr(dashed)}/>'
        )
        self._segments_px.append((x1, y1, x2, y2))
        if ticks > 0:
            self.tick_marks(p1, p2, count=ticks, color=c)
        if parallel > 0:
            self.parallel_arrows(p1, p2, count=parallel, color=c)

    def arrow(
        self, p1: tuple[float, float], p2: tuple[float, float], color: str = "#111827",
        width: float = 1.6, head_len: float = 8.5, head_w: float = 5.0, dashed: bool | str = False,
    ) -> None:
        x1, y1 = self.to_px(p1)
        x2, y2 = self.to_px(p2)
        dx, dy = x2 - x1, y2 - y1
        dist = math.hypot(dx, dy)
        if dist < 1e-6:
            return
        sx2, sy2 = x2 - (dx / dist) * (head_len * 0.7), y2 - (dy / dist) * (head_len * 0.7)
        c = _safe_color(color)
        self._add(
            f'<line x1="{_fmt(x1)}" y1="{_fmt(y1)}" x2="{_fmt(sx2)}" y2="{_fmt(sy2)}" '
            f'stroke="{c}" stroke-width="{_fmt(width)}" stroke-linecap="round"{self._dash_attr(dashed)}/>'
        )
        self._add(arrowhead_polygon(x1, y1, x2, y2, head_len, head_w, c))
        self._segments_px.append((x1, y1, x2, y2))

    def ray(
        self, p1: tuple[float, float], p2: tuple[float, float], extend: float = 1.35,
        arrow: bool = True, dashed: bool | str = False, color: str = "#111827", width: float = 1.6,
    ) -> tuple[float, float]:
        end = (p1[0] + (p2[0] - p1[0]) * extend, p1[1] + (p2[1] - p1[1]) * extend)
        if arrow:
            self.arrow(p1, end, color=color, width=width, dashed=dashed)
        else:
            self.segment(p1, end, dashed=dashed, color=color, width=width)
        return end

    def line(
        self, p1: tuple[float, float], p2: tuple[float, float], extend: float = 0.25,
        dashed: bool | str = False, color: str = "#111827", width: float = 1.5,
    ) -> None:
        dx, dy = p2[0] - p1[0], p2[1] - p1[1]
        a = (p1[0] - dx * extend, p1[1] - dy * extend)
        b = (p2[0] + dx * extend, p2[1] + dy * extend)
        self.segment(a, b, dashed=dashed, color=color, width=width)

    def polygon(
        self, pts: list[tuple[float, float]], fill: str = "none", fill_opacity: float = 0.12,
        stroke: str = "#111827", width: float = 1.6, dashed: bool | str = False,
    ) -> None:
        if len(pts) < 3:
            raise ValueError("Polygon requires at least 3 points")
        px_pts = [self.to_px(p) for p in pts]
        pts_str = " ".join(f"{_fmt(x)},{_fmt(y)}" for x, y in px_pts)
        f, s = _safe_color(fill), _safe_color(stroke)
        fo = f' fill-opacity="{_fmt(fill_opacity)}"' if f != "none" else ""
        self._add(
            f'<polygon points="{pts_str}" fill="{f}"{fo} stroke="{s}" '
            f'stroke-width="{_fmt(width)}" stroke-linejoin="round"{self._dash_attr(dashed)}/>'
        )
        for i in range(len(px_pts)):
            a, b = px_pts[i], px_pts[(i + 1) % len(px_pts)]
            self._segments_px.append((a[0], a[1], b[0], b[1]))

    def circle(
        self, center: tuple[float, float], radius: float, dashed: bool | str = False,
        color: str = "#111827", width: float = 1.5, fill: str = "none", fill_opacity: float = 0.1,
    ) -> None:
        cx, cy = self.to_px(center)
        rx, ry = abs(float(radius)) * self._sx, abs(float(radius)) * self._sy
        c, f = _safe_color(color), _safe_color(fill)
        fo = f' fill-opacity="{_fmt(fill_opacity)}"' if f != "none" else ""
        if abs(rx - ry) < 0.05:
            self._add(
                f'<circle cx="{_fmt(cx)}" cy="{_fmt(cy)}" r="{_fmt(rx)}" '
                f'fill="{f}"{fo} stroke="{c}" stroke-width="{_fmt(width)}"{self._dash_attr(dashed)}/>'
            )
        else:
            self._add(
                f'<ellipse cx="{_fmt(cx)}" cy="{_fmt(cy)}" rx="{_fmt(rx)}" ry="{_fmt(ry)}" '
                f'fill="{f}"{fo} stroke="{c}" stroke-width="{_fmt(width)}"{self._dash_attr(dashed)}/>'
            )

    def arc(
        self, center: tuple[float, float], radius: float, start_deg: float, end_deg: float,
        dashed: bool | str = False, color: str = "#111827", width: float = 1.4,
        arrow_end: bool = False, samples: int = 48,
    ) -> None:
        steps = max(8, min(180, int(samples)))
        pts_px = []
        for i in range(steps + 1):
            rad = math.radians(start_deg + (end_deg - start_deg) * (i / steps))
            pts_px.append(self.to_px((center[0] + radius * math.cos(rad), center[1] + radius * math.sin(rad))))
        d = "M " + " L ".join(f"{_fmt(x)} {_fmt(y)}" for x, y in pts_px)
        c = _safe_color(color)
        self._add(
            f'<path d="{d}" fill="none" stroke="{c}" stroke-width="{_fmt(width)}" '
            f'stroke-linecap="round"{self._dash_attr(dashed)}/>'
        )
        if arrow_end and len(pts_px) >= 2:
            self._add(arrowhead_polygon(pts_px[-2][0], pts_px[-2][1], pts_px[-1][0], pts_px[-1][1], 7.5, 4.5, c))

    def plot_curve(
        self, fn, x0: float, x1: float, samples: int = 120, dashed: bool | str = False,
        color: str = "#111827", width: float = 1.8,
    ) -> None:
        steps = max(12, min(400, int(samples)))
        chunks: list[list[tuple[float, float]]] = []
        cur: list[tuple[float, float]] = []
        y_lo = self.ymin - (self.ymax - self.ymin) * 0.25
        y_hi = self.ymax + (self.ymax - self.ymin) * 0.25
        for i in range(steps + 1):
            x = x0 + (x1 - x0) * (i / steps)
            try:
                y = float(fn(x))
            except (ValueError, ZeroDivisionError, OverflowError, ArithmeticError):
                y = math.nan
            if math.isfinite(y) and y_lo <= y <= y_hi:
                cur.append(self.to_px((x, y)))
            else:
                if len(cur) >= 2:
                    chunks.append(cur)
                cur = []
        if len(cur) >= 2:
            chunks.append(cur)
        if not chunks:
            raise ValueError("plot_curve produced no finite points in domain")
        c = _safe_color(color)
        for ch in chunks:
            d = "M " + " L ".join(f"{_fmt(px)} {_fmt(py)}" for px, py in ch)
            self._add(
                f'<path d="{d}" fill="none" stroke="{c}" stroke-width="{_fmt(width)}" '
                f'stroke-linecap="round" stroke-linejoin="round"{self._dash_attr(dashed)}/>'
            )
            step = max(1, len(ch) // 16)
            for j in range(0, len(ch) - step, step):
                self._segments_px.append((ch[j][0], ch[j][1], ch[j + step][0], ch[j + step][1]))

    def axes(
        self, x_label: str = "x", y_label: str = "y", origin_label: str = "O",
        ticks: bool = False, color: str = "#334155", width: float = 1.3,
    ) -> None:
        if self.ymin <= 0 <= self.ymax:
            self.arrow((self.xmin, 0.0), (self.xmax, 0.0), color=color, width=width, head_len=8.0, head_w=4.5)
            px, py = self.to_px((self.xmax, 0.0))
            self._emit_raw_text(px + 2, py + 15, x_label, size=14, anchor="end", color=color, italic=True)
        if self.xmin <= 0 <= self.xmax:
            self.arrow((0.0, self.ymin), (0.0, self.ymax), color=color, width=width, head_len=8.0, head_w=4.5)
            px, py = self.to_px((0.0, self.ymax))
            self._emit_raw_text(px - 12, py + 10, y_label, size=14, anchor="end", color=color, italic=True)
        if origin_label and self.xmin <= 0 <= self.xmax and self.ymin <= 0 <= self.ymax:
            px, py = self.to_px((0.0, 0.0))
            self._emit_raw_text(px - 10, py + 14, origin_label, size=13, anchor="end", color=color, italic=True)
        if ticks:
            sc = _safe_color(color)
            for ix in range(math.ceil(self.xmin), math.floor(self.xmax) + 1):
                if ix != 0:
                    tx, ty = self.to_px((ix, 0.0))
                    self._add(f'<line x1="{_fmt(tx)}" y1="{_fmt(ty - 3)}" x2="{_fmt(tx)}" y2="{_fmt(ty + 3)}" stroke="{sc}" stroke-width="1"/>')
            for iy in range(math.ceil(self.ymin), math.floor(self.ymax) + 1):
                if iy != 0:
                    tx, ty = self.to_px((0.0, iy))
                    self._add(f'<line x1="{_fmt(tx - 3)}" y1="{_fmt(ty)}" x2="{_fmt(tx + 3)}" y2="{_fmt(ty)}" stroke="{sc}" stroke-width="1"/>')

    def right_angle_mark(
        self, vertex: tuple[float, float], p1: tuple[float, float], p2: tuple[float, float],
        size: float = 10.0, color: str = "#111827",
    ) -> None:
        draw_right_angle_mark(self.to_px, self._add, vertex, p1, p2, size=size, color=color)

    def angle_arc(
        self, vertex: tuple[float, float], p1: tuple[float, float], p2: tuple[float, float],
        radius: float = 20.0, label: str = "", arcs: int = 1, color: str = "#111827", label_offset: float = 14.0,
    ) -> None:
        draw_angle_arc(
            self.to_px, self._add, self._emit_math_px, vertex, p1, p2,
            radius=radius, label=label, arcs=arcs, color=color, label_offset=label_offset,
        )

    def tick_marks(
        self, p1: tuple[float, float], p2: tuple[float, float], count: int = 1, size: float = 5.0, color: str = "#111827",
    ) -> None:
        draw_tick_marks(self.to_px, self._add, p1, p2, count=count, size=size, color=color)

    def parallel_arrows(
        self, p1: tuple[float, float], p2: tuple[float, float], count: int = 1, size: float = 5.5, color: str = "#111827",
    ) -> None:
        draw_parallel_arrows(self.to_px, self._add, p1, p2, count=count, size=size, color=color)

    def label_point(
        self, p: tuple[float, float], label: str, offset: float = 14.0, prefer: str | None = None,
        font_size: float = 14.0, color: str = "#111827",
    ) -> None:
        px, py = self.to_px(p)
        if prefer and prefer.upper() in _DIR_MAP:
            dx, dy = _DIR_MAP[prefer.upper()]
            self._emit_math_px(px + dx * offset, py + dy * offset + font_size * 0.32, label, size=font_size, anchor="middle", color=color)
            return
        best_score, best_pos = float("inf"), (px, py - offset)
        clean_lbl = normalize_math_symbols(label)
        for dx, dy in _DIR_MAP.values():
            tx, ty = px + dx * offset, py + dy * offset + font_size * 0.32
            box = estimate_text_box(tx, ty, clean_lbl, font_size, "middle")
            score = 500.0 if (box[0] < 4 or box[2] > self.width - 4 or box[1] < 4 or box[3] > self.height - 4) else 0.0
            for tb in self._text_boxes_px:
                score += boxes_overlap_area(box, tb) * 8.0
            bcx, bcy = (box[0] + box[2]) * 0.5, (box[1] + box[3]) * 0.5
            for sx1, sy1, sx2, sy2 in self._segments_px:
                d = point_to_seg_dist(bcx, bcy, sx1, sy1, sx2, sy2)
                if d < font_size * 0.85:
                    score += (font_size * 0.85 - d) * 14.0
            if score < best_score:
                best_score, best_pos = score, (tx, ty)
        self._emit_math_px(best_pos[0], best_pos[1], label, size=font_size, anchor="middle", color=color)

    def text(
        self, x: float, y: float, s: str, size: float = 14.0, anchor: str = "middle",
        color: str = "#111827", italic: bool = False, weight: str = "normal",
    ) -> None:
        px, py = self.to_px((x, y))
        self._emit_raw_text(px, py, str(s), size=size, anchor=anchor, color=color, italic=italic, weight=weight)

    def math_text(
        self, x: float, y: float, expr: str, size: float = 14.0, anchor: str = "middle", color: str = "#111827",
    ) -> None:
        px, py = self.to_px((x, y))
        self._emit_math_px(px, py, str(expr), size=size, anchor=anchor, color=color)

    def _inner_svg_elements(self) -> list[str]:
        out = list(self._elements)
        if self.title:
            out.append(
                f'<text x="{_fmt(self.width * 0.5)}" y="{_fmt(self.height - 8.0)}" '
                f'font-family="{DEFAULT_FONT_FAMILY}" font-size="14" text-anchor="middle" '
                f'fill="#111827">{xml_escape(self.title)}</text>'
            )
        return out

    def to_svg(self) -> str:
        w, h = _fmt(self.width), _fmt(self.height)
        bg = f'<rect x="0" y="0" width="{w}" height="{h}" fill="{self.background}"/>' if self.background != "none" else ""
        body = "\n  ".join([x for x in [bg, *self._inner_svg_elements()] if x])
        svg = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}">\n  {body}\n</svg>'
        if len(svg.encode("utf-8")) > MAX_SVG_BYTES:
            raise ValueError(f"Generated SVG exceeds {MAX_SVG_BYTES} bytes")
        return svg


class MultiPanel:
    """Grid container for multi-panel geometry diagrams (e.g. 图1 / 图2 / 备用图)."""

    def __init__(
        self, cols: int = 3, rows: int = 1, panel_width: float = 250.0, panel_height: float = 230.0,
        gap: float = 16.0, padding: float = 12.0, background: str = "#ffffff",
    ) -> None:
        if not (1 <= cols <= 4 and 1 <= rows <= 4):
            raise ValueError("MultiPanel grid must be 1..4 x 1..4")
        self.cols, self.rows = int(cols), int(rows)
        self.panel_width, self.panel_height = float(panel_width), float(panel_height)
        self.gap, self.padding = float(gap), float(padding)
        self.background = _safe_color(background)
        self.panels: list[Canvas] = []

    def add_panel(
        self, title: str = "", xmin: float = -5.0, xmax: float = 5.0, ymin: float = -4.0,
        ymax: float = 4.0, padding: float = 20.0, equal_aspect: bool = True,
    ) -> Canvas:
        if len(self.panels) >= self.cols * self.rows:
            raise ValueError("MultiPanel capacity exceeded")
        c = Canvas(
            width=self.panel_width, height=self.panel_height, xmin=xmin, xmax=xmax,
            ymin=ymin, ymax=ymax, padding=padding, title=title, background="none",
            equal_aspect=equal_aspect,
        )
        self.panels.append(c)
        return c

    def to_svg(self) -> str:
        total_w = self.padding * 2 + self.cols * self.panel_width + (self.cols - 1) * self.gap
        total_h = self.padding * 2 + self.rows * self.panel_height + (self.rows - 1) * self.gap
        if total_w > MAX_CANVAS_DIM or total_h > MAX_CANVAS_DIM:
            raise ValueError("MultiPanel total dimensions exceed limit")
        w, h = _fmt(total_w), _fmt(total_h)
        parts = [f'<rect x="0" y="0" width="{w}" height="{h}" fill="{self.background}"/>'] if self.background != "none" else []
        for idx, p in enumerate(self.panels):
            ox = self.padding + (idx % self.cols) * (self.panel_width + self.gap)
            oy = self.padding + (idx // self.cols) * (self.panel_height + self.gap)
            inner = "\n    ".join(p._inner_svg_elements())
            parts.append(f'<g transform="translate({_fmt(ox)},{_fmt(oy)})">\n    {inner}\n  </g>')
        svg = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}">\n  ' + "\n  ".join(parts) + "\n</svg>"
        if len(svg.encode("utf-8")) > MAX_SVG_BYTES:
            raise ValueError(f"Generated MultiPanel SVG exceeds {MAX_SVG_BYTES} bytes")
        return svg
