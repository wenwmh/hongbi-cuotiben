# Run in an isolated, resource-limited child. AST is interpreted, never compiled or eval'ed.
import ast
import json
import math
import operator
import re
import resource
import sys

resource.setrlimit(resource.RLIMIT_CPU, (3, 3))
resource.setrlimit(resource.RLIMIT_AS, (256 * 1024**2, 256 * 1024**2))
resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
resource.setrlimit(resource.RLIMIT_NOFILE, (32, 32))
sys.dont_write_bytecode = True
# Prevent SymPy from opportunistically loading NumPy/OpenBLAS inside the memory-capped math sandbox.
sys.modules['numpy'] = None
import sympy as s
from sympy.parsing.latex import parse_latex

FUNCTIONS = {k: getattr(s, k) for k in (
    'sqrt', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'exp', 'log', 'Abs', 'Rational', 'Integer',
    'simplify', 'expand', 'factor', 'solve', 'Eq', 'diff', 'integrate', 'N', 'gcd',
)}
OPERATORS = {ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul,
             ast.Div: operator.truediv, ast.Pow: operator.pow, ast.Mod: operator.mod}
NAME = re.compile(r'[A-Za-z][A-Za-z0-9_]{0,23}\Z')
RELATION_RE = re.compile(r'<=|>=|!=|==|:=|[<>≤≥≠≈≡±∓]|\\(?:leq?|leqslant|geq?|geqslant|neq?|lt|gt|approx|equiv|pm|mp)\b')
MATH_IPC_BYTES = 96_000
_SIMPLE_SUBSCRIPT_RE = re.compile(r'^([A-Za-z][A-Za-z0-9]*)_\{([A-Za-z0-9]+)\}\Z')
_SIMPLE_AST_SUBSCRIPT_RE = re.compile(r'^[A-Za-z]_(?:[0-9]+|[A-Za-z])\Z')
_GREEK_SYMBOLS = frozenset({
    'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota', 'kappa', 'mu', 'nu', 'xi', 'omicron', 'rho', 'sigma', 'tau',
    'upsilon', 'phi', 'chi', 'psi', 'omega', 'Gamma', 'Delta', 'Theta', 'Lambda', 'Xi', 'Pi', 'Sigma', 'Upsilon', 'Phi', 'Psi', 'Omega',
})
_EXACT_NUM_RE = re.compile(r'^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?\Z')
_LATEX_TOKEN_RE = re.compile(r'\\[A-Za-z]+|[A-Za-z](?:[A-Za-z0-9]|_(?:\{[A-Za-z0-9]+\}|[A-Za-z0-9]+))*')


def _exact_number(node, source):
    if type(node.value) is int:
        if abs(node.value) > 10**12:
            raise ValueError('integer out of range')
        return s.Integer(node.value)
    if type(node.value) is float:
        if not math.isfinite(node.value) or abs(node.value) > 10**12:
            raise ValueError('float out of range')
        raw = ast.get_source_segment(source, node) if isinstance(source, str) else None
        if raw is None:
            raise ValueError('cannot recover exact decimal literal')
        cleaned = raw.strip().replace('_', '')
        if len(cleaned) > 64 or not _EXACT_NUM_RE.fullmatch(cleaned):
            raise ValueError('invalid or oversized decimal literal')
        exp_match = re.search(r'[eE]([+-]?\d+)\Z', cleaned)
        if exp_match and abs(int(exp_match.group(1))) > 300:
            raise ValueError('exponent out of range')
        return s.Rational(cleaned)
    raise ValueError('unsupported numeric constant')


def expression(node, env, source=None):
    if isinstance(node, ast.Constant) and type(node.value) in (int, float):
        return _exact_number(node, source)
    if isinstance(node, ast.Name) and node.id in env:
        return env[node.id]
    if isinstance(node, ast.UnaryOp) and type(node.op) in (ast.UAdd, ast.USub):
        x = expression(node.operand, env, source)
        return x if isinstance(node.op, ast.UAdd) else -x
    if isinstance(node, ast.BinOp) and type(node.op) in OPERATORS:
        a, b = expression(node.left, env, source), expression(node.right, env, source)
        if isinstance(node.op, ast.Pow) and getattr(b, 'is_number', False) and abs(b) > 300:
            raise ValueError('exponent out of range')
        return OPERATORS[type(node.op)](a, b)
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and not node.keywords and len(node.args) <= 4:
        if node.func.id == 'Symbol' and len(node.args) == 1 and isinstance(node.args[0], ast.Constant):
            name = node.args[0].value
            if isinstance(name, str) and NAME.fullmatch(name):
                return s.Symbol(name)
        if node.func.id in FUNCTIONS:
            return FUNCTIONS[node.func.id](*(expression(arg, env, source) for arg in node.args))
    raise ValueError('expression is not in the mathematical AST allowlist')


def tree(text, mode):
    if len(text) > 8000:
        raise ValueError('input too large')
    result = ast.parse(text, mode=mode)
    if sum(1 for _ in ast.walk(result)) > 350:
        raise ValueError('expression too complex')
    return result


def script(text):
    env = {'pi': s.pi, 'E': s.E, 'I': s.I}
    output = []
    values = {}
    for statement in tree(text, 'exec').body:
        if (isinstance(statement, ast.Assign) and len(statement.targets) == 1
                and isinstance(statement.targets[0], ast.Name) and NAME.fullmatch(statement.targets[0].id)):
            name = statement.targets[0].id
            env[name] = expression(statement.value, env, text)
            values[name] = str(env[name])[:1000]
        elif isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Call) and isinstance(statement.value.func, ast.Name) and statement.value.func.id == 'print' and not statement.value.keywords:
            output.append(' '.join(str(expression(arg, env, text))[:1000] for arg in statement.value.args))
        elif isinstance(statement, ast.Expr):
            values['result'] = str(expression(statement.value, env, text))[:1000]
        else:
            raise ValueError('statement is not in the mathematical AST allowlist')
    return {'stdout': '\n'.join(output)[:8000], 'values': values}


def _normalize_math_text(text):
    t = text.strip()
    if len(t) >= 4 and ((t.startswith(r'\(') and t.endswith(r'\)')) or (t.startswith(r'\[') and t.endswith(r'\]'))):
        t = t[2:-2].strip()
    return t.strip('$').strip().replace('−', '-')


def _make_math_context(real, variables, raw_texts):
    env = {'pi': s.pi, 'E': s.E, 'I': s.I}
    declared = set()

    def symbol(name):
        return s.Symbol(name, real=True) if real else s.Symbol(name)

    for name in variables or []:
        if not isinstance(name, str) or not NAME.fullmatch(name):
            raise ValueError('invalid variable')
        env[name] = symbol(name)
        declared.add(name)

    # Initialise ANTLR before using SymPy's unevaluated construction context.
    if any('\\' in t or '{' in t for t in raw_texts):
        parse_latex('1', strict=True)

    # ANTLR's converter interprets a literal x between two constant atoms as
    # multiplication, and splits multi-character variables like v0/x1/ab/ab_1.
    # Replace protected variables with pure-letter internal aliases while parsing,
    # and restore canonical names during the unevaluated tree walk.
    alias = 'hongbixsymbol'
    var_alias_prefix = 'hongbivar'
    declared_to_alias = {}
    alias_to_declared = {}
    latex_declared_forms = {}
    for idx_v, name in enumerate(sorted(declared)):
        suffix = chr(ord('a') + (idx_v // 26)) + chr(ord('a') + (idx_v % 26))
        a = var_alias_prefix + suffix
        declared_to_alias[name] = a
        alias_to_declared[a] = name
        latex_declared_forms[name] = name
        if '_' in name:
            base, sub = name.split('_', 1)
            if base and re.fullmatch(r'[A-Za-z0-9]+', sub):
                latex_declared_forms[f'{base}_{{{sub}}}'] = name

    def canonical_symbol_name(name):
        if name in alias_to_declared:
            return alias_to_declared[name]
        if name == alias or name.startswith(alias + '_'):
            name = 'x' + name[len(alias):]
        m = _SIMPLE_SUBSCRIPT_RE.fullmatch(name)
        if m:
            return f'{m.group(1)}_{m.group(2)}'
        return name

    def _partition_tokens(ident, forms_map):
        # Return (count_capped_at_2, unique_path) partitioning ident into forms_map keys.
        n = len(ident)
        counts = [0] * (n + 1)
        paths = [None] * (n + 1)
        counts[0] = 1
        paths[0] = []
        for i in range(1, n + 1):
            total = 0
            selected = None
            for j in range(i):
                if counts[j]:
                    mapped = forms_map.get(ident[j:i])
                    if mapped is not None:
                        total += counts[j]
                        if selected is None:
                            selected = paths[j] + [mapped]
                        if total >= 2:
                            break
            counts[i] = min(total, 2)
            paths[i] = selected
        return counts[n], paths[n] if counts[n] == 1 else None

    def _declared_split(ident):
        count, path = _partition_tokens(ident, {k: k for k in declared})
        return path if count == 1 else None

    def resolve_ast_name(ident):
        # Exact declared names (including subscripts) always win over implicit-product tokenization.
        if ident in env:
            return env[ident]
        if ident in FUNCTIONS:
            raise ValueError('function name used as variable')
        if declared:
            parts = _declared_split(ident)
            if parts is not None:
                return s.Mul(*(env[part] for part in parts), evaluate=False)
            if len(ident) == 1:
                return env.setdefault(ident, symbol(ident))
            if ident in _GREEK_SYMBOLS:
                return env.setdefault(ident, symbol(ident))
            raise ValueError('undeclared or ambiguous multi-character identifier')
        if len(ident) == 1 or _SIMPLE_AST_SUBSCRIPT_RE.fullmatch(ident):
            return env.setdefault(ident, symbol(ident))
        if ident in _GREEK_SYMBOLS:
            return env.setdefault(ident, symbol(ident))
        raise ValueError('ambiguous multi-character identifier')

    def parse(text):
        text = text.replace('×', '*').replace('·', '*')
        if any(ch in text for ch in ("'", '’', '′', '±', '∓')) or re.search(
            r'\\(?:prime|bar|hat|vec|tilde|dot|ddot|overline|underline|pm|mp)\b', text
        ):
            raise ValueError('unsupported prime or decorated symbol notation')
        if '\\' in text or '{' in text:
            if alias in text or var_alias_prefix in text:
                raise ValueError('reserved parser symbol')
            if declared:
                required = set()

                def replace_declared_latex(m):
                    tok = m.group(0)
                    if tok.startswith('\\'):
                        return tok
                    count, path = _partition_tokens(tok, latex_declared_forms)
                    if count >= 2:
                        raise ValueError('ambiguous multi-character identifier in LaTeX')
                    if count == 1:
                        required.update(path)
                        return ''.join('{\\' + declared_to_alias[p] + ' }' for p in path)
                    if len(tok) == 1:
                        required.add(tok)
                        return '\\' + alias + ' ' if tok == 'x' else tok
                    raise ValueError('undeclared or ambiguous multi-character identifier in LaTeX')

                protected = _LATEX_TOKEN_RE.sub(replace_declared_latex, text)
            else:
                variable = r'[A-Za-z](?:_(?:\{[A-Za-z0-9]+\}|[0-9]+|[A-Za-z]))?'
                stripped = re.sub(r'\\[A-Za-z]+', '', text)
                required = {canonical_symbol_name(word) for word in re.findall(variable, stripped)}
                protected = re.sub(r'\\[A-Za-z]+|' + variable,
                                   lambda m: '\\' + alias + ' ' + m[0][1:] if m[0].startswith('x') else m[0], text)
            with s.evaluate(False):
                expr = parse_latex(protected, strict=True)
            if not required <= {canonical_symbol_name(sym.name) for sym in expr.free_symbols}:
                raise ValueError('LaTeX parser lost a written variable')
            return expr
        # Accept an adjacent coefficient and symbol or parenthesised factor.
        # Do not reinterpret scientific notation (1e3, 1.5e-2) or function calls like f(x).
        text = re.sub(
            r'(?<![\w.])(\d+(?:\.\d+)?)([A-Za-z][A-Za-z0-9_]*)',
            lambda m: m[0] if re.fullmatch(r'[eE]\d*', m[2]) else m[1] + '*' + m[2],
            text,
        )
        text = re.sub(r'(?<![\w.])(\d+(?:\.\d+)?)\s*\(', r'\1*(', text)
        text = re.sub(r'\)\s*\(', ')*(', text)
        text = re.sub(r'\)\s*([A-Za-z0-9])', r')*\1', text)
        expr_source = text.replace('^', '**')
        node = tree(expr_source, 'eval')

        def build(n):
            if isinstance(n, ast.Name) and NAME.fullmatch(n.id):
                return resolve_ast_name(n.id)
            if isinstance(n, ast.Constant):
                return expression(n, env, expr_source)
            if isinstance(n, ast.UnaryOp) and type(n.op) in (ast.UAdd, ast.USub):
                value = build(n.operand)
                return value if isinstance(n.op, ast.UAdd) else s.Mul(-1, value, evaluate=False)
            if isinstance(n, ast.BinOp):
                x, y = build(n.left), build(n.right)
                if isinstance(n.op, ast.Add): return s.Add(x, y, evaluate=False)
                if isinstance(n.op, ast.Sub): return s.Add(x, s.Mul(-1, y, evaluate=False), evaluate=False)
                if isinstance(n.op, ast.Mult): return s.Mul(x, y, evaluate=False)
                if isinstance(n.op, ast.Div): return s.Mul(x, s.Pow(y, -1, evaluate=False), evaluate=False)
                if isinstance(n.op, ast.Pow): return s.Pow(x, y, evaluate=False)
            if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and not n.keywords:
                name, args = n.func.id, [build(arg) for arg in n.args]
                if name == 'sqrt' and len(args) == 1: return s.Pow(args[0], s.S.Half, evaluate=False)
                if name in ('sin', 'cos', 'tan', 'exp', 'log', 'Abs'):
                    return FUNCTIONS[name](*args, evaluate=False)
                if name in ('Integer', 'Rational') and all(arg.is_Rational for arg in args):
                    return FUNCTIONS[name](*args)
            raise ValueError('unsupported equivalence syntax')
        return build(node.body)

    def analyse(expr):
        constraints, symbols = set(), set()

        def add(value, op):
            condition = {'ne': s.Ne, 'ge': s.Ge, 'gt': s.Gt}[op](value, 0)
            if condition != s.true:
                constraints.add(condition)

        def walk(e):
            if isinstance(e, s.Symbol):
                name = canonical_symbol_name(e.name)
                if declared and name not in declared and name not in _GREEK_SYMBOLS and len(name) > 1:
                    raise ValueError('undeclared multi-character symbol')
                value = env.setdefault(name, symbol(name))
                symbols.update(value.free_symbols)
                return value
            if isinstance(e, s.Float):
                raw_float = str(e)
                if len(raw_float) > 64 or not _EXACT_NUM_RE.fullmatch(raw_float.lstrip('-')):
                    raise ValueError('cannot convert float to exact rational')
                return s.Rational(raw_float)
            if not isinstance(e, s.Expr):
                raise ValueError('expected scalar expression')
            if e.is_Atom:
                if real and e.is_real is not True:
                    constraints.add(s.false)
                return e
            args = [walk(x) for x in e.args]
            if e.func == s.Pow:
                base, exp = args
                if not exp.is_Rational or abs(exp) > 300:
                    raise ValueError('cannot prove symbolic power domain')
                # Inspect the unevaluated Pow before SymPy folds 0**0 into 1.
                if exp == 0 and base.is_zero is not False:
                    raise ValueError('potentially indeterminate zero power')
                if exp < 0: add(base, 'ne')
                if real and exp.q != 1:
                    if exp.q % 2:
                        return s.real_root(base, exp.q) ** exp.p
                    add(base, 'ge')
            elif e.func == s.log:
                add(args[0], 'gt' if real else 'ne')
                if len(args) == 2:
                    add(args[1], 'gt' if real else 'ne')
                    add(args[1] - 1, 'ne')
            elif e.func == s.tan:
                add(s.cos(args[0]), 'ne')
            elif e.func not in (s.Add, s.Mul, s.sin, s.cos, s.exp, s.Abs):
                raise ValueError('cannot prove function domain')
            return e.func(*args)
        value = walk(expr)
        return value, constraints, symbols

    return parse, analyse


def _to_finite_real_float(val):
    try:
        ev = val.evalf()
        if ev.has(s.zoo, s.nan, s.oo, -s.oo):
            return None
        c = complex(ev)
        if abs(c.imag) > 1e-12:
            return None
        f = float(c.real)
        return f if math.isfinite(f) else None
    except Exception:
        return None


def _pick_set_point(sym_set, depth=0):
    if depth > 4 or sym_set is s.EmptySet or sym_set.is_empty is True:
        return None
    if isinstance(sym_set, s.FiniteSet):
        for elem in sorted(sym_set, key=str):
            f = _to_finite_real_float(elem)
            if f is not None:
                return f
        return None
    if isinstance(sym_set, s.Interval):
        if sym_set.start == -s.oo and sym_set.end == s.oo:
            cand = s.Integer(0)
        elif sym_set.start == -s.oo:
            cand = sym_set.end - 1
        elif sym_set.end == s.oo:
            cand = sym_set.start + 1
        else:
            cand = (sym_set.start + sym_set.end) / 2
        try:
            if sym_set.contains(cand) == s.true:
                f = _to_finite_real_float(cand)
                if f is not None:
                    return f
        except Exception:
            pass
    if isinstance(sym_set, s.Union):
        for part in sym_set.args:
            f = _pick_set_point(part, depth + 1)
            if f is not None:
                return f
    if isinstance(sym_set, s.ImageSet):
        for n in (0, 1, -1, 2):
            try:
                cand = sym_set.lamda(n)
                if sym_set.contains(cand) == s.true:
                    f = _to_finite_real_float(cand)
                    if f is not None:
                        return f
            except Exception:
                continue
    for num in (0, 1, -1, 2, -2, 3, -3, s.Rational(1, 2), s.Rational(-1, 2), 4, -4, 5, -5):
        try:
            if sym_set.contains(num) == s.true:
                return float(num)
        except Exception:
            continue
    return None


def _domain_set(conditions, var, real):
    if s.false in conditions:
        return s.EmptySet
    universe = s.S.Reals if real else s.S.Complexes
    sets = [universe]
    for condition in conditions:
        if condition == s.true:
            continue
        if isinstance(condition, s.Unequality):
            excluded = s.solveset(condition.lhs - condition.rhs, var, domain=universe)
            if excluded.has(s.ConditionSet):
                return s.ConditionSet(var, condition, universe)
            sets.append(universe - excluded)
        else:
            if not real:
                return s.ConditionSet(var, condition, universe)
            try:
                solved = s.solve_univariate_inequality(condition, var, relational=False)
            except NotImplementedError:
                return s.ConditionSet(var, condition, universe)
            if solved.has(s.ConditionSet):
                return solved
            sets.append(solved)
    return s.Intersection(*sets)


def _compare_expressions(left, lc, ls, right, rc, rs, real, include_domain_witness=False):
    symbols = ls | rs
    if s.false in lc or s.false in rc:
        return {'equivalent': False}
    if len(symbols) > 8:
        raise ValueError('too many variables')

    def witness(only_domain=False):
        for i in range(10):
            point = {x: s.Rational((i * 3 + j * 5) % 13 - 6, 2) for j, x in enumerate(sorted(symbols, key=str))}
            l_ok, r_ok = (all(c.subs(point) == s.true for c in cs) for cs in (lc, rc))
            if l_ok != r_ok or not only_domain and l_ok and r_ok and (left - right).subs(point).is_zero is False:
                ce = {str(x): float(y) for x, y in point.items()}
                exact_ce = {x: s.Rational(str(ce[str(x)])) for x in point}
                cl_ok, cr_ok = (all(c.subs(exact_ce) == s.true for c in cs) for cs in (lc, rc))
                valid_ce = (
                    cl_ok != cr_ok
                    or (not only_domain and cl_ok and cr_ok and (left - right).subs(exact_ce).is_zero is False)
                )
                return {'equivalent': False, **({'counterexample': ce} if valid_ce else {})}
        return {'equivalent': None}

    if lc != rc:
        if len(symbols) != 1:
            return witness()
        var = next(iter(symbols))
        ld, rd = _domain_set(lc, var, real), _domain_set(rc, var, real)
        if ld.has(s.ConditionSet) or rd.has(s.ConditionSet):
            return {'equivalent': None}
        different = s.SymmetricDifference(ld, rd)
        if different.is_empty is False:
            out = {'equivalent': False}
            if include_domain_witness:
                pt = _pick_set_point(different)
                if pt is not None:
                    try:
                        if different.contains(s.Rational(str(pt))) == s.true:
                            out['counterexample'] = {str(var): pt}
                    except Exception:
                        pass
            return out
        if different.is_empty is not True:
            return {'equivalent': None}
    if any(x.has(s.zoo, s.nan, s.oo, -s.oo) for x in (left, right)):
        return {'equivalent': None}
    # Every operation above preserves reality on its proven domain. Reject
    # constants which SymPy can prove are non-real before checking equality.
    if real and (left.is_real is False or right.is_real is False) and not symbols:
        return {'equivalent': False}
    delta = s.simplify(left - right)
    if delta == 0:
        return {'equivalent': True}
    if not symbols:
        return {'equivalent': False if delta.is_zero is False else None}
    for i in range(10):
        point = {x: s.Rational((i * 3 + j * 5) % 13 - 6, 2) for j, x in enumerate(sorted(symbols, key=str))}
        if any(c.subs(point) != s.true for c in lc | rc):
            continue
        if delta.subs(point).is_zero is False:
            ce = {str(x): float(y) for x, y in point.items()}
            exact_ce = {x: s.Rational(str(ce[str(x)])) for x in point}
            valid_ce = (
                all(c.subs(exact_ce) == s.true for c in lc | rc)
                and delta.subs(exact_ce).is_zero is False
            )
            return {'equivalent': False, **({'counterexample': ce} if valid_ce else {})}
    return {'equivalent': None}


def _compare_equations(eq1, eq2, real):
    l1, r1, c1, s1_syms = eq1
    l2, r2, c2, s2_syms = eq2
    f1, f2 = l1 - r1, l2 - r2
    symbols = s1_syms | s2_syms
    if len(symbols) > 8:
        raise ValueError('too many variables')

    def has_indet(expr):
        return expr.has(s.zoo, s.nan, s.oo, -s.oo)

    if not symbols:
        def const_holds(lhs, rhs, conds):
            if s.false in conds:
                return False
            if has_indet(lhs) or has_indet(rhs):
                return None
            if real and (lhs.is_real is False or rhs.is_real is False):
                return False
            d = s.simplify(lhs - rhs)
            if d == 0:
                return True
            if d.is_zero is False:
                return False
            return None

        h1, h2 = const_holds(l1, r1, c1), const_holds(l2, r2, c2)
        if h1 is None or h2 is None:
            return {'equivalent': None}
        return {'equivalent': h1 == h2}

    universe = s.S.Reals if real else s.S.Complexes
    domains_equal = (c1 == c2)

    if len(symbols) == 1:
        var = next(iter(symbols))
        d1, d2 = _domain_set(c1, var, real), _domain_set(c2, var, real)
        if not d1.has(s.ConditionSet) and not d2.has(s.ConditionSet):
            if not domains_equal:
                ddiff = s.SymmetricDifference(d1, d2)
                domains_equal = (d1 == d2 or ddiff.is_empty is True)
            bad1 = d1 is not s.EmptySet and (has_indet(l1) or has_indet(r1))
            bad2 = d2 is not s.EmptySet and (has_indet(l2) or has_indet(r2))
            if not bad1 and not bad2:
                sol1 = s.EmptySet if d1 is s.EmptySet else s.Intersection(s.solveset(f1, var, domain=universe), d1)
                sol2 = s.EmptySet if d2 is s.EmptySet else s.Intersection(s.solveset(f2, var, domain=universe), d2)
                if not sol1.has(s.ConditionSet) and not sol2.has(s.ConditionSet):
                    if sol1 == sol2:
                        return {'equivalent': True}
                    diff = s.SymmetricDifference(sol1, sol2)
                    if diff.is_empty is True:
                        return {'equivalent': True}
                    if diff.is_empty is False:
                        out = {'equivalent': False}
                        pt = _pick_set_point(diff)
                        if pt is not None:
                            # 仅当实际输出的 JSON 浮点数转回精确 Rational 仍真正位于对称差内时才附带反例，避免舍入产出假反例
                            try:
                                if diff.contains(s.Rational(str(pt))) == s.true:
                                    out['counterexample'] = {str(var): pt}
                            except Exception:
                                pass
                        return out

    if s.false in c1 and s.false in c2:
        return {'equivalent': True}

    if domains_equal and not any(has_indet(x) for x in (l1, r1, l2, r2)):
        if s.simplify(f1 - f2) == 0 or s.simplify(f1 + f2) == 0:
            return {'equivalent': True}
        f2_s = s.simplify(f2)
        if f2_s != 0 and not has_indet(f2_s):
            ratio = s.simplify(f1 / f2)
            if (
                not ratio.free_symbols
                and not has_indet(ratio)
                and ratio.is_zero is False
                and (not real or ratio.is_real is True)
                and s.simplify(f1 - ratio * f2) == 0
            ):
                return {'equivalent': True}

    def eval_eq_at(fn, conds, point):
        if s.false in conds:
            return False
        for cond in conds:
            val = cond.subs(point)
            if val == s.false:
                return False
            if val != s.true:
                return None
        v = fn.subs(point)
        if has_indet(v):
            return None
        if real and v.is_real is False:
            return False
        if v.is_zero is True:
            return True
        if v.is_zero is False:
            return False
        vs = s.simplify(v)
        if vs == 0:
            return True
        if vs.is_zero is False:
            return False
        return None

    sorted_syms = sorted(symbols, key=str)
    points = [
        {x: s.Integer(0) for x in sorted_syms},
        {x: s.Integer(1) for x in sorted_syms},
    ]
    for i in range(10):
        points.append({x: s.Rational((i * 3 + j * 5) % 13 - 6, 2) for j, x in enumerate(sorted_syms)})

    # Solution-guided probes for multi-variable / ConditionSet equations.
    for target_var in sorted_syms[:2]:
        others = [v for v in sorted_syms if v != target_var]
        for base_val in (s.Integer(0), s.Integer(1), s.Integer(-1)):
            fixed = {v: base_val for v in others}
            for fn in (f1, f2):
                try:
                    subbed = fn.subs(fixed)
                    if has_indet(subbed):
                        continue
                    sol = s.solveset(subbed, target_var, domain=universe)
                except Exception:
                    continue
                if isinstance(sol, s.FiniteSet):
                    for root in sorted(sol, key=str)[:2]:
                        if _to_finite_real_float(root) is not None:
                            points.append({**fixed, target_var: root})
                elif sol is universe:
                    for cand_v in (s.Integer(0), s.Integer(1), s.Integer(-1)):
                        points.append({**fixed, target_var: cand_v})

    for point in points:
        try:
            h1 = eval_eq_at(f1, c1, point)
            h2 = eval_eq_at(f2, c2, point)
        except Exception:
            continue
        if (h1 is True and h2 is False) or (h1 is False and h2 is True):
            ce = {}
            exact_ce = {}
            ok = True
            for k, v in point.items():
                fv = _to_finite_real_float(v)
                if fv is None:
                    ok = False
                    break
                ce[str(k)] = fv
                exact_ce[k] = s.Rational(str(fv))
            out = {'equivalent': False}
            if ok and ce:
                try:
                    eh1 = eval_eq_at(f1, c1, exact_ce)
                    eh2 = eval_eq_at(f2, c2, exact_ce)
                    if (eh1 is True and eh2 is False) or (eh1 is False and eh2 is True):
                        out['counterexample'] = ce
                except Exception:
                    pass
            return out

    return {'equivalent': None}


def equivalence(data):
    real = data.get('domain', 'real') == 'real'
    a, b = (_normalize_math_text(data[k]) for k in ('student_latex', 'reference_latex'))
    if max(len(a), len(b)) > 1200:
        raise ValueError('expression too large')
    parse, analyse = _make_math_context(real, data.get('variables'), (a, b))
    left, lc, ls = analyse(parse(a))
    right, rc, rs = analyse(parse(b))
    result = {'equivalent': None, 'simplified_student': str(left)[:2000], 'simplified_reference': str(right)[:2000]}
    cmp = _compare_expressions(left, lc, ls, right, rc, rs, real, include_domain_witness=False)
    return {**result, **cmp}


def step_chain(data):
    steps = data.get('steps')
    if not isinstance(steps, list) or not 2 <= len(steps) <= 20:
        raise ValueError('steps must contain 2..20 items')
    domain = data.get('domain', 'real')
    if domain not in ('real', 'complex'):
        raise ValueError('invalid domain')
    real = domain == 'real'
    variables = data.get('variables') or []
    if not isinstance(variables, list) or len(variables) > 8:
        raise ValueError('invalid variables')
    normalized = []
    for raw in steps:
        if not isinstance(raw, str) or not 1 <= len(raw) <= 1200 or '\x00' in raw:
            raise ValueError('invalid step text')
        t = _normalize_math_text(raw)
        if t.count('=') >= 2 and not RELATION_RE.search(t):
            ps = [p.strip() for p in t.split('=')]
            if all(ps):
                normalized.extend(ps if len(steps) == 1 else [f'{p} = {ps[-1]}' for p in ps[:-1]])
                continue
        normalized.append(t)

    parse, analyse = _make_math_context(real, variables, normalized)

    parsed_steps = []
    for text in normalized:
        try:
            if not text:
                raise ValueError('empty step')
            if RELATION_RE.search(text):
                raise ValueError('inequality or unsupported relation in step')
            eq_count = text.count('=')
            if eq_count == 0:
                val, conds, syms = analyse(parse(text))
                parsed_steps.append(('expr', (val, conds, syms)))
            elif eq_count == 1:
                lhs_text, rhs_text = (part.strip() for part in text.split('=', 1))
                if not lhs_text or not rhs_text:
                    raise ValueError('incomplete equation step')
                l_val, l_conds, l_syms = analyse(parse(lhs_text))
                r_val, r_conds, r_syms = analyse(parse(rhs_text))
                parsed_steps.append(('eq', (l_val, r_val, l_conds | r_conds, l_syms | r_syms)))
            else:
                raise ValueError('multiple equals signs in step')
        except Exception as e:
            parsed_steps.append(('error', type(e).__name__ + ': unparseable or unsupported step'))

    transitions = []
    for i in range(len(parsed_steps) - 1):
        kind_a, val_a = parsed_steps[i]
        kind_b, val_b = parsed_steps[i + 1]
        entry = {'from_index': i, 'to_index': i + 1, 'equivalent': None}
        if kind_a == 'error':
            entry['error'] = val_a
        elif kind_b == 'error':
            entry['error'] = val_b
        elif kind_a != kind_b:
            entry['error'] = 'cannot compare equation with expression'
        else:
            try:
                if kind_a == 'expr':
                    cmp = _compare_expressions(*val_a, *val_b, real, include_domain_witness=True)
                else:
                    cmp = _compare_equations(val_a, val_b, real)
                entry['equivalent'] = cmp['equivalent']
                if 'counterexample' in cmp:
                    entry['counterexample'] = cmp['counterexample']
            except Exception as e:
                entry['equivalent'] = None
                entry['error'] = type(e).__name__ + ': could not verify transition'
        transitions.append(entry)

    first_error_index = next((t['to_index'] + 1 for t in transitions if t['equivalent'] is False), None)
    if first_error_index is not None:
        all_equivalent = False
    elif all(t['equivalent'] is True for t in transitions):
        all_equivalent = True
    else:
        all_equivalent = None

    return {
        'all_equivalent': all_equivalent,
        'first_error_index': first_error_index,
        'transitions': transitions,
    }


try:
    raw_bytes = sys.stdin.buffer.read(MATH_IPC_BYTES + 1)
    if len(raw_bytes) > MATH_IPC_BYTES:
        raise ValueError('input exceeds IPC byte budget')
    data = json.loads(raw_bytes.decode('utf-8'))
    if 'script' in data:
        result = script(data['script'])
    elif 'steps' in data:
        result = step_chain(data)
    else:
        result = equivalence(data)
except Exception as e:
    result = {'error': type(e).__name__ + ': invalid or unsupported mathematical input'}
print(json.dumps(result, ensure_ascii=True))
