import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRepositories } from '@hongbi/db';
import { hashPassword, pageKey, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import { LocalEvents, Workflow, now } from '@hongbi/worker';
import type { Job } from '@hongbi/worker';
import { buildApi } from './index.js';
import { parseTrustProxy } from './context.js';
async function fixture() {
  const db = new MemoryRepositories(),
    at = now(),
    storage = new Map<string, Buffer>(),
    jobs: Job[] = [],
    events = new LocalEvents(),
    py = new PyToolsClient('http://unused');
  const wf = new Workflow({
    db,
    py,
    events,
    storage: {
      get: async (key) => storage.get(key)!,
      put: async (k, v) => {
        storage.set(k, Buffer.from(v));
      },
      delete: async (k) => {
        storage.delete(k);
      },
    },
    resolveModel: async () => ({
      provider: 'stub',
      model: 'stub',
      key: 'unused',
      baseUrl: 'https://test.invalid',
      api: 'openai-completions',
      admin: false,
      inputCost: 0,
      outputCost: 0,
      embeddingModel: 'stub',
    }),
    embed: async () => [1, ...Array(1535).fill(0)],
  });
  const app = await buildApi({
    workflow: wf,
    dispatcher: {
      enqueue: async (j) => {
        jobs.push(j);
      },
    },
    box: new SecretBox('aa'.repeat(32)),
    origin: 'https://tiji.test',
  });
  const pass = randomUUID();
  await db.put('users', {
    id: 'owner',
    username: 'owner',
    role: 'admin',
    passwordHash: await hashPassword(pass),
    prefs: {},
    createdAt: at,
  });
  const login = await app.inject({
    method: 'POST',
    url: '/api/v2/auth/login',
    headers: { origin: 'https://tiji.test' },
    payload: { username: 'owner', password: pass },
  });
  expect(login.statusCode).toBe(200);
  expect(login.headers['set-cookie']).toMatch(/HttpOnly.*SameSite=Strict/);
  const headers = { cookie: 'hongbi_session=' + login.cookies[0].value, origin: 'https://tiji.test' };
  const request = async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, payload?: object) =>
    app.inject({ method, url: '/api/v2' + path, headers, payload });
  return { db, app, request, headers, jobs, wf, events, at, storage, py, pass };
}
let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture();
});
afterEach(async () => {
  await f.app.close();
});
const file = {
  name: 'fixture.pdf',
  mime: 'application/pdf',
  data: Buffer.from('%PDF-synthetic').toString('base64'),
};
it('uploads once; handles late paper binding, human overrides, independent regrade and hybrid matching', async () => {
  const { db, request, at, jobs } = f;
  const bid = (await request('POST', '/batches', { title: '示例' })).json().id;
  expect(
    (
      await request('POST', `/batches/${bid}/submissions`, {
        label: 'wrong mime',
        files: [{ ...file, mime: 'image/png' }],
      })
    ).statusCode,
  ).toBe(400);
  expect(jobs).toHaveLength(0);
  const uploaded = await request('POST', `/batches/${bid}/submissions`, { label: '答卷 A', files: [file] });
  expect(uploaded.statusCode).toBe(201);
  const sid = uploaded.json().id;
  expect(uploaded.json().status).toBe('queued');
  expect(jobs[0]).toEqual({ type: 'grade_submission', id: sid });
  expect((await request('GET', '/batches')).json()[0].counts).toEqual({
    total: 1,
    running: 1,
    done: 0,
    failed: 0,
    needsReview: 0,
  });
  const s = (await db.get('submissions', sid))!;
  await db.put('submissions', { ...s, status: 'done', pageCount: 1, exportKey: 'prior.pdf' });
  await db.put('questionResults', {
    id: 'r',
    submissionId: sid,
    questionNo: '１９ （１）',
    orderIndex: 0,
    status: 'needs_review',
    verdict: 'partial',
    score: 1,
    maxScore: 4,
    wrongExcerptLatex: '摘录',
    updatedAt: at,
  });
  await db.put('questionResults', {
    id: 'r2',
    submissionId: sid,
    questionNo: '2',
    orderIndex: 1,
    status: 'ok',
    verdict: 'correct',
    score: 4,
    maxScore: 4,
    updatedAt: at,
  });
  await request('PATCH', '/results/r', { score: 1.5 });
  expect(await db.get('submissions', sid)).toMatchObject({
    totalScore: 5.5,
    exportKey: null,
    needsReviewCount: 0,
  });
  expect((await db.list('mistakes'))[0].stemLatex).toBe('摘录');
  const p = (await request('POST', '/papers', { title: '原卷', sourceFiles: [file] })).json();
  expect(jobs[1].type).toBe('extract_paper');
  await db.put('papers', { ...p, status: 'done' });
  const created = await request('POST', `/papers/${p.id}/questions`, {
    no: '19(1)',
    stemLatex: '高保真题干',
    maxScore: 4,
    figureSvg: '<svg><path onclick="bad"/><script>bad</script></svg>',
  });
  expect(created.statusCode).toBe(201);
  const q = created.json();
  expect(q.figureSvg).not.toContain('bad');
  await f.wf.indexPaper(p.id, true);
  expect((await request('POST', `/batches/${bid}/link-paper`, { paperId: p.id })).json().matched).toBe(1);
  const [m] = await db.list('mistakes');
  expect(m).toMatchObject({ stemLatex: q.stemLatex, figureSvg: q.figureSvg, paperQuestionId: q.id });
  expect((await db.get('questionResults', 'r'))?.paperQuestionId).toBe(q.id);
  const candidates = (await request('POST', `/mistakes/${m.id}/index`)).json().candidates;
  expect(candidates.map((c: { id: string }) => c.id)).toEqual([q.id]);
  expect((await request('POST', '/questions/search', { q: '高保真', mode: 'hybrid' })).json()[0].id).toBe(
    q.id,
  );
  expect((await request('POST', '/results/r/regrade')).statusCode).toBe(202);
  expect((await db.get('submissions', sid))?.status).toBe('done');
  expect((await db.get('questionResults', 'r'))?.status).toBe('regrading');
  expect((await request('PATCH', '/results/r2', { score: 2 })).statusCode).toBe(200);
  expect((await request('PATCH', '/results/r', { score: 3 })).statusCode).toBe(409);
  await f.wf.failRegrade('r');
  await request('POST', '/mistakes', { title: '手动', stemLatex: '高保真题干' });
  await request('PATCH', '/results/r', { verdict: 'correct' });
  expect(await db.get('mistakes', m.id)).toBeUndefined();
  expect((await db.list('mistakes')).some((m) => m.title === '手动')).toBe(true);
  expect((await request('GET', `/submissions/${sid}`)).json().results[0].paperQuestion.id).toBe(q.id);
  expect((await request('GET', `/batches/${bid}/stats`)).json()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ questionNo: '１９ （１）', averageScore: 4, errorRate: 0 }),
    ]),
  );
});
it('cannot confirm a review result without a score and a definite verdict', async () => {
  const { request, db, at } = f;
  const b = (await request('POST', '/batches', { title: 'B' })).json();
  const s = (
    await request('POST', '/batches/' + b.id + '/submissions', { label: 'S', files: [file] })
  ).json();
  await db.put('submissions', { ...s, status: 'done' });
  const r = await db.put('questionResults', {
    id: 'r',
    submissionId: s.id,
    questionNo: '1',
    orderIndex: 0,
    score: null,
    maxScore: 5,
    verdict: 'review',
    status: 'needs_review',
    updatedAt: at,
  });
  for (const patch of [
    { status: 'ok' },
    { verdict: 'partial' },
    { score: 3, verdict: 'review', status: 'ok' },
  ]) {
    const response = await request('PATCH', '/results/r', patch);
    expect(response.statusCode).toBe(400);
    expect(response.body).toContain('请先给出有效得分与明确判定后再确认');
    expect(await db.get('questionResults', 'r')).toEqual(r);
  }
  expect((await request('PATCH', '/results/r', { score: 3, status: 'ok' })).json()).toMatchObject({
    score: 3,
    verdict: 'partial',
    status: 'ok',
  });
});
it('deletes every rendered page after a missing model fails grading or extraction', async () => {
  const { request, py, wf, db, storage } = f;
  vi.spyOn(py, 'render').mockResolvedValue({
    page_count: 2,
    pages: [1, 2].map((page) => ({
      page,
      width: 1,
      height: 1,
      rotation: 0,
      matrix: [1, 0, 0, 1, 0, 0],
      preview: 'aW1n',
      full: 'aW1n',
    })),
  });
  vi.spyOn(wf.deps, 'resolveModel').mockResolvedValue(undefined);
  const b = (await request('POST', '/batches', { title: 'B' })).json();
  const s = (
    await request('POST', '/batches/' + b.id + '/submissions', { label: 'S', files: [file] })
  ).json();
  const p = (await request('POST', '/papers', { title: 'P', sourceFiles: [file] })).json();
  for (const [id, type, entity, job] of [
    [s.id, 'submission', 'submissions', 'grade_submission'],
    [p.id, 'paper', 'papers', 'extract_paper'],
  ] as const) {
    await expect(wf.run({ type: job, id })).rejects.toThrow('模型接口');
    expect(await db.get(entity, id)).toMatchObject({ status: 'failed', pageCount: 2 });
    for (const n of [1, 2])
      for (const r of ['preview', 'full'] as const) expect(storage.has(pageKey(type, id, n, r))).toBe(true);
    expect((await request('DELETE', '/' + entity + '/' + id)).statusCode).toBe(204);
  }
  expect(storage.size).toBe(0);
});
it('validates batch ownership, roster binding, PDF cache invalidation, and batch export', async () => {
  const { request, db, py, at } = f;
  const cls = (await request('POST', '/classes', { name: '示例班' })).json();
  const roster = await request('POST', '/classes/' + cls.id + '/students', {
    students: [{ username: 'learner1' }, { username: 'learner2' }],
  });
  expect(roster.json()).toHaveLength(2);
  const b = (await request('POST', '/batches', { title: 'B', classId: cls.id })).json();
  expect(
    (
      await request('POST', '/batches/' + b.id + '/submissions', {
        label: 'x',
        files: [file],
        studentId: 'owner',
      })
    ).statusCode,
  ).toBe(403);
  const added = (
    await request('POST', '/batches/' + b.id + '/submissions', {
      label: '=HYPERLINK',
      studentId: roster.json()[0].id,
      files: [file],
    })
  ).json();
  await db.put('submissions', { ...added, status: 'done', pageCount: 1, totalScore: 3, maxScore: 5 });
  await db.put('questionResults', {
    id: 'r',
    submissionId: added.id,
    questionNo: '1',
    page: 1,
    orderIndex: 0,
    anchorY: 450,
    verdict: 'partial',
    score: 3,
    maxScore: 5,
    status: 'ok',
    updatedAt: at,
  });
  const annotate = vi.spyOn(py, 'annotate').mockResolvedValue(Buffer.from('%PDF-fixture'));
  const exportPath = '/submissions/' + added.id + '/export.pdf';
  expect((await request('GET', exportPath)).body).toBe('%PDF-fixture');
  await request('GET', exportPath);
  expect(annotate).toHaveBeenCalledOnce();
  expect(annotate.mock.calls[0][2][0].anchorY).toBe(450);
  expect(annotate.mock.calls[0][3]).toContain('3/5');
  const oldKey = (await db.get('submissions', added.id))!.exportKey!;
  expect(f.storage.has(oldKey)).toBe(true);
  await request('PATCH', '/results/r', { score: 5 });
  expect((await db.get('submissions', added.id))?.exportKey).toBeNull();
  expect(f.storage.has(oldKey)).toBe(false);
  await request('GET', exportPath);
  expect(annotate).toHaveBeenCalledTimes(2);
  expect((await request('GET', '/batches/' + b.id + '/export/csv')).body).toContain("'=HYPERLINK");
  expect(
    (await request('GET', '/batches/' + b.id + '/export/zip')).rawPayload.subarray(0, 2).toString(),
  ).toBe('PK');
  const nextKey = (await db.get('submissions', added.id))!.exportKey!;
  expect(f.storage.has(nextKey)).toBe(true);
  expect((await request('POST', '/submissions/' + added.id + '/run')).json().status).toBe('queued');
  expect(f.storage.has(nextKey)).toBe(false);
  const user = (await db.get('users', 'owner'))!;
  await db.put('users', { ...user, role: 'teacher' });
  await db.put('users', { ...user, id: 'other', username: 'other' });
  const foreign = await db.put('batches', { id: 'foreign', ownerId: 'other', title: 'B', createdAt: at });
  expect((await request('GET', '/batches/' + foreign.id)).statusCode).toBe(403);
});
it('rejects unsafe origins and proxy shorthand and immediately revokes stale sessions', async () => {
  const { headers, app, db } = f;
  for (const cross of [
    { origin: 'https://wrong.test' },
    { 'sec-fetch-site': 'same-site' },
    { 'sec-fetch-site': 'cross-site' },
  ])
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v2/topics',
          payload: { title: 'x' },
          headers: { ...headers, ...cross },
        })
      ).statusCode,
    ).toBe(403);
  for (const raw of ['1', 'true', 'loopback', '0.0.0.0/0']) expect(() => parseTrustProxy(raw)).toThrow();
  expect(parseTrustProxy('127.0.0.1,10.0.0.0/24')).toHaveLength(2);
  const a = (await db.get('users', 'owner'))!;
  await db.put('users', { ...a, authVersion: a.authVersion + 1 });
  expect((await f.request('GET', '/me')).statusCode).toBe(401);
});
it('streams paper and batch snapshots and progress over HTTP, and closes after revocation', async () => {
  const { app, request, headers, wf, db } = f;
  const b = (await request('POST', '/batches', { title: '示例' })).json(),
    p = (await request('POST', '/papers', { title: 'P', sourceFiles: [file] })).json();
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  for (const [path, emit] of [
    [`/papers/${p.id}`, () => wf.paperEvent({ ...p, status: 'extracting' })],
    [
      `/batches/${b.id}`,
      () =>
        wf.report({
          type: 'submission',
          submissionId: 's',
          batchId: b.id,
          status: 'grading',
          progressText: 'reading',
        }),
    ],
  ] as const) {
    const controller = new AbortController();
    try {
      const response = await fetch(url + '/api/v2' + path + '/events', {
        headers,
        signal: controller.signal,
      });
      expect(response.headers.get('content-type')).toBe('text/event-stream');
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: snapshot');
      await emit();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: progress');
      if (path.startsWith('/batches')) {
        const a = (await db.get('users', 'owner'))!;
        await db.put('users', { ...a, authVersion: a.authVersion + 1 });
        await emit();
        expect((await reader.read()).done).toBe(true);
      }
    } finally {
      controller.abort();
    }
  }
});
it('keeps provider credentials encrypted and redacted, and supports clearing preferences', async () => {
  const { request, db } = f;
  const res = await request('POST', '/providers', {
    name: '模型',
    baseUrl: 'http://127.0.0.1',
    model: 'fixture',
    apiKey: 'test-only',
    embeddingModel: 'embed',
  });
  expect(res.statusCode).toBe(201);
  const p = res.json();
  expect(p.encryptedKey).toBeUndefined();
  expect(p.apiKey).toBeUndefined();
  expect((await db.get('providers', p.id))?.encryptedKey).not.toBe('test-only');
  expect(
    (await request('PATCH', '/providers/' + p.id, { embeddingModel: null })).json().embeddingModel,
  ).toBeNull();
  await request('PATCH', '/me/prefs', { providerId: p.id });
  expect((await request('PATCH', '/me/prefs', { providerId: null })).json().prefs.providerId).toBeUndefined();
});

it('supports PR #2 flows: split/merge/add/delete results, paper split/merge/sort, promote-paper, zero-config hybrid/rerank search, mistake mastered/similar/bulk, and self password change', async () => {
  const { request, db, wf, pass } = f;
  // 1. 准备自由批次与已完成答卷
  const batch = (await request('POST', '/batches', { title: '自由整卷测试' })).json();
  const sub = (
    await request('POST', `/batches/${batch.id}/submissions`, {
      label: '李华',
      files: [{ name: 'p1.jpg', mime: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64') }],
    })
  ).json();
  const ts = new Date().toISOString();
  for (const p of [1, 2]) {
    f.storage.set(pageKey('submission', sub.id, p, 'preview'), Buffer.from(`prev-${p}`));
    f.storage.set(pageKey('submission', sub.id, p, 'full'), Buffer.from(`full-${p}`));
  }
  await db.put('submissions', { ...sub, status: 'done', pageCount: 2, totalScore: 10, maxScore: 15, updatedAt: ts });
  const r1 = await db.put('questionResults', {
    id: 'res-19',
    submissionId: sub.id,
    orderIndex: 0,
    questionNo: '19',
    page: 1,
    anchorY: 320,
    verdict: 'partial',
    score: 6,
    maxScore: 10,
    status: 'needs_review',
    studentAnswerLatex: 'x=1, y=2',
    comment: '第(2)问漏解',
    wrongExcerptLatex: '解方程组',
    updatedAt: ts,
  });
  const r2 = await db.put('questionResults', {
    id: 'res-20',
    submissionId: sub.id,
    orderIndex: 1,
    questionNo: '20',
    page: 2,
    anchorY: 500,
    verdict: 'correct',
    score: 5,
    maxScore: 5,
    status: 'ok',
    studentAnswerLatex: '10',
    comment: '',
    updatedAt: ts,
  });

  // 2. 原地拆题：19 -> 19(1) + 19(2)
  const splitRes = await request('POST', `/results/${r1.id}/split`, {
    parts: [
      { questionNo: '19(1)', maxScore: 4, score: 4, verdict: 'correct' },
      { questionNo: '19(2)', maxScore: 6, score: 2, verdict: 'partial', comment: '步骤跳步' },
    ],
    autoRegrade: false,
  });
  expect(splitRes.statusCode).toBe(200);
  const splitRows = splitRes.json();
  expect(splitRows.map((x: { questionNo: string }) => x.questionNo)).toEqual(['19(1)', '19(2)']);

  // 3. 原地补漏题 + 合并 + 删除幽灵题
  const added = (
    await request('POST', `/submissions/${sub.id}/results`, {
      questionNo: '21',
      page: 2,
      maxScore: 8,
      score: 0,
      verdict: 'wrong',
      comment: '未作答',
    })
  ).json();
  expect(added.questionNo).toBe('21');

  const merged = (
    await request('POST', `/submissions/${sub.id}/results/merge`, {
      resultIds: [splitRows[0].id, splitRows[1].id],
      questionNo: '19',
    })
  ).json();
  expect(merged.questionNo).toBe('19');
  expect(merged.maxScore).toBe(10);
  expect(merged.score).toBe(6);

  expect((await request('DELETE', `/results/${added.id}`)).statusCode).toBe(204);
  expect((await db.list('questionResults', { submissionId: sub.id })).map((r) => r.questionNo)).toEqual(['19', '20']);

  // 4. 自由批改一键固化为标准试卷并绑定
  const promoted = (
    await request('POST', `/batches/${batch.id}/promote-paper`, { submissionId: sub.id, title: '固化卷' })
  ).json();
  expect(promoted.paper.title).toBe('固化卷');
  expect(promoted.questionCount).toBe(2);
  expect(promoted.matched).toBe(2);

  // 5. 试卷校对台：原地拆题 -> 自然题号排序 -> 合题
  const pDetail = (await request('GET', `/papers/${promoted.paper.id}`)).json();
  const q19 = pDetail.questions.find((q: { no: string }) => q.no === '19');
  const qSplit = (
    await request('POST', `/paper-questions/${q19.id}/split`, {
      parts: [
        { no: '19(2)', maxScore: 6, stemLatex: '求第二问' },
        { no: '19(1)', maxScore: 4, stemLatex: '求第一问' },
      ],
    })
  ).json();
  expect(qSplit).toHaveLength(2);
  const sortedQs = (await request('POST', `/papers/${promoted.paper.id}/questions/sort`)).json();
  expect(sortedQs.map((q: { no: string }) => q.no)).toEqual(['19(1)', '19(2)', '20']);
  const mergedQ = (
    await request('POST', `/papers/${promoted.paper.id}/questions/merge`, {
      questionIds: [sortedQs[0].id, sortedQs[1].id],
      no: '19',
    })
  ).json();
  expect(mergedQ.no).toBe('19');
  expect(mergedQ.maxScore).toBe(10);

  // 6. 零配置本地向量索引与检索 + 错题 mastered / bulk / 变式持久化
  await request('PATCH', '/me/prefs', { embeddingMode: 'local' });
  expect((await request('POST', `/papers/${promoted.paper.id}/index`)).statusCode).toBe(202);
  await wf.indexPaper(promoted.paper.id, true);
  const hybridHits = (
    await request('POST', '/questions/search', { q: '第一问', mode: 'hybrid', limit: 5 })
  ).json();
  expect(hybridHits.length).toBeGreaterThan(0);

  const m = (await request('POST', '/mistakes', { title: '函数最值错题', stemLatex: '求 f(x)=x^2-2x 最小值' })).json();
  expect(m.mastered).toBe(false);
  expect(m.similarItems).toEqual([]);
  expect(
    (await request('POST', '/mistakes/bulk', { ids: [m.id], action: 'master' })).json().updated,
  ).toBe(1);
  expect((await db.get('mistakes', m.id))?.mastered).toBe(true);

  // 7. 个人修改密码（验旧密、升级 authVersion、当前 Cookie 刷新不掉线）
  expect(
    (await request('PATCH', '/me/password', { oldPassword: 'wrong-password', newPassword: 'new-password-1234' }))
      .statusCode,
  ).toBe(401);
  const pwRes = await request('PATCH', '/me/password', {
    oldPassword: pass,
    newPassword: 'new-password-1234',
  });
  expect(pwRes.statusCode).toBe(200);
  expect(pwRes.headers['set-cookie']).toBeDefined();
  expect((await db.get('users', 'owner'))?.authVersion).toBe(2);
  expect(r2.questionNo).toBe('20');
});

it('enforces P1 invariants: isolated promote assets, versioned server undo, contiguous merge, split rollback, vector space isolation, callId dedup, and bulk ownership', async () => {
  const { request, db, storage, jobs } = f;
  const ts = new Date().toISOString();

  // P1 #1: 固化试卷独立复制源文件和页图；删试卷后原答卷源文件不受影响
  const batch = (await request('POST', '/batches', { title: '固化资产隔离测试' })).json();
  const sub = (
    await request('POST', `/batches/${batch.id}/submissions`, {
      label: '王五',
      files: [{ name: 'p1.jpg', mime: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64') }],
    })
  ).json();
  await storage.set(pageKey('submission', sub.id, 1, 'preview'), Buffer.from('preview-jpg'));
  await storage.set(pageKey('submission', sub.id, 1, 'full'), Buffer.from('full-jpg'));
  await db.put('submissions', { ...sub, status: 'done', pageCount: 1, totalScore: 0, maxScore: 15, updatedAt: ts });

  const q1 = await db.put('questionResults', {
    id: 'r-q1',
    submissionId: sub.id,
    orderIndex: 0,
    questionNo: '1',
    page: 1,
    verdict: 'review',
    score: null,
    maxScore: 5,
    status: 'needs_review',
    studentAnswerLatex: 'x=2',
    comment: '待核',
    wrongExcerptLatex: '解方程',
    aiMeta: { callId: 'call-win-1', model: 'm', durationMs: 1000, inputTokens: 500, outputTokens: 200, costUsd: 0.01 },
    updatedAt: ts,
  });
  const q2 = await db.put('questionResults', {
    id: 'r-q2',
    submissionId: sub.id,
    orderIndex: 1,
    questionNo: '2',
    page: 1,
    verdict: 'wrong',
    score: 0,
    maxScore: 5,
    status: 'ok',
    studentAnswerLatex: '0',
    comment: '算错',
    wrongExcerptLatex: '求极限',
    aiMeta: { callId: 'call-win-1', model: 'm', durationMs: 1000, inputTokens: 500, outputTokens: 200, costUsd: 0.01 },
    updatedAt: ts,
  });
  const q3 = await db.put('questionResults', {
    id: 'r-q3',
    submissionId: sub.id,
    orderIndex: 2,
    questionNo: '3',
    page: 1,
    verdict: 'wrong',
    score: 0,
    maxScore: 5,
    status: 'ok',
    studentAnswerLatex: '3',
    comment: '漏根',
    wrongExcerptLatex: '求导',
    aiMeta: { callId: 'call-win-1', model: 'm', durationMs: 1000, inputTokens: 500, outputTokens: 200, costUsd: 0.01 },
    updatedAt: ts,
  });

  // P1 #10: 3 题共享同一 callId，管理员用量统计只计 1 倍（700 tokens，而非 2100）
  const adminUsers = (await request('GET', '/admin/users')).json();
  const ownerStat = adminUsers.find((u: { id: string }) => u.id === 'owner').stats;
  expect(ownerStat.totalTokens).toBe(700);
  expect(ownerStat.estimatedCostUsd).toBeCloseTo(0.01, 6);

  // P1 #3: 拒绝合并隔题（第 1 题与第 3 题不相邻）
  expect(
    (await request('POST', `/submissions/${sub.id}/results/merge`, { resultIds: [q1.id, q3.id] })).statusCode,
  ).toBe(400);

  // P1 #2: 服务端带版本 Undo（精确还原 score=null 及被删错题的 mastered/similarItems/corrections，旧 token 不可覆盖新改判）
  const p1Res = await request('PATCH', `/results/${q1.id}`, { verdict: 'correct', score: 5 });
  expect(p1Res.statusCode).toBe(200);
  const undoToken1 = p1Res.headers['x-undo-token'] as string;
  expect(undoToken1).toBeTruthy();
  expect((await db.get('submissions', sub.id))?.totalScore).toBe(5);
  const undo1 = await request('POST', `/results/${q1.id}/undo`, { token: undoToken1 });
  expect(undo1.statusCode).toBe(200);
  expect(undo1.json().score).toBeNull();
  expect(undo1.json().verdict).toBe('review');
  expect(undo1.json().status).toBe('needs_review');
  expect((await db.get('submissions', sub.id))?.totalScore).toBe(0);

  // 带丰富元数据的错题判满分后撤销：必须原样恢复 mastered / similarItems / corrections
  const origMistake = await db.put('mistakes', {
    id: 'm-keep-meta',
    ownerId: 'owner',
    questionResultId: q2.id,
    title: '重要错题',
    stemLatex: '求极限',
    studentWrongLatex: '0',
    analysisLatex: '算错',
    mastered: true,
    favorite: true,
    corrections: [{ createdAt: ts, answer: '1', note: '已复盘' }],
    similarItems: [{ createdAt: ts, stemLatex: '变式1', answerLatex: '2', analysisLatex: '解析' }],
    normalizedText: '求极限',
    createdAt: ts,
    updatedAt: ts,
  });
  const markCorrect = await request('PATCH', `/results/${q2.id}`, { verdict: 'correct', score: 5 });
  const undoToken2 = markCorrect.headers['x-undo-token'] as string;
  expect(await db.get('mistakes', origMistake.id)).toBeUndefined();
  expect((await request('POST', `/results/${q2.id}/undo`, { token: undoToken2 })).statusCode).toBe(200);
  const restoredMistake = await db.get('mistakes', origMistake.id);
  expect(restoredMistake?.mastered).toBe(true);
  expect(restoredMistake?.favorite).toBe(true);
  expect(restoredMistake?.similarItems).toHaveLength(1);
  expect(restoredMistake?.corrections).toHaveLength(1);

  // 旧 token 不能覆盖之后的新改判
  const firstEdit = await request('PATCH', `/results/${q2.id}`, { score: 3 });
  const staleToken = firstEdit.headers['x-undo-token'] as string;
  await request('PATCH', `/results/${q2.id}`, { score: 4 });
  expect((await request('POST', `/results/${q2.id}/undo`, { token: staleToken })).statusCode).toBe(409);
  expect((await db.get('questionResults', q2.id))?.score).toBe(4);

  // P1 #1: 固化并删除试卷，原答卷源文件仍完整存在且新试卷可独立读原图
  const promoted = (await request('POST', `/batches/${batch.id}/promote-paper`, { submissionId: sub.id })).json();
  expect(promoted.paper.sourceFiles[0].key).not.toBe(sub.sourceFiles[0].key);
  expect(promoted.paper.pageCount).toBe(1);
  expect((await request('GET', `/papers/${promoted.paper.id}/pages/1?resolution=preview`)).statusCode).toBe(200);
  expect((await request('DELETE', `/papers/${promoted.paper.id}`)).statusCode).toBe(204);
  expect(storage.has(sub.sourceFiles[0].key)).toBe(true);
  expect(storage.has(promoted.paper.sourceFiles[0].key)).toBe(false);

  // P1 #7: 向量空间隔离（只命中同 embeddingSpace 的记录）
  const pIso = await db.put('papers', {
    id: 'p-iso',
    ownerId: 'owner',
    title: '空间隔离卷',
    sourceFiles: sub.sourceFiles,
    status: 'done',
    createdAt: ts,
    updatedAt: ts,
  });
  await db.put('paperQuestions', {
    id: 'pq-ext',
    paperId: pIso.id,
    ownerId: 'owner',
    orderIndex: 0,
    no: '1',
    stemLatex: '无关内容甲',
    normalizedText: '无关内容甲',
    embedding: [1, ...Array(1535).fill(0)],
    embeddingSpace: 'ext:other:model',
    createdAt: ts,
    updatedAt: ts,
  });
  await db.put('paperQuestions', {
    id: 'pq-local',
    paperId: pIso.id,
    ownerId: 'owner',
    orderIndex: 1,
    no: '2',
    stemLatex: '二次函数最值',
    normalizedText: '二次函数最值',
    embedding: null,
    embeddingSpace: '',
    createdAt: ts,
    updatedAt: ts,
  });
  await request('PATCH', '/me/prefs', { embeddingMode: 'local' });
  await f.wf.indexRow('paperQuestions', 'pq-local', true);
  const hits = (
    await request('POST', '/questions/search', { q: '二次函数最值', mode: 'hybrid', paperId: pIso.id, limit: 5 })
  ).json();
  expect(hits.map((x: { id: string }) => x.id)).toEqual(['pq-local']);

  // P2 #6: 管理员批量移专题也不可跨所有者混绑
  await db.put('users', {
    id: 't2',
    username: 'teacher_two',
    role: 'teacher',
    passwordHash: await hashPassword('another-password-123'),
    prefs: {},
    createdAt: ts,
  });
  const t2Topic = await db.put('topics', { id: 'topic-t2', ownerId: 't2', title: '他人专题', createdAt: ts });
  expect(
    (await request('POST', '/mistakes/bulk', { ids: [origMistake.id], action: 'add_topic', topicId: t2Topic.id }))
      .statusCode,
  ).toBe(403);

  expect(jobs.length).toBeGreaterThanOrEqual(0);
});

it('compensates all unqueued split parts when dispatcher fails mid-batch and blocks stale self password overwrite', async () => {
  const { db, wf, at } = f;
  let enqueueCount = 0;
  const app = await buildApi({
    workflow: wf,
    dispatcher: {
      enqueue: async () => {
        enqueueCount++;
        if (enqueueCount === 2) throw new Error('redis down');
      },
    },
    box: new SecretBox('aa'.repeat(32)),
    origin: 'https://tiji.test',
    passwordVerifier: async (plain, hash) => {
      // 模拟旧密码验证耗时期间管理员并发重置了密码并递增 authVersion
      if (plain === 'race-old-pass') {
        const cur = (await db.get('users', 'owner'))!;
        await db.put('users', { ...cur, authVersion: cur.authVersion + 1, passwordHash: 'admin-reset-hash' });
        return true;
      }
      return plain === hash;
    },
  });
  try {
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v2/auth/login',
      headers: { origin: 'https://tiji.test' },
      payload: { username: 'owner', password: (await db.get('users', 'owner'))!.passwordHash },
    });
    const headers = { cookie: 'hongbi_session=' + loginRes.cookies[0].value, origin: 'https://tiji.test' };
    const b = await db.put('batches', { id: 'b-split', ownerId: 'owner', title: 'B', createdAt: at });
    const s = await db.put('submissions', {
      id: 's-split',
      batchId: b.id,
      label: 'S',
      sourceFiles: [{ key: 'k', mime: 'image/jpeg', name: 'a.jpg', bytes: 10 }],
      status: 'done',
      pageCount: 1,
      createdAt: at,
      updatedAt: at,
    });
    const r = await db.put('questionResults', {
      id: 'r-split',
      submissionId: s.id,
      orderIndex: 0,
      questionNo: '19',
      page: 1,
      verdict: 'partial',
      score: 5,
      maxScore: 12,
      status: 'ok',
      updatedAt: at,
    });

    // P1 #4: 拆 3 小问，第 2 次 enqueue 抛错 -> 第 2、3 小问均必须退出 regrading，绝不留无任务孤儿
    const splitRes = await app.inject({
      method: 'POST',
      url: `/api/v2/results/${r.id}/split`,
      headers,
      payload: {
        parts: [
          { questionNo: '19(1)', maxScore: 4 },
          { questionNo: '19(2)', maxScore: 4 },
          { questionNo: '19(3)', maxScore: 4 },
        ],
        autoRegrade: true,
      },
    });
    expect(splitRes.statusCode).toBe(503);
    const afterRows = (await db.list('questionResults', { submissionId: s.id })).sort((x, y) => x.orderIndex - y.orderIndex);
    expect(afterRows.map((x) => x.status)).toEqual(['regrading', 'needs_review', 'needs_review']);

    // P1 #4: 补漏题开启自动重批但队列抛错 503 -> 新题回退 needs_review 且旧导出 PDF 在 finally 中被删除清理
    f.storage.set('exports/stale-add.pdf', Buffer.from('%PDF-old'));
    await db.put('submissions', { ...(await db.get('submissions', s.id))!, exportKey: 'exports/stale-add.pdf' });
    enqueueCount = 1; // 让下一次 enqueue 立即抛 redis down
    const addFailRes = await app.inject({
      method: 'POST',
      url: `/api/v2/submissions/${s.id}/results`,
      headers,
      payload: { questionNo: '25', page: 1, maxScore: 5, autoRegrade: true },
    });
    expect(addFailRes.statusCode).toBe(503);
    expect(f.storage.has('exports/stale-add.pdf')).toBe(false);
    expect((await db.list('questionResults', { submissionId: s.id })).find((x) => x.questionNo === '25')?.status).toBe(
      'needs_review',
    );

    // P1 #6: 旧密码刚验证完期间管理员重置了密码 -> 锁内检测到 authVersion 变化，必须 409 拒绝覆盖
    const racePw = await app.inject({
      method: 'PATCH',
      url: '/api/v2/me/password',
      headers,
      payload: { oldPassword: 'race-old-pass', newPassword: 'user-overwrite-1234' },
    });
    expect(racePw.statusCode).toBe(409);
    expect((await db.get('users', 'owner'))?.passwordHash).toBe('admin-reset-hash');
  } finally {
    await app.close();
  }
});

it('closes round-2 counterexamples: promote rollback on page copy error, undo conflict after mistake correction, split enqueue resilience on export delete error, embeddingSpace preservation, and off-mode rerank fallback', async () => {
  const { request, db, storage, wf, jobs } = f;
  const ts = new Date().toISOString();

  // 1. 固化时第 1 页 full 写入失败：必须整次失败并清理全部已写 originals/paper/ 与 preview，绝不产出 pageCount=0 的 done 试卷
  const b1 = (await request('POST', '/batches', { title: '固化失败回滚测试' })).json();
  const s1 = (
    await request('POST', `/batches/${b1.id}/submissions`, {
      label: '赵六',
      files: [{ name: 'p1.jpg', mime: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64') }],
    })
  ).json();
  storage.set(pageKey('submission', s1.id, 1, 'preview'), Buffer.from('p1-prev'));
  storage.set(pageKey('submission', s1.id, 1, 'full'), Buffer.from('p1-full'));
  await db.put('submissions', { ...s1, status: 'done', pageCount: 2, totalScore: 5, maxScore: 5, updatedAt: ts });
  await db.put('questionResults', {
    id: 'r-p1',
    submissionId: s1.id,
    orderIndex: 0,
    questionNo: '1',
    page: 1,
    verdict: 'correct',
    score: 5,
    maxScore: 5,
    status: 'ok',
    updatedAt: ts,
  });
  const origPut = wf.deps.storage.put;
  wf.deps.storage.put = async (key, data) => {
    await origPut(key, data);
    // 模拟已落盘但写入确认丢失：写入前已登记目标键，回滚必须连同 p-1-full.jpg 一并清理干净
    if (key.includes('/p-1-full.jpg')) throw new Error('ack lost after write');
  };
  try {
    const keysBefore = new Set(storage.keys());
    const failPromote = await request('POST', `/batches/${b1.id}/promote-paper`, { submissionId: s1.id });
    expect(failPromote.statusCode).toBeGreaterThanOrEqual(400);
    expect([...storage.keys()].filter((k) => !keysBefore.has(k))).toEqual([]);
    expect((await db.get('batches', b1.id))?.paperId).toBeNull();
  } finally {
    wf.deps.storage.put = origPut;
  }

  // 2. 固定时钟在同一毫秒：改判部分分 -> 在错题本新增订正 -> Undo 必须 409 拒绝且保留订正记录
  const r2 = await db.put('questionResults', {
    id: 'r-undo-corr',
    submissionId: s1.id,
    orderIndex: 1,
    questionNo: '2',
    page: 1,
    verdict: 'correct',
    score: 5,
    maxScore: 5,
    status: 'ok',
    updatedAt: ts,
  });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
  let tokenAfterPartial = '';
  let createdMistakeId = '';
  try {
    const toPartial = await request('PATCH', `/results/${r2.id}`, { verdict: 'partial', score: 2 });
    expect(toPartial.statusCode).toBe(200);
    tokenAfterPartial = toPartial.headers['x-undo-token'] as string;
    const [createdMistake] = await db.list('mistakes', { questionResultId: r2.id });
    expect(createdMistake).toBeDefined();
    createdMistakeId = createdMistake.id;
    // 同一毫秒内新增订正，零等待
    expect(
      (await request('POST', `/mistakes/${createdMistake.id}/corrections`, { answer: '正确步骤 x=2' })).statusCode,
    ).toBe(200);
    // 同一毫秒内 Undo 必须 409 且订正记录仍为 1 条
    expect((await request('POST', `/results/${r2.id}/undo`, { token: tokenAfterPartial })).statusCode).toBe(409);
    expect((await db.get('mistakes', createdMistake.id))?.corrections).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
  expect(createdMistakeId).toBeTruthy();

  // 3. 拆题时删除旧导出 PDF 失败：不得影响 autoRegrade 全部小问正常入队
  await db.put('submissions', { ...(await db.get('submissions', s1.id))!, exportKey: 'exports/old.pdf', updatedAt: ts });
  const origDel = wf.deps.storage.delete;
  wf.deps.storage.delete = async (key) => {
    if (key === 'exports/old.pdf') throw new Error('s3 transient delete error');
    return origDel(key);
  };
  const jobsBefore = jobs.length;
  try {
    const splitOk = await request('POST', `/results/${r2.id}/split`, {
      parts: [
        { questionNo: '2(1)', maxScore: 2 },
        { questionNo: '2(2)', maxScore: 3 },
      ],
      autoRegrade: true,
    });
    expect(splitOk.statusCode).toBe(200);
    expect(jobs.slice(jobsBefore).filter((j) => j.type === 'regrade_question')).toHaveLength(2);
  } finally {
    wf.deps.storage.delete = origDel;
  }

  // 4. 编辑题目解析（题干未变）必须保留原 embeddingSpace，不重置为空串
  const pKeep = await db.put('papers', {
    id: 'p-keep-space',
    ownerId: 'owner',
    title: '空间保持卷',
    sourceFiles: s1.sourceFiles,
    status: 'done',
    createdAt: ts,
    updatedAt: ts,
  });
  const qKeep = await db.put('paperQuestions', {
    id: 'pq-keep-space',
    paperId: pKeep.id,
    ownerId: 'owner',
    orderIndex: 0,
    no: '1',
    stemLatex: '二次函数最值',
    normalizedText: '二次函数最值',
    embedding: [1, ...Array(1535).fill(0)],
    embeddingSpace: 'local-sha256-1536',
    createdAt: ts,
    updatedAt: ts,
  });
  const patchedQ = (await request('PATCH', `/paper-questions/${qKeep.id}`, { analysisLatex: '补充新解析' })).json();
  expect(patchedQ.embedding).toHaveLength(1536);
  expect(patchedQ.embeddingSpace).toBe('local-sha256-1536');

  // 5. embeddingMode === 'off' 时，mode='rerank' 同样降级为纯关键词检索，绝不调用聊天模型精排
  await db.put('paperQuestions', {
    id: 'pq-keep-space-2',
    paperId: pKeep.id,
    ownerId: 'owner',
    orderIndex: 1,
    no: '2',
    stemLatex: '二次函数对称轴',
    normalizedText: '二次函数对称轴',
    createdAt: ts,
    updatedAt: ts,
  });
  await request('PATCH', '/me/prefs', { embeddingMode: 'off' });
  const rerankSpy = vi.spyOn(wf, 'rerank');
  const offRes = await request('POST', '/questions/search', { q: '二次函数', mode: 'rerank', paperId: pKeep.id });
  expect(offRes.statusCode).toBe(200);
  expect(offRes.json().length).toBeGreaterThanOrEqual(2);
  expect(rerankSpy).not.toHaveBeenCalled();
  rerankSpy.mockRestore();
});
