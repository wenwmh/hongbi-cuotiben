import { randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRepositories } from '@hongbi/db';
import { hashPassword, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import { LocalEvents, Workflow, now } from '@hongbi/worker';
import type { Job } from '@hongbi/worker';
import { buildApi } from './index.js';
import { sanitizeZipEntrySegment } from './exports.js';

/** 解析 STORE(0) / DEFLATE(8) ZIP 缓冲中的全部条目名称、内容与压缩方式 */
function readZipWithMeta(buf: Buffer): {
  entries: Record<string, Buffer>;
  methods: Record<string, number>;
} {
  const entries: Record<string, Buffer> = {};
  const methods: Record<string, number> = {};
  let offset = 0;
  while (offset + 30 <= buf.length) {
    const sig = buf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const method = buf.readUInt16LE(offset + 8);
    expect([0, 8]).toContain(method);
    const compSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = buf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const dataStart = nameStart + nameLen + extraLen;
    const payload = buf.subarray(dataStart, dataStart + compSize);
    entries[name] = method === 8 ? inflateRawSync(payload) : Buffer.from(payload);
    methods[name] = method;
    offset = dataStart + compSize;
  }
  return { entries, methods };
}

function readStoredZipEntries(buf: Buffer): Record<string, Buffer> {
  return readZipWithMeta(buf).entries;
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

    const { entries, methods } = readZipWithMeta(zipRes.rawPayload);
    const names = Object.keys(entries);
    expect(names).toContain('00_全班错题汇总说明.txt');
    // HTML / MD 文本启用 level=6 (DEFLATE, method=8) 压缩显著缩小下载包体积
    const htmlEntryName = names.find((n) => n.endsWith('.html'))!;
    const mdEntryName = names.find((n) => n.endsWith('.md'))!;
    expect(methods[htmlEntryName]).toBe(8);
    expect(methods[mdEntryName]).toBe(8);
    expect(methods['00_全班错题汇总说明.txt']).toBe(8);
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

  it('绑卷裁剪原图导出：多人错同一题时 HTML 自包含内嵌原图与转义图注、ZIP figures/ 去重且仅读盘一次', async () => {
    const { db, at, request, storage, wf } = fx;

    const pngBytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('IHDR-mock-figure-png-payload'),
    ]);
    const figKey = 'papers/paper-fig/figures/pq-fig-10.png';
    storage.set(figKey, pngBytes);
    const getSpy = vi.spyOn(wf.deps.storage, 'get');

    await db.put('papers', {
      id: 'paper-fig',
      ownerId: 'teacher-a',
      title: '几何配图单元测试',
      subject: '数学',
      sourceFiles: [{ key: 'p/fig.pdf', mime: 'application/pdf', name: 'fig.pdf', bytes: 10 }],
      status: 'done',
      pageCount: 1,
      createdAt: at,
      updatedAt: at,
    });
    await db.put('paperQuestions', {
      id: 'pq-fig-10',
      paperId: 'paper-fig',
      ownerId: 'teacher-a',
      orderIndex: 0,
      no: '10',
      kind: 'written',
      maxScore: 10,
      stemLatex: '如图，在 $\\triangle ABC$ 中求证 $AD \\perp BC$',
      answerLatex: '由等腰三角形三线合一得证',
      figureImageKey: figKey,
      figureMode: 'image',
      figureCaption: '图 10：<三角形 ABC> & 辅助线',
      createdAt: at,
      updatedAt: at,
    });

    await db.put('batches', {
      id: 'batch-fig-paper',
      ownerId: 'teacher-a',
      title: '几何配图巩固批次',
      paperId: 'paper-fig',
      createdAt: at,
    });

    await db.put('submissions', {
      id: 'sub-f1',
      batchId: 'batch-fig-paper',
      label: '张三',
      sourceFiles: [{ key: 's/f1.pdf', mime: 'application/pdf', name: 'f1.pdf', bytes: 10 }],
      pageCount: 1,
      status: 'done',
      totalScore: 4,
      maxScore: 10,
      needsReviewCount: 0,
      createdAt: '2026-04-01T00:00:01.000Z',
      updatedAt: at,
    });
    await db.put('submissions', {
      id: 'sub-f2',
      batchId: 'batch-fig-paper',
      label: '李四',
      sourceFiles: [{ key: 's/f2.pdf', mime: 'application/pdf', name: 'f2.pdf', bytes: 10 }],
      pageCount: 1,
      status: 'done',
      totalScore: 2,
      maxScore: 10,
      needsReviewCount: 0,
      createdAt: '2026-04-01T00:00:02.000Z',
      updatedAt: at,
    });

    await db.put('questionResults', {
      id: 'qr-f1-10',
      submissionId: 'sub-f1',
      paperQuestionId: 'pq-fig-10',
      orderIndex: 0,
      questionNo: '10',
      page: 1,
      pages: [1],
      verdict: 'partial',
      score: 4,
      maxScore: 10,
      status: 'ok',
      studentAnswerLatex: '未说明中点',
      updatedAt: at,
    });
    await db.put('questionResults', {
      id: 'qr-f2-10',
      submissionId: 'sub-f2',
      paperQuestionId: 'pq-fig-10',
      orderIndex: 0,
      questionNo: '10',
      page: 1,
      pages: [1],
      verdict: 'wrong',
      score: 2,
      maxScore: 10,
      status: 'ok',
      studentAnswerLatex: '辅助线作法错误',
      updatedAt: at,
    });

    const zipRes = await request('GET', '/batches/batch-fig-paper/export-mistakes.zip');
    expect(zipRes.statusCode).toBe(200);
    const entries = readStoredZipEntries(zipRes.rawPayload);
    const names = Object.keys(entries);

    // 1. storage.get 对同一 figureImageKey 去重缓存，仅读取 1 次
    expect(getSpy.mock.calls.filter(([k]) => k === figKey)).toHaveLength(1);

    // 2. figures/ 目录下仅存 1 份去重 PNG 文件且字节一致
    const figFiles = names.filter((n) => n.startsWith('figures/'));
    expect(figFiles).toHaveLength(1);
    const figPath = figFiles[0];
    expect(figPath).toMatch(/^figures\/q_10_[0-9a-f]{8}\.png$/);
    expect(entries[figPath].equals(pngBytes)).toBe(true);

    // 3. 两位学生的 HTML 均内嵌 base64 Data URI 与转义后的图注，无外链，且含配图打印样式
    const expectedDataUri = `data:image/png;base64,${pngBytes.toString('base64')}`;
    const htmlKeys = names.filter((n) => n.endsWith('.html')).sort();
    expect(htmlKeys).toHaveLength(2);
    for (const key of htmlKeys) {
      const html = entries[key].toString('utf8');
      expect(html).toContain(`<figure class="q-figure"><img src="${expectedDataUri}" alt="第 10 题配图" />`);
      expect(html).toContain(
        '<figcaption class="q-figure-caption">图 10：&lt;三角形 ABC&gt; &amp; 辅助线</figcaption>',
      );
      expect(html).not.toContain('<三角形 ABC>');
      expect(html).toContain('.q-figure {');
      expect(html).toContain('border-radius: 4px;');
      expect(html).not.toMatch(/https?:\/\//i);
    }

    // 4. 两份 Markdown 均引用同一 figures/ 相对路径并附带图注
    const mdKeys = names.filter((n) => n.endsWith('.md')).sort();
    expect(mdKeys).toHaveLength(2);
    for (const key of mdKeys) {
      const md = entries[key].toString('utf8');
      expect(md).toContain(`![第 10 题配图](${figPath})`);
      expect(md).toContain('*图 10：<三角形 ABC> & 辅助线*');
    }

    // 5. 汇总说明包含配图与 figures/ 使用说明
    const summaryTxt = entries['00_全班错题汇总说明.txt'].toString('utf8');
    expect(summaryTxt).toContain('2 处高清原图/矢量配图');
    expect(summaryTxt).toContain('去重保存 1 份');
    expect(summaryTxt).toContain('微信');
    expect(summaryTxt).toContain('figures/');
  });

  it('自由批改错题（无 paperId）配图导出：通过 mistakes.questionResultId 关联裁剪原图并内嵌', async () => {
    const { db, at, request, storage } = fx;

    const jpegBytes = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      Buffer.from('JFIF-free-grading-crop-payload'),
    ]);
    const mistakeFigKey = 'mistakes/m-free-1/crop.jpg';
    storage.set(mistakeFigKey, jpegBytes);

    await db.put('batches', {
      id: 'batch-free-fig',
      ownerId: 'teacher-a',
      title: '自由批改函数专题',
      paperId: null,
      createdAt: at,
    });
    await db.put('submissions', {
      id: 'sub-free-1',
      batchId: 'batch-free-fig',
      label: '王五',
      sourceFiles: [{ key: 's/free1.pdf', mime: 'application/pdf', name: 'free1.pdf', bytes: 10 }],
      pageCount: 1,
      status: 'done',
      totalScore: 3,
      maxScore: 8,
      needsReviewCount: 0,
      createdAt: at,
      updatedAt: at,
    });
    await db.put('questionResults', {
      id: 'qr-free-7',
      submissionId: 'sub-free-1',
      paperQuestionId: null,
      orderIndex: 0,
      questionNo: '7',
      page: 1,
      pages: [1],
      verdict: 'wrong',
      score: 3,
      maxScore: 8,
      status: 'ok',
      wrongExcerptLatex: '根据函数图像求 $f(2)$ 的值',
      studentAnswerLatex: '$f(2) = -1$',
      updatedAt: at,
    });
    await db.put('mistakes', {
      id: 'm-free-7',
      ownerId: 'teacher-a',
      questionResultId: 'qr-free-7',
      paperQuestionId: null,
      title: '第 7 题函数图像',
      stemLatex: '根据函数图像求 $f(2)$ 的值',
      studentWrongLatex: '$f(2) = -1$',
      analysisLatex: '读图符号看反',
      figureImageKey: mistakeFigKey,
      figureMode: 'auto',
      createdAt: at,
      updatedAt: at,
    });

    const zipRes = await request('GET', '/batches/batch-free-fig/export-mistakes.zip');
    expect(zipRes.statusCode).toBe(200);
    const entries = readStoredZipEntries(zipRes.rawPayload);
    const names = Object.keys(entries);

    const figFiles = names.filter((n) => n.startsWith('figures/'));
    expect(figFiles).toHaveLength(1);
    expect(figFiles[0]).toMatch(/^figures\/q_7_[0-9a-f]{8}\.jpg$/);
    expect(entries[figFiles[0]].equals(jpegBytes)).toBe(true);

    const htmlKey = names.find((n) => n.endsWith('.html'))!;
    const mdKey = names.find((n) => n.endsWith('.md'))!;
    const html = entries[htmlKey].toString('utf8');
    const md = entries[mdKey].toString('utf8');

    expect(html).toContain(
      `<figure class="q-figure"><img src="data:image/jpeg;base64,${jpegBytes.toString('base64')}" alt="第 7 题配图" /></figure>`,
    );
    expect(md).toContain(`![第 7 题配图](${figFiles[0]})`);
  });

  it('figureMode 为 svg 时优先使用净化后矢量 SVG，且彻底剔除 HTML 与 figures/*.svg 中的 script 与 onload', async () => {
    const { db, at, request, storage } = fx;

    // 同时提供合法裁剪原图，验证 figureMode: 'svg' 优先走矢量分支
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    storage.set('papers/p-svg/q12.png', pngBytes);

    const maliciousSvg =
      '<svg viewBox="0 0 120 80" onload="alert(2)"><script>alert(1)</script><rect x="10" y="10" width="100" height="60" fill="none" stroke="#1D4ED8" onclick="evil()"/></svg>';

    await db.put('papers', {
      id: 'p-svg',
      ownerId: 'teacher-a',
      title: 'SVG 矢量安全测试卷',
      subject: '数学',
      sourceFiles: [{ key: 'p/svg.pdf', mime: 'application/pdf', name: 'svg.pdf', bytes: 10 }],
      status: 'done',
      pageCount: 1,
      createdAt: at,
      updatedAt: at,
    });
    await db.put('paperQuestions', {
      id: 'pq-svg-12',
      paperId: 'p-svg',
      ownerId: 'teacher-a',
      orderIndex: 0,
      no: '12',
      kind: 'written',
      maxScore: 6,
      stemLatex: '求矩形面积',
      answerLatex: '$60$',
      figureImageKey: 'papers/p-svg/q12.png',
      figureSvg: maliciousSvg,
      figureMode: 'svg',
      figureCaption: '示意图 12',
      createdAt: at,
      updatedAt: at,
    });

    await db.put('batches', {
      id: 'batch-svg',
      ownerId: 'teacher-a',
      title: 'SVG 安全测试批次',
      paperId: 'p-svg',
      createdAt: at,
    });
    await db.put('submissions', {
      id: 'sub-svg-1',
      batchId: 'batch-svg',
      label: '赵六',
      sourceFiles: [{ key: 's/svg1.pdf', mime: 'application/pdf', name: 'svg1.pdf', bytes: 10 }],
      pageCount: 1,
      status: 'done',
      totalScore: 0,
      maxScore: 6,
      needsReviewCount: 0,
      createdAt: at,
      updatedAt: at,
    });
    await db.put('questionResults', {
      id: 'qr-svg-12',
      submissionId: 'sub-svg-1',
      paperQuestionId: 'pq-svg-12',
      orderIndex: 0,
      questionNo: '12',
      page: 1,
      pages: [1],
      verdict: 'wrong',
      score: 0,
      maxScore: 6,
      status: 'ok',
      studentAnswerLatex: '$30$',
      updatedAt: at,
    });

    const zipRes = await request('GET', '/batches/batch-svg/export-mistakes.zip');
    expect(zipRes.statusCode).toBe(200);
    const entries = readStoredZipEntries(zipRes.rawPayload);
    const names = Object.keys(entries);

    const figFiles = names.filter((n) => n.startsWith('figures/'));
    expect(figFiles).toHaveLength(1);
    expect(figFiles[0]).toMatch(/^figures\/q_12_[0-9a-f]{8}\.svg$/);

    const svgFileContent = entries[figFiles[0]].toString('utf8');
    expect(svgFileContent).toContain('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80">');
    expect(svgFileContent).toContain('<rect x="10" y="10" width="100" height="60" fill="none" stroke="#1D4ED8"></rect>');
    expect(svgFileContent).not.toContain('<script');
    expect(svgFileContent).not.toContain('alert(1)');
    expect(svgFileContent).not.toContain('onload');
    expect(svgFileContent).not.toContain('onclick');

    const htmlKey = names.find((n) => n.endsWith('.html'))!;
    const mdKey = names.find((n) => n.endsWith('.md'))!;
    const html = entries[htmlKey].toString('utf8');
    const md = entries[mdKey].toString('utf8');

    expect(html).toContain('<figure class="q-figure q-figure-svg"><svg ');
    expect(html).toContain('<figcaption class="q-figure-caption">示意图 12</figcaption>');
    expect(html).not.toContain('data:image/png;base64,');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('alert(1)');
    expect(html).not.toContain('onload');
    expect(md).toContain(`![第 12 题配图](${figFiles[0]})`);
  });

  it('缺失、损坏或超限原图优雅回退：有 SVG 时回退净化后 SVG，无 SVG 时生成无图巩固卷且不抛 500', async () => {
    const { db, at, request, storage } = fx;

    // 损坏非图片字节
    storage.set('papers/p-fb/corrupt.png', Buffer.from('this-is-plain-text-not-image'));
    // 超过 5MB 上限的伪 PNG
    const oversizedPng = Buffer.alloc(5_000_001);
    oversizedPng[0] = 0x89;
    oversizedPng[1] = 0x50;
    oversizedPng[2] = 0x4e;
    oversizedPng[3] = 0x47;
    storage.set('papers/p-fb/oversized.png', oversizedPng);

    await db.put('papers', {
      id: 'p-fb',
      ownerId: 'teacher-a',
      title: '配图容错回退测试卷',
      subject: '数学',
      sourceFiles: [{ key: 'p/fb.pdf', mime: 'application/pdf', name: 'fb.pdf', bytes: 10 }],
      status: 'done',
      pageCount: 1,
      createdAt: at,
      updatedAt: at,
    });

    // 第 1 题：缺失 key + 有效 SVG（含恶意属性） -> 回退净化后 SVG
    await db.put('paperQuestions', {
      id: 'pq-fb-1',
      paperId: 'p-fb',
      ownerId: 'teacher-a',
      orderIndex: 0,
      no: '1',
      kind: 'written',
      maxScore: 5,
      stemLatex: '第 1 题缺失原图回退 SVG',
      figureImageKey: 'papers/p-fb/nonexistent.png',
      figureSvg: '<svg viewBox="0 0 40 40" onload="x()"><circle cx="20" cy="20" r="10"/></svg>',
      figureMode: 'image',
      createdAt: at,
      updatedAt: at,
    });
    // 第 2 题：损坏字节 + 有效 SVG -> 回退净化后 SVG
    await db.put('paperQuestions', {
      id: 'pq-fb-2',
      paperId: 'p-fb',
      ownerId: 'teacher-a',
      orderIndex: 1,
      no: '2',
      kind: 'written',
      maxScore: 5,
      stemLatex: '第 2 题损坏原图回退 SVG',
      figureImageKey: 'papers/p-fb/corrupt.png',
      figureSvg: '<svg viewBox="0 0 50 50"><line x1="0" y1="0" x2="50" y2="50"/></svg>',
      figureMode: 'auto',
      createdAt: at,
      updatedAt: at,
    });
    // 第 3 题：缺失 key + 无 SVG -> 无图正常渲染
    await db.put('paperQuestions', {
      id: 'pq-fb-3',
      paperId: 'p-fb',
      ownerId: 'teacher-a',
      orderIndex: 2,
      no: '3',
      kind: 'written',
      maxScore: 5,
      stemLatex: '第 3 题无图优雅降级',
      figureImageKey: 'papers/p-fb/missing-no-svg.png',
      figureSvg: null,
      figureMode: 'auto',
      createdAt: at,
      updatedAt: at,
    });
    // 第 4 题：超 5MB 文件 + 无 SVG -> 拒绝并优雅降级无图
    await db.put('paperQuestions', {
      id: 'pq-fb-4',
      paperId: 'p-fb',
      ownerId: 'teacher-a',
      orderIndex: 3,
      no: '4',
      kind: 'written',
      maxScore: 5,
      stemLatex: '第 4 题超限原图优雅降级',
      figureImageKey: 'papers/p-fb/oversized.png',
      figureSvg: null,
      figureMode: 'image',
      createdAt: at,
      updatedAt: at,
    });

    await db.put('batches', {
      id: 'batch-fb',
      ownerId: 'teacher-a',
      title: '配图容错批次',
      paperId: 'p-fb',
      createdAt: at,
    });
    await db.put('submissions', {
      id: 'sub-fb-1',
      batchId: 'batch-fb',
      label: '孙七',
      sourceFiles: [{ key: 's/fb1.pdf', mime: 'application/pdf', name: 'fb1.pdf', bytes: 10 }],
      pageCount: 1,
      status: 'done',
      totalScore: 0,
      maxScore: 20,
      needsReviewCount: 0,
      createdAt: at,
      updatedAt: at,
    });

    for (const [idx, no, pqId] of [
      [0, '1', 'pq-fb-1'],
      [1, '2', 'pq-fb-2'],
      [2, '3', 'pq-fb-3'],
      [3, '4', 'pq-fb-4'],
    ] as const) {
      await db.put('questionResults', {
        id: `qr-fb-${no}`,
        submissionId: 'sub-fb-1',
        paperQuestionId: pqId,
        orderIndex: idx,
        questionNo: no,
        page: 1,
        pages: [1],
        verdict: 'wrong',
        score: 0,
        maxScore: 5,
        status: 'ok',
        updatedAt: at,
      });
    }

    const zipRes = await request('GET', '/batches/batch-fb/export-mistakes.zip');
    expect(zipRes.statusCode).toBe(200);
    const entries = readStoredZipEntries(zipRes.rawPayload);
    const names = Object.keys(entries);

    // 仅第 1、2 题回退生成了 2 份 SVG 文件，第 3、4 题无配图文件
    const figFiles = names.filter((n) => n.startsWith('figures/')).sort();
    expect(figFiles).toHaveLength(2);
    expect(figFiles[0]).toMatch(/^figures\/q_1_[0-9a-f]{8}\.svg$/);
    expect(figFiles[1]).toMatch(/^figures\/q_2_[0-9a-f]{8}\.svg$/);

    const htmlKey = names.find((n) => n.endsWith('.html'))!;
    const mdKey = names.find((n) => n.endsWith('.md'))!;
    const html = entries[htmlKey].toString('utf8');
    const md = entries[mdKey].toString('utf8');

    // 第 1、2 题均回退为净化后 SVG；第 3、4 题正常输出题干且不包含配图标签
    expect(html.match(/<figure class="q-figure q-figure-svg">/g)).toHaveLength(2);
    expect(html).not.toContain('data:image/');
    expect(html).not.toContain('onload=');
    expect(html).toContain('第 3 题无图优雅降级');
    expect(html).toContain('第 4 题超限原图优雅降级');
    expect(md).toContain(`![第 1 题配图](${figFiles[0]})`);
    expect(md).toContain(`![第 2 题配图](${figFiles[1]})`);
    expect(md).not.toContain('![第 3 题配图]');
    expect(md).not.toContain('![第 4 题配图]');
  });
});
