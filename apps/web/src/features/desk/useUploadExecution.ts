import { newRequestId } from '@/lib/requestId';
import { useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '@/lib/api';
import { stripExtension } from '@/lib/files';
import { defaultMergedLabel } from '@/lib/classAnswerImport';
import { prepareMultipartFiles } from '@/lib/multipartUpload';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import { useToast } from '@/app/providers';
import { runClassAnswerUploadQueue, UploadQueueController } from '../batches/classAnswerUploadQueue';
import { type PendingSubmissionDraft } from '../batches/ClassAnswerImportConfirmModal';
import { ensureRosterStudentsByName } from './resolveInlineStudents';
import type { UploadContext, UploadSession, UploadReportItem } from './useUploadSession';

export function useUploadExecution({ batch, batchId, assignmentReady }: UploadContext, session: UploadSession) {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const {
    uploadingRef, pendingDrafts, setPendingDrafts, setConfirmOpen, importSummary, setImportSummary,
    uploadPayloads, uploadAbortRef, uploadQueueRef, mountedRef, uploading, setUploading, setUploadPaused,
    setUploadStage, setUploadStatusText, setLastReport, setFailedDrafts, uploadLock, setReportDismissed,
    hasUnresolvedRow,
  } = session;

  // 一步创建答卷并自动入队开始批改；按每个文件的稳定 sourceId 精确更新失败池，绝不误清或漏清
  const executeUploads = async () => {
    if (!assignmentReady || !batchId || uploading || uploadingRef.current || !pendingDrafts.length || hasUnresolvedRow) return;
    if (!uploadLock.acquire()) return;
    uploadingRef.current = true;
    const startedEpoch = getSessionEpoch();
    uploadAbortRef.current?.abort();
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    const queueController = new UploadQueueController();
    uploadQueueRef.current = queueController;
    try {
      const initialQueue = [...pendingDrafts];
      let queue = initialQueue;
      const preFailed: PendingSubmissionDraft[] = [];
      const inlineNames = batch?.classId
        ? initialQueue.filter((r) => !r.frozen && !r.studentId && r.createMissingStudent && r.label.trim()).map((r) => r.label.trim())
        : [];
      if (batch?.classId && inlineNames.length > 0) {
        const { idByName, errorByName } = await ensureRosterStudentsByName(batch.classId, inlineNames, queryClient).catch((err) => {
          push(`自动录入新学生失败：${(err as Error).message}`, 'error');
          throw err;
        });
        queue = [];
        for (const r of initialQueue) {
          if (!r.frozen && !r.studentId && r.createMissingStudent && r.label.trim()) {
            const key = r.label.trim().toLowerCase();
            const stu = idByName.get(key);
            if (stu) queue.push({ ...r, studentId: stu.id, createMissingStudent: false, confirmedUnbound: false });
            else preFailed.push({ ...r, matchNote: errorByName.get(key) || '未能自动建档，请手动确认' });
          } else {
            queue.push(r);
          }
        }
      }
      const maxConcurrency = batch?.classId || importSummary ? 3 : 1;
      const submittedSourceIds = new Set<string>();
      const reportByIndex = new Map<number, UploadReportItem>();
      const failureByLocalId = new Map<string, unknown>();
      const submissionCreatedByLocalId = new Set<string>();
      setConfirmOpen(false);
      setUploading(true);
      setUploadPaused(false);
      setUploadStage({ phase: 'preparing', done: 0, total: queue.length });
      setUploadStatusText(
        maxConcurrency > 1
          ? `正在上传并自动启动批改（${queue.length} 份 · 最多并发 ${maxConcurrency} 份）`
          : `正在上传并自动启动批改（${queue.length} 份）`,
      );
      setLastReport(null);
      setReportDismissed(false);
      const failedThisRun: PendingSubmissionDraft[] = [...preFailed];
      let terminatedByCancel = false;
      let terminatedBySessionOrUnmount = false;
      const result = await runClassAnswerUploadQueue(
        queue,
        async (row, i, signal) => {
          if (!mountedRef.current || getSessionEpoch() !== startedEpoch) {
            terminatedBySessionOrUnmount = true;
            controller.abort();
            throw new StaleSessionError();
          }
          const rowLabel = `第 ${i + 1}/${queue.length} 份 · ${row.label}`;
          let frozen = uploadPayloads.current.get(row.localId);
          if (!frozen) {
            const rowFiles = row.entries.map((entry) => entry.file);
            setUploadStage({ phase: 'preparing', done: 0, total: rowFiles.length });
            setUploadStatusText(`正在预处理答卷（${row.label}）`);
            const payloads = await prepareMultipartFiles(rowFiles, {
              signal,
              onProgress: (done, total) => {
                if (!mountedRef.current || getSessionEpoch() !== startedEpoch) return;
                setUploadStage({ phase: 'preparing', done, total });
              },
            });
            if (!mountedRef.current || getSessionEpoch() !== startedEpoch) {
              terminatedBySessionOrUnmount = true;
              controller.abort();
              throw new StaleSessionError();
            }
            signal?.throwIfAborted();
            // 首次真正发送前冻结整组载荷与 requestId；失败重试只复用这份快照。
            frozen = {
              requestId: newRequestId(),
              label: row.label.trim() || stripExtension(rowFiles[0].name),
              studentId: row.studentId || null,
              files: payloads,
            };
            uploadPayloads.current.set(row.localId, frozen);
          }
          setUploadStage({ phase: 'uploading', percent: 0, label: rowLabel });
          setUploadStatusText(`正在上传答卷：${row.label}`);
          const created = await api.createSubmission(
            batchId,
            frozen,
            {
              signal,
              onProgress: (percent) => {
                if (!mountedRef.current || getSessionEpoch() !== startedEpoch) return;
                setUploadStage({ phase: 'uploading', percent, label: rowLabel });
                setUploadStatusText(`正在上传答卷（${percent}%）：${row.label}`);
              },
            },
          );
          if (!mountedRef.current || getSessionEpoch() !== startedEpoch) {
            terminatedBySessionOrUnmount = true;
            controller.abort();
            throw new StaleSessionError();
          }
          if (!created?.id) {
            throw new ApiError(0, '未收到答卷编号，请再次确认上传。');
          }
          submissionCreatedByLocalId.add(row.localId);
          if (created.status === 'failed') {
            await api.runSubmission(created.id, undefined, { signal });
          }
          reportByIndex.set(i, { label: row.label, ok: true, message: '已入队自动批改' });
        },
        {
          concurrency: maxConcurrency,
          signal: controller.signal,
          controller: queueController,
          retry429: { maxRetries: 3, baseDelayMs: 700, maxDelayMs: 5_000 },
          onRetry: (row, _index, retry, delayMs) => {
            if (!mountedRef.current || getSessionEpoch() !== startedEpoch) return;
            setUploadStatusText(`HTTP 429 限流，${row.label} 将在 ${delayMs} ms 后自动重试（第 ${retry} 次）`);
            setUploadStage({ phase: 'uploading', percent: 0, label: `${row.label} · 退避重试 ${retry}/3` });
          },
          onFailure: (row, i, error) => {
            failureByLocalId.set(row.localId, error);
            reportByIndex.set(i, { label: row.label, ok: false, message: (error as Error).message });
            if (error instanceof StaleSessionError || !mountedRef.current || getSessionEpoch() !== startedEpoch) {
              terminatedBySessionOrUnmount = true;
              controller.abort();
            }
          },
        },
      );

      for (let index = 0; index < queue.length; index++) {
        const row = queue[index];
        if (result.succeeded.includes(row)) {
          for (const entry of row.entries) submittedSourceIds.add(entry.sourceId);
          uploadPayloads.current.delete(row.localId);
          continue;
        }
        const frozen = uploadPayloads.current.get(row.localId);
        const error = failureByLocalId.get(row.localId);
        const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined;
        const explicitRejection = typeof status === 'number' && [400, 403, 413, 415, 422].includes(status);
        // 在途取消也可能已落库。只有首次明确拒收的载荷才可丢弃并重新编辑。
        const shouldFreeze =
          Boolean(frozen) &&
          (Boolean(row.frozen) || submissionCreatedByLocalId.has(row.localId) || !explicitRejection);
        if (frozen && !shouldFreeze) {
          uploadPayloads.current.delete(row.localId);
        }
        failedThisRun.push(
          frozen && shouldFreeze
            ? {
                ...row,
                label: frozen.label,
                studentId: frozen.studentId ?? '',
                confirmedUnbound: frozen.studentId === null,
                needsDecision: false,
                matchNote:
                  row.frozen
                    ? row.matchNote
                    : submissionCreatedByLocalId.has(row.localId)
                      ? '答卷已创建但启动批改未确认，已锁定归属、载荷与 requestId 供安全重放'
                      : '结果未知，已锁定归属、载荷与 requestId 供安全重放',
                frozen: true,
              }
            : row,
        );
        if (!reportByIndex.has(index)) {
          reportByIndex.set(index, {
            label: row.label,
            ok: false,
            message: error instanceof Error ? error.message : controller.signal.aborted ? '已暂停或取消，待继续重试' : '上传未完成',
          });
        }
      }
      terminatedByCancel = controller.signal.aborted && !terminatedBySessionOrUnmount;
      const report = queue.map((row, index) =>
        reportByIndex.get(index) ?? { label: row.label, ok: false, message: '上传未完成' },
      );

      uploadingRef.current = false;
      uploadLock.release();
      if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
      if (uploadQueueRef.current === queueController) uploadQueueRef.current = null;
      if (terminatedBySessionOrUnmount || !mountedRef.current || getSessionEpoch() !== startedEpoch) {
        return;
      }
      setUploading(false);
      setUploadPaused(false);
      setUploadStage(null);
      setUploadStatusText(null);
      setPendingDrafts([]);
      setImportSummary(null);
      const queueLocalIds = new Set(queue.map((row) => row.localId));
      setFailedDrafts((prev) => {
        const remainingOld: PendingSubmissionDraft[] = [];
        for (const draft of prev) {
          if (queueLocalIds.has(draft.localId)) continue;
          const left = draft.entries.filter((entry) => !submittedSourceIds.has(entry.sourceId));
          if (left.length === draft.entries.length) {
            remainingOld.push(draft);
          } else if (left.length > 0) {
            remainingOld.push({
              ...draft,
              entries: left,
              label: defaultMergedLabel(left.map((entry) => entry.file)),
            });
          }
        }
        return [...remainingOld, ...failedThisRun];
      });
      setLastReport(report);
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId, 'stats'] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      const okCount = report.filter((r) => r.ok).length;
      const failCount = report.length - okCount;
      if (terminatedByCancel) {
        push(
          okCount > 0
            ? `已取消剩余上传：已成功 ${okCount} 份，未完成答卷已保留在失败清单`
            : '已取消上传，答卷已保留在失败清单供重试',
          'info',
        );
      } else if (failCount === 0) {
        push(`已上传 ${okCount} 份答卷，后台已自动开始整卷批改`, 'success');
      } else {
        push(`上传完成：成功 ${okCount} 份，失败 ${failCount} 份（已保留失败清单供重试）`, 'error');
      }
    } finally {
      uploadingRef.current = false;
      uploadLock.release();
      if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
      if (uploadQueueRef.current === queueController) uploadQueueRef.current = null;
    }
  };
  return executeUploads;
}
