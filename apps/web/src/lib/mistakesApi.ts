import type {
  CorrectionAiReview,
  CorrectionCheckInput,
  CorrectionCheckResult,
  Mistake,
  MistakeImageSearchInput,
  MistakeImageSearchResult,
  MistakeMatchMeta,
  MistakeSource,
  StudentMistakeView,
} from '@hongbi/schema';
import { studentApi, type ListMyMistakesParams } from './studentApi';
import { ApiError, notifyUnauthorized } from './api';
import { resolveAllowedMime, resolveAllowedMimeAsync } from './files';
import { getSessionAbortSignal, getSessionEpoch, StaleSessionError } from './sessionChanges';

export type CorrectionImageMime = 'image/jpeg' | 'image/png' | 'image/webp';

export const MISTAKE_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

export function resolveCorrectionImageMime(file: Pick<File, 'name' | 'type'>): CorrectionImageMime | null {
  const mime = resolveAllowedMime(file);
  if (mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp') {
    return mime;
  }
  return null;
}

export async function resolveCorrectionImageMimeAsync(
  file: File,
): Promise<CorrectionImageMime | null> {
  const mime = await resolveAllowedMimeAsync(file);
  if (mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp') {
    return mime;
  }
  return null;
}

export type StudentMistakeRecord = Omit<StudentMistakeView, 'stemSource'> & {
  readonly stemSource?: 'assignment_snapshot' | 'current_mistake';
  attempts?: { questionResultId: string; questionVersion?: string; batchTitle?: string; topics?: string[] }[];
  topics?: string[];
};

function arrayOrEmpty<T>(value?: T[]): T[] {
  return Array.isArray(value) ? value : [];
}

export function normalizeStudentMistake(row: StudentMistakeRecord): StudentMistakeRecord {
  type Attempt = NonNullable<StudentMistakeRecord['attempts']>[number];
  return {
    ...row,
    corrections: arrayOrEmpty(row.corrections),
    attempts: arrayOrEmpty<Attempt>(row.attempts).map((a) => ({ ...a, topics: arrayOrEmpty(a.topics) })),
    topics: arrayOrEmpty(row.topics),
    optionsJson: arrayOrEmpty(row.optionsJson),
  };
}

export async function listStudentMistakes(params?: ListMyMistakesParams) {
  return ((await studentApi.listMyMistakes(params)) ?? []).map(normalizeStudentMistake);
}

export interface TeacherCorrectionPayload {
  answer?: string;
  note?: string;
  imageData?: string;
  imageMime?: CorrectionImageMime;
}

export interface StudentCorrectionCheckResult {
  review: CorrectionAiReview;
  mistake: StudentMistakeView;
}

export interface StudentMistakeImageSearchResult {
  extractedQuery: string;
  extractedSummary: string;
  items: StudentMistakeView[];
}

async function requestMistakesJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const { headers, signal, ...rest } = init;
  const startedEpoch = getSessionEpoch();
  const sessionSignal = getSessionAbortSignal();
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

  const mergedHeaders = new Headers(headers);
  if (rest.body !== undefined && !mergedHeaders.has('Content-Type')) {
    mergedHeaders.set('Content-Type', 'application/json');
  }

  let response: Response;
  try {
    response = await fetch('/api' + path, {
      credentials: 'include',
      headers: mergedHeaders,
      ...(effectiveSignal ? { signal: effectiveSignal } : {}),
      ...rest,
    });
  } catch (err) {
    if (getSessionEpoch() !== startedEpoch) {
      throw new StaleSessionError();
    }
    if (signal?.aborted) {
      throw err instanceof Error ? err : new ApiError(0, '请求已取消');
    }
    throw new ApiError(0, '无法连接到服务器，请检查网络连接');
  } finally {
    cleanupCombined?.();
  }

  if (getSessionEpoch() !== startedEpoch) {
    throw new StaleSessionError();
  }

  if (response.status === 204) return undefined as T;

  let payload: unknown = null;
  const ct = response.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
  }

  if (getSessionEpoch() !== startedEpoch) {
    throw new StaleSessionError();
  }

  if (!response.ok) {
    const message =
      (payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
        ? payload.error
        : null) || `请求失败（HTTP ${response.status}）`;
    if (response.status === 401) {
      notifyUnauthorized();
    }
    throw new ApiError(response.status, message, false, payload);
  }

  return payload as T;
}

function postMistakes<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  return requestMistakesJson<T>(path, { method: 'POST', body: JSON.stringify(body), signal });
}

export function addTeacherCorrectionWithImage(
  id: string,
  body: TeacherCorrectionPayload,
): Promise<Mistake['corrections'][number]> {
  return postMistakes(`/mistakes/${encodeURIComponent(id)}/corrections`, body);
}

export function teacherCorrectionImageUrl(mistakeId: string, index: number): string {
  return `/api/mistakes/${encodeURIComponent(mistakeId)}/corrections/${index}/image`;
}

export function checkMistakeCorrection(id: string, body: CorrectionCheckInput): Promise<CorrectionCheckResult> {
  return postMistakes(`/mistakes/${encodeURIComponent(id)}/corrections/check`, body);
}

export function searchMistakesByImage(body: MistakeImageSearchInput): Promise<MistakeImageSearchResult> {
  return postMistakes('/mistakes/search-by-image', body);
}

export function checkStudentMistakeCorrection(
  id: string,
  body: CorrectionCheckInput,
): Promise<StudentCorrectionCheckResult> {
  return postMistakes(`/student/mistakes/${encodeURIComponent(id)}/corrections/check`, body);
}

export function searchStudentMistakesByImage(
  body: MistakeImageSearchInput,
  options?: { signal?: AbortSignal },
): Promise<StudentMistakeImageSearchResult> {
  return postMistakes('/student/mistakes/search-by-image', body, options?.signal);
}

export const mistakesApi = {
  addTeacherCorrectionWithImage,
  teacherCorrectionImageUrl,
  checkMistakeCorrection,
  searchMistakesByImage,
  checkStudentMistakeCorrection,
  searchStudentMistakesByImage,
};

/** 去重错题来源展示：当批次标题与答卷标签一致时仅显示一份，避免重复拼接 */
export function formatDeduplicatedMistakeSource(source?: MistakeSource | null): string {
  if (!source) return '';
  const batch = (source.batchTitle ?? '').trim();
  const sub = (source.submissionLabel ?? '').trim();
  if (batch && sub && batch === sub) return batch;
  return [batch, sub].filter(Boolean).join(' · ');
}

export interface ReviewReminderInfo {
  due: boolean;
  days: number;
  label: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** 艾宾浩斯复习提醒：未掌握且距上次录入/订正 >= 3 天提示待复盘 */
export function getReviewReminder(
  mistake: {
    mastered: boolean;
    createdAt: string;
    corrections: Array<{ createdAt: string }>;
  },
  nowMs = Date.now(),
): ReviewReminderInfo | null {
  if (mistake.mastered) return null;
  let latestMs = Date.parse(mistake.createdAt);
  if (!Number.isFinite(latestMs)) return null;
  for (const c of arrayOrEmpty(mistake.corrections)) {
    const t = Date.parse(c.createdAt);
    if (Number.isFinite(t) && t > latestMs) latestMs = t;
  }
  const days = Math.floor((nowMs - latestMs) / DAY_MS);
  if (days < 3) return null;
  return {
    due: true,
    days,
    label: `待复盘 · ${days} 天未练`,
  };
}

export interface HighlightSegment {
  text: string;
  hit: boolean;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 安全切分命中关键词片段，用于 <mark> 轻量高亮（零 innerHTML） */
export function splitHighlightSegments(
  text: string,
  terms: readonly string[] | undefined,
): HighlightSegment[] {
  if (!text || !terms || terms.length === 0) {
    return [{ text, hit: false }];
  }
  const cleaned = [...new Set(terms.map((t) => t.trim()).filter((t) => t.length >= 1))]
    .sort((a, b) => b.length - a.length)
    .slice(0, 8);
  if (cleaned.length === 0) return [{ text, hit: false }];
  const pattern = new RegExp(`(${cleaned.map(escapeRegExp).join('|')})`, 'gi');
  const parts = text.split(pattern);
  const lowerSet = new Set(cleaned.map((t) => t.toLowerCase()));
  const out: HighlightSegment[] = [];
  for (const part of parts) {
    if (!part) continue;
    out.push({ text: part, hit: lowerSet.has(part.toLowerCase()) });
  }
  return out.length > 0 ? out : [{ text, hit: false }];
}

export function matchTierBadgeClass(tier: MistakeMatchMeta['tier']): string {
  switch (tier) {
    case 'exact':
      return 'border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand-ink)]';
    case 'high':
      return 'border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] text-[var(--verdict-correct)]';
    case 'medium':
      return 'border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] text-[var(--verdict-review)]';
    default:
      return 'border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--ink-secondary)]';
  }
}

export function reviewVerdictMeta(verdict: CorrectionAiReview['verdict']): {
  label: string;
  badgeClass: string;
  cardClass: string;
} {
  switch (verdict) {
    case 'correct':
      return {
        label: '✓ 订正正确',
        badgeClass:
          'border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] text-[var(--verdict-correct)]',
        cardClass: 'border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)]/45',
      };
    case 'partial':
      return {
        label: '△ 部分正确',
        badgeClass:
          'border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] text-[var(--verdict-review)]',
        cardClass: 'border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)]/45',
      };
    default:
      return {
        label: '× 仍有偏差',
        badgeClass:
          'border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] text-[var(--verdict-wrong)]',
        cardClass: 'border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)]/45',
      };
  }
}
