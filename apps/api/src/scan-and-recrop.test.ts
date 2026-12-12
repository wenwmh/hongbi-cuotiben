import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRepositories } from '@hongbi/db';
import { hashPassword, pageKey, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import { LocalEvents, Workflow, now } from '@hongbi/worker';
import { buildApi } from './index.js';

const ORIGIN = 'https://hongbi.test';

function makePng(width: number, height: number, fillByte = 200): Buffer {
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
  const raw = Buffer.alloc(rowLen * height, fillByte);
  for (let y = 0; y < height; y++) raw[y * rowLen] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG_400 = makePng(400, 300, 195);
const appsToClose: Array<Awaited<ReturnType<typeof buildApi>>> = [];

afterEach(async () => {
  while (appsToClose.length) {
    await appsToClose.pop()!.close();
  }
});

async function setupEnv() {
  const db = new MemoryRepositories();
  const at = now();
  const storage = new Map<string, Buffer>();
  const py = new PyToolsClient('http://unused');

  const detectSpy = vi.spyOn(py, 'detectDocumentCorners').mockResolvedValue({
    corners: [
      [80, 90],
      [920, 100],
      [900, 910],
      [70, 900],
    ],
    confident: true,
    width: 400,
    height: 300,
  });
  const scanSpy = vi.spyOn(py, 'scanDocumentImage').mockResolvedValue({
    data: PNG_400.toString('base64'),
    width: 400,
    height: 300,
    appliedWarp: true,
    confident: true,
    corners: [
      [80, 90],
      [920, 100],
      [900, 910],
      [70, 900],
    ],
  });
  const renderSingleSpy = vi.spyOn(py, 'renderSinglePage').mockResolvedValue({
    page: 1,
    width: 400,
    height: 300,
    rotation: 0,
    matrix: [1, 0, 0, 1, 0, 0],
    full: PNG_400.toString('base64'),
    preview: PNG_400.toString('base64'),
  });
  const renderAllSpy = vi.spyOn(py, 'render');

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
    resolveModel: async () => undefined,
  });

  const pwHash = await hashPassword('Password123456!');
  const teacher1 = await db.put('users', {
    id: randomUUID(),
    username: 'teacher1',
    role: 'teacher',
    passwordHash: pwHash,
    prefs: { locale: 'zh-CN' },
    disabled: false,
    createdAt: at,
  });
  const teacher2 = await db.put('users', {
    id: randomUUID(),
    username: 'teacher2',
    role: 'teacher',
    passwordHash: pwHash,
    prefs: { locale: 'zh-CN' },
    disabled: false,
    createdAt: at,
  });
  const student1 = await db.put('users', {
    id: randomUUID(),
    username: 'student1',
    role: 'student',
    passwordHash: pwHash,
    prefs: { locale: 'zh-CN' },
    disabled: false,
    createdAt: at,
  });

  const app = await buildApi({
    workflow,
    dispatcher: { enqueue: async () => {} },
    box: new SecretBox('a'.repeat(64)),
    secureCookie: false,
    origin: ORIGIN,
    disableCatalogBackgroundSync: true,
  });
  appsToClose.push(app);

  async function loginAs(username: string): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: ORIGIN },
      payload: { username, password: 'Password123456!' },
    });
    expect(res.statusCode).toBe(200);
    const cookie = res.cookies.find((c) => c.name === 'hongbi_session');
    if (!cookie) throw new Error('missing session cookie');
    return `${cookie.name}=${cookie.value}`;
  }

  return {
    app,
    db,
    storage,
    teacher1,
    teacher2,
    student1,
    loginAs,
    detectSpy,
    scanSpy,
    renderSingleSpy,
    renderAllSpy,
  };
}

it('allows both teacher and student to call /api/assets/detect-corners & /api/assets/scan-image while rejecting unauthenticated and PDF payloads', async () => {
  const { app, loginAs, detectSpy, scanSpy } = await setupEnv();
  const imgB64 = PNG_400.toString('base64');

  // 未登录 -> 401
  const unauthDetect = await app.inject({
    method: 'POST',
    url: '/api/assets/detect-corners',
    headers: { origin: ORIGIN },
    payload: { data: imgB64 },
  });
  expect(unauthDetect.statusCode).toBe(401);

  const unauthScan = await app.inject({
    method: 'POST',
    url: '/api/assets/scan-image',
    headers: { origin: ORIGIN },
    payload: { data: imgB64, mode: 'shadow_clean' },
  });
  expect(unauthScan.statusCode).toBe(401);

  // 教师与学生均可调用
  const teacherCookie = await loginAs('teacher1');
  const studentCookie = await loginAs('student1');

  for (const cookie of [teacherCookie, studentCookie]) {
    const detRes = await app.inject({
      method: 'POST',
      url: '/api/assets/detect-corners',
      headers: { origin: ORIGIN, cookie },
      payload: { data: imgB64 },
    });
    expect(detRes.statusCode).toBe(200);
    expect(detRes.json()).toMatchObject({ confident: true, width: 400, height: 300 });

    const scanRes = await app.inject({
      method: 'POST',
      url: '/api/assets/scan-image',
      headers: { origin: ORIGIN, cookie },
      payload: {
        data: imgB64,
        mode: 'perspective_scan',
        corners: [
          [80, 90],
          [920, 100],
          [900, 910],
          [70, 900],
        ],
        rotationDeg: 90,
      },
    });
    expect(scanRes.statusCode).toBe(200);
    expect(scanRes.json()).toMatchObject({ appliedWarp: true, confident: true, width: 400, height: 300 });
  }

  expect(detectSpy).toHaveBeenCalledTimes(2);
  expect(scanSpy).toHaveBeenCalledTimes(2);

  // 拒绝 PDF 冒充图片
  const pdfB64 = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n').toString('base64');
  const pdfReject = await app.inject({
    method: 'POST',
    url: '/api/assets/scan-image',
    headers: { origin: ORIGIN, cookie: studentCookie },
    payload: { data: pdfB64, mode: 'shadow_clean' },
  });
  expect(pdfReject.statusCode).toBe(400);
});

it('recrops paper question figure with ownership/page guards, syncs linked mistakes & preserves embeddings, cleans retired keys, and renders single page on demand', async () => {
  const { app, db, storage, teacher1, student1, loginAs, renderSingleSpy, renderAllSpy } = await setupEnv();
  const at = now();
  const paperId = randomUUID();
  const qid = randomUUID();
  const oldFigKey = `papers/${paperId}/figures/old-fig.jpg`;
  const staleMistakeFigKey = `papers/${paperId}/figures/stale-mistake-fig.jpg`;
  const sourceKey = `originals/paper/${paperId}/page1.png`;

  storage.set(oldFigKey, Buffer.from('old-figure-bytes'));
  storage.set(staleMistakeFigKey, Buffer.from('stale-mistake-figure-bytes'));
  storage.set(sourceKey, PNG_400);
  storage.set(pageKey('paper', paperId, 1, 'full'), PNG_400);

  await db.put('papers', {
    id: paperId,
    ownerId: teacher1.id,
    title: '几何专题卷',
    subject: '数学',
    sourceKind: 'library',
    sourceFiles: [{ key: sourceKey, mime: 'image/png', name: 'page1.png', bytes: PNG_400.length }],
    answerFiles: [],
    status: 'done',
    pageCount: 1,
    progressText: '已完成',
    fullLatex: '',
    createdAt: at,
    updatedAt: at,
  });

  await db.put('paperQuestions', {
    id: qid,
    paperId,
    ownerId: teacher1.id,
    orderIndex: 0,
    no: '12',
    kind: 'written',
    maxScore: 10,
    stemLatex: '如图，在 $\\triangle ABC$ 中求证 $AB=AC$。',
    optionsJson: [],
    answerLatex: '',
    analysisLatex: '',
    figureSvg: null,
    figureTikz: null,
    figureCaption: '图 1',
    figureImageKey: oldFigKey,
    figureMode: 'svg',
    knowledgePoints: ['全等三角形'],
    rubric: [],
    normalizedText: '如图在三角形ABC中求证AB=AC',
    embedding: null,
    embeddingSpace: '',
    createdAt: at,
    updatedAt: at,
  });

  // 关联教师侧错题（携带 embedding 与独立旧图键）与学生侧错题，验证重框配图时同步刷新 SSOT 且保留 embedding
  const teacherMistakeId = randomUUID();
  const studentMistakeId = randomUUID();
  const sampleEmbedding = Array.from({ length: 1536 }, (_, idx) => (idx === 0 ? 0.5 : idx === 1 ? 0.25 : 0));
  await db.put('mistakes', {
    id: teacherMistakeId,
    ownerId: teacher1.id,
    title: '第 12 题全等证明',
    stemLatex: '如图，在 $\\triangle ABC$ 中求证 $AB=AC$。',
    figureSvg: null,
    figureImageKey: staleMistakeFigKey,
    figureMode: 'svg',
    paperQuestionId: qid,
    normalizedText: '如图在三角形ABC中求证AB=AC',
    embedding: sampleEmbedding,
    embeddingSpace: 'local-1536',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('mistakes', {
    id: studentMistakeId,
    ownerId: student1.id,
    title: '第 12 题全等证明',
    stemLatex: '如图，在 $\\triangle ABC$ 中求证 $AB=AC$。',
    figureSvg: null,
    figureImageKey: oldFigKey,
    figureMode: 'auto',
    paperQuestionId: qid,
    normalizedText: '如图在三角形ABC中求证AB=AC',
    embedding: null,
    embeddingSpace: '',
    createdAt: at,
    updatedAt: at,
  });

  const t1Cookie = await loginAs('teacher1');
  const t2Cookie = await loginAs('teacher2');
  const stuCookie = await loginAs('student1');

  // 他师 -> 403
  const otherTeacherRes = await app.inject({
    method: 'POST',
    url: `/api/papers/${paperId}/questions/${qid}/recrop-figure`,
    headers: { origin: ORIGIN, cookie: t2Cookie },
    payload: { page: 1, bbox: [100, 100, 700, 700] },
  });
  expect(otherTeacherRes.statusCode).toBe(403);

  // 学生 -> 403
  const stuRes = await app.inject({
    method: 'POST',
    url: `/api/papers/${paperId}/questions/${qid}/recrop-figure`,
    headers: { origin: ORIGIN, cookie: stuCookie },
    payload: { page: 1, bbox: [100, 100, 700, 700] },
  });
  expect(stuRes.statusCode).toBe(403);

  // 页码越界 -> 400
  const oobRes = await app.inject({
    method: 'POST',
    url: `/api/papers/${paperId}/questions/${qid}/recrop-figure`,
    headers: { origin: ORIGIN, cookie: t1Cookie },
    payload: { page: 2, bbox: [100, 100, 700, 700] },
  });
  expect(oobRes.statusCode).toBe(400);

  // 正常重裁 -> 200，更新 figureImageKey、figureMode='image'、hasFigureImage=true，清理旧图
  const okRes = await app.inject({
    method: 'POST',
    url: `/api/papers/${paperId}/questions/${qid}/recrop-figure`,
    headers: { origin: ORIGIN, cookie: t1Cookie },
    payload: { page: 1, bbox: [120, 120, 780, 760], cleanBackground: true },
  });
  expect(okRes.statusCode).toBe(200);
  const body = okRes.json();
  expect(body.hasFigureImage).toBe(true);
  expect(body.figureMode).toBe('image');
  expect(body.figureImageKey).toMatch(new RegExp(`^papers/${paperId}/figures/recrop-${qid}-`));
  expect(body.figureImageKey).not.toBe(oldFigKey);
  expect(storage.has(oldFigKey)).toBe(false);
  expect(storage.has(staleMistakeFigKey)).toBe(false);
  expect(storage.has(body.figureImageKey)).toBe(true);

  // 验证关联教师与学生错题均已同步更新为新 figureImageKey、figureMode='image'，且未丢失 embedding
  const syncedTeacherMistake = await db.get('mistakes', teacherMistakeId);
  const syncedStudentMistake = await db.get('mistakes', studentMistakeId);
  expect(syncedTeacherMistake?.figureImageKey).toBe(body.figureImageKey);
  expect(syncedTeacherMistake?.figureMode).toBe('image');
  expect(syncedTeacherMistake?.embedding).toEqual(sampleEmbedding);
  expect(syncedStudentMistake?.figureImageKey).toBe(body.figureImageKey);
  expect(syncedStudentMistake?.figureMode).toBe('image');

  // 验证 GET figure 返回新裁剪出的合法 JPEG
  const figGet = await app.inject({
    method: 'GET',
    url: `/api/papers/${paperId}/questions/${qid}/figure`,
    headers: { cookie: t1Cookie },
  });
  expect(figGet.statusCode).toBe(200);
  expect(figGet.headers['content-type']).toBe('image/jpeg');
  expect(figGet.rawPayload[0]).toBe(0xff);
  expect(figGet.rawPayload[1]).toBe(0xd8);

  // 移除已落盘渲染页，验证 GET /api/papers/:id/pages/1 能按需单页渲染返回 200 并回填缓存（绝不整本 render）
  storage.delete(pageKey('paper', paperId, 1, 'full'));
  storage.delete(pageKey('paper', paperId, 1, 'preview'));
  const pageGet = await app.inject({
    method: 'GET',
    url: `/api/papers/${paperId}/pages/1?resolution=full`,
    headers: { cookie: t1Cookie },
  });
  expect(pageGet.statusCode).toBe(200);
  expect(renderSingleSpy).toHaveBeenCalledTimes(1);
  expect(renderAllSpy).not.toHaveBeenCalled();
  expect(storage.has(pageKey('paper', paperId, 1, 'full'))).toBe(true);
  expect(storage.has(pageKey('paper', paperId, 1, 'preview'))).toBe(true);

  // 再次清空缓存，验证 recrop-figure 也按需走单页渲染成功
  storage.delete(pageKey('paper', paperId, 1, 'full'));
  storage.delete(pageKey('paper', paperId, 1, 'preview'));
  const fallbackRes = await app.inject({
    method: 'POST',
    url: `/api/papers/${paperId}/questions/${qid}/recrop-figure`,
    headers: { origin: ORIGIN, cookie: t1Cookie },
    payload: { page: 1, bbox: [150, 150, 820, 800], cleanBackground: false },
  });
  expect(fallbackRes.statusCode).toBe(200);
  expect(renderSingleSpy).toHaveBeenCalledTimes(2);
  expect(renderAllSpy).not.toHaveBeenCalled();
  expect(storage.has(pageKey('paper', paperId, 1, 'full'))).toBe(true);
});
