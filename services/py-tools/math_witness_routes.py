"""Landlock/seccomp isolated /v2/math/verify-witness route and HMAC MathGateReceipt."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import sys
import time
from typing import Annotated, Any

import anyio.to_thread
from fastapi import APIRouter
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator

from diagram_sandbox import gate1_receipt, proc_runner
from hb_math_geom import normalize_question_no, normalize_slot_id

MATH_WITNESS_POLICY_VERSION = "math-gate-v1"
MAX_WITNESS_IPC_BYTES = 96 * 1024
MAX_WITNESS_STDOUT_BYTES = 128 * 1024
_WORKER_SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "math_witness_worker.py")


def issue_math_witness_receipt(
    *,
    queries: list[dict[str, Any]],
    sample_count: int,
    invariant_count: int,
    tenant_id: str | None = None,
    job_id: str | None = None,
    slot_id: str | None = None,
    question_no: str | None = None,
    verified_propositions: list[str] | None = None,
    falsified_propositions: list[str] | None = None,
) -> str:
    verified_items = [
        {
            "name": str(q.get("name") or ""),
            "candidate_sha256": hashlib.sha256(str(q.get("candidate_expr") or "").encode("utf-8")).hexdigest(),
        }
        for q in queries
    ]
    v_props = [str(p) for p in (verified_propositions or [])]
    f_props = [str(p) for p in (falsified_propositions or [])]
    payload = {
        "tenant_id": (tenant_id or "").strip(),
        "job_id": (job_id or "").strip(),
        "slot_id": normalize_slot_id(slot_id),
        "question_no": normalize_question_no(question_no),
        "policy_version": MATH_WITNESS_POLICY_VERSION,
        "sample_count": int(sample_count),
        "invariant_count": int(invariant_count),
        "verified_queries": verified_items,
        "verified_propositions": v_props,
        "verified_proposition_count": len(v_props),
        "falsified_propositions": f_props,
        "landlock": "enforced_zero_fs",
        "passed": True,
    }
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
    sig = hmac.new(gate1_receipt._SIGNING_KEY, body, hashlib.sha256).hexdigest()
    b64 = base64.urlsafe_b64encode(body).decode("ascii")
    return f"math-v1.{b64}.{sig}"


def verify_math_witness_receipt(receipt: str) -> dict[str, Any]:
    parts = (receipt or "").strip().split(".")
    if len(parts) != 3 or parts[0] != "math-v1":
        raise ValueError("Malformed math_gate_receipt")
    body = base64.urlsafe_b64decode(parts[1].encode("ascii"))
    expected_sig = hmac.new(gate1_receipt._SIGNING_KEY, body, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected_sig, parts[2]):
        raise ValueError("Invalid math_gate_receipt signature")
    parsed: dict[str, Any] = json.loads(body.decode("utf-8"))
    if not parsed.get("passed") or parsed.get("policy_version") != MATH_WITNESS_POLICY_VERSION:
        raise ValueError("Receipt does not attest passing math-gate-v1")
    if parsed.get("falsified_propositions"):
        raise ValueError("Receipt contains falsified propositions")
    if len(parsed.get("verified_queries") or []) + len(parsed.get("verified_propositions") or []) == 0:
        raise ValueError("Receipt contains no verified queries or propositions")
    return parsed


class MathWitnessQueryInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=64)
    param_defs: dict[str, Annotated[str, Field(min_length=1, max_length=256)]] = Field(default_factory=dict, max_length=12)
    measured_expr: str = Field(min_length=1, max_length=512)
    candidate_expr: str = Field(min_length=1, max_length=512)

    @field_validator("param_defs", mode="before")
    @classmethod
    def _coerce_none_param_defs(cls, v: Any) -> Any:
        return {} if v is None else v


class MathWitnessVerifyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    construction_code: str = Field(min_length=1, max_length=16384)
    sample_params: list[float] = Field(min_length=3, max_length=16)
    invariants: list[Annotated[str, Field(min_length=1, max_length=512)]] = Field(min_length=1, max_length=24)
    queries: list[MathWitnessQueryInput] = Field(default_factory=list, max_length=12)
    propositions: list[Annotated[str, Field(min_length=1, max_length=512)]] = Field(default_factory=list, max_length=24)
    slot_id: str | None = Field(default=None, max_length=128)
    question_no: str | None = Field(default=None, max_length=64)
    tenant_id: str | None = Field(default=None, min_length=1, max_length=64)
    job_id: str | None = Field(default=None, min_length=1, max_length=64)
    timeout_sec: float = Field(default=3.0, ge=0.5, le=8.0)

    @field_validator("queries", "propositions", mode="before")
    @classmethod
    def _coerce_none_lists(cls, v: Any) -> Any:
        return [] if v is None else v


def run_math_witness_sandbox(payload: dict[str, Any], timeout_sec: float = 3.0) -> dict[str, Any]:
    raw_in = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    if len(raw_in) > MAX_WITNESS_IPC_BYTES:
        return {"ok": False, "error_type": "RequestTooLarge", "error": "Witness payload too large"}
    res = proc_runner.run_bounded_subprocess(
        [sys.executable, "-I", "-S", _WORKER_SCRIPT, "--worker"],
        raw_in,
        timeout=timeout_sec,
        max_stdout_bytes=MAX_WITNESS_STDOUT_BYTES,
        env={"LC_ALL": "C.UTF-8", "PYTHONUTF8": "1"},
    )
    if res.timed_out:
        return {"ok": False, "error_type": "TimeoutError", "error": "Math witness execution timed out"}
    if res.stdout_overflow:
        return {"ok": False, "error_type": "ResourceLimitError", "error": "Math witness output exceeded cap"}
    try:
        parsed: dict[str, Any] = json.loads(res.stdout.decode("utf-8"))
    except Exception:
        return {"ok": False, "error_type": "WorkerCrash", "error": "Math witness worker failed unexpectedly"}
    parsed["elapsed_ms"] = round(res.elapsed_ms, 2)
    return parsed


class MathWitnessReceiptVerifyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    receipt: str = Field(min_length=16, max_length=8192)


def create_math_witness_router() -> APIRouter:
    router = APIRouter()

    @router.post("/v2/math/verify-receipt")
    async def verify_receipt_endpoint(body: MathWitnessReceiptVerifyRequest) -> JSONResponse:
        try:
            claims = verify_math_witness_receipt(body.receipt)
        except Exception as exc:
            return JSONResponse({"ok": False, "valid": False, "error": str(exc)}, status_code=200)
        return JSONResponse({"ok": True, "valid": True, "claims": claims}, status_code=200)

    @router.post("/v2/math/verify-witness")
    async def verify_witness(body: MathWitnessVerifyRequest) -> JSONResponse:
        t0 = time.monotonic()
        norm_slot = normalize_slot_id(body.slot_id)
        norm_qno = normalize_question_no(body.question_no)
        payload = body.model_dump()
        if norm_slot:
            payload["slot_id"] = norm_slot
        if norm_qno:
            payload["question_no"] = norm_qno
        res = await anyio.to_thread.run_sync(run_math_witness_sandbox, payload, body.timeout_sec)
        if not res.get("ok"):
            et = res.get("error_type", "")
            status = 503 if et == "SandboxIsolationUnavailable" else 200
            return JSONResponse({
                "ok": False,
                "error_type": et,
                "error": res.get("error", "verification failed"),
                "landlock": res.get("landlock", ""),
                "elapsed_ms": round((time.monotonic() - t0) * 1000.0, 2),
            }, status_code=status)

        verified_props = [str(p) for p in (res.get("verified_propositions") or [])]
        falsified_props = [str(p) for p in (res.get("falsified_propositions") or [])]
        all_props_ok = bool(res.get("all_propositions_verified"))
        has_checks = (len(body.queries) + len(body.propositions)) > 0
        queries_ok = len(body.queries) == 0 or bool(res.get("all_queries_verified"))
        receipt: str | None = None
        if res.get("invariants_passed") and has_checks and queries_ok and all_props_ok and len(falsified_props) == 0:
            receipt = issue_math_witness_receipt(
                queries=[q.model_dump() for q in body.queries],
                sample_count=len(body.sample_params),
                invariant_count=len(body.invariants),
                tenant_id=body.tenant_id,
                job_id=body.job_id,
                slot_id=norm_slot,
                question_no=norm_qno,
                verified_propositions=verified_props,
                falsified_propositions=falsified_props,
            )
        res["slot_id"] = norm_slot
        res["question_no"] = norm_qno
        res["math_gate_receipt"] = receipt
        return JSONResponse(res, status_code=200)

    return router
