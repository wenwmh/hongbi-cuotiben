import { Clock3, Lock, RefreshCw } from 'lucide-react';
import type { StudentAssignmentDetailView } from '@hongbi/schema';
import { formatDateTime } from '@/lib/format';
import { Button, cn } from '@/components/ui/primitives';
import type { OpenLightbox } from './AssignmentSpec';
import { SubmittedFiles } from './SubmittedFiles';

export function AssignmentStatus({ detail, openLightbox, fetching, onRefresh }: {
  detail: StudentAssignmentDetailView;
  openLightbox: OpenLightbox;
  fetching: boolean;
  onRefresh: () => void;
}) {
  return (
    <section className="pt-5">
      {detail.state === 'not_submitted' ? (
        <div className="flex items-start gap-3 py-2">
          <Lock className="mt-0.5 h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
          <div>
            <p className="font-display text-sm font-semibold text-[var(--ink-primary)]">
              该作业已截止关闭
            </p>
            <p className="mt-1 text-xs leading-relaxed text-[var(--ink-secondary)]">
              当前作业未提交且已关闭交卷通道。如需补交，请联系任课老师重新开放作业。
            </p>
          </div>
        </div>
      ) : (
        <div className="space-y-5">
          <div className="flex flex-wrap items-start justify-between gap-4 rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-4 py-3.5">
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <Clock3 className="mt-0.5 h-4 w-4 shrink-0 text-[var(--ink-primary)]" />
              <div>
                <p className="text-sm font-semibold text-[var(--brand-ink)]">
                  {detail.state === 'submitted'
                    ? '已交卷，等待老师批改'
                    : detail.state === 'grading'
                      ? '老师正在批改中'
                      : '批改已完成，等待老师核对发还'}
                </p>
                <p className="mt-1 text-xs leading-relaxed text-[var(--ink-secondary)]">
                  {detail.submission
                    ? `第 ${detail.submission.revision} 次提交 · 交卷时间 ${formatDateTime(detail.submission.submittedAt)}。页面每 10 秒自动检查发还进度，发还后即可查看批改结果与红笔批注。`
                    : '页面每 10 秒自动检查发还进度，老师核对发还后即可查看批改结果与红笔批注。'}
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={fetching}
              onClick={onRefresh}
              className="min-h-[44px] sm:min-h-[34px] shrink-0 rounded-[4px]"
            >
              <RefreshCw
                className={cn('h-3.5 w-3.5', fetching && 'animate-spin')}
              />
              刷新状态
            </Button>
          </div>

          {detail.submission && (
            <div className="space-y-2.5 border-t border-[var(--border-default)] pt-4">
              <p className="text-[12px] font-medium tracking-[0.12em] text-[var(--ink-muted)]">
                我已提交的原卷（{detail.submission.files.length} 个文件）
              </p>
              {detail.submission.note && (
                <p className="border-l border-[var(--border-default)] pl-3 text-xs text-[var(--ink-secondary)]">
                  我的留言：{detail.submission.note}
                </p>
              )}
              <SubmittedFiles
                detail={detail}
                openLightbox={openLightbox}
                label="放大查看已交原卷"
              />
            </div>
          )}
        </div>
      )}
    </section>
  );
}
