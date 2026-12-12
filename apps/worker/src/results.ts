import { randomUUID } from 'node:crypto';
import {
  LOCAL_EMBEDDING_SPACE,
  localTextEmbedding1536,
  naturalQuestionCompare,
  normalizeLatexForSearch,
  pageKey,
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
import { Conflict, countRows, isFigureKeyReferencedInJsonb } from '@hongbi/db';
import type { Repositories } from '@hongbi/db';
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

export async function findMistakeForResult(
  db: Repositories,
  ownerId: string,
  result: Pick<QuestionResult, 'id' | 'questionId'>,
): Promise<Mistake | undefined> {
  const byResult = await db.list('mistakes', { ownerId, questionResultId: result.id });
  if (byResult[0]) return byResult[0];
  if (result.questionId) {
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
    if (pq.figureImageKey) retiredFigureKeys?.push(pq.figureImageKey);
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
      if (liveQ.figureImageKey) retiredFigureKeys?.push(liveQ.figureImageKey);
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
  const effectiveQuestionId = question?.questionId ?? result.questionId ?? null;
  const byResult = await db.list('mistakes', { ownerId, questionResultId: result.id });
  const byQuestion = effectiveQuestionId
    ? await db.list('mistakes', { ownerId, questionId: effectiveQuestionId })
    : [];
  const candidateIds = [...new Set([...byQuestion.map((m) => m.id), ...byResult.map((m) => m.id)])].sort();
  const lockedCandidates: Mistake[] = [];
  for (const cid of candidateIds) {
    const locked = await db.lock('mistakes', cid);
    if (locked) lockedCandidates.push(locked);
  }
  const questionMatch = effectiveQuestionId
    ? lockedCandidates.find((m) => m.questionId === effectiveQuestionId)
    : undefined;
  const resultMatch = lockedCandidates.find((m) => m.questionResultId === result.id);
  const previous = questionMatch ?? resultMatch;
  const absorbed =
    questionMatch && resultMatch && questionMatch.id !== resultMatch.id ? resultMatch : undefined;

  if (!['wrong', 'partial', 'blank'].includes(result.verdict)) {
    if (result.verdict === 'correct') {
      const targets = [previous, absorbed].filter((m): m is Mistake => Boolean(m));
      for (const target of targets) {
        const remainingHistory = extractMistakeHistory(target).filter((rid) => rid !== result.id);
        if (remainingHistory.length === 0) {
          if (target.figureImageKey) retiredFigureKeys?.push(target.figureImageKey);
          if (retiredCorrectionKeys) {
            retiredCorrectionKeys.push(...collectMistakeCorrectionImageKeys(target));
          }
          await db.remove('mistakes', target.id);
        } else {
          const fallbackResultId = remainingHistory[remainingHistory.length - 1];
          const fallbackQr =
            fallbackResultId !== target.questionResultId
              ? await db.get('questionResults', fallbackResultId)
              : undefined;
          await db.put('mistakes', {
            ...target,
            questionResultId: fallbackResultId,
            attemptCount: remainingHistory.length,
            historyResultIds: remainingHistory,
            studentWrongLatex: fallbackQr?.studentAnswerLatex ?? target.studentWrongLatex,
            updatedAt: now(),
          });
        }
      }
    }
    return;
  }

  // Merge absorbed mistake (e.g. when linkPaper rebinds a placeholder question to a formal questionId already in mistakes)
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

  const baseHistory = normalizeHistoryResultIds([
    ...(previous ? extractMistakeHistory(previous) : []),
    ...absorbedHistory,
  ]);
  const isNewAttempt = !baseHistory.includes(result.id);
  const nextHistoryResultIds = normalizeHistoryResultIds(
    isNewAttempt ? [...baseHistory, result.id] : baseHistory,
  );
  const nextAttemptCount = Math.max(1, nextHistoryResultIds.length);
  const nextMastered = previous ? (isNewAttempt && previous.mastered ? false : previous.mastered) : false;

  // Preserve teacher metadata and a manually matched original until a batch binding supersedes it.
  const original =
    question ??
    (previous?.paperQuestionId ? await db.get('paperQuestions', previous.paperQuestionId) : undefined);
  const stem =
    original?.stemLatex ?? (previous?.stemLatex || result.wrongExcerptLatex) ?? '';
  const analysisLatex = hideAnalysis
    ? ''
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
    questionResultId: result.id,
    paperQuestionId: original?.id ?? null,
    questionId: effectiveQuestionId ?? previous?.questionId ?? null,
    attemptCount: nextAttemptCount,
    historyResultIds: nextHistoryResultIds,
    title: previous?.title ?? '第 ' + result.questionNo + ' 题',
    stemLatex: stem,
    studentWrongLatex: result.studentAnswerLatex,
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
export async function linkPaper(
  db: Repositories,
  batch: Batch,
  paperId: string,
  storage?: StorageAdapter,
) {
  const retiredFigureKeys: string[] = [];
  const retiredCorrectionKeys: string[] = [];
  const res = await db.transaction(async (tx) => {
    const live = await tx.lock('batches', batch.id),
      paper = await tx.get('papers', paperId);
    if (!live || !paper || live.ownerId !== paper.ownerId) throw new Error('无法关联试卷');
    const oldPaperId = live.paperId && live.paperId !== paperId ? live.paperId : null;
    const map = questionMap(await tx.list('paperQuestions', { paperId }));
    const paperItemsList = await tx.list('paperItems', { paperId });
    const itemById = new Map(paperItemsList.map((it) => [it.id, it]));
    const itemByNormNo = new Map(paperItemsList.map((it) => [normalizeQuestionNo(it.no), it]));
    const stamp = now();
    let matched = 0;
    for (const sub of await tx.list('submissions', { batchId: live.id })) {
      const lockedSub = await tx.lock('submissions', sub.id);
      if (lockedSub && lockedSub.answerSheetWarning) {
        await tx.put('submissions', {
          ...lockedSub,
          answerSheetWarning: null,
          updatedAt: stamp,
        });
      }
      for (const row of await tx.list('questionResults', { submissionId: sub.id })) {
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
        if (!q && row.paperQuestionId) {
          const old = await findMistakeForResult(tx, live.ownerId, row);
          if (old?.paperQuestionId === row.paperQuestionId) {
            await tx.put('mistakes', {
              ...old,
              paperQuestionId: null,
              ...(old.questionId && old.questionId === row.questionId ? { questionId: null } : {}),
            });
          }
        }
        await syncMistake(tx, live.ownerId, saved, q, retiredFigureKeys, retiredCorrectionKeys);
        if (sub.studentId && sub.studentId !== live.ownerId) {
          const existingStuMistake = await findMistakeForResult(tx, sub.studentId, row);
          if (existingStuMistake) {
            await syncMistake(
              tx,
              sub.studentId,
              saved,
              q,
              retiredFigureKeys,
              retiredCorrectionKeys,
              undefined,
              undefined,
              !live.showAnswers,
            );
          }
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

export interface PromoteOverrideFile {
  data: Buffer;
  mime: Submission['sourceFiles'][number]['mime'];
  name: string;
}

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
        await storage.put(destKey, f.data);
        copiedSources.push({ key: destKey, mime: f.mime, name: f.name, bytes: f.data.length });
      }
    } else if (preSub) {
      // 1. 独立复制全部原文件至 originals/paper/{paperId}/...（写入前即登记目标键，防止 put 落盘后回执丢失遗留孤儿对象）
      for (let i = 0; i < preSub.sourceFiles.length; i++) {
        const f = preSub.sourceFiles[i];
        const ext = f.key.includes('.') ? f.key.slice(f.key.lastIndexOf('.')) : '';
        const destKey = `originals/paper/${paperId}/${i}-${randomUUID()}${ext}`;
        const data = await storage.get(f.key, 21_000_000);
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
        const liveBatch = await tx.lock('batches', batch.id);
        if (!liveBatch) throw new Conflict('批次不存在');
        const oldAutoDraftId = liveBatch.paperId;
        if (oldAutoDraftId) {
          const existingPaper = await tx.get('papers', oldAutoDraftId);
          if (!isAutoDraftPaper(existingPaper)) {
            throw new Conflict('当前批次已关联结构化试卷，请勿重复固化');
          }
        }
        const paperTitle = title?.trim() || `${liveBatch.title}`;
        const ts = now();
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
    const promoted = await db.transaction(async (tx) => {
      const liveBatch = await tx.lock('batches', batch.id);
      if (!liveBatch) throw new Conflict('批次不存在');
      const oldAutoDraftId = liveBatch.paperId;
      if (oldAutoDraftId) {
        const existingPaper = await tx.get('papers', oldAutoDraftId);
        if (!isAutoDraftPaper(existingPaper)) {
          throw new Conflict('当前批次已关联结构化试卷，请勿重复固化');
        }
      }

      const liveSub = await tx.lock('submissions', resolvedSubId);
      if (!liveSub || liveSub.batchId !== liveBatch.id || liveSub.status !== 'done') {
        throw new Conflict('源答卷状态已变更，请刷新后重试');
      }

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
        const subRows = await tx.list('questionResults', { submissionId: liveSub.id });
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
        const rows = (await tx.list('questionResults', { submissionId: liveSub.id })).sort(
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
      const allSubs = (await tx.list('submissions', { batchId: liveBatch.id })).sort((a, b) =>
        a.id.localeCompare(b.id),
      );
      for (const s of allSubs) {
        const lockedSub = s.id !== liveSub.id ? await tx.lock('submissions', s.id) : liveSub;
        if (lockedSub && lockedSub.answerSheetWarning) {
          await tx.put('submissions', { ...lockedSub, answerSheetWarning: null, updatedAt: now() });
        }
        for (const row of await tx.list('questionResults', { submissionId: s.id })) {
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
          await syncMistake(tx, liveBatch.ownerId, savedRow, q, retiredFigureKeys);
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
    return promoted;
  } catch (err) {
    await Promise.allSettled(writtenKeys.map((k) => storage.delete(k)));
    throw err;
  }
}
