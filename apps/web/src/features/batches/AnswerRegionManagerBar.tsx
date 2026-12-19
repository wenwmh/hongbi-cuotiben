import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { AlertTriangle, Crop, LocateFixed, ReplaceAll, Trash2, X } from 'lucide-react';
import type { AnswerRegion } from '@hongbi/schema';
import { cn } from '@/components/ui/utils';

export type RecropSaveMode = 'single' | 'replace_all';

const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-surface)]';

export interface PositionWarningBannerProps {
  warning: string;
  onLocateOriginal?: () => void;
  onRecrop?: () => void;
  recropDisabled?: boolean;
  className?: string;
}

/**
 * 题目定位异常提示条（「定位待确认」）：
 * 采用与评语区一致的无外框左竖线轻提示风格（无暖蓝撞色、无多层套框），
 * 保留原始评分与判定，提供一键核对原卷入口（及无展开切片时的手动重框入口）。
 */
export function PositionWarningBanner({
  warning,
  onLocateOriginal,
  onRecrop,
  recropDisabled = false,
  className,
}: PositionWarningBannerProps) {
  return (
    <div
      role="status"
      data-slot="position-warning-banner"
      onClick={(e) => e.stopPropagation()}
      className={cn(
        'flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-l-2 border-[var(--verdict-review)] py-0.5 pl-2.5 text-xs text-[var(--ink-primary)]',
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-start gap-1.5">
        <AlertTriangle
          className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--verdict-review)]"
          aria-hidden="true"
        />
        <p className="min-w-0 flex-1 text-[11.5px] leading-relaxed text-[var(--ink-secondary)]">
          <span className="mr-1.5 font-semibold text-[var(--verdict-review)]">定位待确认</span>
          <span className="break-words">{warning}</span>
        </p>
      </div>
      {(onLocateOriginal || onRecrop) && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {onLocateOriginal && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onLocateOriginal();
              }}
              className={cn(
                'inline-flex min-h-[26px] max-sm:min-h-[40px] items-center gap-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)] cursor-pointer',
                FOCUS_RING,
              )}
            >
              <LocateFixed className="h-3 w-3" />
              核对原卷
            </button>
          )}
          {onRecrop && (
            <button
              type="button"
              disabled={recropDisabled}
              onClick={(e) => {
                e.stopPropagation();
                onRecrop();
              }}
              className={cn(
                'inline-flex min-h-[26px] max-sm:min-h-[40px] items-center gap-1 rounded-[4px] border border-[var(--verdict-review-border)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--verdict-review)] hover:text-[var(--verdict-review)] disabled:pointer-events-none disabled:opacity-45 cursor-pointer',
                FOCUS_RING,
              )}
            >
              <Crop className="h-3 w-3" />
              手动重框
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export interface AnswerRegionManagerBarProps {
  regions: readonly AnswerRegion[];
  activeRegionIndex?: number | null;
  deletingIndex?: number | null;
  disabled?: boolean;
  onSelectRegion?: (regionIndex: number, page: number) => void;
  onDeleteRegion?: (regionIndex: number) => void;
  onRecropReplaceAll?: () => void;
  className?: string;
}

/**
 * 审卷作答区域管理条（轻量无外框工具条，避免框中套框）：
 * - 展示所有已保存作答区域胶囊（支持点击切换高亮并跳页）；
 * - 每个区域提供显式删除按钮（带二次点击确认 + Escape 取消，防误删，在途禁用）；
 * - 存在 >=2 个区域时提供「整组重框」一键重置入口，移动端与标题同排压缩高度。
 */
export function AnswerRegionManagerBar({
  regions,
  activeRegionIndex = null,
  deletingIndex = null,
  disabled = false,
  onSelectRegion,
  onDeleteRegion,
  onRecropReplaceAll,
  className,
}: AnswerRegionManagerBarProps) {
  const [confirmingIndex, setConfirmingIndex] = useState<number | null>(null);

  useEffect(() => {
    setConfirmingIndex(null);
  }, [regions]);

  useEffect(() => {
    if (disabled || deletingIndex !== null) {
      setConfirmingIndex(null);
    }
  }, [disabled, deletingIndex]);

  useEffect(() => {
    if (confirmingIndex === null) return;
    const handleKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setConfirmingIndex(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [confirmingIndex]);

  if (regions.length === 0) return null;

  const isBusy = disabled || deletingIndex !== null;

  return (
    <div
      data-slot="answer-region-manager"
      onClick={(e) => e.stopPropagation()}
      className={cn('flex flex-col gap-1.5 pt-0.5 text-[11px]', className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <span className="shrink-0 font-medium text-[var(--ink-muted)]">
          作答区域（{regions.length}）
        </span>
        {regions.length >= 2 && onRecropReplaceAll && (
          <button
            type="button"
            data-slot="recrop-replace-all-btn"
            disabled={isBusy}
            onClick={() => {
              setConfirmingIndex(null);
              onRecropReplaceAll();
            }}
            className={cn(
              'inline-flex min-h-[26px] max-sm:min-h-[40px] shrink-0 items-center gap-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--brand)] hover:text-[var(--brand)] disabled:pointer-events-none disabled:opacity-45 cursor-pointer',
              FOCUS_RING,
            )}
          >
            <ReplaceAll className="h-3 w-3" />
            整组重框
          </button>
        )}
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {regions.map((region, idx) => {
          const isActive = activeRegionIndex === idx;
          const isConfirming = confirmingIndex === idx;
          const isDeleting = deletingIndex === idx;
          const kindTag =
            region.kind === 'annotated_figure'
              ? '·图'
              : region.source === 'anchor_fallback'
                ? '·估算'
                : '';

          return (
            <div
              key={`${idx}-${region.page}-${region.bbox.join(',')}`}
              data-slot="answer-region-chip"
              data-region-index={idx}
              className={cn(
                'inline-flex max-w-full items-center overflow-hidden rounded-[4px] border transition-colors',
                isActive
                  ? 'border-[var(--brand)] bg-[var(--brand-tint)]/75 text-[var(--brand-ink)]'
                  : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)]',
              )}
            >
              <button
                type="button"
                disabled={isBusy}
                aria-pressed={isActive}
                onClick={() => {
                  setConfirmingIndex(null);
                  onSelectRegion?.(idx, region.page);
                }}
                className={cn(
                  'inline-flex min-h-[26px] max-sm:min-h-[40px] items-center gap-1 px-2 font-mono-data text-[11px] font-medium hover:text-[var(--brand)] disabled:pointer-events-none disabled:opacity-50 cursor-pointer',
                  FOCUS_RING,
                )}
              >
                <span>
                  区域 {idx + 1} · P{region.page}
                  {kindTag}
                </span>
              </button>

              {onDeleteRegion && (
                isConfirming ? (
                  <div
                    className="inline-flex items-center border-l border-[var(--border-default)] bg-[var(--verdict-wrong-tint)]/80"
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.stopPropagation();
                        setConfirmingIndex(null);
                      }
                    }}
                  >
                    <button
                      type="button"
                      disabled={isBusy}
                      aria-label={`确认删除区域 ${idx + 1}`}
                      onClick={() => {
                        setConfirmingIndex(null);
                        onDeleteRegion(idx);
                      }}
                      className={cn(
                        'inline-flex min-h-[26px] max-sm:min-h-[40px] items-center px-2 text-[11px] font-semibold text-[var(--verdict-wrong)] hover:underline disabled:pointer-events-none disabled:opacity-50 cursor-pointer',
                        FOCUS_RING,
                      )}
                    >
                      确认删
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      aria-label={`取消删除区域 ${idx + 1}`}
                      onClick={() => setConfirmingIndex(null)}
                      className={cn(
                        'inline-flex min-h-[26px] max-sm:min-h-[40px] min-w-[26px] max-sm:min-w-[40px] items-center justify-center border-l border-[var(--border-default)] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] disabled:pointer-events-none disabled:opacity-50 cursor-pointer',
                        FOCUS_RING,
                      )}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={isBusy}
                    aria-label={`删除区域 ${idx + 1}`}
                    title={`删除区域 ${idx + 1}`}
                    onClick={() => setConfirmingIndex(idx)}
                    className={cn(
                      'inline-flex min-h-[26px] max-sm:min-h-[40px] min-w-[26px] max-sm:min-w-[40px] items-center justify-center border-l border-[var(--border-default)] text-[var(--ink-muted)] transition-colors hover:bg-[var(--verdict-wrong-tint)] hover:text-[var(--verdict-wrong)] disabled:pointer-events-none disabled:opacity-45 cursor-pointer',
                      FOCUS_RING,
                    )}
                  >
                    <Trash2 className={cn('h-3 w-3', isDeleting && 'animate-pulse')} />
                  </button>
                )
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export interface RecropModeToggleProps {
  mode: RecropSaveMode;
  onModeChange: (mode: RecropSaveMode) => void;
  regionIndex: number;
  existingRegionCount: number;
  disabled?: boolean;
}

/**
 * 重框弹窗保存模式切换器（多区域或单区域跨页追加时展示）：
 * 支持 WAI-ARIA radiogroup 方向键导航与 roving tabIndex，20 区域上限时禁用追加。
 */
export function RecropModeToggle({
  mode,
  onModeChange,
  regionIndex,
  existingRegionCount,
  disabled = false,
}: RecropModeToggleProps) {
  const singleRef = useRef<HTMLButtonElement>(null);
  const replaceAllRef = useRef<HTMLButtonElement>(null);

  const isAppending = regionIndex >= existingRegionCount;
  const shouldShow = existingRegionCount >= 2 || (existingRegionCount >= 1 && isAppending);
  if (!shouldShow) return null;

  const reachedMaxRegions = isAppending && regionIndex >= 20;
  const singleDisabled = disabled || reachedMaxRegions;
  const effectiveMode: RecropSaveMode = reachedMaxRegions ? 'replace_all' : mode;

  const singleLabel = !isAppending
    ? `仅替换当前选中区域（区域 ${regionIndex + 1}）`
    : reachedMaxRegions
      ? '追加为新区域（已达 20 框上限）'
      : '追加为新区域（保留旧框）';
  const replaceAllLabel = existingRegionCount >= 2 ? '整组替换为本次单框' : '替换为本次单框';

  const handleRadioKeyDown = (e: KeyboardEvent<HTMLButtonElement>, current: RecropSaveMode) => {
    if (disabled) return;
    if (
      e.key !== 'ArrowLeft' &&
      e.key !== 'ArrowRight' &&
      e.key !== 'ArrowUp' &&
      e.key !== 'ArrowDown'
    ) {
      return;
    }
    e.preventDefault();
    const next: RecropSaveMode = current === 'single' ? 'replace_all' : 'single';
    if (next === 'single' && singleDisabled) return;
    onModeChange(next);
    if (next === 'single') {
      singleRef.current?.focus();
    } else {
      replaceAllRef.current?.focus();
    }
  };

  return (
    <div
      role="radiogroup"
      aria-label="作答切片保存模式"
      data-slot="recrop-mode-toggle"
      className="flex flex-wrap items-center justify-between gap-2 rounded-[5px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/70 px-3 py-2 text-xs"
    >
      <span className="shrink-0 font-medium text-[var(--ink-secondary)]">
        本题已有 {existingRegionCount} 个区域，保存方式：
      </span>
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          ref={singleRef}
          type="button"
          role="radio"
          aria-checked={effectiveMode === 'single'}
          tabIndex={!singleDisabled && effectiveMode === 'single' ? 0 : -1}
          disabled={singleDisabled}
          onClick={() => onModeChange('single')}
          onKeyDown={(e) => handleRadioKeyDown(e, 'single')}
          className={cn(
            'inline-flex min-h-[30px] max-sm:min-h-[40px] items-center rounded-[4px] border px-2.5 text-xs font-medium transition-colors cursor-pointer disabled:pointer-events-none disabled:opacity-50',
            effectiveMode === 'single'
              ? 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
              : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
            FOCUS_RING,
          )}
        >
          {singleLabel}
        </button>
        <button
          ref={replaceAllRef}
          type="button"
          role="radio"
          aria-checked={effectiveMode === 'replace_all'}
          tabIndex={effectiveMode === 'replace_all' || singleDisabled ? 0 : -1}
          disabled={disabled}
          onClick={() => onModeChange('replace_all')}
          onKeyDown={(e) => handleRadioKeyDown(e, 'replace_all')}
          className={cn(
            'inline-flex min-h-[30px] max-sm:min-h-[40px] items-center gap-1 rounded-[4px] border px-2.5 text-xs font-medium transition-colors cursor-pointer disabled:pointer-events-none disabled:opacity-50',
            effectiveMode === 'replace_all'
              ? 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
              : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
            FOCUS_RING,
          )}
        >
          <ReplaceAll className="h-3.5 w-3.5" />
          {replaceAllLabel}
        </button>
      </div>
    </div>
  );
}
