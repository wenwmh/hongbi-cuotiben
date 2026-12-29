"""Isolated, resource-bounded subprocess worker for Gate 1, resvg-py, and Typst.

Fixes R2-P0-01, P0-02, P0-03:
- Enforces strict CPU, FSIZE, and address-space (`RLIMIT_AS`) limits and fails closed
  if any required resource limit cannot be applied.
- Runs SVG sanitization + Gate 1 + glyph check + Typst/resvg inside this isolated,
  wall-clock-bounded subprocess so heavy parsing/rendering stays out of FastAPI.
- Uses a 100% static Typst template with `sys_inputs={"title": title}` and `root=str(wdir)`.
"""

from __future__ import annotations

import base64
import json
from pathlib import Path
import resource
import sys
import tempfile
from typing import Any

MAX_WORKER_INPUT_BYTES = 200 * 1024
MAX_OUTPUT_ARTIFACT_BYTES = 4 * 1024 * 1024
WORKER_RLIMIT_CPU = 6
WORKER_RLIMIT_FSIZE = 16 * 1024 * 1024
WORKER_RLIMIT_AS = 640 * 1024 * 1024

_STATIC_TYPST_TEMPLATE = """\
#set page(width: auto, height: auto, margin: 14pt, fill: white)
#set text(font: ("Noto Sans CJK SC", "STIX Math", "DejaVu Sans"))
#let title_text = sys.inputs.at("title", default: "")
#if title_text != "" [
  #text(font: ("Noto Sans CJK SC", "STIX Math", "DejaVu Sans"), size: 11pt, weight: "bold", title_text)
  #v(6pt)
]
#image("diagram.svg")
"""


def _set_clamped_rlimit(res_const: int, limit: int) -> None:
    _, cur_hard = resource.getrlimit(res_const)
    target = limit if cur_hard == resource.RLIM_INFINITY else min(limit, cur_hard)
    resource.setrlimit(res_const, (target, target))


def _render_resvg(svg_str: str, fonts_dir: str, zoom: float) -> bytes:
    import resvg_py

    png_bytes = resvg_py.svg_to_bytes(
        svg_string=svg_str,
        zoom=int(zoom) if float(zoom).is_integer() else zoom,
        font_dirs=[fonts_dir],
        skip_system_fonts=True,
        font_family="Noto Sans CJK SC",
        background="#ffffff",
    )
    if len(png_bytes) > MAX_OUTPUT_ARTIFACT_BYTES:
        raise ValueError(f"Rendered PNG exceeds {MAX_OUTPUT_ARTIFACT_BYTES} bytes")
    return bytes(png_bytes)


def _render_typst(svg_str: str, title: str, fonts_dir: str) -> bytes:
    import typst

    clean_title = "".join(ch for ch in title if ch >= " " or ch == "\t").strip()
    with tempfile.TemporaryDirectory(prefix="hb-typst-") as tmp:
        wdir = Path(tmp)
        (wdir / "diagram.svg").write_text(svg_str, encoding="utf-8")
        typ_path = wdir / "page.typ"
        typ_path.write_text(_STATIC_TYPST_TEMPLATE, encoding="utf-8")
        pdf_bytes = typst.compile(
            str(typ_path),
            root=str(wdir),
            font_paths=[fonts_dir],
            ignore_system_fonts=True,
            sys_inputs={"title": clean_title},
        )
    out = bytes(pdf_bytes)
    if len(out) > MAX_OUTPUT_ARTIFACT_BYTES:
        raise ValueError(f"Rendered PDF exceeds {MAX_OUTPUT_ARTIFACT_BYTES} bytes")
    return out


def _has_visible_ink_pixels(svg_str: str, fonts_dir: str) -> bool:
    """Rasterize at zoom=1 via resvg and verify at least one non-white ink pixel exists (R5-P1-02)."""
    from io import BytesIO
    from PIL import Image, ImageChops

    png_bytes = _render_resvg(svg_str, fonts_dir, 1.0)
    with Image.open(BytesIO(png_bytes)) as img:
        rgb = img.convert("RGB")
        return ImageChops.invert(rgb).getbbox() is not None


def _run_gate1_in_worker(req: dict[str, Any]) -> dict[str, Any]:
    pkg_parent = str(Path(__file__).resolve().parents[1])
    if pkg_parent not in sys.path:
        sys.path.insert(0, pkg_parent)
    from diagram_sandbox.render_pipeline import check_glyph_coverage
    from diagram_sandbox.svg_sanitize import check_render_pixel_budget, run_gate1_checks, sanitize_svg

    clean_svg = sanitize_svg(str(req["svg"]))
    check_render_pixel_budget(clean_svg, float(req.get("zoom", 1.0)))
    glyph_cov = check_glyph_coverage(
        clean_svg,
        extra_text=str(req.get("extra_text", "")),
        fonts_dir=req["fonts_dir"],
    )
    gate1 = run_gate1_checks(
        clean_svg,
        expected_labels=req.get("expected_labels") or [],
        expected_panels=req.get("expected_panels") or [],
        **(req.get("label_plan") or {}),
        missing_glyphs=list(glyph_cov.get("missing_chars") or []),
    )
    # R5-P1-02: Empirical resvg ink-pixel verification — blank/all-white renders can NEVER pass Gate 1
    if gate1["passed"] and not _has_visible_ink_pixels(clean_svg, req["fonts_dir"]):
        gate1["passed"] = False
        gate1["blocking_errors"].append("blank_render")
    return {"svg": clean_svg, "gate1": gate1, "glyph_coverage": glyph_cov}


def _worker_main() -> None:
    sys.dont_write_bytecode = True
    try:
        _set_clamped_rlimit(resource.RLIMIT_CPU, WORKER_RLIMIT_CPU)
        _set_clamped_rlimit(resource.RLIMIT_FSIZE, WORKER_RLIMIT_FSIZE)
        _set_clamped_rlimit(resource.RLIMIT_AS, WORKER_RLIMIT_AS)
    except (ValueError, OSError) as exc:
        out: dict[str, Any] = {
            "ok": False,
            "error_type": "WorkerIsolationError",
            "error": f"Failed to enforce render worker rlimits: {exc}",
        }
        sys.stdout.write(json.dumps(out))
        sys.stdout.flush()
        return

    raw = sys.stdin.buffer.read(MAX_WORKER_INPUT_BYTES + 1)
    if len(raw) > MAX_WORKER_INPUT_BYTES:
        out = {"ok": False, "error_type": "InputTooLarge", "error": "Render input exceeds cap"}
        sys.stdout.write(json.dumps(out))
        sys.stdout.flush()
        return

    try:
        req = json.loads(raw.decode("utf-8"))
        op = req["op"]
        if op == "resvg":
            data = _render_resvg(req["svg"], req["fonts_dir"], float(req.get("zoom", 2.0)))
            out = {"ok": True, "data_b64": base64.b64encode(data).decode("ascii")}
        elif op == "typst":
            data = _render_typst(req["svg"], str(req.get("title", "")), req["fonts_dir"])
            out = {"ok": True, "data_b64": base64.b64encode(data).decode("ascii")}
        elif op == "gate1":
            out = {"ok": True, **_run_gate1_in_worker(req)}
        else:
            raise ValueError(f"Unknown render op: {op!r}")
    except Exception as exc:
        out = {"ok": False, "error_type": type(exc).__name__, "error": str(exc)[:400]}

    sys.stdout.write(json.dumps(out, ensure_ascii=False))
    sys.stdout.flush()


if __name__ == "__main__":
    if "--worker" in sys.argv:
        _worker_main()
