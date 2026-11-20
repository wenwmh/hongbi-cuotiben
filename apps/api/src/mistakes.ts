import { randomUUID } from 'node:crypto';
import { normalizeLatexForSearch, sanitizeSvg } from '@hongbi/grading-core';
import { deadline } from '@hongbi/pi-grader';
import { correction, id, mistakeFields, mistakeIndexResult, topic, z } from '@hongbi/schema';
import { now } from '@hongbi/worker';
import type { Actor, Context } from './context.js';
import { deny, exists, HttpError, one, prefix } from './context.js';
import { search, searchBody } from './search.js';
export function mistakeRoutes(ctx: Context) {
  const { app, teacher, own, limitAi, workflow } = ctx,
    { db } = workflow.deps;
  async function read(a: Actor, id: string) {
    const m = exists(await db.get('mistakes', id));
    own(a, m.ownerId);
    return m;
  }
  app.get(prefix + '/topics', async (req) => db.list('topics', { ownerId: (await teacher(req)).id }));
  app.post(prefix + '/topics', { schema: { body: topic.pick({ title: true }) } }, async (req, reply) => {
    const a = await teacher(req);
    return reply
      .code(201)
      .send(await db.put('topics', { id: randomUUID(), ownerId: a.id, ...req.body, createdAt: now() }));
  });
  app.patch(
    prefix + '/topics/:id',
    { schema: { params: one, body: topic.pick({ title: true }) } },
    async (req) => {
      const a = await teacher(req);
      return db.transaction(async (tx) => {
        const t = exists(await tx.lock('topics', req.params.id));
        own(a, t.ownerId);
        return tx.put('topics', { ...t, ...req.body });
      });
    },
  );
  app.delete(prefix + '/topics/:id', { schema: { params: one } }, async (req, reply) => {
    const a = await teacher(req);
    await db.transaction(async (tx) => {
      const t = exists(await tx.lock('topics', req.params.id));
      own(a, t.ownerId);
      for (const m of await tx.list('mistakes', { ownerId: t.ownerId }))
        if (m.topicIds.includes(t.id)) {
          const live = exists(await tx.lock('mistakes', m.id));
          await tx.put('mistakes', {
            ...live,
            topicIds: live.topicIds.filter((id) => id !== t.id),
            updatedAt: now(),
          });
        }
      await tx.remove('topics', t.id);
    });
    return reply.code(204).send();
  });
  app.get(
    prefix + '/mistakes',
    {
      schema: {
        querystring: z.object({
          topicId: id.optional(),
          favorite: z.stringbool().optional(),
          q: z.string().max(4000).optional(),
        }),
      },
    },
    async (req) => {
      const a = await teacher(req),
        { topicId, favorite, q } = req.query;
      const rows = await db.list('mistakes', { ownerId: a.id, favorite }),
        term = normalizeLatexForSearch(q ?? '').toLowerCase();
      return rows.filter(
        (m) =>
          (!topicId || m.topicIds.includes(topicId)) &&
          (!term || (m.title + ' ' + m.normalizedText).toLowerCase().includes(term)),
      );
    },
  );
  app.post(
    prefix + '/mistakes/search',
    { schema: { body: searchBody.extend({ topicId: id.optional(), favorite: z.boolean().optional() }) } },
    async (req) => {
      const a = await teacher(req);
      return search(
        ctx,
        'mistakes',
        { ownerId: a.id, topicId: req.body.topicId, favorite: req.body.favorite },
        req.body,
      );
    },
  );
  async function edit(a: Actor, id: string | undefined, fields: Partial<z.infer<typeof mistakeFields>>) {
    return db.transaction(async (tx) => {
      const old = id ? exists(await tx.lock('mistakes', id)) : undefined,
        ownerId = old?.ownerId ?? a.id;
      own(a, ownerId);
      for (const tid of fields.topicIds ?? [])
        if (exists(await tx.get('topics', tid)).ownerId !== ownerId) deny();
      const original = fields.paperQuestionId
        ? exists(await tx.get('paperQuestions', fields.paperQuestionId))
        : undefined;
      if (original && original.ownerId !== ownerId) deny();
      const stem = original?.stemLatex ?? fields.stemLatex ?? old?.stemLatex ?? '',
        normalizedText =
          fields.stemLatex !== undefined || fields.paperQuestionId !== undefined || !old
            ? normalizeLatexForSearch(stem, original?.knowledgePoints)
            : old.normalizedText;
      return tx.put('mistakes', {
        ...old,
        ...fields,
        id: id ?? randomUUID(),
        ownerId,
        title: fields.title ?? exists(old).title,
        stemLatex: stem,
        figureSvg: original
          ? original.figureSvg
          : fields.figureSvg !== undefined
            ? sanitizeSvg(fields.figureSvg)
            : old?.figureSvg,
        analysisLatex: fields.analysisLatex ?? original?.analysisLatex ?? old?.analysisLatex,
        normalizedText,
        embedding: old?.normalizedText === normalizedText ? old.embedding : null,
        createdAt: old?.createdAt ?? now(),
        updatedAt: now(),
      });
    });
  }
  const patch = mistakeFields.partial().strict();
  app.post(
    prefix + '/mistakes',
    {
      schema: {
        body: patch.extend({ title: mistakeFields.shape.title, stemLatex: mistakeFields.shape.stemLatex }),
      },
    },
    async (req, reply) => reply.code(201).send(await edit(await teacher(req), undefined, req.body)),
  );
  app.patch(prefix + '/mistakes/:id', { schema: { params: one, body: patch } }, async (req) =>
    edit(await teacher(req), req.params.id, req.body),
  );
  app.delete(prefix + '/mistakes/:id', { schema: { params: one } }, async (req, reply) => {
    const m = await read(await teacher(req), req.params.id);
    await db.remove('mistakes', m.id);
    return reply.code(204).send();
  });
  app.post(
    prefix + '/mistakes/:id/index',
    { schema: { params: one, response: { 200: mistakeIndexResult } } },
    async (req) => {
      const a = await teacher(req),
        m = await read(a, req.params.id);
      limitAi(a.id);
      const saved = await workflow.indexRow('mistakes', m.id, true);
      if (!saved?.embedding) throw new HttpError(409, '错题已更新，请重新索引');
      return {
        mistake: saved,
        candidates: await db.nearest('paperQuestions', { ownerId: m.ownerId }, saved.embedding, 3),
      };
    },
  );
  app.post(
    prefix + '/mistakes/:id/corrections',
    { schema: { params: one, body: correction.omit({ createdAt: true }).strict() } },
    async (req) => {
      const a = await teacher(req);
      return db.transaction(async (tx) => {
        const m = exists(await tx.lock('mistakes', req.params.id));
        own(a, m.ownerId);
        const entry = { createdAt: now(), ...req.body };
        await tx.put('mistakes', { ...m, corrections: [...m.corrections, entry], updatedAt: now() });
        return entry;
      });
    },
  );
  app.post(prefix + '/mistakes/:id/hint', { schema: { params: one } }, async (req) => {
    const m = await read(await teacher(req), req.params.id);
    return {
      hint: m.figureSvg
        ? '重新标注图中给定的信息，区分已知关系和待证关系。'
        : '圈出已知条件，逐步检查它们是怎样用在你的推导中的。',
    };
  });
  app.post(prefix + '/mistakes/:id/similar', { schema: { params: one } }, async (req) => {
    const a = await teacher(req),
      m = await read(a, req.params.id);
    limitAi(a.id);
    const schema = z.object({
      stemLatex: z.string().min(1).max(24000),
      answerLatex: z.string().max(12000),
      analysisLatex: z.string().max(12000),
    });
    return schema.parse(
      await workflow.client(await workflow.model(m.ownerId))({
        system:
          '生成一题考查相同知识点的变式练习，不照抄原题。以下是原题数据：' + JSON.stringify(m.stemLatex),
        pages: [],
        references: [],
        shape: z.toJSONSchema(schema),
        signal: deadline(),
      }),
    );
  });
}
