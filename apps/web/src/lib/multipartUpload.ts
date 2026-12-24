import {
  compressImageFileToBinary,
  formatLimitMb,
  getSingleFileLimitBytes,
  MAX_SUBMISSION_BYTES,
  MAX_SUBMISSION_FILES,
  resolveAllowedMimeAsync,
  sanitizeUploadFilename,
  SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES,
} from './files';
import type { AllowedMime } from './files';
import { ApiError, notifyUnauthorized } from './api';
import { getSessionAbortSignal, getSessionEpoch, StaleSessionError } from './sessionChanges';

export interface PreparedMultipartFile {
  file: File;
  mime: AllowedMime;
  name: string;
  bytes: number;
}

export interface LegacyBase64UploadFile {
  mime: AllowedMime;
  name: string;
  data: string;
}

export type MultipartUploadItem = PreparedMultipartFile | LegacyBase64UploadFile;

export interface PrepareMultipartOptions {
  onProgress?: (processed: number, total: number) => void;
  maxTotalBytes?: number;
  maxFiles?: number;
  signal?: AbortSignal;
}

export interface MultipartUploadOptions {
  onProgress?: (percent: number, loaded: number, total: number) => void;
  onUploadProgress?: (percent: number) => void;
  signal?: AbortSignal;
  skipUnauthorizedRedirect?: boolean;
  ignoreSessionEpoch?: boolean;
}

export function isPreparedMultipartFile(item: MultipartUploadItem): item is PreparedMultipartFile {
  return 'file' in item && item.file instanceof Blob;
}

function legacyBase64ToBlob(item: LegacyBase64UploadFile): Blob {
  const binary = atob(item.data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: item.mime });
}

/**
 * 预处理多文件二进制上传清单（零 Base64 膨胀）：
 * - JPEG / PNG / WebP：按需 Canvas 压缩并直接输出 Blob/File（无 FileReader.readAsDataURL）；
 * - PDF / HEIC：直接保留原始 File 对象进入 FormData；
 * - 严格动态校验单文件上限（PDF ≤ 50 MB，非 PDF ≤ 20 MB）与单次总计上限（默认 64 MB）。
 */
export async function prepareMultipartFiles(
  files: File[],
  options?: PrepareMultipartOptions,
): Promise<PreparedMultipartFile[]> {
  const maxFiles = options?.maxFiles ?? MAX_SUBMISSION_FILES;
  const maxTotalBytes = options?.maxTotalBytes ?? MAX_SUBMISSION_BYTES;
  if (!files.length) throw new Error('请至少选择一个文件');
  if (files.length > maxFiles) {
    throw new Error(`单次上传最多包含 ${maxFiles} 个文件`);
  }

  const signal = options?.signal;
  const assertNotAborted = () => {
    if (signal?.aborted) {
      throw new ApiError(0, '上传已取消');
    }
  };

  assertNotAborted();
  const out: PreparedMultipartFile[] = [];
  let totalBytes = 0;

  for (let i = 0; i < files.length; i++) {
    assertNotAborted();
    const file = files[i];
    const displayName = file.name || `文件 ${i + 1}`;
    const mime = await resolveAllowedMimeAsync(file);
    assertNotAborted();
    if (!mime) {
      throw new Error(`不支持的文件格式「${displayName}」，仅支持 PDF、JPG、PNG、WebP、HEIC`);
    }
    if (file.size === 0) {
      throw new Error(`文件「${displayName}」为空`);
    }

    const isCompressibleImage = mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp';
    const singleLimit = getSingleFileLimitBytes(mime);
    const rawLimit = isCompressibleImage ? SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES : singleLimit;
    if (file.size > rawLimit) {
      throw new Error(`文件「${displayName}」超过 ${formatLimitMb(rawLimit)} MB 单文件限制`);
    }

    const sanitizedName = sanitizeUploadFilename(file.name, mime, i + 1);
    let prepared: PreparedMultipartFile;

    if (isCompressibleImage) {
      prepared = await compressImageFileToBinary(file, mime, sanitizedName);
      assertNotAborted();
    } else {
      prepared = {
        file,
        mime,
        name: sanitizedName,
        bytes: file.size,
      };
    }

    const finalSingleLimit = getSingleFileLimitBytes(prepared.mime);
    if (prepared.bytes > finalSingleLimit) {
      throw new Error(`文件「${displayName}」超过 ${formatLimitMb(finalSingleLimit)} MB 单文件限制`);
    }
    totalBytes += prepared.bytes;
    if (totalBytes > maxTotalBytes) {
      throw new Error(
        `所选文件总大小超过 ${formatLimitMb(maxTotalBytes)} MB 限制，请压缩或拆分后上传`,
      );
    }

    out.push(prepared);
    if (!signal?.aborted) {
      options?.onProgress?.(i + 1, files.length);
    }
  }

  return out;
}

export function buildMultipartFormData(
  metadata: Record<string, unknown>,
  fileGroups: Record<string, readonly MultipartUploadItem[] | undefined>,
): FormData {
  const form = new FormData();
  form.append('metadata', JSON.stringify(metadata));
  for (const [field, items] of Object.entries(fileGroups)) {
    if (!items || items.length === 0) continue;
    for (const item of items) {
      if (isPreparedMultipartFile(item)) {
        form.append(field, item.file, item.name);
      } else {
        form.append(field, legacyBase64ToBlob(item), item.name);
      }
    }
  }
  return form;
}

export function resolveUploadErrorMessage(status: number, payload: unknown): string {
  if (payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string') {
    return payload.error;
  }
  if (status === 413) {
    return '上传文件超出大小限制（单个 PDF ≤ 50 MB，图片 ≤ 20 MB，单次总计 ≤ 64 MB）';
  }
  if (status === 408) {
    return '上传超时，请检查网络后重试';
  }
  if (status === 401) {
    return '登录已失效，请重新登录';
  }
  if (status === 403) {
    return '没有权限执行该操作';
  }
  if (status === 429) {
    return '上传过于频繁，请稍后重试';
  }
  if (status === 503) {
    return '当前上传任务较多，请稍后重试';
  }
  if (status === 504) {
    return '服务器处理超时，请稍后重试';
  }
  return `请求失败（HTTP ${status}）`;
}

export function uploadMultipartJson<T>(
  path: string,
  formData: FormData,
  options: MultipartUploadOptions = {},
): Promise<T> {
  const {
    onProgress,
    onUploadProgress,
    signal,
    skipUnauthorizedRedirect = false,
    ignoreSessionEpoch = false,
  } = options;

  const emitProgress = (percent: number, loaded: number, total: number) => {
    onProgress?.(percent, loaded, total);
    onUploadProgress?.(percent);
  };

  if (typeof XMLHttpRequest === 'undefined') {
    return uploadMultipartFetchFallback<T>(path, formData, {
      onProgress: emitProgress,
      signal,
      skipUnauthorizedRedirect,
      ignoreSessionEpoch,
    });
  }

  const startedEpoch = getSessionEpoch();
  const sessionSignal = ignoreSessionEpoch ? undefined : getSessionAbortSignal();

  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      sessionSignal?.removeEventListener('abort', onAbort);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      xhr.abort();
      if (!ignoreSessionEpoch && getSessionEpoch() !== startedEpoch) {
        fail(new StaleSessionError());
      } else {
        fail(new ApiError(0, '上传已取消'));
      }
    };

    if (signal?.aborted || sessionSignal?.aborted) {
      onAbort();
      return;
    }

    signal?.addEventListener('abort', onAbort, { once: true });
    sessionSignal?.addEventListener('abort', onAbort, { once: true });

    xhr.open('POST', '/api' + path, true);
    xhr.withCredentials = true;

    xhr.upload.onprogress = (ev) => {
      if (settled) return;
      if (ev.lengthComputable && ev.total > 0) {
        const pct = Math.min(100, Math.max(0, Math.round((ev.loaded / ev.total) * 100)));
        emitProgress(pct, ev.loaded, ev.total);
      }
    };

    xhr.onload = () => {
      if (settled) return;
      settled = true;
      cleanup();

      if (!ignoreSessionEpoch && getSessionEpoch() !== startedEpoch) {
        reject(new StaleSessionError());
        return;
      }

      if (xhr.status === 204) {
        emitProgress(100, 1, 1);
        resolve(undefined as T);
        return;
      }

      let payload: unknown = null;
      const ct = (xhr.getResponseHeader('content-type') || '').toLowerCase();
      if (ct.includes('application/json') && xhr.responseText) {
        try {
          payload = JSON.parse(xhr.responseText);
        } catch {
          payload = null;
        }
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        emitProgress(100, 1, 1);
        resolve(payload as T);
        return;
      }

      if (xhr.status === 401 && !skipUnauthorizedRedirect) {
        notifyUnauthorized();
      }
      reject(new ApiError(xhr.status, resolveUploadErrorMessage(xhr.status, payload), false, payload));
    };

    xhr.onerror = () => {
      if (!ignoreSessionEpoch && getSessionEpoch() !== startedEpoch) {
        fail(new StaleSessionError());
      } else {
        fail(new ApiError(0, '无法连接到服务器，请检查网络连接'));
      }
    };

    xhr.ontimeout = () => {
      if (!ignoreSessionEpoch && getSessionEpoch() !== startedEpoch) {
        fail(new StaleSessionError());
      } else {
        fail(new ApiError(408, '上传超时，请检查网络后重试'));
      }
    };

    xhr.onabort = () => {
      if (!ignoreSessionEpoch && getSessionEpoch() !== startedEpoch) {
        fail(new StaleSessionError());
      } else {
        fail(new ApiError(0, '上传已取消'));
      }
    };

    xhr.send(formData);
  });
}

async function uploadMultipartFetchFallback<T>(
  path: string,
  formData: FormData,
  options: {
    onProgress: (percent: number, loaded: number, total: number) => void;
    signal?: AbortSignal;
    skipUnauthorizedRedirect: boolean;
    ignoreSessionEpoch: boolean;
  },
): Promise<T> {
  const { signal, skipUnauthorizedRedirect, ignoreSessionEpoch, onProgress } = options;
  const startedEpoch = getSessionEpoch();
  const sessionSignal = ignoreSessionEpoch ? undefined : getSessionAbortSignal();
  let effectiveSignal: AbortSignal | undefined = signal ?? sessionSignal;
  let cleanupCombined: (() => void) | undefined;

  if (signal && sessionSignal && signal !== sessionSignal) {
    const combined = new AbortController();
    const abortCombined = () => combined.abort();
    if (signal.aborted || sessionSignal.aborted) {
      combined.abort();
    } else {
      signal.addEventListener('abort', abortCombined, { once: true });
      sessionSignal.addEventListener('abort', abortCombined, { once: true });
      cleanupCombined = () => {
        signal.removeEventListener('abort', abortCombined);
        sessionSignal.removeEventListener('abort', abortCombined);
      };
    }
    effectiveSignal = combined.signal;
  }

  let response: Response;
  try {
    response = await fetch('/api' + path, {
      method: 'POST',
      credentials: 'include',
      body: formData,
      ...(effectiveSignal ? { signal: effectiveSignal } : {}),
    });
  } catch (err) {
    if (!ignoreSessionEpoch && getSessionEpoch() !== startedEpoch) {
      throw new StaleSessionError();
    }
    if (signal?.aborted) {
      throw new ApiError(0, '上传已取消');
    }
    throw err instanceof ApiError ? err : new ApiError(0, '无法连接到服务器，请检查网络连接');
  } finally {
    cleanupCombined?.();
  }

  if (!ignoreSessionEpoch && getSessionEpoch() !== startedEpoch) {
    throw new StaleSessionError();
  }

  if (response.status === 204) {
    onProgress(100, 1, 1);
    return undefined as T;
  }

  let payload: unknown = null;
  const ct = (response.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('application/json')) {
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
  }

  if (!ignoreSessionEpoch && getSessionEpoch() !== startedEpoch) {
    throw new StaleSessionError();
  }

  if (!response.ok) {
    if (response.status === 401 && !skipUnauthorizedRedirect) {
      notifyUnauthorized();
    }
    throw new ApiError(response.status, resolveUploadErrorMessage(response.status, payload), false, payload);
  }

  onProgress(100, 1, 1);
  return payload as T;
}
