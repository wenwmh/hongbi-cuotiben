"""FastAPI /v2/diagram/render-code and /v2/pdf/render-svg routes for diagram_sandbox."""

from __future__ import annotations

import asyncio
import base64
import time
from typing import Annotated, Any

import anyio.to_thread
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from compute_fs import get_work_dir
from diagram_sandbox.gate1_receipt import Gate1ReceiptError, Gate1RequirementsOverflowError, issue_gate1_receipt, mark_candidate_overflowed, record_failed_candidate, resolve_effective_requirements, verify_gate1_receipt
from diagram_sandbox.render_pipeline import NativeRenderError, compile_svg_to_vector_pdf_typst, rasterize_svg_resvg, verify_svg_and_gate1_isolated
from diagram_sandbox.safe_output import SafeOutputError, write_scoped_output_no_overwrite
from diagram_sandbox.sandbox_worker import run_in_sandbox
from diagram_sandbox.svg_sanitize import GATE1_POLICY_VERSION, SVGSanitizeError

MAX_CONCURRENT_SANDBOX_JOBS = 2
SEMAPHORE_ACQUIRE_TIMEOUT_SEC = 15.0

_SANDBOX_SEMAPHORE = asyncio.Semaphore(MAX_CONCURRENT_SANDBOX_JOBS)

LabelItem = Annotated[str, Field(min_length=1, max_length=64)]


class DiagramRenderCodeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    code: str = Field(min_length=1, max_length=32768)
    render_png: bool = True
    zoom: float = Field(default=2.0, ge=1.0, le=4.0)
    tenant_id: str | None = Field(default=None, min_length=1, max_length=64)
    job_id: str | None = Field(default=None, min_length=1, max_length=64)
    output_rel_key: str | None = Field(default=None, min_length=1, max_length=256)
    expected_labels: list[LabelItem] = Field(default_factory=list, max_length=32)
    required_diagram_labels: list[LabelItem] = Field(default_factory=list, max_length=32)
    allowed_labels: list[LabelItem] | None = Field(default=None, max_length=32)
    expected_panels: list[LabelItem] = Field(default_factory=list, max_length=12)
    timeout_sec: float = Field(default=4.0, ge=0.5, le=10.0)


class PDFRenderSVGRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    svg: str = Field(min_length=1, max_length=100000)
    title: str = Field(default="", max_length=200)
    tenant_id: str | None = Field(default=None, min_length=1, max_length=64)
    job_id: str | None = Field(default=None, min_length=1, max_length=64)
    output_rel_key: str | None = Field(default=None, min_length=1, max_length=256)
    expected_sha256: str | None = Field(default=None, min_length=64, max_length=64)
    expected_labels: list[LabelItem] = Field(default_factory=list, max_length=32)
    expected_panels: list[LabelItem] = Field(default_factory=list, max_length=12)
    expected_policy_version: str | None = Field(default=None, min_length=1, max_length=32)
    gate1_receipt: str | None = Field(default=None, min_length=16, max_length=4096)
    require_receipt: bool = False


class GlyphCoverageResponse(BaseModel):
    loaded_fonts: list[str]
    unique_chars: int
    missing_chars: list[str]
    zero_tofu: bool


class Gate1SummaryResponse(BaseModel):
    passed: bool
    blocking_errors: list[str]
    warnings: list[str]
    missing_labels: list[str]
    missing_panels: list[str]
    visible_geometry_count: int
    content_bounds: list[float] | None
    text_collisions: list[str]
    collision_count: int
    missing_glyphs: list[str]
    policy_version: str


class DiagramRenderCodeResponse(BaseModel):
    svg: str
    sanitized_sha256: str
    png_b64: str | None = None
    output_rel_key: str | None = None
    output_sha256: str | None = None
    output_bytes: int = 0
    width: int = 0
    height: int = 0
    glyph_coverage: GlyphCoverageResponse
    gate1: Gate1SummaryResponse
    gate1_receipt: str | None = None
    warnings: list[str]
    landlock: str
    elapsed_ms: float


class PDFRenderSVGResponse(BaseModel):
    pdf_b64: str | None = None
    output_rel_key: str | None = None
    output_sha256: str | None = None
    pdf_bytes: int
    sanitized_sha256: str
    glyph_coverage: GlyphCoverageResponse
    elapsed_ms: float


class SandboxErrorResponse(BaseModel):
    detail: str
    error_code: str


_ERROR_RESPONSES: dict[int | str, dict[str, Any]] = {
    409: {"model": SandboxErrorResponse},
    413: {"model": SandboxErrorResponse},
    422: {"model": SandboxErrorResponse},
    500: {"model": SandboxErrorResponse},
    503: {"model": SandboxErrorResponse},
    504: {"model": SandboxErrorResponse},
}


def _err(status_code: int, error_code: str, detail: str) -> JSONResponse:
    return JSONResponse({"detail": detail, "error_code": error_code}, status_code=status_code)


async def _acquire_slot() -> JSONResponse | None:
    try:
        await asyncio.wait_for(_SANDBOX_SEMAPHORE.acquire(), timeout=SEMAPHORE_ACQUIRE_TIMEOUT_SEC)
        return None
    except TimeoutError:
        return _err(503, "SANDBOX_BUSY", "diagram sandbox concurrency slots busy")


def _map_sandbox_error(err_type: str, err_msg: str) -> JSONResponse:
    if err_type == "SandboxIsolationUnavailable":
        return _err(503, "SANDBOX_ISOLATION_UNAVAILABLE", err_msg)
    if err_type == "TimeoutError":
        return _err(504, "SANDBOX_TIMEOUT", err_msg)
    if err_type == "ResourceLimitError":
        return _err(504, "SANDBOX_RESOURCE_LIMIT", err_msg)
    if err_type == "SandboxSecurityError":
        return _err(422, "SANDBOX_SECURITY_ERROR", err_msg)
    if err_type == "SVGSanitizeError":
        return _err(422, "SVG_SANITIZE_ERROR", err_msg)
    if err_type in ("ValueError", "ZeroDivisionError", "TypeError", "IndexError", "KeyError", "ArithmeticError"):
        return _err(422, "SANDBOX_EXEC_ERROR", err_msg)
    return _err(500, "SANDBOX_INTERNAL_ERROR", err_msg)


def _verify_with_effective_requirements(
    svg_str: str,
    *,
    zoom: float,
    extra_text: str,
    tenant_id: str | None,
    job_id: str | None,
    expected_labels: list[str],
    expected_panels: list[str],
    label_plan: dict[str, list[str] | None] | None = None,
    receipt_data: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], list[str], list[str]] | JSONResponse:
    try:
        verified = verify_svg_and_gate1_isolated(
            svg_str, zoom=zoom, extra_text=extra_text,
            expected_labels=expected_labels, expected_panels=expected_panels, label_plan=label_plan,
        )
    except SVGSanitizeError as exc:
        return _err(422, "SVG_SANITIZE_ERROR", str(exc))
    except NativeRenderError as exc:
        return _err(exc.status_code, exc.error_code, exc.detail)

    sha = str(verified["gate1"]["sanitized_sha256"])
    try:
        eff_labels, eff_panels = resolve_effective_requirements(
            sha, tenant_id=tenant_id, job_id=job_id,
            expected_labels=expected_labels, expected_panels=expected_panels, receipt_data=receipt_data,
        )
    except Gate1RequirementsOverflowError as exc:
        mark_candidate_overflowed(sha, tenant_id=tenant_id, job_id=job_id)
        return _err(422, "GATE1_REQUIREMENTS_OVERFLOW", str(exc))
    if eff_labels != sorted({s.strip() for s in expected_labels if s.strip()}) or eff_panels != sorted({s.strip() for s in expected_panels if s.strip()}):
        try:
            verified = verify_svg_and_gate1_isolated(
                str(verified["svg"]), zoom=zoom, extra_text=extra_text,
                expected_labels=eff_labels, expected_panels=eff_panels, label_plan=label_plan,
            )
        except SVGSanitizeError as exc:
            return _err(422, "SVG_SANITIZE_ERROR", str(exc))
        except NativeRenderError as exc:
            return _err(exc.status_code, exc.error_code, exc.detail)
    return verified, eff_labels, eff_panels


def _execute_render_code_sync(body: DiagramRenderCodeRequest) -> DiagramRenderCodeResponse | JSONResponse:
    t0 = time.perf_counter()
    if len(body.code.encode("utf-8")) > 32_768:
        return _err(422, "SANDBOX_SECURITY_ERROR", "code exceeds 32768 UTF-8 bytes")

    res = run_in_sandbox(
        body.code,
        timeout=body.timeout_sec,
        expected_labels=body.expected_labels,
        expected_panels=body.expected_panels,
    )
    if not res.get("ok"):
        return _map_sandbox_error(
            str(res.get("error_type") or "SandboxError"),
            str(res.get("error") or "diagram execution failed"),
        )

    landlock = str(res.get("landlock") or "")
    if landlock != "enforced_zero_fs":
        return _err(503, "SANDBOX_ISOLATION_UNAVAILABLE", f"landlock not enforced: {landlock}")

    # R2-P0-01 & R5-P1-01: Isolated Gate 1 with unified effective requirements
    vr = _verify_with_effective_requirements(
        str(res["svg"]),
        zoom=body.zoom if body.render_png else 1.0,
        extra_text="",
        tenant_id=body.tenant_id,
        job_id=body.job_id,
        expected_labels=body.expected_labels,
        expected_panels=body.expected_panels,
        label_plan={"required_diagram_labels": body.required_diagram_labels, "allowed_labels": body.allowed_labels},
    )
    if isinstance(vr, JSONResponse):
        return vr
    verified, eff_labels, eff_panels = vr
    clean_svg = str(verified["svg"])
    gate1 = verified["gate1"]
    glyph_cov = verified["glyph_coverage"]
    sha = str(gate1["sanitized_sha256"])

    receipt: str | None = None
    if gate1["passed"] and glyph_cov["zero_tofu"]:
        receipt = issue_gate1_receipt(
            sanitized_sha256=sha,
            policy_version=str(gate1["policy_version"]),
            expected_labels=eff_labels,
            expected_panels=eff_panels,
            tenant_id=body.tenant_id,
            job_id=body.job_id,
        )
    else:
        record_failed_candidate(
            sha,
            expected_labels=eff_labels,
            expected_panels=eff_panels,
            tenant_id=body.tenant_id,
            job_id=body.job_id,
        )
    warnings = list(gate1["warnings"]) + list(gate1["blocking_errors"])

    png_b64: str | None = None
    written_rel_key: str | None = None
    output_sha256: str | None = None
    output_bytes = 0
    width = 0
    height = 0

    if body.render_png:
        try:
            png_bytes, width, height, _ = rasterize_svg_resvg(clean_svg, zoom=body.zoom)
        except SVGSanitizeError as exc:
            return _err(422, "SVG_SANITIZE_ERROR", str(exc))
        except NativeRenderError as exc:
            return _err(exc.status_code, exc.error_code, exc.detail)

        if body.output_rel_key:
            try:
                written_rel_key, output_sha256, output_bytes = write_scoped_output_no_overwrite(
                    get_work_dir(),
                    tenant_id=body.tenant_id,
                    job_id=body.job_id,
                    output_rel_key=body.output_rel_key,
                    expected_ext=".png",
                    data=png_bytes,
                )
            except SafeOutputError as exc:
                return _err(exc.status_code, exc.error_code, exc.detail)
        else:
            png_b64 = base64.b64encode(png_bytes).decode("ascii")
            output_bytes = len(png_bytes)

    return DiagramRenderCodeResponse(
        svg=clean_svg,
        sanitized_sha256=str(gate1["sanitized_sha256"]),
        png_b64=png_b64,
        output_rel_key=written_rel_key,
        output_sha256=output_sha256,
        output_bytes=output_bytes,
        width=width,
        height=height,
        glyph_coverage=GlyphCoverageResponse(**glyph_cov),
        gate1=Gate1SummaryResponse(
            passed=bool(gate1["passed"]),
            blocking_errors=list(gate1["blocking_errors"]),
            warnings=list(gate1["warnings"]),
            missing_labels=list(gate1["missing_labels"]),
            missing_panels=list(gate1["missing_panels"]),
            visible_geometry_count=int(gate1["visible_geometry_count"]),
            content_bounds=gate1["content_bounds"],
            text_collisions=list(gate1["text_collisions"]),
            collision_count=int(gate1["collision_count"]),
            missing_glyphs=list(gate1["missing_glyphs"]),
            policy_version=str(gate1["policy_version"]),
        ),
        gate1_receipt=receipt,
        warnings=warnings,
        landlock=landlock,
        elapsed_ms=round((time.perf_counter() - t0) * 1000.0, 2),
    )


def _execute_render_svg_pdf_sync(body: PDFRenderSVGRequest) -> PDFRenderSVGResponse | JSONResponse:
    t0 = time.perf_counter()
    if len(body.svg.encode("utf-8")) > 100_000:
        return _err(422, "SVG_SANITIZE_ERROR", "svg exceeds 100000 UTF-8 bytes")
    if body.expected_policy_version and body.expected_policy_version != GATE1_POLICY_VERSION:
        return _err(
            422,
            "POLICY_VERSION_MISMATCH",
            f"expected policy {body.expected_policy_version!r} != {GATE1_POLICY_VERSION!r}",
        )
    if body.require_receipt and not body.gate1_receipt:
        return _err(422, "GATE1_RECEIPT_REQUIRED", "formal PDF export requires a signed gate1_receipt")

    receipt_data: dict[str, Any] | None = None
    merged_labels = list(body.expected_labels)
    merged_panels = list(body.expected_panels)
    if body.gate1_receipt:
        try:
            receipt_data = verify_gate1_receipt(
                body.gate1_receipt, tenant_id=body.tenant_id, job_id=body.job_id
            )
        except Gate1ReceiptError as exc:
            return _err(422, "INVALID_GATE1_RECEIPT", str(exc))
        if receipt_data.get("policy_version") != GATE1_POLICY_VERSION:
            return _err(422, "POLICY_VERSION_MISMATCH", "gate1_receipt policy_version is stale")
        merged_labels = sorted(set(merged_labels) | set(receipt_data.get("expected_labels") or []))
        merged_panels = sorted(set(merged_panels) | set(receipt_data.get("expected_panels") or []))

    # R2-P0-01 & R5-P1-01: Isolated Gate 1 with unified effective requirements
    vr = _verify_with_effective_requirements(
        body.svg,
        zoom=1.0,
        extra_text=body.title,
        tenant_id=body.tenant_id,
        job_id=body.job_id,
        expected_labels=merged_labels,
        expected_panels=merged_panels,
        receipt_data=receipt_data,
    )
    if isinstance(vr, JSONResponse):
        return vr
    verified, _, _ = vr
    clean_svg = str(verified["svg"])
    gate1 = verified["gate1"]
    glyph_cov = verified["glyph_coverage"]
    actual_sha = str(gate1["sanitized_sha256"])

    if receipt_data is not None and actual_sha != str(receipt_data.get("sha256", "")):
        return _err(422, "SVG_DIGEST_MISMATCH", "sanitized SVG digest does not match gate1_receipt")
    if body.expected_sha256 and actual_sha != body.expected_sha256.lower():
        return _err(422, "SVG_DIGEST_MISMATCH", "sanitized SVG digest does not match expected_sha256")
    if not glyph_cov["zero_tofu"]:
        return _err(422, "MISSING_GLYPHS", f"Missing glyphs in bundled fonts: {''.join(glyph_cov['missing_chars'])}")
    if not gate1["passed"]:
        return _err(422, "GATE1_FAILED", f"Gate 1 blocking errors: {', '.join(gate1['blocking_errors'])}")

    try:
        pdf_bytes, _ = compile_svg_to_vector_pdf_typst(clean_svg, title=body.title)
    except SVGSanitizeError as exc:
        return _err(422, "SVG_SANITIZE_ERROR", str(exc))
    except NativeRenderError as exc:
        return _err(exc.status_code, exc.error_code, exc.detail)

    pdf_b64: str | None = None
    written_rel_key: str | None = None
    output_sha256: str | None = None
    if body.output_rel_key:
        try:
            written_rel_key, output_sha256, _ = write_scoped_output_no_overwrite(
                get_work_dir(),
                tenant_id=body.tenant_id,
                job_id=body.job_id,
                output_rel_key=body.output_rel_key,
                expected_ext=".pdf",
                data=pdf_bytes,
            )
        except SafeOutputError as exc:
            return _err(exc.status_code, exc.error_code, exc.detail)
    else:
        pdf_b64 = base64.b64encode(pdf_bytes).decode("ascii")

    return PDFRenderSVGResponse(
        pdf_b64=pdf_b64,
        output_rel_key=written_rel_key,
        output_sha256=output_sha256,
        pdf_bytes=len(pdf_bytes),
        sanitized_sha256=str(gate1["sanitized_sha256"]),
        glyph_coverage=GlyphCoverageResponse(**glyph_cov),
        elapsed_ms=round((time.perf_counter() - t0) * 1000.0, 2),
    )


async def _run_tracked_sandbox_task(request: Request, fn: Any, body: Any) -> Any:
    """Run sync sandbox/PDF worker with cancel-safe deferred slot release (R4-P1-03)."""
    busy = await _acquire_slot()
    if busy is not None:
        return busy
    task = asyncio.create_task(anyio.to_thread.run_sync(fn, body))
    request.scope.setdefault("_pdf_pending_tasks", []).append(task)
    deferred = False
    try:
        return await asyncio.shield(task)
    finally:
        if not task.done():
            deferred = True
            released = False

            def _release_once(_fut: object) -> None:
                nonlocal released
                if not released:
                    released = True
                    _SANDBOX_SEMAPHORE.release()

            task.add_done_callback(_release_once)
        if not deferred:
            _SANDBOX_SEMAPHORE.release()


def create_diagram_sandbox_router() -> APIRouter:
    router = APIRouter()

    @router.post("/v2/diagram/render-code", response_model=DiagramRenderCodeResponse, responses=_ERROR_RESPONSES)
    async def v2_diagram_render_code(request: Request, body: DiagramRenderCodeRequest) -> Any:
        return await _run_tracked_sandbox_task(request, _execute_render_code_sync, body)

    @router.post("/v2/pdf/render-svg", response_model=PDFRenderSVGResponse, responses=_ERROR_RESPONSES)
    async def v2_pdf_render_svg(request: Request, body: PDFRenderSVGRequest) -> Any:
        return await _run_tracked_sandbox_task(request, _execute_render_svg_pdf_sync, body)

    return router
