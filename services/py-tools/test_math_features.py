from time import perf_counter

from fastapi.testclient import TestClient
from app import app
from diagram_sandbox import heavy_quota

client = TestClient(app)


def features(text):
    response = client.post('/math/features', json={'text': text, 'key': 'sample'})
    assert response.status_code == 200
    return response.json()


def test_features():
    assert client.get('/capabilities').json()['math']['revision'] == features('x')['revision']
    assert features('x²') == features('x^2')
    assert features('x₁') == features('x_1')
    assert features('x²−4x+3')['template'] == features('x^2-6x+5')['template']
    for a, b in [('x-2', '2-x'), (r'\frac{a}{b}', r'\frac{b}{a}'),
                 ('x', 'X'), ('求最小值', '求最大值'), ('x∈[1,3)', 'x∈(1,3]')]:
        assert not features(a)['warnings']
        assert features(a)['math_keys'] != features(b)['math_keys']
    for raw in [r'\frac{x²}', '(x-2', 'x^']:
        assert features(raw)['warnings'] and features(raw)['normalized_text'] == raw


def test_features_use_embed_budget():
    text = '题' * 32000
    assert features(text)['normalized_text'] == text
    assert client.post('/math/features', json={'text': text + '题'}).status_code == 422
    assert client.post('/math/features', json={'text': text * 4}).status_code == 413


def test_features_bypass_saturated_heavy_quota(monkeypatch):
    monkeypatch.setattr(heavy_quota, 'GLOBAL_HEAVY_CONCURRENCY', 0)
    monkeypatch.setattr(heavy_quota, 'GLOBAL_HEAVY_WAIT_SEC', 0)
    assert features('x')['normalized_text'] == 'x'
    response = client.post('/math/verify', json={})
    assert response.status_code == 503
    assert response.json()['error_code'] == 'SANDBOX_BUSY'


def test_interval_comma_belongs_to_innermost_brackets():
    for raw in ('([1,2)]', '((1,2]]'):
        assert features(raw)['warnings'] == ['unparsed']
    assert not features('([1,2),3]')['warnings']
    nested = '(' * 15999 + ',' + ']' * 15999
    start = perf_counter()
    assert features(nested)['warnings'] == ['unparsed']
    assert perf_counter() - start < 0.5


def test_strict_input():
    for body in ({'text': 'x', 'extra': True}, {'text': 'a\x00b'}, {'text': 'x', 'key': '\x00'}):
        assert client.post('/math/features', json=body).status_code == 422
