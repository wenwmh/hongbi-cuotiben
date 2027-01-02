"""Controlled AST extensions and decorated symbol normalization for math_worker."""

from __future__ import annotations

import ast
import math
import operator
import re
from typing import Any

import sympy as s

from math_units_stats import (
    safe_binomial,
    safe_factorial,
    stat_comb,
    stat_mean,
    stat_median,
    stat_perm,
    stat_stdev,
    stat_variance,
)

MAX_CONTAINER_LEN = 32
NAME = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,23}\Z")
EXACT_NUM_RE = re.compile(r"^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?\Z")
OPERATORS = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
    ast.Pow: operator.pow,
    ast.Mod: operator.mod,
}
SAFE_SYMBOL_BOOL_KWARGS = frozenset({
    "real", "positive", "negative", "nonnegative", "nonpositive",
    "integer", "nonzero", "even", "odd",
})
SAFE_INTERVAL_BOOL_KWARGS = frozenset({"left_open", "right_open"})

_UNSUPPORTED_DECOR_RE = re.compile(r"\\(?:hat|vec|tilde|dot|ddot|underline)\b")


def normalize_decorated_symbols(text: str) -> tuple[str, set[str]]:
    """Safely normalize \\bar{x} / \\overline{x} -> x_bar and A' / A^{\\prime} -> A_prime."""
    if _UNSUPPORTED_DECOR_RE.search(text):
        raise ValueError("unsupported decorated symbol notation")
    auto_syms: set[str] = set()

    def _sub_bar(m: re.Match[str]) -> str:
        sym = f"{m.group(1)}_bar"
        auto_syms.add(sym)
        return sym

    def _sub_prime(m: re.Match[str]) -> str:
        sym = f"{m.group(1)}_prime"
        auto_syms.add(sym)
        return sym

    out = re.sub(r"\\(?:bar|overline)\{\s*([A-Za-z])\s*\}", _sub_bar, text)
    out = re.sub(r"\\bar\s+([A-Za-z])(?![A-Za-z0-9_])", _sub_bar, out)
    out = re.sub(
        r"(?<![\\A-Za-z])([A-Za-z])(?:\^\{\\prime\}|\^\\prime|['’′])(?!['’′])",
        _sub_prime,
        out,
    )
    if any(ch in out for ch in ("'", "’", "′")) or re.search(r"\\(?:prime|bar|overline)\b", out):
        raise ValueError("unsupported prime or decorated symbol notation")
    return out, auto_syms


def _flatten_and_list(items: Any) -> list[Any]:
    out: list[Any] = []
    stack = list(items) if isinstance(items, (list, tuple)) else [items]
    while stack:
        cur = stack.pop(0)
        if isinstance(cur, s.And):
            stack = list(cur.args) + stack
        else:
            out.append(cur)
        if len(out) > MAX_CONTAINER_LEN:
            raise ValueError("too many inequalities")
    return out


def safe_reduce_inequalities(ineqs: Any, *args: Any) -> Any:
    return s.reduce_inequalities(_flatten_and_list(ineqs), *args)


def safe_solve_univariate_inequality(expr: Any, gen: Any, relational: bool = True) -> Any:
    if isinstance(expr, s.And):
        parts = [safe_solve_univariate_inequality(a, gen, relational=relational) for a in expr.args]
        return s.And(*parts) if relational else s.Intersection(*parts)
    if isinstance(expr, s.Or):
        parts = [safe_solve_univariate_inequality(a, gen, relational=relational) for a in expr.args]
        return s.Or(*parts) if relational else s.Union(*parts)
    return s.solve_univariate_inequality(expr, gen, relational=relational)


def safe_solveset(expr: Any, symbol: Any = None, domain: Any = s.S.Complexes) -> Any:
    if domain not in (s.S.Reals, s.S.Complexes):
        raise ValueError("unsupported solveset domain")
    return s.solveset(expr, symbol, domain=domain)


def safe_set_op(fn: Any) -> Any:
    def _wrapped(*args: Any) -> Any:
        if len(args) > MAX_CONTAINER_LEN:
            raise ValueError("set operation exceeds item limit")
        return fn(*args)

    return _wrapped


def _compare_pair(op: ast.cmpop, a: Any, b: Any) -> Any:
    if isinstance(op, ast.Eq):
        if isinstance(a, (list, tuple, dict, set)) or isinstance(b, (list, tuple, dict, set)):
            return s.S.true if a == b else s.S.false
        return s.Eq(a, b)
    if isinstance(op, ast.NotEq):
        if isinstance(a, (list, tuple, dict, set)) or isinstance(b, (list, tuple, dict, set)):
            return s.S.true if a != b else s.S.false
        return s.Ne(a, b)
    if isinstance(op, ast.Lt):
        return s.Lt(a, b)
    if isinstance(op, ast.LtE):
        return s.Le(a, b)
    if isinstance(op, ast.Gt):
        return s.Gt(a, b)
    if isinstance(op, ast.GtE):
        return s.Ge(a, b)
    raise ValueError("unsupported comparison operator")


def eval_ast_compare(node: ast.Compare, env: dict[str, Any], source: str | None, eval_fn: Any) -> Any:
    if not node.ops or len(node.ops) > 8:
        raise ValueError("comparison chain out of bounds")
    left = eval_fn(node.left, env, source)
    parts = []
    for op, comp_node in zip(node.ops, node.comparators, strict=True):
        right = eval_fn(comp_node, env, source)
        parts.append(_compare_pair(op, left, right))
        left = right
    return parts[0] if len(parts) == 1 else s.And(*parts)


def eval_ast_subscript(
    node: ast.Subscript,
    env: dict[str, Any],
    source: str | None,
    eval_fn: Any,
    name_re: re.Pattern[str],
) -> Any:
    container = eval_fn(node.value, env, source)
    idx_node = node.slice
    if isinstance(idx_node, ast.Slice):
        raise ValueError("slice subscript is not allowed")
    if isinstance(container, (tuple, list, s.Tuple, s.FiniteSet)):
        if not (isinstance(idx_node, ast.Constant) and type(idx_node.value) is int):
            raise ValueError("sequence subscript must be a small integer constant")
        idx = idx_node.value
        if not -MAX_CONTAINER_LEN <= idx < MAX_CONTAINER_LEN:
            raise ValueError("subscript index out of bounds")
        if isinstance(container, s.FiniteSet):
            if len(container) > MAX_CONTAINER_LEN:
                raise ValueError("FiniteSet too large to index")
            return sorted(container, key=str)[idx]
        return container[idx]
    if isinstance(container, dict):
        if isinstance(idx_node, ast.Constant) and isinstance(idx_node.value, str):
            key = idx_node.value
            if key.startswith("_") or not name_re.fullmatch(key):
                raise ValueError("invalid dict subscript key")
            if key in container:
                return container[key]
            for dk, dv in container.items():
                if isinstance(dk, s.Symbol) and dk.name == key:
                    return dv
            raise KeyError(key)
        if isinstance(idx_node, ast.Name) and idx_node.id in env:
            sym = env[idx_node.id]
            if isinstance(sym, s.Symbol) and not sym.name.startswith("_"):
                return container[sym]
        raise ValueError("invalid dict subscript key")
    raise ValueError("subscript only allowed on tuple, list, dict, or FiniteSet")


def eval_ast_call(
    node: ast.Call,
    env: dict[str, Any],
    source: str | None,
    eval_fn: Any,
    functions: dict[str, Any],
    name_re: re.Pattern[str],
) -> Any:
    if not isinstance(node.func, ast.Name) or len(node.args) > MAX_CONTAINER_LEN:
        raise ValueError("unsupported call expression")
    fname = node.func.id
    if any(kw.arg is None for kw in node.keywords):
        raise ValueError("star-kwargs not allowed")

    if fname == "Symbol":
        if len(node.args) != 1 or not isinstance(node.args[0], ast.Constant):
            raise ValueError("invalid Symbol call")
        sname = node.args[0].value
        if not isinstance(sname, str) or not name_re.fullmatch(sname):
            raise ValueError("invalid Symbol name")
        kwargs: dict[str, bool] = {}
        for kw in node.keywords:
            if kw.arg not in SAFE_SYMBOL_BOOL_KWARGS:
                raise ValueError("disallowed Symbol assumption keyword")
            if not (isinstance(kw.value, ast.Constant) and type(kw.value.value) is bool):
                raise ValueError("Symbol assumption must be a bool constant")
            kwargs[kw.arg] = kw.value.value
        return s.Symbol(sname, **kwargs)

    if fname == "Interval":
        kwargs_iv: dict[str, bool] = {}
        for kw in node.keywords:
            if kw.arg not in SAFE_INTERVAL_BOOL_KWARGS:
                raise ValueError("disallowed Interval keyword")
            if not (isinstance(kw.value, ast.Constant) and type(kw.value.value) is bool):
                raise ValueError("Interval keyword must be a bool constant")
            kwargs_iv[kw.arg] = kw.value.value
        return s.Interval(*(eval_fn(a, env, source) for a in node.args), **kwargs_iv)

    if fname == "solveset":
        kwargs_ss: dict[str, Any] = {}
        for kw in node.keywords:
            if kw.arg != "domain":
                raise ValueError("disallowed solveset keyword")
            kwargs_ss["domain"] = eval_fn(kw.value, env, source)
        return safe_solveset(*(eval_fn(a, env, source) for a in node.args), **kwargs_ss)

    if fname == "solve_univariate_inequality":
        kwargs_ui: dict[str, Any] = {}
        for kw in node.keywords:
            if kw.arg != "relational" or not (isinstance(kw.value, ast.Constant) and type(kw.value.value) is bool):
                raise ValueError("disallowed solve_univariate_inequality keyword")
            kwargs_ui["relational"] = kw.value.value
        return safe_solve_univariate_inequality(*(eval_fn(a, env, source) for a in node.args), **kwargs_ui)

    if fname == "solve":
        kwargs_sv: dict[str, Any] = {}
        for kw in node.keywords:
            if kw.arg != "dict" or not (isinstance(kw.value, ast.Constant) and type(kw.value.value) is bool):
                raise ValueError("disallowed solve keyword")
            kwargs_sv["dict"] = kw.value.value
        return s.solve(*(eval_fn(a, env, source) for a in node.args), **kwargs_sv)

    if node.keywords or fname not in functions:
        raise ValueError("expression is not in the mathematical AST allowlist")
    return functions[fname](*(eval_fn(a, env, source) for a in node.args))


FUNCTIONS: dict[str, Any] = {
    k: getattr(s, k)
    for k in (
        "sqrt", "sin", "cos", "tan", "asin", "acos", "atan", "exp", "log", "Abs", "Rational", "Integer",
        "simplify", "expand", "factor", "solve", "Eq", "diff", "integrate", "N", "gcd",
        "Lt", "Le", "Gt", "Ge", "Ne", "And", "Or", "Not", "Interval", "linsolve", "nonlinsolve",
        "Max", "Min", "Piecewise", "floor", "ceiling", "Mod",
    )
}
FUNCTIONS.update({
    "FiniteSet": safe_set_op(s.FiniteSet),
    "Union": safe_set_op(s.Union),
    "Intersection": safe_set_op(s.Intersection),
    "solveset": safe_solveset,
    "reduce_inequalities": safe_reduce_inequalities,
    "solve_univariate_inequality": safe_solve_univariate_inequality,
    "factorial": safe_factorial,
    "binomial": safe_binomial,
    "mean": stat_mean,
    "median": stat_median,
    "variance": stat_variance,
    "stdev": stat_stdev,
    "comb": stat_comb,
    "perm": stat_perm,
})


def exact_number(node: ast.Constant, source: str | None) -> s.Expr:
    if type(node.value) is int:
        if abs(node.value) > 10**12:
            raise ValueError("integer out of range")
        return s.Integer(node.value)
    if type(node.value) is float:
        if not math.isfinite(node.value) or abs(node.value) > 10**12:
            raise ValueError("float out of range")
        raw = ast.get_source_segment(source, node) if isinstance(source, str) else None
        if raw is None:
            raise ValueError("cannot recover exact decimal literal")
        cleaned = raw.strip().replace("_", "")
        if len(cleaned) > 64 or not EXACT_NUM_RE.fullmatch(cleaned):
            raise ValueError("invalid or oversized decimal literal")
        exp_match = re.search(r"[eE]([+-]?\d+)\Z", cleaned)
        if exp_match and abs(int(exp_match.group(1))) > 300:
            raise ValueError("exponent out of range")
        return s.Rational(cleaned)
    raise ValueError("unsupported numeric constant")


def expression(node: ast.AST, env: dict[str, Any], source: str | None = None) -> Any:
    if isinstance(node, ast.Constant) and type(node.value) is bool:
        return s.S.true if node.value else s.S.false
    if isinstance(node, ast.Constant) and type(node.value) in (int, float):
        return exact_number(node, source)
    if isinstance(node, ast.Name) and node.id in env:
        return env[node.id]
    if isinstance(node, ast.List) and len(node.elts) <= MAX_CONTAINER_LEN:
        return [expression(e, env, source) for e in node.elts]
    if isinstance(node, ast.Tuple) and len(node.elts) <= MAX_CONTAINER_LEN:
        return tuple(expression(e, env, source) for e in node.elts)
    if isinstance(node, ast.UnaryOp) and type(node.op) in (ast.UAdd, ast.USub, ast.Not):
        x = expression(node.operand, env, source)
        if isinstance(node.op, ast.Not):
            return s.Not(x)
        return x if isinstance(node.op, ast.UAdd) else -x
    if isinstance(node, ast.BoolOp) and type(node.op) in (ast.And, ast.Or) and len(node.values) <= MAX_CONTAINER_LEN:
        op_fn = s.And if isinstance(node.op, ast.And) else s.Or
        return op_fn(*(expression(v, env, source) for v in node.values))
    if isinstance(node, ast.Compare):
        return eval_ast_compare(node, env, source, expression)
    if isinstance(node, ast.Subscript):
        return eval_ast_subscript(node, env, source, expression, NAME)
    if isinstance(node, ast.BinOp) and type(node.op) in OPERATORS:
        a, b = expression(node.left, env, source), expression(node.right, env, source)
        if isinstance(node.op, ast.Pow) and getattr(b, "is_number", False) and abs(b) > 300:
            raise ValueError("exponent out of range")
        return OPERATORS[type(node.op)](a, b)
    if isinstance(node, ast.Call):
        return eval_ast_call(node, env, source, expression, FUNCTIONS, NAME)
    raise ValueError("expression is not in the mathematical AST allowlist")


def tree(text: str, mode: str) -> ast.AST:
    if len(text) > 8000:
        raise ValueError("input too large")
    result = ast.parse(text, mode=mode)
    if sum(1 for _ in ast.walk(result)) > 350:
        raise ValueError("expression too complex")
    return result


def run_script(text: str) -> dict[str, Any]:
    env: dict[str, Any] = {
        "pi": s.pi, "E": s.E, "I": s.I,
        "Reals": s.S.Reals, "EmptySet": s.S.EmptySet, "oo": s.oo,
    }
    output: list[str] = []
    values: dict[str, str] = {}
    for statement in tree(text, "exec").body:  # type: ignore[attr-defined]
        if isinstance(statement, ast.Assign) and len(statement.targets) == 1:
            tgt = statement.targets[0]
            if isinstance(tgt, ast.Name) and NAME.fullmatch(tgt.id):
                env[tgt.id] = expression(statement.value, env, text)
                values[tgt.id] = str(env[tgt.id])[:1000]
            elif (
                isinstance(tgt, (ast.Tuple, ast.List))
                and 1 <= len(tgt.elts) <= 8
                and all(isinstance(e, ast.Name) and NAME.fullmatch(e.id) for e in tgt.elts)
            ):
                rhs = expression(statement.value, env, text)
                if not isinstance(rhs, (tuple, list, s.Tuple)) or len(rhs) != len(tgt.elts):
                    raise ValueError("invalid unpacking assignment")
                for e, v in zip(tgt.elts, rhs, strict=True):
                    env[e.id] = v
                    values[e.id] = str(v)[:1000]
            else:
                raise ValueError("statement is not in the mathematical AST allowlist")
        elif (
            isinstance(statement, ast.Expr)
            and isinstance(statement.value, ast.Call)
            and isinstance(statement.value.func, ast.Name)
            and statement.value.func.id == "print"
            and not statement.value.keywords
        ):
            parts: list[str] = []
            for arg in statement.value.args:
                if isinstance(arg, ast.Constant) and isinstance(arg.value, str) and len(arg.value) <= 64:
                    parts.append(arg.value)
                else:
                    parts.append(str(expression(arg, env, text))[:1000])
            output.append(" ".join(parts))
        elif isinstance(statement, ast.Expr):
            values["result"] = str(expression(statement.value, env, text))[:1000]
        else:
            raise ValueError("statement is not in the mathematical AST allowlist")
    return {"stdout": "\n".join(output)[:8000], "values": values}
