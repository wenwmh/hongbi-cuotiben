import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  countRows,
  listLite,
  MemoryRepositories,
  migrate,
  pgFromEnv,
  PgRepositories,
  type Repositories,
} from '@hongbi/db';
import { hashPassword, pageKey, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import { rasterizeSvgToPng } from '@hongbi/pi-grader';
import { user as userSchema } from '@hongbi/schema';
import { LocalEvents, spatialRegionIdFor, Workflow, type Job } from '@hongbi/worker';
import { aggregateAiUsage } from './admin.js';
import { inspectTikzQualityIssue } from './paper-export.js';
import { buildApi } from './index.js';

const ORIGIN = 'https://hongbi.test';
const pgUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;

// Valid 4x4 PNG for figure/page tests
const VALID_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR42mP8z8AARAzEkwIAJ8wD/2N3n4UAAAAASUVORK5CYII=',
  'base64',
);

const CLEAN_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80"><line x1="10" y1="70" x2="110" y2="70" stroke="#0F172A"/></svg>';

async function createTestApp(db: Repositories, opts?: { onAiCall?: (req: { system: string; pages: Array<{ page: number; data: string }> }) => unknown }) {
  const storage = new Map<string, Buffer>();
  const events = new LocalEvents();
  const py = new PyToolsClient('http://unused');
  const box = new SecretBox('ab'.repeat(32));
  const jobs: Job[] = [];

  vi.spyOn(py, 'extractDocx').mockResolvedValue({
    text: '1. 计算 $1+1$',
    paragraphs: 1,
    images: [],
  });
  vi.spyOn(py, 'renderDiagram').mockResolvedValue({
    svg: CLEAN_SVG,
    tikz: '\\begin{tikzpicture}\\draw (0,0)--(1,0);\\end{tikzpicture}',
    width: 120,
    height: 80,
  });

  const workflow = new Workflow({
    db,
    py,
    events,
    storage: {
      get: async (k) => {
        const v = storage.get(k);
        if (!v) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return v;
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
      model: 'stub-model',
      key: 'unused',
      baseUrl: 'https://test.invalid',
      api: 'openai-completions',
      admin: false,
      inputCost: 0,
      outputCost: 0,
      embeddingModel: 'stub',
    }),
    client: () => async (req) => {
      if (opts?.onAiCall) {
        return opts.onAiCall({ system: req.system, pages: req.pages });
      }
      req.onMeta?.({
        callId: `aux-${randomUUID()}`,
        model: 'stub-hint-model',
        durationMs: 250,
        inputTokens: 400,
        outputTokens: 150,
        costUsd: 0.0025,
      });
      return {
        hint: '先提取公因式再化简。',
        stepStatus: 'guidance',
        nextPrompt: '写出第一步化简',
      };
    },
    embed: async () => [1, ...Array(1535).fill(0)],
  });

  const app = await buildApi({
    workflow,
    dispatcher: {
      enqueue: async (job) => {
        jobs.push(job);
      },
    },
    box,
    origin: ORIGIN,
  });

  const createUserAndClient = async (
    username: string,
    role: 'admin' | 'teacher' | 'student',
    optsUser?: { id?: string; disabled?: boolean; createdAt?: string },
  ) => {
    const uid = optsUser?.id ?? randomUUID();
    const password = `Pass_${username}_987654!`;
    await db.put('users', {
      id: uid,
      username,
      role,
      passwordHash: await hashPassword(password),
      prefs: {},
      disabled: optsUser?.disabled ?? false,
      createdAt: optsUser?.createdAt ?? new Date().toISOString(),
    });
    if (optsUser?.disabled) {
      return { id: uid, req: null };
    }
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: ORIGIN },
      payload: { username, password },
    });
    expect(login.statusCode).toBe(200);
    const cookie = 'hongbi_session=' + login.cookies[0].value;
    const req = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, payload?: object) =>
      app.inject({
        method,
        url: '/api' + path,
        headers: { origin: ORIGIN, cookie },
        payload,
      });
    return { id: uid, req };
  };

  return { app, db, storage, workflow, py, jobs, createUserAndClient };
}

describe('M0-B Stopgap regressions (Memory)', () => {
  it('Track 2 P1-1: GET /api/student/mistakes/:id/figure returns 403 once teacher withdraws batch (online & offline) while keeping standalone & still-visible sources accessible', async () => {
    const db = new MemoryRepositories();
    const { app, storage, createUserAndClient } = await createTestApp(db);
    try {
      const at = new Date().toISOString();
      const teacher = await createUserAndClient('t_p11', 'teacher');
      const stu = await createUserAndClient('s_p11', 'student');

      const figKey = `questions/${randomUUID()}/figures/q1.png`;
      const personalFigKey = `mistakes/personal-${randomUUID()}.png`;
      storage.set(figKey, VALID_PNG);
      storage.set(personalFigKey, VALID_PNG);

      const qId = randomUUID();
      await db.put('questions', {
        id: qId,
        ownerId: teacher.id,
        stemLatex: '如图，求角度。',
        figureImageKey: figKey,
        figureMode: 'image',
        createdAt: at,
        updatedAt: at,
      });

      const classId = randomUUID();
      await db.put('classes', {
        id: classId,
        ownerId: teacher.id,
        name: '一班',
        code: '123456',
        createdAt: at,
      });

      // Online assignment batch (published + returned initially)
      const onlineBatchId = randomUUID();
      await db.put('batches', {
        id: onlineBatchId,
        ownerId: teacher.id,
        classId,
        title: '线上作业',
        published: true,
        showAnswers: true,
        createdAt: at,
      });
      const asgnId = randomUUID();
      await db.put('assignments', {
        id: asgnId,
        ownerId: teacher.id,
        classId,
        batchId: onlineBatchId,
        title: '线上作业',
        description: '',
        dueAt: null,
        status: 'open',
        createdAt: at,
        updatedAt: at,
      });
      const onlineSubId = randomUUID();
      await db.put('submissions', {
        id: onlineSubId,
        batchId: onlineBatchId,
        studentId: stu.id,
        label: '学生答卷',
        sourceFiles: [{ key: 's1', mime: 'image/png', name: 's1.png', bytes: 10 }],
        status: 'done',
        createdAt: at,
        updatedAt: at,
      });
      await db.put('assignmentSubmissions', {
        id: randomUUID(),
        assignmentId: asgnId,
        studentId: stu.id,
        submissionId: onlineSubId,
        revision: 1,
        state: 'returned',
        files: [],
        note: '',
        submittedAt: at,
        returnedAt: at,
        updatedAt: at,
      });
      const onlineQrId = randomUUID();
      await db.put('questionResults', {
        id: onlineQrId,
        submissionId: onlineSubId,
        questionId: qId,
        orderIndex: 0,
        questionNo: '1',
        page: 1,
        verdict: 'wrong',
        score: 0,
        maxScore: 5,
        status: 'ok',
        updatedAt: at,
      });
      const onlineMistakeId = randomUUID();
      await db.put('mistakes', {
        id: onlineMistakeId,
        ownerId: stu.id,
        questionId: qId,
        questionResultId: onlineQrId,
        historyResultIds: [onlineQrId],
        title: '第 1 题',
        stemLatex: '如图，求角度。',
        figureImageKey: figKey,
        figureMode: 'image',
        createdAt: at,
        updatedAt: at,
      });

      // Visible while published && returned -> 200
      expect((await stu.req!('GET', `/student/mistakes/${onlineMistakeId}/figure`)).statusCode).toBe(200);

      // Teacher withdraws batch -> MUST return 403!
      await db.put('batches', { ...(await db.get('batches', onlineBatchId))!, published: false });
      expect((await stu.req!('GET', `/student/mistakes/${onlineMistakeId}/figure`)).statusCode).toBe(403);

      // Deduplicated mistake with a second still-published offline batch -> allowed (200)
      const offlineBatchId = randomUUID();
      await db.put('batches', {
        id: offlineBatchId,
        ownerId: teacher.id,
        title: '线下测验',
        published: true,
        showAnswers: false,
        createdAt: at,
      });
      const offlineSubId = randomUUID();
      await db.put('submissions', {
        id: offlineSubId,
        batchId: offlineBatchId,
        studentId: stu.id,
        label: '线下答卷',
        sourceFiles: [{ key: 's2', mime: 'image/png', name: 's2.png', bytes: 10 }],
        status: 'done',
        createdAt: at,
        updatedAt: at,
      });
      const offlineQrId = randomUUID();
      await db.put('questionResults', {
        id: offlineQrId,
        submissionId: offlineSubId,
        questionId: qId,
        orderIndex: 0,
        questionNo: '1',
        page: 1,
        verdict: 'wrong',
        score: 0,
        maxScore: 5,
        status: 'ok',
        updatedAt: at,
      });
      await db.put('mistakes', {
        ...(await db.get('mistakes', onlineMistakeId))!,
        historyResultIds: [offlineQrId, onlineQrId],
      });
      expect((await stu.req!('GET', `/student/mistakes/${onlineMistakeId}/figure`)).statusCode).toBe(200);

      // Withdraw the offline batch too -> ALL sources withdrawn -> 403!
      await db.put('batches', { ...(await db.get('batches', offlineBatchId))!, published: false });
      expect((await stu.req!('GET', `/student/mistakes/${onlineMistakeId}/figure`)).statusCode).toBe(403);

      // Standalone personal student mistake -> always 200 for owner
      const personalId = randomUUID();
      await db.put('mistakes', {
        id: personalId,
        ownerId: stu.id,
        title: '自建错题',
        stemLatex: '自建题目',
        figureImageKey: personalFigKey,
        figureMode: 'image',
        createdAt: at,
        updatedAt: at,
      });
      expect((await stu.req!('GET', `/student/mistakes/${personalId}/figure`)).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('Track 2 P1-2: POST /api/tools/parse-docx enforces limitUpload rate limit and returns 429 on abuse', async () => {
    const db = new MemoryRepositories();
    const { app, createUserAndClient } = await createTestApp(db);
    try {
      const teacher = await createUserAndClient('t_docx_rl', 'teacher');
      const payload = { data: Buffer.from('PK\x03\x04stub').toString('base64') };
      let saw429 = false;
      for (let i = 0; i < 125; i++) {
        const res = await teacher.req!('POST', '/tools/parse-docx', payload);
        if (res.statusCode === 429) {
          saw429 = true;
          break;
        }
        expect(res.statusCode).toBe(200);
      }
      expect(saw429).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('Export preflight detects spatial_regions page_mismatch/overlap warnings & broken TikZ; manual recrop clears warning; redraw uses spatial provenance page instead of page 1', async () => {
    const db = new MemoryRepositories();
    const seenRedrawRefData: string[] = [];
    const { app, storage, createUserAndClient } = await createTestApp(db, {
      onAiCall: ({ system, pages }) => {
        if (system.includes('数理矢量图声明式规格生成契约')) {
          seenRedrawRefData.push(pages[0]?.data ?? '');
          return {
            supported: true,
            spec: {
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
          };
        }
        return {};
      },
    });
    try {
      const at = new Date().toISOString();
      const teacher = await createUserAndClient('t_spatial_preflight', 'teacher');
      const paperId = randomUUID();
      await db.put('papers', {
        id: paperId,
        ownerId: teacher.id,
        title: '空间告警与导出预检卷',
        sourceFiles: [{ key: 'p.pdf', mime: 'application/pdf', name: 'p.pdf', bytes: 10 }],
        pageCount: 2,
        status: 'done',
        createdAt: at,
        updatedAt: at,
      });

      const page1Buf = await rasterizeSvgToPng(
        '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240"><rect width="240" height="240" fill="#ffffff"/><rect x="30" y="30" width="180" height="180" fill="#1e293b"/></svg>',
      );
      const page2Buf = await rasterizeSvgToPng(
        '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240"><rect width="240" height="240" fill="#ffffff"/><circle cx="120" cy="120" r="80" fill="#0f172a"/></svg>',
      );
      storage.set(pageKey('paper', paperId, 1, 'full'), page1Buf);
      storage.set(pageKey('paper', paperId, 1, 'preview'), page1Buf);
      storage.set(pageKey('paper', paperId, 2, 'full'), page2Buf);
      storage.set(pageKey('paper', paperId, 2, 'preview'), page2Buf);

      const q5FigKey = `papers/${paperId}/figures/q5.png`;
      storage.set(q5FigKey, VALID_PNG);
      const q5PoolId = randomUUID();
      const q5PqId = randomUUID();
      await db.put('questions', {
        id: q5PoolId,
        ownerId: teacher.id,
        stemLatex: '如图，求线段长度。',
        figureKind: 'illustration',
        figureImageKey: q5FigKey,
        figureMode: 'image',
        usageCount: 1,
        createdAt: at,
        updatedAt: at,
      });
      await db.put('paperItems', {
        id: q5PqId,
        paperId,
        questionId: q5PoolId,
        ownerId: teacher.id,
        orderIndex: 0,
        no: '5',
        maxScore: 5,
        createdAt: at,
        updatedAt: at,
      });
      await db.put('paperQuestions', {
        id: q5PqId,
        paperId,
        questionId: q5PoolId,
        ownerId: teacher.id,
        orderIndex: 0,
        no: '5',
        stemLatex: '如图，求线段长度。',
        figureKind: 'illustration',
        figureImageKey: q5FigKey,
        figureMode: 'image',
        createdAt: at,
        updatedAt: at,
      });

      // Q20 has empty pie chart TikZ (2 arcs, 0 \node labels)
      const q20PoolId = randomUUID();
      const q20PqId = randomUUID();
      await db.put('questions', {
        id: q20PoolId,
        ownerId: teacher.id,
        stemLatex: '如图为扇形统计图。',
        figureKind: 'chart',
        figureSvg: CLEAN_SVG,
        figureTikz:
          '\\begin{tikzpicture}\n% Group A: 40%\n\\filldraw (0,0) -- (2,0) arc (0:144:2) -- cycle;\n\\filldraw (0,0) -- (2,0) arc (144:360:2) -- cycle;\n\\end{tikzpicture}',
        figureMode: 'svg',
        usageCount: 1,
        createdAt: at,
        updatedAt: at,
      });
      await db.put('paperItems', {
        id: q20PqId,
        paperId,
        questionId: q20PoolId,
        ownerId: teacher.id,
        orderIndex: 1,
        no: '20',
        maxScore: 8,
        createdAt: at,
        updatedAt: at,
      });
      await db.put('paperQuestions', {
        id: q20PqId,
        paperId,
        questionId: q20PoolId,
        ownerId: teacher.id,
        orderIndex: 1,
        no: '20',
        stemLatex: '如图为扇形统计图。',
        figureKind: 'chart',
        figureSvg: CLEAN_SVG,
        figureTikz:
          '\\begin{tikzpicture}\n% Group A: 40%\n\\filldraw (0,0) -- (2,0) arc (0:144:2) -- cycle;\n\\filldraw (0,0) -- (2,0) arc (144:360:2) -- cycle;\n\\end{tikzpicture}',
        figureMode: 'svg',
        createdAt: at,
        updatedAt: at,
      });

      // Q8 has no figureImageKey yet, but spatial_regions points to page 2 -> redraw must use page 2!
      const q8PoolId = randomUUID();
      const q8PqId = randomUUID();
      await db.put('questions', {
        id: q8PoolId,
        ownerId: teacher.id,
        stemLatex: '如图，在三角形中求角度。',
        figureKind: 'geometry',
        figureImageKey: null,
        figureMode: 'auto',
        usageCount: 1,
        createdAt: at,
        updatedAt: at,
      });
      await db.put('paperItems', {
        id: q8PqId,
        paperId,
        questionId: q8PoolId,
        ownerId: teacher.id,
        orderIndex: 2,
        no: '8',
        maxScore: 6,
        createdAt: at,
        updatedAt: at,
      });
      await db.put('paperQuestions', {
        id: q8PqId,
        paperId,
        questionId: q8PoolId,
        ownerId: teacher.id,
        orderIndex: 2,
        no: '8',
        stemLatex: '如图，在三角形中求角度。',
        figureKind: 'geometry',
        figureImageKey: null,
        figureMode: 'auto',
        createdAt: at,
        updatedAt: at,
      });

      const dp1 = await db.put('documentPages', {
        id: `dp_${randomUUID().replace(/-/g, '')}`,
        ownerType: 'paper',
        ownerId: paperId,
        pageSetId: paperId,
        pageIndex: 1,
        widthPx: 1600,
        heightPx: 2263,
        fullImageKey: pageKey('paper', paperId, 1, 'full'),
        previewImageKey: pageKey('paper', paperId, 1, 'preview'),
        createdAt: at,
      });
      const dp2 = await db.put('documentPages', {
        id: `dp_${randomUUID().replace(/-/g, '')}`,
        ownerType: 'paper',
        ownerId: paperId,
        pageSetId: paperId,
        pageIndex: 2,
        widthPx: 1600,
        heightPx: 2263,
        fullImageKey: pageKey('paper', paperId, 2, 'full'),
        previewImageKey: pageKey('paper', paperId, 2, 'preview'),
        createdAt: at,
      });

      // Q5 marked with page_mismatch_warning using canonical deterministic spatial region ID
      await db.put('spatialRegions', {
        id: spatialRegionIdFor('question_stem_figure', q5PoolId, ''),
        documentPageId: dp1.id,
        targetType: 'question_stem_figure',
        targetId: q5PoolId,
        subKey: '',
        bboxNorm: [100, 100, 500, 400],
        rawReportedPage: 1,
        cropImageKey: q5FigKey,
        cropMode: 'default',
        origin: 'ai',
        verificationStatus: 'page_mismatch_warning',
        verificationNote: '疑似错标为第 1 页',
        createdAt: at,
        updatedAt: at,
      });
      // Q8 located on page 2
      await db.put('spatialRegions', {
        id: spatialRegionIdFor('question_stem_figure', q8PoolId, ''),
        documentPageId: dp2.id,
        targetType: 'question_stem_figure',
        targetId: q8PoolId,
        subKey: '',
        bboxNorm: [100, 100, 800, 800],
        rawReportedPage: 2,
        cropImageKey: null,
        cropMode: 'default',
        origin: 'ai',
        verificationStatus: 'unverified',
        verificationNote: '',
        createdAt: at,
        updatedAt: at,
      });

      // Preflight MUST flag Q5 page_mismatch_warning AND Q20 empty-pie TikZ!
      const preflight1 = (await teacher.req!('GET', `/papers/${paperId}/export-preflight`)).json();
      expect(
        preflight1.issues.some(
          (iss: { no: string; warningCode?: string }) =>
            iss.no === '5' && iss.warningCode === 'page_mismatch_warning',
        ),
      ).toBe(true);
      expect(
        preflight1.issues.some(
          (iss: { no: string; warningCode?: string }) =>
            iss.no === '20' && iss.warningCode === 'tikz_quality_warning',
        ),
      ).toBe(true);

      // Manual recrop of Q5 on page 2 -> overwrites spatial_regions with verified status & immediately clears preflight warning!
      const recropRes = await teacher.req!(
        'POST',
        `/papers/${paperId}/questions/${q5PqId}/recrop-figure`,
        { page: 2, bbox: [100, 100, 800, 800], cleanBackground: false },
      );
      expect(recropRes.statusCode).toBe(200);

      const q5RegionsAfter = await db.list('spatialRegions', { targetId: q5PqId });
      expect(q5RegionsAfter).toHaveLength(1);
      expect(q5RegionsAfter[0]).toMatchObject({
        origin: 'teacher_manual',
        verificationStatus: 'verified',
        documentPageId: dp2.id,
        rawReportedPage: 2,
      });
      // Legacy pool-ID region on this paper was also cleaned up
      expect(await db.list('spatialRegions', { targetId: q5PoolId })).toHaveLength(0);

      const preflight2 = (await teacher.req!('GET', `/papers/${paperId}/export-preflight`)).json();
      expect(
        preflight2.issues.some(
          (iss: { no: string; warningCode?: string }) =>
            iss.no === '5' && iss.warningCode === 'page_mismatch_warning',
        ),
      ).toBe(false);

      // Delete page 1 from storage so redraw of Q8 can ONLY succeed with reference image if it loads page 2 via spatial_regions!
      storage.delete(pageKey('paper', paperId, 1, 'full'));
      storage.delete(pageKey('paper', paperId, 1, 'preview'));
      const redrawRes = await teacher.req!('POST', `/papers/${paperId}/questions/${q8PqId}/redraw-figure`, {});
      expect(redrawRes.statusCode).toBe(200);
      expect(seenRedrawRefData).toHaveLength(1);
      expect(seenRedrawRefData[0].length).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  });

  it('Track 2 P0-1 & P0-2: verifies strict global lock order on paper split and all 4 grading result routes + liveBatch.paperId freshness', async () => {
    const db = new MemoryRepositories();
    const { app, createUserAndClient } = await createTestApp(db);
    try {
      const at = new Date().toISOString();
      const teacher = await createUserAndClient('t_locks', 'teacher');
      const stu = await createUserAndClient('s_locks', 'student');

      const paperId = randomUUID();
      await db.put('papers', {
        id: paperId,
        ownerId: teacher.id,
        title: '锁序校验卷',
        sourceFiles: [{ key: 'p1', mime: 'image/png', name: 'p1.png', bytes: 10 }],
        status: 'done',
        createdAt: at,
        updatedAt: at,
      });
      const qId = randomUUID();
      const pqId = randomUUID();
      await db.put('questions', {
        id: qId,
        ownerId: teacher.id,
        stemLatex: '原复合题',
        usageCount: 1,
        createdAt: at,
        updatedAt: at,
      });
      await db.put('paperItems', {
        id: pqId,
        paperId,
        questionId: qId,
        ownerId: teacher.id,
        orderIndex: 0,
        no: '18',
        maxScore: 10,
        createdAt: at,
        updatedAt: at,
      });
      await db.put('paperQuestions', {
        id: pqId,
        paperId,
        questionId: qId,
        ownerId: teacher.id,
        orderIndex: 0,
        no: '18',
        stemLatex: '原复合题',
        createdAt: at,
        updatedAt: at,
      });
      await db.put('mistakes', {
        id: randomUUID(),
        ownerId: teacher.id,
        questionId: qId,
        paperQuestionId: pqId,
        title: '第 18 题',
        stemLatex: '原复合题',
        createdAt: at,
        updatedAt: at,
      });

      const lockLog: Array<{ table: string; id: string }> = [];
      const lockSpy = vi.spyOn(MemoryRepositories.prototype, 'lock').mockImplementation(function (
        this: MemoryRepositories,
        table,
        id,
      ) {
        lockLog.push({ table, id });
        return MemoryRepositories.prototype.get.call(this, table, id);
      });

      try {
        // 1. Paper split lock order: batches -> papers -> questions -> assignments -> submissions -> paperItems -> paperQuestions -> mistakes
        const splitPaperRes = await teacher.req!('POST', `/paper-questions/${pqId}/split`, {
          parts: [
            { no: '18(1)', maxScore: 4, stemLatex: '第一问' },
            { no: '18(2)', maxScore: 6, stemLatex: '第二问' },
          ],
        });
        expect(splitPaperRes.statusCode).toBe(200);
        const rankPaperSplit = (t: string) =>
          [
            'batches',
            'papers',
            'questions',
            'assignments',
            'submissions',
            'paperItems',
            'paperQuestions',
            'mistakes',
          ].indexOf(t);
        const trackedPaperLocks = lockLog.filter((l) => rankPaperSplit(l.table) >= 0);
        for (let i = 1; i < trackedPaperLocks.length; i++) {
          expect(rankPaperSplit(trackedPaperLocks[i].table)).toBeGreaterThanOrEqual(
            rankPaperSplit(trackedPaperLocks[i - 1].table),
          );
        }

        // 2. Grading result routes lock order: batches -> submissions -> questionResults(asc) -> users(asc) -> mistakes(asc)
        const batchId = randomUUID();
        await db.put('batches', {
          id: batchId,
          ownerId: teacher.id,
          paperId,
          title: '锁序批次',
          published: false,
          showAnswers: false,
          createdAt: at,
        });
        const subId = randomUUID();
        await db.put('submissions', {
          id: subId,
          batchId,
          studentId: stu.id,
          label: '学生卷',
          sourceFiles: [{ key: 's1', mime: 'image/png', name: 's1.png', bytes: 10 }],
          pageCount: 2,
          status: 'done',
          createdAt: at,
          updatedAt: at,
        });

        const rankGrading = (t: string) =>
          ['batches', 'submissions', 'questionResults', 'users', 'mistakes'].indexOf(t);
        const assertGradingLockOrder = () => {
          const tracked = lockLog.filter((l) => rankGrading(l.table) >= 0);
          expect(tracked[0]?.table).toBe('batches');
          // Verify no out-of-order transition (ignoring re-locks of already-held rows inside syncMistake)
          const firstSeen = new Set<string>();
          const acquisitions: Array<{ table: string; id: string }> = [];
          for (const entry of tracked) {
            const key = `${entry.table}:${entry.id}`;
            if (firstSeen.has(key)) continue;
            firstSeen.add(key);
            acquisitions.push(entry);
          }
          for (let i = 1; i < acquisitions.length; i++) {
            const prevRank = rankGrading(acquisitions[i - 1].table);
            const currRank = rankGrading(acquisitions[i].table);
            expect(currRank).toBeGreaterThanOrEqual(prevRank);
            if (currRank === prevRank) {
              expect(acquisitions[i].id >= acquisitions[i - 1].id).toBe(true);
            }
          }
        };

        // 2a. POST /submissions/:id/results
        lockLog.length = 0;
        const add1 = await teacher.req!('POST', `/submissions/${subId}/results`, {
          questionNo: '18(1)',
          page: 1,
          maxScore: 4,
          score: 0,
          verdict: 'wrong',
        });
        expect(add1.statusCode).toBe(201);
        assertGradingLockOrder();

        // 2b. POST /results/:resultId/split
        const r1Id = add1.json().id as string;
        lockLog.length = 0;
        const splitRes = await teacher.req!('POST', `/results/${r1Id}/split`, {
          parts: [
            { questionNo: '18a', maxScore: 2, score: 0, verdict: 'wrong' },
            { questionNo: '18b', maxScore: 2, score: 0, verdict: 'wrong' },
          ],
        });
        expect(splitRes.statusCode).toBe(200);
        assertGradingLockOrder();
        const [r1a, r1b] = splitRes.json() as Array<{ id: string }>;

        // 2c. POST /submissions/:id/results/merge
        lockLog.length = 0;
        const mergeRes = await teacher.req!('POST', `/submissions/${subId}/results/merge`, {
          resultIds: [r1a.id, r1b.id],
          questionNo: '18(1)',
        });
        expect(mergeRes.statusCode).toBe(200);
        assertGradingLockOrder();

        // 2d. DELETE /results/:resultId
        const add2 = await teacher.req!('POST', `/submissions/${subId}/results`, {
          questionNo: '18(2)',
          page: 1,
          maxScore: 6,
          score: 0,
          verdict: 'wrong',
        });
        expect(add2.statusCode).toBe(201);
        lockLog.length = 0;
        const delRes = await teacher.req!('DELETE', `/results/${r1a.id}`);
        expect(delRes.statusCode).toBe(204);
        assertGradingLockOrder();
      } finally {
        lockSpy.mockRestore();
      }
    } finally {
      await app.close();
    }
  });

  it('R2 P0-1 / P1-1 / P2-3: inspectTikzQualityIssue has ZERO false positives on valid M0-A TikZ while still flagging real defects', () => {
    // 1. Multiple math nodes separated by Chinese text (previously broken by greedy $...$ regex)
    expect(
      inspectTikzQualityIssue(`\\begin{tikzpicture}[scale=1, line width=0.8pt]
  \\node[font=\\footnotesize,inner sep=1pt] at (1,2) {$A$};
  \\node[font=\\footnotesize,inner sep=1pt] at (3,2) {时间(s)};
  \\node[font=\\footnotesize,inner sep=1pt] at (5,2) {$B$};
\\end{tikzpicture}`),
    ).toBeNull();

    // 2. Circled numbers outside math alongside multiple math expressions on one line
    expect(
      inspectTikzQualityIssue(`\\begin{tikzpicture}[scale=1]
  \\node at (2,1) {点①到点④之间，$P_{12}$，$a_1$};
\\end{tikzpicture}`),
    ).toBeNull();

    // 3. Escaped currency dollar signs \\$
    expect(
      inspectTikzQualityIssue(`\\begin{tikzpicture}
  \\node at (1,1) {价格\\$10，共\\$20};
\\end{tikzpicture}`),
    ).toBeNull();

    // 4. Function plot with coordinate labels >100 inside \\node text (not physical coordinates)
    expect(
      inspectTikzQualityIssue(`\\begin{tikzpicture}[scale=1, line width=0.8pt]
  \\draw (0,0) -- (6,4) node[above] {$P(200, 150)$};
  \\node at (1.2, 5.4) {$A(0, 120)$};
\\end{tikzpicture}`),
    ).toBeNull();

    // 5. Pure geometric dual-arc figure without labels & single-decimal downscale (scale=0.5)
    expect(
      inspectTikzQualityIssue(`\\begin{tikzpicture}
  \\draw (0,0) arc (0:60:2);
  \\draw (0,0) arc (0:60:3);
\\end{tikzpicture}`),
    ).toBeNull();
    expect(
      inspectTikzQualityIssue(`\\begin{tikzpicture}[scale=0.5]
  \\draw (0,0) -- (150, 120);
\\end{tikzpicture}`),
    ).toBeNull();

    // 6. Real defects MUST still be caught
    expect(inspectTikzQualityIssue('\\begin{tikzpicture}\n\\node {$面积=5$};\n\\end{tikzpicture}')).toContain(
      '数学模式内包含中文或带圈数字',
    );
    expect(inspectTikzQualityIssue('\\begin{tikzpicture}\n\\node {\\(点①\\)};\n\\end{tikzpicture}')).toContain(
      '数学模式内包含中文或带圈数字',
    );
    expect(inspectTikzQualityIssue('\\begin{tikzpicture}\n\\draw (0,0) -- (250, 180);\n\\end{tikzpicture}')).toContain(
      '未归一化超大坐标',
    );
    expect(
      inspectTikzQualityIssue(
        '\\begin{tikzpicture}\n\\filldraw (0,0) -- (2,0) arc (0:120:2) -- cycle;\n\\filldraw (0,0) -- (2,0) arc (120:360:2) -- cycle;\n\\end{tikzpicture}',
      ),
    ).toContain('扇形图缺少');
  });

  it('R2 P0-3 / P0-4 / P2-1: isolates spatial_regions per paper slot across shared pool questions, cleans up on delete/clear/patch, checks part_option_figure & respects vector mode', async () => {
    const db = new MemoryRepositories();
    const { app, storage, createUserAndClient } = await createTestApp(db);
    try {
      const at = new Date().toISOString();
      const teacher = await createUserAndClient('t_iso', 'teacher');
      const paperAId = randomUUID();
      const paperBId = randomUUID();
      const sharedQId = randomUUID();
      const pqAId = randomUUID();
      const pqBId = randomUUID();
      const stemFigKey = `questions/${sharedQId}/figures/stem.png`;
      const partOptKey = `questions/${sharedQId}/figures/part-opt-A.png`;
      const imgBuf = VALID_PNG;
      storage.set(stemFigKey, imgBuf);
      storage.set(partOptKey, imgBuf);
      storage.set(pageKey('paper', paperBId, 1, 'full'), imgBuf);
      storage.set(pageKey('paper', paperBId, 2, 'full'), imgBuf);

      for (const [pid, title] of [
        [paperAId, '试卷 A'],
        [paperBId, '试卷 B'],
      ] as const) {
        await db.put('papers', {
          id: pid,
          ownerId: teacher.id,
          title,
          pageCount: 2,
          sourceFiles: [{ key: `u/${pid}.png`, mime: 'image/png', name: 'p.png', bytes: 10 }],
          status: 'done',
          createdAt: at,
          updatedAt: at,
        });
      }
      await db.put('questions', {
        id: sharedQId,
        ownerId: teacher.id,
        kind: 'written',
        stemLatex: '共享母题',
        figureKind: 'illustration',
        figureImageKey: stemFigKey,
        figureMode: 'image',
        parts: [
          {
            id: 'pt-1',
            partNo: '(1)',
            kind: 'choice',
            maxScore: 4,
            stemLatex: '小问选图',
            structuredOptions: [
              { key: 'A', contentLatex: '', figureSvg: null, figureImageKey: partOptKey },
              { key: 'B', contentLatex: '文本B', figureSvg: null, figureImageKey: null },
            ],
            optionLayout: 'grid-2',
            answerLatex: 'A',
            analysisLatex: '',
            rubric: [],
            figureSvg: null,
            figureImageKey: null,
          },
        ],
        usageCount: 2,
        createdAt: at,
        updatedAt: at,
      });
      for (const [pid, pqId] of [
        [paperAId, pqAId],
        [paperBId, pqBId],
      ] as const) {
        await db.put('paperItems', {
          id: pqId,
          paperId: pid,
          questionId: sharedQId,
          ownerId: teacher.id,
          orderIndex: 0,
          no: '1',
          maxScore: 4,
          createdAt: at,
          updatedAt: at,
        });
        await db.put('paperQuestions', {
          id: pqId,
          paperId: pid,
          questionId: sharedQId,
          ownerId: teacher.id,
          orderIndex: 0,
          no: '1',
          kind: 'written',
          stemLatex: '共享母题',
          figureKind: 'illustration',
          figureImageKey: stemFigKey,
          figureMode: 'image',
          parts: [
            {
              id: 'pt-1',
              partNo: '(1)',
              kind: 'choice',
              maxScore: 4,
              stemLatex: '小问选图',
              structuredOptions: [
                { key: 'A', contentLatex: '', figureSvg: null, figureImageKey: partOptKey },
                { key: 'B', contentLatex: '文本B', figureSvg: null, figureImageKey: null },
              ],
              optionLayout: 'grid-2',
              answerLatex: 'A',
              analysisLatex: '',
              rubric: [],
              figureSvg: null,
              figureImageKey: null,
            },
          ],
          createdAt: at,
          updatedAt: at,
        });
      }

      const dpA = await db.put('documentPages', {
        id: `dp_${randomUUID().replace(/-/g, '')}`,
        ownerType: 'paper',
        ownerId: paperAId,
        pageSetId: paperAId,
        pageIndex: 1,
        widthPx: 1200,
        heightPx: 1600,
        fullImageKey: pageKey('paper', paperAId, 1, 'full'),
        previewImageKey: pageKey('paper', paperAId, 1, 'preview'),
        createdAt: at,
      });
      const dpB = await db.put('documentPages', {
        id: `dp_${randomUUID().replace(/-/g, '')}`,
        ownerType: 'paper',
        ownerId: paperBId,
        pageSetId: paperBId,
        pageIndex: 1,
        widthPx: 1200,
        heightPx: 1600,
        fullImageKey: pageKey('paper', paperBId, 1, 'full'),
        previewImageKey: pageKey('paper', paperBId, 1, 'preview'),
        createdAt: at,
      });

      // Paper A is verified, Paper B has warnings on stem AND part_option_figure
      await db.put('spatialRegions', {
        id: spatialRegionIdFor('question_stem_figure', pqAId, ''),
        documentPageId: dpA.id,
        targetType: 'question_stem_figure',
        targetId: pqAId,
        subKey: '',
        bboxNorm: [100, 100, 400, 400],
        rawReportedPage: 1,
        cropImageKey: stemFigKey,
        cropMode: 'default',
        origin: 'ai',
        verificationStatus: 'verified',
        verificationNote: '',
        createdAt: at,
        updatedAt: at,
      });
      await db.put('spatialRegions', {
        id: spatialRegionIdFor('question_stem_figure', pqBId, ''),
        documentPageId: dpB.id,
        targetType: 'question_stem_figure',
        targetId: pqBId,
        subKey: '',
        bboxNorm: [100, 100, 400, 400],
        rawReportedPage: 1,
        cropImageKey: stemFigKey,
        cropMode: 'default',
        origin: 'ai',
        verificationStatus: 'page_mismatch_warning',
        verificationNote: '卷B错页',
        createdAt: at,
        updatedAt: at,
      });
      await db.put('spatialRegions', {
        id: spatialRegionIdFor('part_option_figure', pqBId, 'pt-1:A'),
        documentPageId: dpB.id,
        targetType: 'part_option_figure',
        targetId: pqBId,
        subKey: 'pt-1:A',
        bboxNorm: [100, 450, 300, 650],
        rawReportedPage: 1,
        cropImageKey: partOptKey,
        cropMode: 'option',
        origin: 'ai',
        verificationStatus: 'page_mismatch_warning',
        verificationNote: '小问选项A错页',
        createdAt: at,
        updatedAt: at,
      });

      // 1. Paper A preflight has ZERO warnings (no bleed from Paper B!)
      const preA = (await teacher.req!('GET', `/papers/${paperAId}/export-preflight`)).json();
      expect(preA.issues.filter((i: { warningCode?: string }) => Boolean(i.warningCode))).toHaveLength(0);

      // 2. Paper B preflight flags BOTH stem AND part_option_figure warnings (R2 P2-1)
      const preB = (await teacher.req!('GET', `/papers/${paperBId}/export-preflight`)).json();
      expect(
        preB.issues.some((i: { target: string; warningCode?: string }) => i.target === 'stem' && i.warningCode === 'page_mismatch_warning'),
      ).toBe(true);
      expect(
        preB.issues.some((i: { target: string; optionKey?: string; warningCode?: string }) => i.target === 'part_option' && i.optionKey === 'A' && i.warningCode === 'page_mismatch_warning'),
      ).toBe(true);

      // 3. Switching Paper B's question to valid vector mode suppresses backup-raster stem warning
      await db.put('paperQuestions', {
        ...(await db.get('paperQuestions', pqBId))!,
        figureMode: 'svg',
        figureSvg: CLEAN_SVG,
      });
      const preBVec = (await teacher.req!('GET', `/papers/${paperBId}/export-preflight`)).json();
      expect(
        preBVec.issues.some((i: { target: string; warningCode?: string }) => i.target === 'stem' && i.warningCode === 'page_mismatch_warning'),
      ).toBe(false);
      // Restore image mode for cleanup test
      await db.put('paperQuestions', {
        ...(await db.get('paperQuestions', pqBId))!,
        figureMode: 'image',
        figureSvg: null,
      });

      // 4. Deleting Paper A MUST NOT destroy Paper B's spatial_regions!
      const delA = await teacher.req!('DELETE', `/papers/${paperAId}`);
      expect(delA.statusCode).toBe(204);
      expect(await db.list('spatialRegions', { targetId: pqAId })).toHaveLength(0);
      expect(await db.list('spatialRegions', { targetId: pqBId })).toHaveLength(2);

      // 5. Clearing part option figure & stem figure on Paper B cleans up spatial_regions in-tx
      const delPartOpt = await teacher.req!(
        'DELETE',
        `/papers/${paperBId}/questions/${pqBId}/options/A/figure?partId=pt-1`,
      );
      expect(delPartOpt.statusCode).toBe(200);
      expect(
        (await db.list('spatialRegions', { targetId: pqBId })).some((r) => r.targetType === 'part_option_figure'),
      ).toBe(false);

      const delStem = await teacher.req!('DELETE', `/papers/${paperBId}/questions/${pqBId}/figure`);
      expect(delStem.statusCode).toBe(200);
      expect(await db.list('spatialRegions', { targetId: pqBId })).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('R1 P1-2: locks historical-questionId mistakes in ascending ID order and cleans merged student mistake when deleting legacy questionId=null result', async () => {
    const db = new MemoryRepositories();
    const { app, createUserAndClient } = await createTestApp(db);
    try {
      const at = new Date().toISOString();
      const teacher = await createUserAndClient('t_hist_lock', 'teacher');
      const stu = await createUserAndClient('s_hist_lock', 'student');
      const q1Id = randomUUID();
      await db.put('questions', {
        id: q1Id,
        ownerId: teacher.id,
        stemLatex: '历史题 Q1',
        createdAt: at,
        updatedAt: at,
      });

      const batch1Id = randomUUID();
      const batch2Id = randomUUID();
      const sub1Id = randomUUID();
      const sub2Id = randomUUID();
      const rLegacyId = randomUUID();
      const rOtherId = randomUUID();
      for (const [bid, sid, title] of [
        [batch1Id, sub1Id, '批次1'],
        [batch2Id, sub2Id, '批次2'],
      ] as const) {
        await db.put('batches', { id: bid, ownerId: teacher.id, title, published: true, createdAt: at });
        await db.put('submissions', {
          id: sid,
          batchId: bid,
          studentId: stu.id,
          label: 's_hist_lock',
          sourceFiles: [{ key: `s/${sid}.png`, mime: 'image/png', name: 's.png', bytes: 10 }],
          status: 'done',
          createdAt: at,
          updatedAt: at,
        });
      }
      // Legacy result has questionId: null, only teacher mistake M_t remembers questionId: q1Id!
      await db.put('questionResults', {
        id: rLegacyId,
        submissionId: sub1Id,
        questionId: null,
        questionNo: '1',
        orderIndex: 0,
        verdict: 'wrong',
        score: 0,
        maxScore: 5,
        status: 'ok',
        updatedAt: at,
      });
      await db.put('questionResults', {
        id: rOtherId,
        submissionId: sub2Id,
        questionId: q1Id,
        questionNo: '1',
        orderIndex: 0,
        verdict: 'wrong',
        score: 0,
        maxScore: 5,
        status: 'ok',
        updatedAt: at,
      });

      // Student mistake has LOWER id ('0000...') than teacher mistake ('ffff...') to catch reverse-order locking!
      const studentMistakeId = '00000000-0000-4000-8000-000000000001';
      const teacherMistakeId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
      await db.put('mistakes', {
        id: teacherMistakeId,
        ownerId: teacher.id,
        questionId: q1Id,
        questionResultId: rLegacyId,
        title: '教师错题',
        stemLatex: '历史题 Q1',
        createdAt: at,
        updatedAt: at,
      });
      await db.put('mistakes', {
        id: studentMistakeId,
        ownerId: stu.id,
        questionId: q1Id,
        questionResultId: rOtherId,
        historyResultIds: [rLegacyId, rOtherId],
        title: '学生归并错题',
        stemLatex: '历史题 Q1',
        createdAt: at,
        updatedAt: at,
      });

      const lockedMistakeIds: string[] = [];
      const origLock = MemoryRepositories.prototype.lock;
      const lockSpy = vi.spyOn(MemoryRepositories.prototype, 'lock').mockImplementation(async function (
        this: MemoryRepositories,
        table,
        id,
      ) {
        if (table === 'mistakes') lockedMistakeIds.push(id);
        return origLock.call(this, table, id);
      });
      try {
        const res = await teacher.req!('DELETE', `/results/${rLegacyId}`);
        expect(res.statusCode).toBe(204);
      } finally {
        lockSpy.mockRestore();
      }

      // First two mistake locks MUST be ascending (studentMistakeId < teacherMistakeId)
      const firstStudentIdx = lockedMistakeIds.indexOf(studentMistakeId);
      const firstTeacherIdx = lockedMistakeIds.indexOf(teacherMistakeId);
      expect(firstStudentIdx).toBeGreaterThanOrEqual(0);
      expect(firstTeacherIdx).toBeGreaterThan(firstStudentIdx);

      // Teacher mistake deleted AND rLegacyId pruned from merged student mistake's historyResultIds!
      expect(await db.get('mistakes', teacherMistakeId)).toBeUndefined();
      const liveStudentM = await db.get('mistakes', studentMistakeId);
      expect(liveStudentM?.historyResultIds).toEqual([rOtherId]);
    } finally {
      await app.close();
    }
  });

  it('R1 P1-3: cross-batch student mistake figure auth allows authoritative pool figure when another batch is visible and NEVER leaks withdrawn batch crop', async () => {
    const db = new MemoryRepositories();
    const { app, storage, createUserAndClient } = await createTestApp(db);
    try {
      const at = new Date().toISOString();
      const teacher = await createUserAndClient('t_stu_cross', 'teacher');
      const stu = await createUserAndClient('s_stu_cross', 'student');

      const q1Id = randomUUID();
      const poolFigKey = `questions/${q1Id}/figures/pool-authoritative.png`;
      const batchBSlotKey = `questions/${q1Id}/figures/batch-b-slot.png`;
      const withdrawnSecretKey = `questions/${q1Id}/figures/withdrawn-batch-a-secret.png`;

      const poolBytes = Buffer.concat([VALID_PNG, Buffer.from('POOL_AUTH')]);
      const batchBBytes = Buffer.concat([VALID_PNG, Buffer.from('BATCH_B')]);
      const withdrawnBytes = Buffer.concat([VALID_PNG, Buffer.from('SECRET_A')]);
      storage.set(poolFigKey, poolBytes);
      storage.set(batchBSlotKey, batchBBytes);
      storage.set(withdrawnSecretKey, withdrawnBytes);

      await db.put('questions', {
        id: q1Id,
        ownerId: teacher.id,
        stemLatex: '跨批次母题 Q1',
        figureImageKey: poolFigKey,
        createdAt: at,
        updatedAt: at,
      });

      const paperBId = randomUUID();
      const pqBId = randomUUID();
      await db.put('papers', {
        id: paperBId,
        ownerId: teacher.id,
        title: '已发还卷 B',
        status: 'done',
        createdAt: at,
        updatedAt: at,
      });
      await db.put('paperQuestions', {
        id: pqBId,
        paperId: paperBId,
        questionId: q1Id,
        ownerId: teacher.id,
        orderIndex: 0,
        no: '1',
        stemLatex: '跨批次母题 Q1',
        figureImageKey: batchBSlotKey,
        createdAt: at,
        updatedAt: at,
      });

      // Batch B is published (visible); Batch A is withdrawn (published: false)
      const batchBId = randomUUID();
      const batchAId = randomUUID();
      const subBId = randomUUID();
      const subAId = randomUUID();
      const qrBId = randomUUID();
      const qrAId = randomUUID();
      await db.put('batches', { id: batchBId, ownerId: teacher.id, paperId: paperBId, title: '批次B', published: true, createdAt: at });
      await db.put('batches', { id: batchAId, ownerId: teacher.id, title: '撤回批次A', published: false, createdAt: at });
      await db.put('submissions', { id: subBId, batchId: batchBId, studentId: stu.id, label: 's_stu_cross', sourceFiles: [{ key: 's/b.png', mime: 'image/png', name: 'b.png', bytes: 10 }], status: 'done', createdAt: at, updatedAt: at });
      await db.put('submissions', { id: subAId, batchId: batchAId, studentId: stu.id, label: 's_stu_cross', sourceFiles: [{ key: 's/a.png', mime: 'image/png', name: 'a.png', bytes: 10 }], status: 'done', createdAt: at, updatedAt: at });
      await db.put('questionResults', {
        id: qrBId,
        submissionId: subBId,
        paperQuestionId: pqBId,
        questionId: q1Id,
        questionNo: '1',
        orderIndex: 0,
        verdict: 'correct',
        score: 5,
        maxScore: 5,
        status: 'ok',
        updatedAt: at,
      });
      await db.put('questionResults', {
        id: qrAId,
        submissionId: subAId,
        questionId: q1Id,
        questionNo: '1',
        orderIndex: 0,
        verdict: 'wrong',
        score: 0,
        maxScore: 5,
        status: 'ok',
        updatedAt: at,
      });

      // Case A: Mistake only links withdrawn Batch A (student got Q1 right in visible Batch B) ->
      // must return 200 with ONLY authoritative pool figure (never withdrawnSecretKey)!
      const mOnlyA = await db.put('mistakes', {
        id: randomUUID(),
        ownerId: stu.id,
        questionId: q1Id,
        questionResultId: qrAId,
        historyResultIds: [qrAId],
        title: '仅撤回批次错题',
        stemLatex: '跨批次母题 Q1',
        figureImageKey: withdrawnSecretKey,
        createdAt: at,
        updatedAt: at,
      });
      const resA = await stu.req!('GET', `/student/mistakes/${mOnlyA.id}/figure`);
      expect(resA.statusCode).toBe(200);
      expect(resA.rawPayload.equals(poolBytes)).toBe(true);
      expect(resA.rawPayload.includes(Buffer.from('SECRET_A'))).toBe(false);

      // Replace mOnlyA with merged mistake (unique on ownerId + questionResultId)
      await db.remove('mistakes', mOnlyA.id);

      // Case B: Merged mistake links visible Batch B + withdrawn newer Batch A (which overwrote m.figureImageKey with withdrawnSecretKey) ->
      // falling back to Batch B must return Batch B's slot figure (never withdrawnSecretKey)!
      const mMerged = await db.put('mistakes', {
        id: randomUUID(),
        ownerId: stu.id,
        questionId: q1Id,
        questionResultId: qrAId,
        historyResultIds: [qrBId, qrAId],
        title: '归并错题',
        stemLatex: '跨批次母题 Q1',
        figureImageKey: withdrawnSecretKey,
        createdAt: at,
        updatedAt: at,
      });
      const resB = await stu.req!('GET', `/student/mistakes/${mMerged.id}/figure`);
      expect(resB.statusCode).toBe(200);
      expect(resB.rawPayload.equals(batchBBytes)).toBe(true);
      expect(resB.rawPayload.includes(Buffer.from('SECRET_A'))).toBe(false);
    } finally {
      await app.close();
    }
  });
});

describe.skipIf(!pgUrl)('Real PG16: concurrent deadlock-freedom (P0-1 & P0-2) and Admin SQL pushdown deepStrictEqual equivalence (P1-6)', () => {
  it('runs concurrent paper split vs question edits and concurrent grading split/merge/add/delete vs result PATCH/bulk mistakes with ZERO PG 40P01 deadlocks', async () => {
    await migrate(pgUrl!);
    const db = pgFromEnv({ DATABASE_URL: pgUrl });
    const { app, createUserAndClient } = await createTestApp(db);
    const createdUserIds: string[] = [];
    try {
      const at = new Date().toISOString();
      const suffix = randomUUID().slice(0, 8);
      const teacher = await createUserAndClient(`pg_t_c_${suffix}`, 'teacher');
      const stu = await createUserAndClient(`pg_s_c_${suffix}`, 'student');
      createdUserIds.push(teacher.id, stu.id);

        // --- Part A: P0-1 concurrent paper-question split vs pool question PATCH ---
        const paperId = randomUUID();
        await db.put('papers', {
          id: paperId,
          ownerId: teacher.id,
          title: 'PG并发拆题卷',
          sourceFiles: [{ key: 'p.png', mime: 'image/png', name: 'p.png', bytes: 10 }],
          status: 'done',
          createdAt: at,
          updatedAt: at,
        });
        const existingPoolReuseId = randomUUID();
        await db.put('questions', {
          id: existingPoolReuseId,
          ownerId: teacher.id,
          poolStatus: 'verified',
          kind: 'written',
          stemLatex: '复用第二问内容',
          usageCount: 1,
          createdAt: at,
          updatedAt: at,
        });
        const splitPairs: Array<{ pqId: string; qId: string; mId: string; idx: number }> = [];
        for (let i = 0; i < 4; i++) {
          const qId = randomUUID();
          const pqId = randomUUID();
          await db.put('questions', {
            id: qId,
            ownerId: teacher.id,
            stemLatex: `待拆分题目 ${i}`,
            usageCount: 1,
            createdAt: at,
            updatedAt: at,
          });
          await db.put('paperItems', {
            id: pqId,
            paperId,
            questionId: qId,
            ownerId: teacher.id,
            orderIndex: i,
            no: String(i + 1),
            maxScore: 10,
            createdAt: at,
            updatedAt: at,
          });
          await db.put('paperQuestions', {
            id: pqId,
            paperId,
            questionId: qId,
            ownerId: teacher.id,
            orderIndex: i,
            no: String(i + 1),
            stemLatex: `待拆分题目 ${i}`,
            createdAt: at,
            updatedAt: at,
          });
          const mId = randomUUID();
          await db.put('mistakes', {
            id: mId,
            ownerId: teacher.id,
            questionId: qId,
            paperQuestionId: pqId,
            title: `第 ${i + 1} 题`,
            stemLatex: `待拆分题目 ${i}`,
            createdAt: at,
            updatedAt: at,
          });
          splitPairs.push({ pqId, qId, mId, idx: i });
        }

        // Fire concurrent splits + pool question edits + bulk mistake toggles simultaneously on real PG16
        const p01Responses = await Promise.all([
          ...splitPairs.map(({ pqId, idx }) =>
            teacher.req!('POST', `/paper-questions/${pqId}/split`, {
              parts: [
                { no: `${idx + 1}(1)`, maxScore: 4, stemLatex: `拆问${idx}-1` },
                { no: `${idx + 1}(2)`, maxScore: 6, stemLatex: '复用第二问内容' },
              ],
            }),
          ),
          ...splitPairs.map(({ qId, idx }) =>
            teacher.req!('PATCH', `/questions/${qId}`, {
              analysisLatex: `并发解析更新 ${idx}`,
            }),
          ),
          teacher.req!('POST', '/mistakes/bulk', {
            ids: splitPairs.map((p) => p.mId),
            action: 'favorite',
          }),
        ]);
        for (const res of p01Responses) {
          // Every response must be a clean 2xx or expected 4xx conflict — NEVER 500 deadlock!
          expect(res.statusCode).toBeLessThan(500);
        }

        // --- Part B: P0-2 concurrent grading results add / split / merge / delete vs PATCH & bulk mistakes ---
        const batchId = randomUUID();
        const classId = randomUUID();
        await db.put('classes', {
          id: classId,
          ownerId: teacher.id,
          name: '并发班',
          code: String(Math.floor(100000 + Math.random() * 900000)),
          createdAt: at,
        });
        await db.put('batches', {
          id: batchId,
          ownerId: teacher.id,
          classId,
          title: 'PG并发批改批次',
          published: true,
          showAnswers: true,
          createdAt: at,
        });
        const asgnId = randomUUID();
        await db.put('assignments', {
          id: asgnId,
          ownerId: teacher.id,
          classId,
          batchId,
          title: 'PG并发作业',
          description: '',
          dueAt: null,
          status: 'closed',
          createdAt: at,
          updatedAt: at,
        });
        const subId = randomUUID();
        await db.put('submissions', {
          id: subId,
          batchId,
          studentId: stu.id,
          label: '学生卷',
          sourceFiles: [{ key: 'sub.png', mime: 'image/png', name: 'sub.png', bytes: 10 }],
          pageCount: 2,
          status: 'done',
          createdAt: at,
          updatedAt: at,
        });
        await db.put('assignmentSubmissions', {
          id: randomUUID(),
          assignmentId: asgnId,
          studentId: stu.id,
          submissionId: subId,
          revision: 1,
          state: 'returned',
          files: [],
          note: '',
          submittedAt: at,
          returnedAt: at,
          updatedAt: at,
        });

        const seededRIds: string[] = [];
        for (let i = 0; i < 6; i++) {
          const rId = randomUUID();
          await db.put('questionResults', {
            id: rId,
            submissionId: subId,
            orderIndex: i,
            questionNo: String(i + 1),
            page: 1,
            verdict: 'wrong',
            score: 0,
            maxScore: 4,
            status: 'ok',
            updatedAt: at,
          });
          await db.put('mistakes', {
            id: randomUUID(),
            ownerId: teacher.id,
            questionResultId: rId,
            title: `第 ${i + 1} 题`,
            stemLatex: `题 ${i + 1}`,
            createdAt: at,
            updatedAt: at,
          });
          await db.put('mistakes', {
            id: randomUUID(),
            ownerId: stu.id,
            questionResultId: rId,
            title: `第 ${i + 1} 题`,
            stemLatex: `题 ${i + 1}`,
            historyResultIds: [rId],
            createdAt: at,
            updatedAt: at,
          });
          seededRIds.push(rId);
        }

        const p02Responses = await Promise.all([
          teacher.req!('POST', `/submissions/${subId}/results`, {
            questionNo: '99',
            page: 1,
            maxScore: 5,
            score: 0,
            verdict: 'wrong',
          }),
          teacher.req!('POST', `/results/${seededRIds[0]}/split`, {
            parts: [
              { questionNo: '1(1)', maxScore: 2, score: 0, verdict: 'wrong' },
              { questionNo: '1(2)', maxScore: 2, score: 0, verdict: 'wrong' },
            ],
          }),
          teacher.req!('POST', `/submissions/${subId}/results/merge`, {
            resultIds: [seededRIds[2], seededRIds[3]],
            questionNo: '3-4',
          }),
          teacher.req!('DELETE', `/results/${seededRIds[5]}`),
          teacher.req!('PATCH', `/results/${seededRIds[1]}`, {
            verdict: 'partial',
            score: 2,
            comment: '并发修改分数',
          }),
          teacher.req!('PATCH', `/results/${seededRIds[4]}`, {
            verdict: 'correct',
            score: 4,
            comment: '并发改为正确',
          }),
        ]);
        for (const res of p02Responses) {
          expect(res.statusCode).toBeLessThan(500);
        }
      } finally {
        for (const uid of createdUserIds) {
          await db.remove('users', uid).catch(() => {});
        }
        await app.close();
        await db.close();
      }
  }, 40_000);

  it('Track 2 P1-6: /api/admin/overview and /api/admin/users PG16 SQL pushdown avoids full-table questionResults list and is 100% deepStrictEqual to JS reference aggregation', async () => {
    await migrate(pgUrl!);
    const db = pgFromEnv({ DATABASE_URL: pgUrl });
    const { app, createUserAndClient } = await createTestApp(db);
    const createdUserIds: string[] = [];
    try {
      const at = '2026-04-10T08:00:00.000Z';
      const suffix = randomUUID().slice(0, 8);
      const adminUser = await createUserAndClient(`pg_adm_${suffix}`, 'admin', { createdAt: at });
      const t1 = await createUserAndClient(`pg_t1_${suffix}`, 'teacher', { createdAt: at });
      const t2 = await createUserAndClient(`pg_t2_${suffix}`, 'teacher', { createdAt: at });
      const s1 = await createUserAndClient(`pg_s1_${suffix}`, 'student', { createdAt: at });
      const dis = await createUserAndClient(`pg_dis_${suffix}`, 'student', { disabled: true, createdAt: at });
      createdUserIds.push(adminUser.id, t1.id, t2.id, s1.id, dis.id);

      // Providers
      await db.put('providers', {
        id: randomUUID(),
        ownerId: adminUser.id,
        name: 'Shared OpenAI',
        api: 'openai-responses',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4.1',
        embeddingModel: null,
        encryptedKey: 'enc',
        shared: true,
        inputCost: 2,
        outputCost: 8,
        createdAt: at,
      });
      await db.put('providers', {
        id: randomUUID(),
        ownerId: t1.id,
        name: 'Private Google',
        api: 'google-generative-ai',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-2.5-pro',
        embeddingModel: null,
        encryptedKey: 'enc',
        shared: false,
        inputCost: 1.25,
        outputCost: 5,
        createdAt: at,
      });

      // Classes, papers, batches, assignments, submissions, mistakes
      const clsId = randomUUID();
      await db.put('classes', {
        id: clsId,
        ownerId: t1.id,
        name: '高一1班',
        code: String(Math.floor(100000 + Math.random() * 900000)),
        createdAt: at,
      });
        const paperId = randomUUID();
        await db.put('papers', {
          id: paperId,
          ownerId: t1.id,
          title: '月考卷',
          sourceFiles: [{ key: 'k1', mime: 'image/png', name: 'k1.png', bytes: 10 }],
          status: 'done',
          createdAt: at,
          updatedAt: at,
        });
        const b1 = await db.put('batches', {
          id: randomUUID(),
          ownerId: t1.id,
          classId: clsId,
          paperId,
          title: '批次1',
          createdAt: at,
        });
        const b2 = await db.put('batches', {
          id: randomUUID(),
          ownerId: t2.id,
          title: '批次2',
          createdAt: at,
        });
        await db.put('assignments', {
          id: randomUUID(),
          ownerId: t1.id,
          classId: clsId,
          batchId: b1.id,
          title: '作业1',
          description: '',
          dueAt: null,
          status: 'open',
          createdAt: at,
          updatedAt: at,
        });
        const sub1 = await db.put('submissions', {
          id: randomUUID(),
          batchId: b1.id,
          studentId: s1.id,
          label: '答卷1',
          sourceFiles: [{ key: 's1', mime: 'image/png', name: 's1.png', bytes: 10 }],
          status: 'done',
          createdAt: at,
          updatedAt: at,
        });
        const sub2 = await db.put('submissions', {
          id: randomUUID(),
          batchId: b2.id,
          label: '答卷2',
          sourceFiles: [{ key: 's2', mime: 'image/png', name: 's2.png', bytes: 10 }],
          status: 'done',
          createdAt: at,
          updatedAt: at,
        });

        // QuestionResults covering: shared callId dedup, extraCalls, legacy aiMeta without callId, and null aiMeta
        const qr1Id = `qr-${suffix}-01`;
        const qr2Id = `qr-${suffix}-02`;
        const qr3Id = `qr-${suffix}-03`;
        const qr4Id = `qr-${suffix}-04`;
        const sharedCallId = `call-shared-${suffix}`;
        const extraCallId = `call-extra-${suffix}`;
        await db.put('questionResults', {
          id: qr1Id,
          submissionId: sub1.id,
          orderIndex: 0,
          questionNo: '1',
          page: 1,
          verdict: 'wrong',
          score: 0,
          maxScore: 5,
          status: 'ok',
          aiMeta: {
            callId: sharedCallId,
            model: 'gpt-4.1',
            durationMs: 1200,
            inputTokens: 1000,
            outputTokens: 250,
            costUsd: 0.0125,
            extraCalls: [
              { callId: extraCallId, durationMs: 500, inputTokens: 300, outputTokens: 100, costUsd: 0.004 },
            ],
          },
          updatedAt: at,
        });
        await db.put('questionResults', {
          id: qr2Id,
          submissionId: sub1.id,
          orderIndex: 1,
          questionNo: '2',
          page: 1,
          verdict: 'correct',
          score: 5,
          maxScore: 5,
          status: 'ok',
          // Duplicate callId + duplicate extraCall -> must be deduplicated cleanly!
          aiMeta: {
            callId: sharedCallId,
            model: 'gpt-4.1',
            durationMs: 1200,
            inputTokens: 1000,
            outputTokens: 250,
            costUsd: 0.0125,
            extraCalls: [
              { callId: extraCallId, durationMs: 500, inputTokens: 300, outputTokens: 100, costUsd: 0.004 },
            ],
          },
          updatedAt: at,
        });
        // Legacy aiMeta (no callId)
        await db.put('questionResults', {
          id: qr3Id,
          submissionId: sub2.id,
          orderIndex: 0,
          questionNo: '1',
          page: 1,
          verdict: 'wrong',
          score: 0,
          maxScore: 5,
          status: 'ok',
          aiMeta: {
            model: 'legacy-m',
            durationMs: 800,
            inputTokens: 500,
            outputTokens: 120,
            costUsd: 0.003,
          },
          updatedAt: at,
        });
        // Duplicate legacy aiMeta on same submission -> deduplicated!
        await db.put('questionResults', {
          id: qr4Id,
          submissionId: sub2.id,
          orderIndex: 1,
          questionNo: '2',
          page: 1,
          verdict: 'partial',
          score: 2,
          maxScore: 5,
          status: 'ok',
          aiMeta: {
            model: 'legacy-m',
            durationMs: 800,
            inputTokens: 500,
            outputTokens: 120,
            costUsd: 0.003,
          },
          updatedAt: at,
        });

        const m1 = await db.put('mistakes', {
          id: randomUUID(),
          ownerId: t1.id,
          questionResultId: qr1Id,
          title: '第 1 题',
          stemLatex: '化简 $x^2-1$',
          createdAt: at,
          updatedAt: at,
        });
        await db.put('mistakes', {
          id: randomUUID(),
          ownerId: s1.id,
          title: '学生错题',
          stemLatex: '解方程',
          createdAt: at,
          updatedAt: at,
        });

        // Trigger one runtime aux AI call for t1 (records into auxAiUsageByUser: +550 tokens, +0.0025 USD)
        const hintRes = await t1.req!('POST', `/mistakes/${m1.id}/hint`, {
          studentAttempt: '我不知道怎么分解',
        });
        expect(hintRes.statusCode).toBe(200);

        // Spy on PgRepositories.prototype.list to guarantee NO full-table questionResults/submissions/batches list!
        const listTablesCalled: string[] = [];
        const origList = PgRepositories.prototype.list;
        const spy = vi.spyOn(PgRepositories.prototype, 'list').mockImplementation(function (
          this: PgRepositories,
          table,
          filter,
        ) {
          listTablesCalled.push(table);
          return origList.call(this, table, filter);
        });

        let overviewJson: unknown;
        let usersJson: unknown;
        try {
          const ovRes = await adminUser.req!('GET', '/admin/overview');
          expect(ovRes.statusCode).toBe(200);
          overviewJson = ovRes.json();

          const usRes = await adminUser.req!('GET', '/admin/users');
          expect(usRes.statusCode).toBe(200);
          usersJson = usRes.json();
        } finally {
          spy.mockRestore();
        }

        // Prove zero full-table pulls of questionResults / submissions / batches / mistakes!
        expect(listTablesCalled).not.toContain('questionResults');
        expect(listTablesCalled).not.toContain('submissions');
        expect(listTablesCalled).not.toContain('batches');
        expect(listTablesCalled).not.toContain('mistakes');

        // Now compute the exact JS reference result on the exact same PG16 data and assert 100% deepStrictEqual!
        const [users, providers, classCount, paperCount, batches, assignmentCount, submissions, results, mistakes] =
          await Promise.all([
            db.list('users'),
            db.list('providers'),
            countRows(db, 'classes'),
            countRows(db, 'papers'),
            db.list('batches'),
            countRows(db, 'assignments'),
            db.list('submissions'),
            db.list('questionResults'),
            listLite(db, 'mistakes'),
          ]);

        const expectedAux = new Map([[t1.id, { totalTokens: 550, estimatedCostUsd: 0.0025 }]]);
        const refAi = aggregateAiUsage({
          users,
          batches,
          submissions,
          results,
          auxAiUsageByUser: expectedAux,
        });

        const byKind: Record<string, number> = {};
        for (const p of providers) byKind[p.api] = (byKind[p.api] ?? 0) + 1;
        const expectedOverview = {
          users: {
            total: users.length,
            admins: users.filter((u) => u.role === 'admin').length,
            teachers: users.filter((u) => u.role === 'teacher').length,
            students: users.filter((u) => u.role === 'student').length,
            active: users.filter((u) => !u.disabled).length,
            disabled: users.filter((u) => u.disabled).length,
          },
          engines: {
            total: providers.length,
            shared: providers.filter((p) => p.shared).length,
            private: providers.filter((p) => !p.shared).length,
            byKind,
          },
          teaching: {
            classes: classCount,
            papers: paperCount,
            batches: batches.length,
            assignments: assignmentCount,
            submissions: submissions.length,
            mistakes: mistakes.length,
          },
          usage: refAi.total,
          brand: (overviewJson as { brand: unknown }).brand,
        };
        expect(overviewJson).toStrictEqual(expectedOverview);

        const ownerByBatch = new Map(batches.map((b) => [b.id, b.ownerId]));
        const expectedUsers = users.map((u) => {
          const usage = refAi.byUser.get(u.id) ?? { totalTokens: 0, estimatedCostUsd: 0 };
          return {
            ...userSchema.parse(u),
            stats: {
              batches: batches.filter((b) => b.ownerId === u.id).length,
              submissions: submissions.filter((s) => ownerByBatch.get(s.batchId) === u.id).length,
              mistakes: mistakes.filter((m) => m.ownerId === u.id).length,
              totalTokens: usage.totalTokens,
              estimatedCostUsd: usage.estimatedCostUsd,
            },
          };
        });
        expect(usersJson).toStrictEqual(expectedUsers);
      } finally {
        for (const uid of createdUserIds) {
          await db.remove('users', uid).catch(() => {});
        }
        await app.close();
        await db.close();
      }
  }, 40_000);
});
