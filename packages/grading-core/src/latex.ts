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
