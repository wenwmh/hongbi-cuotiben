import pg from 'pg';
import { embedding, entities } from '@hongbi/schema';
import type { Entities, EntityInput } from '@hongbi/schema';
import { Conflict } from './repositories.js';
import type { Entity, Filter, Repositories, SearchFilter, SearchTable, Summary } from './repositories.js';
import { databaseConfig } from './migrate.js';
export * from './repositories.js';
export * from './memory.js';
export { migrate } from './migrate.js';
const snake = (key: string) => key.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
const camel = (key: string) => key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
function table(k: Entity) {
  if (!Object.hasOwn(entities, k)) throw new Error('Invalid table');
  return snake(k);
}
function column(k: Entity, key: string) {
  if (!Object.hasOwn(entities[k].shape, key)) throw new Error('Invalid column');
  return snake(key);
}
function parse<K extends Entity>(k: K, row: Record<string, unknown>): Entities[K] {
  const converted = Object.fromEntries(
    Object.entries(row).map(([key, v]) => [
      camel(key),
      v instanceof Date ? v.toISOString() : key === 'embedding' && typeof v === 'string' ? JSON.parse(v) : v,
    ]),
  );
  return entities[k].parse(converted) as Entities[K];
}
const encode = (v: unknown) => (typeof v === 'object' && v !== null ? JSON.stringify(v) : v);
export class PgRepositories implements Repositories {
  constructor(
    private pool: pg.Pool,
    private client?: pg.PoolClient,
  ) {}
  private async query(sql: string, params: unknown[] = []) {
    try {
      return await (this.client ?? this.pool).query(sql, params);
    } catch (e) {
      if (['23503', '23505'].includes((e as pg.DatabaseError).code ?? ''))
        throw new Conflict('关联记录不存在或记录重复');
      throw e;
    }
  }
  async transaction<T>(fn: (db: Repositories) => Promise<T>): Promise<T> {
    if (this.client) return fn(this);
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const v = await fn(new PgRepositories(this.pool, c));
      await c.query('COMMIT');
      return v;
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  }
  private async one<K extends Entity>(k: K, id: string, lock = false) {
    const row = (await this.query(`SELECT * FROM ${table(k)} WHERE id=$1 ${lock ? 'FOR UPDATE' : ''}`, [id]))
      .rows[0];
    return row ? parse(k, row) : undefined;
  }
  get<K extends Entity>(k: K, id: string) {
    return this.one(k, id);
  }
  lock<K extends Entity>(k: K, id: string) {
    return this.one(k, id, true);
  }
  async list<K extends Entity>(k: K, filter: Filter<K> = {}) {
    const kv = Object.entries(filter).filter(([, v]) => v !== undefined);
    const where = kv.map(([key], i) => `${column(k, key)} IS NOT DISTINCT FROM $${i + 1}`).join(' AND ');
    const { rows } = await this.query(
      `SELECT * FROM ${table(k)} ${where ? 'WHERE ' + where : ''} ORDER BY id`,
      kv.map(([, v]) => encode(v)),
    );
    return rows.map((row) => parse(k, row));
  }
  private async insert<K extends Entity>(k: K, value: EntityInput<K>, skip = false) {
    const kv = Object.entries(entities[k].parse(value));
    const cols = kv.map(([key]) => column(k, key));
    const conflict = skip
      ? 'ON CONFLICT DO NOTHING'
      : 'ON CONFLICT(id) DO UPDATE SET ' +
        cols
          .filter((c) => c !== 'id')
          .map((c) => `${c}=excluded.${c}`)
          .join(',');
    const { rows } = await this.query(
      `INSERT INTO ${table(k)} (${cols.join(',')}) VALUES (${cols.map((_, i) => '$' + (i + 1))}) ${conflict} RETURNING *`,
      kv.map(([, v]) => encode(v)),
    );
    return rows[0] ? parse(k, rows[0]) : undefined;
  }
  async put<K extends Entity>(k: K, value: EntityInput<K>) {
    return (await this.insert(k, value))!;
  }
  async insertUserIfAbsent(value: EntityInput<'users'>) {
    return !!(await this.insert('users', value, true));
  }
  async remove(k: Entity, id: string) {
    await this.query(`DELETE FROM ${table(k)} WHERE id=$1`, [id]);
  }
  async batchSummaries(ownerId?: string): Promise<Summary[]> {
    const { rows } = await this.query(
      `SELECT b.*, json_build_object(
      'total',count(s.id),'running',count(*) FILTER(WHERE s.status IN ('queued','grading')),
      'done',count(*) FILTER(WHERE s.status='done'),'failed',count(*) FILTER(WHERE s.status='failed'),
      'needsReview',count(*) FILTER(WHERE s.needs_review_count>0)) AS counts
      FROM batches b LEFT JOIN submissions s ON s.batch_id=b.id ${ownerId ? 'WHERE b.owner_id=$1' : ''}
      GROUP BY b.id ORDER BY b.created_at DESC`,
      ownerId ? [ownerId] : [],
    );
    return rows.map((r) => ({ ...parse('batches', r), counts: r.counts }));
  }
  private async search<K extends SearchTable>(
    k: K,
    f: SearchFilter,
    limit: number,
    text?: string,
    vec?: number[],
  ) {
    const args: unknown[] = [f.ownerId];
    const param = (v: unknown) => '$' + args.push(v);
    const conditions = ['owner_id=$1'];
    if (f.paperId) conditions.push('paper_id=' + param(f.paperId));
    if (f.topicId) conditions.push('topic_ids @> ' + param(JSON.stringify([f.topicId])) + '::jsonb');
    if (f.favorite !== undefined) conditions.push('favorite=' + param(f.favorite));
    let rank = 'id';
    if (vec) {
      conditions.push('embedding IS NOT NULL');
      rank = 'embedding <=> ' + param(JSON.stringify(embedding.parse(vec))) + '::vector';
    } else if (text?.trim()) {
      const tokens = [...new Set(text.trim().split(/\s+/))].slice(0, 24);
      const hay = k === 'mistakes' ? "(title || ' ' || normalized_text)" : 'normalized_text';
      const hits = tokens.map((t) => `${hay} ILIKE ${param('%' + t.replace(/[\\%_]/g, '\\$&') + '%')}`);
      conditions.push('(' + hits.join(' OR ') + ')');
      rank = hits.map((h) => `(${h})::int`).join('+') + ' DESC,id';
    }
    const { rows } = await this.query(
      `SELECT * FROM ${table(k)} WHERE ${conditions.join(' AND ')} ORDER BY ${rank} LIMIT ${param(limit)}`,
      args,
    );
    return rows.map((row) => parse(k, row));
  }
  nearest<K extends SearchTable>(k: K, f: SearchFilter, v: number[], limit: number) {
    return this.search(k, f, limit, undefined, v);
  }
  keyword<K extends SearchTable>(k: K, f: SearchFilter, text: string, limit: number) {
    return this.search(k, f, limit, text);
  }
  close() {
    return this.pool.end();
  }
}
export const pgFromEnv = (env = process.env) => new PgRepositories(new pg.Pool(databaseConfig(env)));
