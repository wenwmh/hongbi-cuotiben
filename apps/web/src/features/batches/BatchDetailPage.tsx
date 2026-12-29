import { useNavigate } from 'react-router-dom';
import { RotateCw, AlertCircle } from 'lucide-react';
import { BatchReport } from '../review/BatchReport';
import { ContentSoftSwap } from '@/components/ui/motion';
import { Button, EmptyState, Spinner } from '@/components/ui/primitives';
import { QuestionLectureDrawer } from './QuestionLectureDrawer';
import { BatchRemediationModal } from './BatchRemediationModal';
import { StudentQuestionMatrix } from './BatchDiagnosticCanvas';
import { BatchHeader } from './detail/BatchHeader';
import { BatchOverview } from './detail/BatchOverview';
import { DraftStandardPanel } from './detail/DraftStandardPanel';
import { AnswerDropzone } from './detail/AnswerDropzone';
import { UploadFailures } from './detail/UploadFailures';
import { BatchTabs } from './detail/BatchTabs';
import { SubmissionList } from './detail/SubmissionList';
import { BatchSummary } from './detail/BatchSummary';
import { QuestionStats } from './detail/QuestionStats';
import { AnswerImportDialog } from './detail/AnswerImportDialog';
import { BatchStrategyDialog } from './detail/BatchStrategyDialog';
import { BatchPaperDialogs } from './detail/BatchPaperDialogs';
import { DraftStandardDialog } from './detail/DraftStandardDialog';
import { CalibrationDialog } from './detail/CalibrationDialog';
import { BatchDeleteDialogs } from './detail/BatchDeleteDialogs';
import { useBatchDetail } from './detail/useBatchDetail';
import { useSubmissionActions } from './detail/useSubmissionActions';
import { useBatchStrategy } from './detail/useBatchStrategy';
import { useBatchPapers } from './detail/useBatchPapers';
import { useDraftStandard } from './detail/useDraftStandard';
import { useCalibration } from './detail/useCalibration';
import { useBatchLecture } from './detail/useBatchLecture';
import { useBatchExports } from './detail/useBatchExports';
import { useAnswerImport } from './detail/useAnswerImport';

export type { BatchRemediation } from '../desk/useBatchRemediation';

export function BatchDetailPage() {
  const navigate = useNavigate();
  const detail = useBatchDetail();
  const actions = useSubmissionActions({ detail });
  const strategy = useBatchStrategy({ detail });
  const papers = useBatchPapers({ detail });
  const draft = useDraftStandard({ detail });
  const calibration = useCalibration({ detail });
  const lecture = useBatchLecture({ detail });
  const downloads = useBatchExports({ detail });
  const {
    activeTab, batchQuery, statsQuery, remediation, assignmentDetail, assignmentActions, batch,
    gate, submissions,
  } = detail;
  const { deleteSubTarget, deleteBatchOpen } = actions;
  const { strategyOpen } = strategy;
  const { linkPaperOpen, promoteModalOpen } = papers;
  const { draftEditorOpen } = draft;
  const { calibrateTarget } = calibration;
  const { lectureOpen, setLectureOpen, lectureInitialKey } = lecture;
  const { exportMenuOpen } = downloads;
  const overlayOpen =
    strategyOpen || draftEditorOpen || linkPaperOpen || promoteModalOpen ||
    Boolean(calibrateTarget) || deleteBatchOpen || Boolean(deleteSubTarget) || exportMenuOpen ||
    lectureOpen || remediation.open || assignmentActions.editOpen || assignmentActions.deleteOpen ||
    assignmentActions.returnModalOpen;

  const uploads = useAnswerImport({ detail, overlayOpen });

  if (batchQuery.isLoading) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-[var(--ink-muted)]">
        <Spinner className="mr-2" />
        正在加载阅卷任务…
      </div>
    );
  }

  if (batchQuery.isError || !batch) {
    return (
      <div className="p-8">
        <EmptyState
          icon={<AlertCircle className="h-6 w-6 text-[var(--verdict-wrong)]" />}
          title="无法加载阅卷任务"
          description={(batchQuery.error as Error)?.message ?? '任务不存在或无访问权限'}
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button variant="primary" onClick={() => void batchQuery.refetch()}>
                <RotateCw className="h-3.5 w-3.5" />
                重新加载
              </Button>
              <Button variant="secondary" onClick={() => navigate('/batches')}>
                返回阅卷台
              </Button>
            </div>
          }
        />
      </div>
    );
  }

  const loaded = { ...detail, batch };

  return (
    <div className="teacher-assessment flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* 顶部任务栏（与下方 max-w-[1240px] 内容体严格同轴对齐） */}
      <BatchHeader detail={loaded} actions={actions} strategy={strategy} papers={papers} downloads={downloads} />
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[1240px] space-y-5 px-4 py-5 sm:px-6">
          <BatchOverview detail={loaded} actions={actions} papers={papers} lecture={lecture} />
          <DraftStandardPanel detail={loaded} papers={papers} draft={draft} />
          <AnswerDropzone detail={loaded} uploads={uploads} />
          <UploadFailures uploads={uploads} />
          <BatchTabs detail={loaded} />
          <ContentSoftSwap swapKey={activeTab}>
            {activeTab === 'matrix' ? (
              <StudentQuestionMatrix
                batchId={batch.id}
                submissions={submissions}
                stats={statsQuery.data ?? []}
              />
            ) : activeTab === 'submissions' ? (
              <SubmissionList detail={loaded} actions={actions} uploads={uploads} />
            ) : (
              <div className="space-y-4">
                {gate && <BatchReport batchId={batch.id} gate={gate} />}
                <BatchSummary detail={loaded} lecture={lecture} />
                <QuestionStats detail={loaded} calibration={calibration} lecture={lecture} />
              </div>
            )}
          </ContentSoftSwap>
        </div>
      </div>
      <AnswerImportDialog detail={loaded} uploads={uploads} />
      <BatchStrategyDialog detail={loaded} strategy={strategy} />
      <BatchPaperDialogs detail={loaded} papers={papers} />
      <DraftStandardDialog draft={draft} />
      <CalibrationDialog detail={loaded} calibration={calibration} />
      <BatchDeleteDialogs detail={loaded} actions={actions} />
      {/* 课堂讲评模式抽屉 */}
      <QuestionLectureDrawer
        open={lectureOpen}
        onOpenChange={setLectureOpen}
        batchId={batch.id}
        batchTitle={batch.title}
        remediation={remediation}
        initialQuestionKey={lectureInitialKey}
      />
      {remediation.open && (
        <BatchRemediationModal
          key={batch.id}
          batch={batch}
          remediation={remediation}
          className={assignmentDetail?.className}
        />
      )}
    </div>
  );
}
