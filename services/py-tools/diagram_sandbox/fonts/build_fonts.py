"""Build a compact Noto Sans CJK SC subset font (~1.5-2.5 MB) for py-tools.

Includes:
- Printable ASCII (U+0020..U+007E)
- Geometry & math symbols (°, ∠, △, ⊥, ∥, √, π, α..ω, ±, ×, ÷, ≤, ≥, ≠, ≈, ≅, ∼, −, ′, ″, ∴, ∵)
- Fullwidth punctuation & circled numbers
- GB2312 Level-1 common Simplified Chinese characters (3,755 chars)
"""

from __future__ import annotations

import hashlib
from pathlib import Path
import subprocess
import sys


def collect_gb2312_level1_chars() -> str:
    chars: list[str] = []
    # GB2312 Level-1: rows 16..55 (0xB0..0xD7), cols 1..94 (0xA1..0xFE)
    for b1 in range(0xB0, 0xD8):
        for b2 in range(0xA1, 0xFF):
            if b1 == 0xD7 and b2 >= 0xFA:
                continue
            try:
                ch = bytes([b1, b2]).decode("gb2312")
                chars.append(ch)
            except UnicodeDecodeError:
                pass
    # Common CJK punctuation + ASCII + math/geometry symbols
    extra = (
        "".join(chr(c) for c in range(0x20, 0x7F))
        + "，。、；：？！（）【】《》“”‘’—…·　"
        + "°∠△⊥∥√π±×÷≤≥≠≈≅∼−′″∴∵∞αβγδεζηθικλμνξοπρστυφχψωΓΔΘΛΞΠΣΦΨΩ"
        + "①②③④⑤⑥⑦⑧⑨⑩ⅠⅡⅢⅣⅤ"
    )
    return "".join(sorted(set("".join(chars) + extra)))


def main() -> None:
    src = Path("/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc")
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

    sha = hashlib.sha256(out_font.read_bytes()).hexdigest()
    size_mb = out_font.stat().st_size / (1024 * 1024)
    print(f"Built {out_font.name}: {size_mb:.2f} MB, {len(text)} codepoints, sha256={sha}")


if __name__ == "__main__":
    main()
