import { listVectorIndexCandidates } from '@hongbi/db';
import type { Repositories, SearchTable } from '@hongbi/db';
import { computeQuestionFingerprint } from '@hongbi/schema';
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
    const extraFingerprint =
      k === 'questions' && 'contentFingerprint' in live && !live.contentFingerprint
        ? {
            contentFingerprint: computeQuestionFingerprint({
              kind: live.kind,
              stemLatex: live.stemLatex,
              structuredOptions: live.structuredOptions,
              optionsJson: live.optionsJson,
              parts: live.parts,
            }),
          }
        : {};
    return tx.put(k, {
      ...live,
      ...extraFingerprint,
      embedding: v,
      embeddingSpace: space,
      updatedAt: now(),
    } as EntityInput<K>);
  });
}

async function backfillQuestionFingerprintIfEmpty(db: Repositories, id: string): Promise<void> {
  await db.transaction(async (tx) => {
    const live = await tx.lock('questions', id);
    if (!live || live.contentFingerprint) return;
    const fp = computeQuestionFingerprint({
      kind: live.kind,
      stemLatex: live.stemLatex,
      structuredOptions: live.structuredOptions,
      optionsJson: live.optionsJson,
      parts: live.parts,
    });
    if (!fp) return;
    await tx.put('questions', { ...live, contentFingerprint: fp, updatedAt: now() });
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
    // Only project lightweight metadata (id, owner_id, hasEmbedding, embeddingSpace) to avoid loading 1536-dim vectors into memory.
    const candidates = await listVectorIndexCandidates(db, table);
    for (const candidate of candidates) {
      const expectedSpace = await getSpace(candidate.ownerId);
      const alreadyCurrent =
        candidate.hasEmbedding &&
        (expectedSpace === undefined || candidate.embeddingSpace === expectedSpace);
      if (alreadyCurrent && !all) {
        if (table === 'questions' && candidate.contentFingerprint === '') {
          await backfillQuestionFingerprintIfEmpty(db, candidate.id);
        }
        continue;
      }
      if (await indexVector(db, table, candidate.id, vectorize, all, expectedSpace)) {
        counts[table]++;
      }
    }
  }
  return counts;
}
