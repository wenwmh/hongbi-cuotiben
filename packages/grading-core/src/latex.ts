import { createHash } from 'node:crypto';
import { SaxesParser } from 'saxes';

export function normalizeLatexForSearch(latex: string, knowledgePoints: readonly string[] = []) {
  return [latex, ...knowledgePoints]
    .join(' ')
    .normalize('NFKC')
    .replace(/\\(?:left|right|displaystyle|quad|qquad)(?![A-Za-z])|\\[,;!]/g, '')
    .replace(/\\times(?![A-Za-z])/g, '*')
    .replace(/\\div(?![A-Za-z])/g, '/')
    .replace(/\$/g, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

const CN_NUMS: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

const ROMAN_NUMS: Record<string, number> = {
  i: 1,
  ii: 2,
  iii: 3,
  iv: 4,
  v: 5,
  vi: 6,
  vii: 7,
  viii: 8,
  ix: 9,
  x: 10,
};

function questionSortKey(raw: string): Array<number | string> {
  const s = raw.normalize('NFKC').replace(/^[第\s]+|[题\s]+$/g, '');
  const parts = s.match(/\d+|[一二三四五六七八九十]+|[ivxIVX]+|[a-zA-Z]+/g) ?? [s];
  return parts.map((p) => {
    if (/^\d+$/.test(p)) return Number(p);
    if (p in CN_NUMS) return CN_NUMS[p];
    const lower = p.toLowerCase();
    if (lower in ROMAN_NUMS) return ROMAN_NUMS[lower];
    return lower;
  });
}

/** 自然题号排序：1 < 2 < 10 < 19(1) < 19(2) < 19(10) < 20 */
export function naturalQuestionCompare(a: string, b: string): number {
  const ka = questionSortKey(a);
  const kb = questionSortKey(b);
  const len = Math.max(ka.length, kb.length);
  for (let i = 0; i < len; i++) {
    const va = ka[i];
    const vb = kb[i];
    if (va === undefined) return -1;
    if (vb === undefined) return 1;
    if (typeof va === 'number' && typeof vb === 'number') {
      if (va !== vb) return va - vb;
    } else {
      const cmp = String(va).localeCompare(String(vb), 'zh-CN', { numeric: true });
      if (cmp !== 0) return cmp;
    }
  }
  return a.localeCompare(b, 'zh-CN');
}

export const EMBEDDING_DIM = 1536;
export const LOCAL_EMBEDDING_SPACE = 'local-sha256-1536';

/**
 * 数学保序对齐任意维度的有限非零向量至 1536 维单位球面：
 * - d <= 1536 时直接 L2 归一化后零填充（严格保持同空间余弦相似度 cos(u,v)）；
 * - d > 1536 时按模折叠后 L2 归一化。
 */
export function alignEmbeddingTo1536(raw: readonly number[]): number[] {
  const clean = raw.filter((n) => Number.isFinite(Math.fround(n)));
  if (!clean.length) throw new Error('Embedding 向量为空或包含非法数值');
  const out = new Array<number>(EMBEDDING_DIM).fill(0);
  if (clean.length <= EMBEDDING_DIM) {
    for (let i = 0; i < clean.length; i++) out[i] = clean[i];
  } else {
    for (let i = 0; i < clean.length; i++) out[i % EMBEDDING_DIM] += clean[i];
  }
  let sq = 0;
  for (let i = 0; i < EMBEDDING_DIM; i++) sq += out[i] * out[i];
  const norm = Math.sqrt(sq);
  if (!Number.isFinite(norm) || norm <= 0) throw new Error('Embedding 向量为零向量');
  for (let i = 0; i < EMBEDDING_DIM; i++) out[i] = out[i] / norm;
  return out;
}

/** 零外部依赖的确定性 1536 维中文 n-gram + 数学特征语义投影向量（离线兜底） */
export function localTextEmbedding1536(text: string): number[] {
  const norm = normalizeLatexForSearch(text).toLowerCase();
  const feats = new Map<string, number>();
  const tokens = norm.match(/\\[a-z]+|[a-z0-9_]+|[\u4e00-\u9fff]+|[+\-*/=<>^_()]/g) ?? [];
  for (const tok of tokens) {
    if (tok >= '\u4e00' && tok <= '\u9fff') {
      for (let i = 0; i < tok.length; i++) {
        const c1 = 'c1:' + tok[i];
        feats.set(c1, (feats.get(c1) ?? 0) + 0.6);
        if (i + 1 < tok.length) {
          const c2 = 'c2:' + tok.slice(i, i + 2);
          feats.set(c2, (feats.get(c2) ?? 0) + 1.4);
        }
        if (i + 2 < tok.length) {
          const c3 = 'c3:' + tok.slice(i, i + 3);
          feats.set(c3, (feats.get(c3) ?? 0) + 1.8);
        }
      }
    } else if (tok.startsWith('\\')) {
      const k = 'm:' + tok;
      feats.set(k, (feats.get(k) ?? 0) + 1.6);
    } else {
      const k = 'w:' + tok;
      feats.set(k, (feats.get(k) ?? 0) + 1.2);
    }
  }
  if (!feats.size) feats.set('fallback:' + (Array.from(norm).slice(0, 64).join('') || '_'), 1);
  const vec = new Array<number>(EMBEDDING_DIM).fill(0);
  for (const [feat, count] of feats) {
    const w = 1 + Math.log(count);
    const digest = createHash('sha256').update(feat).digest();
    const v1 = digest.readUInt32LE(0);
    const v2 = digest.readUInt32LE(4);
    vec[v1 % EMBEDDING_DIM] += (v1 & 0x10000 ? -1 : 1) * w;
    vec[v2 % EMBEDDING_DIM] += (v2 & 0x10000 ? -1 : 1) * w * 0.5;
  }
  return alignEmbeddingTo1536(vec);
}
export function reciprocalRankFusion<T extends { id: string }>(
  lists: readonly (readonly T[])[],
  limit: number,
) {
  const rows = new Map<string, { item: T; score: number }>();
  for (const list of lists) {
    const seen = new Set<string>();
    list.forEach((item, i) => {
      if (seen.has(item.id)) return;
      seen.add(item.id);
      const r = rows.get(item.id) ?? { item, score: 0 };
      r.score += 1 / (60 + i + 1);
      rows.set(item.id, r);
    });
  }
  return [...rows.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((r) => r.item);
}
const tags = new Set(
  'svg g defs path circle ellipse line polyline polygon rect text tspan title desc marker clipPath linearGradient radialGradient stop'.split(
    ' ',
  ),
);
const attrs = new Set(
  'id viewBox width height x y x1 y1 x2 y2 cx cy r rx ry dx dy points d fill stroke stroke-width stroke-dasharray stroke-linecap stroke-linejoin fill-rule transform opacity fill-opacity stroke-opacity text-anchor dominant-baseline font-size font-weight font-family offset stop-color stop-opacity marker-width marker-height markerWidth markerHeight refX refY orient marker-end marker-start clip-path'.split(
    ' ',
  ),
);
const escapeXml = (s: string) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
/** Parse as XML, then emit only passive geometry/text in our own SVG namespace. */
export function sanitizeSvg(input: string | null | undefined): string | null {
  if (!input || input.length > 100000) return null;
  const parser = new SaxesParser({ xmlns: false });
  const stack: boolean[] = [];
  const out: string[] = [];
  parser.on('doctype', () => {
    throw new Error('DTD not supported');
  });
  parser.on('opentag', (tag) => {
    const root = stack.length === 0;
    if (root && tag.name !== 'svg') throw new Error('Expected SVG root');
    const allowed = tags.has(tag.name) && (root || stack.at(-1) === true);
    stack.push(allowed);
    if (!allowed) return;
    out.push('<' + tag.name + (root ? ' xmlns="http://www.w3.org/2000/svg"' : ''));
    for (const [key, value] of Object.entries(tag.attributes)) {
      if (!attrs.has(key) || /[\\<>]|javascript\s*:|data\s*:|https?\s*:|\/\//i.test(value)) continue;
      if (/url\s*\(/i.test(value) && !/^url\(#[\w.-]+\)$/.test(value)) continue;
      out.push(` ${key}="${escapeXml(value)}"`);
    }
    out.push('>');
  });
  const text = (s: string) => {
    if (stack.at(-1)) out.push(escapeXml(s));
  };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', (tag) => {
    if (stack.pop()) out.push('</' + tag.name + '>');
  });
  try {
    parser.write(input).close();
    return out.join('') || null;
  } catch {
    return null;
  }
}
