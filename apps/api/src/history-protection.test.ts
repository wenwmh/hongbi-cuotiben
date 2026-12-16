import { randomUUID } from 'node:crypto';
import { deflateSync, inflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRepositories } from '@hongbi/db';
import { hashPassword, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import { LocalEvents, Workflow, now, syncMistake } from '@hongbi/worker';
import { buildApi } from './index.js';

const ORIGIN = 'https://hongbi.test';

function makePng(fillByte: number): Buffer {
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
  ihdr.writeUInt32BE(32, 0);
  ihdr.writeUInt32BE(32, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((1 + 32 * 3) * 32, fillByte);
  for (let y = 0; y < 32; y++) raw[y * (1 + 32 * 3)] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function readZipEntries(buf: Buffer): Record<string, Buffer> {
  const entries: Record<string, Buffer> = {};
  let offset = 0;
  while (offset + 30 <= buf.length) {
    if (buf.readUInt32LE(offset) !== 0x04034b50) break;
    const method = buf.readUInt16LE(offset + 8);
    const compSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = buf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const dataStart = nameStart + nameLen + extraLen;
    const payload = buf.subarray(dataStart, dataStart + compSize);
    entries[name] = method === 8 ? inflateRawSync(payload) : Buffer.from(payload);
    offset = dataStart + compSize;
  }
  return entries;
}

const PNG_ORIG = makePng(90);
const PNG_VAR = makePng(210);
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
  const workflow = new Workflow({
    db,
    py: new PyToolsClient('http://unused'),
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
    resolveModel: async () => ({} as never),
    client: () => () => {
      throw new Error('Model disabled');
    },
  });

  const pwHash = await hashPassword('Password123456!');
  const teacher = await db.put('users', {
    id: randomUUID(),
    username: 'hist_teacher',
    role: 'teacher',
    prefs: { locale: 'zh-CN', embeddingMode: 'local' },
    passwordHash: pwHash,
    createdAt: at,
  });
  const student = await db.put('users', {
    id: randomUUID(),
    username: 'hist_student',
    role: 'student',
    prefs: { locale: 'zh-CN', embeddingMode: 'local' },
    passwordHash: pwHash,
    createdAt: at,
  });
  const cls = await db.put('classes', {
    id: randomUUID(),
    ownerId: teacher.id,
    name: '历史回归班',
    code: '654321',
    createdAt: at,
  });
  await db.put('memberships', {
    id: randomUUID(),
    classId: cls.id,
    studentId: student.id,
    joinedAt: at,
  });

  const app = await buildApi({
    workflow,
    dispatcher: { enqueue: async () => {} },
    box: new SecretBox(Buffer.alloc(32, 7).toString('hex')),
    origin: ORIGIN,
    secureCookie: false,
    disableCatalogBackgroundSync: true,
  });
  appsToClose.push(app);

  const login = async (username: string) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: ORIGIN },
      payload: { username, password: 'Password123456!' },
    });
    expect(res.statusCode).toBe(200);
    return res.cookies.find((c) => c.name === 'hongbi_session')!.value;
  };
  const teacherCookie = await login(teacher.username);
  const studentCookie = await login(student.username);

  const reqAs =
    (cookie: string) =>
    (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, payload?: Record<string, unknown>) =>
      app.inject({
        method,
        url: '/api' + path,
        headers: { origin: ORIGIN, cookie: `hongbi_session=${cookie}` },
        ...(payload !== undefined ? { payload } : {}),
      });

  return {
    db,
    at,
    storage,
    workflow,
    teacher,
    student,
    cls,
    t: reqAs(teacherCookie),
    s: reqAs(studentCookie),
  };
}

describe('Historical question protection for fork_variant, merge, and legacy/mismatched read paths', () => {
  it('blocks fork_variant rebind on closed assignment with submitted roster (pending) and keeps gradingInput unchanged', async () => {
    const env = await setupEnv();
    const orig = (
      await env.t('POST', '/questions', {
        stemLatex: '原题 计算 2+3',
        answerLatex: '5',
        analysisLatex: '原解析',
        deduplicate: false,
      })
    ).json().question;
    const paper = (
      await env.t('POST', '/papers/assemble', {
        title: '待批卷',
        items: [{ questionId: orig.id, no: '1' }],
      })
    ).json();
    const slotId = paper.questions[0].id as string;

    const batch = await env.db.put('batches', {
      id: randomUUID(),
      ownerId: env.teacher.id,
      classId: env.cls.id,
      paperId: paper.paper.id,
      title: '待批批次',
      published: false,
      showAnswers: true,
      createdAt: env.at,
    });
    const asgn = await env.db.put('assignments', {
      id: randomUUID(),
      ownerId: env.teacher.id,
      classId: env.cls.id,
      batchId: batch.id,
      title: '已截止待批作业',
      status: 'closed',
      createdAt: env.at,
      updatedAt: env.at,
    });
    await env.db.put('assignmentSubmissions', {
      id: randomUUID(),
      assignmentId: asgn.id,
      studentId: env.student.id,
      files: [{ key: 'wait.png', name: 'wait.png', mime: 'image/png', bytes: 100 }],
      state: 'submitted',
      submittedAt: env.at,
      updatedAt: env.at,
    });

    const rebindRes = await env.t('PATCH', `/questions/${orig.id}`, {
      editMode: 'fork_variant',
      rebindPaperItemId: slotId,
      stemLatex: '变式改为 3+6',
      answerLatex: '9',
    });
    expect(rebindRes.statusCode).toBe(409);
    expect(await env.db.list('questions', { variantOfId: orig.id })).toHaveLength(0);
    expect(await env.db.get('paperQuestions', slotId)).toMatchObject({
      questionId: orig.id,
      stemLatex: '原题 计算 2+3',
      answerLatex: '5',
    });

    const gradeRes = await env.t('POST', `/assignments/${asgn.id}/grade`, {});
    expect(gradeRes.statusCode).toBe(200);
    const [sub] = await env.db.list('submissions', { batchId: batch.id });
    const input = await (
      env.workflow as unknown as {
        gradingInput: (
          s: typeof sub,
          b: typeof batch,
          p: unknown[],
        ) => Promise<{ questions: Array<{ id: string; questionId: string | null; stemLatex: string; answerLatex: string }> }>;
      }
    ).gradingInput(sub, batch, []);
    expect(input.questions).toEqual([
      expect.objectContaining({
        id: slotId,
        questionId: orig.id,
        stemLatex: '原题 计算 2+3',
        answerLatex: '5',
      }),
    ]);
  });

  it('blocks fork_variant rebind on mirrorBare and blocks merge on mergeSlot, explicit history, and pending assignments', async () => {
    const env = await setupEnv();
    const createQ = async (stem: string) =>
      (
        await env.t('POST', '/questions', {
          stemLatex: stem,
          answerLatex: '5',
          analysisLatex: '解析',
          deduplicate: false,
        })
      ).json().question;

    // 1. mirrorBare: only paperQuestionId set (paperItemId=null, questionId=null)
    const qBare = await createQ('mirrorBare 原题 2+3');
    const pBare = (
      await env.t('POST', '/papers/assemble', {
        title: '旧镜像卷',
        items: [{ questionId: qBare.id, no: '1' }],
      })
    ).json();
    const bareSlot = pBare.questions[0].id as string;
    const bBare = await env.db.put('batches', {
      id: randomUUID(),
      ownerId: env.teacher.id,
      paperId: pBare.paper.id,
      title: '旧镜像批次',
      published: false,
      createdAt: env.at,
    });
    const sBare = await env.db.put('submissions', {
      id: randomUUID(),
      batchId: bBare.id,
      studentId: env.student.id,
      label: '学生',
      sourceFiles: [{ key: 'b.png', name: 'b.png', mime: 'image/png', bytes: 10 }],
      status: 'done',
      createdAt: env.at,
      updatedAt: env.at,
    });
    await env.db.put('questionResults', {
      id: randomUUID(),
      submissionId: sBare.id,
      paperQuestionId: bareSlot,
      paperItemId: null,
      questionId: null,
      orderIndex: 0,
      questionNo: '1',
      verdict: 'wrong',
      score: 0,
      maxScore: 5,
      status: 'ok',
      studentAnswerLatex: '6',
      updatedAt: env.at,
    });

    const bareRebind = await env.t('PATCH', `/questions/${qBare.id}`, {
      editMode: 'fork_variant',
      rebindPaperItemId: bareSlot,
      stemLatex: '变式 3+6',
      answerLatex: '9',
    });
    expect(bareRebind.statusCode).toBe(409);
    expect(await env.db.get('paperQuestions', bareSlot)).toMatchObject({
      questionId: qBare.id,
      stemLatex: 'mirrorBare 原题 2+3',
    });

    // 2. mergeSlot: only paperItemId set (paperQuestionId=null, questionId=null)
    const qMs1 = await createQ('mergeSlot 首题');
    const qMs2 = await createQ('mergeSlot 次题');
    const pMs = (
      await env.t('POST', '/papers/assemble', {
        title: '槽位合题卷',
        items: [
          { questionId: qMs1.id, no: '1' },
          { questionId: qMs2.id, no: '2' },
        ],
      })
    ).json();
    const msSlot1 = pMs.questions[0].id as string;
    const msSlot2 = pMs.questions[1].id as string;
    const bMs = await env.db.put('batches', {
      id: randomUUID(),
      ownerId: env.teacher.id,
      paperId: pMs.paper.id,
      title: '槽位批次',
      published: false,
      createdAt: env.at,
    });
    const sMs = await env.db.put('submissions', {
      id: randomUUID(),
      batchId: bMs.id,
      label: '学生',
      sourceFiles: [{ key: 'ms.png', name: 'ms.png', mime: 'image/png', bytes: 10 }],
      status: 'done',
      createdAt: env.at,
      updatedAt: env.at,
    });
    const rMs = await env.db.put('questionResults', {
      id: randomUUID(),
      submissionId: sMs.id,
      paperQuestionId: null,
      paperItemId: msSlot2,
      questionId: null,
      orderIndex: 1,
      questionNo: '2',
      verdict: 'wrong',
      score: 0,
      maxScore: 5,
      status: 'ok',
      studentAnswerLatex: '6',
      updatedAt: env.at,
    });

    const mergeSlotRes = await env.t('POST', `/papers/${pMs.paper.id}/questions/merge`, {
      questionIds: [msSlot1, msSlot2],
    });
    expect(mergeSlotRes.statusCode).toBe(409);
    expect((await env.db.get('questionResults', rMs.id))?.paperItemId).toBe(msSlot2);
    expect(await env.db.get('paperQuestions', msSlot2)).toBeDefined();

    // 3. merge with explicit result + mistake: blocked with 409, mother/mistake/result untouched
    const qM1 = await createQ('merge 首题');
    const qM2 = await createQ('merge 次题');
    const pM = (
      await env.t('POST', '/papers/assemble', {
        title: '显式历史合题卷',
        items: [
          { questionId: qM1.id, no: '1' },
          { questionId: qM2.id, no: '2' },
        ],
      })
    ).json();
    const mSlot1 = pM.questions[0].id as string;
    const mSlot2 = pM.questions[1].id as string;
    const bM = await env.db.put('batches', {
      id: randomUUID(),
      ownerId: env.teacher.id,
      paperId: pM.paper.id,
      title: '显式历史批次',
      published: false,
      createdAt: env.at,
    });
    const sM = await env.db.put('submissions', {
      id: randomUUID(),
      batchId: bM.id,
      label: '学生',
      sourceFiles: [{ key: 'm.png', name: 'm.png', mime: 'image/png', bytes: 10 }],
      status: 'done',
      createdAt: env.at,
      updatedAt: env.at,
    });
    const rM = await env.db.put('questionResults', {
      id: randomUUID(),
      submissionId: sM.id,
      paperQuestionId: mSlot2,
      paperItemId: mSlot2,
      questionId: qM2.id,
      orderIndex: 1,
      questionNo: '2',
      verdict: 'wrong',
      score: 0,
      maxScore: 5,
      status: 'ok',
      studentAnswerLatex: '6',
      updatedAt: env.at,
    });
    const mM = await env.db.put('mistakes', {
      id: randomUUID(),
      ownerId: env.teacher.id,
      questionResultId: rM.id,
      paperQuestionId: mSlot2,
      questionId: qM2.id,
      title: '旧错题',
      stemLatex: '旧错题 2+3',
      historyResultIds: [rM.id],
      createdAt: env.at,
      updatedAt: env.at,
    });

    const mergeHistRes = await env.t('POST', `/papers/${pM.paper.id}/questions/merge`, {
      questionIds: [mSlot1, mSlot2],
    });
    expect(mergeHistRes.statusCode).toBe(409);
    expect(await env.db.get('questionResults', rM.id)).toMatchObject({
      paperItemId: mSlot2,
      paperQuestionId: mSlot2,
      questionId: qM2.id,
    });
    expect(await env.db.get('mistakes', mM.id)).toMatchObject({
      paperQuestionId: mSlot2,
      questionId: qM2.id,
      stemLatex: '旧错题 2+3',
    });
    expect((await env.db.get('questions', qM2.id))?.usageCount).toBe(1);

    // 4. merge on unused paper whose first pool question has historical results elsewhere: succeeds without mutating oldFirstPool
    const qHistPool = await createQ('历史孤立母题');
    const qFresh2 = await createQ('无历史次题');
    await env.db.put('questionResults', {
      id: randomUUID(),
      submissionId: sM.id,
      paperQuestionId: null,
      paperItemId: null,
      questionId: qHistPool.id,
      orderIndex: 2,
      questionNo: '3',
      verdict: 'wrong',
      score: 0,
      maxScore: 5,
      status: 'ok',
      studentAnswerLatex: '0',
      updatedAt: env.at,
    });
    const pUnused = (
      await env.t('POST', '/papers/assemble', {
        title: '全新待合卷',
        items: [
          { questionId: qHistPool.id, no: '1' },
          { questionId: qFresh2.id, no: '2' },
        ],
      })
    ).json();
    const okMerge = await env.t('POST', `/papers/${pUnused.paper.id}/questions/merge`, {
      questionIds: [pUnused.questions[0].id, pUnused.questions[1].id],
      no: '1',
    });
    expect(okMerge.statusCode).toBe(200);
    expect((await env.db.get('questions', qHistPool.id))?.stemLatex).toBe('历史孤立母题');
    expect(okMerge.json().questionId).not.toBe(qHistPool.id);
  });

  it('protects full-chain stats, mistake-worksheets, syncMistake, submission detail, and student views against unmapped, mismatched, hidden-answer, and deleted originals', async () => {
    const env = await setupEnv();
    const orig = (
      await env.t('POST', '/questions', {
        stemLatex: '历史原题 A+B',
        answerLatex: '原答案 42',
        analysisLatex: '原解析步骤',
        inlineFigure: { mime: 'image/png', data: PNG_ORIG.toString('base64') },
        deduplicate: false,
      })
    ).json().question;
    const otherTeacher = await env.db.put('users', {
      id: randomUUID(),
      username: 'other_teacher',
      role: 'teacher',
      prefs: { locale: 'zh-CN', embeddingMode: 'local' },
      passwordHash: await hashPassword('Password123456!'),
      createdAt: env.at,
    });
    const missingOrig = await env.db.put('questions', {
      id: randomUUID(),
      ownerId: otherTeacher.id,
      poolStatus: 'verified',
      subject: '数学',
      kind: 'written',
      defaultMaxScore: 5,
      stemLatex: '不可见原题 X+Y',
      answerLatex: '不可见答案 99',
      analysisLatex: '不可见解析',
      answerSource: 'teacher',
      createdAt: env.at,
      updatedAt: env.at,
    });
    const deletedOrig = (
      await env.t('POST', '/questions', {
        stemLatex: '已删原题 Z+W',
        answerLatex: '已删答案 77',
        analysisLatex: '已删解析',
        deduplicate: false,
      })
    ).json().question;
    const variant1 = (
      await env.t('POST', '/questions', {
        stemLatex: '变式新题 100+200',
        answerLatex: '变式答案 300',
        analysisLatex: '变式解析',
        inlineFigure: { mime: 'image/png', data: PNG_VAR.toString('base64') },
        deduplicate: false,
      })
    ).json().question;
    const variant2 = (
      await env.t('POST', '/questions', {
        stemLatex: '变式二题 7*8',
        answerLatex: '变式二答案 56',
        analysisLatex: '变式二解析',
        deduplicate: false,
      })
    ).json().question;

    const paper = (
      await env.t('POST', '/papers/assemble', {
        title: '全链路回归卷',
        items: [
          { questionId: variant1.id, no: '1' },
          { questionId: variant2.id, no: '2' },
        ],
      })
    ).json();
    const slot1 = paper.questions[0];
    const slot2 = paper.questions[1];

    const batch = await env.db.put('batches', {
      id: randomUUID(),
      ownerId: env.teacher.id,
      classId: env.cls.id,
      paperId: paper.paper.id,
      title: '全链路批次',
      published: true,
      showAnswers: true,
      draftStandard: {
        status: 'ready',
        sourceSubmissionId: null,
        solvingToken: null,
        solvingOwner: null,
        solvingStartedAt: null,
        generatedAt: env.at,
        updatedAt: env.at,
        error: null,
        questions: [
          {
            no: '1',
            kind: 'written',
            maxScore: 5,
            stemLatex: '草稿第1题',
            answerLatex: '草稿答案1',
            analysisLatex: '草稿解析1',
            rubric: [],
          },
          {
            no: '2',
            kind: 'written',
            maxScore: 5,
            stemLatex: '草稿第2题',
            answerLatex: '草稿答案2',
            analysisLatex: '草稿解析2',
            rubric: [],
          },
        ],
      },
      createdAt: env.at,
    });
    const asgn = await env.db.put('assignments', {
      id: randomUUID(),
      ownerId: env.teacher.id,
      classId: env.cls.id,
      batchId: batch.id,
      title: '全链路作业',
      status: 'closed',
      createdAt: env.at,
      updatedAt: env.at,
    });
    const sub = await env.db.put('submissions', {
      id: randomUUID(),
      batchId: batch.id,
      studentId: env.student.id,
      label: '回归学生',
      sourceFiles: [{ key: 's.png', name: 's.png', mime: 'image/png', bytes: 10 }],
      status: 'done',
      totalScore: 0,
      maxScore: 15,
      createdAt: env.at,
      updatedAt: env.at,
    });
    await env.db.put('assignmentSubmissions', {
      id: randomUUID(),
      assignmentId: asgn.id,
      studentId: env.student.id,
      submissionId: sub.id,
      state: 'returned',
      submittedAt: env.at,
      returnedAt: env.at,
      updatedAt: env.at,
    });

    // Case A: Historical mismatch (slot1 rebound to variant1, result explicitly points to orig)
    const rMismatch = await env.db.put('questionResults', {
      id: randomUUID(),
      submissionId: sub.id,
      paperQuestionId: slot1.id,
      paperItemId: slot1.id,
      questionId: orig.id,
      orderIndex: 0,
      questionNo: '1',
      verdict: 'wrong',
      score: 0,
      maxScore: 5,
      status: 'ok',
      studentAnswerLatex: '错答1',
      updatedAt: env.at,
    });
    // Case B: Unavailable/deleted historical original with explicit ID on mismatched slot2
    const rDeleted = await env.db.put('questionResults', {
      id: randomUUID(),
      submissionId: sub.id,
      paperQuestionId: slot2.id,
      paperItemId: slot2.id,
      questionId: missingOrig.id,
      orderIndex: 1,
      questionNo: '2',
      verdict: 'wrong',
      score: 0,
      maxScore: 5,
      status: 'ok',
      studentAnswerLatex: '错答2',
      wrongExcerptLatex: '摘录已删原题',
      updatedAt: env.at,
    });
    const sub2 = await env.db.put('submissions', {
      id: randomUUID(),
      batchId: batch.id,
      studentId: env.student.id,
      label: '无映射学生',
      sourceFiles: [{ key: 's2.png', name: 's2.png', mime: 'image/png', bytes: 10 }],
      status: 'done',
      totalScore: 0,
      maxScore: 5,
      createdAt: env.at,
      updatedAt: env.at,
    });
    // Case C: Original deleted via ON DELETE SET NULL leaving no IDs while paper has variant1 at same no '1'
    const rUnmapped = await env.db.put('questionResults', {
      id: randomUUID(),
      submissionId: sub2.id,
      paperQuestionId: null,
      paperItemId: null,
      questionId: deletedOrig.id,
      orderIndex: 0,
      questionNo: '1',
      verdict: 'wrong',
      score: 0,
      maxScore: 5,
      status: 'ok',
      studentAnswerLatex: '错答无ID',
      wrongExcerptLatex: '无映射手写摘要',
      updatedAt: env.at,
    });
    await env.db.remove('questions', deletedOrig.id);
    expect((await env.db.get('questionResults', rUnmapped.id))?.questionId).toBeNull();

    // Polluted teacher & student mistakes on rMismatch + intact snapshot mistake on rDeleted
    const mTeacherPolluted = await env.db.put('mistakes', {
      id: randomUUID(),
      ownerId: env.teacher.id,
      questionResultId: rMismatch.id,
      paperQuestionId: slot1.id,
      questionId: variant1.id,
      title: '第 1 题',
      stemLatex: variant1.stemLatex,
      analysisLatex: variant1.analysisLatex,
      figureImageKey: variant1.figureImageKey,
      figureMode: 'image',
      historyResultIds: [rMismatch.id],
      createdAt: env.at,
      updatedAt: env.at,
    });
    const mStudentPolluted = await env.db.put('mistakes', {
      id: randomUUID(),
      ownerId: env.student.id,
      questionResultId: rMismatch.id,
      paperQuestionId: slot1.id,
      questionId: variant1.id,
      title: '第 1 题',
      stemLatex: variant1.stemLatex,
      analysisLatex: variant1.analysisLatex,
      figureImageKey: variant1.figureImageKey,
      figureMode: 'image',
      historyResultIds: [rMismatch.id],
      createdAt: env.at,
      updatedAt: env.at,
    });
    const mStudentDeleted = await env.db.put('mistakes', {
      id: randomUUID(),
      ownerId: env.student.id,
      questionResultId: rDeleted.id,
      paperQuestionId: slot2.id,
      questionId: variant2.id,
      title: '第 2 题',
      stemLatex: variant2.stemLatex,
      figureImageKey: variant1.figureImageKey,
      figureMode: 'image',
      historyResultIds: [rDeleted.id],
      createdAt: env.at,
      updatedAt: env.at,
    });

    // 1. GET /batches/:id/stats: never leaks variant1/variant2 for any of the 3 cases
    const stats = (await env.t('GET', `/batches/${batch.id}/stats`)).json();
    expect(stats).toHaveLength(3);
    const statMismatch = stats.find((x: { samples: Array<{ resultId: string }> }) =>
      x.samples.some((s) => s.resultId === rMismatch.id),
    );
    const statDeleted = stats.find((x: { samples: Array<{ resultId: string }> }) =>
      x.samples.some((s) => s.resultId === rDeleted.id),
    );
    const statUnmapped = stats.find((x: { samples: Array<{ resultId: string }> }) =>
      x.samples.some((s) => s.resultId === rUnmapped.id),
    );
    expect(statMismatch).toMatchObject({
      stemLatex: '历史原题 A+B',
      referenceAnswerLatex: '原答案 42',
      paperQuestionId: null,
    });
    expect(statDeleted).toMatchObject({
      stemLatex: '摘录已删原题',
      referenceAnswerLatex: '',
      paperQuestionId: null,
    });
    expect(statUnmapped.stemLatex).not.toContain('变式新题');
    expect(statUnmapped.referenceAnswerLatex).not.toContain('变式答案');

    // 2. GET /batches/:id/export-mistakes.zip: exports orig stem/answer/figure, never leaks variant1/variant2
    const zipRes = await env.t('GET', `/batches/${batch.id}/export-mistakes.zip`);
    expect(zipRes.statusCode).toBe(200);
    const entries = readZipEntries(zipRes.rawPayload);
    const mdText = Object.entries(entries)
      .filter(([k]) => k.endsWith('.md'))
      .map(([, v]) => v.toString('utf8'))
      .join('\n---\n');
    expect(mdText).toContain('历史原题 A+B');
    expect(mdText).toContain('原答案 42');
    expect(mdText).toContain('摘录已删原题');
    expect(mdText).toContain('无映射手写摘要');
    expect(mdText).not.toContain('变式新题 100+200');
    expect(mdText).not.toContain('变式答案 300');
    expect(mdText).not.toContain('变式二题 7*8');
    expect(mdText).not.toContain('草稿第1题');
    expect(mdText).not.toContain('草稿第2题');
    const figEntries = Object.keys(entries).filter((k) => k.startsWith('figures/'));
    expect(figEntries).toHaveLength(1);
    expect(entries[figEntries[0]]).toEqual(PNG_ORIG);

    // 3. GET /submissions/:id (teacher view)
    const teacherDetail = (await env.t('GET', `/submissions/${sub.id}`)).json();
    const tMismatch = teacherDetail.results.find((r: { id: string }) => r.id === rMismatch.id);
    const tDeleted = teacherDetail.results.find((r: { id: string }) => r.id === rDeleted.id);
    const teacherDetail2 = (await env.t('GET', `/submissions/${sub2.id}`)).json();
    const tUnmapped = teacherDetail2.results.find((r: { id: string }) => r.id === rUnmapped.id);
    expect(tMismatch.paperQuestion).toMatchObject({
      id: orig.id,
      stemLatex: '历史原题 A+B',
      answerLatex: '原答案 42',
      fromPool: true,
    });
    expect(tDeleted.paperQuestion).toBeNull();
    expect(tDeleted.draftQuestion).toBeNull();
    expect(tUnmapped.paperQuestion).toBeNull();

    // 4. GET /student/assignments/:id + figure + /student/mistakes (showAnswers=true then false)
    const stuFeedback = (await env.s('GET', `/student/assignments/${asgn.id}`)).json().feedback;
    const sMismatch = stuFeedback.results.find((r: { id: string }) => r.id === rMismatch.id);
    const sDeleted = stuFeedback.results.find((r: { id: string }) => r.id === rDeleted.id);
    expect(sMismatch).toMatchObject({
      questionId: orig.id,
      stemLatex: '历史原题 A+B',
      answerLatex: '原答案 42',
      analysisLatex: '原解析步骤',
    });
    expect(sMismatch.figureImageUrl).toBeTruthy();
    const stuFigRes = await env.s('GET', sMismatch.figureImageUrl.replace(/^\/api/, ''));
    expect(stuFigRes.statusCode).toBe(200);
    expect(stuFigRes.rawPayload).toEqual(PNG_ORIG);
    expect(sDeleted).toMatchObject({
      questionId: missingOrig.id,
      stemLatex: '摘录已删原题',
      answerLatex: '',
      analysisLatex: '',
      figureImageUrl: null,
    });

    // Student mistake figure endpoints must restore orig figure and 404 on deletedOrig polluted mistake
    const mFigOrig = await env.s('GET', `/student/mistakes/${mStudentPolluted.id}/figure`);
    expect(mFigOrig.statusCode).toBe(200);
    expect(mFigOrig.rawPayload).toEqual(PNG_ORIG);
    const mFigDeleted = await env.s('GET', `/student/mistakes/${mStudentDeleted.id}/figure`);
    expect(mFigDeleted.statusCode).toBe(404);

    // Hide answers: showAnswers=false must redact answers/analysis on both assignment feedback & student mistakes
    await env.db.put('batches', { ...batch, showAnswers: false });
    const hiddenFeedback = (await env.s('GET', `/student/assignments/${asgn.id}`)).json().feedback;
    const hMismatch = hiddenFeedback.results.find((r: { id: string }) => r.id === rMismatch.id);
    expect(hMismatch).toMatchObject({
      stemLatex: '历史原题 A+B',
      answerLatex: '',
      analysisLatex: '',
      rubric: [],
    });
    const hiddenMistake = (await env.s('GET', `/student/mistakes/${mStudentPolluted.id}`)).json();
    expect(hiddenMistake).toMatchObject({
      questionId: orig.id,
      stemLatex: '历史原题 A+B',
      analysisLatex: '',
    });

    // 5. syncMistake restores polluted teacher & student mistakes and respects hideAnalysis=true
    const syncedTeacher = await syncMistake(env.db, env.teacher.id, rMismatch, slot1);
    expect(syncedTeacher).toMatchObject({
      id: mTeacherPolluted.id,
      questionId: orig.id,
      paperQuestionId: null,
      stemLatex: '历史原题 A+B',
      figureImageKey: orig.figureImageKey,
    });
    const syncedStudentHidden = await syncMistake(
      env.db,
      env.student.id,
      rMismatch,
      slot1,
      undefined,
      undefined,
      false,
      undefined,
      true,
    );
    expect(syncedStudentHidden).toMatchObject({
      id: mStudentPolluted.id,
      questionId: orig.id,
      paperQuestionId: null,
      stemLatex: '历史原题 A+B',
      analysisLatex: '',
      figureImageKey: orig.figureImageKey,
    });
  });

  it('keeps pool usageCount accurate, preserves in-place merged content, and locks fingerprint candidates before downstream tables', async () => {
    const env = await setupEnv();
    const createQ = async (stemLatex: string, answerLatex = '答案') =>
      (
        await env.t('POST', '/questions', {
          poolStatus: 'verified',
          stemLatex,
          answerLatex,
          deduplicate: false,
        })
      ).json().question;

    // Path A: first references Q1 (with historical result), rest[0] references Q2 (whose fingerprint matches merged stem),
    // and an unrelated lower-ID verified Q0 also shares the merged fingerprint to verify pre-locking in codepoint order.
    const q1 = await createQ('第一部分条件');
    const q2 = await createQ('第一部分条件\n\n第二部分设问');
    const batch = await env.db.put('batches', {
      id: randomUUID(),
      ownerId: env.teacher.id,
      classId: env.cls.id,
      paperId: null,
      title: '历史批次',
      createdAt: env.at,
    });
    const sub = await env.db.put('submissions', {
      id: randomUUID(),
      batchId: batch.id,
      studentId: env.student.id,
      label: '学生A',
      sourceFiles: [{ key: 'a.png', name: 'a.png', mime: 'image/png', bytes: 10 }],
      status: 'done',
      totalScore: 0,
      maxScore: 5,
      createdAt: env.at,
      updatedAt: env.at,
    });
    await env.db.put('questionResults', {
      id: randomUUID(),
      submissionId: sub.id,
      paperQuestionId: null,
      paperItemId: null,
      questionId: q1.id,
      orderIndex: 0,
      questionNo: '1',
      verdict: 'wrong',
      score: 0,
      maxScore: 5,
      status: 'ok',
      studentAnswerLatex: '0',
      updatedAt: env.at,
    });

    const paperA = (
      await env.t('POST', '/papers/assemble', {
        title: '指纹复用合题卷',
        items: [
          { questionId: q1.id, no: '1' },
          { questionId: q2.id, no: '2' },
        ],
      })
    ).json();
    // Adjust slot 2 mirror stem so merging slot 1 + slot 2 reproduces q2's exact contentFingerprint.
    const slot2Before = await env.db.get('paperQuestions', paperA.questions[1].id);
    await env.db.put('paperQuestions', {
      ...slot2Before!,
      stemLatex: '第二部分设问',
      normalizedText: '第二部分设问',
    });

    const lockCalls: Array<{ table: string; id: string }> = [];
    const origTx = env.db.transaction.bind(env.db);
    vi.spyOn(env.db, 'transaction').mockImplementation(async (fn) =>
      origTx(async (tx) => {
        const origLock = tx.lock.bind(tx);
        tx.lock = (async (table: Parameters<typeof tx.lock>[0], id: string) => {
          lockCalls.push({ table, id });
          return origLock(table, id);
        }) as typeof tx.lock;
        return fn(tx);
      }),
    );

    const mergeA = await env.t('POST', `/papers/${paperA.paper.id}/questions/merge`, {
      questionIds: [paperA.questions[0].id, paperA.questions[1].id],
      no: '1',
      dedupSharedStem: false,
    });
    expect(mergeA.statusCode).toBe(200);
    expect(mergeA.json().questionId).toBe(q2.id);
    expect((await env.db.get('questions', q1.id))?.usageCount).toBe(0);
    expect((await env.db.get('questions', q2.id))?.usageCount).toBe(1);

    // Every questions lock must occur before any downstream table lock (assignments/submissions/paperItems/paperQuestions)
    // and in ascending codepoint order.
    const qLockIndexes = lockCalls
      .map((entry, idx) => (entry.table === 'questions' ? idx : -1))
      .filter((idx) => idx >= 0);
    const downstreamIndexes = lockCalls
      .map((entry, idx) =>
        ['assignments', 'submissions', 'paperItems', 'paperQuestions'].includes(entry.table) ? idx : -1,
      )
      .filter((idx) => idx >= 0);
    expect(qLockIndexes.length).toBeGreaterThan(0);
    expect(downstreamIndexes.length).toBeGreaterThan(0);
    expect(Math.max(...qLockIndexes)).toBeLessThan(Math.min(...downstreamIndexes));
    const lockedQIds = lockCalls.filter((e) => e.table === 'questions').map((e) => e.id);
    expect(lockedQIds).toEqual([...lockedQIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));

    // Path B: first & rest[0] reference the same pool question whose usageCount drifted to 0;
    // in-place merge must preserve merged content and restore usageCount to 1 (no stale-cache overwrite).
    const qDrift = await createQ('原始漂移题干甲', '原答案甲');
    const paperB = (
      await env.t('POST', '/papers/assemble', {
        title: '漂移母题合题卷',
        items: [
          { questionId: qDrift.id, no: '1' },
          { questionId: qDrift.id, no: '2' },
        ],
      })
    ).json();
    const driftRow = await env.db.get('questions', qDrift.id);
    await env.db.put('questions', { ...driftRow!, usageCount: 0 });
    const bSlot2 = await env.db.get('paperQuestions', paperB.questions[1].id);
    await env.db.put('paperQuestions', {
      ...bSlot2!,
      stemLatex: '补充漂移题干乙',
      answerLatex: '补充答案乙',
    });

    const mergeB = await env.t('POST', `/papers/${paperB.paper.id}/questions/merge`, {
      questionIds: [paperB.questions[0].id, paperB.questions[1].id],
      no: '1',
      dedupSharedStem: false,
    });
    expect(mergeB.statusCode).toBe(200);
    const updatedDrift = await env.db.get('questions', qDrift.id);
    expect(updatedDrift?.usageCount).toBe(1);
    expect(updatedDrift?.stemLatex).toContain('原始漂移题干甲');
    expect(updatedDrift?.stemLatex).toContain('补充漂移题干乙');
    expect(updatedDrift?.answerLatex).toContain('补充答案乙');
  });

  it('keeps GET /mistakes/overview counts consistent with GET /mistakes when a historical mistake mismatches a rebound slot', async () => {
    const env = await setupEnv();
    const qOrig = (
      await env.t('POST', '/questions', {
        poolStatus: 'verified',
        stemLatex: '旧原题 $x+1=2$',
        deduplicate: false,
      })
    ).json().question;
    const qVar = (
      await env.t('POST', '/questions', {
        poolStatus: 'verified',
        stemLatex: '新变式 $x+9=10$',
        deduplicate: false,
      })
    ).json().question;
    const paper = (
      await env.t('POST', '/papers/assemble', {
        title: '错题总览错配测试卷',
        items: [{ questionId: qVar.id, no: '1' }],
      })
    ).json();
    const slot = paper.questions[0];

    const stu2 = await env.db.put('users', {
      id: randomUUID(),
      username: 'stu_overview_2',
      role: 'student',
      prefs: { locale: 'zh-CN', embeddingMode: 'local' },
      passwordHash: await hashPassword('Password123456!'),
      createdAt: env.at,
    });
    const batch = await env.db.put('batches', {
      id: randomUUID(),
      ownerId: env.teacher.id,
      classId: env.cls.id,
      paperId: paper.paper.id,
      title: '错题总览批次',
      createdAt: env.at,
    });
    const sub1 = await env.db.put('submissions', {
      id: randomUUID(),
      batchId: batch.id,
      studentId: env.student.id,
      label: '学生1',
      sourceFiles: [{ key: 's1.png', name: 's1.png', mime: 'image/png', bytes: 10 }],
      status: 'done',
      totalScore: 0,
      maxScore: 5,
      createdAt: env.at,
      updatedAt: env.at,
    });
    const sub2 = await env.db.put('submissions', {
      id: randomUUID(),
      batchId: batch.id,
      studentId: stu2.id,
      label: '学生2',
      sourceFiles: [{ key: 's2.png', name: 's2.png', mime: 'image/png', bytes: 10 }],
      status: 'done',
      totalScore: 0,
      maxScore: 5,
      createdAt: env.at,
      updatedAt: env.at,
    });
    const qrOld = await env.db.put('questionResults', {
      id: randomUUID(),
      submissionId: sub1.id,
      paperQuestionId: slot.id,
      paperItemId: slot.id,
      questionId: qOrig.id,
      orderIndex: 0,
      questionNo: '1',
      verdict: 'wrong',
      score: 0,
      maxScore: 5,
      status: 'ok',
      updatedAt: env.at,
    });
    const qrNew = await env.db.put('questionResults', {
      id: randomUUID(),
      submissionId: sub2.id,
      paperQuestionId: slot.id,
      paperItemId: slot.id,
      questionId: qVar.id,
      orderIndex: 0,
      questionNo: '1',
      verdict: 'wrong',
      score: 0,
      maxScore: 5,
      status: 'ok',
      updatedAt: env.at,
    });
    // Both rows still carry slot.id, but qrOld belongs to qOrig while slot now points to qVar
    await env.db.put('mistakes', {
      id: randomUUID(),
      ownerId: env.teacher.id,
      questionResultId: qrOld.id,
      paperQuestionId: slot.id,
      questionId: qOrig.id,
      title: '第 1 题（旧）',
      stemLatex: qOrig.stemLatex,
      createdAt: env.at,
      updatedAt: env.at,
    });
    await env.db.put('mistakes', {
      id: randomUUID(),
      ownerId: env.teacher.id,
      questionResultId: qrNew.id,
      paperQuestionId: slot.id,
      questionId: qVar.id,
      title: '第 1 题（新）',
      stemLatex: qVar.stemLatex,
      createdAt: env.at,
      updatedAt: env.at,
    });

    const listRes = await env.t('GET', '/mistakes');
    expect(listRes.statusCode).toBe(200);
    const items = listRes.json() as Array<{ paperQuestionId: string | null }>;
    expect(items.filter((m) => m.paperQuestionId === null)).toHaveLength(1);
    expect(items.filter((m) => m.paperQuestionId === slot.id)).toHaveLength(1);

    const overviewRes = await env.t('GET', `/mistakes/overview?classId=${env.cls.id}`);
    expect(overviewRes.statusCode).toBe(200);
    expect(overviewRes.json()).toMatchObject({
      total: 2,
      highFrequency: 0,
    });
  });
});
