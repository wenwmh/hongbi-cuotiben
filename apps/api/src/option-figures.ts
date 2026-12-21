import { createHash, randomUUID } from 'node:crypto';
import { listIn, listLite } from '@hongbi/db';
import { DOCUMENT_BYTES, pageKey } from '@hongbi/grading-core';
import {
  computeQuestionFingerprint,
  id,
  recropPaperQuestionOptionFigureInput,
  z,
} from '@hongbi/schema';
import type {
  Entities,
  OptionLayout,
  Paper,
  PaperQuestion,
  PoolQuestion,
  QuestionPart,
  StructuredOption,
} from '@hongbi/schema';
import { readImageDimensions } from '@hongbi/pi-grader';
import {
  byOrder,
  cleanupRetiredQuestionFigureKeys,
  cropPageFigure,
  deleteSpatialRegionsForTargets,
  ensurePaperDocumentPage,
  upsertSpatialRegion,
} from '@hongbi/worker';
import type { Actor, Context } from './context.js';
import {
  bad,
  deny,
  exists,
  HttpError,
  one,
  prefix,
  requireState,
  stripEmbedding,
} from './context.js';
import { assertExpectedUpdatedAt, compareLockId, nextUpdatedAt } from './deletion-guards.js';
import { lockLinkedMistakes } from './linked-mistakes.js';
import {
  LockOrderRetryError,
  lockPapersAndQuestion,
  renderPaperFullLatex,
  withLockOrderRetry,
} from './questions.js';

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const optionKeyParam = z
  .string()
  .trim()
  .min(1)
  .max(16)
  .refine((s) => !s.includes('\u0000') && !/[\\/]/.test(s), '选项标识无效');

const partIdQuery = z.object({
  partId: id.optional(),
});

const deleteOptionFigureQuery = z.object({
  partId: id.optional(),
  expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
});

const deleteStemFigureQuery = z.object({
  expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
});

function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(',') : header;
  const stripWeak = (tag: string) => tag.trim().replace(/^W\//i, '');
  const target = stripWeak(etag);
  return raw.split(',').some((part) => {
    const trimmed = part.trim();
    return trimmed === '*' || stripWeak(trimmed) === target;
  });
}

function normalizeOptionKey(raw: string): string {
  return raw
    .trim()
    .replace(/[\uFF21-\uFF3A]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[\uFF41-\uFF5A]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/^[(\s（]+/, '')
    .replace(/[.．、:：)）\s]+$/, '')
    .toUpperCase();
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

function findOptionFigureKey(
  target: { structuredOptions?: readonly StructuredOption[]; parts?: readonly QuestionPart[] } | null | undefined,
  optionKey: string,
  partId?: string,
): string | null {
  if (!target) return null;
  const normKey = normalizeOptionKey(optionKey);
  if (!normKey) return null;
  if (partId) {
    const part = (target.parts ?? []).find((p) => p.id === partId);
    if (!part) return null;
    const opt = part.structuredOptions.find((o) => normalizeOptionKey(o.key) === normKey);
    return opt?.figureImageKey?.trim() || null;
  }
  const opt = (target.structuredOptions ?? []).find((o) => normalizeOptionKey(o.key) === normKey);
  return opt?.figureImageKey?.trim() || null;
}

function parseOptionLinesFallback(optionsJson: readonly string[]): StructuredOption[] {
  return optionsJson
    .map((raw) => raw.trim())
    .filter(Boolean)
    .map((raw, idx) => {
      const m = raw.match(/^\s*(?:\(?([A-HＡ-Ｈ])\)?)\s*(?:[.．、:：)）]\s*|\s+)(.*)$/su);
      const key = m ? normalizeOptionKey(m[1]) : String.fromCharCode(65 + Math.min(25, idx));
      const contentLatex = m ? m[2].trim() : raw;
      return {
        key,
        contentLatex,
        figureSvg: null,
        figureImageKey: null,
      };
    });
}

function applyOptionFigureUpdate(params: {
  structuredOptions: readonly StructuredOption[];
  optionsJson: readonly string[];
  optionLayout: OptionLayout;
  optionKey: string;
  nextFigureKey: string | null;
  clearSvg: boolean;
}): {
  structuredOptions: StructuredOption[];
  optionsJson: string[];
  optionLayout: OptionLayout;
  replacedKey: string | null;
} {
  const normKey = normalizeOptionKey(params.optionKey);
  let base: StructuredOption[] = params.structuredOptions.map((o) => ({
    key: normalizeOptionKey(o.key) || o.key.trim().toUpperCase(),
    contentLatex: (o.contentLatex ?? '').trim(),
    figureSvg: o.figureSvg ?? null,
    figureImageKey: o.figureImageKey ?? null,
  }));

  if (base.length === 0 && params.optionsJson.length > 0) {
    base = parseOptionLinesFallback(params.optionsJson);
  }
  if (base.length === 0 && params.nextFigureKey) {
    const seedKeys = ['A', 'B', 'C', 'D'];
    if (!seedKeys.includes(normKey)) seedKeys.push(normKey);
    base = seedKeys.map((k) => ({
      key: k,
      contentLatex: '',
      figureSvg: null,
      figureImageKey: null,
    }));
  }

  let foundIdx = base.findIndex((o) => normalizeOptionKey(o.key) === normKey);
  if (foundIdx < 0) {
    if (!params.nextFigureKey) {
      return {
        structuredOptions: base,
        optionsJson: [...params.optionsJson],
        optionLayout: params.optionLayout,
        replacedKey: null,
      };
    }
    base.push({
      key: normKey,
      contentLatex: '',
      figureSvg: null,
      figureImageKey: null,
    });
    foundIdx = base.length - 1;
  }

  const prevOpt = base[foundIdx];
  const replacedKey =
    prevOpt.figureImageKey && prevOpt.figureImageKey !== params.nextFigureKey
      ? prevOpt.figureImageKey
      : null;

  base[foundIdx] = {
    ...prevOpt,
    key: normKey,
    figureImageKey: params.nextFigureKey,
    figureSvg: params.clearSvg ? null : prevOpt.figureSvg,
  };

  const nextLayout: OptionLayout =
    params.nextFigureKey && params.optionLayout === 'in_stem_figure'
      ? 'grid-2'
      : params.optionLayout;

  const nextOptionsJson = base.map((o) =>
    o.contentLatex ? `${o.key}. ${o.contentLatex}` : `${o.key}.`,
  );

  return {
    structuredOptions: base,
    optionsJson: nextOptionsJson,
    optionLayout: nextLayout,
    replacedKey,
  };
}

export function optionFigureRoutes(ctx: Context) {
  const { app, workflow, auth, teacher, own, limitUpload } = ctx;
  const { db, storage } = workflow.deps;

  async function loadStudentVisibility(student: Actor) {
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

    return { subs, isSubVisible, isMistakeAuthorized };
  }

  async function canStudentReadQuestionFigure(student: Actor, questionId: string): Promise<boolean> {
    const { subs, isSubVisible, isMistakeAuthorized } = await loadStudentVisibility(student);

    const directMistakes = await listLite(db, 'mistakes', { ownerId: student.id, questionId });
    if (await isMistakeAuthorized(directMistakes)) return true;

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

  async function canStudentReadPaperQuestionFigure(
    student: Actor,
    pq: PaperQuestion,
  ): Promise<boolean> {
    // 严格限定在当前试卷槽位 pq.id 维度鉴权：禁止通过 pq.questionId 跨卷回退放行未发布/未发还试卷的选项图
    const { subs, isSubVisible, isMistakeAuthorized } = await loadStudentVisibility(student);

    const studentMistakes = await listLite(db, 'mistakes', { ownerId: student.id });
    const matchingMistakes = studentMistakes.filter((m) => m.paperQuestionId === pq.id);
    if (await isMistakeAuthorized(matchingMistakes)) return true;

    if (subs.length === 0) return false;
    const visibleSubIds = subs.filter(isSubVisible).map((s) => s.id);
    if (visibleSubIds.length === 0) return false;

    const results = await listIn(db, 'questionResults', 'submissionId', visibleSubIds);
    return results.some((r) => r.paperQuestionId === pq.id || r.paperItemId === pq.id);
  }

  async function loadOrRenderPaperPage(
    p: Paper,
    targetPage: number,
  ): Promise<Buffer | undefined> {
    const cachedFull = await storage
      .get(pageKey('paper', p.id, targetPage, 'full'))
      .catch(() => undefined);
    if (cachedFull && cachedFull.length > 0) return cachedFull;
    const cachedPreview = await storage
      .get(pageKey('paper', p.id, targetPage, 'preview'))
      .catch(() => undefined);
    if (cachedPreview && cachedPreview.length > 0) return cachedPreview;

    let cursor = 0;
    for (const file of p.sourceFiles) {
      if (file.mime === DOCX_MIME) continue;
      const raw = await storage.get(file.key, DOCUMENT_BYTES).catch(() => undefined);
      if (!raw) continue;
      const filePages =
        file.mime === 'application/pdf'
          ? await workflow.deps.py.pageCount(raw, file.mime).catch(() => 0)
          : 1;
      if (filePages <= 0) continue;
      if (targetPage <= cursor + filePages) {
        const localPage = targetPage - cursor;
        const pageImg = await workflow.deps.py
          .renderSinglePage(raw, file.mime, localPage)
          .catch(() => undefined);
        if (!pageImg) return undefined;
        const fullBuf = pageImg.full ? Buffer.from(pageImg.full, 'base64') : Buffer.alloc(0);
        const previewBuf = pageImg.preview ? Buffer.from(pageImg.preview, 'base64') : Buffer.alloc(0);
        if (fullBuf.length > 0) {
          await storage.put(pageKey('paper', p.id, targetPage, 'full'), fullBuf).catch(() => {});
        }
        if (previewBuf.length > 0) {
          await storage.put(pageKey('paper', p.id, targetPage, 'preview'), previewBuf).catch(() => {});
        }
        return fullBuf.length > 0 ? fullBuf : previewBuf.length > 0 ? previewBuf : undefined;
      }
      cursor += filePages;
    }
    return undefined;
  }

  // 1. 题库母题单选项配图鉴权读取（三角色同级鉴权：admin 跨教师、teacher 本人、student 仅限已发还作业或本人错题）
  app.get(
    prefix + '/questions/:id/options/:optionKey/figure',
    {
      schema: {
        params: one.extend({ optionKey: optionKeyParam }),
        querystring: partIdQuery,
      },
    },
    async (req, reply) => {
      const a = await auth(req);
      const q = exists((await listLite(db, 'questions', { id: req.params.id }))[0]);
      if (a.role === 'student') {
        if (!(await canStudentReadQuestionFigure(a, q.id))) deny();
      } else {
        own(a, q.ownerId);
      }
      const figKey = findOptionFigureKey(q, req.params.optionKey, req.query.partId);
      if (!figKey) {
        throw new HttpError(404, '该选项没有独立配图');
      }
      const buf = await storage.get(figKey).catch(() => undefined);
      if (!buf) {
        throw new HttpError(404, '选项配图不存在');
      }
      const etag = `"${createHash('sha1').update(figKey).update(':').update(String(buf.length)).digest('hex')}"`;
      if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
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
    },
  );

  // 2. 试卷题目单选项配图鉴权读取（三角色同级鉴权）
  app.get(
    prefix + '/papers/:paperId/questions/:qid/options/:optionKey/figure',
    {
      schema: {
        params: z.object({
          paperId: id,
          qid: id,
          optionKey: optionKeyParam,
        }),
        querystring: partIdQuery,
      },
    },
    async (req, reply) => {
      const a = await auth(req);
      const p = exists(await db.get('papers', req.params.paperId));
      const pq = exists(await db.get('paperQuestions', req.params.qid));
      if (pq.paperId !== p.id) {
        throw new HttpError(404, '题目不存在');
      }
      if (a.role === 'student') {
        if (!(await canStudentReadPaperQuestionFigure(a, pq))) deny();
      } else {
        own(a, p.ownerId);
      }
      let figKey = findOptionFigureKey(pq, req.params.optionKey, req.query.partId);
      if (!figKey && pq.questionId) {
        const poolQ = (await listLite(db, 'questions', { id: pq.questionId }))[0];
        figKey = findOptionFigureKey(poolQ, req.params.optionKey, req.query.partId);
      }
      if (!figKey) {
        throw new HttpError(404, '该选项没有独立配图');
      }
      const buf = await storage.get(figKey).catch(() => undefined);
      if (!buf) {
        throw new HttpError(404, '选项配图不存在');
      }
      const etag = `"${createHash('sha1').update(figKey).update(':').update(String(buf.length)).digest('hex')}"`;
      if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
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
    },
  );

  type FigureMutationPatch = {
    structuredOptions: StructuredOption[];
    optionsJson: string[];
    optionLayout: OptionLayout;
    parts: QuestionPart[];
    contentFingerprint: string;
    clearStemFigure?: boolean;
  };

  async function runPaperQuestionFigureTx(opts: {
    actor: Actor;
    paperId: string;
    paperQuestionId: string;
    expectedUpdatedAt?: string;
    clearStemFigure?: boolean;
    mutateEntity: <
      T extends {
        kind: PaperQuestion['kind'];
        stemLatex: string;
        structuredOptions?: StructuredOption[];
        optionsJson: string[];
        optionLayout?: OptionLayout;
        parts?: QuestionPart[];
        figureImageKey?: string | null;
      },
    >(
      entity: T,
      retired: Set<string>,
    ) => FigureMutationPatch;
    afterUpdate?: (
      tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
      updated: PaperQuestion,
      stamp: string,
    ) => Promise<void>;
  }): Promise<{ updated: PaperQuestion; retiredKeys: string[] }> {
    return withLockOrderRetry(() =>
      db.transaction(async (tx) => {
        const preLiveQ = await tx.get('paperQuestions', opts.paperQuestionId);
        const preQid = preLiveQ?.questionId ?? null;
        let livePoolQ: PoolQuestion | undefined;
        let lockedPaperIds: Set<string>;
        if (preQid) {
          const locked = await lockPapersAndQuestion(tx, preQid, [opts.paperId]);
          livePoolQ = locked.liveQuestion;
          lockedPaperIds = locked.lockedPaperIds;
        } else {
          await tx.lock('papers', opts.paperId);
          lockedPaperIds = new Set([opts.paperId]);
        }

        const livePaper = exists(await tx.get('papers', opts.paperId));
        own(opts.actor, livePaper.ownerId);
        requireState(livePaper.status === 'done', '试卷尚未完成');
        const liveQ = exists(await tx.get('paperQuestions', opts.paperQuestionId));
        if (liveQ.paperId !== livePaper.id) {
          throw new HttpError(404, '题目不存在');
        }
        // 并发换绑检测：加锁前预读的 questionId 与持锁后不一致时安全重试，杜绝反向加锁与写错母题
        if ((liveQ.questionId ?? null) !== preQid) {
          throw new LockOrderRetryError();
        }
        if (liveQ.questionId && !livePoolQ) {
          throw new LockOrderRetryError();
        }

        assertExpectedUpdatedAt(opts.expectedUpdatedAt, liveQ.updatedAt, '试卷题目');

        const siblingPqs = liveQ.questionId
          ? await tx.list('paperQuestions', { questionId: liveQ.questionId })
          : [];
        const allPqsMap = new Map<string, PaperQuestion>();
        allPqsMap.set(liveQ.id, liveQ);
        for (const sib of siblingPqs) {
          if (!lockedPaperIds.has(sib.paperId)) {
            throw new LockOrderRetryError();
          }
          allPqsMap.set(sib.id, sib);
        }
        const sortedPqs = [...allPqsMap.values()].sort((aPq, bPq) => compareLockId(aPq.id, bPq.id));

        const stamp = nextUpdatedAt(
          livePaper.updatedAt,
          liveQ.updatedAt,
          ...(livePoolQ ? [livePoolQ.updatedAt] : []),
          ...sortedPqs.map((row) => row.updatedAt),
        );
        const retired = new Set<string>();
        const stemClearFields = opts.clearStemFigure
          ? {
              figureImageKey: null,
              figureSvg: null,
              figureTikz: null,
              figureCaption: null,
              diagramSpec: null,
              figureKind: 'none' as const,
              figureMode: 'auto' as const,
            }
          : null;

        // 严格遵守全局锁序：先更新已持锁 questions，再按 ID 升序更新 paperQuestions，再按 ID 升序刷新 papers，最后锁并更新 mistakes
        if (livePoolQ) {
          if (opts.clearStemFigure && livePoolQ.figureImageKey) {
            retired.add(livePoolQ.figureImageKey);
          }
          const nextForPool = opts.mutateEntity(livePoolQ, retired);
          await tx.put('questions', {
            ...livePoolQ,
            ...(stemClearFields ?? {}),
            structuredOptions: nextForPool.structuredOptions,
            optionsJson: nextForPool.optionsJson,
            optionLayout: nextForPool.optionLayout,
            parts: nextForPool.parts,
            contentFingerprint: nextForPool.contentFingerprint,
            updatedAt: nextUpdatedAt(livePoolQ.updatedAt, stamp),
          });
        }

        let updatedLiveQ: PaperQuestion | undefined;
        const affectedPaperIds = new Set<string>([livePaper.id]);
        for (const pqRow of sortedPqs) {
          affectedPaperIds.add(pqRow.paperId);
          if (opts.clearStemFigure && pqRow.figureImageKey) {
            retired.add(pqRow.figureImageKey);
          }
          const nextForPq = opts.mutateEntity(pqRow, retired);
          const savedPq = await tx.put('paperQuestions', {
            ...pqRow,
            ...(stemClearFields ?? {}),
            structuredOptions: nextForPq.structuredOptions,
            optionsJson: nextForPq.optionsJson,
            optionLayout: nextForPq.optionLayout,
            parts: nextForPq.parts,
            updatedAt: nextUpdatedAt(pqRow.updatedAt, stamp),
          });
          if (savedPq.id === liveQ.id) {
            updatedLiveQ = savedPq;
          }
        }

        for (const pid of [...affectedPaperIds].sort(compareLockId)) {
          const targetPaper = await tx.get('papers', pid);
          if (!targetPaper) continue;
          const paperQs = (await listLite(tx, 'paperQuestions', { paperId: pid })).sort(byOrder);
          await tx.put('papers', {
            ...targetPaper,
            fullLatex: renderPaperFullLatex(targetPaper.title, paperQs),
            updatedAt: nextUpdatedAt(targetPaper.updatedAt, stamp),
          });
        }

        const { mistakes } = await lockLinkedMistakes(
          tx,
          liveQ.questionId,
          sortedPqs.map((r) => r.id),
        );
        for (const lockedM of mistakes) {
          if (opts.clearStemFigure && lockedM.figureImageKey) {
            retired.add(lockedM.figureImageKey);
          }
          await tx.put('mistakes', {
            ...lockedM,
            ...(liveQ.questionId ? { questionId: liveQ.questionId } : {}),
            ...(opts.clearStemFigure
              ? { figureImageKey: null, figureSvg: null, figureMode: 'auto' as const }
              : {}),
            updatedAt: nextUpdatedAt(lockedM.updatedAt, stamp),
          });
        }

        const finalUpdated = exists(updatedLiveQ);
        if (opts.afterUpdate) {
          await opts.afterUpdate(tx, finalUpdated, stamp);
        }

        return { updated: finalUpdated, retiredKeys: [...retired] };
      }),
    );
  }

  // 3. 校题台单选项原卷框选重裁（支持从 in_stem_figure 平滑切换为 grid-2、可选同步移除旧题干整图，联动更新题库母题/兄弟镜像/错题，并安全清理无引用旧图）
  app.post(
    prefix + '/papers/:paperId/questions/:qid/options/:optionKey/recrop-figure',
    {
      schema: {
        params: z.object({
          paperId: id,
          qid: id,
          optionKey: optionKeyParam,
        }),
        body: recropPaperQuestionOptionFigureInput,
      },
    },
    async (req) => {
      const a = await teacher(req);
      const p = exists(await db.get('papers', req.params.paperId));
      own(a, p.ownerId);
      requireState(p.status === 'done', '试卷尚未完成');
      if (p.pageCount <= 0 || req.body.page > p.pageCount) {
        bad('目标页码超出试卷总页数');
      }
      const existingQ = exists(await db.get('paperQuestions', req.params.qid));
      if (existingQ.paperId !== p.id) {
        throw new HttpError(404, '题目不存在');
      }
      const normOptKey = normalizeOptionKey(req.params.optionKey);
      if (!normOptKey) {
        return bad('选项标识无效');
      }
      if (req.body.partId) {
        const targetPart = (existingQ.parts ?? []).find((pt) => pt.id === req.body.partId);
        if (!targetPart) {
          throw new HttpError(404, '指定小问不存在');
        }
        if (targetPart.kind !== 'choice') {
          return bad('仅选择题小问支持分选项独立配图');
        }
      } else if (existingQ.kind !== 'choice') {
        return bad('仅选择题支持分选项独立配图');
      }
      limitUpload(a.id);

      const pageBuf = await loadOrRenderPaperPage(p, req.body.page);
      if (!pageBuf) {
        throw new HttpError(404, '原卷页图不存在，无法重裁选项配图');
      }
      let cropped = await cropPageFigure(pageBuf, req.body.bbox, {
        cleanBackground: req.body.cleanBackground ?? true,
        paddingRatio: 0,
      });
      if (!cropped || cropped.length === 0) {
        return bad('框选区域过小或图片损坏，请适当放大选区后重试');
      }
      if (req.body.cleanBackground !== false) {
        try {
          // 教师手动精准框选走净底去阴影，不激进剥离上下边缘文字带（保留图注与公式标签）
          const cleaned = await workflow.deps.py.cleanIllustrationCrop(cropped, {
            mode: 'option',
            stripStrayEdges: false,
          });
          if (cleaned.data) {
            const decoded = Buffer.from(cleaned.data, 'base64');
            if (decoded.length > 0) cropped = decoded;
          }
        } catch {
          // py-tools 不可达时平滑降级保留本地裁图结果
        }
      }

      const safeOpt = normOptKey.replace(/[^A-Za-z0-9]/g, '') || 'opt';
      const nextFigureKey = existingQ.questionId
        ? `questions/${existingQ.questionId}/figures/opt-${safeOpt}-${randomUUID()}.jpg`
        : `papers/${p.id}/questions/${existingQ.id}/figures/opt-${safeOpt}-${randomUUID()}.jpg`;
      await storage.put(nextFigureKey, cropped);
      const pageDims = (await readImageDimensions(pageBuf)) ?? { width: 1600, height: 2263 };

      let saved: PaperQuestion;
      let retiredKeys: string[] = [];
      try {
        const txResult = await runPaperQuestionFigureTx({
          actor: a,
          paperId: p.id,
          paperQuestionId: existingQ.id,
          expectedUpdatedAt: req.body.expectedUpdatedAt,
          clearStemFigure: req.body.clearStemFigure === true,
          mutateEntity: (entity, retired) => {
            const entityStructured = entity.structuredOptions ?? [];
            const entityLayout = entity.optionLayout ?? 'auto';
            const entityParts = entity.parts ?? [];
            if (req.body.partId) {
              const targetIdx = entityParts.findIndex((pt) => pt.id === req.body.partId);
              if (targetIdx < 0) {
                throw new HttpError(404, '指定小问不存在');
              }
              if (entityParts[targetIdx].kind !== 'choice') {
                return bad('仅选择题小问支持分选项独立配图');
              }
              const nextParts = entityParts.map((pt, idx) => {
                if (idx !== targetIdx) return pt;
                const res = applyOptionFigureUpdate({
                  structuredOptions: pt.structuredOptions,
                  optionsJson: [],
                  optionLayout: pt.optionLayout,
                  optionKey: normOptKey,
                  nextFigureKey,
                  clearSvg: true,
                });
                if (res.replacedKey) retired.add(res.replacedKey);
                return {
                  ...pt,
                  structuredOptions: res.structuredOptions,
                  optionLayout: res.optionLayout,
                };
              });
              const fp = computeQuestionFingerprint({
                kind: entity.kind,
                stemLatex: entity.stemLatex,
                structuredOptions: entityStructured,
                optionsJson: entity.optionsJson,
                parts: nextParts,
              });
              return {
                structuredOptions: entityStructured,
                optionsJson: entity.optionsJson,
                optionLayout: entityLayout,
                parts: nextParts,
                contentFingerprint: fp,
              };
            }

            if (entity.kind !== 'choice') {
              return bad('仅选择题支持分选项独立配图');
            }
            const res = applyOptionFigureUpdate({
              structuredOptions: entityStructured,
              optionsJson: entity.optionsJson,
              optionLayout: entityLayout,
              optionKey: normOptKey,
              nextFigureKey,
              clearSvg: true,
            });
            if (res.replacedKey) retired.add(res.replacedKey);
            const fp = computeQuestionFingerprint({
              kind: entity.kind,
              stemLatex: entity.stemLatex,
              structuredOptions: res.structuredOptions,
              optionsJson: res.optionsJson,
              parts: entityParts,
            });
            return {
              structuredOptions: res.structuredOptions,
              optionsJson: res.optionsJson,
              optionLayout: res.optionLayout,
              parts: entityParts,
              contentFingerprint: fp,
            };
          },
          afterUpdate: async (tx, updatedPq, stamp) => {
            const docPage = await ensurePaperDocumentPage(tx, {
              paperId: p.id,
              pageIndex: req.body.page,
              widthPx: pageDims.width,
              heightPx: pageDims.height,
              fullImageKey: pageKey('paper', p.id, req.body.page, 'full'),
              previewImageKey: pageKey('paper', p.id, req.body.page, 'preview'),
              at: stamp,
            });
            const optTargetType = req.body.partId ? 'part_option_figure' : 'option_figure';
            const optSubKey = req.body.partId ? `${req.body.partId}:${normOptKey}` : normOptKey;
            await upsertSpatialRegion(
              tx,
              {
                documentPageId: docPage.id,
                targetType: optTargetType,
                targetId: updatedPq.id,
                subKey: optSubKey,
                bboxNorm: req.body.bbox,
                rawReportedPage: req.body.page,
                cropImageKey: nextFigureKey,
                cropMode: 'option',
                origin: 'teacher_manual',
                verificationStatus: 'verified',
                verificationNote: '',
              },
              stamp,
            );
            if (updatedPq.questionId && updatedPq.questionId !== updatedPq.id) {
              await deleteSpatialRegionsForTargets(tx, [updatedPq.questionId], {
                targetType: optTargetType,
                subKey: optSubKey,
                paperId: p.id,
              });
            }
            if (req.body.clearStemFigure === true) {
              const stemTargets = [
                updatedPq.id,
                ...(updatedPq.questionId ? [updatedPq.questionId] : []),
              ];
              await deleteSpatialRegionsForTargets(tx, stemTargets, {
                targetType: 'question_stem_figure',
                paperId: p.id,
              });
            }
          },
        });
        saved = txResult.updated;
        retiredKeys = txResult.retiredKeys;
      } catch (err) {
        await storage.delete(nextFigureKey).catch(() => {});
        throw err;
      }

      if (retiredKeys.length > 0) {
        await cleanupRetiredQuestionFigureKeys(db, storage, retiredKeys).catch(() => {});
      }

      return stripEmbedding(saved);
    },
  );

  // 4. 清除单个选项配图（原子同步题库母题/镜像/错题，并清理无引用旧图）
  app.delete(
    prefix + '/papers/:paperId/questions/:qid/options/:optionKey/figure',
    {
      schema: {
        params: z.object({
          paperId: id,
          qid: id,
          optionKey: optionKeyParam,
        }),
        querystring: deleteOptionFigureQuery,
      },
    },
    async (req) => {
      const a = await teacher(req);
      const p = exists(await db.get('papers', req.params.paperId));
      own(a, p.ownerId);
      requireState(p.status === 'done', '试卷尚未完成');
      const existingQ = exists(await db.get('paperQuestions', req.params.qid));
      if (existingQ.paperId !== p.id) {
        throw new HttpError(404, '题目不存在');
      }
      const normOptKey = normalizeOptionKey(req.params.optionKey);
      if (!normOptKey) {
        return bad('选项标识无效');
      }

      const txResult = await runPaperQuestionFigureTx({
        actor: a,
        paperId: p.id,
        paperQuestionId: existingQ.id,
        expectedUpdatedAt: req.query.expectedUpdatedAt,
        mutateEntity: (entity, retired) => {
          const entityStructured = entity.structuredOptions ?? [];
          const entityLayout = entity.optionLayout ?? 'auto';
          const entityParts = entity.parts ?? [];
          if (req.query.partId) {
            const targetIdx = entityParts.findIndex((pt) => pt.id === req.query.partId);
            if (targetIdx < 0) {
              throw new HttpError(404, '指定小问不存在');
            }
            const nextParts = entityParts.map((pt, idx) => {
              if (idx !== targetIdx) return pt;
              const res = applyOptionFigureUpdate({
                structuredOptions: pt.structuredOptions,
                optionsJson: [],
                optionLayout: pt.optionLayout,
                optionKey: normOptKey,
                nextFigureKey: null,
                clearSvg: true,
              });
              if (res.replacedKey) retired.add(res.replacedKey);
              return {
                ...pt,
                structuredOptions: res.structuredOptions,
                optionLayout: res.optionLayout,
              };
            });
            const fp = computeQuestionFingerprint({
              kind: entity.kind,
              stemLatex: entity.stemLatex,
              structuredOptions: entityStructured,
              optionsJson: entity.optionsJson,
              parts: nextParts,
            });
            return {
              structuredOptions: entityStructured,
              optionsJson: entity.optionsJson,
              optionLayout: entityLayout,
              parts: nextParts,
              contentFingerprint: fp,
            };
          }

          const res = applyOptionFigureUpdate({
            structuredOptions: entityStructured,
            optionsJson: entity.optionsJson,
            optionLayout: entityLayout,
            optionKey: normOptKey,
            nextFigureKey: null,
            clearSvg: true,
          });
          if (res.replacedKey) retired.add(res.replacedKey);
          const fp = computeQuestionFingerprint({
            kind: entity.kind,
            stemLatex: entity.stemLatex,
            structuredOptions: res.structuredOptions,
            optionsJson: res.optionsJson,
            parts: entityParts,
          });
          return {
            structuredOptions: res.structuredOptions,
            optionsJson: res.optionsJson,
            optionLayout: res.optionLayout,
            parts: entityParts,
            contentFingerprint: fp,
          };
        },
        afterUpdate: async (tx, updatedPq) => {
          const optTargetType = req.query.partId ? 'part_option_figure' : 'option_figure';
          const optSubKey = req.query.partId ? `${req.query.partId}:${normOptKey}` : normOptKey;
          const targets = [
            updatedPq.id,
            ...(updatedPq.questionId ? [updatedPq.questionId] : []),
          ];
          await deleteSpatialRegionsForTargets(tx, targets, {
            targetType: optTargetType,
            subKey: optSubKey,
            paperId: p.id,
          });
        },
      });

      if (txResult.retiredKeys.length > 0) {
        await cleanupRetiredQuestionFigureKeys(db, storage, txResult.retiredKeys).catch(() => {});
      }

      return stripEmbedding(txResult.updated);
    },
  );

  // 5. 移除题目题干整图（用于从 in_stem_figure 拆分独立选项图后一键清除旧四联题干图，原子同步母题/兄弟镜像/错题并安全回收无引用旧图）
  app.delete(
    prefix + '/papers/:paperId/questions/:qid/figure',
    {
      schema: {
        params: z.object({
          paperId: id,
          qid: id,
        }),
        querystring: deleteStemFigureQuery,
      },
    },
    async (req) => {
      const a = await teacher(req);
      const p = exists(await db.get('papers', req.params.paperId));
      own(a, p.ownerId);
      requireState(p.status === 'done', '试卷尚未完成');
      const existingQ = exists(await db.get('paperQuestions', req.params.qid));
      if (existingQ.paperId !== p.id) {
        throw new HttpError(404, '题目不存在');
      }

      const txResult = await runPaperQuestionFigureTx({
        actor: a,
        paperId: p.id,
        paperQuestionId: existingQ.id,
        expectedUpdatedAt: req.query.expectedUpdatedAt,
        clearStemFigure: true,
        mutateEntity: (entity) => {
          const entityStructured = entity.structuredOptions ?? [];
          const entityLayout = entity.optionLayout ?? 'auto';
          const entityParts = entity.parts ?? [];
          const fp = computeQuestionFingerprint({
            kind: entity.kind,
            stemLatex: entity.stemLatex,
            structuredOptions: entityStructured,
            optionsJson: entity.optionsJson,
            parts: entityParts,
          });
          return {
            structuredOptions: entityStructured,
            optionsJson: entity.optionsJson,
            optionLayout: entityLayout,
            parts: entityParts,
            contentFingerprint: fp,
            clearStemFigure: true,
          };
        },
        afterUpdate: async (tx, updatedPq) => {
          const targets = [
            updatedPq.id,
            ...(updatedPq.questionId ? [updatedPq.questionId] : []),
          ];
          await deleteSpatialRegionsForTargets(tx, targets, {
            targetType: 'question_stem_figure',
            paperId: p.id,
          });
        },
      });

      if (txResult.retiredKeys.length > 0) {
        await cleanupRetiredQuestionFigureKeys(db, storage, txResult.retiredKeys).catch(() => {});
      }

      return stripEmbedding(txResult.updated);
    },
  );
}
