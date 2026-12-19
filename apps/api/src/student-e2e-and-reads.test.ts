import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRepositories, migrate, pgFromEnv, type PgRepositories } from '@hongbi/db';
import { hashPassword, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import { LocalEvents, Workflow, now } from '@hongbi/worker';
import { buildApi } from './index.js';

const ORIGIN = 'https://hongbi.test';
const PNG_BYTES = Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'),
  Buffer.from('synthetic-png-payload-for-student-e2e'),
]);
const JPEG_BYTES = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.from('synthetic-jpeg-payload-for-student-e2e'),
]);

const SAMPLE_SOURCE_FILES = [
  { key: 'orig.pdf', name: 'orig.pdf', mime: 'application/pdf' as const, bytes: 128 },
];

function makeStorage(map = new Map<string, Buffer>()) {
  return {
    map,
    store: {
      put: async (key: string, data: Buffer) => {
        map.set(key, Buffer.from(data));
      },
      get: async (key: string) => {
        const v = map.get(key);
        if (!v) throw new Error(`missing:${key}`);
        return v;
      },
      delete: async (key: string) => {
        map.delete(key);
      },
    },
  };
}

describe('AI 矢量重绘与 Word 导入服务端真取消 + 学生端完整闭环', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('AI 矢量重绘：客户端中途真实中止 HTTP 连接时，后端透传 signal 且严禁写库覆盖原图', async () => {
    const db = new MemoryRepositories();
    const { store: storage } = makeStorage();
    const py = new PyToolsClient('http://unused');
    const events = new LocalEvents();
    const box = new SecretBox('a'.repeat(64));
    const at = now();

    const teacherId = 'teacher-redraw-abort';
    await db.put('users', {
      id: teacherId,
      username: 'teacher_redraw_abort',
      role: 'teacher',
      passwordHash: await hashPassword('Password123456!'),
      prefs: {},
      createdAt: at,
    });

    const originalSvg = '<svg viewBox="0 0 20 20"><rect width="10" height="10"/></svg>';
    const poolQ = await db.put('questions', {
      id: 'q-redraw-abort',
      ownerId: teacherId,
      subject: '数学',
      kind: 'written',
      stemLatex: '如图，求三角形面积。',
      figureKind: 'geometry',
      figureMode: 'svg',
      figureSvg: originalSvg,
      normalizedText: '如图 求三角形面积',
      poolStatus: 'verified',
      createdAt: at,
      updatedAt: at,
    });

    let askStartedResolve!: () => void;
    const askStarted = new Promise<void>((r) => {
      askStartedResolve = r;
    });
    let observedAbortInAsk = false;
    let resolveDelayedAsk!: (v: unknown) => void;

    const workflow = new Workflow({
      db,
      storage,
      py,
      events,
      resolveModel: async () => ({
        provider: 'openai',
        api: 'openai-completions',
        key: 'sk-test',
        baseUrl: 'https://mock.local/v1',
        model: 'mock-vision',
        admin: false,
        inputCost: 0,
        outputCost: 0,
      }),
      client: () =>
        (async ({ signal }: { signal?: AbortSignal }) => {
          signal?.addEventListener('abort', () => {
            observedAbortInAsk = true;
          });
          askStartedResolve();
          return new Promise((resolve) => {
            resolveDelayedAsk = resolve;
          });
        }) as unknown as ReturnType<Workflow['client']>,
    });

    const renderSpy = vi.spyOn(py, 'renderDiagram').mockResolvedValue({
      svg: '<svg viewBox="0 0 40 40"><circle cx="20" cy="20" r="15"/></svg>',
      tikz: '\\draw (0,0) circle (1);',
      width: 40,
      height: 40,
    });

    const app = await buildApi({
      workflow,
      dispatcher: { enqueue: async () => {} },
      box,
      origin: ORIGIN,
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const loginRes = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ username: 'teacher_redraw_abort', password: 'Password123456!' }),
      });
      expect(loginRes.status).toBe(200);
      const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';

      const controller = new AbortController();
      const redrawPromise = fetch(
        `http://127.0.0.1:${port}/api/questions/${poolQ.id}/redraw-figure`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: ORIGIN, cookie },
          body: JSON.stringify({ figureKind: 'geometry', instructions: '补充辅助线' }),
          signal: controller.signal,
        },
      );

      await askStarted;
      controller.abort();
      await expect(redrawPromise).rejects.toThrow();

      // 给服务端 socket close 事件一点调度时间，随后即使底层 LLM 返回结果也绝不能写入 DB
      await new Promise((r) => setTimeout(r, 80));
      expect(observedAbortInAsk).toBe(true);
      resolveDelayedAsk({
        diagramSpec: { kind: 'geometry', width: 200, height: 200, points: [] },
      });
      await new Promise((r) => setTimeout(r, 80));

      const after = await db.get('questions', poolQ.id);
      expect(after?.figureSvg).toBe(originalSvg);
      expect(after?.updatedAt).toBe(poolQ.updatedAt);
      expect(renderSpy).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('AI 矢量重绘：事务内多表同步阶段客户端取消时，COMMIT 前最后一道 assertNotAborted 拦截回滚绝不落库', async () => {
    const db = new MemoryRepositories();
    const { store: storage } = makeStorage();
    const py = new PyToolsClient('http://unused');
    const events = new LocalEvents();
    const box = new SecretBox('e'.repeat(64));
    const at = now();

    const teacherId = 'teacher-redraw-tx-abort';
    await db.put('users', {
      id: teacherId,
      username: 'teacher_redraw_tx_abort',
      role: 'teacher',
      passwordHash: await hashPassword('Password123456!'),
      prefs: {},
      createdAt: at,
    });

    const originalSvg = '<svg viewBox="0 0 20 20"><rect width="10" height="10"/></svg>';
    const poolQ = await db.put('questions', {
      id: 'q-redraw-tx-abort',
      ownerId: teacherId,
      subject: '数学',
      kind: 'written',
      stemLatex: '事务中取消重绘回归题。',
      figureKind: 'geometry',
      figureMode: 'svg',
      figureSvg: originalSvg,
      normalizedText: '事务中取消重绘回归题',
      poolStatus: 'verified',
      createdAt: at,
      updatedAt: at,
    });
    const paper = await db.put('papers', {
      id: 'paper-redraw-tx-abort',
      ownerId: teacherId,
      title: '事务中止测试卷',
      sourceKind: 'library',
      sourceFiles: SAMPLE_SOURCE_FILES,
      status: 'done',
      createdAt: at,
      updatedAt: at,
    });
    await db.put('paperItems', {
      id: 'pi-redraw-tx-abort',
      paperId: paper.id,
      questionId: poolQ.id,
      ownerId: teacherId,
      orderIndex: 0,
      no: '1',
      maxScore: 5,
      createdAt: at,
      updatedAt: at,
    });
    const pq = await db.put('paperQuestions', {
      id: 'pi-redraw-tx-abort',
      paperId: paper.id,
      questionId: poolQ.id,
      ownerId: teacherId,
      orderIndex: 0,
      no: '1',
      stemLatex: poolQ.stemLatex,
      figureKind: 'geometry',
      figureMode: 'svg',
      figureSvg: originalSvg,
      createdAt: at,
      updatedAt: at,
    });

    let syncEnteredResolve!: () => void;
    const syncEntered = new Promise<void>((r) => {
      syncEnteredResolve = r;
    });
    let releaseSync!: () => void;
    const syncGate = new Promise<void>((r) => {
      releaseSync = r;
    });

    const origTransaction = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementation((fn) =>
      origTransaction(async (tx) => {
        const origList = tx.list.bind(tx);
        let paused = false;
        tx.list = (async (table, filter) => {
          if (!paused && table === 'paperQuestions' && (filter as { questionId?: string })?.questionId === poolQ.id) {
            paused = true;
            syncEnteredResolve();
            await syncGate;
          }
          return origList(table, filter);
        }) as typeof tx.list;
        return fn(tx);
      }),
    );

    const workflow = new Workflow({
      db,
      storage,
      py,
      events,
      resolveModel: async () => ({
        provider: 'openai',
        api: 'openai-completions',
        key: 'sk-test',
        baseUrl: 'https://mock.local/v1',
        model: 'mock-vision',
        admin: false,
        inputCost: 0,
        outputCost: 0,
      }),
      client: () =>
        (async () => ({
          spec: {
            kind: 'geometry',
            points: [
              { id: 'A', op: 'coords', x: 0, y: 4 },
              { id: 'B', op: 'coords', x: -3, y: 0 },
              { id: 'C', op: 'coords', x: 3, y: 0 },
            ],
            segments: [
              { a: 'A', b: 'B' },
              { a: 'A', b: 'C' },
              { a: 'B', b: 'C' },
            ],
          },
        })) as unknown as ReturnType<Workflow['client']>,
    });

    vi.spyOn(py, 'renderDiagram').mockResolvedValue({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 280" width="360" height="280"><line x1="20" y1="240" x2="340" y2="240" stroke="#0F172A" stroke-width="1.6" /></svg>',
      tikz: '\\begin{tikzpicture}\\draw (0,0) -- (3,0);\\end{tikzpicture}',
      width: 360,
      height: 280,
    });

    const app = await buildApi({
      workflow,
      dispatcher: { enqueue: async () => {} },
      box,
      origin: ORIGIN,
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const loginRes = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ username: 'teacher_redraw_tx_abort', password: 'Password123456!' }),
      });
      expect(loginRes.status).toBe(200);
      const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';

      const controller = new AbortController();
      const redrawPromise = fetch(
        `http://127.0.0.1:${port}/api/questions/${poolQ.id}/redraw-figure`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: ORIGIN, cookie },
          body: JSON.stringify({ figureKind: 'geometry', instructions: '补充垂线' }),
          signal: controller.signal,
        },
      );

      await syncEntered;
      controller.abort();
      await expect(redrawPromise).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 80));
      releaseSync();
      await new Promise((r) => setTimeout(r, 80));

      expect((await db.get('questions', poolQ.id))?.figureSvg).toBe(originalSvg);
      expect((await db.get('paperQuestions', pq.id))?.figureSvg).toBe(originalSvg);
    } finally {
      await app.close();
    }
  });

  it('Word (.docx) 导入：客户端中途取消导入时，后端透传 signal、不写入孤儿试卷且清理已存对象', async () => {
    const db = new MemoryRepositories();
    const { store: storage, map: storageMap } = makeStorage();
    const py = new PyToolsClient('http://unused');
    const events = new LocalEvents();
    const box = new SecretBox('b'.repeat(64));
    const at = now();

    await db.put('users', {
      id: 'teacher-docx-abort',
      username: 'teacher_docx_abort',
      role: 'teacher',
      passwordHash: await hashPassword('Password123456!'),
      prefs: {},
      createdAt: at,
    });

    let extractStartedResolve!: () => void;
    const extractStarted = new Promise<void>((r) => {
      extractStartedResolve = r;
    });
    let observedExtractSignalAborted = false;
    let resolveExtract!: (v: Awaited<ReturnType<PyToolsClient['extractDocx']>>) => void;

    vi.spyOn(py, 'extractDocx').mockImplementation((_buf, signal) => {
      signal?.addEventListener('abort', () => {
        observedExtractSignalAborted = true;
      });
      extractStartedResolve();
      return new Promise((resolve) => {
        resolveExtract = resolve;
      });
    });

    const workflow = new Workflow({ db, storage, py, events, resolveModel: async () => undefined });
    const app = await buildApi({
      workflow,
      dispatcher: { enqueue: async () => {} },
      box,
      origin: ORIGIN,
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const loginRes = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ username: 'teacher_docx_abort', password: 'Password123456!' }),
      });
      expect(loginRes.status).toBe(200);
      const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';

      const controller = new AbortController();
      const importPromise = fetch(`http://127.0.0.1:${port}/api/papers/import-docx`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, cookie },
        body: JSON.stringify({
          title: '待取消的 Word 卷',
          subject: '数学',
          docx: { name: 'abort.docx', data: Buffer.from('PK\x03\x04fake').toString('base64') },
          useAi: false,
        }),
        signal: controller.signal,
      });

      await extractStarted;
      controller.abort();
      await expect(importPromise).rejects.toThrow();

      await new Promise((r) => setTimeout(r, 80));
      expect(observedExtractSignalAborted).toBe(true);
      resolveExtract({
        text: '1. 已知 $x=1$，求 $x+1$。',
        paragraphs: 1,
        images: [],
        stats: { mathCount: 2, imageCount: 0, skippedUnsupportedImages: 0 },
      });
      await new Promise((r) => setTimeout(r, 80));

      expect(await db.list('papers')).toHaveLength(0);
      expect(storageMap.size).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('学生端全闭环：交卷 -> 批改落库 -> 发还(showAnswers=false/true/撤回) -> 错题切片与图文订正/掌握', async () => {
    const db = new MemoryRepositories();
    const { store: storage, map: storageMap } = makeStorage();
    const py = new PyToolsClient('http://unused');
    const events = new LocalEvents();
    const box = new SecretBox('c'.repeat(64));
    const at = now();

    vi.spyOn(py, 'render').mockResolvedValue({
      page_count: 1,
      pages: [
        {
          page: 1,
          width: 800,
          height: 1200,
          rotation: 0,
          matrix: [1, 0, 0, 1, 0, 0],
          preview: JPEG_BYTES.toString('base64'),
          full: JPEG_BYTES.toString('base64'),
        },
      ],
    });
    vi.spyOn(py, 'pageCount').mockResolvedValue(1);

    const teacherId = 't-e2e';
    const studentId = 's-e2e';
    await db.put('users', {
      id: teacherId,
      username: 'teacher_e2e',
      role: 'teacher',
      passwordHash: await hashPassword('Password123456!'),
      prefs: {},
      createdAt: at,
    });
    await db.put('users', {
      id: studentId,
      username: 'student_e2e',
      role: 'student',
      passwordHash: await hashPassword('Password123456!'),
      prefs: {},
      createdAt: at,
    });

    const workflow = new Workflow({ db, storage, py, events, resolveModel: async () => undefined });
    const app = await buildApi({
      workflow,
      dispatcher: { enqueue: async () => {} },
      box,
      origin: ORIGIN,
    });

    const login = async (username: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { origin: ORIGIN },
        payload: { username, password: 'Password123456!' },
      });
      expect(res.statusCode).toBe(200);
      return res.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    };

    const tCookie = await login('teacher_e2e');
    const sCookie = await login('student_e2e');

    // 1. 建班 + 学生进班
    const clsRes = await app.inject({
      method: 'POST',
      url: '/api/classes',
      headers: { cookie: tCookie, origin: ORIGIN },
      payload: { name: '八年级(3)班' },
    });
    expect(clsRes.statusCode).toBe(201);
    const cls = clsRes.json() as { id: string; code: string };

    const joinRes = await app.inject({
      method: 'POST',
      url: '/api/student/classes/join',
      headers: { cookie: sCookie, origin: ORIGIN },
      payload: { classCode: cls.code },
    });
    expect(joinRes.statusCode).toBe(200);

    // 2. 布置在线作业
    const asgnRes = await app.inject({
      method: 'POST',
      url: '/api/assignments',
      headers: { cookie: tCookie, origin: ORIGIN },
      payload: {
        classId: cls.id,
        title: '勾股定理单元作业',
        description: '拍照上传解题过程与辅助线',
      },
    });
    expect(asgnRes.statusCode).toBe(201);
    const asgn = asgnRes.json() as { id: string; batchId: string };

    // 3. 学生选图交卷
    const submitRes = await app.inject({
      method: 'POST',
      url: `/api/student/assignments/${asgn.id}/submit`,
      headers: { cookie: sCookie, origin: ORIGIN },
      payload: {
        files: [{ name: 'page1.png', mime: 'image/png', data: PNG_BYTES.toString('base64') }],
        note: '已完成全部题目',
      },
    });
    expect(submitRes.statusCode).toBe(201);

    // 4. 模拟批改落库（带原卷辅助线切片 + 复合小问答案 + 错题）
    const [asRow] = await db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId });
    const subId = 'sub-e2e-1';
    const qId = 'q-e2e-1';
    const qrId = 'qr-e2e-1';
    const sliceKey = `submissions/${subId}/slices/1-test.webp`;
    storageMap.set(sliceKey, JPEG_BYTES);

    await db.put('questions', {
      id: qId,
      ownerId: teacherId,
      subject: '数学',
      kind: 'written',
      stemLatex: '在 $\\triangle ABC$ 中，$\\angle C = 90^\\circ$，求斜边 $AB$。',
      answerLatex: '$AB = 5$',
      analysisLatex: '由勾股定理 $AB = \\sqrt{3^2 + 4^2} = 5$。',
      parts: [
        {
          id: 'part-1',
          partNo: '(1)',
          kind: 'written',
          maxScore: 5,
          stemLatex: '求斜边长',
          answerLatex: '5',
          analysisLatex: '勾股定理直接计算',
          rubric: [],
          structuredOptions: [],
          optionLayout: 'auto',
          figureImageKey: null,
          figureSvg: null,
        },
      ],
      normalizedText: '勾股定理 斜边',
      createdAt: at,
      updatedAt: at,
    });
    await db.put('submissions', {
      id: subId,
      batchId: asgn.batchId,
      studentId,
      label: 'student_e2e',
      status: 'done',
      pageCount: 1,
      totalScore: 2,
      maxScore: 5,
      sourceFiles: [{ key: 'orig.png', name: 'page1.png', mime: 'image/png', bytes: PNG_BYTES.length }],
      createdAt: at,
      updatedAt: at,
    });
    await db.put('assignmentSubmissions', {
      ...asRow,
      submissionId: subId,
      state: 'graded',
      updatedAt: at,
    });
    await db.put('questionResults', {
      id: qrId,
      submissionId: subId,
      questionId: qId,
      paperQuestionId: null,
      orderIndex: 0,
      questionNo: '1',
      page: 1,
      verdict: 'wrong',
      score: 2,
      maxScore: 5,
      status: 'ok',
      studentAnswerLatex: '$AB = 7$',
      comment: '未开平方',
      answerSliceKey: sliceKey,
      answerRegions: [{ page: 1, bbox: [100, 100, 700, 400] }],
      updatedAt: at,
    });
    const mistake = await db.put('mistakes', {
      id: 'm-e2e-1',
      ownerId: studentId,
      questionResultId: qrId,
      paperQuestionId: null,
      questionId: qId,
      title: '勾股定理斜边计算',
      stemLatex: '在 $\\triangle ABC$ 中，$\\angle C = 90^\\circ$，求斜边 $AB$。',
      studentWrongLatex: '$AB = 7$',
      analysisLatex: '由勾股定理 $AB = \\sqrt{3^2 + 4^2} = 5$。',
      normalizedText: '勾股定理 斜边',
      createdAt: at,
      updatedAt: at,
    });

    // 5. 教师发布并关闭 showAnswers，发还给学生 -> 必须严格隐藏标准答案与解析，但允许查看作答切片
    await db.put('batches', {
      ...(await db.get('batches', asgn.batchId))!,
      published: true,
      showAnswers: false,
    });
    const returnRes = await app.inject({
      method: 'POST',
      url: `/api/assignments/${asgn.id}/return`,
      headers: { cookie: tCookie, origin: ORIGIN },
      payload: { studentIds: [studentId], teacherNote: '请订正计算步骤' },
    });
    expect(returnRes.statusCode).toBe(200);

    const detailHideRes = await app.inject({
      method: 'GET',
      url: `/api/student/assignments/${asgn.id}`,
      headers: { cookie: sCookie },
    });
    expect(detailHideRes.statusCode).toBe(200);
    const detailHide = detailHideRes.json();
    expect(detailHide.feedback.showAnswers).toBe(false);
    expect(detailHide.feedback.results[0].referenceAnswerLatex ?? '').toBe('');
    expect(detailHide.feedback.results[0].analysisLatex ?? '').toBe('');
    expect(detailHide.feedback.results[0].parts[0].answerLatex ?? '').toBe('');
    expect(detailHide.feedback.results[0].answerSliceUrl).toContain(`/api/results/${qrId}/slice`);

    const mistakesHideRes = await app.inject({
      method: 'GET',
      url: '/api/student/mistakes',
      headers: { cookie: sCookie },
    });
    expect(mistakesHideRes.statusCode).toBe(200);
    const mistakesHide = mistakesHideRes.json();
    expect(mistakesHide[0].analysisLatex).toBe('');
    expect(mistakesHide[0].parts[0].answerLatex).toBe('');
    expect(mistakesHide[0].answerSliceUrl).toContain(`/api/results/${qrId}/slice`);

    // 6. 教师开启 showAnswers=true -> 标准答案与解析立即可见
    await db.put('batches', {
      ...(await db.get('batches', asgn.batchId))!,
      published: true,
      showAnswers: true,
    });
    const mistakesShowRes = await app.inject({
      method: 'GET',
      url: '/api/student/mistakes',
      headers: { cookie: sCookie },
    });
    expect(mistakesShowRes.json()[0].analysisLatex).toContain('勾股定理');
    expect(mistakesShowRes.json()[0].parts[0].answerLatex).toBe('5');

    // 7. 教师撤回发还（改为 graded）-> 立即隐藏答案与切片
    await db.put('assignmentSubmissions', {
      ...(await db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId }))[0],
      state: 'graded',
    });
    const mistakesRetractRes = await app.inject({
      method: 'GET',
      url: '/api/student/mistakes',
      headers: { cookie: sCookie },
    });
    expect(mistakesRetractRes.json()[0].analysisLatex).toBe('');
    expect(mistakesRetractRes.json()[0].answerSliceUrl).toBeNull();

    // 8. 重新发还，学生提交带图片的订正并标记掌握
    await db.put('assignmentSubmissions', {
      ...(await db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId }))[0],
      state: 'returned',
    });
    const corrRes = await app.inject({
      method: 'POST',
      url: `/api/student/mistakes/${mistake.id}/corrections`,
      headers: { cookie: sCookie, origin: ORIGIN },
      payload: {
        answer: '$AB = \\sqrt{3^2+4^2} = 5$',
        note: '记住最后一步要开方',
        image: { mime: 'image/png', data: PNG_BYTES.toString('base64') },
      },
    });
    expect(corrRes.statusCode).toBe(201);
    const corrBody = corrRes.json();
    expect(corrBody.corrected).toBe(true);
    expect(corrBody.correctionCount).toBe(1);
    expect(corrBody.corrections[0].hasImage).toBe(true);

    const masterRes = await app.inject({
      method: 'PATCH',
      url: `/api/student/mistakes/${mistake.id}`,
      headers: { cookie: sCookie, origin: ORIGIN },
      payload: { mastered: true, favorite: true },
    });
    expect(masterRes.statusCode).toBe(200);
    expect(masterRes.json().mastered).toBe(true);
    expect(masterRes.json().favorite).toBe(true);
    await app.close();
  });
});

const pgUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
describe.runIf(Boolean(pgUrl))('PG16 学生读量 SQL 瘦身与语义完全等价验证', () => {
  it('GET /student/mistakes 与 GET /student/classes：单 SQL 投影与全边界语义 100% 等价且大幅降低读量', async () => {
    await migrate(pgUrl!);
    const db = pgFromEnv({ DATABASE_URL: pgUrl });
    const mem = new MemoryRepositories();
    const runTag = randomUUID().slice(0, 8);
    const id = (s: string) => `${s}_${runTag}`;
    const at1 = '2026-04-01T10:00:00.000Z';
    const at2 = '2026-04-02T10:00:00.000Z';
    const at3 = '2026-04-03T10:00:00.000Z';

    const putBoth = async <K extends Parameters<typeof db.put>[0]>(
      table: K,
      row: Parameters<typeof db.put<K>>[1],
    ) => {
      await db.put(table, row);
      await mem.put(table, row);
    };

    try {
      const passHash = await hashPassword('Password123456!');
      const t1 = id('t1');
      const t2 = id('t2');
      const stu1 = id('stu1');
      await putBoth('users', { id: t1, username: id('teacher_one'), role: 'teacher', passwordHash: passHash, prefs: {}, createdAt: at1 });
      await putBoth('users', { id: t2, username: id('teacher_two'), role: 'teacher', passwordHash: passHash, prefs: {}, createdAt: at1 });
      await putBoth('users', { id: stu1, username: id('student_pg'), role: 'student', passwordHash: passHash, prefs: {}, createdAt: at1 });

      const cA = id('c_a');
      const cB = id('c_b');
      const cC = id('c_c');
      const codeBase = Math.floor(100000 + Math.random() * 800000);
      await putBoth('classes', { id: cB, ownerId: t1, name: '数学B班', code: String(codeBase), createdAt: at1 });
      await putBoth('classes', { id: cA, ownerId: t2, name: '物理A班', code: String(codeBase + 1), createdAt: at1 });
      await putBoth('classes', { id: cC, ownerId: t1, name: '化学C班', code: String(codeBase + 2), createdAt: at1 });
      await putBoth('memberships', { id: id('mb1'), classId: cB, studentId: stu1, joinedAt: at2 });
      await putBoth('memberships', { id: id('mb2'), classId: cA, studentId: stu1, joinedAt: at2 });
      await putBoth('memberships', { id: id('mb3'), classId: cC, studentId: stu1, joinedAt: at1 });

      const pFormal = id('p_formal');
      const pAutoDraft = id('p_autodraft');
      await putBoth('papers', {
        id: pFormal,
        ownerId: t1,
        title: '期中大卷',
        sourceKind: 'library',
        sourceFiles: SAMPLE_SOURCE_FILES,
        fullLatex: 'X'.repeat(32768),
        status: 'done',
        createdAt: at1,
        updatedAt: at1,
      });
      await putBoth('papers', {
        id: pAutoDraft,
        ownerId: t1,
        title: '自动草稿卷',
        sourceKind: 'draft',
        sourceFiles: [],
        fullLatex: 'Y'.repeat(16384),
        status: 'done',
        createdAt: at1,
        updatedAt: at1,
      });

      const partSample = [
        {
          id: 'part-pg-1',
          partNo: '(1)',
          kind: 'written' as const,
          maxScore: 4,
          stemLatex: '求值',
          answerLatex: '42',
          analysisLatex: '小问解析',
          rubric: [],
          structuredOptions: [],
          optionLayout: 'auto' as const,
          figureImageKey: null,
          figureSvg: null,
        },
      ];
      const q1 = id('q1');
      const pq1 = id('pq1');
      await putBoth('questions', {
        id: q1,
        ownerId: t1,
        stemLatex: '题1题干',
        analysisLatex: '题1解析',
        parts: partSample,
        figureKind: 'geometry',
        answerSource: 'teacher',
        createdAt: at1,
        updatedAt: at1,
      });
      await putBoth('paperQuestions', {
        id: pq1,
        paperId: pFormal,
        questionId: q1,
        ownerId: t1,
        orderIndex: 0,
        no: '1',
        stemLatex: '题1题干',
        analysisLatex: '题1解析',
        parts: partSample,
        figureKind: 'geometry',
        answerSource: 'teacher',
        createdAt: at1,
        updatedAt: at1,
      });

      // 场景 1：published + returned + showAnswers=true
      const bShow = id('b_show');
      const aShow = id('a_show');
      const sShow = id('s_show');
      const qrShow = id('qr_show');
      const mShow = id('m_show');
      await putBoth('batches', {
        id: bShow,
        ownerId: t1,
        classId: cB,
        paperId: pFormal,
        title: '已发还公开答案',
        published: true,
        showAnswers: true,
        referenceText: 'R'.repeat(8192),
        createdAt: at1,
      });
      await putBoth('assignments', { id: aShow, ownerId: t1, classId: cB, batchId: bShow, title: '作业1', createdAt: at1, updatedAt: at1 });
      await putBoth('submissions', { id: sShow, batchId: bShow, studentId: stu1, label: 'stu1', sourceFiles: SAMPLE_SOURCE_FILES, status: 'done', createdAt: at1, updatedAt: at1 });
      await putBoth('assignmentSubmissions', { id: id('as_show'), assignmentId: aShow, studentId: stu1, submissionId: sShow, state: 'returned', submittedAt: at1, returnedAt: at1, updatedAt: at1 });
      const qrOldExam = id('qr_old_exam');
      await putBoth('questionResults', { id: qrShow, submissionId: sShow, paperQuestionId: pq1, questionId: q1, orderIndex: 0, questionNo: '1', page: 2, verdict: 'wrong', score: 0, maxScore: 4, status: 'ok', answerSliceKey: 'slice/1.webp', updatedAt: at1 });
      await putBoth('mistakes', { id: mShow, ownerId: stu1, questionResultId: qrShow, historyResultIds: [qrOldExam, qrShow], paperQuestionId: pq1, questionId: q1, title: 'M1', stemLatex: '题1题干', normalizedText: '题1题干', analysisLatex: '题1解析', favorite: true, createdAt: at1, updatedAt: at3 });

      // 场景 2：published + returned + showAnswers=false（严禁泄题！）
      const bHide = id('b_hide');
      const aHide = id('a_hide');
      const sHide = id('s_hide');
      const qrHide = id('qr_hide');
      const mHide = id('m_hide');
      await putBoth('batches', { id: bHide, ownerId: t1, classId: cB, paperId: pFormal, title: '隐藏答案批', published: true, showAnswers: false, createdAt: at1 });
      await putBoth('assignments', { id: aHide, ownerId: t1, classId: cB, batchId: bHide, title: '作业2', createdAt: at1, updatedAt: at1 });
      await putBoth('submissions', { id: sHide, batchId: bHide, studentId: stu1, label: 'stu1', sourceFiles: SAMPLE_SOURCE_FILES, status: 'done', createdAt: at1, updatedAt: at1 });
      await putBoth('assignmentSubmissions', { id: id('as_hide'), assignmentId: aHide, studentId: stu1, submissionId: sHide, state: 'returned', submittedAt: at1, returnedAt: at1, updatedAt: at1 });
      await putBoth('questionResults', { id: qrHide, submissionId: sHide, paperQuestionId: pq1, questionId: q1, orderIndex: 0, questionNo: '1', page: 1, verdict: 'wrong', score: 0, maxScore: 4, status: 'ok', anchorY: 200, updatedAt: at1 });
      await putBoth('mistakes', { id: mHide, ownerId: stu1, questionResultId: qrHide, paperQuestionId: pq1, questionId: q1, title: 'M2', stemLatex: '题1题干', analysisLatex: '题1解析', createdAt: at1, updatedAt: at2 });

      // 场景 3：草稿标准回退（自动草稿卷 + draftStandard.status='ready'）
      const bDraft = id('b_draft');
      const sDraft = id('s_draft');
      const qrDraft = id('qr_draft');
      const mDraft = id('m_draft');
      await putBoth('batches', {
        id: bDraft,
        ownerId: t1,
        classId: cB,
        paperId: pAutoDraft,
        title: '草稿标准批',
        published: true,
        showAnswers: true,
        draftStandard: {
          status: 'ready',
          questions: [{ no: '3', stemLatex: '草稿题3', answerLatex: '9', analysisLatex: '来自草稿标准解析', maxScore: 5 }],
          generatedAt: at1,
          updatedAt: at1,
        },
        createdAt: at1,
      });
      await putBoth('submissions', { id: sDraft, batchId: bDraft, studentId: stu1, label: 'stu1', sourceFiles: SAMPLE_SOURCE_FILES, status: 'done', createdAt: at1, updatedAt: at1 });
      await putBoth('questionResults', { id: qrDraft, submissionId: sDraft, orderIndex: 0, questionNo: '3', page: 1, verdict: 'wrong', score: 0, maxScore: 5, status: 'ok', comment: '评语兜底', updatedAt: at1 });
      await putBoth('mistakes', { id: mDraft, ownerId: stu1, questionResultId: qrDraft, title: 'M3', stemLatex: '草稿题3', analysisLatex: '', corrections: [{ createdAt: at2, answer: '9' }], createdAt: at1, updatedAt: at2 });

      // 场景 4：手工错题（无 batch / 无 source）vs 孤立来源错题（有 questionId 但无 batch）
      await putBoth('mistakes', { id: id('m_manual'), ownerId: stu1, title: '手工题', stemLatex: '手工题干', analysisLatex: '手工解析', createdAt: at1, updatedAt: at1 });
      await putBoth('mistakes', { id: id('m_orphan'), ownerId: stu1, questionId: q1, title: '孤立题', stemLatex: '孤立题干', analysisLatex: '不应泄漏的解析', createdAt: at1, updatedAt: at1 });

      // 场景 5（Backend P0-1 3VL NULL 回归 A）：在线作业缺 assignment_submissions 行 + batch(published=true, showAnswers=true)
      const bNoAsub = id('b_no_asub');
      const aNoAsub = id('a_no_asub');
      const sNoAsub = id('s_no_asub');
      const qrNoAsub = id('qr_no_asub');
      const mNoAsub = id('m_no_asub');
      await putBoth('batches', { id: bNoAsub, ownerId: t1, classId: cB, paperId: pFormal, title: '无asub在线作业批', published: true, showAnswers: true, createdAt: at1 });
      await putBoth('assignments', { id: aNoAsub, ownerId: t1, classId: cB, batchId: bNoAsub, title: '无asub作业', createdAt: at1, updatedAt: at1 });
      await putBoth('submissions', { id: sNoAsub, batchId: bNoAsub, studentId: stu1, label: 'stu1', sourceFiles: SAMPLE_SOURCE_FILES, status: 'done', createdAt: at1, updatedAt: at1 });
      await putBoth('questionResults', { id: qrNoAsub, submissionId: sNoAsub, paperQuestionId: pq1, questionId: q1, orderIndex: 0, questionNo: '1', page: 1, verdict: 'wrong', score: 0, maxScore: 4, status: 'ok', answerSliceKey: 'slice/noasub.webp', updatedAt: at1 });
      await putBoth('mistakes', { id: mNoAsub, ownerId: stu1, questionResultId: qrNoAsub, paperQuestionId: pq1, questionId: q1, title: '无asub防泄题', stemLatex: '题1题干', analysisLatex: '绝不可泄漏解析A', createdAt: at1, updatedAt: at2 });

      // 场景 6（Backend P0-1 3VL NULL 回归 B）：assignment_submissions.state='returned' 但 submissionId=null
      const bNullSub = id('b_null_sub');
      const aNullSub = id('a_null_sub');
      const sNullSub = id('s_null_sub');
      const qrNullSub = id('qr_null_sub');
      const mNullSub = id('m_null_sub');
      await putBoth('batches', { id: bNullSub, ownerId: t1, classId: cB, paperId: pFormal, title: '空subId在线作业批', published: true, showAnswers: true, createdAt: at1 });
      await putBoth('assignments', { id: aNullSub, ownerId: t1, classId: cB, batchId: bNullSub, title: '空subId作业', createdAt: at1, updatedAt: at1 });
      await putBoth('submissions', { id: sNullSub, batchId: bNullSub, studentId: stu1, label: 'stu1', sourceFiles: SAMPLE_SOURCE_FILES, status: 'done', createdAt: at1, updatedAt: at1 });
      await putBoth('assignmentSubmissions', { id: id('as_null_sub'), assignmentId: aNullSub, studentId: stu1, submissionId: null, state: 'returned', submittedAt: at1, returnedAt: at1, updatedAt: at1 });
      await putBoth('questionResults', { id: qrNullSub, submissionId: sNullSub, paperQuestionId: pq1, questionId: q1, orderIndex: 0, questionNo: '1', page: 1, verdict: 'wrong', score: 0, maxScore: 4, status: 'ok', answerSliceKey: 'slice/nullsub.webp', updatedAt: at1 });
      await putBoth('mistakes', { id: mNullSub, ownerId: stu1, questionResultId: qrNullSub, paperQuestionId: pq1, questionId: q1, title: '空subId防泄题', stemLatex: '题1题干', analysisLatex: '绝不可泄漏解析B', createdAt: at1, updatedAt: at2 });

      // 场景 7（Backend P1-1 slot_valid / use_hist_source 3VL NULL 回归）：孤立 paperQuestionId 错题绝不抹空题干与配图
      const mOrphanPq = id('m_orphan_pq');
      await putBoth('mistakes', {
        id: mOrphanPq,
        ownerId: stu1,
        questionResultId: null,
        paperQuestionId: pq1,
        questionId: null,
        title: '孤立试卷槽位题',
        stemLatex: '历史保留题干',
        analysisLatex: '孤立槽位不可泄题',
        figureSvg: '<svg><circle r="5"/></svg>',
        figureImageKey: 'mistakes/orphan-pq/fig.png',
        figureMode: 'image',
        createdAt: at1,
        updatedAt: at1,
      });

      // 场景 8（Backend P1-1 补充）：有效 slot 的 paper_questions.question_id IS NULL 且错题/结果有 questionId
      const pqNoPool = id('pq_no_pool');
      const qrNoPoolSlot = id('qr_no_pool_slot');
      const mNoPoolSlot = id('m_no_pool_slot');
      await putBoth('paperQuestions', {
        id: pqNoPool,
        paperId: pFormal,
        questionId: null,
        ownerId: t1,
        orderIndex: 1,
        no: '2',
        stemLatex: '历史未入池槽位题干',
        analysisLatex: '历史未入池槽位解析',
        createdAt: at1,
        updatedAt: at1,
      });
      await putBoth('questionResults', { id: qrNoPoolSlot, submissionId: sShow, paperQuestionId: pqNoPool, questionId: q1, orderIndex: 1, questionNo: '2', page: 2, verdict: 'wrong', score: 0, maxScore: 4, status: 'ok', updatedAt: at1 });
      await putBoth('mistakes', { id: mNoPoolSlot, ownerId: stu1, questionResultId: qrNoPoolSlot, paperQuestionId: pqNoPool, questionId: null, title: '未入池槽位失配回归', stemLatex: '旧缓存题干', analysisLatex: '旧缓存解析', createdAt: at1, updatedAt: at1 });

      const buildTestApp = async (repo: PgRepositories | MemoryRepositories) => {
        const { store: storage } = makeStorage();
        const py = new PyToolsClient('http://unused');
        const workflow = new Workflow({ db: repo, storage, py, events: new LocalEvents(), resolveModel: async () => undefined });
        const app = await buildApi({ workflow, dispatcher: { enqueue: async () => {} }, box: new SecretBox('d'.repeat(64)), origin: ORIGIN });
        const loginRes = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: { origin: ORIGIN },
          payload: { username: id('student_pg'), password: 'Password123456!' },
        });
        expect(loginRes.statusCode).toBe(200);
        const cookie = loginRes.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
        return { app, cookie };
      };

      const pgCtx = await buildTestApp(db);
      const memCtx = await buildTestApp(mem);

      // 监控 PG16 SQL 次数与返回行数/字节
      const sqlLog: Array<{ sql: string; rows: number; bytes: number }> = [];
      const internalPool = (db as unknown as { pool: { query: (...a: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }> } }).pool;
      const rawQuery = internalPool.query.bind(internalPool);
      internalPool.query = async (...args: unknown[]) => {
        const res = await rawQuery(...args);
        const sql = typeof args[0] === 'string' ? args[0] : '';
        sqlLog.push({
          sql,
          rows: res.rowCount ?? res.rows.length,
          bytes: Buffer.byteLength(JSON.stringify(res.rows)),
        });
        return res;
      };

      try {
        // 1. /student/classes 等价性与 SQL 计数（2 auth + 1 business = 3 SQL）
        sqlLog.length = 0;
        const pgClasses = (await pgCtx.app.inject({ method: 'GET', url: '/api/student/classes', headers: { cookie: pgCtx.cookie } })).json();
        const classesSqlCount = sqlLog.length;
        const memClasses = (await memCtx.app.inject({ method: 'GET', url: '/api/student/classes', headers: { cookie: memCtx.cookie } })).json();
        expect(pgClasses).toEqual(memClasses);
        expect(classesSqlCount).toBeLessThanOrEqual(3);

        // 2. /student/mistakes 全量与各种筛选/深链参数/组合过滤 100% 等价
        for (const qs of [
          '',
          '?favorite=true',
          '?corrected=true',
          '?corrected=false',
          `?mistakeId=${encodeURIComponent(mDraft)}`,
          `?mistakeId=${encodeURIComponent(mHide)}&favorite=true`,
          `?mistakeId=${encodeURIComponent(mShow)}&favorite=true`,
          `?mistakeId=${encodeURIComponent(mShow)}&questionResultId=${encodeURIComponent(qrHide)}`,
          `?mistakeId=${encodeURIComponent(mShow)}&questionResultId=${encodeURIComponent(qrShow)}`,
          `?questionResultId=${encodeURIComponent(qrHide)}`,
          `?questionResultId=${encodeURIComponent(qrOldExam)}`,
        ]) {
          sqlLog.length = 0;
          const pgOut = (await pgCtx.app.inject({ method: 'GET', url: `/api/student/mistakes${qs}`, headers: { cookie: pgCtx.cookie } })).json();
          const sqlCount = sqlLog.length;
          const totalBytes = sqlLog.reduce((s, x) => s + x.bytes, 0);
          const memOut = (await memCtx.app.inject({ method: 'GET', url: `/api/student/mistakes${qs}`, headers: { cookie: memCtx.cookie } })).json();
          expect(pgOut).toEqual(memOut);
          // 仅 2 auth + 1 业务 SQL，且严禁读出 32KiB papers.full_latex 或 8KiB batches.reference_text
          expect(sqlCount).toBeLessThanOrEqual(3);
          expect(totalBytes).toBeLessThan(24_000);
        }

        // 3. 显式断言 P0-1 / P1-1 / P1-2 / P2-1 关键防线
        const pgAll = (await pgCtx.app.inject({ method: 'GET', url: '/api/student/mistakes', headers: { cookie: pgCtx.cookie } })).json() as Array<Record<string, unknown>>;
        const byId = new Map(pgAll.map((item) => [item.id as string, item]));
        for (const leakId of [mNoAsub, mNullSub]) {
          const item = byId.get(leakId)!;
          expect(item).toBeDefined();
          expect((item.source as { showAnswers: boolean }).showAnswers).toBe(false);
          expect(item.analysisLatex).toBe('');
          expect((item.parts as Array<{ answerLatex: string }>)[0].answerLatex).toBe('');
          expect(item.answerSliceUrl).toBeNull();
          const singlePg = (await pgCtx.app.inject({ method: 'GET', url: `/api/student/mistakes/${leakId}`, headers: { cookie: pgCtx.cookie } })).json();
          const singleMem = (await memCtx.app.inject({ method: 'GET', url: `/api/student/mistakes/${leakId}`, headers: { cookie: memCtx.cookie } })).json();
          expect(singlePg).toEqual(singleMem);
          expect(singlePg.analysisLatex).toBe('');
        }
        const orphanPqItem = byId.get(mOrphanPq)!;
        expect(orphanPqItem.stemLatex).toBe('历史保留题干');
        expect(orphanPqItem.figureSvg).toBe('<svg><circle r="5"/></svg>');
        expect(orphanPqItem.hasFigureImage).toBe(true);
        expect(orphanPqItem.figureMode).toBe('image');
        expect(orphanPqItem.analysisLatex).toBe('');

        // 显式断言 answerSliceUrl 缓存版本号语义：有 answerSliceKey 优先取 key，无 key 时兜底 qr.updatedAt
        expect(byId.get(mShow)?.answerSliceUrl).toBe(
          `/api/results/${encodeURIComponent(qrShow)}/slice?v=${encodeURIComponent('slice/1.webp')}`,
        );
        expect(byId.get(mHide)?.answerSliceUrl).toBe(
          `/api/results/${encodeURIComponent(qrHide)}/slice?v=${encodeURIComponent(at1)}`,
        );

        // P1-2 组合过滤严格命中空集
        expect((await pgCtx.app.inject({ method: 'GET', url: `/api/student/mistakes?mistakeId=${encodeURIComponent(mHide)}&favorite=true`, headers: { cookie: pgCtx.cookie } })).json()).toEqual([]);
        expect((await memCtx.app.inject({ method: 'GET', url: `/api/student/mistakes?mistakeId=${encodeURIComponent(mHide)}&favorite=true`, headers: { cookie: memCtx.cookie } })).json()).toEqual([]);

        // P2-1 跨考 historyResultIds 深链命中（含关键词搜索组合）
        const pgOldHit = (await pgCtx.app.inject({ method: 'GET', url: `/api/student/mistakes?questionResultId=${encodeURIComponent(qrOldExam)}`, headers: { cookie: pgCtx.cookie } })).json();
        expect(pgOldHit.map((x: { id: string }) => x.id)).toEqual([mShow]);
        const pgOldSearchHit = (await pgCtx.app.inject({ method: 'GET', url: `/api/student/mistakes?q=${encodeURIComponent('题1题干')}&questionResultId=${encodeURIComponent(qrOldExam)}`, headers: { cookie: pgCtx.cookie } })).json();
        const memOldSearchHit = (await memCtx.app.inject({ method: 'GET', url: `/api/student/mistakes?q=${encodeURIComponent('题1题干')}&questionResultId=${encodeURIComponent(qrOldExam)}`, headers: { cookie: memCtx.cookie } })).json();
        expect(pgOldSearchHit).toEqual(memOldSearchHit);
        expect(pgOldSearchHit.map((x: { id: string }) => x.id)).toEqual([mShow]);
      } finally {
        await pgCtx.app.close();
        await memCtx.app.close();
      }
    } finally {
      await db.close();
    }
  });
});
