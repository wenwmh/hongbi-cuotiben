import asyncio
import base64
from concurrent.futures import ThreadPoolExecutor
import contextlib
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
from tempfile import NamedTemporaryFile, TemporaryFile
from typing import Any, Literal
import unicodedata
import xml.parsers.expat as expat
import zipfile

import anyio.to_thread
from fastapi import FastAPI, HTTPException, Request
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from python_multipart.exceptions import MultipartParseError
from python_multipart.multipart import MultipartParser, MultipartState, parse_options_header
from starlette.responses import JSONResponse, StreamingResponse
from PIL import Image, ImageOps
from pillow_heif import register_heif_opener
from pydantic import BaseModel, ConfigDict, Field, field_validator
import cv2
import numpy as np
import pymupdf as pdf

from compute_fs import create_compute_fs_router
from diagram_sandbox.heavy_quota import GlobalHeavyQuotaMiddleware
from diagram_sandbox.routes import create_diagram_sandbox_router
from diagram import (
    DegenerateGeometryError,
    DiagramSpecError,
    UnsupportedDiagramError,
    render_diagram as compile_diagram_spec,
)

DEFAULT_PDF_THREAD_POOL_WORKERS = 6
DEFAULT_ANYIO_THREAD_TOKENS = 18


def configure_runtime_thread_limits(loop: asyncio.AbstractEventLoop) -> ThreadPoolExecutor | None:
    """Cap default asyncio & AnyIO thread pools so container peak threads stay strictly << pids_limit (64)."""
    created: ThreadPoolExecutor | None = None
    if not getattr(loop, '_hb_thread_limits_configured', False):
        created = ThreadPoolExecutor(max_workers=DEFAULT_PDF_THREAD_POOL_WORKERS, thread_name_prefix='hb-pdf')
        loop.set_default_executor(created)
        setattr(loop, '_hb_thread_limits_configured', True)
    try:
        anyio.to_thread.current_default_thread_limiter().total_tokens = DEFAULT_ANYIO_THREAD_TOKENS
    except Exception:
        pass
    return created


@contextlib.asynccontextmanager
async def _app_lifespan(_app: FastAPI):
    loop = asyncio.get_running_loop()
    created_executor = configure_runtime_thread_limits(loop)
    try:
        yield
    finally:
        if created_executor is not None:
            created_executor.shutdown(wait=False)


app = FastAPI(title='Hongbi lightweight tools', lifespan=_app_lifespan)
Image.MAX_IMAGE_PIXELS = 65_000_000
register_heif_opener()
cv2.setNumThreads(2)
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
    if request.url.path in ('/v2/diagram/render-code', '/v2/pdf/render-svg'):
        errs = exc.errors()
        return JSONResponse({'detail': str(errs[0].get('msg', 'invalid request payload')) if errs else 'invalid request payload', 'error_code': 'VALIDATION_ERROR'}, status_code=422)
    try: return await request_validation_exception_handler(request, exc)
    except UnicodeError: return JSONResponse({'detail': 'invalid request payload'}, status_code=422)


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
            env={
                'PATH': '/usr/bin:/bin',
                'OPENBLAS_NUM_THREADS': '1',
                'OMP_NUM_THREADS': '1',
                'MALLOC_ARENA_MAX': '2',
            },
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
            hdrs = {'Connection': 'close'} if code in (408, 413) else None
            await JSONResponse({'detail': message}, code, headers=hdrs)(scope, receive, send)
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


app.add_middleware(GlobalHeavyQuotaMiddleware)
app.add_middleware(MathBodyBudget)


DOCUMENT_BYTES = 50 * 1024 * 1024
IMAGE_DOCUMENT_BYTES = 20 * 1024 * 1024
PDF_BYTES = 80 * 1024 * 1024
RENDER_BYTES = 86_000_000


class _BodyTooLargeError(Exception):
    pass


class _BodyTimeoutError(Exception):
    pass


@app.exception_handler(_BodyTooLargeError)
async def _handle_body_too_large(_request: Request, _exc: _BodyTooLargeError):
    return JSONResponse({'detail': 'PDF request exceeds byte budget'}, status_code=413, headers={'Connection': 'close'})


@app.exception_handler(_BodyTimeoutError)
async def _handle_body_timeout(_request: Request, _exc: _BodyTimeoutError):
    return JSONResponse({'detail': 'PDF request body timed out'}, status_code=408, headers={'Connection': 'close'})


def _safe_unlink(path: str | None) -> None:
    if not path:
        return
    try:
        os.unlink(path)
    except OSError:
        pass


def stream_file(output, prefix=b'', suffix=b'', encode_chunks=False, media_type='application/json'):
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
    return StreamingResponse(chunks(), media_type=media_type, headers={'Content-Length': str(size)}, background=BackgroundTask(output.close))


PDF_QUEUE_MAX = 8
PDF_QUEUE_WAIT_SECONDS = 25
DOCX_QUEUE_MAX = 8
DOCX_QUEUE_WAIT_SECONDS = 25
V2_PDF_BODY_BYTES = 65_536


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
            or (scope['path'].startswith('/v2/pdf/') and scope['path'] != '/v2/pdf/render-svg')
            or scope['path'] == '/annotate'
            or scope['path'] == '/docx/extract'
        ):
            return await self.app(scope, receive, send)
        self._ensure_loop_slots()
        is_docx = scope['path'] == '/docx/extract'
        is_v2_pdf = scope['path'].startswith('/v2/pdf/')
        headers = dict(scope['headers'])
        content_type = headers.get(b'content-type', b'').lower()
        is_multipart = content_type.startswith(b'multipart/form-data')
        length = headers.get(b'content-length')
        if is_v2_pdf:
            limit = V2_PDF_BODY_BYTES
        else:
            budget = (
                PDF_BYTES
                if scope['path'] == '/pdf/merge'
                else DOCX_MAX_BYTES
                if is_docx
                else DOCUMENT_BYTES
            )
            if is_multipart:
                limit = budget + (4_000_000 if scope['path'] == '/pdf/merge' else 2_000_000)
            else:
                limit = ((budget + 2) // 3) * 4 + 1_000_000
        async def reject(code, message):
            hdrs = {'Connection': 'close'} if code in (408, 413) else None
            await JSONResponse({'detail': message}, code, headers=hdrs)(scope, receive, send)
        if length is not None and (not length.isdigit() or int(length) > limit):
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
        deferred_release = False
        try:
            try:
                await asyncio.wait_for(slots.acquire(), timeout=wait_timeout)
                acquired = True
            except TimeoutError:
                msg = 'DOCX tools queue timed out; retry later' if is_docx else 'PDF tools queue timed out; retry later'
                return await reject(503, msg)
            scope['_pdf_pending_tasks'] = []
            return await self.stream_guarded(scope, receive, send, reject, limit, is_multipart)
        finally:
            pending_tasks = [t for t in scope.pop('_pdf_pending_tasks', []) if not t.done()]
            if acquired and pending_tasks:
                deferred_release = True
                remaining = len(pending_tasks)
                def _on_thread_done(_fut):
                    nonlocal remaining
                    remaining -= 1
                    if remaining <= 0:
                        slots.release()
                        if is_docx:
                            self.docx_admitted -= 1
                        else:
                            self.admitted -= 1
                for task in pending_tasks:
                    task.add_done_callback(_on_thread_done)
            if not deferred_release:
                if acquired:
                    slots.release()
                if is_docx:
                    self.docx_admitted -= 1
                else:
                    self.admitted -= 1

    async def stream_guarded(self, scope, receive, send, reject, limit, is_multipart):
        received = 0
        body_complete = False
        response_started = False
        loop = asyncio.get_running_loop()
        deadline = loop.time() + (120.0 if is_multipart else 30.0)

        async def guarded_send(message):
            nonlocal response_started
            if message['type'] == 'http.response.start':
                response_started = True
            await send(message)

        async def guarded_receive():
            nonlocal received, body_complete
            if body_complete:
                return await receive()
            remaining = deadline - loop.time()
            if remaining <= 0:
                raise _BodyTimeoutError()
            try:
                event = await asyncio.wait_for(receive(), timeout=remaining)
            except TimeoutError as exc:
                raise _BodyTimeoutError() from exc
            if event['type'] == 'http.request':
                body = event.get('body', b'')
                received += len(body)
                if received > limit:
                    raise _BodyTooLargeError()
                if not event.get('more_body'):
                    body_complete = True
            elif event['type'] == 'http.disconnect':
                body_complete = True
            return event

        try:
            await self.app(scope, guarded_receive, guarded_send)
        except _BodyTooLargeError:
            if not response_started:
                await reject(413, 'PDF request exceeds byte budget')
        except _BodyTimeoutError:
            if not response_started:
                await reject(408, 'PDF request body timed out')


app.add_middleware(PdfBodyBudget)

DIAGRAM_BODY_BYTES = 98_304
DIAGRAM_QUEUE_MAX = 12
DIAGRAM_QUEUE_WAIT_SECONDS = 5
IMAGE_BODY_BYTES = 22_000_000
V2_IMAGE_BODY_BYTES = 655_360
IMAGE_QUEUE_MAX = 6
IMAGE_QUEUE_WAIT_SECONDS = 15
EMBED_BODY_BYTES = 262_144
EMBED_QUEUE_MAX = 12
EMBED_QUEUE_WAIT_SECONDS = 10


class DiagramAndImageBodyBudget:
    """Pre-parse ASGI byte-budget and async semaphore limiter for /diagram/*, /image/*, /v2/image/*, and /embed/local.

    Uses non-blocking async queueing with tight bounds so heavy bursts never block
    worker threads or starve /health probes.
    """

    def __init__(self, inner_app):
        self.app = inner_app
        self._loop: asyncio.AbstractEventLoop | None = None
        self.diagram_slots = asyncio.Semaphore(4)
        self.diagram_admitted = 0
        self.image_slots = asyncio.Semaphore(2)
        self.image_admitted = 0
        self.embed_slots = asyncio.Semaphore(4)
        self.embed_admitted = 0

    def _ensure_loop_slots(self):
        loop = asyncio.get_running_loop()
        if self._loop is not loop:
            self._loop = loop
            self.diagram_slots = asyncio.Semaphore(4)
            self.diagram_admitted = 0
            self.image_slots = asyncio.Semaphore(2)
            self.image_admitted = 0
            self.embed_slots = asyncio.Semaphore(4)
            self.embed_admitted = 0

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http':
            return await self.app(scope, receive, send)
        path = scope['path']
        is_diagram = path == '/diagram/render'
        is_sandbox = path in ('/v2/diagram/render-code', '/v2/pdf/render-svg')
        is_v2_image = path.startswith('/v2/image/')
        is_image = path.startswith('/image/') or is_v2_image or is_sandbox
        is_embed = path == '/embed/local'
        if not (is_diagram or is_image or is_embed):
            return await self.app(scope, receive, send)

        self._ensure_loop_slots()
        headers = dict(scope['headers'])
        length = headers.get(b'content-length')
        if is_diagram: limit, label = DIAGRAM_BODY_BYTES, 'Diagram'
        elif is_sandbox: limit, label = (96_000 if path == '/v2/diagram/render-code' else 160_000), 'Sandbox'
        elif is_embed: limit, label = EMBED_BODY_BYTES, 'Embed'
        elif is_v2_image: limit, label = V2_IMAGE_BODY_BYTES, 'Image'
        else: limit, label = IMAGE_BODY_BYTES, 'Image'

        async def reject(code, message):
            hdrs = {'Connection': 'close'} if code in (408, 413) else None
            err_code = 'REQUEST_TOO_LARGE' if code == 413 else ('SANDBOX_BUSY' if code == 503 else 'REQUEST_ERROR')
            await JSONResponse({'detail': message, 'error_code': err_code} if is_sandbox else {'detail': message}, code, headers=hdrs)(scope, receive, send)

        if length is not None and (not length.isdigit() or int(length) > limit):
            return await reject(413, f'{label} request exceeds byte budget')

        if is_diagram:
            if self.diagram_admitted >= DIAGRAM_QUEUE_MAX:
                return await reject(503, 'Diagram tools queue full; retry later')
            self.diagram_admitted += 1
            slots = self.diagram_slots
            wait_timeout = DIAGRAM_QUEUE_WAIT_SECONDS
        elif is_embed:
            if self.embed_admitted >= EMBED_QUEUE_MAX:
                return await reject(503, 'Embed tools queue full; retry later')
            self.embed_admitted += 1
            slots = self.embed_slots
            wait_timeout = EMBED_QUEUE_WAIT_SECONDS
        else:
            if self.image_admitted >= IMAGE_QUEUE_MAX:
                return await reject(503, 'Image tools queue full; retry later')
            self.image_admitted += 1
            slots = self.image_slots
            wait_timeout = IMAGE_QUEUE_WAIT_SECONDS

        acquired = False
        try:
            try:
                await asyncio.wait_for(slots.acquire(), timeout=wait_timeout)
                acquired = True
            except TimeoutError:
                return await reject(503, f'{label} tools queue timed out; retry later')

            data = bytearray()
            body_timeout = 10 if (is_diagram or is_embed or is_v2_image) else 20
            try:
                async with asyncio.timeout(body_timeout):
                    while True:
                        event = await receive()
                        if event['type'] == 'http.disconnect':
                            return
                        body = event.get('body', b'')
                        if len(data) + len(body) > limit:
                            return await reject(413, f'{label} request exceeds byte budget')
                        data.extend(body)
                        if not event.get('more_body'):
                            break
            except TimeoutError:
                return await reject(408, f'{label} request body timed out')

            async def replay():
                nonlocal data
                if data is None:
                    return await receive()
                payload, data = bytes(data), None
                return {'type': 'http.request', 'body': payload, 'more_body': False}

            return await self.app(scope, replay, send)
        finally:
            if acquired:
                slots.release()
            if is_diagram:
                self.diagram_admitted -= 1
            elif is_embed:
                self.embed_admitted -= 1
            else:
                self.image_admitted -= 1


app.add_middleware(DiagramAndImageBodyBudget)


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


ALLOWED_DOC_MIMES = {'application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/heic'}


class _ManagedDocument:
    """Context-managed PyMuPDF Document that cleans up any auxiliary temp file on exit."""

    def __init__(self, doc: pdf.Document, cleanup_path: str | None = None):
        self._doc = doc
        self._cleanup_path = cleanup_path

    def __enter__(self) -> pdf.Document:
        return self._doc

    def __exit__(self, exc_type, exc, tb) -> None:
        try:
            self._doc.close()
        finally:
            _safe_unlink(self._cleanup_path)


def _open_image_to_pdf(src: Image.Image, mime: str, *, for_annotate: bool = False) -> pdf.Document:
    if src.format not in ALLOWED_IMAGE_FORMATS[mime]:
        raise DocumentError('mismatched or unsupported image format')
    if src.width * src.height > Image.MAX_IMAGE_PIXELS:
        raise DocumentError('image resolution exceeds 65MP limit')
    img = _prepare_rgb_image(src)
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
    with pdf.open(stream=rgb.getvalue(), filetype='png') as png_doc:
        return pdf.open(stream=png_doc.convert_to_pdf(), filetype='pdf')


def open_document_path(
    tmp_path: str,
    mime: str,
    limit: int | None = None,
    *,
    for_annotate: bool = False,
) -> _ManagedDocument:
    if mime not in ALLOWED_DOC_MIMES:
        raise DocumentError('unsupported mime type')
    effective_limit = DOCUMENT_BYTES if limit is None else limit
    if mime != 'application/pdf':
        effective_limit = min(effective_limit, IMAGE_DOCUMENT_BYTES)
    try:
        size = os.path.getsize(tmp_path)
    except OSError as e:
        raise DocumentError('cannot read source file') from e
    if size <= 0:
        raise DocumentError('empty source')
    if size > effective_limit:
        raise DocumentError('source exceeds byte budget')
    if mime == 'application/pdf':
        with open(tmp_path, 'rb') as fh:
            header = fh.read(PDF_HEADER_SCAN_BYTES)
        pdf_idx = header.find(b'%PDF-')
        if pdf_idx < 0:
            raise DocumentError('invalid PDF header')
        open_path = tmp_path
        extra_cleanup: str | None = None
        if pdf_idx > 0:
            stripped = NamedTemporaryFile(prefix='hb-pdf-', suffix='.pdf', dir='/tmp', delete=False)
            extra_cleanup = stripped.name
            try:
                with open(tmp_path, 'rb') as src_fh:
                    src_fh.seek(pdf_idx)
                    while chunk := src_fh.read(65536):
                        stripped.write(chunk)
                stripped.close()
            except BaseException:
                stripped.close()
                _safe_unlink(extra_cleanup)
                raise
            open_path = extra_cleanup
        try:
            doc = pdf.open(open_path, filetype='pdf')
        except BaseException:
            _safe_unlink(extra_cleanup)
            raise
        if doc.needs_pass or not 1 <= len(doc) <= 200:
            doc.close()
            _safe_unlink(extra_cleanup)
            raise DocumentError('encrypted PDF or invalid page count')
        return _ManagedDocument(doc, extra_cleanup)
    try:
        with Image.open(tmp_path) as src:
            doc = _open_image_to_pdf(src, mime, for_annotate=for_annotate)
            return _ManagedDocument(doc)
    except Image.DecompressionBombError as e:
        raise DocumentError('image resolution exceeds 65MP limit') from e


def open_document(body, limit: int | None = None, *, for_annotate=False):
    effective_limit = DOCUMENT_BYTES if limit is None else limit
    if body.mime != 'application/pdf':
        effective_limit = min(effective_limit, IMAGE_DOCUMENT_BYTES)
    raw = decode(body.data)
    if len(raw) > effective_limit:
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
            return _open_image_to_pdf(src, body.mime, for_annotate=for_annotate)
    except Image.DecompressionBombError as e:
        raise DocumentError('image resolution exceeds 65MP limit') from e


def _is_multipart_request(request: Request) -> bool:
    return request.headers.get('content-type', '').lower().startswith('multipart/form-data')


def _accepts_binary_pdf(request: Request) -> bool:
    return 'application/pdf' in request.headers.get('accept', '').lower()


MULTIPART_MAX_PARTS = 250
MULTIPART_MAX_TEXT_FIELDS = 32
MULTIPART_MAX_PART_HEADERS = 32
MULTIPART_MAX_PART_HEADER_BYTES = 16 * 1024


async def _run_pdf_thread(
    request: Request,
    fn,
    cleanup_paths: list[str] | None = None,
):
    paths = list(cleanup_paths or [])
    def _runner():
        try:
            return fn()
        finally:
            for p in paths:
                _safe_unlink(p)
    task = asyncio.create_task(asyncio.to_thread(_runner))
    pending = request.scope.get('_pdf_pending_tasks')
    if isinstance(pending, list):
        pending.append(task)
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        def _close_unused_result(fut: asyncio.Future):
            try:
                res = fut.result()
            except BaseException:
                return
            bg = getattr(res, 'background', None)
            if bg is not None and callable(getattr(bg, 'func', None)):
                try:
                    bg.func(*getattr(bg, 'args', ()), **getattr(bg, 'kwargs', {}))
                except BaseException:
                    pass
        task.add_done_callback(_close_unused_result)
        raise


async def _parse_multipart_to_tempfiles(
    request: Request,
    *,
    allowed_file_fields: set[str],
    max_files: int,
    max_file_bytes: int,
    max_total_file_bytes: int,
    max_field_bytes: int = 512_000,
    max_parts: int = MULTIPART_MAX_PARTS,
    max_text_fields: int = MULTIPART_MAX_TEXT_FIELDS,
) -> tuple[dict[str, str], list[tuple[str, str, int]]]:
    ct = request.headers.get('content-type', '').encode('latin-1', errors='ignore')
    _, params = parse_options_header(ct)
    boundary = params.get(b'boundary')
    if not boundary:
        raise HTTPException(400, 'invalid multipart boundary')

    fields: dict[str, str] = {}
    files_out: list[tuple[str, str, int]] = []
    temp_paths: list[str] = []

    cur_headers: dict[bytes, bytes] = {}
    cur_header_count = 0
    cur_header_bytes = 0
    cur_header_name = bytearray()
    cur_header_value = bytearray()
    cur_field_name = ''
    cur_is_file = False
    cur_file: Any = None
    cur_file_path: str | None = None
    cur_file_bytes = 0
    cur_field_buf = bytearray()
    total_parts = 0
    total_text_fields = 0
    total_file_bytes = 0
    total_field_bytes = 0

    def on_part_begin():
        nonlocal cur_headers, cur_header_count, cur_header_bytes
        nonlocal cur_header_name, cur_header_value, cur_field_name
        nonlocal cur_is_file, cur_file, cur_file_path, cur_file_bytes, cur_field_buf
        nonlocal total_parts
        total_parts += 1
        if total_parts > max_parts:
            raise HTTPException(400, 'too many multipart parts')
        cur_headers = {}
        cur_header_count = 0
        cur_header_bytes = 0
        cur_header_name = bytearray()
        cur_header_value = bytearray()
        cur_field_name = ''
        cur_is_file = False
        cur_file = None
        cur_file_path = None
        cur_file_bytes = 0
        cur_field_buf = bytearray()

    def on_header_field(data: bytes, start: int, end: int):
        nonlocal cur_header_bytes
        cur_header_bytes += end - start
        if cur_header_bytes > MULTIPART_MAX_PART_HEADER_BYTES:
            raise HTTPException(400, 'multipart part headers too large')
        cur_header_name.extend(data[start:end])

    def on_header_value(data: bytes, start: int, end: int):
        nonlocal cur_header_bytes
        cur_header_bytes += end - start
        if cur_header_bytes > MULTIPART_MAX_PART_HEADER_BYTES:
            raise HTTPException(400, 'multipart part headers too large')
        cur_header_value.extend(data[start:end])

    def on_header_end():
        nonlocal cur_header_name, cur_header_value, cur_header_count
        cur_header_count += 1
        if cur_header_count > MULTIPART_MAX_PART_HEADERS:
            raise HTTPException(400, 'too many multipart part headers')
        cur_headers[bytes(cur_header_name).lower()] = bytes(cur_header_value)
        cur_header_name = bytearray()
        cur_header_value = bytearray()

    def on_headers_finished():
        nonlocal cur_field_name, cur_is_file, cur_file, cur_file_path, cur_file_bytes
        nonlocal total_text_fields
        disp = cur_headers.get(b'content-disposition', b'')
        _, disp_params = parse_options_header(disp)
        raw_name = disp_params.get(b'name', b'')
        cur_field_name = raw_name.decode('utf-8', errors='replace')
        has_filename = b'filename' in disp_params
        if cur_field_name in allowed_file_fields or has_filename:
            if cur_field_name not in allowed_file_fields:
                raise HTTPException(400, 'unexpected multipart file field')
            if len(files_out) >= max_files:
                raise HTTPException(400, 'too many uploaded files')
            cur_is_file = True
            cur_file = NamedTemporaryFile(prefix='hb-py-', dir='/tmp', delete=False)
            cur_file_path = cur_file.name
            temp_paths.append(cur_file_path)
            cur_file_bytes = 0
        else:
            total_text_fields += 1
            if total_text_fields > max_text_fields:
                raise HTTPException(400, 'too many multipart text fields')
            cur_is_file = False

    def on_part_data(data: bytes, start: int, end: int):
        nonlocal cur_file_bytes, total_file_bytes, total_field_bytes
        view = memoryview(data)[start:end]
        chunk_len = len(view)
        if not chunk_len:
            return
        if cur_is_file:
            cur_file_bytes += chunk_len
            total_file_bytes += chunk_len
            if cur_file_bytes > max_file_bytes or total_file_bytes > max_total_file_bytes:
                raise HTTPException(413, 'PDF request exceeds byte budget')
            cur_file.write(view)
        else:
            total_field_bytes += chunk_len
            if total_field_bytes > max_field_bytes:
                raise HTTPException(413, 'multipart metadata exceeds byte budget')
            cur_field_buf.extend(view)

    def on_part_end():
        nonlocal cur_file, cur_file_path
        if cur_is_file:
            if cur_file is not None:
                cur_file.close()
                cur_file = None
            if cur_file_path is not None:
                files_out.append((cur_field_name, cur_file_path, cur_file_bytes))
                cur_file_path = None
        else:
            fields[cur_field_name] = cur_field_buf.decode('utf-8', errors='strict')

    parser = MultipartParser(
        boundary,
        {
            'on_part_begin': on_part_begin,
            'on_header_field': on_header_field,
            'on_header_value': on_header_value,
            'on_header_end': on_header_end,
            'on_headers_finished': on_headers_finished,
            'on_part_data': on_part_data,
            'on_part_end': on_part_end,
        },
        max_header_count=MULTIPART_MAX_PART_HEADERS,
        max_header_size=MULTIPART_MAX_PART_HEADER_BYTES,
    )
    try:
        async for chunk in request.stream():
            if chunk:
                parser.write(chunk)
        parser.finalize()
        if parser.state != MultipartState.END or cur_file is not None or cur_file_path is not None:
            raise HTTPException(400, 'truncated or malformed multipart body')
        return fields, files_out
    except (MultipartParseError, UnicodeDecodeError) as exc:
        if cur_file is not None:
            try:
                cur_file.close()
            except OSError:
                pass
        for path in temp_paths:
            _safe_unlink(path)
        raise HTTPException(400, 'invalid multipart payload') from exc
    except BaseException:
        if cur_file is not None:
            try:
                cur_file.close()
            except OSError:
                pass
        for path in temp_paths:
            _safe_unlink(path)
        raise


def _parse_optional_page(raw: str | None) -> int | None:
    if raw is None or raw == '':
        return None
    try:
        val = int(raw)
    except ValueError as e:
        raise HTTPException(422, 'invalid page number') from e
    if not 1 <= val <= 200:
        raise HTTPException(422, 'page number out of range')
    return val


def _render_doc(doc: pdf.Document, mime: str, start_page: int | None, end_page: int | None):
    output = TemporaryFile()
    try:
        total_pages = len(doc)
        start = start_page if start_page is not None else 1
        end = end_page if end_page is not None else total_pages
        if start > total_pages or start > end:
            raise DocumentError('invalid page range')
        end = min(end, total_pages)
        output.write(f'{{"page_count":{total_pages},"pages":['.encode())
        for idx, i in enumerate(range(start, end + 1)):
            p = doc[i - 1]
            longest = max(p.rect.width, p.rect.height)
            if longest <= 0:
                raise ValueError('invalid rectangle')
            if mime == 'application/pdf':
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
    except BaseException:
        output.close()
        raise


@app.get('/health')
async def health():
    return {'ok': True}


@app.post('/pdf/info')
async def document_info(request: Request):
    if _is_multipart_request(request):
        fields, files = await _parse_multipart_to_tempfiles(
            request,
            allowed_file_fields={'file'},
            max_files=1,
            max_file_bytes=DOCUMENT_BYTES,
            max_total_file_bytes=DOCUMENT_BYTES,
        )
        paths = [p for _, p, _ in files]
        tmp_path = paths[0] if paths else None
        handed_off = False
        try:
            mime = fields.get('mime', '')
            if not tmp_path or mime not in ALLOWED_DOC_MIMES:
                raise HTTPException(422, 'invalid document upload')
            def _run_info() -> dict[str, int]:
                with pdf_lock, open_document_path(tmp_path, mime) as doc:
                    return {'page_count': len(doc)}
            handed_off = True
            return await _run_pdf_thread(request, _run_info, cleanup_paths=paths)
        except HTTPException:
            raise
        except DocumentError as e:
            raise HTTPException(422, str(e)) from e
        except Image.DecompressionBombError as e:
            raise HTTPException(422, 'image resolution exceeds 65MP limit') from e
        except Exception as e:
            raise HTTPException(422, 'cannot open source') from e
        finally:
            if not handed_off:
                for p in paths:
                    _safe_unlink(p)
    raw_body = await request.body()
    try:
        body = Document.model_validate_json(raw_body)
    except Exception as e:
        raise HTTPException(422, 'invalid request payload') from e
    def _run_json_info() -> dict[str, int]:
        with pdf_lock, open_document(body) as doc:
            return {'page_count': len(doc)}
    try:
        return await _run_pdf_thread(request, _run_json_info)
    except DocumentError as e:
        raise HTTPException(422, str(e)) from e
    except Image.DecompressionBombError as e:
        raise HTTPException(422, 'image resolution exceeds 65MP limit') from e
    except Exception as e:
        raise HTTPException(422, 'cannot open source') from e


@app.post('/pdf/render')
async def render(request: Request):
    if _is_multipart_request(request):
        fields, files = await _parse_multipart_to_tempfiles(
            request,
            allowed_file_fields={'file'},
            max_files=1,
            max_file_bytes=DOCUMENT_BYTES,
            max_total_file_bytes=DOCUMENT_BYTES,
        )
        paths = [p for _, p, _ in files]
        tmp_path = paths[0] if paths else None
        handed_off = False
        try:
            mime = fields.get('mime', '')
            if not tmp_path or mime not in ALLOWED_DOC_MIMES:
                raise HTTPException(422, 'invalid document upload')
            start_page = _parse_optional_page(fields.get('start_page'))
            end_page = _parse_optional_page(fields.get('end_page'))
            def _run_render():
                with pdf_lock, open_document_path(tmp_path, mime) as doc:
                    return _render_doc(doc, mime, start_page, end_page)
            handed_off = True
            return await _run_pdf_thread(request, _run_render, cleanup_paths=paths)
        except HTTPException:
            raise
        except DocumentError as e:
            raise HTTPException(422, str(e)) from e
        except Image.DecompressionBombError as e:
            raise HTTPException(422, 'image resolution exceeds 65MP limit') from e
        except Exception as e:
            raise HTTPException(422, 'cannot render source') from e
        finally:
            if not handed_off:
                for p in paths:
                    _safe_unlink(p)
    raw_body = await request.body()
    try:
        body = RenderDocument.model_validate_json(raw_body)
    except Exception as e:
        raise HTTPException(422, 'invalid request payload') from e
    def _run_json_render():
        with pdf_lock, open_document(body) as doc:
            return _render_doc(doc, body.mime, body.start_page, body.end_page)
    try:
        return await _run_pdf_thread(request, _run_json_render)
    except DocumentError as e:
        raise HTTPException(422, str(e)) from e
    except Image.DecompressionBombError as e:
        raise HTTPException(422, 'image resolution exceeds 65MP limit') from e
    except Exception as e:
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


def encode_pdf(doc, *, binary: bool = False):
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
        if binary:
            return stream_file(output, media_type='application/pdf')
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


def _annotate_doc(
    src: pdf.Document,
    annotations: list[Mark],
    header: str | None,
    *,
    binary: bool = False,
):
    with pdf.open() as doc:
        clean_pages(src, doc)
        font = pdf.Font('cjk')
        red = (0.85, 0.04, 0.10)
        glyphs = {'✓': [(0,-4,3,0),(3,0,10,-10)], '×': [(0,-9,9,0),(0,0,9,-9)], '△': [(0,0,5,-10),(5,-10,10,0),(10,0,0,0)]}
        marks = ([Mark(page=1, text=header)] if header else []) + annotations
        margin_next_y: dict[int, float] = {}
        for i, mark in enumerate(marks):
            p = doc[mark.page-1]
            cleaned_text = re.sub(r'[\r\n\t]+', ' ', mark.text).strip()
            if not cleaned_text:
                continue
            lines = glyphs.get(cleaned_text[0], [])
            text = cleaned_text[1:] if lines else cleaned_text
            is_header = bool(header and i == 0)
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
        return encode_pdf(doc, binary=binary)


class AnnotateMeta(BaseModel):
    header: str | None = Field(default=None, max_length=150)
    annotations: list[Mark] = Field(default_factory=list, max_length=1000)


@app.post('/annotate')
@app.post('/pdf/annotate')
async def annotate(request: Request):
    binary = _accepts_binary_pdf(request)
    if _is_multipart_request(request):
        fields, files = await _parse_multipart_to_tempfiles(
            request,
            allowed_file_fields={'file'},
            max_files=1,
            max_file_bytes=DOCUMENT_BYTES,
            max_total_file_bytes=DOCUMENT_BYTES,
        )
        paths = [p for _, p, _ in files]
        tmp_path = paths[0] if paths else None
        handed_off = False
        try:
            mime = fields.get('mime', '')
            if not tmp_path or mime not in ALLOWED_DOC_MIMES:
                raise HTTPException(422, 'invalid document upload')
            raw_annotations = fields.get('annotations', '[]')
            try:
                parsed_annotations = json.loads(raw_annotations) if raw_annotations else []
                meta = AnnotateMeta.model_validate({
                    'header': fields.get('header') if 'header' in fields else None,
                    'annotations': parsed_annotations,
                })
            except Exception as e:
                raise HTTPException(422, 'invalid annotation metadata') from e
            def _run_annotate():
                with pdf_lock, open_document_path(tmp_path, mime, for_annotate=True) as src:
                    return _annotate_doc(src, meta.annotations, meta.header, binary=binary)
            handed_off = True
            return await _run_pdf_thread(request, _run_annotate, cleanup_paths=paths)
        except HTTPException:
            raise
        except DocumentError as e:
            raise HTTPException(422, str(e)) from e
        except Image.DecompressionBombError as e:
            raise HTTPException(422, 'image resolution exceeds 65MP limit') from e
        except Exception as e:
            raise HTTPException(422, 'cannot annotate source') from e
        finally:
            if not handed_off:
                for p in paths:
                    _safe_unlink(p)
    raw_body = await request.body()
    try:
        body = Annotated.model_validate_json(raw_body)
    except Exception as e:
        raise HTTPException(422, 'invalid request payload') from e
    def _run_json_annotate():
        with pdf_lock, open_document(body, for_annotate=True) as src:
            return _annotate_doc(src, body.annotations, body.header, binary=binary)
    try:
        return await _run_pdf_thread(request, _run_json_annotate)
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
async def merge(request: Request):
    binary = _accepts_binary_pdf(request)
    if _is_multipart_request(request):
        _, files = await _parse_multipart_to_tempfiles(
            request,
            allowed_file_fields={'files', 'file'},
            max_files=200,
            max_file_bytes=PDF_BYTES,
            max_total_file_bytes=PDF_BYTES,
        )
        paths = [p for _, p, _ in files]
        if not paths:
            raise HTTPException(422, 'no documents to merge')
        handed_off = False
        try:
            def _run_merge():
                with pdf_lock, pdf.open() as out:
                    for tmp_path in paths:
                        with open_document_path(tmp_path, 'application/pdf', PDF_BYTES) as src:
                            clean_pages(src, out)
                    return encode_pdf(out, binary=binary)
            handed_off = True
            return await _run_pdf_thread(request, _run_merge, cleanup_paths=paths)
        except HTTPException:
            raise
        except Exception as e:
            raise HTTPException(422, 'cannot merge sources') from e
        finally:
            if not handed_off:
                for p in paths:
                    _safe_unlink(p)
    raw_body = await request.body()
    try:
        body = Merge.model_validate_json(raw_body)
    except Exception as e:
        raise HTTPException(422, 'invalid request payload') from e
    total = sum(len(raw)//4*3 - (2 if raw.endswith('==') else 1 if raw.endswith('=') else 0) for raw in body.documents)
    if total>PDF_BYTES: raise HTTPException(413, 'PDF merge exceeds byte budget')
    def _run_json_merge():
        with pdf_lock, pdf.open() as out:
            for raw in body.documents:
                with open_document(MergeDocument(data=raw), PDF_BYTES) as src:
                    clean_pages(src, out)
            return encode_pdf(out, binary=binary)
    try:
        return await _run_pdf_thread(request, _run_json_merge)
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


SCAN_IMAGE_MAX_BYTES = 15_000_000
SCAN_IMAGE_BASE64_MAX = 20_000_000
DEFAULT_DOCUMENT_CORNERS: list[list[float]] = [
    [0.0, 0.0],
    [1000.0, 0.0],
    [1000.0, 1000.0],
    [0.0, 1000.0],
]


class DetectCornersInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    data: str = Field(min_length=4, max_length=SCAN_IMAGE_BASE64_MAX)


class ScanDocumentInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    data: str = Field(min_length=4, max_length=SCAN_IMAGE_BASE64_MAX)
    mode: Literal['auto', 'shadow_clean', 'perspective_scan'] = 'shadow_clean'
    corners: list[tuple[float, float]] | None = None
    rotation_deg: Literal[0, 90, 180, 270] = 0
    deskew: bool = True

    @field_validator('corners')
    @classmethod
    def validate_corners(cls, value: list[tuple[float, float]] | None) -> list[tuple[float, float]] | None:
        if value is None:
            return None
        if len(value) != 4:
            raise ValueError('corners must contain exactly 4 points')
        cleaned: list[tuple[float, float]] = []
        for x, y in value:
            if not (math.isfinite(x) and math.isfinite(y)):
                raise ValueError('corner coordinates must be finite numbers')
            if not (0.0 <= x <= 1000.0 and 0.0 <= y <= 1000.0):
                raise ValueError('corner coordinates must be within 0..1000')
            cleaned.append((float(x), float(y)))
        return cleaned


def _decode_bitmap_for_scan(data_b64: str) -> np.ndarray:
    raw = decode(data_b64)
    if len(raw) == 0 or len(raw) > SCAN_IMAGE_MAX_BYTES:
        raise DocumentError('image exceeds byte budget')
    try:
        with Image.open(BytesIO(raw)) as src:
            if src.width * src.height > Image.MAX_IMAGE_PIXELS:
                raise DocumentError('image resolution exceeds 65MP limit')
            img = _prepare_rgb_image(src)
    except Image.DecompressionBombError as e:
        raise DocumentError('image resolution exceeds 65MP limit') from e
    try:
        if max(img.width, img.height) > MAX_BITMAP_LONG_EDGE:
            img.thumbnail((MAX_BITMAP_LONG_EDGE, MAX_BITMAP_LONG_EDGE), Image.Resampling.LANCZOS)
        rgb = np.asarray(img, dtype=np.uint8)
        return cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
    finally:
        img.close()


def _order_quad_clockwise(pts: np.ndarray) -> np.ndarray:
    arr = np.asarray(pts, dtype=np.float32).reshape(4, 2)
    centroid = arr.mean(axis=0)
    angles = np.arctan2(arr[:, 1] - centroid[1], arr[:, 0] - centroid[0])
    ordered = arr[np.argsort(angles)]
    # Rotate cyclic list so index 0 is the top-left corner (smallest x + y).
    tl_idx = int(np.argmin(ordered[:, 0] + ordered[:, 1]))
    ordered = np.roll(ordered, -tl_idx, axis=0)
    # In image coordinates (x right, y down), positive signed area means clockwise.
    cross_sum = 0.0
    for i in range(4):
        p0 = ordered[i]
        p1 = ordered[(i + 1) % 4]
        cross_sum += float(p0[0] * p1[1] - p1[0] * p0[1])
    if cross_sum < 0:
        ordered = np.array([ordered[0], ordered[3], ordered[2], ordered[1]], dtype=np.float32)
    return ordered


def _quad_area(pts: np.ndarray) -> float:
    x = pts[:, 0]
    y = pts[:, 1]
    return 0.5 * abs(float(np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1))))


def _is_convex_quad(pts: np.ndarray) -> bool:
    signs: list[float] = []
    for i in range(4):
        p0 = pts[i]
        p1 = pts[(i + 1) % 4]
        p2 = pts[(i + 2) % 4]
        v1 = p1 - p0
        v2 = p2 - p1
        cross = float(v1[0] * v2[1] - v1[1] * v2[0])
        if abs(cross) < 1e-3:
            return False
        signs.append(cross)
    return all(s > 0 for s in signs) or all(s < 0 for s in signs)


def _quad_interior_angles_deg(pts: np.ndarray) -> list[float]:
    angles: list[float] = []
    for i in range(4):
        prev_pt = pts[(i - 1) % 4]
        curr_pt = pts[i]
        next_pt = pts[(i + 1) % 4]
        v1 = prev_pt - curr_pt
        v2 = next_pt - curr_pt
        n1 = float(np.linalg.norm(v1))
        n2 = float(np.linalg.norm(v2))
        if n1 < 1e-3 or n2 < 1e-3:
            return []
        cos_a = max(-1.0, min(1.0, float(np.dot(v1, v2)) / (n1 * n2)))
        angles.append(math.degrees(math.acos(cos_a)))
    return angles


def _edge_paper_contrast_score(closed_gray: np.ndarray, pts: np.ndarray) -> tuple[bool, float]:
    h, w = closed_gray.shape[:2]
    centroid = pts.mean(axis=0)
    step = max(6.0, min(w, h) * 0.022)
    min_contrast = float('inf')
    for i in range(4):
        a = pts[i]
        b = pts[(i + 1) % 4]
        edge = b - a
        edge_len = float(np.linalg.norm(edge))
        if edge_len < max(20.0, min(w, h) * 0.12):
            return False, 0.0
        # Two perpendicular unit vectors; pick the one pointing away from centroid.
        normal = np.array([edge[1], -edge[0]], dtype=np.float32) / edge_len
        mid = 0.5 * (a + b)
        if float(np.dot(normal, mid - centroid)) < 0:
            normal = -normal
        in_vals: list[float] = []
        out_vals: list[float] = []
        for t in np.linspace(0.15, 0.85, 9):
            p = a + edge * float(t)
            pin = p - normal * step
            pout = p + normal * step
            ix, iy = int(round(float(pin[0]))), int(round(float(pin[1])))
            ox, oy = int(round(float(pout[0]))), int(round(float(pout[1])))
            if 0 <= ix < w and 0 <= iy < h and 0 <= ox < w and 0 <= oy < h:
                in_vals.append(float(closed_gray[iy, ix]))
                out_vals.append(float(closed_gray[oy, ox]))
        if len(out_vals) < 5:
            # Edge lies too close to image border to confirm background contrast.
            return False, 0.0
        mean_in = sum(in_vals) / len(in_vals)
        mean_out = sum(out_vals) / len(out_vals)
        contrast = mean_in - mean_out
        if mean_in < 115.0 or contrast < 18.0:
            return False, 0.0
        min_contrast = min(min_contrast, contrast)
    return True, min_contrast


def _detect_document_corners(bgr: np.ndarray) -> tuple[list[list[float]], bool]:
    orig_h, orig_w = bgr.shape[:2]
    if orig_w < 64 or orig_h < 64:
        return [list(pt) for pt in DEFAULT_DOCUMENT_CORNERS], False
    longest = max(orig_w, orig_h)
    scale = 800.0 / longest if longest > 800 else 1.0
    ww = max(32, int(round(orig_w * scale)))
    wh = max(32, int(round(orig_h * scale)))
    work = cv2.resize(bgr, (ww, wh), interpolation=cv2.INTER_AREA) if scale < 1.0 else bgr

    gray = cv2.cvtColor(work, cv2.COLOR_BGR2GRAY)
    k = max(9, min(21, (min(ww, wh) // 45) | 1))
    morph_kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k))
    closed = cv2.morphologyEx(gray, cv2.MORPH_CLOSE, morph_kernel, iterations=2)
    blurred = cv2.GaussianBlur(closed, (5, 5), 0)

    candidate_maps: list[np.ndarray] = []
    # 1) Otsu bright-paper segmentation
    _, otsu = cv2.threshold(blurred, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    candidate_maps.append(otsu)
    # 2) Multi-threshold Canny edge maps with gentle dilation to bridge gaps
    edge_kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (3, 3))
    for low, high in ((30, 100), (50, 150)):
        edges = cv2.Canny(blurred, low, high)
        candidate_maps.append(cv2.dilate(edges, edge_kernel, iterations=2))

    work_area = float(ww * wh)
    best_quad: np.ndarray | None = None
    best_score = -1.0

    for cmap in candidate_maps:
        contours, _ = cv2.findContours(cmap, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        contours = sorted(contours, key=cv2.contourArea, reverse=True)[:5]
        for cnt in contours:
            if cv2.contourArea(cnt) < work_area * 0.25:
                continue
            hull = cv2.convexHull(cnt)
            for poly_src in (cnt, hull):
                peri = cv2.arcLength(poly_src, True)
                if peri <= 0:
                    continue
                for eps in (0.02, 0.03, 0.04, 0.05):
                    approx = cv2.approxPolyDP(poly_src, eps * peri, True)
                    if len(approx) != 4:
                        continue
                    quad = _order_quad_clockwise(approx.reshape(4, 2))
                    if not _is_convex_quad(quad):
                        continue
                    area_ratio = _quad_area(quad) / work_area
                    if not (0.32 <= area_ratio <= 0.94):
                        continue
                    angles = _quad_interior_angles_deg(quad)
                    if len(angles) != 4 or not all(55.0 <= a <= 125.0 for a in angles):
                        continue
                    has_contrast, min_contrast = _edge_paper_contrast_score(closed, quad)
                    if not has_contrast:
                        continue
                    score = area_ratio * min(min_contrast, 140.0)
                    if score > best_score:
                        best_score = score
                        best_quad = quad

    if best_quad is None:
        return [list(pt) for pt in DEFAULT_DOCUMENT_CORNERS], False

    # Shrink detected quad slightly (~2.5px at working resolution) toward centroid
    # so dark desk hairline borders do not leak into the warped scan edges.
    centroid = best_quad.mean(axis=0)
    inset_px = 2.5
    shrunk_quad = best_quad.copy()
    for i in range(4):
        vec = centroid - best_quad[i]
        dist = float(np.linalg.norm(vec))
        if dist > inset_px * 4.0:
            shrunk_quad[i] = best_quad[i] + vec * (inset_px / dist)
    best_quad = shrunk_quad

    norm_corners: list[list[float]] = []
    for x, y in best_quad:
        nx = round(max(0.0, min(1000.0, float(x) / ww * 1000.0)), 1)
        ny = round(max(0.0, min(1000.0, float(y) / wh * 1000.0)), 1)
        norm_corners.append([nx, ny])
    return norm_corners, True


def _validate_explicit_quad(px_pts: np.ndarray) -> np.ndarray:
    """Validate user-supplied [tl, tr, br, bl] corners without overriding index 0 (tl).
    If oriented counter-clockwise, keep pts[0] as tl and flip [0, 3, 2, 1].
    Rejects concave or self-intersecting bowtie quads."""
    pts = np.asarray(px_pts, dtype=np.float32).reshape(4, 2)
    if not _is_convex_quad(pts):
        raise DocumentError('corners must form a non-degenerate convex quadrilateral')
    angles = _quad_interior_angles_deg(pts)
    if len(angles) != 4 or not (355.0 <= sum(angles) <= 365.0):
        raise DocumentError('corners must form a non-degenerate convex quadrilateral')
    # Positive signed area in image coordinates (x right, y down) means clockwise.
    cross_sum = 0.0
    for i in range(4):
        p0 = pts[i]
        p1 = pts[(i + 1) % 4]
        cross_sum += float(p0[0] * p1[1] - p1[0] * p0[1])
    if cross_sum < 0.0:
        pts = np.array([pts[0], pts[3], pts[2], pts[1]], dtype=np.float32)
    return pts


def _warp_perspective_quad(
    bgr: np.ndarray,
    norm_corners: list[tuple[float, float]] | list[list[float]],
    *,
    preserve_order: bool = False,
) -> tuple[np.ndarray, list[list[float]]]:
    h, w = bgr.shape[:2]
    px_pts = np.array(
        [[float(pt[0]) * w / 1000.0, float(pt[1]) * h / 1000.0] for pt in norm_corners],
        dtype=np.float32,
    )
    if preserve_order:
        ordered = _validate_explicit_quad(px_pts)
    else:
        ordered = _order_quad_clockwise(px_pts)
        if not _is_convex_quad(ordered):
            raise DocumentError('corners must form a non-degenerate convex quadrilateral')
    area_ratio = _quad_area(ordered) / max(1.0, float(w * h))
    if area_ratio < 0.05:
        raise DocumentError('selected quadrilateral area is too small (minimum 5%)')

    tl, tr, br, bl = ordered
    width_top = float(np.linalg.norm(tr - tl))
    width_bot = float(np.linalg.norm(br - bl))
    height_left = float(np.linalg.norm(bl - tl))
    height_right = float(np.linalg.norm(br - tr))
    dst_w = max(32, int(round(max(width_top, width_bot))))
    dst_h = max(32, int(round(max(height_left, height_right))))
    if max(dst_w, dst_h) > MAX_BITMAP_LONG_EDGE:
        cap_scale = MAX_BITMAP_LONG_EDGE / max(dst_w, dst_h)
        dst_w = max(32, int(round(dst_w * cap_scale)))
        dst_h = max(32, int(round(dst_h * cap_scale)))

    dst_pts = np.array(
        [[0.0, 0.0], [dst_w - 1.0, 0.0], [dst_w - 1.0, dst_h - 1.0], [0.0, dst_h - 1.0]],
        dtype=np.float32,
    )
    matrix = cv2.getPerspectiveTransform(ordered, dst_pts)
    warped = cv2.warpPerspective(
        bgr,
        matrix,
        (dst_w, dst_h),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=(255, 255, 255),
    )
    ordered_norm = [
        [
            round(max(0.0, min(1000.0, float(pt[0]) / w * 1000.0)), 1),
            round(max(0.0, min(1000.0, float(pt[1]) / h * 1000.0)), 1),
        ]
        for pt in ordered
    ]
    return warped, ordered_norm


def _deskew_conservative(bgr: np.ndarray) -> np.ndarray:
    h, w = bgr.shape[:2]
    if w < 120 or h < 120:
        return bgr
    longest = max(w, h)
    scale = 1000.0 / longest if longest > 1000 else 1.0
    ww = max(64, int(round(w * scale)))
    wh = max(64, int(round(h * scale)))
    work = cv2.resize(bgr, (ww, wh), interpolation=cv2.INTER_AREA) if scale < 1.0 else bgr
    gray = cv2.cvtColor(work, cv2.COLOR_BGR2GRAY)
    edges = cv2.Canny(gray, 50, 150)
    min_len = max(48, ww // 10)
    lines = cv2.HoughLinesP(edges, 1, math.pi / 180.0, threshold=80, minLineLength=min_len, maxLineGap=10)
    if lines is None or len(lines) < 6:
        return bgr

    samples: list[tuple[float, float]] = []
    for line in lines:
        x1, y1, x2, y2 = line[0]
        dx = float(x2 - x1)
        dy = float(y2 - y1)
        seg_len = math.hypot(dx, dy)
        if seg_len < min_len:
            continue
        angle = math.degrees(math.atan2(dy, dx))
        if -8.0 <= angle <= 8.0:
            samples.append((angle, seg_len))
    if len(samples) < 6:
        return bgr

    samples.sort(key=lambda item: item[0])
    total_w = sum(item[1] for item in samples)
    acc = 0.0
    median_angle = 0.0
    for angle, weight in samples:
        acc += weight
        if acc >= total_w * 0.5:
            median_angle = angle
            break

    deviations = [abs(a - median_angle) for a, _ in samples]
    deviations.sort()
    mad = deviations[len(deviations) // 2]
    if mad > 1.5 or not (0.6 <= abs(median_angle) <= 8.0):
        return bgr

    # Rotate around center with expanded white canvas so zero corner pixels are lost.
    center = (w / 2.0, h / 2.0)
    rot_m = cv2.getRotationMatrix2D(center, median_angle, 1.0)
    cos_v = abs(rot_m[0, 0])
    sin_v = abs(rot_m[0, 1])
    new_w = int(math.ceil(h * sin_v + w * cos_v))
    new_h = int(math.ceil(h * cos_v + w * sin_v))
    rot_m[0, 2] += (new_w / 2.0) - center[0]
    rot_m[1, 2] += (new_h / 2.0) - center[1]
    return cv2.warpAffine(
        bgr,
        rot_m,
        (new_w, new_h),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=(255, 255, 255),
    )


def _magic_color_shadow_clean(bgr: np.ndarray) -> np.ndarray:
    """CamScanner-style magic-color shadow removal using page-level low-frequency
    illumination estimation: lifts uneven yellow/gray desk-lamp shadows to crisp white
    while preserving gray geometry shaded regions, colored chart fills, red stamps,
    pencil lines, and dark/non-paper screenshots."""
    h, w = bgr.shape[:2]
    if w < 16 or h < 16:
        return bgr.copy()

    # 1) Downsample to coarse working scale (max edge <= 320px) for fast paper analysis.
    scale = min(1.0, 320.0 / float(max(h, w)))
    sw = max(16, int(round(w * scale)))
    sh = max(16, int(round(h * scale)))
    small = cv2.resize(bgr, (sw, sh), interpolation=cv2.INTER_AREA) if scale < 1.0 else bgr
    s_f = small.astype(np.float32)
    s_luma = 0.114 * s_f[:, :, 0] + 0.587 * s_f[:, :, 1] + 0.299 * s_f[:, :, 2]
    s_chroma = s_f.max(axis=2) - s_f.min(axis=2)

    # 2) Non-paper / dark-mode screenshot guard: if < 25% of pixels look like bright
    # low-chroma paper, return original untouched so dark screenshots never blow out.
    bright_paper_mask = (s_luma >= 95.0) & (s_chroma <= 65.0)
    if float(bright_paper_mask.mean()) < 0.25:
        return bgr.copy()

    paper_lumas = s_luma[bright_paper_mask]
    global_luma_p80 = float(np.percentile(paper_lumas, 80))
    global_bgr_p85 = np.percentile(s_f[bright_paper_mask], 85, axis=0).astype(np.float32)
    luma_floor = max(95.0, global_luma_p80 * 0.65)

    # 3) Coarse page-level grid (8..12 cells per side): extract true low-chroma paper
    # candidates per cell so colored bars, red stamps, and dark blocks never pollute bg.
    grid_x = max(6, min(12, sw // 24))
    grid_y = max(6, min(12, sh // 24))
    cell_bgr = np.zeros((grid_y, grid_x, 3), dtype=np.float32)
    cell_valid = np.zeros((grid_y, grid_x), dtype=bool)
    coords_u = np.zeros((grid_y, grid_x), dtype=np.float32)
    coords_v = np.zeros((grid_y, grid_x), dtype=np.float32)

    for gy in range(grid_y):
        y0 = (gy * sh) // grid_y
        y1 = ((gy + 1) * sh) // grid_y
        v_val = ((gy + 0.5) / grid_y) * 2.0 - 1.0
        for gx in range(grid_x):
            x0 = (gx * sw) // grid_x
            x1 = ((gx + 1) * sw) // grid_x
            u_val = ((gx + 0.5) / grid_x) * 2.0 - 1.0
            coords_u[gy, gx] = u_val
            coords_v[gy, gx] = v_val

            c_luma = s_luma[y0:y1, x0:x1]
            c_chroma = s_chroma[y0:y1, x0:x1]
            c_pix = s_f[y0:y1, x0:x1]
            cand = (c_chroma <= 42.0) & (c_luma >= luma_floor)
            if cand.size > 0 and float(cand.mean()) >= 0.20:
                cell_bgr[gy, gx] = np.percentile(c_pix[cand], 90, axis=0)
                cell_valid[gy, gx] = True

    if not np.any(cell_valid):
        return bgr.copy()

    # 4) Fit a smooth 2D quadratic illumination surface with IRLS outlier rejection so
    # large neutral-gray geometry shaded blocks (e.g. 200x200px) are excluded and bridged
    # by surrounding paper lighting instead of being mistaken for local background.
    u_flat = coords_u.reshape(-1)
    v_flat = coords_v.reshape(-1)
    design_all = np.stack(
        [np.ones_like(u_flat), u_flat, v_flat, u_flat * u_flat, u_flat * v_flat, v_flat * v_flat],
        axis=1,
    )
    valid_flat = cell_valid.reshape(-1)
    vals_flat = cell_bgr.reshape(-1, 3)
    inlier = valid_flat.copy()
    pred_flat = np.tile(global_bgr_p85, (design_all.shape[0], 1))

    if int(inlier.sum()) >= 6:
        reg = np.eye(6, dtype=np.float32) * 1e-3
        reg[0, 0] = 0.0
        for _ in range(3):
            A = design_all[inlier]
            Y = vals_flat[inlier]
            coeffs = np.linalg.solve(A.T @ A + reg, A.T @ Y)
            pred_flat = design_all @ coeffs
            pred_luma = 0.114 * pred_flat[:, 0] + 0.587 * pred_flat[:, 1] + 0.299 * pred_flat[:, 2]
            val_luma = 0.114 * vals_flat[:, 0] + 0.587 * vals_flat[:, 1] + 0.299 * vals_flat[:, 2]
            res_luma = val_luma - pred_luma
            res_cast = np.abs((vals_flat[:, 0] - vals_flat[:, 2]) - (pred_flat[:, 0] - pred_flat[:, 2]))
            next_inlier = valid_flat & (res_luma >= -10.0) & (res_cast <= 18.0)
            if int(next_inlier.sum()) >= 6:
                inlier = next_inlier
            else:
                break
        # Final fit on settled inliers
        A = design_all[inlier]
        Y = vals_flat[inlier]
        coeffs = np.linalg.solve(A.T @ A + reg, A.T @ Y)
        pred_flat = design_all @ coeffs
    else:
        mean_valid = vals_flat[valid_flat].mean(axis=0)
        pred_flat = np.tile(mean_valid, (design_all.shape[0], 1))

    # Clamp predicted fill values safely so corner extrapolation never collapses
    interp_floor = np.maximum(32.0, global_bgr_p85 * 0.78)
    inlier_floor = np.maximum(32.0, global_bgr_p85 * 0.62)
    pred_clamped = np.clip(pred_flat, interp_floor, 255.0)
    vals_clamped = np.clip(vals_flat, inlier_floor, 255.0)

    bg_grid = np.where(inlier[:, None], vals_clamped, pred_clamped).reshape(grid_y, grid_x, 3).astype(np.float32)
    bg_grid = cv2.GaussianBlur(bg_grid, (3, 3), 0)
    bg_grid = np.maximum(bg_grid, inlier_floor)

    del s_f, s_luma, s_chroma, bright_paper_mask, small

    # 5) Upsample smooth illumination field and perform memory-lean in-place normalization.
    bg = cv2.resize(bg_grid, (w, h), interpolation=cv2.INTER_LINEAR)
    np.maximum(bg, 32.0, out=bg)

    img_f = bgr.astype(np.float32)
    orig_chroma = img_f.max(axis=2) - img_f.min(axis=2)
    np.divide(img_f, bg, out=img_f)
    del bg

    # Hue-preserving highlight guard: for saturated/colored regions (bars, stamps, red pen)
    # whose channel ratio exceeds 1.0, scale uniformly by max_ratio instead of clipping to white.
    max_r = img_f.max(axis=2)
    color_w = np.clip((orig_chroma - 26.0) / 14.0, 0.0, 1.0)
    scale_down = 1.0 + color_w * np.maximum(0.0, max_r - 1.0)
    img_f /= scale_down[:, :, None]
    del max_r, color_w, scale_down, orig_chroma

    np.clip(img_f, 0.0, 1.0, out=img_f)
    img_f *= 255.0

    # Smoothly push bright low-chroma residual paper tint (> 232 luma) to pure white
    # while leaving light gray pencil lines, gray geometry shading, and colored ink intact.
    luma = 0.114 * img_f[:, :, 0] + 0.587 * img_f[:, :, 1] + 0.299 * img_f[:, :, 2]
    n_chroma = img_f.max(axis=2) - img_f.min(axis=2)
    white_t = np.clip((luma - 232.0) / 14.0, 0.0, 1.0)
    chroma_t = np.clip((22.0 - n_chroma) / 8.0, 0.0, 1.0)
    alpha = (white_t * chroma_t)[:, :, None]
    del luma, n_chroma, white_t, chroma_t
    img_f *= 1.0 - alpha
    img_f += 255.0 * alpha
    del alpha
    np.clip(img_f, 0.0, 255.0, out=img_f)
    return img_f.astype(np.uint8)


@app.post('/image/detect-corners')
def detect_corners(body: DetectCornersInput):
    try:
        bgr = _decode_bitmap_for_scan(body.data)
        h, w = bgr.shape[:2]
        corners, confident = _detect_document_corners(bgr)
        return {
            'corners': corners,
            'confident': confident,
            'width': w,
            'height': h,
        }
    except DocumentError as e:
        raise HTTPException(422, str(e)) from e
    except Exception as e:
        raise HTTPException(422, 'cannot detect document corners') from e


@app.post('/image/scan')
def scan_document(body: ScanDocumentInput):
    try:
        bgr = _decode_bitmap_for_scan(body.data)
        if body.rotation_deg == 90:
            bgr = cv2.rotate(bgr, cv2.ROTATE_90_CLOCKWISE)
        elif body.rotation_deg == 180:
            bgr = cv2.rotate(bgr, cv2.ROTATE_180)
        elif body.rotation_deg == 270:
            bgr = cv2.rotate(bgr, cv2.ROTATE_90_COUNTERCLOCKWISE)

        applied_warp = False
        confident = False
        used_corners: list[list[float]] = [list(pt) for pt in DEFAULT_DOCUMENT_CORNERS]

        if body.mode == 'perspective_scan':
            if body.corners is None:
                raise DocumentError('corners are required for perspective_scan mode')
            bgr, used_corners = _warp_perspective_quad(bgr, body.corners, preserve_order=True)
            applied_warp = True
            confident = True
        elif body.mode == 'auto':
            detected_corners, confident = _detect_document_corners(bgr)
            used_corners = detected_corners
            if confident:
                bgr, used_corners = _warp_perspective_quad(bgr, detected_corners)
                applied_warp = True
            elif body.deskew:
                bgr = _deskew_conservative(bgr)
        else:
            # shadow_clean: never crop edges
            if body.deskew:
                bgr = _deskew_conservative(bgr)

        cleaned = _magic_color_shadow_clean(bgr)
        ok, buf = cv2.imencode('.jpg', cleaned, [int(cv2.IMWRITE_JPEG_QUALITY), 92])
        if not ok:
            raise DocumentError('failed to encode scanned JPEG')
        out_h, out_w = cleaned.shape[:2]
        return {
            'data': encode(buf.tobytes()),
            'width': out_w,
            'height': out_h,
            'applied_warp': applied_warp,
            'confident': confident,
            'corners': used_corners,
        }
    except DocumentError as e:
        raise HTTPException(422, str(e)) from e
    except Exception as e:
        raise HTTPException(422, 'cannot scan document image') from e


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


class DiagramRenderInput(BaseModel):
    model_config = ConfigDict(extra='allow')
    spec: dict[str, Any] | None = None
    width: int | None = Field(default=None, ge=160, le=1200)
    height: int | None = Field(default=None, ge=100, le=1200)


@app.post('/diagram/render')
def diagram_render(body: DiagramRenderInput):
    try:
        if body.spec is not None:
            spec = body.spec
        else:
            raw = body.model_dump(exclude={'spec', 'width', 'height'}, exclude_none=True)
            spec = raw
        if len(json.dumps(spec, ensure_ascii=False).encode('utf-8')) > 65_536:
            raise DiagramSpecError('SpecError: diagram spec exceeds 64KB byte budget')
        return compile_diagram_spec(spec, width=body.width, height=body.height)
    except UnsupportedDiagramError as e:
        return JSONResponse(
            {
                'detail': str(e),
                'error_code': 'UNSUPPORTED_DIAGRAM_FALLBACK_IMAGE',
                'fallback': 'original_image',
            },
            status_code=422,
        )
    except DegenerateGeometryError as e:
        return JSONResponse(
            {
                'detail': str(e),
                'error_code': 'DEGENERATE_GEOMETRY',
            },
            status_code=422,
        )
    except DiagramSpecError as e:
        raise HTTPException(422, str(e)) from e
    except Exception as e:
        raise HTTPException(422, 'DiagramError: failed to render diagram spec') from e


class CleanIllustrationCropInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    data: str = Field(min_length=4, max_length=SCAN_IMAGE_BASE64_MAX)
    mode: Literal['default', 'option'] = 'default'
    strip_stray_edges: bool = True


class SplitOptionStripInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    data: str = Field(min_length=4, max_length=SCAN_IMAGE_BASE64_MAX)
    expected_count: int = Field(default=4, ge=2, le=6)


def _find_horizontal_runs(mask_1d: np.ndarray, gap_tol: int) -> list[tuple[int, int]]:
    active = np.flatnonzero(mask_1d)
    if active.size == 0:
        return []
    x0, x1 = int(active[0]), int(active[-1])
    runs: list[tuple[int, int]] = []
    in_run = False
    run_start = 0
    zero_streak = 0
    last_one = 0
    for x in range(x0, x1 + 1):
        if mask_1d[x]:
            if not in_run:
                in_run = True
                run_start = x
            last_one = x
            zero_streak = 0
        elif in_run:
            zero_streak += 1
            if zero_streak > gap_tol:
                runs.append((run_start, last_one))
                in_run = False
    if in_run:
        runs.append((run_start, last_one))
    return runs


def _is_aligned_with_subfigure_columns(
    band_fg: np.ndarray,
    neighbor_fg: np.ndarray | None,
    total_w: int,
) -> bool:
    """Return True when band_fg aligns with 2..4 distinct visual columns in neighbor_fg
    (e.g., 'C. 惊蛰  D. 春分' under a 2x2 figure grid or 'A. 图1 .. D. 图4' under 1x4 icons)."""
    if neighbor_fg is None or neighbor_fg.size == 0:
        return False
    n_col_mask = neighbor_fg.sum(axis=0) > 0
    n_gap_tol = max(4, int(total_w * 0.015))
    raw_cols = _find_horizontal_runs(n_col_mask, n_gap_tol)
    min_col_w = max(12, int(total_w * 0.05))
    n_cols = [(c0, c1) for c0, c1 in raw_cols if (c1 - c0 + 1) >= min_col_w]
    if not (2 <= len(n_cols) <= 4):
        return False

    corridors = [(n_cols[i][1] + 1, n_cols[i + 1][0] - 1) for i in range(len(n_cols) - 1)]
    min_corridor_w = max(10, int(total_w * 0.025))
    if any((e - s + 1) < min_corridor_w for s, e in corridors):
        return False

    # Every inter-column corridor in neighbor_fg must also remain broken by a clear blank gap in band_fg
    b_col_mask = band_fg.sum(axis=0) > 0
    for s, e in corridors:
        cw = e - s + 1
        req_blank = max(6, int(cw * 0.35))
        # Inspect corridor with small horizontal slack so slightly wider labels still align
        slack = min(10, max(2, int(cw * 0.2)))
        lo = max(0, s - slack)
        hi = min(total_w - 1, e + slack)
        max_zero_run = 0
        cur_zero = 0
        for x in range(lo, hi + 1):
            if not b_col_mask[x]:
                cur_zero += 1
                if cur_zero > max_zero_run:
                    max_zero_run = cur_zero
            else:
                cur_zero = 0
        if max_zero_run < req_blank:
            return False

    return True


def _is_stray_text_line_band(
    band_fg: np.ndarray,
    total_w: int,
    *,
    band_chroma: np.ndarray | None = None,
    neighbor_fg: np.ndarray | None = None,
    edge: Literal['top', 'bottom'] = 'top',
    mode: Literal['default', 'option'] = 'default',
) -> bool:
    """Return True if a thin top/bottom band looks like a stray cross-column stem text line,
    while strictly preserving colored motifs, column-aligned option/subfigure labels,
    single-option centered captions (e.g. 'DeepSeek'), chart titles, and X-axis category labels."""
    bh, bw = band_fg.shape[:2]
    if bh < 4 or bw < 24:
        return False

    # 1. Chroma exemption: colored ink (>8% of foreground pixels with chroma > 28) is illustration art, never stem text
    if band_chroma is not None:
        fg_count = int(band_fg.sum())
        if fg_count > 0:
            colored_ratio = float((band_chroma[band_fg] > 28.0).sum()) / float(fg_count)
            if colored_ratio > 0.08:
                return False

    col_counts = band_fg.sum(axis=0)
    active_cols = np.flatnonzero(col_counts > 0)
    if active_cols.size == 0:
        return False
    x0, x1 = int(active_cols[0]), int(active_cols[-1])
    span_w = x1 - x0 + 1
    left_margin = x0
    right_margin = max(0, total_w - 1 - x1)
    span_ratio = float(span_w) / float(max(1, total_w))
    active_ratio = float(active_cols.size) / float(max(1, span_w))
    band_cx = 0.5 * (x0 + x1)

    # Single-option crop protection: protect centered own label underneath icon (e.g. 'DeepSeek'),
    # while stripping cross-width adjacent-question lines and top-left stem tails (e.g. '的是（ ）').
    if mode == 'option' and neighbor_fg is not None:
        n_active = np.flatnonzero(neighbor_fg.sum(axis=0) > 0)
        if n_active.size > 0:
            nx0, nx1 = int(n_active[0]), int(n_active[-1])
            main_w = nx1 - nx0 + 1
            main_cx = 0.5 * (nx0 + nx1)
            # Centered short caption underneath (e.g. 'DeepSeek') or centered title/formula above
            # the option graphic -> preserve even in tight crops as long as it is not truncated at
            # the left/right crop edges (<= 2px) like a cross-column stray sentence.
            if (
                abs(band_cx - main_cx) <= max(18.0, main_w * 0.22)
                and span_w <= max(int(main_w * 1.35), main_w + 36)
                and left_margin > 2
                and right_margin > 2
            ):
                return False
            # Cross-width sentence running straight across edge of a single-option crop -> strip!
            if (
                span_ratio >= 0.72
                and active_ratio >= 0.25
                and (
                    span_w > int(main_w * 1.15)
                    or (left_margin <= max(12, int(total_w * 0.06)) and right_margin <= max(12, int(total_w * 0.06)))
                )
            ):
                return True
            # Top-edge left-flush stem residue (e.g. '的是（ ）') off-center from the main icon -> strip!
            if (
                edge == 'top'
                and span_w >= max(20, int(total_w * 0.16))
                and left_margin <= max(16, int(total_w * 0.10))
                and abs(band_cx - main_cx) >= max(14.0, total_w * 0.12)
                and right_margin >= max(24, int(total_w * 0.30))
            ):
                return True

    # Default multi-option strip: top-edge short left-flush tail like '的是（ ）' above wide multi-column artwork
    if mode == 'default' and edge == 'top' and neighbor_fg is not None:
        n_active = np.flatnonzero(neighbor_fg.sum(axis=0) > 0)
        if n_active.size > 0:
            nx0, nx1 = int(n_active[0]), int(n_active[-1])
            n_span_ratio = float(nx1 - nx0 + 1) / float(max(1, total_w))
            if (
                n_span_ratio >= 0.60
                and left_margin <= max(24, int(total_w * 0.08))
                and right_margin >= max(80, int(total_w * 0.50))
                and span_w >= 20
                and span_ratio <= 0.42
                and not _is_aligned_with_subfigure_columns(band_fg, neighbor_fg, total_w)
            ):
                return True

    if span_w < max(48, int(total_w * 0.45)):
        return False

    # 2. Sub-figure column alignment exemption (2..4 aligned option columns, e.g. 'C. 惊蛰  D. 春分')
    if _is_aligned_with_subfigure_columns(band_fg, neighbor_fg, total_w):
        return False

    # Merge closely spaced horizontal ink runs to count word/label clusters
    col_mask = col_counts > 0
    gap_tol = max(4, min(14, int(round(bh * 0.65))))
    clusters = _find_horizontal_runs(col_mask, gap_tol)
    if not clusters:
        return False

    gaps = [clusters[i + 1][0] - clusters[i][1] - 1 for i in range(len(clusters) - 1)]

    # 3. Sparse multi-column option or axis-tick rows have wide inter-cluster gaps -> preserve!
    if gaps:
        wide_gap_thresh = max(18, int(round(bh * 1.25)))
        wide_gaps = [g for g in gaps if g >= wide_gap_thresh]
        # Axis categories ('1月  2月  3月  4月  5月  6月') or option labels ('A. ... B. ...')
        if len(wide_gaps) >= 2:
            return False
        if len(clusters) <= 4 and max(gaps) >= max(24, int(total_w * 0.10)):
            return False

    total_cluster_w = sum(c1 - c0 + 1 for c0, c1 in clusters)

    # 4. Require clear full-width (>65%) continuous prose OR clearly left-aligned prose line
    # (never strip centered chart titles!)
    is_full_width_prose = (
        span_ratio >= 0.65
        and active_ratio >= 0.34
        and float(total_cluster_w) / float(max(1, total_w)) >= 0.42
    )
    is_left_aligned_prose = (
        span_ratio >= 0.48
        and left_margin <= max(40, int(total_w * 0.14))
        and right_margin >= max(64, int(total_w * 0.22))
        and (left_margin + 12) * 1.8 < right_margin
        and active_ratio >= 0.38
        and float(total_cluster_w) / float(max(1, span_w)) >= 0.60
    )
    return is_full_width_prose or is_left_aligned_prose


def _clean_illustration_crop(
    bgr: np.ndarray,
    *,
    mode: Literal['default', 'option'] = 'default',
    strip_stray_edges: bool = True,
) -> tuple[np.ndarray, bool, bool]:
    """Clean pale paper/watermark background, strip stray top/bottom stem text lines
    without removing A/B/C/D option labels, single-option centered captions, chart titles/axes,
    or colored motifs, and auto-trim excess white borders."""
    h, w = bgr.shape[:2]
    if w < 16 or h < 16:
        return bgr.copy(), False, False

    cleaned = _magic_color_shadow_clean(bgr)
    cleaned_bg = not np.array_equal(cleaned, bgr)

    # Gentle residual watermark lifting: push very light neutral-gray paper tint (>226 luma, low chroma)
    # toward pure white while keeping colored illustrations and dark ink crisp.
    img_f = cleaned.astype(np.float32)
    luma = 0.114 * img_f[:, :, 0] + 0.587 * img_f[:, :, 1] + 0.299 * img_f[:, :, 2]
    chroma = img_f.max(axis=2) - img_f.min(axis=2)
    if float(((luma >= 200.0) & (chroma <= 24.0)).mean()) >= 0.30:
        wm_t = np.clip((luma - 224.0) / 14.0, 0.0, 1.0)
        ch_t = np.clip((18.0 - chroma) / 8.0, 0.0, 1.0)
        alpha = (wm_t * ch_t)[:, :, None]
        if float(alpha.max()) > 0.01:
            img_f = img_f * (1.0 - alpha) + 255.0 * alpha
            cleaned = np.clip(img_f, 0.0, 255.0).astype(np.uint8)
            cleaned_bg = True
            luma = 0.114 * img_f[:, :, 0] + 0.587 * img_f[:, :, 1] + 0.299 * img_f[:, :, 2]
            chroma = img_f.max(axis=2) - img_f.min(axis=2)

    fg = (luma < 240.0) | (chroma > 20.0)
    row_ink = fg.sum(axis=1)
    min_row_ink = max(1, int(w * 0.002))
    active_rows = np.flatnonzero(row_ink >= min_row_ink)
    if active_rows.size == 0:
        return cleaned, False, cleaned_bg

    # Partition foreground into contiguous horizontal bands separated by >= 2 blank rows
    bands: list[tuple[int, int]] = []
    start_y = int(active_rows[0])
    prev_y = start_y
    for ry in active_rows[1:]:
        y_int = int(ry)
        if y_int - prev_y > 2:
            bands.append((start_y, prev_y))
            start_y = y_int
        prev_y = y_int
    bands.append((start_y, prev_y))

    trimmed_edges = False
    if strip_stray_edges and len(bands) >= 2:
        content_h = bands[-1][1] - bands[0][0] + 1
        main_band = max(bands, key=lambda b: b[1] - b[0] + 1)
        main_band_h = main_band[1] - main_band[0] + 1
        max_text_h = min(max(42, int(content_h * 0.18)), max(12, int(main_band_h * 0.36)))
        max_edge_dist = max(40, int(h * 0.16))
        min_gap_px = 10 if mode == 'option' else 16
        min_gap_ratio = 0.65 if mode == 'option' else 0.85

        # Strip up to 2 stray text lines from top edge
        for strip_idx in range(2):
            if len(bands) < 2:
                break
            b0, b1 = bands[0]
            bh = b1 - b0 + 1
            gap = bands[1][0] - b1 - 1
            nb0, nb1 = main_band if mode == 'option' else bands[1]
            # First stripped line must sit near top crop edge; subsequent line sits immediately after it
            edge_ok = (b0 <= max_edge_dist) if strip_idx == 0 else True
            if edge_ok and 4 <= bh <= max_text_h and gap >= max(min_gap_px, int(bh * min_gap_ratio)):
                if _is_stray_text_line_band(
                    fg[b0 : b1 + 1, :],
                    w,
                    band_chroma=chroma[b0 : b1 + 1, :],
                    neighbor_fg=fg[nb0 : nb1 + 1, :],
                    edge='top',
                    mode=mode,
                ):
                    bands.pop(0)
                    trimmed_edges = True
                    continue
            break

        # Strip up to 2 stray text lines from bottom edge
        for strip_idx in range(2):
            if len(bands) < 2:
                break
            b0, b1 = bands[-1]
            bh = b1 - b0 + 1
            gap = b0 - bands[-2][1] - 1
            nb0, nb1 = main_band if mode == 'option' else bands[-2]
            edge_ok = ((h - 1 - b1) <= max_edge_dist) if strip_idx == 0 else True
            if edge_ok and 4 <= bh <= max_text_h and gap >= max(min_gap_px, int(bh * min_gap_ratio)):
                if _is_stray_text_line_band(
                    fg[b0 : b1 + 1, :],
                    w,
                    band_chroma=chroma[b0 : b1 + 1, :],
                    neighbor_fg=fg[nb0 : nb1 + 1, :],
                    edge='bottom',
                    mode=mode,
                ):
                    bands.pop()
                    trimmed_edges = True
                    continue
            break

    top_y = bands[0][0]
    bot_y = bands[-1][1]
    sub_fg = fg[top_y : bot_y + 1, :]
    col_ink = sub_fg.sum(axis=0)
    active_cols = np.flatnonzero(col_ink > 0)
    if active_cols.size == 0:
        return cleaned, trimmed_edges, cleaned_bg

    left_x = int(active_cols[0])
    right_x = int(active_cols[-1])

    box_w = right_x - left_x + 1
    box_h = bot_y - top_y + 1
    pad = max(6, min(14, int(round(min(box_w, box_h) * 0.025))))
    crop_x0 = max(0, left_x - pad)
    crop_y0 = max(0, top_y - pad)
    crop_x1 = min(w, right_x + 1 + pad)
    crop_y1 = min(h, bot_y + 1 + pad)

    if crop_x0 > 0 or crop_y0 > 0 or crop_x1 < w or crop_y1 < h:
        trimmed_edges = True

    out = cleaned[crop_y0:crop_y1, crop_x0:crop_x1].copy()
    return out, trimmed_edges, cleaned_bg


def _split_option_strip(
    bgr: np.ndarray,
    expected_count: int = 4,
) -> list[np.ndarray]:
    """Detect whether a wide horizontal strip cleanly separates into `expected_count`
    independent option graphics (separated by wide whitespace gutters with no continuous
    horizontal axis). Returns cleaned individual option crops or [] if not safely splittable."""
    cleaned, _, _ = _clean_illustration_crop(bgr, mode='default')
    h, w = cleaned.shape[:2]
    if w < expected_count * 40 or h < 24:
        return []
    if float(w) / float(max(1, h)) < max(1.6, expected_count * 0.5):
        return []

    img_f = cleaned.astype(np.float32)
    luma = 0.114 * img_f[:, :, 0] + 0.587 * img_f[:, :, 1] + 0.299 * img_f[:, :, 2]
    chroma = img_f.max(axis=2) - img_f.min(axis=2)
    fg = (luma < 240.0) | (chroma > 20.0)

    col_ink = fg.sum(axis=0)
    active_cols = np.flatnonzero(col_ink > 0)
    if active_cols.size < expected_count * 16:
        return []
    content_x0 = int(active_cols[0])
    content_x1 = int(active_cols[-1])
    content_w = content_x1 - content_x0 + 1

    # Find interior whitespace gutters (columns with 0 foreground pixels)
    gutters: list[tuple[int, int, int]] = []  # (width, start_x, end_x)
    x = content_x0
    while x <= content_x1:
        if col_ink[x] == 0:
            gx0 = x
            while x <= content_x1 and col_ink[x] == 0:
                x += 1
            gx1 = x - 1
            gutters.append((gx1 - gx0 + 1, gx0, gx1))
        else:
            x += 1

    min_gutter_w = max(10, int(round(content_w * 0.022)))
    valid_gutters = [g for g in gutters if g[0] >= min_gutter_w]
    if len(valid_gutters) < expected_count - 1:
        return []

    # Pick (expected_count - 1) interior gutters balancing gutter width and approximate equal-spacing
    # so layouts like "A. [fig1]  B. [fig2]  C. [fig3]  D. [fig4]" don't split between "A." and "[fig1]".
    need_cuts = expected_count - 1
    if len(valid_gutters) == need_cuts:
        chosen = sorted(valid_gutters, key=lambda g: g[1])
    else:
        from itertools import combinations

        slot_w = float(content_w) / float(expected_count)
        ideal_cuts = [content_x0 + slot_w * (k + 1) for k in range(need_cuts)]
        candidates = sorted(
            sorted(valid_gutters, key=lambda g: g[0], reverse=True)[: min(len(valid_gutters), 12)],
            key=lambda g: g[1],
        )
        best_comb = None
        best_score = -1e9
        for comb in combinations(candidates, need_cuts):
            mids = [0.5 * (g[1] + g[2]) for g in comb]
            max_rel_dev = max(abs(mids[k] - ideal_cuts[k]) / slot_w for k in range(need_cuts))
            if max_rel_dev > 0.45:
                continue
            pos_err = sum(abs(mids[k] - ideal_cuts[k]) / slot_w for k in range(need_cuts))
            w_score = sum(min(float(g[0]), content_w * 0.15) for g in comb) / float(max(1, content_w))
            score = w_score - 0.18 * pos_err
            if score > best_score:
                best_score = score
                best_comb = comb
        if best_comb is not None:
            chosen = list(best_comb)
        else:
            chosen = sorted(
                sorted(valid_gutters, key=lambda g: g[0], reverse=True)[:need_cuts],
                key=lambda g: g[1],
            )
    cuts = [content_x0] + [int((g[1] + g[2]) // 2) for g in chosen] + [content_x1 + 1]

    raw_slices: list[tuple[int, int, int]] = []  # (sx0, sx1, ink_count)
    for idx in range(expected_count):
        sx0, sx1 = cuts[idx], cuts[idx + 1]
        sub = fg[:, sx0:sx1]
        sub_cols = np.flatnonzero(sub.sum(axis=0) > 0)
        if sub_cols.size < 12:
            return []
        tight_x0 = sx0 + int(sub_cols[0])
        tight_x1 = sx0 + int(sub_cols[-1]) + 1
        ink = int(sub.sum())
        if ink < 40:
            return []
        raw_slices.append((tight_x0, tight_x1, ink))

    widths = [sx1 - sx0 for sx0, sx1, _ in raw_slices]
    if min(widths) <= 0 or float(max(widths)) / float(min(widths)) > 2.3:
        return []

    results: list[np.ndarray] = []
    for sx0, sx1, _ in raw_slices:
        pad_x = max(6, min(14, int(round((sx1 - sx0) * 0.06))))
        cx0 = max(0, sx0 - pad_x)
        cx1 = min(w, sx1 + pad_x)
        slice_bgr = cleaned[:, cx0:cx1].copy()
        slice_clean, _, _ = _clean_illustration_crop(slice_bgr, mode='option')
        results.append(slice_clean)
    return results


@app.post('/image/clean-illustration-crop')
def clean_illustration_crop(body: CleanIllustrationCropInput):
    try:
        bgr = _decode_bitmap_for_scan(body.data)
        cleaned, trimmed_edges, cleaned_bg = _clean_illustration_crop(
            bgr,
            mode=body.mode,
            strip_stray_edges=body.strip_stray_edges,
        )
        ok, buf = cv2.imencode('.jpg', cleaned, [int(cv2.IMWRITE_JPEG_QUALITY), 93])
        if not ok:
            raise DocumentError('failed to encode cleaned illustration JPEG')
        out_h, out_w = cleaned.shape[:2]
        return {
            'data': encode(buf.tobytes()),
            'width': out_w,
            'height': out_h,
            'trimmed_edges': trimmed_edges,
            'cleaned_background': cleaned_bg,
        }
    except DocumentError as e:
        raise HTTPException(422, str(e)) from e
    except Exception as e:
        raise HTTPException(422, 'cannot clean illustration crop') from e


@app.post('/image/split-option-strip')
def split_option_strip(body: SplitOptionStripInput):
    try:
        bgr = _decode_bitmap_for_scan(body.data)
        slices = _split_option_strip(bgr, expected_count=body.expected_count)
        if not slices:
            return {'splittable': False, 'items': []}
        items = []
        for idx, sl in enumerate(slices):
            ok, buf = cv2.imencode('.jpg', sl, [int(cv2.IMWRITE_JPEG_QUALITY), 93])
            if not ok:
                raise DocumentError('failed to encode option crop JPEG')
            sh, sw = sl.shape[:2]
            items.append({
                'index': idx,
                'data': encode(buf.tobytes()),
                'width': sw,
                'height': sh,
            })
        return {'splittable': True, 'items': items}
    except DocumentError as e:
        raise HTTPException(422, str(e)) from e
    except Exception as e:
        raise HTTPException(422, 'cannot split option strip') from e


app.include_router(create_compute_fs_router(pdf_lock=pdf_lock, open_document_path=open_document_path, clean_illustration_crop=_clean_illustration_crop, run_pdf_thread=_run_pdf_thread))
app.include_router(create_diagram_sandbox_router())
