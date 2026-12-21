import { countRows, listIn, type Repositories } from '@hongbi/db';
import type { Entities } from '@hongbi/schema';
import { exists, HttpError, requireState } from './context.js';
import { compareLockId } from './deletion-guards.js';

const copyInstead = '请在题库另存为独立变式，保留原卷，再用变式新建试卷。';
const mergeInstead = '请新建试卷或在无历史答卷/错题的新版本中再合并题目。';
const splitInstead = '请等待当前批改完成或撤回发布后再拆分题目。';

// 按全局锁序 batches(id asc) -> papers(id asc) 锁批次和试卷。
// 调用方随后锁 questions(id asc)，最后再调用 assertPaperIdle 锁 assignments/submissions。
export async function lockPaperBatches(tx: Repositories, paperId: string) {
  const batchIds = (await tx.list('batches', { paperId }))
    .map((b) => b.id)
    .sort(compareLockId);
  for (const id of batchIds) await tx.lock('batches', id);
  const paper = exists(await tx.lock('papers', paperId));
  const batches = await tx.list('batches', { paperId });
  const known = new Set(batchIds);
  requireState(batches.every((b) => known.has(b.id)), '试卷关联批次已变化，请刷新后重试。');
  return { paper, batches };
}

async function assertPaperIdle(
  tx: Repositories,
  paper: Entities['papers'],
  batches: Entities['batches'][],
  busy: string,
) {
  requireState(paper.status !== 'queued' && paper.status !== 'extracting', busy);
  requireState(!batches.some((b) => b.published), busy);
  const ids = batches.map((b) => b.id);
  const assignments = await listIn(tx, 'assignments', 'batchId', ids);
  const submissions = await listIn(tx, 'submissions', 'batchId', ids);
  // 关闭作业后仍可送批，需等学生提交事务结束后复查名册。
  const assignmentIds = assignments.map((a) => a.id).sort(compareLockId);
  for (const id of assignmentIds) {
    const assignment = await tx.lock('assignments', id);
    requireState(assignment?.status !== 'open', busy);
  }
  const roster = await listIn(tx, 'assignmentSubmissions', 'assignmentId', assignmentIds);
  requireState(!roster.some((r) => r.state === 'submitted' || r.state === 'grading'), busy);
  // 手动补题和重试只锁答卷。等待在先的写回后，再在槽位锁内查结果。
  for (const id of submissions.map((s) => s.id).sort(compareLockId)) {
    const sub = await tx.lock('submissions', id);
    requireState(sub?.status !== 'grading' && sub?.status !== 'queued', busy);
  }
}

export async function assertPaperIdleForRebind(
  tx: Repositories,
  paper: Entities['papers'],
  batches: Entities['batches'][],
) {
  await assertPaperIdle(tx, paper, batches, '试卷正在使用中，无法替换原题。' + copyInstead);
}

export async function assertPaperIdleForMerge(
  tx: Repositories,
  paper: Entities['papers'],
  batches: Entities['batches'][],
) {
  await assertPaperIdle(tx, paper, batches, '试卷存在已发布批次或待批/批改中作业，无法直接合并题目。' + mergeInstead);
}

export async function assertPaperIdleForSplit(
  tx: Repositories,
  paper: Entities['papers'],
  batches: Entities['batches'][],
) {
  await assertPaperIdle(tx, paper, batches, '试卷存在已发布批次或待批/批改中作业，无法直接拆分题目。' + splitInstead);
}

export async function lockUnusedMirror(tx: Repositories, item: Entities['paperItems']) {
  const direct = await tx.get('paperQuestions', item.id);
  const mirrors = direct ? [direct] : await tx.list('paperQuestions', { paperId: item.paperId, no: item.no });
  const mirror = mirrors.length === 1 ? await tx.lock('paperQuestions', mirrors[0].id) : undefined;
  if (
    !mirror ||
    mirror.paperId !== item.paperId ||
    mirror.ownerId !== item.ownerId ||
    (mirror.questionId && mirror.questionId !== item.questionId)
  ) {
    throw new HttpError(409, '卷内题目关联异常。' + copyInstead);
  }
  const itemResultCount = await countRows(tx, 'questionResults', { paperItemId: item.id });
  const mirrorResultCount = await countRows(tx, 'questionResults', { paperQuestionId: mirror.id });
  const mirrorMistakeCount = await countRows(tx, 'mistakes', { paperQuestionId: mirror.id });
  requireState(
    itemResultCount === 0 && mirrorResultCount === 0 && mirrorMistakeCount === 0,
    '该位置已关联答卷或错题，无法替换原题。' + copyInstead,
  );
  return mirror;
}

export async function assertSlotsUnusedForMerge(
  tx: Repositories,
  paperId: string,
  picked: readonly Entities['paperQuestions'][],
) {
  const pickedIds = [...new Set(picked.map((q) => q.id))].sort(compareLockId);
  const pickedNoSet = new Set(picked.map((q) => q.no));
  const allItems = await tx.list('paperItems', { paperId });
  const relatedItemIds = [
    ...new Set([
      ...pickedIds,
      ...allItems.filter((it) => pickedIds.includes(it.id) || pickedNoSet.has(it.no)).map((it) => it.id),
    ]),
  ].sort(compareLockId);

  for (const id of relatedItemIds) {
    await tx.lock('paperItems', id);
  }
  for (const id of pickedIds) {
    await tx.lock('paperQuestions', id);
  }

  for (const id of relatedItemIds) {
    requireState(
      (await countRows(tx, 'questionResults', { paperItemId: id })) === 0,
      '所选题目已关联历史答卷或错题，不能直接合并。' + mergeInstead,
    );
  }
  for (const id of pickedIds) {
    requireState(
      (await countRows(tx, 'questionResults', { paperQuestionId: id })) === 0 &&
        (await countRows(tx, 'mistakes', { paperQuestionId: id })) === 0,
      '所选题目已关联历史答卷或错题，不能直接合并。' + mergeInstead,
    );
  }
}
