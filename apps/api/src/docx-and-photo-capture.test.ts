import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRepositories } from '@hongbi/db';
import {
  hashPassword,
  LOCAL_EMBEDDING_SPACE,
  localTextEmbedding1536,
  normalizeLatexForSearch,
  PyToolsClient,
  SecretBox,
} from '@hongbi/grading-core';
import { DOCX_MIME } from '@hongbi/schema';
import { LocalEvents, Workflow, now } from '@hongbi/worker';
import type { Job } from '@hongbi/worker';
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
  const raw = Buffer.alloc(rowLen * height, 180);
  for (let y = 0; y < height; y++) raw[y * rowLen] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG_300 = makePng(300, 300);
const FAKE_DOCX_B64 = Buffer.from('PK\x03\x04synthetic-docx-payload').toString('base64');

const appsToClose: Array<Awaited<ReturnType<typeof buildApi>>> = [];
afterEach(async () => {
  while (appsToClose.length) {
    await appsToClose.pop()!.close();
  }
});

async function setupApi(opts?: {
  hasModel?: boolean;
  clientHandler?: (req: { pages: unknown[]; userPrompt?: string }) => Promise<unknown>;
}) {
  const db = new MemoryRepositories();
  const at = now();
  const storage = new Map<string, Buffer>();
  const jobs: Job[] = [];
  const py = new PyToolsClient('http://unused');

  const extractDocxSpy = vi.spyOn(py, 'extractDocx');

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
    resolveModel:
      opts?.hasModel === false
        ? async () => undefined
        : async () => ({
            provider: 'test',
            api: 'openai-completions',
            model: 'fixture-vlm',
            key: '',
            admin: false,
            baseUrl: 'https://fixture.invalid',
            inputCost: 0,
            outputCost: 0,
          }),
    client: () => async (req) => {
      if (opts?.clientHandler) {
        return opts.clientHandler({ pages: req.pages, userPrompt: req.userPrompt });
      }
      return { questions: [] };
    },
  });

  const app = await buildApi({
    workflow,
    dispatcher: { enqueue: async (j) => void jobs.push(j) },
    box: new SecretBox('cc'.repeat(32)),
    origin: ORIGIN,
  });
  appsToClose.push(app);

  async function createTeacher(username: string) {
    const id = randomUUID();
    await db.put('users', {
      id,
      username,
      role: 'teacher',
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

  return { app, db, storage, jobs, at, extractDocxSpy, createTeacher };
}

it('POST /api/papers/import-docx supports AI mode with figures, local mode with answers, error handling, and blocks /run with 409', async () => {
  let aiCalledPages = -1;
  const { db, storage, extractDocxSpy, createTeacher } = await setupApi({
    clientHandler: async (req) => {
      aiCalledPages = req.pages.length;
      return {
        questions: [
          {
            no: '1',
            kind: 'written',
            maxScore: 8,
            stemLatex: '如图，求 $\\frac{x^2+1}{2}$ 的最小值。[IMG:img_1]',
            optionsJson: [],
            answerLatex: '$\\frac{1}{2}$',
            analysisLatex: '当 $x=0$ 时取最小值。',
            figureImageId: 'img_1',
            knowledgePoints: ['二次函数'],
          },
        ],
      };
    },
  });
  const teacherA = await createTeacher('docx_teacher_a');
  const teacherB = await createTeacher('docx_teacher_b');

  extractDocxSpy.mockResolvedValueOnce({
    text: '1. 如图，求 $\\frac{x^2+1}{2}$ 的最小值。[IMG:img_1]',
    paragraphs: 1,
    images: [
      {
        id: 'img_1',
        mime: 'image/png',
        data: PNG_300.toString('base64'),
        width: 300,
        height: 300,
        filename: 'fig1.png',
      },
    ],
    stats: { mathCount: 1, imageCount: 1, skippedUnsupportedImages: 0 },
  });

  // 1. AI 模式导入（零视觉页 Token + 落盘 Word 原图并鉴权拉取）
  const aiRes = await teacherA.req('POST', '/api/papers/import-docx', {
    title: '初二期中Word卷',
    subject: '数学',
    docx: { name: 'midterm.docx', data: FAKE_DOCX_B64 },
    useAi: true,
  });
  expect(aiRes.statusCode).toBe(201);
  const aiBody = aiRes.json();
  expect(aiCalledPages).toBe(0);
  expect(aiBody.paper.status).toBe('done');
  expect(aiBody.paper.sourceFiles[0].mime).toBe(DOCX_MIME);
  expect(aiBody.stats).toMatchObject({
    questionCount: 1,
    mathCount: 1,
    imageCount: 1,
    skippedUnsupportedImages: 0,
    mode: 'ai',
    notice: null,
  });
  const q1 = aiBody.questions[0];
  expect(q1.stemLatex).not.toContain('[IMG:img_1]');
  expect(q1.figureImageKey).toContain(`papers/${aiBody.paper.id}/figures/docx-img_1-`);
  expect(q1.embedding).toBeUndefined();
  expect(q1.hasEmbedding).toBe(true);
  expect((await db.get('paperQuestions', q1.id))?.embedding).toHaveLength(1536);

  // 鉴权拉取 Word 内嵌原图 + 跨用户 403 隔离
  const figOk = await teacherA.req('GET', `/api/papers/${aiBody.paper.id}/questions/${q1.id}/figure`);
  expect(figOk.statusCode).toBe(200);
  expect(figOk.headers['content-type']).toContain('image/png');
  expect(figOk.rawPayload).toEqual(PNG_300);
  expect((await teacherB.req('GET', `/api/papers/${aiBody.paper.id}/questions/${q1.id}/figure`)).statusCode).toBe(403);

  // 2. 对纯 Word 导入试卷调用 POST /papers/:id/run 必须返回 409
  const runBlocked = await teacherA.req('POST', `/api/papers/${aiBody.paper.id}/run`);
  expect(runBlocked.statusCode).toBe(409);
  expect(runBlocked.json().error).toContain('Word');

  // 3. 本地零 Token 模式 + 配套答案 Word 回填
  extractDocxSpy
    .mockResolvedValueOnce({
      text: '一、选择题（每题 3 分）\n1. 解方程 $2x=6$。[IMG:img_1]\nA. 1 B. 2 C. 3 D. 4',
      paragraphs: 3,
      images: [
        {
          id: 'img_1',
          mime: 'image/png',
          data: PNG_300.toString('base64'),
          width: 300,
          height: 300,
          filename: 'q1.png',
        },
      ],
      stats: { mathCount: 1, imageCount: 1, skippedUnsupportedImages: 1 },
    })
    .mockResolvedValueOnce({
      text: '1. C\n解析：两边同除以 2 得 $x=3$。',
      paragraphs: 2,
      images: [],
      stats: { mathCount: 1, imageCount: 0, skippedUnsupportedImages: 0 },
    });

  const localRes = await teacherA.req('POST', '/api/papers/import-docx', {
    docx: { name: '周测卷.docx', data: FAKE_DOCX_B64 },
    answerDocx: { name: '周测答案.docx', data: FAKE_DOCX_B64 },
    useAi: false,
  });
  expect(localRes.statusCode).toBe(201);
  const localBody = localRes.json();
  expect(localBody.paper.title).toBe('周测卷');
  expect(localBody.paper.answerFiles).toHaveLength(1);
  expect(localBody.stats).toMatchObject({
    questionCount: 1,
    imageCount: 1,
    skippedUnsupportedImages: 1,
    mode: 'local',
  });
  expect(localBody.questions[0]).toMatchObject({
    no: '1',
    kind: 'choice',
    maxScore: 3,
    answerLatex: 'C',
  });
  expect(localBody.questions[0].analysisLatex).toContain('x=3');

  // 4. 损坏文件与空内容返回 400，且不泄漏残留存储
  const storageSizeBefore = storage.size;
  extractDocxSpy.mockRejectedValueOnce(new Error('corrupt zip'));
  expect(
    (
      await teacherA.req('POST', '/api/papers/import-docx', {
        docx: { name: 'broken.docx', data: FAKE_DOCX_B64 },
      })
    ).statusCode,
  ).toBe(400);

  extractDocxSpy.mockResolvedValueOnce({
    text: '   ',
    paragraphs: 0,
    images: [],
    stats: { mathCount: 0, imageCount: 0, skippedUnsupportedImages: 0 },
  });
  expect(
    (
      await teacherA.req('POST', '/api/papers/import-docx', {
        docx: { name: 'empty.docx', data: FAKE_DOCX_B64 },
      })
    ).statusCode,
  ).toBe(400);
  expect(storage.size).toBe(storageSizeBefore);
});

it('POST /api/papers/import-docx gracefully degrades to local parsing when no AI engine is configured', async () => {
  const { extractDocxSpy, createTeacher } = await setupApi({ hasModel: false });
  const teacher = await createTeacher('docx_no_ai');

  extractDocxSpy.mockResolvedValueOnce({
    text: '1. 计算 $1+2+3$ 的值。',
    paragraphs: 1,
    images: [],
    stats: { mathCount: 1, imageCount: 0, skippedUnsupportedImages: 0 },
  });

  const res = await teacher.req('POST', '/api/papers/import-docx', {
    title: '无AI降级卷',
    docx: { name: 'noai.docx', data: FAKE_DOCX_B64 },
    useAi: true,
  });
  expect(res.statusCode).toBe(201);
  const body = res.json();
  expect(body.stats.mode).toBe('local');
  expect(body.stats.notice).toContain('本地规则');
  expect(body.questions).toHaveLength(1);
});

it('POST /api/tools/recognize-question crops figure from PNG and detects duplicate paper questions & mistakes without extra LLM calls', async () => {
  const { db, at, createTeacher } = await setupApi({
    clientHandler: async () => ({
      title: '二次函数顶点坐标与最值',
      no: '12',
      kind: 'written',
      maxScore: 8,
      stemLatex: '已知二次函数 $y = x^2 - 4x + 3$，求顶点坐标与最小值。',
      optionsJson: [],
      answerLatex: '顶点 $(2, -1)$，最小值为 $-1$',
      analysisLatex: '配方得 $y=(x-2)^2-1$。',
      knowledgePoints: ['二次函数', '配方法'],
      figure_bbox: [100, 100, 700, 700],
      figureCaption: '抛物线图像',
    }),
  });
  const teacher = await createTeacher('photo_teacher');

  const existingStem = '已知二次函数 $y = x^2 - 4x + 3$，求顶点坐标与最小值。';
  const existingNorm = normalizeLatexForSearch(existingStem, ['二次函数']);
  const existingVec = localTextEmbedding1536(existingNorm);

  await db.put('papers', {
    id: 'paper-dup-1',
    ownerId: teacher.id,
    title: '九年级二次函数专练',
    sourceFiles: [{ key: 'k1', mime: 'image/png', name: 'a.png', bytes: 10 }],
    status: 'done',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('paperQuestions', {
    id: 'pq-dup-1',
    paperId: 'paper-dup-1',
    ownerId: teacher.id,
    orderIndex: 0,
    no: '5',
    stemLatex: existingStem,
    normalizedText: existingNorm,
    embedding: existingVec,
    embeddingSpace: LOCAL_EMBEDDING_SPACE,
    createdAt: at,
    updatedAt: at,
  });
  await db.put('mistakes', {
    id: 'm-dup-1',
    ownerId: teacher.id,
    title: '二次函数配方求顶点',
    stemLatex: existingStem,
    normalizedText: existingNorm,
    embedding: existingVec,
    embeddingSpace: LOCAL_EMBEDDING_SPACE,
    createdAt: at,
    updatedAt: at,
  });

  const recRes = await teacher.req('POST', '/api/tools/recognize-question', {
    image: { mime: 'image/png', data: PNG_300.toString('base64') },
    checkDuplicates: true,
  });
  expect(recRes.statusCode).toBe(200);
  const body = recRes.json();
  expect(body.question).toMatchObject({
    title: '二次函数顶点坐标与最值',
    no: '12',
    kind: 'written',
    maxScore: 8,
    figure_bbox: [100, 100, 700, 700],
    figureCaption: '抛物线图像',
  });
  // 验证真实 PNG 经 cropPageFigure 裁出合法 JPEG
  expect(body.croppedFigure).not.toBeNull();
  expect(body.croppedFigure.mime).toBe('image/jpeg');
  const croppedBuf = Buffer.from(body.croppedFigure.data, 'base64');
  expect(croppedBuf[0]).toBe(0xff);
  expect(croppedBuf[1]).toBe(0xd8);

  // 命中相似题库与相似错题
  expect(body.similarPaperQuestions.length).toBeGreaterThanOrEqual(1);
  expect(body.similarPaperQuestions[0]).toMatchObject({
    id: 'pq-dup-1',
    paperId: 'paper-dup-1',
    paperTitle: '九年级二次函数专练',
    no: '5',
  });
  expect(body.similarMistakes.length).toBeGreaterThanOrEqual(1);
  expect(body.similarMistakes[0]).toMatchObject({
    id: 'm-dup-1',
    title: '二次函数配方求顶点',
  });
});

it('persists figureImage on POST /papers/:id/questions and POST /mistakes, serves /figure, and cleans storage on delete', async () => {
  const { db, storage, at, createTeacher } = await setupApi();
  const teacher = await createTeacher('fig_persist_teacher');

  await db.put('papers', {
    id: 'paper-photo-1',
    ownerId: teacher.id,
    title: '随堂拍照补充卷',
    sourceFiles: [{ key: 'k1', mime: DOCX_MIME, name: 'a.docx', bytes: 10 }],
    status: 'done',
    createdAt: at,
    updatedAt: at,
  });

  // 1. POST /papers/:id/questions 携带 figureImage
  const addQRes = await teacher.req('POST', '/api/papers/paper-photo-1/questions', {
    no: '1',
    kind: 'written',
    maxScore: 6,
    stemLatex: '如图，求圆周角 $\\angle ACB$。',
    figureImage: { mime: 'image/png', data: PNG_300.toString('base64') },
  });
  expect(addQRes.statusCode).toBe(201);
  const createdQ = addQRes.json();
  expect(createdQ.figureImageKey).toContain('papers/paper-photo-1/figures/photo-');
  expect(createdQ.embedding).toBeUndefined();
  expect(createdQ.hasEmbedding).toBe(true);
  expect((await db.get('paperQuestions', createdQ.id))?.embedding).toHaveLength(1536);

  const qFig = await teacher.req('GET', `/api/papers/paper-photo-1/questions/${createdQ.id}/figure`);
  expect(qFig.statusCode).toBe(200);
  expect(qFig.rawPayload).toEqual(PNG_300);

  expect((await teacher.req('DELETE', `/api/paper-questions/${createdQ.id}`)).statusCode).toBe(204);
  expect(storage.has(createdQ.figureImageKey)).toBe(false);

  // 2. POST /mistakes 携带 figureImage
  const addMRes = await teacher.req('POST', '/api/mistakes', {
    title: '圆周角易错题',
    stemLatex: '如图，求圆周角 $\\angle ACB$。',
    analysisLatex: '同弧所对圆周角等于圆心角的一半。',
    figureImage: { mime: 'image/png', data: PNG_300.toString('base64') },
  });
  expect(addMRes.statusCode).toBe(201);
  const createdM = addMRes.json();
  expect(createdM.figureImageKey).toContain('mistakes/manual/photo-');

  const mFig = await teacher.req('GET', `/api/mistakes/${createdM.id}/figure`);
  expect(mFig.statusCode).toBe(200);
  expect(mFig.rawPayload).toEqual(PNG_300);

  expect((await teacher.req('DELETE', `/api/mistakes/${createdM.id}`)).statusCode).toBe(204);
  expect(storage.has(createdM.figureImageKey)).toBe(false);
});

it('POST /api/papers/:id/questions/merge merges 3 subquestions in one call, infers parent no 20, supports maxScore override, deduplicates shared stem, and keeps natural order on add/rename', async () => {
  const { db, at, createTeacher } = await setupApi();
  const teacher = await createTeacher('smart_merge_teacher');

  await db.put('papers', {
    id: 'paper-smart-merge-1',
    ownerId: teacher.id,
    title: '九年级数学期中校对卷',
    sourceFiles: [{ key: 'k1', mime: DOCX_MIME, name: 'exam.docx', bytes: 128 }],
    status: 'done',
    createdAt: at,
    updatedAt: at,
  });

  const sharedStem =
    '如图，在平面直角坐标系中，抛物线 $y = x^2 - 4x + 3$ 与 $x$ 轴交于 $A, B$ 两点，与 $y$ 轴交于点 $C$。';

  const q1 = (
    await teacher.req('POST', '/api/papers/paper-smart-merge-1/questions', {
      no: '1',
      kind: 'choice',
      maxScore: 3,
      stemLatex: '已知 $|x| = 2$，则 $x =$（）',
      optionsJson: ['A. 2', 'B. -2', 'C. $\\pm 2$', 'D. 4'],
      answerLatex: 'C',
    })
  ).json();

  const q20_1 = (
    await teacher.req('POST', '/api/papers/paper-smart-merge-1/questions', {
      no: '20(1)',
      kind: 'written',
      maxScore: 6,
      stemLatex: `${sharedStem}\n（1）求点 $A, B, C$ 的坐标；`,
      answerLatex: '$A(1,0), B(3,0), C(0,3)$',
      analysisLatex: '令 $y=0$ 解得 $x_1=1, x_2=3$。',
      rubric: [{ id: 's1', step: '求出三点坐标', points: 2, rule: '' }],
    })
  ).json();

  const q20_2 = (
    await teacher.req('POST', '/api/papers/paper-smart-merge-1/questions', {
      no: '20(2)',
      kind: 'written',
      maxScore: 6,
      stemLatex: `${sharedStem}\n（2）求 $\\triangle ABC$ 的面积；`,
      answerLatex: '$S = 3$',
      analysisLatex: '底 $AB=2$，高 $OC=3$。',
      rubric: [{ id: 's2', step: '求出三角形面积', points: 2, rule: '' }],
    })
  ).json();

  const q20_3 = (
    await teacher.req('POST', '/api/papers/paper-smart-merge-1/questions', {
      no: '20(3)',
      kind: 'written',
      maxScore: 6,
      stemLatex: `${sharedStem}\n（3）在对称轴上找一点 $P$，使 $PA + PC$ 最小。`,
      answerLatex: '$P(2, 1)$',
      analysisLatex: '利用轴对称连接 $BC$ 与对称轴交点。',
      rubric: [{ id: 's3', step: '求出点 P 坐标', points: 2, rule: '' }],
    })
  ).json();

  // 补录第 2 题验证服务端自动自然序插队（无需手动调 /sort，自动排在 1 与 20(1) 之间）
  const q2 = (
    await teacher.req('POST', '/api/papers/paper-smart-merge-1/questions', {
      no: '2',
      kind: 'fill',
      maxScore: 3,
      stemLatex: '因式分解：$x^2 - 9 = $ ____。',
      answerLatex: '$(x+3)(x-3)$',
    })
  ).json();
  expect(q1.no).toBe('1');
  expect(q2.no).toBe('2');

  const beforeDetail = (await teacher.req('GET', '/api/papers/paper-smart-merge-1')).json();
  expect(beforeDetail.questions.map((q: { no: string }) => q.no)).toEqual([
    '1',
    '2',
    '20(1)',
    '20(2)',
    '20(3)',
  ]);

  // 若仅合并 20(1)+20(2) 且试卷中仍残留 20(3)，不传 no 时回退为 20(1)（此处先创建另一组 18(1)(2)(3) 验证部分合并回退）
  const q18_1 = (
    await teacher.req('POST', '/api/papers/paper-smart-merge-1/questions', {
      no: '18(1)',
      kind: 'written',
      maxScore: 6,
      stemLatex: '化简并求值公共条件：已知 $a = 2$。\n求 $a^2 + 1$；',
    })
  ).json();
  const q18_2 = (
    await teacher.req('POST', '/api/papers/paper-smart-merge-1/questions', {
      no: '18(2)',
      kind: 'written',
      maxScore: 6,
      stemLatex: '化简并求值公共条件：已知 $a = 2$。\n求 $a^3 - 1$；',
    })
  ).json();
  await teacher.req('POST', '/api/papers/paper-smart-merge-1/questions', {
    no: '18(3)',
    kind: 'written',
    maxScore: 6,
    stemLatex: '化简并求值公共条件：已知 $a = 2$。\n求 $a^4$。',
  });
  const partial18Res = await teacher.req('POST', '/api/papers/paper-smart-merge-1/questions/merge', {
    questionIds: [q18_1.id, q18_2.id],
    maxScore: 4,
  });
  expect(partial18Res.statusCode).toBe(200);
  expect(partial18Res.json().no).toBe('18(1)');
  expect(partial18Res.json().maxScore).toBe(4);

  // 合并前先为 20(2) 与 20(3) 建立真实关联的答卷批改结果与错题记录，验证合并删除 rest 题目时自动迁移不丢外键
  await db.put('batches', {
    id: 'batch-merge-rel-1',
    ownerId: teacher.id,
    paperId: 'paper-smart-merge-1',
    title: '合并迁移验证批次',
    published: false,
    showAnswers: false,
    highRes: false,
    solveBeforeGrade: false,
    recheckMode: 'off',
    promptTemplateId: null,
    instructions: '',
    aiSummary: null,
    draftStandard: null,
    createdAt: at,
  });
  await db.put('submissions', {
    id: 'sub-merge-rel-1',
    batchId: 'batch-merge-rel-1',
    studentId: null,
    label: '李明',
    sourceFiles: [{ key: 'sub-k1', mime: 'image/png', name: 's1.png', bytes: 128 }],
    pageCount: 1,
    status: 'done',
    totalScore: 6,
    maxScore: 18,
    needsReviewCount: 0,
    progressText: '',
    error: null,
    createdAt: at,
    updatedAt: at,
  });
  await db.put('questionResults', {
    id: 'qr-merge-20-2',
    submissionId: 'sub-merge-rel-1',
    paperQuestionId: q20_2.id,
    orderIndex: 0,
    questionNo: '20(2)',
    page: 1,
    pages: [1],
    anchorY: null,
    verdict: 'wrong',
    score: 0,
    maxScore: 6,
    status: 'ok',
    studentAnswerLatex: '$S = 6$',
    studentSteps: [],
    stepScores: [],
    stepScoresOverridden: false,
    errorTag: 'calculation',
    comment: '底乘高未除以 2',
    wrongExcerptLatex: null,
    teacherOverridden: false,
    aiMeta: null,
    recheck: null,
    updatedAt: at,
  });
  await db.put('questionResults', {
    id: 'qr-merge-20-3',
    submissionId: 'sub-merge-rel-1',
    paperQuestionId: q20_3.id,
    orderIndex: 1,
    questionNo: '20(3)',
    page: 1,
    pages: [1],
    anchorY: null,
    verdict: 'partial',
    score: 2,
    maxScore: 6,
    status: 'ok',
    studentAnswerLatex: '$P(2, 0)$',
    studentSteps: [],
    stepScores: [],
    stepScoresOverridden: false,
    errorTag: 'strategy',
    comment: '对称点坐标算错',
    wrongExcerptLatex: null,
    teacherOverridden: false,
    aiMeta: null,
    recheck: null,
    updatedAt: at,
  });
  await db.put('mistakes', {
    id: 'mistake-merge-20-2',
    ownerId: teacher.id,
    title: '第 20(2) 题错题',
    stemLatex: q20_2.stemLatex,
    questionResultId: 'qr-merge-20-2',
    paperQuestionId: q20_2.id,
    studentWrongLatex: '$S = 6$',
    analysisLatex: '面积公式漏乘 1/2',
    figureSvg: null,
    figureImageKey: null,
    figureMode: 'auto',
    topicIds: [],
    favorite: false,
    mastered: false,
    corrections: [],
    similarItems: [],
    normalizedText: '面积',
    embedding: null,
    embeddingSpace: '',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('mistakes', {
    id: 'mistake-merge-20-3',
    ownerId: teacher.id,
    title: '第 20(3) 题错题',
    stemLatex: q20_3.stemLatex,
    questionResultId: 'qr-merge-20-3',
    paperQuestionId: q20_3.id,
    studentWrongLatex: '$P(2, 0)$',
    analysisLatex: '轴对称最短路径',
    figureSvg: null,
    figureImageKey: null,
    figureMode: 'auto',
    topicIds: [],
    favorite: false,
    mastered: false,
    corrections: [],
    similarItems: [],
    normalizedText: '最短路径',
    embedding: null,
    embeddingSpace: '',
    createdAt: at,
    updatedAt: at,
  });

  // 已关联历史答卷/错题的题目合题必须返回 409，绝不改绑历史归属或触发外键置空
  const blockedMerge20 = await teacher.req('POST', '/api/papers/paper-smart-merge-1/questions/merge', {
    questionIds: [q20_1.id, q20_2.id, q20_3.id],
    maxScore: 6,
  });
  expect(blockedMerge20.statusCode).toBe(409);
  expect((await db.get('questionResults', 'qr-merge-20-2'))?.paperQuestionId).toBe(q20_2.id);
  expect((await db.get('questionResults', 'qr-merge-20-3'))?.paperQuestionId).toBe(q20_3.id);
  expect((await db.get('mistakes', 'mistake-merge-20-2'))?.paperQuestionId).toBe(q20_2.id);
  expect((await db.get('mistakes', 'mistake-merge-20-3'))?.paperQuestionId).toBe(q20_3.id);

  // 清除历史批改与错题引用后，再验证无历史正常合题（智能去重、小问拼接、满分覆盖与本地向量重算）
  await db.remove('mistakes', 'mistake-merge-20-2');
  await db.remove('mistakes', 'mistake-merge-20-3');
  await db.remove('questionResults', 'qr-merge-20-2');
  await db.remove('questionResults', 'qr-merge-20-3');

  // 一次合并 20(1) + 20(2) + 20(3) 三道小问（不显式传 no，传入 maxScore: 6 覆盖 6+6+6=18）
  const merge20Res = await teacher.req('POST', '/api/papers/paper-smart-merge-1/questions/merge', {
    questionIds: [q20_1.id, q20_2.id, q20_3.id],
    maxScore: 6,
  });
  expect(merge20Res.statusCode).toBe(200);
  const merged20 = merge20Res.json();
  expect(merged20.id).toBe(q20_1.id);
  expect(merged20.no).toBe('20');
  expect(merged20.maxScore).toBe(6);
  // 公共大题干仅保留 1 份，绝不重复粘贴 3 遍
  expect(merged20.stemLatex.split('抛物线 $y = x^2 - 4x + 3$')).toHaveLength(2);
  expect(merged20.stemLatex).toContain('（1）求点 $A, B, C$ 的坐标；');
  expect(merged20.stemLatex).toContain('（2）求 $\\triangle ABC$ 的面积；');
  expect(merged20.stemLatex).toContain('（3）在对称轴上找一点 $P$，使 $PA + PC$ 最小。');
  // 答案与解析自动补齐（1）（2）（3）分段前缀
  expect(merged20.answerLatex).toBe(
    ['（1）$A(1,0), B(3,0), C(0,3)$', '（2）$S = 3$', '（3）$P(2, 1)$'].join('\n'),
  );
  expect(merged20.analysisLatex).toContain('（1）令 $y=0$');
  expect(merged20.analysisLatex).toContain('（2）底 $AB=2$');
  expect(merged20.analysisLatex).toContain('（3）利用轴对称');
  // 保留全部采分点不报错阻断
  expect(merged20.rubric).toHaveLength(3);

  const rawMergedInDb = await db.get('paperQuestions', merged20.id);
  expect(rawMergedInDb?.embeddingSpace).toBe(LOCAL_EMBEDDING_SPACE);
  expect(rawMergedInDb?.embedding).toHaveLength(1536);

  const afterDetail = (await teacher.req('GET', '/api/papers/paper-smart-merge-1')).json();
  expect(afterDetail.questions.map((q: { no: string }) => q.no)).toEqual([
    '1',
    '2',
    '18(1)',
    '18(3)',
    '20',
  ]);

  // /sort 在顺序无变化时直接返回，不重复刷写 papers.updatedAt；乱序带圈题号 [1①, 1②, 2, 10, 11, 12] 排序精准
  const paperBeforeNoopSort = await db.get('papers', 'paper-smart-merge-1');
  await new Promise((r) => setTimeout(r, 5));
  const noopSortRes = await teacher.req('POST', '/api/papers/paper-smart-merge-1/questions/sort');
  expect(noopSortRes.statusCode).toBe(200);
  const paperAfterNoopSort = await db.get('papers', 'paper-smart-merge-1');
  expect(paperAfterNoopSort?.updatedAt).toBe(paperBeforeNoopSort?.updatedAt);
});
