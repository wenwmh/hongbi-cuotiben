"""Pure exact rational statistics/combinatorics and SI unit normalization for math_worker."""

from __future__ import annotations

from functools import cmp_to_key
import re
from typing import Any

import sympy as s

MAX_CONTAINER_LEN = 32
MAX_COMB_N = 500
MAX_FACTORIAL_N = 200

# Dimension tuple order: (L, M, T, I, Theta, Angle)
_DIM_LABELS = ("L", "M", "T", "I", "Theta", "Angle")
_ZERO_DIM = (0, 0, 0, 0, 0, 0)

# Unit table: token -> (exact SI multiplier, dimension vector)
_UNIT_ATOMS: dict[str, tuple[s.Expr, tuple[int, ...]]] = {
    # Length (L)
    "km": (s.Integer(1000), (1, 0, 0, 0, 0, 0)),
    "m": (s.Integer(1), (1, 0, 0, 0, 0, 0)),
    "dm": (s.Rational(1, 10), (1, 0, 0, 0, 0, 0)),
    "cm": (s.Rational(1, 100), (1, 0, 0, 0, 0, 0)),
    "mm": (s.Rational(1, 1000), (1, 0, 0, 0, 0, 0)),
    "um": (s.Rational(1, 10**6), (1, 0, 0, 0, 0, 0)),
    "μm": (s.Rational(1, 10**6), (1, 0, 0, 0, 0, 0)),
    "nm": (s.Rational(1, 10**9), (1, 0, 0, 0, 0, 0)),
    # Area / Volume shortcuts
    "ha": (s.Integer(10**4), (2, 0, 0, 0, 0, 0)),
    "L": (s.Rational(1, 1000), (3, 0, 0, 0, 0, 0)),
    "mL": (s.Rational(1, 10**6), (3, 0, 0, 0, 0, 0)),
    "ml": (s.Rational(1, 10**6), (3, 0, 0, 0, 0, 0)),
    # Mass (M)
    "t": (s.Integer(1000), (0, 1, 0, 0, 0, 0)),
    "kg": (s.Integer(1), (0, 1, 0, 0, 0, 0)),
    "g": (s.Rational(1, 1000), (0, 1, 0, 0, 0, 0)),
    "mg": (s.Rational(1, 10**6), (0, 1, 0, 0, 0, 0)),
    # Time (T)
    "h": (s.Integer(3600), (0, 0, 1, 0, 0, 0)),
    "min": (s.Integer(60), (0, 0, 1, 0, 0, 0)),
    "s": (s.Integer(1), (0, 0, 1, 0, 0, 0)),
    "ms": (s.Rational(1, 1000), (0, 0, 1, 0, 0, 0)),
    # Current (I)
    "kA": (s.Integer(1000), (0, 0, 0, 1, 0, 0)),
    "A": (s.Integer(1), (0, 0, 0, 1, 0, 0)),
    "mA": (s.Rational(1, 1000), (0, 0, 0, 1, 0, 0)),
    "uA": (s.Rational(1, 10**6), (0, 0, 0, 1, 0, 0)),
    "μA": (s.Rational(1, 10**6), (0, 0, 0, 1, 0, 0)),
    # Force (M L T^-2)
    "kN": (s.Integer(1000), (1, 1, -2, 0, 0, 0)),
    "N": (s.Integer(1), (1, 1, -2, 0, 0, 0)),
    # Energy / Work (M L^2 T^-2)
    "MJ": (s.Integer(10**6), (2, 1, -2, 0, 0, 0)),
    "kJ": (s.Integer(1000), (2, 1, -2, 0, 0, 0)),
    "J": (s.Integer(1), (2, 1, -2, 0, 0, 0)),
    "kWh": (s.Integer(3_600_000), (2, 1, -2, 0, 0, 0)),
    # Power (M L^2 T^-3)
    "MW": (s.Integer(10**6), (2, 1, -3, 0, 0, 0)),
    "kW": (s.Integer(1000), (2, 1, -3, 0, 0, 0)),
    "W": (s.Integer(1), (2, 1, -3, 0, 0, 0)),
    "mW": (s.Rational(1, 1000), (2, 1, -3, 0, 0, 0)),
    # Pressure (M L^-1 T^-2)
    "MPa": (s.Integer(10**6), (-1, 1, -2, 0, 0, 0)),
    "kPa": (s.Integer(1000), (-1, 1, -2, 0, 0, 0)),
    "Pa": (s.Integer(1), (-1, 1, -2, 0, 0, 0)),
    # Voltage (M L^2 T^-3 I^-1)
    "kV": (s.Integer(1000), (2, 1, -3, -1, 0, 0)),
    "V": (s.Integer(1), (2, 1, -3, -1, 0, 0)),
    "mV": (s.Rational(1, 1000), (2, 1, -3, -1, 0, 0)),
    # Resistance (M L^2 T^-3 I^-2)
    "MΩ": (s.Integer(10**6), (2, 1, -3, -2, 0, 0)),
    "kΩ": (s.Integer(1000), (2, 1, -3, -2, 0, 0)),
    "Ω": (s.Integer(1), (2, 1, -3, -2, 0, 0)),
    "ohm": (s.Integer(1), (2, 1, -3, -2, 0, 0)),
    # Charge / Frequency
    "C": (s.Integer(1), (0, 0, 1, 1, 0, 0)),
    "MHz": (s.Integer(10**6), (0, 0, -1, 0, 0, 0)),
    "kHz": (s.Integer(1000), (0, 0, -1, 0, 0, 0)),
    "Hz": (s.Integer(1), (0, 0, -1, 0, 0, 0)),
    # Temperature & Angle
    "℃": (s.Integer(1), (0, 0, 0, 0, 1, 0)),
    "°": (s.pi / s.Integer(180), (0, 0, 0, 0, 0, 1)),
    "deg": (s.pi / s.Integer(180), (0, 0, 0, 0, 0, 1)),
    "rad": (s.Integer(1), (0, 0, 0, 0, 0, 1)),
}

_UNIT_SORTED_TOKENS = sorted(_UNIT_ATOMS.keys(), key=len, reverse=True)
_UNIT_TOKEN_ALT = "|".join(re.escape(tok) for tok in _UNIT_SORTED_TOKENS)
_UNIT_ATOM_RE = re.compile(rf"({_UNIT_TOKEN_ALT})(?:\^\{{?([+-]?\d+)\}}?)?")
_TEXT_WRAP_RE = re.compile(r"\\(?:text|mathrm|operatorname)\{([^{}]+)\}")
_LATEX_UNIT_SPACE_RE = re.compile(r"\\(?:,|;|!|quad|qquad| )")
_PERCENT_SUFFIX_RE = re.compile(r"(?:\s|\\[,; ])*(?:\\%|%)\s*\Z")
_TRAILING_FRAC_UNIT_RE = re.compile(r"\\frac\{([^{}]+)\}\{([^{}]+)\}\s*\Z")


def _extract_stat_sequence(args: tuple[Any, ...]) -> list[s.Expr]:
    if len(args) == 1 and isinstance(args[0], (list, tuple, s.FiniteSet)):
        raw = list(args[0])
    else:
        raw = list(args)
    if not 1 <= len(raw) <= MAX_CONTAINER_LEN:
        raise ValueError("statistical sequence must contain 1..32 elements")
    vals: list[s.Expr] = []
    for item in raw:
        val = s.Integer(item) if type(item) is int else item
        if not isinstance(val, s.Expr) or val.has(s.zoo, s.nan, s.oo, -s.oo):
            raise ValueError("statistical functions require finite scalar expressions")
        vals.append(val)
    return vals


def _cmp_exact_real(a: s.Expr, b: s.Expr) -> int:
    diff = s.simplify(a - b)
    if diff == 0:
        return 0
    if diff.is_positive is True:
        return 1
    if diff.is_negative is True:
        return -1
    ev = diff.evalf(30)
    if ev.is_real is not True:
        raise ValueError("non-real value in ordered statistic")
    return 1 if ev > 0 else (-1 if ev < 0 else 0)


def stat_mean(*args: Any) -> s.Expr:
    vals = _extract_stat_sequence(args)
    return s.simplify(sum(vals, s.Integer(0)) / s.Integer(len(vals)))


def stat_median(*args: Any) -> s.Expr:
    vals = _extract_stat_sequence(args)
    for v in vals:
        if not v.is_number or v.is_real is not True:
            raise ValueError("median requires real numeric values")
    ordered = sorted(vals, key=cmp_to_key(_cmp_exact_real))
    mid = len(ordered) // 2
    if len(ordered) % 2 == 1:
        return ordered[mid]
    return s.simplify((ordered[mid - 1] + ordered[mid]) / s.Integer(2))


def stat_variance(*args: Any) -> s.Expr:
    vals = _extract_stat_sequence(args)
    avg = stat_mean(vals)
    return s.simplify(sum((v - avg) ** 2 for v in vals) / s.Integer(len(vals)))


def stat_stdev(*args: Any) -> s.Expr:
    return s.simplify(s.sqrt(stat_variance(*args)))


def _require_int_in_range(val: Any, lo: int, hi: int, label: str) -> int:
    if isinstance(val, bool):
        raise ValueError(f"{label} must be an integer")
    if isinstance(val, int):
        iv = val
    elif isinstance(val, s.Integer):
        iv = int(val)
    else:
        raise ValueError(f"{label} must be an integer")
    if not lo <= iv <= hi:
        raise ValueError(f"{label} out of allowed range [{lo}, {hi}]")
    return iv


def safe_factorial(n: Any) -> s.Expr:
    if isinstance(n, (int, s.Integer)) and not isinstance(n, bool):
        return s.factorial(_require_int_in_range(n, 0, MAX_FACTORIAL_N, "factorial"))
    if isinstance(n, s.Expr) and n.is_number:
        raise ValueError("factorial requires a small non-negative integer")
    return s.factorial(n)


def safe_binomial(n: Any, k: Any) -> s.Expr:
    if isinstance(n, (int, s.Integer)) and not isinstance(n, bool):
        _require_int_in_range(n, -MAX_COMB_N, MAX_COMB_N, "binomial n")
    if isinstance(k, (int, s.Integer)) and not isinstance(k, bool):
        _require_int_in_range(k, -MAX_COMB_N, MAX_COMB_N, "binomial k")
    return s.binomial(n, k)


def stat_comb(n: Any, k: Any) -> s.Expr:
    ni = _require_int_in_range(n, 0, MAX_COMB_N, "comb n")
    ki = _require_int_in_range(k, 0, MAX_COMB_N, "comb k")
    if ki > ni:
        return s.Integer(0)
    return s.binomial(ni, ki)


def stat_perm(n: Any, k: Any = None) -> s.Expr:
    ni = _require_int_in_range(n, 0, MAX_COMB_N, "perm n")
    ki = ni if k is None else _require_int_in_range(k, 0, MAX_COMB_N, "perm k")
    if ki > ni:
        return s.Integer(0)
    return s.ff(ni, ki)


def _scale_dim(dim: tuple[int, ...], power: int) -> tuple[int, ...]:
    return tuple(d * power for d in dim)


def _add_dim(a: tuple[int, ...], b: tuple[int, ...]) -> tuple[int, ...]:
    return tuple(x + y for x, y in zip(a, b, strict=True))


def format_dim(dim: tuple[int, ...]) -> str:
    if dim == _ZERO_DIM:
        return "dimensionless"
    parts = []
    for label, exp in zip(_DIM_LABELS, dim, strict=True):
        if exp == 1:
            parts.append(label)
        elif exp != 0:
            parts.append(f"{label}^{exp}")
    return "*".join(parts)


def _clean_unit_surface(raw: str) -> tuple[str, bool]:
    had_explicit = bool(
        re.search(r"\\(?:text|mathrm|operatorname|Omega|circ)\b|[Ω℃°]", raw)
    )
    cleaned = raw.replace(r"\Omega", "Ω").replace(r"\mu", "μ")
    cleaned = cleaned.replace(r"^\circ\text{C}", "℃").replace(r"^\circ C", "℃")
    cleaned = re.sub(r"\^\{\\circ\}|\^\\circ", "°", cleaned)
    cleaned = cleaned.replace(r"\cdot", "*").replace("·", "*").replace("×", "*")
    cleaned = _LATEX_UNIT_SPACE_RE.sub(" ", cleaned)
    cleaned = _TEXT_WRAP_RE.sub(r"\1", cleaned)
    cleaned = re.sub(r"\s*\^\s*", "^", cleaned)
    return cleaned.strip(), had_explicit


def _parse_unit_expr(unit_raw: str, excluded_vars: set[str]) -> tuple[s.Expr, tuple[int, ...], bool] | None:
    cleaned, had_explicit = _clean_unit_surface(unit_raw)
    if not cleaned:
        return None
    # Split numerator / denominator by at most one '/'
    slash_parts = cleaned.split("/")
    if len(slash_parts) > 2:
        return None
    factor = s.Integer(1)
    dim = _ZERO_DIM
    atom_count = 0
    has_multi_char = False

    for side_idx, part in enumerate(slash_parts):
        sign = 1 if side_idx == 0 else -1
        tokens = [tok for tok in re.split(r"[\s*]+", part.strip()) if tok]
        if not tokens:
            return None
        for tok in tokens:
            pos = 0
            while pos < len(tok):
                m = _UNIT_ATOM_RE.match(tok, pos)
                if not m:
                    return None
                unit_sym, exp_str = m.group(1), m.group(2)
                if unit_sym in excluded_vars:
                    return None
                exp = int(exp_str) if exp_str is not None else 1
                if exp == 0 or abs(exp) > 4:
                    return None
                u_factor, u_dim = _UNIT_ATOMS[unit_sym]
                net_exp = sign * exp
                factor = factor * (u_factor ** net_exp)
                dim = _add_dim(dim, _scale_dim(u_dim, net_exp))
                atom_count += 1
                if len(unit_sym) > 1 or unit_sym in ("Ω", "℃", "°") or exp != 1:
                    has_multi_char = True
                pos = m.end()

    is_compound = atom_count > 1 or len(slash_parts) == 2 or has_multi_char or had_explicit
    return factor, dim, is_compound


def _split_value_and_unit(text: str, excluded_vars: set[str]) -> tuple[str, s.Expr, tuple[int, ...], bool] | None:
    # 1. Percentage suffix (dimensionless factor 1/100)
    m_pct = _PERCENT_SUFFIX_RE.search(text)
    if m_pct:
        num_str = text[:m_pct.start()].strip()
        if num_str:
            return num_str, s.Rational(1, 100), _ZERO_DIM, True

    # 2. Trailing \frac{unit_num}{unit_den}
    m_frac = _TRAILING_FRAC_UNIT_RE.search(text)
    if m_frac:
        num_str = text[:m_frac.start()].strip()
        parsed_u = _parse_unit_expr(f"{m_frac.group(1)}/{m_frac.group(2)}", excluded_vars)
        if num_str and parsed_u is not None:
            return num_str, parsed_u[0], parsed_u[1], True

    # 3. Try splitting from candidate boundary points (space, \, , \text, \mathrm, or numeric-to-unit transition)
    boundaries: list[tuple[int, int, bool]] = []
    for m in re.finditer(r"(?:\s+|\\[,;! ]+|\\quad|\\qquad)", text):
        boundaries.append((m.start(), m.end(), True))
    for m in re.finditer(r"\\(?:text|mathrm|operatorname)\{|\\Omega|\^\{\\circ\}|\^\\circ|[°℃Ω]", text):
        boundaries.append((m.start(), m.start(), True))
    for m in re.finditer(r"(?<=[0-9})\]])(?=[A-Za-zμ])", text):
        boundaries.append((m.start(), m.start(), False))

    seen: set[tuple[int, int]] = set()
    # Prefer earliest split that yields a valid unit suffix and valid numeric prefix.
    for left_end, right_start, spaced_or_explicit in sorted(boundaries, key=lambda item: item[0]):
        if (left_end, right_start) in seen or left_end == 0:
            continue
        seen.add((left_end, right_start))
        num_str = text[:left_end].strip()
        unit_str = text[right_start:].strip()
        if not num_str or not unit_str:
            continue
        parsed_u = _parse_unit_expr(unit_str, excluded_vars)
        if parsed_u is None:
            continue
        u_factor, u_dim, is_compound = parsed_u
        strong = spaced_or_explicit or is_compound
        return num_str, u_factor, u_dim, strong
    return None


def parse_physical_quantity(
    text: str,
    excluded_vars: set[str],
    parse_fn: Any,
    analyse_fn: Any,
) -> dict[str, Any] | None:
    split = _split_value_and_unit(text, excluded_vars)
    if split is None:
        return None
    num_str, u_factor, u_dim, strong = split
    try:
        val, conds, syms = analyse_fn(parse_fn(num_str))
    except Exception:
        return None
    if syms or s.false in conds or val.has(s.zoo, s.nan, s.oo, -s.oo):
        return None
    return {
        "si_value": s.simplify(val * u_factor),
        "dim": u_dim,
        "strong": strong,
        "num_str": num_str,
    }


def try_compare_units(
    a_text: str,
    b_text: str,
    variables: list[str] | None,
    parse_fn: Any,
    analyse_fn: Any,
) -> dict[str, Any] | None:
    excluded = set(variables or [])
    qa = parse_physical_quantity(a_text, excluded, parse_fn, analyse_fn)
    qb = parse_physical_quantity(b_text, excluded, parse_fn, analyse_fn)
    if qa is None and qb is None:
        return None

    def pure_const(txt: str) -> dict[str, Any] | None:
        try:
            val, conds, syms = analyse_fn(parse_fn(txt))
        except Exception:
            return None
        if syms or s.false in conds or val.has(s.zoo, s.nan, s.oo, -s.oo):
            return None
        return {"si_value": s.simplify(val), "dim": _ZERO_DIM, "strong": False}

    if qa is None:
        if not qb["strong"]:
            return None
        qa = pure_const(a_text)
        if qa is None:
            return None
    elif qb is None:
        if not qa["strong"]:
            return None
        qb = pure_const(b_text)
        if qb is None:
            return None
    elif not (qa["strong"] or qb["strong"]):
        return None

    simp_a = f"{qa['si_value']} [{format_dim(qa['dim'])}]"
    simp_b = f"{qb['si_value']} [{format_dim(qb['dim'])}]"
    if qa["dim"] != qb["dim"]:
        return {
            "equivalent": False,
            "reason": f"incompatible physical dimensions ({format_dim(qa['dim'])} vs {format_dim(qb['dim'])})",
            "simplified_student": simp_a[:2000],
            "simplified_reference": simp_b[:2000],
        }
    delta = s.simplify(qa["si_value"] - qb["si_value"])
    if delta == 0:
        return {
            "equivalent": True,
            "simplified_student": simp_a[:2000],
            "simplified_reference": simp_b[:2000],
        }
    if delta.is_zero is False:
        return {
            "equivalent": False,
            "reason": f"unit values differ after SI normalization ({qa['si_value']} vs {qb['si_value']})",
            "simplified_student": simp_a[:2000],
            "simplified_reference": simp_b[:2000],
        }
    return {
        "equivalent": None,
        "simplified_student": simp_a[:2000],
        "simplified_reference": simp_b[:2000],
    }
