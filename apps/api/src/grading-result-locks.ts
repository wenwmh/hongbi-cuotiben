import { listIn } from '@hongbi/db';
import type { Repositories } from '@hongbi/db';
import type { Batch, QuestionResult, Submission } from '@hongbi/schema';
import { byOrder } from '@hongbi/worker';
import { exists, HttpError } from './context.js';
import { compareLockId } from './deletion-guards.js';

export interface LockedSubmissionResultsContext {
  liveBatch: Batch;
  sub: Submission;
  all: QuestionResult[];
}

/**
 * 严格按全局拓扑锁序锁定批次、答卷及同卷全部题目结果：
 *   batches(id) -> submissions(id) -> questionResults(id asc)
 * 返回事务内权威 liveBatch（含最新 paperId）与按 orderIndex 排序的 locked rows。
 */
export async function lockSubmissionResultsContext(
  tx: Repositories,
  opts: { batchId: string; submissionId: string },
): Promise<LockedSubmissionResultsContext> {
  const liveBatch = exists(await tx.lock('batches', opts.batchId));
  const sub = exists(await tx.lock('submissions', opts.submissionId));
  if (sub.batchId !== liveBatch.id) {
    throw new HttpError(404, '答卷不存在');
  }
  const existing = await tx.list('questionResults', { submissionId: sub.id });
  const ids = existing.map((r) => r.id).sort(compareLockId);
  const locked: QuestionResult[] = [];
  for (const rid of ids) {
    const row = await tx.lock('questionResults', rid);
    if (row) locked.push(row);
  }
  locked.sort(byOrder);
  return { liveBatch, sub, all: locked };
}

/**
 * 在完成全部 questionResults 预锁/写入后，统一按全局锁序末端加锁：
 *   users(id asc) -> mistakes(id asc)
 * 彻底消除循环内交替 `mistakes -> users`、`mistakes -> questionResults` 与乱序 `mistakes` 死锁。
 * 全部查询在单 PG 事务连接上严格串行执行（无 Promise.all）。
 */
export async function prelockUsersAndMistakesForResultSync(
  tx: Repositories,
  opts: {
    teacherOwnerId: string;
    studentId?: string | null;
    resultIds: readonly string[];
    questionIds?: readonly (string | null | undefined)[];
  },
): Promise<void> {
  const userIds = [
    ...new Set([opts.teacherOwnerId, ...(opts.studentId ? [opts.studentId] : [])].filter(Boolean)),
  ].sort(compareLockId);
  for (const uid of userIds) {
    await tx.lock('users', uid);
  }

  const uniqueResultIds = [...new Set(opts.resultIds.filter(Boolean))];
  const uniqueQuestionIds = [
    ...new Set((opts.questionIds ?? []).filter((qid): qid is string => Boolean(qid))),
  ];
  const mistakeIds = new Set<string>();

  if (uniqueResultIds.length > 0) {
    const teacherByResult = await listIn(tx, 'mistakes', 'questionResultId', uniqueResultIds, {
      ownerId: opts.teacherOwnerId,
    });
    for (const m of teacherByResult) mistakeIds.add(m.id);
  }

  if (opts.studentId && opts.studentId !== opts.teacherOwnerId) {
    if (uniqueResultIds.length > 0) {
      const studentByResult = await listIn(tx, 'mistakes', 'questionResultId', uniqueResultIds, {
        ownerId: opts.studentId,
      });
      for (const m of studentByResult) mistakeIds.add(m.id);
    }
    if (uniqueQuestionIds.length > 0) {
      const studentByQuestion = await listIn(tx, 'mistakes', 'questionId', uniqueQuestionIds, {
        ownerId: opts.studentId,
      });
      for (const m of studentByQuestion) mistakeIds.add(m.id);
    }
  }

  for (const mid of [...mistakeIds].sort(compareLockId)) {
    await tx.lock('mistakes', mid);
  }
}
