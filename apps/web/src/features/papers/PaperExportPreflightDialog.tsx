import { AlertTriangle, Crop, Download, MapPin } from 'lucide-react';
import {
  Button,
  DialogActionBar,
  ModalDialog,
  cn,
} from '@/components/ui/primitives';
import type {
  PaperExportPreflightIssue,
  PaperExportPreflightResponse,
} from '@/lib/paperExportApi';

export interface PaperExportPreflightDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
  formatLabel: string;
  preflight: PaperExportPreflightResponse | null;
  exporting?: boolean;
  canRecrop?: boolean;
  error?: string;
  onJumpToQuestion: (issue: PaperExportPreflightIssue) => void;
  onConfirmExport: () => void;
}

export function PaperExportPreflightDialog({
  open,
  onOpenChange,
  onCloseAutoFocus,
  formatLabel,
  preflight,
  exporting = false,
  canRecrop = true,
  error,
  onJumpToQuestion,
  onConfirmExport,
}: PaperExportPreflightDialogProps) {
  const issues = preflight?.issues ?? [];

  return (
    <ModalDialog
      open={open}
      preventClose={exporting}
      onCloseAutoFocus={onCloseAutoFocus}
      onOpenChange={(next) => {
        if (!next && exporting) return;
        onOpenChange(next);
      }}
      title="导出前缺图检查"
      description={`即将导出「${formatLabel}」，检测到部分题目同时缺少原图裁剪与可用矢量图。`}
      widthClass="max-w-xl"
      footer={
        <DialogActionBar error={error}>
          <Button
            type="button"
            variant="secondary"
            className="min-h-[40px]"
            disabled={exporting}
            loading={exporting}
            onClick={onConfirmExport}
          >
            <Download className="h-3.5 w-3.5" />
            仍继续导出
          </Button>
          <Button
            type="button"
            variant="primary"
            className="min-h-[40px]"
            disabled={exporting}
            onClick={() => onOpenChange(false)}
          >
            先返回补图
          </Button>
        </DialogActionBar>
      }
    >
      <div data-slot="paper-export-preflight" className="space-y-3">
        <div className="flex items-start gap-2.5 rounded-[6px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-3 py-2.5 text-xs text-[var(--ink-primary)]">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--verdict-review)]" />
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="font-semibold text-[var(--verdict-review)]">
              检测到 {issues.length} 处配图缺失
            </p>
            <p className="leading-relaxed text-[var(--ink-secondary)]">
              已有原图或矢量图的题目会自动打包进 <code className="font-mono-data">figures/</code> 目录；建议先补全下方缺图题再导出，避免成卷空白。
            </p>
          </div>
        </div>

        <ul
          data-slot="preflight-issue-list"
          className="max-h-[46vh] divide-y divide-[var(--border-default)] overflow-y-auto rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)]"
        >
          {issues.map((issue, idx) => {
            const supportsDirectRecrop =
              canRecrop &&
              (issue.target === 'stem' ||
                issue.target === 'option' ||
                issue.target === 'part_option');
            const actionLabel = supportsDirectRecrop
              ? '去重框该题'
              : issue.target === 'part'
                ? '去定位该问'
                : '去定位该题';

            return (
              <li
                key={`${issue.paperQuestionId}-${issue.target}-${issue.optionKey ?? ''}-${issue.partId ?? ''}-${idx}`}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono-data text-xs font-semibold text-[var(--ink-primary)]">
                      第 {issue.no} 题
                    </span>
                    {issue.partNo && (
                      <span className="rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-1.5 py-0 font-mono-data text-[11px] font-medium text-[var(--ink-secondary)]">
                        小问 {issue.partNo}
                      </span>
                    )}
                    {issue.optionKey && (
                      <span className="rounded-[3px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-1.5 py-0 font-mono-data text-[11px] font-medium text-[var(--brand-ink)]">
                        选项 {issue.optionKey}
                      </span>
                    )}
                  </div>
                  <p className="break-words text-xs text-[var(--ink-secondary)]">
                    {issue.reason}
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={exporting}
                  className={cn('min-h-[40px] shrink-0 whitespace-nowrap')}
                  onClick={() => onJumpToQuestion(issue)}
                >
                  {supportsDirectRecrop ? (
                    <Crop className="h-3.5 w-3.5 text-[var(--brand)]" />
                  ) : (
                    <MapPin className="h-3.5 w-3.5 text-[var(--brand)]" />
                  )}
                  {actionLabel}
                </Button>
              </li>
            );
          })}
        </ul>
      </div>
    </ModalDialog>
  );
}
