import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import pg from 'pg';
import {
  Conflict,
  isFigureKeyReferencedInJsonb,
  listIn,
  listLite,
  listQuestionsPage,
  listVectorIndexCandidates,
  MemoryRepositories,
  PgRepositories,
} from './index.js';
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
    await expect(db.lockQuestionFingerprint(owner, 'stem')).rejects.toThrow('requires a transaction');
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

    // Independent question pool (questions) & paper assembly slots (paperItems) parity
    const poolQ1 = await db.put('questions', {
      id: randomUUID(),
      ownerId: owner,
      poolStatus: 'verified',
      subject: '数学',
      kind: 'choice',
      defaultMaxScore: 4,
      stemLatex: '已知 $x^2-4=0$，求 $x$',
      structuredOptions: [
        { key: 'A', contentLatex: '$x=2$', figureSvg: null, figureImageKey: null },
        { key: 'B', contentLatex: '$x=\\pm 2$', figureSvg: null, figureImageKey: null },
      ],
      optionLayout: 'inline-4',
      contentFingerprint: 'sha256:fp-pool-1',
      usageCount: 1,
      normalizedText: 'quadratic equation x2-4=0 math',
      embedding: v(1, 0),
      embeddingSpace: 'local-sha256-1536',
      createdAt: at,
      updatedAt: at,
    });
    const poolVariant = await db.put('questions', {
      id: randomUUID(),
      ownerId: owner,
      poolStatus: 'candidate',
      subject: '物理',
      kind: 'written',
      defaultMaxScore: 8,
      stemLatex: '牛顿第二定律变式题',
      variantOfId: poolQ1.id,
      contentFingerprint: 'sha256:fp-pool-2',
      normalizedText: 'newton second law physics',
      embedding: v(0, 1),
      embeddingSpace: 'local-sha256-1536',
      createdAt: at,
      updatedAt: at,
    });
    const poolIncomplete = await db.put('questions', {
      id: randomUUID(),
      ownerId: owner,
      poolStatus: 'incomplete',
      subject: '数学',
      kind: 'written',
      defaultMaxScore: 5,
      stemLatex: '待关联原题',
      normalizedText: 'quadratic equation placeholder',
      embedding: v(1, 0),
      embeddingSpace: 'local-sha256-1536',
      createdAt: at,
      updatedAt: at,
    });

    // listLite & listIn(lite) strip embedding on questions
    const litePool = await listLite(db, 'questions', { ownerId: owner });
    expect(litePool.length).toBeGreaterThanOrEqual(3);
    expect(litePool.every((row) => row.embedding === null)).toBe(true);
    const liteInPool = await listIn(db, 'questions', 'id', [poolQ1.id], { ownerId: owner }, { lite: true });
    expect(liteInPool).toHaveLength(1);
    expect(liteInPool[0].embedding).toBeNull();

    // Search on questions excludes 'incomplete' by default, supports subject/kind/poolStatus filters
    const kwDefault = await db.keywordScored('questions', { ownerId: owner }, 'quadratic', 10);
    expect(kwDefault.map((x) => x.row.id)).toEqual([poolQ1.id]);
    const kwIncomplete = await db.keywordScored(
      'questions',
      { ownerId: owner, poolStatus: 'incomplete' },
      'quadratic',
      10,
    );
    expect(kwIncomplete.map((x) => x.row.id)).toEqual([poolIncomplete.id]);
    const nearMath = await db.nearestScored(
      'questions',
      { ownerId: owner, subject: '物理', kind: 'written' },
      v(0, 1),
      10,
    );
    expect(nearMath.map((x) => x.row.id)).toEqual([poolVariant.id]);

    // Paper referencing poolQ1 via paperItems
    const pPool = await db.put('papers', {
      id: randomUUID(),
      ownerId: owner,
      title: '题池组卷测试',
      sourceFiles: [],
      status: 'done',
      createdAt: at,
      updatedAt: at,
    });
    const pi1 = await db.put('paperItems', {
      id: randomUUID(),
      paperId: pPool.id,
      questionId: poolQ1.id,
      ownerId: owner,
      orderIndex: 0,
      no: '1',
      maxScore: 5,
      createdAt: at,
      updatedAt: at,
    });
    // Unique (paperId, no) enforced on paperItems
    await expect(
      db.put('paperItems', { ...pi1, id: randomUUID(), questionId: poolVariant.id }),
    ).rejects.toBeInstanceOf(Conflict);
    // ON DELETE RESTRICT: cannot delete question referenced by paperItems
    await expect(db.remove('questions', poolQ1.id)).rejects.toBeInstanceOf(Conflict);
    expect(await db.get('questions', poolQ1.id)).toBeDefined();

    // Link qr to poolQ1 & pi1
    await db.put('questionResults', { ...qr, questionId: poolQ1.id, paperItemId: pi1.id });
    expect((await db.get('questionResults', qr.id))?.paperItemId).toBe(pi1.id);

    // Deleting paper cascades paperItems & sets questionResults.paperItemId = null, NEVER deletes questions
    await db.remove('papers', pPool.id);
    expect(await db.get('paperItems', pi1.id)).toBeUndefined();
    expect(await db.get('questions', poolQ1.id)).toBeDefined();
    expect((await db.get('questionResults', qr.id))?.paperItemId).toBeNull();
    expect((await db.get('questionResults', qr.id))?.questionId).toBe(poolQ1.id);

    // Now that no paperItems reference poolQ1, deleting poolQ1 succeeds and sets FKs to null
    await db.remove('questions', poolQ1.id);
    expect(await db.get('questions', poolQ1.id)).toBeUndefined();
    expect((await db.get('questions', poolVariant.id))?.variantOfId).toBeNull();
    expect((await db.get('questionResults', qr.id))?.questionId).toBeNull();
    await db.remove('questions', poolVariant.id);
    await db.remove('questions', poolIncomplete.id);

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
it.skipIf(!process.env.TEST_DATABASE_URL)('PG16 scopes first-save locks to one transaction and fingerprint', async () => {
  const url = process.env.TEST_DATABASE_URL!;
  await migrate(url);
  const config = { connectionString: url, max: 1, lock_timeout: 500 };
  const db = new PgRepositories(new pg.Pool(config));
  // Always probe from a different session: session locks are reentrant on the same connection.
  const pool = new pg.Pool(config);
  const other = new PgRepositories(pool);
  const owner = randomUUID();
  const acquire = (id: string, fingerprint: string) =>
    other.transaction((tx) => tx.lockQuestionFingerprint(id, fingerprint));
  try {
    await db.put('users', {
      id: owner,
      username: owner,
      role: 'teacher',
      prefs: {},
      passwordHash: '',
      createdAt: new Date().toISOString(),
    });
    await db.transaction(async (tx) => {
      await tx.lockQuestionFingerprint(owner, 'stem');
      // A paper item referencing this teacher must be able to finish its FK check.
      await pool.query('SELECT id FROM users WHERE id=$1 FOR KEY SHARE NOWAIT', [owner]);
      await acquire(owner, 'another stem');
      await acquire(randomUUID(), 'stem');
      await expect(acquire(owner, 'stem')).rejects.toMatchObject({ code: '55P03' });
    });
    await acquire(owner, 'stem');
    await expect(
      db.transaction(async (tx) => {
        await tx.lockQuestionFingerprint(owner, 'stem');
        throw new Error('abort first save');
      }),
    ).rejects.toThrow('abort first save');
    await acquire(owner, 'stem');
  } finally {
    await db.remove('users', owner);
    await Promise.all([db.close(), other.close()]);
  }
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
      ).toBe(3);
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
      const sql0013 = await readFile(
        new URL('../migrations/0013_question_pool_and_composite_schema.sql', import.meta.url),
        'utf8',
      );
      await pool.query(sql0013);
      // Verify 0013 backfill idempotency, multi-role isolation, dedup, and raw SQL DELETE FROM users cascade!
      const bfUid = randomUUID(),
        bfStudentUid = randomUUID(),
        bfAt = new Date().toISOString();
      await db.put('users', {
        id: bfUid,
        username: 'pg_bf_' + bfUid.slice(0, 8),
        role: 'teacher',
        passwordHash: 'h',
        prefs: {},
        createdAt: bfAt,
      });
      await db.put('users', {
        id: bfStudentUid,
        username: 'pg_bf_stu_' + bfStudentUid.slice(0, 8),
        role: 'student',
        passwordHash: 'h',
        prefs: {},
        createdAt: bfAt,
      });
      try {
        const bfPaper = await db.put('papers', {
          id: randomUUID(),
          ownerId: bfUid,
          title: '历史卷回填测试',
          subject: '数学',
          sourceKind: 'library',
          sourceFiles: [{ key: 'k', mime: 'image/png', name: 'f.png', bytes: 10 }],
          status: 'done',
          createdAt: bfAt,
          updatedAt: bfAt,
        });
        const bfPq = await db.put('paperQuestions', {
          id: randomUUID(),
          paperId: bfPaper.id,
          ownerId: bfUid,
          orderIndex: 0,
          no: '1',
          stemLatex: '历史题目 $x+1=2$',
          normalizedText: '历史题目 x+1=2',
          createdAt: bfAt,
          updatedAt: bfAt,
        });
        const bfBatch = await db.put('batches', {
          id: randomUUID(),
          ownerId: bfUid,
          title: '历史批改',
          paperId: bfPaper.id,
          createdAt: bfAt,
        });
        const bfSub = await db.put('submissions', {
          id: randomUUID(),
          batchId: bfBatch.id,
          studentId: bfStudentUid,
          label: '学生甲',
          sourceFiles: [{ key: 's', mime: 'image/png', name: 's.png', bytes: 10 }],
          createdAt: bfAt,
          updatedAt: bfAt,
        });
        const bfQr = await db.put('questionResults', {
          id: randomUUID(),
          submissionId: bfSub.id,
          paperQuestionId: bfPq.id,
          orderIndex: 0,
          questionNo: '1',
          page: 2,
          anchorY: 300,
          verdict: 'wrong',
          score: 0,
          maxScore: 5,
          status: 'ok',
          updatedAt: bfAt,
        });
        // Free-grading batch (no paper): teacher & student BOTH have mistakes on the same question_result_id!
        const freeBatch = await db.put('batches', {
          id: randomUUID(),
          ownerId: bfUid,
          title: '自由批改测试',
          paperId: null,
          createdAt: bfAt,
        });
        const freeSub1 = await db.put('submissions', {
          id: randomUUID(),
          batchId: freeBatch.id,
          studentId: bfStudentUid,
          label: '自由学生1',
          sourceFiles: [{ key: 's1', mime: 'image/png', name: 's1.png', bytes: 10 }],
          createdAt: bfAt,
          updatedAt: bfAt,
        });
        const freeSub2 = await db.put('submissions', {
          id: randomUUID(),
          batchId: freeBatch.id,
          label: '自由学生2',
          sourceFiles: [{ key: 's2', mime: 'image/png', name: 's2.png', bytes: 10 }],
          createdAt: bfAt,
          updatedAt: bfAt,
        });
        const freeQr1 = await db.put('questionResults', {
          id: randomUUID(),
          submissionId: freeSub1.id,
          paperQuestionId: null,
          orderIndex: 0,
          questionNo: '5',
          verdict: 'wrong',
          score: 0,
          maxScore: 5,
          status: 'ok',
          updatedAt: bfAt,
        });
        const freeQr2 = await db.put('questionResults', {
          id: randomUUID(),
          submissionId: freeSub2.id,
          paperQuestionId: null,
          orderIndex: 0,
          questionNo: '5',
          verdict: 'wrong',
          score: 0,
          maxScore: 5,
          status: 'ok',
          updatedAt: bfAt,
        });
        const sharedFreeStem = '求函数 $f(x)=x^2$ 在 $[0,2]$ 上的最大值';
        const bfTeacherFreeM1 = await db.put('mistakes', {
          id: randomUUID(),
          ownerId: bfUid,
          questionResultId: freeQr1.id,
          paperQuestionId: null,
          title: '自由错题1',
          stemLatex: sharedFreeStem,
          createdAt: bfAt,
          updatedAt: bfAt,
        });
        const bfTeacherFreeM2 = await db.put('mistakes', {
          id: randomUUID(),
          ownerId: bfUid,
          questionResultId: freeQr2.id,
          paperQuestionId: null,
          title: '自由错题2',
          stemLatex: sharedFreeStem,
          createdAt: bfAt,
          updatedAt: bfAt,
        });
        // Student mistake sharing freeQr1.id (dual mistakes on same qr!) + orphan standalone student mistake
        const bfStudentDualM = await db.put('mistakes', {
          id: randomUUID(),
          ownerId: bfStudentUid,
          questionResultId: freeQr1.id,
          paperQuestionId: null,
          title: '学生双份错题',
          stemLatex: sharedFreeStem,
          createdAt: bfAt,
          updatedAt: bfAt,
        });
        const bfStudentOrphanM = await db.put('mistakes', {
          id: randomUUID(),
          ownerId: bfStudentUid,
          questionResultId: null,
          paperQuestionId: null,
          title: '学生自建错题',
          stemLatex: '学生自建练习题 $2x=6$',
          createdAt: bfAt,
          updatedAt: bfAt,
        });

        // Run 0013 twice to verify 100% idempotency
        await pool.query(sql0013);
        await pool.query(sql0013);

        // 1. Paper-linked backfill
        expect((await db.get('questions', bfPq.id))?.poolStatus).toBe('verified');
        expect((await db.get('paperItems', bfPq.id))?.questionId).toBe(bfPq.id);
        expect((await db.get('paperQuestions', bfPq.id))?.questionId).toBe(bfPq.id);
        const migratedQr = await db.get('questionResults', bfQr.id);
        expect(migratedQr?.questionId).toBe(bfPq.id);
        expect(migratedQr?.paperItemId).toBe(bfPq.id);
        expect(migratedQr?.answerRegions).toEqual([{ page: 2, bbox: [40, 220, 960, 480], kind: 'work' }]);

        // 2. Zero student-owned rows in questions table!
        expect(await db.list('questions', { ownerId: bfStudentUid })).toEqual([]);

        // 3. Same-teacher free-grading mistakes deduplicated to ONE fixed-length qm_<md5> pool question
        const m1After = await db.get('mistakes', bfTeacherFreeM1.id);
        const m2After = await db.get('mistakes', bfTeacherFreeM2.id);
        expect(m1After?.questionId).toMatch(/^qm_[0-9a-f]{32}$/);
        expect(m1After?.questionId).toBe(m2After?.questionId);
        expect(m1After?.historyResultIds).toEqual([freeQr1.id]);
        const dedupedPoolQ = await db.get('questions', m1After!.questionId!);
        expect(dedupedPoolQ?.ownerId).toBe(bfUid);
        expect(dedupedPoolQ?.poolStatus).toBe('candidate');

        // 4. freeQr1.question_id deterministically points to teacher's pool question, AND student dual mistake links safely to it
        const freeQr1After = await db.get('questionResults', freeQr1.id);
        expect(freeQr1After?.questionId).toBe(m1After!.questionId);
        const stuDualAfter = await db.get('mistakes', bfStudentDualM.id);
        expect(stuDualAfter?.questionId).toBe(m1After!.questionId);
        // Standalone student mistake stays questionId = null
        expect((await db.get('mistakes', bfStudentOrphanM.id))?.questionId).toBeNull();

        // 5. Verify PG search on questions with paperId filter, SQL pagination, vector metadata scan, and JSONB sub-figure check!
        const kwByPaper = await db.keyword('questions', { ownerId: bfUid, paperId: bfPaper.id }, '历史题目', 10);
        expect(kwByPaper.map((r) => r.id)).toEqual([bfPq.id]);
        expect(kwByPaper[0].embedding).toBeNull();

        const pgPage = await listQuestionsPage(db, {
          ownerId: bfUid,
          includeIncomplete: true,
          limit: 10,
          offset: 0,
        });
        expect(pgPage.total).toBeGreaterThanOrEqual(2);
        expect(pgPage.items.every((r) => r.embedding === null)).toBe(true);

        const vecCands = await listVectorIndexCandidates(db, 'questions');
        expect(vecCands.some((c) => c.id === bfPq.id && c.hasEmbedding === false)).toBe(true);

        const jsonbSubFigKey = `questions/${bfPq.id}/figures/sub-part.png`;
        await db.put('questions', {
          ...(await db.get('questions', bfPq.id))!,
          parts: [
            {
              id: 'sub-1',
              partNo: '(1)',
              maxScore: 5,
              stemLatex: '子问带图',
              figureImageKey: jsonbSubFigKey,
            },
          ],
        });
        expect(await isFigureKeyReferencedInJsonb(db, jsonbSubFigKey)).toBe(true);
        expect(await isFigureKeyReferencedInJsonb(db, 'questions/nonexistent/figures/none.png')).toBe(false);

        // 5b. Direct raw SQL DELETE FROM questions while referenced by paper_items MUST still fail with 23503!
        await expect(pool.query('DELETE FROM questions WHERE id = $1', [bfPq.id])).rejects.toMatchObject({
          code: '23503',
        });

        // 6. Direct raw SQL DELETE FROM users WHERE id = teacher_id MUST succeed with 0 23503 errors
        // even while papers + paper_items + questions all exist under teacher_id!
        await pool.query('DELETE FROM users WHERE id = $1', [bfUid]);
        expect(await db.get('users', bfUid)).toBeUndefined();
        expect(await db.get('papers', bfPaper.id)).toBeUndefined();
        expect(await db.get('questions', bfPq.id)).toBeUndefined();
      } finally {
        await db.remove('users', bfUid).catch(() => {});
        await db.remove('users', bfStudentUid).catch(() => {});
      }
      await contract(db);

      // Verify pushdown PG queries: assignmentSummaries, browseMistakes, mistakeOverview, studentAssignments
      const pushTeacher = randomUUID();
      const pushOtherTeacher = randomUUID();
      const pushStu1 = randomUUID();
      const pushStu2 = randomUUID();
      const pushStuLeft = randomUUID();
      const pushAt = '2026-05-10T00:00:00.000Z';
      const pushFile = [{ key: 'push.pdf', mime: 'application/pdf' as const, name: 'push.pdf', bytes: 64 }];
      try {
        for (const [id, username, role] of [
          [pushTeacher, `pt_${pushTeacher.slice(0, 8)}`, 'teacher'],
          [pushOtherTeacher, `po_${pushOtherTeacher.slice(0, 8)}`, 'teacher'],
          [pushStu1, `ps1_${pushStu1.slice(0, 8)}`, 'student'],
          [pushStu2, `ps2_${pushStu2.slice(0, 8)}`, 'student'],
          [pushStuLeft, `psl_${pushStuLeft.slice(0, 8)}`, 'student'],
        ] as const) {
          await db.put('users', { id, username, role, prefs: {}, passwordHash: '', createdAt: pushAt });
        }
        const cls = await db.put('classes', {
          id: randomUUID(),
          ownerId: pushTeacher,
          name: 'Push Class',
          code: String(Math.floor(300000 + Math.random() * 600000)),
          createdAt: pushAt,
        });
        await db.put('memberships', { id: randomUUID(), classId: cls.id, studentId: pushStu1, joinedAt: pushAt });
        await db.put('memberships', { id: randomUUID(), classId: cls.id, studentId: pushStu2, joinedAt: pushAt });

        const autoDraftPaper = await db.put('papers', {
          id: randomUUID(),
          ownerId: pushTeacher,
          title: 'Auto Draft',
          sourceKind: 'draft',
          sourceFiles: [],
          status: 'done',
          createdAt: pushAt,
          updatedAt: pushAt,
        });
        const realPaper = await db.put('papers', {
          id: randomUUID(),
          ownerId: pushTeacher,
          title: 'Real Paper',
          sourceKind: 'library',
          sourceFiles: pushFile,
          status: 'done',
          createdAt: pushAt,
          updatedAt: pushAt,
        });
        const pq1 = await db.put('paperQuestions', {
          id: randomUUID(),
          paperId: realPaper.id,
          ownerId: pushTeacher,
          orderIndex: 0,
          no: '1',
          stemLatex: '求方程 $x^2-4=0$ 的解',
          createdAt: pushAt,
          updatedAt: pushAt,
        });

        const batchMain = await db.put('batches', {
          id: randomUUID(),
          ownerId: pushTeacher,
          classId: cls.id,
          paperId: autoDraftPaper.id,
          title: 'Main Batch',
          published: true,
          showAnswers: true,
          createdAt: pushAt,
        });
        const asgnMain = await db.put('assignments', {
          id: randomUUID(),
          ownerId: pushTeacher,
          classId: cls.id,
          batchId: batchMain.id,
          title: 'Main Assignment',
          createdAt: pushAt,
          updatedAt: pushAt,
        });
        const batchZero = await db.put('batches', {
          id: randomUUID(),
          ownerId: pushTeacher,
          classId: cls.id,
          paperId: realPaper.id,
          title: 'Zero Batch',
          published: false,
          showAnswers: false,
          createdAt: pushAt,
        });
        const asgnZero = await db.put('assignments', {
          id: randomUUID(),
          ownerId: pushTeacher,
          classId: cls.id,
          batchId: batchZero.id,
          title: 'Zero Assignment',
          createdAt: pushAt,
          updatedAt: pushAt,
        });

        // stu1 returned with totalScore=0; stu2 grading with failed submission; stuLeft retired member with grading & no submission; extra batch submission ignored
        const subStu1 = await db.put('submissions', {
          id: randomUUID(),
          batchId: batchMain.id,
          studentId: pushStu1,
          label: 'Student One',
          sourceFiles: pushFile,
          status: 'done',
          totalScore: 0,
          maxScore: 50,
          needsReviewCount: 1,
          createdAt: pushAt,
          updatedAt: pushAt,
        });
        const subStu2Failed = await db.put('submissions', {
          id: randomUUID(),
          batchId: batchMain.id,
          studentId: pushStu2,
          label: 'Student Two',
          sourceFiles: pushFile,
          status: 'failed',
          createdAt: pushAt,
          updatedAt: pushAt,
        });
        await db.put('submissions', {
          id: randomUUID(),
          batchId: batchMain.id,
          studentId: null,
          label: 'Extra Direct Upload',
          sourceFiles: pushFile,
          status: 'done',
          needsReviewCount: 3,
          createdAt: pushAt,
          updatedAt: pushAt,
        });
        await db.put('assignmentSubmissions', {
          id: randomUUID(),
          assignmentId: asgnMain.id,
          studentId: pushStu1,
          submissionId: subStu1.id,
          files: pushFile,
          state: 'returned',
          teacherNote: '',
          submittedAt: pushAt,
          returnedAt: pushAt,
          updatedAt: pushAt,
        });
        await db.put('assignmentSubmissions', {
          id: randomUUID(),
          assignmentId: asgnMain.id,
          studentId: pushStu2,
          submissionId: subStu2Failed.id,
          files: pushFile,
          state: 'grading',
          submittedAt: pushAt,
          updatedAt: pushAt,
        });
        await db.put('assignmentSubmissions', {
          id: randomUUID(),
          assignmentId: asgnMain.id,
          studentId: pushStuLeft,
          submissionId: null,
          files: pushFile,
          state: 'grading',
          submittedAt: pushAt,
          updatedAt: pushAt,
        });

        const summaries = await db.assignmentSummaries({ ownerId: pushTeacher, classId: cls.id });
        const mainSummary = summaries.find((x) => x.id === asgnMain.id)!;
        const zeroSummary = summaries.find((x) => x.id === asgnZero.id)!;
        expect(mainSummary.paperId).toBeNull();
        expect(mainSummary.counts).toEqual({
          studentCount: 3,
          submittedCount: 3,
          gradingCount: 1,
          gradedCount: 1,
          needsReviewCount: 1,
          returnedCount: 1,
        });
        expect(zeroSummary.paperId).toBe(realPaper.id);
        expect(zeroSummary.counts).toEqual({
          studentCount: 2,
          submittedCount: 0,
          gradingCount: 0,
          gradedCount: 0,
          needsReviewCount: 0,
          returnedCount: 0,
        });
        expect((await db.assignmentSummaries({ ownerId: pushTeacher, batchId: batchMain.id })).map((x) => x.id)).toEqual([
          asgnMain.id,
        ]);
        expect(await db.assignmentSummaries({ ownerId: pushOtherTeacher, batchId: batchMain.id })).toEqual([]);

        // studentAssignments: preserves 0 score and hides unpublished returns
        const stu1Asgns = await db.studentAssignments(pushStu1);
        const stu1Main = stu1Asgns.find((x) => x.id === asgnMain.id)!;
        expect(stu1Main.totalScore).toBe(0);
        expect(stu1Main.maxScore).toBe(50);
        expect(stu1Main.teacherNote).toBe('');
        expect(stu1Main.returnedAt).toBe(pushAt);
        expect(await db.studentAssignments(pushStuLeft)).toEqual([]);

        // browseMistakes & mistakeOverview: pushdown filters + bound/unbound overview + cross-owner guard
        const qr1 = await db.put('questionResults', {
          id: randomUUID(),
          submissionId: subStu1.id,
          paperQuestionId: pq1.id,
          orderIndex: 0,
          questionNo: '1',
          verdict: 'wrong',
          score: 0,
          maxScore: 5,
          status: 'ok',
          updatedAt: pushAt,
        });
        const qr2 = await db.put('questionResults', {
          id: randomUUID(),
          submissionId: subStu2Failed.id,
          paperQuestionId: pq1.id,
          orderIndex: 0,
          questionNo: '1',
          verdict: 'wrong',
          score: 0,
          maxScore: 5,
          status: 'ok',
          updatedAt: pushAt,
        });
        const mBound1 = await db.put('mistakes', {
          id: randomUUID(),
          ownerId: pushTeacher,
          questionResultId: qr1.id,
          paperQuestionId: pq1.id,
          title: 'Bound 1',
          stemLatex: '求方程 $x^2-4=0$ 的解',
          topicIds: ['topic-push'],
          favorite: true,
          createdAt: pushAt,
          updatedAt: pushAt,
        });
        await db.put('mistakes', {
          id: randomUUID(),
          ownerId: pushTeacher,
          questionResultId: qr2.id,
          paperQuestionId: pq1.id,
          title: 'Bound 2',
          stemLatex: '求方程 $x^2-4=0$ 的解',
          createdAt: pushAt,
          updatedAt: pushAt,
        });
        const mManual = await db.put('mistakes', {
          id: randomUUID(),
          ownerId: pushTeacher,
          title: 'Manual Only',
          stemLatex: '手工录入无来源题目',
          createdAt: pushAt,
          updatedAt: pushAt,
        });

        expect((await db.browseMistakes({ ownerId: pushTeacher })).map((m) => m.id)).toContain(mManual.id);
        expect(
          (
            await db.browseMistakes({
              ownerId: pushTeacher,
              classId: cls.id,
              studentId: pushStu1,
              topicId: 'topic-push',
              favorite: true,
            })
          ).map((m) => m.id),
        ).toEqual([mBound1.id]);

        const overview = await db.mistakeOverview(pushTeacher, cls.id);
        expect(overview.total).toBe(1);
        expect(overview.highFrequency).toBe(1);
        expect(overview.unbound).toHaveLength(1);
        expect(overview.unbound[0].id).toBe(mManual.id);
        expect(overview.students.map((s) => s.value).sort()).toEqual([pushStu1, pushStu2].sort());

        // Mismatched paper_questions slot (e.g. historical mistake pointing to old questionId while slot rebound to new questionId)
        // must move to unbound instead of merging with the new variant in bound groups.
        const qOrig = await db.put('questions', {
          id: randomUUID(),
          ownerId: pushTeacher,
          poolStatus: 'verified',
          subject: '数学',
          kind: 'written',
          defaultMaxScore: 5,
          stemLatex: '历史原题干 $a+b=1$',
          createdAt: pushAt,
          updatedAt: pushAt,
        });
        const qNew = await db.put('questions', {
          id: randomUUID(),
          ownerId: pushTeacher,
          poolStatus: 'verified',
          subject: '数学',
          kind: 'written',
          defaultMaxScore: 5,
          stemLatex: '新变式题干 $c+d=2$',
          createdAt: pushAt,
          updatedAt: pushAt,
        });
        await db.put('paperQuestions', { ...pq1, questionId: qNew.id });
        await db.put('questionResults', { ...qr1, questionId: qOrig.id });
        await db.put('questionResults', { ...qr2, questionId: qNew.id });
        await db.put('mistakes', { ...mBound1, questionId: qNew.id });
        const overviewAfterRebind = await db.mistakeOverview(pushTeacher, cls.id);
        expect(overviewAfterRebind.total).toBe(1);
        expect(overviewAfterRebind.highFrequency).toBe(0);
        expect(overviewAfterRebind.unbound.map((u) => u.id).sort()).toEqual([mBound1.id, mManual.id].sort());
        expect(overviewAfterRebind.unbound.find((u) => u.id === mBound1.id)?.stemLatex).toBe('历史原题干 $a+b=1$');

        // studentMistakes SQL 3VL NULL defense:
        // 1) online assignment missing assignment_submissions row OR state='returned' with submissionId=null MUST NOT leak analysisLatex
        // 2) orphaned paperQuestionId mistake (questionResultId=null, questionId=null) MUST preserve stemLatex/figure
        // 3) historyResultIds deep-link filter + combined filters
        const bLeak1 = await db.put('batches', {
          id: randomUUID(),
          ownerId: pushTeacher,
          classId: cls.id,
          paperId: realPaper.id,
          title: '3VL Missing Asub Batch',
          published: true,
          showAnswers: true,
          createdAt: pushAt,
        });
        await db.put('assignments', {
          id: randomUUID(),
          ownerId: pushTeacher,
          classId: cls.id,
          batchId: bLeak1.id,
          title: '3VL Missing Asub Asgn',
          createdAt: pushAt,
          updatedAt: pushAt,
        });
        const sLeak1 = await db.put('submissions', {
          id: randomUUID(),
          batchId: bLeak1.id,
          studentId: pushStu2,
          label: 'stu2',
          sourceFiles: pushFile,
          status: 'done',
          createdAt: pushAt,
          updatedAt: pushAt,
        });
        const qrLeak1 = await db.put('questionResults', {
          id: randomUUID(),
          submissionId: sLeak1.id,
          paperQuestionId: pq1.id,
          questionId: qNew.id,
          orderIndex: 0,
          questionNo: '1',
          verdict: 'wrong',
          score: 0,
          maxScore: 5,
          status: 'ok',
          answerSliceKey: 'slice/leak1.webp',
          updatedAt: pushAt,
        });
        const mLeak1 = await db.put('mistakes', {
          id: randomUUID(),
          ownerId: pushStu2,
          questionResultId: qrLeak1.id,
          historyResultIds: ['hist-qr-legacy', qrLeak1.id],
          paperQuestionId: pq1.id,
          questionId: qNew.id,
          title: '3VL Missing Asub Mistake',
          stemLatex: '3VL 题干',
          analysisLatex: '绝不能泄漏的参考解析',
          createdAt: pushAt,
          updatedAt: pushAt,
        });
        const mOrphanPqDb = await db.put('mistakes', {
          id: randomUUID(),
          ownerId: pushStu2,
          questionResultId: null,
          paperQuestionId: pq1.id,
          questionId: null,
          title: '3VL Orphan PQ Mistake',
          stemLatex: '孤立槽位题干必须保留',
          analysisLatex: '不应泄漏',
          figureSvg: '<svg><path d="M0 0"/></svg>',
          figureImageKey: 'mistakes/3vl/fig.png',
          figureMode: 'image',
          createdAt: pushAt,
          updatedAt: pushAt,
        });

        const stu2Mistakes = await db.studentMistakes({ studentId: pushStu2 });
        const leakRow = stu2Mistakes.find((x) => x.id === mLeak1.id)!;
        expect(leakRow.source?.showAnswers).toBe(false);
        expect(leakRow.analysisLatex).toBe('');
        expect(leakRow.answerSliceUrl).toBeNull();

        const orphanPqRow = stu2Mistakes.find((x) => x.id === mOrphanPqDb.id)!;
        expect(orphanPqRow.stemLatex).toBe('孤立槽位题干必须保留');
        expect(orphanPqRow.figureSvg).toBe('<svg><path d="M0 0"/></svg>');
        expect(orphanPqRow.hasFigureImage).toBe(true);
        expect(orphanPqRow.figureMode).toBe('image');
        expect(orphanPqRow.analysisLatex).toBe('');

        expect((await db.studentMistakes({ studentId: pushStu2, questionResultId: 'hist-qr-legacy' })).map((x) => x.id)).toEqual([mLeak1.id]);
        expect(await db.studentMistakes({ studentId: pushStu2, mistakeId: mLeak1.id, favorite: true })).toEqual([]);
      } finally {
        for (const uid of [pushTeacher, pushOtherTeacher, pushStu1, pushStu2, pushStuLeft]) {
          await db.remove('users', uid).catch(() => {});
        }
      }
    } finally {
      await db.close();
    }
  },
);
