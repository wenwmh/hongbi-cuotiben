"""Deterministic, sandboxed mathematical diagram compiler (SVG + TikZ).

Supports four declarative scene kinds:
- geometry: plane/wireframe geometry with topological point construction,
  right-angle squares, angle marks, shaded polygons, collision-free vertex labels
- function_plot: Cartesian axes, grids, AST-sandboxed curves with asymptote
  discontinuity breaking, and optional geometric overlays
- chart: bar, pie, bar_and_pie dual charts, and line charts
- number_line: number lines with open/closed points and inequality intervals

All emitted SVG tags and attributes strictly obey @hongbi/grading-core's
sanitizeSvg whitelist (no <style>, <pattern>, <script>, or external URLs).
"""

from __future__ import annotations

import ast
from dataclasses import dataclass
import html
import math
from typing import Any

import numpy as np

# ── Academic Visual Palette ──────────────────────────────────────────────────

STROKE_MAIN = '#0F172A'
STROKE_AUX = '#334155'
STROKE_CURVE = '#16324F'
STROKE_GRID = '#E2E8F0'
STROKE_AXIS = '#1E293B'
FILL_SHADE = '#CBD5E1'
STROKE_HATCH = '#94A3B8'
TEXT_COLOR = '#0F172A'
TEXT_MUTED = '#475569'
FONT_MATH = 'Georgia, Times New Roman, serif'
FONT_UI = 'sans-serif'

CHART_PALETTE = (
    '#16324F',
    '#2B5B84',
    '#4A7C9B',
    '#64748B',
    '#94A3B8',
    '#CBD5E1',
    '#334155',
    '#0F172A',
)

MAX_EXPR_LEN = 200
MAX_AST_NODES = 80
MAX_AST_DEPTH = 16
MAX_EXPONENT = 20.0
MAX_POINTS = 64
MAX_SEGMENTS = 128
MAX_CURVES = 24
MAX_ANNOTATIONS = 64
EPS = 1e-9


class DiagramSpecError(ValueError):
    """Actionable 422-safe validation or geometry solver error."""

    def __init__(self, message: str):
        clean = ' '.join(str(message).split())
        if len(clean) > 195:
            clean = clean[:192] + '...'
        super().__init__(clean)


def _xml_esc(text: str) -> str:
    return html.escape(str(text), quote=True)


def _fmt(v: float) -> str:
    if abs(v) < 1e-9:
        v = 0.0
    s = f'{v:.2f}'
    if '.' in s:
        s = s.rstrip('0').rstrip('.')
    return '0' if s == '-0' else s


def _fmt_num_label(v: float) -> str:
    if abs(v - round(v)) < 1e-6:
        return str(int(round(v)))
    s = f'{v:.2f}'.rstrip('0').rstrip('.')
    return '0' if s == '-0' else s


def _safe_color(raw: Any, default: str) -> str:
    if not isinstance(raw, str):
        return default
    c = raw.strip()
    if len(c) in (4, 7) and c.startswith('#') and all(ch in '0123456789abcdefABCDEF' for ch in c[1:]):
        return c
    return default


def _as_finite_float(val: Any, name: str) -> float:
    if isinstance(val, bool):
        raise DiagramSpecError(f'Invalid number for {name}')
    if isinstance(val, (int, float)):
        f = float(val)
        if not math.isfinite(f):
            raise DiagramSpecError(f'Non-finite number for {name}')
        return f
    if isinstance(val, str) and val.strip():
        arr = safe_eval_expr(val.strip(), np.array([0.0], dtype=np.float64), allow_x=False)
        f = float(arr[0])
        if not math.isfinite(f):
            raise DiagramSpecError(f'Expression for {name} evaluated to non-finite value')
        return f
    raise DiagramSpecError(f'Missing or invalid numeric value for {name}')


# ── Safe AST Math Expression Evaluator ───────────────────────────────────────

_ALLOWED_FUNCS = {
    'sin': np.sin,
    'cos': np.cos,
    'tan': np.tan,
    'asin': np.arcsin,
    'acos': np.arccos,
    'atan': np.arctan,
    'sqrt': np.sqrt,
    'abs': np.abs,
    'exp': np.exp,
    'log': np.log,
    'ln': np.log,
}

_ALLOWED_CONSTS = {
    'pi': math.pi,
    'e': math.e,
}


def _check_ast_safety(node: ast.AST, allow_x: bool) -> ast.Expression:
    if not isinstance(node, ast.Expression):
        raise DiagramSpecError('ExpressionError: must be a single mathematical expression')

    count = 0

    def walk(cur: ast.AST, depth: int) -> None:
        nonlocal count
        count += 1
        if count > MAX_AST_NODES:
            raise DiagramSpecError('ExpressionError: expression too complex')
        if depth > MAX_AST_DEPTH:
            raise DiagramSpecError('ExpressionError: expression nesting too deep')

        if isinstance(cur, ast.Expression):
            walk(cur.body, depth + 1)
        elif isinstance(cur, ast.Constant):
            if isinstance(cur.value, bool) or not isinstance(cur.value, (int, float)):
                raise DiagramSpecError('ExpressionError: only numeric constants are allowed')
            if not math.isfinite(float(cur.value)):
                raise DiagramSpecError('ExpressionError: non-finite constant')
        elif isinstance(cur, ast.Name):
            if cur.id == 'x':
                if not allow_x:
                    raise DiagramSpecError("ExpressionError: variable 'x' not allowed in constant field")
            elif cur.id not in _ALLOWED_CONSTS:
                raise DiagramSpecError(f"ExpressionError: unsupported identifier '{cur.id}'")
        elif isinstance(cur, ast.UnaryOp):
            if not isinstance(cur.op, (ast.UAdd, ast.USub)):
                raise DiagramSpecError('ExpressionError: unsupported unary operator')
            walk(cur.operand, depth + 1)
        elif isinstance(cur, ast.BinOp):
            if not isinstance(cur.op, (ast.Add, ast.Sub, ast.Mult, ast.Div, ast.Pow)):
                raise DiagramSpecError('ExpressionError: unsupported binary operator')
            walk(cur.left, depth + 1)
            walk(cur.right, depth + 1)
        elif isinstance(cur, ast.Call):
            if cur.keywords:
                raise DiagramSpecError('ExpressionError: keyword arguments are not allowed')
            if not isinstance(cur.func, ast.Name) or cur.func.id not in _ALLOWED_FUNCS:
                fname = cur.func.id if isinstance(cur.func, ast.Name) else type(cur.func).__name__
                raise DiagramSpecError(f"ExpressionError: disallowed function '{fname}'")
            max_args = 2 if cur.func.id == 'log' else 1
            if not (1 <= len(cur.args) <= max_args):
                raise DiagramSpecError(f"ExpressionError: invalid argument count for '{cur.func.id}'")
            for arg in cur.args:
                walk(arg, depth + 1)
        else:
            raise DiagramSpecError(f'ExpressionError: disallowed syntax {type(cur).__name__}')

    walk(node, 0)
    return node


def safe_eval_expr(expr: str, x_vals: np.ndarray, *, allow_x: bool = True) -> np.ndarray:
    """Evaluate a mathematical expression over numpy array x_vals via strict AST whitelist."""
    if not isinstance(expr, str):
        raise DiagramSpecError('ExpressionError: expression must be a string')
    raw = expr.strip()
    if not raw:
        raise DiagramSpecError('ExpressionError: expression cannot be empty')
    if len(raw) > MAX_EXPR_LEN:
        raise DiagramSpecError(f'ExpressionError: expression exceeds {MAX_EXPR_LEN} characters')
    if any(ch in raw for ch in (';', '\n', '\r', '__', '`', '$', '[', ']', '{', '}', '"', "'")):
        raise DiagramSpecError('ExpressionError: forbidden characters in expression')

    normalized = raw.replace('^', '**')
    try:
        parsed = ast.parse(normalized, mode='eval')
    except SyntaxError as exc:
        raise DiagramSpecError(f'ExpressionError: invalid syntax ({exc.msg})') from exc

    checked = _check_ast_safety(parsed, allow_x=allow_x)

    def eval_node(cur: ast.AST) -> np.ndarray:
        if isinstance(cur, ast.Expression):
            return eval_node(cur.body)
        if isinstance(cur, ast.Constant):
            return np.full_like(x_vals, float(cur.value), dtype=np.float64)
        if isinstance(cur, ast.Name):
            if cur.id == 'x':
                return x_vals.astype(np.float64, copy=False)
            return np.full_like(x_vals, _ALLOWED_CONSTS[cur.id], dtype=np.float64)
        if isinstance(cur, ast.UnaryOp):
            operand = eval_node(cur.operand)
            return operand if isinstance(cur.op, ast.UAdd) else -operand
        if isinstance(cur, ast.BinOp):
            left = eval_node(cur.left)
            right = eval_node(cur.right)
            if isinstance(cur.op, ast.Add):
                return left + right
            if isinstance(cur.op, ast.Sub):
                return left - right
            if isinstance(cur.op, ast.Mult):
                return left * right
            if isinstance(cur.op, ast.Div):
                return left / right
            if isinstance(cur.op, ast.Pow):
                finite_exp = right[np.isfinite(right)]
                if finite_exp.size > 0 and float(np.max(np.abs(finite_exp))) > MAX_EXPONENT:
                    raise DiagramSpecError(f'ExpressionError: exponent magnitude exceeds {int(MAX_EXPONENT)}')
                # Handle fractional integer-denominator powers safely without complex promotion.
                return np.power(left, right)
        if isinstance(cur, ast.Call):
            assert isinstance(cur.func, ast.Name)
            fn_name = cur.func.id
            args = [eval_node(a) for a in cur.args]
            if fn_name == 'log' and len(args) == 2:
                return np.log(args[0]) / np.log(args[1])
            return _ALLOWED_FUNCS[fn_name](args[0])
        raise DiagramSpecError('ExpressionError: unexpected AST node')

    with np.errstate(all='ignore'):
        result = eval_node(checked)
    return np.asarray(result, dtype=np.float64)


# ── Shared SVG Helpers ───────────────────────────────────────────────────────

def _render_math_text_svg(
    x: float,
    y: float,
    label: str,
    *,
    font_size: float = 14.0,
    anchor: str = 'middle',
    baseline: str = 'central',
    fill: str = TEXT_COLOR,
    font_family: str = FONT_MATH,
    font_weight: str | None = None,
) -> str:
    """Render math text with simple subscript support (e.g. P_1 or P₁)."""
    clean = str(label).strip()
    if not clean:
        return ''
    weight_attr = f' font-weight="{font_weight}"' if font_weight else ''
    # Support simple "A_1" or "P_{12}" subscript notation.
    if '_' in clean and not clean.startswith('_') and not clean.endswith('_'):
        base, sub = clean.split('_', 1)
        sub = sub.strip('{}')
        if base and sub:
            sub_size = max(9.0, font_size * 0.72)
            return (
                f'<text x="{_fmt(x)}" y="{_fmt(y)}" text-anchor="{anchor}" '
                f'dominant-baseline="{baseline}" font-family="{font_family}" '
                f'font-size="{_fmt(font_size)}" fill="{fill}"{weight_attr}>'
                f'{_xml_esc(base)}<tspan dy="3" font-size="{_fmt(sub_size)}">{_xml_esc(sub)}</tspan>'
                f'</text>'
            )
    return (
        f'<text x="{_fmt(x)}" y="{_fmt(y)}" text-anchor="{anchor}" '
        f'dominant-baseline="{baseline}" font-family="{font_family}" '
        f'font-size="{_fmt(font_size)}" fill="{fill}"{weight_attr}>'
        f'{_xml_esc(clean)}</text>'
    )


def _shaded_polygon_svg(
    pts_px: list[tuple[float, float]],
    clip_id: str,
    *,
    stroke_mode: str = 'none',
    stroke_color: str = STROKE_MAIN,
) -> tuple[str, str]:
    """Return (clip_def_xml, group_xml) for a softly shaded + diagonal hatched polygon."""
    pts_str = ' '.join(f'{_fmt(x)},{_fmt(y)}' for x, y in pts_px)
    xs = [p[0] for p in pts_px]
    ys = [p[1] for p in pts_px]
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)

    clip_def = f'<clipPath id="{clip_id}"><polygon points="{pts_str}" /></clipPath>'

    hatch_lines: list[str] = []
    step = 8.0
    span_h = max(1.0, max_y - min_y)
    # 45-degree diagonal hatch lines covering the bounding box
    start_x = min_x - span_h
    end_x = max_x + step
    cur_x = start_x
    while cur_x <= end_x:
        hatch_lines.append(
            f'<line x1="{_fmt(cur_x)}" y1="{_fmt(max_y + 2)}" '
            f'x2="{_fmt(cur_x + span_h + 4)}" y2="{_fmt(min_y - 2)}" '
            f'stroke="{STROKE_HATCH}" stroke-width="0.85" stroke-opacity="0.55" />'
        )
        cur_x += step

    stroke_attr = 'stroke="none"'
    if stroke_mode == 'solid':
        stroke_attr = f'stroke="{stroke_color}" stroke-width="1.6" stroke-linejoin="round"'
    elif stroke_mode == 'dashed':
        stroke_attr = f'stroke="{STROKE_AUX}" stroke-width="1.25" stroke-dasharray="5,4" stroke-linejoin="round"'

    group = (
        f'<g>'
        f'<polygon points="{pts_str}" fill="{FILL_SHADE}" fill-opacity="0.34" stroke="none" />'
        f'<g clip-path="url(#{clip_id})">{"".join(hatch_lines)}</g>'
        f'<polygon points="{pts_str}" fill="none" {stroke_attr} />'
        f'</g>'
    )
    return clip_def, group


def _tikz_anchor_from_screen_angle(angle_rad: float) -> str:
    """Map SVG screen-space outward angle (y-down) to nearest TikZ label position."""
    # Convert screen angle (y-down) to math angle (y-up)
    deg = math.degrees(-angle_rad) % 360.0
    if 337.5 <= deg or deg < 22.5:
        return 'right'
    if 22.5 <= deg < 67.5:
        return 'above right'
    if 67.5 <= deg < 112.5:
        return 'above'
    if 112.5 <= deg < 157.5:
        return 'above left'
    if 157.5 <= deg < 202.5:
        return 'left'
    if 202.5 <= deg < 247.5:
        return 'below left'
    if 247.5 <= deg < 292.5:
        return 'below'
    return 'below right'


def _angle_diff_ccw(a: float, b: float) -> float:
    """Positive CCW angle difference from a to b in [0, 2*pi)."""
    return (b - a) % (2.0 * math.pi)


# ── Geometry Point Solver ────────────────────────────────────────────────────

@dataclass
class _ResolvedPoint:
    id: str
    x: float
    y: float
    label: str
    show_label: bool
    show_dot: bool


def _require_point(pts: dict[str, _ResolvedPoint], pid: Any, ctx: str) -> _ResolvedPoint:
    if not isinstance(pid, str) or not pid.strip():
        raise DiagramSpecError(f'GeometryError: {ctx} is missing a point reference')
    key = pid.strip()
    if key not in pts:
        raise DiagramSpecError(f"GeometryError: {ctx} references undefined point '{key}'")
    return pts[key]


def _unit_vec(dx: float, dy: float, ctx: str) -> tuple[float, float, float]:
    length = math.hypot(dx, dy)
    if length < EPS:
        raise DiagramSpecError(f'GeometryError: degenerate zero-length segment in {ctx}')
    return dx / length, dy / length, length


def _intersect_lines(
    ax1: float, ay1: float, ax2: float, ay2: float,
    bx1: float, by1: float, bx2: float, by2: float,
    ctx: str,
) -> tuple[float, float]:
    dax, day = ax2 - ax1, ay2 - ay1
    dbx, dby = bx2 - bx1, by2 - by1
    if math.hypot(dax, day) < EPS or math.hypot(dbx, dby) < EPS:
        raise DiagramSpecError(f'GeometryError: degenerate line in {ctx}')
    denom = dax * dby - day * dbx
    if abs(denom) < EPS:
        raise DiagramSpecError(f'GeometryError: lines in {ctx} are parallel or coincident')
    t = ((bx1 - ax1) * dby - (by1 - ay1) * dbx) / denom
    return ax1 + t * dax, ay1 + t * day


def _solve_points(raw_points: list[Any]) -> tuple[dict[str, _ResolvedPoint], list[str]]:
    if not isinstance(raw_points, list):
        raise DiagramSpecError('GeometryError: points must be a list')
    if len(raw_points) > MAX_POINTS:
        raise DiagramSpecError(f'GeometryError: exceeds max {MAX_POINTS} points')

    pts: dict[str, _ResolvedPoint] = {}
    order: list[str] = []

    for idx, item in enumerate(raw_points):
        if not isinstance(item, dict):
            raise DiagramSpecError(f'GeometryError: point at index {idx} must be an object')
        raw_id = item.get('id')
        if not isinstance(raw_id, str) or not raw_id.strip():
            raise DiagramSpecError(f'GeometryError: point at index {idx} missing valid id')
        pid = raw_id.strip()
        if pid in pts:
            raise DiagramSpecError(f"GeometryError: duplicate point id '{pid}'")

        op = str(item.get('op', 'coords')).strip()
        ctx = f"point '{pid}'"

        if op == 'coords':
            x = _as_finite_float(item.get('x'), f'{ctx}.x')
            y = _as_finite_float(item.get('y'), f'{ctx}.y')
        elif op == 'midpoint':
            pa = _require_point(pts, item.get('a'), ctx)
            pb = _require_point(pts, item.get('b'), ctx)
            x, y = 0.5 * (pa.x + pb.x), 0.5 * (pa.y + pb.y)
        elif op == 'on_segment':
            pa = _require_point(pts, item.get('a'), ctx)
            pb = _require_point(pts, item.get('b'), ctx)
            _unit_vec(pb.x - pa.x, pb.y - pa.y, ctx)
            ratio = _as_finite_float(item.get('ratio', 0.5), f'{ctx}.ratio')
            x = pa.x + ratio * (pb.x - pa.x)
            y = pa.y + ratio * (pb.y - pa.y)
        elif op == 'on_ray_dist':
            origin = _require_point(pts, item.get('origin'), ctx)
            through = _require_point(pts, item.get('through'), ctx)
            ux, uy, _ = _unit_vec(through.x - origin.x, through.y - origin.y, ctx)
            dist = _as_finite_float(item.get('dist'), f'{ctx}.dist')
            x = origin.x + dist * ux
            y = origin.y + dist * uy
        elif op == 'on_ray_equal':
            origin = _require_point(pts, item.get('origin'), ctx)
            through = _require_point(pts, item.get('through'), ctx)
            lf = _require_point(pts, item.get('len_from'), ctx)
            lt = _require_point(pts, item.get('len_to'), ctx)
            ux, uy, _ = _unit_vec(through.x - origin.x, through.y - origin.y, ctx)
            _, _, ref_len = _unit_vec(lt.x - lf.x, lt.y - lf.y, f'{ctx} reference length')
            scale = _as_finite_float(item.get('scale', 1.0), f'{ctx}.scale')
            x = origin.x + (ref_len * scale) * ux
            y = origin.y + (ref_len * scale) * uy
        elif op == 'foot':
            pp = _require_point(pts, item.get('p'), ctx)
            pa = _require_point(pts, item.get('a'), ctx)
            pb = _require_point(pts, item.get('b'), ctx)
            ux, uy, _ = _unit_vec(pb.x - pa.x, pb.y - pa.y, ctx)
            proj = (pp.x - pa.x) * ux + (pp.y - pa.y) * uy
            x = pa.x + proj * ux
            y = pa.y + proj * uy
        elif op == 'line_intersection':
            a1 = _require_point(pts, item.get('a1'), ctx)
            a2 = _require_point(pts, item.get('a2'), ctx)
            b1 = _require_point(pts, item.get('b1'), ctx)
            b2 = _require_point(pts, item.get('b2'), ctx)
            x, y = _intersect_lines(a1.x, a1.y, a2.x, a2.y, b1.x, b1.y, b2.x, b2.y, ctx)
        elif op == 'angle_bisector_point':
            v = _require_point(pts, item.get('vertex'), ctx)
            p1 = _require_point(pts, item.get('p1'), ctx)
            p2 = _require_point(pts, item.get('p2'), ctx)
            la = _require_point(pts, item.get('line_a'), ctx)
            lb = _require_point(pts, item.get('line_b'), ctx)
            u1x, u1y, _ = _unit_vec(p1.x - v.x, p1.y - v.y, ctx)
            u2x, u2y, _ = _unit_vec(p2.x - v.x, p2.y - v.y, ctx)
            bx, by = u1x + u2x, u1y + u2y
            if math.hypot(bx, by) < EPS:
                # 180-degree straight angle: perpendicular bisector ray
                bx, by = -u1y, u1x
            x, y = _intersect_lines(v.x, v.y, v.x + bx, v.y + by, la.x, la.y, lb.x, lb.y, ctx)
        elif op == 'rotate':
            pp = _require_point(pts, item.get('p'), ctx)
            center = _require_point(pts, item.get('center'), ctx)
            deg = _as_finite_float(item.get('deg'), f'{ctx}.deg')
            rad = math.radians(deg)
            dx, dy = pp.x - center.x, pp.y - center.y
            c, s = math.cos(rad), math.sin(rad)
            x = center.x + dx * c - dy * s
            y = center.y + dx * s + dy * c
        elif op == 'reflect':
            pp = _require_point(pts, item.get('p'), ctx)
            pa = _require_point(pts, item.get('a'), ctx)
            pb = _require_point(pts, item.get('b'), ctx)
            ux, uy, _ = _unit_vec(pb.x - pa.x, pb.y - pa.y, ctx)
            proj = (pp.x - pa.x) * ux + (pp.y - pa.y) * uy
            fx, fy = pa.x + proj * ux, pa.y + proj * uy
            x, y = 2.0 * fx - pp.x, 2.0 * fy - pp.y
        elif op == 'circle_point':
            center = _require_point(pts, item.get('center'), ctx)
            if item.get('through') is not None:
                tp = _require_point(pts, item.get('through'), ctx)
                _, _, radius = _unit_vec(tp.x - center.x, tp.y - center.y, ctx)
            else:
                radius = _as_finite_float(item.get('radius'), f'{ctx}.radius')
                if radius <= EPS:
                    raise DiagramSpecError(f'GeometryError: {ctx} radius must be positive')
            deg = _as_finite_float(item.get('deg'), f'{ctx}.deg')
            rad = math.radians(deg)
            x = center.x + radius * math.cos(rad)
            y = center.y + radius * math.sin(rad)
        elif op == 'circle_line_intersection':
            center = _require_point(pts, item.get('center'), ctx)
            if item.get('through') is not None:
                tp = _require_point(pts, item.get('through'), ctx)
                _, _, radius = _unit_vec(tp.x - center.x, tp.y - center.y, ctx)
            else:
                radius = _as_finite_float(item.get('radius'), f'{ctx}.radius')
                if radius <= EPS:
                    raise DiagramSpecError(f'GeometryError: {ctx} radius must be positive')
            pa = _require_point(pts, item.get('a'), ctx)
            pb = _require_point(pts, item.get('b'), ctx)
            ux, uy, _ = _unit_vec(pb.x - pa.x, pb.y - pa.y, ctx)
            # Closest point on line to center
            ocx, ocy = center.x - pa.x, center.y - pa.y
            t_mid = ocx * ux + ocy * uy
            fx, fy = pa.x + t_mid * ux, pa.y + t_mid * uy
            dist_sq = (fx - center.x) ** 2 + (fy - center.y) ** 2
            disc = radius * radius - dist_sq
            if disc < -1e-6:
                raise DiagramSpecError(f'GeometryError: circle and line in {ctx} do not intersect')
            half_chord = math.sqrt(max(0.0, disc))
            cands = [
                (fx - half_chord * ux, fy - half_chord * uy),
                (fx + half_chord * ux, fy + half_chord * uy),
            ]
            exclude_id = item.get('exclude')
            if isinstance(exclude_id, str) and exclude_id.strip() in pts:
                ex = pts[exclude_id.strip()]
                d0 = math.hypot(cands[0][0] - ex.x, cands[0][1] - ex.y)
                d1 = math.hypot(cands[1][0] - ex.x, cands[1][1] - ex.y)
                x, y = cands[1] if d0 < d1 else cands[0]
            else:
                pick = int(item.get('pick', 0))
                if pick not in (0, 1):
                    raise DiagramSpecError(f'GeometryError: {ctx} pick must be 0 or 1')
                x, y = cands[pick]
        elif op == 'circle_circle_intersection':
            c1 = _require_point(pts, item.get('c1'), ctx)
            c2 = _require_point(pts, item.get('c2'), ctx)
            r1 = _as_finite_float(item.get('r1'), f'{ctx}.r1')
            r2 = _as_finite_float(item.get('r2'), f'{ctx}.r2')
            if r1 <= EPS or r2 <= EPS:
                raise DiagramSpecError(f'GeometryError: {ctx} radii must be positive')
            ux, uy, d = _unit_vec(c2.x - c1.x, c2.y - c1.y, ctx)
            if d > r1 + r2 + 1e-6 or d < abs(r1 - r2) - 1e-6:
                raise DiagramSpecError(f'GeometryError: circles in {ctx} do not intersect')
            a_dist = (r1 * r1 - r2 * r2 + d * d) / (2.0 * d)
            h_sq = max(0.0, r1 * r1 - a_dist * a_dist)
            h_val = math.sqrt(h_sq)
            mx, my = c1.x + a_dist * ux, c1.y + a_dist * uy
            pick = int(item.get('pick', 0))
            if pick not in (0, 1):
                raise DiagramSpecError(f'GeometryError: {ctx} pick must be 0 or 1')
            sign = 1.0 if pick == 0 else -1.0
            x = mx + sign * h_val * (-uy)
            y = my + sign * h_val * ux
        elif op == 'parallel_point':
            origin = _require_point(pts, item.get('origin'), ctx)
            pa = _require_point(pts, item.get('a'), ctx)
            pb = _require_point(pts, item.get('b'), ctx)
            ux, uy, seg_len = _unit_vec(pb.x - pa.x, pb.y - pa.y, ctx)
            if item.get('dist') is not None:
                dist = _as_finite_float(item.get('dist'), f'{ctx}.dist')
                x = origin.x + dist * ux
                y = origin.y + dist * uy
            else:
                scale = _as_finite_float(item.get('scale', 1.0), f'{ctx}.scale')
                x = origin.x + scale * seg_len * ux
                y = origin.y + scale * seg_len * uy
        else:
            raise DiagramSpecError(f"GeometryError: unsupported point op '{op}' for {ctx}")

        if not (math.isfinite(x) and math.isfinite(y)):
            raise DiagramSpecError(f'GeometryError: non-finite coordinates computed for {ctx}')

        raw_label = item.get('label', pid)
        if raw_label is None or raw_label == '' or item.get('show_label') is False:
            label = ''
            show_label = False
        else:
            label = str(raw_label).strip()
            show_label = bool(label)
        show_dot = bool(item.get('show_dot', False))

        pts[pid] = _ResolvedPoint(
            id=pid,
            x=float(x),
            y=float(y),
            label=label,
            show_label=show_label,
            show_dot=show_dot,
        )
        order.append(pid)

    return pts, order


def _compute_smart_label_positions(
    pts: dict[str, _ResolvedPoint],
    order: list[str],
    to_px: Any,
    incident_angles: dict[str, list[float]],
    view_w: float,
    view_h: float,
    offset_px: float = 16.0,
) -> dict[str, tuple[float, float, float]]:
    """Compute collision-avoiding screen positions (lx, ly, angle_rad) for vertex labels."""
    if not order:
        return {}
    px_map = {pid: to_px(pts[pid].x, pts[pid].y) for pid in order}
    cx = sum(p[0] for p in px_map.values()) / len(px_map)
    cy = sum(p[1] for p in px_map.values()) / len(px_map)

    placed: dict[str, tuple[float, float, float]] = {}
    for pid in order:
        pt = pts[pid]
        if not pt.show_label:
            continue
        sx, sy = px_map[pid]
        raw_angles = incident_angles.get(pid, [])
        # Deduplicate near-identical ray directions
        norm_angles = sorted(((a + math.pi) % (2.0 * math.pi)) - math.pi for a in raw_angles)
        uniq: list[float] = []
        for a in norm_angles:
            if not uniq or abs(a - uniq[-1]) > 0.04:
                uniq.append(a)
        if len(uniq) > 1 and (uniq[0] + 2.0 * math.pi - uniq[-1]) < 0.04:
            uniq.pop()

        if len(uniq) == 0:
            dx, dy = sx - cx, sy - cy
            best_angle = math.atan2(dy, dx) if math.hypot(dx, dy) > 1.0 else -math.pi / 4.0
        elif len(uniq) == 1:
            best_angle = uniq[0] + math.pi
        else:
            best_gap = -1.0
            best_angle = -math.pi / 2.0
            for i in range(len(uniq)):
                a0 = uniq[i]
                a1 = uniq[(i + 1) % len(uniq)]
                gap = a1 - a0 if i + 1 < len(uniq) else (a1 + 2.0 * math.pi - a0)
                if gap > best_gap:
                    best_gap = gap
                    best_angle = a0 + 0.5 * gap

        lx = sx + offset_px * math.cos(best_angle)
        ly = sy + offset_px * math.sin(best_angle)
        lx = max(14.0, min(view_w - 14.0, lx))
        ly = max(14.0, min(view_h - 14.0, ly))
        placed[pid] = (lx, ly, best_angle)

    # Light pairwise repulsion if two labels end up closer than 15px
    pids = list(placed.keys())
    for i in range(len(pids)):
        for j in range(i + 1, len(pids)):
            p1, p2 = pids[i], pids[j]
            x1, y1, a1 = placed[p1]
            x2, y2, a2 = placed[p2]
            dist = math.hypot(x2 - x1, y2 - y1)
            if dist < 15.0:
                if dist < 1e-3:
                    nx, ny = math.cos(a2), math.sin(a2)
                else:
                    nx, ny = (x2 - x1) / dist, (y2 - y1) / dist
                push = 0.5 * (16.0 - dist)
                x1 = max(14.0, min(view_w - 14.0, x1 - nx * push))
                y1 = max(14.0, min(view_h - 14.0, y1 - ny * push))
                x2 = max(14.0, min(view_w - 14.0, x2 + nx * push))
                y2 = max(14.0, min(view_h - 14.0, y2 + ny * push))
                placed[p1] = (x1, y1, a1)
                placed[p2] = (x2, y2, a2)

    return placed


def _render_geometry_elements(
    spec: dict[str, Any],
    pts: dict[str, _ResolvedPoint],
    order: list[str],
    to_px: Any,
    scale_px_per_unit: float,
    view_w: float,
    view_h: float,
    clip_prefix: str = 'geo',
) -> tuple[list[str], list[str], list[str]]:
    """Compile geometry primitives into (defs_svg, body_svg, tikz_lines)."""
    defs_svg: list[str] = []
    body_svg: list[str] = []
    tikz_lines: list[str] = []

    incident_angles: dict[str, list[float]] = {pid: [] for pid in order}

    def add_incident(pid_a: str, pid_b: str) -> None:
        if pid_a not in pts or pid_b not in pts or pid_a == pid_b:
            return
        ax, ay = to_px(pts[pid_a].x, pts[pid_a].y)
        bx, by = to_px(pts[pid_b].x, pts[pid_b].y)
        if math.hypot(bx - ax, by - ay) < 1e-3:
            return
        incident_angles[pid_a].append(math.atan2(by - ay, bx - ax))
        incident_angles[pid_b].append(math.atan2(ay - by, ax - bx))

    # 1. Polygons (shaded fills go behind lines)
    polygons = spec.get('polygons') or []
    if not isinstance(polygons, list):
        raise DiagramSpecError('GeometryError: polygons must be a list')
    for idx, poly in enumerate(polygons):
        if not isinstance(poly, dict):
            raise DiagramSpecError(f'GeometryError: polygon {idx} must be an object')
        poly_ids = poly.get('points')
        if not isinstance(poly_ids, list) or len(poly_ids) < 3:
            raise DiagramSpecError(f'GeometryError: polygon {idx} needs at least 3 points')
        resolved = [_require_point(pts, pid, f'polygon {idx}') for pid in poly_ids]
        pts_px = [to_px(p.x, p.y) for p in resolved]
        fill_mode = str(poly.get('fill', 'none')).strip()
        stroke_mode = str(poly.get('stroke', 'solid' if fill_mode == 'none' else 'none')).strip()
        color = _safe_color(poly.get('color'), STROKE_MAIN)

        for i in range(len(resolved)):
            if stroke_mode != 'none':
                add_incident(resolved[i].id, resolved[(i + 1) % len(resolved)].id)

        if fill_mode == 'shaded':
            clip_id = f'{clip_prefix}-shade-{idx}'
            c_def, grp = _shaded_polygon_svg(pts_px, clip_id, stroke_mode=stroke_mode, stroke_color=color)
            defs_svg.append(c_def)
            body_svg.append(grp)
            tikz_pts = ' -- '.join(f'({p.id})' for p in resolved)
            tikz_lines.append(f'  \\fill[gray!25] {tikz_pts} -- cycle;')
            if stroke_mode == 'solid':
                tikz_lines.append(f'  \\draw {tikz_pts} -- cycle;')
            elif stroke_mode == 'dashed':
                tikz_lines.append(f'  \\draw[dashed] {tikz_pts} -- cycle;')
        else:
            pts_str = ' '.join(f'{_fmt(x)},{_fmt(y)}' for x, y in pts_px)
            fill_attr = f'fill="{FILL_SHADE}" fill-opacity="0.22"' if fill_mode == 'light' else 'fill="none"'
            if stroke_mode == 'solid':
                stroke_attr = f'stroke="{color}" stroke-width="1.6" stroke-linejoin="round"'
            elif stroke_mode == 'dashed':
                stroke_attr = f'stroke="{STROKE_AUX}" stroke-width="1.25" stroke-dasharray="5,4" stroke-linejoin="round"'
            else:
                stroke_attr = 'stroke="none"'
            body_svg.append(f'<polygon points="{pts_str}" {fill_attr} {stroke_attr} />')
            tikz_pts = ' -- '.join(f'({p.id})' for p in resolved)
            if fill_mode == 'light':
                tikz_lines.append(f'  \\fill[gray!12] {tikz_pts} -- cycle;')
            if stroke_mode == 'solid':
                tikz_lines.append(f'  \\draw {tikz_pts} -- cycle;')
            elif stroke_mode == 'dashed':
                tikz_lines.append(f'  \\draw[dashed] {tikz_pts} -- cycle;')

    # 2. Circles
    circles = spec.get('circles') or []
    if not isinstance(circles, list):
        raise DiagramSpecError('GeometryError: circles must be a list')
    for idx, circ in enumerate(circles):
        if not isinstance(circ, dict):
            raise DiagramSpecError(f'GeometryError: circle {idx} must be an object')
        center = _require_point(pts, circ.get('center'), f'circle {idx}')
        if circ.get('through') is not None:
            tp = _require_point(pts, circ.get('through'), f'circle {idx}')
            _, _, r_math = _unit_vec(tp.x - center.x, tp.y - center.y, f'circle {idx}')
        else:
            r_math = _as_finite_float(circ.get('radius'), f'circle {idx}.radius')
            if r_math <= EPS:
                raise DiagramSpecError(f'GeometryError: circle {idx} radius must be positive')
        cx_px, cy_px = to_px(center.x, center.y)
        r_px = r_math * scale_px_per_unit
        style = str(circ.get('style', 'solid')).strip()
        fill_mode = str(circ.get('fill', 'none')).strip()
        color = _safe_color(circ.get('color'), STROKE_MAIN)
        dash = ' stroke-dasharray="5,4"' if style == 'dashed' else ''
        sw = '1.25' if style == 'dashed' else '1.6'
        fill_attr = f'fill="{FILL_SHADE}" fill-opacity="0.28"' if fill_mode == 'shaded' else 'fill="none"'
        body_svg.append(
            f'<circle cx="{_fmt(cx_px)}" cy="{_fmt(cy_px)}" r="{_fmt(r_px)}" '
            f'{fill_attr} stroke="{color}" stroke-width="{sw}"{dash} />'
        )
        tikz_opt = '[dashed]' if style == 'dashed' else ''
        tikz_lines.append(f'  \\draw{tikz_opt} ({center.id}) circle ({_fmt(r_math)});')

    # 3. Arcs
    arcs = spec.get('arcs') or []
    if not isinstance(arcs, list):
        raise DiagramSpecError('GeometryError: arcs must be a list')
    for idx, arc in enumerate(arcs):
        if not isinstance(arc, dict):
            raise DiagramSpecError(f'GeometryError: arc {idx} must be an object')
        center = _require_point(pts, arc.get('center'), f'arc {idx}')
        if arc.get('through') is not None:
            tp = _require_point(pts, arc.get('through'), f'arc {idx}')
            _, _, r_math = _unit_vec(tp.x - center.x, tp.y - center.y, f'arc {idx}')
        elif arc.get('from_point') is not None:
            fp = _require_point(pts, arc.get('from_point'), f'arc {idx}')
            _, _, r_math = _unit_vec(fp.x - center.x, fp.y - center.y, f'arc {idx}')
        else:
            r_math = _as_finite_float(arc.get('radius'), f'arc {idx}.radius')
            if r_math <= EPS:
                raise DiagramSpecError(f'GeometryError: arc {idx} radius must be positive')

        if arc.get('from_point') is not None and arc.get('to_point') is not None:
            fp = _require_point(pts, arc.get('from_point'), f'arc {idx}')
            tp = _require_point(pts, arc.get('to_point'), f'arc {idx}')
            start_deg = math.degrees(math.atan2(fp.y - center.y, fp.x - center.x))
            end_deg = math.degrees(math.atan2(tp.y - center.y, tp.x - center.x))
            if end_deg <= start_deg:
                end_deg += 360.0
        else:
            start_deg = _as_finite_float(arc.get('start_deg'), f'arc {idx}.start_deg')
            end_deg = _as_finite_float(arc.get('end_deg'), f'arc {idx}.end_deg')

        a0 = math.radians(start_deg)
        a1 = math.radians(end_deg)
        x0_px, y0_px = to_px(center.x + r_math * math.cos(a0), center.y + r_math * math.sin(a0))
        x1_px, y1_px = to_px(center.x + r_math * math.cos(a1), center.y + r_math * math.sin(a1))
        r_px = r_math * scale_px_per_unit
        delta_deg = end_deg - start_deg
        large_arc = 1 if abs(delta_deg) > 180.0 else 0
        # Math CCW (delta_deg > 0) corresponds to SVG sweep=0 (since y is inverted)
        sweep = 0 if delta_deg >= 0 else 1
        style = str(arc.get('style', 'solid')).strip()
        color = _safe_color(arc.get('color'), STROKE_MAIN)
        dash = ' stroke-dasharray="5,4"' if style == 'dashed' else ''
        sw = '1.25' if style == 'dashed' else '1.6'
        body_svg.append(
            f'<path d="M {_fmt(x0_px)} {_fmt(y0_px)} A {_fmt(r_px)} {_fmt(r_px)} 0 {large_arc} {sweep} '
            f'{_fmt(x1_px)} {_fmt(y1_px)}" fill="none" stroke="{color}" stroke-width="{sw}"{dash} />'
        )
        tikz_lines.append(
            f'  \\draw ({_fmt(center.x + r_math * math.cos(a0))},{_fmt(center.y + r_math * math.sin(a0))}) '
            f'arc ({_fmt(start_deg)}:{_fmt(end_deg)}:{_fmt(r_math)});'
        )

    # 4. Segments
    segments = spec.get('segments') or []
    if not isinstance(segments, list):
        raise DiagramSpecError('GeometryError: segments must be a list')
    if len(segments) > MAX_SEGMENTS:
        raise DiagramSpecError(f'GeometryError: exceeds max {MAX_SEGMENTS} segments')
    for idx, seg in enumerate(segments):
        if not isinstance(seg, dict):
            raise DiagramSpecError(f'GeometryError: segment {idx} must be an object')
        pa = _require_point(pts, seg.get('a', seg.get('from')), f'segment {idx}')
        pb = _require_point(pts, seg.get('b', seg.get('to')), f'segment {idx}')
        if math.hypot(pb.x - pa.x, pb.y - pa.y) < EPS:
            raise DiagramSpecError(f"GeometryError: degenerate zero-length segment '{pa.id}{pb.id}'")
        ax, ay = to_px(pa.x, pa.y)
        bx, by = to_px(pb.x, pb.y)
        add_incident(pa.id, pb.id)
        style = str(seg.get('style', 'solid')).strip()
        if style == 'dashed':
            color = _safe_color(seg.get('color'), STROKE_AUX)
            body_svg.append(
                f'<line x1="{_fmt(ax)}" y1="{_fmt(ay)}" x2="{_fmt(bx)}" y2="{_fmt(by)}" '
                f'stroke="{color}" stroke-width="1.25" stroke-dasharray="5,4" stroke-linecap="round" />'
            )
            tikz_lines.append(f'  \\draw[dashed] ({pa.id}) -- ({pb.id});')
        elif style == 'dotted':
            color = _safe_color(seg.get('color'), STROKE_AUX)
            body_svg.append(
                f'<line x1="{_fmt(ax)}" y1="{_fmt(ay)}" x2="{_fmt(bx)}" y2="{_fmt(by)}" '
                f'stroke="{color}" stroke-width="1.25" stroke-dasharray="2,3" stroke-linecap="round" />'
            )
            tikz_lines.append(f'  \\draw[dotted] ({pa.id}) -- ({pb.id});')
        else:
            color = _safe_color(seg.get('color'), STROKE_MAIN)
            body_svg.append(
                f'<line x1="{_fmt(ax)}" y1="{_fmt(ay)}" x2="{_fmt(bx)}" y2="{_fmt(by)}" '
                f'stroke="{color}" stroke-width="1.6" stroke-linecap="round" />'
            )
            tikz_lines.append(f'  \\draw ({pa.id}) -- ({pb.id});')

        # Optional equal-length tick marks
        tick = seg.get('tick')
        if isinstance(tick, int) and 1 <= tick <= 3:
            mx, my = 0.5 * (ax + bx), 0.5 * (ay + by)
            s_len = math.hypot(bx - ax, by - ay)
            tx, ty = (bx - ax) / s_len, (by - ay) / s_len
            nx, ny = -ty, tx
            for t_i in range(tick):
                off = (t_i - 0.5 * (tick - 1)) * 4.5
                cx_t, cy_t = mx + off * tx, my + off * ty
                body_svg.append(
                    f'<line x1="{_fmt(cx_t - 4.0 * nx)}" y1="{_fmt(cy_t - 4.0 * ny)}" '
                    f'x2="{_fmt(cx_t + 4.0 * nx)}" y2="{_fmt(cy_t + 4.0 * ny)}" '
                    f'stroke="{STROKE_MAIN}" stroke-width="1.2" />'
                )

        # Optional segment midpoint label
        seg_label = seg.get('label')
        if isinstance(seg_label, str) and seg_label.strip():
            mx, my = 0.5 * (ax + bx), 0.5 * (ay + by)
            s_len = math.hypot(bx - ax, by - ay)
            nx, ny = -(by - ay) / s_len, (bx - ax) / s_len
            body_svg.append(
                _render_math_text_svg(mx + 12.0 * nx, my + 12.0 * ny, seg_label.strip(), font_size=12.5)
            )

    # 5. Right-angle square marks
    right_angles = spec.get('right_angles') or []
    if not isinstance(right_angles, list):
        raise DiagramSpecError('GeometryError: right_angles must be a list')
    for idx, ra in enumerate(right_angles):
        if not isinstance(ra, dict):
            raise DiagramSpecError(f'GeometryError: right_angle {idx} must be an object')
        at = _require_point(pts, ra.get('at'), f'right_angle {idx}')
        p1 = _require_point(pts, ra.get('p1'), f'right_angle {idx}')
        p2 = _require_point(pts, ra.get('p2'), f'right_angle {idx}')
        ax, ay = to_px(at.x, at.y)
        x1, y1 = to_px(p1.x, p1.y)
        x2, y2 = to_px(p2.x, p2.y)
        u1x, u1y, l1 = _unit_vec(x1 - ax, y1 - ay, f'right_angle {idx}')
        u2x, u2y, l2 = _unit_vec(x2 - ax, y2 - ay, f'right_angle {idx}')
        sz = float(ra.get('size', 10.0))
        sz = max(6.0, min(16.0, sz, 0.35 * min(l1, l2)))
        q1x, q1y = ax + sz * u1x, ay + sz * u1y
        q2x, q2y = ax + sz * u2x, ay + sz * u2y
        q3x, q3y = q1x + sz * u2x, q1y + sz * u2y
        body_svg.append(
            f'<polyline points="{_fmt(q1x)},{_fmt(q1y)} {_fmt(q3x)},{_fmt(q3y)} {_fmt(q2x)},{_fmt(q2y)}" '
            f'fill="none" stroke="{STROKE_MAIN}" stroke-width="1.2" stroke-linejoin="miter" />'
        )
        tikz_lines.append(f'  % right angle at {at.id} between {p1.id} and {p2.id}')

    # 6. Angle marks (1..3 arcs + optional label)
    angle_marks = spec.get('angle_marks') or []
    if not isinstance(angle_marks, list):
        raise DiagramSpecError('GeometryError: angle_marks must be a list')
    for idx, am in enumerate(angle_marks):
        if not isinstance(am, dict):
            raise DiagramSpecError(f'GeometryError: angle_mark {idx} must be an object')
        at = _require_point(pts, am.get('at'), f'angle_mark {idx}')
        p1 = _require_point(pts, am.get('p1'), f'angle_mark {idx}')
        p2 = _require_point(pts, am.get('p2'), f'angle_mark {idx}')
        ax, ay = to_px(at.x, at.y)
        x1, y1 = to_px(p1.x, p1.y)
        x2, y2 = to_px(p2.x, p2.y)
        u1x, u1y, l1 = _unit_vec(x1 - ax, y1 - ay, f'angle_mark {idx}')
        u2x, u2y, l2 = _unit_vec(x2 - ax, y2 - ay, f'angle_mark {idx}')
        a1 = math.atan2(u1y, u1x)
        a2 = math.atan2(u2y, u2x)
        # Always pick the smaller interior angle <= pi in screen space
        diff_ccw = _angle_diff_ccw(a1, a2)
        if diff_ccw <= math.pi:
            start_a, sweep_angle = a1, diff_ccw
        else:
            start_a, sweep_angle = a2, 2.0 * math.pi - diff_ccw
        end_a = start_a + sweep_angle
        arc_count = max(1, min(3, int(am.get('arcs', 1))))
        base_r = min(18.0, 0.35 * min(l1, l2))
        base_r = max(9.0, base_r)
        for k in range(arc_count):
            rk = base_r + k * 3.8
            sx0, sy0 = ax + rk * math.cos(start_a), ay + rk * math.sin(start_a)
            sx1, sy1 = ax + rk * math.cos(end_a), ay + rk * math.sin(end_a)
            large = 1 if sweep_angle > math.pi else 0
            # Increasing angle in SVG (y-down) is clockwise -> sweep=1
            body_svg.append(
                f'<path d="M {_fmt(sx0)} {_fmt(sy0)} A {_fmt(rk)} {_fmt(rk)} 0 {large} 1 '
                f'{_fmt(sx1)} {_fmt(sy1)}" fill="none" stroke="{STROKE_AUX}" stroke-width="1.15" />'
            )
        label = am.get('label')
        if isinstance(label, str) and label.strip():
            mid_a = start_a + 0.5 * sweep_angle
            label_r = base_r + (arc_count - 1) * 3.8 + 13.0
            body_svg.append(
                _render_math_text_svg(
                    ax + label_r * math.cos(mid_a),
                    ay + label_r * math.sin(mid_a),
                    label.strip(),
                    font_size=12.0,
                    fill=STROKE_AUX,
                )
            )

    # 7. Point dots and collision-free vertex labels
    for pid in order:
        pt = pts[pid]
        if pt.show_dot:
            sx, sy = to_px(pt.x, pt.y)
            body_svg.append(
                f'<circle cx="{_fmt(sx)}" cy="{_fmt(sy)}" r="2.6" fill="{STROKE_MAIN}" />'
            )

    label_positions = _compute_smart_label_positions(pts, order, to_px, incident_angles, view_w, view_h)
    for pid in order:
        if pid not in label_positions:
            continue
        lx, ly, angle_rad = label_positions[pid]
        pt = pts[pid]
        body_svg.append(_render_math_text_svg(lx, ly, pt.label, font_size=14.5))
        anchor = _tikz_anchor_from_screen_angle(angle_rad)
        tikz_lines.append(f'  \\node[{anchor}] at ({pt.id}) {{${pt.label}$}};')

    # 8. Free annotations
    annotations = spec.get('annotations') or []
    if not isinstance(annotations, list):
        raise DiagramSpecError('GeometryError: annotations must be a list')
    if len(annotations) > MAX_ANNOTATIONS:
        raise DiagramSpecError(f'GeometryError: exceeds max {MAX_ANNOTATIONS} annotations')
    for idx, ann in enumerate(annotations):
        if not isinstance(ann, dict):
            continue
        text = str(ann.get('text', '')).strip()
        if not text:
            continue
        if ann.get('at') is not None:
            ref = _require_point(pts, ann.get('at'), f'annotation {idx}')
            ax, ay = to_px(ref.x, ref.y)
            ax += float(ann.get('dx', 0.0))
            ay += float(ann.get('dy', 0.0))
        else:
            mx = _as_finite_float(ann.get('x'), f'annotation {idx}.x')
            my = _as_finite_float(ann.get('y'), f'annotation {idx}.y')
            ax, ay = to_px(mx, my)
        fsize = float(ann.get('font_size', 13.0))
        fsize = max(10.0, min(20.0, fsize))
        body_svg.append(_render_math_text_svg(ax, ay, text, font_size=fsize))
        tikz_lines.append(f'  \\node at ({_fmt(ax / 40.0)},{_fmt((view_h - ay) / 40.0)}) {{{text}}};')

    return defs_svg, body_svg, tikz_lines


def _render_geometry(spec: dict[str, Any], width: int, height: int) -> dict[str, Any]:
    raw_points = spec.get('points')
    if not isinstance(raw_points, list) or len(raw_points) == 0:
        raise DiagramSpecError('GeometryError: geometry spec requires non-empty points list')

    pts, order = _solve_points(raw_points)

    xs = [pts[pid].x for pid in order]
    ys = [pts[pid].y for pid in order]

    # Include circle extents in bounding box
    for idx, circ in enumerate(spec.get('circles') or []):
        if isinstance(circ, dict) and isinstance(circ.get('center'), str) and circ['center'].strip() in pts:
            c = pts[circ['center'].strip()]
            if circ.get('through') is not None and isinstance(circ.get('through'), str) and circ['through'].strip() in pts:
                tp = pts[circ['through'].strip()]
                r = math.hypot(tp.x - c.x, tp.y - c.y)
            else:
                r = _as_finite_float(circ.get('radius', 0.0), f'circle {idx}.radius')
            if r > EPS:
                xs.extend([c.x - r, c.x + r])
                ys.extend([c.y - r, c.y + r])

    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    span_x = max_x - min_x
    span_y = max_y - min_y

    if span_x < 1e-6 and span_y < 1e-6:
        raise DiagramSpecError('GeometryError: degenerate diagram bounding box (all points coincide)')

    pad = 42.0
    eff_span_x = max(span_x, span_y * 0.25, 1e-3)
    eff_span_y = max(span_y, span_x * 0.25, 1e-3)
    inner_w = max(80.0, width - 2.0 * pad)
    inner_h = max(80.0, height - 2.0 * pad)
    scale = min(inner_w / eff_span_x, inner_h / eff_span_y)

    mid_x = 0.5 * (min_x + max_x)
    mid_y = 0.5 * (min_y + max_y)
    center_px_x = 0.5 * width
    center_px_y = 0.5 * height

    def to_px(mx: float, my: float) -> tuple[float, float]:
        return (
            center_px_x + (mx - mid_x) * scale,
            center_px_y - (my - mid_y) * scale,
        )

    defs_svg, body_svg, prim_tikz = _render_geometry_elements(
        spec, pts, order, to_px, scale, float(width), float(height), clip_prefix='geo'
    )

    defs_block = f'<defs>{"".join(defs_svg)}</defs>' if defs_svg else ''
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" '
        f'width="{width}" height="{height}">'
        f'{defs_block}'
        f'<rect x="0" y="0" width="{width}" height="{height}" fill="#FFFFFF" />'
        f'{"".join(body_svg)}'
        f'</svg>'
    )

    tikz_scale = max(0.3, min(2.0, 5.0 / max(span_x, span_y, 1.0)))
    coord_lines = [f'  \\coordinate ({pid}) at ({_fmt(pts[pid].x)},{_fmt(pts[pid].y)});' for pid in order]
    tikz = '\n'.join(
        [
            f'\\begin{{tikzpicture}}[scale={_fmt(tikz_scale)}, line width=0.8pt]',
            *coord_lines,
            *prim_tikz,
            '\\end{tikzpicture}',
        ]
    )

    return {'svg': svg, 'tikz': tikz, 'width': width, 'height': height}


# ── Function Plot Compiler ───────────────────────────────────────────────────

def _nice_ticks(lo: float, hi: float, target: int = 7) -> list[float]:
    span = hi - lo
    if span <= 0:
        return []
    raw_step = span / max(2, target)
    mag = 10.0 ** math.floor(math.log10(raw_step))
    norm = raw_step / mag
    if norm <= 1.2:
        step = 1.0 * mag
    elif norm <= 2.5:
        step = 2.0 * mag
    elif norm <= 5.5:
        step = 5.0 * mag
    else:
        step = 10.0 * mag

    start = math.ceil(lo / step - 1e-9) * step
    ticks: list[float] = []
    cur = start
    while cur <= hi + 1e-9 and len(ticks) < 40:
        if abs(cur) < step * 1e-6:
            cur = 0.0
        ticks.append(round(cur, 8))
        cur += step
    return ticks


def _sample_curve_segments(
    expr: str,
    dmin: float,
    dmax: float,
    ymin: float,
    ymax: float,
    n_samples: int = 320,
) -> list[list[tuple[float, float]]]:
    """Sample expr over [dmin, dmax] and split cleanly at asymptotes / discontinuities."""
    xs = np.linspace(dmin, dmax, n_samples, dtype=np.float64)
    ys = safe_eval_expr(expr, xs, allow_x=True)

    y_span = ymax - ymin
    y_margin = y_span * 1.5
    lo_bound = ymin - y_margin
    hi_bound = ymax + y_margin

    segments: list[list[tuple[float, float]]] = []
    current: list[tuple[float, float]] = []

    def is_usable(y_val: float) -> bool:
        return math.isfinite(y_val) and (lo_bound <= y_val <= hi_bound)

    for i in range(len(xs)):
        x_val = float(xs[i])
        y_val = float(ys[i])
        if not is_usable(y_val):
            if len(current) >= 2:
                segments.append(current)
            current = []
            continue

        if current:
            prev_x, prev_y = current[-1]
            dy = abs(y_val - prev_y)
            need_break = False
            if dy > y_span * 1.15:
                need_break = True
            elif dy > y_span * 0.35:
                # Probe midpoint to separate true asymptotes (e.g. 1/x, tan(x)) from steep smooth curves
                mid_x = np.array([0.5 * (prev_x + x_val)], dtype=np.float64)
                mid_y = float(safe_eval_expr(expr, mid_x, allow_x=True)[0])
                seg_lo = min(prev_y, y_val) - 0.15 * dy
                seg_hi = max(prev_y, y_val) + 0.15 * dy
                if not math.isfinite(mid_y) or not (seg_lo <= mid_y <= seg_hi):
                    need_break = True
            if need_break:
                if len(current) >= 2:
                    segments.append(current)
                current = [(x_val, y_val)]
                continue

        current.append((x_val, y_val))

    if len(current) >= 2:
        segments.append(current)

    return segments


def _render_function_plot(spec: dict[str, Any], width: int, height: int) -> dict[str, Any]:
    x_range = spec.get('x_range')
    y_range = spec.get('y_range')
    if not isinstance(x_range, list) or len(x_range) != 2:
        raise DiagramSpecError('PlotError: x_range must be [xmin, xmax]')
    if not isinstance(y_range, list) or len(y_range) != 2:
        raise DiagramSpecError('PlotError: y_range must be [ymin, ymax]')

    xmin = _as_finite_float(x_range[0], 'x_range[0]')
    xmax = _as_finite_float(x_range[1], 'x_range[1]')
    ymin = _as_finite_float(y_range[0], 'y_range[0]')
    ymax = _as_finite_float(y_range[1], 'y_range[1]')
    if xmin >= xmax or ymin >= ymax:
        raise DiagramSpecError('PlotError: x_range and y_range must satisfy min < max')

    curves = spec.get('curves') or []
    if not isinstance(curves, list):
        raise DiagramSpecError('PlotError: curves must be a list')
    if len(curves) > MAX_CURVES:
        raise DiagramSpecError(f'PlotError: exceeds max {MAX_CURVES} curves')

    pad_l, pad_r, pad_t, pad_b = 44.0, 32.0, 30.0, 38.0
    plot_w = max(80.0, width - pad_l - pad_r)
    plot_h = max(80.0, height - pad_t - pad_b)

    sx = plot_w / (xmax - xmin)
    sy = plot_h / (ymax - ymin)

    def to_px(mx: float, my: float) -> tuple[float, float]:
        return (
            pad_l + (mx - xmin) * sx,
            pad_t + (ymax - my) * sy,
        )

    defs_svg: list[str] = [
        f'<clipPath id="plot-clip"><rect x="{_fmt(pad_l)}" y="{_fmt(pad_t)}" '
        f'width="{_fmt(plot_w)}" height="{_fmt(plot_h)}" /></clipPath>',
    ]
    body_svg: list[str] = []
    tikz_lines: list[str] = []

    raw_xticks = spec.get('x_ticks')
    x_ticks = (
        [_as_finite_float(t, 'x_ticks') for t in raw_xticks]
        if isinstance(raw_xticks, list) and raw_xticks
        else _nice_ticks(xmin, xmax)
    )
    raw_yticks = spec.get('y_ticks')
    y_ticks = (
        [_as_finite_float(t, 'y_ticks') for t in raw_yticks]
        if isinstance(raw_yticks, list) and raw_yticks
        else _nice_ticks(ymin, ymax)
    )

    show_grid = bool(spec.get('show_grid', True))
    if show_grid:
        for tx in x_ticks:
            if xmin <= tx <= xmax:
                px, _ = to_px(tx, ymin)
                body_svg.append(
                    f'<line x1="{_fmt(px)}" y1="{_fmt(pad_t)}" x2="{_fmt(px)}" y2="{_fmt(pad_t + plot_h)}" '
                    f'stroke="{STROKE_GRID}" stroke-width="0.9" />'
                )
        for ty in y_ticks:
            if ymin <= ty <= ymax:
                _, py = to_px(xmin, ty)
                body_svg.append(
                    f'<line x1="{_fmt(pad_l)}" y1="{_fmt(py)}" x2="{_fmt(pad_l + plot_w)}" y2="{_fmt(py)}" '
                    f'stroke="{STROKE_GRID}" stroke-width="0.9" />'
                )

    # Axes placement (at 0 if within range, else clamped to edge)
    axis_y_val = 0.0 if ymin <= 0.0 <= ymax else ymin
    axis_x_val = 0.0 if xmin <= 0.0 <= xmax else xmin
    _, x_axis_py = to_px(xmin, axis_y_val)
    y_axis_px, _ = to_px(axis_x_val, ymin)

    # X axis + arrowhead
    x_end_px = pad_l + plot_w + 10.0
    body_svg.append(
        f'<line x1="{_fmt(pad_l - 4.0)}" y1="{_fmt(x_axis_py)}" x2="{_fmt(x_end_px)}" y2="{_fmt(x_axis_py)}" '
        f'stroke="{STROKE_AXIS}" stroke-width="1.35" />'
    )
    body_svg.append(
        f'<polygon points="{_fmt(x_end_px + 4.0)},{_fmt(x_axis_py)} '
        f'{_fmt(x_end_px - 4.0)},{_fmt(x_axis_py - 3.5)} '
        f'{_fmt(x_end_px - 4.0)},{_fmt(x_axis_py + 3.5)}" fill="{STROKE_AXIS}" />'
    )

    # Y axis + arrowhead
    y_top_px = pad_t - 10.0
    body_svg.append(
        f'<line x1="{_fmt(y_axis_px)}" y1="{_fmt(pad_t + plot_h + 4.0)}" x2="{_fmt(y_axis_px)}" y2="{_fmt(y_top_px)}" '
        f'stroke="{STROKE_AXIS}" stroke-width="1.35" />'
    )
    body_svg.append(
        f'<polygon points="{_fmt(y_axis_px)},{_fmt(y_top_px - 4.0)} '
        f'{_fmt(y_axis_px - 3.5)},{_fmt(y_top_px + 4.0)} '
        f'{_fmt(y_axis_px + 3.5)},{_fmt(y_top_px + 4.0)}" fill="{STROKE_AXIS}" />'
    )

    x_label = str(spec.get('x_label', 'x')).strip() or 'x'
    y_label = str(spec.get('y_label', 'y')).strip() or 'y'
    body_svg.append(_render_math_text_svg(x_end_px + 12.0, x_axis_py + 1.0, x_label, font_size=14.0))
    body_svg.append(_render_math_text_svg(y_axis_px + 12.0, y_top_px - 1.0, y_label, font_size=14.0))

    # Ticks & labels
    origin_in_view = (xmin <= 0.0 <= xmax) and (ymin <= 0.0 <= ymax)
    for tx in x_ticks:
        if not (xmin <= tx <= xmax):
            continue
        if origin_in_view and abs(tx) < 1e-7:
            continue
        px, _ = to_px(tx, axis_y_val)
        body_svg.append(
            f'<line x1="{_fmt(px)}" y1="{_fmt(x_axis_py - 3.0)}" x2="{_fmt(px)}" y2="{_fmt(x_axis_py + 3.0)}" '
            f'stroke="{STROKE_AXIS}" stroke-width="1.1" />'
        )
        body_svg.append(
            _render_math_text_svg(px, x_axis_py + 13.0, _fmt_num_label(tx), font_size=11.0, fill=TEXT_MUTED, font_family=FONT_UI)
        )
    for ty in y_ticks:
        if not (ymin <= ty <= ymax):
            continue
        if origin_in_view and abs(ty) < 1e-7:
            continue
        _, py = to_px(axis_x_val, ty)
        body_svg.append(
            f'<line x1="{_fmt(y_axis_px - 3.0)}" y1="{_fmt(py)}" x2="{_fmt(y_axis_px + 3.0)}" y2="{_fmt(py)}" '
            f'stroke="{STROKE_AXIS}" stroke-width="1.1" />'
        )
        body_svg.append(
            _render_math_text_svg(
                y_axis_px - 9.0, py, _fmt_num_label(ty), font_size=11.0, anchor='end', fill=TEXT_MUTED, font_family=FONT_UI
            )
        )

    if origin_in_view and bool(spec.get('show_origin', True)):
        ox, oy = to_px(0.0, 0.0)
        body_svg.append(_render_math_text_svg(ox - 10.0, oy + 12.0, 'O', font_size=13.0))

    tikz_lines.append(f'  \\draw[->] ({_fmt(xmin)},0) -- ({_fmt(xmax)},0) node[right] {{${x_label}$}};')
    tikz_lines.append(f'  \\draw[->] (0,{_fmt(ymin)}) -- (0,{_fmt(ymax)}) node[above] {{${y_label}$}};')

    # Curves
    curve_svg_parts: list[str] = []
    for idx, curve in enumerate(curves):
        if not isinstance(curve, dict):
            raise DiagramSpecError(f'PlotError: curve {idx} must be an object')
        expr = curve.get('expr')
        if not isinstance(expr, str) or not expr.strip():
            raise DiagramSpecError(f'PlotError: curve {idx} missing expr')
        dom = curve.get('domain')
        if isinstance(dom, list) and len(dom) == 2:
            dmin = max(xmin, _as_finite_float(dom[0], f'curve {idx}.domain[0]'))
            dmax = min(xmax, _as_finite_float(dom[1], f'curve {idx}.domain[1]'))
        else:
            dmin, dmax = xmin, xmax
        if dmin >= dmax:
            raise DiagramSpecError(f'PlotError: curve {idx} domain is empty or outside x_range')

        segs = _sample_curve_segments(expr, dmin, dmax, ymin, ymax)
        style = str(curve.get('style', 'solid')).strip()
        color = _safe_color(curve.get('color'), STROKE_CURVE)
        dash = ' stroke-dasharray="5,4"' if style == 'dashed' else ''
        sw = '1.4' if style == 'dashed' else '1.85'

        for seg in segs:
            pts_str = ' '.join(f'{_fmt(to_px(x, y)[0])},{_fmt(to_px(x, y)[1])}' for x, y in seg)
            curve_svg_parts.append(
                f'<polyline points="{pts_str}" fill="none" stroke="{color}" '
                f'stroke-width="{sw}" stroke-linecap="round" stroke-linejoin="round"{dash} />'
            )
            sampled_tikz = seg[:: max(1, len(seg) // 25)]
            if sampled_tikz[-1] != seg[-1]:
                sampled_tikz.append(seg[-1])
            coords_str = ' '.join(f'({_fmt(x)},{_fmt(y)})' for x, y in sampled_tikz)
            tikz_opt = 'dashed' if style == 'dashed' else 'thick'
            tikz_lines.append(f'  \\draw[{tikz_opt}] plot[smooth] coordinates {{ {coords_str} }};')

        label = curve.get('label')
        if isinstance(label, str) and label.strip() and segs:
            last_seg = segs[-1]
            # Find last point comfortably inside the plot box
            chosen = None
            for x_v, y_v in reversed(last_seg):
                if xmin + 0.05 * (xmax - xmin) <= x_v <= xmax - 0.05 * (xmax - xmin) and ymin + 0.08 * (ymax - ymin) <= y_v <= ymax - 0.08 * (ymax - ymin):
                    chosen = (x_v, y_v)
                    break
            if chosen is not None:
                lx, ly = to_px(chosen[0], chosen[1])
                body_svg.append(
                    _render_math_text_svg(
                        min(width - 24.0, lx + 8.0),
                        max(18.0, ly - 10.0),
                        label.strip(),
                        font_size=12.5,
                        anchor='start',
                        fill=color,
                    )
                )

    if curve_svg_parts:
        body_svg.append(f'<g clip-path="url(#plot-clip)">{"".join(curve_svg_parts)}</g>')

    # Optional geometric overlays on top of coordinate plane
    raw_points = spec.get('points') or []
    if raw_points:
        pts, order = _solve_points(raw_points)
        geo_defs, geo_body, geo_tikz = _render_geometry_elements(
            spec,
            pts,
            order,
            to_px,
            0.5 * (sx + sy),
            float(width),
            float(height),
            clip_prefix='plot-geo',
        )
        defs_svg.extend(geo_defs)
        body_svg.extend(geo_body)
        for pid in order:
            tikz_lines.append(f'  \\coordinate ({pid}) at ({_fmt(pts[pid].x)},{_fmt(pts[pid].y)});')
        tikz_lines.extend(geo_tikz)
    elif spec.get('annotations'):
        for idx, ann in enumerate(spec.get('annotations') or []):
            if not isinstance(ann, dict):
                continue
            text = str(ann.get('text', '')).strip()
            if not text:
                continue
            ax, ay = to_px(
                _as_finite_float(ann.get('x', 0.0), f'annotation {idx}.x'),
                _as_finite_float(ann.get('y', 0.0), f'annotation {idx}.y'),
            )
            body_svg.append(_render_math_text_svg(ax, ay, text, font_size=12.5))

    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" '
        f'width="{width}" height="{height}">'
        f'<defs>{"".join(defs_svg)}</defs>'
        f'<rect x="0" y="0" width="{width}" height="{height}" fill="#FFFFFF" />'
        f'{"".join(body_svg)}'
        f'</svg>'
    )
    tikz = '\n'.join(
        [
            '\\begin{tikzpicture}[scale=0.75]',
            *tikz_lines,
            '\\end{tikzpicture}',
        ]
    )
    return {'svg': svg, 'tikz': tikz, 'width': width, 'height': height}


# ── Statistical Chart Compiler ───────────────────────────────────────────────

def _render_bar_panel(
    panel: dict[str, Any],
    x0: float,
    y0: float,
    w: float,
    h: float,
) -> tuple[list[str], list[str]]:
    items = panel.get('items') or panel.get('bars') or []
    if not isinstance(items, list) or len(items) == 0:
        raise DiagramSpecError('ChartError: bar chart requires non-empty items')

    parsed: list[tuple[str, float | None, str | None, str]] = []
    for idx, it in enumerate(items):
        if not isinstance(it, dict):
            raise DiagramSpecError(f'ChartError: bar item {idx} must be an object')
        label = str(it.get('label', f'Item {idx + 1}')).strip()
        raw_val = it.get('value')
        val = None if raw_val is None else _as_finite_float(raw_val, f'bar item {idx}.value')
        if val is not None and val < 0:
            raise DiagramSpecError(f'ChartError: bar item {idx} value must be non-negative')
        display = str(it['display']).strip() if it.get('display') is not None else None
        color = _safe_color(it.get('color'), CHART_PALETTE[idx % len(CHART_PALETTE)])
        parsed.append((label, val, display, color))

    known_vals = [v for _, v, _, _ in parsed if v is not None]
    max_val = max(known_vals) if known_vals else 10.0
    if panel.get('y_max') is not None:
        y_max = _as_finite_float(panel.get('y_max'), 'bar.y_max')
        if y_max <= 0:
            raise DiagramSpecError('ChartError: y_max must be positive')
    else:
        y_max = max(1.0, max_val * 1.18)

    svg: list[str] = []
    tikz: list[str] = []

    pad_l, pad_r, pad_t, pad_b = 46.0, 18.0, 34.0, 38.0
    pw = max(60.0, w - pad_l - pad_r)
    ph = max(60.0, h - pad_t - pad_b)
    ox, oy = x0 + pad_l, y0 + pad_t + ph

    title = str(panel.get('title', '')).strip()
    if title:
        svg.append(
            _render_math_text_svg(x0 + 0.5 * w, y0 + 14.0, title, font_size=13.0, font_family=FONT_UI, font_weight='600')
        )

    y_label = str(panel.get('y_label', '')).strip()
    if y_label:
        svg.append(
            _render_math_text_svg(ox - 4.0, y0 + pad_t - 12.0, y_label, font_size=11.0, anchor='end', fill=TEXT_MUTED, font_family=FONT_UI)
        )

    # Horizontal grid & Y ticks
    ticks = _nice_ticks(0.0, y_max, target=5)
    for tv in ticks:
        if tv < 0 or tv > y_max + 1e-9:
            continue
        ty = oy - (tv / y_max) * ph
        if tv > 0:
            svg.append(
                f'<line x1="{_fmt(ox)}" y1="{_fmt(ty)}" x2="{_fmt(ox + pw)}" y2="{_fmt(ty)}" '
                f'stroke="{STROKE_GRID}" stroke-width="0.9" />'
            )
        svg.append(
            f'<line x1="{_fmt(ox - 3.0)}" y1="{_fmt(ty)}" x2="{_fmt(ox)}" y2="{_fmt(ty)}" '
            f'stroke="{STROKE_AXIS}" stroke-width="1.1" />'
        )
        svg.append(
            _render_math_text_svg(ox - 7.0, ty, _fmt_num_label(tv), font_size=10.5, anchor='end', fill=TEXT_MUTED, font_family=FONT_UI)
        )

    # Axes
    svg.append(
        f'<line x1="{_fmt(ox)}" y1="{_fmt(oy)}" x2="{_fmt(ox + pw + 6.0)}" y2="{_fmt(oy)}" '
        f'stroke="{STROKE_AXIS}" stroke-width="1.35" />'
    )
    svg.append(
        f'<line x1="{_fmt(ox)}" y1="{_fmt(oy)}" x2="{_fmt(ox)}" y2="{_fmt(y0 + pad_t - 6.0)}" '
        f'stroke="{STROKE_AXIS}" stroke-width="1.35" />'
    )

    n = len(parsed)
    slot = pw / n
    bar_w = min(38.0, slot * 0.56)
    for idx, (label, val, display, color) in enumerate(parsed):
        cx = ox + (idx + 0.5) * slot
        if val is not None:
            bh = max(0.0, (val / y_max) * ph)
            by = oy - bh
            svg.append(
                f'<rect x="{_fmt(cx - 0.5 * bar_w)}" y="{_fmt(by)}" width="{_fmt(bar_w)}" height="{_fmt(bh)}" '
                f'fill="{color}" fill-opacity="0.82" stroke="{STROKE_MAIN}" stroke-width="1.0" />'
            )
            top_txt = display if display is not None else _fmt_num_label(val)
            svg.append(
                _render_math_text_svg(cx, by - 9.0, top_txt, font_size=11.0, fill=TEXT_COLOR, font_family=FONT_UI)
            )
            tikz.append(f'  \\filldraw[fill=blue!20] ({idx},0) rectangle ({idx + 0.6},{_fmt(val / y_max * 3.0)});')
        else:
            # Missing bar placeholder (common in "complete the bar chart" exam problems)
            ph_h = ph * 0.25
            svg.append(
                f'<rect x="{_fmt(cx - 0.5 * bar_w)}" y="{_fmt(oy - ph_h)}" width="{_fmt(bar_w)}" height="{_fmt(ph_h)}" '
                f'fill="none" stroke="{STROKE_AUX}" stroke-width="1.1" stroke-dasharray="4,3" />'
            )
            svg.append(
                _render_math_text_svg(cx, oy - ph_h - 9.0, display or '?', font_size=11.5, fill=TEXT_MUTED, font_family=FONT_UI)
            )
        svg.append(
            _render_math_text_svg(cx, oy + 15.0, label, font_size=11.5, fill=TEXT_COLOR, font_family=FONT_UI)
        )

    x_label = str(panel.get('x_label', '')).strip()
    if x_label:
        svg.append(
            _render_math_text_svg(ox + 0.5 * pw, oy + 30.0, x_label, font_size=11.0, fill=TEXT_MUTED, font_family=FONT_UI)
        )

    return svg, tikz


def _render_pie_panel(
    panel: dict[str, Any],
    x0: float,
    y0: float,
    w: float,
    h: float,
) -> tuple[list[str], list[str]]:
    items = panel.get('items') or panel.get('sectors') or []
    if not isinstance(items, list) or len(items) == 0:
        raise DiagramSpecError('ChartError: pie chart requires non-empty items')

    # Resolve weights/percentages/angles; allow unknown percentage items to split remainder
    raw_weights: list[float | None] = []
    labels: list[str] = []
    displays: list[str | None] = []
    colors: list[str] = []
    uses_percent = False
    uses_angle = False

    for idx, it in enumerate(items):
        if not isinstance(it, dict):
            raise DiagramSpecError(f'ChartError: pie item {idx} must be an object')
        labels.append(str(it.get('label', f'S{idx + 1}')).strip())
        displays.append(str(it['display']).strip() if it.get('display') is not None else None)
        colors.append(_safe_color(it.get('color'), CHART_PALETTE[idx % len(CHART_PALETTE)]))

        if it.get('angle_deg') is not None:
            uses_angle = True
            v = _as_finite_float(it.get('angle_deg'), f'pie item {idx}.angle_deg')
            if v <= 0:
                raise DiagramSpecError(f'ChartError: pie item {idx} angle_deg must be positive')
            raw_weights.append(v)
        elif it.get('percent') is not None:
            uses_percent = True
            v = _as_finite_float(it.get('percent'), f'pie item {idx}.percent')
            if v <= 0:
                raise DiagramSpecError(f'ChartError: pie item {idx} percent must be positive')
            raw_weights.append(v)
        elif it.get('value') is not None:
            v = _as_finite_float(it.get('value'), f'pie item {idx}.value')
            if v <= 0:
                raise DiagramSpecError(f'ChartError: pie item {idx} value must be positive')
            raw_weights.append(v)
        else:
            raw_weights.append(None)

    unknown_indices = [i for i, wv in enumerate(raw_weights) if wv is None]
    known_sum = sum(wv for wv in raw_weights if wv is not None)
    if unknown_indices:
        target_total = 360.0 if uses_angle else (100.0 if uses_percent else max(100.0, known_sum * 1.25))
        rem = target_total - known_sum
        if rem <= 1e-6:
            raise DiagramSpecError('ChartError: known pie sectors already meet or exceed 100%')
        each = rem / len(unknown_indices)
        for i in unknown_indices:
            raw_weights[i] = each

    weights = [float(wv) for wv in raw_weights if wv is not None]
    total = sum(weights)
    if total <= EPS:
        raise DiagramSpecError('ChartError: pie chart total must be positive')

    svg: list[str] = []
    tikz: list[str] = []

    title = str(panel.get('title', '')).strip()
    top_off = 26.0 if title else 12.0
    if title:
        svg.append(
            _render_math_text_svg(x0 + 0.5 * w, y0 + 14.0, title, font_size=13.0, font_family=FONT_UI, font_weight='600')
        )

    cx = x0 + 0.5 * w
    cy = y0 + top_off + 0.5 * (h - top_off - 10.0)
    r = max(32.0, min(w * 0.31, (h - top_off - 16.0) * 0.39))

    start_deg = -90.0  # start at 12 o'clock and move clockwise
    for idx, weight in enumerate(weights):
        sweep_deg = (weight / total) * 360.0
        end_deg = start_deg + sweep_deg
        a0 = math.radians(start_deg)
        a1 = math.radians(end_deg)
        x1, y1 = cx + r * math.cos(a0), cy + r * math.sin(a0)
        x2, y2 = cx + r * math.cos(a1), cy + r * math.sin(a1)
        large = 1 if sweep_deg > 180.0 else 0

        if sweep_deg >= 359.99:
            svg.append(
                f'<circle cx="{_fmt(cx)}" cy="{_fmt(cy)}" r="{_fmt(r)}" '
                f'fill="{colors[idx]}" fill-opacity="0.72" stroke="#FFFFFF" stroke-width="1.5" />'
            )
        else:
            svg.append(
                f'<path d="M {_fmt(cx)} {_fmt(cy)} L {_fmt(x1)} {_fmt(y1)} '
                f'A {_fmt(r)} {_fmt(r)} 0 {large} 1 {_fmt(x2)} {_fmt(y2)} Z" '
                f'fill="{colors[idx]}" fill-opacity="0.72" stroke="#FFFFFF" stroke-width="1.5" />'
            )

        mid_rad = math.radians(start_deg + 0.5 * sweep_deg)
        pct_text = displays[idx] if displays[idx] is not None else f'{_fmt_num_label(weight / total * 100.0)}%'
        lbl = f'{labels[idx]} {pct_text}'.strip()
        lx = cx + (r + 18.0) * math.cos(mid_rad)
        ly = cy + (r + 16.0) * math.sin(mid_rad)
        cos_m = math.cos(mid_rad)
        anchor = 'start' if cos_m > 0.25 else ('end' if cos_m < -0.25 else 'middle')
        # Leader line for clarity
        p_in_x, p_in_y = cx + (r * 0.85) * math.cos(mid_rad), cy + (r * 0.85) * math.sin(mid_rad)
        p_out_x, p_out_y = cx + (r + 10.0) * math.cos(mid_rad), cy + (r + 10.0) * math.sin(mid_rad)
        svg.append(
            f'<line x1="{_fmt(p_in_x)}" y1="{_fmt(p_in_y)}" x2="{_fmt(p_out_x)}" y2="{_fmt(p_out_y)}" '
            f'stroke="{STROKE_AUX}" stroke-width="0.9" />'
        )
        svg.append(
            _render_math_text_svg(lx, ly, lbl, font_size=11.0, anchor=anchor, fill=TEXT_COLOR, font_family=FONT_UI)
        )
        tikz.append(f'  % pie sector {labels[idx]}: {_fmt(sweep_deg)} deg')
        start_deg = end_deg

    # Outer crisp border
    svg.append(
        f'<circle cx="{_fmt(cx)}" cy="{_fmt(cy)}" r="{_fmt(r)}" fill="none" stroke="{STROKE_MAIN}" stroke-width="1.2" />'
    )
    return svg, tikz


def _render_line_chart(spec: dict[str, Any], width: int, height: int) -> tuple[list[str], list[str]]:
    categories = spec.get('categories')
    series = spec.get('series')
    if not series and isinstance(spec.get('items'), list):
        items = spec['items']
        categories = [str(it.get('label', i + 1)) for i, it in enumerate(items) if isinstance(it, dict)]
        series = [{'name': '', 'values': [it.get('value') for it in items if isinstance(it, dict)]}]

    if not isinstance(categories, list) or len(categories) < 2:
        raise DiagramSpecError('ChartError: line chart requires at least 2 categories')
    if not isinstance(series, list) or len(series) == 0:
        raise DiagramSpecError('ChartError: line chart requires at least 1 series')

    all_vals: list[float] = []
    parsed_series: list[tuple[str, list[float], str, str]] = []
    for s_idx, ser in enumerate(series):
        if not isinstance(ser, dict) or not isinstance(ser.get('values'), list):
            raise DiagramSpecError(f'ChartError: series {s_idx} must contain values list')
        if len(ser['values']) != len(categories):
            raise DiagramSpecError(f'ChartError: series {s_idx} length must match categories')
        vals = [_as_finite_float(v, f'series {s_idx}[{i}]') for i, v in enumerate(ser['values'])]
        all_vals.extend(vals)
        style = str(ser.get('style', 'solid')).strip()
        color = _safe_color(ser.get('color'), CHART_PALETTE[s_idx % len(CHART_PALETTE)])
        parsed_series.append((str(ser.get('name', '')).strip(), vals, style, color))

    y_min = min(0.0, min(all_vals))
    y_max = max(all_vals)
    if y_max <= y_min:
        y_max = y_min + 1.0
    else:
        y_max = y_max + 0.15 * (y_max - y_min)

    pad_l, pad_r, pad_t, pad_b = 48.0, 26.0, 34.0, 38.0
    pw = max(80.0, width - pad_l - pad_r)
    ph = max(80.0, height - pad_t - pad_b)
    ox, oy = pad_l, pad_t + ph

    svg: list[str] = []
    tikz: list[str] = []

    title = str(spec.get('title', '')).strip()
    if title:
        svg.append(
            _render_math_text_svg(0.5 * width, 15.0, title, font_size=13.5, font_family=FONT_UI, font_weight='600')
        )

    for tv in _nice_ticks(y_min, y_max, target=5):
        if tv < y_min - 1e-9 or tv > y_max + 1e-9:
            continue
        ty = oy - ((tv - y_min) / (y_max - y_min)) * ph
        svg.append(
            f'<line x1="{_fmt(ox)}" y1="{_fmt(ty)}" x2="{_fmt(ox + pw)}" y2="{_fmt(ty)}" '
            f'stroke="{STROKE_GRID}" stroke-width="0.9" />'
        )
        svg.append(
            _render_math_text_svg(ox - 7.0, ty, _fmt_num_label(tv), font_size=10.5, anchor='end', fill=TEXT_MUTED, font_family=FONT_UI)
        )

    svg.append(
        f'<line x1="{_fmt(ox)}" y1="{_fmt(oy)}" x2="{_fmt(ox + pw)}" y2="{_fmt(oy)}" '
        f'stroke="{STROKE_AXIS}" stroke-width="1.35" />'
    )
    svg.append(
        f'<line x1="{_fmt(ox)}" y1="{_fmt(oy)}" x2="{_fmt(ox)}" y2="{_fmt(pad_t)}" '
        f'stroke="{STROKE_AXIS}" stroke-width="1.35" />'
    )

    n = len(categories)
    xs = [ox + (i / (n - 1)) * pw for i in range(n)]
    for i, cat in enumerate(categories):
        svg.append(
            f'<line x1="{_fmt(xs[i])}" y1="{_fmt(oy)}" x2="{_fmt(xs[i])}" y2="{_fmt(oy + 4.0)}" '
            f'stroke="{STROKE_AXIS}" stroke-width="1.1" />'
        )
        svg.append(_render_math_text_svg(xs[i], oy + 16.0, str(cat), font_size=11.0, font_family=FONT_UI))

    for name, vals, style, color in parsed_series:
        pts_px = [(xs[i], oy - ((vals[i] - y_min) / (y_max - y_min)) * ph) for i in range(n)]
        pts_str = ' '.join(f'{_fmt(x)},{_fmt(y)}' for x, y in pts_px)
        dash = ' stroke-dasharray="5,4"' if style == 'dashed' else ''
        svg.append(
            f'<polyline points="{pts_str}" fill="none" stroke="{color}" stroke-width="1.8" '
            f'stroke-linejoin="round"{dash} />'
        )
        for i, (px, py) in enumerate(pts_px):
            svg.append(f'<circle cx="{_fmt(px)}" cy="{_fmt(py)}" r="3.2" fill="#FFFFFF" stroke="{color}" stroke-width="1.6" />')
            svg.append(
                _render_math_text_svg(px, py - 10.0, _fmt_num_label(vals[i]), font_size=10.5, fill=color, font_family=FONT_UI)
            )
        tikz_coords = ' '.join(f'({i},{_fmt(vals[i])})' for i in range(n))
        tikz.append(f'  \\draw plot[mark=*] coordinates {{ {tikz_coords} }}; % {name}')

    return svg, tikz


def _render_chart(spec: dict[str, Any], width: int, height: int) -> dict[str, Any]:
    chart_type = str(spec.get('chart_type', 'bar')).strip()
    svg_parts: list[str] = []
    tikz_lines: list[str] = []

    if chart_type == 'bar':
        s, t = _render_bar_panel(spec, 0.0, 0.0, float(width), float(height))
        svg_parts.extend(s)
        tikz_lines.extend(t)
    elif chart_type == 'pie':
        s, t = _render_pie_panel(spec, 0.0, 0.0, float(width), float(height))
        svg_parts.extend(s)
        tikz_lines.extend(t)
    elif chart_type == 'bar_and_pie':
        # Use wider layout by default for dual chart readability
        w_eff = max(width, 620)
        h_eff = max(height, 270)
        width, height = w_eff, h_eff
        bar_spec = spec.get('bar') if isinstance(spec.get('bar'), dict) else spec
        pie_spec = spec.get('pie') if isinstance(spec.get('pie'), dict) else spec
        left_w = width * 0.54
        right_w = width - left_w
        s1, t1 = _render_bar_panel(bar_spec, 0.0, 0.0, left_w, float(height))
        s2, t2 = _render_pie_panel(pie_spec, left_w, 0.0, right_w, float(height))
        svg_parts.extend(s1)
        svg_parts.append(
            f'<line x1="{_fmt(left_w)}" y1="18" x2="{_fmt(left_w)}" y2="{_fmt(height - 18)}" '
            f'stroke="{STROKE_GRID}" stroke-width="1.0" />'
        )
        svg_parts.extend(s2)
        tikz_lines.extend(t1)
        tikz_lines.extend(t2)
    elif chart_type == 'line':
        s, t = _render_line_chart(spec, width, height)
        svg_parts.extend(s)
        tikz_lines.extend(t)
    else:
        raise DiagramSpecError(f"ChartError: unsupported chart_type '{chart_type}'")

    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" '
        f'width="{width}" height="{height}">'
        f'<rect x="0" y="0" width="{width}" height="{height}" fill="#FFFFFF" />'
        f'{"".join(svg_parts)}'
        f'</svg>'
    )
    tikz = '\n'.join(['\\begin{tikzpicture}', *tikz_lines, '\\end{tikzpicture}'])
    return {'svg': svg, 'tikz': tikz, 'width': width, 'height': height}


# ── Number Line Compiler ─────────────────────────────────────────────────────

def _render_number_line(spec: dict[str, Any], width: int, height: int) -> dict[str, Any]:
    vmin = _as_finite_float(spec.get('min', -5), 'number_line.min')
    vmax = _as_finite_float(spec.get('max', 5), 'number_line.max')
    if vmin >= vmax:
        raise DiagramSpecError('NumberLineError: min must be strictly less than max')

    step = _as_finite_float(spec.get('step', 1), 'number_line.step')
    if step <= 0:
        raise DiagramSpecError('NumberLineError: step must be positive')

    w = max(width, 380)
    h = min(max(height, 110), 220)
    pad_x = 34.0
    line_y = h * 0.66
    span_px = w - 2.0 * pad_x - 12.0

    def to_x(v: float) -> float:
        return pad_x + ((v - vmin) / (vmax - vmin)) * span_px

    defs_svg: list[str] = []
    body_svg: list[str] = []
    tikz_lines: list[str] = [f'  \\draw[->] ({_fmt(vmin)},0) -- ({_fmt(vmax)},0);']

    # Main axis + right arrow
    x_right = pad_x + span_px + 10.0
    body_svg.append(
        f'<line x1="{_fmt(pad_x - 8.0)}" y1="{_fmt(line_y)}" x2="{_fmt(x_right)}" y2="{_fmt(line_y)}" '
        f'stroke="{STROKE_AXIS}" stroke-width="1.5" />'
    )
    body_svg.append(
        f'<polygon points="{_fmt(x_right + 5.0)},{_fmt(line_y)} '
        f'{_fmt(x_right - 4.0)},{_fmt(line_y - 4.0)} '
        f'{_fmt(x_right - 4.0)},{_fmt(line_y + 4.0)}" fill="{STROKE_AXIS}" />'
    )

    raw_ticks = spec.get('ticks')
    if isinstance(raw_ticks, list) and raw_ticks:
        ticks = [_as_finite_float(t, 'number_line.ticks') for t in raw_ticks]
    else:
        ticks = []
        cur = math.ceil(vmin / step - 1e-9) * step
        while cur <= vmax + 1e-9 and len(ticks) < 40:
            ticks.append(round(cur, 8))
            cur += step

    for tv in ticks:
        if vmin - 1e-9 <= tv <= vmax + 1e-9:
            tx = to_x(tv)
            body_svg.append(
                f'<line x1="{_fmt(tx)}" y1="{_fmt(line_y - 4.5)}" x2="{_fmt(tx)}" y2="{_fmt(line_y + 4.5)}" '
                f'stroke="{STROKE_AXIS}" stroke-width="1.2" />'
            )
            body_svg.append(
                _render_math_text_svg(tx, line_y + 18.0, _fmt_num_label(tv), font_size=12.0, font_family=FONT_UI)
            )

    # Intervals (inequality solution rays / bounded intervals)
    intervals = spec.get('intervals') or []
    if not isinstance(intervals, list):
        raise DiagramSpecError('NumberLineError: intervals must be a list')

    endpoints_to_draw: list[tuple[float, bool, str | None]] = []

    for idx, iv in enumerate(intervals):
        if not isinstance(iv, dict):
            raise DiagramSpecError(f'NumberLineError: interval {idx} must be an object')
        iv_from = _as_finite_float(iv['from'], f'interval {idx}.from') if iv.get('from') is not None else None
        iv_to = _as_finite_float(iv['to'], f'interval {idx}.to') if iv.get('to') is not None else None
        from_closed = bool(iv.get('from_closed', False))
        to_closed = bool(iv.get('to_closed', False))
        direction = str(iv.get('direction', '')).strip()
        rise = float(iv.get('height', 24.0 + idx * 14.0))
        rise = max(16.0, min(line_y - 16.0, rise))
        top_y = line_y - rise
        shaded = bool(iv.get('shaded', True))
        color = _safe_color(iv.get('color'), STROKE_CURVE)

        if iv_from is not None and iv_to is not None:
            if iv_from > iv_to:
                raise DiagramSpecError(f'NumberLineError: interval {idx} has from > to')
            xa, xb = to_x(iv_from), to_x(iv_to)
            if shaded:
                clip_id = f'nl-shade-{idx}'
                c_def, grp = _shaded_polygon_svg(
                    [(xa, line_y), (xa, top_y), (xb, top_y), (xb, line_y)],
                    clip_id,
                    stroke_mode='none',
                )
                defs_svg.append(c_def)
                body_svg.append(grp)
            body_svg.append(
                f'<polyline points="{_fmt(xa)},{_fmt(line_y)} {_fmt(xa)},{_fmt(top_y)} '
                f'{_fmt(xb)},{_fmt(top_y)} {_fmt(xb)},{_fmt(line_y)}" '
                f'fill="none" stroke="{color}" stroke-width="1.6" stroke-linejoin="round" />'
            )
            endpoints_to_draw.append((iv_from, from_closed, None))
            endpoints_to_draw.append((iv_to, to_closed, None))
            tikz_lines.append(f'  \\draw[thick] ({_fmt(iv_from)},0) -- ({_fmt(iv_from)},0.5) -- ({_fmt(iv_to)},0.5) -- ({_fmt(iv_to)},0);')
        elif iv_from is not None and (direction in ('', 'right')):
            xa = to_x(iv_from)
            xb = x_right - 4.0
            if shaded:
                clip_id = f'nl-shade-{idx}'
                c_def, grp = _shaded_polygon_svg(
                    [(xa, line_y), (xa, top_y), (xb, top_y), (xb, line_y)],
                    clip_id,
                    stroke_mode='none',
                )
                defs_svg.append(c_def)
                body_svg.append(grp)
            body_svg.append(
                f'<polyline points="{_fmt(xa)},{_fmt(line_y)} {_fmt(xa)},{_fmt(top_y)} {_fmt(xb)},{_fmt(top_y)}" '
                f'fill="none" stroke="{color}" stroke-width="1.6" stroke-linejoin="round" />'
            )
            endpoints_to_draw.append((iv_from, from_closed, None))
            tikz_lines.append(f'  \\draw[thick,->] ({_fmt(iv_from)},0) -- ({_fmt(iv_from)},0.5) -- ({_fmt(vmax)},0.5);')
        elif iv_to is not None and (direction in ('', 'left')):
            xa = pad_x - 4.0
            xb = to_x(iv_to)
            if shaded:
                clip_id = f'nl-shade-{idx}'
                c_def, grp = _shaded_polygon_svg(
                    [(xa, line_y), (xa, top_y), (xb, top_y), (xb, line_y)],
                    clip_id,
                    stroke_mode='none',
                )
                defs_svg.append(c_def)
                body_svg.append(grp)
            body_svg.append(
                f'<polyline points="{_fmt(xb)},{_fmt(line_y)} {_fmt(xb)},{_fmt(top_y)} {_fmt(xa)},{_fmt(top_y)}" '
                f'fill="none" stroke="{color}" stroke-width="1.6" stroke-linejoin="round" />'
            )
            endpoints_to_draw.append((iv_to, to_closed, None))
            tikz_lines.append(f'  \\draw[thick,->] ({_fmt(iv_to)},0) -- ({_fmt(iv_to)},0.5) -- ({_fmt(vmin)},0.5);')
        else:
            raise DiagramSpecError(f'NumberLineError: interval {idx} requires from and/or to')

    # Explicit standalone points
    for idx, pt in enumerate(spec.get('points') or []):
        if not isinstance(pt, dict):
            raise DiagramSpecError(f'NumberLineError: point {idx} must be an object')
        val = _as_finite_float(pt.get('value'), f'point {idx}.value')
        closed = bool(pt.get('closed', True))
        label = str(pt['label']).strip() if pt.get('label') is not None else None
        endpoints_to_draw.append((val, closed, label))

    for val, closed, label in endpoints_to_draw:
        px = to_x(val)
        fill = STROKE_MAIN if closed else '#FFFFFF'
        body_svg.append(
            f'<circle cx="{_fmt(px)}" cy="{_fmt(line_y)}" r="4.0" fill="{fill}" stroke="{STROKE_MAIN}" stroke-width="1.6" />'
        )
        if label:
            body_svg.append(_render_math_text_svg(px, line_y - 14.0, label, font_size=12.5))
        style_tikz = 'fill=black' if closed else 'fill=white'
        tikz_lines.append(f'  \\draw[{style_tikz}] ({_fmt(val)},0) circle (2pt);')

    defs_block = f'<defs>{"".join(defs_svg)}</defs>' if defs_svg else ''
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}">'
        f'{defs_block}'
        f'<rect x="0" y="0" width="{w}" height="{h}" fill="#FFFFFF" />'
        f'{"".join(body_svg)}'
        f'</svg>'
    )
    tikz = '\n'.join(['\\begin{tikzpicture}', *tikz_lines, '\\end{tikzpicture}'])
    return {'svg': svg, 'tikz': tikz, 'width': w, 'height': h}


# ── Public Dispatcher ────────────────────────────────────────────────────────

def render_diagram(
    spec: dict[str, Any],
    *,
    width: int | None = None,
    height: int | None = None,
) -> dict[str, Any]:
    """Compile a declarative mathematical diagram spec into clean SVG + TikZ."""
    if not isinstance(spec, dict):
        raise DiagramSpecError('SpecError: diagram spec must be a JSON object')

    kind = str(spec.get('kind', '')).strip()
    if kind not in ('geometry', 'function_plot', 'chart', 'number_line'):
        raise DiagramSpecError(
            f"SpecError: unsupported diagram kind '{kind}' (expected geometry, function_plot, chart, or number_line)"
        )

    default_dims = {
        'geometry': (360, 280),
        'function_plot': (400, 320),
        'chart': (440, 280),
        'number_line': (420, 130),
    }
    def_w, def_h = default_dims[kind]
    raw_w = width if width is not None else spec.get('width', def_w)
    raw_h = height if height is not None else spec.get('height', def_h)
    try:
        w = int(raw_w)
        h = int(raw_h)
    except (TypeError, ValueError) as exc:
        raise DiagramSpecError('SpecError: width and height must be integers') from exc

    if not (160 <= w <= 1200 and 100 <= h <= 1200):
        raise DiagramSpecError('SpecError: width must be in 160..1200 and height in 100..1200')

    if kind == 'geometry':
        return _render_geometry(spec, w, h)
    if kind == 'function_plot':
        return _render_function_plot(spec, w, h)
    if kind == 'chart':
        return _render_chart(spec, w, h)
    return _render_number_line(spec, w, h)
