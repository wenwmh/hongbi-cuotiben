import { randomUUID } from 'node:crypto';
import { normalizeLatexForSearch, pageKey } from '@hongbi/grading-core';
import {
  correctionCheckInput,
  joinClassInput,
  mistakeImageSearchInput,
  normalizeQuestionNo,
  studentCorrectionInput,
  studentMistakePatch,
  studentSubmitAssignmentInput,
  z,
} from '@hongbi/schema';
import type {
  Assignment,
  AssignmentRosterState,
  AssignmentSubmission,
  Batch,
  Mistake,
  MistakeMatchMeta,
  StudentAssignmentDetailView,
  StudentAssignmentListItem,
  StudentMistakeView,
} from '@hongbi/schema';
import { byOrder, now } from '@hongbi/worker';
import { removeFiles, saveUploads } from './assets.js';
import type { Context } from './context.js';
import { bad, deny, exists, HttpError, one, prefix, requireState } from './context.js';
import { exportPdf } from './exports.js';
import { reviewMistakeCorrection, searchMistakesByImage } from './mistakes.js';
import { searchScored } from './search.js';

const CORRECTION_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
type CorrectionImageMime = 'image/jpeg' | 'image/png' | 'image/webp';

const CORRECTION_IMAGE_EXT: Record<CorrectionImageMime, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

function detectCorrectionImageMime(buf: Buffer): CorrectionImageMime | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

function assignmentListPriority(item: { status: Assignment['status']; state: AssignmentRosterState }): number {
  if (item.status === 'open' && item.state === 'not_submitted') return 0;
  if (item.status === 'open' && item.state !== 'returned') return 1;
  return 2;
}

export function studentRoutes(ctx: Context) {
  const { app, student, workflow, limitAuth, limitUpload } = ctx;
  const { db, storage } = workflow.deps;

  async function requireEnrollment(studentId: string, assignmentId: string) {
    const asgn = exists(await db.get('assignments', assignmentId));
    const members = await db.list('memberships', { classId: asgn.classId, studentId });
    if (members.length === 0) deny();
    return asgn;
  }

  async function enrichStudentMistakes(
    studentId: string,
    rows: Mistake[],
    matchMetaById?: Map<string, MistakeMatchMeta>,
  ): Promise<StudentMistakeView[]> {
    if (rows.length === 0) return [];
    const resultIds = [...new Set(rows.map((m) => m.questionResultId).filter((v): v is string => Boolean(v)))];
    const qrById = new Map<string, NonNullable<Awaited<ReturnType<typeof db.get<'questionResults'>>>>>();
    const subById = new Map<string, NonNullable<Awaited<ReturnType<typeof db.get<'submissions'>>>>>();
    const batchById = new Map<string, Batch>();
    const asgnByBatchId = new Map<string, Assignment>();
    const classById = new Map<string, NonNullable<Awaited<ReturnType<typeof db.get<'classes'>>>>>();

    if (resultIds.length > 0) {
      const qrs = await Promise.all(resultIds.map((rid) => db.get('questionResults', rid)));
      const subIds = new Set<string>();
      for (const qr of qrs) {
        if (!qr) continue;
        qrById.set(qr.id, qr);
        subIds.add(qr.submissionId);
      }
      const subs = await Promise.all([...subIds].map((sid) => db.get('submissions', sid)));
      const batchIds = new Set<string>();
      for (const sub of subs) {
        if (!sub || sub.studentId !== studentId) continue;
        subById.set(sub.id, sub);
        batchIds.add(sub.batchId);
      }
      const [batches, assignments] = await Promise.all([
        Promise.all([...batchIds].map((bid) => db.get('batches', bid))),
        batchIds.size > 0 ? db.list('assignments') : Promise.resolve([]),
      ]);
      for (const b of batches) {
        if (b) batchById.set(b.id, b);
      }
      const classIds = new Set<string>();
      for (const asgn of assignments) {
        if (!batchIds.has(asgn.batchId)) continue;
        asgnByBatchId.set(asgn.batchId, asgn);
        classIds.add(asgn.classId);
      }
      const classes = await Promise.all([...classIds].map((cid) => db.get('classes', cid)));
      for (const cls of classes) {
        if (cls) classById.set(cls.id, cls);
      }
    }

    return rows.map((m) => {
      const qr = m.questionResultId ? qrById.get(m.questionResultId) : undefined;
      const sub = qr ? subById.get(qr.submissionId) : undefined;
      const batch = sub ? batchById.get(sub.batchId) : undefined;
      const asgn = batch ? asgnByBatchId.get(batch.id) : undefined;
      const cls = asgn ? classById.get(asgn.classId) : undefined;
      const showAnswers = batch ? batch.showAnswers : true;
      const source =
        qr && sub && batch
          ? {
              classId: cls?.id ?? null,
              className: cls?.name ?? '',
              assignmentId: asgn?.id ?? null,
              assignmentTitle: asgn?.title ?? batch.title,
              questionResultId: qr.id,
              questionNo: qr.questionNo,
              page: qr.page >= 1 ? qr.page : null,
              showAnswers,
            }
          : null;

      return {
        id: m.id,
        title: m.title,
        stemLatex: m.stemLatex,
        studentWrongLatex: m.studentWrongLatex,
        analysisLatex: showAnswers ? m.analysisLatex : '',
        figureSvg: m.figureSvg,
        hasFigureImage: Boolean(m.figureImageKey),
        figureMode: m.figureMode,
        favorite: m.favorite,
        mastered: m.mastered,
        correctionCount: m.corrections.length,
        corrected: m.corrections.length > 0,
        corrections: m.corrections.map((c, index) => ({
          index,
          createdAt: c.createdAt,
          answer: c.answer,
          ...(c.note !== undefined ? { note: c.note } : {}),
          hasImage: Boolean(c.imageKey),
          imageMime: c.imageMime ?? null,
          ...(c.aiReview ? { aiReview: c.aiReview } : {}),
        })),
        source,
        ...(matchMetaById?.get(m.id) ? { matchMeta: matchMetaById.get(m.id) } : {}),
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
      };
    });
  }

  app.post(
    prefix + '/student/classes/join',
    { schema: { body: joinClassInput } },
    async (req) => {
      const a = await student(req);
      limitAuth('join-ip:' + req.ip, '加入班级尝试过于频繁，请稍后重试');
      limitAuth('join-user:' + a.id, '加入班级尝试过于频繁，请稍后重试');
      const cls = (await db.list('classes', { code: req.body.classCode }))[0];
      if (!cls) return bad('班级码无效，请核对后重试');
      return db.transaction(async (tx) => {
        const liveClass = await tx.get('classes', cls.id);
        if (!liveClass) return bad('班级码无效，请核对后重试');
        const existing = await tx.list('memberships', { classId: liveClass.id, studentId: a.id });
        if (existing.length > 0) {
          return {
            joined: false,
            alreadyMember: true,
            class: { id: liveClass.id, name: liveClass.name, code: liveClass.code },
          };
        }
        await tx.put('memberships', {
          id: randomUUID(),
          classId: liveClass.id,
          studentId: a.id,
          joinedAt: now(),
        });
        return {
          joined: true,
          alreadyMember: false,
          class: { id: liveClass.id, name: liveClass.name, code: liveClass.code },
        };
      });
    },
  );

  app.get(prefix + '/student/classes', async (req) => {
    const a = await student(req);
    const memberships = await db.list('memberships', { studentId: a.id });
    if (memberships.length === 0) return [];
    const classes = await Promise.all(memberships.map((m) => db.get('classes', m.classId)));
    const teacherIds = [
      ...new Set(classes.filter((c): c is NonNullable<typeof c> => Boolean(c)).map((c) => c.ownerId)),
    ];
    const teachers = await Promise.all(teacherIds.map((tid) => db.get('users', tid)));
    const teacherById = new Map(
      teachers.filter((u): u is NonNullable<typeof u> => Boolean(u)).map((u) => [u.id, u.username]),
    );
    const classById = new Map(
      classes.filter((c): c is NonNullable<typeof c> => Boolean(c)).map((c) => [c.id, c]),
    );

    return memberships
      .flatMap((m) => {
        const cls = classById.get(m.classId);
        if (!cls) return [];
        return [
          {
            id: cls.id,
            name: cls.name,
            code: cls.code,
            teacherUsername: teacherById.get(cls.ownerId) ?? '',
            joinedAt: m.joinedAt,
          },
        ];
      })
      .sort((x, y) => y.joinedAt.localeCompare(x.joinedAt) || x.id.localeCompare(y.id));
  });

  app.delete(
    prefix + '/student/classes/:id',
    { schema: { params: one } },
    async (req) => {
      const a = await student(req);
      await db.transaction(async (tx) => {
        const rows = await tx.list('memberships', { classId: req.params.id, studentId: a.id });
        if (rows.length === 0) throw new HttpError(404, '未加入该班级');
        for (const m of rows) {
          await tx.remove('memberships', m.id);
        }
      });
      return { ok: true };
    },
  );

  app.get(prefix + '/student/assignments', async (req) => {
    const a = await student(req);
    const memberships = await db.list('memberships', { studentId: a.id });
    if (memberships.length === 0) return [];
    const classIds = new Set(memberships.map((m) => m.classId));
    const [classes, allAssignments, mySubmissions] = await Promise.all([
      Promise.all([...classIds].map((cid) => db.get('classes', cid))),
      db.list('assignments'),
      db.list('assignmentSubmissions', { studentId: a.id }),
    ]);
    const classById = new Map(
      classes.filter((c): c is NonNullable<typeof c> => Boolean(c)).map((c) => [c.id, c]),
    );
    const myAsByAssignment = new Map<string, AssignmentSubmission>(
      mySubmissions.map((as) => [as.assignmentId, as]),
    );
    const myAssignments = allAssignments.filter((asgn) => classIds.has(asgn.classId));
    const returnedSubIds = [
      ...new Set(
        myAssignments
          .map((asgn) => myAsByAssignment.get(asgn.id))
          .filter((as): as is AssignmentSubmission => Boolean(as && as.state === 'returned' && as.submissionId))
          .map((as) => as.submissionId!),
      ),
    ];
    const returnedSubs = await Promise.all(returnedSubIds.map((sid) => db.get('submissions', sid)));
    const subById = new Map(
      returnedSubs.filter((s): s is NonNullable<typeof s> => Boolean(s)).map((s) => [s.id, s]),
    );

    const items: StudentAssignmentListItem[] = myAssignments.map((asgn) => {
      const as = myAsByAssignment.get(asgn.id);
      const state: AssignmentRosterState = as ? as.state : 'not_submitted';
      const isReturned = state === 'returned';
      const sub = isReturned && as?.submissionId ? subById.get(as.submissionId) : undefined;
      return {
        id: asgn.id,
        classId: asgn.classId,
        className: classById.get(asgn.classId)?.name ?? '',
        title: asgn.title,
        description: asgn.description,
        dueAt: asgn.dueAt,
        allowResubmit: asgn.allowResubmit,
        status: asgn.status,
        attachmentCount: asgn.attachments.length,
        createdAt: asgn.createdAt,
        state,
        revision: as?.revision ?? 0,
        fileCount: as?.files.length ?? 0,
        submittedAt: as?.submittedAt ?? null,
        totalScore: isReturned ? (sub?.totalScore ?? null) : null,
        maxScore: isReturned ? (sub?.maxScore ?? null) : null,
        returnedAt: isReturned ? (as?.returnedAt ?? null) : null,
        teacherNote: isReturned ? (as?.teacherNote ?? null) : null,
      };
    });

    return items.sort((x, y) => {
      const px = assignmentListPriority(x);
      const py = assignmentListPriority(y);
      if (px !== py) return px - py;
      if (px === 0) {
        if (x.dueAt && y.dueAt && x.dueAt !== y.dueAt) return x.dueAt.localeCompare(y.dueAt);
        if (x.dueAt && !y.dueAt) return -1;
        if (!x.dueAt && y.dueAt) return 1;
      }
      return y.createdAt.localeCompare(x.createdAt) || x.id.localeCompare(y.id);
    });
  });

  app.get(
    prefix + '/student/assignments/:id',
    { schema: { params: one } },
    async (req): Promise<StudentAssignmentDetailView> => {
      const a = await student(req);
      const asgn = await requireEnrollment(a.id, req.params.id);
      const [cls, batch, asList] = await Promise.all([
        db.get('classes', asgn.classId),
        db.get('batches', asgn.batchId),
        db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId: a.id }),
      ]);
      const liveBatch = exists(batch);
      const as = asList[0];
      const state: AssignmentRosterState = as ? as.state : 'not_submitted';
      const canSubmit =
        asgn.status === 'open' &&
        (state === 'not_submitted' || (state === 'submitted' && asgn.allowResubmit));

      let feedback: StudentAssignmentDetailView['feedback'] = null;
      if (as && as.state === 'returned' && as.submissionId) {
        const sub = await db.get('submissions', as.submissionId);
        if (sub && sub.studentId === a.id) {
          const [results, paperQuestions] = await Promise.all([
            db.list('questionResults', { submissionId: sub.id }),
            liveBatch.paperId ? db.list('paperQuestions', { paperId: liveBatch.paperId }) : Promise.resolve([]),
          ]);
          const pqById = new Map(paperQuestions.map((q) => [q.id, q]));
          const draftByNo = new Map(
            (liveBatch.draftStandard?.status === 'ready' ? liveBatch.draftStandard.questions : []).map((dq) => [
              normalizeQuestionNo(dq.no),
              dq,
            ]),
          );
          const showAnswers = liveBatch.showAnswers;
          feedback = {
            totalScore: sub.totalScore,
            maxScore: sub.maxScore,
            teacherNote: as.teacherNote,
            returnedAt: as.returnedAt,
            pageCount: sub.pageCount,
            showAnswers,
            results: results.sort(byOrder).map((r) => {
              const pq = r.paperQuestionId ? pqById.get(r.paperQuestionId) : undefined;
              const dq = !pq ? draftByNo.get(normalizeQuestionNo(r.questionNo)) : undefined;
              return {
                id: r.id,
                questionNo: r.questionNo,
                page: r.page,
                pages: r.pages,
                anchorY: r.anchorY,
                verdict: r.verdict,
                score: r.score,
                maxScore: r.maxScore,
                studentAnswerLatex: r.studentAnswerLatex,
                comment: r.comment,
                stepScores: r.stepScores,
                errorTag: r.errorTag,
                stemLatex: pq?.stemLatex ?? dq?.stemLatex ?? r.wrongExcerptLatex ?? '',
                optionsJson: pq?.optionsJson ?? [],
                figureSvg: pq?.figureSvg ?? null,
                answerLatex: showAnswers ? (pq?.answerLatex ?? dq?.answerLatex ?? '') : '',
                analysisLatex: showAnswers ? (pq?.analysisLatex ?? dq?.analysisLatex ?? '') : '',
                rubric: showAnswers ? (pq?.rubric ?? dq?.rubric ?? []) : [],
              };
            }),
          };
        }
      }

      return {
        id: asgn.id,
        classId: asgn.classId,
        className: cls?.name ?? '',
        title: asgn.title,
        description: asgn.description,
        dueAt: asgn.dueAt,
        allowResubmit: asgn.allowResubmit,
        status: asgn.status,
        createdAt: asgn.createdAt,
        updatedAt: asgn.updatedAt,
        attachments: asgn.attachments.map((att, index) => ({
          index,
          name: att.name,
          mime: att.mime,
          bytes: att.bytes,
        })),
        state,
        canSubmit,
        submission: as
          ? {
              id: as.id,
              revision: as.revision,
              state: as.state,
              note: as.note,
              submittedAt: as.submittedAt,
              files: as.files.map((f, index) => ({
                index,
                name: f.name,
                mime: f.mime,
                bytes: f.bytes,
              })),
            }
          : null,
        feedback,
      };
    },
  );

  app.post(
    prefix + '/student/assignments/:id/submit',
    { schema: { params: one, body: studentSubmitAssignmentInput } },
    async (req, reply) => {
      const a = await student(req);
      const asgn = await requireEnrollment(a.id, req.params.id);
      requireState(asgn.status === 'open', '该作业已截止关闭，无法提交');

      const existingPre = (
        await db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId: a.id })
      )[0];
      if (existingPre) {
        requireState(existingPre.state !== 'grading', '老师正在批改你的答卷，暂不可改交');
        requireState(existingPre.state !== 'graded', '你的答卷已完成批改等待发还，暂不可改交');
        requireState(existingPre.state !== 'returned', '该作业已发还，无法再修改提交');
        requireState(asgn.allowResubmit, '该作业不允许重复提交');
      }

      limitUpload(a.id);
      const nextRevHint = (existingPre?.revision ?? 0) + 1;
      const uploaded = await saveUploads(
        storage,
        req.body.files,
        `assignments/${asgn.id}/students/${a.id}/rev-${nextRevHint}`,
      );

      const saved = await db
        .transaction(async (tx) => {
          const liveAsgn = exists(await tx.lock('assignments', asgn.id));
          if ((await tx.list('memberships', { classId: liveAsgn.classId, studentId: a.id })).length === 0) {
            deny();
          }
          requireState(liveAsgn.status === 'open', '该作业已截止关闭，无法提交');
          const foundAs = (
            await tx.list('assignmentSubmissions', { assignmentId: liveAsgn.id, studentId: a.id })
          )[0];
          const liveAs = foundAs ? await tx.lock('assignmentSubmissions', foundAs.id) : undefined;
          if (liveAs) {
            requireState(liveAs.state !== 'grading', '老师正在批改你的答卷，暂不可改交');
            requireState(liveAs.state !== 'graded', '你的答卷已完成批改等待发还，暂不可改交');
            requireState(liveAs.state !== 'returned', '该作业已发还，无法再修改提交');
            requireState(liveAsgn.allowResubmit, '该作业不允许重复提交');
          }
          const linkedSub = liveAs?.submissionId ? await tx.get('submissions', liveAs.submissionId) : undefined;
          const referencedKeys = new Set((linkedSub?.sourceFiles ?? []).map((f) => f.key));
          const oldFilesToDelete = (liveAs?.files ?? []).filter((f) => !referencedKeys.has(f.key));

          const ts = now();
          const row = await tx.put('assignmentSubmissions', {
            id: liveAs?.id ?? randomUUID(),
            assignmentId: liveAsgn.id,
            studentId: a.id,
            submissionId: liveAs?.submissionId ?? null,
            files: uploaded,
            note: req.body.note,
            revision: liveAs ? liveAs.revision + 1 : 1,
            state: 'submitted',
            teacherNote: liveAs?.teacherNote ?? '',
            submittedAt: ts,
            returnedAt: null,
            updatedAt: ts,
          });
          return { row, isNew: !liveAs, oldFilesToDelete };
        })
        .catch(async (err) => {
          await removeFiles(storage, uploaded);
          throw err;
        });

      if (saved.oldFilesToDelete.length > 0) {
        await removeFiles(storage, saved.oldFilesToDelete);
      }

      return reply.code(saved.isNew ? 201 : 200).send({
        id: saved.row.id,
        assignmentId: saved.row.assignmentId,
        revision: saved.row.revision,
        state: saved.row.state,
        note: saved.row.note,
        submittedAt: saved.row.submittedAt,
        files: saved.row.files.map((f, index) => ({
          index,
          name: f.name,
          mime: f.mime,
          bytes: f.bytes,
        })),
      });
    },
  );

  app.get(
    prefix + '/student/assignments/:id/files/:index',
    { schema: { params: one.extend({ index: z.coerce.number().int().min(0) }) } },
    async (req, reply) => {
      const a = await student(req);
      const asgn = await requireEnrollment(a.id, req.params.id);
      const as = exists(
        (await db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId: a.id }))[0],
      );
      const file = exists(as.files[req.params.index]);
      const buf = await storage.get(file.key).catch(() => undefined);
      if (!buf) throw new HttpError(404, '提交文件不存在');
      return reply
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`)
        .type(file.mime)
        .send(buf);
    },
  );

  app.get(
    prefix + '/student/assignments/:id/pages/:page',
    {
      schema: {
        params: one.extend({ page: z.coerce.number().int().positive() }),
        querystring: z.object({ resolution: z.enum(['preview', 'full']).default('preview') }),
      },
    },
    async (req, reply) => {
      const a = await student(req);
      const asgn = await requireEnrollment(a.id, req.params.id);
      const as = exists(
        (await db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId: a.id }))[0],
      );
      if (!as.submissionId) throw new HttpError(404, '答卷尚未渲染页图');
      const sub = exists(await db.get('submissions', as.submissionId));
      if (sub.studentId !== a.id) deny();
      if (req.params.page > sub.pageCount) throw new HttpError(404, '页码不存在');
      const buf = await storage
        .get(pageKey('submission', sub.renderedPageSetId ?? sub.id, req.params.page, req.query.resolution))
        .catch(() => undefined);
      if (!buf) throw new HttpError(404, '答卷页图不存在');
      return reply.header('X-Content-Type-Options', 'nosniff').type('image/jpeg').send(buf);
    },
  );

  app.get(
    prefix + '/student/assignments/:id/export.pdf',
    {
      schema: {
        params: one,
        querystring: z.object({ mode: z.enum(['compact', 'detailed']).default('compact') }),
      },
    },
    async (req, reply) => {
      const a = await student(req);
      const asgn = await requireEnrollment(a.id, req.params.id);
      const as = exists(
        (await db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId: a.id }))[0],
      );
      requireState(as.state === 'returned' && Boolean(as.submissionId), '作业尚未发还，暂不可导出批注卷');
      const sub = exists(await db.get('submissions', as.submissionId!));
      if (sub.studentId !== a.id) deny();
      return reply
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Disposition', 'attachment; filename="graded.pdf"')
        .type('application/pdf')
        .send(await exportPdf(workflow, sub.id, req.query.mode));
    },
  );

  app.get(
    prefix + '/student/mistakes',
    {
      schema: {
        querystring: z.object({
          favorite: z.stringbool().optional(),
          corrected: z.stringbool().optional(),
          q: z.string().max(4000).optional(),
        }),
      },
    },
    async (req) => {
      const a = await student(req);
      const { favorite, corrected, q } = req.query;
      const cleaned = normalizeLatexForSearch(q ?? '');
      let rows: Mistake[];
      let matchMetaById: Map<string, MistakeMatchMeta> | undefined;
      if (cleaned) {
        const scored = await searchScored(
          ctx,
          'mistakes',
          { ownerId: a.id, favorite },
          { q: (q ?? '').trim(), mode: 'keyword', limit: 200 },
        );
        rows = scored.map((x) => x.row);
        matchMetaById = new Map(scored.map((x) => [x.row.id, x.matchMeta]));
      } else {
        rows = await db.list('mistakes', { ownerId: a.id, favorite });
      }
      if (corrected !== undefined) {
        rows = rows.filter((m) => (corrected ? m.corrections.length > 0 : m.corrections.length === 0));
      }
      if (!cleaned) {
        rows = [...rows].sort((x, y) => y.updatedAt.localeCompare(x.updatedAt) || x.id.localeCompare(y.id));
      }
      return enrichStudentMistakes(a.id, rows, matchMetaById);
    },
  );

  app.post(
    prefix + '/student/mistakes/search-by-image',
    { schema: { body: mistakeImageSearchInput } },
    async (req) => {
      const a = await student(req);
      const res = await searchMistakesByImage(ctx, {
        actorId: a.id,
        ownerId: a.id,
        input: req.body,
      });
      const items = await enrichStudentMistakes(
        a.id,
        res.scored.map((x) => x.row),
        new Map(res.scored.map((x) => [x.row.id, x.matchMeta])),
      );
      return {
        extractedQuery: res.extractedQuery,
        extractedSummary: res.extractedSummary,
        items,
      };
    },
  );

  app.get(prefix + '/student/mistakes/:id/figure', { schema: { params: one } }, async (req, reply) => {
    const a = await student(req);
    const m = exists(await db.get('mistakes', req.params.id));
    if (m.ownerId !== a.id) deny();
    if (!m.figureImageKey) throw new HttpError(404, '该错题没有原图配图');
    const buf = await storage.get(m.figureImageKey).catch(() => undefined);
    if (!buf) throw new HttpError(404, '原图配图不存在');
    return reply
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, max-age=300')
      .type(detectCorrectionImageMime(buf) ?? 'image/jpeg')
      .send(buf);
  });

  app.get(prefix + '/student/mistakes/:id', { schema: { params: one } }, async (req) => {
    const a = await student(req);
    const m = exists(await db.get('mistakes', req.params.id));
    if (m.ownerId !== a.id) deny();
    const [enriched] = await enrichStudentMistakes(a.id, [m]);
    return enriched;
  });

  app.patch(
    prefix + '/student/mistakes/:id',
    { schema: { params: one, body: studentMistakePatch } },
    async (req) => {
      const a = await student(req);
      const updated = await db.transaction(async (tx) => {
        const m = exists(await tx.lock('mistakes', req.params.id));
        if (m.ownerId !== a.id) deny();
        return tx.put('mistakes', {
          ...m,
          ...(req.body.favorite !== undefined ? { favorite: req.body.favorite } : {}),
          ...(req.body.mastered !== undefined ? { mastered: req.body.mastered } : {}),
          updatedAt: now(),
        });
      });
      const [enriched] = await enrichStudentMistakes(a.id, [updated]);
      return enriched;
    },
  );

  app.post(
    prefix + '/student/mistakes/:id/corrections',
    { schema: { params: one, body: studentCorrectionInput } },
    async (req, reply) => {
      const a = await student(req);
      const pre = exists(await db.get('mistakes', req.params.id));
      if (pre.ownerId !== a.id) deny();

      let imageKey: string | null = null;
      let imageMime: CorrectionImageMime | null = null;
      if (req.body.image) {
        limitUpload(a.id);
        const buf = Buffer.from(req.body.image.data, 'base64');
        if (buf.length > CORRECTION_IMAGE_MAX_BYTES) {
          bad('订正图片不能超过 8 MB');
        }
        const detected = detectCorrectionImageMime(buf);
        if (!detected || detected !== req.body.image.mime) {
          return bad('图片文件内容与 MIME 不匹配，仅支持 JPEG / PNG / WebP');
        }
        const ext = CORRECTION_IMAGE_EXT[detected];
        imageKey = `mistakes/${pre.id}/corrections/${randomUUID()}.${ext}`;
        imageMime = detected;
        await storage.put(imageKey, buf);
      }

      const updated = await db
        .transaction(async (tx) => {
          const live = exists(await tx.lock('mistakes', pre.id));
          if (live.ownerId !== a.id) deny();
          const entry = {
            createdAt: now(),
            answer: req.body.answer.trim(),
            ...(req.body.note !== undefined ? { note: req.body.note } : {}),
            ...(imageKey ? { imageKey, imageMime } : {}),
          };
          return tx.put('mistakes', {
            ...live,
            corrections: [...live.corrections, entry],
            updatedAt: now(),
          });
        })
        .catch(async (err) => {
          if (imageKey) await storage.delete(imageKey).catch(() => {});
          throw err;
        });

      const [enriched] = await enrichStudentMistakes(a.id, [updated]);
      return reply.code(201).send(enriched);
    },
  );

  app.get(
    prefix + '/student/mistakes/:id/corrections/:index/image',
    { schema: { params: one.extend({ index: z.coerce.number().int().min(0) }) } },
    async (req, reply) => {
      const a = await student(req);
      const m = exists(await db.get('mistakes', req.params.id));
      if (m.ownerId !== a.id) deny();
      const corr = exists(m.corrections[req.params.index]);
      if (!corr.imageKey) throw new HttpError(404, '该订正记录没有图片');
      const buf = await storage.get(corr.imageKey).catch(() => undefined);
      if (!buf) throw new HttpError(404, '订正图片不存在');
      return reply
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, max-age=300')
        .type(corr.imageMime ?? 'image/jpeg')
        .send(buf);
    },
  );

  app.post(
    prefix + '/student/mistakes/:id/corrections/check',
    { schema: { params: one, body: correctionCheckInput } },
    async (req) => {
      const a = await student(req);
      const m = exists(await db.get('mistakes', req.params.id));
      if (m.ownerId !== a.id) deny();
      const [preEnriched] = await enrichStudentMistakes(a.id, [m]);
      const hideReferenceAnswer = preEnriched?.source ? !preEnriched.source.showAnswers : false;
      const res = await reviewMistakeCorrection(ctx, {
        actorId: a.id,
        modelOwnerId: a.id,
        mistake: m,
        input: req.body,
        hideReferenceAnswer,
      });
      const [enriched] = await enrichStudentMistakes(a.id, [res.mistake]);
      return {
        review: res.review,
        mistake: enriched,
      };
    },
  );
}
