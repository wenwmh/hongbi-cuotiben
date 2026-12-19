import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyRequest } from 'fastify';
import { writeTempFileToStorage } from '@hongbi/grading-core';
import type { StorageAdapter } from '@hongbi/grading-core';
import type { Submission } from '@hongbi/schema';
import { z } from '@hongbi/schema';
import { PDF_HEADER_SCAN_BYTES, removeFiles, sniffAllowedUpload } from './assets.js';
import type { AllowedUploadMime } from './assets.js';
import { HttpError, bad } from './context.js';

export const MAX_PDF_SINGLE_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_IMAGE_SINGLE_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_TOTAL_UPLOAD_BYTES = 64 * 1024 * 1024;
export const MAX_UPLOAD_FILES = 40;
const MAX_METADATA_FIELD_BYTES = 2 * 1024 * 1024;

export const MULTIPART_PLUGIN_OPTIONS = {
  limits: {
    fieldNameSize: 100,
    fieldSize: MAX_METADATA_FIELD_BYTES,
    fields: 64,
    fileSize: MAX_PDF_SINGLE_FILE_BYTES + PDF_HEADER_SCAN_BYTES + 1024,
    files: MAX_UPLOAD_FILES + 5,
    headerPairs: 200,
  },
} as const;

const MIME_DEFAULT_EXT: Record<AllowedUploadMime, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
};

class UploadConcurrencyLimiter {
  private active = 0;
  private readonly waiters: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(
    private readonly maxConcurrent: number,
    private readonly maxQueued: number,
    private readonly waitTimeoutMs: number,
  ) {}

  async acquire(): Promise<() => void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return this.createReleaser();
    }
    if (this.waiters.length >= this.maxQueued) {
      throw new HttpError(503, '当前上传任务较多，请稍后重试');
    }
    await new Promise<void>((resolve, reject) => {
      const entry = {
        resolve: () => {
          clearTimeout(entry.timer);
          resolve();
        },
        reject: (err: Error) => {
          clearTimeout(entry.timer);
          reject(err);
        },
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(entry);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new HttpError(503, '当前上传队列繁忙，请稍后重试'));
        }, this.waitTimeoutMs),
      };
      entry.timer.unref();
      this.waiters.push(entry);
    });
    this.active += 1;
    return this.createReleaser();
  }

  private createReleaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      const next = this.waiters.shift();
      if (next) next.resolve();
    };
  }
}

const uploadConcurrency = new UploadConcurrencyLimiter(6, 18, 15_000);

export interface StagedUploadFile {
  field: string;
  tempPath: string;
  mime: AllowedUploadMime;
  name: string;
  bytes: number;
  sha256: string;
}

export interface FileFieldRule {
  min?: number;
  max?: number;
}

export interface ParseMultipartOptions<TMeta> {
  metaSchema: z.ZodType<TMeta>;
  fileFields: Record<string, FileFieldRule>;
  maxTotalFiles?: number;
  maxTotalBytes?: number;
  parseFlatFields?: (fields: Record<string, string>) => Record<string, unknown>;
}

export interface StagedMultipartResult<TMeta> {
  meta: TMeta;
  filesByField: Record<string, StagedUploadFile[]>;
  allFiles: StagedUploadFile[];
  totalBytes: number;
  cleanup: () => Promise<void>;
}

function sanitizeMultipartFilename(raw: string | undefined, mime: AllowedUploadMime, seq: number): string {
  const cleaned = (raw ?? '')
    .replace(/[\u0000-\u001f\u007f/\\]+/g, '_')
    .trim();
  const fallbackExt = MIME_DEFAULT_EXT[mime];
  if (!cleaned) return `file_${seq}.${fallbackExt}`;
  if (cleaned.length <= 200) return cleaned;
  const dot = cleaned.lastIndexOf('.');
  const rawExt = dot > 0 ? cleaned.slice(dot) : '';
  const ext = rawExt.length >= 2 && rawExt.length <= 16 ? rawExt : `.${fallbackExt}`;
  return `${cleaned.slice(0, Math.max(1, 200 - ext.length))}${ext}`;
}

function isExplicitNonGenericMime(raw: string | undefined): string | null {
  const clean = (raw ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (!clean || clean === 'application/octet-stream' || clean === 'binary/octet-stream') {
    return null;
  }
  return clean;
}

function mapMultipartPluginError(err: unknown): never {
  if (err instanceof HttpError || err instanceof z.ZodError) throw err;
  const code = (err as { code?: string })?.code;
  const statusCode = (err as { statusCode?: number })?.statusCode;
  if (code === 'FST_REQ_FILE_TOO_LARGE' || statusCode === 413) {
    throw new HttpError(413, '上传文件超出大小限制（单个 PDF ≤ 50 MB，图片 ≤ 20 MB，单次总计 ≤ 64 MB）');
  }
  if (code === 'FST_FILES_LIMIT') {
    throw new HttpError(400, `单次上传文件数量超出上限（最多 ${MAX_UPLOAD_FILES} 个）`);
  }
  if (code === 'FST_FIELDS_LIMIT' || code === 'FST_PARTS_LIMIT' || code === 'FST_INVALID_MULTIPART_CONTENT_TYPE') {
    throw new HttpError(400, '上传表单格式无效');
  }
  throw err;
}

async function closeWriteStream(ws: ReturnType<typeof createWriteStream>): Promise<void> {
  if (ws.destroyed) return;
  await new Promise<void>((resolve, reject) => {
    ws.once('error', reject);
    ws.once('finish', () => resolve());
    ws.end();
  });
}

export async function parseMultipartUpload<TMeta>(
  req: FastifyRequest,
  options: ParseMultipartOptions<TMeta>,
): Promise<StagedMultipartResult<TMeta>> {
  const releaseSlot = await uploadConcurrency.acquire();
  const workDir = await mkdtemp(join(tmpdir(), 'hongbi-upload-'));
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    try {
      await rm(workDir, { recursive: true, force: true });
    } finally {
      releaseSlot();
    }
  };

  const maxTotalFiles = options.maxTotalFiles ?? MAX_UPLOAD_FILES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_TOTAL_UPLOAD_BYTES;
  const maxTotalMb = Math.round(maxTotalBytes / (1024 * 1024));
  const filesByField: Record<string, StagedUploadFile[]> = {};
  for (const key of Object.keys(options.fileFields)) {
    filesByField[key] = [];
  }
  const allFiles: StagedUploadFile[] = [];
  const rawFields: Record<string, string> = {};
  let totalBytes = 0;
  let totalFieldBytes = 0;
  let fileSeq = 0;

  try {
    for await (const part of req.parts()) {
      if (part.type === 'field') {
        const val = typeof part.value === 'string' ? part.value : String(part.value ?? '');
        totalFieldBytes += Buffer.byteLength(val, 'utf8');
        if (totalFieldBytes > MAX_METADATA_FIELD_BYTES) {
          throw new HttpError(413, '表单元数据超出大小限制');
        }
        rawFields[part.fieldname] = val;
        continue;
      }

      const rule = options.fileFields[part.fieldname];
      if (!rule) {
        part.file.resume();
        bad('包含不支持的上传文件字段');
      }
      const fieldLimit = rule.max ?? maxTotalFiles;
      if (filesByField[part.fieldname].length >= fieldLimit) {
        part.file.resume();
        bad(`单次上传最多包含 ${fieldLimit} 个文件`);
      }
      if (allFiles.length >= maxTotalFiles) {
        part.file.resume();
        bad(`单次上传最多包含 ${maxTotalFiles} 个文件`);
      }

      fileSeq += 1;
      const tempPath = join(workDir, `${fileSeq}-${randomUUID()}.bin`);
      const fileHash = createHash('sha256');
      const headerChunks: Buffer[] = [];
      let headerLen = 0;
      const state: {
        detectedMime: AllowedUploadMime | null;
        singleLimit: number;
        fileBytes: number;
        ws: ReturnType<typeof createWriteStream> | null;
      } = {
        detectedMime: null,
        singleLimit: MAX_IMAGE_SINGLE_FILE_BYTES,
        fileBytes: 0,
        ws: null,
      };

      const declaredMime = isExplicitNonGenericMime(part.mimetype);

      const commitHeader = async (): Promise<void> => {
        if (state.detectedMime !== null) return;
        const headerBuf = Buffer.concat(headerChunks, headerLen);
        headerChunks.length = 0;
        const detected = sniffAllowedUpload(headerBuf);
        if (!detected) {
          return bad('不支持的文件格式，仅支持 PDF / PNG / JPEG / WebP / HEIC');
        }
        if (declaredMime) {
          const declaredPdf = declaredMime === 'application/pdf' || declaredMime === 'application/x-pdf';
          if (declaredPdf !== (detected.mime === 'application/pdf')) {
            return bad('文件内容与 MIME 不匹配');
          }
        }
        state.detectedMime = detected.mime;
        state.singleLimit =
          detected.mime === 'application/pdf' ? MAX_PDF_SINGLE_FILE_BYTES : MAX_IMAGE_SINGLE_FILE_BYTES;
        if (detected.data.length > state.singleLimit) {
          throw new HttpError(
            413,
            detected.mime === 'application/pdf' ? '单个 PDF 文件不能超过 50 MB' : '单个图片文件不能超过 20 MB',
          );
        }
        if (totalBytes + detected.data.length > maxTotalBytes) {
          throw new HttpError(413, `单次上传文件总大小不能超过 ${maxTotalMb} MB`);
        }
        const stream = createWriteStream(tempPath, { flags: 'wx', mode: 0o600 });
        state.ws = stream;
        fileHash.update(detected.data);
        state.fileBytes += detected.data.length;
        totalBytes += detected.data.length;
        if (!stream.write(detected.data)) {
          await once(stream, 'drain');
        }
      };

      try {
        for await (const rawChunk of part.file) {
          const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
          if (chunk.length === 0) continue;
          if (state.detectedMime === null) {
            headerChunks.push(chunk);
            headerLen += chunk.length;
            if (headerLen >= PDF_HEADER_SCAN_BYTES) {
              await commitHeader();
            }
            continue;
          }
          if (state.fileBytes + chunk.length > state.singleLimit) {
            throw new HttpError(
              413,
              state.detectedMime === 'application/pdf' ? '单个 PDF 文件不能超过 50 MB' : '单个图片文件不能超过 20 MB',
            );
          }
          if (totalBytes + chunk.length > maxTotalBytes) {
            throw new HttpError(413, `单次上传文件总大小不能超过 ${maxTotalMb} MB`);
          }
          fileHash.update(chunk);
          state.fileBytes += chunk.length;
          totalBytes += chunk.length;
          if (!state.ws!.write(chunk)) {
            await once(state.ws!, 'drain');
          }
        }

        if (part.file.truncated) {
          throw new HttpError(
            413,
            state.detectedMime === 'application/pdf' || declaredMime === 'application/pdf'
              ? '单个 PDF 文件不能超过 50 MB'
              : '单个文件超出大小限制',
          );
        }

        if (state.detectedMime === null) {
          if (headerLen === 0) {
            return bad('上传的文件不能为空');
          }
          await commitHeader();
        }
        if (state.fileBytes === 0 || !state.detectedMime || !state.ws) {
          return bad('上传的文件不能为空');
        }
        await closeWriteStream(state.ws);
      } catch (streamErr) {
        if (state.ws && !state.ws.destroyed) state.ws.destroy();
        part.file.resume();
        throw streamErr;
      }

      const finalMime = state.detectedMime;
      const staged: StagedUploadFile = {
        field: part.fieldname,
        tempPath,
        mime: finalMime,
        name: sanitizeMultipartFilename(part.filename, finalMime, fileSeq),
        bytes: state.fileBytes,
        sha256: fileHash.digest('hex'),
      };
      filesByField[part.fieldname].push(staged);
      allFiles.push(staged);
    }

    for (const [field, rule] of Object.entries(options.fileFields)) {
      if (rule.min && filesByField[field].length < rule.min) {
        bad(`请至少上传 ${rule.min} 个有效文件`);
      }
    }

    let rawMeta: unknown;
    if ('metadata' in rawFields) {
      try {
        rawMeta = JSON.parse(rawFields.metadata);
      } catch {
        bad('表单元数据 JSON 格式无效');
      }
      if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) {
        bad('表单元数据必须是对象');
      }
    } else if (Object.keys(rawFields).length > 0) {
      rawMeta = options.parseFlatFields ? options.parseFlatFields(rawFields) : rawFields;
    } else {
      rawMeta = {};
    }

    const meta = options.metaSchema.parse(rawMeta);
    return { meta, filesByField, allFiles, totalBytes, cleanup };
  } catch (err) {
    await cleanup();
    mapMultipartPluginError(err);
  }
}

export async function persistStagedUploads(
  storage: StorageAdapter,
  files: readonly StagedUploadFile[],
  dir: string,
): Promise<Submission['sourceFiles']> {
  const saved: Submission['sourceFiles'] = [];
  try {
    for (const f of files) {
      const key = `${dir}/${randomUUID()}`;
      await writeTempFileToStorage(storage, key, f.tempPath, f.bytes);
      saved.push({
        key,
        mime: f.mime,
        name: f.name,
        bytes: f.bytes,
      });
    }
    return saved;
  } catch (err) {
    await removeFiles(storage, saved);
    throw err;
  }
}

export function stagedFilesFingerprint(files: readonly StagedUploadFile[]) {
  return files.map((f) => ({
    name: f.name,
    mime: f.mime,
    bytes: f.bytes,
    sha256: f.sha256,
  }));
}
