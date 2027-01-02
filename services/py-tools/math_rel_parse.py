"""Parser for intervals, inequalities, systems of equations, cases, and multi-root ± notation."""

from __future__ import annotations

import re
from typing import Any

import sympy as s

_EMPTY_SET_RE = re.compile(r"^(?:\\varnothing|\\emptyset|∅|无解|EmptySet|\\\{\\\}|\{\})\Z")
_IN_PREFIX_RE = re.compile(r"^([A-Za-z](?:_(?:\{[A-Za-z0-9]+\}|[A-Za-z0-9]+))?)\s*(?:\\in\b|∈)\s*(.+)\Z")
_CASES_RE = re.compile(
    r"^(?:\\left\s*\\\{\s*)?\\begin\{cases\}(.*?)\\end\{cases\}(?:\s*\\right\s*\.)?\Z",
    re.DOTALL,
)
_ROOT_INDEX_RE = re.compile(r"^([A-Za-z])_\{?(\d+)\}?\Z")
_UNSUPPORTED_REL_RE = re.compile(r":=|[≈≡]|\\(?:approx|equiv)\b")
_PM_RE = re.compile(r"\\(?:pm|mp)\b|[±∓]")
_REL_TOKEN_RE = re.compile(
    r"\\(?:leqslant|leq|le|geqslant|geq|ge|neq|ne|lt|gt)\b|<=|>=|!=|==|[<>≤≥≠=]"
)
_OR_SPLIT_RE = re.compile(r"(?:\\text\{\s*(?:或|or)\s*\}|\\lor\b|\s+or\s+|\s*或\s*)")
_AND_SPLIT_RE = re.compile(r"(?:\\text\{\s*(?:且|and)\s*\}|\\land\b|\s+and\s+|\s*且\s*)")


def _split_top_level(text: str, sep_chars: str) -> list[str]:
    parts: list[str] = []
    dp = db = dc = 0
    start = 0
    for idx, ch in enumerate(text):
        if ch == "(":
            dp += 1
        elif ch == ")" and dp > 0:
            dp -= 1
        elif ch == "[":
            db += 1
        elif ch == "]" and db > 0:
            db -= 1
        elif ch == "{":
            dc += 1
        elif ch == "}" and dc > 0:
            dc -= 1
        elif dp == db == dc == 0 and ch in sep_chars:
            parts.append(text[start:idx].strip())
            start = idx + 1
    parts.append(text[start:].strip())
    return parts


def _parse_endpoint(raw: str, parse_fn: Any, analyse_fn: Any) -> tuple[s.Expr, set[Any], set[s.Symbol]]:
    compact = re.sub(r"\s+", "", raw)
    if compact in (r"+\infty", r"\infty", "+oo", "oo", "+∞", "∞"):
        return s.oo, set(), set()
    if compact in (r"-\infty", "-oo", "-∞"):
        return -s.oo, set(), set()
    return analyse_fn(parse_fn(raw.strip()))


def _try_parse_interval_union(
    text: str, parse_fn: Any, analyse_fn: Any
) -> tuple[s.Symbol | None, list[tuple[s.Expr, s.Expr, bool, bool]], set[Any], set[s.Symbol]] | None:
    t = re.sub(r"\\(?:left|right|big|Big)\b", "", text).strip()
    var_sym: s.Symbol | None = None
    m_in = _IN_PREFIX_RE.fullmatch(t)
    if m_in:
        v_expr, _, _ = analyse_fn(parse_fn(m_in.group(1)))
        if not isinstance(v_expr, s.Symbol):
            return None
        var_sym = v_expr
        t = m_in.group(2).strip()
    if _EMPTY_SET_RE.fullmatch(t):
        return var_sym, [], set(), set()
    pieces = [p.strip() for p in re.split(r"\\cup\b|∪", t) if p.strip()]
    if not pieces or len(pieces) > 8:
        return None
    intervals: list[tuple[s.Expr, s.Expr, bool, bool]] = []
    conds: set[Any] = set()
    syms: set[s.Symbol] = set()
    for p in pieces:
        if len(p) < 5 or p[0] not in "([" or p[-1] not in ")]":
            return None
        left_open, right_open = p[0] == "(", p[-1] == ")"
        bounds = _split_top_level(p[1:-1].strip(), ",")
        if len(bounds) != 2 or not bounds[0] or not bounds[1]:
            return None
        lo, lc, ls = _parse_endpoint(bounds[0], parse_fn, analyse_fn)
        hi, hc, hs = _parse_endpoint(bounds[1], parse_fn, analyse_fn)
        if left_open and right_open and lo.is_number and hi.is_number and lo != -s.oo and hi != s.oo:
            if (lo >= hi) == s.true:
                return None
        intervals.append((lo, hi, left_open, right_open))
        conds |= lc | hc
        syms |= ls | hs
    return var_sym, intervals, conds, syms


def _expand_pm(text: str) -> list[str]:
    if not _PM_RE.search(text):
        return [text]
    plus_branch = re.sub(r"\\pm\b|±", "+", re.sub(r"\\mp\b|∓", "-", text))
    minus_branch = re.sub(r"\\pm\b|±", "-", re.sub(r"\\mp\b|∓", "+", text))
    return [plus_branch, minus_branch]


def _rel_op_cls(tok: str) -> Any:
    return {
        "=": s.Eq, "==": s.Eq, "!=": s.Ne, "≠": s.Ne, r"\ne": s.Ne, r"\neq": s.Ne,
        "<": s.Lt, r"\lt": s.Lt, ">": s.Gt, r"\gt": s.Gt,
        "<=": s.Le, "≤": s.Le, r"\le": s.Le, r"\leq": s.Le, r"\leqslant": s.Le,
        ">=": s.Ge, "≥": s.Ge, r"\ge": s.Ge, r"\geq": s.Ge, r"\geqslant": s.Ge,
    }[tok]


def _parse_atomic_relation(clause: str, parse_fn: Any, analyse_fn: Any) -> tuple[Any, set[Any], set[s.Symbol]]:
    branches = _expand_pm(clause)
    if len(branches) > 1:
        rels, conds, syms = [], set(), set()
        for br in branches:
            r, c, sy = _parse_atomic_relation(br, parse_fn, analyse_fn)
            rels.append(r)
            conds |= c
            syms |= sy
        return s.Or(*rels), conds, syms
    matches = list(_REL_TOKEN_RE.finditer(clause))
    if not matches:
        raise ValueError("missing relation operator")
    exprs_raw, ops, pos = [], [], 0
    for m in matches:
        exprs_raw.append(clause[pos:m.start()].strip())
        ops.append(_rel_op_cls(m.group(0)))
        pos = m.end()
    exprs_raw.append(clause[pos:].strip())
    if any(not part for part in exprs_raw):
        raise ValueError("incomplete relation")
    vals, conds, syms = [], set(), set()
    for part in exprs_raw:
        v, c, sy = analyse_fn(parse_fn(part))
        vals.append(v)
        conds |= c
        syms |= sy
    built = [op(vals[i], vals[i + 1]) for i, op in enumerate(ops)]
    return built[0] if len(built) == 1 else s.And(*built), conds, syms


def _parse_logic_clause(clause: str, parse_fn: Any, analyse_fn: Any) -> tuple[Any, set[Any], set[s.Symbol]]:
    c_str = clause.strip()
    if _AND_SPLIT_RE.search(c_str):
        parts = [p.strip() for p in _AND_SPLIT_RE.split(c_str) if p.strip()]
        rels, conds, syms = [], set(), set()
        for p in parts:
            r, c, sy = _parse_atomic_relation(p, parse_fn, analyse_fn)
            rels.append(r)
            conds |= c
            syms |= sy
        return s.And(*rels), conds, syms
    return _parse_atomic_relation(c_str, parse_fn, analyse_fn)


def _try_parse_indexed_roots(parts: list[str], parse_fn: Any, analyse_fn: Any) -> tuple[Any, set[Any], set[s.Symbol]] | None:
    if len(parts) < 2:
        return None
    base_name: str | None = None
    seen_indices: set[str] = set()
    rhs_vals, conds, syms = [], set(), set()
    for part in parts:
        if "=" not in part or len(list(_REL_TOKEN_RE.finditer(part))) != 1:
            return None
        lhs_s, rhs_s = (x.strip() for x in part.split("=", 1))
        m = _ROOT_INDEX_RE.fullmatch(lhs_s)
        if not m or (base_name is not None and base_name != m.group(1)):
            return None
        base_name = m.group(1)
        seen_indices.add(m.group(2))
        rv, rc, rsyms = analyse_fn(parse_fn(rhs_s))
        if any(_ROOT_INDEX_RE.fullmatch(sym.name) for sym in rsyms):
            return None
        rhs_vals.append(rv)
        conds |= rc
        syms |= rsyms
    if base_name is None or len(seen_indices) < 2:
        return None
    base_sym, _, base_syms = analyse_fn(parse_fn(base_name))
    syms |= base_syms
    return s.Or(*(s.Eq(base_sym, rv) for rv in rhs_vals)), conds, syms


def parse_math_item(text: str, parse_fn: Any, analyse_fn: Any) -> tuple[str, Any]:
    t = text.strip()
    if not t:
        raise ValueError("empty input")
    if _UNSUPPORTED_REL_RE.search(t):
        raise ValueError("unsupported approximate relation")
    if _EMPTY_SET_RE.fullmatch(t):
        return ("interval", (None, [], set(), set()))
    iv = _try_parse_interval_union(t, parse_fn, analyse_fn)
    if iv is not None:
        return ("interval", iv)

    m_cases = _CASES_RE.fullmatch(t)
    if m_cases:
        rows = [r.strip().rstrip(",;，；").strip() for r in re.split(r"\\\\|\\cr\b", m_cases.group(1)) if r.strip()]
        if not rows or len(rows) > 12:
            raise ValueError("invalid cases block")
        rels, conds, syms = [], set(), set()
        for row in rows:
            r, c, sy = _parse_logic_clause(row, parse_fn, analyse_fn)
            rels.append(r)
            conds |= c
            syms |= sy
        return ("rel", (s.And(*rels), conds, syms))

    if _OR_SPLIT_RE.search(t):
        clauses = [c.strip() for c in _OR_SPLIT_RE.split(t) if c.strip()]
        rels, conds, syms = [], set(), set()
        for cl in clauses:
            r, c, sy = _parse_logic_clause(cl, parse_fn, analyse_fn)
            rels.append(r)
            conds |= c
            syms |= sy
        return ("rel", (s.Or(*rels), conds, syms))

    if _AND_SPLIT_RE.search(t):
        return ("rel", _parse_logic_clause(t, parse_fn, analyse_fn))

    comma_parts = [p for p in _split_top_level(re.sub(r"\\[,; ]", " ", t), ",;，；") if p]
    if len(comma_parts) >= 2 and all(_REL_TOKEN_RE.search(p) for p in comma_parts):
        indexed = _try_parse_indexed_roots(comma_parts, parse_fn, analyse_fn)
        if indexed is not None:
            return ("rel", indexed)
        rels, conds, syms = [], set(), set()
        for cl in comma_parts:
            r, c, sy = _parse_atomic_relation(cl, parse_fn, analyse_fn)
            rels.append(r)
            conds |= c
            syms |= sy
        return ("rel", (s.And(*rels), conds, syms))

    if _REL_TOKEN_RE.search(t):
        matches = list(_REL_TOKEN_RE.finditer(t))
        if len(matches) == 1 and matches[0].group(0) in ("=", "==") and not _PM_RE.search(t):
            lhs_s, rhs_s = t[:matches[0].start()].strip(), t[matches[0].end():].strip()
            lv, lc, ls = analyse_fn(parse_fn(lhs_s))
            rv, rc, rs = analyse_fn(parse_fn(rhs_s))
            return ("eq", (lv, rv, lc | rc, ls | rs))
        return ("rel", _parse_atomic_relation(t, parse_fn, analyse_fn))

    if _PM_RE.search(t):
        vals, conds, syms = [], set(), set()
        for br in _expand_pm(t):
            v, c, sy = analyse_fn(parse_fn(br))
            vals.append(v)
            conds |= c
            syms |= sy
        return ("expr_set", (vals, conds, syms))

    return ("expr", analyse_fn(parse_fn(t)))


def format_math_item(item: tuple[str, Any]) -> str:
    kind, val = item
    if kind == "expr":
        return str(val[0])[:2000]
    if kind == "expr_set":
        return str(s.FiniteSet(*val[0]))[:2000]
    if kind == "eq":
        return str(s.Eq(val[0], val[1]))[:2000]
    if kind == "interval":
        ivs = val[1]
        if not ivs:
            return "EmptySet"
        return str(s.Union(*(s.Interval(lo, hi, left_open=lo_o, right_open=hi_o) for lo, hi, lo_o, hi_o in ivs)))[:2000]
    if kind == "rel":
        return str(val[0])[:2000]
    return ""
