import {
  ApiError,
  WECHAT_DOWNLOAD_GUIDE,
  downloadEndpoint,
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
  mistakeIds?: string[];
  questionResultIds?: string[];
  questionIds?: string[];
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
    options?: { showAnswers?: boolean },
  ): Promise<void> => {
    const qs = new URLSearchParams({ format });
    if (options?.showAnswers === false) {
      qs.set('showAnswers', 'false');
    }
    return downloadEndpoint(
      `/papers/${encodeURIComponent(paperId)}/export?${qs.toString()}`,
      buildPaperFallbackName(paperId, format, title),
    );
  },

  downloadWorksheetExport: async (
    payload: WorksheetExportPayload,
    options?: { signal?: AbortSignal },
  ): Promise<void> => {
    if (isWeChatBrowser()) {
      throw new ApiError(0, WECHAT_DOWNLOAD_GUIDE);
    }
    const epoch = getSessionEpoch();
    const { signal, cleanup } = combineSignals(options?.signal);
    let response: Response;
    try {
      response = await fetch('/api/exports/worksheet', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      });
    } catch (err) {
      cleanup();
      if (getSessionEpoch() !== epoch) {
        throw new StaleSessionError();
      }
      if ((err as { name?: string })?.name === 'AbortError') {
        throw err;
      }
      throw new ApiError(0, '导出失败，请检查网络连接');
    } finally {
      cleanup();
    }

    if (getSessionEpoch() !== epoch) {
      throw new StaleSessionError();
    }

    if (!response.ok) {
      let message = `导出失败（HTTP ${response.status}）`;
      try {
        const json = (await response.json()) as { error?: string };
        if (json?.error) message = json.error;
      } catch {
        // ignore non-JSON body
      }
      throw new ApiError(response.status, message);
    }

    const blob = await response.blob();
    if (getSessionEpoch() !== epoch) {
      throw new StaleSessionError();
    }
    const fallbackName = buildWorksheetFallbackName(payload.title, payload.format);
    const filename = parseContentDispositionFilename(
      response.headers.get('content-disposition'),
      fallbackName,
    );
    triggerBlobDownload(blob, filename);
  },
};
