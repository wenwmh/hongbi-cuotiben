"""AST-whitelisted restricted Python geometry construction interpreter.

Security model:
- NEVER calls exec(), eval(), or compile() on untrusted code.
- NEVER allows returning raw untrusted SVG strings (must produce Canvas or MultiPanel).
- Enforces hard bounds on source UTF-8 bytes, AST node count, AST depth, execution steps,
  loop iterations, recursion depth, exponentiation, integer bit length, finite floats,
  symmetric sequence multiplication/concatenation, and cumulative allocation budget.
- Forbids string `%` formatting (Mod is numeric-only).
"""

from __future__ import annotations

import ast
import math
import operator
from typing import Any

from diagram_sandbox import hb_draw

MAX_SOURCE_BYTES = 32_768
MAX_AST_NODES = 2000
MAX_AST_DEPTH = 30
MAX_EXEC_STEPS = 20_000
MAX_RECURSION_DEPTH = 16
MAX_COLLECTION_LEN = 500
MAX_ALLOC_UNITS = 50_000
MAX_EXPONENT = 64
MAX_INT_BITS = 128

_SAFE_MATH_ATTRS = frozenset({
    "pi", "e", "tau", "sqrt", "sin", "cos", "tan", "asin", "acos", "atan", "atan2",
    "radians", "degrees", "hypot", "fabs", "floor", "ceil", "pow", "exp", "log",
    "log10", "isfinite", "copysign",
})
_SAFE_HBDRAW_ATTRS = frozenset({
    "Canvas", "MultiPanel", "proj3d", "lerp", "midpoint", "rotate", "foot_of_perpendicular",
})
_SAFE_CANVAS_METHODS = frozenset({
    "point", "segment", "arrow", "ray", "line", "polygon", "circle", "arc",
    "plot_curve", "axes", "right_angle_mark", "angle_arc", "tick_marks",
    "parallel_arrows", "label_point", "text", "math_text", "to_svg",
})
_SAFE_MULTIPANEL_METHODS = frozenset({"add_panel", "to_svg"})
_ALLOWED_AST_TYPES = (
    ast.Module, ast.Assign, ast.AugAssign, ast.Expr, ast.For, ast.If,
    ast.FunctionDef, ast.Return, ast.Pass, ast.arguments, ast.arg,
    ast.Constant, ast.Name, ast.Tuple, ast.List, ast.Dict,
    ast.UnaryOp, ast.BinOp, ast.BoolOp, ast.Compare, ast.IfExp,
    ast.Subscript, ast.Slice, ast.Lambda, ast.Call, ast.keyword,
    ast.Attribute, ast.Load, ast.Store,
    ast.Add, ast.Sub, ast.Mult, ast.Div, ast.FloorDiv, ast.Mod, ast.Pow,
    ast.UAdd, ast.USub, ast.Not, ast.And, ast.Or,
    ast.Eq, ast.NotEq, ast.Lt, ast.LtE, ast.Gt, ast.GtE, ast.In, ast.NotIn,
)


class SandboxSecurityError(Exception):
    """Raised when untrusted geometry code violates the AST/runtime security policy."""


class _ReturnSignal(Exception):
    def __init__(self, value: Any) -> None:
        self.value = value


def _bounded_seq(ctor, seq=(), name: str = "seq"):
    out = ctor(seq)
    if len(out) > MAX_COLLECTION_LEN:
        raise SandboxSecurityError(f"{name} length exceeds {MAX_COLLECTION_LEN}")
    return out


def _safe_range(*args: Any) -> list[int]:
    r = range(*args)
    if len(r) > MAX_COLLECTION_LEN:
        raise SandboxSecurityError(f"range length exceeds {MAX_COLLECTION_LEN}")
    return list(r)


_SAFE_BUILTINS: dict[str, Any] = {
    "abs": abs, "min": min, "max": max, "round": round, "len": len, "range": _safe_range,
    "enumerate": lambda seq, start=0: _bounded_seq(list, enumerate(seq, start), "enumerate"),
    "zip": lambda *seqs: _bounded_seq(list, zip(*seqs), "zip"),
    "sum": sum, "int": int, "float": float, "bool": bool,
    "str": lambda v="": _bounded_seq(str, v, "str"),
    "list": lambda seq=(): _bounded_seq(list, seq, "list"),
    "tuple": lambda seq=(): _bounded_seq(tuple, seq, "tuple"),
}
_BIN_OPS = {
    ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul,
    ast.Div: operator.truediv, ast.FloorDiv: operator.floordiv,
    ast.Mod: operator.mod, ast.Pow: operator.pow,
}
_UNARY_OPS = {ast.UAdd: operator.pos, ast.USub: operator.neg, ast.Not: operator.not_}
_CMP_OPS = {
    ast.Eq: operator.eq, ast.NotEq: operator.ne, ast.Lt: operator.lt,
    ast.LtE: operator.le, ast.Gt: operator.gt, ast.GtE: operator.ge,
    ast.In: lambda a, b: a in b, ast.NotIn: lambda a, b: a not in b,
}


class _MathNamespace:
    """Read-only proxy exposing only safe math symbols."""


class _HbDrawNamespace:
    """Read-only proxy exposing only safe hb_draw symbols."""


_MATH_NS = _MathNamespace()
_HBDRAW_NS = _HbDrawNamespace()


def _check_ident(name: str) -> None:
    if not name or name.startswith("_") or "__" in name:
        raise SandboxSecurityError(f"Forbidden identifier: {name!r}")


def validate_ast(source: str) -> ast.Module:
    if not isinstance(source, str):
        raise SandboxSecurityError("Source must be a string")
    if len(source.encode("utf-8")) > MAX_SOURCE_BYTES:
        raise SandboxSecurityError(f"Source exceeds {MAX_SOURCE_BYTES} bytes")
    try:
        tree = ast.parse(source, mode="exec")
    except SyntaxError as exc:
        raise SandboxSecurityError(f"Syntax error: {exc.msg}") from exc

    node_count = 0

    def _walk(node: ast.AST, depth: int) -> None:
        nonlocal node_count
        node_count += 1
        if node_count > MAX_AST_NODES:
            raise SandboxSecurityError(f"AST node count exceeds {MAX_AST_NODES}")
        if depth > MAX_AST_DEPTH:
            raise SandboxSecurityError(f"AST depth exceeds {MAX_AST_DEPTH}")
        if not isinstance(node, _ALLOWED_AST_TYPES):
            raise SandboxSecurityError(f"Disallowed AST node: {type(node).__name__}")
        if isinstance(node, ast.Name):
            _check_ident(node.id)
        elif isinstance(node, ast.Attribute):
            _check_ident(node.attr)
        elif isinstance(node, ast.FunctionDef):
            _check_ident(node.name)
            if node.decorator_list:
                raise SandboxSecurityError("Decorators are forbidden")
            if node.args.vararg or node.args.kwarg or node.args.kwonlyargs:
                raise SandboxSecurityError("Varargs/kwargs are forbidden in helper functions")
        elif isinstance(node, ast.arg):
            _check_ident(node.arg)
        elif isinstance(node, ast.keyword):
            if node.arg is None:
                raise SandboxSecurityError("**kwargs unpacking is forbidden")
            _check_ident(node.arg)
        elif isinstance(node, ast.Call):
            if any(isinstance(a, ast.Starred) for a in node.args):
                raise SandboxSecurityError("*args unpacking is forbidden")
        elif isinstance(node, ast.Constant):
            if not isinstance(node.value, (int, float, str, bool, type(None))):
                raise SandboxSecurityError(f"Disallowed constant type: {type(node.value).__name__}")
        for child in ast.iter_child_nodes(node):
            _walk(child, depth + 1)

    _walk(tree, 0)
    return tree


class _UserFunc:
    def __init__(
        self, params: list[str], defaults: list[Any], body: list[ast.stmt] | ast.expr,
        interp: _Interpreter, is_lambda: bool,
    ) -> None:
        self.params, self.defaults, self.body = params, defaults, body
        self.interp, self.is_lambda = interp, is_lambda

    def __call__(self, *args: Any, **kwargs: Any) -> Any:
        return self.interp._call_user_func(self, args, kwargs)


class _Interpreter:
    def __init__(self) -> None:
        self.steps = 0
        self.depth = 0
        self.alloc_units = 0
        self.globals: dict[str, Any] = {
            "math": _MATH_NS, "hb_draw": _HBDRAW_NS,
            "Canvas": hb_draw.Canvas, "MultiPanel": hb_draw.MultiPanel,
            "proj3d": hb_draw.proj3d, "lerp": hb_draw.lerp,
            "midpoint": hb_draw.midpoint, "rotate": hb_draw.rotate,
            "foot_of_perpendicular": hb_draw.foot_of_perpendicular,
            "pi": math.pi, "sqrt": math.sqrt, "sin": math.sin, "cos": math.cos,
            "tan": math.tan, "radians": math.radians, "degrees": math.degrees,
            "hypot": math.hypot, **_SAFE_BUILTINS,
        }

    def _tick(self) -> None:
        self.steps += 1
        if self.steps > MAX_EXEC_STEPS:
            raise SandboxSecurityError(f"Execution step limit exceeded ({MAX_EXEC_STEPS})")

    def _check_value(self, val: Any) -> Any:
        if isinstance(val, bool):
            return val
        if isinstance(val, int) and val.bit_length() > MAX_INT_BITS:
            raise SandboxSecurityError(f"Integer exceeds {MAX_INT_BITS}-bit bound")
        if isinstance(val, float) and not math.isfinite(val):
            raise SandboxSecurityError("Non-finite float result")
        if isinstance(val, (str, list, tuple, dict)):
            n = len(val)
            if n > MAX_COLLECTION_LEN:
                raise SandboxSecurityError(f"Collection/string length exceeds {MAX_COLLECTION_LEN}")
            self.alloc_units += n
            if self.alloc_units > MAX_ALLOC_UNITS:
                raise SandboxSecurityError(f"Cumulative allocation budget exceeded ({MAX_ALLOC_UNITS})")
        return val

    def run(self, tree: ast.Module) -> str:
        self._exec_block(tree.body, self.globals)
        # P0-02: Never accept arbitrary raw `svg` strings; must produce trusted Canvas/MultiPanel.
        for key in ("diagram", "canvas", "fig", "mp", "panel", "c"):
            obj = self.globals.get(key)
            if isinstance(obj, (hb_draw.Canvas, hb_draw.MultiPanel)):
                return obj.to_svg()
        for obj in reversed(list(self.globals.values())):
            if isinstance(obj, (hb_draw.Canvas, hb_draw.MultiPanel)):
                return obj.to_svg()
        raise SandboxSecurityError("Script must produce a Canvas or MultiPanel object")

    def _exec_block(self, stmts: list[ast.stmt], env: dict[str, Any]) -> None:
        for stmt in stmts:
            self._tick()
            self._exec_stmt(stmt, env)

    def _assign_target(self, target: ast.AST, value: Any, env: dict[str, Any]) -> None:
        if isinstance(target, ast.Name):
            _check_ident(target.id)
            env[target.id] = value
        elif isinstance(target, (ast.Tuple, ast.List)):
            if not isinstance(value, (tuple, list)) or len(value) != len(target.elts):
                raise SandboxSecurityError("Unpacking length mismatch")
            for t_el, v_el in zip(target.elts, value):
                self._assign_target(t_el, v_el, env)
        else:
            raise SandboxSecurityError(f"Disallowed assignment target: {type(target).__name__}")

    def _exec_stmt(self, stmt: ast.stmt, env: dict[str, Any]) -> None:
        if isinstance(stmt, ast.Pass):
            return
        if isinstance(stmt, ast.Expr):
            self._eval(stmt.value, env)
            return
        if isinstance(stmt, ast.Assign):
            val = self._eval(stmt.value, env)
            for tgt in stmt.targets:
                self._assign_target(tgt, val, env)
            return
        if isinstance(stmt, ast.AugAssign):
            if not isinstance(stmt.target, ast.Name):
                raise SandboxSecurityError("AugAssign only allowed on simple variables")
            cur = self._eval(ast.Name(id=stmt.target.id, ctx=ast.Load()), env)
            env[stmt.target.id] = self._apply_binop(stmt.op, cur, self._eval(stmt.value, env))
            return
        if isinstance(stmt, ast.If):
            self._exec_block(stmt.body if bool(self._eval(stmt.test, env)) else stmt.orelse, env)
            return
        if isinstance(stmt, ast.For):
            iterable = self._eval(stmt.iter, env)
            if not isinstance(iterable, (list, tuple)):
                raise SandboxSecurityError("For loop iterable must be list or tuple (use range())")
            if len(iterable) > MAX_COLLECTION_LEN:
                raise SandboxSecurityError(f"Loop iterable exceeds {MAX_COLLECTION_LEN} items")
            for item in iterable:
                self._tick()
                self._assign_target(stmt.target, item, env)
                self._exec_block(stmt.body, env)
            return
        if isinstance(stmt, ast.FunctionDef):
            params = [a.arg for a in stmt.args.args]
            defaults = [self._eval(d, env) for d in stmt.args.defaults]
            env[stmt.name] = _UserFunc(params, defaults, stmt.body, self, is_lambda=False)
            return
        if isinstance(stmt, ast.Return):
            raise _ReturnSignal(self._eval(stmt.value, env) if stmt.value is not None else None)
        raise SandboxSecurityError(f"Unsupported statement: {type(stmt).__name__}")

    def _call_user_func(self, fn: _UserFunc, args: tuple[Any, ...], kwargs: dict[str, Any]) -> Any:
        if self.depth >= MAX_RECURSION_DEPTH:
            raise SandboxSecurityError(f"Recursion depth exceeds {MAX_RECURSION_DEPTH}")
        self.depth += 1
        try:
            local_env = dict(self.globals)
            n_req = len(fn.params) - len(fn.defaults)
            for i, p in enumerate(fn.params):
                if i < len(args):
                    local_env[p] = args[i]
                elif p in kwargs:
                    local_env[p] = kwargs[p]
                elif i >= n_req:
                    local_env[p] = fn.defaults[i - n_req]
                else:
                    raise SandboxSecurityError(f"Missing argument {p!r}")
            if fn.is_lambda:
                return self._eval(fn.body, local_env)  # type: ignore[arg-type]
            try:
                self._exec_block(fn.body, local_env)  # type: ignore[arg-type]
            except _ReturnSignal as ret:
                return ret.value
            return None
        finally:
            self.depth -= 1

    def _apply_binop(self, op: ast.operator, left: Any, right: Any) -> Any:
        if isinstance(op, ast.Mod):
            if not (isinstance(left, (int, float)) and not isinstance(left, bool) and isinstance(right, (int, float)) and not isinstance(right, bool)):
                raise SandboxSecurityError("Modulo operator is only allowed on numbers (string % formatting forbidden)")
        if isinstance(op, ast.Pow):
            if isinstance(right, (int, float)) and abs(right) > MAX_EXPONENT:
                raise SandboxSecurityError(f"Exponent exceeds safe bound ({MAX_EXPONENT})")
            if isinstance(left, (int, float)) and abs(left) > 1e6:
                raise SandboxSecurityError("Power base out of safe bounds")
        if isinstance(op, ast.Mult):
            if isinstance(left, (str, list, tuple)) and isinstance(right, int):
                if right < 0 or len(left) * right > MAX_COLLECTION_LEN:
                    raise SandboxSecurityError("Sequence repetition too large")
            elif isinstance(right, (str, list, tuple)) and isinstance(left, int):
                if left < 0 or len(right) * left > MAX_COLLECTION_LEN:
                    raise SandboxSecurityError("Sequence repetition too large")
        if isinstance(op, ast.Add) and isinstance(left, (str, list, tuple)) and isinstance(right, (str, list, tuple)):
            if len(left) + len(right) > MAX_COLLECTION_LEN:
                raise SandboxSecurityError("Sequence concatenation exceeds safe bound")
        fn = _BIN_OPS.get(type(op))
        if fn is None:
            raise SandboxSecurityError(f"Disallowed binary operator: {type(op).__name__}")
        return self._check_value(fn(left, right))

    def _eval(self, node: ast.AST, env: dict[str, Any]) -> Any:
        self._tick()
        if isinstance(node, ast.Constant):
            return self._check_value(node.value)
        if isinstance(node, ast.Name):
            if node.id in env:
                return env[node.id]
            if node.id in self.globals:
                return self.globals[node.id]
            raise SandboxSecurityError(f"Undefined name: {node.id!r}")
        if isinstance(node, (ast.Tuple, ast.List)):
            if len(node.elts) > MAX_COLLECTION_LEN:
                raise SandboxSecurityError("Sequence literal too large")
            vals = [self._eval(e, env) for e in node.elts]
            return self._check_value(tuple(vals) if isinstance(node, ast.Tuple) else vals)
        if isinstance(node, ast.Dict):
            if len(node.keys) > MAX_COLLECTION_LEN:
                raise SandboxSecurityError("Dict too large")
            return self._check_value({self._eval(k, env): self._eval(v, env) for k, v in zip(node.keys, node.values) if k is not None})
        if isinstance(node, ast.UnaryOp):
            fn = _UNARY_OPS.get(type(node.op))
            if fn is None:
                raise SandboxSecurityError(f"Disallowed unary operator: {type(node.op).__name__}")
            return self._check_value(fn(self._eval(node.operand, env)))
        if isinstance(node, ast.BinOp):
            return self._apply_binop(node.op, self._eval(node.left, env), self._eval(node.right, env))
        if isinstance(node, ast.BoolOp):
            is_and = isinstance(node.op, ast.And)
            res: Any = is_and
            for v in node.values:
                res = self._eval(v, env)
                if (not res) if is_and else bool(res):
                    return res
            return res
        if isinstance(node, ast.Compare):
            left = self._eval(node.left, env)
            for op, comp in zip(node.ops, node.comparators):
                right = self._eval(comp, env)
                if not _CMP_OPS[type(op)](left, right):
                    return False
                left = right
            return True
        if isinstance(node, ast.IfExp):
            return self._eval(node.body, env) if self._eval(node.test, env) else self._eval(node.orelse, env)
        if isinstance(node, ast.Subscript):
            obj = self._eval(node.value, env)
            if not isinstance(obj, (list, tuple, dict, str)):
                raise SandboxSecurityError(f"Subscript disallowed on {type(obj).__name__}")
            if isinstance(node.slice, ast.Slice):
                lo = self._eval(node.slice.lower, env) if node.slice.lower else None
                hi = self._eval(node.slice.upper, env) if node.slice.upper else None
                st = self._eval(node.slice.step, env) if node.slice.step else None
                return self._check_value(obj[lo:hi:st])
            return self._check_value(obj[self._eval(node.slice, env)])
        if isinstance(node, ast.Lambda):
            params = [a.arg for a in node.args.args]
            defaults = [self._eval(d, env) for d in node.args.defaults]
            return _UserFunc(params, defaults, node.body, self, is_lambda=True)
        if isinstance(node, ast.Attribute):
            return self._eval_attr(self._eval(node.value, env), node.attr)
        if isinstance(node, ast.Call):
            return self._eval_call(node, env)
        raise SandboxSecurityError(f"Unsupported expression: {type(node).__name__}")

    def _eval_attr(self, obj: Any, attr: str) -> Any:
        _check_ident(attr)
        if obj is _MATH_NS:
            if attr not in _SAFE_MATH_ATTRS:
                raise SandboxSecurityError(f"Disallowed math attribute: {attr}")
            return getattr(math, attr)
        if obj is _HBDRAW_NS:
            if attr not in _SAFE_HBDRAW_ATTRS:
                raise SandboxSecurityError(f"Disallowed hb_draw attribute: {attr}")
            return getattr(hb_draw, attr)
        if isinstance(obj, hb_draw.Canvas):
            if attr not in _SAFE_CANVAS_METHODS:
                raise SandboxSecurityError(f"Disallowed Canvas attribute: {attr}")
            return getattr(obj, attr)
        if isinstance(obj, hb_draw.MultiPanel):
            if attr not in _SAFE_MULTIPANEL_METHODS:
                raise SandboxSecurityError(f"Disallowed MultiPanel attribute: {attr}")
            return getattr(obj, attr)
        raise SandboxSecurityError(f"Attribute access forbidden on {type(obj).__name__}")

    def _eval_call(self, node: ast.Call, env: dict[str, Any]) -> Any:
        fn = self._eval(node.func, env)
        args = tuple(self._eval(a, env) for a in node.args)
        kwargs = {kw.arg: self._eval(kw.value, env) for kw in node.keywords if kw.arg is not None}
        if isinstance(fn, _UserFunc):
            return self._check_value(fn(*args, **kwargs))
        if fn in _SAFE_BUILTINS.values() or fn in (
            hb_draw.Canvas, hb_draw.MultiPanel, hb_draw.proj3d, hb_draw.lerp,
            hb_draw.midpoint, hb_draw.rotate, hb_draw.foot_of_perpendicular,
        ):
            return self._check_value(fn(*args, **kwargs))
        if getattr(fn, "__module__", "") == "math" and getattr(fn, "__name__", "") in _SAFE_MATH_ATTRS:
            return self._check_value(fn(*args, **kwargs))
        if hasattr(fn, "__self__") and isinstance(fn.__self__, (hb_draw.Canvas, hb_draw.MultiPanel)):
            return self._check_value(fn(*args, **kwargs))
        raise SandboxSecurityError(f"Disallowed call target: {fn!r}")


def execute_geometry_script(source: str) -> str:
    """Validate and interpret restricted geometry script, returning raw SVG."""
    tree = validate_ast(source)
    return _Interpreter().run(tree)
