import type { SearchFilter, SearchTable } from '@hongbi/db';
import { normalizeLatexForSearch, reciprocalRankFusion } from '@hongbi/grading-core';
import { z } from '@hongbi/schema';
import type { Context } from './context.js';
export const searchBody = z.object({
  q: z.string().trim().min(1).max(4000),
  mode: z.enum(['keyword', 'hybrid']),
  limit: z.number().int().min(1).max(100).default(20),
});
export async function search<K extends SearchTable>(
  { workflow, limitAi }: Context,
  k: K,
  f: SearchFilter,
  body: z.infer<typeof searchBody>,
) {
  const { db } = workflow.deps,
    q = normalizeLatexForSearch(body.q),
    depth = Math.min(100, body.limit * 3);
  if (body.mode === 'keyword') return db.keyword(k, f, q, body.limit);
  limitAi(f.ownerId);
  const vec = await workflow.embed(await workflow.model(f.ownerId), q);
  return reciprocalRankFusion(
    await Promise.all([db.keyword(k, f, q, depth), db.nearest(k, f, vec, depth)]),
    body.limit,
  );
}
