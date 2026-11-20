import { randomUUID } from 'node:crypto';
import { normalizeLatexForSearch } from '@hongbi/grading-core';
import { normalizeQuestionNo } from '@hongbi/schema';
import type { Batch, PaperQuestion, QuestionResult, Submission } from '@hongbi/schema';
import type { Repositories } from '@hongbi/db';
export const now = () => new Date().toISOString();
export const byOrder = <T extends { orderIndex: number }>(a: T, b: T) => a.orderIndex - b.orderIndex;
export const questionMap = (qs: PaperQuestion[]) => new Map(qs.map((q) => [normalizeQuestionNo(q.no), q]));
export async function syncMistake(
  db: Repositories,
  ownerId: string,
  result: QuestionResult,
  question?: PaperQuestion,
) {
  const found = (await db.list('mistakes', { questionResultId: result.id }))[0];
  const previous = found && (await db.lock('mistakes', found.id));
  if (!['wrong', 'partial', 'blank'].includes(result.verdict)) {
    if (previous && result.verdict === 'correct') await db.remove('mistakes', previous.id);
    return;
  }
  // Preserve teacher metadata and a manually matched original until a batch binding supersedes it.
  const original =
    question ??
    (previous?.paperQuestionId ? await db.get('paperQuestions', previous.paperQuestionId) : undefined);
  const stem = original?.stemLatex ?? result.wrongExcerptLatex ?? previous?.stemLatex ?? '';
  const normalizedText = normalizeLatexForSearch(stem, original?.knowledgePoints);
  return db.put('mistakes', {
    ...previous,
    id: previous?.id ?? randomUUID(),
    ownerId,
    questionResultId: result.id,
    paperQuestionId: original?.id ?? null,
    title: previous?.title ?? '第 ' + result.questionNo + ' 题',
    stemLatex: stem,
    studentWrongLatex: result.studentAnswerLatex,
    analysisLatex: original?.analysisLatex || result.comment,
    figureSvg: original?.figureSvg ?? null,
    normalizedText,
    embedding: previous?.normalizedText === normalizedText ? previous.embedding : null,
    createdAt: previous?.createdAt ?? now(),
    updatedAt: now(),
  });
}
/** Caller holds the submission row for this short write transaction, never during AI I/O. */
export async function recompute(db: Repositories, sub: Submission) {
  const rows = await db.list('questionResults', { submissionId: sub.id });
  const submission = await db.put('submissions', {
    ...sub,
    totalScore: rows.reduce((s, r) => s + (r.score ?? 0), 0),
    maxScore: rows.reduce((s, r) => s + r.maxScore, 0),
    needsReviewCount: rows.filter((r) => r.status === 'needs_review').length,
    exportKey: null,
    updatedAt: now(),
  });
  return { submission, oldExportKey: sub.exportKey };
}
export async function linkPaper(db: Repositories, batch: Batch, paperId: string) {
  return db.transaction(async (tx) => {
    const live = await tx.lock('batches', batch.id),
      paper = await tx.get('papers', paperId);
    if (!live || !paper || live.ownerId !== paper.ownerId) throw new Error('无法关联试卷');
    const map = questionMap(await tx.list('paperQuestions', { paperId }));
    let matched = 0;
    for (const sub of await tx.list('submissions', { batchId: live.id })) {
      await tx.lock('submissions', sub.id);
      for (const row of await tx.list('questionResults', { submissionId: sub.id })) {
        const q = map.get(normalizeQuestionNo(row.questionNo));
        const saved = await tx.put('questionResults', {
          ...row,
          paperQuestionId: q?.id ?? null,
          updatedAt: now(),
        });
        if (q) matched++;
        if (!q && row.paperQuestionId) {
          const old = (await tx.list('mistakes', { questionResultId: row.id }))[0];
          if (old?.paperQuestionId === row.paperQuestionId)
            await tx.put('mistakes', { ...old, paperQuestionId: null });
        }
        await syncMistake(tx, live.ownerId, saved, q);
      }
    }
    return { batch: await tx.put('batches', { ...live, paperId }), matched };
  });
}
