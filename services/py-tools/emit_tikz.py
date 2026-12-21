"""Thin, deterministic TikZ emitter consuming the exact same SceneGraph IR as emit_svg.py.

Guarantees 100% primitive parity with SVG, safe XeLaTeX compilation across platforms
(native circled-number nodes, valid math braces/commands, text-mode CJK, custom hex
colors via \\definecolor, and normalized physical cm bounds strictly < 12cm).
"""

from __future__ import annotations

import math
import re

from scene_ir import (
    SAFE_LATEX_MATH_CMDS,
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
    normalize_hex_6,
    strip_control_chars,
)

_UNICODE_MATH_REPL: dict[str, str] = {
    '°': r'^\circ',
    '²': '^2',
    '³': '^3',
    'π': r'\pi ',
    'α': r'\alpha ',
    'β': r'\beta ',
    'γ': r'\gamma ',
    'θ': r'\theta ',
    '×': r'\times ',
    '÷': r'\div ',
    '±': r'\pm ',
    '≤': r'\le ',
    '≥': r'\ge ',
    '≠': r'\neq ',
    '∠': r'\angle ',
    '△': r'\triangle ',
    '⊥': r'\perp ',
    '∥': r'\parallel ',
}

_BUILTIN_TIKZ_COLORS: dict[str, str] = {
    '0F172A': 'black',
    '000000': 'black',
    'FFFFFF': 'white',
    'E2E8F0': 'gray!25',
    'CBD5E1': 'gray!25',
    '94A3B8': 'gray!60',
    '334155': 'black!75',
    '1E293B': 'black!85',
    '475569': 'black!65',
}

_ALPHA_RE = re.compile(r'[A-Za-z]+')


def tikz_esc_text(text: str) -> str:
    """Escape plain text for safe inclusion inside a TikZ text node {...}."""
    s = strip_control_chars(text)
    repl = {
        '\\': r'\textbackslash{}',
        '{': r'\{',
        '}': r'\}',
        '%': r'\%',
        '#': r'\#',
        '&': r'\&',
        '$': r'\$',
        '_': r'\_',
        '^': r'\^{}',
        '~': r'\~{}',
        '°': r'\ensuremath{^\circ}',
        '²': r'\ensuremath{^2}',
        '³': r'\ensuremath{^3}',
        'π': r'\ensuremath{\pi}',
        '∠': r'\ensuremath{\angle}',
        '△': r'\ensuremath{\triangle}',
        '⊥': r'\ensuremath{\perp}',
        '∥': r'\ensuremath{\parallel}',
        '±': r'\ensuremath{\pm}',
        '×': r'\ensuremath{\times}',
        '÷': r'\ensuremath{\div}',
        '≤': r'\ensuremath{\le}',
        '≥': r'\ensuremath{\ge}',
        '≠': r'\ensuremath{\neq}',
    }
    return ''.join(repl.get(ch, ch) for ch in s)


def tikz_esc_math(text: str) -> str:
    """Escape text for safe inclusion inside TikZ math delimiters $...$.

    Preserves balanced LaTeX grouping braces (e.g. P_{12}, y=\\frac{k}{x}) and
    whitelisted safe math commands while neutralizing dangerous TeX commands and
    escaping bare %, #, &, $, ~.
    """
    s = strip_control_chars(text).strip()
    if len(s) >= 2 and s.startswith('$') and s.endswith('$') and s.count('$') == 2:
        s = s[1:-1].strip()

    out: list[str] = []
    open_brace_positions: list[int] = []
    i = 0
    n = len(s)
    while i < n:
        ch = s[i]
        if ch in _UNICODE_MATH_REPL:
            out.append(_UNICODE_MATH_REPL[ch])
            i += 1
        elif ch == '\\':
            if i + 1 < n:
                nxt = s[i + 1]
                if nxt in '%#&{}_$':
                    out.append('\\' + nxt)
                    i += 2
                    continue
                m = _ALPHA_RE.match(s, i + 1)
                if m:
                    cmd = m.group(0)
                    if cmd in SAFE_LATEX_MATH_CMDS:
                        out.append('\\' + cmd)
                    else:
                        out.append(r'\textbackslash{}' + cmd)
                    i = m.end()
                    continue
            out.append(r'\textbackslash{}')
            i += 1
        elif ch == '{':
            open_brace_positions.append(len(out))
            out.append('{')
            i += 1
        elif ch == '}':
            if open_brace_positions:
                open_brace_positions.pop()
                out.append('}')
            else:
                out.append(r'\}')
            i += 1
        elif ch == '%':
            out.append(r'\%')
            i += 1
        elif ch == '#':
            out.append(r'\#')
            i += 1
        elif ch == '&':
            out.append(r'\&')
            i += 1
        elif ch == '$':
            out.append(r'\$')
            i += 1
        elif ch == '~':
            out.append(r'\~{}')
            i += 1
        else:
            out.append(ch)
            i += 1

    # Escape any unclosed '{' so emitted TeX is always brace-balanced
    for idx in open_brace_positions:
        out[idx] = r'\{'
    return ''.join(out)


class _ColorRegistry:
    """Maps hex colors to xcolor names, emitting \\definecolor only for custom hues."""

    def __init__(self) -> None:
        self._custom: dict[str, str] = {}
        self._decls: list[str] = []

    def resolve(self, hex_color: str | None, default: str = 'black') -> str:
        if not hex_color:
            return default
        norm = normalize_hex_6(hex_color)
        if len(norm) != 6:
            return default
        if norm in _BUILTIN_TIKZ_COLORS:
            return _BUILTIN_TIKZ_COLORS[norm]
        name = self._custom.get(norm)
        if name is None:
            name = f'hbcol{len(self._custom) + 1}'
            self._custom[norm] = name
            self._decls.append(f'  \\definecolor{{{name}}}{{HTML}}{{{norm}}}')
        return name

    @property
    def declarations(self) -> list[str]:
        return self._decls


def _line_width_opt(stroke_width: float) -> str:
    pt = max(0.35, min(2.2, stroke_width * 0.55))
    return f'line width={fmt(pt)}pt'


def _style_opts(stroke_style: str) -> list[str]:
    if stroke_style == 'dashed':
        return ['dashed']
    if stroke_style == 'dotted':
        return ['dotted']
    return []


def _format_opts(opts: list[str]) -> str:
    clean = [o for o in opts if o]
    return f'[{",".join(clean)}]' if clean else ''


def _tikz_font_opt(prim: TextPrim) -> str:
    bold = r'\bfseries' if prim.font_weight in ('600', '700', 'bold') else ''
    if prim.font_size <= 11.2:
        size_cmd = r'\scriptsize'
    elif prim.font_size <= 12.8:
        size_cmd = r'\footnotesize'
    else:
        size_cmd = r'\small'
    return f'font={size_cmd}{bold}'


def _render_rich_text_body(content: RichTextIR) -> str:
    parts: list[str] = []
    for tok in content.tokens:
        if tok.kind == 'circled_num':
            parts.append(
                r'\tikz[baseline=(c.base)]\node[draw,circle,inner sep=0.8pt,'
                f'font=\\scriptsize,anchor=center](c){{{tok.value}}};'
            )
        elif tok.kind == 'math':
            parts.append(f'${tikz_esc_math(tok.value)}$')
        else:
            parts.append(tikz_esc_text(tok.value))
    return ''.join(parts)


def _emit_text(prim: TextPrim, scene: SceneGraph, colors: _ColorRegistry) -> str:
    if not prim.content.tokens:
        return ''
    tx, ty = scene.to_tikz(prim.x, prim.y)
    col = colors.resolve(prim.fill, 'black')

    # Standalone circled numeral ①..⑳ -> native font-independent TikZ circle node
    if prim.content.is_standalone_circled_num:
        digit = prim.content.tokens[0].value
        opts = ['draw', 'circle', 'inner sep=0.8pt', r'font=\scriptsize']
        if col != 'black':
            opts.append(f'text={col}')
            opts.append(f'draw={col}')
        return f'  \\node{_format_opts(opts)} at ({fmt(tx)},{fmt(ty)}) {{{digit}}};'

    opts: list[str] = []
    if prim.anchor == 'start':
        opts.append('anchor=west')
    elif prim.anchor == 'end':
        opts.append('anchor=east')
    opts.append(_tikz_font_opt(prim))
    if col != 'black':
        opts.append(f'text={col}')
    opts.append('inner sep=1pt')

    body = _render_rich_text_body(prim.content)
    return f'  \\node{_format_opts(opts)} at ({fmt(tx)},{fmt(ty)}) {{{body}}};'


def _emit_polygon(prim: PolygonPrim, scene: SceneGraph, colors: _ColorRegistry) -> list[str]:
    default_clip = (0.0, 0.0, float(scene.width), float(scene.height))
    clip = prim.clip_rect.as_tuple() if prim.clip_rect is not None else default_clip
    clipped = clip_polygon_rect(prim.points, *clip)
    if len(clipped) < 3:
        return []
    coords = ' -- '.join(f'({fmt(tx)},{fmt(ty)})' for tx, ty in (scene.to_tikz(x, y) for x, y in clipped))
    lines: list[str] = []

    if prim.fill_mode in ('shaded', 'light', 'solid'):
        fill_col = colors.resolve(prim.fill, 'gray!25')
        if prim.fill_mode == 'shaded' and not prim.fill:
            fill_col = 'gray!25'
        elif prim.fill_mode == 'light' and not prim.fill:
            fill_col = 'gray!15'
        f_opts = [f'fill={fill_col}']
        if prim.fill_opacity < 0.999:
            f_opts.append(f'fill opacity={fmt(prim.fill_opacity)}')
        lines.append(f'  \\fill{_format_opts(f_opts)} {coords} -- cycle;')

    if prim.stroke and prim.stroke_style != 'none':
        s_col = colors.resolve(prim.stroke, 'black')
        s_opts = _style_opts(prim.stroke_style) + [_line_width_opt(prim.stroke_width)]
        if s_col != 'black':
            s_opts.append(f'draw={s_col}')
        lines.append(f'  \\draw{_format_opts(s_opts)} {coords} -- cycle;')

    return lines


def _emit_rect(prim: RectPrim, scene: SceneGraph, colors: _ColorRegistry) -> str:
    x0, y0 = scene.to_tikz(prim.x, prim.y + prim.height)
    x1, y1 = scene.to_tikz(prim.x + prim.width, prim.y)
    opts: list[str] = []
    has_fill = prim.fill is not None
    has_stroke = prim.stroke is not None and prim.stroke_style != 'none'
    if has_fill:
        f_col = colors.resolve(prim.fill, 'gray!25')
        opts.append(f'fill={f_col}')
        if prim.fill_opacity < 0.999:
            opts.append(f'fill opacity={fmt(prim.fill_opacity)}')
    if has_stroke:
        s_col = colors.resolve(prim.stroke, 'black')
        opts.extend(_style_opts(prim.stroke_style))
        opts.append(_line_width_opt(prim.stroke_width))
        if s_col != 'black':
            opts.append(f'draw={s_col}')
    cmd = r'\filldraw' if (has_fill and has_stroke) else (r'\fill' if has_fill else r'\draw')
    return f'  {cmd}{_format_opts(opts)} ({fmt(x0)},{fmt(y0)}) rectangle ({fmt(x1)},{fmt(y1)});'


def _emit_circle(prim: CirclePrim, scene: SceneGraph, colors: _ColorRegistry) -> str:
    cx, cy = scene.to_tikz(prim.cx, prim.cy)
    r = scene.len_to_tikz(prim.r)
    has_fill = prim.fill_mode in ('shaded', 'solid')
    has_stroke = prim.stroke is not None and prim.stroke_style != 'none'
    opts: list[str] = []
    if has_fill:
        f_col = colors.resolve(prim.fill, 'gray!25')
        opts.append(f'fill={f_col}')
        if prim.fill_opacity < 0.999:
            opts.append(f'fill opacity={fmt(prim.fill_opacity)}')
    if has_stroke:
        s_col = colors.resolve(prim.stroke, 'black')
        opts.extend(_style_opts(prim.stroke_style))
        opts.append(_line_width_opt(prim.stroke_width))
        if s_col != 'black':
            opts.append(f'draw={s_col}')
    cmd = r'\filldraw' if (has_fill and has_stroke) else (r'\fill' if has_fill else r'\draw')
    return f'  {cmd}{_format_opts(opts)} ({fmt(cx)},{fmt(cy)}) circle ({fmt(r)});'


def _emit_ellipse(prim: EllipsePrim, scene: SceneGraph, colors: _ColorRegistry) -> str:
    cx, cy = scene.to_tikz(prim.cx, prim.cy)
    rx = scene.len_to_tikz(prim.rx)
    ry = scene.len_to_tikz(prim.ry)
    has_fill = prim.fill_mode in ('shaded', 'solid')
    has_stroke = prim.stroke is not None and prim.stroke_style != 'none'
    opts: list[str] = []
    if has_fill:
        f_col = colors.resolve(prim.fill, 'gray!25')
        opts.append(f'fill={f_col}')
        if prim.fill_opacity < 0.999:
            opts.append(f'fill opacity={fmt(prim.fill_opacity)}')
    if has_stroke:
        s_col = colors.resolve(prim.stroke, 'black')
        opts.extend(_style_opts(prim.stroke_style))
        opts.append(_line_width_opt(prim.stroke_width))
        if s_col != 'black':
            opts.append(f'draw={s_col}')
    cmd = r'\filldraw' if (has_fill and has_stroke) else (r'\fill' if has_fill else r'\draw')
    return f'  {cmd}{_format_opts(opts)} ({fmt(cx)},{fmt(cy)}) ellipse [x radius={fmt(rx)}, y radius={fmt(ry)}];'


def _emit_arc(prim: ArcPrim, scene: SceneGraph, colors: _ColorRegistry) -> str:
    cx, cy = scene.to_tikz(prim.cx, prim.cy)
    rx = scene.len_to_tikz(prim.rx)
    ry = scene.len_to_tikz(prim.ry)
    s_col = colors.resolve(prim.stroke, 'black')
    opts = _style_opts(prim.stroke_style) + [_line_width_opt(prim.stroke_width)]
    if s_col != 'black':
        opts.append(f'draw={s_col}')
    delta = prim.end_deg - prim.start_deg
    if abs(delta) >= 359.9:
        if abs(rx - ry) > 1e-3:
            return f'  \\draw{_format_opts(opts)} ({fmt(cx)},{fmt(cy)}) ellipse [x radius={fmt(rx)}, y radius={fmt(ry)}];'
        return f'  \\draw{_format_opts(opts)} ({fmt(cx)},{fmt(cy)}) circle ({fmt(rx)});'

    a0 = math.radians(prim.start_deg)
    sx = cx + rx * math.cos(a0)
    sy = cy + ry * math.sin(a0)
    if abs(rx - ry) > 1e-3:
        rad_spec = f'{fmt(rx)} and {fmt(ry)}'
    else:
        rad_spec = fmt(rx)
    return (
        f'  \\draw{_format_opts(opts)} ({fmt(sx)},{fmt(sy)}) '
        f'arc ({fmt(prim.start_deg)}:{fmt(prim.end_deg)}:{rad_spec});'
    )


def _emit_sector(prim: SectorPrim, scene: SceneGraph, colors: _ColorRegistry) -> str:
    cx, cy = scene.to_tikz(prim.cx, prim.cy)
    r = scene.len_to_tikz(prim.r)
    f_col = colors.resolve(prim.fill, 'gray!25')
    s_col = colors.resolve(prim.stroke, 'white')
    opts = [
        f'fill={f_col}',
        f'fill opacity={fmt(prim.fill_opacity)}',
        f'draw={s_col}',
        _line_width_opt(prim.stroke_width),
    ]
    delta = prim.end_deg - prim.start_deg
    if abs(delta) >= 359.99:
        return f'  \\filldraw{_format_opts(opts)} ({fmt(cx)},{fmt(cy)}) circle ({fmt(r)});'
    a0 = math.radians(prim.start_deg)
    sx = cx + r * math.cos(a0)
    sy = cy + r * math.sin(a0)
    return (
        f'  \\filldraw{_format_opts(opts)} ({fmt(cx)},{fmt(cy)}) -- ({fmt(sx)},{fmt(sy)}) '
        f'arc ({fmt(prim.start_deg)}:{fmt(prim.end_deg)}:{fmt(r)}) -- cycle;'
    )


def _emit_polyline(prim: PolylinePrim, scene: SceneGraph, colors: _ColorRegistry) -> str:
    if len(prim.points) < 2:
        return ''
    pts = list(prim.points)
    # Subsample dense curves while always preserving exact first & last clipped endpoints
    if len(pts) > 40:
        step = max(1, len(pts) // 32)
        sampled = pts[::step]
        if sampled[-1] != pts[-1]:
            sampled.append(pts[-1])
        pts = sampled

    s_col = colors.resolve(prim.stroke, 'black')
    opts: list[str] = []
    if prim.arrow_end:
        opts.append('->')
    opts.extend(_style_opts(prim.stroke_style))
    opts.append(_line_width_opt(prim.stroke_width))
    if s_col != 'black':
        opts.append(f'draw={s_col}')

    coords = ' -- '.join(f'({fmt(tx)},{fmt(ty)})' for tx, ty in (scene.to_tikz(x, y) for x, y in pts))
    return f'  \\draw{_format_opts(opts)} {coords};'


def _emit_segment(prim: SegmentPrim, scene: SceneGraph, colors: _ColorRegistry) -> str:
    x1, y1 = scene.to_tikz(prim.x1, prim.y1)
    x2, y2 = scene.to_tikz(prim.x2, prim.y2)
    s_col = colors.resolve(prim.stroke, 'black')
    opts: list[str] = []
    if prim.arrow_end:
        opts.append('->')
    opts.extend(_style_opts(prim.stroke_style))
    opts.append(_line_width_opt(prim.stroke_width))
    if s_col != 'black':
        opts.append(f'draw={s_col}')
    if prim.stroke_opacity < 0.999:
        opts.append(f'draw opacity={fmt(prim.stroke_opacity)}')
    return f'  \\draw{_format_opts(opts)} ({fmt(x1)},{fmt(y1)}) -- ({fmt(x2)},{fmt(y2)});'


def _emit_tick(prim: TickMarkPrim, scene: SceneGraph, colors: _ColorRegistry) -> str:
    x1, y1 = scene.to_tikz(prim.x1, prim.y1)
    x2, y2 = scene.to_tikz(prim.x2, prim.y2)
    s_col = colors.resolve(prim.stroke, 'black')
    opts = [_line_width_opt(prim.stroke_width)]
    if s_col != 'black':
        opts.append(f'draw={s_col}')
    return f'  \\draw{_format_opts(opts)} ({fmt(x1)},{fmt(y1)}) -- ({fmt(x2)},{fmt(y2)});'


def _emit_point_dot(
    prim: PointDotPrim,
    scene: SceneGraph,
    colors: _ColorRegistry,
    emitted_coord_ids: set[str],
) -> str:
    r_pt = max(1.4, min(3.0, prim.r * 0.65))
    coord = f'({prim.coord_id})' if (prim.coord_id and prim.coord_id in emitted_coord_ids) else None
    if coord is None:
        cx, cy = scene.to_tikz(prim.cx, prim.cy)
        coord = f'({fmt(cx)},{fmt(cy)})'
    if prim.stroke and normalize_hex_6(prim.fill) == 'FFFFFF':
        s_col = colors.resolve(prim.stroke, 'black')
        opts = ['fill=white', f'draw={s_col}', _line_width_opt(prim.stroke_width)]
        return f'  \\filldraw{_format_opts(opts)} {coord} circle ({fmt(r_pt)}pt);'
    f_col = colors.resolve(prim.fill, 'black')
    if prim.stroke and normalize_hex_6(prim.stroke) != normalize_hex_6(prim.fill):
        s_col = colors.resolve(prim.stroke, 'black')
        opts = [f'fill={f_col}', f'draw={s_col}', _line_width_opt(prim.stroke_width)]
        return f'  \\filldraw{_format_opts(opts)} {coord} circle ({fmt(r_pt)}pt);'
    opts = [f_col] if f_col != 'black' else []
    return f'  \\fill{_format_opts(opts)} {coord} circle ({fmt(r_pt)}pt);'


def emit_tikz(scene: SceneGraph) -> str:
    """Emit a self-contained, XeLaTeX-safe TikZ picture from a canonical SceneGraph."""
    colors = _ColorRegistry()
    body_lines: list[str] = []

    emitted_coord_ids: set[str] = set()
    for nc in scene.named_coords:
        tx, ty = scene.to_tikz(nc.x, nc.y)
        body_lines.append(f'  \\coordinate ({nc.id}) at ({fmt(tx)},{fmt(ty)});')
        emitted_coord_ids.add(nc.id)

    for prim in scene.primitives:
        if isinstance(prim, PolygonPrim):
            body_lines.extend(_emit_polygon(prim, scene, colors))
        elif isinstance(prim, RectPrim):
            body_lines.append(_emit_rect(prim, scene, colors))
        elif isinstance(prim, CirclePrim):
            body_lines.append(_emit_circle(prim, scene, colors))
        elif isinstance(prim, EllipsePrim):
            body_lines.append(_emit_ellipse(prim, scene, colors))
        elif isinstance(prim, ArcPrim):
            body_lines.append(_emit_arc(prim, scene, colors))
        elif isinstance(prim, SectorPrim):
            body_lines.append(_emit_sector(prim, scene, colors))
        elif isinstance(prim, PolylinePrim):
            line = _emit_polyline(prim, scene, colors)
            if line:
                body_lines.append(line)
        elif isinstance(prim, SegmentPrim):
            body_lines.append(_emit_segment(prim, scene, colors))
        elif isinstance(prim, TickMarkPrim):
            body_lines.append(_emit_tick(prim, scene, colors))
        elif isinstance(prim, PointDotPrim):
            body_lines.append(_emit_point_dot(prim, scene, colors, emitted_coord_ids))
        elif isinstance(prim, TextPrim):
            line = _emit_text(prim, scene, colors)
            if line:
                body_lines.append(line)

    pic_opts = [f'scale={fmt(scene.tikz_scale)}', 'line width=0.8pt']
    return '\n'.join(
        [
            f'\\begin{{tikzpicture}}[{", ".join(pic_opts)}]',
            *colors.declarations,
            *body_lines,
            '\\end{tikzpicture}',
        ]
    )
