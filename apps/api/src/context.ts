import { createHash } from 'node:crypto';
import type { Hash } from 'node:crypto';
import { isIP } from 'node:net';
import Fastify from 'fastify';
import type { FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { SecretBox } from '@hongbi/grading-core';
import { verifyPassword } from '@hongbi/grading-core';
import type { discoverUpstreamModels, fetchRemotePricingCatalog } from '@hongbi/pi-grader';
import { aiMeta, id, z } from '@hongbi/schema';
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
function feedJsonHash(hash: Hash, value: unknown): void {
  if (value === null || typeof value === 'boolean') {
    hash.update(String(value));
  } else if (typeof value === 'number') {
    hash.update(Number.isFinite(value) ? String(value) : 'null');
  } else if (typeof value === 'string') {
    if (value.length > 65536 && /^[\x20-\x21\x23-\x5b\x5d-\x7e]+$/.test(value)) {
      hash.update('"');
      hash.update(value);
      hash.update('"');
    } else {
      hash.update(JSON.stringify(value));
    }
  } else if (Array.isArray(value)) {
    hash.update('[');
    for (let i = 0; i < value.length; i++) {
      if (i > 0) hash.update(',');
      const item = value[i];
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') hash.update('null');
      else feedJsonHash(hash, item);
    }
    hash.update(']');
  } else if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.toJSON === 'function') {
      feedJsonHash(hash, (record.toJSON as () => unknown)());
      return;
    }
    hash.update('{');
    let first = true;
    for (const [k, v] of Object.entries(record)) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      if (!first) hash.update(',');
      first = false;
      hash.update(JSON.stringify(k));
      hash.update(':');
      feedJsonHash(hash, v);
    }
    hash.update('}');
  }
}
export function sha256Json(value: unknown): string {
  const hash = createHash('sha256');
  feedJsonHash(hash, value);
  return hash.digest('hex');
}
export const prefix = '/api',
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
  catalogFetcher?: typeof fetchRemotePricingCatalog;
  modelDiscoverer?: typeof discoverUpstreamModels;
  disableCatalogBackgroundSync?: boolean;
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
  dispatcher: Dispatcher;
  box: SecretBox;
  auth: (req: FastifyRequest) => Promise<Actor>;
  teacher: (req: FastifyRequest) => Promise<Actor>;
  student: (req: FastifyRequest) => Promise<Actor>;
  admin: (req: FastifyRequest) => Promise<Actor>;
  own: (a: Actor, owner: string) => void;
  limitAuth: (key: string, msg?: string) => void;
  limitAi: (uid: string) => void;
  limitUpload: (uid: string) => void;
  recordAiUsage: (ownerId: string, meta: z.output<typeof aiMeta>) => void;
  enqueue: (job: Job) => Promise<void>;
}
