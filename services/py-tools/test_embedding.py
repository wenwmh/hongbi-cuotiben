import math

import pytest

import embedding


def test_related_lexical_features_outscore_unrelated_text():
    a = embedding._local_hash_embed('已知函数 f(x) = x^2 - 2x + 1，求最小值')
    b = embedding._local_hash_embed('求二次函数 f(x) = x^2 - 2x + 1 的最小值')
    c = embedding._local_hash_embed('化学实验室制取氧气的方法与方程式')
    assert sum(x * y for x, y in zip(a, b)) > sum(x * y for x, y in zip(a, c)) + 0.2
    assert embedding._normalize_search_text(r'\dfrac{a}{b}−c') == r'\frac{a}{b}-c'


@pytest.mark.parametrize('raw', [[1.0], [1.0] * 1537, [0.0] * 1536,
                                  [1.0] * 1535 + [math.nan], [1.0] * 1535 + [math.inf]])
def test_invalid_encoder_output_is_rejected(raw):
    with pytest.raises(ValueError):
        embedding._align_vector(raw)


def test_configured_local_encoder_never_returns_hash(monkeypatch):
    class FakeEncoder:
        def embed(self, texts):
            yield [1.0] * 1536

    monkeypatch.setenv('LOCAL_EMBED_MODEL', 'fixture')
    monkeypatch.setattr(embedding, '_fastembed_name', 'fixture')
    monkeypatch.setattr(embedding, '_fastembed_model', FakeEncoder())
    result = embedding.local_features('x')
    assert result['kind'] == 'semantic'
    assert result['engine'] == 'fastembed:v3:fixture'
    monkeypatch.setattr(embedding, '_fastembed_model', None)
    with pytest.raises(RuntimeError):
        embedding.local_features('x')
