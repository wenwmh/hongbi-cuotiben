"""Thin, deterministic SVG emitter consuming a canonical SceneGraph IR.

All emitted tags and attributes strictly obey the frontend/export sanitizeSvg whitelist
(zero <defs>, zero <clipPath>, zero clip-path, zero external URLs).
"""

from __future__ import annotations

import math
import re

from scene_ir import (
    FILL_SHADE,
    MAX_HATCH_LINES,
    STROKE_AUX,
    STROKE_HATCH,
    STROKE_MAIN,
    ArcPrim,
    CirclePrim,
    EllipsePrim,
    PointDotPrim,
    PolygonPrim,
    PolylinePrim,
    RectPrim,
    RichTextIR,
    SceneGraph,
    SectorPrim,
    SegmentPrim,
    TextPrim,
    TickMarkPrim,
    clip_polygon_rect,
    fmt,
    xml_esc,
)

_SUBSCRIPT_RE = re.compile(r'(?<=[^\s_])(?:_\{([^{}]+)\}|_([A-Za-z0-9]))')
_FRAC_RE = re.compile(r'\\(?:d|t)?frac\{([^{}]+)\}\{([^{}]+)\}')


def _dash_attr(style: str) -> str:
    if style == 'dashed':
        return ' stroke-dasharray="5,4"'
    if style == 'dotted':
        return ' stroke-dasharray="2,3"'
    return ''


def _svg_display_text(content: RichTextIR) -> str:
    if not content.tokens:
        return content.raw
    parts: list[str] = []
    for tok in content.tokens:
        if tok.kind == 'circled_num':
            parts.append(tok.raw or tok.value)
        elif tok.kind == 'math':
            s = tok.value
            s = _FRAC_RE.sub(r'\1/\2', s)
            s = s.replace(r'^{\circ}', '°').replace(r'^\circ', '°').replace(r'\circ', '°')
            s = s.replace(r'\%', '%')
            s = s.replace(r'\pi', 'π').replace(r'\times', '×').replace(r'\div', '÷')
            s = s.replace(r'\pm', '±').replace(r'\le', '≤').replace(r'\ge', '≥')
            s = s.replace(r'\neq', '≠').replace(r'\ne', '≠').replace(r'\cdot', '·')
            parts.append(s)
        else:
            parts.append(tok.value)
    return ''.join(parts).strip()


def _emit_text(prim: TextPrim) -> str:
    clean = _svg_display_text(prim.content)
    if not clean:
        return ''
    weight_attr = f' font-weight="{prim.font_weight}"' if prim.font_weight else ''

    matches = list(_SUBSCRIPT_RE.finditer(clean))
    if matches:
        sub_size = max(9.0, prim.font_size * 0.72)
        parts: list[str] = []
        pos = 0
        need_reset = False
        for m in matches:
            pre = clean[pos : m.start()]
            if pre:
                if need_reset:
                    parts.append(f'<tspan dy="-3">{xml_esc(pre)}</tspan>')
                    need_reset = False
                else:
                    parts.append(xml_esc(pre))
            sub_txt = m.group(1) if m.group(1) is not None else m.group(2)
            dy_sub = '0' if need_reset else '3'
            parts.append(f'<tspan dy="{dy_sub}" font-size="{fmt(sub_size)}">{xml_esc(sub_txt)}</tspan>')
            need_reset = True
            pos = m.end()
        tail = clean[pos:]
        if tail:
            parts.append(f'<tspan dy="-3">{xml_esc(tail)}</tspan>')
        inner = ''.join(parts)
    else:
        inner = xml_esc(clean)

    return (
        f'<text x="{fmt(prim.x)}" y="{fmt(prim.y)}" text-anchor="{prim.anchor}" '
        f'dominant-baseline="{prim.baseline}" font-family="{prim.font_family}" '
        f'font-size="{fmt(prim.font_size)}" fill="{prim.fill}"{weight_attr}>'
        f'{inner}</text>'
    )


def _emit_arrowhead(x1: float, y1: float, x2: float, y2: float, color: str, *, tip_len: float = 4.0, half_w: float = 3.5) -> str:
    dx, dy = x2 - x1, y2 - y1
    seg_len = math.hypot(dx, dy)
    if seg_len < 1e-6:
        return ''
    ux, uy = dx / seg_len, dy / seg_len
    nx, ny = -uy, ux
    tip_x, tip_y = x2 + tip_len * ux, y2 + tip_len * uy
    base_x, base_y = x2 - tip_len * ux, y2 - tip_len * uy
    p1x, p1y = base_x + half_w * nx, base_y + half_w * ny
    p2x, p2y = base_x - half_w * nx, base_y - half_w * ny
    return (
        f'<polygon points="{fmt(tip_x)},{fmt(tip_y)} {fmt(p1x)},{fmt(p1y)} {fmt(p2x)},{fmt(p2y)}" '
        f'fill="{color}" />'
    )


def _emit_shaded_polygon(prim: PolygonPrim, default_clip: tuple[float, float, float, float]) -> str:
    clip = prim.clip_rect.as_tuple() if prim.clip_rect is not None else default_clip
    clipped_poly = clip_polygon_rect(prim.points, *clip)
    if len(clipped_poly) < 3:
        return ''

    pts_str = ' '.join(f'{fmt(x)},{fmt(y)}' for x, y in clipped_poly)
    c_vals = [x + y for x, y in clipped_poly]
    c_min, c_max = min(c_vals), max(c_vals)
    c_span = c_max - c_min

    hatch_lines: list[str] = []
    if c_span > 1.0:
        step = 8.0
        if c_span / step > MAX_HATCH_LINES:
            step = c_span / float(MAX_HATCH_LINES)
        n_edges = len(clipped_poly)
        cur_c = c_min + 0.5 * step
        line_count = 0
        while cur_c < c_max - 1e-6 and line_count < MAX_HATCH_LINES:
            xs_hits: list[tuple[float, float]] = []
            for i in range(n_edges):
                x1, y1 = clipped_poly[i]
                x2, y2 = clipped_poly[(i + 1) % n_edges]
                f1 = x1 + y1 - cur_c
                f2 = x2 + y2 - cur_c
                if (f1 <= 0.0 < f2) or (f2 <= 0.0 < f1):
                    t = -f1 / (f2 - f1)
                    xs_hits.append((x1 + t * (x2 - x1), y1 + t * (y2 - y1)))
            if len(xs_hits) >= 2:
                xs_hits.sort(key=lambda p: p[0])
                for j in range(0, len(xs_hits) - 1, 2):
                    p0, p1 = xs_hits[j], xs_hits[j + 1]
                    if math.hypot(p1[0] - p0[0], p1[1] - p0[1]) >= 0.8:
                        hatch_lines.append(
                            f'<line x1="{fmt(p0[0])}" y1="{fmt(p0[1])}" '
                            f'x2="{fmt(p1[0])}" y2="{fmt(p1[1])}" '
                            f'stroke="{STROKE_HATCH}" stroke-width="0.85" stroke-opacity="0.55" />'
                        )
            cur_c += step
            line_count += 1

    stroke_color = prim.stroke or STROKE_MAIN
    if prim.stroke_style == 'solid' and prim.stroke:
        stroke_attr = f'stroke="{stroke_color}" stroke-width="{fmt(prim.stroke_width)}" stroke-linejoin="round"'
    elif prim.stroke_style in ('dashed', 'dotted') and prim.stroke:
        stroke_attr = (
            f'stroke="{stroke_color or STROKE_AUX}" stroke-width="{fmt(prim.stroke_width)}"'
            f'{_dash_attr(prim.stroke_style)} stroke-linejoin="round"'
        )
    else:
        stroke_attr = 'stroke="none"'

    fill_col = prim.fill or FILL_SHADE
    return (
        f'<g>'
        f'<polygon points="{pts_str}" fill="{fill_col}" fill-opacity="{fmt(prim.fill_opacity)}" stroke="none" />'
        f'{"".join(hatch_lines)}'
        f'<polygon points="{pts_str}" fill="none" {stroke_attr} />'
        f'</g>'
    )


def _emit_polygon(prim: PolygonPrim, default_clip: tuple[float, float, float, float]) -> str:
    if prim.fill_mode == 'shaded':
        return _emit_shaded_polygon(prim, default_clip)
    clip = prim.clip_rect.as_tuple() if prim.clip_rect is not None else default_clip
    clipped_poly = clip_polygon_rect(prim.points, *clip)
    if len(clipped_poly) < 3:
        return ''
    pts_str = ' '.join(f'{fmt(x)},{fmt(y)}' for x, y in clipped_poly)
    if prim.fill_mode == 'light':
        fill_attr = f'fill="{prim.fill or FILL_SHADE}" fill-opacity="{fmt(prim.fill_opacity)}"'
    elif prim.fill_mode == 'solid' and prim.fill:
        fill_attr = f'fill="{prim.fill}" fill-opacity="{fmt(prim.fill_opacity)}"'
    else:
        fill_attr = 'fill="none"'

    if prim.stroke_style == 'none' or not prim.stroke:
        stroke_attr = 'stroke="none"'
    else:
        stroke_attr = (
            f'stroke="{prim.stroke}" stroke-width="{fmt(prim.stroke_width)}"'
            f'{_dash_attr(prim.stroke_style)} stroke-linejoin="round"'
        )
    return f'<polygon points="{pts_str}" {fill_attr} {stroke_attr} />'


def _emit_rect(prim: RectPrim) -> str:
    if prim.fill:
        op = f' fill-opacity="{fmt(prim.fill_opacity)}"' if prim.fill_opacity < 0.999 else ''
        fill_attr = f'fill="{prim.fill}"{op}'
    else:
        fill_attr = 'fill="none"'
    if prim.stroke and prim.stroke_style != 'none':
        stroke_attr = (
            f'stroke="{prim.stroke}" stroke-width="{fmt(prim.stroke_width)}"{_dash_attr(prim.stroke_style)}'
        )
    else:
        stroke_attr = 'stroke="none"'
    return (
        f'<rect x="{fmt(prim.x)}" y="{fmt(prim.y)}" width="{fmt(prim.width)}" height="{fmt(prim.height)}" '
        f'{fill_attr} {stroke_attr} />'
    )


def _emit_circle(prim: CirclePrim) -> str:
    if prim.fill_mode == 'shaded':
        fill_attr = f'fill="{prim.fill or FILL_SHADE}" fill-opacity="{fmt(prim.fill_opacity)}"'
    elif prim.fill_mode == 'solid' and prim.fill:
        op = f' fill-opacity="{fmt(prim.fill_opacity)}"' if prim.fill_opacity < 0.999 else ''
        fill_attr = f'fill="{prim.fill}"{op}'
    else:
        fill_attr = 'fill="none"'

    if prim.stroke and prim.stroke_style != 'none':
        stroke_attr = (
            f'stroke="{prim.stroke}" stroke-width="{fmt(prim.stroke_width)}"{_dash_attr(prim.stroke_style)}'
        )
    else:
        stroke_attr = 'stroke="none"'
    return f'<circle cx="{fmt(prim.cx)}" cy="{fmt(prim.cy)}" r="{fmt(prim.r)}" {fill_attr} {stroke_attr} />'


def _emit_ellipse(prim: EllipsePrim) -> str:
    if prim.fill_mode == 'shaded':
        fill_attr = f'fill="{prim.fill or FILL_SHADE}" fill-opacity="{fmt(prim.fill_opacity)}"'
    elif prim.fill_mode == 'solid' and prim.fill:
        op = f' fill-opacity="{fmt(prim.fill_opacity)}"' if prim.fill_opacity < 0.999 else ''
        fill_attr = f'fill="{prim.fill}"{op}'
    else:
        fill_attr = 'fill="none"'

    if prim.stroke and prim.stroke_style != 'none':
        stroke_attr = (
            f'stroke="{prim.stroke}" stroke-width="{fmt(prim.stroke_width)}"{_dash_attr(prim.stroke_style)}'
        )
    else:
        stroke_attr = 'stroke="none"'
    return (
        f'<ellipse cx="{fmt(prim.cx)}" cy="{fmt(prim.cy)}" rx="{fmt(prim.rx)}" ry="{fmt(prim.ry)}" '
        f'{fill_attr} {stroke_attr} />'
    )


def _emit_arc(prim: ArcPrim) -> str:
    delta = prim.end_deg - prim.start_deg
    dash = _dash_attr(prim.stroke_style)
    if abs(delta) >= 359.9:
        if abs(prim.rx - prim.ry) > 1e-3:
            return (
                f'<ellipse cx="{fmt(prim.cx)}" cy="{fmt(prim.cy)}" rx="{fmt(prim.rx)}" ry="{fmt(prim.ry)}" '
                f'fill="none" stroke="{prim.stroke}" stroke-width="{fmt(prim.stroke_width)}"{dash} />'
            )
        return (
            f'<circle cx="{fmt(prim.cx)}" cy="{fmt(prim.cy)}" r="{fmt(prim.rx)}" '
            f'fill="none" stroke="{prim.stroke}" stroke-width="{fmt(prim.stroke_width)}"{dash} />'
        )
    a0 = math.radians(prim.start_deg)
    a1 = math.radians(prim.end_deg)
    x0 = prim.cx + prim.rx * math.cos(a0)
    y0 = prim.cy - prim.ry * math.sin(a0)
    x1 = prim.cx + prim.rx * math.cos(a1)
    y1 = prim.cy - prim.ry * math.sin(a1)
    large = 1 if abs(delta) > 180.0 else 0
    sweep = 0 if delta >= 0.0 else 1
    return (
        f'<path d="M {fmt(x0)} {fmt(y0)} A {fmt(prim.rx)} {fmt(prim.ry)} 0 {large} {sweep} '
        f'{fmt(x1)} {fmt(y1)}" fill="none" stroke="{prim.stroke}" stroke-width="{fmt(prim.stroke_width)}"{dash} />'
    )


def _emit_sector(prim: SectorPrim) -> str:
    delta = prim.end_deg - prim.start_deg
    if abs(delta) >= 359.99:
        return (
            f'<circle cx="{fmt(prim.cx)}" cy="{fmt(prim.cy)}" r="{fmt(prim.r)}" '
            f'fill="{prim.fill}" fill-opacity="{fmt(prim.fill_opacity)}" '
            f'stroke="{prim.stroke}" stroke-width="{fmt(prim.stroke_width)}" />'
        )
    a0 = math.radians(prim.start_deg)
    a1 = math.radians(prim.end_deg)
    x0 = prim.cx + prim.r * math.cos(a0)
    y0 = prim.cy - prim.r * math.sin(a0)
    x1 = prim.cx + prim.r * math.cos(a1)
    y1 = prim.cy - prim.r * math.sin(a1)
    large = 1 if abs(delta) > 180.0 else 0
    sweep = 0 if delta >= 0.0 else 1
    return (
        f'<path d="M {fmt(prim.cx)} {fmt(prim.cy)} L {fmt(x0)} {fmt(y0)} '
        f'A {fmt(prim.r)} {fmt(prim.r)} 0 {large} {sweep} {fmt(x1)} {fmt(y1)} Z" '
        f'fill="{prim.fill}" fill-opacity="{fmt(prim.fill_opacity)}" '
        f'stroke="{prim.stroke}" stroke-width="{fmt(prim.stroke_width)}" />'
    )


def _emit_polyline(prim: PolylinePrim) -> str:
    if len(prim.points) < 2:
        return ''
    pts_str = ' '.join(f'{fmt(x)},{fmt(y)}' for x, y in prim.points)
    dash = _dash_attr(prim.stroke_style)
    out = (
        f'<polyline points="{pts_str}" fill="none" stroke="{prim.stroke}" '
        f'stroke-width="{fmt(prim.stroke_width)}" stroke-linecap="{prim.line_cap}" '
        f'stroke-linejoin="{prim.line_join}"{dash} />'
    )
    if prim.arrow_end:
        (px1, py1), (px2, py2) = prim.points[-2], prim.points[-1]
        out += _emit_arrowhead(px1, py1, px2, py2, prim.stroke, tip_len=3.5, half_w=3.0)
    return out


def _emit_segment(prim: SegmentPrim) -> str:
    dash = _dash_attr(prim.stroke_style)
    op = f' stroke-opacity="{fmt(prim.stroke_opacity)}"' if prim.stroke_opacity < 0.999 else ''
    cap = ' stroke-linecap="round"' if prim.role == 'geometry' else ''
    line_svg = (
        f'<line x1="{fmt(prim.x1)}" y1="{fmt(prim.y1)}" x2="{fmt(prim.x2)}" y2="{fmt(prim.y2)}" '
        f'stroke="{prim.stroke}" stroke-width="{fmt(prim.stroke_width)}"{op}{cap}{dash} />'
    )
    if prim.arrow_end:
        tip = 5.0 if prim.role == 'axis' and prim.stroke_width >= 1.45 else 4.0
        hw = 4.0 if prim.role == 'axis' and prim.stroke_width >= 1.45 else 3.5
        return line_svg + _emit_arrowhead(prim.x1, prim.y1, prim.x2, prim.y2, prim.stroke, tip_len=tip, half_w=hw)
    return line_svg


def _emit_tick(prim: TickMarkPrim) -> str:
    return (
        f'<line x1="{fmt(prim.x1)}" y1="{fmt(prim.y1)}" x2="{fmt(prim.x2)}" y2="{fmt(prim.y2)}" '
        f'stroke="{prim.stroke}" stroke-width="{fmt(prim.stroke_width)}" />'
    )


def _emit_point_dot(prim: PointDotPrim) -> str:
    if prim.stroke:
        return (
            f'<circle cx="{fmt(prim.cx)}" cy="{fmt(prim.cy)}" r="{fmt(prim.r)}" '
            f'fill="{prim.fill}" stroke="{prim.stroke}" stroke-width="{fmt(prim.stroke_width)}" />'
        )
    return f'<circle cx="{fmt(prim.cx)}" cy="{fmt(prim.cy)}" r="{fmt(prim.r)}" fill="{prim.fill}" />'


def emit_svg(scene: SceneGraph) -> str:
    """Emit a sanitizeSvg-compliant SVG string from a canonical SceneGraph."""
    default_clip = (0.0, 0.0, float(scene.width), float(scene.height))
    parts: list[str] = []

    for prim in scene.primitives:
        if isinstance(prim, PolygonPrim):
            frag = _emit_polygon(prim, default_clip)
        elif isinstance(prim, RectPrim):
            frag = _emit_rect(prim)
        elif isinstance(prim, CirclePrim):
            frag = _emit_circle(prim)
        elif isinstance(prim, EllipsePrim):
            frag = _emit_ellipse(prim)
        elif isinstance(prim, ArcPrim):
            frag = _emit_arc(prim)
        elif isinstance(prim, SectorPrim):
            frag = _emit_sector(prim)
        elif isinstance(prim, PolylinePrim):
            frag = _emit_polyline(prim)
        elif isinstance(prim, SegmentPrim):
            frag = _emit_segment(prim)
        elif isinstance(prim, TickMarkPrim):
            frag = _emit_tick(prim)
        elif isinstance(prim, PointDotPrim):
            frag = _emit_point_dot(prim)
        elif isinstance(prim, TextPrim):
            frag = _emit_text(prim)
        else:
            frag = ''
        if frag:
            parts.append(frag)

    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {scene.width} {scene.height}" '
        f'width="{scene.width}" height="{scene.height}">'
        f'<rect x="0" y="0" width="{scene.width}" height="{scene.height}" fill="#FFFFFF" />'
        f'{"".join(parts)}'
        f'</svg>'
    )
