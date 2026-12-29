"""Font selection and glyph checks for generated PDF text."""
import re
import secrets
import string
from functools import cache
from io import BytesIO
from itertools import groupby
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont
import pymupdf as pdf


_CJK_SYMBOLS = str.maketrans({
    "ℝ": "R", "ℤ": "Z", "ℕ": "N", "ℚ": "Q", "ℂ": "C",
    "⟹": "=>", "⟺": "<=>", "⟸": "<=", "∉": "不属于",
})


def clean_pdf_text(text):
    return re.sub(r"[\U0001f000-\U0001ffff\ufe0e\ufe0f\u200d\u20e3]", "", text.translate(_CJK_SYMBOLS))


def annotation_text(text, glyphs):
    text = " ".join(clean_pdf_text(text).split())
    lines = glyphs.get(text[:1], [])
    return lines, text[1:] if lines else text


@cache
def _system_cjk_face():
    path = next(Path("/usr/share/fonts").rglob("NotoSansCJK-Regular.ttc"), None)
    if path is None:
        return None, frozenset()
    # SC is face 2 of the Noto CJK collection. TextWriter takes one face.
    with TTFont(path, fontNumber=2, lazy=True) as face:
        return path, frozenset(face.getBestCmap())


def system_cjk(font, texts):
    missing = {ord(ch) for text in texts for ch in text
               if not ch.isspace() and not font.has_glyph(ord(ch))}
    if not missing:
        return None
    path, cmap = _system_cjk_face()
    needed = missing.intersection(cmap)
    if not needed:
        return None
    with TTFont(path, fontNumber=2) as face:
        # Preserve CIDs for CFF outlines and keep multi-scan exports small.
        subsetter = subset.Subsetter(options=subset.Options(retain_gids=True, layout_features=[]))
        subsetter.populate(unicodes=needed)
        subsetter.subset(face)
        # Mark this face as an embedded subset. A second subsetting pass
        # through MuPDF can drop both the supplementary outline and its cmap.
        prefix = "".join(secrets.choice(string.ascii_uppercase) for _ in range(6)) + "+"
        for name in face["name"].names:
            if name.nameID in (1, 4, 6, 16):
                name.string = (prefix + name.toUnicode()).encode(name.getEncoding())
        buf = BytesIO()
        face.save(buf)
        return pdf.Font(fontbuffer=buf.getvalue())


def _face(char, font, fallback):
    if fallback and not font.has_glyph(ord(char)) and fallback.has_glyph(ord(char)):
        return fallback
    return font


def _runs(text, font, fallback):
    for chosen, chars in groupby(text, lambda c: _face(c, font, fallback)):
        yield chosen, "".join(chars)


def _width(text, font, size, fallback):
    return sum(face.text_length(run, fontsize=size) for face, run in _runs(text, font, fallback))


def append_text(writer, point, line, font, size, fallback):
    for chosen, run in _runs(line, font, fallback):
        _, point = writer.append(point, run, font=chosen, fontsize=size)


def fix_supplementary_cmap(doc, first_new_xref):
    # MuPDF can emit a scalar such as <20bb7> in a ToUnicode CMap.
    # A PDF reader expects a UTF-16BE surrogate pair (<d842dfb7>).
    def utf16(match):
        cp = int(match[1], 16)
        if not 0x10000 <= cp <= 0x10FFFF:
            return match[0]
        encoded = chr(cp).encode("utf-16-be")
        return b"<" + encoded.hex().encode("ascii") + b">"

    for xref in range(first_new_xref, doc.xref_length()):
        if doc.xref_get_key(xref, "Subtype")[1] != "/Type0":
            continue
        kind, ref = doc.xref_get_key(xref, "ToUnicode")
        if kind == "xref":
            cmap = int(ref.split()[0])
            raw = doc.xref_stream(cmap)
            fixed = re.sub(rb"<([0-9a-fA-F]{5,6})>", utf16, raw)
            if fixed != raw:
                doc.update_stream(cmap, fixed)


def check_glyphs(page, color=None):
    for span in page.get_texttrace():
        if color and (span["color"] is None or len(span["color"]) != 3 or
                      any(abs(a - b) > 0.001 for a, b in zip(span["color"], color))):
            continue
        for code, glyph, *_ in span["chars"]:
            # MuPDF uses -1 for trailing characters of ligatures.
            if glyph == 0 or code in (0, 0xFFFD):
                raise ValueError("PDF contains a missing glyph")


def _wrap_annotation_lines(
    font: pdf.Font,
    text: str,
    fontsize: float,
    max_width: float,
    first_line_indent: float,
    fallback: pdf.Font | None,
) -> list[str]:
    if not text:
        return []
    lines: list[str] = []
    cur = ''
    width = 0.0
    for ch in text:
        indent = first_line_indent if not lines else 0.0
        avail = max(fontsize, max_width - indent)
        advance = _face(ch, font, fallback).text_length(ch, fontsize=fontsize)
        if cur and width + advance > avail:
            lines.append(cur)
            cur = ''
            width = 0.0
        cur += ch
        width += advance
    if cur:
        lines.append(cur)
    return lines


def _layout_annotation(
    font: pdf.Font,
    text: str,
    has_symbol: bool,
    avail_w: float,
    avail_h: float,
    preferred_max_w: float,
    fallback: pdf.Font | None,
) -> tuple[float, list[str], float, float]:
    font_height = font.ascender - font.descender
    symbol_base = 13.0 if has_symbol else 0.0

    # Short annotations that fit comfortably on one line keep clean 12pt red-pen rendering.
    single_w_12 = _width(text, font, 12.0, fallback) + symbol_base
    if single_w_12 <= preferred_max_w and font_height * 12.0 <= avail_h:
        return 12.0, ([text] if text else []), single_w_12, font_height * 12.0

    # Long annotations wrap at readable font sizes (>= 8pt whenever page height permits).
    width_caps = [preferred_max_w]
    if avail_w > preferred_max_w + 1.0:
        width_caps.append(avail_w)

    for width_cap in width_caps:
        for candidate_size in (10.5, 10.0, 9.5, 9.0, 8.5, 8.0):
            symbol_w = symbol_base * candidate_size / 12.0
            wrapped = _wrap_annotation_lines(font, text, candidate_size, width_cap, symbol_w, fallback)
            if not wrapped:
                return candidate_size, [], symbol_w, font_height * candidate_size
            line_step = candidate_size * (font_height + 0.25)
            block_h = font_height * candidate_size + max(0, len(wrapped) - 1) * line_step
            block_w = max(
                (symbol_w if idx == 0 else 0.0) + _width(line, font, candidate_size, fallback)
                for idx, line in enumerate(wrapped)
            )
            if block_h <= avail_h and block_w <= avail_w:
                return candidate_size, wrapped, block_w, block_h

    # Extremely tiny pages: shrink below 8pt only as a last resort so content stays strictly inside page bounds.
    unit_width = single_w_12 / 12.0
    fallback_size = max(1.0, min(8.0, avail_w / max(1.0, unit_width), avail_h / max(0.1, font_height)))
    symbol_w = symbol_base * fallback_size / 12.0
    wrapped = _wrap_annotation_lines(font, text, fallback_size, avail_w, symbol_w, fallback)
    line_step = fallback_size * (font_height + 0.25)
    block_h = font_height * fallback_size + max(0, len(wrapped) - 1) * line_step
    if block_h > avail_h and wrapped:
        # Collapse to single line scaled to fit tiny page.
        wrapped = [text] if text else []
        fallback_size = max(1.0, min(fallback_size, avail_h / max(0.1, font_height)))
        symbol_w = symbol_base * fallback_size / 12.0
        block_h = font_height * fallback_size
    block_w = (
        max(
            (symbol_w if idx == 0 else 0.0) + _width(line, font, fallback_size, fallback)
            for idx, line in enumerate(wrapped)
        )
        if wrapped
        else symbol_w
    )
    return fallback_size, wrapped, block_w, block_h
