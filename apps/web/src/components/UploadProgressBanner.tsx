import { X } from 'lucide-react';
import { cn } from './ui/primitives';

export type UploadProgressStage =
  | { phase: 'preparing'; done: number; total: number }
  | { phase: 'uploading'; percent: number; label?: string };

export interface UploadProgressBannerProps {
  stage: UploadProgressStage | null;
  ariaLabel?: string;
  onCancel?: () => void;
  className?: string;
  slot?: string;
}

export function UploadProgressBanner({
  stage,
  ariaLabel = '文件上传进度',
  onCancel,
  className,
  slot = 'upload-progress-banner',
}: UploadProgressBannerProps) {
  if (!stage) return null;

  const percent =
    stage.phase === 'preparing'
      ? Math.min(100, Math.max(0, Math.round((stage.done / Math.max(1, stage.total)) * 100)))
      : Math.min(100, Math.max(0, Math.round(stage.percent)));

  const statusText =
    stage.phase === 'preparing'
      ? `正在预处理文件（${stage.done}/${stage.total}）…`
      : stage.label
        ? percent >= 100
          ? `${stage.label} · 正在保存…`
          : `${stage.label} · ${percent}%`
        : percent >= 100
          ? '文件已发送，正在保存…'
          : `正在上传 ${percent}%`;

  // 仅在阶段切换时变更播报文本，避免每 1% 进度刷新刷屏屏幕阅读器
  const livePhaseAnnouncement =
    stage.phase === 'preparing'
      ? '正在预处理文件'
      : percent >= 100
        ? '文件已发送，正在保存'
        : stage.label
          ? `正在上传：${stage.label}`
          : '正在上传文件';

  return (
    <div
      data-slot={slot}
      className={cn(
        'space-y-1.5 rounded-[4px] border-l-2 border-[var(--brand)] bg-[var(--brand-tint)]/65 px-3.5 py-2.5',
        className,
      )}
    >
      <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {livePhaseAnnouncement}
      </span>
      <div className="flex items-center justify-between gap-2 text-xs font-medium text-[var(--brand-ink)]">
        <span className="min-w-0 truncate">{statusText}</span>
        <div className="flex shrink-0 items-center gap-2">
          <span className="font-mono-data text-[11px] tabular-nums">{percent}%</span>
          {onCancel && (
            <button
              type="button"
              onClick={onCancel}
              aria-label="取消上传"
              className="inline-flex items-center gap-0.5 rounded-[3px] border border-[var(--brand-border)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--verdict-wrong)] hover:text-[var(--verdict-wrong)] max-sm:min-h-[40px] max-sm:px-3 cursor-pointer"
            >
              <X className="h-3 w-3" />
              取消
            </button>
          )}
        </div>
      </div>
      <div
        role="progressbar"
        aria-label={ariaLabel}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="h-1.5 w-full overflow-hidden rounded-[2px] bg-[var(--bg-surface)]"
      >
        <div
          className="h-full bg-[var(--brand)] transition-[width] duration-150 ease-out"
          style={{ width: `${Math.max(4, percent)}%` }}
        />
      </div>
    </div>
  );
}
