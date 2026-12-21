import pg from 'pg';
import {
  assignmentCounts,
  embedding,
  entities,
  normalizeQuestionNo,
  studentAssignmentListItem,
  studentClassView,
} from '@hongbi/schema';
import type {
  Entities,
  EntityInput,
  QuestionPart,
  StudentClassView,
  StudentMistakeView,
} from '@hongbi/schema';
import { Conflict } from './repositories.js';
import { keywordSql } from './keyword.js';
import { queryAdminOverviewStats, queryAdminUserStats } from './admin-stats.js';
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
  StudentMistakeQueryFilter,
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
  async studentClasses(studentId: string): Promise<StudentClassView[]> {
    const { rows } = await this.query(
      `SELECT c.id, c.name, c.code, COALESCE(u.username, '') AS teacher_username, m.joined_at
       FROM memberships m
       JOIN classes c ON c.id = m.class_id
       LEFT JOIN users u ON u.id = c.owner_id
       WHERE m.student_id = $1
       ORDER BY m.joined_at DESC, c.id COLLATE "C" ASC`,
      [studentId],
    );
    return rows
      .map((row) => studentClassView.parse(decodeRow(row)))
      .sort((x, y) => y.joinedAt.localeCompare(x.joinedAt) || x.id.localeCompare(y.id));
  }
  async studentMistakes(filter: StudentMistakeQueryFilter): Promise<StudentMistakeView[]> {
    if (filter.ids && filter.ids.length === 0) return [];
    const params: unknown[] = [filter.studentId];
    const where: string[] = ['m.owner_id = $1'];
    if (filter.favorite !== undefined) {
      params.push(filter.favorite);
      where.push(`m.favorite = $${params.length}`);
    }
    if (filter.corrected !== undefined) {
      params.push(filter.corrected);
      where.push(`(jsonb_array_length(m.corrections) > 0) = $${params.length}`);
    }
    if (filter.ids) {
      params.push([...new Set(filter.ids.filter(Boolean))]);
      where.push(`m.id = ANY($${params.length}::text[])`);
    }
    if (filter.mistakeId) {
      params.push(filter.mistakeId);
      where.push(`m.id = $${params.length}`);
    }
    if (filter.questionResultId) {
      params.push(filter.questionResultId);
      where.push(
        `(m.question_result_id = $${params.length} OR m.history_result_ids @> jsonb_build_array($${params.length}::text))`,
      );
    }
    const { rows } = await this.query(
      `WITH base AS (
         SELECT
           m.id, m.attempt_count, m.title, m.question_result_id, m.paper_question_id, m.question_id AS m_qid,
           m.stem_latex AS m_stem, m.student_wrong_latex, m.analysis_latex AS m_analysis,
           m.figure_svg AS m_fig_svg, m.figure_image_key AS m_fig_key, m.figure_mode AS m_fig_mode,
           m.favorite, m.mastered, m.corrections, m.created_at, m.updated_at,
           qr.id AS qr_id, qr.question_no, qr.page AS qr_page, qr.wrong_excerpt_latex, qr.comment AS qr_comment,
           qr.answer_slice_key, qr.updated_at AS qr_updated_at,
           COALESCE(
             qr.id IS NOT NULL
             AND (qr.answer_slice_key IS NOT NULL OR jsonb_array_length(qr.answer_regions) > 0 OR qr.anchor_y IS NOT NULL),
             false
           ) AS has_slice_evidence,
           CASE
             WHEN qr.id IS NULL THEN NULL
             WHEN qr.question_id IS NOT NULL THEN qr.question_id
             WHEN hist.distinct_qids = 1 THEN hist.sole_qid
             ELSE NULL
           END AS eff_qr_qid,
           CASE
             WHEN qr.id IS NULL THEN NULL
             WHEN qr.question_id IS NULL AND hist.distinct_qids > 1 THEN NULL
             ELSE qr.paper_question_id
           END AS eff_qr_pq_id,
           CASE
             WHEN qr.id IS NULL THEN NULL
             WHEN qr.question_id IS NULL AND hist.distinct_qids > 1 THEN NULL
             ELSE qr.paper_item_id
           END AS eff_qr_pi_id,
           s.id AS sub_id,
           b.id AS batch_id, b.owner_id AS batch_owner_id, b.title AS batch_title,
           b.paper_id AS batch_paper_id, b.published AS batch_published, b.show_answers AS batch_show_answers,
           b.draft_standard AS batch_draft_standard,
           COALESCE(
             b.id IS NOT NULL AND b.paper_id IS NOT NULL
             AND NOT COALESCE(p.id IS NOT NULL AND p.source_kind = 'draft' AND jsonb_array_length(p.source_files) = 0, false),
             false
           ) AS batch_has_formal_paper,
           a.id AS asgn_id, a.title AS asgn_title,
           c.id AS class_id, c.name AS class_name,
           asub.state AS my_as_state, asub.submission_id AS my_as_sub_id
         FROM mistakes m
         LEFT JOIN question_results qr ON qr.id = m.question_result_id
         LEFT JOIN LATERAL (
           SELECT
             count(DISTINCT hm.question_id) FILTER (WHERE hm.question_id IS NOT NULL) AS distinct_qids,
             min(hm.question_id) FILTER (WHERE hm.question_id IS NOT NULL) AS sole_qid
           FROM mistakes hm
           WHERE hm.question_result_id = qr.id
         ) hist ON qr.id IS NOT NULL AND qr.question_id IS NULL
         LEFT JOIN submissions s ON s.id = qr.submission_id AND s.student_id = $1
         LEFT JOIN batches b ON b.id = s.batch_id
         LEFT JOIN papers p ON p.id = b.paper_id
         LEFT JOIN assignments a ON a.batch_id = b.id
         LEFT JOIN classes c ON c.id = a.class_id
         LEFT JOIN assignment_submissions asub ON asub.assignment_id = a.id AND asub.student_id = $1
         WHERE ${where.join(' AND ')}
       ), joined AS (
         SELECT
           base.*,
           COALESCE(base.paper_question_id, base.eff_qr_pq_id, base.eff_qr_pi_id) AS slot_lookup_id,
           COALESCE(pq.id IS NOT NULL AND base.batch_owner_id IS NOT NULL AND pq.owner_id = base.batch_owner_id, false) AS slot_valid,
           pq.id AS pq_id, pq.question_id AS pq_qid, pq.stem_latex AS pq_stem, pq.analysis_latex AS pq_analysis,
           pq.figure_svg AS pq_fig_svg, pq.figure_image_key AS pq_fig_key, pq.figure_mode AS pq_fig_mode,
           pq.parts AS pq_parts, pq.options_json AS pq_options_json, pq.structured_options AS pq_structured_options,
           pq.option_layout AS pq_option_layout, pq.figure_kind AS pq_figure_kind, pq.answer_source AS pq_answer_source
         FROM base
         LEFT JOIN paper_questions pq
           ON pq.id = COALESCE(base.paper_question_id, base.eff_qr_pq_id, base.eff_qr_pi_id)
       ), resolved AS (
         SELECT
           j.*,
           COALESCE(CASE WHEN j.sub_id IS NOT NULL THEN j.eff_qr_qid END, j.m_qid, CASE WHEN j.slot_valid THEN j.pq_qid END) AS resolved_qid,
           COALESCE(CASE WHEN j.sub_id IS NOT NULL THEN j.eff_qr_qid END, j.m_qid) AS hist_id,
           COALESCE(q.id IS NOT NULL AND (j.batch_id IS NULL OR (j.batch_owner_id IS NOT NULL AND q.owner_id = j.batch_owner_id)), false) AS pool_valid,
           q.id AS q_id, q.stem_latex AS q_stem, q.analysis_latex AS q_analysis,
           q.figure_svg AS q_fig_svg, q.figure_image_key AS q_fig_key, q.figure_mode AS q_fig_mode,
           q.parts AS q_parts, q.options_json AS q_options_json, q.structured_options AS q_structured_options,
           q.option_layout AS q_option_layout, q.figure_kind AS q_figure_kind, q.answer_source AS q_answer_source
         FROM joined j
         LEFT JOIN questions q
           ON q.id = COALESCE(CASE WHEN j.sub_id IS NOT NULL THEN j.eff_qr_qid END, j.m_qid, CASE WHEN j.slot_valid THEN j.pq_qid END)
       ), flags AS (
         SELECT
           r.*,
           COALESCE(r.slot_valid IS TRUE AND (r.resolved_qid IS NULL OR (r.pq_qid IS NOT NULL AND r.pq_qid = r.resolved_qid)), false) AS pq_matched,
           COALESCE(r.slot_valid IS TRUE AND (r.hist_id IS NULL OR (r.pq_qid IS NOT NULL AND r.pq_qid = r.hist_id)), false) AS hist_matched,
           COALESCE(
             (r.hist_id IS NOT NULL AND r.m_qid IS NOT NULL AND r.hist_id <> r.m_qid)
             OR (
               r.m_qid IS NULL
               AND r.slot_valid IS TRUE
               AND NOT COALESCE(r.slot_valid IS TRUE AND (r.hist_id IS NULL OR (r.pq_qid IS NOT NULL AND r.pq_qid = r.hist_id)), false)
             ),
             false
           ) AS use_hist_source,
           COALESCE(
             r.qr_id IS NOT NULL AND r.sub_id IS NOT NULL AND r.batch_id IS NOT NULL
             AND r.batch_published IS TRUE
             AND (r.asgn_id IS NULL OR COALESCE(r.my_as_state = 'returned' AND r.my_as_sub_id = r.sub_id, false)),
             false
           ) AS can_view_batch_result,
           COALESCE(
             r.batch_id IS NULL
             AND (r.question_result_id IS NOT NULL OR r.paper_question_id IS NOT NULL OR r.m_qid IS NOT NULL),
             false
           ) AS is_orphaned
         FROM resolved r
       ), content AS (
         SELECT
           f.*,
           COALESCE(
             CASE
               WHEN f.batch_id IS NOT NULL THEN (f.can_view_batch_result IS TRUE AND f.batch_show_answers IS TRUE)
               ELSE (f.is_orphaned IS NOT TRUE)
             END,
             false
           ) AS show_answers,
           CASE
             WHEN f.use_hist_source IS NOT TRUE THEN f.m_stem
             WHEN f.hist_matched IS TRUE THEN COALESCE(f.pq_stem, '')
             WHEN f.pool_valid IS TRUE AND f.q_id = f.hist_id THEN COALESCE(f.q_stem, '')
             ELSE COALESCE(CASE WHEN f.sub_id IS NOT NULL THEN f.wrong_excerpt_latex END, '')
           END AS content_stem,
           CASE
             WHEN f.use_hist_source IS NOT TRUE THEN f.m_analysis
             WHEN f.hist_matched IS TRUE THEN COALESCE(f.pq_analysis, '')
             WHEN f.pool_valid IS TRUE AND f.q_id = f.hist_id THEN COALESCE(f.q_analysis, '')
             ELSE ''
           END AS content_analysis,
           CASE
             WHEN f.use_hist_source IS NOT TRUE THEN f.m_fig_svg
             WHEN f.hist_matched IS TRUE THEN f.pq_fig_svg
             WHEN f.pool_valid IS TRUE AND f.q_id = f.hist_id THEN f.q_fig_svg
             ELSE NULL
           END AS content_fig_svg,
           CASE
             WHEN f.use_hist_source IS NOT TRUE THEN (f.m_fig_key IS NOT NULL)
             WHEN f.hist_matched IS TRUE THEN (f.pq_fig_key IS NOT NULL)
             WHEN f.pool_valid IS TRUE AND f.q_id = f.hist_id THEN (f.q_fig_key IS NOT NULL)
             ELSE false
           END AS has_figure_image,
           CASE
             WHEN f.use_hist_source IS NOT TRUE THEN f.m_fig_mode
             WHEN f.hist_matched IS TRUE THEN COALESCE(f.pq_fig_mode, 'auto')
             WHEN f.pool_valid IS TRUE AND f.q_id = f.hist_id THEN COALESCE(f.q_fig_mode, 'auto')
             ELSE 'auto'
           END AS content_fig_mode
         FROM flags f
       )
       SELECT
         c.id,
         c.resolved_qid AS question_id,
         c.attempt_count,
         c.title,
         c.content_stem AS stem_latex,
         c.student_wrong_latex,
         CASE
           WHEN c.show_answers IS NOT TRUE THEN ''
           WHEN c.batch_id IS NOT NULL AND c.qr_id IS NOT NULL THEN
             COALESCE(
               NULLIF(c.content_analysis, ''),
               NULLIF(CASE WHEN c.pq_matched IS TRUE THEN c.pq_analysis END, ''),
               NULLIF(CASE WHEN c.pool_valid IS TRUE THEN c.q_analysis END, ''),
               ''
             )
           ELSE
             COALESCE(
               NULLIF(c.content_analysis, ''),
               NULLIF(CASE WHEN c.pool_valid IS TRUE THEN c.q_analysis END, ''),
               ''
             )
         END AS base_analysis_latex,
         CASE
           WHEN c.show_answers IS TRUE
             AND c.batch_id IS NOT NULL AND c.qr_id IS NOT NULL
             AND NULLIF(c.content_analysis, '') IS NULL
             AND NULLIF(CASE WHEN c.pq_matched IS TRUE THEN c.pq_analysis END, '') IS NULL
             AND NULLIF(CASE WHEN c.pool_valid IS TRUE THEN c.q_analysis END, '') IS NULL
             AND c.batch_draft_standard IS NOT NULL
             AND c.batch_draft_standard->>'status' = 'ready'
             AND (
               (c.pq_matched IS NOT TRUE AND c.slot_lookup_id IS NULL AND c.resolved_qid IS NULL)
               OR (c.batch_has_formal_paper IS NOT TRUE AND c.pq_matched IS TRUE)
             )
           THEN c.batch_draft_standard->'questions'
           ELSE NULL
         END AS fallback_draft_questions,
         CASE
           WHEN c.show_answers IS TRUE AND c.batch_id IS NOT NULL AND c.qr_id IS NOT NULL THEN COALESCE(c.qr_comment, '')
           ELSE ''
         END AS fallback_qr_comment,
         c.content_fig_svg AS figure_svg,
         c.has_figure_image,
         c.content_fig_mode AS figure_mode,
         CASE
           WHEN c.pq_matched AND jsonb_array_length(c.pq_parts) > 0 THEN c.pq_parts
           WHEN c.pool_valid THEN c.q_parts
           ELSE '[]'::jsonb
         END AS parts,
         CASE
           WHEN c.pq_matched AND jsonb_array_length(c.pq_options_json) > 0 THEN c.pq_options_json
           WHEN c.pool_valid THEN c.q_options_json
           ELSE '[]'::jsonb
         END AS options_json,
         CASE
           WHEN c.pq_matched AND jsonb_array_length(c.pq_structured_options) > 0 THEN c.pq_structured_options
           WHEN c.pool_valid THEN c.q_structured_options
           ELSE '[]'::jsonb
         END AS structured_options,
         CASE
           WHEN c.pq_matched AND c.pq_option_layout <> 'auto' THEN c.pq_option_layout
           WHEN c.pool_valid THEN c.q_option_layout
           WHEN c.pq_matched THEN c.pq_option_layout
           ELSE 'auto'
         END AS option_layout,
         CASE
           WHEN c.pq_matched AND c.pq_figure_kind <> 'none' THEN c.pq_figure_kind
           WHEN c.pool_valid THEN c.q_figure_kind
           WHEN c.pq_matched THEN c.pq_figure_kind
           ELSE 'none'
         END AS figure_kind,
         CASE
           WHEN c.pq_matched AND c.pq_answer_source <> 'none' THEN c.pq_answer_source
           WHEN c.pool_valid THEN c.q_answer_source
           WHEN c.pq_matched THEN c.pq_answer_source
           ELSE 'none'
         END AS answer_source,
         c.can_view_batch_result,
         c.has_slice_evidence,
         c.answer_slice_key,
         c.qr_updated_at,
         c.favorite,
         c.mastered,
         c.corrections,
         c.show_answers,
         (c.qr_id IS NOT NULL AND c.sub_id IS NOT NULL AND c.batch_id IS NOT NULL) AS has_source,
         c.class_id,
         c.class_name,
         c.asgn_id,
         c.asgn_title,
         c.batch_title,
         c.qr_id,
         c.question_no,
         c.qr_page,
         c.created_at,
         c.updated_at
       FROM content c
       ORDER BY c.updated_at DESC, c.id COLLATE "C" ASC`,
      params,
    );

    return rows.map((row) => {
      const showAnswers = Boolean(row.show_answers);
      let analysisLatex = showAnswers ? String(row.base_analysis_latex ?? '') : '';
      if (showAnswers && !analysisLatex) {
        const draftQs = Array.isArray(row.fallback_draft_questions)
          ? (row.fallback_draft_questions as Array<{ no?: string; analysisLatex?: string }>)
          : null;
        if (draftQs && typeof row.question_no === 'string') {
          const normNo = normalizeQuestionNo(row.question_no);
          const hit = draftQs.find((dq) => typeof dq.no === 'string' && normalizeQuestionNo(dq.no) === normNo);
          if (hit?.analysisLatex) analysisLatex = hit.analysisLatex;
        }
        if (!analysisLatex && row.fallback_qr_comment) {
          analysisLatex = String(row.fallback_qr_comment);
        }
      }
      const rawParts = (Array.isArray(row.parts) ? row.parts : []) as QuestionPart[];
      const parts = showAnswers
        ? rawParts
        : rawParts.map((p) => ({
            ...p,
            answerLatex: '',
            analysisLatex: '',
            rubric: [],
          }));
      const rawCorrections = (Array.isArray(row.corrections) ? row.corrections : []) as Array<{
        createdAt: string;
        answer: string;
        note?: string;
        imageKey?: string | null;
        imageMime?: 'image/jpeg' | 'image/png' | 'image/webp' | null;
        aiReview?: Entities['mistakes']['corrections'][number]['aiReview'];
      }>;
      const qrId = typeof row.qr_id === 'string' ? row.qr_id : null;
      const answerSliceKey = typeof row.answer_slice_key === 'string' && row.answer_slice_key ? row.answer_slice_key : null;
      const qrUpdatedAt =
        row.qr_updated_at instanceof Date
          ? row.qr_updated_at.toISOString()
          : typeof row.qr_updated_at === 'string' && row.qr_updated_at
            ? row.qr_updated_at
            : null;
      const sliceVersion = answerSliceKey || qrUpdatedAt;
      const answerSliceUrl =
        Boolean(row.can_view_batch_result) && Boolean(row.has_slice_evidence) && qrId
          ? '/api/results/' +
            encodeURIComponent(qrId) +
            '/slice' +
            (sliceVersion ? '?v=' + encodeURIComponent(sliceVersion) : '')
          : null;
      const pageNum = typeof row.qr_page === 'number' ? row.qr_page : Number(row.qr_page);
      const source =
        Boolean(row.has_source) && qrId
          ? {
              classId: typeof row.class_id === 'string' ? row.class_id : null,
              className: String(row.class_name ?? ''),
              assignmentId: typeof row.asgn_id === 'string' ? row.asgn_id : null,
              assignmentTitle: String(row.asgn_title ?? row.batch_title ?? ''),
              questionResultId: qrId,
              questionNo: String(row.question_no ?? ''),
              page: Number.isInteger(pageNum) && pageNum >= 1 ? pageNum : null,
              showAnswers,
            }
          : null;

      return {
        id: String(row.id),
        questionId: typeof row.question_id === 'string' ? row.question_id : null,
        attemptCount: Number(row.attempt_count ?? 1),
        title: String(row.title ?? ''),
        stemLatex: String(row.stem_latex ?? ''),
        studentWrongLatex: String(row.student_wrong_latex ?? ''),
        analysisLatex,
        figureSvg: typeof row.figure_svg === 'string' ? row.figure_svg : null,
        hasFigureImage: Boolean(row.has_figure_image),
        figureMode: (row.figure_mode ?? 'auto') as StudentMistakeView['figureMode'],
        parts,
        optionsJson: Array.isArray(row.options_json) ? row.options_json : [],
        structuredOptions: Array.isArray(row.structured_options) ? row.structured_options : [],
        optionLayout: (row.option_layout ?? 'auto') as StudentMistakeView['optionLayout'],
        figureKind: (row.figure_kind ?? 'none') as StudentMistakeView['figureKind'],
        answerSource: (row.answer_source ?? 'none') as StudentMistakeView['answerSource'],
        answerSliceUrl,
        favorite: Boolean(row.favorite),
        mastered: Boolean(row.mastered),
        correctionCount: rawCorrections.length,
        corrected: rawCorrections.length > 0,
        corrections: rawCorrections.map((c, index) => ({
          index,
          createdAt: c.createdAt,
          answer: c.answer,
          ...(c.note !== undefined ? { note: c.note } : {}),
          hasImage: Boolean(c.imageKey),
          imageMime: c.imageMime ?? null,
          ...(c.aiReview ? { aiReview: c.aiReview } : {}),
        })),
        source,
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
        updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
      };
    }).sort((x, y) => y.updatedAt.localeCompare(x.updatedAt) || x.id.localeCompare(y.id));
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
  async adminOverviewStats() {
    return queryAdminOverviewStats((sql, params) => this.query(sql, params));
  }
  async adminUserStats() {
    return queryAdminUserStats((sql, params) => this.query(sql, params));
  }
  async isFigureKeyReferencedInJsonb(key: string, ownerId?: string): Promise<boolean> {
    const optNeedle = JSON.stringify([{ figureImageKey: key }]);
    const partOptNeedle = JSON.stringify([{ structuredOptions: [{ figureImageKey: key }] }]);
    const checkScope = async (scopedOwnerId?: string): Promise<boolean> => {
      const ownerClause = scopedOwnerId ? 'owner_id = $3 AND ' : '';
      const params = scopedOwnerId ? [optNeedle, partOptNeedle, scopedOwnerId] : [optNeedle, partOptNeedle];
      const qRes = await this.query(
        `SELECT 1 FROM questions
         WHERE ${ownerClause}(
           structured_options @> $1::jsonb
           OR parts @> $1::jsonb
           OR parts @> $2::jsonb
         )
         LIMIT 1`,
        params,
      );
      if (qRes.rows.length > 0) return true;
      const pqRes = await this.query(
        `SELECT 1 FROM paper_questions
         WHERE ${ownerClause}(
           structured_options @> $1::jsonb
           OR parts @> $1::jsonb
           OR parts @> $2::jsonb
         )
         LIMIT 1`,
        params,
      );
      return pqRes.rows.length > 0;
    };
    if (ownerId && (await checkScope(ownerId))) {
      return true;
    }
    return checkScope();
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
  ownerId?: string,
): Promise<boolean> {
  if (db instanceof PgRepositories) {
    return db.isFigureKeyReferencedInJsonb(key, ownerId);
  }
  const hasKeyInRow = (row: Partial<Pick<Entities['questions'], 'structuredOptions' | 'parts'>>) =>
    (row.structuredOptions ?? []).some((o) => o.figureImageKey === key) ||
    (row.parts ?? []).some(
      (p) => p.figureImageKey === key || p.structuredOptions.some((o) => o.figureImageKey === key),
    );
  if (ownerId) {
    const ownerQuestions = await listLite(db, 'questions', { ownerId });
    if (ownerQuestions.some(hasKeyInRow)) return true;
    const ownerPqs = await listLite(db, 'paperQuestions', { ownerId });
    if (ownerPqs.some(hasKeyInRow)) return true;
  }
  const questions = await listLite(db, 'questions');
  if (questions.some(hasKeyInRow)) return true;
  const paperQuestions = await listLite(db, 'paperQuestions');
  return paperQuestions.some(hasKeyInRow);
}
function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
export function pgPoolConfigFromEnv(env = process.env): pg.PoolConfig {
  return {
    max: parsePositiveIntEnv(env.PG_POOL_MAX, 25),
    connectionTimeoutMillis: parsePositiveIntEnv(env.PG_CONNECT_TIMEOUT_MS, 5000),
    statement_timeout: parsePositiveIntEnv(
      env.PG_STATEMENT_TIMEOUT_MS ?? env.STATEMENT_TIMEOUT_MS,
      60_000,
    ),
    lock_timeout: parsePositiveIntEnv(env.PG_LOCK_TIMEOUT_MS ?? env.LOCK_TIMEOUT_MS, 15_000),
    idle_in_transaction_session_timeout: parsePositiveIntEnv(
      env.PG_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS ?? env.PG_IDLE_IN_TX_TIMEOUT_MS,
      60_000,
    ),
    ...databaseConfig(env),
  };
}
export const pgFromEnv = (env = process.env) => new PgRepositories(new pg.Pool(pgPoolConfigFromEnv(env)));
