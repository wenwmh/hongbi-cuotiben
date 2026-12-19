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
export function normalizePublicOrigin(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid PUBLIC_ORIGIN: ${trimmed}`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin === 'null') {
    throw new Error(`Invalid PUBLIC_ORIGIN protocol: ${trimmed}`);
  }
  return parsed.origin;
}
export function contentDisposition(
  disposition: 'attachment' | 'inline',
  filename: string,
  asciiFallback: string,
): string {
  const safeFallback =
    asciiFallback
      .replace(/[\r\n"\\]/g, '_')
      .replace(/[^\x20-\x7e]/g, '_')
      .trim() || 'download';
  const cleaned = filename
    .replace(/[\r\n\u0000/\\:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  const finalName = cleaned || safeFallback;
  const encoded = encodeURIComponent(finalName).replace(
    /[!'()*]/g,
    (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase(),
  );
  return `${disposition}; filename="${safeFallback}"; filename*=UTF-8''${encoded}`;
}
export function contentDispositionAttachment(filename: string, asciiFallback: string): string {
  return contentDisposition('attachment', filename, asciiFallback);
}
export function stripEmbedding<T extends { embedding?: number[] | null; embeddingSpace?: string }>(
  row: T,
): Omit<T, 'embedding'> & { hasEmbedding: boolean } {
  const { embedding: emb, ...rest } = row;
  return {
    ...rest,
    hasEmbedding: Boolean((Array.isArray(emb) && emb.length > 0) || row.embeddingSpace),
  };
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
export const DEFAULT_JSON_BODY_LIMIT = 2_097_152;
export const IMAGE_JSON_BODY_LIMIT = 24_000_000;
export const LEGACY_UPLOAD_JSON_BODY_LIMIT = 46_000_000;

export function createApp(opts: ApiOptions) {
  return Fastify({
    logger: opts.logger ?? false,
    trustProxy: opts.trustProxy ? parseTrustProxy(opts.trustProxy.join(',')) : false,
    bodyLimit: DEFAULT_JSON_BODY_LIMIT,
    requestTimeout: 180_000,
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
  checkAiLimit: (uid: string) => void;
  limitAi: (uid: string) => void;
  checkUploadLimit: (uid: string) => void;
  limitUpload: (uid: string) => void;
  recordAiUsage: (ownerId: string, meta: z.output<typeof aiMeta>) => void;
  enqueue: (job: Job) => Promise<void>;
  invalidateUndoForResults?: (resultIds: readonly string[], ownerIds?: readonly string[]) => Promise<void>;
}
