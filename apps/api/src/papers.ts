import { createHash, randomUUID } from 'node:crypto';
import { countRows, listIn, listLite } from '@hongbi/db';
import {
  DOCUMENT_BYTES,
  LOCAL_EMBEDDING_SPACE,
  localTextEmbedding1536,
  pageKey,
} from '@hongbi/grading-core';
import {
  comparePaperQuestionNos,
  extractPaperFromDocxText,
  extractSingleQuestion,
  getBuiltinPromptTemplate,
  hasNaturalQuestionOrder,
  inferMergedQuestionNo,
  isBuiltinPromptId,
  mergeQuestionStemsSmart,
  mergeSubquestionBlocksSmart,
  normalizeVisionImage,
  parseDocxQuestionsLocally,
  prepareQuestion,
  readImageDimensions,
  sortQuestionsNaturally,
} from '@hongbi/pi-grader';
import type { PreparedDocxQuestion } from '@hongbi/pi-grader';
import {
  alignCompositeMaxScore,
  allocateUniqueIds,
  assemblePaperInput,
  createPaper,
  DOCX_MIME,
  id,
  importDocxPaperInput,
  inlineFigureImageInput,
  mergePaperQuestionsInput,
  normalizeChoiceOptions,
  normalizeQuestionNo,
  paperPatch,
  poolQuestionReference,
  sameQuestionSolution,
  questionFields,
  questionInput,
  recognizeQuestionInput,
  recropPaperQuestionFigureInput,
  redrawQuestionFigureInput,
  scalePartScores,
  splitPaperQuestionInput,
  sumPartsMaxScore,
  z,
} from '@hongbi/schema';
import type { Entities, PaperQuestion, PaperSourceAsset, PoolQuestion, QuestionPart, Submission } from '@hongbi/schema';
import {
  byOrder,
  collectQuestionFigureKeys,
  cropPageFigure,
  deleteDocumentPagesForOwner,
  deleteSpatialRegionsForTargets,
  ensurePaperDocumentPage,
  findPreferredPaperPageForQuestion,
  isAutoDraftPaper,
  ModelConfigurationError,
  now,
  pruneStaleSpatialRegionsForQuestion,
  upsertSpatialRegion,
} from '@hongbi/worker';
import type { Repositories } from '@hongbi/db';
import type { Actor, Context } from './context.js';
import {
  bad,
  contentDispositionAttachment,
  deny,
  exists,
  HttpError,
  IMAGE_JSON_BODY_LIMIT,
  LEGACY_UPLOAD_JSON_BODY_LIMIT,
  one,
  parseOptionalBody,
  prefix,
  requireState,
  stripEmbedding,
} from './context.js';
import { removeFiles, saveUploads, streamEvents } from './assets.js';
import { parseMultipartUpload, persistStagedUploads } from './multipart-upload.js';
import { lockLinkedMistakes } from './linked-mistakes.js';
import {
  assertPaperIdleForMerge,
  assertPaperIdleForSplit,
  assertSlotsUnusedForMerge,
  lockPaperBatches,
} from './variant-rebind.js';
import { createInteractiveAbortSignal, decodeImageByMagic } from './mistakes.js';
import {
  lockAndValidatePromptTemplateId,
  validatePromptTemplateId,
  withLockedDefaultPrompt,
} from './prompts.js';
import {
  applyPartScoresOverride,
  cleanupRetiredQuestionFigureKeys,
  isQuestionFigureMatching,
  lockPapersAndQuestion,
  normalizeQuestionContent,
  questionVersion,
  redrawQuestionDiagramCore,
  renderPaperFullLatex,
  renderPaperMarkdown,
  resolveCompositeSlotScores,
  resolvePatchOptionsInput,
  syncLinkedMistakesForQuestion,
  syncPoolQuestionToPapersAndMistakes,
  validateSubFigureImageKeys,
  withLockOrderRetry,
} from './questions.js';
import { buildHybridScored, searchBody, searchScored } from './search.js';
import {
  assertExpectedUpdatedAt,
  compareLockId,
  guardPaperDeletion,
  lockPaperForDeletion,
  nextUpdatedAt,
} from './deletion-guards.js';
import {
  buildExportBundle,
  createExportRateLimiter,
  inspectPaperExportPreflight,
  stripPaperAnswersForJson,
} from './paper-export.js';

const RECOGNIZE_QUESTION_TIMEOUT_MS = 60_000;
const RECOGNIZE_IMAGE_MAX_BYTES = 6 * 1024 * 1024;
const DOCX_IMPORT_MAX_BYTES = 15_000_000;
const IMAGE_MIME_EXT: Record<'image/jpeg' | 'image/png' | 'image/webp', string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

export function paperRoutes(ctx: Context) {
  const { app, teacher, own, workflow, enqueue, checkAiLimit, limitAi, limitUpload, recordAiUsage } = ctx,
    { db, storage, events } = workflow.deps;
  const limitExport = createExportRateLimiter();
  async function read(a: Actor, id: string) {
    const p = exists(await db.get('papers', id));
    own(a, p.ownerId);
    return p;
  }
  const questions = async (paperId: string) =>
    (await listLite(db, 'paperQuestions', { paperId })).sort(byOrder).map(stripEmbedding);

  async function refreshQuestionUsage(
    tx: Repositories,
    questionIds: Iterable<string | null | undefined>,
    stamp: string,
    prelocked?: ReadonlyMap<string, PoolQuestion>,
  ) {
    const ids = [...new Set(questionIds)].filter((id): id is string => Boolean(id)).sort(compareLockId);
    if (!ids.length) return;
    const locked = [];
    for (const qid of ids) {
      const q = prelocked?.get(qid) ?? (await tx.lock('questions', qid));
      if (q) locked.push(q);
    }
    const counts = await tx.questionUsageCounts(ids);
    for (const q of locked) {
      const nextCount = counts.get(q.id) ?? 0;
      if (nextCount !== q.usageCount) {
        await tx.put('questions', {
          ...q,
          usageCount: nextCount,
          updatedAt: nextUpdatedAt(q.updatedAt, stamp),
        });
      }
    }
  }

  async function syncPaperItemOrder(
    tx: Repositories,
    paperId: string,
    orderedPqs: readonly PaperQuestion[],
    stamp: string,
  ) {
    const items = await tx.list('paperItems', { paperId });
    if (items.length === 0) return;
    const itemById = new Map(items.map((pi) => [pi.id, pi]));
    for (const pq of orderedPqs) {
      const pi = itemById.get(pq.id);
      if (pi && pi.orderIndex !== pq.orderIndex) {
        await tx.put('paperItems', { ...pi, orderIndex: pq.orderIndex, updatedAt: stamp });
      }
    }
  }

  async function writeSlot(
    tx: Repositories,
    p: Pick<Entities['papers'], 'id' | 'ownerId'>,
    slot: { q: PoolQuestion; no: string; orderIndex: number; maxScore: number; partScoresOverride: Record<string, number> | null },
    at: string,
    figureImageKey = slot.q.figureImageKey,
  ) {
    const { q } = slot;
    const slotId = randomUUID();
    await tx.put('paperItems', {
      id: slotId,
      paperId: p.id,
      questionId: q.id,
      ownerId: p.ownerId,
      orderIndex: slot.orderIndex,
      no: slot.no,
      maxScore: slot.maxScore,
      partScoresOverride: slot.partScoresOverride,
      rubricOverride: null,
      createdAt: at,
      updatedAt: at,
    });
    return tx.put('paperQuestions', {
      id: slotId,
      paperId: p.id,
      questionId: q.id,
      ownerId: p.ownerId,
      orderIndex: slot.orderIndex,
      no: slot.no,
      kind: q.kind,
      maxScore: slot.maxScore,
      stemLatex: q.stemLatex,
      optionsJson: q.optionsJson,
      structuredOptions: q.structuredOptions,
      optionLayout: q.optionLayout,
      parts: applyPartScoresOverride(q.parts, slot.partScoresOverride),
      answerLatex: q.answerLatex,
      analysisLatex: q.analysisLatex,
      answerSource: q.answerSource,
      figureKind: q.figureKind,
      diagramSpec: q.diagramSpec,
      figureSvg: q.figureSvg,
      figureTikz: q.figureTikz,
      figureCaption: q.figureCaption,
      figureImageKey,
      figureMode: q.figureMode,
      knowledgePoints: q.knowledgePoints,
      rubric: q.rubric,
      normalizedText: q.normalizedText,
      embedding: q.embedding,
      embeddingSpace: q.embeddingSpace,
      createdAt: at,
      updatedAt: at,
    });
  }

  async function findOrCreatePoolQuestion(
    tx: Repositories,
    args: {
      preferredId?: string;
      matchSolution?: boolean;
      ownerId: string;
      subject: string;
      sourceKind: 'library' | 'draft';
      kind: PoolQuestion['kind'];
      maxScore: number;
      stemLatex: string;
      optionsJson: string[];
      structuredOptions: PoolQuestion['structuredOptions'];
      optionLayout: PoolQuestion['optionLayout'];
      parts: PoolQuestion['parts'];
      answerLatex: string;
      analysisLatex: string;
      answerSource: PoolQuestion['answerSource'];
      figureKind: PoolQuestion['figureKind'];
      diagramSpec: PoolQuestion['diagramSpec'];
      figureSvg: string | null;
      figureTikz: string | null;
      figureCaption: string | null;
      figureImageKey: string | null;
      figureBytesSha256?: string | null;
      figureBytesSha256ByKey?: ReadonlyMap<string, string>;
      figureMode: PoolQuestion['figureMode'];
      knowledgePoints: string[];
      rubric: PoolQuestion['rubric'];
      contentFingerprint: string;
      normalizedText: string;
      embedding: number[] | null;
      embeddingSpace: string;
      at: string;
      prelocked?: Map<string, PoolQuestion>;
    },
  ): Promise<{ question: PoolQuestion; reused: boolean }> {
    if (args.contentFingerprint) {
      const candidates = args.prelocked
        ? [...args.prelocked.values()].filter(
            (c) => c.ownerId === args.ownerId && c.contentFingerprint === args.contentFingerprint,
          )
        : await listLite(tx, 'questions', {
            ownerId: args.ownerId,
            contentFingerprint: args.contentFingerprint,
          });
      for (const c of candidates) {
        if (c.poolStatus !== 'verified') continue;
        if (args.matchSolution && !sameQuestionSolution(c, args)) continue;
        const figMatched = await isQuestionFigureMatching(
          c,
          {
            figureImageKey: args.figureImageKey,
            figureSvg: args.figureSvg,
            figureTikz: args.figureTikz,
            figureBytesSha256: args.figureBytesSha256,
            structuredOptions: args.structuredOptions,
            parts: args.parts,
            figureBytesSha256ByKey: args.figureBytesSha256ByKey,
          },
          storage,
        );
        if (!figMatched) continue;
        const locked = args.prelocked ? args.prelocked.get(c.id) : await tx.lock('questions', c.id);
        if (locked) {
          if (args.matchSolution && questionVersion(locked) !== questionVersion(c)) continue;
          const bumped = await tx.put('questions', {
            ...locked,
            usageCount: locked.usageCount + 1,
            updatedAt: nextUpdatedAt(locked.updatedAt, args.at),
          });
          args.prelocked?.set(bumped.id, bumped);
          return { question: bumped, reused: true };
        }
      }
    }
    const created = await tx.put('questions', {
      id: args.preferredId ?? randomUUID(),
      ownerId: args.ownerId,
      poolStatus: args.sourceKind === 'draft' ? 'candidate' : 'verified',
      subject: args.subject,
      kind: args.kind,
      defaultMaxScore: args.maxScore,
      stemLatex: args.stemLatex,
      optionsJson: args.optionsJson,
      structuredOptions: args.structuredOptions,
      optionLayout: args.optionLayout,
      parts: args.parts,
      answerLatex: args.answerLatex,
      analysisLatex: args.analysisLatex,
      answerSource: args.answerSource,
      figureKind: args.figureKind,
      diagramSpec: args.diagramSpec,
      figureSvg: args.figureSvg,
      figureTikz: args.figureTikz,
      figureCaption: args.figureCaption,
      figureImageKey: args.figureImageKey,
      figureMode: args.figureMode,
      knowledgePoints: args.knowledgePoints,
      rubric: args.rubric,
      contentFingerprint: args.contentFingerprint,
      variantOfId: null,
      usageCount: 1,
      normalizedText: args.normalizedText,
      embedding: args.embedding,
      embeddingSpace: args.embeddingSpace,
      createdAt: args.at,
      updatedAt: args.at,
    });
    args.prelocked?.set(created.id, created);
    return { question: created, reused: false };
  }
  app.get(
    prefix + '/papers/summary',
    { schema: { querystring: z.object({ sourceKind: z.enum(['library', 'draft', 'all']).optional() }) } },
    async (req) => {
      const a = await teacher(req);
      return db.paperListSummaries(a.role === 'admin' ? undefined : a.id, req.query.sourceKind);
    },
  );
  app.get(
    prefix + '/papers',
    {
      schema: {
        querystring: z.object({
          sourceKind: z.enum(['library', 'draft', 'all']).optional(),
        }),
      },
    },
    async (req) => {
      const a = await teacher(req);
      const { sourceKind } = req.query;
      const filter = {
        ...(a.role === 'admin' ? {} : { ownerId: a.id }),
        ...(sourceKind && sourceKind !== 'all' ? { sourceKind } : {}),
      };
      const papers = await db.list('papers', filter);
      if (sourceKind === 'all') return papers;
      return papers.filter((p) => !isAutoDraftPaper(p));
    },
  );
  const createPaperMetaSchema = createPaper.omit({ sourceFiles: true, answerFiles: true });
  app.post(prefix + '/papers', { bodyLimit: LEGACY_UPLOAD_JSON_BODY_LIMIT }, async (req, reply) => {
    const a = await teacher(req);
    let title: string;
    let subject: string;
    let promptTemplateId: string | null | undefined;
    let sourceCount: number;
    let cleanupStaged: (() => Promise<void>) | undefined;
    let persistUploadedFiles: (pid: string) => Promise<Submission['sourceFiles']>;

    if (req.isMultipart()) {
      checkAiLimit(a.id);
      limitUpload(a.id);
      const staged = await parseMultipartUpload(req, {
        metaSchema: createPaperMetaSchema,
        fileFields: {
          sourceFiles: { min: 1, max: 40 },
          answerFiles: { min: 0, max: 40 },
        },
        maxTotalFiles: 40,
      });
      cleanupStaged = staged.cleanup;
      ({ title, subject, promptTemplateId } = staged.meta);
      const stagedSources = staged.filesByField.sourceFiles;
      const stagedAnswers = staged.filesByField.answerFiles;
      sourceCount = stagedSources.length;
      persistUploadedFiles = (pid) =>
        persistStagedUploads(storage, [...stagedSources, ...stagedAnswers], 'originals/paper/' + pid);
    } else {
      const body = createPaper.parse(req.body);
      limitUpload(a.id);
      ({ title, subject, promptTemplateId } = body);
      sourceCount = body.sourceFiles.length;
      persistUploadedFiles = (pid) =>
        saveUploads(storage, [...body.sourceFiles, ...body.answerFiles], 'originals/paper/' + pid);
    }

    try {
      if (promptTemplateId !== undefined && promptTemplateId !== null) {
        await validatePromptTemplateId(db, a.id, 'extract_paper', promptTemplateId);
      }
      limitAi(a.id);
      const pid = randomUUID(),
        at = now();
      const files = await persistUploadedFiles(pid);
      await cleanupStaged?.();
      const n = sourceCount;
      const persistPaper =
        promptTemplateId !== undefined
          ? db.transaction(async (tx) => {
              if (promptTemplateId !== null) {
                await lockAndValidatePromptTemplateId(tx, a.id, 'extract_paper', promptTemplateId);
              }
              return tx.put('papers', {
                id: pid,
                ownerId: a.id,
                title,
                subject,
                promptTemplateId,
                sourceFiles: files.slice(0, n),
                answerFiles: files.slice(n),
                createdAt: at,
                updatedAt: at,
              });
            })
          : withLockedDefaultPrompt(
              db,
              a.id,
              'extract_paper',
              a.prefs.defaultExtractPromptId,
              async (tx, resolvedPromptTemplateId) =>
                tx.put('papers', {
                  id: pid,
                  ownerId: a.id,
                  title,
                  subject,
                  promptTemplateId: resolvedPromptTemplateId,
                  sourceFiles: files.slice(0, n),
                  answerFiles: files.slice(n),
                  createdAt: at,
                  updatedAt: at,
                }),
            );
      const p = await persistPaper.catch(async (e) => {
        await removeFiles(storage, files);
        throw e;
      });
      await workflow.paperEvent(p);
      await enqueue({ type: 'extract_paper', id: pid });
      return reply.code(201).send(p);
    } finally {
      await cleanupStaged?.();
    }
  });
  app.post(
    prefix + '/papers/assemble',
    { schema: { body: assemblePaperInput } },
    async (req, reply) => {
      const a = await teacher(req);
      const { title, subject, items } = req.body;
      const pid = randomUUID();
      const at = now();

      const assembled = await db.transaction(async (tx) => {
        const uniqueQids = [...new Set(items.map((item) => item.questionId))].sort(compareLockId);
        const questionById = new Map<string, PoolQuestion>();
        for (const qid of uniqueQids) {
          const q = exists(await tx.lock('questions', qid));
          if (q.ownerId !== a.id) deny();
          questionById.set(qid, q);
        }

        const seenNos = new Set<string>();
        const resolvedSlots = items.map((item, idx) => {
          const q = questionById.get(item.questionId)!;
          const no = item.no?.trim() || String(idx + 1);
          const normNo = normalizeQuestionNo(no);
          if (seenNos.has(normNo)) {
            bad(`题号「${no}」重复`);
          }
          seenNos.add(normNo);

          const { maxScore, partScoresOverride } = resolveCompositeSlotScores(
            q.parts,
            q.defaultMaxScore,
            item.maxScore,
            item.partScoresOverride,
          );

          return { q, no, maxScore, partScoresOverride, orderIndex: idx };
        });

        await tx.put('papers', {
          id: pid,
          ownerId: a.id,
          title,
          subject: subject.trim(),
          sourceKind: 'library',
          promptTemplateId: null,
          sourceFiles: [],
          answerFiles: [],
          status: 'done',
          pageCount: 0,
          progressText: '已从题池组卷',
          fullLatex: '',
          createdAt: at,
          updatedAt: at,
        });

        const usageIncrements = new Map<string, number>();
        const savedQuestions: PaperQuestion[] = [];
        for (const slot of resolvedSlots) {
          const { q } = slot;
          usageIncrements.set(q.id, (usageIncrements.get(q.id) ?? 0) + 1);
          const pq = await writeSlot(tx, { id: pid, ownerId: a.id }, slot, at);
          savedQuestions.push(pq);
        }

        for (const [qid, inc] of usageIncrements.entries()) {
          const q = questionById.get(qid)!;
          await tx.put('questions', {
            ...q,
            usageCount: q.usageCount + inc,
            updatedAt: nextUpdatedAt(q.updatedAt, at),
          });
        }

        const finalPaper = await tx.put('papers', {
          id: pid,
          ownerId: a.id,
          title,
          subject: subject.trim(),
          sourceKind: 'library',
          promptTemplateId: null,
          sourceFiles: [],
          answerFiles: [],
          status: 'done',
          pageCount: 0,
          progressText: '已从题池组卷',
          fullLatex: renderPaperFullLatex(title, savedQuestions),
          createdAt: at,
          updatedAt: at,
        });

        return { paper: finalPaper, questions: savedQuestions };
      });

      return reply.code(201).send({
        paper: assembled.paper,
        questions: assembled.questions.map(stripEmbedding),
      });
    },
  );
  app.post(
    prefix + '/papers/import-docx',
    { bodyLimit: LEGACY_UPLOAD_JSON_BODY_LIMIT, schema: { body: importDocxPaperInput } },
    async (req, reply) => {
      const a = await teacher(req);
      limitUpload(a.id);

      const docxBuf = Buffer.from(req.body.docx.data, 'base64');
      if (docxBuf.length === 0 || docxBuf.length > DOCX_IMPORT_MAX_BYTES) {
        bad('Word (.docx) 文件为空或超过 15 MB 大小限制');
      }
      let answerBuf: Buffer | null = null;
      if (req.body.answerDocx) {
        answerBuf = Buffer.from(req.body.answerDocx.data, 'base64');
        if (answerBuf.length === 0 || answerBuf.length > DOCX_IMPORT_MAX_BYTES) {
          bad('参考答案 Word (.docx) 文件为空或超过 15 MB 大小限制');
        }
      }

      if (req.body.promptTemplateId !== undefined && req.body.promptTemplateId !== null) {
        await validatePromptTemplateId(db, a.id, 'extract_paper', req.body.promptTemplateId);
      }

      const { signal, clientSignal, timeoutSignal, cleanup } = createInteractiveAbortSignal(
        req,
        reply,
        180_000,
      );
      const assertNotAborted = () => {
        if (timeoutSignal.aborted) throw new HttpError(504, 'Word (.docx) 导入超时，请重试');
        if (clientSignal.aborted || req.raw.aborted || reply.raw.destroyed) {
          throw new HttpError(499, '客户端已取消导入');
        }
      };

      try {
        assertNotAborted();
        const extracted = await workflow.deps.py.extractDocx(docxBuf, signal).catch((err) => {
          assertNotAborted();
          throw new HttpError(400, '无法解析该 Word (.docx) 文件，请确认文件完整未加密');
        });
        assertNotAborted();
        if (!extracted.text.trim() && extracted.images.length === 0) {
          bad('Word 文件内容为空，未识别到可导入的题目文本');
        }

        let answerExtractedText: string | undefined;
        if (answerBuf) {
          const ansOut = await workflow.deps.py.extractDocx(answerBuf, signal).catch(() => {
            assertNotAborted();
            throw new HttpError(400, '无法解析参考答案 Word (.docx) 文件，请确认文件完整未加密');
          });
          assertNotAborted();
          answerExtractedText = ansOut.text;
        }

        const availableImageIds = extracted.images.map((img) => img.id);
        const imageById = new Map(extracted.images.map((img) => [img.id, img]));

        let mode: 'ai' | 'local' = 'local';
        let notice: string | null = null;
        let parsedQuestions: PreparedDocxQuestion[];

        if (req.body.useAi) {
          let modelCfg: Awaited<ReturnType<typeof workflow.model>> | null = null;
          try {
            modelCfg = await workflow.model(a.id, null, 'paper');
          } catch (err) {
            if (err instanceof ModelConfigurationError) {
              modelCfg = null;
            } else {
              throw err;
            }
          }
          assertNotAborted();
          if (!modelCfg) {
            mode = 'local';
            notice = '当前未配置 AI 引擎，已使用本地规则零 Token 自动拆题';
            parsedQuestions = parseDocxQuestionsLocally(extracted.text, answerExtractedText, availableImageIds);
          } else {
            limitAi(a.id);
            let promptBody: string | undefined;
            const requestedPromptId = req.body.promptTemplateId ?? a.prefs.defaultExtractPromptId ?? null;
            if (requestedPromptId) {
              const builtin = getBuiltinPromptTemplate(requestedPromptId);
              if (builtin && builtin.scope === 'extract_paper') {
                promptBody = builtin.body;
              } else {
                const custom = await db.get('promptTemplates', requestedPromptId);
                if (custom && custom.ownerId === a.id && custom.scope === 'extract_paper') {
                  promptBody = custom.body;
                }
              }
            }
            assertNotAborted();
            try {
              parsedQuestions = await extractPaperFromDocxText({
                ask: workflow.client(modelCfg),
                text: extracted.text,
                answerText: answerExtractedText,
                availableImageIds,
                promptBody,
                signal,
                onMeta: (meta) => {
                  recordAiUsage(a.id, meta);
                  workflow.deps.onAiUsage?.(a.id, meta, 'extract_paper');
                },
              });
            } catch (err) {
              assertNotAborted();
              throw err;
            }
            mode = 'ai';
          }
        } else {
          mode = 'local';
          parsedQuestions = parseDocxQuestionsLocally(extracted.text, answerExtractedText, availableImageIds);
        }

        assertNotAborted();
        if (!parsedQuestions.length) {
          bad('Word 文件未解析出有效题目');
        }

        let autoLocalEmbed = false;
        try {
          const target = await workflow.resolveEmbeddingTarget(a.id);
          autoLocalEmbed = target.mode !== 'off' && !target.usesExternal;
        } catch {
          autoLocalEmbed = false;
        }
        assertNotAborted();

        const pid = randomUUID();
        const at = now();
        const resolvedTitle = (
          req.body.title?.trim() ||
          req.body.docx.name.replace(/\.docx$/i, '').trim() ||
          'Word 导入试卷'
        ).slice(0, 200);
        const writtenKeys: string[] = [];

        try {
          assertNotAborted();
          const docxKey = `originals/paper/${pid}/${randomUUID()}.docx`;
          await storage.put(docxKey, docxBuf);
          writtenKeys.push(docxKey);
          const sourceFiles: PaperSourceAsset[] = [
            { key: docxKey, mime: DOCX_MIME, name: req.body.docx.name, bytes: docxBuf.length },
          ];

          const answerFiles: PaperSourceAsset[] = [];
          if (answerBuf && req.body.answerDocx) {
            assertNotAborted();
            const ansKey = `originals/paper/${pid}/${randomUUID()}.docx`;
            await storage.put(ansKey, answerBuf);
            writtenKeys.push(ansKey);
            answerFiles.push({
              key: ansKey,
              mime: DOCX_MIME,
              name: req.body.answerDocx.name,
              bytes: answerBuf.length,
            });
          }

          // 仅落盘被结果题目实际引用的提取原图
          const figureKeyByImgId = new Map<string, string>();
          const figureShaByImgId = new Map<string, string>();
          for (const q of parsedQuestions) {
            assertNotAborted();
            const imgId = q.figureImageId;
            if (!imgId || figureKeyByImgId.has(imgId)) continue;
            const img = imageById.get(imgId);
            if (!img) continue;
            const decodedImg = decodeImageByMagic(img.data, 5_500_000);
            const ext = IMAGE_MIME_EXT[decodedImg.mime];
            const safeId = imgId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'img';
            const figKey = `papers/${pid}/figures/docx-${safeId}-${randomUUID()}.${ext}`;
            await storage.put(figKey, decodedImg.buf);
            writtenKeys.push(figKey);
            figureKeyByImgId.set(imgId, figKey);
            figureShaByImgId.set(imgId, createHash('sha256').update(decodedImg.buf).digest('hex'));
          }
          const unusedDocxFigureKeys: string[] = [];

          const persist = async (
            tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
            resolvedPromptTemplateId: string | null,
          ) => {
            assertNotAborted();
            const savedPaperInitial = await tx.put('papers', {
              id: pid,
              ownerId: a.id,
              title: resolvedTitle,
              subject: req.body.subject.trim(),
              sourceKind: 'library',
              promptTemplateId: resolvedPromptTemplateId,
              sourceFiles,
              answerFiles,
              status: 'done',
              pageCount: 0,
              progressText: 'Word 导入完成',
              fullLatex: '',
              createdAt: at,
              updatedAt: at,
            });
            const savedQuestions: PaperQuestion[] = [];
            for (let idx = 0; idx < parsedQuestions.length; idx++) {
              assertNotAborted();
              const { figureImageId, ...rest } = parsedQuestions[idx];
              const boundKey = figureImageId ? (figureKeyByImgId.get(figureImageId) ?? null) : null;
              const boundSha = figureImageId ? (figureShaByImgId.get(figureImageId) ?? null) : null;
              const norm = normalizeQuestionContent({
                kind: rest.kind,
                stemLatex: rest.stemLatex,
                optionsJson: rest.optionsJson,
                structuredOptions: rest.structuredOptions,
                optionLayout: rest.optionLayout,
                parts: rest.parts,
                figureKind: rest.figureKind,
                figureSvg: rest.figureSvg,
                figureTikz: rest.figureTikz,
                figureImageKey: boundKey,
                knowledgePoints: rest.knowledgePoints,
              });
              const emb = autoLocalEmbed
                ? localTextEmbedding1536(norm.normalizedText || norm.stemLatex)
                : null;
              const embSpace = autoLocalEmbed ? LOCAL_EMBEDDING_SPACE : '';
              const { question: poolQ, reused } = await findOrCreatePoolQuestion(tx, {
                ownerId: a.id,
                subject: req.body.subject.trim(),
                sourceKind: 'library',
                kind: rest.kind,
                maxScore: rest.maxScore,
                stemLatex: norm.stemLatex,
                optionsJson: norm.optionsJson,
                structuredOptions: norm.structuredOptions,
                optionLayout: norm.optionLayout,
                parts: norm.parts,
                answerLatex: rest.answerLatex,
                analysisLatex: rest.analysisLatex,
                answerSource: rest.answerSource ?? 'none',
                figureKind: rest.figureKind ?? 'none',
                diagramSpec: rest.diagramSpec ?? null,
                figureSvg: norm.figureSvg,
                figureTikz: rest.figureTikz,
                figureCaption: rest.figureCaption,
                figureImageKey: boundKey,
                figureBytesSha256: boundSha,
                figureMode: 'auto',
                knowledgePoints: rest.knowledgePoints,
                rubric: rest.rubric,
                contentFingerprint: norm.contentFingerprint,
                normalizedText: norm.normalizedText,
                embedding: emb,
                embeddingSpace: embSpace,
                at,
              });
              if (reused && boundKey && boundKey !== poolQ.figureImageKey) {
                unusedDocxFigureKeys.push(boundKey);
              }
              const slotScores = resolveCompositeSlotScores(
                poolQ.parts,
                poolQ.defaultMaxScore,
                rest.maxScore,
                null,
              );
              const slotId = randomUUID();
              await tx.put('paperItems', {
                id: slotId,
                paperId: pid,
                questionId: poolQ.id,
                ownerId: a.id,
                orderIndex: idx,
                no: rest.no,
                maxScore: slotScores.maxScore,
                partScoresOverride: slotScores.partScoresOverride,
                rubricOverride: null,
                createdAt: at,
                updatedAt: at,
              });
              savedQuestions.push(
                await tx.put('paperQuestions', {
                  id: slotId,
                  paperId: pid,
                  questionId: poolQ.id,
                  ownerId: a.id,
                  orderIndex: idx,
                  no: rest.no,
                  kind: poolQ.kind,
                  maxScore: slotScores.maxScore,
                  stemLatex: poolQ.stemLatex,
                  optionsJson: poolQ.optionsJson,
                  structuredOptions: poolQ.structuredOptions,
                  optionLayout: poolQ.optionLayout,
                  parts: applyPartScoresOverride(poolQ.parts, slotScores.partScoresOverride),
                  answerLatex: poolQ.answerLatex,
                  analysisLatex: poolQ.analysisLatex,
                  answerSource: poolQ.answerSource,
                  figureKind: poolQ.figureKind,
                  diagramSpec: poolQ.diagramSpec,
                  figureSvg: poolQ.figureSvg,
                  figureTikz: poolQ.figureTikz,
                  figureCaption: poolQ.figureCaption,
                  figureImageKey: poolQ.figureImageKey,
                  figureMode: poolQ.figureMode,
                  knowledgePoints: poolQ.knowledgePoints,
                  rubric: poolQ.rubric,
                  normalizedText: poolQ.normalizedText,
                  embedding: poolQ.embedding,
                  embeddingSpace: poolQ.embeddingSpace,
                  createdAt: at,
                  updatedAt: at,
                }),
              );
            }
            assertNotAborted();
            const savedPaper = await tx.put('papers', {
              ...savedPaperInitial,
              fullLatex: renderPaperFullLatex(resolvedTitle, savedQuestions),
            });
            assertNotAborted();
            return { savedPaper, savedQuestions };
          };

          const reqPromptTemplateId = req.body.promptTemplateId;
          const { savedPaper, savedQuestions } =
            reqPromptTemplateId !== undefined
              ? await db.transaction(async (tx) => {
                  assertNotAborted();
                  if (reqPromptTemplateId !== null) {
                    await lockAndValidatePromptTemplateId(tx, a.id, 'extract_paper', reqPromptTemplateId);
                  }
                  return persist(tx, reqPromptTemplateId);
                })
              : await withLockedDefaultPrompt(
                  db,
                  a.id,
                  'extract_paper',
                  a.prefs.defaultExtractPromptId,
                  persist,
                );

          if (unusedDocxFigureKeys.length > 0) {
            await cleanupRetiredQuestionFigureKeys(db, storage, unusedDocxFigureKeys).catch(() => {});
          }
          void workflow.indexPaper(pid, false).catch(() => {});

          return reply.code(201).send({
            paper: savedPaper,
            questions: savedQuestions.map(stripEmbedding),
            stats: {
              questionCount: savedQuestions.length,
              mathCount: extracted.stats?.mathCount ?? 0,
              imageCount: figureKeyByImgId.size,
              skippedUnsupportedImages: extracted.stats?.skippedUnsupportedImages ?? 0,
              mode,
              notice,
            },
          });
        } catch (err) {
          await Promise.allSettled(writtenKeys.map((k) => storage.delete(k)));
          throw err;
        }
      } finally {
        cleanup();
      }
    },
  );
  app.post(
    prefix + '/tools/recognize-question',
    { bodyLimit: IMAGE_JSON_BODY_LIMIT, schema: { body: recognizeQuestionInput } },
    async (req, reply) => {
      const a = await teacher(req);
      limitUpload(a.id);

      const origBuf = decodeImageByMagic(
        req.body.image.data,
        RECOGNIZE_IMAGE_MAX_BYTES,
      ).buf;
      const normalized = await normalizeVisionImage(origBuf, { maxEdge: 1280, quality: 86 }).catch(() => {
        throw new HttpError(400, '图片文件已损坏或无法解析，请重新上传有效的 JPEG / PNG / WebP 图片');
      });

      const modelCfg = await workflow.model(a.id, null, 'paper');
      limitAi(a.id);

      const { signal, clientSignal, timeoutSignal, cleanup } = createInteractiveAbortSignal(
        req,
        reply,
        RECOGNIZE_QUESTION_TIMEOUT_MS,
      );

      let recognized: Awaited<ReturnType<typeof extractSingleQuestion>>;
      try {
        recognized = await extractSingleQuestion({
          ask: workflow.client(modelCfg),
          page: {
            page: 1,
            data: normalized.data,
            mimeType: normalized.mimeType,
            label: '单题拍照图片',
          },
          renderDiagram: (spec, sig) => workflow.deps.py.renderDiagram(spec, sig),
          cropReferenceImage: async (_pageNum, box, sig) => {
            sig?.throwIfAborted();
            const croppedRef = await cropPageFigure(origBuf, box, { cleanBackground: false }).catch(() => null);
            if (!croppedRef || croppedRef.length === 0) return null;
            return {
              page: 1,
              data: croppedRef.toString('base64'),
              mimeType: 'image/jpeg',
              label: '原题局部配图参考',
            };
          },
          signal,
          onMeta: (meta) => {
            recordAiUsage(a.id, meta);
            workflow.deps.onAiUsage?.(a.id, meta, 'extract_paper');
          },
        });
      } catch (err) {
        if (timeoutSignal.aborted) throw new HttpError(504, '拍照识别超时，请重试');
        if (clientSignal.aborted) throw new HttpError(499, '客户端已取消请求');
        throw err;
      } finally {
        cleanup();
      }

      let croppedFigure: { mime: 'image/jpeg'; data: string } | null = null;
      let croppedFigureBuf: Buffer | null = null;
      if (recognized.figure_bbox) {
        let cropped = await cropPageFigure(origBuf, recognized.figure_bbox).catch(() => null);
        if (cropped && cropped.length > 0 && recognized.figureKind === 'illustration') {
          try {
            const cleaned = await workflow.deps.py.cleanIllustrationCrop(cropped);
            if (cleaned.data) {
              const decoded = Buffer.from(cleaned.data, 'base64');
              if (decoded.length > 0) cropped = decoded;
            }
          } catch {
            // py-tools 不可达时平滑降级使用本地 cropPageFigure 结果
          }
        }
        if (cropped && cropped.length > 0) {
          croppedFigureBuf = cropped;
          croppedFigure = { mime: 'image/jpeg', data: cropped.toString('base64') };
        }
      }

      const croppedOptionFigures: Array<{
        optionKey: string;
        partId?: string | null;
        mime: 'image/jpeg';
        data: string;
      }> = [];
      let resolvedRecognizedLayout = recognized.optionLayout ?? 'auto';
      let resolvedRecognizedStructuredOptions = recognized.structuredOptions ?? [];
      let resolvedRecognizedOptionsJson = recognized.optionsJson ?? [];

      for (const optMeta of recognized.optionFigures ?? []) {
        if (!optMeta.figureBbox) continue;
        let cropped = await cropPageFigure(origBuf, optMeta.figureBbox).catch(() => null);
        if (!cropped || cropped.length === 0) continue;
        try {
          const cleaned = await workflow.deps.py.cleanIllustrationCrop(cropped, { mode: 'option' });
          if (cleaned.data) {
            const decoded = Buffer.from(cleaned.data, 'base64');
            if (decoded.length > 0) cropped = decoded;
          }
        } catch {
          // py-tools 不可达时平滑降级
        }
        croppedOptionFigures.push({
          optionKey: optMeta.optionKey.trim().toUpperCase(),
          ...(optMeta.partId ? { partId: optMeta.partId } : {}),
          mime: 'image/jpeg',
          data: cropped.toString('base64'),
        });
      }

      if (
        croppedOptionFigures.length === 0 &&
        recognized.kind === 'choice' &&
        resolvedRecognizedLayout === 'in_stem_figure' &&
        !recognized.figureSvg &&
        !recognized.diagramSpec &&
        croppedFigureBuf &&
        /(?:四[款个幅张组]|下列(?:四[款个幅张组])?).*(?:图标|图形|图案)|(?:中心对称|轴对称).*(?:图形|图案|图标)/u.test(
          recognized.stemLatex,
        )
      ) {
        const keys =
          resolvedRecognizedStructuredOptions.length >= 2 &&
          resolvedRecognizedStructuredOptions.length <= 6
            ? resolvedRecognizedStructuredOptions.map((o) => o.key.trim().toUpperCase())
            : ['A', 'B', 'C', 'D'];
        try {
          const splitRes = await workflow.deps.py.splitOptionStrip(croppedFigureBuf, {
            expectedCount: keys.length,
          });
          if (
            splitRes.splittable &&
            splitRes.items.length === keys.length &&
            splitRes.items.every((item) => Boolean(item.data && item.data.trim().length > 0))
          ) {
            for (let idx = 0; idx < keys.length; idx++) {
              croppedOptionFigures.push({
                optionKey: keys[idx],
                mime: 'image/jpeg',
                data: splitRes.items[idx].data,
              });
            }
            resolvedRecognizedLayout = 'inline-4';
            if (resolvedRecognizedStructuredOptions.length !== keys.length) {
              const existingByKey = new Map(
                resolvedRecognizedStructuredOptions.map((o) => [o.key.trim().toUpperCase(), o]),
              );
              resolvedRecognizedStructuredOptions = keys.map((k) => {
                const prevOpt = existingByKey.get(k);
                return {
                  key: k,
                  contentLatex: prevOpt?.contentLatex ?? '',
                  figureSvg: prevOpt?.figureSvg ?? null,
                  figureImageKey: prevOpt?.figureImageKey ?? null,
                };
              });
            }
            resolvedRecognizedOptionsJson = resolvedRecognizedStructuredOptions.map((o) =>
              o.contentLatex.trim() ? `${o.key}. ${o.contentLatex.trim()}` : `${o.key}.`,
            );
            croppedFigure = null;
          }
        } catch {
          // 静默保留整图
        }
      }

      const similarPaperQuestions: Array<{
        id: string;
        paperId: string;
        paperTitle: string;
        no: string;
        stemLatex: string;
        score: number;
        matchLevel: 'exact' | 'high' | 'medium' | 'low';
      }> = [];
      const similarMistakes: Array<{
        id: string;
        title: string;
        stemLatex: string;
        score: number;
        matchLevel: 'exact' | 'high' | 'medium' | 'low';
      }> = [];

      if (req.body.checkDuplicates && recognized.normalizedText) {
        const normQ = recognized.normalizedText;
        const localVec = localTextEmbedding1536(normQ || recognized.stemLatex);
        const [pqKw, pqNear, mKw, mNear] = await Promise.all([
          db.keywordScored('paperQuestions', { ownerId: a.id }, normQ, 10),
          db.nearestScored(
            'paperQuestions',
            { ownerId: a.id, embeddingSpace: LOCAL_EMBEDDING_SPACE },
            localVec,
            10,
          ),
          db.keywordScored('mistakes', { ownerId: a.id }, normQ, 10),
          db.nearestScored(
            'mistakes',
            { ownerId: a.id, embeddingSpace: LOCAL_EMBEDDING_SPACE },
            localVec,
            10,
          ),
        ]);

        const scoredPq = buildHybridScored<'paperQuestions'>(
          pqKw,
          pqNear,
          LOCAL_EMBEDDING_SPACE,
          recognized.stemLatex,
          normQ,
          3,
        ).filter((item) => item.matchMeta.score >= 55 && item.matchMeta.tier !== 'low');

        const paperIds = [...new Set(scoredPq.map((item) => item.row.paperId))];
        const paperTitleById = new Map<string, string>();
        await Promise.all(
          paperIds.map(async (pid) => {
            const p = await db.get('papers', pid);
            if (p) paperTitleById.set(pid, p.title);
          }),
        );
        for (const item of scoredPq) {
          similarPaperQuestions.push({
            id: item.row.id,
            paperId: item.row.paperId,
            paperTitle: paperTitleById.get(item.row.paperId) ?? '未命名试卷',
            no: item.row.no,
            stemLatex: item.row.stemLatex,
            score: item.matchMeta.score,
            matchLevel: item.matchMeta.tier,
          });
        }

        const scoredMistakes = buildHybridScored<'mistakes'>(
          mKw,
          mNear,
          LOCAL_EMBEDDING_SPACE,
          recognized.stemLatex,
          normQ,
          3,
        ).filter((item) => item.matchMeta.score >= 55 && item.matchMeta.tier !== 'low');
        for (const item of scoredMistakes) {
          similarMistakes.push({
            id: item.row.id,
            title: item.row.title,
            stemLatex: item.row.stemLatex,
            score: item.matchMeta.score,
            matchLevel: item.matchMeta.tier,
          });
        }
      }

      return {
        question: {
          title: recognized.title,
          no: recognized.no,
          kind: recognized.kind,
          maxScore: recognized.maxScore,
          stemLatex: recognized.stemLatex,
          optionsJson: resolvedRecognizedOptionsJson,
          structuredOptions: resolvedRecognizedStructuredOptions,
          optionLayout: resolvedRecognizedLayout,
          parts: recognized.parts ?? [],
          answerLatex: recognized.answerLatex,
          analysisLatex: recognized.analysisLatex,
          answerSource: recognized.answerSource ?? 'none',
          knowledgePoints: recognized.knowledgePoints,
          figure_bbox: recognized.figure_bbox,
          figureCaption: recognized.figureCaption,
          figureKind: recognized.figureKind ?? 'none',
          figureSvg: recognized.figureSvg ?? null,
          figureTikz: recognized.figureTikz ?? null,
          figureMode: recognized.figureMode ?? 'auto',
          diagramSpec: recognized.diagramSpec ?? null,
        },
        croppedFigure,
        croppedOptionFigures,
        similarPaperQuestions,
        similarMistakes,
      };
    },
  );
  app.get(prefix + '/papers/:id', { schema: { params: one } }, async (req) => {
    const p = await read(await teacher(req), req.params.id);
    return { ...p, questions: await questions(p.id) };
  });
  app.post(prefix + '/papers/:id/run', { schema: { params: one } }, async (req) => {
    const a = await teacher(req),
      p = await read(a, req.params.id);
    requireState(
      p.sourceFiles.length > 0 && !p.sourceFiles.every((f) => f.mime === DOCX_MIME),
      '该试卷由 Word (.docx) 直接导入，无需视觉重提；如需更新请重新导入或直接编辑题目',
    );
    limitAi(a.id);
    const saved = await db.transaction(async (tx) => {
      const live = exists(await tx.lock('papers', p.id));
      requireState(
        live.sourceFiles.length > 0 && !live.sourceFiles.every((f) => f.mime === DOCX_MIME),
        '该试卷由 Word (.docx) 直接导入，无需视觉重提；如需更新请重新导入或直接编辑题目',
      );
      requireState(['done', 'failed'].includes(live.status), '试卷正在处理中');
      return tx.put('papers', { ...live, status: 'queued', error: null, progressText: '', updatedAt: now() });
    });
    await workflow.paperEvent(saved);
    await enqueue({ type: 'extract_paper', id: p.id });
    return saved;
  });
  app.patch(
    prefix + '/papers/:id',
    {
      schema: {
        params: one,
        body: paperPatch,
      },
    },
    async (req) => {
      const a = await teacher(req);
      const p = await read(a, req.params.id);
      return db.transaction(async (tx) => {
        if (req.body.promptTemplateId && !isBuiltinPromptId(req.body.promptTemplateId)) {
          await tx.lock('promptTemplates', req.body.promptTemplateId);
        }
        const live = exists(await tx.lock('papers', p.id));
        own(a, live.ownerId);
        if (
          req.body.promptTemplateId !== undefined &&
          req.body.promptTemplateId !== live.promptTemplateId
        ) {
          requireState(!['queued', 'extracting'].includes(live.status), '试卷提取进行中，暂不可切换提取模板');
        }
        if (req.body.promptTemplateId) {
          await lockAndValidatePromptTemplateId(
            tx,
            live.ownerId,
            'extract_paper',
            req.body.promptTemplateId,
          );
        }
        const qs = (await listLite(tx, 'paperQuestions', { paperId: p.id })).sort(byOrder);
        return tx.put('papers', {
          ...live,
          ...req.body,
          fullLatex: renderPaperFullLatex(req.body.title ?? live.title, qs),
          updatedAt: nextUpdatedAt(live.updatedAt),
        });
      });
    },
  );
  app.delete(
    prefix + '/papers/:id',
    {
      schema: {
        params: one,
        querystring: z.object({ expectedUpdatedAt: z.string().datetime({ offset: true }).optional() }),
      },
    },
    async (req, reply) => {
      const a = await teacher(req);
      const pre = await read(a, req.params.id);
      const deleted = await db.transaction(async (tx) => {
        const { paper, lockedIds } = await lockPaperForDeletion(tx, pre.id);
        const live = exists(paper);
        own(a, live.ownerId);
        assertExpectedUpdatedAt(req.query.expectedUpdatedAt, live.updatedAt, '试卷');
        requireState(!['extracting', 'queued'].includes(live.status), '请等待提取完成');
        const lockedQuestions = new Map(
          (await tx.lockPaperReferencedQuestions(live.id)).map((q) => [q.id, q]),
        );
        const { items, mirrors } = await guardPaperDeletion(tx, live.id, lockedIds);
        const retiredFigureKeys = mirrors.flatMap((q) => collectQuestionFigureKeys(q));
        const referencedQuestionIds = [...items, ...mirrors].map((row) => row.questionId);
        const stamp = nextUpdatedAt(live.updatedAt);
        await deleteDocumentPagesForOwner(tx, 'paper', live.id);
        await tx.remove('papers', live.id);
        await refreshQuestionUsage(tx, referencedQuestionIds, stamp, lockedQuestions);
        return { paper: live, retiredFigureKeys };
      });
      await removeFiles(storage, [...deleted.paper.sourceFiles, ...deleted.paper.answerFiles]).catch(() => {});
      for (let i = 1; i <= deleted.paper.pageCount; i++) {
        for (const r of ['preview', 'full'] as const) {
          await storage.delete(pageKey('paper', deleted.paper.id, i, r)).catch(() => {});
        }
      }
      if (deleted.retiredFigureKeys.length) {
        await cleanupRetiredQuestionFigureKeys(db, storage, deleted.retiredFigureKeys).catch(() => {});
      }
      return reply.code(204).send();
    },
  );
  async function editQuestion(
    a: Actor,
    pid: string,
    qid: string | undefined,
    fields: Partial<z.infer<typeof questionFields>> | null,
    opts?: {
      reference?: z.infer<typeof poolQuestionReference>;
      uploadedFigureImageKey?: string | null;
      uploadedPoolFigureImageKey?: string | null;
      uploadedOptionFigureKeys?: Map<string, string>;
      uploadedExtraKeys?: string[];
      uploadedOptionFigureSha256ByKey?: Map<string, string>;
      preferredPoolQuestionId?: string;
      uploadedFigureSha256?: string | null;
      explicitMaxScore?: boolean;
      expectedUpdatedAt?: string;
    },
  ) {
    let autoLocalEmbed = false;
    if (fields && !opts?.reference) {
      const prePaper = await db.get('papers', pid);
      const targetOwnerId = prePaper?.ownerId ?? a.id;
      try {
        const target = await workflow.resolveEmbeddingTarget(targetOwnerId);
        autoLocalEmbed = target.mode !== 'off' && !target.usesExternal;
      } catch {
        autoLocalEmbed = false;
      }
    }
    const txRes = await withLockOrderRetry(() =>
      db.transaction(async (tx) => {
        const prePq = fields && qid ? await tx.get('paperQuestions', qid) : null;
        let livePoolQ: PoolQuestion | undefined;
        const deletion = fields ? undefined : await lockPaperForDeletion(tx, pid);
        if (prePq?.questionId) {
          const locked = await lockPapersAndQuestion(tx, prePq.questionId, [pid]);
          livePoolQ = locked.liveQuestion;
        } else if (!deletion) {
          await tx.lock('papers', pid);
        }
        const p = exists(deletion ? deletion.paper : await tx.get('papers', pid));
        own(a, p.ownerId);
        requireState(p.status === 'done', '试卷尚未完成');
        const old = qid ? exists(await tx.get('paperQuestions', qid)) : null;
        if (old && old.paperId !== pid) {
          throw new HttpError(404, '题目不存在');
        }
        if (!fields && old) {
          assertExpectedUpdatedAt(opts?.expectedUpdatedAt, old.updatedAt, '试卷题目');
        }
        if (fields && old?.questionId && !livePoolQ) {
          livePoolQ = await tx.lock('questions', old.questionId);
        }
        const stamp = old ? nextUpdatedAt(p.updatedAt, old.updatedAt) : nextUpdatedAt(p.updatedAt);
        const retired = new Set<string>();
        let saved: PaperQuestion | undefined;

        if (fields) {
          const qs = await listLite(tx, 'paperQuestions', { paperId: pid });
          validateSubFigureImageKeys({
            existing: livePoolQ ?? old,
            structuredOptions: fields.structuredOptions,
            parts: fields.parts,
          });

          const uploadedFigureImageKey = opts?.uploadedFigureImageKey ?? null;
          if (opts?.reference) {
            const { questionId, questionVersion: expected } = opts.reference;
            const q = await tx.lock('questions', questionId);
            if (!q) throw new HttpError(412, '题库题目已删除，请重新核对原稿');
            if (q.ownerId !== a.id || p.ownerId !== a.id) deny();
            if (q.poolStatus !== 'verified') throw new HttpError(412, '题库题目已不可用，请重新核对原稿');
            if (questionVersion(q) !== expected) throw new HttpError(412, '题库题目内容已变化，请重新核对原稿');
            const no = fields.no!;
            requireState(!qs.some((row) => normalizeQuestionNo(row.no) === normalizeQuestionNo(no)), '题号重复');
            const orderIndex = Math.max(-1, ...qs.map((row) => row.orderIndex)) + 1;
            const scores = resolveCompositeSlotScores(q.parts, q.defaultMaxScore, fields.maxScore);
            saved = await writeSlot(tx, p, { q, no, orderIndex, ...scores }, stamp);
            await tx.put('questions', {
              ...q,
              usageCount: q.usageCount + 1,
              updatedAt: nextUpdatedAt(q.updatedAt, stamp),
            });
          } else if (!old) {
            // Create new question in paper
            const partsForCreate = fields.parts ?? [];
            if (partsForCreate.length > 0 && opts?.explicitMaxScore && fields.maxScore !== undefined) {
              const partsSum = sumPartsMaxScore(partsForCreate);
              if (Math.round(fields.maxScore * 100) !== Math.round(partsSum * 100)) {
                bad('复合题总分必须等于各小问分值之和');
              }
            }
            const effectiveCreateMaxScore =
              opts?.explicitMaxScore && fields.maxScore !== undefined
                ? fields.maxScore
                : alignCompositeMaxScore(partsForCreate, fields.maxScore ?? 5);

            const mergedInput = questionInput.parse({
              ...fields,
              maxScore: effectiveCreateMaxScore,
            });
            const prepared = prepareQuestion(mergedInput);
            const nextFigureImageKey = uploadedFigureImageKey;
            const hasFigure = Boolean(
              nextFigureImageKey ||
                prepared.figureSvg ||
                prepared.figureTikz ||
                (mergedInput.figureKind && mergedInput.figureKind !== 'none'),
            );
            const resolvedOpts = resolvePatchOptionsInput({
              nextKind: prepared.kind,
              patchStructuredOptions:
                fields.structuredOptions && fields.structuredOptions.length > 0
                  ? fields.structuredOptions
                  : fields.optionLayout === 'in_stem_figure'
                    ? []
                    : undefined,
              patchOptionsJson: fields.optionsJson,
              patchOptionLayout: fields.optionLayout,
              liveStructuredOptions: [],
              liveOptionsJson: [],
              liveOptionLayout: 'auto',
              hasFigure,
            });
            const uploadedOptMap = opts?.uploadedOptionFigureKeys;
            let baseStructuredForUpload = resolvedOpts.structuredOptions;
            if (
              uploadedOptMap &&
              uploadedOptMap.size > 0 &&
              (!baseStructuredForUpload || baseStructuredForUpload.length === 0) &&
              resolvedOpts.optionsJson &&
              resolvedOpts.optionsJson.length > 0
            ) {
              baseStructuredForUpload = normalizeChoiceOptions({
                kind: prepared.kind,
                stemLatex: prepared.stemLatex,
                optionsJson: resolvedOpts.optionsJson,
                optionLayout: resolvedOpts.optionLayout,
                hasFigure,
              }).structuredOptions;
            }
            const structuredWithUploaded =
              uploadedOptMap && uploadedOptMap.size > 0
                ? (baseStructuredForUpload ?? []).map((o) => {
                    const uk = uploadedOptMap.get(`::${o.key.trim().toUpperCase()}`);
                    return uk ? { ...o, figureImageKey: uk } : o;
                  })
                : baseStructuredForUpload;
            const partsWithUploaded =
              uploadedOptMap && uploadedOptMap.size > 0
                ? (mergedInput.parts ?? []).map((part) => ({
                    ...part,
                    structuredOptions: part.structuredOptions.map((o) => {
                      const uk = uploadedOptMap.get(`${part.id}::${o.key.trim().toUpperCase()}`);
                      return uk ? { ...o, figureImageKey: uk } : o;
                    }),
                  }))
                : mergedInput.parts;
            const norm = normalizeQuestionContent({
              kind: prepared.kind,
              stemLatex: prepared.stemLatex,
              optionsJson: resolvedOpts.optionsJson,
              structuredOptions: structuredWithUploaded,
              optionLayout: resolvedOpts.optionLayout,
              parts: partsWithUploaded,
              figureKind: mergedInput.figureKind,
              figureSvg: prepared.figureSvg,
              figureTikz: prepared.figureTikz,
              figureImageKey: nextFigureImageKey,
              knowledgePoints: prepared.knowledgePoints,
            });
            requireState(
              !qs.some((q) => normalizeQuestionNo(q.no) === normalizeQuestionNo(prepared.no)),
              '题号重复',
            );
            const nextEmbedding = autoLocalEmbed
              ? localTextEmbedding1536(norm.normalizedText || norm.stemLatex)
              : null;
            const nextEmbeddingSpace = autoLocalEmbed ? LOCAL_EMBEDDING_SPACE : '';
            const orderIndex = Math.max(-1, ...qs.map((q) => q.orderIndex)) + 1;

            const { question: poolQ, reused } = await findOrCreatePoolQuestion(tx, {
              preferredId: opts?.preferredPoolQuestionId,
              // Old capture clients send the content again instead of a reference.
              matchSolution: true,
              ownerId: p.ownerId,
              subject: p.subject,
              sourceKind: p.sourceKind,
              kind: prepared.kind,
              maxScore: effectiveCreateMaxScore,
              stemLatex: norm.stemLatex,
              optionsJson: norm.optionsJson,
              structuredOptions: norm.structuredOptions,
              optionLayout: norm.optionLayout,
              parts: norm.parts,
              answerLatex: prepared.answerLatex,
              analysisLatex: prepared.analysisLatex,
              answerSource: mergedInput.answerSource ?? 'none',
              figureKind: mergedInput.figureKind ?? 'none',
              diagramSpec: mergedInput.diagramSpec ?? null,
              figureSvg: norm.figureSvg,
              figureTikz: prepared.figureTikz,
              figureCaption: prepared.figureCaption,
              figureImageKey: opts?.uploadedPoolFigureImageKey ?? nextFigureImageKey,
              figureBytesSha256: opts?.uploadedFigureSha256 ?? null,
              figureBytesSha256ByKey: opts?.uploadedOptionFigureSha256ByKey,
              figureMode: prepared.figureMode,
              knowledgePoints: prepared.knowledgePoints,
              rubric: prepared.rubric,
              contentFingerprint: norm.contentFingerprint,
              normalizedText: norm.normalizedText,
              embedding: nextEmbedding,
              embeddingSpace: nextEmbeddingSpace,
              at: stamp,
            });
            const keptPoolKeys = new Set(collectQuestionFigureKeys(poolQ));
            if (reused) {
              if (nextFigureImageKey && nextFigureImageKey !== poolQ.figureImageKey) {
                retired.add(nextFigureImageKey);
              }
              if (
                opts?.uploadedPoolFigureImageKey &&
                opts.uploadedPoolFigureImageKey !== poolQ.figureImageKey
              ) {
                retired.add(opts.uploadedPoolFigureImageKey);
              }
            }
            for (const uk of opts?.uploadedExtraKeys ?? []) {
              if (!keptPoolKeys.has(uk)) retired.add(uk);
            }
            if (uploadedOptMap && uploadedOptMap.size > 0) {
              for (const uk of uploadedOptMap.values()) {
                if (!keptPoolKeys.has(uk)) retired.add(uk);
              }
            }
            const slotScores = resolveCompositeSlotScores(
              poolQ.parts,
              poolQ.defaultMaxScore,
              effectiveCreateMaxScore,
              null,
            );
            saved = await writeSlot(
              tx, p, { q: poolQ, no: prepared.no, orderIndex, ...slotScores }, stamp,
              !reused && nextFigureImageKey ? nextFigureImageKey : poolQ.figureImageKey,
            );
          } else {
            // Update existing paper question
            const existingItem = await tx.get('paperItems', old.id);
            const authoritativeBase = livePoolQ ?? old;
            const nextNo = fields.no ?? old.no;
            requireState(
              !qs.some((q) => q.id !== old.id && normalizeQuestionNo(q.no) === normalizeQuestionNo(nextNo)),
              '题号重复',
            );

            // Validate composite parts & score invariant without leaking single-paper overrides into shared pool questions
            let nextPoolParts: QuestionPart[];
            let nextPoolDefaultMaxScore: number;
            let nextSlotMaxScore: number;
            let nextSlotPartOverride: Record<string, number> | null;

            // 编辑器保存单题也会提交 parts: []，沿用单卷满分覆盖逻辑。
            if (fields.parts !== undefined && (fields.parts.length || authoritativeBase.parts?.length)) {
              const incomingParts = fields.parts;
              if (incomingParts.length > 0 && fields.maxScore !== undefined) {
                const partsSum = sumPartsMaxScore(incomingParts);
                if (Math.round(fields.maxScore * 100) !== Math.round(partsSum * 100)) {
                  bad('复合题总分必须等于各小问分值之和');
                }
              }
              nextPoolParts = incomingParts;
              nextPoolDefaultMaxScore =
                incomingParts.length > 0
                  ? sumPartsMaxScore(incomingParts)
                  : (fields.maxScore ?? livePoolQ?.defaultMaxScore ?? old.maxScore);
              nextSlotMaxScore =
                incomingParts.length > 0
                  ? sumPartsMaxScore(incomingParts)
                  : (fields.maxScore ?? existingItem?.maxScore ?? old.maxScore);
              nextSlotPartOverride = null;
            } else {
              // Keep authoritative pool parts (never copy overridden old.parts back to shared pool question!)
              nextPoolParts = livePoolQ ? livePoolQ.parts : (old.parts ?? []);
              if (fields.maxScore !== undefined) {
                if (livePoolQ) {
                  if (livePoolQ.usageCount <= 1 && livePoolQ.parts.length === 0) {
                    nextPoolDefaultMaxScore = fields.maxScore;
                    nextSlotMaxScore = fields.maxScore;
                    nextSlotPartOverride = null;
                  } else {
                    nextPoolDefaultMaxScore = livePoolQ.defaultMaxScore;
                    const slotScores = resolveCompositeSlotScores(
                      nextPoolParts,
                      livePoolQ.defaultMaxScore,
                      fields.maxScore,
                      null,
                    );
                    nextSlotMaxScore = slotScores.maxScore;
                    nextSlotPartOverride = slotScores.partScoresOverride;
                  }
                } else {
                  const slotScores = resolveCompositeSlotScores(
                    nextPoolParts,
                    old.maxScore,
                    fields.maxScore,
                    null,
                  );
                  nextPoolDefaultMaxScore = slotScores.maxScore;
                  nextSlotMaxScore = slotScores.maxScore;
                  nextSlotPartOverride = slotScores.partScoresOverride;
                }
              } else {
                nextPoolDefaultMaxScore = livePoolQ ? livePoolQ.defaultMaxScore : old.maxScore;
                nextSlotMaxScore = existingItem?.maxScore ?? old.maxScore;
                nextSlotPartOverride = existingItem?.partScoresOverride ?? null;
              }
            }

            let nextPoolRubric = livePoolQ ? livePoolQ.rubric : old.rubric;
            let nextSlotRubricOverride = existingItem?.rubricOverride ?? null;
            if (fields.rubric !== undefined) {
              if (livePoolQ && livePoolQ.usageCount > 1 && existingItem?.rubricOverride !== null) {
                nextSlotRubricOverride = fields.rubric;
              } else {
                nextPoolRubric = fields.rubric;
                nextSlotRubricOverride = null;
              }
            }

            const nextKind = fields.kind ?? authoritativeBase.kind;
            const nextStemRaw = fields.stemLatex ?? authoritativeBase.stemLatex;
            const nextAnswerLatex = fields.answerLatex ?? authoritativeBase.answerLatex;
            const nextAnalysisLatex = fields.analysisLatex ?? authoritativeBase.analysisLatex;
            const nextAnswerSource = fields.answerSource ?? authoritativeBase.answerSource;
            const nextFigureKind = fields.figureKind ?? authoritativeBase.figureKind;
            const nextDiagramSpec =
              fields.diagramSpec !== undefined ? fields.diagramSpec : authoritativeBase.diagramSpec;
            const nextFigureSvgRaw =
              fields.figureSvg !== undefined ? fields.figureSvg : authoritativeBase.figureSvg;
            const nextFigureTikz =
              fields.figureTikz !== undefined ? fields.figureTikz : authoritativeBase.figureTikz;
            const nextFigureCaption =
              fields.figureCaption !== undefined ? fields.figureCaption : authoritativeBase.figureCaption;
            const nextFigureImageKey = uploadedFigureImageKey ?? authoritativeBase.figureImageKey ?? null;
            const nextFigureMode = fields.figureMode ?? authoritativeBase.figureMode;
            const nextKnowledgePoints = fields.knowledgePoints ?? authoritativeBase.knowledgePoints;

            const hasFigure = Boolean(
              nextFigureImageKey ||
                nextFigureSvgRaw ||
                nextFigureTikz ||
                (nextFigureKind && nextFigureKind !== 'none'),
            );
            const resolvedOpts = resolvePatchOptionsInput({
              nextKind,
              patchStructuredOptions: fields.structuredOptions,
              patchOptionsJson: fields.optionsJson,
              patchOptionLayout: fields.optionLayout,
              liveStructuredOptions: authoritativeBase.structuredOptions ?? [],
              liveOptionsJson: authoritativeBase.optionsJson,
              liveOptionLayout: authoritativeBase.optionLayout ?? 'auto',
              hasFigure,
            });
            const norm = normalizeQuestionContent({
              kind: nextKind,
              stemLatex: nextStemRaw,
              optionsJson: resolvedOpts.optionsJson,
              structuredOptions: resolvedOpts.structuredOptions,
              optionLayout: resolvedOpts.optionLayout,
              parts: nextPoolParts,
              figureKind: nextFigureKind,
              figureSvg: nextFigureSvgRaw,
              figureTikz: nextFigureTikz,
              figureImageKey: nextFigureImageKey,
              knowledgePoints: nextKnowledgePoints,
            });

            const textUnchanged = authoritativeBase.normalizedText === norm.normalizedText;
            const nextEmbedding = textUnchanged
              ? authoritativeBase.embedding
              : autoLocalEmbed
                ? localTextEmbedding1536(norm.normalizedText || norm.stemLatex)
                : null;
            const nextEmbeddingSpace = textUnchanged
              ? authoritativeBase.embeddingSpace
              : autoLocalEmbed
                ? LOCAL_EMBEDDING_SPACE
                : '';

            const orderIndex = old.orderIndex;
            const resolvedQuestionId = old.questionId ?? null;
            const effectivePartsForThisSlot = applyPartScoresOverride(norm.parts, nextSlotPartOverride);
            const effectiveRubricForThisSlot = nextSlotRubricOverride ?? nextPoolRubric;

            if (existingItem) {
              await tx.put('paperItems', {
                ...existingItem,
                no: nextNo,
                maxScore: nextSlotMaxScore,
                partScoresOverride: nextSlotPartOverride,
                rubricOverride: nextSlotRubricOverride,
                orderIndex,
                updatedAt: stamp,
              });
            }

            saved = await tx.put('paperQuestions', {
              ...old,
              no: nextNo,
              kind: nextKind,
              maxScore: nextSlotMaxScore,
              stemLatex: norm.stemLatex,
              optionsJson: norm.optionsJson,
              structuredOptions: norm.structuredOptions,
              optionLayout: norm.optionLayout,
              parts: effectivePartsForThisSlot,
              answerLatex: nextAnswerLatex,
              analysisLatex: nextAnalysisLatex,
              answerSource: nextAnswerSource,
              figureKind: nextFigureKind,
              diagramSpec: nextDiagramSpec,
              figureSvg: norm.figureSvg,
              figureTikz: nextFigureTikz,
              figureCaption: nextFigureCaption,
              figureImageKey: nextFigureImageKey,
              figureMode: nextFigureMode,
              knowledgePoints: nextKnowledgePoints,
              rubric: effectiveRubricForThisSlot,
              normalizedText: norm.normalizedText,
              embedding: nextEmbedding,
              embeddingSpace: nextEmbeddingSpace,
              updatedAt: stamp,
            });

            const nextKeptKeys = new Set([
              ...(nextFigureImageKey ? [nextFigureImageKey] : []),
              ...collectQuestionFigureKeys({
                structuredOptions: norm.structuredOptions,
                parts: norm.parts,
              }),
            ]);
            for (const prevKey of collectQuestionFigureKeys(old)) {
              if (!nextKeptKeys.has(prevKey)) retired.add(prevKey);
            }
            if (livePoolQ && resolvedQuestionId) {
              const previousDefaultMaxScore = livePoolQ.defaultMaxScore;
              for (const prevKey of collectQuestionFigureKeys(livePoolQ)) {
                if (!nextKeptKeys.has(prevKey)) retired.add(prevKey);
              }
              const updatedPoolQ = await tx.put('questions', {
                ...livePoolQ,
                kind: nextKind,
                defaultMaxScore: nextPoolDefaultMaxScore,
                stemLatex: norm.stemLatex,
                optionsJson: norm.optionsJson,
                structuredOptions: norm.structuredOptions,
                optionLayout: norm.optionLayout,
                parts: norm.parts,
                answerLatex: nextAnswerLatex,
                analysisLatex: nextAnalysisLatex,
                answerSource: nextAnswerSource,
                figureKind: nextFigureKind,
                diagramSpec: nextDiagramSpec,
                figureSvg: norm.figureSvg,
                figureTikz: nextFigureTikz,
                figureCaption: nextFigureCaption,
                figureImageKey: nextFigureImageKey,
                figureMode: nextFigureMode,
                knowledgePoints: nextKnowledgePoints,
                rubric: nextPoolRubric,
                contentFingerprint: norm.contentFingerprint,
                normalizedText: norm.normalizedText,
                embedding: nextEmbedding,
                embeddingSpace: nextEmbeddingSpace,
                updatedAt: stamp,
              });
              // 同步刷新所有兄弟试卷槽位、兄弟试卷 fullLatex 及全部关联错题（含 showAnswers 防泄题保护）
              await syncPoolQuestionToPapersAndMistakes(tx, {
                updated: updatedPoolQ,
                previousDefaultMaxScore,
                stamp,
                retired,
                autoLocalEmbed,
                skipPaperQuestionId: old.id,
              });
            }
            await pruneStaleSpatialRegionsForQuestion(
              tx,
              [saved.id, ...(resolvedQuestionId ? [resolvedQuestionId] : [])],
              saved,
              { paperId: pid },
            );
          }

          const noChanged = !old || normalizeQuestionNo(old.no) !== normalizeQuestionNo(saved.no);
          if (noChanged) {
            const allAfterSave = (await tx.list('paperQuestions', { paperId: pid })).sort(byOrder);
            if (allAfterSave.length > 1 && allAfterSave.every((q) => hasNaturalQuestionOrder(q.no))) {
              const naturallyOrdered = sortQuestionsNaturally(allAfterSave);
              for (const [idx, row] of naturallyOrdered.entries()) {
                if (row.orderIndex !== idx) {
                  const reindexed = await tx.put('paperQuestions', {
                    ...row,
                    orderIndex: idx,
                    updatedAt: stamp,
                  });
                  if (reindexed.id === saved.id) saved = reindexed;
                }
              }
              const refreshedForItems = (await listLite(tx, 'paperQuestions', { paperId: pid })).sort(byOrder);
              await syncPaperItemOrder(tx, pid, refreshedForItems, stamp);
            }
          }
        } else if (qid && deletion) {
          const lockedQuestions = new Map(
            (await tx.lockPaperReferencedQuestions(pid, qid)).map((q) => [q.id, q]),
          );
          const { items, mirrors } = await guardPaperDeletion(tx, pid, deletion.lockedIds, qid);
          const lockedMirror = exists(await tx.get('paperQuestions', qid));
          assertExpectedUpdatedAt(opts?.expectedUpdatedAt, lockedMirror.updatedAt, '试卷题目');
          for (const prevKey of collectQuestionFigureKeys(lockedMirror)) {
            retired.add(prevKey);
          }
          if (items.length) {
            await tx.remove('paperItems', qid);
          }
          await tx.remove('paperQuestions', qid);
          await deleteSpatialRegionsForTargets(
            tx,
            [qid, ...(lockedMirror.questionId ? [lockedMirror.questionId] : [])],
            { paperId: pid },
          );
          await refreshQuestionUsage(
            tx,
            [...items, ...mirrors].map((row) => row.questionId),
            stamp,
            lockedQuestions,
          );
          // 删除后压紧剩余 orderIndex，防止后续拆题出现重复或空洞顺序
          const remaining = (await tx.list('paperQuestions', { paperId: pid })).sort(byOrder);
          for (const [idx, row] of remaining.entries()) {
            if (row.orderIndex !== idx) {
              await tx.put('paperQuestions', { ...row, orderIndex: idx, updatedAt: stamp });
            }
          }
          const refreshedForItems = (await listLite(tx, 'paperQuestions', { paperId: pid })).sort(byOrder);
          await syncPaperItemOrder(tx, pid, refreshedForItems, stamp);
        }

        const finalQs = (await listLite(tx, 'paperQuestions', { paperId: pid })).sort(byOrder);
        await tx.put('papers', {
          ...p,
          fullLatex: renderPaperFullLatex(p.title, finalQs),
          updatedAt: stamp,
        });
        return { saved, retiredKeys: [...retired] };
      }),
    );

    if (txRes.retiredKeys.length > 0) {
      await cleanupRetiredQuestionFigureKeys(db, storage, txRes.retiredKeys).catch(() => {});
    }
    return txRes.saved;
  }
  const params = z.object({ qid: id });
  const inlineOptionFigureImageInput = z.strictObject({
    optionKey: z.string().trim().min(1).max(16),
    partId: id.nullable().optional(),
    mime: inlineFigureImageInput.shape.mime,
    data: inlineFigureImageInput.shape.data,
  });
  const createPaperQuestionBody = questionInput
    .extend({
      maxScore: questionFields.shape.maxScore.optional(),
      figureImage: inlineFigureImageInput.nullable().optional(),
      optionFigureImages: z.array(inlineOptionFigureImageInput).max(20).optional(),
    })
    .strict()
    .or(poolQuestionReference.extend({ no: questionFields.shape.no, maxScore: questionFields.shape.maxScore }));
  app.post(
    prefix + '/papers/:id/questions',
    { bodyLimit: LEGACY_UPLOAD_JSON_BODY_LIMIT, schema: { params: one, body: createPaperQuestionBody } },
    async (req, reply) => {
      const a = await teacher(req);
      if ('questionId' in req.body) {
        const { no, maxScore, ...reference } = req.body;
        const saved = await editQuestion(a, req.params.id, undefined, { no, maxScore }, { reference });
        return reply.code(201).send(stripEmbedding(exists(saved)));
      }
      const { figureImage, optionFigureImages, ...fields } = req.body;
      const explicitMaxScore = fields.maxScore !== undefined;
      let uploadedFigureKey: string | null = null;
      let uploadedPoolFigureKey: string | null = null;
      let preferredPoolQuestionId: string | undefined;
      let uploadedFigureSha256: string | null = null;
      const uploadedOptionFigureKeys = new Map<string, string>();
      const uploadedOptionFigureSha256ByKey = new Map<string, string>();
      const uploadedExtraKeys: string[] = [];
      if (optionFigureImages && optionFigureImages.length > 0) {
        const seenOptionTargets = new Set<string>();
        for (const item of optionFigureImages) {
          const optKey = item.optionKey
            .trim()
            .replace(/[\uFF21-\uFF3A]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
            .replace(/[\uFF41-\uFF5A]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
            .replace(/^[(\s（]+/, '')
            .replace(/[.．、:：)）\s]+$/, '')
            .toUpperCase();
          if (!optKey) {
            bad('选项标识无效');
          }
          const mapKey = `${item.partId ?? ''}::${optKey}`;
          if (seenOptionTargets.has(mapKey)) {
            bad(`选项 ${optKey} 配图重复上传`);
          }
          seenOptionTargets.add(mapKey);
        }
      }
      if (figureImage || (optionFigureImages && optionFigureImages.length > 0)) {
        await read(a, req.params.id);
        limitUpload(a.id);
        preferredPoolQuestionId = randomUUID();
      }
      try {
        if (figureImage && preferredPoolQuestionId) {
          const decoded = decodeImageByMagic(figureImage.data, RECOGNIZE_IMAGE_MAX_BYTES);
          const ext = IMAGE_MIME_EXT[decoded.mime];
          uploadedFigureKey = `papers/${req.params.id}/figures/photo-${randomUUID()}.${ext}`;
          uploadedPoolFigureKey = `questions/${preferredPoolQuestionId}/figures/photo-${randomUUID()}.${ext}`;
          uploadedFigureSha256 = createHash('sha256').update(decoded.buf).digest('hex');
          await storage.put(uploadedFigureKey, decoded.buf);
          await storage.put(uploadedPoolFigureKey, decoded.buf);
        }
        if (optionFigureImages && optionFigureImages.length > 0 && preferredPoolQuestionId) {
          for (const item of optionFigureImages) {
            const decoded = decodeImageByMagic(item.data, RECOGNIZE_IMAGE_MAX_BYTES);
            const ext = IMAGE_MIME_EXT[decoded.mime];
            const optKey = item.optionKey
              .trim()
              .replace(/[\uFF21-\uFF3A]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
              .replace(/[\uFF41-\uFF5A]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
              .replace(/^[(\s（]+/, '')
              .replace(/[.．、:：)）\s]+$/, '')
              .toUpperCase();
            const safeOpt = optKey.replace(/[^A-Za-z0-9]/g, '') || 'opt';
            const key = `questions/${preferredPoolQuestionId}/figures/opt-${safeOpt}-${randomUUID()}.${ext}`;
            await storage.put(key, decoded.buf);
            uploadedExtraKeys.push(key);
            uploadedOptionFigureKeys.set(`${item.partId ?? ''}::${optKey}`, key);
            uploadedOptionFigureSha256ByKey.set(
              key,
              createHash('sha256').update(decoded.buf).digest('hex'),
            );
          }
        }
        const saved = await editQuestion(a, req.params.id, undefined, fields, {
          uploadedFigureImageKey: uploadedFigureKey,
          uploadedPoolFigureImageKey: uploadedPoolFigureKey,
          uploadedOptionFigureKeys:
            uploadedOptionFigureKeys.size > 0 ? uploadedOptionFigureKeys : undefined,
          uploadedExtraKeys: uploadedExtraKeys.length > 0 ? uploadedExtraKeys : undefined,
          uploadedOptionFigureSha256ByKey:
            uploadedOptionFigureSha256ByKey.size > 0 ? uploadedOptionFigureSha256ByKey : undefined,
          preferredPoolQuestionId,
          uploadedFigureSha256,
          explicitMaxScore,
        });
        return reply.code(201).send(saved ? stripEmbedding(saved) : saved);
      } catch (err) {
        if (uploadedFigureKey) {
          await storage.delete(uploadedFigureKey).catch(() => {});
        }
        if (uploadedPoolFigureKey) {
          await storage.delete(uploadedPoolFigureKey).catch(() => {});
        }
        for (const extraKey of uploadedExtraKeys) {
          await storage.delete(extraKey).catch(() => {});
        }
        throw err;
      }
    },
  );
  app.patch(
    prefix + '/paper-questions/:qid',
    { schema: { params, body: questionFields.partial().strict() } },
    async (req) => {
      const a = await teacher(req),
        q = exists(await db.get('paperQuestions', req.params.qid));
      const saved = await editQuestion(a, q.paperId, q.id, req.body);
      return saved ? stripEmbedding(saved) : saved;
    },
  );
  app.patch(
    prefix + '/papers/:id/questions/:qid',
    { schema: { params: one.extend({ qid: id }), body: questionFields.partial().strict() } },
    async (req) => {
      const a = await teacher(req);
      const p = await read(a, req.params.id);
      const q = exists(await db.get('paperQuestions', req.params.qid));
      if (q.paperId !== p.id) throw new HttpError(404, '题目不存在');
      const saved = await editQuestion(a, p.id, q.id, req.body);
      return saved ? stripEmbedding(saved) : saved;
    },
  );
  app.get(
    prefix + '/papers/:id/questions/:qid/figure',
    { schema: { params: one.extend({ qid: id }) } },
    async (req, reply) => {
      const a = await teacher(req);
      const p = await read(a, req.params.id);
      const q = exists(await db.get('paperQuestions', req.params.qid));
      if (q.paperId !== p.id || !q.figureImageKey) throw new HttpError(404, '该题目没有原图配图');
      const buf = await storage.get(q.figureImageKey).catch(() => undefined);
      if (!buf) throw new HttpError(404, '原图配图不存在');
      const mime =
        buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50
          ? 'image/png'
          : buf.length >= 12 &&
              buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
              buf.subarray(8, 12).toString('ascii') === 'WEBP'
            ? 'image/webp'
            : 'image/jpeg';
      return reply
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, max-age=300')
        .type(mime)
        .send(buf);
    },
  );
  async function loadOrRenderPaperPage(
    p: Awaited<ReturnType<typeof read>>,
    targetPage: number,
    resolution: 'preview' | 'full' = 'full',
    signal?: AbortSignal,
  ): Promise<Buffer | undefined> {
    const catchUnlessAborted =
      <T>(fallback: T) =>
      (err: unknown): T => {
        if (signal?.aborted) throw err;
        return fallback;
      };
    signal?.throwIfAborted();
    const primaryRes = resolution;
    const fallbackRes = resolution === 'full' ? 'preview' : 'full';
    const cachedPrimary = await storage
      .get(pageKey('paper', p.id, targetPage, primaryRes), undefined, signal)
      .catch(catchUnlessAborted(undefined));
    if (cachedPrimary && cachedPrimary.length > 0) return cachedPrimary;
    signal?.throwIfAborted();
    const cachedFallback = await storage
      .get(pageKey('paper', p.id, targetPage, fallbackRes), undefined, signal)
      .catch(catchUnlessAborted(undefined));
    if (cachedFallback && cachedFallback.length > 0) return cachedFallback;

    // 兼容历史未落盘渲染页：按原卷文件顺序经 py-tools 单页按需渲染并回写 full/preview 缓存
    let cursor = 0;
    for (const file of p.sourceFiles) {
      signal?.throwIfAborted();
      if (file.mime === DOCX_MIME) continue;
      const raw = await storage
        .get(file.key, DOCUMENT_BYTES, signal)
        .catch(catchUnlessAborted(undefined));
      if (!raw) continue;
      signal?.throwIfAborted();
      const filePages =
        file.mime === 'application/pdf'
          ? await workflow.deps.py.pageCount(raw, file.mime, signal).catch(catchUnlessAborted(0))
          : 1;
      if (filePages <= 0) continue;
      if (targetPage <= cursor + filePages) {
        signal?.throwIfAborted();
        const localPage = targetPage - cursor;
        const pageImg = await workflow.deps.py
          .renderSinglePage(raw, file.mime, localPage, signal)
          .catch(catchUnlessAborted(undefined));
        if (!pageImg) return undefined;
        signal?.throwIfAborted();
        const fullBuf = pageImg.full ? Buffer.from(pageImg.full, 'base64') : Buffer.alloc(0);
        const previewBuf = pageImg.preview ? Buffer.from(pageImg.preview, 'base64') : Buffer.alloc(0);
        if (fullBuf.length > 0) {
          await storage.put(pageKey('paper', p.id, targetPage, 'full'), fullBuf).catch(() => {});
        }
        if (previewBuf.length > 0) {
          await storage.put(pageKey('paper', p.id, targetPage, 'preview'), previewBuf).catch(() => {});
        }
        if (resolution === 'preview') {
          return previewBuf.length > 0 ? previewBuf : fullBuf.length > 0 ? fullBuf : undefined;
        }
        return fullBuf.length > 0 ? fullBuf : previewBuf.length > 0 ? previewBuf : undefined;
      }
      cursor += filePages;
    }
    return undefined;
  }
  app.post(
    prefix + '/papers/:id/questions/:qid/recrop-figure',
    {
      schema: {
        params: one.extend({ qid: id }),
        body: recropPaperQuestionFigureInput,
      },
    },
    async (req) => {
      const a = await teacher(req);
      const p = await read(a, req.params.id);
      requireState(p.status === 'done', '试卷尚未完成');
      if (p.pageCount <= 0 || req.body.page > p.pageCount) {
        bad('目标页码超出试卷总页数');
      }
      const existingQ = exists(await db.get('paperQuestions', req.params.qid));
      if (existingQ.paperId !== p.id) {
        throw new HttpError(404, '题目不存在');
      }
      limitUpload(a.id);

      const pageBuf = await loadOrRenderPaperPage(p, req.body.page, 'full');
      if (!pageBuf) {
        throw new HttpError(404, '原卷页图不存在，无法重裁配图');
      }
      const cropped = await cropPageFigure(pageBuf, req.body.bbox, {
        cleanBackground: req.body.cleanBackground ?? true,
        paddingRatio: 0,
      });
      if (!cropped || cropped.length === 0) {
        return bad('框选区域过小或图片损坏，请适当放大选区后重试');
      }

      const nextFigureKey = existingQ.questionId
        ? `questions/${existingQ.questionId}/figures/recrop-${randomUUID()}.jpg`
        : `papers/${p.id}/figures/recrop-${existingQ.id}-${randomUUID()}.jpg`;
      await storage.put(nextFigureKey, cropped);
      const pageDims = (await readImageDimensions(pageBuf)) ?? { width: 1600, height: 2263 };

      let saved: typeof existingQ;
      let retiredKeys: string[] = [];
      try {
        const txResult = await withLockOrderRetry(() =>
          db.transaction(async (tx) => {
            const preLiveQ = await tx.get('paperQuestions', existingQ.id);
            let livePoolQ: PoolQuestion | undefined;
            if (preLiveQ?.questionId) {
              const locked = await lockPapersAndQuestion(tx, preLiveQ.questionId, [p.id]);
              livePoolQ = locked.liveQuestion;
            } else {
              await tx.lock('papers', p.id);
            }
            const livePaper = exists(await tx.get('papers', p.id));
            own(a, livePaper.ownerId);
            requireState(livePaper.status === 'done', '试卷尚未完成');
            const liveQ = exists(await tx.get('paperQuestions', existingQ.id));
            if (liveQ.paperId !== livePaper.id) {
              throw new HttpError(404, '题目不存在');
            }
            const stamp = nextUpdatedAt(livePaper.updatedAt, liveQ.updatedAt);
            const updated = await tx.put('paperQuestions', {
              ...liveQ,
              figureImageKey: nextFigureKey,
              figureMode: 'image',
              updatedAt: stamp,
            });
            const retired = new Set<string>();
            if (liveQ.figureImageKey && liveQ.figureImageKey !== nextFigureKey) {
              retired.add(liveQ.figureImageKey);
            }
            const allAffectedPqIds = new Set<string>([liveQ.id]);
            // 若绑定了题池题，同步刷新题池题与跨卷镜像 paper_questions（SSOT 一处修图，全站同步）
            if (liveQ.questionId) {
              const poolQToUpdate = livePoolQ ?? (await tx.lock('questions', liveQ.questionId));
              if (poolQToUpdate) {
                if (poolQToUpdate.figureImageKey && poolQToUpdate.figureImageKey !== nextFigureKey) {
                  retired.add(poolQToUpdate.figureImageKey);
                }
                await tx.put('questions', {
                  ...poolQToUpdate,
                  figureImageKey: nextFigureKey,
                  figureMode: 'image',
                  updatedAt: stamp,
                });
              }
              const siblingPqs = await tx.list('paperQuestions', { questionId: liveQ.questionId });
              for (const sib of siblingPqs) {
                allAffectedPqIds.add(sib.id);
                if (sib.id === liveQ.id) continue;
                if (sib.figureImageKey && sib.figureImageKey !== nextFigureKey) {
                  retired.add(sib.figureImageKey);
                }
                await tx.put('paperQuestions', {
                  ...sib,
                  figureImageKey: nextFigureKey,
                  figureMode: 'image',
                  updatedAt: stamp,
                });
              }
            }
            // 同步刷新全部关联错题记录（覆盖当前卷与所有兄弟卷的 paperQuestionId 及 questionId），按 id 升序防死锁
            const { mistakes } = await lockLinkedMistakes(tx, liveQ.questionId, [...allAffectedPqIds]);
            for (const lockedM of mistakes) {
              if (lockedM.figureImageKey && lockedM.figureImageKey !== nextFigureKey) {
                retired.add(lockedM.figureImageKey);
              }
              await tx.put('mistakes', {
                ...lockedM,
                ...(liveQ.questionId ? { questionId: liveQ.questionId } : {}),
                figureImageKey: nextFigureKey,
                figureMode: 'image',
                updatedAt: stamp,
              });
            }
            const docPage = await ensurePaperDocumentPage(tx, {
              paperId: livePaper.id,
              pageIndex: req.body.page,
              widthPx: pageDims.width,
              heightPx: pageDims.height,
              fullImageKey: pageKey('paper', livePaper.id, req.body.page, 'full'),
              previewImageKey: pageKey('paper', livePaper.id, req.body.page, 'preview'),
              at: stamp,
            });
            await upsertSpatialRegion(
              tx,
              {
                documentPageId: docPage.id,
                targetType: 'question_stem_figure',
                targetId: updated.id,
                subKey: '',
                bboxNorm: req.body.bbox,
                rawReportedPage: req.body.page,
                cropImageKey: nextFigureKey,
                cropMode: 'raw_manual',
                origin: 'teacher_manual',
                verificationStatus: 'verified',
                verificationNote: '',
              },
              stamp,
            );
            if (updated.questionId && updated.questionId !== updated.id) {
              await deleteSpatialRegionsForTargets(tx, [updated.questionId], {
                targetType: 'question_stem_figure',
                paperId: livePaper.id,
              });
            }
            return {
              updated,
              retiredKeys: [...retired],
            };
          }),
        );
        saved = txResult.updated;
        retiredKeys = txResult.retiredKeys;
      } catch (err) {
        await storage.delete(nextFigureKey).catch(() => {});
        throw err;
      }

      if (retiredKeys.length > 0) {
        await cleanupRetiredQuestionFigureKeys(db, storage, retiredKeys).catch(() => {});
      }
      return {
        ...stripEmbedding(saved),
        hasFigureImage: Boolean(saved.figureImageKey),
      };
    },
  );
  app.post(
    prefix + '/papers/:id/questions/:qid/redraw-figure',
    { schema: { params: one.extend({ qid: id }) } },
    async (req, reply) => {
      const a = await teacher(req);
      const body = parseOptionalBody(req, redrawQuestionFigureInput);
      const p = await read(a, req.params.id);
      requireState(p.status === 'done', '试卷尚未完成');
      const existingQ = exists(await db.get('paperQuestions', req.params.qid));
      if (existingQ.paperId !== p.id) {
        throw new HttpError(404, '题目不存在');
      }
      const linkedPoolQ = existingQ.questionId
        ? (await listLite(db, 'questions', { id: existingQ.questionId }))[0]
        : undefined;
      const targetForRedraw = linkedPoolQ ?? existingQ;

      const { signal, clientSignal, timeoutSignal, cleanup } = createInteractiveAbortSignal(
        req,
        reply,
        RECOGNIZE_QUESTION_TIMEOUT_MS,
      );
      const assertNotAborted = () => {
        if (timeoutSignal.aborted) throw new HttpError(504, 'AI 矢量重绘超时，请重试');
        if (clientSignal.aborted || req.raw.aborted || reply.raw.destroyed) {
          throw new HttpError(499, '客户端已取消请求');
        }
      };
      try {
        assertNotAborted();
        const preferredSpatial = await findPreferredPaperPageForQuestion(db, p.id, [
          existingQ.id,
          targetForRedraw.id,
        ]);
        let redrawn: Awaited<ReturnType<typeof redrawQuestionDiagramCore>>;
        try {
          redrawn = await redrawQuestionDiagramCore(ctx, a, targetForRedraw, body, {
            fallbackPageBuf:
              p.pageCount >= 1
                ? async () => {
                    signal.throwIfAborted();
                    if (
                      preferredSpatial &&
                      preferredSpatial.pageIndex <= p.pageCount &&
                      preferredSpatial.verificationStatus !== 'page_mismatch_warning'
                    ) {
                      const fullBuf = await loadOrRenderPaperPage(
                        p,
                        preferredSpatial.pageIndex,
                        'full',
                        signal,
                      );
                      if (fullBuf) {
                        const croppedRef = await cropPageFigure(fullBuf, preferredSpatial.bboxNorm, {
                          cleanBackground: false,
                        });
                        if (croppedRef && croppedRef.length > 0) return croppedRef;
                        return fullBuf;
                      }
                    }
                    const fallbackPage =
                      preferredSpatial && preferredSpatial.pageIndex <= p.pageCount
                        ? preferredSpatial.pageIndex
                        : 1;
                    return loadOrRenderPaperPage(p, fallbackPage, 'preview', signal);
                  }
                : undefined,
            signal,
          });
        } catch (err) {
          assertNotAborted();
          throw err;
        }
        assertNotAborted();

        let autoLocalEmbed = false;
        try {
          const target = await workflow.resolveEmbeddingTarget(p.ownerId);
          autoLocalEmbed = target.mode !== 'off' && !target.usesExternal;
        } catch {
          autoLocalEmbed = false;
        }
        assertNotAborted();

        const savedPq = await withLockOrderRetry(() =>
          db.transaction(async (tx) => {
            assertNotAborted();
            const preLiveQ = await tx.get('paperQuestions', existingQ.id);
            let livePoolQ: PoolQuestion | undefined;
            if (preLiveQ?.questionId) {
              const locked = await lockPapersAndQuestion(tx, preLiveQ.questionId, [p.id]);
              livePoolQ = locked.liveQuestion;
            } else {
              await tx.lock('papers', p.id);
            }
            const livePaper = exists(await tx.get('papers', p.id));
            own(a, livePaper.ownerId);
            requireState(livePaper.status === 'done', '试卷尚未完成');
            const liveQ = exists(await tx.get('paperQuestions', existingQ.id));
            if (liveQ.paperId !== livePaper.id) {
              throw new HttpError(404, '题目不存在');
            }
            assertNotAborted();
            const stamp = nextUpdatedAt(livePaper.updatedAt, liveQ.updatedAt);
            if (liveQ.questionId) {
              const poolQ = livePoolQ ?? (await tx.lock('questions', liveQ.questionId));
              if (poolQ) {
                const updatedPoolQ = await tx.put('questions', {
                  ...poolQ,
                  figureSvg: redrawn.figureSvg,
                  figureTikz: redrawn.figureTikz,
                  diagramSpec: redrawn.diagramSpec,
                  figureKind: redrawn.figureKind,
                  figureMode: 'svg',
                  updatedAt: stamp,
                });
                const retired = new Set<string>();
                await syncPoolQuestionToPapersAndMistakes(tx, {
                  updated: updatedPoolQ,
                  previousDefaultMaxScore: poolQ.defaultMaxScore,
                  stamp,
                  retired,
                  autoLocalEmbed,
                });
                const refreshed = exists(await tx.get('paperQuestions', liveQ.id));
                assertNotAborted();
                return refreshed;
              }
            }
            const updated = await tx.put('paperQuestions', {
              ...liveQ,
              figureSvg: redrawn.figureSvg,
              figureTikz: redrawn.figureTikz,
              diagramSpec: redrawn.diagramSpec,
              figureKind: redrawn.figureKind,
              figureMode: 'svg',
              updatedAt: stamp,
            });
            const paperQs = (await listLite(tx, 'paperQuestions', { paperId: livePaper.id })).sort(byOrder);
            await tx.put('papers', {
              ...livePaper,
              fullLatex: renderPaperFullLatex(livePaper.title, paperQs),
              updatedAt: stamp,
            });
            const { mistakes } = await lockLinkedMistakes(tx, liveQ.questionId, [liveQ.id]);
            for (const lockedM of mistakes) {
              await tx.put('mistakes', {
                ...lockedM,
                figureSvg: redrawn.figureSvg,
                figureMode: 'svg',
                updatedAt: stamp,
              });
            }
            assertNotAborted();
            return updated;
          }),
        );

        return stripEmbedding(savedPq);
      } finally {
        cleanup();
      }
    },
  );
  app.delete(
    prefix + '/paper-questions/:qid',
    {
      schema: {
        params,
        querystring: z.object({ expectedUpdatedAt: z.string().datetime({ offset: true }).optional() }),
      },
    },
    async (req, reply) => {
      const a = await teacher(req),
        q = exists(await db.get('paperQuestions', req.params.qid));
      await editQuestion(a, q.paperId, q.id, null, { expectedUpdatedAt: req.query.expectedUpdatedAt });
      return reply.code(204).send();
    },
  );
  app.post(
    prefix + '/paper-questions/:qid/split',
    { schema: { params, body: splitPaperQuestionInput } },
    async (req) => {
      const a = await teacher(req),
        target = exists(await db.get('paperQuestions', req.params.qid));
      const splitTxRes = await withLockOrderRetry(() =>
        db.transaction(async (tx) => {
          // 严格全局锁序：batches(asc) -> papers -> questions(asc) -> assignments(asc) -> submissions(asc) -> paperItems(asc) -> paperQuestions(asc) -> mistakes(asc)
          const { paper: p, batches } = await lockPaperBatches(tx, target.paperId);
          own(a, p.ownerId);
          requireState(p.status === 'done', '试卷尚未完成');
          const allInitial = (await tx.list('paperQuestions', { paperId: p.id })).sort(byOrder);
          const initialLive = exists(allInitial.find((x) => x.id === target.id));
          const otherNos = new Set(
            allInitial.filter((x) => x.id !== initialLive.id).map((x) => normalizeQuestionNo(x.no)),
          );
          const seenNew = new Set<string>();
          const preparedParts = req.body.parts.map((part, idx) => {
            const normNo = normalizeQuestionNo(part.no);
            if (otherNos.has(normNo) || seenNew.has(normNo)) bad(`题号「${part.no}」重复`);
            seenNew.add(normNo);
            const prep = prepareQuestion(
              questionInput.parse({
                no: part.no,
                kind: part.kind ?? initialLive.kind,
                maxScore: part.maxScore,
                stemLatex: part.stemLatex,
                optionsJson: part.optionsJson ?? [],
                answerLatex: part.answerLatex ?? '',
                analysisLatex: part.analysisLatex ?? '',
                figureSvg: null,
                figureTikz: null,
                figureCaption: null,
                knowledgePoints: initialLive.knowledgePoints,
              }),
            );
            const isFirst = idx === 0;
            const figSvg = isFirst ? initialLive.figureSvg : null;
            const figTikz = isFirst ? initialLive.figureTikz : null;
            const figCap = isFirst ? initialLive.figureCaption : null;
            const figImg = isFirst ? initialLive.figureImageKey : null;
            const figMode = isFirst ? initialLive.figureMode : 'auto';
            const norm = normalizeQuestionContent({
              kind: prep.kind,
              stemLatex: prep.stemLatex,
              optionsJson: prep.optionsJson,
              structuredOptions: prep.structuredOptions,
              optionLayout: prep.optionLayout,
              parts: prep.parts,
              figureKind: prep.figureKind,
              figureSvg: figSvg,
              figureTikz: figTikz,
              figureImageKey: figImg,
              knowledgePoints: prep.knowledgePoints,
            });
            return { part: prep, isFirst, figSvg, figTikz, figCap, figImg, figMode, norm };
          });

          // 预锁全部关联母题与指纹候选母题（严格按码点升序，杜绝 mistakes -> questions 逆序死锁）
          const allInitialItems = await tx.list('paperItems', { paperId: p.id });
          const initialLiveItem = allInitialItems.find((it) => it.id === initialLive.id);
          const candidateQids = new Set<string>();
          if (initialLive.questionId) candidateQids.add(initialLive.questionId);
          if (initialLiveItem?.questionId) candidateQids.add(initialLiveItem.questionId);
          const uniqueFingerprints = [
            ...new Set(preparedParts.map((item) => item.norm.contentFingerprint).filter(Boolean)),
          ].sort(compareLockId);
          for (const fp of uniqueFingerprints) {
            const cands = await listLite(tx, 'questions', {
              ownerId: p.ownerId,
              contentFingerprint: fp,
            });
            for (const c of cands) {
              if (c.poolStatus === 'verified') candidateQids.add(c.id);
            }
          }
          const lockedPoolQuestions = new Map<string, PoolQuestion>();
          for (const qid of [...candidateQids].sort(compareLockId)) {
            const lockedQ = await tx.lock('questions', qid);
            if (lockedQ) lockedPoolQuestions.set(qid, lockedQ);
          }

          // 禁止在已发布批次或批改/待批作业进行中拆题破坏评分槽位
          await assertPaperIdleForSplit(tx, p, batches);

          // 按全局锁序锁定 paperItems(asc) -> paperQuestions(asc)
          const itemIdsToLock = [...new Set(allInitialItems.map((it) => it.id))].sort(compareLockId);
          const lockedItemsById = new Map<string, Entities['paperItems']>();
          for (const itemId of itemIdsToLock) {
            const li = await tx.lock('paperItems', itemId);
            if (li) lockedItemsById.set(itemId, li);
          }
          const pqIdsToLock = [...new Set(allInitial.map((pq) => pq.id))].sort(compareLockId);
          const all: PaperQuestion[] = [];
          for (const pqId of pqIdsToLock) {
            const lpq = await tx.lock('paperQuestions', pqId);
            if (lpq) all.push(lpq);
          }
          all.sort(byOrder);
          const live = exists(all.find((x) => x.id === target.id));
          const liveItem = lockedItemsById.get(live.id);
          const retired = new Set<string>(collectQuestionFigureKeys(live));
          const stamp = nextUpdatedAt(p.updatedAt, ...all.map((row) => row.updatedAt));
          const idx = all.findIndex((x) => x.id === live.id);
          const shift = preparedParts.length - 1;
          // 统一紧致分配顺序：idx 之前为 0..idx-1，拆出小问占 idx..idx+shift，之后紧接 idx+shift+1..
          for (let i = all.length - 1; i > idx; i--) {
            const nextOrder = i + shift;
            if (all[i].orderIndex !== nextOrder) {
              await tx.put('paperQuestions', { ...all[i], orderIndex: nextOrder, updatedAt: stamp });
            }
          }
          for (let i = 0; i < idx; i++) {
            if (all[i].orderIndex !== i) {
              await tx.put('paperQuestions', { ...all[i], orderIndex: i, updatedAt: stamp });
            }
          }

          const inserted: PaperQuestion[] = [];
          let firstSyncedPoolQ: PoolQuestion | null = null;
          for (let i = 0; i < preparedParts.length; i++) {
            const { part, isFirst, figTikz, figCap, figImg, figMode, norm } = preparedParts[i];
            const slotId = isFirst ? live.id : randomUUID();

            let partQuestionId: string | null = null;
            let syncedPoolQ: PoolQuestion | null = null;
            let reusedPoolQ = false;
            let updatedOldPoolInPlace = false;
            if (isFirst && live.questionId) {
              const oldPoolQ = lockedPoolQuestions.get(live.questionId);
              if (oldPoolQ && oldPoolQ.usageCount <= 1) {
                for (const prevKey of collectQuestionFigureKeys(oldPoolQ)) {
                  retired.add(prevKey);
                }
                syncedPoolQ = await tx.put('questions', {
                  ...oldPoolQ,
                  kind: part.kind,
                  defaultMaxScore: part.maxScore,
                  stemLatex: norm.stemLatex,
                  optionsJson: norm.optionsJson,
                  structuredOptions: norm.structuredOptions,
                  optionLayout: norm.optionLayout,
                  parts: norm.parts,
                  answerLatex: part.answerLatex,
                  analysisLatex: part.analysisLatex,
                  answerSource: part.answerSource ?? 'none',
                  figureKind: part.figureKind ?? 'none',
                  diagramSpec: part.diagramSpec ?? null,
                  figureSvg: norm.figureSvg,
                  figureTikz: figTikz,
                  figureCaption: figCap,
                  figureImageKey: figImg,
                  figureMode: figMode,
                  knowledgePoints: part.knowledgePoints,
                  rubric: part.rubric,
                  contentFingerprint: norm.contentFingerprint,
                  normalizedText: norm.normalizedText,
                  embedding: null,
                  embeddingSpace: '',
                  updatedAt: stamp,
                });
                lockedPoolQuestions.set(syncedPoolQ.id, syncedPoolQ);
                partQuestionId = syncedPoolQ.id;
                updatedOldPoolInPlace = true;
              } else {
                if (oldPoolQ) {
                  const decremented = await tx.put('questions', {
                    ...oldPoolQ,
                    usageCount: Math.max(0, oldPoolQ.usageCount - 1),
                    updatedAt: stamp,
                  });
                  lockedPoolQuestions.set(decremented.id, decremented);
                }
                const createdRes = await findOrCreatePoolQuestion(tx, {
                  ownerId: p.ownerId,
                  subject: p.subject,
                  sourceKind: p.sourceKind,
                  kind: part.kind,
                  maxScore: part.maxScore,
                  stemLatex: norm.stemLatex,
                  optionsJson: norm.optionsJson,
                  structuredOptions: norm.structuredOptions,
                  optionLayout: norm.optionLayout,
                  parts: norm.parts,
                  answerLatex: part.answerLatex,
                  analysisLatex: part.analysisLatex,
                  answerSource: part.answerSource ?? 'none',
                  figureKind: part.figureKind ?? 'none',
                  diagramSpec: part.diagramSpec ?? null,
                  figureSvg: norm.figureSvg,
                  figureTikz: figTikz,
                  figureCaption: figCap,
                  figureImageKey: figImg,
                  figureMode: figMode,
                  knowledgePoints: part.knowledgePoints,
                  rubric: part.rubric,
                  contentFingerprint: norm.contentFingerprint,
                  normalizedText: norm.normalizedText,
                  embedding: null,
                  embeddingSpace: '',
                  at: stamp,
                  prelocked: lockedPoolQuestions,
                });
                syncedPoolQ = createdRes.question;
                reusedPoolQ = createdRes.reused;
                partQuestionId = createdRes.question.id;
              }
            } else {
              const createdRes = await findOrCreatePoolQuestion(tx, {
                ownerId: p.ownerId,
                subject: p.subject,
                sourceKind: p.sourceKind,
                kind: part.kind,
                maxScore: part.maxScore,
                stemLatex: norm.stemLatex,
                optionsJson: norm.optionsJson,
                structuredOptions: norm.structuredOptions,
                optionLayout: norm.optionLayout,
                parts: norm.parts,
                answerLatex: part.answerLatex,
                analysisLatex: part.analysisLatex,
                answerSource: part.answerSource ?? 'none',
                figureKind: part.figureKind ?? 'none',
                diagramSpec: part.diagramSpec ?? null,
                figureSvg: norm.figureSvg,
                figureTikz: figTikz,
                figureCaption: figCap,
                figureImageKey: figImg,
                figureMode: figMode,
                knowledgePoints: part.knowledgePoints,
                rubric: part.rubric,
                contentFingerprint: norm.contentFingerprint,
                normalizedText: norm.normalizedText,
                embedding: null,
                embeddingSpace: '',
                at: stamp,
                prelocked: lockedPoolQuestions,
              });
              syncedPoolQ = createdRes.question;
              reusedPoolQ = createdRes.reused;
              partQuestionId = createdRes.question.id;
            }

            const slotScores = syncedPoolQ
              ? resolveCompositeSlotScores(syncedPoolQ.parts, syncedPoolQ.defaultMaxScore, part.maxScore, null)
              : { maxScore: part.maxScore, partScoresOverride: null };

            if (partQuestionId) {
              await tx.put('paperItems', {
                id: slotId,
                paperId: p.id,
                questionId: partQuestionId,
                ownerId: p.ownerId,
                orderIndex: idx + i,
                no: part.no,
                maxScore: slotScores.maxScore,
                partScoresOverride: slotScores.partScoresOverride,
                rubricOverride: null,
                createdAt: isFirst ? (liveItem?.createdAt ?? live.createdAt) : stamp,
                updatedAt: stamp,
              });
            }

            const pqSource = reusedPoolQ && syncedPoolQ ? syncedPoolQ : null;
            inserted.push(
              await tx.put('paperQuestions', {
                ...part,
                id: slotId,
                ownerId: p.ownerId,
                paperId: p.id,
                questionId: partQuestionId,
                orderIndex: idx + i,
                maxScore: slotScores.maxScore,
                kind: pqSource ? pqSource.kind : part.kind,
                stemLatex: pqSource ? pqSource.stemLatex : norm.stemLatex,
                optionsJson: pqSource ? pqSource.optionsJson : norm.optionsJson,
                structuredOptions: pqSource ? pqSource.structuredOptions : norm.structuredOptions,
                optionLayout: pqSource ? pqSource.optionLayout : norm.optionLayout,
                parts: pqSource
                  ? applyPartScoresOverride(pqSource.parts, slotScores.partScoresOverride)
                  : norm.parts,
                answerLatex: pqSource ? pqSource.answerLatex : part.answerLatex,
                analysisLatex: pqSource ? pqSource.analysisLatex : part.analysisLatex,
                answerSource: pqSource ? pqSource.answerSource : (part.answerSource ?? 'none'),
                figureKind: pqSource ? pqSource.figureKind : (part.figureKind ?? 'none'),
                diagramSpec: pqSource ? pqSource.diagramSpec : (part.diagramSpec ?? null),
                figureSvg: pqSource ? pqSource.figureSvg : norm.figureSvg,
                figureTikz: pqSource ? pqSource.figureTikz : figTikz,
                figureCaption: pqSource ? pqSource.figureCaption : figCap,
                figureImageKey: pqSource ? pqSource.figureImageKey : figImg,
                figureMode: pqSource ? pqSource.figureMode : figMode,
                knowledgePoints: pqSource ? pqSource.knowledgePoints : part.knowledgePoints,
                rubric: pqSource ? pqSource.rubric : part.rubric,
                normalizedText: pqSource ? pqSource.normalizedText : norm.normalizedText,
                embedding: pqSource ? pqSource.embedding : null,
                embeddingSpace: pqSource ? pqSource.embeddingSpace : '',
                createdAt: isFirst ? live.createdAt : stamp,
                updatedAt: stamp,
              }),
            );

            if (isFirst && syncedPoolQ && updatedOldPoolInPlace) {
              firstSyncedPoolQ = syncedPoolQ;
            }
            for (const keptKey of collectQuestionFigureKeys(inserted[inserted.length - 1])) {
              retired.delete(keptKey);
            }
            if (syncedPoolQ) {
              for (const keptKey of collectQuestionFigureKeys(syncedPoolQ)) {
                retired.delete(keptKey);
              }
            }
          }

          if (inserted.length > 0) {
            await pruneStaleSpatialRegionsForQuestion(
              tx,
              [live.id, ...(live.questionId ? [live.questionId] : [])],
              inserted[0],
              { paperId: p.id },
            );
          }

          const refreshed = (await tx.list('paperQuestions', { paperId: p.id })).sort(byOrder);
          await syncPaperItemOrder(tx, p.id, refreshed, stamp);
          await tx.put('papers', { ...p, fullLatex: renderPaperFullLatex(p.title, refreshed), updatedAt: stamp });

          // 所有 questions / paperItems / paperQuestions 写入全部完成后，统一在锁序末端按 id 升序同步 mistakes
          if (firstSyncedPoolQ) {
            await syncLinkedMistakesForQuestion(tx, {
              updated: firstSyncedPoolQ,
              linkedPqIds: [live.id],
              stamp,
              retired,
              autoLocalEmbed: false,
            });
          }

          return { rows: inserted.map(stripEmbedding), retiredKeys: [...retired] };
        }),
      );
      if (splitTxRes.retiredKeys.length > 0) {
        await cleanupRetiredQuestionFigureKeys(db, storage, splitTxRes.retiredKeys).catch(() => {});
      }
      return splitTxRes.rows;
    },
  );
  app.post(
    prefix + '/papers/:id/questions/merge',
    { schema: { params: one, body: mergePaperQuestionsInput } },
    async (req) => {
      const a = await teacher(req);
      const idSet = new Set(req.body.questionIds);
      if (idSet.size !== req.body.questionIds.length || idSet.size < 2) {
        bad('请至少选择 2 道不同的题目进行合并');
      }
      let autoLocalEmbed = false;
      const prePaper = await db.get('papers', req.params.id);
      const targetOwnerId = prePaper?.ownerId ?? a.id;
      try {
        const target = await workflow.resolveEmbeddingTarget(targetOwnerId);
        autoLocalEmbed = target.mode !== 'off' && !target.usesExternal;
      } catch {
        autoLocalEmbed = false;
      }
      return db.transaction(async (tx) => {
        const { paper: p, batches } = await lockPaperBatches(tx, req.params.id);
        own(a, p.ownerId);
        requireState(p.status === 'done', '试卷尚未完成');
        const all = (await tx.list('paperQuestions', { paperId: p.id })).sort(byOrder);
        const positions: number[] = [];
        const picked: typeof all = [];
        for (let i = 0; i < all.length; i++) {
          if (idSet.has(all[i].id)) {
            positions.push(i);
            picked.push(all[i]);
          }
        }
        if (picked.length !== idSet.size) bad('部分题目不存在或不属于当前试卷');
        for (let i = 1; i < positions.length; i++) {
          if (positions[i] !== positions[i - 1] + 1) {
            bad('只能合并相邻连续的题目');
          }
        }
        const remainingOutside = all.filter((q) => !idSet.has(q.id));
        const targetNo =
          req.body.no?.trim() ||
          inferMergedQuestionNo(
            picked.map((q) => q.no),
            remainingOutside.map((q) => q.no),
          );
        const normNo = normalizeQuestionNo(targetNo);
        if (remainingOutside.some((q) => normalizeQuestionNo(q.no) === normNo)) {
          bad('合并后的题号与现有题目冲突');
        }
        const [first, ...rest] = picked;
        const combinedRubric = picked.flatMap((q) => q.rubric);
        if (combinedRubric.length > 30) {
          bad(`合并后采分点总数（${combinedRubric.length}）超过上限 30 条，请先精简后再合并`);
        }
        const combinedOptions = picked.flatMap((q) => q.optionsJson);
        if (combinedOptions.length > 40) {
          bad(`合并后选项总数（${combinedOptions.length}）超过上限 40 项，请先精简后再合并`);
        }
        const mergedKnowledgePoints = [...new Set(picked.flatMap((q) => q.knowledgePoints))].slice(
          0,
          100,
        );
        const allocatedRubricIds = allocateUniqueIds(combinedRubric.map((item) => item.id));
        const mergedRubric = combinedRubric.map((item, idx) => ({
          ...item,
          id: allocatedRubricIds[idx],
        }));
        const resolvedMaxScore =
          req.body.maxScore !== undefined
            ? Math.round(req.body.maxScore * 100) / 100
            : Math.round(picked.reduce((s, q) => s + q.maxScore, 0) * 100) / 100;
        const useSmartDedup = req.body.dedupSharedStem !== false;
        const mergedStem = useSmartDedup
          ? mergeQuestionStemsSmart(picked.map((q) => ({ no: q.no, stemLatex: q.stemLatex })))
          : picked
              .map((q) => q.stemLatex.trim())
              .filter(Boolean)
              .join('\n\n');
        const mergedAnswer = useSmartDedup
          ? mergeSubquestionBlocksSmart(
              picked.map((q) => ({ no: q.no, text: q.answerLatex })),
              '\n',
            )
          : picked
              .map((q) => q.answerLatex)
              .filter(Boolean)
              .join('\n');
        const mergedAnalysis = useSmartDedup
          ? mergeSubquestionBlocksSmart(
              picked.map((q) => ({ no: q.no, text: q.analysisLatex })),
              '\n\n',
            )
          : picked
              .map((q) => q.analysisLatex)
              .filter(Boolean)
              .join('\n\n');
        const anyHasParts = picked.some((q) => (q.parts ?? []).length > 0);
        let mergedParts: QuestionPart[] = [];
        if (anyHasParts) {
          const rawExpandedParts: QuestionPart[] = picked.flatMap((q) =>
            (q.parts ?? []).length > 0
              ? (q.parts ?? [])
              : [
                  {
                    id: q.id,
                    partNo: q.no,
                    kind: q.kind,
                    maxScore: q.maxScore,
                    stemLatex: q.stemLatex,
                    structuredOptions: q.structuredOptions ?? [],
                    optionLayout: q.optionLayout ?? 'auto',
                    answerLatex: q.answerLatex,
                    analysisLatex: q.analysisLatex,
                    rubric: q.rubric,
                    figureSvg: q.figureSvg,
                    figureImageKey: q.figureImageKey,
                  },
                ],
          );
          if (rawExpandedParts.length > 20) {
            bad(`合并后小问总数（${rawExpandedParts.length}）超过上限 20 项，请先精简后再合并`);
          }
          const allocatedPartIds = allocateUniqueIds(rawExpandedParts.map((pt) => pt.id), 'pt-');
          const usedPartNos = new Set<string>();
          mergedParts = rawExpandedParts.map((pt, idx) => {
            let partNo = pt.partNo;
            if (usedPartNos.has(normalizeQuestionNo(partNo))) {
              let seq = idx + 1;
              while (usedPartNos.has(normalizeQuestionNo(`(${seq})`))) seq++;
              partNo = `(${seq})`;
            }
            usedPartNos.add(normalizeQuestionNo(partNo));
            return {
              ...pt,
              id: allocatedPartIds[idx],
              partNo,
            };
          });
          const mergedPartsTotal = sumPartsMaxScore(mergedParts);
          if (Math.round(mergedPartsTotal * 100) !== Math.round(resolvedMaxScore * 100)) {
            const scaledMap = scalePartScores(mergedParts, resolvedMaxScore);
            mergedParts = applyPartScoresOverride(mergedParts, scaledMap);
          }
        }
        const mergedAnswerSource =
          picked.find((q) => q.answerSource !== 'none')?.answerSource ?? 'none';
        const figureHolder = picked.find((q) => q.figureImageKey);
        const mergedFigureKind =
          figureHolder?.figureKind && figureHolder.figureKind !== 'none'
            ? figureHolder.figureKind
            : (picked.find((q) => q.figureKind !== 'none')?.figureKind ?? 'none');
        const mergedDiagramSpec =
          figureHolder?.diagramSpec ?? picked.find((q) => q.diagramSpec)?.diagramSpec ?? null;
        const mergedStructuredOptions =
          first.kind === 'choice' && picked.every((q) => (q.structuredOptions ?? []).length === 0)
            ? []
            : first.kind === 'choice'
              ? picked.flatMap((q) => q.structuredOptions ?? []).slice(0, 20)
              : [];
        const mergedOptionLayout = first.kind === 'choice' ? (first.optionLayout ?? 'auto') : 'auto';
        const merged = prepareQuestion(
          questionInput.parse({
            no: targetNo,
            kind: first.kind,
            maxScore: resolvedMaxScore,
            stemLatex: mergedStem || first.stemLatex,
            optionsJson: first.kind === 'choice' ? combinedOptions : [],
            structuredOptions: mergedStructuredOptions,
            optionLayout: mergedOptionLayout,
            parts: mergedParts,
            answerLatex: mergedAnswer,
            analysisLatex: mergedAnalysis,
            answerSource: mergedAnswerSource,
            figureKind: mergedFigureKind,
            diagramSpec: mergedDiagramSpec,
            figureSvg: picked.find((q) => q.figureSvg)?.figureSvg ?? null,
            figureTikz: picked.find((q) => q.figureTikz)?.figureTikz ?? null,
            figureCaption: picked.find((q) => q.figureCaption)?.figureCaption ?? null,
            knowledgePoints: mergedKnowledgePoints,
            rubric: mergedRubric,
          }),
        );
        const keptMergedKeys = new Set([
          ...(figureHolder?.figureImageKey ? [figureHolder.figureImageKey] : []),
          ...collectQuestionFigureKeys({
            structuredOptions: merged.structuredOptions,
            parts: merged.parts,
          }),
        ]);
        const retiredMergeFigureKeys = picked
          .flatMap((q) => collectQuestionFigureKeys(q))
          .filter((k) => !keptMergedKeys.has(k));
        const stamp = nextUpdatedAt(p.updatedAt, ...picked.map((row) => row.updatedAt));
        const normMerged = normalizeQuestionContent({
          kind: merged.kind,
          stemLatex: merged.stemLatex,
          optionsJson: merged.optionsJson,
          structuredOptions: merged.structuredOptions,
          optionLayout: merged.optionLayout,
          parts: merged.parts,
          figureKind: merged.figureKind,
          figureSvg: merged.figureSvg,
          figureTikz: merged.figureTikz,
          figureImageKey: figureHolder?.figureImageKey ?? null,
          knowledgePoints: merged.knowledgePoints,
        });
        const textUnchanged =
          first.normalizedText === normMerged.normalizedText && first.embedding !== null;
        const mergedEmbedding = textUnchanged
          ? first.embedding
          : autoLocalEmbed
            ? localTextEmbedding1536(normMerged.normalizedText || normMerged.stemLatex)
            : null;
        const mergedEmbeddingSpace = textUnchanged
          ? first.embeddingSpace
          : autoLocalEmbed
            ? LOCAL_EMBEDDING_SPACE
            : '';

        // 严格遵守全局锁序：在锁定 assignments / submissions / paperItems / paperQuestions 之前，
        // 将所选母题与指纹复用候选母题合并按码点升序统一加锁，杜绝反向锁 questions。
        const allItems = await tx.list('paperItems', { paperId: p.id });
        const pickedIdSet = new Set(picked.map((q) => q.id));
        const pickedNoSet = new Set(picked.map((q) => q.no));
        const pickedQuestionIds = [
          ...new Set(
            [
              ...picked.map((q) => q.questionId),
              ...allItems
                .filter((it) => pickedIdSet.has(it.id) || pickedNoSet.has(it.no))
                .map((it) => it.questionId),
            ].filter((v): v is string => Boolean(v)),
          ),
        ];
        const fingerprintCandidates =
          first.questionId && normMerged.contentFingerprint
            ? await listLite(tx, 'questions', {
                ownerId: p.ownerId,
                contentFingerprint: normMerged.contentFingerprint,
              })
            : [];
        const questionIdsToLock = [
          ...new Set([
            ...pickedQuestionIds,
            ...fingerprintCandidates.filter((c) => c.poolStatus === 'verified').map((c) => c.id),
          ]),
        ].sort(compareLockId);
        const lockedPoolQuestions = new Map<string, PoolQuestion>();
        for (const qid of questionIdsToLock) {
          const lockedQ = await tx.lock('questions', qid);
          if (lockedQ) lockedPoolQuestions.set(qid, lockedQ);
        }
        await assertPaperIdleForMerge(tx, p, batches);
        await assertSlotsUnusedForMerge(tx, p.id, picked);

        let mergedQuestionId = first.questionId ?? null;
        let mergedPoolQ: PoolQuestion | null = null;
        if (mergedQuestionId) {
          const oldFirstPool = lockedPoolQuestions.get(mergedQuestionId);
          const poolResultCount = oldFirstPool
            ? await countRows(tx, 'questionResults', { questionId: oldFirstPool.id })
            : 0;
          const poolMistakeCount = oldFirstPool
            ? await countRows(tx, 'mistakes', { questionId: oldFirstPool.id })
            : 0;
          if (oldFirstPool && oldFirstPool.usageCount <= 1 && poolResultCount === 0 && poolMistakeCount === 0) {
            mergedPoolQ = await tx.put('questions', {
              ...oldFirstPool,
              kind: merged.kind,
              defaultMaxScore: merged.maxScore,
              stemLatex: normMerged.stemLatex,
              optionsJson: normMerged.optionsJson,
              structuredOptions: normMerged.structuredOptions,
              optionLayout: normMerged.optionLayout,
              parts: normMerged.parts,
              answerLatex: merged.answerLatex,
              analysisLatex: merged.analysisLatex,
              answerSource: merged.answerSource ?? 'none',
              figureKind: merged.figureKind ?? 'none',
              diagramSpec: merged.diagramSpec ?? null,
              figureSvg: normMerged.figureSvg,
              figureTikz: merged.figureTikz,
              figureCaption: merged.figureCaption,
              figureImageKey: figureHolder?.figureImageKey ?? null,
              figureMode: figureHolder?.figureMode ?? first.figureMode,
              knowledgePoints: merged.knowledgePoints,
              rubric: merged.rubric,
              contentFingerprint: normMerged.contentFingerprint,
              normalizedText: normMerged.normalizedText,
              embedding: mergedEmbedding,
              embeddingSpace: mergedEmbeddingSpace,
              updatedAt: nextUpdatedAt(oldFirstPool.updatedAt, stamp),
            });
            lockedPoolQuestions.set(mergedPoolQ.id, mergedPoolQ);
          } else {
            const { question: createdQ } = await findOrCreatePoolQuestion(tx, {
              ownerId: p.ownerId,
              subject: p.subject,
              sourceKind: p.sourceKind,
              kind: merged.kind,
              maxScore: merged.maxScore,
              stemLatex: normMerged.stemLatex,
              optionsJson: normMerged.optionsJson,
              structuredOptions: normMerged.structuredOptions,
              optionLayout: normMerged.optionLayout,
              parts: normMerged.parts,
              answerLatex: merged.answerLatex,
              analysisLatex: merged.analysisLatex,
              answerSource: merged.answerSource ?? 'none',
              figureKind: merged.figureKind ?? 'none',
              diagramSpec: merged.diagramSpec ?? null,
              figureSvg: normMerged.figureSvg,
              figureTikz: merged.figureTikz,
              figureCaption: merged.figureCaption,
              figureImageKey: figureHolder?.figureImageKey ?? null,
              figureMode: figureHolder?.figureMode ?? first.figureMode,
              knowledgePoints: merged.knowledgePoints,
              rubric: merged.rubric,
              contentFingerprint: normMerged.contentFingerprint,
              normalizedText: normMerged.normalizedText,
              embedding: mergedEmbedding,
              embeddingSpace: mergedEmbeddingSpace,
              at: stamp,
              prelocked: lockedPoolQuestions,
            });
            mergedPoolQ = createdQ;
            mergedQuestionId = createdQ.id;
          }
        }

        const restQuestionIdsToDecrement: Array<string | null> = [];
        const restSpatialTargets: string[] = [];
        for (const r of rest) {
          const rItem = await tx.get('paperItems', r.id);
          restQuestionIdsToDecrement.push(rItem?.questionId ?? r.questionId ?? null);
          restSpatialTargets.push(r.id);
          if (r.questionId) restSpatialTargets.push(r.questionId);
          if (rItem) await tx.remove('paperItems', r.id);
          await tx.remove('paperQuestions', r.id);
        }
        if (restSpatialTargets.length > 0) {
          await deleteSpatialRegionsForTargets(tx, restSpatialTargets, { paperId: p.id });
        }

        const firstItem = await tx.get('paperItems', first.id);
        if (firstItem && mergedQuestionId) {
          await tx.put('paperItems', {
            ...firstItem,
            questionId: mergedQuestionId,
            no: merged.no,
            maxScore: merged.maxScore,
            partScoresOverride: null,
            rubricOverride: null,
            orderIndex: first.orderIndex,
            updatedAt: nextUpdatedAt(firstItem.updatedAt, stamp),
          });
        }
        let saved = await tx.put('paperQuestions', {
          ...merged,
          id: first.id,
          ownerId: p.ownerId,
          paperId: p.id,
          questionId: mergedQuestionId,
          orderIndex: first.orderIndex,
          stemLatex: normMerged.stemLatex,
          optionsJson: normMerged.optionsJson,
          structuredOptions: normMerged.structuredOptions,
          optionLayout: normMerged.optionLayout,
          parts: normMerged.parts,
          figureSvg: normMerged.figureSvg,
          figureImageKey: figureHolder?.figureImageKey ?? null,
          figureMode: figureHolder?.figureMode ?? first.figureMode,
          normalizedText: normMerged.normalizedText,
          embedding: mergedEmbedding,
          embeddingSpace: mergedEmbeddingSpace,
          createdAt: first.createdAt,
          updatedAt: stamp,
        });
        await pruneStaleSpatialRegionsForQuestion(
          tx,
          [saved.id, ...(first.questionId ? [first.questionId] : []), ...(mergedQuestionId ? [mergedQuestionId] : [])],
          saved,
          { paperId: p.id },
        );
        await refreshQuestionUsage(
          tx,
          [...pickedQuestionIds, mergedQuestionId, ...restQuestionIdsToDecrement],
          stamp,
          lockedPoolQuestions,
        );
        if (mergedPoolQ) {
          await syncLinkedMistakesForQuestion(tx, {
            updated: mergedPoolQ,
            linkedPqIds: [first.id],
            stamp,
            retired: new Set<string>(),
            autoLocalEmbed,
          });
        }
        const remainingRaw = (await tx.list('paperQuestions', { paperId: p.id })).sort(byOrder);
        const remaining =
          remainingRaw.length > 1 && remainingRaw.every((q) => hasNaturalQuestionOrder(q.no))
            ? sortQuestionsNaturally(remainingRaw)
            : remainingRaw;
        for (const [idx, row] of remaining.entries()) {
          if (row.orderIndex !== idx) {
            const reindexed = await tx.put('paperQuestions', { ...row, orderIndex: idx, updatedAt: stamp });
            if (reindexed.id === saved.id) saved = reindexed;
          }
        }
        const refreshed = (await tx.list('paperQuestions', { paperId: p.id })).sort(byOrder);
        await syncPaperItemOrder(tx, p.id, refreshed, stamp);
        await tx.put('papers', { ...p, fullLatex: renderPaperFullLatex(p.title, refreshed), updatedAt: stamp });
        return { saved, retiredMergeFigureKeys };
      }).then(async ({ saved, retiredMergeFigureKeys }) => {
        if (retiredMergeFigureKeys.length) {
          await cleanupRetiredQuestionFigureKeys(db, storage, retiredMergeFigureKeys);
        }
        return stripEmbedding(saved);
      });
    },
  );
  app.post(prefix + '/papers/:id/questions/sort', { schema: { params: one } }, async (req) => {
    const a = await teacher(req);
    return db.transaction(async (tx) => {
      const p = exists(await tx.lock('papers', req.params.id));
      own(a, p.ownerId);
      requireState(p.status === 'done', '试卷尚未完成');
      const current = (await tx.list('paperQuestions', { paperId: p.id })).sort(byOrder);
      const sorted = [...current].sort((x, y) => comparePaperQuestionNos(x.no, y.no));
      const unchanged = sorted.every(
        (row, idx) => row.id === current[idx]?.id && row.orderIndex === idx,
      );
      if (unchanged) {
        return sorted.map(stripEmbedding);
      }
      const stamp = nextUpdatedAt(p.updatedAt, ...current.map((row) => row.updatedAt));
      const out = [];
      for (const [orderIndex, row] of sorted.entries()) {
        out.push(
          row.orderIndex === orderIndex
            ? row
            : await tx.put('paperQuestions', { ...row, orderIndex, updatedAt: stamp }),
        );
      }
      await syncPaperItemOrder(tx, p.id, out, stamp);
      await tx.put('papers', { ...p, fullLatex: renderPaperFullLatex(p.title, out), updatedAt: stamp });
      return out.map(stripEmbedding);
    });
  });
  app.post(prefix + '/papers/:id/index', { schema: { params: one } }, async (req, reply) => {
    const a = await teacher(req),
      p = await read(a, req.params.id);
    limitAi(a.id);
    requireState(p.status === 'done', '提取尚未完成');
    const { all } = z.object({ all: z.boolean().optional() }).parse(req.body ?? {});
    const owner = await db.get('users', p.ownerId);
    const mode = owner?.prefs.embeddingMode ?? 'auto';
    requireState(mode !== 'off', '当前账号已关闭向量索引，请在设置页切换检索引擎');
    if (mode === 'provider') {
      const c = await workflow.model(p.ownerId, owner?.prefs.embeddingProviderId ?? null, 'embedding');
      requireState(!!c.embeddingModel, '请先配置外部 Embedding 模型，或将检索引擎切为“自动 / 本地免配置”');
    }
    await enqueue({ type: 'index_vectors', id: p.id, all });
    return reply.code(202).send({ queued: true });
  });
  app.get(
    prefix + '/papers/:id/pages/:page',
    {
      schema: {
        params: one.extend({ page: z.coerce.number().int().min(1) }),
        querystring: z.object({ resolution: z.enum(['preview', 'full']).default('preview') }),
      },
    },
    async (req, reply) => {
      const p = await read(await teacher(req), req.params.id);
      exists(req.params.page <= p.pageCount ? p : undefined);
      const buf =
        (await storage
          .get(pageKey('paper', p.id, req.params.page, req.query.resolution))
          .catch(() => undefined)) ??
        (await loadOrRenderPaperPage(p, req.params.page, req.query.resolution));
      if (!buf) throw new HttpError(404, '试卷页图不存在');
      return reply.header('X-Content-Type-Options', 'nosniff').type('image/jpeg').send(buf);
    },
  );
  app.get(
    prefix + '/papers/:id/export-preflight',
    { schema: { params: one } },
    async (req) => {
      const a = await teacher(req);
      limitExport(a.id);
      const p = await read(a, req.params.id);
      const qs = await questions(p.id);
      return inspectPaperExportPreflight(storage, p, qs, { db });
    },
  );
  app.get(
    prefix + '/papers/:id/export',
    {
      schema: {
        params: one,
        querystring: z.object({
          format: z.enum(['tex', 'md', 'json', 'tex_zip', 'md_zip']).default('tex'),
          showAnswers: z.enum(['true', 'false']).optional(),
        }),
      },
    },
    async (req, reply) => {
      const a = await teacher(req);
      limitExport(a.id);
      const p = await read(a, req.params.id),
        qs = await questions(p.id),
        f = req.query.format,
        showAnswers = req.query.showAnswers !== 'false';
      if (f === 'tex_zip' || f === 'md_zip') {
        const isTex = f === 'tex_zip';
        const { zipBuffer } = await buildExportBundle({
          storage,
          title: p.title,
          questions: qs,
          format: f,
          entryFilename: isTex ? 'paper.tex' : 'paper.md',
          showAnswers,
          includeAnswerSpace: true,
        });
        const suffix = isTex ? 'latex' : 'markdown';
        reply.header(
          'Content-Disposition',
          contentDispositionAttachment(`${p.title}-${suffix}.zip`, `paper-${suffix}.zip`),
        );
        return reply.type('application/zip').send(zipBuffer);
      }
      reply.header('Content-Disposition', contentDispositionAttachment(`${p.title}.${f}`, `paper.${f}`));
      if (f === 'json') {
        const safeQs = showAnswers ? qs : stripPaperAnswersForJson(qs);
        const safePaper = showAnswers
          ? p
          : { ...p, fullLatex: renderPaperFullLatex(p.title, safeQs, { showAnswers: false }) };
        return { ...safePaper, questions: safeQs };
      }
      return reply
        .type('text/plain; charset=utf-8')
        .send(
          f === 'tex'
            ? renderPaperFullLatex(p.title, qs, { showAnswers })
            : renderPaperMarkdown(p.title, qs, { showAnswers }),
        );
    },
  );
  app.get(prefix + '/papers/:id/events', { schema: { params: one } }, async (req, reply) => {
    const authorize = async () => read(await teacher(req), req.params.id);
    const p = await authorize();
    await streamEvents(req, reply, events, 'paper-' + p.id, authorize, () => db.get('papers', p.id));
  });
  app.post(
    prefix + '/questions/search',
    { schema: { body: searchBody.extend({ paperId: id.optional() }) } },
    async (req) => {
      const a = await teacher(req),
        p = req.body.paperId ? await read(a, req.body.paperId) : null;
      const scored = await searchScored(
        ctx,
        'paperQuestions',
        { ownerId: p?.ownerId ?? a.id, paperId: p?.id },
        req.body,
      );
      return scored.map(({ row, matchMeta }) => ({
        ...stripEmbedding(row),
        matchMeta,
      }));
    },
  );
}
