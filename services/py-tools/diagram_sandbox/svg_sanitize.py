"""Unified passive-whitelist SVG sanitizer and Gate 1 deterministic checks.

Strict intersection of py-tools, backend-go/internal/extract/svg_sanitize.go, and web SvgFigure:
- Max 100,000 UTF-8 bytes, max 3000 nodes per pass, max depth 16, zero font-style/style/use/url(.
- Numeric/transform/path command budgets and render pixel budget (`width * height * zoom^2 <= 16 MP`).
- Gate 1: excludes background rect from visible geometry, checks viewBox content bounds,
  token-aware label/panel matching, strict raw LaTeX rejection, text/text & text/geometry collisions.
"""

from __future__ import annotations

import hashlib
import math
import re
from typing import Any
import xml.etree.ElementTree as ET
from xml.sax.saxutils import escape as xml_escape

from diagram_sandbox.hb_geom import boxes_overlap_area, estimate_text_box, point_to_seg_dist

MAX_SVG_BYTES = 100_000
MAX_SVG_NODES = 3000
MAX_SVG_DEPTH = 16
MAX_VIEWBOX_DIM = 2400.0
MAX_RENDER_PIXELS = 16_000_000
MAX_RENDER_DIM = 4800
MAX_PATH_COMMANDS = 2000
MAX_TOTAL_PATH_COMMANDS = 10_000
GATE1_POLICY_VERSION = "gate1-v2"

ALLOWED_TAGS: frozenset[str] = frozenset({
    "svg", "g", "path", "line", "rect", "circle", "ellipse",
    "polygon", "polyline", "text", "tspan", "title", "desc",
})
ALLOWED_ATTRS: frozenset[str] = frozenset({
    "viewBox", "width", "height", "x", "y", "x1", "y1", "x2", "y2",
    "dx", "dy", "cx", "cy", "r", "rx", "ry", "d", "points",
    "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width",
    "stroke-opacity", "stroke-dasharray", "stroke-linecap", "stroke-linejoin",
    "opacity", "font-size", "font-family", "font-weight",
    "text-anchor", "dominant-baseline", "transform",
})

_DTD_OR_PI_RE = re.compile(r"<!\s*(?:DOCTYPE|ENTITY)|<\?", re.IGNORECASE)
_UNSAFE_VAL_RE = re.compile(r"(?i)javascript\s*:|data\s*:|https?\s*:|file\s*:|//|expression\s*\(|url\s*\(|[<>\\]")
_RAW_LATEX_RE = re.compile(r"\\[A-Za-z]+|[_^]\{|[A-Za-z0-9]\^[A-Za-z0-9]|(?<=[A-Za-z0-9])_[A-Za-z0-9]|\$[^$]+\$")
_TRANSLATE_ONLY_RE = re.compile(r"^\s*translate\(\s*([+-]?\d+(?:\.\d+)?)\s*(?:[,\s]\s*([+-]?\d+(?:\.\d+)?))?\s*\)\s*$")
_PATH_CMD_RE = re.compile(r"[MmLlHhVvCcSsQqTtAaZz]")
_NUM_TOKEN_RE = re.compile(r"[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?")
_PX_DIM_RE = re.compile(r"^\s*([+-]?(?:\d+\.?\d*|\.\d+))(?:px)?\s*$")


class SVGSanitizeError(ValueError):
    """Raised when SVG fails passive whitelist, budgets, or Gate 1 hard checks."""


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


def _parse_finite(val: str, name: str, lo: float, hi: float) -> float:
    m = _PX_DIM_RE.fullmatch(val)
    if not m:
        raise SVGSanitizeError(f"Invalid numeric attribute {name}: {val!r}")
    num = float(m.group(1))
    if not math.isfinite(num) or not (lo <= num <= hi):
        raise SVGSanitizeError(f"Attribute {name} out of bounds [{lo}, {hi}]: {val!r}")
    return num


def _parse_viewbox(vb: str) -> tuple[float, float, float, float]:
    parts = vb.strip().split()
    if len(parts) != 4:
        raise SVGSanitizeError(f"Invalid viewBox: {vb!r}")
    vals = [float(p) for p in parts]
    if not all(math.isfinite(v) for v in vals):
        raise SVGSanitizeError(f"Non-finite viewBox: {vb!r}")
    vx, vy, vw, vh = vals
    if not (1.0 <= vw <= MAX_VIEWBOX_DIM and 1.0 <= vh <= MAX_VIEWBOX_DIM):
        raise SVGSanitizeError(f"viewBox dimensions out of bounds (1..{int(MAX_VIEWBOX_DIM)}): {vb!r}")
    if abs(vx) > 10_000 or abs(vy) > 10_000:
        raise SVGSanitizeError(f"viewBox origin out of bounds: {vb!r}")
    return vx, vy, vw, vh


def _validate_attr_value(tag: str, k: str, v: str, total_path_cmds: list[int]) -> None:
    if _UNSAFE_VAL_RE.search(v):
        raise SVGSanitizeError(f"Unsafe attribute value in {k}: {v!r}")
    if k == "transform":
        m = _TRANSLATE_ONLY_RE.fullmatch(v)
        if not m:
            raise SVGSanitizeError(f"Only translate(x,y) transform is allowed: {v!r}")
        tx, ty = float(m.group(1)), float(m.group(2)) if m.group(2) is not None else 0.0
        if not (math.isfinite(tx) and math.isfinite(ty) and abs(tx) <= 10_000 and abs(ty) <= 10_000):
            raise SVGSanitizeError(f"Transform translate out of bounds: {v!r}")
    elif k == "viewBox":
        _parse_viewbox(v)
    elif tag == "svg" and k in ("width", "height"):
        _parse_finite(v, k, 1.0, MAX_VIEWBOX_DIM)
    elif k == "font-size":
        _parse_finite(v, k, 4.0, 200.0)
    elif k == "stroke-width":
        _parse_finite(v, k, 0.0, 40.0)
    elif k in ("r", "rx", "ry"):
        _parse_finite(v, k, 0.0, MAX_VIEWBOX_DIM)
    elif k in ("x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "dx", "dy", "width", "height"):
        _parse_finite(v, k, -10_000.0, 10_000.0)
    elif k == "d":
        cmds = len(_PATH_CMD_RE.findall(v))
        if cmds > MAX_PATH_COMMANDS:
            raise SVGSanitizeError(f"Path command count exceeds {MAX_PATH_COMMANDS}")
        total_path_cmds[0] += cmds
        if total_path_cmds[0] > MAX_TOTAL_PATH_COMMANDS:
            raise SVGSanitizeError(f"Total SVG path commands exceed {MAX_TOTAL_PATH_COMMANDS}")
        for tok in _NUM_TOKEN_RE.findall(v):
            num = float(tok)
            if not math.isfinite(num) or abs(num) > 100_000:
                raise SVGSanitizeError(f"Path coordinate out of bounds: {tok!r}")


def _serialize_tree(root: ET.Element) -> str:
    node_count = 0
    total_path_cmds = [0]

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
            _validate_attr_value(tag, k, v, total_path_cmds)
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

    return _rebuild(root, 0, is_root=True)


def sanitize_svg(raw: str, *, max_bytes: int = MAX_SVG_BYTES) -> str:
    if not isinstance(raw, str) or not raw.strip():
        raise SVGSanitizeError("Empty SVG input")
    trimmed = raw.strip()
    if len(trimmed.encode("utf-8")) > max_bytes:
        raise SVGSanitizeError(f"SVG exceeds {max_bytes} bytes")
    root = _parse_svg_xml(trimmed)
    if _local_tag(root.tag) != "svg":
        raise SVGSanitizeError("Root element must be <svg>")
    if "viewBox" not in root.attrib:
        raise SVGSanitizeError("Root <svg> must specify viewBox")

    clean = _serialize_tree(root)
    if len(clean.encode("utf-8")) > max_bytes:
        raise SVGSanitizeError(f"Canonical SVG exceeds {max_bytes} bytes")
    # P2-01: Fresh node counter on idempotency verification pass
    clean2 = _serialize_tree(_parse_svg_xml(clean))
    if clean != clean2:
        raise SVGSanitizeError("Sanitized SVG failed re-serialization idempotency check")
    return clean


def check_render_pixel_budget(svg_str: str, zoom: float = 2.0) -> tuple[int, int]:
    """Verify final rasterized pixel dimensions stay within 16 MP / 4800px memory budget."""
    root = _parse_svg_xml(svg_str)
    _, _, vw, vh = _parse_viewbox(root.attrib.get("viewBox", ""))
    w = _parse_finite(root.attrib["width"], "width", 1.0, MAX_VIEWBOX_DIM) if "width" in root.attrib else vw
    h = _parse_finite(root.attrib["height"], "height", 1.0, MAX_VIEWBOX_DIM) if "height" in root.attrib else vh
    out_w = math.ceil(w * float(zoom))
    out_h = math.ceil(h * float(zoom))
    if out_w > MAX_RENDER_DIM or out_h > MAX_RENDER_DIM or out_w * out_h > MAX_RENDER_PIXELS:
        raise SVGSanitizeError(
            f"Render pixel budget exceeded: {out_w}x{out_h} ({out_w * out_h} px > {MAX_RENDER_PIXELS} px)"
        )
    return out_w, out_h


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


def _extract_path_segments(d_str: str, ox: float, oy: float) -> list[tuple[float, float, float, float]]:
    segs: list[tuple[float, float, float, float]] = []
    tokens = re.findall(r"[MLml]|[+-]?(?:\d+\.?\d*|\.\d+)", d_str)
    pts: list[tuple[float, float]] = []
    i = 0
    while i < len(tokens):
        if tokens[i] in ("M", "L") and i + 2 < len(tokens):
            try:
                pts.append((float(tokens[i + 1]) + ox, float(tokens[i + 2]) + oy))
            except ValueError:
                pass
            i += 3
        else:
            i += 1
    for j in range(len(pts) - 1):
        a, b = pts[j], pts[j + 1]
        if math.hypot(b[0] - a[0], b[1] - a[1]) >= 10.0:
            segs.append((a[0], a[1], b[0], b[1]))
    return segs


def _is_background_rect(el: ET.Element, vx: float, vy: float, vw: float, vh: float, ox: float, oy: float) -> bool:
    rx = _parse_float(el.attrib.get("x"), 0.0) + ox
    ry = _parse_float(el.attrib.get("y"), 0.0) + oy
    rw = _parse_float(el.attrib.get("width"), 0.0)
    rh = _parse_float(el.attrib.get("height"), 0.0)
    stroke = el.attrib.get("stroke", "none").strip().lower()
    return stroke in ("", "none") and abs(rx - vx) <= 1.0 and abs(ry - vy) <= 1.0 and abs(rw - vw) <= 1.0 and abs(rh - vh) <= 1.0


def _label_present(expected: str, found_texts: list[str]) -> bool:
    needle = expected.strip()
    if not needle:
        return True
    if any(needle == t for t in found_texts):
        return True
    if len(needle) == 1 and needle.isascii() and needle.isalpha():
        pat = re.compile(rf"(?<![A-Za-z]){re.escape(needle)}(?![A-Za-z])")
        return any(pat.search(t) is not None for t in found_texts)
    return any(needle in t for t in found_texts)


def run_gate1_checks(
    svg: str,
    *,
    expected_labels: list[str] | None = None,
    expected_panels: list[str] | None = None,
    missing_glyphs: list[str] | None = None,
) -> dict[str, Any]:
    """Run deterministic Gate 1 static checks on an SVG string."""
    sanitized = sanitize_svg(svg)
    raw_bytes = sanitized.encode("utf-8")
    b_len = len(raw_bytes)
    sha256 = hashlib.sha256(raw_bytes).hexdigest()
    root = _parse_svg_xml(sanitized)
    vx, vy, vw, vh = _parse_viewbox(root.attrib.get("viewBox", ""))

    vis_geom = 0
    text_items: list[tuple[str, tuple[float, float, float, float], float]] = []
    segments: list[tuple[float, float, float, float]] = []
    bounds = [math.inf, math.inf, -math.inf, -math.inf]

    def _expand(x: float, y: float) -> None:
        bounds[0] = min(bounds[0], x)
        bounds[1] = min(bounds[1], y)
        bounds[2] = max(bounds[2], x)
        bounds[3] = max(bounds[3], y)

    def _walk(el: ET.Element, ox: float, oy: float) -> None:
        nonlocal vis_geom
        tag = _local_tag(el.tag)
        tx, ty = ox, oy
        tr = el.attrib.get("transform", "")
        if tr:
            m = _TRANSLATE_ONLY_RE.fullmatch(tr)
            if m:
                tx += float(m.group(1))
                ty += float(m.group(2)) if m.group(2) is not None else 0.0

        if tag == "rect" and _is_background_rect(el, vx, vy, vw, vh, tx, ty):
            return
        if tag in ("path", "line", "circle", "ellipse", "polygon", "polyline", "rect"):
            vis_geom += 1

        if tag == "line":
            x1, y1 = _parse_float(el.attrib.get("x1")) + tx, _parse_float(el.attrib.get("y1")) + ty
            x2, y2 = _parse_float(el.attrib.get("x2")) + tx, _parse_float(el.attrib.get("y2")) + ty
            _expand(x1, y1)
            _expand(x2, y2)
            if math.hypot(x2 - x1, y2 - y1) >= 18.0:
                segments.append((x1, y1, x2, y2))
        elif tag in ("polygon", "polyline"):
            pts = _parse_points(el.attrib.get("points", ""), tx, ty)
            for px, py in pts:
                _expand(px, py)
            n = len(pts)
            for i in range(n - 1 if tag == "polyline" else n):
                a, b = pts[i], pts[(i + 1) % n]
                if math.hypot(b[0] - a[0], b[1] - a[1]) >= 18.0:
                    segments.append((a[0], a[1], b[0], b[1]))
        elif tag == "path":
            for x1, y1, x2, y2 in _extract_path_segments(el.attrib.get("d", ""), tx, ty):
                _expand(x1, y1)
                _expand(x2, y2)
                segments.append((x1, y1, x2, y2))
        elif tag == "circle":
            cx, cy, r = _parse_float(el.attrib.get("cx")) + tx, _parse_float(el.attrib.get("cy")) + ty, _parse_float(el.attrib.get("r"))
            _expand(cx - r, cy - r)
            _expand(cx + r, cy + r)
        elif tag == "ellipse":
            cx, cy = _parse_float(el.attrib.get("cx")) + tx, _parse_float(el.attrib.get("cy")) + ty
            rx, ry = _parse_float(el.attrib.get("rx")), _parse_float(el.attrib.get("ry"))
            _expand(cx - rx, cy - ry)
            _expand(cx + rx, cy + ry)
        elif tag == "rect":
            rx, ry = _parse_float(el.attrib.get("x")) + tx, _parse_float(el.attrib.get("y")) + ty
            _expand(rx, ry)
            _expand(rx + _parse_float(el.attrib.get("width")), ry + _parse_float(el.attrib.get("height")))
        elif tag == "text":
            txt = "".join(el.itertext()).strip()
            if txt:
                if _RAW_LATEX_RE.search(txt):
                    raise SVGSanitizeError(f"Raw LaTeX leaked into SVG text: {txt!r}")
                x, y = _parse_float(el.attrib.get("x")) + tx, _parse_float(el.attrib.get("y")) + ty
                fsize = max(6.0, _parse_float(el.attrib.get("font-size"), 14.0))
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
            _walk(child, tx, ty)

    _walk(root, 0.0, 0.0)
    found_texts = [t for t, _, _ in text_items]
    blocking_errors: list[str] = []
    warnings: list[str] = []

    if vis_geom == 0:
        blocking_errors.append("empty_geometry")

    content_bounds = [round(v, 2) for v in bounds] if math.isfinite(bounds[0]) else None
    if content_bounds is not None:
        margin_tol = 4.0
        if (
            content_bounds[0] < vx - margin_tol
            or content_bounds[1] < vy - margin_tol
            or content_bounds[2] > vx + vw + margin_tol
            or content_bounds[3] > vy + vh + margin_tol
        ):
            blocking_errors.append("out_of_viewbox")

    missing_labels = [lbl for lbl in (expected_labels or []) if not _label_present(lbl, found_texts)]
    for lbl in missing_labels:
        blocking_errors.append(f"missing_label:{lbl}")

    missing_panels = [pnl for pnl in (expected_panels or []) if not _label_present(pnl, found_texts)]
    for pnl in missing_panels:
        blocking_errors.append(f"missing_panel:{pnl}")

    mg = list(missing_glyphs or [])
    if mg:
        blocking_errors.append("missing_glyphs:" + "".join(mg))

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
        "passed": len(blocking_errors) == 0,
        "blocking_errors": blocking_errors,
        "warnings": warnings,
        "missing_labels": missing_labels,
        "missing_panels": missing_panels,
        "visible_geometry_count": vis_geom,
        "content_bounds": content_bounds,
        "text_collisions": collisions,
        "missing_glyphs": mg,
        "sanitized_sha256": sha256,
        "bytes": b_len,
        "found_texts": found_texts,
        "policy_version": GATE1_POLICY_VERSION,
    }


def check_three_tier_compat(svg: str) -> dict[str, Any]:
    """Run unified strict sanitizer and Gate 1 checks."""
    return run_gate1_checks(svg)
