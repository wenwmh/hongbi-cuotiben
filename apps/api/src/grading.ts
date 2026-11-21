import { randomUUID } from 'node:crypto';
import { naturalQuestionCompare, pageKey } from '@hongbi/grading-core';
import { isBuiltinPromptId } from '@hongbi/pi-grader';
import {
  batchPatch,
  createBatch,
  createQuestionResult,
  createSubmission,
  id,
  linkPaperResult,
  mergeResultsInput,
  normalizeQuestionNo,
  promotePaperInput,
  publishPatch,
  regradeInput,
  resultPatch,
  splitResultInput,
  z,
} from '@hongbi/schema';
import type { Mistake, QuestionResult, Submission } from '@hongbi/schema';
import { byOrder, linkPaper, now, promoteBatchPaper, recompute, syncMistake } from '@hongbi/worker';
import type { Actor, Context } from './context.js';
import { HttpError, bad, deny, exists, one, parseOptionalBody, prefix, requireState } from './context.js';
import {
  lockAndValidatePromptTemplateId,
  validatePromptTemplateId,
  withLockedDefaultPrompt,
} from './prompts.js';

interface UndoSnapshot {
  token: string;
  ownerId: string;
  batchId: string;
  resultId: string;
  expectedUpdatedAt: string;
  expectedScore: number | null;
  expectedVerdict: QuestionResult['verdict'];
  expectedStatus: QuestionResult['status'];
  expectedComment: string;
  expectedMistakeId: string | null;
  expectedMistakeSnapshot: string | null;
  previousResult: QuestionResult;
  previousMistake: Mistake | null;
  expiresAt: number;
}

const UNDO_TTL_MS = 15 * 60_000;
const UNDO_MAX_ENTRIES = 1000;
import { removeFiles, saveUploads, streamEvents } from './assets.js';
import { exportBatch, exportPdf } from './exports.js';
export function gradingRoutes(ctx: Context) {
  const { app, teacher, own, workflow, enqueue, limitAi } = ctx,
    { db, events, storage } = workflow.deps;
  const undoSnapshots = new Map<string, UndoSnapshot>();
  const invalidateUndoForResult = (resultId: string) => {
    for (const [k, v] of undoSnapshots) {
      if (v.resultId === resultId) undoSnapshots.delete(k);
    }
  };
  const saveUndoSnapshot = (snap: UndoSnapshot) => {
    const nowMs = Date.now();
    for (const [k, v] of undoSnapshots) {
      if (v.expiresAt <= nowMs || v.resultId === snap.resultId) undoSnapshots.delete(k);
    }
    if (undoSnapshots.size >= UNDO_MAX_ENTRIES) {
      const oldest = undoSnapshots.keys().next().value;
      if (oldest) undoSnapshots.delete(oldest);
    }
    undoSnapshots.set(snap.token, snap);
  };
  async function readBatch(a: Actor, id: string) {
    const b = exists(await db.get('batches', id));
    own(a, b.ownerId);
    return b;
  }
  async function readSub(a: Actor, id: string) {
    const sub = exists(await db.get('submissions', id));
    return { sub, b: await readBatch(a, sub.batchId) };
  }
  app.get(prefix + '/batches', async (req) => {
    const a = await teacher(req);
    return db.batchSummaries(a.role === 'admin' ? undefined : a.id);
  });
  app.post(prefix + '/batches', { schema: { body: createBatch } }, async (req, reply) => {
    const a = await teacher(req),
      bid = randomUUID(),
      { classId, paperId, providerId, promptTemplateId, highRes } = req.body;
    if (classId && exists(await db.get('classes', classId)).ownerId !== a.id) deny();
    if (paperId && exists(await db.get('papers', paperId)).ownerId !== a.id) deny();
    if (providerId && !(await workflow.deps.resolveModel(a.id, providerId))) bad('不可用的模型接口');
    if (promptTemplateId !== undefined && promptTemplateId !== null) {
      await validatePromptTemplateId(db, a.id, 'grade', promptTemplateId);
    }
    const files = await saveUploads(storage, req.body.referenceFiles, 'originals/batch/' + bid);
    // 严格遵守全局拓扑锁序：promptTemplates → batches → papers → classes → users
    // 在锁 users 或执行带 paper_id 外键的 INSERT batches 之前，先锁被引用试卷并复核归属，杜绝与 DELETE 提取模板产生 AB-BA 死锁
    const lockBatchRefs = async (tx: typeof db) => {
      if (paperId) {
        const livePaper = exists(await tx.lock('papers', paperId));
        if (livePaper.ownerId !== a.id) deny();
      }
      if (classId) {
        const liveClass = exists(await tx.lock('classes', classId));
        if (liveClass.ownerId !== a.id) deny();
      }
    };
    const persistBatch =
      promptTemplateId !== undefined
        ? db.transaction(async (tx) => {
            if (promptTemplateId !== null) {
              await lockAndValidatePromptTemplateId(tx, a.id, 'grade', promptTemplateId);
            }
            await lockBatchRefs(tx);
            const resolvedHighRes =
              highRes !== undefined
                ? highRes
                : ((await tx.get('users', a.id))?.prefs.defaultHighRes ?? a.prefs.defaultHighRes ?? false);
            return tx.put('batches', {
              ...req.body,
              id: bid,
              ownerId: a.id,
              promptTemplateId,
              highRes: resolvedHighRes,
              referenceFiles: files,
              createdAt: now(),
            });
          })
        : withLockedDefaultPrompt(
            db,
            a.id,
            'grade',
            a.prefs.defaultGradePromptId,
            async (tx, resolvedPromptTemplateId, liveUser) => {
              const resolvedHighRes =
                highRes !== undefined
                  ? highRes
                  : (liveUser?.prefs.defaultHighRes ?? a.prefs.defaultHighRes ?? false);
              return tx.put('batches', {
                ...req.body,
                id: bid,
                ownerId: a.id,
                promptTemplateId: resolvedPromptTemplateId,
                highRes: resolvedHighRes,
                referenceFiles: files,
                createdAt: now(),
              });
            },
            lockBatchRefs,
          );
    const b = await persistBatch.catch(async (e) => {
      await removeFiles(storage, files);
      throw e;
    });
    return reply.code(201).send(b);
  });
  app.patch(prefix + '/batches/:id', { schema: { params: one, body: batchPatch } }, async (req) => {
    const a = await teacher(req);
    const b = await readBatch(a, req.params.id);
    return db.transaction(async (tx) => {
      if (req.body.promptTemplateId && !isBuiltinPromptId(req.body.promptTemplateId)) {
        await tx.lock('promptTemplates', req.body.promptTemplateId);
      }
      const live = exists(await tx.lock('batches', b.id));
      own(a, live.ownerId);
      if (req.body.promptTemplateId) {
        await lockAndValidatePromptTemplateId(tx, live.ownerId, 'grade', req.body.promptTemplateId);
      }
      return tx.put('batches', {
        ...live,
        ...(req.body.promptTemplateId !== undefined
          ? { promptTemplateId: req.body.promptTemplateId }
          : {}),
        ...(req.body.highRes !== undefined ? { highRes: req.body.highRes } : {}),
        ...(req.body.instructions !== undefined ? { instructions: req.body.instructions } : {}),
      });
    });
  });
  app.get(prefix + '/batches/:id', { schema: { params: one } }, async (req) => {
    const b = await readBatch(await teacher(req), req.params.id),
      p = b.paperId ? await db.get('papers', b.paperId) : null;
    return {
      ...b,
      paper: p ? { id: p.id, title: p.title, subject: p.subject, status: p.status } : null,
      submissions: await db.list('submissions', { batchId: b.id }),
    };
  });
  async function cleanup(s: Submission) {
    await removeFiles(storage, s.sourceFiles);
    if (s.exportKey) await storage.delete(s.exportKey);
    for (let page = 1; page <= s.pageCount; page++)
      for (const r of ['preview', 'full'] as const)
        await storage.delete(pageKey('submission', s.id, page, r));
  }
  app.delete(prefix + '/batches/:id', { schema: { params: one } }, async (req, reply) => {
    const b = await readBatch(await teacher(req), req.params.id),
      subs = await db.list('submissions', { batchId: b.id });
    requireState(!subs.some((s) => s.status === 'grading'), '请等待批改完成');
    await db.remove('batches', b.id);
    await removeFiles(storage, b.referenceFiles);
    for (const s of subs) await cleanup(s);
    return reply.code(204).send();
  });
  app.patch(prefix + '/batches/:id/publish', { schema: { params: one, body: publishPatch } }, async (req) => {
    const b = await readBatch(await teacher(req), req.params.id);
    return db.transaction(async (tx) =>
      tx.put('batches', { ...exists(await tx.lock('batches', b.id)), ...req.body }),
    );
  });
  app.post(
    prefix + '/batches/:id/link-paper',
    { schema: { params: one, body: z.object({ paperId: id }), response: { 200: linkPaperResult } } },
    async (req) => {
      const a = await teacher(req),
        b = await readBatch(a, req.params.id),
        p = exists(await db.get('papers', req.body.paperId));
      if (b.ownerId !== p.ownerId) deny();
      return linkPaper(db, b, p.id);
    },
  );
  app.post(
    prefix + '/batches/:id/submissions',
    { schema: { params: one, body: createSubmission } },
    async (req, reply) => {
      const a = await teacher(req),
        b = await readBatch(a, req.params.id),
        sid = randomUUID(),
        { label, studentId } = req.body;
      limitAi(a.id);
      if (
        studentId &&
        (!b.classId ||
          !(await db.list('memberships', { classId: b.classId, studentId })).length ||
          exists(await db.get('users', studentId)).role !== 'student')
      )
        deny();
      const files = await saveUploads(storage, req.body.files, 'originals/submission/' + sid),
        at = now();
      const s = await db
        .put('submissions', {
          id: sid,
          batchId: b.id,
          label,
          studentId,
          sourceFiles: files,
          createdAt: at,
          updatedAt: at,
        })
        .catch(async (e) => {
          await removeFiles(storage, files);
          throw e;
        });
      await workflow.subEvent(s);
      await enqueue({ type: 'grade_submission', id: sid });
      return reply.code(201).send(s);
    },
  );
  async function queueSub(id: string, failedOnly: boolean) {
    const next = await db.transaction(async (tx) => {
      const s = exists(await tx.lock('submissions', id));
      if (failedOnly && s.status !== 'failed') return;
      requireState(['done', 'failed'].includes(s.status), '答卷正在处理中');
      requireState(
        !(await tx.list('questionResults', { submissionId: id, status: 'regrading' })).length,
        '请等待单题重批完成',
      );
      const submission = await tx.put('submissions', {
        ...s,
        status: 'queued',
        exportKey: null,
        error: null,
        progressText: '',
        updatedAt: now(),
      });
      return { submission, oldExportKey: s.exportKey };
    });
    if (next) {
      try {
        await workflow.subEvent(next.submission);
        await enqueue({ type: 'grade_submission', id });
      } finally {
        if (next.oldExportKey) await storage.delete(next.oldExportKey);
      }
    }
    return next?.submission;
  }
  app.post(prefix + '/batches/:id/run', { schema: { params: one } }, async (req) => {
    const a = await teacher(req),
      b = await readBatch(a, req.params.id);
    limitAi(a.id);
    let queued = 0;
    for (const s of await db.list('submissions', { batchId: b.id, status: 'failed' }))
      if (await queueSub(s.id, true)) queued++;
    return { queued };
  });
  app.get(prefix + '/batches/:id/events', { schema: { params: one } }, async (req, reply) => {
    const authorize = async () => readBatch(await teacher(req), req.params.id),
      b = await authorize();
    await streamEvents(req, reply, events, 'batch-' + b.id, authorize, () =>
      db.list('submissions', { batchId: b.id }),
    );
  });
  app.get(prefix + '/batches/:id/stats', { schema: { params: one } }, async (req) => {
    const b = await readBatch(await teacher(req), req.params.id),
      rows = new Map<
        string,
        {
          questionNo: string;
          paperQuestionId: string | null;
          count: number;
          scored: number;
          sum: number;
          maxSum: number;
          wrong: number;
          samples: Array<{
            submissionId: string;
            label: string;
            score: number | null;
            maxScore: number;
            verdict: string;
            studentAnswerLatex: string;
            comment: string;
          }>;
        }
      >();
    for (const s of await db.list('submissions', { batchId: b.id, status: 'done' }))
      for (const r of await db.list('questionResults', { submissionId: s.id })) {
        const key = r.paperQuestionId ?? normalizeQuestionNo(r.questionNo),
          v = rows.get(key) ?? {
            questionNo: r.questionNo,
            paperQuestionId: r.paperQuestionId,
            count: 0,
            scored: 0,
            sum: 0,
            maxSum: 0,
            wrong: 0,
            samples: [],
          };
        v.count++;
        v.maxSum += r.maxScore;
        if (r.score !== null) {
          v.sum += r.score;
          v.scored++;
        }
        v.wrong += Number(['wrong', 'partial', 'blank'].includes(r.verdict));
        v.samples.push({
          submissionId: s.id,
          label: s.label,
          score: r.score,
          maxScore: r.maxScore,
          verdict: r.verdict,
          studentAnswerLatex: r.studentAnswerLatex,
          comment: r.comment,
        });
        rows.set(key, v);
      }
    return [...rows.values()]
      .sort((a, b) => naturalQuestionCompare(a.questionNo, b.questionNo))
      .map((v) => ({
        questionNo: v.questionNo,
        paperQuestionId: v.paperQuestionId,
        count: v.count,
        averageScore: v.scored ? v.sum / v.scored : null,
        maxScore: v.count ? v.maxSum / v.count : null,
        errorRate: v.wrong / v.count,
        samples: v.samples.slice(0, 50),
      }));
  });
  app.post(
    prefix + '/batches/:id/promote-paper',
    { schema: { params: one, body: promotePaperInput } },
    async (req, reply) => {
      const b = await readBatch(await teacher(req), req.params.id);
      const promoted = await promoteBatchPaper(
        db,
        storage,
        b,
        req.body.submissionId,
        req.body.title,
        req.body.subject ?? '',
      );
      return reply.code(201).send(promoted);
    },
  );
  app.post(prefix + '/batches/:id/summary', { schema: { params: one } }, async (req) => {
    const a = await teacher(req),
      b = await readBatch(a, req.params.id);
    limitAi(a.id);
    const doneSubs = await db.list('submissions', { batchId: b.id, status: 'done' });
    requireState(doneSubs.length > 0, '请等待至少 1 份答卷批改完成后再生成全班讲评总结');
    const qMap = new Map<
      string,
      { questionNo: string; attempts: number; sum: number; maxSum: number; wrong: number; comments: string[] }
    >();
    let totalScoreSum = 0,
      scoredSubCount = 0,
      maxScoreRef: number | null = null;
    for (const s of doneSubs) {
      if (s.totalScore !== null) {
        totalScoreSum += s.totalScore;
        scoredSubCount++;
      }
      if (s.maxScore !== null) maxScoreRef = s.maxScore;
      for (const r of await db.list('questionResults', { submissionId: s.id })) {
        const key = normalizeQuestionNo(r.questionNo);
        const cur = qMap.get(key) ?? {
          questionNo: r.questionNo,
          attempts: 0,
          sum: 0,
          maxSum: 0,
          wrong: 0,
          comments: [],
        };
        cur.attempts++;
        cur.sum += r.score ?? 0;
        cur.maxSum += r.maxScore;
        if (['wrong', 'partial', 'blank'].includes(r.verdict)) {
          cur.wrong++;
          if (r.comment && cur.comments.length < 4) cur.comments.push(r.comment.slice(0, 120));
        }
        qMap.set(key, cur);
      }
    }
    const aiSummary = await workflow.summarizeBatch(b.ownerId, {
      batchTitle: b.title,
      doneCount: doneSubs.length,
      averageScore: scoredSubCount ? Number((totalScoreSum / scoredSubCount).toFixed(2)) : null,
      maxScore: maxScoreRef,
      questionStats: [...qMap.values()]
        .sort((x, y) => naturalQuestionCompare(x.questionNo, y.questionNo))
        .map((q) => ({
          questionNo: q.questionNo,
          attempts: q.attempts,
          avgScore: Number((q.sum / Math.max(1, q.attempts)).toFixed(2)),
          maxScore: Number((q.maxSum / Math.max(1, q.attempts)).toFixed(2)),
          errorRate: Number((q.wrong / Math.max(1, q.attempts)).toFixed(3)),
          sampleComments: q.comments,
        })),
      studentScores: doneSubs.map((s) => ({
        label: s.label,
        totalScore: s.totalScore,
        maxScore: s.maxScore,
        needsReviewCount: s.needsReviewCount,
      })),
    });
    const saved = await db.transaction(async (tx) => {
      const live = exists(await tx.lock('batches', b.id));
      return tx.put('batches', { ...live, aiSummary });
    });
    return saved.aiSummary;
  });
  app.get(
    prefix + '/batches/:id/export/:format',
    { schema: { params: one.extend({ format: z.enum(['csv', 'zip']) }) } },
    async (req, reply) => {
      const b = await readBatch(await teacher(req), req.params.id),
        f = req.params.format;
      return reply
        .header('Content-Disposition', `attachment; filename="grades.${f}"`)
        .type(f === 'csv' ? 'text/csv; charset=utf-8' : 'application/zip')
        .send(await exportBatch(workflow, b, f));
    },
  );
  app.get(prefix + '/submissions/:id', { schema: { params: one } }, async (req) => {
    const { sub, b } = await readSub(await teacher(req), req.params.id),
      qs = new Map(
        (b.paperId ? await db.list('paperQuestions', { paperId: b.paperId }) : []).map((q) => [q.id, q]),
      );
    return {
      ...sub,
      results: (await db.list('questionResults', { submissionId: sub.id })).sort(byOrder).map((r) => ({
        ...r,
        paperQuestion: r.paperQuestionId ? (qs.get(r.paperQuestionId) ?? null) : null,
      })),
    };
  });
  app.post(prefix + '/submissions/:id/run', { schema: { params: one } }, async (req) => {
    const a = await teacher(req),
      { sub } = await readSub(a, req.params.id);
    limitAi(a.id);
    return queueSub(sub.id, false);
  });
  app.delete(prefix + '/submissions/:id', { schema: { params: one } }, async (req, reply) => {
    const { sub } = await readSub(await teacher(req), req.params.id);
    requireState(sub.status !== 'grading', '请等待批改完成');
    await db.remove('submissions', sub.id);
    await cleanup(sub);
    return reply.code(204).send();
  });
  app.get(
    prefix + '/submissions/:id/pages/:page',
    {
      schema: {
        params: one.extend({ page: z.coerce.number().int().positive() }),
        querystring: z.object({ resolution: z.enum(['preview', 'full']).default('preview') }),
      },
    },
    async (req, reply) => {
      const { sub } = await readSub(await teacher(req), req.params.id);
      exists(req.params.page <= sub.pageCount ? sub : undefined);
      return reply
        .type('image/jpeg')
        .send(await storage.get(pageKey('submission', sub.id, req.params.page, req.query.resolution)));
    },
  );
  app.get(prefix + '/submissions/:id/export.pdf', { schema: { params: one } }, async (req, reply) => {
    const { sub } = await readSub(await teacher(req), req.params.id);
    return reply
      .header('Content-Disposition', 'attachment; filename="graded.pdf"')
      .type('application/pdf')
      .send(await exportPdf(workflow, sub.id));
  });
  const params = z.object({ resultId: id });
  app.patch(prefix + '/results/:resultId', { schema: { params, body: resultPatch } }, async (req, reply) => {
    const a = await teacher(req),
      r = exists(await db.get('questionResults', req.params.resultId)),
      { b } = await readSub(a, r.submissionId);
    const saved = await db.transaction(async (tx) => {
      const sub = exists(await tx.lock('submissions', r.submissionId)),
        live = exists(await tx.lock('questionResults', r.id));
      requireState(sub.status === 'done' && live.status !== 'regrading', '本题正在处理中');
      const foundMistake = (await tx.list('mistakes', { questionResultId: live.id }))[0] ?? null;
      // 在错题行锁内拍摄恢复快照，防止并发订正遗漏
      const lockedPrevMistake = foundMistake ? ((await tx.lock('mistakes', foundMistake.id)) ?? null) : null;
      const previousResult = structuredClone(live);
      const previousMistake = lockedPrevMistake ? structuredClone(lockedPrevMistake) : null;
      const v = req.body;
      const score =
        v.score ??
        (v.verdict === 'correct'
          ? live.maxScore
          : v.verdict === 'blank' || v.verdict === 'wrong'
            ? 0
            : live.score);
      if (score !== null && score > live.maxScore) bad('得分不得大于满分');
      const verdict =
        v.verdict ??
        (v.score === undefined
          ? live.verdict
          : score === live.maxScore
            ? 'correct'
            : score === 0
              ? 'wrong'
              : 'partial');
      const status =
        v.status ??
        (v.score === undefined && v.verdict === undefined
          ? live.status
          : verdict === 'review'
            ? 'needs_review'
            : 'ok');
      if (status === 'ok' && (score === null || verdict === 'review'))
        bad('请先给出有效得分与明确判定后再确认');
      const row = await tx.put('questionResults', {
        ...live,
        ...v,
        score,
        verdict,
        status,
        teacherOverridden: true,
        wrongExcerptLatex: verdict === 'correct' ? null : live.wrongExcerptLatex,
        updatedAt: now(),
      });
      await syncMistake(
        tx,
        b.ownerId,
        row,
        row.paperQuestionId ? await tx.get('paperQuestions', row.paperQuestionId) : undefined,
      );
      const afterMistake = (await tx.list('mistakes', { questionResultId: row.id }))[0] ?? null;
      const { oldExportKey } = await recompute(tx, sub);
      return { row, oldExportKey, previousResult, previousMistake, afterMistake };
    });
    const undoToken = randomUUID();
    saveUndoSnapshot({
      token: undoToken,
      ownerId: a.id,
      batchId: b.id,
      resultId: saved.row.id,
      expectedUpdatedAt: saved.row.updatedAt,
      expectedScore: saved.row.score,
      expectedVerdict: saved.row.verdict,
      expectedStatus: saved.row.status,
      expectedComment: saved.row.comment,
      expectedMistakeId: saved.afterMistake?.id ?? null,
      expectedMistakeSnapshot: saved.afterMistake ? JSON.stringify(saved.afterMistake) : null,
      previousResult: saved.previousResult,
      previousMistake: saved.previousMistake,
      expiresAt: Date.now() + UNDO_TTL_MS,
    });
    await workflow.resultEvent(b.id, saved.row);
    if (saved.oldExportKey) await storage.delete(saved.oldExportKey).catch(() => {});
    return reply.header('X-Undo-Token', undoToken).send(saved.row);
  });
  app.post(
    prefix + '/results/:resultId/undo',
    { schema: { params, body: z.strictObject({ token: z.string().min(1).max(128) }) } },
    async (req) => {
      const a = await teacher(req),
        r = exists(await db.get('questionResults', req.params.resultId)),
        { b } = await readSub(a, r.submissionId);
      const snap = undoSnapshots.get(req.body.token);
      if (
        !snap ||
        snap.expiresAt <= Date.now() ||
        snap.ownerId !== a.id ||
        snap.resultId !== r.id
      ) {
        throw new HttpError(409, '该次改判已过期或不可撤销');
      }
      const restored = await db.transaction(async (tx) => {
        const sub = exists(await tx.lock('submissions', r.submissionId)),
          live = exists(await tx.lock('questionResults', r.id));
        requireState(sub.status === 'done' && live.status !== 'regrading', '本题正在处理中，暂不可撤销');
        // 严格校验题目结果版本与关联错题状态，绝不覆盖后续改判或错题本订正
        requireState(
          live.updatedAt === snap.expectedUpdatedAt &&
            live.score === snap.expectedScore &&
            live.verdict === snap.expectedVerdict &&
            live.status === snap.expectedStatus &&
            live.comment === snap.expectedComment,
          '该题之后已有新修改，不能撤销较早的操作',
        );
        const currentMistakes = await tx.list('mistakes', { questionResultId: live.id });
        if (snap.expectedMistakeId === null) {
          requireState(currentMistakes.length === 0, '关联错题之后已有新变化，不能撤销该次改判');
        } else {
          const lockedMistake = await tx.lock('mistakes', snap.expectedMistakeId);
          // 完整序列化比对错题全部字段，即使时钟在同一毫秒内新增订正/变式/改状态也必然 409 拒绝覆盖
          requireState(
            Boolean(
              lockedMistake &&
                currentMistakes.length === 1 &&
                lockedMistake.id === snap.expectedMistakeId &&
                JSON.stringify(lockedMistake) === snap.expectedMistakeSnapshot,
            ),
            '关联错题之后已有新订正或编辑，不能撤销该次改判',
          );
        }
        const restoredRow = await tx.put('questionResults', {
          ...snap.previousResult,
          updatedAt: now(),
        });
        if (snap.previousMistake) {
          const pqExists = snap.previousMistake.paperQuestionId
            ? Boolean(await tx.get('paperQuestions', snap.previousMistake.paperQuestionId))
            : false;
          for (const cm of currentMistakes) {
            if (cm.id !== snap.previousMistake.id) await tx.remove('mistakes', cm.id);
          }
          await tx.put('mistakes', {
            ...snap.previousMistake,
            paperQuestionId: pqExists ? snap.previousMistake.paperQuestionId : null,
            updatedAt: now(),
          });
        } else {
          for (const cm of currentMistakes) await tx.remove('mistakes', cm.id);
        }
        const { oldExportKey } = await recompute(tx, sub);
        return { row: restoredRow, oldExportKey };
      });
      undoSnapshots.delete(req.body.token);
      await workflow.resultEvent(b.id, restored.row);
      if (restored.oldExportKey) await storage.delete(restored.oldExportKey).catch(() => {});
      return restored.row;
    },
  );
  app.post(prefix + '/results/:resultId/regrade', { schema: { params } }, async (req, reply) => {
    const a = await teacher(req),
      r = exists(await db.get('questionResults', req.params.resultId)),
      { b } = await readSub(a, r.submissionId);
    const body = parseOptionalBody(req, regradeInput);
    if (body.promptTemplateId) {
      await validatePromptTemplateId(db, b.ownerId, 'grade', body.promptTemplateId);
    }
    limitAi(a.id);
    const requestId = randomUUID();
    const nextRegradeOptions = {
      requestId,
      ...(body.instructions !== undefined ? { instructions: body.instructions } : {}),
      ...(body.promptTemplateId !== undefined ? { promptTemplateId: body.promptTemplateId } : {}),
    };
    const row = await db.transaction(async (tx) => {
      if (body.promptTemplateId && !isBuiltinPromptId(body.promptTemplateId)) {
        await tx.lock('promptTemplates', body.promptTemplateId);
      }
      const sub = exists(await tx.lock('submissions', r.submissionId)),
        live = exists(await tx.lock('questionResults', r.id));
      const liveBatch = exists(await tx.get('batches', sub.batchId));
      own(a, liveBatch.ownerId);
      if (body.promptTemplateId) {
        await lockAndValidatePromptTemplateId(tx, liveBatch.ownerId, 'grade', body.promptTemplateId);
      }
      requireState(sub.status === 'done' && live.status !== 'regrading', '本题正在处理中');
      return tx.put('questionResults', {
        ...live,
        status: 'regrading',
        regradeOptions: nextRegradeOptions,
        updatedAt: now(),
      });
    });
    invalidateUndoForResult(r.id);
    await workflow.resultEvent(b.id, row);
    await enqueue({
      type: 'regrade_question',
      id: r.id,
      requestId,
      ...(body.instructions !== undefined ? { instructions: body.instructions } : {}),
      ...(body.promptTemplateId !== undefined ? { promptTemplateId: body.promptTemplateId } : {}),
    });
    return reply.code(202).send(row);
  });
  app.post(
    prefix + '/submissions/:id/results',
    { schema: { params: one, body: createQuestionResult } },
    async (req, reply) => {
      const a = await teacher(req),
        { b } = await readSub(a, req.params.id);
      if (req.body.autoRegrade) limitAi(a.id);
      const saved = await db.transaction(async (tx) => {
        const sub = exists(await tx.lock('submissions', req.params.id));
        requireState(sub.status === 'done', '请等待答卷批改完成后再补录题目');
        const rows = (await tx.list('questionResults', { submissionId: sub.id })).sort(byOrder);
        const normNo = normalizeQuestionNo(req.body.questionNo);
        if (rows.some((r) => normalizeQuestionNo(r.questionNo) === normNo)) bad(`题号「${req.body.questionNo}」已存在`);
        const qs = b.paperId ? await tx.list('paperQuestions', { paperId: b.paperId }) : [];
        const matchedQ = qs.find((q) => normalizeQuestionNo(q.no) === normNo);
        const autoRegrade = req.body.autoRegrade;
        const score = req.body.score ?? (autoRegrade ? null : 0);
        if (score !== null && score > req.body.maxScore) bad('得分不得大于满分');
        const verdict =
          req.body.verdict ??
          (autoRegrade
            ? 'review'
            : score === req.body.maxScore
              ? 'correct'
              : score === 0
                ? 'wrong'
                : 'partial');
        const status = autoRegrade ? 'regrading' : verdict === 'review' ? 'needs_review' : 'ok';
        const autoRegradeRequestId = autoRegrade ? randomUUID() : undefined;
        const row = await tx.put('questionResults', {
          id: randomUUID(),
          submissionId: sub.id,
          paperQuestionId: matchedQ?.id ?? null,
          orderIndex: rows.length,
          questionNo: req.body.questionNo,
          page: Math.min(Math.max(1, sub.pageCount || 1), req.body.page),
          anchorY: req.body.anchorY ?? null,
          verdict,
          score,
          maxScore: req.body.maxScore,
          status,
          studentAnswerLatex: req.body.studentAnswerLatex ?? '',
          comment: req.body.comment ?? (autoRegrade ? '教师补录漏题，等待 AI 定向批改' : ''),
          wrongExcerptLatex: null,
          teacherOverridden: !autoRegrade,
          aiMeta: null,
          regradeOptions: autoRegradeRequestId ? { requestId: autoRegradeRequestId } : null,
          updatedAt: now(),
        });
        await syncMistake(tx, b.ownerId, row, matchedQ);
        const { oldExportKey } = await recompute(tx, sub);
        return { row, oldExportKey, requestId: autoRegradeRequestId };
      });
      await workflow.resultEvent(b.id, saved.row);
      try {
        if (req.body.autoRegrade) {
          await enqueue({
            type: 'regrade_question',
            id: saved.row.id,
            ...(saved.requestId ? { requestId: saved.requestId } : {}),
          });
        }
      } finally {
        if (saved.oldExportKey) await storage.delete(saved.oldExportKey).catch(() => {});
      }
      return reply.code(201).send(saved.row);
    },
  );
  app.post(
    prefix + '/results/:resultId/split',
    { schema: { params, body: splitResultInput } },
    async (req) => {
      const a = await teacher(req),
        target = exists(await db.get('questionResults', req.params.resultId)),
        { b } = await readSub(a, target.submissionId);
      if (req.body.autoRegrade) limitAi(a.id);
      const saved = await db.transaction(async (tx) => {
        const sub = exists(await tx.lock('submissions', target.submissionId));
        const all = (await tx.list('questionResults', { submissionId: sub.id })).sort(byOrder);
        const live = exists(all.find((x) => x.id === target.id));
        requireState(sub.status === 'done' && live.status !== 'regrading', '本题正在处理中，暂不可拆分');
        const otherNos = new Set(all.filter((x) => x.id !== live.id).map((x) => normalizeQuestionNo(x.questionNo)));
        const seen = new Set<string>();
        const qs = b.paperId ? await tx.list('paperQuestions', { paperId: b.paperId }) : [];
        const qByNo = new Map(qs.map((q) => [normalizeQuestionNo(q.no), q]));
        for (const p of req.body.parts) {
          const norm = normalizeQuestionNo(p.questionNo);
          if (otherNos.has(norm) || seen.has(norm)) bad(`拆出题号「${p.questionNo}」与现有题号重复`);
          seen.add(norm);
          if (p.score != null && p.score > p.maxScore) bad(`题号「${p.questionNo}」得分不得大于满分`);
        }
        const idx = all.findIndex((x) => x.id === live.id);
        const shift = req.body.parts.length - 1;
        // 先为原后续题目腾出 orderIndex 空间
        for (let i = all.length - 1; i > idx; i--) {
          await tx.put('questionResults', { ...all[i], orderIndex: all[i].orderIndex + shift, updatedAt: now() });
        }
        const createdRows = [];
        for (let i = 0; i < req.body.parts.length; i++) {
          const part = req.body.parts[i];
          const isFirst = i === 0;
          const matchedQ = qByNo.get(normalizeQuestionNo(part.questionNo));
          const autoRegrade = req.body.autoRegrade;
          const score =
            part.score !== undefined ? part.score : autoRegrade ? null : isFirst ? Math.min(live.score ?? 0, part.maxScore) : null;
          const verdict =
            part.verdict ??
            (autoRegrade
              ? 'review'
              : score === null
                ? 'review'
                : score === part.maxScore
                  ? 'correct'
                  : score === 0
                    ? 'wrong'
                    : 'partial');
          const status = autoRegrade ? 'regrading' : verdict === 'review' || score === null ? 'needs_review' : 'ok';
          const partRequestId = autoRegrade ? randomUUID() : undefined;
          const row = await tx.put('questionResults', {
            id: isFirst ? live.id : randomUUID(),
            submissionId: sub.id,
            paperQuestionId: matchedQ?.id ?? null,
            orderIndex: idx + i,
            questionNo: part.questionNo,
            page: part.page ?? live.page,
            anchorY: part.anchorY !== undefined ? part.anchorY : live.anchorY,
            verdict,
            score,
            maxScore: part.maxScore,
            status,
            studentAnswerLatex: part.studentAnswerLatex ?? (isFirst ? live.studentAnswerLatex : ''),
            comment: part.comment ?? (isFirst ? live.comment : ''),
            wrongExcerptLatex: isFirst ? live.wrongExcerptLatex : null,
            teacherOverridden: !autoRegrade,
            aiMeta: isFirst ? live.aiMeta : null,
            regradeOptions: partRequestId ? { requestId: partRequestId } : null,
            updatedAt: now(),
          });
          await syncMistake(tx, b.ownerId, row, matchedQ);
          createdRows.push(row);
        }
        const { oldExportKey } = await recompute(tx, sub);
        return { rows: createdRows, oldExportKey };
      });
      invalidateUndoForResult(target.id);
      for (const r of saved.rows) await workflow.resultEvent(b.id, r);
      // 先完成全部小问入队及失败补偿，再异步清理旧导出 PDF（清理缓存失败绝不能让小问停留在无任务的 regrading 状态）
      if (req.body.autoRegrade) {
        for (let i = 0; i < saved.rows.length; i++) {
          try {
            const reqId = saved.rows[i].regradeOptions?.requestId;
            await enqueue({
              type: 'regrade_question',
              id: saved.rows[i].id,
              ...(reqId ? { requestId: reqId } : {}),
            });
          } catch (err) {
            for (let j = i; j < saved.rows.length; j++) {
              await workflow
                .failRegrade(saved.rows[j].id, saved.rows[j].regradeOptions?.requestId ?? null)
                .catch(() => {});
            }
            if (saved.oldExportKey) await storage.delete(saved.oldExportKey).catch(() => {});
            throw err;
          }
        }
      }
      if (saved.oldExportKey) await storage.delete(saved.oldExportKey).catch(() => {});
      return saved.rows;
    },
  );
  app.post(
    prefix + '/submissions/:id/results/merge',
    { schema: { params: one, body: mergeResultsInput } },
    async (req) => {
      const a = await teacher(req),
        { b } = await readSub(a, req.params.id);
      const uniqueIds = new Set(req.body.resultIds);
      if (uniqueIds.size !== req.body.resultIds.length || uniqueIds.size < 2) {
        bad('请至少选择 2 道不同的题目进行合并');
      }
      const saved = await db.transaction(async (tx) => {
        const sub = exists(await tx.lock('submissions', req.params.id));
        requireState(sub.status === 'done', '请等待答卷批改完成后再合并题目');
        const all = (await tx.list('questionResults', { submissionId: sub.id })).sort(byOrder);
        const positions: number[] = [];
        const picked: QuestionResult[] = [];
        for (let i = 0; i < all.length; i++) {
          if (uniqueIds.has(all[i].id)) {
            positions.push(i);
            picked.push(all[i]);
          }
        }
        if (picked.length !== uniqueIds.size) bad('部分题目不存在或不属于当前答卷');
        for (let i = 1; i < positions.length; i++) {
          if (positions[i] !== positions[i - 1] + 1) {
            bad('只能合并相邻连续的题目，请先取消筛选或核对题序');
          }
        }
        requireState(picked.every((r) => r.status !== 'regrading'), '所选题目正在重批中，暂不可合并');
        const targetNo = req.body.questionNo?.trim() || picked[0].questionNo;
        const normNo = normalizeQuestionNo(targetNo);
        if (all.some((r) => !uniqueIds.has(r.id) && normalizeQuestionNo(r.questionNo) === normNo)) {
          bad(`合并后的题号「${targetNo}」与现有题目冲突`);
        }
        const [first, ...rest] = picked;
        const maxScore = req.body.maxScore ?? picked.reduce((s, r) => s + r.maxScore, 0);
        const scoreSum = picked.every((r) => r.score !== null)
          ? Math.min(maxScore, picked.reduce((s, r) => s + (r.score ?? 0), 0))
          : null;
        const verdict =
          scoreSum === null
            ? 'review'
            : scoreSum === maxScore
              ? 'correct'
              : scoreSum === 0
                ? 'wrong'
                : 'partial';
        const status = verdict === 'review' ? 'needs_review' : 'ok';
        // 清理多余题的自动错题并删除多余记录
        for (const r of rest) {
          for (const m of await tx.list('mistakes', { questionResultId: r.id })) await tx.remove('mistakes', m.id);
          await tx.remove('questionResults', r.id);
        }
        const qs = b.paperId ? await tx.list('paperQuestions', { paperId: b.paperId }) : [];
        const matchedQ = qs.find((q) => normalizeQuestionNo(q.no) === normNo);
        const merged = await tx.put('questionResults', {
          ...first,
          questionNo: targetNo,
          paperQuestionId: matchedQ?.id ?? first.paperQuestionId,
          maxScore,
          score: scoreSum,
          verdict,
          status,
          studentAnswerLatex: picked
            .map((r) => r.studentAnswerLatex)
            .filter(Boolean)
            .join('\n'),
          comment: picked
            .map((r) => r.comment)
            .filter(Boolean)
            .join('；'),
          wrongExcerptLatex: picked.map((r) => r.wrongExcerptLatex).filter(Boolean).join('\n') || null,
          teacherOverridden: true,
          updatedAt: now(),
        });
        await syncMistake(tx, b.ownerId, merged, matchedQ);
        // 重新紧凑编号 orderIndex
        const remaining = (await tx.list('questionResults', { submissionId: sub.id })).sort(byOrder);
        for (const [idx, row] of remaining.entries()) {
          if (row.orderIndex !== idx) await tx.put('questionResults', { ...row, orderIndex: idx, updatedAt: now() });
        }
        const { oldExportKey } = await recompute(tx, sub);
        return { row: merged, oldExportKey };
      });
      for (const rid of uniqueIds) invalidateUndoForResult(rid);
      await workflow.resultEvent(b.id, saved.row);
      if (saved.oldExportKey) await storage.delete(saved.oldExportKey).catch(() => {});
      return saved.row;
    },
  );
  app.delete(prefix + '/results/:resultId', { schema: { params } }, async (req, reply) => {
    const a = await teacher(req),
      target = exists(await db.get('questionResults', req.params.resultId)),
      { b } = await readSub(a, target.submissionId);
    const cleaned = await db.transaction(async (tx) => {
      const sub = exists(await tx.lock('submissions', target.submissionId));
      const live = exists(await tx.lock('questionResults', target.id));
      requireState(sub.status === 'done' && live.status !== 'regrading', '本题正在处理中');
      for (const m of await tx.list('mistakes', { questionResultId: live.id })) await tx.remove('mistakes', m.id);
      await tx.remove('questionResults', live.id);
      const remaining = (await tx.list('questionResults', { submissionId: sub.id })).sort(byOrder);
      for (const [idx, row] of remaining.entries()) {
        if (row.orderIndex !== idx) await tx.put('questionResults', { ...row, orderIndex: idx, updatedAt: now() });
      }
      const { oldExportKey } = await recompute(tx, sub);
      return { oldExportKey };
    });
    invalidateUndoForResult(target.id);
    if (cleaned.oldExportKey) await storage.delete(cleaned.oldExportKey).catch(() => {});
    return reply.code(204).send();
  });
}
