import type { Filter, SearchFilter, SearchTable } from '@hongbi/db';
import { normalizeLatexForSearch, reciprocalRankFusion } from '@hongbi/grading-core';
import { z } from '@hongbi/schema';
import type { Context } from './context.js';

export const searchBody = z.object({
  q: z.string().trim().min(1).max(4000),
  mode: z.enum(['keyword', 'hybrid', 'rerank']),
  limit: z.number().int().min(1).max(100).default(20),
});

export async function search<K extends SearchTable>(
  { workflow, limitAi, recordAiUsage }: Context,
  k: K,
  f: SearchFilter,
  body: z.infer<typeof searchBody>,
) {
  const { db } = workflow.deps,
    q = normalizeLatexForSearch(body.q),
    depth = Math.min(100, body.limit * 3);
  if (body.mode === 'keyword') return db.keyword(k, f, q, body.limit);

  // 单次快照读取用户检索策略：off 模式下无论 hybrid 还是 rerank 均严格降级为纯 PostgreSQL 关键词检索
  const target = await workflow.resolveEmbeddingTarget(f.ownerId);
  if (target.mode === 'off') return db.keyword(k, f, q, body.limit);

  if (body.mode === 'rerank') {
    limitAi(f.ownerId);
    const vecRes = await workflow.embedWithTarget(target, q);
    const [kw, near] = await Promise.all([
      db.keyword(k, f, q, 25),
      db.nearest(k, { ...f, embeddingSpace: vecRes.space }, vecRes.embedding, 25),
    ]);
    const pool = reciprocalRankFusion([kw, near], 25);
    if (pool.length < 10) {
      const listFilter: Record<string, unknown> = { ownerId: f.ownerId };
      if (f.paperId) listFilter.paperId = f.paperId;
      if (f.favorite !== undefined) listFilter.favorite = f.favorite;
      if (f.mastered !== undefined) listFilter.mastered = f.mastered;
      const extra = (await db.list(k, listFilter as Filter<K>)).filter(
        (r) => !f.topicId || ('topicIds' in r && r.topicIds.includes(f.topicId)),
      );
      const seen = new Set(pool.map((r) => r.id));
      for (const r of extra) {
        if (!seen.has(r.id)) {
          pool.push(r);
          seen.add(r.id);
        }
        if (pool.length >= 25) break;
      }
    }
    if (pool.length <= 1) return pool.slice(0, body.limit);
    try {
      const rankedIds = await workflow.rerank(
        f.ownerId,
        body.q,
        pool.map((r) => ({
          id: r.id,
          title: 'title' in r ? r.title : `第 ${r.no} 题`,
          text: r.normalizedText || r.stemLatex,
        })),
        body.limit,
        (meta) => recordAiUsage(f.ownerId, meta),
      );
      if (!rankedIds.length) return pool.slice(0, body.limit);
      const byId = new Map(pool.map((r) => [r.id, r]));
      return rankedIds.map((id) => byId.get(id)).filter((r): r is NonNullable<typeof r> => Boolean(r));
    } catch {
      return pool.slice(0, body.limit);
    }
  }

  // hybrid：基于同一 target 快照执行限流判断与向量生成，绝不产生两次配置读取竞态
  if (target.usesExternal) limitAi(f.ownerId);
  const { embedding: vec, space } = await workflow.embedWithTarget(target, q);
  return reciprocalRankFusion(
    await Promise.all([db.keyword(k, f, q, depth), db.nearest(k, { ...f, embeddingSpace: space }, vec, depth)]),
    body.limit,
  );
}
