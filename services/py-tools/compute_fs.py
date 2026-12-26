"""Zero-copy local filesystem & UDS compute operators (/v2/*) for backend-go.

Replaces large Base64 JSON payloads (e.g. 107MB /pdf/render responses) and Node sharp
image operations with strictly sandboxed read-only input (HONGBI_DATA_DIR) and atomic
write output (HONGBI_WORK_DIR) endpoints.
"""

from __future__ import annotations

from io import BytesIO
import math
import os
from pathlib import Path, PurePosixPath
import re
from tempfile import NamedTemporaryFile
from threading import Lock
from typing import Any, Callable, Literal
import xml.etree.ElementTree as ET

import cv2
from fastapi import APIRouter, HTTPException, Request
import numpy as np
from PIL import Image, ImageCms, ImageOps
from pydantic import BaseModel, ConfigDict, Field, field_validator
import pymupdf as pdf

DEFAULT_DATA_DIR = '/app/data'
DEFAULT_WORK_DIR = '/tmp/hongbi-work'
MAX_SLICE_DIM = 16_000
MAX_SLICE_CANVAS_PIXELS = 64_000_000
SLICE_SEPARATOR_PX = 8
SLICE_SEPARATOR_COLOR = (226, 232, 240)
MAX_SVG_INPUT_BYTES = 512_000
MAX_RASTER_INPUT_BYTES = 20 * 1024 * 1024
ALLOWED_RASTER_FORMATS: frozenset[str] = frozenset({'PNG', 'JPEG', 'MPO', 'WEBP', 'HEIF'})
MAX_RENDER_BATCH_PAGES = 50
PDF_RENDER_CHUNK_PAGES = 4

_CTRL_RE = re.compile(r'[\x00-\x1f\x7f]')
_DTD_OR_ENTITY_RE = re.compile(r'<!\s*(?:DOCTYPE|ENTITY)', re.IGNORECASE)
_UNSAFE_SVG_VAL_RE = re.compile(r'javascript\s*:|data\s*:|https?\s*:|file\s*:|url\s*\(', re.IGNORECASE)
_DISALLOWED_SVG_TAGS: frozenset[str] = frozenset(
    {'script', 'style', 'foreignobject', 'image', 'iframe', 'object', 'embed', 'use', 'animate', 'set', 'a'}
)


# ── Sandbox Path & Atomic Write Helpers ──────────────────────────────────────

def get_data_dir() -> Path:
    return Path(os.environ.get('HONGBI_DATA_DIR', '').strip() or DEFAULT_DATA_DIR)


def get_work_dir() -> Path:
    return Path(os.environ.get('HONGBI_WORK_DIR', '').strip() or DEFAULT_WORK_DIR)


def resolve_sandboxed_path(
    root: Path,
    rel_key: str,
    *,
    must_exist: bool = False,
    forbid_symlinks: bool = False,
) -> tuple[Path, str]:
    """Strictly validate that rel_key resolves within root, rejecting traversal/abs/symlink escape."""
    if not isinstance(rel_key, str) or not rel_key.strip():
        raise HTTPException(400, 'invalid path: empty relative key')
    raw = rel_key.strip()
    if _CTRL_RE.search(raw) or '\\' in raw:
        raise HTTPException(400, 'invalid path: illegal characters')
    if raw.startswith('/') or Path(raw).is_absolute():
        raise HTTPException(400, 'invalid path: absolute paths are forbidden')

    parts = raw.split('/')
    if any(p in ('', '.', '..') for p in parts):
        raise HTTPException(400, 'invalid path: directory traversal is forbidden')

    posix_rel = str(PurePosixPath(*parts))
    root_resolved = root.resolve(strict=False)

    # Walk each component to detect symlinks escaping root (or any symlink on write paths)
    cursor = root_resolved
    for part in parts:
        cursor = cursor / part
        if cursor.is_symlink():
            if forbid_symlinks:
                raise HTTPException(403, 'path escapes sandbox: symlink forbidden')
            target_resolved = cursor.resolve(strict=False)
            if not target_resolved.is_relative_to(root_resolved):
                raise HTTPException(403, 'path escapes sandbox root via symlink')

    resolved = (root_resolved / posix_rel).resolve(strict=False)
    if resolved == root_resolved or not resolved.is_relative_to(root_resolved):
        raise HTTPException(403, 'path escapes sandbox root')

    if must_exist:
        if not resolved.exists():
            raise HTTPException(404, 'source file not found')
        if not resolved.is_file():
            raise HTTPException(400, 'source path must be a regular file')

    return resolved, posix_rel


def atomic_write_bytes(work_root: Path, target: Path, data: bytes) -> int:
    """Atomically write bytes via sibling temp file (0644) + os.replace strictly inside work_root."""
    root_resolved = work_root.resolve(strict=False)
    try:
        rel_target = target.relative_to(root_resolved)
    except ValueError:
        try:
            rel_target = target.relative_to(work_root)
        except ValueError as exc:
            raise HTTPException(403, 'output parent escapes work root') from exc
    if not rel_target.parts or any(p in ('', '.', '..') for p in rel_target.parts):
        raise HTTPException(403, 'output parent escapes work root')

    root_resolved.mkdir(parents=True, exist_ok=True)
    cursor = root_resolved
    for part in rel_target.parent.parts:
        cursor = cursor / part
        if cursor.is_symlink():
            raise HTTPException(403, 'output parent escapes work root via symlink')
        if not cursor.exists():
            cursor.mkdir(exist_ok=True)
        elif not cursor.is_dir():
            raise HTTPException(400, 'output parent is not a directory')

    parent_resolved = cursor.resolve(strict=False)
    if not parent_resolved.is_relative_to(root_resolved):
        raise HTTPException(403, 'output parent escapes work root')

    final_target = parent_resolved / rel_target.name
    if final_target.is_symlink():
        raise HTTPException(403, 'refusing to overwrite symlink target')

    tmp_path: str | None = None
    try:
        with NamedTemporaryFile(prefix='.hb-v2-', dir=str(parent_resolved), delete=False) as tmp:
            tmp_path = tmp.name
            tmp.write(data)
            tmp.flush()
            os.fchmod(tmp.fileno(), 0o644)
            os.fsync(tmp.fileno())
        os.replace(tmp_path, final_target)
        tmp_path = None
        return len(data)
    finally:
        if tmp_path is not None:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def detect_mime_from_file(path: Path) -> str:
    """Detect supported document/image MIME type from magic header bytes."""
    with open(path, 'rb') as fh:
        head = fh.read(1024)
    if not head:
        raise ValueError('empty source')
    if b'%PDF-' in head:
        return 'application/pdf'
    if head.startswith(b'\x89PNG\r\n\x1a\n'):
        return 'image/png'
    if head.startswith(b'\xff\xd8\xff'):
        return 'image/jpeg'
    if len(head) >= 12 and head[:4] == b'RIFF' and head[8:12] == b'WEBP':
        return 'image/webp'
    if len(head) >= 12 and head[4:8] == b'ftyp' and head[8:12] in (
        b'heic', b'heix', b'hevc', b'hevx', b'mif1', b'msf1', b'heif',
    ):
        return 'image/heic'
    stripped = head.lstrip()
    if stripped.startswith(b'<svg') or (stripped.startswith(b'<?xml') and b'<svg' in head.lower()):
        return 'image/svg+xml'
    ext = path.suffix.lower()
    if ext == '.svg':
        return 'image/svg+xml'
    if ext == '.pdf':
        return 'application/pdf'
    if ext in ('.jpg', '.jpeg'):
        return 'image/jpeg'
    if ext == '.png':
        return 'image/png'
    if ext == '.webp':
        return 'image/webp'
    if ext in ('.heic', '.heif'):
        return 'image/heic'
    raise ValueError('unsupported or unrecognized source format')


# ── Image Normalization & Safe SVG Rasterization ─────────────────────────────

def _to_srgb_white_bg(src: Image.Image) -> Image.Image:
    """Apply EXIF transpose, CMYK->sRGB conversion, and alpha->white composite."""
    src.seek(0)
    transposed = ImageOps.exif_transpose(src)
    try:
        if transposed.mode == 'CMYK':
            icc = transposed.info.get('icc_profile')
            if icc:
                try:
                    src_prof = ImageCms.ImageCmsProfile(BytesIO(icc))
                    srgb_prof = ImageCms.createProfile('sRGB')
                    rgb = ImageCms.profileToProfile(transposed, src_prof, srgb_prof, outputMode='RGB')
                    if rgb is not None:
                        return rgb
                except Exception:
                    pass
            return transposed.convert('RGB')

        has_alpha = (
            transposed.mode in ('RGBA', 'LA', 'PA')
            or (transposed.mode in ('P', 'RGB', 'L') and 'transparency' in transposed.info)
        )
        if has_alpha:
            rgba = transposed.convert('RGBA')
            try:
                bg = Image.new('RGB', rgba.size, (255, 255, 255))
                bg.paste(rgba, mask=rgba.getchannel('A'))
                return bg
            finally:
                if rgba is not transposed:
                    rgba.close()

        return transposed.convert('RGB')
    finally:
        if transposed is not src:
            transposed.close()


def load_srgb_image(path: Path) -> Image.Image:
    """Load raster image from path with byte-budget, format whitelist, pixel-bomb guard, EXIF fix, and sRGB white bg."""
    st_size = path.stat().st_size
    if st_size <= 0:
        raise ValueError('empty source image')
    if st_size > MAX_RASTER_INPUT_BYTES:
        raise ValueError('source image exceeds 20MB limit')
    with Image.open(path) as src:
        if src.format not in ALLOWED_RASTER_FORMATS:
            raise ValueError(f'unsupported raster image format: {src.format or "unknown"}')
        if src.width * src.height > Image.MAX_IMAGE_PIXELS:
            raise ValueError('image resolution exceeds 65MP limit')
        return _to_srgb_white_bg(src)


def rasterize_svg_bytes(raw_svg: bytes, *, max_edge: int, pdf_lock: Lock) -> Image.Image:
    """Validate and safely rasterize a sanitized SVG into white-background sRGB Image."""
    if not raw_svg or len(raw_svg) > MAX_SVG_INPUT_BYTES:
        raise ValueError('SVG input empty or exceeds 512KB limit')
    try:
        text = raw_svg.decode('utf-8')
    except UnicodeDecodeError as exc:
        raise ValueError('SVG must be valid UTF-8') from exc
    if _DTD_OR_ENTITY_RE.search(text):
        raise ValueError('SVG DTD/ENTITY declarations are forbidden')
    try:
        root = ET.fromstring(text)
    except ET.ParseError as exc:
        raise ValueError('invalid SVG XML document') from exc

    root_tag = root.tag.split('}')[-1].lower()
    if root_tag != 'svg':
        raise ValueError('root element must be <svg>')

    for elem in root.iter():
        tag = elem.tag.split('}')[-1].lower()
        if tag in _DISALLOWED_SVG_TAGS:
            raise ValueError(f'SVG contains disallowed element <{tag}>')
        for attr_k, attr_v in elem.attrib.items():
            attr_name = attr_k.split('}')[-1].lower()
            if attr_name.startswith('on') or attr_name in ('href', 'src'):
                raise ValueError(f'SVG contains disallowed attribute {attr_name}')
            if attr_name == 'xmlns':
                continue
            if _UNSAFE_SVG_VAL_RE.search(attr_v):
                raise ValueError('SVG attribute contains disallowed URI or script reference')

    def _rasterize_locked() -> Image.Image:
        sdoc = None
        pdoc = None
        page = None
        pix = None
        try:
            sdoc = pdf.open(stream=raw_svg, filetype='svg')
            if len(sdoc) < 1:
                raise ValueError('empty SVG document')
            pdf_bytes = sdoc.convert_to_pdf()
            sdoc.close()
            sdoc = None

            pdoc = pdf.open(stream=pdf_bytes, filetype='pdf')
            if len(pdoc) < 1:
                raise ValueError('empty SVG PDF conversion')
            page = pdoc[0]
            w_pt, h_pt = float(page.rect.width), float(page.rect.height)
            if not (math.isfinite(w_pt) and math.isfinite(h_pt)) or min(w_pt, h_pt) <= 0.0 or max(w_pt, h_pt) > 100_000.0:
                raise ValueError('invalid or extreme SVG dimensions')
            longest = max(w_pt, h_pt)
            scale = min(3.0, max(1.0, float(max_edge) / longest))
            if longest * scale > max_edge:
                scale = float(max_edge) / longest
            if min(w_pt, h_pt) * scale < 0.5:
                raise ValueError('SVG aspect ratio is too extreme for rasterization')
            pix = page.get_pixmap(matrix=pdf.Matrix(scale, scale), colorspace=pdf.csRGB, alpha=False)
            if pix.width < 1 or pix.height < 1:
                raise ValueError('SVG rasterized to empty dimensions')
            if pix.width * pix.height > Image.MAX_IMAGE_PIXELS:
                raise ValueError('SVG rasterized resolution exceeds 65MP limit')
            return Image.frombytes('RGB', (pix.width, pix.height), pix.samples)
        finally:
            pix = None
            page = None
            if pdoc is not None:
                try:
                    pdoc.close()
                except Exception:
                    pass
                pdoc = None
            if sdoc is not None:
                try:
                    sdoc.close()
                except Exception:
                    pass
                sdoc = None
            del pix, page, pdoc, sdoc

    with pdf_lock:
        return _rasterize_locked()


# ── Geometry / BBox Helpers for Crop & Slice ─────────────────────────────────

def _validate_bbox(bbox: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
    x1, y1, x2, y2 = bbox
    if not all(math.isfinite(v) for v in (x1, y1, x2, y2)):
        raise ValueError('bbox contains non-finite values')
    if not (0.0 <= x1 < x2 <= 1000.0 and 0.0 <= y1 < y2 <= 1000.0):
        raise ValueError('bbox must satisfy 0 <= x1 < x2 <= 1000 and 0 <= y1 < y2 <= 1000')
    return (float(x1), float(y1), float(x2), float(y2))


def _compute_crop_rect(
    w: int,
    h: int,
    bbox: tuple[float, float, float, float],
    *,
    padding_ratio: float,
    min_pad_px: int = 0,
    min_side: int = 16,
) -> tuple[int, int, int, int]:
    x1, y1, x2, y2 = _validate_bbox(bbox)
    raw_l = math.floor((x1 * w) / 1000.0)
    raw_t = math.floor((y1 * h) / 1000.0)
    raw_r = math.ceil((x2 * w) / 1000.0)
    raw_b = math.ceil((y2 * h) / 1000.0)
    if padding_ratio <= 0.0 and min_pad_px <= 0:
        pad_x, pad_y = 0, 0
    elif min_pad_px > 0:
        pad_x = max(min_pad_px, round(max(1, raw_r - raw_l) * padding_ratio))
        pad_y = max(min_pad_px, round(max(1, raw_b - raw_t) * padding_ratio))
    else:
        pad_x = round(w * padding_ratio)
        pad_y = round(h * padding_ratio)
    left = max(0, min(w - 1, raw_l - pad_x))
    top = max(0, min(h - 1, raw_t - pad_y))
    right = max(left + 1, min(w, raw_r + pad_x))
    bottom = max(top + 1, min(h, raw_b + pad_y))
    if (right - left) < min_side or (bottom - top) < min_side:
        raise ValueError(f'crop area too small ({right - left}x{bottom - top}px)')
    return (left, top, right, bottom)


def _bbox_overlap(
    a: tuple[float, float, float, float],
    b: tuple[float, float, float, float],
) -> tuple[float, float]:
    ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
    ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
    iw, ih = max(0.0, ix2 - ix1), max(0.0, iy2 - iy1)
    inter = iw * ih
    if inter <= 0.0:
        return 0.0, 0.0
    area_a = max(1.0, (a[2] - a[0]) * (a[3] - a[1]))
    area_b = max(1.0, (b[2] - b[0]) * (b[3] - b[1]))
    union = area_a + area_b - inter
    return (inter / union if union > 0.0 else 0.0), (inter / min(area_a, area_b))


# ── Pydantic Request Models ──────────────────────────────────────────────────

class PdfInfoFileInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    source_key: str = Field(min_length=1, max_length=512)
    mime: Literal['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/heic'] | None = None


class PdfRenderToDirInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    source_key: str = Field(min_length=1, max_length=512)
    output_dir: str | None = Field(default=None, min_length=1, max_length=512)
    output_rel_dir: str | None = Field(default=None, min_length=1, max_length=512)
    mime: Literal['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/heic'] | None = None
    start_page: int | None = Field(default=None, ge=1, le=200)
    end_page: int | None = Field(default=None, ge=1, le=200)


class AnswerSliceRegion(BaseModel):
    model_config = ConfigDict(extra='forbid')
    source_key: str = Field(min_length=1, max_length=512)
    source_root: Literal['data', 'work'] | None = None
    bbox: tuple[float, float, float, float]
    kind: Literal['work', 'annotated_figure'] = 'work'

    @field_validator('bbox')
    @classmethod
    def check_bbox(cls, v: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
        return _validate_bbox(v)


class CropSliceInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    operation: Literal['figure_crop', 'answer_slice', 'crop_and_zoom', 'transcode_for_latex'] = 'figure_crop'
    source_key: str | None = Field(default=None, min_length=1, max_length=512)
    source_root: Literal['data', 'work'] = 'data'
    output_rel_key: str = Field(min_length=1, max_length=512)

    # figure_crop & crop_and_zoom
    bbox: tuple[float, float, float, float] | None = None
    mode: Literal['stem', 'option', 'raw'] = 'stem'
    padding_ratio: float | None = Field(default=None, ge=0.0, le=0.25)
    min_pad_px: int | None = Field(default=None, ge=0, le=200)
    clean_background: bool = True
    strip_stray_edges: bool = True
    max_edge: int | None = Field(default=None, ge=64, le=4096)

    # answer_slice
    regions: list[AnswerSliceRegion] | None = Field(default=None, max_length=12)
    max_width: int = Field(default=1400, ge=64, le=4096)
    max_regions: int = Field(default=8, ge=1, le=12)

    # crop_and_zoom
    scale: float = Field(default=2.0, ge=1.0, le=3.0)

    # transcode_for_latex & output encoding
    svg_text: str | None = Field(default=None, max_length=MAX_SVG_INPUT_BYTES)
    output_format: Literal['jpeg', 'png', 'webp'] | None = None
    quality: int | None = Field(default=None, ge=40, le=100)


# ── Router Factory ───────────────────────────────────────────────────────────

def create_compute_fs_router(
    *,
    pdf_lock: Lock,
    open_document_path: Callable[..., Any],
    clean_illustration_crop: Callable[..., tuple[np.ndarray, bool, bool]],
    run_pdf_thread: Callable[..., Any],
) -> APIRouter:
    router = APIRouter(prefix='/v2', tags=['compute-fs-v2'])

    def _resolve_input_root(root_name: Literal['data', 'work']) -> Path:
        return get_data_dir() if root_name == 'data' else get_work_dir()

    @router.post('/pdf/info-file')
    async def v2_pdf_info_file(request: Request, body: PdfInfoFileInput):
        src_path, _ = resolve_sandboxed_path(get_data_dir(), body.source_key, must_exist=True)
        try:
            mime = body.mime or detect_mime_from_file(src_path)
        except FileNotFoundError as exc:
            raise HTTPException(404, 'source file not found') from exc
        except OSError as exc:
            raise HTTPException(422, 'cannot read source file') from exc
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        if mime == 'image/svg+xml':
            raise HTTPException(422, 'unsupported mime type')

        def _run_locked() -> dict[str, int]:
            doc = None
            try:
                with open_document_path(str(src_path), mime) as doc:
                    n = len(doc)
                    return {'pages': n, 'page_count': n}
            finally:
                doc = None
                del doc

        def _run() -> dict[str, int]:
            with pdf_lock:
                return _run_locked()

        try:
            return await run_pdf_thread(request, _run)
        except HTTPException:
            raise
        except FileNotFoundError as exc:
            raise HTTPException(404, 'source file not found') from exc
        except OSError as exc:
            raise HTTPException(422, 'cannot read source file') from exc
        except Image.DecompressionBombError as exc:
            raise HTTPException(422, 'image resolution exceeds 65MP limit') from exc
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        except Exception as exc:
            raise HTTPException(422, 'cannot open source file') from exc

    @router.post('/pdf/render-to-dir')
    async def v2_pdf_render_to_dir(request: Request, body: PdfRenderToDirInput):
        raw_out_dir = body.output_dir or body.output_rel_dir
        if not raw_out_dir:
            raise HTTPException(422, 'output_dir is required')

        src_path, _ = resolve_sandboxed_path(get_data_dir(), body.source_key, must_exist=True)
        work_root = get_work_dir()
        out_dir_path, clean_out_dir = resolve_sandboxed_path(work_root, raw_out_dir, must_exist=False, forbid_symlinks=True)

        try:
            mime = body.mime or detect_mime_from_file(src_path)
        except FileNotFoundError as exc:
            raise HTTPException(404, 'source file not found') from exc
        except OSError as exc:
            raise HTTPException(422, 'cannot read source file') from exc
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        if mime == 'image/svg+xml':
            raise HTTPException(422, 'unsupported mime type')

        def _render_chunk_locked(
            chunk_start: int | None,
            chunk_end: int | None,
        ) -> tuple[int, int, int, list[tuple[dict[str, Any], str, bytes, str, bytes]]]:
            doc = None
            p = None
            full_pix = None
            prev_pix = None
            try:
                with open_document_path(str(src_path), mime) as doc:
                    total_pages = len(doc)
                    start = body.start_page if body.start_page is not None else 1
                    end = body.end_page if body.end_page is not None else total_pages
                    if start > total_pages or start > end:
                        raise ValueError('invalid page range')
                    end = min(end, total_pages)
                    if (end - start + 1) > MAX_RENDER_BATCH_PAGES:
                        raise ValueError(f'page batch exceeds limit of {MAX_RENDER_BATCH_PAGES} pages')

                    c_start = start if chunk_start is None else chunk_start
                    c_end = min(end, c_start + PDF_RENDER_CHUNK_PAGES - 1) if chunk_end is None else min(end, chunk_end)
                    rendered: list[tuple[dict[str, Any], str, bytes, str, bytes]] = []
                    for page_no in range(c_start, c_end + 1):
                        p = doc[page_no - 1]
                        longest = max(p.rect.width, p.rect.height)
                        if longest <= 0:
                            raise ValueError('invalid page rectangle')
                        if mime == 'application/pdf':
                            full_factor = 2400.0 / longest
                            prev_factor = 1600.0 / longest
                        else:
                            full_factor = min(1.0, 2400.0 / longest)
                            prev_factor = min(1.0, 1600.0 / longest)
                        full_pix = p.get_pixmap(matrix=pdf.Matrix(full_factor, full_factor), colorspace=pdf.csRGB, alpha=False)
                        prev_pix = p.get_pixmap(matrix=pdf.Matrix(prev_factor, prev_factor), colorspace=pdf.csRGB, alpha=False)
                        full_bytes = full_pix.tobytes('jpeg', jpg_quality=87)
                        prev_bytes = prev_pix.tobytes('jpeg', jpg_quality=78)
                        full_w, full_h = full_pix.width, full_pix.height
                        rot = p.rotation
                        mat = list(p.rotation_matrix * pdf.Matrix(full_factor, full_factor))
                        # Release SWIG C++ wrappers eagerly inside pdf_lock before next page
                        full_pix = None
                        prev_pix = None
                        p = None

                        full_name = f'page-{page_no:04d}-full.jpg'
                        prev_name = f'page-{page_no:04d}-preview.jpg'
                        meta = {
                            'page': page_no,
                            'width_px': full_w,
                            'height_px': full_h,
                            'rotation_deg': rot,
                            'pdf_matrix': mat,
                            'full_rel_path': f'{clean_out_dir}/{full_name}',
                            'preview_rel_path': f'{clean_out_dir}/{prev_name}',
                        }
                        rendered.append((meta, full_name, full_bytes, prev_name, prev_bytes))
                    return total_pages, c_end, end, rendered
            finally:
                full_pix = None
                prev_pix = None
                p = None
                doc = None
                del full_pix, prev_pix, p, doc

        def _run() -> dict[str, Any]:
            pages_meta: list[dict[str, Any]] = []
            with pdf_lock:
                total_pages, last_done, overall_end, batch = _render_chunk_locked(None, None)
            # Perform all atomic_write_bytes (including os.fsync) completely OUTSIDE pdf_lock
            for meta, full_name, full_bytes, prev_name, prev_bytes in batch:
                atomic_write_bytes(work_root, out_dir_path / full_name, full_bytes)
                atomic_write_bytes(work_root, out_dir_path / prev_name, prev_bytes)
                pages_meta.append(meta)

            cur = last_done + 1
            while cur <= overall_end:
                c_end = min(overall_end, cur + PDF_RENDER_CHUNK_PAGES - 1)
                with pdf_lock:
                    _, last_done, _, batch = _render_chunk_locked(cur, c_end)
                for meta, full_name, full_bytes, prev_name, prev_bytes in batch:
                    atomic_write_bytes(work_root, out_dir_path / full_name, full_bytes)
                    atomic_write_bytes(work_root, out_dir_path / prev_name, prev_bytes)
                    pages_meta.append(meta)
                cur = last_done + 1

            return {'page_count': total_pages, 'pages': pages_meta}

        try:
            return await run_pdf_thread(request, _run)
        except HTTPException:
            raise
        except FileNotFoundError as exc:
            raise HTTPException(404, 'source file not found') from exc
        except OSError as exc:
            raise HTTPException(422, 'cannot read or write file') from exc
        except Image.DecompressionBombError as exc:
            raise HTTPException(422, 'image resolution exceeds 65MP limit') from exc
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        except Exception as exc:
            raise HTTPException(422, 'cannot render source file to directory') from exc

    def _save_image_bytes(img: Image.Image, fmt_name: Literal['jpeg', 'png', 'webp'], quality: int) -> tuple[bytes, str]:
        buf = BytesIO()
        if fmt_name == 'png':
            img.save(buf, format='PNG', optimize=True)
            return buf.getvalue(), 'image/png'
        if fmt_name == 'webp':
            img.save(buf, format='WEBP', quality=quality, method=4)
            return buf.getvalue(), 'image/webp'
        img.save(buf, format='JPEG', quality=quality, optimize=True)
        return buf.getvalue(), 'image/jpeg'

    def _op_figure_crop(body: CropSliceInput, work_root: Path, out_path: Path, out_rel: str) -> dict[str, Any]:
        if not body.source_key or body.bbox is None:
            raise HTTPException(422, 'figure_crop requires source_key and bbox')
        src_path, _ = resolve_sandboxed_path(_resolve_input_root(body.source_root), body.source_key, must_exist=True)
        img = load_srgb_image(src_path)
        try:
            pad_ratio = 0.02 if body.padding_ratio is None else body.padding_ratio
            rect = _compute_crop_rect(img.width, img.height, body.bbox, padding_ratio=pad_ratio, min_side=16)
            cropped = img.crop(rect)
        finally:
            img.close()

        trimmed_edges = False
        cleaned_bg = False
        eff_max_edge = 1280 if body.max_edge is None else body.max_edge
        try:
            if max(cropped.width, cropped.height) > eff_max_edge:
                cropped.thumbnail((eff_max_edge, eff_max_edge), Image.Resampling.LANCZOS)

            if body.mode in ('stem', 'option') and body.clean_background:
                bgr = cv2.cvtColor(np.asarray(cropped, dtype=np.uint8), cv2.COLOR_RGB2BGR)
                clean_mode: Literal['default', 'option'] = 'option' if body.mode == 'option' else 'default'
                cleaned_bgr, trimmed_edges, cleaned_bg = clean_illustration_crop(
                    bgr,
                    mode=clean_mode,
                    strip_stray_edges=body.strip_stray_edges,
                )
                rgb_out = cv2.cvtColor(cleaned_bgr, cv2.COLOR_BGR2RGB)
                cropped.close()
                cropped = Image.fromarray(rgb_out, mode='RGB')

            out_fmt = body.output_format or 'jpeg'
            quality = body.quality or 90
            raw_bytes, mime = _save_image_bytes(cropped, out_fmt, quality)
            written = atomic_write_bytes(work_root, out_path, raw_bytes)
            return {
                'operation': 'figure_crop',
                'output_rel_path': out_rel,
                'width': cropped.width,
                'height': cropped.height,
                'mime': mime,
                'bytes': written,
                'trimmed_edges': trimmed_edges,
                'cleaned_background': cleaned_bg,
            }
        finally:
            cropped.close()

    def _op_answer_slice(body: CropSliceInput, work_root: Path, out_path: Path, out_rel: str) -> dict[str, Any]:
        if not body.regions:
            raise HTTPException(422, 'answer_slice requires non-empty regions list')

        # Merge high-overlap regions on the same source image
        merged: list[tuple[Literal['data', 'work'], str, tuple[float, float, float, float], str]] = []
        coverage: list[list[int]] = []
        for index, reg in enumerate(body.regions):
            covered = [index]
            r_root: Literal['data', 'work'] = reg.source_root or body.source_root
            cur_box = reg.bbox
            cur_kind = reg.kind
            changed = True
            while changed:
                changed = False
                for i, (m_root, m_key, m_box, m_kind) in enumerate(merged):
                    if m_root == r_root and m_key == reg.source_key:
                        iou, min_ov = _bbox_overlap(m_box, cur_box)
                        if iou >= 0.35 or min_ov >= 0.55:
                            cur_box = (
                                min(m_box[0], cur_box[0]),
                                min(m_box[1], cur_box[1]),
                                max(m_box[2], cur_box[2]),
                                max(m_box[3], cur_box[3]),
                            )
                            cur_kind = 'annotated_figure' if 'annotated_figure' in (m_kind, cur_kind) else 'work'
                            covered.extend(coverage.pop(i))
                            merged.pop(i)
                            changed = True
                            break
            merged.append((r_root, reg.source_key, cur_box, cur_kind))
            coverage.append(sorted(covered))

        # Reserve every annotated panel, even when that exceeds a display limit.
        # Keep source order among retained panels and report every input index.
        priority = [i for i, item in enumerate(merged) if item[3] == 'annotated_figure']
        work = [i for i, item in enumerate(merged) if item[3] == 'work']
        selected = sorted(priority + work[:max(0, body.max_regions - len(priority))],
                          key=lambda i: coverage[i][0])
        effective = [merged[i] for i in selected]
        omitted = sorted(index for i in set(range(len(merged))) - set(selected) for index in coverage[i])

        pad_ratio = 0.055 if body.padding_ratio is None else body.padding_ratio
        min_pad = 18 if body.min_pad_px is None else body.min_pad_px
        max_w = min(body.max_width, MAX_SLICE_DIM)

        # Group by source image so at most ONE full-resolution source page lives in RAM at once
        grouped: dict[tuple[Literal['data', 'work'], str], list[tuple[int, tuple[float, float, float, float]]]] = {}
        for orig_idx, (r_root, s_key, box, _) in enumerate(effective):
            grouped.setdefault((r_root, s_key), []).append((orig_idx, box))

        ordered_pieces: list[Image.Image | None] = [None] * len(effective)
        pieces: list[Image.Image] = []
        try:
            for (r_root, s_key), items in grouped.items():
                src_path, _ = resolve_sandboxed_path(_resolve_input_root(r_root), s_key, must_exist=True)
                page_img = load_srgb_image(src_path)
                try:
                    for orig_idx, box in items:
                        rect = _compute_crop_rect(
                            page_img.width,
                            page_img.height,
                            box,
                            padding_ratio=pad_ratio,
                            min_pad_px=min_pad,
                            min_side=16,
                        )
                        piece = page_img.crop(rect)
                        if piece.width > max_w or piece.height > MAX_SLICE_DIM:
                            piece.thumbnail((max_w, MAX_SLICE_DIM), Image.Resampling.LANCZOS)
                        ordered_pieces[orig_idx] = piece
                finally:
                    page_img.close()

            pieces = [p for p in ordered_pieces if p is not None]
            ordered_pieces.clear()

            if not pieces:
                raise HTTPException(422, 'no valid answer slice regions produced')

            sep_total = SLICE_SEPARATOR_PX * (len(pieces) - 1)
            raw_total_h = sum(p.height for p in pieces)
            if raw_total_h + sep_total > MAX_SLICE_DIM:
                avail_h = max(len(pieces), MAX_SLICE_DIM - sep_total)
                ratio = float(avail_h) / float(raw_total_h)
                scaled_pieces: list[Image.Image] = []
                for p in pieces:
                    nw = max(1, min(max_w, int(math.floor(p.width * ratio))))
                    nh = max(1, int(math.floor(p.height * ratio)))
                    scaled = p.resize((nw, nh), Image.Resampling.LANCZOS)
                    p.close()
                    scaled_pieces.append(scaled)
                pieces = scaled_pieces

            final_w = min(max_w, MAX_SLICE_DIM, max(p.width for p in pieces))
            final_h = min(MAX_SLICE_DIM, sum(p.height for p in pieces) + SLICE_SEPARATOR_PX * (len(pieces) - 1))

            pixel_budget = min(MAX_SLICE_CANVAS_PIXELS, int(Image.MAX_IMAGE_PIXELS))
            if final_w * final_h > pixel_budget:
                scale_down = math.sqrt(float(pixel_budget) / float(final_w * final_h)) * 0.995
                scaled_pieces = []
                for p in pieces:
                    nw = max(1, int(math.floor(p.width * scale_down)))
                    nh = max(1, int(math.floor(p.height * scale_down)))
                    scaled = p.resize((nw, nh), Image.Resampling.LANCZOS)
                    p.close()
                    scaled_pieces.append(scaled)
                pieces = scaled_pieces
                final_w = max(1, min(max_w, MAX_SLICE_DIM, max(p.width for p in pieces)))
                max_h_for_w = max(1, pixel_budget // final_w)
                final_h = min(
                    MAX_SLICE_DIM,
                    max_h_for_w,
                    sum(p.height for p in pieces) + SLICE_SEPARATOR_PX * (len(pieces) - 1),
                )

            if len(pieces) == 1:
                canvas = pieces[0]
            else:
                canvas = Image.new('RGB', (final_w, final_h), (255, 255, 255))
                y_off = 0
                for idx, p in enumerate(pieces):
                    if y_off >= final_h:
                        break
                    canvas.paste(p, (0, y_off))
                    y_off += p.height
                    if idx < len(pieces) - 1 and y_off < final_h:
                        sep_h = min(SLICE_SEPARATOR_PX, final_h - y_off)
                        sep_img = Image.new('RGB', (final_w, sep_h), SLICE_SEPARATOR_COLOR)
                        canvas.paste(sep_img, (0, y_off))
                        sep_img.close()
                        y_off += sep_h

            try:
                quality = body.quality or 80
                out_fmt = body.output_format or 'webp'
                raw_bytes, mime = _save_image_bytes(canvas, out_fmt, quality)
                written = atomic_write_bytes(work_root, out_path, raw_bytes)
                return {
                    'operation': 'answer_slice',
                    'output_rel_path': out_rel,
                    'width': canvas.width,
                    'height': canvas.height,
                    'mime': mime,
                    'bytes': written,
                    'region_count': len(pieces),
                    'coverage': [coverage[i] for i in selected],
                    'omitted_indices': omitted,
                }
            finally:
                if len(pieces) > 1:
                    canvas.close()
        finally:
            for p in ordered_pieces:
                if p is not None:
                    p.close()
            for p in pieces:
                p.close()

    def _op_crop_and_zoom(body: CropSliceInput, work_root: Path, out_path: Path, out_rel: str) -> dict[str, Any]:
        if not body.source_key or body.bbox is None:
            raise HTTPException(422, 'crop_and_zoom requires source_key and bbox')
        src_path, _ = resolve_sandboxed_path(_resolve_input_root(body.source_root), body.source_key, must_exist=True)
        img = load_srgb_image(src_path)
        try:
            rect = _compute_crop_rect(img.width, img.height, body.bbox, padding_ratio=0.0, min_side=1)
            cropped = img.crop(rect)
        finally:
            img.close()

        try:
            scale = float(body.scale)
            cw, ch = cropped.width, cropped.height
            # Honor scale in [1..3]: zoom small details by scale and raise ceiling proportionally up to 2400px
            target_w = max(1, int(round(cw * scale)))
            target_h = max(1, int(round(ch * scale)))
            max_allowed = min(2400, max(640, int(round(800.0 * scale))))
            longest = max(target_w, target_h)
            if longest > max_allowed:
                fit = float(max_allowed) / float(longest)
                target_w = max(1, int(round(target_w * fit)))
                target_h = max(1, int(round(target_h * fit)))
            if (target_w, target_h) != (cw, ch):
                resized = cropped.resize((target_w, target_h), Image.Resampling.LANCZOS)
                cropped.close()
                cropped = resized

            out_fmt = body.output_format or 'jpeg'
            quality = body.quality or 84
            raw_bytes, mime = _save_image_bytes(cropped, out_fmt, quality)
            written = atomic_write_bytes(work_root, out_path, raw_bytes)
            return {
                'operation': 'crop_and_zoom',
                'output_rel_path': out_rel,
                'width': cropped.width,
                'height': cropped.height,
                'scale_applied': scale,
                'mime': mime,
                'bytes': written,
            }
        finally:
            cropped.close()

    def _op_transcode_for_latex(body: CropSliceInput, work_root: Path, out_path: Path, out_rel: str) -> dict[str, Any]:
        max_edge = min(2400, max(64, 2400 if body.max_edge is None else body.max_edge))
        img: Image.Image | None = None
        if body.svg_text is not None:
            img = rasterize_svg_bytes(body.svg_text.encode('utf-8'), max_edge=max_edge, pdf_lock=pdf_lock)
        else:
            if not body.source_key:
                raise HTTPException(422, 'transcode_for_latex requires source_key or svg_text')
            src_path, _ = resolve_sandboxed_path(_resolve_input_root(body.source_root), body.source_key, must_exist=True)
            mime_detected = detect_mime_from_file(src_path)
            if mime_detected == 'image/svg+xml':
                svg_size = src_path.stat().st_size
                if svg_size <= 0 or svg_size > MAX_SVG_INPUT_BYTES:
                    raise ValueError('SVG input empty or exceeds 512KB limit')
                raw_svg = src_path.read_bytes()
                img = rasterize_svg_bytes(raw_svg, max_edge=max_edge, pdf_lock=pdf_lock)
            else:
                img = load_srgb_image(src_path)
                if max(img.width, img.height) > max_edge:
                    img.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)

        try:
            out_fmt = body.output_format if body.output_format in ('png', 'jpeg') else 'png'
            quality = body.quality or 90
            raw_bytes, mime = _save_image_bytes(img, out_fmt, quality)
            written = atomic_write_bytes(work_root, out_path, raw_bytes)
            return {
                'operation': 'transcode_for_latex',
                'output_rel_path': out_rel,
                'width': img.width,
                'height': img.height,
                'mime': mime,
                'bytes': written,
            }
        finally:
            img.close()

    @router.post('/image/crop-slice')
    def v2_image_crop_slice(body: CropSliceInput):
        work_root = get_work_dir()
        out_path, out_rel = resolve_sandboxed_path(work_root, body.output_rel_key, must_exist=False, forbid_symlinks=True)
        try:
            if body.operation == 'figure_crop':
                return _op_figure_crop(body, work_root, out_path, out_rel)
            if body.operation == 'answer_slice':
                return _op_answer_slice(body, work_root, out_path, out_rel)
            if body.operation == 'crop_and_zoom':
                return _op_crop_and_zoom(body, work_root, out_path, out_rel)
            return _op_transcode_for_latex(body, work_root, out_path, out_rel)
        except HTTPException:
            raise
        except FileNotFoundError as exc:
            raise HTTPException(404, 'source file not found') from exc
        except OSError as exc:
            raise HTTPException(422, 'cannot read or write file') from exc
        except Image.DecompressionBombError as exc:
            raise HTTPException(422, 'image resolution exceeds 65MP limit') from exc
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        except Exception as exc:
            raise HTTPException(422, f'cannot process {body.operation}') from exc

    return router
