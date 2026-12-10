import { randomUUID } from 'node:crypto';
import type { Repositories } from '@hongbi/db';
import { gradeSubmissionJob, isSolveLeaseActive } from './workflow.js';
import type { Dispatcher } from './workflow.js';
import { nextUpdatedAt, now } from './results.js';
export * from './figureCrop.js';
export * from './workflow.js';
export * from './runtime.js';
export * from './transport.js';
export * from './results.js';
export * from './vectors.js';

export async function recoverQueuedJobs(db: Repositories, dispatcher: Dispatcher) {
  for (const b of await db.list('batches')) {
    if (b.draftStandard?.status !== 'solving') continue;
    const recoveredAnchor = await db.transaction(async (tx) => {
      const live = await tx.lock('batches', b.id);
      if (!live || live.draftStandard?.status !== 'solving') return null;
      if (live.paperId) {
        await tx.put('batches', {
          ...live,
          draftStandard: {
            ...live.draftStandard,
            status: 'failed',
            solvingToken: null,
            solvingOwner: null,
            solvingStartedAt: null,
            updatedAt: nextUpdatedAt(live.draftStandard.updatedAt),
            error: '批次已关联正式试卷，无需继续定锚',
          },
        });
        return null;
      }
      const leaseActive = isSolveLeaseActive(live.draftStandard);
      // 活跃的进程内联定锚（solvingOwner === 'inline' 且租约未过期）正由另一 Worker 的 grade_submission 执行，禁止重复派发 solve_anchor
      if (live.draftStandard.solvingOwner === 'inline' && leaseActive) {
        return null;
      }
      const srcSubId = live.draftStandard.sourceSubmissionId;
      const srcSub = srcSubId ? await tx.get('submissions', srcSubId) : undefined;
      if (srcSub && srcSub.batchId === live.id && live.draftStandard.solvingToken) {
        const ts = nextUpdatedAt(live.draftStandard.updatedAt);
        // 租约已过期（或接管过期的 inline 求解）：轮换新 token 并刷新租约，防止僵尸 Worker 失败时误污染新任务
        const nextToken =
          !leaseActive || live.draftStandard.solvingOwner === 'inline'
            ? randomUUID()
            : live.draftStandard.solvingToken;
        await tx.put('batches', {
          ...live,
          draftStandard: {
            ...live.draftStandard,
            solvingToken: nextToken,
            solvingOwner: 'job',
            solvingStartedAt: ts,
            updatedAt: ts,
          },
        });
        return { submissionId: srcSub.id, token: nextToken };
      }
      await tx.put('batches', {
        ...live,
        draftStandard: {
          ...live.draftStandard,
          status: 'failed',
          solvingToken: null,
          solvingOwner: null,
          solvingStartedAt: null,
          updatedAt: nextUpdatedAt(live.draftStandard.updatedAt),
          error: '源答卷已删除或定锚会话失效，请重新发起定锚求解',
        },
      });
      return null;
    });
    if (recoveredAnchor) {
      await dispatcher.enqueue({
        type: 'solve_anchor',
        id: b.id,
        submissionId: recoveredAnchor.submissionId,
        token: recoveredAnchor.token,
      });
    }
  }
  for (const s of await db.list('submissions', { status: 'queued' }))
    await dispatcher.enqueue(gradeSubmissionJob(s));
  for (const p of await db.list('papers', { status: 'queued' }))
    await dispatcher.enqueue({ type: 'extract_paper', id: p.id });
  for (const r of await db.list('questionResults', { status: 'regrading' })) {
    const recovered = await db.transaction(async (tx) => {
      const s = await tx.lock('submissions', r.submissionId),
        live = await tx.lock('questionResults', r.id);
      if (live?.status !== 'regrading') return null;
      if (s?.status === 'done') {
        return { ok: true as const, regradeOptions: live.regradeOptions ?? null };
      }
      await tx.put('questionResults', {
        ...live,
        status: 'needs_review',
        regradeOptions: null,
        updatedAt: nextUpdatedAt(live.updatedAt),
      });
      if (s) {
        const rows = await tx.list('questionResults', { submissionId: s.id, status: 'needs_review' });
        await tx.put('submissions', { ...s, needsReviewCount: rows.length, updatedAt: now() });
      }
      return null;
    });
    if (recovered?.ok) {
      const opts = recovered.regradeOptions;
      await dispatcher.enqueue({
        type: 'regrade_question',
        id: r.id,
        ...(opts?.requestId !== undefined ? { requestId: opts.requestId } : {}),
        ...(opts?.instructions !== undefined ? { instructions: opts.instructions } : {}),
        ...(opts?.promptTemplateId !== undefined ? { promptTemplateId: opts.promptTemplateId } : {}),
      });
    }
  }
}
