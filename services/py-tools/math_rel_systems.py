"""Relational, inequality, interval, and system-of-equations comparator for math_worker."""

from __future__ import annotations

from typing import Any

import sympy as s
from sympy.core.relational import Relational

from math_rel_parse import format_math_item, parse_math_item  # noqa: F401

MAX_SOLUTIONS = 32


def _rel_to_univariate_set(expr: Any, var: s.Symbol, universe: Any, real: bool) -> Any:
    if expr == s.true:
        return universe
    if expr == s.false:
        return s.EmptySet
    if isinstance(expr, s.And):
        return s.Intersection(*(_rel_to_univariate_set(a, var, universe, real) for a in expr.args))
    if isinstance(expr, s.Or):
        return s.Union(*(_rel_to_univariate_set(a, var, universe, real) for a in expr.args))
    if isinstance(expr, s.Equality):
        return s.solveset(expr.lhs - expr.rhs, var, domain=universe)
    if isinstance(expr, s.Unequality):
        return universe - s.solveset(expr.lhs - expr.rhs, var, domain=universe)
    if not real:
        return s.ConditionSet(var, expr, universe)
    try:
        return s.solve_univariate_inequality(expr, var, relational=False)
    except NotImplementedError:
        return s.ConditionSet(var, expr, universe)


def _intervals_to_set(intervals: list[tuple[s.Expr, s.Expr, bool, bool]]) -> Any:
    if not intervals:
        return s.EmptySet
    return s.Union(*(s.Interval(lo, hi, left_open=l_op, right_open=r_op) for lo, hi, l_op, r_op in intervals))


def _intervals_to_rel(var: s.Symbol, intervals: list[tuple[s.Expr, s.Expr, bool, bool]]) -> Any:
    if not intervals:
        return s.false
    clauses = []
    for lo, hi, l_op, r_op in intervals:
        parts = []
        if lo != -s.oo:
            parts.append(s.Lt(lo, var) if l_op else s.Le(lo, var))
        if hi != s.oo:
            parts.append(s.Lt(var, hi) if r_op else s.Le(var, hi))
        clauses.append(s.true if not parts else (parts[0] if len(parts) == 1 else s.And(*parts)))
    return clauses[0] if len(clauses) == 1 else s.Or(*clauses)


def _extract_conjunctive_eqs(rel_expr: Any) -> list[s.Expr] | None:
    if isinstance(rel_expr, s.Equality):
        return [rel_expr.lhs - rel_expr.rhs]
    if isinstance(rel_expr, s.And) and all(isinstance(a, s.Equality) for a in rel_expr.args):
        return [a.lhs - a.rhs for a in rel_expr.args]
    return None


def _solve_system_finite(eqs: list[s.Expr], syms: list[s.Symbol], conds: set[Any], real: bool) -> list[tuple[s.Expr, ...]] | None:
    try:
        sol = s.nonlinsolve(eqs, syms)
    except Exception:
        return None
    if not isinstance(sol, s.FiniteSet) or len(sol) > MAX_SOLUTIONS:
        return None
    out: list[tuple[s.Expr, ...]] = []
    for tup in sol:
        if len(tup) != len(syms) or any(getattr(v, "free_symbols", set()) for v in tup):
            return None
        if real and any(v.is_real is False for v in tup):
            continue
        point = dict(zip(syms, tup, strict=True))
        if any(c.subs(point) != s.true for c in conds):
            continue
        out.append(tuple(s.simplify(v) for v in tup))
    return out


def _eval_rel_at(expr: Any, conds: set[Any], point: dict[s.Symbol, s.Expr]) -> bool | None:
    if s.false in conds:
        return False
    for c in conds:
        v = c.subs(point)
        if v == s.false:
            return False
        if v != s.true:
            return None
    res = expr.subs(point)
    if res in (s.true, s.false):
        return bool(res)
    res_s = s.simplify(res)
    return True if res_s == s.true else (False if res_s == s.false else None)


def _atomic_ineqs_equivalent(a: Any, b: Any) -> bool:
    def _canon(atom: Any) -> tuple[str, s.Expr] | None:
        if isinstance(atom, s.StrictGreaterThan):
            return (">", s.simplify(atom.lhs - atom.rhs))
        if isinstance(atom, s.StrictLessThan):
            return (">", s.simplify(atom.rhs - atom.lhs))
        if isinstance(atom, s.GreaterThan):
            return (">=", s.simplify(atom.lhs - atom.rhs))
        if isinstance(atom, s.LessThan):
            return (">=", s.simplify(atom.rhs - atom.lhs))
        return None

    ca, cb = _canon(a), _canon(b)
    if ca is None or cb is None or ca[0] != cb[0]:
        return False
    if cb[1] == 0:
        return ca[1] == 0
    ratio = s.simplify(ca[1] / cb[1])
    return not ratio.free_symbols and ratio.is_positive is True


def _rel_structurally_equal(a: Any, b: Any) -> bool:
    if a == b or _atomic_ineqs_equivalent(a, b):
        return True
    if type(a) is type(b) and isinstance(a, (s.And, s.Or)) and len(a.args) == len(b.args):
        used = [False] * len(b.args)
        for xa in a.args:
            hit = False
            for j, xb in enumerate(b.args):
                if not used[j] and _rel_structurally_equal(xa, xb):
                    used[j] = True
                    hit = True
                    break
            if not hit:
                return False
        return True
    return False


def _probe_multivar_relations(rel_a: Any, ca: set[Any], rel_b: Any, cb: set[Any], all_syms: list[s.Symbol]) -> dict[str, Any]:
    points: list[dict[s.Symbol, s.Expr]] = [
        {sym: s.Rational((i * 3 + j * 5) % 13 - 6, 2) for j, sym in enumerate(all_syms)}
        for i in range(12)
    ]
    atoms = list(rel_a.atoms(Relational) | rel_b.atoms(Relational))
    for target in all_syms[:2]:
        others = [v for v in all_syms if v != target]
        for base_v in (s.Integer(0), s.Integer(1)):
            fixed = {v: base_v for v in others}
            for at in atoms[:6]:
                try:
                    sol = s.solveset((at.lhs - at.rhs).subs(fixed), target, domain=s.S.Reals)
                except Exception:
                    continue
                if isinstance(sol, s.FiniteSet):
                    for root in sorted(sol, key=str)[:2]:
                        if root.is_Rational:
                            points.append({**fixed, target: root})
    for pt_map in points:
        try:
            ha, hb = _eval_rel_at(rel_a, ca, pt_map), _eval_rel_at(rel_b, cb, pt_map)
        except Exception:
            continue
        if (ha is True and hb is False) or (ha is False and hb is True):
            return {"equivalent": False, "counterexample": {str(k): float(v) for k, v in pt_map.items()}}
    return {"equivalent": None}


def compare_math_items(
    item_a: tuple[str, Any],
    item_b: tuple[str, Any],
    real: bool,
    cmp_expr_fn: Any,
    cmp_eq_fn: Any,
    domain_set_fn: Any,
    pick_point_fn: Any,
    to_float_fn: Any,
    include_domain_witness: bool = False,
) -> dict[str, Any]:
    ka, va = item_a
    kb, vb = item_b
    if ka == "expr" and kb == "expr":
        return cmp_expr_fn(*va, *vb, real, include_domain_witness=include_domain_witness)
    if ka == "eq" and kb == "eq":
        return cmp_eq_fn(va, vb, real)
    if {ka, kb} <= {"expr", "expr_set"}:
        sa = s.FiniteSet(*va[0]) if ka == "expr_set" else s.FiniteSet(va[0])
        sb = s.FiniteSet(*vb[0]) if kb == "expr_set" else s.FiniteSet(vb[0])
        diff = s.SymmetricDifference(sa, sb)
        return {"equivalent": True if diff.is_empty is True else (False if diff.is_empty is False else None)}
    if "expr" in (ka, kb) or "expr_set" in (ka, kb):
        return {"equivalent": None, "error": "cannot compare equation with expression"}

    if ka == "eq":
        ka, va = "rel", (s.Eq(va[0], va[1]), va[2], va[3])
    if kb == "eq":
        kb, vb = "rel", (s.Eq(vb[0], vb[1]), vb[2], vb[3])
    universe = s.S.Reals if real else s.S.Complexes

    if ka == "interval" and kb == "interval":
        var_a, ivs_a, ca, syms_a = va
        var_b, ivs_b, cb, syms_b = vb
        if var_a is not None and var_b is not None and var_a != var_b:
            return {"equivalent": False}
        if not syms_a and not syms_b and not ca and not cb:
            sa, sb = _intervals_to_set(ivs_a), _intervals_to_set(ivs_b)
            diff = s.SymmetricDifference(sa, sb)
            return {"equivalent": True if (sa == sb or diff.is_empty is True) else (False if diff.is_empty is False else None)}
        v_bind = var_a or var_b or s.Symbol("_iv_x", real=True)
        ka, va = "rel", (_intervals_to_rel(v_bind, ivs_a), ca, syms_a | {v_bind})
        kb, vb = "rel", (_intervals_to_rel(v_bind, ivs_b), cb, syms_b | {v_bind})

    if ka == "interval" and kb == "rel":
        var_a, ivs_a, ca, syms_a = va
        rel_b, cb, syms_b = vb
        rem = syms_b - syms_a
        v_bind = var_a or (next(iter(rem)) if len(rem) == 1 else (next(iter(syms_b)) if len(syms_b) == 1 else None))
        if v_bind is None and not ivs_a:
            return compare_math_items(("rel", (s.false, ca, syms_b)), (kb, vb), real, cmp_expr_fn, cmp_eq_fn, domain_set_fn, pick_point_fn, to_float_fn)
        if v_bind is None:
            return {"equivalent": None}
        if not syms_a and len(syms_b) <= 1 and not ca:
            sa = _intervals_to_set(ivs_a)
            sb = s.Intersection(_rel_to_univariate_set(rel_b, v_bind, universe, real), domain_set_fn(cb, v_bind, real))
            if not sb.has(s.ConditionSet):
                diff = s.SymmetricDifference(sa, sb)
                if sa == sb or diff.is_empty is True:
                    return {"equivalent": True}
                if diff.is_empty is False:
                    pt = pick_point_fn(diff)
                    out: dict[str, Any] = {"equivalent": False}
                    if pt is not None and diff.contains(s.Rational(str(pt))) == s.true:
                        out["counterexample"] = {str(v_bind): pt}
                    return out
        ka, va = "rel", (_intervals_to_rel(v_bind, ivs_a), ca, syms_a | {v_bind})

    if kb == "interval" and ka == "rel":
        return compare_math_items((kb, vb), (ka, va), real, cmp_expr_fn, cmp_eq_fn, domain_set_fn, pick_point_fn, to_float_fn)

    rel_a, ca, syms_a = va
    rel_b, cb, syms_b = vb
    all_syms = sorted(syms_a | syms_b, key=str)
    if len(all_syms) > 8:
        raise ValueError("too many variables")
    if len(syms_a) == 1 and len(syms_b) == 1 and syms_a != syms_b:
        return {"equivalent": False}

    if len(all_syms) == 1:
        v = all_syms[0]
        sa = s.Intersection(_rel_to_univariate_set(rel_a, v, universe, real), domain_set_fn(ca, v, real))
        sb = s.Intersection(_rel_to_univariate_set(rel_b, v, universe, real), domain_set_fn(cb, v, real))
        if not sa.has(s.ConditionSet) and not sb.has(s.ConditionSet):
            diff = s.SymmetricDifference(sa, sb)
            if sa == sb or diff.is_empty is True:
                return {"equivalent": True}
            if diff.is_empty is False:
                out = {"equivalent": False}
                pt = pick_point_fn(diff)
                if pt is not None:
                    try:
                        if diff.contains(s.Rational(str(pt))) == s.true:
                            out["counterexample"] = {str(v): pt}
                    except Exception:
                        pass
                return out

    eqs_a, eqs_b = _extract_conjunctive_eqs(rel_a), _extract_conjunctive_eqs(rel_b)
    if eqs_a is not None and eqs_b is not None and len(all_syms) >= 2:
        sols_a = _solve_system_finite(eqs_a, all_syms, ca, real)
        sols_b = _solve_system_finite(eqs_b, all_syms, cb, real)
        if sols_a is not None and sols_b is not None:
            def _contains(pool: list[tuple[s.Expr, ...]], target: tuple[s.Expr, ...]) -> bool:
                return any(all(s.simplify(x - y) == 0 for x, y in zip(cand, target, strict=True)) for cand in pool)

            missing = [t for t in sols_a if not _contains(sols_b, t)] + [t for t in sols_b if not _contains(sols_a, t)]
            if not missing:
                return {"equivalent": True}
            out = {"equivalent": False}
            ce = {str(sym): to_float_fn(val) for sym, val in zip(all_syms, missing[0], strict=True)}
            if all(v is not None for v in ce.values()):
                out["counterexample"] = ce
            return out

    if ca == cb and _rel_structurally_equal(rel_a, rel_b):
        return {"equivalent": True}
    return _probe_multivar_relations(rel_a, ca, rel_b, cb, all_syms)
