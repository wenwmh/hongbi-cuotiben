import { expect, it, vi } from 'vitest';
import { MemoryRepositories } from '@hongbi/db';
import { PyToolsClient, pageKey } from '@hongbi/grading-core';
import type { AskModel } from '@hongbi/pi-grader';
import {
  BullDispatcher,
  bullWorker,
  RedisEvents,
  LocalEvents,
  Workflow,
  indexEmbeddings,
  now,
  recoverQueuedJobs,
} from './index.js';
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
  expect(data.has(pageKey('submission', 's', 1, 'full'))).toBe(true);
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
  await db.put('papers', {
    id: 'p',
    ownerId: 'owner',
    title: 'Paper',
    sourceFiles: [file],
    answerFiles: [file],
    createdAt: at,
    updatedAt: at,
  });
  await wf.run({ type: 'extract_paper', id: 'p' });
  await wf.run({ type: 'extract_paper', id: 'p' });
  expect(ask).toHaveBeenCalledOnce();
  const [q] = await db.list('paperQuestions');
  expect(q.figureSvg).not.toContain('bad');
  expect((await db.get('papers', 'p'))?.fullLatex).toContain(q.figureTikz);
  const embed = vi.spyOn(wf, 'embed');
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
  expect(await indexEmbeddings(db, vecFn, false)).toEqual({ paperQuestions: 0, mistakes: 0 });
  expect(vecFn).not.toHaveBeenCalled();
  expect(await indexEmbeddings(db, vecFn, true)).toEqual({ paperQuestions: 1, mistakes: 1 });
  expect(vecFn).toHaveBeenCalledTimes(2);
  expect((await db.get('mistakes', 'm-vec'))?.embedding?.[1]).toBe(1);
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
