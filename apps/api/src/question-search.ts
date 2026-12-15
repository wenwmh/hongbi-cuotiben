import type { SearchFilter } from '@hongbi/db';
import { normalizeLatexForSearch } from '@hongbi/grading-core';
import type { Context } from './context.js';
import { buildHybridScored, scoreKeywordItem, searchScored } from './search.js';
import type { ScoredSearchItem } from './search.js';

// 沿用每页 50 题时的首屏候选深度，后续翻页与改变页长都不扩大混排范围。
const HYBRID_DEPTH = 150;
const RERANK_LIMIT = 25;

interface QuestionSearch {
  q: string;
  mode: 'keyword' | 'hybrid' | 'rerank';
  offset: number;
  limit: number;
}

export async function searchQuestionPage(
  ctx: Context,
  filter: SearchFilter,
  { q, mode, offset, limit }: QuestionSearch,
) {
  const { workflow, limitAi } = ctx;
  const { db } = workflow.deps;
  const normalized = normalizeLatexForSearch(q);
  if (!normalized) return { items: [], total: 0 };

  const target = mode === 'keyword' ? null : await workflow.resolveEmbeddingTarget(filter.ownerId);
  let ranked: ScoredSearchItem<'questions'>[] = [];
  if (target && target.mode !== 'off') {
    if (mode === 'rerank') {
      const results = await searchScored(ctx, 'questions', filter, { q, mode, limit: RERANK_LIMIT }, target);
      return {
        items: results.slice(offset, offset + limit),
        total: results.length,
        searchWindow: { mode, candidateLimit: RERANK_LIMIT },
      };
    }

    if (target.usesExternal) limitAi(filter.ownerId);
    const { embedding, space } = await workflow.embedWithTarget(target, normalized);
    const near = await db.nearestScored('questions', { ...filter, embeddingSpace: space }, embedding, HYBRID_DEPTH);
    if (near.length) {
      const keywords = await db.keywordScored('questions', filter, normalized, HYBRID_DEPTH);
      ranked = buildHybridScored(keywords, near, space, q, normalized, keywords.length + near.length);
    }
  }

  // 混排结果先行。语义候选也可能命中关键词深页，先排除整段 ID 再计数、翻页。
  const items = ranked.slice(offset, offset + limit);
  const tail = await db.questionKeywordPage(filter, normalized, {
    excludeIds: ranked.map(({ row }) => row.id),
    offset: Math.max(0, offset - ranked.length),
    limit: limit - items.length,
  });
  for (const { row, score } of tail.items) {
    items.push(scoreKeywordItem(row, score, q, normalized));
  }
  return {
    items,
    total: ranked.length + tail.total,
    ...(ranked.length && {
      searchWindow: { mode: 'hybrid', rankedCount: ranked.length, semanticLimit: HYBRID_DEPTH },
    }),
  };
}
