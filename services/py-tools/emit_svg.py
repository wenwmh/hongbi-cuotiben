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

_MATH_SCRIPT_RE = re.compile(
    r'(?<=[^\s_^])(?:_\{([^{}]+)\}|_([A-Za-z0-9])|\^\{([^{}]+)\}|\^([A-Za-z0-9]))'
)
_FRAC_RE = re.compile(r'\\(?:d|t)?frac\{([^{}]+)\}\{([^{}]+)\}')
_SQRT_OPT_RE = re.compile(r'\\sqrt\[([^\[\]{}]+)\]\{([^{}]+)\}')
_SQRT_RE = re.compile(r'\\sqrt\{([^{}]+)\}')
_UNARY_WRAP_RE = re.compile(
    r'\\(?:mathrm|mathbf|mathit|overline|underline|overrightarrow|vec|hat|bar|tilde)\{([^{}]+)\}'
)
_LATEX_CMD_RE = re.compile(r'\\([A-Za-z]+)')

_SVG_MATH_CMD_MAP: dict[str, str] = {
    'circ': '°',
    'degree': '°',
    'pi': 'π',
    'alpha': 'α',
    'beta': 'β',
    'gamma': 'γ',
    'delta': 'δ',
    'epsilon': 'ε',
    'varepsilon': 'ε',
    'theta': 'θ',
    'vartheta': 'θ',
    'lambda': 'λ',
    'mu': 'μ',
    'xi': 'ξ',
    'rho': 'ρ',
    'sigma': 'σ',
    'tau': 'τ',
    'phi': 'φ',
    'varphi': 'φ',
    'omega': 'ω',
    'Gamma': 'Γ',
    'Delta': 'Δ',
    'Theta': 'Θ',
    'Lambda': 'Λ',
    'Pi': 'Π',
    'Sigma': 'Σ',
    'Phi': 'Φ',
    'Omega': 'Ω',
    'pm': '±',
    'mp': '∓',
    'times': '×',
    'cdot': '·',
    'div': '÷',
    'le': '≤',
    'leq': '≤',
    'ge': '≥',
    'geq': '≥',
    'ne': '≠',
    'neq': '≠',
    'approx': '≈',
    'equiv': '≡',
    'sim': '∼',
    'cong': '≅',
    'propto': '∝',
    'infty': '∞',
    'sin': 'sin',
    'cos': 'cos',
    'tan': 'tan',
    'cot': 'cot',
    'sec': 'sec',
    'csc': 'csc',
    'arcsin': 'arcsin',
    'arccos': 'arccos',
    'arctan': 'arctan',
    'log': 'log',
    'ln': 'ln',
    'lg': 'lg',
    'exp': 'exp',
    'lim': 'lim',
    'max': 'max',
    'min': 'min',
    'angle': '∠',
    'measuredangle': '∡',
    'triangle': '△',
    'perp': '⊥',
    'parallel': '∥',
    'odot': '⊙',
    'in': '∈',
    'notin': '∉',
    'subset': '⊂',
    'subseteq': '⊆',
    'cup': '∪',
    'cap': '∩',
    'emptyset': '∅',
    'because': '∵',
    'therefore': '∴',
    'ldots': '…',
    'cdots': '…',
    'dots': '…',
}


def _dash_attr(style: str) -> str:
    if style == 'dashed':
        return ' stroke-dasharray="5,4"'
    if style == 'dotted':
        return ' stroke-dasharray="2,3"'
    return ''


def _math_to_svg_unicode(raw_math: str) -> str:
    s = raw_math
    for _ in range(3):
        nxt = _FRAC_RE.sub(r'\1/\2', s)
        nxt = _SQRT_OPT_RE.sub(lambda m: f'{m.group(1)}√({m.group(2)})', nxt)
        nxt = _SQRT_RE.sub(
            lambda m: f'√{m.group(1)}' if re.fullmatch(r'[A-Za-z0-9]+', m.group(1)) else f'√({m.group(1)})',
            nxt,
        )
        nxt = _UNARY_WRAP_RE.sub(r'\1', nxt)
        if nxt == s:
            break
        s = nxt
    s = s.replace(r'^{\circ}', '°').replace(r'^\circ', '°').replace(r'\degree', '°')
    s = re.sub(r'\^\{2\}|\^2(?![A-Za-z0-9])', '²', s)
    s = re.sub(r'\^\{3\}|\^3(?![A-Za-z0-9])', '³', s)
    s = _LATEX_CMD_RE.sub(lambda m: _SVG_MATH_CMD_MAP.get(m.group(1), m.group(0)), s)
    for esc, plain in ((r'\%', '%'), (r'\{', '{'), (r'\}', '}'), (r'\_', '_'), (r'\$', '$'), (r'\#', '#'), (r'\&', '&')):
        s = s.replace(esc, plain)
    return s


def _emit_text(prim: TextPrim) -> str:
    tokens = prim.content.tokens
    if not tokens:
        raw = prim.content.raw.strip()
        if not raw:
            return ''
        weight_attr = f' font-weight="{prim.font_weight}"' if prim.font_weight else ''
        return (
            f'<text x="{fmt(prim.x)}" y="{fmt(prim.y)}" text-anchor="{prim.anchor}" '
            f'dominant-baseline="{prim.baseline}" font-family="{prim.font_family}" '
            f'font-size="{fmt(prim.font_size)}" fill="{prim.fill}"{weight_attr}>'
            f'{xml_esc(raw)}</text>'
        )

    sub_size = max(9.0, prim.font_size * 0.72)
    parts: list[str] = []
    cur_dy = 0  # Tracks current cumulative dy offset (0=baseline, +3=sub, -3=sup)

    def emit_span(text: str, target_dy: int, *, small: bool = False) -> None:
        nonlocal cur_dy
        if not text:
            return
        delta = target_dy - cur_dy
        cur_dy = target_dy
        if delta == 0 and not small:
            parts.append(xml_esc(text))
        else:
            attrs: list[str] = []
            if delta != 0:
                attrs.append(f'dy="{delta}"')
            if small:
                attrs.append(f'font-size="{fmt(sub_size)}"')
            parts.append(f'<tspan {" ".join(attrs)}>{xml_esc(text)}</tspan>')

    for tok in tokens:
        if tok.kind == 'circled_num':
            emit_span(tok.raw or tok.value, 0)
        elif tok.kind == 'text':
            emit_span(tok.value, 0)
        else:
            converted = _math_to_svg_unicode(tok.value)
            pos = 0
            for m in _MATH_SCRIPT_RE.finditer(converted):
                if m.start() > pos:
                    emit_span(converted[pos : m.start()], 0)
                sub_b, sub_s, sup_b, sup_s = m.groups()
                if sub_b is not None or sub_s is not None:
                    emit_span(sub_b if sub_b is not None else sub_s, 3, small=True)
                else:
                    emit_span(sup_b if sup_b is not None else sup_s, -3, small=True)
                pos = m.end()
            if pos < len(converted):
                emit_span(converted[pos:], 0)

    inner = ''.join(parts)
    if not inner.strip():
        return ''
    weight_attr = f' font-weight="{prim.font_weight}"' if prim.font_weight else ''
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
