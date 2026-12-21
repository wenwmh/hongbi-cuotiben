"""Comprehensive SceneGraph IR parity & Issue #83 regression tests (SVG vs TikZ)."""

from __future__ import annotations

import math
import pathlib
import re
import shutil
import subprocess
import tempfile
import xml.etree.ElementTree as ET

from fastapi.testclient import TestClient
import pytest

from app import app
from diagram import (
    DegenerateGeometryError,
    UnsupportedDiagramError,
    _solve_points,
    build_scene,
    parse_rich_text,
    render_diagram,
)
from test_diagram import _assert_sanitize_svg_compatible

client = TestClient(app)

_TIKZ_COORD_PAIR_RE = re.compile(r'\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)')


def _max_tikz_coord_abs(tikz: str) -> float:
    vals = []
    for m in _TIKZ_COORD_PAIR_RE.finditer(tikz):
        vals.append(abs(float(m.group(1))))
        vals.append(abs(float(m.group(2))))
    return max(vals) if vals else 0.0


def _tikz_x_coords(tikz: str) -> list[float]:
    return [float(m.group(1)) for m in _TIKZ_COORD_PAIR_RE.finditer(tikz)]


# ── Issue #83 Regressions ────────────────────────────────────────────────────

def test_issue83_q8_four_dots_circled_numbers_and_subscripts_parity():
    """Issue #83 Q8: 4 show_dot points + ①②③④ labels + P_{12} subscript + mixed CJK circled digits."""
    spec = {
        'kind': 'geometry',
        'points': [
            {'id': 'P1', 'op': 'coords', 'x': 0, 'y': 0, 'label': '①', 'show_dot': True},
            {'id': 'P2', 'op': 'coords', 'x': 2, 'y': 0, 'label': '②', 'show_dot': True},
            {'id': 'P3', 'op': 'coords', 'x': 4, 'y': 0, 'label': '③', 'show_dot': True},
            {'id': 'P4', 'op': 'coords', 'x': 6, 'y': 0, 'label': '④', 'show_dot': True},
            {'id': 'Q', 'op': 'coords', 'x': 3, 'y': 3, 'label': 'P_{12}', 'show_dot': False},
        ],
        'segments': [
            {'a': 'P1', 'b': 'P4'},
            {'a': 'P1', 'b': 'Q', 'tick': 2, 'label': 'a_1', 'color': '#2563EB'},
            {'a': 'P4', 'b': 'Q', 'tick': 2, 'label': 'b_1', 'color': '#2563EB'},
        ],
        'circles': [{'center': 'Q', 'radius': 1.0, 'fill': 'shaded', 'style': 'dashed', 'color': '#E11D48'}],
        'annotations': [{'at': 'Q', 'dx': 0, 'dy': -22, 'text': '点①到点④之间'}],
    }

    res = client.post('/diagram/render', json={'spec': spec})
    assert res.status_code == 200, res.text
    body = res.json()
    svg, tikz = body['svg'], body['tikz']
    root = _assert_sanitize_svg_compatible(svg)

    # SVG has 4 solid dot circles + 1 shaded dashed circle = 5 <circle> elements
    svg_circles = [el for el in root.iter() if el.tag.endswith('circle')]
    dot_circles = [el for el in svg_circles if el.attrib.get('r') == '2.6']
    assert len(dot_circles) == 4
    for c_sym in ('①', '②', '③', '④'):
        assert c_sym in svg

    # TikZ MUST emit 4 \fill solid dot circles
    fill_dots = re.findall(r'\\fill\b[^;]*circle\s*\([0-9.]+pt\);', tikz)
    assert len(fill_dots) == 4, f'Expected 4 \\fill dots in TikZ, got:\n{tikz}'

    # ①-④ MUST NOT be wrapped in math mode ($①$ etc.) or emitted as raw missing-glyph Unicode
    for c_sym in ('①', '②', '③', '④'):
        assert f'${c_sym}$' not in tikz
        assert c_sym not in tikz
    # Standalone circled numbers render as native font-independent TikZ circle nodes
    for d in ('1', '2', '3', '4'):
        assert re.search(rf'\\node\[draw,circle,inner sep=0\.8pt,font=\\scriptsize\][^\n]*\{{{d}\}};', tikz)
    # Mixed Chinese text replaces inline ①/④ with native circled node without entering math mode
    assert r'点\tikz[baseline=(c.base)]\node[draw,circle' in tikz
    assert '$点' not in tikz

    # Subscript P_{12} MUST preserve valid braces and NOT be destroyed into P_\{12\}
    assert '$P_{12}$' in tikz
    assert r'P_\{12\}' not in tikz

    # Segment ticks, midpoint labels, shaded circle, and custom hex colors ALL present in TikZ
    assert '$a_1$' in tikz and '$b_1$' in tikz
    assert r'\definecolor{' in tikz
    assert 'E11D48' in tikz and '2563EB' in tikz
    assert r'\filldraw[fill=gray!25,fill opacity=0.28,dashed' in tikz


def test_rich_text_ir_classifier_edge_cases():
    # Even if LLM wraps ① in $①$, RichTextIR unwraps it into standalone circled_num
    ir_circled = parse_rich_text('$①$', prefer_math=True)
    assert ir_circled.is_standalone_circled_num
    assert ir_circled.tokens[0].value == '1'

    # All ①..⑳ supported
    ir_20 = parse_rich_text('⑳', prefer_math=True)
    assert ir_20.is_standalone_circled_num and ir_20.tokens[0].value == '20'

    # Pure math expressions stay math
    for expr in ('A', "B'", 'O', 'P_1', 'P_{12}', r'y = \frac{k}{x}', r'60^\circ', 'm%'):
        ir = parse_rich_text(expr, prefer_math=True)
        assert ir.is_pure_math, f'{expr} should classify as pure math, got {ir}'

    # CJK / mixed / English prose labels NEVER classify as pure math
    for txt in ('时间(s)', 'A组 25%', '第1组', 'A组 m%', 'time (s)', 'speed'):
        ir = parse_rich_text(txt, prefer_math=True)
        assert not ir.is_pure_math, f'{txt} must NOT classify as pure math'
        assert any(t.kind == 'text' for t in ir.tokens)


def test_issue83_q15_function_plot_origin_cjk_axis_clipping_and_large_range():
    """Issue #83 Q15 + big y_range=[-500,500]: origin O, grid, ticks, curve clipping, CJK axis labels, <12cm TikZ."""
    spec = {
        'kind': 'function_plot',
        'x_range': [-5, 5],
        'y_range': [-500, 500],
        'show_grid': True,
        'show_origin': True,
        'x_label': '时间(s)',
        'y_label': r'y = \frac{k}{x}',
        'curves': [{'expr': '100*x**2 - 200', 'domain': [-5, 5], 'label': 'y=100x^2-200', 'color': '#2563EB'}],
        'points': [
            {'id': 'A', 'op': 'coords', 'x': -10, 'y': -900, 'show_label': False},
            {'id': 'B', 'op': 'coords', 'x': 10, 'y': 900, 'show_label': False},
            {'id': 'C', 'op': 'coords', 'x': 2, 'y': 200, 'show_dot': True},
        ],
        'segments': [{'a': 'A', 'b': 'B', 'style': 'dashed'}],
    }

    out = render_diagram(spec)
    svg, tikz = out['svg'], out['tikz']
    root = _assert_sanitize_svg_compatible(svg)

    # Origin O present in BOTH SVG and TikZ
    svg_texts = [''.join(el.itertext()) for el in root.iter() if el.tag.endswith('text')]
    assert 'O' in svg_texts
    assert '{$O$}' in tikz

    # Chinese axis label NEVER wrapped in $...$, math y_label cleanly wrapped
    assert '{时间(s)}' in tikz
    assert '$时间(s)$' not in tikz
    assert r'{$y = \frac{k}{x}$}' in tikz

    # Curve label, grid, ticks, overlay dot, and custom color present in TikZ
    assert r'{$y=100x^2-200$}' in tikz
    assert 'gray!25' in tikz  # grid lines
    assert r'\fill (C) circle' in tikz
    assert '2563EB' in tikz

    # ALL TikZ coordinates strictly normalized < 12cm (no 500cm Dimension too large crash!)
    max_cm = _max_tikz_coord_abs(tikz)
    assert max_cm < 12.0, f'TikZ coordinate escaped safe <12cm bound: {max_cm}'

    # Clamped axes when 0 is outside x_range / y_range
    clamped_out = render_diagram(
        {
            'kind': 'function_plot',
            'x_range': [10, 20],
            'y_range': [100, 200],
            'curves': [{'expr': '10*x'}],
        }
    )
    _assert_sanitize_svg_compatible(clamped_out['svg'])
    assert _max_tikz_coord_abs(clamped_out['tikz']) < 12.0
    assert '(0,100)' not in clamped_out['tikz'] and '(10,0)' not in clamped_out['tikz']


def test_issue83_q20_pie_m_percent_parity_and_unsupported_diagram_refusal_422():
    """Issue #83 Q20: pie with m% renders full labels in TikZ; box_plot & supported=false return 422."""
    pie_spec = {
        'kind': 'chart',
        'chart_type': 'pie',
        'title': '学生阅读时长占比',
        'items': [
            {'label': 'A组', 'percent': 25},
            {'label': 'B组', 'percent': 35},
            {'label': 'C组', 'percent': None, 'display': 'm%'},
            {'label': 'D组', 'percent': 15},
        ],
    }
    res = client.post('/diagram/render', json={'spec': pie_spec})
    assert res.status_code == 200, res.text
    svg, tikz = res.json()['svg'], res.json()['tikz']
    _assert_sanitize_svg_compatible(svg)

    # Pie labels, percentages, m%, title, and leader lines MUST all appear as real TikZ nodes/draws
    assert '学生阅读时长占比' in svg and '学生阅读时长占比' in tikz
    assert 'A组 25%' in svg and r'A组 25\%' in tikz
    assert 'B组 35%' in svg and r'B组 35\%' in tikz
    assert 'C组 m%' in svg and r'C组 $m\%$' in tikz
    assert 'D组 15%' in svg and r'D组 15\%' in tikz
    # Zero comment-only stubbing!
    assert '%' not in '\n'.join(line for line in tikz.splitlines() if line.strip().startswith('%'))
    assert tikz.count('arc (') == 4
    assert _max_tikz_coord_abs(tikz) < 12.0

    # Unsupported diagram refusal gate -> HTTP 422 + UNSUPPORTED_DIAGRAM_FALLBACK_IMAGE
    unsupported_specs = [
        {'supported': False, 'reason': '含箱线图与数据表复合统计图，超出矢量绘图能力'},
        {'kind': 'unsupported', 'reason': '复杂电路原理图'},
        {'kind': 'box_plot', 'items': []},
        {'kind': 'chart', 'chart_type': 'box_plot', 'items': []},
        {'kind': 'chart', 'chart_type': 'scatter', 'items': []},
        {'kind': 'circuit', 'components': ['R1', 'A1']},
        {'kind': 'geometry', 'has_3d_shading': True, 'points': [{'id': 'A', 'x': 0, 'y': 0}]},
        {'kind': 'chart', 'chart_type': 'bar', 'subplots': [{'a': 1}, {'b': 2}, {'c': 3}]},
    ]
    for bad in unsupported_specs:
        with pytest.raises(UnsupportedDiagramError, match='UNSUPPORTED_DIAGRAM_FALLBACK_IMAGE:'):
            render_diagram(bad)
        r = client.post('/diagram/render', json={'spec': bad})
        assert r.status_code == 422, (bad, r.status_code, r.text)
        payload = r.json()
        assert payload['error_code'] == 'UNSUPPORTED_DIAGRAM_FALLBACK_IMAGE'
        assert payload['fallback'] == 'original_image'
        assert payload['detail'].startswith('UNSUPPORTED_DIAGRAM_FALLBACK_IMAGE:')


def test_issue83_q23_on_extension_tangent_point_and_non_degenerate_guards():
    """Issue #83 Q23 + Q5: on_extension, tangent_point, coincident-point & collinear-triangle hard 422 guards."""
    spec = {
        'kind': 'geometry',
        'points': [
            {'id': 'O', 'op': 'coords', 'x': 0, 'y': 0, 'show_dot': True},
            {'id': 'A', 'op': 'coords', 'x': -3, 'y': 0},
            {'id': 'B', 'op': 'coords', 'x': 3, 'y': 0},
            {'id': 'P', 'op': 'on_extension', 'from_pt': 'A', 'through_pt': 'B', 'ratio': 0.5, 'show_dot': True},
            {'id': 'C', 'op': 'tangent_point', 'from_pt': 'P', 'center': 'O', 'through': 'A', 'side': 'upper', 'show_dot': True},
            {'id': 'D', 'op': 'tangent_point', 'from_pt': 'P', 'center': 'O', 'through': 'A', 'side': 'lower', 'show_dot': True},
        ],
        'circles': [{'center': 'O', 'through': 'A'}],
        'segments': [
            {'a': 'A', 'b': 'P'},
            {'a': 'P', 'b': 'C'},
            {'a': 'P', 'b': 'D'},
            {'a': 'O', 'b': 'C', 'style': 'dashed'},
        ],
        'right_angles': [{'at': 'C', 'p1': 'O', 'p2': 'P'}],
    }

    pts, _ = _solve_points(spec['points'])
    # A(-3,0), B(3,0), P = B + 0.5*(B-A) = (6,0): strictly collinear with B between A and P
    assert (pts['P'].x, pts['P'].y) == pytest.approx((6.0, 0.0), abs=1e-6)
    assert pts['A'].x < pts['B'].x < pts['P'].x

    # Tangent point C (upper) and D (lower) on circle r=3 from P(6,0): x=1.5, y=±1.5*sqrt(3)
    assert pts['C'].x == pytest.approx(1.5, abs=1e-6)
    assert pts['C'].y == pytest.approx(1.5 * math.sqrt(3), abs=1e-6)
    assert pts['D'].y == pytest.approx(-1.5 * math.sqrt(3), abs=1e-6)
    # Exact orthogonality: OC ⟂ PC
    dot_oc_pc = (pts['C'].x - pts['O'].x) * (pts['P'].x - pts['C'].x) + (pts['C'].y - pts['O'].y) * (pts['P'].y - pts['C'].y)
    assert dot_oc_pc == pytest.approx(0.0, abs=1e-6)

    # Also verify distance-based on_extension and left/right tangent selection on vertical axis
    pts2, _ = _solve_points(
        [
            {'id': 'O', 'op': 'coords', 'x': 0, 'y': 0},
            {'id': 'A', 'op': 'coords', 'x': 0, 'y': -2},
            {'id': 'B', 'op': 'coords', 'x': 0, 'y': 2},
            {'id': 'P', 'op': 'on_extension', 'from_pt': 'A', 'through_pt': 'B', 'distance': 3.0},
            {'id': 'TL', 'op': 'tangent_point', 'from_pt': 'P', 'center': 'O', 'radius': 2.0, 'side': 'left'},
            {'id': 'TR', 'op': 'tangent_point', 'from_pt': 'P', 'center': 'O', 'radius': 2.0, 'side': 'right'},
        ]
    )
    assert (pts2['P'].x, pts2['P'].y) == pytest.approx((0.0, 5.0), abs=1e-6)
    assert pts2['TL'].x < 0.0 and pts2['TR'].x > 0.0

    res_ok = client.post('/diagram/render', json={'spec': spec})
    assert res_ok.status_code == 200
    _assert_sanitize_svg_compatible(res_ok.json()['svg'])

    # 1. Coincident P=(0,0) and O=(0,0) MUST be rejected with 422 DEGENERATE_GEOMETRY
    coinc_spec = {
        'kind': 'geometry',
        'points': [
            {'id': 'O', 'op': 'coords', 'x': 0, 'y': 0},
            {'id': 'A', 'op': 'coords', 'x': -3, 'y': 0},
            {'id': 'B', 'op': 'coords', 'x': 3, 'y': 0},
            {'id': 'P', 'op': 'coords', 'x': 0, 'y': 0},
        ],
        'segments': [{'a': 'A', 'b': 'B'}],
    }
    r_coinc = client.post('/diagram/render', json={'spec': coinc_spec})
    assert r_coinc.status_code == 422
    assert r_coinc.json()['error_code'] == 'DEGENERATE_GEOMETRY'
    assert 'coincident' in r_coinc.json()['detail'].lower()

    # Explicit allow_coincident: true is permitted
    coinc_spec['points'][-1]['allow_coincident'] = True
    assert client.post('/diagram/render', json={'spec': coinc_spec}).status_code == 200

    # 2. Collinear triangle (Issue #83 Q5) MUST be rejected with 422
    collinear_tri = {
        'kind': 'geometry',
        'points': [
            {'id': 'A', 'op': 'coords', 'x': 0, 'y': 0},
            {'id': 'B', 'op': 'coords', 'x': 2, 'y': 2},
            {'id': 'C', 'op': 'coords', 'x': 5, 'y': 5},
        ],
        'polygons': [{'points': ['A', 'B', 'C'], 'stroke': 'solid'}],
    }
    r_tri = client.post('/diagram/render', json={'spec': collinear_tri})
    assert r_tri.status_code == 422
    assert r_tri.json()['error_code'] == 'DEGENERATE_GEOMETRY'
    assert 'collinear' in r_tri.json()['detail'].lower()

    # 3. tangent_point from point INSIDE circle MUST be rejected with 422
    inner_tan = {
        'kind': 'geometry',
        'points': [
            {'id': 'O', 'op': 'coords', 'x': 0, 'y': 0},
            {'id': 'P', 'op': 'coords', 'x': 1, 'y': 0},
            {'id': 'T', 'op': 'tangent_point', 'from_pt': 'P', 'center': 'O', 'radius': 3, 'side': 'upper'},
        ],
    }
    with pytest.raises(DegenerateGeometryError):
        render_diagram(inner_tan)
    assert client.post('/diagram/render', json={'spec': inner_tan}).status_code == 422

    # 4. on_extension with ratio <= 0 MUST be rejected with 422
    bad_ext = {
        'kind': 'geometry',
        'points': [
            {'id': 'A', 'op': 'coords', 'x': 0, 'y': 0},
            {'id': 'B', 'op': 'coords', 'x': 3, 'y': 0},
            {'id': 'P', 'op': 'on_extension', 'from_pt': 'A', 'through_pt': 'B', 'ratio': -0.5},
        ],
    }
    assert client.post('/diagram/render', json={'spec': bad_ext}).status_code == 422


def test_chart_bar_bar_and_pie_line_and_number_line_full_svg_tikz_parity():
    """Verify full SVG/TikZ primitive parity and <12cm bounds for bar, bar_and_pie, line, and number_line."""
    # 1. Dual bar_and_pie: non-overlapping X coordinates, missing bar ?, m% pie label, titles in BOTH
    dual_spec = {
        'kind': 'chart',
        'chart_type': 'bar_and_pie',
        'bar': {
            'title': '课外活动人数',
            'y_label': '人数',
            'items': [
                {'label': 'A', 'value': 12},
                {'label': 'B', 'value': 20},
                {'label': 'C', 'value': None, 'display': '?'},
            ],
        },
        'pie': {
            'title': '占比分布',
            'items': [
                {'label': 'A', 'percent': 24},
                {'label': 'B', 'percent': 40},
                {'label': 'C', 'percent': None, 'display': 'm%'},
            ],
        },
    }
    scene_dual = build_scene(dual_spec)
    out_dual = render_diagram(dual_spec)
    svg_d, tikz_d = out_dual['svg'], out_dual['tikz']
    _assert_sanitize_svg_compatible(svg_d)
    assert len(scene_dual.primitives) >= 25
    # Bar elements (rectangles, dashed missing bar, ?) and pie elements (arcs, m%) BOTH in TikZ
    assert 'rectangle' in tikz_d
    assert 'dashed' in tikz_d
    assert '{?}' in tikz_d
    assert '课外活动人数' in tikz_d and '占比分布' in tikz_d
    assert r'C $m\%$' in tikz_d
    # Bar rectangles live on left half (< 5.6cm), pie sectors live on right half (> 5.6cm) -> ZERO overlap!
    rect_xs = [float(m.group(1)) for m in re.finditer(r'rectangle\s*\(\s*([0-9.]+)\s*,', tikz_d)]
    arc_xs = [float(m.group(1)) for m in re.finditer(r'\\filldraw\[[^\]]*\]\s*\(\s*([0-9.]+)\s*,[^)]+\)\s*--[^;]+arc\s*\(', tikz_d)]
    assert rect_xs and arc_xs
    assert max(rect_xs) < min(arc_xs), f'Bar and pie overlapped in TikZ: rect_xs={rect_xs}, arc_xs={arc_xs}'
    assert _max_tikz_coord_abs(tikz_d) < 12.0

    # 2. Line chart with large values [0..1000] + dashed series + named legends in BOTH SVG & TikZ
    line_spec = {
        'kind': 'chart',
        'chart_type': 'line',
        'title': '年度产量',
        'categories': ['第一季', '第二季', '第三季', '第四季'],
        'series': [
            {'name': '甲厂', 'values': [0, 400, 750, 1000], 'style': 'solid'},
            {'name': '乙厂', 'values': [100, 300, 600, 900], 'style': 'dashed'},
        ],
    }
    out_line = render_diagram(line_spec)
    svg_l = out_line['svg']
    _assert_sanitize_svg_compatible(svg_l)
    tikz_l = out_line['tikz']
    assert '年度产量' in svg_l and '年度产量' in tikz_l
    for cat in ('第一季', '第二季', '第三季', '第四季'):
        assert cat in svg_l and cat in tikz_l
    for leg in ('甲厂', '乙厂'):
        assert leg in svg_l and leg in tikz_l
    assert '1000' in tikz_l and 'dashed' in tikz_l
    assert _max_tikz_coord_abs(tikz_l) < 12.0

    # 2b. Standalone bar chart full parity (axes, ticks, bars, missing bar ?, labels, title)
    bar_spec = {
        'kind': 'chart',
        'chart_type': 'bar',
        'title': '成绩分布',
        'x_label': '等级',
        'y_label': '人数',
        'items': [
            {'label': '优秀', 'value': 18},
            {'label': '良好', 'value': 24},
            {'label': '及格', 'value': None, 'display': '?'},
        ],
    }
    out_bar = render_diagram(bar_spec)
    svg_b, tikz_b = out_bar['svg'], out_bar['tikz']
    _assert_sanitize_svg_compatible(svg_b)
    for tok in ('成绩分布', '优秀', '良好', '及格', '18', '24', '?', '人数', '等级'):
        assert tok in svg_b and tok in tikz_b
    assert tikz_b.count('rectangle') == 3
    assert 'dashed' in tikz_b
    assert _max_tikz_coord_abs(tikz_b) < 12.0

    # 3. Number line with large range [0, 1000] & two staggered intervals + labeled point
    nl_spec = {
        'kind': 'number_line',
        'min': 0,
        'max': 1000,
        'step': 250,
        'intervals': [
            {'from': 200, 'to': 600, 'from_closed': True, 'to_closed': False, 'shaded': True},
            {'from': 400, 'direction': 'right', 'from_closed': False, 'shaded': False},
        ],
        'points': [{'value': 800, 'closed': True, 'label': 'x_0'}],
    }
    out_nl = render_diagram(nl_spec)
    _assert_sanitize_svg_compatible(out_nl['svg'])
    tikz_nl = out_nl['tikz']
    # Tick numbers, shading, open & closed dots, point label x_0, and staggered heights all present in TikZ
    for tv in ('0', '250', '500', '750', '1000'):
        assert f'{{{tv}}}' in tikz_nl
    assert r'\fill[fill=gray!25' in tikz_nl
    assert 'fill=white' in tikz_nl
    assert '{$x_0$}' in tikz_nl
    assert _max_tikz_coord_abs(tikz_nl) < 12.0
    # Verify the two interval top Y-coordinates in TikZ are distinct (staggered, not overlapped!)
    iv_ys = sorted({float(m.group(2)) for m in re.finditer(r'\\draw\[[^\]]*line width=0\.88pt[^\]]*\]\s*\([0-9.]+,[0-9.]+\)\s*--\s*\(([0-9.]+),([0-9.]+)\)', tikz_nl)})
    assert len(iv_ys) >= 2 and (iv_ys[-1] - iv_ys[0]) > 0.15, f'Intervals not staggered in TikZ: {iv_ys}'


@pytest.mark.skipif(shutil.which('xelatex') is None, reason='xelatex not installed')
def test_emitted_tikz_all_kinds_compile_cleanly_with_xelatex():
    """Real XeLaTeX compilation smoke test across all 4 kinds + Issue #83 regressions."""
    specs = [
        {
            'kind': 'geometry',
            'points': [
                {'id': 'A', 'x': 0, 'y': 0, 'label': '①', 'show_dot': True},
                {'id': 'B', 'x': 2, 'y': 0, 'label': '②', 'show_dot': True},
                {'id': 'C', 'x': 4, 'y': 1, 'label': '③', 'show_dot': True},
                {'id': 'D', 'x': 6, 'y': 0, 'label': '④', 'show_dot': True},
                {'id': 'P', 'x': 3, 'y': 3, 'label': 'P_{12}'},
            ],
            'segments': [{'a': 'A', 'b': 'P', 'tick': 1, 'label': 'a', 'color': '#2563EB'}],
            'circles': [{'center': 'P', 'radius': 1, 'fill': 'shaded'}],
            'annotations': [{'at': 'P', 'dx': 0, 'dy': -20, 'text': '点①到点④之间，面积为S_1'}],
        },
        {
            'kind': 'function_plot',
            'x_range': [-5, 5],
            'y_range': [-500, 500],
            'x_label': '时间(s)',
            'y_label': r'y = \frac{k}{x}',
            'curves': [{'expr': '100*x**2 - 150', 'label': 'y=100x^2-150'}],
            'points': [{'id': 'O', 'x': 0, 'y': 0, 'show_label': False}, {'id': 'A', 'x': 2, 'y': 250, 'show_dot': True}],
            'circles': [{'center': 'O', 'radius': 2, 'style': 'dashed'}],
            'arcs': [{'center': 'O', 'radius': 1.5, 'start_deg': 0, 'end_deg': 90}],
        },
        {
            'kind': 'chart',
            'chart_type': 'bar_and_pie',
            'bar': {'title': '人数', 'items': [{'label': 'A组', 'value': 10}, {'label': 'B组', 'value': None, 'display': '?'}]},
            'pie': {'title': '占比', 'items': [{'label': 'A组', 'percent': 40}, {'label': 'B组', 'percent': None, 'display': 'm%'}]},
        },
        {
            'kind': 'chart',
            'chart_type': 'line',
            'title': '年度产量',
            'categories': ['第一季', '第二季', '第三季', '第四季'],
            'series': [
                {'name': '甲厂', 'values': [0, 400, 750, 1000], 'style': 'solid'},
                {'name': '乙厂', 'values': [100, 300, 600, 900], 'style': 'dashed'},
            ],
        },
        {
            'kind': 'number_line',
            'min': 0,
            'max': 1000,
            'step': 250,
            'intervals': [{'from': 250, 'to': 750, 'from_closed': True, 'to_closed': False, 'shaded': True}],
        },
    ]
    blocks = [render_diagram(sp)['tikz'] for sp in specs]
    tex = (
        '\\documentclass[11pt]{article}\n'
        '\\usepackage[UTF8]{ctex}\n'
        '\\usepackage{tikz}\n'
        '\\begin{document}\n'
        + '\n\\par\\medskip\n'.join(blocks)
        + '\n\\end{document}\n'
    )
    with tempfile.TemporaryDirectory() as tmpdir:
        tex_path = pathlib.Path(tmpdir) / 'verify.tex'
        tex_path.write_text(tex, encoding='utf-8')
        proc = subprocess.run(
            ['xelatex', '-interaction=nonstopmode', '-halt-on-error', str(tex_path)],
            cwd=tmpdir,
            capture_output=True,
            text=True,
            timeout=60,
        )
        assert proc.returncode == 0, proc.stdout[-1500:]
        assert 'Missing character' not in proc.stdout
        assert 'Dimension too large' not in proc.stdout
