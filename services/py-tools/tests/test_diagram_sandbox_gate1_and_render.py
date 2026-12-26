"""Gate 1 checks, equal-aspect geometry, 5 real problems, PDF vector checks, and body budgets."""

from __future__ import annotations

import base64
from pathlib import Path

from fastapi.testclient import TestClient
import pymupdf as fitz
import pytest

from app import app
from diagram_sandbox import hb_draw, render_pipeline, svg_sanitize

FIVE_PROBLEMS: list[dict[str, object]] = [
    {
        "id": "p1_dynamic_angle_3panel",
        "title": "动角 3 面板 + 备用图",
        "expected_labels": ["O", "A", "B", "C", "D", "M", "50°"],
        "expected_panels": ["图1", "图2", "备用图"],
        "code": """
mp = MultiPanel(cols=3, rows=1, panel_width=240, panel_height=215, gap=14)
p1 = mp.add_panel(title="图1", xmin=-3.2, xmax=3.4, ymin=-0.8, ymax=3.5)
O, A, B = (0.0, 0.0), (-2.6, 0.0), (2.8, 0.0)
C = (2.5 * cos(radians(50)), 2.5 * sin(radians(50)))
D = (2.4 * cos(radians(125)), 2.4 * sin(radians(125)))
for pt in (A, B, C, D):
    p1.ray(O, pt, extend=1.05, arrow=False)
p1.point(O[0], O[1], "O", pos="S")
p1.point(A[0], A[1], "A", pos="S", dot=False)
p1.point(B[0], B[1], "B", pos="S", dot=False)
p1.point(C[0], C[1], "C", pos="NE", dot=False)
p1.point(D[0], D[1], "D", pos="NW", dot=False)
p1.angle_arc(O, B, C, radius=24, label="50°")
p1.angle_arc(O, C, D, radius=32, arcs=2)

p2 = mp.add_panel(title="图2", xmin=-3.2, xmax=3.4, ymin=-0.8, ymax=3.5)
C2 = (2.5 * cos(radians(35)), 2.5 * sin(radians(35)))
D2 = (2.5 * cos(radians(110)), 2.5 * sin(radians(110)))
M2 = (2.4 * cos(radians(72.5)), 2.4 * sin(radians(72.5)))
for pt in (A, B, C2, D2):
    p2.ray(O, pt, extend=1.05, arrow=False)
p2.ray(O, M2, extend=1.02, arrow=False, dashed=True)
p2.point(O[0], O[1], "O", pos="S")
p2.point(M2[0], M2[1], "M", pos="N", dot=False)

p3 = mp.add_panel(title="备用图", xmin=-3.2, xmax=3.4, ymin=-0.8, ymax=3.5)
p3.ray(O, A, extend=1.05, arrow=False)
p3.ray(O, B, extend=1.05, arrow=False)
p3.point(O[0], O[1], "O", pos="S")
diagram = mp
""",
    },
    {
        "id": "p2_dual_parabola",
        "title": "双抛物线图",
        "expected_labels": ["x", "y", "O", "A", "B", "P", "M", "N"],
        "expected_panels": ["图1", "图2"],
        "code": """
mp = MultiPanel(cols=2, rows=1, panel_width=290, panel_height=240, gap=18)
p1 = mp.add_panel(title="图1", xmin=-3.2, xmax=4.8, ymin=-2.0, ymax=4.4, equal_aspect=False)
p1.axes(x_label="x", y_label="y", origin_label="O")
p1.plot_curve(lambda x: -0.45 * (x - 1.0) ** 2 + 3.2, -2.5, 4.4, samples=140, width=1.8)
p1.point(-1.67, 0.0, "A", pos="SW")
p1.point(3.67, 0.0, "B", pos="SE")
p1.point(1.0, 3.2, "P", pos="N")
p1.segment((1.0, 3.2), (1.0, 0.0), dashed=True, width=1.2)
p1.right_angle_mark((1.0, 0.0), (1.0, 3.2), (3.67, 0.0), size=8)

p2 = mp.add_panel(title="图2", xmin=-3.2, xmax=4.8, ymin=-2.0, ymax=4.4, equal_aspect=False)
p2.axes(x_label="x", y_label="y", origin_label="O")
p2.plot_curve(lambda x: -0.45 * (x - 1.0) ** 2 + 3.2, -2.5, 4.4, samples=140, width=1.8)
p2.plot_curve(lambda x: 0.45 * (x - 1.0) ** 2 - 1.2, -2.4, 4.4, samples=140, dashed=True, width=1.6)
p2.point(1.0, 3.2, "M", pos="NW")
p2.point(1.0, -1.2, "N", pos="S")
p2.math_text(3.1, 3.8, "y = ax^2 + bx + c", size=11)
diagram = mp
""",
    },
    {
        "id": "p3_rotation_3panel",
        "title": "旋转手拉手 3 面板图",
        "expected_labels": ["A", "B", "C", "D", "E"],
        "expected_panels": ["图1", "图2", "图3"],
        "code": """
mp = MultiPanel(cols=3, rows=1, panel_width=240, panel_height=225, gap=14)
def draw_rot(panel, deg):
    A, B, C = (0.0, 2.2), (-1.9, -0.6), (1.9, -0.6)
    D, E = rotate((-0.95, 0.8), A, deg), rotate((0.95, 0.8), A, deg)
    panel.polygon([A, B, C], width=1.6)
    panel.polygon([A, D, E], width=1.5)
    panel.segment(B, D, dashed=True, width=1.3)
    panel.segment(C, E, dashed=True, width=1.3)
    panel.point(A[0], A[1], "A", pos="N")
    panel.point(B[0], B[1], "B", pos="SW")
    panel.point(C[0], C[1], "C", pos="SE")
    panel.point(D[0], D[1], "D", pos="W")
    panel.point(E[0], E[1], "E", pos="E")

for idx, deg in enumerate((0, 28, 55), start=1):
    p = mp.add_panel(title="图" + str(idx), xmin=-2.8, xmax=2.8, ymin=-1.5, ymax=3.0)
    draw_rot(p, deg)
diagram = mp
""",
    },
    {
        "id": "p4_3d_staircase_ant",
        "title": "三级台阶 3D 蚂蚁爬行图",
        "expected_labels": ["A", "B", "宽 20 cm", "高 3 cm"],
        "expected_panels": ["三级台阶蚂蚁爬行示意图"],
        "code": """
c = Canvas(width=440, height=320, xmin=-1.0, xmax=8.8, ymin=-0.8, ymax=6.2, padding=24, title="三级台阶蚂蚁爬行示意图")
W, D, H = 5.2, 1.2, 0.85
def P(x, y, z):
    return proj3d(x, y, z, angle_deg=35, depth_scale=0.62)
for k in range(3):
    y0, y1, z0, z1 = k * D, (k + 1) * D, k * H, (k + 1) * H
    c.polygon([P(0, y0, z0), P(W, y0, z0), P(W, y0, z1), P(0, y0, z1)], fill="#e2e8f0", fill_opacity=0.28, width=1.5)
    c.polygon([P(0, y0, z1), P(W, y0, z1), P(W, y1, z1), P(0, y1, z1)], fill="#f8fafc", fill_opacity=0.5, width=1.5)
A, B = P(0, 0, 0), P(W, 3 * D, 3 * H)
c.segment(A, B, color="#dc2626", width=2.0, dashed="5,3")
c.point(A[0], A[1], "A", pos="SW", color="#dc2626")
c.point(B[0], B[1], "B", pos="NE", color="#dc2626")
c.text(P(W * 0.5, 0, -0.35)[0], P(W * 0.5, 0, -0.35)[1], "宽 20 cm", size=13)
c.text(P(W + 0.55, 3 * D, 1.5 * H)[0], P(W + 0.55, 3 * D, 1.5 * H)[1], "高 3 cm", size=12, anchor="start")
diagram = c
""",
    },
    {
        "id": "p5_chinese_compass_math",
        "title": "中文方位词与数学符号标注图",
        "expected_labels": ["北", "南", "东", "西", "O", "A", "B", "30°", "60°"],
        "expected_panels": ["方位角与距离示意图"],
        "code": r"""
c = Canvas(width=420, height=340, xmin=-4.0, xmax=4.5, ymin=-3.6, ymax=4.0, padding=24, title="方位角与距离示意图")
O = (0.0, 0.0)
c.arrow((0.0, -3.1), (0.0, 3.5), color="#334155", width=1.4)
c.arrow((-3.2, 0.0), (3.8, 0.0), color="#334155", width=1.4)
c.text(0.0, 3.72, "北", size=15, weight="bold")
c.text(0.0, -3.35, "南", size=15, weight="bold")
c.text(4.05, -0.1, "东", size=15, weight="bold")
c.text(-3.45, -0.1, "西", size=15, weight="bold")
A = (3.0 * sin(radians(30)), 3.0 * cos(radians(30)))
B = (2.8 * sin(radians(60)), -2.8 * cos(radians(60)))
c.segment(O, A, width=1.8)
c.segment(O, B, width=1.8)
c.segment(A, B, dashed=True, width=1.5, color="#1d4ed8")
c.point(O[0], O[1], "O", pos="SW")
c.point(A[0], A[1], "A", pos="NE")
c.point(B[0], B[1], "B", pos="SE")
c.angle_arc(O, (0.0, 3.0), A, radius=28, label="30°")
c.angle_arc(O, (0.0, -3.0), B, radius=24, label="60°")
c.right_angle_mark(O, A, B, size=10)
c.math_text(2.35, 0.95, r"\angle AOB = 90^\circ", size=13, anchor="start")
c.math_text(2.35, -0.58, r"AB = \sqrt{6}", size=13, anchor="start", color="#1d4ed8")
c.math_text(-1.95, 2.2, r"\frac{1}{2} OA", size=13, anchor="middle")
diagram = c
""",
    },
]


def test_p1_03_gate1_zero_false_greens() -> None:
    """R2-P0-01 & R2-P1-01: bounded Gate 1 diagnostics, invisible/degenerate geom, relative paths, panels, collisions."""
    # 1. Blank Canvas has only background rect -> empty_geometry blocking error
    blank_svg = hb_draw.Canvas().to_svg()
    g_blank = svg_sanitize.run_gate1_checks(blank_svg)
    assert g_blank["visible_geometry_count"] == 0 and g_blank["passed"] is False
    assert "empty_geometry" in g_blank["blocking_errors"]

    # 2. Invisible opacity=0 circle & zero-radius circle rejected as empty_geometry
    for bad_geom in (
        '<circle cx="50" cy="50" r="20" opacity="0" fill="#111827"/>',
        '<circle cx="50" cy="50" r="0" fill="#111827"/>',
    ):
        g = svg_sanitize.run_gate1_checks(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">{bad_geom}</svg>')
        assert g["passed"] is False and "empty_geometry" in g["blocking_errors"]

    # 3. Relative path completely out of viewBox -> out_of_viewbox blocking error
    svg_rel_oob = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M 200 200 l 50 0" stroke="#111827"/></svg>'
    g_oob = svg_sanitize.run_gate1_checks(svg_rel_oob)
    assert g_oob["passed"] is False and "out_of_viewbox" in g_oob["blocking_errors"]

    # 4. Label 'AB' must NOT satisfy ['A', 'B']; panel '图10' must NOT satisfy ['图1']
    svg_lbl = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 150">'
        '<line x1="10" y1="10" x2="180" y2="10" stroke="#111827"/>'
        '<text x="50" y="60" font-size="14">AB</text>'
        '<text x="100" y="120" font-size="14">图10</text>'
        "</svg>"
    )
    g_lbl = svg_sanitize.run_gate1_checks(svg_lbl, expected_labels=["A", "B"], expected_panels=["图1"])
    assert g_lbl["missing_labels"] == ["A", "B"] and g_lbl["missing_panels"] == ["图1"] and g_lbl["passed"] is False

    # 5. Spaced bare LaTeX 'x ^ 2' rejected
    with pytest.raises(svg_sanitize.SVGSanitizeError):
        svg_sanitize.run_gate1_checks('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><line x1="10" y1="10" x2="90" y2="10" stroke="#111827"/><text x="50" y="50">x ^ 2</text></svg>')

    # 6. Horizontal <path> crossing text -> blocking collision (passed=False!)
    svg_path_col = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 150">'
        '<path d="M 10 80 L 190 80" fill="none" stroke="#111827"/>'
        '<text x="100" y="83" font-size="14" text-anchor="middle">P</text>'
        "</svg>"
    )
    g_col = svg_sanitize.run_gate1_checks(svg_path_col)
    assert g_col["passed"] is False and "text_segment_collision:P" in g_col["blocking_errors"]

    # 7. R2-P0-01: Many overlapping texts capped cleanly at 16 details (no quadratic blowup)
    overlap_texts = "".join(f'<text x="50" y="50" font-size="14">T{i}</text>' for i in range(15))
    g_cap = svg_sanitize.run_gate1_checks(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 150"><line x1="10" y1="10" x2="90" y2="10" stroke="#111827"/>{overlap_texts}</svg>')
    assert g_cap["passed"] is False and g_cap["collision_count"] == 105
    assert len(g_cap["text_collisions"]) <= 17 and any(c.startswith("collisions_truncated:") for c in g_cap["text_collisions"])

    # 8. R2-P1-01: Round-1 original dual-parabola colliding code fails Gate 1 (passed=False)
    client = TestClient(app)
    r1_orig_p2 = """
mp = MultiPanel(cols=2, rows=1, panel_width=290, panel_height=240, gap=18)
p2 = mp.add_panel(title="图2", xmin=-3.2, xmax=4.8, ymin=-2.0, ymax=4.4, equal_aspect=False)
p2.axes(x_label="x", y_label="y", origin_label="O")
p2.point(1.0, 3.2, "M", pos="N")
p2.math_text(2.8, 3.5, "y = ax^2 + bx + c", size=12)
diagram = mp
"""
    r_orig = client.post("/v2/diagram/render-code", json={"code": r1_orig_p2, "render_png": False})
    assert r_orig.status_code == 200 and r_orig.json()["gate1"]["passed"] is False

    # 9. R2-P1-01 & R2-P1-04: PDF route enforces expected_labels/expected_sha256, non-numeric viewBox -> 422, missing code -> structured 422
    svg_circle = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="20" stroke="#111827" fill="none"/></svg>'
    r_pdf_lbl = client.post("/v2/pdf/render-svg", json={"svg": svg_circle, "expected_labels": ["A"]})
    assert r_pdf_lbl.status_code == 422 and r_pdf_lbl.json()["error_code"] == "GATE1_FAILED"
    r_pdf_sha = client.post("/v2/pdf/render-svg", json={"svg": svg_circle, "expected_sha256": "0" * 64})
    assert r_pdf_sha.status_code == 422 and r_pdf_sha.json()["error_code"] == "SVG_DIGEST_MISMATCH"
    r_bad_vb = client.post("/v2/pdf/render-svg", json={"svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="a b c d"><line x1="1" y1="1" x2="9" y2="9"/></svg>'})
    assert r_bad_vb.status_code == 422 and r_bad_vb.json()["error_code"] == "SVG_SANITIZE_ERROR"
    r_val = client.post("/v2/diagram/render-code", json={})
    assert r_val.status_code == 422 and r_val.json()["error_code"] == "VALIDATION_ERROR" and isinstance(r_val.json()["detail"], str)
    r_idx = client.post("/v2/diagram/render-code", json={"code": "a = [1]\nx = a[5]\nc = Canvas()"})
    assert r_idx.status_code == 422 and r_idx.json()["error_code"] == "SANDBOX_EXEC_ERROR"

    # 10. Nested unsupported LaTeX fails explicitly
    c = hb_draw.Canvas()
    with pytest.raises(ValueError, match="Unsupported or nested LaTeX"):
        c.math_text(0, 0, r"\frac{1}{\sqrt{2}}")


def test_r3_p1_01_failed_candidate_cannot_enter_pdf_when_labels_omitted() -> None:
    """R3-P1-01: Failed Gate 1 candidate is blocked on /v2/pdf/render-svg even if labels/panels are omitted."""
    client = TestClient(app)
    r = client.post(
        "/v2/diagram/render-code",
        json={"code": "c = Canvas()\nc.circle((0, 0), 1.5)", "render_png": False, "expected_labels": ["A"]},
    )
    assert r.status_code == 200
    d = r.json()
    assert d["gate1"]["passed"] is False and d["gate1_receipt"] is None

    # 1. Omitting expected_labels -> STILL blocked (422 GATE1_FAILED)!
    r_omit = client.post("/v2/pdf/render-svg", json={"svg": d["svg"]})
    assert r_omit.status_code == 422 and r_omit.json()["error_code"] == "GATE1_FAILED"

    # 2. Providing sha256 + policy_version while omitting expected_labels -> STILL blocked!
    r_sha = client.post(
        "/v2/pdf/render-svg",
        json={"svg": d["svg"], "expected_sha256": d["sanitized_sha256"], "expected_policy_version": d["gate1"]["policy_version"]},
    )
    assert r_sha.status_code == 422 and r_sha.json()["error_code"] == "GATE1_FAILED"

    # 3. Missing panel failure -> omitting expected_panels STILL blocked!
    rp = client.post(
        "/v2/diagram/render-code",
        json={"code": "c = Canvas(title='图1')\nc.segment((-2, 0), (2, 0))", "render_png": False, "expected_panels": ["图1", "图2"]},
    )
    assert rp.status_code == 200 and rp.json()["gate1"]["passed"] is False
    rp_pdf = client.post("/v2/pdf/render-svg", json={"svg": rp.json()["svg"], "expected_panels": []})
    assert rp_pdf.status_code == 422 and rp_pdf.json()["error_code"] == "GATE1_FAILED"

    # 4. Passing candidate receives signed gate1_receipt; tampered receipt rejected; valid receipt succeeds
    ok = client.post(
        "/v2/diagram/render-code",
        json={"code": "c = Canvas()\nc.circle((0, 0), 1.5)\nc.point(0, 0, 'O', pos='S')", "render_png": False, "expected_labels": ["O"]},
    )
    assert ok.status_code == 200 and ok.json()["gate1_receipt"]
    bad_rcpt = client.post(
        "/v2/pdf/render-svg",
        json={"svg": ok.json()["svg"], "gate1_receipt": ok.json()["gate1_receipt"][:-4] + "0000", "require_receipt": True},
    )
    assert bad_rcpt.status_code == 422 and bad_rcpt.json()["error_code"] == "INVALID_GATE1_RECEIPT"
    good_pdf = client.post(
        "/v2/pdf/render-svg",
        json={"svg": ok.json()["svg"], "gate1_receipt": ok.json()["gate1_receipt"], "require_receipt": True},
    )
    assert good_pdf.status_code == 200


def test_r3_p1_02_inherited_paint_zero_path_invisible_label_and_bezier_oob() -> None:
    """R3-P1-02: All 4 Astra counterexamples MUST fail Gate 1."""
    # A. Inherited fill="none" from <g> makes circle invisible
    g_a = svg_sanitize.run_gate1_checks(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><g fill="none"><circle cx="20" cy="20" r="10"/></g></svg>'
    )
    assert g_a["passed"] is False and "empty_geometry" in g_a["blocking_errors"]

    # B. Zero-length path is not visible geometry
    g_b = svg_sanitize.run_gate1_checks(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M 20 20 L 20 20" stroke="black"/></svg>'
    )
    assert g_b["passed"] is False and "empty_geometry" in g_b["blocking_errors"]

    # C. Invisible <text fill="none"> cannot satisfy expected_labels=["A"]
    g_c = svg_sanitize.run_gate1_checks(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="20" cy="20" r="10"/><text x="50" y="60" fill="none">A</text></svg>',
        expected_labels=["A"],
    )
    assert g_c["passed"] is False and "missing_label:A" in g_c["blocking_errors"]

    # D. Quadratic Bezier curve bulging to y=125 outside viewBox (0..100) -> out_of_viewbox
    g_d = svg_sanitize.run_gate1_checks(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M 10 50 Q 50 200 90 50" fill="none" stroke="black"/></svg>'
    )
    assert g_d["passed"] is False and "out_of_viewbox" in g_d["blocking_errors"]
    assert g_d["content_bounds"] is not None and g_d["content_bounds"][3] >= 124.0

    # E. Incomplete path arguments rejected deterministically with SVGSanitizeError
    with pytest.raises(svg_sanitize.SVGSanitizeError):
        svg_sanitize.run_gate1_checks(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M 10 50 Q 50 200" stroke="black"/></svg>'
        )


def test_r4_p1_01_receipt_ownership_and_cross_tenant_failure_isolation() -> None:
    """R4-P1-01: Same SVG across two tenants MUST stay isolated; receipt cannot cross tenants."""
    client = TestClient(app)
    code = "c = Canvas()\nc.circle((0, 0), 1.5)"

    # Tenant A renders valid circle (no label required) -> passes & gets signed receipt
    r_a = client.post("/v2/diagram/render-code", json={"code": code, "render_png": False, "tenant_id": "tenant_a", "job_id": "job_a"})
    assert r_a.status_code == 200 and r_a.json()["gate1"]["passed"] is True
    svg = r_a.json()["svg"]
    rcpt_a = r_a.json()["gate1_receipt"]
    assert rcpt_a

    # Tenant B renders SAME SVG requiring label "A" -> fails for tenant_b
    r_b = client.post(
        "/v2/diagram/render-code",
        json={"code": code, "render_png": False, "tenant_id": "tenant_b", "job_id": "job_b", "expected_labels": ["A"]},
    )
    assert r_b.status_code == 200 and r_b.json()["gate1"]["passed"] is False and r_b.json()["gate1_receipt"] is None

    # Tenant A's receipt MUST be rejected under Tenant B (ownership mismatch)
    r_cross = client.post(
        "/v2/pdf/render-svg",
        json={"svg": svg, "tenant_id": "tenant_b", "job_id": "job_b", "gate1_receipt": rcpt_a, "require_receipt": True},
    )
    assert r_cross.status_code == 422 and r_cross.json()["error_code"] == "INVALID_GATE1_RECEIPT"

    # Tenant B omitting expected_labels is STILL blocked for tenant_b
    r_b_omit = client.post("/v2/pdf/render-svg", json={"svg": svg, "tenant_id": "tenant_b", "job_id": "job_b"})
    assert r_b_omit.status_code == 422 and r_b_omit.json()["error_code"] == "GATE1_FAILED"

    # Tenant A's valid candidate is NOT polluted by Tenant B's failure -> formal PDF succeeds!
    r_a_pdf = client.post(
        "/v2/pdf/render-svg",
        json={"svg": svg, "tenant_id": "tenant_a", "job_id": "job_a", "gate1_receipt": rcpt_a, "require_receipt": True},
    )
    assert r_a_pdf.status_code == 200


def test_r4_p1_02_collinear_path_invisible_tspan_and_alpha_zero_hex() -> None:
    """R4-P1-02: All 3 Astra resvg pixel-diff counterexamples MUST fail Gate 1 and /v2/pdf/render-svg."""
    client = TestClient(app)

    # A. Zero-area single line path with no stroke
    svg_a = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M 10 10 L 90 10"/></svg>'
    g_a = svg_sanitize.run_gate1_checks(svg_a)
    assert g_a["passed"] is False and "empty_geometry" in g_a["blocking_errors"]
    assert client.post("/v2/pdf/render-svg", json={"svg": svg_a}).status_code == 422

    # B. Invisible <tspan fill="none">A</tspan> cannot satisfy expected_labels=["A"]
    svg_b = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="20" cy="20" r="10"/><text x="50" y="60"><tspan fill="none">A</tspan></text></svg>'
    g_b = svg_sanitize.run_gate1_checks(svg_b, expected_labels=["A"])
    assert g_b["passed"] is False and "missing_label:A" in g_b["blocking_errors"]
    assert client.post("/v2/pdf/render-svg", json={"svg": svg_b, "expected_labels": ["A"]}).status_code == 422

    # C. Embedded alpha-zero hex color #00000000
    svg_c = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="20" cy="20" r="10" fill="#00000000"/></svg>'
    g_c = svg_sanitize.run_gate1_checks(svg_c)
    assert g_c["passed"] is False and "empty_geometry" in g_c["blocking_errors"]
    assert client.post("/v2/pdf/render-svg", json={"svg": svg_c}).status_code == 422


def test_r5_p1_01_same_job_audit_state_never_contradicts_issued_receipt() -> None:
    """R5-P1-01: Same (tenant, job, svg) uses unified effective requirements on both render-code and pdf/render-svg."""
    client = TestClient(app)
    code = "c = Canvas()\nc.circle((0, 0), 1.2)"

    # 1-2. Initial pass without label requirement -> receipt exports 200
    r1 = client.post("/v2/diagram/render-code", json={"code": code, "render_png": False, "tenant_id": "t_r5", "job_id": "j_r5"})
    assert r1.status_code == 200 and r1.json()["gate1"]["passed"] is True and r1.json()["gate1_receipt"]
    svg = r1.json()["svg"]
    rcpt1 = r1.json()["gate1_receipt"]
    assert client.post("/v2/pdf/render-svg", json={"svg": svg, "tenant_id": "t_r5", "job_id": "j_r5", "gate1_receipt": rcpt1, "require_receipt": True}).status_code == 200

    # 3. Same (tenant, job) adds requirement expected_labels=["A"] -> fails
    r3 = client.post(
        "/v2/diagram/render-code",
        json={"code": code, "render_png": False, "tenant_id": "t_r5", "job_id": "j_r5", "expected_labels": ["A"]},
    )
    assert r3.status_code == 200 and r3.json()["gate1"]["passed"] is False and r3.json()["gate1_receipt"] is None

    # 4-5. Re-running render-code on SAME (tenant, job) without expected_labels MUST NOT issue a contradictory passing receipt!
    r5 = client.post("/v2/diagram/render-code", json={"code": code, "render_png": False, "tenant_id": "t_r5", "job_id": "j_r5"})
    assert r5.status_code == 200 and r5.json()["gate1"]["passed"] is False and r5.json()["gate1_receipt"] is None
    assert "missing_label:A" in r5.json()["gate1"]["blocking_errors"]

    # 6. A fresh job_id under the same tenant is an independent audit scope -> passes & exports cleanly
    r6 = client.post("/v2/diagram/render-code", json={"code": code, "render_png": False, "tenant_id": "t_r5", "job_id": "j_r5_new"})
    assert r6.status_code == 200 and r6.json()["gate1"]["passed"] is True and r6.json()["gate1_receipt"]
    assert client.post(
        "/v2/pdf/render-svg",
        json={"svg": r6.json()["svg"], "tenant_id": "t_r5", "job_id": "j_r5_new", "gate1_receipt": r6.json()["gate1_receipt"], "require_receipt": True},
    ).status_code == 200


def test_r5_p1_02_per_subpath_fill_area_and_resvg_ink_pixel_guard() -> None:
    """R5-P1-02: Multi-subpath zero-area unstroked paths & all-white renders are rejected by Gate 1 + resvg ink check."""
    client = TestClient(app)

    # 1. Two independent unstroked line subpaths -> REJECTED (no cross-subpath fake area!)
    svg_two_lines = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M 10 10 L 90 10 M 10 30 L 90 30"/></svg>'
    g1 = svg_sanitize.run_gate1_checks(svg_two_lines)
    assert g1["passed"] is False and "empty_geometry" in g1["blocking_errors"]
    assert client.post("/v2/pdf/render-svg", json={"svg": svg_two_lines}).status_code == 422

    # 2. Three independent unstroked line subpaths -> REJECTED
    svg_three_lines = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M 10 10 L 90 10 M 10 30 L 90 30 M 10 50 L 90 50"/></svg>'
    assert svg_sanitize.run_gate1_checks(svg_three_lines)["passed"] is False
    assert client.post("/v2/pdf/render-svg", json={"svg": svg_three_lines}).status_code == 422

    # 3. Two independent STROKED line subpaths -> PASSED
    svg_stroked = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M 10 10 L 90 10 M 10 30 L 90 30" stroke="#111827" fill="none"/></svg>'
    assert svg_sanitize.run_gate1_checks(svg_stroked)["passed"] is True
    assert client.post("/v2/pdf/render-svg", json={"svg": svg_stroked}).status_code == 200

    # 4. Single triangle subpath with fill area -> PASSED
    svg_tri = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M 10 10 L 90 10 L 50 80 Z" fill="#111827"/></svg>'
    assert svg_sanitize.run_gate1_checks(svg_tri)["passed"] is True
    assert client.post("/v2/pdf/render-svg", json={"svg": svg_tri}).status_code == 200

    # 5. Mixed valid filled triangle + degenerate line subpath -> PASSED
    svg_mixed = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M 10 10 L 90 10 M 10 20 L 90 20 L 50 80 Z" fill="#111827"/></svg>'
    assert svg_sanitize.run_gate1_checks(svg_mixed)["passed"] is True

    # 6. Pure-white circle on white background (empirically 0 non-white ink pixels in resvg) -> REJECTED (blank_render)!
    svg_white_on_white = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="20" fill="#ffffff"/></svg>'
    r_blank = client.post("/v2/pdf/render-svg", json={"svg": svg_white_on_white})
    assert r_blank.status_code == 422 and "blank_render" in r_blank.json()["detail"]


def test_r6_p1_01_requirements_overflow_never_silently_drops_panels() -> None:
    """R6-P1-01: Merging >12 panels (pushing Chinese '图1' past cap) MUST return 422 GATE1_REQUIREMENTS_OVERFLOW."""
    from diagram_sandbox.gate1_receipt import record_failed_candidate

    client = TestClient(app)
    code = "c = Canvas()\nc.circle((0, 0), 1.2)"

    # 1. Fail candidate on required Chinese panel '图1'
    r_fail = client.post(
        "/v2/diagram/render-code",
        json={"code": code, "render_png": False, "tenant_id": "t_r6", "job_id": "j_r6", "expected_panels": ["图1"]},
    )
    assert r_fail.status_code == 200 and r_fail.json()["gate1"]["passed"] is False and r_fail.json()["gate1_receipt"] is None
    svg = r_fail.json()["svg"]
    sha = r_fail.json()["sanitized_sha256"]

    # 2. Try to stuff 12 ASCII panels ('a01'..'a12', which sort BEFORE '图1') on /v2/pdf/render-svg -> MUST reject 422!
    ascii_12 = [f"a{i:02d}" for i in range(1, 13)]
    r_pdf_stuff = client.post(
        "/v2/pdf/render-svg",
        json={"svg": svg, "tenant_id": "t_r6", "job_id": "j_r6", "expected_panels": ascii_12},
    )
    assert r_pdf_stuff.status_code == 422 and r_pdf_stuff.json()["error_code"] == "GATE1_REQUIREMENTS_OVERFLOW"

    # 3. Same stuffing on /v2/diagram/render-code -> MUST reject 422 (no receipt issued)!
    r_code_stuff = client.post(
        "/v2/diagram/render-code",
        json={"code": code, "render_png": False, "tenant_id": "t_r6", "job_id": "j_r6", "expected_panels": ascii_12},
    )
    assert r_code_stuff.status_code == 422 and r_code_stuff.json()["error_code"] == "GATE1_REQUIREMENTS_OVERFLOW"

    # 4. Latching overflow in record_failed_candidate permanently blocks even empty-panel PDF export
    record_failed_candidate(sha, expected_labels=[], expected_panels=ascii_12, tenant_id="t_r6", job_id="j_r6")
    r_after = client.post("/v2/pdf/render-svg", json={"svg": svg, "tenant_id": "t_r6", "job_id": "j_r6"})
    assert r_after.status_code == 422 and r_after.json()["error_code"] == "GATE1_REQUIREMENTS_OVERFLOW"


def test_r7_p1_01_route_overflow_latches_and_blocks_subsequent_empty_calls() -> None:
    """R7-P1-01: Overflow on real FastAPI route latches overflowed=True without manual helper calls."""
    client = TestClient(app)
    code = "c = Canvas()\nc.circle((0, 0), 1.3)"

    # 1. Fail candidate on panel '图1' via real route
    r1 = client.post(
        "/v2/diagram/render-code",
        json={"code": code, "render_png": False, "tenant_id": "t_r7", "job_id": "j_r7", "expected_panels": ["图1"]},
    )
    assert r1.status_code == 200 and r1.json()["gate1"]["passed"] is False
    svg = r1.json()["svg"]

    # 2. Trigger merged overflow (>12 panels) via real /v2/pdf/render-svg route -> 422 & latches overflowed=True
    ascii_12 = [f"p{i:02d}" for i in range(1, 13)]
    r_ovf = client.post("/v2/pdf/render-svg", json={"svg": svg, "tenant_id": "t_r7", "job_id": "j_r7", "expected_panels": ascii_12})
    assert r_ovf.status_code == 422 and r_ovf.json()["error_code"] == "GATE1_REQUIREMENTS_OVERFLOW"

    # 3. Subsequent empty-panel calls to BOTH /v2/diagram/render-code AND /v2/pdf/render-svg MUST stay 422!
    r_code_after = client.post("/v2/diagram/render-code", json={"code": code, "render_png": False, "tenant_id": "t_r7", "job_id": "j_r7"})
    assert r_code_after.status_code == 422 and r_code_after.json()["error_code"] == "GATE1_REQUIREMENTS_OVERFLOW"
    r_pdf_after = client.post("/v2/pdf/render-svg", json={"svg": svg, "tenant_id": "t_r7", "job_id": "j_r7"})
    assert r_pdf_after.status_code == 422 and r_pdf_after.json()["error_code"] == "GATE1_REQUIREMENTS_OVERFLOW"

    # 4. Fresh job_id under same tenant is unaffected -> passes & exports PDF
    r_new = client.post("/v2/diagram/render-code", json={"code": code, "render_png": False, "tenant_id": "t_r7", "job_id": "j_r7_fresh"})
    assert r_new.status_code == 200 and r_new.json()["gate1"]["passed"] is True and r_new.json()["gate1_receipt"]
    r_new_pdf = client.post(
        "/v2/pdf/render-svg",
        json={"svg": r_new.json()["svg"], "tenant_id": "t_r7", "job_id": "j_r7_fresh", "gate1_receipt": r_new.json()["gate1_receipt"], "require_receipt": True},
    )
    assert r_new_pdf.status_code == 200


def test_p1_08_canvas_equal_aspect_invariants() -> None:
    """P1-08: Default Canvas uses uniform equal-aspect scaling so circles stay <circle>."""
    c = hb_draw.Canvas(width=420, height=320, xmin=-5, xmax=5, ymin=-4, ymax=4)
    c.circle((0, 0), 1.0)
    svg = c.to_svg()
    assert "<circle " in svg and "<ellipse " not in svg
    assert abs(c._sx - c._sy) < 1e-9


def test_p1_06_bundled_fonts_cover_math_glyphs_and_block_missing() -> None:
    """P1-06: Dual font bundle covers ∼, ², ³, ₁, ₂; missing glyph rejected by /v2/pdf/render-svg."""
    svg_math = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100">'
        '<line x1="10" y1="20" x2="180" y2="20" stroke="#111827"/>'
        '<text x="100" y="60" font-size="14" text-anchor="middle">△ABC∼△DEF x²+y³ a₁b₂</text>'
        "</svg>"
    )
    cov = render_pipeline.check_glyph_coverage(svg_math)
    assert cov["zero_tofu"] is True, cov
    assert "NotoSansCJKSC-Subset.otf" in cov["loaded_fonts"]
    assert "STIXTwoMath-Regular.otf" in cov["loaded_fonts"]

    # Unbundled rare Unicode glyph MUST be rejected on formal PDF endpoint
    client = TestClient(app)
    svg_missing = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100">'
        '<line x1="10" y1="20" x2="180" y2="20" stroke="#111827"/>'
        '<text x="100" y="60" font-size="14" text-anchor="middle">\U00020000</text>'
        "</svg>"
    )
    r = client.post("/v2/pdf/render-svg", json={"svg": svg_missing})
    assert r.status_code == 422
    assert r.json()["error_code"] == "MISSING_GLYPHS"


def test_p1_05_pre_parse_body_budgets_and_70kb_svg() -> None:
    """P1-05: 70 KB SVG succeeds on /v2/pdf/render-svg (no 65 KB 413); >160 KB rejected pre-parse."""
    client = TestClient(app)
    # Build ~70 KB valid SVG with < 2000 nodes
    seg = '<line x1="10" y1="10" x2="90" y2="90" stroke="#111827" stroke-width="1.2"/>'
    svg_70k = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' + (seg * 950) + "</svg>"
    assert 66_000 < len(svg_70k.encode("utf-8")) < 95_000
    r_ok = client.post("/v2/pdf/render-svg", json={"svg": svg_70k})
    assert r_ok.status_code == 200, r_ok.text

    # Oversized body > 160 KB rejected with HTTP 413 by ASGI pre-parse guard
    r_413 = client.post(
        "/v2/pdf/render-svg",
        content=b'{"svg":"' + (b"x" * 170_000) + b'"}',
        headers={"Content-Type": "application/json"},
    )
    assert r_413.status_code == 413


@pytest.mark.parametrize("prob", FIVE_PROBLEMS, ids=[str(p["id"]) for p in FIVE_PROBLEMS])
def test_five_geometry_problems_end_to_end_and_vector_pdf(prob: dict[str, object]) -> None:
    """All 5 real problems pass Gate 1, zero tofu, 0 collisions, and produce true-vector single-page PDF."""
    client = TestClient(app)
    resp = client.post(
        "/v2/diagram/render-code",
        json={
            "code": prob["code"],
            "render_png": True,
            "zoom": 2.0,
            "expected_labels": prob["expected_labels"],
            "expected_panels": prob["expected_panels"],
        },
    )
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["gate1"]["passed"] is True, data["gate1"]
    assert data["gate1"]["text_collisions"] == [], data["gate1"]
    assert data["glyph_coverage"]["zero_tofu"] is True, data["glyph_coverage"]
    assert data["landlock"] == "enforced_zero_fs"
    png_bytes = base64.b64decode(data["png_b64"])
    assert png_bytes.startswith(b"\x89PNG\r\n\x1a\n")

    pdf_resp = client.post("/v2/pdf/render-svg", json={"svg": data["svg"], "title": prob["title"]})
    assert pdf_resp.status_code == 200, pdf_resp.text
    pdf_data = pdf_resp.json()
    pdf_bytes = base64.b64decode(pdf_data["pdf_b64"])
    assert pdf_bytes.startswith(b"%PDF-") and pdf_data["pdf_bytes"] == len(pdf_bytes)

    # R2-P2-03: Parse PDF in memory and verify single page, valid rect, non-background vector drawings
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    try:
        assert len(doc) == 1
        page = doc[0]
        assert page.rect.width > 50 and page.rect.height > 50
        non_bg = [
            d for d in page.get_drawings()
            if not (abs(d["rect"].width - page.rect.width) < 2 and abs(d["rect"].height - page.rect.height) < 2)
        ]
        assert len(non_bg) >= 3, f"Expected >=3 non-background vector drawings, got {len(non_bg)}"
    finally:
        doc.close()


def test_pdf_file_output_scoped_and_no_overwrite(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HONGBI_WORK_DIR", str(tmp_path))
    client = TestClient(app)
    svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><line x1="10" y1="10" x2="90" y2="90" stroke="#111827"/></svg>'
    r1 = client.post(
        "/v2/pdf/render-svg",
        json={"svg": svg, "title": "测试", "tenant_id": "t1", "job_id": "j9", "output_rel_key": "out.pdf"},
    )
    assert r1.status_code == 200, r1.text
    assert r1.json()["output_rel_key"] == "tenants/t1/jobs/j9/out.pdf"
    assert (tmp_path / "tenants/t1/jobs/j9/out.pdf").read_bytes().startswith(b"%PDF-")

    r2 = client.post(
        "/v2/pdf/render-svg",
        json={"svg": svg, "title": "测试", "tenant_id": "t1", "job_id": "j9", "output_rel_key": "out.pdf"},
    )
    assert r2.status_code == 409
    assert r2.json()["error_code"] == "OUTPUT_ALREADY_EXISTS"
