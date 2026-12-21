import { randomUUID } from 'node:crypto';
import { listIn, listLite } from '@hongbi/db';
import type { Repositories } from '@hongbi/db';
import type { Batch, EntityInput } from '@hongbi/schema';
import { naturalQuestionCompare, pageKey, removeSubmissionPages } from '@hongbi/grading-core';
import { isBuiltinPromptId, isUnlocatedMissedResult } from '@hongbi/pi-grader';
import {
  allocateUniqueIds,
  batchPatch,
  calibrateQuestionInput,
  createBatch,
  createQuestionResult,
  createSubmission,
  draftStandardPatch,
  extractResultPositionWarning,
  id,
  linkPaperResult,
  mergeResultsInput,
  normalizeQuestionNo,
  promotePaperInput,
  publishPatch,
  recropAnswerSliceInput,
  regradeInput,
  resolveRecheckInput,
  resultPatch,
  retrySubmissionInput,
  solveAnchorInput,
  splitResultInput,
  STUDENT_STEPS_MAX_TOTAL_CHARS,
  z,
} from '@hongbi/schema';
import type {
  Assignment,
  CalibrationExample,
  ErrorTag,
  Mistake,
  PaperQuestion,
  QuestionResult,
  RetrySubmissionInput,
  Submission,
} from '@hongbi/schema';
import {
  buildAnswerSliceKey,
  buildAnswerSliceUrl,
  byOrder,
  cleanupOrphanedAutoDraftPaper,
  cleanupRetiredMistakeCorrectionKeys,
  cleanupRetiredMistakeFigureKeys,
  collectMistakeCorrectionImageKeys,
  cropAnswerRegionsSlice,
  findMistakeForResult,
  gradeSubmissionJob,
  hasFormalPaper,
  canRegrade,
  inconsistentStandard,
  isAutoDraftPaper,
  isSolveLeaseActive,
  matchingSlot,
  resolveMistakeSource,
  withHistoricalIds,
  linkPaper,
  nextUpdatedAt,
  now,
  promoteBatchPaper,
  recompute,
  shouldPersistAnswerSlice,
  syncMistake,
} from '@hongbi/worker';
import type { Actor, Context } from './context.js';
import {
  HttpError,
  LEGACY_UPLOAD_JSON_BODY_LIMIT,
  bad,
  contentDispositionAttachment,
  deny,
  exists,
  one,
  parseOptionalBody,
  prefix,
  requireState,
  sha256Json,
  stripEmbedding,
} from './context.js';
import { compareLockId } from './deletion-guards.js';
import {
  lockSubmissionResultsContext,
  prelockUsersAndMistakesForResultSync,
} from './grading-result-locks.js';
import { withLockOrderRetry } from './questions.js';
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
  expectedResultDigest: string;
  expectedMistakeId: string | null;
  expectedMistakeDigest: string | null;
  previousResult: QuestionResult;
  previousMistake: Mistake | null;
  previousStudentMistake?: Mistake | null;
  approxBytes: number;
  expiresAt: number;
}

const UNDO_TTL_MS = 15 * 60_000;
const UNDO_MAX_ENTRIES = 1000;
const UNDO_MAX_BYTES = 8 * 1024 * 1024;

function safeTruncateCodePoints(text: string, maxChars: number): string {
  const clean = text.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    '\uFFFD',
  );
  const cps = [...clean];
  return cps.length <= maxChars ? clean : cps.slice(0, maxChars).join('');
}

function resultVersionDigest(row: QuestionResult): string {
  // 覆盖完整可恢复行（含 paperQuestionId、题号、满分、题序等外键与结构字段），
  // 防止删除关联标准题后 Undo 将已失效的外键静默写回。
  return sha256Json(row);
}

function normalizeResultPages(
  anchorPage: number,
  rawPages: readonly number[],
  maxPageCount: number,
  anchorY: number | null,
): { page: number; pages: number[]; anchorY: number | null } {
  if (maxPageCount > 0 && rawPages.some((p) => p < 1 || p > maxPageCount)) {
    bad('页码超出原卷总页数');
  }
  const unique = [...new Set(rawPages)].sort((x, y) => x - y);
  if (unique.length > 40) {
    bad('跨页页码数量超出上限（40 页）');
  }
  if (unique.length === 0) {
    return { page: anchorPage, pages: [anchorPage], anchorY };
  }
  if (unique.includes(anchorPage)) {
    return { page: anchorPage, pages: unique, anchorY };
  }
  // 主锚点页变更时清空原页纵坐标，避免旧页 anchorY 漂移到新页
  return { page: unique[0], pages: unique, anchorY: null };
}
import { decodeValidatedUploads, removeFiles, saveUploads, streamEvents } from './assets.js';
import {
  jsonUploadFilesFingerprint,
  parseMultipartUpload,
  persistStagedUploads,
  stagedFilesFingerprint,
} from './multipart-upload.js';
import type { StagedUploadFile } from './multipart-upload.js';
import { exportBatch, exportBatchMistakeWorksheets, exportPdf } from './exports.js';
export function gradingRoutes(ctx: Context) {
  const { app, auth, teacher, own, workflow, enqueue, checkAiLimit, limitAi, limitUpload, recordAiUsage } = ctx,
    { db, events, storage } = workflow.deps;
  const undoSnapshots = new Map<string, UndoSnapshot>();
  let undoTotalBytes = 0;
  const retainedUndoFigureKeys = () => {
    const nowMs = Date.now();
    const keys = new Set<string>();
    for (const snap of undoSnapshots.values()) {
      if (snap.expiresAt > nowMs) {
        if (snap.previousMistake?.figureImageKey) keys.add(snap.previousMistake.figureImageKey);
        if (snap.previousStudentMistake?.figureImageKey) keys.add(snap.previousStudentMistake.figureImageKey);
      }
    }
    return keys;
  };
  const retainedUndoCorrectionKeys = () => {
    const nowMs = Date.now();
    const keys = new Set<string>();
    for (const snap of undoSnapshots.values()) {
      if (snap.expiresAt > nowMs) {
        for (const k of collectMistakeCorrectionImageKeys(snap.previousMistake)) keys.add(k);
        for (const k of collectMistakeCorrectionImageKeys(snap.previousStudentMistake)) keys.add(k);
      }
    }
    return keys;
  };
  const retainedUndoSliceKeys = () => {
    const nowMs = Date.now();
    const keys = new Set<string>();
    for (const snap of undoSnapshots.values()) {
      if (snap.expiresAt > nowMs && snap.previousResult.answerSliceKey) {
        keys.add(snap.previousResult.answerSliceKey);
      }
    }
    return keys;
  };
  type ReleasedSliceEntry = { key: string; resultId: string };
  const deleteUndoKey = (
    key: string,
  ): { figures: string[]; corrections: string[]; slices: ReleasedSliceEntry[] } => {
    const existing = undoSnapshots.get(key);
    if (!existing) return { figures: [], corrections: [], slices: [] };
    undoTotalBytes = Math.max(0, undoTotalBytes - existing.approxBytes);
    undoSnapshots.delete(key);
    const figures: string[] = [];
    if (existing.previousMistake?.figureImageKey) figures.push(existing.previousMistake.figureImageKey);
    if (existing.previousStudentMistake?.figureImageKey)
      figures.push(existing.previousStudentMistake.figureImageKey);
    const corrections = [
      ...collectMistakeCorrectionImageKeys(existing.previousMistake),
      ...collectMistakeCorrectionImageKeys(existing.previousStudentMistake),
    ];
    const slices: ReleasedSliceEntry[] = existing.previousResult.answerSliceKey
      ? [{ key: existing.previousResult.answerSliceKey, resultId: existing.resultId }]
      : [];
    return { figures, corrections, slices };
  };
  const invalidateUndoForResult = (
    resultId: string,
  ): { figures: string[]; corrections: string[]; slices: ReleasedSliceEntry[] } => {
    const figures: string[] = [];
    const corrections: string[] = [];
    const slices: ReleasedSliceEntry[] = [];
    for (const [k, v] of undoSnapshots) {
      if (v.resultId === resultId) {
        const rel = deleteUndoKey(k);
        figures.push(...rel.figures);
        corrections.push(...rel.corrections);
        slices.push(...rel.slices);
      }
    }
    return { figures, corrections, slices };
  };
  const saveUndoSnapshot = (
    snap: Omit<UndoSnapshot, 'approxBytes'>,
  ): { figures: string[]; corrections: string[]; slices: ReleasedSliceEntry[] } => {
    const nowMs = Date.now();
    const figures: string[] = [];
    const corrections: string[] = [];
    const slices: ReleasedSliceEntry[] = [];
    for (const [k, v] of undoSnapshots) {
      if (v.expiresAt <= nowMs || v.resultId === snap.resultId) {
        const rel = deleteUndoKey(k);
        figures.push(...rel.figures);
        corrections.push(...rel.corrections);
        slices.push(...rel.slices);
      }
    }
    const approxBytes =
      Buffer.byteLength(JSON.stringify(snap.previousResult), 'utf8') +
      (snap.previousMistake ? Buffer.byteLength(JSON.stringify(snap.previousMistake), 'utf8') : 0) +
      (snap.previousStudentMistake ? Buffer.byteLength(JSON.stringify(snap.previousStudentMistake), 'utf8') : 0) +
      512;
    if (approxBytes > UNDO_MAX_BYTES) return { figures, corrections, slices };
    while (undoSnapshots.size >= UNDO_MAX_ENTRIES || undoTotalBytes + approxBytes > UNDO_MAX_BYTES) {
      const oldest = undoSnapshots.keys().next().value;
      if (!oldest) break;
      const rel = deleteUndoKey(oldest);
      figures.push(...rel.figures);
      corrections.push(...rel.corrections);
      slices.push(...rel.slices);
    }
    undoSnapshots.set(snap.token, { ...snap, approxBytes });
    undoTotalBytes += approxBytes;
    return { figures, corrections, slices };
  };
  const cleanupRetiredSlices = async (
    entries: Iterable<{ key: string | null | undefined; resultId: string }>,
  ) => {
    const retained = retainedUndoSliceKeys();
    const byKey = new Map<string, Set<string>>();
    for (const entry of entries) {
      if (!entry.key || retained.has(entry.key)) continue;
      let set = byKey.get(entry.key);
      if (!set) {
        set = new Set();
        byKey.set(entry.key, set);
      }
      set.add(entry.resultId);
    }
    for (const [key, rids] of byKey) {
      let stillLive = false;
      for (const rid of rids) {
        const liveQr = await db.get('questionResults', rid);
        if (liveQr?.answerSliceKey === key) {
          stillLive = true;
          break;
        }
      }
      if (!stillLive) {
        await storage.delete(key).catch(() => {});
      }
    }
  };
  const cleanupMistakeFigures = (candidateKeys: Iterable<string | null | undefined>) =>
    cleanupRetiredMistakeFigureKeys(db, storage, candidateKeys, retainedUndoFigureKeys());
  const cleanupMistakeCorrections = async (
    candidateKeys: Iterable<string | null | undefined>,
    ownerIds: readonly string[] = [],
  ) => {
    const unique = [...new Set([...candidateKeys].filter((k): k is string => Boolean(k)))];
    if (!unique.length) return;
    const retained = new Set(retainedUndoCorrectionKeys());
    if (ownerIds.length > 0) {
      const liveMistakes = await listIn(db, 'mistakes', 'ownerId', ownerIds, undefined, { lite: true });
      for (const m of liveMistakes) {
        for (const k of collectMistakeCorrectionImageKeys(m)) retained.add(k);
      }
    }
    await cleanupRetiredMistakeCorrectionKeys(storage, unique, retained);
  };
  ctx.invalidateUndoForResults = async (resultIds, ownerIds = []) => {
    const figures: string[] = [];
    const corrections: string[] = [];
    const slices: ReleasedSliceEntry[] = [];
    const owners = new Set(ownerIds.filter(Boolean));
    for (const rid of resultIds) {
      for (const snap of undoSnapshots.values()) {
        if (snap.resultId === rid) {
          if (snap.previousMistake?.ownerId) owners.add(snap.previousMistake.ownerId);
          if (snap.previousStudentMistake?.ownerId) owners.add(snap.previousStudentMistake.ownerId);
        }
      }
      const rel = invalidateUndoForResult(rid);
      figures.push(...rel.figures);
      corrections.push(...rel.corrections);
      slices.push(...rel.slices);
    }
    await cleanupMistakeFigures(figures);
    await cleanupMistakeCorrections(corrections, [...owners]);
    await cleanupRetiredSlices(slices);
  };
  async function maskAutoDraftBatch<T extends { paperId: string | null }>(batchObj: T): Promise<T> {
    if (!batchObj.paperId) return batchObj;
    const p = await db.get('papers', batchObj.paperId);
    if (isAutoDraftPaper(p)) {
      return { ...batchObj, paperId: null };
    }
    return batchObj;
  }
  async function readBatch(a: Actor, id: string) {
    const b = exists(await db.get('batches', id));
    own(a, b.ownerId);
    return b;
  }
  async function readSub(a: Actor, id: string) {
    const sub = exists(await db.get('submissions', id));
    return { sub, b: await readBatch(a, sub.batchId) };
  }
  app.get(prefix + '/batches/summary', async (req) => {
    const a = await teacher(req);
    return db.batchFeedSummaries(a.role === 'admin' ? undefined : a.id);
  });
  app.get(prefix + '/batches', async (req) => {
    const a = await teacher(req);
    const summaries = await db.batchSummaries(a.role === 'admin' ? undefined : a.id);
    const paperIds = [
      ...new Set(summaries.map((s) => s.paperId).filter((pid): pid is string => Boolean(pid))),
    ];
    if (paperIds.length === 0) return summaries;
    const papers = await listIn(db, 'papers', 'id', paperIds);
    const autoDraftPaperIds = new Set(papers.filter((p) => isAutoDraftPaper(p)).map((p) => p.id));
    if (autoDraftPaperIds.size === 0) return summaries;
    return summaries.map((s) =>
      s.paperId && autoDraftPaperIds.has(s.paperId) ? { ...s, paperId: null } : s,
    );
  });
  const createBatchMetaSchema = createBatch.omit({ referenceFiles: true });
  app.post(prefix + '/batches', { bodyLimit: LEGACY_UPLOAD_JSON_BODY_LIMIT }, async (req, reply) => {
    const a = await teacher(req),
      bid = randomUUID();
    let meta: z.output<typeof createBatchMetaSchema>;
    let requestFingerprint: string | null;
    let uploadLimitConsumed = false;
    let cleanupStaged: (() => Promise<void>) | undefined;
    let persistRefFiles: () => Promise<Batch['referenceFiles']>;

    if (req.isMultipart()) {
      limitUpload(a.id);
      uploadLimitConsumed = true;
      const staged = await parseMultipartUpload(req, {
        metaSchema: createBatchMetaSchema,
        fileFields: { referenceFiles: { min: 0, max: 40 } },
        maxTotalFiles: 40,
      });
      cleanupStaged = staged.cleanup;
      meta = staged.meta;
      const stagedRefs = staged.filesByField.referenceFiles;
      requestFingerprint = meta.requestId
        ? sha256Json({ ...meta, referenceFiles: stagedFilesFingerprint(stagedRefs) })
        : null;
      persistRefFiles = () =>
        stagedRefs.length > 0
          ? persistStagedUploads(storage, stagedRefs, 'originals/batch/' + bid)
          : Promise.resolve([]);
    } else {
      const body = createBatch.parse(req.body);
      const { referenceFiles, ...rest } = body;
      meta = rest;
      requestFingerprint = body.requestId
        ? sha256Json({ ...meta, referenceFiles: jsonUploadFilesFingerprint(referenceFiles) })
        : null;
      persistRefFiles = () => saveUploads(storage, referenceFiles, 'originals/batch/' + bid);
    }

    try {
      const { classId, paperId, providerId, promptTemplateId, highRes, solveBeforeGrade, recheckMode, requestId } =
        meta;
      const findPrevious = async (tx: Repositories) => {
        const previous = requestId ? (await tx.list('batches', { ownerId: a.id, requestId }))[0] : undefined;
        if (previous) requireState(previous.requestFingerprint === requestFingerprint, '此次提交内容已变更，请重新发起任务');
        return previous;
      };
      const previous = await findPrevious(db);
      if (previous) {
        await cleanupStaged?.();
        return reply.code(200).send(previous);
      }
      if (!uploadLimitConsumed) limitUpload(a.id);
      const persistCreatedBatch = async (tx: Repositories, value: EntityInput<'batches'>): Promise<Batch> => {
        await tx.lock('users', a.id);
        return (
          (await findPrevious(tx)) ??
          tx.put('batches', {
            ...value,
            requestId: requestId ?? null,
            requestFingerprint,
          })
        );
      };
      if (classId && exists(await db.get('classes', classId)).ownerId !== a.id) deny();
      if (paperId && exists(await db.get('papers', paperId)).ownerId !== a.id) deny();
      if (providerId && !(await workflow.deps.resolveModel(a.id, providerId))) bad('不可用的模型接口');
      if (promptTemplateId !== undefined && promptTemplateId !== null) {
        await validatePromptTemplateId(db, a.id, 'grade', promptTemplateId);
      }
      const files = await persistRefFiles();
      await cleanupStaged?.();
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
              const liveUser = await tx.get('users', a.id);
              const resolvedHighRes =
                highRes !== undefined
                  ? highRes
                  : (liveUser?.prefs.defaultHighRes ?? a.prefs.defaultHighRes ?? false);
              const resolvedSolveBeforeGrade =
                solveBeforeGrade !== undefined
                  ? solveBeforeGrade
                  : (liveUser?.prefs.defaultSolveBeforeGrade ?? a.prefs.defaultSolveBeforeGrade ?? false);
              const resolvedRecheckMode =
                recheckMode !== undefined
                  ? recheckMode
                  : (liveUser?.prefs.defaultRecheckMode ?? a.prefs.defaultRecheckMode ?? 'off');
              return persistCreatedBatch(tx, {
                ...meta,
                id: bid,
                ownerId: a.id,
                promptTemplateId,
                highRes: resolvedHighRes,
                solveBeforeGrade: resolvedSolveBeforeGrade,
                recheckMode: resolvedRecheckMode,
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
                const resolvedSolveBeforeGrade =
                  solveBeforeGrade !== undefined
                    ? solveBeforeGrade
                    : (liveUser?.prefs.defaultSolveBeforeGrade ?? a.prefs.defaultSolveBeforeGrade ?? false);
                const resolvedRecheckMode =
                  recheckMode !== undefined
                    ? recheckMode
                    : (liveUser?.prefs.defaultRecheckMode ?? a.prefs.defaultRecheckMode ?? 'off');
                return persistCreatedBatch(tx, {
                  ...meta,
                  id: bid,
                  ownerId: a.id,
                  promptTemplateId: resolvedPromptTemplateId,
                  highRes: resolvedHighRes,
                  solveBeforeGrade: resolvedSolveBeforeGrade,
                  recheckMode: resolvedRecheckMode,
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
      if (b.id !== bid) await removeFiles(storage, files);
      return reply.code(b.id === bid ? 201 : 200).send(b);
    } finally {
      await cleanupStaged?.();
    }
  });
  app.patch(prefix + '/batches/:id', { schema: { params: one, body: batchPatch } }, async (req) => {
    const a = await teacher(req);
    const b = await readBatch(a, req.params.id);
    if (req.body.providerId && !(await workflow.deps.resolveModel(b.ownerId, req.body.providerId))) {
      bad('不可用的模型接口');
    }
    const updated = await db.transaction(async (tx) => {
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
        ...(req.body.title !== undefined ? { title: req.body.title } : {}),
        ...(req.body.providerId !== undefined ? { providerId: req.body.providerId } : {}),
        ...(req.body.promptTemplateId !== undefined
          ? { promptTemplateId: req.body.promptTemplateId }
          : {}),
        ...(req.body.highRes !== undefined ? { highRes: req.body.highRes } : {}),
        ...(req.body.solveBeforeGrade !== undefined
          ? { solveBeforeGrade: req.body.solveBeforeGrade }
          : {}),
        ...(req.body.recheckMode !== undefined ? { recheckMode: req.body.recheckMode } : {}),
        ...(req.body.instructions !== undefined ? { instructions: req.body.instructions } : {}),
      });
    });
    return maskAutoDraftBatch(updated);
  });
  app.get(prefix + '/batches/:id', { schema: { params: one } }, async (req) => {
    const b = await readBatch(await teacher(req), req.params.id),
      p = b.paperId ? await db.get('papers', b.paperId) : null;
    const hideAutoDraft = isAutoDraftPaper(p);
    return {
      ...b,
      paperId: hideAutoDraft ? null : b.paperId,
      paper:
        p && !hideAutoDraft
          ? { id: p.id, title: p.title, subject: p.subject, status: p.status, sourceKind: p.sourceKind }
          : null,
      submissions: await db.list('submissions', { batchId: b.id }),
    };
  });
  async function cleanup(s: Submission) {
    await removeFiles(storage, s.sourceFiles).catch(() => {});
    if (s.exportKey) await storage.delete(s.exportKey).catch(() => {});
    if (s.exportDetailedKey) await storage.delete(s.exportDetailedKey).catch(() => {});
    await removeSubmissionPages(storage, s).catch(() => {});
  }
  const deleteExportKeys = async (...keys: Array<string | null | undefined>) => {
    for (const k of keys) {
      if (k) await storage.delete(k).catch(() => {});
    }
  };
  async function syncReturnedStudentMistake(
    tx: Repositories,
    batchId: string,
    sub: Submission,
    row: QuestionResult,
    pq: PaperQuestion | undefined,
    retiredFigureKeys: string[],
    retiredCorrectionKeys: string[],
  ) {
    if (!sub.studentId) return;
    const linkedAs = (await tx.list('assignmentSubmissions', { submissionId: sub.id }))[0];
    if (!linkedAs || linkedAs.state !== 'returned' || linkedAs.studentId !== sub.studentId) return;
    const liveBatch = await tx.get('batches', batchId);
    if (!liveBatch) return;
    const boundPaper = liveBatch.paperId ? await tx.get('papers', liveBatch.paperId) : undefined;
    const batchHasFormalPaper = Boolean(liveBatch.paperId && !isAutoDraftPaper(boundPaper));
    const slotId = row.paperQuestionId ?? row.paperItemId;
    const isDraftPq = pq
      ? !batchHasFormalPaper && (!row.questionId || pq.questionId === row.questionId)
      : !slotId && !row.questionId;
    const teacherMistake =
      isDraftPq && !pq?.figureImageKey && !pq?.figureSvg
        ? await findMistakeForResult(tx, liveBatch.ownerId, row)
        : undefined;
    const synced = await syncMistake(
      tx,
      sub.studentId,
      row,
      pq,
      retiredFigureKeys,
      retiredCorrectionKeys,
      undefined,
      teacherMistake?.figureImageKey ?? undefined,
      !liveBatch.published || !liveBatch.showAnswers,
    );
    if (!synced) return;
    const canUseDraft = isDraftPq && (!synced.questionId || pq?.questionId === synced.questionId);
    const dq =
      canUseDraft && liveBatch.draftStandard?.status === 'ready'
        ? liveBatch.draftStandard.questions.find(
            (item) => normalizeQuestionNo(item.no) === normalizeQuestionNo(row.questionNo),
          )
        : undefined;
    const nextStem = canUseDraft ? dq?.stemLatex?.trim() || synced.stemLatex : synced.stemLatex;
    const nextAnalysis =
      liveBatch.published && liveBatch.showAnswers
        ? canUseDraft
          ? synced.analysisLatex || dq?.analysisLatex || ''
          : synced.analysisLatex
        : '';
    const nextFigureSvg = canUseDraft ? (synced.figureSvg ?? teacherMistake?.figureSvg ?? null) : synced.figureSvg;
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
        updatedAt: now(),
      });
    }
  }
  async function restoreMistakeSource(tx: Repositories, previous: Mistake, restored: QuestionResult) {
    const result = previous.questionResultId && previous.questionResultId !== restored.id
      ? await tx.get('questionResults', previous.questionResultId)
      : restored;
    if (!result) return previous;
    const source = await resolveMistakeSource(tx, result, undefined, previous);
    const row = source.previous ?? previous;
    const sub = await tx.get('submissions', result.submissionId);
    const batch = sub ? await tx.get('batches', sub.batchId) : undefined;
    const visible = row.ownerId === batch?.ownerId || (batch?.published && batch.showAnswers);
    return { ...row, paperQuestionId: source.paperQuestionId, analysisLatex: visible ? row.analysisLatex : '' };
  }
  async function removeStudentMistakesForResult(
    tx: Repositories,
    sub: Submission,
    batchOwnerId: string,
    result: QuestionResult,
    retiredFigureKeys: string[],
    retiredCorrectionKeys: string[],
  ) {
    if (!sub.studentId || sub.studentId === batchOwnerId) return;
    await syncMistake(
      tx,
      sub.studentId,
      { ...result, verdict: 'correct' },
      undefined,
      retiredFigureKeys,
      retiredCorrectionKeys,
    );
  }
  app.delete(prefix + '/batches/:id', { schema: { params: one } }, async (req, reply) => {
    const a = await teacher(req);
    const b = await readBatch(a, req.params.id);
    // 在单一事务中按全局锁序锁批次、试卷、题目、作业及全部答卷，拿到最终 exportKey / exportDetailedKey 后再删除，防止并发竞态与遗留孤儿文件
    const deleted = await db.transaction(async (tx) => {
      // 全局锁序：batches -> papers -> questions(asc) -> assignments(asc) -> submissions(asc)
      const liveBatch = exists(await tx.lock('batches', b.id));
      own(a, liveBatch.ownerId);
      const oldAutoDraftId = liveBatch.paperId;
      let shouldCleanupAutoDraft = false;
      if (oldAutoDraftId) {
        const oldPaper = await tx.lock('papers', oldAutoDraftId);
        if (isAutoDraftPaper(oldPaper)) {
          shouldCleanupAutoDraft = true;
          const oldItems = await tx.list('paperItems', { paperId: oldAutoDraftId });
          const oldPqs = await tx.list('paperQuestions', { paperId: oldAutoDraftId });
          const qids = [
            ...new Set([
              ...oldItems.map((it) => it.questionId),
              ...oldPqs.map((pq) => pq.questionId),
            ].filter((qid): qid is string => Boolean(qid))),
          ].sort(compareLockId);
          for (const qid of qids) {
            await tx.lock('questions', qid);
          }
        }
      }
      const rawAssignments = (await tx.list('assignments', { batchId: liveBatch.id })).sort((x, y) =>
        compareLockId(x.id, y.id),
      );
      const lockedAssignments: Assignment[] = [];
      for (const asgn of rawAssignments) {
        const liveAsgn = await tx.lock('assignments', asgn.id);
        if (liveAsgn) lockedAssignments.push(liveAsgn);
      }
      const rawSubs = (await tx.list('submissions', { batchId: liveBatch.id })).sort((x, y) =>
        compareLockId(x.id, y.id),
      );
      const lockedSubs: Submission[] = [];
      for (const s of rawSubs) {
        const liveSub = await tx.lock('submissions', s.id);
        if (liveSub) lockedSubs.push(liveSub);
      }
      requireState(!isSolveLeaseActive(liveBatch.draftStandard), '正在生成批次草稿标准，请等待完成后再删除');
      requireState(
        !lockedAssignments.some((asgn) => asgn.status === 'open'),
        '该批次关联的在线作业正在收卷中，请先关闭作业后再删除',
      );
      requireState(
        !lockedSubs.some((s) => s.status === 'grading' || s.status === 'queued'),
        '该批次仍有排队或正在批改的答卷，请等待批改完成后再删除',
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
      const subById = new Map(lockedSubs.map((s) => [s.id, s]));
      const extraFiles: Submission['sourceFiles'] = [];
      for (const asgn of lockedAssignments) {
        extraFiles.push(...asgn.attachments);
        for (const as of await tx.list('assignmentSubmissions', { assignmentId: asgn.id })) {
          requireState(
            as.state !== 'submitted',
            '该批次关联的在线作业仍有待批改的学生提交，请先处理后再删除',
          );
          const linkedSub = as.submissionId ? subById.get(as.submissionId) : undefined;
          requireState(
            !(as.state === 'grading' && (!linkedSub || linkedSub.status === 'queued' || linkedSub.status === 'grading')),
            '该批次关联的在线作业仍有正在批改的答卷，请等待批改完成后再删除',
          );
          extraFiles.push(...as.files);
        }
      }
      await tx.remove('batches', liveBatch.id);
      const retiredFigureKeys: string[] = [];
      if (shouldCleanupAutoDraft && oldAutoDraftId) {
        await cleanupOrphanedAutoDraftPaper(tx, oldAutoDraftId, liveBatch.id, now(), retiredFigureKeys);
      }
      const resultIds = allBatchResults.map((r) => r.id);
      return { batch: liveBatch, subs: lockedSubs, extraFiles, sliceKeys, retiredFigureKeys, resultIds };
    });
    if (deleted.resultIds.length) {
      await ctx.invalidateUndoForResults?.(deleted.resultIds, [deleted.batch.ownerId]);
    }
    await removeFiles(storage, deleted.batch.referenceFiles).catch(() => {});
    const subSourceKeys = new Set(deleted.subs.flatMap((s) => s.sourceFiles.map((f) => f.key)));
    const uniqueExtraFiles = deleted.extraFiles.filter(
      (f, idx, arr) => !subSourceKeys.has(f.key) && arr.findIndex((x) => x.key === f.key) === idx,
    );
    if (uniqueExtraFiles.length) await removeFiles(storage, uniqueExtraFiles).catch(() => {});
    if (deleted.sliceKeys.length) {
      await Promise.allSettled(deleted.sliceKeys.map((k) => storage.delete(k)));
    }
    for (const s of deleted.subs) await cleanup(s);
    if (deleted.retiredFigureKeys.length) {
      await cleanupMistakeFigures(deleted.retiredFigureKeys);
    }
    return reply.code(204).send();
  });
  app.patch(prefix + '/batches/:id/publish', { schema: { params: one, body: publishPatch } }, async (req) => {
    const b = await readBatch(await teacher(req), req.params.id);
    const updated = await db.transaction(async (tx) =>
      tx.put('batches', { ...exists(await tx.lock('batches', b.id)), ...req.body }),
    );
    return maskAutoDraftBatch(updated);
  });
  app.post(
    prefix + '/batches/:id/link-paper',
    { schema: { params: one, body: z.object({ paperId: id }), response: { 200: linkPaperResult } } },
    async (req) => {
      const a = await teacher(req),
        b = await readBatch(a, req.params.id),
        p = exists(await db.get('papers', req.body.paperId));
      if (b.ownerId !== p.ownerId) deny();
      return linkPaper(db, b, p.id, storage);
    },
  );
  const createSubmissionMetaSchema = createSubmission.omit({ files: true });
  app.post(
    prefix + '/batches/:id/submissions',
    { bodyLimit: LEGACY_UPLOAD_JSON_BODY_LIMIT, schema: { params: one } },
    async (req, reply) => {
      const a = await teacher(req),
        b = await readBatch(a, req.params.id),
        sid = randomUUID();
      let label: string;
      let studentId: string | null;
      let requestId: string | undefined;
      let requestFingerprint: string | null;
      let fileCount: number;
      let uploadLimitConsumed = false;
      let cleanupStaged: (() => Promise<void>) | undefined;
      let persistSubFiles: () => Promise<Submission['sourceFiles']>;

      if (req.isMultipart()) {
        limitUpload(a.id);
        uploadLimitConsumed = true;
        const staged = await parseMultipartUpload(req, {
          metaSchema: createSubmissionMetaSchema,
          fileFields: { files: { min: 1, max: 40 } },
          maxTotalFiles: 40,
        });
        cleanupStaged = staged.cleanup;
        ({ label, studentId, requestId } = staged.meta);
        const stagedFiles = staged.filesByField.files;
        fileCount = stagedFiles.length;
        requestFingerprint = requestId
          ? sha256Json({ ...staged.meta, files: stagedFilesFingerprint(stagedFiles) })
          : null;
        persistSubFiles = () => persistStagedUploads(storage, stagedFiles, 'originals/submission/' + sid);
      } else {
        const body = createSubmission.parse(req.body);
        const { files: rawFiles, ...metaRest } = body;
        ({ label, studentId, requestId } = body);
        fileCount = rawFiles.length;
        requestFingerprint = requestId
          ? sha256Json({ ...metaRest, files: jsonUploadFilesFingerprint(rawFiles) })
          : null;
        persistSubFiles = () => saveUploads(storage, rawFiles, 'originals/submission/' + sid);
      }

      try {
        const findPrevious = async (tx: Repositories) => {
          const previous = requestId ? (await tx.list('submissions', { batchId: b.id, requestId }))[0] : undefined;
          if (previous)
            requireState(previous.requestFingerprint === requestFingerprint, '此次提交内容已变更，请重新发起上传');
          return previous;
        };
        const replayExisting = async (existing: Submission) => {
          if (existing.status === 'queued') {
            await enqueue(gradeSubmissionJob(existing));
            return exists(await db.get('submissions', existing.id));
          }
          if (
            existing.status === 'failed' &&
            existing.pageCount === 0 &&
            !(await db.list('questionResults', { submissionId: existing.id })).length
          ) {
            const requeued = await queueSub(existing.id, true);
            return requeued ?? exists(await db.get('submissions', existing.id));
          }
          return existing;
        };
        const previous = await findPrevious(db);
        if (previous) {
          await cleanupStaged?.();
          return reply.code(200).send(await replayExisting(previous));
        }
        if (!uploadLimitConsumed) limitUpload(a.id);
        if (
          studentId &&
          (!b.classId ||
            !(await db.list('memberships', { classId: b.classId, studentId })).length ||
            exists(await db.get('users', studentId)).role !== 'student')
        )
          deny();
        const preLinkedAsgn = studentId ? (await db.list('assignments', { batchId: b.id }))[0] : undefined;
        if (preLinkedAsgn && studentId) {
          requireState(fileCount <= 20, '在线作业单份答卷最多上传 20 个文件');
          const preExistingAs = (
            await db.list('assignmentSubmissions', { assignmentId: preLinkedAsgn.id, studentId })
          )[0];
          if (
            preExistingAs &&
            (Boolean(preExistingAs.submissionId) || (preExistingAs.state as string) !== 'not_submitted')
          ) {
            requireState(false, '该学生已提交在线作业，请直接在作业名册中送批或查看');
          }
        }
        const files = await persistSubFiles(),
          at = now();
        await cleanupStaged?.();
        const s = await db
          .transaction(async (tx) => {
            exists(await tx.lock('batches', b.id));
            const prev = await findPrevious(tx);
            if (prev) return prev;
            const linkedAsgn = (await tx.list('assignments', { batchId: b.id }))[0];
            if (linkedAsgn && studentId) {
              await tx.lock('assignments', linkedAsgn.id);
              requireState(files.length <= 20, '在线作业单份答卷最多上传 20 个文件');
              const existingAs = (
                await tx.list('assignmentSubmissions', { assignmentId: linkedAsgn.id, studentId })
              )[0];
              if (
                existingAs &&
                (Boolean(existingAs.submissionId) || (existingAs.state as string) !== 'not_submitted')
              ) {
                requireState(false, '该学生已提交在线作业，请直接在作业名册中送批或查看');
              }
            }
            const createdSub = await tx.put('submissions', {
              id: sid,
              batchId: b.id,
              label,
              studentId,
              requestId: requestId ?? null,
              requestFingerprint,
              sourceFiles: files,
              createdAt: at,
              updatedAt: at,
            });
            if (linkedAsgn && studentId) {
              await tx.put('assignmentSubmissions', {
                id: randomUUID(),
                assignmentId: linkedAsgn.id,
                studentId,
                submissionId: sid,
                files,
                note: '教师代传纸质答卷',
                state: 'grading',
                revision: 1,
                teacherNote: '',
                submittedAt: at,
                returnedAt: null,
                updatedAt: at,
              });
            }
            return createdSub;
          })
          .catch(async (e) => {
            await removeFiles(storage, files);
            throw e;
          });
        if (s.id !== sid) {
          await removeFiles(storage, files);
          return reply.code(200).send(await replayExisting(s));
        }
        await workflow.subEvent(s);
        if (s.status === 'queued') await enqueue(gradeSubmissionJob(s));
        return reply.code(201).send(s);
      } finally {
        await cleanupStaged?.();
      }
    },
  );
  async function queueSub(
    id: string,
    failedOnly: boolean,
    changes?: RetrySubmissionInput,
    stagedFiles?: readonly StagedUploadFile[],
  ) {
    const sourceFiles =
      stagedFiles && stagedFiles.length > 0
        ? await persistStagedUploads(storage, stagedFiles, 'originals/submission/' + id)
        : changes?.files
          ? await saveUploads(storage, changes.files, 'originals/submission/' + id)
          : undefined;
    const next = await db
      .transaction(async (tx) => {
        const s = exists(await tx.lock('submissions', id));
        if (failedOnly && s.status !== 'failed') return;
        requireState(['done', 'failed'].includes(s.status), '答卷正在处理中');
        if (sourceFiles || changes?.label !== undefined) {
          requireState(s.status === 'failed', '只能修改提交失败的答卷');
        }
        if (sourceFiles) {
          requireState(
            s.pageCount === 0 && !(await tx.list('questionResults', { submissionId: id })).length,
            '原答卷已生成批改数据，请另建任务以使用调整后的文件',
          );
        }
        requireState(
          !(await tx.list('questionResults', { submissionId: id, status: 'regrading' })).length,
          '请等待单题重批完成',
        );
        const submission = await tx.put('submissions', {
          ...s,
          ...(sourceFiles ? { sourceFiles, sourceRevision: changes?.sourceRevision ?? randomUUID() } : {}),
          ...(changes?.label !== undefined ? { label: changes.label } : {}),
          status: 'queued',
          gradingRunId: randomUUID(),
          processingToken: null,
          exportKey: null,
          exportDetailedKey: null,
          error: null,
          progressText: '',
          updatedAt: now(),
        });
        return {
          submission,
          oldSourceFiles: sourceFiles ? s.sourceFiles : [],
          oldExportKey: s.exportKey,
          oldExportDetailedKey: s.exportDetailedKey,
        };
      })
      .catch(async (error) => {
        if (sourceFiles) await removeFiles(storage, sourceFiles);
        throw error;
      });
    if (next) {
      try {
        await workflow.subEvent(next.submission);
        await enqueue(gradeSubmissionJob(next.submission));
      } finally {
        await deleteExportKeys(next.oldExportKey, next.oldExportDetailedKey);
        await removeFiles(storage, next.oldSourceFiles).catch(() => {});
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
    const b = await readBatch(await teacher(req), req.params.id);
    const paperQuestions = b.paperId ? await listLite(db, 'paperQuestions', { paperId: b.paperId }) : [];
    const paperQuestionById = new Map(paperQuestions.map((q) => [q.id, q]));
    const draftQuestionByNo = new Map(
      (b.draftStandard?.questions ?? []).map((q) => [normalizeQuestionNo(q.no), q]),
    );
    type BatchStatRow = {
      questionNo: string;
      slotId: string | null;
      questionId: string | null;
      count: number;
      scored: number;
      sum: number;
      maxSum: number;
      wrong: number;
      wrongCount: number;
      firstWrongExcerpt: string;
      errorTagCounts: Partial<Record<ErrorTag, number>>;
      stepBuckets: Map<string, { step: string; scoreSum: number; maxScoreSum: number; count: number }>;
      overriddenCount: number;
      overriddenTargetCount: number;
      calibratableCount: number;
      samples: Array<{
        resultId: string;
        submissionId: string;
        label: string;
        score: number | null;
        maxScore: number;
        verdict: string;
        status: string;
        teacherOverridden: boolean;
        updatedAt: string;
        studentAnswerLatex: string;
        comment: string;
        page: number;
        anchorY: number | null;
        errorTag: ErrorTag | null;
        studentSteps: QuestionResult['studentSteps'];
        stepScores: QuestionResult['stepScores'];
        selectedOption: QuestionResult['selectedOption'];
        partResults: QuestionResult['partResults'];
        answerRegions: QuestionResult['answerRegions'];
        answerSliceUrl: string | null;
      }>;
    };
    const rows = new Map<string, BatchStatRow>();
    const submissions = await db.list('submissions', { batchId: b.id, status: 'done' });
    const submissionIds = submissions.map((submission) => submission.id);
    const allResults = await withHistoricalIds(
      db,
      await listIn(db, 'questionResults', 'submissionId', submissionIds),
    );
    const resultsBySubmission = new Map<string, QuestionResult[]>();
    for (const result of allResults) {
      const group = resultsBySubmission.get(result.submissionId) ?? [];
      group.push(result);
      resultsBySubmission.set(result.submissionId, group);
    }
    for (const s of submissions)
      for (const r of resultsBySubmission.get(s.id) ?? []) {
        const slotId = r.paperQuestionId ?? r.paperItemId ?? null;
        const effectiveQuestionId =
          r.questionId ?? (slotId ? paperQuestionById.get(slotId)?.questionId : undefined) ?? null;
        const key = JSON.stringify([slotId ?? normalizeQuestionNo(r.questionNo), effectiveQuestionId]);
        const v: BatchStatRow = rows.get(key) ?? {
          questionNo: r.questionNo,
          slotId,
          questionId: effectiveQuestionId,
          count: 0,
          scored: 0,
          sum: 0,
          maxSum: 0,
          wrong: 0,
          wrongCount: 0,
          firstWrongExcerpt: '',
          errorTagCounts: {},
          stepBuckets: new Map(),
          overriddenCount: 0,
          overriddenTargetCount: 0,
          calibratableCount: 0,
          samples: [],
        };
        v.count++;
        v.maxSum += r.maxScore;
        if (!v.firstWrongExcerpt && r.wrongExcerptLatex?.trim()) {
          v.firstWrongExcerpt = r.wrongExcerptLatex.trim();
        }
        if (r.teacherOverridden) {
          if (r.status === 'ok' && r.score !== null) {
            v.overriddenCount++;
          }
          if (r.status !== 'regrading') {
            v.overriddenTargetCount++;
          }
        } else if (r.status !== 'regrading') {
          v.calibratableCount++;
        }
        if (r.score !== null) {
          v.sum += r.score;
          v.scored++;
          if (!r.stepScoresOverridden) {
            for (const st of r.stepScores) {
              const stepKey = st.stepId ? `id:${st.stepId}` : `step:${st.step.trim()}`;
              const bucket = v.stepBuckets.get(stepKey) ?? {
                step: st.step,
                scoreSum: 0,
                maxScoreSum: 0,
                count: 0,
              };
              bucket.scoreSum += st.score;
              bucket.maxScoreSum += st.maxScore;
              bucket.count++;
              v.stepBuckets.set(stepKey, bucket);
            }
          }
        }
        if (r.errorTag) {
          v.errorTagCounts[r.errorTag] = (v.errorTagCounts[r.errorTag] ?? 0) + 1;
        }
        v.wrong += Number(['wrong', 'partial', 'blank'].includes(r.verdict));
        v.wrongCount += Number(r.verdict !== 'correct');
        v.samples.push({
          resultId: r.id,
          submissionId: s.id,
          label: s.label,
          score: r.score,
          maxScore: r.maxScore,
          verdict: r.verdict,
          status: r.status,
          teacherOverridden: r.teacherOverridden,
          updatedAt: r.updatedAt,
          studentAnswerLatex: r.studentAnswerLatex,
          comment: r.comment,
          page: r.page,
          anchorY: r.anchorY,
          errorTag: r.errorTag,
          studentSteps: r.studentSteps,
          stepScores: r.stepScores,
          selectedOption: r.selectedOption ?? null,
          partResults: r.partResults ?? [],
          answerRegions: r.answerRegions ?? [],
          answerSliceUrl: buildAnswerSliceUrl(r),
        });
        rows.set(key, v);
      }
    const missingIds = [...rows.values()].flatMap((v) =>
      v.questionId && (!v.slotId || paperQuestionById.get(v.slotId)?.questionId !== v.questionId)
        ? [v.questionId] : []);
    const originals = await listIn(db, 'questions', 'id', missingIds, { ownerId: b.ownerId }, { lite: true });
    const originalById = new Map(originals.map((q) => [q.id, q]));
    return [...rows.values()]
      .sort((a, b) => naturalQuestionCompare(a.questionNo, b.questionNo))
      .map((v) => {
        const normNo = normalizeQuestionNo(v.questionNo);
        const slot = v.slotId ? paperQuestionById.get(v.slotId) : undefined;
        const matched = matchingSlot(v.questionId, slot);
        const pq = matched ?? (v.questionId ? originalById.get(v.questionId) : undefined);
        const dq = !pq && !v.questionId && !v.slotId ? draftQuestionByNo.get(normNo) : null;
        const stemLatex = pq?.stemLatex?.trim() || v.firstWrongExcerpt || dq?.stemLatex?.trim() || '';
        const referenceAnswerLatex = pq?.answerLatex?.trim() || dq?.answerLatex?.trim() || '';
        return {
          questionNo: v.questionNo,
          paperQuestionId: matched?.id ?? null,
          count: v.count,
          wrongCount: v.wrongCount,
          averageScore: v.scored ? v.sum / v.scored : null,
          maxScore: v.count ? v.maxSum / v.count : null,
          errorRate: v.wrong / v.count,
          errorTagCounts: v.errorTagCounts,
          overriddenCount: v.overriddenCount,
          overriddenTargetCount: v.overriddenTargetCount,
          calibratableCount: v.calibratableCount,
          stemLatex,
          referenceAnswerLatex,
          figureSvg: pq?.figureSvg ?? null,
          stepStats: [...v.stepBuckets.values()].map((st) => ({
            step: st.step,
            avgScore: Number((st.scoreSum / st.count).toFixed(2)),
            maxScore: Number((st.maxScoreSum / st.count).toFixed(2)),
            lossRate:
              st.maxScoreSum > 0
                ? Number(Math.max(0, Math.min(1, 1 - st.scoreSum / st.maxScoreSum)).toFixed(3))
                : 0,
            count: st.count,
          })),
          samples: v.samples
            .sort((a, b) => {
              const aAnchor = a.teacherOverridden && a.status === 'ok' && a.score !== null ? 0 : 1;
              const bAnchor = b.teacherOverridden && b.status === 'ok' && b.score !== null ? 0 : 1;
              if (aAnchor !== bAnchor) return aAnchor - bAnchor;
              return b.updatedAt.localeCompare(a.updatedAt) || a.resultId.localeCompare(b.resultId);
            })
            .slice(0, 500),
        };
      });
  });
  app.post(prefix + '/batches/:id/solve-anchor', { schema: { params: one } }, async (req, reply) => {
    const a = await teacher(req);
    const b = await readBatch(a, req.params.id);
    const body = parseOptionalBody(req, solveAnchorInput);
    limitAi(a.id);
    const saved = await db.transaction(async (tx) => {
      const live = exists(await tx.lock('batches', b.id));
      own(a, live.ownerId);
      requireState(!(await hasFormalPaper(tx, live)), '当前批次已关联结构化试卷，无需生成草稿标准');
      requireState(!isSolveLeaseActive(live.draftStandard), '正在生成批次草稿标准，请稍候');
      let src: Submission | undefined;
      if (body.submissionId) {
        src = exists(await tx.get('submissions', body.submissionId));
        if (src.batchId !== live.id) bad('所选答卷不属于当前批次');
      } else {
        const subs = (await tx.list('submissions', { batchId: live.id })).sort(
          (x, y) =>
            (x.status === 'done' ? 0 : 1) - (y.status === 'done' ? 0 : 1) ||
            x.createdAt.localeCompare(y.createdAt) ||
            x.id.localeCompare(y.id),
        );
        src = subs.find((s) => s.sourceFiles.length > 0);
      }
      if (!src) return bad('请先上传至少 1 份答卷后再生成批次共享标准');
      const token = randomUUID();
      const ts = nextUpdatedAt(live.draftStandard?.updatedAt);
      const updated = await tx.put('batches', {
        ...live,
        solveBeforeGrade: true,
        draftStandard: {
          status: 'solving',
          sourceSubmissionId: src.id,
          solvingToken: token,
          solvingOwner: 'job',
          solvingStartedAt: ts,
          generatedAt: live.draftStandard?.generatedAt ?? null,
          updatedAt: ts,
          error: null,
          questions: live.draftStandard?.questions ?? [],
        },
      });
      return { batch: updated, submissionId: src.id, token };
    });
    try {
      await enqueue({
        type: 'solve_anchor',
        id: b.id,
        submissionId: saved.submissionId,
        token: saved.token,
      });
    } catch (err) {
      await workflow.failSolveAnchor(b.id, saved.token, '队列暂不可用，请稍后重试').catch(() => {});
      throw err;
    }
    await workflow.batchDraftEvent(b.id, 'solving', '正在独立求解生成批次共享标准');
    return reply.code(202).send(await maskAutoDraftBatch(saved.batch));
  });
  app.patch(
    prefix + '/batches/:id/draft-standard',
    { schema: { params: one, body: draftStandardPatch } },
    async (req) => {
      const a = await teacher(req);
      const b = await readBatch(a, req.params.id);
      const updated = await db.transaction(async (tx) => {
        const live = exists(await tx.lock('batches', b.id));
        own(a, live.ownerId);
        requireState(!isSolveLeaseActive(live.draftStandard), '正在自动求解批次草稿标准，请等待完成后再编辑');
        if (req.body.expectedUpdatedAt === null) {
          requireState(
            live.draftStandard === null,
            '批次草稿标准已由其他页面或自动定锚创建，请刷新核对后再保存',
          );
        } else if (req.body.expectedUpdatedAt !== undefined) {
          requireState(
            live.draftStandard?.updatedAt === req.body.expectedUpdatedAt,
            '批次草稿标准刚刚已在其他页面被修改，请刷新核对后再保存',
          );
        }
        const normalizedQuestions = req.body.questions.map((q) => {
          const allocatedIds = allocateUniqueIds(q.rubric.map((r) => r.id));
          return {
            ...q,
            rubric: q.rubric.map((r, i) => ({ ...r, id: allocatedIds[i] })),
          };
        });
        const ts = nextUpdatedAt(live.draftStandard?.updatedAt);
        return tx.put('batches', {
          ...live,
          draftStandard: {
            status: 'ready',
            sourceSubmissionId: live.draftStandard?.sourceSubmissionId ?? null,
            solvingToken: null,
            solvingOwner: null,
            solvingStartedAt: null,
            generatedAt: live.draftStandard?.generatedAt ?? ts,
            updatedAt: ts,
            error: null,
            questions: normalizedQuestions,
          },
        });
      });
      await workflow.batchDraftEvent(b.id, 'ready', '批次草稿标准已更新');
      return maskAutoDraftBatch(updated);
    },
  );
  app.delete(prefix + '/batches/:id/draft-standard', { schema: { params: one } }, async (req, reply) => {
    const a = await teacher(req);
    const b = await readBatch(a, req.params.id);
    await db.transaction(async (tx) => {
      const live = exists(await tx.lock('batches', b.id));
      own(a, live.ownerId);
      requireState(!isSolveLeaseActive(live.draftStandard), '正在自动求解批次草稿标准，暂不可清空');
      await tx.put('batches', { ...live, draftStandard: null });
    });
    await workflow.batchDraftEvent(b.id, 'cleared', '已清空批次草稿标准');
    return reply.code(204).send();
  });
  app.post(
    prefix + '/batches/:id/calibrate-question',
    { schema: { params: one, body: calibrateQuestionInput } },
    async (req, reply) => {
      const a = await teacher(req);
      const b = await readBatch(a, req.params.id);
      const targetNormNo = normalizeQuestionNo(req.body.questionNo);
      const saved = await db.transaction(async (tx) => {
        // 严格两阶段全局锁序：batches → 全部 submissions(id asc) → 全部 questionResults(id asc)
        const live = exists(await tx.lock('batches', b.id));
        own(a, live.ownerId);
        const doneSubs = (await tx.list('submissions', { batchId: live.id, status: 'done' })).sort((x, y) =>
          x.id.localeCompare(y.id),
        );
        const lockedSubs = new Map<string, Submission>();
        const candidateResultIds: Array<{ id: string; subId: string }> = [];
        for (const s of doneSubs) {
          const liveSub = await tx.lock('submissions', s.id);
          if (!liveSub || liveSub.status !== 'done') continue;
          lockedSubs.set(liveSub.id, liveSub);
          const qrs = await tx.list('questionResults', { submissionId: liveSub.id });
          for (const qr of qrs) {
            if (normalizeQuestionNo(qr.questionNo) !== targetNormNo) continue;
            candidateResultIds.push({ id: qr.id, subId: liveSub.id });
          }
        }
        candidateResultIds.sort((x, y) => x.id.localeCompare(y.id));
        const matchingRows: Array<{ row: QuestionResult; sub: Submission }> = [];
        for (const item of candidateResultIds) {
          const liveQr = await tx.lock('questionResults', item.id);
          const sub = lockedSubs.get(item.subId);
          if (liveQr && sub) matchingRows.push({ row: liveQr, sub });
        }

        const eligible = matchingRows.filter(
          ({ row }) => row.teacherOverridden && row.status === 'ok' && row.score !== null,
        );
        const eligibleById = new Map(eligible.map((item) => [item.row.id, item]));
        let chosenExamples: Array<{ row: QuestionResult; sub: Submission }>;
        if (req.body.exampleResultIds) {
          chosenExamples = [];
          for (const eid of req.body.exampleResultIds) {
            const hit = eligibleById.get(eid);
            if (!hit) return bad('所选校准判例必须属于本批次同题且已由教师人工确认');
            chosenExamples.push(hit);
          }
        } else {
          chosenExamples = [...eligible]
            .sort(
              (x, y) =>
                y.row.updatedAt.localeCompare(x.row.updatedAt) || x.row.id.localeCompare(y.row.id),
            )
            .slice(0, 3);
        }
        if (chosenExamples.length === 0) {
          bad('请先手动复核或改判至少 1 份本题答卷，再发起同题尺度校准');
        }

        const exampleIdSet = new Set(chosenExamples.map((e) => e.row.id));
        const calibrationExamples: CalibrationExample[] = chosenExamples.map(({ row, sub }) => ({
          sourceResultId: row.id,
          studentLabel: safeTruncateCodePoints(sub.label, 200),
          score: row.score!,
          maxScore: row.maxScore,
          verdict: row.verdict,
          studentAnswerLatex: safeTruncateCodePoints(row.studentAnswerLatex, 4000),
          studentSteps: row.studentSteps.slice(0, 20).map((s) => safeTruncateCodePoints(s, 1000)),
          stepScores: row.stepScoresOverridden ? [] : row.stepScores,
          stepScoresOverridden: row.stepScoresOverridden,
          errorTag: row.errorTag,
          comment: safeTruncateCodePoints(row.comment, 2000),
        }));

        let skippedOverridden = 0;
        let skippedRegrading = 0;
        const targets: QuestionResult[] = [];
        for (const { row } of matchingRows) {
          if (exampleIdSet.has(row.id)) continue;
          if (row.status === 'regrading') {
            skippedRegrading++;
            continue;
          }
          if (!req.body.includeAlreadyOverridden && row.teacherOverridden) {
            skippedOverridden++;
            continue;
          }
          targets.push(row);
        }
        if (targets.length > 200) {
          bad('单次尺度校准最多支持 200 份答卷，请分批处理');
        }
        if (targets.length === 0) {
          return {
            queued: 0,
            exampleCount: chosenExamples.length,
            skippedOverridden,
            skippedRegrading,
            targetRows: [] as Array<{ row: QuestionResult; requestId: string }>,
            exampleResultIds: chosenExamples.map((e) => e.row.id),
          };
        }

        requireState(await canRegrade(tx, live.paperId, [...chosenExamples.map((e) => e.row), ...targets]), inconsistentStandard);
        limitAi(a.id);
        const extraInstructions = req.body.instructions?.trim();
        const targetRows: Array<{ row: QuestionResult; requestId: string }> = [];
        for (const target of targets) {
          const requestId = randomUUID();
          const savedRow = await tx.put('questionResults', {
            ...target,
            status: 'regrading',
            regradeOptions: {
              requestId,
              ...(extraInstructions ? { instructions: extraInstructions } : {}),
              calibrationExamples,
            },
            updatedAt: nextUpdatedAt(target.updatedAt),
          });
          targetRows.push({ row: savedRow, requestId });
        }
        return {
          queued: targetRows.length,
          exampleCount: chosenExamples.length,
          skippedOverridden,
          skippedRegrading,
          targetRows,
          exampleResultIds: chosenExamples.map((e) => e.row.id),
        };
      });

      if (saved.queued === 0) {
        return reply.code(200).send({
          queued: 0,
          exampleCount: saved.exampleCount,
          skippedOverridden: saved.skippedOverridden,
          skippedRegrading: saved.skippedRegrading,
          targetResultIds: [],
          exampleResultIds: saved.exampleResultIds,
        });
      }

      const calReleasedFigures: string[] = [];
      const calReleasedCorrections: string[] = [];
      const calReleasedSlices: ReleasedSliceEntry[] = [];
      for (const t of saved.targetRows) {
        const rel = invalidateUndoForResult(t.row.id);
        calReleasedFigures.push(...rel.figures);
        calReleasedCorrections.push(...rel.corrections);
        calReleasedSlices.push(...rel.slices);
      }
      await cleanupMistakeFigures(calReleasedFigures);
      await cleanupMistakeCorrections(calReleasedCorrections, [b.ownerId]);
      await cleanupRetiredSlices(calReleasedSlices);
      for (const t of saved.targetRows) await workflow.resultEvent(b.id, t.row);
      for (let i = 0; i < saved.targetRows.length; i++) {
        try {
          await enqueue({
            type: 'regrade_question',
            id: saved.targetRows[i].row.id,
            requestId: saved.targetRows[i].requestId,
          });
        } catch (err) {
          for (let j = i; j < saved.targetRows.length; j++) {
            await workflow
              .failRegrade(saved.targetRows[j].row.id, saved.targetRows[j].requestId)
              .catch(() => {});
          }
          throw err;
        }
      }
      return reply.code(202).send({
        queued: saved.queued,
        exampleCount: saved.exampleCount,
        skippedOverridden: saved.skippedOverridden,
        skippedRegrading: saved.skippedRegrading,
        targetResultIds: saved.targetRows.map((t) => t.row.id),
        exampleResultIds: saved.exampleResultIds,
      });
    },
  );
  app.post(
    prefix + '/batches/:id/promote-paper',
    { bodyLimit: LEGACY_UPLOAD_JSON_BODY_LIMIT, schema: { params: one } },
    async (req, reply) => {
      const a = await teacher(req);
      const b = await readBatch(a, req.params.id);
      let cleanupStaged: (() => Promise<void>) | undefined;
      let parsedBody: z.output<typeof promotePaperInput>;
      let stagedOverrides: StagedUploadFile[] | undefined;
      let uploadLimitConsumed = false;

      if (req.isMultipart()) {
        limitUpload(a.id);
        uploadLimitConsumed = true;
        const staged = await parseMultipartUpload(req, {
          metaSchema: promotePaperInput,
          fileFields: { overrideSourceFiles: { min: 0, max: 40 } },
          maxTotalFiles: 40,
        });
        cleanupStaged = staged.cleanup;
        parsedBody = staged.meta;
        if (parsedBody.overrideSourceFiles !== undefined) {
          await staged.cleanup();
          bad('请通过文件字段上传空白原卷');
        }
        stagedOverrides = staged.filesByField.overrideSourceFiles;
      } else {
        parsedBody = promotePaperInput.parse(req.body);
      }

      try {
        const extractWithAi = Boolean(parsedBody.extractWithAi);
        const rawOverrides = parsedBody.overrideSourceFiles;
        if (extractWithAi) limitAi(a.id);
        if (!uploadLimitConsumed && rawOverrides && rawOverrides.length > 0) {
          limitUpload(a.id);
        }
        const overrideSourceFiles =
          stagedOverrides && stagedOverrides.length > 0
            ? stagedOverrides.map((f) => ({
                filePath: f.tempPath,
                bytes: f.bytes,
                mime: f.mime,
                name: f.name,
              }))
            : rawOverrides && rawOverrides.length > 0
              ? decodeValidatedUploads(rawOverrides)
              : undefined;
        const promoted = await promoteBatchPaper(
          db,
          storage,
          b,
          parsedBody.submissionId,
          parsedBody.title,
          parsedBody.subject ?? '',
          Boolean(parsedBody.fromDraft),
          {
            extractWithAi,
            sourceKind: parsedBody.sourceKind ?? 'library',
            overrideSourceFiles,
          },
        );
        await cleanupStaged?.();
        if (extractWithAi) {
          await workflow.paperEvent(promoted.paper);
          await enqueue({ type: 'extract_paper', id: promoted.paper.id });
        }
        return reply.code(201).send(promoted);
      } finally {
        await cleanupStaged?.();
      }
    },
  );
  app.post(prefix + '/batches/:id/summary', { schema: { params: one } }, async (req) => {
    const a = await teacher(req),
      b = await readBatch(a, req.params.id);
    const doneSubs = await db.list('submissions', { batchId: b.id, status: 'done' });
    requireState(doneSubs.length > 0, '请等待至少 1 份答卷批改完成后再生成全班讲评总结');
    limitAi(a.id);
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
    const aiSummary = await workflow.summarizeBatch(
      b.ownerId,
      {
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
      },
      (meta) => recordAiUsage(b.ownerId, meta),
    );
    const saved = await db.transaction(async (tx) => {
      const live = exists(await tx.lock('batches', b.id));
      return tx.put('batches', { ...live, aiSummary });
    });
    return saved.aiSummary;
  });
  app.get(
    prefix + '/batches/:id/export/:format',
    {
      schema: {
        params: one.extend({ format: z.enum(['csv', 'zip']) }),
        querystring: z.object({ mode: z.enum(['compact', 'detailed']).default('compact') }),
      },
    },
    async (req, reply) => {
      const b = await readBatch(await teacher(req), req.params.id),
        f = req.params.format;
      return reply
        .header('Content-Disposition', contentDispositionAttachment(`${b.title}-成绩.${f}`, `grades.${f}`))
        .type(f === 'csv' ? 'text/csv; charset=utf-8' : 'application/zip')
        .send(await exportBatch(workflow, b, f, req.query.mode));
    },
  );
  app.get(prefix + '/batches/:id/export-mistakes.zip', { schema: { params: one } }, async (req, reply) => {
    const a = await teacher(req);
    const b = await readBatch(a, req.params.id);
    limitUpload(a.id);
    const archive = await exportBatchMistakeWorksheets(workflow, b);
    return reply
      .header(
        'Content-Disposition',
        contentDispositionAttachment(`${b.title}-错题巩固包.zip`, 'mistake-worksheets.zip'),
      )
      .type('application/zip')
      .send(archive);
  });
  app.get(prefix + '/submissions/:id', { schema: { params: one } }, async (req) => {
    const { sub, b } = await readSub(await teacher(req), req.params.id);
    const results = await withHistoricalIds(db, (await db.list('questionResults', { submissionId: sub.id })).sort(byOrder));
    const resultIds = results.map((r) => r.id);
    const questionIds = [...new Set(results.map((r) => r.questionId).filter((v): v is string => Boolean(v)))];
    const [paperQuestions, historicalQuestions, ownerMistakesByResult, ownerMistakesByQuestion] = await Promise.all([
      b.paperId ? listLite(db, 'paperQuestions', { paperId: b.paperId }) : Promise.resolve([]),
      listIn(db, 'questions', 'id', questionIds, { ownerId: b.ownerId }, { lite: true }),
      listIn(db, 'mistakes', 'questionResultId', resultIds, { ownerId: b.ownerId }, { lite: true }),
      questionIds.length > 0
        ? listIn(db, 'mistakes', 'questionId', questionIds, { ownerId: b.ownerId }, { lite: true })
        : Promise.resolve([]),
    ]);
    const qs = new Map(paperQuestions.map((q) => [q.id, stripEmbedding(q)]));
    const historicalQuestionById = new Map(historicalQuestions.map((q) => [q.id, stripEmbedding(q)]));
    const draftByNo = new Map(
      (b.draftStandard?.questions ?? []).map((q) => [normalizeQuestionNo(q.no), q]),
    );
    const mistakeIdByResultId = new Map<string, string>();
    const mistakeIdByQuestionId = new Map<string, string>();
    for (const m of ownerMistakesByResult) {
      if (m.questionResultId && !mistakeIdByResultId.has(m.questionResultId)) {
        mistakeIdByResultId.set(m.questionResultId, m.id);
      }
    }
    for (const m of ownerMistakesByQuestion) {
      if (m.questionId && !mistakeIdByQuestionId.has(m.questionId)) {
        mistakeIdByQuestionId.set(m.questionId, m.id);
      }
      for (const rid of m.historyResultIds ?? []) {
        if (!mistakeIdByResultId.has(rid)) mistakeIdByResultId.set(rid, m.id);
      }
    }
    return {
      ...sub,
      results: results.map((r) => {
        const slotId = r.paperQuestionId ?? r.paperItemId;
        const slot = matchingSlot(r.questionId, slotId ? qs.get(slotId) : undefined);
        const original = r.questionId ? historicalQuestionById.get(r.questionId) : undefined;
        const paperQuestion = slot ?? (original ? {
          ...original,
          questionId: original.id,
          paperId: b.paperId ?? '',
          orderIndex: r.orderIndex,
          no: r.questionNo,
          maxScore: r.maxScore,
          fromPool: true,
        } : null);
        const matchedDraft =
          !paperQuestion && !r.questionId && !slotId && draftByNo.size > 0
            ? (draftByNo.get(normalizeQuestionNo(r.questionNo)) ?? null)
            : null;
        const draftQuestion = matchedDraft
          ? {
              no: matchedDraft.no,
              maxScore: matchedDraft.maxScore,
              stemLatex: matchedDraft.stemLatex,
              answerLatex: matchedDraft.answerLatex,
              analysisLatex: matchedDraft.analysisLatex,
              keySteps:
                matchedDraft.rubric.length > 0
                  ? matchedDraft.rubric.map((rb) =>
                      rb.rule.trim()
                        ? `${rb.step}（${rb.points} 分 · ${rb.rule.trim()}）`
                        : `${rb.step}（${rb.points} 分）`,
                    )
                  : matchedDraft.analysisLatex.trim()
                    ? matchedDraft.analysisLatex
                        .split(/\r?\n+/)
                        .map((line) => line.trim())
                        .filter(Boolean)
                    : [],
              rubric: matchedDraft.rubric,
            }
          : null;
        return {
          ...r,
          paperQuestion,
          draftQuestion,
          mistakeId:
            mistakeIdByResultId.get(r.id) ??
            (r.questionId ? (mistakeIdByQuestionId.get(r.questionId) ?? null) : null),
        };
      }),
    };
  });
  const retrySubmissionMetaSchema = retrySubmissionInput.omit({ files: true });
  app.post(
    prefix + '/submissions/:id/run',
    { bodyLimit: LEGACY_UPLOAD_JSON_BODY_LIMIT, schema: { params: one } },
    async (req) => {
      const a = await teacher(req),
        { sub } = await readSub(a, req.params.id);
      requireState(['done', 'failed'].includes(sub.status), '答卷正在处理中');
      if (req.isMultipart()) {
        requireState(sub.status === 'failed', '只能修改提交失败的答卷');
        requireState(
          sub.pageCount === 0 && !(await db.list('questionResults', { submissionId: sub.id })).length,
          '原答卷已生成批改数据，请另建任务以使用调整后的文件',
        );
        checkAiLimit(a.id);
        limitUpload(a.id);
        const staged = await parseMultipartUpload(req, {
          metaSchema: retrySubmissionMetaSchema,
          fileFields: { files: { min: 0, max: 40 } },
          maxTotalFiles: 40,
        });
        try {
          limitAi(a.id);
          const res = await queueSub(sub.id, false, staged.meta, staged.filesByField.files);
          await staged.cleanup();
          return res;
        } finally {
          await staged.cleanup();
        }
      }
      limitAi(a.id);
      return queueSub(sub.id, false, parseOptionalBody(req, retrySubmissionInput));
    },
  );
  app.delete(prefix + '/submissions/:id', { schema: { params: one } }, async (req, reply) => {
    const a = await teacher(req);
    const { sub } = await readSub(a, req.params.id);
    // 事务内严格按 batches → submissions 锁序获取最终缓存键，并防止删掉正在定锚求解的源答卷
    const deleted = await db.transaction(async (tx) => {
      const liveBatch = exists(await tx.lock('batches', sub.batchId));
      own(a, liveBatch.ownerId);
      const liveSub = exists(await tx.lock('submissions', sub.id));
      requireState(liveSub.status !== 'grading' && liveSub.status !== 'queued', '请等待批改完成');
      const subResults = await tx.list('questionResults', { submissionId: liveSub.id });
      requireState(
        !subResults.some((r) => r.status === 'regrading'),
        '请等待单题重批完成',
      );
      const sliceKeys = subResults
        .map((r) => r.answerSliceKey)
        .filter((k): k is string => Boolean(k));
      requireState(
        !(
          isSolveLeaseActive(liveBatch.draftStandard) &&
          liveBatch.draftStandard?.sourceSubmissionId === liveSub.id
        ),
        '该答卷正在用于生成批次共享标准，请等待完成',
      );
      const linkedAs = (await tx.list('assignmentSubmissions', { submissionId: liveSub.id }))[0];
      const lockedAs = linkedAs ? await tx.lock('assignmentSubmissions', linkedAs.id) : undefined;
      const preservedKeys = new Set((lockedAs?.files ?? []).map((f) => f.key));
      if (lockedAs) {
        await tx.put('assignmentSubmissions', {
          ...lockedAs,
          submissionId: null,
          state: 'submitted',
          returnedAt: null,
          updatedAt: now(),
        });
      }
      await tx.remove('submissions', liveSub.id);
      return { liveSub, preservedKeys, sliceKeys };
    });
    const deletableSources = deleted.liveSub.sourceFiles.filter((f) => !deleted.preservedKeys.has(f.key));
    await removeFiles(storage, deletableSources).catch(() => {});
    if (deleted.sliceKeys.length) {
      await Promise.allSettled(deleted.sliceKeys.map((k) => storage.delete(k)));
    }
    if (deleted.liveSub.exportKey) await storage.delete(deleted.liveSub.exportKey).catch(() => {});
    if (deleted.liveSub.exportDetailedKey)
      await storage.delete(deleted.liveSub.exportDetailedKey).catch(() => {});
    await removeSubmissionPages(storage, deleted.liveSub).catch(() => {});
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
      const buf = await storage
        .get(pageKey('submission', sub.renderedPageSetId ?? sub.id, req.params.page, req.query.resolution))
        .catch(() => undefined);
      if (!buf) throw new HttpError(404, '答卷页图不存在');
      return reply.header('X-Content-Type-Options', 'nosniff').type('image/jpeg').send(buf);
    },
  );
  app.get(
    prefix + '/submissions/:id/export.pdf',
    {
      schema: {
        params: one,
        querystring: z.object({ mode: z.enum(['compact', 'detailed']).default('compact') }),
      },
    },
    async (req, reply) => {
      const { sub, b } = await readSub(await teacher(req), req.params.id);
      return reply
        .header(
          'Content-Disposition',
          contentDispositionAttachment(`${b.title}-${sub.label}-批注卷.pdf`, 'graded.pdf'),
        )
        .type('application/pdf')
        .send(await exportPdf(workflow, sub.id, req.query.mode));
    },
  );
  const params = z.object({ resultId: id });
  const readSubmissionPageForSlice = async (sub: Submission, pageNum: number): Promise<Buffer | null> => {
    const setId = sub.renderedPageSetId ?? sub.id;
    for (const res of ['full', 'preview'] as const) {
      const buf = await storage.get(pageKey('submission', setId, pageNum, res), 16_000_000).catch(() => undefined);
      if (buf && buf.length > 0) return buf;
    }
    return null;
  };
  app.get(
    prefix + '/results/:resultId/slice',
    {
      schema: {
        params,
        querystring: z.object({
          region: z
            .string()
            .regex(/^\d+$/)
            .transform((val) => Number(val))
            .pipe(z.number().int().min(0).max(19))
            .optional(),
          v: z.string().max(512).optional(),
        }),
      },
    },
    async (req, reply) => {
      const a = await auth(req);
      const qr = exists(await db.get('questionResults', req.params.resultId));
      const sub = exists(await db.get('submissions', qr.submissionId));
      const batch = exists(await db.get('batches', sub.batchId));

      if (a.role === 'student') {
        if (sub.studentId !== a.id || !batch.published) deny();
        const linkedAssignments = await db.list('assignments', { batchId: batch.id });
        if (linkedAssignments.length > 0) {
          const asSubs = await listIn(
            db,
            'assignmentSubmissions',
            'assignmentId',
            linkedAssignments.map((asgn) => asgn.id),
            { studentId: a.id },
          );
          const hasReturned = asSubs.some(
            (as) => as.state === 'returned' && as.submissionId === sub.id,
          );
          if (!hasReturned) deny();
        }
      } else {
        own(a, batch.ownerId);
      }

      const hasVersion = Boolean(req.query.v?.trim());
      const sliceCacheControl = hasVersion ? 'private, max-age=300' : 'private, no-cache';
      const sliceEtag = `"slice-${qr.updatedAt}"`;

      if (req.query.region === undefined && qr.answerSliceKey) {
        const stored = await storage.get(qr.answerSliceKey).catch(() => undefined);
        if (stored && stored.length > 0) {
          return reply
            .header('X-Content-Type-Options', 'nosniff')
            .header('Cache-Control', sliceCacheControl)
            .header('ETag', sliceEtag)
            .type('image/webp')
            .send(stored);
        }
      }

      const dynamicBuf = await cropAnswerRegionsSlice(
        (pageNum) => readSubmissionPageForSlice(sub, pageNum),
        qr.answerRegions ?? [],
        {
          regionIndex: req.query.region,
          anchorY: qr.anchorY,
          page: qr.page,
        },
      );
      if (!dynamicBuf || dynamicBuf.length === 0) {
        throw new HttpError(404, '该题暂无可裁切的作答切片');
      }
      return reply
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', sliceCacheControl)
        .header('ETag', sliceEtag)
        .type('image/webp')
        .send(dynamicBuf);
    },
  );
  const stripRegionWarning = (
    reg: NonNullable<QuestionResult['answerRegions']>[number],
  ): NonNullable<QuestionResult['answerRegions']>[number] => {
    const { warning: _w, ...rest } = reg;
    return rest;
  };
  const clearAiMetaPositionWarning = (
    meta: QuestionResult['aiMeta'],
  ): QuestionResult['aiMeta'] => {
    if (!meta || meta.positionWarning === undefined) return meta;
    const { positionWarning: _pw, ...rest } = meta;
    return rest;
  };
  const cleanupRetiredSubmissionSlice = async (
    oldSliceKey: string | null | undefined,
    resultId: string,
    extraSlices: readonly ReleasedSliceEntry[] = [],
  ) => {
    const rawCandidates: ReleasedSliceEntry[] = [
      ...extraSlices,
      ...(oldSliceKey ? [{ key: oldSliceKey, resultId }] : []),
    ];
    const safeCandidates: ReleasedSliceEntry[] = [];
    const checkedKeys = new Map<string, boolean>();
    for (const entry of rawCandidates) {
      if (!entry.key) continue;
      let stillReferenced = checkedKeys.get(entry.key);
      if (stillReferenced === undefined) {
        stillReferenced = await db.exists('questionResults', { answerSliceKey: entry.key });
        checkedKeys.set(entry.key, stillReferenced);
      }
      if (!stillReferenced) {
        safeCandidates.push(entry);
      }
    }
    if (safeCandidates.length > 0) {
      await cleanupRetiredSlices(safeCandidates);
    }
  };
  app.post(
    prefix + '/results/:resultId/recrop-slice',
    { schema: { params, body: recropAnswerSliceInput } },
    async (req) => {
      const a = await teacher(req);
      const qr = exists(await db.get('questionResults', req.params.resultId));
      const { sub, b } = await readSub(a, qr.submissionId);
      requireState(sub.status === 'done' && qr.status !== 'regrading', '本题正在处理中');
      if (req.body.expectedUpdatedAt !== undefined && qr.updatedAt !== req.body.expectedUpdatedAt) {
        throw new HttpError(409, '该题作答区域已被其他操作修改，请刷新核对后再试');
      }
      if (sub.pageCount <= 0 || req.body.page < 1 || req.body.page > sub.pageCount) {
        bad('目标页码超出答卷总页数');
      }
      const existingRegions = qr.answerRegions ?? [];
      if (
        req.body.regionIndex !== undefined &&
        (req.body.regionIndex > existingRegions.length || req.body.regionIndex >= 20)
      ) {
        bad('目标切片区域索引不存在');
      }
      limitUpload(a.id);

      const buildNextRegions = (currentRegions: QuestionResult['answerRegions']) => {
        const regs = currentRegions ?? [];
        if (req.body.regionIndex === undefined) {
          return [{ page: req.body.page, bbox: req.body.bbox, kind: 'work' as const, source: 'teacher' as const }];
        }
        if (req.body.regionIndex < regs.length) {
          return regs.map((reg, idx) =>
            idx === req.body.regionIndex
              ? { page: req.body.page, bbox: req.body.bbox, kind: reg.kind, source: 'teacher' as const }
              : stripRegionWarning(reg),
          );
        }
        if (req.body.regionIndex === regs.length && regs.length < 20) {
          return [
            ...regs.map(stripRegionWarning),
            { page: req.body.page, bbox: req.body.bbox, kind: 'work' as const, source: 'teacher' as const },
          ];
        }
        return [{ page: req.body.page, bbox: req.body.bbox, kind: 'work' as const, source: 'teacher' as const }];
      };

      const existingRegionsSig = JSON.stringify(existingRegions);
      const candidateRegions = buildNextRegions(existingRegions);

      const cropped = await cropAnswerRegionsSlice(
        (pageNum) => readSubmissionPageForSlice(sub, pageNum),
        candidateRegions,
        { paddingRatio: 0, minPadPx: 0 },
      );
      if (!cropped || cropped.length === 0) {
        return bad('框选区域过小或原卷页图不存在，请适当放大选区后重试');
      }

      const nextSliceKey = buildAnswerSliceKey(sub.id, qr.questionNo);
      await storage.put(nextSliceKey, cropped);

      let outcome: {
        row: QuestionResult;
        oldSliceKey: string | null;
        oldExportKey: string | null;
        oldExportDetailedKey: string | null;
      };
      try {
        outcome = await db.transaction(async (tx) => {
          const liveSub = exists(await tx.lock('submissions', sub.id));
          const live = exists(await tx.lock('questionResults', qr.id));
          requireState(liveSub.status === 'done' && live.status !== 'regrading', '本题正在处理中');
          if ((liveSub.renderedPageSetId ?? null) !== (sub.renderedPageSetId ?? null)) {
            throw new HttpError(409, '答卷页图已刷新，请重新加载后再框选');
          }
          if (req.body.expectedUpdatedAt !== undefined && live.updatedAt !== req.body.expectedUpdatedAt) {
            throw new HttpError(409, '该题作答区域已被其他操作修改，请刷新核对后再试');
          }
          if (liveSub.pageCount <= 0 || req.body.page > liveSub.pageCount) {
            bad('目标页码超出答卷总页数');
          }
          const liveRegions = live.answerRegions ?? [];
          if (
            req.body.regionIndex !== undefined &&
            (req.body.regionIndex > liveRegions.length || req.body.regionIndex >= 20)
          ) {
            bad('目标切片区域索引不存在');
          }
          if (live.updatedAt !== qr.updatedAt || JSON.stringify(liveRegions) !== existingRegionsSig) {
            throw new HttpError(409, '作答区域已被其他操作更新，请刷新后重试');
          }
          const nextRegions = buildNextRegions(liveRegions);
          const primaryRegion = nextRegions[0];
          const nextPages = [...new Set(nextRegions.map((reg) => reg.page))].sort((x, y) => x - y);
          const nextAnchorY = Math.round((primaryRegion.bbox[1] + primaryRegion.bbox[3]) / 2);
          const row = await tx.put('questionResults', {
            ...live,
            page: primaryRegion.page,
            pages: nextPages,
            anchorY: nextAnchorY,
            answerRegions: nextRegions,
            answerSliceKey: nextSliceKey,
            aiMeta: clearAiMetaPositionWarning(live.aiMeta),
            updatedAt: nextUpdatedAt(live.updatedAt),
          });
          await tx.put('submissions', {
            ...liveSub,
            exportKey: null,
            exportDetailedKey: null,
            updatedAt: nextUpdatedAt(liveSub.updatedAt),
          });
          return {
            row,
            oldSliceKey: live.answerSliceKey ?? null,
            oldExportKey: liveSub.exportKey ?? null,
            oldExportDetailedKey: liveSub.exportDetailedKey ?? null,
          };
        });
      } catch (err) {
        await storage.delete(nextSliceKey).catch(() => {});
        throw err;
      }

      const releasedUndo = invalidateUndoForResult(qr.id);
      await deleteExportKeys(outcome.oldExportKey, outcome.oldExportDetailedKey);
      await cleanupRetiredSubmissionSlice(
        outcome.oldSliceKey && outcome.oldSliceKey !== nextSliceKey ? outcome.oldSliceKey : null,
        qr.id,
        releasedUndo.slices,
      );
      await cleanupMistakeFigures(releasedUndo.figures);
      await cleanupMistakeCorrections(releasedUndo.corrections, [b.ownerId]);
      return outcome.row;
    },
  );
  const deleteRegionParams = params.extend({
    regionIndex: z
      .string()
      .regex(/^\d+$/)
      .transform((val) => Number(val))
      .pipe(z.number().int().min(0).max(19)),
  });
  const deleteRegionQuery = z.object({
    expectedUpdatedAt: z.string().min(1).max(64).optional(),
  });
  app.delete(
    prefix + '/results/:resultId/answer-regions/:regionIndex',
    { schema: { params: deleteRegionParams, querystring: deleteRegionQuery } },
    async (req) => {
      const a = await teacher(req);
      const qr = exists(await db.get('questionResults', req.params.resultId));
      const { sub, b } = await readSub(a, qr.submissionId);
      requireState(sub.status === 'done' && qr.status !== 'regrading', '本题正在处理中');
      if (req.query.expectedUpdatedAt !== undefined && qr.updatedAt !== req.query.expectedUpdatedAt) {
        throw new HttpError(409, '该题作答区域已被其他操作修改，请刷新核对后再试');
      }
      const existingRegions = qr.answerRegions ?? [];
      const targetIndex = req.params.regionIndex;
      if (targetIndex < 0 || targetIndex >= existingRegions.length) {
        bad('目标切片区域索引不存在');
      }
      limitUpload(a.id);

      const existingRegionsSig = JSON.stringify(existingRegions);
      const candidateRegions = existingRegions
        .filter((_, idx) => idx !== targetIndex)
        .map(stripRegionWarning);

      let nextSliceKey: string | null = null;
      if (candidateRegions.length >= 1) {
        const cropped = await cropAnswerRegionsSlice(
          (pageNum) => readSubmissionPageForSlice(sub, pageNum),
          candidateRegions,
          { paddingRatio: 0, minPadPx: 0 },
        );
        if (!cropped || cropped.length === 0) {
          return bad('剩余作答区域无法生成有效切片，请核对原卷页图后重试');
        }
        nextSliceKey = buildAnswerSliceKey(sub.id, qr.questionNo);
        await storage.put(nextSliceKey, cropped);
      }

      let outcome: {
        row: QuestionResult;
        oldSliceKey: string | null;
        oldExportKey: string | null;
        oldExportDetailedKey: string | null;
      };
      try {
        outcome = await db.transaction(async (tx) => {
          const liveSub = exists(await tx.lock('submissions', sub.id));
          const live = exists(await tx.lock('questionResults', qr.id));
          requireState(liveSub.status === 'done' && live.status !== 'regrading', '本题正在处理中');
          if ((liveSub.renderedPageSetId ?? null) !== (sub.renderedPageSetId ?? null)) {
            throw new HttpError(409, '答卷页图已刷新，请重新加载后再操作');
          }
          if (req.query.expectedUpdatedAt !== undefined && live.updatedAt !== req.query.expectedUpdatedAt) {
            throw new HttpError(409, '该题作答区域已被其他操作修改，请刷新核对后再试');
          }
          const liveRegions = live.answerRegions ?? [];
          if (targetIndex < 0 || targetIndex >= liveRegions.length) {
            bad('目标切片区域索引不存在');
          }
          if (live.updatedAt !== qr.updatedAt || JSON.stringify(liveRegions) !== existingRegionsSig) {
            throw new HttpError(409, '作答区域已被其他操作更新，请刷新后重试');
          }
          const nextRegions = liveRegions
            .filter((_, idx) => idx !== targetIndex)
            .map(stripRegionWarning);

          let row: QuestionResult;
          if (nextRegions.length >= 1) {
            const primaryRegion = nextRegions[0];
            const nextPages = [...new Set(nextRegions.map((reg) => reg.page))].sort((x, y) => x - y);
            const nextAnchorY = Math.round((primaryRegion.bbox[1] + primaryRegion.bbox[3]) / 2);
            row = await tx.put('questionResults', {
              ...live,
              page: primaryRegion.page,
              pages: nextPages,
              anchorY: nextAnchorY,
              answerRegions: nextRegions,
              answerSliceKey: nextSliceKey,
              aiMeta: clearAiMetaPositionWarning(live.aiMeta),
              updatedAt: nextUpdatedAt(live.updatedAt),
            });
          } else {
            row = await tx.put('questionResults', {
              ...live,
              anchorY: null,
              answerRegions: [],
              answerSliceKey: null,
              aiMeta: clearAiMetaPositionWarning(live.aiMeta),
              updatedAt: nextUpdatedAt(live.updatedAt),
            });
          }
          await tx.put('submissions', {
            ...liveSub,
            exportKey: null,
            exportDetailedKey: null,
            updatedAt: nextUpdatedAt(liveSub.updatedAt),
          });
          return {
            row,
            oldSliceKey: live.answerSliceKey ?? null,
            oldExportKey: liveSub.exportKey ?? null,
            oldExportDetailedKey: liveSub.exportDetailedKey ?? null,
          };
        });
      } catch (err) {
        if (nextSliceKey) await storage.delete(nextSliceKey).catch(() => {});
        throw err;
      }

      const releasedUndo = invalidateUndoForResult(qr.id);
      await deleteExportKeys(outcome.oldExportKey, outcome.oldExportDetailedKey);
      await cleanupRetiredSubmissionSlice(
        outcome.oldSliceKey && outcome.oldSliceKey !== nextSliceKey ? outcome.oldSliceKey : null,
        qr.id,
        releasedUndo.slices,
      );
      await cleanupMistakeFigures(releasedUndo.figures);
      await cleanupMistakeCorrections(releasedUndo.corrections, [b.ownerId]);
      return outcome.row;
    },
  );
  app.patch(prefix + '/results/:resultId', { schema: { params, body: resultPatch } }, async (req, reply) => {
    const a = await teacher(req),
      r = exists(await db.get('questionResults', req.params.resultId)),
      { b } = await readSub(a, r.submissionId);
    const saved = await db.transaction(async (tx) => {
      const sub = exists(await tx.lock('submissions', r.submissionId)),
        live = exists(await tx.lock('questionResults', r.id));
      requireState(sub.status === 'done' && live.status !== 'regrading', '本题正在处理中');
      const linkedAsForPatch =
        sub.studentId && sub.studentId !== b.ownerId
          ? (await tx.list('assignmentSubmissions', { submissionId: sub.id }))[0]
          : undefined;
      const isReturnedStudentSub = Boolean(
        sub.studentId &&
          sub.studentId !== b.ownerId &&
          linkedAsForPatch &&
          linkedAsForPatch.state === 'returned' &&
          linkedAsForPatch.studentId === sub.studentId,
      );
      if (isReturnedStudentSub && sub.studentId) {
        await tx.lock('users', sub.studentId);
      }
      const foundMistake = (await findMistakeForResult(tx, b.ownerId, live)) ?? null;
      const foundStudentMistake =
        isReturnedStudentSub && sub.studentId
          ? ((await findMistakeForResult(tx, sub.studentId, live)) ?? null)
          : null;
      // 严格按 mistake.id 升序加锁再拍快照，杜绝死锁与并发订正遗漏
      const mistakeIdsToLock = [
        ...new Set([foundMistake?.id, foundStudentMistake?.id].filter((mid): mid is string => Boolean(mid))),
      ].sort();
      const lockedMistakes = new Map<string, Mistake>();
      for (const mid of mistakeIdsToLock) {
        const lm = await tx.lock('mistakes', mid);
        if (lm) lockedMistakes.set(mid, lm);
      }
      const lockedPrevMistake = foundMistake ? (lockedMistakes.get(foundMistake.id) ?? null) : null;
      const lockedPrevStudentMistake = foundStudentMistake
        ? (lockedMistakes.get(foundStudentMistake.id) ?? null)
        : null;
      const previousResult = structuredClone(live);
      const previousMistake = lockedPrevMistake ? structuredClone(lockedPrevMistake) : null;
      const previousStudentMistake = lockedPrevStudentMistake ? structuredClone(lockedPrevStudentMistake) : null;
      const v = req.body;
      if (v.expectedUpdatedAt !== undefined) {
        requireState(live.updatedAt === v.expectedUpdatedAt, '该题刚刚已在其他页面被修改，请刷新核对后再保存');
      }
      const hasFullStepScores = v.stepScores !== undefined;
      const hasStepUpdate = v.stepScoreUpdate !== undefined;
      const hasStepScores = hasFullStepScores || hasStepUpdate;
      const hasScore = v.score !== undefined;

      let nextStepScores = live.stepScores;
      if (hasFullStepScores) {
        nextStepScores = v.stepScores!;
      } else if (hasStepUpdate) {
        const upd = v.stepScoreUpdate!;
        const normStep = (s: string) => s.normalize('NFKC').replace(/\s+/gu, '').trim().toLowerCase();
        let targetIdx = -1;
        if (upd.stepId) {
          targetIdx = live.stepScores.findIndex((s) => s.stepId === upd.stepId);
          requireState(targetIdx >= 0, '目标采分点已变更或不存在，请刷新后再试');
        } else {
          const wanted = normStep(upd.step!);
          const matches = live.stepScores
            .map((s, idx) => (normStep(s.step) === wanted ? idx : -1))
            .filter((idx) => idx >= 0);
          requireState(matches.length > 0, '目标采分点已变更或不存在，请刷新后再试');
          requireState(matches.length === 1, '存在同名采分点，请刷新后重试');
          targetIdx = matches[0];
        }
        const targetStep = live.stepScores[targetIdx];
        if (upd.score > targetStep.maxScore) bad('步骤得分不得大于步骤满分');
        nextStepScores = live.stepScores.map((s, idx) =>
          idx === targetIdx ? { ...s, score: upd.score } : s,
        );
      }
      const stepSum = Math.round(nextStepScores.reduce((acc, s) => acc + s.score, 0) * 100) / 100;

      let score: number | null;
      let stepScoresOverridden: boolean;
      if (hasStepScores && !hasScore) {
        if (nextStepScores.length > 0) {
          score = stepSum;
          if (score > live.maxScore) bad('步骤得分合计不得大于本题满分');
        } else {
          score =
            v.verdict === 'correct'
              ? live.maxScore
              : v.verdict === 'blank' || v.verdict === 'wrong'
                ? 0
                : live.score;
        }
        stepScoresOverridden = false;
      } else if (hasScore && !hasStepScores) {
        score = v.score!;
        if (score > live.maxScore) bad('得分不得大于满分');
        stepScoresOverridden = live.stepScores.length > 0;
      } else if (hasScore && hasStepScores) {
        score = v.score!;
        if (score > live.maxScore) bad('得分不得大于满分');
        stepScoresOverridden = nextStepScores.length > 0 && Math.abs(score - stepSum) > 0.01;
      } else {
        score =
          v.verdict === 'correct'
            ? live.maxScore
            : v.verdict === 'blank' || v.verdict === 'wrong'
              ? 0
              : live.score;
        if (score !== null && score > live.maxScore) bad('得分不得大于满分');
        stepScoresOverridden =
          score !== live.score && live.stepScores.length > 0
            ? score === null || Math.abs(score - stepSum) > 0.01
            : live.stepScoresOverridden;
      }

      const scoreChangedByInput = hasScore || (hasStepScores && nextStepScores.length > 0);
      const verdict =
        v.verdict ??
        (!scoreChangedByInput
          ? live.verdict
          : score === live.maxScore
            ? 'correct'
            : score === 0
              ? 'wrong'
              : 'partial');
      const status =
        v.status ??
        (!scoreChangedByInput && v.verdict === undefined
          ? live.status
          : verdict === 'review'
            ? 'needs_review'
            : 'ok');
      if (status === 'ok' && (score === null || verdict === 'review'))
        bad('请先给出有效得分与明确判定后再确认');

      // 严格以最终 verdict 为准：正确题一律清空错因标签（即便是显式随请求传入）
      const nextErrorTag =
        verdict === 'correct' ? null : v.errorTag !== undefined ? v.errorTag : live.errorTag;

      const pageNorm =
        v.pages !== undefined
          ? normalizeResultPages(live.page, v.pages, sub.pageCount, live.anchorY)
          : {
              page: live.page,
              pages: live.pages,
              anchorY: live.anchorY,
            };

      const nextStudentSteps = v.studentSteps !== undefined ? v.studentSteps : live.studentSteps;
      const { stepScoreUpdate: _ignoredUpdate, expectedUpdatedAt: _ignoredVersion, ...patchFields } = v;

      // 手动修改分数、步骤分（含清空为 []）、判定或状态时清理过期复核状态：
      // pending 态直接清空；已结算态（agreed / adopted_*）若最终分值或判定偏离原值同样清空，避免挂出矛盾徽标（Undo 可无损恢复）
      const gradeMutated = hasScore || hasStepScores || v.verdict !== undefined || v.status !== undefined;
      const outcomeDiverged = score !== live.score || verdict !== live.verdict;
      const nextRecheck =
        live.recheck &&
        ((live.recheck.status === 'pending' && gradeMutated) ||
          (live.recheck.status !== 'pending' && outcomeDiverged))
          ? null
          : live.recheck;

      const hasTeacherRegion = (live.answerRegions ?? []).some((reg) => reg.source === 'teacher');
      const preserveTeacherCorrectSlice =
        hasTeacherRegion &&
        live.verdict === 'correct' &&
        live.status === 'ok' &&
        verdict === 'correct' &&
        status === 'ok';
      const hasPositionWarning = Boolean(extractResultPositionWarning(live));
      const nextSliceKey = shouldPersistAnswerSlice(verdict, status, {
        hasPositionWarning,
        hasTeacherRegion: preserveTeacherCorrectSlice,
      })
        ? live.answerSliceKey
        : null;
      const retiredSliceKey =
        live.answerSliceKey && live.answerSliceKey !== nextSliceKey ? live.answerSliceKey : null;
      const row = await tx.put('questionResults', {
        ...live,
        ...patchFields,
        page: pageNorm.page,
        pages: pageNorm.pages,
        anchorY: pageNorm.anchorY,
        answerSliceKey: nextSliceKey,
        studentSteps: nextStudentSteps,
        stepScores: nextStepScores,
        stepScoresOverridden,
        errorTag: nextErrorTag,
        score,
        verdict,
        status,
        recheck: nextRecheck,
        teacherOverridden: true,
        wrongExcerptLatex: verdict === 'correct' ? null : live.wrongExcerptLatex,
        updatedAt: nextUpdatedAt(live.updatedAt),
      });
      const retiredFigureKeys: string[] = [];
      const retiredCorrectionKeys: string[] = [];
      const pqSlotId = row.paperQuestionId ?? row.paperItemId;
      const pq = pqSlotId ? await tx.get('paperQuestions', pqSlotId) : undefined;
      await syncMistake(
        tx,
        b.ownerId,
        row,
        pq,
        retiredFigureKeys,
        retiredCorrectionKeys,
      );
      await syncReturnedStudentMistake(
        tx,
        b.id,
        sub,
        row,
        pq,
        retiredFigureKeys,
        retiredCorrectionKeys,
      );
      const afterMistake = (await findMistakeForResult(tx, b.ownerId, row)) ?? null;
      const { oldExportKey, oldExportDetailedKey } = await recompute(tx, sub);
      return {
        row,
        oldExportKey,
        oldExportDetailedKey,
        previousResult,
        previousMistake,
        previousStudentMistake,
        afterMistake,
        retiredFigureKeys,
        retiredCorrectionKeys,
        retiredSliceKey,
      };
    });
    const undoToken = randomUUID();
    const releasedUndo = saveUndoSnapshot({
      token: undoToken,
      ownerId: a.id,
      batchId: b.id,
      resultId: saved.row.id,
      expectedResultDigest: resultVersionDigest(saved.row),
      expectedMistakeId: saved.afterMistake?.id ?? null,
      expectedMistakeDigest: saved.afterMistake ? sha256Json(saved.afterMistake) : null,
      previousResult: saved.previousResult,
      previousMistake: saved.previousMistake,
      previousStudentMistake: saved.previousStudentMistake,
      expiresAt: Date.now() + UNDO_TTL_MS,
    });
    await workflow.resultEvent(b.id, saved.row);
    await deleteExportKeys(saved.oldExportKey, saved.oldExportDetailedKey);
    await cleanupRetiredSlices([
      { key: saved.retiredSliceKey, resultId: saved.row.id },
      ...releasedUndo.slices,
    ]);
    await cleanupMistakeFigures([...saved.retiredFigureKeys, ...releasedUndo.figures]);
    const correctionOwners = [b.ownerId, ...(saved.previousStudentMistake ? [saved.previousStudentMistake.ownerId] : [])];
    await cleanupMistakeCorrections([...saved.retiredCorrectionKeys, ...releasedUndo.corrections], correctionOwners);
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
        // 严格通过摘要校验题目结果版本与关联错题状态，绝不覆盖后续改判或错题本订正
        requireState(
          resultVersionDigest(live) === snap.expectedResultDigest,
          '该题之后已有新修改，不能撤销较早的操作',
        );
        if (sub.studentId && sub.studentId !== b.ownerId) {
          await tx.lock('users', sub.studentId);
        }
        const foundCurrent = await findMistakeForResult(tx, b.ownerId, live);
        const currentMistakes = foundCurrent ? [foundCurrent] : [];
        if (snap.expectedMistakeId === null) {
          requireState(currentMistakes.length === 0, '关联错题之后已有新变化，不能撤销该次改判');
        } else {
          const lockedMistake = await tx.lock('mistakes', snap.expectedMistakeId);
          requireState(
            Boolean(
              lockedMistake &&
                currentMistakes.length === 1 &&
                lockedMistake.id === snap.expectedMistakeId &&
                sha256Json(lockedMistake) === snap.expectedMistakeDigest,
            ),
            '关联错题之后已有新订正或编辑，不能撤销该次改判',
          );
        }
        const restoredRow = await tx.put('questionResults', {
          ...snap.previousResult,
          updatedAt: nextUpdatedAt(live.updatedAt),
        });
        const retiredFigureKeys: string[] = [];
        const retiredCorrectionKeys: string[] = [];
        if (snap.previousMistake) {
          const restored = await restoreMistakeSource(tx, snap.previousMistake, restoredRow);
          for (const cm of currentMistakes) {
            if (cm.id !== snap.previousMistake.id) {
              if (cm.figureImageKey) retiredFigureKeys.push(cm.figureImageKey);
              await tx.remove('mistakes', cm.id);
            }
          }
          await tx.put('mistakes', {
            ...restored,
            updatedAt: now(),
          });
        } else {
          for (const cm of currentMistakes) {
            if (cm.figureImageKey) retiredFigureKeys.push(cm.figureImageKey);
            await tx.remove('mistakes', cm.id);
          }
        }
        if (sub.studentId && sub.studentId !== b.ownerId) {
          const foundCurrentStu = await findMistakeForResult(tx, sub.studentId, live);
          const currentStudentMistakes = foundCurrentStu ? [foundCurrentStu] : [];
          if (snap.previousStudentMistake) {
            const restored = await restoreMistakeSource(tx, snap.previousStudentMistake, restoredRow);
            for (const csm of currentStudentMistakes) {
              if (csm.id !== snap.previousStudentMistake.id) {
                if (csm.figureImageKey) retiredFigureKeys.push(csm.figureImageKey);
                retiredCorrectionKeys.push(...collectMistakeCorrectionImageKeys(csm));
                await tx.remove('mistakes', csm.id);
              }
            }
            await tx.put('mistakes', {
              ...restored,
              updatedAt: now(),
            });
          } else {
            const restoredPq = restoredRow.paperQuestionId
              ? await tx.get('paperQuestions', restoredRow.paperQuestionId)
              : undefined;
            await syncReturnedStudentMistake(
              tx,
              b.id,
              sub,
              restoredRow,
              restoredPq,
              retiredFigureKeys,
              retiredCorrectionKeys,
            );
          }
        }
        const { oldExportKey, oldExportDetailedKey } = await recompute(tx, sub);
        const retiredSliceKey =
          live.answerSliceKey && live.answerSliceKey !== restoredRow.answerSliceKey
            ? live.answerSliceKey
            : null;
        return {
          row: restoredRow,
          oldExportKey,
          oldExportDetailedKey,
          retiredFigureKeys,
          retiredCorrectionKeys,
          retiredSliceKey,
        };
      });
      const releasedUndo = deleteUndoKey(req.body.token);
      await workflow.resultEvent(b.id, restored.row);
      await deleteExportKeys(restored.oldExportKey, restored.oldExportDetailedKey);
      await cleanupRetiredSlices([
        { key: restored.retiredSliceKey, resultId: restored.row.id },
        ...releasedUndo.slices,
      ]);
      await cleanupMistakeFigures([...restored.retiredFigureKeys, ...releasedUndo.figures]);
      await cleanupMistakeCorrections(restored.retiredCorrectionKeys, [
        b.ownerId,
        ...(snap.previousStudentMistake ? [snap.previousStudentMistake.ownerId] : []),
      ]);
      return restored.row;
    },
  );
  app.post(
    prefix + '/results/:resultId/resolve-recheck',
    { schema: { params, body: resolveRecheckInput } },
    async (req, reply) => {
      const a = await teacher(req),
        r = exists(await db.get('questionResults', req.params.resultId)),
        { b } = await readSub(a, r.submissionId);
      const saved = await db.transaction(async (tx) => {
        // 全局锁序：batches → submissions → questionResults
        const liveBatch = exists(await tx.lock('batches', b.id));
        own(a, liveBatch.ownerId);
        const sub = exists(await tx.lock('submissions', r.submissionId)),
          live = exists(await tx.lock('questionResults', r.id));
        requireState(sub.status === 'done' && live.status !== 'regrading', '本题正在处理中');
        if (req.body.expectedUpdatedAt !== undefined) {
          requireState(
            live.updatedAt === req.body.expectedUpdatedAt,
            '该题刚刚已被修改，请刷新核对后再处理复核分歧',
          );
        }
        const rc = live.recheck;
        requireState(Boolean(rc && rc.status === 'pending'), '该题当前没有待处理的挑刺复核分歧');

        const previousResult: QuestionResult = structuredClone(live);
        const linkedAsForRc =
          sub.studentId && sub.studentId !== liveBatch.ownerId
            ? (await tx.list('assignmentSubmissions', { submissionId: sub.id }))[0]
            : undefined;
        const isReturnedRcStudentSub = Boolean(
          sub.studentId &&
            sub.studentId !== liveBatch.ownerId &&
            linkedAsForRc &&
            linkedAsForRc.state === 'returned' &&
            linkedAsForRc.studentId === sub.studentId,
        );
        if (isReturnedRcStudentSub && sub.studentId) {
          await tx.lock('users', sub.studentId);
        }
        // 严格按 mistake.id 升序加锁关联错题行再拍快照，防止 PG READ COMMITTED 下并发错题订正被 Undo 覆盖
        const foundRcMistake = await findMistakeForResult(tx, liveBatch.ownerId, live);
        const foundRcStudentMistake =
          isReturnedRcStudentSub && sub.studentId
            ? await findMistakeForResult(tx, sub.studentId, live)
            : undefined;
        const rcMistakeIdsToLock = [
          ...new Set([foundRcMistake?.id, foundRcStudentMistake?.id].filter((mid): mid is string => Boolean(mid))),
        ].sort();
        const rcLockedMistakes = new Map<string, Mistake>();
        for (const mid of rcMistakeIdsToLock) {
          const lm = await tx.lock('mistakes', mid);
          if (lm) rcLockedMistakes.set(mid, lm);
        }
        const existingMistake: Mistake | null = foundRcMistake
          ? (rcLockedMistakes.get(foundRcMistake.id) ?? null)
          : null;
        const previousMistake: Mistake | null = existingMistake ? structuredClone(existingMistake) : null;
        const existingStudentMistake: Mistake | null = foundRcStudentMistake
          ? (rcLockedMistakes.get(foundRcStudentMistake.id) ?? null)
          : null;
        const previousStudentMistake: Mistake | null = existingStudentMistake
          ? structuredClone(existingStudentMistake)
          : null;
        const ts = nextUpdatedAt(live.updatedAt);
        const pqSlotId = live.paperQuestionId ?? live.paperItemId;
        const rawPq = pqSlotId ? await tx.get('paperQuestions', pqSlotId) : undefined;
        const pq = matchingSlot(live.questionId, rawPq);

        let nextRowInput: QuestionResult;
        if (req.body.choice === 'primary') {
          if (live.score === null || live.verdict === 'review') {
            bad('主审尚未给出有效得分与明确判定，无法直接采纳主审，请手动输入得分或采纳复核');
          }
          nextRowInput = {
            ...live,
            status: 'ok',
            teacherOverridden: true,
            recheck: { ...rc!, status: 'adopted_primary', resolvedAt: ts },
            updatedAt: ts,
          };
        } else {
          const liveMaxCents = Math.round(live.maxScore * 100);
          requireState(
            Math.round(rc!.maxScore * 100) === liveMaxCents,
            '本题满分已变更，旧复核建议已失效，请重新批改或手动核对',
          );
          const rcScore = rc!.score;
          // 裁定入口同样校验已持久化复核记录的 verdict/score 数学自洽，防止历史或异常 pending 绕过校验写入矛盾成绩
          requireState(
            (rcScore === null) === (rc!.verdict === 'review'),
            '复核结果判定与分值矛盾，请直接手动核对打分',
          );
          if (rcScore !== null) {
            const rcScoreCents = Math.round(rcScore * 100);
            if (rc!.verdict === 'correct') {
              requireState(
                Math.abs(rcScore - live.maxScore) < 1e-9,
                '复核结果判定与分值矛盾，请直接手动核对打分',
              );
            } else if (rc!.verdict === 'wrong' || rc!.verdict === 'blank') {
              requireState(rcScore === 0, '复核结果判定与分值矛盾，请直接手动核对打分');
            } else if (rc!.verdict === 'partial') {
              requireState(
                live.maxScore > 0 && rcScore > 0 && rcScore < live.maxScore,
                '复核结果判定与分值矛盾，请直接手动核对打分',
              );
            }
            const rcStepSumCents = rc!.stepScores.reduce(
              (acc, s) => acc + Math.round(s.score * 100),
              0,
            );
            const pqPaper = pq ? await tx.get('papers', pq.paperId) : undefined;
            const pqIsFromAutoDraft = isAutoDraftPaper(pqPaper);
            const draftQ =
              (!live.questionId || pq) && (!pq || pqIsFromAutoDraft) && (Boolean(pq) || !pqSlotId) && liveBatch.draftStandard?.status === 'ready'
                ? liveBatch.draftStandard.questions.find(
                    (dq) => normalizeQuestionNo(dq.no) === normalizeQuestionNo(live.questionNo),
                  )
                : undefined;
            const authoritativeRubric =
              pq && !pqIsFromAutoDraft ? pq.rubric : (draftQ?.rubric ?? pq?.rubric);
            let rubricCompatible = true;
            if (rc!.stepScores.length > 0 && authoritativeRubric !== undefined) {
              if (authoritativeRubric.length === 0) {
                // 原题/草稿 rubric 已被清空时，不再采纳带旧 stepId 的过时采分点
                rubricCompatible = !rc!.stepScores.some((s) => Boolean(s.stepId));
              } else {
                const rubById = new Map(authoritativeRubric.map((r) => [r.id, r]));
                const seenIds = new Set<string>();
                rubricCompatible =
                  rc!.stepScores.length === authoritativeRubric.length &&
                  rc!.stepScores.every((s) => {
                    if (!s.stepId || seenIds.has(s.stepId)) return false;
                    const target = rubById.get(s.stepId);
                    if (!target) return false;
                    seenIds.add(s.stepId);
                    return (
                      Math.round(s.maxScore * 100) === Math.round(target.points * 100) &&
                      s.step.trim() === target.step.trim()
                    );
                  });
              }
            }
            const adoptSteps =
              rubricCompatible &&
              rc!.stepScores.length > 0 &&
              rcStepSumCents === rcScoreCents;
            nextRowInput = {
              ...live,
              score: rcScore,
              verdict: rc!.verdict,
              status: 'ok',
              teacherOverridden: true,
              stepScores: adoptSteps ? rc!.stepScores : live.stepScores,
              stepScoresOverridden: adoptSteps
                ? false
                : live.stepScores.length > 0 || rc!.stepScores.length > 0,
              errorTag: rc!.verdict === 'correct' ? null : rc!.errorTag,
              comment: rc!.comment.trim() ? rc!.comment : live.comment,
              wrongExcerptLatex: rc!.verdict === 'correct' ? null : live.wrongExcerptLatex,
              recheck: { ...rc!, status: 'adopted_recheck', resolvedAt: ts },
              updatedAt: ts,
            };
          } else {
            nextRowInput = {
              ...live,
              score: null,
              verdict: 'review',
              status: 'needs_review',
              teacherOverridden: false,
              stepScoresOverridden: live.stepScores.length > 0,
              errorTag: rc!.errorTag,
              comment: rc!.comment.trim() ? rc!.comment : live.comment,
              recheck: { ...rc!, status: 'adopted_recheck', resolvedAt: ts },
              updatedAt: ts,
            };
          }
        }

        const retiredFigureKeys: string[] = [];
        const retiredCorrectionKeys: string[] = [];
        const hasTeacherRegion = (live.answerRegions ?? []).some((reg) => reg.source === 'teacher');
        const hasPositionWarning = Boolean(extractResultPositionWarning(live));
        const nextSliceKey = shouldPersistAnswerSlice(nextRowInput.verdict, nextRowInput.status, {
          hasPositionWarning,
          hasTeacherRegion,
        })
          ? live.answerSliceKey
          : null;
        const retiredSliceKey =
          live.answerSliceKey && live.answerSliceKey !== nextSliceKey ? live.answerSliceKey : null;
        const row = await tx.put('questionResults', {
          ...nextRowInput,
          answerSliceKey: nextSliceKey,
        });
        await syncMistake(tx, liveBatch.ownerId, row, pq, retiredFigureKeys, retiredCorrectionKeys);
        await syncReturnedStudentMistake(
          tx,
          liveBatch.id,
          sub,
          row,
          pq,
          retiredFigureKeys,
          retiredCorrectionKeys,
        );
        const afterMistake = (await findMistakeForResult(tx, liveBatch.ownerId, row)) ?? null;
        const { oldExportKey, oldExportDetailedKey } = await recompute(tx, sub);
        return {
          row,
          oldExportKey,
          oldExportDetailedKey,
          previousResult,
          previousMistake,
          previousStudentMistake,
          afterMistake,
          retiredFigureKeys,
          retiredCorrectionKeys,
          retiredSliceKey,
        };
      });
      const undoToken = randomUUID();
      const releasedUndo = saveUndoSnapshot({
        token: undoToken,
        ownerId: a.id,
        batchId: b.id,
        resultId: saved.row.id,
        expectedResultDigest: resultVersionDigest(saved.row),
        expectedMistakeId: saved.afterMistake?.id ?? null,
        expectedMistakeDigest: saved.afterMistake ? sha256Json(saved.afterMistake) : null,
        previousResult: saved.previousResult,
        previousMistake: saved.previousMistake,
        previousStudentMistake: saved.previousStudentMistake,
        expiresAt: Date.now() + UNDO_TTL_MS,
      });
      await workflow.resultEvent(b.id, saved.row);
      await deleteExportKeys(saved.oldExportKey, saved.oldExportDetailedKey);
      await cleanupRetiredSlices([
        { key: saved.retiredSliceKey, resultId: saved.row.id },
        ...releasedUndo.slices,
      ]);
      await cleanupMistakeFigures([...saved.retiredFigureKeys, ...releasedUndo.figures]);
      const recheckOwners = [
        b.ownerId,
        ...(saved.previousStudentMistake ? [saved.previousStudentMistake.ownerId] : []),
      ];
      await cleanupMistakeCorrections(
        [...saved.retiredCorrectionKeys, ...releasedUndo.corrections],
        recheckOwners,
      );
      return reply.header('X-Undo-Token', undoToken).send(saved.row);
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
      requireState(await canRegrade(tx, liveBatch.paperId, [live]), inconsistentStandard);
      return tx.put('questionResults', {
        ...live,
        status: 'regrading',
        regradeOptions: nextRegradeOptions,
        updatedAt: nextUpdatedAt(live.updatedAt),
      });
    });
    const releasedUndo = invalidateUndoForResult(r.id);
    await cleanupRetiredSlices(releasedUndo.slices);
    await cleanupMistakeFigures(releasedUndo.figures);
    await cleanupMistakeCorrections(releasedUndo.corrections, [b.ownerId]);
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
      const saved = await withLockOrderRetry(() =>
        db.transaction(async (tx) => {
          // 严格全局锁序：batches -> submissions -> questionResults(asc) -> users(asc) -> mistakes(asc)
          const { liveBatch, sub, all: rows } = await lockSubmissionResultsContext(tx, {
            batchId: b.id,
            submissionId: req.params.id,
          });
          own(a, liveBatch.ownerId);
          requireState(sub.status === 'done', '请等待答卷批改完成后再补录题目');
          const normNo = normalizeQuestionNo(req.body.questionNo);
          if (rows.some((r) => normalizeQuestionNo(r.questionNo) === normNo))
            bad(`题号「${req.body.questionNo}」已存在`);
          const qs = liveBatch.paperId
            ? await tx.list('paperQuestions', { paperId: liveBatch.paperId })
            : [];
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
          if (sub.pageCount > 0 && req.body.page > sub.pageCount) {
            bad(`补录页码(${req.body.page})超出原卷总页数(${sub.pageCount})`);
          }
          const validatedPage = req.body.page;
          const linkedItem = matchedQ ? await tx.get('paperItems', matchedQ.id) : undefined;
          const row = await tx.put('questionResults', {
            id: randomUUID(),
            submissionId: sub.id,
            paperQuestionId: matchedQ?.id ?? null,
            questionId: matchedQ?.questionId ?? null,
            paperItemId: linkedItem?.id ?? null,
            orderIndex: rows.length,
            questionNo: req.body.questionNo,
            page: validatedPage,
            pages: [validatedPage],
            anchorY: req.body.anchorY ?? null,
            verdict,
            score,
            maxScore: req.body.maxScore,
            status,
            studentAnswerLatex: req.body.studentAnswerLatex ?? '',
            studentSteps: [],
            stepScores: [],
            stepScoresOverridden: false,
            errorTag: null,
            comment: req.body.comment ?? (autoRegrade ? '教师补录漏题，等待 AI 定向批改' : ''),
            wrongExcerptLatex: null,
            teacherOverridden: !autoRegrade,
            aiMeta: null,
            regradeOptions: autoRegradeRequestId ? { requestId: autoRegradeRequestId } : null,
            updatedAt: now(),
          });
          await prelockUsersAndMistakesForResultSync(tx, {
            teacherOwnerId: liveBatch.ownerId,
            studentId: sub.studentId,
            resultIds: [row.id],
            questionIds: [row.questionId, matchedQ?.questionId],
          });
          const retiredFigureKeys: string[] = [];
          const retiredCorrectionKeys: string[] = [];
          await syncMistake(tx, liveBatch.ownerId, row, matchedQ, retiredFigureKeys, retiredCorrectionKeys);
          await syncReturnedStudentMistake(
            tx,
            liveBatch.id,
            sub,
            row,
            matchedQ,
            retiredFigureKeys,
            retiredCorrectionKeys,
          );
          const { oldExportKey, oldExportDetailedKey } = await recompute(tx, sub);
          return {
            row,
            oldExportKey,
            oldExportDetailedKey,
            requestId: autoRegradeRequestId,
            retiredFigureKeys,
            retiredCorrectionKeys,
            batchOwnerId: liveBatch.ownerId,
          };
        }),
      );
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
        await deleteExportKeys(saved.oldExportKey, saved.oldExportDetailedKey);
        await cleanupMistakeFigures(saved.retiredFigureKeys);
        await cleanupRetiredMistakeCorrectionKeys(storage, saved.retiredCorrectionKeys);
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
      const saved = await withLockOrderRetry(() =>
        db.transaction(async (tx) => {
          // 严格全局锁序：batches -> submissions -> questionResults(asc) -> users(asc) -> mistakes(asc)
          const { liveBatch, sub, all } = await lockSubmissionResultsContext(tx, {
            batchId: b.id,
            submissionId: target.submissionId,
          });
          own(a, liveBatch.ownerId);
          const live = exists(all.find((x) => x.id === target.id));
          requireState(sub.status === 'done' && live.status !== 'regrading', '本题正在处理中，暂不可拆分');
          const otherNos = new Set(
            all.filter((x) => x.id !== live.id).map((x) => normalizeQuestionNo(x.questionNo)),
          );
          const seen = new Set<string>();
          const qs = liveBatch.paperId
            ? await tx.list('paperQuestions', { paperId: liveBatch.paperId })
            : [];
          const qByNo = new Map(qs.map((q) => [normalizeQuestionNo(q.no), q]));
          for (const p of req.body.parts) {
            const norm = normalizeQuestionNo(p.questionNo);
            if (otherNos.has(norm) || seen.has(norm)) bad(`拆出题号「${p.questionNo}」与现有题号重复`);
            seen.add(norm);
            if (p.score != null && p.score > p.maxScore) bad(`题号「${p.questionNo}」得分不得大于满分`);
            if (p.page !== undefined && sub.pageCount > 0 && p.page > sub.pageCount) {
              bad(`题号「${p.questionNo}」页码(${p.page})超出原卷总页数(${sub.pageCount})`);
            }
          }
          const idx = all.findIndex((x) => x.id === live.id);
          const shift = req.body.parts.length - 1;
          // 阶段 1：完成全部 questionResults 重排与拆出写入（全程不触碰 users / mistakes）
          for (let i = all.length - 1; i > idx; i--) {
            await tx.put('questionResults', {
              ...all[i],
              orderIndex: all[i].orderIndex + shift,
              updatedAt: nextUpdatedAt(all[i].updatedAt),
            });
          }
          const createdEntries: Array<{ row: QuestionResult; matchedQ: PaperQuestion | undefined }> = [];
          const retiredFigureKeys: string[] = [];
          const retiredCorrectionKeys: string[] = [];
          const retiredSliceKey = live.answerSliceKey ?? null;
          for (let i = 0; i < req.body.parts.length; i++) {
            const part = req.body.parts[i];
            const isFirst = i === 0;
            const matchedQ = qByNo.get(normalizeQuestionNo(part.questionNo));
            const autoRegrade = req.body.autoRegrade;
            const score =
              part.score !== undefined
                ? part.score
                : autoRegrade
                  ? null
                  : isFirst
                    ? Math.min(live.score ?? 0, part.maxScore)
                    : null;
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
            const sourceUnlocated = isUnlocatedMissedResult(live);
            const inheritedNorm = sourceUnlocated
              ? null
              : normalizeResultPages(
                  live.page,
                  live.pages.length ? live.pages : [live.page],
                  sub.pageCount,
                  live.anchorY,
                );
            const partPage = part.page !== undefined ? part.page : (inheritedNorm?.page ?? live.page);
            const partPages =
              part.page !== undefined ? [part.page] : inheritedNorm ? inheritedNorm.pages : [];
            const partAnchorY =
              part.anchorY !== undefined
                ? part.anchorY
                : part.page !== undefined
                  ? part.page === live.page
                    ? live.anchorY
                    : null
                  : (inheritedNorm?.anchorY ?? null);
            const linkedItem = matchedQ ? await tx.get('paperItems', matchedQ.id) : undefined;
            const row = await tx.put('questionResults', {
              id: isFirst ? live.id : randomUUID(),
              submissionId: sub.id,
              paperQuestionId: matchedQ?.id ?? null,
              questionId: matchedQ?.questionId ?? null,
              paperItemId: linkedItem?.id ?? null,
              orderIndex: idx + i,
              questionNo: part.questionNo,
              page: partPage,
              pages: partPages,
              anchorY: partAnchorY,
              verdict,
              score,
              maxScore: part.maxScore,
              status,
              studentAnswerLatex: part.studentAnswerLatex ?? (isFirst ? live.studentAnswerLatex : ''),
              studentSteps: isFirst ? live.studentSteps : [],
              stepScores: [],
              stepScoresOverridden: false,
              errorTag: isFirst && verdict !== 'correct' ? live.errorTag : null,
              comment: part.comment ?? (isFirst ? live.comment : ''),
              wrongExcerptLatex: isFirst ? live.wrongExcerptLatex : null,
              teacherOverridden: !autoRegrade,
              aiMeta: isFirst ? live.aiMeta : null,
              regradeOptions: partRequestId ? { requestId: partRequestId } : null,
              updatedAt: isFirst ? nextUpdatedAt(live.updatedAt) : now(),
            });
            createdEntries.push({ row, matchedQ });
          }

          // 阶段 2：统一按 users(asc) -> mistakes(asc) 预锁后再同步全部教师与学生错题
          await prelockUsersAndMistakesForResultSync(tx, {
            teacherOwnerId: liveBatch.ownerId,
            studentId: sub.studentId,
            resultIds: [live.id, ...createdEntries.map((e) => e.row.id)],
            questionIds: [
              live.questionId,
              ...createdEntries.flatMap((e) => [e.row.questionId, e.matchedQ?.questionId]),
            ],
          });
          for (const { row, matchedQ } of createdEntries) {
            const [resolvedRow] = await withHistoricalIds(tx, [row]);
            await syncMistake(
              tx,
              liveBatch.ownerId,
              resolvedRow,
              matchedQ,
              retiredFigureKeys,
              retiredCorrectionKeys,
            );
            await syncReturnedStudentMistake(
              tx,
              liveBatch.id,
              sub,
              resolvedRow,
              matchedQ,
              retiredFigureKeys,
              retiredCorrectionKeys,
            );
          }

          const { oldExportKey, oldExportDetailedKey } = await recompute(tx, sub);
          return {
            rows: createdEntries.map((e) => e.row),
            oldExportKey,
            oldExportDetailedKey,
            retiredFigureKeys,
            retiredCorrectionKeys,
            retiredSliceKey,
            batchOwnerId: liveBatch.ownerId,
          };
        }),
      );
      const releasedUndo = invalidateUndoForResult(target.id);
      await cleanupRetiredSlices([
        { key: saved.retiredSliceKey, resultId: target.id },
        ...releasedUndo.slices,
      ]);
      await cleanupMistakeFigures([...saved.retiredFigureKeys, ...releasedUndo.figures]);
      await cleanupMistakeCorrections(
        [...saved.retiredCorrectionKeys, ...releasedUndo.corrections],
        [saved.batchOwnerId],
      );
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
            await deleteExportKeys(saved.oldExportKey, saved.oldExportDetailedKey);
            throw err;
          }
        }
      }
      await deleteExportKeys(saved.oldExportKey, saved.oldExportDetailedKey);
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
      const saved = await withLockOrderRetry(() =>
        db.transaction(async (tx) => {
          // 严格全局锁序：batches -> submissions -> questionResults(asc) -> users(asc) -> mistakes(asc)
          const { liveBatch, sub, all } = await lockSubmissionResultsContext(tx, {
            batchId: b.id,
            submissionId: req.params.id,
          });
          own(a, liveBatch.ownerId);
          requireState(sub.status === 'done', '请等待答卷批改完成后再合并题目');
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
          const locatedSources = picked.filter((r) => !isUnlocatedMissedResult(r));
          const mergedPageNorm =
            locatedSources.length === 0
              ? { page: first.page, pages: [] as number[], anchorY: null }
              : normalizeResultPages(
                  locatedSources[0].page,
                  locatedSources.flatMap((r) => (r.pages.length ? r.pages : [r.page])),
                  sub.pageCount,
                  locatedSources[0].anchorY,
                );
          const mergedStudentSteps = picked.flatMap((r) => r.studentSteps);
          if (mergedStudentSteps.length > 60) {
            bad(`合并后学生手写步骤总数（${mergedStudentSteps.length}）超过上限 60 条，请先精简后再合并`);
          }
          const mergedStepsChars = mergedStudentSteps.reduce((sum, s) => sum + s.length, 0);
          if (mergedStepsChars > STUDENT_STEPS_MAX_TOTAL_CHARS) {
            bad(
              `合并后学生手写步骤总字数（${mergedStepsChars}）超过上限 ${STUDENT_STEPS_MAX_TOTAL_CHARS} 字，请先精简后再合并`,
            );
          }
          const mergedStepScores = picked.flatMap((r) => r.stepScores);
          if (mergedStepScores.length > 30) {
            bad(`合并后过程分采分点总数（${mergedStepScores.length}）超过上限 30 条，请先精简后再合并`);
          }
          const allocatedStepIds = allocateUniqueIds(mergedStepScores.map((step) => step.stepId));
          const normalizedMergedStepScores = mergedStepScores.map((step, idx) => ({
            ...step,
            stepId: allocatedStepIds[idx],
          }));
          const mergedStepScoreSum =
            Math.round(normalizedMergedStepScores.reduce((sum, s) => sum + s.score, 0) * 100) / 100;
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
          const retiredFigureKeys: string[] = [];
          const retiredCorrectionKeys: string[] = [];
          const retiredSlices: ReleasedSliceEntry[] = [];
          for (const r of picked) {
            if (r.answerSliceKey) {
              retiredSlices.push({ key: r.answerSliceKey, resultId: r.id });
            }
          }
          const mergedAnswerRegions: QuestionResult['answerRegions'] = [];
          const seenRegionKeys = new Set<string>();
          for (const r of picked) {
            for (const reg of r.answerRegions ?? []) {
              const rk = `${reg.page}:${reg.bbox.join(',')}:${reg.kind}`;
              if (seenRegionKeys.has(rk)) continue;
              seenRegionKeys.add(rk);
              mergedAnswerRegions.push(reg);
              if (mergedAnswerRegions.length >= 20) break;
            }
            if (mergedAnswerRegions.length >= 20) break;
          }

          const qs = liveBatch.paperId
            ? await tx.list('paperQuestions', { paperId: liveBatch.paperId })
            : [];
          const matchedQ = qs.find((q) => normalizeQuestionNo(q.no) === normNo);
          const linkedItem = matchedQ ? await tx.get('paperItems', matchedQ.id) : undefined;

          // 先完成被保留行合并写入与其余行 orderIndex 重排（全部 questionResults 行锁已于入口按升序持有）
          const merged = await tx.put('questionResults', {
            ...first,
            questionNo: targetNo,
            paperQuestionId: matchedQ?.id ?? first.paperQuestionId,
            questionId: matchedQ?.questionId ?? first.questionId,
            paperItemId: linkedItem?.id ?? first.paperItemId,
            page: mergedPageNorm.page,
            pages: mergedPageNorm.pages,
            anchorY: mergedPageNorm.anchorY,
            answerRegions: mergedAnswerRegions,
            answerSliceKey: null,
            maxScore,
            score: scoreSum,
            verdict,
            status,
            studentAnswerLatex: picked
              .map((r) => r.studentAnswerLatex)
              .filter(Boolean)
              .join('\n'),
            studentSteps: mergedStudentSteps,
            stepScores: normalizedMergedStepScores,
            stepScoresOverridden:
              normalizedMergedStepScores.length > 0 &&
              (picked.some((r) => r.stepScoresOverridden) ||
                picked.some(
                  (r) => r.stepScores.length === 0 && (r.score === null || r.score > 0 || r.maxScore > 0),
                ) ||
                scoreSum === null ||
                Math.abs(scoreSum - mergedStepScoreSum) > 0.01),
            errorTag: verdict === 'correct' ? null : (picked.find((r) => r.errorTag)?.errorTag ?? null),
            comment: picked
              .map((r) => r.comment)
              .filter(Boolean)
              .join('；'),
            wrongExcerptLatex: picked.map((r) => r.wrongExcerptLatex).filter(Boolean).join('\n') || null,
            recheck: null,
            teacherOverridden: true,
            updatedAt: nextUpdatedAt(first.updatedAt),
          });

          const restIdSet = new Set(rest.map((r) => r.id));
          const remainingAfterMerge = all
            .filter((r) => !restIdSet.has(r.id))
            .map((r) => (r.id === merged.id ? merged : r))
            .sort(byOrder);
          for (const [idx, row] of remainingAfterMerge.entries()) {
            if (row.orderIndex !== idx) {
              await tx.put('questionResults', {
                ...row,
                orderIndex: idx,
                updatedAt: nextUpdatedAt(row.updatedAt),
              });
            }
          }

          // 统一按 users(asc) -> mistakes(asc) 预锁后再清理多余题错题并同步合并结果错题
          await prelockUsersAndMistakesForResultSync(tx, {
            teacherOwnerId: liveBatch.ownerId,
            studentId: sub.studentId,
            resultIds: picked.map((r) => r.id),
            questionIds: [...picked.map((r) => r.questionId), matchedQ?.questionId],
          });
          // 删教师错题 M_t 前先解析保留历史 questionId 线索，防止 removeStudentMistakesForResult 漏清归并学生错题
          const resolvedRest = await withHistoricalIds(tx, rest);
          for (const r of resolvedRest) {
            await syncMistake(
              tx,
              liveBatch.ownerId,
              { ...r, verdict: 'correct' },
              undefined,
              retiredFigureKeys,
              retiredCorrectionKeys,
            );
            await removeStudentMistakesForResult(
              tx,
              sub,
              liveBatch.ownerId,
              r,
              retiredFigureKeys,
              retiredCorrectionKeys,
            );
            await tx.remove('questionResults', r.id);
          }
          await syncMistake(tx, liveBatch.ownerId, merged, matchedQ, retiredFigureKeys, retiredCorrectionKeys);
          await syncReturnedStudentMistake(
            tx,
            liveBatch.id,
            sub,
            merged,
            matchedQ,
            retiredFigureKeys,
            retiredCorrectionKeys,
          );

          const { oldExportKey, oldExportDetailedKey } = await recompute(tx, sub);
          return {
            row: merged,
            oldExportKey,
            oldExportDetailedKey,
            retiredFigureKeys,
            retiredCorrectionKeys,
            retiredSlices,
            batchOwnerId: liveBatch.ownerId,
          };
        }),
      );
      const releasedUndoFigures: string[] = [];
      const releasedUndoCorrections: string[] = [];
      const releasedUndoSlices: ReleasedSliceEntry[] = [];
      for (const rid of uniqueIds) {
        const rel = invalidateUndoForResult(rid);
        releasedUndoFigures.push(...rel.figures);
        releasedUndoCorrections.push(...rel.corrections);
        releasedUndoSlices.push(...rel.slices);
      }
      await workflow.resultEvent(b.id, saved.row);
      await deleteExportKeys(saved.oldExportKey, saved.oldExportDetailedKey);
      await cleanupRetiredSlices([...saved.retiredSlices, ...releasedUndoSlices]);
      await cleanupMistakeFigures([...saved.retiredFigureKeys, ...releasedUndoFigures]);
      await cleanupMistakeCorrections(
        [...saved.retiredCorrectionKeys, ...releasedUndoCorrections],
        [saved.batchOwnerId],
      );
      return saved.row;
    },
  );
  app.delete(prefix + '/results/:resultId', { schema: { params } }, async (req, reply) => {
    const a = await teacher(req),
      target = exists(await db.get('questionResults', req.params.resultId)),
      { b } = await readSub(a, target.submissionId);
    const cleaned = await withLockOrderRetry(() =>
      db.transaction(async (tx) => {
        // 严格全局锁序：batches -> submissions -> questionResults(asc) -> users(asc) -> mistakes(asc)
        const { liveBatch, sub, all } = await lockSubmissionResultsContext(tx, {
          batchId: b.id,
          submissionId: target.submissionId,
        });
        own(a, liveBatch.ownerId);
        const live = exists(all.find((x) => x.id === target.id));
        requireState(sub.status === 'done' && live.status !== 'regrading', '本题正在处理中');
        const retiredFigureKeys: string[] = [];
        const retiredCorrectionKeys: string[] = [];
        const retiredSliceKey = live.answerSliceKey;

        // 先对保留行重排 orderIndex（全部 questionResults 锁已于入口按升序持有，绝不出现 mistakes -> questionResults 逆序）
        const remaining = all.filter((row) => row.id !== live.id).sort(byOrder);
        for (const [idx, row] of remaining.entries()) {
          if (row.orderIndex !== idx) {
            await tx.put('questionResults', {
              ...row,
              orderIndex: idx,
              updatedAt: nextUpdatedAt(row.updatedAt),
            });
          }
        }

        // 统一按 users(asc) -> mistakes(asc) 预锁后再清理关联错题并删除目标结果行
        await prelockUsersAndMistakesForResultSync(tx, {
          teacherOwnerId: liveBatch.ownerId,
          studentId: sub.studentId,
          resultIds: [live.id],
          questionIds: [live.questionId],
        });
        // 删教师错题 M_t 前先解析保留历史 questionId 线索，确保同步清理学生归并错题 M_s
        const [resolvedLive] = await withHistoricalIds(tx, [live]);
        await syncMistake(
          tx,
          liveBatch.ownerId,
          { ...resolvedLive, verdict: 'correct' },
          undefined,
          retiredFigureKeys,
          retiredCorrectionKeys,
        );
        await removeStudentMistakesForResult(
          tx,
          sub,
          liveBatch.ownerId,
          resolvedLive,
          retiredFigureKeys,
          retiredCorrectionKeys,
        );
        await tx.remove('questionResults', live.id);

        const { oldExportKey, oldExportDetailedKey } = await recompute(tx, sub);
        return {
          oldExportKey,
          oldExportDetailedKey,
          retiredFigureKeys,
          retiredCorrectionKeys,
          retiredSliceKey,
          batchOwnerId: liveBatch.ownerId,
        };
      }),
    );
    const releasedUndo = invalidateUndoForResult(target.id);
    await deleteExportKeys(cleaned.oldExportKey, cleaned.oldExportDetailedKey);
    await cleanupRetiredSlices([
      { key: cleaned.retiredSliceKey, resultId: target.id },
      ...releasedUndo.slices,
    ]);
    await cleanupMistakeFigures([...cleaned.retiredFigureKeys, ...releasedUndo.figures]);
    await cleanupMistakeCorrections(
      [...cleaned.retiredCorrectionKeys, ...releasedUndo.corrections],
      [cleaned.batchOwnerId],
    );
    return reply.code(204).send();
  });
}
