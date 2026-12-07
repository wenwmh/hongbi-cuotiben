import { randomUUID } from 'node:crypto';
import type { FastifyReply } from 'fastify';
import { LoginLimiter } from '@hongbi/grading-core';
import type { PageImage } from '@hongbi/pi-grader';
import { homeworkHintInput, homeworkHintResult, patchAssignment, publishAssignment, submitAssignment, z } from '@hongbi/schema';
import type { Assignment } from '@hongbi/schema';
import { now } from '@hongbi/worker';
import { removeFiles, saveUploads } from './assets.js';
import { bad, deny, exists, HttpError, one, prefix, requireState, sha256Json } from './context.js';
import type { Actor, Context } from './context.js';
import { buildFallbackHint, decodeHintImageBase64, runTieredAiHint } from './hintEngine.js';

const STUDENT_HINT_DAILY_LIMIT = 15;
const MAX_QUOTA_ENTRIES = 10_000;

export function assignmentRoutes({ app, workflow, auth, teacher, own, limitUpload }: Context) {
  const { db, storage } = workflow.deps;
  const studentHintBurst = new LoginLimiter(6, 60_000);
  const studentDailyUsage = new Map<string, { day: string; count: number }>();

  function currentDayKey() {
    return new Date().toISOString().slice(0, 10);
  }
  function getRemainingDailyQuota(studentId: string): number {
    const day = currentDayKey();
    const rec = studentDailyUsage.get(studentId);
    const used = rec && rec.day === day ? rec.count : 0;
    return Math.max(0, STUDENT_HINT_DAILY_LIMIT - used);
  }
  function consumeDailyQuota(studentId: string): number {
    const day = currentDayKey();
    const rec = studentDailyUsage.get(studentId);
    const used = rec && rec.day === day ? rec.count : 0;
    if (used >= STUDENT_HINT_DAILY_LIMIT) {
      throw new HttpError(429, `今日 AI 订正提示次数已达上限（${STUDENT_HINT_DAILY_LIMIT} 次），请结合已有提示继续思考或向老师请教`);
    }
    if (studentDailyUsage.size >= MAX_QUOTA_ENTRIES && !studentDailyUsage.has(studentId)) {
      for (const [k, v] of studentDailyUsage) {
        if (v.day !== day) studentDailyUsage.delete(k);
      }
      if (studentDailyUsage.size >= MAX_QUOTA_ENTRIES) {
        const firstKey = studentDailyUsage.keys().next().value;
        if (firstKey) studentDailyUsage.delete(firstKey);
      }
    }
    const nextUsed = used + 1;
    studentDailyUsage.set(studentId, { day, count: nextUsed });
    return Math.max(0, STUDENT_HINT_DAILY_LIMIT - nextUsed);
  }
  function refundDailyQuota(studentId: string) {
    const day = currentDayKey();
    const rec = studentDailyUsage.get(studentId);
    if (rec && rec.day === day && rec.count > 0) {
      rec.count -= 1;
    }
  }

  async function authorizeClass(actor: Actor, classId: string) {
    if (actor.role === 'student') {
      if (!(await db.list('memberships', { classId, studentId: actor.id })).length) deny();
    } else {
      own(actor, exists(await db.get('classes', classId)).ownerId);
    }
  }

  app.get(prefix + '/classes/:id/assignments', { schema: { params: one } }, async (req) => {
    const actor = await teacher(req);
    await authorizeClass(actor, req.params.id);
    return (await db.list('assignments', { classId: req.params.id }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  });

  app.post(prefix + '/classes/:id/assignments', { schema: { params: one, body: publishAssignment } }, async (req, reply) => {
    const actor = await teacher(req);
    const classId = req.params.id;
    own(actor, exists(await db.get('classes', classId)).ownerId);
    const { requestId, title, instructions, files, allowStudentAiHint } = req.body;
    const requestFingerprint = sha256Json(req.body);

    const [preExisting] = await db.list('assignments', { classId, requestId });
    if (preExisting) {
      requireState(preExisting.requestFingerprint === requestFingerprint, '作业已经发布，请关闭窗口查看已发布的内容');
      return reply.code(200).send(preExisting);
    }

    limitUpload(actor.id);
    const savedFiles = files.length ? await saveUploads(storage, files, 'assignments/' + classId) : [];
    const { assignment, created } = await db.transaction(async (tx) => {
      own(actor, exists(await tx.lock('classes', classId)).ownerId);
      const [existing] = await tx.list('assignments', { classId, requestId });
      if (existing) {
        requireState(existing.requestFingerprint === requestFingerprint, '作业已经发布，请关闭窗口查看已发布的内容');
        return { assignment: existing, created: false };
      }
      const createdRow = await tx.put('assignments', {
        id: randomUUID(),
        classId,
        requestId,
        requestFingerprint,
        title,
        instructions,
        files: savedFiles,
        allowStudentAiHint,
        createdAt: now(),
      });
      return { assignment: createdRow, created: true };
    }).catch(async (err) => {
      await removeFiles(storage, savedFiles);
      throw err;
    });
    if (!created) await removeFiles(storage, savedFiles);
    return reply.code(created ? 201 : 200).send(assignment);
  });

  app.patch(prefix + '/assignments/:id', { schema: { params: one, body: patchAssignment } }, async (req) => {
    const actor = await teacher(req);
    return db.transaction(async (tx) => {
      const existing = exists(await tx.lock('assignments', req.params.id));
      own(actor, exists(await tx.get('classes', existing.classId)).ownerId);
      return tx.put('assignments', {
        ...existing,
        allowStudentAiHint: req.body.allowStudentAiHint,
      });
    });
  });

  app.post(
    prefix + '/assignments/:id/hint',
    { schema: { params: one, body: homeworkHintInput, response: { 200: homeworkHintResult } } },
    async (req) => {
      const actor = await auth(req);
      if (actor.role !== 'student') return deny();

      const assignment = exists(await db.get('assignments', req.params.id));
      const room = exists(await db.get('classes', assignment.classId));
      if (!(await db.list('memberships', { classId: assignment.classId, studentId: actor.id })).length) {
        return deny();
      }
      if (!assignment.allowStudentAiHint) {
        throw new HttpError(403, '老师尚未为本次作业开启 AI 订正提示');
      }

      const input = req.body;
      const [turnIn] = await db.list('assignmentTurnIns', { assignmentId: assignment.id, studentId: actor.id });
      const review = turnIn?.reviews.find((r) => r.revisionId === input.revisionId);
      requireState(Boolean(review), '该版作业尚未发还，暂不可使用 AI 订正提示');

      const questionFeedback = input.questionNo
        ? review!.questions.find((q) => q.no === input.questionNo)
        : undefined;
      if (input.questionNo && !questionFeedback) {
        throw new HttpError(404, '该题不在已发还的逐题反馈中');
      }

      const decodedImages = input.studentImages.map(decodeHintImageBase64);
      const level = input.level as 1 | 2 | 3;
      const teacherFeedbackText = questionFeedback
        ? [
            `第 ${questionFeedback.no} 题（${questionFeedback.score ?? '待核'}/${questionFeedback.maxScore} 分）`,
            questionFeedback.comment,
          ]
            .filter(Boolean)
            .join('：')
        : review!.comment;

      const fallbackOpts = {
        level,
        teacherFeedback: teacherFeedbackText,
        studentMode: true,
      };

      const modelCfg = await workflow.deps.resolveModel(room.ownerId, null, 'helper');
      if (!modelCfg) {
        return homeworkHintResult.parse({
          ...buildFallbackHint(fallbackOpts),
          remainingQuota: getRemainingDailyQuota(actor.id),
          dailyLimit: STUDENT_HINT_DAILY_LIMIT,
        });
      }

      if (!studentHintBurst.take(actor.id)) {
        throw new HttpError(429, '提问过于频繁，请先思考一下再继续获取提示');
      }
      const remainingAfterConsume = consumeDailyQuota(actor.id);

      // Attach optional lost-step diagnostics (never reference answers) if this turn-in came from workbench grading
      let lostStepClues: Array<{ step: string; score: number; maxScore: number; note: string }> = [];
      let studentAnswerLatex = '';
      if (turnIn?.gradingSubmissionId && review!.revisionId === turnIn.requestId && input.questionNo) {
        const qrs = await db.list('questionResults', { submissionId: turnIn.gradingSubmissionId });
        const matchedQr = qrs.find((q) => q.questionNo === input.questionNo);
        if (matchedQr) {
          studentAnswerLatex = matchedQr.studentAnswerLatex.slice(0, 1500);
          if (!matchedQr.stepScoresOverridden) {
            lostStepClues = matchedQr.stepScores
              .filter((s) => s.score < s.maxScore)
              .slice(0, 8)
              .map((s) => ({
                step: s.step.slice(0, 200),
                score: s.score,
                maxScore: s.maxScore,
                note: s.note.slice(0, 400),
              }));
          }
        }
      }

      const pages: PageImage[] = decodedImages.map((data, idx) => ({ page: idx + 1, data }));
      const hintResult = await runTieredAiHint({
        workflow,
        modelCfg,
        level,
        studentMode: true,
        pages,
        contextPayload: {
          assignmentTitle: assignment.title,
          assignmentInstructions: assignment.instructions.slice(0, 3000),
          studentSubmittedAnswer: review!.answer.slice(0, 2000),
          teacherOverallScore: review!.score,
          teacherOverallComment: review!.comment.slice(0, 1500),
          targetQuestion: questionFeedback
            ? {
                questionNo: questionFeedback.no,
                score: questionFeedback.score,
                maxScore: questionFeedback.maxScore,
                teacherComment: questionFeedback.comment.slice(0, 1500),
                studentAnswerLatex,
                lostStepClues,
              }
            : null,
          level,
          previousHints: input.previousHints,
          studentAttempt: input.studentAttempt ?? '',
          history: input.history,
        },
        fallback: fallbackOpts,
      });

      if (!hintResult.aiGenerated) {
        refundDailyQuota(actor.id);
      }
      return homeworkHintResult.parse({
        ...hintResult,
        remainingQuota: hintResult.aiGenerated ? remainingAfterConsume : getRemainingDailyQuota(actor.id),
        dailyLimit: STUDENT_HINT_DAILY_LIMIT,
      });
    },
  );

  app.get(prefix + '/me/assignments', async (req) => {
    const actor = await auth(req);
    if (actor.role !== 'student') return deny();
    const [memberships, turnIns] = await Promise.all([
      db.list('memberships', { studentId: actor.id }),
      db.list('assignmentTurnIns', { studentId: actor.id }),
    ]);
    const byAssignment = new Map(turnIns.map((s) => [s.assignmentId, s]));
    const groups = await Promise.all(memberships.map(async ({ classId }) => {
      const [room, assignments] = await Promise.all([db.get('classes', classId), db.list('assignments', { classId })]);
      return assignments.map((a) => ({ ...a, className: exists(room).name, submission: byAssignment.get(a.id) ?? null }));
    }));
    return groups.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  });

  app.get(prefix + '/assignments/:id/turn-ins', { schema: { params: one } }, async (req) => {
    const actor = await teacher(req);
    const assignment = exists(await db.get('assignments', req.params.id));
    await authorizeClass(actor, assignment.classId);
    return db.list('assignmentTurnIns', { assignmentId: assignment.id });
  });

  app.post(prefix + '/assignments/:id/turn-ins', { schema: { params: one, body: submitAssignment } }, async (req) => {
    const actor = await auth(req);
    if (actor.role !== 'student') return deny();
    const assignment = exists(await db.get('assignments', req.params.id));
    if (!(await db.list('memberships', { classId: assignment.classId, studentId: actor.id })).length) return deny();

    const { requestId, previousRequestId, answer, files, keepFiles } = req.body;
    const requestFingerprint = sha256Json(req.body);
    const scope = { assignmentId: assignment.id, studentId: actor.id };
    const [prePrev] = await db.list('assignmentTurnIns', scope);
    if (prePrev?.requestId === requestId) {
      requireState(prePrev.requestFingerprint === requestFingerprint, '上次答案已提交，请关闭窗口再修改提交');
      return prePrev;
    }
    requireState((prePrev?.requestId ?? null) === previousRequestId, '答案已更新，请查看最新提交后再修改');
    if (!answer && !(keepFiles ? (prePrev?.files.length ?? 0) : files.length)) {
      return bad('请填写答案或上传附件');
    }

    limitUpload(actor.id);
    const savedFiles = !keepFiles && files.length
      ? await saveUploads(storage, files, 'turn-ins/' + assignment.id)
      : [];

    const { result, replayed, superseded } = await db.transaction(async (tx) => {
      const [member] = await tx.list('memberships', { classId: assignment.classId, studentId: actor.id });
      if (!member || !(await tx.lock('memberships', member.id))) return deny();
      const [previous] = await tx.list('assignmentTurnIns', scope);
      const prev = previous && exists(await tx.lock('assignmentTurnIns', previous.id));
      if (prev?.requestId === requestId) {
        requireState(prev.requestFingerprint === requestFingerprint, '上次答案已提交，请关闭窗口再修改提交');
        return { result: prev, replayed: true, superseded: [] as Assignment['files'] };
      }
      requireState((prev?.requestId ?? null) === previousRequestId, '答案已更新，请查看最新提交后再修改');
      const attachments = keepFiles ? prev?.files ?? [] : savedFiles;
      if (!answer && !attachments.length) return bad('请填写答案或上传附件');
      const reviews = prev?.reviews ?? [];
      let obsolete: Assignment['files'] = [];
      if (!keepFiles && prev) {
        const retained = new Set(reviews.flatMap((review) => review.files.map((file) => file.key)));
        obsolete = prev.files.filter((file) => !retained.has(file.key));
      }
      const stored = await tx.put('assignmentTurnIns', {
        ...scope,
        id: prev?.id ?? randomUUID(),
        requestId,
        requestFingerprint,
        answer,
        files: attachments,
        submittedAt: now(),
        reviews,
      });
      return { result: stored, replayed: false, superseded: obsolete };
    }).catch(async (err) => {
      await removeFiles(storage, savedFiles);
      throw err;
    });
    if (replayed) await removeFiles(storage, savedFiles);
    else await removeFiles(storage, superseded);
    return result;
  });

  const fileParams = one.extend({ fileId: z.uuid() });
  async function download(reply: FastifyReply, files: Assignment['files'], fileId: string) {
    const file = exists(files.find((f) => f.key.endsWith('/' + fileId)));
    return reply.type(file.mime).header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(file.name))
      .send(await storage.get(file.key));
  }
  app.get(prefix + '/assignments/:id/files/:fileId', { schema: { params: fileParams } }, async (req, reply) => {
    const actor = await auth(req);
    const assignment = exists(await db.get('assignments', req.params.id));
    await authorizeClass(actor, assignment.classId);
    return download(reply, assignment.files, req.params.fileId);
  });
  app.get(prefix + '/turn-ins/:id/files/:fileId', { schema: { params: fileParams } }, async (req, reply) => {
    const actor = await auth(req);
    const turnIn = exists(await db.get('assignmentTurnIns', req.params.id));
    if (actor.role === 'student' && actor.id !== turnIn.studentId) return deny();
    const assignment = exists(await db.get('assignments', turnIn.assignmentId));
    await authorizeClass(actor, assignment.classId);
    return download(reply, [...turnIn.files, ...turnIn.reviews.flatMap((r) => r.files)], req.params.fileId);
  });
}
