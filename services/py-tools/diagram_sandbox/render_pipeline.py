"""Lock-free SVG -> PNG (resvg-py), SVG -> Vector PDF (Typst), and isolated Gate 1 pipeline.

- Enforces SVG pixel budget (`width * height * zoom^2 <= 16 MP`) before native render.
- Executes Gate 1 verification and native resvg/Typst inside an isolated,
  wall-clock- and memory-bounded subprocess (`render_worker.py` via `proc_runner.py`).
- Requires deterministic font bundle `manifest.json` and verifies SHA-256 + families.
"""

from __future__ import annotations

import base64
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import struct
import sys
import time
from typing import Any
import xml.etree.ElementTree as ET

from diagram_sandbox.proc_runner import run_bounded_subprocess
from diagram_sandbox.svg_sanitize import SVGSanitizeError, check_render_pixel_budget

_PKG_FONTS_DIR = Path(__file__).resolve().parent / "fonts"
MAX_RENDER_STDOUT_BYTES = 6 * 1024 * 1024
DEFAULT_RENDER_TIMEOUT_SEC = 6.0


class NativeRenderError(RuntimeError):
    def __init__(self, error_code: str, detail: str, status_code: int = 500) -> None:
        super().__init__(detail)
        self.error_code = error_code
        self.detail = detail
        self.status_code = status_code


def resolve_fonts_dir(fonts_dir: str | None = None) -> str:
    """Resolve static bundled fonts directory across container and local dev/CI."""
    if fonts_dir:
        return fonts_dir
    env_dir = os.environ.get("HONGBI_FONTS_DIR", "").strip()
    if env_dir and Path(env_dir).is_dir():
        return env_dir
    if Path("/app/fonts").is_dir():
        return "/app/fonts"
    return str(_PKG_FONTS_DIR)


def _png_dimensions(png_bytes: bytes) -> tuple[int, int]:
    if len(png_bytes) >= 24 and png_bytes[:8] == b"\x89PNG\r\n\x1a\n":
        w, h = struct.unpack(">II", png_bytes[16:24])
        return int(w), int(h)
    return 0, 0


def _invoke_worker_json(payload: dict[str, Any], *, timeout: float) -> dict[str, Any]:
    worker_path = str(Path(__file__).resolve().parent / "render_worker.py")
    raw_in = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    env = {
        "RAYON_NUM_THREADS": os.environ.get("RAYON_NUM_THREADS", "2"),
        "PYTHONDONTWRITEBYTECODE": "1",
        "PATH": "/usr/bin:/bin",
    }
    res = run_bounded_subprocess(
        [sys.executable, "-I", worker_path, "--worker"],
        raw_in,
        timeout=timeout,
        max_stdout_bytes=MAX_RENDER_STDOUT_BYTES,
        env=env,
    )
    if res.timed_out:
        raise NativeRenderError("RENDER_TIMEOUT", f"Native render exceeded {timeout}s timeout", 504)
    if res.stdout_overflow or res.stderr_overflow:
        raise NativeRenderError("RENDER_OUTPUT_TOO_LARGE", "Native render output exceeded byte cap", 500)
    raw_out = res.stdout.decode("utf-8", errors="replace").strip()
    if not raw_out:
        err = res.stderr.decode("utf-8", errors="replace")[:300]
        raise NativeRenderError("RENDER_INTERNAL_ERROR", f"Render worker exited {res.returncode}: {err}", 500)
    parsed: dict[str, Any] = json.loads(raw_out)
    if not parsed.get("ok"):
        err_type = str(parsed.get("error_type") or "Error")
        err_msg = str(parsed.get("error") or "native render failed")
        if err_type == "SVGSanitizeError":
            raise SVGSanitizeError(err_msg)
        if err_type == "WorkerIsolationError":
            raise NativeRenderError("SANDBOX_ISOLATION_UNAVAILABLE", err_msg, 503)
        raise NativeRenderError("RENDER_INTERNAL_ERROR", f"{err_type}: {err_msg}", 500)
    return parsed


def verify_svg_and_gate1_isolated(
    svg_str: str,
    *,
    zoom: float = 1.0,
    extra_text: str = "",
    expected_labels: list[str] | None = None,
    expected_panels: list[str] | None = None,
    label_plan: dict[str, list[str] | None] | None = None,
    fonts_dir: str | None = None,
    timeout: float = DEFAULT_RENDER_TIMEOUT_SEC,
) -> dict[str, Any]:
    """Run SVG sanitization + bounded Gate 1 + glyph check in an isolated worker."""
    fdir = resolve_fonts_dir(fonts_dir)
    return _invoke_worker_json(
        {
            "op": "gate1",
            "svg": svg_str,
            "zoom": float(zoom),
            "extra_text": extra_text,
            "expected_labels": expected_labels or [],
            "expected_panels": expected_panels or [],
            "label_plan": label_plan,
            "fonts_dir": fdir,
        },
        timeout=timeout,
    )


def rasterize_svg_resvg(
    svg_str: str,
    *,
    fonts_dir: str | None = None,
    zoom: float = 2.0,
    timeout: float = DEFAULT_RENDER_TIMEOUT_SEC,
) -> tuple[bytes, int, int, float]:
    """Rasterize sanitized SVG to PNG bytes in an isolated worker after pixel budget check."""
    check_render_pixel_budget(svg_str, zoom)
    fdir = resolve_fonts_dir(fonts_dir)
    t0 = time.perf_counter()
    parsed = _invoke_worker_json(
        {"op": "resvg", "svg": svg_str, "fonts_dir": fdir, "zoom": float(zoom)},
        timeout=timeout,
    )
    png_bytes = base64.b64decode(parsed["data_b64"])
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    width, height = _png_dimensions(png_bytes)
    return png_bytes, width, height, elapsed_ms


def compile_svg_to_vector_pdf_typst(
    svg_str: str,
    *,
    title: str = "",
    fonts_dir: str | None = None,
    timeout: float = DEFAULT_RENDER_TIMEOUT_SEC,
) -> tuple[bytes, float]:
    """Compile a sanitized SVG into a single-page true-vector PDF via Typst worker."""
    check_render_pixel_budget(svg_str, 1.0)
    fdir = resolve_fonts_dir(fonts_dir)
    t0 = time.perf_counter()
    parsed = _invoke_worker_json(
        {"op": "typst", "svg": svg_str, "title": title, "fonts_dir": fdir},
        timeout=timeout,
    )
    pdf_bytes = base64.b64decode(parsed["data_b64"])
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    return pdf_bytes, elapsed_ms


@lru_cache(maxsize=8)
def verify_and_load_font_coverage(fonts_dir: str) -> tuple[frozenset[int], tuple[str, ...]]:
    """Require manifest.json, verify bundled fonts SHA-256 + families, and return codepoints."""
    from fontTools.ttLib import TTFont

    fdir = Path(fonts_dir)
    manifest_path = fdir / "manifest.json"
    if not manifest_path.is_file():
        raise RuntimeError(f"Bundled font manifest missing: {manifest_path}")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    expected: dict[str, dict[str, str]] = {entry["filename"]: entry for entry in manifest.get("fonts", [])}
    if not expected:
        raise RuntimeError(f"Bundled font manifest is empty: {manifest_path}")

    covered: set[int] = set()
    loaded_fonts: list[str] = []
    for fname, meta in sorted(expected.items()):
        fp = fdir / fname
        if not fp.is_file():
            raise RuntimeError(f"Required bundled font missing from {fonts_dir}: {fname}")
        actual_sha = hashlib.sha256(fp.read_bytes()).hexdigest()
        if actual_sha != meta["sha256"]:
            raise RuntimeError(f"Font SHA-256 mismatch for {fname}")
        font = TTFont(str(fp))
        try:
            family = font["name"].getDebugName(1) or ""
            if family != meta["family"]:
                raise RuntimeError(f"Font family mismatch for {fname}: got {family!r}, want {meta['family']!r}")
            cmap = font.getBestCmap() or {}
            covered.update(cmap.keys())
            loaded_fonts.append(fname)
        finally:
            font.close()

    return frozenset(covered), tuple(loaded_fonts)


def check_glyph_coverage(
    svg_str: str,
    *,
    extra_text: str = "",
    fonts_dir: str | None = None,
) -> dict[str, Any]:
    """Verify every non-whitespace glyph in SVG <text>/<tspan> (and optional title) exists in bundled fonts."""
    fdir = resolve_fonts_dir(fonts_dir)
    covered, loaded_fonts = verify_and_load_font_coverage(fdir)

    root = ET.fromstring(svg_str)  # noqa: S314 - caller passes already-sanitized SVG
    used_chars: set[str] = set()
    for el in root.iter():
        local = el.tag.split("}", 1)[-1]
        if local in ("text", "tspan"):
            for ch in "".join(el.itertext()):
                if not ch.isspace():
                    used_chars.add(ch)
    for ch in extra_text:
        if not ch.isspace():
            used_chars.add(ch)

    missing = sorted(ch for ch in used_chars if ord(ch) not in covered)
    return {
        "loaded_fonts": list(loaded_fonts),
        "unique_chars": len(used_chars),
        "missing_chars": missing,
        "zero_tofu": len(missing) == 0,
    }
