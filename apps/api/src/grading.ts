import { randomUUID } from 'node:crypto';
import { pageKey } from '@hongbi/grading-core';
import {
  createBatch,
  createSubmission,
  id,
  linkPaperResult,
  normalizeQuestionNo,
  publishPatch,
  resultPatch,
  z,
} from '@hongbi/schema';
import type { Submission } from '@hongbi/schema';
import { byOrder, linkPaper, now, recompute, syncMistake } from '@hongbi/worker';
import type { Actor, Context } from './context.js';
import { bad, deny, exists, one, prefix, requireState } from './context.js';
import { removeFiles, saveUploads, streamEvents } from './assets.js';
import { exportBatch, exportPdf } from './exports.js';
export function gradingRoutes(ctx: Context) {
  const { app, teacher, own, workflow, enqueue, limitAi } = ctx,
    { db, events, storage } = workflow.deps;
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
      { classId, paperId, providerId } = req.body;
    if (classId && exists(await db.get('classes', classId)).ownerId !== a.id) deny();
    if (paperId && exists(await db.get('papers', paperId)).ownerId !== a.id) deny();
    if (providerId && !(await workflow.deps.resolveModel(a.id, providerId))) bad('不可用的模型接口');
    const files = await saveUploads(storage, req.body.referenceFiles, 'originals/batch/' + bid);
    const b = await db
      .put('batches', { ...req.body, id: bid, ownerId: a.id, referenceFiles: files, createdAt: now() })
      .catch(async (e) => {
        await removeFiles(storage, files);
        throw e;
      });
    return reply.code(201).send(b);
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
          wrong: number;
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
            wrong: 0,
          };
        v.count++;
        if (r.score !== null) {
          v.sum += r.score;
          v.scored++;
        }
        v.wrong += Number(['wrong', 'partial', 'blank'].includes(r.verdict));
        rows.set(key, v);
      }
    return [...rows.values()].map((v) => ({
      questionNo: v.questionNo,
      paperQuestionId: v.paperQuestionId,
      count: v.count,
      averageScore: v.scored ? v.sum / v.scored : null,
      errorRate: v.wrong / v.count,
    }));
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
  app.patch(prefix + '/results/:resultId', { schema: { params, body: resultPatch } }, async (req) => {
    const a = await teacher(req),
      r = exists(await db.get('questionResults', req.params.resultId)),
      { b } = await readSub(a, r.submissionId);
    const saved = await db.transaction(async (tx) => {
      const sub = exists(await tx.lock('submissions', r.submissionId)),
        live = exists(await tx.lock('questionResults', r.id));
      requireState(sub.status === 'done' && live.status !== 'regrading', '本题正在处理中');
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
      const { oldExportKey } = await recompute(tx, sub);
      return { row, oldExportKey };
    });
    await workflow.resultEvent(b.id, saved.row);
    if (saved.oldExportKey) await storage.delete(saved.oldExportKey);
    return saved.row;
  });
  app.post(prefix + '/results/:resultId/regrade', { schema: { params } }, async (req, reply) => {
    const a = await teacher(req),
      r = exists(await db.get('questionResults', req.params.resultId)),
      { b } = await readSub(a, r.submissionId);
    limitAi(a.id);
    const row = await db.transaction(async (tx) => {
      const sub = exists(await tx.lock('submissions', r.submissionId)),
        live = exists(await tx.lock('questionResults', r.id));
      requireState(sub.status === 'done' && live.status !== 'regrading', '本题正在处理中');
      return tx.put('questionResults', { ...live, status: 'regrading', updatedAt: now() });
    });
    await workflow.resultEvent(b.id, row);
    await enqueue({ type: 'regrade_question', id: r.id });
    return reply.code(202).send(row);
  });
}
