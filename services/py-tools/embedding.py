"""Local lexical features and optional native semantic encoder."""
import hashlib
import math
import os
import re
import unicodedata
from threading import Lock

EMBED_DIM = 1536
_fastembed_model = None
_fastembed_name = None
_fastembed_lock = Lock()


def local_features(text: str) -> dict:
    global _fastembed_model, _fastembed_name
    name = os.environ.get('LOCAL_EMBED_MODEL', '').strip()
    if not name:
        return {'embedding': _local_hash_embed(text), 'engine': 'lexical_hash:v3:1536',
                'kind': 'lexical_hash', 'dimensions': EMBED_DIM}
    with _fastembed_lock:
        try:
            if _fastembed_name != name:
                from fastembed import TextEmbedding
                _fastembed_model = TextEmbedding(model_name=name)
                _fastembed_name = name
            vec = _align_vector(list(next(_fastembed_model.embed([text]))))
        except Exception as exc:
            raise RuntimeError('local encoder unavailable') from exc
    return {'embedding': vec, 'engine': f'fastembed:v3:{name}', 'kind': 'semantic', 'dimensions': len(vec)}


def _align_vector(raw: list[float]) -> list[float]:
    arr = [float(x) for x in raw]
    if len(arr) != EMBED_DIM or not all(math.isfinite(x) for x in arr):
        raise ValueError('invalid vector dimension or value')
    norm = math.sqrt(sum(v * v for v in arr))
    if norm <= 0 or not math.isfinite(norm):
        raise ValueError('invalid vector norm')
    return [v / norm for v in arr]


_TOKEN_RE = re.compile(r'\\[a-zA-Z]+|[a-zA-Z0-9]+|[\u4e00-\u9fff]+|[+\-*/=<>^_(){}\[\],]')
_SUPER = '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿⁱ'
_SUB = '₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₒₓₕₖₗₘₙₚₛₜ'
_SCRIPTS = re.compile(f'[{_SUPER}]+|[{_SUB}]+')


def _normalize_search_text(text: str) -> str:
    # Expand Unicode scripts before NFKC flattens the literal digits.
    def script(m):
        marker = '^' if m[0][0] in _SUPER else '_'
        return marker + '{' + m[0] + '}'

    s = unicodedata.normalize('NFKC', _SCRIPTS.sub(script, text))
    s = s.replace('−', '-').replace('×', '*').replace('÷', '/')
    s = re.sub(r'\\[dt]frac(?![A-Za-z])', r'\\frac', s)
    s = re.sub(r'\\(?:left|right|displaystyle|quad|qquad)(?![A-Za-z])|\\[,;!]', '', s)
    s = re.sub(r'\\times(?![A-Za-z])', '*', s)
    s = re.sub(r'\\div(?![A-Za-z])', '/', s)
    s = s.replace('$', '')
    s = re.sub(r'\\[\\^_]|[\^_][a-zA-Z0-9]',
               lambda m: m[0] if m[0].startswith('\\') else m[0][0] + '{' + m[0][1] + '}', s)
    return re.sub(r'\s+', ' ', s).strip()


def _local_hash_embed(text: str) -> list[float]:
    """Order-sensitive lexical projection. Never label this as a semantic encoder."""
    norm_text = _normalize_search_text(text)
    features: dict[str, float] = {}
    tokens = _TOKEN_RE.findall(norm_text)
    for i, tok in enumerate(tokens):
        for size in (2, 3):
            if i + size <= len(tokens):
                key = 'seq:' + '\x1f'.join(tokens[i:i + size])
                features[key] = features.get(key, 0.0) + 2.0
        if '\u4e00' <= tok[0] <= '\u9fff':
            n = len(tok)
            for ch in tok:
                features['c1:' + ch] = features.get('c1:' + ch, 0.0) + 0.6
            for i in range(n - 1):
                bg = 'c2:' + tok[i:i + 2]
                features[bg] = features.get(bg, 0.0) + 1.4
            for i in range(n - 2):
                tg = 'c3:' + tok[i:i + 3]
                features[tg] = features.get(tg, 0.0) + 1.8
        elif tok.startswith('\\'):
            features['m:' + tok] = features.get('m:' + tok, 0.0) + 1.6
        else:
            features['w:' + tok] = features.get('w:' + tok, 0.0) + 1.2
    if not features:
        features['fallback:' + (norm_text[:64] or '_')] = 1.0
    vec = [0.0] * EMBED_DIM
    for feat, count in features.items():
        weight = 1.0 + math.log(count)
        digest = hashlib.sha256(feat.encode('utf-8')).digest()
        v1 = int.from_bytes(digest[0:4], 'little')
        v2 = int.from_bytes(digest[4:8], 'little')
        vec[v1 % EMBED_DIM] += (-1.0 if (v1 & 0x10000) else 1.0) * weight
        vec[v2 % EMBED_DIM] += (-1.0 if (v2 & 0x10000) else 1.0) * weight * 0.5
    return _align_vector(vec)
