import { randomUUID } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Events } from '@hongbi/worker';
import type { StorageAdapter } from '@hongbi/grading-core';
import { uploadFile, z } from '@hongbi/schema';
import type { ProgressEvent, Submission } from '@hongbi/schema';
import { bad } from './context.js';
export function decodeValidatedUploads(files: z.infer<typeof uploadFile>[]) {
  let total = 0;
  return files.map((f) => {
    const data = Buffer.from(f.data, 'base64');
    total += data.length;
    if (data.length > 20 * 1024 * 1024 || files.length > 40 || total > 32 * 1024 * 1024)
      bad('上传超出单文件或整卷大小上限');
    const signature = data.toString('latin1', 0, 16);
    const valid = {
      'application/pdf': data.subarray(0, 5).equals(Buffer.from('%PDF-')),
      'image/png': data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
      'image/jpeg': data[0] === 255 && data[1] === 216 && data[2] === 255,
      'image/webp': signature.startsWith('RIFF') && signature.slice(8, 12) === 'WEBP',
      'image/heic':
        signature.slice(4, 8) === 'ftyp' &&
        ['heic', 'heix', 'hevc', 'hevx', 'mif1'].includes(signature.slice(8, 12)),
    };
    if (!valid[f.mime]) bad('文件内容与 MIME 不匹配');
    return { data, mime: f.mime, name: f.name };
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
export async function streamEvents(
  req: FastifyRequest,
  reply: FastifyReply,
  events: Events,
  key: string,
  authorize: () => Promise<unknown>,
  snapshot: () => Promise<unknown>,
) {
  const res = reply.raw;
  let closed = false,
    ready = false,
    chain = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsub: (() => void) | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    unsub?.();
  };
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
  unsub = await events.subscribe(key, (e) => {
    if (ready) verifyAndSend('progress', e);
    else if (pending.length < 200) pending.push(e);
  });
  res.once('close', close);
  try {
    const state = await snapshot();
    await authorize();
    if (req.raw.destroyed || res.destroyed) {
      close();
      return;
    }
    reply.hijack();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-store',
      'X-Accel-Buffering': 'no',
    });
    send('snapshot', state);
    ready = true;
    for (const e of pending) verifyAndSend('progress', e);
    // 心跳仅保活连接，不每 15 秒重复查询数据库；实际事件发送与定期（5 分钟）再复查鉴权
    let lastAuthAt = Date.now();
    timer = setInterval(() => {
      if (Date.now() - lastAuthAt >= 300_000) {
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
