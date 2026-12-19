import { useEffect, useState } from 'react';
import { AlertTriangle, Crop, LocateFixed, ReplaceAll, Trash2, X } from 'lucide-react';
import type { AnswerRegion } from '@hongbi/schema';
import { cn } from '@/components/ui/utils';

export type RecropSaveMode = 'single' | 'replace_all';

export interface PositionWarningBannerProps {
  warning: string;
  onLocateOriginal?: () => void;
  onRecrop?: () => void;
  className?: string;
}

/**
 * 题目定位异常提示条（「定位待确认」）：
 * 保留原始评分与判定，仅提示切片可能偏框/串题/估算，提供一键定位原卷与手动重框入口。
 */
export function PositionWarningBanner({
  warning,
  onLocateOriginal,
  onRecrop,
  className,
}: PositionWarningBannerProps) {
  return (
    <div
      role="status"
      data-slot="position-warning-banner"
      onClick={(e) => e.stopPropagation()}
      className={cn(
        'flex flex-col gap-2 rounded-[5px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)]/70 px-2.5 py-2 text-xs text-[var(--ink-primary)]',
        className,
      )}
    >
      <div className="flex min-w-0 items-start gap-1.5">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--verdict-review)]" aria-hidden="true" />
        <div className="min-w-0 flex-1 leading-relaxed">
          <span className="mr-1.5 inline-flex items-center rounded-[3px] border border-[var(--verdict-review-border)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--verdict-review)]">
            定位待确认
          </span>
          <span className="break-words text-[11.5px] text-[var(--ink-secondary)]">{warning}</span>
        </div>
      </div>
      {(onLocateOriginal || onRecrop) && (
        <div className="flex flex-wrap items-center gap-1.5 pl-5">
          {onLocateOriginal && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onLocateOriginal();
              }}
              className="inline-flex min-h-[28px] max-sm:min-h-[40px] items-center gap-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--brand)] hover:text-[var(--brand)] cursor-pointer"
            >
              <LocateFixed className="h-3 w-3" />
              核对原卷
            </button>
          )}
          {onRecrop && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onRecrop();
              }}
              className="inline-flex min-h-[28px] max-sm:min-h-[40px] items-center gap-1 rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/75 px-2 text-[11px] font-medium text-[var(--brand-ink)] transition-colors hover:bg-[var(--brand-tint)] cursor-pointer"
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
 * 审卷作答区域管理条：
 * - 展示所有已保存作答区域胶囊（支持点击切换高亮并跳页）；
 * - 每个区域提供显式删除按钮（带二次点击确认，防误删，在途禁用）；
 * - 存在 >=2 个区域时提供「整组重框」一键重置入口。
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
    if (confirmingIndex !== null && confirmingIndex >= regions.length) {
      setConfirmingIndex(null);
    }
  }, [confirmingIndex, regions.length]);

  useEffect(() => {
    if (deletingIndex !== null) {
      setConfirmingIndex(null);
    }
  }, [deletingIndex]);

  if (regions.length === 0) return null;

  const isBusy = disabled || deletingIndex !== null;

  return (
    <div
      data-slot="answer-region-manager"
      onClick={(e) => e.stopPropagation()}
      className={cn(
        'flex flex-wrap items-center justify-between gap-1.5 rounded-[5px] border border-[var(--border-default)]/80 bg-[var(--bg-subtle)]/55 px-2 py-1.5 text-[11px]',
        className,
      )}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="shrink-0 font-medium text-[var(--ink-muted)]">
          作答区域（{regions.length}）
        </span>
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
                className="inline-flex min-h-[26px] max-sm:min-h-[40px] items-center gap-1 px-2 font-mono-data text-[11px] font-medium hover:text-[var(--brand)] disabled:opacity-50 cursor-pointer"
              >
                <span>
                  区域 {idx + 1} · P{region.page}
                  {kindTag}
                </span>
              </button>

              {onDeleteRegion && (
                isConfirming ? (
                  <div className="inline-flex items-center border-l border-[var(--border-default)] bg-[var(--verdict-wrong-tint)]/80">
                    <button
                      type="button"
                      disabled={isBusy}
                      aria-label={`确认删除区域 ${idx + 1}`}
                      onClick={() => {
                        setConfirmingIndex(null);
                        onDeleteRegion(idx);
                      }}
                      className="inline-flex min-h-[26px] max-sm:min-h-[40px] items-center px-2 text-[11px] font-semibold text-[var(--verdict-wrong)] hover:underline disabled:opacity-50 cursor-pointer"
                    >
                      确认删
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      aria-label={`取消删除区域 ${idx + 1}`}
                      onClick={() => setConfirmingIndex(null)}
                      className="inline-flex min-h-[26px] max-sm:min-h-[40px] min-w-[26px] max-sm:min-w-[40px] items-center justify-center border-l border-[var(--border-default)] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] disabled:opacity-50 cursor-pointer"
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
                    className="inline-flex min-h-[26px] max-sm:min-h-[40px] min-w-[26px] max-sm:min-w-[40px] items-center justify-center border-l border-[var(--border-default)] text-[var(--ink-muted)] transition-colors hover:bg-[var(--verdict-wrong-tint)] hover:text-[var(--verdict-wrong)] disabled:opacity-45 cursor-pointer"
                  >
                    <Trash2 className={cn('h-3 w-3', isDeleting && 'animate-pulse')} />
                  </button>
                )
              )}
            </div>
          );
        })}
      </div>

      {regions.length >= 2 && onRecropReplaceAll && (
        <button
          type="button"
          data-slot="recrop-replace-all-btn"
          disabled={isBusy}
          onClick={() => {
            setConfirmingIndex(null);
            onRecropReplaceAll();
          }}
          className="inline-flex min-h-[26px] max-sm:min-h-[40px] shrink-0 items-center gap-1 rounded-[4px] border border-[var(--brand-border)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--brand-ink)] transition-colors hover:bg-[var(--brand-tint)] disabled:opacity-50 cursor-pointer"
        >
          <ReplaceAll className="h-3 w-3" />
          整组重框
        </button>
      )}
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
 * 重框弹窗保存模式切换器（多区域时展示）：
 * 仅替换当前选中区域 vs 整组替换为本次单框（一次性清空旧多框残留）。
 */
export function RecropModeToggle({
  mode,
  onModeChange,
  regionIndex,
  existingRegionCount,
  disabled = false,
}: RecropModeToggleProps) {
  if (existingRegionCount < 2) return null;

  const isEditingExisting = regionIndex < existingRegionCount;
  const singleLabel = isEditingExisting
    ? `仅替换当前选中区域（区域 ${regionIndex + 1}）`
    : '追加为新区域（保留旧框）';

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
          type="button"
          role="radio"
          aria-checked={mode === 'single'}
          disabled={disabled}
          onClick={() => onModeChange('single')}
          className={cn(
            'inline-flex min-h-[30px] max-sm:min-h-[40px] items-center rounded-[4px] border px-2.5 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50',
            mode === 'single'
              ? 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
              : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
          )}
        >
          {singleLabel}
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={mode === 'replace_all'}
          disabled={disabled}
          onClick={() => onModeChange('replace_all')}
          className={cn(
            'inline-flex min-h-[30px] max-sm:min-h-[40px] items-center gap-1 rounded-[4px] border px-2.5 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50',
            mode === 'replace_all'
              ? 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
              : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
          )}
        >
          <ReplaceAll className="h-3.5 w-3.5" />
          整组替换为本次单框
        </button>
      </div>
    </div>
  );
}
