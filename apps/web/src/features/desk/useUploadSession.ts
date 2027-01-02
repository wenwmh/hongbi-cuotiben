import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { type ClassAnswerImportSummary } from '@/lib/classAnswerImport';
import { type PreparedMultipartFile } from '@/lib/multipartUpload';
import type { UploadProgressStage } from '@/components/UploadProgressBanner';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { UploadQueueController } from '../batches/classAnswerUploadQueue';
import { type PendingSubmissionDraft } from '../batches/ClassAnswerImportConfirmModal';
import type { BatchDetail } from '@hongbi/schema';
import type { RefObject } from 'react';
import type { useBatchAssignment } from '../batches/useBatchAssignment';

export interface UploadReportItem {
  label: string;
  ok: boolean;
  message: string;
}

export interface UploadContext {
  batchId?: string;
  batch?: BatchDetail;
  assignmentDetail: ReturnType<typeof useBatchAssignment>['assignmentDetail'];
  assignmentReady: boolean;
  overlayOpen: boolean;
  uploadDropzoneRef: RefObject<HTMLDivElement | null>;
}

export function useUploadSession({ batch, assignmentDetail }: UploadContext) {
  const submissions = batch?.submissions ?? [];
  const uploadingRef = useRef(false);

  // 上传确认清单（支持「每文件一份卷」或「多张照片合并为一份卷」）
  const [pendingDrafts, setPendingDrafts] = useState<PendingSubmissionDraft[]>([]);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [importSummary, setImportSummary] = useState<ClassAnswerImportSummary | null>(null);
  const uploadPayloads = useRef(new Map<string, {
    requestId: string;
    label: string;
    studentId: string | null;
    files: PreparedMultipartFile[];
  }>());
  const uploadAbortRef = useRef<AbortController | null>(null);
  const uploadQueueRef = useRef<UploadQueueController | null>(null);
  const mountedRef = useRef(true);
  const [uploading, setUploading] = useState(false);
  const [uploadPaused, setUploadPaused] = useState(false);
  const [uploadStage, setUploadStage] = useState<UploadProgressStage | null>(null);
  const [uploadStatusText, setUploadStatusText] = useState<string | null>(null);
  const [lastReport, setLastReport] = useState<UploadReportItem[] | null>(null);
  const [failedDrafts, setFailedDrafts] = useState<PendingSubmissionDraft[]>([]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
    };
  }, []);

  const uploadLock = useSubmitLock();

  const [reportDismissed, setReportDismissed] = useState(false);
  const rosterQuery = useQuery({
    queryKey: ['class', batch?.classId, 'students'],
    queryFn: () => api.listClassStudents(batch!.classId!),
    enabled: Boolean(batch?.classId),
  });

  const existingSubmissionsByStudent = useMemo(() => {
    const map = new Map<string, (typeof submissions)[number][]>();
    for (const s of submissions) {
      if (!s.studentId) continue;
      const list = map.get(s.studentId) ?? [];
      list.push(s);
      map.set(s.studentId, list);
    }
    return map;
  }, [submissions]);

  const onlineSubmittedStudentIds = useMemo(
    () =>
      new Set(
        (assignmentDetail?.roster ?? [])
          .filter((r) => r.state !== 'not_submitted')
          .map((r) => r.studentId),
      ),
    [assignmentDetail?.roster],
  );

  const existingStudentIds = useMemo(
    () => new Set([...existingSubmissionsByStudent.keys(), ...onlineSubmittedStudentIds]),
    [existingSubmissionsByStudent, onlineSubmittedStudentIds],
  );

  const isExistingStudentConflict = (studentId: string, draftLocalId?: string) => {
    if (!studentId) return false;
    const existing = existingSubmissionsByStudent.get(studentId);
    const reqId = draftLocalId ? uploadPayloads.current.get(draftLocalId)?.requestId : undefined;
    if (onlineSubmittedStudentIds.has(studentId)) {
      if (reqId && existing?.length && existing.every((s) => s.requestId === reqId)) {
        return false;
      }
      return true;
    }
    if (!existing?.length) return false;
    if (!reqId) return true;
    return existing.some((s) => s.requestId !== reqId);
  };

  const duplicatePendingStudentIds = useMemo(() => {
    const counts = new Map<string, number>();
    for (const d of pendingDrafts) {
      if (d.studentId) counts.set(d.studentId, (counts.get(d.studentId) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [sid, n] of counts) if (n > 1) dups.add(sid);
    return dups;
  }, [pendingDrafts]);

  const hasUnresolvedRow = useMemo(
    () =>
      pendingDrafts.some(
        (d) =>
          Boolean(d.blockedReason) ||
          (batch?.classId && !d.studentId && !d.confirmedUnbound && !(d.createMissingStudent && d.label.trim().length > 0)) ||
          (d.studentId &&
            (duplicatePendingStudentIds.has(d.studentId) || isExistingStudentConflict(d.studentId, d.localId))),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pendingDrafts, batch?.classId, duplicatePendingStudentIds, existingSubmissionsByStudent, onlineSubmittedStudentIds],
  );

  return {
    uploadingRef, pendingDrafts, setPendingDrafts, confirmOpen, setConfirmOpen, importSummary,
    setImportSummary, uploadPayloads, uploadAbortRef, uploadQueueRef, mountedRef, uploading, setUploading,
    uploadPaused, setUploadPaused, uploadStage, setUploadStage, uploadStatusText, setUploadStatusText,
    lastReport, setLastReport, failedDrafts, setFailedDrafts, uploadLock, reportDismissed,
    setReportDismissed, rosterQuery, onlineSubmittedStudentIds, existingStudentIds,
    isExistingStudentConflict, duplicatePendingStudentIds, hasUnresolvedRow,
  };
}

export type UploadSession = ReturnType<typeof useUploadSession>;
