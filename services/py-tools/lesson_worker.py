"""One isolated Typst compile. Only a fixed template and validated assets enter cwd."""
from io import BytesIO
from pathlib import Path
import resource

import pymupdf as pdf
import typst
from fontTools.ttLib import TTFont

HERE = Path(__file__).resolve().parent


def compile_report():
    resource.setrlimit(resource.RLIMIT_CPU, (12, 13))
    resource.setrlimit(resource.RLIMIT_FSIZE, (16 << 20, 16 << 20))
    root = Path.cwd()
    system = Path("/usr/share/fonts")
    paths = (system, HERE / "diagram_sandbox" / "fonts", Path("/app/fonts"))
    fonts = [str(path) for path in paths if path.is_dir()]
    family = "Noto Sans CJK SC"
    if not any(system.rglob("NotoSansCJK-Regular.ttc")):
        # Standalone Python installations also have the full MuPDF CJK face.
        # Typst needs a PostScript name, omitted from MuPDF's font resources.
        with TTFont(BytesIO(pdf.Font("cjk").buffer)) as face:
            face["name"].setName("DroidSansFallback", 6, 3, 1, 1033)
            face.save(root / "fallback.ttf")
        family = "Droid Sans Fallback"
        fonts.insert(0, str(root))
    catalog = typst.Fonts(include_system_fonts=False, font_paths=fonts)
    # The packaged STIX face calls itself STIX Math, upstream uses STIX Two Math.
    families = [name for name in catalog.families() if name.endswith("Math") or name == "DejaVu Sans"]
    output, warnings = typst.compile_with_warnings(
        str(root / "lesson.typ"), root=str(root), font_paths=catalog,
        ignore_system_fonts=True, sys_inputs={"family": family, "available": "|".join(families)},
    )
    if warnings or len(output) > 16 << 20:
        raise ValueError("lesson PDF failed preflight")
    with pdf.open(stream=output, filetype="pdf") as doc:
        if len(doc) != 4:
            raise ValueError("lesson page overflow")
    (root / "lesson.pdf").write_bytes(output)


if __name__ == "__main__":
    compile_report()
