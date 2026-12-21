import { randomUUID } from 'node:crypto';
import { deflateSync, inflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRepositories, migrate, pgFromEnv } from '@hongbi/db';
import type { PgRepositories } from '@hongbi/db';
import { hashPassword, pageKey, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import { LocalEvents, Workflow, now } from '@hongbi/worker';
import { exportBatchMistakeWorksheets } from './exports.js';
import { buildApi } from './index.js';

function readZipEntries(buf: Buffer): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  let offset = 0;
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const method = buf.readUInt16LE(offset + 8);
    const compSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    out[name] = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    offset = dataStart + compSize;
  }
  return out;
}

const ORIGIN = 'https://hongbi.test';

function makePng(width: number, height: number, fillByte = 180): Buffer {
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

const PNG_PAGE = makePng(400, 300, 200);
const PNG_OPT_A = makePng(80, 80, 90);
const PNG_OPT_B = makePng(80, 80, 140);

const appsToClose: Array<Awaited<ReturnType<typeof buildApi>>> = [];
const pgDbsToClose: PgRepositories[] = [];

afterEach(async () => {
  while (appsToClose.length) {
    await appsToClose.pop()!.close();
  }
  while (pgDbsToClose.length) {
    await pgDbsToClose.pop()!.close();
  }
});

async function setupEnv(usePg = false) {
  let db: MemoryRepositories | PgRepositories;
  if (usePg) {
    const url = process.env.TEST_DATABASE_URL!;
    await migrate(url);
    const pgDb = pgFromEnv({ DATABASE_URL: url });
    pgDbsToClose.push(pgDb);
    db = pgDb;
  } else {
    db = new MemoryRepositories();
  }

  const at = now();
  const storage = new Map<string, Buffer>();
  const py = new PyToolsClient('http://127.0.0.1:1');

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

  const suffix = randomUUID().slice(0, 8);
  const pwHash = await hashPassword('Password123456!');
  const teacher1 = await db.put('users', {
    id: randomUUID(),
    username: `opt_t1_${suffix}`,
    role: 'teacher',
    prefs: { locale: 'zh-CN', embeddingMode: 'local' },
    passwordHash: pwHash,
    createdAt: at,
  });
  const teacher2 = await db.put('users', {
    id: randomUUID(),
    username: `opt_t2_${suffix}`,
    role: 'teacher',
    prefs: { locale: 'zh-CN', embeddingMode: 'local' },
    passwordHash: pwHash,
    createdAt: at,
  });
  const adminUser = await db.put('users', {
    id: randomUUID(),
    username: `opt_admin_${suffix}`,
    role: 'admin',
    prefs: { locale: 'zh-CN', embeddingMode: 'local' },
    passwordHash: pwHash,
    createdAt: at,
  });
  const student1 = await db.put('users', {
    id: randomUUID(),
    username: `opt_stu1_${suffix}`,
    role: 'student',
    prefs: { locale: 'zh-CN' },
    passwordHash: pwHash,
    createdAt: at,
  });
  const student2 = await db.put('users', {
    id: randomUUID(),
    username: `opt_stu2_${suffix}`,
    role: 'student',
    prefs: { locale: 'zh-CN' },
    passwordHash: pwHash,
    createdAt: at,
  });

  const app = await buildApi({
    workflow,
    dispatcher: { enqueue: async () => {} },
    box: new SecretBox('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'),
    secureCookie: false,
    origin: ORIGIN,
    disableCatalogBackgroundSync: true,
  });
  appsToClose.push(app);

  async function loginAs(username: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: ORIGIN },
      payload: { username, password: 'Password123456!' },
    });
    expect(res.statusCode).toBe(200);
    const setCookie = res.headers['set-cookie'];
    const raw = Array.isArray(setCookie) ? setCookie[0] : String(setCookie ?? '');
    return raw.split(';')[0];
  }

  const cookieT1 = await loginAs(teacher1.username);
  const cookieT2 = await loginAs(teacher2.username);
  const cookieAdmin = await loginAs(adminUser.username);
  const cookieStu1 = await loginAs(student1.username);
  const cookieStu2 = await loginAs(student2.username);

  const req =
    (cookie: string) =>
    (
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
      path: string,
      payload?: Record<string, unknown>,
      extraHeaders?: Record<string, string>,
    ) =>
      app.inject({
        method,
        url: `/api${path}`,
        headers: {
          cookie,
          ...(method !== 'GET' ? { origin: ORIGIN } : {}),
          ...extraHeaders,
        },
        ...(payload !== undefined ? { payload } : {}),
      });

  return {
    db,
    storage,
    workflow,
    at,
    teacher1,
    teacher2,
    adminUser,
    student1,
    student2,
    t1: req(cookieT1),
    t2: req(cookieT2),
    admin: req(cookieAdmin),
    s1: req(cookieStu1),
    s2: req(cookieStu2),
  };
}

async function runCoreSuite(usePg: boolean) {
  const env = await setupEnv(usePg);
  const { db, storage, at, teacher1, student1 } = env;

  // Create paper 1 (with rendered page 1) and paper 2 (sibling mirror sharing same pool question)
  const paper1Id = randomUUID();
  const paper2Id = randomUUID();
  const poolQId = randomUUID();
  const pq1Id = randomUUID();
  const pq2Id = randomUUID();

  await db.put('papers', {
    id: paper1Id,
    ownerId: teacher1.id,
    title: '初三图形选择题测试卷',
    subject: '数学',
    sourceKind: 'library',
    pageCount: 1,
    sourceFiles: [],
    answerFiles: [],
    status: 'done',
    fullLatex: '',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('papers', {
    id: paper2Id,
    ownerId: teacher1.id,
    title: '初三复用卷',
    subject: '数学',
    sourceKind: 'library',
    pageCount: 1,
    sourceFiles: [],
    answerFiles: [],
    status: 'done',
    fullLatex: '',
    createdAt: at,
    updatedAt: at,
  });
  storage.set(pageKey('paper', paper1Id, 1, 'full'), PNG_PAGE);

  const optAKey = `questions/${poolQId}/figures/opt-A-init.png`;
  const optBKey = `questions/${poolQId}/figures/opt-B-init.png`;
  const partOptAKey = `questions/${poolQId}/figures/p1-opt-A.png`;
  storage.set(optAKey, PNG_OPT_A);
  storage.set(optBKey, PNG_OPT_B);
  storage.set(partOptAKey, PNG_OPT_A);

  await db.put('questions', {
    id: poolQId,
    ownerId: teacher1.id,
    poolStatus: 'verified',
    subject: '数学',
    kind: 'choice',
    defaultMaxScore: 3,
    stemLatex: '以下是四款常用的人工智能大模型的图标，其文字上方的图案是中心对称图形的是（ ）',
    optionsJson: ['A. DeepSeek', 'B. ChatGPT'],
    structuredOptions: [
      { key: 'A', contentLatex: 'DeepSeek', figureSvg: null, figureImageKey: optAKey },
      { key: 'B', contentLatex: 'ChatGPT', figureSvg: null, figureImageKey: optBKey },
    ],
    optionLayout: 'inline-4',
    parts: [
      {
        id: 'part-1',
        partNo: '(1)',
        kind: 'choice',
        maxScore: 3,
        stemLatex: '小问选图',
        structuredOptions: [
          { key: 'A', contentLatex: '图A', figureSvg: null, figureImageKey: partOptAKey },
        ],
        optionLayout: 'grid-2',
        answerLatex: 'A',
        analysisLatex: '',
        rubric: [],
        figureSvg: null,
        figureImageKey: null,
      },
    ],
    answerLatex: 'B',
    analysisLatex: 'ChatGPT 图标绕中心旋转 180° 后与自身重合。',
    answerSource: 'official',
    figureKind: 'none',
    diagramSpec: null,
    figureSvg: null,
    figureTikz: null,
    figureCaption: null,
    figureImageKey: null,
    figureMode: 'auto',
    knowledgePoints: ['中心对称图形'],
    rubric: [],
    contentFingerprint: 'fp-init',
    variantOfId: null,
    usageCount: 2,
    normalizedText: '人工智能大模型 中心对称图形',
    embedding: null,
    embeddingSpace: '',
    createdAt: at,
    updatedAt: at,
  });

  const makePq = (idVal: string, pid: string) =>
    db.put('paperQuestions', {
      id: idVal,
      paperId: pid,
      questionId: poolQId,
      ownerId: teacher1.id,
      orderIndex: 0,
      no: '1',
      kind: 'choice',
      maxScore: 3,
      stemLatex: '以下是四款常用的人工智能大模型的图标，其文字上方的图案是中心对称图形的是（ ）',
      optionsJson: ['A. DeepSeek', 'B. ChatGPT'],
      structuredOptions: [
        { key: 'A', contentLatex: 'DeepSeek', figureSvg: null, figureImageKey: optAKey },
        { key: 'B', contentLatex: 'ChatGPT', figureSvg: null, figureImageKey: optBKey },
      ],
      optionLayout: 'inline-4',
      parts: [
        {
          id: 'part-1',
          partNo: '(1)',
          kind: 'choice',
          maxScore: 3,
          stemLatex: '小问选图',
          structuredOptions: [
            { key: 'A', contentLatex: '图A', figureSvg: null, figureImageKey: partOptAKey },
          ],
          optionLayout: 'grid-2',
          answerLatex: 'A',
          analysisLatex: '',
          rubric: [],
          figureSvg: null,
          figureImageKey: null,
        },
      ],
      answerLatex: 'B',
      analysisLatex: 'ChatGPT 图标绕中心旋转 180° 后与自身重合。',
      answerSource: 'official',
      figureKind: 'none',
      diagramSpec: null,
      figureSvg: null,
      figureTikz: null,
      figureCaption: null,
      figureImageKey: null,
      figureMode: 'auto',
      knowledgePoints: ['中心对称图形'],
      rubric: [],
      normalizedText: '人工智能大模型 中心对称图形',
      embedding: null,
      embeddingSpace: '',
      createdAt: at,
      updatedAt: at,
    });
  await makePq(pq1Id, paper1Id);
  await makePq(pq2Id, paper2Id);
  await db.put('paperItems', {
    id: pq1Id,
    paperId: paper1Id,
    questionId: poolQId,
    ownerId: teacher1.id,
    orderIndex: 0,
    no: '1',
    maxScore: 3,
    partScoresOverride: null,
    rubricOverride: null,
    createdAt: at,
    updatedAt: at,
  });
  await db.put('paperItems', {
    id: pq2Id,
    paperId: paper2Id,
    questionId: poolQId,
    ownerId: teacher1.id,
    orderIndex: 0,
    no: '1',
    maxScore: 3,
    partScoresOverride: null,
    rubricOverride: null,
    createdAt: at,
    updatedAt: at,
  });

  // 1. Three-role auth on GET /questions/:id/options/:optionKey/figure & GET /papers/:paperId/questions/:qid/options/:optionKey/figure
  const t1PoolRes = await env.t1('GET', `/questions/${poolQId}/options/A/figure`);
  expect(t1PoolRes.statusCode).toBe(200);
  expect(t1PoolRes.headers['x-content-type-options']).toBe('nosniff');
  expect(t1PoolRes.headers['content-type']).toBe('image/png');
  const etag = String(t1PoolRes.headers.etag);
  expect(etag).toBeTruthy();

  // ETag 304 check
  const notModRes = await env.t1('GET', `/questions/${poolQId}/options/A/figure`, undefined, {
    'if-none-match': etag,
  });
  expect(notModRes.statusCode).toBe(304);

  // Composite partId option figure
  const partOptRes = await env.t1('GET', `/questions/${poolQId}/options/A/figure?partId=part-1`);
  expect(partOptRes.statusCode).toBe(200);

  // Cross-teacher IDOR blocked
  expect((await env.t2('GET', `/questions/${poolQId}/options/A/figure`)).statusCode).toBe(403);
  expect((await env.t2('GET', `/papers/${paper1Id}/questions/${pq1Id}/options/A/figure`)).statusCode).toBe(403);

  // Admin cross-teacher allowed
  expect((await env.admin('GET', `/questions/${poolQId}/options/A/figure`)).statusCode).toBe(200);
  expect((await env.admin('GET', `/papers/${paper1Id}/questions/${pq1Id}/options/B/figure`)).statusCode).toBe(200);

  // Student auth: create online assignment in UNPUBLISHED + UNRETURNED state first
  const classId = randomUUID();
  const batchId = randomUUID();
  const asgnId = randomUUID();
  const subId = randomUUID();
  const asSubId = randomUUID();
  const qrId = randomUUID();

  await db.put('classes', {
    id: classId,
    ownerId: teacher1.id,
    name: '初三1班',
    code: String(Math.floor(100000 + Math.random() * 900000)),
    createdAt: at,
  });
  await db.put('batches', {
    id: batchId,
    ownerId: teacher1.id,
    classId,
    paperId: paper1Id,
    title: '图形对称作业',
    published: false,
    showAnswers: false,
    createdAt: at,
  });
  await db.put('assignments', {
    id: asgnId,
    ownerId: teacher1.id,
    classId,
    batchId,
    title: '图形对称作业',
    description: '',
    dueAt: null,
    status: 'open',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('submissions', {
    id: subId,
    batchId,
    studentId: student1.id,
    label: '学生1',
    status: 'done',
    totalScore: 0,
    maxScore: 3,
    pageCount: 1,
    sourceFiles: [{ key: `submissions/${subId}/p1.jpg`, mime: 'image/jpeg', name: 'p1.jpg', bytes: 128 }],
    createdAt: at,
    updatedAt: at,
  });
  await db.put('assignmentSubmissions', {
    id: asSubId,
    assignmentId: asgnId,
    studentId: student1.id,
    submissionId: subId,
    revision: 1,
    state: 'submitted',
    note: '',
    files: [],
    submittedAt: at,
    updatedAt: at,
  });
  await db.put('questionResults', {
    id: qrId,
    submissionId: subId,
    paperQuestionId: pq1Id,
    paperItemId: pq1Id,
    questionId: poolQId,
    orderIndex: 0,
    questionNo: '1',
    verdict: 'wrong',
    score: 0,
    maxScore: 3,
    studentAnswerLatex: 'A',
    comment: '选项 A 不是中心对称图形',
    status: 'ok',
    page: 1,
    pages: [1],
    updatedAt: at,
  });

  // Before published & returned -> student1 MUST get 403!
  expect((await env.s1('GET', `/questions/${poolQId}/options/A/figure`)).statusCode).toBe(403);
  expect((await env.s1('GET', `/papers/${paper1Id}/questions/${pq1Id}/options/A/figure`)).statusCode).toBe(403);

  // Published but NOT yet returned -> still 403!
  await db.put('batches', { ...(await db.get('batches', batchId))!, published: true });
  expect((await env.s1('GET', `/questions/${poolQId}/options/A/figure`)).statusCode).toBe(403);

  // Published AND returned -> student1 gets 200, unrelated student2 still gets 403!
  await db.put('assignmentSubmissions', {
    ...(await db.get('assignmentSubmissions', asSubId))!,
    state: 'returned',
  });
  expect((await env.s1('GET', `/questions/${poolQId}/options/A/figure`)).statusCode).toBe(200);
  expect((await env.s1('GET', `/papers/${paper1Id}/questions/${pq1Id}/options/A/figure`)).statusCode).toBe(200);
  expect((await env.s2('GET', `/questions/${poolQId}/options/A/figure`)).statusCode).toBe(403);
  expect((await env.s2('GET', `/papers/${paper1Id}/questions/${pq1Id}/options/A/figure`)).statusCode).toBe(403);

  // 2. Export mistake worksheets ZIP includes per-option figures in HTML & Markdown
  const zipBuf = await exportBatchMistakeWorksheets(env.workflow, (await db.get('batches', batchId))!);
  const entries = readZipEntries(zipBuf);
  const names = Object.keys(entries);
  const htmlEntry = names.find((n) => n.endsWith('.html'))!;
  const mdEntry = names.find((n) => n.endsWith('.md') && !n.includes('00_'))!;
  const htmlText = Buffer.from(entries[htmlEntry]).toString('utf8');
  const mdText = Buffer.from(entries[mdEntry]).toString('utf8');
  expect(htmlText).toContain('option-card');
  expect(htmlText).toContain('data:image/png;base64,');
  expect(htmlText).toContain('DeepSeek');
  expect(mdText).toContain('![第 1 题选项 A 配图](figures/');
  expect(names.some((n) => n.startsWith('figures/') && n.includes('_opt_A_'))).toBe(true);

  const PNG_OPT_A_ALT = makePng(80, 80, 45);
  const PNG_STEM = makePng(160, 100, 110);

  // [P0-2] Cross-paper student auth isolation: paper2 shares poolQId but is UNPUBLISHED -> s1 gets 200 on pool & paper1, MUST get 403 on paper2!
  expect((await env.s1('GET', `/papers/${paper2Id}/questions/${pq2Id}/options/A/figure`)).statusCode).toBe(403);

  // [P2-3] Weak ETag and comma-separated If-None-Match return 304
  const weakNotMod = await env.t1('GET', `/questions/${poolQId}/options/A/figure`, undefined, {
    'if-none-match': `"other-etag", W/${etag}`,
  });
  expect(weakNotMod.statusCode).toBe(304);

  // [P0-1] Seed a student mistake with showAnswers=false (analysisLatex='') and verify recrop updates sibling paper fullLatex + monotonic updatedAt without leaking analysisLatex
  const mistakeId = randomUUID();
  await db.put('mistakes', {
    id: mistakeId,
    ownerId: student1.id,
    title: '第 1 题',
    stemLatex: '原题干',
    studentWrongLatex: 'A',
    analysisLatex: '',
    questionId: poolQId,
    paperQuestionId: pq1Id,
    questionResultId: qrId,
    figureSvg: null,
    figureImageKey: null,
    figureMode: 'auto',
    mastered: false,
    favorite: false,
    attemptCount: 1,
    corrections: [],
    normalizedText: '原题干',
    embedding: null,
    embeddingSpace: '',
    createdAt: at,
    updatedAt: at,
  });
  const p1BeforeRecrop = (await db.get('papers', paper1Id))!;
  const p2BeforeRecrop = (await db.get('papers', paper2Id))!;
  const poolBeforeRecrop = (await db.get('questions', poolQId))!;
  const pq1BeforeRecrop = (await db.get('paperQuestions', pq1Id))!;
  const pq2BeforeRecrop = (await db.get('paperQuestions', pq2Id))!;
  const mBeforeRecrop = (await db.get('mistakes', mistakeId))!;

  // [P1-3 API] Spy cleanIllustrationCrop to verify manual recrop passes stripStrayEdges: false
  const cleanSpy = vi.spyOn(env.workflow.deps.py, 'cleanIllustrationCrop').mockResolvedValue({
    data: PNG_OPT_A_ALT.toString('base64'),
    width: 80,
    height: 80,
    trimmedEdges: false,
    cleanedBackground: true,
  });

  // 3. Recrop option A on paper 1 -> updates paper 1, pool question, sibling paper 2, fullLatex, monotonic timestamps, and cleans up unreferenced old optAKey
  const recropRes = await env.t1('POST', `/papers/${paper1Id}/questions/${pq1Id}/options/A/recrop-figure`, {
    page: 1,
    bbox: [50, 50, 180, 180],
    cleanBackground: true,
    expectedUpdatedAt: pq1BeforeRecrop.updatedAt,
  });
  expect(recropRes.statusCode).toBe(200);
  expect(cleanSpy).toHaveBeenCalledWith(expect.any(Buffer), {
    mode: 'option',
    stripStrayEdges: false,
  });
  cleanSpy.mockRestore();

  const recroppedQ = recropRes.json();
  const newOptAKey = recroppedQ.structuredOptions.find((o: { key: string }) => o.key === 'A')?.figureImageKey;
  expect(newOptAKey).toBeTruthy();
  expect(newOptAKey).not.toBe(optAKey);
  expect(storage.has(newOptAKey)).toBe(true);
  // Old optAKey has zero remaining references across pool/paperQuestions -> must be cleaned up!
  expect(storage.has(optAKey)).toBe(false);

  // Sibling paper 2, pool question, both papers' fullLatex/updatedAt, and mistake updatedAt are strictly monotonic; showAnswers=false mistake keeps empty analysisLatex
  const poolAfter = (await db.get('questions', poolQId))!;
  const sibAfter = (await db.get('paperQuestions', pq2Id))!;
  const p1After = (await db.get('papers', paper1Id))!;
  const p2After = (await db.get('papers', paper2Id))!;
  const mAfter = (await db.get('mistakes', mistakeId))!;
  expect(poolAfter.structuredOptions[0].figureImageKey).toBe(newOptAKey);
  expect(sibAfter.structuredOptions?.[0]?.figureImageKey).toBe(newOptAKey);
  expect(poolAfter.updatedAt > poolBeforeRecrop.updatedAt).toBe(true);
  expect(recroppedQ.updatedAt > pq1BeforeRecrop.updatedAt).toBe(true);
  expect(sibAfter.updatedAt > pq2BeforeRecrop.updatedAt).toBe(true);
  expect(p1After.updatedAt > p1BeforeRecrop.updatedAt).toBe(true);
  expect(p2After.updatedAt > p2BeforeRecrop.updatedAt).toBe(true);
  expect(p1After.fullLatex).toContain('DeepSeek');
  expect(p2After.fullLatex).toContain('DeepSeek');
  expect(mAfter.updatedAt > mBeforeRecrop.updatedAt).toBe(true);
  expect(mAfter.analysisLatex).toBe('');

  // [P1-4] Stale expectedUpdatedAt returns 412 on recrop, option clear, and stem clear
  const staleRecrop = await env.t1('POST', `/papers/${paper1Id}/questions/${pq1Id}/options/A/recrop-figure`, {
    page: 1,
    bbox: [50, 50, 180, 180],
    cleanBackground: false,
    expectedUpdatedAt: pq1BeforeRecrop.updatedAt,
  });
  expect(staleRecrop.statusCode).toBe(412);
  const staleDelOpt = await env.t1(
    'DELETE',
    `/papers/${paper1Id}/questions/${pq1Id}/options/A/figure?expectedUpdatedAt=${encodeURIComponent(pq1BeforeRecrop.updatedAt)}`,
  );
  expect(staleDelOpt.statusCode).toBe(412);
  const staleDelStem = await env.t1(
    'DELETE',
    `/papers/${paper1Id}/questions/${pq1Id}/figure?expectedUpdatedAt=${encodeURIComponent(pq1BeforeRecrop.updatedAt)}`,
  );
  expect(staleDelStem.statusCode).toBe(412);

  // [P1-4] Non-choice guard: written question returns 400 and leaves zero orphan object in storage
  const writtenPqId = randomUUID();
  await db.put('paperQuestions', {
    ...(await db.get('paperQuestions', pq1Id))!,
    id: writtenPqId,
    questionId: null,
    orderIndex: 5,
    no: '99',
    kind: 'written',
    optionsJson: [],
    structuredOptions: [],
    parts: [],
  });
  const storageKeysBeforeWritten = new Set(storage.keys());
  const writtenRecrop = await env.t1(
    'POST',
    `/papers/${paper1Id}/questions/${writtenPqId}/options/A/recrop-figure`,
    { page: 1, bbox: [40, 40, 160, 160], cleanBackground: false },
  );
  expect(writtenRecrop.statusCode).toBe(400);
  expect([...storage.keys()].filter((k) => !storageKeysBeforeWritten.has(k))).toEqual([]);

  // 4. Recrop option on a legacy in_stem_figure question with stem figure -> clearStemFigure clears stem figure and standalone DELETE .../figure works safely
  const legacyStemKey = `papers/${paper1Id}/figures/legacy-4icons.png`;
  const sharedStemKey = `papers/${paper1Id}/figures/shared-stem.png`;
  storage.set(legacyStemKey, PNG_STEM);
  storage.set(sharedStemKey, PNG_STEM);
  const legacyPqId = randomUUID();
  const sharedHolderPqId = randomUUID();
  await db.put('paperQuestions', {
    id: legacyPqId,
    paperId: paper1Id,
    questionId: null,
    ownerId: teacher1.id,
    orderIndex: 1,
    no: '2',
    kind: 'choice',
    maxScore: 3,
    stemLatex: '旧版打包图选择题',
    optionsJson: [],
    structuredOptions: [],
    optionLayout: 'in_stem_figure',
    parts: [],
    answerLatex: 'C',
    analysisLatex: '',
    answerSource: 'official',
    figureKind: 'illustration',
    diagramSpec: null,
    figureSvg: null,
    figureTikz: null,
    figureCaption: null,
    figureImageKey: legacyStemKey,
    figureMode: 'image',
    knowledgePoints: [],
    rubric: [],
    normalizedText: '旧版打包图选择题',
    embedding: null,
    embeddingSpace: '',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('paperQuestions', {
    ...(await db.get('paperQuestions', legacyPqId))!,
    id: sharedHolderPqId,
    orderIndex: 6,
    no: '98',
    figureImageKey: sharedStemKey,
  });
  const legacyRecrop = await env.t1('POST', `/papers/${paper1Id}/questions/${legacyPqId}/options/C/recrop-figure`, {
    page: 1,
    bbox: [100, 100, 260, 240],
    cleanBackground: false,
  });
  expect(legacyRecrop.statusCode).toBe(200);
  const legacyUpdated = legacyRecrop.json();
  expect(legacyUpdated.optionLayout).toBe('grid-2');
  expect(legacyUpdated.figureImageKey).toBe(legacyStemKey);
  const legacyCKey = legacyUpdated.structuredOptions.find((o: { key: string }) => o.key === 'C')?.figureImageKey;
  expect(legacyCKey).toBeTruthy();
  expect(storage.has(legacyCKey)).toBe(true);

  // Clear old stem figure via DELETE /papers/:paperId/questions/:qid/figure -> deletes unreferenced legacyStemKey while keeping option C!
  const clearStemRes = await env.t1(
    'DELETE',
    `/papers/${paper1Id}/questions/${legacyPqId}/figure?expectedUpdatedAt=${encodeURIComponent(legacyUpdated.updatedAt)}`,
  );
  expect(clearStemRes.statusCode).toBe(200);
  expect(clearStemRes.json().figureImageKey).toBeNull();
  expect(clearStemRes.json().structuredOptions.find((o: { key: string }) => o.key === 'C')?.figureImageKey).toBe(legacyCKey);
  expect(storage.has(legacyStemKey)).toBe(false);

  // Re-attach sharedStemKey to legacyPqId and remove it -> sharedStemKey is STILL referenced by sharedHolderPqId so MUST NOT be deleted!
  const legacyCur = (await db.get('paperQuestions', legacyPqId))!;
  await db.put('paperQuestions', { ...legacyCur, figureImageKey: sharedStemKey });
  const clearSharedStemRes = await env.t1('DELETE', `/papers/${paper1Id}/questions/${legacyPqId}/figure`);
  expect(clearSharedStemRes.statusCode).toBe(200);
  expect(clearSharedStemRes.json().figureImageKey).toBeNull();
  expect(storage.has(sharedStemKey)).toBe(true);

  // 5. Clear option C figure -> removes reference and deletes orphaned blob
  const clearRes = await env.t1('DELETE', `/papers/${paper1Id}/questions/${legacyPqId}/options/C/figure`);
  expect(clearRes.statusCode).toBe(200);
  expect(clearRes.json().structuredOptions.find((o: { key: string }) => o.key === 'C')?.figureImageKey).toBeNull();
  expect(storage.has(legacyCKey)).toBe(false);

  // 6. [P1-1 & P1-2] POST /api/papers/:id/questions with optionFigureImages:
  // 6a. Only optionsJson (no structuredOptions) + optionFigureImages binds option figures cleanly!
  const createFromJsonOnly = await env.t1('POST', `/papers/${paper1Id}/questions`, {
    no: '3',
    kind: 'choice',
    maxScore: 3,
    stemLatex: '拍照录入四图标选择题',
    optionsJson: ['A. DeepSeek', 'B. ChatGPT'],
    optionLayout: 'inline-4',
    optionFigureImages: [
      { optionKey: 'A', mime: 'image/png', data: PNG_OPT_A.toString('base64') },
      { optionKey: 'B', mime: 'image/png', data: PNG_OPT_B.toString('base64') },
      // Unmatched extra optionKey 'Z' on brand-new (!reused) question -> must NOT leak orphan in storage!
      { optionKey: 'Z', mime: 'image/png', data: PNG_OPT_A_ALT.toString('base64') },
    ],
  });
  expect(createFromJsonOnly.statusCode).toBe(201);
  const createdQ = createFromJsonOnly.json();
  const createdOptAKey = createdQ.structuredOptions[0].figureImageKey;
  expect(createdOptAKey).toMatch(/^questions\/.+\/figures\/opt-A-/);
  expect(storage.has(createdOptAKey)).toBe(true);
  expect([...storage.keys()].some((k) => k.includes('opt-Z-'))).toBe(false);

  // 6b. Duplicate optionKey returns 400 and leaves zero storage orphan
  const keysBeforeDup = new Set(storage.keys());
  const dupRes = await env.t1('POST', `/papers/${paper1Id}/questions`, {
    no: '4',
    kind: 'choice',
    maxScore: 3,
    stemLatex: '重复上传选项图测试',
    optionsJson: ['A. 一', 'B. 二'],
    optionFigureImages: [
      { optionKey: 'A', mime: 'image/png', data: PNG_OPT_A.toString('base64') },
      { optionKey: 'a', mime: 'image/png', data: PNG_OPT_B.toString('base64') },
    ],
  });
  expect(dupRes.statusCode).toBe(400);
  expect([...storage.keys()].filter((k) => !keysBeforeDup.has(k))).toEqual([]);

  // 6c. [P1-2] Dedup with SAME option image bytes reuses pool question and deletes new temp uploads; DIFFERENT option image bytes creates distinct pool question!
  const keysBeforeReuse = new Set(storage.keys());
  const createSameBytes = await env.t1('POST', `/papers/${paper2Id}/questions`, {
    no: '3',
    kind: 'choice',
    maxScore: 3,
    stemLatex: '拍照录入四图标选择题',
    optionsJson: ['A. DeepSeek', 'B. ChatGPT'],
    optionLayout: 'inline-4',
    optionFigureImages: [
      { optionKey: 'A', mime: 'image/png', data: PNG_OPT_A.toString('base64') },
      { optionKey: 'B', mime: 'image/png', data: PNG_OPT_B.toString('base64') },
    ],
  });
  expect(createSameBytes.statusCode).toBe(201);
  expect(createSameBytes.json().questionId).toBe(createdQ.questionId);
  // Temp uploads cleaned up!
  expect([...storage.keys()].filter((k) => !keysBeforeReuse.has(k))).toEqual([]);

  const createDiffBytes = await env.t1('POST', `/papers/${paper2Id}/questions`, {
    no: '4',
    kind: 'choice',
    maxScore: 3,
    stemLatex: '拍照录入四图标选择题',
    optionsJson: ['A. DeepSeek', 'B. ChatGPT'],
    optionLayout: 'inline-4',
    optionFigureImages: [
      { optionKey: 'A', mime: 'image/png', data: PNG_OPT_A_ALT.toString('base64') },
      { optionKey: 'B', mime: 'image/png', data: PNG_OPT_B.toString('base64') },
    ],
  });
  expect(createDiffBytes.statusCode).toBe(201);
  expect(createDiffBytes.json().questionId).not.toBe(createdQ.questionId);

  // 7. [P1-5] Unlinked paperQuestion (questionId === null) PATCH clearing option figures & POST /paper-questions/:qid/split retire old option figures
  const unlinkedOptKey = `papers/${paper1Id}/questions/unlinked/figures/opt-A-retire.png`;
  storage.set(unlinkedOptKey, PNG_OPT_A);
  const unlinkedPqId = randomUUID();
  await db.put('paperQuestions', {
    ...(await db.get('paperQuestions', legacyPqId))!,
    id: unlinkedPqId,
    questionId: null,
    orderIndex: 7,
    no: '97',
    kind: 'choice',
    optionLayout: 'grid-2',
    optionsJson: ['A. 图'],
    structuredOptions: [{ key: 'A', contentLatex: '图', figureSvg: null, figureImageKey: unlinkedOptKey }],
    figureImageKey: null,
  });
  const patchToWritten = await env.t1('PATCH', `/paper-questions/${unlinkedPqId}`, {
    kind: 'written',
    optionsJson: [],
    structuredOptions: [],
  });
  expect(patchToWritten.statusCode).toBe(200);
  expect(storage.has(unlinkedOptKey)).toBe(false);

  // Splitting on paper1Id (which has a published batch / open assignment) must be blocked with 409 (Track 2 P0-1)
  const blockedSplitRes = await env.t1('POST', `/paper-questions/${legacyPqId}/split`, {
    parts: [
      { no: '98(1)', kind: 'written', maxScore: 2, stemLatex: '拆问1' },
      { no: '98(2)', kind: 'written', maxScore: 2, stemLatex: '拆问2' },
    ],
  });
  expect(blockedSplitRes.statusCode).toBe(409);

  // Splitting an unlinked paperQuestion on idle paper2Id retires old option figures cleanly
  const splitOptKey = `papers/${paper2Id}/questions/split/figures/opt-A-split.png`;
  storage.set(splitOptKey, PNG_OPT_A);
  const splitPqId = randomUUID();
  await db.put('paperQuestions', {
    ...(await db.get('paperQuestions', legacyPqId))!,
    id: splitPqId,
    paperId: paper2Id,
    questionId: null,
    orderIndex: 8,
    no: '96',
    kind: 'choice',
    optionLayout: 'grid-2',
    optionsJson: ['A. 图'],
    structuredOptions: [{ key: 'A', contentLatex: '图', figureSvg: null, figureImageKey: splitOptKey }],
    figureImageKey: null,
  });
  const splitRes = await env.t1('POST', `/paper-questions/${splitPqId}/split`, {
    parts: [
      { no: '96(1)', kind: 'written', maxScore: 2, stemLatex: '拆问1' },
      { no: '96(2)', kind: 'written', maxScore: 2, stemLatex: '拆问2' },
    ],
  });
  expect(splitRes.statusCode).toBe(200);
  expect(storage.has(splitOptKey)).toBe(false);

  // 8. [P2-3] Export respects figureMode === 'image' over SVG & avoids empty 'A.' shell fallback when pure-figure options fail to load
  const poolForExport = (await db.get('questions', poolQId))!;
  const pqForExport = (await db.get('paperQuestions', pq1Id))!;
  const svgStr = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><circle cx="10" cy="10" r="8"/></svg>';
  await db.put('paperQuestions', {
    ...pqForExport,
    figureMode: 'image',
    structuredOptions: [
      { key: 'A', contentLatex: 'DeepSeek', figureSvg: svgStr, figureImageKey: newOptAKey },
      { key: 'B', contentLatex: 'ChatGPT', figureSvg: null, figureImageKey: optBKey },
    ],
  });
  await db.put('questions', { ...poolForExport, figureMode: 'image' });
  const zipImgMode = await exportBatchMistakeWorksheets(env.workflow, (await db.get('batches', batchId))!);
  const entriesImgMode = readZipEntries(zipImgMode);
  const htmlImgMode = Buffer.from(
    entriesImgMode[Object.keys(entriesImgMode).find((n) => n.endsWith('.html'))!],
  ).toString('utf8');
  expect(htmlImgMode).toContain('data:image/png;base64,');
  expect(htmlImgMode).not.toContain('class="option-fig option-fig-svg"');
  expect(htmlImgMode).not.toContain('<circle cx="10"');

  const fetchCreatedOptA = await env.t1(
    'GET',
    `/papers/${paper1Id}/questions/${createdQ.id}/options/A/figure`,
  );
  expect(fetchCreatedOptA.statusCode).toBe(200);
}

describe('Per-option figures auth, recrop, cleanup, and export', () => {
  it('passes complete lifecycle on MemoryRepositories', async () => {
    await runCoreSuite(false);
  });

  it('retries cleanly when paperQuestion.questionId concurrently rebinds (null -> Q1 and Q1 -> Q2) without corrupting Q1 (Backend P0-1)', async () => {
    const env = await setupEnv(false);
    const { db, storage, at, teacher1 } = env;
    const paperId = randomUUID();
    const q1Id = randomUUID();
    const q2Id = randomUUID();
    const pqId = randomUUID();
    await db.put('papers', {
      id: paperId,
      ownerId: teacher1.id,
      title: '并发换绑测试卷',
      subject: '数学',
      sourceKind: 'library',
      pageCount: 1,
      sourceFiles: [],
      answerFiles: [],
      status: 'done',
      fullLatex: '',
      createdAt: at,
      updatedAt: at,
    });
    storage.set(pageKey('paper', paperId, 1, 'full'), PNG_PAGE);
    const makePool = (idVal: string, label: string) =>
      db.put('questions', {
        id: idVal,
        ownerId: teacher1.id,
        poolStatus: 'verified',
        subject: '数学',
        kind: 'choice',
        defaultMaxScore: 3,
        stemLatex: `题干 ${label}`,
        optionsJson: ['A. 选1', 'B. 选2'],
        structuredOptions: [
          { key: 'A', contentLatex: '选1', figureSvg: null, figureImageKey: null },
          { key: 'B', contentLatex: '选2', figureSvg: null, figureImageKey: null },
        ],
        optionLayout: 'grid-2',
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
        contentFingerprint: `fp-${label}`,
        variantOfId: null,
        usageCount: 1,
        normalizedText: label,
        embedding: null,
        embeddingSpace: '',
        createdAt: at,
        updatedAt: at,
      });
    await makePool(q1Id, 'Q1');
    await makePool(q2Id, 'Q2');
    await db.put('paperQuestions', {
      id: pqId,
      paperId,
      questionId: q1Id,
      ownerId: teacher1.id,
      orderIndex: 0,
      no: '1',
      kind: 'choice',
      maxScore: 3,
      stemLatex: '题干 Q1',
      optionsJson: ['A. 选1', 'B. 选2'],
      structuredOptions: [
        { key: 'A', contentLatex: '选1', figureSvg: null, figureImageKey: null },
        { key: 'B', contentLatex: '选2', figureSvg: null, figureImageKey: null },
      ],
      optionLayout: 'grid-2',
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
      normalizedText: 'Q1',
      embedding: null,
      embeddingSpace: '',
      createdAt: at,
      updatedAt: at,
    });

    // Place live row on Q2, and intercept attempt 1's pre-lock tx.get('paperQuestions', pqId) to return stale Q1
    // so we simulate a concurrent Q1 -> Q2 rebind right between pre-read and lock without deadlocking MemoryRepositories' single mutex.
    await db.put('paperQuestions', { ...(await db.get('paperQuestions', pqId))!, questionId: q2Id });
    const origTx = db.transaction.bind(db);
    let txCalls = 0;
    vi.spyOn(db, 'transaction').mockImplementation(async (fn) => {
      txCalls += 1;
      const attempt = txCalls;
      return origTx(async (tx) => {
        if (attempt === 1) {
          const origGet = tx.get.bind(tx);
          let staleServed = false;
          tx.get = (async (table: Parameters<typeof tx.get>[0], rowId: string) => {
            const res = await origGet(table, rowId);
            if (!staleServed && table === 'paperQuestions' && rowId === pqId && res) {
              staleServed = true;
              return { ...res, questionId: q1Id };
            }
            return res;
          }) as typeof tx.get;
        }
        return fn(tx);
      });
    });

    const res = await env.t1('POST', `/papers/${paperId}/questions/${pqId}/options/A/recrop-figure`, {
      page: 1,
      bbox: [40, 40, 180, 180],
      cleanBackground: false,
    });
    expect(res.statusCode).toBe(200);
    expect(txCalls).toBe(2);
    const q1After = (await db.get('questions', q1Id))!;
    const q2After = (await db.get('questions', q2Id))!;
    // Q1 must remain untouched, Q2 must receive the new option A figure!
    expect(q1After.structuredOptions[0].figureImageKey).toBeNull();
    expect(q2After.structuredOptions[0].figureImageKey).toBeTruthy();
  });

  it.skipIf(!process.env.TEST_DATABASE_URL)(
    'passes complete lifecycle on real PostgreSQL 16',
    async () => {
      await runCoreSuite(true);
    },
  );
});
