import { randomUUID } from 'node:crypto';
import type { Repositories } from '@hongbi/db';
import { returnHomework, z } from '@hongbi/schema';
import type { Assignment } from '@hongbi/schema';
import { gradeSubmissionJob, now } from '@hongbi/worker';
import { removeFiles } from './assets.js';
import { bad, exists, one, prefix, requireState } from './context.js';
import type { Actor, Context } from './context.js';

export function homeworkReviewRoutes({ app, teacher, own, workflow, enqueue, limitAi }: Context) {
  const { db, storage } = workflow.deps;

  async function openRevision(tx: Repositories, actor: Actor, turnInId: string, revisionId: string) {
    const turnIn = exists(await tx.lock('assignmentTurnIns', turnInId));
    const assignment = exists(await tx.lock('assignments', turnIn.assignmentId));
    const room = exists(await tx.get('classes', assignment.classId));
    own(actor, room.ownerId);
    requireState(turnIn.requestId === revisionId, '学生已重新提交，请返回名单查看最新答案');
    requireState(!turnIn.reviews.some((r) => r.revisionId === revisionId), '这一版已发还，请返回名单查看');
    return { turnIn, assignment, room };
  }

  app.post(prefix + '/turn-ins/:id/return', { schema: { params: one, body: returnHomework } }, async (req) => {
    const actor = await teacher(req);
    const { revisionId, comment, score, includeGrading, gradingUpdatedAt } = req.body;
    return db.transaction(async (tx) => {
      const { turnIn } = await openRevision(tx, actor, req.params.id, revisionId);
      const review = {
        revisionId, comment, score, returnedAt: now(), submittedAt: turnIn.submittedAt,
        answer: turnIn.answer, files: turnIn.files, questions: [] as typeof turnIn.reviews[number]['questions'],
      };
      if (includeGrading) {
        requireState(Boolean(turnIn.gradingSubmissionId), '请先完成附件阅卷');
        const sub = exists(await tx.lock('submissions', turnIn.gradingSubmissionId!));
        requireState(sub.status === 'done' && sub.updatedAt === gradingUpdatedAt, '阅卷结果已变化，请刷新后再发还');
        const rows = await tx.list('questionResults', { submissionId: sub.id });
        requireState(rows.length > 0 && rows.every((r) => r.status !== 'regrading'), '请等待逐题批改完成');
        review.questions = rows.sort((a, b) => a.orderIndex - b.orderIndex)
          .map((r) => ({ no: r.questionNo, score: r.score, maxScore: r.maxScore, comment: r.comment }));
        review.score ??= sub.totalScore;
      }
      return tx.put('assignmentTurnIns', { ...turnIn, reviews: [...turnIn.reviews, review] });
    });
  });

  const revision = z.strictObject({ revisionId: z.uuid() });
  app.post(prefix + '/turn-ins/:id/workbench', { schema: { params: one, body: revision } }, async (req) => {
    const actor = await teacher(req);
    limitAi(actor.id);
    const copied: Assignment['files'] = [];
    async function copyFiles(files: Assignment['files'], dir: string) {
      const result: Assignment['files'] = [];
      for (const file of files) {
        const copy = { ...file, key: dir + '/' + randomUUID() };
        const bytes = await storage.get(file.key, file.bytes);
        copied.push(copy);
        await storage.put(copy.key, bytes);
        result.push(copy);
      }
      return result;
    }
    const sub = await db.transaction(async (tx) => {
      const { turnIn, assignment, room } = await openRevision(tx, actor, req.params.id, req.body.revisionId);
      if (turnIn.gradingSubmissionId) return exists(await tx.get('submissions', turnIn.gradingSubmissionId));
      if (!turnIn.files.length) return bad('本次提交没有附件');
      let batchId = assignment.gradingBatchId;
      if (!batchId) {
        const owner = exists(await tx.get('users', room.ownerId));
        batchId = randomUUID();
        const referenceFiles = await copyFiles(assignment.files, 'originals/batch/' + batchId);
        await tx.put('batches', {
          id: batchId, ownerId: room.ownerId, classId: room.id, title: assignment.title,
          referenceText: assignment.instructions, referenceFiles, highRes: owner.prefs.defaultHighRes,
          solveBeforeGrade: owner.prefs.defaultSolveBeforeGrade, recheckMode: owner.prefs.defaultRecheckMode,
          createdAt: now(),
        });
        await tx.put('assignments', { ...assignment, gradingBatchId: batchId });
      }
      const student = exists(await tx.get('users', turnIn.studentId));
      const id = randomUUID();
      const fileCopies = await copyFiles(turnIn.files, 'originals/submission/' + id);
      const at = now();
      const submission = await tx.put('submissions', {
        id, batchId, studentId: student.id, label: student.username, sourceFiles: fileCopies, createdAt: at, updatedAt: at,
      });
      await tx.put('assignmentTurnIns', { ...turnIn, gradingSubmissionId: id });
      return submission;
    }).catch(async (err) => {
      await removeFiles(storage, copied);
      throw err;
    });
    if (sub.status === 'queued') await enqueue(gradeSubmissionJob(sub));
    return { batchId: sub.batchId, submissionId: sub.id };
  });
}
