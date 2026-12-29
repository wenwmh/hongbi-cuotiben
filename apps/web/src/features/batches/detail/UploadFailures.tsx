import { RotateCw, X } from 'lucide-react';
import { Button, Card } from '@/components/ui/primitives';
import { IconButton } from '@/components/ui/icon-button';
import type { useAnswerImport } from './useAnswerImport';

export function UploadFailures({ uploads }: {
  uploads: ReturnType<typeof useAnswerImport>;
}) {
  const {
    setPendingDrafts, setConfirmOpen, uploading, lastReport, failedDrafts, reportDismissed,
    setReportDismissed,
  } = uploads;
  return (
    <>
      {((lastReport && lastReport.some((r) => !r.ok) && !reportDismissed) || failedDrafts.length > 0) && (
        <Card className="border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)]/50 p-3.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-[var(--verdict-wrong)]">
              有 {failedDrafts.length} 份答卷尚未上传成功（已保留原文件与学生绑定）
            </span>
            <div className="flex items-center gap-2">
              {failedDrafts.length > 0 && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={uploading}
                  onClick={() => {
                    setPendingDrafts(failedDrafts);
                    setConfirmOpen(true);
                  }}
                >
                  <RotateCw className="h-3 w-3" />
                  重试失败项（{failedDrafts.length}）
                </Button>
              )}
              {lastReport && !reportDismissed && (
                <IconButton
                  aria-label="收起失败详情"
                  tooltip="仅收起提示详情（保留失败项供重试）"
                  onClick={() => setReportDismissed(true)}
                >
                  <X className="h-3.5 w-3.5" />
                </IconButton>
              )}
            </div>
          </div>
          {lastReport && !reportDismissed && lastReport.some((r) => !r.ok) && (
            <ul className="mt-1.5 space-y-1">
              {lastReport.map((r, i) => (
                <li key={i} className="flex justify-between gap-3">
                  <span>{r.label}</span>
                  <span className={r.ok ? 'text-[var(--verdict-correct)]' : 'text-[var(--verdict-wrong)]'}>
                    {r.message}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}
    </>
  );
}
