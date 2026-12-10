import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { countRows, listIn, listLite, MemoryRepositories, PgRepositories, pgFromEnv } from './index.js';

const ts = '2026-04-01T00:00:00.000Z';
const vec = [1, ...Array(1535).fill(0)];

describe('db lightweight helpers: listIn, countRows, listLite & pgFromEnv pool config', () => {
  it('works cleanly on MemoryRepositories with Set filtering, counting, and embedding stripping', async () => {
    const db = new MemoryRepositories();
    await db.put('users', {
      id: 'u1',
      username: 'teacher1',
      role: 'teacher',
      passwordHash: 'h',
      prefs: {},
      createdAt: ts,
    });
    await db.put('users', {
      id: 'u2',
      username: 'teacher2',
      role: 'teacher',
      passwordHash: 'h',
      prefs: {},
      createdAt: ts,
    });
    await db.put('mistakes', {
      id: 'm1',
      ownerId: 'u1',
      title: '题1',
      stemLatex: 'x+1=2',
      normalizedText: 'x+1=2',
      embedding: vec,
      embeddingSpace: 'local-sha256-1536',
      createdAt: ts,
      updatedAt: ts,
    });
    await db.put('mistakes', {
      id: 'm2',
      ownerId: 'u2',
      title: '题2',
      stemLatex: 'x+2=3',
      normalizedText: 'x+2=3',
      embedding: vec,
      embeddingSpace: 'local-sha256-1536',
      createdAt: ts,
      updatedAt: ts,
    });

    expect(await countRows(db, 'mistakes')).toBe(2);
    expect(await countRows(db, 'mistakes', { ownerId: 'u1' })).toBe(1);

    const lite = await listLite(db, 'mistakes', { ownerId: 'u1' });
    expect(lite).toHaveLength(1);
    expect(lite[0].embedding).toBeNull();
    expect(lite[0].embeddingSpace).toBe('local-sha256-1536');
    // Original stored row keeps its 1536-dim embedding intact
    expect((await db.get('mistakes', 'm1'))?.embedding).toHaveLength(1536);

    const inRows = await listIn(db, 'mistakes', 'id', ['m1', 'missing'], { ownerId: 'u1' }, { lite: true });
    expect(inRows.map((r) => r.id)).toEqual(['m1']);
    expect(inRows[0].embedding).toBeNull();
    expect(await listIn(db, 'mistakes', 'id', [])).toEqual([]);
  });

  it('executes targeted SQL without 1536-dim embedding transfer on PgRepositories', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const mockPool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.includes('count(*)::int')) return { rows: [{ cnt: 7 }] };
        return { rows: [] };
      }),
      end: vi.fn(async () => {}),
    } as unknown as pg.Pool;

    const repo = new PgRepositories(mockPool);

    expect(await countRows(repo, 'mistakes', { ownerId: 'u1' })).toBe(7);
    expect(queries.at(-1)?.sql).toContain('SELECT count(*)::int AS cnt FROM mistakes WHERE owner_id = $1');
    expect(queries.at(-1)?.params).toEqual(['u1']);

    await listLite(repo, 'mistakes', { ownerId: 'u1' });
    expect(queries.at(-1)?.sql).toContain('NULL AS embedding');
    expect(queries.at(-1)?.sql).not.toContain('SELECT *');

    await listIn(repo, 'mistakes', 'questionResultId', ['qr-1', 'qr-2', 'qr-1'], { ownerId: 'u1' }, { lite: true });
    expect(queries.at(-1)?.sql).toContain('NULL AS embedding');
    expect(queries.at(-1)?.sql).toContain('question_result_id = ANY($1::text[])');
    expect(queries.at(-1)?.sql).toContain('owner_id = $2');
    expect(queries.at(-1)?.params).toEqual([['qr-1', 'qr-2'], 'u1']);

    await repo.nearestScored('paperQuestions', { ownerId: 'u1' }, vec, 5);
    expect(queries.at(-1)?.sql).toContain('NULL AS embedding');
    expect(queries.at(-1)?.sql).not.toContain('SELECT *,');

    await repo.keywordScored('mistakes', { ownerId: 'u1' }, '二次函数', 5);
    expect(queries.at(-1)?.sql).toContain('NULL AS embedding');
    expect(queries.at(-1)?.sql).not.toContain('SELECT *,');
  });

  it('pgFromEnv explicitly configures pool max=25 and connectionTimeoutMillis=5000', async () => {
    const repo = pgFromEnv({ DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/hongbi' });
    const pool = (repo as unknown as { pool: { options: { max?: number; connectionTimeoutMillis?: number } } }).pool;
    expect(pool.options.max).toBe(25);
    expect(pool.options.connectionTimeoutMillis).toBe(5000);
    await repo.close();
  });
});
