import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { MemoryRepositories } from '@hongbi/db';
import { PyToolsClient } from '@hongbi/grading-core';
import { bootstrapWorkerRecovery, LocalEvents, Workflow } from './index.js';
import type { Job } from './workflow.js';

const PNG_1X1_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRX0AAAAASUVORK5CYII=';

describe('M0-B Worker regressions: spatial provenance persistence, fullLatex sync & startup recovery ordering', () => {
  it('persists document_pages + spatial_regions during paper extraction, feeds full-res pages, and syncs papers.fullLatex with normalized choice options', async () => {
    const db = new MemoryRepositories();
    const storage = new Map<string, Buffer>();
    const events = new LocalEvents();
    const py = new PyToolsClient('http://unused');
    const at = new Date().toISOString();

    const teacherId = randomUUID();
    await db.put('users', {
      id: teacherId,
      username: 'teacher_spatial',
      role: 'teacher',
      passwordHash: '',
      prefs: {},
      createdAt: at,
    });

    const fullPage1 = Buffer.from(PNG_1X1_B64, 'base64');
    const previewPage1 = Buffer.from(PNG_1X1_B64, 'base64');
    // Distinct base64 marker for full vs preview so we prove extract uses 'full'
    const fullMarkerB64 = Buffer.concat([fullPage1, Buffer.from('FULL1')]).toString('base64');
    const previewMarkerB64 = Buffer.concat([previewPage1, Buffer.from('PREV1')]).toString('base64');
    const fullMarker2B64 = Buffer.concat([fullPage1, Buffer.from('FULL2')]).toString('base64');
    const previewMarker2B64 = Buffer.concat([previewPage1, Buffer.from('PREV2')]).toString('base64');

    vi.spyOn(py, 'render').mockResolvedValue({
      page_count: 2,
      pages: [
        {
          page: 1,
          width: 1697,
          height: 2400,
          rotation: 0,
          matrix: [2, 0, 0, 2, 0, 0],
          full: fullMarkerB64,
          preview: previewMarkerB64,
        },
        {
          page: 2,
          width: 1697,
          height: 2400,
          rotation: 0,
          matrix: [2, 0, 0, 2, 0, 0],
          full: fullMarker2B64,
          preview: previewMarker2B64,
        },
      ],
    });
    vi.spyOn(py, 'cleanIllustrationCrop').mockRejectedValue(new Error('offline'));

    const seenExtractedPageData: string[] = [];
    const wf = new Workflow({
      db,
      py,
      events,
      storage: {
        get: async (k) => {
          const val = storage.get(k);
          if (!val) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          return val;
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
      client: () => async (req) => {
        for (const p of req.pages) seenExtractedPageData.push(p.data);
        return {
          questions: [
            {
              no: '2',
              kind: 'choice',
              maxScore: 3,
              // Narration + shell options that normalizeChoiceOptions strips -> papers.fullLatex must match normalized output!
              stemLatex: '下列四个节气图标中，是轴对称图形的是（ ）（图中给出 A、B、C、D 四幅图案。）',
              optionsJson: ['A', 'B', 'C', 'D'],
              figureKind: 'illustration',
              page: 1,
              figure_page: 1,
              figure_bbox: [100, 150, 880, 360],
            },
            {
              no: '5',
              kind: 'written',
              maxScore: 6,
              stemLatex: '（跨页题）如图，求线段 $CD$ 的长。',
              page: 1,
              figurePage: 2,
              figureBbox: [200, 100, 760, 460],
              figureKind: 'illustration',
            },
          ],
        };
      },
    });

    const srcKey = 'uploads/two-page.pdf';
    storage.set(srcKey, Buffer.from('%PDF-1.4 stub'));
    const paper = await db.put('papers', {
      id: randomUUID(),
      ownerId: teacherId,
      title: '双页测试卷',
      subject: '数学',
      sourceFiles: [{ key: srcKey, mime: 'application/pdf', name: 'two-page.pdf', bytes: 12 }],
      status: 'queued',
      createdAt: at,
      updatedAt: at,
    });

    await wf.run({ type: 'extract_paper', id: paper.id });

    // 1. Paper extraction passed full-resolution images to vision model
    expect(seenExtractedPageData).toEqual([fullMarkerB64, fullMarker2B64]);

    // 2. document_pages persisted with exact width/height/matrix/keys
    const docPages = (await db.list('documentPages', { ownerType: 'paper', ownerId: paper.id })).sort(
      (a, b) => a.pageIndex - b.pageIndex,
    );
    expect(docPages).toHaveLength(2);
    expect(docPages[0]).toMatchObject({
      pageIndex: 1,
      widthPx: 1697,
      heightPx: 2400,
      pdfMatrix: [2, 0, 0, 2, 0, 0],
    });
    expect(docPages[1]).toMatchObject({
      pageIndex: 2,
      widthPx: 1697,
      heightPx: 2400,
    });

    // 3. spatial_regions persisted (slot-scoped by paperQuestion.id!) with cross-page Q5 linked to Page 2
    const pqs = (await db.list('paperQuestions', { paperId: paper.id })).sort(
      (a, b) => a.orderIndex - b.orderIndex,
    );
    expect(pqs).toHaveLength(2);
    const q5 = pqs.find((q) => q.no === '5')!;
    const q5Regions = await db.list('spatialRegions', { targetId: q5.id });
    expect(q5Regions).toHaveLength(1);
    expect(q5Regions[0]).toMatchObject({
      documentPageId: docPages[1].id,
      targetType: 'question_stem_figure',
      targetId: q5.id,
      bboxNorm: [200, 100, 760, 460],
      rawReportedPage: 2,
      origin: 'ai',
      verificationStatus: 'unverified',
    });

    // 4. Track 2 P1-8: papers.fullLatex matches normalized paper_questions (narration stripped, no shell A/B/C/D list)
    const savedPaper = (await db.get('papers', paper.id))!;
    expect(savedPaper.status).toBe('done');
    expect(savedPaper.fullLatex).not.toContain('图中给出 A、B、C、D 四幅图案');
    expect(savedPaper.fullLatex).toContain('下列四个节气图标中，是轴对称图形的是');
  });

  it('bootstrapWorkerRecovery waits for BullMQ worker readiness BEFORE recovery and passes isJobActive to periodic sweeps (Track 2 P1-7)', async () => {
    vi.useFakeTimers();
    try {
      const db = new MemoryRepositories();
      const atOld = new Date(Date.now() - 60_000).toISOString(); // 60s old (> 30s orphanedGraceMs, < 15m staleLeaseMs)
      const ownerId = randomUUID();
      await db.put('users', {
        id: ownerId,
        username: 'teacher_recovery',
        role: 'teacher',
        passwordHash: '',
        prefs: {},
        createdAt: atOld,
      });
      const paper = await db.put('papers', {
        id: randomUUID(),
        ownerId,
        title: '崩溃遗留试卷',
        sourceFiles: [{ key: 'p1', mime: 'image/png', name: 'p1.png', bytes: 10 }],
        status: 'extracting',
        createdAt: atOld,
        updatedAt: atOld,
      });

      const order: string[] = [];
      let activeDuringInitial = true;
      const isJobActive = vi.fn(async (_job: Job) => {
        order.push('isJobActive');
        return activeDuringInitial;
      });
      const enqueue = vi.fn(async () => {
        order.push('enqueue');
      });

      const handle = await bootstrapWorkerRecovery({
        db,
        dispatcher: { enqueue, isJobActive },
        waitWorkerReady: async () => {
          order.push('workerReady');
        },
        postStallFollowUpMs: 35_000,
        staleSweepIntervalMs: 120_000,
      });

      // 1. Worker became ready strictly BEFORE initial recovery probed Redis
      expect(order[0]).toBe('workerReady');
      expect(order[1]).toBe('isJobActive');
      // Still active during initial boot -> NOT prematurely reclaimed
      expect((await db.get('papers', paper.id))?.status).toBe('extracting');

      // 2. Simulate BullMQ stall check expiring the dead job's Redis lock after 30s -> 35s follow-up sweep reclaims immediately via isJobActive!
      activeDuringInitial = false;
      await vi.advanceTimersByTimeAsync(35_000);
      expect((await db.get('papers', paper.id))?.status).toBe('failed');
      expect(isJobActive.mock.calls.length).toBeGreaterThanOrEqual(2);

      // 3. Also verify periodic 2-minute sweep passes isJobActive
      const subPaper = await db.put('papers', {
        id: randomUUID(),
        ownerId,
        title: '运行中失联试卷',
        sourceFiles: [{ key: 'p2', mime: 'image/png', name: 'p2.png', bytes: 10 }],
        status: 'extracting',
        createdAt: atOld,
        updatedAt: atOld,
      });
      await vi.advanceTimersByTimeAsync(120_000);
      expect((await db.get('papers', subPaper.id))?.status).toBe('failed');

      await handle.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('bootstrapWorkerRecovery guards against overlapping sweeps and stop() awaits in-flight sweep completion (R1 P2-2)', async () => {
    vi.useFakeTimers();
    try {
      const db = new MemoryRepositories();
      const atOld = new Date(Date.now() - 60_000).toISOString();
      const ownerId = randomUUID();
      await db.put('users', {
        id: ownerId,
        username: 'teacher_inflight',
        role: 'teacher',
        passwordHash: '',
        prefs: {},
        createdAt: atOld,
      });
      await db.put('papers', {
        id: randomUUID(),
        ownerId,
        title: '在途巡检试卷',
        sourceFiles: [{ key: 'p1', mime: 'image/png', name: 'p1.png', bytes: 10 }],
        status: 'extracting',
        createdAt: atOld,
        updatedAt: atOld,
      });

      let sweepChecks = 0;
      let releaseSweep: (() => void) | null = null;
      const isJobActive = vi.fn(async () => {
        sweepChecks += 1;
        if (sweepChecks === 1) return true; // initial boot
        await new Promise<void>((resolve) => {
          releaseSweep = resolve;
        });
        return false;
      });

      const handle = await bootstrapWorkerRecovery({
        db,
        dispatcher: { enqueue: vi.fn(async () => {}), isJobActive },
        postStallFollowUpMs: 1_000,
        staleSweepIntervalMs: 1_000,
      });

      // Trigger follow-up sweep (starts and blocks on releaseSweep)
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sweepChecks).toBe(2);
      // Advancing another interval must NOT launch an overlapping sweep
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sweepChecks).toBe(2);

      let stopResolved = false;
      const stopPromise = handle.stop().then(() => {
        stopResolved = true;
      });
      await Promise.resolve();
      expect(stopResolved).toBe(false);

      releaseSweep!();
      await stopPromise;
      expect(stopResolved).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
