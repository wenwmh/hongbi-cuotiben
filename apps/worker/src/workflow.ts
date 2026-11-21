import { randomUUID } from 'node:crypto';
import type { Repositories, SearchTable } from '@hongbi/db';
import { LOCAL_EMBEDDING_SPACE, localTextEmbedding1536, pageKey } from '@hongbi/grading-core';
import type { PyToolsClient, StorageAdapter } from '@hongbi/grading-core';
import {
  checkStandard,
  EmbeddingConfigurationError,
  embedText,
  extractPaper,
  gradeWindows,
  modelClient,
  paperTex,
  reconcileGrades,
  regradeSingleQuestion,
  rerankCandidates,
  sortExamPages,
  summarizeBatch,
} from '@hongbi/pi-grader';
import type {
  AskModel,
  BatchSummaryInput,
  GradingInput,
  ModelConfig,
  PageImage,
  RerankCandidate,
  SortPageItem,
} from '@hongbi/pi-grader';
import { normalizeQuestionNo } from '@hongbi/schema';
import type { Batch, Paper, ProgressEvent, QuestionResult, Submission } from '@hongbi/schema';
import { byOrder, now, questionMap, recompute, syncMistake } from './results.js';
import type { ModelPurpose } from './runtime.js';
import { indexVector } from './vectors.js';

export type Job =
  | { type: 'grade_submission' | 'regrade_question' | 'extract_paper'; id: string }
  | { type: 'index_vectors'; id: string; all?: boolean };
export interface Dispatcher {
  enqueue(job: Job): Promise<void>;
}
export interface Events {
  publish(e: ProgressEvent): Promise<void>;
  subscribe(channel: string, f: (e: ProgressEvent) => void): Promise<() => void>;
}
export const channel = (e: ProgressEvent) =>
  e.type === 'paper' ? 'paper-' + e.paperId : 'batch-' + e.batchId;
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
  async sortPages(ownerId: string, pages: SortPageItem[]) {
    const c = await this.model(ownerId, null, 'helper');
    return sortExamPages(this.client(c), pages);
  }
  async rerank(ownerId: string, query: string, candidates: RerankCandidate[], limit: number) {
    const c = await this.model(ownerId, null, 'helper');
    return rerankCandidates(this.client(c), query, candidates, limit);
  }
  async summarizeBatch(ownerId: string, input: BatchSummaryInput) {
    const c = await this.model(ownerId, null, 'helper');
    return summarizeBatch(this.client(c), input);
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
    await this.report({ type: 'paper', paperId: p.id, status: p.status, progressText: p.progressText });
  }
  private async render(
    files: Submission['sourceFiles'],
    target?: { type: 'submission' | 'paper'; id: string },
  ) {
    const { py, storage } = this.deps,
      pages: PageImage[] = [],
      written: string[] = [];
    let bytes = 0;
    try {
      for (const file of files) {
        const rendered = await py.render(await storage.get(file.key, 21_000_000), file.mime);
        for (const img of rendered.pages) {
          const page = pages.length + 1;
          bytes += img.preview.length;
          if (page > 200 || bytes > 128_000_000) throw new Error('原卷超出渲染预算');
          if (target) {
            for (const resolution of ['preview', 'full'] as const) {
              const key = pageKey(target.type, target.id, page, resolution);
              written.push(key);
              await storage.put(key, Buffer.from(img[resolution], 'base64'));
            }
          }
          pages.push({ page, data: img.preview });
        }
      }
      return pages;
    } catch (e) {
      await Promise.allSettled(written.map((k) => storage.delete(k)));
      throw e;
    }
  }
  private async gradingInput(sub: Submission, b: Batch, pages: PageImage[]): Promise<GradingInput> {
    const { db, py, storage } = this.deps,
      c = await this.model(b.ownerId, b.providerId);
    return {
      ask: this.client(c),
      pages,
      questions: b.paperId ? await db.list('paperQuestions', { paperId: b.paperId }) : [],
      referenceText: b.referenceText,
      instructions: b.instructions,
      references: await this.render(b.referenceFiles),
      tools: { py, readPage: (n, s) => storage.get(pageKey('submission', sub.id, n, 'full'), 12_000_000, s) },
    };
  }
  async submissionState(id: string, patch: Partial<Submission>) {
    const saved = await this.deps.db.transaction(async (tx) => {
      const s = await tx.lock('submissions', id);
      if (s) return tx.put('submissions', { ...s, ...patch, updatedAt: now() });
    });
    if (saved) await this.subEvent(saved);
    return saved;
  }
  async paperState(id: string, patch: Partial<Paper>) {
    const saved = await this.deps.db.transaction(async (tx) => {
      const p = await tx.lock('papers', id);
      if (p) return tx.put('papers', { ...p, ...patch, updatedAt: now() });
    });
    if (saved) await this.paperEvent(saved);
    return saved;
  }
  async run(job: Job) {
    switch (job.type) {
      case 'grade_submission':
        return this.grade(job.id);
      case 'regrade_question':
        return this.regrade(job.id);
      case 'extract_paper':
        return this.extract(job.id);
      case 'index_vectors':
        return this.indexPaper(job.id, job.all);
    }
  }
  private async grade(id: string) {
    const { db } = this.deps,
      sub = await db.get('submissions', id);
    if (!sub || !['queued', 'grading'].includes(sub.status)) return;
    const batch = await db.get('batches', sub.batchId);
    if (!batch) return;
    let saved: Awaited<ReturnType<typeof recompute>> | undefined;
    try {
      await this.submissionState(id, { status: 'grading', progressText: '正在渲染原卷', error: null });
      const pages = await this.render(sub.sourceFiles, { type: 'submission', id });
      await this.submissionState(id, { pageCount: pages.length });
      const input = await this.gradingInput(sub, batch, pages);
      const merged = await gradeWindows({
        ...input,
        progress: async (progressText) => {
          await this.submissionState(id, { progressText });
        },
      });
      saved = await db.transaction(async (tx) => {
        const b = await tx.lock('batches', sub.batchId),
          s = await tx.lock('submissions', id);
        if (!b || s?.status !== 'grading') return;
        // Use the binding at write time: a teacher can link or edit the paper during model I/O.
        const standards = b.paperId
          ? (await tx.list('paperQuestions', { paperId: b.paperId })).sort(byOrder)
          : [];
        const rows = reconcileGrades(merged, standards),
          map = questionMap(standards);
        const previous = new Map(
          (await tx.list('questionResults', { submissionId: id })).map((r) => [
            normalizeQuestionNo(r.questionNo),
            r,
          ]),
        );
        for (const [orderIndex, row] of rows.entries()) {
          const key = normalizeQuestionNo(row.questionNo),
            q = map.get(key),
            old = previous.get(key);
          previous.delete(key);
          const result = await tx.put('questionResults', {
            ...row,
            id: old?.id ?? randomUUID(),
            submissionId: id,
            paperQuestionId: q?.id ?? null,
            orderIndex,
            updatedAt: now(),
          });
          await syncMistake(tx, b.ownerId, result, q);
        }
        for (const old of previous.values()) {
          for (const m of await tx.list('mistakes', { questionResultId: old.id }))
            await tx.remove('mistakes', m.id);
          await tx.remove('questionResults', old.id);
        }
        return recompute(tx, { ...s, status: 'done', progressText: '批改完成', error: null });
      });
    } catch (e) {
      await this.submissionState(id, { status: 'failed', progressText: '', error: message(e) });
      throw e;
    }
    if (saved) {
      await this.subEvent(saved.submission);
      if (saved.oldExportKey) await this.deps.storage.delete(saved.oldExportKey);
    }
  }
  private async regrade(id: string) {
    const { db, storage } = this.deps,
      row = await db.get('questionResults', id);
    if (row?.status !== 'regrading') return;
    const s = await db.get('submissions', row.submissionId),
      b = s && (await db.get('batches', s.batchId));
    if (!s || !b) return;
    let saved: { result: QuestionResult; oldExportKey: string | null } | undefined;
    try {
      const pageKnown = row.aiMeta !== null;
      const startPage = pageKnown ? Math.max(1, row.page - 1) : 1;
      const endPage = pageKnown ? Math.min(s.pageCount, row.page + 1) : s.pageCount;
      const pages = [];
      for (let n = startPage; n <= endPage; n++)
        pages.push({
          page: n,
          data: (await storage.get(pageKey('submission', s.id, n, 'preview'))).toString('base64'),
        });
      const graded = await regradeSingleQuestion(await this.gradingInput(s, b, pages), {
        questionNo: row.questionNo,
        page: row.page,
        pageKnown,
        expectedMaxScore: row.maxScore,
      });
      saved = await db.transaction(async (tx) => {
        const batch = await tx.lock('batches', b.id);
        const sub = await tx.lock('submissions', s.id),
          live = await tx.lock('questionResults', id);
        if (!batch || !sub || live?.status !== 'regrading') return;
        const q = live.paperQuestionId
          ? await tx.get('paperQuestions', live.paperQuestionId)
          : batch.paperId
            ? questionMap(await tx.list('paperQuestions', { paperId: batch.paperId })).get(
                normalizeQuestionNo(live.questionNo),
              )
            : undefined;
        // 自由卷拆题/补题时以教师已保存的 live.maxScore 作为硬约束，防止 AI 静默改写评分标准
        const constraint = q ?? { no: live.questionNo, maxScore: live.maxScore };
        const result = await tx.put('questionResults', {
          ...live,
          ...checkStandard(graded, constraint),
          questionNo: live.questionNo,
          paperQuestionId: q?.id ?? null,
          teacherOverridden: false,
          updatedAt: now(),
        });
        await syncMistake(tx, b.ownerId, result, q);
        const { oldExportKey } = await recompute(tx, sub);
        return { result, oldExportKey };
      });
    } catch (e) {
      await this.failRegrade(id);
      throw e;
    }
    if (saved) {
      await this.resultEvent(b.id, saved.result);
      if (saved.oldExportKey) await storage.delete(saved.oldExportKey);
    }
  }
  async failRegrade(id: string) {
    const { db } = this.deps,
      r = await db.get('questionResults', id);
    if (!r) return;
    const saved = await db.transaction(async (tx) => {
      const s = await tx.lock('submissions', r.submissionId),
        live = await tx.lock('questionResults', id);
      if (!s || live?.status !== 'regrading') return;
      const result = await tx.put('questionResults', { ...live, status: 'needs_review', updatedAt: now() });
      const { oldExportKey } = await recompute(tx, s);
      return { batchId: s.batchId, result, oldExportKey };
    });
    if (saved) {
      await this.resultEvent(saved.batchId, saved.result);
      if (saved.oldExportKey) await this.deps.storage.delete(saved.oldExportKey);
    }
  }
  private async extract(id: string) {
    const { db } = this.deps,
      p = await db.get('papers', id);
    if (!p || !['queued', 'extracting'].includes(p.status)) return;
    try {
      await this.paperState(id, { status: 'extracting', progressText: '正在渲染原卷', error: null });
      const pages = await this.render(p.sourceFiles, { type: 'paper', id });
      await this.paperState(id, { pageCount: pages.length });
      const rows = await extractPaper({
        ask: this.client(await this.model(p.ownerId, null, 'paper')),
        pages,
        references: await this.render(p.answerFiles),
        progress: async (progressText) => {
          await this.paperState(id, { progressText });
        },
      });
      const saved = await db.transaction(async (tx) => {
        const live = await tx.lock('papers', id);
        if (live?.status !== 'extracting') return;
        const old = questionMap(await tx.list('paperQuestions', { paperId: id }));
        for (const [orderIndex, row] of rows.entries()) {
          const key = normalizeQuestionNo(row.no),
            prev = old.get(key);
          old.delete(key);
          await tx.put('paperQuestions', {
            ...row,
            id: prev?.id ?? randomUUID(),
            paperId: id,
            ownerId: p.ownerId,
            orderIndex,
            embedding: prev?.normalizedText === row.normalizedText ? prev.embedding : null,
            embeddingSpace: prev?.normalizedText === row.normalizedText ? prev.embeddingSpace : '',
            createdAt: prev?.createdAt ?? now(),
            updatedAt: now(),
          });
        }
        for (const q of old.values()) await tx.remove('paperQuestions', q.id);
        return tx.put('papers', {
          ...live,
          status: 'done',
          progressText: '提取完成',
          fullLatex: paperTex(live.title, rows),
          updatedAt: now(),
        });
      });
      if (saved) await this.paperEvent(saved);
    } catch (e) {
      await this.paperState(id, { status: 'failed', progressText: '', error: message(e) });
      throw e;
    }
  }
  async indexRow<K extends SearchTable>(k: K, id: string, all = false) {
    return indexVector(this.deps.db, k, id, (owner, text) => this.embedWithSpace(owner, text), all);
  }
  async indexPaper(id: string, all = false) {
    for (const q of await this.deps.db.list('paperQuestions', { paperId: id }))
      await this.indexRow('paperQuestions', q.id, all);
  }
}
const message = (e: unknown) =>
  e instanceof Error && !('issues' in e) ? e.message.slice(0, 400) : '模型或文档格式无效';
