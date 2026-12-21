"""Tests for zero-copy /v2/* filesystem compute operators, sandbox security, UDS & concurrency budgets."""

from __future__ import annotations

import asyncio
from io import BytesIO
import os
from pathlib import Path
import socket
from threading import Event

import cv2
from fastapi.testclient import TestClient
import httpx
import numpy as np
from PIL import Image
import pymupdf as pdf
import pytest

import app as app_module
from app import app
from server import _cleanup_uds_path, build_servers

client = TestClient(app)


@pytest.fixture
def fs_roots(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Path, Path]:
    data_dir = tmp_path / 'data'
    work_dir = tmp_path / 'work'
    data_dir.mkdir()
    work_dir.mkdir()
    monkeypatch.setenv('HONGBI_DATA_DIR', str(data_dir))
    monkeypatch.setenv('HONGBI_WORK_DIR', str(work_dir))
    return data_dir, work_dir


def _make_sample_pdf(path: Path, pages: int = 3) -> None:
    with pdf.open() as doc:
        for i in range(pages):
            p = doc.new_page(width=400, height=560)
            p.insert_text((48, 80), f'Exam Page {i + 1}')
        doc.save(str(path))


def _make_exif_rotated_jpeg(path: Path) -> None:
    # Landscape 320x160 with top half red and bottom half blue; EXIF Orientation=6 (90 deg CW -> 160x320)
    im = Image.new('RGB', (320, 160), (20, 40, 220))
    for x in range(320):
        for y in range(80):
            im.putpixel((x, y), (235, 25, 25))
    exif = Image.Exif()
    exif[0x0112] = 6
    im.save(path, format='JPEG', quality=95, exif=exif.tobytes())


# ── Path Sandbox Security Tests ──────────────────────────────────────────────

def test_v2_path_sandbox_rejects_traversal_absolute_and_symlink_escape(fs_roots: tuple[Path, Path], tmp_path: Path):
    data_dir, work_dir = fs_roots
    secret = tmp_path / 'outside_secret.pdf'
    _make_sample_pdf(secret, pages=1)
    (data_dir / 'escape_link.pdf').symlink_to(secret)
    (work_dir / 'escape_out').symlink_to(tmp_path)

    # Traversal & absolute path -> 400
    for bad_key in ('../outside_secret.pdf', 'a/../../etc/passwd', '/etc/passwd', 'a\\b.pdf', 'a//b.pdf'):
        r = client.post('/v2/pdf/info-file', json={'source_key': bad_key})
        assert r.status_code == 400, (bad_key, r.status_code, r.text)

    # Symlink escaping HONGBI_DATA_DIR -> 403
    r_sym = client.post('/v2/pdf/info-file', json={'source_key': 'escape_link.pdf'})
    assert r_sym.status_code == 403

    # Valid source but escaping output_dir -> 400 / 403
    valid_pdf = data_dir / 'ok.pdf'
    _make_sample_pdf(valid_pdf, pages=1)
    assert client.post('/v2/pdf/render-to-dir', json={'source_key': 'ok.pdf', 'output_dir': '../pwn'}).status_code == 400
    assert client.post('/v2/pdf/render-to-dir', json={'source_key': 'ok.pdf', 'output_dir': '/tmp/pwn'}).status_code == 400
    assert client.post('/v2/pdf/render-to-dir', json={'source_key': 'ok.pdf', 'output_dir': 'escape_out/sub'}).status_code == 403

    # Missing file -> 404
    assert client.post('/v2/pdf/info-file', json={'source_key': 'nonexistent.pdf'}).status_code == 404


# ── /v2/pdf/info-file & /v2/pdf/render-to-dir ────────────────────────────────

def test_v2_pdf_info_file_and_render_to_dir_zero_base64(fs_roots: tuple[Path, Path]):
    data_dir, work_dir = fs_roots
    sub = data_dir / 'papers'
    sub.mkdir()
    _make_sample_pdf(sub / 'math_exam.pdf', pages=4)

    info = client.post('/v2/pdf/info-file', json={'source_key': 'papers/math_exam.pdf'})
    assert info.status_code == 200, info.text
    assert info.json()['pages'] == 4
    assert info.json()['page_count'] == 4

    ren = client.post(
        '/v2/pdf/render-to-dir',
        json={'source_key': 'papers/math_exam.pdf', 'output_dir': 'rendered/paper-1', 'start_page': 2, 'end_page': 3},
    )
    assert ren.status_code == 200, ren.text
    # Response MUST be tiny metadata JSON (no Base64 blobs!)
    assert len(ren.content) < 2048
    body = ren.json()
    assert body['page_count'] == 4
    assert len(body['pages']) == 2
    assert [p['page'] for p in body['pages']] == [2, 3]

    for p_meta in body['pages']:
        assert p_meta['height_px'] == 2400
        assert p_meta['rotation_deg'] == 0
        assert len(p_meta['pdf_matrix']) == 6
        full_file = work_dir / p_meta['full_rel_path']
        prev_file = work_dir / p_meta['preview_rel_path']
        assert full_file.is_file() and prev_file.is_file()
        with Image.open(full_file) as im_f:
            assert im_f.format == 'JPEG' and max(im_f.size) == 2400
        with Image.open(prev_file) as im_p:
            assert im_p.format == 'JPEG' and max(im_p.size) == 1600


# ── /v2/image/crop-slice: figure_crop, answer_slice, crop_and_zoom, transcode ─

def test_v2_crop_slice_figure_crop_exif_cmyk_rgba_and_modes(fs_roots: tuple[Path, Path]):
    data_dir, work_dir = fs_roots

    # 1. EXIF Orientation=6 JPEG: after transpose, image is 160x320 with RED on the RIGHT half
    _make_exif_rotated_jpeg(data_dir / 'rotated.jpg')
    r_raw = client.post(
        '/v2/image/crop-slice',
        json={
            'operation': 'figure_crop',
            'source_key': 'rotated.jpg',
            'bbox': [500, 100, 950, 900],
            'mode': 'raw',
            'padding_ratio': 0.0,
            'output_rel_key': 'crops/rot_right.jpg',
        },
    )
    assert r_raw.status_code == 200, r_raw.text
    meta = r_raw.json()
    assert meta['width'] == 72 and meta['height'] == 256
    with Image.open(work_dir / meta['output_rel_path']) as out_im:
        assert out_im.mode == 'RGB'
        # Right half after 90 CW rotation is red!
        px = out_im.getpixel((36, 128))
        assert px[0] > 200 and px[2] < 60

    # 2. CMYK JPEG -> clean sRGB white-safe crop
    cmyk_im = Image.new('CMYK', (200, 200), (0, 200, 200, 0))
    cmyk_im.save(data_dir / 'cmyk.jpg', format='JPEG')
    r_cmyk = client.post(
        '/v2/image/crop-slice',
        json={
            'operation': 'figure_crop',
            'source_key': 'cmyk.jpg',
            'bbox': [100, 100, 900, 900],
            'mode': 'raw',
            'output_rel_key': 'crops/cmyk_srgb.jpg',
        },
    )
    assert r_cmyk.status_code == 200, r_cmyk.text
    with Image.open(work_dir / 'crops/cmyk_srgb.jpg') as srgb_im:
        assert srgb_im.mode == 'RGB'

    # 3. Stem mode cleans stray top text line + off-white background
    w, h = 400, 240
    stem_img = np.full((h, w, 3), (238, 240, 244), dtype=np.uint8)
    for cx in range(30, 360, 18):
        cv2.rectangle(stem_img, (cx, 12), (cx + 12, 26), (30, 30, 30), -1)
    cv2.circle(stem_img, (200, 130), 55, (40, 100, 190), 4)
    Image.fromarray(cv2.cvtColor(stem_img, cv2.COLOR_BGR2RGB)).save(data_dir / 'stem.png', format='PNG')
    r_stem = client.post(
        '/v2/image/crop-slice',
        json={
            'operation': 'figure_crop',
            'source_key': 'stem.png',
            'bbox': [0, 0, 1000, 1000],
            'mode': 'stem',
            'padding_ratio': 0.0,
            'output_rel_key': 'crops/stem_clean.jpg',
        },
    )
    assert r_stem.status_code == 200, r_stem.text
    assert r_stem.json()['trimmed_edges'] is True
    assert r_stem.json()['cleaned_background'] is True
    assert r_stem.json()['height'] < 180


def test_v2_crop_slice_answer_slice_multiregion_webp_and_16000px_guard(fs_roots: tuple[Path, Path]):
    data_dir, work_dir = fs_roots
    # Create two student pages with pencil + red marks
    p1 = Image.new('RGB', (800, 600), (255, 255, 255))
    p2 = Image.new('RGB', (800, 600), (245, 248, 252))
    p1.save(data_dir / 'sub_p1.jpg', format='JPEG')
    p2.save(data_dir / 'sub_p2.jpg', format='JPEG')

    res = client.post(
        '/v2/image/crop-slice',
        json={
            'operation': 'answer_slice',
            'regions': [
                {'source_key': 'sub_p1.jpg', 'bbox': [100, 100, 900, 400]},
                # Overlapping on sub_p1 -> merged with first region
                {'source_key': 'sub_p1.jpg', 'bbox': [120, 120, 880, 420]},
                {'source_key': 'sub_p2.jpg', 'bbox': [100, 200, 900, 500]},
            ],
            'output_rel_key': 'slices/q5.webp',
        },
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body['mime'] == 'image/webp'
    assert body['region_count'] == 2
    with Image.open(work_dir / 'slices/q5.webp') as stitched:
        assert stitched.format == 'WEBP'
        assert stitched.width <= 1400 and stitched.height <= 16_000

    # Adaptive <= 16000px guard: 3 tall slices totaling > 16000px MUST auto-scale to <= 16000px WebP
    tall = Image.new('RGB', (100, 6500), (250, 250, 250))
    tall.save(data_dir / 'tall.png', format='PNG')
    r_tall = client.post(
        '/v2/image/crop-slice',
        json={
            'operation': 'answer_slice',
            'regions': [
                {'source_key': 'tall.png', 'bbox': [0, 0, 1000, 1000]},
                {'source_key': 'tall.png', 'bbox': [0, 0, 1000, 1000]},
            ],
            'max_regions': 3,
            'output_rel_key': 'slices/tall_merged.webp',
        },
    )
    assert r_tall.status_code == 200
    # Use 3 distinct tall files so they don't merge -> 3 * 6500 = 19500 > 16000!
    for k in range(3):
        tall.save(data_dir / f'tall_{k}.png', format='PNG')
    r_3tall = client.post(
        '/v2/image/crop-slice',
        json={
            'operation': 'answer_slice',
            'regions': [
                {'source_key': 'tall_0.png', 'bbox': [0, 0, 1000, 1000]},
                {'source_key': 'tall_1.png', 'bbox': [0, 0, 1000, 1000]},
                {'source_key': 'tall_2.png', 'bbox': [0, 0, 1000, 1000]},
            ],
            'padding_ratio': 0.0,
            'min_pad_px': 0,
            'output_rel_key': 'slices/tall_3x.webp',
        },
    )
    assert r_3tall.status_code == 200, r_3tall.text
    assert r_3tall.json()['height'] <= 16_000
    assert r_3tall.json()['width'] <= 16_000
    with Image.open(work_dir / 'slices/tall_3x.webp') as out_w:
        assert out_w.format == 'WEBP' and out_w.height <= 16_000


def test_v2_crop_and_zoom_honors_scale_and_transcode_for_latex(fs_roots: tuple[Path, Path]):
    data_dir, work_dir = fs_roots

    # 1. crop_and_zoom honors scale 1, 2, 3 monotonically
    page = Image.new('RGB', (1000, 1000), (255, 255, 255))
    page.save(data_dir / 'page.jpg', format='JPEG')
    dims = []
    for s in (1.0, 2.0, 3.0):
        r = client.post(
            '/v2/image/crop-slice',
            json={
                'operation': 'crop_and_zoom',
                'source_key': 'page.jpg',
                'bbox': [200, 200, 400, 350],  # 200x150 crop
                'scale': s,
                'output_rel_key': f'zoom/z_{int(s)}.jpg',
            },
        )
        assert r.status_code == 200, r.text
        body = r.json()
        assert body['scale_applied'] == s
        dims.append((body['width'], body['height']))
    assert dims == [(200, 150), (400, 300), (600, 450)]

    # 2. transcode_for_latex: WebP, EXIF-rotated JPEG, CMYK, and SVG -> clean sRGB PNG/JPEG
    webp_im = Image.new('RGBA', (180, 120), (0, 0, 0, 0))
    webp_im.save(data_dir / 'fig.webp', format='WEBP')
    r_webp = client.post(
        '/v2/image/crop-slice',
        json={
            'operation': 'transcode_for_latex',
            'source_key': 'fig.webp',
            'output_rel_key': 'tex/fig_webp.png',
            'output_format': 'png',
        },
    )
    assert r_webp.status_code == 200, r_webp.text
    with Image.open(work_dir / 'tex/fig_webp.png') as im_w:
        assert im_w.format == 'PNG' and im_w.mode == 'RGB'
        assert im_w.getpixel((10, 10)) == (255, 255, 255)

    # EXIF rotated JPEG MUST be physically rotated (160x320) with EXIF orientation cleared
    _make_exif_rotated_jpeg(data_dir / 'exif_tex.jpg')
    r_exif = client.post(
        '/v2/image/crop-slice',
        json={
            'operation': 'transcode_for_latex',
            'source_key': 'exif_tex.jpg',
            'output_rel_key': 'tex/exif_fixed.jpg',
            'output_format': 'jpeg',
        },
    )
    assert r_exif.status_code == 200, r_exif.text
    with Image.open(work_dir / 'tex/exif_fixed.jpg') as im_e:
        assert im_e.size == (160, 320)
        assert im_e.getexif().get(0x0112) in (None, 1)

    # SVG -> crisp sRGB PNG
    safe_svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 200" width="300" height="200">'
        '<rect x="0" y="0" width="300" height="200" fill="#FFFFFF"/>'
        '<circle cx="150" cy="100" r="60" fill="none" stroke="#0F172A" stroke-width="2"/>'
        '</svg>'
    )
    r_svg = client.post(
        '/v2/image/crop-slice',
        json={
            'operation': 'transcode_for_latex',
            'svg_text': safe_svg,
            'output_rel_key': 'tex/svg_out.png',
            'output_format': 'png',
        },
    )
    assert r_svg.status_code == 200, r_svg.text
    with Image.open(work_dir / 'tex/svg_out.png') as im_s:
        assert im_s.format == 'PNG' and im_s.mode == 'RGB'
        assert im_s.width >= 300

    # Unsafe SVG (XXE / script) rejected with 422
    r_bad_svg = client.post(
        '/v2/image/crop-slice',
        json={
            'operation': 'transcode_for_latex',
            'svg_text': '<!DOCTYPE svg [<!ENTITY x "y">]><svg><script>alert(1)</script></svg>',
            'output_rel_key': 'tex/bad.png',
        },
    )
    assert r_bad_svg.status_code == 422


# ── Concurrency Hardening, /embed/local Budget & UDS Dual-Listener ───────────

def test_concurrency_budgets_dockerfile_embed_limit_and_health_exempt(monkeypatch: pytest.MonkeyPatch):
    # 1. Dockerfile lifts --limit-concurrency to 64 and copies all local modules
    dockerfile = (Path(__file__).parent / 'Dockerfile').read_text(encoding='utf-8')
    assert '"--limit-concurrency","64"' in dockerfile
    for mod in ('scene_ir.py', 'emit_svg.py', 'emit_tikz.py', 'compute_fs.py', 'server.py'):
        assert mod in dockerfile

    # 2. Tightened PDF/DOCX queue depth (<= 8, not 24) and unified image concurrency (no thread IMAGE_SEM)
    assert 6 <= app_module.PDF_QUEUE_MAX <= 8
    assert 6 <= app_module.DOCX_QUEUE_MAX <= 8
    assert not hasattr(app_module, 'IMAGE_SEM')

    # 3. /embed/local enforces 256KB byte budget -> HTTP 413 (both Content-Length and chunked)
    huge_text = '{"text": "' + ('a' * (app_module.EMBED_BODY_BYTES + 1024)) + '"}'
    r_cl = client.post('/embed/local', content=huge_text, headers={'content-type': 'application/json'})
    assert r_cl.status_code == 413

    def _chunks():
        chunk = b'a' * 65536
        yield b'{"text":"'
        for _ in range(5):
            yield chunk
        yield b'"}'

    r_stream = client.post('/embed/local', content=_chunks(), headers={'content-type': 'application/json'})
    assert r_stream.status_code == 413

    # 4. /health stays instant even while PDF queue is completely full (8 admitted) and rejects 9th PDF fast with 503
    with pdf.open() as doc:
        doc.new_page(width=80, height=100).insert_text((10, 30), 'QueueTest')
        import base64
        pdf_body = {'data': base64.b64encode(doc.tobytes()).decode(), 'mime': 'application/pdf'}

    entered, release = Event(), Event()
    orig_open = app_module.open_document

    def slow_open(*args, **kwargs):
        if not entered.is_set():
            entered.set()
            assert release.wait(5)
        return orig_open(*args, **kwargs)

    monkeypatch.setattr(app_module, 'open_document', slow_open)

    async def exercise():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as c:
            first = asyncio.create_task(c.post('/pdf/info', json=pdf_body))
            assert await asyncio.to_thread(entered.wait, 2)
            queued = [asyncio.create_task(c.post('/pdf/info', json=pdf_body)) for _ in range(app_module.PDF_QUEUE_MAX - 1)]
            await asyncio.sleep(0.05)

            # 9th PDF request fails fast with 503 (queue full)
            overflow = await c.post('/pdf/info', json=pdf_body)
            assert overflow.status_code == 503

            # /health responds 200 immediately while PDF queue is saturated!
            health = await asyncio.wait_for(c.get('/health'), timeout=1.0)
            assert health.status_code == 200 and health.json() == {'ok': True}

            release.set()
            for res in await asyncio.gather(first, *queued):
                assert res.status_code == 200

    asyncio.run(exercise())


def test_uds_dual_listener_serves_health_over_both_tcp_and_unix_socket(tmp_path: Path):
    """Verify server.py dual-listens on TCP + HONGBI_PY_UDS simultaneously and cleans up socket on exit."""
    sock_path = tmp_path / 'py-tools.sock'
    # Pick a free ephemeral localhost port
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(('127.0.0.1', 0))
        free_port = s.getsockname()[1]

    async def run_dual():
        servers, prepared_uds = build_servers(
            host='127.0.0.1',
            port=free_port,
            limit_concurrency=64,
            uds_path=str(sock_path),
        )
        assert len(servers) == 2 and prepared_uds == sock_path
        tasks = [asyncio.create_task(srv.serve()) for srv in servers]
        try:
            for _ in range(50):
                if all(srv.started for srv in servers):
                    break
                await asyncio.sleep(0.05)
            assert all(srv.started for srv in servers), 'TCP/UDS servers failed to start'

            async with httpx.AsyncClient() as tcp_client:
                r_tcp = await tcp_client.get(f'http://127.0.0.1:{free_port}/health')
                assert r_tcp.status_code == 200 and r_tcp.json() == {'ok': True}

            async with httpx.AsyncClient(transport=httpx.AsyncHTTPTransport(uds=str(sock_path))) as uds_client:
                r_uds = await uds_client.get('http://localhost/health')
                assert r_uds.status_code == 200 and r_uds.json() == {'ok': True}
        finally:
            for srv in servers:
                srv.should_exit = True
            await asyncio.gather(*tasks)
            _cleanup_uds_path(prepared_uds)

    asyncio.run(run_dual())
    assert not sock_path.exists()
