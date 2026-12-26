"""Lock-free SVG -> PNG rasterization (resvg-py) and SVG -> Vector PDF (Typst).

Both engines explicitly load static bundled fonts (Noto Sans CJK SC subset + STIX Two Math)
without writing any font cache to disk, working cleanly on `read_only: true` containers
with zero network access.
"""

from __future__ import annotations

from functools import lru_cache
import os
from pathlib import Path
import struct
import tempfile
import time
from typing import Any
import xml.etree.ElementTree as ET

_PKG_FONTS_DIR = Path(__file__).resolve().parent / "fonts"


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


def rasterize_svg_resvg(
    svg_str: str,
    *,
    fonts_dir: str | None = None,
    zoom: float = 2.0,
) -> tuple[bytes, int, int, float]:
    """Rasterize sanitized SVG to PNG bytes via resvg-py (lock-free, explicit font dir)."""
    import resvg_py

    fdir = resolve_fonts_dir(fonts_dir)
    t0 = time.perf_counter()
    png_bytes = resvg_py.svg_to_bytes(
        svg_string=svg_str,
        zoom=int(zoom) if float(zoom).is_integer() else zoom,
        font_dirs=[fdir],
        skip_system_fonts=True,
        font_family="Noto Sans CJK SC",
        background="#ffffff",
    )
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    width, height = _png_dimensions(png_bytes)
    return png_bytes, width, height, elapsed_ms


def compile_svg_to_vector_pdf_typst(
    svg_str: str,
    *,
    title: str = "",
    fonts_dir: str | None = None,
    work_dir: str | None = None,
) -> tuple[bytes, float]:
    """Compile a sanitized SVG into a single-page true-vector PDF via Typst."""
    import typst

    fdir = resolve_fonts_dir(fonts_dir)
    t0 = time.perf_counter()

    safe_title = title.replace("\\", "\\\\").replace('"', '\\"').replace("[", "\\[").replace("]", "\\]")
    header = (
        f'#text(font: ("Noto Sans CJK SC", "STIX Two Math"), size: 11pt, weight: "bold")[{safe_title}]\n#v(6pt)\n'
        if safe_title
        else ""
    )
    typ_source = (
        '#set page(width: auto, height: auto, margin: 14pt, fill: white)\n'
        '#set text(font: ("Noto Sans CJK SC", "STIX Two Math"))\n'
        f"{header}"
        '#image("diagram.svg")\n'
    )

    if work_dir:
        wdir = Path(work_dir)
        wdir.mkdir(parents=True, exist_ok=True)
        svg_path = wdir / "diagram.svg"
        typ_path = wdir / "page.typ"
        svg_path.write_text(svg_str, encoding="utf-8")
        typ_path.write_text(typ_source, encoding="utf-8")
        pdf_bytes = typst.compile(str(typ_path), font_paths=[fdir], ignore_system_fonts=True)
    else:
        with tempfile.TemporaryDirectory(prefix="hb-typst-") as tmp:
            wdir = Path(tmp)
            (wdir / "diagram.svg").write_text(svg_str, encoding="utf-8")
            typ_path = wdir / "page.typ"
            typ_path.write_text(typ_source, encoding="utf-8")
            pdf_bytes = typst.compile(str(typ_path), font_paths=[fdir], ignore_system_fonts=True)

    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    return bytes(pdf_bytes), elapsed_ms


@lru_cache(maxsize=8)
def _load_font_coverage(fonts_dir: str) -> tuple[frozenset[int], tuple[str, ...]]:
    from fontTools.ttLib import TTFont

    covered: set[int] = set()
    loaded_fonts: list[str] = []
    fdir = Path(fonts_dir)
    if fdir.is_dir():
        for fp in sorted(fdir.iterdir()):
            if fp.suffix.lower() in (".otf", ".ttf"):
                font = TTFont(str(fp))
                try:
                    cmap = font.getBestCmap() or {}
                    covered.update(cmap.keys())
                    loaded_fonts.append(fp.name)
                finally:
                    font.close()
    return frozenset(covered), tuple(loaded_fonts)


def check_glyph_coverage(svg_str: str, fonts_dir: str | None = None) -> dict[str, Any]:
    """Verify every non-whitespace glyph used in SVG <text>/<tspan> exists in bundled fonts."""
    fdir = resolve_fonts_dir(fonts_dir)
    covered, loaded_fonts = _load_font_coverage(fdir)

    root = ET.fromstring(svg_str)  # noqa: S314 - caller passes already-sanitized SVG
    used_chars: set[str] = set()
    for el in root.iter():
        local = el.tag.split("}", 1)[-1]
        if local in ("text", "tspan"):
            for ch in "".join(el.itertext()):
                if not ch.isspace():
                    used_chars.add(ch)

    missing = sorted(ch for ch in used_chars if ord(ch) not in covered)
    return {
        "loaded_fonts": list(loaded_fonts),
        "unique_chars": len(used_chars),
        "missing_chars": missing,
        "zero_tofu": len(missing) == 0,
    }
