"""Gate 1 checks, 5 real geometry problem renders, and FastAPI v2 endpoint tests."""

from __future__ import annotations

import base64
from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from app import app
from diagram_sandbox import svg_sanitize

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
p1 = mp.add_panel(title="图1", xmin=-3.2, xmax=4.8, ymin=-2.0, ymax=4.4)
p1.axes(x_label="x", y_label="y", origin_label="O")
p1.plot_curve(lambda x: -0.45 * (x - 1.0) ** 2 + 3.2, -2.5, 4.4, samples=140, width=1.8)
p1.point(-1.67, 0.0, "A", pos="SW")
p1.point(3.67, 0.0, "B", pos="SE")
p1.point(1.0, 3.2, "P", pos="N")
p1.segment((1.0, 3.2), (1.0, 0.0), dashed=True, width=1.2)
p1.right_angle_mark((1.0, 0.0), (1.0, 3.2), (3.67, 0.0), size=8)

p2 = mp.add_panel(title="图2", xmin=-3.2, xmax=4.8, ymin=-2.0, ymax=4.4)
p2.axes(x_label="x", y_label="y", origin_label="O")
p2.plot_curve(lambda x: -0.45 * (x - 1.0) ** 2 + 3.2, -2.5, 4.4, samples=140, width=1.8)
p2.plot_curve(lambda x: 0.45 * (x - 1.0) ** 2 - 1.2, -2.4, 4.4, samples=140, dashed=True, width=1.6)
p2.point(1.0, 3.2, "M", pos="N")
p2.point(1.0, -1.2, "N", pos="S")
p2.math_text(2.8, 3.5, "y = ax^2 + bx + c", size=12)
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


def test_gate1_missing_labels_and_panels() -> None:
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 150">'
        '<line x1="10" y1="10" x2="180" y2="10" stroke="#111827"/>'
        '<text x="20" y="50" font-size="14">A</text>'
        '<text x="100" y="135" font-size="14">图1</text>'
        "</svg>"
    )
    res = svg_sanitize.run_gate1_checks(
        svg, expected_labels=["A", "B"], expected_panels=["图1", "备用图"]
    )
    assert res["missing_labels"] == ["B"]
    assert res["missing_panels"] == ["备用图"]
    assert "missing_label:B" in res["warnings"]
    assert "missing_panel:备用图" in res["warnings"]


def test_gate1_text_overlap_and_segment_collision() -> None:
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 150">'
        '<line x1="20" y1="80" x2="180" y2="80" stroke="#111827"/>'
        '<text x="50" y="50" font-size="14" text-anchor="middle">A</text>'
        '<text x="52" y="51" font-size="14" text-anchor="middle">B</text>'
        '<text x="100" y="83" font-size="14" text-anchor="middle">C</text>'
        "</svg>"
    )
    res = svg_sanitize.run_gate1_checks(svg)
    assert any(w.startswith("text_overlap:") for w in res["warnings"])
    assert any(w == "text_segment_collision:C" for w in res["warnings"])


@pytest.mark.parametrize("prob", FIVE_PROBLEMS, ids=[str(p["id"]) for p in FIVE_PROBLEMS])
def test_five_geometry_problems_end_to_end(prob: dict[str, object]) -> None:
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
    assert data["svg"].startswith("<svg ")
    assert len(data["sanitized_sha256"]) == 64
    assert data["width"] > 0 and data["height"] > 0
    png_bytes = base64.b64decode(data["png_b64"])
    assert png_bytes.startswith(b"\x89PNG\r\n\x1a\n")
    assert data["glyph_coverage"]["zero_tofu"] is True, data["glyph_coverage"]
    assert not any(w.startswith("missing_label:") for w in data["warnings"]), data["warnings"]
    assert not any(w.startswith("missing_panel:") for w in data["warnings"]), data["warnings"]

    pdf_resp = client.post(
        "/v2/pdf/render-svg",
        json={"svg": data["svg"], "title": prob["title"]},
    )
    assert pdf_resp.status_code == 200, pdf_resp.text
    pdf_data = pdf_resp.json()
    pdf_bytes = base64.b64decode(pdf_data["pdf_b64"])
    assert pdf_bytes.startswith(b"%PDF-")
    assert pdf_data["pdf_bytes"] == len(pdf_bytes) > 1000
    assert pdf_data["sanitized_sha256"] == data["sanitized_sha256"]


def test_v2_routes_file_output_and_error_codes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HONGBI_WORK_DIR", str(tmp_path))
    client = TestClient(app)

    # 1. Zero-copy output_rel_key for PNG & PDF
    r1 = client.post(
        "/v2/diagram/render-code",
        json={
            "code": "c = Canvas()\nc.segment((-2, 0), (2, 0))\nc.point(0, 0, 'O', pos='S')",
            "render_png": True,
            "output_rel_key": "diagrams/q1.png",
        },
    )
    assert r1.status_code == 200, r1.text
    d1 = r1.json()
    assert d1["png_b64"] is None
    assert d1["output_rel_key"] == "diagrams/q1.png"
    assert (tmp_path / "diagrams/q1.png").read_bytes().startswith(b"\x89PNG\r\n\x1a\n")

    r2 = client.post(
        "/v2/pdf/render-svg",
        json={"svg": d1["svg"], "title": "测试题", "output_rel_key": "pdfs/q1.pdf"},
    )
    assert r2.status_code == 200, r2.text
    d2 = r2.json()
    assert d2["pdf_b64"] is None
    assert d2["output_rel_key"] == "pdfs/q1.pdf"
    assert (tmp_path / "pdfs/q1.pdf").read_bytes().startswith(b"%PDF-")

    # 2. Structured 422 errors
    r_sec = client.post("/v2/diagram/render-code", json={"code": "import os\nc = Canvas()"})
    assert r_sec.status_code == 422
    assert r_sec.json()["error_code"] == "SANDBOX_SECURITY_ERROR"

    r_svg = client.post(
        "/v2/pdf/render-svg",
        json={"svg": '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'},
    )
    assert r_svg.status_code == 422
    assert r_svg.json()["error_code"] == "SVG_SANITIZE_ERROR"

    # 3. Path traversal rejection
    r_trav = client.post(
        "/v2/pdf/render-svg",
        json={"svg": d1["svg"], "output_rel_key": "../escape.pdf"},
    )
    assert r_trav.status_code in (400, 403)
