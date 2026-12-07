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
    (r"x'\sqrt{4}", '2*x', 'real', None),
    (r'x^{\prime}\sqrt{4}', '2*x', 'real', None),
    (r'\overline{x}\sqrt{4}', '2*x', 'real', None),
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
        hits=[line for block in p.get_text('dict')['blocks'] for line in block.get('lines',[]) if '待核对' in ''.join(x['text'] for x in line['spans'])]
        assert len(hits)==1 and hits[0]['dir']==(1.0,0.0)
        assert ''.join(s['text'] for s in hits[0]['spans']) == text
        assert p.rect.contains(pdf.Rect(hits[0]['bbox']))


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


def test_local_embed_returns_normalized_1536_vector_with_semantic_similarity():
    import math
    a = post('/embed/local', {'text': '已知函数 f(x) = x^2 - 2x + 1，求最小值'})
    b = post('/embed/local', {'text': '求二次函数 f(x) = x^2 - 2x + 1 的最小值'})
    c = post('/embed/local', {'text': '化学实验室制取氧气的方法与方程式'})
    assert len(a['embedding']) == 1536
    assert a['engine'] == 'local-sha256-1536'
    assert math.isclose(sum(v * v for v in a['embedding']), 1.0, rel_tol=1e-4)
    sim_ab = sum(x * y for x, y in zip(a['embedding'], b['embedding']))
    sim_ac = sum(x * y for x, y in zip(a['embedding'], c['embedding']))
    assert sim_ab > sim_ac + 0.2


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

    # 等式与表达式混合 / 不等式 / 正负号 均保守返回 None 不误报 False
    mixed = post('/math/step-chain', {'steps': ['2x = 4', 'x + 1', '1 + x']})
    assert mixed['all_equivalent'] is None
    assert mixed['first_error_index'] is None
    assert mixed['transitions'][0]['equivalent'] is None and mixed['transitions'][0]['error']
    assert mixed['transitions'][1]['equivalent'] is True

    ineq = post('/math/step-chain', {'steps': [r'2x \le 4', r'x \le 2']})
    assert ineq['all_equivalent'] is None
    assert ineq['first_error_index'] is None
    assert ineq['transitions'][0]['equivalent'] is None and ineq['transitions'][0]['error']

    pm = post('/math/step-chain', {'steps': ['x^2 = 4', r'x = \pm 2']})
    assert pm['all_equivalent'] is None
    assert pm['first_error_index'] is None
    assert pm['transitions'][0]['equivalent'] is None and pm['transitions'][0]['error']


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


def test_legal_scan_upload_can_export_pdf_more_than_32_decimal_mb():
    # Two noisy scans fit the advertised 32 MiB upload budget, but their vector
    # annotated PDF exceeds the old 32,000,000-byte export budget.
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
    assert len(merged) > 32_000_000
    with pdf.open(stream=merged, filetype='pdf') as result:
        assert len(result) == 2
        assert 'Scan 1' in result[0].get_text()
        assert 'Scan 2' in result[1].get_text()


def test_image_crop_supports_bbox_remove_red_whiten_bg_and_rejects_invalid_bbox():
    img = Image.new('RGB', (200, 100), (242, 240, 238))
    # Draw red mark and dark diagram line inside crop region [250, 200, 750, 800] -> x:[50..150], y:[20..80]
    for x in range(60, 80):
        for y in range(30, 50):
            img.putpixel((x, y), (220, 20, 20))
    for x in range(100, 120):
        for y in range(40, 60):
            img.putpixel((x, y), (15, 15, 15))
    buf = BytesIO()
    img.save(buf, 'PNG')
    b64 = base64.b64encode(buf.getvalue()).decode()

    res = post('/image/crop', {
        'data': b64,
        'bbox': [250, 200, 750, 800],
        'remove_red': True,
        'whiten_bg': True,
    })
    assert res['width'] == 100
    assert res['height'] == 60
    cropped = Image.open(BytesIO(base64.b64decode(res['data'])))
    assert cropped.size == (100, 60)
    # Red mark pixel at (70 - 50, 40 - 20) = (20, 20) should be neutralized near white
    r, g, b = cropped.getpixel((20, 20))
    assert r > 220 and g > 220 and b > 220
    # Dark ink pixel at (110 - 50, 50 - 20) = (60, 30) should stay dark
    dr, dg, db = cropped.getpixel((60, 30))
    assert dr < 80 and dg < 80 and db < 80

    bad = client.post('/image/crop', json={'data': b64, 'bbox': [500, 200, 200, 800]})
    assert bad.status_code == 422


def test_annotate_renders_opaque_pill_badges_and_appends_a4_summary_sheet():
    # Dark wood-like background page to verify opaque white pills stay legible without changing page size
    with pdf.open() as src:
        p = src.new_page(width=420, height=595)
        p.draw_rect(p.rect, color=None, fill=(0.25, 0.14, 0.08))
        p.insert_text((30, 80), 'Exam body text', color=(0.95, 0.95, 0.95))
        data = base64.b64encode(src.tobytes()).decode()

    long_comment = (
        '整理原方程并得到 y = x + 1 + 9/(x+1) 为整数，配方得到 (x+1)² - y - xy = -9，'
        '等价于 (x+1)y = (x+1)² + 9，获整理方程的 1 分；后续需由 x+1 | 9 枚举正整数解。'
    ) * 6

    summary_items = [
        {
            'questionNo': '1',
            'page': 1,
            'verdict': 'correct',
            'scoreText': '5/5',
        },
        {
            'questionNo': '2(3)',
            'page': 1,
            'verdict': 'partial',
            'scoreText': '1/5',
            'errorTag': '思路受阻',
            'lostSteps': [
                {
                    'step': '整除分类讨论',
                    'score': 0,
                    'maxScore': 4,
                    'note': '未由 x+1 整除 9 推出 x+1 ∈ {1, 3, 9}',
                }
            ],
            'comment': long_comment,
        },
        {
            'questionNo': '3',
            'verdict': 'review',
            'scoreText': '待核/5',
            'comment': 'AI 漏判本题，请人工核对',
        },
    ]
    # Add enough items to force multi-page A4 pagination on the appended summary sheet
    for idx in range(4, 18):
        summary_items.append({
            'questionNo': str(idx),
            'page': 1,
            'verdict': 'wrong',
            'scoreText': '0/4',
            'errorTag': '计算错误',
            'comment': f'第 {idx} 题移项符号错误，导致结果 x = -3 与正确答案 x = 3 不符。' * 2,
        })

    res = post('/pdf/annotate', {
        'data': data,
        'mime': 'application/pdf',
        'header': '总分：6/65',
        'annotations': [
            {'page': 1, 'anchorY': 400, 'text': '✓ 1：5/5'},
            {'page': 1, 'anchorY': 405, 'text': '△ 2(3)：1/5'},
        ],
        'summarySheet': {
            'title': '批改评语单',
            'subtitle': '张三 · 期中数学卷',
            'totalText': '总分：6/65',
            'statsText': '共 17 题 · 全对 1 · 部分得分 1 · 错/未答 14 · 待复核 1',
            'items': summary_items,
        },
    })

    with pdf.open(stream=base64.b64decode(res['pdf']), filetype='pdf') as out:
        # Page 0 preserves original custom exam dimensions exactly; summary pages are standard A4
        assert len(out) >= 3
        exam_page = out[0]
        assert exam_page.rect.width == pytest.approx(420, abs=0.5)
        assert exam_page.rect.height == pytest.approx(595, abs=0.5)
        # Close anchorY badges should be separated vertically without overlapping
        hit1 = exam_page.search_for('5/5')[0]
        hit2 = exam_page.search_for('1/5')[0]
        assert hit2.y0 >= hit1.y1
        # Verify opaque white fill exists behind the badge on top of the dark background
        pix = exam_page.get_pixmap(dpi=72)
        white_pixels = sum(
            r > 240 and g > 240 and b > 240
            for r, g, b in zip(pix.samples[::3], pix.samples[1::3], pix.samples[2::3])
        )
        assert white_pixels > 400

        # Summary pages are standard A4 white sheets with complete untruncated feedback and page footers
        summary_text = ''
        for sp_idx in range(1, len(out)):
            sp = out[sp_idx]
            assert sp.rect.width == pytest.approx(595.28, abs=1.0)
            assert sp.rect.height == pytest.approx(841.89, abs=1.0)
            txt = sp.get_text()
            assert f'第 {sp_idx} / {len(out) - 1} 页' in txt
            summary_text += txt
        assert '批改评语单' in summary_text
        assert '张三 · 期中数学卷' in summary_text
        assert '思路受阻' in summary_text
        assert 'y = x + 1 + 9/(x+1)' in summary_text
        assert '未定位' in summary_text
        assert '第 17 题' in summary_text


def test_pdf_from_text_renders_clean_multipage_cjk_a4_pdf():
    body = '\n'.join(
        f'第 {i} 题：解方程 (x+1)² = 9，可得 x+1 = ±3，故 x = 2 或 x = -4。'
        for i in range(1, 55)
    )
    res = post('/pdf/from-text', {
        'title': '第 4 周数学作业：一元二次方程',
        'subtitle': '学生：xiaohong',
        'body': body,
    })
    with pdf.open(stream=base64.b64decode(res['pdf']), filetype='pdf') as doc:
        assert len(doc) >= 2
        full_text = ''
        for idx, page in enumerate(doc, 1):
            assert page.rect.width == pytest.approx(595.28, abs=1.0)
            assert page.rect.height == pytest.approx(841.89, abs=1.0)
            txt = page.get_text()
            assert f'学生文字作答 · 第 {idx} / {len(doc)} 页' in txt
            full_text += txt
        assert '第 4 周数学作业' in full_text
        assert '学生：xiaohong' in full_text
        assert '第 54 题' in full_text
    assert client.post('/pdf/from-text', json={'title': 'T', 'body': ''}).status_code == 422
    assert client.post('/pdf/from-text', json={'title': 'T', 'body': 'ok', 'extra': 1}).status_code == 422
