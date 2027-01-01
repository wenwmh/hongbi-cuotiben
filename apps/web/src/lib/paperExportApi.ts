import {
  ApiError,
  WECHAT_DOWNLOAD_GUIDE,
  isWeChatBrowser,
  parseContentDispositionFilename,
  requestJson,
  triggerBlobDownload,
} from './api';
import {
  StaleSessionError,
  getSessionAbortSignal,
  getSessionEpoch,
} from './sessionChanges';

export type PaperExportFormat = 'tex' | 'md' | 'json' | 'tex_zip' | 'md_zip';
export type WorksheetExportFormat = 'tex_zip' | 'md_zip' | 'tex' | 'md';

export interface PaperExportPreflightIssue {
  paperQuestionId: string;
  questionId: string | null;
  no: string;
  orderIndex: number;
  reason: string;
  target: 'stem' | 'option' | 'part' | 'part_option';
  optionKey?: string;
  partId?: string;
  partNo?: string;
}

export interface PaperExportPreflightResponse {
  paperId: string;
  title: string;
  questionCount: number;
  hasRasterFigures: boolean;
  hasAnyFigures: boolean;
  rasterFigureCount: number;
  vectorFigureCount: number;
  recommendedTexFormat: 'tex_zip' | 'tex';
  recommendedMdFormat: 'md_zip' | 'md';
  missingCount: number;
  issues: PaperExportPreflightIssue[];
}

export interface WorksheetExportPayload {
  title: string;
  format: WorksheetExportFormat;
  includeAnswers: boolean;
  includeStudentWrong?: boolean;
  mistakeIds?: string[];
  questionResultIds?: string[];
  questionIds?: string[];
}

let paperExportUnauthorizedHandler: (() => void) | null = null;

export function setPaperExportUnauthorizedHandler(fn: (() => void) | null): void {
  paperExportUnauthorizedHandler = fn;
}

function buildPaperFallbackName(paperId: string, format: PaperExportFormat, title?: string): string {
  const base = title?.trim() || paperId;
  if (format === 'tex_zip') return `${base}-latex.zip`;
  if (format === 'md_zip') return `${base}-markdown.zip`;
  return `${base}.${format}`;
}

function buildWorksheetFallbackName(title: string, format: WorksheetExportFormat): string {
  const base = title.trim() || '错题巩固练习卷';
  if (format === 'tex_zip') return `${base}-latex.zip`;
  if (format === 'md_zip') return `${base}-markdown.zip`;
  return `${base}.${format}`;
}

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('已取消导出', 'AbortError');
  }
  const err = new Error('已取消导出');
  err.name = 'AbortError';
  return err;
}

function combineSignals(callerSignal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const sessionSignal = getSessionAbortSignal();
  if (!callerSignal) {
    return { signal: sessionSignal, cleanup: () => {} };
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (callerSignal.aborted || sessionSignal.aborted) {
    controller.abort();
    return { signal: controller.signal, cleanup: () => {} };
  }
  callerSignal.addEventListener('abort', abort, { once: true });
  sessionSignal.addEventListener('abort', abort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      callerSignal.removeEventListener('abort', abort);
      sessionSignal.removeEventListener('abort', abort);
    },
  };
}

/**
 * 统一的会话隔离、取消安全二进制流下载器：
 * - 将 fetch、错误响应 JSON 解析及 blob 流读取全部包裹在 try/catch/finally 内，结束前不提前释放 abort 监听；
 * - 切号/退登（sessionEpoch 变更）立刻抛出 StaleSessionError；
 * - 任意阶段 callerSignal 中止立刻抛出 AbortError 且绝不落盘；
 * - HTTP 401 同步触发与全局一致的未授权回调。
 */
async function downloadBinaryEndpoint(
  path: string,
  init: RequestInit,
  fallbackName: string,
  callerSignal?: AbortSignal,
): Promise<void> {
  if (isWeChatBrowser()) {
    throw new ApiError(0, WECHAT_DOWNLOAD_GUIDE);
  }
  const epoch = getSessionEpoch();
  if (callerSignal?.aborted) {
    throw createAbortError();
  }
  const { signal, cleanup } = combineSignals(callerSignal);
  try {
    const response = await fetch('/api' + path, {
      ...init,
      credentials: 'include',
      signal,
    });

    if (getSessionEpoch() !== epoch) {
      throw new StaleSessionError();
    }
    if (callerSignal?.aborted) {
      throw createAbortError();
    }

    if (!response.ok) {
      let message = `导出失败（HTTP ${response.status}）`;
      try {
        const json = (await response.json()) as { error?: string };
        if (json?.error) message = json.error;
      } catch {
        // ignore non-JSON body
      }
      if (getSessionEpoch() !== epoch) {
        throw new StaleSessionError();
      }
      if (callerSignal?.aborted) {
        throw createAbortError();
      }
      if (response.status === 401) {
        paperExportUnauthorizedHandler?.();
      }
      throw new ApiError(response.status, message);
    }

    const blob = await response.blob();
    if (getSessionEpoch() !== epoch) {
      throw new StaleSessionError();
    }
    if (callerSignal?.aborted) {
      throw createAbortError();
    }

    const filename = parseContentDispositionFilename(
      response.headers.get('content-disposition'),
      fallbackName,
    );
    triggerBlobDownload(blob, filename);
  } catch (err) {
    if (getSessionEpoch() !== epoch || err instanceof StaleSessionError) {
      throw new StaleSessionError();
    }
    if (callerSignal?.aborted || (err as { name?: string })?.name === 'AbortError') {
      throw err instanceof Error && err.name === 'AbortError' ? err : createAbortError();
    }
    if (err instanceof ApiError) {
      throw err;
    }
    throw new ApiError(0, '导出失败，请检查网络连接');
  } finally {
    cleanup();
  }
}

export const paperExportApi = {
  preflightPaperExport: (
    paperId: string,
    options?: { signal?: AbortSignal },
  ): Promise<PaperExportPreflightResponse> =>
    requestJson<PaperExportPreflightResponse>(
      `/papers/${encodeURIComponent(paperId)}/export-preflight`,
      { signal: options?.signal },
    ),

  downloadPaperExport: (
    paperId: string,
    format: PaperExportFormat,
    title?: string,
    options?: { showAnswers?: boolean; signal?: AbortSignal },
  ): Promise<void> => {
    const qs = new URLSearchParams({ format });
    if (options?.showAnswers === false) {
      qs.set('showAnswers', 'false');
    }
    return downloadBinaryEndpoint(
      `/papers/${encodeURIComponent(paperId)}/export?${qs.toString()}`,
      { method: 'GET' },
      buildPaperFallbackName(paperId, format, title),
      options?.signal,
    );
  },

  downloadWorksheetExport: (
    payload: WorksheetExportPayload,
    options?: { signal?: AbortSignal },
  ): Promise<void> =>
    downloadBinaryEndpoint(
      '/exports/worksheet',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      buildWorksheetFallbackName(payload.title, payload.format),
      options?.signal,
    ),
};
