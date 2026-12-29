import os
from pathlib import Path
import subprocess
import sys

from fastapi.testclient import TestClient

from app import app
from diagram_sandbox import svg_sanitize


# @regression HB-REG-REAL-E2E-20261229
def test_draft_labels_are_advisory_only_for_isolated_differences() -> None:
    client = TestClient(app)
    body = {
        "code": "c=Canvas()\nc.circle((0,0),1)\nc.text(2,2,'O')\nc.text(-2,2,'X')",
        "job_id": "draft-labels",
        "required_diagram_labels": ["E", "O"],
        "allowed_labels": ["A"],
    }
    resp = client.post("/v2/diagram/render-code", json=body)
    assert resp.status_code == 200
    result = resp.json()
    assert result["gate1"]["passed"] and result["png_b64"] and result["gate1_receipt"]
    assert result["gate1"]["warnings"] == ["missing_label:E", "unexpected_label:X"]

    strict = client.post("/v2/diagram/render-code", json={**body, "expected_labels": ["E"]}).json()
    assert not strict["gate1"]["passed"] and not strict["gate1_receipt"]
    replay = client.post("/v2/diagram/render-code", json=body).json()
    assert not replay["gate1"]["passed"] and "missing_label:E" in replay["gate1"]["blocking_errors"]


# @regression HB-REG-REAL-E2E-20261229
def test_reject_invented_series_and_missing_panels_in_draft_review() -> None:
    svg = '<svg viewBox="0 0 500 200"><circle cx="60" cy="100" r="12" fill="black"/>'
    for index, label in enumerate(["L0", "L1", "L2", "R１", "R２", "R３"]):
        svg += f'<text x="{30 + index * 70}" y="40">{label}</text>'
    svg += "</svg>"
    result = svg_sanitize.run_gate1_checks(svg, allowed_labels=["L0", "L1", "L2"], expected_panels=["图1"])
    assert not result["passed"]
    assert {"invented_label_sequence:L", "invented_label_sequence:R", "missing_panel:图1"} <= set(result["blocking_errors"])
    known = svg_sanitize.run_gate1_checks(svg, required_diagram_labels=["L0", "L1", "L2", "R1", "R2", "R3"])
    assert known["passed"] and not known["warnings"]
    result = svg_sanitize.run_gate1_checks(svg, required_diagram_labels=["A", "B", "C"])
    assert not result["passed"] and "missing_label:C" in result["blocking_errors"]


# @regression HB-REG-REAL-E2E-20261229
def test_gate1_receipt_across_worker_restarts(tmp_path: Path) -> None:
    key = tmp_path / "state" / "persistent-key"
    env = dict(os.environ, DIAGRAM_RECEIPT_KEY_FILE=str(key), DIAGRAM_RECEIPT_SECRET="", HONGBI_GATE1_RECEIPT_SECRET="")
    issue = """
from diagram_sandbox.gate1_receipt import issue_gate1_receipt
print(issue_gate1_receipt(sanitized_sha256='a'*64, policy_version='gate1-v3',
                          expected_labels=['E'], expected_panels=['图1'], job_id='job'))
"""
    verify = """
import sys
from diagram_sandbox.gate1_receipt import verify_gate1_receipt
assert verify_gate1_receipt(sys.stdin.read(), job_id='job')['expected_labels'] == ['E']
"""
    for secret in ("   ", "  explicit-test-key "):
        env["DIAGRAM_RECEIPT_SECRET"] = secret
        receipt = subprocess.check_output([sys.executable, "-c", issue], env=env)
        env["DIAGRAM_RECEIPT_SECRET"] = secret.strip()
        if secret.strip():
            key.unlink()
        else:
            assert key.parent.stat().st_mode & 0o777 == 0o700
            assert key.stat().st_mode & 0o777 == 0o600
        subprocess.run([sys.executable, "-c", verify], input=receipt, env=env, check=True)
        assert key.exists() == (not secret.strip())
