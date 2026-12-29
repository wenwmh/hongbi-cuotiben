"""Font selection and glyph checks for generated PDF text."""
import re
from io import BytesIO
from itertools import groupby
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont
import pymupdf as pdf


def system_cjk(font, marks):
    missing = {ord(ch) for mark in marks for ch in mark.text
               if not ch.isspace() and not font.has_glyph(ord(ch))}
    if not missing:
        return None
    for path in Path("/usr/share/fonts").rglob("NotoSansCJK-Regular.ttc"):
        # SC is face 2 of the Noto CJK collection. TextWriter takes one face.
        with TTFont(path, fontNumber=2) as face:
            needed = missing.intersection(face.getBestCmap())
            if not needed:
                return None
            # Preserve CIDs for CFF outlines and keep multi-scan exports small.
            subsetter = subset.Subsetter(options=subset.Options(retain_gids=True, layout_features=[]))
            subsetter.populate(unicodes=needed)
            subsetter.subset(face)
            buf = BytesIO()
            face.save(buf)
            return pdf.Font(fontbuffer=buf.getvalue())
    return None


def append_text(writer, point, line, font, size, fallback):
    def face(char):
        if font.has_glyph(ord(char)):
            return font
        if fallback and fallback.has_glyph(ord(char)):
            return fallback
        # TextWriter also supports MuPDF's built-in math / symbol fallback.
        return font

    for chosen, chars in groupby(line, face):
        _, point = writer.append(point, "".join(chars), font=chosen, fontsize=size)


def fix_supplementary_cmap(doc, first_new_xref):
    # MuPDF can emit a scalar such as <20bb7> in a ToUnicode CMap.
    # A PDF reader expects a UTF-16BE surrogate pair (<d842dfb7>).
    def utf16(match):
        encoded = chr(int(match[1], 16)).encode("utf-16-be")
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
            if glyph == 0 or code in (0, 0xFFFD, 0x25A1):
                raise ValueError("PDF contains a missing glyph")


def _wrap_annotation_lines(
    font: pdf.Font,
    text: str,
    fontsize: float,
    max_width: float,
    first_line_indent: float,
) -> list[str]:
    if not text:
        return []
    lines: list[str] = []
    cur = ''
    for ch in text:
        indent = first_line_indent if not lines else 0.0
        avail = max(fontsize, max_width - indent)
        candidate = cur + ch
        if cur and font.text_length(candidate, fontsize=fontsize) > avail:
            lines.append(cur)
            cur = ch
        else:
            cur = candidate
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
) -> tuple[float, list[str], float, float]:
    font_height = font.ascender - font.descender
    symbol_base = 13.0 if has_symbol else 0.0

    # Short annotations that fit comfortably on one line keep clean 12pt red-pen rendering.
    single_w_12 = font.text_length(text, fontsize=12.0) + symbol_base
    if single_w_12 <= preferred_max_w and font_height * 12.0 <= avail_h:
        return 12.0, ([text] if text else []), single_w_12, font_height * 12.0

    # Long annotations wrap at readable font sizes (>= 8pt whenever page height permits).
    width_caps = [preferred_max_w]
    if avail_w > preferred_max_w + 1.0:
        width_caps.append(avail_w)

    for width_cap in width_caps:
        for candidate_size in (10.5, 10.0, 9.5, 9.0, 8.5, 8.0):
            symbol_w = symbol_base * candidate_size / 12.0
            wrapped = _wrap_annotation_lines(font, text, candidate_size, width_cap, symbol_w)
            if not wrapped:
                return candidate_size, [], symbol_w, font_height * candidate_size
            line_step = candidate_size * (font_height + 0.25)
            block_h = font_height * candidate_size + max(0, len(wrapped) - 1) * line_step
            block_w = max(
                (symbol_w if idx == 0 else 0.0) + font.text_length(line, fontsize=candidate_size)
                for idx, line in enumerate(wrapped)
            )
            if block_h <= avail_h and block_w <= avail_w:
                return candidate_size, wrapped, block_w, block_h

    # Extremely tiny pages: shrink below 8pt only as a last resort so content stays strictly inside page bounds.
    unit_width = font.text_length(text, fontsize=1.0) + symbol_base / 12.0
    fallback_size = max(1.0, min(8.0, avail_w / max(1.0, unit_width), avail_h / max(0.1, font_height)))
    symbol_w = symbol_base * fallback_size / 12.0
    wrapped = _wrap_annotation_lines(font, text, fallback_size, avail_w, symbol_w)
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
            (symbol_w if idx == 0 else 0.0) + font.text_length(line, fontsize=fallback_size)
            for idx, line in enumerate(wrapped)
        )
        if wrapped
        else symbol_w
    )
    return fallback_size, wrapped, block_w, block_h
