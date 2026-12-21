"""Canonical SceneGraph Intermediate Representation (IR) & RichTextIR classifier.

All diagram kinds (geometry, function_plot, chart, number_line) compile into a single
immutable SceneGraph whose primitives are consumed verbatim by both emit_svg.py and
emit_tikz.py, structurally preventing SVG/TikZ rendering divergence.
"""

from __future__ import annotations

from dataclasses import dataclass
import html
import math
import re
from typing import Any, Literal, TypeAlias

# ── Academic Visual Palette & Limits ─────────────────────────────────────────

STROKE_MAIN = '#0F172A'
STROKE_AUX = '#334155'
STROKE_CURVE = '#16324F'
STROKE_GRID = '#E2E8F0'
STROKE_AXIS = '#1E293B'
FILL_SHADE = '#CBD5E1'
STROKE_HATCH = '#94A3B8'
TEXT_COLOR = '#0F172A'
TEXT_MUTED = '#475569'
FONT_MATH = 'Georgia, Times New Roman, serif'
FONT_UI = 'sans-serif'

CHART_PALETTE = (
    '#16324F',
    '#2B5B84',
    '#4A7C9B',
    '#64748B',
    '#94A3B8',
    '#CBD5E1',
    '#334155',
    '#0F172A',
)

MAX_HATCH_LINES = 240
MAX_SVG_CHARS = 95_000
EPS = 1e-9

UNSUPPORTED_ERROR_PREFIX = 'UNSUPPORTED_DIAGRAM_FALLBACK_IMAGE: '

_CTRL_CHAR_RE = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]')
_CJK_OR_FULLWIDTH_RE = re.compile(r'[\u2e80-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]')
_CIRCLED_NUM_RE = re.compile(r'[\u2460-\u2473]')
CIRCLED_NUM_MAP: dict[str, str] = {chr(0x2460 + i): str(i + 1) for i in range(20)}

# Safe subset of LaTeX math commands permitted unescaped inside math mode.
SAFE_LATEX_MATH_CMDS: frozenset[str] = frozenset(
    {
        'frac', 'dfrac', 'tfrac', 'sqrt', 'circ',
        'pi', 'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'varepsilon',
        'theta', 'vartheta', 'lambda', 'mu', 'xi', 'rho', 'sigma', 'tau',
        'phi', 'varphi', 'omega', 'Gamma', 'Delta', 'Theta', 'Lambda', 'Pi',
        'Sigma', 'Phi', 'Omega',
        'pm', 'mp', 'times', 'cdot', 'div', 'le', 'leq', 'ge', 'geq',
        'ne', 'neq', 'approx', 'equiv', 'sim', 'cong', 'propto', 'infty',
        'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos', 'arctan',
        'log', 'ln', 'lg', 'exp', 'lim', 'max', 'min',
        'angle', 'measuredangle', 'triangle', 'perp', 'parallel', 'odot',
        'overline', 'underline', 'overrightarrow', 'vec', 'hat', 'bar', 'tilde',
        'mathrm', 'mathbf', 'mathit',
        'in', 'notin', 'subset', 'subseteq', 'cup', 'cap', 'emptyset',
        'because', 'therefore', 'ldots', 'cdots', 'dots',
    }
)

# TeX catcode-7 hex escape (^^xx / ^^^^xxxx) or caret immediately preceding Unicode superscripts / \degree
_TEX_CARET_ESCAPE_RE = re.compile(r'\^\^|\^[°²³]|\^\s*\\degree(?![A-Za-z])')
_DEGREE_CMD_RE = re.compile(r'(?<!\^)\\degree(?![A-Za-z])')

# Inline math tokens inside mixed text (explicit $$...$$ / $...$, subscripts/superscripts, degrees, var%).
_INLINE_MIXED_RE = re.compile(
    r'(\$\$[^$]+\$\$|\$[^$]+\$)'
    r'|([\u2460-\u2473])'
    r"|([A-Za-z](?:_\{[^{}]+\}|_[A-Za-z0-9]+|\^\{[^{}]+\}|(?:\^\\circ|\^[A-Za-z0-9]+))(?:'*(?![A-Za-z0-9_])))"
    r'|(\d+(?:\.\d+)?\^(?:\{\\circ\}|\\circ))'
    r'|((?<![A-Za-z0-9_])[A-Za-z]\\?%(?![A-Za-z0-9_]))'
)

# Strings that look like a single standalone mathematical expression (no CJK, no circled digits).
_PURE_MATH_RE = re.compile(
    r"^[A-Za-z0-9_^{}\\'\+\-\*/=<>.,()\[\]|°²³π\s%∠△⊥∥αβγθ±×÷≤≥≠]+$"
)
_INLINE_DOLLAR_MATH_RE = re.compile(
    r"^[A-Za-z0-9_^{}\\'\+\-\*/=<>.,()\[\]|°²³π\s%∠△⊥∥αβγθ±×÷≤≥≠~:;!]+$"
)


# ── Error Hierarchy ──────────────────────────────────────────────────────────

class DiagramSpecError(ValueError):
    """Actionable 422-safe validation or geometry solver error."""

    def __init__(self, message: str):
        clean = ' '.join(str(message).split())
        if len(clean) > 195:
            clean = clean[:192] + '...'
        super().__init__(clean)


class UnsupportedDiagramError(DiagramSpecError):
    """Structured refusal signaling caller to deterministically fall back to original image."""

    def __init__(self, reason: str):
        clean_reason = ' '.join(str(reason or 'diagram type is outside vector compiler scope').split())
        if clean_reason.startswith(UNSUPPORTED_ERROR_PREFIX):
            msg = clean_reason
        else:
            msg = f'{UNSUPPORTED_ERROR_PREFIX}{clean_reason}'
        super().__init__(msg)


class DegenerateGeometryError(DiagramSpecError):
    """Deterministic non-degeneracy check failure (coincident points, collinear triangle, etc.)."""


# ── Formatting & Color Helpers ───────────────────────────────────────────────

def strip_control_chars(text: str) -> str:
    return _CTRL_CHAR_RE.sub('', str(text)).replace('\r', ' ').replace('\n', ' ')


def xml_esc(text: str) -> str:
    clean = _CTRL_CHAR_RE.sub('', str(text))
    return html.escape(clean, quote=True)


def fmt(v: float) -> str:
    if not math.isfinite(v):
        raise DiagramSpecError('InternalError: non-finite coordinate in SceneGraph')
    if abs(v) < 1e-9:
        v = 0.0
    s = f'{v:.2f}'
    if '.' in s:
        s = s.rstrip('0').rstrip('.')
    return '0' if s == '-0' else s


def fmt_num_label(v: float) -> str:
    if abs(v - round(v)) < 1e-6:
        return str(int(round(v)))
    s = f'{v:.2f}'.rstrip('0').rstrip('.')
    return '0' if s == '-0' else s


def safe_color(raw: Any, default: str) -> str:
    if not isinstance(raw, str):
        return default
    c = raw.strip()
    if len(c) in (4, 7) and c.startswith('#') and all(ch in '0123456789abcdefABCDEF' for ch in c[1:]):
        return c.upper()
    return default


def normalize_hex_6(color: str) -> str:
    c = color.strip().lstrip('#').upper()
    if len(c) == 3:
        return ''.join(ch * 2 for ch in c)
    return c


# ── Analytic 2D Clipping Helpers ─────────────────────────────────────────────

def clip_segment_rect(
    x1: float,
    y1: float,
    x2: float,
    y2: float,
    xmin: float,
    ymin: float,
    xmax: float,
    ymax: float,
) -> tuple[float, float, float, float] | None:
    """Liang-Barsky exact 2D segment-to-rectangle clipping."""
    dx = x2 - x1
    dy = y2 - y1
    t0, t1 = 0.0, 1.0
    for p, q in (
        (-dx, x1 - xmin),
        (dx, xmax - x1),
        (-dy, y1 - ymin),
        (dy, ymax - y1),
    ):
        if abs(p) < 1e-12:
            if q < 0.0:
                return None
        else:
            r = q / p
            if p < 0.0:
                if r > t1:
                    return None
                if r > t0:
                    t0 = r
            else:
                if r < t0:
                    return None
                if r < t1:
                    t1 = r
    return (x1 + t0 * dx, y1 + t0 * dy, x1 + t1 * dx, y1 + t1 * dy)


def clip_polyline_rect(
    pts_px: list[tuple[float, float]],
    xmin: float,
    ymin: float,
    xmax: float,
    ymax: float,
) -> list[list[tuple[float, float]]]:
    """Clip a polyline against an axis-aligned rectangle via Liang-Barsky, splitting on exits."""
    if len(pts_px) < 2:
        return []
    out: list[list[tuple[float, float]]] = []
    cur: list[tuple[float, float]] = []
    for (x1, y1), (x2, y2) in zip(pts_px, pts_px[1:]):
        clipped = clip_segment_rect(x1, y1, x2, y2, xmin, ymin, xmax, ymax)
        if clipped is None:
            if len(cur) >= 2:
                out.append(cur)
            cur = []
            continue
        cx1, cy1, cx2, cy2 = clipped
        if not cur:
            cur = [(cx1, cy1), (cx2, cy2)]
        else:
            lx, ly = cur[-1]
            if math.hypot(cx1 - lx, cy1 - ly) <= 1e-3:
                if math.hypot(cx2 - lx, cy2 - ly) > 1e-4:
                    cur.append((cx2, cy2))
            else:
                if len(cur) >= 2:
                    out.append(cur)
                cur = [(cx1, cy1), (cx2, cy2)]
    if len(cur) >= 2:
        out.append(cur)
    return out


def clip_polygon_rect(
    pts: list[tuple[float, float]] | tuple[tuple[float, float], ...],
    xmin: float,
    ymin: float,
    xmax: float,
    ymax: float,
) -> list[tuple[float, float]]:
    """Sutherland-Hodgman exact polygon clipping against an axis-aligned rectangle."""
    if len(pts) < 3:
        return []

    def clip_edge(
        poly: list[tuple[float, float]],
        inside_fn: Any,
        intersect_fn: Any,
    ) -> list[tuple[float, float]]:
        if not poly:
            return []
        res: list[tuple[float, float]] = []
        s = poly[-1]
        s_in = inside_fn(s)
        for e in poly:
            e_in = inside_fn(e)
            if e_in:
                if not s_in:
                    res.append(intersect_fn(s, e))
                res.append(e)
            elif s_in:
                res.append(intersect_fn(s, e))
            s, s_in = e, e_in
        return res

    def ix_x(a: tuple[float, float], b: tuple[float, float], x_edge: float) -> tuple[float, float]:
        dx = b[0] - a[0]
        if abs(dx) < 1e-12:
            return (x_edge, a[1])
        t = (x_edge - a[0]) / dx
        return (x_edge, a[1] + t * (b[1] - a[1]))

    def ix_y(a: tuple[float, float], b: tuple[float, float], y_edge: float) -> tuple[float, float]:
        dy = b[1] - a[1]
        if abs(dy) < 1e-12:
            return (a[0], y_edge)
        t = (y_edge - a[1]) / dy
        return (a[0] + t * (b[0] - a[0]), y_edge)

    clipped = list(pts)
    clipped = clip_edge(clipped, lambda p: p[0] >= xmin, lambda a, b: ix_x(a, b, xmin))
    clipped = clip_edge(clipped, lambda p: p[0] <= xmax, lambda a, b: ix_x(a, b, xmax))
    clipped = clip_edge(clipped, lambda p: p[1] >= ymin, lambda a, b: ix_y(a, b, ymin))
    clipped = clip_edge(clipped, lambda p: p[1] <= ymax, lambda a, b: ix_y(a, b, ymax))
    return clipped


# ── RichTextIR Text & Math Classifier ────────────────────────────────────────

@dataclass(frozen=True)
class RichTextToken:
    kind: Literal['text', 'math', 'circled_num']
    value: str
    raw: str = ''


@dataclass(frozen=True)
class RichTextIR:
    raw: str
    tokens: tuple[RichTextToken, ...]

    @property
    def is_standalone_circled_num(self) -> bool:
        return len(self.tokens) == 1 and self.tokens[0].kind == 'circled_num'

    @property
    def is_pure_math(self) -> bool:
        return len(self.tokens) == 1 and self.tokens[0].kind == 'math'


def _contains_disallowed_tex_cmd(text: str) -> bool:
    if '^^' in text or _TEX_CARET_ESCAPE_RE.search(text):
        return True
    i = 0
    n = len(text)
    while i < n:
        if text[i] == '\\':
            if i + 1 >= n:
                return False
            nxt = text[i + 1]
            if nxt.isalpha():
                j = i + 2
                while j < n and text[j].isalpha():
                    j += 1
                if text[i + 1 : j] not in SAFE_LATEX_MATH_CMDS:
                    return True
                i = j
                continue
            if nxt in '%#&{}_$ ,;':
                i += 2
                continue
            return True
        i += 1
    return False


def _looks_like_pure_math(s: str, *, prefer_math: bool) -> bool:
    if not s or _CJK_OR_FULLWIDTH_RE.search(s) or _CIRCLED_NUM_RE.search(s):
        return False
    if '$' in s or '&' in s or '#' in s or '~' in s:
        return False
    if _contains_disallowed_tex_cmd(s):
        return False
    if not _PURE_MATH_RE.fullmatch(s):
        return False
    # Reject multi-word English prose (e.g. "Item 1", "Group A", "Speed m/s")
    words = re.findall(r'[A-Za-z]{2,}', s)
    non_math_words = [w for w in words if w not in SAFE_LATEX_MATH_CMDS]
    if non_math_words:
        # Allow pure geometry/algebra tokens like "AB" or "A_1B_1" when prefer_math is True
        if not prefer_math:
            return False
        if any(len(w) >= 3 and (w.islower() or (w[0].isupper() and w[1:].islower())) for w in non_math_words):
            return False
        if len(non_math_words) >= 2 and ' ' in s:
            return False
    # Pure numeric or "25%" on UI labels (prefer_math=False) stays clean text unless it has algebraic symbols
    if not prefer_math:
        if re.fullmatch(r'[+-]?\d+(?:\.\d+)?%?', s):
            return False
        if re.fullmatch(r'[A-Za-z]{1,2}', s):
            return False
        # Require explicit math markers (subscript, superscript, backslash cmd, equation, var%, math symbol)
        if not (
            '_' in s
            or '^' in s
            or '\\' in s
            or '=' in s
            or any(ch in s for ch in '°²³π∠△⊥∥αβγθ±×÷≤≥≠')
            or re.fullmatch(r'[A-Za-z]\\?%', s)
        ):
            return False
    return True


def _tokenize_mixed_text(s: str) -> list[RichTextToken]:
    tokens: list[RichTextToken] = []
    pos = 0
    for m in _INLINE_MIXED_RE.finditer(s):
        if m.start() > pos:
            tokens.append(RichTextToken('text', s[pos : m.start()], s[pos : m.start()]))
        g_dollar, g_circled, g_sub, g_deg, g_varpct = m.groups()
        if g_dollar is not None:
            if g_dollar.startswith('$$') and g_dollar.endswith('$$'):
                inner = g_dollar[2:-2].strip()
            else:
                inner = g_dollar[1:-1].strip()
            if not inner:
                tokens.append(RichTextToken('text', g_dollar, g_dollar))
            elif len(inner) == 1 and inner in CIRCLED_NUM_MAP:
                tokens.append(RichTextToken('circled_num', CIRCLED_NUM_MAP[inner], inner))
            elif '^^' in inner or _TEX_CARET_ESCAPE_RE.search(inner):
                tokens.append(RichTextToken('text', inner, g_dollar))
            elif _CJK_OR_FULLWIDTH_RE.search(inner) or _CIRCLED_NUM_RE.search(inner):
                tokens.extend(_tokenize_mixed_text(inner))
            elif _contains_disallowed_tex_cmd(inner) or not _INLINE_DOLLAR_MATH_RE.fullmatch(inner):
                tokens.append(RichTextToken('text', inner, g_dollar))
            else:
                tokens.append(RichTextToken('math', inner, g_dollar))
        elif g_circled is not None:
            tokens.append(RichTextToken('circled_num', CIRCLED_NUM_MAP[g_circled], g_circled))
        elif g_sub is not None:
            if _contains_disallowed_tex_cmd(g_sub):
                tokens.append(RichTextToken('text', g_sub, g_sub))
            else:
                tokens.append(RichTextToken('math', g_sub, g_sub))
        elif g_deg is not None:
            tokens.append(RichTextToken('math', g_deg, g_deg))
        elif g_varpct is not None:
            tokens.append(RichTextToken('math', g_varpct, g_varpct))
        pos = m.end()
    if pos < len(s):
        tokens.append(RichTextToken('text', s[pos:], s[pos:]))
    return tokens


def parse_rich_text(raw: str, *, prefer_math: bool = False) -> RichTextIR:
    """Classify a diagram label into structured RichTextIR (circled_num / math / text / mixed)."""
    cleaned = strip_control_chars(raw).strip()
    if not cleaned:
        return RichTextIR(raw='', tokens=())

    # Normalize undefined \degree -> ^\circ ONLY when safe (never creating ^^ escape)
    if '^^' not in cleaned and not _TEX_CARET_ESCAPE_RE.search(cleaned):
        cleaned = _DEGREE_CMD_RE.sub(r'^\\circ', cleaned)

    # Strip outer $$...$$ or $...$ if the whole string is a single display/inline math span
    unwrapped = cleaned
    was_dollar_wrapped = False
    if len(cleaned) >= 5 and cleaned.startswith('$$') and cleaned.endswith('$$') and cleaned.count('$') == 4:
        unwrapped = cleaned[2:-2].strip()
        was_dollar_wrapped = True
    elif len(cleaned) >= 3 and cleaned.startswith('$') and cleaned.endswith('$') and cleaned.count('$') == 2:
        unwrapped = cleaned[1:-1].strip()
        was_dollar_wrapped = True

    # Never allow TeX ^^ hex escapes or caret-superscript concatenation into math mode
    if '^^' in unwrapped or _TEX_CARET_ESCAPE_RE.search(unwrapped):
        return RichTextIR(
            raw=unwrapped,
            tokens=(RichTextToken('text', unwrapped, cleaned),),
        )

    # 1. Single circled numeral ①..⑳ (even if accidentally wrapped as $①$)
    if len(unwrapped) == 1 and unwrapped in CIRCLED_NUM_MAP:
        return RichTextIR(
            raw=unwrapped,
            tokens=(RichTextToken('circled_num', CIRCLED_NUM_MAP[unwrapped], unwrapped),),
        )

    # 2. Pure math expression (never CJK, never circled digits, never disallowed TeX commands)
    if (was_dollar_wrapped or prefer_math) and _looks_like_pure_math(unwrapped, prefer_math=True):
        return RichTextIR(
            raw=unwrapped,
            tokens=(RichTextToken('math', unwrapped, cleaned),),
        )
    if not prefer_math and _looks_like_pure_math(unwrapped, prefer_math=False):
        return RichTextIR(
            raw=unwrapped,
            tokens=(RichTextToken('math', unwrapped, cleaned),),
        )

    # 3. CJK / fullwidth / mixed text (embedded math & circled numbers tokenized individually)
    # If caller wrapped a CJK string in $...$, unwrap so Chinese NEVER enters math mode.
    source_for_mixed = unwrapped if was_dollar_wrapped else cleaned
    tokens = _tokenize_mixed_text(source_for_mixed)
    if not tokens:
        tokens = [RichTextToken('text', source_for_mixed, source_for_mixed)]
    return RichTextIR(raw=source_for_mixed, tokens=tuple(tokens))


# ── Canonical SceneGraph Primitives ──────────────────────────────────────────

@dataclass(frozen=True)
class ClipRect:
    xmin: float
    ymin: float
    xmax: float
    ymax: float

    def as_tuple(self) -> tuple[float, float, float, float]:
        return (self.xmin, self.ymin, self.xmax, self.ymax)


@dataclass(frozen=True)
class NamedCoord:
    id: str
    x: float
    y: float


@dataclass(frozen=True)
class PolygonPrim:
    points: tuple[tuple[float, float], ...]
    fill: str | None = None
    fill_opacity: float = 1.0
    fill_mode: Literal['none', 'solid', 'light', 'shaded'] = 'none'
    stroke: str | None = None
    stroke_width: float = 1.6
    stroke_style: Literal['solid', 'dashed', 'dotted', 'none'] = 'solid'
    clip_rect: ClipRect | None = None


@dataclass(frozen=True)
class RectPrim:
    x: float
    y: float
    width: float
    height: float
    fill: str | None = None
    fill_opacity: float = 1.0
    stroke: str | None = None
    stroke_width: float = 1.0
    stroke_style: Literal['solid', 'dashed', 'dotted', 'none'] = 'solid'


@dataclass(frozen=True)
class CirclePrim:
    cx: float
    cy: float
    r: float
    fill: str | None = None
    fill_opacity: float = 1.0
    fill_mode: Literal['none', 'solid', 'shaded'] = 'none'
    stroke: str | None = None
    stroke_width: float = 1.6
    stroke_style: Literal['solid', 'dashed', 'dotted', 'none'] = 'solid'


@dataclass(frozen=True)
class EllipsePrim:
    cx: float
    cy: float
    rx: float
    ry: float
    fill: str | None = None
    fill_opacity: float = 1.0
    fill_mode: Literal['none', 'solid', 'shaded'] = 'none'
    stroke: str | None = None
    stroke_width: float = 1.6
    stroke_style: Literal['solid', 'dashed', 'dotted', 'none'] = 'solid'


@dataclass(frozen=True)
class ArcPrim:
    cx: float
    cy: float
    rx: float
    ry: float
    start_deg: float  # Math CCW degrees (0=+x, 90=+y/up)
    end_deg: float    # Math CCW degrees
    stroke: str = STROKE_MAIN
    stroke_width: float = 1.6
    stroke_style: Literal['solid', 'dashed', 'dotted'] = 'solid'


@dataclass(frozen=True)
class SectorPrim:
    cx: float
    cy: float
    r: float
    start_deg: float  # Math CCW degrees (0=+x, 90=+y/up)
    end_deg: float    # Math CCW degrees
    fill: str = CHART_PALETTE[0]
    fill_opacity: float = 0.72
    stroke: str = '#FFFFFF'
    stroke_width: float = 1.5


@dataclass(frozen=True)
class PolylinePrim:
    points: tuple[tuple[float, float], ...]
    stroke: str = STROKE_MAIN
    stroke_width: float = 1.6
    stroke_style: Literal['solid', 'dashed', 'dotted'] = 'solid'
    line_join: Literal['round', 'miter'] = 'round'
    line_cap: Literal['round', 'butt'] = 'round'
    arrow_end: bool = False


@dataclass(frozen=True)
class SegmentPrim:
    x1: float
    y1: float
    x2: float
    y2: float
    stroke: str = STROKE_MAIN
    stroke_width: float = 1.6
    stroke_style: Literal['solid', 'dashed', 'dotted'] = 'solid'
    stroke_opacity: float = 1.0
    arrow_end: bool = False
    role: Literal['geometry', 'grid', 'axis', 'leader', 'divider', 'tick', 'other'] = 'geometry'


@dataclass(frozen=True)
class TickMarkPrim:
    x1: float
    y1: float
    x2: float
    y2: float
    stroke: str = STROKE_MAIN
    stroke_width: float = 1.2


@dataclass(frozen=True)
class PointDotPrim:
    cx: float
    cy: float
    r: float = 2.6
    fill: str = STROKE_MAIN
    stroke: str | None = None
    stroke_width: float = 1.6
    coord_id: str | None = None


@dataclass(frozen=True)
class TextPrim:
    x: float
    y: float
    content: RichTextIR
    font_size: float = 14.0
    anchor: Literal['start', 'middle', 'end'] = 'middle'
    baseline: Literal['central', 'hanging', 'auto'] = 'central'
    fill: str = TEXT_COLOR
    font_family: str = FONT_MATH
    font_weight: str | None = None
    role: Literal[
        'vertex',
        'axis',
        'tick',
        'origin',
        'curve',
        'segment',
        'angle',
        'annotation',
        'title',
        'chart_label',
        'chart_value',
    ] = 'annotation'


ScenePrimitive: TypeAlias = (
    PolygonPrim
    | RectPrim
    | CirclePrim
    | EllipsePrim
    | ArcPrim
    | SectorPrim
    | PolylinePrim
    | SegmentPrim
    | TickMarkPrim
    | PointDotPrim
    | TextPrim
)


@dataclass(frozen=True)
class SceneGraph:
    """Single immutable drawing representation shared by SVG and TikZ emitters."""

    kind: Literal['geometry', 'function_plot', 'chart', 'number_line']
    width: int
    height: int
    primitives: tuple[ScenePrimitive, ...]
    named_coords: tuple[NamedCoord, ...] = ()
    clip_rect: ClipRect | None = None
    # Affine transform from canvas pixels (y-down) -> normalized TikZ coordinates (y-up, cm)
    tikz_origin_px: tuple[float, float] = (0.0, 0.0)
    tikz_px_per_cm: float = 50.0
    tikz_scale: float = 1.0

    def to_tikz(self, px: float, py: float) -> tuple[float, float]:
        ox, oy = self.tikz_origin_px
        return (px - ox) / self.tikz_px_per_cm, (oy - py) / self.tikz_px_per_cm

    def len_to_tikz(self, px_len: float) -> float:
        return px_len / self.tikz_px_per_cm
