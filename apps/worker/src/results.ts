import { randomUUID } from 'node:crypto';
import {
  DOCUMENT_BYTES,
  LOCAL_EMBEDDING_SPACE,
  localTextEmbedding1536,
  naturalQuestionCompare,
  normalizeLatexForSearch,
  pageKey,
  writeTempFileToStorage,
} from '@hongbi/grading-core';
import type { StorageAdapter } from '@hongbi/grading-core';
import { paperTex } from '@hongbi/pi-grader';
import { allocateUniqueIds, computeQuestionFingerprint, normalizeQuestionNo } from '@hongbi/schema';
import type {
  Batch,
  Mistake,
  Paper,
  PaperQuestion,
  PaperSourceKind,
  QuestionResult,
  Submission,
} from '@hongbi/schema';
import { Conflict, countRows, isFigureKeyReferencedInJsonb, listIn } from '@hongbi/db';
import type { Repositories } from '@hongbi/db';
import { resolveMistakeSource, withHistoricalIds } from './question-history.js';
export const now = () => new Date().toISOString();
export const nextUpdatedAt = (previousIso?: string | null) => {
  const currentMs = Date.now();
  const prevMs = previousIso ? Date.parse(previousIso) : Number.NaN;
  const nextMs = Number.isFinite(prevMs) && currentMs <= prevMs ? prevMs + 1 : currentMs;
  return new Date(nextMs).toISOString();
};
export const byOrder = <T extends { orderIndex: number }>(a: T, b: T) => a.orderIndex - b.orderIndex;
export const questionMap = (qs: PaperQuestion[]) => new Map(qs.map((q) => [normalizeQuestionNo(q.no), q]));
/**
 * Delete retired figure objects only after the DB transaction has committed,
 * and only when no remaining question pool row, paper question, mistake,
 * JSONB sub-figure (parts / structuredOptions), or caller-retained snapshot still references the key.
 */
export async function cleanupRetiredMistakeFigureKeys(
  db: Repositories,
  storage: StorageAdapter,
  candidateKeys: Iterable<string | null | undefined>,
  retainedKeys?: ReadonlySet<string>,
) {
  const uniqueKeys = [...new Set([...candidateKeys].filter((k): k is string => Boolean(k)))].filter(
    (k) => !retainedKeys?.has(k),
  );
  if (!uniqueKeys.length) return;
  for (const key of uniqueKeys) {
    if ((await countRows(db, 'questions', { figureImageKey: key })) > 0) continue;
    if ((await countRows(db, 'paperQuestions', { figureImageKey: key })) > 0) continue;
    if ((await countRows(db, 'mistakes', { figureImageKey: key })) > 0) continue;
    if (await isFigureKeyReferencedInJsonb(db, key)) continue;
    await storage.delete(key).catch(() => {});
  }
}

export const cleanupRetiredQuestionFigureKeys = cleanupRetiredMistakeFigureKeys;

export function collectQuestionFigureKeys(
  q:
    | {
        figureImageKey?: string | null;
        structuredOptions?: ReadonlyArray<{ figureImageKey?: string | null }> | null;
        parts?: ReadonlyArray<{
          figureImageKey?: string | null;
          structuredOptions?: ReadonlyArray<{ figureImageKey?: string | null }> | null;
        }> | null;
      }
    | null
    | undefined,
): string[] {
  if (!q) return [];
  const keys: string[] = [];
  if (q.figureImageKey) keys.push(q.figureImageKey);
  for (const opt of q.structuredOptions ?? []) {
    if (opt.figureImageKey) keys.push(opt.figureImageKey);
  }
  for (const part of q.parts ?? []) {
    if (part.figureImageKey) keys.push(part.figureImageKey);
    for (const opt of part.structuredOptions ?? []) {
      if (opt.figureImageKey) keys.push(opt.figureImageKey);
    }
  }
  return keys;
}

export function collectMistakeCorrectionImageKeys(
  m: Pick<Mistake, 'corrections'> | null | undefined,
): string[] {
  if (!m) return [];
  return m.corrections.map((c) => c.imageKey).filter((k): k is string => Boolean(k));
}

export async function cleanupRetiredMistakeCorrectionKeys(
  storage: StorageAdapter,
  candidateKeys: Iterable<string | null | undefined>,
  retainedKeys?: ReadonlySet<string>,
) {
  const uniqueKeys = [...new Set([...candidateKeys].filter((k): k is string => Boolean(k)))].filter(
    (k) => !retainedKeys?.has(k),
  );
  if (!uniqueKeys.length) return;
  for (const key of uniqueKeys) {
    await storage.delete(key).catch(() => {});
  }
}

async function shouldAutoLocalEmbed(db: Repositories, ownerId: string): Promise<boolean> {
  const owner = await db.get('users', ownerId);
  if (!owner || owner.disabled) return false;
  const mode = owner.prefs.embeddingMode ?? 'auto';
  if (mode === 'off' || mode === 'provider') return false;
  if (mode === 'local') return true;

  // 严格与 resolveEmbeddingTarget / modelFor(..., 'embedding') 保持同一优先级语义：仅看 embeddingProviderId -> providerId
  const candidateIds = [owner.prefs.embeddingProviderId, owner.prefs.providerId];
  const seen = new Set<string>();
  for (const pid of candidateIds) {
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    const p = await db.get('providers', pid);
    if (!p || (p.ownerId !== ownerId && !p.shared)) continue;
    const creator = await db.get('users', p.ownerId);
    if (!creator || creator.disabled) continue;
    return !p.embeddingModel;
  }

  // 若未配置个人引擎，对全角色与 modelFor 对齐检查全校有效 shared 引擎
  const shared = await db.list('providers', { shared: true });
  const activeShared: Array<{ embeddingModel: string | null; isAdmin: boolean; createdAt: string; id: string }> = [];
  for (const p of shared) {
    if (!p.shared) continue;
    const creator = await db.get('users', p.ownerId);
    if (!creator || creator.disabled) continue;
    activeShared.push({
      embeddingModel: p.embeddingModel,
      isAdmin: creator.role === 'admin',
      createdAt: p.createdAt,
      id: p.id,
    });
  }
  activeShared.sort((a, b) => {
    const aEmbed = a.embeddingModel ? 0 : 1;
    const bEmbed = b.embeddingModel ? 0 : 1;
    if (aEmbed !== bEmbed) return aEmbed - bEmbed;
    const aAdmin = a.isAdmin ? 0 : 1;
    const bAdmin = b.isAdmin ? 0 : 1;
    if (aAdmin !== bAdmin) return aAdmin - bAdmin;
    const timeDiff = b.createdAt.localeCompare(a.createdAt);
    if (timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });
  if (activeShared.length > 0) {
    return !activeShared[0].embeddingModel;
  }
  return true;
}

export function isAutoDraftPaper(
  paper: Pick<Paper, 'sourceKind' | 'sourceFiles'> | null | undefined,
): boolean {
  return Boolean(paper && paper.sourceKind === 'draft' && paper.sourceFiles.length === 0);
}

export async function hasFormalPaper(
  db: Repositories,
  batch: Pick<Batch, 'paperId'> | null | undefined,
): Promise<boolean> {
  if (!batch?.paperId) return false;
  const paper = await db.get('papers', batch.paperId);
  return Boolean(paper && !isAutoDraftPaper(paper));
}

export async function findMistakeForResult(
  db: Repositories,
  ownerId: string,
  result: Pick<QuestionResult, 'id' | 'questionId'>,
): Promise<Mistake | undefined> {
  const byResult = await db.list('mistakes', { ownerId, questionResultId: result.id });
  if (byResult[0]) return byResult[0];
  const owner = await db.get('users', ownerId);
  if (owner?.role === 'student' && result.questionId) {
    const byQuestion = await db.list('mistakes', { ownerId, questionId: result.questionId });
    const withHistory = byQuestion.find((m) => (m.historyResultIds ?? []).includes(result.id));
    return withHistory ?? byQuestion[0];
  }
  return undefined;
}

export async function cleanupOrphanedAutoDraftPaper(
  tx: Repositories,
  oldPaperId: string | null | undefined,
  excludingBatchId: string,
  stamp: string,
  retiredFigureKeys?: string[],
): Promise<void> {
  if (!oldPaperId) return;
  const oldPaper = await tx.lock('papers', oldPaperId);
  if (!oldPaper || !isAutoDraftPaper(oldPaper)) return;
  const otherBatches = (await tx.list('batches', { paperId: oldPaperId })).filter(
    (b) => b.id !== excludingBatchId,
  );
  if (otherBatches.length > 0) return;

  const [oldItems, oldPqs] = await Promise.all([
    tx.list('paperItems', { paperId: oldPaperId }),
    tx.list('paperQuestions', { paperId: oldPaperId }),
  ]);
  for (const pq of oldPqs) {
    retiredFigureKeys?.push(...collectQuestionFigureKeys(pq));
  }
  const usageDec = new Map<string, number>();
  const refQids = oldItems.length > 0 ? oldItems.map((i) => i.questionId) : oldPqs.map((p) => p.questionId);
  for (const qid of refQids) {
    if (!qid) continue;
    usageDec.set(qid, (usageDec.get(qid) ?? 0) + 1);
  }
  await tx.remove('papers', oldPaperId);

  for (const qid of [...usageDec.keys()].sort()) {
    const liveQ = await tx.lock('questions', qid);
    if (!liveQ) continue;
    const dec = usageDec.get(qid) ?? 0;
    const nextCount = Math.max(0, liveQ.usageCount - dec);
    if (
      liveQ.poolStatus === 'incomplete' &&
      (await countRows(tx, 'paperItems', { questionId: qid })) === 0 &&
      (await countRows(tx, 'questionResults', { questionId: qid })) === 0 &&
      (await countRows(tx, 'mistakes', { questionId: qid })) === 0
    ) {
      retiredFigureKeys?.push(...collectQuestionFigureKeys(liveQ));
      await tx.remove('questions', qid);
      continue;
    }
    if (nextCount !== liveQ.usageCount) {
      await tx.put('questions', { ...liveQ, usageCount: nextCount, updatedAt: stamp });
    }
  }
}

function normalizeHistoryResultIds(rawIds: readonly (string | null | undefined)[]): string[] {
  const dedup: string[] = [];
  const seen = new Set<string>();
  for (const rid of rawIds) {
    if (!rid || seen.has(rid)) continue;
    seen.add(rid);
    dedup.push(rid);
  }
  return dedup.length > 100 ? dedup.slice(-100) : dedup;
}

function extractMistakeHistory(m: Mistake): string[] {
  const hist = m.historyResultIds ?? [];
  if (hist.length > 0) {
    return normalizeHistoryResultIds([
      ...hist,
      ...(m.questionResultId && !hist.includes(m.questionResultId) ? [m.questionResultId] : []),
    ]);
  }
  return m.questionResultId ? [m.questionResultId] : [];
}

export async function syncMistake(
  db: Repositories,
  ownerId: string,
  result: QuestionResult,
  question?: PaperQuestion,
  retiredFigureKeys?: string[],
  retiredCorrectionKeys?: string[],
  autoLocalEmbed?: boolean,
  croppedFigureKey?: string | null,
  hideAnalysis = false,
) {
  const owner = await db.get('users', ownerId);
  const isStudentDedupe = owner?.role === 'student';

  // 学生错题跨卷按 (ownerId, questionId) 去重归并：先锁 users(studentId) 串行化跨批次并发发还/改判，
  // 杜绝无条件双插重复错题（严格满足全局锁序 ... -> submissions -> users -> mistakes）。
  if (isStudentDedupe) {
    await db.lock('users', ownerId);
  }

  const byResult = await db.list('mistakes', { ownerId, questionResultId: result.id });
  if (!result.questionId && !byResult[0]?.questionId) {
    [result] = await withHistoricalIds(db, [result]);
  }
  const effectiveQuestionId = result.questionId ?? byResult[0]?.questionId ?? question?.questionId ?? null;
  const byQuestion =
    isStudentDedupe && effectiveQuestionId
      ? await db.list('mistakes', { ownerId, questionId: effectiveQuestionId })
      : [];
  const candidateIds = [...new Set([...byQuestion.map((m) => m.id), ...byResult.map((m) => m.id)])].sort();
  const lockedCandidates: Mistake[] = [];
  for (const cid of candidateIds) {
    const locked = await db.lock('mistakes', cid);
    if (locked) lockedCandidates.push(locked);
  }

  if (!isStudentDedupe) {
    // 教师错题按 (ownerId, questionResultId) 逐份答卷独立建档（仍写入权威 questionId），
    // 绝不跨全班不同学生互相覆盖，也绝不按 questionId 误删教师手动错题（questionResultId === null）。
    const existing = lockedCandidates.find((m) => m.questionResultId === result.id);
    if (!['wrong', 'partial', 'blank'].includes(result.verdict)) {
      if (result.verdict === 'correct' && existing) {
        if (existing.figureImageKey) retiredFigureKeys?.push(existing.figureImageKey);
        if (retiredCorrectionKeys) {
          retiredCorrectionKeys.push(...collectMistakeCorrectionImageKeys(existing));
        }
        await db.remove('mistakes', existing.id);
      }
      return;
    }

    const { original, paperQuestionId, previous } = await resolveMistakeSource(db, result, question, existing);
    const stem = original?.stemLatex ?? (previous?.stemLatex || result.wrongExcerptLatex) ?? '';
    const analysisLatex = hideAnalysis
      ? ''
      : original?.analysisLatex || previous?.analysisLatex || result.comment;
    const figureSvg = original ? original.figureSvg : (previous?.figureSvg ?? null);
    let figureImageKey: string | null;
    let figureMode: Mistake['figureMode'];
    if (original && (original.figureImageKey || original.figureSvg || !croppedFigureKey)) {
      figureImageKey = original.figureImageKey ?? null;
      figureMode = original.figureMode ?? 'auto';
      if (previous?.figureImageKey && previous.figureImageKey !== figureImageKey) {
        retiredFigureKeys?.push(previous.figureImageKey);
      }
    } else if (croppedFigureKey) {
      if (previous?.figureImageKey && previous.figureImageKey !== croppedFigureKey) {
        retiredFigureKeys?.push(previous.figureImageKey);
      }
      figureImageKey = croppedFigureKey;
      figureMode = 'image';
    } else {
      figureImageKey = previous?.figureImageKey ?? null;
      figureMode = previous?.figureMode ?? 'auto';
    }
    const normalizedText = normalizeLatexForSearch(stem, original?.knowledgePoints);
    const textUnchanged = previous?.normalizedText === normalizedText;
    const useLocal = !textUnchanged
      ? (autoLocalEmbed ?? (await shouldAutoLocalEmbed(db, ownerId)))
      : false;
    const embedding = textUnchanged
      ? previous.embedding
      : useLocal
        ? localTextEmbedding1536(normalizedText || stem)
        : null;
    const embeddingSpace = textUnchanged
      ? previous.embeddingSpace
      : useLocal
        ? LOCAL_EMBEDDING_SPACE
        : '';
    return db.put('mistakes', {
      ...previous,
      id: previous?.id ?? randomUUID(),
      ownerId,
      questionResultId: result.id,
      paperQuestionId,
      questionId: effectiveQuestionId ?? previous?.questionId ?? null,
      attemptCount: 1,
      historyResultIds: [result.id],
      title: previous?.title ?? '第 ' + result.questionNo + ' 题',
      stemLatex: stem,
      studentWrongLatex: result.studentAnswerLatex,
      analysisLatex,
      figureSvg,
      figureImageKey,
      figureMode,
      mastered: previous?.mastered ?? false,
      normalizedText,
      embedding,
      embeddingSpace,
      createdAt: previous?.createdAt ?? now(),
      updatedAt: now(),
    });
  }

  // 学生错题：按 (studentId, questionId) 跨已发还考试去重归并
  const questionMatch = effectiveQuestionId
    ? lockedCandidates.find((m) => m.questionId === effectiveQuestionId)
    : undefined;
  const resultMatch = lockedCandidates.find((m) => m.questionResultId === result.id);
  const existing = questionMatch ?? resultMatch;
  const absorbed =
    questionMatch && resultMatch && questionMatch.id !== resultMatch.id ? resultMatch : undefined;

  if (!['wrong', 'partial', 'blank'].includes(result.verdict)) {
    if (result.verdict === 'correct') {
      const targets = lockedCandidates;
      for (const target of targets) {
        const currentHistory = extractMistakeHistory(target);
        // 严禁误删未包含本次 result.id 的错题（如手动自建错题）
        if (!currentHistory.includes(result.id)) continue;
        const remainingHistory = currentHistory.filter((rid) => rid !== result.id);
        const aliveRows =
          remainingHistory.length > 0
            ? await listIn(db, 'questionResults', 'id', remainingHistory)
            : [];
        const aliveById = new Map(
          aliveRows
            .filter((qr) => ['wrong', 'partial', 'blank'].includes(qr.verdict))
            .map((qr) => [qr.id, qr]),
        );
        const aliveHistory = remainingHistory.filter((rid) => aliveById.has(rid));
        if (aliveHistory.length === 0) {
          if (target.figureImageKey) retiredFigureKeys?.push(target.figureImageKey);
          if (retiredCorrectionKeys) {
            retiredCorrectionKeys.push(...collectMistakeCorrectionImageKeys(target));
          }
          await db.remove('mistakes', target.id);
        } else {
          const fallbackResultId = aliveHistory[aliveHistory.length - 1];
          const fallbackQr = aliveById.get(fallbackResultId)!;
          const fallback = await resolveMistakeSource(db, fallbackQr, undefined, target);
          const fallbackSub = await db.get('submissions', fallbackQr.submissionId);
          const fallbackBatch = fallbackSub ? await db.get('batches', fallbackSub.batchId) : undefined;
          const fallbackAsgns = fallbackBatch
            ? await db.list('assignments', { batchId: fallbackBatch.id })
            : [];
          let fallbackReturned = true;
          if (fallbackAsgns.length > 0 && fallbackSub) {
            const fbAsList = await listIn(
              db,
              'assignmentSubmissions',
              'assignmentId',
              fallbackAsgns.map((a) => a.id),
              { studentId: ownerId },
            );
            fallbackReturned = fbAsList.some(
              (as) => as.state === 'returned' && as.submissionId === fallbackSub.id,
            );
          }
          const canShowFallbackAnalysis = Boolean(
            fallbackBatch && fallbackBatch.published && fallbackBatch.showAnswers && fallbackReturned,
          );
          let fallbackAnalysis = '';
          if (canShowFallbackAnalysis) {
            const fbHasFormal = fallbackBatch ? await hasFormalPaper(db, fallbackBatch) : false;
            const fallbackDq =
              !fbHasFormal && !fallbackQr.questionId && fallbackBatch?.draftStandard?.status === 'ready'
                ? fallbackBatch.draftStandard.questions.find(
                    (dq) => normalizeQuestionNo(dq.no) === normalizeQuestionNo(fallbackQr.questionNo),
                  )
                : undefined;
            fallbackAnalysis =
              fallback.original?.analysisLatex ||
              fallbackDq?.analysisLatex ||
              fallback.previous?.analysisLatex ||
              fallbackQr.comment ||
              '';
          }
          await db.put('mistakes', {
            ...(fallback.previous ?? target),
            questionResultId: fallbackQr.id,
            paperQuestionId: fallback.paperQuestionId,
            attemptCount: aliveHistory.length,
            historyResultIds: aliveHistory,
            studentWrongLatex: fallbackQr.studentAnswerLatex,
            analysisLatex: fallbackAnalysis,
            updatedAt: now(),
          });
        }
      }
    }
    return;
  }

  // Merge absorbed mistake (e.g. when linkPaper rebinds a placeholder question to a formal questionId already in mistakes)
  const { original, paperQuestionId, previous } = await resolveMistakeSource(db, result, question, existing);
  const absorbedHistory = absorbed ? extractMistakeHistory(absorbed) : [];
  const mergedTopicIds = absorbed
    ? [...new Set([...(previous?.topicIds ?? []), ...absorbed.topicIds])]
    : previous?.topicIds;
  const mergedCorrections = absorbed
    ? [...(previous?.corrections ?? []), ...absorbed.corrections].sort((a, b) =>
        a.createdAt.localeCompare(b.createdAt),
      )
    : previous?.corrections;
  const mergedSimilarItems = absorbed
    ? [...(previous?.similarItems ?? []), ...absorbed.similarItems]
    : previous?.similarItems;
  const mergedFavorite = absorbed ? Boolean(previous?.favorite || absorbed.favorite) : previous?.favorite;
  if (absorbed) {
    if (absorbed.figureImageKey && absorbed.figureImageKey !== previous?.figureImageKey) {
      retiredFigureKeys?.push(absorbed.figureImageKey);
    }
    await db.remove('mistakes', absorbed.id);
  }

  const prevHistory = previous ? extractMistakeHistory(previous) : [];
  let orderedRawHistory: string[] = [...prevHistory, ...absorbedHistory];
  if (
    previous &&
    absorbed &&
    previous.questionResultId &&
    previous.questionResultId !== result.id
  ) {
    const prevLatestQr = await db.get('questionResults', previous.questionResultId);
    if (prevLatestQr && prevLatestQr.updatedAt > result.updatedAt) {
      orderedRawHistory = [...absorbedHistory, ...prevHistory];
    }
  }
  const baseHistory = normalizeHistoryResultIds(orderedRawHistory);
  const isNewAttempt = !baseHistory.includes(result.id);
  const nextHistoryResultIds = normalizeHistoryResultIds(
    isNewAttempt ? [...baseHistory, result.id] : baseHistory,
  );
  const nextAttemptCount = Math.max(1, nextHistoryResultIds.length);
  const nextMastered = previous ? (isNewAttempt && previous.mastered ? false : previous.mastered) : false;

  // 防历史旧批次改判倒拨指针泄题：若当前更新的是历史旧尝试（非末尾最新尝试），
  // 不倒拨栈顶 questionResultId / studentWrongLatex，且只要最新尝试所属批次 showAnswers===false 就严禁写入解析。
  const latestResultId = nextHistoryResultIds[nextHistoryResultIds.length - 1];
  let preserveLatest = false;
  let latestQr: QuestionResult | undefined;
  let latestHidesAnalysis = false;
  if (previous && !isNewAttempt && latestResultId && latestResultId !== result.id) {
    latestQr = await db.get('questionResults', latestResultId);
    if (latestQr && ['wrong', 'partial', 'blank'].includes(latestQr.verdict)) {
      preserveLatest = true;
      const latestSub = await db.get('submissions', latestQr.submissionId);
      const latestBatch = latestSub ? await db.get('batches', latestSub.batchId) : undefined;
      latestHidesAnalysis = !latestBatch || !latestBatch.published || !latestBatch.showAnswers;
    }
  }

  const stem =
    original?.stemLatex ?? (previous?.stemLatex || result.wrongExcerptLatex) ?? '';
  const effectiveHideAnalysis = preserveLatest ? hideAnalysis || latestHidesAnalysis : hideAnalysis;
  const analysisLatex = effectiveHideAnalysis
    ? ''
    : preserveLatest
      ? previous?.analysisLatex || original?.analysisLatex || ''
      : original?.analysisLatex || previous?.analysisLatex || result.comment;
  const figureSvg = original ? original.figureSvg : (previous?.figureSvg ?? null);
  let figureImageKey: string | null;
  let figureMode: Mistake['figureMode'];
  if (original && (original.figureImageKey || original.figureSvg || !croppedFigureKey)) {
    // 已绑定结构化标准题（含有效图或无自由裁图兜底）：配图与展示模式直接继承题库原题
    figureImageKey = original.figureImageKey ?? null;
    figureMode = original.figureMode ?? 'auto';
    if (previous?.figureImageKey && previous.figureImageKey !== figureImageKey) {
      retiredFigureKeys?.push(previous.figureImageKey);
    }
  } else if (croppedFigureKey) {
    // 自由批改新裁剪的高清原图：写入并回收旧图
    if (previous?.figureImageKey && previous.figureImageKey !== croppedFigureKey) {
      retiredFigureKeys?.push(previous.figureImageKey);
    }
    figureImageKey = croppedFigureKey;
    figureMode = 'image';
  } else {
    figureImageKey = previous?.figureImageKey ?? null;
    figureMode = previous?.figureMode ?? 'auto';
  }
  const normalizedText = normalizeLatexForSearch(stem, original?.knowledgePoints);
  const textUnchanged = previous?.normalizedText === normalizedText;
  const useLocal = !textUnchanged
    ? (autoLocalEmbed ?? (await shouldAutoLocalEmbed(db, ownerId)))
    : false;
  const embedding = textUnchanged
    ? previous.embedding
    : useLocal
      ? localTextEmbedding1536(normalizedText || stem)
      : null;
  const embeddingSpace = textUnchanged
    ? previous.embeddingSpace
    : useLocal
      ? LOCAL_EMBEDDING_SPACE
      : '';
  return db.put('mistakes', {
    ...previous,
    id: previous?.id ?? randomUUID(),
    ownerId,
    questionResultId: preserveLatest ? latestQr!.id : result.id,
    paperQuestionId: preserveLatest ? (previous?.paperQuestionId ?? null) : paperQuestionId,
    questionId: effectiveQuestionId ?? previous?.questionId ?? null,
    attemptCount: nextAttemptCount,
    historyResultIds: nextHistoryResultIds,
    title: previous?.title ?? '第 ' + result.questionNo + ' 题',
    stemLatex: stem,
    studentWrongLatex: preserveLatest ? previous!.studentWrongLatex : result.studentAnswerLatex,
    analysisLatex,
    figureSvg,
    figureImageKey,
    figureMode,
    ...(mergedTopicIds !== undefined ? { topicIds: mergedTopicIds } : {}),
    ...(mergedCorrections !== undefined ? { corrections: mergedCorrections } : {}),
    ...(mergedSimilarItems !== undefined ? { similarItems: mergedSimilarItems } : {}),
    ...(mergedFavorite !== undefined ? { favorite: mergedFavorite } : {}),
    mastered: nextMastered,
    normalizedText,
    embedding,
    embeddingSpace,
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
    exportDetailedKey: null,
    updatedAt: now(),
  });
  return {
    submission,
    oldExportKey: sub.exportKey,
    oldExportDetailedKey: sub.exportDetailedKey,
  };
}
async function collectPaperQuestionIds(tx: Repositories, paperIds: readonly string[]): Promise<string[]> {
  const uniquePaperIds = [...new Set(paperIds.filter(Boolean))];
  if (uniquePaperIds.length === 0) return [];
  const [items, pqs] = await Promise.all([
    listIn(tx, 'paperItems', 'paperId', uniquePaperIds),
    listIn(tx, 'paperQuestions', 'paperId', uniquePaperIds),
  ]);
  const qids = new Set<string>();
  for (const it of items) {
    if (it.questionId) qids.add(it.questionId);
  }
  for (const pq of pqs) {
    if (pq.questionId) qids.add(pq.questionId);
  }
  return [...qids].sort();
}

async function resolveReturnedStudentChecker(tx: Repositories, liveBatch: Batch) {
  const linkedAssignments = await tx.list('assignments', { batchId: liveBatch.id });
  const returnedStudentBySubId = new Map<string, string>();
  if (linkedAssignments.length > 0) {
    const allAs = await listIn(
      tx,
      'assignmentSubmissions',
      'assignmentId',
      linkedAssignments.map((a) => a.id),
    );
    for (const as of allAs) {
      if (as.state === 'returned' && as.submissionId) {
        returnedStudentBySubId.set(as.submissionId, as.studentId);
      }
    }
  }
  return (sub: Submission): boolean => {
    if (!sub.studentId || sub.studentId === liveBatch.ownerId) return false;
    if (linkedAssignments.length > 0) {
      return returnedStudentBySubId.get(sub.id) === sub.studentId;
    }
    return Boolean(liveBatch.published);
  };
}

async function prelockMistakesForBatchSync(
  tx: Repositories,
  teacherOwnerId: string,
  subs: readonly Submission[],
  rowsBySubId: Map<string, QuestionResult[]>,
  isSubReturned: (sub: Submission) => boolean,
  extraQuestionIds: readonly string[],
): Promise<void> {
  // 严格遵守全局锁序：... -> submissions -> users(asc) -> mistakes(asc)
  const returnedStudentIds = [
    ...new Set(
      subs
        .filter((s) => isSubReturned(s) && s.studentId)
        .map((s) => s.studentId!),
    ),
  ].sort();
  for (const sid of returnedStudentIds) {
    await tx.lock('users', sid);
  }

  const allResultIds: string[] = [];
  const allQuestionIds = new Set<string>(extraQuestionIds.filter(Boolean));
  for (const s of subs) {
    for (const r of rowsBySubId.get(s.id) ?? []) {
      allResultIds.push(r.id);
      if (r.questionId) allQuestionIds.add(r.questionId);
    }
  }

  const mistakeIdSet = new Set<string>();
  if (allResultIds.length > 0) {
    const teacherByResult = await listIn(tx, 'mistakes', 'questionResultId', allResultIds, {
      ownerId: teacherOwnerId,
    });
    for (const m of teacherByResult) mistakeIdSet.add(m.id);
  }
  const qidList = [...allQuestionIds];
  for (const sid of returnedStudentIds) {
    const stuSubsResultIds = subs
      .filter((s) => s.studentId === sid && isSubReturned(s))
      .flatMap((s) => (rowsBySubId.get(s.id) ?? []).map((r) => r.id));
    const [stuByRes, stuByQ] = await Promise.all([
      stuSubsResultIds.length > 0
        ? listIn(tx, 'mistakes', 'questionResultId', stuSubsResultIds, { ownerId: sid })
        : Promise.resolve([]),
      qidList.length > 0
        ? listIn(tx, 'mistakes', 'questionId', qidList, { ownerId: sid })
        : Promise.resolve([]),
    ]);
    for (const m of stuByRes) mistakeIdSet.add(m.id);
    for (const m of stuByQ) mistakeIdSet.add(m.id);
  }
  for (const mid of [...mistakeIdSet].sort()) {
    await tx.lock('mistakes', mid);
  }
}

async function unbindDetachedQuestionOnMistake(
  tx: Repositories,
  ownerId: string,
  row: QuestionResult,
  isStudent: boolean,
  oldAutoDraftQids: ReadonlySet<string>,
): Promise<void> {
  if (!row.paperQuestionId && !row.questionId) return;
  const byResult = await tx.list('mistakes', { ownerId, questionResultId: row.id });
  const byQuestion =
    isStudent && row.questionId
      ? (await tx.list('mistakes', { ownerId, questionId: row.questionId })).filter((m) =>
          extractMistakeHistory(m).includes(row.id),
        )
      : [];
  const targets = new Map<string, Mistake>();
  for (const m of [...byResult, ...byQuestion]) targets.set(m.id, m);
  for (const old of targets.values()) {
    const clearPq = Boolean(row.paperQuestionId && old.paperQuestionId === row.paperQuestionId);
    const shouldClearQid = Boolean(
      row.questionId &&
        old.questionId === row.questionId &&
        (!isStudent ||
          oldAutoDraftQids.has(row.questionId) ||
          extractMistakeHistory(old).every((rid) => rid === row.id)),
    );
    if (clearPq || shouldClearQid) {
      await tx.put('mistakes', {
        ...old,
        ...(clearPq ? { paperQuestionId: null } : {}),
        ...(shouldClearQid ? { questionId: null } : {}),
      });
    }
  }
}

export async function linkPaper(
  db: Repositories,
  batch: Batch,
  paperId: string,
  storage?: StorageAdapter,
) {
  const retiredFigureKeys: string[] = [];
  const retiredCorrectionKeys: string[] = [];
  const res = await db.transaction(async (tx) => {
    // 全局拓扑锁序：batches -> papers(asc) -> questions(asc) -> submissions(asc) -> users(asc) -> mistakes(asc)
    const live = await tx.lock('batches', batch.id);
    if (!live) throw new Error('无法关联试卷');
    const oldPaperId = live.paperId && live.paperId !== paperId ? live.paperId : null;
    const paperIdsToLock = [paperId, ...(oldPaperId ? [oldPaperId] : [])].sort();
    const lockedPapers = new Map<string, Paper>();
    for (const pid of paperIdsToLock) {
      const lp = await tx.lock('papers', pid);
      if (lp) lockedPapers.set(pid, lp);
    }
    const paper = lockedPapers.get(paperId);
    if (!paper || live.ownerId !== paper.ownerId) throw new Error('无法关联试卷');
    const oldPaper = oldPaperId ? lockedPapers.get(oldPaperId) : undefined;
    const oldAutoDraftQids = new Set<string>(
      oldPaper && isAutoDraftPaper(oldPaper)
        ? await collectPaperQuestionIds(tx, [oldPaper.id])
        : [],
    );

    const allQidsToLock = await collectPaperQuestionIds(tx, paperIdsToLock);
    for (const qid of allQidsToLock) {
      await tx.lock('questions', qid);
    }

    const map = questionMap(await tx.list('paperQuestions', { paperId }));
    const paperItemsList = await tx.list('paperItems', { paperId });
    const itemById = new Map(paperItemsList.map((it) => [it.id, it]));
    const itemByNormNo = new Map(paperItemsList.map((it) => [normalizeQuestionNo(it.no), it]));

    const rawSubs = (await tx.list('submissions', { batchId: live.id })).sort((a, b) =>
      a.id.localeCompare(b.id),
    );
    const lockedSubs: Submission[] = [];
    const rowsBySubId = new Map<string, QuestionResult[]>();
    for (const s of rawSubs) {
      const ls = await tx.lock('submissions', s.id);
      if (!ls) continue;
      lockedSubs.push(ls);
      rowsBySubId.set(ls.id, await tx.list('questionResults', { submissionId: ls.id }));
    }

    const isSubReturned = await resolveReturnedStudentChecker(tx, live);
    await prelockMistakesForBatchSync(
      tx,
      live.ownerId,
      lockedSubs,
      rowsBySubId,
      isSubReturned,
      allQidsToLock,
    );

    const stamp = now();
    let matched = 0;
    for (const lockedSub of lockedSubs) {
      if (lockedSub.answerSheetWarning) {
        await tx.put('submissions', {
          ...lockedSub,
          answerSheetWarning: null,
          updatedAt: stamp,
        });
      }
      const subReturned = isSubReturned(lockedSub);
      for (const row of rowsBySubId.get(lockedSub.id) ?? []) {
        const normNo = normalizeQuestionNo(row.questionNo);
        const q = map.get(normNo);
        const linkedItem = (q ? itemById.get(q.id) : undefined) ?? itemByNormNo.get(normNo);
        const saved = await tx.put('questionResults', {
          ...row,
          paperQuestionId: q?.id ?? null,
          questionId: q?.questionId ?? linkedItem?.questionId ?? null,
          paperItemId: linkedItem?.id ?? null,
          updatedAt: nextUpdatedAt(row.updatedAt),
        });
        if (q) matched++;
        if (!q) {
          await unbindDetachedQuestionOnMistake(tx, live.ownerId, row, false, oldAutoDraftQids);
        }
        await syncMistake(tx, live.ownerId, saved, q, retiredFigureKeys, retiredCorrectionKeys);
        if (subReturned && lockedSub.studentId) {
          if (!q) {
            await unbindDetachedQuestionOnMistake(tx, lockedSub.studentId, row, true, oldAutoDraftQids);
          }
          await syncMistake(
            tx,
            lockedSub.studentId,
            saved,
            q,
            retiredFigureKeys,
            retiredCorrectionKeys,
            undefined,
            undefined,
            !live.published || !live.showAnswers,
          );
        }
      }
    }
    const nextDraft = live.draftStandard?.status === 'solving' ? null : live.draftStandard;
    const updatedBatch = await tx.put('batches', { ...live, paperId, draftStandard: nextDraft });
    if (oldPaperId) {
      await cleanupOrphanedAutoDraftPaper(tx, oldPaperId, live.id, stamp, retiredFigureKeys);
    }
    return { batch: updatedBatch, matched };
  });
  if (storage && retiredFigureKeys.length) {
    await cleanupRetiredMistakeFigureKeys(db, storage, retiredFigureKeys);
  }
  if (storage && retiredCorrectionKeys.length) {
    await cleanupRetiredMistakeCorrectionKeys(storage, retiredCorrectionKeys);
  }
  return res;
}

export type PromoteOverrideFile =
  | {
      data: Buffer;
      mime: Submission['sourceFiles'][number]['mime'];
      name: string;
    }
  | {
      filePath: string;
      bytes: number;
      mime: Submission['sourceFiles'][number]['mime'];
      name: string;
    };

export interface PromoteBatchPaperOptions {
  extractWithAi?: boolean;
  sourceKind?: PaperSourceKind;
  overrideSourceFiles?: readonly PromoteOverrideFile[];
}

const MIME_EXT: Record<Submission['sourceFiles'][number]['mime'], string> = {
  'application/pdf': '.pdf',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/heic': '.heic',
};

/**
 * 自由批改一键固化/沉淀进题库：
 * - extractWithAi=true：使用补传的空白原卷（overrideSourceFiles）或本批最干净答卷创建 queued 试卷并绑定批次，交由后台 AI 全卷高保真提取+裁图并在完成后自动回绑升级全部错题；
 * - extractWithAi=false（默认）：秒级将当前定锚标准或批改结果固化为试卷（支持 sourceKind='draft' 存为待入库草稿卷）。
 */
export async function promoteBatchPaper(
  db: Repositories,
  storage: StorageAdapter,
  batch: Batch,
  submissionId?: string,
  title?: string,
  subject = '',
  fromDraft = false,
  options?: PromoteBatchPaperOptions,
) {
  const extractWithAi = Boolean(options?.extractWithAi);
  const sourceKind: PaperSourceKind = options?.sourceKind ?? 'library';
  const overrideSourceFiles =
    options?.overrideSourceFiles && options.overrideSourceFiles.length > 0
      ? options.overrideSourceFiles
      : undefined;

  const livePreBatch = await db.get('batches', batch.id);
  if (!livePreBatch) throw new Conflict('批次不存在');
  if (livePreBatch.paperId) {
    const prePaper = await db.get('papers', livePreBatch.paperId);
    if (!isAutoDraftPaper(prePaper)) {
      throw new Conflict('当前批次已关联结构化试卷，请勿重复固化');
    }
  }
  if (!extractWithAi && fromDraft) {
    if (
      livePreBatch.draftStandard?.status !== 'ready' ||
      livePreBatch.draftStandard.questions.length === 0
    ) {
      throw new Conflict('请先生成或编辑好批次共享草稿标准后再固化为标准试卷');
    }
  }

  let preSub: Submission | undefined;
  if (!overrideSourceFiles) {
    if (submissionId) {
      preSub = await db.get('submissions', submissionId);
      if (!preSub || preSub.batchId !== livePreBatch.id) throw new Conflict('答卷不存在或不属于当前批次');
      if (!extractWithAi && preSub.status !== 'done') {
        throw new Conflict('请等待该答卷批改完成后再固化为标准试卷');
      }
      if (preSub.sourceFiles.length === 0) throw new Conflict('所选答卷缺少原卷文件');
    } else {
      const draftSrcId = livePreBatch.draftStandard?.sourceSubmissionId;
      const draftSrc = draftSrcId ? await db.get('submissions', draftSrcId) : undefined;
      if (draftSrc && draftSrc.batchId === livePreBatch.id && draftSrc.status === 'done') {
        preSub = draftSrc;
      } else {
        const doneSubs = await db.list('submissions', { batchId: livePreBatch.id, status: 'done' });
        if (doneSubs.length > 0) {
          preSub = doneSubs.sort((a, b) =>
            extractWithAi
              ? a.needsReviewCount - b.needsReviewCount ||
                (b.totalScore ?? -1) - (a.totalScore ?? -1) ||
                a.createdAt.localeCompare(b.createdAt) ||
                a.id.localeCompare(b.id)
              : a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
          )[0];
        } else if (extractWithAi) {
          const anySubs = (await db.list('submissions', { batchId: livePreBatch.id }))
            .filter((s) => s.sourceFiles.length > 0)
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
          preSub = anySubs[0];
        }
      }
      if (!preSub) {
        throw new Conflict(
          extractWithAi
            ? '请先上传空白原卷或至少 1 份答卷后再发起高保真提取入库'
            : '请先完成至少 1 份答卷批改作为原卷底图后再固化为标准试卷',
        );
      }
    }
  }

  const paperId = randomUUID();
  const writtenKeys: string[] = [];
  const copiedSources: Submission['sourceFiles'] = [];
  let copiedPageCount = 0;

  try {
    if (overrideSourceFiles) {
      for (let i = 0; i < overrideSourceFiles.length; i++) {
        const f = overrideSourceFiles[i];
        const ext = MIME_EXT[f.mime] ?? '';
        const destKey = `originals/paper/${paperId}/${i}-${randomUUID()}${ext}`;
        writtenKeys.push(destKey);
        if ('filePath' in f) {
          await writeTempFileToStorage(storage, destKey, f.filePath, f.bytes);
          copiedSources.push({ key: destKey, mime: f.mime, name: f.name, bytes: f.bytes });
        } else {
          await storage.put(destKey, f.data);
          copiedSources.push({ key: destKey, mime: f.mime, name: f.name, bytes: f.data.length });
        }
      }
    } else if (preSub) {
      // 1. 独立复制全部原文件至 originals/paper/{paperId}/...（写入前即登记目标键，防止 put 落盘后回执丢失遗留孤儿对象）
      for (let i = 0; i < preSub.sourceFiles.length; i++) {
        const f = preSub.sourceFiles[i];
        const ext = f.key.includes('.') ? f.key.slice(f.key.lastIndexOf('.')) : '';
        const destKey = `originals/paper/${paperId}/${i}-${randomUUID()}${ext}`;
        const data = await storage.get(f.key, DOCUMENT_BYTES);
        writtenKeys.push(destKey);
        await storage.put(destKey, data);
        copiedSources.push({ ...f, key: destKey });
      }

      // 2. 独立复制全部已渲染的高清与预览页图至 pages/paper/{paperId}/...
      for (let p = 1; p <= preSub.pageCount; p++) {
        try {
          for (const res of ['preview', 'full'] as const) {
            const srcKey = pageKey('submission', preSub.renderedPageSetId ?? preSub.id, p, res);
            const dstKey = pageKey('paper', paperId, p, res);
            const buf = await storage.get(srcKey, 16_000_000);
            writtenKeys.push(dstKey);
            await storage.put(dstKey, buf);
          }
          copiedPageCount = p;
        } catch (err) {
          if (!extractWithAi) throw err;
          copiedPageCount = 0;
          break;
        }
      }
    }

    // 3A. 高保真提取入库分支：创建 queued 试卷并绑定批次（保留已有 draftStandard 直至提取完成），由调用方入队 extract_paper
    if (extractWithAi) {
      const retiredFigureKeys: string[] = [];
      const queued = await db.transaction(async (tx) => {
        // 严格锁序：batches -> papers -> questions(asc) -> submissions(asc) -> users(asc) -> mistakes(asc)
        const liveBatch = await tx.lock('batches', batch.id);
        if (!liveBatch) throw new Conflict('批次不存在');
        const oldAutoDraftId = liveBatch.paperId;
        let oldAutoDraftPaper: Paper | undefined;
        const oldAutoDraftIncompleteQids = new Set<string>();
        const oldAutoDraftPqIds = new Set<string>();
        if (oldAutoDraftId) {
          oldAutoDraftPaper = await tx.lock('papers', oldAutoDraftId);
          if (!isAutoDraftPaper(oldAutoDraftPaper)) {
            throw new Conflict('当前批次已关联结构化试卷，请勿重复固化');
          }
          const [oldItems, oldPqs] = await Promise.all([
            tx.list('paperItems', { paperId: oldAutoDraftId }),
            tx.list('paperQuestions', { paperId: oldAutoDraftId }),
          ]);
          for (const pq of oldPqs) oldAutoDraftPqIds.add(pq.id);
          const oldQids = [
            ...new Set([
              ...oldItems.map((it) => it.questionId),
              ...oldPqs.map((pq) => pq.questionId),
            ].filter((qid): qid is string => Boolean(qid))),
          ].sort();
          for (const qid of oldQids) {
            const lockedQ = await tx.lock('questions', qid);
            if (lockedQ?.poolStatus === 'incomplete') {
              oldAutoDraftIncompleteQids.add(qid);
            }
          }
        }

        const ts = now();
        if (oldAutoDraftId && (oldAutoDraftIncompleteQids.size > 0 || oldAutoDraftPqIds.size > 0)) {
          const rawSubs = (await tx.list('submissions', { batchId: liveBatch.id })).sort((a, b) =>
            a.id.localeCompare(b.id),
          );
          const batchRows: QuestionResult[] = [];
          const studentIds = new Set<string>();
          for (const s of rawSubs) {
            const ls = await tx.lock('submissions', s.id);
            if (!ls) continue;
            if (ls.studentId && ls.studentId !== liveBatch.ownerId) studentIds.add(ls.studentId);
            batchRows.push(...(await tx.list('questionResults', { submissionId: ls.id })));
          }
          for (const sid of [...studentIds].sort()) {
            await tx.lock('users', sid);
          }
          const incompleteQidList = [...oldAutoDraftIncompleteQids];
          const batchResultIds = batchRows.map((r) => r.id);
          const mistakeMap = new Map<string, Mistake>();
          if (batchResultIds.length > 0) {
            for (const m of await listIn(tx, 'mistakes', 'questionResultId', batchResultIds)) {
              mistakeMap.set(m.id, m);
            }
          }
          if (incompleteQidList.length > 0) {
            for (const m of await listIn(tx, 'mistakes', 'questionId', incompleteQidList)) {
              mistakeMap.set(m.id, m);
            }
          }
          const lockedMistakes: Mistake[] = [];
          for (const mid of [...mistakeMap.keys()].sort()) {
            const lm = await tx.lock('mistakes', mid);
            if (lm) lockedMistakes.push(lm);
          }
          // 清理旧自动草稿卷前，先解绑本批 questionResults 与 mistakes 对其 'incomplete' 占位题的引用，
          // 确保 cleanupOrphanedAutoDraftPaper 能够彻底删除零引用的 'incomplete' 占位题。
          for (const row of batchRows) {
            const clearPq = Boolean(row.paperQuestionId && oldAutoDraftPqIds.has(row.paperQuestionId));
            const clearItem = Boolean(row.paperItemId && oldAutoDraftPqIds.has(row.paperItemId));
            const clearQid = Boolean(row.questionId && oldAutoDraftIncompleteQids.has(row.questionId));
            if (clearPq || clearItem || clearQid) {
              await tx.put('questionResults', {
                ...row,
                ...(clearPq ? { paperQuestionId: null } : {}),
                ...(clearItem ? { paperItemId: null } : {}),
                ...(clearQid ? { questionId: null } : {}),
                updatedAt: nextUpdatedAt(row.updatedAt),
              });
            }
          }
          for (const m of lockedMistakes) {
            const clearPq = Boolean(m.paperQuestionId && oldAutoDraftPqIds.has(m.paperQuestionId));
            const clearQid = Boolean(m.questionId && oldAutoDraftIncompleteQids.has(m.questionId));
            if (clearPq || clearQid) {
              await tx.put('mistakes', {
                ...m,
                ...(clearPq ? { paperQuestionId: null } : {}),
                ...(clearQid ? { questionId: null } : {}),
                updatedAt: ts,
              });
            }
          }
        }

        const paperTitle = title?.trim() || `${liveBatch.title}`;
        const paper = await tx.put('papers', {
          id: paperId,
          ownerId: liveBatch.ownerId,
          title: paperTitle,
          subject,
          sourceKind,
          sourceFiles: copiedSources,
          answerFiles: [],
          pageCount: copiedPageCount,
          status: 'queued',
          progressText: overrideSourceFiles ? '已上传空白原卷，等待高保真提取' : '等待高保真提取',
          error: null,
          fullLatex: '',
          createdAt: ts,
          updatedAt: ts,
        });
        const nextDraft = liveBatch.draftStandard?.status === 'solving' ? null : liveBatch.draftStandard;
        const updatedBatch = await tx.put('batches', {
          ...liveBatch,
          paperId: paper.id,
          draftStandard: nextDraft,
        });
        if (oldAutoDraftId) {
          await cleanupOrphanedAutoDraftPaper(tx, oldAutoDraftId, liveBatch.id, ts, retiredFigureKeys);
        }
        return { paper, questionCount: 0, batch: updatedBatch, matched: 0 };
      });
      if (retiredFigureKeys.length) {
        await cleanupRetiredMistakeFigureKeys(db, storage, retiredFigureKeys);
      }
      return queued;
    }

    // 3B. 快速固化/草稿卷分支：单事务原子校验、创建试卷并绑定全批答卷与错题
    const resolvedSubId = preSub!.id;
    const retiredFigureKeys: string[] = [];
    const retiredCorrectionKeys: string[] = [];
    const promoted = await db.transaction(async (tx) => {
      // 严格锁序：batches -> papers -> questions(asc) -> submissions(asc) -> users(asc) -> mistakes(asc)
      const liveBatch = await tx.lock('batches', batch.id);
      if (!liveBatch) throw new Conflict('批次不存在');
      const oldAutoDraftId = liveBatch.paperId;
      const oldAutoDraftQids = new Set<string>();
      if (oldAutoDraftId) {
        const existingPaper = await tx.lock('papers', oldAutoDraftId);
        if (!isAutoDraftPaper(existingPaper)) {
          throw new Conflict('当前批次已关联结构化试卷，请勿重复固化');
        }
        for (const qid of await collectPaperQuestionIds(tx, [oldAutoDraftId])) {
          oldAutoDraftQids.add(qid);
          await tx.lock('questions', qid);
        }
      }

      const rawSubs = (await tx.list('submissions', { batchId: liveBatch.id })).sort((a, b) =>
        a.id.localeCompare(b.id),
      );
      const lockedSubs: Submission[] = [];
      const rowsBySubId = new Map<string, QuestionResult[]>();
      let liveSub: Submission | undefined;
      for (const s of rawSubs) {
        const ls = await tx.lock('submissions', s.id);
        if (!ls) continue;
        lockedSubs.push(ls);
        if (ls.id === resolvedSubId) liveSub = ls;
        rowsBySubId.set(ls.id, await tx.list('questionResults', { submissionId: ls.id }));
      }
      if (!liveSub || liveSub.batchId !== liveBatch.id || liveSub.status !== 'done') {
        throw new Conflict('源答卷状态已变更，请刷新后重试');
      }

      const isSubReturned = await resolveReturnedStudentChecker(tx, liveBatch);
      await prelockMistakesForBatchSync(
        tx,
        liveBatch.ownerId,
        lockedSubs,
        rowsBySubId,
        isSubReturned,
        [...oldAutoDraftQids],
      );

      const paperTitle =
        title?.trim() ||
        (sourceKind === 'draft' ? `${liveBatch.title} · 草稿卷` : `${liveBatch.title} · 固化标准卷`);
      const ts = now();
      const backfilledStepScoresByResultId = new Map<string, QuestionResult['stepScores']>();
      const ownerMistakes = await tx.list('mistakes', { ownerId: liveBatch.ownerId });
      const mistakeByResultId = new Map(
        ownerMistakes
          .filter((m): m is Mistake & { questionResultId: string } => Boolean(m.questionResultId))
          .map((m) => [m.questionResultId, m]),
      );
      let questionsDraft: PaperQuestion[];

      if (fromDraft) {
        if (
          liveBatch.draftStandard?.status !== 'ready' ||
          liveBatch.draftStandard.questions.length === 0
        ) {
          throw new Conflict('批次草稿标准已变更或尚未就绪，请刷新后重试');
        }
        const subRows = rowsBySubId.get(liveSub.id) ?? [];
        const mistakeByNormNo = new Map<string, Mistake>();
        for (const r of subRows) {
          const m = mistakeByResultId.get(r.id);
          if (m?.figureImageKey) mistakeByNormNo.set(normalizeQuestionNo(r.questionNo), m);
        }
        questionsDraft = liveBatch.draftStandard.questions.map((dq, idx) => {
          const allocatedIds = allocateUniqueIds(dq.rubric.map((r) => r.id));
          const rubric = dq.rubric.map((r, i) => ({ ...r, id: allocatedIds[i] }));
          const stemLatex =
            dq.stemLatex.trim() ||
            `第 ${dq.no} 题（从批次草稿标准固化，可在试卷校对台补全原题干）`;
          const linkedMistake = mistakeByNormNo.get(normalizeQuestionNo(dq.no));
          return {
            id: randomUUID(),
            paperId,
            ownerId: liveBatch.ownerId,
            orderIndex: idx,
            no: dq.no,
            kind: dq.kind,
            maxScore: dq.maxScore,
            stemLatex,
            optionsJson: [] as string[],
            answerLatex: dq.answerLatex,
            analysisLatex: dq.analysisLatex,
            figureSvg: null,
            figureTikz: null,
            figureCaption: null,
            figureImageKey: linkedMistake?.figureImageKey ?? null,
            figureMode: linkedMistake?.figureImageKey ? 'auto' : 'auto',
            knowledgePoints: [] as string[],
            rubric,
            normalizedText: normalizeLatexForSearch(stemLatex),
            embedding: null,
            embeddingSpace: '',
            createdAt: ts,
            updatedAt: ts,
          };
        });
      } else {
        const rows = [...(rowsBySubId.get(liveSub.id) ?? [])].sort(
          (a, b) => a.orderIndex - b.orderIndex || naturalQuestionCompare(a.questionNo, b.questionNo),
        );
        if (!rows.length) throw new Conflict('该答卷尚未生成题目结果，无法固化为标准试卷');

        questionsDraft = rows.map((r, idx) => {
          const stemLatex =
            (r.wrongExcerptLatex && r.wrongExcerptLatex.trim()) ||
            `第 ${r.questionNo} 题（从「${liveSub.label}」批改结果固化，可在试卷校对台补全原题干）`;
          const allocatedIds =
            !r.stepScoresOverridden && r.stepScores.length
              ? allocateUniqueIds(r.stepScores.map((s) => s.stepId))
              : [];
          const promotedRubric =
            !r.stepScoresOverridden && r.stepScores.length
              ? r.stepScores.map((s, i) => ({
                  id: allocatedIds[i],
                  step: s.step,
                  points: s.maxScore,
                  rule: '',
                }))
              : [];
          if (promotedRubric.length > 0) {
            const nextStepScores = r.stepScores.map((s, i) => ({
              ...s,
              stepId: promotedRubric[i].id,
            }));
            if (nextStepScores.some((s, i) => s.stepId !== r.stepScores[i].stepId)) {
              backfilledStepScoresByResultId.set(r.id, nextStepScores);
            }
          }
          const linkedMistake = mistakeByResultId.get(r.id);
          return {
            id: randomUUID(),
            paperId,
            ownerId: liveBatch.ownerId,
            orderIndex: idx,
            no: r.questionNo,
            kind: 'written' as const,
            maxScore: r.maxScore,
            stemLatex,
            optionsJson: [] as string[],
            answerLatex: '',
            analysisLatex: r.comment || '',
            figureSvg: null,
            figureTikz: null,
            figureCaption: null,
            figureImageKey: linkedMistake?.figureImageKey ?? null,
            figureMode: 'auto',
            knowledgePoints: [] as string[],
            rubric: promotedRubric,
            normalizedText: normalizeLatexForSearch(stemLatex),
            embedding: null,
            embeddingSpace: '',
            createdAt: ts,
            updatedAt: ts,
          };
        });
      }

      const paper = await tx.put('papers', {
        id: paperId,
        ownerId: liveBatch.ownerId,
        title: paperTitle,
        subject,
        sourceKind,
        sourceFiles: copiedSources,
        answerFiles: [],
        pageCount: copiedPageCount,
        status: 'done',
        progressText: sourceKind === 'draft' ? '已存为待入库草稿卷' : '已从批改结果固化',
        error: null,
        fullLatex: paperTex(paperTitle, questionsDraft),
        createdAt: ts,
        updatedAt: ts,
      });
      const savedQuestions: PaperQuestion[] = [];
      const poolStatus = sourceKind === 'draft' ? ('candidate' as const) : ('verified' as const);
      for (const q of questionsDraft) {
        const poolQ = await tx.put('questions', {
          id: q.id,
          ownerId: liveBatch.ownerId,
          poolStatus,
          subject,
          kind: q.kind,
          defaultMaxScore: q.maxScore,
          stemLatex: q.stemLatex,
          optionsJson: q.optionsJson,
          structuredOptions: [],
          optionLayout: 'auto',
          parts: [],
          answerLatex: q.answerLatex,
          analysisLatex: q.analysisLatex,
          answerSource: 'none',
          figureKind: 'none',
          diagramSpec: null,
          figureSvg: q.figureSvg,
          figureTikz: q.figureTikz,
          figureCaption: q.figureCaption,
          figureImageKey: q.figureImageKey,
          figureMode: q.figureMode,
          knowledgePoints: q.knowledgePoints,
          rubric: q.rubric,
          contentFingerprint: computeQuestionFingerprint({
            kind: q.kind,
            stemLatex: q.stemLatex,
            optionsJson: q.optionsJson,
          }),
          variantOfId: null,
          usageCount: 1,
          normalizedText: q.normalizedText,
          embedding: null,
          embeddingSpace: '',
          createdAt: ts,
          updatedAt: ts,
        });
        await tx.put('paperItems', {
          id: q.id,
          paperId,
          questionId: poolQ.id,
          ownerId: liveBatch.ownerId,
          orderIndex: q.orderIndex,
          no: q.no,
          maxScore: q.maxScore,
          partScoresOverride: null,
          rubricOverride: null,
          createdAt: ts,
          updatedAt: ts,
        });
        savedQuestions.push(
          await tx.put('paperQuestions', {
            ...q,
            questionId: poolQ.id,
          }),
        );
      }

      const map = questionMap(savedQuestions);
      let matched = 0;
      for (const lockedSub of lockedSubs) {
        if (lockedSub.answerSheetWarning) {
          await tx.put('submissions', { ...lockedSub, answerSheetWarning: null, updatedAt: now() });
        }
        const subReturned = isSubReturned(lockedSub);
        for (const row of rowsBySubId.get(lockedSub.id) ?? []) {
          const q = map.get(normalizeQuestionNo(row.questionNo));
          const backfilledSteps = backfilledStepScoresByResultId.get(row.id);
          const savedRow = await tx.put('questionResults', {
            ...row,
            ...(backfilledSteps ? { stepScores: backfilledSteps } : {}),
            paperQuestionId: q?.id ?? null,
            questionId: q?.questionId ?? null,
            paperItemId: q?.id ?? null,
            updatedAt: nextUpdatedAt(row.updatedAt),
          });
          if (q) matched++;
          if (!q) {
            await unbindDetachedQuestionOnMistake(tx, liveBatch.ownerId, row, false, oldAutoDraftQids);
          }
          await syncMistake(
            tx,
            liveBatch.ownerId,
            savedRow,
            q,
            retiredFigureKeys,
            retiredCorrectionKeys,
          );
          if (subReturned && lockedSub.studentId) {
            if (!q) {
              await unbindDetachedQuestionOnMistake(
                tx,
                lockedSub.studentId,
                row,
                true,
                oldAutoDraftQids,
              );
            }
            await syncMistake(
              tx,
              lockedSub.studentId,
              savedRow,
              q,
              retiredFigureKeys,
              retiredCorrectionKeys,
              undefined,
              undefined,
              !liveBatch.published || !liveBatch.showAnswers,
            );
          }
        }
      }

      const nextDraft = liveBatch.draftStandard?.status === 'solving' ? null : liveBatch.draftStandard;
      const updatedBatch = await tx.put('batches', { ...liveBatch, paperId: paper.id, draftStandard: nextDraft });
      if (oldAutoDraftId) {
        await cleanupOrphanedAutoDraftPaper(tx, oldAutoDraftId, liveBatch.id, ts, retiredFigureKeys);
      }
      return { paper, questionCount: savedQuestions.length, batch: updatedBatch, matched };
    });
    if (retiredFigureKeys.length) {
      await cleanupRetiredMistakeFigureKeys(db, storage, retiredFigureKeys);
    }
    if (retiredCorrectionKeys.length) {
      await cleanupRetiredMistakeCorrectionKeys(storage, retiredCorrectionKeys);
    }
    return promoted;
  } catch (err) {
    await Promise.allSettled(writtenKeys.map((k) => storage.delete(k)));
    throw err;
  }
}
