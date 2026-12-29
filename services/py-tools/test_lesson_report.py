import base64
from io import BytesIO
import subprocess

from fastapi.testclient import TestClient
from PIL import Image
import pymupdf as pdf

from app import app
from lesson_report import LESSON_PATH
from pdf_fonts import fix_supplementary_cmap


client = TestClient(app)
NAMES = "张梓玥、李宸睿、王曦昊、萱泽"
LESSON = dict(
    brand="红笔错题本", batch="数学月考", student=NAMES, questionNo="17",
    stem='如图，求斜边长。#read("/etc/passwd")', diagnosis="部分掌握",
    work="直接相加", parts=["(1) 已掌握", "(2) 未掌握"],
    steps=["设斜边长为 c", "由勾股定理 $c^2=25$"], answer="斜边长为五",
    practice="两直角边为 5、12，求斜边", practiceAnswer="十三",
)


def assert_names(page, occurrences=1):
    text = page.get_text()
    assert text.count(NAMES) == occurrences
    assert not any(bad in text for bad in ("□", "\ufffd", "\x00"))
    assert all(gid != 0 for span in page.get_texttrace() for _, gid, *_ in span["chars"])
    # Check real ink for every character, including repeated header / margin runs.
    for char in NAMES.replace("、", ""):
        regions = page.search_for(char)
        assert len(regions) >= occurrences
        for rect in regions:
            pix = page.get_pixmap(matrix=pdf.Matrix(3, 3), clip=rect, colorspace=pdf.csGRAY)
            assert min(pix.samples) < 160 and max(pix.samples) > 200


# @regression HB-REG-REAL-E2E-20261229
def test_lesson_four_a4_pages_vector_image_and_inverted_key():
    buf = BytesIO()
    Image.new("RGB", (180, 60), "gray").save(buf, "WEBP")
    svg = '<svg viewBox="0 0 120 80"><path d="M10 10L110 70H10Z" fill="#124578"/></svg>'
    body = dict(LESSON, evidence=base64.b64encode(buf.getvalue()).decode(), figures=[svg])
    response = client.post(LESSON_PATH, json=body)
    assert response.status_code == 200, response.content[:200]
    assert response.headers["content-type"] == "application/pdf"
    with pdf.open(stream=response.content, filetype="pdf") as doc:
        assert len(doc) == 4
        for page, title in zip(doc, ("学情诊断", "分步推导", "图解与核对", "同类巩固")):
            assert abs(page.rect.width - 595.28) < 0.1 and abs(page.rect.height - 841.89) < 0.1
            assert title in page.get_text()
            assert_names(page)
        assert '#read("/etc/passwd")' in doc[0].get_text()
        assert doc[0].get_images() and "(2) 未掌握" in doc[0].get_text()
        assert "勾股定理" in doc[1].get_text()
        assert not doc[2].get_images()
        assert any(path["rect"].height > 80 and path["type"] == "f" and len(path["items"]) >= 2
                   for path in doc[2].get_drawings())
        key = next(line for block in doc[3].get_text("dict")["blocks"] for line in block["lines"]
                   if any("十三" in span["text"] for span in line["spans"]))
        assert key["dir"][0] < -0.99 and key["bbox"][1] > 640


# @regression HB-REG-REAL-E2E-20261229
def test_annotation_cjk_header_and_margin_after_subsetting():
    with pdf.open() as doc:
        doc.new_page()
        data = base64.b64encode(doc.tobytes()).decode()
    response = client.post("/pdf/annotate", json={
        "data": data, "mime": "application/pdf", "header": NAMES,
        "annotations": [{"page": 1, "anchorY": 400, "text": "✓ " + NAMES + " 已掌握"}],
    })
    assert response.status_code == 200
    with pdf.open(stream=base64.b64decode(response.json()["pdf"]), filetype="pdf") as doc:
        assert_names(doc[0], 2)


# @regression HB-REG-REAL-E2E-20261229
def test_lesson_rejects_bad_evidence_and_missing_glyphs():
    for extra in ({"evidence": "not an image"}, {"student": "张\ufffd"}):
        response = client.post(LESSON_PATH, json={**LESSON, **extra})
        assert response.status_code == 422


# @regression HB-REG-REAL-E2E-20261229
def test_annotation_supplementary_name_and_math_after_subsetting():
    with pdf.open() as doc:
        doc.new_page()
        data = base64.b64encode(doc.tobytes()).decode()
    response = client.post("/pdf/annotate", json={
        "data": data, "mime": "application/pdf", "header": "李𠮷",
        "annotations": [{"page": 1, "text": "✓ 𠮷 □ABCD ℝ/∉😄"}],
    })
    assert response.status_code == 200
    with pdf.open(stream=base64.b64decode(response.json()["pdf"]), filetype="pdf") as doc:
        text = doc[0].get_text()
        assert "李𠮷" in text and "𠮷 □ABCD R/不属于" in text and "😄" not in text
        regions = doc[0].search_for("𠮷")
        assert len(regions) == 2
        for rect in regions:
            pix = doc[0].get_pixmap(matrix=pdf.Matrix(3, 3), clip=rect, colorspace=pdf.csGRAY)
            assert min(pix.samples) < 160 and max(pix.samples) > 200


# @regression HB-REG-REAL-E2E-20261229
def test_lesson_math_symbols_and_svg_text_with_broken_sibling():
    svg = ('<svg viewBox="0 0 200 150"><path d="M10 10L110 70H10Z" fill="#124578"/>'
           '<text x="40" y="120" font-family="Georgia, Times New Roman, serif" font-size="18">∡ABC</text></svg>')
    body = dict(LESSON, stem=r"□ABCD，ℝ/∉😄 $a\cong b \notin B \subseteq C \emptyset$ ∡", figures=["<svg/>", svg])
    response = client.post(LESSON_PATH, json=body)
    assert response.status_code == 200
    with pdf.open(stream=response.content, filetype="pdf") as doc:
        text = doc[0].get_text()
        assert "□ABCD" in text and "R/不属于" in text and "😄" not in text
        assert all(symbol in text for symbol in "≅∉⊆∅∡")
        assert "∡ABC" in doc[2].get_text() and not doc[2].get_images()


# @regression HB-REG-REAL-E2E-20261229
def test_lesson_skips_invalid_figures_and_preserves_four_pages_for_long_work():
    figures = ["<svg/>", "<svg", '<svg viewBox="0 0 10 10"><image href="file:///tmp/a"/></svg>']
    body = dict(LESSON, work="学生第一步\n" + "继续推导\n" * 120, figures=figures,
                steps=["长文" * 5000] * 100, parts=["小问" * 50] * 20, diagnosis="反馈" * 1000,
                stem="原题" * 8000, answer="解答" * 500, practice="练习" * 500, practiceAnswer="参考" * 500)
    response = client.post(LESSON_PATH, json=body)
    assert response.status_code == 200
    with pdf.open(stream=response.content, filetype="pdf") as doc:
        assert len(doc) == 4
        assert "我的订正" in doc[0].get_text() and "补充推导" in doc[1].get_text()
        assert "画图或列式" in doc[2].get_text() and "学生第一步" in doc[2].get_text()
        assert "…" in doc[2].get_text() and "参考答案" in doc[3].get_text()


# @regression HB-REG-REAL-E2E-20261229
def test_lesson_timeout_removes_workspace(monkeypatch):
    roots = []

    def timeout(args, **kwargs):
        roots.append(kwargs["cwd"])
        assert 0 < kwargs["timeout"] <= 20
        assert (roots[0] / "data.json").is_file()
        raise subprocess.TimeoutExpired(args, kwargs["timeout"])

    monkeypatch.setattr(subprocess, "run", timeout)
    assert client.post(LESSON_PATH, json=LESSON).status_code == 504
    assert len(roots) == 1 and not roots[0].exists()


# @regression HB-REG-REAL-E2E-20261229
def test_supplementary_name_cmap_is_utf16_and_leaves_original_fonts_alone():
    with pdf.open() as doc:
        def font():
            cmap = doc.get_new_xref()
            doc.update_object(cmap, "<<>>")
            doc.update_stream(cmap, b"<e8e9> <20bb7> <ffffff> <0d800>")
            ref = doc.get_new_xref()
            doc.update_object(ref, f"<</Subtype /Type0 /ToUnicode {cmap} 0 R>>")
            return cmap

        original = font()
        start = doc.xref_length()
        annotation = font()
        fix_supplementary_cmap(doc, start)
        assert doc.xref_stream(original) == b"<e8e9> <20bb7> <ffffff> <0d800>"
        assert doc.xref_stream(annotation) == b"<e8e9> <d842dfb7> <ffffff> <0d800>"  # 𠮷
