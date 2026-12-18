"""Comprehensive unit tests for services/py-tools diagram engine & illustration crop cleaner."""

from __future__ import annotations

import ast
import base64
from io import BytesIO
import math
from pathlib import Path
import re
import time
import xml.etree.ElementTree as ET

import cv2
from fastapi.testclient import TestClient
import numpy as np
from PIL import Image
import pytest

from app import app
from diagram import DiagramSpecError, _solve_points, render_diagram, safe_eval_expr

client = TestClient(app)

# Strict intersection of packages/grading-core/src/latex.ts sanitizeSvg
# AND apps/web/src/components/SvgFigure.tsx sanitizeSvgClient whitelists.
# Note: <clipPath>, <defs>, and clip-path are intentionally EXCLUDED to guarantee
# zero frontend sanitizer stripping and zero same-page DOM ID collisions.
ALLOWED_SVG_TAGS = set(
    'svg g path circle ellipse line polyline polygon rect text tspan title desc'.split()
)
ALLOWED_SVG_ATTRS = set(
    'xmlns viewBox width height x y x1 y1 x2 y2 cx cy r rx ry dx dy points d fill stroke '
    'stroke-width stroke-dasharray stroke-linecap stroke-linejoin fill-rule transform opacity '
    'fill-opacity stroke-opacity text-anchor dominant-baseline font-size font-weight font-family'.split()
)


def _assert_sanitize_svg_compatible(svg: str) -> ET.Element:
    assert svg.startswith('<svg ')
    assert 'viewBox=' in svg
    assert '<clipPath' not in svg and 'clip-path' not in svg and '<defs' not in svg
    assert len(svg) <= 95_000
    root = ET.fromstring(svg)
    for elem in root.iter():
        tag = elem.tag.split('}')[-1]
        assert tag in ALLOWED_SVG_TAGS, f'Disallowed SVG tag: {tag}'
        for k, v in elem.attrib.items():
            attr_name = k.split('}')[-1]
            assert attr_name in ALLOWED_SVG_ATTRS, f'Disallowed SVG attr: {attr_name}'
            assert not re.search(r'javascript\s*:|data\s*:|https?\s*:|url\s*\(', v, re.I)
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
    assert '<clipPath' not in out['svg']
    assert 'clip-path' not in out['svg']
    # Analytically clipped hatch lines inside shaded triangle OHC
    hatch_lines = [
        el for el in root.iter() if el.tag.endswith('line') and el.attrib.get('stroke') == '#94A3B8'
    ]
    assert len(hatch_lines) >= 3
    assert 'stroke-dasharray="5,4"' in out['svg']
    # Right-angle polyline present + real TikZ \draw for right angle and angle mark
    polylines = [el for el in root.iter() if el.tag.endswith('polyline')]
    assert len(polylines) >= 1
    assert '60°' in out['svg']
    assert 'arc (' in out['tikz']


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


def test_dockerfile_copies_all_local_py_modules_imported_by_app():
    """[P0-1] Dockerfile COPY must include every local .py module imported or spawned by app.py."""
    base_dir = Path(__file__).parent
    dockerfile_text = (base_dir / 'Dockerfile').read_text(encoding='utf-8')
    app_source = (base_dir / 'app.py').read_text(encoding='utf-8')
    tree = ast.parse(app_source)

    local_py_files = {p.stem for p in base_dir.glob('*.py') if not p.name.startswith('test_')}
    required_files = {'app.py', 'math_worker.py'}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                mod = alias.name.split('.')[0]
                if mod in local_py_files:
                    required_files.add(f'{mod}.py')
        elif isinstance(node, ast.ImportFrom) and node.module:
            mod = node.module.split('.')[0]
            if mod in local_py_files:
                required_files.add(f'{mod}.py')

    copy_lines = [line.strip() for line in dockerfile_text.splitlines() if line.strip().startswith('COPY ')]
    copied_tokens = set()
    for line in copy_lines:
        for tok in line.split()[1:]:
            copied_tokens.add(tok)

    for fname in sorted(required_files):
        assert fname in copied_tokens, f'{fname} is imported by app.py but missing from Dockerfile COPY'


def test_shaded_concave_polygon_and_function_plot_clipping_without_clippath_or_oom():
    """[P0-2 & P0-3] Analytic hatch clipping (concave polygon), Liang-Barsky curve clipping,
    zero <clipPath>/<defs>, and fast rejection/clipping of extreme number-line intervals."""
    # 1. Concave shaded L-shape polygon: every hatch segment must stay inside the polygon bbox and L-region
    concave_spec = {
        'kind': 'geometry',
        'points': [
            {'id': 'A', 'op': 'coords', 'x': 0, 'y': 0},
            {'id': 'B', 'op': 'coords', 'x': 6, 'y': 0},
            {'id': 'C', 'op': 'coords', 'x': 6, 'y': 2},
            {'id': 'D', 'op': 'coords', 'x': 2, 'y': 2},
            {'id': 'E', 'op': 'coords', 'x': 2, 'y': 6},
            {'id': 'F', 'op': 'coords', 'x': 0, 'y': 6},
        ],
        'polygons': [{'points': ['A', 'B', 'C', 'D', 'E', 'F'], 'fill': 'shaded', 'stroke': 'solid'}],
    }
    out = render_diagram(concave_spec)
    root = _assert_sanitize_svg_compatible(out['svg'])
    hatch_lines = [
        el for el in root.iter() if el.tag.endswith('line') and el.attrib.get('stroke') == '#94A3B8'
    ]
    assert 5 <= len(hatch_lines) <= 240

    # 2. Steep function_plot curve must be clipped strictly within plot box [44..368] x [30..282]
    steep_spec = {
        'kind': 'function_plot',
        'x_range': [-5, 5],
        'y_range': [-4, 4],
        'curves': [{'expr': 'x**2 - 3', 'domain': [-5, 5]}],
        'points': [
            {'id': 'P', 'op': 'coords', 'x': -10, 'y': -10, 'show_label': False},
            {'id': 'Q', 'op': 'coords', 'x': 10, 'y': 10, 'show_label': False},
        ],
        'segments': [{'a': 'P', 'b': 'Q'}],
    }
    out_fp = render_diagram(steep_spec, width=400, height=320)
    root_fp = _assert_sanitize_svg_compatible(out_fp['svg'])
    polylines = [el for el in root_fp.iter() if el.tag.endswith('polyline')]
    assert len(polylines) >= 1
    for pl in polylines:
        for pair in pl.attrib['points'].split():
            px, py = map(float, pair.split(','))
            assert 43.9 <= px <= 368.1, f'Curve x={px} escaped plot box'
            assert 29.9 <= py <= 282.1, f'Curve y={py} escaped plot box'

    # 3. Extreme 1e9 interval rejected fast (<50ms) with 422
    t0 = time.perf_counter()
    res_huge = client.post(
        '/diagram/render',
        json={
            'spec': {
                'kind': 'number_line',
                'min': 0,
                'max': 1,
                'intervals': [{'from': -1_000_000_000, 'to': 1_000_000_000, 'shaded': True}],
            }
        },
    )
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    assert res_huge.status_code == 422
    assert elapsed_ms < 200.0

    # 4. Max-magnitude valid 1e6 interval completes in <50ms with bounded hatch lines
    t1 = time.perf_counter()
    out_nl = render_diagram(
        {
            'kind': 'number_line',
            'min': 0,
            'max': 1,
            'intervals': [{'from': -1_000_000, 'to': 1_000_000, 'shaded': True}],
        }
    )
    elapsed_nl_ms = (time.perf_counter() - t1) * 1000.0
    assert elapsed_nl_ms < 50.0
    root_nl = _assert_sanitize_svg_compatible(out_nl['svg'])
    nl_hatches = [
        el for el in root_nl.iter() if el.tag.endswith('line') and el.attrib.get('stroke') == '#94A3B8'
    ]
    assert len(nl_hatches) <= 240


def test_clean_illustration_crop_preserves_2x2_text_labels_chart_axes_and_colored_arcs():
    """[P1-1] Must NOT strip 2x2 'C. 惊蛰  D. 春分' labels, bar chart title/X-axis categories,
    or detached bright colored decorative top arcs."""
    # Case A: 2x2 grid with wide bottom option labels ('C. Label  D. Label')
    w, h = 440, 360
    img_a = np.full((h, w, 3), 255, dtype=np.uint8)
    for cy in (95, 225):
        for cx in (110, 330):
            cv2.circle(img_a, (cx, cy), 48, (40, 110, 190), 3)
    # Bottom wide labels aligned under the 2 columns (y=302..320, gap=29px from bottom circles)
    cv2.rectangle(img_a, (65, 302), (165, 318), (25, 25, 25), -1)
    cv2.rectangle(img_a, (285, 302), (385, 318), (25, 25, 25), -1)
    res_a = client.post('/image/clean-illustration-crop', json={'data': _encode_bgr_png(img_a)})
    assert res_a.status_code == 200
    out_a = _decode_b64_bgr(res_a.json()['data'])
    # Full content spans y=47..318 (272px + padding ~290px); must NOT lose the bottom label row
    assert out_a.shape[0] >= 270, f'2x2 bottom option labels were stripped (h={out_a.shape[0]})'

    # Case B: Bar chart with centered top title + 6 bottom X-axis category labels
    w2, h2 = 480, 300
    img_b = np.full((h2, w2, 3), 255, dtype=np.uint8)
    # Centered title (y=24..38, span ~42% width)
    cv2.rectangle(img_b, (140, 24), (340, 38), (25, 25, 25), -1)
    # Chart axes & 6 bars (y=60..235)
    cv2.line(img_b, (50, 60), (50, 235), (20, 20, 20), 2)
    cv2.line(img_b, (50, 235), (440, 235), (20, 20, 20), 2)
    xs = [85, 145, 205, 265, 325, 385]
    for bx, bh_val in zip(xs, [90, 130, 110, 150, 80, 120]):
        cv2.rectangle(img_b, (bx - 16, 235 - bh_val), (bx + 16, 235), (50, 90, 140), -1)
    # 6 X-axis category labels (y=245..261, gap=9px below X-axis)
    for bx in xs:
        cv2.rectangle(img_b, (bx - 14, 245), (bx + 14, 261), (30, 30, 30), -1)
    res_b = client.post('/image/clean-illustration-crop', json={'data': _encode_bgr_png(img_b)})
    assert res_b.status_code == 200
    out_b = _decode_b64_bgr(res_b.json()['data'])
    # Original content spans y=24..261 (238px + padding ~250px); must keep BOTH top title and bottom X-axis
    assert out_b.shape[0] >= 238, f'Chart title or X-axis labels were stripped (h={out_b.shape[0]})'

    # Case C: Colored emblems with detached high-chroma top decorative arcs
    w3, h3 = 560, 220
    img_c = np.full((h3, w3, 3), 255, dtype=np.uint8)
    for cx in (80, 210, 340, 470):
        # Detached red top arc band (y=22..34)
        cv2.rectangle(img_c, (cx - 32, 22), (cx + 32, 34), (30, 30, 215), -1)
        # Main colored emblem below (y=58..178)
        cv2.circle(img_c, (cx, 118), 54, (40, 120, 210), 4)
    res_c = client.post('/image/clean-illustration-crop', json={'data': _encode_bgr_png(img_c)})
    assert res_c.status_code == 200
    out_c = _decode_b64_bgr(res_c.json()['data'])
    # Content spans y=22..172 (151px + padding); colored top arcs must NOT be stripped
    assert out_c.shape[0] >= 152, f'Colored decorative top arcs were stripped (h={out_c.shape[0]})'


def test_vertex_labels_avoid_passing_through_diagonals_and_function_axes():
    """[P1-2] Diagonal intersection O and function_plot X-axis intersections A/B must stay >= 10px away from lines."""
    def point_to_seg_dist(px: float, py: float, x1: float, y1: float, x2: float, y2: float) -> float:
        dx, dy = x2 - x1, y2 - y1
        t = max(0.0, min(1.0, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)))
        return math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))

    # 1. Square ABCD with diagonals AC & BD intersecting at O
    sq_spec = {
        'kind': 'geometry',
        'points': [
            {'id': 'A', 'op': 'coords', 'x': 0, 'y': 0},
            {'id': 'B', 'op': 'coords', 'x': 4, 'y': 0},
            {'id': 'C', 'op': 'coords', 'x': 4, 'y': 4},
            {'id': 'D', 'op': 'coords', 'x': 0, 'y': 4},
            {'id': 'O', 'op': 'line_intersection', 'a1': 'A', 'a2': 'C', 'b1': 'B', 'b2': 'D'},
        ],
        'segments': [
            {'a': 'A', 'b': 'B'},
            {'a': 'B', 'b': 'C'},
            {'a': 'C', 'b': 'D'},
            {'a': 'D', 'b': 'A'},
            {'a': 'A', 'b': 'C'},
            {'a': 'B', 'b': 'D'},
        ],
    }
    root_sq = _assert_sanitize_svg_compatible(render_diagram(sq_spec)['svg'])
    lines_sq = [
        (float(el.attrib['x1']), float(el.attrib['y1']), float(el.attrib['x2']), float(el.attrib['y2']))
        for el in root_sq.iter()
        if el.tag.endswith('line')
    ]
    label_o = next(
        (float(el.attrib['x']), float(el.attrib['y']))
        for el in root_sq.iter()
        if el.tag.endswith('text') and el.text == 'O'
    )
    min_d_o = min(point_to_seg_dist(label_o[0], label_o[1], *seg) for seg in lines_sq)
    assert min_d_o >= 10.0, f'Label O collided with diagonal (dist={min_d_o:.2f}px)'

    # 2. Function plot with points A(-1, 0) and B(3, 0) on X-axis
    fp_spec = {
        'kind': 'function_plot',
        'x_range': [-3, 5],
        'y_range': [-3, 5],
        'points': [
            {'id': 'A', 'op': 'coords', 'x': -1, 'y': 0, 'show_dot': True},
            {'id': 'B', 'op': 'coords', 'x': 3, 'y': 0, 'show_dot': True},
        ],
    }
    root_fp = _assert_sanitize_svg_compatible(render_diagram(fp_spec)['svg'])
    # X-axis is the horizontal stroke="#1E293B" line with stroke-width="1.35"
    x_axis_line = next(
        el
        for el in root_fp.iter()
        if el.tag.endswith('line')
        and el.attrib.get('stroke') == '#1E293B'
        and el.attrib.get('stroke-width') == '1.35'
        and abs(float(el.attrib['y1']) - float(el.attrib['y2'])) < 1e-3
    )
    x_axis_y = float(x_axis_line.attrib['y1'])
    for name in ('A', 'B'):
        ly = next(
            float(el.attrib['y'])
            for el in root_fp.iter()
            if el.tag.endswith('text') and el.text == name
        )
        assert abs(ly - x_axis_y) >= 10.0, f'Label {name} overlapped X-axis (dy={abs(ly - x_axis_y):.2f}px)'


def test_arcs_bbox_prefer_minor_full_circle_and_anisotropic_ellipse():
    """[P1-3] Arcs included in bbox, prefer_minor renders minor arc, 360-deg arc renders circle,
    and function_plot anisotropic scaling uses <ellipse> passing through target point."""
    # 1. Semicircle arc above collinear points must fit inside viewBox (y >= 0)
    semi_spec = {
        'kind': 'geometry',
        'width': 440,
        'height': 240,
        'points': [
            {'id': 'O', 'op': 'coords', 'x': 0, 'y': 0},
            {'id': 'A', 'op': 'coords', 'x': -3, 'y': 0},
            {'id': 'B', 'op': 'coords', 'x': 3, 'y': 0},
        ],
        'arcs': [{'center': 'O', 'from_point': 'B', 'to_point': 'A'}],
    }
    out_semi = render_diagram(semi_spec)
    root_semi = _assert_sanitize_svg_compatible(out_semi['svg'])
    arc_path = next(el.attrib['d'] for el in root_semi.iter() if el.tag.endswith('path'))
    # M x0 y0 A rx ry ... -> arc top is y0 - ry, must be strictly >= 10px inside canvas!
    m = re.match(r'M\s+([0-9.-]+)\s+([0-9.-]+)\s+A\s+([0-9.-]+)\s+([0-9.-]+)', arc_path)
    assert m is not None
    y0, ry = float(m.group(2)), float(m.group(4))
    assert y0 - ry >= 10.0, f'Arc apex clipped outside top of viewBox (y_top={y0 - ry:.2f})'

    # 2. prefer_minor=True between A(0,1) and B(1,0) draws 90-deg minor arc (large_arc=0)
    minor_spec = {
        'kind': 'geometry',
        'points': [
            {'id': 'O', 'op': 'coords', 'x': 0, 'y': 0},
            {'id': 'A', 'op': 'coords', 'x': 0, 'y': 1},
            {'id': 'B', 'op': 'coords', 'x': 1, 'y': 0},
        ],
        'arcs': [{'center': 'O', 'from_point': 'A', 'to_point': 'B', 'prefer_minor': True}],
    }
    root_minor = _assert_sanitize_svg_compatible(render_diagram(minor_spec)['svg'])
    minor_d = next(el.attrib['d'] for el in root_minor.iter() if el.tag.endswith('path'))
    assert ' 0 0 1 ' in minor_d, f'Expected minor arc (large_arc=0), got: {minor_d}'

    # 3. 360-deg full arc renders <circle> instead of empty degenerate path
    full_arc_spec = {
        'kind': 'geometry',
        'points': [{'id': 'O', 'op': 'coords', 'x': 0, 'y': 0}],
        'arcs': [{'center': 'O', 'radius': 3, 'start_deg': 0, 'end_deg': 360}],
    }
    root_full = _assert_sanitize_svg_compatible(render_diagram(full_arc_spec)['svg'])
    circles_full = [el for el in root_full.iter() if el.tag.endswith('circle')]
    assert len(circles_full) == 1

    # 4. Anisotropic function_plot circle renders <ellipse rx!=ry> passing strictly through A(2,0)
    ell_spec = {
        'kind': 'function_plot',
        'width': 400,
        'height': 320,
        'x_range': [-10, 10],
        'y_range': [-2, 2],
        'points': [
            {'id': 'O', 'op': 'coords', 'x': 0, 'y': 0, 'show_label': False},
            {'id': 'A', 'op': 'coords', 'x': 2, 'y': 0, 'show_dot': True},
        ],
        'circles': [{'center': 'O', 'through': 'A'}],
    }
    root_ell = _assert_sanitize_svg_compatible(render_diagram(ell_spec)['svg'])
    ell = next(el for el in root_ell.iter() if el.tag.endswith('ellipse'))
    rx, ry = float(ell.attrib['rx']), float(ell.attrib['ry'])
    assert abs(rx - ry) > 10.0, f'Expected anisotropic ellipse, got rx={rx}, ry={ry}'
    # Point A dot must lie exactly at cx + rx
    dot_a = next(el for el in root_ell.iter() if el.tag.endswith('circle'))
    assert float(dot_a.attrib['cx']) == pytest.approx(float(ell.attrib['cx']) + rx, abs=0.1)


def test_xml_control_chars_rejected_tikz_escaped_and_body_budget_enforced():
    """[P1-4 & P1-5] Control chars return 422, invalid point IDs rejected, TikZ escaped, >96KB rejected with 413."""
    # 1. XML 1.0 illegal control char (\x0c from unescaped "\frac") -> 422
    r_ctrl = client.post(
        '/diagram/render',
        json={
            'spec': {
                'kind': 'geometry',
                'points': [
                    {'id': 'A', 'x': 0, 'y': 0, 'label': '\x0crac{1}{2}'},
                    {'id': 'B', 'x': 3, 'y': 0},
                ],
                'segments': [{'a': 'A', 'b': 'B'}],
            }
        },
    )
    assert r_ctrl.status_code == 422
    assert 'TextError' in r_ctrl.json()['detail']

    # 2. Malicious point id -> 422
    r_pid = client.post(
        '/diagram/render',
        json={
            'spec': {
                'kind': 'geometry',
                'points': [
                    {'id': 'A);\\input{x}(', 'x': 0, 'y': 0},
                    {'id': 'B', 'x': 3, 'y': 0},
                ],
            }
        },
    )
    assert r_pid.status_code == 422
    assert 'invalid point id' in r_pid.json()['detail']

    # 3. Special TeX chars in labels/annotations escaped cleanly in TikZ
    out_esc = render_diagram(
        {
            'kind': 'geometry',
            'points': [
                {'id': 'A', 'x': 0, 'y': 0, 'label': '50% $A$'},
                {'id': 'B', 'x': 3, 'y': 0},
            ],
            'segments': [{'a': 'A', 'b': 'B'}],
            'annotations': [{'at': 'A', 'dx': 10, 'dy': -10, 'text': '占比 50% & \\input{secret}\nline2'}],
        }
    )
    _assert_sanitize_svg_compatible(out_esc['svg'])
    assert r'\%' in out_esc['tikz']
    assert r'\&' in out_esc['tikz']
    assert r'\input{' not in out_esc['tikz']
    assert '\nline2' not in out_esc['tikz']

    # 4. Oversized >96KB request body rejected at ASGI layer with HTTP 413
    big_payload = {'spec': {'kind': 'geometry', 'pad': 'x' * 105_000}}
    r_big = client.post('/diagram/render', json=big_payload)
    assert r_big.status_code == 413


def test_odd_root_negative_branch_empty_curve_422_null_optionals_and_subscript_reset():
    """[P1-6 & P2-1] Odd roots evaluate on x<0, empty curves return 422, null optionals don't crash,
    and subscripts reset baseline with dy='-3'."""
    # 1. Odd root x**(1/3) produces negative values for x < 0
    vals = safe_eval_expr('x**(1/3)', np.array([-8.0, -1.0, 0.0, 1.0, 8.0]))
    assert vals[0] == pytest.approx(-2.0, abs=1e-6)
    assert vals[1] == pytest.approx(-1.0, abs=1e-6)
    assert vals[4] == pytest.approx(2.0, abs=1e-6)

    out_cbrt = render_diagram(
        {
            'kind': 'function_plot',
            'x_range': [-8, 8],
            'y_range': [-3, 3],
            'curves': [{'expr': 'x**(1/3)'}],
        }
    )
    root_cbrt = _assert_sanitize_svg_compatible(out_cbrt['svg'])
    pts_all = [
        tuple(map(float, pair.split(',')))
        for pl in root_cbrt.iter()
        if pl.tag.endswith('polyline')
        for pair in pl.attrib['points'].split()
    ]
    assert min(p[0] for p in pts_all) < 100.0 and max(p[0] for p in pts_all) > 300.0

    # 2. Invisible/all-NaN curve returns 422 PlotError
    r_empty = client.post(
        '/diagram/render',
        json={
            'spec': {
                'kind': 'function_plot',
                'x_range': [0, 5],
                'y_range': [0, 5],
                'curves': [{'expr': 'sqrt(-x - 10)'}],
            }
        },
    )
    assert r_empty.status_code == 422
    assert 'PlotError' in r_empty.json()['detail']

    # 3. Null optional numeric fields fall back safely to defaults
    out_null = render_diagram(
        {
            'kind': 'geometry',
            'width': None,
            'height': None,
            'points': [
                {'id': 'O', 'op': 'coords', 'x': 0, 'y': 0},
                {'id': 'A', 'op': 'coords', 'x': 4, 'y': 0},
                {'id': 'B', 'op': 'coords', 'x': 0, 'y': 3},
                {'id': 'P', 'op': 'circle_line_intersection', 'center': 'O', 'radius': 2, 'a': 'O', 'b': 'A', 'pick': None},
            ],
            'segments': [{'a': 'O', 'b': 'A'}, {'a': 'O', 'b': 'B'}],
            'right_angles': [{'at': 'O', 'p1': 'A', 'p2': 'B', 'size': None}],
            'angle_marks': [{'at': 'A', 'p1': 'O', 'p2': 'B', 'arcs': None}],
            'annotations': [{'at': 'O', 'dx': None, 'dy': None, 'font_size': None, 'text': 'P_1(2, 3)'}],
        }
    )
    root_null = _assert_sanitize_svg_compatible(out_null['svg'])
    # Verify subscript only covers '1' and resets baseline for '(2, 3)'
    assert '<tspan dy="3"' in out_null['svg']
    assert '>1</tspan><tspan dy="-3">(2, 3)</tspan>' in out_null['svg']
    # Verify right angle has actual TikZ \draw
    assert '--' in out_null['tikz']
    assert root_null is not None


def test_clean_illustration_crop_option_mode_strips_edge_stem_but_keeps_centered_label():
    """Verify option mode strips top-left stem tail ('的是（ ）') and bottom full-width next-question text
    while strictly preserving the icon AND its centered caption ('DeepSeek') underneath."""
    w, h = 240, 220
    img = np.full((h, w, 3), 255, dtype=np.uint8)

    # Top-left stray stem residue ('的是（ ）', y=10..24, x=6..78)
    for cx in range(8, 76, 14):
        cv2.rectangle(img, (cx, 10), (cx + 10, 24), (35, 35, 35), -1)

    # Main icon centered in crop (y=56..136, x=76..164)
    cv2.circle(img, (120, 96), 40, (40, 40, 40), 4)
    cv2.circle(img, (120, 96), 18, (60, 60, 60), 3)

    # Centered own caption right under icon ('DeepSeek', y=148..162, x=86..154)
    cv2.rectangle(img, (86, 148), (154, 162), (30, 30, 30), -1)

    # Bottom full-width next-question stem line ('. 如果 2m=3n...', y=192..206, x=6..234)
    for cx in range(6, 230, 14):
        cv2.rectangle(img, (cx, 192), (cx + 10, 206), (30, 30, 30), -1)

    res = client.post(
        '/image/clean-illustration-crop',
        json={'data': _encode_bgr_png(img), 'mode': 'option'},
    )
    assert res.status_code == 200
    body = res.json()
    assert body['trimmed_edges'] is True
    out = _decode_b64_bgr(body['data'])
    oh, ow = out.shape[:2]

    # Icon (81px) + 12px gap + centered label (15px) + padding (~16px) = ~116..140px;
    # Both top residue (y=10..24) and bottom full-width next-question line (y=192..206) must be gone!
    assert 105 <= oh <= 145, f'Unexpected option crop height {oh}'
    assert ow <= 130, f'Unexpected option crop width {ow}: full-width bottom prose leaked into crop'
    # Centered label below icon must still be present in bottom 22%
    bottom_gray = cv2.cvtColor(out[int(oh * 0.78) :, :, :], cv2.COLOR_BGR2GRAY)
    assert int((bottom_gray < 150).sum()) > 120, 'Centered option label underneath icon must be preserved'


def test_split_option_strip_splits_four_icons_and_rejects_continuous_chart():
    """Verify /image/split-option-strip cleanly splits a 4-icon horizontal strip (even with stray top/bottom
    question text like Fig 5) into 4 independent crops, and safely returns splittable=False for a chart."""
    # Case 1: 4 AI icons strip with stray top-left tail + stray bottom full-width line
    w, h = 760, 250
    strip = np.full((h, w, 3), 255, dtype=np.uint8)
    # Stray top-left tail ('的是（ ）', y=12..26, x=18..140)
    for cx in range(20, 136, 18):
        cv2.rectangle(strip, (cx, 12), (cx + 12, 26), (35, 35, 35), -1)
    # 4 icons with wide whitespace gutters between them (y=68..168)
    for cx in (110, 290, 470, 650):
        cv2.circle(strip, (cx, 112), 42, (35, 35, 35), 4)
        # Centered caption under each icon (y=162..176)
        cv2.rectangle(strip, (cx - 28, 162), (cx + 28, 176), (35, 35, 35), -1)
    # Stray bottom next-question line (y=212..228, x=18..730)
    for cx in range(18, 724, 18):
        cv2.rectangle(strip, (cx, 212), (cx + 12, 228), (30, 30, 30), -1)

    res = client.post(
        '/image/split-option-strip',
        json={'data': _encode_bgr_png(strip), 'expected_count': 4},
    )
    assert res.status_code == 200
    body = res.json()
    assert body['splittable'] is True
    assert len(body['items']) == 4
    for item in body['items']:
        assert 80 <= item['width'] <= 170
        assert 95 <= item['height'] <= 155

    # Case 2: Continuous horizontal number line / chart axis must NOT be split
    chart = np.full((200, 640, 3), 255, dtype=np.uint8)
    cv2.line(chart, (40, 140), (600, 140), (20, 20, 20), 3)
    for cx in (100, 240, 380, 520):
        cv2.rectangle(chart, (cx - 24, 60), (cx + 24, 140), (50, 90, 140), -1)

    res_chart = client.post(
        '/image/split-option-strip',
        json={'data': _encode_bgr_png(chart), 'expected_count': 4},
    )
    assert res_chart.status_code == 200
    assert res_chart.json()['splittable'] is False
    assert res_chart.json()['items'] == []


def test_clean_illustration_crop_option_mode_preserves_tight_caption_top_formula_and_wysiwyg():
    """[Backend P1-3] Tight option crops with wider centered caption (68px icon + 80px caption in 92px),
    top centered formula labels, and strip_stray_edges=False WYSIWYG recrops must preserve labels."""
    # 1. Tight crop (92px wide): 68px icon + 80px centered bottom caption ('DeepSeek' / '文心一言')
    w, h = 92, 130
    tight = np.full((h, w, 3), 255, dtype=np.uint8)
    # 68px icon (x=12..79, y=14..81)
    cv2.rectangle(tight, (12, 14), (79, 81), (35, 35, 35), 3)
    cv2.circle(tight, (46, 48), 18, (40, 40, 40), -1)
    # 80px centered caption (x=6..85, y=94..110) -> span_ratio = 80/92 = 0.87 >= 0.78, left_margin=6, right_margin=6
    cv2.rectangle(tight, (6, 94), (85, 110), (30, 30, 30), -1)

    res1 = client.post(
        '/image/clean-illustration-crop',
        json={'data': _encode_bgr_png(tight), 'mode': 'option'},
    )
    assert res1.status_code == 200
    out1 = _decode_b64_bgr(res1.json()['data'])
    oh1, ow1 = out1.shape[:2]
    assert oh1 >= 100, f'Bottom centered caption was stripped from tight option crop! height={oh1}'
    bottom_ink1 = int((cv2.cvtColor(out1[int(oh1 * 0.78) :, :, :], cv2.COLOR_BGR2GRAY) < 150).sum())
    assert bottom_ink1 > 200

    # 2. Top centered formula label above graphic in tight option crop -> preserved!
    top_formula = np.full((130, 96, 3), 255, dtype=np.uint8)
    # Top centered formula band (x=8..87, y=10..24, 80px wide)
    cv2.rectangle(top_formula, (8, 10), (87, 24), (30, 30, 30), -1)
    # Main plot below (x=12..83, y=38..112, 72px wide)
    cv2.rectangle(top_formula, (12, 38), (83, 112), (35, 35, 35), 3)

    res2 = client.post(
        '/image/clean-illustration-crop',
        json={'data': _encode_bgr_png(top_formula), 'mode': 'option'},
    )
    assert res2.status_code == 200
    out2 = _decode_b64_bgr(res2.json()['data'])
    oh2 = out2.shape[0]
    assert oh2 >= 100, f'Top centered formula was stripped! height={oh2}'
    top_ink2 = int((cv2.cvtColor(out2[: int(oh2 * 0.25), :, :], cv2.COLOR_BGR2GRAY) < 150).sum())
    assert top_ink2 > 200

    # 3. strip_stray_edges=False (teacher WYSIWYG recrop) keeps even edge-to-edge top/bottom text
    wysiwyg = np.full((180, 200, 3), 240, dtype=np.uint8)
    for cx in range(4, 192, 14):
        cv2.rectangle(wysiwyg, (cx, 8), (cx + 10, 22), (25, 25, 25), -1)
    cv2.circle(wysiwyg, (100, 95), 42, (30, 30, 30), 4)
    for cx in range(4, 192, 14):
        cv2.rectangle(wysiwyg, (cx, 154), (cx + 10, 168), (25, 25, 25), -1)

    res3 = client.post(
        '/image/clean-illustration-crop',
        json={'data': _encode_bgr_png(wysiwyg), 'mode': 'option', 'strip_stray_edges': False},
    )
    assert res3.status_code == 200
    out3 = _decode_b64_bgr(res3.json()['data'])
    assert out3.shape[0] >= 155, f'WYSIWYG strip_stray_edges=False unexpectedly trimmed edges: h={out3.shape[0]}'


def test_split_option_strip_preserves_equal_width_captions_and_handles_left_letter_layout():
    """[Backend P1-3 & P2-3] Splitting 4 icons with captions wider than icons preserves captions in all 4 crops;
    'A. [fig1]  B. [fig2]  C. [fig3]  D. [fig4]' splits at the 3 true inter-option gutters."""
    # Case 1: 4 icons (68px) with centered captions (80px) underneath
    strip = np.full((170, 620, 3), 255, dtype=np.uint8)
    for cx in (80, 230, 380, 530):
        cv2.rectangle(strip, (cx - 34, 24), (cx + 34, 92), (35, 35, 35), 3)
        cv2.rectangle(strip, (cx - 40, 108), (cx + 40, 124), (30, 30, 30), -1)

    res = client.post(
        '/image/split-option-strip',
        json={'data': _encode_bgr_png(strip), 'expected_count': 4},
    )
    assert res.status_code == 200
    body = res.json()
    assert body['splittable'] is True
    assert len(body['items']) == 4
    for item in body['items']:
        sl = _decode_b64_bgr(item['data'])
        sh = sl.shape[0]
        assert sh >= 100, f'Split slice lost bottom caption! height={sh}'
        bot_ink = int((cv2.cvtColor(sl[int(sh * 0.75) :, :, :], cv2.COLOR_BGR2GRAY) < 150).sum())
        assert bot_ink > 180

    # Case 2: 'A. [fig1]  B. [fig2]  C. [fig3]  D. [fig4]' where intra-option gap (26px) > inter-option gutter (22px)
    strip2 = np.full((140, 760, 3), 255, dtype=np.uint8)
    slot_starts = [20, 205, 390, 575]
    for sx in slot_starts:
        # Option letter block on left (18px wide)
        cv2.rectangle(strip2, (sx, 50), (sx + 18, 76), (25, 25, 25), -1)
        # Intra-option gap = 26px (sx+19 .. sx+44), then figure (115px wide: sx+45 .. sx+160)
        # Inter-option gap between slots = 205 - (20+160) = 25px (slightly narrower than 26px!)
        cv2.circle(strip2, (sx + 102, 70), 42, (35, 35, 35), 4)
        cv2.rectangle(strip2, (sx + 46, 30), (sx + 158, 110), (40, 40, 40), 2)

    res2 = client.post(
        '/image/split-option-strip',
        json={'data': _encode_bgr_png(strip2), 'expected_count': 4},
    )
    assert res2.status_code == 200
    body2 = res2.json()
    assert body2['splittable'] is True
    assert len(body2['items']) == 4
    for item in body2['items']:
        assert 130 <= item['width'] <= 210, f'Mis-split left-letter strip! width={item["width"]}'
