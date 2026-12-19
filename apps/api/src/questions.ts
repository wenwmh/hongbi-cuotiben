import { createHash, randomUUID } from 'node:crypto';
import { listIn, listLite, listQuestionsPage } from '@hongbi/db';
import type { Repositories, SearchFilter } from '@hongbi/db';
import {
  LOCAL_EMBEDDING_SPACE,
  localTextEmbedding1536,
  normalizeLatexForSearch,
  sanitizeSvg,
} from '@hongbi/grading-core';
import type { StorageAdapter } from '@hongbi/grading-core';
import {
  isProgrammaticDiagramKind,
  normalizeVisionImage,
  paperTex,
  synthesizeQuestionDiagram,
} from '@hongbi/pi-grader';
import type { PageImage } from '@hongbi/pi-grader';
import {
  alignCompositeMaxScore,
  computeQuestionFingerprint,
  createPoolQuestionInput,
  id,
  normalizeChoiceOptions,
  poolQuestion,
  sameQuestionSolution,
  redrawQuestionFigureInput,
  scalePartScores,
  sumPartsMaxScore,
  updatePoolQuestionInput,
  z,
} from '@hongbi/schema';
import type {
  Entities,
  FigureKind,
  OptionLayout,
  PaperQuestion,
  PoolQuestion,
  QuestionPart,
  StructuredOption,
} from '@hongbi/schema';
import {
  byOrder,
  cleanupRetiredQuestionFigureKeys,
  collectQuestionFigureKeys,
  now,
} from '@hongbi/worker';
import type { Actor, Context } from './context.js';
import {
  bad,
  deny,
  exists,
  HttpError,
  LEGACY_UPLOAD_JSON_BODY_LIMIT,
  one,
  parseOptionalBody,
  prefix,
  requireState,
  stripEmbedding,
} from './context.js';
import { createInteractiveAbortSignal, decodeImageByMagic } from './mistakes.js';
import { assertExpectedUpdatedAt, compareLockId, nextUpdatedAt } from './deletion-guards.js';
import { lockLinkedMistakes } from './linked-mistakes.js';
import { searchQuestionPage } from './question-search.js';
import {
  assertPaperIdleForRebind,
  lockPaperBatches,
  lockUnusedMirror,
} from './variant-rebind.js';

export { cleanupRetiredQuestionFigureKeys };

const POOL_FIGURE_MAX_BYTES = 6 * 1024 * 1024;
const REDRAW_FIGURE_TIMEOUT_MS = 60_000;
const IMAGE_MIME_EXT: Record<'image/jpeg' | 'image/png' | 'image/webp', string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

// Adding a reference or reindexing changes metadata even when the content is identical.
const questionContent = poolQuestion.omit({
  usageCount: true, updatedAt: true, embedding: true, embeddingSpace: true, normalizedText: true,
});
export function questionVersion(question: PoolQuestion) {
  return createHash('sha256').update(JSON.stringify(questionContent.parse(question))).digest('hex');
}

export class LockOrderRetryError extends Error {
  constructor() {
    super('LOCK_ORDER_RETRY');
  }
}

export async function withLockOrderRetry<T>(fn: () => Promise<T>, maxAttempts = 4): Promise<T> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof LockOrderRetryError) continue;
      throw err;
    }
  }
  throw new HttpError(409, '题目关联试卷发生并发变更，请重试');
}

export function applyPartScoresOverride(
  parts: readonly QuestionPart[],
  partScoresOverride: Record<string, number> | null | undefined,
): QuestionPart[] {
  if (!partScoresOverride || parts.length === 0) return [...parts];
  return parts.map((part) =>
    Object.hasOwn(partScoresOverride, part.id)
      ? { ...part, maxScore: partScoresOverride[part.id] }
      : part,
  );
}

/**
 * 校验客户端传入的 structuredOptions[].figureImageKey / parts[].figureImageKey，
 * 仅允许为 null 或保留当前题目已有的合法存储 key，防止跨租户任意路径注入。
 */
export function validateSubFigureImageKeys(opts: {
  existing?: Partial<Pick<PoolQuestion, 'structuredOptions' | 'parts'>> | null;
  structuredOptions?: readonly StructuredOption[];
  parts?: readonly QuestionPart[];
}) {
  const allowed = new Set<string>();
  if (opts.existing) {
    for (const o of opts.existing.structuredOptions ?? []) {
      if (o.figureImageKey) allowed.add(o.figureImageKey);
    }
    for (const p of opts.existing.parts ?? []) {
      if (p.figureImageKey) allowed.add(p.figureImageKey);
      for (const o of p.structuredOptions) {
        if (o.figureImageKey) allowed.add(o.figureImageKey);
      }
    }
  }
  const check = (key: string | null | undefined) => {
    if (key && !allowed.has(key)) {
      bad('不允许直接引用未授权的子题或选项配图路径');
    }
  };
  for (const o of opts.structuredOptions ?? []) {
    check(o.figureImageKey);
  }
  for (const p of opts.parts ?? []) {
    check(p.figureImageKey);
    for (const o of p.structuredOptions) {
      check(o.figureImageKey);
    }
  }
}

/**
 * 统一解析 PATCH 请求中的选项与布局输入：
 * - 非选择题统一清空选项与布局；
 * - 同时传入冲突的 optionsJson 与 structuredOptions 时返回 400；
 * - 仅传 optionsJson 时按 key 保留原 structuredOptions 上的单选项 figureSvg/figureImageKey；
 * - 向原 in_stem_figure 题目补填实质内容且未显式要求保持 in_stem_figure 时，自动复位 optionLayout='auto'。
 */
export function resolvePatchOptionsInput(opts: {
  nextKind: PoolQuestion['kind'];
  patchStructuredOptions?: readonly StructuredOption[];
  patchOptionsJson?: readonly string[];
  patchOptionLayout?: OptionLayout;
  liveStructuredOptions: readonly StructuredOption[];
  liveOptionsJson: readonly string[];
  liveOptionLayout: OptionLayout;
  hasFigure: boolean;
}): {
  structuredOptions?: readonly StructuredOption[];
  optionsJson?: readonly string[];
  optionLayout: OptionLayout;
} {
  if (opts.nextKind !== 'choice') {
    return {
      structuredOptions: [],
      optionsJson: [],
      optionLayout: 'auto',
    };
  }

  const hasPatchStructured = opts.patchStructuredOptions !== undefined;
  const hasPatchJson = opts.patchOptionsJson !== undefined;

  if (hasPatchStructured && hasPatchJson) {
    const cleanStructured = opts.patchStructuredOptions!;
    const cleanJson = opts.patchOptionsJson!.map((s) => s.trim()).filter(Boolean);
    if (cleanStructured.length > 0 && cleanJson.length > 0) {
      const parsedJson = normalizeChoiceOptions({
        kind: 'choice',
        stemLatex: 'x',
        optionsJson: cleanJson,
        optionLayout: opts.patchOptionLayout ?? 'auto',
        hasFigure: opts.hasFigure,
      }).structuredOptions;
      const mismatch =
        parsedJson.length !== cleanStructured.length ||
        parsedJson.some(
          (pj, idx) =>
            pj.key.toUpperCase() !== cleanStructured[idx].key.trim().toUpperCase() ||
            pj.contentLatex.trim() !== (cleanStructured[idx].contentLatex ?? '').trim(),
        );
      if (mismatch) {
        bad('optionsJson 与 structuredOptions 内容不一致，请仅提交其中一个权威字段或保持两者一致');
      }
    }
  }

  let resolvedStructured: readonly StructuredOption[] | undefined;
  let resolvedOptionsJson: readonly string[] | undefined;

  if (hasPatchStructured) {
    resolvedStructured = opts.patchStructuredOptions;
    resolvedOptionsJson = undefined;
  } else if (hasPatchJson) {
    const cleanJson = opts.patchOptionsJson!.map((s) => s.trim()).filter(Boolean);
    const liveHasOptionFigures = opts.liveStructuredOptions.some(
      (o) => Boolean(o.figureSvg) || Boolean(o.figureImageKey),
    );
    if (liveHasOptionFigures && cleanJson.length > 0) {
      const parsed = normalizeChoiceOptions({
        kind: 'choice',
        stemLatex: 'x',
        optionsJson: cleanJson,
        optionLayout: 'auto',
        hasFigure: false,
      }).structuredOptions;
      const liveByKey = new Map(opts.liveStructuredOptions.map((o) => [o.key.trim().toUpperCase(), o]));
      resolvedStructured = parsed.map((o) => {
        const prev = liveByKey.get(o.key.trim().toUpperCase());
        return {
          ...o,
          figureSvg: prev?.figureSvg ?? null,
          figureImageKey: prev?.figureImageKey ?? null,
        };
      });
      resolvedOptionsJson = undefined;
    } else {
      resolvedStructured = undefined;
      resolvedOptionsJson = cleanJson;
    }
  } else {
    resolvedStructured = opts.liveStructuredOptions;
    resolvedOptionsJson = opts.liveOptionsJson;
  }

  const probe = normalizeChoiceOptions({
    kind: 'choice',
    stemLatex: 'x',
    structuredOptions: resolvedStructured,
    optionsJson: resolvedOptionsJson,
    optionLayout: 'auto',
    hasFigure: false,
  });
  const hasSubstantiveOptions = probe.structuredOptions.some(
    (o) => o.contentLatex.trim().length > 0 || Boolean(o.figureSvg) || Boolean(o.figureImageKey),
  );

  if (opts.patchOptionLayout === 'in_stem_figure' && hasSubstantiveOptions) {
    bad('题图内嵌选项模式（in_stem_figure）不支持同时提交文字或独立配图选项');
  }

  let resolvedLayout: OptionLayout;
  if (opts.patchOptionLayout !== undefined) {
    resolvedLayout = opts.patchOptionLayout;
  } else if (opts.liveOptionLayout === 'in_stem_figure' && hasSubstantiveOptions) {
    resolvedLayout = 'auto';
  } else {
    resolvedLayout = opts.liveOptionLayout;
  }

  return {
    structuredOptions: resolvedStructured,
    optionsJson: resolvedOptionsJson,
    optionLayout: resolvedLayout,
  };
}

/**
 * 统一解析并校验复合题试卷槽位分值与 partScoresOverride，强制保证 sum(parts) === maxScore。
 */
export function resolveCompositeSlotScores(
  parts: readonly QuestionPart[],
  defaultMaxScore: number,
  requestedMaxScore?: number,
  requestedOverride?: Record<string, number> | null,
): { maxScore: number; partScoresOverride: Record<string, number> | null } {
  if (parts.length === 0) {
    if (requestedOverride && Object.keys(requestedOverride).length > 0) {
      bad('非复合题不支持设置小问分值覆写');
    }
    return {
      maxScore: requestedMaxScore ?? defaultMaxScore,
      partScoresOverride: null,
    };
  }

  const validPartIds = new Set(parts.map((p) => p.id));
  const basePartsSum = sumPartsMaxScore(parts);

  if (requestedOverride !== undefined && requestedOverride !== null) {
    for (const partId of Object.keys(requestedOverride)) {
      if (!validPartIds.has(partId)) {
        bad(`小问分值覆写包含无效的小问 ID：${partId}`);
      }
    }
    const adjustedParts = applyPartScoresOverride(parts, requestedOverride);
    const adjustedSum = sumPartsMaxScore(adjustedParts);
    if (requestedMaxScore !== undefined) {
      if (Math.round(requestedMaxScore * 100) !== Math.round(adjustedSum * 100)) {
        bad('复合题试卷总分必须等于各小问覆写分值之和');
      }
      return { maxScore: requestedMaxScore, partScoresOverride: requestedOverride };
    }
    return { maxScore: adjustedSum, partScoresOverride: requestedOverride };
  }

  // requestedOverride is undefined or null
  if (
    requestedMaxScore !== undefined &&
    Math.round(requestedMaxScore * 100) !== Math.round(basePartsSum * 100)
  ) {
    return {
      maxScore: requestedMaxScore,
      partScoresOverride: scalePartScores(parts, requestedMaxScore),
    };
  }

  return {
    maxScore: basePartsSum,
    partScoresOverride: null,
  };
}

/**
 * 在 errata 更新母题小问或默认分值后，重新对齐单个试卷槽位的 maxScore 与 partScoresOverride。
 */
export function reconcileSlotAfterErrata(
  updatedParts: readonly QuestionPart[],
  updatedDefaultMaxScore: number,
  previousDefaultMaxScore: number,
  slot: Entities['paperItems'],
): { maxScore: number; partScoresOverride: Record<string, number> | null; changed: boolean } {
  if (updatedParts.length === 0) {
    const changed = slot.partScoresOverride !== null;
    return {
      maxScore: slot.maxScore,
      partScoresOverride: null,
      changed,
    };
  }

  const hadCustomScore =
    slot.partScoresOverride !== null ||
    Math.round(slot.maxScore * 100) !== Math.round(previousDefaultMaxScore * 100);

  if (!hadCustomScore) {
    const nextMaxScore = sumPartsMaxScore(updatedParts);
    const changed =
      Math.round(slot.maxScore * 100) !== Math.round(nextMaxScore * 100) ||
      slot.partScoresOverride !== null;
    return {
      maxScore: nextMaxScore,
      partScoresOverride: null,
      changed,
    };
  }

  // Slot has a custom maxScore override: keep slot.maxScore and ensure partScoresOverride matches updatedParts and sums to slot.maxScore
  const validIds = new Set(updatedParts.map((p) => p.id));
  const currentOverride = slot.partScoresOverride;
  let overrideValid = false;
  if (currentOverride) {
    const keys = Object.keys(currentOverride);
    if (keys.every((k) => validIds.has(k))) {
      const applied = applyPartScoresOverride(updatedParts, currentOverride);
      if (Math.round(sumPartsMaxScore(applied) * 100) === Math.round(slot.maxScore * 100)) {
        overrideValid = true;
      }
    }
  }
  if (overrideValid) {
    return {
      maxScore: slot.maxScore,
      partScoresOverride: currentOverride,
      changed: false,
    };
  }
  const nextOverride =
    Math.round(slot.maxScore * 100) === Math.round(updatedDefaultMaxScore * 100)
      ? null
      : scalePartScores(updatedParts, slot.maxScore);
  return {
    maxScore: slot.maxScore,
    partScoresOverride: nextOverride,
    changed: true,
  };
}

/**
 * 严格校验候选题与入参题的顶层配图、分选项配图及复合题小问配图一致性，
 * 杜绝“有图复用无图”或“异图按文本误合并”，同时支持同图重扫字节级 SHA-256 精确去重。
 */
export async function isQuestionFigureMatching(
  candidate: PoolQuestion,
  incoming: {
    figureImageKey: string | null;
    figureSvg: string | null;
    figureTikz: string | null;
    figureBytesSha256?: string | null;
    structuredOptions?: readonly StructuredOption[];
    parts?: readonly QuestionPart[];
    figureBytesSha256ByKey?: ReadonlyMap<string, string>;
  },
  storage?: StorageAdapter,
): Promise<boolean> {
  const hashCache = new Map<string, string | null>();
  const getKeySha256 = async (key: string | null | undefined, explicitHash?: string | null): Promise<string | null> => {
    if (explicitHash) return explicitHash;
    const trimmed = key?.trim();
    if (!trimmed) return null;
    const fromMap = incoming.figureBytesSha256ByKey?.get(trimmed);
    if (fromMap) return fromMap;
    if (hashCache.has(trimmed)) return hashCache.get(trimmed) ?? null;
    if (!storage) return null;
    const buf = await storage.get(trimmed).catch(() => undefined);
    const hash = buf ? createHash('sha256').update(buf).digest('hex') : null;
    hashCache.set(trimmed, hash);
    return hash;
  };

  const rasterKeysMatch = async (
    candKey: string | null | undefined,
    incKey: string | null | undefined,
    incExplicitHash?: string | null,
  ): Promise<boolean> => {
    const cKey = candKey?.trim() || null;
    const iKey = incKey?.trim() || null;
    const candHas = Boolean(cKey);
    const incHas = Boolean(iKey || incExplicitHash);
    if (candHas !== incHas) return false;
    if (!candHas) return true;
    if (cKey && iKey && cKey === iKey) return true;
    const [candHash, incHash] = await Promise.all([
      getKeySha256(cKey),
      getKeySha256(iKey, incExplicitHash),
    ]);
    return Boolean(candHash && incHash && candHash === incHash);
  };

  const candHasImg = Boolean(candidate.figureImageKey);
  const candHasSvg = Boolean(candidate.figureSvg?.trim());
  const candHasTikz = Boolean(candidate.figureTikz?.trim());
  const candHasTopFig = candHasImg || candHasSvg || candHasTikz;

  const incHasImg = Boolean(incoming.figureImageKey || incoming.figureBytesSha256);
  const incHasSvg = Boolean(incoming.figureSvg?.trim());
  const incHasTikz = Boolean(incoming.figureTikz?.trim());
  const incHasTopFig = incHasImg || incHasSvg || incHasTikz;

  if (candHasTopFig !== incHasTopFig) return false;
  if (candHasTopFig) {
    if ((candidate.figureSvg?.trim() ?? '') !== (incoming.figureSvg?.trim() ?? '')) return false;
    if ((candidate.figureTikz?.trim() ?? '') !== (incoming.figureTikz?.trim() ?? '')) return false;
    if (!(await rasterKeysMatch(candidate.figureImageKey, incoming.figureImageKey, incoming.figureBytesSha256))) {
      return false;
    }
  }

  const optionsMatch = async (
    candOpts: readonly StructuredOption[],
    incOpts: readonly StructuredOption[],
  ): Promise<boolean> => {
    const candHasAny = candOpts.some((o) => Boolean(o.figureSvg?.trim() || o.figureImageKey?.trim()));
    const incHasAny = incOpts.some((o) => Boolean(o.figureSvg?.trim() || o.figureImageKey?.trim()));
    if (!candHasAny && !incHasAny) return true;
    if (candHasAny !== incHasAny) return false;
    if (candOpts.length !== incOpts.length) return false;
    const candByKey = new Map(candOpts.map((o) => [o.key.trim().toUpperCase(), o]));
    for (const incOpt of incOpts) {
      const k = incOpt.key.trim().toUpperCase();
      const candOpt = candByKey.get(k);
      if (!candOpt) return false;
      if ((candOpt.figureSvg?.trim() ?? '') !== (incOpt.figureSvg?.trim() ?? '')) return false;
      if (!(await rasterKeysMatch(candOpt.figureImageKey, incOpt.figureImageKey))) {
        return false;
      }
    }
    return true;
  };

  const incStructured = incoming.structuredOptions ?? [];
  if (!(await optionsMatch(candidate.structuredOptions ?? [], incStructured))) {
    return false;
  }

  const candParts = candidate.parts ?? [];
  const incParts = incoming.parts ?? [];
  const candPartsHaveFig = candParts.some(
    (p) =>
      Boolean(p.figureSvg?.trim() || p.figureImageKey?.trim()) ||
      p.structuredOptions.some((o) => Boolean(o.figureSvg?.trim() || o.figureImageKey?.trim())),
  );
  const incPartsHaveFig = incParts.some(
    (p) =>
      Boolean(p.figureSvg?.trim() || p.figureImageKey?.trim()) ||
      p.structuredOptions.some((o) => Boolean(o.figureSvg?.trim() || o.figureImageKey?.trim())),
  );
  if (candPartsHaveFig || incPartsHaveFig) {
    if (candParts.length !== incParts.length) return false;
    for (let idx = 0; idx < candParts.length; idx++) {
      const cp = candParts[idx];
      const ip = incParts[idx];
      if ((cp.figureSvg?.trim() ?? '') !== (ip.figureSvg?.trim() ?? '')) return false;
      if (!(await rasterKeysMatch(cp.figureImageKey, ip.figureImageKey))) return false;
      if (!(await optionsMatch(cp.structuredOptions ?? [], ip.structuredOptions ?? []))) return false;
    }
  }

  return true;
}

export function formatPartNoLabel(partNo: string): string {
  const trimmed = partNo.trim();
  if (!trimmed) return '(1)';
  if (/^[（(].+[）)]$/u.test(trimmed)) return trimmed;
  if (/^[\u2460-\u2473]$/u.test(trimmed)) return trimmed;
  return `(${trimmed})`;
}

/**
 * 兼容复合题 parts[] 的整卷 XeLaTeX 渲染：无小问时 100% 透传 paperTex，有小问时完整输出母题与各小问。
 */
export function renderPaperFullLatex(
  title: string,
  questions: readonly Omit<PaperQuestion, 'embedding'>[],
): string {
  const expanded = questions.map((q) => {
    if (!q.parts || q.parts.length === 0) return q;
    const partStemBlocks = q.parts.map((part) => {
      const label = formatPartNoLabel(part.partNo);
      const optLines =
        part.optionLayout === 'in_stem_figure'
          ? []
          : part.structuredOptions
              .filter((o) => o.contentLatex.trim().length > 0)
              .map((o) => `\\par ${o.key}. ${o.contentLatex}`);
      return [`${label} [${part.maxScore}分] ${part.stemLatex}`, ...optLines].join('\n');
    });
    const partAnswerBlocks = q.parts
      .filter((part) => part.answerLatex.trim().length > 0)
      .map((part) => `${formatPartNoLabel(part.partNo)} ${part.answerLatex}`);
    const partAnalysisBlocks = q.parts
      .filter((part) => part.analysisLatex.trim().length > 0)
      .map((part) => `${formatPartNoLabel(part.partNo)} ${part.analysisLatex}`);
    return {
      ...q,
      stemLatex: [q.stemLatex, ...partStemBlocks].filter(Boolean).join('\n\n'),
      answerLatex: [q.answerLatex, ...partAnswerBlocks].filter(Boolean).join('\n'),
      analysisLatex: [q.analysisLatex, ...partAnalysisBlocks].filter(Boolean).join('\n\n'),
    };
  });
  return paperTex(title, expanded);
}

/**
 * 兼容复合题 parts[] 与 in_stem_figure 的整卷 Markdown 导出。
 */
export function renderPaperMarkdown(
  title: string,
  questions: readonly Omit<PaperQuestion, 'embedding'>[],
): string {
  const blocks: string[] = [`# ${title}`];
  for (const q of questions) {
    const lines: string[] = [`## ${q.no}`];
    if (q.stemLatex) lines.push(q.stemLatex);
    if (q.optionLayout !== 'in_stem_figure' && q.optionsJson.length > 0) {
      lines.push(...q.optionsJson);
    }
    if (q.figureSvg) lines.push(q.figureSvg);
    if (q.figureCaption) lines.push(q.figureCaption);
    if (q.parts && q.parts.length > 0) {
      for (const part of q.parts) {
        const label = formatPartNoLabel(part.partNo);
        lines.push(`### ${label} [${part.maxScore}分]`);
        if (part.stemLatex) lines.push(part.stemLatex);
        if (part.optionLayout !== 'in_stem_figure') {
          for (const opt of part.structuredOptions) {
            if (opt.contentLatex.trim()) {
              lines.push(`${opt.key}. ${opt.contentLatex}`);
            }
          }
        }
        if (part.figureSvg) lines.push(part.figureSvg);
        if (part.answerLatex.trim()) lines.push(`答案：${part.answerLatex}`);
        if (part.analysisLatex.trim()) lines.push(`解析：${part.analysisLatex}`);
      }
    }
    if (q.answerLatex.trim()) lines.push(`答案：${q.answerLatex}`);
    if (q.analysisLatex.trim()) lines.push(`解析：${q.analysisLatex}`);
    blocks.push(lines.filter(Boolean).join('\n\n'));
  }
  blocks.push('');
  return blocks.join('\n\n');
}

export interface NormalizeQuestionContentInput {
  kind: PoolQuestion['kind'];
  stemLatex: string;
  optionsJson?: readonly string[];
  structuredOptions?: readonly StructuredOption[];
  optionLayout?: OptionLayout;
  parts?: readonly QuestionPart[];
  figureKind?: PoolQuestion['figureKind'];
  figureSvg?: string | null;
  figureTikz?: string | null;
  figureImageKey?: string | null;
  knowledgePoints?: readonly string[];
}

export function normalizeQuestionContent(input: NormalizeQuestionContentInput) {
  const sanitizedFigureSvg = sanitizeSvg(input.figureSvg);
  const hasFigure = Boolean(
    input.figureImageKey ||
      sanitizedFigureSvg ||
      input.figureTikz ||
      (input.figureKind && input.figureKind !== 'none'),
  );
  const normalizedChoice = normalizeChoiceOptions({
    kind: input.kind,
    stemLatex: input.stemLatex,
    optionsJson: input.optionsJson,
    structuredOptions: input.structuredOptions,
    optionLayout: input.optionLayout,
    hasFigure,
  });
  const sanitizedStructuredOptions = normalizedChoice.structuredOptions.map((opt) => ({
    ...opt,
    figureSvg: sanitizeSvg(opt.figureSvg),
  }));
  const normalizedParts = (input.parts ?? []).map((part) => {
    const partSvg = sanitizeSvg(part.figureSvg);
    const partHasFigure = Boolean(part.figureImageKey || partSvg);
    const normPartChoice = normalizeChoiceOptions({
      kind: part.kind,
      stemLatex: part.stemLatex,
      structuredOptions: part.structuredOptions,
      optionLayout: part.optionLayout,
      hasFigure: partHasFigure,
    });
    return {
      ...part,
      stemLatex: normPartChoice.stemLatex,
      structuredOptions: normPartChoice.structuredOptions.map((opt) => ({
        ...opt,
        figureSvg: sanitizeSvg(opt.figureSvg),
      })),
      optionLayout: normPartChoice.optionLayout,
      figureSvg: partSvg,
    };
  });

  const searchPieces = [
    normalizedChoice.stemLatex,
    ...normalizedChoice.optionsJson,
    ...sanitizedStructuredOptions.map((o) => o.contentLatex),
    ...normalizedParts.flatMap((p) => [
      p.stemLatex,
      ...p.structuredOptions.map((o) => o.contentLatex),
    ]),
  ].filter((s) => s.trim().length > 0);

  const normalizedText = normalizeLatexForSearch(
    searchPieces.join(' '),
    input.knowledgePoints ? [...input.knowledgePoints] : [],
  );
  const contentFingerprint = computeQuestionFingerprint({
    kind: input.kind,
    stemLatex: normalizedChoice.stemLatex,
    structuredOptions: sanitizedStructuredOptions,
    optionsJson: normalizedChoice.optionsJson,
    parts: normalizedParts,
  });

  return {
    stemLatex: normalizedChoice.stemLatex,
    optionsJson: normalizedChoice.optionsJson,
    structuredOptions: sanitizedStructuredOptions,
    optionLayout: normalizedChoice.optionLayout,
    parts: normalizedParts,
    figureSvg: sanitizedFigureSvg,
    normalizedText,
    contentFingerprint,
  };
}

/**
 * 严格按全局锁序 papers (id asc) -> questions (id asc) 锁定与某题池题关联的全部试卷与母题；
 * 若加锁期间发现并发新增关联试卷，抛出 LockOrderRetryError 由外层安全重试，彻底杜绝 AB-BA 死锁。
 */
export async function lockPapersAndQuestion(
  tx: Repositories,
  questionId: string,
  extraPaperIds: readonly string[] = [],
): Promise<{
  liveQuestion: PoolQuestion | undefined;
  lockedPaperIds: Set<string>;
}> {
  const preItems = await tx.list('paperItems', { questionId });
  const prePqs = await listLite(tx, 'paperQuestions', { questionId });
  const initialPaperIds = [
    ...new Set([...extraPaperIds, ...preItems.map((i) => i.paperId), ...prePqs.map((p) => p.paperId)]),
  ].sort(compareLockId);

  for (const pid of initialPaperIds) {
    await tx.lock('papers', pid);
  }
  const liveQuestion = await tx.lock('questions', questionId);
  if (!liveQuestion) {
    return { liveQuestion: undefined, lockedPaperIds: new Set(initialPaperIds) };
  }

  const lockedSet = new Set(initialPaperIds);
  const postItems = await tx.list('paperItems', { questionId });
  const postPqs = await listLite(tx, 'paperQuestions', { questionId });
  for (const pid of [...postItems.map((i) => i.paperId), ...postPqs.map((p) => p.paperId)]) {
    if (!lockedSet.has(pid)) {
      throw new LockOrderRetryError();
    }
  }
  return { liveQuestion, lockedPaperIds: lockedSet };
}

/**
 * 安全同步关联错题（含教师侧与学生侧）：
 * - 按 mistake.id 升序加锁更新，防止死锁；
 * - 严禁向 showAnswers !== true 的学生错题行写入 analysisLatex，守住防泄题安全契约；
 * - normalizedText 变更时同步刷新本地向量或置空 embedding/embeddingSpace。
 */
export async function syncLinkedMistakesForQuestion(
  tx: Repositories,
  opts: {
    updated: PoolQuestion;
    linkedPqIds: readonly string[];
    stamp: string;
    retired: Set<string>;
    autoLocalEmbed: boolean;
  },
) {
  const { updated, linkedPqIds, stamp, retired, autoLocalEmbed } = opts;
  const { mistakes: locked, qrs } = await lockLinkedMistakes(tx, updated.id, linkedPqIds);
  const batchByQrId = new Map<string, Entities['batches']>();
  if (locked.some((m) => m.ownerId !== updated.ownerId)) {
    const subIds = qrs.map((qr) => qr.submissionId);
    const subs = await listIn(tx, 'submissions', 'id', subIds);
    const subById = new Map(subs.map((s) => [s.id, s]));
    const batchIds = subs.map((s) => s.batchId);
    const batches = await listIn(tx, 'batches', 'id', batchIds);
    const batchById = new Map(batches.map((b) => [b.id, b]));
    for (const qr of qrs) {
      const sub = subById.get(qr.submissionId);
      const batch = sub ? batchById.get(sub.batchId) : undefined;
      if (batch) batchByQrId.set(qr.id, batch);
    }
  }

  for (const lockedM of locked) {
    if (lockedM.figureImageKey && lockedM.figureImageKey !== updated.figureImageKey) {
      retired.add(lockedM.figureImageKey);
    }
    let nextAnalysisLatex: string;
    if (lockedM.ownerId === updated.ownerId) {
      nextAnalysisLatex = updated.analysisLatex;
    } else {
      const batch = lockedM.questionResultId ? batchByQrId.get(lockedM.questionResultId) : undefined;
      nextAnalysisLatex = batch?.published && batch.showAnswers ? updated.analysisLatex : '';
    }
    const textChanged = lockedM.normalizedText !== updated.normalizedText;
    const nextEmbedding = !textChanged
      ? lockedM.embedding
      : lockedM.ownerId === updated.ownerId && autoLocalEmbed
        ? localTextEmbedding1536(updated.normalizedText || updated.stemLatex)
        : null;
    const nextEmbeddingSpace = !textChanged
      ? lockedM.embeddingSpace
      : lockedM.ownerId === updated.ownerId && autoLocalEmbed
        ? LOCAL_EMBEDDING_SPACE
        : '';

    await tx.put('mistakes', {
      ...lockedM,
      questionId: updated.id,
      stemLatex: updated.stemLatex,
      analysisLatex: nextAnalysisLatex,
      figureSvg: updated.figureSvg,
      figureImageKey: updated.figureImageKey,
      figureMode: updated.figureMode,
      normalizedText: updated.normalizedText,
      embedding: nextEmbedding,
      embeddingSpace: nextEmbeddingSpace,
      updatedAt: stamp,
    });
  }
}

/**
 * 将已更新的题池母题同步到全部引用试卷的 paper_items、paper_questions、papers.fullLatex 以及关联 mistakes。
 * 调用方须先通过 lockPapersAndQuestion 按 papers (asc) -> questions (asc) 锁序持锁。
 */
export async function syncPoolQuestionToPapersAndMistakes(
  tx: Repositories,
  opts: {
    updated: PoolQuestion;
    previousDefaultMaxScore: number;
    stamp: string;
    retired: Set<string>;
    autoLocalEmbed: boolean;
    skipPaperQuestionId?: string;
  },
) {
  const { updated, previousDefaultMaxScore, stamp, retired, autoLocalEmbed, skipPaperQuestionId } = opts;
  const linkedItems = await tx.list('paperItems', { questionId: updated.id });
  const linkedPqs = await listLite(tx, 'paperQuestions', { questionId: updated.id });
  const itemById = new Map(linkedItems.map((pi) => [pi.id, pi]));
  const affectedPaperIds = new Set<string>();

  const updatedKeptKeys = new Set(collectQuestionFigureKeys(updated));

  for (const pq of [...linkedPqs].sort((a, b) => compareLockId(a.id, b.id))) {
    if (pq.id === skipPaperQuestionId) {
      affectedPaperIds.add(pq.paperId);
      continue;
    }
    const slot = itemById.get(pq.id);
    let effectiveMaxScore = slot?.maxScore ?? pq.maxScore;
    let effectivePartOverride = slot?.partScoresOverride ?? null;

    if (slot) {
      const reconciled = reconcileSlotAfterErrata(
        updated.parts,
        updated.defaultMaxScore,
        previousDefaultMaxScore,
        slot,
      );
      effectiveMaxScore = reconciled.maxScore;
      effectivePartOverride = reconciled.partScoresOverride;
      if (reconciled.changed) {
        await tx.put('paperItems', {
          ...slot,
          maxScore: reconciled.maxScore,
          partScoresOverride: reconciled.partScoresOverride,
          updatedAt: nextUpdatedAt(slot.updatedAt, stamp),
        });
      }
    }

    for (const prevKey of collectQuestionFigureKeys(pq)) {
      if (!updatedKeptKeys.has(prevKey)) {
        retired.add(prevKey);
      }
    }

    const effectiveParts = applyPartScoresOverride(updated.parts, effectivePartOverride);
    await tx.put('paperQuestions', {
      ...pq,
      kind: updated.kind,
      maxScore: effectiveMaxScore,
      stemLatex: updated.stemLatex,
      optionsJson: updated.optionsJson,
      structuredOptions: updated.structuredOptions,
      optionLayout: updated.optionLayout,
      parts: effectiveParts,
      answerLatex: updated.answerLatex,
      analysisLatex: updated.analysisLatex,
      answerSource: updated.answerSource,
      figureKind: updated.figureKind,
      diagramSpec: updated.diagramSpec,
      figureSvg: updated.figureSvg,
      figureTikz: updated.figureTikz,
      figureCaption: updated.figureCaption,
      figureImageKey: updated.figureImageKey,
      figureMode: updated.figureMode,
      knowledgePoints: updated.knowledgePoints,
      rubric: slot?.rubricOverride ?? updated.rubric,
      normalizedText: updated.normalizedText,
      embedding: updated.embedding,
      embeddingSpace: updated.embeddingSpace,
      updatedAt: nextUpdatedAt(pq.updatedAt, stamp),
    });
    affectedPaperIds.add(pq.paperId);
  }

  for (const pid of [...affectedPaperIds].sort(compareLockId)) {
    const livePaper = await tx.get('papers', pid);
    if (!livePaper) continue;
    const paperQs = (await listLite(tx, 'paperQuestions', { paperId: pid })).sort(byOrder);
    await tx.put('papers', {
      ...livePaper,
      fullLatex: renderPaperFullLatex(livePaper.title, paperQs),
      updatedAt: nextUpdatedAt(livePaper.updatedAt, stamp),
    });
  }

  await syncLinkedMistakesForQuestion(tx, {
    updated,
    linkedPqIds: linkedPqs.map((pq) => pq.id),
    stamp,
    retired,
    autoLocalEmbed,
  });
}

export async function redrawQuestionDiagramCore(
  ctx: Context,
  actor: Actor,
  target: {
    ownerId: string;
    stemLatex: string;
    parts?: readonly QuestionPart[];
    figureKind?: FigureKind;
    diagramSpec?: Record<string, unknown> | null;
    figureSvg: string | null;
    figureImageKey: string | null;
  },
  body: z.output<typeof redrawQuestionFigureInput>,
  opts?: {
    fallbackPageBuf?: () => Promise<Buffer | undefined>;
    signal?: AbortSignal;
  },
): Promise<{
  figureSvg: string;
  figureTikz: string;
  diagramSpec: Record<string, unknown>;
  figureKind: FigureKind;
  figureMode: 'svg';
}> {
  const { own, workflow, limitAi, recordAiUsage } = ctx;
  const { storage } = workflow.deps;
  own(actor, target.ownerId);
  opts?.signal?.throwIfAborted();

  const modelCfg = await workflow.model(target.ownerId, null, 'paper');
  opts?.signal?.throwIfAborted();
  limitAi(actor.id);

  const currentFigureKind: FigureKind = target.figureKind ?? 'none';
  const savedFigureKind: FigureKind =
    body.figureKind ??
    (isProgrammaticDiagramKind(currentFigureKind) || currentFigureKind === 'circuit'
      ? currentFigureKind
      : 'geometry');
  const synthFigureKind: FigureKind = savedFigureKind === 'circuit' ? 'geometry' : savedFigureKind;

  let referenceImage: PageImage | null = null;
  try {
    let refBuf: Buffer | undefined;
    if (target.figureImageKey) {
      refBuf = await storage
        .get(target.figureImageKey, POOL_FIGURE_MAX_BYTES, opts?.signal)
        .catch((err) => {
          if (opts?.signal?.aborted) throw err;
          return undefined;
        });
    }
    opts?.signal?.throwIfAborted();
    if (!refBuf && opts?.fallbackPageBuf) {
      refBuf = await opts.fallbackPageBuf().catch((err) => {
        if (opts?.signal?.aborted) throw err;
        return undefined;
      });
    }
    opts?.signal?.throwIfAborted();
    if (refBuf && refBuf.length > 0) {
      const normalized = await normalizeVisionImage(refBuf, { maxEdge: 1280, quality: 86 });
      opts?.signal?.throwIfAborted();
      referenceImage = {
        page: 1,
        data: normalized.data,
        mimeType: normalized.mimeType,
        label: '原题局部配图参考',
      };
    }
  } catch (err) {
    if (opts?.signal?.aborted) throw err;
    referenceImage = null;
  }

  const instructions = body.instructions?.trim() ?? '';
  const stemChunks = [target.stemLatex];
  if (savedFigureKind === 'circuit') {
    stemChunks.push('【图类说明】本题为电路/物理示意图，请使用几何线段、圆与标注点清晰绘制器件与连线。');
  }
  if (instructions) {
    stemChunks.push(`【教师重绘补充要求】${instructions}`);
  }
  const stemForSynth = stemChunks.join('\n\n');

  const forceFreshSynth =
    Boolean(instructions) ||
    (body.figureKind !== undefined && body.figureKind !== currentFigureKind) ||
    Boolean(target.figureSvg?.trim());

  const synthesized = await synthesizeQuestionDiagram({
    ask: workflow.client(modelCfg),
    renderDiagram: (spec, sig) => workflow.deps.py.renderDiagram(spec, sig),
    stemLatex: stemForSynth,
    parts: (target.parts ?? []).map((p) => ({ partNo: p.partNo, stemLatex: p.stemLatex })),
    figureKind: synthFigureKind,
    existingSpec: forceFreshSynth ? null : (target.diagramSpec ?? null),
    referenceImage,
    signal: opts?.signal,
    onMeta: (meta) => {
      recordAiUsage(actor.id, meta);
      workflow.deps.onAiUsage?.(target.ownerId, meta, 'extract_paper');
    },
  });

  opts?.signal?.throwIfAborted();
  if (!synthesized) {
    throw new HttpError(502, 'AI 矢量重绘未成功，请补充重绘说明后重试或保留原图配图');
  }

  return {
    figureSvg: synthesized.figureSvg,
    figureTikz: synthesized.figureTikz,
    diagramSpec: synthesized.diagramSpec,
    figureKind: savedFigureKind,
    figureMode: 'svg',
  };
}

function detectImageMime(buf: Buffer): string {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return 'image/jpeg';
}

export function questionRoutes(ctx: Context) {
  const { app, auth, teacher, own, workflow, limitUpload } = ctx;
  const { db, storage } = workflow.deps;

  async function resolveAutoLocalEmbed(ownerId: string): Promise<boolean> {
    try {
      const target = await workflow.resolveEmbeddingTarget(ownerId);
      return target.mode !== 'off' && !target.usesExternal;
    } catch {
      return false;
    }
  }

  async function canStudentReadQuestionFigure(student: Actor, questionId: string): Promise<boolean> {
    const subs = await db.list('submissions', { studentId: student.id });
    const batchIds = [...new Set(subs.map((s) => s.batchId))];
    const [batches, assignments, asSubs] = await Promise.all([
      batchIds.length > 0 ? listIn(db, 'batches', 'id', batchIds) : Promise.resolve([]),
      batchIds.length > 0 ? listIn(db, 'assignments', 'batchId', batchIds) : Promise.resolve([]),
      db.list('assignmentSubmissions', { studentId: student.id }),
    ]);

    const batchById = new Map(batches.map((b) => [b.id, b]));
    const onlineBatchIds = new Set(assignments.map((a) => a.batchId));
    const publishedBatchIds = new Set(batches.filter((b) => b.published).map((b) => b.id));
    const returnedSubIds = new Set(
      asSubs.filter((as) => as.state === 'returned' && as.submissionId).map((as) => as.submissionId!),
    );

    const isSubVisible = (s: Entities['submissions']): boolean => {
      if (onlineBatchIds.has(s.batchId)) {
        return publishedBatchIds.has(s.batchId) && returnedSubIds.has(s.id);
      }
      return publishedBatchIds.has(s.batchId);
    };

    const isMistakeAuthorized = async (mistakes: readonly Entities['mistakes'][]): Promise<boolean> => {
      if (mistakes.length === 0) return false;
      // Standalone student personal mistakes (no questionResultId) are always readable by owner.
      if (mistakes.some((m) => !m.questionResultId)) return true;
      const qrIds = mistakes.map((m) => m.questionResultId!).filter(Boolean);
      const qrs = await listIn(db, 'questionResults', 'id', qrIds);
      const qrById = new Map(qrs.map((qr) => [qr.id, qr]));
      const extraSubIds = [...new Set(qrs.map((qr) => qr.submissionId))];
      const qrSubs = await listIn(db, 'submissions', 'id', extraSubIds);
      const qrSubById = new Map(qrSubs.map((s) => [s.id, s]));
      const extraBatchIds = [...new Set(qrSubs.map((s) => s.batchId).filter((bid) => !batchById.has(bid)))];
      if (extraBatchIds.length > 0) {
        const [extraBatches, extraAsgns] = await Promise.all([
          listIn(db, 'batches', 'id', extraBatchIds),
          listIn(db, 'assignments', 'batchId', extraBatchIds),
        ]);
        for (const b of extraBatches) {
          batchById.set(b.id, b);
          if (b.published) publishedBatchIds.add(b.id);
        }
        for (const asgn of extraAsgns) {
          onlineBatchIds.add(asgn.batchId);
        }
      }
      for (const m of mistakes) {
        const qr = m.questionResultId ? qrById.get(m.questionResultId) : undefined;
        const sub = qr ? qrSubById.get(qr.submissionId) : undefined;
        if (!sub) return true;
        if (isSubVisible(sub)) return true;
      }
      return false;
    };

    // 1. 学生个人错题直接关联该 questionId（若源自在线作业，同步校验批次未处于撤回态）
    const directMistakes = await listLite(db, 'mistakes', { ownerId: student.id, questionId });
    if (await isMistakeAuthorized(directMistakes)) return true;

    // 找出绑定该 questionId 的 paperQuestions / paperItems（兼容尚未回填 questionId 的历史错题或答卷）
    const [linkedPqs, linkedPis] = await Promise.all([
      listLite(db, 'paperQuestions', { questionId }),
      db.list('paperItems', { questionId }),
    ]);
    const linkedPqIds = new Set(linkedPqs.map((pq) => pq.id));
    const linkedPiIds = new Set(linkedPis.map((pi) => pi.id));

    if (linkedPqIds.size > 0) {
      const studentMistakes = await listLite(db, 'mistakes', { ownerId: student.id });
      const matchingMistakes = studentMistakes.filter(
        (m) => m.paperQuestionId && linkedPqIds.has(m.paperQuestionId),
      );
      if (await isMistakeAuthorized(matchingMistakes)) return true;
    }

    // 2. 学生已发布线下批次或同时满足 (published && returned) 的在线作业答卷中包含该题
    if (subs.length === 0) return false;
    const visibleSubIds = subs.filter(isSubVisible).map((s) => s.id);
    if (visibleSubIds.length === 0) return false;

    const results = await listIn(db, 'questionResults', 'submissionId', visibleSubIds);
    return results.some(
      (r) =>
        r.questionId === questionId ||
        (Boolean(r.paperItemId) && linkedPiIds.has(r.paperItemId!)) ||
        (r.paperQuestionId !== null && linkedPqIds.has(r.paperQuestionId)),
    );
  }

  app.get(
    prefix + '/questions',
    {
      schema: {
        querystring: z.object({
          q: z.string().trim().max(400).optional(),
          mode: z.enum(['keyword', 'hybrid', 'rerank']).default('hybrid'),
          poolStatus: z.enum(['verified', 'candidate', 'incomplete', 'all']).optional(),
          kind: z.enum(['choice', 'boolean', 'fill', 'written']).optional(),
          subject: z.string().trim().max(200).optional(),
          ownerId: id.optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
          offset: z.coerce.number().int().min(0).default(0),
        }),
      },
    },
    async (req) => {
      const a = await teacher(req);
      const { q, mode, poolStatus, kind, subject, limit, offset } = req.query;
      const targetOwnerId = a.role === 'admin' && req.query.ownerId ? req.query.ownerId : a.id;

      const filter: SearchFilter = {
        ownerId: targetOwnerId,
        poolStatus: poolStatus && poolStatus !== 'all' ? poolStatus : undefined,
        includeIncomplete: poolStatus === 'all',
        kind,
        subject: subject || undefined,
      };
      if (q) {
        const page = await searchQuestionPage(ctx, filter, { q, mode, limit, offset });
        const ids = page.items.map(({ row }) => row.id);
        const liveCounts = ids.length > 0 ? await db.questionUsageCounts(ids) : new Map<string, number>();
        return {
          ...page,
          items: page.items.map(({ row, matchMeta }) => ({
            ...stripEmbedding(row),
            usageCount: liveCounts.get(row.id) ?? 0,
            matchMeta,
          })),
        };
      }

      const page = await listQuestionsPage(db, { ...filter, limit, offset });
      const ids = page.items.map((row) => row.id);
      const liveCounts = ids.length > 0 ? await db.questionUsageCounts(ids) : new Map<string, number>();
      return {
        items: page.items.map((row) => ({
          ...stripEmbedding(row),
          usageCount: liveCounts.get(row.id) ?? 0,
        })),
        total: page.total,
      };
    },
  );

  app.get(prefix + '/questions/:id', { schema: { params: one } }, async (req) => {
    const a = await teacher(req);
    const q = exists((await listLite(db, 'questions', { id: req.params.id }))[0]);
    own(a, q.ownerId);
    const [paperItems, paperQuestions, liveCounts] = await Promise.all([
      db.list('paperItems', { questionId: q.id }),
      listLite(db, 'paperQuestions', { questionId: q.id }),
      db.questionUsageCounts([q.id]),
    ]);
    const slotById = new Map<string, { paperId: string; no: string; maxScore: number; orderIndex: number; createdAt: string }>();
    for (const pi of paperItems) {
      slotById.set(pi.id, {
        paperId: pi.paperId,
        no: pi.no,
        maxScore: pi.maxScore,
        orderIndex: pi.orderIndex,
        createdAt: pi.createdAt,
      });
    }
    for (const pq of paperQuestions) {
      if (!slotById.has(pq.id)) {
        slotById.set(pq.id, {
          paperId: pq.paperId,
          no: pq.no,
          maxScore: pq.maxScore,
          orderIndex: pq.orderIndex,
          createdAt: pq.createdAt,
        });
      }
    }
    const slots = [...slotById.values()];
    const paperRows = await listIn(
      db,
      'papers',
      'id',
      slots.map((s) => s.paperId),
    );
    const paperById = new Map(paperRows.map((p) => [p.id, p]));
    const papers = slots
      .sort((x, y) => x.createdAt.localeCompare(y.createdAt) || x.orderIndex - y.orderIndex)
      .map((s) => {
        const p = paperById.get(s.paperId);
        if (!p) return null;
        return {
          paperId: p.id,
          title: a.role !== 'admin' && p.ownerId !== a.id ? '其他教师的试卷' : p.title,
          no: s.no,
          maxScore: s.maxScore,
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
    return {
      ...stripEmbedding(q),
      usageCount: liveCounts.get(q.id) ?? 0,
      papers,
    };
  });

  app.get(prefix + '/questions/:id/figure', { schema: { params: one } }, async (req, reply) => {
    const a = await auth(req);
    const q = exists((await listLite(db, 'questions', { id: req.params.id }))[0]);
    if (a.role === 'student') {
      const allowed = await canStudentReadQuestionFigure(a, q.id);
      if (!allowed) deny();
    } else {
      own(a, q.ownerId);
    }
    if (!q.figureImageKey) {
      throw new HttpError(404, '该题目没有原图配图');
    }
    const buf = await storage.get(q.figureImageKey).catch(() => undefined);
    if (!buf) {
      throw new HttpError(404, '原图配图不存在');
    }
    const etag = `"${createHash('sha1').update(q.figureImageKey).update(':').update(String(buf.length)).digest('hex')}"`;
    if (req.headers['if-none-match'] === etag) {
      return reply
        .code(304)
        .header('ETag', etag)
        .header('Cache-Control', 'private, max-age=300')
        .send();
    }
    return reply
      .header('X-Content-Type-Options', 'nosniff')
      .header('ETag', etag)
      .header('Cache-Control', 'private, max-age=300')
      .type(detectImageMime(buf))
      .send(buf);
  });

  app.post(
    prefix + '/questions',
    { bodyLimit: LEGACY_UPLOAD_JSON_BODY_LIMIT, schema: { body: createPoolQuestionInput } },
    async (req, reply) => {
    const a = await teacher(req);
    const { inlineFigure, deduplicate, ...fields } = req.body;

    validateSubFigureImageKeys({
      existing: null,
      structuredOptions: fields.structuredOptions,
      parts: fields.parts,
    });

    if (fields.parts.length > 0 && fields.defaultMaxScore !== undefined) {
      const partsTotal = sumPartsMaxScore(fields.parts);
      if (Math.round(fields.defaultMaxScore * 100) !== Math.round(partsTotal * 100)) {
        bad('复合题总分必须等于各小问分值之和');
      }
    }
    const resolvedDefaultMaxScore =
      fields.defaultMaxScore ?? alignCompositeMaxScore(fields.parts, 5);

    const qid = randomUUID();
    let uploadedFigureKey: string | null = null;
    let decodedFigureBuf: Buffer | null = null;
    let figureBytesSha256: string | null = null;

    if (inlineFigure) {
      limitUpload(a.id);
      const decoded = decodeImageByMagic(inlineFigure.data, POOL_FIGURE_MAX_BYTES);
      const ext = IMAGE_MIME_EXT[decoded.mime];
      uploadedFigureKey = `questions/${qid}/figures/${randomUUID()}.${ext}`;
      decodedFigureBuf = decoded.buf;
      figureBytesSha256 = createHash('sha256').update(decoded.buf).digest('hex');
    }

    const normalized = normalizeQuestionContent({
      kind: fields.kind,
      stemLatex: fields.stemLatex,
      optionsJson: fields.optionsJson,
      structuredOptions: fields.structuredOptions,
      optionLayout: fields.optionLayout,
      parts: fields.parts,
      figureKind: fields.figureKind,
      figureSvg: fields.figureSvg,
      figureTikz: fields.figureTikz,
      figureImageKey: uploadedFigureKey,
      knowledgePoints: fields.knowledgePoints,
    });

    async function findMatchingVersion(repo: Repositories) {
      const existingList = await listLite(repo, 'questions', {
        ownerId: a.id,
        contentFingerprint: normalized.contentFingerprint,
      });
      for (const candidate of existingList) {
        if (candidate.poolStatus === 'incomplete') continue;
        if (fields.poolStatus === 'verified' && candidate.poolStatus !== 'verified') continue;
        if (!sameQuestionSolution(candidate, fields)) continue;
        const figMatch = await isQuestionFigureMatching(
          candidate,
          {
            figureImageKey: uploadedFigureKey,
            figureSvg: normalized.figureSvg,
            figureTikz: fields.figureTikz,
            figureBytesSha256,
            structuredOptions: normalized.structuredOptions,
            parts: normalized.parts,
          },
          storage,
        );
        if (figMatch) return candidate;
      }
    }

    const dedupFingerprint = deduplicate && normalized.contentFingerprint;
    if (dedupFingerprint) {
      const match = await findMatchingVersion(db);
      if (match) {
        return reply.code(200).send({ question: stripEmbedding(match), questionVersion: questionVersion(match), reused: true });
      }
    }

    const autoLocalEmbed = await resolveAutoLocalEmbed(a.id);
    if (uploadedFigureKey && decodedFigureBuf) {
      await storage.put(uploadedFigureKey, decodedFigureBuf);
    }

    try {
      const result = await db.transaction(async (tx) => {
        if (dedupFingerprint) {
          // Serialize first saves before rechecking. Locking the teacher here would
          // block paper_items' FK check while a variant waits for its parent question.
          await tx.lockQuestionFingerprint(a.id, dedupFingerprint);
          const match = await findMatchingVersion(tx);
          if (match) return { question: match, reused: true };
        }
        if (fields.variantOfId) {
          const parent = exists(await tx.get('questions', fields.variantOfId));
          if (parent.ownerId !== a.id) deny();
        }
        const at = now();
        const saved = await tx.put('questions', {
          id: qid,
          ownerId: a.id,
          poolStatus: fields.poolStatus,
          subject: fields.subject.trim(),
          kind: fields.kind,
          defaultMaxScore: resolvedDefaultMaxScore,
          stemLatex: normalized.stemLatex,
          optionsJson: normalized.optionsJson,
          structuredOptions: normalized.structuredOptions,
          optionLayout: normalized.optionLayout,
          parts: normalized.parts,
          answerLatex: fields.answerLatex,
          analysisLatex: fields.analysisLatex,
          answerSource: fields.answerSource,
          figureKind: fields.figureKind,
          diagramSpec: fields.diagramSpec,
          figureSvg: normalized.figureSvg,
          figureTikz: fields.figureTikz,
          figureCaption: fields.figureCaption,
          figureImageKey: uploadedFigureKey,
          figureMode: fields.figureMode,
          knowledgePoints: fields.knowledgePoints,
          rubric: fields.rubric,
          contentFingerprint: normalized.contentFingerprint,
          variantOfId: fields.variantOfId ?? null,
          usageCount: 0,
          normalizedText: normalized.normalizedText,
          embedding: autoLocalEmbed
            ? localTextEmbedding1536(normalized.normalizedText || normalized.stemLatex)
            : null,
          embeddingSpace: autoLocalEmbed ? LOCAL_EMBEDDING_SPACE : '',
          createdAt: at,
          updatedAt: at,
        });
        return { question: saved, reused: false as const };
      });
      if (result.reused && uploadedFigureKey) {
        await storage.delete(uploadedFigureKey).catch(() => {});
      }
      return reply.code(result.reused ? 200 : 201).send({
        question: stripEmbedding(result.question),
        questionVersion: questionVersion(result.question),
        reused: result.reused,
      });
    } catch (err) {
      if (uploadedFigureKey) {
        await storage.delete(uploadedFigureKey).catch(() => {});
      }
      throw err;
    }
  });

  app.patch(
    prefix + '/questions/:id',
    { bodyLimit: LEGACY_UPLOAD_JSON_BODY_LIMIT, schema: { params: one, body: updatePoolQuestionInput } },
    async (req) => {
      const a = await teacher(req);
      const pre = exists((await listLite(db, 'questions', { id: req.params.id }))[0]);
      own(a, pre.ownerId);

      const { editMode, rebindPaperItemId, inlineFigure, ...patch } = req.body;
      const targetQuestionIdForUpload = editMode === 'fork_variant' ? randomUUID() : pre.id;
      let uploadedFigureKey: string | null = null;
      if (inlineFigure) {
        limitUpload(a.id);
        const decoded = decodeImageByMagic(inlineFigure.data, POOL_FIGURE_MAX_BYTES);
        const ext = IMAGE_MIME_EXT[decoded.mime];
        uploadedFigureKey = `questions/${targetQuestionIdForUpload}/figures/${randomUUID()}.${ext}`;
        await storage.put(uploadedFigureKey, decoded.buf);
      }

      const autoLocalEmbed = await resolveAutoLocalEmbed(pre.ownerId);

      try {
        const txOutcome = await withLockOrderRetry(() =>
          db.transaction(async (tx) => {
            let extraPaperIds: string[] = [];
            if (editMode === 'fork_variant' && rebindPaperItemId) {
              const preItem = await tx.get('paperItems', rebindPaperItemId);
              if (preItem) {
                own(a, preItem.ownerId);
                extraPaperIds = [preItem.paperId];
              }
            }

            let live: PoolQuestion;
            const lockedRebindPapers = new Map<
              string,
              Awaited<ReturnType<typeof lockPaperBatches>>
            >();
            if (editMode === 'errata') {
              const { liveQuestion } = await lockPapersAndQuestion(tx, pre.id);
              live = exists(liveQuestion);
            } else {
              for (const pid of [...extraPaperIds].sort(compareLockId)) {
                lockedRebindPapers.set(pid, await lockPaperBatches(tx, pid));
              }
              live = exists(await tx.lock('questions', pre.id));
            }
            own(a, live.ownerId);

            validateSubFigureImageKeys({
              existing: live,
              structuredOptions: patch.structuredOptions,
              parts: patch.parts,
            });

            const nextKind = patch.kind ?? live.kind;
            const nextParts = patch.parts ?? live.parts;
            const nextDefaultMaxScore =
              patch.defaultMaxScore !== undefined
                ? patch.defaultMaxScore
                : patch.parts !== undefined && nextParts.length > 0
                  ? sumPartsMaxScore(nextParts)
                  : live.defaultMaxScore;
            if (nextParts.length > 0) {
              const partsSum = sumPartsMaxScore(nextParts);
              if (Math.round(partsSum * 100) !== Math.round(nextDefaultMaxScore * 100)) {
                bad('复合题总分必须等于各小问分值之和');
              }
            }

            const nextFigureImageKey =
              inlineFigure === null ? null : (uploadedFigureKey ?? live.figureImageKey);
            const nextFigureKind = patch.figureKind ?? live.figureKind;
            const nextFigureSvgRaw = patch.figureSvg !== undefined ? patch.figureSvg : live.figureSvg;
            const nextFigureTikz = patch.figureTikz !== undefined ? patch.figureTikz : live.figureTikz;
            const nextFigureCaption =
              patch.figureCaption !== undefined ? patch.figureCaption : live.figureCaption;
            const nextFigureMode = patch.figureMode ?? live.figureMode;
            const nextDiagramSpec = patch.diagramSpec !== undefined ? patch.diagramSpec : live.diagramSpec;
            const nextKnowledgePoints = patch.knowledgePoints ?? live.knowledgePoints;
            const nextRubric = patch.rubric ?? live.rubric;

            const hasFigure = Boolean(
              nextFigureImageKey ||
                sanitizeSvg(nextFigureSvgRaw) ||
                nextFigureTikz ||
                (nextFigureKind && nextFigureKind !== 'none'),
            );
            const resolvedOpts = resolvePatchOptionsInput({
              nextKind,
              patchStructuredOptions: patch.structuredOptions,
              patchOptionsJson: patch.optionsJson,
              patchOptionLayout: patch.optionLayout,
              liveStructuredOptions: live.structuredOptions,
              liveOptionsJson: live.optionsJson,
              liveOptionLayout: live.optionLayout,
              hasFigure,
            });

            const normalized = normalizeQuestionContent({
              kind: nextKind,
              stemLatex: patch.stemLatex ?? live.stemLatex,
              optionsJson: resolvedOpts.optionsJson,
              structuredOptions: resolvedOpts.structuredOptions,
              optionLayout: resolvedOpts.optionLayout,
              parts: nextParts,
              figureKind: nextFigureKind,
              figureSvg: nextFigureSvgRaw,
              figureTikz: nextFigureTikz,
              figureImageKey: nextFigureImageKey,
              knowledgePoints: nextKnowledgePoints,
            });

            const textUnchanged = normalized.normalizedText === live.normalizedText;
            const nextEmbedding = textUnchanged
              ? live.embedding
              : autoLocalEmbed
                ? localTextEmbedding1536(normalized.normalizedText || normalized.stemLatex)
                : null;
            const nextEmbeddingSpace = textUnchanged
              ? live.embeddingSpace
              : autoLocalEmbed
                ? LOCAL_EMBEDDING_SPACE
                : '';
            const stamp = nextUpdatedAt(live.updatedAt);

            if (editMode === 'fork_variant') {
              let reboundItem: Entities['paperItems'] | null = null;
              let mirrorPq: PaperQuestion | undefined;
              if (rebindPaperItemId) {
                const candidatePi = exists(await tx.get('paperItems', rebindPaperItemId));
                own(a, candidatePi.ownerId);
                if (!extraPaperIds.includes(candidatePi.paperId)) {
                  throw new LockOrderRetryError();
                }
                const lockedPaper = lockedRebindPapers.get(candidatePi.paperId);
                if (!lockedPaper) {
                  throw new LockOrderRetryError();
                }
                await assertPaperIdleForRebind(tx, lockedPaper.paper, lockedPaper.batches);
                const pi = exists(await tx.lock('paperItems', rebindPaperItemId));
                own(a, pi.ownerId);
                if (pi.paperId !== candidatePi.paperId) {
                  throw new LockOrderRetryError();
                }
                if (pi.questionId !== live.id) {
                  bad('指定试卷槽位未绑定当前题目');
                }
                mirrorPq = await lockUnusedMirror(tx, pi);
                reboundItem = pi;
              }

              const newQuestion = await tx.put('questions', {
                id: targetQuestionIdForUpload,
                ownerId: live.ownerId,
                poolStatus: patch.poolStatus ?? live.poolStatus,
                subject: patch.subject !== undefined ? patch.subject.trim() : live.subject,
                kind: nextKind,
                defaultMaxScore: nextDefaultMaxScore,
                stemLatex: normalized.stemLatex,
                optionsJson: normalized.optionsJson,
                structuredOptions: normalized.structuredOptions,
                optionLayout: normalized.optionLayout,
                parts: normalized.parts,
                answerLatex: patch.answerLatex ?? live.answerLatex,
                analysisLatex: patch.analysisLatex ?? live.analysisLatex,
                answerSource: patch.answerSource ?? live.answerSource,
                figureKind: nextFigureKind,
                diagramSpec: nextDiagramSpec,
                figureSvg: normalized.figureSvg,
                figureTikz: nextFigureTikz,
                figureCaption: nextFigureCaption,
                figureImageKey: nextFigureImageKey,
                figureMode: nextFigureMode,
                knowledgePoints: nextKnowledgePoints,
                rubric: nextRubric,
                contentFingerprint: normalized.contentFingerprint,
                variantOfId: live.id,
                usageCount: reboundItem ? 1 : 0,
                normalizedText: normalized.normalizedText,
                embedding: nextEmbedding,
                embeddingSpace: nextEmbeddingSpace,
                createdAt: stamp,
                updatedAt: stamp,
              });

              if (reboundItem) {
                // Rebind slot to the forked variant, resetting score/overrides to match the new variant's invariants
                await tx.put('paperItems', {
                  ...reboundItem,
                  questionId: newQuestion.id,
                  maxScore: newQuestion.defaultMaxScore,
                  partScoresOverride: null,
                  rubricOverride: null,
                  updatedAt: nextUpdatedAt(reboundItem.updatedAt, stamp),
                });
                await tx.put('questions', {
                  ...live,
                  usageCount: Math.max(0, live.usageCount - 1),
                  updatedAt: stamp,
                });
                if (mirrorPq) {
                  await tx.put('paperQuestions', {
                    ...mirrorPq,
                    questionId: newQuestion.id,
                    kind: newQuestion.kind,
                    maxScore: newQuestion.defaultMaxScore,
                    stemLatex: newQuestion.stemLatex,
                    optionsJson: newQuestion.optionsJson,
                    structuredOptions: newQuestion.structuredOptions,
                    optionLayout: newQuestion.optionLayout,
                    parts: newQuestion.parts,
                    answerLatex: newQuestion.answerLatex,
                    analysisLatex: newQuestion.analysisLatex,
                    answerSource: newQuestion.answerSource,
                    figureKind: newQuestion.figureKind,
                    diagramSpec: newQuestion.diagramSpec,
                    figureSvg: newQuestion.figureSvg,
                    figureTikz: newQuestion.figureTikz,
                    figureCaption: newQuestion.figureCaption,
                    figureImageKey: newQuestion.figureImageKey,
                    figureMode: newQuestion.figureMode,
                    knowledgePoints: newQuestion.knowledgePoints,
                    rubric: newQuestion.rubric,
                    normalizedText: newQuestion.normalizedText,
                    embedding: newQuestion.embedding,
                    embeddingSpace: newQuestion.embeddingSpace,
                    updatedAt: nextUpdatedAt(mirrorPq.updatedAt, stamp),
                  });
                  const livePaper = await tx.get('papers', reboundItem.paperId);
                  if (livePaper) {
                    const paperQs = (await listLite(tx, 'paperQuestions', { paperId: livePaper.id })).sort(byOrder);
                    await tx.put('papers', {
                      ...livePaper,
                      fullLatex: renderPaperFullLatex(livePaper.title, paperQs),
                      updatedAt: nextUpdatedAt(livePaper.updatedAt, stamp),
                    });
                  }
                }
              }

              return {
                question: newQuestion,
                forked: true as const,
                sourceQuestionId: live.id,
                retiredKeys: [] as string[],
              };
            }

            // editMode === 'errata': 原地勘误/净图升级，全站同步 paper_items、paper_questions、papers 与 mistakes
            const retired = new Set<string>();
            const nextKeptKeys = new Set(
              collectQuestionFigureKeys({
                figureImageKey: nextFigureImageKey,
                structuredOptions: normalized.structuredOptions,
                parts: normalized.parts,
              }),
            );
            for (const prevKey of collectQuestionFigureKeys(live)) {
              if (!nextKeptKeys.has(prevKey)) {
                retired.add(prevKey);
              }
            }

            const updated = await tx.put('questions', {
              ...live,
              poolStatus: patch.poolStatus ?? live.poolStatus,
              subject: patch.subject !== undefined ? patch.subject.trim() : live.subject,
              kind: nextKind,
              defaultMaxScore: nextDefaultMaxScore,
              stemLatex: normalized.stemLatex,
              optionsJson: normalized.optionsJson,
              structuredOptions: normalized.structuredOptions,
              optionLayout: normalized.optionLayout,
              parts: normalized.parts,
              answerLatex: patch.answerLatex ?? live.answerLatex,
              analysisLatex: patch.analysisLatex ?? live.analysisLatex,
              answerSource: patch.answerSource ?? live.answerSource,
              figureKind: nextFigureKind,
              diagramSpec: nextDiagramSpec,
              figureSvg: normalized.figureSvg,
              figureTikz: nextFigureTikz,
              figureCaption: nextFigureCaption,
              figureImageKey: nextFigureImageKey,
              figureMode: nextFigureMode,
              knowledgePoints: nextKnowledgePoints,
              rubric: nextRubric,
              contentFingerprint: normalized.contentFingerprint,
              normalizedText: normalized.normalizedText,
              embedding: nextEmbedding,
              embeddingSpace: nextEmbeddingSpace,
              updatedAt: stamp,
            });

            await syncPoolQuestionToPapersAndMistakes(tx, {
              updated,
              previousDefaultMaxScore: live.defaultMaxScore,
              stamp,
              retired,
              autoLocalEmbed,
            });

            return {
              question: updated,
              forked: false as const,
              retiredKeys: [...retired],
            };
          }),
        );

        if (txOutcome.retiredKeys.length > 0) {
          await cleanupRetiredQuestionFigureKeys(db, storage, txOutcome.retiredKeys).catch(() => {});
        }
        return {
          question: stripEmbedding(txOutcome.question),
          forked: txOutcome.forked,
          ...(txOutcome.forked ? { sourceQuestionId: txOutcome.sourceQuestionId } : {}),
        };
      } catch (err) {
        if (uploadedFigureKey) {
          await storage.delete(uploadedFigureKey).catch(() => {});
        }
        throw err;
      }
    },
  );

  app.post(prefix + '/questions/:id/redraw-figure', { schema: { params: one } }, async (req, reply) => {
    const a = await teacher(req);
    const body = parseOptionalBody(req, redrawQuestionFigureInput);
    const pre = exists((await listLite(db, 'questions', { id: req.params.id }))[0]);
    own(a, pre.ownerId);

    const { signal, clientSignal, timeoutSignal, cleanup } = createInteractiveAbortSignal(
      req,
      reply,
      REDRAW_FIGURE_TIMEOUT_MS,
    );
    const assertNotAborted = () => {
      if (timeoutSignal.aborted) throw new HttpError(504, 'AI 矢量重绘超时，请重试');
      if (clientSignal.aborted || req.raw.aborted || reply.raw.destroyed) {
        throw new HttpError(499, '客户端已取消请求');
      }
    };
    try {
      assertNotAborted();
      let redrawn: Awaited<ReturnType<typeof redrawQuestionDiagramCore>>;
      try {
        redrawn = await redrawQuestionDiagramCore(ctx, a, pre, body, { signal });
      } catch (err) {
        assertNotAborted();
        throw err;
      }
      assertNotAborted();

      const autoLocalEmbed = await resolveAutoLocalEmbed(pre.ownerId);
      assertNotAborted();

      const updated = await withLockOrderRetry(() =>
        db.transaction(async (tx) => {
          assertNotAborted();
          const { liveQuestion } = await lockPapersAndQuestion(tx, pre.id);
          const live = exists(liveQuestion);
          own(a, live.ownerId);
          assertNotAborted();
          const stamp = nextUpdatedAt(live.updatedAt);
          const saved = await tx.put('questions', {
            ...live,
            figureSvg: redrawn.figureSvg,
            figureTikz: redrawn.figureTikz,
            diagramSpec: redrawn.diagramSpec,
            figureKind: redrawn.figureKind,
            figureMode: 'svg',
            updatedAt: stamp,
          });
          const retired = new Set<string>();
          await syncPoolQuestionToPapersAndMistakes(tx, {
            updated: saved,
            previousDefaultMaxScore: live.defaultMaxScore,
            stamp,
            retired,
            autoLocalEmbed,
          });
          assertNotAborted();
          return saved;
        }),
      );

      return stripEmbedding(updated);
    } finally {
      cleanup();
    }
  });

  app.post(prefix + '/questions/:id/verify', { schema: { params: one } }, async (req) => {
    const a = await teacher(req);
    const updated = await db.transaction(async (tx) => {
      const live = exists(await tx.lock('questions', req.params.id));
      own(a, live.ownerId);
      requireState(live.poolStatus !== 'incomplete', '占位题缺少完整题干，请先补充原题内容后再确认入库');
      if (live.poolStatus === 'verified') return live;
      return tx.put('questions', {
        ...live,
        poolStatus: 'verified',
        updatedAt: nextUpdatedAt(live.updatedAt),
      });
    });
    return stripEmbedding(updated);
  });

  function resolvePaperBlockReason(
    actor: Actor,
    paper: Entities['papers'] | undefined,
    paperBatches: readonly Entities['batches'][],
    assignmentsByBatch: ReadonlyMap<string, readonly Entities['assignments'][]>,
    assignmentSubsByAssignment: ReadonlyMap<string, readonly Entities['assignmentSubmissions'][]>,
    submissionsByBatch: ReadonlyMap<string, readonly Entities['submissions'][]>,
  ): string | null {
    if (!paper) return '关联试卷状态异常';
    if (actor.role !== 'admin' && paper.ownerId !== actor.id) {
      return '关联其他教师的试卷';
    }
    if (paper.status === 'queued' || paper.status === 'extracting') {
      return `试卷《${paper.title}》正在解析中`;
    }
    const publishedBatch = paperBatches.find((b) => b.published);
    if (publishedBatch) {
      return `关联已发布批次《${publishedBatch.title}》`;
    }
    for (const b of paperBatches) {
      const asgns = assignmentsByBatch.get(b.id) ?? [];
      for (const asgn of asgns) {
        if (asgn.status === 'open') {
          return `关联开放中作业《${asgn.title}》`;
        }
        const aSubs = assignmentSubsByAssignment.get(asgn.id) ?? [];
        if (aSubs.some((s) => s.state === 'submitted' || s.state === 'grading')) {
          return `关联待批/批改中作业《${asgn.title}》`;
        }
        if (aSubs.length > 0) {
          return `关联历史作业《${asgn.title}》`;
        }
      }
      const subs = submissionsByBatch.get(b.id) ?? [];
      if (subs.some((s) => s.status === 'queued' || s.status === 'grading')) {
        return `关联试卷《${paper.title}》正在批改中`;
      }
      if (subs.some((s) => s.status === 'done')) {
        return `关联试卷《${paper.title}》已有历史答卷`;
      }
    }
    return null;
  }

  app.post(
    prefix + '/questions/delete-preview',
    {
      schema: {
        body: z.object({
          questionIds: z.array(id).min(1).max(200),
        }),
      },
    },
    async (req) => {
      const a = await teacher(req);
      const uniqueIds = [...new Set(req.body.questionIds)];
      const foundQuestions = await listIn(db, 'questions', 'id', uniqueIds, {}, { lite: true });
      const qById = new Map(foundQuestions.map((q) => [q.id, q]));
      for (const q of foundQuestions) {
        own(a, q.ownerId);
      }

      const foundIds = uniqueIds.filter((qid) => qById.has(qid));
      const [allItems, allPqs, directResults, directMistakes] = foundIds.length > 0
        ? await Promise.all([
            listIn(db, 'paperItems', 'questionId', foundIds),
            listIn(db, 'paperQuestions', 'questionId', foundIds, {}, { lite: true }),
            listIn(db, 'questionResults', 'questionId', foundIds),
            listIn(db, 'mistakes', 'questionId', foundIds, {}, { lite: true }),
          ])
        : [[], [], [], []];

      const allPaperIds = [
        ...new Set([...allItems.map((i) => i.paperId), ...allPqs.map((p) => p.paperId)]),
      ];
      const allItemIds = allItems.map((i) => i.id);
      const allPqIds = allPqs.map((p) => p.id);
      const [paperRows, batchRows, itemResults, pqResults, pqMistakes] = await Promise.all([
        allPaperIds.length > 0 ? listIn(db, 'papers', 'id', allPaperIds) : Promise.resolve([]),
        allPaperIds.length > 0 ? listIn(db, 'batches', 'paperId', allPaperIds) : Promise.resolve([]),
        allItemIds.length > 0 ? listIn(db, 'questionResults', 'paperItemId', allItemIds) : Promise.resolve([]),
        allPqIds.length > 0 ? listIn(db, 'questionResults', 'paperQuestionId', allPqIds) : Promise.resolve([]),
        allPqIds.length > 0 ? listIn(db, 'mistakes', 'paperQuestionId', allPqIds, {}, { lite: true }) : Promise.resolve([]),
      ]);
      const paperById = new Map(paperRows.map((p) => [p.id, p]));
      const batchesByPaper = new Map<string, Entities['batches'][]>();
      for (const b of batchRows) {
        if (!b.paperId) continue;
        const list = batchesByPaper.get(b.paperId) ?? [];
        list.push(b);
        batchesByPaper.set(b.paperId, list);
      }

      const batchIds = batchRows.map((b) => b.id);
      const [assignmentRows, submissionRows] = batchIds.length > 0
        ? await Promise.all([
            listIn(db, 'assignments', 'batchId', batchIds),
            listIn(db, 'submissions', 'batchId', batchIds),
          ])
        : [[], []];
      const assignmentsByBatch = new Map<string, Entities['assignments'][]>();
      for (const asgn of assignmentRows) {
        const list = assignmentsByBatch.get(asgn.batchId) ?? [];
        list.push(asgn);
        assignmentsByBatch.set(asgn.batchId, list);
      }
      const submissionsByBatch = new Map<string, Entities['submissions'][]>();
      for (const sub of submissionRows) {
        const list = submissionsByBatch.get(sub.batchId) ?? [];
        list.push(sub);
        submissionsByBatch.set(sub.batchId, list);
      }

      const assignmentIds = assignmentRows.map((asgn) => asgn.id);
      const assignmentSubRows = assignmentIds.length > 0
        ? await listIn(db, 'assignmentSubmissions', 'assignmentId', assignmentIds)
        : [];
      const assignmentSubsByAssignment = new Map<string, Entities['assignmentSubmissions'][]>();
      for (const aSub of assignmentSubRows) {
        const list = assignmentSubsByAssignment.get(aSub.assignmentId) ?? [];
        list.push(aSub);
        assignmentSubsByAssignment.set(aSub.assignmentId, list);
      }

      const paperBlockReasonById = new Map<string, string | null>();
      for (const pid of allPaperIds) {
        paperBlockReasonById.set(
          pid,
          resolvePaperBlockReason(
            a,
            paperById.get(pid),
            batchesByPaper.get(pid) ?? [],
            assignmentsByBatch,
            assignmentSubsByAssignment,
            submissionsByBatch,
          ),
        );
      }

      const itemsByQ = new Map<string, Entities['paperItems'][]>();
      for (const item of allItems) {
        const list = itemsByQ.get(item.questionId) ?? [];
        list.push(item);
        itemsByQ.set(item.questionId, list);
      }
      const pqsByQ = new Map<string, Entities['paperQuestions'][]>();
      for (const pq of allPqs) {
        if (!pq.questionId) continue;
        const list = pqsByQ.get(pq.questionId) ?? [];
        list.push(pq);
        pqsByQ.set(pq.questionId, list);
      }

      const resultQuestionIds = new Set<string>();
      for (const r of directResults) {
        if (r.questionId) resultQuestionIds.add(r.questionId);
      }
      const mistakeQuestionIds = new Set<string>();
      for (const m of directMistakes) {
        if (m.questionId) mistakeQuestionIds.add(m.questionId);
      }
      const resultPaperItemIds = new Set<string>();
      for (const r of itemResults) {
        if (r.paperItemId) resultPaperItemIds.add(r.paperItemId);
      }
      const resultPaperQuestionIds = new Set<string>();
      for (const r of pqResults) {
        if (r.paperQuestionId) resultPaperQuestionIds.add(r.paperQuestionId);
      }
      const mistakePaperQuestionIds = new Set<string>();
      for (const m of pqMistakes) {
        if (m.paperQuestionId) mistakePaperQuestionIds.add(m.paperQuestionId);
      }

      const previewItems = foundIds.map((qid) => {
        const qItems = itemsByQ.get(qid) ?? [];
        const qPqs = pqsByQ.get(qid) ?? [];
        const hasDirectResult = resultQuestionIds.has(qid);
        const hasDirectMistake = mistakeQuestionIds.has(qid);
        const hasPosResult =
          qItems.some((i) => resultPaperItemIds.has(i.id)) ||
          qPqs.some((p) => resultPaperQuestionIds.has(p.id));
        const hasPosMistake = qPqs.some((p) => mistakePaperQuestionIds.has(p.id));

        const slotById = new Map<string, { paperId: string; no: string; createdAt: string; orderIndex: number }>();
        for (const pi of qItems) {
          slotById.set(pi.id, { paperId: pi.paperId, no: pi.no, createdAt: pi.createdAt, orderIndex: pi.orderIndex });
        }
        for (const pq of qPqs) {
          if (!slotById.has(pq.id)) {
            slotById.set(pq.id, { paperId: pq.paperId, no: pq.no, createdAt: pq.createdAt, orderIndex: pq.orderIndex });
          }
        }

        const refs = [...slotById.values()]
          .sort((x, y) => x.createdAt.localeCompare(y.createdAt) || x.orderIndex - y.orderIndex)
          .map((slot) => {
            const paper = paperById.get(slot.paperId);
            const blockReason = paperBlockReasonById.has(slot.paperId)
              ? paperBlockReasonById.get(slot.paperId)!
              : '关联试卷状态异常';
            const safeTitle = !paper
              ? '未知试卷'
              : a.role !== 'admin' && paper.ownerId !== a.id
                ? '其他教师的试卷'
                : paper.title;
            return {
              paperId: slot.paperId,
              title: safeTitle,
              no: slot.no,
              idle: blockReason === null,
              blockReason,
            };
          });

        const usageCount = refs.length;
        if (hasDirectResult || hasPosResult) {
          return {
            id: qid,
            category: 'blocked' as const,
            usageCount,
            reason: '已有历史批改记录',
            papers: refs,
          };
        }
        if (hasDirectMistake || hasPosMistake) {
          return {
            id: qid,
            category: 'blocked' as const,
            usageCount,
            reason: '仍关联错题记录',
            papers: refs,
          };
        }
        const blockedRef = refs.find((r) => !r.idle);
        if (blockedRef) {
          return {
            id: qid,
            category: 'blocked' as const,
            usageCount,
            reason: blockedRef.blockReason,
            papers: refs,
          };
        }
        if (refs.length > 0) {
          return {
            id: qid,
            category: 'detachable' as const,
            usageCount,
            reason: null,
            papers: refs,
          };
        }
        return {
          id: qid,
          category: 'direct' as const,
          usageCount: 0,
          reason: null,
          papers: [],
        };
      });

      let direct = 0;
      let detachable = 0;
      let blocked = 0;
      for (const item of previewItems) {
        if (item.category === 'direct') direct += 1;
        else if (item.category === 'detachable') detachable += 1;
        else blocked += 1;
      }

      return {
        items: previewItems,
        summary: {
          total: previewItems.length,
          direct,
          detachable,
          blocked,
        },
      };
    },
  );

  app.delete(
    prefix + '/questions/:id',
    {
      schema: {
        params: one,
        querystring: z.object({
          expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
          detachUnused: z.stringbool().optional(),
        }),
      },
    },
    async (req, reply) => {
      const a = await teacher(req);
      const detachUnused = req.query.detachUnused === true;
      const pre = exists((await listLite(db, 'questions', { id: req.params.id }))[0]);
      own(a, pre.ownerId);

      const retiredFigureKeys = detachUnused
        ? await withLockOrderRetry(() =>
            db.transaction(async (tx) => {
              // 严格遵守全局锁序：batches -> papers -> questions -> assignments -> submissions -> paperItems -> paperQuestions
              const preItems = await tx.list('paperItems', { questionId: req.params.id });
              const prePqs = await listLite(tx, 'paperQuestions', { questionId: req.params.id });
              const candidatePaperIds = [
                ...new Set([...preItems.map((i) => i.paperId), ...prePqs.map((p) => p.paperId)]),
              ].sort(compareLockId);

              const preBatches = candidatePaperIds.length > 0
                ? await listIn(tx, 'batches', 'paperId', candidatePaperIds)
                : [];
              const candidateBatchIds = [...new Set(preBatches.map((b) => b.id))].sort(compareLockId);

              const lockedBatchIds = new Set<string>();
              for (const bid of candidateBatchIds) {
                const locked = await tx.lock('batches', bid);
                if (locked) lockedBatchIds.add(locked.id);
              }

              const lockedPaperIds = new Set<string>();
              const lockedPapers = new Map<string, Entities['papers']>();
              for (const pid of candidatePaperIds) {
                const locked = await tx.lock('papers', pid);
                if (locked) {
                  lockedPaperIds.add(locked.id);
                  lockedPapers.set(locked.id, locked);
                }
              }

              const live = exists(await tx.lock('questions', req.params.id));
              own(a, live.ownerId);
              assertExpectedUpdatedAt(req.query.expectedUpdatedAt, live.updatedAt, '题库题目');

              const postItems = await tx.list('paperItems', { questionId: live.id });
              const postPqs = await listLite(tx, 'paperQuestions', { questionId: live.id });
              const livePaperIds = [
                ...new Set([...postItems.map((i) => i.paperId), ...postPqs.map((p) => p.paperId)]),
              ].sort(compareLockId);
              if (livePaperIds.some((pid) => !lockedPaperIds.has(pid))) {
                throw new LockOrderRetryError();
              }

              const liveBatches = livePaperIds.length > 0
                ? await listIn(tx, 'batches', 'paperId', livePaperIds)
                : [];
              if (liveBatches.some((b) => !lockedBatchIds.has(b.id))) {
                throw new LockOrderRetryError();
              }

              for (const pid of livePaperIds) {
                const paper = lockedPapers.get(pid);
                if (!paper) throw new HttpError(409, '关联试卷状态异常，请刷新后重试');
                own(a, paper.ownerId);
                if (paper.status === 'queued' || paper.status === 'extracting') {
                  throw new HttpError(409, `试卷《${paper.title}》正在解析中，暂无法移出题目`);
                }
              }
              const publishedBatch = liveBatches.find((b) => b.published);
              if (publishedBatch) {
                throw new HttpError(409, `该题目关联已发布批次《${publishedBatch.title}》，无法删除`);
              }

              const liveBatchIds = liveBatches.map((b) => b.id);
              const assignments = liveBatchIds.length > 0
                ? await listIn(tx, 'assignments', 'batchId', liveBatchIds)
                : [];
              const lockedAssignments: Entities['assignments'][] = [];
              for (const aid of [...new Set(assignments.map((x) => x.id))].sort(compareLockId)) {
                const locked = await tx.lock('assignments', aid);
                if (locked) lockedAssignments.push(locked);
              }
              for (const asgn of lockedAssignments) {
                if (asgn.status === 'open') {
                  throw new HttpError(409, `该题目关联开放中作业《${asgn.title}》，无法删除`);
                }
              }

              const submissions = liveBatchIds.length > 0
                ? await listIn(tx, 'submissions', 'batchId', liveBatchIds)
                : [];
              const lockedSubmissions: Entities['submissions'][] = [];
              for (const sid of [...new Set(submissions.map((x) => x.id))].sort(compareLockId)) {
                const locked = await tx.lock('submissions', sid);
                if (locked) lockedSubmissions.push(locked);
              }
              if (lockedSubmissions.some((s) => s.status === 'queued' || s.status === 'grading')) {
                throw new HttpError(409, '关联试卷仍有排队或正在批改的答卷，无法删除');
              }
              if (lockedSubmissions.some((s) => s.status === 'done')) {
                throw new HttpError(409, '关联试卷已有历史批改结果，无法删除');
              }

              for (const asgn of lockedAssignments) {
                if (
                  (await tx.exists('assignmentSubmissions', { assignmentId: asgn.id, state: 'submitted' })) ||
                  (await tx.exists('assignmentSubmissions', { assignmentId: asgn.id, state: 'grading' }))
                ) {
                  throw new HttpError(409, `该题目关联待批或批改中作业《${asgn.title}》，无法删除`);
                }
                if (await tx.exists('assignmentSubmissions', { assignmentId: asgn.id })) {
                  throw new HttpError(409, `该题目关联历史作业记录《${asgn.title}》，无法删除`);
                }
              }

              const allAffectedPaperItems = livePaperIds.length > 0
                ? await listIn(tx, 'paperItems', 'paperId', livePaperIds)
                : [];
              for (const piId of allAffectedPaperItems.map((i) => i.id).sort(compareLockId)) {
                await tx.lock('paperItems', piId);
              }
              const allAffectedPaperQs = livePaperIds.length > 0
                ? await listIn(tx, 'paperQuestions', 'paperId', livePaperIds, {}, { lite: true })
                : [];
              for (const pqId of allAffectedPaperQs.map((p) => p.id).sort(compareLockId)) {
                await tx.lock('paperQuestions', pqId);
              }

              // 持锁后再次核对属于 live.id 的槽位，防止并发改绑漏检
              const lockedItemsForQ = await tx.list('paperItems', { questionId: live.id });
              const lockedPqsForQ = await listLite(tx, 'paperQuestions', { questionId: live.id });
              if (
                lockedItemsForQ.some((i) => !lockedPaperIds.has(i.paperId)) ||
                lockedPqsForQ.some((p) => !lockedPaperIds.has(p.paperId))
              ) {
                throw new LockOrderRetryError();
              }

              if (await tx.exists('questionResults', { questionId: live.id })) {
                throw new HttpError(409, '该题目仍关联批改结果，删除会影响历史答卷');
              }
              if (await tx.exists('mistakes', { questionId: live.id })) {
                throw new HttpError(409, '该题目仍关联错题记录，删除会影响历史记录');
              }
              if (lockedItemsForQ.length > 0 || lockedPqsForQ.length > 0) {
                const history = await tx.paperPositionHistory({
                  items: lockedItemsForQ.map((i) => ({ id: i.id, questionId: i.questionId })),
                  mirrors: lockedPqsForQ.map((p) => ({
                    id: p.id,
                    questionId: p.questionId,
                    figureImageKey: p.figureImageKey,
                  })),
                });
                if (history.results) {
                  throw new HttpError(409, '该题目在试卷中已有批改结果，删除会影响历史答卷');
                }
                if (history.mistakes) {
                  throw new HttpError(409, '该题目在试卷中仍关联错题记录，删除会影响历史记录');
                }
              }

              const retired = new Set<string>(collectQuestionFigureKeys(live));
              for (const pq of lockedPqsForQ) {
                for (const key of collectQuestionFigureKeys(pq)) {
                  retired.add(key);
                }
              }

              for (const itemId of lockedItemsForQ.map((i) => i.id).sort(compareLockId)) {
                await tx.remove('paperItems', itemId);
              }
              for (const pqId of lockedPqsForQ.map((p) => p.id).sort(compareLockId)) {
                await tx.remove('paperQuestions', pqId);
              }

              const stamp = nextUpdatedAt(
                live.updatedAt,
                ...livePaperIds.map((pid) => lockedPapers.get(pid)?.updatedAt ?? '').filter(Boolean),
              );

              for (const pid of livePaperIds) {
                const livePaper = lockedPapers.get(pid);
                if (!livePaper) continue;
                // 注意：修改 orderIndex 必须读取完整 paperQuestions 行以保留 embedding，禁止传入 listLite 行！
                const remainingPqs = (await tx.list('paperQuestions', { paperId: pid })).sort(byOrder);
                for (const [idx, row] of remainingPqs.entries()) {
                  if (row.orderIndex !== idx) {
                    await tx.put('paperQuestions', {
                      ...row,
                      orderIndex: idx,
                      updatedAt: nextUpdatedAt(row.updatedAt, stamp),
                    });
                  }
                }
                const updatedPqs = (await listLite(tx, 'paperQuestions', { paperId: pid })).sort(byOrder);
                const remainingItems = await tx.list('paperItems', { paperId: pid });
                const itemById = new Map(remainingItems.map((pi) => [pi.id, pi]));
                for (const pq of updatedPqs) {
                  const pi = itemById.get(pq.id);
                  if (pi && pi.orderIndex !== pq.orderIndex) {
                    await tx.put('paperItems', {
                      ...pi,
                      orderIndex: pq.orderIndex,
                      updatedAt: nextUpdatedAt(pi.updatedAt, stamp),
                    });
                  }
                }
                await tx.put('papers', {
                  ...livePaper,
                  fullLatex: renderPaperFullLatex(livePaper.title, updatedPqs),
                  updatedAt: nextUpdatedAt(livePaper.updatedAt, stamp),
                });
              }

              await tx.remove('questions', live.id);
              return [...retired];
            }),
          )
        : await db.transaction(async (tx) => {
            const live = exists(await tx.lock('questions', req.params.id));
            own(a, live.ownerId);
            assertExpectedUpdatedAt(req.query.expectedUpdatedAt, live.updatedAt, '题库题目');
            if (
              (await tx.exists('paperItems', { questionId: live.id })) ||
              (await tx.exists('paperQuestions', { questionId: live.id }))
            ) {
              throw new HttpError(409, '该题目已被试卷引用，无法删除');
            }
            if (await tx.exists('questionResults', { questionId: live.id })) {
              throw new HttpError(409, '该题目仍关联批改结果，删除会影响历史答卷');
            }
            if (await tx.exists('mistakes', { questionId: live.id })) {
              throw new HttpError(409, '该题目仍关联错题记录，删除会影响历史记录');
            }
            await tx.remove('questions', live.id);
            return collectQuestionFigureKeys(live);
          });

      if (retiredFigureKeys.length > 0) {
        await cleanupRetiredQuestionFigureKeys(db, storage, retiredFigureKeys).catch(() => {});
      }
      return reply.code(204).send();
    },
  );
}
