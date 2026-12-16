import pg from 'pg';
import { assignmentCounts, embedding, entities, studentAssignmentListItem } from '@hongbi/schema';
import type { Entities, EntityInput } from '@hongbi/schema';
import { Conflict } from './repositories.js';
import { keywordSql } from './keyword.js';
import type {
  Entity,
  Filter,
  MistakeBrowseFilter,
  MistakeOverviewData,
  MistakeSourceRecord,
  PaperPositions,
  QuestionKeywordPage,
  Repositories,
  SearchFilter,
  SearchTable,
  Summary,
  PaperListSummary,
  BatchFeedSummary,
} from './repositories.js';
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
function liteSelectCols(k: Entity): string {
  return Object.keys(entities[k].shape)
    .map((key) => (key === 'embedding' ? 'NULL AS embedding' : column(k, key)))
    .join(', ');
}
function buildWhere<K extends Entity>(k: K, filter: Filter<K> = {}, params: unknown[] = []): string[] {
  const kv = Object.entries(filter).filter(([, v]) => v !== undefined);
  return kv.map(([key, v]) => {
    const col = column(k, key);
    if (v === null) return `${col} IS NULL`;
    params.push(encode(v));
    return `${col} = $${params.length}`;
  });
}
function decodeRow(row: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(row).map(([key, v]) => [
      camel(key),
      v instanceof Date ? v.toISOString() : key === 'embedding' && typeof v === 'string' ? JSON.parse(v) : v,
    ]),
  );
}
function parse<K extends Entity>(k: K, row: Record<string, unknown>): Entities[K] {
  return entities[k].parse(decodeRow(row)) as Entities[K];
}
function parseKeywordRow<K extends SearchTable>(k: K, { _score, ...rest }: Record<string, unknown>) {
  const num = Number(_score);
  const score = Number.isFinite(num) ? Math.min(1, Math.max(0, num)) : 0;
  return { row: parse(k, rest), score };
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
      await c.query('ROLLBACK').catch(() => {});
      if (['23503', '23505'].includes((e as pg.DatabaseError).code ?? ''))
        throw new Conflict('关联记录不存在或记录重复');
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
  async lockQuestionFingerprint(ownerId: string, fingerprint: string) {
    if (!this.client) throw new Error('Question fingerprint lock requires a transaction');
    const key = JSON.stringify(['questions', ownerId, fingerprint]);
    await this.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
  }
  async list<K extends Entity>(k: K, filter: Filter<K> = {}) {
    const params: unknown[] = [];
    const clauses = buildWhere(k, filter, params);
    const where = clauses.join(' AND ');
    const { rows } = await this.query(
      `SELECT * FROM ${table(k)} ${where ? 'WHERE ' + where : ''} ORDER BY id`,
      params,
    );
    return rows.map((row) => parse(k, row));
  }
  async exists<K extends Entity>(k: K, filter: Filter<K> = {}) {
    const params: unknown[] = [];
    const clauses = buildWhere(k, filter, params);
    const where = clauses.join(' AND ');
    const { rows } = await this.query(
      `SELECT EXISTS (SELECT 1 FROM ${table(k)} ${where ? 'WHERE ' + where : ''}) AS found`,
      params,
    );
    return Boolean(rows[0]?.found);
  }
  async lockPaperReferencedQuestions(paperId: string, positionId?: string): Promise<Entities['questions'][]> {
    const params = positionId ? [paperId, positionId] : [paperId];
    const filter = `WHERE paper_id = $1 ${positionId ? 'AND id = $2' : ''} AND question_id IS NOT NULL`;
    const { rows } = await this.query(
      `SELECT * FROM questions WHERE id IN (
         SELECT question_id FROM paper_items ${filter}
         UNION
         SELECT question_id FROM paper_questions ${filter}
       ) ORDER BY id COLLATE "C" FOR UPDATE`,
      params,
    );
    return rows.map((row) => parse('questions', row));
  }
  async lockPaperPositions(paperId: string, positionId?: string): Promise<PaperPositions> {
    const params = positionId ? [paperId, positionId] : [paperId];
    const where = `WHERE paper_id = $1 ${positionId ? 'AND id = $2' : ''} ORDER BY id COLLATE "C" FOR UPDATE`;
    // Block new FK references in global lock order (paper_items -> paper_questions). Check history in a fresh statement after both locks.
    const items = await this.query(`SELECT id, question_id AS "questionId" FROM paper_items ${where}`, params);
    const mirrors = await this.query(
      `SELECT id, question_id AS "questionId", figure_image_key AS "figureImageKey" FROM paper_questions ${where}`,
      params,
    );
    return { items: items.rows, mirrors: mirrors.rows };
  }
  async paperPositionHistory({ items, mirrors }: PaperPositions) {
    const { rows } = await this.query(
      `SELECT EXISTS (
         SELECT 1 FROM question_results
         WHERE paper_item_id = ANY($1::text[]) OR paper_question_id = ANY($2::text[])
       ) AS results,
       EXISTS (SELECT 1 FROM mistakes WHERE paper_question_id = ANY($2::text[])) AS mistakes`,
      [items.map((item) => item.id), mirrors.map((mirror) => mirror.id)],
    );
    return { results: Boolean(rows[0].results), mistakes: Boolean(rows[0].mistakes) };
  }
  async questionUsageCounts(questionIds: readonly string[]): Promise<Map<string, number>> {
    // UNION counts each slot once, including legacy mirrors without a matching item.
    const { rows } = await this.query(
      `SELECT question_id, count(*)::int AS uses FROM (
         SELECT question_id, paper_id, id FROM paper_items WHERE question_id = ANY($1::text[])
         UNION
         SELECT question_id, paper_id, id FROM paper_questions WHERE question_id = ANY($1::text[])
       ) positions GROUP BY question_id`,
      [questionIds],
    );
    return new Map(rows.map((row) => [row.question_id, row.uses]));
  }
  async listLite<K extends Entity>(k: K, filter: Filter<K> = {}) {
    const params: unknown[] = [];
    const clauses = buildWhere(k, filter, params);
    const where = clauses.join(' AND ');
    const { rows } = await this.query(
      `SELECT ${liteSelectCols(k)} FROM ${table(k)} ${where ? 'WHERE ' + where : ''} ORDER BY id`,
      params,
    );
    return rows.map((row) => parse(k, row));
  }
  async listIn<K extends Entity, C extends keyof Entities[K] & string>(
    k: K,
    col: C,
    values: readonly string[],
    filter: Filter<K> = {},
    opts?: { lite?: boolean },
  ) {
    const unique = [...new Set(values.filter(Boolean))];
    if (unique.length === 0) return [];
    const params: unknown[] = [unique];
    const clauses = [`${column(k, col)} = ANY($1::text[])`, ...buildWhere(k, filter, params)];
    const cols = opts?.lite ? liteSelectCols(k) : '*';
    const { rows } = await this.query(
      `SELECT ${cols} FROM ${table(k)} WHERE ${clauses.join(' AND ')} ORDER BY id`,
      params,
    );
    return rows.map((row) => parse(k, row));
  }
  async mistakeOverview(ownerId: string, classId?: string): Promise<MistakeOverviewData> {
    // Group bound questions in PG. Only legacy/mismatched keys need the shared JS normalization rules.
    const { rows } = await this.query(
      `WITH base AS (
         SELECT m.id, m.owner_id, m.paper_question_id, m.question_id AS mistake_question_id, m.stem_latex,
                b.id AS batch_id, b.class_id, qr.question_no,
                CASE WHEN b.id IS NOT NULL THEN qr.question_id END AS result_question_id,
                CASE WHEN b.id IS NOT NULL THEN qr.wrong_excerpt_latex END AS wrong_excerpt_latex,
                CASE WHEN b.id IS NOT NULL THEN s.id END AS submission_id,
                CASE WHEN b.id IS NOT NULL THEN s.student_id END AS student_id, s.label,
                pq.id AS slot_id, pq.question_id AS slot_question_id
         FROM mistakes m
         LEFT JOIN question_results qr ON qr.id=m.question_result_id
         LEFT JOIN submissions s ON s.id=qr.submission_id
         LEFT JOIN batches b ON b.id=s.batch_id AND b.owner_id=m.owner_id
         LEFT JOIN paper_questions pq ON pq.id=m.paper_question_id AND pq.owner_id=m.owner_id
         WHERE m.owner_id=$1
       ), facts AS (
         SELECT base.id,
                CASE
                  WHEN base.slot_id IS NOT NULL
                       AND coalesce(base.result_question_id, base.mistake_question_id) IS NOT NULL
                       AND base.slot_question_id IS DISTINCT FROM coalesce(base.result_question_id, base.mistake_question_id)
                  THEN NULL
                  ELSE base.paper_question_id
                END AS paper_question_id,
                base.batch_id, base.class_id, base.question_no, base.submission_id, base.student_id, base.label,
                CASE
                  WHEN base.paper_question_id IS NULL
                       OR (base.slot_id IS NOT NULL
                           AND coalesce(base.result_question_id, base.mistake_question_id) IS NOT NULL
                           AND base.slot_question_id IS DISTINCT FROM coalesce(base.result_question_id, base.mistake_question_id))
                  THEN CASE
                    WHEN (coalesce(base.result_question_id, base.mistake_question_id) IS NOT NULL
                          AND base.mistake_question_id IS NOT NULL
                          AND coalesce(base.result_question_id, base.mistake_question_id) <> base.mistake_question_id)
                         OR (base.mistake_question_id IS NULL
                             AND base.slot_id IS NOT NULL
                             AND coalesce(base.result_question_id, base.mistake_question_id) IS NOT NULL
                             AND base.slot_question_id IS DISTINCT FROM coalesce(base.result_question_id, base.mistake_question_id))
                    THEN coalesce(q.stem_latex, base.wrong_excerpt_latex, '')
                    ELSE base.stem_latex
                  END
                END AS stem
         FROM base
         LEFT JOIN questions q
           ON q.id = coalesce(base.result_question_id, base.mistake_question_id)
          AND q.owner_id = base.owner_id
       ), groups AS (
         SELECT paper_question_id,
                CASE WHEN count(submission_id)=0 THEN count(*)
                     ELSE count(DISTINCT coalesce(student_id, submission_id)) END AS errors
         FROM facts WHERE paper_question_id IS NOT NULL GROUP BY paper_question_id
       ), students AS (
         SELECT DISTINCT ON (student_id) id, student_id, label
         FROM facts WHERE student_id IS NOT NULL AND ($2::text IS NULL OR class_id=$2)
         ORDER BY student_id, id
       )
       SELECT count(*)::int AS total, (count(*) FILTER (WHERE errors>=2))::int AS high_frequency,
         (SELECT json_agg(json_build_object('value', student_id, 'label', coalesce(nullif(label,''), student_id))
                          ORDER BY id) FROM students) AS students,
         (SELECT json_agg(json_build_object('id', id, 'stemLatex', stem,
            'source', CASE WHEN batch_id IS NOT NULL THEN json_build_object(
              'batchId', batch_id, 'questionNo', question_no, 'submissionId', submission_id,
              'studentId', student_id) END))
          FROM facts WHERE paper_question_id IS NULL) AS unbound
       FROM groups`,
      [ownerId, classId],
    );
    const row = rows[0];
    return {
      total: row.total,
      highFrequency: row.high_frequency,
      students: row.students ?? [],
      unbound: row.unbound ?? [],
    };
  }
  async browseMistakes({ ownerId, favorite, mastered, topicId, classId, studentId, corrected }: MistakeBrowseFilter) {
    const params: unknown[] = [];
    const clauses = buildWhere('mistakes', { ownerId, favorite, mastered }, params);
    if (topicId) clauses.push(`topic_ids @> $${params.push(JSON.stringify([topicId]))}::jsonb`);
    if (corrected !== undefined) clauses.push(`(jsonb_array_length(corrections)>0) = $${params.push(corrected)}`);
    if (classId || studentId) {
      const scope = ['qr.id=m.question_result_id', 'b.owner_id=m.owner_id'];
      if (classId) scope.push(`b.class_id=$${params.push(classId)}`);
      if (studentId) scope.push(`s.student_id=$${params.push(studentId)}`);
      clauses.push(`EXISTS (
        SELECT 1 FROM question_results qr
        JOIN submissions s ON s.id=qr.submission_id
        JOIN batches b ON b.id=s.batch_id
        WHERE ${scope.join(' AND ')}
      )`);
    }
    const { rows } = await this.query(
      `SELECT ${liteSelectCols('mistakes')} FROM mistakes m WHERE ${clauses.join(' AND ')} ORDER BY id`,
      params,
    );
    return rows.map((row) => parse('mistakes', row));
  }
  async countRows<K extends Entity>(k: K, filter: Filter<K> = {}) {
    const params: unknown[] = [];
    const clauses = buildWhere(k, filter, params);
    const where = clauses.join(' AND ');
    const { rows } = await this.query(
      `SELECT count(*)::int AS cnt FROM ${table(k)} ${where ? 'WHERE ' + where : ''}`,
      params,
    );
    return Number(rows[0]?.cnt ?? 0);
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
    if (k === 'questions') {
      if ((await this.countRows('paperItems', { questionId: id })) > 0) {
        throw new Conflict('该题目已被试卷引用，无法直接删除');
      }
    }
    await this.query(`DELETE FROM ${table(k)} WHERE id=$1`, [id]);
  }
  async studentAssignments(studentId: string) {
    const { rows } = await this.query(
      `SELECT a.id, a.class_id, c.name AS class_name, a.title, a.description, a.due_at,
              a.allow_resubmit, a.status, jsonb_array_length(a.attachments) AS attachment_count,
              a.created_at, coalesce(h.state, 'not_submitted') AS state, coalesce(h.revision, 0) AS revision,
              coalesce(jsonb_array_length(h.files), 0) AS file_count, h.submitted_at,
              s.total_score, s.max_score,
              CASE WHEN b.published THEN h.returned_at END AS returned_at,
              CASE WHEN b.published THEN h.teacher_note END AS teacher_note
       FROM memberships m
       JOIN classes c ON c.id=m.class_id
       JOIN assignments a ON a.class_id=c.id
       LEFT JOIN assignment_submissions h ON h.assignment_id=a.id AND h.student_id=m.student_id
       LEFT JOIN batches b ON b.id=a.batch_id AND h.state='returned' AND b.published
       LEFT JOIN submissions s ON s.id=h.submission_id AND s.batch_id=b.id AND s.student_id=m.student_id
       WHERE m.student_id=$1`,
      [studentId],
    );
    return rows.map((row) => studentAssignmentListItem.parse(decodeRow(row)));
  }
  async assignmentSummaries({ ownerId, classId, batchId }: Pick<Filter<'assignments'>, 'ownerId' | 'classId' | 'batchId'>) {
    // One membership and one hand-in per student. Count former members only on their own assignment.
    const { rows } = await this.query(
      `SELECT a.*, c.name AS class_name, b.show_answers,
          CASE WHEN p.source_kind='draft' AND jsonb_array_length(p.source_files)=0
               THEN NULL ELSE b.paper_id END AS paper_id,
          json_build_object(
            'studentCount', (SELECT count(*) FROM memberships WHERE class_id=a.class_id)
                            + count(h.id) FILTER (WHERE m.id IS NULL),
            'submittedCount', count(h.id),
            'gradingCount', count(*) FILTER (WHERE h.state='grading' AND s.status IS DISTINCT FROM 'failed'),
            'gradedCount', count(*) FILTER (WHERE h.state IN ('graded','returned')),
            'needsReviewCount', count(*) FILTER (WHERE s.needs_review_count>0),
            'returnedCount', count(*) FILTER (WHERE h.state='returned')
          ) AS counts
       FROM assignments a
       LEFT JOIN classes c ON c.id=a.class_id AND ($1::text IS NULL OR c.owner_id=$1)
       LEFT JOIN batches b ON b.id=a.batch_id AND ($1::text IS NULL OR b.owner_id=$1)
       LEFT JOIN papers p ON p.id=b.paper_id
       LEFT JOIN assignment_submissions h ON h.assignment_id=a.id
       LEFT JOIN memberships m ON m.class_id=a.class_id AND m.student_id=h.student_id
       LEFT JOIN submissions s ON s.id=h.submission_id AND s.batch_id=a.batch_id
       WHERE ($1::text IS NULL OR a.owner_id=$1)
         AND ($2::text IS NULL OR a.class_id=$2)
         AND ($3::text IS NULL OR a.batch_id=$3)
       GROUP BY a.id, c.id, b.id, p.id`,
      [ownerId, classId, batchId],
    );
    return rows.map((row) => ({
      ...parse('assignments', row),
      className: row.class_name ?? '',
      paperId: row.paper_id,
      showAnswers: row.show_answers ?? false,
      counts: assignmentCounts.parse(row.counts),
    }));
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
  async paperListSummaries(ownerId?: string, sourceKind?: 'library' | 'draft' | 'all'): Promise<PaperListSummary[]> {
    const params: unknown[] = [];
    const where: string[] = [];
    if (ownerId) where.push(`owner_id=$${params.push(ownerId)}`);
    if (sourceKind && sourceKind !== 'all') where.push(`source_kind=$${params.push(sourceKind)}`);
    if (sourceKind !== 'all') where.push(`NOT (source_kind='draft' AND jsonb_array_length(source_files)=0)`);
    const { rows } = await this.query(
      `SELECT id,owner_id,title,subject,source_kind,status,page_count,progress_text,error,created_at,updated_at,
       jsonb_array_length(source_files) AS source_file_count,jsonb_array_length(answer_files) AS answer_file_count,
       COALESCE((SELECT bool_and(file->>'mime'='application/vnd.openxmlformats-officedocument.wordprocessingml.document') FROM jsonb_array_elements(source_files) file),false) AS all_source_files_word
       FROM papers ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC`, params);
    return rows.map((row) => ({ id: row.id, ownerId: row.owner_id, title: row.title, subject: row.subject,
      sourceKind: row.source_kind, status: row.status, pageCount: row.page_count, progressText: row.progress_text,
      error: row.error, sourceFileCount: Number(row.source_file_count), answerFileCount: Number(row.answer_file_count),
      allSourceFilesWord: Boolean(row.all_source_files_word), createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString() })) as PaperListSummary[];
  }
  async batchFeedSummaries(ownerId?: string): Promise<BatchFeedSummary[]> {
    const params: unknown[] = [];
    const ownerClause = ownerId ? `WHERE b.owner_id=$${params.push(ownerId)}` : '';
    const { rows } = await this.query(
      `SELECT b.id,b.owner_id,b.title,b.class_id,
       CASE WHEN p.id IS NOT NULL AND NOT (p.source_kind='draft' AND jsonb_array_length(p.source_files)=0) THEN b.paper_id ELSE NULL END AS paper_id,
       CASE WHEN p.id IS NOT NULL AND NOT (p.source_kind='draft' AND jsonb_array_length(p.source_files)=0) THEN p.title ELSE NULL END AS paper_title,
       b.created_at,b.published,
       json_build_object('total',count(s.id),'running',count(*) FILTER(WHERE s.status IN ('queued','grading')),
       'done',count(*) FILTER(WHERE s.status='done'),'failed',count(*) FILTER(WHERE s.status='failed'),
       'needsReview',count(*) FILTER(WHERE s.needs_review_count>0)) AS counts
       FROM batches b LEFT JOIN papers p ON p.id=b.paper_id AND p.owner_id=b.owner_id LEFT JOIN submissions s ON s.batch_id=b.id
       ${ownerClause} GROUP BY b.id,p.id ORDER BY b.created_at DESC`, params);
    return rows.map((row) => ({ id: row.id, ownerId: row.owner_id, title: row.title, classId: row.class_id,
      paperId: row.paper_id, paperTitle: row.paper_title, status: row.counts.running > 0 ? 'running' : row.counts.failed > 0 && row.counts.done === 0 ? 'failed' : row.counts.total > 0 ? 'done' : 'queued',
      published: row.published, createdAt: new Date(row.created_at).toISOString(), counts: row.counts }));
  }
  async mistakeSourcesByResultIds(
    resultIds: string[],
    ownerId?: string,
  ): Promise<Map<string, MistakeSourceRecord>> {
    const uniqueIds = [...new Set(resultIds.filter(Boolean))];
    const out = new Map<string, MistakeSourceRecord>();
    if (uniqueIds.length === 0) return out;
    const params: unknown[] = [uniqueIds];
    const ownerClause = ownerId ? ` AND b.owner_id = $${params.push(ownerId)}` : '';
    const { rows } = await this.query(
      `SELECT qr.id AS question_result_id,
              qr.question_no,
              qr.page,
              s.id AS submission_id,
              s.label AS submission_label,
              s.student_id,
              b.id AS batch_id,
              b.title AS batch_title,
              b.class_id,
              c.name AS class_name,
              b.owner_id
       FROM question_results qr
       JOIN submissions s ON s.id = qr.submission_id
       JOIN batches b ON b.id = s.batch_id
       LEFT JOIN classes c ON c.id = b.class_id
       WHERE qr.id = ANY($1::text[])${ownerClause}`,
      params,
    );
    for (const r of rows) {
      const pageNum =
        typeof r.page === 'number'
          ? r.page
          : typeof r.page === 'string' && r.page.trim() !== ''
            ? Number(r.page)
            : Number.NaN;
      const page = Number.isInteger(pageNum) && pageNum >= 1 ? pageNum : null;
      const questionResultId = String(r.question_result_id);
      const classId = typeof r.class_id === 'string' && r.class_id ? r.class_id : null;
      const studentId = typeof r.student_id === 'string' && r.student_id ? r.student_id : null;
      out.set(questionResultId, {
        questionResultId,
        ownerId: String(r.owner_id),
        batchId: String(r.batch_id),
        batchTitle: String(r.batch_title ?? ''),
        submissionId: String(r.submission_id),
        submissionLabel: String(r.submission_label ?? ''),
        questionNo: String(r.question_no ?? ''),
        page,
        ...(classId ? { classId, className: String(r.class_name ?? '') } : {}),
        ...(studentId ? { studentId } : {}),
      });
    }
    return out;
  }
  private buildSearchConditions<K extends SearchTable>(k: K, f: SearchFilter, args: unknown[]) {
    const param = (v: unknown) => '$' + args.push(v);
    const conditions = ['owner_id=$1'];
    if (f.paperId) {
      if (k === 'questions') {
        conditions.push(
          `EXISTS (SELECT 1 FROM paper_items pi WHERE pi.question_id = questions.id AND pi.paper_id = ${param(f.paperId)})`,
        );
      } else {
        conditions.push('paper_id=' + param(f.paperId));
      }
    }
    if (f.topicId) conditions.push('topic_ids @> ' + param(JSON.stringify([f.topicId])) + '::jsonb');
    if (f.favorite !== undefined) conditions.push('favorite=' + param(f.favorite));
    if (f.mastered !== undefined) conditions.push('mastered=' + param(f.mastered));
    if (k === 'questions') {
      if (f.poolStatus) conditions.push('pool_status=' + param(f.poolStatus));
      else if (!f.includeIncomplete) conditions.push("pool_status <> 'incomplete'");
      if (f.subject) conditions.push('subject=' + param(f.subject));
      if (f.kind) conditions.push('kind=' + param(f.kind));
    }
    if (k === 'mistakes' && (f.classId || f.studentId)) {
      const subClauses = ['qr.id = mistakes.question_result_id', 'b.owner_id = $1'];
      if (f.classId) subClauses.push('b.class_id=' + param(f.classId));
      if (f.studentId) subClauses.push('s.student_id=' + param(f.studentId));
      conditions.push(
        `EXISTS (SELECT 1 FROM question_results qr JOIN submissions s ON s.id = qr.submission_id JOIN batches b ON b.id = s.batch_id WHERE ${subClauses.join(' AND ')})`,
      );
    }
    return { conditions, param };
  }
  private async search<K extends SearchTable>(
    k: K,
    f: SearchFilter,
    limit: number,
    text?: string,
    vec?: number[],
  ) {
    const args: unknown[] = [f.ownerId];
    const { conditions, param } = this.buildSearchConditions(k, f, args);
    let rank = 'id';
    if (vec) {
      conditions.push('embedding IS NOT NULL');
      if (f.embeddingSpace) conditions.push('embedding_space=' + param(f.embeddingSpace));
      rank = 'embedding <=> ' + param(JSON.stringify(embedding.parse(vec))) + '::vector';
    } else if (text?.trim()) {
      const cleaned = text.trim().slice(0, 400);
      const tokens = [...new Set(cleaned.split(/\s+/))].slice(0, 24);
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
      const hits = terms.map((t) => `${hay} ILIKE ${param('%' + t.replace(/[\\%_]/g, '\\$&') + '%')}`);
      const qParam = param(cleaned);
      // 仅使用 gin_trgm_ops 原生可索引操作符（ILIKE 与 %），再用 similarity 参与排序
      conditions.push(`(${hits.join(' OR ')} OR ${hay} % ${qParam})`);
      rank = `(${hits.map((h) => `(${h})::int`).join('+')} * 0.25 + similarity(${hay}, ${qParam})) DESC, id`;
    }
    const { rows } = await this.query(
      `SELECT ${liteSelectCols(k)} FROM ${table(k)} WHERE ${conditions.join(' AND ')} ORDER BY ${rank} LIMIT ${param(limit)}`,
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
  async keywordScored<K extends SearchTable>(
    k: K,
    f: SearchFilter,
    text: string,
    limit: number,
  ): Promise<Array<{ row: Entities[K]; score: number }>> {
    const cleaned = text.trim().slice(0, 400);
    if (!cleaned) return [];
    const args: unknown[] = [f.ownerId];
    const { conditions, param } = this.buildSearchConditions(k, f, args);

    const { match, scoreExpr } = keywordSql(k, cleaned, param);
    conditions.push(match);
    const { rows } = await this.query(
      `SELECT ${liteSelectCols(k)}, (${scoreExpr}) AS _score FROM ${table(k)} WHERE ${conditions.join(' AND ')} ORDER BY _score DESC, id LIMIT ${param(limit)}`,
      args,
    );
    return rows.map((row) => parseKeywordRow(k, row));
  }
  async questionKeywordPage(f: SearchFilter, text: string, { limit, offset, excludeIds }: QuestionKeywordPage) {
    const cleaned = text.trim().slice(0, 400);
    if (!cleaned) return { items: [], total: 0 };
    const args: unknown[] = [f.ownerId];
    const { conditions, param } = this.buildSearchConditions('questions', f, args);
    const { match, scoreExpr } = keywordSql('questions', cleaned, param);
    conditions.push(match);
    if (excludeIds?.length) conditions.push(`id <> ALL(${param(excludeIds)}::text[])`);
    const where = conditions.join(' AND ');
    // 同一快照计数和取页。空页或只需计数时，左连接仍保留总数。
    const { rows } = await this.query(
      `SELECT counts.total, page.*
       FROM (SELECT count(*)::int AS total FROM questions WHERE ${where}) counts
       LEFT JOIN (
         SELECT ${liteSelectCols('questions')}, ${scoreExpr} AS _score
         FROM questions WHERE ${where}
         ORDER BY _score DESC, id LIMIT ${param(limit)} OFFSET ${param(offset)}
       ) page ON true
       ORDER BY page._score DESC, page.id`,
      args,
    );
    return {
      items: rows.filter((row) => row.id != null).map(({ total, ...row }) => parseKeywordRow('questions', row)),
      total: Number(rows[0].total),
    };
  }
  async nearestScored<K extends SearchTable>(
    k: K,
    f: SearchFilter,
    v: number[],
    limit: number,
  ): Promise<Array<{ row: Entities[K]; similarity: number }>> {
    const args: unknown[] = [f.ownerId];
    const { conditions, param } = this.buildSearchConditions(k, f, args);
    conditions.push('embedding IS NOT NULL');
    if (f.embeddingSpace) conditions.push('embedding_space=' + param(f.embeddingSpace));
    const vecParam = param(JSON.stringify(embedding.parse(v)));
    const tieBreak = k === 'questions' ? ', id' : '';
    const { rows } = await this.query(
      `SELECT ${liteSelectCols(k)}, (1 - (embedding <=> ${vecParam}::vector)) AS _sim FROM ${table(k)} WHERE ${conditions.join(' AND ')} ORDER BY embedding <=> ${vecParam}::vector${tieBreak} LIMIT ${param(limit)}`,
      args,
    );
    return rows.map((raw) => {
      const { _sim, ...rest } = raw as Record<string, unknown>;
      const num = Number(_sim);
      const similarity = Number.isFinite(num) ? Math.min(1, Math.max(-1, num)) : 0;
      return { row: parse(k, rest), similarity };
    });
  }
  async listVectorIndexCandidates<K extends SearchTable>(
    k: K,
  ): Promise<Array<{ id: string; ownerId: string; hasEmbedding: boolean; embeddingSpace: string; contentFingerprint?: string }>> {
    const extraCols = k === 'questions' ? ', content_fingerprint' : '';
    const { rows } = await this.query(
      `SELECT id, owner_id, (embedding IS NOT NULL) AS has_embedding, embedding_space${extraCols} FROM ${table(k)} ORDER BY id`,
    );
    return rows.map((r) => ({
      id: String(r.id),
      ownerId: String(r.owner_id),
      hasEmbedding: Boolean(r.has_embedding),
      embeddingSpace: String(r.embedding_space ?? ''),
      ...(k === 'questions' ? { contentFingerprint: String(r.content_fingerprint ?? '') } : {}),
    }));
  }
  async listQuestionsPage(opts: {
    ownerId: string;
    poolStatus?: 'verified' | 'candidate' | 'incomplete';
    includeIncomplete?: boolean;
    kind?: Entities['questions']['kind'];
    subject?: string;
    limit: number;
    offset: number;
  }): Promise<{ items: Entities['questions'][]; total: number }> {
    const params: unknown[] = [opts.ownerId];
    const clauses = ['owner_id = $1'];
    if (opts.poolStatus) {
      params.push(opts.poolStatus);
      clauses.push(`pool_status = $${params.length}`);
    } else if (!opts.includeIncomplete) {
      clauses.push("pool_status <> 'incomplete'");
    }
    if (opts.kind) {
      params.push(opts.kind);
      clauses.push(`kind = $${params.length}`);
    }
    if (opts.subject) {
      params.push(opts.subject);
      clauses.push(`subject = $${params.length}`);
    }
    const where = clauses.join(' AND ');
    const countRes = await this.query(`SELECT count(*)::int AS cnt FROM questions WHERE ${where}`, params);
    const total = Number(countRes.rows[0]?.cnt ?? 0);
    if (total === 0 || opts.offset >= total) {
      return { items: [], total };
    }
    const pageParams = [...params, opts.limit, opts.offset];
    const { rows } = await this.query(
      `SELECT ${liteSelectCols('questions')} FROM questions WHERE ${where} ORDER BY updated_at DESC, id ASC LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
      pageParams,
    );
    return {
      items: rows.map((row) => parse('questions', row)),
      total,
    };
  }
  async isFigureKeyReferencedInJsonb(key: string): Promise<boolean> {
    const qRes = await this.query(
      `SELECT 1 FROM questions
       WHERE (
         (structured_options <> '[]'::jsonb AND EXISTS (
           SELECT 1 FROM jsonb_array_elements(structured_options) elem
           WHERE elem->>'figureImageKey' = $1
         ))
         OR (parts <> '[]'::jsonb AND EXISTS (
           SELECT 1 FROM jsonb_array_elements(parts) part
           WHERE part->>'figureImageKey' = $1
              OR (part ? 'structuredOptions' AND EXISTS (
                SELECT 1 FROM jsonb_array_elements(part->'structuredOptions') opt
                WHERE opt->>'figureImageKey' = $1
              ))
         ))
       )
       LIMIT 1`,
      [key],
    );
    if (qRes.rows.length > 0) return true;
    const pqRes = await this.query(
      `SELECT 1 FROM paper_questions
       WHERE (
         (structured_options <> '[]'::jsonb AND EXISTS (
           SELECT 1 FROM jsonb_array_elements(structured_options) elem
           WHERE elem->>'figureImageKey' = $1
         ))
         OR (parts <> '[]'::jsonb AND EXISTS (
           SELECT 1 FROM jsonb_array_elements(parts) part
           WHERE part->>'figureImageKey' = $1
              OR (part ? 'structuredOptions' AND EXISTS (
                SELECT 1 FROM jsonb_array_elements(part->'structuredOptions') opt
                WHERE opt->>'figureImageKey' = $1
              ))
         ))
       )
       LIMIT 1`,
      [key],
    );
    return pqRes.rows.length > 0;
  }
  close() {
    return this.pool.end();
  }
}
export async function listLite<K extends Entity>(
  db: Repositories,
  k: K,
  filter: Filter<K> = {},
): Promise<Entities[K][]> {
  if (db instanceof PgRepositories) {
    return db.listLite(k, filter);
  }
  const rows = await db.list(k, filter);
  if (k === 'mistakes' || k === 'paperQuestions' || k === 'questions') {
    return rows.map((r) => ({ ...r, embedding: null })) as Entities[K][];
  }
  return rows;
}
export async function listIn<K extends Entity, C extends keyof Entities[K] & string>(
  db: Repositories,
  k: K,
  col: C,
  values: readonly string[],
  filter: Filter<K> = {},
  opts?: { lite?: boolean },
): Promise<Entities[K][]> {
  if (db instanceof PgRepositories) {
    return db.listIn(k, col, values, filter, opts);
  }
  const set = new Set(values.filter(Boolean));
  if (set.size === 0) return [];
  const rows = (await db.list(k, filter)).filter((r) => {
    const val = (r as Record<string, unknown>)[col];
    return typeof val === 'string' && set.has(val);
  });
  if (opts?.lite && (k === 'mistakes' || k === 'paperQuestions' || k === 'questions')) {
    return rows.map((r) => ({ ...r, embedding: null })) as Entities[K][];
  }
  return rows;
}
export async function countRows<K extends Entity>(
  db: Repositories,
  k: K,
  filter: Filter<K> = {},
): Promise<number> {
  if (db instanceof PgRepositories) {
    return db.countRows(k, filter);
  }
  return (await db.list(k, filter)).length;
}
export interface VectorIndexCandidate {
  id: string;
  ownerId: string;
  hasEmbedding: boolean;
  embeddingSpace: string;
  contentFingerprint?: string;
}
export async function listVectorIndexCandidates<K extends SearchTable>(
  db: Repositories,
  k: K,
): Promise<VectorIndexCandidate[]> {
  if (db instanceof PgRepositories) {
    return db.listVectorIndexCandidates(k);
  }
  const rows = await db.list(k);
  return rows
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((r) => ({
      id: r.id,
      ownerId: r.ownerId,
      hasEmbedding: Boolean(r.embedding),
      embeddingSpace: r.embeddingSpace,
      ...(k === 'questions' && 'contentFingerprint' in r ? { contentFingerprint: r.contentFingerprint } : {}),
    }));
}
export async function listQuestionsPage(
  db: Repositories,
  opts: {
    ownerId: string;
    poolStatus?: 'verified' | 'candidate' | 'incomplete';
    includeIncomplete?: boolean;
    kind?: Entities['questions']['kind'];
    subject?: string;
    limit: number;
    offset: number;
  },
): Promise<{ items: Entities['questions'][]; total: number }> {
  if (db instanceof PgRepositories) {
    return db.listQuestionsPage(opts);
  }
  const filter: Filter<'questions'> = {
    ownerId: opts.ownerId,
    ...(opts.poolStatus ? { poolStatus: opts.poolStatus } : {}),
    ...(opts.kind ? { kind: opts.kind } : {}),
    ...(opts.subject ? { subject: opts.subject } : {}),
  };
  const rows = (await listLite(db, 'questions', filter))
    .filter((row) => (opts.poolStatus || opts.includeIncomplete ? true : row.poolStatus !== 'incomplete'))
    .sort((x, y) => y.updatedAt.localeCompare(x.updatedAt) || x.id.localeCompare(y.id));
  return {
    items: rows.slice(opts.offset, opts.offset + opts.limit),
    total: rows.length,
  };
}
export async function isFigureKeyReferencedInJsonb(
  db: Repositories,
  key: string,
): Promise<boolean> {
  if (db instanceof PgRepositories) {
    return db.isFigureKeyReferencedInJsonb(key);
  }
  const hasKeyInRow = (row: Partial<Pick<Entities['questions'], 'structuredOptions' | 'parts'>>) =>
    (row.structuredOptions ?? []).some((o) => o.figureImageKey === key) ||
    (row.parts ?? []).some(
      (p) => p.figureImageKey === key || p.structuredOptions.some((o) => o.figureImageKey === key),
    );
  const questions = await listLite(db, 'questions');
  if (questions.some(hasKeyInRow)) return true;
  const paperQuestions = await listLite(db, 'paperQuestions');
  return paperQuestions.some(hasKeyInRow);
}
export const pgFromEnv = (env = process.env) =>
  new PgRepositories(
    new pg.Pool({
      max: 25,
      connectionTimeoutMillis: 5000,
      ...databaseConfig(env),
    }),
  );
