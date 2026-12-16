import { listIn, type Repositories } from '@hongbi/db';
import { HttpError } from './context.js';

export function compareLockId(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function assertExpectedUpdatedAt(
  expectedUpdatedAt: string | undefined,
  actualUpdatedAt: string,
  recordName: string,
) {
  if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== actualUpdatedAt) {
    throw new HttpError(412, `${recordName}已发生变化，请刷新后重新确认删除`);
  }
}

export function nextUpdatedAt(...previousValues: string[]) {
  const now = Date.now();
  const previous = Math.max(...previousValues.map((value) => Date.parse(value)).filter(Number.isFinite));
  return new Date(Math.max(now, previous + 1)).toISOString();
}

export async function lockPaperForDeletion(tx: Repositories, paperId: string) {
  // 批改写回也按批次、试卷的顺序加锁。拿到卷锁后不能再反向锁新关联的批次。
  const batches = (await tx.list('batches', { paperId })).sort((a, b) => compareLockId(a.id, b.id));
  const lockedIds = new Set<string>();
  for (const batch of batches) {
    const locked = await tx.lock('batches', batch.id);
    if (locked?.paperId === paperId) lockedIds.add(batch.id);
  }
  const paper = await tx.lock('papers', paperId);
  return { paper, lockedIds };
}

export async function guardPaperDeletion(
  tx: Repositories,
  paperId: string,
  lockedBatchIds: ReadonlySet<string>,
  positionId?: string,
) {
  const batches = await tx.list('batches', { paperId });
  for (const batch of batches) {
    if (!lockedBatchIds.has(batch.id)) {
      throw new HttpError(409, '试卷关联的批次已变化，请刷新后重新确认');
    }
  }

  const batchIds = batches.map((batch) => batch.id);
  if (batchIds.length > 0) {
    const assignments = await listIn(tx, 'assignments', 'batchId', batchIds);
    const assignmentIds = assignments.map((assignment) => assignment.id).sort(compareLockId);
    const lockedAssignments = [];
    for (const assignmentId of assignmentIds) {
      const locked = await tx.lock('assignments', assignmentId);
      if (locked) lockedAssignments.push(locked);
    }
    if (lockedAssignments.some((assignment) => assignment.status === 'open')) {
      throw new HttpError(409, '试卷仍关联开放作业，删除会影响学生作答');
    }

    // 重试入队（queueSub）仅锁 submissions；先按全局码点升序锁全部答卷再检查状态，杜绝并发漏拦。
    const submissions = await listIn(tx, 'submissions', 'batchId', batchIds);
    const submissionIds = submissions.map((sub) => sub.id).sort(compareLockId);
    const lockedSubmissions = [];
    for (const submissionId of submissionIds) {
      const locked = await tx.lock('submissions', submissionId);
      if (locked) lockedSubmissions.push(locked);
    }
    if (lockedSubmissions.some((sub) => sub.status === 'queued' || sub.status === 'grading')) {
      throw new HttpError(409, '试卷仍有排队或正在批改的答卷，删除会影响批改');
    }
    if (!positionId && lockedSubmissions.some((sub) => sub.status === 'done')) {
      throw new HttpError(409, '试卷已有批改结果，删除会影响历史答卷');
    }

    for (const { id: assignmentId } of lockedAssignments) {
      // 关闭后仍可送批，届时按原卷当前题目读取批改标准。
      if (
        (await tx.exists('assignmentSubmissions', { assignmentId, state: 'submitted' })) ||
        (await tx.exists('assignmentSubmissions', { assignmentId, state: 'grading' }))
      ) {
        throw new HttpError(409, '试卷仍有待批或正在批改的作业，删除会影响批改标准');
      }
      if (!positionId && (await tx.exists('assignmentSubmissions', { assignmentId }))) {
        throw new HttpError(409, '试卷已有批改或发回记录，删除会影响历史答卷');
      }
    }
  }

  const positions = await tx.lockPaperPositions(paperId, positionId);
  if (positions.items.length || positions.mirrors.length) {
    const history = await tx.paperPositionHistory(positions);
    if (history.results) throw new HttpError(409, '试卷题目已有批改结果，删除会影响历史答卷');
    if (history.mistakes) throw new HttpError(409, '试卷题目仍关联错题记录，删除会影响历史记录');
  }
  return positions;
}
