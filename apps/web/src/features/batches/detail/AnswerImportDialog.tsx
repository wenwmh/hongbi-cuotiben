import { ClassAnswerImportConfirmModal } from '../ClassAnswerImportConfirmModal';
import type { useAnswerImport } from './useAnswerImport';
import type { LoadedBatch } from './useBatchDetail';

export function AnswerImportDialog({ detail, uploads }: {
  detail: LoadedBatch;
  uploads: ReturnType<typeof useAnswerImport>;
}) {
  const { assignmentReady, batch } = detail;
  const {
    pendingDrafts, setPendingDrafts, confirmOpen, setConfirmOpen, importSummary, setImportSummary,
    uploading, uploadLock, rosterQuery, onlineSubmittedStudentIds, isExistingStudentConflict,
    buildDraftsFromEntries, duplicatePendingStudentIds, hasUnresolvedRow, executeUploads,
  } = uploads;
  return (
    <ClassAnswerImportConfirmModal
      open={confirmOpen}
      locked={uploading || uploadLock.locked}
      canSubmit={assignmentReady && !hasUnresolvedRow}
      onCancel={() => {
        setPendingDrafts([]);
        setImportSummary(null);
        setConfirmOpen(false);
      }}
      onSubmit={executeUploads}
      pendingDrafts={pendingDrafts}
      setPendingDrafts={setPendingDrafts}
      importSummary={importSummary}
      hasClass={Boolean(batch.classId)}
      students={rosterQuery.data ?? []}
      onlineSubmittedStudentIds={onlineSubmittedStudentIds}
      duplicatePendingStudentIds={duplicatePendingStudentIds}
      isExistingStudentConflict={isExistingStudentConflict}
      buildDraftsFromEntries={buildDraftsFromEntries}
    />
  );
}
