"""Bounded, deterministic Gate 1 static checks for sanitized SVGs.

Fixes R2-P0-01, R2-P1-01, and R3-P1-02:
- Hard computation & diagnostic caps: max 120 text nodes, max 1500 segments,
  max 5000 comparisons, max 16 collision details, max 4096 diagnostic bytes.
- Full inherited paint state (opacity, fill, fill-opacity, stroke, stroke-opacity,
  stroke-width) applied to BOTH geometry and <text> labels so invisible labels or
  `<g fill="none"><circle .../></g>` cannot pass Gate 1.
- Excludes zero-length paths, zero-radius/zero-area primitives, and background rects.
- Subdivides quadratic (Q/q) and cubic (C/c) Bezier curves into true curve segments
  and rejects incomplete path command parameter groups with SVGSanitizeError.
- Exact boundary matching for labels & panels (`图1` never matches `图10`).
"""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import math
import re
from typing import Any
import xml.etree.ElementTree as ET

from diagram_sandbox.hb_geom import boxes_overlap_area, estimate_text_box, point_to_seg_dist
from diagram_sandbox.svg_sanitize import SVGSanitizeError, _TRANSLATE_ONLY_RE, local_tag, parse_svg_xml, parse_viewbox, sanitize_svg

GATE1_POLICY_VERSION = "gate1-v3"
MAX_GATE1_TEXT_NODES = 120
MAX_GATE1_SEGMENTS = 1500
MAX_GATE1_COMPARISONS = 5000
MAX_GATE1_COLLISION_DETAILS = 16
MAX_GATE1_DIAG_BYTES = 4096
_BEZIER_STEPS = 8

_RAW_LATEX_RE = re.compile(
    r"\\[A-Za-z]+|[_^]\{|[A-Za-z0-9]\s*[\^_]\s*[A-Za-z0-9{]|\$[^$]+\$"
)
_PATH_TOKEN_RE = re.compile(r"[MmLlHhVvCcQqZz]|[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?")


@dataclass(frozen=True)
class _PaintState:
    opacity: float = 1.0
    fill: str = "black"
    fill_opacity: float = 1.0
    stroke: str = "none"
    stroke_opacity: float = 1.0
    stroke_width: float = 1.0


def _pfloat(val: str | None, default: float = 0.0) -> float:
    if val is None:
        return default
    try:
        num = float(val)
        return num if math.isfinite(num) else default
    except ValueError:
        return default


def _inherit_paint(el: ET.Element, parent: _PaintState) -> _PaintState:
    return _PaintState(
        opacity=parent.opacity * _pfloat(el.attrib.get("opacity"), 1.0),
        fill=el.attrib.get("fill", parent.fill).strip().lower(),
        fill_opacity=_pfloat(el.attrib.get("fill-opacity"), parent.fill_opacity),
        stroke=el.attrib.get("stroke", parent.stroke).strip().lower(),
        stroke_opacity=_pfloat(el.attrib.get("stroke-opacity"), parent.stroke_opacity),
        stroke_width=_pfloat(el.attrib.get("stroke-width"), parent.stroke_width),
    )


def _is_paint_visible(paint: _PaintState) -> bool:
    if paint.opacity <= 0.01:
        return False
    has_fill = paint.fill not in ("", "none", "transparent") and (paint.fill_opacity * paint.opacity) > 0.01
    has_stroke = (
        paint.stroke not in ("", "none", "transparent")
        and paint.stroke_width > 0.01
        and (paint.stroke_opacity * paint.opacity) > 0.01
    )
    return has_fill or has_stroke


def _parse_points(pts_str: str, ox: float, oy: float) -> list[tuple[float, float]]:
    out: list[tuple[float, float]] = []
    for tok in pts_str.strip().split():
        parts = tok.split(",")
        if len(parts) == 2:
            out.append((_pfloat(parts[0]) + ox, _pfloat(parts[1]) + oy))
    return out


def _append_nonzero(segs: list[tuple[float, float, float, float]], x1: float, y1: float, x2: float, y2: float) -> None:
    if math.hypot(x2 - x1, y2 - y1) > 0.1:
        segs.append((x1, y1, x2, y2))


def _extract_path_segments(d_str: str, ox: float, oy: float) -> list[tuple[float, float, float, float]]:
    """Parse M/m/L/l/H/h/V/v/C/c/Q/q/Z/z into non-zero absolute segments (with Bezier subdivision)."""
    tokens = _PATH_TOKEN_RE.findall(d_str)
    segs: list[tuple[float, float, float, float]] = []
    cx = cy = sx = sy = 0.0
    cmd = ""
    i = 0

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
            _append_nonzero(segs, cx + ox, cy + oy, sx + ox, sy + oy)
            cx, cy = sx, sy
            cmd = ""
        elif cmd in ("M", "m"):
            x, y = _take(2)
            nx, ny = (cx + x, cy + y) if cmd == "m" else (x, y)
            sx, sy = nx, ny
            cx, cy = nx, ny
            cmd = "L" if cmd == "M" else "l"
        elif cmd in ("L", "l"):
            x, y = _take(2)
            nx, ny = (cx + x, cy + y) if cmd == "l" else (x, y)
            _append_nonzero(segs, cx + ox, cy + oy, nx + ox, ny + oy)
            cx, cy = nx, ny
        elif cmd in ("H", "h"):
            (x,) = _take(1)
            nx = cx + x if cmd == "h" else x
            _append_nonzero(segs, cx + ox, cy + oy, nx + ox, cy + oy)
            cx = nx
        elif cmd in ("V", "v"):
            (y,) = _take(1)
            ny = cy + y if cmd == "v" else y
            _append_nonzero(segs, cx + ox, cy + oy, cx + ox, ny + oy)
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
                _append_nonzero(segs, px + ox, py + oy, nx + ox, ny + oy)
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
                _append_nonzero(segs, px + ox, py + oy, nx + ox, ny + oy)
                px, py = nx, ny
            cx, cy = x3, y3
        else:
            raise SVGSanitizeError(f"Disallowed path command: {cmd!r}")

        # Consume repeated implicit arguments or stop at next command
        if cmd and i < len(tokens) and not _is_num(i):
            cmd = ""
    return segs


def _is_background_rect(el: ET.Element, vx: float, vy: float, vw: float, vh: float, ox: float, oy: float) -> bool:
    rx, ry = _pfloat(el.attrib.get("x"), 0.0) + ox, _pfloat(el.attrib.get("y"), 0.0) + oy
    rw, rh = _pfloat(el.attrib.get("width"), 0.0), _pfloat(el.attrib.get("height"), 0.0)
    stroke = el.attrib.get("stroke", "none").strip().lower()
    return stroke in ("", "none") and abs(rx - vx) <= 1.0 and abs(ry - vy) <= 1.0 and abs(rw - vw) <= 1.0 and abs(rh - vh) <= 1.0


def _token_present(expected: str, found_texts: list[str], *, exact_panel: bool = False) -> bool:
    needle = expected.strip()
    if not needle:
        return True
    if any(needle == t for t in found_texts):
        return True
    if exact_panel:
        pat = re.compile(rf"(?<![A-Za-z0-9\u4e00-\u9fff]){re.escape(needle)}(?![A-Za-z0-9\u4e00-\u9fff])")
        return any(pat.search(t) is not None for t in found_texts)
    if len(needle) == 1 and needle.isascii() and needle.isalpha():
        pat = re.compile(rf"(?<![A-Za-z]){re.escape(needle)}(?![A-Za-z])")
        return any(pat.search(t) is not None for t in found_texts)
    pat = re.compile(rf"(?<![A-Za-z0-9]){re.escape(needle)}(?![A-Za-z0-9])")
    return any(pat.search(t) is not None for t in found_texts)


def _bound_diag_list(items: list[str], max_bytes: int = MAX_GATE1_DIAG_BYTES) -> list[str]:
    out: list[str] = []
    used = 0
    for s in items:
        s_clean = s[:120]
        b = len(s_clean.encode("utf-8"))
        if used + b > max_bytes:
            out.append("diagnostics_truncated")
            break
        out.append(s_clean)
        used += b
    return out


def run_gate1_checks(
    svg: str,
    *,
    expected_labels: list[str] | None = None,
    expected_panels: list[str] | None = None,
    missing_glyphs: list[str] | None = None,
) -> dict[str, Any]:
    """Run strictly bounded deterministic Gate 1 static checks on an SVG string."""
    sanitized = sanitize_svg(svg)
    raw_bytes = sanitized.encode("utf-8")
    b_len = len(raw_bytes)
    sha256 = hashlib.sha256(raw_bytes).hexdigest()
    root = parse_svg_xml(sanitized)
    vx, vy, vw, vh = parse_viewbox(root.attrib.get("viewBox", ""))

    vis_geom = 0
    text_items: list[tuple[str, tuple[float, float, float, float], float]] = []
    segments: list[tuple[float, float, float, float]] = []
    bounds = [math.inf, math.inf, -math.inf, -math.inf]
    budget_errors: list[str] = []

    def _expand(x: float, y: float) -> None:
        bounds[0] = min(bounds[0], x)
        bounds[1] = min(bounds[1], y)
        bounds[2] = max(bounds[2], x)
        bounds[3] = max(bounds[3], y)

    def _add_seg(x1: float, y1: float, x2: float, y2: float) -> None:
        if len(segments) >= MAX_GATE1_SEGMENTS:
            if "gate1_budget_exceeded:segments" not in budget_errors:
                budget_errors.append("gate1_budget_exceeded:segments")
            return
        segments.append((x1, y1, x2, y2))

    def _walk(el: ET.Element, ox: float, oy: float, parent_paint: _PaintState) -> None:
        nonlocal vis_geom
        tag = local_tag(el.tag)
        paint = _inherit_paint(el, parent_paint)
        if paint.opacity <= 0.01:
            return
        tx, ty = ox, oy
        tr = el.attrib.get("transform", "")
        if tr:
            m = _TRANSLATE_ONLY_RE.fullmatch(tr)
            if m:
                tx += float(m.group(1))
                ty += float(m.group(2)) if m.group(2) is not None else 0.0

        if tag == "rect" and _is_background_rect(el, vx, vy, vw, vh, tx, ty):
            return

        if tag == "line":
            x1, y1 = _pfloat(el.attrib.get("x1")) + tx, _pfloat(el.attrib.get("y1")) + ty
            x2, y2 = _pfloat(el.attrib.get("x2")) + tx, _pfloat(el.attrib.get("y2")) + ty
            seg_len = math.hypot(x2 - x1, y2 - y1)
            if seg_len > 0.1 and paint.stroke not in ("", "none", "transparent") and paint.stroke_width > 0.01 and (paint.stroke_opacity * paint.opacity) > 0.01:
                vis_geom += 1
                _expand(x1, y1)
                _expand(x2, y2)
                if seg_len >= 18.0:
                    _add_seg(x1, y1, x2, y2)
        elif tag in ("polygon", "polyline"):
            pts = _parse_points(el.attrib.get("points", ""), tx, ty)
            if len(pts) >= 2 and _is_paint_visible(paint):
                n = len(pts)
                edge_segs = [(pts[i], pts[(i + 1) % n]) for i in range(n - 1 if tag == "polyline" else n)]
                if any(math.hypot(b[0] - a[0], b[1] - a[1]) > 0.1 for a, b in edge_segs):
                    vis_geom += 1
                    for px, py in pts:
                        _expand(px, py)
                    for a, b in edge_segs:
                        if math.hypot(b[0] - a[0], b[1] - a[1]) >= 18.0:
                            _add_seg(a[0], a[1], b[0], b[1])
        elif tag == "path":
            path_segs = _extract_path_segments(el.attrib.get("d", ""), tx, ty)
            if path_segs and _is_paint_visible(paint):
                vis_geom += 1
                for x1, y1, x2, y2 in path_segs:
                    _expand(x1, y1)
                    _expand(x2, y2)
                    if math.hypot(x2 - x1, y2 - y1) >= 10.0:
                        _add_seg(x1, y1, x2, y2)
        elif tag == "circle":
            r = _pfloat(el.attrib.get("r"))
            if r > 0.1 and _is_paint_visible(paint):
                vis_geom += 1
                cx, cy = _pfloat(el.attrib.get("cx")) + tx, _pfloat(el.attrib.get("cy")) + ty
                _expand(cx - r, cy - r)
                _expand(cx + r, cy + r)
        elif tag == "ellipse":
            rx, ry = _pfloat(el.attrib.get("rx")), _pfloat(el.attrib.get("ry"))
            if rx > 0.1 and ry > 0.1 and _is_paint_visible(paint):
                vis_geom += 1
                cx, cy = _pfloat(el.attrib.get("cx")) + tx, _pfloat(el.attrib.get("cy")) + ty
                _expand(cx - rx, cy - ry)
                _expand(cx + rx, cy + ry)
        elif tag == "rect":
            rw, rh = _pfloat(el.attrib.get("width")), _pfloat(el.attrib.get("height"))
            if rw > 0.1 and rh > 0.1 and _is_paint_visible(paint):
                vis_geom += 1
                rx, ry = _pfloat(el.attrib.get("x")) + tx, _pfloat(el.attrib.get("y")) + ty
                _expand(rx, ry)
                _expand(rx + rw, ry + rh)
        elif tag == "text":
            txt = "".join(el.itertext()).strip()
            if txt:
                if _RAW_LATEX_RE.search(txt):
                    raise SVGSanitizeError(f"Raw LaTeX leaked into SVG text: {txt!r}")
                # R3-P1-02: Invisible text cannot satisfy expected_labels / expected_panels
                if not _is_paint_visible(paint):
                    return
                if len(text_items) >= MAX_GATE1_TEXT_NODES:
                    if "gate1_budget_exceeded:text_nodes" not in budget_errors:
                        budget_errors.append("gate1_budget_exceeded:text_nodes")
                    return
                x, y = _pfloat(el.attrib.get("x")) + tx, _pfloat(el.attrib.get("y")) + ty
                fsize = max(6.0, _pfloat(el.attrib.get("font-size"), 14.0))
                box = estimate_text_box(x, y, txt, fsize, el.attrib.get("text-anchor", "start"))
                _expand(box[0], box[1])
                _expand(box[2], box[3])
                text_items.append((txt, box, fsize))
            return
        elif tag == "tspan":
            txt = "".join(el.itertext()).strip()
            if txt and _RAW_LATEX_RE.search(txt):
                raise SVGSanitizeError(f"Raw LaTeX leaked into SVG text: {txt!r}")

        for child in el:
            _walk(child, tx, ty, paint)

    _walk(root, 0.0, 0.0, _PaintState())
    found_texts = [t for t, _, _ in text_items]
    blocking_errors: list[str] = list(budget_errors)
    warnings: list[str] = []

    if vis_geom == 0:
        blocking_errors.append("empty_geometry")

    content_bounds = [round(v, 2) for v in bounds] if math.isfinite(bounds[0]) else None
    if content_bounds is not None:
        tol = 4.0
        if (
            content_bounds[0] < vx - tol or content_bounds[1] < vy - tol
            or content_bounds[2] > vx + vw + tol or content_bounds[3] > vy + vh + tol
        ):
            blocking_errors.append("out_of_viewbox")

    missing_labels = [lbl for lbl in (expected_labels or []) if not _token_present(lbl, found_texts)]
    for lbl in missing_labels:
        blocking_errors.append(f"missing_label:{lbl}")

    missing_panels = [pnl for pnl in (expected_panels or []) if not _token_present(pnl, found_texts, exact_panel=True)]
    for pnl in missing_panels:
        blocking_errors.append(f"missing_panel:{pnl}")

    mg = list(missing_glyphs or [])
    if mg:
        blocking_errors.append("missing_glyphs:" + "".join(mg))

    collisions: list[str] = []
    total_collisions = 0
    comparisons = 0
    budget_hit = False

    for i in range(len(text_items)):
        if budget_hit:
            break
        t1, b1, _ = text_items[i]
        for j in range(i + 1, len(text_items)):
            comparisons += 1
            if comparisons > MAX_GATE1_COMPARISONS:
                budget_hit = True
                blocking_errors.append("gate1_budget_exceeded:comparisons")
                break
            t2, b2, _ = text_items[j]
            if boxes_overlap_area(b1, b2) > 4.0:
                total_collisions += 1
                if len(collisions) < MAX_GATE1_COLLISION_DETAILS:
                    collisions.append(f"text_overlap:{t1[:24]}|{t2[:24]}")

    for txt, box, fsize in text_items:
        if budget_hit:
            break
        bcx, bcy = (box[0] + box[2]) * 0.5, (box[1] + box[3]) * 0.5
        threshold = max(3.5, fsize * 0.28)
        for x1, y1, x2, y2 in segments:
            comparisons += 1
            if comparisons > MAX_GATE1_COMPARISONS:
                budget_hit = True
                blocking_errors.append("gate1_budget_exceeded:comparisons")
                break
            if point_to_seg_dist(bcx, bcy, x1, y1, x2, y2) < threshold:
                total_collisions += 1
                if len(collisions) < MAX_GATE1_COLLISION_DETAILS:
                    collisions.append(f"text_segment_collision:{txt[:24]}")
                break

    if total_collisions > MAX_GATE1_COLLISION_DETAILS:
        collisions.append(f"collisions_truncated:{total_collisions}")
    blocking_errors.extend(collisions)

    blocking_errors = _bound_diag_list(blocking_errors)
    warnings = _bound_diag_list(warnings)
    return {
        "passed": len(blocking_errors) == 0,
        "blocking_errors": blocking_errors,
        "warnings": warnings,
        "missing_labels": missing_labels,
        "missing_panels": missing_panels,
        "visible_geometry_count": vis_geom,
        "content_bounds": content_bounds,
        "text_collisions": collisions,
        "collision_count": total_collisions,
        "missing_glyphs": mg,
        "sanitized_sha256": sha256,
        "bytes": b_len,
        "found_texts": found_texts[:MAX_GATE1_TEXT_NODES],
        "policy_version": GATE1_POLICY_VERSION,
    }


def check_three_tier_compat(svg: str) -> dict[str, Any]:
    """Run unified strict sanitizer and Gate 1 checks."""
    return run_gate1_checks(svg)
