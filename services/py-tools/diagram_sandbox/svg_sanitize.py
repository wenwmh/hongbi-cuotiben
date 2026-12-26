"""Unified passive-whitelist SVG sanitizer (strict 3-tier intersection).

Enforces:
- Max 100,000 UTF-8 bytes, max 3000 nodes per pass, max depth 16.
- Zero <style>, <use>, <script>, DTD/ENTITY, external URIs, url(, or font-style.
- Numeric bounds, translate-only transforms, path command allowlist (MmLlHhVvCcQqZz)
  and command count cap, and render pixel budget (`width * height * zoom^2 <= 16 MP`).
"""

from __future__ import annotations

import math
import re
import xml.etree.ElementTree as ET
from xml.sax.saxutils import escape as xml_escape

MAX_SVG_BYTES = 100_000
MAX_SVG_NODES = 3000
MAX_SVG_DEPTH = 16
MAX_VIEWBOX_DIM = 2400.0
MAX_RENDER_PIXELS = 16_000_000
MAX_RENDER_DIM = 4800
MAX_PATH_COMMANDS = 2000
MAX_TOTAL_PATH_COMMANDS = 10_000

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
_TRANSLATE_ONLY_RE = re.compile(r"^\s*translate\(\s*([+-]?\d+(?:\.\d+)?)\s*(?:[,\s]\s*([+-]?\d+(?:\.\d+)?))?\s*\)\s*$")
_ALLOWED_PATH_CMD_RE = re.compile(r"[MmLlHhVvCcQqZz]")
_DISALLOWED_PATH_CMD_RE = re.compile(r"[A-Za-z]")
_NUM_TOKEN_RE = re.compile(r"[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?")
_PX_DIM_RE = re.compile(r"^\s*([+-]?(?:\d+\.?\d*|\.\d+))(?:px)?\s*$")


class SVGSanitizeError(ValueError):
    """Raised when SVG fails passive whitelist, budgets, or Gate 1 hard checks."""


def local_tag(tag: str) -> str:
    if "}" in tag:
        ns, local = tag.split("}", 1)
        if ns != "{http://www.w3.org/2000/svg":
            raise SVGSanitizeError(f"Disallowed XML namespace: {ns}")
        return local
    return tag


def parse_svg_xml(text: str) -> ET.Element:
    if _DTD_OR_PI_RE.search(text):
        raise SVGSanitizeError("DTD, ENTITY, or XML processing instruction is forbidden")
    try:
        return ET.fromstring(text)  # noqa: S314 - DTD/ENTITY/PI rejected above
    except ET.ParseError as exc:
        raise SVGSanitizeError(f"Malformed XML: {exc}") from exc


def parse_finite(val: str, name: str, lo: float, hi: float) -> float:
    m = _PX_DIM_RE.fullmatch(val)
    if not m:
        raise SVGSanitizeError(f"Invalid numeric attribute {name}: {val!r}")
    num = float(m.group(1))
    if not math.isfinite(num) or not (lo <= num <= hi):
        raise SVGSanitizeError(f"Attribute {name} out of bounds [{lo}, {hi}]: {val!r}")
    return num


def parse_viewbox(vb: str) -> tuple[float, float, float, float]:
    parts = vb.strip().split()
    if len(parts) != 4:
        raise SVGSanitizeError(f"Invalid viewBox: {vb!r}")
    try:
        vals = [float(p) for p in parts]
    except ValueError as exc:
        raise SVGSanitizeError(f"Non-numeric viewBox: {vb!r}") from exc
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
        parse_viewbox(v)
    elif tag == "svg" and k in ("width", "height"):
        parse_finite(v, k, 1.0, MAX_VIEWBOX_DIM)
    elif k == "font-size":
        parse_finite(v, k, 4.0, 200.0)
    elif k == "stroke-width":
        parse_finite(v, k, 0.0, 40.0)
    elif k in ("opacity", "fill-opacity", "stroke-opacity"):
        parse_finite(v, k, 0.0, 1.0)
    elif k in ("r", "rx", "ry"):
        parse_finite(v, k, 0.0, MAX_VIEWBOX_DIM)
    elif k in ("x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "dx", "dy", "width", "height"):
        parse_finite(v, k, -10_000.0, 10_000.0)
    elif k == "d":
        for ch in _DISALLOWED_PATH_CMD_RE.findall(v):
            if ch not in "MmLlHhVvCcQqZzEe":
                raise SVGSanitizeError(f"Disallowed path command: {ch!r}")
        cmds = len(_ALLOWED_PATH_CMD_RE.findall(v))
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
        tag = local_tag(el.tag)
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
    root = parse_svg_xml(trimmed)
    if local_tag(root.tag) != "svg":
        raise SVGSanitizeError("Root element must be <svg>")
    if "viewBox" not in root.attrib:
        raise SVGSanitizeError("Root <svg> must specify viewBox")

    clean = _serialize_tree(root)
    if len(clean.encode("utf-8")) > max_bytes:
        raise SVGSanitizeError(f"Canonical SVG exceeds {max_bytes} bytes")
    clean2 = _serialize_tree(parse_svg_xml(clean))
    if clean != clean2:
        raise SVGSanitizeError("Sanitized SVG failed re-serialization idempotency check")
    return clean


def check_render_pixel_budget(svg_str: str, zoom: float = 2.0) -> tuple[int, int]:
    """Verify final rasterized pixel dimensions stay within 16 MP / 4800px memory budget."""
    root = parse_svg_xml(svg_str)
    _, _, vw, vh = parse_viewbox(root.attrib.get("viewBox", ""))
    w = parse_finite(root.attrib["width"], "width", 1.0, MAX_VIEWBOX_DIM) if "width" in root.attrib else vw
    h = parse_finite(root.attrib["height"], "height", 1.0, MAX_VIEWBOX_DIM) if "height" in root.attrib else vh
    out_w = math.ceil(w * float(zoom))
    out_h = math.ceil(h * float(zoom))
    if out_w > MAX_RENDER_DIM or out_h > MAX_RENDER_DIM or out_w * out_h > MAX_RENDER_PIXELS:
        raise SVGSanitizeError(
            f"Render pixel budget exceeded: {out_w}x{out_h} ({out_w * out_h} px > {MAX_RENDER_PIXELS} px)"
        )
    return out_w, out_h


from diagram_sandbox.gate1_checks import (  # noqa: E402, F401
    GATE1_POLICY_VERSION,
    check_three_tier_compat,
    run_gate1_checks,
)
