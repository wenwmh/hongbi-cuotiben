import os
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw

from app import app
from crop_edge_pad import expand_crop_rect_for_edge_ink


# @regression HB-REG-P0-HARNESS-20261231
def test_geometry_witness_verifies_chen_yanxin_lemmas_and_falsifies_hallucinations() -> None:
    client = TestClient(app)
    construction_code = """
def build(t):
    O = pt(0.0, 0.0)
    A = pt(0.0, 1.0)
    B = pt(0.0, -1.0)
    x_c = sqrt(1.0 - t * t)
    C = pt(-x_c, t)
    D = pt(x_c, t)
    theta_d_deg = degrees(atan2(D[1], D[0]))
    G = circle_pt(O, 1.0, 0.5 * (90.0 + theta_d_deg))
    E = line_intersect(C, G, A, B)
    F = line_intersect(C, G, A, D)
    P = line_intersect(A, G, C, D)
    return {"O": O, "A": A, "B": B, "C": C, "D": D, "E": E, "F": F, "G": G, "P": P}
""".strip()

    base_req = {
        "construction_code": construction_code,
        "sample_params": [-0.25, 0.15, 0.45],
        "invariants": [
            "check_on_circle(G, O, 1.0)",
            "check_perp(C, D, A, B)",
            "check_eq(dist(A, G), dist(D, G))",
        ],
        "propositions": [
            "check_congruent_tri(G, A, C, G, D, P)",
            "check_eq(dist(E, C), dist(E, D))",
            "check_similar_tri(A, G, D, C, E, D)",
        ],
    }

    ok_resp = client.post(
        "/v2/math/verify-witness",
        json={
            **base_req,
            "queries": [{
                "name": "CE_over_DG",
                "param_defs": {"k": "dist(C, D) / dist(D, P)"},
                "measured_expr": "dist(C, E) / dist(D, G)",
                "candidate_expr": "k",
            }],
        },
    )
    assert ok_resp.status_code == 200
    ok_data = ok_resp.json()
    assert ok_data["invariants_passed"] is True
    assert ok_data["all_queries_verified"] is True
    assert all(p["holds"] is True for p in ok_data["propositions"])
    assert ok_data["math_gate_receipt"].startswith("math-v1.")

    for bad_expr in ["sqrt(1 - k**2)", "math.sqrt(1 - k**2)", "k / sqrt(k + 2)", "k**2 / (k + 2)", "dist(C, E) / dist(D, G)"]:
        bad_resp = client.post(
            "/v2/math/verify-witness",
            json={
                **base_req,
                "queries": [{
                    "name": "CE_over_DG",
                    "param_defs": {"k": "dist(C, D) / dist(D, P)"},
                    "measured_expr": "dist(C, E) / dist(D, G)",
                    "candidate_expr": bad_expr,
                }],
            },
        )
        assert bad_resp.status_code == 200
        bad_data = bad_resp.json()
        assert bad_data["all_queries_verified"] is False
        assert bad_data["math_gate_receipt"] is None
        assert bad_data["queries"][0]["counterexample"] is not None

    # Benign `import math` and explicit null optional fields must succeed cleanly without HTTP 422
    import_resp = client.post(
        "/v2/math/verify-witness",
        json={
            "construction_code": "import math\nfrom math import sqrt\n" + construction_code,
            "sample_params": [-0.25, 0.15, 0.45],
            "invariants": ["check_on_circle(G, O, 1.0)"],
            "queries": [{
                "name": "const_check",
                "param_defs": None,
                "measured_expr": "dist(O, A)",
                "candidate_expr": "math.sqrt(1.0)",
            }],
            "propositions": None,
        },
    )
    assert import_resp.status_code == 200
    assert import_resp.json()["ok"] is True
    assert import_resp.json()["all_queries_verified"] is True

    # Invalid construction script returns HTTP 200 with structured actionable `error` text for LLM self-repair
    err_resp = client.post(
        "/v2/math/verify-witness",
        json={
            "construction_code": "x = 1",
            "sample_params": [1.0, 2.0, 3.0],
            "invariants": ["check_eq(1, 1)"],
        },
    )
    assert err_resp.status_code == 200
    err_data = err_resp.json()
    assert err_data["ok"] is False
    assert "def build(t):" in err_data["error"]


# @regression HB-REG-P0-HARNESS-20261231
def test_verify_step_chain_handles_chained_equality_and_inv_trig() -> None:
    client = TestClient(app)
    chain_resp = client.post(
        "/math/step-chain",
        json={
            "steps": ["2*(x + 3) = 2*x + 6 = 10", "2*x = 4", "x = 2"],
            "variables": ["x"],
        },
    )
    assert chain_resp.status_code == 200
    chain_data = chain_resp.json()
    assert chain_data["all_equivalent"] is True
    assert chain_data["first_error_index"] is None

    trig_resp = client.post(
        "/math/script",
        json={
            "script": "res = simplify(asin(Rational(1, 2)) + acos(Rational(1, 2)) - pi/2)\nprint(res)",
        },
    )
    assert trig_resp.status_code == 200
    assert trig_resp.json()["stdout"].strip() == "0"


# @regression HB-REG-P0-HARNESS-20261231
def test_crop_edge_pad_expands_border_crossed_ink_and_caps_1024(tmp_path, monkeypatch) -> None:
    img = Image.new("RGB", (2400, 3200), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    for x in range(420, 1820, 35):
        draw.rectangle([x, 780, x + 6, 820], fill=(20, 20, 20))
        draw.rectangle([x, 2380, x + 6, 2420], fill=(20, 20, 20))
    left, top, right, bottom = expand_crop_rect_for_edge_ink(img, (300, 800, 2100, 2400))
    assert top < 800
    assert bottom > 2400
    assert left == 300 and right == 2100

    data_dir = tmp_path / "data"
    work_dir = tmp_path / "work"
    data_dir.mkdir(parents=True, exist_ok=True)
    work_dir.mkdir(parents=True, exist_ok=True)
    src = work_dir / "big_page.jpg"
    img.save(src, format="JPEG", quality=90)
    monkeypatch.setenv("HONGBI_DATA_DIR", str(data_dir))
    monkeypatch.setenv("HONGBI_WORK_DIR", str(work_dir))

    client = TestClient(app)
    resp = client.post(
        "/v2/image/crop-slice",
        json={
            "operation": "crop_and_zoom",
            "source_root": "work",
            "source_key": "big_page.jpg",
            "output_rel_key": "out_crop.jpg",
            "bbox": [50, 100, 950, 900],
        },
    )
    assert resp.status_code == 200
    out_meta = resp.json()
    assert max(out_meta["width"], out_meta["height"]) <= 1024
    assert os.path.exists(work_dir / "out_crop.jpg")


# @regression HB-REG-CARBON-AUDIT-20270101
def test_verify_receipt_endpoint_accepts_valid_and_rejects_tampered() -> None:
    client = TestClient(app)
    w_resp = client.post(
        "/v2/math/verify-witness",
        json={
            "construction_code": "def build(t):\n    return {'O': pt(0.0, 0.0), 'A': circle_pt(pt(0.0, 0.0), 2.0, t)}",
            "sample_params": [25.0, 60.0, 135.0],
            "invariants": ["check_on_circle(A, O, 2.0)"],
            "queries": [{
                "name": "radius",
                "measured_expr": "dist(O, A)",
                "candidate_expr": "2.0",
            }],
        },
    )
    assert w_resp.status_code == 200
    receipt = w_resp.json()["math_gate_receipt"]
    assert receipt and receipt.startswith("math-v1.")

    ok_vr = client.post("/v2/math/verify-receipt", json={"receipt": receipt})
    assert ok_vr.status_code == 200
    assert ok_vr.json()["ok"] is True
    assert ok_vr.json()["valid"] is True

    tampered = receipt[:-4] + ("0000" if not receipt.endswith("0000") else "ffff")
    bad_vr = client.post("/v2/math/verify-receipt", json={"receipt": tampered})
    assert bad_vr.status_code == 200
    assert bad_vr.json()["valid"] is False


# @regression HB-REG-CARBON-WAVE3-20270101
def test_geometry_witness_proof_only_receipt_and_falsified_proposition_block() -> None:
    client = TestClient(app)
    proof_code = """
def build(t):
    O = pt(0.0, 0.0)
    A = pt(0.0, 1.0)
    B = pt(0.0, -1.0)
    x_c = sqrt(1.0 - t * t)
    C = pt(-x_c, t)
    D = pt(x_c, t)
    theta_d_deg = degrees(atan2(D[1], D[0]))
    G = circle_pt(O, 1.0, 0.5 * (90.0 + theta_d_deg))
    P = line_intersect(A, G, C, D)
    return {"O": O, "A": A, "B": B, "C": C, "D": D, "G": G, "P": P}
""".strip()

    # Pure proof (queries=[], all propositions hold) MUST receive a valid receipt with normalized question_no.
    proof_resp = client.post(
        "/v2/math/verify-witness",
        json={
            "question_no": "第 23（1）题",
            "construction_code": proof_code,
            "sample_params": [-0.25, 0.15, 0.45],
            "invariants": ["check_on_circle(G, O, 1.0)", "check_perp(C, D, A, B)"],
            "queries": [],
            "propositions": ["check_congruent_tri(G, A, C, G, D, P)"],
        },
    )
    assert proof_resp.status_code == 200
    p_data = proof_resp.json()
    assert p_data["ok"] is True
    assert p_data["question_no"] == "23(1)"
    assert p_data["invariants_passed"] is True
    assert p_data["all_queries_verified"] is False
    assert p_data["all_propositions_verified"] is True
    assert p_data["verified_propositions"] == ["check_congruent_tri(G, A, C, G, D, P)"]
    assert p_data["falsified_propositions"] == []
    receipt = p_data["math_gate_receipt"]
    assert receipt and receipt.startswith("math-v1.")

    vr = client.post("/v2/math/verify-receipt", json={"receipt": receipt})
    assert vr.status_code == 200
    claims = vr.json()["claims"]
    assert vr.json()["valid"] is True
    assert claims["question_no"] == "23(1)"
    assert claims["verified_propositions"] == ["check_congruent_tri(G, A, C, G, D, P)"]
    assert claims["verified_proposition_count"] == 1
    assert claims["falsified_propositions"] == []

    # Query passes BUT a proposition is falsified -> MUST NOT issue receipt!
    mixed_resp = client.post(
        "/v2/math/verify-witness",
        json={
            "question_no": "23(2)",
            "construction_code": proof_code,
            "sample_params": [-0.25, 0.15, 0.45],
            "invariants": ["check_on_circle(G, O, 1.0)", "check_perp(C, D, A, B)"],
            "queries": [{"name": "r", "measured_expr": "dist(O, G)", "candidate_expr": "1.0"}],
            "propositions": ["check_eq(dist(O, G), 2.5)"],
        },
    )
    assert mixed_resp.status_code == 200
    m_data = mixed_resp.json()
    assert m_data["all_queries_verified"] is True
    assert m_data["all_propositions_verified"] is False
    assert m_data["falsified_propositions"] == ["check_eq(dist(O, G), 2.5)"]
    assert m_data["math_gate_receipt"] is None

    # Empty queries AND empty propositions -> MUST NOT issue receipt!
    empty_resp = client.post(
        "/v2/math/verify-witness",
        json={
            "construction_code": proof_code,
            "sample_params": [-0.25, 0.15, 0.45],
            "invariants": ["check_on_circle(G, O, 1.0)"],
        },
    )
    assert empty_resp.status_code == 200
    assert empty_resp.json()["math_gate_receipt"] is None

