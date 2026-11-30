import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import Fastify from 'fastify';
import type { FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { SecretBox } from '@hongbi/grading-core';
import { verifyPassword } from '@hongbi/grading-core';
import { id, z } from '@hongbi/schema';
import type { Entities } from '@hongbi/schema';
import type { Dispatcher, Job, Workflow } from '@hongbi/worker';
export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}
export const deny = (): never => {
  throw new HttpError(403, '没有权限');
};
export const bad = (msg: string): never => {
  throw new HttpError(400, msg);
};
export function exists<T>(v: T | undefined): T {
  if (v === undefined) throw new HttpError(404, '记录不存在');
  return v;
}
export const requireState = (ok: boolean, msg: string) => {
  if (!ok) throw new HttpError(409, msg);
};
export function parseOptionalBody<T>(req: FastifyRequest, schema: z.ZodType<T>): T {
  const hasJsonContentType = Boolean(
    req.headers['content-type'] && /\bjson\b/i.test(String(req.headers['content-type'])),
  );
  if (req.body === undefined && !hasJsonContentType) {
    return schema.parse({});
  }
  return schema.parse(req.body);
}
export function sha256Json(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
export const prefix = '/api/v2',
  one = z.object({ id });
export type Actor = Entities['users'];
export function parseTrustProxy(raw?: string): false | string[] {
  if (!raw || raw === 'false' || raw === '0') return false;
  const ranges = raw.split(',').map((s) => s.trim());
  for (const range of ranges) {
    const [ip, mask, ...extra] = range.split('/'),
      family = isIP(ip);
    if (
      !family ||
      extra.length ||
      (mask !== undefined &&
        (!/^\d+$/.test(mask) || Number(mask) < 1 || Number(mask) > (family === 4 ? 32 : 128)))
    )
      throw new Error('TRUST_PROXY requires explicit proxy IPs or CIDRs');
  }
  return ranges;
}
export interface ApiOptions {
  workflow: Workflow;
  dispatcher: Dispatcher;
  box: SecretBox;
  secureCookie?: boolean;
  origin?: string;
  trustProxy?: false | string[];
  logger?: boolean;
  passwordVerifier?: typeof verifyPassword;
}
export function createApp(opts: ApiOptions) {
  return Fastify({
    logger: opts.logger ?? false,
    trustProxy: opts.trustProxy ? parseTrustProxy(opts.trustProxy.join(',')) : false,
    bodyLimit: 46_000_000,
    requestTimeout: 60000,
  }).withTypeProvider<ZodTypeProvider>();
}
export interface Context {
  app: ReturnType<typeof createApp>;
  workflow: Workflow;
  box: SecretBox;
  auth: (req: FastifyRequest) => Promise<Actor>;
  teacher: (req: FastifyRequest) => Promise<Actor>;
  admin: (req: FastifyRequest) => Promise<Actor>;
  own: (a: Actor, owner: string) => void;
  limitAi: (uid: string) => void;
  limitUpload: (uid: string) => void;
  enqueue: (job: Job) => Promise<void>;
}
