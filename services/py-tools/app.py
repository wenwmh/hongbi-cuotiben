import asyncio
import base64
import hashlib
from io import BytesIO
import json
import logging
import math
import os
from pathlib import Path
import re
import subprocess
import sys
from threading import Lock
from tempfile import TemporaryFile
from typing import Literal
import unicodedata
import xml.parsers.expat as expat
import zipfile

from fastapi import FastAPI, HTTPException, Request
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from starlette.responses import JSONResponse, StreamingResponse
from PIL import Image, ImageOps
from pillow_heif import register_heif_opener
from pydantic import BaseModel, ConfigDict, Field, field_validator
import pymupdf as pdf

app = FastAPI(title='Hongbi lightweight tools')
Image.MAX_IMAGE_PIXELS = 30_000_000
register_heif_opener()
log = logging.getLogger(__name__)
# PyMuPDF does not support concurrent use from multiple threads in one process.
pdf_lock = Lock()

MATH_BODY_BYTES = 65_536
MATH_IPC_BYTES = 96_000


@app.exception_handler(RequestValidationError)
async def handle_validation_error(request: Request, exc: RequestValidationError):
    # 对 /math/* 路由返回脱敏 422，绝不回显原始学生步骤或公式输入；
    # 对其他路由亦防御孤立 UTF-16 代理项触发 Starlette 序列化 UnicodeEncodeError 500
    if request.url.path.startswith('/math/'):
        return JSONResponse({'detail': 'invalid mathematical input'}, status_code=422)
    try:
        return await request_validation_exception_handler(request, exc)
    except UnicodeError:
        return JSONResponse({'detail': 'invalid request payload'}, status_code=422)


class MathInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    student_latex: str = Field(min_length=1, max_length=1200)
    reference_latex: str = Field(min_length=1, max_length=1200)
    domain: Literal['real', 'complex'] = 'real'
    variables: list[str] = Field(default_factory=list, max_length=8)


class ScriptInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    script: str = Field(min_length=1, max_length=8000)


_VAR_NAME_RE = re.compile(r'[A-Za-z][A-Za-z0-9_]{0,23}\Z')


class StepChainInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    steps: list[str] = Field(min_length=2, max_length=20)
    domain: Literal['real', 'complex'] = 'real'
    variables: list[str] = Field(default_factory=list, max_length=8)

    @field_validator('steps')
    @classmethod
    def validate_steps(cls, value: list[str]) -> list[str]:
        for step in value:
            if not 1 <= len(step) <= 1200 or '\x00' in step:
                raise ValueError('each step must be 1..1200 characters without NUL bytes')
        return value

    @field_validator('variables')
    @classmethod
    def validate_variables(cls, value: list[str]) -> list[str]:
        for var in value:
            if not _VAR_NAME_RE.fullmatch(var):
                raise ValueError('invalid variable name')
        return value


def math_child(payload, fallback, timeout=3):
    try:
        raw = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        if len(raw) > MATH_IPC_BYTES:
            return {**fallback, 'error': 'mathematical input exceeds byte budget'}
        process = subprocess.run(
            [sys.executable, '-I', str(Path(__file__).with_name('math_worker.py'))],
            input=raw,
            capture_output=True,
            timeout=timeout,
            env={'PATH': '/usr/bin:/bin'},
            check=True,
        )
        result = json.loads(process.stdout.decode('utf-8'))
        if result.get('error'):
            log.info("Mathematical input rejected (input omitted)")
        return {**fallback, **result}
    except (subprocess.TimeoutExpired, subprocess.CalledProcessError, ValueError):
        return {**fallback, 'error': 'mathematical computation exceeded limits or failed'}


@app.post('/math/verify')
@app.post('/math/equivalence')
def equivalent(body: MathInput):
    return math_child(body.model_dump(), {'equivalent': None, 'simplified_student': '', 'simplified_reference': ''})


@app.post('/math/script')
@app.post('/math/sympy-check')
def sympy_check(body: ScriptInput):
    return math_child(body.model_dump(), {'stdout': '', 'values': {}})


@app.post('/math/step-chain')
def step_chain(body: StepChainInput):
    return math_child(
        body.model_dump(),
        {'all_equivalent': None, 'first_error_index': None, 'transitions': []},
        timeout=4,
    )


class MathBodyBudget:
    def __init__(self, inner_app):
        self.app = inner_app
        self.slots = asyncio.Semaphore(4)
        self.admitted = 0

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http' or not scope['path'].startswith('/math/'):
            return await self.app(scope, receive, send)
        headers = dict(scope['headers'])
        length = headers.get(b'content-length')
        async def reject(code, message):
            await JSONResponse({'detail': message}, code)(scope, receive, send)
        if length is not None and (not length.isdigit() or int(length) > MATH_BODY_BYTES):
            return await reject(413, 'Math request exceeds byte budget')
        if self.admitted >= 16:
            return await reject(503, 'Math tools queue full; retry later')
        self.admitted += 1
        acquired = False
        try:
            try:
                await asyncio.wait_for(self.slots.acquire(), timeout=10)
                acquired = True
            except TimeoutError:
                return await reject(503, 'Math tools queue timed out; retry later')
            data = bytearray()
            try:
                async with asyncio.timeout(10):
                    while True:
                        event = await receive()
                        if event['type'] == 'http.disconnect':
                            return
                        body = event.get('body', b'')
                        if len(data) + len(body) > MATH_BODY_BYTES:
                            return await reject(413, 'Math request exceeds byte budget')
                        data.extend(body)
                        if not event.get('more_body'):
                            break
            except TimeoutError:
                return await reject(408, 'Math request body timed out')
            async def replay():
                nonlocal data
                if data is None:
                    return await receive()
                payload, data = bytes(data), None
                return {'type': 'http.request', 'body': payload, 'more_body': False}
            return await self.app(scope, replay, send)
        finally:
            if acquired:
                self.slots.release()
            self.admitted -= 1


app.add_middleware(MathBodyBudget)


DOCUMENT_BYTES = 21_000_000
PDF_BYTES = 64_000_000
RENDER_BYTES = 86_000_000


def stream_file(output, prefix=b'', suffix=b'', encode_chunks=False):
    from starlette.background import BackgroundTask
    length = output.tell()
    output.seek(0)
    def chunks():
        try:
            if prefix: yield prefix
            while data := output.read(3 * 32768):
                yield base64.b64encode(data) if encode_chunks else data
            if suffix: yield suffix
        finally:
            output.close()
    size = (4*((length+2)//3) if encode_chunks else length) + len(prefix) + len(suffix)
    return StreamingResponse(chunks(), media_type='application/json', headers={'Content-Length': str(size)}, background=BackgroundTask(output.close))


class PdfBodyBudget:
    def __init__(self, app):
        self.app = app
        self.slots = asyncio.Semaphore(1)
        self.admitted = 0

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http' or not (
            scope['path'].startswith('/pdf/')
            or scope['path'].startswith('/image/')
            or scope['path'] == '/annotate'
            or scope['path'] == '/docx/extract'
        ):
            return await self.app(scope, receive, send)
        length = dict(scope['headers']).get(b'content-length', b'0')
        budget = (
            PDF_BYTES
            if scope['path'] == '/pdf/merge'
            else DOCX_MAX_BYTES
            if scope['path'] == '/docx/extract'
            else DOCUMENT_BYTES
        )
        limit = ((budget + 2)//3)*4 + 1_000_000
        async def reject(code, message):
            await JSONResponse({'detail': message}, code)(scope, receive, send)
        if not length.isdigit() or int(length) > limit:
            return await reject(413, 'PDF request exceeds byte budget')
        if self.admitted >= 5:
            return await reject(503, 'PDF tools queue full; retry later')
        self.admitted += 1
        acquired = False
        try:
            try:
                await asyncio.wait_for(self.slots.acquire(), timeout=15)
                acquired = True
            except TimeoutError:
                return await reject(503, 'PDF tools queue timed out; retry later')
            return await self.read_body(scope, receive, send, reject, limit)
        finally:
            if acquired: self.slots.release()
            self.admitted -= 1

    async def read_body(self, scope, receive, send, reject, limit):
        data = bytearray()
        try:
            async with asyncio.timeout(30):
                while True:
                    event = await receive()
                    if event['type'] == 'http.disconnect': return
                    body = event.get('body', b'')
                    if len(data)+len(body) > limit: return await reject(413, 'PDF request exceeds byte budget')
                    data.extend(body)
                    if not event.get('more_body'): break
        except TimeoutError:
            return await reject(408, 'PDF request body timed out')
        async def replay():
            nonlocal data
            if data is None: return await receive()
            payload, data = bytes(data), None
            return {'type':'http.request', 'body':payload}
        await self.app(scope, replay, send)


app.add_middleware(PdfBodyBudget)


class Document(BaseModel):
    data: str = Field(max_length=((DOCUMENT_BYTES+2)//3)*4)
    mime: Literal['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/heic']


def decode(data):
    return base64.b64decode(data, validate=True)


def encode(data):
    return base64.b64encode(data).decode('ascii')


def open_document(body, limit=DOCUMENT_BYTES):
    raw = decode(body.data)
    if len(raw)>limit: raise ValueError('Source exceeds byte budget')
    if body.mime == 'application/pdf':
        if not raw.startswith(b'%PDF-'):
            raise ValueError('not PDF')
        doc = pdf.open(stream=raw, filetype='pdf')
        if doc.needs_pass or not 1 <= len(doc) <= 200:
            doc.close()
            raise ValueError('encrypted PDF or invalid page count')
        return doc
    with Image.open(BytesIO(raw)) as src:
        formats = {'image/png': 'PNG', 'image/jpeg': 'JPEG', 'image/webp': 'WEBP', 'image/heic': 'HEIF'}
        if src.format != formats[body.mime] or src.width * src.height > Image.MAX_IMAGE_PIXELS:
            raise ValueError('image too large')
        img = ImageOps.exif_transpose(src).convert('RGB')
        rgb = BytesIO()
        img.save(rgb, 'PNG')
    with pdf.open(stream=rgb.getvalue(), filetype='png') as src:
        return pdf.open(stream=src.convert_to_pdf(), filetype='pdf')


@app.get('/health')
def health():
    return {'ok': True}


@app.post('/pdf/info')
def document_info(body: Document):
    try:
        with pdf_lock, open_document(body) as doc:
            return {'page_count': len(doc)}
    except Exception as e:
        raise HTTPException(422, 'cannot open source') from e


@app.post('/pdf/render')
def render(body: Document):
    output = TemporaryFile()
    try:
        with pdf_lock, open_document(body) as doc:
            output.write(f'{{"page_count":{len(doc)},"pages":['.encode())
            for i, p in enumerate(doc, 1):
                longest = max(p.rect.width, p.rect.height)
                if longest <= 0:
                    raise ValueError('invalid rectangle')
                factor = 2400 / longest
                full = p.get_pixmap(matrix=pdf.Matrix(factor, factor), colorspace=pdf.csRGB, alpha=False)
                prev = p.get_pixmap(matrix=pdf.Matrix(1600 / longest, 1600 / longest), colorspace=pdf.csRGB, alpha=False)
                f, v = full.tobytes('jpeg', jpg_quality=87), prev.tobytes('jpeg', jpg_quality=78)
                if output.tell()+4*((len(f)+2)//3+(len(v)+2)//3)+1024 > RENDER_BYTES:
                    raise ValueError('render output exceeds limit')
                if i != 1: output.write(b',')
                output.write(json.dumps(dict(page=i, width=full.width, height=full.height, rotation=p.rotation,
                                  matrix=list(p.rotation_matrix * pdf.Matrix(factor, factor)), full=encode(f), preview=encode(v)), separators=(',', ':')).encode())
            output.write(b']}')
        return stream_file(output)
    except Exception as e:
        output.close()
        raise HTTPException(422, 'cannot render source') from e


class Mark(BaseModel):
    page: int = Field(ge=1, le=200)
    anchorY: float | None = Field(default=None, ge=0, le=1000)
    bbox: tuple[float, float, float, float] | None = None
    text: str = Field(min_length=1, max_length=150)


class SummaryStep(BaseModel):
    step: str = Field(min_length=1, max_length=200)
    score: float = Field(ge=0, le=10000)
    maxScore: float = Field(ge=0, le=10000)
    note: str | None = Field(default=None, max_length=600)


class SummaryItem(BaseModel):
    questionNo: str = Field(min_length=1, max_length=60)
    page: int | None = Field(default=None, ge=1, le=200)
    verdict: Literal['correct', 'partial', 'wrong', 'blank', 'review'] = 'review'
    scoreText: str = Field(min_length=1, max_length=40)
    errorTag: str | None = Field(default=None, max_length=60)
    comment: str | None = Field(default=None, max_length=2000)
    lostSteps: list[SummaryStep] = Field(default_factory=list, max_length=30)


class SummarySheet(BaseModel):
    title: str = Field(min_length=1, max_length=120)
    subtitle: str | None = Field(default=None, max_length=160)
    totalText: str = Field(min_length=1, max_length=80)
    statsText: str | None = Field(default=None, max_length=160)
    items: list[SummaryItem] = Field(default_factory=list, max_length=300)


class Annotated(Document):
    header: str | None = Field(default=None, max_length=150)
    annotations: list[Mark] = Field(default_factory=list, max_length=1000)
    summarySheet: SummarySheet | None = None


def clean_pages(src, out):
    # Keep approved visible appearances, not annotation dictionaries or actions.
    if len(out)+len(src)>200: raise ValueError('too many merged pages')
    for p in src:
        for annot in list(p.annots() or []):
            if annot.type[1] not in ('Ink', 'FreeText') or annot.flags & (1 | 2 | 32):
                p.delete_annot(annot)
                continue
            for key in set(src.xref_get_keys(annot.xref)).intersection(
                    ('A', 'AA', 'Dest', 'URI', 'JS', 'FS', 'RichMedia', 'Next', 'PA', 'Popup')):
                src.xref_set_key(annot.xref, key, 'null')
    src.bake(annots=True, widgets=False)
    for p in src:
        rotation = p.rotation
        visible = p.rect
        # show_pdf_page uses the source transformation matrix for the CropBox;
        # read it unrotated, then explicitly rotate the clipped form into display space.
        p.set_rotation(0)
        dest = out.new_page(width=visible.width, height=visible.height)
        if p.get_contents(): dest.show_pdf_page(dest.rect, src, p.number, rotate=-rotation)


def encode_pdf(doc):
    # Defense in depth for unusual references within imported resource dictionaries.
    # A broken/unsupported destination fails closed instead of returning the source.
    denied = ('OpenAction', 'A', 'AA', 'Dest', 'PA', 'JS', 'JavaScript', 'EmbeddedFiles', 'AF', 'EF', 'AcroForm', 'RichMedia', 'XFA', 'URI', 'Annots')
    for xref in range(1,doc.xref_length()):
        keys = doc.xref_get_keys(xref)
        kind = doc.xref_get_key(xref,'Type')[1] if 'Type' in keys else None
        action = doc.xref_get_key(xref,'S')[1] if 'S' in keys else None
        if kind in ('/Annot','/Action','/Filespec','/EmbeddedFile') or action in ('/JavaScript','/URI','/Launch','/GoTo','/GoToR','/GoToE','/SubmitForm','/ImportData','/Rendition'):
            doc.update_object(xref,'<< >>')
        else:
            for key in denied:
                if key in keys: doc.xref_set_key(xref,key,'null')
    output = TemporaryFile()
    try:
        class BoundedWriter:
            seek = output.seek
            tell = output.tell

            def write(self, data):
                if output.tell()+len(data)>PDF_BYTES:
                    raise ValueError('PDF output exceeds byte budget')
                return output.write(data)

        doc.save(BoundedWriter(), garbage=4, deflate=True)
        return stream_file(output, b'{"pdf":"', b'"}', encode_chunks=True)
    except BaseException:
        output.close()
        raise


_COLOR_RED = (0.82, 0.08, 0.12)
_COLOR_RED_BORDER = (0.94, 0.62, 0.62)
_COLOR_RED_BG = (1.0, 0.96, 0.96)
_COLOR_AMBER = (0.76, 0.28, 0.04)
_COLOR_AMBER_BORDER = (0.95, 0.72, 0.45)
_COLOR_AMBER_BG = (1.0, 0.97, 0.93)
_COLOR_GREEN = (0.08, 0.48, 0.24)
_COLOR_GREEN_BORDER = (0.56, 0.86, 0.68)
_COLOR_GREEN_BG = (0.94, 0.99, 0.96)
_COLOR_INK = (0.12, 0.15, 0.20)
_COLOR_MUTED = (0.42, 0.46, 0.53)
_COLOR_LINE = (0.87, 0.89, 0.92)
_COLOR_CARD_BG = (0.988, 0.99, 0.994)

_GLYPHS = {
    '✓': [(0, -4, 3, 0), (3, 0, 10, -10)],
    '×': [(0, -9, 9, 0), (0, 0, 9, -9)],
    '△': [(0, 0, 5, -10), (5, -10, 10, 0), (10, 0, 0, 0)],
}

_VERDICT_SYMBOL = {
    'correct': '✓',
    'partial': '△',
    'wrong': '×',
    'blank': '×',
    'review': '?',
}


def _badge_palette(symbol: str):
    if symbol == '✓':
        return _COLOR_GREEN, _COLOR_GREEN_BORDER, _COLOR_GREEN_BG
    if symbol == '△':
        return _COLOR_AMBER, _COLOR_AMBER_BORDER, _COLOR_AMBER_BG
    return _COLOR_RED, _COLOR_RED_BORDER, _COLOR_RED_BG


def _corner_radius(rect: pdf.Rect, px: float = 4.0) -> float:
    short = min(rect.width, rect.height)
    if short <= 0:
        return 0.0
    return min(0.45, px / short)


def _format_num(value: float) -> str:
    return str(int(value)) if float(value).is_integer() else f'{value:g}'


_NO_LINE_START = set('。，、；：！？）》】」』.,;:!?)]}')


def _wrap_text(text: str, font: pdf.Font, fontsize: float, max_width: float) -> list[str]:
    if not text:
        return []
    limit = max(fontsize, max_width)
    out: list[str] = []
    for raw_line in text.split('\n'):
        line = raw_line.strip()
        if not line:
            if out and out[-1] != '':
                out.append('')
            continue
        cur = ''
        for ch in line:
            cand = cur + ch
            if cur and font.text_length(cand, fontsize=fontsize) > limit:
                # Chinese kinsoku (避头点): keep a single trailing punctuation mark on the current line
                if ch in _NO_LINE_START and font.text_length(cand, fontsize=fontsize) <= limit + fontsize * 0.85:
                    cur = cand
                    continue
                # Prefer breaking at a trailing space when wrapping ASCII phrases
                if ' ' in cur and ch.isascii() and ch != ' ':
                    head, tail = cur.rsplit(' ', 1)
                    if head and font.text_length(tail + ch, fontsize=fontsize) <= limit:
                        out.append(head.rstrip())
                        cur = tail + ch
                        continue
                out.append(cur.rstrip())
                cur = '' if ch == ' ' else ch
            else:
                cur = cand
        if cur:
            out.append(cur.rstrip())
    return out


def _draw_text(page, pos: tuple[float, float], text: str, font: pdf.Font, fontsize: float, color):
    if not text:
        return
    writer = pdf.TextWriter(page.rect)
    writer.append(pos, text, font=font, fontsize=fontsize)
    writer.write_text(page, color=color, overlay=True)


def _draw_glyph(page, x: float, baseline_y: float, symbol: str, size: float, color):
    lines = _GLYPHS.get(symbol, [])
    for a, b, c, d in lines:
        page.draw_line(
            (x + a * size / 12, baseline_y + b * size / 12),
            (x + c * size / 12, baseline_y + d * size / 12),
            color=color,
            width=max(0.7, size / 9),
            overlay=True,
        )
    return bool(lines)


def render_summary_sheet(doc, sheet: SummarySheet, font: pdf.Font):
    a4_w, a4_h = 595.28, 841.89
    m_x, m_top, m_bot = 36.0, 34.0, 38.0
    content_w = a4_w - 2 * m_x
    font_h = font.ascender - font.descender
    summary_page_numbers: list[int] = []

    def open_page(is_first: bool):
        if len(doc) >= 200:
            return None, m_top
        p = doc.new_page(width=a4_w, height=a4_h)
        summary_page_numbers.append(p.number)
        # Top thin crimson accent bar
        p.draw_rect(pdf.Rect(0, 0, a4_w, 4.0), color=None, fill=_COLOR_RED, overlay=True)
        y = m_top
        if is_first:
            title_size = 15.0
            total_size = 11.5
            # Total score pill on top right
            total_w = font.text_length(sheet.totalText, fontsize=total_size)
            pill_pad_x, pill_pad_y = 10.0, 4.5
            pill_w = min(content_w * 0.45, total_w + 2 * pill_pad_x)
            pill_h = font_h * total_size + 2 * pill_pad_y
            pill_x = a4_w - m_x - pill_w
            pill_rect = pdf.Rect(pill_x, y - 2, pill_x + pill_w, y - 2 + pill_h)
            p.draw_rect(pill_rect, color=_COLOR_RED_BORDER, fill=_COLOR_RED_BG, width=0.9, radius=0.25, overlay=True)
            eff_total_size = min(total_size, (pill_w - 2 * pill_pad_x) / max(1.0, font.text_length(sheet.totalText, fontsize=1)))
            _draw_text(
                p,
                (pill_x + (pill_w - font.text_length(sheet.totalText, fontsize=eff_total_size)) / 2,
                 pill_rect.y0 + pill_pad_y + font.ascender * eff_total_size),
                sheet.totalText,
                font,
                eff_total_size,
                _COLOR_RED,
            )

            # Title on top left
            title_max_w = max(80.0, pill_x - m_x - 12.0)
            eff_title_size = min(title_size, title_max_w / max(1.0, font.text_length(sheet.title, fontsize=1)))
            _draw_text(p, (m_x, y + font.ascender * eff_title_size), sheet.title, font, eff_title_size, _COLOR_INK)
            y += font_h * eff_title_size + 4.0

            if sheet.subtitle:
                sub_size = 9.5
                for line in _wrap_text(sheet.subtitle, font, sub_size, title_max_w)[:2]:
                    _draw_text(p, (m_x, y + font.ascender * sub_size), line, font, sub_size, _COLOR_MUTED)
                    y += font_h * sub_size + 2.0

            y = max(y, pill_rect.y1 + 6.0)
            if sheet.statsText:
                stats_size = 9.0
                for line in _wrap_text(sheet.statsText, font, stats_size, content_w)[:2]:
                    _draw_text(p, (m_x, y + font.ascender * stats_size), line, font, stats_size, _COLOR_MUTED)
                    y += font_h * stats_size + 2.0
            y += 4.0
            p.draw_line((m_x, y), (a4_w - m_x, y), color=_COLOR_LINE, width=0.8, overlay=True)
            y += 12.0
        else:
            hdr_size = 9.5
            cont_title = f'{sheet.title}（续）'
            _draw_text(p, (m_x, y + font.ascender * hdr_size), cont_title, font, hdr_size, _COLOR_MUTED)
            tw = font.text_length(sheet.totalText, fontsize=hdr_size)
            _draw_text(p, (a4_w - m_x - tw, y + font.ascender * hdr_size), sheet.totalText, font, hdr_size, _COLOR_RED)
            y += font_h * hdr_size + 6.0
            p.draw_line((m_x, y), (a4_w - m_x, y), color=_COLOR_LINE, width=0.6, overlay=True)
            y += 12.0
        return p, y

    page, cursor_y = open_page(True)
    if page is None:
        return

    if not sheet.items:
        _draw_text(page, (m_x, cursor_y + 12), '暂无题目批改记录。', font, 10.0, _COLOR_MUTED)
    else:
        body_size = 9.2
        line_h = font_h * body_size + 3.6
        card_pad_x = 12.0
        card_pad_y = 8.0
        header_size = 10.2
        header_h = font_h * header_size + 4.0
        tag_size = 8.2
        inner_text_w = content_w - 2 * card_pad_x - 6.0

        for item in sheet.items:
            sym = _VERDICT_SYMBOL.get(item.verdict, '?')
            fg, border, tint = _badge_palette(sym)

            # Build wrapped body lines: list of (text, color)
            body_lines: list[tuple[str, tuple[float, float, float]]] = []
            for st in item.lostSteps:
                score_part = f'{_format_num(st.score)}/{_format_num(st.maxScore)}分'
                raw = f'• 扣分点｜{st.step}（{score_part}）'
                if st.note:
                    raw += f'：{st.note}'
                for wl in _wrap_text(raw, font, body_size, inner_text_w):
                    body_lines.append((wl, _COLOR_INK))
            if item.comment:
                prefix = '评语：' if item.lostSteps else ''
                for wl in _wrap_text(prefix + item.comment, font, body_size, inner_text_w):
                    body_lines.append((wl, _COLOR_MUTED if item.lostSteps else _COLOR_INK))

            is_compact_correct = item.verdict == 'correct' and not body_lines and not item.errorTag

            def draw_card_chunk(cur_page, y0: float, lines_chunk: list[tuple[str, tuple[float, float, float]]], continued: bool):
                if is_compact_correct and not continued:
                    ch = header_h + 10.0
                    rect = pdf.Rect(m_x, y0, m_x + content_w, y0 + ch)
                    cur_page.draw_rect(rect, color=_COLOR_LINE, fill=(1.0, 1.0, 1.0), width=0.6, radius=_corner_radius(rect, 4.0), overlay=True)
                    cur_page.draw_rect(pdf.Rect(m_x + 1.5, y0 + 2.5, m_x + 4.5, y0 + ch - 2.5), color=None, fill=fg, radius=0.4, overlay=True)
                    base_y = y0 + 5.0 + font.ascender * header_size
                    gx = m_x + card_pad_x
                    has_g = _draw_glyph(cur_page, gx, base_y, sym, header_size, fg)
                    qx = gx + (13.0 * header_size / 12 if has_g else 0.0)
                    q_label = item.questionNo if item.questionNo.startswith('第') else f'第 {item.questionNo} 题'
                    if not has_g:
                        q_label = f'{sym} {q_label}'
                    _draw_text(cur_page, (qx, base_y), q_label, font, header_size, _COLOR_INK)
                    meta_x = qx + font.text_length(q_label, fontsize=header_size) + 8.0
                    meta_txt = f'第 {item.page} 页' if item.page else '未定位'
                    _draw_text(cur_page, (meta_x, base_y), meta_txt, font, tag_size, _COLOR_MUTED)
                    score_txt = f'{item.scoreText} 分'
                    sw = font.text_length(score_txt, fontsize=header_size)
                    _draw_text(cur_page, (m_x + content_w - card_pad_x - sw, base_y), score_txt, font, header_size, fg)
                    return y0 + ch + 6.0

                body_block_h = (len(lines_chunk) * line_h + (5.0 if lines_chunk else 0.0))
                ch = card_pad_y * 2 + header_h + body_block_h
                rect = pdf.Rect(m_x, y0, m_x + content_w, y0 + ch)
                fill_bg = (1.0, 1.0, 1.0) if item.verdict == 'correct' else _COLOR_CARD_BG
                cur_page.draw_rect(rect, color=_COLOR_LINE, fill=fill_bg, width=0.7, radius=_corner_radius(rect, 4.0), overlay=True)
                cur_page.draw_rect(pdf.Rect(m_x + 1.5, y0 + 3.0, m_x + 4.5, y0 + ch - 3.0), color=None, fill=fg, radius=0.4, overlay=True)

                # Header row inside card
                hdr_base = y0 + card_pad_y + font.ascender * header_size
                gx = m_x + card_pad_x
                has_g = _draw_glyph(cur_page, gx, hdr_base, sym, header_size, fg)
                qx = gx + (13.0 * header_size / 12 if has_g else 0.0)
                q_label = item.questionNo if item.questionNo.startswith('第') else f'第 {item.questionNo} 题'
                if continued:
                    q_label += '（续）'
                if not has_g:
                    q_label = f'{sym} {q_label}'
                _draw_text(cur_page, (qx, hdr_base), q_label, font, header_size, _COLOR_INK)
                cx = qx + font.text_length(q_label, fontsize=header_size) + 8.0

                # Page badge
                page_txt = f'P{item.page}' if item.page else '未定位'
                pw = font.text_length(page_txt, fontsize=tag_size) + 8.0
                ph = font_h * tag_size + 4.0
                py0 = y0 + card_pad_y + (header_h - ph) / 2 - 1.0
                cur_page.draw_rect(pdf.Rect(cx, py0, cx + pw, py0 + ph), color=_COLOR_LINE, fill=(1.0, 1.0, 1.0), width=0.5, radius=0.25, overlay=True)
                _draw_text(cur_page, (cx + 4.0, py0 + 2.0 + font.ascender * tag_size), page_txt, font, tag_size, _COLOR_MUTED)
                cx += pw + 6.0

                # Score on far right
                score_txt = f'{item.scoreText} 分'
                sw = font.text_length(score_txt, fontsize=header_size)
                score_x = m_x + content_w - card_pad_x - sw
                _draw_text(cur_page, (score_x, hdr_base), score_txt, font, header_size, fg)

                # Error tag pill if space allows
                if item.errorTag and not continued:
                    tw = font.text_length(item.errorTag, fontsize=tag_size) + 10.0
                    if cx + tw + 8.0 < score_x:
                        cur_page.draw_rect(pdf.Rect(cx, py0, cx + tw, py0 + ph), color=border, fill=tint, width=0.6, radius=0.25, overlay=True)
                        _draw_text(cur_page, (cx + 5.0, py0 + 2.0 + font.ascender * tag_size), item.errorTag, font, tag_size, fg)

                # Body lines
                if lines_chunk:
                    ly = y0 + card_pad_y + header_h + 4.0
                    for txt, col in lines_chunk:
                        if txt:
                            _draw_text(cur_page, (m_x + card_pad_x + 2.0, ly + font.ascender * body_size), txt, font, body_size, col)
                        ly += line_h
                return y0 + ch + 8.0

            # Paginate card (and split ultra-long cards cleanly across pages if needed)
            remaining = body_lines
            continued = False
            while True:
                avail_h = (a4_h - m_bot) - cursor_y
                if is_compact_correct and not continued:
                    needed = header_h + 10.0
                    if needed > avail_h and cursor_y > m_top + 60.0:
                        page, cursor_y = open_page(False)
                        if page is None:
                            return
                    cursor_y = draw_card_chunk(page, cursor_y, [], False)
                    break

                total_needed = card_pad_y * 2 + header_h + (len(remaining) * line_h + (5.0 if remaining else 0.0))
                if total_needed <= avail_h:
                    cursor_y = draw_card_chunk(page, cursor_y, remaining, continued)
                    break

                # Try moving whole card to a fresh page first if current page already has content
                if cursor_y > m_top + 60.0:
                    page, cursor_y = open_page(False)
                    if page is None:
                        return
                    avail_h = (a4_h - m_bot) - cursor_y
                    if total_needed <= avail_h:
                        cursor_y = draw_card_chunk(page, cursor_y, remaining, continued)
                        break

                # Even on a fresh page, split remaining lines across pages
                max_lines = max(1, int((avail_h - card_pad_y * 2 - header_h - 5.0) // line_h))
                chunk = remaining[:max_lines]
                remaining = remaining[max_lines:]
                cursor_y = draw_card_chunk(page, cursor_y, chunk, continued)
                continued = True
                if not remaining:
                    break
                page, cursor_y = open_page(False)
                if page is None:
                    return

    # Stamp clean page numbers at bottom of each summary page (re-fetch via doc[num] since new_page invalidates old Page handles)
    total_sp = len(summary_page_numbers)
    foot_size = 8.5
    for idx, page_no in enumerate(summary_page_numbers, 1):
        sp = doc[page_no]
        foot = f'批改评语单 · 第 {idx} / {total_sp} 页'
        fw = font.text_length(foot, fontsize=foot_size)
        _draw_text(sp, ((a4_w - fw) / 2, a4_h - 18.0), foot, font, foot_size, _COLOR_MUTED)


@app.post('/annotate')
@app.post('/pdf/annotate')
def annotate(body: Annotated):
    try:
        with pdf_lock, open_document(body) as src, pdf.open() as doc:
            clean_pages(src, doc)
            font = pdf.Font('cjk')
            marks = ([Mark(page=1, text=body.header)] if body.header else []) + body.annotations
            margin_rows: dict[int, int] = {}
            occupied_right: dict[int, list[tuple[float, float]]] = {}
            font_height = font.ascender - font.descender
            pad_x_ratio, pad_y_ratio = 0.42, 0.25

            for i, mark in enumerate(marks):
                p = doc[mark.page - 1]
                is_header = bool(body.header and i == 0)
                sym = mark.text[0]
                lines = _GLYPHS.get(sym, [])
                text = mark.text[1:] if lines else mark.text
                fg_color, border_color, _ = _badge_palette(sym) if not is_header else (_COLOR_RED, _COLOR_RED_BORDER, _COLOR_RED_BG)

                margin = min(8.0, p.rect.width / 12, p.rect.height / 12)
                symbol_space = 13.0 if lines else 0.0
                unit_text_w = font.text_length(text, fontsize=1) + symbol_space / 12
                unit_box_w = unit_text_w + 2 * pad_x_ratio
                unit_box_h = font_height + 2 * pad_y_ratio
                base_size = 11.5 if is_header else 10.5
                size = min(
                    base_size,
                    (p.rect.width - 2 * margin) / max(1.0, unit_box_w),
                    (p.rect.height - 2 * margin) / max(1.0, unit_box_h),
                )
                pad_x = pad_x_ratio * size
                pad_y = pad_y_ratio * size
                box_w = unit_box_w * size
                box_h = unit_box_h * size

                if is_header:
                    box_x, box_y = margin, margin
                elif mark.bbox is not None:
                    x1, y1, x2, y2 = mark.bbox
                    if not (0 <= x1 < x2 <= 1000 and 0 <= y1 < y2 <= 1000):
                        raise ValueError('invalid bbox')
                    box_x = x2 * p.rect.width / 1000 - box_w
                    box_y = y1 * p.rect.height / 1000
                elif mark.anchorY is not None:
                    box_x = p.rect.width - margin - box_w
                    box_y = mark.anchorY * p.rect.height / 1000 - box_h / 2
                else:
                    row = margin_rows.get(mark.page, 0)
                    top_offset = (box_h + 8.0) if (body.header and mark.page == 1) else 0.0
                    box_x = p.rect.width - margin - box_w
                    box_y = margin + top_offset + row * (box_h + 4.0)
                    margin_rows[mark.page] = row + 1

                box_x = max(margin, min(box_x, p.rect.width - margin - box_w))
                box_y = max(margin, min(box_y, p.rect.height - margin - box_h))

                # Avoid overlapping adjacent right-margin badges when anchorY values are close
                if not is_header and mark.bbox is None:
                    slots = occupied_right.setdefault(mark.page, [])
                    for ey0, ey1 in slots:
                        if box_y < ey1 + 2.5 and box_y + box_h > ey0 - 2.5:
                            box_y = ey1 + 2.5
                    box_y = max(margin, min(box_y, p.rect.height - margin - box_h))
                    slots.append((box_y, box_y + box_h))
                    slots.sort()

                pill = pdf.Rect(box_x, box_y, box_x + box_w, box_y + box_h)
                p.draw_rect(
                    pill,
                    color=border_color,
                    fill=(1.0, 1.0, 1.0),
                    width=max(0.55, size / 13),
                    radius=0.25,
                    overlay=True,
                )

                text_x = box_x + pad_x
                baseline_y = box_y + pad_y + font.ascender * size
                for a, b, c, d in lines:
                    p.draw_line(
                        (text_x + a * size / 12, baseline_y + b * size / 12),
                        (text_x + c * size / 12, baseline_y + d * size / 12),
                        color=fg_color,
                        width=max(0.7, size / 9),
                        overlay=True,
                    )
                if text:
                    writer = pdf.TextWriter(p.rect)
                    writer.append((text_x + symbol_space * size / 12, baseline_y), text, font=font, fontsize=size)
                    writer.write_text(p, color=fg_color, overlay=True)

            if body.summarySheet is not None:
                render_summary_sheet(doc, body.summarySheet, font)

            doc.subset_fonts()
            return encode_pdf(doc)
    except Exception as e:
        raise HTTPException(422, 'cannot annotate source') from e


class Merge(BaseModel):
    documents: list[str] = Field(min_length=1, max_length=200)


class TextPdfInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    title: str = Field(min_length=1, max_length=200)
    subtitle: str | None = Field(default=None, max_length=200)
    body: str = Field(min_length=1, max_length=24000)


@app.post('/pdf/from-text')
def pdf_from_text(body: TextPdfInput):
    try:
        with pdf_lock, pdf.open() as doc:
            font = pdf.Font('cjk')
            a4_w, a4_h = 595.28, 841.89
            m_x, m_top, m_bot = 40.0, 40.0, 42.0
            content_w = a4_w - 2 * m_x
            font_h = font.ascender - font.descender
            page_numbers: list[int] = []

            def open_text_page(is_first: bool):
                if len(doc) >= 40:
                    return None, m_top
                p = doc.new_page(width=a4_w, height=a4_h)
                page_numbers.append(p.number)
                y = m_top
                if is_first:
                    t_size = 14.5
                    for line in _wrap_text(body.title, font, t_size, content_w)[:3]:
                        _draw_text(p, (m_x, y + font.ascender * t_size), line, font, t_size, _COLOR_INK)
                        y += font_h * t_size + 4.0
                    if body.subtitle:
                        s_size = 9.5
                        for line in _wrap_text(body.subtitle, font, s_size, content_w)[:2]:
                            _draw_text(p, (m_x, y + font.ascender * s_size), line, font, s_size, _COLOR_MUTED)
                            y += font_h * s_size + 3.0
                    y += 4.0
                    p.draw_line((m_x, y), (a4_w - m_x, y), color=_COLOR_LINE, width=0.8, overlay=True)
                    y += 14.0
                else:
                    h_size = 9.0
                    _draw_text(p, (m_x, y + font.ascender * h_size), f'{body.title[:60]}（续）', font, h_size, _COLOR_MUTED)
                    y += font_h * h_size + 6.0
                    p.draw_line((m_x, y), (a4_w - m_x, y), color=_COLOR_LINE, width=0.6, overlay=True)
                    y += 12.0
                return p, y

            page, cursor_y = open_text_page(True)
            if page is None:
                raise ValueError('cannot create page')

            body_size = 11.0
            line_h = font_h * body_size + 6.5
            for line in _wrap_text(body.body, font, body_size, content_w):
                if cursor_y + line_h > a4_h - m_bot:
                    page, cursor_y = open_text_page(False)
                    if page is None:
                        break
                if line:
                    _draw_text(page, (m_x, cursor_y + font.ascender * body_size), line, font, body_size, _COLOR_INK)
                cursor_y += line_h

            total_pages = len(page_numbers)
            foot_size = 8.5
            for idx, pno in enumerate(page_numbers, 1):
                sp = doc[pno]
                foot = f'学生文字作答 · 第 {idx} / {total_pages} 页'
                fw = font.text_length(foot, fontsize=foot_size)
                _draw_text(sp, ((a4_w - fw) / 2, a4_h - 18.0), foot, font, foot_size, _COLOR_MUTED)

            doc.subset_fonts()
            return encode_pdf(doc)
    except Exception as e:
        raise HTTPException(422, 'cannot render text pdf') from e


class MergeDocument(BaseModel):
    data: str = Field(max_length=((PDF_BYTES+2)//3)*4)
    mime: Literal['application/pdf'] = 'application/pdf'


@app.post('/pdf/merge')
def merge(body: Merge):
    total = sum(len(raw)//4*3 - (2 if raw.endswith('==') else 1 if raw.endswith('=') else 0) for raw in body.documents)
    if total>PDF_BYTES: raise HTTPException(413, 'PDF merge exceeds byte budget')
    try:
        with pdf_lock, pdf.open() as out:
            for raw in body.documents:
                with open_document(MergeDocument(data=raw), PDF_BYTES) as src:
                    clean_pages(src, out)
            return encode_pdf(out)
    except Exception as e:
        raise HTTPException(422, 'cannot merge sources') from e

class Enhancement(BaseModel):
    data: str = Field(max_length=20_000_000)
    mode: Literal['remove_red', 'high_contrast', 'grayscale']


class CropInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    data: str = Field(max_length=20_000_000)
    bbox: tuple[float, float, float, float]
    remove_red: bool = False
    whiten_bg: bool = False


@app.post('/image/enhance')
def enhance(body: Enhancement):
    try:
        with Image.open(BytesIO(decode(body.data))) as src:
            if src.width * src.height > Image.MAX_IMAGE_PIXELS:
                raise ValueError('image too large')
            img = src.convert('RGB')
            if body.mode == 'remove_red':
                # Preserve dark handwriting; neutralize only strongly red pixels.
                r, g, b = img.split()
                from PIL import ImageChops
                high = ImageChops.subtract(r, ImageChops.lighter(g,b)).point(lambda x: 255 if x >= 50 else 0)
                img.paste('white', mask=high)
            elif body.mode == 'high_contrast':
                img = ImageOps.autocontrast(ImageOps.grayscale(img), cutoff=1)
            else:
                img = ImageOps.grayscale(img)
            out = BytesIO()
            img.save(out, format='JPEG', quality=94)
            return {'data': encode(out.getvalue()), 'width': img.width, 'height': img.height}
    except Exception as e:
        raise HTTPException(422, 'cannot enhance image') from e


@app.post('/image/crop')
def crop_image(body: CropInput):
    try:
        x1, y1, x2, y2 = body.bbox
        if not (
            all(math.isfinite(v) for v in (x1, y1, x2, y2))
            and 0 <= x1 < x2 <= 1000
            and 0 <= y1 < y2 <= 1000
        ):
            raise ValueError('invalid bbox')
        with Image.open(BytesIO(decode(body.data))) as src:
            if src.width * src.height > Image.MAX_IMAGE_PIXELS:
                raise ValueError('image too large')
            img = ImageOps.exif_transpose(src).convert('RGB')
        left = max(0, min(img.width - 1, math.floor(x1 * img.width / 1000)))
        top = max(0, min(img.height - 1, math.floor(y1 * img.height / 1000)))
        right = max(left + 1, min(img.width, math.ceil(x2 * img.width / 1000)))
        bottom = max(top + 1, min(img.height, math.ceil(y2 * img.height / 1000)))
        cropped = img.crop((left, top, right, bottom))
        if body.remove_red:
            from PIL import ImageChops
            r, g, b = cropped.split()
            high = ImageChops.subtract(r, ImageChops.lighter(g, b)).point(lambda x: 255 if x >= 45 else 0)
            cropped.paste('white', mask=high)
        if body.whiten_bg:
            cropped = ImageOps.autocontrast(cropped, cutoff=(0.5, 4))
            gray = ImageOps.grayscale(cropped)
            bg_mask = gray.point(lambda x: 255 if x >= 230 else 0)
            cropped.paste('white', mask=bg_mask)
        if max(cropped.width, cropped.height) > 2000:
            cropped.thumbnail((2000, 2000), Image.Resampling.LANCZOS)
        out = BytesIO()
        cropped.save(out, format='JPEG', quality=92)
        return {'data': encode(out.getvalue()), 'width': cropped.width, 'height': cropped.height}
    except Exception as e:
        raise HTTPException(422, 'cannot crop image') from e


EMBED_DIM = 1536
_fastembed_model = None
_fastembed_checked = False
_fastembed_lock = Lock()


def _try_fastembed(text: str) -> tuple[list[float], str] | None:
    global _fastembed_model, _fastembed_checked
    model_name = os.environ.get('LOCAL_EMBED_MODEL', '').strip()
    if not model_name:
        return None
    with _fastembed_lock:
        if not _fastembed_checked:
            _fastembed_checked = True
            try:
                from fastembed import TextEmbedding  # type: ignore
                _fastembed_model = TextEmbedding(model_name=model_name)
            except Exception as exc:
                log.warning('fastembed unavailable (%s); falling back to local feature projection', exc)
                _fastembed_model = None
        if _fastembed_model is None:
            return None
        vec = list(next(_fastembed_model.embed([text])))
    return _align_vector(vec), f'fastembed:{model_name}'


def _align_vector(raw: list[float]) -> list[float]:
    arr = [float(x) for x in raw if math.isfinite(float(x))]
    if not arr:
        raise ValueError('empty vector')
    if len(arr) <= EMBED_DIM:
        out = arr + [0.0] * (EMBED_DIM - len(arr))
    else:
        out = [0.0] * EMBED_DIM
        for idx, val in enumerate(arr):
            out[idx % EMBED_DIM] += val
    norm = math.sqrt(sum(v * v for v in out))
    if norm <= 0:
        raise ValueError('zero norm vector')
    return [v / norm for v in out]


_TOKEN_RE = re.compile(r'\\[a-z]+|[a-z0-9_]+|[\u4e00-\u9fff]+|[+\-*/=<>^_()]')


def _normalize_search_text(text: str) -> str:
    s = unicodedata.normalize('NFKC', text)
    s = re.sub(r'\\(?:left|right|displaystyle|quad|qquad)(?![A-Za-z])|\\[,;!]', '', s)
    s = re.sub(r'\\times(?![A-Za-z])', '*', s)
    s = re.sub(r'\\div(?![A-Za-z])', '/', s)
    s = s.replace('$', '')
    return re.sub(r'\s+', ' ', s).strip().lower()


def _local_hash_embed(text: str) -> list[float]:
    """Deterministic SHA-256 signed feature projection matching packages/grading-core localTextEmbedding1536 bit-for-bit."""
    norm_text = _normalize_search_text(text)
    features: dict[str, float] = {}
    for tok in _TOKEN_RE.findall(norm_text):
        if '\u4e00' <= tok[0] <= '\u9fff':
            n = len(tok)
            for ch in tok:
                features['c1:' + ch] = features.get('c1:' + ch, 0.0) + 0.6
            for i in range(n - 1):
                bg = 'c2:' + tok[i:i + 2]
                features[bg] = features.get(bg, 0.0) + 1.4
            for i in range(n - 2):
                tg = 'c3:' + tok[i:i + 3]
                features[tg] = features.get(tg, 0.0) + 1.8
        elif tok.startswith('\\'):
            features['m:' + tok] = features.get('m:' + tok, 0.0) + 1.6
        else:
            features['w:' + tok] = features.get('w:' + tok, 0.0) + 1.2
    if not features:
        features['fallback:' + (norm_text[:64] or '_')] = 1.0
    vec = [0.0] * EMBED_DIM
    for feat, count in features.items():
        weight = 1.0 + math.log(count)
        digest = hashlib.sha256(feat.encode('utf-8')).digest()
        v1 = int.from_bytes(digest[0:4], 'little')
        v2 = int.from_bytes(digest[4:8], 'little')
        vec[v1 % EMBED_DIM] += (-1.0 if (v1 & 0x10000) else 1.0) * weight
        vec[v2 % EMBED_DIM] += (-1.0 if (v2 & 0x10000) else 1.0) * weight * 0.5
    return _align_vector(vec)


class LocalEmbedInput(BaseModel):
    text: str = Field(min_length=1, max_length=40_000)


@app.post('/embed/local')
def local_embed(body: LocalEmbedInput):
    try:
        fast = _try_fastembed(body.text)
        if fast is not None:
            vec, engine = fast
            return {'embedding': vec, 'engine': engine}
        return {'embedding': _local_hash_embed(body.text), 'engine': 'local-sha256-1536'}
    except Exception as e:
        raise HTTPException(422, 'cannot compute local embedding') from e


DOCX_MAX_BYTES = 15_000_000
DOCX_XML_MAX_BYTES = 15_000_000
DOCX_MAX_ELEMENTS = 200_000
DOCX_MAX_TEXT_CHARS = 2_000_000


class DocxInput(BaseModel):
    data: str = Field(min_length=4, max_length=((DOCX_MAX_BYTES + 2) // 3) * 4)


def _parse_docx_xml_safe(xml_bytes: bytes) -> tuple[str, int]:
    """Parser-level DTD/entity rejection independent of XML character encoding (UTF-8/UTF-16/etc.)."""
    lines: list[str] = []
    para_parts: list[str] | None = None
    in_text = False
    elements = 0
    total_chars = 0

    def forbid(*_args):
        raise ValueError('DTD or entity declarations are forbidden in docx XML')

    def start_el(name: str, _attrs):
        nonlocal para_parts, in_text, elements
        elements += 1
        if elements > DOCX_MAX_ELEMENTS:
            raise ValueError('docx XML element budget exceeded')
        local = name.rsplit(' ', 1)[-1]
        if local == 'p':
            para_parts = []
        elif para_parts is not None:
            if local == 't':
                in_text = True
            elif local == 'tab':
                para_parts.append('\t')
            elif local == 'br':
                para_parts.append('\n')

    def end_el(name: str):
        nonlocal para_parts, in_text
        local = name.rsplit(' ', 1)[-1]
        if local == 't':
            in_text = False
        elif local == 'p' and para_parts is not None:
            line = ''.join(para_parts).strip()
            if line:
                lines.append(line)
            para_parts = None

    def char_data(data: str):
        nonlocal total_chars
        if in_text and para_parts is not None:
            total_chars += len(data)
            if total_chars > DOCX_MAX_TEXT_CHARS:
                raise ValueError('docx text budget exceeded')
            para_parts.append(data)

    parser = expat.ParserCreate(namespace_separator=' ')
    parser.StartDoctypeDeclHandler = forbid
    parser.EntityDeclHandler = forbid
    parser.UnparsedEntityDeclHandler = forbid
    parser.NotationDeclHandler = forbid
    parser.ExternalEntityRefHandler = lambda *_a: (_ for _ in ()).throw(ValueError('external entity forbidden'))
    parser.StartElementHandler = start_el
    parser.EndElementHandler = end_el
    parser.CharacterDataHandler = char_data
    parser.Parse(xml_bytes, True)
    return '\n'.join(lines), len(lines)


@app.post('/docx/extract')
def extract_docx(body: DocxInput):
    try:
        raw = decode(body.data)
        if len(raw) > DOCX_MAX_BYTES:
            raise ValueError('docx exceeds byte budget')
        with zipfile.ZipFile(BytesIO(raw)) as zf:
            if 'word/document.xml' not in zf.namelist():
                raise ValueError('missing word/document.xml')
            info = zf.getinfo('word/document.xml')
            if info.file_size > DOCX_XML_MAX_BYTES:
                raise ValueError('document.xml too large')
            with zf.open(info) as fp:
                xml_bytes = fp.read(DOCX_XML_MAX_BYTES + 1)
            if len(xml_bytes) > DOCX_XML_MAX_BYTES:
                raise ValueError('document.xml too large')
        text, paragraphs = _parse_docx_xml_safe(xml_bytes)
        return {'text': text, 'paragraphs': paragraphs}
    except Exception as e:
        raise HTTPException(422, 'cannot parse docx file') from e
