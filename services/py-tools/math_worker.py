# Run in an isolated, resource-limited child. AST is interpreted, never compiled or eval'ed.
import ast
import json
import operator
import re
import resource
import sys

resource.setrlimit(resource.RLIMIT_CPU, (3, 3))
resource.setrlimit(resource.RLIMIT_AS, (128 * 1024**2, 128 * 1024**2))
resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
resource.setrlimit(resource.RLIMIT_NOFILE, (32, 32))
sys.dont_write_bytecode = True
import sympy as s
from sympy.parsing.latex import parse_latex

FUNCTIONS = {k: getattr(s, k) for k in (
    'sqrt', 'sin', 'cos', 'tan', 'exp', 'log', 'Abs', 'Rational', 'Integer',
    'simplify', 'expand', 'factor', 'solve', 'Eq', 'diff', 'integrate', 'N', 'gcd',
)}
OPERATORS = {ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul,
             ast.Div: operator.truediv, ast.Pow: operator.pow, ast.Mod: operator.mod}
NAME = re.compile(r'[A-Za-z][A-Za-z0-9_]{0,23}\Z')


def expression(node, env):
    if isinstance(node, ast.Constant) and type(node.value) in (int, float) and abs(node.value) <= 10**12:
        return s.Rational(str(node.value))
    if isinstance(node, ast.Name) and node.id in env:
        return env[node.id]
    if isinstance(node, ast.UnaryOp) and type(node.op) in (ast.UAdd, ast.USub):
        x = expression(node.operand, env)
        return x if isinstance(node.op, ast.UAdd) else -x
    if isinstance(node, ast.BinOp) and type(node.op) in OPERATORS:
        a, b = expression(node.left, env), expression(node.right, env)
        if isinstance(node.op, ast.Pow) and getattr(b, 'is_number', False) and abs(b) > 300:
            raise ValueError('exponent out of range')
        return OPERATORS[type(node.op)](a, b)
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and not node.keywords and len(node.args) <= 4:
        if node.func.id == 'Symbol' and len(node.args) == 1 and isinstance(node.args[0], ast.Constant):
            name = node.args[0].value
            if isinstance(name, str) and NAME.fullmatch(name):
                return s.Symbol(name)
        if node.func.id in FUNCTIONS:
            return FUNCTIONS[node.func.id](*(expression(arg, env) for arg in node.args))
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
            env[name] = expression(statement.value, env)
            values[name] = str(env[name])[:1000]
        elif isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Call) and isinstance(statement.value.func, ast.Name) and statement.value.func.id == 'print' and not statement.value.keywords:
            output.append(' '.join(str(expression(arg, env))[:1000] for arg in statement.value.args))
        elif isinstance(statement, ast.Expr):
            values['result'] = str(expression(statement.value, env))[:1000]
        else:
            raise ValueError('statement is not in the mathematical AST allowlist')
    return {'stdout': '\n'.join(output)[:8000], 'values': values}


def equivalence(data):
    real = data.get('domain', 'real') == 'real'
    env = {'pi': s.pi, 'E': s.E, 'I': s.I}
    a, b = (data[k].strip().strip('$').replace('−', '-') for k in ('student_latex', 'reference_latex'))
    if max(len(a), len(b)) > 1200:
        raise ValueError('expression too large')

    def symbol(name):
        return s.Symbol(name, real=True) if real else s.Symbol(name)

    for name in data.get('variables') or []:
        if not NAME.fullmatch(name):
            raise ValueError('invalid variable')
        env[name] = symbol(name)

    # Initialise ANTLR before using SymPy's unevaluated construction context.
    if any('\\' in t or '{' in t for t in (a, b)):
        parse_latex('1', strict=True)

    # ANTLR's converter interprets a literal x between two constant atoms as
    # multiplication. Use an internal symbol name while parsing, and restore it
    # during the unevaluated tree walk (xreplace could simplify the tree early).
    alias = 'hongbixsymbol'
    def original_name(name):
        return 'x' + name[len(alias):] if name == alias or name.startswith(alias + '_') else name

    def parse(text):
        text = text.replace('×', '*').replace('·', '*')
        if any(ch in text for ch in ("'", '’', '′')) or re.search(
            r'\\(?:prime|bar|hat|vec|tilde|dot|ddot|overline|underline)\b', text
        ):
            raise ValueError('unsupported prime or decorated symbol notation')
        if '\\' in text or '{' in text:
            if alias in text:
                raise ValueError('reserved parser symbol')
            variable = r'[A-Za-z](?:_(?:\{[A-Za-z0-9]+\}|[A-Za-z0-9]))?'
            stripped = re.sub(r'\\[A-Za-z]+', '', text)
            required = {re.sub(r'_\{?(\w+)\}?$', r'_{\1}', word) for word in re.findall(variable, stripped)}
            protected = re.sub(r'\\[A-Za-z]+|' + variable,
                               lambda m: '\\' + alias + ' ' + m[0][1:] if m[0].startswith('x') else m[0], text)
            with s.evaluate(False):
                expr = parse_latex(protected, strict=True)
            if not required <= {original_name(sym.name) for sym in expr.free_symbols}:
                raise ValueError('LaTeX parser lost a written variable')
            return expr
        # Accept an adjacent coefficient and single-letter symbol. Do not
        # reinterpret scientific notation (1e3) or numeric base prefixes.
        text = re.sub(r'(?<![\w.])(\d+(?:\.\d+)?)([A-Za-z])\b',
                      lambda m: m[0] if m[2] in 'eE' else m[1] + '*' + m[2], text)
        node = tree(text.replace('^', '**'), 'eval')
        def build(n):
            if isinstance(n, ast.Name) and NAME.fullmatch(n.id):
                return env.setdefault(n.id, symbol(n.id))
            if isinstance(n, ast.Constant):
                return expression(n, env)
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
                name = original_name(e.name)
                value = env.setdefault(name, symbol(name))
                symbols.update(value.free_symbols)
                return value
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
                    add(args[1]-1, 'ne')
            elif e.func == s.tan:
                add(s.cos(args[0]), 'ne')
            elif e.func not in (s.Add, s.Mul, s.sin, s.cos, s.exp, s.Abs):
                raise ValueError('cannot prove function domain')
            return e.func(*args)
        value = walk(expr)
        return value, constraints, symbols

    left, lc, ls = analyse(parse(a))
    right, rc, rs = analyse(parse(b))
    symbols = ls | rs
    result = {'equivalent': None, 'simplified_student': str(left)[:2000], 'simplified_reference': str(right)[:2000]}
    if s.false in lc or s.false in rc:
        return {**result, 'equivalent': False}
    if len(symbols) > 8:
        raise ValueError('too many variables')
    def witness(only_domain=False):
        for i in range(10):
            point = {x: s.Rational((i*3+j*5)%13-6,2) for j,x in enumerate(sorted(symbols,key=str))}
            l_ok, r_ok = (all(c.subs(point)==s.true for c in cs) for cs in (lc,rc))
            if l_ok!=r_ok or not only_domain and l_ok and r_ok and (left-right).subs(point).is_zero is False:
                return {**result, 'equivalent':False, 'counterexample':{str(x):float(y) for x,y in point.items()}}
        return result
    if lc != rc:
        if len(symbols) != 1:
            return witness()
        var = next(iter(symbols))
        universe = s.S.Reals if real else s.S.Complexes
        def allowed(conditions):
            sets = [universe]
            for condition in conditions:
                if isinstance(condition, s.Unequality):
                    sets.append(universe - s.solveset(condition.lhs-condition.rhs, var, domain=universe))
                else:
                    sets.append(s.solve_univariate_inequality(condition, var, relational=False))
            return s.Intersection(*sets)
        ld, rd = allowed(lc), allowed(rc)
        if ld.has(s.ConditionSet) or rd.has(s.ConditionSet): return result
        different = s.SymmetricDifference(ld, rd)
        if different.is_empty is False: return {**result, 'equivalent': False}
        if different.is_empty is not True: return result
    if any(x.has(s.zoo, s.nan, s.oo, -s.oo) for x in (left, right)):
        return result
    # Every operation above preserves reality on its proven domain. Reject
    # constants which SymPy can prove are non-real before checking equality.
    if real and (left.is_real is False or right.is_real is False) and not symbols:
        return {**result, 'equivalent': False}
    delta = s.simplify(left-right)
    if delta == 0:
        return {**result, 'equivalent': True}
    if not symbols:
        return {**result, 'equivalent': False if delta.is_zero is False else None}
    for i in range(10):
        point = {x: s.Rational((i * 3 + j * 5) % 13 - 6, 2) for j, x in enumerate(sorted(symbols,key=str))}
        if any(c.subs(point) != s.true for c in lc | rc): continue
        if delta.subs(point).is_zero is False:
            return {**result, 'equivalent': False, 'counterexample': {str(x): float(y) for x,y in point.items()}}
    return result

try:
    data = json.loads(sys.stdin.read(64000))
    result = script(data['script']) if 'script' in data else equivalence(data)
except Exception as e:
    result = {'error': type(e).__name__ + ': invalid or unsupported mathematical input'}
print(json.dumps(result, ensure_ascii=True))
