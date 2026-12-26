"""Build a compact, deterministic Noto Sans CJK SC subset font (~1.8 MB) for py-tools.

Includes:
- Printable ASCII (U+0020..U+007E)
- Geometry & math symbols (°, ∠, △, ⊥, ∥, √, π, α..ω, ±, ×, ÷, ≤, ≥, ≠, ≈, ≅, ∼, −, ′, ″, ∴, ∵)
- Unicode superscripts & subscripts (⁰..⁹, ₀..₉)
- Fullwidth punctuation & circled numbers
- GB2312 Level-1 common Simplified Chinese characters (3,755 chars)
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys


def collect_gb2312_level1_chars() -> str:
    chars: list[str] = []
    for b1 in range(0xB0, 0xD8):
        for b2 in range(0xA1, 0xFF):
            if b1 == 0xD7 and b2 >= 0xFA:
                continue
            try:
                chars.append(bytes([b1, b2]).decode("gb2312"))
            except UnicodeDecodeError:
                pass
    extra = (
        "".join(chr(c) for c in range(0x20, 0x7F))
        + "，。、；：？！（）【】《》“”‘’—…·　"
        + "°∠△⊥∥√π±×÷≤≥≠≈≅∼−′″∴∵∞αβγδεζηθικλμνξοπρστυφχψωΓΔΘΛΞΠΣΦΨΩ"
        + "⁰¹²³⁴⁵⁶⁷⁸⁹₀₁₂₃₄₅₆₇₈₉⁺⁻"
        + "①②③④⑤⑥⑦⑧⑨⑩ⅠⅡⅢⅣⅤ"
    )
    return "".join(sorted(set("".join(chars) + extra)))


def write_manifest(fonts_dir: Path) -> None:
    from fontTools.ttLib import TTFont

    entries: list[dict[str, str]] = []
    for fp in sorted(p for p in fonts_dir.iterdir() if p.suffix.lower() in (".otf", ".ttf")):
        font = TTFont(str(fp))
        try:
            family = font["name"].getDebugName(1) or ""
        finally:
            font.close()
        entries.append({
            "filename": fp.name,
            "family": family,
            "sha256": hashlib.sha256(fp.read_bytes()).hexdigest(),
        })
    (fonts_dir / "manifest.json").write_text(
        json.dumps({"fonts": entries}, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--src",
        default="/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
        help="Path to NotoSansCJK-Regular.ttc",
    )
    args = parser.parse_args()
    src = Path(args.src)
    if not src.exists():
        print(f"Source TTC not found: {src}", file=sys.stderr)
        sys.exit(1)

    out_dir = Path(__file__).resolve().parent
    out_font = out_dir / "NotoSansCJKSC-Subset.otf"
    text = collect_gb2312_level1_chars()
    txt_file = out_dir / ".subset_chars.txt"
    txt_file.write_text(text, encoding="utf-8")

    try:
        subprocess.run(
            [
                "pyftsubset",
                str(src),
                "--font-number=2",  # Noto Sans CJK SC
                f"--text-file={txt_file}",
                f"--output-file={out_font}",
                "--layout-features=*",
                "--name-IDs=*",
                "--notdef-glyph",
                "--notdef-outline",
            ],
            check=True,
        )
    finally:
        txt_file.unlink(missing_ok=True)

    write_manifest(out_dir)
    sha = hashlib.sha256(out_font.read_bytes()).hexdigest()
    size_mb = out_font.stat().st_size / (1024 * 1024)
    print(f"Built {out_font.name}: {size_mb:.2f} MB, {len(text)} codepoints, sha256={sha}")


if __name__ == "__main__":
    main()
