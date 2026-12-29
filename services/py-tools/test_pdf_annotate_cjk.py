import base64

from fastapi.testclient import TestClient
import pymupdf as pdf

from app import app
from pdf_fonts import fix_supplementary_cmap


client = TestClient(app)
NAMES = "张梓玥、李宸睿、王曦昊、萱泽"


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
