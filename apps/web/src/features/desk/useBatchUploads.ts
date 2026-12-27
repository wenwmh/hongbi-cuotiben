import { newRequestId } from '@/lib/requestId';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '@/lib/api';

import {
  extractClipboardImageFiles,
  resolveAllowedMime,
  stripExtension,
  validateFileGroup,
  validateUploadFile,
} from '@/lib/files';
import {
  analyzeClassAnswerImport,
  defaultMergedLabel,
  matchRosterStudent,
  readClassAnswerDataTransfer,
  readClassAnswerSources,
  type ClassAnswerImportSummary,
  type ClassAnswerSourceRead,
} from '@/lib/classAnswerImport';
import { prepareMultipartFiles, type PreparedMultipartFile } from '@/lib/multipartUpload';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import type { UploadProgressStage } from '@/components/UploadProgressBanner';
import { hasBlockingShortcutOverlay, isTextEntryShortcutTarget } from '@/lib/shortcuts';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';
import {
  runClassAnswerUploadQueue,
  UploadQueueController,
} from '../batches/classAnswerUploadQueue';
import {
  type DraftFileEntry,
  type PendingSubmissionDraft,
} from '../batches/ClassAnswerImportConfirmModal';

import type { BatchDetail } from '@hongbi/schema';
import type { RefObject } from 'react';
import type { useBatchAssignment } from '../batches/useBatchAssignment';

type GroupStudentMatch<T extends { id: string; username: string }> =
  | { kind: 'unique'; student: T }
  | { kind: 'conflict'; names: string[] }
  | { kind: 'partial_unmatched'; matchedName: string }
  | { kind: 'ambiguous'; candidates: T[] }
  | { kind: 'none' };

/** 逐一校验整组所有文件：仅当组内全部文件均唯一匹配到同一位学生时才允许自动绑定 */
function resolveGroupStudentMatch<T extends { id: string; username: string }>(
  files: File[],
  students: T[],
): GroupStudentMatch<T> {
  if (!files.length) return { kind: 'none' };
  const matches = files.map((file) => matchRosterStudent(file.name, students));
  const uniqueMap = new Map<string, T>();
  let anyNone = false;
  let firstAmbiguous: T[] | null = null;
  for (const m of matches) {
    if (m.kind === 'unique') uniqueMap.set(m.student.id, m.student);
    else if (m.kind === 'confirm') firstAmbiguous ??= m.candidates;
    else anyNone = true;
  }
  if (uniqueMap.size > 1) {
    return { kind: 'conflict', names: [...uniqueMap.values()].map((s) => s.username) };
  }
  if (firstAmbiguous) {
    return { kind: 'ambiguous', candidates: firstAmbiguous };
  }
  if (uniqueMap.size === 1) {
    const student = [...uniqueMap.values()][0];
    if (anyNone) return { kind: 'partial_unmatched', matchedName: student.username };
    return { kind: 'unique', student };
  }
  return { kind: 'none' };
}

interface UploadReportItem {
  label: string;
  ok: boolean;
  message: string;
}

let draftSeq = 1;

interface UploadContext {
  batchId?: string;
  batch?: BatchDetail;
  assignmentDetail: ReturnType<typeof useBatchAssignment>['assignmentDetail'];
  assignmentReady: boolean;
  overlayOpen: boolean;
  uploadDropzoneRef: RefObject<HTMLDivElement | null>;
}

export function useBatchUploads({
  batchId, batch, assignmentDetail, assignmentReady, overlayOpen, uploadDropzoneRef,
}: UploadContext) {
  const queryClient = useQueryClient();
  const { push } = useToast();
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

  // 构建草稿列表：每个文件携带稳定的 sourceId，班级模式严格校验组内全部文件指向同一学生
  const buildDraftsFromEntries = (
    entries: DraftFileEntry[],
    mode: 'auto' | 'single' | 'per_file',
  ): PendingSubmissionDraft[] => {
    const students = rosterQuery.data ?? [];
    const rosterReady = !batch?.classId || (rosterQuery.isSuccess && !rosterQuery.isFetching);
    const pdfCount = entries.filter((e) => resolveAllowedMime(e.file) === 'application/pdf').length;
    const allImages = pdfCount === 0;

    let groups: DraftFileEntry[][] = [];

    if (mode === 'single') {
      groups = [entries];
    } else if (mode === 'per_file') {
      groups = entries.map((e) => [e]);
    } else if (!batch?.classId) {
      // 自由批改：一次上传多张纯图片（或单文件）默认合并为 1 份多页整卷，直接全部交给 AI 整卷批改；
      // 只有一次选择多份 PDF 时才默认拆为多份独立答卷
      groups = allImages || entries.length === 1 ? [entries] : entries.map((e) => [e]);
    } else if (rosterReady) {
      // 班级模式：同名学生多张照片自动合并为同一份多页答卷；若全为图片且无任何匹配，也默认合并为 1 份整卷减少重复选择
      const byStudent = new Map<string, DraftFileEntry[]>();
      const unmatched: DraftFileEntry[] = [];
      for (const entry of entries) {
        const m = matchRosterStudent(entry.file.name, students);
        if (m.kind === 'unique') {
          const list = byStudent.get(m.student.id) ?? [];
          list.push(entry);
          byStudent.set(m.student.id, list);
        } else {
          unmatched.push(entry);
        }
      }
      if (byStudent.size === 0 && allImages && unmatched.length > 1) {
        groups = [unmatched];
      } else {
        for (const list of byStudent.values()) groups.push(list);
        for (const entry of unmatched) groups.push([entry]);
      }
    } else {
      groups = allImages && entries.length > 1 ? [entries] : entries.map((e) => [e]);
    }

    return groups.map((group) => {
      const groupFiles = group.map((e) => e.file);
      const id = `d_${draftSeq++}`;

      if (!batch?.classId) {
        return {
          localId: id,
          entries: group,
          label: defaultMergedLabel(groupFiles),
          studentId: '',
          confirmedUnbound: true,
          matchNote: group.length > 1 ? `整卷合并（共 ${group.length} 个文件一次交由 AI）` : '整卷直批（上传即开始）',
          needsDecision: false,
        };
      }
      if (!rosterReady) {
        return {
          localId: id,
          entries: group,
          label: defaultMergedLabel(groupFiles),
          studentId: '',
          confirmedUnbound: false,
          matchNote: '班级名册尚未加载完成，请手动指定学生或勾选不绑定',
          needsDecision: true,
        };
      }

      const match = resolveGroupStudentMatch(groupFiles, students);
      if (match.kind === 'unique') {
        const alreadyExists = existingStudentIds.has(match.student.id);
        const isOnlineSubmitted = onlineSubmittedStudentIds.has(match.student.id);
        return {
          localId: id,
          entries: group,
          label: match.student.username,
          studentId: alreadyExists ? '' : match.student.id,
          confirmedUnbound: false,
          matchNote: alreadyExists
            ? isOnlineSubmitted
              ? `该学生（${match.student.username}）已交在线作业，请直接在名册送批或改选其他学生`
              : `该学生（${match.student.username}）已有答卷，请改选其他学生或勾选不绑定`
            : group.length > 1
              ? `已自动归并同一学生的 ${group.length} 个文件：${match.student.username}`
              : `已精确匹配：${match.student.username}`,
          needsDecision: alreadyExists,
          matchKind: 'unique',
        };
      }
      if (match.kind === 'conflict') {
        return {
          localId: id,
          entries: group,
          label: defaultMergedLabel(groupFiles),
          studentId: '',
          confirmedUnbound: false,
          matchNote: `包含不同学生的文件（${match.names.join('、')}），请拆分为多份答卷或手动确认归属`,
          needsDecision: true,
          matchKind: 'confirm',
        };
      }
      if (match.kind === 'partial_unmatched') {
        return {
          localId: id,
          entries: group,
          label: defaultMergedLabel(groupFiles),
          studentId: '',
          confirmedUnbound: false,
          matchNote: `仅部分文件匹配到 ${match.matchedName}，其余页未识别归属，请手动确认`,
          needsDecision: true,
          matchKind: 'none',
        };
      }
      if (match.kind === 'ambiguous') {
        return {
          localId: id,
          entries: group,
          label: defaultMergedLabel(groupFiles),
          studentId: '',
          confirmedUnbound: false,
          matchNote: `匹配到多名候选学生（${match.candidates.map((c) => c.username).join('、')}），请手动确认`,
          needsDecision: true,
          matchKind: 'confirm',
        };
      }
      return {
        localId: id,
        entries: group,
        label: defaultMergedLabel(groupFiles),
        studentId: '',
        confirmedUnbound: false,
        matchNote: '未匹配到班级学生，请手动选择或勾选不绑定',
        needsDecision: true,
        matchKind: 'none',
      };
    });
  };

  // 准备批量上传清单（保留严格边界匹配 + 未决行必须确认）
  const prepareFiles = (rawFiles: FileList | File[], mode: 'auto' | 'single' | 'per_file' = 'auto'): number => {
    if (uploading || uploadingRef.current) {
      push('正在上传上一批文件，请稍候', 'info');
      return 0;
    }
    const files = Array.from(rawFiles);
    if (!files.length) return 0;

    const validEntries: DraftFileEntry[] = [];
    const rejected: string[] = [];
    for (const f of files) {
      if (!resolveAllowedMime(f)) {
        const check = validateUploadFile(f);
        rejected.push(
          check.ok ? `不支持的文件格式「${f.name || '未命名文件'}」` : check.error,
        );
        continue;
      }
      validEntries.push({ sourceId: `f_${draftSeq++}`, file: f });
    }
    if (rejected.length) {
      push(`已忽略 ${rejected.length} 个不支持的文件：${rejected[0]}`, 'error');
    }
    if (!validEntries.length) return 0;

    const drafts = buildDraftsFromEntries(validEntries, mode);
    let groupError: string | undefined;
    const checkedDrafts: PendingSubmissionDraft[] = drafts.map((draft) => {
      const result = validateFileGroup(draft.entries.map((e) => e.file));
      if (result.ok) return draft;
      groupError ??= result.error;
      return { ...draft, blockedReason: result.error };
    });
    if (groupError) push(groupError, 'error');
    if (!checkedDrafts.length) return 0;

    setImportSummary(null);
    setPendingDrafts(checkedDrafts);
    setConfirmOpen(true);
    return checkedDrafts.reduce((sum, d) => sum + d.entries.length, 0);
  };

  const acceptImportedSources = (read: ClassAnswerSourceRead): number => {
    if (read.errors.length) push(read.errors[0], 'error');
    if (read.warnings.length) push(read.warnings[0], 'info');
    const rosterLoaded = !batch?.classId || (rosterQuery.isSuccess && !rosterQuery.isFetching);
    if (!rosterLoaded) {
      push('班级名册尚未加载完成，请稍后重试 ZIP / 文件夹导入', 'info');
      return 0;
    }
    const students = rosterQuery.data ?? [];
    const analysis = analyzeClassAnswerImport(read.files, students, {
      skippedFiles: read.skippedFiles,
    });
    setImportSummary(analysis.summary);
    if (!analysis.groups.length) {
      if (!read.errors.length) {
        push(
          read.skippedFiles > 0
            ? `未发现可导入答卷，已跳过 ${read.skippedFiles} 个文件`
            : '未发现可导入的 JPG、PNG 或 PDF 答卷',
          'error',
        );
      }
      return 0;
    }

    const drafts: PendingSubmissionDraft[] = analysis.groups.map((group) => {
      const groupFiles = group.files.map((entry) => entry.file);
      const entries: DraftFileEntry[] = group.files.map((entry) => ({
        sourceId: `f_${draftSeq++}`,
        file: entry.file,
      }));
      const localId = `d_${draftSeq++}`;
      const blockedReason = group.blockedReasons.join('；') || undefined;
      if (!batch?.classId) {
        return {
          localId,
          entries,
          label: group.sourceKind === 'directory' ? group.sourceName : defaultMergedLabel(groupFiles),
          studentId: '',
          confirmedUnbound: true,
          matchNote: groupFiles.length > 1
            ? `已按目录聚合为 ${groupFiles.length} 页整卷`
            : '整卷直批（上传即开始）',
          needsDecision: false,
          matchKind: 'unique',
          blockedReason,
        };
      }
      if (group.match.kind === 'unique') {
        const student = group.match.student;
        const alreadyExists = existingStudentIds.has(student.id);
        const isOnlineSubmitted = onlineSubmittedStudentIds.has(student.id);
        return {
          localId,
          entries,
          label: group.sourceName || student.username,
          studentId: alreadyExists ? '' : student.id,
          confirmedUnbound: false,
          matchNote: alreadyExists
            ? isOnlineSubmitted
              ? `该学生（${student.username}）已交在线作业，请改选其他学生或勾选不绑定`
              : `该学生（${student.username}）已有答卷，请改选其他学生或勾选不绑定`
            : `${group.match.basis === 'exact' ? '已精确匹配' : '去空白/前缀清洗后匹配'}：${student.username}${groupFiles.length > 1 ? `（${groupFiles.length} 页已聚合）` : ''}`,
          needsDecision: alreadyExists,
          matchKind: 'unique',
          blockedReason,
        };
      }
      if (group.match.kind === 'confirm') {
        const names = group.match.candidates.map((candidate) => candidate.username);
        return {
          localId,
          entries,
          label: group.sourceName,
          studentId: '',
          confirmedUnbound: false,
          matchNote: `${
            group.match.reason === 'fuzzy'
              ? `同音近形候选：${names.join('、')}`
              : `存在歧义候选：${names.join('、')}`
          }，请老师手动确认`,
          needsDecision: true,
          matchKind: 'confirm',
          blockedReason,
        };
      }
      return {
        localId,
        entries,
        label: group.sourceName,
        studentId: '',
        confirmedUnbound: false,
        matchNote: group.sourceKind === 'directory'
          ? `目录「${group.sourceName}」未匹配到班级学生，请手动选择或确认不绑定`
          : '未匹配到班级学生，请手动选择或勾选不绑定',
        needsDecision: true,
        matchKind: 'none',
        blockedReason,
      };
    });
    setPendingDrafts(drafts);
    setConfirmOpen(true);
    return drafts.reduce((sum, draft) => sum + draft.entries.length, 0);
  };

  const prepareZipFile = async (file: File) => {
    const read = await readClassAnswerSources([file]);
    acceptImportedSources(read);
  };

  const prepareDroppedSources = async (transfer: DataTransfer) => {
    const entries = Array.from(transfer.items ?? []).map((item) =>
      (item as DataTransferItem & {
        webkitGetAsEntry?: () => { isDirectory?: boolean } | null;
      }).webkitGetAsEntry?.(),
    );
    const hasDirectoryOrZip =
      entries.some((entry) => Boolean(entry?.isDirectory)) ||
      Array.from(transfer.files).some((file) => file.name.toLowerCase().endsWith('.zip'));
    if (!hasDirectoryOrZip) {
      prepareFiles(transfer.files, 'auto');
      return;
    }
    const read = await readClassAnswerDataTransfer(transfer);
    acceptImportedSources(read);
  };

  // 用 ref 始终持有最新 batch/roster/草稿状态，杜绝冷启动首屏闭包陈旧导致班级批改被误判为自由批改
  const pasteHandlerRef = useRef<(e: ClipboardEvent) => void>(() => {});
  pasteHandlerRef.current = (e: ClipboardEvent) => {
    if (e.defaultPrevented || !assignmentReady) return;
    // 任意弹窗/抽屉/菜单打开或处于上传提交流程中时，直接忽略全局粘贴，防止误触或篡改上传核对清单
    if (
      uploading ||
      uploadingRef.current ||
      confirmOpen ||
      overlayOpen ||
      hasBlockingShortcutOverlay()
    ) {
      return;
    }

    const inUploadDropzone =
      e.target instanceof Node && Boolean(uploadDropzoneRef.current?.contains(e.target));
    if (
      !inUploadDropzone &&
      (isTextEntryShortcutTarget(e.target) || isTextEntryShortcutTarget(document.activeElement))
    ) {
      return;
    }

    const imgs = extractClipboardImageFiles(e.clipboardData);
    if (!imgs.length) return;
    e.preventDefault();
    if (!batch || (batch.classId && rosterQuery.isLoading)) {
      push('正在加载批次与班级名册，请稍后再粘贴', 'info');
      return;
    }
    const accepted = prepareFiles(imgs, 'auto');
    if (accepted > 0) {
      push(`已从剪贴板读取 ${accepted} 页截图`, 'success');
    }
  };

  useEffect(() => {
    const listener = (e: ClipboardEvent) => pasteHandlerRef.current(e);
    window.addEventListener('paste', listener);
    return () => window.removeEventListener('paste', listener);
  }, []);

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
          (batch?.classId && !d.studentId && !d.confirmedUnbound) ||
          (d.studentId &&
            (duplicatePendingStudentIds.has(d.studentId) || isExistingStudentConflict(d.studentId, d.localId))),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pendingDrafts, batch?.classId, duplicatePendingStudentIds, existingSubmissionsByStudent, onlineSubmittedStudentIds],
  );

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
    const queue = [...pendingDrafts];
    // 全班/压缩包/文件夹导入启用受控并发；旧版自由模式手动批量上传保持逐份，兼容中途取消边界。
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
    const failedThisRun: PendingSubmissionDraft[] = [];
    let terminatedByCancel = false;
    let terminatedBySessionOrUnmount = false;

    try {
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

  return {
    pendingDrafts, setPendingDrafts, confirmOpen, setConfirmOpen,
    importSummary, setImportSummary, uploadAbortRef, uploadQueueRef,
    uploading, uploadPaused, setUploadPaused, uploadStage,
    uploadStatusText, lastReport, failedDrafts, uploadLock,
    reportDismissed, setReportDismissed, rosterQuery, onlineSubmittedStudentIds,
    isExistingStudentConflict, buildDraftsFromEntries, prepareFiles, acceptImportedSources,
    prepareZipFile, prepareDroppedSources, duplicatePendingStudentIds, hasUnresolvedRow,
    executeUploads,
  };
}
