import type { Repositories, SearchTable } from '@hongbi/db';
import type { EntityInput } from '@hongbi/schema';
import { now } from './results.js';

export type VectorResult = number[] | { embedding: number[]; space: string };
export type Vectorizer = (ownerId: string, text: string) => Promise<VectorResult>;

function unpackVector(res: VectorResult): { embedding: number[]; space: string } {
  return Array.isArray(res) ? { embedding: res, space: '' } : res;
}

/** Do not hold a row lock during network I/O or save a vector for superseded text. */
export async function indexVector<K extends SearchTable>(
  db: Repositories,
  k: K,
  id: string,
  vectorize: Vectorizer,
  all = false,
  expectedSpace?: string,
) {
  const row = await db.get(k, id);
  if (!row) return;
  const alreadyCurrent =
    Boolean(row.embedding) &&
    (expectedSpace === undefined || row.embeddingSpace === expectedSpace);
  if (alreadyCurrent && !all) return;
  const { embedding: v, space } = unpackVector(
    await vectorize(row.ownerId, row.normalizedText || row.stemLatex),
  );
  return db.transaction(async (tx) => {
    const live = await tx.lock(k, id);
    if (!live || live.normalizedText !== row.normalizedText || live.stemLatex !== row.stemLatex) return;
    return tx.put(k, { ...live, embedding: v, embeddingSpace: space, updatedAt: now() } as EntityInput<K>);
  });
}

export async function indexEmbeddings(
  db: Repositories,
  vectorize: Vectorizer,
  all = false,
  resolveExpectedSpace?: (ownerId: string) => Promise<string | undefined>,
) {
  const counts = { questions: 0, paperQuestions: 0, mistakes: 0 };
  const spaceCache = new Map<string, string | undefined>();
  const getSpace = async (ownerId: string): Promise<string | undefined> => {
    if (!resolveExpectedSpace) return undefined;
    if (spaceCache.has(ownerId)) return spaceCache.get(ownerId);
    const space = await resolveExpectedSpace(ownerId);
    spaceCache.set(ownerId, space);
    return space;
  };
  for (const table of ['questions', 'paperQuestions', 'mistakes'] as const) {
    const rows = all || resolveExpectedSpace ? await db.list(table) : await db.list(table, { embedding: null });
    for (const row of rows) {
      const expectedSpace = await getSpace(row.ownerId);
      if (await indexVector(db, table, row.id, vectorize, all, expectedSpace)) counts[table]++;
    }
  }
  return counts;
}
