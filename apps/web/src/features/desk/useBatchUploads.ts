import { useUploadSession, type UploadContext } from './useUploadSession';
import { useAnswerSources } from './useAnswerSources';
import { useUploadExecution } from './useUploadExecution';

export function useBatchUploads(context: UploadContext) {
  const session = useUploadSession(context);
  const sources = useAnswerSources(context, session);
  const executeUploads = useUploadExecution(context, session);
  const {
    pendingDrafts, setPendingDrafts, confirmOpen, setConfirmOpen, importSummary, setImportSummary,
    uploadAbortRef, uploadQueueRef, uploading, uploadPaused, setUploadPaused, uploadStage,
    uploadStatusText, lastReport, failedDrafts, uploadLock, reportDismissed, setReportDismissed,
    rosterQuery, onlineSubmittedStudentIds, isExistingStudentConflict, duplicatePendingStudentIds,
    hasUnresolvedRow,
  } = session;
  return {
    pendingDrafts, setPendingDrafts, confirmOpen, setConfirmOpen, importSummary, setImportSummary,
    uploadAbortRef, uploadQueueRef, uploading, uploadPaused, setUploadPaused, uploadStage,
    uploadStatusText, lastReport, failedDrafts, uploadLock, reportDismissed, setReportDismissed,
    rosterQuery, onlineSubmittedStudentIds, isExistingStudentConflict, duplicatePendingStudentIds,
    hasUnresolvedRow,
    ...sources,
    executeUploads,
  };
}
