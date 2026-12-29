import type { EnrichedSubmissionResult } from '@/lib/batchReviewApi';
import { parseEnumParam } from '@/lib/urlState';

export type ResultItem = EnrichedSubmissionResult;
export type ResultFilter = 'all' | 'needs_review' | 'wrong';
export type ResultFilterUrl = 'all' | 'review' | 'needs_review' | 'lost';
export type GradeNarrowPane = 'cards' | 'viewer';
export type SelectionOrigin =
  | 'mouse'
  | 'keyboard'
  | 'auto_advance'
  | 'page_sync'
  | 'anchor_click'
  | 'deep_link'
  | 'init';

export interface QuestionDestination {
  nextId: string | null;
  nextPage?: number;
  regionIndex?: number;
  origin: SelectionOrigin;
}

/** 判断题卡在右栏滚动容器内是否被上下边界明显裁切（可见时不抢鼠标滚动） */
export function isCardClippedInContainer(el: HTMLElement, container: HTMLElement | null): boolean {
  if (!container) return false;
  const cRect = container.getBoundingClientRect();
  const eRect = el.getBoundingClientRect();
  if (cRect.height <= 0 || eRect.height <= 0) return false;
  if (eRect.top < cRect.top - 4) return true;
  if (eRect.height <= cRect.height) {
    return eRect.bottom > cRect.bottom + 4;
  }
  const visibleHeight = Math.min(eRect.bottom, cRect.bottom) - Math.max(eRect.top, cRect.top);
  return visibleHeight < Math.max(140, cRect.height * 0.55);
}
const RESULT_FILTER_URL_VALUES: readonly ResultFilterUrl[] = ['all', 'review', 'needs_review', 'lost'];

export function parseResultFilterParam(raw: string | null): ResultFilter {
  const parsed = parseEnumParam(raw, RESULT_FILTER_URL_VALUES, 'all');
  if (parsed === 'lost') return 'wrong';
  if (parsed === 'review' || parsed === 'needs_review') return 'needs_review';
  return 'all';
}

export function serializeResultFilterParam(value: ResultFilter): string | null {
  if (value === 'all') return null;
  return value === 'wrong' ? 'lost' : value;
}

export const REGRADE_SYSTEM_DEFAULT_VALUE = '__system_default__';
/** 与后端 UNDO_TTL_MS 对齐，避免前端持有已必然过期的撤销记录 */
export const UNDO_MAX_AGE_MS = 15 * 60_000;

export interface PendingUndoAction {
  id: number;
  submissionId: string;
  resultId: string;
  questionNo: string;
  token: string;
  successMessage: string;
  createdAt: number;
}
