import { randomBytes, randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryRepositories, migrate, pgFromEnv } from '@hongbi/db';
import type { Repositories } from '@hongbi/db';
import { hashPassword, pageKey, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import type { StorageAdapter } from '@hongbi/grading-core';
import { LocalEvents, Workflow, now } from '@hongbi/worker';
import { buildApi } from './index.js';

const ORIGIN = 'https://hongbi.test';

function makePng(width: number, height: number): Buffer {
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
  const raw = Buffer.alloc(rowLen * height, 245);
  for (let y = 0; y < height; y++) {
    raw[y * rowLen] = 0;
    if (y >= 40 && y < 120) {
      for (let x = 40; x < 200; x++) {
        const idx = y * rowLen + 1 + x * 3;
        raw[idx] = 30;
        raw[idx + 1] = 30;
        raw[idx + 2] = 180;
      }
    }
    if (y >= 260 && y < 340) {
      for (let x = 60; x < 300; x++) {
        const idx = y * rowLen + 1 + x * 3;
        raw[idx] = 190;
        raw[idx + 1] = 25;
        raw[idx + 2] = 25;
      }
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG_PAGE = makePng(400, 500);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

async function setupEnv() {
  let db: Repositories;
  const testDbUrl = process.env.TEST_DATABASE_URL;
  if (testDbUrl) {
    await migrate(testDbUrl);
    db = pgFromEnv({ DATABASE_URL: testDbUrl });
  } else {
    db = new MemoryRepositories();
  }

  const store = new Map<string, Buffer>();
  const storage: StorageAdapter = {
    put: async (k: string, b: Buffer) => {
      store.set(k, Buffer.from(b));
    },
    get: async (k: string) => {
      const found = store.get(k);
      if (!found) throw Object.assign(new Error(`missing key: ${k}`), { code: 'ENOENT' });
      return found;
    },
    delete: async (k: string) => {
      store.delete(k);
    },
  };

  const events = new LocalEvents();
  const secrets = new SecretBox(randomBytes(32).toString('hex'));
  const py = new PyToolsClient('http://127.0.0.1:1');
  const workflow = new Workflow({
    db,
    storage,
    events,
    py,
    resolveModel: async () => undefined,
  });
  const app = await buildApi({
    workflow,
    dispatcher: { enqueue: async () => {} },
    box: secrets,
    origin: ORIGIN,
    secureCookie: false,
  });
  cleanups.push(async () => {
    await app.close();
  });

  const ts = now();
  const suffix = randomUUID().slice(0, 8);
  const teacherPass = 'TeacherPass!2026';
  const otherTeacherPass = 'OtherPass!2026';
  const studentPass = 'StudentPass!2026';
  const adminPass = 'AdminPass!2026';

  const adminUser = await db.put('users', {
    id: randomUUID(),
    username: `a_${suffix}`,
    role: 'admin',
    passwordHash: await hashPassword(adminPass),
    authVersion: 1,
    prefs: {
      locale: 'zh-CN',
      embeddingMode: 'auto',
      defaultHighRes: false,
      defaultSolveBeforeGrade: false,
      defaultRecheckMode: 'off',
    },
    disabled: false,
    createdAt: ts,
  });

  const teacherUser = await db.put('users', {
    id: randomUUID(),
    username: `t_${suffix}`,
    role: 'teacher',
    passwordHash: await hashPassword(teacherPass),
    authVersion: 1,
    prefs: {
      locale: 'zh-CN',
      embeddingMode: 'auto',
      defaultHighRes: false,
      defaultSolveBeforeGrade: false,
      defaultRecheckMode: 'off',
    },
    disabled: false,
    createdAt: ts,
  });

  const otherTeacher = await db.put('users', {
    id: randomUUID(),
    username: `o_${suffix}`,
    role: 'teacher',
    passwordHash: await hashPassword(otherTeacherPass),
    authVersion: 1,
    prefs: {
      locale: 'zh-CN',
      embeddingMode: 'auto',
      defaultHighRes: false,
      defaultSolveBeforeGrade: false,
      defaultRecheckMode: 'off',
    },
    disabled: false,
    createdAt: ts,
  });

  const studentUser = await db.put('users', {
    id: randomUUID(),
    username: `s_${suffix}`,
    role: 'student',
    passwordHash: await hashPassword(studentPass),
    authVersion: 1,
    prefs: {
      locale: 'zh-CN',
      embeddingMode: 'auto',
      defaultHighRes: false,
      defaultSolveBeforeGrade: false,
      defaultRecheckMode: 'off',
    },
    disabled: false,
    createdAt: ts,
  });

  const loginAs = async (username: string, password: string) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: ORIGIN },
      payload: { username, password },
    });
    expect(res.statusCode).toBe(200);
    return res.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  };

  const teacherCookie = await loginAs(teacherUser.username, teacherPass);
  const otherTeacherCookie = await loginAs(otherTeacher.username, otherTeacherPass);
  const studentCookie = await loginAs(studentUser.username, studentPass);
  const adminCookie = await loginAs(adminUser.username, adminPass);

  const cls = await db.put('classes', {
    id: randomUUID(),
    ownerId: teacherUser.id,
    name: `七年级一班-${suffix}`,
    code: String(Math.floor(100000 + Math.random() * 899999)),
    createdAt: ts,
  });
  await db.put('memberships', {
    id: randomUUID(),
    classId: cls.id,
    studentId: studentUser.id,
    joinedAt: ts,
  });

  const batch = await db.put('batches', {
    id: randomUUID(),
    ownerId: teacherUser.id,
    title: `几何测验-${suffix}`,
    classId: cls.id,
    paperId: null,
    providerId: null,
    promptTemplateId: null,
    highRes: false,
    solveBeforeGrade: false,
    recheckMode: 'off',
    draftStandard: null,
    referenceText: '',
    referenceFiles: [],
    instructions: '',
    published: true,
    showAnswers: true,
    aiSummary: null,
    createdAt: ts,
  });

  const subId = randomUUID();
  const sub = await db.put('submissions', {
    id: subId,
    batchId: batch.id,
    studentId: studentUser.id,
    label: '李明',
    sourceFiles: [{ key: `src/${subId}.png`, mime: 'image/png', name: 'page1.png', bytes: PNG_PAGE.length }],
    status: 'done',
    totalScore: 4,
    maxScore: 8,
    needsReviewCount: 0,
    exportKey: null,
    exportDetailedKey: null,
    answerSheetWarning: null,
    pageCount: 1,
    progressText: '已完成',
    error: null,
    createdAt: ts,
    updatedAt: ts,
  });

  // 写入渲染页图，支持真实 sharp 裁切
  await storage.put(pageKey('submission', sub.id, 1, 'full'), PNG_PAGE);
  await storage.put(pageKey('submission', sub.id, 1, 'preview'), PNG_PAGE);

  const assignment = await db.put('assignments', {
    id: randomUUID(),
    ownerId: teacherUser.id,
    classId: cls.id,
    batchId: batch.id,
    title: `在线作业-${suffix}`,
    description: '',
    attachments: [],
    dueAt: null,
    allowResubmit: false,
    status: 'open',
    createdAt: ts,
    updatedAt: ts,
  });

  await db.put('assignmentSubmissions', {
    id: randomUUID(),
    assignmentId: assignment.id,
    studentId: studentUser.id,
    submissionId: sub.id,
    files: sub.sourceFiles,
    state: 'returned',
    revision: 1,
    submittedAt: ts,
    returnedAt: ts,
    updatedAt: ts,
  });

  const oldFullSliceKey = `submissions/${sub.id}/slices/q12-old.webp`;
  const oldWrongSliceKey = `submissions/${sub.id}/slices/q13-old.webp`;
  await storage.put(oldFullSliceKey, Buffer.from('OLD_FULL_SLICE_BYTES'));
  await storage.put(oldWrongSliceKey, Buffer.from('OLD_WRONG_SLICE_BYTES'));

  const fullScoreQr = await db.put('questionResults', {
    id: randomUUID(),
    submissionId: sub.id,
    paperQuestionId: null,
    questionId: null,
    paperItemId: null,
    orderIndex: 0,
    questionNo: '12',
    page: 1,
    pages: [1],
    anchorY: 360,
    selectedOption: null,
    answerRegions: [
      { page: 1, bbox: [40, 260, 960, 380], kind: 'work', warning: '与第 13 题在第 1 页作答框高度重叠' },
      { page: 1, bbox: [40, 500, 960, 620], kind: 'work', warning: '与第 13 题在第 1 页作答框高度重叠' },
    ],
    answerSliceKey: oldFullSliceKey,
    partResults: [],
    verdict: 'correct',
    score: 3,
    maxScore: 3,
    status: 'ok',
    studentAnswerLatex: '100^\\circ',
    studentSteps: [],
    stepScores: [],
    stepScoresOverridden: false,
    errorTag: null,
    comment: '作答正确',
    wrongExcerptLatex: null,
    teacherOverridden: true,
    aiMeta: {
      model: 'test-model',
      durationMs: 120,
      inputTokens: 100,
      outputTokens: 50,
      positionWarning: '与第 13 题在第 1 页作答框高度重叠',
    },
    recheck: null,
    updatedAt: ts,
  });

  const wrongScoreQr = await db.put('questionResults', {
    id: randomUUID(),
    submissionId: sub.id,
    paperQuestionId: null,
    questionId: null,
    paperItemId: null,
    orderIndex: 1,
    questionNo: '13',
    page: 1,
    pages: [1],
    anchorY: 420,
    selectedOption: null,
    answerRegions: [
      { page: 1, bbox: [40, 80, 920, 240], kind: 'work', warning: '与第 12 题在第 1 页作答框高度重叠' },
      { page: 1, bbox: [40, 520, 920, 680], kind: 'work', warning: '与第 12 题在第 1 页作答框高度重叠' },
    ],
    answerSliceKey: oldWrongSliceKey,
    partResults: [],
    verdict: 'partial',
    score: 1,
    maxScore: 5,
    status: 'ok',
    studentAnswerLatex: '12',
    studentSteps: ['步骤 1'],
    stepScores: [],
    stepScoresOverridden: false,
    errorTag: 'calculation',
    comment: '计算有误',
    wrongExcerptLatex: '求角度',
    teacherOverridden: true,
    aiMeta: {
      model: 'test-model',
      durationMs: 120,
      inputTokens: 100,
      outputTokens: 50,
      positionWarning: '与第 12 题在第 1 页作答框高度重叠',
    },
    recheck: null,
    updatedAt: ts,
  });

  await db.put('mistakes', {
    id: randomUUID(),
    ownerId: studentUser.id,
    questionResultId: wrongScoreQr.id,
    paperQuestionId: null,
    questionId: null,
    attemptCount: 1,
    historyResultIds: [wrongScoreQr.id],
    title: '第 13 题',
    stemLatex: '求角度',
    studentWrongLatex: '12',
    analysisLatex: '计算有误',
    figureSvg: null,
    figureImageKey: null,
    figureMode: 'auto',
    topicIds: [],
    favorite: false,
    mastered: false,
    corrections: [],
    similarItems: [],
    normalizedText: '求角度',
    embedding: null,
    embeddingSpace: '',
    createdAt: ts,
    updatedAt: ts,
  });

  const oldExportKey = `submissions/${sub.id}/exports/compact-old.pdf`;
  const oldExportDetailedKey = `submissions/${sub.id}/exports/detailed-old.pdf`;
  await storage.put(oldExportKey, Buffer.from('%PDF-1.4-OLD-COMPACT'));
  await storage.put(oldExportDetailedKey, Buffer.from('%PDF-1.4-OLD-DETAILED'));
  await db.put('submissions', {
    ...sub,
    exportKey: oldExportKey,
    exportDetailedKey: oldExportDetailedKey,
  });

  return {
    app,
    db,
    store,
    storage,
    events,
    py,
    teacherUser,
    batch,
    sub,
    assignment,
    fullScoreQr,
    wrongScoreQr,
    oldFullSliceKey,
    oldWrongSliceKey,
    oldExportKey,
    oldExportDetailedKey,
    teacherCookie,
    otherTeacherCookie,
    studentCookie,
    adminCookie,
  };
}

describe('Issue #63 multi-region cleanup, whole-group replace & role auth', () => {
  it('supports whole-group replace and single-region delete without altering scores, syncs teacher & student views, and enforces auth/bounds', async () => {
    const {
      app,
      db,
      store,
      sub,
      assignment,
      fullScoreQr,
      wrongScoreQr,
      oldFullSliceKey,
      oldWrongSliceKey,
      teacherCookie,
      otherTeacherCookie,
      studentCookie,
    } = await setupEnv();

    // 1. 角色鉴权矩阵：学生 403 / 跨教师 403 / 越界索引 400
    const studentDel = await app.inject({
      method: 'DELETE',
      url: `/api/results/${wrongScoreQr.id}/answer-regions/0`,
      headers: { cookie: studentCookie, origin: ORIGIN },
    });
    expect(studentDel.statusCode).toBe(403);

    const studentRecrop = await app.inject({
      method: 'POST',
      url: `/api/results/${fullScoreQr.id}/recrop-slice`,
      headers: { cookie: studentCookie, origin: ORIGIN },
      payload: { page: 1, bbox: [40, 80, 600, 260] },
    });
    expect(studentRecrop.statusCode).toBe(403);

    const otherTeacherDel = await app.inject({
      method: 'DELETE',
      url: `/api/results/${wrongScoreQr.id}/answer-regions/0`,
      headers: { cookie: otherTeacherCookie, origin: ORIGIN },
    });
    expect(otherTeacherDel.statusCode).toBe(403);

    const otherTeacherRecrop = await app.inject({
      method: 'POST',
      url: `/api/results/${fullScoreQr.id}/recrop-slice`,
      headers: { cookie: otherTeacherCookie, origin: ORIGIN },
      payload: { page: 1, bbox: [40, 80, 600, 260] },
    });
    expect(otherTeacherRecrop.statusCode).toBe(403);

    const negativeIdx = await app.inject({
      method: 'DELETE',
      url: `/api/results/${wrongScoreQr.id}/answer-regions/-1`,
      headers: { cookie: teacherCookie, origin: ORIGIN },
    });
    expect(negativeIdx.statusCode).toBe(400);

    const oobIdx = await app.inject({
      method: 'DELETE',
      url: `/api/results/${wrongScoreQr.id}/answer-regions/5`,
      headers: { cookie: teacherCookie, origin: ORIGIN },
    });
    expect(oobIdx.statusCode).toBe(400);

    // 2. 满分题整组替换（regionIndex: undefined）：清空 2 块旧框，仅留新单框（source: 'teacher'），保留 score/teacherOverridden，清理旧切片与导出 PDF 缓存
    const replaceAllRes = await app.inject({
      method: 'POST',
      url: `/api/results/${fullScoreQr.id}/recrop-slice`,
      headers: { cookie: teacherCookie, origin: ORIGIN },
      payload: { page: 1, bbox: [50, 90, 520, 250], expectedUpdatedAt: fullScoreQr.updatedAt },
    });
    expect(replaceAllRes.statusCode).toBe(200);
    const replacedFull = replaceAllRes.json();
    expect(replacedFull.answerRegions).toEqual([
      { page: 1, bbox: [50, 90, 520, 250], kind: 'work', source: 'teacher' },
    ]);
    expect(replacedFull.answerSliceKey).toBeTruthy();
    expect(replacedFull.answerSliceKey).not.toBe(oldFullSliceKey);
    expect(store.has(oldFullSliceKey)).toBe(false);
    expect(store.has(replacedFull.answerSliceKey)).toBe(true);
    expect(replacedFull.aiMeta?.positionWarning).toBeUndefined();
    // 评分与教师修改记录 100% 不变
    expect(replacedFull.score).toBe(3);
    expect(replacedFull.maxScore).toBe(3);
    expect(replacedFull.verdict).toBe('correct');
    expect(replacedFull.status).toBe('ok');
    expect(replacedFull.teacherOverridden).toBe(true);

    // 3. 失分题删除单个多余框（删除 index 1）：剩余 1 框重新裁剪生成新 answerSliceKey，清理旧图，保留 score/teacherOverridden
    const deleteOneRes = await app.inject({
      method: 'DELETE',
      url: `/api/results/${wrongScoreQr.id}/answer-regions/1`,
      headers: { cookie: teacherCookie, origin: ORIGIN },
    });
    expect(deleteOneRes.statusCode).toBe(200);
    const afterDelOne = deleteOneRes.json();
    expect(afterDelOne.answerRegions).toEqual([{ page: 1, bbox: [40, 80, 920, 240], kind: 'work' }]);
    expect(afterDelOne.answerSliceKey).toBeTruthy();
    expect(afterDelOne.answerSliceKey).not.toBe(oldWrongSliceKey);
    expect(store.has(oldWrongSliceKey)).toBe(false);
    expect(store.has(afterDelOne.answerSliceKey)).toBe(true);
    expect(afterDelOne.aiMeta?.positionWarning).toBeUndefined();
    expect(afterDelOne.score).toBe(1);
    expect(afterDelOne.maxScore).toBe(5);
    expect(afterDelOne.verdict).toBe('partial');
    expect(afterDelOne.teacherOverridden).toBe(true);

    // 4. 刷新教师端与学生端接口，确认双方均无旧框/旧图残留
    const teacherSub = await app.inject({
      method: 'GET',
      url: `/api/submissions/${sub.id}`,
      headers: { cookie: teacherCookie },
    });
    expect(teacherSub.statusCode).toBe(200);
    const teacherResults = teacherSub.json().results;
    const tQ12 = teacherResults.find((r: { id: string }) => r.id === fullScoreQr.id);
    const tQ13 = teacherResults.find((r: { id: string }) => r.id === wrongScoreQr.id);
    expect(tQ12.answerRegions).toHaveLength(1);
    expect(tQ12.answerSliceKey).toBe(replacedFull.answerSliceKey);
    expect(tQ13.answerRegions).toHaveLength(1);
    expect(tQ13.answerSliceKey).toBe(afterDelOne.answerSliceKey);

    const studentAsgn = await app.inject({
      method: 'GET',
      url: `/api/student/assignments/${assignment.id}`,
      headers: { cookie: studentCookie },
    });
    expect(studentAsgn.statusCode).toBe(200);
    const studentResults = studentAsgn.json().feedback.results;
    const sQ12 = studentResults.find((r: { id: string }) => r.id === fullScoreQr.id);
    const sQ13 = studentResults.find((r: { id: string }) => r.id === wrongScoreQr.id);
    expect(sQ12.answerSliceUrl).toContain(encodeURIComponent(replacedFull.answerSliceKey));
    expect(sQ13.answerSliceUrl).toContain(encodeURIComponent(afterDelOne.answerSliceKey));

    // 学生错题本也同步为最新 answerSliceKey（零旧图残留）
    const studentMistakesRes = await app.inject({
      method: 'GET',
      url: '/api/student/mistakes',
      headers: { cookie: studentCookie },
    });
    expect(studentMistakesRes.statusCode).toBe(200);
    const studentMistakeList = studentMistakesRes.json() as Array<{
      source?: { questionResultId?: string | null } | null;
      answerSliceUrl: string | null;
    }>;
    const sMistake = studentMistakeList.find((m) => m.source?.questionResultId === wrongScoreQr.id);
    expect(sMistake?.answerSliceUrl).toContain(encodeURIComponent(afterDelOne.answerSliceKey));

    const studentSliceRes = await app.inject({
      method: 'GET',
      url: `/api/results/${wrongScoreQr.id}/slice`,
      headers: { cookie: studentCookie },
    });
    expect(studentSliceRes.statusCode).toBe(200);
    expect(studentSliceRes.headers['content-type']).toContain('image/webp');

    // 5. 删至 0 块框：安全清空 answerRegions、answerSliceKey 与 anchorY，并清理旧图；教师与学生端均返回 404 且无旧图残留
    const prevKeyBeforeEmpty = afterDelOne.answerSliceKey as string;
    const deleteLastRes = await app.inject({
      method: 'DELETE',
      url: `/api/results/${wrongScoreQr.id}/answer-regions/0`,
      headers: { cookie: teacherCookie, origin: ORIGIN },
    });
    expect(deleteLastRes.statusCode).toBe(200);
    const afterEmpty = deleteLastRes.json();
    expect(afterEmpty.answerRegions).toEqual([]);
    expect(afterEmpty.answerSliceKey).toBeNull();
    expect(afterEmpty.anchorY).toBeNull();
    expect(afterEmpty.score).toBe(1);
    expect(afterEmpty.teacherOverridden).toBe(true);
    expect(store.has(prevKeyBeforeEmpty)).toBe(false);

    // 再次删除空数组应返回 400
    const deleteEmptyAgain = await app.inject({
      method: 'DELETE',
      url: `/api/results/${wrongScoreQr.id}/answer-regions/0`,
      headers: { cookie: teacherCookie, origin: ORIGIN },
    });
    expect(deleteEmptyAgain.statusCode).toBe(400);

    // 教师端与学生端读取切片均应返回 404（不再回退渲染旧图）
    const emptySliceTeacher = await app.inject({
      method: 'GET',
      url: `/api/results/${wrongScoreQr.id}/slice`,
      headers: { cookie: teacherCookie },
    });
    expect(emptySliceTeacher.statusCode).toBe(404);

    const emptySliceStudent = await app.inject({
      method: 'GET',
      url: `/api/results/${wrongScoreQr.id}/slice`,
      headers: { cookie: studentCookie },
    });
    expect(emptySliceStudent.statusCode).toBe(404);

    const studentAsgnAfterEmpty = await app.inject({
      method: 'GET',
      url: `/api/student/assignments/${assignment.id}`,
      headers: { cookie: studentCookie },
    });
    const sQ13Empty = studentAsgnAfterEmpty
      .json()
      .feedback.results.find((r: { id: string }) => r.id === wrongScoreQr.id);
    expect(sQ13Empty.answerSliceUrl).toBeNull();

    // 6. 共享 key 防误删校验：若另一条记录共享同一 answerSliceKey，删除当前题不误删共享存储对象
    const sharedKey = replacedFull.answerSliceKey as string;
    const liveWrong = (await db.get('questionResults', wrongScoreQr.id))!;
    await db.put('questionResults', {
      ...liveWrong,
      answerRegions: [{ page: 1, bbox: [40, 80, 920, 240], kind: 'work' }],
      answerSliceKey: sharedKey,
    });
    const delSharedRes = await app.inject({
      method: 'DELETE',
      url: `/api/results/${wrongScoreQr.id}/answer-regions/0`,
      headers: { cookie: teacherCookie, origin: ORIGIN },
    });
    expect(delSharedRes.statusCode).toBe(200);
    expect(store.has(sharedKey)).toBe(true);
  });

  it('enforces 401/404/admin auth, strict decimal regionIndex (P1-1), state gating, optimistic 409 + orphan cleanup (P1-2), export PDF invalidation (P1-3), and slice cache / PATCH protection (P1-4)', async () => {
    const {
      app,
      db,
      store,
      sub,
      fullScoreQr,
      wrongScoreQr,
      oldExportKey,
      oldExportDetailedKey,
      teacherCookie,
      adminCookie,
    } = await setupEnv();

    // 1. 未登录 401 & 不存在 resultId 404
    const unauthDel = await app.inject({
      method: 'DELETE',
      url: `/api/results/${wrongScoreQr.id}/answer-regions/0`,
      headers: { origin: ORIGIN },
    });
    expect(unauthDel.statusCode).toBe(401);

    const missingDel = await app.inject({
      method: 'DELETE',
      url: `/api/results/${randomUUID()}/answer-regions/0`,
      headers: { cookie: teacherCookie, origin: ORIGIN },
    });
    expect(missingDel.statusCode).toBe(404);

    // 2. P1-1: 畸形 regionIndex 参数（%20 / 0x0 / 1e0 / +0 / -0 / 1.5 / 1abc / NaN）一律 400 且不误删
    for (const badIdx of ['%20', '0x0', '1e0', '+0', '-0', '1.5', '1abc', 'NaN']) {
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/results/${wrongScoreQr.id}/answer-regions/${badIdx}`,
        headers: { cookie: teacherCookie, origin: ORIGIN },
      });
      expect(res.statusCode, `bad regionIndex ${badIdx}`).toBe(400);
    }
    expect((await db.get('questionResults', wrongScoreQr.id))?.answerRegions).toHaveLength(2);

    // 3. P1-4: GET /slice 无 ?v= 返回 private, no-cache + ETag；带 ?v= 返回 private, max-age=300 + ETag
    const noVerSlice = await app.inject({
      method: 'GET',
      url: `/api/results/${fullScoreQr.id}/slice`,
      headers: { cookie: teacherCookie },
    });
    expect(noVerSlice.statusCode).toBe(200);
    expect(noVerSlice.headers['cache-control']).toBe('private, no-cache');
    expect(noVerSlice.headers.etag).toContain(fullScoreQr.updatedAt);

    const withVerSlice = await app.inject({
      method: 'GET',
      url: `/api/results/${fullScoreQr.id}/slice?v=v1`,
      headers: { cookie: teacherCookie },
    });
    expect(withVerSlice.statusCode).toBe(200);
    expect(withVerSlice.headers['cache-control']).toBe('private, max-age=300');
    expect(withVerSlice.headers.etag).toContain(fullScoreQr.updatedAt);

    // 4. 状态门控：sub.status !== 'done' 与 qr.status === 'regrading' 返回 409
    const liveSubBefore = (await db.get('submissions', sub.id))!;
    await db.put('submissions', { ...liveSubBefore, status: 'grading' });
    const gradingDel = await app.inject({
      method: 'DELETE',
      url: `/api/results/${wrongScoreQr.id}/answer-regions/0`,
      headers: { cookie: teacherCookie, origin: ORIGIN },
    });
    expect(gradingDel.statusCode).toBe(409);
    await db.put('submissions', { ...liveSubBefore, status: 'done' });

    const liveQrBefore = (await db.get('questionResults', wrongScoreQr.id))!;
    await db.put('questionResults', { ...liveQrBefore, status: 'regrading' });
    const regradingRecrop = await app.inject({
      method: 'POST',
      url: `/api/results/${wrongScoreQr.id}/recrop-slice`,
      headers: { cookie: teacherCookie, origin: ORIGIN },
      payload: { page: 1, bbox: [40, 80, 500, 220] },
    });
    expect(regradingRecrop.statusCode).toBe(409);
    await db.put('questionResults', { ...liveQrBefore, status: 'ok' });

    // 5. P1-2: 过期 expectedUpdatedAt 返回 409 且不产生孤儿切片对象
    const keysBefore409 = new Set(store.keys());
    const staleRecrop = await app.inject({
      method: 'POST',
      url: `/api/results/${fullScoreQr.id}/recrop-slice`,
      headers: { cookie: teacherCookie, origin: ORIGIN },
      payload: {
        page: 1,
        bbox: [40, 90, 520, 240],
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
      },
    });
    expect(staleRecrop.statusCode).toBe(409);
    expect([...store.keys()]).toEqual([...keysBefore409]);

    const staleDel = await app.inject({
      method: 'DELETE',
      url: `/api/results/${wrongScoreQr.id}/answer-regions/1?expectedUpdatedAt=2020-01-01T00:00:00.000Z`,
      headers: { cookie: teacherCookie, origin: ORIGIN },
    });
    expect(staleDel.statusCode).toBe(409);
    expect([...store.keys()]).toEqual([...keysBefore409]);

    // 6. P1-3 + P1-4 + P2-3 + Admin: 管理员对满分题整组重框 -> 失效导出 PDF 缓存 + 标记 source:'teacher'；随后 PATCH 补评语不删除手动切片
    expect(store.has(oldExportKey)).toBe(true);
    expect(store.has(oldExportDetailedKey)).toBe(true);
    const adminRecrop = await app.inject({
      method: 'POST',
      url: `/api/results/${fullScoreQr.id}/recrop-slice`,
      headers: { cookie: adminCookie, origin: ORIGIN },
      payload: {
        page: 1,
        bbox: [50, 100, 520, 240],
        expectedUpdatedAt: fullScoreQr.updatedAt,
      },
    });
    expect(adminRecrop.statusCode).toBe(200);
    const recroppedFull = adminRecrop.json();
    expect(recroppedFull.answerRegions[0].source).toBe('teacher');
    const subAfterRecrop = (await db.get('submissions', sub.id))!;
    expect(subAfterRecrop.exportKey).toBeNull();
    expect(subAfterRecrop.exportDetailedKey).toBeNull();
    expect(store.has(oldExportKey)).toBe(false);
    expect(store.has(oldExportDetailedKey)).toBe(false);

    // 紧接着通过 PATCH 给该满分题补充评语（verdict 仍为 correct, status 仍为 ok）：严禁删除刚重框的 teacher 切片！
    const patchCommentRes = await app.inject({
      method: 'PATCH',
      url: `/api/results/${fullScoreQr.id}`,
      headers: { cookie: teacherCookie, origin: ORIGIN },
      payload: { comment: '满分，已人工确认原卷切片' },
    });
    expect(patchCommentRes.statusCode).toBe(200);
    expect(patchCommentRes.json().answerSliceKey).toBe(recroppedFull.answerSliceKey);
    expect(store.has(recroppedFull.answerSliceKey)).toBe(true);

    // 7. P1-4: DELETE 剩余 >=1 框但页图缺失导致重裁失败时返回 400，不静默清空 answerSliceKey
    store.delete(pageKey('submission', sub.id, 1, 'full'));
    store.delete(pageKey('submission', sub.id, 1, 'preview'));
    const cropFailDel = await app.inject({
      method: 'DELETE',
      url: `/api/results/${wrongScoreQr.id}/answer-regions/1`,
      headers: { cookie: teacherCookie, origin: ORIGIN },
    });
    expect(cropFailDel.statusCode).toBe(400);
    const qrStillIntact = (await db.get('questionResults', wrongScoreQr.id))!;
    expect(qrStillIntact.answerRegions).toHaveLength(2);
    expect(qrStillIntact.answerSliceKey).toBeTruthy();
  });

  it('persists positionWarning in workflow.gradeSubmission and clears stale warning on target + sibling in workflow.regrade (P1-7 & P2-5b)', async () => {
    const { db, storage, store, events, py, teacherUser, batch } = await setupEnv();
    const ts = now();
    const subId = randomUUID();
    const wfSub = await db.put('submissions', {
      id: subId,
      batchId: batch.id,
      studentId: null,
      label: '护栏重批验证卷',
      sourceFiles: [{ key: `src/${subId}.png`, mime: 'image/png', name: 'p1.png', bytes: PNG_PAGE.length }],
      status: 'queued',
      totalScore: null,
      maxScore: null,
      needsReviewCount: 0,
      exportKey: null,
      exportDetailedKey: null,
      answerSheetWarning: null,
      pageCount: 1,
      progressText: '排队中',
      error: null,
      createdAt: ts,
      updatedAt: ts,
    });
    await storage.put(pageKey('submission', wfSub.id, 1, 'full'), PNG_PAGE);
    await storage.put(pageKey('submission', wfSub.id, 1, 'preview'), PNG_PAGE);

    let mode: 'grade' | 'regrade' = 'grade';
    const workflow = new Workflow({
      db,
      storage,
      events,
      py,
      resolveModel: async () => ({
        api: 'openai-completions',
        baseUrl: 'https://mock.test/v1',
        model: 'mock-vision',
        provider: 'mock',
        key: 'test-key',
        admin: false,
        inputCost: 0,
        outputCost: 0,
        thinking: 'off',
      }),
      client: () => async (req) => {
        if (mode === 'grade') {
          req.onMeta?.({
            model: 'mock-vision',
            durationMs: 100,
            inputTokens: 200,
            outputTokens: 80,
          });
          return {
            results: [
              {
                question_no: '12',
                page: 1,
                answer_regions: [{ page: 1, bbox: [40, 260, 920, 360], kind: 'work' }],
                verdict: 'correct',
                score: 3,
                max_score: 3,
                student_answer_latex: '100^\\circ',
                comment: '正确',
              },
              {
                question_no: '13',
                page: 1,
                answer_regions: [{ page: 1, bbox: [40, 265, 920, 365], kind: 'work' }],
                verdict: 'correct',
                score: 3,
                max_score: 3,
                student_answer_latex: '5',
                comment: '正确',
              },
            ],
          };
        }
        // regrade 不调用 onMeta（测试 checked.aiMeta === null 时绝不泄漏旧 live.aiMeta.positionWarning）
        return {
          results: [
            {
              question_no: '12',
              page: 1,
              answer_regions: [{ page: 1, bbox: [40, 80, 920, 180], kind: 'work' }],
              verdict: 'correct',
              score: 3,
              max_score: 3,
              student_answer_latex: '100^\\circ',
              comment: '重批定位已修正',
            },
          ],
        };
      },
    });
    // 绕过外部 py.render：直接 stub 已渲染页图
    (py as unknown as { render: () => Promise<unknown> }).render = async () => ({
      page_count: 1,
      pages: [
        {
          page: 1,
          width: 400,
          height: 500,
          rotation: 0,
          matrix: [1, 0, 0, 1, 0, 0],
          preview: PNG_PAGE.toString('base64'),
          full: PNG_PAGE.toString('base64'),
        },
      ],
    });
    // 写入原文件供 render 读取
    await storage.put(wfSub.sourceFiles[0].key, PNG_PAGE);

    await workflow.run({ type: 'grade_submission', id: wfSub.id });
    const gradedRows = await db.list('questionResults', { submissionId: wfSub.id });
    const g12 = gradedRows.find((r) => r.questionNo === '12')!;
    const g13 = gradedRows.find((r) => r.questionNo === '13')!;

    expect(g12.aiMeta?.positionWarning).toContain('重叠');
    expect(g12.answerRegions?.[0]?.warning).toContain('重叠');
    expect(g12.answerSliceKey).toBeTruthy();
    expect(store.has(g12.answerSliceKey!)).toBe(true);
    expect(g13.aiMeta?.positionWarning).toContain('重叠');
    expect(g13.score).toBe(3);

    // 发起单题重批修正 Q12 坐标：Q12 与邻题 Q13 的定位告警均应同步清除，且 Q13 得分不变
    mode = 'regrade';
    const requestId = randomUUID();
    await db.put('questionResults', {
      ...g12,
      status: 'regrading',
      regradeOptions: { requestId },
    });
    await workflow.run({ type: 'regrade_question', id: g12.id, requestId });

    const afterRegrade12 = (await db.get('questionResults', g12.id))!;
    const afterRegrade13 = (await db.get('questionResults', g13.id))!;
    expect(afterRegrade12.status).toBe('ok');
    expect(afterRegrade12.aiMeta?.positionWarning).toBeUndefined();
    expect(afterRegrade12.answerRegions?.[0]?.warning).toBeUndefined();
    expect(afterRegrade13.aiMeta?.positionWarning).toBeUndefined();
    expect(afterRegrade13.answerRegions?.[0]?.warning).toBeUndefined();
    expect(afterRegrade13.score).toBe(3);
    expect(teacherUser.id).toBeTruthy();
  });
});
