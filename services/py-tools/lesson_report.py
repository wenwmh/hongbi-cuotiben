"""A four-page print report with a data-only boundary to Typst."""
import base64
from io import BytesIO
import json
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory
from typing import Annotated

from fastapi import APIRouter, HTTPException, Request, Response
from PIL import Image, ImageOps
from pydantic import BaseModel, ConfigDict, Field
import pymupdf as pdf

from diagram_sandbox.svg_sanitize import SVGSanitizeError, sanitize_svg
from emit_svg import _math_to_svg_unicode
from pdf_fonts import check_glyphs, clean_pdf_text

HERE = Path(__file__).resolve().parent
LESSON_BYTES = 16 << 20
LESSON_PATH = "/v2/pdf/lesson-report"


class LessonReport(BaseModel):
    model_config = ConfigDict(extra="forbid", str_max_length=16000)
    brand: str = Field(min_length=1, max_length=64)
    batch: str = Field(max_length=200)
    student: str = Field(max_length=128)
    questionNo: str = Field(min_length=1, max_length=100)
    stem: str
    work: str = ""
    diagnosis: str
    parts: list[str] = Field(default_factory=list, max_length=20)
    steps: list[str] = Field(default_factory=list, max_length=100)
    answer: str = ""
    practice: str = ""
    practiceAnswer: str = ""
    figures: list[Annotated[str, Field(max_length=512000)]] = Field(default_factory=list, max_length=8)
    evidence: str = Field(default="", max_length=14 << 20)


def _write_evidence(root, encoded):
    data = base64.b64decode(encoded, validate=True)
    with Image.open(BytesIO(data), formats=["JPEG", "PNG", "WEBP"]) as src:
        if src.width * src.height > 24_000_000:
            raise ValueError("evidence exceeds pixel budget")
        src.thumbnail((2200, 2200))
        image = ImageOps.exif_transpose(src)
        image.convert("RGB").save(root / "evidence.jpg", quality=92)


def _math(text):
    # Reuse diagram typography for simple inline equations. Keep unrecognized
    # commands literal and group fraction terms before linearizing them.
    def convert(match):
        formula = re.sub(r"\\(?:d|t)?frac\{([^{}]+)\}\{([^{}]+)\}", r"(\1)/(\2)", match[1])
        return _math_to_svg_unicode(formula)

    return re.sub(r"\$+([^$\n]+)\$+", convert, text)


def _summary(text, chars, lines):
    parts = [line.strip() for line in clean_pdf_text(text).splitlines() if line.strip()]
    excerpt = "\n".join(parts[:lines])
    if len(parts) > lines or len(excerpt) > chars:
        excerpt = excerpt[:chars - 1] + "…"
    return _math(excerpt)


def _lesson_data(report):
    data = report.model_dump(exclude={"evidence", "figures"})
    # Keep running heads and folios in the printable margins even for long upload labels.
    for field, limit in (("brand", 16), ("batch", 35), ("student", 18), ("questionNo", 10)):
        value = " ".join(clean_pdf_text(data[field]).split())
        data[field] = value if len(value) <= limit else value[:limit - 1] + "…"
    for field, chars, lines in (
        ("stem", 560, 10), ("work", 380, 8), ("diagnosis", 250, 4),
        ("answer", 700, 11), ("practice", 800, 14), ("practiceAnswer", 400, 7),
    ):
        data[field] = _summary(data[field], chars, lines)
    data["parts"] = [_summary(part, 80, 1) for part in report.parts]
    data["steps"] = [_summary(step, 450, 6) for step in report.steps[:20]]
    if len(report.steps) > 20:
        data["steps"][-1] += "…"
    data["evidence"] = bool(report.evidence)
    return data


def _render(report, lock):
    data = _lesson_data(report)
    with TemporaryDirectory(prefix="hb-lesson-") as tmp:
        root = Path(tmp)
        if report.evidence:
            _write_evidence(root, report.evidence)
        data["figures"] = 0
        for raw in report.figures:
            try:
                clean = sanitize_svg(raw, max_bytes=512000)
            except SVGSanitizeError:
                # Historical figures may lack a viewBox or contain unsafe XML.
                # Only validated figures are ever placed in the Typst workspace.
                continue
            (root / f"figure-{data['figures']}.svg").write_text(clean, encoding="utf-8")
            data["figures"] += 1
        (root / "data.json").write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        (root / "lesson.typ").write_bytes((HERE / "lesson.typ").read_bytes())
        subprocess.run(
            [sys.executable, "-I", str(HERE / "lesson_worker.py")],
            cwd=root, env={"RAYON_NUM_THREADS": "2"}, timeout=18, check=True,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        content = (root / "lesson.pdf").read_bytes()
        with lock, pdf.open(stream=content, filetype="pdf") as doc:
            for page in doc:
                check_glyphs(page)
        return Response(content, media_type="application/pdf")


def lesson_router(run_pdf_thread, lock):
    router = APIRouter()

    @router.post(LESSON_PATH)
    async def lesson(request: Request, body: LessonReport):
        try:
            return await run_pdf_thread(request, lambda: _render(body, lock))
        except subprocess.TimeoutExpired as exc:
            raise HTTPException(504, "讲评单排版超时") from exc
        except (ValueError, OSError, Image.DecompressionBombError, subprocess.CalledProcessError) as exc:
            raise HTTPException(422, "请核对讲评单图片、文字和四页版面容量") from exc

    return router
