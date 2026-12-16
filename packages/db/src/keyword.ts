import type { SearchTable } from './repositories.js';

// 计数、关键字分页与混排共享命中条件和分数。
export function keywordSql(k: SearchTable, cleaned: string, param: (value: unknown) => string) {
  const tokens = [...new Set(cleaned.split(/\s+/))].filter(Boolean).slice(0, 24);
  const cjkBigrams = [
    ...new Set(
      (cleaned.match(/[\u4e00-\u9fff]{2,}/g) ?? []).flatMap((seg) => {
        const out: string[] = [];
        for (let i = 0; i < seg.length - 1 && out.length < 16; i++) out.push(seg.slice(i, i + 2));
        return out;
      }),
    ),
  ].slice(0, 16);
  const hay = k === 'mistakes' ? "(title || ' ' || normalized_text)" : 'normalized_text';
  const terms = [...new Set([...tokens, ...cjkBigrams])].slice(0, 28);
  const escapeLike = (s: string) => '%' + s.replace(/[\\%_]/g, '\\$&') + '%';
  const hits = terms.map((t) => `${hay} ILIKE ${param(escapeLike(t))}`);
  const exactParam = param(escapeLike(cleaned));
  const qParam = param(cleaned);
  const match = `(${hits.join(' OR ')} OR ${hay} % ${qParam})`;
  const termRatioExpr = `(${hits.map((h) => `(${h})::int`).join('+')}::float / ${Math.max(1, terms.length)})`;
  const scoreExpr = `LEAST(1.0, GREATEST(0.0, ((${hay} ILIKE ${exactParam})::int * 0.45 + ${termRatioExpr} * 0.50 + COALESCE(similarity(${hay}, ${qParam}), 0) * 0.35)))`;
  return { match, scoreExpr };
}
