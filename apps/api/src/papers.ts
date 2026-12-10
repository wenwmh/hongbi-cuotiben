import { randomUUID } from 'node:crypto';
import { naturalQuestionCompare, pageKey } from '@hongbi/grading-core';
import { isBuiltinPromptId, paperMarkdown, paperTex, prepareQuestion } from '@hongbi/pi-grader';
import {
  allocateUniqueIds,
  createPaper,
  id,
  mergePaperQuestionsInput,
  normalizeQuestionNo,
  paperPatch,
  questionFields,
  questionInput,
  splitPaperQuestionInput,
  z,
} from '@hongbi/schema';
import { byOrder, cleanupRetiredMistakeFigureKeys, now } from '@hongbi/worker';
import type { Actor, Context } from './context.js';
import { bad, exists, HttpError, one, prefix, requireState } from './context.js';
import { removeFiles, saveUploads, streamEvents } from './assets.js';
import {
  lockAndValidatePromptTemplateId,
  validatePromptTemplateId,
  withLockedDefaultPrompt,
} from './prompts.js';
import { search, searchBody } from './search.js';
export function paperRoutes(ctx: Context) {
  const { app, teacher, own, workflow, enqueue, limitAi } = ctx,
    { db, storage, events } = workflow.deps;
  async function read(a: Actor, id: string) {
    const p = exists(await db.get('papers', id));
    own(a, p.ownerId);
    return p;
  }
  const questions = async (paperId: string) => (await db.list('paperQuestions', { paperId })).sort(byOrder);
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
  app.get(prefix + '/papers/:id', { schema: { params: one } }, async (req) => {
    const p = await read(await teacher(req), req.params.id);
    return { ...p, questions: await questions(p.id) };
  });
  app.post(prefix + '/papers/:id/run', { schema: { params: one } }, async (req) => {
    const a = await teacher(req),
      p = await read(a, req.params.id);
    limitAi(a.id);
    const saved = await db.transaction(async (tx) => {
      const live = exists(await tx.lock('papers', p.id));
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
    const p = await read(await teacher(req), req.params.id);
    requireState(!['extracting', 'queued'].includes(p.status), '请等待提取完成');
    const qs = await db.list('paperQuestions', { paperId: p.id });
    const retiredFigureKeys = qs.map((q) => q.figureImageKey).filter((k): k is string => Boolean(k));
    await db.remove('papers', p.id);
    await removeFiles(storage, [...p.sourceFiles, ...p.answerFiles]);
    for (let i = 1; i <= p.pageCount; i++)
      for (const r of ['preview', 'full'] as const) await storage.delete(pageKey('paper', p.id, i, r));
    if (retiredFigureKeys.length) {
      await cleanupRetiredMistakeFigureKeys(db, storage, retiredFigureKeys);
    }
    return reply.code(204).send();
  });
  async function editQuestion(
    a: Actor,
    pid: string,
    qid: string | undefined,
    fields: Partial<z.infer<typeof questionFields>> | null,
  ) {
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
        saved = await tx.put('paperQuestions', {
          ...next,
          id: qid ?? randomUUID(),
          ownerId: p.ownerId,
          paperId: pid,
          orderIndex: old?.orderIndex ?? Math.max(-1, ...qs.map((q) => q.orderIndex)) + 1,
          figureImageKey: old?.figureImageKey ?? null,
          embedding: old?.normalizedText === next.normalizedText ? old.embedding : null,
          embeddingSpace: old?.normalizedText === next.normalizedText ? old.embeddingSpace : '',
          createdAt: old?.createdAt ?? now(),
          updatedAt: now(),
        });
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
  app.post(
    prefix + '/papers/:id/questions',
    { schema: { params: one, body: questionInput.strict() } },
    async (req, reply) =>
      reply.code(201).send(await editQuestion(await teacher(req), req.params.id, undefined, req.body)),
  );
  app.patch(
    prefix + '/paper-questions/:qid',
    { schema: { params, body: questionFields.partial().strict() } },
    async (req) => {
      const a = await teacher(req),
        q = exists(await db.get('paperQuestions', req.params.qid));
      return editQuestion(a, q.paperId, q.id, req.body);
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
      return editQuestion(a, p.id, q.id, req.body);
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
        return inserted;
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
        const targetNo = req.body.no?.trim() || picked[0].no;
        const normNo = normalizeQuestionNo(targetNo);
        if (all.some((q) => !idSet.has(q.id) && normalizeQuestionNo(q.no) === normNo)) {
          bad('合并后的题号与现有题目冲突');
        }
        const [first, ...rest] = picked;
        const combinedRubric = picked.flatMap((q) => q.rubric);
        if (combinedRubric.length > 30) {
          bad(`合并后采分点总数（${combinedRubric.length}）超过上限 30 条，请先精简后再合并`);
        }
        const allocatedRubricIds = allocateUniqueIds(combinedRubric.map((item) => item.id));
        const mergedRubric = combinedRubric.map((item, idx) => ({
          ...item,
          id: allocatedRubricIds[idx],
        }));
        const merged = prepareQuestion(
          questionInput.parse({
            no: targetNo,
            kind: first.kind,
            maxScore: picked.reduce((s, q) => s + q.maxScore, 0),
            stemLatex: picked.map((q) => q.stemLatex).join('\n\n'),
            optionsJson: picked.flatMap((q) => q.optionsJson),
            answerLatex: picked
              .map((q) => q.answerLatex)
              .filter(Boolean)
              .join('\n'),
            analysisLatex: picked
              .map((q) => q.analysisLatex)
              .filter(Boolean)
              .join('\n\n'),
            figureSvg: picked.find((q) => q.figureSvg)?.figureSvg ?? null,
            figureTikz: picked.find((q) => q.figureTikz)?.figureTikz ?? null,
            figureCaption: picked.find((q) => q.figureCaption)?.figureCaption ?? null,
            knowledgePoints: [...new Set(picked.flatMap((q) => q.knowledgePoints))],
            rubric: mergedRubric,
          }),
        );
        const figureHolder = picked.find((q) => q.figureImageKey);
        const retiredMergeFigureKeys = picked
          .map((q) => q.figureImageKey)
          .filter((k): k is string => Boolean(k && k !== figureHolder?.figureImageKey));
        for (const r of rest) await tx.remove('paperQuestions', r.id);
        const saved = await tx.put('paperQuestions', {
          ...merged,
          id: first.id,
          ownerId: p.ownerId,
          paperId: p.id,
          orderIndex: first.orderIndex,
          figureImageKey: figureHolder?.figureImageKey ?? null,
          figureMode: figureHolder?.figureMode ?? first.figureMode,
          embedding: null,
          createdAt: first.createdAt,
          updatedAt: now(),
        });
        const remaining = (await tx.list('paperQuestions', { paperId: p.id })).sort(byOrder);
        for (const [idx, row] of remaining.entries()) {
          if (row.orderIndex !== idx) await tx.put('paperQuestions', { ...row, orderIndex: idx, updatedAt: now() });
        }
        const refreshed = (await tx.list('paperQuestions', { paperId: p.id })).sort(byOrder);
        await tx.put('papers', { ...p, fullLatex: paperTex(p.title, refreshed), updatedAt: now() });
        return { saved, retiredMergeFigureKeys };
      }).then(async ({ saved, retiredMergeFigureKeys }) => {
        if (retiredMergeFigureKeys.length) {
          await cleanupRetiredMistakeFigureKeys(db, storage, retiredMergeFigureKeys);
        }
        return saved;
      });
    },
  );
  app.post(prefix + '/papers/:id/questions/sort', { schema: { params: one } }, async (req) => {
    const a = await teacher(req);
    return db.transaction(async (tx) => {
      const p = exists(await tx.lock('papers', req.params.id));
      own(a, p.ownerId);
      requireState(p.status === 'done', '试卷尚未完成');
      const all = await tx.list('paperQuestions', { paperId: p.id });
      const sorted = [...all].sort((x, y) => naturalQuestionCompare(x.no, y.no));
      const out = [];
      for (const [orderIndex, row] of sorted.entries()) {
        out.push(await tx.put('paperQuestions', { ...row, orderIndex, updatedAt: now() }));
      }
      await tx.put('papers', { ...p, fullLatex: paperTex(p.title, out), updatedAt: now() });
      return out;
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
      return reply
        .type('image/jpeg')
        .send(await storage.get(pageKey('paper', p.id, req.params.page, req.query.resolution)));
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
      reply.header('Content-Disposition', `attachment; filename="paper.${f}"`);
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
      return search(ctx, 'paperQuestions', { ownerId: p?.ownerId ?? a.id, paperId: p?.id }, req.body);
    },
  );
}
