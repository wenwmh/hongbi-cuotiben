import { randomUUID } from 'node:crypto';
import { deflateSync, inflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRepositories } from '@hongbi/db';
import { hashPassword, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import { LocalEvents, Workflow, now } from '@hongbi/worker';
import { buildApi } from './index.js';

const ORIGIN = 'https://hongbi.test';

/** 构造真实可被 sharp 解码的 RGB PNG（带彩色笔迹区域方便验证切片保留彩笔/辅助线） */
function makePng(width: number, height: number, drawRedBand = false): Buffer {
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
  const raw = Buffer.alloc(rowLen * height, 250);
  for (let y = 0; y < height; y++) {
    raw[y * rowLen] = 0;
    if (drawRedBand && y >= Math.floor(height * 0.2) && y < Math.floor(height * 0.35)) {
      for (let x = Math.floor(width * 0.25); x < Math.floor(width * 0.55); x++) {
        const idx = y * rowLen + 1 + x * 3;
        raw[idx] = 220;
        raw[idx + 1] = 24;
        raw[idx + 2] = 24;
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

function readZipEntries(buf: Buffer): Record<string, Buffer> {
  const entries: Record<string, Buffer> = {};
  let offset = 0;
  while (offset + 30 <= buf.length) {
    const sig = buf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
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

const PNG_PAGE = makePng(400, 500, true);
const CLEAN_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 140"><polygon points="20,120 180,120 100,20" fill="none" stroke="#1e293b" stroke-width="2"/><text x="96" y="16">A</text></svg>';

const appsToClose: Array<Awaited<ReturnType<typeof buildApi>>> = [];
afterEach(async () => {
  while (appsToClose.length) {
    await appsToClose.pop()!.close();
  }
});

async function setupEnv(opts?: {
  aiHandler?: (req: {
    system: string;
    userPrompt: string;
    pages?: unknown[];
    references?: unknown[];
  }) => unknown;
  renderDiagram?: (spec: unknown) => Promise<{ svg: string; tikz: string; width: number; height: number }>;
  cleanIllustrationCrop?: (
    img: Buffer,
  ) => Promise<{ data: string; width: number; height: number; trimmedEdges: boolean; cleanedBackground: boolean }>;
}) {
  const db = new MemoryRepositories();
  const at = now();
  const storage = new Map<string, Buffer>();
  const py = new PyToolsClient('http://unused');

  vi.spyOn(py, 'render').mockResolvedValue({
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

  const renderDiagramSpy = vi
    .spyOn(py, 'renderDiagram')
    .mockImplementation(
      opts?.renderDiagram ??
        (async () => ({
          svg: CLEAN_SVG,
          tikz: '\\begin{tikzpicture}\\end{tikzpicture}',
          width: 200,
          height: 140,
        })),
    );

  const cleanIllustrationSpy = vi
    .spyOn(py, 'cleanIllustrationCrop')
    .mockImplementation(
      opts?.cleanIllustrationCrop ??
        (async () => ({
          data: Buffer.concat([
            Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
            Buffer.from('cleaned-illustration-jpeg'),
          ]).toString('base64'),
          width: 180,
          height: 120,
          trimmedEdges: true,
          cleanedBackground: true,
        })),
    );

  let aiHandler = opts?.aiHandler ?? (() => ({ results: [] }));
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
      model: 'fixture-model',
      key: '',
      admin: false,
      baseUrl: 'https://fixture.invalid',
      inputCost: 0,
      outputCost: 0,
    }),
    client: () => async (req) => aiHandler(req as Parameters<typeof aiHandler>[0]),
  });

  const app = await buildApi({
    workflow,
    dispatcher: { enqueue: async () => {} },
    box: new SecretBox('a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90'),
    secureCookie: false,
    origin: ORIGIN,
    disableCatalogBackgroundSync: true,
  });
  appsToClose.push(app);

  const pwHash = await hashPassword('Password123456!');
  async function createUser(username: string, role: 'teacher' | 'student' | 'admin') {
    const user = await db.put('users', {
      id: randomUUID(),
      username,
      role,
      prefs: { locale: 'zh-CN', embeddingMode: 'local' },
      passwordHash: pwHash,
      createdAt: at,
    });
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: ORIGIN },
      payload: { username, password: 'Password123456!' },
    });
    expect(login.statusCode).toBe(200);
    const cookie = login.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    return {
      user,
      cookie,
      headers: { origin: ORIGIN, cookie },
    };
  }

  return {
    db,
    at,
    storage,
    py,
    workflow,
    app,
    renderDiagramSpy,
    cleanIllustrationSpy,
    createUser,
    setAiHandler: (fn: typeof aiHandler) => {
      aiHandler = fn;
    },
  };
}

describe('Item #67 PR3: 矢量重绘、自由直批入池、2D 作答切片与跨卷错题去冗余闭环', () => {
  it('wires py-tools /diagram/render & /image/clean-illustration-crop into extract_paper, recognize-question and one-click vector redraw', async () => {
    let cleanCallCount = 0;
    const env = await setupEnv({
      cleanIllustrationCrop: async () => {
        cleanCallCount++;
        if (cleanCallCount === 2) throw new Error('py-tools illustration crop unavailable');
        return {
          data: Buffer.concat([
            Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
            Buffer.from('py-cleaned-illustration-bytes'),
          ]).toString('base64'),
          width: 160,
          height: 120,
          trimmedEdges: true,
          cleanedBackground: true,
        };
      },
    });
    const t1 = await env.createUser('pr3_t1', 'teacher');
    const t2 = await env.createUser('pr3_t2', 'teacher');

    // 1) extract_paper：数学几何题走 /diagram/render -> figureMode='svg' 且保留原图备份；
    //    两道具象插图题：第一题命中 /image/clean-illustration-crop，第二题在 py-tools 失败时优雅降级使用 cropPageFigure
    env.setAiHandler(({ system }) => {
      if (system.includes('单题')) return {};
      return {
        questions: [
          {
            no: '1',
            kind: 'written',
            stemLatex: '如图，在 $\\triangle ABC$ 中，求 $BC$ 的长。',
            answerLatex: '$BC = 5$',
            analysisLatex: '由勾股定理得 $BC=5$。',
            maxScore: 8,
            page: 1,
            anchorY: 180,
            figureKind: 'geometry',
            figure_bbox: [120, 120, 460, 360],
            figure_page: 1,
            diagramSpec: {
              kind: 'geometry',
              points: [
                { id: 'A', op: 'coords', x: 0, y: 3 },
                { id: 'B', op: 'coords', x: 0, y: 0 },
                { id: 'C', op: 'coords', x: 4, y: 0 },
              ],
              segments: [
                { a: 'A', b: 'B' },
                { a: 'B', b: 'C' },
                { a: 'A', b: 'C' },
              ],
            },
          },
          {
            no: '2',
            kind: 'fill',
            stemLatex: '观察图中苹果数量并填空。',
            answerLatex: '3',
            analysisLatex: '共 3 个。',
            maxScore: 4,
            page: 1,
            anchorY: 450,
            figureKind: 'illustration',
            figure_bbox: [100, 400, 420, 620],
            figure_page: 1,
          },
          {
            no: '3',
            kind: 'fill',
            stemLatex: '观察第二张插图并填空。',
            answerLatex: '5',
            analysisLatex: '共 5 个。',
            maxScore: 4,
            page: 1,
            anchorY: 720,
            figureKind: 'illustration',
            figure_bbox: [100, 680, 420, 900],
            figure_page: 1,
          },
        ],
      };
    });

    const paperKey = 'uploads/paper-pr3.png';
    env.storage.set(paperKey, PNG_PAGE);
    const paper = await env.db.put('papers', {
      id: randomUUID(),
      ownerId: t1.user.id,
      title: '几何与插图混合卷',
      subject: '数学',
      sourceFiles: [{ key: paperKey, mime: 'image/png', name: 'paper.png', bytes: PNG_PAGE.length }],
      status: 'queued',
      createdAt: env.at,
      updatedAt: env.at,
    });

    await env.workflow.run({ type: 'extract_paper', id: paper.id });
    expect((await env.db.get('papers', paper.id))?.status).toBe('done');
    expect(env.renderDiagramSpy).toHaveBeenCalledTimes(1);
    expect(env.cleanIllustrationSpy).toHaveBeenCalledTimes(2);

    const pqs = (await env.db.list('paperQuestions', { paperId: paper.id })).sort(
      (a, b) => a.orderIndex - b.orderIndex,
    );
    expect(pqs).toHaveLength(3);
    // 几何题产出 figureMode='svg'，包含干净矢量 SVG 且保留 figureImageKey 原图备份
    expect(pqs[0].figureKind).toBe('geometry');
    expect(pqs[0].figureMode).toBe('svg');
    expect(pqs[0].figureSvg).toContain('<svg');
    expect(pqs[0].figureImageKey).toBeTruthy();
    expect(env.storage.has(pqs[0].figureImageKey!)).toBe(true);

    // 题池主记录同步为 figureMode='svg'
    const poolQ1 = (await env.db.get('questions', pqs[0].questionId!))!;
    expect(poolQ1.figureMode).toBe('svg');
    expect(poolQ1.figureSvg).toContain('<svg');

    // 插图题 2 命中了 py-tools 净底抠图；插图题 3 降级回 cropPageFigure 仍正常落盘 JPEG
    expect(pqs[1].figureKind).toBe('illustration');
    expect(pqs[1].figureImageKey).toBeTruthy();
    expect(env.storage.get(pqs[1].figureImageKey!)?.toString('utf8')).toContain(
      'py-cleaned-illustration-bytes',
    );
    expect(pqs[2].figureKind).toBe('illustration');
    expect(pqs[2].figureImageKey).toBeTruthy();
    expect(env.storage.get(pqs[2].figureImageKey!)?.[0]).toBe(0xff);

    // 2) POST /api/tools/recognize-question 接入 /diagram/render 并返回结构化题干与干净 SVG
    env.setAiHandler(() => ({
      no: '1',
      kind: 'fill',
      stemLatex: '已知函数 $y=x^2$，求顶点坐标。',
      answerLatex: '$(0,0)$',
      analysisLatex: '顶点在原点。',
      figureKind: 'function_plot',
      figure_bbox: [150, 150, 600, 600],
      diagramSpec: {
        kind: 'function_plot',
        x_range: [-3, 3],
        y_range: [-1, 5],
        curves: [{ expr: 'x**2', label: 'y=x^2' }],
      },
    }));
    const recRes = await env.app.inject({
      method: 'POST',
      url: '/api/tools/recognize-question',
      headers: t1.headers,
      payload: {
        image: {
          mime: 'image/png',
          data: PNG_PAGE.toString('base64'),
        },
      },
    });
    expect(recRes.statusCode).toBe(200);
    const recBody = recRes.json();
    expect(recBody.question.figureKind).toBe('function_plot');
    expect(recBody.question.figureSvg).toContain('<svg');
    expect(recBody.question.diagramSpec).toMatchObject({ kind: 'function_plot' });

    // 3) 一键矢量重绘：POST /api/questions/:id/redraw-figure 与 /api/papers/:id/questions/:qid/redraw-figure
    // 准备一条关联错题，验证重绘同步更新 questions + paperQuestions + mistakes，且保留 figureImageKey 备份
    const dirtyMistake = await env.db.put('mistakes', {
      id: randomUUID(),
      ownerId: t1.user.id,
      questionId: poolQ1.id,
      paperQuestionId: pqs[0].id,
      title: '几何原题',
      stemLatex: poolQ1.stemLatex,
      figureImageKey: pqs[0].figureImageKey,
      figureMode: 'image',
      figureSvg: null,
      createdAt: env.at,
      updatedAt: env.at,
    });
    const REDRAWN_SVG =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 160"><circle cx="120" cy="80" r="50" fill="none" stroke="#0f172a"/></svg>';
    env.renderDiagramSpy.mockResolvedValueOnce({
      svg: REDRAWN_SVG,
      tikz: '\\begin{tikzpicture}\\draw (0,0) circle (2);\\end{tikzpicture}',
      width: 240,
      height: 160,
    });
    env.setAiHandler(() => ({
      spec: {
        kind: 'geometry',
        points: [{ id: 'O', op: 'coords', x: 0, y: 0 }],
        circles: [{ center: 'O', radius: 3 }],
      },
    }));

    // 越权教师调用被 403 拦截
    const forbidRedraw = await env.app.inject({
      method: 'POST',
      url: `/api/questions/${poolQ1.id}/redraw-figure`,
      headers: t2.headers,
      payload: {},
    });
    expect(forbidRedraw.statusCode).toBe(403);

    const redrawPoolRes = await env.app.inject({
      method: 'POST',
      url: `/api/questions/${poolQ1.id}/redraw-figure`,
      headers: t1.headers,
      payload: { figureKind: 'geometry', instructions: '补充圆心 O 标注' },
    });
    expect(redrawPoolRes.statusCode).toBe(200);
    const redrawnQ = redrawPoolRes.json();
    expect(redrawnQ.figureMode).toBe('svg');
    expect(redrawnQ.figureSvg).toContain('<circle');
    expect(redrawnQ.figureImageKey).toBe(pqs[0].figureImageKey);

    expect((await env.db.get('paperQuestions', pqs[0].id))?.figureSvg).toContain('<circle');
    expect((await env.db.get('mistakes', dirtyMistake.id))?.figureMode).toBe('svg');
    expect((await env.db.get('mistakes', dirtyMistake.id))?.figureSvg).toContain('<circle');

    // 试卷入口重绘同样可用
    const REDRAWN_SVG_2 =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 160"><rect x="10" y="10" width="80" height="60" fill="none" stroke="#0f172a"/></svg>';
    env.renderDiagramSpy.mockResolvedValueOnce({
      svg: REDRAWN_SVG_2,
      tikz: '\\begin{tikzpicture}\\draw (0,0) rectangle (2,1);\\end{tikzpicture}',
      width: 240,
      height: 160,
    });
    const redrawPqRes = await env.app.inject({
      method: 'POST',
      url: `/api/papers/${paper.id}/questions/${pqs[0].id}/redraw-figure`,
      headers: t1.headers,
      payload: {},
    });
    expect(redrawPqRes.statusCode).toBe(200);
    expect(redrawPqRes.json().figureSvg).toContain('<rect');
    expect((await env.db.get('questions', poolQ1.id))?.figureSvg).toContain('<rect');
  });

  it('auto-pools free grading into candidate questions & draft paper, reuses across submissions, and losslessly rebinds pure answer sheet incomplete placeholders on linkPaper', async () => {
    const env = await setupEnv();
    const t1 = await env.createUser('pr3_free_t1', 'teacher');

    // A) 带完整题干的自由直批：自动创建 candidate 题池题（不把手写脏图塞进 questions.figureImageKey）+ 批次草稿卷
    env.setAiHandler(() => ({
      answer_sheet_without_stems: false,
      results: [
        {
          question_no: '12',
          page: 1,
          verdict: 'wrong',
          score: 0,
          max_score: 5,
          comment: '符号写反',
          wrong_excerpt_latex: '计算 $(-2)^3$ 的值为（  ）',
          student_answer_latex: '$8$',
          analysis_latex: '$(-2)^3 = -8$。',
          figure_bbox: [100, 100, 400, 300],
          answer_regions: [{ page: 1, bbox: [120, 320, 620, 480], kind: 'work' }],
        },
      ],
    }));

    const batch = await env.db.put('batches', {
      id: randomUUID(),
      ownerId: t1.user.id,
      title: '自由直批测验',
      createdAt: env.at,
    });
    const subKey = 'uploads/free-s1.png';
    env.storage.set(subKey, PNG_PAGE);
    const sub1 = await env.db.put('submissions', {
      id: randomUUID(),
      batchId: batch.id,
      label: '学生甲',
      sourceFiles: [{ key: subKey, mime: 'image/png', name: 's1.png', bytes: PNG_PAGE.length }],
      createdAt: env.at,
      updatedAt: env.at,
    });
    await env.workflow.run({ type: 'grade_submission', id: sub1.id });

    const batchAfter1 = (await env.db.get('batches', batch.id))!;
    expect(batchAfter1.paperId).toBeTruthy();
    const draftPaper = (await env.db.get('papers', batchAfter1.paperId!))!;
    expect(draftPaper.sourceKind).toBe('draft');
    expect(draftPaper.sourceFiles).toEqual([]);

    const [qr1] = await env.db.list('questionResults', { submissionId: sub1.id });
    expect(qr1.questionId).toBeTruthy();
    expect(qr1.paperItemId).toBeTruthy();
    expect(qr1.answerSliceKey).toMatch(/\.webp$/);
    const candQ = (await env.db.get('questions', qr1.questionId!))!;
    expect(candQ.poolStatus).toBe('candidate');
    expect(candQ.stemLatex).toContain('(-2)^3');
    // 红线：自由直批绝不把学生手写脏图塞进题池正式配图
    expect(candQ.figureImageKey).toBeNull();

    // 同批第二份答卷自动复用同一个草稿卷和 (questionId, paperItemId)
    const sub2 = await env.db.put('submissions', {
      id: randomUUID(),
      batchId: batch.id,
      label: '学生乙',
      sourceFiles: [{ key: subKey, mime: 'image/png', name: 's2.png', bytes: PNG_PAGE.length }],
      createdAt: env.at,
      updatedAt: env.at,
    });
    await env.workflow.run({ type: 'grade_submission', id: sub2.id });
    const [qr2] = await env.db.list('questionResults', { submissionId: sub2.id });
    expect((await env.db.get('batches', batch.id))?.paperId).toBe(draftPaper.id);
    expect(qr2.questionId).toBe(qr1.questionId);
    expect(qr2.paperItemId).toBe(qr1.paperItemId);

    // B) 纯答题卡自由直批 -> 生成 incomplete 占位题 -> linkPaper 无损改绑到正式卷并回收旧占位题与草稿卷
    env.setAiHandler(() => ({
      answer_sheet_without_stems: true,
      results: [
        {
          question_no: '1',
          page: 1,
          verdict: 'wrong',
          score: 0,
          max_score: 4,
          comment: '选错',
          wrong_excerpt_latex: '',
          student_answer_latex: 'B',
          selected_option: 'B',
          answer_regions: [{ page: 1, bbox: [100, 120, 420, 260], kind: 'work' }],
        },
      ],
    }));

    const sheetBatch = await env.db.put('batches', {
      id: randomUUID(),
      ownerId: t1.user.id,
      title: '纯答题卡批次',
      createdAt: env.at,
    });
    const sheetSub = await env.db.put('submissions', {
      id: randomUUID(),
      batchId: sheetBatch.id,
      label: '学生丙',
      sourceFiles: [{ key: subKey, mime: 'image/png', name: 'sheet.png', bytes: PNG_PAGE.length }],
      createdAt: env.at,
      updatedAt: env.at,
    });
    await env.workflow.run({ type: 'grade_submission', id: sheetSub.id });

    const sheetBatchAfter = (await env.db.get('batches', sheetBatch.id))!;
    const oldAutoDraftId = sheetBatchAfter.paperId!;
    expect(oldAutoDraftId).toBeTruthy();
    const [sheetQrBefore] = await env.db.list('questionResults', { submissionId: sheetSub.id });
    const incompleteQId = sheetQrBefore.questionId!;
    expect((await env.db.get('questions', incompleteQId))?.poolStatus).toBe('incomplete');
    const [sheetMistakeBefore] = await env.db.list('mistakes', {
      ownerId: t1.user.id,
      questionId: incompleteQId,
    });
    expect(sheetMistakeBefore).toBeTruthy();

    // 创建正式标准卷并关联
    const formalQ = await env.db.put('questions', {
      id: randomUUID(),
      ownerId: t1.user.id,
      subject: '数学',
      kind: 'choice',
      stemLatex: '正式原卷第 1 题：下列各数中最小的是（  ）',
      answerLatex: 'A',
      analysisLatex: '正式解析：$-3 < -1 < 0 < 2$。',
      poolStatus: 'verified',
      createdAt: env.at,
      updatedAt: env.at,
    });
    const formalPaper = await env.db.put('papers', {
      id: randomUUID(),
      ownerId: t1.user.id,
      title: '正式标准卷',
      subject: '数学',
      sourceKind: 'library',
      sourceFiles: [{ key: subKey, mime: 'image/png', name: 'formal.png', bytes: PNG_PAGE.length }],
      status: 'done',
      createdAt: env.at,
      updatedAt: env.at,
    });
    const formalItem = await env.db.put('paperItems', {
      id: randomUUID(),
      paperId: formalPaper.id,
      questionId: formalQ.id,
      ownerId: t1.user.id,
      no: '1',
      orderIndex: 0,
      maxScore: 4,
      createdAt: env.at,
      updatedAt: env.at,
    });
    await env.db.put('paperQuestions', {
      id: randomUUID(),
      paperId: formalPaper.id,
      ownerId: t1.user.id,
      questionId: formalQ.id,
      orderIndex: 0,
      no: '1',
      kind: 'choice',
      stemLatex: formalQ.stemLatex,
      answerLatex: 'A',
      analysisLatex: formalQ.analysisLatex,
      maxScore: 4,
      createdAt: env.at,
      updatedAt: env.at,
    });

    const linkRes = await env.app.inject({
      method: 'POST',
      url: `/api/batches/${sheetBatch.id}/link-paper`,
      headers: t1.headers,
      payload: { paperId: formalPaper.id },
    });
    expect(linkRes.statusCode).toBe(200);

    // 结果与错题无损改绑到正式题池 questionId，旧 auto-draft 与 incomplete 占位题被自动回收
    const sheetQrAfter = (await env.db.get('questionResults', sheetQrBefore.id))!;
    expect(sheetQrAfter.questionId).toBe(formalQ.id);
    expect(sheetQrAfter.paperItemId).toBe(formalItem.id);
    const sheetMistakeAfter = (await env.db.get('mistakes', sheetMistakeBefore.id))!;
    expect(sheetMistakeAfter.questionId).toBe(formalQ.id);
    expect(sheetMistakeAfter.stemLatex).toContain('正式原卷第 1 题');
    expect(await env.db.get('papers', oldAutoDraftId)).toBeUndefined();
    expect(await env.db.get('questions', incompleteQId)).toBeUndefined();
  });

  it('enforces 0-disk slice policy for full-score correct questions, serves dynamic & stored WebP slices with strict multi-role auth, and supports recrop-slice', async () => {
    const env = await setupEnv();
    const teacher = await env.createUser('pr3_slice_t1', 'teacher');
    const otherTeacher = await env.createUser('pr3_slice_t2', 'teacher');
    const student = await env.createUser('pr3_slice_s1', 'student');
    const otherStudent = await env.createUser('pr3_slice_s2', 'student');

    // 创建结构化复合试卷（1 题满分，2 题失分带 2D 区域和 partResults）
    const q1 = await env.db.put('questions', {
      id: randomUUID(),
      ownerId: teacher.user.id,
      subject: '数学',
      kind: 'choice',
      stemLatex: '第 1 题选择题',
      answerLatex: 'A',
      analysisLatex: '选 A',
      optionLayout: 'in_stem_figure',
      poolStatus: 'verified',
      createdAt: env.at,
      updatedAt: env.at,
    });
    const q2 = await env.db.put('questions', {
      id: randomUUID(),
      ownerId: teacher.user.id,
      subject: '数学',
      kind: 'written',
      stemLatex: '已知 $\\triangle ABC$ 中，$AB=AC$。',
      answerLatex: '(1) 略；(2) $60^\\circ$',
      analysisLatex: '完整解析',
      parts: [
        {
          id: 'part-1',
          partNo: '1',
          stemLatex: '求证：$\\angle B = \\angle C$；',
          answerLatex: '等边对等角',
          analysisLatex: '因为 $AB=AC$，所以 $\\angle B = \\angle C$。',
          maxScore: 4,
          rubric: [{ id: 'p1-1', step: '由等腰性质证角相等', points: 4, rule: '' }],
        },
        {
          id: 'part-2',
          partNo: '2',
          stemLatex: '若 $\\angle A = 60^\\circ$，求 $\\angle B$。',
          answerLatex: '$60^\\circ$',
          analysisLatex: '$\\angle B = (180^\\circ - 60^\\circ)/2 = 60^\\circ$。',
          maxScore: 6,
          rubric: [{ id: 'p2-1', step: '求角度', points: 6, rule: '' }],
        },
      ],
      poolStatus: 'verified',
      createdAt: env.at,
      updatedAt: env.at,
    });

    const paper = await env.db.put('papers', {
      id: randomUUID(),
      ownerId: teacher.user.id,
      title: '复合题标准卷',
      subject: '数学',
      sourceKind: 'library',
      sourceFiles: [],
      status: 'done',
      createdAt: env.at,
      updatedAt: env.at,
    });
    await env.db.put('paperItems', {
      id: randomUUID(),
      paperId: paper.id,
      questionId: q1.id,
      ownerId: teacher.user.id,
      no: '1',
      orderIndex: 0,
      maxScore: 4,
      createdAt: env.at,
      updatedAt: env.at,
    });
    await env.db.put('paperItems', {
      id: randomUUID(),
      paperId: paper.id,
      questionId: q2.id,
      ownerId: teacher.user.id,
      no: '2',
      orderIndex: 1,
      maxScore: 10,
      createdAt: env.at,
      updatedAt: env.at,
    });
    await env.db.put('paperQuestions', {
      id: randomUUID(),
      paperId: paper.id,
      ownerId: teacher.user.id,
      questionId: q1.id,
      orderIndex: 0,
      no: '1',
      kind: 'choice',
      stemLatex: q1.stemLatex,
      answerLatex: 'A',
      analysisLatex: '选 A',
      optionLayout: 'in_stem_figure',
      maxScore: 4,
      createdAt: env.at,
      updatedAt: env.at,
    });
    await env.db.put('paperQuestions', {
      id: randomUUID(),
      paperId: paper.id,
      ownerId: teacher.user.id,
      questionId: q2.id,
      orderIndex: 1,
      no: '2',
      kind: 'written',
      stemLatex: q2.stemLatex,
      answerLatex: q2.answerLatex,
      analysisLatex: q2.analysisLatex,
      parts: q2.parts,
      maxScore: 10,
      createdAt: env.at,
      updatedAt: env.at,
    });

    env.setAiHandler(() => ({
      results: [
        {
          question_no: '1',
          page: 1,
          verdict: 'correct',
          score: 4,
          max_score: 4,
          comment: '完全正确',
          selected_option: 'A',
          student_answer_latex: 'A',
          answer_regions: [{ page: 1, bbox: [100, 120, 500, 260], kind: 'work' }],
        },
        {
          question_no: '2',
          page: 1,
          verdict: 'partial',
          score: 4,
          max_score: 10,
          comment: '第(2)问计算错误',
          student_answer_latex: '(1) 略；(2) $50^\\circ$',
          answer_regions: [
            { page: 1, bbox: [120, 200, 620, 420], kind: 'annotated_figure' },
            { page: 1, bbox: [120, 520, 760, 820], kind: 'work' },
          ],
          part_results: [
            {
              part_no: '1',
              verdict: 'correct',
              score: 4,
              max_score: 4,
              comment: '证明完整',
              step_scores: [{ stepId: 'p1-1', step: '由等腰性质证角相等', score: 4, maxScore: 4, note: '正确' }],
            },
            {
              part_no: '2',
              verdict: 'wrong',
              score: 0,
              max_score: 6,
              comment: '算成 50 度',
              step_scores: [{ stepId: 'p2-1', step: '求角度', score: 0, maxScore: 6, note: '计算错误' }],
            },
          ],
        },
      ],
    }));

    const cls = await env.db.put('classes', {
      id: randomUUID(),
      ownerId: teacher.user.id,
      name: '初二(1)班',
      code: '100001',
      createdAt: env.at,
    });
    const batch = await env.db.put('batches', {
      id: randomUUID(),
      ownerId: teacher.user.id,
      paperId: paper.id,
      classId: cls.id,
      title: '切片鉴权测试批',
      published: false,
      showAnswers: false,
      createdAt: env.at,
    });
    const assignment = await env.db.put('assignments', {
      id: randomUUID(),
      ownerId: teacher.user.id,
      classId: cls.id,
      batchId: batch.id,
      title: '切片在线作业',
      createdAt: env.at,
      updatedAt: env.at,
    });
    const subKey = 'uploads/slice-sub.png';
    env.storage.set(subKey, PNG_PAGE);
    const sub = await env.db.put('submissions', {
      id: randomUUID(),
      batchId: batch.id,
      studentId: student.user.id,
      label: '学生一号',
      sourceFiles: [{ key: subKey, mime: 'image/png', name: 'sub.png', bytes: PNG_PAGE.length }],
      createdAt: env.at,
      updatedAt: env.at,
    });
    const asgSub = await env.db.put('assignmentSubmissions', {
      id: randomUUID(),
      assignmentId: assignment.id,
      studentId: student.user.id,
      submissionId: sub.id,
      state: 'grading',
      submittedAt: env.at,
      updatedAt: env.at,
    });

    await env.workflow.run({ type: 'grade_submission', id: sub.id });

    const results = (await env.db.list('questionResults', { submissionId: sub.id })).sort(
      (a, b) => a.orderIndex - b.orderIndex,
    );
    expect(results).toHaveLength(2);
    const [correctRes, partialRes] = results;

    // 满分正确且状态 ok -> 0 磁盘开销（不落盘 answerSliceKey），但保存了 selectedOption 与 answerRegions
    expect(correctRes.answerSliceKey).toBeNull();
    expect(correctRes.selectedOption).toBe('A');
    expect(correctRes.answerRegions).toHaveLength(1);

    // 失分题 -> 自动生成轻量 WebP 切片落盘，且完整保存 partResults 与 answerRegions
    expect(partialRes.answerSliceKey).toMatch(/^submissions\/.*\/slices\/2-.*\.webp$/);
    expect(env.storage.has(partialRes.answerSliceKey!)).toBe(true);
    expect(partialRes.partResults).toHaveLength(2);
    expect(partialRes.partResults?.[1]).toMatchObject({ partNo: '2', verdict: 'wrong', score: 0 });

    // 1) 教师读取满分题切片（动态实时裁切）与失分题切片（预存读取）均返回合法 WebP
    const dynSliceRes = await env.app.inject({
      method: 'GET',
      url: `/api/results/${correctRes.id}/slice`,
      headers: teacher.headers,
    });
    expect(dynSliceRes.statusCode).toBe(200);
    expect(dynSliceRes.headers['content-type']).toContain('image/webp');
    expect(dynSliceRes.rawPayload.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(dynSliceRes.rawPayload.subarray(8, 12).toString('ascii')).toBe('WEBP');

    const storedSliceRes = await env.app.inject({
      method: 'GET',
      url: `/api/results/${partialRes.id}/slice`,
      headers: teacher.headers,
    });
    expect(storedSliceRes.statusCode).toBe(200);
    expect(storedSliceRes.headers['content-type']).toContain('image/webp');

    const region0Res = await env.app.inject({
      method: 'GET',
      url: `/api/results/${partialRes.id}/slice?region=0`,
      headers: teacher.headers,
    });
    expect(region0Res.statusCode).toBe(200);
    expect(region0Res.headers['content-type']).toContain('image/webp');

    // 2) 多角色严格防越权鉴权
    // 其他教师 -> 403
    expect(
      (
        await env.app.inject({
          method: 'GET',
          url: `/api/results/${partialRes.id}/slice`,
          headers: otherTeacher.headers,
        })
      ).statusCode,
    ).toBe(403);

    // 学生：批次未发布 -> 403
    expect(
      (
        await env.app.inject({
          method: 'GET',
          url: `/api/results/${partialRes.id}/slice`,
          headers: student.headers,
        })
      ).statusCode,
    ).toBe(403);

    // 批次已发布但作业尚未发还（state='graded' != 'returned'） -> 仍 403
    await env.db.put('batches', { ...(await env.db.get('batches', batch.id))!, published: true });
    expect(
      (
        await env.app.inject({
          method: 'GET',
          url: `/api/results/${partialRes.id}/slice`,
          headers: student.headers,
        })
      ).statusCode,
    ).toBe(403);

    // 作业已发还（state='returned'）且批次已发布：本人 200，他人 403
    await env.db.put('assignmentSubmissions', {
      ...(await env.db.get('assignmentSubmissions', asgSub.id))!,
      state: 'returned',
    });
    expect(
      (
        await env.app.inject({
          method: 'GET',
          url: `/api/results/${partialRes.id}/slice`,
          headers: student.headers,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await env.app.inject({
          method: 'GET',
          url: `/api/results/${partialRes.id}/slice`,
          headers: otherStudent.headers,
        })
      ).statusCode,
    ).toBe(403);

    // 撤回发布后立即重新 403
    await env.db.put('batches', { ...(await env.db.get('batches', batch.id))!, published: false });
    expect(
      (
        await env.app.inject({
          method: 'GET',
          url: `/api/results/${partialRes.id}/slice`,
          headers: student.headers,
        })
      ).statusCode,
    ).toBe(403);

    // 3) POST /api/results/:resultId/recrop-slice 更新坐标、生成新切片并清理旧切片
    const oldSliceKey = partialRes.answerSliceKey!;
    const recropRes = await env.app.inject({
      method: 'POST',
      url: `/api/results/${partialRes.id}/recrop-slice`,
      headers: teacher.headers,
      payload: {
        page: 1,
        bbox: [80, 180, 720, 660],
      },
    });
    expect(recropRes.statusCode).toBe(200);
    const recropped = recropRes.json();
    expect(recropped.answerSliceKey).toBeTruthy();
    expect(recropped.answerSliceKey).not.toBe(oldSliceKey);
    expect(env.storage.has(oldSliceKey)).toBe(false);
    expect(env.storage.has(recropped.answerSliceKey)).toBe(true);
    expect(recropped.answerRegions).toEqual([{ page: 1, bbox: [80, 180, 720, 660], kind: 'work' }]);
  });

  it('deduplicates cross-exam mistakes by (ownerId, questionId), resets mastered, rolls back on correct override, enriches teacher/student views with anti-leakage, and upgrades worksheet export', async () => {
    const env = await setupEnv();
    const teacher = await env.createUser('pr3_dedup_t1', 'teacher');
    const student = await env.createUser('pr3_dedup_s1', 'student');

    // 1) 创建包含复合题 parts[]、in_stem_figure 选择题与干净 SVG 配图的题池题目 + 班级
    const compositeQ = await env.db.put('questions', {
      id: randomUUID(),
      ownerId: teacher.user.id,
      subject: '数学',
      kind: 'written',
      stemLatex: '已知二次函数 $y = x^2 - 2x - 3$，如图所示。',
      answerLatex: '(1) $(1,-4)$；(2) $x < -1$ 或 $x > 3$',
      analysisLatex: '配方法可得顶点 $(1,-4)$。',
      figureKind: 'function_plot',
      figureMode: 'svg',
      figureSvg: CLEAN_SVG,
      answerSource: 'official',
      parts: [
        {
          id: 'cq-p1',
          partNo: '1',
          stemLatex: '求抛物线的顶点坐标；',
          answerLatex: '$(1,-4)$',
          analysisLatex: '$y=(x-1)^2-4$，顶点为 $(1,-4)$。',
          maxScore: 4,
          rubric: [{ id: 'r1', step: '配方求顶点', points: 4, rule: '' }],
        },
        {
          id: 'cq-p2',
          partNo: '2',
          stemLatex: '直接写出 $y > 0$ 时 $x$ 的取值范围。',
          answerLatex: '$x < -1$ 或 $x > 3$',
          analysisLatex: '与 $x$ 轴交于 $(-1,0)$ 和 $(3,0)$。',
          maxScore: 4,
          rubric: [{ id: 'r2', step: '写不等式解集', points: 4, rule: '' }],
        },
      ],
      poolStatus: 'verified',
      createdAt: env.at,
      updatedAt: env.at,
    });

    const figChoiceQ = await env.db.put('questions', {
      id: randomUUID(),
      ownerId: teacher.user.id,
      subject: '数学',
      kind: 'choice',
      stemLatex: '下列四个几何图形中，既是轴对称图形又是中心对称图形的是（  ）',
      answerLatex: 'C',
      analysisLatex: '圆既是轴对称图形又是中心对称图形。',
      optionLayout: 'in_stem_figure',
      structuredOptions: [
        { key: 'A', contentLatex: '' },
        { key: 'B', contentLatex: '' },
        { key: 'C', contentLatex: '' },
        { key: 'D', contentLatex: '' },
      ],
      figureKind: 'geometry',
      figureMode: 'svg',
      figureSvg: CLEAN_SVG,
      poolStatus: 'verified',
      createdAt: env.at,
      updatedAt: env.at,
    });

    const cls = await env.db.put('classes', {
      id: randomUUID(),
      ownerId: teacher.user.id,
      name: '高一(3)班',
      code: '200002',
      createdAt: env.at,
    });
    await env.db.put('memberships', {
      id: randomUUID(),
      classId: cls.id,
      studentId: student.user.id,
      joinedAt: env.at,
    });

    async function makePaperWithTwoQuestions(title: string) {
      const p = await env.db.put('papers', {
        id: randomUUID(),
        ownerId: teacher.user.id,
        title,
        subject: '数学',
        sourceKind: 'library',
        sourceFiles: [],
        status: 'done',
        createdAt: env.at,
        updatedAt: env.at,
      });
      await env.db.put('paperItems', {
        id: randomUUID(),
        paperId: p.id,
        questionId: compositeQ.id,
        ownerId: teacher.user.id,
        no: '1',
        orderIndex: 0,
        maxScore: 8,
        createdAt: env.at,
        updatedAt: env.at,
      });
      await env.db.put('paperItems', {
        id: randomUUID(),
        paperId: p.id,
        questionId: figChoiceQ.id,
        ownerId: teacher.user.id,
        no: '2',
        orderIndex: 1,
        maxScore: 4,
        createdAt: env.at,
        updatedAt: env.at,
      });
      await env.db.put('paperQuestions', {
        id: randomUUID(),
        paperId: p.id,
        ownerId: teacher.user.id,
        questionId: compositeQ.id,
        orderIndex: 0,
        no: '1',
        kind: 'written',
        stemLatex: compositeQ.stemLatex,
        answerLatex: compositeQ.answerLatex,
        analysisLatex: compositeQ.analysisLatex,
        parts: compositeQ.parts,
        figureKind: 'function_plot',
        figureMode: 'svg',
        figureSvg: CLEAN_SVG,
        maxScore: 8,
        createdAt: env.at,
        updatedAt: env.at,
      });
      await env.db.put('paperQuestions', {
        id: randomUUID(),
        paperId: p.id,
        ownerId: teacher.user.id,
        questionId: figChoiceQ.id,
        orderIndex: 1,
        no: '2',
        kind: 'choice',
        stemLatex: figChoiceQ.stemLatex,
        answerLatex: 'C',
        analysisLatex: figChoiceQ.analysisLatex,
        optionLayout: 'in_stem_figure',
        structuredOptions: figChoiceQ.structuredOptions,
        figureKind: 'geometry',
        figureMode: 'svg',
        figureSvg: CLEAN_SVG,
        maxScore: 4,
        createdAt: env.at,
        updatedAt: env.at,
      });
      return p;
    }

    const paper1 = await makePaperWithTwoQuestions('第一次月考');
    const paper2 = await makePaperWithTwoQuestions('第二次周测');
    const subKey = 'uploads/dedup-sub.png';
    env.storage.set(subKey, PNG_PAGE);

    env.setAiHandler(() => ({
      results: [
        {
          question_no: '1',
          page: 1,
          verdict: 'partial',
          score: 2,
          max_score: 8,
          comment: '顶点符号错误',
          student_answer_latex: '(-1, -4)',
          answer_regions: [{ page: 1, bbox: [100, 120, 620, 360], kind: 'work' }],
          part_results: [
            {
              part_no: '1',
              verdict: 'partial',
              score: 2,
              max_score: 4,
              comment: '横坐标符号反了',
              step_scores: [{ stepId: 'r1', step: '配方求顶点', score: 2, maxScore: 4, note: '符号错' }],
            },
            {
              part_no: '2',
              verdict: 'wrong',
              score: 0,
              max_score: 4,
              comment: '未作答',
              step_scores: [{ stepId: 'r2', step: '写不等式解集', score: 0, maxScore: 4, note: '空白' }],
            },
          ],
        },
        {
          question_no: '2',
          page: 1,
          verdict: 'wrong',
          score: 0,
          max_score: 4,
          comment: '错选 B',
          selected_option: 'B',
          student_answer_latex: 'B',
          answer_regions: [{ page: 1, bbox: [100, 420, 520, 560], kind: 'work' }],
        },
      ],
    }));

    // 第一次考试：showAnswers = false（验证学生防泄题红线）
    const batch1 = await env.db.put('batches', {
      id: randomUUID(),
      ownerId: teacher.user.id,
      paperId: paper1.id,
      classId: cls.id,
      title: '第一次月考批改',
      published: false,
      showAnswers: false,
      createdAt: env.at,
    });
    const asg1 = await env.db.put('assignments', {
      id: randomUUID(),
      ownerId: teacher.user.id,
      classId: cls.id,
      batchId: batch1.id,
      title: '第一次月考作业',
      createdAt: env.at,
      updatedAt: env.at,
    });
    const sub1 = await env.db.put('submissions', {
      id: randomUUID(),
      batchId: batch1.id,
      studentId: student.user.id,
      label: '张三',
      sourceFiles: [{ key: subKey, mime: 'image/png', name: 'e1.png', bytes: PNG_PAGE.length }],
      createdAt: env.at,
      updatedAt: env.at,
    });
    await env.db.put('assignmentSubmissions', {
      id: randomUUID(),
      assignmentId: asg1.id,
      studentId: student.user.id,
      submissionId: sub1.id,
      state: 'grading',
      submittedAt: env.at,
      updatedAt: env.at,
    });
    await env.workflow.run({ type: 'grade_submission', id: sub1.id });
    const [qr1Exam1] = (await env.db.list('questionResults', { submissionId: sub1.id })).sort(
      (a, b) => a.orderIndex - b.orderIndex,
    );

    // 教师发还第一次作业 -> 同步学生侧错题（受 showAnswers=false 保护，不写入 analysisLatex）
    const return1 = await env.app.inject({
      method: 'POST',
      url: `/api/assignments/${asg1.id}/return`,
      headers: teacher.headers,
      payload: {},
    });
    expect(return1.statusCode).toBe(200);

    // 先将教师侧与学生侧该题错题标为 mastered=true，验证第二次再错会自动重置 mastered=false
    const teacherMistakeBefore2 = (
      await env.db.list('mistakes', { ownerId: teacher.user.id, questionId: compositeQ.id })
    )[0];
    expect(teacherMistakeBefore2.attemptCount).toBe(1);
    await env.db.put('mistakes', { ...teacherMistakeBefore2, mastered: true });

    const studentMistakeBefore2 = (
      await env.db.list('mistakes', { ownerId: student.user.id, questionId: compositeQ.id })
    )[0];
    expect(studentMistakeBefore2.attemptCount).toBe(1);
    expect(studentMistakeBefore2.analysisLatex).toBe('');
    await env.db.put('mistakes', { ...studentMistakeBefore2, mastered: true });

    // 第二次考试：同一学生再次做错同一道 compositeQ
    const batch2 = await env.db.put('batches', {
      id: randomUUID(),
      ownerId: teacher.user.id,
      paperId: paper2.id,
      classId: cls.id,
      title: '第二次周测批改',
      published: false,
      showAnswers: false,
      createdAt: env.at,
    });
    const asg2 = await env.db.put('assignments', {
      id: randomUUID(),
      ownerId: teacher.user.id,
      classId: cls.id,
      batchId: batch2.id,
      title: '第二次周测作业',
      createdAt: env.at,
      updatedAt: env.at,
    });
    const sub2 = await env.db.put('submissions', {
      id: randomUUID(),
      batchId: batch2.id,
      studentId: student.user.id,
      label: '张三',
      sourceFiles: [{ key: subKey, mime: 'image/png', name: 'e2.png', bytes: PNG_PAGE.length }],
      createdAt: env.at,
      updatedAt: env.at,
    });
    await env.db.put('assignmentSubmissions', {
      id: randomUUID(),
      assignmentId: asg2.id,
      studentId: student.user.id,
      submissionId: sub2.id,
      state: 'grading',
      submittedAt: env.at,
      updatedAt: env.at,
    });
    await env.workflow.run({ type: 'grade_submission', id: sub2.id });
    const [qr1Exam2] = (await env.db.list('questionResults', { submissionId: sub2.id })).sort(
      (a, b) => a.orderIndex - b.orderIndex,
    );

    const return2 = await env.app.inject({
      method: 'POST',
      url: `/api/assignments/${asg2.id}/return`,
      headers: teacher.headers,
      payload: {},
    });
    expect(return2.statusCode).toBe(200);

    // 验证教师侧与学生侧按 (ownerId, questionId) 严格去冗余归并：均只有 1 条记录，attemptCount=2，mastered 重置为 false
    const teacherQ1Mistakes = await env.db.list('mistakes', {
      ownerId: teacher.user.id,
      questionId: compositeQ.id,
    });
    expect(teacherQ1Mistakes).toHaveLength(1);
    expect(teacherQ1Mistakes[0].attemptCount).toBe(2);
    expect(teacherQ1Mistakes[0].historyResultIds).toEqual([qr1Exam1.id, qr1Exam2.id]);
    expect(teacherQ1Mistakes[0].mastered).toBe(false);
    expect(teacherQ1Mistakes[0].questionResultId).toBe(qr1Exam2.id);

    const studentQ1Mistakes = await env.db.list('mistakes', {
      ownerId: student.user.id,
      questionId: compositeQ.id,
    });
    expect(studentQ1Mistakes).toHaveLength(1);
    expect(studentQ1Mistakes[0].attemptCount).toBe(2);
    expect(studentQ1Mistakes[0].historyResultIds).toEqual([qr1Exam1.id, qr1Exam2.id]);
    expect(studentQ1Mistakes[0].mastered).toBe(false);
    expect(studentQ1Mistakes[0].analysisLatex).toBe('');

    // 2) 验证所有错题与作业视图均增量附带权威 parts / optionLayout / figureKind / answerSliceUrl，且学生侧防泄题
    const teacherListRes = await env.app.inject({
      method: 'GET',
      url: '/api/mistakes',
      headers: teacher.headers,
    });
    expect(teacherListRes.statusCode).toBe(200);
    const tListBody = teacherListRes.json();
    const tListArr = Array.isArray(tListBody) ? tListBody : tListBody.items;
    const tListItem = tListArr.find((m: { questionId?: string }) => m.questionId === compositeQ.id);
    expect(tListItem).toBeTruthy();
    expect(tListItem.parts).toHaveLength(2);
    expect(tListItem.figureKind).toBe('function_plot');
    expect(tListItem.answerSource).toBe('official');
    expect(tListItem.answerSliceUrl).toContain(`/api/results/${qr1Exam2.id}/slice`);

    const teacherDetailRes = await env.app.inject({
      method: 'GET',
      url: `/api/mistakes/${teacherQ1Mistakes[0].id}`,
      headers: teacher.headers,
    });
    expect(teacherDetailRes.statusCode).toBe(200);
    expect(teacherDetailRes.json().parts).toHaveLength(2);
    expect(teacherDetailRes.json().answerSliceUrl).toContain(`/api/results/${qr1Exam2.id}/slice`);

    const classStudentRes = await env.app.inject({
      method: 'GET',
      url: `/api/classes/${cls.id}/students/${student.user.id}/mistakes`,
      headers: teacher.headers,
    });
    expect(classStudentRes.statusCode).toBe(200);
    const clsItem = classStudentRes
      .json()
      .items.find((m: { questionId?: string }) => m.questionId === compositeQ.id);
    expect(clsItem).toBeTruthy();
    expect(clsItem.parts).toHaveLength(2);
    expect(clsItem.answerSliceUrl).toContain('/api/results/');

    const stuMistakesRes = await env.app.inject({
      method: 'GET',
      url: '/api/student/mistakes',
      headers: student.headers,
    });
    expect(stuMistakesRes.statusCode).toBe(200);
    const sBody = stuMistakesRes.json();
    const sArr = Array.isArray(sBody) ? sBody : sBody.items;
    const sItem = sArr.find((m: { questionId?: string }) => m.questionId === compositeQ.id);
    expect(sItem).toBeTruthy();
    expect(sItem.attemptCount).toBe(2);
    expect(sItem.answerSliceUrl).toContain(`/api/results/${qr1Exam2.id}/slice`);
    expect(sItem.parts).toHaveLength(2);
    // 防泄题：showAnswers=false 时，学生端 parts 内的答案、解析、评分细则必须被剥离！
    expect(sItem.parts[0].answerLatex).toBe('');
    expect(sItem.parts[0].analysisLatex).toBe('');
    expect(sItem.parts[0].rubric).toEqual([]);

    const stuAsgRes = await env.app.inject({
      method: 'GET',
      url: `/api/student/assignments/${asg1.id}`,
      headers: student.headers,
    });
    expect(stuAsgRes.statusCode).toBe(200);
    const stuFeedbackQ1 = stuAsgRes
      .json()
      .feedback.results.find((r: { questionNo: string }) => r.questionNo === '1');
    expect(stuFeedbackQ1.answerSliceUrl).toContain(`/api/results/${qr1Exam1.id}/slice`);
    expect(stuFeedbackQ1.parts).toHaveLength(2);
    expect(stuFeedbackQ1.parts[0].answerLatex).toBe('');

    // 3) 老师将第二次考试该题改判为 correct -> 从 historyResultIds 移除，attemptCount 回退为 1 并回指第一次错解
    const overrideRes = await env.app.inject({
      method: 'PATCH',
      url: `/api/results/${qr1Exam2.id}`,
      headers: teacher.headers,
      payload: { verdict: 'correct', score: 8 },
    });
    expect(overrideRes.statusCode).toBe(200);
    const afterRollback = (
      await env.db.list('mistakes', { ownerId: teacher.user.id, questionId: compositeQ.id })
    )[0];
    expect(afterRollback).toBeTruthy();
    expect(afterRollback.attemptCount).toBe(1);
    expect(afterRollback.historyResultIds).toEqual([qr1Exam1.id]);
    expect(afterRollback.questionResultId).toBe(qr1Exam1.id);

    // 4) 一人一卷错题巩固包导出：渲染复合题 parts[]、in_stem_figure 不输出空 A/B/C/D 壳、优先内嵌干净矢量 SVG
    const exportRes = await env.app.inject({
      method: 'GET',
      url: `/api/batches/${batch1.id}/export-mistakes.zip`,
      headers: teacher.headers,
    });
    expect(exportRes.statusCode).toBe(200);
    const entries = readZipEntries(exportRes.rawPayload);
    const htmlKey = Object.keys(entries).find((k) => k.endsWith('.html'))!;
    const mdKey = Object.keys(entries).find((k) => k.endsWith('.md'))!;
    expect(htmlKey).toBeTruthy();
    expect(mdKey).toBeTruthy();
    const html = entries[htmlKey].toString('utf8');
    const md = entries[mdKey].toString('utf8');

    // 复合题各小问与分值渲染完整
    expect(html).toContain('求抛物线的顶点坐标');
    expect(html).toContain('4 分');
    expect(md).toContain('(1)');
    expect(md).toContain('(2)');
    // 优先内嵌干净矢量 SVG
    expect(html).toContain('<svg');
    // optionLayout='in_stem_figure' 不输出空壳 A. / B. / C. / D.
    expect(html).not.toMatch(/<li>\s*A\.\s*<\/li>/);
    expect(md).not.toContain('- A. \n');
  });
});
