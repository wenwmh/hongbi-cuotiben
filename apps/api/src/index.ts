import { randomUUID, randomInt } from 'node:crypto';
import cookie from '@fastify/cookie';
import type { FastifyRequest } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { Conflict } from '@hongbi/db';
import {
  checkProviderUrl,
  hashPassword,
  LoginLimiter,
  newSessionToken,
  ProviderUrlError,
  sessionId,
  verifyPassword,
} from '@hongbi/grading-core';
import {
  EmbeddingConfigurationError,
  ProviderRequestError,
  connectionTest,
  normalizeVisionImage,
} from '@hongbi/pi-grader';
import {
  aiMeta,
  brandConfig,
  DEFAULT_BRAND_CONFIG,
  id,
  login,
  newUser,
  passwordPatch,
  prefsPatch,
  provider,
  providerInput,
  providerPatch,
  registerStudentInput,
  role,
  sortPagesInput,
  user,
  z,
} from '@hongbi/schema';
import type { BrandConfig, Entities } from '@hongbi/schema';
import { now, ModelConfigurationError } from '@hongbi/worker';
import { HttpError, createApp, deny, bad, exists, one, prefix } from './context.js';
import type { ApiOptions, Context } from './context.js';
import { adminRoutes, aggregateAiUsage } from './admin.js';
import { assignmentRoutes } from './assignments.js';
import { catalogRoutes } from './catalog.js';
import { paperRoutes } from './papers.js';
import { gradingRoutes } from './grading.js';
import { mistakeRoutes } from './mistakes.js';
import { studentRoutes } from './student.js';
import {
  lockAndValidatePromptTemplateId,
  lockPromptTemplateIds,
  promptRoutes,
} from './prompts.js';
const sessionCookie = 'hongbi_session',
  sessionSeconds = 7 * 86400;
const address = async (raw: string, admin: boolean) => {
  try {
    await checkProviderUrl(raw, admin);
  } catch (err) {
    if (err instanceof ProviderUrlError) {
      return bad(err.message);
    }
    return bad('AI 引擎服务地址不可用或不符合网络安全规则');
  }
};
function readBrandField(raw: string | undefined, fallback: string, maxChars: number): string {
  const cleaned = (raw ?? '').replace(/\u0000/g, '').trim();
  if (!cleaned) return fallback;
  let out = '';
  for (const ch of cleaned) {
    if (out.length + ch.length > maxChars) break;
    out += ch;
  }
  return out.trim() || fallback;
}
export function resolveBrandConfig(env: NodeJS.ProcessEnv = process.env): BrandConfig {
  return brandConfig.parse({
    name: readBrandField(env.APP_BRAND_NAME, DEFAULT_BRAND_CONFIG.name, 64),
    mark: readBrandField(env.APP_BRAND_MARK, DEFAULT_BRAND_CONFIG.mark, 8),
    slogan: readBrandField(env.APP_BRAND_SLOGAN, DEFAULT_BRAND_CONFIG.slogan, 120),
    subtitle: readBrandField(env.APP_BRAND_SUBTITLE, DEFAULT_BRAND_CONFIG.subtitle, 160),
  });
}
export async function buildApi(opts: ApiOptions) {
  const { workflow, dispatcher, box, secureCookie = true, origin, passwordVerifier = verifyPassword } = opts;
  const { db } = workflow.deps,
    app = createApp(opts);
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(cookie);
  app.setErrorHandler((e, req, reply) => {
    const err = e as Error & { validation?: unknown; statusCode?: number; status?: number };
    if (e instanceof HttpError) return reply.code(e.statusCode).send({ error: e.message });
    if (e instanceof EmbeddingConfigurationError || e instanceof ModelConfigurationError)
      return reply.code(409).send({ error: e.message });
    if (e instanceof ProviderRequestError)
      return reply.code(e.status === 429 ? 429 : 502).send({ error: e.message });
    if (e instanceof Conflict) return reply.code(409).send({ error: e.message });
    if (e instanceof z.ZodError || err.validation) return reply.code(400).send({ error: '数据校验失败' });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: '请求无效' });
    if (err.status === 429) {
      const ms = (e as { retryAfterMs?: number }).retryAfterMs;
      if (ms) reply.header('Retry-After', String(Math.ceil(ms / 1000)));
    }
    if (err.status && err.status >= 400)
      return reply.code(err.status === 429 ? 429 : 502).send({ error: '模型接口请求失败' });
    req.log.error({ name: err.name }, 'V2 request failed');
    return reply.code(500).send({ error: '服务执行失败' });
  });
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
    if (
      req.headers['sec-fetch-site'] &&
      !['same-origin', 'none'].includes(String(req.headers['sec-fetch-site']))
    )
      deny();
    const allowed = origin ?? req.protocol + '://' + req.host;
    if (req.headers.origin ? req.headers.origin !== allowed : req.headers['sec-fetch-site'] !== 'same-origin')
      deny();
  });
  const limiter = new LoginLimiter(),
    dummy = await hashPassword(randomUUID());
  async function auth(req: FastifyRequest) {
    const token = req.cookies[sessionCookie];
    if (!token || !/^[\w-]{43}$/.test(token)) throw new HttpError(401, '请登录');
    const session = await db.get('sessions', sessionId(token));
    const account =
      session && Date.parse(session.expiresAt) > Date.now()
        ? await db.get('users', session.userId)
        : undefined;
    if (!account || account.disabled || session?.authVersion !== account.authVersion)
      throw new HttpError(401, '请登录');
    return account;
  }
  async function teacher(req: FastifyRequest) {
    const a = await auth(req);
    if (a.role === 'student') deny();
    return a;
  }
  async function student(req: FastifyRequest) {
    const a = await auth(req);
    if (a.role !== 'student') deny();
    return a;
  }
  async function admin(req: FastifyRequest) {
    const a = await auth(req);
    if (a.role !== 'admin') deny();
    return a;
  }
  const own = (a: Entities['users'], ownerId: string) => {
    if (a.id !== ownerId && a.role !== 'admin') deny();
  };
  const limitAuth = (key: string, msg = '请求过于频繁，请稍后重试') => {
    if (!limiter.take(key)) throw new HttpError(429, msg);
  };
  const uploadLimiter = new LoginLimiter(120, 60000);
  const limitUpload = (uid: string) => {
    if (!uploadLimiter.take(uid)) throw new HttpError(429, '上传过于频繁，请稍后重试');
  };
  const aiLimiter = new LoginLimiter(12, 60000);
  const limitAi = (uid: string) => {
    if (!aiLimiter.take(uid)) throw new HttpError(429, 'AI 请求过于频繁');
  };
  const auxAiUsageByUser = new Map<string, { totalTokens: number; estimatedCostUsd: number }>();
  const seenAuxCallIds = new Set<string>();
  const MAX_SEEN_AUX_CALL_IDS = 10_000;
  const recordAiUsage = (ownerId: string, meta: z.output<typeof aiMeta>) => {
    const entries = [
      {
        key: meta.callId ? `id:${meta.callId}` : null,
        inputTokens: meta.inputTokens,
        outputTokens: meta.outputTokens,
        costUsd: meta.costUsd ?? 0,
      },
      ...(meta.extraCalls ?? []).map((ex) => ({
        key: `id:${ex.callId}`,
        inputTokens: ex.inputTokens,
        outputTokens: ex.outputTokens,
        costUsd: ex.costUsd ?? 0,
      })),
    ];
    let acc = auxAiUsageByUser.get(ownerId);
    for (const entry of entries) {
      if (entry.key) {
        if (seenAuxCallIds.has(entry.key)) continue;
        if (seenAuxCallIds.size >= MAX_SEEN_AUX_CALL_IDS) {
          const oldest = seenAuxCallIds.values().next().value;
          if (oldest !== undefined) seenAuxCallIds.delete(oldest);
        }
        seenAuxCallIds.add(entry.key);
      }
      if (!acc) {
        acc = { totalTokens: 0, estimatedCostUsd: 0 };
        auxAiUsageByUser.set(ownerId, acc);
      }
      acc.totalTokens += entry.inputTokens + entry.outputTokens;
      acc.estimatedCostUsd += entry.costUsd;
    }
  };
  async function model(a: Entities['users'], pid?: string) {
    const m = await workflow.deps.resolveModel(a.id, pid);
    if (!m) throw new HttpError(409, '没有可用的 AI 引擎');
    return m;
  }
  app.get(prefix + '/health', async () => ({ ok: true }));
  app.get(prefix + '/brand', { schema: { response: { 200: brandConfig } } }, async () =>
    resolveBrandConfig(),
  );
  app.post(prefix + '/auth/login', { schema: { body: login } }, async (req, reply) => {
    if (!limiter.take('ip:' + req.ip) || !limiter.take('user:' + req.body.username))
      throw new HttpError(429, '登录尝试太多');
    const a = (await db.list('users', { username: req.body.username }))[0],
      ok = await passwordVerifier(req.body.password, a?.passwordHash ?? dummy);
    if (!a || a.disabled || !ok) throw new HttpError(401, '用户名或密码错误');
    const token = newSessionToken();
    await db.transaction(async (r) => {
      const live = await r.lock('users', a.id);
      if (!live || live.disabled || live.authVersion !== a.authVersion)
        throw new HttpError(401, '用户名或密码错误');
      for (const old of await r.list('sessions', { userId: a.id }))
        if (Date.parse(old.expiresAt) <= Date.now()) await r.remove('sessions', old.id);
      await r.put('sessions', {
        id: sessionId(token),
        userId: a.id,
        authVersion: live.authVersion,
        expiresAt: new Date(Date.now() + sessionSeconds * 1000).toISOString(),
      });
    });
    return reply
      .setCookie(sessionCookie, token, {
        path: prefix,
        httpOnly: true,
        secure: secureCookie,
        sameSite: 'strict',
        maxAge: sessionSeconds,
      })
      .send(user.parse(a));
  });
  app.post(prefix + '/auth/register', { schema: { body: registerStudentInput } }, async (req, reply) => {
    if (!limiter.take('ip:' + req.ip) || !limiter.take('register-user:' + req.body.username)) {
      throw new HttpError(429, '注册尝试过于频繁，请稍后重试');
    }
    const requestedClassCode = req.body.classCode;
    const preClass = requestedClassCode
      ? (await db.list('classes', { code: requestedClassCode }))[0]
      : undefined;
    if (requestedClassCode && !preClass) return bad('班级码无效，请核对后重试');
    const passwordHash = await hashPassword(req.body.password);
    const token = newSessionToken();
    const uid = randomUUID();
    const at = now();
    const created = await db.transaction(async (r) => {
      const liveClass = preClass ? await r.get('classes', preClass.id) : undefined;
      if (requestedClassCode && !liveClass) return bad('班级码无效，请核对后重试');
      if ((await r.list('users', { username: req.body.username })).length > 0) {
        throw new HttpError(409, '该用户名已被占用');
      }
      let createdUser: Entities['users'];
      try {
        createdUser = await r.put('users', {
          id: uid,
          username: req.body.username,
          role: 'student',
          passwordHash,
          prefs: { locale: 'zh-CN' },
          disabled: false,
          createdAt: at,
        });
      } catch (e) {
        if (e instanceof Conflict) throw new HttpError(409, '该用户名已被占用');
        throw e;
      }
      if (liveClass) {
        await r.put('memberships', {
          id: randomUUID(),
          classId: liveClass.id,
          studentId: uid,
          joinedAt: at,
        });
      }
      await r.put('sessions', {
        id: sessionId(token),
        userId: uid,
        authVersion: 1,
        expiresAt: new Date(Date.now() + sessionSeconds * 1000).toISOString(),
      });
      return { user: createdUser, cls: liveClass ?? null };
    });
    return reply
      .setCookie(sessionCookie, token, {
        path: prefix,
        httpOnly: true,
        secure: secureCookie,
        sameSite: 'strict',
        maxAge: sessionSeconds,
      })
      .code(201)
      .send({
        user: user.parse(created.user),
        joinedClass: created.cls
          ? { id: created.cls.id, name: created.cls.name, code: created.cls.code }
          : null,
      });
  });
  app.post(prefix + '/auth/logout', async (req, reply) => {
    if (req.cookies[sessionCookie]) await db.remove('sessions', sessionId(req.cookies[sessionCookie]!));
    return reply.clearCookie(sessionCookie, { path: prefix }).code(204).send();
  });
  app.get(prefix + '/me', { schema: { response: { 200: user } } }, async (req) =>
    user.parse(await auth(req)),
  );
  app.patch(prefix + '/me/prefs', { schema: { body: prefsPatch } }, async (req) => {
    const a = await auth(req);
    for (const pid of [
      req.body.providerId,
      req.body.paperProviderId,
      req.body.helperProviderId,
      req.body.recheckProviderId,
      req.body.embeddingProviderId,
    ]) {
      if (pid) await model(a, pid);
    }
    return user.parse(
      await db.transaction(async (r) => {
        await lockPromptTemplateIds(r, [
          req.body.defaultGradePromptId,
          req.body.defaultExtractPromptId,
        ]);
        if (req.body.defaultGradePromptId) {
          await lockAndValidatePromptTemplateId(r, a.id, 'grade', req.body.defaultGradePromptId);
        }
        if (req.body.defaultExtractPromptId) {
          await lockAndValidatePromptTemplateId(
            r,
            a.id,
            'extract_paper',
            req.body.defaultExtractPromptId,
          );
        }
        const live = exists(await r.lock('users', a.id));
        const nextPrefs: Record<string, unknown> = {
          ...live.prefs,
          ...(req.body.locale !== undefined ? { locale: req.body.locale } : {}),
          ...(req.body.embeddingMode !== undefined ? { embeddingMode: req.body.embeddingMode } : {}),
          ...(req.body.defaultHighRes !== undefined ? { defaultHighRes: req.body.defaultHighRes } : {}),
          ...(req.body.defaultSolveBeforeGrade !== undefined
            ? { defaultSolveBeforeGrade: req.body.defaultSolveBeforeGrade }
            : {}),
          ...(req.body.defaultRecheckMode !== undefined
            ? { defaultRecheckMode: req.body.defaultRecheckMode }
            : {}),
        };
        for (const key of [
          'providerId',
          'paperProviderId',
          'helperProviderId',
          'recheckProviderId',
          'embeddingProviderId',
          'defaultGradePromptId',
          'defaultExtractPromptId',
        ] as const) {
          const val = req.body[key];
          if (val === null) delete nextPrefs[key];
          else if (val !== undefined) nextPrefs[key] = val;
        }
        return r.put('users', { ...live, prefs: nextPrefs as Entities['users']['prefs'] });
      }),
    );
  });
  app.patch(prefix + '/me/password', { schema: { body: passwordPatch } }, async (req, reply) => {
    const a = await auth(req);
    const ok = await passwordVerifier(req.body.oldPassword, a.passwordHash);
    if (!ok) throw new HttpError(401, '原密码不正确');
    const nextHash = await hashPassword(req.body.newPassword);
    const token = newSessionToken();
    await db.transaction(async (r) => {
      const live = exists(await r.lock('users', a.id));
      // 取得行锁后复核账号仍有效且未被并发管理员重置或他处改密
      if (live.disabled || live.authVersion !== a.authVersion || live.passwordHash !== a.passwordHash) {
        throw new HttpError(409, '账号安全状态已变更，请重新登录后再修改密码');
      }
      const nextVersion = live.authVersion + 1;
      await r.put('users', { ...live, passwordHash: nextHash, authVersion: nextVersion });
      for (const s of await r.list('sessions', { userId: live.id })) await r.remove('sessions', s.id);
      await r.put('sessions', {
        id: sessionId(token),
        userId: live.id,
        authVersion: nextVersion,
        expiresAt: new Date(Date.now() + sessionSeconds * 1000).toISOString(),
      });
    });
    return reply
      .setCookie(sessionCookie, token, {
        path: prefix,
        httpOnly: true,
        secure: secureCookie,
        sameSite: 'strict',
        maxAge: sessionSeconds,
      })
      .send({ ok: true });
  });
  app.get(prefix + '/admin/users', async (req) => {
    await admin(req);
    const [users, batches, submissions, results, mistakes] = await Promise.all([
      db.list('users'),
      db.list('batches'),
      db.list('submissions'),
      db.list('questionResults'),
      db.list('mistakes'),
    ]);
    const ownerByBatch = new Map(batches.map((b) => [b.id, b.ownerId]));
    const counts = new Map<string, { batches: number; submissions: number; mistakes: number }>();
    const getCounts = (uid: string) => {
      let c = counts.get(uid);
      if (!c) {
        c = { batches: 0, submissions: 0, mistakes: 0 };
        counts.set(uid, c);
      }
      return c;
    };
    for (const b of batches) getCounts(b.ownerId).batches++;
    for (const s of submissions) {
      const uid = ownerByBatch.get(s.batchId);
      if (uid) getCounts(uid).submissions++;
    }
    for (const m of mistakes) getCounts(m.ownerId).mistakes++;
    const { byUser: aiUsageByUser } = aggregateAiUsage({
      users,
      batches,
      submissions,
      results,
      auxAiUsageByUser,
    });
    return users.map((a) => {
      const c = getCounts(a.id);
      const usage = aiUsageByUser.get(a.id) ?? { totalTokens: 0, estimatedCostUsd: 0 };
      return {
        ...user.parse(a),
        stats: {
          ...c,
          totalTokens: usage.totalTokens,
          estimatedCostUsd: usage.estimatedCostUsd,
        },
      };
    });
  });
  app.post(prefix + '/tools/sort-pages', { schema: { body: sortPagesInput } }, async (req) => {
    const a = await teacher(req);
    const normalizedPages: Array<{ index: number; name: string; data: string }> = [];
    for (const p of req.body.pages) {
      const buf = Buffer.from(p.data, 'base64');
      if (buf.length < 12 || buf.length > 3_000_000) {
        bad('排页图片格式无效或超出单张大小上限');
      }
      const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
      const isPng =
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47 &&
        buf[4] === 0x0d &&
        buf[5] === 0x0a &&
        buf[6] === 0x1a &&
        buf[7] === 0x0a;
      const isWebp =
        buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
      const mimeMatches =
        (p.mime === 'image/jpeg' && isJpeg) ||
        (p.mime === 'image/png' && isPng) ||
        (p.mime === 'image/webp' && isWebp);
      if (!mimeMatches) {
        bad('排页图片文件内容与 MIME 不匹配，仅支持 JPEG / PNG / WebP');
      }
      try {
        const normalized = await normalizeVisionImage(buf, { maxEdge: 768, quality: 75 });
        normalizedPages.push({ index: p.index, name: p.name, data: normalized.data });
      } catch {
        bad('排页图片文件已损坏或无法解析');
      }
    }
    limitAi(a.id);
    return workflow.sortPages(a.id, normalizedPages, (meta) => recordAiUsage(a.id, meta));
  });
  app.post(
    prefix + '/tools/parse-docx',
    { schema: { body: z.strictObject({ data: z.base64().min(4).max(20_000_000) }) } },
    async (req) => {
      await teacher(req);
      const buf = Buffer.from(req.body.data, 'base64');
      if (buf.length > 15_000_000) bad('Word 文件不能超过 15 MB');
      try {
        return await workflow.deps.py.extractDocx(buf);
      } catch {
        bad('无法解析该 Word (.docx) 文件，请确认文件完整未加密');
      }
    },
  );
  app.post(prefix + '/admin/users', { schema: { body: newUser.extend({ role }) } }, async (req, reply) => {
    await admin(req);
    const { username, password, role } = req.body;
    return reply.code(201).send(
      user.parse(
        await db.put('users', {
          id: randomUUID(),
          username,
          role,
          passwordHash: await hashPassword(password),
          prefs: { locale: 'zh-CN' },
          createdAt: now(),
          disabled: false,
        }),
      ),
    );
  });
  app.patch(
    prefix + '/admin/users/:id',
    {
      schema: {
        params: one,
        body: z.object({
          role: role.optional(),
          disabled: z.boolean().optional(),
          password: newUser.shape.password.optional(),
        }),
      },
    },
    async (req) => {
      const a = await admin(req),
        body = req.body,
        hash = body.password ? await hashPassword(body.password) : undefined;
      if (a.id === req.params.id && (body.disabled || (body.role && body.role !== 'admin'))) deny();
      return user.parse(
        await db.transaction(async (r) => {
          const v = exists(await r.lock('users', req.params.id));
          const revoke = Boolean(
            hash ||
            (body.disabled !== undefined && body.disabled !== v.disabled) ||
            (body.role !== undefined && body.role !== v.role),
          );
          const saved = await r.put('users', {
            ...v,
            role: body.role ?? v.role,
            disabled: body.disabled ?? v.disabled,
            passwordHash: hash ?? v.passwordHash,
            authVersion: v.authVersion + Number(revoke),
          });
          if (revoke)
            for (const s of await r.list('sessions', { userId: v.id })) await r.remove('sessions', s.id);
          return saved;
        }),
      );
    },
  );
  app.get(prefix + '/providers', { schema: { response: { 200: z.array(provider) } } }, async (req) => {
    const a = await teacher(req);
    return (await db.list('providers'))
      .filter((p) => p.ownerId === a.id || p.shared || a.role === 'admin')
      .map((p) => provider.parse(p));
  });
  app.get(prefix + '/providers/:id', { schema: { params: one } }, async (req) => {
    const a = await teacher(req),
      p = exists(await db.get('providers', req.params.id));
    if (!p.shared) own(a, p.ownerId);
    return provider.parse(p);
  });
  app.post(prefix + '/providers', { schema: { body: providerInput } }, async (req, reply) => {
    const a = await teacher(req),
      { apiKey, ...values } = req.body,
      pid = randomUUID();
    await address(values.baseUrl, a.role === 'admin');
    return reply.code(201).send(
      provider.parse(
        await db.put('providers', {
          ...values,
          id: pid,
          ownerId: a.id,
          createdAt: now(),
          encryptedKey: box.seal(apiKey, pid),
        }),
      ),
    );
  });
  app.patch(prefix + '/providers/:id', { schema: { params: one, body: providerPatch } }, async (req) => {
    const a = await teacher(req),
      p = exists(await db.get('providers', req.params.id));
    own(a, p.ownerId);
    const { apiKey, embeddingModel, ...v } = req.body;
    if (v.baseUrl) await address(v.baseUrl, (await db.get('users', p.ownerId))?.role === 'admin');
    return provider.parse(
      await db.transaction(async (r) => {
        const live = exists(await r.lock('providers', p.id));
        const next = { ...live, ...v, encryptedKey: apiKey ? box.seal(apiKey, p.id) : live.encryptedKey };
        if (embeddingModel !== undefined) next.embeddingModel = embeddingModel;
        return r.put('providers', next);
      }),
    );
  });
  app.delete(prefix + '/providers/:id', { schema: { params: one } }, async (req, reply) => {
    const a = await teacher(req);
    own(a, exists(await db.get('providers', req.params.id)).ownerId);
    await db.remove('providers', req.params.id);
    return reply.code(204).send();
  });
  app.post(prefix + '/providers/:id/test', { schema: { params: one } }, async (req) => {
    const a = await teacher(req),
      p = exists(await db.get('providers', req.params.id));
    if (!p.shared) own(a, p.ownerId);
    limitAi(a.id);
    await connectionTest(await model(exists(await db.get('users', p.ownerId)), p.id), undefined, (meta) =>
      recordAiUsage(a.id, meta),
    );
    return { ok: true };
  });
  const ctx: Context = {
    app,
    workflow,
    dispatcher,
    box,
    auth,
    teacher,
    student,
    admin,
    own,
    limitAuth,
    limitAi,
    limitUpload,
    recordAiUsage,
    enqueue: async (job) => {
      try {
        await dispatcher.enqueue(job);
      } catch {
        if (job.type === 'grade_submission') {
          const failed = await workflow.failGradeJob(job, '队列不可用，请重试', true);
          if (!failed) {
            const live = await db.get('submissions', job.id);
            if (
              live &&
              (live.gradingRunId ?? null) === (job.runId ?? null) &&
              (live.status === 'grading' || live.status === 'done')
            )
              return;
          }
        }
        if (job.type === 'extract_paper')
          await workflow.paperState(job.id, { status: 'failed', error: '队列不可用，请重试' });
        if (job.type === 'regrade_question') await workflow.failRegrade(job.id, job.requestId ?? null);
        if (job.type === 'solve_anchor')
          await workflow.failSolveAnchor(job.id, job.token ?? null, '队列不可用，请重试');
        throw new HttpError(503, '队列不可用，请重试');
      }
    },
  };
  app.get(prefix + '/classes', async (req) => {
    const a = await teacher(req);
    return db.list('classes', a.role === 'admin' ? {} : { ownerId: a.id });
  });
  app.post(
    prefix + '/classes',
    { schema: { body: z.object({ name: z.string().trim().min(1).max(120) }) } },
    async (req, reply) => {
      const a = await teacher(req);
      return reply.code(201).send(
        await db.put('classes', {
          id: randomUUID(),
          ownerId: a.id,
          name: req.body.name,
          code: String(randomInt(100000, 1000000)),
          createdAt: now(),
        }),
      );
    },
  );
  app.get(prefix + '/classes/:id/students', { schema: { params: one } }, async (req) => {
    const a = await teacher(req),
      c = exists(await db.get('classes', req.params.id));
    own(a, c.ownerId);
    return Promise.all(
      (await db.list('memberships', { classId: c.id })).map(async (m) =>
        user.parse(exists(await db.get('users', m.studentId))),
      ),
    );
  });
  const entry = z.union([
    z.strictObject({ studentId: id }),
    z.strictObject({ username: user.shape.username, password: newUser.shape.password.optional() }),
  ]);
  app.post(
    prefix + '/classes/:id/students',
    {
      schema: { params: one, body: z.union([entry, z.object({ students: z.array(entry).min(1).max(200) })]) },
    },
    async (req) => {
      const a = await teacher(req),
        c = exists(await db.get('classes', req.params.id));
      own(a, c.ownerId);
      const entries = 'students' in req.body ? req.body.students : [req.body];
      return db.transaction(async (tx) => {
        const added = [];
        for (const item of entries) {
          let student =
            'studentId' in item
              ? await tx.get('users', item.studentId)
              : (await tx.list('users', { username: item.username }))[0];
          if (!student && 'username' in item)
            student = await tx.put('users', {
              id: randomUUID(),
              username: item.username,
              role: 'student',
              passwordHash: await hashPassword(item.password ?? randomUUID()),
              prefs: {},
              createdAt: now(),
            });
          if (!student || student.role !== 'student') return bad('仅可添加学生账号');
          if (!(await tx.list('memberships', { classId: c.id, studentId: student.id })).length)
            await tx.put('memberships', {
              id: randomUUID(),
              classId: c.id,
              studentId: student.id,
              joinedAt: now(),
            });
          added.push(user.parse(student));
        }
        return added;
      });
    },
  );
  app.delete(
    prefix + '/classes/:id/students/:studentId',
    { schema: { params: one.extend({ studentId: id }) } },
    async (req, reply) => {
      const a = await teacher(req);
      const c = exists(await db.get('classes', req.params.id));
      own(a, c.ownerId);
      const found = exists(
        (await db.list('memberships', { classId: c.id, studentId: req.params.studentId }))[0],
      );
      await db.remove('memberships', found.id);
      return reply.code(204).send();
    },
  );
  promptRoutes(ctx);
  paperRoutes(ctx);
  gradingRoutes(ctx);
  mistakeRoutes(ctx);
  assignmentRoutes(ctx);
  studentRoutes(ctx);
  adminRoutes(ctx, { auxAiUsageByUser, resolveBrandConfig });
  catalogRoutes(ctx, {
    address,
    catalogFetcher: opts.catalogFetcher,
    modelDiscoverer: opts.modelDiscoverer,
    disableBackgroundSync: opts.disableCatalogBackgroundSync,
  });
  return app;
}
