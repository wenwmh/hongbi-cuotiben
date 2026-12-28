from fastapi.testclient import TestClient
from app import app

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
