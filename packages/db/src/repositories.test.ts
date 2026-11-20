import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import pg from 'pg';
import { Conflict, MemoryRepositories, PgRepositories } from './index.js';
import type { Repositories } from './index.js';
import { migrate } from './migrate.js';
async function contract(db: Repositories) {
  const owner = randomUUID(),
    at = new Date().toISOString(),
    src = [{ key: 'fixture', mime: 'image/png' as const, name: 'fixture.png', bytes: 10 }];
  const u = {
    id: owner,
    username: owner,
    role: 'teacher' as const,
    prefs: {},
    passwordHash: '',
    createdAt: at,
  };
  const v = (first: number, second: number) => [first, second, ...(Array(1534).fill(0) as number[])];
  try {
    expect(await db.insertUserIfAbsent(u)).toBe(true);
    expect(await db.insertUserIfAbsent({ ...u, id: randomUUID() })).toBe(false);
    const p = await db.put('papers', {
      id: randomUUID(),
      ownerId: owner,
      title: 'test',
      sourceFiles: src,
      createdAt: at,
      updatedAt: at,
    });
    const b = await db.put('batches', {
      id: randomUUID(),
      ownerId: owner,
      title: 'test',
      paperId: p.id,
      createdAt: at,
    });
    const s = await db.put('submissions', {
      id: randomUUID(),
      batchId: b.id,
      label: 's',
      sourceFiles: src,
      status: 'done',
      needsReviewCount: 1,
      createdAt: at,
      updatedAt: at,
    });
    await db.put('submissions', { ...s, id: randomUUID(), status: 'queued', needsReviewCount: 0 });
    expect((await db.batchSummaries(owner))[0].counts).toEqual({
      total: 2,
      done: 1,
      running: 1,
      failed: 0,
      needsReview: 1,
    });
    const q = await db.put('paperQuestions', {
      id: randomUUID(),
      ownerId: owner,
      paperId: p.id,
      orderIndex: 0,
      no: '1',
      stemLatex: 'algebra',
      normalizedText: 'algebra geometry',
      embedding: v(1, 0),
      createdAt: at,
      updatedAt: at,
    });
    const other = await db.put('paperQuestions', {
      ...q,
      id: randomUUID(),
      no: '2',
      normalizedText: 'geometry',
      embedding: v(0, 1),
    });
    expect((await db.nearest('paperQuestions', { ownerId: owner }, v(0, 1), 1))[0].id).toBe(other.id);
    expect((await db.keyword('paperQuestions', { ownerId: owner }, 'ALGEBRA geometry', 1))[0].id).toBe(q.id);
    await expect(
      db.transaction(async (tx) => {
        await tx.remove('paperQuestions', q.id);
        await tx.put('paperQuestions', { ...other, id: randomUUID() });
      }),
    ).rejects.toBeInstanceOf(Conflict);
    expect(await db.get('paperQuestions', q.id)).toBeDefined();
    await db.remove('papers', p.id);
    expect(await db.get('paperQuestions', q.id)).toBeUndefined();
    expect((await db.get('batches', b.id))?.paperId).toBeNull();
  } finally {
    await db.remove('users', owner);
  }
}
it('memory repository: transactions, relations, aggregate counts and search', () =>
  contract(new MemoryRepositories()));
it.skipIf(!process.env.TEST_DATABASE_URL)(
  'PG16 + pgvector: clean migration, HNSW and repository parity',
  async () => {
    const url = process.env.TEST_DATABASE_URL!;
    await migrate(url);
    await migrate(url);
    const pool = new pg.Pool({ connectionString: url }),
      db = new PgRepositories(pool);
    try {
      expect(
        (
          await pool.query(
            "SELECT indexdef FROM pg_indexes WHERE indexdef ILIKE '%using hnsw%vector_cosine_ops%'",
          )
        ).rowCount,
      ).toBe(2);
      // 验证 PostgreSQL CHECK 约束接受全部 4 种协议
      const uid = randomUUID(),
        at = new Date().toISOString();
      await db.put('users', {
        id: uid,
        username: 'pg_proto_user',
        role: 'teacher',
        passwordHash: 'h',
        prefs: {},
        createdAt: at,
      });
      try {
        for (const api of [
          'openai-completions',
          'openai-responses',
          'anthropic-messages',
          'google-generative-ai',
        ] as const) {
          const pid = randomUUID();
          const saved = await db.put('providers', {
            id: pid,
            ownerId: uid,
            name: api,
            api,
            baseUrl: 'https://example.test/v1',
            model: 'm',
            thinking: 'high',
            embeddingModel: null,
            encryptedKey: 'enc',
            shared: false,
            inputCost: 0,
            outputCost: 0,
            createdAt: at,
          });
          expect(saved.api).toBe(api);
          expect(saved.thinking).toBe('high');
        }
      } finally {
        await db.remove('users', uid);
      }
      await contract(db);
    } finally {
      await db.close();
    }
  },
);
