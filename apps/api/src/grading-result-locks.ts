import { listIn, listLite } from '@hongbi/db';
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
  const resultIdSet = new Set(uniqueResultIds);
  const questionIdSet = new Set(
    (opts.questionIds ?? []).filter((qid): qid is string => Boolean(qid)),
  );
  const mistakeIds = new Set<string>();

  if (uniqueResultIds.length > 0) {
    const teacherByResult = await listIn(
      tx,
      'mistakes',
      'questionResultId',
      uniqueResultIds,
      { ownerId: opts.teacherOwnerId },
      { lite: true },
    );
    for (const m of teacherByResult) {
      mistakeIds.add(m.id);
      if (m.questionId) questionIdSet.add(m.questionId);
    }
  }

  if (opts.studentId && opts.studentId !== opts.teacherOwnerId) {
    // 同步覆盖 studentByResult、historyResultIds 历史归并链与历史 questionId 回退链，
    // 确保旧数据 questionResult.questionId === null 时仍严格满足全局 mistakes(id asc) 锁序。
    const studentMistakes = await listLite(tx, 'mistakes', { ownerId: opts.studentId });
    for (const m of studentMistakes) {
      const linkedByResult =
        (m.questionResultId !== null && resultIdSet.has(m.questionResultId)) ||
        (m.historyResultIds ?? []).some((rid) => resultIdSet.has(rid));
      if (linkedByResult) {
        mistakeIds.add(m.id);
        if (m.questionId) questionIdSet.add(m.questionId);
      }
    }
    if (questionIdSet.size > 0) {
      for (const m of studentMistakes) {
        if (m.questionId && questionIdSet.has(m.questionId)) {
          mistakeIds.add(m.id);
        }
      }
    }
  }

  for (const mid of [...mistakeIds].sort(compareLockId)) {
    await tx.lock('mistakes', mid);
  }
}
