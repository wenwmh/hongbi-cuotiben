import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type ExportPdfMode } from '@/lib/api';
import type { useGradeRoute } from './useGradeRoute';
import type { useGradeDialogs } from './useGradeDialogs';
import type { useGradeData } from './useGradeData';

export function useGradePdf(
  route: ReturnType<typeof useGradeRoute>,
  dialogs: ReturnType<typeof useGradeDialogs>,
  data: ReturnType<typeof useGradeData>,
) {
  const {
    submissionId, push, keyboardFocusResultRef, dirtyResultIdsRef, setPendingLeaveTarget,
    sameQuestionFocusRef,
  } = route;
  const { setPdfMenuOpen } = dialogs;
  const { submission, isCurrentSubmission } = data;

  const [pdfPreviewOpen, setPdfPreviewOpen] = useState(false);
  const [pdfPreviewMode, setPdfPreviewMode] = useState<ExportPdfMode>('compact');
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(null);
  const [pdfLoading, setPdfLoading] = useState(false);
  const pdfUrlRef = useRef<string | null>(null);
  const pdfAbortRef = useRef<AbortController | null>(null);
  const pdfReqIdRef = useRef(0);
  const submissionIdRef = useRef(submissionId);
  submissionIdRef.current = submissionId;
  const mountedRef = useRef(true);

  const closePdfPreview = useCallback(() => {
    pdfReqIdRef.current += 1;
    pdfAbortRef.current?.abort();
    pdfAbortRef.current = null;
    if (pdfUrlRef.current) {
      URL.revokeObjectURL(pdfUrlRef.current);
      pdfUrlRef.current = null;
    }
    setPdfPreviewUrl(null);
    setPdfLoading(false);
    setPdfPreviewOpen(false);
  }, []);

  // 切换答卷（路由仅变更 submissionId）时立即中止在途 PDF 请求、释放旧 Blob URL 并关闭抽屉，杜绝串显上一位学生的 PDF
  useEffect(() => {
    keyboardFocusResultRef.current = null;
    dirtyResultIdsRef.current.clear();
    setPendingLeaveTarget(null);
    if (sameQuestionFocusRef.current && sameQuestionFocusRef.current.submissionId !== submissionId) {
      sameQuestionFocusRef.current = null;
    }
    closePdfPreview();
  }, [submissionId, closePdfPreview]);

  // 卸载时中止未完成请求并释放 PDF Blob URL
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pdfReqIdRef.current += 1;
      pdfAbortRef.current?.abort();
      pdfAbortRef.current = null;
      if (pdfUrlRef.current) {
        URL.revokeObjectURL(pdfUrlRef.current);
        pdfUrlRef.current = null;
      }
    };
  }, []);

  const triggerGuardedPdf = (action: 'preview' | 'download', mode: ExportPdfMode) => {
    if (!isCurrentSubmission || !submission) return;
    if (dirtyResultIdsRef.current.size > 0) {
      setPdfMenuOpen(false);
      setPendingLeaveTarget({ kind: 'pdf', action, mode });
      return;
    }
    if (action === 'preview') {
      void openPdfPreview(mode);
    } else {
      setPdfMenuOpen(false);
      void api
        .downloadSubmissionPdf(submission.id, submission.label, mode)
        .catch((err) => push((err as Error).message, 'error'));
    }
  };

  const openPdfPreview = async (mode: ExportPdfMode = 'compact') => {
    if (!isCurrentSubmission || !submission) return;
    const targetSubId = submission.id;
    pdfAbortRef.current?.abort();
    const controller = new AbortController();
    pdfAbortRef.current = controller;
    const reqId = ++pdfReqIdRef.current;
    setPdfPreviewMode(mode);
    setPdfPreviewOpen(true);
    setPdfLoading(true);
    try {
      const blob = await api.fetchSubmissionPdfBlob(targetSubId, controller.signal, mode);
      // 响应返回时若已卸载、切换答卷、关闭或被更新请求取代，直接丢弃，绝不泄漏或串显 Blob URL
      if (!mountedRef.current || pdfReqIdRef.current !== reqId || submissionIdRef.current !== targetSubId) return;
      if (pdfUrlRef.current) URL.revokeObjectURL(pdfUrlRef.current);
      const url = URL.createObjectURL(blob);
      pdfUrlRef.current = url;
      setPdfPreviewUrl(url);
    } catch (err) {
      if (
        controller.signal.aborted ||
        !mountedRef.current ||
        pdfReqIdRef.current !== reqId ||
        submissionIdRef.current !== targetSubId
      ) {
        return;
      }
      push((err as Error).message, 'error');
      setPdfPreviewOpen(false);
    } finally {
      if (mountedRef.current && pdfReqIdRef.current === reqId && submissionIdRef.current === targetSubId) {
        setPdfLoading(false);
      }
    }
  };

  return {
    pdfPreviewOpen, setPdfPreviewOpen, pdfPreviewMode, pdfPreviewUrl, pdfLoading, closePdfPreview,
    triggerGuardedPdf, openPdfPreview,
  };
}
