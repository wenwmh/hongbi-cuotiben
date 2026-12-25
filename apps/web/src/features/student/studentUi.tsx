import { useEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  ChevronLeft,
  ChevronRight,
  FileText,
  Maximize2,
  RefreshCw,
  ScanLine,
  Trash2,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { AssignmentRosterState, StudentAssignmentListItem } from '@hongbi/schema';
import { api } from '@/lib/api';
import { StaleSessionError } from '@/lib/sessionChanges';
import {
  base64JpegToFile,
  isScannableRasterImage,
  prepareImageForScan,
  resolveAllowedMime,
} from '@/lib/files';
import { formatDateTime } from '@/lib/format';
import { SafeImage } from '@/components/SafeImage';
import { ScanDocumentModal } from '@/components/ScanDocumentModal';
import { Button, cn } from '@/components/ui/primitives';

export const STUDENT_ASSIGNMENT_STATE_META: Record<
  AssignmentRosterState,
  { label: string; tone: 'neutral' | 'info' | 'review' | 'correct' | 'wrong' | 'brand'; pulse?: boolean }
> = {
  not_submitted: { label: '未提交', tone: 'brand' },
  submitted: { label: '已交待批', tone: 'info' },
  grading: { label: '批改中', tone: 'info', pulse: true },
  graded: { label: '待发还', tone: 'review' },
  returned: { label: '已发还', tone: 'correct' },
};

export function getStudentAssignmentStateMeta(state: string | null | undefined): {
  label: string;
  tone: 'neutral' | 'info' | 'review' | 'correct' | 'wrong' | 'brand';
  pulse?: boolean;
} {
  if (state && Object.prototype.hasOwnProperty.call(STUDENT_ASSIGNMENT_STATE_META, state)) {
    return STUDENT_ASSIGNMENT_STATE_META[state as AssignmentRosterState];
  }
  return { label: state || '未知状态', tone: 'neutral' };
}

export const RECENT_FEEDBACK_WINDOW_MS = 14 * 24 * 3600 * 1000;

export type StudentAssignmentBucket =
  | 'due_today'
  | 'open_upcoming'
  | 'open_makeup'
  | 'in_progress'
  | 'recent_feedback'
  | 'archived';

export function isSameLocalCalendarDay(aMs: number, bMs: number): boolean {
  const a = new Date(aMs);
  const b = new Date(bMs);
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

export function isStudentAssignmentSubmittable(
  item: Pick<StudentAssignmentListItem, 'status' | 'dueAt' | 'allowLate'>,
  nowMs: number = Date.now(),
): boolean {
  if (item.status !== 'open') return false;
  if (!item.dueAt) return true;
  const dueMs = Date.parse(item.dueAt);
  if (!Number.isFinite(dueMs)) return true;
  const isPastDue = dueMs < nowMs;
  return !(item.allowLate === false && isPastDue);
}

/**
 * #129 纯函数精确分桶：
 * - 严格切分「真实可交开放作业（due_today / open_upcoming / open_makeup）」与「历史已关闭/已过期不可交（archived）」，
 *   绝不让不可交历史作业污染待交计数。
 * - 已发还作业按时间客观分入「近期收到老师反馈（recent_feedback）」或「历史已归档（archived）」，无已读表时绝不伪造未读红点。
 */
export function classifyStudentAssignmentBucket(
  item: Pick<
    StudentAssignmentListItem,
    'state' | 'status' | 'dueAt' | 'allowLate' | 'returnedAt'
  >,
  nowMs: number = Date.now(),
): StudentAssignmentBucket {
  const dueMs = item.dueAt ? Date.parse(item.dueAt) : Number.NaN;
  const hasValidDue = Number.isFinite(dueMs);
  const isPastDue = hasValidDue && dueMs < nowMs;
  const canSubmitNow = item.status === 'open' && !(item.allowLate === false && isPastDue);

  if (item.state === 'not_submitted') {
    if (!canSubmitNow) return 'archived';
    if (isPastDue) return 'open_makeup';
    if (hasValidDue && isSameLocalCalendarDay(dueMs, nowMs)) return 'due_today';
    return 'open_upcoming';
  }

  if (item.state === 'returned') {
    const retMs = item.returnedAt ? Date.parse(item.returnedAt) : Number.NaN;
    if (Number.isFinite(retMs) && nowMs - retMs <= RECENT_FEEDBACK_WINDOW_MS) {
      return 'recent_feedback';
    }
    return 'archived';
  }

  return 'in_progress';
}

export function isActionableStudentAssignmentBucket(bucket: StudentAssignmentBucket): boolean {
  return bucket === 'due_today' || bucket === 'open_upcoming' || bucket === 'open_makeup';
}

export function formatRecentReturnedHint(
  returnedAt: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!returnedAt) return '已发还';
  const retMs = Date.parse(returnedAt);
  if (!Number.isFinite(retMs)) return '已发还';
  const elapsedMs = Math.max(0, nowMs - retMs);
  if (elapsedMs < 60 * 60 * 1000) return '刚刚发还';
  if (isSameLocalCalendarDay(retMs, nowMs) || elapsedMs < 24 * 3600 * 1000) return '今日发还';
  if (elapsedMs <= 7 * 24 * 3600 * 1000) return '7 天内发还';
  return '近期发还';
}

export function formatPrimaryDueCountdown(
  dueAt: string | null | undefined,
  nowMs: number = Date.now(),
): { eyebrow: string; deadlineText: string; urgent: boolean } {
  if (!dueAt) {
    return {
      eyebrow: '当前待交',
      deadlineText: '开放交卷中 · 请按任课老师要求及时提交',
      urgent: false,
    };
  }
  const dueMs = Date.parse(dueAt);
  if (!Number.isFinite(dueMs)) {
    return {
      eyebrow: '最近截止',
      deadlineText: `截止 ${dueAt}`,
      urgent: false,
    };
  }
  const formatted = formatDateTime(dueAt);
  const diffMs = dueMs - nowMs;
  if (isSameLocalCalendarDay(dueMs, nowMs)) {
    if (diffMs <= 3600 * 1000) {
      const mins = Math.max(1, Math.ceil(diffMs / 60_000));
      return {
        eyebrow: '今天待交',
        deadlineText: `距截止仅剩约 ${mins} 分钟 · ${formatted}`,
        urgent: true,
      };
    }
    const hours = Math.max(1, Math.ceil(diffMs / (3600 * 1000)));
    return {
      eyebrow: '今天待交',
      deadlineText: `距截止还有约 ${hours} 小时 · ${formatted}`,
      urgent: true,
    };
  }
  if (diffMs > 0 && diffMs <= 36 * 3600 * 1000) {
    const hours = Math.max(1, Math.ceil(diffMs / (3600 * 1000)));
    return {
      eyebrow: '最近截止',
      deadlineText: `即将截止（约 ${hours} 小时后）· ${formatted}`,
      urgent: true,
    };
  }
  return {
    eyebrow: '最近截止',
    deadlineText: `${formatted} 截止`,
    urgent: false,
  };
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function isPdfUploadFile(file: Pick<File, 'name' | 'type'>): boolean {
  const mime = resolveAllowedMime(file);
  if (mime === 'application/pdf') return true;
  return file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
}

/**
 * #132 精确区分图片与 PDF 计数：
 * 多页 PDF 绝不臆猜页数或混入「页」计数，统一输出如「已备 4 张图 + 1 个 PDF」。
 */
export function formatSelectedFilesSummary(files: readonly Pick<File, 'name' | 'type'>[]): {
  text: string;
  imageCount: number;
  pdfCount: number;
  totalCount: number;
} {
  let pdfCount = 0;
  let imageCount = 0;
  for (const f of files) {
    if (isPdfUploadFile(f)) pdfCount += 1;
    else imageCount += 1;
  }
  const parts: string[] = [];
  if (imageCount > 0) parts.push(`${imageCount} 张图`);
  if (pdfCount > 0) parts.push(`${pdfCount} 个 PDF`);
  return {
    text: parts.length > 0 ? `已备 ${parts.join(' + ')}` : '尚未选择文件',
    imageCount,
    pdfCount,
    totalCount: files.length,
  };
}

export function formatDueBadge(
  dueAt: string | null | undefined,
  state: AssignmentRosterState,
  canSubmit?: boolean,
): { label: string; tone: 'neutral' | 'review' | 'wrong' } | null {
  if (!dueAt) return null;
  const dueMs = Date.parse(dueAt);
  if (Number.isNaN(dueMs)) return { label: `截止 ${dueAt}`, tone: 'neutral' };
  const diffMs = dueMs - Date.now();
  const formatted = formatDateTime(dueAt);
  if (state === 'not_submitted') {
    if (diffMs < 0) {
      return {
        label: canSubmit
          ? `已逾期 · 仍可补交（将标为迟交）· ${formatted}`
          : `已逾期 · ${formatted}`,
        tone: 'wrong',
      };
    }
    if (diffMs <= 24 * 3600 * 1000) {
      return { label: `即将截止 · ${formatted}`, tone: 'review' };
    }
  }
  return { label: `${formatted} 截止`, tone: 'neutral' };
}

export interface LightboxImageItem {
  url: string;
  title?: string;
  kind?: 'image' | 'pdf' | 'file';
  meta?: string;
}

const LIGHTBOX_FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/85 focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-stage)]';

/**
 * 移动端友好的深墨全页核对检视器：
 * 支持缩放（放大/还原）、左右逐页核对、Esc、Tab 焦点陷阱、关闭恢复焦点与 >= 44px 硬像素热区；
 * 当传入 onMove / onRemove 时（#132 交卷草稿核对态），支持在模态内直接左移/右移调序与删除重拍。
 */
export function StudentImageLightbox({
  items,
  initialIndex = 0,
  open,
  onClose,
  onMove,
  onRemove,
  editDisabled = false,
}: {
  items: LightboxImageItem[];
  initialIndex?: number;
  open: boolean;
  onClose: () => void;
  onMove?: (index: number, delta: -1 | 1) => void;
  onRemove?: (index: number) => void;
  editDisabled?: boolean;
}) {
  const [index, setIndex] = useState(initialIndex);
  const [zoom, setZoom] = useState<1 | 1.5 | 2>(1);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  const isActive = open && items.length > 0;
  const isEditable = Boolean(onMove || onRemove);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setIndex(Math.min(Math.max(0, initialIndex), Math.max(0, items.length - 1)));
      setZoom(1);
    }
    wasOpenRef.current = open;
  }, [open, initialIndex, items.length]);

  useEffect(() => {
    if (!open) return;
    if (items.length === 0) {
      onClose();
      return;
    }
    setIndex((cur) => Math.min(Math.max(0, cur), items.length - 1));
  }, [open, items.length, onClose]);

  useEffect(() => {
    if (!isActive) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();

    return () => {
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && document.contains(prev)) {
        prev.focus();
      }
    };
  }, [isActive]);

  useEffect(() => {
    if (!isActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'Tab') {
        const container = dialogRef.current;
        if (!container) return;
        const focusables = Array.from(
          container.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusables.length === 0) {
          e.preventDefault();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (e.shiftKey) {
          if (!active || !container.contains(active) || active === first) {
            e.preventDefault();
            last.focus();
          }
        } else if (!active || !container.contains(active) || active === last) {
          e.preventDefault();
          first.focus();
        }
      } else if (e.key === 'ArrowLeft' && items.length > 1) {
        setIndex((cur) => (cur > 0 ? cur - 1 : items.length - 1));
        setZoom(1);
      } else if (e.key === 'ArrowRight' && items.length > 1) {
        setIndex((cur) => (cur < items.length - 1 ? cur + 1 : 0));
        setZoom(1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isActive, items.length, onClose]);

  if (!isActive) return null;
  const safeIndex = Math.min(Math.max(0, index), items.length - 1);
  const current = items[safeIndex];
  const hasRasterPreview = Boolean(current.url) && current.kind !== 'pdf' && current.kind !== 'file';

  const cycleZoom = () => {
    if (!hasRasterPreview) return;
    setZoom((z) => (z === 1 ? 1.5 : z === 1.5 ? 2 : 1));
  };

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={current.title || '图片预览'}
      className="fixed inset-0 z-50 flex flex-col bg-[var(--bg-stage)]/96 text-white backdrop-blur-xs"
    >
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-white/10 px-4 py-2.5 pt-[calc(0.625rem+env(safe-area-inset-top))]">
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-medium tracking-wide text-white/92">
            {current.title || '图片预览'}
          </p>
          {(items.length > 1 || isEditable) && (
            <p className="font-mono-data tabular-nums mt-0.5 text-[11px] text-white/60">
              {safeIndex + 1} / {items.length}
              {current.meta ? ` · ${current.meta}` : ''}
            </p>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {hasRasterPreview && (
            <button
              type="button"
              aria-label={zoom === 1 ? '放大图片' : '切换缩放比例'}
              onClick={cycleZoom}
              className={cn(
                'inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-[4px] border border-white/12 bg-white/[0.06] px-3 text-xs text-white/92 transition-colors hover:bg-white/14 cursor-pointer',
                LIGHTBOX_FOCUS_RING,
              )}
            >
              {zoom > 1 ? <ZoomOut className="h-4 w-4" /> : <ZoomIn className="h-4 w-4" />}
              <span className="font-mono-data tabular-nums">{Math.round(zoom * 100)}%</span>
            </button>
          )}
          {isEditable && hasRasterPreview && zoom > 1 && (
            <button
              type="button"
              aria-label="还原缩放"
              onClick={() => setZoom(1)}
              className={cn(
                'inline-flex min-h-[44px] items-center justify-center rounded-[4px] border border-white/12 bg-white/[0.06] px-3 text-xs text-white/90 transition-colors hover:bg-white/14 cursor-pointer',
                LIGHTBOX_FOCUS_RING,
              )}
            >
              还原
            </button>
          )}
          <button
            ref={closeBtnRef}
            type="button"
            aria-label="关闭大图预览"
            onClick={onClose}
            className={cn(
              'inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[4px] border border-white/12 bg-white/[0.06] text-white transition-colors hover:bg-white/16 cursor-pointer',
              LIGHTBOX_FOCUS_RING,
            )}
          >
            <X className="h-5 w-5" />
          </button>
        </div>
      </div>

      <div
        className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto p-3 sm:p-6"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        {hasRasterPreview ? (
          <SafeImage
            src={current.url}
            alt={current.title || '大图预览'}
            dark
            fallbackLabel="图片加载失败"
            onClick={cycleZoom}
            style={{
              transform: `scale(${zoom})`,
              transformOrigin: 'center center',
            }}
            className="max-h-full max-w-full rounded-[4px] object-contain shadow-2xl transition-transform duration-150 cursor-zoom-in"
          />
        ) : (
          <div className="mx-auto flex max-w-sm flex-col items-center rounded-[6px] border border-white/14 bg-white/[0.06] px-6 py-8 text-center">
            <FileText className="h-10 w-10 text-white/85" />
            <p className="mt-3 break-all text-sm font-semibold text-white">
              {current.title || '文档附件'}
            </p>
            {current.meta && (
              <p className="font-mono-data mt-1 text-xs text-white/65">{current.meta}</p>
            )}
            <p className="mt-2.5 text-xs leading-relaxed text-white/70">
              {current.kind === 'pdf'
                ? 'PDF 文档将按原文件完整提交，不裁切页面与边角。'
                : '该照片格式暂不支持浏览器内缩略解码，提交时将原样上传。'}
            </p>
          </div>
        )}
      </div>

      {(items.length > 1 || isEditable) && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-white/10 px-3.5 py-2.5 pb-[calc(0.625rem+env(safe-area-inset-bottom))]">
          {items.length > 1 ? (
            <div className={cn('flex items-center gap-2', !isEditable && 'mx-auto gap-3')}>
              <button
                type="button"
                aria-label="上一张"
                onClick={() => {
                  setIndex((cur) => (cur > 0 ? cur - 1 : items.length - 1));
                  setZoom(1);
                }}
                className={cn(
                  'inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 rounded-[4px] border border-white/12 bg-white/[0.08] px-3.5 text-xs font-medium text-white transition-colors hover:bg-white/18 cursor-pointer',
                  LIGHTBOX_FOCUS_RING,
                )}
              >
                <ChevronLeft className="h-4 w-4" />
                上一张
              </button>
              <button
                type="button"
                aria-label="下一张"
                onClick={() => {
                  setIndex((cur) => (cur < items.length - 1 ? cur + 1 : 0));
                  setZoom(1);
                }}
                className={cn(
                  'inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 rounded-[4px] border border-white/12 bg-white/[0.08] px-3.5 text-xs font-medium text-white transition-colors hover:bg-white/18 cursor-pointer',
                  LIGHTBOX_FOCUS_RING,
                )}
              >
                下一张
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          ) : (
            <span className="text-xs text-white/65">单页全幅核对</span>
          )}

          {isEditable && (
            <div className="flex flex-wrap items-center gap-2">
              {onMove && items.length > 1 && (
                <>
                  <button
                    type="button"
                    disabled={editDisabled || safeIndex === 0}
                    aria-label="左移调序"
                    onClick={() => {
                      if (safeIndex <= 0) return;
                      onMove(safeIndex, -1);
                      setIndex(safeIndex - 1);
                    }}
                    className={cn(
                      'inline-flex min-h-[44px] items-center justify-center gap-1 rounded-[4px] border border-white/14 bg-white/[0.07] px-3 text-xs font-medium text-white transition-colors hover:bg-white/16 disabled:opacity-35 cursor-pointer',
                      LIGHTBOX_FOCUS_RING,
                    )}
                  >
                    <ArrowLeftRight className="h-3.5 w-3.5" />
                    左移
                  </button>
                  <button
                    type="button"
                    disabled={editDisabled || safeIndex >= items.length - 1}
                    aria-label="右移调序"
                    onClick={() => {
                      if (safeIndex >= items.length - 1) return;
                      onMove(safeIndex, 1);
                      setIndex(safeIndex + 1);
                    }}
                    className={cn(
                      'inline-flex min-h-[44px] items-center justify-center gap-1 rounded-[4px] border border-white/14 bg-white/[0.07] px-3 text-xs font-medium text-white transition-colors hover:bg-white/16 disabled:opacity-35 cursor-pointer',
                      LIGHTBOX_FOCUS_RING,
                    )}
                  >
                    <ArrowLeftRight className="h-3.5 w-3.5" />
                    右移
                  </button>
                </>
              )}
              {onRemove && (
                <button
                  type="button"
                  disabled={editDisabled}
                  aria-label="删除重拍"
                  onClick={() => {
                    const nextLen = items.length - 1;
                    onRemove(safeIndex);
                    setZoom(1);
                    if (nextLen <= 0) {
                      onClose();
                    } else {
                      setIndex(Math.min(safeIndex, nextLen - 1));
                    }
                  }}
                  className={cn(
                    'inline-flex min-h-[44px] items-center justify-center gap-1 rounded-[4px] border border-[var(--verdict-wrong-border)]/45 bg-[var(--verdict-wrong)]/85 px-3 text-xs font-medium text-white transition-colors hover:bg-[var(--verdict-wrong)] disabled:opacity-40 cursor-pointer',
                    LIGHTBOX_FOCUS_RING,
                  )}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  删除重拍
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export interface StudentScanStatus {
  scanning: boolean;
  completed: number;
  total: number;
  failedCount: number;
  failedPageNumbers: number[];
}

/**
 * 移动友好多页不裁边核对缩略图条（#132 + #122）：
 * - 缩略图统一使用 object-contain + #F7F9FC 冷瓷纸底完整露出试卷四角与页码；
 * - 精确区分图片与 PDF，绝不将多页 PDF 误标为「第 N 页」；
 * - 点击任意缩略图打开全页核对模态，支持缩放、逐页核对、模态内直接左移/右移调序与删除重拍；
 * - 完整保留一键扫描净底互锁、单页失败「仅重试此页」与 ObjectURL 严格回收。
 */
export function StudentUploadThumbList({
  files,
  onMove,
  onReplaceFiles,
  onRemove,
  disabled = false,
  scannedOriginals: controlledScannedOriginals,
  onScannedOriginalsChange,
  failedScans: controlledFailedScans,
  onFailedScansChange,
  onScanStatusChange,
  scanAbortRef,
}: {
  files: File[];
  onMove: (index: number, delta: -1 | 1) => void;
  onReplaceFiles?: (nextFilesOrUpdater: File[] | ((prev: File[]) => File[])) => void;
  onRemove: (index: number) => void;
  disabled?: boolean;
  scannedOriginals?: Map<File, File>;
  onScannedOriginalsChange?: (updater: (prev: Map<File, File>) => Map<File, File>) => void;
  failedScans?: Map<File, string>;
  onFailedScansChange?: (updater: (prev: Map<File, string>) => Map<File, string>) => void;
  onScanStatusChange?: (status: StudentScanStatus) => void;
  scanAbortRef?: MutableRefObject<AbortController | null>;
}) {
  const urlCacheRef = useRef<Map<File, string>>(new Map());
  const [urlMap, setUrlMap] = useState<Map<File, string>>(() => new Map());
  const [failedFiles, setFailedFiles] = useState<Set<File>>(() => new Set());
  const [internalScannedOriginals, setInternalScannedOriginals] = useState<Map<File, File>>(
    () => new Map(),
  );
  const [internalFailedScans, setInternalFailedScans] = useState<Map<File, string>>(
    () => new Map(),
  );
  const scannedOriginals = controlledScannedOriginals ?? internalScannedOriginals;
  const setScannedOriginals = onScannedOriginalsChange ?? setInternalScannedOriginals;
  const failedScans = controlledFailedScans ?? internalFailedScans;
  const setFailedScans = onFailedScansChange ?? setInternalFailedScans;

  const [scanProgress, setScanProgress] = useState<{ completed: number; total: number } | null>(null);
  const [retryingFiles, setRetryingFiles] = useState<Set<File>>(() => new Set());
  const [scanModalTarget, setScanModalTarget] = useState<File | null>(null);
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);

  const filesRef = useRef(files);
  filesRef.current = files;
  const scannedOriginalsRef = useRef(scannedOriginals);
  scannedOriginalsRef.current = scannedOriginals;
  const localAbortRef = useRef<AbortController | null>(null);
  const activeAbortRef = scanAbortRef ?? localAbortRef;

  const batchScanning = scanProgress !== null || retryingFiles.size > 0;

  useEffect(() => {
    const canBlob = typeof URL.createObjectURL === 'function';
    const canRevoke = typeof URL.revokeObjectURL === 'function';
    const cache = urlCacheRef.current;
    const active = new Set(files);
    let changed = false;

    for (const [f, url] of cache) {
      if (!active.has(f)) {
        if (canRevoke) URL.revokeObjectURL(url);
        cache.delete(f);
        changed = true;
      }
    }
    if (canBlob) {
      for (const f of files) {
        if (cache.has(f)) continue;
        const mime = resolveAllowedMime(f);
        if (mime && mime !== 'application/pdf' && mime !== 'image/heic') {
          cache.set(f, URL.createObjectURL(f));
          changed = true;
        }
      }
    }
    setFailedFiles((prev) => {
      if (prev.size === 0) return prev;
      let pruned = false;
      const next = new Set<File>();
      for (const f of prev) {
        if (active.has(f)) next.add(f);
        else pruned = true;
      }
      return pruned ? next : prev;
    });
    setScannedOriginals((prev) => {
      if (prev.size === 0) return prev;
      let pruned = false;
      const next = new Map<File, File>();
      for (const [f, orig] of prev) {
        if (active.has(f)) next.set(f, orig);
        else pruned = true;
      }
      return pruned ? next : prev;
    });
    setFailedScans((prev) => {
      if (prev.size === 0) return prev;
      let pruned = false;
      const next = new Map<File, string>();
      for (const [f, msg] of prev) {
        if (active.has(f)) next.set(f, msg);
        else pruned = true;
      }
      return pruned ? next : prev;
    });
    setScanModalTarget((prev) => (prev && !active.has(prev) ? null : prev));
    if (files.length === 0) {
      setPreviewIndex(null);
    }
    if (changed || urlMap.size !== cache.size) {
      setUrlMap(new Map(cache));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files]);

  useEffect(() => {
    const failedPageNumbers: number[] = [];
    files.forEach((f, idx) => {
      if (failedScans.has(f)) failedPageNumbers.push(idx + 1);
    });
    onScanStatusChange?.({
      scanning: batchScanning,
      completed: scanProgress ? scanProgress.completed : 0,
      total: scanProgress ? scanProgress.total : retryingFiles.size,
      failedCount: failedPageNumbers.length,
      failedPageNumbers,
    });
  }, [batchScanning, scanProgress, retryingFiles.size, files, failedScans, onScanStatusChange]);

  useEffect(() => {
    return () => {
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
      const canRevoke = typeof URL.revokeObjectURL === 'function';
      const cache = urlCacheRef.current;
      if (canRevoke) {
        for (const u of cache.values()) URL.revokeObjectURL(u);
      }
      cache.clear();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const fileSummary = useMemo(() => formatSelectedFilesSummary(files), [files]);

  const imageOrdinals = useMemo(() => {
    let imgSeq = 0;
    return files.map((file) => {
      if (isPdfUploadFile(file)) return null;
      imgSeq += 1;
      return imgSeq;
    });
  }, [files]);

  const lightboxItems = useMemo<LightboxImageItem[]>(() => {
    return files.map((file, idx) => {
      const isPdf = isPdfUploadFile(file);
      const previewUrl = failedFiles.has(file) ? '' : (urlMap.get(file) ?? '');
      const imgOrd = imageOrdinals[idx];
      const labelPrefix = isPdf
        ? 'PDF 文档'
        : fileSummary.pdfCount === 0
          ? `第 ${idx + 1} 页`
          : `第 ${imgOrd ?? idx + 1} 张图`;
      return {
        url: previewUrl,
        title: `${labelPrefix} · ${file.name}`,
        kind: isPdf ? 'pdf' : previewUrl ? 'image' : 'file',
        meta: formatFileSize(file.size),
      };
    });
  }, [files, failedFiles, urlMap, imageOrdinals, fileSummary.pdfCount]);

  if (files.length === 0) return null;

  const canScan = Boolean(onReplaceFiles);
  const scannableFiles = files.filter((f) => isScannableRasterImage(f));
  const unscannedRasterFiles = scannableFiles.filter((f) => !scannedOriginals.has(f));
  const scannedCount = files.filter((f) => scannedOriginals.has(f)).length;

  const applySingleScanned = (src: File, nextFile: File) => {
    if (!onReplaceFiles) return;
    const rootOrig = scannedOriginalsRef.current.get(src) ?? src;
    setScannedOriginals((prev) => {
      const next = new Map(prev);
      next.delete(src);
      next.set(nextFile, rootOrig);
      return next;
    });
    setFailedScans((prev) => {
      if (!prev.has(src)) return prev;
      const next = new Map(prev);
      next.delete(src);
      return next;
    });
    onReplaceFiles((prev) => prev.map((f) => (f === src ? nextFile : f)));
  };

  const restoreSingleOriginal = (scannedFile: File) => {
    if (!onReplaceFiles) return;
    const orig = scannedOriginalsRef.current.get(scannedFile);
    if (!orig) return;
    setScannedOriginals((prev) => {
      const next = new Map(prev);
      next.delete(scannedFile);
      return next;
    });
    setFailedScans((prev) => {
      if (!prev.has(scannedFile)) return prev;
      const next = new Map(prev);
      next.delete(scannedFile);
      return next;
    });
    onReplaceFiles((prev) => prev.map((f) => (f === scannedFile ? orig : f)));
  };

  const scanOneFile = async (src: File, signal: AbortSignal): Promise<File> => {
    const b64 = await prepareImageForScan(src);
    if (signal.aborted) {
      throw new DOMException('扫描已取消', 'AbortError');
    }
    const res = await api.scanImage(
      { data: b64, mode: 'shadow_clean', deskew: true },
      { signal },
    );
    if (signal.aborted) {
      throw new DOMException('扫描已取消', 'AbortError');
    }
    return base64JpegToFile(res.data, src.name);
  };

  const handleBatchScan = async () => {
    if (!onReplaceFiles || disabled || batchScanning || unscannedRasterFiles.length === 0) return;
    const targets = [...unscannedRasterFiles];
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;
    setScanProgress({ completed: 0, total: targets.length });
    setFailedScans((prev) => {
      const next = new Map(prev);
      for (const src of targets) next.delete(src);
      return next;
    });

    let completed = 0;
    try {
      for (const src of targets) {
        if (controller.signal.aborted) break;
        try {
          const nextFile = await scanOneFile(src, controller.signal);
          if (controller.signal.aborted) break;
          applySingleScanned(src, nextFile);
        } catch (err) {
          if (
            controller.signal.aborted ||
            err instanceof StaleSessionError ||
            (err as { name?: string })?.name === 'AbortError'
          ) {
            break;
          }
          if (!filesRef.current.includes(src)) continue;
          const msg = (err as Error)?.message || '扫描净底失败';
          setFailedScans((prev) => {
            const next = new Map(prev);
            next.set(src, msg);
            return next;
          });
        } finally {
          completed += 1;
          if (!controller.signal.aborted) {
            setScanProgress({ completed, total: targets.length });
          }
        }
      }
    } finally {
      if (activeAbortRef.current === controller) {
        activeAbortRef.current = null;
      }
      setScanProgress(null);
    }
  };

  const handleRetrySingleScan = async (src: File) => {
    if (!onReplaceFiles || disabled || batchScanning) return;
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;
    setRetryingFiles((prev) => {
      const next = new Set(prev);
      next.add(src);
      return next;
    });
    setScanProgress({ completed: 0, total: 1 });
    setFailedScans((prev) => {
      if (!prev.has(src)) return prev;
      const next = new Map(prev);
      next.delete(src);
      return next;
    });
    try {
      const nextFile = await scanOneFile(src, controller.signal);
      if (!controller.signal.aborted) {
        applySingleScanned(src, nextFile);
      }
    } catch (err) {
      if (
        !controller.signal.aborted &&
        !(err instanceof StaleSessionError) &&
        (err as { name?: string })?.name !== 'AbortError' &&
        filesRef.current.includes(src)
      ) {
        const msg = (err as Error)?.message || '扫描净底失败';
        setFailedScans((prev) => {
          const next = new Map(prev);
          next.set(src, msg);
          return next;
        });
      }
    } finally {
      if (activeAbortRef.current === controller) {
        activeAbortRef.current = null;
      }
      setRetryingFiles((prev) => {
        if (!prev.has(src)) return prev;
        const next = new Set(prev);
        next.delete(src);
        return next;
      });
      setScanProgress(null);
    }
  };

  const handleRestoreAll = () => {
    if (!onReplaceFiles || disabled || batchScanning || scannedCount === 0) return;
    const live = filesRef.current;
    const replacements = new Map<File, File>();
    for (const f of live) {
      const orig = scannedOriginalsRef.current.get(f);
      if (orig) replacements.set(f, orig);
    }
    if (replacements.size === 0) return;
    setScannedOriginals((prev) => {
      const next = new Map(prev);
      for (const k of replacements.keys()) next.delete(k);
      return next;
    });
    setFailedScans(() => new Map());
    onReplaceFiles((prev) => prev.map((f) => replacements.get(f) ?? f));
  };

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--ink-secondary)]">
        <span data-slot="thumb-list-summary" className="tabular-nums">
          <strong className="font-mono-data font-semibold text-[var(--ink-primary)]">
            {fileSummary.text}
          </strong>
          <span className="ml-1.5 text-[var(--ink-muted)]">（点击缩略图可全页核对与调序）</span>
        </span>
        {canScan && scannableFiles.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {scannedCount > 0 && (
              <Button
                size="sm"
                variant="ghost"
                disabled={disabled || batchScanning}
                onClick={handleRestoreAll}
                className="min-h-[44px] sm:min-h-[34px] rounded-[4px] px-2.5 text-xs text-[var(--ink-secondary)]"
              >
                <Undo2 className="h-3.5 w-3.5" />
                还原原图
              </Button>
            )}
            {unscannedRasterFiles.length > 0 && (
              <Button
                size="sm"
                variant="secondary"
                loading={batchScanning}
                disabled={disabled || batchScanning}
                onClick={() => void handleBatchScan()}
                className="min-h-[44px] sm:min-h-[34px] rounded-[4px] border-[var(--border-strong)] bg-[#FFFFFF] px-2.5 text-xs text-[var(--brand-ink)] hover:border-[var(--brand)] hover:bg-[#F7F9FC]"
              >
                <ScanLine className="h-3.5 w-3.5 text-[var(--brand)]" />
                {scanProgress
                  ? `处理中 ${scanProgress.completed}/${scanProgress.total}`
                  : '一键扫描净底'}
              </Button>
            )}
          </div>
        ) : (
          <span className="text-[11px] text-[var(--ink-muted)]">完整露出四角，不裁切页码</span>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
        {files.map((file, idx) => {
          const previewUrl = failedFiles.has(file) ? undefined : urlMap.get(file);
          const mime = resolveAllowedMime(file);
          const isPdf = isPdfUploadFile(file);
          const isHeic = mime === 'image/heic';
          const scannable = canScan && isScannableRasterImage(file);
          const isScanned = scannedOriginals.has(file);
          const scanError = failedScans.get(file);
          const isRetryingThis = retryingFiles.has(file);
          const imgOrd = imageOrdinals[idx];
          const badgeText = isPdf
            ? 'PDF 文档'
            : fileSummary.pdfCount === 0
              ? `第 ${idx + 1} 页`
              : `第 ${imgOrd ?? idx + 1} 张图`;
          const imgAlt =
            fileSummary.pdfCount === 0
              ? `第 ${idx + 1} 页：${file.name}`
              : `第 ${imgOrd ?? idx + 1} 张图：${file.name}`;

          return (
            <div
              key={`${file.name}-${file.size}-${file.lastModified}-${idx}`}
              data-slot="upload-thumb-card"
              data-file-kind={isPdf ? 'pdf' : 'image'}
              data-scan-failed={scanError ? 'true' : 'false'}
              className={cn(
                'group relative flex flex-col overflow-hidden rounded-[6px] border bg-[#FFFFFF]',
                scanError
                  ? 'border-[var(--verdict-wrong-border)]'
                  : 'border-[var(--border-default)]',
              )}
            >
              <div className="relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden bg-[#F7F9FC]">
                <button
                  type="button"
                  aria-label={`全页核对预览：${file.name}`}
                  onClick={() => setPreviewIndex(idx)}
                  className="flex h-full w-full items-center justify-center p-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#16324F] cursor-zoom-in"
                >
                  {previewUrl ? (
                    <img
                      src={previewUrl}
                      alt={imgAlt}
                      onError={() =>
                        setFailedFiles((prev) => {
                          if (prev.has(file)) return prev;
                          const next = new Set(prev);
                          next.add(file);
                          return next;
                        })
                      }
                      className="h-full w-full object-contain"
                    />
                  ) : (
                    <div className="flex flex-col items-center gap-1 px-2 text-center text-[var(--ink-muted)]">
                      <FileText className="h-7 w-7 text-[var(--brand)]" />
                      <span className="text-[11px] font-medium text-[var(--ink-secondary)]">
                        {isPdf ? 'PDF 文档' : isHeic ? 'HEIC 照片' : '图片文件'}
                      </span>
                      {isPdf && (
                        <span className="text-[10px] text-[var(--ink-muted)]">按原文件完整提交</span>
                      )}
                    </div>
                  )}
                </button>

                <div className="pointer-events-none absolute left-1.5 top-1.5 flex flex-wrap items-center gap-1">
                  <span
                    data-slot="upload-thumb-badge"
                    className="font-mono-data tabular-nums rounded-[3px] bg-[var(--bg-stage)]/82 px-1.5 py-0.5 text-[10px] font-medium text-white"
                  >
                    {badgeText}
                  </span>
                  {isScanned && (
                    <span className="rounded-[3px] bg-[#16324F] px-1.5 py-0.5 text-[9px] font-medium text-white">
                      已扫描
                    </span>
                  )}
                  {scanError && (
                    <span
                      data-slot="scan-failed-badge"
                      className="inline-flex items-center gap-0.5 rounded-[3px] bg-[var(--verdict-wrong)] px-1.5 py-0.5 text-[9px] font-medium text-white"
                    >
                      <AlertTriangle className="h-2.5 w-2.5" />
                      扫描失败
                    </span>
                  )}
                </div>

                <div className="absolute right-1.5 top-1.5 flex items-center gap-1">
                  {scannable && (
                    <button
                      type="button"
                      disabled={disabled || batchScanning}
                      aria-label={`扫描裁边第 ${idx + 1} 页`}
                      title="扫描裁边"
                      onClick={() => setScanModalTarget(file)}
                      className="inline-flex min-h-[44px] min-w-[44px] sm:min-h-[32px] sm:min-w-[32px] items-center justify-center rounded-[3px] border border-white/25 bg-[var(--bg-stage)]/80 text-white transition-colors hover:bg-[#16324F] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#16324F] focus-visible:ring-offset-2 focus-visible:ring-offset-white disabled:opacity-40 cursor-pointer"
                    >
                      <ScanLine className="h-4 w-4" />
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={disabled || batchScanning}
                    aria-label={`删除第 ${idx + 1} 页`}
                    onClick={() => onRemove(idx)}
                    className="inline-flex min-h-[44px] min-w-[44px] sm:min-h-[32px] sm:min-w-[32px] items-center justify-center rounded-[3px] border border-white/25 bg-[var(--bg-stage)]/75 text-white transition-colors hover:bg-[var(--verdict-wrong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#16324F] focus-visible:ring-offset-2 focus-visible:ring-offset-white disabled:opacity-40 cursor-pointer"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute bottom-1.5 right-1.5 inline-flex items-center gap-0.5 rounded-[3px] border border-[var(--border-default)] bg-[#FFFFFF]/90 px-1.5 py-0.5 text-[10px] text-[var(--ink-secondary)] shadow-2xs"
                >
                  <Maximize2 className="h-2.5 w-2.5" />
                  核对
                </span>
              </div>

              {scanError && scannable && (
                <div className="flex items-center justify-between gap-1.5 border-t border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-2 py-1.5 text-[10.5px] text-[var(--verdict-wrong)]">
                  <span className="truncate" title={scanError}>
                    {scanError}
                  </span>
                  <button
                    type="button"
                    disabled={disabled || batchScanning}
                    aria-label={`仅重试第 ${idx + 1} 页扫描`}
                    onClick={() => void handleRetrySingleScan(file)}
                    className="inline-flex min-h-[32px] shrink-0 items-center gap-0.5 rounded-[3px] border border-[var(--verdict-wrong-border)] bg-[#FFFFFF] px-2 py-0.5 font-medium text-[var(--verdict-wrong)] hover:bg-[var(--verdict-wrong)] hover:text-white disabled:opacity-40 cursor-pointer"
                  >
                    <RefreshCw className={cn('h-2.5 w-2.5', isRetryingThis && 'animate-spin')} />
                    仅重试此页
                  </button>
                </div>
              )}

              <div className="flex items-center justify-between gap-1 border-t border-[var(--border-default)] bg-[#FFFFFF] px-2.5 py-1.5">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[11px] font-medium text-[var(--ink-primary)]" title={file.name}>
                    {file.name}
                  </p>
                  <p className="font-mono-data tabular-nums text-[10px] text-[var(--ink-muted)]">
                    {formatFileSize(file.size)}
                  </p>
                </div>
                {files.length > 1 && (
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      disabled={disabled || batchScanning || idx === 0}
                      aria-label={`将第 ${idx + 1} 页前移`}
                      onClick={() => onMove(idx, -1)}
                      className={cn(
                        'inline-flex min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] items-center justify-center rounded-[4px] border border-[var(--border-default)] text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[#F7F9FC] disabled:opacity-35 cursor-pointer',
                      )}
                    >
                      <ChevronLeft className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      disabled={disabled || batchScanning || idx === files.length - 1}
                      aria-label={`将第 ${idx + 1} 页后移`}
                      onClick={() => onMove(idx, 1)}
                      className={cn(
                        'inline-flex min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] items-center justify-center rounded-[4px] border border-[var(--border-default)] text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[#F7F9FC] disabled:opacity-35 cursor-pointer',
                      )}
                    >
                      <ChevronRight className="h-4 w-4" />
                    </button>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <StudentImageLightbox
        items={lightboxItems}
        initialIndex={previewIndex ?? 0}
        open={previewIndex !== null}
        onClose={() => setPreviewIndex(null)}
        onMove={onMove}
        onRemove={onRemove}
        editDisabled={disabled || batchScanning}
      />

      {canScan && (
        <ScanDocumentModal
          open={Boolean(scanModalTarget)}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setScanModalTarget(null);
          }}
          file={scanModalTarget ? (scannedOriginals.get(scanModalTarget) ?? scanModalTarget) : null}
          onRestoreOriginal={
            scanModalTarget && scannedOriginals.has(scanModalTarget)
              ? () => {
                  restoreSingleOriginal(scanModalTarget);
                  setScanModalTarget(null);
                }
              : undefined
          }
          onApply={(scannedFile) => {
            if (scanModalTarget) {
              applySingleScanned(scanModalTarget, scannedFile);
            }
            setScanModalTarget(null);
          }}
        />
      )}
    </div>
  );
}
