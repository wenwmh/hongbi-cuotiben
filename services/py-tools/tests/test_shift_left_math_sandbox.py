"""Wave 1-F2 tests: general math/physics/stats sandbox, AST allowlist security, and slot_id HMAC receipts."""

from __future__ import annotations

from fastapi.testclient import TestClient

from app import app

client = TestClient(app)


def _post(path: str, body: dict) -> dict:
    resp = client.post(path, json=body)
    assert resp.status_code == 200, resp.text
    return resp.json()


# @invariant HB-INV-SHIFTLEFT-CONTRACTS
def test_math_script_systems_stable_interval_and_subscript() -> None:
    # 1. 二元一次方程组 linsolve + FiniteSet/Tuple 下标与解包
    sys_lin = _post(
        "/math/script",
        {
            "script": (
                "x = Symbol('x', real=True)\n"
                "y = Symbol('y', real=True)\n"
                "sol = linsolve([2*x + y - 5, x - y - 1], [x, y])\n"
                "pt = sol[0]\n"
                "xv, yv = pt\n"
                "print(pt[0], pt[1], xv, yv)"
            )
        },
    )
    assert "error" not in sys_lin
    assert sys_lin["stdout"] == "2 1 2 1"

    # 2. 函数交点 nonlinsolve + solve(dict=True) 字典安全下标
    sys_nonlin = _post(
        "/math/script",
        {
            "script": (
                "x = Symbol('x', real=True)\n"
                "y = Symbol('y', real=True)\n"
                "pts = nonlinsolve([y - x**2, y - x - 2], [x, y])\n"
                "dsol = solve([Eq(2*x + y, 5), Eq(x - y, 1)], [x, y], dict=True)\n"
                "print(pts, dsol[0]['x'], dsol[0][y])"
            )
        },
    )
    assert "error" not in sys_nonlin
    assert "(-1, 1)" in sys_nonlin["stdout"] and "(2, 4)" in sys_nonlin["stdout"]
    assert sys_nonlin["stdout"].endswith("2 1")

    # 3. 一次函数“稳定区间”含参不等式 + 链式比较 + Interval / Intersection
    stable_iv = _post(
        "/math/script",
        {
            "script": (
                "k = Symbol('k', real=True)\n"
                "x = Symbol('x', real=True)\n"
                "y1 = k * 1 + 2\n"
                "y3 = k * 3 + 2\n"
                "sol = reduce_inequalities([1 <= y1 <= 5, 1 <= y3 <= 5], k)\n"
                "iv_a = Interval(-1, 3, left_open=False, right_open=True)\n"
                "iv_b = solve_univariate_inequality(1 <= x < 3, x, relational=False)\n"
                "inter = Intersection(iv_a, iv_b)\n"
                "roots = solveset(x**2 - 3*x + 2, x, domain=Reals)\n"
                "print(sol, '|', inter, '|', roots, '|', EmptySet, '|', oo)"
            )
        },
    )
    assert "error" not in stable_iv
    assert "(-1/3 <= k) & (k <= 1)" in stable_iv["stdout"]
    assert "Interval.Ropen(1, 3)" in stable_iv["stdout"]
    assert "{1, 2}" in stable_iv["stdout"]

    # 4. Piecewise / Max / Min / floor / ceiling / Mod
    misc = _post(
        "/math/script",
        {
            "script": (
                "x = Symbol('x', real=True)\n"
                "pw = Piecewise((x, x >= 0), (-x, True))\n"
                "print(Max(3, 7), Min(3, 7), floor(Rational(7, 2)), ceiling(Rational(7, 2)), Mod(17, 5), pw)"
            )
        },
    )
    assert "error" not in misc
    assert misc["stdout"].startswith("7 3 3 4 2 ")


# @invariant HB-INV-SHIFTLEFT-CONTRACTS
def test_math_script_exact_stats_combinatorics_and_ast_security() -> None:
    stats = _post(
        "/math/script",
        {
            "script": (
                "data = [2, 4, 4, 4, 5, 5, 7, 9]\n"
                "small = [1, 2, 3]\n"
                "print(mean(data), median(data), variance(data), stdev(data))\n"
                "print(variance(small), stdev(small), comb(6, 2), perm(5, 3), factorial(6), binomial(5, 2))"
            )
        },
    )
    assert "error" not in stats
    lines = stats["stdout"].splitlines()
    assert lines[0] == "5 9/2 4 2"
    assert lines[1] == "2/3 sqrt(6)/3 15 60 720 10"

    # AST 安全护栏：拒绝私有键、切片、超长容器、非布尔关键字、属性访问、阶乘炸弹
    bad_scripts = [
        "a = [" + ",".join(str(i) for i in range(33)) + "]",
        "x = Symbol('x', evil=True)",
        "x = Symbol('x', real=1)",
        "iv = Interval(1, 2, left_open=1)",
        "x = Symbol('x')\ny = x.__class__",
        "a = [1, 2, 3]\nb = a[0:2]",
        "a = [1, 2]\nb = a[40]",
        "x = Symbol('x')\ny = x[0]",
        "d = solve([Eq(Symbol('x'), 1)], [Symbol('x')], dict=True)[0]\nv = d['_x']",
        "d = solve([Eq(Symbol('x'), 1)], [Symbol('x')], dict=True)[0]\nv = d['__class__']",
        "r = factorial(1000)",
        "r = comb(10000, 5000)",
        "r = perm(10000, 5)",
        "r = solveset(Symbol('x'), Symbol('x'), domain=1)",
    ]
    for code in bad_scripts:
        res = _post("/math/script", {"script": code})
        assert res.get("error"), f"expected security rejection for: {code}"


# @invariant HB-INV-SHIFTLEFT-CONTRACTS
def test_math_verify_equations_inequalities_intervals_systems_and_decorated_symbols() -> None:
    cases = [
        # 单等式 / 多根 / 解集
        ("2*x + 4 = 6", "x = 1", True),
        ("2*x + 4 = 6", "x = 2", False),
        (r"x = \pm 2", "x_1 = 2, x_2 = -2", True),
        (r"x = \pm 2", "x_1 = 2, x_2 = -3", False),
        ("x^2 - 3x + 2 = 0", "x=1 或 x=2", True),
        (r"x = \frac{-1 \pm \sqrt{5}}{2}", r"x_1 = \frac{-1+\sqrt{5}}{2}, x_2 = \frac{-1-\sqrt{5}}{2}", True),
        # 不等式与区间
        (r"x \ge 2", r"2 \le x", True),
        (r"x \ge 2", r"x > 2", False),
        (r"x \ge 2", r"y \ge 2", False),
        (r"1 \le x < 3", "[1, 3)", True),
        (r"1 \le x \le 3", "[1, 3)", False),
        (r"x < 1 \text{ 或 } x > 3", r"(-\infty, 1) \cup (3, +\infty)", True),
        (r"x > 3 \text{ 且 } x < 1", r"\varnothing", True),
        ("x^2 + 1 = 0", r"\varnothing", True),
        (r"\begin{cases}x > 3\\ x < 1\end{cases}", "无解", True),
        # 含参不等式与区间
        (r"2x - 2a \ge 4", r"x \ge a + 2", True),
        (r"a \le x < a + 2", "[a, a + 2)", True),
        (r"a \le x \le a + 2", "[a, a + 2)", False),
        # 二元方程组
        ("x=1, y=2", r"\begin{cases}x=1\\y=2\end{cases}", True),
        (r"\begin{cases}x+y=3\\x-y=1\end{cases}", "x=2, y=1", True),
        (r"\begin{cases}x+y=3\\x-y=1\end{cases}", "x=1, y=2", False),
        # 常见装饰符号安全归一
        (r"\bar{x} + 1", "x_bar + 1", True),
        (r"\bar{x}", "x", False),
        ("A' + 2", "A_prime + 2", True),
        ("A'", "A", False),
        (r"\pm 2", r"\mp 2", True),
        (r"\pm 2", "2", False),
    ]
    for lhs, rhs, expected in cases:
        res = _post("/math/verify", {"student_latex": lhs, "reference_latex": rhs})
        assert res["equivalent"] is expected, (lhs, rhs, expected, res)


# @invariant HB-INV-SHIFTLEFT-CONTRACTS
def test_math_verify_and_step_chain_physical_units_and_inequality_chains() -> None:
    unit_true = [
        ("10 m/s", "36 km/h"),
        (r"10\text{ m/s}", r"36\mathrm{km/h}"),
        ("1 g/cm^3", "1000 kg/m^3"),
        (r"1\text{ g/cm}^3", r"1000\text{ kg/m}^3"),
        (r"1 kW\cdot h", r"3.6\times 10^6 J"),
        (r"1\text{ kW}\cdot\text{h}", r"3.6\times 10^6\text{ J}"),
        (r"50\%", "0.5"),
        ("50%", "1/2"),
        ("10 m", "1000 cm"),
        ("10 N\\cdot m", "10 J"),
    ]
    for lhs, rhs in unit_true:
        res = _post("/math/verify", {"student_latex": lhs, "reference_latex": rhs})
        assert res["equivalent"] is True, (lhs, rhs, res)

    unit_false = [
        ("10 m/s", "10 km/h"),
        ("10 m", "10 s"),
        ("10 m", "10"),
        ("1 g/cm^3", "100 kg/m^3"),
    ]
    for lhs, rhs in unit_false:
        res = _post("/math/verify", {"student_latex": lhs, "reference_latex": rhs})
        assert res["equivalent"] is False, (lhs, rhs, res)
        assert res.get("reason"), f"expected explicit unit mismatch reason for {lhs} vs {rhs}: {res}"

    # 声明为代数变量 m 时绝不误触发物理单位
    alg_m = _post("/math/verify", {"student_latex": "5*m + 5*m", "reference_latex": "10*m", "variables": ["m"]})
    assert alg_m["equivalent"] is True

    # 步骤链：负系数不等式未变号 -> 检出第 2 步错误
    bad_ineq_chain = _post("/math/step-chain", {"steps": [r"-2x \le 4", r"x \le -2"]})
    assert bad_ineq_chain["all_equivalent"] is False
    assert bad_ineq_chain["first_error_index"] == 2

    # 步骤链：正确不等式变形到区间 + 多根展开链 + 单位换算链
    ok_ineq_chain = _post("/math/step-chain", {"steps": [r"-2x \le 4", r"x \ge -2", r"[-2, +\infty)"]})
    assert ok_ineq_chain["all_equivalent"] is True

    ok_root_chain = _post("/math/step-chain", {"steps": ["x^2 - 4 = 0", "x^2 = 4", r"x = \pm 2", "x_1 = 2, x_2 = -2"]})
    assert ok_root_chain["all_equivalent"] is True

    ok_unit_chain = _post("/math/step-chain", {"steps": ["36 km/h", "10 m/s"]})
    assert ok_unit_chain["all_equivalent"] is True


# @invariant HB-INV-SHIFTLEFT-CONTRACTS
def test_verify_witness_slot_id_preserved_verbatim_in_response_and_hmac_claims() -> None:
    raw_slot = "  Slot-Mod1_Q1-CaseSensitive  "
    expected_slot = "Slot-Mod1_Q1-CaseSensitive"
    resp = _post(
        "/v2/math/verify-witness",
        {
            "slot_id": raw_slot,
            "question_no": "第 1 题",
            "construction_code": "def build(t):\n    return {'O': pt(0.0, 0.0), 'A': circle_pt(pt(0.0, 0.0), 2.0, t)}",
            "sample_params": [25.0, 60.0, 135.0],
            "invariants": ["check_on_circle(A, O, 2.0)"],
            "queries": [{"name": "r", "measured_expr": "dist(O, A)", "candidate_expr": "2.0"}],
        },
    )
    assert resp["ok"] is True
    assert resp["slot_id"] == expected_slot
    assert resp["question_no"] == "1"
    receipt = resp["math_gate_receipt"]
    assert receipt and receipt.startswith("math-v1.")

    vr = _post("/v2/math/verify-receipt", {"receipt": receipt})
    assert vr["ok"] is True and vr["valid"] is True
    assert vr["claims"]["slot_id"] == expected_slot
    assert vr["claims"]["question_no"] == "1"

    # 向后兼容：不传 slot_id 时照常通过且 slot_id 为空串
    legacy = _post(
        "/v2/math/verify-witness",
        {
            "question_no": "1",
            "construction_code": "def build(t):\n    return {'O': pt(0.0, 0.0), 'A': circle_pt(pt(0.0, 0.0), 2.0, t)}",
            "sample_params": [25.0, 60.0, 135.0],
            "invariants": ["check_on_circle(A, O, 2.0)"],
            "queries": [{"name": "r", "measured_expr": "dist(O, A)", "candidate_expr": "2.0"}],
        },
    )
    assert legacy["ok"] is True
    assert legacy["slot_id"] == ""
    assert legacy["math_gate_receipt"] and legacy["math_gate_receipt"].startswith("math-v1.")
