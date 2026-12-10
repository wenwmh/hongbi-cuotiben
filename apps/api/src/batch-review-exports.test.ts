import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRepositories } from '@hongbi/db';
import { hashPassword, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import { LocalEvents, Workflow, now } from '@hongbi/worker';
import type { Job } from '@hongbi/worker';
import { buildApi } from './index.js';
import { sanitizeZipEntrySegment } from './exports.js';

/** 解析 level=0（STORE）ZIP 缓冲中的全部条目名称与内容，无需额外依赖 */
function readStoredZipEntries(buf: Buffer): Record<string, Buffer> {
  const entries: Record<string, Buffer> = {};
  let offset = 0;
  while (offset + 30 <= buf.length) {
    const sig = buf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const method = buf.readUInt16LE(offset + 8);
    expect(method).toBe(0);
    const compSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = buf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const dataStart = nameStart + nameLen + extraLen;
    entries[name] = Buffer.from(buf.subarray(dataStart, dataStart + compSize));
    offset = dataStart + compSize;
  }
  return entries;
}

async function createFixture() {
  const db = new MemoryRepositories();
  const at = now();
  const storage = new Map<string, Buffer>();
  const jobs: Job[] = [];
  const events = new LocalEvents();
  const py = new PyToolsClient('http://unused');
  vi.spyOn(py, 'annotate').mockImplementation(async (_input, _mime, _marks, header) =>
    Buffer.from(`%PDF-annotated:${header ?? ''}`),
  );

  const wf = new Workflow({
    db,
    py,
    events,
    storage: {
      get: async (key) => {
        const hit = storage.get(key);
        if (!hit) throw new Error(`missing storage key: ${key}`);
        return hit;
      },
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

  const enqueue = vi.fn(async (job: Job) => {
    jobs.push(job);
  });

  const app = await buildApi({
    workflow: wf,
    dispatcher: { enqueue },
    box: new SecretBox('bb'.repeat(32)),
    origin: 'https://hongbi.test',
  });

  const pass = randomUUID();
  await db.put('users', {
    id: 'teacher-a',
    username: 'teacher_a',
    role: 'teacher',
    passwordHash: await hashPassword(pass),
    prefs: {},
    createdAt: at,
  });

  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { origin: 'https://hongbi.test' },
    payload: { username: 'teacher_a', password: pass },
  });
  expect(login.statusCode).toBe(200);
  const headers = {
    cookie: 'hongbi_session=' + login.cookies[0].value,
    origin: 'https://hongbi.test',
  };

  const request = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, payload?: object) =>
    app.inject({ method, url: '/api' + path, headers, payload });

  return { db, app, request, headers, wf, at, storage, py };
}

describe('批次讲评富化接口、成绩表升级与学生个人错题巩固卷批量导出', () => {
  let fx: Awaited<ReturnType<typeof createFixture>>;

  beforeEach(async () => {
    fx = await createFixture();
  });

  afterEach(async () => {
    await fx.app.close();
    vi.restoreAllMocks();
  });

  it('GET /submissions/:id 附带 draftQuestion（定锚答案回填）与 mistakeId，且绑定 paperQuestion 时 draftQuestion 为 null', async () => {
    const { db, at, request, storage } = fx;

    await db.put('papers', {
      id: 'paper-1',
      ownerId: 'teacher-a',
      title: '期中试卷',
      subject: '数学',
      sourceFiles: [{ key: 'p/orig.pdf', mime: 'application/pdf', name: 'p.pdf', bytes: 10 }],
      status: 'done',
      pageCount: 1,
      createdAt: at,
      updatedAt: at,
    });
    await db.put('paperQuestions', {
      id: 'pq-1',
      paperId: 'paper-1',
      ownerId: 'teacher-a',
      orderIndex: 0,
      no: '1',
      kind: 'written',
      maxScore: 5,
      stemLatex: '求 $2+3$',
      answerLatex: '$5$',
      analysisLatex: '直接相加',
      createdAt: at,
      updatedAt: at,
    });

    await db.put('batches', {
      id: 'batch-draft',
      ownerId: 'teacher-a',
      title: '定锚自由批改批次',
      paperId: 'paper-1',
      draftStandard: {
        status: 'ready',
        sourceSubmissionId: null,
        solvingToken: null,
        solvingOwner: null,
        solvingStartedAt: null,
        generatedAt: at,
        updatedAt: at,
        error: null,
        questions: [
          {
            no: '1',
            kind: 'written',
            maxScore: 5,
            stemLatex: '草稿第1题',
            answerLatex: '草稿答案1',
            analysisLatex: '',
            rubric: [],
          },
          {
            no: '14',
            kind: 'written',
            maxScore: 8,
            stemLatex: '解方程 $x^2 - 4 = 0$',
            answerLatex: '$x_1 = 2, x_2 = -2$',
            analysisLatex: '移项开方注意正负两根',
            rubric: [
              { id: 'r-1', step: '移项得 $x^2 = 4$', points: 3, rule: '写对即可' },
              { id: 'r-2', step: '开方得两根', points: 5, rule: '漏负根扣 3 分' },
            ],
          },
        ],
      },
      createdAt: at,
    });

    storage.set('sub/s1.pdf', Buffer.from('%PDF-s1'));
    await db.put('submissions', {
      id: 'sub-1',
      batchId: 'batch-draft',
      label: '张三',
      sourceFiles: [{ key: 'sub/s1.pdf', mime: 'application/pdf', name: 'zs.pdf', bytes: 10 }],
      pageCount: 2,
      status: 'done',
      totalScore: 8,
      maxScore: 13,
      needsReviewCount: 0,
      createdAt: at,
      updatedAt: at,
    });

    await db.put('questionResults', {
      id: 'qr-1',
      submissionId: 'sub-1',
      paperQuestionId: 'pq-1',
      orderIndex: 0,
      questionNo: '1',
      page: 1,
      pages: [1],
      verdict: 'correct',
      score: 5,
      maxScore: 5,
      status: 'ok',
      studentAnswerLatex: '$5$',
      updatedAt: at,
    });
    await db.put('questionResults', {
      id: 'qr-14',
      submissionId: 'sub-1',
      paperQuestionId: null,
      orderIndex: 1,
      questionNo: '１４ ',
      page: 2,
      pages: [2],
      verdict: 'partial',
      score: 3,
      maxScore: 8,
      status: 'ok',
      studentAnswerLatex: '$x = 2$',
      wrongExcerptLatex: '解方程 $x^2 - 4 = 0$',
      errorTag: 'case_miss',
      comment: '漏掉负根',
      updatedAt: at,
    });

    await db.put('mistakes', {
      id: 'mistake-14',
      ownerId: 'teacher-a',
      questionResultId: 'qr-14',
      paperQuestionId: null,
      title: '第 14 题',
      stemLatex: '解方程 $x^2 - 4 = 0$',
      studentWrongLatex: '$x = 2$',
      analysisLatex: '漏掉负根',
      createdAt: at,
      updatedAt: at,
    });

    const res = await request('GET', '/submissions/sub-1');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.results).toHaveLength(2);

    // 第 1 题已绑定 paperQuestion -> draftQuestion 必为 null，且无错题 -> mistakeId 为 null
    expect(body.results[0].paperQuestion?.id).toBe('pq-1');
    expect(body.results[0].draftQuestion).toBeNull();
    expect(body.results[0].mistakeId).toBeNull();

    // 第 14 题无 paperQuestion -> 按 normalizeQuestionNo 匹配 draftQuestion，并附带 mistakeId
    expect(body.results[1].paperQuestion).toBeNull();
    expect(body.results[1].draftQuestion).toMatchObject({
      no: '14',
      maxScore: 8,
      answerLatex: '$x_1 = 2, x_2 = -2$',
      rubric: [
        { id: 'r-1', step: '移项得 $x^2 = 4$', points: 3, rule: '写对即可' },
        { id: 'r-2', step: '开方得两根', points: 5, rule: '漏负根扣 3 分' },
      ],
    });
    expect(body.results[1].draftQuestion.keySteps).toHaveLength(2);
    expect(body.results[1].mistakeId).toBe('mistake-14');
  });

  it('GET /batches/:id/stats 补全讲评上下文（stemLatex / referenceAnswerLatex / figureSvg / wrongCount 与 sample 详情）', async () => {
    const { db, at, request } = fx;

    await db.put('papers', {
      id: 'paper-stats',
      ownerId: 'teacher-a',
      title: '几何专项',
      subject: '数学',
      sourceFiles: [{ key: 'p/g.pdf', mime: 'application/pdf', name: 'g.pdf', bytes: 10 }],
      status: 'done',
      pageCount: 1,
      createdAt: at,
      updatedAt: at,
    });
    await db.put('paperQuestions', {
      id: 'pq-geo',
      paperId: 'paper-stats',
      ownerId: 'teacher-a',
      orderIndex: 0,
      no: '10',
      kind: 'written',
      maxScore: 10,
      stemLatex: '在 $\\triangle ABC$ 中证明 $AB = AC$',
      answerLatex: '由全等三角形判定得 $AB = AC$',
      figureSvg: '<svg viewBox="0 0 80 80"><polygon points="40,5 75,75 5,75"/></svg>',
      createdAt: at,
      updatedAt: at,
    });

    await db.put('batches', {
      id: 'batch-stats',
      ownerId: 'teacher-a',
      title: '几何讲评批次',
      paperId: 'paper-stats',
      draftStandard: {
        status: 'ready',
        sourceSubmissionId: null,
        solvingToken: null,
        solvingOwner: null,
        solvingStartedAt: null,
        generatedAt: at,
        updatedAt: at,
        error: null,
        questions: [
          {
            no: '11',
            kind: 'written',
            maxScore: 6,
            stemLatex: '',
            answerLatex: '$x = 3$',
            analysisLatex: '',
            rubric: [],
          },
        ],
      },
      createdAt: at,
    });

    await db.put('submissions', {
      id: 'sub-a',
      batchId: 'batch-stats',
      label: '张三',
      sourceFiles: [{ key: 's/a.pdf', mime: 'application/pdf', name: 'a.pdf', bytes: 10 }],
      pageCount: 2,
      status: 'done',
      totalScore: 10,
      maxScore: 16,
      needsReviewCount: 0,
      createdAt: at,
      updatedAt: at,
    });
    await db.put('submissions', {
      id: 'sub-b',
      batchId: 'batch-stats',
      label: '李四',
      sourceFiles: [{ key: 's/b.pdf', mime: 'application/pdf', name: 'b.pdf', bytes: 10 }],
      pageCount: 2,
      status: 'done',
      totalScore: 12,
      maxScore: 16,
      needsReviewCount: 1,
      createdAt: at,
      updatedAt: at,
    });

    await db.put('questionResults', {
      id: 'qr-a-10',
      submissionId: 'sub-a',
      paperQuestionId: 'pq-geo',
      orderIndex: 0,
      questionNo: '10',
      page: 2,
      pages: [2],
      anchorY: 340,
      verdict: 'partial',
      score: 6,
      maxScore: 10,
      status: 'ok',
      studentAnswerLatex: '证得两角相等',
      studentSteps: ['连接 AD', '由 SAS 得全等'],
      stepScores: [{ stepId: 's1', step: '作辅助线', score: 4, maxScore: 4, note: '' }],
      errorTag: 'strategy',
      comment: '辅助线说明不完整',
      updatedAt: at,
    });
    await db.put('questionResults', {
      id: 'qr-b-10',
      submissionId: 'sub-b',
      paperQuestionId: 'pq-geo',
      orderIndex: 0,
      questionNo: '10',
      page: 2,
      pages: [2],
      anchorY: 360,
      verdict: 'correct',
      score: 10,
      maxScore: 10,
      status: 'ok',
      studentAnswerLatex: '证明完整',
      updatedAt: at,
    });
    await db.put('questionResults', {
      id: 'qr-a-11',
      submissionId: 'sub-a',
      paperQuestionId: null,
      orderIndex: 1,
      questionNo: '11',
      page: 1,
      pages: [1],
      anchorY: 180,
      verdict: 'wrong',
      score: 4,
      maxScore: 6,
      status: 'ok',
      studentAnswerLatex: '$x = -3$',
      wrongExcerptLatex: '求解 $2x = 6$',
      errorTag: 'calculation',
      comment: '符号错',
      updatedAt: at,
    });
    await db.put('questionResults', {
      id: 'qr-b-11',
      submissionId: 'sub-b',
      paperQuestionId: null,
      orderIndex: 1,
      questionNo: '11',
      page: 1,
      pages: [1],
      anchorY: 190,
      verdict: 'review',
      score: 2,
      maxScore: 6,
      status: 'needs_review',
      studentAnswerLatex: '$x = 2$',
      updatedAt: at,
    });

    const res = await request('GET', '/batches/batch-stats/stats');
    expect(res.statusCode).toBe(200);
    const stats = res.json();
    expect(stats).toHaveLength(2);

    // 第 10 题关联 paperQuestion
    expect(stats[0]).toMatchObject({
      questionNo: '10',
      stemLatex: '在 $\\triangle ABC$ 中证明 $AB = AC$',
      referenceAnswerLatex: '由全等三角形判定得 $AB = AC$',
      figureSvg: '<svg viewBox="0 0 80 80"><polygon points="40,5 75,75 5,75"/></svg>',
      wrongCount: 1,
    });
    const sampleA10 = stats[0].samples.find((s: { resultId: string }) => s.resultId === 'qr-a-10');
    expect(sampleA10).toMatchObject({
      page: 2,
      anchorY: 340,
      errorTag: 'strategy',
      studentSteps: ['连接 AD', '由 SAS 得全等'],
      stepScores: [{ stepId: 's1', step: '作辅助线', score: 4, maxScore: 4, note: '' }],
    });

    // 第 11 题无 paperQuestion：stemLatex 回退 wrongExcerptLatex，referenceAnswerLatex 回退 draftStandard，wrongCount 计入 verdict !== 'correct'（含 review）
    expect(stats[1]).toMatchObject({
      questionNo: '11',
      stemLatex: '求解 $2x = 6$',
      referenceAnswerLatex: '$x = 3$',
      figureSvg: null,
      wrongCount: 2,
    });
  });

  it('升级 CSV（UTF-8 BOM + 动态自然排序分题列 + 得分率/失分题号/高频错因）与 ZIP（清洗可读文件名且防重名/防路径穿越）', async () => {
    const { db, at, request, storage } = fx;

    await db.put('batches', {
      id: 'batch-exp',
      ownerId: 'teacher-a',
      title: '期中导出测试',
      createdAt: at,
    });

    storage.set('k/1.pdf', Buffer.from('%PDF-1'));
    storage.set('k/2.pdf', Buffer.from('%PDF-2'));
    storage.set('k/3.pdf', Buffer.from('%PDF-3'));

    await db.put('submissions', {
      id: 'sub-1',
      batchId: 'batch-exp',
      label: '张三',
      sourceFiles: [{ key: 'k/1.pdf', mime: 'application/pdf', name: '1.pdf', bytes: 10 }],
      pageCount: 1,
      status: 'done',
      totalScore: 12,
      maxScore: 16,
      needsReviewCount: 0,
      createdAt: '2026-04-01T00:00:01.000Z',
      updatedAt: at,
    });
    await db.put('submissions', {
      id: 'sub-2',
      batchId: 'batch-exp',
      label: '../../../bad:name*?<>|',
      sourceFiles: [{ key: 'k/2.pdf', mime: 'application/pdf', name: '2.pdf', bytes: 10 }],
      pageCount: 1,
      status: 'done',
      totalScore: 16,
      maxScore: 16,
      needsReviewCount: 0,
      createdAt: '2026-04-01T00:00:02.000Z',
      updatedAt: at,
    });
    await db.put('submissions', {
      id: 'sub-3',
      batchId: 'batch-exp',
      label: '张三',
      sourceFiles: [{ key: 'k/3.pdf', mime: 'application/pdf', name: '3.pdf', bytes: 10 }],
      pageCount: 1,
      status: 'done',
      totalScore: 6,
      maxScore: 16,
      needsReviewCount: 1,
      createdAt: '2026-04-01T00:00:03.000Z',
      updatedAt: at,
    });

    // 刻意乱序插入 10、2、1 题号验证自然排序
    for (const [subId, scores] of [
      ['sub-1', [3, 5, 4]],
      ['sub-2', [3, 5, 8]],
      ['sub-3', [0, 2, 4]],
    ] as const) {
      await db.put('questionResults', {
        id: `${subId}-q10`,
        submissionId: subId,
        orderIndex: 2,
        questionNo: '10',
        page: 1,
        pages: [1],
        verdict: scores[2] === 8 ? 'correct' : 'partial',
        score: scores[2],
        maxScore: 8,
        status: 'ok',
        errorTag: scores[2] === 8 ? null : 'calculation',
        updatedAt: at,
      });
      await db.put('questionResults', {
        id: `${subId}-q2`,
        submissionId: subId,
        orderIndex: 1,
        questionNo: '2',
        page: 1,
        pages: [1],
        verdict: scores[1] === 5 ? 'correct' : 'partial',
        score: scores[1],
        maxScore: 5,
        status: 'ok',
        errorTag: scores[1] === 5 ? null : 'calculation',
        updatedAt: at,
      });
      await db.put('questionResults', {
        id: `${subId}-q1`,
        submissionId: subId,
        orderIndex: 0,
        questionNo: '1',
        page: 1,
        pages: [1],
        verdict: scores[0] === 3 ? 'correct' : 'wrong',
        score: scores[0],
        maxScore: 3,
        status: 'ok',
        errorTag: scores[0] === 3 ? null : 'reading',
        updatedAt: at,
      });
    }

    const csvRes = await request('GET', '/batches/batch-exp/export/csv');
    expect(csvRes.statusCode).toBe(200);
    expect(csvRes.body.startsWith('\uFEFF')).toBe(true);
    const lines = csvRes.body.slice(1).trim().split('\r\n');
    expect(lines[0]).toBe(
      '"答卷","状态","总分","满分","得分率","存疑数","失分题号","高频错因","第1题(3分)","第2题(5分)","第10题(8分)"',
    );
    expect(lines[1]).toContain('"张三","done","12","16","75.0%","0","10","计算错误×1","3","5","4"');
    expect(lines[3]).toContain('"张三","done","6","16","37.5%","1","1、2、10","计算错误×2；审题偏差×1","0","2","4"');

    const zipRes = await request('GET', '/batches/batch-exp/export/zip');
    expect(zipRes.statusCode).toBe(200);
    const entries = readStoredZipEntries(zipRes.rawPayload);
    const names = Object.keys(entries).sort();
    expect(names).toContain('grades.csv');
    expect(names).toContain('01_张三.pdf');
    expect(names).toContain('03_张三.pdf');
    const sanitizedEntry = names.find((n) => n.startsWith('02_') && n.endsWith('.pdf'));
    expect(sanitizedEntry).toBeTruthy();
    expect(sanitizedEntry).not.toContain('..');
    expect(sanitizedEntry).not.toMatch(/[\\/:*?"<>|]/);
    expect(sanitizeZipEntrySegment('   ...  ', 'fallback')).toBe('fallback');
  });

  it('GET /batches/:id/export-mistakes.zip 生成防 XSS HTML/MD 巩固卷与全班汇总，且全满分批次返回 409', async () => {
    const { db, at, request } = fx;

    await db.put('batches', {
      id: 'batch-all-perfect',
      ownerId: 'teacher-a',
      title: '全员满分测试',
      createdAt: at,
    });
    await db.put('submissions', {
      id: 'sub-perf',
      batchId: 'batch-all-perfect',
      label: '满分同学',
      sourceFiles: [{ key: 'k/p.pdf', mime: 'application/pdf', name: 'p.pdf', bytes: 10 }],
      pageCount: 1,
      status: 'done',
      totalScore: 5,
      maxScore: 5,
      needsReviewCount: 0,
      createdAt: at,
      updatedAt: at,
    });
    await db.put('questionResults', {
      id: 'qr-perf',
      submissionId: 'sub-perf',
      orderIndex: 0,
      questionNo: '1',
      page: 1,
      pages: [1],
      verdict: 'correct',
      score: 5,
      maxScore: 5,
      status: 'ok',
      updatedAt: at,
    });

    const emptyRes = await request('GET', '/batches/batch-all-perfect/export-mistakes.zip');
    expect(emptyRes.statusCode).toBe(409);
    expect(emptyRes.json().error).toBe('当前批次尚无可导出的失分错题');

    // 创建含 XSS 恶意字符与正常错题的批次
    await db.put('batches', {
      id: 'batch-mistakes',
      ownerId: 'teacher-a',
      title: '八年级<script>alert(1)</script>周测',
      draftStandard: {
        status: 'ready',
        sourceSubmissionId: null,
        solvingToken: null,
        solvingOwner: null,
        solvingStartedAt: null,
        generatedAt: at,
        updatedAt: at,
        error: null,
        questions: [
          {
            no: '14',
            kind: 'written',
            maxScore: 8,
            stemLatex: '化简 $\\sqrt{a^2}$ <img src=x onerror=alert(1)>',
            answerLatex: '$|a|$',
            analysisLatex: '注意非负性',
            rubric: [{ id: 'r1', step: '去根号加绝对值', points: 8, rule: '' }],
          },
        ],
      },
      createdAt: at,
    });

    await db.put('submissions', {
      id: 'sub-m1',
      batchId: 'batch-mistakes',
      label: '李<script>x</script>明',
      sourceFiles: [{ key: 'k/m1.pdf', mime: 'application/pdf', name: 'm1.pdf', bytes: 10 }],
      pageCount: 2,
      status: 'done',
      totalScore: 2,
      maxScore: 8,
      needsReviewCount: 0,
      createdAt: '2026-04-01T00:00:01.000Z',
      updatedAt: at,
    });
    await db.put('submissions', {
      id: 'sub-m2',
      batchId: 'batch-mistakes',
      label: '全对同学',
      sourceFiles: [{ key: 'k/m2.pdf', mime: 'application/pdf', name: 'm2.pdf', bytes: 10 }],
      pageCount: 1,
      status: 'done',
      totalScore: 8,
      maxScore: 8,
      needsReviewCount: 0,
      createdAt: '2026-04-01T00:00:02.000Z',
      updatedAt: at,
    });

    await db.put('questionResults', {
      id: 'qr-m1-14',
      submissionId: 'sub-m1',
      orderIndex: 0,
      questionNo: '14',
      page: 2,
      pages: [2],
      verdict: 'partial',
      score: 2,
      maxScore: 8,
      status: 'ok',
      studentAnswerLatex: '$a$ <svg onload=alert(2)>',
      studentSteps: ['直接去根号得 $a$'],
      stepScores: [{ stepId: 'r1', step: '去根号加绝对值', score: 2, maxScore: 8, note: '忘记分类讨论' }],
      errorTag: 'concept',
      comment: '概念混淆 <b>测试</b>',
      updatedAt: at,
    });
    await db.put('questionResults', {
      id: 'qr-m2-14',
      submissionId: 'sub-m2',
      orderIndex: 0,
      questionNo: '14',
      page: 1,
      pages: [1],
      verdict: 'correct',
      score: 8,
      maxScore: 8,
      status: 'ok',
      studentAnswerLatex: '$|a|$',
      updatedAt: at,
    });

    const zipRes = await request('GET', '/batches/batch-mistakes/export-mistakes.zip');
    expect(zipRes.statusCode).toBe(200);
    expect(zipRes.headers['content-type']).toContain('application/zip');

    const entries = readStoredZipEntries(zipRes.rawPayload);
    const names = Object.keys(entries);
    expect(names).toContain('00_全班错题汇总说明.txt');
    // 全对同学不生成错题巩固卷，仅李明生成 html + md
    expect(names.filter((n) => n.endsWith('.html'))).toHaveLength(1);
    expect(names.filter((n) => n.endsWith('.md'))).toHaveLength(1);
    expect(names.some((n) => n.includes('全对同学'))).toBe(false);

    const summaryTxt = entries['00_全班错题汇总说明.txt'].toString('utf8');
    expect(summaryTxt).toContain('已完成批改人数：2 人');
    expect(summaryTxt).toContain('生成错题卷人数：1 人');
    expect(summaryTxt).toContain('第 14 题');

    const htmlKey = names.find((n) => n.endsWith('.html'))!;
    const mdKey = names.find((n) => n.endsWith('.md'))!;
    const html = entries[htmlKey].toString('utf8');
    const md = entries[mdKey].toString('utf8');

    // 无外部 CDN 依赖，包含打印样式
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).toContain('@page');
    expect(html).toContain('订正与重做区');
    expect(html).toContain('$|a|$');

    // 严格 XSS 转义：原始恶意标签绝不可出现
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<svg onload=');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;svg onload=alert(2)&gt;');

    expect(md).toContain('个人错题巩固卷');
    expect(md).toContain('第 14 题');
    expect(md).toContain('$|a|$');
  });
});
