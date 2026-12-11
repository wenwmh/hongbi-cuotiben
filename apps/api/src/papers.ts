import { randomUUID } from 'node:crypto';
import { listIn, listLite } from '@hongbi/db';
import {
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
  paperMarkdown,
  paperTex,
  parseDocxQuestionsLocally,
  prepareQuestion,
  sortQuestionsNaturally,
} from '@hongbi/pi-grader';
import type { PreparedDocxQuestion } from '@hongbi/pi-grader';
import {
  allocateUniqueIds,
  createPaper,
  DOCX_MIME,
  id,
  importDocxPaperInput,
  inlineFigureImageInput,
  mergePaperQuestionsInput,
  normalizeQuestionNo,
  paperPatch,
  questionFields,
  questionInput,
  recognizeQuestionInput,
  recropPaperQuestionFigureInput,
  splitPaperQuestionInput,
  z,
} from '@hongbi/schema';
import type { PaperSourceAsset } from '@hongbi/schema';
import {
  byOrder,
  cleanupRetiredMistakeFigureKeys,
  cropPageFigure,
  ModelConfigurationError,
  now,
} from '@hongbi/worker';
import type { Actor, Context } from './context.js';
import {
  bad,
  contentDispositionAttachment,
  exists,
  HttpError,
  one,
  prefix,
  requireState,
  stripEmbedding,
} from './context.js';
import { removeFiles, saveUploads, streamEvents } from './assets.js';
import { createInteractiveAbortSignal, decodeImageByMagic } from './mistakes.js';
import {
  lockAndValidatePromptTemplateId,
  validatePromptTemplateId,
  withLockedDefaultPrompt,
} from './prompts.js';
import { buildHybridScored, searchBody, searchScored } from './search.js';

const RECOGNIZE_QUESTION_TIMEOUT_MS = 60_000;
const RECOGNIZE_IMAGE_MAX_BYTES = 6 * 1024 * 1024;
const DOCX_IMPORT_MAX_BYTES = 15_000_000;
const IMAGE_MIME_EXT: Record<'image/jpeg' | 'image/png' | 'image/webp', string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

export function paperRoutes(ctx: Context) {
  const { app, teacher, own, workflow, enqueue, limitAi, limitUpload, recordAiUsage } = ctx,
    { db, storage, events } = workflow.deps;
  async function read(a: Actor, id: string) {
    const p = exists(await db.get('papers', id));
    own(a, p.ownerId);
    return p;
  }
  const questions = async (paperId: string) =>
    (await listLite(db, 'paperQuestions', { paperId })).sort(byOrder).map(stripEmbedding);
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
      return db.list('papers', filter);
    },
  );
  app.post(prefix + '/papers', { schema: { body: createPaper } }, async (req, reply) => {
    const a = await teacher(req);
    const { title, subject, promptTemplateId } = req.body;
    if (promptTemplateId !== undefined && promptTemplateId !== null) {
      await validatePromptTemplateId(db, a.id, 'extract_paper', promptTemplateId);
    }
    limitAi(a.id);
    const pid = randomUUID(),
      at = now();
    const files = await saveUploads(
      storage,
      [...req.body.sourceFiles, ...req.body.answerFiles],
      'originals/paper/' + pid,
    );
    const n = req.body.sourceFiles.length;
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
  });
  app.post(
    prefix + '/papers/import-docx',
    { schema: { body: importDocxPaperInput } },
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

      const extracted = await workflow.deps.py.extractDocx(docxBuf).catch(() => {
        throw new HttpError(400, '无法解析该 Word (.docx) 文件，请确认文件完整未加密');
      });
      if (!extracted.text.trim() && extracted.images.length === 0) {
        bad('Word 文件内容为空，未识别到可导入的题目文本');
      }

      let answerExtractedText: string | undefined;
      if (answerBuf) {
        const ansOut = await workflow.deps.py.extractDocx(answerBuf).catch(() => {
          throw new HttpError(400, '无法解析参考答案 Word (.docx) 文件，请确认文件完整未加密');
        });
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
          parsedQuestions = await extractPaperFromDocxText({
            ask: workflow.client(modelCfg),
            text: extracted.text,
            answerText: answerExtractedText,
            availableImageIds,
            promptBody,
            onMeta: (meta) => {
              recordAiUsage(a.id, meta);
              workflow.deps.onAiUsage?.(a.id, meta, 'extract_paper');
            },
          });
          mode = 'ai';
        }
      } else {
        mode = 'local';
        parsedQuestions = parseDocxQuestionsLocally(extracted.text, answerExtractedText, availableImageIds);
      }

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

      const pid = randomUUID();
      const at = now();
      const resolvedTitle = (
        req.body.title?.trim() ||
        req.body.docx.name.replace(/\.docx$/i, '').trim() ||
        'Word 导入试卷'
      ).slice(0, 200);
      const writtenKeys: string[] = [];

      try {
        const docxKey = `originals/paper/${pid}/${randomUUID()}.docx`;
        await storage.put(docxKey, docxBuf);
        writtenKeys.push(docxKey);
        const sourceFiles: PaperSourceAsset[] = [
          { key: docxKey, mime: DOCX_MIME, name: req.body.docx.name, bytes: docxBuf.length },
        ];

        const answerFiles: PaperSourceAsset[] = [];
        if (answerBuf && req.body.answerDocx) {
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
        for (const q of parsedQuestions) {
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
        }

        const persist = async (
          tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
          resolvedPromptTemplateId: string | null,
        ) => {
          const savedPaper = await tx.put('papers', {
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
            fullLatex: paperTex(resolvedTitle, parsedQuestions),
            createdAt: at,
            updatedAt: at,
          });
          const savedQuestions = [];
          for (let idx = 0; idx < parsedQuestions.length; idx++) {
            const { figureImageId, ...rest } = parsedQuestions[idx];
            const boundKey = figureImageId ? (figureKeyByImgId.get(figureImageId) ?? null) : null;
            savedQuestions.push(
              await tx.put('paperQuestions', {
                ...rest,
                id: randomUUID(),
                paperId: pid,
                ownerId: a.id,
                orderIndex: idx,
                figureImageKey: boundKey,
                figureMode: 'auto',
                embedding: autoLocalEmbed
                  ? localTextEmbedding1536(rest.normalizedText || rest.stemLatex)
                  : null,
                embeddingSpace: autoLocalEmbed ? LOCAL_EMBEDDING_SPACE : '',
                createdAt: at,
                updatedAt: at,
              }),
            );
          }
          return { savedPaper, savedQuestions };
        };

        const reqPromptTemplateId = req.body.promptTemplateId;
        const { savedPaper, savedQuestions } =
          reqPromptTemplateId !== undefined
            ? await db.transaction(async (tx) => {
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
    },
  );
  app.post(
    prefix + '/tools/recognize-question',
    { schema: { body: recognizeQuestionInput } },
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
      if (recognized.figure_bbox) {
        const cropped = await cropPageFigure(origBuf, recognized.figure_bbox).catch(() => null);
        if (cropped && cropped.length > 0) {
          croppedFigure = { mime: 'image/jpeg', data: cropped.toString('base64') };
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
          optionsJson: recognized.optionsJson,
          answerLatex: recognized.answerLatex,
          analysisLatex: recognized.analysisLatex,
          knowledgePoints: recognized.knowledgePoints,
          figure_bbox: recognized.figure_bbox,
          figureCaption: recognized.figureCaption,
        },
        croppedFigure,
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
        const qs = (await tx.list('paperQuestions', { paperId: p.id })).sort(byOrder);
        return tx.put('papers', {
          ...live,
          ...req.body,
          fullLatex: paperTex(req.body.title ?? live.title, qs),
          updatedAt: now(),
        });
      });
    },
  );
  app.delete(prefix + '/papers/:id', { schema: { params: one } }, async (req, reply) => {
    const a = await teacher(req);
    const pre = await read(a, req.params.id);
    const deleted = await db.transaction(async (tx) => {
      const live = exists(await tx.lock('papers', pre.id));
      own(a, live.ownerId);
      requireState(!['extracting', 'queued'].includes(live.status), '请等待提取完成');
      const qs = await listLite(tx, 'paperQuestions', { paperId: live.id });
      const retiredFigureKeys = qs.map((q) => q.figureImageKey).filter((k): k is string => Boolean(k));
      await tx.remove('papers', live.id);
      return { paper: live, retiredFigureKeys };
    });
    await removeFiles(storage, [...deleted.paper.sourceFiles, ...deleted.paper.answerFiles]).catch(() => {});
    for (let i = 1; i <= deleted.paper.pageCount; i++) {
      for (const r of ['preview', 'full'] as const) {
        await storage.delete(pageKey('paper', deleted.paper.id, i, r)).catch(() => {});
      }
    }
    if (deleted.retiredFigureKeys.length) {
      await cleanupRetiredMistakeFigureKeys(db, storage, deleted.retiredFigureKeys).catch(() => {});
    }
    return reply.code(204).send();
  });
  async function editQuestion(
    a: Actor,
    pid: string,
    qid: string | undefined,
    fields: Partial<z.infer<typeof questionFields>> | null,
    uploadedFigureImageKey?: string | null,
  ) {
    let autoLocalEmbed = false;
    if (fields) {
      const prePaper = await db.get('papers', pid);
      const targetOwnerId = prePaper?.ownerId ?? a.id;
      try {
        const target = await workflow.resolveEmbeddingTarget(targetOwnerId);
        autoLocalEmbed = target.mode !== 'off' && !target.usesExternal;
      } catch {
        autoLocalEmbed = false;
      }
    }
    return db.transaction(async (tx) => {
      const p = exists(await tx.lock('papers', pid));
      own(a, p.ownerId);
      requireState(p.status === 'done', '试卷尚未完成');
      const old = qid ? exists(await tx.get('paperQuestions', qid)) : null;
      const qs = await tx.list('paperQuestions', { paperId: pid });
      let saved;
      if (fields) {
        const next = prepareQuestion(questionInput.parse({ ...old, ...fields }));
        requireState(
          !qs.some((q) => q.id !== qid && normalizeQuestionNo(q.no) === normalizeQuestionNo(next.no)),
          '题号重复',
        );
        const textUnchanged = old?.normalizedText === next.normalizedText;
        saved = await tx.put('paperQuestions', {
          ...next,
          id: qid ?? randomUUID(),
          ownerId: p.ownerId,
          paperId: pid,
          orderIndex: old?.orderIndex ?? Math.max(-1, ...qs.map((q) => q.orderIndex)) + 1,
          figureImageKey: uploadedFigureImageKey ?? old?.figureImageKey ?? null,
          embedding: textUnchanged
            ? old.embedding
            : autoLocalEmbed
              ? localTextEmbedding1536(next.normalizedText || next.stemLatex)
              : null,
          embeddingSpace: textUnchanged
            ? old.embeddingSpace
            : autoLocalEmbed
              ? LOCAL_EMBEDDING_SPACE
              : '',
          createdAt: old?.createdAt ?? now(),
          updatedAt: now(),
        });
        const noChanged = !old || normalizeQuestionNo(old.no) !== normalizeQuestionNo(next.no);
        if (noChanged) {
          const allAfterSave = (await tx.list('paperQuestions', { paperId: pid })).sort(byOrder);
          if (allAfterSave.length > 1 && allAfterSave.every((q) => hasNaturalQuestionOrder(q.no))) {
            const naturallyOrdered = sortQuestionsNaturally(allAfterSave);
            for (const [idx, row] of naturallyOrdered.entries()) {
              if (row.orderIndex !== idx) {
                const reindexed = await tx.put('paperQuestions', {
                  ...row,
                  orderIndex: idx,
                  updatedAt: now(),
                });
                if (reindexed.id === saved.id) saved = reindexed;
              }
            }
          }
        }
      } else if (qid) {
        await tx.remove('paperQuestions', qid);
        // 删除后压紧剩余 orderIndex，防止后续拆题出现重复或空洞顺序
        const remaining = (await tx.list('paperQuestions', { paperId: pid })).sort(byOrder);
        for (const [idx, row] of remaining.entries()) {
          if (row.orderIndex !== idx) {
            await tx.put('paperQuestions', { ...row, orderIndex: idx, updatedAt: now() });
          }
        }
      }
      await tx.put('papers', {
        ...p,
        fullLatex: paperTex(p.title, (await tx.list('paperQuestions', { paperId: pid })).sort(byOrder)),
        updatedAt: now(),
      });
      return saved;
    });
  }
  const params = z.object({ qid: id });
  const createPaperQuestionBody = questionInput
    .extend({ figureImage: inlineFigureImageInput.nullable().optional() })
    .strict();
  app.post(
    prefix + '/papers/:id/questions',
    { schema: { params: one, body: createPaperQuestionBody } },
    async (req, reply) => {
      const a = await teacher(req);
      const { figureImage, ...fields } = req.body;
      let uploadedFigureKey: string | null = null;
      if (figureImage) {
        await read(a, req.params.id);
        limitUpload(a.id);
        const decoded = decodeImageByMagic(figureImage.data, RECOGNIZE_IMAGE_MAX_BYTES);
        const ext = IMAGE_MIME_EXT[decoded.mime];
        uploadedFigureKey = `papers/${req.params.id}/figures/photo-${randomUUID()}.${ext}`;
        await storage.put(uploadedFigureKey, decoded.buf);
      }
      try {
        const saved = await editQuestion(a, req.params.id, undefined, fields, uploadedFigureKey);
        return reply.code(201).send(saved ? stripEmbedding(saved) : saved);
      } catch (err) {
        if (uploadedFigureKey) {
          await storage.delete(uploadedFigureKey).catch(() => {});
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
  ): Promise<Buffer | undefined> {
    const primaryRes = resolution;
    const fallbackRes = resolution === 'full' ? 'preview' : 'full';
    const cachedPrimary = await storage
      .get(pageKey('paper', p.id, targetPage, primaryRes))
      .catch(() => undefined);
    if (cachedPrimary && cachedPrimary.length > 0) return cachedPrimary;
    const cachedFallback = await storage
      .get(pageKey('paper', p.id, targetPage, fallbackRes))
      .catch(() => undefined);
    if (cachedFallback && cachedFallback.length > 0) return cachedFallback;

    // 兼容历史未落盘渲染页：按原卷文件顺序经 py-tools 单页按需渲染并回写 full/preview 缓存
    let cursor = 0;
    for (const file of p.sourceFiles) {
      if (file.mime === DOCX_MIME) continue;
      const raw = await storage.get(file.key, 21_000_000).catch(() => undefined);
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

      const nextFigureKey = `papers/${p.id}/figures/recrop-${existingQ.id}-${randomUUID()}.jpg`;
      await storage.put(nextFigureKey, cropped);

      let saved: typeof existingQ;
      let retiredKeys: string[] = [];
      try {
        const txResult = await db.transaction(async (tx) => {
          const livePaper = exists(await tx.lock('papers', p.id));
          own(a, livePaper.ownerId);
          requireState(livePaper.status === 'done', '试卷尚未完成');
          const liveQ = exists(await tx.get('paperQuestions', existingQ.id));
          if (liveQ.paperId !== livePaper.id) {
            throw new HttpError(404, '题目不存在');
          }
          const stamp = now();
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
          // 同步刷新全部关联错题记录（含教师侧与学生侧），保持 SSOT 一致并保留 m.embedding
          const linkedMistakes = await listIn(tx, 'mistakes', 'paperQuestionId', [liveQ.id]);
          for (const m of linkedMistakes) {
            if (m.figureImageKey && m.figureImageKey !== nextFigureKey) {
              retired.add(m.figureImageKey);
            }
            await tx.put('mistakes', {
              ...m,
              figureImageKey: nextFigureKey,
              figureMode: 'image',
              updatedAt: stamp,
            });
          }
          return {
            updated,
            retiredKeys: [...retired],
          };
        });
        saved = txResult.updated;
        retiredKeys = txResult.retiredKeys;
      } catch (err) {
        await storage.delete(nextFigureKey).catch(() => {});
        throw err;
      }

      if (retiredKeys.length > 0) {
        await cleanupRetiredMistakeFigureKeys(db, storage, retiredKeys).catch(() => {});
      }
      return {
        ...stripEmbedding(saved),
        hasFigureImage: Boolean(saved.figureImageKey),
      };
    },
  );
  app.delete(prefix + '/paper-questions/:qid', { schema: { params } }, async (req, reply) => {
    const a = await teacher(req),
      q = exists(await db.get('paperQuestions', req.params.qid));
    await editQuestion(a, q.paperId, q.id, null);
    if (q.figureImageKey) {
      await cleanupRetiredMistakeFigureKeys(db, storage, [q.figureImageKey]);
    }
    return reply.code(204).send();
  });
  app.post(
    prefix + '/paper-questions/:qid/split',
    { schema: { params, body: splitPaperQuestionInput } },
    async (req) => {
      const a = await teacher(req),
        target = exists(await db.get('paperQuestions', req.params.qid));
      return db.transaction(async (tx) => {
        const p = exists(await tx.lock('papers', target.paperId));
        own(a, p.ownerId);
        requireState(p.status === 'done', '试卷尚未完成');
        const all = (await tx.list('paperQuestions', { paperId: p.id })).sort(byOrder);
        const live = exists(all.find((x) => x.id === target.id));
        const otherNos = new Set(all.filter((x) => x.id !== live.id).map((x) => normalizeQuestionNo(x.no)));
        const seenNew = new Set<string>();
        const prepared = req.body.parts.map((part) => {
          const norm = normalizeQuestionNo(part.no);
          if (otherNos.has(norm) || seenNew.has(norm)) bad(`题号「${part.no}」重复`);
          seenNew.add(norm);
          return prepareQuestion(
            questionInput.parse({
              no: part.no,
              kind: part.kind ?? live.kind,
              maxScore: part.maxScore,
              stemLatex: part.stemLatex,
              optionsJson: part.optionsJson ?? [],
              answerLatex: part.answerLatex ?? '',
              analysisLatex: part.analysisLatex ?? '',
              figureSvg: null,
              figureTikz: null,
              figureCaption: null,
              knowledgePoints: live.knowledgePoints,
            }),
          );
        });
        const idx = all.findIndex((x) => x.id === live.id);
        const shift = prepared.length - 1;
        // 统一紧致分配顺序：idx 之前为 0..idx-1，拆出小问占 idx..idx+shift，之后紧接 idx+shift+1..
        for (let i = all.length - 1; i > idx; i--) {
          const nextOrder = i + shift;
          if (all[i].orderIndex !== nextOrder) {
            await tx.put('paperQuestions', { ...all[i], orderIndex: nextOrder, updatedAt: now() });
          }
        }
        for (let i = 0; i < idx; i++) {
          if (all[i].orderIndex !== i) {
            await tx.put('paperQuestions', { ...all[i], orderIndex: i, updatedAt: now() });
          }
        }
        const inserted: typeof all = [];
        for (let i = 0; i < prepared.length; i++) {
          const part = prepared[i];
          const isFirst = i === 0;
          inserted.push(
            await tx.put('paperQuestions', {
              ...part,
              id: isFirst ? live.id : randomUUID(),
              ownerId: p.ownerId,
              paperId: p.id,
              orderIndex: idx + i,
              figureSvg: isFirst ? live.figureSvg : null,
              figureTikz: isFirst ? live.figureTikz : null,
              figureCaption: isFirst ? live.figureCaption : null,
              figureImageKey: isFirst ? live.figureImageKey : null,
              figureMode: isFirst ? live.figureMode : 'auto',
              embedding: null,
              embeddingSpace: '',
              createdAt: isFirst ? live.createdAt : now(),
              updatedAt: now(),
            }),
          );
        }
        const refreshed = (await tx.list('paperQuestions', { paperId: p.id })).sort(byOrder);
        await tx.put('papers', { ...p, fullLatex: paperTex(p.title, refreshed), updatedAt: now() });
        return inserted.map(stripEmbedding);
      });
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
        const p = exists(await tx.lock('papers', req.params.id));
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
        const merged = prepareQuestion(
          questionInput.parse({
            no: targetNo,
            kind: first.kind,
            maxScore: resolvedMaxScore,
            stemLatex: mergedStem || first.stemLatex,
            optionsJson: combinedOptions,
            answerLatex: mergedAnswer,
            analysisLatex: mergedAnalysis,
            figureSvg: picked.find((q) => q.figureSvg)?.figureSvg ?? null,
            figureTikz: picked.find((q) => q.figureTikz)?.figureTikz ?? null,
            figureCaption: picked.find((q) => q.figureCaption)?.figureCaption ?? null,
            knowledgePoints: mergedKnowledgePoints,
            rubric: mergedRubric,
          }),
        );
        const figureHolder = picked.find((q) => q.figureImageKey);
        const retiredMergeFigureKeys = picked
          .map((q) => q.figureImageKey)
          .filter((k): k is string => Boolean(k && k !== figureHolder?.figureImageKey));
        const restIds = rest.map((r) => r.id);
        if (restIds.length > 0) {
          const stamp = now();
          const linkedMistakes = await listIn(tx, 'mistakes', 'paperQuestionId', restIds);
          for (const m of linkedMistakes) {
            await tx.put('mistakes', { ...m, paperQuestionId: first.id, updatedAt: stamp });
          }
          const linkedResults = await listIn(tx, 'questionResults', 'paperQuestionId', restIds);
          for (const qr of linkedResults) {
            await tx.put('questionResults', { ...qr, paperQuestionId: first.id, updatedAt: stamp });
          }
        }
        for (const r of rest) await tx.remove('paperQuestions', r.id);
        const textUnchanged =
          first.normalizedText === merged.normalizedText && first.embedding !== null;
        let saved = await tx.put('paperQuestions', {
          ...merged,
          id: first.id,
          ownerId: p.ownerId,
          paperId: p.id,
          orderIndex: first.orderIndex,
          figureImageKey: figureHolder?.figureImageKey ?? null,
          figureMode: figureHolder?.figureMode ?? first.figureMode,
          embedding: textUnchanged
            ? first.embedding
            : autoLocalEmbed
              ? localTextEmbedding1536(merged.normalizedText || merged.stemLatex)
              : null,
          embeddingSpace: textUnchanged
            ? first.embeddingSpace
            : autoLocalEmbed
              ? LOCAL_EMBEDDING_SPACE
              : '',
          createdAt: first.createdAt,
          updatedAt: now(),
        });
        const remainingRaw = (await tx.list('paperQuestions', { paperId: p.id })).sort(byOrder);
        const remaining =
          remainingRaw.length > 1 && remainingRaw.every((q) => hasNaturalQuestionOrder(q.no))
            ? sortQuestionsNaturally(remainingRaw)
            : remainingRaw;
        for (const [idx, row] of remaining.entries()) {
          if (row.orderIndex !== idx) {
            const reindexed = await tx.put('paperQuestions', { ...row, orderIndex: idx, updatedAt: now() });
            if (reindexed.id === saved.id) saved = reindexed;
          }
        }
        const refreshed = (await tx.list('paperQuestions', { paperId: p.id })).sort(byOrder);
        await tx.put('papers', { ...p, fullLatex: paperTex(p.title, refreshed), updatedAt: now() });
        return { saved, retiredMergeFigureKeys };
      }).then(async ({ saved, retiredMergeFigureKeys }) => {
        if (retiredMergeFigureKeys.length) {
          await cleanupRetiredMistakeFigureKeys(db, storage, retiredMergeFigureKeys);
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
      const out = [];
      for (const [orderIndex, row] of sorted.entries()) {
        out.push(
          row.orderIndex === orderIndex
            ? row
            : await tx.put('paperQuestions', { ...row, orderIndex, updatedAt: now() }),
        );
      }
      await tx.put('papers', { ...p, fullLatex: paperTex(p.title, out), updatedAt: now() });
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
    prefix + '/papers/:id/export',
    {
      schema: {
        params: one,
        querystring: z.object({ format: z.enum(['tex', 'md', 'json']).default('tex') }),
      },
    },
    async (req, reply) => {
      const p = await read(await teacher(req), req.params.id),
        qs = await questions(p.id),
        f = req.query.format;
      reply.header('Content-Disposition', contentDispositionAttachment(`${p.title}.${f}`, `paper.${f}`));
      return f === 'json'
        ? { ...p, questions: qs }
        : reply
            .type('text/plain; charset=utf-8')
            .send(f === 'tex' ? paperTex(p.title, qs) : paperMarkdown(p.title, qs));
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
