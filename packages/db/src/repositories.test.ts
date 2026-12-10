import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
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
    const tpl = await db.put('promptTemplates', {
      id: randomUUID(),
      ownerId: owner,
      scope: 'grade',
      name: '高三过程严判',
      description: '严格检查符号',
      body: '逐行检查推导过程',
      createdAt: at,
      updatedAt: at,
    });
    expect(await db.get('promptTemplates', tpl.id)).toMatchObject({
      ownerId: owner,
      scope: 'grade',
      name: '高三过程严判',
    });
    expect(await db.list('promptTemplates', { ownerId: owner, scope: 'grade' })).toHaveLength(1);
    const updatedTpl = await db.put('promptTemplates', {
      ...tpl,
      name: '高三压轴严判',
      body: '逐行检查推导过程并核查定义域',
    });
    expect(updatedTpl.name).toBe('高三压轴严判');

    const p = await db.put('papers', {
      id: randomUUID(),
      ownerId: owner,
      title: 'test',
      promptTemplateId: 'builtin-extract-fidelity',
      sourceFiles: src,
      createdAt: at,
      updatedAt: at,
    });
    expect(p.promptTemplateId).toBe('builtin-extract-fidelity');
    expect(p.sourceKind).toBe('library');
    const pDraft = await db.put('papers', { ...p, sourceKind: 'draft' });
    expect((await db.get('papers', p.id))?.sourceKind).toBe('draft');
    expect((await db.put('papers', { ...pDraft, sourceKind: 'library' })).sourceKind).toBe('library');
    const b = await db.put('batches', {
      id: randomUUID(),
      ownerId: owner,
      title: 'test',
      paperId: p.id,
      promptTemplateId: tpl.id,
      highRes: true,
      solveBeforeGrade: true,
      recheckMode: 'smart',
      draftStandard: {
        status: 'ready',
        sourceSubmissionId: null,
        generatedAt: at,
        updatedAt: at,
        questions: [
          {
            no: '1',
            kind: 'written',
            maxScore: 5,
            stemLatex: '解方程 $2x=4$',
            answerLatex: '$x=2$',
            analysisLatex: '两边同除 2',
            rubric: [{ id: 'r-1', step: '求解', points: 5, rule: '' }],
          },
        ],
      },
      createdAt: at,
    });
    expect(b.promptTemplateId).toBe(tpl.id);
    expect(b.highRes).toBe(true);
    expect(b.solveBeforeGrade).toBe(true);
    expect(b.recheckMode).toBe('smart');
    expect(b.draftStandard?.questions).toHaveLength(1);
    expect((await db.get('batches', b.id))?.draftStandard?.questions[0].rubric[0].id).toBe('r-1');
    const bBuiltin = await db.put('batches', {
      id: randomUUID(),
      ownerId: owner,
      title: 'builtin-ref',
      promptTemplateId: 'builtin-grade-strict',
      createdAt: at,
    });
    expect(bBuiltin.promptTemplateId).toBe('builtin-grade-strict');
    expect(bBuiltin.highRes).toBe(false);
    expect(bBuiltin.recheckMode).toBe('off');
    await db.remove('batches', bBuiltin.id);
    const s = await db.put('submissions', {
      id: randomUUID(),
      batchId: b.id,
      label: 's',
      sourceFiles: src,
      status: 'done',
      needsReviewCount: 1,
      exportKey: 'exports/compact.pdf',
      exportDetailedKey: 'exports/detailed.pdf',
      createdAt: at,
      updatedAt: at,
    });
    expect(await db.get('submissions', s.id)).toMatchObject({
      exportKey: 'exports/compact.pdf',
      exportDetailedKey: 'exports/detailed.pdf',
      answerSheetWarning: null,
    });
    await db.put('submissions', {
      ...s,
      answerSheetWarning: '检测到当前答卷为纯答题卡，缺少原题题干与配图',
    });
    expect((await db.get('submissions', s.id))?.answerSheetWarning).toBe(
      '检测到当前答卷为纯答题卡，缺少原题题干与配图',
    );
    await db.put('submissions', { ...s, answerSheetWarning: null });
    expect((await db.get('submissions', s.id))?.answerSheetWarning).toBeNull();
    await db.put('submissions', { ...s, id: randomUUID(), status: 'queued', needsReviewCount: 0 });
    const qr = await db.put('questionResults', {
      id: randomUUID(),
      submissionId: s.id,
      orderIndex: 0,
      questionNo: '1',
      page: 2,
      pages: [2, 3],
      verdict: 'partial',
      score: 3,
      maxScore: 5,
      status: 'regrading',
      studentSteps: ['2x + 3 = 7', '2x = 10'],
      stepScores: [
        { stepId: 'r-1', step: '列方程', score: 2, maxScore: 2, note: '列式正确' },
        { stepId: 'r-2', step: '求解', score: 1, maxScore: 3, note: '移项变号错' },
      ],
      stepScoresOverridden: true,
      errorTag: 'calculation',
      regradeOptions: { instructions: '核查第二步', promptTemplateId: null },
      recheck: {
        status: 'pending',
        model: 'alt-model',
        agreed: false,
        verdict: 'partial',
        score: 2,
        maxScore: 5,
        stepScores: [
          { stepId: 'r-1', step: '列方程', score: 2, maxScore: 2, note: '' },
          { stepId: 'r-2', step: '求解', score: 0, maxScore: 3, note: '移项错误' },
        ],
        errorTag: 'calculation',
        issues: ['第二步移项变号错误应扣满 3 分'],
        comment: '独立复核建议 2 分',
        checkedAt: at,
      },
      updatedAt: at,
    });
    expect(await db.get('questionResults', qr.id)).toMatchObject({
      page: 2,
      pages: [2, 3],
      studentSteps: ['2x + 3 = 7', '2x = 10'],
      stepScores: [
        { stepId: 'r-1', step: '列方程', score: 2, maxScore: 2, note: '列式正确' },
        { stepId: 'r-2', step: '求解', score: 1, maxScore: 3, note: '移项变号错' },
      ],
      stepScoresOverridden: true,
      errorTag: 'calculation',
      regradeOptions: {
        instructions: '核查第二步',
        promptTemplateId: null,
      },
      recheck: {
        status: 'pending',
        model: 'alt-model',
        agreed: false,
        score: 2,
        issues: ['第二步移项变号错误应扣满 3 分'],
      },
    });
    await db.put('questionResults', {
      ...qr,
      status: 'ok',
      stepScoresOverridden: false,
      errorTag: null,
      regradeOptions: null,
      recheck: null,
    });
    expect(await db.get('questionResults', qr.id)).toMatchObject({
      stepScoresOverridden: false,
      errorTag: null,
      regradeOptions: null,
      recheck: null,
    });
    expect((await db.batchSummaries(owner))[0].counts).toEqual({
      total: 2,
      done: 1,
      running: 1,
      failed: 0,
      needsReview: 1,
    });
    const sourceMap = await db.mistakeSourcesByResultIds([qr.id, qr.id, 'missing-result-id']);
    expect(sourceMap.size).toBe(1);
    expect(sourceMap.get(qr.id)).toEqual({
      questionResultId: qr.id,
      ownerId: owner,
      batchId: b.id,
      batchTitle: b.title,
      submissionId: s.id,
      submissionLabel: s.label,
      questionNo: qr.questionNo,
      page: 2,
    });
    expect((await db.mistakeSourcesByResultIds([qr.id], owner)).size).toBe(1);
    expect((await db.mistakeSourcesByResultIds([qr.id], 'different-owner')).size).toBe(0);
    expect((await db.mistakeSourcesByResultIds([])).size).toBe(0);
    const q = await db.put('paperQuestions', {
      id: randomUUID(),
      ownerId: owner,
      paperId: p.id,
      orderIndex: 0,
      no: '1',
      stemLatex: 'algebra',
      rubric: [
        { id: 'r-1', step: '设未知数并列方程', points: 2, rule: '方程等价即可' },
        { id: 'r-2', step: '解得正确结果', points: 3, rule: '' },
      ],
      normalizedText: 'algebra geometry',
      embedding: v(1, 0),
      createdAt: at,
      updatedAt: at,
    });
    expect((await db.get('paperQuestions', q.id))?.rubric).toEqual([
      { id: 'r-1', step: '设未知数并列方程', points: 2, rule: '方程等价即可' },
      { id: 'r-2', step: '解得正确结果', points: 3, rule: '' },
    ]);
    expect(q.figureImageKey).toBeNull();
    expect(q.figureMode).toBe('auto');
    await db.put('paperQuestions', {
      ...q,
      figureImageKey: `papers/${p.id}/figures/${q.id}.jpg`,
      figureMode: 'image',
    });
    expect(await db.get('paperQuestions', q.id)).toMatchObject({
      figureImageKey: `papers/${p.id}/figures/${q.id}.jpg`,
      figureMode: 'image',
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
    const scoredNear = await db.nearestScored('paperQuestions', { ownerId: owner }, v(0, 1), 2);
    expect(scoredNear[0].row.id).toBe(other.id);
    expect(scoredNear[0].similarity).toBeCloseTo(1, 5);
    expect(scoredNear[1].row.id).toBe(q.id);
    expect(scoredNear[1].similarity).toBeCloseTo(0, 5);
    const scoredKw = await db.keywordScored('paperQuestions', { ownerId: owner }, 'ALGEBRA geometry', 2);
    expect(scoredKw[0].row.id).toBe(q.id);
    expect(scoredKw[0].score).toBeGreaterThan(0.5);
    expect(scoredKw[0].score).toBeLessThanOrEqual(1);
    if (scoredKw.length > 1) {
      expect(scoredKw[0].score).toBeGreaterThan(scoredKw[1].score);
    }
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

    // Class assignments, single-active student submissions, SET NULL on submission delete,
    // and per-owner (ownerId, questionResultId) mistake isolation parity.
    const studentId = randomUUID();
    await db.put('users', {
      id: studentId,
      username: 'stu_' + studentId.slice(0, 8),
      role: 'student',
      prefs: {},
      passwordHash: '',
      createdAt: at,
    });
    try {
      const cls = await db.put('classes', {
        id: randomUUID(),
        ownerId: owner,
        name: '高一（1）班',
        code: String(100000 + (Math.floor(Math.random() * 899999) % 899999)),
        createdAt: at,
      });
      const asgn = await db.put('assignments', {
        id: randomUUID(),
        ownerId: owner,
        classId: cls.id,
        batchId: b.id,
        title: '周测一',
        description: '请按时提交',
        attachments: src,
        dueAt: at,
        allowResubmit: true,
        status: 'open',
        createdAt: at,
        updatedAt: at,
      });
      expect(await db.get('assignments', asgn.id)).toMatchObject({
        classId: cls.id,
        batchId: b.id,
        title: '周测一',
        status: 'open',
      });
      // Unique batchId on assignments
      await expect(
        db.put('assignments', { ...asgn, id: randomUUID(), title: 'dup-batch' }),
      ).rejects.toBeInstanceOf(Conflict);

      const asSub = await db.put('assignmentSubmissions', {
        id: randomUUID(),
        assignmentId: asgn.id,
        studentId,
        submissionId: s.id,
        files: src,
        note: '第一版',
        revision: 1,
        state: 'graded',
        teacherNote: '不错',
        submittedAt: at,
        returnedAt: null,
        updatedAt: at,
      });
      expect(await db.get('assignmentSubmissions', asSub.id)).toMatchObject({
        assignmentId: asgn.id,
        studentId,
        submissionId: s.id,
        revision: 1,
        state: 'graded',
      });
      // Unique (assignmentId, studentId)
      await expect(
        db.put('assignmentSubmissions', { ...asSub, id: randomUUID(), submissionId: null }),
      ).rejects.toBeInstanceOf(Conflict);
      // Multiple rows with submissionId = null are permitted for different students
      const student2Id = randomUUID();
      await db.put('users', {
        id: student2Id,
        username: 'stu2_' + student2Id.slice(0, 8),
        role: 'student',
        prefs: {},
        passwordHash: '',
        createdAt: at,
      });
      try {
        const asSub2 = await db.put('assignmentSubmissions', {
          id: randomUUID(),
          assignmentId: asgn.id,
          studentId: student2Id,
          submissionId: null,
          files: src,
          revision: 1,
          state: 'submitted',
          submittedAt: at,
          updatedAt: at,
        });
        expect(asSub2.submissionId).toBeNull();
        // Unique non-null submissionId across assignmentSubmissions
        await expect(
          db.put('assignmentSubmissions', { ...asSub2, submissionId: s.id }),
        ).rejects.toBeInstanceOf(Conflict);

        // Per-owner mistake uniqueness: teacher & student can share the same questionResultId
        const teacherMistake = await db.put('mistakes', {
          id: randomUUID(),
          ownerId: owner,
          questionResultId: qr.id,
          title: '第 1 题',
          stemLatex: 'stem',
          createdAt: at,
          updatedAt: at,
        });
        const studentMistake = await db.put('mistakes', {
          id: randomUUID(),
          ownerId: studentId,
          questionResultId: qr.id,
          title: '第 1 题',
          stemLatex: 'stem',
          corrections: [
            { createdAt: at, answer: 'x=2', imageKey: 'mistakes/k/corrections/1.png', imageMime: 'image/png' },
          ],
          createdAt: at,
          updatedAt: at,
        });
        expect(studentMistake.corrections[0]).toMatchObject({
          imageKey: 'mistakes/k/corrections/1.png',
          imageMime: 'image/png',
        });
        // Duplicate (ownerId, questionResultId) rejected
        await expect(
          db.put('mistakes', { ...teacherMistake, id: randomUUID() }),
        ).rejects.toBeInstanceOf(Conflict);
        // Multiple manual mistakes with questionResultId = null for same owner allowed
        const mNull1 = await db.put('mistakes', {
          id: randomUUID(),
          ownerId: studentId,
          questionResultId: null,
          title: '手动错题 1',
          stemLatex: 's1',
          createdAt: at,
          updatedAt: at,
        });
        const mNull2 = await db.put('mistakes', {
          id: randomUUID(),
          ownerId: studentId,
          questionResultId: null,
          title: '手动错题 2',
          stemLatex: 's2',
          createdAt: at,
          updatedAt: at,
        });
        expect(mNull1.id).not.toBe(mNull2.id);

        // Removing submission sets assignmentSubmissions.submissionId to null (ON DELETE SET NULL)
        await db.remove('submissions', s.id);
        expect((await db.get('assignmentSubmissions', asSub.id))?.submissionId).toBeNull();
        // Removing batch cascades assignment & assignmentSubmissions
        await db.remove('batches', b.id);
        expect(await db.get('assignments', asgn.id)).toBeUndefined();
        expect(await db.get('assignmentSubmissions', asSub.id)).toBeUndefined();
      } finally {
        await db.remove('users', student2Id);
      }
    } finally {
      await db.remove('users', studentId);
    }

    await db.remove('users', owner);
    expect(await db.get('promptTemplates', tpl.id)).toBeUndefined();
  } finally {
    await db.remove('users', owner);
  }
}
it('memory repository: transactions, relations, aggregate counts and search', () =>
  contract(new MemoryRepositories()));
it('PgRepositories.mistakeSourcesByResultIds executes a single batch JOIN query with deduplication and owner filtering', async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const fakePool = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      return {
        rows: [
          {
            question_result_id: 'qr-1',
            question_no: '14',
            page: 2,
            submission_id: 'sub-1',
            submission_label: '张三',
            batch_id: 'batch-1',
            batch_title: '期中数学卷',
            owner_id: 'teacher-1',
          },
          {
            question_result_id: 'qr-2',
            question_no: '18',
            page: 0,
            submission_id: 'sub-2',
            submission_label: '李四',
            batch_id: 'batch-1',
            batch_title: '期中数学卷',
            owner_id: 'teacher-1',
          },
        ],
      };
    },
    end: async () => {},
  } as unknown as pg.Pool;
  const pgDb = new PgRepositories(fakePool);

  // Empty input issues zero SQL queries
  expect((await pgDb.mistakeSourcesByResultIds([])).size).toBe(0);
  expect(queries).toHaveLength(0);

  // Multiple result IDs (with duplicates) issue exactly 1 batch JOIN query
  const result = await pgDb.mistakeSourcesByResultIds(['qr-1', 'qr-2', 'qr-1'], 'teacher-1');
  expect(queries).toHaveLength(1);
  expect(queries[0].sql).toMatch(/FROM question_results qr/i);
  expect(queries[0].sql).toMatch(/JOIN submissions s ON s\.id = qr\.submission_id/i);
  expect(queries[0].sql).toMatch(/JOIN batches b ON b\.id = s\.batch_id/i);
  expect(queries[0].sql).toContain('qr.id = ANY($1::text[])');
  expect(queries[0].sql).toContain('b.owner_id = $2');
  expect(queries[0].params).toEqual([['qr-1', 'qr-2'], 'teacher-1']);

  expect(result.get('qr-1')).toEqual({
    questionResultId: 'qr-1',
    ownerId: 'teacher-1',
    batchId: 'batch-1',
    batchTitle: '期中数学卷',
    submissionId: 'sub-1',
    submissionLabel: '张三',
    questionNo: '14',
    page: 2,
  });
  expect(result.get('qr-2')?.page).toBeNull();
});
it('PgRepositories.keywordScored and nearestScored emit normalized score and cosine similarity SQL', async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const at = new Date().toISOString();
  const fakePool = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      return {
        rows: [
          {
            id: 'm-1',
            owner_id: 'teacher-1',
            question_result_id: null,
            paper_question_id: null,
            title: '坐标系求距离',
            stem_latex: '在平面直角坐标系中求两点距离',
            student_wrong_latex: '',
            analysis_latex: '',
            figure_svg: null,
            figure_image_key: null,
            figure_mode: 'auto',
            topic_ids: [],
            favorite: false,
            mastered: false,
            corrections: [],
            similar_items: [],
            normalized_text: '在平面直角坐标系中求两点距离',
            embedding: null,
            embedding_space: '',
            created_at: at,
            updated_at: at,
            _score: 0.91,
            _sim: 0.78,
          },
        ],
      };
    },
    end: async () => {},
  } as unknown as pg.Pool;

  const pgDb = new PgRepositories(fakePool);
  const kwRes = await pgDb.keywordScored('mistakes', { ownerId: 'teacher-1' }, '坐标系', 5);
  expect(queries).toHaveLength(1);
  expect(queries[0].sql).toContain('AS _score');
  expect(queries[0].sql).toContain('similarity(');
  expect(kwRes).toHaveLength(1);
  expect(kwRes[0].row.id).toBe('m-1');
  expect(kwRes[0].score).toBeCloseTo(0.91, 4);

  const vec = [1, ...(Array(1535).fill(0) as number[])];
  const nearRes = await pgDb.nearestScored(
    'mistakes',
    { ownerId: 'teacher-1', embeddingSpace: 'local-sha256-1536' },
    vec,
    5,
  );
  expect(queries).toHaveLength(2);
  expect(queries[1].sql).toContain('(1 - (embedding <=>');
  expect(queries[1].sql).toContain('AS _sim');
  expect(nearRes).toHaveLength(1);
  expect(nearRes[0].row.id).toBe('m-1');
  expect(nearRes[0].similarity).toBeCloseTo(0.78, 4);
});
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
      expect(
        (
          await pool.query(
            "SELECT indexname FROM pg_indexes WHERE indexname IN ('batches_owner_prompt_template_idx', 'papers_owner_prompt_template_idx')",
          )
        ).rowCount,
      ).toBe(2);
      // 拦截 db.list() 实际发出的 SQL 与参数并执行 EXPLAIN，确保真实生成器语句命中 0004 部分索引（防止未来回退）
      const captured: Array<{ sql: string; params: unknown[] }> = [];
      const origQuery = pool.query.bind(pool);
      const wrappedPool = Object.create(pool) as pg.Pool;
      wrappedPool.query = ((sql: string, params?: unknown[]) => {
        if (typeof sql === 'string') captured.push({ sql, params: params ?? [] });
        return origQuery(sql as never, params as never);
      }) as pg.Pool['query'];
      const spyDb = new PgRepositories(wrappedPool);
      await spyDb.list('batches', { ownerId: 'u-plan', promptTemplateId: 'tpl-plan' });
      await spyDb.list('papers', { ownerId: 'u-plan', promptTemplateId: 'tpl-plan' });
      expect(captured).toHaveLength(2);
      const explainClient = await pool.connect();
      try {
        await explainClient.query('BEGIN');
        await explainClient.query('SET LOCAL enable_seqscan = off');
        // Prove the filter index is usable without tiny-table ORDER BY choosing the primary key.
        await explainClient.query('SET LOCAL enable_indexscan = off');
        const batchPlan = (
          await explainClient.query<{ 'QUERY PLAN': string }>(
            'EXPLAIN (FORMAT TEXT) ' + captured[0].sql,
            captured[0].params,
          )
        ).rows
          .map((r) => r['QUERY PLAN'])
          .join('\n');
        const paperPlan = (
          await explainClient.query<{ 'QUERY PLAN': string }>(
            'EXPLAIN (FORMAT TEXT) ' + captured[1].sql,
            captured[1].params,
          )
        ).rows
          .map((r) => r['QUERY PLAN'])
          .join('\n');
        expect(batchPlan).toContain('batches_owner_prompt_template_idx');
        expect(paperPlan).toContain('papers_owner_prompt_template_idx');
        await explainClient.query('ROLLBACK');
      } finally {
        explainClient.release();
      }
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
      // 验证 0005 迁移的 error_tag CHECK 约束在 PG16 下拦截非法值
      const tagUid = randomUUID(),
        tagAt = new Date().toISOString();
      await db.put('users', {
        id: tagUid,
        username: 'pg_errtag_' + tagUid.slice(0, 8),
        role: 'teacher',
        passwordHash: 'h',
        prefs: {},
        createdAt: tagAt,
      });
      try {
        const tb = await db.put('batches', {
          id: randomUUID(),
          ownerId: tagUid,
          title: 'tag-check',
          createdAt: tagAt,
        });
        const ts = await db.put('submissions', {
          id: randomUUID(),
          batchId: tb.id,
          label: 's',
          sourceFiles: [{ key: 'k', mime: 'image/png', name: 'f.png', bytes: 10 }],
          createdAt: tagAt,
          updatedAt: tagAt,
        });
        const tqr = await db.put('questionResults', {
          id: randomUUID(),
          submissionId: ts.id,
          orderIndex: 0,
          questionNo: '1',
          verdict: 'wrong',
          score: 0,
          maxScore: 5,
          status: 'ok',
          errorTag: 'case_miss',
          updatedAt: tagAt,
        });
        expect((await db.get('questionResults', tqr.id))?.errorTag).toBe('case_miss');
        await expect(
          pool.query('UPDATE question_results SET error_tag = $1 WHERE id = $2', ['invalid_tag', tqr.id]),
        ).rejects.toThrow();

        // 验证 0005 迁移的历史数据回填语句幂等且将空 pages=[] 回填为 [page]
        const legacyQr = await db.put('questionResults', {
          id: randomUUID(),
          submissionId: ts.id,
          orderIndex: 1,
          questionNo: '2',
          page: 3,
          pages: [],
          verdict: 'wrong',
          score: 0,
          maxScore: 5,
          status: 'ok',
          updatedAt: tagAt,
        });
        expect((await db.get('questionResults', legacyQr.id))?.pages).toEqual([]);
        const sql0005 = await readFile(
          new URL('../migrations/0005_v3_pr3b_rubric_and_steps.sql', import.meta.url),
          'utf8',
        );
        await pool.query(sql0005);
        expect((await db.get('questionResults', legacyQr.id))?.pages).toEqual([3]);
      } finally {
        await db.remove('users', tagUid);
      }
      // Verify 0011 indexes, dropped legacy unique constraint, and idempotency
      expect(
        (
          await pool.query(
            "SELECT indexname FROM pg_indexes WHERE indexname IN ('mistakes_owner_question_result_uidx','assignments_class_idx','assignments_owner_idx','assignment_submissions_assignment_idx','assignment_submissions_student_idx')",
          )
        ).rowCount,
      ).toBe(5);
      expect(
        (
          await pool.query(
            "SELECT conname FROM pg_constraint WHERE conname = 'mistakes_question_result_id_key'",
          )
        ).rowCount,
      ).toBe(0);
      const sql0011 = await readFile(
        new URL('../migrations/0011_class_assignments_and_student_portal.sql', import.meta.url),
        'utf8',
      );
      await pool.query(sql0011);
      const sql0012 = await readFile(
        new URL('../migrations/0012_paper_figure_and_ssot.sql', import.meta.url),
        'utf8',
      );
      await pool.query(sql0012);
      await contract(db);
    } finally {
      await db.close();
    }
  },
);
