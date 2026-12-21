import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  isFigureKeyReferencedInJsonb,
  MemoryRepositories,
  migrate,
  pgFromEnv,
  pgPoolConfigFromEnv,
  PgRepositories,
} from './index.js';

const pgUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;

describe('PG pool timeout guardrails and spatial repositories', () => {
  it('configures safe default timeouts in pgPoolConfigFromEnv and supports env overrides', () => {
    const defaults = pgPoolConfigFromEnv({
      DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:5432/hongbi',
    });
    expect(defaults.statement_timeout).toBe(60_000);
    expect(defaults.lock_timeout).toBe(15_000);
    expect(defaults.idle_in_transaction_session_timeout).toBe(60_000);
    expect(defaults.max).toBe(25);
    expect(defaults.connectionTimeoutMillis).toBe(5000);

    const overridden = pgPoolConfigFromEnv({
      DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:5432/hongbi',
      PG_POOL_MAX: '12',
      PG_CONNECT_TIMEOUT_MS: '3000',
      PG_STATEMENT_TIMEOUT_MS: '45000',
      PG_LOCK_TIMEOUT_MS: '8000',
      PG_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS: '30000',
    });
    expect(overridden.max).toBe(12);
    expect(overridden.connectionTimeoutMillis).toBe(3000);
    expect(overridden.statement_timeout).toBe(45_000);
    expect(overridden.lock_timeout).toBe(8000);
    expect(overridden.idle_in_transaction_session_timeout).toBe(30_000);

    // Invalid / non-positive env values safely fall back to defaults instead of disabling timeouts
    const safeFallback = pgPoolConfigFromEnv({
      DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:5432/hongbi',
      PG_STATEMENT_TIMEOUT_MS: '0',
      PG_LOCK_TIMEOUT_MS: '-5',
      PG_IDLE_IN_TX_TIMEOUT_MS: 'invalid',
    });
    expect(safeFallback.statement_timeout).toBe(60_000);
    expect(safeFallback.lock_timeout).toBe(15_000);
    expect(safeFallback.idle_in_transaction_session_timeout).toBe(60_000);
  });

  it('MemoryRepositories persists documentPages + spatialRegions and cascades deletion without treating documentPages.ownerId as a users FK', async () => {
    const db = new MemoryRepositories();
    const at = new Date().toISOString();
    const paperId = randomUUID();
    const dp = await db.put('documentPages', {
      id: `dp_${randomUUID().replace(/-/g, '')}`,
      ownerType: 'paper',
      ownerId: paperId,
      pageSetId: paperId,
      pageIndex: 2,
      sourceFileIndex: 0,
      sourcePageNo: 2,
      printedPageLabel: '第2页',
      widthPx: 1697,
      heightPx: 2400,
      rotationDeg: 0,
      pdfMatrix: [2, 0, 0, 2, 0, 0],
      fullImageKey: `pages/paper/${paperId}/2/full`,
      previewImageKey: `pages/paper/${paperId}/2/preview`,
      createdAt: at,
    });
    const sr = await db.put('spatialRegions', {
      id: `sr_${randomUUID().replace(/-/g, '')}`,
      documentPageId: dp.id,
      targetType: 'question_stem_figure',
      targetId: randomUUID(),
      subKey: '',
      bboxNorm: [120, 240, 680, 720],
      rawReportedPage: 2,
      cropImageKey: `papers/${paperId}/figures/q5.jpg`,
      cropMode: 'default',
      origin: 'ai',
      verificationStatus: 'page_mismatch_warning',
      verificationNote: '疑似错页',
      createdAt: at,
      updatedAt: at,
    });
    expect((await db.get('spatialRegions', sr.id))?.rawReportedPage).toBe(2);
    await db.remove('documentPages', dp.id);
    expect(await db.get('spatialRegions', sr.id)).toBeUndefined();
  });
});

describe.skipIf(!pgUrl)('Real PG16: 0015 migration, idempotency, indexes, JSONB GIN lookup & session timeouts', () => {
  it('upgrades an existing 0000..0014 database cleanly with 0015, stays 100% idempotent, verifies all required indexes & cascade delete', async () => {
    const adminPool = new pg.Pool({ connectionString: pgUrl });
    const tempDbName = `hongbi_m0b_0015_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const baseUrl = new URL(pgUrl!);
    baseUrl.pathname = `/${tempDbName}`;
    const tempDbUrl = baseUrl.toString();

    await adminPool.query(`CREATE DATABASE ${tempDbName}`);
    try {
      // 1. Simulate existing production DB at 0000..0014
      const preMigrations = [
        '0000_v3',
        '0001_v3_provider_apis',
        '0002_v3_provider_thinking',
        '0003_v3_pr2_ux_and_search',
        '0004_v3_pr3a_prompt_templates',
        '0005_v3_pr3b_rubric_and_steps',
        '0006_v3_pr3c_solve_anchor_and_calibration',
        '0007_v3_pr3d_adversarial_recheck',
        '0008_upload_idempotency',
        '0009_mistake_figure_columns',
        '0010_submission_grading_runs',
        '0011_class_assignments_and_student_portal',
        '0012_paper_figure_and_ssot',
        '0013_question_pool_and_composite_schema',
        '0014_provider_max_thinking',
      ];
      const setupClient = new pg.Client({ connectionString: tempDbUrl });
      await setupClient.connect();
      try {
        await setupClient.query('CREATE TABLE IF NOT EXISTS hongbi_migrations (name text PRIMARY KEY)');
        for (const name of preMigrations) {
          const sql = await readFile(new URL(`../migrations/${name}.sql`, import.meta.url), 'utf8');
          await setupClient.query(sql);
          await setupClient.query('INSERT INTO hongbi_migrations VALUES ($1)', [name]);
        }
      } finally {
        await setupClient.end();
      }

      // 2. Run migrate() to upgrade from 0014 -> 0015
      await migrate(tempDbUrl);
      // Re-run migrate() (no-op) AND re-execute 0015 SQL directly to verify SQL idempotency
      await migrate(tempDbUrl);
      const sql0015 = await readFile(
        new URL('../migrations/0015_spatial_provenance_and_indexes.sql', import.meta.url),
        'utf8',
      );
      const verifyClient = new pg.Client({ connectionString: tempDbUrl });
      await verifyClient.connect();
      try {
        await verifyClient.query(sql0015);

        // 3. Verify EVERY required index from 0015 exists in pg_indexes
        const { rows: idxRows } = await verifyClient.query<{ indexname: string }>(
          `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`,
        );
        const indexNames = new Set(idxRows.map((r) => r.indexname));
        const expectedIndexes = [
          'document_pages_owner_type_owner_id_page_set_id_page_index_key',
          'spatial_regions_target_idx',
          'spatial_regions_target_id_idx',
          'spatial_regions_page_idx',
          'spatial_regions_crop_key_idx',
          'spatial_regions_verification_idx',
          'submissions_status_idx',
          'submissions_student_idx',
          'question_results_status_idx',
          'question_results_paper_question_idx',
          'question_results_paper_item_idx',
          'question_results_answer_slice_key_idx',
          'batches_paper_idx',
          'batches_owner_created_idx',
          'papers_status_idx',
          'papers_owner_created_idx',
          'memberships_student_idx',
          'sessions_user_idx',
          'sessions_expires_idx',
          'mistakes_question_result_idx',
          'mistakes_paper_question_idx',
          'mistakes_topic_ids_gin_idx',
          'mistakes_history_result_ids_gin_idx',
          'questions_structured_options_gin_idx',
          'questions_parts_gin_idx',
          'paper_questions_structured_options_gin_idx',
          'paper_questions_parts_gin_idx',
        ];
        for (const name of expectedIndexes) {
          expect(indexNames.has(name), `missing index: ${name}`).toBe(true);
        }
        expect(indexNames.has('document_pages_owner_idx')).toBe(false);

        // 4. Verify real PG16 session timeout settings via pgFromEnv
        const repo = pgFromEnv({
          DATABASE_URL: tempDbUrl,
          PG_STATEMENT_TIMEOUT_MS: '42000',
          PG_LOCK_TIMEOUT_MS: '9000',
          PG_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS: '33000',
        });
        const timeoutPool = new pg.Pool(
          pgPoolConfigFromEnv({
            DATABASE_URL: tempDbUrl,
            PG_STATEMENT_TIMEOUT_MS: '42000',
            PG_LOCK_TIMEOUT_MS: '9000',
            PG_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS: '33000',
          }),
        );
        try {
          const timeoutCheck = await timeoutPool.query(
            `SELECT current_setting('statement_timeout') AS st,
                    current_setting('lock_timeout') AS lt,
                    current_setting('idle_in_transaction_session_timeout') AS it`,
          );
          expect(timeoutCheck.rows[0]).toEqual({ st: '42s', lt: '9s', it: '33s' });

          // 5. Verify document_pages + spatial_regions CRUD & ON DELETE CASCADE on PG16
          const at = new Date().toISOString();
          const paperId = randomUUID();
          const dp = await repo.put('documentPages', {
            id: `dp_${randomUUID().replace(/-/g, '')}`,
            ownerType: 'paper',
            ownerId: paperId,
            pageSetId: paperId,
            pageIndex: 2,
            sourceFileIndex: 0,
            sourcePageNo: 2,
            printedPageLabel: '第2页 共4页',
            widthPx: 1697,
            heightPx: 2400,
            rotationDeg: 90,
            pdfMatrix: [2, 0, 0, 2, 0, 0],
            fullImageKey: `pages/paper/${paperId}/2/full`,
            previewImageKey: `pages/paper/${paperId}/2/preview`,
            createdAt: at,
          });
          const qTargetId = randomUUID();
          const sr = await repo.put('spatialRegions', {
            id: `sr_${randomUUID().replace(/-/g, '')}`,
            documentPageId: dp.id,
            targetType: 'question_stem_figure',
            targetId: qTargetId,
            subKey: '',
            bboxNorm: [100, 200, 650, 700],
            rawReportedPage: 2,
            cropImageKey: `papers/${paperId}/figures/q5.jpg`,
            cropMode: 'default',
            origin: 'ai',
            verificationStatus: 'page_mismatch_warning',
            verificationNote: '第 8 题疑错页',
            diagramIrVersion: 'ir-v1',
            redrawQualityScore: 0.92,
            createdAt: at,
            updatedAt: at,
          });
          const loadedSr = await repo.get('spatialRegions', sr.id);
          expect(loadedSr).toMatchObject({
            id: sr.id,
            documentPageId: dp.id,
            targetType: 'question_stem_figure',
            targetId: qTargetId,
            rawReportedPage: 2,
            verificationStatus: 'page_mismatch_warning',
            diagramIrVersion: 'ir-v1',
          });
          expect(loadedSr?.redrawQualityScore).toBeCloseTo(0.92, 4);

          await repo.remove('documentPages', dp.id);
          expect(await repo.get('spatialRegions', sr.id)).toBeUndefined();

          // 6. Verify isFigureKeyReferencedInJsonb with GIN indexes & cross-owner safety
          const ownerA = randomUUID();
          const ownerB = randomUUID();
          await repo.put('users', {
            id: ownerA,
            username: `t_a_${ownerA.slice(0, 8)}`,
            role: 'teacher',
            passwordHash: '',
            prefs: {},
            createdAt: at,
          });
          await repo.put('users', {
            id: ownerB,
            username: `t_b_${ownerB.slice(0, 8)}`,
            role: 'teacher',
            passwordHash: '',
            prefs: {},
            createdAt: at,
          });
          const sharedOptKey = `questions/${randomUUID()}/figures/opt-A-shared.jpg`;
          const partOptKey = `questions/${randomUUID()}/figures/opt-B-part.jpg`;
          await repo.put('questions', {
            id: randomUUID(),
            ownerId: ownerB,
            stemLatex: '跨租户共享选项图母题',
            kind: 'choice',
            structuredOptions: [{ key: 'A', contentLatex: '', figureSvg: null, figureImageKey: sharedOptKey }],
            parts: [
              {
                id: 'p-1',
                partNo: '(1)',
                kind: 'choice',
                maxScore: 3,
                stemLatex: '小问',
                structuredOptions: [{ key: 'B', contentLatex: '', figureSvg: null, figureImageKey: partOptKey }],
                optionLayout: 'grid-2',
                answerLatex: 'B',
                analysisLatex: '',
                rubric: [],
                figureSvg: null,
                figureImageKey: null,
              },
            ],
            createdAt: at,
            updatedAt: at,
          });

          // Even when scoped hint ownerA is passed, cross-owner reference held by ownerB MUST return true (never delete shared figure!)
          expect(await isFigureKeyReferencedInJsonb(repo, sharedOptKey, ownerA)).toBe(true);
          expect(await isFigureKeyReferencedInJsonb(repo, partOptKey, ownerA)).toBe(true);
          expect(await isFigureKeyReferencedInJsonb(repo, 'questions/nonexistent/figures/none.jpg', ownerA)).toBe(
            false,
          );

          // Confirm PG16 planner can use the new jsonb_path_ops GIN indexes
          await verifyClient.query('BEGIN');
          await verifyClient.query('SET LOCAL enable_seqscan = off');
          const planRes = await verifyClient.query(
            `EXPLAIN (FORMAT JSON)
             SELECT 1 FROM questions
             WHERE structured_options @> $1::jsonb
                OR parts @> $1::jsonb
                OR parts @> $2::jsonb
             LIMIT 1`,
            [
              JSON.stringify([{ figureImageKey: sharedOptKey }]),
              JSON.stringify([{ structuredOptions: [{ figureImageKey: sharedOptKey }] }]),
            ],
          );
          await verifyClient.query('ROLLBACK');
          const planText = JSON.stringify(planRes.rows[0]);
          expect(planText).toContain('questions_structured_options_gin_idx');
          expect(planText).toContain('questions_parts_gin_idx');

          // 7. Verify admin-stats SQL aggregation survives dirty JSONB ('null', 'NaN', 'Infinity', float strings, non-object extraCalls)
          const dirtyBatchId = randomUUID();
          const dirtySubId = randomUUID();
          await repo.put('batches', {
            id: dirtyBatchId,
            ownerId: ownerA,
            title: '脏数据测试批',
            createdAt: at,
          });
          await repo.put('submissions', {
            id: dirtySubId,
            batchId: dirtyBatchId,
            label: 'S1',
            sourceFiles: [{ key: 's1.png', mime: 'image/png', name: 's1.png', bytes: 10 }],
            status: 'done',
            createdAt: at,
            updatedAt: at,
          });
          const qrValid = randomUUID();
          const qrDirtyStrings = randomUUID();
          const qrJsonNull = randomUUID();
          await verifyClient.query(
            `INSERT INTO question_results (id, submission_id, order_index, question_no, verdict, max_score, status, ai_meta, updated_at)
             VALUES
               ($1, $4, 0, '1', 'correct', 5, 'ok', $5::jsonb, $7),
               ($2, $4, 1, '2', 'wrong', 5, 'ok', $6::jsonb, $7),
               ($3, $4, 2, '3', 'correct', 5, 'ok', 'null'::jsonb, $7)`,
            [
              qrValid,
              qrDirtyStrings,
              qrJsonNull,
              dirtySubId,
              JSON.stringify({
                callId: 'call-valid-1',
                inputTokens: 100.8,
                outputTokens: 50,
                costUsd: 0.125,
                extraCalls: [
                  null,
                  'not-an-object',
                  { inputTokens: 'N/A', outputTokens: 'NaN', costUsd: 'Infinity' },
                  { inputTokens: 20, outputTokens: 10, costUsd: 0.025 },
                ],
              }),
              JSON.stringify({
                callId: 'call-dirty-2',
                inputTokens: '1e3',
                outputTokens: 'bad',
                costUsd: 'NaN',
                extraCalls: 'not-an-array',
              }),
              at,
            ],
          );
          const overviewStats = await repo.adminOverviewStats();
          const userStats = await repo.adminUserStats();
          const usageA = overviewStats.aiUsageByUser.get(ownerA);
          expect(usageA).toEqual({ totalTokens: 180, estimatedCostUsd: 0.15 });
          expect(userStats.get(ownerA)?.totalTokens).toBe(180);
          expect(userStats.get(ownerA)?.estimatedCostUsd).toBeCloseTo(0.15, 10);
        } finally {
          await timeoutPool.end();
          await repo.close();
        }
      } finally {
        await verifyClient.end();
      }
    } finally {
      await adminPool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [tempDbName],
      );
      await adminPool.query(`DROP DATABASE IF EXISTS ${tempDbName}`);
      await adminPool.end();
    }
  }, 30_000);
});

// Keep PgRepositories type import verified
const _checkPgClass: typeof PgRepositories = PgRepositories;
void _checkPgClass;
