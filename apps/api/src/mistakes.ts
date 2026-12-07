import { randomUUID } from 'node:crypto';
import { normalizeLatexForSearch, pageKey, sanitizeSvg } from '@hongbi/grading-core';
import { deadline } from '@hongbi/pi-grader';
import type { PageImage } from '@hongbi/pi-grader';
import {
  bbox,
  correction,
  id,
  mistakeBulkPatch,
  mistakeFields,
  mistakeHintInput,
  mistakeHintResult,
  mistakeIndexResult,
  topic,
  z,
} from '@hongbi/schema';
import type { Box, Mistake, MistakeSource, MistakeView, Submission } from '@hongbi/schema';
import { now } from '@hongbi/worker';
import type { Actor, Context } from './context.js';
import { deny, exists, HttpError, one, parseOptionalBody, prefix } from './context.js';
import { buildFallbackHint, decodeHintImageBase64, runTieredAiHint } from './hintEngine.js';
import { search, searchBody } from './search.js';

const cropFigureInput = z.strictObject({
  bbox: bbox.optional(),
  relocate: z.boolean().optional().default(false),
  removeRed: z.boolean().optional().default(true),
  whitenBg: z.boolean().optional().default(true),
});

function isMissingAssetError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { code?: unknown; name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  if (rec.code === 'ENOENT' || rec.code === 'NoSuchKey' || rec.code === 'NotFound') return true;
  if (rec.name === 'NoSuchKey' || rec.name === 'NotFound') return true;
  if (rec.$metadata?.httpStatusCode === 404) return true;
  return false;
}

export function mistakeRoutes(ctx: Context) {
  const { app, teacher, own, limitAi, limitUpload, workflow } = ctx,
    { db, py, storage } = workflow.deps;

  async function read(a: Actor, mid: string) {
    const m = exists(await db.get('mistakes', mid));
    own(a, m.ownerId);
    return m;
  }

  async function attachSource(items: Mistake[]): Promise<MistakeView[]> {
    const qrIds = [...new Set(items.map((m) => m.questionResultId).filter((v): v is string => Boolean(v)))];
    if (!qrIds.length) return items.map((m) => ({ ...m, source: null }));

    const qrList = await Promise.all(qrIds.map((qrId) => db.get('questionResults', qrId)));
    const qrById = new Map(qrList.filter((r): r is NonNullable<typeof r> => Boolean(r)).map((r) => [r.id, r]));

    const subIds = [...new Set([...qrById.values()].map((r) => r.submissionId))];
    const subList = await Promise.all(subIds.map((sid) => db.get('submissions', sid)));
    const subById = new Map(subList.filter((s): s is NonNullable<typeof s> => Boolean(s)).map((s) => [s.id, s]));

    const batchIds = [...new Set([...subById.values()].map((s) => s.batchId))];
    const batchList = await Promise.all(batchIds.map((bid) => db.get('batches', bid)));
    const batchById = new Map(
      batchList.filter((b): b is NonNullable<typeof b> => Boolean(b)).map((b) => [b.id, b]),
    );

    return items.map((m) => {
      const qr = m.questionResultId ? qrById.get(m.questionResultId) : undefined;
      const sub = qr ? subById.get(qr.submissionId) : undefined;
      const batch = sub ? batchById.get(sub.batchId) : undefined;
      let source: MistakeSource | null = null;
      if (qr && sub && batch && batch.ownerId === m.ownerId) {
        source = {
          batchId: batch.id,
          batchTitle: batch.title,
          submissionId: sub.id,
          submissionLabel: sub.label,
          questionNo: qr.questionNo,
          page: qr.page >= 1 ? qr.page : null,
        };
      }
      return { ...m, source };
    });
  }

  async function attachSourceOne(item: Mistake): Promise<MistakeView> {
    return (await attachSource([item]))[0];
  }

  async function readSubmissionPage(sub: Submission, pageNum: number): Promise<Buffer> {
    const setId = sub.renderedPageSetId ?? sub.id;
    try {
      const full = await storage.get(pageKey('submission', setId, pageNum, 'full'), 12_000_000);
      if (full.length > 0) return full;
    } catch (err) {
      if (!isMissingAssetError(err)) throw err;
    }
    try {
      const preview = await storage.get(pageKey('submission', setId, pageNum, 'preview'), 12_000_000);
      if (preview.length > 0) return preview;
    } catch (err) {
      if (!isMissingAssetError(err)) throw err;
    }
    throw new HttpError(404, '原卷页面图片不存在');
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
            topicIds: live.topicIds.filter((tid) => tid !== t.id),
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
          mastered: z.stringbool().optional(),
          q: z.string().max(4000).optional(),
        }),
      },
    },
    async (req) => {
      const a = await teacher(req),
        { topicId, favorite, mastered, q } = req.query;
      const cleaned = normalizeLatexForSearch(q ?? '');
      if (cleaned) {
        // 带关键词时直接走 db.keyword，利用 PostgreSQL pg_trgm GIN 索引做中文模糊匹配与排序
        return attachSource(await db.keyword('mistakes', { ownerId: a.id, topicId, favorite, mastered }, cleaned, 200));
      }
      const rows = await db.list('mistakes', { ownerId: a.id, favorite, mastered });
      return attachSource(rows.filter((m) => !topicId || m.topicIds.includes(topicId)));
    },
  );
  app.post(
    prefix + '/mistakes/search',
    {
      schema: {
        body: searchBody.extend({
          topicId: id.optional(),
          favorite: z.boolean().optional(),
          mastered: z.boolean().optional(),
        }),
      },
    },
    async (req) => {
      const a = await teacher(req);
      const rows = await search(
        ctx,
        'mistakes',
        {
          ownerId: a.id,
          topicId: req.body.topicId,
          favorite: req.body.favorite,
          mastered: req.body.mastered,
        },
        req.body,
      );
      return attachSource(rows);
    },
  );
  app.post(prefix + '/mistakes/bulk', { schema: { body: mistakeBulkPatch } }, async (req) => {
    const a = await teacher(req);
    const { ids, action, topicId } = req.body;
    if ((action === 'add_topic' || action === 'remove_topic') && !topicId) {
      throw new HttpError(400, '请选择目标专题');
    }
    // 去重并按固定字典序排序加锁，彻底杜绝并发批量操作逆序死锁
    const orderedIds = [...new Set(ids)].sort();
    let updated = 0;
    const deletedFigureKeys: string[] = [];
    await db.transaction(async (tx) => {
      let lockedTopic: Awaited<ReturnType<typeof tx.lock<'topics'>>> | undefined;
      if (topicId) {
        lockedTopic = exists(await tx.lock('topics', topicId));
        own(a, lockedTopic.ownerId);
      }
      for (const mid of orderedIds) {
        const live = await tx.lock('mistakes', mid);
        if (!live) continue;
        own(a, live.ownerId);
        // 严格保证专题与错题属于同一所有者（管理员也不可跨所有者混绑）
        if (lockedTopic && lockedTopic.ownerId !== live.ownerId) deny();
        if (action === 'delete') {
          if (live.figureImageKey) deletedFigureKeys.push(live.figureImageKey);
          await tx.remove('mistakes', live.id);
          updated++;
          continue;
        }
        const next = { ...live, updatedAt: now() };
        if (action === 'master') next.mastered = true;
        else if (action === 'unmaster') next.mastered = false;
        else if (action === 'favorite') next.favorite = true;
        else if (action === 'unfavorite') next.favorite = false;
        else if (action === 'add_topic' && topicId && !next.topicIds.includes(topicId)) {
          next.topicIds = [...next.topicIds, topicId];
        } else if (action === 'remove_topic' && topicId) {
          next.topicIds = next.topicIds.filter((tid) => tid !== topicId);
        }
        await tx.put('mistakes', next);
        updated++;
      }
    });
    for (const key of deletedFigureKeys) await storage.delete(key).catch(() => {});
    return { updated };
  });
  async function edit(a: Actor, mid: string | undefined, fields: Partial<z.infer<typeof mistakeFields>>) {
    const saved = await db.transaction(async (tx) => {
      const old = mid ? exists(await tx.lock('mistakes', mid)) : undefined,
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
        id: mid ?? randomUUID(),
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
        embeddingSpace: old?.normalizedText === normalizedText ? old.embeddingSpace : '',
        createdAt: old?.createdAt ?? now(),
        updatedAt: now(),
      });
    });
    return attachSourceOne(saved);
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
    const a = await teacher(req);
    const deletedKey = await db.transaction(async (tx) => {
      const m = exists(await tx.lock('mistakes', req.params.id));
      own(a, m.ownerId);
      await tx.remove('mistakes', m.id);
      return m.figureImageKey;
    });
    if (deletedKey) await storage.delete(deletedKey).catch(() => {});
    return reply.code(204).send();
  });
  app.get(prefix + '/mistakes/:id/figure', { schema: { params: one } }, async (req, reply) => {
    const m = await read(await teacher(req), req.params.id);
    if (!m.figureImageKey) throw new HttpError(404, '错题尚未保存配图图片');
    try {
      const buf = await storage.get(m.figureImageKey, 12_000_000);
      return reply.type('image/jpeg').header('X-Content-Type-Options', 'nosniff').send(buf);
    } catch (err) {
      if (isMissingAssetError(err)) throw new HttpError(404, '错题配图文件不存在');
      throw err;
    }
  });
  app.post(prefix + '/mistakes/:id/figure/crop', { schema: { params: one } }, async (req) => {
    const a = await teacher(req),
      m = await read(a, req.params.id);
    limitUpload(a.id);
    const body = parseOptionalBody(req, cropFigureInput);
    if (!m.questionResultId) throw new HttpError(409, '该错题未关联可裁剪的原卷页面');

    const qr = await db.get('questionResults', m.questionResultId);
    const sub = qr ? await db.get('submissions', qr.submissionId) : undefined;
    const batch = sub ? await db.get('batches', sub.batchId) : undefined;
    if (!qr || !sub || !batch || batch.ownerId !== m.ownerId || sub.pageCount < 1 || qr.page < 1 || qr.page > sub.pageCount) {
      throw new HttpError(409, '该错题未关联可裁剪的原卷页面');
    }

    const pageBuf = await readSubmissionPage(sub, qr.page);
    let targetBbox: Box;
    let shouldPersistBbox = false;
    if (body.bbox) {
      targetBbox = body.bbox;
      shouldPersistBbox = true;
    } else if (!body.relocate && qr.figureBbox) {
      targetBbox = qr.figureBbox;
    } else {
      limitAi(a.id);
      const locateSchema = z.object({
        hasFigure: z.boolean(),
        bbox: bbox.nullable().default(null),
      });
      const located = locateSchema.parse(
        await workflow.client(await workflow.model(m.ownerId, null, 'helper'))({
          system: [
            `请定位试卷第 ${qr.page} 页中第 ${qr.questionNo} 题的几何图形、函数图像、坐标系或表格区域。`,
            '返回归一化坐标 bbox = [left, top, right, bottom]（范围 0..1000，保留周边字母标号与坐标轴，尽量少包含无关题干文字）。',
            '如果该题没有配图，请返回 {"hasFigure": false, "bbox": null}。',
            '题目参考题干：' + JSON.stringify(m.stemLatex.slice(0, 800)),
          ].join('\n'),
          pages: [{ page: qr.page, data: pageBuf.toString('base64') }],
          references: [],
          shape: z.toJSONSchema(locateSchema, { io: 'input' }),
          validate: (v) => locateSchema.parse(v),
          signal: deadline(),
        }),
      );
      if (!located.hasFigure || !located.bbox) {
        throw new HttpError(409, '未能在原卷页面定位到配图区域，请手动框选裁剪');
      }
      targetBbox = located.bbox;
      shouldPersistBbox = true;
    }

    const cropped = await py.cropImage(pageBuf, targetBbox, {
      removeRed: body.removeRed,
      whitenBg: body.whitenBg,
    });
    const nextKey = `mistakes/${m.id}/figure-${randomUUID()}.jpg`;
    await storage.put(nextKey, cropped.buffer);

    let saved: Mistake;
    let oldKey: string | null = null;
    try {
      const committed = await db.transaction(async (tx) => {
        // Follow global lock order: questionResults -> mistakes.
        const liveQr = shouldPersistBbox ? await tx.lock('questionResults', qr.id) : undefined;
        const live = exists(await tx.lock('mistakes', m.id));
        own(a, live.ownerId);
        if (live.questionResultId !== qr.id) {
          throw new HttpError(409, '错题关联的原卷题目已变更，请刷新后重试');
        }
        if (liveQr) {
          await tx.put('questionResults', { ...liveQr, figureBbox: targetBbox });
        }
        const updated = await tx.put('mistakes', {
          ...live,
          figureImageKey: nextKey,
          figureMode: live.figureMode === 'svg' ? 'image' : live.figureMode,
          updatedAt: now(),
        });
        return { updated, previousKey: live.figureImageKey };
      });
      saved = committed.updated;
      oldKey = committed.previousKey;
    } catch (err) {
      await storage.delete(nextKey).catch(() => {});
      throw err;
    }
    if (oldKey && oldKey !== nextKey) await storage.delete(oldKey).catch(() => {});
    return attachSourceOne(saved);
  });
  app.post(prefix + '/mistakes/:id/figure/redraw-svg', { schema: { params: one } }, async (req) => {
    const a = await teacher(req),
      m = await read(a, req.params.id);
    limitAi(a.id);

    const pages: PageImage[] = [];
    if (m.figureImageKey) {
      try {
        const buf = await storage.get(m.figureImageKey, 12_000_000);
        if (buf.length > 0) pages.push({ page: 1, data: buf.toString('base64') });
      } catch (err) {
        if (!isMissingAssetError(err)) throw err;
      }
    }
    if (!pages.length && m.questionResultId) {
      const qr = await db.get('questionResults', m.questionResultId);
      const sub = qr ? await db.get('submissions', qr.submissionId) : undefined;
      const batch = sub ? await db.get('batches', sub.batchId) : undefined;
      if (qr && sub && batch && batch.ownerId === m.ownerId && sub.pageCount >= 1 && qr.page >= 1 && qr.page <= sub.pageCount) {
        try {
          const pageBuf = await readSubmissionPage(sub, qr.page);
          pages.push({ page: qr.page, data: pageBuf.toString('base64') });
        } catch {
          // Proceed with text-only stem if rendered page is unavailable.
        }
      }
    }

    const svgSchema = z.object({ figureSvg: z.string().min(1).max(100000) });
    const generated = svgSchema.parse(
      await workflow.client(await workflow.model(m.ownerId, null, 'helper'))({
        system: [
          '你是数学教材插图矢量绘制助手。请根据题干与参考图片，重新绘制清晰、准确、简洁的独立内联 SVG 配图。',
          '要求：必须包含合理的 viewBox，线条与点字母标注清晰不重叠，背景透明或纯白，严禁包含 script、外链、事件属性或位图 image。',
          '题干：' + JSON.stringify(m.stemLatex.slice(0, 4000)),
          ...(m.figureSvg ? ['现有 SVG 参考：' + JSON.stringify(m.figureSvg.slice(0, 4000))] : []),
        ].join('\n'),
        pages,
        references: [],
        shape: z.toJSONSchema(svgSchema, { io: 'input' }),
        validate: (v) => svgSchema.parse(v),
        signal: deadline(),
      }),
    );
    const cleanSvg = sanitizeSvg(generated.figureSvg);
    if (!cleanSvg) throw new HttpError(422, '生成的配图 SVG 校验未通过，请重试');

    const saved = await db.transaction(async (tx) => {
      const live = exists(await tx.lock('mistakes', m.id));
      own(a, live.ownerId);
      return tx.put('mistakes', {
        ...live,
        figureSvg: cleanSvg,
        figureMode: live.figureMode === 'image' ? 'svg' : live.figureMode,
        updatedAt: now(),
      });
    });
    return attachSourceOne(saved);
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
        mistake: await attachSourceOne(saved),
        candidates: await db.nearest(
          'paperQuestions',
          { ownerId: m.ownerId, embeddingSpace: saved.embeddingSpace || undefined },
          saved.embedding,
          3,
        ),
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
  app.post(
    prefix + '/mistakes/:id/hint',
    { schema: { params: one, response: { 200: mistakeHintResult } } },
    async (req) => {
      const a = await teacher(req),
        m = await read(a, req.params.id);
      const input = parseOptionalBody(req, mistakeHintInput);
      const level = input.level as 1 | 2 | 3;
      const decodedImages = input.studentImages.map(decodeHintImageBase64);

      const fallbackOpts = {
        level,
        hasFigure: Boolean(m.figureSvg || m.figureImageKey),
        referenceAnalysis: m.analysisLatex,
        studentMode: false,
      };
      const modelCfg = await workflow.deps.resolveModel(m.ownerId, null, 'helper');
      if (!modelCfg) return buildFallbackHint(fallbackOpts);

      limitAi(a.id);
      const pages: PageImage[] = decodedImages.map((data, idx) => ({ page: idx + 1, data }));
      if (m.figureImageKey) {
        try {
          const figBuf = await storage.get(m.figureImageKey, 12_000_000);
          if (figBuf.length > 0) pages.push({ page: pages.length + 1, data: figBuf.toString('base64') });
        } catch (err) {
          if (!isMissingAssetError(err)) throw err;
        }
      }

      return runTieredAiHint({
        workflow,
        modelCfg,
        level,
        studentMode: false,
        pages,
        contextPayload: {
          title: m.title,
          stemLatex: m.stemLatex.slice(0, 4000),
          studentWrongLatex: m.studentWrongLatex.slice(0, 2000),
          referenceAnalysis: m.analysisLatex.slice(0, 2000),
          hasSvgFigure: Boolean(m.figureSvg),
          level,
          previousHints: input.previousHints,
          studentAttempt: input.studentAttempt ?? '',
          history: input.history,
        },
        fallback: fallbackOpts,
      });
    },
  );
  app.post(prefix + '/mistakes/:id/similar', { schema: { params: one } }, async (req) => {
    const a = await teacher(req),
      m = await read(a, req.params.id);
    limitAi(a.id);
    const schema = z.object({
      stemLatex: z.string().min(1).max(24000),
      answerLatex: z.string().max(12000),
      analysisLatex: z.string().max(12000),
    });
    const generated = schema.parse(
      await workflow.client(await workflow.model(m.ownerId, null, 'helper'))({
        system:
          '生成一题考查相同知识点的变式练习，不照抄原题。以下是原题数据：' + JSON.stringify(m.stemLatex),
        pages: [],
        references: [],
        shape: z.toJSONSchema(schema),
        signal: deadline(),
      }),
    );
    const entry = { createdAt: now(), ...generated };
    await db.transaction(async (tx) => {
      const live = await tx.lock('mistakes', m.id);
      if (!live) return;
      await tx.put('mistakes', {
        ...live,
        similarItems: [...live.similarItems, entry],
        updatedAt: now(),
      });
    });
    return entry;
  });
}
