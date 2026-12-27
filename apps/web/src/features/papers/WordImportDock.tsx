import { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  FileText,
  RotateCw,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import type { DocxImportResponse } from '@/lib/api';
import { CollapseMotion } from '@/components/ui/motion';
import { Button, cn } from '@/components/ui/primitives';

export interface WordImportJobPayload {
  title: string;
  subject: string;
  docxFile: File;
  answerDocxFile: File | null;
  useAi: boolean;
  promptTemplateId: string | null;
  omitPromptTemplate: boolean;
}

export interface WordImportJobState {
  id: number;
  payload: WordImportJobPayload;
  status: 'running' | 'done' | 'error' | 'cancelled';
  startedAt: number;
  error?: string;
  result?: DocxImportResponse;
}

export function WordImportDock({
  job,
  onCancel,
  onRetry,
  onReopenConfig,
  onOpenPaper,
  onDismiss,
}: {
  job: WordImportJobState | null;
  onCancel: () => void;
  onRetry: () => void;
  onReopenConfig: () => void;
  onOpenPaper: (paperId: string) => void;
  onDismiss: () => void;
}) {
  const [elapsedSec, setElapsedSec] = useState(0);

  const isRunning = job?.status === 'running';
  const startedAt = job?.startedAt ?? 0;

  useEffect(() => {
    if (!isRunning || !startedAt) {
      setElapsedSec(0);
      return;
    }
    setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    const timer = window.setInterval(() => {
      setElapsedSec(Math.max(1, Math.floor((Date.now() - startedAt) / 1000)));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isRunning, startedAt]);

  const stageIdx = elapsedSec >= 2 ? 1 : 0;
  const displayName = job?.payload.title.trim() || job?.payload.docxFile.name || 'Word 试卷';

  return (
    <CollapseMotion open={Boolean(job)}>
      {job && (
        <div
          data-slot="word-import-dock"
          role="status"
          aria-live="polite"
          className={cn(
            'mb-4 rounded-[6px] border px-4 py-3 text-xs shadow-2xs transition-colors',
            job.status === 'done'
              ? 'border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)]/75'
              : job.status === 'error'
                ? 'border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)]/75'
                : job.status === 'cancelled'
                  ? 'border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)]/75'
                  : 'border-[var(--brand-border)] bg-[var(--bg-surface)]',
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <div className="mt-0.5 shrink-0">
                {job.status === 'done' ? (
                  <CheckCircle2 className="h-4 w-4 text-[var(--verdict-correct)]" />
                ) : job.status === 'error' ? (
                  <AlertCircle className="h-4 w-4 text-[var(--verdict-wrong)]" />
                ) : (
                  <FileText
                    className={cn(
                      'h-4 w-4',
                      job.status === 'cancelled' ? 'text-[var(--verdict-review)]' : 'text-[var(--brand)]',
                    )}
                  />
                )}
              </div>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="truncate font-medium text-[var(--ink-primary)]">
                    {job.status === 'running'
                      ? `正在后台导入「${displayName}」`
                      : job.status === 'done'
                        ? `「${job.result?.paper.title ?? displayName}」已导入完成`
                        : job.status === 'cancelled'
                          ? `已取消导入「${displayName}」`
                          : `「${displayName}」导入失败`}
                  </span>
                  {job.status === 'running' && (
                    <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
                      {job.payload.useAi ? 'AI 智能拆题' : '本地快速拆题'}
                      {elapsedSec > 0 ? ` · ${elapsedSec}s` : ''}
                    </span>
                  )}
                </div>

                {job.status === 'running' && (
                  <>
                    <p className="text-[11px] text-[var(--ink-secondary)]">
                      {stageIdx === 0
                        ? '1/2 正在解析 Word 公式（OMML → LaTeX）与内嵌高清配图，期间可自由浏览题库与试卷…'
                        : job.payload.useAi
                          ? '2/2 正在智能识别层级题号、知识点与采分点，完成后提示前往校题…'
                          : '2/2 正在按题号规则入库并绑定配图，即将完成…'}
                    </p>
                    <div className="h-1 w-full max-w-md overflow-hidden rounded-full bg-[var(--border-default)]">
                      <div
                        className={cn(
                          'hb-progress-shimmer relative h-full rounded-full bg-[var(--brand)] transition-[width] duration-500',
                          stageIdx === 0 ? 'w-[38%]' : 'w-[78%]',
                        )}
                      />
                    </div>
                  </>
                )}

                {job.status === 'done' && job.result && (
                  <p className="text-[11px] text-[var(--ink-secondary)]">
                    共解析 {job.result.stats.questionCount} 题
                    {job.result.stats.mathCount > 0 || job.result.stats.imageCount > 0
                      ? ` · ${job.result.stats.mathCount} 处公式 · ${job.result.stats.imageCount} 张原图`
                      : ''}
                    {job.result.stats.notice ? ` · ${job.result.stats.notice}` : ''}
                  </p>
                )}

                {job.status === 'cancelled' && (
                  <p className="text-[11px] text-[var(--ink-secondary)]">
                    已中止请求并保留原文件「{job.payload.docxFile.name}」，可随时一键重试或重新调整参数。
                  </p>
                )}

                {job.status === 'error' && (
                  <p className="text-[11px] text-[var(--verdict-wrong)]">
                    {job.error || '导入失败，请稍后重试'}（已保留原文件「{job.payload.docxFile.name}」）
                  </p>
                )}
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {job.status === 'running' && (
                <Button size="sm" variant="secondary" className="max-sm:min-h-[40px]" onClick={onCancel}>
                  取消导入
                </Button>
              )}
              {(job.status === 'error' || job.status === 'cancelled') && (
                <>
                  <Button size="sm" variant="ghost" className="max-sm:min-h-[40px]" onClick={onReopenConfig}>
                    <SlidersHorizontal className="h-3.5 w-3.5" />
                    调整参数
                  </Button>
                  <Button size="sm" variant="brand" className="max-sm:min-h-[40px]" onClick={onRetry}>
                    <RotateCw className="h-3.5 w-3.5" />
                    一键重试
                  </Button>
                </>
              )}
              {job.status === 'done' && job.result && (
                <Button
                  size="sm"
                  variant="brand"
                  className="max-sm:min-h-[40px]"
                  onClick={() => onOpenPaper(job.result!.paper.id)}
                >
                  前往校题
                  <ArrowRight className="h-3.5 w-3.5" />
                </Button>
              )}
              {job.status !== 'running' && (
                <button
                  type="button"
                  aria-label="收起 Word 导入提示"
                  onClick={onDismiss}
                  className="inline-flex h-7 w-7 max-sm:min-h-[40px] max-sm:min-w-[40px] items-center justify-center rounded-[4px] text-[var(--ink-muted)] transition-colors hover:bg-black/5 hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </CollapseMotion>
  );
}
