import base64
from io import BytesIO
import struct

from fastapi.testclient import TestClient
from PIL import Image
import pymupdf as pdf

import app as app_module
from app import MAX_BITMAP_LONG_EDGE, app

client = TestClient(app)


def _b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode('ascii')


def _build_mpo(
    primary: Image.Image,
    secondary: Image.Image,
    *,
    exif_orientation: int | None = None,
) -> bytes:
    """Construct a spec-compliant CIPA DC-007 MPO binary (APP2 MPF + 2 JPEG frames)."""
    p_buf = BytesIO()
    save_kwargs: dict[str, object] = {'format': 'JPEG', 'quality': 92}
    if exif_orientation is not None:
        exif = Image.Exif()
        exif[0x0112] = exif_orientation
        save_kwargs['exif'] = exif.tobytes()
    primary.save(p_buf, **save_kwargs)
    primary_jpg = p_buf.getvalue()
    assert primary_jpg[:2] == b'\xff\xd8'

    s_buf = BytesIO()
    secondary.save(s_buf, format='JPEG', quality=80)
    secondary_jpg = s_buf.getvalue()

    # APP2 segment = 2 (0xFFE2) + 2 (len=88) + 4 ('MPF\0') + 82 (TIFF + IFD + 2 MP entries) = 90 bytes.
    # TIFF header starts at byte offset 10 (SOI 2 + APP2 marker 2 + APP2 length 2 + 'MPF\0' 4).
    app2_total_len = 90
    primary_total_size = len(primary_jpg) + app2_total_len
    secondary_rel_offset = primary_total_size - 10
    ifd_entry_table_offset = 8 + 2 + 3 * 12 + 4

    mp_entries = (
        struct.pack('>IIIHH', 0x00030000, primary_total_size, 0, 0, 0)
        + struct.pack('>IIIHH', 0x00000000, len(secondary_jpg), secondary_rel_offset, 0, 0)
    )
    tiff_body = (
        b'MM'
        + struct.pack('>HI', 42, 8)
        + struct.pack('>H', 3)
        + struct.pack('>HHI4s', 0xB000, 7, 4, b'0100')
        + struct.pack('>HHII', 0xB001, 4, 1, 2)
        + struct.pack('>HHII', 0xB002, 7, len(mp_entries), ifd_entry_table_offset)
        + struct.pack('>I', 0)
        + mp_entries
    )
    mpf_payload = b'MPF\x00' + tiff_body
    app2 = b'\xff\xe2' + struct.pack('>H', len(mpf_payload) + 2) + mpf_payload
    assert len(app2) == app2_total_len
    return primary_jpg[:2] + app2 + primary_jpg[2:] + secondary_jpg


def test_real_mpo_accepted_as_jpeg_across_all_image_routes_and_rejected_for_wrong_mime():
    primary = Image.new('RGB', (200, 120), (235, 25, 25))
    secondary = Image.new('RGB', (64, 48), (20, 40, 220))
    mpo_bytes = _build_mpo(primary, secondary)

    # Confirm Pillow genuinely identifies this fixture as MPO (reproducing phone HDR/Gainmap uploads).
    with Image.open(BytesIO(mpo_bytes)) as opened:
        assert opened.format == 'MPO'
        assert opened.n_frames == 2

    payload = {'data': _b64(mpo_bytes), 'mime': 'image/jpeg'}

    info_res = client.post('/pdf/info', json=payload)
    assert info_res.status_code == 200, info_res.text
    assert info_res.json()['page_count'] == 1

    render_res = client.post('/pdf/render', json=payload)
    assert render_res.status_code == 200, render_res.text
    rendered = render_res.json()
    assert rendered['page_count'] == 1
    page = rendered['pages'][0]
    assert page['width'] == 200 and page['height'] == 120
    with Image.open(BytesIO(base64.b64decode(page['full']))) as full_img:
        assert full_img.format == 'JPEG'
        assert full_img.size == (200, 120)
    with Image.open(BytesIO(base64.b64decode(page['preview']))) as prev_img:
        assert prev_img.format == 'JPEG'
        assert prev_img.size == (200, 120)

    annot_res = client.post(
        '/pdf/annotate',
        json={**payload, 'annotations': [{'page': 1, 'text': '✓ 10/10'}]},
    )
    assert annot_res.status_code == 200, annot_res.text
    with pdf.open(stream=base64.b64decode(annot_res.json()['pdf']), filetype='pdf') as doc:
        assert len(doc) == 1
        assert '10/10' in doc[0].get_text()

    enhance_res = client.post('/image/enhance', json={'data': _b64(mpo_bytes), 'mode': 'remove_red'})
    assert enhance_res.status_code == 200, enhance_res.text
    enhanced = enhance_res.json()
    assert enhanced['width'] == 200 and enhanced['height'] == 120
    with Image.open(BytesIO(base64.b64decode(enhanced['data']))) as out_img:
        assert out_img.format == 'JPEG'
        assert all(c > 235 for c in out_img.getpixel((100, 60)))

    wrong_mime_res = client.post('/pdf/render', json={'data': _b64(mpo_bytes), 'mime': 'image/png'})
    assert wrong_mime_res.status_code == 422
    assert 'mismatched' in wrong_mime_res.json()['detail'].lower()


def test_high_res_portrait_phone_photo_renders_and_annotates_within_bounds():
    # Simulate a 3213x5712 (18.3MP) WeChat original portrait phone photo (as MPO).
    primary = Image.new('RGB', (3213, 5712), (245, 245, 245))
    secondary = Image.new('RGB', (160, 284), (128, 128, 128))
    mpo_bytes = _build_mpo(primary, secondary)

    with Image.open(BytesIO(mpo_bytes)) as opened:
        assert opened.format == 'MPO'
        assert opened.size == (3213, 5712)

    payload = {'data': _b64(mpo_bytes), 'mime': 'image/jpeg'}

    render_res = client.post('/pdf/render', json=payload)
    assert render_res.status_code == 200, render_res.text
    page = render_res.json()['pages'][0]
    assert max(page['width'], page['height']) == 2400
    assert page['width'] < page['height']
    assert page['height'] == 2400
    assert abs(page['width'] / page['height'] - 3213 / 5712) < 0.01

    with Image.open(BytesIO(base64.b64decode(page['full']))) as full_img:
        assert full_img.size == (page['width'], page['height'])
    with Image.open(BytesIO(base64.b64decode(page['preview']))) as prev_img:
        assert max(prev_img.size) == 1600
        assert prev_img.width < prev_img.height

    annot_res = client.post(
        '/pdf/annotate',
        json={**payload, 'header': '总分 95/100', 'annotations': [{'page': 1, 'text': '✓ 正确'}]},
    )
    assert annot_res.status_code == 200, annot_res.text
    with pdf.open(stream=base64.b64decode(annot_res.json()['pdf']), filetype='pdf') as doc:
        assert len(doc) == 1
        assert max(doc[0].rect.width, doc[0].rect.height) <= MAX_BITMAP_LONG_EDGE
        assert doc[0].rect.width < doc[0].rect.height


def test_max_image_pixels_supports_48mp_and_rejects_above_65mp(monkeypatch):
    assert Image.MAX_IMAGE_PIXELS == 65_000_000

    # Verify a 48MP (6000x8000) image is accepted under the 65MP ceiling.
    buf_48mp = BytesIO()
    Image.new('1', (6000, 8000), 1).save(buf_48mp, 'PNG')
    ok_res = client.post('/pdf/info', json={'data': _b64(buf_48mp.getvalue()), 'mime': 'image/png'})
    assert ok_res.status_code == 200, ok_res.text
    assert ok_res.json()['page_count'] == 1

    # Verify pixel-budget rejection (both explicit > MAX_IMAGE_PIXELS check and DecompressionBombError).
    buf_small = BytesIO()
    Image.new('RGB', (200, 200), 'white').save(buf_small, 'PNG')
    small_b64 = _b64(buf_small.getvalue())

    # 40_000 pixels > 30_000 (hits explicit guard without Pillow raising DecompressionBombError at 2x).
    monkeypatch.setattr(app_module.Image, 'MAX_IMAGE_PIXELS', 30_000)
    for route, body in (
        ('/pdf/info', {'data': small_b64, 'mime': 'image/png'}),
        ('/pdf/render', {'data': small_b64, 'mime': 'image/png'}),
        ('/pdf/annotate', {'data': small_b64, 'mime': 'image/png', 'annotations': []}),
        ('/image/enhance', {'data': small_b64, 'mode': 'grayscale'}),
    ):
        res = client.post(route, json=body)
        assert res.status_code == 422, f'{route}: {res.text}'
        assert res.json()['detail'] == 'image resolution exceeds 65MP limit'

    # 40_000 pixels > 2 * 10_000 (triggers Pillow Image.DecompressionBombError inside Image.open).
    monkeypatch.setattr(app_module.Image, 'MAX_IMAGE_PIXELS', 10_000)
    for route, body in (
        ('/pdf/info', {'data': small_b64, 'mime': 'image/png'}),
        ('/pdf/render', {'data': small_b64, 'mime': 'image/png'}),
        ('/pdf/annotate', {'data': small_b64, 'mime': 'image/png', 'annotations': []}),
        ('/image/enhance', {'data': small_b64, 'mode': 'grayscale'}),
    ):
        res = client.post(route, json=body)
        assert res.status_code == 422, f'{route}: {res.text}'
        assert res.json()['detail'] == 'image resolution exceeds 65MP limit'


def test_mpo_primary_frame_with_exif_orientation_transposes_correctly():
    # Landscape primary frame (320x160) with EXIF Orientation=6 (rotate 90 deg CW -> 160x320 portrait).
    # Paint top half red and bottom half white so orientation and frame-0 selection are verifiable.
    primary = Image.new('RGB', (320, 160), (255, 255, 255))
    for x in range(320):
        for y in range(80):
            primary.putpixel((x, y), (235, 20, 20))
    secondary = Image.new('RGB', (60, 40), (10, 200, 10))
    mpo_bytes = _build_mpo(primary, secondary, exif_orientation=6)

    with Image.open(BytesIO(mpo_bytes)) as opened:
        assert opened.format == 'MPO'
        assert opened.n_frames == 2

    render_res = client.post('/pdf/render', json={'data': _b64(mpo_bytes), 'mime': 'image/jpeg'})
    assert render_res.status_code == 200, render_res.text
    page = render_res.json()['pages'][0]
    assert (page['width'], page['height']) == (160, 320)

    # After 90 deg CW rotation, original top half (red) moves to the right half (x >= 80).
    with Image.open(BytesIO(base64.b64decode(page['full']))) as full_img:
        assert full_img.size == (160, 320)
        right_pixel = full_img.getpixel((130, 160))
        left_pixel = full_img.getpixel((30, 160))
        assert right_pixel[0] > 200 and right_pixel[1] < 60
        assert all(c > 230 for c in left_pixel)

    enhance_res = client.post('/image/enhance', json={'data': _b64(mpo_bytes), 'mode': 'remove_red'})
    assert enhance_res.status_code == 200, enhance_res.text
    enhanced = enhance_res.json()
    assert (enhanced['width'], enhanced['height']) == (160, 320)
    with Image.open(BytesIO(base64.b64decode(enhanced['data']))) as out_img:
        assert out_img.size == (160, 320)
        assert all(c > 235 for c in out_img.getpixel((130, 160)))


def test_transparent_png_composites_onto_white_background_not_black():
    # Transparent RGBA PNG with dark ink strokes (GoodNotes / GeoGebra export pattern).
    rgba = Image.new('RGBA', (240, 160), (0, 0, 0, 0))
    for x in range(100, 140):
        for y in range(60, 100):
            rgba.putpixel((x, y), (20, 20, 20, 255))
    rgba_buf = BytesIO()
    rgba.save(rgba_buf, 'PNG')

    # Also test palette PNG with transparency chunk (mode 'P' with 'transparency' in info).
    pal = Image.new('P', (120, 80), 0)
    pal.putpalette([0, 0, 0, 10, 10, 200] + [0] * (254 * 3))
    for x in range(40, 80):
        for y in range(20, 60):
            pal.putpixel((x, y), 1)
    pal_buf = BytesIO()
    pal.save(pal_buf, 'PNG', transparency=0)

    for raw in (rgba_buf.getvalue(), pal_buf.getvalue()):
        payload = {'data': _b64(raw), 'mime': 'image/png'}
        render_res = client.post('/pdf/render', json=payload)
        assert render_res.status_code == 200, render_res.text
        with Image.open(BytesIO(base64.b64decode(render_res.json()['pages'][0]['full']))) as rendered:
            # Corner pixel (was transparent) must be pure white, not black.
            assert all(c > 245 for c in rendered.getpixel((5, 5)))

        annot_res = client.post('/pdf/annotate', json={**payload, 'annotations': [{'page': 1, 'text': '✓ 5/5'}]})
        assert annot_res.status_code == 200, annot_res.text
        with pdf.open(stream=base64.b64decode(annot_res.json()['pdf']), filetype='pdf') as doc:
            pix = doc[0].get_pixmap(colorspace=pdf.csRGB, alpha=False)
            assert all(c > 245 for c in pix.pixel(5, 5))

        enh_res = client.post('/image/enhance', json={'data': _b64(raw), 'mode': 'grayscale'})
        assert enh_res.status_code == 200, enh_res.text
        with Image.open(BytesIO(base64.b64decode(enh_res.json()['data']))) as enh_img:
            assert enh_img.getpixel((5, 5)) > 245


def test_phone_12mp_photo_annotate_maps_to_a4_compact_jpeg_with_visible_red_pen():
    # 12MP phone portrait photo (3024x4032) with subtle texture.
    photo = Image.new('RGB', (3024, 4032), (248, 246, 240))
    for y in range(200, 3800, 120):
        for x in range(200, 2800, 4):
            photo.putpixel((x, y), (45, 45, 55))
    jpg_buf = BytesIO()
    photo.save(jpg_buf, 'JPEG', quality=90)
    raw = jpg_buf.getvalue()

    annot_res = client.post(
        '/pdf/annotate',
        json={
            'data': _b64(raw),
            'mime': 'image/jpeg',
            'header': '总分：92/100',
            'annotations': [{'page': 1, 'anchorY': 300, 'text': '✓ 1：5/5'}],
        },
    )
    assert annot_res.status_code == 200, annot_res.text
    pdf_bytes = base64.b64decode(annot_res.json()['pdf'])
    # Must stay compact (< 1MB for a single 12MP photo, instead of 15-30MB lossless PNG PDF).
    assert len(pdf_bytes) < 1_000_000

    with pdf.open(stream=pdf_bytes, filetype='pdf') as doc:
        page = doc[0]
        # Page mapped proportionally to A4 print coordinates (short=595, long<=842).
        assert abs(page.rect.width - 595.0) < 1.0
        assert abs(page.rect.height - (595.0 * 4032 / 3024)) < 1.0
        # Embedded raster image downscaled to <= 2400px long edge and stored as JPEG (DCTDecode).
        images = page.get_images(full=True)
        assert len(images) == 1
        img_info = doc.extract_image(images[0][0])
        assert img_info['ext'] == 'jpeg'
        assert max(img_info['width'], img_info['height']) == 2400
        # Red-pen annotation font size is readable (~12pt on 595pt-wide A4 page, ~2% of width instead of 0.3%).
        spans = [
            span
            for block in page.get_text('dict')['blocks']
            for line in block.get('lines', [])
            for span in line.get('spans', [])
        ]
        assert any('92/100' in s['text'] and s['size'] >= 10.0 for s in spans)
        assert any('5/5' in s['text'] and s['size'] >= 10.0 for s in spans)
