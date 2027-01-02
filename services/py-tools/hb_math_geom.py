"""Pure-Python 2D coordinate geometry & multi-sample numerical witness verifier.

Executes inside the Landlock zero-FS + seccomp no-socket worker using the AST-whitelisted
interpreter from `diagram_sandbox.sandbox_ast` (never exec/eval/compile).
"""

from __future__ import annotations

import ast
import math
import re
import unicodedata
from typing import Any

from diagram_sandbox import hb_draw, sandbox_ast

Point2D = tuple[float, float]
DEFAULT_TOL = 1e-5
_RE_QNO_SPACES = re.compile(r"\s+")
_RE_QNO_DOUBLE_PAREN = re.compile(r"\(\((\d+)\)\)")
_RE_QNO_MULTI_DOT = re.compile(r"\.{2,}")


def normalize_slot_id(raw: str | None) -> str:
    """Preserve immutable slot_id verbatim after NUL strip and trim (no question-no folding)."""
    if raw is None:
        return ""
    return str(raw).replace("\x00", "").strip()[:128]


def normalize_question_no(raw: str | None) -> str:
    """Normalize question numbers consistently with backend-go internal/qno.CanonicalSlotNo."""
    if not raw:
        return ""
    chars: list[str] = []
    for ch in str(raw).replace("\x00", ""):
        cp = ord(ch)
        if 0x2460 <= cp <= 0x2473:
            chars.append(f"({cp - 0x2460 + 1})")
        elif 0x2474 <= cp <= 0x2487:
            chars.append(f"({cp - 0x2474 + 1})")
        elif 0x2488 <= cp <= 0x249B:
            chars.append(f".{cp - 0x2488 + 1}")
        else:
            chars.append(ch)
    s = unicodedata.normalize("NFKC", "".join(chars)).lower()
    s = _RE_QNO_SPACES.sub("", s)
    s = _RE_QNO_DOUBLE_PAREN.sub(r"(\1)", s)
    s = s.replace("、", ".").replace("。", ".").replace("．", ".")
    s = _RE_QNO_MULTI_DOT.sub(".", s).strip(".")
    if s.startswith("第"):
        s = s[1:]
    if s.endswith("题"):
        s = s[:-1]
    return s.strip(".")


def pt(x: float, y: float) -> Point2D:
    fx, fy = float(x), float(y)
    if not (math.isfinite(fx) and math.isfinite(fy)):
        raise ValueError("Non-finite point coordinate")
    return (fx, fy)


def dist(a: Point2D, b: Point2D) -> float:
    return math.hypot(float(a[0]) - float(b[0]), float(a[1]) - float(b[1]))


def dot(u: Point2D, v: Point2D) -> float:
    return float(u[0]) * float(v[0]) + float(u[1]) * float(v[1])


def cross(u: Point2D, v: Point2D) -> float:
    return float(u[0]) * float(v[1]) - float(u[1]) * float(v[0])


def vec(a: Point2D, b: Point2D) -> Point2D:
    return (float(b[0]) - float(a[0]), float(b[1]) - float(a[1]))


def circle_pt(center: Point2D, radius: float, deg: float) -> Point2D:
    r = float(radius)
    if r <= 0:
        raise ValueError("Circle radius must be positive")
    rad = math.radians(float(deg))
    return (float(center[0]) + r * math.cos(rad), float(center[1]) + r * math.sin(rad))


def angle_deg(a: Point2D, b: Point2D, c: Point2D) -> float:
    ba = vec(b, a)
    bc = vec(b, c)
    na = math.hypot(ba[0], ba[1])
    nc = math.hypot(bc[0], bc[1])
    if na < 1e-12 or nc < 1e-12:
        raise ValueError("Degenerate zero-length ray in angle_deg")
    cos_v = max(-1.0, min(1.0, dot(ba, bc) / (na * nc)))
    return math.degrees(math.acos(cos_v))


def area_tri(a: Point2D, b: Point2D, c: Point2D) -> float:
    return 0.5 * abs(cross(vec(a, b), vec(a, c)))


def reflect_point(p: Point2D, a: Point2D, b: Point2D) -> Point2D:
    f = hb_draw.foot_of_perpendicular(p, a, b)
    return (2.0 * f[0] - float(p[0]), 2.0 * f[1] - float(p[1]))


def line_intersect(a: Point2D, b: Point2D, c: Point2D, d: Point2D) -> Point2D:
    ab = vec(a, b)
    cd = vec(c, d)
    denom = cross(ab, cd)
    if abs(denom) < 1e-11:
        raise ValueError("Lines are parallel or coincident")
    ac = vec(a, c)
    t = cross(ac, cd) / denom
    return (float(a[0]) + t * ab[0], float(a[1]) + t * ab[1])


def line_circle_intersect(center: Point2D, radius: float, a: Point2D, b: Point2D) -> tuple[Point2D, Point2D]:
    r = float(radius)
    dx, dy = float(b[0]) - float(a[0]), float(b[1]) - float(a[1])
    fx, fy = float(a[0]) - float(center[0]), float(a[1]) - float(center[1])
    qa = dx * dx + dy * dy
    if qa < 1e-12:
        raise ValueError("Degenerate line in line_circle_intersect")
    qb = 2.0 * (fx * dx + fy * dy)
    qc = fx * fx + fy * fy - r * r
    disc = qb * qb - 4.0 * qa * qc
    if disc < -1e-9:
        raise ValueError("Line misses circle")
    sd = math.sqrt(max(0.0, disc))
    t1 = (-qb - sd) / (2.0 * qa)
    t2 = (-qb + sd) / (2.0 * qa)
    return (
        (float(a[0]) + t1 * dx, float(a[1]) + t1 * dy),
        (float(a[0]) + t2 * dx, float(a[1]) + t2 * dy),
    )


def circle_circle_intersect(c1: Point2D, r1: float, c2: Point2D, r2: float) -> tuple[Point2D, Point2D]:
    d = dist(c1, c2)
    if d < 1e-11 or d > r1 + r2 + 1e-9 or d < abs(r1 - r2) - 1e-9:
        raise ValueError("Circles do not intersect cleanly")
    a = (r1 * r1 - r2 * r2 + d * d) / (2.0 * d)
    h = math.sqrt(max(0.0, r1 * r1 - a * a))
    ux, uy = (float(c2[0]) - float(c1[0])) / d, (float(c2[1]) - float(c1[1])) / d
    mx, my = float(c1[0]) + a * ux, float(c1[1]) + a * uy
    return ((mx - h * uy, my + h * ux), (mx + h * uy, my - h * ux))


def solve_quadratic(a: float, b: float, c: float) -> tuple[float, float]:
    fa, fb, fc = float(a), float(b), float(c)
    if abs(fa) < 1e-12:
        raise ValueError("Leading coefficient is zero")
    disc = fb * fb - 4.0 * fa * fc
    if disc < -1e-11:
        raise ValueError("Negative quadratic discriminant")
    sd = math.sqrt(max(0.0, disc))
    r1 = (-fb - sd) / (2.0 * fa)
    r2 = (-fb + sd) / (2.0 * fa)
    return (min(r1, r2), max(r1, r2))


def check_eq(a: float, b: float, tol: float = DEFAULT_TOL) -> bool:
    fa, fb = float(a), float(b)
    return abs(fa - fb) <= float(tol) * max(1.0, abs(fa), abs(fb))


def check_on_circle(p: Point2D, center: Point2D, radius: float, tol: float = DEFAULT_TOL) -> bool:
    return check_eq(dist(p, center), float(radius), tol)


def check_perp(a: Point2D, b: Point2D, c: Point2D, d: Point2D, tol: float = DEFAULT_TOL) -> bool:
    u, v = vec(a, b), vec(c, d)
    nu, nv = math.hypot(u[0], u[1]), math.hypot(v[0], v[1])
    if nu < 1e-11 or nv < 1e-11:
        return False
    return abs(dot(u, v)) <= float(tol) * nu * nv


def check_parallel(a: Point2D, b: Point2D, c: Point2D, d: Point2D, tol: float = DEFAULT_TOL) -> bool:
    u, v = vec(a, b), vec(c, d)
    nu, nv = math.hypot(u[0], u[1]), math.hypot(v[0], v[1])
    if nu < 1e-11 or nv < 1e-11:
        return False
    return abs(cross(u, v)) <= float(tol) * nu * nv


def check_collinear(a: Point2D, b: Point2D, c: Point2D, tol: float = DEFAULT_TOL) -> bool:
    return area_tri(a, b, c) <= float(tol) * max(1.0, dist(a, b), dist(b, c))


def check_congruent_tri(
    a1: Point2D, b1: Point2D, c1: Point2D,
    a2: Point2D, b2: Point2D, c2: Point2D,
    tol: float = DEFAULT_TOL,
) -> bool:
    if area_tri(a1, b1, c1) < 1e-9 or area_tri(a2, b2, c2) < 1e-9:
        return False
    return (
        check_eq(dist(a1, b1), dist(a2, b2), tol)
        and check_eq(dist(b1, c1), dist(b2, c2), tol)
        and check_eq(dist(c1, a1), dist(c2, a2), tol)
    )


def check_similar_tri(
    a1: Point2D, b1: Point2D, c1: Point2D,
    a2: Point2D, b2: Point2D, c2: Point2D,
    tol: float = DEFAULT_TOL,
) -> bool:
    if area_tri(a1, b1, c1) < 1e-9 or area_tri(a2, b2, c2) < 1e-9:
        return False
    r1 = dist(a1, b1) / dist(a2, b2)
    r2 = dist(b1, c1) / dist(b2, c2)
    r3 = dist(c1, a1) / dist(c2, a2)
    return check_eq(r1, r2, tol) and check_eq(r2, r3, tol)


_GEOM_PRIMITIVES: dict[str, Any] = {
    "pt": pt, "dist": dist, "dot": dot, "cross": cross, "vec": vec,
    "midpoint": hb_draw.midpoint, "mid": hb_draw.midpoint, "lerp": hb_draw.lerp,
    "rotate": hb_draw.rotate, "foot_of_perp": hb_draw.foot_of_perpendicular,
    "foot": hb_draw.foot_of_perpendicular, "reflect_point": reflect_point,
    "circle_pt": circle_pt, "angle_deg": angle_deg, "area_tri": area_tri,
    "line_intersect": line_intersect, "line_circle_intersect": line_circle_intersect,
    "circle_circle_intersect": circle_circle_intersect, "solve_quadratic": solve_quadratic,
    "check_eq": check_eq, "check_on_circle": check_on_circle, "check_perp": check_perp,
    "check_parallel": check_parallel, "check_collinear": check_collinear,
    "check_congruent_tri": check_congruent_tri, "check_similar_tri": check_similar_tri,
    "asin": math.asin, "acos": math.acos, "atan": math.atan, "atan2": math.atan2,
    "exp": math.exp, "log": math.log, "log10": math.log10, "e": math.e,
}

_SCALAR_ONLY_PRIMITIVES: dict[str, Any] = {
    "math": sandbox_ast._MATH_NS,
    "pi": math.pi, "e": math.e, "sqrt": math.sqrt, "sin": math.sin, "cos": math.cos,
    "tan": math.tan, "asin": math.asin, "acos": math.acos, "atan": math.atan,
    "atan2": math.atan2, "radians": math.radians, "degrees": math.degrees,
    "hypot": math.hypot, "exp": math.exp, "log": math.log, "log10": math.log10,
    "abs": abs, "min": min, "max": max, "round": round, "float": float, "int": int,
}


def _strip_benign_math_imports(source: str) -> str:
    """Replace harmless `import math` / `from math import <safe>` statements with `pass`."""
    try:
        parsed = ast.parse(source, mode="exec")
    except SyntaxError:
        return source
    lines = source.splitlines(keepends=True)
    replace_spans: list[tuple[int, int]] = []
    for node in ast.walk(parsed):
        if isinstance(node, ast.Import):
            if all(alias.name == "math" and alias.asname in (None, "math") for alias in node.names):
                if node.lineno and node.end_lineno:
                    replace_spans.append((node.lineno, node.end_lineno))
        elif isinstance(node, ast.ImportFrom):
            if node.level == 0 and node.module == "math" and all(
                alias.name in sandbox_ast._SAFE_MATH_ATTRS and alias.asname in (None, alias.name)
                for alias in node.names
            ):
                if node.lineno and node.end_lineno:
                    replace_spans.append((node.lineno, node.end_lineno))
    if not replace_spans:
        return source
    span_lines = {ln for start, end in replace_spans for ln in range(start, end + 1)}
    out_lines: list[str] = []
    for idx, line in enumerate(lines, start=1):
        if idx in span_lines:
            indent = line[: len(line) - len(line.lstrip(" \t"))]
            nl = "\n" if line.endswith("\n") else ""
            out_lines.append(f"{indent}pass{nl}")
        else:
            out_lines.append(line)
    return "".join(out_lines)


class _WitnessInterpreter(sandbox_ast._Interpreter):
    def __init__(self, extra_globals: dict[str, Any]) -> None:
        super().__init__()
        self.globals.update(extra_globals)
        self._extra_callables = set(extra_globals.values())

    def _eval_call(self, node: ast.Call, env: dict[str, Any]) -> Any:
        fn = self._eval(node.func, env)
        if fn in self._extra_callables:
            args = tuple(self._eval(a, env) for a in node.args)
            kwargs = {kw.arg: self._eval(kw.value, env) for kw in node.keywords if kw.arg is not None}
            return self._check_value(fn(*args, **kwargs))
        return super()._eval_call(node, env)

    def eval_expr(self, expr_src: str, local_env: dict[str, Any]) -> Any:
        mod = sandbox_ast.validate_ast(f"result = ({expr_src})")
        env = dict(local_env)
        self._exec_block(mod.body, env)
        return env["result"]


def evaluate_geometry_witness(payload: dict[str, Any]) -> dict[str, Any]:
    code = str(payload.get("construction_code") or "")
    raw_params = payload.get("sample_params") or []
    invariants = payload.get("invariants") or []
    queries = payload.get("queries") or []
    propositions = payload.get("propositions") or []
    question_no = normalize_question_no(payload.get("question_no"))
    slot_id = normalize_slot_id(payload.get("slot_id"))

    if len(raw_params) < 3:
        raise ValueError("sample_params must provide at least 3 parameter values")
    params = [float(x) for x in raw_params]
    if len({round(p, 5) for p in params}) < 3:
        raise ValueError("sample_params must contain at least 3 distinct values")
    if len(invariants) < 1:
        raise ValueError("invariants must contain at least 1 geometric constraint assertion")

    interp = _WitnessInterpreter(_GEOM_PRIMITIVES)
    tree = sandbox_ast.validate_ast(_strip_benign_math_imports(code))
    interp._exec_block(tree.body, interp.globals)
    build_fn = interp.globals.get("build")
    if not callable(build_fn):
        raise ValueError("construction_code must define `def build(t):` returning a dict of points/quantities")

    contexts: list[tuple[float, dict[str, Any]]] = []
    invariant_failures: list[dict[str, Any]] = []
    for t_val in params:
        ctx = build_fn(t_val)
        if not isinstance(ctx, dict) or len(ctx) == 0:
            raise ValueError("build(t) must return a non-empty dict")
        for k in ctx:
            if not isinstance(k, str):
                raise ValueError("build(t) keys must be strings")
            sandbox_ast._check_ident(k)
        for inv in invariants:
            ok = bool(interp.eval_expr(str(inv), ctx))
            if not ok:
                invariant_failures.append({"t": t_val, "invariant": str(inv)})
        contexts.append((t_val, ctx))

    invariants_passed = len(invariant_failures) == 0
    query_results: list[dict[str, Any]] = []
    all_queries_verified = invariants_passed

    scalar_interp = _WitnessInterpreter(_SCALAR_ONLY_PRIMITIVES)
    scalar_interp.globals = dict(_SCALAR_ONLY_PRIMITIVES)

    for q in queries:
        q_name = str(q.get("name") or "")
        param_defs = q.get("param_defs") or {}
        measured_expr = str(q.get("measured_expr") or "")
        candidate_expr = str(q.get("candidate_expr") or "")
        q_verified = invariants_passed
        counterexample: dict[str, Any] | None = None
        samples_checked = 0

        if invariants_passed:
            for t_val, ctx in contexts:
                obs = float(interp.eval_expr(measured_expr, ctx))
                vars_env: dict[str, float] = {}
                for vk, vexpr in param_defs.items():
                    sandbox_ast._check_ident(str(vk))
                    vars_env[str(vk)] = float(interp.eval_expr(str(vexpr), ctx))
                try:
                    cand = float(scalar_interp.eval_expr(candidate_expr, vars_env))
                    if not check_eq(obs, cand, DEFAULT_TOL):
                        q_verified = False
                        counterexample = {"t": t_val, "vars": vars_env, "observed": obs, "candidate": cand}
                        break
                    samples_checked += 1
                except Exception as exc:
                    q_verified = False
                    counterexample = {
                        "t": t_val, "vars": vars_env, "observed": obs,
                        "candidate_error": f"{type(exc).__name__}: {exc}",
                    }
                    break

        if not q_verified:
            all_queries_verified = False
        query_results.append({
            "name": q_name,
            "verified": q_verified,
            "samples_checked": samples_checked,
            "counterexample": counterexample,
        })

    prop_results: list[dict[str, Any]] = []
    for prop in propositions:
        p_str = str(prop)
        holds = invariants_passed
        false_at: float | None = None
        if invariants_passed:
            for t_val, ctx in contexts:
                try:
                    if not bool(interp.eval_expr(p_str, ctx)):
                        holds = False
                        false_at = t_val
                        break
                except Exception:
                    holds = False
                    false_at = t_val
                    break
        prop_results.append({"proposition": p_str, "holds": holds, "false_at": false_at})

    verified_propositions = [p["proposition"] for p in prop_results if p.get("holds") is True]
    falsified_propositions = [p["proposition"] for p in prop_results if p.get("holds") is not True]
    all_propositions_verified = bool(invariants_passed and all(p.get("holds") is True for p in prop_results))

    return {
        "slot_id": slot_id,
        "question_no": question_no,
        "invariants_passed": invariants_passed,
        "invariant_failures": invariant_failures,
        "all_queries_verified": all_queries_verified and len(queries) > 0,
        "all_propositions_verified": all_propositions_verified,
        "verified_propositions": verified_propositions,
        "falsified_propositions": falsified_propositions,
        "queries": query_results,
        "propositions": prop_results,
        "sample_count": len(params),
    }
