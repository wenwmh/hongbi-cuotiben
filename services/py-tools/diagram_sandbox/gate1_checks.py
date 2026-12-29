"""Bounded, deterministic Gate 1 static checks for sanitized SVGs."""

from __future__ import annotations

import hashlib
import math
import re
import unicodedata
from typing import Any
import xml.etree.ElementTree as ET

from diagram_sandbox.gate1_geom import (
    PaintState,
    collect_visible_text,
    extract_path_subpaths,
    has_visible_fill,
    has_visible_stroke,
    inherit_paint,
    is_paint_visible,
    parse_points,
    pfloat,
    segs_have_fill_area,
)
from diagram_sandbox.hb_geom import boxes_overlap_area, estimate_text_box, point_to_seg_dist
from diagram_sandbox.svg_sanitize import SVGSanitizeError, _TRANSLATE_ONLY_RE, local_tag, parse_svg_xml, parse_viewbox, sanitize_svg

GATE1_POLICY_VERSION = "gate1-v3"
MAX_GATE1_TEXT_NODES = 120
MAX_GATE1_SEGMENTS = 1500
MAX_GATE1_COMPARISONS = 5000
MAX_GATE1_COLLISION_DETAILS = 16
MAX_GATE1_DIAG_BYTES = 4096

_RAW_LATEX_RE = re.compile(r"\\[A-Za-z]+|[_^]\{|[A-Za-z0-9]\s*[\^_]\s*[A-Za-z0-9{]|\$[^$]+\$")


def _is_background_rect(el: ET.Element, vx: float, vy: float, vw: float, vh: float, ox: float, oy: float) -> bool:
    rx, ry = pfloat(el.attrib.get("x"), 0.0) + ox, pfloat(el.attrib.get("y"), 0.0) + oy
    rw, rh = pfloat(el.attrib.get("width"), 0.0), pfloat(el.attrib.get("height"), 0.0)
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


def _check_diagram_labels(
    found: list[str], required: list[str], allowed: list[str], panels: list[str],
    blocking: list[str], warnings: list[str],
) -> None:
    """OCR hypotheses are reviewed visually. Signed expected_labels stay strict."""
    def normalize(s: str) -> str:
        return unicodedata.normalize("NFKC", s.strip())

    printed = {normalize(s) for s in required}
    pool = printed | {normalize(s) for s in allowed + panels}
    texts = [normalize(s) for s in found]
    missing = [s for s in sorted(printed) if not _token_present(s, texts, exact_panel=True)]
    extra: set[str] = set()
    sequences: dict[str, set[int]] = {}
    for text in texts:
        if text in printed:
            continue
        for match in re.finditer(r"(?<![A-Za-z0-9])([A-Za-z]{1,8})[\s_-]?([0-9]{1,8})(?![A-Za-z0-9])", text):
            prefix, index = match.groups()
            if match.group() not in printed:
                sequences.setdefault(prefix, set()).add(int(index))
        if text in pool:
            continue
        if re.fullmatch(r"(?:图\s*)?[+-]?[0-9]+(?:\.[0-9]+)?°?", text):
            extra.add(text)
        tokens = re.findall(r"(?<![A-Za-z0-9])[A-Za-z][0-9]*[′']*(?![A-Za-z0-9])", text)
        extra.update(s for s in tokens if s not in pool)
    for prefix, nums in sequences.items():
        if any(n + 1 in nums and n + 2 in nums for n in nums):
            blocking.append(f"invented_label_sequence:{prefix}")
    differences = [f"missing_label:{s}" for s in missing] + [f"unexpected_label:{s}" for s in sorted(extra)]
    (blocking if len(differences) > 2 else warnings).extend(differences)


def run_gate1_checks(
    svg: str,
    *,
    expected_labels: list[str] | None = None,
    required_diagram_labels: list[str] | None = None,
    allowed_labels: list[str] | None = None,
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
        bounds[0], bounds[1] = min(bounds[0], x), min(bounds[1], y)
        bounds[2], bounds[3] = max(bounds[2], x), max(bounds[3], y)

    def _add_seg(x1: float, y1: float, x2: float, y2: float) -> None:
        if len(segments) >= MAX_GATE1_SEGMENTS:
            if "gate1_budget_exceeded:segments" not in budget_errors:
                budget_errors.append("gate1_budget_exceeded:segments")
            return
        segments.append((x1, y1, x2, y2))

    def _walk(el: ET.Element, ox: float, oy: float, parent_paint: PaintState) -> None:
        nonlocal vis_geom
        tag = local_tag(el.tag)
        paint = inherit_paint(el, parent_paint)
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
            x1, y1 = pfloat(el.attrib.get("x1")) + tx, pfloat(el.attrib.get("y1")) + ty
            x2, y2 = pfloat(el.attrib.get("x2")) + tx, pfloat(el.attrib.get("y2")) + ty
            seg_len = math.hypot(x2 - x1, y2 - y1)
            if seg_len > 0.1 and has_visible_stroke(paint):
                vis_geom += 1
                _expand(x1, y1)
                _expand(x2, y2)
                if seg_len >= 18.0:
                    _add_seg(x1, y1, x2, y2)
        elif tag in ("polygon", "polyline"):
            pts = parse_points(el.attrib.get("points", ""), tx, ty)
            if len(pts) >= 2:
                n = len(pts)
                edge_segs = [(pts[i][0], pts[i][1], pts[(i + 1) % n][0], pts[(i + 1) % n][1]) for i in range(n - 1 if tag == "polyline" else n)]
                nz_segs = [s for s in edge_segs if math.hypot(s[2] - s[0], s[3] - s[1]) > 0.1]
                if nz_segs and (has_visible_stroke(paint) or (has_visible_fill(paint) and segs_have_fill_area(nz_segs))):
                    vis_geom += 1
                    for px, py in pts:
                        _expand(px, py)
                    for x1, y1, x2, y2 in nz_segs:
                        if math.hypot(x2 - x1, y2 - y1) >= 18.0:
                            _add_seg(x1, y1, x2, y2)
        elif tag == "path":
            subpaths = extract_path_subpaths(el.attrib.get("d", ""), tx, ty)
            vis_subpaths = [
                sp for sp in subpaths
                if sp and (has_visible_stroke(paint) or (has_visible_fill(paint) and segs_have_fill_area(sp)))
            ]
            if vis_subpaths:
                vis_geom += 1
                for sp in vis_subpaths:
                    for x1, y1, x2, y2 in sp:
                        _expand(x1, y1)
                        _expand(x2, y2)
                        if math.hypot(x2 - x1, y2 - y1) >= 10.0:
                            _add_seg(x1, y1, x2, y2)
        elif tag == "circle":
            r = pfloat(el.attrib.get("r"))
            if r > 0.1 and is_paint_visible(paint):
                vis_geom += 1
                cx, cy = pfloat(el.attrib.get("cx")) + tx, pfloat(el.attrib.get("cy")) + ty
                _expand(cx - r, cy - r)
                _expand(cx + r, cy + r)
        elif tag == "ellipse":
            rx, ry = pfloat(el.attrib.get("rx")), pfloat(el.attrib.get("ry"))
            if rx > 0.1 and ry > 0.1 and is_paint_visible(paint):
                vis_geom += 1
                cx, cy = pfloat(el.attrib.get("cx")) + tx, pfloat(el.attrib.get("cy")) + ty
                _expand(cx - rx, cy - ry)
                _expand(cx + rx, cy + ry)
        elif tag == "rect":
            rw, rh = pfloat(el.attrib.get("width")), pfloat(el.attrib.get("height"))
            if rw > 0.1 and rh > 0.1 and is_paint_visible(paint):
                vis_geom += 1
                rx, ry = pfloat(el.attrib.get("x")) + tx, pfloat(el.attrib.get("y")) + ty
                _expand(rx, ry)
                _expand(rx + rw, ry + rh)
        elif tag == "text":
            raw_txt = "".join(el.itertext()).strip()
            if raw_txt and _RAW_LATEX_RE.search(raw_txt):
                raise SVGSanitizeError(f"Raw LaTeX leaked into SVG text: {raw_txt!r}")
            txt = collect_visible_text(el, paint).strip()
            if txt:
                if len(text_items) >= MAX_GATE1_TEXT_NODES:
                    if "gate1_budget_exceeded:text_nodes" not in budget_errors:
                        budget_errors.append("gate1_budget_exceeded:text_nodes")
                    return
                x, y = pfloat(el.attrib.get("x")) + tx, pfloat(el.attrib.get("y")) + ty
                fsize = max(6.0, pfloat(el.attrib.get("font-size"), 14.0))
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

    _walk(root, 0.0, 0.0, PaintState())
    found_texts = [t for t, _, _ in text_items]
    blocking_errors: list[str] = list(budget_errors)
    warnings: list[str] = []

    if vis_geom == 0:
        blocking_errors.append("empty_geometry")

    content_bounds = [round(v, 2) for v in bounds] if math.isfinite(bounds[0]) else None
    if content_bounds is not None:
        tol = 4.0
        if content_bounds[0] < vx - tol or content_bounds[1] < vy - tol or content_bounds[2] > vx + vw + tol or content_bounds[3] > vy + vh + tol:
            blocking_errors.append("out_of_viewbox")

    missing_labels = [lbl for lbl in (expected_labels or []) if not _token_present(lbl, found_texts)]
    blocking_errors.extend(f"missing_label:{lbl}" for lbl in missing_labels)
    missing_panels = [pnl for pnl in (expected_panels or []) if not _token_present(pnl, found_texts, exact_panel=True)]
    blocking_errors.extend(f"missing_panel:{pnl}" for pnl in missing_panels)
    if required_diagram_labels or allowed_labels is not None:
        _check_diagram_labels(found_texts, required_diagram_labels or [], allowed_labels or [],
                              expected_panels or [], blocking_errors, warnings)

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

    return {
        "passed": len(blocking_errors) == 0,
        "blocking_errors": _bound_diag_list(blocking_errors),
        "warnings": _bound_diag_list(warnings),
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
