import { createHash, randomUUID } from 'node:crypto';
import { listIn, listLite } from '@hongbi/db';
import type { Repositories, SearchFilter } from '@hongbi/db';
import {
  LOCAL_EMBEDDING_SPACE,
  localTextEmbedding1536,
  normalizeLatexForSearch,
  sanitizeSvg,
} from '@hongbi/grading-core';
import type { StorageAdapter } from '@hongbi/grading-core';
import { paperTex } from '@hongbi/pi-grader';
import {
  alignCompositeMaxScore,
  computeQuestionFingerprint,
  createPoolQuestionInput,
  id,
  normalizeChoiceOptions,
  sumPartsMaxScore,
  updatePoolQuestionInput,
  z,
} from '@hongbi/schema';
import type {
  Entities,
  OptionLayout,
  PaperQuestion,
  PoolQuestion,
  QuestionPart,
  StructuredOption,
} from '@hongbi/schema';
import { byOrder, now } from '@hongbi/worker';
import type { Actor, Context } from './context.js';
import { bad, deny, exists, HttpError, one, prefix, requireState, stripEmbedding } from './context.js';
import { decodeImageByMagic } from './mistakes.js';
import { searchScored } from './search.js';

const POOL_FIGURE_MAX_BYTES = 6 * 1024 * 1024;
const IMAGE_MIME_EXT: Record<'image/jpeg' | 'image/png' | 'image/webp', string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

/**
 * 事务提交后安全清理不再被任何题池题、试卷题或错题引用的配图存储对象。
 */
export async function cleanupRetiredQuestionFigureKeys(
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
    if ((await db.list('questions', { figureImageKey: key })).length > 0) continue;
    if ((await db.list('paperQuestions', { figureImageKey: key })).length > 0) continue;
    if ((await db.list('mistakes', { figureImageKey: key })).length > 0) continue;
    await storage.delete(key).catch(() => {});
  }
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
 * 兼容复合题 parts[] 的整卷 XeLaTeX 渲染：无小问时 100% 透传 paperTex，有小问时完整输出母题与各小问。
 */
export function renderPaperFullLatex(
  title: string,
  questions: readonly Omit<PaperQuestion, 'embedding'>[],
): string {
  const expanded = questions.map((q) => {
    if (!q.parts || q.parts.length === 0) return q;
    const partStemBlocks = q.parts.map((part) => {
      const optLines =
        part.optionLayout === 'in_stem_figure'
          ? []
          : part.structuredOptions
              .filter((o) => o.contentLatex.trim().length > 0)
              .map((o) => `${o.key}. ${o.contentLatex}`);
      return [`(${part.partNo}) [${part.maxScore}分] ${part.stemLatex}`, ...optLines].join('\n');
    });
    const partAnswerBlocks = q.parts
      .filter((part) => part.answerLatex.trim().length > 0)
      .map((part) => `(${part.partNo}) ${part.answerLatex}`);
    const partAnalysisBlocks = q.parts
      .filter((part) => part.analysisLatex.trim().length > 0)
      .map((part) => `(${part.partNo}) ${part.analysisLatex}`);
    return {
      ...q,
      stemLatex: [q.stemLatex, ...partStemBlocks].filter(Boolean).join('\n\n'),
      answerLatex: [q.answerLatex, ...partAnswerBlocks].filter(Boolean).join('\n'),
      analysisLatex: [q.analysisLatex, ...partAnalysisBlocks].filter(Boolean).join('\n\n'),
    };
  });
  return paperTex(title, expanded);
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
    // 1. 学生个人错题直接关联该 questionId
    const directMistakes = await listLite(db, 'mistakes', { ownerId: student.id, questionId });
    if (directMistakes.length > 0) return true;

    // 找出绑定该 questionId 的 paperQuestions / paperItems（兼容尚未回填 questionId 的历史错题或答卷）
    const [linkedPqs, linkedPis] = await Promise.all([
      listLite(db, 'paperQuestions', { questionId }),
      db.list('paperItems', { questionId }),
    ]);
    const linkedPqIds = new Set(linkedPqs.map((pq) => pq.id));
    const linkedPiIds = new Set(linkedPis.map((pi) => pi.id));

    if (linkedPqIds.size > 0) {
      const studentMistakes = await listLite(db, 'mistakes', { ownerId: student.id });
      if (studentMistakes.some((m) => m.paperQuestionId && linkedPqIds.has(m.paperQuestionId))) {
        return true;
      }
    }

    // 2. 学生已发布批次或已返还作业答卷中包含该题
    const subs = await db.list('submissions', { studentId: student.id });
    if (subs.length === 0) return false;
    const [batches, asSubs] = await Promise.all([
      listIn(
        db,
        'batches',
        'id',
        subs.map((s) => s.batchId),
      ),
      db.list('assignmentSubmissions', { studentId: student.id }),
    ]);
    const publishedBatchIds = new Set(batches.filter((b) => b.published).map((b) => b.id));
    const returnedSubIds = new Set(
      asSubs.filter((as) => as.state === 'returned' && as.submissionId).map((as) => as.submissionId!),
    );
    const visibleSubIds = subs
      .filter((s) => publishedBatchIds.has(s.batchId) || returnedSubIds.has(s.id))
      .map((s) => s.id);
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

      if (q && q.length > 0) {
        const filter: SearchFilter = {
          ownerId: targetOwnerId,
          ...(poolStatus && poolStatus !== 'all' ? { poolStatus } : {}),
          ...(kind ? { kind } : {}),
          ...(subject ? { subject } : {}),
        };
        const fetchLimit = Math.min(100, offset + limit);
        const scored = await searchScored(ctx, 'questions', filter, {
          q,
          mode,
          limit: fetchLimit,
        });
        const items = scored.slice(offset, offset + limit).map(({ row, matchMeta }) => ({
          ...stripEmbedding(row),
          matchMeta,
        }));
        return { items, total: scored.length };
      }

      const listFilter: Partial<Entities['questions']> = {
        ownerId: targetOwnerId,
        ...(poolStatus && poolStatus !== 'all' ? { poolStatus } : {}),
        ...(kind ? { kind } : {}),
        ...(subject ? { subject } : {}),
      };
      const rows = (await listLite(db, 'questions', listFilter))
        .filter((row) => (poolStatus ? true : row.poolStatus !== 'incomplete'))
        .sort((x, y) => y.updatedAt.localeCompare(x.updatedAt) || x.id.localeCompare(y.id));

      return {
        items: rows.slice(offset, offset + limit).map(stripEmbedding),
        total: rows.length,
      };
    },
  );

  app.get(prefix + '/questions/:id', { schema: { params: one } }, async (req) => {
    const a = await teacher(req);
    const q = exists(await db.get('questions', req.params.id));
    own(a, q.ownerId);
    const paperItems = await db.list('paperItems', { questionId: q.id });
    const paperRows = await listIn(
      db,
      'papers',
      'id',
      paperItems.map((pi) => pi.paperId),
    );
    const paperById = new Map(paperRows.map((p) => [p.id, p]));
    const papers = paperItems
      .sort((x, y) => x.createdAt.localeCompare(y.createdAt) || x.orderIndex - y.orderIndex)
      .map((pi) => {
        const p = paperById.get(pi.paperId);
        if (!p) return null;
        return {
          paperId: p.id,
          title: p.title,
          no: pi.no,
          maxScore: pi.maxScore,
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
    return {
      ...stripEmbedding(q),
      papers,
    };
  });

  app.get(prefix + '/questions/:id/figure', { schema: { params: one } }, async (req, reply) => {
    const a = await auth(req);
    const q = exists(await db.get('questions', req.params.id));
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

  app.post(prefix + '/questions', { schema: { body: createPoolQuestionInput } }, async (req, reply) => {
    const a = await teacher(req);
    const { inlineFigure, deduplicate, ...fields } = req.body;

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

    if (inlineFigure) {
      limitUpload(a.id);
      const decoded = decodeImageByMagic(inlineFigure.data, POOL_FIGURE_MAX_BYTES);
      const ext = IMAGE_MIME_EXT[decoded.mime];
      uploadedFigureKey = `questions/${qid}/figures/${randomUUID()}.${ext}`;
      decodedFigureBuf = decoded.buf;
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

    if (deduplicate && normalized.contentFingerprint) {
      const existingList = await listLite(db, 'questions', {
        ownerId: a.id,
        contentFingerprint: normalized.contentFingerprint,
      });
      const reusable = existingList.find((q) => q.poolStatus !== 'incomplete');
      if (reusable) {
        return reply.code(200).send({
          question: stripEmbedding(reusable),
          reused: true,
        });
      }
    }

    const autoLocalEmbed = await resolveAutoLocalEmbed(a.id);
    if (uploadedFigureKey && decodedFigureBuf) {
      await storage.put(uploadedFigureKey, decodedFigureBuf);
    }

    try {
      const result = await db.transaction(async (tx) => {
        if (deduplicate && normalized.contentFingerprint) {
          const existingList = await listLite(tx, 'questions', {
            ownerId: a.id,
            contentFingerprint: normalized.contentFingerprint,
          });
          const reusable = existingList.find((q) => q.poolStatus !== 'incomplete');
          if (reusable) {
            return { question: reusable, reused: true as const };
          }
        }
        if (fields.variantOfId) {
          const parent = exists(await tx.get('questions', fields.variantOfId));
          own(a, parent.ownerId);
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
    { schema: { params: one, body: updatePoolQuestionInput } },
    async (req) => {
      const a = await teacher(req);
      const pre = exists(await db.get('questions', req.params.id));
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
        const txOutcome = await db.transaction(async (tx) => {
          const live = exists(await tx.lock('questions', pre.id));
          own(a, live.ownerId);

          const nextKind = patch.kind ?? live.kind;
          const nextParts = patch.parts ?? live.parts;
          const nextDefaultMaxScore = patch.defaultMaxScore ?? live.defaultMaxScore;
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

          // 决定用于规范化的选项输入：若调用方显式传了 structuredOptions 或 optionsJson，以显式传入为准
          const optsInput =
            patch.structuredOptions !== undefined
              ? {
                  structuredOptions: patch.structuredOptions,
                  optionsJson: patch.optionsJson,
                }
              : patch.optionsJson !== undefined
                ? {
                    structuredOptions: undefined,
                    optionsJson: patch.optionsJson,
                  }
                : {
                    structuredOptions: live.structuredOptions,
                    optionsJson: live.optionsJson,
                  };

          const normalized = normalizeQuestionContent({
            kind: nextKind,
            stemLatex: patch.stemLatex ?? live.stemLatex,
            optionsJson: optsInput.optionsJson,
            structuredOptions: optsInput.structuredOptions,
            optionLayout: patch.optionLayout ?? live.optionLayout,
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
          const stamp = now();

          if (editMode === 'fork_variant') {
            let reboundItem: Entities['paperItems'] | null = null;
            if (rebindPaperItemId) {
              const pi = exists(await tx.lock('paperItems', rebindPaperItemId));
              own(a, pi.ownerId);
              if (pi.questionId !== live.id) {
                bad('指定试卷槽位未绑定当前题目');
              }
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
              await tx.put('paperItems', {
                ...reboundItem,
                questionId: newQuestion.id,
                updatedAt: stamp,
              });
              await tx.put('questions', {
                ...live,
                usageCount: Math.max(0, live.usageCount - 1),
                updatedAt: stamp,
              });
              const mirrorById = await tx.get('paperQuestions', reboundItem.id);
              const mirrorPq =
                mirrorById ??
                (await tx.list('paperQuestions', { paperId: reboundItem.paperId })).find(
                  (pq) => pq.no === reboundItem!.no,
                );
              if (mirrorPq) {
                await tx.put('paperQuestions', {
                  ...mirrorPq,
                  questionId: newQuestion.id,
                  kind: newQuestion.kind,
                  stemLatex: newQuestion.stemLatex,
                  optionsJson: newQuestion.optionsJson,
                  structuredOptions: newQuestion.structuredOptions,
                  optionLayout: newQuestion.optionLayout,
                  parts: applyPartScoresOverride(newQuestion.parts, reboundItem.partScoresOverride),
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
                  rubric: reboundItem.rubricOverride ?? newQuestion.rubric,
                  normalizedText: newQuestion.normalizedText,
                  embedding: newQuestion.embedding,
                  embeddingSpace: newQuestion.embeddingSpace,
                  updatedAt: stamp,
                });
                const livePaper = await tx.lock('papers', reboundItem.paperId);
                if (livePaper) {
                  const paperQs = (await tx.list('paperQuestions', { paperId: livePaper.id })).sort(byOrder);
                  await tx.put('papers', {
                    ...livePaper,
                    fullLatex: renderPaperFullLatex(livePaper.title, paperQs),
                    updatedAt: stamp,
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

          // editMode === 'errata': 原地勘误/净图升级，全站同步 paper_questions 与 mistakes
          const retired = new Set<string>();
          if (live.figureImageKey && live.figureImageKey !== nextFigureImageKey) {
            retired.add(live.figureImageKey);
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

          const [linkedItems, linkedPqs, linkedMistakesByQ] = await Promise.all([
            tx.list('paperItems', { questionId: live.id }),
            tx.list('paperQuestions', { questionId: live.id }),
            tx.list('mistakes', { questionId: live.id }),
          ]);
          const itemById = new Map(linkedItems.map((pi) => [pi.id, pi]));
          const affectedPaperIds = new Set<string>();

          for (const pq of linkedPqs) {
            const slot = itemById.get(pq.id);
            if (pq.figureImageKey && pq.figureImageKey !== updated.figureImageKey) {
              retired.add(pq.figureImageKey);
            }
            await tx.put('paperQuestions', {
              ...pq,
              kind: updated.kind,
              stemLatex: updated.stemLatex,
              optionsJson: updated.optionsJson,
              structuredOptions: updated.structuredOptions,
              optionLayout: updated.optionLayout,
              parts: applyPartScoresOverride(updated.parts, slot?.partScoresOverride),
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
              updatedAt: stamp,
            });
            affectedPaperIds.add(pq.paperId);
          }

          for (const pid of [...affectedPaperIds].sort()) {
            const livePaper = await tx.lock('papers', pid);
            if (!livePaper) continue;
            const paperQs = (await tx.list('paperQuestions', { paperId: pid })).sort(byOrder);
            await tx.put('papers', {
              ...livePaper,
              fullLatex: renderPaperFullLatex(livePaper.title, paperQs),
              updatedAt: stamp,
            });
          }

          const linkedPqIds = linkedPqs.map((pq) => pq.id);
          const linkedMistakesByPq =
            linkedPqIds.length > 0 ? await listIn(tx, 'mistakes', 'paperQuestionId', linkedPqIds) : [];
          const mistakeMap = new Map<string, Entities['mistakes']>();
          for (const m of [...linkedMistakesByQ, ...linkedMistakesByPq]) {
            mistakeMap.set(m.id, m);
          }
          for (const m of mistakeMap.values()) {
            if (m.figureImageKey && m.figureImageKey !== updated.figureImageKey) {
              retired.add(m.figureImageKey);
            }
            await tx.put('mistakes', {
              ...m,
              questionId: updated.id,
              stemLatex: updated.stemLatex,
              analysisLatex: updated.analysisLatex,
              figureSvg: updated.figureSvg,
              figureImageKey: updated.figureImageKey,
              figureMode: updated.figureMode,
              normalizedText: updated.normalizedText,
              updatedAt: stamp,
            });
          }

          return {
            question: updated,
            forked: false as const,
            retiredKeys: [...retired],
          };
        });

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
        updatedAt: now(),
      });
    });
    return stripEmbedding(updated);
  });

  app.delete(prefix + '/questions/:id', { schema: { params: one } }, async (req, reply) => {
    const a = await teacher(req);
    const retiredFigureKey = await db.transaction(async (tx) => {
      const live = exists(await tx.lock('questions', req.params.id));
      own(a, live.ownerId);
      const refs = await tx.list('paperItems', { questionId: live.id });
      if (refs.length > 0) {
        throw new HttpError(409, '该题目已被试卷引用，请先从关联试卷中移除后再删除');
      }
      await tx.remove('questions', live.id);
      return live.figureImageKey;
    });
    if (retiredFigureKey) {
      await cleanupRetiredQuestionFigureKeys(db, storage, [retiredFigureKey]).catch(() => {});
    }
    return reply.code(204).send();
  });
}
