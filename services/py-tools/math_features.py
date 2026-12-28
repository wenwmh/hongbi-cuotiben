"""Ordered lexical math features. Never evaluate untrusted formulae."""
import re

from fastapi import APIRouter
from pydantic import BaseModel, ConfigDict, Field

router = APIRouter()
REVISION = 'math-v1'
SUPER = '⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺'
SUB = '₀₁₂₃₄₅₆₇₈₉₋₊'
TRANSLATION = str.maketrans(SUPER + SUB + '−（），', '0123456789-+' * 2 + '-(),')
TOKEN = re.compile(r'\\[A-Za-z]+|[一-鿿]+|\d+(?:\.\d+)?|[^\s$]')
PAIRS = {')': '(', ']': '[', '}': '{'}


class MathInput(BaseModel):
    model_config = ConfigDict(extra='forbid')

    text: str = Field(min_length=1, max_length=32000, pattern=r'^[^\x00]*$')
    key: str | None = Field(default=None, max_length=128, pattern=r'^[^\x00]*$')


@router.get('/capabilities')
def capabilities():
    return {'version': 1, 'math': {'revision': REVISION, 'maxChars': 32000},
            'endpoints': ['/math/features', '/embed/local']}


def valid_structure(tokens):
    stack = []
    closing = {}
    for i, tok in enumerate(tokens):
        if tok in PAIRS.values():
            stack.append([i, tok, False])
        elif tok == ',' and stack:
            stack[-1][2] = True
        elif tok in PAIRS:
            if not stack:
                return False
            start, opener, has_comma = stack.pop()
            # Mixed open/closed endpoints are meaningful for intervals.
            if opener != PAIRS[tok] and ('{' == opener or tok == '}' or not has_comma):
                return False
            closing[start] = i
    if stack or not tokens or tokens[-1] in ('^', '_', '+', '-', '/', '='):
        return False
    for i, tok in enumerate(tokens):
        if tok in (r'\frac', r'\dfrac', r'\tfrac'):
            arg = i + 1
            for _ in range(2):
                if arg not in closing or tokens[arg] != '{' or closing[arg] == arg + 1:
                    return False
                arg = closing[arg] + 1
    return True


@router.post('/math/features')
def features(body: MathInput):
    text = re.sub(f'[{SUPER}]+', r'^\g<0>', body.text)
    text = re.sub(f'[{SUB}]+', r'_\g<0>', text).translate(TRANSLATION)
    tokens = TOKEN.findall(text)
    result = {'key': body.key, 'revision': REVISION}
    if not valid_structure(tokens):
        return {**result, 'normalized_text': body.text, 'math_keys': [body.text],
                'template': body.text, 'warnings': ['unparsed']}
    template = ''.join('#' if t[0].isdigit() and (not i or tokens[i-1] not in ('^', '_'))
                       else t for i, t in enumerate(tokens))
    return {**result, 'normalized_text': text, 'math_keys': tokens,
            'template': template, 'warnings': []}
