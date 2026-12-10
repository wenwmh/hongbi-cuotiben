import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRepositories } from '@hongbi/db';
import { hashPassword, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import { LocalEvents, Workflow, now } from '@hongbi/worker';
import type { Job } from '@hongbi/worker';
import { buildApi } from './index.js';

const ORIGIN = 'https://hongbi.test';

function makePng(width: number, height: number): Buffer {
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
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG_BYTES = makePng(200, 200);
const JPEG_BYTES = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.from('synthetic-cropped-figure-jpeg'),
]);

const appsToClose: Array<Awaited<ReturnType<typeof buildApi>>> = [];
afterEach(async () => {
  while (appsToClose.length) {
    await appsToClose.pop()!.close();
  }
});

async function setupApi() {
  const db = new MemoryRepositories();
  const at = now();
  const storage = new Map<string, Buffer>();
  const jobs: Job[] = [];
  const py = new PyToolsClient('http://unused');
  vi.spyOn(py, 'render').mockResolvedValue({
    page_count: 1,
    pages: [
      {
        page: 1,
        width: 200,
        height: 200,
        rotation: 0,
        matrix: [1, 0, 0, 1, 0, 0],
        preview: PNG_BYTES.toString('base64'),
        full: PNG_BYTES.toString('base64'),
      },
    ],
  });

  const workflow = new Workflow({
    db,
    py,
    storage: {
      get: async (k) => {
        const v = storage.get(k);
        if (!v) throw Object.assign(new Error('not found'), { code: 'ENOENT' });
        return v;
      },
      put: async (k, v) => {
        storage.set(k, Buffer.from(v));
      },
      delete: async (k) => {
        storage.delete(k);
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
    client: () => async () => ({ results: [] }),
  });

  const app = await buildApi({
    workflow,
    dispatcher: { enqueue: async (j) => void jobs.push(j) },
    box: new SecretBox('bb'.repeat(32)),
    origin: ORIGIN,
  });
  appsToClose.push(app);

  async function createUser(username: string, role: 'teacher' | 'student') {
    const id = randomUUID();
    await db.put('users', {
      id,
      username,
      role,
      passwordHash: await hashPassword('Password1234!'),
      prefs: {},
      createdAt: at,
    });
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: ORIGIN },
      payload: { username, password: 'Password1234!' },
    });
    expect(loginRes.statusCode).toBe(200);
    const cookie = loginRes.headers['set-cookie'] as string;
    const req = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
      app.inject({
        method,
        url,
        headers: { origin: ORIGIN, cookie },
        ...(payload ? { payload } : {}),
      });
    return { id, req };
  }

  return { app, db, storage, jobs, at, createUser };
}

it('serves authenticated /figure endpoints with nosniff + private cache and enforces cross-user 403 isolation', async () => {
  const { db, storage, at, createUser } = await setupApi();
  const teacherA = await createUser('teacher_fig_a', 'teacher');
  const teacherB = await createUser('teacher_fig_b', 'teacher');
  const studentA = await createUser('student_fig_a', 'student');
  const studentB = await createUser('student_fig_b', 'student');

  storage.set('papers/p1/figures/q1.jpg', JPEG_BYTES);
  storage.set('mistakes/cropped/m1.jpg', JPEG_BYTES);
  storage.set('mistakes/cropped/ms1.jpg', JPEG_BYTES);

  await db.put('papers', {
    id: 'p1',
    ownerId: teacherA.id,
    title: '几何专练卷',
    sourceKind: 'draft',
    sourceFiles: [{ key: 'orig-p1', mime: 'image/png', name: 'p1.png', bytes: 10 }],
    status: 'done',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('paperQuestions', {
    id: 'q1',
    paperId: 'p1',
    ownerId: teacherA.id,
    orderIndex: 0,
    no: '1',
    stemLatex: '如图求角度',
    figureImageKey: 'papers/p1/figures/q1.jpg',
    figureMode: 'auto',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('mistakes', {
    id: 'm1',
    ownerId: teacherA.id,
    title: '第 1 题',
    stemLatex: '如图求角度',
    figureImageKey: 'mistakes/cropped/m1.jpg',
    figureMode: 'image',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('mistakes', {
    id: 'ms1',
    ownerId: studentA.id,
    title: '第 1 题',
    stemLatex: '如图求角度',
    figureImageKey: 'mistakes/cropped/ms1.jpg',
    figureMode: 'image',
    createdAt: at,
    updatedAt: at,
  });

  // 1. PaperQuestion figure: owner OK, other teacher 403, student 403
  const pqOk = await teacherA.req('GET', '/api/papers/p1/questions/q1/figure');
  expect(pqOk.statusCode).toBe(200);
  expect(pqOk.headers['x-content-type-options']).toBe('nosniff');
  expect(pqOk.headers['cache-control']).toBe('private, max-age=300');
  expect(pqOk.headers['content-type']).toContain('image/jpeg');
  expect(pqOk.rawPayload).toEqual(JPEG_BYTES);
  expect((await teacherB.req('GET', '/api/papers/p1/questions/q1/figure')).statusCode).toBe(403);
  expect((await studentA.req('GET', '/api/papers/p1/questions/q1/figure')).statusCode).toBe(403);

  // 2. Teacher mistake figure: owner OK, other teacher 403
  const mOk = await teacherA.req('GET', '/api/mistakes/m1/figure');
  expect(mOk.statusCode).toBe(200);
  expect(mOk.headers['x-content-type-options']).toBe('nosniff');
  expect(mOk.headers['cache-control']).toBe('private, max-age=300');
  expect((await teacherB.req('GET', '/api/mistakes/m1/figure')).statusCode).toBe(403);

  // 3. Student mistake figure: owner OK, other student 403, teacher 403
  const smOk = await studentA.req('GET', '/api/student/mistakes/ms1/figure');
  expect(smOk.statusCode).toBe(200);
  expect(smOk.headers['x-content-type-options']).toBe('nosniff');
  expect(smOk.headers['cache-control']).toBe('private, max-age=300');
  expect((await studentB.req('GET', '/api/student/mistakes/ms1/figure')).statusCode).toBe(403);
  expect((await teacherA.req('GET', '/api/student/mistakes/ms1/figure')).statusCode).toBe(403);

  // 4. PATCH /api/papers/:id/questions/:qid updates figureMode without wiping figureImageKey
  const patchQ = await teacherA.req('PATCH', '/api/papers/p1/questions/q1', { figureMode: 'svg' });
  expect(patchQ.statusCode).toBe(200);
  expect(patchQ.json()).toMatchObject({ figureMode: 'svg', figureImageKey: 'papers/p1/figures/q1.jpg' });

  // 5. GET /api/papers?sourceKind=draft|library and PATCH /api/papers/:id draft -> library
  expect((await teacherA.req('GET', '/api/papers?sourceKind=draft')).json()).toHaveLength(1);
  expect((await teacherA.req('GET', '/api/papers?sourceKind=library')).json()).toHaveLength(0);
  const promoteDraft = await teacherA.req('PATCH', '/api/papers/p1', { sourceKind: 'library' });
  expect(promoteDraft.statusCode).toBe(200);
  expect(promoteDraft.json().sourceKind).toBe('library');
  expect((await teacherA.req('GET', '/api/papers?sourceKind=draft')).json()).toHaveLength(0);
  expect((await teacherA.req('GET', '/api/papers?sourceKind=library')).json()).toHaveLength(1);
});

it('supports POST /batches/:id/promote-paper with extractWithAi + overrideSourceFiles and propagates figures on student assignment return', async () => {
  const { db, storage, jobs, at, createUser } = await setupApi();
  const teacher = await createUser('teacher_prom', 'teacher');
  const stu = await createUser('student_prom', 'student');

  storage.set('sub-orig-1', PNG_BYTES);
  storage.set('mistakes/cropped/teacher-fig.jpg', JPEG_BYTES);

  await db.put('batches', { id: 'b-prom', ownerId: teacher.id, title: '期中测验', createdAt: at });
  await db.put('submissions', {
    id: 's-prom',
    batchId: 'b-prom',
    label: '李华',
    sourceFiles: [{ key: 'sub-orig-1', mime: 'image/png', name: 'lihua.png', bytes: PNG_BYTES.length }],
    status: 'done',
    pageCount: 1,
    createdAt: at,
    updatedAt: at,
  });

  // 1. promote-paper with extractWithAi: true + overrideSourceFiles
  const promRes = await teacher.req('POST', '/api/batches/b-prom/promote-paper', {
    title: '期中测验空白原卷',
    subject: '数学',
    extractWithAi: true,
    sourceKind: 'library',
    overrideSourceFiles: [{ name: 'clean.png', mime: 'image/png', data: PNG_BYTES.toString('base64') }],
  });
  expect(promRes.statusCode).toBe(201);
  const promBody = promRes.json();
  expect(promBody.paper.status).toBe('queued');
  expect(promBody.paper.sourceKind).toBe('library');
  expect(promBody.batch.paperId).toBe(promBody.paper.id);
  expect(jobs).toContainEqual({ type: 'extract_paper', id: promBody.paper.id });

  // 2. Assignment return syncs teacher cropped figureImageKey to student mistake
  await db.put('classes', { id: 'c1', ownerId: teacher.id, name: '高一1班', code: '123456', createdAt: at });
  await db.put('memberships', { id: 'mem1', classId: 'c1', studentId: stu.id, joinedAt: at });
  await db.put('batches', { id: 'b-asgn', ownerId: teacher.id, classId: 'c1', title: '作业1', createdAt: at });
  await db.put('assignments', {
    id: 'asgn1',
    ownerId: teacher.id,
    classId: 'c1',
    batchId: 'b-asgn',
    title: '作业1',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('submissions', {
    id: 's-asgn',
    batchId: 'b-asgn',
    studentId: stu.id,
    label: 'student_prom',
    sourceFiles: [{ key: 'sub-orig-1', mime: 'image/png', name: 'stu.png', bytes: PNG_BYTES.length }],
    status: 'done',
    pageCount: 1,
    totalScore: 0,
    maxScore: 5,
    needsReviewCount: 0,
    createdAt: at,
    updatedAt: at,
  });
  await db.put('assignmentSubmissions', {
    id: 'as1',
    assignmentId: 'asgn1',
    studentId: stu.id,
    submissionId: 's-asgn',
    files: [{ key: 'sub-orig-1', mime: 'image/png', name: 'stu.png', bytes: PNG_BYTES.length }],
    state: 'graded',
    submittedAt: at,
    updatedAt: at,
  });
  await db.put('questionResults', {
    id: 'qr-asgn',
    submissionId: 's-asgn',
    orderIndex: 0,
    questionNo: '5',
    page: 1,
    pages: [1],
    verdict: 'wrong',
    score: 0,
    maxScore: 5,
    status: 'ok',
    studentAnswerLatex: '4',
    comment: '看错坐标',
    wrongExcerptLatex: '如图求交点坐标',
    updatedAt: at,
  });
  await db.put('mistakes', {
    id: 'm-teacher-asgn',
    ownerId: teacher.id,
    questionResultId: 'qr-asgn',
    title: '第 5 题',
    stemLatex: '如图求交点坐标',
    figureImageKey: 'mistakes/cropped/teacher-fig.jpg',
    figureMode: 'image',
    createdAt: at,
    updatedAt: at,
  });

  const retRes = await teacher.req('POST', '/api/assignments/asgn1/return', {});
  expect(retRes.statusCode).toBe(200);
  expect(retRes.json().returnedIds).toEqual([stu.id]);

  const stuMistakesRes = await stu.req('GET', '/api/student/mistakes');
  expect(stuMistakesRes.statusCode).toBe(200);
  const stuMistakes = stuMistakesRes.json();
  expect(stuMistakes).toHaveLength(1);
  expect(stuMistakes[0].hasFigureImage).toBe(true);

  const stuFigRes = await stu.req('GET', `/api/student/mistakes/${stuMistakes[0].id}/figure`);
  expect(stuFigRes.statusCode).toBe(200);
  expect(stuFigRes.rawPayload).toEqual(JPEG_BYTES);
});
