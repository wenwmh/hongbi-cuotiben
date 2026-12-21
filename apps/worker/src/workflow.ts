import { createHash, randomUUID } from 'node:crypto';
import { listIn, listLite } from '@hongbi/db';
import type { Repositories, SearchTable } from '@hongbi/db';
import {
  DOCUMENT_BYTES,
  LOCAL_EMBEDDING_SPACE,
  localTextEmbedding1536,
  normalizeLatexForSearch,
  pageKey,
  removeSubmissionPages,
} from '@hongbi/grading-core';
import type { PyToolsClient, StorageAdapter } from '@hongbi/grading-core';
import {
  auditSubmissionAnswerRegions,
  checkStandard,
  defaultPromptTemplateForScope,
  EmbeddingConfigurationError,
  embedText,
  extractPaper,
  formatPositionWarning,
  formatTransportErrorMessage,
  getBuiltinPromptTemplate,
  gradeWindows,
  isUnlocatedMissedResult,
  mergeAiMetaCalls,
  modelClient,
  paperTex,
  recheckSingleQuestion,
  reconcileGrades,
  regradeSingleQuestion,
  rerankCandidates,
  selectRecheckCandidates,
  solveBeforeGrade,
  sortExamPages,
  summarizeBatch,
} from '@hongbi/pi-grader';
import type {
  AskModel,
  BatchSummaryInput,
  GradedQuestion,
  GradingInput,
  ModelConfig,
  ModelRequest,
  PageImage,
  RecheckStandard,
  RerankCandidate,
  SortPageItem,
} from '@hongbi/pi-grader';
import {
  allocateUniqueIds,
  computeQuestionFingerprint,
  DOCX_MIME,
  extractResultPositionWarning,
  normalizeChoiceOptions,
  normalizeQuestionNo,
  sanitizeDiagnosticText,
} from '@hongbi/schema';
import type {
  Batch,
  CalibrationExample,
  DraftStandard,
  Paper,
  PaperQuestion,
  ProgressEvent,
  PromptScope,
  QuestionRecheck,
  QuestionResult,
  Submission,
} from '@hongbi/schema';
import {
  buildAnswerSliceKey,
  cropAnswerRegionsSlice,
  shouldPersistAnswerSlice,
} from './answerSlice.js';
import {
  deleteSpatialRegionsForTargets,
  replaceQuestionSpatialRegions,
  upsertDocumentPages,
  type RenderedDocumentPageMeta,
  type SpatialRegionSpec,
} from './spatialProvenance.js';
import {
  byOrder,
  cleanupRetiredMistakeCorrectionKeys,
  cleanupRetiredMistakeFigureKeys,
  collectQuestionFigureKeys,
  hasFormalPaper,
  isAutoDraftPaper,
  linkPaper,
  nextUpdatedAt,
  now,
  questionMap,
  recompute,
  syncMistake,
} from './results.js';
import { canRegrade, inconsistentStandard } from './question-history.js';
import { cropPageFigure } from './figureCrop.js';
import type { ModelPurpose } from './runtime.js';
import { indexVector } from './vectors.js';

export type Job =
  | { type: 'grade_submission'; id: string; runId?: string }
  | { type: 'extract_paper'; id: string }
  | { type: 'solve_anchor'; id: string; submissionId: string; token?: string }
  | {
      type: 'regrade_question';
      id: string;
      requestId?: string;
      instructions?: string;
      promptTemplateId?: string | null;
    }
  | { type: 'index_vectors'; id: string; all?: boolean };
export function gradeSubmissionJob(sub: Submission): Extract<Job, { type: 'grade_submission' }> {
  return { type: 'grade_submission', id: sub.id, ...(sub.gradingRunId ? { runId: sub.gradingRunId } : {}) };
}
export interface Dispatcher {
  enqueue(job: Job): Promise<void>;
}
export interface Events {
  publish(e: ProgressEvent): Promise<void>;
  subscribe(channel: string, f: (e: ProgressEvent) => void): Promise<() => void>;
}
export const channel = (e: ProgressEvent) =>
  e.type === 'paper' ? 'paper-' + e.paperId : 'batch-' + e.batchId;

const REFERENCE_FULL_MAX_PAGES = 4;
const REFERENCE_FULL_MAX_BYTES = 16_000_000;
const PAPER_ANSWER_MAX_PAGES = 20;
const PAPER_ANSWER_MAX_BYTES = 16_000_000;
const REGRADE_WINDOW_FULL_BUDGET_BYTES = 16_000_000;
const REGRADE_WINDOW_HARD_MAX_BYTES = 20_000_000;
const REGRADE_TOTAL_FULL_BUDGET_BYTES = 48_000_000;
const SOLVE_DOC_MAX_BYTES = 128_000_000;
const SOLVE_LEASE_MS = 5 * 60_000;
const SOLVE_WAIT_TIMEOUT_MS = 6 * 60_000;
const SOLVE_HEARTBEAT_INTERVAL_MS = 30_000;

const sanitizeStoredError = (text: string) => sanitizeDiagnosticText(text).slice(0, 4000);
const safeKeySegment = (raw: string) => raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'q';
const normalizeCallId = (raw: string): string => {
  const clean = raw
    .replace(/\u0000/g, '')
    .replace(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
      '\uFFFD',
    );
  const cps = [...clean];
  if (cps.length <= 200) return clean;
  const digest = createHash('sha256').update(clean).digest('hex').slice(0, 32);
  return `${cps.slice(0, 160).join('')}-${digest}`;
};

function sanitizeWorkflowAiMeta(
  raw: NonNullable<QuestionResult['aiMeta']>,
): NonNullable<QuestionResult['aiMeta']> {
  return {
    ...raw,
    ...(raw.callId !== undefined ? { callId: normalizeCallId(raw.callId) } : {}),
    model: sanitizeStoredError(raw.model).slice(0, 200),
    ...(raw.toolCalls
      ? {
          toolCalls: raw.toolCalls.map((tc) => ({
            ...tc,
            tool: sanitizeStoredError(tc.tool).slice(0, 128),
            summary: sanitizeStoredError(tc.summary).slice(0, 400),
          })),
        }
      : {}),
    ...(raw.extraCalls
      ? {
          extraCalls: raw.extraCalls.map((ex) => ({
            ...ex,
            callId: normalizeCallId(ex.callId),
          })),
        }
      : {}),
    ...(raw.positionWarning !== undefined
      ? { positionWarning: sanitizeStoredError(raw.positionWarning).slice(0, 400) }
      : {}),
  };
}

export function needsSolveBeforeGrade(
  b: Batch,
  boundPaper?: Pick<Paper, 'sourceKind' | 'sourceFiles'> | null,
): boolean {
  return (
    b.solveBeforeGrade &&
    (!b.paperId || isAutoDraftPaper(boundPaper)) &&
    !b.referenceText.trim() &&
    b.referenceFiles.length === 0
  );
}

async function needsSolveBeforeGradeLive(db: Repositories, b: Batch): Promise<boolean> {
  if (!b.solveBeforeGrade || b.referenceText.trim() || b.referenceFiles.length > 0) return false;
  return !(await hasFormalPaper(db, b));
}

export function isSolveLeaseActive(
  draft: DraftStandard | null,
  nowMs = Date.now(),
  leaseMs = SOLVE_LEASE_MS,
): boolean {
  if (!draft || draft.status !== 'solving') return false;
  const startedMs = draft.solvingStartedAt ? Date.parse(draft.solvingStartedAt) : Number.NaN;
  if (!Number.isFinite(startedMs)) return false;
  return nowMs - startedMs < leaseMs;
}

function isMissingAssetError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    code?: unknown;
    name?: unknown;
    status?: unknown;
    statusCode?: unknown;
    $metadata?: { httpStatusCode?: unknown };
    message?: unknown;
  };
  if (e.name === 'AbortError' || e.name === 'TimeoutError') return false;
  // 结构化 HTTP 状态码优先：凡明确返回非 404 状态（如 503/500/403），绝不因消息文本包含 "not found" 而降级
  const httpStatus = [e.status, e.statusCode, e.$metadata?.httpStatusCode].find(
    (v): v is number => typeof v === 'number' && Number.isFinite(v),
  );
  if (httpStatus !== undefined) return httpStatus === 404;
  if (
    e.code === 'ENOENT' ||
    e.code === 'NoSuchKey' ||
    e.code === 'NotFound' ||
    e.name === 'NoSuchKey' ||
    e.name === 'NotFound'
  ) {
    return true;
  }
  // 存在其他明确错误码（如 ECONNRESET / ETIMEDOUT / EACCES）时也不按文本猜测
  if (typeof e.code === 'string' && e.code.length > 0) return false;
  const msg = typeof e.message === 'string' ? e.message : '';
  return /\bENOENT\b|\bnot\s+found\b|不存在/i.test(msg);
}
export class LocalEvents implements Events {
  private listeners = new Map<string, Set<(e: ProgressEvent) => void>>();
  async publish(e: ProgressEvent) {
    for (const fn of this.listeners.get(channel(e)) ?? []) fn(e);
  }
  async subscribe(key: string, fn: (e: ProgressEvent) => void) {
    const set = this.listeners.get(key) ?? new Set();
    this.listeners.set(key, set);
    set.add(fn);
    return () => {
      set.delete(fn);
      if (!set.size) this.listeners.delete(key);
    };
  }
}
export interface WorkflowDeps {
  db: Repositories;
  py: PyToolsClient;
  storage: StorageAdapter;
  events: Events;
  resolveModel: (
    ownerId: string,
    providerId?: string | null,
    purpose?: ModelPurpose,
  ) => Promise<ModelConfig | undefined>;
  client?: (c: ModelConfig) => AskModel;
  embed?: typeof embedText;
  onAiUsage?: (
    ownerId: string,
    meta: NonNullable<QuestionResult['aiMeta']>,
    source: 'extract_paper' | 'solve_anchor',
  ) => void;
  solveLeaseMs?: number;
  solveWaitTimeoutMs?: number;
  solveHeartbeatIntervalMs?: number;
}
export class ModelConfigurationError extends Error {
  constructor() {
    super('请先选择可用的模型接口');
  }
}
export class Workflow {
  constructor(readonly deps: WorkflowDeps) {}
  async model(ownerId: string, providerId?: string | null, purpose: ModelPurpose = 'grade') {
    const c = await this.deps.resolveModel(ownerId, providerId, purpose);
    if (!c) throw new ModelConfigurationError();
    return c;
  }
  client(config: ModelConfig) {
    return (this.deps.client ?? modelClient)(config);
  }
  embed(config: ModelConfig, text: string) {
    return (this.deps.embed ?? embedText)(config, text);
  }
  /** 本地免配置 1536 维语义向量（优先 py-tools /embed/local，不可达时降级同算法 SHA-256 确定性投影） */
  async localEmbedWithSpace(text: string): Promise<{ embedding: number[]; space: string }> {
    try {
      const res = await this.deps.py.localEmbed(text);
      return { embedding: res.embedding, space: res.engine };
    } catch {
      return { embedding: localTextEmbedding1536(text), space: LOCAL_EMBEDDING_SPACE };
    }
  }
  async localEmbed(text: string): Promise<number[]> {
    return (await this.localEmbedWithSpace(text)).embedding;
  }
  /** 预先判定本次检索/建索引将使用的向量空间与是否会消耗外部付费接口（供 API 精确限流） */
  async resolveEmbeddingTarget(ownerId: string): Promise<{
    mode: 'auto' | 'local' | 'provider' | 'rerank' | 'off';
    usesExternal: boolean;
    externalConfig?: ModelConfig;
    space: string;
  }> {
    const owner = await this.deps.db.get('users', ownerId);
    const mode = owner?.prefs.embeddingMode ?? 'auto';
    if (mode === 'off') return { mode, usesExternal: false, space: '' };
    if (mode === 'local') return { mode, usesExternal: false, space: LOCAL_EMBEDDING_SPACE };
    const external = await this.deps.resolveModel(ownerId, owner?.prefs.embeddingProviderId ?? null, 'embedding');
    if (mode === 'provider') {
      if (!external) throw new ModelConfigurationError();
      if (!external.embeddingModel) throw new EmbeddingConfigurationError();
      return {
        mode,
        usesExternal: true,
        externalConfig: external,
        space: `ext:${external.provider}:${external.embeddingModel}`,
      };
    }
    if (external && (external.embeddingModel || this.deps.embed)) {
      return {
        mode,
        usesExternal: true,
        externalConfig: external,
        space: `ext:${external.provider}:${external.embeddingModel ?? 'custom'}`,
      };
    }
    return { mode, usesExternal: false, space: LOCAL_EMBEDDING_SPACE };
  }
  /** 基于同一 resolveEmbeddingTarget 快照执行向量化，消除限流判断与实际取向量之间的配置竞态 */
  async embedWithTarget(
    target: Awaited<ReturnType<Workflow['resolveEmbeddingTarget']>>,
    text: string,
  ): Promise<{ embedding: number[]; space: string }> {
    if (target.mode === 'off') throw new Error('当前账号已关闭向量索引，请在设置页开启');
    if (target.usesExternal && target.externalConfig) {
      return { embedding: await this.embed(target.externalConfig, text), space: target.space };
    }
    return this.localEmbedWithSpace(text);
  }
  /** 零配置多级向量策略：返回带严格空间标识的 1536 维向量，杜绝跨空间误比较 */
  async embedWithSpace(ownerId: string, text: string): Promise<{ embedding: number[]; space: string }> {
    return this.embedWithTarget(await this.resolveEmbeddingTarget(ownerId), text);
  }
  async embedForOwner(ownerId: string, text: string): Promise<number[]> {
    return (await this.embedWithSpace(ownerId, text)).embedding;
  }
  async sortPages(ownerId: string, pages: SortPageItem[], onMeta?: ModelRequest['onMeta']) {
    const c = await this.model(ownerId, null, 'helper');
    return sortExamPages(this.client(c), pages, undefined, onMeta);
  }
  async rerank(
    ownerId: string,
    query: string,
    candidates: RerankCandidate[],
    limit: number,
    onMeta?: ModelRequest['onMeta'],
  ) {
    const c = await this.model(ownerId, null, 'helper');
    return rerankCandidates(this.client(c), query, candidates, limit, undefined, onMeta);
  }
  async summarizeBatch(ownerId: string, input: BatchSummaryInput, onMeta?: ModelRequest['onMeta']) {
    const c = await this.model(ownerId, null, 'helper');
    return summarizeBatch(this.client(c), input, undefined, onMeta);
  }
  async report(e: ProgressEvent) {
    await this.deps.events.publish(e).catch(() => {});
  }
  async subEvent(s: Submission) {
    await this.report({
      type: 'submission',
      batchId: s.batchId,
      submissionId: s.id,
      status: s.status,
      progressText: s.progressText,
      pageCount: s.pageCount,
    });
  }
  async resultEvent(batchId: string, r: QuestionResult) {
    await this.report({
      type: 'result',
      batchId,
      submissionId: r.submissionId,
      resultId: r.id,
      status: r.status,
    });
  }
  async paperEvent(p: Paper) {
    await this.report({
      type: 'paper',
      paperId: p.id,
      status: p.status,
      progressText: p.progressText,
      pageCount: p.pageCount,
    });
  }
  async resolvePromptBody(
    ownerId: string,
    scope: PromptScope,
    templateId?: string | null,
  ): Promise<string> {
    if (templateId) {
      const builtin = getBuiltinPromptTemplate(templateId);
      if (builtin && builtin.scope === scope) return builtin.body;
      const custom = await this.deps.db.get('promptTemplates', templateId);
      if (custom && custom.ownerId === ownerId && custom.scope === scope) return custom.body;
    }
    return defaultPromptTemplateForScope(scope).body;
  }
  private async readSubmissionPageBuffer(
    sub: Submission,
    pageNum: number,
    maxBytes = 12_000_000,
    signal?: AbortSignal,
    preferResolution: 'full' | 'preview' = 'full',
  ): Promise<Buffer> {
    const { storage } = this.deps;
    const setId = sub.renderedPageSetId ?? sub.id;
    if (preferResolution === 'full') {
      try {
        const full = await storage.get(pageKey('submission', setId, pageNum, 'full'), maxBytes, signal);
        if (full && full.length > 0) return full;
      } catch (err) {
        if (!isMissingAssetError(err)) throw err;
      }
    }
    const preview = await storage.get(pageKey('submission', setId, pageNum, 'preview'), maxBytes, signal);
    if (!preview || preview.length === 0) throw new Error(`原卷第 ${pageNum} 页图片不存在`);
    return preview;
  }
  private async renderReferences(
    files: Batch['referenceFiles'],
    preferFull: boolean,
  ): Promise<PageImage[]> {
    if (!files.length) return [];
    const { py, storage } = this.deps;
    let useFull = preferFull;
    let fullBytes = 0;
    let previewBytes = 0;
    const collected: Array<{ page: number; preview: string; full?: string }> = [];
    for (const file of files) {
      const rendered = await py.render(await storage.get(file.key, DOCUMENT_BYTES), file.mime);
      for (const img of rendered.pages) {
        const page = collected.length + 1;
        previewBytes += img.preview.length;
        if (page > 200 || previewBytes > 128_000_000) throw new Error('原卷超出渲染预算');
        if (useFull) {
          const candidate = img.full || img.preview;
          fullBytes += candidate.length;
          if (page > REFERENCE_FULL_MAX_PAGES || fullBytes > REFERENCE_FULL_MAX_BYTES) {
            useFull = false;
            for (const prev of collected) delete prev.full;
          }
        }
        collected.push({
          page,
          preview: img.preview,
          ...(useFull ? { full: img.full || img.preview } : {}),
        });
      }
    }
    return collected.map((p) => ({
      page: p.page,
      data: useFull ? (p.full ?? p.preview) : p.preview,
    }));
  }
  private async renderWithMeta(
    files: Submission['sourceFiles'],
    target?: { type: 'submission' | 'paper'; id: string },
    resolution: 'preview' | 'full' = 'preview',
  ): Promise<{ pages: PageImage[]; pageMetas: RenderedDocumentPageMeta[] }> {
    const { py, storage } = this.deps;
    const rawCollected: Array<{
      page: number;
      preview: string;
      full?: string;
      meta: RenderedDocumentPageMeta;
    }> = [];
    const written: string[] = [];
    let useFull = resolution === 'full';
    let fullBytes = 0;
    let previewBytes = 0;
    const FULL_RES_PAGE_BUDGET_BYTES = 64_000_000;
    try {
      for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
        const file = files[fileIdx];
        const rendered = await py.render(await storage.get(file.key, DOCUMENT_BYTES), file.mime);
        for (const img of rendered.pages) {
          const page = rawCollected.length + 1;
          previewBytes += img.preview.length;
          if (page > 200 || previewBytes > 128_000_000) throw new Error('原卷超出渲染预算');
          if (useFull) {
            const candidate = img.full || img.preview;
            fullBytes += candidate.length;
            if (fullBytes > FULL_RES_PAGE_BUDGET_BYTES) {
              useFull = false;
              for (const prev of rawCollected) delete prev.full;
            }
          }
          const fullImageKey = target ? pageKey(target.type, target.id, page, 'full') : '';
          const previewImageKey = target ? pageKey(target.type, target.id, page, 'preview') : '';
          if (target) {
            for (const res of ['preview', 'full'] as const) {
              const raw = img[res];
              if (!raw) continue;
              const key = pageKey(target.type, target.id, page, res);
              written.push(key);
              await storage.put(key, Buffer.from(raw, 'base64'));
            }
          }
          rawCollected.push({
            page,
            preview: img.preview,
            ...(useFull ? { full: img.full || img.preview } : {}),
            meta: {
              pageIndex: page,
              sourceFileIndex: fileIdx,
              sourcePageNo: img.page,
              widthPx: img.width,
              heightPx: img.height,
              rotationDeg: img.rotation,
              pdfMatrix: img.matrix,
              fullImageKey: fullImageKey || previewImageKey,
              previewImageKey: previewImageKey || fullImageKey,
            },
          });
        }
      }
      return {
        pages: rawCollected.map((p) => ({
          page: p.page,
          data: useFull ? (p.full ?? p.preview) : p.preview,
        })),
        pageMetas: rawCollected.map((p) => p.meta),
      };
    } catch (e) {
      await Promise.allSettled(written.map((k) => storage.delete(k)));
      throw e;
    }
  }
  private async render(
    files: Submission['sourceFiles'],
    target?: { type: 'submission' | 'paper'; id: string },
    resolution: 'preview' | 'full' = 'preview',
  ) {
    const { pages } = await this.renderWithMeta(files, target, resolution);
    return pages;
  }
  private async renderPaperAnswers(files: Submission['sourceFiles']): Promise<PageImage[]> {
    if (!files.length) return [];
    const { py, storage } = this.deps;
    const pages: PageImage[] = [];
    let totalBytes = 0;
    for (const file of files) {
      if (pages.length >= PAPER_ANSWER_MAX_PAGES) break;
      const rendered = await py.render(await storage.get(file.key, DOCUMENT_BYTES), file.mime);
      for (const img of rendered.pages) {
        if (pages.length >= PAPER_ANSWER_MAX_PAGES) break;
        const data = img.preview;
        if (totalBytes + data.length > PAPER_ANSWER_MAX_BYTES) {
          return pages;
        }
        totalBytes += data.length;
        pages.push({ page: pages.length + 1, data });
      }
    }
    return pages;
  }
  private async gradingInput(
    sub: Submission,
    b: Batch,
    pages: PageImage[],
    opts?: {
      instructions?: string;
      promptTemplateId?: string | null;
      highRes?: boolean;
      referenceHighRes?: boolean;
      calibrationExamples?: readonly CalibrationExample[];
    },
  ): Promise<GradingInput> {
    const { db, py } = this.deps,
      c = await this.model(b.ownerId, b.providerId);
    const effectiveTemplateId =
      opts?.promptTemplateId !== undefined ? opts.promptTemplateId : b.promptTemplateId;
    const promptBody = await this.resolvePromptBody(b.ownerId, 'grade', effectiveTemplateId);
    const instructions = [b.instructions?.trim(), opts?.instructions?.trim()].filter(Boolean).join('\n\n');
    const highRes = opts?.highRes ?? b.highRes;
    const referenceHighRes = opts?.referenceHighRes ?? highRes;
    const boundPaper = b.paperId ? await db.get('papers', b.paperId) : undefined;
    const useFormalPaperStandards = Boolean(b.paperId && !isAutoDraftPaper(boundPaper));
    const questions = useFormalPaperStandards
      ? (await db.list('paperQuestions', { paperId: b.paperId! })).sort(byOrder)
      : b.draftStandard?.status === 'ready' && b.draftStandard.questions.length > 0
        ? b.draftStandard.questions
        : [];
    return {
      ask: this.client(c),
      pages,
      questions,
      calibrationExamples: opts?.calibrationExamples,
      referenceText: b.referenceText,
      instructions,
      promptBody,
      highRes,
      references: await this.renderReferences(b.referenceFiles, referenceHighRes),
      tools: {
        py,
        readPage: (n, s) => this.readSubmissionPageBuffer(sub, n, 12_000_000, s),
      },
    };
  }
  async batchDraftEvent(
    batchId: string,
    status: DraftStandard['status'] | 'cleared',
    progressText: string,
  ) {
    await this.report({ type: 'batch_draft', batchId, status, progressText });
  }
  private get solveLeaseMs() {
    return this.deps.solveLeaseMs ?? SOLVE_LEASE_MS;
  }
  private get solveWaitTimeoutMs() {
    return Math.max(this.deps.solveWaitTimeoutMs ?? SOLVE_WAIT_TIMEOUT_MS, this.solveLeaseMs);
  }
  private get solveHeartbeatIntervalMs() {
    return this.deps.solveHeartbeatIntervalMs ?? SOLVE_HEARTBEAT_INTERVAL_MS;
  }
  private async waitForDraftStandard(batchId: string, initialToken: string | null): Promise<Batch | null> {
    const { db, events } = this.deps;
    const initialDeadlineAt = Date.now() + this.solveWaitTimeoutMs;
    let watchedToken = initialToken;
    let wakeResolve: (() => void) | null = null;
    let unsub: (() => void) | null = null;
    try {
      unsub = await events.subscribe('batch-' + batchId, (ev) => {
        if (ev.type === 'batch_draft' && wakeResolve) {
          const fn = wakeResolve;
          wakeResolve = null;
          fn();
        }
      });
    } catch {
      // Redis Pub/Sub 暂不可用时平滑退化为数据库轮询
    }
    try {
      let delayMs = 200;
      for (;;) {
        const nowMs = Date.now();
        const live = await db.get('batches', batchId);
        if (!live) return null;
        if ((await hasFormalPaper(db, live)) || !(await needsSolveBeforeGradeLive(db, live))) return live;
        const ds = live.draftStandard;
        if (ds?.status === 'ready' && ds.questions.length > 0) return live;
        if (ds?.status === 'failed') {
          throw new Error(`批次共享标准定锚失败：${ds.error || '请检查模型配置后重试'}`);
        }
        if (!isSolveLeaseActive(ds, nowMs, this.solveLeaseMs)) return live;
        if (ds?.solvingToken && ds.solvingToken !== watchedToken) {
          watchedToken = ds.solvingToken;
        }
        // 以持有者最后一次有效续租时间推进超时窗口，避免长时活跃求解误触固定上限
        const lastRenewalMs = ds?.solvingStartedAt ? Date.parse(ds.solvingStartedAt) : Number.NaN;
        const effectiveDeadlineAt = Number.isFinite(lastRenewalMs)
          ? Math.max(initialDeadlineAt, lastRenewalMs + this.solveWaitTimeoutMs)
          : initialDeadlineAt;
        const remaining = effectiveDeadlineAt - nowMs;
        if (remaining <= 0) break;
        const sleepMs = Math.min(delayMs, remaining);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (wakeResolve === done) wakeResolve = null;
            resolve();
          }, sleepMs);
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          wakeResolve = done;
        });
        delayMs = Math.min(1000, Math.round(delayMs * 1.5));
      }
      throw new Error('等待批次共享标准定锚超时，请稍后重试');
    } finally {
      unsub?.();
    }
  }
  private async executeSolveAnchor(
    batchId: string,
    sub: Submission,
    token: string,
    preRenderedPages?: PageImage[],
    progressSink?: (text: string) => Promise<void>,
  ): Promise<'written' | 'superseded'> {
    const { db, py, storage } = this.deps;
    const batch = await db.get('batches', batchId);
    if (!batch || (await hasFormalPaper(db, batch))) return 'superseded';
    const solveAbort = new AbortController();
    let heartbeatStopped = false;
    let inFlightRenew: Promise<void> | null = null;
    const renewLease = () => {
      if (heartbeatStopped || inFlightRenew) return inFlightRenew ?? Promise.resolve();
      const task = db
        .transaction(async (tx) => {
          if (heartbeatStopped) return;
          const live = await tx.lock('batches', batchId);
          if (
            !live ||
            (await hasFormalPaper(tx, live)) ||
            live.draftStandard?.status !== 'solving' ||
            live.draftStandard.solvingToken !== token
          ) {
            solveAbort.abort(new Error('solvingToken superseded'));
            return;
          }
          const ts = nextUpdatedAt(live.draftStandard.updatedAt);
          await tx.put('batches', {
            ...live,
            draftStandard: {
              ...live.draftStandard,
              solvingStartedAt: ts,
              updatedAt: ts,
            },
          });
        })
        .catch(() => {})
        .finally(() => {
          if (inFlightRenew === task) inFlightRenew = null;
        });
      inFlightRenew = task;
      return task;
    };
    const heartbeatTimer =
      this.solveHeartbeatIntervalMs > 0
        ? setInterval(() => {
            void renewLease();
          }, this.solveHeartbeatIntervalMs)
        : null;
    heartbeatTimer?.unref?.();
    const stopHeartbeat = async () => {
      heartbeatStopped = true;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (inFlightRenew) await inFlightRenew;
    };
    try {
      let pages: PageImage[];
      let readPage: (n: number, s?: AbortSignal) => Promise<Buffer>;
      if (preRenderedPages && preRenderedPages.length > 0) {
        pages = preRenderedPages;
        readPage = (n, s) => this.readSubmissionPageBuffer(sub, n, 12_000_000, s);
      } else if (sub.pageCount > 0) {
        const preferredRes = batch.highRes ? 'full' : 'preview';
        const loadWithBudget = async (res: 'full' | 'preview'): Promise<PageImage[] | null> => {
          let totalBytes = 0;
          const loaded: PageImage[] = [];
          for (let p = 1; p <= sub.pageCount; p++) {
            const buf = await this.readSubmissionPageBuffer(sub, p, 12_000_000, undefined, res);
            const b64 = buf.toString('base64');
            totalBytes += b64.length;
            if (totalBytes > SOLVE_DOC_MAX_BYTES) return null;
            loaded.push({ page: p, data: b64 });
          }
          return loaded;
        };
        let loaded = await loadWithBudget(preferredRes);
        if (!loaded && preferredRes === 'full') {
          loaded = await loadWithBudget('preview');
        }
        if (!loaded) throw new Error('原卷超出渲染预算');
        pages = loaded;
        readPage = (n, s) => this.readSubmissionPageBuffer(sub, n, 12_000_000, s);
      } else {
        // 内存渲染：默认保留 full 供 highRes/crop_and_zoom；高清总字节超 128MB 时释放高清图并整卷平滑降级为 preview，仅当 preview 亦超限时报错
        const previewPages: PageImage[] = [];
        const fullMap = new Map<number, string>();
        let previewBytes = 0;
        let fullBytes = 0;
        let fullBudgetExceeded = false;
        for (const file of sub.sourceFiles) {
          const rendered = await py.render(await storage.get(file.key, DOCUMENT_BYTES), file.mime);
          for (const img of rendered.pages) {
            const page = previewPages.length + 1;
            const prevData = img.preview;
            previewBytes += prevData.length;
            if (page > 200 || previewBytes > SOLVE_DOC_MAX_BYTES) throw new Error('原卷超出渲染预算');
            previewPages.push({ page, data: prevData });
            if (!fullBudgetExceeded) {
              const zoomRaw = img.full || prevData;
              if (fullBytes + zoomRaw.length <= SOLVE_DOC_MAX_BYTES) {
                fullBytes += zoomRaw.length;
                fullMap.set(page, zoomRaw);
              } else {
                fullBudgetExceeded = true;
                fullMap.clear();
                fullBytes = 0;
              }
            }
          }
        }
        const previewMap = new Map(previewPages.map((p) => [p.page, p.data]));
        pages =
          batch.highRes && !fullBudgetExceeded
            ? previewPages.map((p) => ({ page: p.page, data: fullMap.get(p.page) ?? p.data }))
            : previewPages;
        readPage = async (n) => {
          const b64 = fullMap.get(n) ?? previewMap.get(n);
          if (!b64) throw new Error(`原卷第 ${n} 页图片不存在`);
          return Buffer.from(b64, 'base64');
        };
      }

      if (solveAbort.signal.aborted) return 'superseded';
      const c = await this.model(batch.ownerId, batch.providerId);
      const promptBody = await this.resolvePromptBody(batch.ownerId, 'grade', batch.promptTemplateId);
      const solved = await solveBeforeGrade({
        ask: this.client(c),
        pages,
        promptBody,
        instructions: batch.instructions,
        highRes: batch.highRes,
        tools: { py, readPage },
        signal: solveAbort.signal,
        progress: async (text) => {
          await this.batchDraftEvent(batchId, 'solving', text);
          await progressSink?.(text);
        },
      });
      if (solved.meta) {
        this.deps.onAiUsage?.(batch.ownerId, sanitizeWorkflowAiMeta(solved.meta), 'solve_anchor');
      }
      await stopHeartbeat();
      const finalized = await db.transaction(async (tx) => {
        const live = await tx.lock('batches', batchId);
        if (!live || (await hasFormalPaper(tx, live)) || live.draftStandard?.solvingToken !== token) return false;
        const ts = nextUpdatedAt(live.draftStandard.updatedAt);
        await tx.put('batches', {
          ...live,
          draftStandard: {
            status: 'ready',
            sourceSubmissionId: sub.id,
            solvingToken: null,
            solvingOwner: null,
            solvingStartedAt: null,
            generatedAt: ts,
            updatedAt: ts,
            error: null,
            questions: solved.questions,
          },
        });
        return true;
      });
      if (finalized) {
        await this.batchDraftEvent(batchId, 'ready', `已完成 ${solved.questions.length} 题共享定锚`);
        return 'written';
      }
      return 'superseded';
    } catch (e) {
      await stopHeartbeat();
      const safeErr = sanitizeStoredError(message(e));
      const markedFailed = await db.transaction(async (tx) => {
        const live = await tx.lock('batches', batchId);
        if (!live || live.draftStandard?.solvingToken !== token) return false;
        await tx.put('batches', {
          ...live,
          draftStandard: {
            ...live.draftStandard,
            status: 'failed',
            solvingToken: null,
            solvingOwner: null,
            solvingStartedAt: null,
            updatedAt: nextUpdatedAt(live.draftStandard.updatedAt),
            error: safeErr,
          },
        });
        return true;
      });
      if (markedFailed) {
        await this.batchDraftEvent(batchId, 'failed', '批次共享标准定锚失败');
        throw new Error(safeErr);
      }
      // 已失去 solvingToken 时绝不抛出旧轮次错误打死当前答卷，交由调用方按最新状态等待或判定
      return 'superseded';
    } finally {
      await stopHeartbeat();
    }
  }
  private async ensureDraftStandardForGrade(
    sub: Submission,
    initialBatch: Batch,
    pages: PageImage[],
    processingToken?: string,
  ): Promise<Batch> {
    const { db } = this.deps;
    for (let attempt = 0; attempt < 4; attempt++) {
      const decision = await db.transaction(async (tx) => {
        const live = await tx.lock('batches', initialBatch.id);
        if (!live || !(await needsSolveBeforeGradeLive(tx, live))) {
          return { action: 'done' as const, batch: live ?? initialBatch };
        }
        if (live.draftStandard?.status === 'ready' && live.draftStandard.questions.length > 0) {
          return { action: 'done' as const, batch: live };
        }
        if (isSolveLeaseActive(live.draftStandard, Date.now(), this.solveLeaseMs)) {
          return {
            action: 'wait' as const,
            token: live.draftStandard?.solvingToken ?? null,
          };
        }
        const token = randomUUID();
        const ts = nextUpdatedAt(live.draftStandard?.updatedAt);
        await tx.put('batches', {
          ...live,
          draftStandard: {
            status: 'solving',
            sourceSubmissionId: sub.id,
            solvingToken: token,
            solvingOwner: 'inline',
            solvingStartedAt: ts,
            generatedAt: live.draftStandard?.generatedAt ?? null,
            updatedAt: ts,
            error: null,
            questions: live.draftStandard?.questions ?? [],
          },
        });
        return { action: 'solve' as const, token };
      });
      if (decision.action === 'done') return decision.batch;
      if (decision.action === 'solve') {
        await this.batchDraftEvent(initialBatch.id, 'solving', '正在独立求解生成批次共享标准');
        await this.submissionState(sub.id, { progressText: '正在独立求解生成批次共享标准' }, processingToken);
        await this.executeSolveAnchor(initialBatch.id, sub, decision.token, pages, (text) =>
          this.submissionState(sub.id, { progressText: text }, processingToken).then(() => undefined),
        );
        const latest = (await db.get('batches', initialBatch.id)) ?? initialBatch;
        // 放行一律复核最新批次状态：若写入后恰被教师清空/重新定锚，或求解期间已失去 token，均绝不按空标准偷跑批改
        if (
          (await hasFormalPaper(db, latest)) ||
          !(await needsSolveBeforeGradeLive(db, latest)) ||
          (latest.draftStandard?.status === 'ready' && latest.draftStandard.questions.length > 0)
        ) {
          return latest;
        }
        if (latest.draftStandard?.status === 'failed') {
          throw new Error(`批次共享标准定锚失败：${latest.draftStandard.error || '请检查模型配置后重试'}`);
        }
        continue;
      }
      await this.submissionState(sub.id, { progressText: '正在等待同批首卷完成独立定锚' }, processingToken);
      const latest = await this.waitForDraftStandard(initialBatch.id, decision.token);
      if (!latest) return initialBatch;
      if (
        (await hasFormalPaper(db, latest)) ||
        !(await needsSolveBeforeGradeLive(db, latest)) ||
        (latest.draftStandard?.status === 'ready' && latest.draftStandard.questions.length > 0)
      ) {
        return latest;
      }
    }
    const finalBatch = (await db.get('batches', initialBatch.id)) ?? initialBatch;
    if (
      (await needsSolveBeforeGradeLive(db, finalBatch)) &&
      !(finalBatch.draftStandard?.status === 'ready' && finalBatch.draftStandard.questions.length > 0)
    ) {
      throw new Error('批次共享标准定锚尚未就绪，请稍后重试');
    }
    return finalBatch;
  }
  async failSolveAnchor(batchId: string, expectedToken: string | null, reason: string) {
    const { db } = this.deps;
    const safeReason = sanitizeStoredError(reason);
    const marked = await db.transaction(async (tx) => {
      const live = await tx.lock('batches', batchId);
      if (!live || live.draftStandard?.status !== 'solving') return false;
      if ((live.draftStandard.solvingToken ?? null) !== expectedToken) return false;
      await tx.put('batches', {
        ...live,
        draftStandard: {
          ...live.draftStandard,
          status: 'failed',
          solvingToken: null,
          solvingOwner: null,
          solvingStartedAt: null,
          updatedAt: nextUpdatedAt(live.draftStandard.updatedAt),
          error: safeReason,
        },
      });
      return true;
    });
    if (marked) await this.batchDraftEvent(batchId, 'failed', safeReason);
  }
  private async solveAnchorJob(job: Extract<Job, { type: 'solve_anchor' }>) {
    const { db } = this.deps;
    const batch = await db.get('batches', job.id);
    if (!batch || (await hasFormalPaper(db, batch))) return;
    if (batch.draftStandard?.status !== 'solving') return;
    const jobToken = job.token ?? null;
    const activeToken = batch.draftStandard.solvingToken ?? null;
    if (jobToken !== activeToken || !activeToken) return;
    const sub = await db.get('submissions', job.submissionId);
    if (!sub || sub.batchId !== batch.id) {
      await this.failSolveAnchor(batch.id, activeToken, '源答卷不存在，无法生成草稿标准');
      return;
    }
    await this.executeSolveAnchor(batch.id, sub, activeToken);
  }
  async submissionState(id: string, patch: Partial<Submission>, expectedToken?: string) {
    const safePatch =
      typeof patch.error === 'string' ? { ...patch, error: sanitizeStoredError(patch.error) } : patch;
    const saved = await this.deps.db.transaction(async (tx) => {
      const s = await tx.lock('submissions', id);
      if (s && (expectedToken === undefined || s.processingToken === expectedToken))
        return tx.put('submissions', { ...s, ...safePatch, updatedAt: now() });
    });
    if (saved) await this.subEvent(saved);
    return saved;
  }
  async paperState(
    id: string,
    patch: Partial<Paper>,
    expectedStatus?: Paper['status'] | readonly Paper['status'][],
  ) {
    const safePatch =
      typeof patch.error === 'string' ? { ...patch, error: sanitizeStoredError(patch.error) } : patch;
    const saved = await this.deps.db.transaction(async (tx) => {
      const p = await tx.lock('papers', id);
      if (!p) return;
      if (expectedStatus !== undefined) {
        const matches = Array.isArray(expectedStatus)
          ? expectedStatus.includes(p.status)
          : p.status === expectedStatus;
        if (!matches) return;
      }
      // 严禁旧任务或入队回滚把已完成的试卷覆盖为 failed
      if (safePatch.status === 'failed' && p.status === 'done') return;
      return tx.put('papers', { ...p, ...safePatch, updatedAt: now() });
    });
    if (saved) await this.paperEvent(saved);
    return saved;
  }
  async failGradeJob(job: Extract<Job, { type: 'grade_submission' }>, error: string, queuedOnly = false) {
    const saved = await this.deps.db.transaction(async (tx) => {
      const sub = await tx.lock('submissions', job.id);
      if (!sub || (sub.gradingRunId ?? null) !== (job.runId ?? null)) return;
      if (sub.status !== 'queued' && (queuedOnly || sub.status !== 'grading')) return;
      return tx.put('submissions', {
        ...sub,
        status: 'failed',
        processingToken: null,
        error: sanitizeStoredError(error),
        progressText: '',
        updatedAt: now(),
      });
    });
    if (saved) await this.subEvent(saved);
    return saved;
  }
  async failInterruptedJob(job: Job, reason: string) {
    const error = sanitizeStoredError(`后台任务中断，请重试：${reason}`);
    if (job.type === 'grade_submission') {
      await this.failGradeJob(job, error);
    } else if (job.type === 'extract_paper') {
      const saved = await this.deps.db.transaction(async (tx) => {
        const paper = await tx.lock('papers', job.id);
        if (!paper || !['queued', 'extracting'].includes(paper.status)) return;
        return tx.put('papers', { ...paper, status: 'failed', error, progressText: '', updatedAt: now() });
      });
      if (saved) await this.paperEvent(saved);
    } else if (job.type === 'solve_anchor') {
      await this.failSolveAnchor(job.id, job.token ?? null, error);
    } else if (job.type === 'regrade_question') {
      const saved = await this.deps.db.transaction(async (tx) => {
        const row = await tx.get('questionResults', job.id);
        if (!row) return;
        const sub = await tx.lock('submissions', row.submissionId);
        const live = await tx.lock('questionResults', job.id);
        if (
          !sub ||
          live?.status !== 'regrading' ||
          (live.regradeOptions?.requestId ?? null) !== (job.requestId ?? null)
        )
          return;
        await tx.put('questionResults', {
          ...live,
          status: 'needs_review',
          regradeOptions: null,
          comment: `${live.comment}\n${error}`.slice(-6000),
          updatedAt: nextUpdatedAt(live.updatedAt),
        });
        return recompute(tx, sub);
      });
      if (saved) {
        await this.subEvent(saved.submission);
        if (saved.oldExportKey) await this.deps.storage.delete(saved.oldExportKey);
        if (saved.oldExportDetailedKey) await this.deps.storage.delete(saved.oldExportDetailedKey);
      }
    }
  }
  async run(job: Job) {
    switch (job.type) {
      case 'grade_submission':
        return this.grade(job.id, job.runId);
      case 'solve_anchor':
        return this.solveAnchorJob(job);
      case 'regrade_question':
        return this.regrade(job);
      case 'extract_paper':
        return this.extract(job.id);
      case 'index_vectors':
        return this.indexPaper(job.id, job.all);
    }
  }
  private async grade(id: string, runId?: string) {
    const { db, storage } = this.deps;
    const processingToken = randomUUID();
    const claimed = await db.transaction(async (tx) => {
      const live = await tx.lock('submissions', id);
      if (
        !live ||
        !['queued', 'grading'].includes(live.status) ||
        (live.gradingRunId ?? null) !== (runId ?? null)
      )
        return;
      return tx.put('submissions', { ...live, processingToken, status: 'grading', error: null, updatedAt: now() });
    });
    if (!claimed) return;
    const initialBatch = await db.get('batches', claimed.batchId);
    if (!initialBatch) return;
    const update = (patch: Partial<Submission>) => this.submissionState(id, patch, processingToken);
    let saved:
      | (Awaited<ReturnType<typeof recompute>> & {
          retiredFigureKeys: string[];
          retiredCorrectionKeys: string[];
          retiredSliceKeys: string[];
          usedCroppedKeys: Set<string>;
          usedSliceKeys: Set<string>;
        })
      | undefined;
    const writtenCroppedKeys: string[] = [];
    const writtenSliceKeys: string[] = [];
    try {
      await update({ status: 'grading', progressText: '正在渲染原卷', error: null });
      const pages = await this.render(
        claimed.sourceFiles,
        { type: 'submission', id: processingToken },
        initialBatch.highRes ? 'full' : 'preview',
      );
      // Publish the complete set atomically. A superseded attempt owns only its private page objects.
      const sub = await update({ pageCount: pages.length, renderedPageSetId: processingToken });
      if (!sub) {
        await removeSubmissionPages(storage, { id, pageCount: pages.length, renderedPageSetId: processingToken });
        return;
      }
      await removeSubmissionPages(storage, claimed).catch(() => {});
      const batch = await this.ensureDraftStandardForGrade(sub, initialBatch, pages, processingToken);
      const initialBoundPaper = batch.paperId ? await db.get('papers', batch.paperId) : undefined;
      const startedWithFormalPaper = Boolean(batch.paperId && !isAutoDraftPaper(initialBoundPaper));
      const input = await this.gradingInput(sub, batch, pages);
      let answerSheetNotice: string | null = null;
      const merged = await gradeWindows({
        ...input,
        onAnswerSheetDetected: (notice) => {
          if (!answerSheetNotice && notice.trim()) answerSheetNotice = notice.trim();
        },
        progress: async (progressText) => {
          await update({ progressText });
        },
      });
      const subPageBufCache = new Map<number, Buffer | null>();
      const readSubPageForCrop = async (targetPage: number): Promise<Buffer | null> => {
        if (subPageBufCache.has(targetPage)) return subPageBufCache.get(targetPage) ?? null;
        let pageBuf: Buffer | null = null;
        try {
          pageBuf = await this.readSubmissionPageBuffer(sub, targetPage, 16_000_000, undefined, 'full');
        } catch {
          pageBuf = null;
        }
        subPageBufCache.set(targetPage, pageBuf);
        return pageBuf;
      };
      // 自由批改配图保底：对错题/空白/部分分/存疑题且含 figureBbox 的条目自动裁剪高清原图写入存储（仅用于错题展示，绝不写入正式题池）
      const croppedByNormNo = new Map<string, string>();
      if (!startedWithFormalPaper) {
        for (const [normKey, row] of merged) {
          if (row.verdict === 'correct' || !row.figureBbox) continue;
          const targetPage = row.figurePage ?? row.page;
          const pageBuf = await readSubPageForCrop(targetPage);
          if (!pageBuf) continue;
          const cropped = await cropPageFigure(pageBuf, row.figureBbox);
          if (!cropped) continue;
          const figKey = `mistakes/cropped/${sub.id}-${safeKeySegment(row.questionNo)}-${randomUUID()}.jpg`;
          writtenCroppedKeys.push(figKey);
          await storage.put(figKey, cropped);
          croppedByNormNo.set(normKey, figKey);
        }
      }
      // PR #3D：智能独立挑刺复核（仅对 smart 模式下的高风险题，支持异构模型，单题异常容错隔离不影响主审落盘）
      const standardSignature = (
        paperId: string | null,
        std: RecheckStandard | null | undefined,
      ) =>
        JSON.stringify([
          paperId ?? null,
          std
            ? {
                no: normalizeQuestionNo(std.no),
                kind: std.kind ?? null,
                maxScore: Math.round(std.maxScore * 100),
                stemLatex: std.stemLatex,
                answerLatex: std.answerLatex,
                analysisLatex: std.analysisLatex,
                rubric: (std.rubric ?? []).map((r) => ({
                  id: r.id,
                  step: r.step,
                  points: Math.round(r.points * 100),
                  rule: r.rule,
                })),
              }
            : null,
        ]);
      const recheckByNormNo = new Map<
        string,
        { recheck: QuestionRecheck; stdSig: string }
      >();
      // 独立收集每次实际触发的上游复核 aiMeta（含 extraCalls 以及 onMeta 后复核抛错的场景），绝不漏记用量
      const recheckMetasByNormNo = new Map<string, NonNullable<QuestionResult['aiMeta']>[]>();
      const pushRecheckMeta = (key: string, meta: NonNullable<QuestionResult['aiMeta']>) => {
        const list = recheckMetasByNormNo.get(key) ?? [];
        list.push(meta);
        recheckMetasByNormNo.set(key, list);
      };
      const preStandards = input.questions ?? [];
      const preRows = merged.size > 0 ? reconcileGrades(merged, preStandards) : [];
      if (batch.recheckMode === 'smart' && preRows.length > 0) {
        const stdMap = new Map<string, RecheckStandard>(
          preStandards.map((q) => [normalizeQuestionNo(q.no), q]),
        );
        const targets = selectRecheckCandidates(
          preRows.filter(
            (r) =>
              !r.hasIncompletePages &&
              !isUnlocatedMissedResult({ ...r, pages: r.pages ?? [], teacherOverridden: false }),
          ),
          stdMap,
        );
        if (targets.length > 0) {
          let recheckModelCfg: ModelConfig | undefined;
          try {
            recheckModelCfg =
              (await this.deps.resolveModel(batch.ownerId, batch.providerId, 'recheck')) ??
              (await this.model(batch.ownerId, batch.providerId, 'grade'));
          } catch {
            recheckModelCfg = undefined;
          }
          if (recheckModelCfg) {
            const baseRecheckAsk = this.client(recheckModelCfg);
            const renderedPageMap = new Map(pages.map((p) => [p.page, p.data]));
            let completed = 0;
            const runOne = async (row: GradedQuestion) => {
              const key = normalizeQuestionNo(row.questionNo);
              const std = stdMap.get(key) ?? null;
              const checkedStdSig = standardSignature(startedWithFormalPaper ? batch.paperId : null, std);
              const span = (row.pages && row.pages.length > 0 ? row.pages : [row.page]).filter(
                (n) => Number.isInteger(n) && n >= 1 && n <= pages.length,
              );
              const pageNums = span.length > 0 ? [...new Set(span)].sort((a, b) => a - b) : [1];
              let windowBytes = 0;
              let downgradedToPreview = !batch.highRes;
              const qPages: PageImage[] = [];
              const readPreviewBuf = async (n: number): Promise<Buffer | null> => {
                try {
                  return await this.readSubmissionPageBuffer(sub, n, 12_000_000, undefined, 'preview');
                } catch {
                  const fallback = renderedPageMap.get(n);
                  return fallback ? Buffer.from(fallback, 'base64') : null;
                }
              };
              for (const n of pageNums) {
                let buf: Buffer | null = null;
                if (!downgradedToPreview) {
                  try {
                    const fullBuf = await this.readSubmissionPageBuffer(
                      sub,
                      n,
                      12_000_000,
                      undefined,
                      'full',
                    );
                    if (windowBytes + fullBuf.length <= REGRADE_WINDOW_FULL_BUDGET_BYTES) {
                      buf = fullBuf;
                    } else {
                      // 即将超过 16MB 高清预算，本页及后续页平滑降级为 preview
                      downgradedToPreview = true;
                      buf = await readPreviewBuf(n);
                    }
                  } catch {
                    buf = await readPreviewBuf(n);
                  }
                } else {
                  buf = await readPreviewBuf(n);
                }
                // 任一目标页缺失或连 preview 也超出 20MB 硬上限时放弃该题复核，绝不拿残缺页出具复核结论
                if (!buf || windowBytes + buf.length > REGRADE_WINDOW_HARD_MAX_BYTES) {
                  return;
                }
                windowBytes += buf.length;
                qPages.push({ page: n, data: buf.toString('base64') });
              }
              if (qPages.length !== pageNums.length) return;
              const trackedAsk: AskModel = async (req) =>
                baseRecheckAsk({
                  ...req,
                  onMeta: (m) => {
                    if (m) pushRecheckMeta(key, m);
                    req.onMeta?.(m);
                  },
                });
              const rc = await recheckSingleQuestion({
                ask: trackedAsk,
                modelName: recheckModelCfg.model,
                pages: qPages,
                references: input.references,
                questionNo: row.questionNo,
                expectedMaxScore: row.maxScore,
                standard: std,
                primary: {
                  questionNo: row.questionNo,
                  verdict: row.verdict,
                  score: row.score,
                  maxScore: row.maxScore,
                  status: row.status,
                  studentAnswerLatex: row.studentAnswerLatex,
                  studentSteps: row.studentSteps,
                  stepScores: row.stepScores,
                  errorTag: row.errorTag,
                  comment: row.comment,
                },
                templateBody: input.promptBody,
                instructions: input.instructions,
                referenceText: input.referenceText,
                tools: input.tools,
              });
              recheckByNormNo.set(key, { recheck: rc, stdSig: checkedStdSig });
            };
            // 有界并发 2：既缩短高风险题复核延迟，又防止同时打爆模型限流
            let cursor = 0;
            const workerCount = Math.min(2, targets.length);
            await Promise.all(
              Array.from({ length: workerCount }, async () => {
                while (cursor < targets.length) {
                  const idx = cursor++;
                  const target = targets[idx].row;
                  await update({
                    progressText: `正在独立挑刺复核第 ${target.questionNo} 题（${completed + 1}/${targets.length}）`,
                  });
                  try {
                    await runOne(target);
                  } catch {
                    // 单题挑刺异常容错隔离，绝不阻断主审结果落盘
                  } finally {
                    completed += 1;
                  }
                }
              }),
            );
          }
        }
      }
      // 失分/待复核/存在定位告警题自动外扩留白生成轻量 WebP 2D 作答切片（清晰满分题 0 落盘）
      const sliceKeyByNormNo = new Map<string, string>();
      for (const row of preRows) {
        const key = normalizeQuestionNo(row.questionNo);
        const recheckPending = recheckByNormNo.get(key)?.recheck.status === 'pending';
        const effectiveStatus: QuestionResult['status'] = recheckPending ? 'needs_review' : row.status;
        const hasPositionWarning = Boolean(extractResultPositionWarning(row));
        if (!shouldPersistAnswerSlice(row.verdict, effectiveStatus, { hasPositionWarning })) continue;
        const regions = row.answerRegions ?? [];
        if (regions.length === 0 && row.anchorY === null) continue;
        const sliceBuf = await cropAnswerRegionsSlice(readSubPageForCrop, regions, {
          anchorY: row.anchorY,
          page: row.page,
        });
        if (!sliceBuf || sliceBuf.length === 0) continue;
        const sliceKey = buildAnswerSliceKey(sub.id, row.questionNo);
        writtenSliceKeys.push(sliceKey);
        await storage.put(sliceKey, sliceBuf);
        sliceKeyByNormNo.set(key, sliceKey);
      }
      let autoLocalEmbed = false;
      try {
        const target = await this.resolveEmbeddingTarget(batch.ownerId);
        autoLocalEmbed = target.mode !== 'off' && !target.usesExternal;
      } catch {
        autoLocalEmbed = false;
      }
      saved = await db.transaction(async (tx) => {
        // 全局锁序：batches -> papers -> questions(asc) -> submissions -> mistakes(asc)
        let b = await tx.lock('batches', sub.batchId);
        // Match the editor lock so a standard cannot change between validation and commit.
        const lockedPaper = b?.paperId ? await tx.lock('papers', b.paperId) : undefined;
        if (lockedPaper && isAutoDraftPaper(lockedPaper)) {
          const preDraftPqs = await tx.list('paperQuestions', { paperId: lockedPaper.id });
          const preDraftQids = [
            ...new Set(preDraftPqs.map((pq) => pq.questionId).filter((qid): qid is string => Boolean(qid))),
          ].sort();
          for (const qid of preDraftQids) {
            await tx.lock('questions', qid);
          }
        }
        const s = await tx.lock('submissions', id);
        if (!b || s?.status !== 'grading' || s.processingToken !== processingToken) return;
        const liveHasFormalPaper = Boolean(b.paperId && !isAutoDraftPaper(lockedPaper));
        // 严格贯彻标准优先级：正式卷不回退草稿；同批自由直批并发自动建草稿卷不误判为标准漂移
        const formalPaperStandards = liveHasFormalPaper
          ? (await tx.list('paperQuestions', { paperId: b.paperId! })).sort(byOrder)
          : [];
        const activeStandards = liveHasFormalPaper
          ? formalPaperStandards
          : b.draftStandard?.status === 'ready' && b.draftStandard.questions.length > 0
            ? b.draftStandard.questions
            : [];
        const signatures = (paperId: string | null, standards: readonly RecheckStandard[]) =>
          JSON.stringify(standards.map((std) => standardSignature(paperId, std)).sort());
        if (
          startedWithFormalPaper !== liveHasFormalPaper ||
          (startedWithFormalPaper && batch.paperId !== b.paperId) ||
          signatures(startedWithFormalPaper ? batch.paperId : null, input.questions ?? []) !==
            signatures(liveHasFormalPaper ? b.paperId : null, activeStandards)
        ) {
          throw new Error('评分标准在批改期间发生变化，本次结果未采纳，请按最新标准重新批改');
        }
        const activeStdByNormNo = new Map<string, RecheckStandard>(
          activeStandards.map((item) => [normalizeQuestionNo(item.no), item]),
        );
        const rows = reconcileGrades(merged, activeStandards);
        let map = questionMap(formalPaperStandards);

        // 自由直批自动剥离入池并幂等组装批次草稿试卷 Paper(sourceKind:'draft') + PaperItems
        if (!liveHasFormalPaper && rows.length > 0) {
          const stamp = now();
          let draftPaperId = b.paperId;
          let draftPaperTitle = lockedPaper?.title ?? `${b.title} · 草稿卷`;
          if (!draftPaperId) {
            draftPaperId = randomUUID();
            await tx.put('papers', {
              id: draftPaperId,
              ownerId: b.ownerId,
              title: draftPaperTitle,
              subject: '',
              sourceKind: 'draft',
              sourceFiles: [],
              answerFiles: [],
              pageCount: 0,
              status: 'done',
              progressText: answerSheetNotice ? '纯答题卡自动草稿卷（待关联正式试卷）' : '自由直批自动草稿卷',
              error: null,
              fullLatex: '',
              createdAt: stamp,
              updatedAt: stamp,
            });
            b = await tx.put('batches', { ...b, paperId: draftPaperId });
          }
          const existingDraftPqs = (await tx.list('paperQuestions', { paperId: draftPaperId })).sort(byOrder);
          map = questionMap(existingDraftPqs);
          let nextOrderIdx = existingDraftPqs.length;
          let draftPaperChanged = false;
          const draftStdByNo = new Map(
            (b.draftStandard?.status === 'ready' ? b.draftStandard.questions : []).map((dq) => [
              normalizeQuestionNo(dq.no),
              dq,
            ]),
          );
          for (const row of rows) {
            const key = normalizeQuestionNo(row.questionNo);
            const dq = draftStdByNo.get(key);
            const rawStem = (dq?.stemLatex?.trim() || row.wrongExcerptLatex?.trim() || '').trim();
            const targetPoolStatus: 'candidate' | 'incomplete' = answerSheetNotice
              ? 'incomplete'
              : rawStem.length >= 2
                ? 'candidate'
                : 'incomplete';
            const existingPq = map.get(key);
            if (!existingPq) {
              const stemLatex =
                rawStem ||
                (answerSheetNotice
                  ? `第 ${row.questionNo} 题（纯答题卡占位，待关联正式试卷）`
                  : `第 ${row.questionNo} 题（自由直批占位，待补充原题干）`);
              const kind = dq?.kind ?? 'written';
              const maxScore = dq?.maxScore ?? row.maxScore;
              const allocatedRubricIds = dq?.rubric.length
                ? allocateUniqueIds(dq.rubric.map((rb) => rb.id))
                : [];
              const rubric = dq?.rubric.length
                ? dq.rubric.map((rb, idx) => ({ ...rb, id: allocatedRubricIds[idx] }))
                : [];
              const answerLatex = dq?.answerLatex ?? '';
              const analysisLatex = dq?.analysisLatex ?? '';
              const normalizedText = normalizeLatexForSearch(stemLatex);
              const contentFingerprint = computeQuestionFingerprint({
                kind,
                stemLatex,
                optionsJson: [],
              });
              const slotId = randomUUID();
              // 绝不将学生手写脏图写入题池原图，保留干净文字题干供后续校对或 AI 矢量重绘
              const createdPoolQ = await tx.put('questions', {
                id: slotId,
                ownerId: b.ownerId,
                poolStatus: targetPoolStatus,
                subject: '',
                kind,
                defaultMaxScore: maxScore,
                stemLatex,
                optionsJson: [],
                structuredOptions: [],
                optionLayout: 'auto',
                parts: [],
                answerLatex,
                analysisLatex,
                answerSource: answerLatex || analysisLatex ? 'ai_generated' : 'none',
                figureKind: 'none',
                diagramSpec: null,
                figureSvg: null,
                figureTikz: null,
                figureCaption: null,
                figureImageKey: null,
                figureMode: 'auto',
                knowledgePoints: [],
                rubric,
                contentFingerprint,
                variantOfId: null,
                usageCount: 1,
                normalizedText,
                embedding: autoLocalEmbed ? localTextEmbedding1536(normalizedText || stemLatex) : null,
                embeddingSpace: autoLocalEmbed ? LOCAL_EMBEDDING_SPACE : '',
                createdAt: stamp,
                updatedAt: stamp,
              });
              await tx.put('paperItems', {
                id: slotId,
                paperId: draftPaperId,
                questionId: createdPoolQ.id,
                ownerId: b.ownerId,
                orderIndex: nextOrderIdx,
                no: row.questionNo,
                maxScore,
                partScoresOverride: null,
                rubricOverride: null,
                createdAt: stamp,
                updatedAt: stamp,
              });
              const createdPq = await tx.put('paperQuestions', {
                id: slotId,
                paperId: draftPaperId,
                questionId: createdPoolQ.id,
                ownerId: b.ownerId,
                orderIndex: nextOrderIdx,
                no: row.questionNo,
                kind,
                maxScore,
                stemLatex,
                optionsJson: [],
                structuredOptions: [],
                optionLayout: 'auto',
                parts: [],
                answerLatex,
                analysisLatex,
                answerSource: createdPoolQ.answerSource,
                figureKind: 'none',
                diagramSpec: null,
                figureSvg: null,
                figureTikz: null,
                figureCaption: null,
                figureImageKey: null,
                figureMode: 'auto',
                knowledgePoints: [],
                rubric,
                normalizedText,
                embedding: createdPoolQ.embedding,
                embeddingSpace: createdPoolQ.embeddingSpace,
                createdAt: stamp,
                updatedAt: stamp,
              });
              nextOrderIdx += 1;
              map.set(key, createdPq);
              draftPaperChanged = true;
            } else if (existingPq.questionId && !answerSheetNotice && rawStem.length >= 2) {
              const livePoolQ = await tx.lock('questions', existingPq.questionId);
              if (livePoolQ && livePoolQ.poolStatus === 'incomplete') {
                const normalizedText = normalizeLatexForSearch(rawStem);
                const contentFingerprint = computeQuestionFingerprint({
                  kind: livePoolQ.kind,
                  stemLatex: rawStem,
                  optionsJson: livePoolQ.optionsJson,
                });
                const nextEmb = autoLocalEmbed ? localTextEmbedding1536(normalizedText || rawStem) : null;
                const nextEmbSpace = autoLocalEmbed ? LOCAL_EMBEDDING_SPACE : '';
                await tx.put('questions', {
                  ...livePoolQ,
                  poolStatus: 'candidate',
                  stemLatex: rawStem,
                  contentFingerprint,
                  normalizedText,
                  embedding: nextEmb,
                  embeddingSpace: nextEmbSpace,
                  updatedAt: stamp,
                });
                const upgradedPq = await tx.put('paperQuestions', {
                  ...existingPq,
                  stemLatex: rawStem,
                  normalizedText,
                  embedding: nextEmb,
                  embeddingSpace: nextEmbSpace,
                  updatedAt: stamp,
                });
                map.set(key, upgradedPq);
                draftPaperChanged = true;
              }
            }
          }
          if (draftPaperChanged) {
            const liveDraftPaper = await tx.get('papers', draftPaperId);
            if (liveDraftPaper) {
              const allDraftPqs: PaperQuestion[] = [...map.values()].sort(byOrder);
              await tx.put('papers', {
                ...liveDraftPaper,
                fullLatex: paperTex(draftPaperTitle, allDraftPqs),
                updatedAt: stamp,
              });
            }
          }
        }

        const retiredFigureKeys: string[] = [],
          retiredCorrectionKeys: string[] = [],
          retiredSliceKeys: string[] = [],
          usedCroppedKeys = new Set<string>(),
          usedSliceKeys = new Set<string>();
        const previous = new Map(
          (await tx.list('questionResults', { submissionId: id })).map((r) => [
            normalizeQuestionNo(r.questionNo),
            r,
          ]),
        );
        // 按 mistake.id 升序预锁本答卷关联的既有教师错题，避免与批量错题编辑发生逆序死锁
        const prevResultIds = [...previous.values()].map((r) => r.id);
        if (prevResultIds.length > 0) {
          const existingMistakes = await listIn(tx, 'mistakes', 'questionResultId', prevResultIds, {
            ownerId: b.ownerId,
          });
          for (const mid of [...new Set(existingMistakes.map((m) => m.id))].sort()) {
            await tx.lock('mistakes', mid);
          }
        }
        for (const [orderIndex, row] of rows.entries()) {
          const key = normalizeQuestionNo(row.questionNo),
            q = map.get(key),
            old = previous.get(key);
          previous.delete(key);
          const recheckEntry = recheckByNormNo.get(key) ?? null;
          const liveStdSig = standardSignature(
            liveHasFormalPaper ? b.paperId : null,
            activeStdByNormNo.get(key) ?? null,
          );
          // 仅当落盘时仍为 smart、标准签名完全一致且满分一致才采纳复核结论
          const validRecheck =
            b.recheckMode === 'smart' &&
            recheckEntry &&
            recheckEntry.stdSig === liveStdSig &&
            Math.round(recheckEntry.recheck.maxScore * 100) === Math.round(row.maxScore * 100)
              ? recheckEntry.recheck
              : null;
          const nextStatus: QuestionResult['status'] =
            validRecheck && validRecheck.status === 'pending' ? 'needs_review' : row.status;
          // 无论复核结论是否因标准变更或中途抛错被舍弃，已实际发生的全部复核调用及其 extraCalls 均按 callId 去重记账
          let combinedMeta = row.aiMeta;
          const allRecheckMetas = recheckMetasByNormNo.get(key) ?? (recheckEntry?.recheck.aiMeta ? [recheckEntry.recheck.aiMeta] : []);
          if (allRecheckMetas.length > 0) {
            const seenExtraIds = new Set<string>([
              ...(combinedMeta?.callId ? [normalizeCallId(combinedMeta.callId)] : []),
              ...(combinedMeta?.extraCalls ?? []).map((ex) => normalizeCallId(ex.callId)),
            ]);
            const extraToAdd: NonNullable<NonNullable<QuestionResult['aiMeta']>['extraCalls']> = [];
            for (const rcMeta of allRecheckMetas) {
              const primaryCallId =
                (rcMeta.callId ? normalizeCallId(rcMeta.callId) : '') ||
                `recheck-${id}-${key}-${rcMeta.durationMs}-${rcMeta.inputTokens}-${rcMeta.outputTokens}`;
              if (!seenExtraIds.has(primaryCallId)) {
                seenExtraIds.add(primaryCallId);
                extraToAdd.push({
                  callId: primaryCallId,
                  durationMs: rcMeta.durationMs,
                  inputTokens: rcMeta.inputTokens,
                  ...(rcMeta.cachedInputTokens !== undefined
                    ? { cachedInputTokens: rcMeta.cachedInputTokens }
                    : {}),
                  outputTokens: rcMeta.outputTokens,
                  ...(rcMeta.costUsd !== undefined ? { costUsd: rcMeta.costUsd } : {}),
                });
              }
              for (const nested of rcMeta.extraCalls ?? []) {
                const nestedId = normalizeCallId(nested.callId);
                if (!nestedId || seenExtraIds.has(nestedId)) continue;
                seenExtraIds.add(nestedId);
                extraToAdd.push({ ...nested, callId: nestedId });
              }
            }
            if (extraToAdd.length > 0) {
              combinedMeta = combinedMeta
                ? {
                    ...combinedMeta,
                    extraCalls: [...(combinedMeta.extraCalls ?? []), ...extraToAdd],
                  }
                : {
                    ...allRecheckMetas[0],
                    model: sanitizeStoredError(allRecheckMetas[0].model).slice(0, 200),
                    callId: extraToAdd[0].callId,
                    extraCalls: extraToAdd.slice(1),
                  };
            }
          }
          const linkedItem = q ? await tx.get('paperItems', q.id) : undefined;
          const hasPositionWarning = Boolean(extractResultPositionWarning(row));
          const persistSlice = shouldPersistAnswerSlice(row.verdict, nextStatus, {
            hasPositionWarning,
          });
          const nextSliceKey = persistSlice ? (sliceKeyByNormNo.get(key) ?? null) : null;
          if (nextSliceKey) usedSliceKeys.add(nextSliceKey);
          if (old?.answerSliceKey && old.answerSliceKey !== nextSliceKey) {
            retiredSliceKeys.push(old.answerSliceKey);
          }
          const finalAiMeta =
            row.positionWarning && combinedMeta && !combinedMeta.positionWarning
              ? { ...combinedMeta, positionWarning: row.positionWarning.slice(0, 400) }
              : combinedMeta;
          const result = await tx.put('questionResults', {
            ...row,
            selectedOption: row.selectedOption ?? null,
            answerRegions: row.answerRegions ?? [],
            answerSliceKey: nextSliceKey,
            partResults: row.partResults ?? [],
            status: nextStatus,
            aiMeta: finalAiMeta ? sanitizeWorkflowAiMeta(finalAiMeta) : null,
            recheck: validRecheck,
            id: old?.id ?? randomUUID(),
            submissionId: id,
            paperQuestionId: q?.id ?? null,
            questionId: q?.questionId ?? null,
            paperItemId: linkedItem?.id ?? null,
            orderIndex,
            stepScoresOverridden: false,
            regradeOptions: null,
            updatedAt: nextUpdatedAt(old?.updatedAt),
          });
          const croppedKey = !liveHasFormalPaper ? (croppedByNormNo.get(key) ?? undefined) : undefined;
          const syncedMistake = await syncMistake(
            tx,
            b.ownerId,
            result,
            q,
            retiredFigureKeys,
            retiredCorrectionKeys,
            autoLocalEmbed,
            croppedKey,
          );
          if (croppedKey && syncedMistake?.figureImageKey === croppedKey) {
            usedCroppedKeys.add(croppedKey);
          }
        }
        for (const old of previous.values()) {
          if (old.answerSliceKey) retiredSliceKeys.push(old.answerSliceKey);
          await syncMistake(
            tx,
            b.ownerId,
            { ...old, verdict: 'correct' },
            undefined,
            retiredFigureKeys,
            retiredCorrectionKeys,
          );
          await tx.remove('questionResults', old.id);
        }
        const recomputed = await recompute(tx, {
          ...s,
          status: 'done',
          progressText: '批改完成',
          error: null,
          answerSheetWarning: !liveHasFormalPaper ? answerSheetNotice : null,
        });
        const linkedAs = (await tx.list('assignmentSubmissions', { submissionId: id }))[0];
        if (linkedAs) {
          const lockedAs = await tx.lock('assignmentSubmissions', linkedAs.id);
          if (lockedAs && lockedAs.state === 'grading') {
            await tx.put('assignmentSubmissions', {
              ...lockedAs,
              state: 'graded',
              updatedAt: now(),
            });
          }
        }
        return {
          ...recomputed,
          retiredFigureKeys,
          retiredCorrectionKeys,
          retiredSliceKeys,
          usedCroppedKeys,
          usedSliceKeys,
        };
      });
    } catch (e) {
      await Promise.allSettled([...writtenCroppedKeys, ...writtenSliceKeys].map((k) => storage.delete(k)));
      const failed = await update({ status: 'failed', progressText: '', error: message(e) });
      if (failed) throw e;
    }
    if (saved) {
      await this.subEvent(saved.submission);
      if (saved.oldExportKey) await this.deps.storage.delete(saved.oldExportKey);
      if (saved.oldExportDetailedKey) await this.deps.storage.delete(saved.oldExportDetailedKey);
      const unusedCropped = writtenCroppedKeys.filter((k) => !saved!.usedCroppedKeys.has(k));
      const unusedSlices = writtenSliceKeys.filter((k) => !saved!.usedSliceKeys.has(k));
      const deletableSlices = [...unusedSlices, ...saved.retiredSliceKeys];
      if (unusedCropped.length || deletableSlices.length) {
        await Promise.allSettled([...unusedCropped, ...deletableSlices].map((k) => storage.delete(k)));
      }
      await cleanupRetiredMistakeFigureKeys(db, storage, saved.retiredFigureKeys);
      await cleanupRetiredMistakeCorrectionKeys(storage, saved.retiredCorrectionKeys);
    } else if (writtenCroppedKeys.length || writtenSliceKeys.length) {
      await Promise.allSettled([...writtenCroppedKeys, ...writtenSliceKeys].map((k) => storage.delete(k)));
    }
  }
  private async regrade(job: Extract<Job, { type: 'regrade_question' }>) {
    const { id } = job;
    const { db, storage } = this.deps,
      row = await db.get('questionResults', id);
    if (row?.status !== 'regrading') return;
    const persistedOpts = row.regradeOptions ?? undefined;
    const jobRequestId = job.requestId ?? null;
    const activeRequestId = persistedOpts?.requestId ?? null;
    // 严格按 (job.requestId ?? null) === (row.regradeOptions?.requestId ?? null) 匹配轮次：
    // 无 requestId 的旧队列消息只能处理无 requestId 的旧记录，绝不能切入带 requestId 的新一轮重批
    if (jobRequestId !== activeRequestId) {
      return;
    }
    const s = await db.get('submissions', row.submissionId),
      b = s && (await db.get('batches', s.batchId));
    if (!s || !b) return;
    let saved:
      | {
          result: QuestionResult;
          updatedSiblings: QuestionResult[];
          oldExportKey: string | null;
          oldExportDetailedKey: string | null;
          retiredFigureKeys: string[];
          retiredCorrectionKeys: string[];
          retiredSliceKey: string | null;
          usedCroppedKey: string | null;
          usedSliceKey: string | null;
        }
      | undefined;
    let writtenCroppedKey: string | null = null;
    let writtenSliceKey: string | null = null;
    try {
      if (!(await canRegrade(db, b.paperId, [row]))) throw new Error(inconsistentStandard);
      // 页码定位与 AI 用量元数据分离：未定位漏题（pages=[] 或 0005 历史回填漏题占位行）走全卷滑窗扫描，其余已知定位走局部跨页重批
      const pageKnown = !isUnlocatedMissedResult(row);
      // 以数据库持久化的当前轮次参数为权威；仅在未持久化 regradeOptions 时兼容直接传参的单测调用
      const effectiveInstructions =
        persistedOpts !== undefined ? persistedOpts.instructions : job.instructions;
      const effectivePromptTemplateId =
        persistedOpts !== undefined ? persistedOpts.promptTemplateId : job.promptTemplateId;
      const effectiveCalibrationExamples = persistedOpts?.calibrationExamples;
      const anchorPages = pageKnown ? new Set([row.page, ...row.pages]) : null;
      let cumulativeBytes = 0;
      const loadPages = async (pageNums: number[], signal?: AbortSignal): Promise<PageImage[]> => {
        let windowBytes = 0;
        const loaded: PageImage[] = [];
        for (const n of pageNums) {
          signal?.throwIfAborted();
          const wantsFull = b.highRes || Boolean(anchorPages?.has(n));
          const preferFull =
            wantsFull &&
            windowBytes < REGRADE_WINDOW_FULL_BUDGET_BYTES &&
            cumulativeBytes < REGRADE_TOTAL_FULL_BUDGET_BYTES;
          let buf = await this.readSubmissionPageBuffer(
            s,
            n,
            12_000_000,
            signal,
            preferFull ? 'full' : 'preview',
          );
          if (
            preferFull &&
            (windowBytes + buf.length > REGRADE_WINDOW_FULL_BUDGET_BYTES ||
              cumulativeBytes + buf.length > REGRADE_TOTAL_FULL_BUDGET_BYTES)
          ) {
            try {
              const previewBuf = await this.readSubmissionPageBuffer(
                s,
                n,
                12_000_000,
                signal,
                'preview',
              );
              if (previewBuf.length < buf.length) buf = previewBuf;
            } catch (err) {
              if (!isMissingAssetError(err)) throw err;
            }
          }
          if (windowBytes + buf.length > REGRADE_WINDOW_HARD_MAX_BYTES) {
            throw new Error('单题重批单次加载原卷图片超出 20MB 安全上限，已转人工复核');
          }
          windowBytes += buf.length;
          cumulativeBytes += buf.length;
          loaded.push({ page: n, data: buf.toString('base64') });
        }
        return loaded;
      };
      let regradeAnswerSheetNotice: string | null = null;
      const graded = await regradeSingleQuestion(
        {
          ...(await this.gradingInput(s, b, [], {
            instructions: effectiveInstructions,
            promptTemplateId: effectivePromptTemplateId,
            highRes: true,
            referenceHighRes: b.highRes,
            calibrationExamples: effectiveCalibrationExamples,
          })),
          onAnswerSheetDetected: (notice) => {
            if (!regradeAnswerSheetNotice && notice.trim()) regradeAnswerSheetNotice = notice.trim();
          },
        },
        {
          questionNo: row.questionNo,
          page: row.page,
          pages: row.pages,
          pageKnown,
          pageCount: s.pageCount,
          expectedMaxScore: row.maxScore,
          loadPages,
        },
      );
      const preBoundPaper = b.paperId ? await db.get('papers', b.paperId) : undefined;
      const preHasFormalPaper = Boolean(b.paperId && !isAutoDraftPaper(preBoundPaper));
      if (!preHasFormalPaper && graded.verdict !== 'correct' && graded.figureBbox) {
        try {
          const targetPage = graded.figurePage ?? graded.page;
          const pageBuf = await this.readSubmissionPageBuffer(s, targetPage, 16_000_000, undefined, 'full');
          const cropped = await cropPageFigure(pageBuf, graded.figureBbox);
          if (cropped) {
            const figKey = `mistakes/cropped/${s.id}-${safeKeySegment(row.questionNo)}-${randomUUID()}.jpg`;
            writtenCroppedKey = figKey;
            await storage.put(figKey, cropped);
          }
        } catch {
          writtenCroppedKey = null;
        }
      }
      if (
        shouldPersistAnswerSlice(graded.verdict, graded.status, {
          hasPositionWarning: Boolean(extractResultPositionWarning(graded)),
        }) &&
        ((graded.answerRegions && graded.answerRegions.length > 0) || graded.anchorY !== null)
      ) {
        try {
          const sliceBuf = await cropAnswerRegionsSlice(
            async (targetPage) => {
              try {
                return await this.readSubmissionPageBuffer(s, targetPage, 16_000_000, undefined, 'full');
              } catch {
                return null;
              }
            },
            graded.answerRegions ?? [],
            { anchorY: graded.anchorY, page: graded.page },
          );
          if (sliceBuf && sliceBuf.length > 0) {
            const sliceKey = buildAnswerSliceKey(s.id, row.questionNo);
            writtenSliceKey = sliceKey;
            await storage.put(sliceKey, sliceBuf);
          }
        } catch {
          writtenSliceKey = null;
        }
      }
      let autoLocalEmbed = false;
      try {
        const target = await this.resolveEmbeddingTarget(b.ownerId);
        autoLocalEmbed = target.mode !== 'off' && !target.usesExternal;
      } catch {
        autoLocalEmbed = false;
      }
      saved = await db.transaction(async (tx) => {
        const batch = await tx.lock('batches', b.id);
        const livePaper = batch?.paperId ? await tx.get('papers', batch.paperId) : undefined;
        const sub = await tx.lock('submissions', s.id),
          live = await tx.lock('questionResults', id);
        if (
          !batch ||
          !sub ||
          live?.status !== 'regrading' ||
          (live.regradeOptions?.requestId ?? null) !== activeRequestId
        ) {
          return;
        }
        const liveHasFormalPaper = Boolean(batch.paperId && !isAutoDraftPaper(livePaper));
        const q = live.paperQuestionId
          ? await tx.get('paperQuestions', live.paperQuestionId)
          : batch.paperId
            ? questionMap(await tx.list('paperQuestions', { paperId: batch.paperId })).get(
                normalizeQuestionNo(live.questionNo),
              )
            : undefined;
        if (!(await canRegrade(tx, batch.paperId, [live]))) throw new Error(inconsistentStandard);
        const draftQ =
          !liveHasFormalPaper && batch.draftStandard?.status === 'ready'
            ? batch.draftStandard.questions.find(
                (item) => normalizeQuestionNo(item.no) === normalizeQuestionNo(live.questionNo),
              )
            : undefined;
        // 优先级：正式标准题 > 批次草稿标准 > 教师已保存的 live.maxScore
        const constraint =
          (liveHasFormalPaper ? q : undefined) ??
          (draftQ
            ? { no: live.questionNo, maxScore: draftQ.maxScore, rubric: draftQ.rubric }
            : { no: live.questionNo, maxScore: live.maxScore });
        const checked = checkStandard(graded, constraint);
        // 合并 aiMeta 前先剥离旧 live.aiMeta.positionWarning，防止重批未返回 aiMeta 时泄漏陈旧告警
        const cleanedLiveAiMeta =
          live.aiMeta && live.aiMeta.positionWarning !== undefined
            ? (() => {
                const { positionWarning: _pw, ...rest } = live.aiMeta;
                return rest;
              })()
            : live.aiMeta;
        const mergedAiMetaRaw = mergeAiMetaCalls(checked.aiMeta, cleanedLiveAiMeta);
        const stripRegionWarn = (reg: NonNullable<QuestionResult['answerRegions']>[number]) => {
          if (reg.warning === undefined) return reg;
          const { warning: _w, ...rest } = reg;
          return rest;
        };
        const applyWarningToRegions = (
          regs: NonNullable<QuestionResult['answerRegions']>,
          warning: string | undefined,
        ) =>
          warning
            ? regs.map((reg, idx) =>
                idx === 0 || reg.kind === 'work' ? { ...stripRegionWarn(reg), warning } : stripRegionWarn(reg),
              )
            : regs.map(stripRegionWarn);
        const applyWarningToMeta = (
          meta: QuestionResult['aiMeta'],
          warning: string | undefined,
        ): QuestionResult['aiMeta'] => {
          if (!meta) return null;
          if (warning) return sanitizeWorkflowAiMeta({ ...meta, positionWarning: warning });
          if (meta.positionWarning === undefined) return sanitizeWorkflowAiMeta(meta);
          const { positionWarning: _pw, ...rest } = meta;
          return sanitizeWorkflowAiMeta(rest);
        };

        // 基于整卷最新题目运行同页/跨页护栏，刷新本题及受解除/新增冲突影响的邻题定位告警（绝不改分）
        const cleanCheckedRegions = (checked.answerRegions ?? []).map(stripRegionWarn);
        const siblingResults = await tx.list('questionResults', { submissionId: sub.id });
        const auditInputs = siblingResults.map((rowItem) =>
          rowItem.id === live.id
            ? {
                questionNo: live.questionNo,
                page: checked.page,
                pages: checked.pages ?? [checked.page],
                anchorY: checked.anchorY,
                answerRegions: cleanCheckedRegions,
              }
            : {
                questionNo: rowItem.questionNo,
                page: rowItem.page,
                pages: rowItem.pages,
                anchorY: rowItem.anchorY,
                answerRegions: (rowItem.answerRegions ?? []).map(stripRegionWarn),
              },
        );
        const auditFindings = auditSubmissionAnswerRegions(auditInputs);
        const targetFindings = auditFindings.get(normalizeQuestionNo(live.questionNo));
        const nextPositionWarning = targetFindings?.length ? formatPositionWarning(targetFindings) : undefined;
        const finalRegions = applyWarningToRegions(cleanCheckedRegions, nextPositionWarning);
        const finalAiMeta = applyWarningToMeta(mergedAiMetaRaw, nextPositionWarning);
        const linkedItem = q ? await tx.get('paperItems', q.id) : undefined;
        const persistSlice = shouldPersistAnswerSlice(checked.verdict, checked.status, {
          hasPositionWarning: Boolean(nextPositionWarning) || Boolean(extractResultPositionWarning({ answerRegions: finalRegions })),
        });
        const nextSliceKey = persistSlice ? (writtenSliceKey ?? live.answerSliceKey ?? null) : null;
        const retiredSliceKey =
          live.answerSliceKey && live.answerSliceKey !== nextSliceKey ? live.answerSliceKey : null;
        const result = await tx.put('questionResults', {
          ...live,
          ...checked,
          selectedOption: checked.selectedOption ?? null,
          answerRegions: finalRegions,
          answerSliceKey: nextSliceKey,
          partResults: checked.partResults ?? [],
          aiMeta: finalAiMeta,
          questionNo: live.questionNo,
          paperQuestionId: q?.id ?? null,
          questionId: q?.questionId ?? live.questionId ?? null,
          paperItemId: linkedItem?.id ?? live.paperItemId ?? null,
          stepScoresOverridden: false,
          teacherOverridden: false,
          regradeOptions: null,
          recheck: null,
          updatedAt: nextUpdatedAt(live.updatedAt),
        });
        // 同步刷新同卷因本题重批而消除或新增定位冲突的邻题告警（按 ID 升序落盘，不改得分/判定）
        const updatedSiblings: QuestionResult[] = [];
        const sortedSiblings = siblingResults
          .filter((sib) => sib.id !== live.id)
          .sort((x, y) => x.id.localeCompare(y.id));
        for (const sib of sortedSiblings) {
          const sibFindings = auditFindings.get(normalizeQuestionNo(sib.questionNo));
          const nextSibWarning = sibFindings?.length ? formatPositionWarning(sibFindings) : undefined;
          const prevSibWarning =
            sib.aiMeta?.positionWarning?.trim() ||
            sib.answerRegions?.find((rg) => rg.warning?.trim())?.warning?.trim() ||
            undefined;
          if (nextSibWarning === prevSibWarning) continue;
          const lockedSib = await tx.lock('questionResults', sib.id);
          if (!lockedSib) continue;
          const updatedSib = await tx.put('questionResults', {
            ...lockedSib,
            answerRegions: applyWarningToRegions(lockedSib.answerRegions ?? [], nextSibWarning),
            aiMeta: applyWarningToMeta(lockedSib.aiMeta, nextSibWarning),
            updatedAt: nextUpdatedAt(lockedSib.updatedAt),
          });
          updatedSiblings.push(updatedSib);
        }
        const retiredFigureKeys: string[] = [];
        const retiredCorrectionKeys: string[] = [];
        const croppedKeyForMistake = !liveHasFormalPaper ? (writtenCroppedKey ?? undefined) : undefined;
        const syncedMistake = await syncMistake(
          tx,
          b.ownerId,
          result,
          q,
          retiredFigureKeys,
          retiredCorrectionKeys,
          autoLocalEmbed,
          croppedKeyForMistake,
        );
        const usedCroppedKey =
          croppedKeyForMistake && syncedMistake?.figureImageKey === croppedKeyForMistake
            ? croppedKeyForMistake
            : null;
        const nextAnswerSheetWarning = liveHasFormalPaper
          ? null
          : regradeAnswerSheetNotice ?? sub.answerSheetWarning;
        const { oldExportKey, oldExportDetailedKey } = await recompute(tx, {
          ...sub,
          answerSheetWarning: nextAnswerSheetWarning,
        });
        return {
          result,
          updatedSiblings,
          oldExportKey,
          oldExportDetailedKey,
          retiredFigureKeys,
          retiredCorrectionKeys,
          retiredSliceKey,
          usedCroppedKey,
          usedSliceKey: nextSliceKey === writtenSliceKey ? writtenSliceKey : null,
        };
      });
    } catch (e) {
      if (writtenCroppedKey) await storage.delete(writtenCroppedKey).catch(() => {});
      if (writtenSliceKey) await storage.delete(writtenSliceKey).catch(() => {});
      await this.failRegrade(id, activeRequestId, message(e));
      throw e;
    }
    if (saved) {
      await this.resultEvent(b.id, saved.result);
      for (const sib of saved.updatedSiblings) {
        await this.resultEvent(b.id, sib);
      }
      if (saved.oldExportKey) await storage.delete(saved.oldExportKey);
      if (saved.oldExportDetailedKey) await storage.delete(saved.oldExportDetailedKey);
      if (writtenCroppedKey && saved.usedCroppedKey !== writtenCroppedKey) {
        await storage.delete(writtenCroppedKey).catch(() => {});
      }
      if (writtenSliceKey && saved.usedSliceKey !== writtenSliceKey) {
        await storage.delete(writtenSliceKey).catch(() => {});
      }
      if (saved.retiredSliceKey) {
        await storage.delete(saved.retiredSliceKey).catch(() => {});
      }
      await cleanupRetiredMistakeFigureKeys(db, storage, saved.retiredFigureKeys);
      await cleanupRetiredMistakeCorrectionKeys(storage, saved.retiredCorrectionKeys);
    } else {
      if (writtenCroppedKey) await storage.delete(writtenCroppedKey).catch(() => {});
      if (writtenSliceKey) await storage.delete(writtenSliceKey).catch(() => {});
    }
  }
  async failRegrade(id: string, expectedRequestId: string | null = null, reason?: string) {
    const { db } = this.deps,
      r = await db.get('questionResults', id);
    if (!r) return;
    const safeReason = reason?.trim() ? sanitizeStoredError(reason.trim()) : '';
    const saved = await db.transaction(async (tx) => {
      const s = await tx.lock('submissions', r.submissionId),
        live = await tx.lock('questionResults', id);
      if (!s || live?.status !== 'regrading') return;
      if ((live.regradeOptions?.requestId ?? null) !== expectedRequestId) {
        return;
      }
      const nextComment = safeReason
        ? [live.comment, `重批失败：${safeReason}`].filter(Boolean).join('\n').slice(-6000)
        : live.comment;
      const result = await tx.put('questionResults', {
        ...live,
        status: 'needs_review',
        regradeOptions: null,
        comment: nextComment,
        updatedAt: nextUpdatedAt(live.updatedAt),
      });
      const { submission, oldExportKey, oldExportDetailedKey } = await recompute(tx, s);
      return { batchId: s.batchId, result, submission, oldExportKey, oldExportDetailedKey };
    });
    if (saved) {
      await this.resultEvent(saved.batchId, saved.result);
      await this.subEvent(saved.submission);
      if (saved.oldExportKey) await this.deps.storage.delete(saved.oldExportKey);
      if (saved.oldExportDetailedKey) await this.deps.storage.delete(saved.oldExportDetailedKey);
    }
  }
  private async extract(id: string) {
    const { db, storage } = this.deps;
    const claimed = await db.transaction(async (tx) => {
      const live = await tx.lock('papers', id);
      if (!live || !['queued', 'extracting'].includes(live.status)) return;
      return tx.put('papers', {
        ...live,
        status: 'extracting',
        progressText: '正在渲染原卷',
        error: null,
        updatedAt: nextUpdatedAt(live.updatedAt),
      });
    });
    if (!claimed) return;
    await this.paperEvent(claimed);
    const p = claimed;
    const writtenFigureKeys: string[] = [];
    try {
      const visualSources = p.sourceFiles.filter(
        (f): f is Submission['sourceFiles'][number] => f.mime !== DOCX_MIME,
      );
      if (!visualSources.length) {
        throw new Error('该试卷由 Word (.docx) 直接导入，无需视觉重提');
      }
      const visualAnswers = p.answerFiles.filter(
        (f): f is Submission['sourceFiles'][number] => f.mime !== DOCX_MIME,
      );
      const { pages, pageMetas } = await this.renderWithMeta(
        visualSources,
        { type: 'paper', id },
        'full',
      );
      if (pageMetas.length > 0) {
        await db.transaction(async (tx) => {
          const livePaper = await tx.lock('papers', id);
          if (!livePaper || livePaper.status !== 'extracting') return;
          await upsertDocumentPages(tx, {
            ownerType: 'paper',
            ownerId: id,
            pageSetId: id,
            pages: pageMetas,
            at: nextUpdatedAt(livePaper.updatedAt),
          });
        });
      }
      const stillExtracting = await this.paperState(
        id,
        {
          pageCount: pages.length,
          progressText: `原卷渲染完成（共 ${pages.length} 页），准备 AI 提取`,
        },
        'extracting',
      );
      if (!stillExtracting) return;
      const promptBody = await this.resolvePromptBody(p.ownerId, 'extract_paper', p.promptTemplateId);
      const paperPageCache = new Map<number, Buffer | null>();
      const readPaperPageBuf = async (pageNum: number): Promise<Buffer | null> => {
        if (paperPageCache.has(pageNum)) return paperPageCache.get(pageNum) ?? null;
        let buf: Buffer | null = null;
        for (const res of ['full', 'preview'] as const) {
          try {
            const candidate = await storage.get(pageKey('paper', id, pageNum, res), 16_000_000);
            if (candidate && candidate.length > 0) {
              buf = candidate;
              break;
            }
          } catch {
            // fallback to preview
          }
        }
        paperPageCache.set(pageNum, buf);
        return buf;
      };
      const rows = await extractPaper({
        ask: this.client(await this.model(p.ownerId, null, 'paper')),
        pages,
        references: await this.renderPaperAnswers(visualAnswers),
        promptBody,
        renderDiagram: (spec, sig) => this.deps.py.renderDiagram(spec, sig),
        cropReferenceImage: async (pageNum, box, sig) => {
          sig?.throwIfAborted();
          const pageBuf = await readPaperPageBuf(pageNum);
          if (!pageBuf) return null;
          const cropped = await cropPageFigure(pageBuf, box, { cleanBackground: false });
          if (!cropped || cropped.length === 0) return null;
          return {
            page: pageNum,
            data: cropped.toString('base64'),
            mimeType: 'image/jpeg',
            label: '原题局部配图参考',
          };
        },
        onMeta: (m) => {
          this.deps.onAiUsage?.(p.ownerId, sanitizeWorkflowAiMeta(m), 'extract_paper');
        },
        progress: async (progressText) => {
          await this.paperState(id, { progressText }, 'extracting');
        },
      });
      // 高清原图裁剪默认保底：
      // 1) 为每题预规划 slotId / poolQuestionId，使单选项图 key 天然挂在 questions/{qid}/figures/ 下，删卷后题库仍可读；
      // 2) 按提取返回的 figureBbox 裁切题干图，按 optionFigures 逐选项裁切并走 py-tools mode="option" 净化；
      // 3) 兼容兜底：若模型仍将 4 个横向独立图标打包为 in_stem_figure，且 py-tools 确认 4 列净空可拆，则自动拆为 4 张独立选项图。
      const preExistingByNo = questionMap(await db.list('paperQuestions', { paperId: id }));
      const plannedIdsByNormNo = new Map<string, { slotId: string; poolQuestionId: string }>();
      for (const row of rows) {
        const key = normalizeQuestionNo(row.no);
        const prev = preExistingByNo.get(key);
        const slotId = prev?.id ?? randomUUID();
        let poolQuestionId: string;
        if (prev?.questionId) {
          const prevPool = await db.get('questions', prev.questionId);
          poolQuestionId = prevPool && prevPool.usageCount <= 1 ? prevPool.id : randomUUID();
        } else {
          poolQuestionId = (await db.get('questions', slotId)) ? randomUUID() : slotId;
        }
        plannedIdsByNormNo.set(key, { slotId, poolQuestionId });
      }

      const GRAPHIC_CHOICE_STRIP_STEM_RE =
        /(?:四[款个幅张组]|下列(?:四[款个幅张组])?).*(?:图标|图形|图案)|(?:中心对称|轴对称).*(?:图形|图案|图标)/u;

      const croppedByNormNo = new Map<string, string>();
      const optionCroppedByNormNo = new Map<string, Map<string, string>>();
      const partCroppedByNormNo = new Map<string, Map<string, string>>();
      const autoSplitLayoutByNormNo = new Map<string, 'inline-4'>();

      for (const row of rows) {
        const key = normalizeQuestionNo(row.no);
        const planned = plannedIdsByNormNo.get(key)!;
        let croppedStemBuf: Buffer | null = null;

        if (row.figureBbox) {
          const pageNum = row.figurePage ?? row.stemPage ?? 1;
          const pageBuf = await readPaperPageBuf(pageNum);
          if (pageBuf) {
            const cropped = await cropPageFigure(pageBuf, row.figureBbox);
            if (cropped) {
              let finalBuf = cropped;
              if (row.figureKind === 'illustration') {
                try {
                  const cleaned = await this.deps.py.cleanIllustrationCrop(cropped);
                  if (cleaned.data) {
                    const decoded = Buffer.from(cleaned.data, 'base64');
                    if (decoded.length > 0) finalBuf = decoded;
                  }
                } catch {
                  // py-tools 不可达时平滑降级使用本地 cropPageFigure 结果，绝不中断提取
                }
              }
              croppedStemBuf = finalBuf;
              const figKey = `papers/${id}/figures/${safeKeySegment(row.no)}-${randomUUID()}.jpg`;
              writtenFigureKeys.push(figKey);
              await storage.put(figKey, finalBuf);
              croppedByNormNo.set(key, figKey);
            }
          }
        }

        // 复合题小问独立配图裁剪
        const partFigMap = new Map<string, string>();
        for (const partMeta of row.partFigures ?? []) {
          if (!partMeta.figureBbox) continue;
          const pageNum = partMeta.figurePage ?? row.figurePage ?? row.stemPage ?? 1;
          const pageBuf = await readPaperPageBuf(pageNum);
          if (!pageBuf) continue;
          const cropped = await cropPageFigure(pageBuf, partMeta.figureBbox);
          if (!cropped || cropped.length === 0) continue;
          let finalBuf = cropped;
          if (partMeta.figureKind === 'illustration') {
            try {
              const cleaned = await this.deps.py.cleanIllustrationCrop(cropped);
              if (cleaned.data) {
                const decoded = Buffer.from(cleaned.data, 'base64');
                if (decoded.length > 0) finalBuf = decoded;
              }
            } catch {
              // 平滑降级保留本地裁图
            }
          }
          const partKey = partMeta.partId ?? normalizeQuestionNo(partMeta.partNo);
          const partFigKey = `questions/${planned.poolQuestionId}/figures/part-${safeKeySegment(partMeta.partNo)}-${randomUUID()}.jpg`;
          writtenFigureKeys.push(partFigKey);
          await storage.put(partFigKey, finalBuf);
          partFigMap.set(partKey, partFigKey);
        }
        if (partFigMap.size > 0) {
          partCroppedByNormNo.set(key, partFigMap);
        }

        // 逐选项独立裁图（含复合题小问 parts[].structuredOptions）
        const optMap = new Map<string, string>();
        for (const optMeta of row.optionFigures ?? []) {
          if (!optMeta.figureBbox) continue;
          const pageNum = optMeta.figurePage ?? row.figurePage ?? row.stemPage ?? 1;
          const pageBuf = await readPaperPageBuf(pageNum);
          if (!pageBuf) continue;
          const cropped = await cropPageFigure(pageBuf, optMeta.figureBbox);
          if (!cropped || cropped.length === 0) continue;
          let finalBuf = cropped;
          try {
            const cleaned = await this.deps.py.cleanIllustrationCrop(cropped, { mode: 'option' });
            if (cleaned.data) {
              const decoded = Buffer.from(cleaned.data, 'base64');
              if (decoded.length > 0) finalBuf = decoded;
            }
          } catch {
            // py-tools 不可达时平滑降级使用本地 cropPageFigure 结果
          }
          const normOptKey = optMeta.optionKey.trim().toUpperCase();
          const mapKey = `${optMeta.partId ?? (optMeta.partNo ? normalizeQuestionNo(optMeta.partNo) : '')}::${normOptKey}`;
          const optFigKey = `questions/${planned.poolQuestionId}/figures/opt-${safeKeySegment(normOptKey)}-${randomUUID()}.jpg`;
          writtenFigureKeys.push(optFigKey);
          await storage.put(optFigKey, finalBuf);
          optMap.set(mapKey, optFigKey);
        }

        // 兼容兜底：若模型仍把 4 个横向独立图标打包为 in_stem_figure 且无矢量图，尝试净空拆分为 4 张独立选项图
        if (
          optMap.size === 0 &&
          row.kind === 'choice' &&
          row.optionLayout === 'in_stem_figure' &&
          !row.figureSvg &&
          !row.diagramSpec &&
          croppedStemBuf &&
          GRAPHIC_CHOICE_STRIP_STEM_RE.test(row.stemLatex)
        ) {
          const optionKeys =
            row.structuredOptions.length >= 2 && row.structuredOptions.length <= 6
              ? row.structuredOptions.map((o) => o.key.trim().toUpperCase())
              : ['A', 'B', 'C', 'D'];
          try {
            const splitRes = await this.deps.py.splitOptionStrip(croppedStemBuf, {
              expectedCount: optionKeys.length,
            });
            if (splitRes.splittable && splitRes.items.length === optionKeys.length) {
              // 原子校验：先完整解码全部切片并确认无空切片，再统一写入存储，避免半拆双图重复或孤儿写入
              const decodedSlices = splitRes.items.map((item) => Buffer.from(item.data, 'base64'));
              if (
                decodedSlices.length === optionKeys.length &&
                decodedSlices.every((sliceBuf) => sliceBuf.length > 0)
              ) {
                for (let idx = 0; idx < optionKeys.length; idx++) {
                  const optKey = optionKeys[idx];
                  const optFigKey = `questions/${planned.poolQuestionId}/figures/opt-${safeKeySegment(optKey)}-${randomUUID()}.jpg`;
                  writtenFigureKeys.push(optFigKey);
                  await storage.put(optFigKey, decodedSlices[idx]);
                  optMap.set(`::${optKey}`, optFigKey);
                }
                croppedByNormNo.delete(key);
                autoSplitLayoutByNormNo.set(key, 'inline-4');
              }
            }
          } catch {
            // 拆分失败或 py-tools 不可达时静默保留原整图，由教师在校题页手动重框
          }
        }

        if (optMap.size > 0) {
          optionCroppedByNormNo.set(key, optMap);
        }
      }
      await this.paperState(id, { progressText: '正在整理题单并生成整卷 LaTeX' }, 'extracting');
      const retiredFigureKeys: string[] = [];
      const usedFigureKeys = new Set<string>();
      const rehomeQueue: Array<{
        slotId: string;
        questionId: string;
        fromPrefix: string;
        toPrefix: string;
      }> = [];
      const saved = await db.transaction(async (tx) => {
        const live = await tx.lock('papers', id);
        if (live?.status !== 'extracting') return;
        const stamp = nextUpdatedAt(live.updatedAt);
        const docPagesByIndex =
          pageMetas.length > 0
            ? await upsertDocumentPages(tx, {
                ownerType: 'paper',
                ownerId: id,
                pageSetId: id,
                pages: pageMetas,
                at: stamp,
              })
            : new Map(
                (await tx.list('documentPages', { ownerType: 'paper', ownerId: id, pageSetId: id })).map(
                  (dp) => [dp.pageIndex, dp],
                ),
              );
        const old = questionMap(await tx.list('paperQuestions', { paperId: id }));
        const oldItems = new Map(
          (await tx.list('paperItems', { paperId: id })).map((item) => [item.id, item]),
        );
        // Pre-lock all referenced pool questions in ascending ID order after paper lock to enforce global lock hierarchy.
        const preLockQids = [
          ...new Set([
            ...[...old.values()].map((q) => q.questionId).filter((qid): qid is string => Boolean(qid)),
            ...[...oldItems.values()].map((it) => it.questionId),
          ]),
        ].sort();
        for (const qid of preLockQids) {
          await tx.lock('questions', qid);
        }
        const keptSlotIds = new Set<string>();
        const savedPaperQuestions: PaperQuestion[] = [];
        const usageDecrements = new Map<string, number>();
        const recordUsageDecrement = (qid: string | null | undefined) => {
          if (!qid) return;
          usageDecrements.set(qid, (usageDecrements.get(qid) ?? 0) + 1);
        };
        const poolStatus = live.sourceKind === 'draft' ? ('candidate' as const) : ('verified' as const);

        for (const [orderIndex, row] of rows.entries()) {
          const {
            stemPage,
            figureBbox,
            figurePage,
            rawReportedFigurePage,
            figureVerificationStatus,
            figureVerificationNote,
            optionFigures,
            partFigures,
            ...cleanRow
          } = row;
          const key = normalizeQuestionNo(cleanRow.no),
            prev = old.get(key);
          old.delete(key);
          const planned = plannedIdsByNormNo.get(key);
          const nextFigureImageKey = croppedByNormNo.get(key) ?? null;
          if (nextFigureImageKey) usedFigureKeys.add(nextFigureImageKey);

          const optCropped = optionCroppedByNormNo.get(key);
          const partCropped = partCroppedByNormNo.get(key);
          const baseStructuredOptions = [...cleanRow.structuredOptions];
          if (autoSplitLayoutByNormNo.has(key) && optCropped && optCropped.size > 0) {
            const existingKeys = new Set(baseStructuredOptions.map((o) => o.key.trim().toUpperCase()));
            for (const mapKey of optCropped.keys()) {
              if (!mapKey.startsWith('::')) continue;
              const optKey = mapKey.slice(2).trim().toUpperCase();
              if (!optKey || existingKeys.has(optKey)) continue;
              baseStructuredOptions.push({
                key: optKey,
                contentLatex: '',
                figureSvg: null,
                figureImageKey: null,
              });
              existingKeys.add(optKey);
            }
          }
          const nextStructuredOptions = baseStructuredOptions.map((opt) => {
            const normOptKey = opt.key.trim().toUpperCase();
            const croppedOptKey = optCropped?.get(`::${normOptKey}`) ?? null;
            const resolvedOptKey = croppedOptKey ?? opt.figureImageKey ?? null;
            if (resolvedOptKey) usedFigureKeys.add(resolvedOptKey);
            return {
              ...opt,
              figureImageKey: resolvedOptKey,
            };
          });
          const nextParts = (cleanRow.parts ?? []).map((part) => {
            const croppedPartKey =
              partCropped?.get(part.id) ?? partCropped?.get(normalizeQuestionNo(part.partNo)) ?? null;
            const resolvedPartFigKey = croppedPartKey ?? part.figureImageKey ?? null;
            if (resolvedPartFigKey) usedFigureKeys.add(resolvedPartFigKey);
            return {
              ...part,
              figureImageKey: resolvedPartFigKey,
              structuredOptions: part.structuredOptions.map((opt) => {
                const normOptKey = opt.key.trim().toUpperCase();
                const croppedOptKey =
                  optCropped?.get(`${part.id}::${normOptKey}`) ??
                  optCropped?.get(`${normalizeQuestionNo(part.partNo)}::${normOptKey}`) ??
                  null;
                const resolvedOptKey = croppedOptKey ?? opt.figureImageKey ?? null;
                if (resolvedOptKey) usedFigureKeys.add(resolvedOptKey);
                return {
                  ...opt,
                  figureImageKey: resolvedOptKey,
                };
              }),
            };
          });
          for (const prevKey of collectQuestionFigureKeys(prev)) {
            if (!usedFigureKeys.has(prevKey)) {
              retiredFigureKeys.push(prevKey);
            }
          }
          const slotId = prev?.id ?? planned?.slotId ?? randomUUID();
          keptSlotIds.add(slotId);
          const prevItem = oldItems.get(slotId);
          const prevQuestionId = prevItem?.questionId ?? prev?.questionId ?? null;
          const hasFigure = Boolean(nextFigureImageKey || cleanRow.figureSvg || cleanRow.figureTikz);
          const normChoice = normalizeChoiceOptions({
            kind: cleanRow.kind,
            stemLatex: cleanRow.stemLatex,
            optionsJson: cleanRow.optionsJson,
            structuredOptions: nextStructuredOptions,
            optionLayout: autoSplitLayoutByNormNo.get(key) ?? cleanRow.optionLayout,
            hasFigure,
          });
          const contentFingerprint = computeQuestionFingerprint({
            kind: cleanRow.kind,
            stemLatex: normChoice.stemLatex,
            structuredOptions: normChoice.structuredOptions,
            optionsJson: normChoice.optionsJson,
            parts: nextParts,
          });
          const nextEmbedding = prev?.normalizedText === cleanRow.normalizedText ? prev.embedding : null;
          const nextEmbeddingSpace =
            prev?.normalizedText === cleanRow.normalizedText ? prev.embeddingSpace : '';
          const resolvedFigureMode =
            cleanRow.figureMode === 'svg' && cleanRow.figureSvg
              ? 'svg'
              : (prev?.figureMode ?? 'auto');

          let resolvedQuestionId: string;
          if (prevQuestionId) {
            const livePoolQ = await tx.lock('questions', prevQuestionId);
            if (livePoolQ && livePoolQ.usageCount <= 1) {
              for (const prevPoolKey of collectQuestionFigureKeys(livePoolQ)) {
                if (!usedFigureKeys.has(prevPoolKey)) {
                  retiredFigureKeys.push(prevPoolKey);
                }
              }
              await tx.put('questions', {
                ...livePoolQ,
                subject: live.subject,
                kind: cleanRow.kind,
                defaultMaxScore: cleanRow.maxScore,
                stemLatex: normChoice.stemLatex,
                optionsJson: normChoice.optionsJson,
                structuredOptions: normChoice.structuredOptions,
                optionLayout: normChoice.optionLayout,
                parts: nextParts,
                answerLatex: cleanRow.answerLatex,
                analysisLatex: cleanRow.analysisLatex,
                answerSource: cleanRow.answerSource ?? livePoolQ.answerSource,
                figureKind: cleanRow.figureKind ?? livePoolQ.figureKind,
                diagramSpec: cleanRow.diagramSpec ?? null,
                figureSvg: cleanRow.figureSvg,
                figureTikz: cleanRow.figureTikz,
                figureCaption: cleanRow.figureCaption,
                figureImageKey: nextFigureImageKey,
                figureMode:
                  cleanRow.figureMode === 'svg' && cleanRow.figureSvg
                    ? 'svg'
                    : (prev?.figureMode ?? livePoolQ.figureMode),
                knowledgePoints: cleanRow.knowledgePoints,
                rubric: cleanRow.rubric,
                contentFingerprint,
                normalizedText: cleanRow.normalizedText,
                embedding: nextEmbedding,
                embeddingSpace: nextEmbeddingSpace,
                updatedAt: stamp,
              });
              resolvedQuestionId = livePoolQ.id;
            } else {
              if (livePoolQ) recordUsageDecrement(livePoolQ.id);
              const freshQid =
                planned?.poolQuestionId && !(await tx.get('questions', planned.poolQuestionId))
                  ? planned.poolQuestionId
                  : randomUUID();
              const createdPoolQ = await tx.put('questions', {
                id: freshQid,
                ownerId: p.ownerId,
                poolStatus,
                subject: live.subject,
                kind: cleanRow.kind,
                defaultMaxScore: cleanRow.maxScore,
                stemLatex: normChoice.stemLatex,
                optionsJson: normChoice.optionsJson,
                structuredOptions: normChoice.structuredOptions,
                optionLayout: normChoice.optionLayout,
                parts: nextParts,
                answerLatex: cleanRow.answerLatex,
                analysisLatex: cleanRow.analysisLatex,
                answerSource: cleanRow.answerSource ?? 'none',
                figureKind: cleanRow.figureKind ?? 'none',
                diagramSpec: cleanRow.diagramSpec ?? null,
                figureSvg: cleanRow.figureSvg,
                figureTikz: cleanRow.figureTikz,
                figureCaption: cleanRow.figureCaption,
                figureImageKey: nextFigureImageKey,
                figureMode: resolvedFigureMode,
                knowledgePoints: cleanRow.knowledgePoints,
                rubric: cleanRow.rubric,
                contentFingerprint,
                variantOfId: null,
                usageCount: 1,
                normalizedText: cleanRow.normalizedText,
                embedding: nextEmbedding,
                embeddingSpace: nextEmbeddingSpace,
                createdAt: stamp,
                updatedAt: stamp,
              });
              resolvedQuestionId = createdPoolQ.id;
            }
          } else {
            const candidateQid =
              planned?.poolQuestionId && !(await tx.get('questions', planned.poolQuestionId))
                ? planned.poolQuestionId
                : (await tx.get('questions', slotId))
                  ? randomUUID()
                  : slotId;
            const createdPoolQ = await tx.put('questions', {
              id: candidateQid,
              ownerId: p.ownerId,
              poolStatus,
              subject: live.subject,
              kind: cleanRow.kind,
              defaultMaxScore: cleanRow.maxScore,
              stemLatex: normChoice.stemLatex,
              optionsJson: normChoice.optionsJson,
              structuredOptions: normChoice.structuredOptions,
              optionLayout: normChoice.optionLayout,
              parts: nextParts,
              answerLatex: cleanRow.answerLatex,
              analysisLatex: cleanRow.analysisLatex,
              answerSource: cleanRow.answerSource ?? 'none',
              figureKind: cleanRow.figureKind ?? 'none',
              diagramSpec: cleanRow.diagramSpec ?? null,
              figureSvg: cleanRow.figureSvg,
              figureTikz: cleanRow.figureTikz,
              figureCaption: cleanRow.figureCaption,
              figureImageKey: nextFigureImageKey,
              figureMode: resolvedFigureMode,
              knowledgePoints: cleanRow.knowledgePoints,
              rubric: cleanRow.rubric,
              contentFingerprint,
              variantOfId: null,
              usageCount: 1,
              normalizedText: cleanRow.normalizedText,
              embedding: nextEmbedding,
              embeddingSpace: nextEmbeddingSpace,
              createdAt: prev?.createdAt ?? stamp,
              updatedAt: stamp,
            });
            resolvedQuestionId = createdPoolQ.id;
          }

          await tx.put('paperItems', {
            id: slotId,
            paperId: id,
            questionId: resolvedQuestionId,
            ownerId: p.ownerId,
            orderIndex,
            no: cleanRow.no,
            maxScore: cleanRow.maxScore,
            partScoresOverride: null,
            rubricOverride: null,
            createdAt: prevItem?.createdAt ?? prev?.createdAt ?? stamp,
            updatedAt: stamp,
          });
          const rehomeCandidateKeys = [
            ...(optCropped ? optCropped.values() : []),
            ...(partCropped ? partCropped.values() : []),
          ];
          if (
            planned?.poolQuestionId &&
            resolvedQuestionId !== planned.poolQuestionId &&
            rehomeCandidateKeys.length > 0
          ) {
            const fromPrefix = `questions/${planned.poolQuestionId}/figures/`;
            const toPrefix = `questions/${resolvedQuestionId}/figures/`;
            if (rehomeCandidateKeys.some((k) => k.startsWith(fromPrefix))) {
              rehomeQueue.push({
                slotId,
                questionId: resolvedQuestionId,
                fromPrefix,
                toPrefix,
              });
            }
          }
          const savedPq = await tx.put('paperQuestions', {
            ...cleanRow,
            id: slotId,
            paperId: id,
            questionId: resolvedQuestionId,
            ownerId: p.ownerId,
            orderIndex,
            stemLatex: normChoice.stemLatex,
            optionsJson: normChoice.optionsJson,
            structuredOptions: normChoice.structuredOptions,
            optionLayout: normChoice.optionLayout,
            parts: nextParts,
            figureImageKey: nextFigureImageKey,
            figureMode: resolvedFigureMode,
            embedding: nextEmbedding,
            embeddingSpace: nextEmbeddingSpace,
            createdAt: prev?.createdAt ?? stamp,
            updatedAt: stamp,
          });
          savedPaperQuestions.push(savedPq);

          // 持久化题干/选项/小问空间溯源至 spatial_regions（按本卷槽位 slotId 隔离，避免跨卷共享母题覆盖与级联误删）
          const spatialSpecs: SpatialRegionSpec[] = [];
          if (figureBbox) {
            const pageNum = figurePage ?? stemPage ?? 1;
            const docPage = docPagesByIndex.get(pageNum);
            if (docPage) {
              if (autoSplitLayoutByNormNo.has(key) && optCropped && optCropped.size > 0) {
                for (const opt of normChoice.structuredOptions) {
                  const normOptKey = opt.key.trim().toUpperCase();
                  const splitCropKey = optCropped.get(`::${normOptKey}`) ?? opt.figureImageKey ?? null;
                  if (!splitCropKey) continue;
                  spatialSpecs.push({
                    documentPageId: docPage.id,
                    targetType: 'option_figure',
                    targetId: slotId,
                    subKey: normOptKey,
                    bboxNorm: figureBbox,
                    rawReportedPage: rawReportedFigurePage ?? pageNum,
                    cropImageKey: splitCropKey,
                    cropMode: 'option',
                    origin: 'auto_split',
                    verificationStatus: figureVerificationStatus ?? 'unverified',
                    verificationNote: figureVerificationNote ?? '',
                  });
                }
              } else {
                spatialSpecs.push({
                  documentPageId: docPage.id,
                  targetType: 'question_stem_figure',
                  targetId: slotId,
                  subKey: '',
                  bboxNorm: figureBbox,
                  rawReportedPage: rawReportedFigurePage ?? pageNum,
                  cropImageKey: nextFigureImageKey,
                  cropMode: 'default',
                  origin: 'ai',
                  verificationStatus: figureVerificationStatus ?? 'unverified',
                  verificationNote: figureVerificationNote ?? '',
                  diagramIrVersion: cleanRow.diagramSpec ? 'ir-v1' : null,
                });
              }
            }
          }
          for (const optMeta of optionFigures ?? []) {
            if (!optMeta.figureBbox) continue;
            const pageNum = optMeta.figurePage ?? figurePage ?? stemPage ?? 1;
            const docPage = docPagesByIndex.get(pageNum);
            if (!docPage) continue;
            const normOptKey = optMeta.optionKey.trim().toUpperCase();
            const matchedPart =
              optMeta.partId || optMeta.partNo
                ? nextParts.find(
                    (pt) =>
                      (optMeta.partId && pt.id === optMeta.partId) ||
                      (optMeta.partNo &&
                        normalizeQuestionNo(pt.partNo) === normalizeQuestionNo(optMeta.partNo)),
                  )
                : undefined;
            const mapKey = `${matchedPart?.id ?? (optMeta.partNo ? normalizeQuestionNo(optMeta.partNo) : '')}::${normOptKey}`;
            const cropKey = optCropped?.get(mapKey) ?? null;
            spatialSpecs.push({
              documentPageId: docPage.id,
              targetType: matchedPart ? 'part_option_figure' : 'option_figure',
              targetId: slotId,
              subKey: matchedPart ? `${matchedPart.id}:${normOptKey}` : normOptKey,
              bboxNorm: optMeta.figureBbox,
              rawReportedPage: optMeta.rawReportedPage ?? pageNum,
              cropImageKey: cropKey,
              cropMode: 'option',
              origin: 'ai',
              verificationStatus: optMeta.verificationStatus ?? 'unverified',
              verificationNote: optMeta.verificationNote ?? '',
            });
          }
          for (const partMeta of partFigures ?? []) {
            if (!partMeta.figureBbox) continue;
            const pageNum = partMeta.figurePage ?? figurePage ?? stemPage ?? 1;
            const docPage = docPagesByIndex.get(pageNum);
            if (!docPage) continue;
            const matchedPart = nextParts.find(
              (pt) =>
                (partMeta.partId && pt.id === partMeta.partId) ||
                normalizeQuestionNo(pt.partNo) === normalizeQuestionNo(partMeta.partNo),
            );
            const subKey = matchedPart?.id ?? normalizeQuestionNo(partMeta.partNo);
            const cropKey =
              partCropped?.get(subKey) ??
              partCropped?.get(normalizeQuestionNo(partMeta.partNo)) ??
              matchedPart?.figureImageKey ??
              null;
            spatialSpecs.push({
              documentPageId: docPage.id,
              targetType: 'part_figure',
              targetId: slotId,
              subKey,
              bboxNorm: partMeta.figureBbox,
              rawReportedPage: partMeta.rawReportedPage ?? pageNum,
              cropImageKey: cropKey,
              cropMode: 'default',
              origin: 'ai',
              verificationStatus: partMeta.verificationStatus ?? 'unverified',
              verificationNote: partMeta.verificationNote ?? '',
            });
          }
          if (docPagesByIndex.size > 0) {
            await replaceQuestionSpatialRegions(tx, slotId, spatialSpecs, stamp);
            if (resolvedQuestionId !== slotId) {
              await deleteSpatialRegionsForTargets(tx, [resolvedQuestionId], { paperId: id });
            }
          }
        }
        const droppedSpatialTargets: string[] = [];
        for (const q of old.values()) {
          retiredFigureKeys.push(...collectQuestionFigureKeys(q));
          droppedSpatialTargets.push(q.id);
          if (q.questionId) droppedSpatialTargets.push(q.questionId);
          const removedItem = oldItems.get(q.id);
          if (removedItem) {
            recordUsageDecrement(removedItem.questionId);
            await tx.remove('paperItems', removedItem.id);
            oldItems.delete(removedItem.id);
          } else {
            recordUsageDecrement(q.questionId);
          }
          await tx.remove('paperQuestions', q.id);
        }
        if (droppedSpatialTargets.length > 0) {
          await deleteSpatialRegionsForTargets(tx, droppedSpatialTargets, { paperId: id });
        }
        // Remove any orphaned paper_items left on this paper that are no longer in keptSlotIds
        for (const item of oldItems.values()) {
          if (keptSlotIds.has(item.id)) continue;
          recordUsageDecrement(item.questionId);
          await tx.remove('paperItems', item.id);
        }
        for (const qid of [...usageDecrements.keys()].sort()) {
          const liveQ = await tx.lock('questions', qid);
          if (!liveQ) continue;
          const dec = usageDecrements.get(qid) ?? 0;
          const nextCount = Math.max(0, liveQ.usageCount - dec);
          if (nextCount !== liveQ.usageCount) {
            await tx.put('questions', { ...liveQ, usageCount: nextCount, updatedAt: stamp });
          }
        }
        return tx.put('papers', {
          ...live,
          status: 'done',
          progressText: '提取完成',
          fullLatex: paperTex(live.title, savedPaperQuestions),
          updatedAt: stamp,
        });
      });
      if (saved && rehomeQueue.length > 0) {
        // 并发 usageCount 升级导致新建母题 Q2 而非复用预规划 Q1 时，将选项图规范迁移至 questions/{Q2}/figures/ 并清理旧临时对象
        const rehomeCopies: Array<{
          slotId: string;
          questionId: string;
          keyMap: Map<string, string>;
        }> = [];
        const createdRehomeKeys: string[] = [];
        try {
          for (const item of rehomeQueue) {
            const poolQ = await db.get('questions', item.questionId);
            if (!poolQ) continue;
            const matchingKeys = collectQuestionFigureKeys(poolQ).filter((k) =>
              k.startsWith(item.fromPrefix),
            );
            if (matchingKeys.length === 0) continue;
            const keyMap = new Map<string, string>();
            for (const oldKey of matchingKeys) {
              const buf = await storage.get(oldKey).catch(() => undefined);
              if (!buf) continue;
              const newKey = `${item.toPrefix}${oldKey.slice(item.fromPrefix.length)}`;
              await storage.put(newKey, buf);
              createdRehomeKeys.push(newKey);
              keyMap.set(oldKey, newKey);
            }
            if (keyMap.size > 0) {
              rehomeCopies.push({ slotId: item.slotId, questionId: item.questionId, keyMap });
            }
          }
          if (rehomeCopies.length > 0) {
            const oldKeysToRetire: string[] = [];
            await db.transaction(async (tx) => {
              const livePaper = await tx.lock('papers', id);
              if (!livePaper) return;
              const qids = [...new Set(rehomeCopies.map((r) => r.questionId))].sort();
              for (const qid of qids) {
                await tx.lock('questions', qid);
              }
              const remapOpts = (
                opts: PaperQuestion['structuredOptions'],
                keyMap: Map<string, string>,
              ) =>
                (opts ?? []).map((o) => {
                  const mapped = o.figureImageKey ? keyMap.get(o.figureImageKey) : undefined;
                  return mapped ? { ...o, figureImageKey: mapped } : o;
                });
              const remapParts = (
                parts: PaperQuestion['parts'],
                keyMap: Map<string, string>,
              ) =>
                (parts ?? []).map((pt) => ({
                  ...pt,
                  figureImageKey: pt.figureImageKey ? (keyMap.get(pt.figureImageKey) ?? pt.figureImageKey) : null,
                  structuredOptions: remapOpts(pt.structuredOptions, keyMap),
                }));
              for (const entry of rehomeCopies) {
                const liveQ = await tx.get('questions', entry.questionId);
                if (liveQ) {
                  await tx.put('questions', {
                    ...liveQ,
                    structuredOptions: remapOpts(liveQ.structuredOptions, entry.keyMap),
                    parts: remapParts(liveQ.parts, entry.keyMap),
                    updatedAt: nextUpdatedAt(liveQ.updatedAt),
                  });
                }
                const livePq = await tx.get('paperQuestions', entry.slotId);
                if (livePq && livePq.questionId === entry.questionId) {
                  await tx.put('paperQuestions', {
                    ...livePq,
                    structuredOptions: remapOpts(livePq.structuredOptions, entry.keyMap),
                    parts: remapParts(livePq.parts, entry.keyMap),
                    updatedAt: nextUpdatedAt(livePq.updatedAt),
                  });
                }
                const liveRegions = await tx.list('spatialRegions', { targetId: entry.slotId });
                for (const reg of liveRegions) {
                  const mappedCropKey = reg.cropImageKey ? entry.keyMap.get(reg.cropImageKey) : undefined;
                  if (mappedCropKey) {
                    await tx.put('spatialRegions', {
                      ...reg,
                      cropImageKey: mappedCropKey,
                      updatedAt: nextUpdatedAt(reg.updatedAt),
                    });
                  }
                }
                for (const oldKey of entry.keyMap.keys()) {
                  oldKeysToRetire.push(oldKey);
                }
              }
            });
            if (oldKeysToRetire.length > 0) {
              retiredFigureKeys.push(...oldKeysToRetire);
            }
          }
        } catch {
          await Promise.allSettled(createdRehomeKeys.map((k) => storage.delete(k)));
        }
      }
      const unusedWritten = writtenFigureKeys.filter((k) => !usedFigureKeys.has(k));
      if (unusedWritten.length) {
        await Promise.allSettled(unusedWritten.map((k) => storage.delete(k)));
      }
      if (retiredFigureKeys.length) {
        await cleanupRetiredMistakeFigureKeys(db, storage, retiredFigureKeys);
      }
      if (saved) {
        await this.paperEvent(saved);
        // 试卷提取完成后自动回绑升级所有关联该试卷的批次答卷与错题（SSOT 升格为高保真题干+高清配图+标准解析）
        const linkedBatches = await db.list('batches', { paperId: saved.id, ownerId: saved.ownerId });
        for (const linkedBatch of linkedBatches) {
          await linkPaper(db, linkedBatch, saved.id, storage).catch(() => {});
        }
        // 试卷提取写库变为 done 后，静默尝试为新题目建立向量索引；异常彻底隔离，绝不影响试卷 done 状态
        try {
          const target = await this.resolveEmbeddingTarget(p.ownerId);
          if (target.mode !== 'off') {
            await this.indexPaper(id, false);
          }
        } catch {
          // 静默容错：例如用户显式配置了失效的外部 Embedding 通道时，不回滚试卷完成态
        }
      }
    } catch (e) {
      await Promise.allSettled(writtenFigureKeys.map((k) => storage.delete(k)));
      await this.paperState(id, { status: 'failed', progressText: '', error: message(e) }, 'extracting');
      throw e;
    }
  }
  async indexRow<K extends SearchTable>(k: K, id: string, all = false) {
    const row = await this.deps.db.get(k, id);
    if (!row) return;
    const target = await this.resolveEmbeddingTarget(row.ownerId);
    const expectedSpace = target.mode === 'off' ? undefined : target.space;
    return indexVector(
      this.deps.db,
      k,
      id,
      (_owner, text) => this.embedWithTarget(target, text),
      all,
      expectedSpace,
    );
  }
  async indexPaper(id: string, all = false) {
    const qs = await listLite(this.deps.db, 'paperQuestions', { paperId: id });
    if (qs.length === 0) return;
    // 同一试卷下所有题目共享 ownerId，预先解析一次向量目标避免逐题重复查库与解密 API Key
    const targetOwner = qs[0].ownerId;
    const sharedTarget = await this.resolveEmbeddingTarget(targetOwner);
    const sharedExpectedSpace = sharedTarget.mode === 'off' ? undefined : sharedTarget.space;
    const indexedPoolIds = new Set<string>();
    for (const q of qs) {
      const target = q.ownerId === targetOwner ? sharedTarget : await this.resolveEmbeddingTarget(q.ownerId);
      const expectedSpace =
        q.ownerId === targetOwner ? sharedExpectedSpace : target.mode === 'off' ? undefined : target.space;
      const updatedPq = await indexVector(
        this.deps.db,
        'paperQuestions',
        q.id,
        (_owner, text) => this.embedWithTarget(target, text),
        all,
        expectedSpace,
      );
      if (q.questionId && !indexedPoolIds.has(q.questionId)) {
        indexedPoolIds.add(q.questionId);
        const sourcePq = updatedPq ?? (await this.deps.db.get('paperQuestions', q.id));
        let syncedDirectly = false;
        if (sourcePq?.embedding) {
          syncedDirectly = await this.deps.db.transaction(async (tx) => {
            const livePoolQ = await tx.lock('questions', q.questionId!);
            if (
              !livePoolQ ||
              livePoolQ.normalizedText !== sourcePq.normalizedText ||
              livePoolQ.stemLatex !== sourcePq.stemLatex
            ) {
              return false;
            }
            const alreadyCurrent =
              Boolean(livePoolQ.embedding) &&
              (expectedSpace === undefined || livePoolQ.embeddingSpace === expectedSpace);
            if (alreadyCurrent && !all) return true;
            await tx.put('questions', {
              ...livePoolQ,
              embedding: sourcePq.embedding,
              embeddingSpace: sourcePq.embeddingSpace,
              updatedAt: now(),
            });
            return true;
          });
        }
        if (!syncedDirectly) {
          await indexVector(
            this.deps.db,
            'questions',
            q.questionId,
            (_owner, text) => this.embedWithTarget(target, text),
            all,
            expectedSpace,
          );
        }
      }
    }
  }
}
const message = (e: unknown) =>
  e instanceof Error && !('issues' in e)
    ? sanitizeStoredError(formatTransportErrorMessage(e)).slice(0, 600)
    : '模型或文档格式无效';
