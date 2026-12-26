"""Structured math text emission (fractions, radicals, sup/sub) for hb_draw."""

from __future__ import annotations

import re
from typing import Callable
from xml.sax.saxutils import escape as xml_escape

from diagram_sandbox.hb_geom import (
    DEFAULT_FONT_FAMILY,
    estimate_text_box,
    fmt_num,
    normalize_math_symbols,
    safe_color,
)

_SUP_SUB_RE = re.compile(r"(\^|_)(?:\{([^{}]+)\}|([A-Za-z0-9°′']+))")
_FRAC_FULL_RE = re.compile(r"([^\\]*)\\frac\{([^{}]+)\}\{([^{}]+)\}([^\\]*)")
_SQRT_FULL_RE = re.compile(r"([^\\]*)\\sqrt\{([^{}]+)\}([^\\]*)")


def _reject_unresolved_latex(text: str, original: str) -> str:
    if "\\" in text or "{" in text or "}" in text:
        raise ValueError(f"Unsupported or nested LaTeX expression: {original!r}")
    return text


def emit_raw_text(
    add_elem: Callable[[str], None],
    text_boxes: list[tuple[float, float, float, float]],
    labels: list[str],
    px: float,
    py: float,
    s: str,
    *,
    size: float = 14.0,
    anchor: str = "middle",
    color: str = "#111827",
    italic: bool = False,
    weight: str = "normal",
) -> None:
    _ = italic  # P1-04: font-style excluded from strict 3-tier SVG subset
    if "\\" in s:
        s = _reject_unresolved_latex(normalize_math_symbols(s), s)
    anc = anchor if anchor in ("start", "middle", "end") else "middle"
    wt = weight if weight in ("normal", "bold") else "normal"
    fw = f' font-weight="{wt}"' if wt != "normal" else ""
    add_elem(
        f'<text x="{fmt_num(px)}" y="{fmt_num(py)}" font-family="{DEFAULT_FONT_FAMILY}" '
        f'font-size="{fmt_num(size)}" text-anchor="{anc}" fill="{safe_color(color)}"{fw}>'
        f"{xml_escape(s)}</text>"
    )
    text_boxes.append(estimate_text_box(px, py, s, size, anc))
    labels.append(s)


def emit_math_px(
    add_elem: Callable[[str], None],
    text_boxes: list[tuple[float, float, float, float]],
    labels: list[str],
    px: float,
    py: float,
    expr: str,
    *,
    size: float = 14.0,
    anchor: str = "middle",
    color: str = "#111827",
) -> None:
    c = safe_color(color)
    anc = anchor if anchor in ("start", "middle", "end") else "middle"
    norm = normalize_math_symbols(expr.strip())

    def _raw(x: float, y: float, txt: str, sz: float = size, a: str = anc) -> None:
        emit_raw_text(add_elem, text_boxes, labels, x, y, txt, size=sz, anchor=a, color=c)

    fm = _FRAC_FULL_RE.fullmatch(norm)
    if fm:
        prefix = _reject_unresolved_latex(fm.group(1), expr)
        num = _reject_unresolved_latex(normalize_math_symbols(fm.group(2)), expr)
        den = _reject_unresolved_latex(normalize_math_symbols(fm.group(3)), expr)
        suffix = _reject_unresolved_latex(fm.group(4), expr)
        sub_size = size * 0.80
        bar_w = max(len(num), len(den), 1) * sub_size * 0.72 + 4.0
        pre_w = len(prefix) * size * 0.56
        suf_w = len(suffix) * size * 0.56
        total_w = pre_w + bar_w + suf_w + (3.0 if prefix else 0.0) + (3.0 if suffix else 0.0)
        x0 = px - total_w * 0.5 if anc == "middle" else (px if anc == "start" else px - total_w)
        if prefix:
            _raw(x0, py, prefix, size, "start")
        cx = x0 + pre_w + (3.0 if prefix else 0.0) + bar_w * 0.5
        bar_y = py - size * 0.34
        add_elem(
            f'<line x1="{fmt_num(cx - bar_w * 0.5)}" y1="{fmt_num(bar_y)}" '
            f'x2="{fmt_num(cx + bar_w * 0.5)}" y2="{fmt_num(bar_y)}" stroke="{c}" stroke-width="1.1"/>'
        )
        _raw(cx, bar_y - 3.0, num, sub_size, "middle")
        _raw(cx, bar_y + sub_size * 0.95, den, sub_size, "middle")
        if suffix:
            _raw(cx + bar_w * 0.5 + 3.0, py, suffix.lstrip(), size, "start")
        return

    sm = _SQRT_FULL_RE.fullmatch(norm)
    if sm:
        prefix = _reject_unresolved_latex(sm.group(1), expr)
        radicand = _reject_unresolved_latex(normalize_math_symbols(sm.group(2)), expr)
        suffix = _reject_unresolved_latex(sm.group(3), expr)
        rad_w = max(1, len(radicand)) * size * 0.65 + 3.0
        pre_w = sum(size * (0.32 if ch == " " else 0.56) for ch in prefix)
        suf_w = len(suffix) * size * 0.56
        sym_w = size * 0.72
        total_w = pre_w + sym_w + rad_w + suf_w
        x0 = px - total_w * 0.5 if anc == "middle" else (px if anc == "start" else px - total_w)
        if prefix:
            _raw(x0, py, prefix, size, "start")
        rx = x0 + pre_w + (2.0 if prefix else 0.0)
        top_y, mid_y, bot_y = py - size * 0.92, py - size * 0.35, py + size * 0.08
        path_d = (
            f"M {fmt_num(rx)} {fmt_num(mid_y)} "
            f"L {fmt_num(rx + sym_w * 0.28)} {fmt_num(mid_y)} "
            f"L {fmt_num(rx + sym_w * 0.55)} {fmt_num(bot_y)} "
            f"L {fmt_num(rx + sym_w * 0.92)} {fmt_num(top_y)} "
            f"L {fmt_num(rx + sym_w + rad_w)} {fmt_num(top_y)}"
        )
        add_elem(
            f'<path d="{path_d}" fill="none" stroke="{c}" stroke-width="1.2" '
            f'stroke-linecap="round" stroke-linejoin="round"/>'
        )
        _raw(rx + sym_w + 1.5, py, radicand, size * 0.94, "start")
        if suffix:
            _raw(rx + sym_w + rad_w + 2.0, py, suffix, size, "start")
        text_boxes.append((x0, top_y, x0 + total_w, bot_y))
        return

    if _SUP_SUB_RE.search(norm):
        parts: list[str] = []
        idx = 0
        plain_len = ""
        for m in _SUP_SUB_RE.finditer(norm):
            if m.start() > idx:
                seg = _reject_unresolved_latex(norm[idx:m.start()], expr)
                parts.append(xml_escape(seg))
                plain_len += seg
            kind = m.group(1)
            raw_val = m.group(2) if m.group(2) is not None else m.group(3)
            val = _reject_unresolved_latex(raw_val, expr)
            plain_len += val
            dy = f"-{fmt_num(size * 0.36)}" if kind == "^" else f"{fmt_num(size * 0.24)}"
            reset_dy = f"{fmt_num(size * 0.36)}" if kind == "^" else f"-{fmt_num(size * 0.24)}"
            parts.append(
                f'<tspan font-size="{fmt_num(size * 0.72)}" dy="{dy}">{xml_escape(val)}</tspan>'
                f'<tspan dy="{reset_dy}"> </tspan>'
            )
            idx = m.end()
        if idx < len(norm):
            tail = _reject_unresolved_latex(norm[idx:], expr)
            parts.append(xml_escape(tail))
            plain_len += tail
        add_elem(
            f'<text x="{fmt_num(px)}" y="{fmt_num(py)}" font-family="{DEFAULT_FONT_FAMILY}" '
            f'font-size="{fmt_num(size)}" text-anchor="{anc}" fill="{c}">{"".join(parts)}</text>'
        )
        text_boxes.append(estimate_text_box(px, py, plain_len, size, anc))
        labels.append(plain_len)
        return

    _raw(px, py, _reject_unresolved_latex(norm, expr), size, anc)
