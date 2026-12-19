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
