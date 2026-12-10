import asyncio
import base64
import hashlib
from io import BytesIO
import json
import logging
import math
import os
from pathlib import Path
import posixpath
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
Image.MAX_IMAGE_PIXELS = 65_000_000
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


PDF_QUEUE_MAX = 24
PDF_QUEUE_WAIT_SECONDS = 60
DOCX_QUEUE_MAX = 24
DOCX_QUEUE_WAIT_SECONDS = 60


class PdfBodyBudget:
    def __init__(self, app):
        self.app = app
        self._loop: asyncio.AbstractEventLoop | None = None
        self.slots = asyncio.Semaphore(1)
        self.admitted = 0
        self.docx_slots = asyncio.Semaphore(2)
        self.docx_admitted = 0

    def _ensure_loop_slots(self):
        loop = asyncio.get_running_loop()
        if self._loop is not loop:
            self._loop = loop
            self.slots = asyncio.Semaphore(1)
            self.admitted = 0
            self.docx_slots = asyncio.Semaphore(2)
            self.docx_admitted = 0

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http' or not (
            scope['path'].startswith('/pdf/')
            or scope['path'] == '/annotate'
            or scope['path'] == '/docx/extract'
        ):
            return await self.app(scope, receive, send)
        self._ensure_loop_slots()
        is_docx = scope['path'] == '/docx/extract'
        length = dict(scope['headers']).get(b'content-length', b'0')
        budget = (
            PDF_BYTES
            if scope['path'] == '/pdf/merge'
            else DOCX_MAX_BYTES
            if is_docx
            else DOCUMENT_BYTES
        )
        limit = ((budget + 2)//3)*4 + 1_000_000
        async def reject(code, message):
            await JSONResponse({'detail': message}, code)(scope, receive, send)
        if not length.isdigit() or int(length) > limit:
            return await reject(413, 'PDF request exceeds byte budget')
        if is_docx:
            if self.docx_admitted >= DOCX_QUEUE_MAX:
                return await reject(503, 'DOCX tools queue full; retry later')
            self.docx_admitted += 1
            slots = self.docx_slots
            wait_timeout = DOCX_QUEUE_WAIT_SECONDS
        else:
            if self.admitted >= PDF_QUEUE_MAX:
                return await reject(503, 'PDF tools queue full; retry later')
            self.admitted += 1
            slots = self.slots
            wait_timeout = PDF_QUEUE_WAIT_SECONDS
        acquired = False
        try:
            try:
                await asyncio.wait_for(slots.acquire(), timeout=wait_timeout)
                acquired = True
            except TimeoutError:
                msg = 'DOCX tools queue timed out; retry later' if is_docx else 'PDF tools queue timed out; retry later'
                return await reject(503, msg)
            return await self.read_body(scope, receive, send, reject, limit)
        finally:
            if acquired: slots.release()
            if is_docx:
                self.docx_admitted -= 1
            else:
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


class RenderDocument(Document):
    start_page: int | None = Field(default=None, ge=1, le=200)
    end_page: int | None = Field(default=None, ge=1, le=200)


def decode(data):
    return base64.b64decode(data, validate=True)


def encode(data):
    return base64.b64encode(data).decode('ascii')


ALLOWED_IMAGE_FORMATS = {
    'image/png': {'PNG'},
    'image/jpeg': {'JPEG', 'MPO'},
    'image/webp': {'WEBP'},
    'image/heic': {'HEIF'},
}
MAX_BITMAP_LONG_EDGE = 3600
ANNOTATE_BITMAP_LONG_EDGE = 2400
ANNOTATE_BITMAP_JPEG_QUALITY = 86
A4_SHORT_PT = 595.0
A4_LONG_PT = 842.0
PDF_HEADER_SCAN_BYTES = 1024


class DocumentError(ValueError):
    pass


def _prepare_rgb_image(src: Image.Image) -> Image.Image:
    """Normalize frame-0 EXIF orientation and composite any alpha/transparency onto pure white RGB."""
    src.seek(0)
    transposed = ImageOps.exif_transpose(src)
    has_alpha = (
        transposed.mode in ('RGBA', 'LA', 'PA')
        or (transposed.mode == 'P' and 'transparency' in transposed.info)
        or (transposed.mode in ('RGB', 'L') and 'transparency' in transposed.info)
    )
    if has_alpha:
        rgba = transposed.convert('RGBA')
        bg = Image.new('RGB', rgba.size, (255, 255, 255))
        bg.paste(rgba, mask=rgba.getchannel('A'))
        if rgba is not transposed:
            rgba.close()
        if transposed is not src:
            transposed.close()
        return bg
    rgb = transposed.convert('RGB')
    if transposed is not src and rgb is not transposed:
        transposed.close()
    return rgb


def open_document(body, limit=DOCUMENT_BYTES, *, for_annotate=False):
    raw = decode(body.data)
    if len(raw) > limit:
        raise DocumentError('source exceeds byte budget')
    if body.mime == 'application/pdf':
        pdf_idx = raw.find(b'%PDF-', 0, PDF_HEADER_SCAN_BYTES)
        if pdf_idx < 0:
            raise DocumentError('invalid PDF header')
        if pdf_idx > 0:
            raw = raw[pdf_idx:]
        doc = pdf.open(stream=raw, filetype='pdf')
        if doc.needs_pass or not 1 <= len(doc) <= 200:
            doc.close()
            raise DocumentError('encrypted PDF or invalid page count')
        return doc
    try:
        with Image.open(BytesIO(raw)) as src:
            if src.format not in ALLOWED_IMAGE_FORMATS[body.mime]:
                raise DocumentError('mismatched or unsupported image format')
            if src.width * src.height > Image.MAX_IMAGE_PIXELS:
                raise DocumentError('image resolution exceeds 65MP limit')
            img = _prepare_rgb_image(src)
    except Image.DecompressionBombError as e:
        raise DocumentError('image resolution exceeds 65MP limit') from e
    if for_annotate:
        try:
            if max(img.width, img.height) > ANNOTATE_BITMAP_LONG_EDGE:
                img.thumbnail(
                    (ANNOTATE_BITMAP_LONG_EDGE, ANNOTATE_BITMAP_LONG_EDGE),
                    Image.Resampling.LANCZOS,
                )
            w, h = img.width, img.height
            scale = min(A4_SHORT_PT / min(w, h), A4_LONG_PT / max(w, h))
            page_w, page_h = w * scale, h * scale
            jpg = BytesIO()
            img.save(jpg, 'JPEG', quality=ANNOTATE_BITMAP_JPEG_QUALITY, optimize=True)
            jpg_bytes = jpg.getvalue()
        finally:
            img.close()
        doc = pdf.open()
        page = doc.new_page(width=page_w, height=page_h)
        page.insert_image(page.rect, stream=jpg_bytes)
        return doc
    try:
        if max(img.width, img.height) > MAX_BITMAP_LONG_EDGE:
            img.thumbnail((MAX_BITMAP_LONG_EDGE, MAX_BITMAP_LONG_EDGE), Image.Resampling.LANCZOS)
        rgb = BytesIO()
        # 显式写入 72 DPI 使 PyMuPDF convert_to_pdf 保持 1 pt == 1 px，确保位图不缩放时保留 100% 原生像素
        img.save(rgb, 'PNG', dpi=(72, 72))
    finally:
        img.close()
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
    except DocumentError as e:
        raise HTTPException(422, str(e)) from e
    except Image.DecompressionBombError as e:
        raise HTTPException(422, 'image resolution exceeds 65MP limit') from e
    except Exception as e:
        raise HTTPException(422, 'cannot open source') from e


@app.post('/pdf/render')
def render(body: RenderDocument):
    output = TemporaryFile()
    try:
        with pdf_lock, open_document(body) as doc:
            total_pages = len(doc)
            start = body.start_page if body.start_page is not None else 1
            end = body.end_page if body.end_page is not None else total_pages
            if start > total_pages or start > end:
                raise DocumentError('invalid page range')
            end = min(end, total_pages)
            output.write(f'{{"page_count":{total_pages},"pages":['.encode())
            for idx, i in enumerate(range(start, end + 1)):
                p = doc[i - 1]
                longest = max(p.rect.width, p.rect.height)
                if longest <= 0:
                    raise ValueError('invalid rectangle')
                if body.mime == 'application/pdf':
                    full_factor = 2400 / longest
                    prev_factor = 1600 / longest
                else:
                    full_factor = min(1.0, 2400 / longest)
                    prev_factor = min(1.0, 1600 / longest)
                full = p.get_pixmap(matrix=pdf.Matrix(full_factor, full_factor), colorspace=pdf.csRGB, alpha=False)
                prev = p.get_pixmap(matrix=pdf.Matrix(prev_factor, prev_factor), colorspace=pdf.csRGB, alpha=False)
                f, v = full.tobytes('jpeg', jpg_quality=87), prev.tobytes('jpeg', jpg_quality=78)
                if output.tell()+4*((len(f)+2)//3+(len(v)+2)//3)+1024 > RENDER_BYTES:
                    raise DocumentError('render output exceeds limit')
                if idx != 0: output.write(b',')
                output.write(json.dumps(dict(page=i, width=full.width, height=full.height, rotation=p.rotation,
                                  matrix=list(p.rotation_matrix * pdf.Matrix(full_factor, full_factor)), full=encode(f), preview=encode(v)), separators=(',', ':')).encode())
            output.write(b']}')
        return stream_file(output)
    except DocumentError as e:
        output.close()
        raise HTTPException(422, str(e)) from e
    except Image.DecompressionBombError as e:
        output.close()
        raise HTTPException(422, 'image resolution exceeds 65MP limit') from e
    except Exception as e:
        output.close()
        raise HTTPException(422, 'cannot render source') from e


class Mark(BaseModel):
    page: int = Field(ge=1, le=200)
    anchorY: float | None = Field(default=None, ge=0, le=1000)
    bbox: tuple[float, float, float, float] | None = None
    text: str = Field(min_length=1, max_length=150)


class Annotated(Document):
    header: str | None = Field(default=None, max_length=150)
    annotations: list[Mark] = Field(default_factory=list, max_length=1000)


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


@app.post('/annotate')
@app.post('/pdf/annotate')
def annotate(body: Annotated):
    try:
        with pdf_lock, open_document(body, for_annotate=True) as src, pdf.open() as doc:
            clean_pages(src, doc)
            font = pdf.Font('cjk')
            red = (0.85, 0.04, 0.10)
            glyphs = {'✓': [(0,-4,3,0),(3,0,10,-10)], '×': [(0,-9,9,0),(0,0,9,-9)], '△': [(0,0,5,-10),(5,-10,10,0),(10,0,0,0)]}
            marks = ([Mark(page=1, text=body.header)] if body.header else []) + body.annotations
            margin_next_y: dict[int, float] = {}
            for i, mark in enumerate(marks):
                p = doc[mark.page-1]
                cleaned_text = re.sub(r'[\r\n\t]+', ' ', mark.text).strip()
                if not cleaned_text:
                    continue
                lines = glyphs.get(cleaned_text[0], [])
                text = cleaned_text[1:] if lines else cleaned_text
                is_header = bool(body.header and i == 0)
                margin = min(8.0, p.rect.width / 12.0, p.rect.height / 12.0)
                avail_w = max(1.0, p.rect.width - 2 * margin)
                avail_h = max(1.0, p.rect.height - 2 * margin)
                preferred_max_w = avail_w if is_header else min(avail_w, max(180.0, p.rect.width * 0.44))
                size, wrapped, block_w, block_h = _layout_annotation(
                    font,
                    text,
                    bool(lines),
                    avail_w,
                    avail_h,
                    preferred_max_w,
                )
                font_height = font.ascender - font.descender
                line_step = size * (font_height + 0.25)
                is_multiline = len(wrapped) > 1
                pad_x = 4.0 if is_multiline else 0.0
                pad_y = 2.5 if is_multiline else 0.0
                if is_multiline and (block_w + 2 * pad_x > avail_w or block_h + 2 * pad_y > avail_h):
                    pad_x, pad_y = 0.0, 0.0

                x, y = 12.0, 24.0
                if mark.anchorY is not None:
                    x, y = p.rect.width - margin - block_w - pad_x, mark.anchorY * p.rect.height / 1000
                elif not is_header:
                    next_y = margin_next_y.get(mark.page, 42.0)
                    x, y = p.rect.width - margin - block_w - pad_x, next_y
                    margin_next_y[mark.page] = next_y + max(18.0, block_h + 2 * pad_y + 6.0)
                if mark.bbox is not None:
                    x1, y1, x2, y2 = mark.bbox
                    if not (0 <= x1 < x2 <= 1000 and 0 <= y1 < y2 <= 1000):
                        raise ValueError('invalid bbox')
                    x, y = x2*p.rect.width/1000, y1*p.rect.height/1000

                min_x = margin + pad_x
                max_x = max(min_x, p.rect.width - margin - pad_x - block_w)
                x = max(min_x, min(x, max_x))

                tail_height = max(0, len(wrapped) - 1) * line_step - font.descender * size
                min_y = margin + pad_y + font.ascender * size
                max_y = max(min_y, p.rect.height - margin - pad_y - tail_height)
                y = max(min_y, min(y, max_y))

                if is_multiline:
                    box_rect = pdf.Rect(
                        max(margin, x - pad_x),
                        max(margin, y - font.ascender * size - pad_y),
                        min(p.rect.width - margin, x + block_w + pad_x),
                        min(p.rect.height - margin, y + tail_height + pad_y),
                    )
                    p.draw_rect(
                        box_rect,
                        color=(0.94, 0.72, 0.72),
                        fill=(1.0, 0.97, 0.97),
                        fill_opacity=0.86,
                        stroke_opacity=0.75,
                        width=0.6,
                        overlay=True,
                    )

                symbol_space = 13.0 if lines else 0.0
                for a,b,c,d in lines:
                    p.draw_line((x+a*size/12,y+b*size/12),(x+c*size/12,y+d*size/12),color=red,width=size/9,overlay=True)
                if wrapped:
                    writer = pdf.TextWriter(p.rect)
                    for line_idx, line_text in enumerate(wrapped):
                        lx = x + (symbol_space * size / 12.0 if line_idx == 0 else 0.0)
                        ly = y + line_idx * line_step
                        writer.append((lx, ly), line_text, font=font, fontsize=size)
                    writer.write_text(p, color=red, overlay=True)
            doc.subset_fonts()
            return encode_pdf(doc)
    except DocumentError as e:
        raise HTTPException(422, str(e)) from e
    except Image.DecompressionBombError as e:
        raise HTTPException(422, 'image resolution exceeds 65MP limit') from e
    except Exception as e:
        raise HTTPException(422, 'cannot annotate source') from e


class Merge(BaseModel):
    documents: list[str] = Field(min_length=1, max_length=200)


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


@app.post('/image/enhance')
def enhance(body: Enhancement):
    try:
        with Image.open(BytesIO(decode(body.data))) as src:
            if src.width * src.height > Image.MAX_IMAGE_PIXELS:
                raise DocumentError('image resolution exceeds 65MP limit')
            img = _prepare_rgb_image(src)
            try:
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
            finally:
                img.close()
    except DocumentError as e:
        raise HTTPException(422, str(e)) from e
    except Image.DecompressionBombError as e:
        raise HTTPException(422, 'image resolution exceeds 65MP limit') from e
    except Exception as e:
        raise HTTPException(422, 'cannot enhance image') from e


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
DOCX_RELS_MAX_BYTES = 2_000_000
DOCX_MAX_ELEMENTS = 200_000
DOCX_MAX_TEXT_CHARS = 2_000_000
DOCX_MAX_IMAGES = 60
DOCX_SINGLE_IMAGE_MAX_BYTES = 5_000_000
DOCX_TOTAL_IMAGES_MAX_BYTES = 25_000_000

_OMML_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/math'
_REL_IMAGE_SUFFIX = '/relationships/image'

_OMML_UNICODE_MAP: dict[str, str] = {
    '×': r'\times ',
    '÷': r'\div ',
    '·': r'\cdot ',
    '⋅': r'\cdot ',
    '±': r'\pm ',
    '∓': r'\mp ',
    '≤': r'\le ',
    '⩽': r'\le ',
    '≥': r'\ge ',
    '⩾': r'\ge ',
    '≠': r'\ne ',
    '≈': r'\approx ',
    '≡': r'\equiv ',
    '∝': r'\propto ',
    '∞': r'\infty ',
    '°': r'^\circ ',
    '′': "'",
    '″': "''",
    '−': '-',
    '＋': '+',
    '＝': '=',
    '＜': '<',
    '＞': '>',
    '∠': r'\angle ',
    '⊥': r'\perp ',
    '∥': r'\parallel ',
    '≌': r'\cong ',
    '≅': r'\cong ',
    '∽': r'\sim ',
    '∼': r'\sim ',
    '△': r'\triangle ',
    '∵': r'\because ',
    '∴': r'\therefore ',
    '⊙': r'\odot ',
    '∈': r'\in ',
    '∉': r'\notin ',
    '⊂': r'\subset ',
    '⊃': r'\supset ',
    '⊆': r'\subseteq ',
    '⊇': r'\supseteq ',
    '∪': r'\cup ',
    '∩': r'\cap ',
    '∅': r'\emptyset ',
    '∀': r'\forall ',
    '∃': r'\exists ',
    '→': r'\to ',
    '←': r'\leftarrow ',
    '↔': r'\leftrightarrow ',
    '⇒': r'\Rightarrow ',
    '⇐': r'\Leftarrow ',
    '⇔': r'\Leftrightarrow ',
    'ℝ': r'\mathbb{R}',
    'ℤ': r'\mathbb{Z}',
    'ℕ': r'\mathbb{N}',
    'ℚ': r'\mathbb{Q}',
    'ℂ': r'\mathbb{C}',
    'α': r'\alpha ',
    'β': r'\beta ',
    'γ': r'\gamma ',
    'δ': r'\delta ',
    'ε': r'\varepsilon ',
    'ϵ': r'\varepsilon ',
    'ζ': r'\zeta ',
    'η': r'\eta ',
    'θ': r'\theta ',
    'ι': r'\iota ',
    'κ': r'\kappa ',
    'λ': r'\lambda ',
    'μ': r'\mu ',
    'ν': r'\nu ',
    'ξ': r'\xi ',
    'π': r'\pi ',
    'ρ': r'\rho ',
    'σ': r'\sigma ',
    'τ': r'\tau ',
    'υ': r'\upsilon ',
    'φ': r'\varphi ',
    'ϕ': r'\varphi ',
    'χ': r'\chi ',
    'ψ': r'\psi ',
    'ω': r'\omega ',
    'Γ': r'\Gamma ',
    'Δ': r'\Delta ',
    'Θ': r'\Theta ',
    'Λ': r'\Lambda ',
    'Ξ': r'\Xi ',
    'Π': r'\Pi ',
    'Σ': r'\Sigma ',
    'Φ': r'\Phi ',
    'Ψ': r'\Psi ',
    'Ω': r'\Omega ',
    '∂': r'\partial ',
    '∇': r'\nabla ',
}

_OMML_NARY_MAP: dict[str, str] = {
    '∑': r'\sum',
    '∏': r'\prod',
    '∐': r'\coprod',
    '∫': r'\int',
    '∬': r'\iint',
    '∭': r'\iiint',
    '∮': r'\oint',
    '⋃': r'\bigcup',
    '⋂': r'\bigcap',
    '⋁': r'\bigvee',
    '⋀': r'\bigwedge',
}

_OMML_ACCENT_MAP: dict[str, str] = {
    '\u0302': r'\hat',
    '^': r'\hat',
    'ˆ': r'\hat',
    '\u20d7': r'\vec',
    '→': r'\vec',
    '\u0303': r'\tilde',
    '~': r'\tilde',
    '˜': r'\tilde',
    '\u0304': r'\bar',
    '\u0305': r'\bar',
    '¯': r'\bar',
    '-': r'\bar',
    '\u0307': r'\dot',
    '˙': r'\dot',
    '.': r'\dot',
    '\u0308': r'\ddot',
    '¨': r'\ddot',
    '\u030c': r'\check',
    'ˇ': r'\check',
    '\u0301': r'\acute',
    '´': r'\acute',
    '\u0300': r'\grave',
    '`': r'\grave',
    '\u0306': r'\breve',
    '˘': r'\breve',
}

_OMML_KNOWN_FUNCS = frozenset({
    'sin', 'cos', 'tan', 'cot', 'sec', 'csc',
    'arcsin', 'arccos', 'arctan', 'sinh', 'cosh', 'tanh',
    'log', 'ln', 'lg', 'lim', 'max', 'min', 'exp', 'det', 'gcd', 'sup', 'inf',
})

_OMML_DELIM_MAP: dict[str, str] = {
    '': '.',
    '(': '(',
    ')': ')',
    '[': '[',
    ']': ']',
    '{': r'\{',
    '}': r'\}',
    '|': '|',
    '‖': r'\|',
    '⟨': r'\langle ',
    '⟩': r'\rangle ',
    '⌈': r'\lceil ',
    '⌉': r'\rceil ',
    '⌊': r'\lfloor ',
    '⌋': r'\rfloor ',
}


class _OmmlNode:
    __slots__ = ('tag', 'attrs', 'children', 'text')

    def __init__(self, tag: str, attrs: dict[str, str]):
        self.tag = tag
        self.attrs = attrs
        self.children: list[_OmmlNode] = []
        self.text: list[str] = []


def _omml_child(node: _OmmlNode, tag: str) -> _OmmlNode | None:
    for ch in node.children:
        if ch.tag == tag:
            return ch
    return None


def _omml_prop_val(node: _OmmlNode, pr_tag: str, prop_tag: str, default: str | None = None) -> str | None:
    pr = _omml_child(node, pr_tag)
    if pr is None:
        return default
    prop = _omml_child(pr, prop_tag)
    if prop is None:
        return default
    return prop.attrs.get('val', default)


def _omml_normalize_text(text: str) -> str:
    out: list[str] = []
    for ch in text:
        mapped = _OMML_UNICODE_MAP.get(ch)
        if mapped is not None:
            out.append(mapped)
        else:
            out.append(ch)
    return ''.join(out)


def _omml_format_base(base: str) -> str:
    s = base.strip()
    if not s:
        return '{}'
    if len(s) == 1 or (s.startswith('{') and s.endswith('}')):
        return s
    if re.fullmatch(r'\\[A-Za-z]+', s):
        return s
    return '{' + s + '}'


def _omml_clean_latex(raw: str) -> str:
    s = re.sub(r'[ \t]{2,}', ' ', raw).strip()
    s = re.sub(r'\s+([}\]),;:])', r'\1', s)
    s = re.sub(r'([(\[{])\s+', r'\1', s)
    return s.strip()


def _omml_to_latex(node: _OmmlNode) -> str:
    tag = node.tag
    if tag in ('t',):
        return _omml_normalize_text(''.join(node.text))
    if tag == 'r':
        parts = [_omml_to_latex(ch) for ch in node.children if ch.tag == 't']
        if not parts and node.text:
            parts.append(_omml_normalize_text(''.join(node.text)))
        return ''.join(parts)
    if tag == 'f':
        num = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'num')) else ''
        den = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'den')) else ''
        ftype = _omml_prop_val(node, 'fPr', 'type', 'bar')
        if ftype == 'lin':
            return f'{num}/{den}'
        if ftype == 'noBar':
            return rf'\binom{{{num}}}{{{den}}}'
        return rf'\frac{{{num}}}{{{den}}}'
    if tag == 'rad':
        deg_node = _omml_child(node, 'deg')
        e_node = _omml_child(node, 'e')
        deg = _omml_clean_latex(_omml_to_latex(deg_node)) if deg_node else ''
        body = _omml_clean_latex(_omml_to_latex(e_node)) if e_node else ''
        deg_hide = _omml_prop_val(node, 'radPr', 'degHide', None)
        if deg and deg_hide not in ('1', 'true', 'on'):
            return rf'\sqrt[{deg}]{{{body}}}'
        return rf'\sqrt{{{body}}}'
    if tag == 'sSup':
        base = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'e')) else ''
        sup = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'sup')) else ''
        return f'{_omml_format_base(base)}^{{{sup}}}'
    if tag == 'sSub':
        base = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'e')) else ''
        sub = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'sub')) else ''
        return f'{_omml_format_base(base)}_{{{sub}}}'
    if tag == 'sSubSup':
        base = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'e')) else ''
        sub = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'sub')) else ''
        sup = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'sup')) else ''
        out = _omml_format_base(base)
        if sub:
            out += f'_{{{sub}}}'
        if sup:
            out += f'^{{{sup}}}'
        return out
    if tag == 'sPre':
        sub = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'sub')) else ''
        sup = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'sup')) else ''
        base = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'e')) else ''
        prefix = '{}'
        if sub:
            prefix += f'_{{{sub}}}'
        if sup:
            prefix += f'^{{{sup}}}'
        return f'{prefix}{_omml_format_base(base)}'
    if tag == 'd':
        beg_raw = _omml_prop_val(node, 'dPr', 'begChr', '(')
        end_raw = _omml_prop_val(node, 'dPr', 'endChr', ')')
        sep_raw = _omml_prop_val(node, 'dPr', 'sepChr', '|')
        beg = _OMML_DELIM_MAP.get(beg_raw if beg_raw is not None else '(', beg_raw or '.')
        end = _OMML_DELIM_MAP.get(end_raw if end_raw is not None else ')', end_raw or '.')
        sep = _omml_normalize_text(sep_raw) if sep_raw is not None else '|'
        items = [_omml_clean_latex(_omml_to_latex(ch)) for ch in node.children if ch.tag == 'e']
        inner = (f' {sep} ' if sep else ' ').join(items)
        return rf'\left{beg}{inner}\right{end}'
    if tag == 'nary':
        chr_val = _omml_prop_val(node, 'naryPr', 'chr', '∫') or '∫'
        op = _OMML_NARY_MAP.get(chr_val, _omml_normalize_text(chr_val).strip() or r'\int')
        sub = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'sub')) else ''
        sup = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'sup')) else ''
        body = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'e')) else ''
        out = op
        if sub:
            out += f'_{{{sub}}}'
        if sup:
            out += f'^{{{sup}}}'
        if body:
            out += ' ' + body
        return out
    if tag == 'm':
        rows: list[str] = []
        for mr in node.children:
            if mr.tag == 'mr':
                cells = [_omml_clean_latex(_omml_to_latex(cell)) for cell in mr.children if cell.tag == 'e']
                rows.append(' & '.join(cells))
        return r'\begin{matrix}' + r' \\ '.join(rows) + r'\end{matrix}'
    if tag == 'eqArr':
        rows = [_omml_clean_latex(_omml_to_latex(ch)) for ch in node.children if ch.tag == 'e']
        return r'\begin{aligned}' + r' \\ '.join(rows) + r'\end{aligned}'
    if tag == 'bar':
        pos = _omml_prop_val(node, 'barPr', 'pos', 'top')
        body = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'e')) else ''
        cmd = r'\underline' if pos == 'bot' else r'\overline'
        return f'{cmd}{{{body}}}'
    if tag == 'acc':
        chr_val = _omml_prop_val(node, 'accPr', 'chr', '\u0302') or '\u0302'
        cmd = _OMML_ACCENT_MAP.get(chr_val, r'\hat')
        body = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'e')) else ''
        return f'{cmd}{{{body}}}'
    if tag == 'groupChr':
        pos = _omml_prop_val(node, 'groupChrPr', 'pos', 'bot')
        body = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'e')) else ''
        cmd = r'\overbrace' if pos == 'top' else r'\underbrace'
        return f'{cmd}{{{body}}}'
    if tag == 'limLow':
        base = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'e')) else ''
        lim = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'lim')) else ''
        if base in ('lim', r'\lim'):
            return rf'\lim_{{{lim}}}'
        if base in _OMML_KNOWN_FUNCS:
            return rf'\{base}_{{{lim}}}'
        return rf'\underset{{{lim}}}{{{base}}}'
    if tag == 'limUpp':
        base = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'e')) else ''
        lim = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'lim')) else ''
        return rf'\overset{{{lim}}}{{{base}}}'
    if tag == 'func':
        fname = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'fName')) else ''
        body = _omml_clean_latex(_omml_to_latex(c)) if (c := _omml_child(node, 'e')) else ''
        if fname in _OMML_KNOWN_FUNCS:
            fname = '\\' + fname
        return f'{fname} {body}'.strip()
    if tag in ('fPr', 'radPr', 'sSupPr', 'sSubPr', 'sSubSupPr', 'sPrePr', 'dPr', 'naryPr', 'mPr', 'eqArrPr',
               'barPr', 'accPr', 'groupChrPr', 'limLowPr', 'limUppPr', 'funcPr', 'boxPr', 'borderBoxPr',
               'rPr', 'ctrlPr', 'oMathParaPr', 'argPr'):
        return ''
    return ''.join(_omml_to_latex(ch) for ch in node.children)


def _create_safe_expat_parser():
    def forbid(*_args):
        raise ValueError('DTD or entity declarations are forbidden in docx XML')

    parser = expat.ParserCreate(namespace_separator=' ')
    parser.StartDoctypeDeclHandler = forbid
    parser.EntityDeclHandler = forbid
    parser.UnparsedEntityDeclHandler = forbid
    parser.NotationDeclHandler = forbid
    parser.ExternalEntityRefHandler = lambda *_a: (_ for _ in ()).throw(ValueError('external entity forbidden'))
    return parser


def _normalize_docx_rel_target(target: str) -> str:
    raw = target.strip()
    if not raw or '\\' in raw or '\x00' in raw:
        raise ValueError('invalid docx relationship target')
    if raw.startswith('/'):
        norm = posixpath.normpath(raw.lstrip('/'))
    else:
        norm = posixpath.normpath(posixpath.join('word', raw))
    if norm == '..' or norm.startswith('../') or '/../' in norm or not norm.startswith('word/'):
        raise ValueError('docx relationship target escapes word/ directory')
    return norm


def _parse_docx_rels_safe(rels_bytes: bytes) -> dict[str, tuple[str, bool]]:
    """Return mapping rId -> (raw_target, is_image_rel). Validates image targets strictly."""
    rels: dict[str, tuple[str, bool]] = {}
    elements = 0

    def start_el(name: str, attrs: dict[str, str]):
        nonlocal elements
        elements += 1
        if elements > DOCX_MAX_ELEMENTS:
            raise ValueError('docx rels element budget exceeded')
        local = name.rsplit(' ', 1)[-1]
        if local != 'Relationship':
            return
        local_attrs = {k.rsplit(' ', 1)[-1]: v for k, v in attrs.items()}
        rid = local_attrs.get('Id', '').strip()
        target = local_attrs.get('Target', '').strip()
        rel_type = local_attrs.get('Type', '').strip()
        target_mode = local_attrs.get('TargetMode', '').strip().lower()
        if not rid or not target or target_mode == 'external':
            return
        is_image = rel_type.endswith(_REL_IMAGE_SUFFIX) or rel_type == ''
        if is_image:
            # 严格拦截任何通过图片关系越出 word/ 目录的路径穿越
            norm = _normalize_docx_rel_target(target)
            rels[rid] = (norm, True)
        else:
            rels[rid] = (target, False)

    parser = _create_safe_expat_parser()
    parser.StartElementHandler = start_el
    parser.Parse(rels_bytes, True)
    return rels


def _detect_raster_magic(data: bytes) -> str | None:
    if len(data) >= 8 and data[:8] == b'\x89PNG\r\n\x1a\n':
        return 'PNG'
    if len(data) >= 3 and data[:3] == b'\xff\xd8\xff':
        return 'JPEG'
    if len(data) >= 12 and data[:4] == b'RIFF' and data[8:12] == b'WEBP':
        return 'WEBP'
    return None


def _extract_docx_image(
    zf: zipfile.ZipFile,
    zip_path: str,
    next_idx: int,
    total_bytes: int,
) -> tuple[dict | None, int, bool]:
    """Extract and validate a single embedded image. Returns (image_dict_or_none, added_bytes, skipped_unsupported)."""
    try:
        info = zf.getinfo(zip_path)
    except KeyError:
        return None, 0, True
    if info.file_size > DOCX_SINGLE_IMAGE_MAX_BYTES:
        return None, 0, True
    if total_bytes + info.file_size > DOCX_TOTAL_IMAGES_MAX_BYTES:
        return None, 0, True
    with zf.open(info) as fp:
        raw = fp.read(DOCX_SINGLE_IMAGE_MAX_BYTES + 1)
    if len(raw) > DOCX_SINGLE_IMAGE_MAX_BYTES or total_bytes + len(raw) > DOCX_TOTAL_IMAGES_MAX_BYTES:
        return None, 0, True

    lower_ext = posixpath.splitext(zip_path)[1].lower()
    if lower_ext in ('.wmf', '.emf', '.svg', '.eps'):
        return None, 0, True

    try:
        with Image.open(BytesIO(raw)) as src:
            raw_fmt = (src.format or '').upper()
            fmt = 'JPEG' if raw_fmt == 'MPO' else raw_fmt
            if raw_fmt == 'MPO':
                src.seek(0)
            width, height = src.size
            if width <= 0 or height <= 0 or width * height > Image.MAX_IMAGE_PIXELS:
                return None, 0, True
            src.verify()
        with Image.open(BytesIO(raw)) as src:
            if raw_fmt == 'MPO':
                src.seek(0)
            exif_orientation = src.getexif().get(274, 1)
    except Exception:
        return None, 0, True

    magic = _detect_raster_magic(raw)
    needs_transpose = exif_orientation not in (None, 1)
    if fmt in ('PNG', 'JPEG', 'WEBP') and magic == fmt and raw_fmt != 'MPO' and not needs_transpose:
        mime_map = {'PNG': 'image/png', 'JPEG': 'image/jpeg', 'WEBP': 'image/webp'}
        out_bytes = raw
        out_mime = mime_map[fmt]
    elif fmt == 'JPEG':
        try:
            with Image.open(BytesIO(raw)) as src:
                if raw_fmt == 'MPO':
                    src.seek(0)
                transposed = ImageOps.exif_transpose(src)
                rgb = transposed.convert('RGB')
                buf = BytesIO()
                rgb.save(buf, format='JPEG', quality=92)
                out_bytes = buf.getvalue()
                width, height = rgb.size
        except Exception:
            return None, 0, True
        if len(out_bytes) > DOCX_SINGLE_IMAGE_MAX_BYTES or total_bytes + len(out_bytes) > DOCX_TOTAL_IMAGES_MAX_BYTES:
            return None, 0, True
        out_mime = 'image/jpeg'
    elif fmt in ('PNG', 'WEBP') and magic == fmt and needs_transpose:
        try:
            with Image.open(BytesIO(raw)) as src:
                transposed = ImageOps.exif_transpose(src)
                buf = BytesIO()
                if fmt == 'WEBP':
                    transposed.save(buf, format='WEBP', quality=92)
                    out_mime = 'image/webp'
                else:
                    transposed.save(buf, format='PNG')
                    out_mime = 'image/png'
                out_bytes = buf.getvalue()
                width, height = transposed.size
        except Exception:
            return None, 0, True
        if len(out_bytes) > DOCX_SINGLE_IMAGE_MAX_BYTES or total_bytes + len(out_bytes) > DOCX_TOTAL_IMAGES_MAX_BYTES:
            return None, 0, True
    elif fmt in ('GIF', 'BMP', 'TIFF', 'PNG', 'WEBP'):
        try:
            with Image.open(BytesIO(raw)) as src:
                transposed = ImageOps.exif_transpose(src)
                converted = transposed.convert('RGBA') if transposed.mode in ('RGBA', 'LA', 'P') else transposed.convert('RGB')
                buf = BytesIO()
                converted.save(buf, format='PNG')
                out_bytes = buf.getvalue()
                width, height = converted.size
        except Exception:
            return None, 0, True
        if len(out_bytes) > DOCX_SINGLE_IMAGE_MAX_BYTES or total_bytes + len(out_bytes) > DOCX_TOTAL_IMAGES_MAX_BYTES:
            return None, 0, True
        out_mime = 'image/png'
    else:
        return None, 0, True

    return (
        {
            'id': f'img_{next_idx}',
            'mime': out_mime,
            'data': encode(out_bytes),
            'width': width,
            'height': height,
            'filename': posixpath.basename(zip_path),
        },
        len(out_bytes),
        False,
    )


class DocxInput(BaseModel):
    data: str = Field(min_length=4, max_length=((DOCX_MAX_BYTES + 2) // 3) * 4)


def _parse_docx_xml_safe(
    xml_bytes: bytes,
    zf: zipfile.ZipFile | None = None,
    rels: dict[str, tuple[str, bool]] | None = None,
) -> tuple[str, int, list[dict], dict[str, int]]:
    """Parser-level DTD/entity rejection independent of XML character encoding (UTF-8/UTF-16/etc.).
    Converts OMML math to LaTeX and extracts embedded images with strict security and resource budgets."""
    lines: list[str] = []
    para_stack: list[list[str]] = []
    in_text = False
    elements = 0
    total_chars = 0

    omml_stack: list[_OmmlNode] = []
    omml_para_depth = 0
    math_count = 0

    images: list[dict] = []
    path_to_image_id: dict[str, str] = {}
    skipped_paths: set[str] = set()
    skipped_unsupported_images = 0
    total_image_bytes = 0

    def append_text_budget(chunk: str):
        nonlocal total_chars
        if not chunk:
            return
        total_chars += len(chunk)
        if total_chars > DOCX_MAX_TEXT_CHARS:
            raise ValueError('docx text budget exceeded')
        if para_stack:
            para_stack[-1].append(chunk)
        else:
            lines.append(chunk)

    def resolve_embedded_image(rid: str):
        nonlocal skipped_unsupported_images, total_image_bytes
        if not rid or not rels or zf is None:
            return
        entry = rels.get(rid)
        if not entry:
            return
        raw_target, is_image_rel = entry
        zip_path = raw_target if is_image_rel else _normalize_docx_rel_target(raw_target)
        existing_id = path_to_image_id.get(zip_path)
        if existing_id:
            append_text_budget(f'[IMG:{existing_id}]')
            return
        if zip_path in skipped_paths:
            return
        if len(images) >= DOCX_MAX_IMAGES:
            skipped_paths.add(zip_path)
            skipped_unsupported_images += 1
            return
        img_obj, added_bytes, skipped = _extract_docx_image(zf, zip_path, len(images) + 1, total_image_bytes)
        if skipped or img_obj is None:
            skipped_paths.add(zip_path)
            skipped_unsupported_images += 1
            return
        total_image_bytes += added_bytes
        images.append(img_obj)
        path_to_image_id[zip_path] = img_obj['id']
        append_text_budget(f"[IMG:{img_obj['id']}]")

    def start_el(name: str, attrs: dict[str, str]):
        nonlocal in_text, elements, omml_para_depth
        elements += 1
        if elements > DOCX_MAX_ELEMENTS:
            raise ValueError('docx XML element budget exceeded')
        ns, local = name.rsplit(' ', 1) if ' ' in name else ('', name)

        if omml_stack:
            local_attrs = {k.rsplit(' ', 1)[-1]: v for k, v in attrs.items()}
            node = _OmmlNode(local, local_attrs)
            omml_stack[-1].children.append(node)
            omml_stack.append(node)
            return

        if ns == _OMML_NS and local == 'oMathPara':
            omml_para_depth += 1
            local_attrs = {k.rsplit(' ', 1)[-1]: v for k, v in attrs.items()}
            omml_stack.append(_OmmlNode('oMathPara', local_attrs))
            return

        if ns == _OMML_NS and local == 'oMath':
            local_attrs = {k.rsplit(' ', 1)[-1]: v for k, v in attrs.items()}
            omml_stack.append(_OmmlNode('oMath', local_attrs))
            return

        if local == 'p':
            para_stack.append([])
        elif para_stack:
            if local == 't':
                in_text = True
            elif local == 'tab':
                append_text_budget('\t')
            elif local == 'br':
                append_text_budget('\n')
            elif local == 'blip':
                local_attrs = {k.rsplit(' ', 1)[-1]: v for k, v in attrs.items()}
                rid = local_attrs.get('embed', '').strip()
                if rid:
                    resolve_embedded_image(rid)
            elif local == 'imagedata':
                local_attrs = {k.rsplit(' ', 1)[-1]: v for k, v in attrs.items()}
                rid = local_attrs.get('id', '').strip()
                if rid:
                    resolve_embedded_image(rid)

    def end_el(name: str):
        nonlocal in_text, omml_para_depth, math_count
        ns, local = name.rsplit(' ', 1) if ' ' in name else ('', name)

        if omml_stack:
            finished = omml_stack.pop()
            if not omml_stack:
                if finished.tag == 'oMathPara':
                    omml_para_depth = max(0, omml_para_depth - 1)
                    math_nodes = [ch for ch in finished.children if ch.tag == 'oMath']
                    rendered_parts = [
                        _omml_clean_latex(_omml_to_latex(m))
                        for m in (math_nodes or [finished])
                    ]
                    rendered_parts = [p for p in rendered_parts if p]
                    if rendered_parts:
                        math_count += len(rendered_parts)
                        joined = r' \\ '.join(rendered_parts)
                        append_text_budget(f'$${joined}$$')
                elif finished.tag == 'oMath':
                    latex = _omml_clean_latex(_omml_to_latex(finished))
                    if latex:
                        math_count += 1
                        append_text_budget(f'${latex}$')
            return

        if local == 't':
            in_text = False
        elif local == 'p' and para_stack:
            parts = para_stack.pop()
            line = ''.join(parts).strip()
            if line:
                lines.append(line)

    def char_data(data: str):
        nonlocal total_chars
        if omml_stack:
            total_chars += len(data)
            if total_chars > DOCX_MAX_TEXT_CHARS:
                raise ValueError('docx text budget exceeded')
            omml_stack[-1].text.append(data)
            return
        if in_text and para_stack:
            append_text_budget(data)

    parser = _create_safe_expat_parser()
    parser.StartElementHandler = start_el
    parser.EndElementHandler = end_el
    parser.CharacterDataHandler = char_data
    parser.Parse(xml_bytes, True)
    stats = {
        'mathCount': math_count,
        'imageCount': len(images),
        'skippedUnsupportedImages': skipped_unsupported_images,
    }
    return '\n'.join(lines), len(lines), images, stats


@app.post('/docx/extract')
def extract_docx(body: DocxInput):
    try:
        raw = decode(body.data)
        if len(raw) > DOCX_MAX_BYTES:
            raise ValueError('docx exceeds byte budget')
        with zipfile.ZipFile(BytesIO(raw)) as zf:
            names = set(zf.namelist())
            if 'word/document.xml' not in names:
                raise ValueError('missing word/document.xml')
            info = zf.getinfo('word/document.xml')
            if info.file_size > DOCX_XML_MAX_BYTES:
                raise ValueError('document.xml too large')
            with zf.open(info) as fp:
                xml_bytes = fp.read(DOCX_XML_MAX_BYTES + 1)
            if len(xml_bytes) > DOCX_XML_MAX_BYTES:
                raise ValueError('document.xml too large')

            rels: dict[str, tuple[str, bool]] = {}
            if 'word/_rels/document.xml.rels' in names:
                rels_info = zf.getinfo('word/_rels/document.xml.rels')
                if rels_info.file_size > DOCX_RELS_MAX_BYTES:
                    raise ValueError('document.xml.rels too large')
                with zf.open(rels_info) as fp:
                    rels_bytes = fp.read(DOCX_RELS_MAX_BYTES + 1)
                if len(rels_bytes) > DOCX_RELS_MAX_BYTES:
                    raise ValueError('document.xml.rels too large')
                rels = _parse_docx_rels_safe(rels_bytes)

            text, paragraphs, images, stats = _parse_docx_xml_safe(xml_bytes, zf=zf, rels=rels)
        return {'text': text, 'paragraphs': paragraphs, 'images': images, 'stats': stats}
    except Exception as e:
        raise HTTPException(422, 'cannot parse docx file') from e
