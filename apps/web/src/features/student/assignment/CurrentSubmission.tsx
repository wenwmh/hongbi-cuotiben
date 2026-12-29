import { RefreshCw } from 'lucide-react';
import type { StudentAssignmentDetailView } from '@hongbi/schema';
import { formatDateTime } from '@/lib/format';
import { Button, cn } from '@/components/ui/primitives';
import type { OpenLightbox } from './AssignmentSpec';
import type { AssignmentUpload } from './useAssignmentUpload';
import { SubmittedFiles } from './SubmittedFiles';

export function CurrentSubmission({ detail, openLightbox, upload, showUploadForm }: {
  detail: StudentAssignmentDetailView;
  openLightbox: OpenLightbox;
  upload: AssignmentUpload;
  showUploadForm: boolean;
}) {
  if (!detail.submission) return null;
  const { isSubmitting } = upload;
  const { scanStatus, resubmitExpanded, setResubmitExpanded, setFormError } = upload.draft;

  return (
    <section
      className={cn(
        'py-5',
        showUploadForm && 'border-b border-[var(--border-default)]',
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-display text-[15px] font-semibold text-[var(--ink-primary)]">
            当前已交答卷（第 {detail.submission.revision} 次提交）
          </h2>
          <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
            交卷时间：{formatDateTime(detail.submission.submittedAt)}
          </p>
        </div>
        <Button
          variant={resubmitExpanded ? 'ghost' : 'secondary'}
          size="sm"
          disabled={isSubmitting || scanStatus.scanning}
          onClick={() => {
            setResubmitExpanded((v) => !v);
            setFormError(null);
          }}
          className="min-h-[44px] sm:min-h-[34px] rounded-[4px]"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          {resubmitExpanded ? '收起改交表单' : '重新上传并改交'}
        </Button>
      </div>

      {detail.submission.note && (
        <p className="mt-2.5 border-l border-[var(--border-default)] pl-3 text-xs text-[var(--ink-secondary)]">
          我的留言：{detail.submission.note}
        </p>
      )}

      <SubmittedFiles
        detail={detail}
        openLightbox={openLightbox}
        label="放大查看已交答卷"
        className="mt-3"
      />
    </section>
  );
}
