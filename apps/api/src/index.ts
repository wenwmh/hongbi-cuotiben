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
  sessionId,
  verifyPassword,
} from '@hongbi/grading-core';
import { EmbeddingConfigurationError, ProviderRequestError, connectionTest } from '@hongbi/pi-grader';
import {
  id,
  login,
  newUser,
  prefsPatch,
  provider,
  providerInput,
  providerPatch,
  role,
  user,
  z,
} from '@hongbi/schema';
import type { Entities } from '@hongbi/schema';
import { now, ModelConfigurationError } from '@hongbi/worker';
import { HttpError, createApp, deny, bad, exists, one, prefix } from './context.js';
import type { ApiOptions, Context } from './context.js';
import { paperRoutes } from './papers.js';
import { gradingRoutes } from './grading.js';
import { mistakeRoutes } from './mistakes.js';
const sessionCookie = 'hongbi_session',
  sessionSeconds = 7 * 86400;
const address = async (raw: string, admin: boolean) => {
  try {
    await checkProviderUrl(raw, admin);
  } catch {
    return bad('AI 接口地址不可用或不符合网络安全规则');
  }
};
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
  async function admin(req: FastifyRequest) {
    const a = await auth(req);
    if (a.role !== 'admin') deny();
    return a;
  }
  const own = (a: Entities['users'], ownerId: string) => {
    if (a.id !== ownerId && a.role !== 'admin') deny();
  };
  const aiLimiter = new LoginLimiter(12, 60000);
  const limitAi = (uid: string) => {
    if (!aiLimiter.take(uid)) throw new HttpError(429, 'AI 请求过于频繁');
  };
  async function model(a: Entities['users'], pid?: string) {
    const m = await workflow.deps.resolveModel(a.id, pid);
    if (!m) throw new HttpError(409, '没有可用的 AI 接口');
    return m;
  }
  app.get(prefix + '/health', async () => ({ ok: true }));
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
  app.post(prefix + '/auth/logout', async (req, reply) => {
    if (req.cookies[sessionCookie]) await db.remove('sessions', sessionId(req.cookies[sessionCookie]!));
    return reply.clearCookie(sessionCookie, { path: prefix }).code(204).send();
  });
  app.get(prefix + '/me', { schema: { response: { 200: user } } }, async (req) =>
    user.parse(await auth(req)),
  );
  app.patch(prefix + '/me/prefs', { schema: { body: prefsPatch } }, async (req) => {
    const a = await auth(req);
    if (req.body.providerId) await model(a, req.body.providerId);
    return user.parse(
      await db.transaction(async (r) => {
        const live = exists(await r.lock('users', a.id));
        const nextPrefs = {
          ...live.prefs,
          ...(req.body.locale !== undefined ? { locale: req.body.locale } : {}),
        };
        if (req.body.providerId === null) delete nextPrefs.providerId;
        else if (req.body.providerId !== undefined) nextPrefs.providerId = req.body.providerId;
        return r.put('users', { ...live, prefs: nextPrefs });
      }),
    );
  });
  app.get(prefix + '/admin/users', async (req) => {
    await admin(req);
    return (await db.list('users')).map((a) => user.parse(a));
  });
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
    await connectionTest(await model(exists(await db.get('users', p.ownerId)), p.id));
    return { ok: true };
  });
  const ctx: Context = {
    app,
    workflow,
    box,
    auth,
    teacher,
    admin,
    own,
    limitAi,
    enqueue: async (job) => {
      try {
        await dispatcher.enqueue(job);
      } catch {
        if (job.type === 'grade_submission')
          await workflow.submissionState(job.id, { status: 'failed', error: '队列不可用，请重试' });
        if (job.type === 'extract_paper')
          await workflow.paperState(job.id, { status: 'failed', error: '队列不可用，请重试' });
        if (job.type === 'regrade_question') await workflow.failRegrade(job.id);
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
  paperRoutes(ctx);
  gradingRoutes(ctx);
  mistakeRoutes(ctx);
  return app;
}
