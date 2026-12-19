import { randomUUID } from 'node:crypto';
import { listIn, listLite } from '@hongbi/db';
import type { Repositories } from '@hongbi/db';
import { removeSubmissionPages } from '@hongbi/grading-core';
import {
  createAssignmentInput,
  gradeAssignmentInput,
  id,
  normalizeQuestionNo,
  returnAssignmentInput,
  updateAssignmentInput,
  z,
} from '@hongbi/schema';
import type {
  Assignment,
  AssignmentCounts,
  AssignmentDetailView,
  AssignmentRosterRow,
  AssignmentSubmission,
  Batch,
  Submission,
} from '@hongbi/schema';
import {
  byOrder,
  cleanupOrphanedAutoDraftPaper,
  cleanupRetiredMistakeCorrectionKeys,
  cleanupRetiredMistakeFigureKeys,
  findMistakeForResult,
  gradeSubmissionJob,
  isAutoDraftPaper,
  isSolveLeaseActive,
  now,
  syncMistake,
} from '@hongbi/worker';
import { removeFiles, saveUploads } from './assets.js';
import { parseMultipartUpload, persistStagedUploads } from './multipart-upload.js';
import type { Actor, Context } from './context.js';
import {
  bad,
  contentDisposition,
  deny,
  exists,
  HttpError,
  LEGACY_UPLOAD_JSON_BODY_LIMIT,
  one,
  parseOptionalBody,
  prefix,
  requireState,
} from './context.js';
import {
  lockAndValidatePromptTemplateId,
  validatePromptTemplateId,
  withLockedDefaultPrompt,
} from './prompts.js';

function computeAssignmentCounts(
  memberStudentIds: ReadonlySet<string>,
  asList: readonly AssignmentSubmission[],
  subById: ReadonlyMap<string, Submission>,
): AssignmentCounts {
  const rosterIds = new Set(memberStudentIds);
  let gradingCount = 0;
  let gradedCount = 0;
  let needsReviewCount = 0;
  let returnedCount = 0;
  for (const as of asList) {
    rosterIds.add(as.studentId);
    const sub = as.submissionId ? subById.get(as.submissionId) : undefined;
    if (as.state === 'grading' && sub?.status !== 'failed') gradingCount++;
    if (as.state === 'graded' || as.state === 'returned') gradedCount++;
    if (as.state === 'returned') returnedCount++;
    if ((sub?.needsReviewCount ?? 0) > 0) needsReviewCount++;
  }
  return {
    studentCount: rosterIds.size,
    submittedCount: asList.length,
    gradingCount,
    gradedCount,
    needsReviewCount,
    returnedCount,
  };
}

function summarizeBatch(batch: Batch, isAutoDraft = false) {
  return {
    id: batch.id,
    title: batch.title,
    paperId: isAutoDraft ? null : batch.paperId,
    providerId: batch.providerId,
    promptTemplateId: batch.promptTemplateId,
    highRes: batch.highRes,
    solveBeforeGrade: batch.solveBeforeGrade,
    recheckMode: batch.recheckMode,
    published: batch.published,
    showAnswers: batch.showAnswers,
    referenceText: batch.referenceText,
    instructions: batch.instructions,
  };
}

export function assignmentRoutes(ctx: Context) {
  const { app, auth, teacher, own, workflow, dispatcher, limitAi, limitUpload } = ctx;
  const { db, storage } = workflow.deps;

  async function readAssignment(a: Actor, assignmentId: string) {
    const asgn = exists(await db.get('assignments', assignmentId));
    own(a, asgn.ownerId);
    return asgn;
  }

  async function buildAssignmentDetail(asgn: Assignment): Promise<AssignmentDetailView> {
    const [cls, batch, memberships, asList, subs] = await Promise.all([
      db.get('classes', asgn.classId),
      db.get('batches', asgn.batchId),
      db.list('memberships', { classId: asgn.classId }),
      db.list('assignmentSubmissions', { assignmentId: asgn.id }),
      db.list('submissions', { batchId: asgn.batchId }),
    ]);
    const liveBatch = exists(batch);
    const boundPaper = liveBatch.paperId ? await db.get('papers', liveBatch.paperId) : null;
    const batchHasAutoDraft = isAutoDraftPaper(boundPaper);
    const subById = new Map(subs.map((s) => [s.id, s]));
    const asByStudent = new Map(asList.map((as) => [as.studentId, as]));
    const memberIds = new Set(memberships.map((m) => m.studentId));
    const allStudentIds = [...new Set([...memberIds, ...asList.map((as) => as.studentId)])];
    const studentUsers = await listIn(db, 'users', 'id', allStudentIds);
    const userById = new Map(studentUsers.map((u) => [u.id, u]));

    const roster: AssignmentRosterRow[] = allStudentIds
      .map((studentId) => {
        const as = asByStudent.get(studentId);
        const sub = as?.submissionId ? subById.get(as.submissionId) : undefined;
        return {
          studentId,
          username: userById.get(studentId)?.username ?? studentId,
          state: as ? as.state : ('not_submitted' as const),
          revision: as ? as.revision : 0,
          fileCount: as ? as.files.length : 0,
          note: as ? as.note : '',
          submittedAt: as ? as.submittedAt : null,
          returnedAt: as ? as.returnedAt : null,
          teacherNote: as ? as.teacherNote : '',
          submissionId: as?.submissionId ?? null,
          submissionStatus: sub?.status ?? null,
          totalScore: sub?.totalScore ?? null,
          maxScore: sub?.maxScore ?? null,
          needsReviewCount: sub?.needsReviewCount ?? 0,
          submissionError: sub?.error ?? null,
        };
      })
      .sort((x, y) => x.username.localeCompare(y.username) || x.studentId.localeCompare(y.studentId));

    return {
      ...asgn,
      className: cls?.name ?? '',
      showAnswers: liveBatch.showAnswers,
      batch: summarizeBatch(liveBatch, batchHasAutoDraft),
      counts: computeAssignmentCounts(memberIds, asList, subById),
      roster,
    };
  }

  app.get(
    prefix + '/assignments',
    { schema: { querystring: z.object({ classId: id.optional(), batchId: id.optional() }) } },
    async (req) => {
      const a = await teacher(req);
      const { classId, batchId } = req.query;
      if (classId) {
        const cls = exists(await db.get('classes', classId));
        own(a, cls.ownerId);
      }
      const scope = a.role === 'admin' ? {} : { ownerId: a.id };
      const filter = {
        ...scope,
        ...(classId ? { classId } : {}),
        ...(batchId ? { batchId } : {}),
      };
      const byDate = (x: Assignment, y: Assignment) =>
        y.createdAt.localeCompare(x.createdAt) || x.id.localeCompare(y.id);
      if (db.assignmentSummaries) return (await db.assignmentSummaries(filter)).sort(byDate);
      const assignments = await db.list('assignments', filter);
      const targetClassIds = [...new Set(assignments.map((x) => x.classId))];
      const targetAssignmentIds = assignments.map((x) => x.id);
      const targetBatchIds = [...new Set(assignments.map((x) => x.batchId))];
      const [classes, batches, memberships, allAs, allSubs] = await Promise.all([
        listIn(db, 'classes', 'id', targetClassIds, scope),
        listIn(db, 'batches', 'id', targetBatchIds, scope),
        listIn(db, 'memberships', 'classId', targetClassIds),
        listIn(db, 'assignmentSubmissions', 'assignmentId', targetAssignmentIds),
        listIn(db, 'submissions', 'batchId', targetBatchIds),
      ]);
      const batchPaperIds = [
        ...new Set(batches.map((b) => b.paperId).filter((pid): pid is string => Boolean(pid))),
      ];
      const batchPapers =
        batchPaperIds.length > 0 ? await listIn(db, 'papers', 'id', batchPaperIds) : [];
      const paperById = new Map(batchPapers.map((p) => [p.id, p]));
      const classById = new Map(classes.map((c) => [c.id, c]));
      const batchById = new Map(batches.map((b) => [b.id, b]));
      const membersByClass = new Map<string, Set<string>>();
      for (const m of memberships) {
        let set = membersByClass.get(m.classId);
        if (!set) {
          set = new Set();
          membersByClass.set(m.classId, set);
        }
        set.add(m.studentId);
      }
      const asByAssignment = new Map<string, AssignmentSubmission[]>();
      for (const as of allAs) {
        let list = asByAssignment.get(as.assignmentId);
        if (!list) {
          list = [];
          asByAssignment.set(as.assignmentId, list);
        }
        list.push(as);
      }
      const subById = new Map(allSubs.map((s) => [s.id, s]));

      return assignments
        .sort(byDate)
        .map((asgn) => {
          const batch = batchById.get(asgn.batchId);
          const asList = asByAssignment.get(asgn.id) ?? [];
          const memberSet = membersByClass.get(asgn.classId) ?? new Set<string>();
          return {
            ...asgn,
            className: classById.get(asgn.classId)?.name ?? '',
            paperId:
              batch?.paperId && !isAutoDraftPaper(paperById.get(batch.paperId))
                ? batch.paperId
                : null,
            showAnswers: batch?.showAnswers ?? false,
            counts: computeAssignmentCounts(memberSet, asList, subById),
          };
        });
    },
  );

  const createAssignmentMetaSchema = createAssignmentInput.omit({ attachments: true });
  app.post(
    prefix + '/assignments',
    { bodyLimit: LEGACY_UPLOAD_JSON_BODY_LIMIT },
    async (req, reply) => {
      const a = await teacher(req);
      let meta: z.output<typeof createAssignmentMetaSchema>;
      let attachmentCount: number;
      let uploadLimitConsumed = false;
      let cleanupStaged: (() => Promise<void>) | undefined;
      let persistAttachments: (assignmentId: string) => Promise<Assignment['attachments']>;

      if (req.isMultipart()) {
        limitUpload(a.id);
        uploadLimitConsumed = true;
        const staged = await parseMultipartUpload(req, {
          metaSchema: createAssignmentMetaSchema,
          fileFields: { attachments: { min: 0, max: 20 } },
          maxTotalFiles: 20,
        });
        cleanupStaged = staged.cleanup;
        meta = staged.meta;
        const stagedAttachments = staged.filesByField.attachments;
        attachmentCount = stagedAttachments.length;
        persistAttachments = (assignmentId) =>
          stagedAttachments.length > 0
            ? persistStagedUploads(storage, stagedAttachments, `assignments/${assignmentId}/attachments`)
            : Promise.resolve([]);
      } else {
        const body = createAssignmentInput.parse(req.body);
        const { attachments: rawAttachments, ...rest } = body;
        meta = rest;
        attachmentCount = rawAttachments.length;
        persistAttachments = (assignmentId) =>
          rawAttachments.length > 0
            ? saveUploads(storage, rawAttachments, `assignments/${assignmentId}/attachments`)
            : Promise.resolve([]);
      }

      try {
        const {
          classId,
          paperId,
          providerId,
          promptTemplateId,
          highRes,
          solveBeforeGrade,
          recheckMode,
        } = meta;
        const cls = exists(await db.get('classes', classId));
        own(a, cls.ownerId);
        const ownerId = cls.ownerId;
        if (paperId) {
          const p = exists(await db.get('papers', paperId));
          if (p.ownerId !== ownerId) deny();
        }
        if (providerId && !(await workflow.deps.resolveModel(ownerId, providerId))) {
          bad('不可用的模型接口');
        }
        if (promptTemplateId !== undefined && promptTemplateId !== null) {
          await validatePromptTemplateId(db, ownerId, 'grade', promptTemplateId);
        }
        if (attachmentCount > 0 && !uploadLimitConsumed) limitUpload(a.id);

        const assignmentId = randomUUID();
        const batchId = randomUUID();
        const savedAttachments = await persistAttachments(assignmentId);
        await cleanupStaged?.();

        const lockRefs = async (tx: Repositories) => {
          if (paperId) {
            const livePaper = exists(await tx.lock('papers', paperId));
            if (livePaper.ownerId !== ownerId) deny();
          }
          const liveClass = exists(await tx.lock('classes', classId));
          if (liveClass.ownerId !== ownerId) deny();
        };

        const createInTx = async (
          tx: Repositories,
          resolvedPromptTemplateId: string | null,
          liveUser: Actor | undefined,
        ) => {
          const ts = now();
          const resolvedHighRes =
            highRes !== undefined ? highRes : (liveUser?.prefs.defaultHighRes ?? a.prefs.defaultHighRes ?? false);
          const resolvedSolveBeforeGrade =
            solveBeforeGrade !== undefined
              ? solveBeforeGrade
              : (liveUser?.prefs.defaultSolveBeforeGrade ?? a.prefs.defaultSolveBeforeGrade ?? false);
          const resolvedRecheckMode =
            recheckMode !== undefined
              ? recheckMode
              : (liveUser?.prefs.defaultRecheckMode ?? a.prefs.defaultRecheckMode ?? 'off');

          const createdBatch = await tx.put('batches', {
            id: batchId,
            ownerId,
            title: meta.title,
            classId,
            paperId: paperId ?? null,
            providerId: providerId ?? null,
            promptTemplateId: resolvedPromptTemplateId,
            highRes: resolvedHighRes,
            solveBeforeGrade: resolvedSolveBeforeGrade,
            recheckMode: resolvedRecheckMode,
            referenceText: meta.referenceText,
            referenceFiles: [],
            instructions: meta.instructions,
            published: false,
            showAnswers: meta.showAnswers,
            createdAt: ts,
          });
          const createdAssignment = await tx.put('assignments', {
            id: assignmentId,
            ownerId,
            classId,
            batchId: createdBatch.id,
            title: meta.title,
            description: meta.description,
            attachments: savedAttachments,
            dueAt: meta.dueAt ?? null,
            allowResubmit: meta.allowResubmit,
            status: 'open',
            createdAt: ts,
            updatedAt: ts,
          });
          return createdAssignment;
        };

        const persist =
          promptTemplateId !== undefined
            ? db.transaction(async (tx) => {
                if (promptTemplateId !== null) {
                  await lockAndValidatePromptTemplateId(tx, ownerId, 'grade', promptTemplateId);
                }
                await lockRefs(tx);
                const liveUser = await tx.lock('users', ownerId);
                return createInTx(tx, promptTemplateId, liveUser);
              })
            : withLockedDefaultPrompt(
                db,
                ownerId,
                'grade',
                a.prefs.defaultGradePromptId,
                async (tx, resolvedPromptTemplateId, liveUser) =>
                  createInTx(tx, resolvedPromptTemplateId, liveUser),
                lockRefs,
              );

        const created = await persist.catch(async (e) => {
          if (savedAttachments.length > 0) await removeFiles(storage, savedAttachments);
          throw e;
        });
        return reply.code(201).send(await buildAssignmentDetail(created));
      } finally {
        await cleanupStaged?.();
      }
    },
  );

  app.get(prefix + '/assignments/:id', { schema: { params: one } }, async (req) => {
    const a = await teacher(req);
    const asgn = await readAssignment(a, req.params.id);
    return buildAssignmentDetail(asgn);
  });

  app.patch(
    prefix + '/assignments/:id',
    { schema: { params: one, body: updateAssignmentInput } },
    async (req) => {
      const a = await teacher(req);
      const asgn = await readAssignment(a, req.params.id);
      const updated = await db.transaction(async (tx) => {
        const liveBatch = exists(await tx.lock('batches', asgn.batchId));
        const liveAsgn = exists(await tx.lock('assignments', asgn.id));
        own(a, liveAsgn.ownerId);
        const nextAsgn = await tx.put('assignments', {
          ...liveAsgn,
          ...(req.body.title !== undefined ? { title: req.body.title } : {}),
          ...(req.body.description !== undefined ? { description: req.body.description } : {}),
          ...(req.body.dueAt !== undefined ? { dueAt: req.body.dueAt } : {}),
          ...(req.body.allowResubmit !== undefined ? { allowResubmit: req.body.allowResubmit } : {}),
          ...(req.body.status !== undefined ? { status: req.body.status } : {}),
          updatedAt: now(),
        });
        if (req.body.title !== undefined || req.body.showAnswers !== undefined) {
          await tx.put('batches', {
            ...liveBatch,
            ...(req.body.title !== undefined ? { title: req.body.title } : {}),
            ...(req.body.showAnswers !== undefined ? { showAnswers: req.body.showAnswers } : {}),
          });
        }
        return nextAsgn;
      });
      return buildAssignmentDetail(updated);
    },
  );

  app.delete(prefix + '/assignments/:id', { schema: { params: one } }, async (req, reply) => {
    const a = await teacher(req);
    const asgn = await readAssignment(a, req.params.id);
    const deleted = await db.transaction(async (tx) => {
      // 全局锁序：batches -> papers -> questions(asc) -> assignments -> submissions(asc)
      const liveBatch = exists(await tx.lock('batches', asgn.batchId));
      const oldAutoDraftId = liveBatch.paperId;
      let shouldCleanupAutoDraft = false;
      if (oldAutoDraftId) {
        const oldPaper = await tx.lock('papers', oldAutoDraftId);
        if (isAutoDraftPaper(oldPaper)) {
          shouldCleanupAutoDraft = true;
          const [oldItems, oldPqs] = await Promise.all([
            tx.list('paperItems', { paperId: oldAutoDraftId }),
            tx.list('paperQuestions', { paperId: oldAutoDraftId }),
          ]);
          const qids = [
            ...new Set([
              ...oldItems.map((it) => it.questionId),
              ...oldPqs.map((pq) => pq.questionId),
            ].filter((qid): qid is string => Boolean(qid))),
          ].sort();
          for (const qid of qids) {
            await tx.lock('questions', qid);
          }
        }
      }
      const liveAsgn = exists(await tx.lock('assignments', asgn.id));
      own(a, liveAsgn.ownerId);
      const rawSubs = (await tx.list('submissions', { batchId: liveBatch.id })).sort((x, y) =>
        x.id.localeCompare(y.id),
      );
      const lockedSubs: Submission[] = [];
      for (const s of rawSubs) {
        const liveSub = await tx.lock('submissions', s.id);
        if (liveSub) lockedSubs.push(liveSub);
      }
      requireState(!isSolveLeaseActive(liveBatch.draftStandard), '正在生成批次草稿标准，请等待完成后再删除');
      requireState(
        !lockedSubs.some((s) => s.status === 'grading' || s.status === 'queued'),
        '请等待批改完成',
      );
      const allBatchResults = await listIn(
        tx,
        'questionResults',
        'submissionId',
        lockedSubs.map((s) => s.id),
      );
      requireState(
        !allBatchResults.some((r) => r.status === 'regrading'),
        '请等待单题重批完成',
      );
      const sliceKeys = allBatchResults
        .map((r) => r.answerSliceKey)
        .filter((k): k is string => Boolean(k));
      const allAs = await tx.list('assignmentSubmissions', { assignmentId: liveAsgn.id });
      await tx.remove('batches', liveBatch.id);
      const retiredFigureKeys: string[] = [];
      if (shouldCleanupAutoDraft && oldAutoDraftId) {
        await cleanupOrphanedAutoDraftPaper(tx, oldAutoDraftId, liveBatch.id, now(), retiredFigureKeys);
      }
      return { batch: liveBatch, asgn: liveAsgn, allAs, subs: lockedSubs, sliceKeys, retiredFigureKeys };
    });

    const keySet = new Set<string>(deleted.sliceKeys);
    for (const f of deleted.asgn.attachments) keySet.add(f.key);
    for (const f of deleted.batch.referenceFiles) keySet.add(f.key);
    for (const as of deleted.allAs) {
      for (const f of as.files) keySet.add(f.key);
    }
    for (const s of deleted.subs) {
      for (const f of s.sourceFiles) keySet.add(f.key);
      if (s.exportKey) keySet.add(s.exportKey);
      if (s.exportDetailedKey) keySet.add(s.exportDetailedKey);
    }
    await Promise.allSettled([...keySet].map((k) => storage.delete(k)));
    for (const s of deleted.subs) {
      await removeSubmissionPages(storage, s).catch(() => {});
    }
    if (deleted.retiredFigureKeys.length) {
      await cleanupRetiredMistakeFigureKeys(db, storage, deleted.retiredFigureKeys);
    }
    return reply.code(204).send();
  });

  app.get(
    prefix + '/assignments/:id/attachments/:index',
    {
      schema: {
        params: one.extend({ index: z.coerce.number().int().min(0) }),
      },
    },
    async (req, reply) => {
      const a = await auth(req);
      const asgn = exists(await db.get('assignments', req.params.id));
      if (a.role === 'student') {
        const member = await db.list('memberships', { classId: asgn.classId, studentId: a.id });
        if (member.length === 0) deny();
      } else {
        own(a, asgn.ownerId);
      }
      const att = exists(asgn.attachments[req.params.index]);
      const buf = await storage.get(att.key).catch(() => undefined);
      if (!buf) throw new HttpError(404, '附件文件不存在');
      const ext = att.name.includes('.') ? '.' + att.name.split('.').pop()!.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12) : '';
      return reply
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Disposition', contentDisposition('inline', att.name, `attachment${ext}`))
        .type(att.mime)
        .send(buf);
    },
  );

  app.post(
    prefix + '/assignments/:id/grade',
    { schema: { params: one } },
    async (req) => {
      const a = await teacher(req);
      const asgn = await readAssignment(a, req.params.id);
      const body = parseOptionalBody(req, gradeAssignmentInput);
      limitAi(a.id);

      const prepared = await db.transaction(async (tx) => {
        const liveBatch = exists(await tx.lock('batches', asgn.batchId));
        const liveAsgn = exists(await tx.lock('assignments', asgn.id));
        own(a, liveAsgn.ownerId);
        const allAs = await tx.list('assignmentSubmissions', { assignmentId: liveAsgn.id });
        const allSubs = await tx.list('submissions', { batchId: liveBatch.id });
        const asByStudent = new Map(allAs.map((x) => [x.studentId, x]));
        const subById = new Map(allSubs.map((s) => [s.id, s]));

        const targetStudentIds = body.studentIds
          ? [...new Set(body.studentIds)]
          : allAs
              .filter((x) => {
                const sub = x.submissionId ? subById.get(x.submissionId) : undefined;
                return x.state === 'submitted' || sub?.status === 'failed';
              })
              .map((x) => x.studentId);
        targetStudentIds.sort();

        const skipped: Array<{ studentId: string; reason: string }> = [];
        const toQueue: Array<{
          studentId: string;
          asId: string;
          prevState: AssignmentSubmission['state'];
          sub: Submission;
          obsoleteKeys: string[];
        }> = [];

        for (const studentId of targetStudentIds) {
          const foundAs = asByStudent.get(studentId);
          if (!foundAs) {
            skipped.push({ studentId, reason: '该学生尚未提交作业' });
            continue;
          }
          const liveAs = exists(await tx.lock('assignmentSubmissions', foundAs.id));
          if (liveAs.files.length === 0) {
            skipped.push({ studentId, reason: '该学生提交文件为空' });
            continue;
          }
          if (liveAs.state === 'returned') {
            skipped.push({ studentId, reason: '该答卷已发还，不可重复送批' });
            continue;
          }
          const liveSub = liveAs.submissionId
            ? await tx.lock('submissions', liveAs.submissionId)
            : undefined;
          if (liveSub && (liveSub.status === 'queued' || liveSub.status === 'grading')) {
            skipped.push({ studentId, reason: '该答卷正在批改中，请勿重复送批' });
            continue;
          }
          if (
            liveSub &&
            (await tx.list('questionResults', { submissionId: liveSub.id, status: 'regrading' })).length > 0
          ) {
            skipped.push({ studentId, reason: '该答卷存在题目正在重批中，请稍候' });
            continue;
          }
          const studentUser = await tx.get('users', studentId);
          const ts = now();
          const gradingRunId = randomUUID();
          const obsoleteKeys: string[] = [];
          let nextSub: Submission;
          if (liveSub) {
            const newFileKeySet = new Set(liveAs.files.map((f) => f.key));
            for (const oldFile of liveSub.sourceFiles) {
              if (!newFileKeySet.has(oldFile.key)) obsoleteKeys.push(oldFile.key);
            }
            if (liveSub.exportKey) obsoleteKeys.push(liveSub.exportKey);
            if (liveSub.exportDetailedKey) obsoleteKeys.push(liveSub.exportDetailedKey);
            nextSub = await tx.put('submissions', {
              ...liveSub,
              label: studentUser?.username ?? liveSub.label,
              sourceFiles: liveAs.files,
              status: 'queued',
              gradingRunId,
              processingToken: null,
              exportKey: null,
              exportDetailedKey: null,
              error: null,
              progressText: '',
              updatedAt: ts,
            });
          } else {
            nextSub = await tx.put('submissions', {
              id: randomUUID(),
              batchId: liveBatch.id,
              studentId,
              label: studentUser?.username ?? studentId,
              sourceFiles: liveAs.files,
              status: 'queued',
              gradingRunId,
              processingToken: null,
              createdAt: ts,
              updatedAt: ts,
            });
          }
          await tx.put('assignmentSubmissions', {
            ...liveAs,
            submissionId: nextSub.id,
            state: 'grading',
            updatedAt: ts,
          });
          toQueue.push({
            studentId,
            asId: liveAs.id,
            prevState: liveAs.state,
            sub: nextSub,
            obsoleteKeys,
          });
        }

        return { skipped, toQueue };
      });

      const queuedIds: string[] = [];
      const skipped = [...prepared.skipped];
      for (const item of prepared.toQueue) {
        if (item.obsoleteKeys.length > 0) {
          await Promise.allSettled(item.obsoleteKeys.map((k) => storage.delete(k)));
        }
        await workflow.subEvent(item.sub);
        const job = gradeSubmissionJob(item.sub);
        try {
          await dispatcher.enqueue(job);
          queuedIds.push(item.studentId);
        } catch {
          const failed = await workflow.failGradeJob(job, '队列不可用，请重试', true);
          if (failed && item.prevState === 'submitted') {
            await db.transaction(async (tx) => {
              const liveAs = await tx.lock('assignmentSubmissions', item.asId);
              if (liveAs && liveAs.state === 'grading' && liveAs.submissionId === item.sub.id) {
                await tx.put('assignmentSubmissions', {
                  ...liveAs,
                  state: 'submitted',
                  updatedAt: now(),
                });
              }
            });
          }
          skipped.push({ studentId: item.studentId, reason: '批改队列暂不可用，请稍后重试' });
        }
      }
      return { queuedIds, skipped };
    },
  );

  app.post(
    prefix + '/assignments/:id/return',
    { schema: { params: one } },
    async (req) => {
      const a = await teacher(req);
      const asgn = await readAssignment(a, req.params.id);
      const body = parseOptionalBody(req, returnAssignmentInput);

      // 在事务外一次性计算每位目标学生的本地向量开关，避免事务内循环 600 次查询 providers 表
      const [allProviders, preAsList] = await Promise.all([
        db.list('providers'),
        db.list('assignmentSubmissions', { assignmentId: asgn.id }),
      ]);
      const preStudentIds = body.studentIds
        ? [...new Set(body.studentIds)]
        : preAsList.filter((x) => x.state !== 'returned').map((x) => x.studentId);
      const preStudentUsers = await listIn(db, 'users', 'id', preStudentIds);
      const computeAutoLocalEmbed = (u?: Actor): boolean => {
        const mode = u?.prefs.embeddingMode ?? 'auto';
        if (mode === 'off' || mode === 'provider') return false;
        if (mode === 'local') return true;
        const visible = allProviders.filter(
          (p) => (u && p.ownerId === u.id) || p.shared || u?.role === 'admin',
        );
        const preferredId = u?.prefs.embeddingProviderId ?? u?.prefs.providerId;
        const preferred = preferredId ? visible.find((p) => p.id === preferredId) : undefined;
        const candidate = preferred ?? visible.find((p) => Boolean(p.embeddingModel)) ?? visible[0];
        return !candidate?.embeddingModel;
      };
      const autoLocalEmbedByStudent = new Map<string, boolean>(
        preStudentUsers.map((u) => [u.id, computeAutoLocalEmbed(u)]),
      );
      const defaultAutoLocalEmbed = computeAutoLocalEmbed(undefined);

      const outcome = await db.transaction(async (tx) => {
        const liveBatch = exists(await tx.lock('batches', asgn.batchId));
        const liveAsgn = exists(await tx.lock('assignments', asgn.id));
        own(a, liveAsgn.ownerId);

        const allAs = await tx.list('assignmentSubmissions', { assignmentId: liveAsgn.id });
        const asByStudent = new Map(allAs.map((x) => [x.studentId, x]));
        const targetStudentIds = body.studentIds
          ? [...new Set(body.studentIds)]
          : allAs.filter((x) => x.state !== 'returned').map((x) => x.studentId);
        targetStudentIds.sort();

        const boundPaper = liveBatch.paperId ? await tx.get('papers', liveBatch.paperId) : undefined;
        const batchHasFormalPaper = Boolean(liveBatch.paperId && !isAutoDraftPaper(boundPaper));
        const paperQuestions = liveBatch.paperId
          ? await listLite(tx, 'paperQuestions', { paperId: liveBatch.paperId })
          : [];
        const pqById = new Map(paperQuestions.map((q) => [q.id, q]));
        const draftByNo = new Map(
          (liveBatch.draftStandard?.status === 'ready' ? liveBatch.draftStandard.questions : []).map((dq) => [
            normalizeQuestionNo(dq.no),
            dq,
          ]),
        );

        // 全局锁序预锁：assignmentSubmissions(asc) -> submissions(asc) -> users(asc)
        const targetAsList = targetStudentIds
          .map((sid) => asByStudent.get(sid))
          .filter((x): x is AssignmentSubmission => Boolean(x))
          .sort((x, y) => x.id.localeCompare(y.id));
        const lockedAsByStudent = new Map<string, AssignmentSubmission>();
        for (const item of targetAsList) {
          const locked = await tx.lock('assignmentSubmissions', item.id);
          if (locked) lockedAsByStudent.set(locked.studentId, locked);
        }
        const subIdsToLock = [
          ...new Set(
            [...lockedAsByStudent.values()]
              .map((x) => x.submissionId)
              .filter((sid): sid is string => Boolean(sid)),
          ),
        ].sort();
        const lockedSubById = new Map<string, Submission>();
        for (const sid of subIdsToLock) {
          const locked = await tx.lock('submissions', sid);
          if (locked) lockedSubById.set(locked.id, locked);
        }
        for (const sid of [...targetStudentIds].sort()) {
          if (lockedAsByStudent.has(sid)) {
            await tx.lock('users', sid);
          }
        }

        const returnedIds: string[] = [];
        const returnedResultIds: string[] = [];
        const skipped: Array<{ studentId: string; reason: string }> = [];
        const retiredFigureKeys: string[] = [];
        const retiredCorrectionKeys: string[] = [];

        for (const studentId of targetStudentIds) {
          const liveAs = lockedAsByStudent.get(studentId);
          if (!liveAs) {
            skipped.push({ studentId, reason: '该学生尚未提交作业' });
            continue;
          }
          if (!liveAs.submissionId) {
            skipped.push({ studentId, reason: '该答卷尚未送批，无法发还' });
            continue;
          }
          if (liveAs.state !== 'graded' && liveAs.state !== 'returned') {
            skipped.push({ studentId, reason: '该答卷当前版本尚未完成批改，请先送批' });
            continue;
          }
          const liveSub = lockedSubById.get(liveAs.submissionId);
          if (!liveSub || liveSub.status !== 'done') {
            skipped.push({ studentId, reason: '该答卷尚未完成批改，暂不可发还' });
            continue;
          }
          const results = (await tx.list('questionResults', { submissionId: liveSub.id })).sort(byOrder);
          if (results.some((r) => r.status === 'regrading')) {
            skipped.push({ studentId, reason: '该答卷存在题目正在重批中，请等待完成后再发还' });
            continue;
          }
          const reviewCount = Math.max(
            liveSub.needsReviewCount,
            results.filter((r) => r.status === 'needs_review').length,
          );
          if (reviewCount > 0) {
            skipped.push({
              studentId,
              reason: `仍有 ${reviewCount} 道存疑题未核对，请先核清后再发还`,
            });
            continue;
          }

          const ts = now();
          await tx.put('assignmentSubmissions', {
            ...liveAs,
            state: 'returned',
            returnedAt: ts,
            teacherNote: body.teacherNote !== undefined ? body.teacherNote : liveAs.teacherNote,
            updatedAt: ts,
          });

          const studentAutoLocalEmbed = autoLocalEmbedByStudent.get(studentId) ?? defaultAutoLocalEmbed;
          for (const qr of results) {
            returnedResultIds.push(qr.id);
            const slotId = qr.paperQuestionId ?? qr.paperItemId;
            const pq = slotId ? pqById.get(slotId) : undefined;
            const isDraftPq = pq
              ? !batchHasFormalPaper && (!qr.questionId || pq.questionId === qr.questionId)
              : !slotId && !qr.questionId;
            const teacherMistake =
              isDraftPq && !pq?.figureImageKey && !pq?.figureSvg
                ? await findMistakeForResult(tx, liveBatch.ownerId, qr)
                : undefined;
            const synced = await syncMistake(
              tx,
              studentId,
              qr,
              pq,
              retiredFigureKeys,
              retiredCorrectionKeys,
              studentAutoLocalEmbed,
              teacherMistake?.figureImageKey ?? undefined,
              !liveBatch.showAnswers,
            );
            if (synced) {
              const canUseDraft = isDraftPq && (!synced.questionId || pq?.questionId === synced.questionId);
              const dq = canUseDraft ? draftByNo.get(normalizeQuestionNo(qr.questionNo)) : undefined;
              const nextStem = canUseDraft
                ? dq?.stemLatex?.trim() || synced.stemLatex
                : synced.stemLatex;
              // 当 showAnswers === false 时，严禁在学生错题行中写入参考解析，彻底杜绝后续脱链或 AI 复批泄题
              const nextAnalysis = liveBatch.showAnswers
                ? canUseDraft
                  ? synced.analysisLatex || dq?.analysisLatex || ''
                  : synced.analysisLatex
                : '';
              const nextFigureSvg = canUseDraft
                ? (synced.figureSvg ?? teacherMistake?.figureSvg ?? null)
                : synced.figureSvg;
              const nextFigureMode =
                canUseDraft && teacherMistake?.figureImageKey && !pq?.figureImageKey && !pq?.figureSvg
                  ? teacherMistake.figureMode
                  : synced.figureMode;
              if (
                nextStem !== synced.stemLatex ||
                nextAnalysis !== synced.analysisLatex ||
                nextFigureSvg !== synced.figureSvg ||
                nextFigureMode !== synced.figureMode
              ) {
                await tx.put('mistakes', {
                  ...synced,
                  stemLatex: nextStem,
                  analysisLatex: nextAnalysis,
                  figureSvg: nextFigureSvg,
                  figureMode: nextFigureMode,
                  updatedAt: ts,
                });
              }
            }
          }
          returnedIds.push(studentId);
        }

        if (returnedIds.length > 0 && !liveBatch.published) {
          await tx.put('batches', { ...liveBatch, published: true });
        }

        return {
          returnedIds,
          returnedResultIds,
          ownerId: liveBatch.ownerId,
          skipped,
          retiredFigureKeys,
          retiredCorrectionKeys,
        };
      });

      if (outcome.returnedResultIds.length > 0) {
        await ctx.invalidateUndoForResults?.(outcome.returnedResultIds, [
          outcome.ownerId,
          ...outcome.returnedIds,
        ]);
      }
      await cleanupRetiredMistakeFigureKeys(db, storage, outcome.retiredFigureKeys);
      await cleanupRetiredMistakeCorrectionKeys(storage, outcome.retiredCorrectionKeys);
      return { returnedIds: outcome.returnedIds, skipped: outcome.skipped };
    },
  );
}
