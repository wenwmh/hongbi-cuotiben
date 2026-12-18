import { deflateSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { Conflict, MemoryRepositories } from '@hongbi/db';
import { PyToolsClient, SecretBox, pageKey } from '@hongbi/grading-core';
import { DEFAULT_EXTRACT_PROMPT_ID, DEFAULT_GRADE_PROMPT_ID, getBuiltinPromptTemplate } from '@hongbi/pi-grader';
import type { AskModel } from '@hongbi/pi-grader';
import {
  BullDispatcher,
  bullWorker,
  RedisEvents,
  LocalEvents,
  Workflow,
  cleanupOrphanedAutoDraftPaper,
  cleanupRetiredMistakeFigureKeys,
  indexEmbeddings,
  indexVector,
  modelFor,
  now,
  promoteBatchPaper,
  reclaimStaleJobs,
  recoverQueuedJobs,
  syncMistake,
} from './index.js';
import type { Job } from './index.js';
const file = { key: 'original', name: 'fixture.png', mime: 'image/png' as const, bytes: 8 };
async function fixture(ask: AskModel) {
  const db = new MemoryRepositories(),
    at = now(),
    data = new Map<string, Buffer>([['original', Buffer.alloc(8)]]);
  const py = new PyToolsClient('http://unused');
  vi.spyOn(py, 'render').mockResolvedValue({
    page_count: 1,
    pages: [
      {
        page: 1,
        width: 5,
        height: 5,
        rotation: 0,
        matrix: [1, 0, 0, 1, 0, 0],
        preview: 'aW1n',
        full: 'aW1n',
      },
    ],
  });
  const wf = new Workflow({
    db,
    py,
    storage: {
      get: async (k) => data.get(k)!,
      put: async (k, v) => {
        data.set(k, Buffer.from(v));
      },
      delete: async (k) => {
        data.delete(k);
      },
    },
    events: new LocalEvents(),
    resolveModel: async () => ({
      provider: 'test',
      api: 'openai-completions',
      model: 'fixture',
      key: '',
      admin: false,
      baseUrl: 'https://fixture.invalid',
      inputCost: 0,
      outputCost: 0,
    }),
    client: () => ask,
    embed: async () => Array(1536).fill(1),
  });
  await db.put('users', {
    id: 'owner',
    username: 'owner',
    role: 'teacher',
    passwordHash: '',
    prefs: {},
    createdAt: at,
  });
  return { wf, db, at, data };
}
it('renders then grades, deduplicates retries and syncs only the automatic mistake on regrade', async () => {
  const row = {
    question_no: '１',
    page: 1,
    score: 0,
    max_score: 5,
    verdict: 'wrong',
    needs_review: false,
    student_answer_latex: '0',
    wrong_excerpt_latex: 'x+1',
    comment: '检查符号',
  };
  const ask = vi.fn(async () => ({ results: [row] }));
  const { db, wf, at, data } = await fixture(ask);
  await db.put('batches', { ownerId: 'owner', id: 'b', title: 'b', createdAt: at });
  await db.put('submissions', {
    id: 's',
    batchId: 'b',
    label: 's',
    sourceFiles: [file],
    createdAt: at,
    updatedAt: at,
  });
  await wf.run({ type: 'grade_submission', id: 's' });
  await wf.run({ type: 'grade_submission', id: 's' });
  expect(ask).toHaveBeenCalledTimes(1);
  const pageSet = (await db.get('submissions', 's'))!.renderedPageSetId!;
  expect(data.has(pageKey('submission', pageSet, 1, 'full'))).toBe(true);
  const [r] = await db.list('questionResults');
  expect(await db.list('mistakes')).toMatchObject([{ questionResultId: r.id, stemLatex: 'x+1' }]);
  await db.put('mistakes', {
    id: 'manual',
    ownerId: 'owner',
    title: 'manual',
    stemLatex: 'manual',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('questionResults', { ...r, status: 'regrading' });
  const sub = (await db.get('submissions', 's'))!;
  expect(sub.status).toBe('done');
  data.set('prior.pdf', Buffer.from('%PDF-fixture'));
  await db.put('submissions', { ...sub, exportKey: 'prior.pdf' });
  ask.mockResolvedValue({ results: [{ ...row, verdict: 'correct', score: 5 }] });
  await wf.run({ type: 'regrade_question', id: r.id });
  await wf.run({ type: 'regrade_question', id: r.id });
  expect(ask).toHaveBeenCalledTimes(2);
  expect(await db.list('mistakes')).toMatchObject([{ id: 'manual' }]);
  expect(await db.get('submissions', 's')).toMatchObject({ status: 'done', totalScore: 5, exportKey: null });
  expect(data.has('prior.pdf')).toBe(false);
});
it('binds missing and mis-scored questions to the standard paper for review', async () => {
  const { db, wf, at } = await fixture(async () => ({
    results: [
      {
        question_no: '１',
        page: 1,
        score: 10,
        max_score: 10,
        verdict: 'correct',
        needs_review: false,
        student_answer_latex: 'x',
        comment: '',
      },
    ],
  }));
  const base = { sourceFiles: [file], createdAt: at, updatedAt: at };
  await db.put('papers', { ...base, id: 'p', ownerId: 'owner', title: '标准卷', status: 'done' });
  for (const n of [1, 2])
    await db.put('paperQuestions', {
      id: `q${n}`,
      paperId: 'p',
      ownerId: 'owner',
      no: String(n),
      stemLatex: `第 ${n} 题`,
      orderIndex: n - 1,
      maxScore: 5,
      createdAt: at,
      updatedAt: at,
    });
  await db.put('batches', { id: 'b', ownerId: 'owner', title: 'B', paperId: 'p', createdAt: at });
  await db.put('submissions', { ...base, id: 's', batchId: 'b', label: 'S' });
  await wf.run({ type: 'grade_submission', id: 's' });
  const review = { status: 'needs_review', score: null, maxScore: 5, verdict: 'review' };
  const rows = (await db.list('questionResults', { submissionId: 's' })).sort(
    (a, b) => a.orderIndex - b.orderIndex,
  );
  expect(rows).toMatchObject([
    { ...review, paperQuestionId: 'q1', comment: expect.stringContaining('标准满分 5') },
    { ...review, paperQuestionId: 'q2', questionNo: '2', comment: 'AI 漏判本题，请人工核对' },
  ]);
  expect(await db.get('submissions', 's')).toMatchObject({ maxScore: 10, needsReviewCount: 2 });
});
it('recovers only queued work and restores regrades whose submission is no longer done', async () => {
  const { db, at } = await fixture(async () => ({}));
  const base = { sourceFiles: [file], createdAt: at, updatedAt: at };
  for (const status of ['queued', 'extracting', 'done', 'failed'] as const)
    await db.put('papers', { ...base, id: 'p-' + status, status, title: 'P', ownerId: 'owner' });
  await db.put('batches', { id: 'b', ownerId: 'owner', title: 'B', createdAt: at });
  for (const status of ['queued', 'grading', 'done', 'failed'] as const)
    await db.put('submissions', { ...base, id: 's-' + status, status, batchId: 'b', label: 'S' });
  for (const status of ['done', 'failed'])
    await db.put('questionResults', {
      id: 'r-' + status,
      submissionId: 's-' + status,
      questionNo: '1',
      orderIndex: 0,
      maxScore: 5,
      score: null,
      verdict: 'review',
      status: 'regrading',
      updatedAt: at,
    });
  const enqueue = vi.fn(async () => {});
  await recoverQueuedJobs(db, { enqueue });
  expect(enqueue.mock.calls).toEqual([
    [{ type: 'grade_submission', id: 's-queued' }],
    [{ type: 'extract_paper', id: 'p-queued' }],
    [{ type: 'regrade_question', id: 'r-done' }],
  ]);
  expect(await db.get('questionResults', 'r-done')).toMatchObject({ status: 'regrading' });
  expect(await db.get('questionResults', 'r-failed')).toMatchObject({ status: 'needs_review' });
  expect(await db.get('submissions', 's-failed')).toMatchObject({ status: 'failed', needsReviewCount: 1 });
});
it.skipIf(!process.env.TEST_REDIS_URL)(
  'delivers deduplicated BullMQ jobs and scoped Redis progress',
  async () => {
    const url = process.env.TEST_REDIS_URL!,
      { wf } = await fixture(async () => ({})),
      events = new RedisEvents(url),
      dispatcher = new BullDispatcher(url);
    const run = vi.spyOn(wf, 'run').mockResolvedValue(undefined);
    const id = 'redis-fixture';
    try {
      await Promise.all([
        dispatcher.enqueue({ type: 'index_vectors', id }),
        dispatcher.enqueue({ type: 'index_vectors', id }),
      ]);
      const worker = bullWorker(url, wf);
      try {
        await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
        expect(run).toHaveBeenCalledWith({ type: 'index_vectors', id });
      } finally {
        await worker.close();
      }
      const seen = vi.fn(),
        unsub = await events.subscribe('paper-' + id, seen);
      await events.publish({ type: 'paper', paperId: id, status: 'extracting', progressText: 'test' });
      await vi.waitFor(() => expect(seen).toHaveBeenCalledOnce());
      unsub();
    } finally {
      await dispatcher.close();
      events.close();
    }
  },
);
it('independently extracts a paper, persists safe SVG and indexes missing vectors once', async () => {
  const ask = vi.fn(async () => ({
    questions: [
      {
        no: '1',
        stemLatex: '$x$',
        figureSvg: '<svg><text onclick="bad">A</text><script>bad</script></svg>',
        figureTikz: '\\begin{tikzpicture}\\end{tikzpicture}',
      },
    ],
  }));
  const { db, wf, at } = await fixture(ask);
  const paperEvents: Array<{ status: string; progressText: string; pageCount?: number }> = [];
  const unsubPaper = await wf.deps.events.subscribe('paper-p', (ev) => {
    if (ev.type === 'paper') {
      paperEvents.push({
        status: ev.status,
        progressText: ev.progressText,
        pageCount: ev.pageCount,
      });
    }
  });
  await db.put('papers', {
    id: 'p',
    ownerId: 'owner',
    title: 'Paper',
    sourceFiles: [file],
    answerFiles: [file],
    createdAt: at,
    updatedAt: at,
  });
  const embed = vi.spyOn(wf, 'embed');
  await wf.run({ type: 'extract_paper', id: 'p' });
  await wf.run({ type: 'extract_paper', id: 'p' });
  unsubPaper();
  expect(paperEvents.some((e) => e.pageCount === 1 && e.progressText.includes('原卷渲染完成（共 1 页）'))).toBe(true);
  expect(paperEvents.some((e) => e.progressText === '正在整理题单并生成整卷 LaTeX')).toBe(true);
  expect(paperEvents.at(-1)).toMatchObject({ status: 'done', pageCount: 1, progressText: '提取完成' });
  expect(ask).toHaveBeenCalledOnce();
  const [q] = await db.list('paperQuestions');
  expect(q.figureSvg).not.toContain('bad');
  expect((await db.get('papers', 'p'))?.fullLatex).toContain(q.figureTikz);
  expect(q.embedding).toHaveLength(1536);
  await wf.run({ type: 'index_vectors', id: 'p' });
  await wf.run({ type: 'index_vectors', id: 'p' });
  expect(embed).toHaveBeenCalledOnce();
  expect((await db.get('paperQuestions', q.id))?.embedding).toHaveLength(1536);

  // 直接测试 CLI 调用的 indexEmbeddings：默认跳过已有向量，all=true 时全量重建 paperQuestions 与 mistakes 两表
  await db.put('mistakes', {
    id: 'm-vec',
    ownerId: 'owner',
    title: 'M',
    stemLatex: '$y$',
    normalizedText: 'y',
    embedding: Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0)),
    createdAt: at,
    updatedAt: at,
  });
  const vecFn = vi.fn(async () => Array.from({ length: 1536 }, (_, i) => (i === 1 ? 1 : 0)));
  expect(await indexEmbeddings(db, vecFn, false)).toEqual({ questions: 0, paperQuestions: 0, mistakes: 0 });
  expect(vecFn).not.toHaveBeenCalled();
  expect(await indexEmbeddings(db, vecFn, true)).toEqual({ questions: 1, paperQuestions: 1, mistakes: 1 });
  expect(vecFn).toHaveBeenCalledTimes(3);
  expect((await db.get('mistakes', 'm-vec'))?.embedding?.[1]).toBe(1);
});

it('keeps 3-layer pool/paper_items in sync on re-extract, promoteBatchPaper, and protects pool figures on mistake cleanup', async () => {
  let extractRound = 1;
  const { db, wf, data, at } = await fixture(async () => ({
    questions:
      extractRound === 1
        ? [
            {
              no: '1',
              kind: 'written',
              maxScore: 5,
              stemLatex: '第一题 $x+1=2$',
              optionsJson: [],
              answerLatex: '1',
              analysisLatex: '移项',
              knowledgePoints: ['方程'],
            },
            {
              no: '2',
              kind: 'written',
              maxScore: 5,
              stemLatex: '第二题 $y+2=5$',
              optionsJson: [],
              answerLatex: '3',
              analysisLatex: '移项',
              knowledgePoints: ['方程'],
            },
          ]
        : [
            {
              no: '1',
              kind: 'written',
              maxScore: 5,
              stemLatex: '重提第一题 $x+1=2$',
              optionsJson: [],
              answerLatex: '1',
              analysisLatex: '移项',
              knowledgePoints: ['方程'],
            },
          ],
  }));
  const file = { key: 'orig-reextract.png', mime: 'image/png' as const, name: 'p.png', bytes: 8 };
  data.set(file.key, Buffer.alloc(8));
  await db.put('papers', {
    id: 'p-reextract',
    ownerId: 'owner',
    title: '重提同步卷',
    subject: '数学',
    sourceFiles: [file],
    answerFiles: [],
    createdAt: at,
    updatedAt: at,
  });

  // 1. Initial extract creates questions + paperItems + paperQuestions
  await wf.run({ type: 'extract_paper', id: 'p-reextract' });
  const initialPqs = await db.list('paperQuestions', { paperId: 'p-reextract' });
  const initialPis = await db.list('paperItems', { paperId: 'p-reextract' });
  expect(initialPqs).toHaveLength(2);
  expect(initialPis).toHaveLength(2);
  const q2Pq = initialPqs.find((x) => x.no === '2')!;
  expect(q2Pq.questionId).toBeTruthy();
  const q2PoolId = q2Pq.questionId!;
  expect((await db.get('questions', q2PoolId))?.usageCount).toBe(1);

  // 2. Re-extract returning only question 1 removes q2's paper_item and decrements q2's usageCount to 0
  extractRound = 2;
  await db.put('papers', {
    ...(await db.get('papers', 'p-reextract'))!,
    status: 'queued',
    updatedAt: at,
  });
  await wf.run({ type: 'extract_paper', id: 'p-reextract' });
  expect(await db.list('paperQuestions', { paperId: 'p-reextract' })).toHaveLength(1);
  expect(await db.list('paperItems', { paperId: 'p-reextract' })).toHaveLength(1);
  expect((await db.get('questions', q2PoolId))?.usageCount).toBe(0);
  // Deleting q2 from pool now succeeds (no ghost paper_item blocking with 409!)
  await db.remove('questions', q2PoolId);
  expect(await db.get('questions', q2PoolId)).toBeUndefined();

  // 3. cleanupRetiredMistakeFigureKeys protects top-level AND JSONB sub-figures on questions
  const topKey = 'questions/pool-keep/figures/top.png';
  const partKey = 'questions/pool-keep/figures/part.png';
  const unusedKey = 'questions/pool-keep/figures/unused.png';
  data.set(topKey, Buffer.alloc(8));
  data.set(partKey, Buffer.alloc(8));
  data.set(unusedKey, Buffer.alloc(8));
  await db.put('questions', {
    id: 'pool-keep',
    ownerId: 'owner',
    stemLatex: '保留配图母题',
    figureImageKey: topKey,
    parts: [
      {
        id: 'pt-1',
        partNo: '(1)',
        maxScore: 5,
        stemLatex: '小问带图',
        figureImageKey: partKey,
      },
    ],
    defaultMaxScore: 5,
    contentFingerprint: '',
    createdAt: at,
    updatedAt: at,
  });
  await cleanupRetiredMistakeFigureKeys(db, wf.deps.storage, [topKey, partKey, unusedKey]);
  expect(data.has(topKey)).toBe(true);
  expect(data.has(partKey)).toBe(true);
  expect(data.has(unusedKey)).toBe(false);

  // 4. indexEmbeddings backfills empty contentFingerprint on legacy migrated pool questions
  await indexEmbeddings(db, async () => Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0)), false);
  expect((await db.get('questions', 'pool-keep'))?.contentFingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
});
it('cleans up written page images when a later source file fails to render', async () => {
  const { db, wf, data, at } = await fixture(async () => ({}));
  data.set('f2', Buffer.from('%PDF-bad'));
  let calls = 0;
  const origRender = wf.deps.py.render;
  wf.deps.py.render = async (raw, mime) => {
    calls += 1;
    if (calls === 2) throw new Error('second file corrupt');
    return origRender(raw, mime);
  };
  await db.put('batches', { id: 'b', ownerId: 'owner', title: 'B', createdAt: at });
  await db.put('submissions', {
    id: 's-fail',
    batchId: 'b',
    label: 'S',
    sourceFiles: [file, { ...file, key: 'f2', name: 'bad.pdf' }],
    createdAt: at,
    updatedAt: at,
  });
  await expect(wf.run({ type: 'grade_submission', id: 's-fail' })).rejects.toThrow('second file corrupt');
  expect([...data.keys()].filter((k) => k.startsWith('pages/submission/s-fail/'))).toEqual([]);
});

it('preserves teacher-defined maxScore on free-batch single-question regrade when AI returns a mismatched max_score', async () => {
  const { db, wf, data, at } = await fixture(async () => ({
    results: [
      {
        question_no: '19(1)',
        page: 1,
        verdict: 'correct',
        score: 8,
        max_score: 8,
        needs_review: false,
        student_answer_latex: 'x=1',
        comment: 'AI 擅自把满分改成 8',
      },
    ],
  }));
  const b = await db.put('batches', { id: 'b-free', ownerId: 'owner', title: '自由卷', createdAt: at });
  const s = await db.put('submissions', {
    id: 's-free',
    batchId: b.id,
    label: 'S',
    sourceFiles: [file],
    status: 'done',
    pageCount: 1,
    createdAt: at,
    updatedAt: at,
  });
  data.set('pages/submission/s-free/p-1-preview.jpg', Buffer.from('jpg'));
  data.set('pages/submission/s-free/p-1-full.jpg', Buffer.from('jpg'));
  await db.put('questionResults', {
    id: 'r-split-1',
    submissionId: s.id,
    orderIndex: 0,
    questionNo: '19(1)',
    page: 1,
    verdict: 'review',
    score: null,
    maxScore: 4,
    status: 'regrading',
    updatedAt: at,
  });

  await wf.run({ type: 'regrade_question', id: 'r-split-1' });
  const updated = await db.get('questionResults', 'r-split-1');
  expect(updated?.maxScore).toBe(4);
  expect(updated?.status).toBe('needs_review');
  expect(updated?.score).toBeNull();
  expect(updated?.comment).toContain('与标准满分 4 不符');
});

it('PR #3A: uses 2400px full images & 4-page windows for highRes batches, prefers full with preview fallback on regrade, and resolves prompt templates safely', async () => {
  const calls: Array<{ pages: Array<{ page: number; data: string }>; system: string }> = [];
  const ask: AskModel = vi.fn<AskModel>(async (req) => {
    calls.push({ pages: req.pages, system: req.system });
    return {
      results: req.pages.map((p) => ({
        question_no: String(p.page),
        page: p.page,
        verdict: 'correct',
        score: 5,
        max_score: 5,
        needs_review: false,
        student_answer_latex: 'x',
        comment: 'ok',
      })),
    };
  });
  const { db, wf, data, at } = await fixture(ask);

  // 渲染返回 6 页，preview 与 full 内容不同
  const previewB64 = Buffer.from('preview-img').toString('base64');
  const fullB64 = Buffer.from('full-2400px-img').toString('base64');
  vi.spyOn(wf.deps.py, 'render').mockResolvedValue({
    page_count: 6,
    pages: Array.from({ length: 6 }, (_, i) => ({
      page: i + 1,
      width: 2400,
      height: 3200,
      rotation: 0,
      matrix: [1, 0, 0, 1, 0, 0],
      preview: previewB64,
      full: fullB64,
    })),
  });

  await db.put('promptTemplates', {
    id: 'tpl-grade-custom',
    ownerId: 'owner',
    scope: 'grade',
    name: '数学严审模板',
    body: '数学压轴严审自定义口径正文',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('promptTemplates', {
    id: 'tpl-grade-override',
    ownerId: 'owner',
    scope: 'grade',
    name: '重批覆盖模板',
    body: '单题重批专属覆盖口径正文',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('promptTemplates', {
    id: 'tpl-extract-custom',
    ownerId: 'owner',
    scope: 'extract_paper',
    name: '物理提取模板',
    body: '物理受力图提取专属口径正文',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('users', {
    id: 'other-user',
    username: 'other',
    role: 'teacher',
    passwordHash: '',
    prefs: {},
    createdAt: at,
  });
  await db.put('promptTemplates', {
    id: 'tpl-other-user',
    ownerId: 'other-user',
    scope: 'grade',
    name: '他人模板',
    body: '绝不可泄露的他人模板',
    createdAt: at,
    updatedAt: at,
  });

  // 1. highRes 批次：6 页切分为 [1,2,3,4] 与 [4,5,6] 两窗，且全部使用 full 2400px 原图与自定义批改模板
  await db.put('batches', {
    id: 'b-hires',
    ownerId: 'owner',
    title: '高清严批',
    promptTemplateId: 'tpl-grade-custom',
    highRes: true,
    instructions: '批次统一补充说明',
    createdAt: at,
  });
  await db.put('submissions', {
    id: 's-hires',
    batchId: 'b-hires',
    label: 'S1',
    sourceFiles: [file],
    createdAt: at,
    updatedAt: at,
  });
  await wf.run({ type: 'grade_submission', id: 's-hires' });
  expect(calls).toHaveLength(2);
  expect(calls.map((c) => c.pages.map((p) => p.page))).toEqual([
    [1, 2, 3, 4],
    [4, 5, 6],
  ]);
  expect(calls.every((c) => c.pages.every((p) => p.data === fullB64))).toBe(true);
  expect(calls[0].system).toContain('数学压轴严审自定义口径正文');
  expect(calls[0].system).toContain('批次统一补充说明');

  // 2. 单题重批默认优先读取 2400px full 图，合并追加单次 instructions，并支持覆盖 promptTemplateId
  const [firstResult] = (await db.list('questionResults', { submissionId: 's-hires' })).sort(
    (a, b) => a.orderIndex - b.orderIndex,
  );
  await db.put('questionResults', { ...firstResult, status: 'regrading' });
  calls.length = 0;
  await wf.run({
    type: 'regrade_question',
    id: firstResult.id,
    instructions: '本题请重点核查第二步移项符号',
    promptTemplateId: 'tpl-grade-override',
  });
  expect(calls).toHaveLength(1);
  expect(calls[0].pages.every((p) => p.data === fullB64)).toBe(true);
  expect(calls[0].system).toContain('单题重批专属覆盖口径正文');
  expect(calls[0].system).toContain('批次统一补充说明');
  expect(calls[0].system).toContain('本题请重点核查第二步移项符号');

  // 3. 当存储缺失 full 图时，单题重批优雅回退到 preview
  const pageSet = (await db.get('submissions', 's-hires'))!.renderedPageSetId!;
  for (let n = 1; n <= 6; n++) data.delete(pageKey('submission', pageSet, n, 'full'));
  await db.put('questionResults', { ...firstResult, status: 'regrading' });
  calls.length = 0;
  await wf.run({ type: 'regrade_question', id: firstResult.id });
  expect(calls).toHaveLength(1);
  expect(calls[0].pages.every((p) => p.data === previewB64)).toBe(true);
  expect(calls[0].system).toContain('数学压轴严审自定义口径正文');

  // 4. resolvePromptBody 对他人模板、错误 scope 或已删除模板均安全回退到默认内置预设
  const defaultGradeBody = getBuiltinPromptTemplate(DEFAULT_GRADE_PROMPT_ID)!.body;
  const defaultExtractBody = getBuiltinPromptTemplate(DEFAULT_EXTRACT_PROMPT_ID)!.body;
  expect(await wf.resolvePromptBody('owner', 'grade', 'tpl-other-user')).toBe(defaultGradeBody);
  expect(await wf.resolvePromptBody('owner', 'grade', 'tpl-extract-custom')).toBe(defaultGradeBody);
  expect(await wf.resolvePromptBody('owner', 'grade', 'non-existent')).toBe(defaultGradeBody);
  expect(await wf.resolvePromptBody('owner', 'extract_paper', 'builtin-grade-homework')).toBe(
    defaultExtractBody,
  );

  // 5. extract_paper 使用试卷绑定的自定义提取模板
  let extractSystem = '';
  const extractAsk: AskModel = vi.fn<AskModel>(async (req) => {
    extractSystem = req.system;
    return { questions: [{ no: '1', stemLatex: '$F=ma$' }] };
  });
  vi.spyOn(wf, 'client').mockReturnValue(extractAsk);
  await db.put('papers', {
    id: 'p-tpl',
    ownerId: 'owner',
    title: '物理模拟卷',
    promptTemplateId: 'tpl-extract-custom',
    sourceFiles: [file],
    createdAt: at,
    updatedAt: at,
  });
  await wf.run({ type: 'extract_paper', id: 'p-tpl' });
  expect(extractSystem).toContain('物理受力图提取专属口径正文');
});

it('PR #3A fixes: explicit null promptTemplateId fallback, regradeOptions recovery & cleanup, missing-only crop fallback, lazy unknown-page scan, and reference page budget', async () => {
  const calls: Array<{
    pages: Array<{ page: number; data: string }>;
    references: Array<{ page: number; data: string }>;
    system: string;
    readPage?: (page: number) => Promise<Buffer>;
  }> = [];
  const ask: AskModel = vi.fn<AskModel>(async (req) => {
    calls.push({
      pages: req.pages,
      references: req.references,
      system: req.system,
      readPage: req.tools ? (n) => req.tools!.readPage(n) : undefined,
    });
    return {
      results: [
        {
          question_no: req.system.includes('第 2 题') ? '2' : '1',
          page: req.pages[0]?.page ?? 1,
          verdict: 'correct',
          score: 5,
          max_score: 5,
          needs_review: false,
          student_answer_latex: '42',
          comment: 'ok',
        },
      ],
    };
  });
  const { db, wf, data, at } = await fixture(ask);

  const previewBuf = Buffer.from('preview-bytes');
  const fullBuf = Buffer.from('full-2400px-bytes');
  const previewB64 = previewBuf.toString('base64');
  const fullB64 = fullBuf.toString('base64');

  await db.put('promptTemplates', {
    id: 'tpl-custom-batch',
    ownerId: 'owner',
    scope: 'grade',
    name: '批次自定义模板',
    body: '批次专属自定义模板正文-XYZ',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('promptTemplates', {
    id: 'tpl-regrade-temp',
    ownerId: 'owner',
    scope: 'grade',
    name: '重批临时模板',
    body: '重批临时模板正文-RECOVER',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('batches', {
    id: 'b-fix',
    ownerId: 'owner',
    title: '修复验证批次',
    promptTemplateId: 'tpl-custom-batch',
    highRes: true,
    createdAt: at,
  });
  await db.put('submissions', {
    id: 's-fix',
    batchId: 'b-fix',
    label: 'S-Fix',
    sourceFiles: [file],
    status: 'done',
    pageCount: 10,
    createdAt: at,
    updatedAt: at,
  });
  for (let n = 1; n <= 10; n++) {
    data.set(pageKey('submission', 's-fix', n, 'full'), fullBuf);
    data.set(pageKey('submission', 's-fix', n, 'preview'), previewBuf);
  }

  // 1. 单题重批显式传 { promptTemplateId: null } 必须回退默认内置模板，不能被 batch.promptTemplateId 吞掉
  await db.put('questionResults', {
    id: 'qr-null-override',
    submissionId: 's-fix',
    orderIndex: 0,
    questionNo: '1',
    page: 1,
    verdict: 'wrong',
    score: 0,
    maxScore: 5,
    status: 'regrading',
    aiMeta: { model: 'm', durationMs: 10, inputTokens: 1, outputTokens: 1 },
    regradeOptions: { instructions: '回退内置模板核查', promptTemplateId: null },
    updatedAt: at,
  });
  await wf.run({
    type: 'regrade_question',
    id: 'qr-null-override',
    instructions: '回退内置模板核查',
    promptTemplateId: null,
  });
  const defaultGradeBody = getBuiltinPromptTemplate(DEFAULT_GRADE_PROMPT_ID)!.body;
  expect(calls[0].system).toContain(defaultGradeBody);
  expect(calls[0].system).not.toContain('批次专属自定义模板正文-XYZ');
  expect(calls[0].system).toContain('回退内置模板核查');
  expect((await db.get('questionResults', 'qr-null-override'))?.regradeOptions).toBeNull();

  // 2. recoverQueuedJobs 在队列丢失后从 question_results.regrade_options 完整重放 requestId、临时模板与补充口径；
  //    且当 A 轮完成后教师发起 B 轮重批、延迟到达的旧 A 恢复任务绝不覆盖 B 轮口径与成绩
  await db.put('questionResults', {
    ...(await db.get('questionResults', 'qr-null-override'))!,
    status: 'regrading',
    regradeOptions: {
      requestId: 'req-round-A',
      instructions: '崩溃恢复补充口径-A',
      promptTemplateId: 'tpl-regrade-temp',
    },
  });
  // 同时验证非 done 答卷降级 needs_review 时会清空 regradeOptions
  await db.put('submissions', {
    id: 's-grading',
    batchId: 'b-fix',
    label: 'S-Grading',
    sourceFiles: [file],
    status: 'grading',
    pageCount: 1,
    createdAt: at,
    updatedAt: at,
  });
  await db.put('questionResults', {
    id: 'qr-non-done',
    submissionId: 's-grading',
    orderIndex: 0,
    questionNo: '1',
    page: 1,
    verdict: 'review',
    score: null,
    maxScore: 5,
    status: 'regrading',
    regradeOptions: {
      requestId: 'req-non-done',
      instructions: '应被清空',
      promptTemplateId: 'tpl-regrade-temp',
    },
    updatedAt: at,
  });
  const replayed: Job[] = [];
  await recoverQueuedJobs(db, {
    enqueue: async (job) => {
      replayed.push(job);
    },
  });
  expect(replayed).toEqual([
    {
      type: 'regrade_question',
      id: 'qr-null-override',
      requestId: 'req-round-A',
      instructions: '崩溃恢复补充口径-A',
      promptTemplateId: 'tpl-regrade-temp',
    },
  ]);
  expect((await db.get('questionResults', 'qr-non-done'))).toMatchObject({
    status: 'needs_review',
    regradeOptions: null,
  });
  // 模拟「恢复读到 A → A 正常完成 → 教师发起新一轮 B → 延迟的旧 A 恢复任务到达 → B 不被覆盖并按 B 口径完成」
  calls.length = 0;
  await wf.run({ type: 'regrade_question', id: 'qr-null-override', requestId: 'req-round-A' });
  expect(calls).toHaveLength(1);
  expect(calls[0].system).toContain('重批临时模板正文-RECOVER');
  expect(calls[0].system).toContain('崩溃恢复补充口径-A');
  expect((await db.get('questionResults', 'qr-null-override'))?.regradeOptions).toBeNull();

  await db.put('questionResults', {
    ...(await db.get('questionResults', 'qr-null-override'))!,
    status: 'regrading',
    regradeOptions: {
      requestId: 'req-round-B',
      instructions: '新一轮B补充口径',
      promptTemplateId: null,
    },
  });
  // 延迟的旧 A 恢复任务（无论携带旧 requestId 还是来自旧版本无 requestId 的精简消息）到达：
  // 必须直接跳过，既不调模型、也不覆盖 B 的状态与 regradeOptions
  calls.length = 0;
  await wf.run(replayed[0]);
  await wf.run({ type: 'regrade_question', id: 'qr-null-override' });
  expect(calls).toHaveLength(0);
  expect((await db.get('questionResults', 'qr-null-override'))).toMatchObject({
    status: 'regrading',
    regradeOptions: {
      requestId: 'req-round-B',
      instructions: '新一轮B补充口径',
      promptTemplateId: null,
    },
  });
  // 即使旧 A 在异常路径调用 failRegrade(id, 'req-round-A') 或无 ID 的 failRegrade(id)，也不得破坏 B
  await wf.failRegrade('qr-null-override', 'req-round-A');
  await wf.failRegrade('qr-null-override');
  expect((await db.get('questionResults', 'qr-null-override'))).toMatchObject({
    status: 'regrading',
    regradeOptions: {
      requestId: 'req-round-B',
      instructions: '新一轮B补充口径',
      promptTemplateId: null,
    },
  });

  // 即使收到不含覆盖字段的精简 B job，Workflow.regrade 也以数据库持久化 B 参数为权威并最终清空
  await wf.run({ type: 'regrade_question', id: 'qr-null-override', requestId: 'req-round-B' });
  expect(calls).toHaveLength(1);
  expect(calls[0].system).toContain('新一轮B补充口径');
  expect(calls[0].system).not.toContain('重批临时模板正文-RECOVER');
  expect((await db.get('questionResults', 'qr-null-override'))).toMatchObject({
    status: 'ok',
    regradeOptions: null,
  });

  // 3. 缺 full（ENOENT）时主图与 crop_and_zoom (tools.readPage) 同步降级 preview
  const rawGet = wf.deps.storage.get;
  const readKeys: string[] = [];
  wf.deps.storage.get = async (k, maxBytes, sig) => {
    readKeys.push(k);
    if (k === pageKey('submission', 's-fix', 1, 'full')) {
      const enoent = Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
      throw enoent;
    }
    return rawGet(k, maxBytes, sig);
  };
  await db.put('questionResults', {
    ...(await db.get('questionResults', 'qr-null-override'))!,
    status: 'regrading',
    regradeOptions: null,
  });
  calls.length = 0;
  await wf.run({ type: 'regrade_question', id: 'qr-null-override' });
  expect(calls[0].pages.find((p) => p.page === 1)?.data).toBe(previewB64);
  expect(calls[0].pages.find((p) => p.page === 2)?.data).toBe(fullB64);
  expect(await calls[0].readPage!(1)).toEqual(previewBuf);

  // 4. 非缺失存储错误（如 503 且消息含 "not found" 文案）绝不可误吞降级到 preview，必须失败并清理 regradeOptions
  wf.deps.storage.get = async (k, maxBytes, sig) => {
    if (k === pageKey('submission', 's-fix', 1, 'full')) {
      const err503 = Object.assign(new Error('upstream endpoint not found'), { statusCode: 503 });
      throw err503;
    }
    return rawGet(k, maxBytes, sig);
  };
  await db.put('questionResults', {
    ...(await db.get('questionResults', 'qr-null-override'))!,
    status: 'regrading',
    regradeOptions: { requestId: 'req-503', instructions: '失败后应清理' },
  });
  await expect(
    wf.run({ type: 'regrade_question', id: 'qr-null-override', requestId: 'req-503' }),
  ).rejects.toThrow('upstream endpoint not found');
  expect(await db.get('questionResults', 'qr-null-override')).toMatchObject({
    status: 'needs_review',
    regradeOptions: null,
  });

  // 5. pageKnown === false（历史 pages=[]）时按 4 页滑窗惰性读取，第 1 窗命中即停，绝不读取第 5..10 页
  readKeys.length = 0;
  wf.deps.storage.get = async (k, maxBytes, sig) => {
    readKeys.push(k);
    return rawGet(k, maxBytes, sig);
  };
  await db.put('questionResults', {
    id: 'qr-unknown-page',
    submissionId: 's-fix',
    orderIndex: 1,
    questionNo: '2',
    page: 1,
    verdict: 'review',
    score: null,
    maxScore: 5,
    status: 'regrading',
    aiMeta: null,
    regradeOptions: null,
    updatedAt: at,
  });
  calls.length = 0;
  await wf.run({ type: 'regrade_question', id: 'qr-unknown-page' });
  expect(calls).toHaveLength(1);
  expect(calls[0].pages.map((p) => p.page)).toEqual([1, 2, 3, 4]);
  expect(readKeys).toEqual([1, 2, 3, 4].map((p) => pageKey('submission', 's-fix', p, 'full')));
  for (let p = 5; p <= 10; p++) {
    expect(readKeys).not.toContain(pageKey('submission', 's-fix', p, 'full'));
    expect(readKeys).not.toContain(pageKey('submission', 's-fix', p, 'preview'));
  }

  // AI 漏题（无论 reconcileGrades 产出的 pages:[] 还是 0005 回填的 pages:[1] 占位行）重批时必须走全卷滑窗扫描，能找到后页的题
  let missedScanCall = 0;
  const origAsk = ask;
  const scanPages: number[][] = [];
  const { db: dbScan, wf: wfScan, data: dataScan, at: atScan } = await fixture(async (req) => {
    scanPages.push(req.pages.map((p) => p.page));
    missedScanCall += 1;
    if (req.pages.some((p) => p.page === 9)) {
      return {
        results: [
          {
            question_no: '2',
            page: 9,
            pages: [9],
            verdict: 'correct',
            score: 5,
            max_score: 5,
            student_answer_latex: 'x=9',
            comment: '在第 9 页找到漏判题',
          },
        ],
      };
    }
    return { results: [] };
  });
  void origAsk;
  await dbScan.put('batches', { id: 'b-scan', ownerId: 'owner', title: '漏题扫描', createdAt: atScan });
  await dbScan.put('submissions', {
    id: 's-scan',
    batchId: 'b-scan',
    label: 'S',
    sourceFiles: [file],
    status: 'done',
    pageCount: 10,
    createdAt: atScan,
    updatedAt: atScan,
  });
  for (let p = 1; p <= 10; p++) {
    dataScan.set(pageKey('submission', 's-scan', p, 'full'), fullBuf);
    dataScan.set(pageKey('submission', 's-scan', p, 'preview'), previewBuf);
  }
  await dbScan.put('questionResults', {
    id: 'qr-missed-migrated',
    submissionId: 's-scan',
    orderIndex: 0,
    questionNo: '2',
    page: 1,
    pages: [1],
    anchorY: null,
    verdict: 'review',
    score: null,
    maxScore: 5,
    status: 'regrading',
    teacherOverridden: false,
    comment: 'AI 漏判本题，请人工核对',
    aiMeta: null,
    regradeOptions: null,
    updatedAt: atScan,
  });
  await wfScan.run({ type: 'regrade_question', id: 'qr-missed-migrated' });
  expect(missedScanCall).toBe(3);
  expect(scanPages).toEqual([
    [1, 2, 3, 4],
    [4, 5, 6, 7],
    [7, 8, 9, 10],
  ]);
  expect(await dbScan.get('questionResults', 'qr-missed-migrated')).toMatchObject({
    page: 9,
    pages: [9],
    score: 5,
    status: 'ok',
  });

  // 人工明确 pages:[2,50] 即使 aiMeta=null 也按已知跨页局部加载，不走首窗命中即停的全卷扫描
  await db.remove('questionResults', 'qr-unknown-page');
  await db.put('submissions', { ...(await db.get('submissions', 's-fix'))!, pageCount: 50 });
  data.set(pageKey('submission', 's-fix', 49, 'full'), fullBuf);
  data.set(pageKey('submission', 's-fix', 49, 'preview'), previewBuf);
  data.set(pageKey('submission', 's-fix', 50, 'full'), fullBuf);
  data.set(pageKey('submission', 's-fix', 50, 'preview'), previewBuf);
  await db.put('questionResults', {
    id: 'qr-manual-known-pages',
    submissionId: 's-fix',
    orderIndex: 2,
    questionNo: '2',
    page: 2,
    pages: [2, 50],
    verdict: 'review',
    score: null,
    maxScore: 5,
    status: 'regrading',
    aiMeta: null,
    regradeOptions: null,
    updatedAt: at,
  });
  readKeys.length = 0;
  calls.length = 0;
  await wf.run({ type: 'regrade_question', id: 'qr-manual-known-pages' });
  expect(calls[0].pages.map((p) => p.page)).toEqual([1, 2, 3, 49, 50]);
  expect(readKeys).toEqual([1, 2, 3, 49, 50].map((p) => pageKey('submission', 's-fix', p, 'full')));
  for (let p = 4; p <= 48; p++) {
    expect(readKeys).not.toContain(pageKey('submission', 's-fix', p, 'full'));
  }

  await db.put('submissions', { ...(await db.get('submissions', 's-fix'))!, pageCount: 10 });

  // 6. 参考材料预算：highRes=true 且参考总页数 <=4 时使用 full，超过 4 页自动降级 preview
  const refFile = { key: 'ref-pdf', name: 'ref.pdf', mime: 'application/pdf' as const, bytes: 100 };
  data.set('ref-pdf', Buffer.from('ref-bytes'));
  const renderSpy = vi.spyOn(wf.deps.py, 'render');
  const makeRendered = (count: number) => ({
    page_count: count,
    pages: Array.from({ length: count }, (_, i) => ({
      page: i + 1,
      width: 2400,
      height: 3200,
      rotation: 0,
      matrix: [1, 0, 0, 1, 0, 0] as [number, number, number, number, number, number],
      preview: previewB64,
      full: fullB64,
    })),
  });
  await db.put('batches', {
    ...(await db.get('batches', 'b-fix'))!,
    referenceFiles: [refFile],
  });
  renderSpy.mockResolvedValueOnce(makeRendered(4));
  await db.put('questionResults', {
    ...(await db.get('questionResults', 'qr-null-override'))!,
    status: 'regrading',
  });
  calls.length = 0;
  await wf.run({ type: 'regrade_question', id: 'qr-null-override' });
  expect(calls[0].references).toHaveLength(4);
  expect(calls[0].references.every((r) => r.data === fullB64)).toBe(true);

  renderSpy.mockResolvedValueOnce(makeRendered(5));
  await db.put('questionResults', {
    ...(await db.get('questionResults', 'qr-null-override'))!,
    status: 'regrading',
  });
  calls.length = 0;
  await wf.run({ type: 'regrade_question', id: 'qr-null-override' });
  expect(calls[0].references).toHaveLength(5);
  expect(calls[0].references.every((r) => r.data === previewB64)).toBe(true);
});

it('PR #3B: persists steps/stepScores/pages/errorTag, regrades cross-page spans, promotes stepScores to paper rubric, and clears both PDF export caches', async () => {
  const seenPages: number[][] = [];
  const ask: AskModel = vi.fn<AskModel>(async (req) => {
    seenPages.push(req.pages.map((p) => p.page));
    return {
      results: [
        {
          question_no: '19',
          page: 3,
          pages: [3, 4],
          verdict: 'partial',
          score: 4,
          max_score: 6,
          student_answer_latex: 'x=2',
          student_steps: ['2x+1=5', '2x=4', 'x=2'],
          step_scores: [
            { stepId: 'r-1', step: '列式', score: 2, maxScore: 2, note: '正确' },
            { stepId: 'r-2', step: '求解', score: 2, maxScore: 4, note: '漏检验增根' },
          ],
          error_tag: 'case_miss',
          comment: '漏验增根',
        },
      ],
    };
  });
  const { db, wf, data, at } = await fixture(ask);
  const fullB64 = Buffer.from('full-img').toString('base64');
  vi.spyOn(wf.deps.py, 'render').mockResolvedValue({
    page_count: 6,
    pages: Array.from({ length: 6 }, (_, i) => ({
      page: i + 1,
      width: 2400,
      height: 3200,
      rotation: 0,
      matrix: [1, 0, 0, 1, 0, 0],
      preview: fullB64,
      full: fullB64,
    })),
  });

  await db.put('batches', { id: 'b-3b', ownerId: 'owner', title: '过程分批次', createdAt: at });
  await db.put('submissions', {
    id: 's-3b',
    batchId: 'b-3b',
    label: '李四',
    sourceFiles: [file],
    exportKey: 'exports/s-3b/compact-old.pdf',
    exportDetailedKey: 'exports/s-3b/detailed-old.pdf',
    createdAt: at,
    updatedAt: at,
  });
  data.set('exports/s-3b/compact-old.pdf', Buffer.from('%PDF-c'));
  data.set('exports/s-3b/detailed-old.pdf', Buffer.from('%PDF-d'));

  await wf.run({ type: 'grade_submission', id: 's-3b' });
  expect(data.has('exports/s-3b/compact-old.pdf')).toBe(false);
  expect(data.has('exports/s-3b/detailed-old.pdf')).toBe(false);
  expect(await db.get('submissions', 's-3b')).toMatchObject({
    exportKey: null,
    exportDetailedKey: null,
    totalScore: 4,
    maxScore: 6,
  });
  const [res] = await db.list('questionResults', { submissionId: 's-3b' });
  expect(res).toMatchObject({
    questionNo: '19',
    page: 3,
    pages: [3, 4],
    studentSteps: ['2x+1=5', '2x=4', 'x=2'],
    stepScores: [
      { stepId: 'r-1', step: '列式', score: 2, maxScore: 2, note: '正确' },
      { stepId: 'r-2', step: '求解', score: 2, maxScore: 4, note: '漏检验增根' },
    ],
    stepScoresOverridden: false,
    errorTag: 'case_miss',
  });

  // 跨页单题重批：row.pages = [3, 4] -> 加载 [2, 3, 4, 5]，并同时清理双 PDF 缓存
  data.set('exports/s-3b/compact-2.pdf', Buffer.from('%PDF-c2'));
  data.set('exports/s-3b/detailed-2.pdf', Buffer.from('%PDF-d2'));
  await db.put('submissions', {
    ...(await db.get('submissions', 's-3b'))!,
    exportKey: 'exports/s-3b/compact-2.pdf',
    exportDetailedKey: 'exports/s-3b/detailed-2.pdf',
  });
  await db.put('questionResults', {
    ...res,
    status: 'regrading',
    stepScoresOverridden: true,
    aiMeta: { model: 'm', durationMs: 10, inputTokens: 1, outputTokens: 1 },
  });
  seenPages.length = 0;
  await wf.run({ type: 'regrade_question', id: res.id });
  expect(seenPages).toEqual([[2, 3, 4, 5]]);
  expect(data.has('exports/s-3b/compact-2.pdf')).toBe(false);
  expect(data.has('exports/s-3b/detailed-2.pdf')).toBe(false);
  expect((await db.get('questionResults', res.id))?.stepScoresOverridden).toBe(false);

  // promoteBatchPaper 从 stepScores 反推固化标准卷 rubric（先预留原有合法唯一 ID 不被无 ID 项抢占，回填源题 stepId；人工覆盖题不反推）
  const resReservedIds = await db.put('questionResults', {
    id: 'qr-3b-reserve-id',
    submissionId: 's-3b',
    orderIndex: 2,
    questionNo: '21',
    page: 2,
    pages: [2],
    verdict: 'partial',
    score: 3,
    maxScore: 5,
    status: 'ok',
    studentSteps: [],
    stepScores: [
      { step: '无ID首步', score: 1, maxScore: 2, note: '' },
      { stepId: 'r-1', step: '已有r-1次步', score: 2, maxScore: 3, note: '' },
    ],
    stepScoresOverridden: false,
    errorTag: null,
    comment: '',
    updatedAt: at,
  });
  expect(resReservedIds.id).toBe('qr-3b-reserve-id');
  const resOverridden = await db.put('questionResults', {
    id: 'qr-3b-overridden',
    submissionId: 's-3b',
    orderIndex: 1,
    questionNo: '20',
    page: 2,
    pages: [2],
    verdict: 'partial',
    score: 5,
    maxScore: 6,
    status: 'ok',
    studentSteps: [],
    stepScores: [{ stepId: 'r-1', step: '已过期旧步骤', score: 1, maxScore: 6, note: '' }],
    stepScoresOverridden: true,
    errorTag: null,
    comment: '人工覆盖总分',
    updatedAt: at,
  });
  expect(resOverridden.stepScoresOverridden).toBe(true);
  const batch = (await db.get('batches', 'b-3b'))!;
  const promoted = await promoteBatchPaper(db, wf.deps.storage, batch, 's-3b', '固化过程卷');
  const pqs = (await db.list('paperQuestions', { paperId: promoted.paper.id })).sort(
    (a, b) => a.orderIndex - b.orderIndex,
  );
  expect(pqs[0].rubric).toEqual([
    { id: 'r-1', step: '列式', points: 2, rule: '' },
    { id: 'r-2', step: '求解', points: 4, rule: '' },
  ]);
  expect(pqs[1].rubric).toEqual([]);
  expect(pqs[2].rubric).toEqual([
    { id: 'r-2', step: '无ID首步', points: 2, rule: '' },
    { id: 'r-1', step: '已有r-1次步', points: 3, rule: '' },
  ]);
  expect((await db.get('questionResults', 'qr-3b-reserve-id'))?.stepScores.map((s) => s.stepId)).toEqual([
    'r-2',
    'r-1',
  ]);

  // 即使降级到 preview 仍超单窗 20MB 硬限时，loadPages 提前中止并在 failRegrade 降级为 needs_review（绝不 OOM）
  const pageSet = (await db.get('submissions', 's-3b'))!.renderedPageSetId!;
  const hugePreview = Buffer.alloc(11_000_000, 1);
  data.set(pageKey('submission', pageSet, 2, 'full'), hugePreview);
  data.set(pageKey('submission', pageSet, 2, 'preview'), hugePreview);
  data.set(pageKey('submission', pageSet, 3, 'full'), hugePreview);
  data.set(pageKey('submission', pageSet, 3, 'preview'), hugePreview);
  const latestRes = (await db.get('questionResults', res.id))!;
  await db.put('questionResults', {
    ...latestRes,
    status: 'regrading',
    regradeOptions: { requestId: 'req-huge' },
  });
  await expect(wf.run({ type: 'regrade_question', id: res.id, requestId: 'req-huge' })).rejects.toThrow(
    '20MB 安全上限',
  );
  expect((await db.get('questionResults', res.id))?.status).toBe('needs_review');
  expect((await db.get('questionResults', res.id))?.regradeOptions).toBeNull();

  // 固定同一毫秒时钟：recoverQueuedJobs 将非 done 答卷的 regrading 题目降级为 needs_review 时，updatedAt 严格递增绝不回拨
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-04-02T09:00:00.000Z'));
  try {
    const failedSub = await db.put('submissions', {
      id: 's-recover-mono',
      batchId: 'b-3b',
      label: '恢复单调',
      sourceFiles: [file],
      status: 'failed',
      createdAt: '2026-04-02T09:00:00.000Z',
      updatedAt: '2026-04-02T09:00:00.000Z',
    });
    await db.put('questionResults', {
      id: 'qr-recover-mono',
      submissionId: failedSub.id,
      orderIndex: 0,
      questionNo: '1',
      page: 1,
      pages: [1],
      verdict: 'review',
      score: null,
      maxScore: 5,
      status: 'regrading',
      updatedAt: '2026-04-02T09:00:00.001Z',
    });
    await recoverQueuedJobs(db, { enqueue: vi.fn(async () => {}) });
    const recoveredRow = (await db.get('questionResults', 'qr-recover-mono'))!;
    expect(recoveredRow.status).toBe('needs_review');
    expect(recoveredRow.updatedAt).toBe('2026-04-02T09:00:00.002Z');
  } finally {
    vi.useRealTimers();
  }
});

it('PR #3C: single-flight batch Solve-Before-Grade shares anchor across concurrent submissions, promotes fromDraft, recovers solving anchors, and replays calibrationExamples', async () => {
  let solveCalls = 0;
  let gradeCalls = 0;
  const seenGradeSystems: string[] = [];
  let releaseSolve!: () => void;
  const solveGate = new Promise<void>((resolve) => {
    releaseSolve = resolve;
  });
  let notifySolveStarted!: () => void;
  const solveStarted = new Promise<void>((resolve) => {
    notifySolveStarted = resolve;
  });

  const ask: AskModel = vi.fn<AskModel>(async (req) => {
    if (req.system.includes('独立求解原则')) {
      solveCalls += 1;
      notifySolveStarted();
      await solveGate;
      return {
        questions: [
          {
            no: '19',
            kind: 'written',
            maxScore: 6,
            stemLatex: '解方程 $2x+1=5$',
            answerLatex: '$x=2$',
            analysisLatex: '移项得 $2x=4$，故 $x=2$',
            rubric: [
              { id: 'r-1', step: '移项', points: 2, rule: '' },
              { id: 'r-2', step: '求解', points: 4, rule: '' },
            ],
          },
        ],
      };
    }
    gradeCalls += 1;
    seenGradeSystems.push(req.system);
    return {
      results: [
        {
          question_no: '19',
          page: 1,
          pages: [1],
          verdict: 'partial',
          score: 4,
          max_score: 6,
          student_answer_latex: 'x=2',
          student_steps: ['2x=4', 'x=2'],
          step_scores: [
            { stepId: 'r-1', step: '移项', score: 2, maxScore: 2, note: '' },
            { stepId: 'r-2', step: '求解', score: 2, maxScore: 4, note: '略简' },
          ],
          error_tag: 'other',
          comment: '批改完成',
        },
      ],
    };
  });

  const { db, wf, at } = await fixture(ask);
  await db.put('batches', {
    id: 'b-3c',
    ownerId: 'owner',
    title: '先解后批批次',
    solveBeforeGrade: true,
    createdAt: at,
  });
  await db.put('submissions', {
    id: 's-3c-1',
    batchId: 'b-3c',
    label: '学生1',
    sourceFiles: [file],
    createdAt: at,
    updatedAt: at,
  });
  await db.put('submissions', {
    id: 's-3c-2',
    batchId: 'b-3c',
    label: '学生2',
    sourceFiles: [file],
    createdAt: at,
    updatedAt: at,
  });

  // 1. 同批两份答卷并发启动：单飞锁保证 solveBeforeGrade 仅调用 1 次，两份卷均复用共享 draftStandard 批改
  const p1 = wf.run({ type: 'grade_submission', id: 's-3c-1' });
  await solveStarted;
  const p2 = wf.run({ type: 'grade_submission', id: 's-3c-2' });
  // 等 p2 进入等待态再放行 solve
  await new Promise((r) => setTimeout(r, 30));
  releaseSolve();
  await Promise.all([p1, p2]);

  expect(solveCalls).toBe(1);
  expect(gradeCalls).toBe(2);
  expect(seenGradeSystems.every((s) => s.includes('解方程 $2x+1=5$') && s.includes('$x=2$'))).toBe(true);
  const anchoredBatch = (await db.get('batches', 'b-3c'))!;
  expect(anchoredBatch.draftStandard?.status).toBe('ready');
  expect(anchoredBatch.draftStandard?.questions).toHaveLength(1);

  // 2. Calibration 崩溃恢复重放：regradeOptions.calibrationExamples 持久化并透传至重批 Prompt，完成后清空
  const [r2] = await db.list('questionResults', { submissionId: 's-3c-2' });
  await db.put('questionResults', {
    ...r2,
    status: 'regrading',
    regradeOptions: {
      requestId: 'req-cal-1',
      instructions: '对齐教师尺度',
      calibrationExamples: [
        {
          sourceResultId: 'qr-anchor-1',
          studentLabel: '学生1',
          score: 5,
          maxScore: 6,
          verdict: 'partial',
          studentAnswerLatex: 'x=2',
          studentSteps: ['2x=4', 'x=2'],
          stepScores: [],
          stepScoresOverridden: true,
          errorTag: 'reading',
          comment: '教师判例：过程略简仅扣 1 分',
        },
      ],
    },
  });
  const recoveredJobs: Job[] = [];
  await recoverQueuedJobs(db, {
    enqueue: async (job) => {
      recoveredJobs.push(job);
    },
  });
  expect(recoveredJobs).toContainEqual({
    type: 'regrade_question',
    id: r2.id,
    requestId: 'req-cal-1',
    instructions: '对齐教师尺度',
  });
  seenGradeSystems.length = 0;
  await wf.run({ type: 'regrade_question', id: r2.id, requestId: 'req-cal-1' });
  expect(seenGradeSystems[0]).toContain('教师判例：过程略简仅扣 1 分');
  expect(seenGradeSystems[0]).toContain('尺度校准判例');
  expect((await db.get('questionResults', r2.id))?.regradeOptions).toBeNull();

  // 3. 从 draftStandard 直接固化为正式试卷（保留完整题干、答案、解析与采分点）
  const promoted = await promoteBatchPaper(db, wf.deps.storage, anchoredBatch, undefined, '草稿固化卷', '数学', true);
  const promotedQs = await db.list('paperQuestions', { paperId: promoted.paper.id });
  expect(promotedQs).toHaveLength(1);
  expect(promotedQs[0]).toMatchObject({
    no: '19',
    stemLatex: '解方程 $2x+1=5$',
    answerLatex: '$x=2$',
    analysisLatex: '移项得 $2x=4$，故 $x=2$',
    rubric: [
      { id: 'r-1', step: '移项', points: 2, rule: '' },
      { id: 'r-2', step: '求解', points: 4, rule: '' },
    ],
  });
  expect((await db.get('batches', 'b-3c'))?.paperId).toBe(promoted.paper.id);

  // 4. recoverQueuedJobs 恢复 solving 批次；若源答卷已删则安全降级为 failed
  await db.put('batches', {
    id: 'b-3c-recover',
    ownerId: 'owner',
    title: '恢复定锚',
    solveBeforeGrade: true,
    draftStandard: {
      status: 'solving',
      sourceSubmissionId: 's-3c-recover',
      solvingToken: 'tok-recover',
      solvingStartedAt: at,
      updatedAt: at,
      questions: [],
    },
    createdAt: at,
  });
  await db.put('submissions', {
    id: 's-3c-recover',
    batchId: 'b-3c-recover',
    label: 'S',
    sourceFiles: [file],
    status: 'done',
    createdAt: at,
    updatedAt: at,
  });
  const anchorJobs: Job[] = [];
  await recoverQueuedJobs(db, {
    enqueue: async (job) => {
      anchorJobs.push(job);
    },
  });
  expect(anchorJobs).toContainEqual({
    type: 'solve_anchor',
    id: 'b-3c-recover',
    submissionId: 's-3c-recover',
    token: 'tok-recover',
  });

  await db.remove('submissions', 's-3c-recover');
  await recoverQueuedJobs(db, { enqueue: async () => {} });
  expect((await db.get('batches', 'b-3c-recover'))?.draftStandard?.status).toBe('failed');
});

it('PR #3C review fixes: superseded solver re-waits instead of empty-standard grading, inline active solve skips recovery, pubsub errors degrade cleanly, paperId blocks stale draftStandard, and Conflict status on promote', async () => {
  // 1. 租约过期被接管（superseded）：A 求解超过租约、B 接管且仍在 solving；A 返回后绝不按空标准偷跑批改，必须重进等待并拿到 B 的共享标准
  let solveAttempt = 0;
  let releaseA!: () => void;
  const gateA = new Promise<void>((r) => {
    releaseA = r;
  });
  let startedA!: () => void;
  const aStarted = new Promise<void>((r) => {
    startedA = r;
  });
  let releaseB!: () => void;
  const gateB = new Promise<void>((r) => {
    releaseB = r;
  });
  let startedB!: () => void;
  const bStarted = new Promise<void>((r) => {
    startedB = r;
  });
  const seenSystems: string[] = [];

  const askSuperseded: AskModel = vi.fn<AskModel>(async (req) => {
    if (req.system.includes('独立求解原则')) {
      solveAttempt += 1;
      if (solveAttempt === 1) {
        startedA();
        await gateA;
        return {
          questions: [
            { no: '1', kind: 'fill', maxScore: 5, stemLatex: '旧A题干', answerLatex: 'OLD_A', rubric: [] },
          ],
        };
      }
      startedB();
      await gateB;
      return {
        questions: [
          { no: '1', kind: 'fill', maxScore: 5, stemLatex: '新B共享标准', answerLatex: 'NEW_B', rubric: [] },
        ],
      };
    }
    seenSystems.push(req.system);
    return {
      results: [
        {
          question_no: '1',
          page: 1,
          pages: [1],
          verdict: 'correct',
          score: 5,
          max_score: 5,
          student_answer_latex: 'NEW_B',
          comment: 'ok',
        },
      ],
    };
  });

  const fx = await fixture(askSuperseded);
  // 用短租约(60ms) + 覆盖租约的等待期(2000ms) 确定性测试租约接管与事件故障降级
  const flakyEvents = {
    publish: vi.fn(async () => {
      throw new Error('Redis Pub/Sub down');
    }),
    subscribe: vi.fn(async () => {
      throw new Error('Redis Sub down');
    }),
  };
  const wfShort = new Workflow({
    ...fx.wf.deps,
    events: flakyEvents,
    solveLeaseMs: 60,
    solveWaitTimeoutMs: 2000,
  });

  await fx.db.put('batches', {
    id: 'b-sup',
    ownerId: 'owner',
    title: '接管测试',
    solveBeforeGrade: true,
    createdAt: fx.at,
  });
  await fx.db.put('submissions', {
    id: 's-sup-a',
    batchId: 'b-sup',
    label: 'A',
    sourceFiles: [file],
    createdAt: fx.at,
    updatedAt: fx.at,
  });
  await fx.db.put('submissions', {
    id: 's-sup-b',
    batchId: 'b-sup',
    label: 'B',
    sourceFiles: [file],
    createdAt: fx.at,
    updatedAt: fx.at,
  });

  const runA = wfShort.run({ type: 'grade_submission', id: 's-sup-a' });
  await aStarted;

  // 在 A 活跃 inline 求解期间，第二个 Worker 启动执行 recoverQueuedJobs：禁止重复派发 solve_anchor
  const dupJobs: Job[] = [];
  await recoverQueuedJobs(fx.db, {
    enqueue: async (j) => {
      dupJobs.push(j);
    },
  });
  expect(dupJobs.filter((j) => j.type === 'solve_anchor')).toHaveLength(0);

  // 等待 A 的短租约过期，让 B 接管
  await new Promise((r) => setTimeout(r, 85));
  const runB = wfShort.run({ type: 'grade_submission', id: 's-sup-b' });
  await bStarted;
  // 先放行已失去 token 的 A，稍后再放行 B；A 绝不可在 B 未完成前用空标准偷跑批改
  releaseA();
  await new Promise((r) => setTimeout(r, 40));
  expect(seenSystems).toHaveLength(0);
  releaseB();
  await Promise.all([runA, runB]);

  expect(seenSystems).toHaveLength(2);
  expect(seenSystems.every((s) => s.includes('新B共享标准') && s.includes('NEW_B'))).toBe(true);
  expect(seenSystems.some((s) => s.includes('OLD_A'))).toBe(false);
  expect((await fx.db.get('batches', 'b-sup'))?.draftStandard?.questions[0].answerLatex).toBe('NEW_B');

  // 2. recoverQueuedJobs 遇到过期 solving 批次时轮换 token 并刷新租约
  const expiredAt = '2020-01-01T00:00:00.000Z';
  await fx.db.put('batches', {
    id: 'b-expired-rec',
    ownerId: 'owner',
    title: '过期恢复',
    solveBeforeGrade: true,
    draftStandard: {
      status: 'solving',
      sourceSubmissionId: 's-exp-1',
      solvingToken: 'old-expired-token',
      solvingOwner: 'inline',
      solvingStartedAt: expiredAt,
      updatedAt: expiredAt,
      questions: [],
    },
    createdAt: fx.at,
  });
  await fx.db.put('submissions', {
    id: 's-exp-1',
    batchId: 'b-expired-rec',
    label: 'S',
    sourceFiles: [file],
    status: 'done',
    createdAt: fx.at,
    updatedAt: fx.at,
  });
  const recJobs: Job[] = [];
  await recoverQueuedJobs(fx.db, {
    enqueue: async (j) => {
      recJobs.push(j);
    },
  });
  const recAnchor = recJobs.find((j) => j.type === 'solve_anchor' && j.id === 'b-expired-rec');
  expect(recAnchor).toBeDefined();
  expect(recAnchor?.type === 'solve_anchor' ? recAnchor.token : null).not.toBe('old-expired-token');
  const refreshedBatch = (await fx.db.get('batches', 'b-expired-rec'))!;
  expect(refreshedBatch.draftStandard?.solvingOwner).toBe('job');
  expect(Date.parse(refreshedBatch.draftStandard?.solvingStartedAt ?? '')).toBeGreaterThan(
    Date.parse(expiredAt),
  );

  // 3. 含 NUL 的定锚错误文本被安全清洗不触发 schema / PG jsonb 写入异常
  await wfShort.failSolveAnchor(
    'b-expired-rec',
    refreshedBatch.draftStandard?.solvingToken ?? null,
    '模型报错\u0000含非法空字节',
  );
  const failedDraft = (await fx.db.get('batches', 'b-expired-rec'))?.draftStandard;
  expect(failedDraft?.status).toBe('failed');
  expect(failedDraft?.error).toBe('模型报错含非法空字节');
  expect(failedDraft?.error).not.toContain('\u0000');

  // 4. 标准优先级严格边界：批次绑定正式 paperId 后，即使残留 ready 的 draftStandard，整卷与单题重批均绝不回退命中旧草稿
  const { db: dbP, wf: wfP, data: dataP, at: atP } = await fixture(async () => ({
    results: [
      {
        question_no: '99',
        page: 1,
        pages: [1],
        verdict: 'correct',
        score: 5,
        max_score: 5,
        student_answer_latex: '42',
        comment: '完全正确',
      },
    ],
  }));
  await dbP.put('papers', {
    id: 'p-empty',
    ownerId: 'owner',
    title: '仅含第1题的正式卷',
    sourceFiles: [file],
    status: 'done',
    createdAt: atP,
    updatedAt: atP,
  });
  await dbP.put('batches', {
    id: 'b-prio',
    ownerId: 'owner',
    title: '已绑正式卷但残留草稿',
    paperId: 'p-empty',
    draftStandard: {
      status: 'ready',
      sourceSubmissionId: null,
      solvingToken: null,
      solvingOwner: null,
      solvingStartedAt: null,
      generatedAt: atP,
      updatedAt: atP,
      error: null,
      questions: [
        {
          no: '99',
          kind: 'written',
          maxScore: 10,
          stemLatex: '旧草稿10分题',
          answerLatex: '100',
          analysisLatex: '',
          rubric: [{ id: 'r-old', step: '旧采分点', points: 10, rule: '' }],
        },
      ],
    },
    createdAt: atP,
  });
  await dbP.put('submissions', {
    id: 's-prio',
    batchId: 'b-prio',
    label: 'S',
    sourceFiles: [file],
    status: 'done',
    pageCount: 1,
    createdAt: atP,
    updatedAt: atP,
  });
  dataP.set(pageKey('submission', 's-prio', 1, 'full'), Buffer.from('img'));
  dataP.set(pageKey('submission', 's-prio', 1, 'preview'), Buffer.from('img'));
  const qrPrio = await dbP.put('questionResults', {
    id: 'qr-prio-99',
    submissionId: 's-prio',
    orderIndex: 0,
    questionNo: '99',
    page: 1,
    pages: [1],
    verdict: 'review',
    score: null,
    maxScore: 5,
    status: 'regrading',
    regradeOptions: { requestId: 'req-prio' },
    updatedAt: atP,
  });
  await wfP.run({ type: 'regrade_question', id: qrPrio.id, requestId: 'req-prio' });
  expect(await dbP.get('questionResults', qrPrio.id)).toMatchObject({
    status: 'ok',
    score: 5,
    maxScore: 5,
  });

  // 整卷批改在已绑空题目正式卷时同样不回退旧草稿 10 分标准
  await dbP.put('submissions', {
    id: 's-prio-grade',
    batchId: 'b-prio',
    label: 'S2',
    sourceFiles: [file],
    status: 'queued',
    createdAt: atP,
    updatedAt: atP,
  });
  await wfP.run({ type: 'grade_submission', id: 's-prio-grade' });
  const [gradedRow] = await dbP.list('questionResults', { submissionId: 's-prio-grade' });
  expect(gradedRow).toMatchObject({ status: 'ok', score: 5, maxScore: 5 });

  // 5. promoteBatchPaper 前置冲突抛 Conflict（HTTP 409）而非通用 Error（500）
  await expect(
    promoteBatchPaper(dbP, wfP.deps.storage, (await dbP.get('batches', 'b-prio'))!, undefined, '重复固化', '', true),
  ).rejects.toBeInstanceOf(Conflict);
});

it('PR #3C round-2 fixes: timer heartbeat keeps waiter alive past 3x timeout, superseded error recovers instead of failing A, post-write clear re-loops, and unrendered highRes >128MB downgrades to preview', async () => {
  // 1. 定时续租 + 依据最后有效续租推进等待窗：持有者静默（零 progress 回调）耗时 420ms > 3.5x waitTimeout(120ms)，定时每 30ms 续租，等待卷绝不提前超时
  let hbSolveCalls = 0;
  let hbStarted!: () => void;
  const hbSolveStarted = new Promise<void>((r) => {
    hbStarted = r;
  });
  const hbGradeSystems: string[] = [];
  const fxHb = await fixture(async (req) => {
    if (req.system.includes('独立求解原则')) {
      hbSolveCalls += 1;
      hbStarted();
      await new Promise((r) => setTimeout(r, 420));
      return {
        questions: [{ no: '1', kind: 'fill', maxScore: 5, stemLatex: '静默长求解题', answerLatex: 'HB_OK', rubric: [] }],
      };
    }
    hbGradeSystems.push(req.system);
    return {
      results: [{ question_no: '1', page: 1, pages: [1], verdict: 'correct', score: 5, max_score: 5, student_answer_latex: 'HB_OK', comment: 'ok' }],
    };
  });
  const wfHb = new Workflow({
    ...fxHb.wf.deps,
    solveLeaseMs: 120,
    solveWaitTimeoutMs: 120,
    solveHeartbeatIntervalMs: 30,
  });
  await fxHb.db.put('batches', { id: 'b-hb', ownerId: 'owner', title: '心跳测试', solveBeforeGrade: true, createdAt: fxHb.at });
  await fxHb.db.put('submissions', { id: 's-hb-1', batchId: 'b-hb', label: 'A', sourceFiles: [file], createdAt: fxHb.at, updatedAt: fxHb.at });
  await fxHb.db.put('submissions', { id: 's-hb-2', batchId: 'b-hb', label: 'B', sourceFiles: [file], createdAt: fxHb.at, updatedAt: fxHb.at });
  const hbP1 = wfHb.run({ type: 'grade_submission', id: 's-hb-1' });
  await hbSolveStarted;
  const hbP2 = wfHb.run({ type: 'grade_submission', id: 's-hb-2' });
  await Promise.all([hbP1, hbP2]);
  expect(hbSolveCalls).toBe(1);
  expect(hbGradeSystems).toHaveLength(2);
  expect(hbGradeSystems.every((s) => s.includes('HB_OK'))).toBe(true);

  // 2. 失去 token 后旧求解抛错（如超时）返回 superseded 而非打死 A；且 A 写完 ready 后若恰被教师清空，放行前复查最新批次不偷跑空标准
  let errAttempt = 0;
  let releaseErrA!: () => void;
  const gateErrA = new Promise<void>((r) => {
    releaseErrA = r;
  });
  let startedErrA!: () => void;
  const errAStarted = new Promise<void>((r) => {
    startedErrA = r;
  });
  let releaseErrB!: () => void;
  const gateErrB = new Promise<void>((r) => {
    releaseErrB = r;
  });
  let startedErrB!: () => void;
  const errBStarted = new Promise<void>((r) => {
    startedErrB = r;
  });
  const errGradeSystems: string[] = [];
  const fxErr = await fixture(async (req) => {
    if (req.system.includes('独立求解原则')) {
      errAttempt += 1;
      if (errAttempt === 1) {
        startedErrA();
        await gateErrA;
        throw new Error('旧A模型超时');
      }
      startedErrB();
      await gateErrB;
      return {
        questions: [{ no: '1', kind: 'fill', maxScore: 5, stemLatex: '接管B标准', answerLatex: 'TAKEOVER_B', rubric: [] }],
      };
    }
    errGradeSystems.push(req.system);
    return {
      results: [{ question_no: '1', page: 1, pages: [1], verdict: 'correct', score: 5, max_score: 5, student_answer_latex: 'TAKEOVER_B', comment: 'ok' }],
    };
  });
  const wfErr = new Workflow({
    ...fxErr.wf.deps,
    solveLeaseMs: 60,
    solveWaitTimeoutMs: 2000,
    solveHeartbeatIntervalMs: 0,
  });
  await fxErr.db.put('batches', { id: 'b-sup-err', ownerId: 'owner', title: '失权抛错', solveBeforeGrade: true, createdAt: fxErr.at });
  await fxErr.db.put('submissions', { id: 's-se-a', batchId: 'b-sup-err', label: 'A', sourceFiles: [file], createdAt: fxErr.at, updatedAt: fxErr.at });
  await fxErr.db.put('submissions', { id: 's-se-b', batchId: 'b-sup-err', label: 'B', sourceFiles: [file], createdAt: fxErr.at, updatedAt: fxErr.at });
  const seRunA = wfErr.run({ type: 'grade_submission', id: 's-se-a' });
  await errAStarted;
  await new Promise((r) => setTimeout(r, 85));
  const seRunB = wfErr.run({ type: 'grade_submission', id: 's-se-b' });
  await errBStarted;
  // 此时 B 已持有新 token，释放 A 让 A 抛出旧错：A 必须被识别为 superseded，等待 B 并用 TAKEOVER_B 完成，不得失败
  releaseErrA();
  await new Promise((r) => setTimeout(r, 30));
  releaseErrB();
  await Promise.all([seRunA, seRunB]);
  expect((await fxErr.db.get('submissions', 's-se-a'))?.status).toBe('done');
  expect((await fxErr.db.get('submissions', 's-se-b'))?.status).toBe('done');
  expect(errGradeSystems).toHaveLength(2);
  expect(errGradeSystems.every((s) => s.includes('TAKEOVER_B'))).toBe(true);

  // 2b. A 刚写完 ready 后教师恰好清空草稿标准：放行前复查最新批次，绝不按空标准偷跑批改，而是重进定锚循环
  let clearSolveCount = 0;
  let clearedOnce = false;
  const clearGradeSystems: string[] = [];
  const fxClear = await fixture(async (req) => {
    if (req.system.includes('独立求解原则')) {
      clearSolveCount += 1;
      return {
        questions: [
          { no: '1', kind: 'fill', maxScore: 5, stemLatex: `第${clearSolveCount}轮标准`, answerLatex: `ANS_${clearSolveCount}`, rubric: [] },
        ],
      };
    }
    clearGradeSystems.push(req.system);
    return {
      results: [{ question_no: '1', page: 1, pages: [1], verdict: 'correct', score: 5, max_score: 5, student_answer_latex: 'ANS_2', comment: 'ok' }],
    };
  });
  const origPub = fxClear.wf.deps.events.publish.bind(fxClear.wf.deps.events);
  fxClear.wf.deps.events.publish = async (ev) => {
    if (ev.type === 'batch_draft' && ev.status === 'ready' && !clearedOnce) {
      clearedOnce = true;
      const cur = (await fxClear.db.get('batches', 'b-clear-race'))!;
      await fxClear.db.put('batches', { ...cur, draftStandard: null });
    }
    await origPub(ev);
  };
  await fxClear.db.put('batches', { id: 'b-clear-race', ownerId: 'owner', title: '写后清空竞态', solveBeforeGrade: true, createdAt: fxClear.at });
  await fxClear.db.put('submissions', { id: 's-cr-1', batchId: 'b-clear-race', label: 'A', sourceFiles: [file], createdAt: fxClear.at, updatedAt: fxClear.at });
  await fxClear.wf.run({ type: 'grade_submission', id: 's-cr-1' });
  expect(clearSolveCount).toBe(2);
  expect(clearGradeSystems).toHaveLength(1);
  expect(clearGradeSystems[0]).toContain('ANS_2');

  // 3. pageCount === 0 内存渲染：17 页高清总计 136MB > 128MB、预览仅 17KB，必须自动释放高清图降级 preview 成功完成
  let memSolvePages = 0;
  const fxMem = await fixture(async (req) => {
    if (req.system.includes('独立求解原则')) {
      memSolvePages += req.pages.length;
      return {
        questions: [{ no: '1', kind: 'fill', maxScore: 5, stemLatex: '17页降级题', answerLatex: 'MEM_OK', rubric: [] }],
      };
    }
    return { results: [] };
  });
  const bigFull = 'F'.repeat(8_000_000);
  const tinyPrev = Buffer.from('p').toString('base64').padEnd(1000, 'A');
  vi.spyOn(fxMem.wf.deps.py, 'render').mockResolvedValue({
    page_count: 17,
    pages: Array.from({ length: 17 }, (_, i) => ({
      page: i + 1,
      width: 1000,
      height: 1400,
      rotation: 0,
      matrix: [1, 0, 0, 1, 0, 0] as [number, number, number, number, number, number],
      preview: tinyPrev,
      full: bigFull,
    })),
  });
  await fxMem.db.put('batches', {
    id: 'b-mem-down',
    ownerId: 'owner',
    title: '未缓存高清降级',
    highRes: true,
    solveBeforeGrade: true,
    draftStandard: {
      status: 'solving',
      sourceSubmissionId: 's-mem-0',
      solvingToken: 'tok-mem',
      solvingOwner: 'job',
      solvingStartedAt: fxMem.at,
      updatedAt: fxMem.at,
      questions: [],
    },
    createdAt: fxMem.at,
  });
  await fxMem.db.put('submissions', {
    id: 's-mem-0',
    batchId: 'b-mem-down',
    label: '17页卷',
    sourceFiles: [file],
    status: 'queued',
    pageCount: 0,
    createdAt: fxMem.at,
    updatedAt: fxMem.at,
  });
  await fxMem.wf.run({ type: 'solve_anchor', id: 'b-mem-down', submissionId: 's-mem-0', token: 'tok-mem' });
  expect(memSolvePages).toBeGreaterThanOrEqual(17);
  expect((await fxMem.db.get('batches', 'b-mem-down'))?.draftStandard?.status).toBe('ready');
});

it('PR #3D: routes heterogeneous recheckProviderId with graceful fallback, runs smart adversarial recheck with fault isolation & escalates disagreements, and clears recheck on regrade', async () => {
  // 1. modelFor(..., 'recheck') 优先级：有效 recheckProviderId > batch.providerId > owner.prefs.providerId，失效时平滑回退
  const dbRoute = new MemoryRepositories();
  const box = new SecretBox('bb'.repeat(32));
  const t0 = new Date().toISOString();
  await dbRoute.put('users', {
    id: 'u-r',
    username: 'u_r',
    role: 'teacher',
    passwordHash: 'h',
    prefs: { providerId: 'p-default', recheckProviderId: 'p-alt' },
    createdAt: t0,
  });
  for (const [pid, model] of [
    ['p-default', 'gpt-default'],
    ['p-batch', 'gpt-batch'],
    ['p-alt', 'claude-alt'],
  ] as const) {
    await dbRoute.put('providers', {
      id: pid,
      ownerId: 'u-r',
      name: pid,
      api: 'openai-completions',
      baseUrl: 'https://test.invalid/v1',
      model,
      thinking: 'off',
      embeddingModel: null,
      shared: false,
      inputCost: 1,
      outputCost: 2,
      encryptedKey: box.seal('k-' + pid, pid),
      createdAt: t0,
    });
  }
  expect((await modelFor(dbRoute, box, 'u-r', 'p-batch', 'recheck'))?.model).toBe('claude-alt');
  // 异构模型密文损坏（box.open 抛错）时平滑回退到 batch.providerId（绝不中断整卷复核）
  await dbRoute.put('providers', {
    ...(await dbRoute.get('providers', 'p-alt'))!,
    encryptedKey: 'corrupted-ciphertext',
  });
  expect((await modelFor(dbRoute, box, 'u-r', 'p-batch', 'recheck'))?.model).toBe('gpt-batch');
  await dbRoute.remove('providers', 'p-alt');
  expect((await modelFor(dbRoute, box, 'u-r', 'p-batch', 'recheck'))?.model).toBe('gpt-batch');
  await dbRoute.remove('providers', 'p-batch');
  expect((await modelFor(dbRoute, box, 'u-r', 'p-batch', 'recheck'))?.model).toBe('gpt-default');

  // 2. Workflow.grade() smart 挑刺复核：跳过低分选择题 1、对 8 分解答题 19 调异构模型挑刺发现分歧并自动升 needs_review，同时对 6 分题 20 模拟挑刺异常验证容错隔离
  const recheckedModels: string[] = [];
  const primaryAsk: AskModel = vi.fn<AskModel>(async (req) => {
    if (req.system.includes('第三方挑刺复核专家')) {
      throw new Error('should use heterogeneous recheck client');
    }
    req.onMeta?.({ model: 'gpt-primary', callId: 'call-primary-1', durationMs: 100, inputTokens: 200, outputTokens: 80, costUsd: 0.002 });
    return {
      results: [
        { question_no: '1', page: 1, pages: [1], verdict: 'correct', score: 3, max_score: 3, student_answer_latex: 'A', comment: '选对' },
        {
          question_no: '19',
          page: 1,
          pages: [1],
          verdict: 'correct',
          score: 8,
          max_score: 8,
          student_answer_latex: 'x=2',
          student_steps: ['2x=4', 'x=2'],
          step_scores: [
            { stepId: 'r-1', step: '移项', score: 3, maxScore: 3, note: '' },
            { stepId: 'r-2', step: '求解', score: 5, maxScore: 5, note: '' },
          ],
          comment: '主审误判满分',
        },
        {
          question_no: '20',
          page: 1,
          pages: [1],
          verdict: 'partial',
          score: 4,
          max_score: 6,
          student_answer_latex: 'y=1',
          student_steps: ['y=1'],
          comment: '主审给 4 分',
        },
      ],
    };
  });
  const recheckAsk: AskModel = vi.fn<AskModel>(async (req) => {
    recheckedModels.push('claude-recheck');
    if (req.system.includes('"questionNo":"20"')) {
      throw new Error('模拟单题复核上游抖动');
    }
    req.onMeta?.({ model: 'claude-recheck', callId: 'call-rc-19', durationMs: 60, inputTokens: 120, outputTokens: 50, costUsd: 0.003 });
    return {
      agreed: false,
      verdict: 'partial',
      score: 5,
      max_score: 8,
      step_scores: [
        { stepId: 'r-1', step: '移项', score: 3, maxScore: 3, note: '' },
        { stepId: 'r-2', step: '求解', score: 2, maxScore: 5, note: '漏讨论增根' },
      ],
      error_tag: 'case_miss',
      issues: ['主审漏看漏讨论增根，应扣 3 分'],
      comment: '挑刺复核建议 5 分',
    };
  });

  const fx = await fixture(primaryAsk);
  const wf3d = new Workflow({
    ...fx.wf.deps,
    resolveModel: async (_owner, _id, purpose) => ({
      provider: purpose === 'recheck' ? 'p-alt' : 'p-main',
      model: purpose === 'recheck' ? 'claude-recheck' : 'gpt-primary',
      api: 'openai-completions',
      baseUrl: 'https://test.invalid',
      key: 'unused',
      admin: false,
      inputCost: 1,
      outputCost: 2,
      embeddingModel: null,
    }),
    client: (cfg) => (cfg.model === 'claude-recheck' ? recheckAsk : primaryAsk),
  });
  await fx.db.put('papers', {
    id: 'p-3d',
    ownerId: 'owner',
    title: 'PR3D试卷',
    sourceFiles: [file],
    status: 'done',
    createdAt: fx.at,
    updatedAt: fx.at,
  });
  await fx.db.put('paperQuestions', {
    id: 'pq-1',
    paperId: 'p-3d',
    ownerId: 'owner',
    orderIndex: 0,
    no: '1',
    kind: 'choice',
    maxScore: 3,
    stemLatex: '选择题',
    answerLatex: 'A',
    rubric: [],
    createdAt: fx.at,
    updatedAt: fx.at,
  });
  await fx.db.put('paperQuestions', {
    id: 'pq-19',
    paperId: 'p-3d',
    ownerId: 'owner',
    orderIndex: 1,
    no: '19',
    kind: 'written',
    maxScore: 8,
    stemLatex: '解分式方程',
    answerLatex: '$x=2$',
    rubric: [
      { id: 'r-1', step: '移项', points: 3, rule: '' },
      { id: 'r-2', step: '求解', points: 5, rule: '' },
    ],
    createdAt: fx.at,
    updatedAt: fx.at,
  });
  await fx.db.put('paperQuestions', {
    id: 'pq-20',
    paperId: 'p-3d',
    ownerId: 'owner',
    orderIndex: 2,
    no: '20',
    kind: 'written',
    maxScore: 6,
    stemLatex: '求值',
    answerLatex: '$y=2$',
    rubric: [],
    createdAt: fx.at,
    updatedAt: fx.at,
  });
  await fx.db.put('batches', {
    id: 'b-3d',
    ownerId: 'owner',
    title: 'PR3D挑刺批次',
    paperId: 'p-3d',
    recheckMode: 'smart',
    createdAt: fx.at,
  });
  await fx.db.put('submissions', {
    id: 's-3d',
    batchId: 'b-3d',
    label: '学生A',
    sourceFiles: [file],
    createdAt: fx.at,
    updatedAt: fx.at,
  });

  await wf3d.run({ type: 'grade_submission', id: 's-3d' });
  const doneSub = (await fx.db.get('submissions', 's-3d'))!;
  expect(doneSub.status).toBe('done');
  expect(doneSub.needsReviewCount).toBe(1);
  expect(recheckedModels).toHaveLength(2);

  const rows = await fx.db.list('questionResults', { submissionId: 's-3d' });
  const r1 = rows.find((r) => r.questionNo === '1')!;
  const r19 = rows.find((r) => r.questionNo === '19')!;
  const r20 = rows.find((r) => r.questionNo === '20')!;
  expect(r1.recheck).toBeNull();
  expect(r1.status).toBe('ok');
  expect(r19.status).toBe('needs_review');
  expect(r19.recheck).toMatchObject({
    status: 'pending',
    agreed: false,
    model: 'claude-recheck',
    score: 5,
    issues: ['主审漏看漏讨论增根，应扣 3 分'],
  });
  expect(r19.aiMeta?.extraCalls?.some((c) => c.callId === 'call-rc-19')).toBe(true);
  expect(r20.status).toBe('ok');
  expect(r20.score).toBe(4);
  expect(r20.recheck).toBeNull();

  // 3. 单题重批（Workflow.regrade）写回新结果时自动清空过期 recheck
  await fx.db.put('questionResults', {
    ...r19,
    status: 'regrading',
    regradeOptions: { requestId: 'req-clear-rc' },
  });
  await wf3d.run({ type: 'regrade_question', id: r19.id, requestId: 'req-clear-rc' });
  expect((await fx.db.get('questionResults', r19.id))?.recheck).toBeNull();

  // 4. 复审回归：复核期间同满分标准答案被改写 -> 落盘丢弃过期 recheck，但保留已发生的复核 aiMeta.extraCalls 计费；且 2 页 9MB+9MB 触发 16MB 降级 preview 保持两页完整，若连 preview 亦超 20MB 则放弃该题复核绝不拿残页判一致
  const twoPageAsk: AskModel = vi.fn<AskModel>(async (req) => {
    if (req.system.includes('第三方挑刺复核专家')) {
      // 模拟复核期间教师把第 19 题标准答案改写（满分仍是 8）
      if (req.system.includes('"questionNo":"19"')) {
        const liveQ = (await fx2.db.get('paperQuestions', 'pq2-19'))!;
        await fx2.db.put('paperQuestions', { ...liveQ, answerLatex: '$x=999$' });
        req.onMeta?.({ model: 'rc-m', callId: 'call-rc-stale-billed', durationMs: 30, inputTokens: 90, outputTokens: 40, costUsd: 0.002 });
        return { agreed: true, verdict: 'correct', score: 8, max_score: 8, issues: [], comment: '一致' };
      }
      // 第 20 题应收到完整的 2 页（第 2 页降级为 preview）
      expect(req.pages.map((p) => p.page)).toEqual([1, 2]);
      req.onMeta?.({ model: 'rc-m', callId: 'call-rc-20', durationMs: 25, inputTokens: 60, outputTokens: 20, costUsd: 0.001 });
      return { agreed: true, verdict: 'correct', score: 6, max_score: 6, issues: [], comment: '两页完整复核一致' };
    }
    req.onMeta?.({ model: 'main-m', callId: 'call-main-2p', durationMs: 50, inputTokens: 100, outputTokens: 50, costUsd: 0.001 });
    return {
      results: [
        { question_no: '19', page: 1, pages: [1], verdict: 'correct', score: 8, max_score: 8, student_answer_latex: '2', comment: 'ok' },
        { question_no: '20', page: 1, pages: [1, 2], verdict: 'correct', score: 6, max_score: 6, student_answer_latex: '6', comment: 'ok' },
        { question_no: '21', page: 3, pages: [3, 4], verdict: 'correct', score: 6, max_score: 6, student_answer_latex: '7', comment: 'ok' },
      ],
    };
  });
  const fx2 = await fixture(twoPageAsk);
  const big9MB = Buffer.alloc(9_000_000, 0x41).toString('base64');
  const huge11MB = Buffer.alloc(11_000_000, 0x42).toString('base64');
  const tiny1KB = Buffer.alloc(1024, 0x43).toString('base64');
  vi.spyOn(fx2.wf.deps.py, 'render').mockResolvedValue({
    page_count: 4,
    pages: [
      { page: 1, width: 100, height: 100, rotation: 0, matrix: [1, 0, 0, 1, 0, 0], full: big9MB, preview: tiny1KB },
      { page: 2, width: 100, height: 100, rotation: 0, matrix: [1, 0, 0, 1, 0, 0], full: big9MB, preview: tiny1KB },
      { page: 3, width: 100, height: 100, rotation: 0, matrix: [1, 0, 0, 1, 0, 0], full: huge11MB, preview: huge11MB },
      { page: 4, width: 100, height: 100, rotation: 0, matrix: [1, 0, 0, 1, 0, 0], full: huge11MB, preview: huge11MB },
    ],
  });
  await fx2.db.put('papers', { id: 'p2-3d', ownerId: 'owner', title: 'P2', sourceFiles: [file], status: 'done', createdAt: fx2.at, updatedAt: fx2.at });
  await fx2.db.put('paperQuestions', { id: 'pq2-19', paperId: 'p2-3d', ownerId: 'owner', orderIndex: 0, no: '19', kind: 'written', maxScore: 8, stemLatex: 'T19', answerLatex: '$x=2$', rubric: [], createdAt: fx2.at, updatedAt: fx2.at });
  await fx2.db.put('paperQuestions', { id: 'pq2-20', paperId: 'p2-3d', ownerId: 'owner', orderIndex: 1, no: '20', kind: 'written', maxScore: 6, stemLatex: 'T20', answerLatex: '6', rubric: [], createdAt: fx2.at, updatedAt: fx2.at });
  await fx2.db.put('paperQuestions', { id: 'pq2-21', paperId: 'p2-3d', ownerId: 'owner', orderIndex: 2, no: '21', kind: 'written', maxScore: 6, stemLatex: 'T21', answerLatex: '7', rubric: [], createdAt: fx2.at, updatedAt: fx2.at });
  await fx2.db.put('batches', { id: 'b2-3d', ownerId: 'owner', title: 'B2', paperId: 'p2-3d', highRes: true, recheckMode: 'smart', createdAt: fx2.at });
  await fx2.db.put('submissions', { id: 's2-3d', batchId: 'b2-3d', label: 'S2', sourceFiles: [file], createdAt: fx2.at, updatedAt: fx2.at });
  await expect(fx2.wf.run({ type: 'grade_submission', id: 's2-3d' })).rejects.toThrow('评分标准在批改期间发生变化');
  expect(await fx2.db.get('submissions', 's2-3d')).toMatchObject({ status: 'failed' });
  expect(await fx2.db.list('questionResults', { submissionId: 's2-3d' })).toEqual([]);

  // 5. 最终复审回归：
  // (a) 1 页原卷主审报告 pages:[1,2]（含越界页）-> 保留不完整页标记并跳过复核，绝不拿单页出具「复核一致」；
  // (b) 复核返回 nested extraCalls 与 onMeta 后复核抛错，全部实际发生的用量均按 callId 记账不漏单
  const billedRecheckCalls: string[] = [];
  const edgeAsk: AskModel = vi.fn<AskModel>(async (req) => {
    if (req.system.includes('第三方挑刺复核专家')) {
      if (req.system.includes('"questionNo":"1"')) {
        billedRecheckCalls.push('q1-should-not-run');
        return { agreed: true, verdict: 'correct', score: 8, max_score: 8, issues: [], comment: 'ok' };
      }
      if (req.system.includes('"questionNo":"2"')) {
        const longPrefix = 'rc-long-prefix-' + 'a'.repeat(210);
        req.onMeta?.({
          model: 'rc-m',
          callId: longPrefix + '-1',
          durationMs: 20,
          inputTokens: 50,
          outputTokens: 20,
          costUsd: 0.001,
          extraCalls: [
            { callId: longPrefix + '-2', durationMs: 15, inputTokens: 30, outputTokens: 10, costUsd: 0.0005 },
          ],
        });
        return { agreed: true, verdict: 'correct', score: 8, max_score: 8, issues: [], comment: 'ok' };
      }
      // 第 3 题：先通过 onMeta 报告真实用量，再因输出非法抛错 -> 仍须把此次已消耗用量记入 extraCalls
      req.onMeta?.({ model: 'rc-m', callId: 'rc-q3-failed-billed', durationMs: 40, inputTokens: 70, outputTokens: 25, costUsd: 0.002 });
      throw new Error('复核模型输出格式校验失败');
    }
    req.onMeta?.({ model: 'main-m', callId: 'main-edge-1', durationMs: 50, inputTokens: 100, outputTokens: 40, costUsd: 0.001 });
    return {
      results: [
        { question_no: '1', page: 1, pages: [1, 2], verdict: 'correct', score: 8, max_score: 8, student_answer_latex: 'a', comment: '含越界页2' },
        { question_no: '2', page: 1, pages: [1], verdict: 'correct', score: 8, max_score: 8, student_answer_latex: 'b', comment: 'ok' },
        { question_no: '3', page: 1, pages: [1], verdict: 'correct', score: 8, max_score: 8, student_answer_latex: 'c', comment: 'ok' },
      ],
    };
  });
  const fxEdge = await fixture(edgeAsk);
  await fxEdge.db.put('batches', { id: 'b-edge-3d', ownerId: 'owner', title: '边界复核', recheckMode: 'smart', createdAt: fxEdge.at });
  await fxEdge.db.put('submissions', { id: 's-edge-3d', batchId: 'b-edge-3d', label: 'S', sourceFiles: [file], createdAt: fxEdge.at, updatedAt: fxEdge.at });
  await fxEdge.wf.run({ type: 'grade_submission', id: 's-edge-3d' });
  expect(billedRecheckCalls).toEqual([]);
  const edgeRows = await fxEdge.db.list('questionResults', { submissionId: 's-edge-3d' });
  const eq1 = edgeRows.find((r) => r.questionNo === '1')!;
  const eq2 = edgeRows.find((r) => r.questionNo === '2')!;
  const eq3 = edgeRows.find((r) => r.questionNo === '3')!;
  expect(eq1.recheck).toBeNull();
  expect(eq1.status).toBe('needs_review');
  expect(eq2.recheck?.status).toBe('agreed');
  // 两条超过 200 字符且仅末尾不同的长 callId 经防碰撞哈希归一化后均完整保留不互撞去重
  expect(eq2.aiMeta?.extraCalls).toHaveLength(2);
  expect(new Set(eq2.aiMeta?.extraCalls?.map((c) => c.callId)).size).toBe(2);
  expect(eq3.recheck).toBeNull();
  expect(eq3.aiMeta?.extraCalls?.map((c) => c.callId)).toEqual(
    expect.arrayContaining(['rc-q3-failed-billed']),
  );
});

it('rejects primary grades if a standard answer changes during grading even with recheck off', async () => {
  const fx = await fixture(async () => {
    const q = (await fx.db.get('paperQuestions', 'snapshot-q'))!;
    await fx.db.put('paperQuestions', { ...q, answerLatex: 'B' });
    return {
      results: [
        {
          question_no: '1',
          page: 1,
          score: 5,
          max_score: 5,
          verdict: 'correct',
          student_answer_latex: 'A',
          comment: '旧标准',
        },
      ],
    };
  });
  const { db, wf, at } = fx;
  await db.put('papers', {
    id: 'snapshot-p',
    ownerId: 'owner',
    title: '标准',
    sourceFiles: [file],
    status: 'done',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('paperQuestions', {
    id: 'snapshot-q',
    paperId: 'snapshot-p',
    ownerId: 'owner',
    no: '1',
    orderIndex: 0,
    maxScore: 5,
    stemLatex: '选择题',
    answerLatex: 'A',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('batches', { id: 'snapshot-b', ownerId: 'owner', title: '批', paperId: 'snapshot-p', createdAt: at });
  await db.put('submissions', {
    id: 'snapshot-s',
    batchId: 'snapshot-b',
    label: '卷',
    sourceFiles: [file],
    createdAt: at,
    updatedAt: at,
  });
  await expect(wf.run({ type: 'grade_submission', id: 'snapshot-s' })).rejects.toThrow('评分标准在批改期间发生变化');
  expect(await db.get('submissions', 'snapshot-s')).toMatchObject({ status: 'failed' });
  expect(await db.list('questionResults')).toEqual([]);
});

it('turns terminal interrupted work into retryable failures and preserves already completed submissions', async () => {
  const { db, wf, at } = await fixture(async () => ({}));
  await db.put('batches', { id: 'interrupted-b', ownerId: 'owner', title: 'B', createdAt: at });
  await db.put('submissions', {
    id: 'interrupted-s',
    batchId: 'interrupted-b',
    label: 'S',
    sourceFiles: [file],
    status: 'grading',
    createdAt: at,
    updatedAt: at,
  });
  const job = { type: 'grade_submission' as const, id: 'interrupted-s' };
  await wf.failInterruptedJob(job, 'job stalled more than allowable limit');
  expect(await db.get('submissions', job.id)).toMatchObject({
    status: 'failed',
    error: expect.stringContaining('请重试'),
  });
  const sub = (await db.get('submissions', job.id))!;
  await db.put('submissions', { ...sub, status: 'done', totalScore: 5 });
  await wf.failInterruptedJob(job, 'late failure event');
  expect(await db.get('submissions', job.id)).toMatchObject({ status: 'done', totalScore: 5 });
});

it.skipIf(!process.env.TEST_REDIS_URL)(
  'handles BullMQ terminal failures outside the workflow without leaving grading stuck',
  async () => {
    const url = new URL(process.env.TEST_REDIS_URL!);
    url.pathname = '/10';
    const { db, wf, at } = await fixture(async () => ({}));
    await db.put('batches', { id: 'terminal-b', ownerId: 'owner', title: 'B', createdAt: at });
    await db.put('submissions', {
      id: 'terminal-s',
      batchId: 'terminal-b',
      label: 'S',
      sourceFiles: [file],
      status: 'grading',
      createdAt: at,
      updatedAt: at,
    });
    vi.spyOn(wf, 'run').mockRejectedValue(new Error('terminal failure outside normal handler'));
    const dispatcher = new BullDispatcher(url.href),
      worker = bullWorker(url.href, wf);
    worker.on('error', () => {});
    try {
      await dispatcher.enqueue({ type: 'grade_submission', id: 'terminal-s' });
      await vi.waitFor(async () =>
        expect(await db.get('submissions', 'terminal-s')).toMatchObject({ status: 'failed' }),
      );
    } finally {
      await worker.close();
      await dispatcher.close();
    }
  },
);

it('fences a superseded grading attempt so its late result or error cannot overwrite the replacement', async () => {
  let rejectOld!: (reason: Error) => void;
  const old = new Promise<never>((_resolve, reject) => {
    rejectOld = reject;
  });
  let callCount = 0;
  const { db, wf, at } = await fixture(async () => {
    if (++callCount === 1) return old;
    return {
      results: [
        {
          question_no: '1',
          page: 1,
          pages: [1],
          verdict: 'correct',
          score: 5,
          max_score: 5,
          student_answer_latex: 'new',
          comment: 'replacement',
        },
      ],
    };
  });
  await db.put('batches', { id: 'fenced-b', ownerId: 'owner', title: 'B', createdAt: at });
  await db.put('submissions', {
    id: 'fenced-s',
    batchId: 'fenced-b',
    label: 'S',
    sourceFiles: [file],
    createdAt: at,
    updatedAt: at,
  });
  const first = wf.run({ type: 'grade_submission', id: 'fenced-s' });
  await vi.waitFor(() => expect(callCount).toBe(1));
  await wf.run({ type: 'grade_submission', id: 'fenced-s' });
  expect(await db.get('submissions', 'fenced-s')).toMatchObject({ status: 'done', totalScore: 5 });
  rejectOld(new Error('late error from superseded attempt'));
  await first;
  expect(await db.get('submissions', 'fenced-s')).toMatchObject({ status: 'done', totalScore: 5 });
  expect((await db.list('questionResults', { submissionId: 'fenced-s' }))[0].studentAnswerLatex).toBe('new');
});

it('keeps the replacement page set readable after the old renderer fails on its second file', async () => {
  const { wf, db, data, at } = await fixture(async () => ({
    results: [{ question_no: '1', page: 1, score: 5, max_score: 5, verdict: 'correct', comment: 'ok' }],
  }));
  await db.put('batches', { id: 'b', title: 'B', ownerId: 'owner', createdAt: at });
  await db.put('submissions', {
    id: 's',
    label: 'S',
    batchId: 'b',
    sourceFiles: [file, file],
    createdAt: at,
    updatedAt: at,
  });
  const render = vi.mocked(wf.deps.py.render);
  const page = await render(Buffer.alloc(1), file.mime);
  let rejectOld!: (reason: Error) => void;
  const interrupted = new Promise<never>((_, reject) => {
    rejectOld = reject;
  });
  render.mockClear().mockResolvedValueOnce(page).mockReturnValueOnce(interrupted);
  const job = { type: 'grade_submission' as const, id: 's' };
  const first = wf.run(job);
  await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(2));
  const oldSet = (await db.get('submissions', 's'))!.processingToken!;
  await wf.run(job);
  rejectOld(new Error('old render failed'));
  await first;
  const sub = (await db.get('submissions', 's'))!;
  expect(sub).toMatchObject({ status: 'done', pageCount: 2 });
  for (const resolution of ['preview', 'full'] as const) {
    expect(data.has(pageKey('submission', oldSet, 1, resolution))).toBe(false);
    for (const n of [1, 2]) expect(data.has(pageKey('submission', sub.renderedPageSetId!, n, resolution))).toBe(true);
  }
});

it('syncMistake preserves manually edited stem, analysis, and figures when unlinked to a paper question', async () => {
  const { db, at } = await fixture(async () => ({}));
  await db.put('batches', { id: 'b-m', title: 'B', ownerId: 'owner', createdAt: at });
  await db.put('submissions', {
    id: 's-m',
    label: 'S',
    batchId: 'b-m',
    sourceFiles: [file],
    createdAt: at,
    updatedAt: at,
  });
  const qr = await db.put('questionResults', {
    id: 'qr-m',
    submissionId: 's-m',
    questionNo: '3',
    orderIndex: 0,
    score: 2,
    maxScore: 5,
    verdict: 'partial',
    status: 'ok',
    studentAnswerLatex: 'x=2',
    comment: 'AI 新评语',
    wrongExcerptLatex: '旧摘录',
    updatedAt: at,
  });
  await db.put('mistakes', {
    id: 'm-m',
    ownerId: 'owner',
    questionResultId: qr.id,
    title: '第 3 题',
    stemLatex: '人工补全的清晰题干',
    studentWrongLatex: 'x=1',
    analysisLatex: '人工总结的解析',
    figureSvg: '<svg viewBox="0 0 10 10"><rect width="5" height="5"/></svg>',
    figureImageKey: 'mistakes/m-m/figure-1.jpg',
    figureMode: 'image',
    createdAt: at,
    updatedAt: at,
  });

  const saved = await syncMistake(db, 'owner', qr);
  expect(saved).toMatchObject({
    stemLatex: '人工补全的清晰题干',
    studentWrongLatex: 'x=2',
    analysisLatex: '人工总结的解析',
    figureSvg: '<svg viewBox="0 0 10 10"><rect width="5" height="5"/></svg>',
    figureImageKey: 'mistakes/m-m/figure-1.jpg',
    figureMode: 'image',
  });
});

it('Issue #3: persists sanitized TLS transport error details with cause chain and preserves PR #12 run isolation', async () => {
  const rawCause = Object.assign(
    new Error('Client network socket disconnected before secure TLS connection was established'),
    { code: 'ECONNRESET' },
  );
  const { wf, db, at } = await fixture(async () => {
    throw new TypeError(
      'fetch failed https://gw.test/v1?api_key=leak999 Authorization: Bearer sk-live-secret123',
      { cause: rawCause },
    );
  });
  await db.put('batches', { id: 'b-tls', title: 'TLS 诊断测试', ownerId: 'owner', createdAt: at });
  await db.put('submissions', {
    id: 's-tls',
    label: '王五',
    batchId: 'b-tls',
    gradingRunId: '00000000-0000-4000-8000-000000000001',
    sourceFiles: [file],
    createdAt: at,
    updatedAt: at,
  });

  await expect(
    wf.run({
      type: 'grade_submission',
      id: 's-tls',
      runId: '00000000-0000-4000-8000-000000000001',
    }),
  ).rejects.toThrow();

  const failedSub = (await db.get('submissions', 's-tls'))!;
  expect(failedSub.status).toBe('failed');
  expect(failedSub.error).toContain(
    'Client network socket disconnected before secure TLS connection was established',
  );
  expect(failedSub.error).not.toContain('leak999');
  expect(failedSub.error).not.toContain('sk-live-secret123');
  expect(failedSub.error).toContain('[REDACTED]');

  // 确认 stale runId 的中断回写不会覆盖新一轮已切换 gradingRunId 的答卷（PR #12 隔离）
  await db.put('submissions', {
    ...failedSub,
    status: 'queued',
    gradingRunId: '00000000-0000-4000-8000-000000000002',
    error: null,
  });
  await wf.failInterruptedJob(
    {
      type: 'grade_submission',
      id: 's-tls',
      runId: '00000000-0000-4000-8000-000000000001',
    },
    'old worker crashed with Bearer sk-stale-secret',
  );
  expect((await db.get('submissions', 's-tls'))?.status).toBe('queued');

  // 当前有效 runId 的中断回写同样严格脱敏
  await wf.failInterruptedJob(
    {
      type: 'grade_submission',
      id: 's-tls',
      runId: '00000000-0000-4000-8000-000000000002',
    },
    'worker interrupted with Bearer sk-interrupted-secret',
  );
  const interrupted = (await db.get('submissions', 's-tls'))!;
  expect(interrupted.status).toBe('failed');
  expect(interrupted.error).not.toContain('sk-interrupted-secret');
  expect(interrupted.error).toContain('[REDACTED]');
});

it('transitions linked assignmentSubmission from grading to graded when grading completes and isolates student mistakes', async () => {
  const { wf, db, at } = await fixture(async () => ({
    results: [
      {
        question_no: '1',
        page: 1,
        verdict: 'wrong',
        score: 0,
        max_score: 5,
        needs_review: false,
        student_answer_latex: 'x=9',
        comment: '计算有误',
        wrong_excerpt_latex: '解方程 $x+1=2$',
      },
    ],
  }));

  await db.put('users', {
    id: 'student-1',
    username: 'student_1',
    role: 'student',
    passwordHash: 'h',
    prefs: {},
    createdAt: at,
  });
  const cls = await db.put('classes', {
    id: 'cls-wf',
    ownerId: 'owner',
    name: '高一（1）班',
    code: '654321',
    createdAt: at,
  });
  await db.put('batches', {
    id: 'b-asgn',
    title: '班级作业一',
    ownerId: 'owner',
    classId: cls.id,
    createdAt: at,
  });
  await db.put('assignments', {
    id: 'asgn-wf',
    ownerId: 'owner',
    classId: cls.id,
    batchId: 'b-asgn',
    title: '班级作业一',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('submissions', {
    id: 'sub-asgn',
    batchId: 'b-asgn',
    studentId: 'student-1',
    label: 'student_1',
    sourceFiles: [file],
    status: 'queued',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('assignmentSubmissions', {
    id: 'as-wf',
    assignmentId: 'asgn-wf',
    studentId: 'student-1',
    submissionId: 'sub-asgn',
    files: [file],
    revision: 1,
    state: 'grading',
    submittedAt: at,
    updatedAt: at,
  });

  await wf.run({ type: 'grade_submission', id: 'sub-asgn' });

  expect((await db.get('submissions', 'sub-asgn'))?.status).toBe('done');
  expect((await db.get('assignmentSubmissions', 'as-wf'))?.state).toBe('graded');

  const [qr] = await db.list('questionResults', { submissionId: 'sub-asgn' });
  expect(qr).toBeDefined();
  const teacherMistakes = await db.list('mistakes', { ownerId: 'owner', questionResultId: qr.id });
  expect(teacherMistakes).toHaveLength(1);

  // Add a student personal mistake on the exact same questionResultId with favorite & correction
  const studentMistake = await db.put('mistakes', {
    id: 'm-stu-1',
    ownerId: 'student-1',
    questionResultId: qr.id,
    title: '第 1 题',
    stemLatex: '解方程 $x+1=2$',
    studentWrongLatex: 'x=9',
    favorite: true,
    corrections: [{ createdAt: at, answer: 'x=1', note: '移项变号' }],
    createdAt: at,
    updatedAt: at,
  });

  // Teacher syncMistake marking verdict=correct must ONLY delete teacher's mistake, never student's
  await syncMistake(db, 'owner', { ...qr, verdict: 'correct', score: 5 });
  expect(await db.list('mistakes', { ownerId: 'owner', questionResultId: qr.id })).toHaveLength(0);
  const survivingStudentMistake = await db.get('mistakes', studentMistake.id);
  expect(survivingStudentMistake).toMatchObject({
    id: studentMistake.id,
    ownerId: 'student-1',
    favorite: true,
    corrections: [{ createdAt: at, answer: 'x=1', note: '移项变号' }],
  });
});

it('keeps assignmentSubmission in grading state when grading fails so teacher can retry without duplicates', async () => {
  const { wf, db, at } = await fixture(async () => {
    throw new Error('upstream boom');
  });
  await db.put('users', {
    id: 'student-fail',
    username: 'student_fail',
    role: 'student',
    passwordHash: 'h',
    prefs: {},
    createdAt: at,
  });
  const cls = await db.put('classes', {
    id: 'cls-fail',
    ownerId: 'owner',
    name: '高一（2）班',
    code: '112233',
    createdAt: at,
  });
  await db.put('batches', {
    id: 'b-fail',
    title: '失败重批作业',
    ownerId: 'owner',
    classId: cls.id,
    createdAt: at,
  });
  await db.put('assignments', {
    id: 'asgn-fail',
    ownerId: 'owner',
    classId: cls.id,
    batchId: 'b-fail',
    title: '失败重批作业',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('submissions', {
    id: 'sub-fail',
    batchId: 'b-fail',
    studentId: 'student-fail',
    label: 'student_fail',
    sourceFiles: [file],
    status: 'queued',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('assignmentSubmissions', {
    id: 'as-fail',
    assignmentId: 'asgn-fail',
    studentId: 'student-fail',
    submissionId: 'sub-fail',
    files: [file],
    revision: 1,
    state: 'grading',
    submittedAt: at,
    updatedAt: at,
  });

  await expect(wf.run({ type: 'grade_submission', id: 'sub-fail' })).rejects.toThrow();
  expect((await db.get('submissions', 'sub-fail'))?.status).toBe('failed');
  expect((await db.get('assignmentSubmissions', 'as-fail'))?.state).toBe('grading');
});

it('auto-indexes extracted paper questions locally by default and isolates external embedding failures from paper done state', async () => {
  const db = new MemoryRepositories();
  const at = now();
  const data = new Map<string, Buffer>([['original', Buffer.alloc(8)]]);
  const py = new PyToolsClient('http://unused');
  vi.spyOn(py, 'render').mockResolvedValue({
    page_count: 1,
    pages: [
      {
        page: 1,
        width: 5,
        height: 5,
        rotation: 0,
        matrix: [1, 0, 0, 1, 0, 0],
        preview: 'aW1n',
        full: 'aW1n',
      },
    ],
  });
  vi.spyOn(py, 'localEmbed').mockRejectedValue(new Error('py-tools local embed offline'));

  const ask: AskModel = vi.fn(async () => ({
    questions: [{ no: '1', stemLatex: '解方程 $x^2 - 9 = 0$' }],
  }));

  // 1. 默认 auto 且未配置外部向量模型：试卷提取后自动静默写入本地 1536 维向量
  const localWf = new Workflow({
    db,
    py,
    storage: {
      get: async (k) => data.get(k)!,
      put: async (k, v) => {
        data.set(k, Buffer.from(v));
      },
      delete: async (k) => {
        data.delete(k);
      },
    },
    events: new LocalEvents(),
    resolveModel: async () => ({
      provider: 'test',
      api: 'openai-completions',
      model: 'fixture',
      key: '',
      admin: false,
      baseUrl: 'https://fixture.invalid',
      embeddingModel: null,
      inputCost: 0,
      outputCost: 0,
    }),
    client: () => ask,
  });

  await db.put('users', {
    id: 'owner-local',
    username: 'owner_local',
    role: 'teacher',
    passwordHash: '',
    prefs: { embeddingMode: 'auto' },
    createdAt: at,
  });
  await db.put('papers', {
    id: 'p-local-auto',
    ownerId: 'owner-local',
    title: '本地静默索引测试卷',
    sourceFiles: [file],
    answerFiles: [],
    createdAt: at,
    updatedAt: at,
  });

  await localWf.run({ type: 'extract_paper', id: 'p-local-auto' });
  expect((await db.get('papers', 'p-local-auto'))?.status).toBe('done');
  const [localQ] = await db.list('paperQuestions', { paperId: 'p-local-auto' });
  expect(localQ.embedding).toHaveLength(1536);
  expect(localQ.embeddingSpace).toBe('local-sha256-1536');

  // 2. 用户显式配置了失效的外部 Embedding 通道：异常彻底隔离，试卷仍为 done
  const brokenExtWf = new Workflow({
    db,
    py,
    storage: {
      get: async (k) => data.get(k)!,
      put: async (k, v) => {
        data.set(k, Buffer.from(v));
      },
      delete: async (k) => {
        data.delete(k);
      },
    },
    events: new LocalEvents(),
    resolveModel: async () => ({
      provider: 'broken-ext',
      api: 'openai-completions',
      model: 'fixture',
      key: '',
      admin: false,
      baseUrl: 'https://fixture.invalid',
      embeddingModel: 'BAAI/bge-m3',
      inputCost: 0,
      outputCost: 0,
    }),
    client: () => ask,
    embed: async () => {
      throw new Error('external embedding service down');
    },
  });
  await db.put('users', {
    id: 'owner-ext-down',
    username: 'owner_ext_down',
    role: 'teacher',
    passwordHash: '',
    prefs: { embeddingMode: 'provider' },
    createdAt: at,
  });
  await db.put('papers', {
    id: 'p-ext-down',
    ownerId: 'owner-ext-down',
    title: '外部向量故障容错测试卷',
    sourceFiles: [file],
    answerFiles: [],
    createdAt: at,
    updatedAt: at,
  });

  await brokenExtWf.run({ type: 'extract_paper', id: 'p-ext-down' });
  expect((await db.get('papers', 'p-ext-down'))?.status).toBe('done');
  const [extQ] = await db.list('paperQuestions', { paperId: 'p-ext-down' });
  expect(extQ.embedding).toBeNull();
});

it('auto-populates local 1536-dim embedding on synced mistakes when using local mode', async () => {
  const db = new MemoryRepositories();
  const at = now();
  await db.put('users', {
    id: 'owner-m',
    username: 'owner_m',
    role: 'teacher',
    passwordHash: '',
    prefs: { embeddingMode: 'auto' },
    createdAt: at,
  });
  await db.put('batches', { id: 'b-m1', ownerId: 'owner-m', title: 'B', createdAt: at });
  await db.put('submissions', {
    id: 'sub-m1',
    batchId: 'b-m1',
    label: 'S',
    sourceFiles: [file],
    createdAt: at,
    updatedAt: at,
  });
  const qr = await db.put('questionResults', {
    id: 'qr-m1',
    submissionId: 'sub-m1',
    paperQuestionId: null,
    orderIndex: 0,
    questionNo: '3',
    page: 1,
    pages: [1],
    anchorY: 120,
    verdict: 'wrong',
    score: 0,
    maxScore: 5,
    status: 'ok',
    studentAnswerLatex: '$x = 1$',
    studentSteps: [],
    stepScores: [],
    stepScoresOverridden: false,
    errorTag: 'calculation',
    comment: '符号错误',
    wrongExcerptLatex: '解方程 $2x + 4 = 0$',
    teacherOverridden: false,
    aiMeta: null,
    recheck: null,
    updatedAt: at,
  });
  const saved = await syncMistake(db, 'owner-m', qr);
  expect(saved?.embedding).toHaveLength(1536);
  expect(saved?.embeddingSpace).toBe('local-sha256-1536');
});

it('Token/Vision Guardrails: non-highRes recheck & regrade prefer preview for non-anchor/refs, propagate cachedInputTokens, and report extract/solve onAiUsage', async () => {
  const previewBuf = Buffer.from('prev-1600-img');
  const fullBuf = Buffer.from('full-2400-img');
  const previewB64 = previewBuf.toString('base64');
  const fullB64 = fullBuf.toString('base64');

  const recheckPagesSeen: Array<{ page: number; data: string }> = [];
  const regradePagesSeen: Array<{ page: number; data: string }> = [];
  const regradeRefsSeen: Array<{ page: number; data: string }> = [];
  const aiUsageEvents: Array<{ ownerId: string; source: string; cachedInputTokens?: number }> = [];

  const ask: AskModel = vi.fn<AskModel>(async (req) => {
    if (req.system.includes('第三方挑刺复核专家')) {
      recheckPagesSeen.push(...req.pages);
      // 验证 crop_and_zoom 工具（tools.readPage）仍指向 2400px full
      expect(await req.tools!.readPage(2)).toEqual(fullBuf);
      req.onMeta?.({
        model: 'rc-m',
        callId: 'rc-cached-1',
        durationMs: 30,
        inputTokens: 5000,
        cachedInputTokens: 4000,
        outputTokens: 80,
        costUsd: 0.005,
      });
      return { agreed: true, verdict: 'correct', score: 8, max_score: 8, issues: [], comment: 'ok' };
    }
    if (req.system.includes('只重批第 1 题')) {
      regradePagesSeen.push(...req.pages);
      regradeRefsSeen.push(...req.references);
      return {
        results: [
          { question_no: '1', page: 2, pages: [2], verdict: 'correct', score: 8, max_score: 8, student_answer_latex: 'ok', comment: 'ok' },
        ],
      };
    }
    if (req.system.includes('独立求解原则')) {
      req.onMeta?.({ model: 'solve-m', callId: 'solve-u1', durationMs: 20, inputTokens: 800, cachedInputTokens: 500, outputTokens: 100 });
      return { questions: [{ no: '1', kind: 'written', maxScore: 8, stemLatex: 'S', answerLatex: 'A', analysisLatex: 'B', rubric: [] }] };
    }
    if (req.system.includes('高保真逐题转录原卷')) {
      req.onMeta?.({ model: 'paper-m', callId: 'paper-u1', durationMs: 25, inputTokens: 900, cachedInputTokens: 600, outputTokens: 120 });
      return { questions: [{ no: '1', stemLatex: '$x+1=2$' }] };
    }
    req.onMeta?.({ model: 'main-m', callId: 'main-1', durationMs: 40, inputTokens: 1000, cachedInputTokens: 700, outputTokens: 50 });
    return {
      results: [
        { question_no: '1', page: 2, pages: [2], verdict: 'correct', score: 8, max_score: 8, student_answer_latex: 'x=1', comment: 'ok' },
      ],
    };
  });

  const fx = await fixture(ask);
  fx.wf.deps.onAiUsage = (ownerId, meta, source) => {
    aiUsageEvents.push({ ownerId, source, cachedInputTokens: meta.cachedInputTokens });
  };
  vi.spyOn(fx.wf.deps.py, 'render').mockResolvedValue({
    page_count: 3,
    pages: [
      { page: 1, width: 1600, height: 2400, rotation: 0, matrix: [1, 0, 0, 1, 0, 0], full: fullB64, preview: previewB64 },
      { page: 2, width: 1600, height: 2400, rotation: 0, matrix: [1, 0, 0, 1, 0, 0], full: fullB64, preview: previewB64 },
      { page: 3, width: 1600, height: 2400, rotation: 0, matrix: [1, 0, 0, 1, 0, 0], full: fullB64, preview: previewB64 },
    ],
  });

  // 1. 非 highRes 批次：smart 复核直接读 preview，且 extraCalls 透传 cachedInputTokens
  const refFile = { key: 'ref-k', name: 'ref.pdf', mime: 'application/pdf' as const, bytes: 20 };
  fx.data.set('ref-k', Buffer.from('ref'));
  await fx.db.put('batches', {
    id: 'b-lowres-guard',
    ownerId: 'owner',
    title: '非高清智能复核',
    highRes: false,
    recheckMode: 'smart',
    referenceFiles: [refFile],
    createdAt: fx.at,
  });
  await fx.db.put('submissions', {
    id: 's-lowres-guard',
    batchId: 'b-lowres-guard',
    label: 'S',
    sourceFiles: [file],
    createdAt: fx.at,
    updatedAt: fx.at,
  });
  await fx.wf.run({ type: 'grade_submission', id: 's-lowres-guard' });
  expect(recheckPagesSeen).toEqual([{ page: 2, data: previewB64 }]);
  const [qr] = await fx.db.list('questionResults', { submissionId: 's-lowres-guard' });
  expect(qr.aiMeta?.extraCalls?.[0]).toMatchObject({ callId: 'rc-cached-1', cachedInputTokens: 4000 });

  // 2. 非 highRes 批次单题重批：主锚点页 2 读 full，邻页 1、3 与 references 均读 preview
  await fx.db.put('questionResults', { ...qr, status: 'regrading', regradeOptions: null });
  await fx.wf.run({ type: 'regrade_question', id: qr.id });
  expect(regradePagesSeen).toEqual([
    { page: 1, data: previewB64 },
    { page: 2, data: fullB64 },
    { page: 3, data: previewB64 },
  ]);
  expect(regradeRefsSeen.length).toBe(3);
  expect(regradeRefsSeen.every((r) => r.data === previewB64)).toBe(true);

  // 3. extract_paper 与 solve_anchor 均向 onAiUsage 上报清理后的 aiMeta
  await fx.db.put('papers', { id: 'p-usage', ownerId: 'owner', title: 'P', sourceFiles: [file], createdAt: fx.at, updatedAt: fx.at });
  await fx.wf.run({ type: 'extract_paper', id: 'p-usage' });
  await fx.db.put('batches', {
    id: 'b-solve-usage',
    ownerId: 'owner',
    title: 'Solve',
    solveBeforeGrade: true,
    createdAt: fx.at,
  });
  await fx.db.put('submissions', { id: 's-solve-usage', batchId: 'b-solve-usage', label: 'S', sourceFiles: [file], createdAt: fx.at, updatedAt: fx.at });
  await fx.wf.run({ type: 'grade_submission', id: 's-solve-usage' });
  expect(aiUsageEvents).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ownerId: 'owner', source: 'extract_paper', cachedInputTokens: 600 }),
      expect.objectContaining({ ownerId: 'owner', source: 'solve_anchor', cachedInputTokens: 500 }),
    ]),
  );
});

function buildTestPng(width: number, height: number): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * rowLen + 1 + x * 3;
      raw[i] = (x + 40) & 0xff;
      raw[i + 1] = (y + 80) & 0xff;
      raw[i + 2] = 200;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

it('crops free-grading figures into mistakes, persists answerSheetWarning, extracts paper figures & auto-rebinds linked batches, and supports promoteBatchPaper extractWithAi & draft modes', async () => {
  const realPng = buildTestPng(320, 320);
  const realPngB64 = realPng.toString('base64');

  let mode: 'free_grade' | 'bound_grade' | 'extract' = 'free_grade';
  const ask = vi.fn<AskModel>(async () => {
    if (mode === 'free_grade') {
      return {
        answer_sheet_without_stems: true,
        answer_sheet_notice: '检测到纯答题卡，缺少原题题干与图形条件',
        results: [
          {
            question_no: '14',
            page: 1,
            verdict: 'wrong',
            score: 0,
            max_score: 5,
            needs_review: false,
            student_answer_latex: 'x=1',
            comment: '符号错误',
            wrong_excerpt_latex: '如图，求 $\\triangle ABC$ 面积',
            figure_bbox: [100, 120, 700, 680],
            figure_page: 1,
          },
        ],
      };
    }
    if (mode === 'bound_grade') {
      return {
        results: [
          {
            question_no: '14',
            page: 1,
            verdict: 'wrong',
            score: 0,
            max_score: 5,
            needs_review: false,
            student_answer_latex: 'x=2',
            comment: '计算有误',
          },
        ],
      };
    }
    return {
      questions: [
        {
          no: '14',
          kind: 'written',
          maxScore: 5,
          stemLatex: '【正式高保真题干】如图，在 $\\triangle ABC$ 中，$AB=5, AC=12, \\angle A=90^\\circ$，求面积。',
          optionsJson: [],
          answerLatex: '$30$',
          analysisLatex: '直角三角形面积为 $\\frac{1}{2} \\times 5 \\times 12 = 30$。',
          figureSvg: '<svg viewBox="0 0 100 100"><polygon points="10,90 90,90 10,10" fill="none" stroke="black"/></svg>',
          figureTikz: null,
          figureCaption: '图 14',
          knowledgePoints: ['勾股定理'],
          rubric: [],
          figure_bbox: [150, 150, 750, 750],
          figure_page: 1,
        },
      ],
    };
  });

  const fx = await fixture(ask);
  fx.data.set('original', realPng);
  vi.spyOn(fx.wf.deps.py, 'render').mockResolvedValue({
    page_count: 1,
    pages: [
      {
        page: 1,
        width: 320,
        height: 320,
        rotation: 0,
        matrix: [1, 0, 0, 1, 0, 0],
        preview: realPngB64,
        full: realPngB64,
      },
    ],
  });

  // 1. 自由批改：自动裁剪高清原图落盘 mistake.figureImageKey，并持久化 answerSheetWarning
  await fx.db.put('batches', { id: 'b-free', ownerId: 'owner', title: '高二周测', createdAt: fx.at });
  await fx.db.put('submissions', {
    id: 's-free',
    batchId: 'b-free',
    label: '张三',
    sourceFiles: [file],
    createdAt: fx.at,
    updatedAt: fx.at,
  });
  await fx.wf.run({ type: 'grade_submission', id: 's-free' });

  const gradedSub = (await fx.db.get('submissions', 's-free'))!;
  expect(gradedSub.answerSheetWarning).toContain('纯答题卡');
  const [freeMistake] = await fx.db.list('mistakes', { ownerId: 'owner' });
  expect(freeMistake.figureImageKey).toMatch(/^mistakes\/cropped\/s-free-14-/);
  expect(freeMistake.figureMode).toBe('image');
  expect(fx.data.has(freeMistake.figureImageKey!)).toBe(true);
  const oldFreeCropKey = freeMistake.figureImageKey!;

  // 2. promoteBatchPaper(extractWithAi: true) + overrideSourceFiles 创建 queued 试卷并绑定批次
  const promoted = await promoteBatchPaper(
    fx.db,
    fx.wf.deps.storage,
    (await fx.db.get('batches', 'b-free'))!,
    undefined,
    '高二周测 · 正式原卷',
    '数学',
    false,
    {
      extractWithAi: true,
      sourceKind: 'library',
      overrideSourceFiles: [{ data: realPng, mime: 'image/png', name: 'blank.png' }],
    },
  );
  expect(promoted.paper.status).toBe('queued');
  expect(promoted.paper.sourceKind).toBe('library');
  expect(promoted.batch.paperId).toBe(promoted.paper.id);

  // 3. 运行 extract_paper：裁剪 paperQuestion.figureImageKey 并自动回绑升级关联批次的答卷与错题（清除纯答题卡警告）
  mode = 'extract';
  await fx.wf.run({ type: 'extract_paper', id: promoted.paper.id });

  const [pq] = await fx.db.list('paperQuestions', { paperId: promoted.paper.id });
  expect(pq.figureImageKey).toMatch(new RegExp(`^papers/${promoted.paper.id}/figures/14-`));
  expect(pq.figureMode).toBe('auto');
  expect(fx.data.has(pq.figureImageKey!)).toBe(true);

  const upgradedSub = (await fx.db.get('submissions', 's-free'))!;
  expect(upgradedSub.answerSheetWarning).toBeNull();
  const [upgradedMistake] = await fx.db.list('mistakes', { ownerId: 'owner' });
  expect(upgradedMistake.paperQuestionId).toBe(pq.id);
  expect(upgradedMistake.stemLatex).toContain('【正式高保真题干】');
  expect(upgradedMistake.figureImageKey).toBe(pq.figureImageKey);
  expect(upgradedMistake.figureSvg).toContain('<svg');
  // 旧的自由批改裁图应已被回收
  expect(fx.data.has(oldFreeCropKey)).toBe(false);

  // 4. 绑卷批改 SSOT：新答卷错题直接继承 paperQuestion.figureImageKey，不重复裁图
  mode = 'bound_grade';
  await fx.db.put('submissions', {
    id: 's-bound-2',
    batchId: 'b-free',
    label: '李四',
    sourceFiles: [file],
    createdAt: fx.at,
    updatedAt: fx.at,
  });
  await fx.wf.run({ type: 'grade_submission', id: 's-bound-2' });
  const allMistakes = await fx.db.list('mistakes', { ownerId: 'owner' });
  expect(allMistakes).toHaveLength(2);
  expect(allMistakes.every((m) => m.figureImageKey === pq.figureImageKey)).toBe(true);
  expect(allMistakes.every((m) => m.questionId === pq.questionId)).toBe(true);

  // 5. promoteBatchPaper(extractWithAi: false, sourceKind: 'draft') 秒级存为待入库草稿卷
  mode = 'free_grade';
  await fx.db.put('batches', { id: 'b-draft', ownerId: 'owner', title: '小测草稿', createdAt: fx.at });
  await fx.db.put('submissions', {
    id: 's-draft',
    batchId: 'b-draft',
    label: '王五',
    sourceFiles: [file],
    createdAt: fx.at,
    updatedAt: fx.at,
  });
  await fx.wf.run({ type: 'grade_submission', id: 's-draft' });
  const draftPromoted = await promoteBatchPaper(
    fx.db,
    fx.wf.deps.storage,
    (await fx.db.get('batches', 'b-draft'))!,
    's-draft',
    '小测待入库草稿卷',
    '数学',
    false,
    { extractWithAi: false, sourceKind: 'draft' },
  );
  expect(draftPromoted.paper.status).toBe('done');
  expect(draftPromoted.paper.sourceKind).toBe('draft');
  expect(draftPromoted.questionCount).toBe(1);
});

it('PR-1 P0#6: modelFor chains past deleted auxiliary providers and auto-falls back to admin shared providers for students', async () => {
  const db = new MemoryRepositories();
  const box = new SecretBox('a'.repeat(64));
  const t1 = '2026-04-01T00:00:00.000Z';
  const t2 = '2026-04-02T00:00:00.000Z';
  const t3 = '2026-04-03T00:00:00.000Z';

  await db.put('users', {
    id: 'admin-1',
    username: 'admin1',
    role: 'admin',
    passwordHash: 'h',
    prefs: {},
    createdAt: t1,
  });
  await db.put('users', {
    id: 'teacher-1',
    username: 'teacher1',
    role: 'teacher',
    passwordHash: 'h',
    prefs: {
      providerId: 'p-teacher-main',
      helperProviderId: 'p-deleted-helper',
      paperProviderId: 'p-deleted-paper',
      embeddingProviderId: 'p-deleted-embed',
    },
    createdAt: t1,
  });
  await db.put('users', {
    id: 'student-1',
    username: 'stu1',
    role: 'student',
    passwordHash: 'h',
    prefs: {},
    createdAt: t1,
  });

  await db.put('providers', {
    id: 'p-teacher-main',
    ownerId: 'teacher-1',
    name: 'Teacher Main',
    api: 'openai-completions',
    baseUrl: 'https://api.example.com/v1',
    model: 'gpt-4o',
    embeddingModel: null,
    inputCost: 0,
    outputCost: 0,
    encryptedKey: box.seal('k-main', 'p-teacher-main'),
    shared: false,
    createdAt: t1,
  });
  await db.put('providers', {
    id: 'p-teacher-shared',
    ownerId: 'teacher-1',
    name: 'Teacher Shared',
    api: 'openai-completions',
    baseUrl: 'https://api.example.com/v1',
    model: 'teacher-shared-model',
    embeddingModel: null,
    inputCost: 0,
    outputCost: 0,
    encryptedKey: box.seal('k-ts', 'p-teacher-shared'),
    shared: true,
    createdAt: t3,
  });
  await db.put('providers', {
    id: 'p-admin-old',
    ownerId: 'admin-1',
    name: 'Admin Old',
    api: 'openai-completions',
    baseUrl: 'https://api.example.com/v1',
    model: 'admin-old-model',
    embeddingModel: null,
    inputCost: 0,
    outputCost: 0,
    encryptedKey: box.seal('k-ao', 'p-admin-old'),
    shared: true,
    createdAt: t1,
  });
  await db.put('providers', {
    id: 'p-admin-new',
    ownerId: 'admin-1',
    name: 'Admin New',
    api: 'openai-completions',
    baseUrl: 'https://api.example.com/v1',
    model: 'admin-new-model',
    embeddingModel: null,
    inputCost: 0,
    outputCost: 0,
    encryptedKey: box.seal('k-an', 'p-admin-new'),
    shared: true,
    createdAt: t2,
  });

  // 1. 删除辅助/提卷/向量引擎后平滑链式回退到默认主引擎，绝不触发 409 死锁
  expect((await modelFor(db, box, 'teacher-1', null, 'helper'))?.model).toBe('gpt-4o');
  expect((await modelFor(db, box, 'teacher-1', null, 'paper'))?.model).toBe('gpt-4o');
  expect((await modelFor(db, box, 'teacher-1', null, 'embedding'))?.model).toBe('gpt-4o');
  expect((await modelFor(db, box, 'teacher-1', 'p-deleted-explicit', 'grade'))?.model).toBe('gpt-4o');

  // 2. 学生端未配置个人引擎时，自动回退至有效全校 shared: true 共享引擎（优先管理员创建的最新共享引擎）
  const stuCfg = await modelFor(db, box, 'student-1', null, 'grade');
  expect(stuCfg?.model).toBe('admin-new-model');
  expect(stuCfg?.provider).toBe('p-admin-new');
  expect(stuCfg?.admin).toBe(true);

  // 3. 新教师与管理员未写 prefs.providerId（prefs: {}）时，各用途默认自动回退全校 shared: true 共享引擎；仅显式 fallbackShared: false 时禁止回退
  await db.put('users', {
    id: 'teacher-empty',
    username: 't_empty',
    role: 'teacher',
    passwordHash: 'h',
    prefs: {},
    createdAt: t1,
  });
  for (const purpose of ['grade', 'paper', 'helper', 'embedding', 'recheck'] as const) {
    const teacherFallback = await modelFor(db, box, 'teacher-empty', null, purpose);
    expect(teacherFallback?.model).toBe('admin-new-model');
    expect(teacherFallback?.provider).toBe('p-admin-new');
  }
  expect((await modelFor(db, box, 'admin-1', null, 'paper'))?.model).toBe('admin-new-model');
  expect(
    await modelFor(db, box, 'teacher-empty', null, 'grade', { fallbackShared: false }),
  ).toBeUndefined();
});

it('PR-1 P0/P1#7: reclaims stale grading/extracting/regrading jobs, protects paperState done, preserves regrade aiMeta & failure SSE, aborts superseded solve, and detects embedding space changes', async () => {
  const events: Array<{ type: string; status?: string }> = [];
  const staleTime = '2026-04-01T00:00:00.000Z';
  const freshTime = '2026-04-01T00:25:00.000Z';
  const nowMs = Date.parse('2026-04-01T00:30:00.000Z'); // staleTime 已过期 30 分钟 (>15m)，freshTime 仅 5 分钟 (<15m)

  const fx = await fixture(async (req) => {
    req.onMeta?.({ model: 'regrade-m', callId: 'call-regrade-2', durationMs: 30, inputTokens: 80, outputTokens: 20, costUsd: 0.001 });
    return {
      results: [
        {
          question_no: '3',
          page: 1,
          pages: [1],
          verdict: 'correct',
          score: 5,
          max_score: 5,
          student_answer_latex: 'x=1',
          comment: '重批通过',
        },
      ],
    };
  });

  await fx.wf.deps.events.subscribe('batch-b-stale', (e) => events.push({ type: e.type, status: 'status' in e ? e.status : undefined }));
  await fx.wf.deps.events.subscribe('paper-p-stale', (e) => events.push({ type: e.type, status: 'status' in e ? e.status : undefined }));

  // 1. recoverQueuedJobs / reclaimStaleJobs 回收过期 grading / extracting / regrading，但不误杀未过期活跃任务
  await fx.db.put('batches', { id: 'b-stale', ownerId: 'owner', title: '僵尸巡检', createdAt: staleTime });
  await fx.db.put('submissions', {
    id: 's-stale-grading',
    batchId: 'b-stale',
    label: '僵尸答卷',
    sourceFiles: [file],
    status: 'grading',
    processingToken: '11111111-1111-4111-8111-111111111111',
    createdAt: staleTime,
    updatedAt: staleTime,
  });
  await fx.db.put('submissions', {
    id: 's-fresh-grading',
    batchId: 'b-stale',
    label: '活跃答卷',
    sourceFiles: [file],
    status: 'grading',
    processingToken: '22222222-2222-4222-8222-222222222222',
    createdAt: freshTime,
    updatedAt: freshTime,
  });
  await fx.db.put('submissions', {
    id: 's-done-regrade',
    batchId: 'b-stale',
    label: '完成答卷',
    sourceFiles: [file],
    status: 'done',
    pageCount: 1,
    createdAt: staleTime,
    updatedAt: staleTime,
  });
  await fx.db.put('questionResults', {
    id: 'qr-stale-regrade',
    submissionId: 's-done-regrade',
    orderIndex: 0,
    questionNo: '1',
    page: 1,
    pages: [1],
    verdict: 'review',
    score: null,
    maxScore: 5,
    status: 'regrading',
    comment: '旧评语',
    regradeOptions: { requestId: 'req-stale' },
    updatedAt: staleTime,
  });
  await fx.db.put('papers', {
    id: 'p-stale',
    ownerId: 'owner',
    title: '僵尸试卷',
    sourceFiles: [file],
    status: 'extracting',
    createdAt: staleTime,
    updatedAt: staleTime,
  });
  await fx.db.put('papers', {
    id: 'p-fresh',
    ownerId: 'owner',
    title: '活跃试卷',
    sourceFiles: [file],
    status: 'extracting',
    createdAt: freshTime,
    updatedAt: freshTime,
  });

  const enqueued: Job[] = [];
  await recoverQueuedJobs(
    fx.db,
    { enqueue: async (j) => void enqueued.push(j) },
    { nowMs, events: fx.wf.deps.events },
  );
  expect((await fx.db.get('submissions', 's-stale-grading'))?.status).toBe('failed');
  expect((await fx.db.get('submissions', 's-stale-grading'))?.processingToken).toBeNull();
  expect((await fx.db.get('submissions', 's-fresh-grading'))?.status).toBe('grading');
  expect((await fx.db.get('papers', 'p-stale'))?.status).toBe('failed');
  expect((await fx.db.get('papers', 'p-fresh'))?.status).toBe('extracting');
  const reclaimedQr = await fx.db.get('questionResults', 'qr-stale-regrade');
  expect(reclaimedQr?.status).toBe('needs_review');
  expect(reclaimedQr?.comment).toContain('重批失败');
  expect(enqueued).toHaveLength(0);

  // isJobActive=false 时可回收无 BullMQ 活跃接管的僵尸任务
  const orphanCounts = await reclaimStaleJobs(fx.db, {
    nowMs,
    events: fx.wf.deps.events,
    isJobActive: async () => false,
  });
  expect(orphanCounts.submissions).toBe(1);
  expect(orphanCounts.papers).toBe(1);
  expect((await fx.db.get('submissions', 's-fresh-grading'))?.status).toBe('failed');
  expect((await fx.db.get('papers', 'p-fresh'))?.status).toBe('failed');

  // 2. paperState 条件状态保护：绝不允许旧任务或入队回滚把 done 覆盖为 failed
  await fx.db.put('papers', {
    id: 'p-done-guard',
    ownerId: 'owner',
    title: '已完成试卷',
    sourceFiles: [file],
    status: 'done',
    createdAt: freshTime,
    updatedAt: freshTime,
  });
  expect(await fx.wf.paperState('p-done-guard', { status: 'failed', error: '队列不可用' })).toBeUndefined();
  expect(await fx.wf.paperState('p-done-guard', { progressText: 'stale' }, 'extracting')).toBeUndefined();
  expect((await fx.db.get('papers', 'p-done-guard'))?.status).toBe('done');

  // 3. regrade_question 成功写库保留历史 aiMeta 账单；failRegrade 写入脱敏失败原因并推送 SSE
  const buf = Buffer.from('img');
  fx.data.set(pageKey('submission', 's-done-regrade', 1, 'full'), buf);
  fx.data.set(pageKey('submission', 's-done-regrade', 1, 'preview'), buf);
  await fx.db.put('questionResults', {
    id: 'qr-bill-keep',
    submissionId: 's-done-regrade',
    orderIndex: 1,
    questionNo: '3',
    page: 1,
    pages: [1],
    verdict: 'wrong',
    score: 0,
    maxScore: 5,
    status: 'regrading',
    comment: '初判',
    aiMeta: { model: 'main-m', callId: 'call-main-1', durationMs: 50, inputTokens: 100, outputTokens: 40, costUsd: 0.002 },
    regradeOptions: { requestId: 'req-bill-1' },
    updatedAt: freshTime,
  });
  await fx.wf.run({ type: 'regrade_question', id: 'qr-bill-keep', requestId: 'req-bill-1' });
  const afterRegrade = await fx.db.get('questionResults', 'qr-bill-keep');
  expect(afterRegrade?.status).toBe('ok');
  expect(afterRegrade?.aiMeta?.callId).toBe('call-regrade-2');
  expect(afterRegrade?.aiMeta?.extraCalls?.some((c) => c.callId === 'call-main-1')).toBe(true);

  await fx.db.put('questionResults', {
    id: 'qr-fail-reason',
    submissionId: 's-done-regrade',
    orderIndex: 2,
    questionNo: '2',
    page: 1,
    pages: [1],
    verdict: 'review',
    score: null,
    maxScore: 5,
    status: 'regrading',
    comment: '原评语',
    regradeOptions: { requestId: 'req-fail-1' },
    updatedAt: freshTime,
  });
  const failEvents: string[] = [];
  const unsubFail = await fx.wf.deps.events.subscribe('batch-b-stale', (e) => failEvents.push(e.type));
  await fx.wf.failRegrade('qr-fail-reason', 'req-fail-1', '模型返回 429 限流');
  unsubFail();
  const failedRow = await fx.db.get('questionResults', 'qr-fail-reason');
  expect(failedRow?.status).toBe('needs_review');
  expect(failedRow?.comment).toContain('重批失败：模型返回 429 限流');
  expect(failEvents).toContain('result');
  expect(failEvents).toContain('submission');

  // 4. executeSolveAnchor 失去 solvingToken 时立刻 abort() AbortController 停烧 Token
  let observedSignalAborted = false;
  const fxAbort = await fixture(async (req) => {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        observedSignalAborted = true;
        reject(req.signal.reason ?? new Error('aborted'));
      };
      if (req.signal.aborted) {
        onAbort();
        return;
      }
      req.signal.addEventListener('abort', onAbort, { once: true });
      setTimeout(() => {
        req.signal.removeEventListener('abort', onAbort);
        resolve();
      }, 2000);
    });
    return { questions: [] };
  });
  const abortWf = new Workflow({
    ...fxAbort.wf.deps,
    solveHeartbeatIntervalMs: 25,
  });
  await fxAbort.db.put('batches', {
    id: 'b-abort-solve',
    ownerId: 'owner',
    title: 'Abort 定锚',
    solveBeforeGrade: true,
    draftStandard: {
      status: 'solving',
      sourceSubmissionId: 's-abort',
      solvingToken: 'tok-old',
      solvingOwner: 'job',
      solvingStartedAt: fxAbort.at,
      generatedAt: null,
      updatedAt: fxAbort.at,
      error: null,
      questions: [],
    },
    createdAt: fxAbort.at,
  });
  await fxAbort.db.put('submissions', {
    id: 's-abort',
    batchId: 'b-abort-solve',
    label: 'A',
    sourceFiles: [file],
    createdAt: fxAbort.at,
    updatedAt: fxAbort.at,
  });
  const solveRun = abortWf.run({
    type: 'solve_anchor',
    id: 'b-abort-solve',
    submissionId: 's-abort',
    token: 'tok-old',
  });
  // 模拟另一请求抢占 solvingToken
  await new Promise((r) => setTimeout(r, 40));
  const curB = (await fxAbort.db.get('batches', 'b-abort-solve'))!;
  await fxAbort.db.put('batches', {
    ...curB,
    draftStandard: { ...curB.draftStandard!, solvingToken: 'tok-new' },
  });
  await solveRun;
  expect(observedSignalAborted).toBe(true);

  // 5. indexVector 向量空间变更检测（all=false 时空间变化仍会重建）+ shouldAutoLocalEmbed 不被无关共享 provider 误导
  const vecDb = new MemoryRepositories();
  await vecDb.put('users', {
    id: 'teacher-vec',
    username: 'tvec',
    role: 'teacher',
    passwordHash: 'h',
    prefs: { providerId: 'p-no-embed', embeddingMode: 'auto' },
    createdAt: staleTime,
  });
  await vecDb.put('providers', {
    id: 'p-no-embed',
    ownerId: 'teacher-vec',
    name: 'No Embed',
    api: 'openai-completions',
    baseUrl: 'https://api.example.com/v1',
    model: 'gpt-4o',
    embeddingModel: null,
    inputCost: 0,
    outputCost: 0,
    encryptedKey: 'x',
    shared: false,
    createdAt: staleTime,
  });
  await vecDb.put('providers', {
    id: 'p-other-shared-embed',
    ownerId: 'teacher-vec',
    name: 'Other Shared Embed',
    api: 'openai-completions',
    baseUrl: 'https://api.example.com/v1',
    model: 'gpt-4o',
    embeddingModel: 'text-embedding-3-small',
    inputCost: 0,
    outputCost: 0,
    encryptedKey: 'x',
    shared: true,
    createdAt: staleTime,
  });
  await vecDb.put('batches', { id: 'b-vec', ownerId: 'teacher-vec', title: '向量批次', createdAt: staleTime });
  await vecDb.put('submissions', {
    id: 's-1',
    batchId: 'b-vec',
    label: 'S1',
    sourceFiles: [file],
    createdAt: staleTime,
    updatedAt: staleTime,
  });
  const qrVec = await vecDb.put('questionResults', {
    id: 'qr-vec-1',
    submissionId: 's-1',
    orderIndex: 0,
    questionNo: '1',
    page: 1,
    pages: [1],
    anchorY: null,
    verdict: 'wrong',
    score: 0,
    maxScore: 5,
    status: 'ok',
    studentAnswerLatex: 'x=2',
    studentSteps: [],
    stepScores: [],
    stepScoresOverridden: false,
    teacherOverridden: false,
    errorTag: 'calculation',
    comment: '错解',
    wrongExcerptLatex: '求解 $x+1=2$',
    paperQuestionId: null,
    aiMeta: null,
    regradeOptions: null,
    recheck: null,
    updatedAt: staleTime,
  });
  const syncedMistake = await syncMistake(vecDb, 'teacher-vec', qrVec);
  // teacher-vec 主引擎无 embeddingModel，尽管存在其他 shared provider 有 embeddingModel，仍须自动生成本地向量
  expect(syncedMistake?.embedding).toHaveLength(1536);
  expect(syncedMistake?.embeddingSpace).toBe('local-sha256-1536');

  // 空间变更后 all=false 也能正确重建向量；空间一致时 all=false 跳过
  const vectorize = vi.fn(async () => ({ embedding: Array(1536).fill(0.5), space: 'ext:p2:bge-m3' }));
  await indexVector(vecDb, 'mistakes', syncedMistake!.id, vectorize, false, 'local-sha256-1536');
  expect(vectorize).not.toHaveBeenCalled();
  await indexVector(vecDb, 'mistakes', syncedMistake!.id, vectorize, false, 'ext:p2:bge-m3');
  expect(vectorize).toHaveBeenCalledOnce();
  expect((await vecDb.get('mistakes', syncedMistake!.id))?.embeddingSpace).toBe('ext:p2:bge-m3');
});

it('PR-2 P0-3, P1-5 & P1-6 regressions: atomic splitOptionStrip fallback, empty structuredOptions auto-build, concurrent usageCount rehome, and draft option-figure cleanup', async () => {
  // Minimal valid 120x120 PNG page buffer
  const makeTestPng = (w: number, h: number) => {
    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
    const crc32 = (buf: Buffer) => {
      let c = 0xffffffff;
      for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };
    const chunk = (type: string, d: Buffer) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(d.length, 0);
      const t = Buffer.from(type, 'ascii');
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(Buffer.concat([t, d])), 0);
      return Buffer.concat([len, t, d, crcBuf]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const rowLen = 1 + w * 3;
    const raw = Buffer.alloc(rowLen * h, 180);
    for (let y = 0; y < h; y++) raw[y * rowLen] = 0;
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(raw)),
      chunk('IEND', Buffer.alloc(0)),
    ]);
  };
  const pagePng = makeTestPng(200, 200);
  const sliceB64 = makeTestPng(40, 40).toString('base64');

  // Case 1 (P0-3 Path A): in_stem_figure with structuredOptions=[] + successful splitOptionStrip -> builds 4 structuredOptions with figures and removes stem figure
  const fxA = await fixture(async () => ({
    questions: [
      {
        no: '1',
        kind: 'choice',
        maxScore: 3,
        stemLatex: '下列四个图形中，是轴对称图形的是（ ）',
        optionsJson: [],
        structuredOptions: [],
        optionLayout: 'in_stem_figure',
        figure_bbox: [50, 100, 950, 450],
        figureKind: 'illustration',
        answerLatex: 'A',
        analysisLatex: '',
      },
    ],
  }));
  vi.spyOn(fxA.wf.deps.py, 'render').mockResolvedValue({
    page_count: 1,
    pages: [
      {
        page: 1,
        width: 200,
        height: 200,
        rotation: 0,
        matrix: [1, 0, 0, 1, 0, 0],
        preview: pagePng.toString('base64'),
        full: pagePng.toString('base64'),
      },
    ],
  });
  vi.spyOn(fxA.wf.deps.py, 'cleanIllustrationCrop').mockResolvedValue({
    data: pagePng.toString('base64'),
    width: 200,
    height: 200,
    trimmedEdges: false,
    cleanedBackground: true,
  });
  vi.spyOn(fxA.wf.deps.py, 'splitOptionStrip').mockResolvedValue({
    splittable: true,
    items: [0, 1, 2, 3].map((i) => ({ index: i, data: sliceB64, width: 40, height: 40 })),
  });
  await fxA.db.put('papers', {
    id: 'paper-p03-a',
    ownerId: 'owner',
    title: '自动拆图空结构测试卷',
    subject: '数学',
    sourceKind: 'library',
    sourceFiles: [file],
    answerFiles: [],
    status: 'queued',
    pageCount: 1,
    createdAt: fxA.at,
    updatedAt: fxA.at,
  });
  await fxA.wf.run({ type: 'extract_paper', id: 'paper-p03-a' });
  const [pqA] = await fxA.db.list('paperQuestions', { paperId: 'paper-p03-a' });
  expect(pqA.figureImageKey).toBeNull();
  expect(pqA.optionLayout).toBe('inline-4');
  expect(pqA.structuredOptions).toHaveLength(4);
  for (const opt of pqA.structuredOptions ?? []) {
    expect(opt.figureImageKey).toBeTruthy();
    expect(fxA.data.has(opt.figureImageKey!)).toBe(true);
  }

  // Case 2 (P0-3 Path B): splitOptionStrip returns 1 empty slice -> atomic abort, retains original stem figure and writes ZERO option slices
  const fxB = await fixture(async () => ({
    questions: [
      {
        no: '1',
        kind: 'choice',
        maxScore: 3,
        stemLatex: '下列四个图形中，是中心对称图形的是（ ）',
        optionsJson: [],
        structuredOptions: [],
        optionLayout: 'in_stem_figure',
        figure_bbox: [50, 100, 950, 450],
        figureKind: 'illustration',
        answerLatex: 'B',
        analysisLatex: '',
      },
    ],
  }));
  vi.spyOn(fxB.wf.deps.py, 'render').mockResolvedValue({
    page_count: 1,
    pages: [
      {
        page: 1,
        width: 200,
        height: 200,
        rotation: 0,
        matrix: [1, 0, 0, 1, 0, 0],
        preview: pagePng.toString('base64'),
        full: pagePng.toString('base64'),
      },
    ],
  });
  vi.spyOn(fxB.wf.deps.py, 'cleanIllustrationCrop').mockResolvedValue({
    data: pagePng.toString('base64'),
    width: 200,
    height: 200,
    trimmedEdges: false,
    cleanedBackground: true,
  });
  vi.spyOn(fxB.wf.deps.py, 'splitOptionStrip').mockResolvedValue({
    splittable: true,
    items: [
      { index: 0, data: sliceB64, width: 40, height: 40 },
      { index: 1, data: '', width: 0, height: 0 },
      { index: 2, data: sliceB64, width: 40, height: 40 },
      { index: 3, data: sliceB64, width: 40, height: 40 },
    ],
  });
  await fxB.db.put('papers', {
    id: 'paper-p03-b',
    ownerId: 'owner',
    title: '半拆回退测试卷',
    subject: '数学',
    sourceKind: 'library',
    sourceFiles: [file],
    answerFiles: [],
    status: 'queued',
    pageCount: 1,
    createdAt: fxB.at,
    updatedAt: fxB.at,
  });
  await fxB.wf.run({ type: 'extract_paper', id: 'paper-p03-b' });
  const [pqB] = await fxB.db.list('paperQuestions', { paperId: 'paper-p03-b' });
  expect(pqB.figureImageKey).toBeTruthy();
  expect(fxB.data.has(pqB.figureImageKey!)).toBe(true);
  expect(pqB.optionLayout).toBe('in_stem_figure');
  expect([...fxB.data.keys()].some((k) => k.includes('/opt-'))).toBe(false);

  // Case 3 (P1-6): Concurrent prevPool.usageCount 1 -> 2 during cropping rehomes option figure keys under new Q2 namespace and cleans up old Q1 temp keys
  const fxC = await fixture(async () => ({
    questions: [
      {
        no: '1',
        kind: 'choice',
        maxScore: 3,
        stemLatex: '并发重提图标题',
        optionsJson: [],
        optionLayout: 'inline-4',
        structuredOptions: [
          { key: 'A', contentLatex: 'DeepSeek', figure_bbox: [40, 40, 200, 200] },
          { key: 'B', contentLatex: 'ChatGPT', figure_bbox: [240, 40, 400, 200] },
        ],
        answerLatex: 'B',
        analysisLatex: '',
      },
    ],
  }));
  vi.spyOn(fxC.wf.deps.py, 'render').mockResolvedValue({
    page_count: 1,
    pages: [
      {
        page: 1,
        width: 200,
        height: 200,
        rotation: 0,
        matrix: [1, 0, 0, 1, 0, 0],
        preview: pagePng.toString('base64'),
        full: pagePng.toString('base64'),
      },
    ],
  });
  const q1ExistingId = 'pool-q1-concurrent';
  await fxC.db.put('papers', {
    id: 'paper-p16',
    ownerId: 'owner',
    title: '重提并发共享卷',
    subject: '数学',
    sourceKind: 'library',
    sourceFiles: [file],
    answerFiles: [],
    status: 'queued',
    pageCount: 1,
    createdAt: fxC.at,
    updatedAt: fxC.at,
  });
  await fxC.db.put('questions', {
    id: q1ExistingId,
    ownerId: 'owner',
    poolStatus: 'verified',
    subject: '数学',
    kind: 'choice',
    defaultMaxScore: 3,
    stemLatex: '旧题干',
    optionsJson: [],
    structuredOptions: [],
    optionLayout: 'auto',
    parts: [],
    answerLatex: 'A',
    analysisLatex: '',
    answerSource: 'official',
    figureKind: 'none',
    diagramSpec: null,
    figureSvg: null,
    figureTikz: null,
    figureCaption: null,
    figureImageKey: null,
    figureMode: 'auto',
    knowledgePoints: [],
    rubric: [],
    contentFingerprint: 'old-fp',
    variantOfId: null,
    usageCount: 1,
    normalizedText: '旧题干',
    embedding: null,
    embeddingSpace: '',
    createdAt: fxC.at,
    updatedAt: fxC.at,
  });
  await fxC.db.put('paperQuestions', {
    id: 'slot-p16-1',
    paperId: 'paper-p16',
    questionId: q1ExistingId,
    ownerId: 'owner',
    orderIndex: 0,
    no: '1',
    kind: 'choice',
    maxScore: 3,
    stemLatex: '旧题干',
    optionsJson: [],
    structuredOptions: [],
    optionLayout: 'auto',
    parts: [],
    answerLatex: 'A',
    analysisLatex: '',
    answerSource: 'official',
    figureKind: 'none',
    diagramSpec: null,
    figureSvg: null,
    figureTikz: null,
    figureCaption: null,
    figureImageKey: null,
    figureMode: 'auto',
    knowledgePoints: [],
    rubric: [],
    normalizedText: '旧题干',
    embedding: null,
    embeddingSpace: '',
    createdAt: fxC.at,
    updatedAt: fxC.at,
  });
  // During option crop, bump q1.usageCount from 1 -> 2 to simulate concurrent reuse by another paper
  let bumpedOnce = false;
  vi.spyOn(fxC.wf.deps.py, 'cleanIllustrationCrop').mockImplementation(async () => {
    if (!bumpedOnce) {
      bumpedOnce = true;
      const q1Live = (await fxC.db.get('questions', q1ExistingId))!;
      await fxC.db.put('questions', { ...q1Live, usageCount: 2 });
    }
    return {
      data: sliceB64,
      width: 40,
      height: 40,
      trimmedEdges: false,
      cleanedBackground: true,
    };
  });
  await fxC.wf.run({ type: 'extract_paper', id: 'paper-p16' });
  const [pqC] = await fxC.db.list('paperQuestions', { paperId: 'paper-p16' });
  expect(pqC.questionId).toBeTruthy();
  expect(pqC.questionId).not.toBe(q1ExistingId);
  const q2New = (await fxC.db.get('questions', pqC.questionId!))!;
  for (const opt of q2New.structuredOptions) {
    expect(opt.figureImageKey).toMatch(new RegExp(`^questions/${q2New.id}/figures/opt-`));
    expect(fxC.data.has(opt.figureImageKey!)).toBe(true);
  }
  // Old temporary keys under Q1 prefix must be cleaned up!
  expect([...fxC.data.keys()].some((k) => k.startsWith(`questions/${q1ExistingId}/figures/`))).toBe(false);

  // Case 4 (P1-5): cleanupOrphanedAutoDraftPaper collects option figure keys too
  const retiredDraftKeys: string[] = [];
  await fxC.db.put('papers', {
    id: 'draft-paper-opt-clean',
    ownerId: 'owner',
    title: '自动草稿卷',
    subject: '数学',
    sourceKind: 'draft',
    sourceFiles: [],
    answerFiles: [],
    status: 'done',
    pageCount: 0,
    createdAt: fxC.at,
    updatedAt: fxC.at,
  });
  await fxC.db.put('paperQuestions', {
    ...pqC,
    id: 'draft-pq-1',
    paperId: 'draft-paper-opt-clean',
    questionId: null,
    structuredOptions: [
      { key: 'A', contentLatex: '', figureSvg: null, figureImageKey: 'questions/draft/figures/opt-A.jpg' },
    ],
  });
  await fxC.db.transaction(async (tx) => {
    await cleanupOrphanedAutoDraftPaper(tx, 'draft-paper-opt-clean', 'batch-other', fxC.at, retiredDraftKeys);
  });
  expect(retiredDraftKeys).toContain('questions/draft/figures/opt-A.jpg');
});
