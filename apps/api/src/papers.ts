import { randomUUID } from 'node:crypto';
import { pageKey } from '@hongbi/grading-core';
import { paperMarkdown, paperTex, prepareQuestion } from '@hongbi/pi-grader';
import {
  createPaper,
  id,
  normalizeQuestionNo,
  paper,
  questionFields,
  questionInput,
  z,
} from '@hongbi/schema';
import { byOrder, now } from '@hongbi/worker';
import type { Actor, Context } from './context.js';
import { exists, one, prefix, requireState } from './context.js';
import { removeFiles, saveUploads, streamEvents } from './assets.js';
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
  app.get(prefix + '/papers', async (req) => {
    const a = await teacher(req);
    return db.list('papers', a.role === 'admin' ? {} : { ownerId: a.id });
  });
  app.post(prefix + '/papers', { schema: { body: createPaper } }, async (req, reply) => {
    const a = await teacher(req);
    limitAi(a.id);
    const pid = randomUUID(),
      at = now(),
      { title, subject } = req.body;
    const files = await saveUploads(
      storage,
      [...req.body.sourceFiles, ...req.body.answerFiles],
      'originals/paper/' + pid,
    );
    const n = req.body.sourceFiles.length;
    const p = await db
      .put('papers', {
        id: pid,
        ownerId: a.id,
        title,
        subject,
        sourceFiles: files.slice(0, n),
        answerFiles: files.slice(n),
        createdAt: at,
        updatedAt: at,
      })
      .catch(async (e) => {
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
        body: paper
          .pick({ title: true })
          .partial()
          .extend({ subject: z.string().max(200).optional() }),
      },
    },
    async (req) => {
      const p = await read(await teacher(req), req.params.id);
      return db.transaction(async (tx) => {
        const live = exists(await tx.lock('papers', p.id));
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
    await db.remove('papers', p.id);
    await removeFiles(storage, [...p.sourceFiles, ...p.answerFiles]);
    for (let i = 1; i <= p.pageCount; i++)
      for (const r of ['preview', 'full'] as const) await storage.delete(pageKey('paper', p.id, i, r));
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
          embedding: old?.normalizedText === next.normalizedText ? old.embedding : null,
          createdAt: old?.createdAt ?? now(),
          updatedAt: now(),
        });
      } else if (qid) await tx.remove('paperQuestions', qid);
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
  app.delete(prefix + '/paper-questions/:qid', { schema: { params } }, async (req, reply) => {
    const a = await teacher(req),
      q = exists(await db.get('paperQuestions', req.params.qid));
    await editQuestion(a, q.paperId, q.id, null);
    return reply.code(204).send();
  });
  app.post(prefix + '/papers/:id/index', { schema: { params: one } }, async (req, reply) => {
    const a = await teacher(req),
      p = await read(a, req.params.id);
    limitAi(a.id);
    requireState(p.status === 'done', '提取尚未完成');
    const { all } = z.object({ all: z.boolean().optional() }).parse(req.body ?? {});
    const c = await workflow.model(p.ownerId);
    requireState(!!c.embeddingModel, '请先配置 Embedding 模型');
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
