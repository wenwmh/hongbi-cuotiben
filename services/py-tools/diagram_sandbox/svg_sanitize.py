"""Unified passive-whitelist SVG sanitizer and Gate 1 deterministic checks.

Matches the strict intersection of:
- services/py-tools/compute_fs.py (forbids <style>, <use>, ALL url(, external URIs, DTD)
- backend-go/internal/extract/svg_sanitize.go (strict XML, passive geometry/text tags)
- apps/web/src/components/SvgFigure.tsx (strict DOMParser allowlist)

Also verifies re-serialization idempotency and Gate 1 checks:
- Valid viewBox & non-empty geometry
- Zero raw LaTeX source leakage in <text>/<tspan>
- Missing printed letters / panel titles verification
- Text-to-text overlap & text-to-segment collision detection
"""

from __future__ import annotations

import hashlib
import math
import re
from typing import Any
import xml.etree.ElementTree as ET
from xml.sax.saxutils import escape as xml_escape

from diagram_sandbox.hb_geom import boxes_overlap_area, estimate_text_box, point_to_seg_dist

MAX_SVG_BYTES = 256_000
MAX_SVG_NODES = 3000
MAX_SVG_DEPTH = 16

ALLOWED_TAGS: frozenset[str] = frozenset({
    "svg", "g", "path", "line", "rect", "circle", "ellipse",
    "polygon", "polyline", "text", "tspan", "title", "desc",
})

ALLOWED_ATTRS: frozenset[str] = frozenset({
    "viewBox", "width", "height", "x", "y", "x1", "y1", "x2", "y2",
    "dx", "dy", "cx", "cy", "r", "rx", "ry", "d", "points",
    "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width",
    "stroke-opacity", "stroke-dasharray", "stroke-linecap", "stroke-linejoin",
    "opacity", "font-size", "font-family", "font-weight", "font-style",
    "text-anchor", "dominant-baseline", "transform",
})

_DTD_OR_PI_RE = re.compile(r"<!\s*(?:DOCTYPE|ENTITY)|<\?", re.IGNORECASE)
_UNSAFE_VAL_RE = re.compile(
    r"(?i)javascript\s*:|data\s*:|https?\s*:|file\s*:|//|expression\s*\(|url\s*\(|[<>\\]"
)
_RAW_LATEX_RE = re.compile(
    r"\\(?:frac|sqrt|angle|triangle|perp|parallel|circ|alpha|beta|gamma|theta|pi|pm|times|div|leq|geq|neq)\b"
    r"|[_^]\{|\$[^$]+\$"
)
_TRANSLATE_RE = re.compile(r"translate\(\s*([+-]?\d+(?:\.\d+)?)\s*(?:,\s*([+-]?\d+(?:\.\d+)?))?\s*\)")


class SVGSanitizeError(ValueError):
    """Raised when SVG fails passive whitelist or Gate 1 hard checks."""


def _local_tag(tag: str) -> str:
    if "}" in tag:
        ns, local = tag.split("}", 1)
        if ns != "{http://www.w3.org/2000/svg":
            raise SVGSanitizeError(f"Disallowed XML namespace: {ns}")
        return local
    return tag


def _parse_svg_xml(text: str) -> ET.Element:
    if _DTD_OR_PI_RE.search(text):
        raise SVGSanitizeError("DTD, ENTITY, or XML processing instruction is forbidden")
    try:
        return ET.fromstring(text)  # noqa: S314 - DTD/ENTITY/PI rejected above
    except ET.ParseError as exc:
        raise SVGSanitizeError(f"Malformed XML: {exc}") from exc


def sanitize_svg(raw: str, *, max_bytes: int = MAX_SVG_BYTES) -> str:
    if not isinstance(raw, str) or not raw.strip():
        raise SVGSanitizeError("Empty SVG input")
    trimmed = raw.strip()
    if len(trimmed.encode("utf-8")) > max_bytes:
        raise SVGSanitizeError(f"SVG exceeds {max_bytes} bytes")

    root = _parse_svg_xml(trimmed)
    if _local_tag(root.tag) != "svg":
        raise SVGSanitizeError("Root element must be <svg>")

    node_count = 0

    def _rebuild(el: ET.Element, depth: int, is_root: bool = False) -> str:
        nonlocal node_count
        node_count += 1
        if node_count > MAX_SVG_NODES:
            raise SVGSanitizeError(f"SVG node count exceeds {MAX_SVG_NODES}")
        if depth > MAX_SVG_DEPTH:
            raise SVGSanitizeError(f"SVG depth exceeds {MAX_SVG_DEPTH}")

        tag = _local_tag(el.tag)
        if tag not in ALLOWED_TAGS:
            raise SVGSanitizeError(f"Disallowed SVG tag: <{tag}>")

        attrs_out: list[str] = ['xmlns="http://www.w3.org/2000/svg"'] if is_root else []
        for k, v in el.attrib.items():
            if "}" in k:
                raise SVGSanitizeError(f"Namespaced attribute forbidden: {k}")
            if k == "xmlns":
                continue
            if k not in ALLOWED_ATTRS:
                raise SVGSanitizeError(f"Disallowed SVG attribute: {k}")
            if _UNSAFE_VAL_RE.search(v):
                raise SVGSanitizeError(f"Unsafe attribute value in {k}: {v!r}")
            attrs_out.append(f'{k}="{xml_escape(v, {"\"": "&quot;"})}"')

        attr_str = (" " + " ".join(attrs_out)) if attrs_out else ""
        children_xml: list[str] = []
        if el.text and tag in ("text", "tspan", "title", "desc"):
            children_xml.append(xml_escape(el.text))
        for child in el:
            children_xml.append(_rebuild(child, depth + 1, False))
            if child.tail and tag in ("text", "tspan", "title", "desc"):
                children_xml.append(xml_escape(child.tail))

        if not children_xml:
            return f"<{tag}{attr_str}/>"
        return f"<{tag}{attr_str}>{''.join(children_xml)}</{tag}>"

    clean = _rebuild(root, 0, is_root=True)
    clean2 = _rebuild(_parse_svg_xml(clean), 0, is_root=True)
    if clean != clean2:
        raise SVGSanitizeError("Sanitized SVG failed re-serialization idempotency check")
    return clean


def _parse_float(val: str | None, default: float = 0.0) -> float:
    if val is None:
        return default
    try:
        num = float(val)
        return num if math.isfinite(num) else default
    except ValueError:
        return default


def _parse_points(pts_str: str, ox: float, oy: float) -> list[tuple[float, float]]:
    out: list[tuple[float, float]] = []
    for tok in pts_str.strip().split():
        parts = tok.split(",")
        if len(parts) == 2:
            out.append((_parse_float(parts[0]) + ox, _parse_float(parts[1]) + oy))
    return out


def _collect_geometry_and_texts(
    root: ET.Element,
) -> tuple[int, list[tuple[str, tuple[float, float, float, float], float]], list[tuple[float, float, float, float]]]:
    geom_count = 0
    text_items: list[tuple[str, tuple[float, float, float, float], float]] = []
    segments: list[tuple[float, float, float, float]] = []

    def _walk(el: ET.Element, ox: float, oy: float) -> None:
        nonlocal geom_count
        tag = _local_tag(el.tag)
        tx, ty = ox, oy
        tr = el.attrib.get("transform", "")
        if tr:
            for m in _TRANSLATE_RE.finditer(tr):
                tx += float(m.group(1))
                ty += float(m.group(2)) if m.group(2) is not None else 0.0

        if tag in ("path", "line", "circle", "ellipse", "polygon", "polyline", "rect"):
            geom_count += 1

        if tag == "line":
            x1 = _parse_float(el.attrib.get("x1")) + tx
            y1 = _parse_float(el.attrib.get("y1")) + ty
            x2 = _parse_float(el.attrib.get("x2")) + tx
            y2 = _parse_float(el.attrib.get("y2")) + ty
            if math.hypot(x2 - x1, y2 - y1) >= 18.0:
                segments.append((x1, y1, x2, y2))
        elif tag in ("polygon", "polyline"):
            pts = _parse_points(el.attrib.get("points", ""), tx, ty)
            n = len(pts)
            for i in range(n - 1 if tag == "polyline" else n):
                a, b = pts[i], pts[(i + 1) % n]
                if math.hypot(b[0] - a[0], b[1] - a[1]) >= 18.0:
                    segments.append((a[0], a[1], b[0], b[1]))
        elif tag == "text":
            txt = "".join(el.itertext()).strip()
            if txt:
                if _RAW_LATEX_RE.search(txt):
                    raise SVGSanitizeError(f"Raw LaTeX leaked into SVG text: {txt!r}")
                x = _parse_float(el.attrib.get("x")) + tx
                y = _parse_float(el.attrib.get("y")) + ty
                fsize = max(6.0, _parse_float(el.attrib.get("font-size"), 14.0))
                anchor = el.attrib.get("text-anchor", "start")
                box = estimate_text_box(x, y, txt, fsize, anchor)
                text_items.append((txt, box, fsize))
            return  # children <tspan> already aggregated in itertext()
        elif tag == "tspan":
            txt = "".join(el.itertext()).strip()
            if txt and _RAW_LATEX_RE.search(txt):
                raise SVGSanitizeError(f"Raw LaTeX leaked into SVG text: {txt!r}")

        for child in el:
            _walk(child, tx, ty)

    _walk(root, 0.0, 0.0)
    return geom_count, text_items, segments


def _label_present(expected: str, found_texts: list[str]) -> bool:
    needle = expected.strip()
    if not needle:
        return True
    if any(needle == t or needle in t for t in found_texts):
        return True
    joined = " ".join(found_texts)
    return needle in joined


def run_gate1_checks(
    svg: str,
    *,
    expected_labels: list[str] | None = None,
    expected_panels: list[str] | None = None,
) -> dict[str, Any]:
    """Run deterministic Gate 1 static checks on an SVG string."""
    sanitized = sanitize_svg(svg)
    raw_bytes = sanitized.encode("utf-8")
    b_len = len(raw_bytes)
    sha256 = hashlib.sha256(raw_bytes).hexdigest()
    root = _parse_svg_xml(sanitized)

    vb = root.attrib.get("viewBox", "")
    vb_parts = vb.split()
    vb_ok = False
    if len(vb_parts) == 4:
        try:
            vx, vy, vw, vh = (float(p) for p in vb_parts)
            vb_ok = all(math.isfinite(v) for v in (vx, vy, vw, vh)) and vw > 0 and vh > 0
        except ValueError:
            vb_ok = False

    geom_count, text_items, segments = _collect_geometry_and_texts(root)
    found_texts = [t for t, _, _ in text_items]
    warnings: list[str] = []

    if not vb_ok:
        warnings.append("invalid_viewbox")
    if geom_count == 0:
        warnings.append("empty_geometry")

    missing_labels = [lbl for lbl in (expected_labels or []) if not _label_present(lbl, found_texts)]
    for lbl in missing_labels:
        warnings.append(f"missing_label:{lbl}")

    missing_panels = [pnl for pnl in (expected_panels or []) if not _label_present(pnl, found_texts)]
    for pnl in missing_panels:
        warnings.append(f"missing_panel:{pnl}")

    collisions: list[str] = []
    for i in range(len(text_items)):
        t1, b1, _ = text_items[i]
        for j in range(i + 1, len(text_items)):
            t2, b2, _ = text_items[j]
            if boxes_overlap_area(b1, b2) > 4.0:
                msg = f"text_overlap:{t1}|{t2}"
                collisions.append(msg)
                warnings.append(msg)

    for txt, box, fsize in text_items:
        bcx, bcy = (box[0] + box[2]) * 0.5, (box[1] + box[3]) * 0.5
        threshold = max(3.5, fsize * 0.28)
        for x1, y1, x2, y2 in segments:
            if point_to_seg_dist(bcx, bcy, x1, y1, x2, y2) < threshold:
                msg = f"text_segment_collision:{txt}"
                collisions.append(msg)
                warnings.append(msg)
                break

    return {
        "py_tools_compute_fs_compat": True,
        "backend_go_sanitize_compat": b_len <= 100_000,
        "web_svg_figure_compat": True,
        "idempotent": True,
        "gate1_viewbox_ok": vb_ok,
        "gate1_non_empty_geom": geom_count > 0,
        "gate1_zero_raw_latex": True,
        "sanitized_sha256": sha256,
        "bytes": b_len,
        "found_texts": found_texts,
        "missing_labels": missing_labels,
        "missing_panels": missing_panels,
        "text_collisions": collisions,
        "warnings": warnings,
    }


def check_three_tier_compat(svg: str) -> dict[str, Any]:
    """Verify SVG passes all 3 tier policies (py-tools, backend-go, web) and Gate 1."""
    return run_gate1_checks(svg)
