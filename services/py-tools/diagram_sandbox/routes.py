"""FastAPI /v2/diagram/render-code and /v2/pdf/render-svg routes for diagram_sandbox."""

from __future__ import annotations

import asyncio
import base64
import time
from typing import Any

import anyio.to_thread
from fastapi import APIRouter
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from compute_fs import atomic_write_bytes, get_work_dir, resolve_sandboxed_path
from diagram_sandbox.render_pipeline import (
    check_glyph_coverage,
    compile_svg_to_vector_pdf_typst,
    rasterize_svg_resvg,
)
from diagram_sandbox.sandbox_worker import run_in_sandbox
from diagram_sandbox.svg_sanitize import SVGSanitizeError, run_gate1_checks, sanitize_svg

MAX_CONCURRENT_SANDBOX_JOBS = 2
SEMAPHORE_ACQUIRE_TIMEOUT_SEC = 15.0

_SANDBOX_SEMAPHORE = asyncio.Semaphore(MAX_CONCURRENT_SANDBOX_JOBS)


class DiagramRenderCodeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    code: str = Field(min_length=1, max_length=32768)
    render_png: bool = True
    zoom: float = Field(default=2.0, ge=1.0, le=4.0)
    output_rel_key: str | None = Field(default=None, min_length=1, max_length=512)
    expected_labels: list[str] = Field(default_factory=list, max_length=32)
    expected_panels: list[str] = Field(default_factory=list, max_length=12)
    timeout_sec: float = Field(default=4.0, ge=0.5, le=10.0)


class PDFRenderSVGRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    svg: str = Field(min_length=1, max_length=256000)
    title: str = Field(default="", max_length=200)
    output_rel_key: str | None = Field(default=None, min_length=1, max_length=512)


async def _acquire_slot() -> JSONResponse | None:
    try:
        await asyncio.wait_for(_SANDBOX_SEMAPHORE.acquire(), timeout=SEMAPHORE_ACQUIRE_TIMEOUT_SEC)
        return None
    except TimeoutError:
        return JSONResponse(
            {"detail": "diagram sandbox concurrency slots busy", "error_code": "SANDBOX_BUSY"},
            status_code=503,
        )


def _execute_render_code_sync(body: DiagramRenderCodeRequest) -> dict[str, Any] | JSONResponse:
    t0 = time.perf_counter()
    res = run_in_sandbox(
        body.code,
        timeout=body.timeout_sec,
        expected_labels=body.expected_labels,
        expected_panels=body.expected_panels,
    )
    if not res.get("ok"):
        err_type = str(res.get("error_type") or "SandboxError")
        err_msg = str(res.get("error") or "diagram execution failed")
        code_map = {
            "SandboxSecurityError": "SANDBOX_SECURITY_ERROR",
            "SVGSanitizeError": "SVG_SANITIZE_ERROR",
            "TimeoutError": "SANDBOX_TIMEOUT",
        }
        error_code = code_map.get(err_type, "SANDBOX_EXEC_ERROR")
        return JSONResponse({"detail": err_msg, "error_code": error_code}, status_code=422)

    svg_str = str(res["svg"])
    gate1 = res.get("gate1") or run_gate1_checks(
        svg_str,
        expected_labels=body.expected_labels,
        expected_panels=body.expected_panels,
    )
    warnings = list(gate1.get("warnings") or [])
    glyph_coverage = check_glyph_coverage(svg_str)
    if not glyph_coverage.get("zero_tofu", True):
        missing = "".join(glyph_coverage.get("missing_chars") or [])
        warnings.append(f"missing_glyphs:{missing}")

    png_b64: str | None = None
    written_rel_key: str | None = None
    width = 0
    height = 0
    if body.render_png:
        png_bytes, width, height, _ = rasterize_svg_resvg(svg_str, zoom=body.zoom)
        if body.output_rel_key:
            work_root = get_work_dir()
            target, rel_key = resolve_sandboxed_path(work_root, body.output_rel_key, forbid_symlinks=True)
            atomic_write_bytes(work_root, target, png_bytes)
            written_rel_key = rel_key
        else:
            png_b64 = base64.b64encode(png_bytes).decode("ascii")

    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    return {
        "svg": svg_str,
        "sanitized_sha256": str(gate1["sanitized_sha256"]),
        "png_b64": png_b64,
        "output_rel_key": written_rel_key,
        "width": width,
        "height": height,
        "glyph_coverage": glyph_coverage,
        "warnings": warnings,
        "landlock": str(res.get("landlock") or "unknown"),
        "elapsed_ms": round(elapsed_ms, 2),
    }


def _execute_render_svg_pdf_sync(body: PDFRenderSVGRequest) -> dict[str, Any] | JSONResponse:
    t0 = time.perf_counter()
    try:
        clean_svg = sanitize_svg(body.svg)
        gate1 = run_gate1_checks(clean_svg)
    except SVGSanitizeError as exc:
        return JSONResponse({"detail": str(exc), "error_code": "SVG_SANITIZE_ERROR"}, status_code=422)

    try:
        pdf_bytes, _ = compile_svg_to_vector_pdf_typst(clean_svg, title=body.title)
    except Exception as exc:
        return JSONResponse({"detail": str(exc)[:400], "error_code": "TYPST_COMPILE_ERROR"}, status_code=422)

    pdf_b64: str | None = None
    written_rel_key: str | None = None
    if body.output_rel_key:
        work_root = get_work_dir()
        target, rel_key = resolve_sandboxed_path(work_root, body.output_rel_key, forbid_symlinks=True)
        atomic_write_bytes(work_root, target, pdf_bytes)
        written_rel_key = rel_key
    else:
        pdf_b64 = base64.b64encode(pdf_bytes).decode("ascii")

    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    return {
        "pdf_b64": pdf_b64,
        "output_rel_key": written_rel_key,
        "pdf_bytes": len(pdf_bytes),
        "sanitized_sha256": str(gate1["sanitized_sha256"]),
        "elapsed_ms": round(elapsed_ms, 2),
    }


def create_diagram_sandbox_router() -> APIRouter:
    router = APIRouter()

    @router.post("/v2/diagram/render-code")
    async def v2_diagram_render_code(body: DiagramRenderCodeRequest) -> Any:
        busy = await _acquire_slot()
        if busy is not None:
            return busy
        try:
            return await anyio.to_thread.run_sync(_execute_render_code_sync, body)
        finally:
            _SANDBOX_SEMAPHORE.release()

    @router.post("/v2/pdf/render-svg")
    async def v2_pdf_render_svg(body: PDFRenderSVGRequest) -> Any:
        busy = await _acquire_slot()
        if busy is not None:
            return busy
        try:
            return await anyio.to_thread.run_sync(_execute_render_svg_pdf_sync, body)
        finally:
            _SANDBOX_SEMAPHORE.release()

    return router
