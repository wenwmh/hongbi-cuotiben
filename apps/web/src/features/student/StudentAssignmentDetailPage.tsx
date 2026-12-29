import { StudentSnapshotQuestions } from './StudentSnapshotQuestions';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { studentApi } from '@/lib/studentApi';
import { api } from '@/lib/api';
import { Button, Spinner, cn } from '@/components/ui/primitives';
import { StudentImageLightbox, type LightboxImageItem } from './studentUi';
import { useScorecard } from './assignment/useScorecard';
import { useAssignmentUpload } from './assignment/useAssignmentUpload';
import { AssignmentHeader } from './assignment/AssignmentHeader';
import { AssignmentSpec } from './assignment/AssignmentSpec';
import { CurrentSubmission } from './assignment/CurrentSubmission';
import { AssignmentUploadForm } from './assignment/AssignmentUploadForm';
import { AssignmentStatus } from './assignment/AssignmentStatus';
import { AssignmentScorecard } from './assignment/AssignmentScorecard';
import { UploadDialogs } from './assignment/UploadDialogs';

export function StudentAssignmentDetailPage() {
  const { assignmentId = '' } = useParams<{ assignmentId: string }>();
  const navigate = useNavigate();
  const meQuery = useQuery({
    queryKey: ['me'],
    queryFn: api.me,
    staleTime: 60_000,
    retry: false,
  });
  const currentUserId = meQuery.data?.id ?? null;

  const [lightboxItems, setLightboxItems] = useState<LightboxImageItem[]>([]);
  const [lightboxIndex, setLightboxIndex] = useState(0);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  const detailQuery = useQuery({
    queryKey: ['student', 'assignment', assignmentId],
    queryFn: () => studentApi.getMyAssignment(assignmentId),
    enabled: Boolean(assignmentId),
    refetchInterval: (query) => {
      const st = query.state.data?.state;
      return st === 'submitted' || st === 'grading' || st === 'graded' ? 10_000 : false;
    },
  });

  const detail = detailQuery.data;
  const scorecard = useScorecard(currentUserId, assignmentId, detail);
  const upload = useAssignmentUpload(currentUserId, assignmentId);
  const { isSubmitting, hasDataRouter, setPendingUploadLeaveTo } = upload;
  const { resubmitExpanded, draftFiles, isStageBarRetreated } = upload.draft;

  const openLightbox = (items: LightboxImageItem[], startIndex = 0) => {
    setLightboxItems(items);
    setLightboxIndex(startIndex);
    setLightboxOpen(true);
  };

  if (detailQuery.isLoading) {
    return (
      <div className="mx-auto flex max-w-4xl items-center justify-center py-20 text-sm text-[var(--ink-secondary)]">
        <Spinner className="mr-2" />
        正在加载作业详情…
      </div>
    );
  }

  if (detailQuery.isError || !detail) {
    return (
      <div className="mx-auto max-w-4xl rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-6 py-8 text-center">
        <p className="text-sm text-[var(--verdict-wrong)]">
          无法加载作业详情：{(detailQuery.error as Error | undefined)?.message || '作业不存在'}
        </p>
        <div className="mt-4 flex justify-center gap-2">
          <Button
            variant="secondary"
            className="min-h-[44px] rounded-[4px]"
            onClick={() => navigate('/student/assignments')}
          >
            返回作业列表
          </Button>
          <Button
            variant="brand"
            className="min-h-[44px] rounded-[4px]"
            onClick={() => void detailQuery.refetch()}
          >
            重试
          </Button>
        </div>
      </div>
    );
  }

  const isReturnedWithFeedback = Boolean(scorecard.feedback);
  const isResubmitMode = Boolean(detail.submission && detail.submission.revision >= 1);
  const showUploadForm = detail.canSubmit && (!isResubmitMode || resubmitExpanded);
  const hasStageOneBar = showUploadForm && draftFiles.length > 0;
  const hasAssignmentSpec = Boolean(detail.description || detail.attachments.length > 0);
  const assignmentSpec = hasAssignmentSpec
    ? <AssignmentSpec detail={detail} openLightbox={openLightbox} />
    : null;

  return (
    <div
      className={cn(
        'mx-auto w-full max-w-4xl space-y-3',
        hasStageOneBar && !isStageBarRetreated && 'pb-24 md:pb-4',
      )}
    >
      {/* 桌面 / 平板顶部轻返回条 */}
      <div className="no-print hidden md:flex md:items-center md:justify-between">
        <Link
          to="/student/assignments"
          onClick={(e) => {
            if (isSubmitting && !hasDataRouter) {
              e.preventDefault();
              setPendingUploadLeaveTo('/student/assignments');
            }
          }}
          className="inline-flex min-h-[44px] items-center gap-1.5 py-1 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          返回我的作业
        </Link>
      </div>

      {/* 作业与批阅反馈共用同一张书页 */}
      <article
        data-slot={isReturnedWithFeedback ? 'returned-proof-sheet' : 'assignment-workbook-sheet'}
        className="rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-5 shadow-[var(--shadow-card)] sm:px-9 sm:py-8"
      >
        <AssignmentHeader detail={detail} scorecard={scorecard} />

        <div aria-hidden="true" className="mt-4 border-t border-[var(--border-default)]" />

        {/* 未发还交卷态：老师作业说明与附件直接展开；已发还成绩单态下沉至次级工具栏避免抢占首屏 */}
        {hasAssignmentSpec && !isReturnedWithFeedback && (
          <section className="border-b border-[var(--border-default)] py-4">
            {assignmentSpec}
          </section>
        )}

        {detail.state !== 'returned' && detail.questionSnapshot && detail.questionSnapshot.length > 0 && (
          <StudentSnapshotQuestions questions={detail.questionSnapshot} />
        )}

        {detail.canSubmit && (
          <div>
            {isResubmitMode && (
              <CurrentSubmission
                detail={detail}
                openLightbox={openLightbox}
                upload={upload}
                showUploadForm={showUploadForm}
              />
            )}
            {showUploadForm && (
              <AssignmentUploadForm detail={detail} upload={upload} isResubmitMode={isResubmitMode} />
            )}
          </div>
        )}

        {!detail.canSubmit && detail.state !== 'returned' && (
          <AssignmentStatus
            detail={detail}
            openLightbox={openLightbox}
            fetching={detailQuery.isFetching}
            onRefresh={() => void detailQuery.refetch()}
          />
        )}

        {isReturnedWithFeedback && (
          <AssignmentScorecard
            detail={detail}
            scorecard={scorecard}
            openLightbox={openLightbox}
            assignmentSpec={assignmentSpec}
          />
        )}
      </article>

      <StudentImageLightbox
        items={lightboxItems}
        initialIndex={lightboxIndex}
        open={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
      />

      <UploadDialogs upload={upload} />
    </div>
  );
}
