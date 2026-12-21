"""Deterministic, sandboxed mathematical diagram compiler (SceneGraph IR -> SVG + TikZ).

Supports four declarative scene kinds:
- geometry: plane/wireframe geometry with topological point construction
  (including on_extension and tangent_point), deterministic non-degeneracy
  validation, right-angle squares, angle marks, shaded polygons, and
  collision-free vertex labels
- function_plot: Cartesian axes, grids, AST-sandboxed curves with asymptote
  discontinuity breaking, Liang-Barsky clipping, and geometric overlays
- chart: bar, pie, bar_and_pie dual charts, and line charts
- number_line: number lines with open/closed points and staggered intervals

All kinds compile into a single immutable SceneGraph IR (scene_ir.py) consumed
verbatim by emit_svg.py and emit_tikz.py to guarantee 100% dual-backend parity.
"""

from __future__ import annotations

import ast
from dataclasses import dataclass
import math
import re
from typing import Any

import numpy as np

from emit_svg import emit_svg
from emit_tikz import emit_tikz
from scene_ir import (
    CHART_PALETTE,
    EPS,
    FILL_SHADE,
    FONT_MATH,
    FONT_UI,
    MAX_SVG_CHARS,
    STROKE_AUX,
    STROKE_AXIS,
    STROKE_CURVE,
    STROKE_GRID,
    STROKE_MAIN,
    TEXT_COLOR,
    TEXT_MUTED,
    ArcPrim,
    CirclePrim,
    ClipRect,
    DegenerateGeometryError,
    DiagramSpecError,
    EllipsePrim,
    NamedCoord,
    PointDotPrim,
    PolygonPrim,
    PolylinePrim,
    RectPrim,
    RichTextIR,
    SceneGraph,
    ScenePrimitive,
    SectorPrim,
    SegmentPrim,
    TextPrim,
    TickMarkPrim,
    UnsupportedDiagramError,
    clip_polyline_rect,
    clip_segment_rect,
    fmt_num_label,
    parse_rich_text,
    safe_color,
)

__all__ = [
    'DegenerateGeometryError',
    'DiagramSpecError',
    'RichTextIR',
    'SceneGraph',
    'UnsupportedDiagramError',
    '_solve_points',
    'build_scene',
    'parse_rich_text',
    'render_diagram',
    'safe_eval_expr',
]

# ── Compiler Budgets & Validation Patterns ───────────────────────────────────

MAX_EXPR_LEN = 200
MAX_AST_NODES = 80
MAX_AST_DEPTH = 16
MAX_EXPONENT = 20.0
MAX_POINTS = 64
MAX_SEGMENTS = 128
MAX_POLYGONS = 24
MAX_POLYGON_VERTICES = 32
MAX_CIRCLES = 24
MAX_ARCS = 32
MAX_RIGHT_ANGLES = 32
MAX_ANGLE_MARKS = 32
MAX_CURVES = 24
MAX_ANNOTATIONS = 64
MAX_TICKS = 40
MAX_INTERVALS = 16
MAX_CHART_ITEMS = 24
MAX_CHART_SERIES = 8
MAX_COORD_ABS = 1_000_000.0

_CTRL_CHAR_RE = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]')
_POINT_ID_RE = re.compile(r"^[A-Za-z0-9_']{1,24}$")

_UNSUPPORTED_KINDS: frozenset[str] = frozenset(
    {
        'unsupported',
        'fallback',
        'fallback_image',
        'box_plot',
        'boxplot',
        'box',
        'scatter',
        'scatter_plot',
        'histogram',
        'stem_leaf',
        'stem_and_leaf',
        '3d',
        'solid_3d',
        '3d_shaded',
        '3d_geometry',
        'circuit',
        'circuit_diagram',
        'schematic',
        'multi_panel',
        'composite',
        'table_and_chart',
        'table',
    }
)

_UNSUPPORTED_CHART_TYPES: frozenset[str] = frozenset(
    {
        'box_plot',
        'boxplot',
        'box',
        'box_and_pie',
        'scatter',
        'scatter_plot',
        'histogram',
        'stem_leaf',
        'stem_and_leaf',
        'radar',
        'bubble',
        'heatmap',
        'violin',
        'table',
        'multi',
        'multi_panel',
        'triple',
    }
)


def _validate_no_control_chars(obj: Any, path: str = 'spec') -> None:
    """Reject illegal XML 1.0 control characters anywhere in the spec."""
    if isinstance(obj, str):
        if _CTRL_CHAR_RE.search(obj):
            raise DiagramSpecError(
                f'TextError: {path} contains illegal XML control characters '
                '(escape LaTeX backslashes as \\\\ or use plain Unicode symbols in JSON)'
            )
    elif isinstance(obj, dict):
        for k, v in obj.items():
            if isinstance(k, str) and _CTRL_CHAR_RE.search(k):
                raise DiagramSpecError(f'TextError: {path} key contains illegal XML control characters')
            _validate_no_control_chars(v, f'{path}.{k}')
    elif isinstance(obj, list):
        for i, item in enumerate(obj):
            _validate_no_control_chars(item, f'{path}[{i}]')


def _as_finite_float(val: Any, name: str, *, max_abs: float = MAX_COORD_ABS) -> float:
    if isinstance(val, bool):
        raise DiagramSpecError(f'Invalid number for {name}')
    if isinstance(val, (int, float)):
        f = float(val)
        if not math.isfinite(f):
            raise DiagramSpecError(f'Non-finite number for {name}')
        if abs(f) > max_abs:
            raise DiagramSpecError(f'Value for {name} exceeds allowed coordinate magnitude ({int(max_abs)})')
        return f
    if isinstance(val, str) and val.strip():
        arr = safe_eval_expr(val.strip(), np.array([0.0], dtype=np.float64), allow_x=False)
        f = float(arr[0])
        if not math.isfinite(f):
            raise DiagramSpecError(f'Expression for {name} evaluated to non-finite value')
        if abs(f) > max_abs:
            raise DiagramSpecError(f'Expression for {name} exceeds allowed coordinate magnitude ({int(max_abs)})')
        return f
    raise DiagramSpecError(f'Missing or invalid numeric value for {name}')


def _opt_float(val: Any, default: float, name: str, *, max_abs: float = MAX_COORD_ABS) -> float:
    if val is None:
        return default
    return _as_finite_float(val, name, max_abs=max_abs)


def _opt_int(val: Any, default: int, name: str) -> int:
    if val is None:
        return default
    if isinstance(val, bool):
        raise DiagramSpecError(f'Invalid integer for {name}')
    if isinstance(val, int):
        return val
    if isinstance(val, float) and math.isfinite(val) and abs(val - round(val)) < 1e-9:
        return int(round(val))
    if isinstance(val, str) and val.strip():
        try:
            return int(val.strip())
        except ValueError as exc:
            raise DiagramSpecError(f'Invalid integer for {name}') from exc
    raise DiagramSpecError(f'Invalid integer for {name}')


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
                if finite_exp.size > 0 and float(np.max(finite_exp) - np.min(finite_exp)) < 1e-12:
                    exp_val = float(finite_exp[0])
                    matched_pq: tuple[int, int] | None = None
                    for q in (3, 5, 7, 9):
                        p = int(round(exp_val * q))
                        if abs(exp_val - p / q) < 1e-9 and math.gcd(abs(p), q) == 1:
                            matched_pq = (p, q)
                            break
                    if matched_pq is not None:
                        p, _ = matched_pq
                        out = np.power(np.abs(left), exp_val)
                        if p % 2 != 0:
                            out = np.where(left < 0.0, -out, out)
                        return out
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


# ── Capability Boundary & Refusal Gate ───────────────────────────────────────

def _check_capability_gate(spec: dict[str, Any]) -> str:
    """Enforce deterministic out-of-scope refusal before solving or rendering."""
    if spec.get('supported') is False:
        reason = str(spec.get('reason') or 'diagram explicitly marked unsupported').strip()
        raise UnsupportedDiagramError(reason)

    if spec.get('has_3d_shading') is True or spec.get('is_3d_shaded') is True:
        raise UnsupportedDiagramError('3D shaded solid rendering is outside 2D vector compiler scope')
    if str(spec.get('projection') or '').strip().lower() in ('3d_shaded', '3d_solid', 'perspective_3d'):
        raise UnsupportedDiagramError('3D shaded projection is outside 2D vector compiler scope')
    if spec.get('circuit_elements') or spec.get('components'):
        raise UnsupportedDiagramError('circuit schematic rendering is outside vector compiler scope')
    if spec.get('box_plot') is not None or spec.get('boxplot') is not None:
        raise UnsupportedDiagramError('box_plot is outside supported chart types')

    for multi_key in ('subplots', 'panels', 'charts'):
        val = spec.get(multi_key)
        if isinstance(val, list) and len(val) > 2:
            raise UnsupportedDiagramError(f'multi-panel layout with {len(val)} (>2) subplots is unsupported')

    raw_kind = str(spec.get('kind') or '').strip()
    kind_lower = raw_kind.lower()
    if kind_lower in _UNSUPPORTED_KINDS:
        reason = str(spec.get('reason') or f"diagram kind '{raw_kind}' is unsupported").strip()
        raise UnsupportedDiagramError(reason)

    if raw_kind == 'chart':
        raw_ct = str(spec.get('chart_type', 'bar')).strip()
        if raw_ct.lower() in _UNSUPPORTED_CHART_TYPES:
            raise UnsupportedDiagramError(f"chart_type '{raw_ct}' is unsupported; fall back to original image")

    if raw_kind not in ('geometry', 'function_plot', 'chart', 'number_line'):
        raise DiagramSpecError(
            f"SpecError: unsupported diagram kind '{raw_kind}' (expected geometry, function_plot, chart, or number_line)"
        )
    return raw_kind


# ── Geometry Point Solver & Non-Degenerate Validator ─────────────────────────

@dataclass
class _ResolvedPoint:
    id: str
    x: float
    y: float
    label: str
    show_label: bool
    show_dot: bool
    allow_coincident: bool = False
    op: str = 'coords'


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
        raise DegenerateGeometryError(f'GeometryError: degenerate zero-length segment in {ctx}')
    return dx / length, dy / length, length


def _intersect_lines(
    ax1: float, ay1: float, ax2: float, ay2: float,
    bx1: float, by1: float, bx2: float, by2: float,
    ctx: str,
) -> tuple[float, float]:
    dax, day = ax2 - ax1, ay2 - ay1
    dbx, dby = bx2 - bx1, by2 - by1
    if math.hypot(dax, day) < EPS or math.hypot(dbx, dby) < EPS:
        raise DegenerateGeometryError(f'GeometryError: degenerate line in {ctx}')
    denom = dax * dby - day * dbx
    if abs(denom) < EPS:
        raise DiagramSpecError(f'GeometryError: lines in {ctx} are parallel or coincident')
    t = ((bx1 - ax1) * dby - (by1 - ay1) * dbx) / denom
    return ax1 + t * dax, ay1 + t * day


def _angle_diff_ccw(a: float, b: float) -> float:
    return (b - a) % (2.0 * math.pi)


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
        if not _POINT_ID_RE.fullmatch(pid):
            raise DiagramSpecError(
                f"GeometryError: invalid point id '{pid}' (must match A-Za-z0-9_' and 1..24 chars)"
            )
        if pid in pts:
            raise DiagramSpecError(f"GeometryError: duplicate point id '{pid}'")

        op = str(item.get('op') or 'coords').strip()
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
            ratio = _opt_float(item.get('ratio'), 0.5, f'{ctx}.ratio')
            x = pa.x + ratio * (pb.x - pa.x)
            y = pa.y + ratio * (pb.y - pa.y)
        elif op == 'on_extension':
            # Deterministic extension of segment A->B beyond B: P = B + ratio*(B-A) or B + distance*unit(B-A)
            pa = _require_point(pts, item.get('from_pt') or item.get('a') or item.get('from'), ctx)
            pb = _require_point(pts, item.get('through_pt') or item.get('b') or item.get('through'), ctx)
            ux, uy, seg_len = _unit_vec(pb.x - pa.x, pb.y - pa.y, ctx)
            raw_dist = item.get('distance') if item.get('distance') is not None else item.get('dist')
            if raw_dist is not None:
                dist = _as_finite_float(raw_dist, f'{ctx}.distance')
                if dist <= EPS:
                    raise DegenerateGeometryError(f'GeometryError: degenerate {ctx} extension distance must be > 0')
                x = pb.x + dist * ux
                y = pb.y + dist * uy
            else:
                ratio = _opt_float(item.get('ratio'), 1.0, f'{ctx}.ratio')
                if ratio <= EPS:
                    raise DegenerateGeometryError(f'GeometryError: degenerate {ctx} extension ratio must be > 0')
                x = pb.x + ratio * (pb.x - pa.x)
                y = pb.y + ratio * (pb.y - pa.y)
        elif op == 'tangent_point':
            # Exact external tangent point from external point P to circle (center, radius/through)
            ext_id = (
                item.get('from_pt')
                or item.get('p')
                or item.get('point')
                or item.get('external')
                or item.get('from')
            )
            ext = _require_point(pts, ext_id, ctx)
            center = _require_point(pts, item.get('center'), ctx)
            if item.get('through') is not None:
                tp = _require_point(pts, item.get('through'), ctx)
                _, _, radius = _unit_vec(tp.x - center.x, tp.y - center.y, ctx)
            else:
                radius = _as_finite_float(item.get('radius'), f'{ctx}.radius')
                if radius <= EPS:
                    raise DegenerateGeometryError(f'GeometryError: degenerate {ctx} radius must be positive')
            dx, dy = ext.x - center.x, ext.y - center.y
            d = math.hypot(dx, dy)
            if d <= radius * (1.0 + 1e-6) + 1e-12:
                raise DegenerateGeometryError(
                    f"GeometryError: degenerate {ctx} external point '{ext.id}' is inside or on circle '{center.id}'"
                )
            ux, uy = dx / d, dy / d
            cos_a = radius / d
            sin_a = math.sqrt(max(0.0, 1.0 - cos_a * cos_a))
            # CCW and CW tangent points on circle around center relative to ray center->ext
            t_ccw = (
                center.x + radius * (cos_a * ux - sin_a * uy),
                center.y + radius * (cos_a * uy + sin_a * ux),
            )
            t_cw = (
                center.x + radius * (cos_a * ux + sin_a * uy),
                center.y + radius * (cos_a * uy - sin_a * ux),
            )
            raw_side = item.get('side')
            if raw_side is not None and str(raw_side).strip():
                side = str(raw_side).strip().lower()
                if side not in ('left', 'right', 'upper', 'lower'):
                    raise DiagramSpecError(
                        f"GeometryError: {ctx} side must be 'left', 'right', 'upper', or 'lower'"
                    )
                if side == 'upper':
                    x, y = t_ccw if (t_ccw[1] > t_cw[1] + 1e-9 or (abs(t_ccw[1] - t_cw[1]) <= 1e-9)) else t_cw
                elif side == 'lower':
                    x, y = t_ccw if t_ccw[1] < t_cw[1] - 1e-9 else t_cw
                elif side == 'left':
                    if abs(t_ccw[0] - t_cw[0]) > 1e-9:
                        x, y = t_ccw if t_ccw[0] < t_cw[0] else t_cw
                    else:
                        x, y = t_ccw
                else:  # right
                    if abs(t_ccw[0] - t_cw[0]) > 1e-9:
                        x, y = t_ccw if t_ccw[0] > t_cw[0] else t_cw
                    else:
                        x, y = t_cw
            else:
                pick = _opt_int(item.get('pick'), 0, f'{ctx}.pick')
                if pick not in (0, 1):
                    raise DiagramSpecError(f'GeometryError: {ctx} pick must be 0 or 1')
                x, y = t_ccw if pick == 0 else t_cw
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
            scale = _opt_float(item.get('scale'), 1.0, f'{ctx}.scale')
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
                pick = _opt_int(item.get('pick'), 0, f'{ctx}.pick')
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
            h_val = math.sqrt(max(0.0, r1 * r1 - a_dist * a_dist))
            mx, my = c1.x + a_dist * ux, c1.y + a_dist * uy
            pick = _opt_int(item.get('pick'), 0, f'{ctx}.pick')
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
                scale = _opt_float(item.get('scale'), 1.0, f'{ctx}.scale')
                x = origin.x + scale * seg_len * ux
                y = origin.y + scale * seg_len * uy
        else:
            raise DiagramSpecError(f"GeometryError: unsupported point op '{op}' for {ctx}")

        if not (math.isfinite(x) and math.isfinite(y)):
            raise DiagramSpecError(f'GeometryError: non-finite coordinates computed for {ctx}')
        if abs(x) > MAX_COORD_ABS or abs(y) > MAX_COORD_ABS:
            raise DiagramSpecError(
                f'GeometryError: computed coordinates for {ctx} exceed magnitude limit ({int(MAX_COORD_ABS)})'
            )

        raw_label = item.get('label', pid)
        if raw_label is None or raw_label == '' or item.get('show_label') is False:
            label = ''
            show_label = False
        else:
            label = str(raw_label).strip()
            show_label = bool(label)
        show_dot = bool(item.get('show_dot', False))
        allow_coincident = bool(item.get('allow_coincident', False))

        pts[pid] = _ResolvedPoint(
            id=pid,
            x=float(x),
            y=float(y),
            label=label,
            show_label=show_label,
            show_dot=show_dot,
            allow_coincident=allow_coincident,
            op=op,
        )
        order.append(pid)

    return pts, order


def _validate_non_degenerate_geometry(
    pts: dict[str, _ResolvedPoint],
    order: list[str],
    spec: dict[str, Any],
    span_x: float,
    span_y: float,
    *,
    anisotropic: bool = False,
) -> None:
    """Enforce deterministic non-degeneracy invariants on distinct points and triangles."""
    sx = max(span_x, EPS)
    sy = max(span_y, EPS)
    ref_span = max(span_x, span_y, EPS)
    min_pt_dist = 1e-3 * ref_span
    for i in range(len(order)):
        pa = pts[order[i]]
        for j in range(i + 1, len(order)):
            pb = pts[order[j]]
            if pa.allow_coincident or pb.allow_coincident:
                continue
            # Exempt hidden auxiliary points (neither label nor dot visible)
            if (not pa.show_label and not pa.show_dot) or (not pb.show_label and not pb.show_dot):
                continue
            # Exempt deterministic constructions naturally coinciding (e.g. foot at right-angle vertex) without label conflict
            if (pa.op != 'coords' or pb.op != 'coords') and not (pa.show_label and pb.show_label):
                continue
            if anisotropic:
                too_close = math.hypot((pa.x - pb.x) / sx, (pa.y - pb.y) / sy) < 1e-3
            else:
                too_close = math.hypot(pa.x - pb.x, pa.y - pb.y) < min_pt_dist
            if too_close:
                raise DegenerateGeometryError(
                    f"GeometryError: degenerate coincident points '{pa.id}' and '{pb.id}' "
                    f'(distance < 1e-3 * span)'
                )

    polygons = spec.get('polygons') or []
    if isinstance(polygons, list):
        min_tri_area = 1e-4 * (ref_span ** 2)
        for idx, poly in enumerate(polygons):
            if not isinstance(poly, dict):
                continue
            poly_ids = poly.get('points')
            if isinstance(poly_ids, list) and len(poly_ids) == 3:
                p0 = _require_point(pts, poly_ids[0], f'polygon {idx}')
                p1 = _require_point(pts, poly_ids[1], f'polygon {idx}')
                p2 = _require_point(pts, poly_ids[2], f'polygon {idx}')
                area = 0.5 * abs((p1.x - p0.x) * (p2.y - p0.y) - (p2.x - p0.x) * (p1.y - p0.y))
                is_collinear = (area / (sx * sy) < 1e-4) if anisotropic else (area < min_tri_area)
                if is_collinear:
                    raise DegenerateGeometryError(
                        f"GeometryError: degenerate collinear triangle ({p0.id},{p1.id},{p2.id})"
                    )


# ── Geometry Element -> SceneGraph Primitive Compiler ────────────────────────

def _point_to_segment_dist(
    px: float, py: float, x1: float, y1: float, x2: float, y2: float
) -> tuple[float, float]:
    dx, dy = x2 - x1, y2 - y1
    len_sq = dx * dx + dy * dy
    if len_sq < 1e-12:
        return math.hypot(px - x1, py - y1), 0.0
    t_raw = ((px - x1) * dx + (py - y1) * dy) / len_sq
    t_clamped = max(0.0, min(1.0, t_raw))
    return math.hypot(px - (x1 + t_clamped * dx), py - (y1 + t_clamped * dy)), t_raw


def _resolve_arc_spec(
    arc: dict[str, Any],
    pts: dict[str, _ResolvedPoint],
    idx: int,
) -> tuple[_ResolvedPoint, float, float, float]:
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

    prefer_minor = bool(arc.get('prefer_minor', False))
    if arc.get('from_point') is not None and arc.get('to_point') is not None:
        fp = _require_point(pts, arc.get('from_point'), f'arc {idx}')
        tp = _require_point(pts, arc.get('to_point'), f'arc {idx}')
        start_deg = math.degrees(math.atan2(fp.y - center.y, fp.x - center.x))
        end_deg = math.degrees(math.atan2(tp.y - center.y, tp.x - center.x))
        if prefer_minor:
            delta = ((end_deg - start_deg + 180.0) % 360.0) - 180.0
            end_deg = start_deg + delta
        elif end_deg <= start_deg:
            end_deg += 360.0
    else:
        start_deg = _as_finite_float(arc.get('start_deg'), f'arc {idx}.start_deg')
        end_deg = _as_finite_float(arc.get('end_deg'), f'arc {idx}.end_deg')
        if prefer_minor and abs(end_deg - start_deg) > 180.0:
            delta = ((end_deg - start_deg + 180.0) % 360.0) - 180.0
            end_deg = start_deg + delta

    return center, r_math, start_deg, end_deg


def _compute_smart_label_positions(
    pts: dict[str, _ResolvedPoint],
    order: list[str],
    to_px: Any,
    incident_angles: dict[str, list[float]],
    view_w: float,
    view_h: float,
    offset_px: float = 16.0,
    obstacle_segments: list[tuple[float, float, float, float]] | None = None,
    obstacle_circles: list[tuple[float, float, float, float]] | None = None,
) -> dict[str, tuple[float, float, float]]:
    if not order:
        return {}
    px_map = {pid: to_px(pts[pid].x, pts[pid].y) for pid in order}
    cx = sum(p[0] for p in px_map.values()) / len(px_map)
    cy = sum(p[1] for p in px_map.values()) / len(px_map)
    obs_segs = obstacle_segments or []
    obs_circs = obstacle_circles or []

    def min_clearance(x: float, y: float) -> float:
        best = 1e9
        for x1, y1, x2, y2 in obs_segs:
            d, _ = _point_to_segment_dist(x, y, x1, y1, x2, y2)
            if d < best:
                best = d
        for ocx, ocy, orx, ory in obs_circs:
            if orx > 1e-3 and ory > 1e-3:
                if abs(orx - ory) < 1e-3:
                    d = abs(math.hypot(x - ocx, y - ocy) - orx)
                else:
                    d = abs(math.hypot((x - ocx) / orx, (y - ocy) / ory) - 1.0) * min(orx, ory)
                if d < best:
                    best = d
        return best

    placed: dict[str, tuple[float, float, float]] = {}
    for pid in order:
        pt = pts[pid]
        if not pt.show_label:
            continue
        sx, sy = px_map[pid]
        raw_angles = incident_angles.get(pid, [])
        norm_angles = sorted(((a + math.pi) % (2.0 * math.pi)) - math.pi for a in raw_angles)
        uniq: list[float] = []
        for a in norm_angles:
            if not uniq or abs(a - uniq[-1]) > 0.04:
                uniq.append(a)
        if len(uniq) > 1 and (uniq[0] + 2.0 * math.pi - uniq[-1]) < 0.04:
            uniq.pop()

        gap_bisectors: list[float] = []
        if len(uniq) == 0:
            dx, dy = sx - cx, sy - cy
            best_angle = math.atan2(dy, dx) if math.hypot(dx, dy) > 1.0 else -math.pi / 4.0
        elif len(uniq) == 1:
            best_angle = uniq[0] + math.pi
            gap_bisectors.append(best_angle)
        else:
            best_gap = -1.0
            best_angle = -math.pi / 2.0
            for i in range(len(uniq)):
                a0 = uniq[i]
                a1 = uniq[(i + 1) % len(uniq)]
                gap = a1 - a0 if i + 1 < len(uniq) else (a1 + 2.0 * math.pi - a0)
                bis = a0 + 0.5 * gap
                gap_bisectors.append(bis)
                if gap > best_gap:
                    best_gap = gap
                    best_angle = bis

        lx = max(14.0, min(view_w - 14.0, sx + offset_px * math.cos(best_angle)))
        ly = max(14.0, min(view_h - 14.0, sy + offset_px * math.sin(best_angle)))

        if (obs_segs or obs_circs) and min_clearance(lx, ly) < 10.0:
            cand_angles = [best_angle, *gap_bisectors, *(k * (2.0 * math.pi / 16.0) - math.pi for k in range(16))]
            best_score = min_clearance(lx, ly)
            best_pos = (lx, ly, best_angle)
            for rad in (offset_px, offset_px + 4.0):
                for ang in cand_angles:
                    tx = max(14.0, min(view_w - 14.0, sx + rad * math.cos(ang)))
                    ty = max(14.0, min(view_h - 14.0, sy + rad * math.sin(ang)))
                    clr = min_clearance(tx, ty)
                    for ox, oy, _ in placed.values():
                        ld = math.hypot(tx - ox, ty - oy)
                        if ld < 15.0:
                            clr = min(clr, ld * 0.6)
                    if clr > best_score + 0.15:
                        best_score = clr
                        best_pos = (tx, ty, ang)
                if best_score >= 10.5:
                    break
            lx, ly, best_angle = best_pos

        placed[pid] = (lx, ly, best_angle)

    pids = list(placed.keys())
    for i in range(len(pids)):
        for j in range(i + 1, len(pids)):
            p1, p2 = pids[i], pids[j]
            x1, y1, a1 = placed[p1]
            x2, y2, a2 = placed[p2]
            dist = math.hypot(x2 - x1, y2 - y1)
            if dist < 15.0:
                nx, ny = (math.cos(a2), math.sin(a2)) if dist < 1e-3 else ((x2 - x1) / dist, (y2 - y1) / dist)
                push = 0.5 * (16.0 - dist)
                x1 = max(14.0, min(view_w - 14.0, x1 - nx * push))
                y1 = max(14.0, min(view_h - 14.0, y1 - ny * push))
                x2 = max(14.0, min(view_w - 14.0, x2 + nx * push))
                y2 = max(14.0, min(view_h - 14.0, y2 + ny * push))
                placed[p1] = (x1, y1, a1)
                placed[p2] = (x2, y2, a2)

    return placed


def _compile_geometry_primitives(
    spec: dict[str, Any],
    pts: dict[str, _ResolvedPoint],
    order: list[str],
    to_px: Any,
    scale_x: float,
    view_w: float,
    view_h: float,
    *,
    scale_y: float | None = None,
    clip_rect: ClipRect | None = None,
    extra_segments: list[tuple[float, float, float, float]] | None = None,
    axis_lines: tuple[float | None, float | None] = (None, None),
) -> tuple[list[ScenePrimitive], list[NamedCoord]]:
    """Compile geometry spec elements into canonical SceneGraph primitives."""
    sy_eff = scale_x if scale_y is None else scale_y
    anisotropic = abs(scale_x - sy_eff) > 1e-3
    eff_clip = clip_rect if clip_rect is not None else ClipRect(0.0, 0.0, view_w, view_h)

    prims: list[ScenePrimitive] = []
    px_cache = {pid: to_px(pts[pid].x, pts[pid].y) for pid in order}

    def _in_viewport(x: float, y: float, margin: float = 48.0) -> bool:
        return (
            eff_clip.xmin - margin <= x <= eff_clip.xmax + margin
            and eff_clip.ymin - margin <= y <= eff_clip.ymax + margin
        )

    named_coords = [
        NamedCoord(id=pid, x=px_cache[pid][0], y=px_cache[pid][1])
        for pid in order
        if (clip_rect is None or _in_viewport(px_cache[pid][0], px_cache[pid][1], margin=48.0))
    ]

    incident_angles: dict[str, list[float]] = {pid: [] for pid in order}
    obstacle_segments: list[tuple[float, float, float, float]] = list(extra_segments or [])
    obstacle_circles: list[tuple[float, float, float, float]] = []

    x_axis_py, y_axis_px = axis_lines
    for pid in order:
        sx, sy = px_cache[pid]
        if x_axis_py is not None and abs(sy - x_axis_py) < 4.0:
            incident_angles[pid].extend([0.0, math.pi])
        if y_axis_px is not None and abs(sx - y_axis_px) < 4.0:
            incident_angles[pid].extend([-math.pi / 2.0, math.pi / 2.0])

    def add_incident(pid_a: str, pid_b: str) -> None:
        if pid_a not in pts or pid_b not in pts or pid_a == pid_b:
            return
        ax, ay = px_cache[pid_a]
        bx, by = px_cache[pid_b]
        if math.hypot(bx - ax, by - ay) < 1e-3:
            return
        incident_angles[pid_a].append(math.atan2(by - ay, bx - ax))
        incident_angles[pid_b].append(math.atan2(ay - by, ax - bx))
        obstacle_segments.append((ax, ay, bx, by))
        for pid_p in order:
            if pid_p == pid_a or pid_p == pid_b:
                continue
            px, py = px_cache[pid_p]
            d, t_raw = _point_to_segment_dist(px, py, ax, ay, bx, by)
            if d < 3.5 and 0.0 < t_raw < 1.0:
                if math.hypot(px - ax, py - ay) >= 1.5 and math.hypot(px - bx, py - by) >= 1.5:
                    incident_angles[pid_p].append(math.atan2(ay - py, ax - px))
                    incident_angles[pid_p].append(math.atan2(by - py, bx - px))

    # 1. Polygons
    polygons = spec.get('polygons') or []
    if not isinstance(polygons, list):
        raise DiagramSpecError('GeometryError: polygons must be a list')
    if len(polygons) > MAX_POLYGONS:
        raise DiagramSpecError(f'GeometryError: exceeds max {MAX_POLYGONS} polygons')
    for idx, poly in enumerate(polygons):
        if not isinstance(poly, dict):
            raise DiagramSpecError(f'GeometryError: polygon {idx} must be an object')
        poly_ids = poly.get('points')
        if not isinstance(poly_ids, list) or len(poly_ids) < 3:
            raise DiagramSpecError(f'GeometryError: polygon {idx} needs at least 3 points')
        if len(poly_ids) > MAX_POLYGON_VERTICES:
            raise DiagramSpecError(f'GeometryError: polygon {idx} exceeds max {MAX_POLYGON_VERTICES} vertices')
        resolved = [_require_point(pts, pid, f'polygon {idx}') for pid in poly_ids]
        pts_px = tuple(px_cache[p.id] for p in resolved)
        fill_mode_raw = str(poly.get('fill') or 'none').strip()
        fill_mode = fill_mode_raw if fill_mode_raw in ('none', 'shaded', 'light', 'solid') else 'none'
        raw_stroke = poly.get('stroke')
        stroke_raw = str(raw_stroke if raw_stroke is not None else ('solid' if fill_mode == 'none' else 'none')).strip()
        stroke_style = stroke_raw if stroke_raw in ('solid', 'dashed', 'dotted', 'none') else 'solid'
        color = safe_color(poly.get('color'), STROKE_MAIN if stroke_style == 'solid' else STROKE_AUX)

        for i in range(len(resolved)):
            add_incident(resolved[i].id, resolved[(i + 1) % len(resolved)].id)

        fill_col = FILL_SHADE if fill_mode in ('shaded', 'light') else (color if fill_mode == 'solid' else None)
        fill_op = 0.34 if fill_mode == 'shaded' else (0.22 if fill_mode == 'light' else 1.0)
        sw = 1.6 if stroke_style == 'solid' else 1.25
        prims.append(
            PolygonPrim(
                points=pts_px,
                fill=fill_col,
                fill_opacity=fill_op,
                fill_mode=fill_mode,  # type: ignore[arg-type]
                stroke=color if stroke_style != 'none' else None,
                stroke_width=sw,
                stroke_style=stroke_style,  # type: ignore[arg-type]
                clip_rect=eff_clip,
            )
        )

    # 2. Circles
    circles = spec.get('circles') or []
    if not isinstance(circles, list):
        raise DiagramSpecError('GeometryError: circles must be a list')
    if len(circles) > MAX_CIRCLES:
        raise DiagramSpecError(f'GeometryError: exceeds max {MAX_CIRCLES} circles')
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
        cx_px, cy_px = px_cache[center.id]
        rx_px, ry_px = r_math * scale_x, r_math * sy_eff
        if clip_rect is not None:
            max_dim = max(view_w, view_h)
            if (
                max(rx_px, ry_px) > max_dim * 4.0
                or not _in_viewport(cx_px, cy_px, margin=max(rx_px, ry_px) + 48.0)
                or abs(cx_px - 0.5 * view_w) > max_dim * 4.0
                or abs(cy_px - 0.5 * view_h) > max_dim * 4.0
            ):
                continue
        obstacle_circles.append((cx_px, cy_px, rx_px, ry_px))
        style_raw = str(circ.get('style') or 'solid').strip()
        style = style_raw if style_raw in ('solid', 'dashed', 'dotted') else 'solid'
        fill_mode_raw = str(circ.get('fill') or 'none').strip()
        fill_mode = 'shaded' if fill_mode_raw == 'shaded' else ('solid' if fill_mode_raw == 'solid' else 'none')
        color = safe_color(circ.get('color'), STROKE_MAIN)
        sw = 1.25 if style != 'solid' else 1.6
        fill_col = FILL_SHADE if fill_mode == 'shaded' else (color if fill_mode == 'solid' else None)
        fill_op = 0.28 if fill_mode == 'shaded' else 1.0
        if anisotropic:
            prims.append(
                EllipsePrim(
                    cx=cx_px,
                    cy=cy_px,
                    rx=rx_px,
                    ry=ry_px,
                    fill=fill_col,
                    fill_opacity=fill_op,
                    fill_mode=fill_mode,  # type: ignore[arg-type]
                    stroke=color,
                    stroke_width=sw,
                    stroke_style=style,  # type: ignore[arg-type]
                )
            )
        else:
            prims.append(
                CirclePrim(
                    cx=cx_px,
                    cy=cy_px,
                    r=rx_px,
                    fill=fill_col,
                    fill_opacity=fill_op,
                    fill_mode=fill_mode,  # type: ignore[arg-type]
                    stroke=color,
                    stroke_width=sw,
                    stroke_style=style,  # type: ignore[arg-type]
                )
            )

    # 3. Arcs
    arcs = spec.get('arcs') or []
    if not isinstance(arcs, list):
        raise DiagramSpecError('GeometryError: arcs must be a list')
    if len(arcs) > MAX_ARCS:
        raise DiagramSpecError(f'GeometryError: exceeds max {MAX_ARCS} arcs')
    for idx, arc in enumerate(arcs):
        if not isinstance(arc, dict):
            raise DiagramSpecError(f'GeometryError: arc {idx} must be an object')
        center, r_math, start_deg, end_deg = _resolve_arc_spec(arc, pts, idx)
        delta_deg = end_deg - start_deg
        cx_px, cy_px = px_cache[center.id]
        rx_px, ry_px = r_math * scale_x, r_math * sy_eff
        if clip_rect is not None:
            max_dim = max(view_w, view_h)
            if (
                max(rx_px, ry_px) > max_dim * 4.0
                or not _in_viewport(cx_px, cy_px, margin=max(rx_px, ry_px) + 48.0)
                or abs(cx_px - 0.5 * view_w) > max_dim * 4.0
                or abs(cy_px - 0.5 * view_h) > max_dim * 4.0
            ):
                continue
        style_raw = str(arc.get('style') or 'solid').strip()
        style = style_raw if style_raw in ('solid', 'dashed', 'dotted') else 'solid'
        color = safe_color(arc.get('color'), STROKE_MAIN)
        sw = 1.25 if style != 'solid' else 1.6

        if abs(delta_deg) >= 359.9:
            obstacle_circles.append((cx_px, cy_px, rx_px, ry_px))
        else:
            a0, a1 = math.radians(start_deg), math.radians(end_deg)
            prev_pt = to_px(center.x + r_math * math.cos(a0), center.y + r_math * math.sin(a0))
            for k in range(1, 13):
                ak = a0 + (a1 - a0) * (k / 12.0)
                cur_pt = to_px(center.x + r_math * math.cos(ak), center.y + r_math * math.sin(ak))
                obstacle_segments.append((prev_pt[0], prev_pt[1], cur_pt[0], cur_pt[1]))
                prev_pt = cur_pt

        prims.append(
            ArcPrim(
                cx=cx_px,
                cy=cy_px,
                rx=rx_px,
                ry=ry_px,
                start_deg=start_deg,
                end_deg=end_deg,
                stroke=color,
                stroke_width=sw,
                stroke_style=style,  # type: ignore[arg-type]
            )
        )

    # 4. Segments (+ equal-length tick marks & midpoint labels emitted into SceneGraph!)
    segments = spec.get('segments') or []
    if not isinstance(segments, list):
        raise DiagramSpecError('GeometryError: segments must be a list')
    if len(segments) > MAX_SEGMENTS:
        raise DiagramSpecError(f'GeometryError: exceeds max {MAX_SEGMENTS} segments')
    for idx, seg in enumerate(segments):
        if not isinstance(seg, dict):
            raise DiagramSpecError(f'GeometryError: segment {idx} must be an object')
        pa = _require_point(pts, seg.get('a') or seg.get('from'), f'segment {idx}')
        pb = _require_point(pts, seg.get('b') or seg.get('to'), f'segment {idx}')
        if math.hypot(pb.x - pa.x, pb.y - pa.y) < EPS:
            raise DegenerateGeometryError(f"GeometryError: degenerate zero-length segment '{pa.id}{pb.id}'")
        ax, ay = px_cache[pa.id]
        bx, by = px_cache[pb.id]
        add_incident(pa.id, pb.id)

        clipped_seg = clip_segment_rect(ax, ay, bx, by, *eff_clip.as_tuple()) if clip_rect is not None else (ax, ay, bx, by)
        if clipped_seg is None:
            continue
        cax, cay, cbx, cby = clipped_seg
        style_raw = str(seg.get('style') or 'solid').strip()
        style = style_raw if style_raw in ('solid', 'dashed', 'dotted') else 'solid'
        default_col = STROKE_MAIN if style == 'solid' else STROKE_AUX
        color = safe_color(seg.get('color'), default_col)
        sw = 1.6 if style == 'solid' else 1.25

        prims.append(
            SegmentPrim(
                x1=cax,
                y1=cay,
                x2=cbx,
                y2=cby,
                stroke=color,
                stroke_width=sw,
                stroke_style=style,  # type: ignore[arg-type]
                role='geometry',
            )
        )

        tick = seg.get('tick')
        if isinstance(tick, int) and not isinstance(tick, bool) and 1 <= tick <= 3:
            mx, my = 0.5 * (cax + cbx), 0.5 * (cay + cby)
            s_len = math.hypot(cbx - cax, cby - cay)
            if s_len > 1e-3:
                tx_u, ty_u = (cbx - cax) / s_len, (cby - cay) / s_len
                nx, ny = -ty_u, tx_u
                for t_i in range(tick):
                    off = (t_i - 0.5 * (tick - 1)) * 4.5
                    cx_t, cy_t = mx + off * tx_u, my + off * ty_u
                    prims.append(
                        TickMarkPrim(
                            x1=cx_t - 4.0 * nx,
                            y1=cy_t - 4.0 * ny,
                            x2=cx_t + 4.0 * nx,
                            y2=cy_t + 4.0 * ny,
                            stroke=color,
                            stroke_width=1.2,
                        )
                    )

        seg_label = seg.get('label')
        if isinstance(seg_label, str) and seg_label.strip():
            mx, my = 0.5 * (cax + cbx), 0.5 * (cay + cby)
            s_len = math.hypot(cbx - cax, cby - cay)
            if s_len > 1e-3:
                nx, ny = -(cby - cay) / s_len, (cbx - cax) / s_len
                prims.append(
                    TextPrim(
                        x=mx + 12.0 * nx,
                        y=my + 12.0 * ny,
                        content=parse_rich_text(seg_label.strip(), prefer_math=True),
                        font_size=12.5,
                        fill=TEXT_COLOR,
                        font_family=FONT_MATH,
                        role='segment',
                    )
                )

    # 5. Right-angle square marks
    right_angles = spec.get('right_angles') or []
    if not isinstance(right_angles, list):
        raise DiagramSpecError('GeometryError: right_angles must be a list')
    if len(right_angles) > MAX_RIGHT_ANGLES:
        raise DiagramSpecError(f'GeometryError: exceeds max {MAX_RIGHT_ANGLES} right_angles')
    for idx, ra in enumerate(right_angles):
        if not isinstance(ra, dict):
            raise DiagramSpecError(f'GeometryError: right_angle {idx} must be an object')
        at = _require_point(pts, ra.get('at'), f'right_angle {idx}')
        p1 = _require_point(pts, ra.get('p1'), f'right_angle {idx}')
        p2 = _require_point(pts, ra.get('p2'), f'right_angle {idx}')
        ax, ay = px_cache[at.id]
        if clip_rect is not None and not _in_viewport(ax, ay, margin=12.0):
            continue
        x1, y1 = px_cache[p1.id]
        x2, y2 = px_cache[p2.id]
        u1x, u1y, l1 = _unit_vec(x1 - ax, y1 - ay, f'right_angle {idx}')
        u2x, u2y, l2 = _unit_vec(x2 - ax, y2 - ay, f'right_angle {idx}')
        sz = _opt_float(ra.get('size'), 10.0, f'right_angle {idx}.size', max_abs=200.0)
        sz = max(6.0, min(16.0, sz, 0.35 * min(l1, l2)))
        q1 = (ax + sz * u1x, ay + sz * u1y)
        q2 = (ax + sz * u2x, ay + sz * u2y)
        q3 = (q1[0] + sz * u2x, q1[1] + sz * u2y)
        prims.append(
            PolylinePrim(
                points=(q1, q3, q2),
                stroke=STROKE_MAIN,
                stroke_width=1.2,
                line_join='miter',
                line_cap='butt',
            )
        )

    # 6. Angle marks (1..3 circular arcs + optional label)
    angle_marks = spec.get('angle_marks') or []
    if not isinstance(angle_marks, list):
        raise DiagramSpecError('GeometryError: angle_marks must be a list')
    if len(angle_marks) > MAX_ANGLE_MARKS:
        raise DiagramSpecError(f'GeometryError: exceeds max {MAX_ANGLE_MARKS} angle_marks')
    for idx, am in enumerate(angle_marks):
        if not isinstance(am, dict):
            raise DiagramSpecError(f'GeometryError: angle_mark {idx} must be an object')
        at = _require_point(pts, am.get('at'), f'angle_mark {idx}')
        p1 = _require_point(pts, am.get('p1'), f'angle_mark {idx}')
        p2 = _require_point(pts, am.get('p2'), f'angle_mark {idx}')
        ax, ay = px_cache[at.id]
        if clip_rect is not None and not _in_viewport(ax, ay, margin=12.0):
            continue
        x1, y1 = px_cache[p1.id]
        x2, y2 = px_cache[p2.id]
        u1x, u1y, l1 = _unit_vec(x1 - ax, y1 - ay, f'angle_mark {idx}')
        u2x, u2y, l2 = _unit_vec(x2 - ax, y2 - ay, f'angle_mark {idx}')
        # Math-oriented (y-up) ray angles on canvas
        ma1 = math.atan2(-u1y, u1x)
        ma2 = math.atan2(-u2y, u2x)
        mdiff = _angle_diff_ccw(ma1, ma2)
        if mdiff <= math.pi:
            mstart, msweep = ma1, mdiff
        else:
            mstart, msweep = ma2, 2.0 * math.pi - mdiff
        mend = mstart + msweep
        arc_count = max(1, min(3, _opt_int(am.get('arcs'), 1, f'angle_mark {idx}.arcs')))
        base_r = max(9.0, min(18.0, 0.35 * min(l1, l2)))
        for k in range(arc_count):
            rk = base_r + k * 3.8
            prims.append(
                ArcPrim(
                    cx=ax,
                    cy=ay,
                    rx=rk,
                    ry=rk,
                    start_deg=math.degrees(mstart),
                    end_deg=math.degrees(mend),
                    stroke=STROKE_AUX,
                    stroke_width=1.15,
                )
            )

        label = am.get('label')
        if isinstance(label, str) and label.strip():
            mmid = mstart + 0.5 * msweep
            label_r = base_r + (arc_count - 1) * 3.8 + 13.0
            prims.append(
                TextPrim(
                    x=ax + label_r * math.cos(mmid),
                    y=ay - label_r * math.sin(mmid),
                    content=parse_rich_text(label.strip(), prefer_math=True),
                    font_size=12.0,
                    fill=STROKE_AUX,
                    font_family=FONT_MATH,
                    role='angle',
                )
            )

    # 7. Point dots & collision-free vertex labels
    for pid in order:
        pt = pts[pid]
        if pt.show_dot:
            sx, sy = px_cache[pid]
            if clip_rect is not None and not _in_viewport(sx, sy, margin=6.0):
                continue
            prims.append(PointDotPrim(cx=sx, cy=sy, r=2.6, fill=STROKE_MAIN, coord_id=pid))

    label_order = (
        [pid for pid in order if _in_viewport(px_cache[pid][0], px_cache[pid][1], margin=12.0)]
        if clip_rect is not None
        else order
    )
    label_positions = _compute_smart_label_positions(
        pts,
        label_order,
        to_px,
        incident_angles,
        view_w,
        view_h,
        obstacle_segments=obstacle_segments,
        obstacle_circles=obstacle_circles,
    )
    for pid in label_order:
        if pid not in label_positions:
            continue
        lx, ly, _ = label_positions[pid]
        pt = pts[pid]
        prims.append(
            TextPrim(
                x=lx,
                y=ly,
                content=parse_rich_text(pt.label, prefer_math=True),
                font_size=14.5,
                fill=TEXT_COLOR,
                font_family=FONT_MATH,
                role='vertex',
            )
        )

    # 8. Free annotations
    annotations = spec.get('annotations') or []
    if not isinstance(annotations, list):
        raise DiagramSpecError('GeometryError: annotations must be a list')
    if len(annotations) > MAX_ANNOTATIONS:
        raise DiagramSpecError(f'GeometryError: exceeds max {MAX_ANNOTATIONS} annotations')
    for idx, ann in enumerate(annotations):
        if not isinstance(ann, dict):
            continue
        raw_text = ann.get('text')
        text = str(raw_text).strip() if raw_text is not None else ''
        if not text:
            continue
        if ann.get('at') is not None:
            ref = _require_point(pts, ann.get('at'), f'annotation {idx}')
            dx_px = _opt_float(ann.get('dx'), 0.0, f'annotation {idx}.dx', max_abs=2000.0)
            dy_px = _opt_float(ann.get('dy'), 0.0, f'annotation {idx}.dy', max_abs=2000.0)
            ax, ay = px_cache[ref.id]
            ax += dx_px
            ay += dy_px
        else:
            mx = _as_finite_float(ann.get('x'), f'annotation {idx}.x')
            my = _as_finite_float(ann.get('y'), f'annotation {idx}.y')
            ax, ay = to_px(mx, my)
        if clip_rect is not None and not _in_viewport(ax, ay, margin=48.0):
            continue
        fsize = max(10.0, min(20.0, _opt_float(ann.get('font_size'), 13.0, f'annotation {idx}.font_size', max_abs=100.0)))
        prims.append(
            TextPrim(
                x=ax,
                y=ay,
                content=parse_rich_text(text, prefer_math=False),
                font_size=fsize,
                fill=TEXT_COLOR,
                font_family=FONT_MATH,
                role='annotation',
            )
        )

    return prims, named_coords


def _arc_sweeps_cardinal(start_deg: float, end_deg: float, cardinal_deg: float) -> bool:
    delta = end_deg - start_deg
    if abs(delta) >= 360.0:
        return True
    if delta >= 0.0:
        return ((cardinal_deg - start_deg) % 360.0) <= delta + 1e-6
    return ((start_deg - cardinal_deg) % 360.0) <= (-delta) + 1e-6


def _build_geometry_scene(spec: dict[str, Any], width: int, height: int) -> SceneGraph:
    raw_points = spec.get('points')
    if not isinstance(raw_points, list) or len(raw_points) == 0:
        raise DiagramSpecError('GeometryError: geometry spec requires non-empty points list')

    pts, order = _solve_points(raw_points)
    xs = [pts[pid].x for pid in order]
    ys = [pts[pid].y for pid in order]

    raw_circles = spec.get('circles') or []
    if not isinstance(raw_circles, list):
        raise DiagramSpecError('GeometryError: circles must be a list')
    if len(raw_circles) > MAX_CIRCLES:
        raise DiagramSpecError(f'GeometryError: exceeds max {MAX_CIRCLES} circles')
    for idx, circ in enumerate(raw_circles):
        if isinstance(circ, dict) and isinstance(circ.get('center'), str) and circ['center'].strip() in pts:
            c = pts[circ['center'].strip()]
            if circ.get('through') is not None and isinstance(circ.get('through'), str) and circ['through'].strip() in pts:
                tp = pts[circ['through'].strip()]
                r = math.hypot(tp.x - c.x, tp.y - c.y)
            else:
                r = _opt_float(circ.get('radius'), 0.0, f'circle {idx}.radius')
            if r > EPS:
                xs.extend([c.x - r, c.x + r])
                ys.extend([c.y - r, c.y + r])

    raw_arcs = spec.get('arcs') or []
    if not isinstance(raw_arcs, list):
        raise DiagramSpecError('GeometryError: arcs must be a list')
    if len(raw_arcs) > MAX_ARCS:
        raise DiagramSpecError(f'GeometryError: exceeds max {MAX_ARCS} arcs')
    for idx, arc in enumerate(raw_arcs):
        if not isinstance(arc, dict):
            continue
        center, r, start_deg, end_deg = _resolve_arc_spec(arc, pts, idx)
        for deg_pt in (start_deg, end_deg):
            rad_pt = math.radians(deg_pt)
            xs.append(center.x + r * math.cos(rad_pt))
            ys.append(center.y + r * math.sin(rad_pt))
        for card_deg in (0.0, 90.0, 180.0, 270.0):
            if _arc_sweeps_cardinal(start_deg, end_deg, card_deg):
                rad_c = math.radians(card_deg)
                xs.append(center.x + r * math.cos(rad_c))
                ys.append(center.y + r * math.sin(rad_c))

    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    span_x, span_y = max_x - min_x, max_y - min_y

    if span_x < EPS and span_y < EPS:
        raise DegenerateGeometryError('GeometryError: degenerate diagram bounding box (all points coincide)')

    _validate_non_degenerate_geometry(pts, order, spec, span_x, span_y, anisotropic=False)

    # Validate free coordinate annotations against geometry bounds and expand bbox for reasonable ones
    raw_annotations = spec.get('annotations') or []
    if isinstance(raw_annotations, list):
        ref_geo_span = max(span_x, span_y, EPS)
        for idx, ann in enumerate(raw_annotations):
            if not isinstance(ann, dict) or ann.get('at') is not None:
                continue
            raw_text = ann.get('text')
            if raw_text is None or not str(raw_text).strip():
                continue
            mx = _as_finite_float(ann.get('x'), f'annotation {idx}.x')
            my = _as_finite_float(ann.get('y'), f'annotation {idx}.y')
            if (
                mx < min_x - 3.0 * ref_geo_span
                or mx > max_x + 3.0 * ref_geo_span
                or my < min_y - 3.0 * ref_geo_span
                or my > max_y + 3.0 * ref_geo_span
            ):
                raise DiagramSpecError(
                    f'GeometryError: annotation {idx} coordinate ({mx}, {my}) is out of diagram bounds'
                )
            xs.append(mx)
            ys.append(my)
        min_x, max_x = min(xs), max(xs)
        min_y, max_y = min(ys), max(ys)
        span_x, span_y = max_x - min_x, max_y - min_y

    pad = 42.0
    eff_span_x = max(span_x, span_y * 0.25, EPS)
    eff_span_y = max(span_y, span_x * 0.25, EPS)
    inner_w = max(80.0, width - 2.0 * pad)
    inner_h = max(80.0, height - 2.0 * pad)
    scale = min(inner_w / eff_span_x, inner_h / eff_span_y)

    mid_x, mid_y = 0.5 * (min_x + max_x), 0.5 * (min_y + max_y)
    center_px_x, center_px_y = 0.5 * width, 0.5 * height

    def to_px(mx: float, my: float) -> tuple[float, float]:
        return (center_px_x + (mx - mid_x) * scale, center_px_y - (my - mid_y) * scale)

    prims, named_coords = _compile_geometry_primitives(
        spec, pts, order, to_px, scale, float(width), float(height)
    )

    max_abs_coord = max(abs(min_x), abs(max_x), abs(min_y), abs(max_y))
    if max(span_x, span_y) >= 1.0 and max_abs_coord <= 10.0 and span_x <= 10.0 and span_y <= 10.0:
        tikz_origin = to_px(0.0, 0.0)
        tikz_px_per_cm = scale
        tikz_scale = max(0.35, min(1.5, 6.5 / max(span_x, span_y, 1.0)))
    else:
        tikz_origin = (0.0, float(height))
        tikz_px_per_cm = max(width / 7.5, height / 6.0)
        tikz_scale = 1.0

    return SceneGraph(
        kind='geometry',
        width=width,
        height=height,
        primitives=tuple(prims),
        named_coords=tuple(named_coords),
        tikz_origin_px=tikz_origin,
        tikz_px_per_cm=tikz_px_per_cm,
        tikz_scale=tikz_scale,
    )


# ── Function Plot -> SceneGraph Compiler ─────────────────────────────────────

def _nice_ticks(lo: float, hi: float, target: int = 7) -> list[float]:
    span = hi - lo
    if span <= 0:
        return []
    raw_step = span / max(2, target)
    mag = 10.0 ** math.floor(math.log10(raw_step))
    norm = raw_step / mag
    step = (1.0 if norm <= 1.2 else 2.0 if norm <= 2.5 else 5.0 if norm <= 5.5 else 10.0) * mag

    start = math.ceil(lo / step - 1e-9) * step
    ticks: list[float] = []
    cur = start
    while cur <= hi + 1e-9 and len(ticks) < MAX_TICKS:
        if abs(cur) < step * 1e-6:
            cur = 0.0
        ticks.append(round(cur, 8))
        cur += step
    return ticks


def _sample_curve_segments(
    expr: str, dmin: float, dmax: float, ymin: float, ymax: float, n_samples: int = 320
) -> list[list[tuple[float, float]]]:
    xs = np.linspace(dmin, dmax, n_samples, dtype=np.float64)
    ys = safe_eval_expr(expr, xs, allow_x=True)

    y_span = ymax - ymin
    y_margin = y_span * 1.5
    lo_bound, hi_bound = ymin - y_margin, ymax + y_margin

    segments: list[list[tuple[float, float]]] = []
    current: list[tuple[float, float]] = []

    for i in range(len(xs)):
        x_val, y_val = float(xs[i]), float(ys[i])
        if not (math.isfinite(y_val) and lo_bound <= y_val <= hi_bound):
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
                mid_x = np.array([0.5 * (prev_x + x_val)], dtype=np.float64)
                mid_y = float(safe_eval_expr(expr, mid_x, allow_x=True)[0])
                if not math.isfinite(mid_y) or not (min(prev_y, y_val) - 0.15 * dy <= mid_y <= max(prev_y, y_val) + 0.15 * dy):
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


def _build_function_plot_scene(spec: dict[str, Any], width: int, height: int) -> SceneGraph:
    x_range, y_range = spec.get('x_range'), spec.get('y_range')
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
    plot_clip = ClipRect(pad_l, pad_t, pad_l + plot_w, pad_t + plot_h)

    sx = plot_w / (xmax - xmin)
    sy = plot_h / (ymax - ymin)

    def to_px(mx: float, my: float) -> tuple[float, float]:
        return (pad_l + (mx - xmin) * sx, pad_t + (ymax - my) * sy)

    prims: list[ScenePrimitive] = []
    named_coords: list[NamedCoord] = []

    raw_xticks = spec.get('x_ticks')
    if isinstance(raw_xticks, list) and len(raw_xticks) > MAX_TICKS:
        raise DiagramSpecError(f'PlotError: x_ticks exceeds max {MAX_TICKS}')
    x_ticks = (
        [_as_finite_float(t, 'x_ticks') for t in raw_xticks]
        if isinstance(raw_xticks, list) and raw_xticks
        else _nice_ticks(xmin, xmax)
    )
    raw_yticks = spec.get('y_ticks')
    if isinstance(raw_yticks, list) and len(raw_yticks) > MAX_TICKS:
        raise DiagramSpecError(f'PlotError: y_ticks exceeds max {MAX_TICKS}')
    y_ticks = (
        [_as_finite_float(t, 'y_ticks') for t in raw_yticks]
        if isinstance(raw_yticks, list) and raw_yticks
        else _nice_ticks(ymin, ymax)
    )

    if bool(spec.get('show_grid', True)):
        for tx in x_ticks:
            if xmin <= tx <= xmax:
                px, _ = to_px(tx, ymin)
                prims.append(SegmentPrim(px, pad_t, px, pad_t + plot_h, stroke=STROKE_GRID, stroke_width=0.9, role='grid'))
        for ty in y_ticks:
            if ymin <= ty <= ymax:
                _, py = to_px(xmin, ty)
                prims.append(SegmentPrim(pad_l, py, pad_l + plot_w, py, stroke=STROKE_GRID, stroke_width=0.9, role='grid'))

    axis_y_val = 0.0 if ymin <= 0.0 <= ymax else ymin
    axis_x_val = 0.0 if xmin <= 0.0 <= xmax else xmin
    _, x_axis_py = to_px(xmin, axis_y_val)
    y_axis_px, _ = to_px(axis_x_val, ymin)

    x_end_px = pad_l + plot_w + 10.0
    y_top_px = pad_t - 10.0
    prims.append(SegmentPrim(pad_l - 4.0, x_axis_py, x_end_px, x_axis_py, stroke=STROKE_AXIS, stroke_width=1.35, arrow_end=True, role='axis'))
    prims.append(SegmentPrim(y_axis_px, pad_t + plot_h + 4.0, y_axis_px, y_top_px, stroke=STROKE_AXIS, stroke_width=1.35, arrow_end=True, role='axis'))

    x_label = str(spec.get('x_label') or 'x').strip() or 'x'
    y_label = str(spec.get('y_label') or 'y').strip() or 'y'
    prims.append(TextPrim(x_end_px + 12.0, x_axis_py + 1.0, parse_rich_text(x_label, prefer_math=True), font_size=14.0, role='axis'))
    prims.append(TextPrim(y_axis_px + 12.0, y_top_px - 1.0, parse_rich_text(y_label, prefer_math=True), font_size=14.0, role='axis'))

    origin_in_view = (xmin <= 0.0 <= xmax) and (ymin <= 0.0 <= ymax)
    for tx in x_ticks:
        if not (xmin <= tx <= xmax) or (origin_in_view and abs(tx) < 1e-7):
            continue
        px, _ = to_px(tx, axis_y_val)
        prims.append(TickMarkPrim(px, x_axis_py - 3.0, px, x_axis_py + 3.0, stroke=STROKE_AXIS, stroke_width=1.1))
        prims.append(
            TextPrim(
                px, x_axis_py + 13.0, parse_rich_text(fmt_num_label(tx), prefer_math=False),
                font_size=11.0, fill=TEXT_MUTED, font_family=FONT_UI, role='tick',
            )
        )
    for ty in y_ticks:
        if not (ymin <= ty <= ymax) or (origin_in_view and abs(ty) < 1e-7):
            continue
        _, py = to_px(axis_x_val, ty)
        prims.append(TickMarkPrim(y_axis_px - 3.0, py, y_axis_px + 3.0, py, stroke=STROKE_AXIS, stroke_width=1.1))
        prims.append(
            TextPrim(
                y_axis_px - 9.0, py, parse_rich_text(fmt_num_label(ty), prefer_math=False),
                font_size=11.0, anchor='end', fill=TEXT_MUTED, font_family=FONT_UI, role='tick',
            )
        )

    if origin_in_view and bool(spec.get('show_origin', True)):
        ox, oy = to_px(0.0, 0.0)
        prims.append(TextPrim(ox - 10.0, oy + 12.0, parse_rich_text('O', prefer_math=True), font_size=13.0, role='origin'))

    # Curves (Liang-Barsky clipped into SceneGraph for BOTH SVG & TikZ)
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
        clipped_px_segs: list[list[tuple[float, float]]] = []
        for seg in segs:
            px_seg = [to_px(x, y) for x, y in seg]
            clipped_px_segs.extend(clip_polyline_rect(px_seg, *plot_clip.as_tuple()))

        if not clipped_px_segs:
            raise DiagramSpecError(
                f"PlotError: curve {idx} ('{expr.strip()[:40]}') produced no visible curve within x_range/y_range"
            )

        style_raw = str(curve.get('style') or 'solid').strip()
        style = style_raw if style_raw in ('solid', 'dashed', 'dotted') else 'solid'
        color = safe_color(curve.get('color'), STROKE_CURVE)
        sw = 1.4 if style != 'solid' else 1.85

        for cseg in clipped_px_segs:
            prims.append(
                PolylinePrim(
                    points=tuple(cseg),
                    stroke=color,
                    stroke_width=sw,
                    stroke_style=style,  # type: ignore[arg-type]
                )
            )

        label = curve.get('label')
        if isinstance(label, str) and label.strip() and clipped_px_segs:
            last_seg = clipped_px_segs[-1]
            chosen_px: tuple[float, float] | None = None
            margin_x, margin_y = 0.05 * plot_w, 0.08 * plot_h
            for px_v, py_v in reversed(last_seg):
                if pad_l + margin_x <= px_v <= pad_l + plot_w - margin_x and pad_t + margin_y <= py_v <= pad_t + plot_h - margin_y:
                    chosen_px = (px_v, py_v)
                    break
            lx, ly = chosen_px if chosen_px is not None else last_seg[-1]
            prims.append(
                TextPrim(
                    x=min(width - 24.0, lx + 8.0),
                    y=max(18.0, ly - 10.0),
                    content=parse_rich_text(label.strip(), prefer_math=True),
                    font_size=12.5,
                    anchor='start',
                    fill=color,
                    role='curve',
                )
            )

    axis_obstacle_segs = [
        (pad_l - 4.0, x_axis_py, x_end_px, x_axis_py),
        (y_axis_px, pad_t + plot_h + 4.0, y_axis_px, y_top_px),
    ]
    raw_points = spec.get('points') or []
    if raw_points:
        pts, order = _solve_points(raw_points)
        _validate_non_degenerate_geometry(pts, order, spec, xmax - xmin, ymax - ymin, anisotropic=True)
        geo_prims, geo_coords = _compile_geometry_primitives(
            spec,
            pts,
            order,
            to_px,
            sx,
            float(width),
            float(height),
            scale_y=sy,
            clip_rect=plot_clip,
            extra_segments=axis_obstacle_segs,
            axis_lines=(x_axis_py, y_axis_px),
        )
        prims.extend(geo_prims)
        named_coords.extend(geo_coords)
    elif spec.get('annotations'):
        annotations = spec.get('annotations') or []
        if not isinstance(annotations, list):
            raise DiagramSpecError('PlotError: annotations must be a list')
        if len(annotations) > MAX_ANNOTATIONS:
            raise DiagramSpecError(f'PlotError: exceeds max {MAX_ANNOTATIONS} annotations')
        for idx, ann in enumerate(annotations):
            if not isinstance(ann, dict):
                continue
            raw_text = ann.get('text')
            text = str(raw_text).strip() if raw_text is not None else ''
            if not text:
                continue
            mx = _opt_float(ann.get('x'), 0.0, f'annotation {idx}.x')
            my = _opt_float(ann.get('y'), 0.0, f'annotation {idx}.y')
            ax, ay = to_px(mx, my)
            if -48.0 <= ax <= width + 48.0 and -48.0 <= ay <= height + 48.0:
                prims.append(TextPrim(ax, ay, parse_rich_text(text, prefer_math=False), font_size=12.5, role='annotation'))

    px_per_cm = max(width / 8.0, height / 6.4)
    return SceneGraph(
        kind='function_plot',
        width=width,
        height=height,
        primitives=tuple(prims),
        named_coords=tuple(named_coords),
        clip_rect=plot_clip,
        tikz_origin_px=(0.0, float(height)),
        tikz_px_per_cm=px_per_cm,
        tikz_scale=1.0,
    )


# ── Statistical Chart -> SceneGraph Compiler ─────────────────────────────────

def _compile_bar_panel(panel: dict[str, Any], x0: float, y0: float, w: float, h: float) -> list[ScenePrimitive]:
    items = panel.get('items') or panel.get('bars') or []
    if not isinstance(items, list) or len(items) == 0:
        raise DiagramSpecError('ChartError: bar chart requires non-empty items')
    if len(items) > MAX_CHART_ITEMS:
        raise DiagramSpecError(f'ChartError: bar chart exceeds max {MAX_CHART_ITEMS} items')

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
        color = safe_color(it.get('color'), CHART_PALETTE[idx % len(CHART_PALETTE)])
        parsed.append((label, val, display, color))

    known_vals = [v for _, v, _, _ in parsed if v is not None]
    max_val = max(known_vals) if known_vals else 10.0
    if panel.get('y_max') is not None:
        y_max = _as_finite_float(panel.get('y_max'), 'bar.y_max')
        if y_max <= 0:
            raise DiagramSpecError('ChartError: y_max must be positive')
        if y_max < max_val:
            y_max = max(y_max, max_val * 1.1)
    else:
        y_max = max(1.0, max_val * 1.18)

    prims: list[ScenePrimitive] = []
    pad_l, pad_r, pad_t, pad_b = 46.0, 18.0, 34.0, 38.0
    pw = max(60.0, w - pad_l - pad_r)
    ph = max(60.0, h - pad_t - pad_b)
    ox, oy = x0 + pad_l, y0 + pad_t + ph

    title = str(panel.get('title', '')).strip()
    if title:
        prims.append(
            TextPrim(x0 + 0.5 * w, y0 + 14.0, parse_rich_text(title, prefer_math=False), font_size=13.0, font_family=FONT_UI, font_weight='600', role='title')
        )

    y_label = str(panel.get('y_label', '')).strip()
    if y_label:
        prims.append(
            TextPrim(ox - 4.0, y0 + pad_t - 12.0, parse_rich_text(y_label, prefer_math=False), font_size=11.0, anchor='end', fill=TEXT_MUTED, font_family=FONT_UI, role='axis')
        )

    for tv in _nice_ticks(0.0, y_max, target=5):
        if tv < 0 or tv > y_max + 1e-9:
            continue
        ty = oy - (tv / y_max) * ph
        if tv > 0:
            prims.append(SegmentPrim(ox, ty, ox + pw, ty, stroke=STROKE_GRID, stroke_width=0.9, role='grid'))
        prims.append(TickMarkPrim(ox - 3.0, ty, ox, ty, stroke=STROKE_AXIS, stroke_width=1.1))
        prims.append(
            TextPrim(ox - 7.0, ty, parse_rich_text(fmt_num_label(tv), prefer_math=False), font_size=10.5, anchor='end', fill=TEXT_MUTED, font_family=FONT_UI, role='tick')
        )

    prims.append(SegmentPrim(ox, oy, ox + pw + 6.0, oy, stroke=STROKE_AXIS, stroke_width=1.35, role='axis'))
    prims.append(SegmentPrim(ox, oy, ox, y0 + pad_t - 6.0, stroke=STROKE_AXIS, stroke_width=1.35, role='axis'))

    n = len(parsed)
    slot = pw / n
    bar_w = min(38.0, slot * 0.56)
    for idx, (label, val, display, color) in enumerate(parsed):
        cx = ox + (idx + 0.5) * slot
        if val is not None:
            bh = max(0.0, (val / y_max) * ph)
            by = oy - bh
            prims.append(RectPrim(cx - 0.5 * bar_w, by, bar_w, bh, fill=color, fill_opacity=0.82, stroke=STROKE_MAIN, stroke_width=1.0))
            top_txt = display if display is not None else fmt_num_label(val)
            prims.append(TextPrim(cx, by - 9.0, parse_rich_text(top_txt, prefer_math=False), font_size=11.0, fill=TEXT_COLOR, font_family=FONT_UI, role='chart_value'))
        else:
            ph_h = ph * 0.25
            prims.append(RectPrim(cx - 0.5 * bar_w, oy - ph_h, bar_w, ph_h, fill=None, stroke=STROKE_AUX, stroke_width=1.1, stroke_style='dashed'))
            prims.append(TextPrim(cx, oy - ph_h - 9.0, parse_rich_text(display or '?', prefer_math=False), font_size=11.5, fill=TEXT_MUTED, font_family=FONT_UI, role='chart_value'))
        prims.append(TextPrim(cx, oy + 15.0, parse_rich_text(label, prefer_math=False), font_size=11.5, fill=TEXT_COLOR, font_family=FONT_UI, role='chart_label'))

    x_label = str(panel.get('x_label', '')).strip()
    if x_label:
        prims.append(TextPrim(ox + 0.5 * pw, oy + 30.0, parse_rich_text(x_label, prefer_math=False), font_size=11.0, fill=TEXT_MUTED, font_family=FONT_UI, role='axis'))
    return prims


def _compile_pie_panel(panel: dict[str, Any], x0: float, y0: float, w: float, h: float) -> list[ScenePrimitive]:
    items = panel.get('items') or panel.get('sectors') or []
    if not isinstance(items, list) or len(items) == 0:
        raise DiagramSpecError('ChartError: pie chart requires non-empty items')
    if len(items) > MAX_CHART_ITEMS:
        raise DiagramSpecError(f'ChartError: pie chart exceeds max {MAX_CHART_ITEMS} items')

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
        colors.append(safe_color(it.get('color'), CHART_PALETTE[idx % len(CHART_PALETTE)]))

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

    prims: list[ScenePrimitive] = []
    title = str(panel.get('title', '')).strip()
    top_off = 26.0 if title else 12.0
    if title:
        prims.append(
            TextPrim(x0 + 0.5 * w, y0 + 14.0, parse_rich_text(title, prefer_math=False), font_size=13.0, font_family=FONT_UI, font_weight='600', role='title')
        )

    cx = x0 + 0.5 * w
    cy = y0 + top_off + 0.5 * (h - top_off - 10.0)
    r = max(28.0, min(w * 0.22, (h - top_off - 24.0) * 0.34))

    # Math CCW degrees: start at 12 o'clock (90 deg) and sweep clockwise (decreasing angle)
    math_start = 90.0
    placed_labels: list[list[Any]] = []
    for idx, weight in enumerate(weights):
        sweep = (weight / total) * 360.0
        math_end = math_start - sweep
        prims.append(
            SectorPrim(cx=cx, cy=cy, r=r, start_deg=math_start, end_deg=math_end, fill=colors[idx], fill_opacity=0.72, stroke='#FFFFFF', stroke_width=1.5)
        )
        mid_rad = math.radians(math_start - 0.5 * sweep)
        cos_m, sin_m = math.cos(mid_rad), math.sin(mid_rad)
        anchor = 'start' if cos_m > 0.2 else ('end' if cos_m < -0.2 else 'middle')
        pct_text = displays[idx] if displays[idx] is not None else f'{fmt_num_label(weight / total * 100.0)}%'
        lbl = f'{labels[idx]} {pct_text}'.strip()
        p_in_x, p_in_y = cx + (r * 0.85) * cos_m, cy - (r * 0.85) * sin_m
        p_out_x, p_out_y = cx + (r + 9.0) * cos_m, cy - (r + 9.0) * sin_m
        lx = cx + (r + 13.0) * cos_m
        ly = max(y0 + top_off + 6.0, min(y0 + h - 8.0, cy - (r + 14.0) * sin_m))
        placed_labels.append([p_in_x, p_in_y, p_out_x, p_out_y, lx, ly, anchor, lbl])
        math_start = math_end

    for side_anchor in ('start', 'end'):
        side_idxs = [i for i, item in enumerate(placed_labels) if item[6] == side_anchor]
        side_idxs.sort(key=lambda i: placed_labels[i][5])
        for k in range(1, len(side_idxs)):
            prev_item, cur_item = placed_labels[side_idxs[k - 1]], placed_labels[side_idxs[k]]
            if cur_item[5] - prev_item[5] < 13.0:
                cur_item[5] = min(y0 + h - 8.0, prev_item[5] + 13.0)

    for p_in_x, p_in_y, p_out_x, p_out_y, lx, ly, anchor, lbl in placed_labels:
        prims.append(SegmentPrim(p_in_x, p_in_y, p_out_x, p_out_y, stroke=STROKE_AUX, stroke_width=0.9, role='leader'))
        prims.append(
            TextPrim(lx, ly, parse_rich_text(lbl, prefer_math=False), font_size=10.5, anchor=anchor, fill=TEXT_COLOR, font_family=FONT_UI, role='chart_label')
        )

    prims.append(CirclePrim(cx=cx, cy=cy, r=r, fill=None, fill_mode='none', stroke=STROKE_MAIN, stroke_width=1.2))
    return prims


def _compile_line_chart(spec: dict[str, Any], width: int, height: int) -> list[ScenePrimitive]:
    categories, series = spec.get('categories'), spec.get('series')
    if not series and isinstance(spec.get('items'), list):
        items = spec['items']
        categories = [str(it.get('label', i + 1)) for i, it in enumerate(items) if isinstance(it, dict)]
        series = [{'name': '', 'values': [it.get('value') for it in items if isinstance(it, dict)]}]

    if not isinstance(categories, list) or len(categories) < 2:
        raise DiagramSpecError('ChartError: line chart requires at least 2 categories')
    if len(categories) > MAX_CHART_ITEMS:
        raise DiagramSpecError(f'ChartError: line chart exceeds max {MAX_CHART_ITEMS} categories')
    if not isinstance(series, list) or len(series) == 0:
        raise DiagramSpecError('ChartError: line chart requires at least 1 series')
    if len(series) > MAX_CHART_SERIES:
        raise DiagramSpecError(f'ChartError: line chart exceeds max {MAX_CHART_SERIES} series')

    all_vals: list[float] = []
    parsed_series: list[tuple[str, list[float], str, str]] = []
    for s_idx, ser in enumerate(series):
        if not isinstance(ser, dict) or not isinstance(ser.get('values'), list):
            raise DiagramSpecError(f'ChartError: series {s_idx} must contain values list')
        if len(ser['values']) != len(categories):
            raise DiagramSpecError(f'ChartError: series {s_idx} length must match categories')
        vals = [_as_finite_float(v, f'series {s_idx}[{i}]') for i, v in enumerate(ser['values'])]
        all_vals.extend(vals)
        style_raw = str(ser.get('style', 'solid')).strip()
        style = style_raw if style_raw in ('solid', 'dashed', 'dotted') else 'solid'
        color = safe_color(ser.get('color'), CHART_PALETTE[s_idx % len(CHART_PALETTE)])
        parsed_series.append((str(ser.get('name', '')).strip(), vals, style, color))

    y_min = min(0.0, min(all_vals))
    y_max = max(all_vals)
    y_max = y_min + 1.0 if y_max <= y_min else y_max + 0.15 * (y_max - y_min)

    named_series = [(name, style, color) for name, _, style, color in parsed_series if name]
    title = str(spec.get('title', '')).strip()
    pad_l, pad_r, pad_t, pad_b = 48.0, 26.0, (48.0 if (title and named_series) else 34.0), 38.0
    pw = max(80.0, width - pad_l - pad_r)
    ph = max(80.0, height - pad_t - pad_b)
    ox, oy = pad_l, pad_t + ph

    prims: list[ScenePrimitive] = []
    if title:
        prims.append(
            TextPrim(0.5 * width, 15.0, parse_rich_text(title, prefer_math=False), font_size=13.5, font_family=FONT_UI, font_weight='600', role='title')
        )

    if named_series:
        leg_y = 32.0 if title else 16.0
        n_leg = len(named_series)
        item_span = min(110.0, max(54.0, pw / max(1, n_leg)))
        start_x = ox + max(0.0, 0.5 * (pw - n_leg * item_span))
        for l_idx, (l_name, l_style, l_color) in enumerate(named_series):
            lx0 = start_x + l_idx * item_span
            prims.append(
                SegmentPrim(
                    lx0,
                    leg_y,
                    lx0 + 16.0,
                    leg_y,
                    stroke=l_color,
                    stroke_width=1.8,
                    stroke_style=l_style,  # type: ignore[arg-type]
                    role='other',
                )
            )
            prims.append(
                TextPrim(
                    lx0 + 21.0,
                    leg_y,
                    parse_rich_text(l_name, prefer_math=False),
                    font_size=10.5,
                    anchor='start',
                    fill=TEXT_COLOR,
                    font_family=FONT_UI,
                    role='chart_label',
                )
            )

    for tv in _nice_ticks(y_min, y_max, target=5):
        if tv < y_min - 1e-9 or tv > y_max + 1e-9:
            continue
        ty = oy - ((tv - y_min) / (y_max - y_min)) * ph
        prims.append(SegmentPrim(ox, ty, ox + pw, ty, stroke=STROKE_GRID, stroke_width=0.9, role='grid'))
        prims.append(
            TextPrim(ox - 7.0, ty, parse_rich_text(fmt_num_label(tv), prefer_math=False), font_size=10.5, anchor='end', fill=TEXT_MUTED, font_family=FONT_UI, role='tick')
        )

    prims.append(SegmentPrim(ox, oy, ox + pw, oy, stroke=STROKE_AXIS, stroke_width=1.35, role='axis'))
    prims.append(SegmentPrim(ox, oy, ox, pad_t, stroke=STROKE_AXIS, stroke_width=1.35, role='axis'))

    n = len(categories)
    xs = [ox + (i / (n - 1)) * pw for i in range(n)]
    for i, cat in enumerate(categories):
        prims.append(TickMarkPrim(xs[i], oy, xs[i], oy + 4.0, stroke=STROKE_AXIS, stroke_width=1.1))
        prims.append(TextPrim(xs[i], oy + 16.0, parse_rich_text(str(cat), prefer_math=False), font_size=11.0, font_family=FONT_UI, role='chart_label'))

    for _, vals, style, color in parsed_series:
        pts_px = tuple((xs[i], oy - ((vals[i] - y_min) / (y_max - y_min)) * ph) for i in range(n))
        prims.append(PolylinePrim(points=pts_px, stroke=color, stroke_width=1.8, stroke_style=style))  # type: ignore[arg-type]
        for i, (px, py) in enumerate(pts_px):
            prims.append(PointDotPrim(cx=px, cy=py, r=3.2, fill='#FFFFFF', stroke=color, stroke_width=1.6))
            prims.append(
                TextPrim(px, py - 10.0, parse_rich_text(fmt_num_label(vals[i]), prefer_math=False), font_size=10.5, fill=color, font_family=FONT_UI, role='chart_value')
            )

    return prims


def _build_chart_scene(spec: dict[str, Any], width: int, height: int) -> SceneGraph:
    chart_type = str(spec.get('chart_type', 'bar')).strip()
    prims: list[ScenePrimitive] = []

    if chart_type == 'bar':
        prims.extend(_compile_bar_panel(spec, 0.0, 0.0, float(width), float(height)))
        px_per_cm = max(width / 8.0, height / 6.0)
    elif chart_type == 'pie':
        prims.extend(_compile_pie_panel(spec, 0.0, 0.0, float(width), float(height)))
        px_per_cm = max(width / 8.0, height / 6.0)
    elif chart_type == 'bar_and_pie':
        width, height = max(width, 620), max(height, 270)
        bar_spec = spec.get('bar') if isinstance(spec.get('bar'), dict) else spec
        pie_spec = spec.get('pie') if isinstance(spec.get('pie'), dict) else spec
        left_w = width * 0.54
        right_w = width - left_w
        prims.extend(_compile_bar_panel(bar_spec, 0.0, 0.0, left_w, float(height)))
        prims.append(SegmentPrim(left_w, 18.0, left_w, float(height - 18), stroke=STROKE_GRID, stroke_width=1.0, role='divider'))
        prims.extend(_compile_pie_panel(pie_spec, left_w, 0.0, right_w, float(height)))
        px_per_cm = max(width / 10.5, height / 5.5)
    elif chart_type == 'line':
        prims.extend(_compile_line_chart(spec, width, height))
        px_per_cm = max(width / 8.0, height / 6.0)
    else:
        raise UnsupportedDiagramError(f"unsupported chart_type '{chart_type}'")

    return SceneGraph(
        kind='chart',
        width=width,
        height=height,
        primitives=tuple(prims),
        tikz_origin_px=(0.0, float(height)),
        tikz_px_per_cm=px_per_cm,
        tikz_scale=1.0,
    )


# ── Number Line -> SceneGraph Compiler ───────────────────────────────────────

def _build_number_line_scene(spec: dict[str, Any], width: int, height: int) -> SceneGraph:
    vmin = _opt_float(spec.get('min'), -5.0, 'number_line.min')
    vmax = _opt_float(spec.get('max'), 5.0, 'number_line.max')
    if vmin >= vmax:
        raise DiagramSpecError('NumberLineError: min must be strictly less than max')

    step = _opt_float(spec.get('step'), 1.0, 'number_line.step')
    if step <= 0:
        raise DiagramSpecError('NumberLineError: step must be positive')

    w = max(width, 380)
    h = min(max(height, 110), 220)
    pad_x = 34.0
    line_y = h * 0.66
    span_px = w - 2.0 * pad_x - 12.0
    x_right = pad_x + span_px + 10.0
    nl_clip = ClipRect(pad_x - 8.0, 0.0, x_right, float(h))

    def to_x(v: float) -> float:
        return pad_x + ((v - vmin) / (vmax - vmin)) * span_px

    def clamp_x(x_val: float) -> float:
        return max(pad_x - 8.0, min(x_right, x_val))

    prims: list[ScenePrimitive] = [
        SegmentPrim(pad_x - 8.0, line_y, x_right, line_y, stroke=STROKE_AXIS, stroke_width=1.5, arrow_end=True, role='axis')
    ]

    raw_ticks = spec.get('ticks')
    if isinstance(raw_ticks, list) and len(raw_ticks) > MAX_TICKS:
        raise DiagramSpecError(f'NumberLineError: ticks exceeds max {MAX_TICKS}')
    if isinstance(raw_ticks, list) and raw_ticks:
        ticks = [_as_finite_float(t, 'number_line.ticks') for t in raw_ticks]
    else:
        ticks = []
        cur = math.ceil(vmin / step - 1e-9) * step
        while cur <= vmax + 1e-9 and len(ticks) < MAX_TICKS:
            ticks.append(round(cur, 8))
            cur += step

    for tv in ticks:
        if vmin - 1e-9 <= tv <= vmax + 1e-9:
            tx = to_x(tv)
            prims.append(TickMarkPrim(tx, line_y - 4.5, tx, line_y + 4.5, stroke=STROKE_AXIS, stroke_width=1.2))
            prims.append(
                TextPrim(tx, line_y + 18.0, parse_rich_text(fmt_num_label(tv), prefer_math=False), font_size=12.0, font_family=FONT_UI, role='tick')
            )

    intervals = spec.get('intervals') or []
    if not isinstance(intervals, list):
        raise DiagramSpecError('NumberLineError: intervals must be a list')
    if len(intervals) > MAX_INTERVALS:
        raise DiagramSpecError(f'NumberLineError: exceeds max {MAX_INTERVALS} intervals')

    endpoints_to_draw: list[tuple[float, bool, str | None]] = []
    for idx, iv in enumerate(intervals):
        if not isinstance(iv, dict):
            raise DiagramSpecError(f'NumberLineError: interval {idx} must be an object')
        iv_from = _as_finite_float(iv['from'], f'interval {idx}.from') if iv.get('from') is not None else None
        iv_to = _as_finite_float(iv['to'], f'interval {idx}.to') if iv.get('to') is not None else None
        from_closed = bool(iv.get('from_closed', False))
        to_closed = bool(iv.get('to_closed', False))
        direction = str(iv.get('direction') or '').strip()
        rise = max(16.0, min(line_y - 16.0, _opt_float(iv.get('height'), 24.0 + idx * 14.0, f'interval {idx}.height', max_abs=500.0)))
        top_y = line_y - rise
        shaded = bool(iv.get('shaded', True))
        color = safe_color(iv.get('color'), STROKE_CURVE)

        if iv_from is not None and iv_to is not None:
            if iv_from > iv_to:
                raise DiagramSpecError(f'NumberLineError: interval {idx} has from > to')
            if iv_to < vmin - 1e-9 or iv_from > vmax + 1e-9:
                continue
            xa, xb = clamp_x(to_x(iv_from)), clamp_x(to_x(iv_to))
            if shaded and xb > xa + 0.5:
                prims.append(
                    PolygonPrim(
                        points=((xa, line_y), (xa, top_y), (xb, top_y), (xb, line_y)),
                        fill=FILL_SHADE,
                        fill_opacity=0.34,
                        fill_mode='shaded',
                        stroke=None,
                        stroke_style='none',
                        clip_rect=nl_clip,
                    )
                )
            prims.append(PolylinePrim(points=((xa, line_y), (xa, top_y), (xb, top_y), (xb, line_y)), stroke=color, stroke_width=1.6))
            if vmin - 1e-9 <= iv_from <= vmax + 1e-9:
                endpoints_to_draw.append((iv_from, from_closed, None))
            if vmin - 1e-9 <= iv_to <= vmax + 1e-9:
                endpoints_to_draw.append((iv_to, to_closed, None))
        elif iv_from is not None and direction in ('', 'right'):
            if iv_from > vmax + 1e-9:
                continue
            xa, xb = clamp_x(to_x(iv_from)), x_right - 4.0
            if xb <= xa + 1.0:
                continue
            if shaded and xb > xa + 0.5:
                prims.append(
                    PolygonPrim(
                        points=((xa, line_y), (xa, top_y), (xb, top_y), (xb, line_y)),
                        fill=FILL_SHADE,
                        fill_opacity=0.34,
                        fill_mode='shaded',
                        stroke=None,
                        stroke_style='none',
                        clip_rect=nl_clip,
                    )
                )
            prims.append(PolylinePrim(points=((xa, line_y), (xa, top_y), (xb, top_y)), stroke=color, stroke_width=1.6, arrow_end=True))
            if vmin - 1e-9 <= iv_from <= vmax + 1e-9:
                endpoints_to_draw.append((iv_from, from_closed, None))
        elif iv_to is not None and direction in ('', 'left'):
            if iv_to < vmin - 1e-9:
                continue
            xa, xb = pad_x - 4.0, clamp_x(to_x(iv_to))
            if xb <= xa + 1.0:
                continue
            if shaded and xb > xa + 0.5:
                prims.append(
                    PolygonPrim(
                        points=((xa, line_y), (xa, top_y), (xb, top_y), (xb, line_y)),
                        fill=FILL_SHADE,
                        fill_opacity=0.34,
                        fill_mode='shaded',
                        stroke=None,
                        stroke_style='none',
                        clip_rect=nl_clip,
                    )
                )
            prims.append(PolylinePrim(points=((xb, line_y), (xb, top_y), (xa, top_y)), stroke=color, stroke_width=1.6, arrow_end=True))
            if vmin - 1e-9 <= iv_to <= vmax + 1e-9:
                endpoints_to_draw.append((iv_to, to_closed, None))
        else:
            raise DiagramSpecError(f'NumberLineError: interval {idx} requires from and/or to')

    raw_nl_points = spec.get('points') or []
    if not isinstance(raw_nl_points, list):
        raise DiagramSpecError('NumberLineError: points must be a list')
    if len(raw_nl_points) > MAX_POINTS:
        raise DiagramSpecError(f'NumberLineError: exceeds max {MAX_POINTS} points')
    for idx, pt in enumerate(raw_nl_points):
        if not isinstance(pt, dict):
            raise DiagramSpecError(f'NumberLineError: point {idx} must be an object')
        val = _as_finite_float(pt.get('value'), f'point {idx}.value')
        closed = bool(pt.get('closed', True))
        label = str(pt['label']).strip() if pt.get('label') is not None else None
        endpoints_to_draw.append((val, closed, label))

    for val, closed, label in endpoints_to_draw:
        if vmin - 1e-6 <= val <= vmax + 1e-6:
            px = to_x(val)
            fill = STROKE_MAIN if closed else '#FFFFFF'
            prims.append(PointDotPrim(cx=px, cy=line_y, r=4.0, fill=fill, stroke=STROKE_MAIN, stroke_width=1.6))
            if label:
                prims.append(TextPrim(px, line_y - 14.0, parse_rich_text(label, prefer_math=True), font_size=12.5, role='vertex'))

    px_per_cm = max(w / 8.5, h / 3.5)
    return SceneGraph(
        kind='number_line',
        width=w,
        height=h,
        primitives=tuple(prims),
        clip_rect=nl_clip,
        tikz_origin_px=(0.0, float(h)),
        tikz_px_per_cm=px_per_cm,
        tikz_scale=1.0,
    )


# ── Public Entrypoints ───────────────────────────────────────────────────────

def build_scene(
    spec: dict[str, Any],
    *,
    width: int | None = None,
    height: int | None = None,
) -> SceneGraph:
    """Validate and compile a declarative diagram spec into a canonical SceneGraph IR."""
    if not isinstance(spec, dict):
        raise DiagramSpecError('SpecError: diagram spec must be a JSON object')

    _validate_no_control_chars(spec)
    kind = _check_capability_gate(spec)

    default_dims = {
        'geometry': (360, 280),
        'function_plot': (400, 320),
        'chart': (440, 280),
        'number_line': (420, 130),
    }
    def_w, def_h = default_dims[kind]
    raw_w = width if width is not None else (spec.get('width') if spec.get('width') is not None else def_w)
    raw_h = height if height is not None else (spec.get('height') if spec.get('height') is not None else def_h)
    w = _opt_int(raw_w, def_w, 'width')
    h = _opt_int(raw_h, def_h, 'height')

    if not (160 <= w <= 1200 and 100 <= h <= 1200):
        raise DiagramSpecError('SpecError: width must be in 160..1200 and height in 100..1200')

    if kind == 'geometry':
        return _build_geometry_scene(spec, w, h)
    if kind == 'function_plot':
        return _build_function_plot_scene(spec, w, h)
    if kind == 'chart':
        return _build_chart_scene(spec, w, h)
    return _build_number_line_scene(spec, w, h)


def render_diagram(
    spec: dict[str, Any],
    *,
    width: int | None = None,
    height: int | None = None,
) -> dict[str, Any]:
    """Compile a declarative mathematical diagram spec into clean SVG + TikZ."""
    scene = build_scene(spec, width=width, height=height)
    svg = emit_svg(scene)
    if len(svg) > MAX_SVG_CHARS:
        raise DiagramSpecError(f'SpecError: rendered SVG exceeds {MAX_SVG_CHARS} character budget')
    tikz = emit_tikz(scene)
    return {'svg': svg, 'tikz': tikz, 'width': scene.width, 'height': scene.height}
