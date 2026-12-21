import { randomUUID } from 'node:crypto';
import type { Repositories } from '@hongbi/db';
import { gradeSubmissionJob, isSolveLeaseActive } from './workflow.js';
import type { Dispatcher, Events, Job } from './workflow.js';
import { hasFormalPaper, nextUpdatedAt, now } from './results.js';
export * from './answerSlice.js';
export * from './figureCrop.js';
export * from './workflow.js';
export * from './runtime.js';
export * from './transport.js';
export * from './results.js';
export * from './question-history.js';
export * from './spatialProvenance.js';
export * from './vectors.js';

export const DEFAULT_STALE_JOB_LEASE_MS = 15 * 60_000;
const DEFAULT_ORPHANED_GRACE_MS = 30_000;

export interface RecoverJobsOptions {
  /** 无进度更新超过该毫秒数即视为僵尸任务（默认 15 分钟） */
  staleLeaseMs?: number;
  /** 当前时间戳（供单测注入） */
  nowMs?: number;
  /** 可选 SSE 事件通道，释放僵尸任务状态后推送更新 */
  events?: Events;
  /** 可选活跃任务探测器（启动恢复时检查 BullMQ 是否仍有活跃任务接管） */
  isJobActive?: (job: Job) => Promise<boolean>;
  /** 仅在 isJobActive 返回 false 时应用的宽限窗口（默认 30 秒，避免瞬时认领竞态） */
  orphanedGraceMs?: number;
  /** 巡检时是否一并回收租约已过期的 solving 定锚任务（默认 true；recoverQueuedJobs 自身会先重放故传 false） */
  reclaimStaleAnchors?: boolean;
}

export interface ReclaimStaleJobsResult {
  submissions: number;
  papers: number;
  regrades: number;
  anchors: number;
}

async function isStaleRecord(
  updatedAtIso: string,
  nowMs: number,
  staleLeaseMs: number,
  orphanedGraceMs: number,
  probe?: () => Promise<boolean>,
): Promise<boolean> {
  const updatedMs = Date.parse(updatedAtIso);
  if (!Number.isFinite(updatedMs)) return true;
  const ageMs = nowMs - updatedMs;
  if (ageMs >= staleLeaseMs) return true;
  if (probe && ageMs >= orphanedGraceMs) {
    try {
      const active = await probe();
      if (!active) return true;
    } catch {
      // 探测队列异常时不误杀正常执行中的任务，交由 staleLeaseMs 兜底
    }
  }
  return false;
}

/**
 * 僵尸任务租约巡检与状态释放：
 * 扫描长期卡在 grading / extracting / regrading（以及过期 solving）的僵尸记录，
 * 自动降级为 failed 或 needs_review 并推送 SSE，解锁教师重试与删除操作。
 */
export async function reclaimStaleJobs(
  db: Repositories,
  options: RecoverJobsOptions = {},
): Promise<ReclaimStaleJobsResult> {
  const nowMs = options.nowMs ?? Date.now();
  const staleLeaseMs = Math.max(1000, options.staleLeaseMs ?? DEFAULT_STALE_JOB_LEASE_MS);
  const orphanedGraceMs = Math.max(0, options.orphanedGraceMs ?? DEFAULT_ORPHANED_GRACE_MS);
  const { events, isJobActive } = options;
  const counts: ReclaimStaleJobsResult = { submissions: 0, papers: 0, regrades: 0, anchors: 0 };

  for (const s of await db.list('submissions', { status: 'grading' })) {
    const stale = await isStaleRecord(
      s.updatedAt,
      nowMs,
      staleLeaseMs,
      orphanedGraceMs,
      isJobActive ? () => isJobActive(gradeSubmissionJob(s)) : undefined,
    );
    if (!stale) continue;
    const reclaimed = await db.transaction(async (tx) => {
      const live = await tx.lock('submissions', s.id);
      if (!live || live.status !== 'grading' || live.updatedAt !== s.updatedAt) return null;
      return tx.put('submissions', {
        ...live,
        status: 'failed',
        processingToken: null,
        progressText: '',
        error: '批改任务长时间无响应或后台进程异常中断，已自动释放状态，请重试',
        updatedAt: nextUpdatedAt(live.updatedAt),
      });
    });
    if (reclaimed) {
      counts.submissions += 1;
      await events
        ?.publish({
          type: 'submission',
          batchId: reclaimed.batchId,
          submissionId: reclaimed.id,
          status: reclaimed.status,
          progressText: reclaimed.progressText,
          pageCount: reclaimed.pageCount,
        })
        .catch(() => {});
    }
  }

  for (const p of await db.list('papers', { status: 'extracting' })) {
    const stale = await isStaleRecord(
      p.updatedAt,
      nowMs,
      staleLeaseMs,
      orphanedGraceMs,
      isJobActive ? () => isJobActive({ type: 'extract_paper', id: p.id }) : undefined,
    );
    if (!stale) continue;
    const reclaimed = await db.transaction(async (tx) => {
      const live = await tx.lock('papers', p.id);
      if (!live || live.status !== 'extracting' || live.updatedAt !== p.updatedAt) return null;
      return tx.put('papers', {
        ...live,
        status: 'failed',
        progressText: '',
        error: '试卷提取任务长时间无响应或后台进程异常中断，已自动释放状态，请重试',
        updatedAt: nextUpdatedAt(live.updatedAt),
      });
    });
    if (reclaimed) {
      counts.papers += 1;
      await events
        ?.publish({
          type: 'paper',
          paperId: reclaimed.id,
          status: reclaimed.status,
          progressText: reclaimed.progressText,
          pageCount: reclaimed.pageCount,
        })
        .catch(() => {});
    }
  }

  for (const r of await db.list('questionResults', { status: 'regrading' })) {
    const reqId = r.regradeOptions?.requestId;
    const stale = await isStaleRecord(
      r.updatedAt,
      nowMs,
      staleLeaseMs,
      orphanedGraceMs,
      isJobActive
        ? () => isJobActive({ type: 'regrade_question', id: r.id, ...(reqId ? { requestId: reqId } : {}) })
        : undefined,
    );
    if (!stale) continue;
    const reclaimed = await db.transaction(async (tx) => {
      const sub = await tx.lock('submissions', r.submissionId);
      const live = await tx.lock('questionResults', r.id);
      if (!live || live.status !== 'regrading' || live.updatedAt !== r.updatedAt) return null;
      const nextComment = [live.comment, '重批失败：单题重批长时间无响应或后台进程异常中断，请重试']
        .filter(Boolean)
        .join('\n')
        .slice(-6000);
      const savedRow = await tx.put('questionResults', {
        ...live,
        status: 'needs_review',
        regradeOptions: null,
        comment: nextComment,
        updatedAt: nextUpdatedAt(live.updatedAt),
      });
      let savedSub = sub;
      if (sub) {
        const rows = await tx.list('questionResults', { submissionId: sub.id, status: 'needs_review' });
        savedSub = await tx.put('submissions', { ...sub, needsReviewCount: rows.length, updatedAt: now() });
      }
      return { row: savedRow, sub: savedSub };
    });
    if (reclaimed) {
      counts.regrades += 1;
      if (reclaimed.sub) {
        await events
          ?.publish({
            type: 'result',
            batchId: reclaimed.sub.batchId,
            submissionId: reclaimed.row.submissionId,
            resultId: reclaimed.row.id,
            status: reclaimed.row.status,
          })
          .catch(() => {});
        await events
          ?.publish({
            type: 'submission',
            batchId: reclaimed.sub.batchId,
            submissionId: reclaimed.sub.id,
            status: reclaimed.sub.status,
            progressText: reclaimed.sub.progressText,
            pageCount: reclaimed.sub.pageCount,
          })
          .catch(() => {});
      }
    }
  }

  if (options.reclaimStaleAnchors !== false) {
    for (const b of await db.list('batches')) {
      if (b.draftStandard?.status !== 'solving') continue;
      if (isSolveLeaseActive(b.draftStandard, nowMs)) continue;
      const reclaimed = await db.transaction(async (tx) => {
        const live = await tx.lock('batches', b.id);
        if (!live || live.draftStandard?.status !== 'solving') return false;
        if (isSolveLeaseActive(live.draftStandard, nowMs)) return false;
        await tx.put('batches', {
          ...live,
          draftStandard: {
            ...live.draftStandard,
            status: 'failed',
            solvingToken: null,
            solvingOwner: null,
            solvingStartedAt: null,
            updatedAt: nextUpdatedAt(live.draftStandard.updatedAt),
            error: '批次共享标准定锚长时间无响应或后台进程异常中断，请重试',
          },
        });
        return true;
      });
      if (reclaimed) {
        counts.anchors += 1;
        await events
          ?.publish({
            type: 'batch_draft',
            batchId: b.id,
            status: 'failed',
            progressText: '批次共享标准定锚超时，请重试',
          })
          .catch(() => {});
      }
    }
  }

  return counts;
}

export async function recoverQueuedJobs(
  db: Repositories,
  dispatcher: Dispatcher,
  options: RecoverJobsOptions = {},
) {
  for (const b of await db.list('batches')) {
    if (b.draftStandard?.status !== 'solving') continue;
    const recoveredAnchor = await db.transaction(async (tx) => {
      const live = await tx.lock('batches', b.id);
      if (!live || live.draftStandard?.status !== 'solving') return null;
      if (await hasFormalPaper(tx, live)) {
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
      const leaseActive = isSolveLeaseActive(live.draftStandard, options.nowMs);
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
  // 清理启动前因崩溃/OOM 遗留的过期或无活跃 BullMQ 接管的 grading / extracting / regrading 僵尸任务
  await reclaimStaleJobs(db, { ...options, reclaimStaleAnchors: false });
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

export interface WorkerRecoveryBootstrapOptions {
  db: Repositories;
  dispatcher: Dispatcher & { isJobActive(job: Job): Promise<boolean> };
  events?: Events;
  waitWorkerReady?: () => Promise<void>;
  staleSweepIntervalMs?: number;
  postStallFollowUpMs?: number;
  onSweepError?: (err: unknown) => void;
}

/**
 * Worker 启动恢复与稳态僵尸巡检编排（修复 P1-7）：
 * 1. 先等待 BullMQ Worker 就绪并接管 stalled 检查，再执行首轮 recoverQueuedJobs；
 * 2. 在 35 秒后的 post-stall 补扫及每 2 分钟稳态巡检中均持续注入 isJobActive，
 *    彻底消除 OOM/SIGKILL 重启后僵尸任务卡死 15 分钟的窗口。
 */
export async function bootstrapWorkerRecovery(opts: WorkerRecoveryBootstrapOptions): Promise<{
  stop: () => Promise<void>;
}> {
  const {
    db,
    dispatcher,
    events,
    waitWorkerReady,
    staleSweepIntervalMs = 2 * 60_000,
    postStallFollowUpMs = 35_000,
    onSweepError = (err) => {
      console.error('Stale job lease sweep failed:', err instanceof Error ? err.message : err);
    },
  } = opts;

  if (waitWorkerReady) {
    await waitWorkerReady();
  }

  const probeActive = (job: Job) => dispatcher.isJobActive(job);
  await recoverQueuedJobs(db, dispatcher, {
    events,
    isJobActive: probeActive,
  });

  let stopped = false;
  let activeSweep: Promise<void> | null = null;
  const runSweep = () => {
    if (stopped || activeSweep) return;
    const sweepPromise = reclaimStaleJobs(db, { events, isJobActive: probeActive })
      .then(() => undefined)
      .catch(onSweepError)
      .finally(() => {
        if (activeSweep === sweepPromise) {
          activeSweep = null;
        }
      });
    activeSweep = sweepPromise;
  };

  const followUpTimer =
    postStallFollowUpMs > 0 ? setTimeout(runSweep, postStallFollowUpMs) : undefined;
  followUpTimer?.unref();

  const sweepTimer = setInterval(runSweep, staleSweepIntervalMs);
  sweepTimer.unref();

  return {
    async stop() {
      stopped = true;
      if (followUpTimer) clearTimeout(followUpTimer);
      clearInterval(sweepTimer);
      if (activeSweep) {
        await activeSweep.catch(() => {});
      }
    },
  };
}
