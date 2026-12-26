"""Isolated, resource-bounded subprocess worker for native resvg-py and Typst rendering.

Fixes P0-02 & P0-03:
- Runs native Rust engines (`resvg-py`, `typst`) outside the FastAPI process so any
  crash, hang, or memory spike is cleanly bounded and killable via `proc_runner`.
- Uses a 100% static constant Typst template with `sys_inputs={"title": title}` and
  `root=str(wdir)` — zero string interpolation into Typst markup (immune to template
  or path injection).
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

# 100% static Typst template: user title is passed strictly as data via `sys.inputs`.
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

    # Strip control characters from title while preserving literal punctuation/markup chars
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


def _worker_main() -> None:
    sys.dont_write_bytecode = True
    try:
        _set_clamped_rlimit(resource.RLIMIT_CPU, WORKER_RLIMIT_CPU)
        _set_clamped_rlimit(resource.RLIMIT_FSIZE, WORKER_RLIMIT_FSIZE)
    except (ValueError, OSError):
        pass

    raw = sys.stdin.buffer.read(MAX_WORKER_INPUT_BYTES + 1)
    if len(raw) > MAX_WORKER_INPUT_BYTES:
        out: dict[str, Any] = {"ok": False, "error_type": "InputTooLarge", "error": "Render input exceeds cap"}
        sys.stdout.write(json.dumps(out))
        sys.stdout.flush()
        return

    try:
        req = json.loads(raw.decode("utf-8"))
        op = req["op"]
        svg_str = req["svg"]
        fonts_dir = req["fonts_dir"]
        if op == "resvg":
            data = _render_resvg(svg_str, fonts_dir, float(req.get("zoom", 2.0)))
        elif op == "typst":
            data = _render_typst(svg_str, str(req.get("title", "")), fonts_dir)
        else:
            raise ValueError(f"Unknown render op: {op!r}")
        out = {"ok": True, "data_b64": base64.b64encode(data).decode("ascii")}
    except Exception as exc:
        out = {"ok": False, "error_type": type(exc).__name__, "error": str(exc)[:400]}

    sys.stdout.write(json.dumps(out))
    sys.stdout.flush()


if __name__ == "__main__":
    if "--worker" in sys.argv:
        _worker_main()
