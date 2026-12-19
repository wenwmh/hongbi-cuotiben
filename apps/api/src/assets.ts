import { randomUUID } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Events } from '@hongbi/worker';
import { LoginLimiter } from '@hongbi/grading-core';
import type { StorageAdapter } from '@hongbi/grading-core';
import { detectCornersInput, scanImageInput, uploadFile, z } from '@hongbi/schema';
import type { ProgressEvent, Submission } from '@hongbi/schema';
import type { Context } from './context.js';
import { bad, HttpError, IMAGE_JSON_BODY_LIMIT, prefix } from './context.js';

export type AllowedUploadMime = z.infer<typeof uploadFile>['mime'];

const PDF_MAGIC = Buffer.from('%PDF-');
const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex');
export const PDF_HEADER_SCAN_BYTES = 1024;
const HEIF_BRANDS = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'mif1',
  'msf1',
  'heis',
  'hevs',
  'heim',
  'hevm',
]);

function isHeif(data: Buffer): boolean {
  if (data.length < 12) return false;
  if (data.toString('latin1', 4, 8) !== 'ftyp') return false;
  if (HEIF_BRANDS.has(data.toString('latin1', 8, 12))) return true;
  const declaredBoxSize = data.readUInt32BE(0);
  const boxEnd =
    declaredBoxSize >= 16
      ? Math.min(data.length, declaredBoxSize, 256)
      : Math.min(data.length, 64);
  for (let offset = 16; offset + 4 <= boxEnd; offset += 4) {
    if (HEIF_BRANDS.has(data.toString('latin1', offset, offset + 4))) {
      return true;
    }
  }
  return false;
}

export function sniffAllowedUpload(data: Buffer): { mime: AllowedUploadMime; data: Buffer } | null {
  if (data.length >= 8 && data.subarray(0, 8).equals(PNG_MAGIC)) {
    return { mime: 'image/png', data };
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return { mime: 'image/jpeg', data };
  }
  if (
    data.length >= 12 &&
    data.toString('latin1', 0, 4) === 'RIFF' &&
    data.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return { mime: 'image/webp', data };
  }
  if (isHeif(data)) {
    return { mime: 'image/heic', data };
  }
  const pdfIdx = data.subarray(0, Math.min(data.length, PDF_HEADER_SCAN_BYTES)).indexOf(PDF_MAGIC);
  if (pdfIdx >= 0) {
    return {
      mime: 'application/pdf',
      data: pdfIdx === 0 ? data : data.subarray(pdfIdx),
    };
  }
  return null;
}

export function decodeValidatedUploads(files: z.infer<typeof uploadFile>[]) {
  let total = 0;
  return files.map((f) => {
    const raw = Buffer.from(f.data, 'base64');
    total += raw.length;
    if (raw.length > 20 * 1024 * 1024 || files.length > 40 || total > 32 * 1024 * 1024)
      bad('上传超出单文件或整卷大小上限');
    const detected = sniffAllowedUpload(raw);
    if (!detected) return bad('不支持的文件格式，仅支持 PDF / PNG / JPEG / WebP / HEIC');
    if ((f.mime === 'application/pdf') !== (detected.mime === 'application/pdf')) {
      return bad('文件内容与 MIME 不匹配');
    }
    return { data: detected.data, mime: detected.mime, name: f.name };
  });
}

export async function saveUploads(storage: StorageAdapter, files: z.infer<typeof uploadFile>[], dir: string) {
  const objects = decodeValidatedUploads(files).map((f) => ({
    data: f.data,
    meta: { key: dir + '/' + randomUUID(), mime: f.mime, name: f.name, bytes: f.data.length },
  }));
  const saved: Submission['sourceFiles'] = [];
  try {
    for (const obj of objects) {
      await storage.put(obj.meta.key, obj.data);
      saved.push(obj.meta);
    }
    return saved;
  } catch (e) {
    await removeFiles(storage, saved);
    throw e;
  }
}
export const removeFiles = (storage: StorageAdapter, files: readonly { key: string }[]) =>
  Promise.allSettled(files.map((f) => storage.delete(f.key)));

const SCAN_IMAGE_MAX_BYTES = 15_000_000;

function decodeScanBitmap(base64Data: string): Buffer {
  const raw = Buffer.from(base64Data, 'base64');
  if (raw.length === 0 || raw.length > SCAN_IMAGE_MAX_BYTES) {
    bad('扫描图片为空或超过 15 MB 大小上限');
  }
  const detected = sniffAllowedUpload(raw);
  if (!detected || detected.mime === 'application/pdf') {
    return bad('扫描仅支持 JPG / PNG / WebP / HEIC 图片格式');
  }
  return detected.data;
}

export function assetRoutes(ctx: Context) {
  const { app, auth: requireActor, workflow } = ctx;
  const scanLimiter = new LoginLimiter(60, 60_000);
  const limitScan = (uid: string) => {
    if (!scanLimiter.take(uid)) {
      throw new HttpError(429, '图片扫描请求过于频繁，请稍后重试');
    }
  };

  app.post(
    prefix + '/assets/detect-corners',
    { bodyLimit: IMAGE_JSON_BODY_LIMIT, schema: { body: detectCornersInput } },
    async (req) => {
    const actor = await requireActor(req);
    limitScan(actor.id);
    const buf = decodeScanBitmap(req.body.data);
    try {
      return await workflow.deps.py.detectDocumentCorners(buf);
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 503) throw new HttpError(503, '图片扫描服务繁忙，请稍后重试');
      if (status === 422) bad('图片无法解析，请重新上传清晰图片');
      throw err;
    }
  });

  app.post(
    prefix + '/assets/scan-image',
    { bodyLimit: IMAGE_JSON_BODY_LIMIT, schema: { body: scanImageInput } },
    async (req) => {
    const actor = await requireActor(req);
    limitScan(actor.id);
    const buf = decodeScanBitmap(req.body.data);
    if (req.body.mode === 'perspective_scan' && !req.body.corners) {
      bad('透视拉平模式需要提供 4 个角点坐标');
    }
    try {
      return await workflow.deps.py.scanDocumentImage(buf, {
        mode: req.body.mode,
        corners: req.body.corners ?? null,
        rotationDeg: req.body.rotationDeg,
        deskew: req.body.deskew,
      });
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 503) throw new HttpError(503, '图片扫描服务繁忙，请稍后重试');
      if (status === 422) bad('四角选区无效或图片无法扫描，请调整后重试');
      throw err;
    }
  });
}

const SSE_REAUTH_INTERVAL_MS = 60_000;
const activeSseClosers = new Set<() => void>();
let sseShutdownHooksInstalled = false;

export function closeAllSseStreams(): void {
  for (const closer of [...activeSseClosers]) {
    try {
      closer();
    } catch {
      // Best-effort cleanup during graceful shutdown
    }
  }
}

function ensureSseShutdownHooks(): void {
  if (sseShutdownHooksInstalled) return;
  sseShutdownHooksInstalled = true;
  const onSignal = () => {
    closeAllSseStreams();
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
}

export async function streamEvents(
  req: FastifyRequest,
  reply: FastifyReply,
  events: Events,
  key: string,
  authorize: () => Promise<unknown>,
  snapshot: () => Promise<unknown>,
) {
  ensureSseShutdownHooks();
  const res = reply.raw;
  let closed = false,
    ready = false,
    hijacked = false,
    chain = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsub: (() => void) | undefined;
  const shutdown = () => {
    close();
    if (hijacked && !res.writableEnded && !res.destroyed) {
      res.end();
    }
  };
  const close = () => {
    if (closed) return;
    closed = true;
    activeSseClosers.delete(shutdown);
    clearInterval(timer);
    unsub?.();
  };
  activeSseClosers.add(shutdown);
  const pending: ProgressEvent[] = [];
  const send = (event: string, v: unknown) => {
    if (closed || res.writableEnded) return;
    if (res.writableLength > 256_000) {
      close();
      res.end();
      return;
    }
    res.write(`event: ${event}\ndata: ${JSON.stringify(v)}\n\n`);
  };
  const verifyAndSend = (event: string, v: unknown) => {
    chain = chain
      .then(async () => {
        if (!closed) {
          await authorize();
          send(event, v);
        }
      })
      .catch(() => {
        close();
        res.end();
      });
  };
  try {
    unsub = await events.subscribe(key, (e) => {
      if (ready) verifyAndSend('progress', e);
      else if (pending.length < 200) pending.push(e);
    });
    res.once('close', close);
    const state = await snapshot();
    await authorize();
    if (closed || req.raw.destroyed || res.destroyed) {
      close();
      return;
    }
    reply.hijack();
    hijacked = true;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-store',
      'X-Accel-Buffering': 'no',
    });
    send('snapshot', state);
    ready = true;
    for (const e of pending) verifyAndSend('progress', e);
    // 心跳仅保活连接，不每 15 秒重复查询数据库；实际事件发送与定期（60 秒）再复查鉴权
    let lastAuthAt = Date.now();
    timer = setInterval(() => {
      if (Date.now() - lastAuthAt >= SSE_REAUTH_INTERVAL_MS) {
        lastAuthAt = Date.now();
        verifyAndSend('heartbeat', {});
      } else {
        send('heartbeat', {});
      }
    }, 15000);
    timer.unref();
  } catch (e) {
    close();
    throw e;
  }
}
