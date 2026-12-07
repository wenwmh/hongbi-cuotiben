import { randomUUID } from 'node:crypto';
import type { Repositories } from '@hongbi/db';
import { getBuiltinPromptTemplate, isBuiltinPromptId } from '@hongbi/pi-grader';
import {
  returnHomework,
  returnHomeworkBatch,
  returnHomeworkBatchResult,
  workbenchBatchResult,
  z,
} from '@hongbi/schema';
import type { Assignment } from '@hongbi/schema';
import { gradeSubmissionJob, now } from '@hongbi/worker';
import { removeFiles } from './assets.js';
import { bad, exists, one, parseOptionalBody, prefix, requireState } from './context.js';
import type { Actor, Context } from './context.js';

export function homeworkReviewRoutes({ app, teacher, own, workflow, enqueue, limitAi }: Context) {
  const { db, storage, py } = workflow.deps;

  async function openRevision(tx: Repositories, actor: Actor, turnInId: string, revisionId: string) {
    // Follow parent -> child lock order: assignments -> assignmentTurnIns.
    const preTurnIn = exists(await tx.get('assignmentTurnIns', turnInId));
    const assignment = exists(await tx.lock('assignments', preTurnIn.assignmentId));
    const turnIn = exists(await tx.lock('assignmentTurnIns', turnInId));
    const room = exists(await tx.get('classes', assignment.classId));
    own(actor, room.ownerId);
    requireState(turnIn.requestId === revisionId, '学生已重新提交，请返回名单查看最新答案');
    requireState(!turnIn.reviews.some((r) => r.revisionId === revisionId), '这一版已发还，请返回名单查看');
    return { turnIn, assignment, room };
  }

  async function ensureQueued(existing: Awaited<ReturnType<typeof db.get<'submissions'>>>) {
    if (!existing) return { sub: undefined, queuedNow: false };
    if (existing.status === 'queued') {
      await enqueue(gradeSubmissionJob(existing));
      return { sub: existing, queuedNow: true };
    }
    if (
      existing.status === 'failed' &&
      existing.pageCount === 0 &&
      !(await db.list('questionResults', { submissionId: existing.id })).length
    ) {
      const requeued = await db.transaction(async (tx) => {
        const live = await tx.lock('submissions', existing.id);
        if (!live || live.status !== 'failed' || live.pageCount > 0) return;
        if ((await tx.list('questionResults', { submissionId: live.id })).length) return;
        return tx.put('submissions', {
          ...live,
          status: 'queued',
          gradingRunId: randomUUID(),
          processingToken: null,
          error: null,
          progressText: '',
          updatedAt: now(),
        });
      });
      if (requeued) {
        await workflow.subEvent(requeued);
        await enqueue(gradeSubmissionJob(requeued));
        return { sub: requeued, queuedNow: true };
      }
    }
    return { sub: existing, queuedNow: false };
  }

  async function copyFiles(files: Assignment['files'], dir: string) {
    const result: Assignment['files'] = [];
    try {
      for (const file of files) {
        const copy = { ...file, key: dir + '/' + randomUUID() };
        const bytes = await storage.get(file.key, file.bytes);
        await storage.put(copy.key, bytes);
        result.push(copy);
      }
      return result;
    } catch (err) {
      await removeFiles(storage, result);
      throw err;
    }
  }

  async function renderTextAnswerFile(
    title: string,
    studentName: string,
    answer: string,
    dir: string,
  ): Promise<Assignment['files']> {
    const pdfBuf = await py.textToPdf(title, answer, `学生：${studentName}`);
    const key = dir + '/' + randomUUID();
    await storage.put(key, pdfBuf);
    return [{ key, name: `${studentName}-文字作答.pdf`, mime: 'application/pdf', bytes: pdfBuf.length }];
  }

  async function sendTurnInToWorkbench(
    actor: Actor,
    turnInId: string,
    revisionId: string,
    opts?: { skipRateLimit?: boolean },
  ): Promise<{ batchId: string; submissionId: string; state: 'queued' | 'already_started' }> {
    const preTurnIn = exists(await db.get('assignmentTurnIns', turnInId));
    const preAssignment = exists(await db.get('assignments', preTurnIn.assignmentId));
    const preRoom = exists(await db.get('classes', preAssignment.classId));
    own(actor, preRoom.ownerId);
    requireState(preTurnIn.requestId === revisionId, '学生已重新提交，请返回名单查看最新答案');
    requireState(!preTurnIn.reviews.some((r) => r.revisionId === revisionId), '这一版已发还，请返回名单查看');
    if (preTurnIn.gradingSubmissionId) {
      const { sub: existing, queuedNow } = await ensureQueued(await db.get('submissions', preTurnIn.gradingSubmissionId));
      if (existing) {
        return {
          batchId: existing.batchId,
          submissionId: existing.id,
          state: queuedNow ? 'queued' : 'already_started',
        };
      }
    }
    const trimmedAnswer = preTurnIn.answer.trim();
    if (!preTurnIn.files.length && !trimmedAnswer) return bad('本次提交既没有附件也没有文字答案');

    if (!opts?.skipRateLimit) limitAi(actor.id);

    // Perform storage copies / text-to-PDF rendering outside the DB transaction so PG row locks never wait on I/O.
    const preStudent = exists(await db.get('users', preTurnIn.studentId));
    const newSubId = randomUUID();
    const newBatchId = preAssignment.gradingBatchId ? null : randomUUID();
    let copiedRefFiles: Assignment['files'] = [];
    let copiedSubFiles: Assignment['files'] = [];
    try {
      if (newBatchId && preAssignment.files.length) {
        copiedRefFiles = await copyFiles(preAssignment.files, 'originals/batch/' + newBatchId);
      }
      copiedSubFiles = preTurnIn.files.length
        ? await copyFiles(preTurnIn.files, 'originals/submission/' + newSubId)
        : await renderTextAnswerFile(preAssignment.title, preStudent.username, trimmedAnswer, 'originals/submission/' + newSubId);
    } catch (err) {
      await removeFiles(storage, [...copiedRefFiles, ...copiedSubFiles]);
      throw err;
    }

    const { sub, createdBatch, createdSub } = await db.transaction(async (tx) => {
      const { turnIn, assignment, room } = await openRevision(tx, actor, turnInId, revisionId);
      if (turnIn.gradingSubmissionId) {
        const existingSub = await tx.get('submissions', turnIn.gradingSubmissionId);
        if (existingSub) return { sub: existingSub, createdBatch: false, createdSub: false };
      }
      if (!turnIn.files.length && !turnIn.answer.trim()) return bad('本次提交既没有附件也没有文字答案');
      let batchId = assignment.gradingBatchId;
      let batchCreated = false;
      if (!batchId) {
        requireState(Boolean(newBatchId), '关联阅卷批次已变更，请重试');
        const owner = exists(await tx.get('users', room.ownerId));
        let promptTemplateId: string | null = null;
        const candidatePrompt = owner.prefs.defaultGradePromptId;
        if (candidatePrompt) {
          if (isBuiltinPromptId(candidatePrompt)) {
            if (getBuiltinPromptTemplate(candidatePrompt)?.scope === 'grade') {
              promptTemplateId = candidatePrompt;
            }
          } else {
            const custom = await tx.get('promptTemplates', candidatePrompt);
            if (custom && custom.ownerId === owner.id && custom.scope === 'grade') {
              promptTemplateId = custom.id;
            }
          }
        }
        batchId = newBatchId!;
        batchCreated = true;
        await tx.put('batches', {
          id: batchId,
          ownerId: room.ownerId,
          classId: room.id,
          title: assignment.title,
          promptTemplateId,
          referenceText: assignment.instructions,
          referenceFiles: copiedRefFiles,
          highRes: owner.prefs.defaultHighRes,
          solveBeforeGrade: owner.prefs.defaultSolveBeforeGrade,
          recheckMode: owner.prefs.defaultRecheckMode,
          createdAt: now(),
        });
        await tx.put('assignments', { ...assignment, gradingBatchId: batchId });
      }
      const student = exists(await tx.get('users', turnIn.studentId));
      const at = now();
      const submission = await tx.put('submissions', {
        id: newSubId,
        batchId,
        studentId: student.id,
        label: student.username,
        sourceFiles: copiedSubFiles,
        createdAt: at,
        updatedAt: at,
      });
      await tx.put('assignmentTurnIns', { ...turnIn, gradingSubmissionId: newSubId });
      return { sub: submission, createdBatch: batchCreated, createdSub: true };
    }).catch(async (err) => {
      await removeFiles(storage, [...copiedRefFiles, ...copiedSubFiles]);
      throw err;
    });

    if (!createdBatch && copiedRefFiles.length) await removeFiles(storage, copiedRefFiles);
    if (!createdSub && copiedSubFiles.length) await removeFiles(storage, copiedSubFiles);
    const { sub: finalSub, queuedNow } = await ensureQueued(sub);
    const resolved = finalSub ?? sub;
    return {
      batchId: resolved.batchId,
      submissionId: resolved.id,
      state: createdSub || queuedNow ? 'queued' : 'already_started',
    };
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
        requireState(Boolean(turnIn.gradingSubmissionId), '请先完成 AI 初批');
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
    const { batchId, submissionId } = await sendTurnInToWorkbench(actor, req.params.id, req.body.revisionId);
    return { batchId, submissionId };
  });

  app.post(
    prefix + '/assignments/:id/workbench-batch',
    { schema: { params: one, response: { 200: workbenchBatchResult } } },
    async (req) => {
      const actor = await teacher(req);
      const assignment = exists(await db.get('assignments', req.params.id));
      const room = exists(await db.get('classes', assignment.classId));
      own(actor, room.ownerId);

      const turnIns = await db.list('assignmentTurnIns', { assignmentId: assignment.id });
      let batchId: string | null = assignment.gradingBatchId;
      let queuedCount = 0;
      let alreadyStartedCount = 0;
      let skippedCount = 0;
      const failed: Array<{ turnInId: string; studentId: string; username: string; reason: string }> = [];

      const candidates = turnIns.filter((t) => {
        const returned = t.reviews.some((r) => r.revisionId === t.requestId);
        const hasContent = t.files.length > 0 || t.answer.trim().length > 0;
        if (returned || !hasContent) {
          skippedCount++;
          return false;
        }
        return true;
      });

      if (candidates.length > 0) {
        limitAi(actor.id);
      }

      for (const turnIn of candidates) {
        try {
          const res = await sendTurnInToWorkbench(actor, turnIn.id, turnIn.requestId, { skipRateLimit: true });
          batchId = res.batchId;
          if (res.state === 'queued') queuedCount++;
          else alreadyStartedCount++;
        } catch (err) {
          const stu = await db.get('users', turnIn.studentId);
          failed.push({
            turnInId: turnIn.id,
            studentId: turnIn.studentId,
            username: stu?.username ?? turnIn.studentId,
            reason: err instanceof Error ? err.message : '送批失败',
          });
        }
      }

      return workbenchBatchResult.parse({
        batchId,
        queuedCount,
        alreadyStartedCount,
        skippedCount,
        failed,
      });
    },
  );

  app.post(
    prefix + '/assignments/:id/return-batch',
    { schema: { params: one, response: { 200: returnHomeworkBatchResult } } },
    async (req) => {
      const actor = await teacher(req);
      const body = parseOptionalBody(req, returnHomeworkBatch);
      const assignment = exists(await db.get('assignments', req.params.id));
      const room = exists(await db.get('classes', assignment.classId));
      own(actor, room.ownerId);

      const turnIns = await db.list('assignmentTurnIns', { assignmentId: assignment.id });
      const returnedIds: string[] = [];
      let skippedPendingCount = 0;
      let skippedNeedsReviewCount = 0;

      for (const snap of turnIns) {
        if (snap.reviews.some((r) => r.revisionId === snap.requestId)) continue;
        if (!snap.gradingSubmissionId) {
          skippedPendingCount++;
          continue;
        }
        const outcome = await db.transaction(async (tx) => {
          // Lock order: assignments -> assignmentTurnIns -> submissions
          const liveAssign = await tx.lock('assignments', assignment.id);
          if (!liveAssign) return 'skip_pending' as const;
          const liveTurnIn = await tx.lock('assignmentTurnIns', snap.id);
          if (!liveTurnIn || liveTurnIn.reviews.some((r) => r.revisionId === liveTurnIn.requestId)) {
            return 'already_returned' as const;
          }
          if (!liveTurnIn.gradingSubmissionId) return 'skip_pending' as const;
          const sub = await tx.lock('submissions', liveTurnIn.gradingSubmissionId);
          if (!sub || sub.status !== 'done') return 'skip_pending' as const;
          const rows = await tx.list('questionResults', { submissionId: sub.id });
          if (!rows.length || rows.some((r) => r.status === 'regrading')) return 'skip_pending' as const;
          if (!body.includeNeedsReview && (sub.needsReviewCount > 0 || rows.some((r) => r.status === 'needs_review'))) {
            return 'skip_needs_review' as const;
          }
          const review = {
            revisionId: liveTurnIn.requestId,
            comment: body.comment,
            score: sub.totalScore,
            returnedAt: now(),
            submittedAt: liveTurnIn.submittedAt,
            answer: liveTurnIn.answer,
            files: liveTurnIn.files,
            questions: rows
              .sort((a, b) => a.orderIndex - b.orderIndex)
              .map((r) => ({ no: r.questionNo, score: r.score, maxScore: r.maxScore, comment: r.comment })),
          };
          await tx.put('assignmentTurnIns', { ...liveTurnIn, reviews: [...liveTurnIn.reviews, review] });
          return 'returned' as const;
        });

        if (outcome === 'returned') returnedIds.push(snap.id);
        else if (outcome === 'skip_needs_review') skippedNeedsReviewCount++;
        else if (outcome === 'skip_pending') skippedPendingCount++;
      }

      return returnHomeworkBatchResult.parse({
        returnedCount: returnedIds.length,
        skippedPendingCount,
        skippedNeedsReviewCount,
        returnedIds,
      });
    },
  );
}
