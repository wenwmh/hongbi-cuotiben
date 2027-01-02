import base64
from io import BytesIO
import pymupdf as pdf
import pytest
from fastapi.testclient import TestClient
from PIL import Image
from app import app
from pillow_heif import from_pillow

client = TestClient(app)

def post(path, body):
    r = client.post(path, json=body)
    assert r.status_code == 200, r.text
    return r.json()


def test_equivalence_latex_and_symbols():
    route = '/math/equivalence'
    assert post(route, dict(student_latex=r'\frac{\sqrt{2}}{2}', reference_latex='1/sqrt(2)'))['equivalent'] is True
    assert post(route, dict(student_latex='(x+1)^2', reference_latex='x^2+2*x+1', variables=['x']))['equivalent'] is True
    assert post(route, dict(student_latex='-x', reference_latex='x'))['equivalent'] is False
    assert post(route, dict(student_latex='x/', reference_latex='x'))['equivalent'] is None
    assert post(route, dict(student_latex='1/x', reference_latex='1/y'))['equivalent'] is False
    assert post(route, dict(student_latex='x/x', reference_latex='1'))['equivalent'] is False
    assert post(route, dict(student_latex='1/1000000000000', reference_latex='1/999999999999'))['equivalent'] is False


def test_sandbox_accepts_math_and_rejects_non_math():
    route = '/math/sympy-check'
    assert post(route, {'script': 'x = Symbol("x")\ny = expand((x+1)**2)\nprint(y)'})['stdout'] == 'x**2 + 2*x + 1'
    for code in ('import os', 'open("file")', 'print.__class__', 'print([x for x in (1,)])', 'while True: pass', '2**10000'):
        assert post(route, {'script': code})['error']


def test_pdf_render_and_vector_annotation():
    with pdf.open() as doc:
        p = doc.new_page(width=300, height=400)
        p.insert_text((50, 80), 'Synthetic paper')
        p.set_rotation(90)
        body = {'data': base64.b64encode(doc.tobytes()).decode(), 'mime': 'application/pdf'}
    result = post('/pdf/render', body)
    assert result['page_count'] == 1
    p = result['pages'][0]
    assert p['rotation'] == 90 and p['width'] == 2400 and len(p['matrix']) == 6
    with Image.open(BytesIO(base64.b64decode(p['preview']))) as preview:
        assert max(preview.size) == 1600
    body['annotations'] = [{'page': 1, 'text': '参考总分 1/2'}, {'page': 1, 'bbox': [100, 100, 500, 500], 'text': '✓ 1/2'}]
    annotated = post('/pdf/annotate', body)
    with pdf.open(stream=base64.b64decode(annotated['pdf']), filetype='pdf') as doc:
        assert 'Synthetic paper' in doc[0].get_text()
        assert '参考总分' in doc[0].get_text()
        assert len(doc[0].get_drawings()) >= 2
    merged = post('/pdf/merge', {'documents': [annotated['pdf'], annotated['pdf']]})
    with pdf.open(stream=base64.b64decode(merged['pdf']), filetype='pdf') as doc:
        assert len(doc) == 2


def test_header_and_margin_marks_without_boxes():
    with pdf.open() as doc:
        doc.new_page(width=300, height=400)
        body = {'mime': 'application/pdf', 'data': base64.b64encode(doc.tobytes()).decode()}
    assert post('/pdf/info', body)['page_count'] == 1
    body.update(header='总分 7/10', annotations=[
        {'page': 1, 'text': '✓ A'}, {'page': 1, 'text': '△ B'},
        {'page': 1, 'text': '× C', 'anchorY': 750},
    ])
    with pdf.open(stream=base64.b64decode(post('/annotate', body)['pdf']), filetype='pdf') as result:
        page = result[0]
        assert '总分' in page.get_text()
        assert page.search_for('A')[0].y0 < page.search_for('B')[0].y0 < page.search_for('C')[0].y0
        assert page.search_for('C')[0].y0 > 250
        assert len(page.get_drawings()) >= 7


def test_image_enhancements_and_image_export():
    img = Image.new('RGB', (100, 60), 'red')
    buf = BytesIO(); img.save(buf, 'PNG')
    b64 = base64.b64encode(buf.getvalue()).decode()
    for mode in ('remove_red', 'grayscale', 'high_contrast'):
        res = post('/image/enhance', {'data': b64, 'mode': mode})
        with Image.open(BytesIO(base64.b64decode(res['data']))) as out:
            assert out.size == img.size
            if mode == 'remove_red': assert all(x > 240 for x in out.getpixel((30, 30)))
            else: assert out.mode == 'L'
    assert post('/pdf/annotate', {'data': b64, 'mime': 'image/png', 'annotations': [{'page': 1, 'text': '? 0/1'}]})['pdf']


def test_heic_and_mime_validation():
    buf = BytesIO()
    from_pillow(Image.new('RGB', (64, 48), 'white')).save(buf)
    b64 = base64.b64encode(buf.getvalue()).decode()
    assert post('/pdf/render', {'data': b64, 'mime': 'image/heic'})['page_count'] == 1
    assert client.post('/pdf/render', json={'data': b64, 'mime': 'image/png'}).status_code == 422

@pytest.mark.parametrize('a,b,domain,expected', [
    (r'2x\sqrt{9}', '6*x', 'real', True),
    (r'2x\sqrt{9}', '6', 'real', False),
    (r"x'\sqrt{4}", '2*x', 'real', False),
    (r'x^{\prime}\sqrt{4}', '2*x', 'real', False),
    (r'\overline{x}\sqrt{4}', '2*x', 'real', False),
    (r'\hat{x}\sqrt{4}', '2*x', 'real', None),
    (r'3x\sqrt{4}', '6x', 'real', True),
    (r'x+2x\sqrt{9}', '7*x', 'real', True),
    (r'2\cdot x\sqrt{9}', '6*x', 'real', True),
    ('2×3·4', '24', 'real', True),
    (r'2\times\sqrt{9}', '6', 'real', True),
    (r'2x\left(y\right)', '2*y', 'real', None),
    (r'x-x+\sqrt{4}', '2', 'real', True),
    (r'\log(x^2)', '2*log(x)', 'real', False),
    ('0^0', '1', 'real', None),
    (r'{0}^{0}', '1', 'real', None),
    ('(x-x)^0', '1', 'real', None),
    (r'\sqrt[3]{-8}', '-2', 'real', True),
    ('x^(-1)*x', '1', 'real', False),
    ('x/x', '1', 'real', False),
    (r'\frac{x^2-1}{x-1}', 'x+1', 'real', False),
    (r'\sqrt{-1}', 'I', 'real', False),
    (r'\sqrt{-1}', 'I', 'complex', True),
    (r'\frac{\sqrt{2}}{2}', r'\frac{1}{\sqrt{2}}', 'real', True),
    ('(x+1)^2', 'x^2+2*x+1', 'real', True),
    ('log(x)-log(x)', '0', 'real', False),
    ('sqrt(x)^2','x','real',False),
    ('1/x','x/x^2','real',True),
])
def test_domain_and_real_codomain_before_simplifying(a,b,domain,expected):
    out = post('/math/equivalence', dict(student_latex=a, reference_latex=b, domain=domain))
    assert out['equivalent'] is expected, out


@pytest.mark.parametrize('rotation',[0,90,180,270])
@pytest.mark.parametrize('offset',[False,True])
def test_chinese_visible_annotation_uses_display_coordinates(rotation, offset):
    text = '待核对，暂计总分和长中文批注 1/2' * 3
    with pdf.open() as src:
        p = src.new_page(width=230,height=300)
        p.insert_text((55,90),'Original')
        p.insert_text((5,25),'Outside crop')
        if offset: p.set_cropbox(pdf.Rect(35,50,165,240))
        p.set_rotation(rotation)
        dimensions = p.rect.br;data = base64.b64encode(src.tobytes()).decode()
    out = post('/pdf/annotate',dict(data=data,mime='application/pdf',annotations=[dict(page=1,text=text,bbox=[950,950,990,990])]))
    with pdf.open(stream=base64.b64decode(out['pdf']),filetype='pdf') as doc:
        p = doc[0];assert p.rect.br == dimensions
        assert 'Original' in p.get_text()
        if offset: assert 'Outside crop' not in p.get_text()
        annot_lines = [
            line
            for block in p.get_text('dict')['blocks']
            for line in block.get('lines', [])
            if ''.join(x['text'] for x in line['spans']).strip() not in ('Original', 'Outside crop')
        ]
        assert len(annot_lines) >= 2
        for line in annot_lines:
            assert line['dir'] == (1.0, 0.0)
            assert p.rect.contains(pdf.Rect(line['bbox']))
            for span in line['spans']:
                assert span['size'] >= 8.0
        combined = ''.join(s['text'] for line in annot_lines for s in line['spans'])
        assert combined == text


def test_annotations_rebuild_without_active_objects():
    with pdf.open() as src:
        p = src.new_page(width=240,height=320); p.insert_text((30,40),'Synthetic original')
        ink=p.add_ink_annot([[(45,60),(70,110),(105,90)]])
        ink.set_colors(stroke=(0,0,1)); ink.set_border(width=3); ink.update()
        free=p.add_freetext_annot(pdf.Rect(40,130,130,155), 'Static FreeText')
        before=p.get_pixmap().samples
        p.insert_link(dict(kind=pdf.LINK_URI, **{'from':pdf.Rect(10,10,20,20)},uri='https://example.invalid/'))
        src.embfile_add('synthetic.txt',b'harmless')
        action=src.get_new_xref();src.update_object(action,'<< /S /JavaScript /JS (1+1) >>')
        src.xref_set_key(ink.xref,'A','<< /S /GoTo /D [0 /Fit] >>')
        src.xref_set_key(free.xref,'AA','<< /E << /S /URI /URI (https://example.invalid/) >> >>')
        src.xref_set_key(src.pdf_catalog(),'OpenAction',f'{action} 0 R');src.xref_set_key(p.xref,'AA',f'<< /O {action} 0 R >>')
        data=base64.b64encode(src.tobytes()).decode()
    res=post('/pdf/annotate',dict(data=data,mime='application/pdf',annotations=[]))
    with pdf.open(stream=base64.b64decode(res['pdf']),filetype='pdf') as doc:
        assert doc.embfile_count()==0 and not doc[0].get_links()
        assert not list(doc[0].annots() or []) and not list(doc[0].widgets() or [])
        after=doc[0].get_pixmap().samples
        blue=lambda rgb: sum(b>180 and r<80 and g<80 for r,g,b in zip(rgb[::3],rgb[1::3],rgb[2::3]))
        assert blue(before)>100 and blue(after)==pytest.approx(blue(before), rel=.02)
        assert 'Static FreeText' in doc[0].get_text()
        assert 'Synthetic original' in doc[0].get_text()
        objects=' '.join(doc.xref_object(x) for x in range(1,doc.xref_length()))
        assert not any(x in objects for x in ('/JavaScript','/OpenAction','/AA','/EmbeddedFiles','/URI','/AcroForm','/GoTo','/Action','/Dest','/Annots'))


def test_pdf_budget_rejects_cumulative_bytes_before_parsing(monkeypatch):
    import app as module
    monkeypatch.setattr(module,'PDF_BYTES',30)
    docs=[base64.b64encode(bytes(16)).decode()]*2
    assert client.post('/pdf/merge',json={'documents':docs}).status_code==413
    def chunks():
        for _ in range(3): yield b'x'*400_000
    assert client.post('/pdf/merge',content=chunks()).status_code==413


def test_pdf_render_queues_concurrent_requests_and_rejects_over_budget(monkeypatch):
    import asyncio
    from threading import Event
    import httpx
    import app as module

    with pdf.open() as doc:
        doc.new_page(width=80,height=100).insert_text((10,30),'Synthetic')
        body = dict(data=base64.b64encode(doc.tobytes()).decode(), mime='application/pdf')
    entered, release = Event(), Event()
    original = module.open_document
    def blocked(*args, **kwargs):
        if not entered.is_set():
            entered.set()
            assert release.wait(3)
        return original(*args, **kwargs)
    monkeypatch.setattr(module,'open_document',blocked)

    async def exercise():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url='http://test') as c:
            first = asyncio.create_task(c.post('/pdf/render',json=body))
            assert await asyncio.to_thread(entered.wait, 2)
            second = asyncio.create_task(c.post('/pdf/render',json=body))
            try:
                await asyncio.sleep(.03)
                assert not second.done()
            finally:
                release.set()
            for result in await asyncio.gather(first,second):
                assert result.status_code==200 and result.json()['page_count']==1
                assert int(result.headers['content-length'])==len(result.content)
            monkeypatch.setattr(module,'RENDER_BYTES',1024)
            over=await c.post('/pdf/render',json=body)
            assert over.status_code==422 and 'pages' not in over.json()
    asyncio.run(exercise())


@pytest.mark.parametrize('forms', [
    ('x²', 'x^2', 'x^{2}'),
    ('x₂', 'x_2', 'x_{2}'),
    ('x⁻²', 'x^{-2}'),
    ('aₙ²', 'a_n^2', 'a_{n}^{2}'),
])
def test_lexical_script_equivalence(monkeypatch, forms):
    from embedding import _normalize_search_text

    monkeypatch.delenv('LOCAL_EMBED_MODEL', raising=False)
    assert {_normalize_search_text(text) for text in forms} == {forms[-1]}
    vectors = [post('/embed/local', {'text': text})['embedding'] for text in forms]
    for vector in vectors[1:]:
        assert sum(a * b for a, b in zip(vectors[0], vector)) == pytest.approx(1)


@pytest.mark.parametrize('left,right', [('x-2','2-x'),('a/b','b/a'),('x²',r'x\sup{2}'),
    ('x²','x2'),('x₂','x2'),(r'\frac{a}{b}',r'\frac{b}{a}'),('x²','x₂')])
def test_lexical_hash_math(monkeypatch, left, right):
    monkeypatch.delenv('LOCAL_EMBED_MODEL', raising=False)
    a, b = [post('/embed/local', {'text': '求 ' + t + ' 的值'}) for t in (left, right)]
    assert a['engine'] == 'lexical_hash:v3:1536' and a['kind'] == 'lexical_hash'
    assert len(a['embedding']) == a['dimensions'] == 1536
    assert sum(v*v for v in a['embedding']) == pytest.approx(1)
    assert sum(x*y for x,y in zip(a['embedding'], b['embedding'])) < 0.98


def test_docx_extract_parses_paragraphs_and_rejects_dtd_including_utf16():
    import io, zipfile
    buf = io.BytesIO()
    xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        '<w:body>'
        '<w:p><w:r><w:t>1. 解方程 2x + 3 = 7</w:t></w:r></w:p>'
        '<w:p><w:r><w:t>答案：x = 2</w:t></w:r></w:p>'
        '</w:body></w:document>'
    )
    with zipfile.ZipFile(buf, 'w') as zf:
        zf.writestr('word/document.xml', xml)
    res = post('/docx/extract', {'data': base64.b64encode(buf.getvalue()).decode()})
    assert res['paragraphs'] == 2
    assert '2x + 3 = 7' in res['text'] and 'x = 2' in res['text']

    bad = io.BytesIO()
    with zipfile.ZipFile(bad, 'w') as zf:
        zf.writestr('word/document.xml', '<!DOCTYPE foo [<!ENTITY xxe "bad">]><root/>')
    assert client.post('/docx/extract', json={'data': base64.b64encode(bad.getvalue()).decode()}).status_code == 422

    # UTF-16 编码带 DTD 的恶意 XML 同样在解析器层硬拒绝
    bad_utf16 = io.BytesIO()
    with zipfile.ZipFile(bad_utf16, 'w') as zf:
        zf.writestr(
            'word/document.xml',
            '<?xml version="1.0" encoding="UTF-16"?><!DOCTYPE foo [<!ENTITY xxe "bad">]><root/>'.encode('utf-16'),
        )
    assert client.post('/docx/extract', json={'data': base64.b64encode(bad_utf16.getvalue()).decode()}).status_code == 422


def test_docx_extract_omml_math_images_wmf_skip_and_rels_security():
    import io
    import zipfile

    png_buf = io.BytesIO()
    Image.new('RGB', (64, 48), 'blue').save(png_buf, 'PNG')
    png_bytes = png_buf.getvalue()

    bmp_buf = io.BytesIO()
    Image.new('RGB', (32, 24), 'green').save(bmp_buf, 'BMP')
    bmp_bytes = bmp_buf.getvalue()

    doc_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<w:document '
        'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
        'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" '
        'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
        'xmlns:v="urn:schemas-microsoft-com:vml">'
        '<w:body>'
        '<w:p><w:r><w:t>1. 计算 </w:t></w:r>'
        '<m:oMath>'
        '<m:f><m:num><m:sSup><m:e><m:r><m:t>x</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup><m:r><m:t>+1</m:t></m:r></m:num>'
        '<m:den><m:rad><m:deg><m:r><m:t>3</m:t></m:r></m:deg><m:e><m:r><m:t>8</m:t></m:r></m:e></m:rad></m:den></m:f>'
        '<m:r><m:t>≤π</m:t></m:r>'
        '</m:oMath>'
        '<w:r><w:t> 如图</w:t></w:r>'
        '<w:r><w:drawing><a:blip r:embed="rId1"/></w:drawing></w:r>'
        '<w:r><w:drawing><a:blip r:embed="rId1"/></w:drawing></w:r>'
        '</w:p>'
        '<w:p>'
        '<m:oMathPara><m:oMath>'
        '<m:nary><m:naryPr><m:chr m:val="∑"/></m:naryPr>'
        '<m:sub><m:r><m:t>i=1</m:t></m:r></m:sub><m:sup><m:r><m:t>n</m:t></m:r></m:sup>'
        '<m:e><m:sSub><m:e><m:r><m:t>a</m:t></m:r></m:e><m:sub><m:r><m:t>i</m:t></m:r></m:sub></m:sSub></m:e></m:nary>'
        '<m:r><m:t>=</m:t></m:r>'
        '<m:d><m:dPr><m:begChr m:val="{"/><m:endChr m:val=""/></m:dPr>'
        '<m:e><m:m><m:mr><m:e><m:r><m:t>1</m:t></m:r></m:e><m:e><m:r><m:t>2</m:t></m:r></m:e></m:mr>'
        '<m:mr><m:e><m:r><m:t>3</m:t></m:r></m:e><m:e><m:r><m:t>4</m:t></m:r></m:e></m:mr></m:m></m:e></m:d>'
        '</m:oMath></m:oMathPara>'
        '</w:p>'
        '<w:p><w:r><w:t>2. 含矢量OLE与BMP转换</w:t></w:r>'
        '<w:r><w:pict><v:shape><v:imagedata r:id="rId2"/></v:shape></w:pict></w:r>'
        '<w:r><w:drawing><a:blip r:embed="rId3"/></w:drawing></w:r>'
        '</w:p>'
        '</w:body></w:document>'
    )
    rels_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/fig1.png"/>'
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/ole.wmf"/>'
        '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="/word/media/fig2.bmp"/>'
        '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/customXml" Target="../customXml/item1.xml"/>'
        '</Relationships>'
    )

    docx_buf = io.BytesIO()
    with zipfile.ZipFile(docx_buf, 'w') as zf:
        zf.writestr('word/document.xml', doc_xml)
        zf.writestr('word/_rels/document.xml.rels', rels_xml)
        zf.writestr('word/media/fig1.png', png_bytes)
        zf.writestr('word/media/ole.wmf', b'\xd7\xcd\xc6\x9a' + b'\x00' * 32)
        zf.writestr('word/media/fig2.bmp', bmp_bytes)

    res = post('/docx/extract', {'data': base64.b64encode(docx_buf.getvalue()).decode()})
    assert res['paragraphs'] == 3
    assert r'\frac{x^{2}+1}{\sqrt[3]{8}}' in res['text']
    assert r'\le' in res['text'] and r'\pi' in res['text']
    assert r'$$\sum_{i=1}^{n} a_{i}=\left\{\begin{matrix}1 & 2 \\ 3 & 4\end{matrix}\right.$$' in res['text']
    assert '[IMG:img_1]' in res['text']
    assert '[IMG:img_2]' in res['text']
    assert res['stats'] == {'mathCount': 2, 'imageCount': 2, 'skippedUnsupportedImages': 1}
    assert len(res['images']) == 2
    assert res['images'][0]['id'] == 'img_1'
    assert res['images'][0]['mime'] == 'image/png'
    assert res['images'][0]['width'] == 64 and res['images'][0]['height'] == 48
    assert res['images'][0]['filename'] == 'fig1.png'
    assert res['images'][1]['id'] == 'img_2'
    assert res['images'][1]['mime'] == 'image/png'
    assert res['images'][1]['width'] == 32 and res['images'][1]['height'] == 24

    # rels 路径穿越（../secret.png）必须被硬拒绝
    traversal_buf = io.BytesIO()
    with zipfile.ZipFile(traversal_buf, 'w') as zf:
        zf.writestr(
            'word/document.xml',
            '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>hi</w:t></w:r></w:p></w:body></w:document>',
        )
        zf.writestr(
            'word/_rels/document.xml.rels',
            '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../secret.png"/>'
            '</Relationships>',
        )
    assert client.post('/docx/extract', json={'data': base64.b64encode(traversal_buf.getvalue()).decode()}).status_code == 422

    # rels XML 中包含 DTD 也必须硬拒绝
    bad_rels_dtd = io.BytesIO()
    with zipfile.ZipFile(bad_rels_dtd, 'w') as zf:
        zf.writestr(
            'word/document.xml',
            '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>hi</w:t></w:r></w:p></w:body></w:document>',
        )
        zf.writestr('word/_rels/document.xml.rels', '<!DOCTYPE rels [<!ENTITY a "b">]><Relationships/>')
    assert client.post('/docx/extract', json={'data': base64.b64encode(bad_rels_dtd.getvalue()).decode()}).status_code == 422


def test_docx_extract_supports_phone_mpo_jpeg_and_exif_orientation():
    import io
    import struct
    import zipfile

    # 构造真实手机 HDR/Gainmap MPO JPEG（含 APP2 MPF 头 + 第二帧 + EXIF Orientation=6 竖拍旋转）
    primary_img = Image.new('RGB', (80, 40), 'navy')
    exif = primary_img.getexif()
    exif[274] = 6  # Rotate 90 CW -> 期望转正为 40x80
    primary_buf = io.BytesIO()
    primary_img.save(primary_buf, format='JPEG', exif=exif.tobytes())
    primary_jpg = primary_buf.getvalue()

    secondary_buf = io.BytesIO()
    Image.new('RGB', (40, 20), 'gray').save(secondary_buf, format='JPEG')
    secondary_jpg = secondary_buf.getvalue()

    # 在 SOI (FF D8) 之后注入标准 MPF APP2 段，确保 Pillow 识别为 format == 'MPO'
    # MPF TIFF header (little-endian): II, 42, offset=8, 2 entries (MPFVersion 0xB000, NumberOfImages 0xB001, MPEntry 0xB002)
    mp_entries_offset = 8 + 2 + 3 * 12 + 4
    mpf_tiff_prefix_len = mp_entries_offset + 2 * 16
    app2_payload_len = 4 + mpf_tiff_prefix_len  # 'MPF\0' + TIFF
    app2_segment_len = 2 + 2 + app2_payload_len  # marker + len + payload
    # 估算第二帧相对 TIFF 头起始位置的偏移：主图长度 + 插入的 APP2 段长度 - (SOI 2 + APP2 marker/len/MPF\0 8)
    primary_total_size = len(primary_jpg) + app2_segment_len
    second_offset_from_tiff = primary_total_size - 10
    mp_entry_1 = struct.pack('<IIII', 0x00030000, primary_total_size, 0, 0)
    mp_entry_2 = struct.pack('<IIII', 0x00000000, len(secondary_jpg), second_offset_from_tiff, 0)
    tiff = (
        b'II'
        + struct.pack('<HIH', 42, 8, 3)
        + struct.pack('<HHII', 0xB000, 7, 4, int.from_bytes(b'0100', 'little'))
        + struct.pack('<HHII', 0xB001, 4, 1, 2)
        + struct.pack('<HHII', 0xB002, 7, 32, mp_entries_offset)
        + struct.pack('<I', 0)
        + mp_entry_1
        + mp_entry_2
    )
    mpf_payload = b'MPF\x00' + tiff
    app2 = b'\xff\xe2' + struct.pack('>H', len(mpf_payload) + 2) + mpf_payload
    mpo_bytes = primary_jpg[:2] + app2 + primary_jpg[2:] + secondary_jpg

    with Image.open(io.BytesIO(mpo_bytes)) as check_im:
        assert check_im.format == 'MPO'

    doc_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<w:document '
        'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
        'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        '<w:body><w:p><w:r><w:t>1. 手机竖拍配图题</w:t></w:r>'
        '<w:r><w:drawing><a:blip r:embed="rId1"/></w:drawing></w:r>'
        '</w:p></w:body></w:document>'
    )
    rels_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/iphone_hdr.jpg"/>'
        '</Relationships>'
    )
    docx_buf = io.BytesIO()
    with zipfile.ZipFile(docx_buf, 'w') as zf:
        zf.writestr('word/document.xml', doc_xml)
        zf.writestr('word/_rels/document.xml.rels', rels_xml)
        zf.writestr('word/media/iphone_hdr.jpg', mpo_bytes)

    res = post('/docx/extract', {'data': base64.b64encode(docx_buf.getvalue()).decode()})
    assert '[IMG:img_1]' in res['text']
    assert res['stats'] == {'mathCount': 0, 'imageCount': 1, 'skippedUnsupportedImages': 0}
    assert len(res['images']) == 1
    out_img = res['images'][0]
    assert out_img['mime'] == 'image/jpeg'
    assert out_img['width'] == 40 and out_img['height'] == 80
    with Image.open(io.BytesIO(base64.b64decode(out_img['data']))) as decoded:
        assert decoded.format == 'JPEG'
        assert decoded.size == (40, 80)


def test_step_chain_algebraic_simplification():
    res = post('/math/step-chain', {
        'steps': ['(x+1)^2 - 1', 'x^2 + 2x + 1 - 1', 'x^2 + 2x'],
        'variables': ['x'],
    })
    assert res['all_equivalent'] is True
    assert res['first_error_index'] is None
    assert 'error' not in res
    assert len(res['transitions']) == 2
    for idx, tr in enumerate(res['transitions']):
        assert tr == {'from_index': idx, 'to_index': idx + 1, 'equivalent': True}
        assert 'counterexample' not in tr and 'error' not in tr


def test_step_chain_equation_sign_error_and_subsequent_valid_step():
    res = post('/math/step-chain', {
        'steps': ['2x - 3 = 5', '2x = 2', 'x = 1'],
        'variables': ['x'],
    })
    assert res['all_equivalent'] is False
    assert res['first_error_index'] == 2
    assert 'error' not in res
    t0, t1 = res['transitions']
    assert t0['from_index'] == 0 and t0['to_index'] == 1
    assert t0['equivalent'] is False
    assert 'counterexample' in t0 and t0['counterexample']['x'] in (1.0, 4.0)
    assert 'error' not in t0
    assert t1 == {'from_index': 1, 'to_index': 2, 'equivalent': True}


def test_step_chain_lost_roots_and_extraneous_roots():
    # 开方漏负根
    sqrt_miss = post('/math/step-chain', {'steps': ['x^2 = 4', 'x = 2']})
    assert sqrt_miss['all_equivalent'] is False
    assert sqrt_miss['first_error_index'] == 2
    assert sqrt_miss['transitions'][0]['equivalent'] is False
    assert sqrt_miss['transitions'][0]['counterexample'] == {'x': -2.0}

    # 同除可能为 0 的因式丢根
    div_zero = post('/math/step-chain', {'steps': ['x*(x-1) = 0', 'x - 1 = 0']})
    assert div_zero['all_equivalent'] is False
    assert div_zero['first_error_index'] == 2
    assert div_zero['transitions'][0]['equivalent'] is False
    assert div_zero['transitions'][0]['counterexample'] == {'x': 0.0}

    # 乘去分母引入增根
    extraneous = post('/math/step-chain', {'steps': [r'\frac{x}{x-1} = \frac{1}{x-1}', 'x = 1']})
    assert extraneous['all_equivalent'] is False
    assert extraneous['first_error_index'] == 2
    assert extraneous['transitions'][0]['equivalent'] is False
    assert extraneous['transitions'][0]['counterexample'] == {'x': 1.0}

    # 表达式化简丢失定义域约束
    expr_dom = post('/math/step-chain', {'steps': [r'\frac{x^2 - 1}{x - 1}', 'x + 1']})
    assert expr_dom['all_equivalent'] is False
    assert expr_dom['first_error_index'] == 2
    assert expr_dom['transitions'][0]['counterexample'] == {'x': 1.0}


def test_step_chain_latex_fractions_radicals_and_multivariable():
    frac = post('/math/step-chain', {'steps': [r'\frac{2x}{2} = 3', 'x = 3']})
    assert frac['all_equivalent'] is True
    assert frac['first_error_index'] is None

    rad_ok = post('/math/step-chain', {'steps': [r'\sqrt{x+1} = 2', 'x + 1 = 4', 'x = 3']})
    assert rad_ok['all_equivalent'] is True
    assert rad_ok['first_error_index'] is None

    rad_bad = post('/math/step-chain', {'steps': [r'\sqrt{x+1} = -2', 'x + 1 = 4', 'x = 3']})
    assert rad_bad['all_equivalent'] is False
    assert rad_bad['first_error_index'] == 2
    assert rad_bad['transitions'][0]['counterexample'] == {'x': 3.0}
    assert rad_bad['transitions'][1]['equivalent'] is True

    mv_ok = post('/math/step-chain', {
        'steps': ['2x + 3y = 6', '4x + 6y = 12', '6y = 12 - 4x'],
        'variables': ['x', 'y'],
    })
    assert mv_ok['all_equivalent'] is True
    assert mv_ok['first_error_index'] is None

    mv_bad = post('/math/step-chain', {
        'steps': ['2x + 3y = 6', '2x + 3y = 5'],
        'variables': ['x', 'y'],
    })
    assert mv_bad['all_equivalent'] is False
    assert mv_bad['first_error_index'] == 2
    ce = mv_bad['transitions'][0]['counterexample']
    assert abs((2 * ce['x'] + 3 * ce['y'] - 6) * (2 * ce['x'] + 3 * ce['y'] - 5)) < 1e-9
    assert (2 * ce['x'] + 3 * ce['y'] - 6) != (2 * ce['x'] + 3 * ce['y'] - 5)


def test_step_chain_unparseable_and_mixed_steps_fail_conservatively_without_stopping():
    # 中间夹杂中文说明，保守返回 None 而不崩，并继续检查后续步骤
    res = post('/math/step-chain', {
        'steps': ['(x+1)^2 - 1', '由完全平方公式展开可得', 'x^2 + 2x + 1 - 1', 'x^2 + 2x'],
    })
    assert res['all_equivalent'] is None
    assert res['first_error_index'] is None
    assert len(res['transitions']) == 3
    assert res['transitions'][0]['equivalent'] is None and res['transitions'][0]['error']
    assert res['transitions'][1]['equivalent'] is None and res['transitions'][1]['error']
    assert res['transitions'][2] == {'from_index': 2, 'to_index': 3, 'equivalent': True}

    # 开头不可解析，但后面存在实质性错误步骤 -> 准确检出 first_error_index
    res2 = post('/math/step-chain', {
        'steps': ['解：移项得', '2x - 3 = 5', '2x = 2', 'x = 1'],
    })
    assert res2['all_equivalent'] is False
    assert res2['first_error_index'] == 3
    assert res2['transitions'][0]['equivalent'] is None and res2['transitions'][0]['error']
    assert res2['transitions'][1]['equivalent'] is False
    assert res2['transitions'][2]['equivalent'] is True

    # 等式与表达式混合 / 近似符号保守返回 None；不等式与 ± 现已支持精确验算
    mixed = post('/math/step-chain', {'steps': ['2x = 4', 'x + 1', '1 + x']})
    assert mixed['all_equivalent'] is None
    assert mixed['first_error_index'] is None
    assert mixed['transitions'][0]['equivalent'] is None and mixed['transitions'][0]['error']
    assert mixed['transitions'][1]['equivalent'] is True

    approx = post('/math/step-chain', {'steps': [r'x \approx 3.14', 'x = 3.14']})
    assert approx['all_equivalent'] is None
    assert approx['first_error_index'] is None
    assert approx['transitions'][0]['equivalent'] is None and approx['transitions'][0]['error']

    ineq = post('/math/step-chain', {'steps': [r'2x \le 4', r'x \le 2']})
    assert ineq['all_equivalent'] is True
    assert ineq['first_error_index'] is None

    pm = post('/math/step-chain', {'steps': ['x^2 = 4', r'x = \pm 2']})
    assert pm['all_equivalent'] is True
    assert pm['first_error_index'] is None


def test_step_chain_complex_domain():
    res = post('/math/step-chain', {'steps': ['x^2 = -1', 'x = I'], 'domain': 'complex'})
    assert res['all_equivalent'] is False
    assert res['first_error_index'] == 2
    assert res['transitions'][0]['equivalent'] is False
    assert 'counterexample' not in res['transitions'][0]

    ok = post('/math/step-chain', {'steps': [r'\sqrt{-1}', 'I'], 'domain': 'complex'})
    assert ok['all_equivalent'] is True
    assert ok['first_error_index'] is None


def test_step_chain_input_validation():
    assert client.post('/math/step-chain', json={'steps': ['x = 1']}).status_code == 422
    assert client.post('/math/step-chain', json={'steps': []}).status_code == 422
    assert client.post('/math/step-chain', json={'steps': ['x = 1'] * 21}).status_code == 422
    assert client.post('/math/step-chain', json={'steps': ['', 'x = 1']}).status_code == 422
    assert client.post('/math/step-chain', json={'steps': ['x' * 1201, 'x']}).status_code == 422
    assert client.post('/math/step-chain', json={'steps': ['x = 1\x00', 'x = 1']}).status_code == 422
    assert client.post('/math/step-chain', json={'steps': ['x = 1', 'x = 1'], 'variables': ['1x']}).status_code == 422
    assert client.post('/math/step-chain', json={'steps': ['x = 1', 'x = 1'], 'variables': ['x\n']}).status_code == 422
    assert client.post('/math/step-chain', json={'steps': ['x = 1', 'x = 1'], 'variables': ['a' * 25]}).status_code == 422
    assert client.post('/math/step-chain', json={'steps': ['x = 1', 'x = 1'], 'variables': [f'v{i}' for i in range(9)]}).status_code == 422
    assert client.post('/math/step-chain', json={'steps': ['x = 1', 'x = 1'], 'domain': 'integer'}).status_code == 422

    # 未知字段返回脱敏 422，且绝不回显原始学生步骤
    secret_step = 'STUDENT_SECRET_STEP_999 = 1'
    extra_res = client.post('/math/step-chain', json={'steps': [secret_step, 'x = 1'], 'extra': True})
    assert extra_res.status_code == 422
    assert secret_step not in extra_res.text
    assert client.post('/math/verify', json={'student_latex': 'x', 'reference_latex': 'x', 'extra': 1}).status_code == 422
    assert client.post('/math/script', json={'script': '1+1', 'extra': 1}).status_code == 422

    # 超过 64 KiB 入站字节预算返回 413
    oversized = '{"steps": ["' + ('x' * 70_000) + '", "x"]}'
    big_res = client.post('/math/step-chain', content=oversized, headers={'content-type': 'application/json'})
    assert big_res.status_code == 413


def test_step_chain_subscript_and_declared_implicit_mul():
    # Astra P1-4 实测例 1：LaTeX 与纯文本下标统一规范化
    sub_res = post('/math/step-chain', {'steps': [r'x_{1} = 2', 'x_1 = 2']})
    assert sub_res['all_equivalent'] is True
    assert sub_res['first_error_index'] is None
    assert sub_res['transitions'] == [{'from_index': 0, 'to_index': 1, 'equivalent': True}]

    # Astra P1-4 实测例 2：显式声明 variables 时，xy = 1 与 x*y = 1 等价，不引入第三变量
    mul_res = post('/math/step-chain', {'steps': ['xy = 1', 'x*y = 1'], 'variables': ['x', 'y']})
    assert mul_res['all_equivalent'] is True
    assert mul_res['first_error_index'] is None

    # 显式声明的下标变量与另一变量组成隐式乘积：先精确命中声明名，再做唯一分词
    sub_mul = post('/math/step-chain', {'steps': ['x_1y = 2', 'x_1*y = 2'], 'variables': ['x_1', 'y']})
    assert sub_mul['all_equivalent'] is True
    assert sub_mul['first_error_index'] is None

    # 未声明 variables 时，x_1y 存在下标/隐式乘积歧义，保守返回 None 绝不构造伪反例误判 False
    undeclared_sub_mul = post('/math/step-chain', {'steps': ['x_1y = 2', 'x_1*y = 2']})
    assert undeclared_sub_mul['all_equivalent'] is None
    assert undeclared_sub_mul['first_error_index'] is None
    assert 'counterexample' not in undeclared_sub_mul['transitions'][0]

    # LaTeX 分支同样保护已声明多字符变量（ab / v0 / x1 / ab_1 / ab_{1}），避免被拆成乘积构造伪反例
    for steps, vars_ in [
        (['ab = 1', r'\frac{ab}{1} = 1'], ['ab']),
        ([r'\frac{v0}{2} = 1', 'v0 = 2'], ['v0']),
        (['{x1} + 1 = 3', 'x1 = 2'], ['x1']),
        ([r'\frac{ab_1}{2} = 1', 'ab_1 = 2'], ['ab_1']),
        ([r'\frac{ab_{1}}{2} = 1', 'ab_1 = 2'], ['ab_1']),
    ]:
        r = post('/math/step-chain', {'steps': steps, 'variables': vars_})
        assert r['all_equivalent'] is True, (steps, vars_, r)
        assert r['first_error_index'] is None

    # 同时声明 ab 与 a,b 时，LaTeX 连续写 ab 无法区分单变量与乘积，保守返回 None 且不构造反例
    ambig_latex = post('/math/step-chain', {'steps': ['ab = 1', r'\frac{ab}{1} = 1'], 'variables': ['ab', 'a', 'b']})
    assert ambig_latex['all_equivalent'] is None
    assert ambig_latex['first_error_index'] is None
    assert 'counterexample' not in ambig_latex['transitions'][0]

    # 精确小数：AST 与 LaTeX 均不得经 IEEE-754 float 舍入误报等价；且舍入后不再成立的反例必须省略
    dec_diff = post('/math/step-chain', {'steps': ['1/10', '0.10000000000000001']})
    assert dec_diff['all_equivalent'] is False
    assert dec_diff['first_error_index'] == 2
    dec_eq_false = post('/math/step-chain', {'steps': ['x = 0.10000000000000001', '0 = 1']})
    assert dec_eq_false['all_equivalent'] is False
    assert dec_eq_false['first_error_index'] == 2
    assert 'counterexample' not in dec_eq_false['transitions'][0]
    dec_eq = post('/math/step-chain', {'steps': [r'\frac{3}{10}', r'\frac{0.1 + 0.2}{1}']})
    assert dec_eq['all_equivalent'] is True
    assert dec_eq['first_error_index'] is None

    # 非 /math/* 路由收到孤立 UTF-16 代理项时返回 422 而非未捕获 UnicodeEncodeError 500
    surrogate_res = client.post(
        '/pdf/annotate',
        content=b'{"data":"AA==","mime":"application/pdf","marks":[{"page":1,"text":"bad\\ud835"}]}',
        headers={'content-type': 'application/json'},
    )
    assert surrogate_res.status_code == 422

    # 歧义未声明多字符变量保守返回 None，绝不误判 False
    ambig = post('/math/step-chain', {'steps': ['xz = 1', 'x*z = 1'], 'variables': ['x', 'y']})
    assert ambig['all_equivalent'] is None
    assert ambig['first_error_index'] is None

    # 长 Unicode UTF-8 步骤链在 IPC 字节框架下完整读取不截断
    long_cn = '解：由题意得' + ('计算步骤说明' * 180)
    assert len(long_cn) <= 1200
    unicode_res = post('/math/step-chain', {'steps': [long_cn] * 12 + ['2x = 4', 'x = 2']})
    assert 'error' not in unicode_res
    assert unicode_res['transitions'][-1]['equivalent'] is True


def test_legal_scan_upload_exports_compact_a4_jpeg_and_merge_still_supports_large_pdfs():
    # Two noisy scans fit the advertised 32 MiB upload budget; bitmap /pdf/annotate
    # now normalizes them to A4 coordinates with quality=86 JPEG so output stays compact.
    import os
    documents = []
    original_bytes = 0
    for index in range(2):
        image = Image.frombytes('RGB', (2100, 2600), os.urandom(2100 * 2600 * 3))
        source = BytesIO()
        image.save(source, 'PNG')
        raw = source.getvalue()
        assert len(raw) <= 20 * 1024 * 1024
        original_bytes += len(raw)
        result = post('/pdf/annotate', {
            'data': base64.b64encode(raw).decode(), 'mime': 'image/png',
            'annotations': [{'page': 1, 'text': f'Scan {index + 1}'}],
        })
        documents.append(result['pdf'])
    assert original_bytes <= 32 * 1024 * 1024
    merged = base64.b64decode(post('/pdf/merge', {'documents': documents})['pdf'])
    # Compact JPEG export stays far below the old 32MB lossless-PNG blowup.
    assert len(merged) < 12_000_000
    with pdf.open(stream=merged, filetype='pdf') as result:
        assert len(result) == 2
        assert max(result[0].rect.width, result[0].rect.height) <= 842.5
        assert 'Scan 1' in result[0].get_text()
        assert 'Scan 2' in result[1].get_text()


def test_pdf_render_segmented_page_range_and_over_budget_detail(monkeypatch):
    import app as module

    with pdf.open() as doc:
        for idx in range(5):
            p = doc.new_page(width=200, height=260)
            p.insert_text((30, 50), f'Page {idx + 1}')
        raw = doc.tobytes()
    b64 = base64.b64encode(raw).decode()

    seg = post('/pdf/render', {'data': b64, 'mime': 'application/pdf', 'start_page': 2, 'end_page': 4})
    assert seg['page_count'] == 5
    assert [p['page'] for p in seg['pages']] == [2, 3, 4]

    tail = post('/pdf/render', {'data': b64, 'mime': 'application/pdf', 'start_page': 4, 'end_page': 10})
    assert tail['page_count'] == 5
    assert [p['page'] for p in tail['pages']] == [4, 5]

    assert client.post('/pdf/render', json={'data': b64, 'mime': 'application/pdf', 'start_page': 6, 'end_page': 7}).status_code == 422
    assert client.post('/pdf/render', json={'data': b64, 'mime': 'application/pdf', 'start_page': 4, 'end_page': 2}).status_code == 422

    monkeypatch.setattr(module, 'RENDER_BYTES', 1024)
    over = client.post('/pdf/render', json={'data': b64, 'mime': 'application/pdf'})
    assert over.status_code == 422
    assert over.json()['detail'] == 'render output exceeds limit'


def test_pdf_with_bom_and_pjl_preamble_opens_cleanly():
    with pdf.open() as doc:
        doc.new_page(width=300, height=400).insert_text((40, 60), 'Scanner PDF')
        raw = doc.tobytes()

    bom_pdf = b'\xef\xbb\xbf' + raw
    pjl_pdf = b'\x1b%-12345X@PJL ENTER LANGUAGE=PDF\r\n' + raw
    for variant in (bom_pdf, pjl_pdf):
        b64 = base64.b64encode(variant).decode()
        assert post('/pdf/info', {'data': b64, 'mime': 'application/pdf'})['page_count'] == 1
        rendered = post('/pdf/render', {'data': b64, 'mime': 'application/pdf'})
        assert rendered['page_count'] == 1
        annotated = post('/pdf/annotate', {'data': b64, 'mime': 'application/pdf', 'annotations': [{'page': 1, 'text': '✓ 5/5'}]})
        with pdf.open(stream=base64.b64decode(annotated['pdf']), filetype='pdf') as out:
            assert 'Scanner PDF' in out[0].get_text()
            assert '5/5' in out[0].get_text()

    too_far = b' ' * 1025 + raw
    res = client.post('/pdf/info', json={'data': base64.b64encode(too_far).decode(), 'mime': 'application/pdf'})
    assert res.status_code == 422
    assert res.json()['detail'] == 'invalid PDF header'


def test_detailed_long_chinese_annotation_wraps_with_readable_font_on_a4_page():
    with pdf.open() as src:
        src.new_page(width=595, height=842)
        b64 = base64.b64encode(src.tobytes()).decode()

    long_mark = '× 12：0/8｜[计算错误] 移项化简过程中符号处理失误导致后续联立方程组解集完全偏离，请重新核对移项变号并完整补写分类讨论步骤，最终检验增根情况。'
    assert len(long_mark) <= 150
    out = post(
        '/pdf/annotate',
        {
            'data': b64,
            'mime': 'application/pdf',
            'header': '总分：72/100',
            'annotations': [{'page': 1, 'anchorY': 450, 'text': long_mark}],
        },
    )
    with pdf.open(stream=base64.b64decode(out['pdf']), filetype='pdf') as doc:
        p = doc[0]
        annot_lines = [
            line
            for block in p.get_text('dict')['blocks']
            for line in block.get('lines', [])
            if '总分' not in ''.join(x['text'] for x in line['spans'])
        ]
        assert len(annot_lines) >= 3
        for line in annot_lines:
            assert line['dir'] == (1.0, 0.0)
            assert p.rect.contains(pdf.Rect(line['bbox']))
            for span in line['spans']:
                assert span['size'] >= 8.0
        assert ''.join(s['text'] for line in annot_lines for s in line['spans']) == long_mark[1:]
        # Wrapped detailed comment draws a light callout box + red cross vector strokes.
        assert len(p.get_drawings()) >= 3


def test_pdf_queue_admits_more_than_five_and_docx_uses_independent_slot(monkeypatch):
    import asyncio
    import io
    from threading import Event
    import zipfile
    import httpx
    import app as module

    with pdf.open() as doc:
        doc.new_page(width=80, height=100).insert_text((10, 30), 'Queued')
        pdf_body = {'data': base64.b64encode(doc.tobytes()).decode(), 'mime': 'application/pdf'}

    docx_buf = io.BytesIO()
    with zipfile.ZipFile(docx_buf, 'w') as zf:
        zf.writestr(
            'word/document.xml',
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
            '<w:body><w:p><w:r><w:t>独立并发队列测试</w:t></w:r></w:p></w:body></w:document>',
        )
    docx_body = {'data': base64.b64encode(docx_buf.getvalue()).decode()}

    entered, release = Event(), Event()
    original_open = module.open_document

    def slow_first(*args, **kwargs):
        if not entered.is_set():
            entered.set()
            assert release.wait(5)
        return original_open(*args, **kwargs)

    monkeypatch.setattr(module, 'open_document', slow_first)

    async def exercise():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as c:
            # Launch 8 concurrent PDF requests (> old limit of 5, well within new limit of 24).
            first = asyncio.create_task(c.post('/pdf/info', json=pdf_body))
            assert await asyncio.to_thread(entered.wait, 2)
            queued = [asyncio.create_task(c.post('/pdf/info', json=pdf_body)) for _ in range(7)]
            await asyncio.sleep(0.05)

            # While PDF slot is blocked, /docx/extract must complete immediately on its independent slot!
            docx_res = await asyncio.wait_for(c.post('/docx/extract', json=docx_body), timeout=2.0)
            assert docx_res.status_code == 200
            assert '独立并发队列测试' in docx_res.json()['text']

            release.set()
            results = await asyncio.gather(first, *queued)
            for r in results:
                assert r.status_code == 200, r.text
                assert r.json()['page_count'] == 1

    asyncio.run(exercise())


def test_pdf_render_never_enlarges_low_res_bitmaps_while_scaling_vector_pdfs():
    # 1. 低分位图（600×800 微信截图等）：full 与 preview 均严禁插值放大，严格保持 <= 600×800
    low_img = Image.new('RGB', (600, 800), 'white')
    low_buf = BytesIO()
    low_img.save(low_buf, 'PNG')
    low_res = post('/pdf/render', {'data': base64.b64encode(low_buf.getvalue()).decode(), 'mime': 'image/png'})
    assert low_res['page_count'] == 1
    p_low = low_res['pages'][0]
    assert p_low['width'] == 600 and p_low['height'] == 800
    assert p_low['matrix'] == [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]
    with Image.open(BytesIO(base64.b64decode(p_low['full']))) as full_im:
        assert full_im.size == (600, 800)
    with Image.open(BytesIO(base64.b64decode(p_low['preview']))) as prev_im:
        assert prev_im.size == (600, 800)

    # 2. 超大位图（3000×2000 手机拍照）：按比例下采样至 2400 / 1600
    hi_img = Image.new('RGB', (3000, 2000), 'white')
    hi_buf = BytesIO()
    hi_img.save(hi_buf, 'JPEG')
    hi_res = post('/pdf/render', {'data': base64.b64encode(hi_buf.getvalue()).decode(), 'mime': 'image/jpeg'})
    p_hi = hi_res['pages'][0]
    assert max(p_hi['width'], p_hi['height']) == 2400
    with Image.open(BytesIO(base64.b64decode(p_hi['preview']))) as prev_hi:
        assert max(prev_hi.size) == 1600

    # 3. 矢量 A4 PDF（595×842 pt）：正常按 2400px / 1600px 高清光栅化
    with pdf.open() as doc:
        page = doc.new_page(width=595, height=842)
        page.insert_text((72, 72), 'Vector A4 Exam')
        pdf_b64 = base64.b64encode(doc.tobytes()).decode()
    pdf_res = post('/pdf/render', {'data': pdf_b64, 'mime': 'application/pdf'})
    p_pdf = pdf_res['pages'][0]
    assert max(p_pdf['width'], p_pdf['height']) == 2400
    with Image.open(BytesIO(base64.b64decode(p_pdf['preview']))) as prev_pdf:
        assert max(prev_pdf.size) == 1600
