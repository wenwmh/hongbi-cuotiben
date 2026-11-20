import type { Repositories, SearchTable } from '@hongbi/db';
import type { EntityInput } from '@hongbi/schema';
import { now } from './results.js';
export type Vectorizer = (ownerId: string, text: string) => Promise<number[]>;
/** Do not hold a row lock during network I/O or save a vector for superseded text. */
export async function indexVector<K extends SearchTable>(
  db: Repositories,
  k: K,
  id: string,
  vectorize: Vectorizer,
  all = false,
) {
  const row = await db.get(k, id);
  if (!row || (row.embedding && !all)) return;
  const v = await vectorize(row.ownerId, row.normalizedText || row.stemLatex);
  return db.transaction(async (tx) => {
    const live = await tx.lock(k, id);
    if (!live || live.normalizedText !== row.normalizedText || live.stemLatex !== row.stemLatex) return;
    return tx.put(k, { ...live, embedding: v, updatedAt: now() } as EntityInput<K>);
  });
}
export async function indexEmbeddings(db: Repositories, vectorize: Vectorizer) {
  const counts = { paperQuestions: 0, mistakes: 0 };
  for (const table of ['paperQuestions', 'mistakes'] as const) {
    for (const row of await db.list(table, { embedding: null }))
      if (await indexVector(db, table, row.id, vectorize)) counts[table]++;
  }
  return counts;
}
