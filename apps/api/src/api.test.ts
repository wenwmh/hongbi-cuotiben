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
  return { db, app, request, headers, jobs, wf, events, at, storage, py };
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
  await db.put('paperQuestions', { ...q, embedding: [1, ...Array(1535).fill(0)] });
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
