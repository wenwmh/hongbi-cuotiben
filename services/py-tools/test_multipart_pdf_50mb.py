import io
import json
import os
import resource
from pathlib import Path
import tempfile

import pymupdf as pdf
import pytest
from fastapi.testclient import TestClient

import app as module
from app import app

client = TestClient(app)

MIB = 1024 * 1024


def make_exact_size_pdf(target_bytes: int, label: str = 'Synthetic 50MB PDF test') -> bytes:
    """Create a valid 1-page PDF whose exact serialized byte length equals target_bytes."""
    with pdf.open() as doc:
        page = doc.new_page(width=400, height=560)
        page.insert_text((48, 80), label)
        base = doc.tobytes()
    if target_bytes < len(base):
        raise ValueError(f'target_bytes ({target_bytes}) < base PDF size ({len(base)})')
    if target_bytes == len(base):
        return base
    # Append a PDF comment padding block right before the trailing %%EOF marker so
    # the PDF stays structurally valid and preserves exact target_bytes length.
    eof_idx = base.rfind(b'%%EOF')
    assert eof_idx > 0
    prefix = base[:eof_idx]
    suffix = base[eof_idx:]
    pad_needed = target_bytes - len(base)
    if pad_needed == 1:
        padded = prefix + b'\n' + suffix
    elif pad_needed == 2:
        padded = prefix + b'%\n' + suffix
    else:
        padded = prefix + b'%' + (b'A' * (pad_needed - 2)) + b'\n' + suffix
    assert len(padded) == target_bytes
    return padded


def _list_hb_tmp_files() -> set[str]:
    tmp_dir = Path('/tmp')
    return {
        p.name
        for p in tmp_dir.iterdir()
        if p.name.startswith('hb-py-') or p.name.startswith('hb-pdf-')
    }


def _read_rss_mib() -> tuple[float, float]:
    current_mib = 0.0
    peak_mib = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0
    status_path = Path('/proc/self/status')
    if status_path.exists():
        for line in status_path.read_text(encoding='utf-8', errors='ignore').splitlines():
            if line.startswith('VmRSS:'):
                current_mib = int(line.split()[1]) / 1024.0
            elif line.startswith('VmHWM:'):
                peak_mib = max(peak_mib, int(line.split()[1]) / 1024.0)
    return current_mib, peak_mib


@pytest.mark.parametrize('size_mib', [25, 40, 50])
def test_multipart_pdf_info_render_annotate_at_25_40_50_mib(size_mib: int):
    before_tmp = _list_hb_tmp_files()
    target_bytes = size_mib * MIB
    raw_pdf = make_exact_size_pdf(target_bytes, f'Exact {size_mib} MiB PDF')
    assert len(raw_pdf) == target_bytes

    # 1. /pdf/info via multipart/form-data
    info_res = client.post(
        '/pdf/info',
        data={'mime': 'application/pdf'},
        files={'file': (f'sample-{size_mib}m.pdf', io.BytesIO(raw_pdf), 'application/pdf')},
    )
    assert info_res.status_code == 200, info_res.text
    assert info_res.json() == {'page_count': 1}

    # 2. /pdf/render via multipart/form-data
    render_res = client.post(
        '/pdf/render',
        data={'mime': 'application/pdf', 'start_page': '1', 'end_page': '1'},
        files={'file': (f'sample-{size_mib}m.pdf', io.BytesIO(raw_pdf), 'application/pdf')},
    )
    assert render_res.status_code == 200, render_res.text
    rendered = render_res.json()
    assert rendered['page_count'] == 1
    assert len(rendered['pages']) == 1
    assert rendered['pages'][0]['page'] == 1

    # 3. /pdf/annotate via multipart/form-data with raw application/pdf response
    ann_res = client.post(
        '/pdf/annotate',
        headers={'Accept': 'application/pdf'},
        data={
            'mime': 'application/pdf',
            'header': f'总分 9/10 ({size_mib}MiB)',
            'annotations': json.dumps([{'page': 1, 'text': '✓ 第1题 9/10'}]),
        },
        files={'file': (f'sample-{size_mib}m.pdf', io.BytesIO(raw_pdf), 'application/pdf')},
    )
    assert ann_res.status_code == 200, ann_res.text
    assert 'application/pdf' in ann_res.headers.get('content-type', '').lower()
    with pdf.open(stream=ann_res.content, filetype='pdf') as out_doc:
        assert len(out_doc) == 1
        assert f'Exact {size_mib} MiB PDF' in out_doc[0].get_text()
        assert '总分' in out_doc[0].get_text()

    after_tmp = _list_hb_tmp_files()
    assert after_tmp == before_tmp, f'Leaked temp files: {after_tmp - before_tmp}'

    if size_mib == 50:
        rss_mib, hwm_mib = _read_rss_mib()
        print(f'\n[py-tools 50 MiB RSS] current={rss_mib:.1f} MiB, peak_hwm={hwm_mib:.1f} MiB')
        # Keep well below the 1 GiB (1024 MiB) container mem_limit budget
        assert rss_mib < 900.0, f'Current RSS too high after 50 MiB PDF: {rss_mib:.1f} MiB'


def test_multipart_pdf_rejects_50_mib_plus_1_byte_and_cleans_tempfiles():
    before_tmp = _list_hb_tmp_files()
    oversized = make_exact_size_pdf(50 * MIB + 1, 'Too large PDF')
    assert len(oversized) == module.DOCUMENT_BYTES + 1

    for path in ('/pdf/info', '/pdf/render', '/pdf/annotate'):
        res = client.post(
            path,
            data={'mime': 'application/pdf'},
            files={'file': ('oversized.pdf', io.BytesIO(oversized), 'application/pdf')},
        )
        assert res.status_code == 413, (path, res.status_code, res.text)

    after_tmp = _list_hb_tmp_files()
    assert after_tmp == before_tmp, f'Leaked temp files on 413: {after_tmp - before_tmp}'


def test_multipart_pdf_merge_binary_stream_and_cleanup():
    before_tmp = _list_hb_tmp_files()
    p1 = make_exact_size_pdf(1 * MIB, 'Merge Page One')
    p2 = make_exact_size_pdf(1 * MIB, 'Merge Page Two')
    res = client.post(
        '/pdf/merge',
        headers={'Accept': 'application/pdf'},
        files=[
            ('files', ('p1.pdf', io.BytesIO(p1), 'application/pdf')),
            ('files', ('p2.pdf', io.BytesIO(p2), 'application/pdf')),
        ],
    )
    assert res.status_code == 200, res.text
    assert 'application/pdf' in res.headers.get('content-type', '').lower()
    with pdf.open(stream=res.content, filetype='pdf') as merged:
        assert len(merged) == 2
        assert 'Merge Page One' in merged[0].get_text()
        assert 'Merge Page Two' in merged[1].get_text()

    after_tmp = _list_hb_tmp_files()
    assert after_tmp == before_tmp


def test_truncated_multipart_returns_400_and_cleans_all_tempfiles():
    before_tmp = _list_hb_tmp_files()
    boundary = 'hb-truncated-boundary'
    p1 = make_exact_size_pdf(128 * 1024, 'Part 1 Complete')
    p2 = make_exact_size_pdf(128 * 1024, 'Part 2 Truncated')

    # Case 1: Single file part missing closing boundary -> must return 400 and unlink temp file
    truncated_single = (
        f'--{boundary}\r\n'
        'Content-Disposition: form-data; name="mime"\r\n\r\n'
        'application/pdf\r\n'
        f'--{boundary}\r\n'
        'Content-Disposition: form-data; name="file"; filename="cut.pdf"\r\n'
        'Content-Type: application/pdf\r\n\r\n'
    ).encode('utf-8') + p1[:64 * 1024]  # intentionally truncated without closing boundary

    res1 = client.post(
        '/pdf/info',
        headers={'Content-Type': f'multipart/form-data; boundary={boundary}'},
        content=truncated_single,
    )
    assert res1.status_code == 400, (res1.status_code, res1.text)
    assert _list_hb_tmp_files() == before_tmp

    # Case 2: /pdf/merge with 1st file complete and 2nd file truncated -> must return 400, never silent 200
    truncated_merge = (
        f'--{boundary}\r\n'
        'Content-Disposition: form-data; name="files"; filename="ok.pdf"\r\n'
        'Content-Type: application/pdf\r\n\r\n'
    ).encode('utf-8') + p1 + (
        f'\r\n--{boundary}\r\n'
        'Content-Disposition: form-data; name="files"; filename="cut2.pdf"\r\n'
        'Content-Type: application/pdf\r\n\r\n'
    ).encode('utf-8') + p2[:32 * 1024]

    res2 = client.post(
        '/pdf/merge',
        headers={'Content-Type': f'multipart/form-data; boundary={boundary}', 'Accept': 'application/pdf'},
        content=truncated_merge,
    )
    assert res2.status_code == 400, (res2.status_code, res2.text)
    assert _list_hb_tmp_files() == before_tmp

    # Case 3: Invalid UTF-8 in text field -> must return 400 (not 500) and unlink temp file
    bad_utf8 = (
        f'--{boundary}\r\n'
        'Content-Disposition: form-data; name="file"; filename="ok.pdf"\r\n'
        'Content-Type: application/pdf\r\n\r\n'
    ).encode('utf-8') + p1 + (
        f'\r\n--{boundary}\r\n'
        'Content-Disposition: form-data; name="mime"\r\n\r\n'
    ).encode('utf-8') + b'\xff\xfe\xfd' + f'\r\n--{boundary}--\r\n'.encode('utf-8')

    res3 = client.post(
        '/pdf/info',
        headers={'Content-Type': f'multipart/form-data; boundary={boundary}'},
        content=bad_utf8,
    )
    assert res3.status_code == 400, (res3.status_code, res3.text)
    assert _list_hb_tmp_files() == before_tmp


def test_multipart_header_and_text_field_limits_enforced():
    before_tmp = _list_hb_tmp_files()
    boundary = 'hb-limit-boundary'
    # Too many text fields (>32)
    parts = []
    for i in range(40):
        parts.append(
            f'--{boundary}\r\n'
            f'Content-Disposition: form-data; name="f{i}"\r\n\r\n'
            'v\r\n'
        )
    parts.append(f'--{boundary}--\r\n')
    res = client.post(
        '/pdf/info',
        headers={'Content-Type': f'multipart/form-data; boundary={boundary}'},
        content=''.join(parts).encode('utf-8'),
    )
    assert res.status_code == 400, (res.status_code, res.text)
    assert _list_hb_tmp_files() == before_tmp


def test_stream_guarded_does_not_timeout_streaming_response_after_body_complete():
    import asyncio
    from starlette.responses import StreamingResponse

    async def slow_stream_app(scope, receive, send):
        # Consume request body completely (more_body=False)
        while True:
            ev = await receive()
            if ev['type'] == 'http.request' and not ev.get('more_body'):
                break

        async def body_gen():
            yield b'part-1-'
            await asyncio.sleep(0.15)
            yield b'part-2'

        resp = StreamingResponse(body_gen(), media_type='application/octet-stream')
        await resp(scope, receive, send)

    async def exercise():
        middleware = module.PdfBodyBudget(slow_stream_app)
        body_sent = False
        disconnect_called = asyncio.Event()
        chunks: list[bytes] = []
        status_code = None

        async def fake_receive():
            nonlocal body_sent
            if not body_sent:
                body_sent = True
                return {'type': 'http.request', 'body': b'hello', 'more_body': False}
            disconnect_called.set()
            # Simulate ASGI 2.3 listen_for_disconnect waiting forever until stream ends
            await asyncio.sleep(5)
            return {'type': 'http.disconnect'}

        async def fake_send(msg):
            nonlocal status_code
            if msg['type'] == 'http.response.start':
                status_code = msg['status']
            elif msg['type'] == 'http.response.body':
                chunks.append(msg.get('body', b''))

        scope = {
            'type': 'http',
            'asgi': {'version': '3.0', 'spec_version': '2.3'},
            'method': 'POST',
            'path': '/pdf/render',
            'headers': [
                (b'content-type', b'multipart/form-data; boundary=test'),
                (b'content-length', b'5'),
            ],
        }

        # Force a tiny request-body deadline (0.03s) while StreamingResponse takes 0.15s
        orig_stream = middleware.stream_guarded
        async def tight_stream(sc, recv, snd, rej, lim, is_mp):
            loop = asyncio.get_running_loop()
            orig_time = loop.time
            # Shift clock forward by 119.97s after body starts so body deadline is 0.03s
            start = orig_time()
            calls = 0
            def shifted_time():
                nonlocal calls
                calls += 1
                return orig_time() if calls == 1 else start + 119.97 + (orig_time() - start)
            loop.time = shifted_time
            try:
                return await orig_stream(sc, recv, snd, rej, lim, is_mp)
            finally:
                loop.time = orig_time

        middleware.stream_guarded = tight_stream
        await middleware(scope, fake_receive, fake_send)
        assert status_code == 200
        assert b''.join(chunks) == b'part-1-part-2'

    asyncio.run(exercise())
