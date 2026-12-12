"""Comprehensive unit tests for services/py-tools diagram engine & illustration crop cleaner."""

from __future__ import annotations

import base64
from io import BytesIO
import math
import re
import xml.etree.ElementTree as ET

import cv2
from fastapi.testclient import TestClient
import numpy as np
from PIL import Image
import pytest

from app import app
from diagram import DiagramSpecError, _solve_points, render_diagram, safe_eval_expr

client = TestClient(app)

# Exact tag/attribute whitelists from packages/grading-core/src/latex.ts sanitizeSvg
ALLOWED_SVG_TAGS = set(
    'svg g defs path circle ellipse line polyline polygon rect text tspan title desc '
    'marker clipPath linearGradient radialGradient stop'.split()
)
ALLOWED_SVG_ATTRS = set(
    'xmlns id viewBox width height x y x1 y1 x2 y2 cx cy r rx ry dx dy points d fill stroke '
    'stroke-width stroke-dasharray stroke-linecap stroke-linejoin fill-rule transform opacity '
    'fill-opacity stroke-opacity text-anchor dominant-baseline font-size font-weight font-family '
    'offset stop-color stop-opacity marker-width marker-height markerWidth markerHeight refX refY '
    'orient marker-end marker-start clip-path'.split()
)


def _assert_sanitize_svg_compatible(svg: str) -> ET.Element:
    assert svg.startswith('<svg ')
    assert 'viewBox=' in svg
    root = ET.fromstring(svg)
    for elem in root.iter():
        tag = elem.tag.split('}')[-1]
        assert tag in ALLOWED_SVG_TAGS, f'Disallowed SVG tag: {tag}'
        for k, v in elem.attrib.items():
            attr_name = k.split('}')[-1]
            assert attr_name in ALLOWED_SVG_ATTRS, f'Disallowed SVG attr: {attr_name}'
            assert not re.search(r'javascript\s*:|data\s*:|https?\s*:', v, re.I)
            if 'url(' in v.lower():
                assert re.fullmatch(r'url\(#[\w.-]+\)', v), f'Unsafe url() attr: {v}'
    return root


def _encode_bgr_png(bgr: np.ndarray) -> str:
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    buf = BytesIO()
    Image.fromarray(rgb).save(buf, format='PNG')
    return base64.b64encode(buf.getvalue()).decode('ascii')


def _decode_b64_bgr(data_b64: str) -> np.ndarray:
    raw = base64.b64decode(data_b64)
    img = Image.open(BytesIO(raw)).convert('RGB')
    return cv2.cvtColor(np.asarray(img, dtype=np.uint8), cv2.COLOR_RGB2BGR)


def test_isosceles_triangle_bisector_equal_ray_exact_coordinates_and_svg_tikz():
    """Isosceles triangle AB=AC, AD bisects angle BAC, AE=AD on AB, AF=AD on AC."""
    spec = {
        'kind': 'geometry',
        'points': [
            {'id': 'A', 'op': 'coords', 'x': 0, 'y': 5},
            {'id': 'B', 'op': 'coords', 'x': -3, 'y': 0},
            {'id': 'C', 'op': 'coords', 'x': 3, 'y': 0},
            {'id': 'D', 'op': 'angle_bisector_point', 'vertex': 'A', 'p1': 'B', 'p2': 'C', 'line_a': 'B', 'line_b': 'C'},
            {'id': 'E', 'op': 'on_ray_equal', 'origin': 'A', 'through': 'B', 'len_from': 'A', 'len_to': 'D'},
            {'id': 'F', 'op': 'on_ray_equal', 'origin': 'A', 'through': 'C', 'len_from': 'A', 'len_to': 'D'},
        ],
        'segments': [
            {'a': 'A', 'b': 'B'},
            {'a': 'A', 'b': 'C'},
            {'a': 'B', 'b': 'C'},
            {'a': 'A', 'b': 'D', 'style': 'solid'},
            {'a': 'D', 'b': 'E', 'style': 'dashed'},
            {'a': 'D', 'b': 'F', 'style': 'dashed'},
            {'a': 'E', 'b': 'F', 'style': 'dashed'},
        ],
        'angle_marks': [
            {'at': 'A', 'p1': 'B', 'p2': 'D', 'arcs': 1},
            {'at': 'A', 'p1': 'D', 'p2': 'C', 'arcs': 1},
        ],
    }

    pts, _ = _solve_points(spec['points'])
    assert pts['D'].x == pytest.approx(0.0, abs=1e-6)
    assert pts['D'].y == pytest.approx(0.0, abs=1e-6)
    ad = math.hypot(pts['D'].x - pts['A'].x, pts['D'].y - pts['A'].y)
    ae = math.hypot(pts['E'].x - pts['A'].x, pts['E'].y - pts['A'].y)
    af = math.hypot(pts['F'].x - pts['A'].x, pts['F'].y - pts['A'].y)
    assert ad == pytest.approx(5.0, abs=1e-6)
    assert ae == pytest.approx(ad, abs=1e-6)
    assert af == pytest.approx(ad, abs=1e-6)
    # E and F are symmetric across the y-axis
    assert pts['E'].x == pytest.approx(-pts['F'].x, abs=1e-6)
    assert pts['E'].y == pytest.approx(pts['F'].y, abs=1e-6)

    res = client.post('/diagram/render', json={'spec': spec})
    assert res.status_code == 200
    body = res.json()
    assert body['width'] == 360
    assert body['height'] == 280
    root = _assert_sanitize_svg_compatible(body['svg'])
    texts = [el.text for el in root.iter() if el.tag.endswith('text') and el.text]
    for v in ('A', 'B', 'C', 'D', 'E', 'F'):
        assert v in texts
    assert '\\begin{tikzpicture}' in body['tikz']
    assert '\\end{tikzpicture}' in body['tikz']
    assert '\\coordinate (D) at (0,0);' in body['tikz']


def test_geometry_foot_right_angle_dashed_shaded_polygon_and_circle_ops():
    spec = {
        'kind': 'geometry',
        'points': [
            {'id': 'O', 'op': 'coords', 'x': 0, 'y': 0},
            {'id': 'A', 'op': 'circle_point', 'center': 'O', 'radius': 4, 'deg': 180},
            {'id': 'B', 'op': 'circle_point', 'center': 'O', 'radius': 4, 'deg': 0},
            {'id': 'C', 'op': 'circle_point', 'center': 'O', 'radius': 4, 'deg': 60},
            {'id': 'H', 'op': 'foot', 'p': 'C', 'a': 'A', 'b': 'B'},
            {'id': 'M', 'op': 'midpoint', 'a': 'A', 'b': 'C'},
            {'id': 'P', 'op': 'rotate', 'p': 'B', 'center': 'O', 'deg': 120},
            {'id': 'Q', 'op': 'reflect', 'p': 'C', 'a': 'A', 'b': 'B'},
            {'id': 'R', 'op': 'circle_line_intersection', 'center': 'O', 'radius': 4, 'a': 'O', 'b': 'C', 'pick': 0},
        ],
        'circles': [{'center': 'O', 'through': 'A'}],
        'polygons': [{'points': ['O', 'H', 'C'], 'fill': 'shaded', 'stroke': 'solid'}],
        'segments': [
            {'a': 'A', 'b': 'B'},
            {'a': 'A', 'b': 'C'},
            {'a': 'B', 'b': 'C'},
            {'a': 'C', 'b': 'H', 'style': 'dashed'},
        ],
        'right_angles': [{'at': 'H', 'p1': 'C', 'p2': 'B'}],
        'angle_marks': [{'at': 'O', 'p1': 'B', 'p2': 'C', 'arcs': 2, 'label': '60°'}],
    }

    pts, _ = _solve_points(spec['points'])
    assert pts['H'].x == pytest.approx(2.0, abs=1e-6)
    assert pts['H'].y == pytest.approx(0.0, abs=1e-6)
    assert pts['Q'].x == pytest.approx(2.0, abs=1e-6)
    assert pts['Q'].y == pytest.approx(-2.0 * math.sqrt(3), abs=1e-6)
    # R is the antipode of C on circle O
    assert pts['R'].x == pytest.approx(-pts['C'].x, abs=1e-6)
    assert pts['R'].y == pytest.approx(-pts['C'].y, abs=1e-6)

    out = render_diagram(spec)
    root = _assert_sanitize_svg_compatible(out['svg'])
    assert '<clipPath id="geo-shade-0">' in out['svg']
    assert 'stroke-dasharray="5,4"' in out['svg']
    # Right-angle polyline present
    polylines = [el for el in root.iter() if el.tag.endswith('polyline')]
    assert len(polylines) >= 1
    assert '60°' in out['svg']


def test_vertex_label_collision_avoidance_does_not_overlap_triangle_edges():
    """Vertex labels A, B, C must sit outside the triangle, away from all incident edges."""
    spec = {
        'kind': 'geometry',
        'points': [
            {'id': 'A', 'op': 'coords', 'x': 0, 'y': 4},
            {'id': 'B', 'op': 'coords', 'x': -3, 'y': 0},
            {'id': 'C', 'op': 'coords', 'x': 3, 'y': 0},
        ],
        'segments': [
            {'a': 'A', 'b': 'B'},
            {'a': 'A', 'b': 'C'},
            {'a': 'B', 'b': 'C'},
        ],
    }
    out = render_diagram(spec)
    root = _assert_sanitize_svg_compatible(out['svg'])

    lines = [
        (float(el.attrib['x1']), float(el.attrib['y1']), float(el.attrib['x2']), float(el.attrib['y2']))
        for el in root.iter()
        if el.tag.endswith('line')
    ]
    labels = {
        el.text: (float(el.attrib['x']), float(el.attrib['y']))
        for el in root.iter()
        if el.tag.endswith('text') and el.text in ('A', 'B', 'C')
    }
    assert set(labels.keys()) == {'A', 'B', 'C'}

    def point_to_seg_dist(px: float, py: float, x1: float, y1: float, x2: float, y2: float) -> float:
        dx, dy = x2 - x1, y2 - y1
        t = max(0.0, min(1.0, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)))
        return math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))

    for name, (lx, ly) in labels.items():
        min_d = min(point_to_seg_dist(lx, ly, *seg) for seg in lines)
        assert min_d >= 10.0, f'Label {name} is too close to an edge (dist={min_d:.2f}px)'


def test_function_plot_quadratic_and_reciprocal_asymptote_breaking():
    # 1. Quadratic with geometric overlay
    quad_spec = {
        'kind': 'function_plot',
        'x_range': [-2, 5],
        'y_range': [-5, 6],
        'show_grid': True,
        'curves': [{'expr': 'x**2 - 2*x - 3', 'domain': [-2, 4.5], 'label': 'y=x²-2x-3'}],
        'points': [
            {'id': 'V', 'op': 'coords', 'x': 1, 'y': -4, 'show_dot': True},
            {'id': 'H', 'op': 'coords', 'x': 1, 'y': 0, 'show_label': False},
        ],
        'segments': [{'a': 'V', 'b': 'H', 'style': 'dashed'}],
    }
    res_q = client.post('/diagram/render', json={'spec': quad_spec})
    assert res_q.status_code == 200
    _assert_sanitize_svg_compatible(res_q.json()['svg'])

    # 2. Reciprocal 1/x MUST split into >= 2 polylines with NO vertical crossing artifact at x=0
    recip_spec = {
        'kind': 'function_plot',
        'x_range': [-5, 5],
        'y_range': [-5, 5],
        'show_grid': True,
        'curves': [{'expr': '1/x', 'domain': [-5, 5]}],
    }
    res_r = client.post('/diagram/render', json={'spec': recip_spec})
    assert res_r.status_code == 200
    root = _assert_sanitize_svg_compatible(res_r.json()['svg'])
    polylines = [el for el in root.iter() if el.tag.endswith('polyline')]
    assert len(polylines) == 2, f'Expected 2 disconnected branches for 1/x, got {len(polylines)}'

    # Verify neither polyline contains a huge vertical jump across the plot height
    for pl in polylines:
        coords = [tuple(map(float, pair.split(','))) for pair in pl.attrib['points'].split()]
        for (x1, y1), (x2, y2) in zip(coords, coords[1:]):
            assert abs(y2 - y1) < 160.0, f'Asymptote jump detected: ({x1},{y1}) -> ({x2},{y2})'


@pytest.mark.parametrize(
    'bad_expr',
    [
        '__import__("os").system("echo pwn")',
        'x.__class__.__base__',
        '(lambda t: t)(x)',
        '[x for x in range(5)]',
        'x ** 99',
        'eval("1+1")',
        'open("/etc/passwd")',
        'x; 1+1',
        'a' * 205,
        'sin(x, 2)',
    ],
)
def test_ast_sandbox_blocks_malicious_expressions(bad_expr: str):
    with pytest.raises(DiagramSpecError):
        safe_eval_expr(bad_expr, np.linspace(-2, 2, 10))

    res = client.post(
        '/diagram/render',
        json={
            'spec': {
                'kind': 'function_plot',
                'x_range': [-5, 5],
                'y_range': [-5, 5],
                'curves': [{'expr': bad_expr}],
            }
        },
    )
    assert res.status_code == 422
    assert 'ExpressionError' in res.json()['detail']


def test_chart_bar_and_incomplete_pie_dual_and_line_chart():
    dual_spec = {
        'kind': 'chart',
        'chart_type': 'bar_and_pie',
        'bar': {
            'title': '课外活动人数统计图',
            'y_label': '人数',
            'items': [
                {'label': 'A', 'value': 12},
                {'label': 'B', 'value': 20},
                {'label': 'C', 'value': None, 'display': '?'},
                {'label': 'D', 'value': 8},
            ],
        },
        'pie': {
            'title': '占比分布图',
            'items': [
                {'label': 'A', 'percent': 24},
                {'label': 'B', 'percent': 40},
                {'label': 'C', 'percent': None, 'display': 'm%'},
                {'label': 'D', 'percent': 16},
            ],
        },
    }
    res = client.post('/diagram/render', json={'spec': dual_spec})
    assert res.status_code == 200
    body = res.json()
    assert body['width'] >= 620
    _assert_sanitize_svg_compatible(body['svg'])
    assert 'm%' in body['svg']
    assert '课外活动人数统计图' in body['svg']

    line_spec = {
        'kind': 'chart',
        'chart_type': 'line',
        'title': '月度气温变化',
        'categories': ['1月', '2月', '3月', '4月'],
        'series': [{'name': '平均气温', 'values': [2, 5, 11, 17]}],
    }
    res_l = client.post('/diagram/render', json={'spec': line_spec})
    assert res_l.status_code == 200
    _assert_sanitize_svg_compatible(res_l.json()['svg'])


def test_number_line_open_closed_endpoints_and_intervals():
    spec = {
        'kind': 'number_line',
        'min': -4,
        'max': 5,
        'step': 1,
        'intervals': [
            {'from': -2, 'to': 3, 'from_closed': True, 'to_closed': False, 'shaded': True},
            {'from': 1, 'direction': 'right', 'from_closed': False, 'shaded': False},
        ],
        'points': [{'value': -3, 'closed': True, 'label': 'a'}],
    }
    res = client.post('/diagram/render', json={'spec': spec})
    assert res.status_code == 200
    root = _assert_sanitize_svg_compatible(res.json()['svg'])
    circles = [el for el in root.iter() if el.tag.endswith('circle')]
    fills = {c.attrib.get('fill') for c in circles}
    # Must include both solid closed dot (#0F172A) and hollow open circle (#FFFFFF)
    assert '#0F172A' in fills
    assert '#FFFFFF' in fills


def test_degenerate_geometry_returns_clear_422_errors():
    # 1. Undefined point reference
    r1 = client.post(
        '/diagram/render',
        json={
            'spec': {
                'kind': 'geometry',
                'points': [
                    {'id': 'A', 'op': 'coords', 'x': 0, 'y': 0},
                    {'id': 'E', 'op': 'midpoint', 'a': 'A', 'b': 'D'},
                ],
            }
        },
    )
    assert r1.status_code == 422
    assert "undefined point 'D'" in r1.json()['detail']

    # 2. Parallel lines intersection
    r2 = client.post(
        '/diagram/render',
        json={
            'spec': {
                'kind': 'geometry',
                'points': [
                    {'id': 'A', 'op': 'coords', 'x': 0, 'y': 0},
                    {'id': 'B', 'op': 'coords', 'x': 4, 'y': 0},
                    {'id': 'C', 'op': 'coords', 'x': 0, 'y': 2},
                    {'id': 'D', 'op': 'coords', 'x': 4, 'y': 2},
                    {'id': 'P', 'op': 'line_intersection', 'a1': 'A', 'a2': 'B', 'b1': 'C', 'b2': 'D'},
                ],
            }
        },
    )
    assert r2.status_code == 422
    assert 'parallel' in r2.json()['detail'].lower()

    # 3. Non-intersecting circle and line
    r3 = client.post(
        '/diagram/render',
        json={
            'spec': {
                'kind': 'geometry',
                'points': [
                    {'id': 'O', 'op': 'coords', 'x': 0, 'y': 0},
                    {'id': 'A', 'op': 'coords', 'x': 5, 'y': -2},
                    {'id': 'B', 'op': 'coords', 'x': 5, 'y': 2},
                    {'id': 'Q', 'op': 'circle_line_intersection', 'center': 'O', 'radius': 2, 'a': 'A', 'b': 'B'},
                ],
            }
        },
    )
    assert r3.status_code == 422
    assert 'do not intersect' in r3.json()['detail'].lower()

    # 4. Degenerate coinciding points bounding box
    r4 = client.post(
        '/diagram/render',
        json={
            'spec': {
                'kind': 'geometry',
                'points': [
                    {'id': 'A', 'op': 'coords', 'x': 2, 'y': 2},
                    {'id': 'B', 'op': 'coords', 'x': 2, 'y': 2},
                ],
            }
        },
    )
    assert r4.status_code == 422
    assert 'degenerate' in r4.json()['detail'].lower()


def test_clean_illustration_crop_strips_stray_stem_line_but_preserves_abcd_labels():
    """Verify /image/clean-illustration-crop strips a stray dense top stem line and white margins
    while strictly preserving four colored circular illustrations and their A. B. C. D. labels."""
    w, h = 640, 320
    # Slight off-white paper tint (BGR 238, 240, 244)
    img = np.full((h, w, 3), (238, 240, 244), dtype=np.uint8)

    # Top stray cross-column stem text line (y=28..44, dense characters spanning 75% width)
    for cx in range(55, 560, 22):
        cv2.rectangle(img, (cx, 28), (cx + 14, 44), (30, 30, 30), -1)

    # Main 4 circular colored illustrations (y=82..202, 4 circles of radius 55)
    centers_x = [100, 245, 390, 535]
    colors = [(180, 90, 40), (60, 140, 70), (50, 110, 200), (150, 70, 160)]
    for cx, col in zip(centers_x, colors):
        cv2.circle(img, (cx, 142), 54, col, 4)
        cv2.circle(img, (cx, 142), 24, col, -1)

    # Option labels A. B. C. D. underneath each circle (y=220..238, 4 narrow sparse clusters)
    for cx, lbl in zip(centers_x, ['A.', 'B.', 'C.', 'D.']):
        cv2.putText(img, lbl, (cx - 12, 236), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (20, 20, 20), 2, cv2.LINE_AA)

    res = client.post('/image/clean-illustration-crop', json={'data': _encode_bgr_png(img)})
    assert res.status_code == 200
    body = res.json()
    assert body['trimmed_edges'] is True
    assert body['cleaned_background'] is True

    out = _decode_b64_bgr(body['data'])
    oh, ow = out.shape[:2]

    # Top stray text line (height ~16 + 38px gap + 28px top margin = ~82px) was stripped,
    # while circles (108px) + gap (18px) + A/B/C/D row (18px) + padding (~16px) = ~165..185px remain!
    assert 145 <= oh <= 205, f'Unexpected cropped height {oh}: either failed to strip top stem or stripped A/B/C/D'
    assert ow < w

    # Verify A. B. C. D. bottom row ink is still present in the bottom 25% of the cleaned crop
    bottom_strip = out[int(oh * 0.78) :, :, :]
    bottom_gray = cv2.cvtColor(bottom_strip, cv2.COLOR_BGR2GRAY)
    assert int((bottom_gray < 150).sum()) > 120, 'A. B. C. D. option labels should be preserved'

    # Verify top background corners were lifted close to pure white while colored circles remain vivid
    assert float(out[1, 1].mean()) >= 245.0
    chroma = out.astype(np.int16).max(axis=2) - out.astype(np.int16).min(axis=2)
    assert int((chroma > 45).sum()) > 2000, 'Colored illustration ink should be preserved'
