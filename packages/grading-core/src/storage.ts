import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { S3ClientConfig } from '@aws-sdk/client-s3';
import { mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const DEFAULT_STORAGE_MAX_BYTES = 80 * 1024 * 1024;

export interface StorageAdapter {
  put(key: string, data: Uint8Array): Promise<void>;
  putFile?(key: string, filePath: string, size?: number): Promise<void>;
  putStream?(key: string, stream: Readable, contentLength?: number): Promise<void>;
  get(key: string, maxBytes?: number, signal?: AbortSignal): Promise<Buffer>;
  delete(key: string): Promise<void>;
}

export async function writeTempFileToStorage(
  storage: StorageAdapter,
  key: string,
  filePath: string,
  size?: number,
): Promise<void> {
  if (typeof storage.putFile === 'function') {
    await storage.putFile(key, filePath, size);
    return;
  }
  if (typeof storage.putStream === 'function') {
    const contentLength = size ?? (await stat(filePath)).size;
    const rs = createReadStream(filePath);
    try {
      await storage.putStream(key, rs, contentLength);
    } finally {
      rs.destroy();
    }
    return;
  }
  await storage.put(key, await readFile(filePath));
}
function assetKey(key: string) {
  if (key.length > 480 || !key.split('/').every((s) => /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(s)))
    throw new Error('Invalid storage key');
  return key;
}
export class S3StorageAdapter implements StorageAdapter {
  private readonly client: S3Client;
  constructor(
    readonly bucket: string,
    config: S3ClientConfig,
    private readonly prefix?: string,
  ) {
    if (!bucket.trim()) throw new Error('Missing storage bucket');
    if (prefix) assetKey(prefix);
    this.client = new S3Client({ ...config, maxAttempts: config.maxAttempts ?? 2 });
  }
  private object(key: string) {
    return { Bucket: this.bucket, Key: assetKey(this.prefix ? this.prefix + '/' + key : key) };
  }
  async put(key: string, data: Uint8Array) {
    await this.client.send(new PutObjectCommand({ ...this.object(key), Body: data }), {
      abortSignal: AbortSignal.timeout(180000),
    });
  }
  async putStream(key: string, stream: Readable, contentLength?: number) {
    await this.client.send(
      new PutObjectCommand({
        ...this.object(key),
        Body: stream,
        ...(contentLength !== undefined ? { ContentLength: contentLength } : {}),
      }),
      {
        abortSignal: AbortSignal.timeout(180000),
      },
    );
  }
  private isRetryableS3Error(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as {
      name?: string;
      code?: string;
      $metadata?: { httpStatusCode?: number };
    };
    const status = e.$metadata?.httpStatusCode;
    if (status !== undefined && (status === 408 || status === 429 || status >= 500)) {
      return true;
    }
    const retryableCodes = new Set([
      'ECONNRESET',
      'ETIMEDOUT',
      'EPIPE',
      'ECONNREFUSED',
      'EAI_AGAIN',
      'NetworkingError',
      'TimeoutError',
      'RequestTimeout',
      'SlowDown',
      'ServiceUnavailable',
      'InternalError',
    ]);
    return Boolean((e.code && retryableCodes.has(e.code)) || (e.name && retryableCodes.has(e.name)));
  }
  async putFile(key: string, filePath: string, size?: number) {
    const contentLength = size ?? (await stat(filePath)).size;
    for (let attempt = 0; attempt < 2; attempt++) {
      const rs = createReadStream(filePath);
      try {
        await this.putStream(key, rs, contentLength);
        return;
      } catch (err) {
        if (attempt === 0 && this.isRetryableS3Error(err)) {
          continue;
        }
        throw err;
      } finally {
        rs.destroy();
      }
    }
  }
  async get(key: string, maxBytes = DEFAULT_STORAGE_MAX_BYTES, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(120000);
    const data = await this.client.send(new GetObjectCommand(this.object(key)), {
      abortSignal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    const stream = data.Body as (NodeJS.ReadableStream & { destroy(): void }) | undefined;
    if (!stream) throw new Error('Missing asset body');
    try {
      if ((data.ContentLength ?? 0) > maxBytes) throw new Error('Asset byte budget exceeded');
      let bytes = 0;
      const chunks: Buffer[] = [];
      for await (const item of stream) {
        signal?.throwIfAborted();
        const chunk = Buffer.isBuffer(item) ? item : Buffer.from(item);
        bytes += chunk.length;
        if (bytes > maxBytes) throw new Error('Asset byte budget exceeded');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, bytes);
    } finally {
      stream.destroy();
    }
  }
  async delete(key: string) {
    await this.client.send(new DeleteObjectCommand(this.object(key)), {
      abortSignal: AbortSignal.timeout(60000),
    });
  }
  close() {
    this.client.destroy();
  }
}
export function storageFromEnv(env: NodeJS.ProcessEnv = process.env) {
  if (!env.STORAGE_S3_BUCKET) return new LocalFsStorageAdapter(env.STORAGE_ROOT ?? 'data');
  return new S3StorageAdapter(
    env.STORAGE_S3_BUCKET,
    {
      region: env.AWS_REGION ?? 'us-east-1',
      endpoint: env.STORAGE_S3_ENDPOINT || undefined,
      forcePathStyle: env.STORAGE_S3_PATH_STYLE === 'true',
    },
    env.STORAGE_S3_PREFIX,
  );
}
export class LocalFsStorageAdapter implements StorageAdapter {
  constructor(private readonly directory: string) {}
  private async path(key: string, write = false) {
    assetKey(key);
    if (write) await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const root = await realpath(this.directory),
      file = resolve(root, key);
    let cursor = root;
    for (const part of key.split('/').slice(0, -1)) {
      cursor = resolve(cursor, part);
      if (write)
        await mkdir(cursor, { mode: 0o700 }).catch((e) => {
          if (e.code !== 'EEXIST') throw e;
        });
      if ((await realpath(cursor)) !== cursor || !cursor.startsWith(root + sep))
        throw new Error('Invalid asset directory');
    }
    return file;
  }
  async put(key: string, data: Uint8Array) {
    const file = await this.path(key, true),
      tmp = resolve(dirname(file), randomUUID() + '.tmp');
    try {
      await writeFile(tmp, data, { flag: 'wx', mode: 0o600 });
      await rename(tmp, file);
    } finally {
      await rm(tmp, { force: true });
    }
  }
  async putStream(key: string, stream: Readable) {
    const file = await this.path(key, true),
      tmp = resolve(dirname(file), randomUUID() + '.tmp');
    try {
      const ws = createWriteStream(tmp, { flags: 'wx', mode: 0o600 });
      await pipeline(stream, ws);
      await rename(tmp, file);
    } finally {
      await rm(tmp, { force: true });
    }
  }
  async putFile(key: string, filePath: string) {
    const rs = createReadStream(filePath);
    try {
      await this.putStream(key, rs);
    } finally {
      rs.destroy();
    }
  }
  async get(key: string, maxBytes = DEFAULT_STORAGE_MAX_BYTES, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const file = await this.path(key);
    if ((await realpath(file)) !== file) throw new Error('Invalid asset link');
    const handle = await open(file, 'r');
    try {
      const { size } = await handle.stat();
      if (size > maxBytes) throw new Error('Asset byte budget exceeded');
      const out = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(out, offset, Math.min(size - offset, 65536), offset);
        if (!bytesRead) throw new Error('Asset changed during read');
        offset += bytesRead;
      }
      return out;
    } finally {
      await handle.close();
    }
  }
  async delete(key: string) {
    try {
      await rm(await this.path(key), { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
}
