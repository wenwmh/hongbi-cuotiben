import { randomUUID } from 'node:crypto';
import { listIn, listLite } from '@hongbi/db';
import { LoginLimiter, normalizeLatexForSearch, pageKey } from '@hongbi/grading-core';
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
  Paper,
  PoolQuestion,
  QuestionPart,
  StudentAssignmentDetailView,
  StudentAssignmentListItem,
  StudentMistakeView,
  Submission,
} from '@hongbi/schema';
import { buildAnswerSliceUrl, byOrder, historicalMistake, isAutoDraftPaper, matchingSlot, now, withHistoricalIds } from '@hongbi/worker';
import { removeFiles, saveUploads } from './assets.js';
import { parseMultipartUpload, persistStagedUploads } from './multipart-upload.js';
import { canStudentReadPoolQuestionFigure } from './questions.js';
import type { Context } from './context.js';
import {
  bad,
  contentDisposition,
  contentDispositionAttachment,
  deny,
  exists,
  HttpError,
  IMAGE_JSON_BODY_LIMIT,
  LEGACY_UPLOAD_JSON_BODY_LIMIT,
  one,
  prefix,
  requireState,
} from './context.js';
import { exportPdf } from './exports.js';
import { createInteractiveAbortSignal, reviewMistakeCorrection, searchMistakesByImage } from './mistakes.js';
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

function sanitizePartsForStudent(
  parts: readonly QuestionPart[] | undefined,
  showAnswers: boolean,
): QuestionPart[] {
  if (!parts || parts.length === 0) return [];
  if (showAnswers) return [...parts];
  return parts.map((p) => ({
    ...p,
    answerLatex: '',
    analysisLatex: '',
    rubric: [],
  }));
}

function assignmentListPriority(item: { status: Assignment['status']; state: AssignmentRosterState }): number {
  if (item.status === 'open' && item.state === 'not_submitted') return 0;
  if (item.status === 'open' && item.state !== 'returned') return 1;
  return 2;
}

export function studentRoutes(ctx: Context) {
  const { app, student, workflow, limitAuth, limitUpload } = ctx;
  const { db, storage } = workflow.deps;
  const joinIpFailLimiter = new LoginLimiter(30, 60000);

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

    const pqById = new Map<string, NonNullable<Awaited<ReturnType<typeof db.get<'paperQuestions'>>>>>();
    const poolQById = new Map<string, PoolQuestion>();
    const questionIds = new Set<string>();
    for (const m of rows) {
      if (m.questionId) questionIds.add(m.questionId);
    }

    const myAsByAsgnId = new Map<string, AssignmentSubmission>();
    const paperById = new Map<string, Paper>();
    if (resultIds.length > 0) {
      const qrs = await withHistoricalIds(db, await listIn(db, 'questionResults', 'id', resultIds));
      const subIds = new Set<string>();
      const pqIds = new Set<string>();
      for (const qr of qrs) {
        qrById.set(qr.id, qr);
        subIds.add(qr.submissionId);
        if (qr.paperQuestionId) pqIds.add(qr.paperQuestionId);
        else if (qr.paperItemId) pqIds.add(qr.paperItemId);
        if (qr.questionId) questionIds.add(qr.questionId);
      }
      for (const m of rows) {
        if (m.paperQuestionId) pqIds.add(m.paperQuestionId);
      }
      const subs = await listIn(db, 'submissions', 'id', [...subIds]);
      const batchIds = new Set<string>();
      for (const sub of subs) {
        if (sub.studentId !== studentId) continue;
        subById.set(sub.id, sub);
        batchIds.add(sub.batchId);
      }
      const batchIdList = [...batchIds];
      const [batches, assignments, paperQuestions] = await Promise.all([
        listIn(db, 'batches', 'id', batchIdList),
        listIn(db, 'assignments', 'batchId', batchIdList),
        listIn(db, 'paperQuestions', 'id', [...pqIds], undefined, { lite: true }),
      ]);
      const batchPaperIds = new Set<string>();
      for (const b of batches) {
        batchById.set(b.id, b);
        if (b.paperId) batchPaperIds.add(b.paperId);
      }
      for (const pq of paperQuestions) {
        pqById.set(pq.id, pq);
        if (pq.questionId) questionIds.add(pq.questionId);
      }
      const classIds = new Set<string>();
      const asgnIds: string[] = [];
      for (const asgn of assignments) {
        asgnByBatchId.set(asgn.batchId, asgn);
        classIds.add(asgn.classId);
        asgnIds.push(asgn.id);
      }
      const [classes, myAsSubs, batchPapers] = await Promise.all([
        listIn(db, 'classes', 'id', [...classIds]),
        asgnIds.length > 0
          ? listIn(db, 'assignmentSubmissions', 'assignmentId', asgnIds, { studentId })
          : Promise.resolve([]),
        batchPaperIds.size > 0
          ? listIn(db, 'papers', 'id', [...batchPaperIds])
          : Promise.resolve([]),
      ]);
      for (const cls of classes) {
        classById.set(cls.id, cls);
      }
      for (const as of myAsSubs) {
        myAsByAsgnId.set(as.assignmentId, as);
      }
      for (const p of batchPapers) {
        paperById.set(p.id, p);
      }
    }

    if (questionIds.size > 0) {
      const poolQuestions = await listIn(db, 'questions', 'id', [...questionIds], {}, { lite: true });
      for (const q of poolQuestions) {
        poolQById.set(q.id, q);
      }
    }

    return rows.map((m) => {
      const qr = m.questionResultId ? qrById.get(m.questionResultId) : undefined;
      const sub = qr ? subById.get(qr.submissionId) : undefined;
      const batch = sub ? batchById.get(sub.batchId) : undefined;
      const asgn = batch ? asgnByBatchId.get(batch.id) : undefined;
      const myAs = asgn ? myAsByAsgnId.get(asgn.id) : undefined;
      const cls = asgn ? classById.get(asgn.classId) : undefined;
      const pqId = m.paperQuestionId ?? qr?.paperQuestionId ?? qr?.paperItemId;
      const candidate = pqId ? pqById.get(pqId) : undefined;
      const slotQuestion = candidate?.ownerId === batch?.ownerId ? candidate : undefined;
      const resolvedQid = (sub && qr?.questionId) ?? m.questionId ?? slotQuestion?.questionId ?? null;
      const pq = matchingSlot(resolvedQid, slotQuestion);
      const original = resolvedQid ? poolQById.get(resolvedQid) : undefined;
      const poolQ = !batch || original?.ownerId === batch.ownerId ? original : undefined;
      const content = historicalMistake(m, sub ? qr : undefined, slotQuestion, poolQ);
      const batchPaper = batch?.paperId ? paperById.get(batch.paperId) : undefined;
      const batchHasFormalPaper = Boolean(batch?.paperId && !isAutoDraftPaper(batchPaper));
      // 严禁未发布/未发还/撤回发布考试泄题：
      // 仅当批次已发布且（无在线作业或本人该次答卷已发还）时才允许暴露作答切片，且同时满足 showAnswers 才暴露参考解析与小问答案
      const canViewBatchResult = Boolean(
        qr &&
          sub &&
          batch &&
          batch.published &&
          (!asgn || (myAs?.state === 'returned' && myAs?.submissionId === sub.id)),
      );
      const isOrphanedGradedMistake = Boolean(!batch && (m.questionResultId || m.paperQuestionId || m.questionId));
      const showAnswers = batch
        ? Boolean(canViewBatchResult && batch.showAnswers)
        : !isOrphanedGradedMistake;
      let resolvedAnalysis = '';
      if (showAnswers) {
        if (batch && qr) {
          const dq =
            ((!pq && !pqId && !resolvedQid) || (!batchHasFormalPaper && Boolean(pq))) &&
            batch.draftStandard?.status === 'ready'
              ? batch.draftStandard.questions.find(
                  (item) => normalizeQuestionNo(item.no) === normalizeQuestionNo(qr.questionNo),
                )
              : undefined;
          resolvedAnalysis =
            content.analysisLatex ||
            pq?.analysisLatex ||
            poolQ?.analysisLatex ||
            dq?.analysisLatex ||
            qr.comment ||
            '';
        } else {
          resolvedAnalysis = content.analysisLatex || poolQ?.analysisLatex || '';
        }
      }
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
        questionId: resolvedQid,
        attemptCount: m.attemptCount,
        title: m.title,
        stemLatex: content.stemLatex,
        studentWrongLatex: m.studentWrongLatex,
        analysisLatex: resolvedAnalysis,
        figureSvg: content.figureSvg,
        hasFigureImage: Boolean(content.figureImageKey),
        figureMode: content.figureMode,
        parts: sanitizePartsForStudent(
          pq?.parts?.length ? pq.parts : (poolQ?.parts ?? []),
          showAnswers,
        ),
        optionsJson: pq?.optionsJson?.length ? pq.optionsJson : (poolQ?.optionsJson ?? []),
        structuredOptions: pq?.structuredOptions?.length
          ? pq.structuredOptions
          : (poolQ?.structuredOptions ?? []),
        optionLayout:
          pq?.optionLayout && pq.optionLayout !== 'auto'
            ? pq.optionLayout
            : (poolQ?.optionLayout ?? pq?.optionLayout ?? 'auto'),
        figureKind:
          pq?.figureKind && pq.figureKind !== 'none'
            ? pq.figureKind
            : (poolQ?.figureKind ?? pq?.figureKind ?? 'none'),
        answerSource:
          pq?.answerSource && pq.answerSource !== 'none'
            ? pq.answerSource
            : (poolQ?.answerSource ?? pq?.answerSource ?? 'none'),
        answerSliceUrl: canViewBatchResult ? buildAnswerSliceUrl(qr) : null,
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
      const joinIpKey = 'join-ip:' + req.ip;
      if (joinIpFailLimiter.isBlocked(joinIpKey)) {
        throw new HttpError(429, '加入班级尝试过于频繁，请稍后重试');
      }
      limitAuth('join-user:' + a.id, '加入班级尝试过于频繁，请稍后重试');
      const cls = (await db.list('classes', { code: req.body.classCode }))[0];
      if (!cls) {
        joinIpFailLimiter.recordFailure(joinIpKey);
        return bad('班级码无效，请核对后重试');
      }
      return db.transaction(async (tx) => {
        const liveClass = await tx.get('classes', cls.id);
        if (!liveClass) {
          joinIpFailLimiter.recordFailure(joinIpKey);
          return bad('班级码无效，请核对后重试');
        }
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

  async function loadEnrichedStudentMistakes(
    studentId: string,
    opts: {
      rows?: Mistake[];
      favorite?: boolean;
      corrected?: boolean;
      mistakeId?: string;
      questionResultId?: string;
      orderedIds?: readonly string[];
      matchMetaById?: Map<string, MistakeMatchMeta>;
    },
  ): Promise<StudentMistakeView[]> {
    if (db.studentMistakes) {
      const items = await db.studentMistakes({
        studentId,
        favorite: opts.favorite,
        corrected: opts.corrected,
        mistakeId: opts.mistakeId,
        questionResultId: opts.questionResultId,
        ids: opts.orderedIds,
      });
      if (opts.orderedIds) {
        const byId = new Map(items.map((item) => [item.id, item]));
        return opts.orderedIds.flatMap((mid) => {
          const item = byId.get(mid);
          if (!item) return [];
          const meta = opts.matchMetaById?.get(mid);
          return [meta ? { ...item, matchMeta: meta } : item];
        });
      }
      return opts.matchMetaById
        ? items.map((item) => {
            const meta = opts.matchMetaById?.get(item.id);
            return meta ? { ...item, matchMeta: meta } : item;
          })
        : items;
    }
    let rows = opts.rows;
    if (!rows) {
      if (opts.mistakeId) {
        const oneRow = await db.get('mistakes', opts.mistakeId);
        rows = oneRow && oneRow.ownerId === studentId ? [oneRow] : [];
      } else if (opts.orderedIds) {
        const fetched = await listIn(db, 'mistakes', 'id', opts.orderedIds, { ownerId: studentId }, { lite: true });
        const byId = new Map(fetched.map((m) => [m.id, m]));
        rows = opts.orderedIds.flatMap((mid) => {
          const m = byId.get(mid);
          return m ? [m] : [];
        });
      } else {
        rows = await listLite(db, 'mistakes', {
          ownerId: studentId,
          ...(opts.favorite !== undefined ? { favorite: opts.favorite } : {}),
        });
      }
      if (opts.favorite !== undefined) {
        rows = rows.filter((m) => m.favorite === opts.favorite);
      }
      if (opts.corrected !== undefined) {
        rows = rows.filter((m) => (opts.corrected ? m.corrections.length > 0 : m.corrections.length === 0));
      }
      if (opts.questionResultId) {
        rows = rows.filter(
          (m) =>
            m.questionResultId === opts.questionResultId ||
            (m.historyResultIds ?? []).includes(opts.questionResultId!),
        );
      }
      if (!opts.orderedIds) {
        rows = [...rows].sort((x, y) => y.updatedAt.localeCompare(x.updatedAt) || x.id.localeCompare(y.id));
      }
    }
    return enrichStudentMistakes(studentId, rows, opts.matchMetaById);
  }

  app.get(prefix + '/student/classes', async (req) => {
    const a = await student(req);
    if (db.studentClasses) return db.studentClasses(a.id);
    const memberships = await db.list('memberships', { studentId: a.id });
    if (memberships.length === 0) return [];
    const classes = await listIn(db, 'classes', 'id', memberships.map((m) => m.classId));
    const teachers = await listIn(db, 'users', 'id', classes.map((c) => c.ownerId));
    const teacherById = new Map(teachers.map((u) => [u.id, u.username]));
    const classById = new Map(classes.map((c) => [c.id, c]));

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

  async function loadStudentAssignments(studentId: string) {
    if (db.studentAssignments) return db.studentAssignments(studentId);
    const memberships = await db.list('memberships', { studentId });
    if (memberships.length === 0) return [];
    const classIdList = [...new Set(memberships.map((m) => m.classId))];
    const [classes, myAssignments, mySubmissions] = await Promise.all([
      listIn(db, 'classes', 'id', classIdList),
      listIn(db, 'assignments', 'classId', classIdList),
      db.list('assignmentSubmissions', { studentId }),
    ]);
    const classById = new Map(classes.map((c) => [c.id, c]));
    const myAsByAssignment = new Map<string, AssignmentSubmission>(
      mySubmissions.map((as) => [as.assignmentId, as]),
    );
    const returnedAssignments = myAssignments.filter(
      (asgn) => myAsByAssignment.get(asgn.id)?.state === 'returned',
    );
    const returnedSubIds = [
      ...new Set(
        returnedAssignments
          .map((asgn) => myAsByAssignment.get(asgn.id)?.submissionId)
          .filter((sid): sid is string => Boolean(sid)),
      ),
    ];
    const returnedBatchIds = [...new Set(returnedAssignments.map((asgn) => asgn.batchId))];
    const [returnedSubs, returnedBatches] = await Promise.all([
      listIn(db, 'submissions', 'id', returnedSubIds),
      listIn(db, 'batches', 'id', returnedBatchIds),
    ]);
    const subById = new Map(returnedSubs.map((s) => [s.id, s]));
    const batchById = new Map(returnedBatches.map((b) => [b.id, b]));

    return myAssignments.map((asgn): StudentAssignmentListItem => {
      const as = myAsByAssignment.get(asgn.id);
      const state: AssignmentRosterState = as ? as.state : 'not_submitted';
      const isReturned = state === 'returned';
      const isPublishedReturned = isReturned && Boolean(batchById.get(asgn.batchId)?.published);
      const linked = isPublishedReturned && as?.submissionId ? subById.get(as.submissionId) : undefined;
      const sub = linked?.studentId === studentId && linked.batchId === asgn.batchId ? linked : undefined;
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
        totalScore: isPublishedReturned ? (sub?.totalScore ?? null) : null,
        maxScore: isPublishedReturned ? (sub?.maxScore ?? null) : null,
        returnedAt: isPublishedReturned ? (as?.returnedAt ?? null) : null,
        teacherNote: isPublishedReturned ? (as?.teacherNote ?? null) : null,
      };
    });

  }

  app.get(prefix + '/student/assignments', async (req) => {
    const a = await student(req);
    const items = await loadStudentAssignments(a.id);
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
      if (as && as.state === 'returned' && as.submissionId && liveBatch.published) {
        const sub = await db.get('submissions', as.submissionId);
        if (sub && sub.studentId === a.id && sub.batchId === liveBatch.id) {
          const [results, paperQuestions, boundPaper] = await Promise.all([
            db.list('questionResults', { submissionId: sub.id }).then((rows) => withHistoricalIds(db, rows)),
            liveBatch.paperId
              ? listLite(db, 'paperQuestions', { paperId: liveBatch.paperId })
              : Promise.resolve([]),
            liveBatch.paperId ? db.get('papers', liveBatch.paperId) : Promise.resolve(undefined),
          ]);
          const batchHasFormalPaper = Boolean(liveBatch.paperId && !isAutoDraftPaper(boundPaper));
          const pqById = new Map(paperQuestions.map((q) => [q.id, q]));
          const poolQuestionIds = [
            ...new Set([
              ...results.map((r) => r.questionId).filter((v): v is string => Boolean(v)),
              ...paperQuestions.map((q) => q.questionId).filter((v): v is string => Boolean(v)),
            ]),
          ];
          const poolQuestions =
            poolQuestionIds.length > 0
              ? await listIn(db, 'questions', 'id', poolQuestionIds, { ownerId: liveBatch.ownerId }, { lite: true })
              : [];
          const poolQById = new Map(poolQuestions.map((q) => [q.id, q]));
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
              const slotId = r.paperQuestionId ?? r.paperItemId;
              const slotQuestion = slotId ? pqById.get(slotId) : undefined;
              const resolvedQid = r.questionId ?? slotQuestion?.questionId ?? null;
              const pq = matchingSlot(r.questionId, slotQuestion);
              const poolQ = resolvedQid ? poolQById.get(resolvedQid) : undefined;
              const dq =
                (!pq && !slotId && !r.questionId) || (!batchHasFormalPaper && Boolean(pq))
                  ? draftByNo.get(normalizeQuestionNo(r.questionNo))
                  : undefined;
              return {
                id: r.id,
                questionId: resolvedQid,
                questionNo: r.questionNo,
                page: r.page,
                pages: r.pages,
                anchorY: r.anchorY,
                selectedOption: r.selectedOption ?? null,
                partResults: (r.partResults ?? []).map((pr) =>
                  showAnswers ? pr : { ...pr, stepScores: [] },
                ),
                verdict: r.verdict,
                score: r.score,
                maxScore: r.maxScore,
                studentAnswerLatex: r.studentAnswerLatex,
                comment: r.comment,
                stepScores: showAnswers ? r.stepScores : [],
                errorTag: r.errorTag,
                stemLatex: pq?.stemLatex || poolQ?.stemLatex || dq?.stemLatex || r.wrongExcerptLatex || '',
                optionsJson: pq?.optionsJson?.length ? pq.optionsJson : (poolQ?.optionsJson ?? []),
                structuredOptions: pq?.structuredOptions?.length
                  ? pq.structuredOptions
                  : (poolQ?.structuredOptions ?? []),
                optionLayout:
                  pq?.optionLayout && pq.optionLayout !== 'auto'
                    ? pq.optionLayout
                    : (poolQ?.optionLayout ?? pq?.optionLayout ?? 'auto'),
                parts: sanitizePartsForStudent(
                  pq?.parts?.length ? pq.parts : (poolQ?.parts ?? []),
                  showAnswers,
                ),
                figureKind:
                  pq?.figureKind && pq.figureKind !== 'none'
                    ? pq.figureKind
                    : (poolQ?.figureKind ?? pq?.figureKind ?? 'none'),
                answerSource:
                  pq?.answerSource && pq.answerSource !== 'none'
                    ? pq.answerSource
                    : (poolQ?.answerSource ?? pq?.answerSource ?? 'none'),
                figureSvg: pq?.figureSvg ?? poolQ?.figureSvg ?? null,
                figureImageUrl: pq?.figureImageKey || poolQ?.figureImageKey
                  ? `${prefix}/student/assignments/${encodeURIComponent(asgn.id)}/results/${encodeURIComponent(r.id)}/figure`
                  : null,
                answerLatex: showAnswers ? (pq?.answerLatex || poolQ?.answerLatex || dq?.answerLatex || '') : '',
                analysisLatex: showAnswers
                  ? (pq?.analysisLatex || poolQ?.analysisLatex || dq?.analysisLatex || '')
                  : '',
                rubric: showAnswers
                  ? (pq?.rubric?.length ? pq.rubric : poolQ?.rubric?.length ? poolQ.rubric : (dq?.rubric ?? []))
                  : [],
                answerSliceUrl: buildAnswerSliceUrl(r),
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

  const studentSubmitMetaSchema = studentSubmitAssignmentInput.omit({ files: true });
  app.post(
    prefix + '/student/assignments/:id/submit',
    { bodyLimit: LEGACY_UPLOAD_JSON_BODY_LIMIT, schema: { params: one } },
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
      const uploadDir = `assignments/${asgn.id}/students/${a.id}/rev-${nextRevHint}`;

      let note: string;
      let cleanupStaged: (() => Promise<void>) | undefined;
      let uploaded: Submission['sourceFiles'];

      if (req.isMultipart()) {
        const staged = await parseMultipartUpload(req, {
          metaSchema: studentSubmitMetaSchema,
          fileFields: { files: { min: 1, max: 20 } },
          maxTotalFiles: 20,
        });
        cleanupStaged = staged.cleanup;
        note = staged.meta.note;
        try {
          uploaded = await persistStagedUploads(storage, staged.filesByField.files, uploadDir);
        } finally {
          await cleanupStaged();
          cleanupStaged = undefined;
        }
      } else {
        const body = studentSubmitAssignmentInput.parse(req.body);
        note = body.note;
        uploaded = await saveUploads(storage, body.files, uploadDir);
      }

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
            note,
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
      const ext = file.name.includes('.')
        ? '.' + file.name.split('.').pop()!.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12)
        : '';
      return reply
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Disposition', contentDisposition('inline', file.name, `submission${ext}`))
        .type(file.mime)
        .send(buf);
    },
  );

  app.get(
    prefix + '/student/assignments/:id/results/:resultId/figure',
    { schema: { params: one.extend({ resultId: one.shape.id }) } },
    async (req, reply) => {
      const a = await student(req);
      const assignment = await requireEnrollment(a.id, req.params.id);
      const batch = exists(await db.get('batches', assignment.batchId));
      const [record] = await db.list('assignmentSubmissions', { assignmentId: assignment.id, studentId: a.id });
      if (!batch.published || record?.state !== 'returned' || !record.submissionId) return deny();
      const sub = exists(await db.get('submissions', record.submissionId));
      const result = exists(await db.get('questionResults', req.params.resultId));
      if (sub.studentId !== a.id || sub.batchId !== batch.id || result.submissionId !== sub.id) deny();
      const [row] = await withHistoricalIds(db, [result]);
      const slotId = row.paperQuestionId ?? row.paperItemId;
      const slot = slotId ? await db.get('paperQuestions', slotId) : undefined;
      const pq = matchingSlot(row.questionId, slot?.paperId === batch.paperId ? slot : undefined);
      const qid = row.questionId ?? pq?.questionId;
      const pool = qid && !pq?.figureImageKey ? await db.get('questions', qid) : undefined;
      const key = pq?.figureImageKey ?? (pool?.ownerId === batch.ownerId ? pool.figureImageKey : null);
      const buf = key && await storage.get(key).catch(() => undefined);
      if (!buf) throw new HttpError(404, '原图配图不存在');
      return reply.header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .type(detectCorrectionImageMime(buf) ?? 'image/jpeg')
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
      const [liveBatch, asList] = await Promise.all([
        db.get('batches', asgn.batchId),
        db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId: a.id }),
      ]);
      const batch = exists(liveBatch);
      const as = exists(asList[0]);
      requireState(
        as.state === 'returned' && Boolean(as.submissionId) && batch.published,
        '作业尚未发还或暂未开放成绩查看，暂不可导出批注卷',
      );
      const sub = exists(await db.get('submissions', as.submissionId!));
      if (sub.studentId !== a.id) deny();
      const effectiveMode = batch.showAnswers ? req.query.mode : 'compact';
      return reply
        .header('X-Content-Type-Options', 'nosniff')
        .header(
          'Content-Disposition',
          contentDispositionAttachment(`${asgn.title || batch.title}-${sub.label}-批注卷.pdf`, 'graded.pdf'),
        )
        .type('application/pdf')
        .send(await exportPdf(workflow, sub.id, effectiveMode));
    },
  );

  app.get(
    prefix + '/student/mistakes',
    {
      schema: {
        querystring: z.object({
          favorite: z.stringbool().optional(),
          corrected: z.stringbool().optional(),
          mistakeId: z.string().min(1).max(128).optional(),
          questionResultId: z.string().min(1).max(128).optional(),
          q: z.string().max(4000).optional(),
        }),
      },
    },
    async (req) => {
      const a = await student(req);
      const { favorite, corrected, mistakeId, questionResultId, q } = req.query;
      const cleaned = normalizeLatexForSearch(q ?? '');
      if (cleaned) {
        const scored = await searchScored(
          ctx,
          'mistakes',
          { ownerId: a.id, favorite },
          { q: (q ?? '').trim(), mode: 'keyword', limit: 200 },
        );
        let rows = scored.map((x) => x.row);
        if (corrected !== undefined) {
          rows = rows.filter((m) => (corrected ? m.corrections.length > 0 : m.corrections.length === 0));
        }
        if (mistakeId) rows = rows.filter((m) => m.id === mistakeId);
        if (questionResultId) {
          rows = rows.filter(
            (m) =>
              m.questionResultId === questionResultId ||
              (m.historyResultIds ?? []).includes(questionResultId),
          );
        }
        const matchMetaById = new Map(scored.map((x) => [x.row.id, x.matchMeta]));
        return loadEnrichedStudentMistakes(a.id, {
          rows,
          orderedIds: rows.map((r) => r.id),
          matchMetaById,
        });
      }
      return loadEnrichedStudentMistakes(a.id, {
        favorite,
        corrected,
        mistakeId,
        questionResultId,
      });
    },
  );

  app.post(
    prefix + '/student/mistakes/search-by-image',
    { bodyLimit: IMAGE_JSON_BODY_LIMIT, schema: { body: mistakeImageSearchInput } },
    async (req, reply) => {
      const a = await student(req);
      const { signal, clientSignal, timeoutSignal, cleanup } = createInteractiveAbortSignal(req, reply, 60_000);
      try {
        const res = await searchMistakesByImage(ctx, {
          actorId: a.id,
          ownerId: a.id,
          input: req.body,
          signal,
        });
        const rows = res.scored.map((x) => x.row);
        const items = await loadEnrichedStudentMistakes(a.id, {
          rows,
          orderedIds: rows.map((r) => r.id),
          matchMetaById: new Map(res.scored.map((x) => [x.row.id, x.matchMeta])),
        });
        return {
          extractedQuery: res.extractedQuery,
          extractedSummary: res.extractedSummary,
          items,
        };
      } catch (err) {
        if (timeoutSignal.aborted) throw new HttpError(504, '拍照识别超时，请重试');
        if (clientSignal.aborted) throw new HttpError(499, '客户端已取消请求');
        throw err;
      } finally {
        cleanup();
      }
    },
  );

  async function readStudentMistake(studentId: string, id: string) {
    const m = exists(await db.get('mistakes', id));
    if (m.ownerId !== studentId) deny();
    const candidateResultIds = [
      ...new Set([
        ...(m.questionResultId ? [m.questionResultId] : []),
        ...(m.historyResultIds ?? []),
      ]),
    ];
    // Standalone student personal mistake (not linked to any teacher batch submission)
    if (candidateResultIds.length === 0) return m;

    const rawResults = await listIn(db, 'questionResults', 'id', candidateResultIds);
    if (rawResults.length === 0) return m;
    const results = await withHistoricalIds(db, rawResults);
    const resultById = new Map(results.map((r) => [r.id, r]));

    const subIds = [...new Set(results.map((r) => r.submissionId))];
    const subs = await listIn(db, 'submissions', 'id', subIds);
    const subById = new Map(subs.map((s) => [s.id, s]));
    for (const s of subs) {
      if (s.studentId !== studentId) deny();
    }
    if (subs.length === 0) return m;

    const batchIds = [...new Set(subs.map((s) => s.batchId))];
    const [batches, assignments, studentAsSubs] = await Promise.all([
      listIn(db, 'batches', 'id', batchIds),
      listIn(db, 'assignments', 'batchId', batchIds),
      db.list('assignmentSubmissions', { studentId }),
    ]);
    const batchById = new Map(batches.map((b) => [b.id, b]));
    const onlineBatchIds = new Set(assignments.map((a) => a.batchId));
    const returnedSubIds = new Set(
      studentAsSubs
        .filter((as) => as.state === 'returned' && as.submissionId)
        .map((as) => as.submissionId!),
    );

    const isSubVisible = (s: Submission): boolean => {
      const batch = batchById.get(s.batchId);
      if (!batch || !batch.published) return false;
      if (onlineBatchIds.has(s.batchId)) {
        return returnedSubIds.has(s.id);
      }
      return true;
    };

    // Prioritize m.questionResultId if still visible, otherwise fall back to the latest still-visible attempt.
    const orderedCandidates = [
      ...(m.questionResultId ? [m.questionResultId] : []),
      ...[...(m.historyResultIds ?? [])].reverse(),
    ];
    let visibleChoice: {
      result: (typeof results)[number];
      sub: Submission;
      batch: Batch;
    } | null = null;
    for (const rid of orderedCandidates) {
      const qr = resultById.get(rid);
      if (!qr) continue;
      const sub = subById.get(qr.submissionId);
      if (!sub || !isSubVisible(sub)) continue;
      const batch = batchById.get(sub.batchId);
      if (!batch) continue;
      visibleChoice = { result: qr, sub, batch };
      break;
    }

    // All linked batch/assignment attempts on this mistake have been withdrawn or are not returned:
    // if m.questionId is still legitimately accessible via another published/returned batch (consistent with
    // GET /questions/:id/figure), return ONLY the authoritative pool question figure (never m.figureImageKey).
    if (!visibleChoice) {
      if (
        m.questionId &&
        (await canStudentReadPoolQuestionFigure(db, studentId, m.questionId, { excludeMistakeId: m.id }))
      ) {
        const poolQ = await db.get('questions', m.questionId);
        return {
          ...m,
          figureImageKey: poolQ?.figureImageKey ?? null,
        };
      }
      return deny();
    }

    const { result, batch } = visibleChoice;
    const slotId =
      (result.id === m.questionResultId ? m.paperQuestionId : null) ??
      result.paperQuestionId ??
      result.paperItemId;
    const slot = slotId ? await db.get('paperQuestions', slotId) : undefined;
    const resolvedQid = result.questionId ?? m.questionId;
    const original = resolvedQid ? await db.get('questions', resolvedQid) : undefined;
    const validSlot = slot?.ownerId === batch.ownerId ? slot : undefined;
    const validOriginal = original?.ownerId === batch.ownerId ? original : undefined;
    const resolved = historicalMistake(m, result, validSlot, validOriginal);
    // When falling back to a historical visible attempt after a newer attempt was withdrawn,
    // strictly restrict figureImageKey to the visible attempt's source so a withdrawn batch's crop never leaks.
    if (result.id !== m.questionResultId) {
      return {
        ...resolved,
        figureImageKey: validSlot?.figureImageKey ?? validOriginal?.figureImageKey ?? null,
      };
    }
    return resolved;
  }

  app.get(prefix + '/student/mistakes/:id/figure', { schema: { params: one } }, async (req, reply) => {
    const a = await student(req);
    const m = await readStudentMistake(a.id, req.params.id);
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
    const [enriched] = await loadEnrichedStudentMistakes(a.id, { rows: [m], mistakeId: m.id });
    return exists(enriched);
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
      const [enriched] = await loadEnrichedStudentMistakes(a.id, { rows: [updated], mistakeId: updated.id });
      return enriched ?? (await enrichStudentMistakes(a.id, [updated]))[0];
    },
  );

  app.post(
    prefix + '/student/mistakes/:id/corrections',
    { bodyLimit: IMAGE_JSON_BODY_LIMIT, schema: { params: one, body: studentCorrectionInput } },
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
        if (!detected) {
          return bad('图片文件格式无效，仅支持 JPEG / PNG / WebP');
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

      const [enriched] = await loadEnrichedStudentMistakes(a.id, { rows: [updated], mistakeId: updated.id });
      return reply.code(201).send(enriched ?? (await enrichStudentMistakes(a.id, [updated]))[0]);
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
    { bodyLimit: IMAGE_JSON_BODY_LIMIT, schema: { params: one, body: correctionCheckInput } },
    async (req, reply) => {
      const a = await student(req);
      const m = await readStudentMistake(a.id, req.params.id);
      const [preEnriched] = await enrichStudentMistakes(a.id, [m]);
      const hideReferenceAnswer = preEnriched?.source
        ? !preEnriched.source.showAnswers
        : Boolean(m.questionResultId || m.paperQuestionId || m.questionId);
      const { signal, clientSignal, timeoutSignal, cleanup } = createInteractiveAbortSignal(req, reply, 90_000);
      try {
        const res = await reviewMistakeCorrection(ctx, {
          actorId: a.id,
          modelOwnerId: a.id,
          mistake: !hideReferenceAnswer
            ? { ...m, analysisLatex: preEnriched?.analysisLatex || m.analysisLatex }
            : m,
          input: req.body,
          hideReferenceAnswer,
          signal,
        });
        const [enriched] = await enrichStudentMistakes(a.id, [res.mistake]);
        return {
          review: res.review,
          mistake: enriched,
        };
      } catch (err) {
        if (timeoutSignal.aborted) throw new HttpError(504, 'AI 订正复批超时，请稍后重试');
        if (clientSignal.aborted) throw new HttpError(499, '客户端已取消请求');
        throw err;
      } finally {
        cleanup();
      }
    },
  );
}
