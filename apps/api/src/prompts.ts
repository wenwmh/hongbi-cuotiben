import { randomUUID } from 'node:crypto';
import type { Repositories } from '@hongbi/db';
import {
  BUILTIN_PROMPT_TEMPLATES,
  composeExtractPrompt,
  composeGradingPrompt,
  defaultPromptTemplateForScope,
  getBuiltinPromptTemplate,
  isBuiltinPromptId,
} from '@hongbi/pi-grader';
import {
  promptPreviewInput,
  promptScope,
  promptTemplateCloneInput,
  promptTemplateInput,
  promptTemplatePatch,
  promptTemplateView,
  z,
} from '@hongbi/schema';
import type { Entities, PromptScope, PromptTemplate, PromptTemplateView } from '@hongbi/schema';
import { now } from '@hongbi/worker';
import type { Context } from './context.js';
import { HttpError, bad, deny, exists, one, parseOptionalBody, prefix } from './context.js';

const scopeLabel = (scope: PromptScope) => (scope === 'grade' ? '批改口径' : '试卷提取');
const compareIds = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export const toTemplateView = (t: PromptTemplate): PromptTemplateView =>
  promptTemplateView.parse({ ...t, builtin: false });

export async function lockPromptTemplateIds(
  tx: Repositories,
  ids: Iterable<string | null | undefined>,
): Promise<void> {
  const customIds = [
    ...new Set(
      [...ids].filter((v): v is string => typeof v === 'string' && v.length > 0 && !isBuiltinPromptId(v)),
    ),
  ].sort(compareIds);
  for (const templateId of customIds) {
    await tx.lock('promptTemplates', templateId);
  }
}

export async function validatePromptTemplateId(
  db: Repositories,
  ownerId: string,
  scope: PromptScope,
  templateId: string,
): Promise<PromptTemplateView> {
  const builtin = getBuiltinPromptTemplate(templateId);
  if (builtin) {
    if (builtin.scope !== scope) {
      bad(`所选模板适用于「${scopeLabel(builtin.scope)}」，与当前场景「${scopeLabel(scope)}」不匹配`);
    }
    return builtin;
  }
  const custom = await db.get('promptTemplates', templateId);
  if (!custom) return bad('指定的 Prompt 模板不存在');
  if (custom.ownerId !== ownerId) return deny();
  if (custom.scope !== scope) {
    return bad(`所选模板适用于「${scopeLabel(custom.scope)}」，与当前场景「${scopeLabel(scope)}」不匹配`);
  }
  return toTemplateView(custom);
}

export async function lockAndValidatePromptTemplateId(
  tx: Repositories,
  ownerId: string,
  scope: PromptScope,
  templateId: string,
): Promise<PromptTemplateView> {
  const builtin = getBuiltinPromptTemplate(templateId);
  if (builtin) {
    if (builtin.scope !== scope) {
      bad(`所选模板适用于「${scopeLabel(builtin.scope)}」，与当前场景「${scopeLabel(scope)}」不匹配`);
    }
    return builtin;
  }
  const custom = await tx.lock('promptTemplates', templateId);
  if (!custom) return bad('指定的 Prompt 模板不存在');
  if (custom.ownerId !== ownerId) return deny();
  if (custom.scope !== scope) {
    return bad(`所选模板适用于「${scopeLabel(custom.scope)}」，与当前场景「${scopeLabel(scope)}」不匹配`);
  }
  return toTemplateView(custom);
}

class RetryDefaultPromptError extends Error {
  constructor(readonly nextCandidate?: string) {
    super('retry_default_prompt');
  }
}

export async function withLockedDefaultPrompt<T>(
  db: Repositories,
  userId: string,
  scope: PromptScope,
  initialPrefId: string | undefined,
  run: (
    tx: Repositories,
    resolvedPromptTemplateId: string | null,
    liveUser: Entities['users'] | undefined,
  ) => Promise<T>,
  afterTemplateLock?: (tx: Repositories) => Promise<void>,
): Promise<T> {
  const prefKey = scope === 'grade' ? 'defaultGradePromptId' : 'defaultExtractPromptId';
  let candidate = initialPrefId;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        const lockedCandidate =
          candidate && !isBuiltinPromptId(candidate)
            ? await tx.lock('promptTemplates', candidate)
            : undefined;
        if (afterTemplateLock) {
          await afterTemplateLock(tx);
        }
        const liveUser = await tx.lock('users', userId);
        const livePref = liveUser?.prefs[prefKey];
        let resolved: string | null = null;
        if (!livePref) {
          resolved = null;
        } else if (isBuiltinPromptId(livePref)) {
          const builtin = getBuiltinPromptTemplate(livePref);
          resolved = builtin && builtin.scope === scope ? builtin.id : null;
        } else if (livePref === candidate) {
          resolved =
            lockedCandidate && lockedCandidate.ownerId === userId && lockedCandidate.scope === scope
              ? lockedCandidate.id
              : null;
        } else if (attempt < 3) {
          throw new RetryDefaultPromptError(livePref);
        } else {
          resolved = null;
        }
        return run(tx, resolved, liveUser);
      });
    } catch (err) {
      if (err instanceof RetryDefaultPromptError) {
        candidate = err.nextCandidate;
        continue;
      }
      throw err;
    }
  }
  throw new Error('无法解析默认 Prompt 模板');
}

export function promptRoutes(ctx: Context) {
  const { app, teacher, own, workflow } = ctx;
  const { db } = workflow.deps;

  app.get(
    prefix + '/prompt-templates',
    {
      schema: {
        querystring: z.object({ scope: promptScope.optional() }),
        response: { 200: z.array(promptTemplateView) },
      },
    },
    async (req) => {
      const a = await teacher(req);
      const { scope } = req.query;
      const builtins = BUILTIN_PROMPT_TEMPLATES.filter((t) => !scope || t.scope === scope);
      const customs = (
        await db.list('promptTemplates', scope ? { ownerId: a.id, scope } : { ownerId: a.id })
      )
        .sort((x, y) => y.updatedAt.localeCompare(x.updatedAt) || x.id.localeCompare(y.id))
        .map(toTemplateView);
      return [...builtins, ...customs];
    },
  );

  app.post(
    prefix + '/prompt-templates',
    { schema: { body: promptTemplateInput } },
    async (req, reply) => {
      const a = await teacher(req);
      const at = now();
      const saved = await db.put('promptTemplates', {
        id: randomUUID(),
        ownerId: a.id,
        scope: req.body.scope,
        name: req.body.name,
        description: req.body.description,
        body: req.body.body,
        createdAt: at,
        updatedAt: at,
      });
      return reply.code(201).send(toTemplateView(saved));
    },
  );

  app.patch(
    prefix + '/prompt-templates/:id',
    { schema: { params: one, body: promptTemplatePatch } },
    async (req) => {
      const a = await teacher(req);
      if (isBuiltinPromptId(req.params.id)) {
        throw new HttpError(403, '系统内置预设模板不可直接编辑，请先克隆为自定义模板');
      }
      const saved = await db.transaction(async (tx) => {
        const live = exists(await tx.lock('promptTemplates', req.params.id));
        own(a, live.ownerId);
        return tx.put('promptTemplates', {
          ...live,
          ...req.body,
          updatedAt: now(),
        });
      });
      return toTemplateView(saved);
    },
  );

  app.delete(prefix + '/prompt-templates/:id', { schema: { params: one } }, async (req, reply) => {
    const a = await teacher(req);
    if (isBuiltinPromptId(req.params.id)) {
      throw new HttpError(403, '系统内置预设模板不可删除');
    }
    await db.transaction(async (tx) => {
      const live = exists(await tx.lock('promptTemplates', req.params.id));
      own(a, live.ownerId);
      const batches = (
        await tx.list('batches', { ownerId: live.ownerId, promptTemplateId: live.id })
      ).sort((x, y) => compareIds(x.id, y.id));
      for (const b of batches) {
        const locked = await tx.lock('batches', b.id);
        if (locked && locked.promptTemplateId === live.id) {
          await tx.put('batches', { ...locked, promptTemplateId: null });
        }
      }
      const papers = (
        await tx.list('papers', { ownerId: live.ownerId, promptTemplateId: live.id })
      ).sort((x, y) => compareIds(x.id, y.id));
      for (const p of papers) {
        const locked = await tx.lock('papers', p.id);
        if (locked && locked.promptTemplateId === live.id) {
          await tx.put('papers', { ...locked, promptTemplateId: null, updatedAt: now() });
        }
      }
      const owner = await tx.lock('users', live.ownerId);
      if (
        owner &&
        (owner.prefs.defaultGradePromptId === live.id || owner.prefs.defaultExtractPromptId === live.id)
      ) {
        const nextPrefs = { ...owner.prefs };
        if (nextPrefs.defaultGradePromptId === live.id) delete nextPrefs.defaultGradePromptId;
        if (nextPrefs.defaultExtractPromptId === live.id) delete nextPrefs.defaultExtractPromptId;
        await tx.put('users', { ...owner, prefs: nextPrefs });
      }
      await tx.remove('promptTemplates', live.id);
    });
    return reply.code(204).send();
  });

  app.post(prefix + '/prompt-templates/:id/clone', { schema: { params: one } }, async (req, reply) => {
    const a = await teacher(req);
    const input = parseOptionalBody(req, promptTemplateCloneInput);
    let source: Pick<PromptTemplate, 'scope' | 'name' | 'description' | 'body'>;
    const builtin = getBuiltinPromptTemplate(req.params.id);
    if (builtin) {
      source = builtin;
    } else {
      const custom = exists(await db.get('promptTemplates', req.params.id));
      if (custom.ownerId !== a.id) deny();
      source = custom;
    }
    const at = now();
    const clonedName = input.name ?? `${source.name.slice(0, 195)}（副本）`;
    const saved = await db.put('promptTemplates', {
      id: randomUUID(),
      ownerId: a.id,
      scope: source.scope,
      name: clonedName,
      description: source.description,
      body: source.body,
      createdAt: at,
      updatedAt: at,
    });
    return reply.code(201).send(toTemplateView(saved));
  });

  app.post(
    prefix + '/prompt-templates/preview',
    { schema: { body: promptPreviewInput } },
    async (req) => {
      const a = await teacher(req);
      const { scope, templateId, body, instructions } = req.body;
      const validated = templateId
        ? await validatePromptTemplateId(db, a.id, scope, templateId)
        : undefined;
      let resolvedName: string;
      let templateBody: string;
      if (body !== undefined && body.trim().length > 0) {
        resolvedName = validated ? validated.name : '自定义草稿';
        templateBody = body;
      } else if (validated) {
        resolvedName = validated.name;
        templateBody = validated.body;
      } else {
        const def = defaultPromptTemplateForScope(scope);
        resolvedName = def.name;
        templateBody = def.body;
      }
      const prompt =
        scope === 'grade'
          ? composeGradingPrompt({ templateBody, instructions })
          : composeExtractPrompt({ templateBody, instructions });
      return { resolvedName, prompt };
    },
  );
}
