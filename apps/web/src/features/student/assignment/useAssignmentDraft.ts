import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  formatLimitMb,
  getSingleFileLimitBytes,
  MAX_SUBMISSION_BYTES,
  resolveAllowedMime,
  resolveAllowedMimeAsync,
  SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES,
} from '@/lib/files';
import type { AllowedMime } from '@/lib/files';
import { formatSelectedFilesSummary, type StudentScanStatus } from '../studentUi';
import { getStudentAssignmentDraft, setStudentAssignmentDraft } from '../studentDraftCache';

export const MAX_STUDENT_FILES = 20;

export function useAssignmentDraft(currentUserId: string | null, assignmentId: string) {
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const albumInputRef = useRef<HTMLInputElement>(null);
  const pdfInputRef = useRef<HTMLInputElement>(null);
  const noteTextareaRef = useRef<HTMLTextAreaElement>(null);
  const scanAbortRef = useRef<AbortController | null>(null);

  const initialCachedDraft = useMemo(
    () => (currentUserId ? getStudentAssignmentDraft(currentUserId, assignmentId) : null),
    // 仅在初始化/切换作业时读缓存快照
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [assignmentId, currentUserId],
  );

  const [draftFiles, setDraftFiles] = useState<File[]>(() => initialCachedDraft?.files ?? []);
  const [note, setNote] = useState(() => initialCachedDraft?.note ?? '');
  const [noteExpanded, setNoteExpanded] = useState(
    () => Boolean(initialCachedDraft?.note?.trim()),
  );
  const [noteFocused, setNoteFocused] = useState(false);
  const [softKeyboardOpen, setSoftKeyboardOpen] = useState(false);
  const [scannedOriginals, setScannedOriginals] = useState<Map<File, File>>(
    () => initialCachedDraft?.scannedOriginals ?? new Map(),
  );
  const [failedScans, setFailedScans] = useState<Map<File, string>>(
    () => initialCachedDraft?.failedScans ?? new Map(),
  );
  const [formError, setFormError] = useState<string | null>(null);
  const [resubmitExpanded, setResubmitExpanded] = useState(
    () => initialCachedDraft?.resubmitExpanded ?? false,
  );
  const [scanStatus, setScanStatus] = useState<StudentScanStatus>({
    scanning: false,
    completed: 0,
    total: 0,
    failedCount: 0,
    failedPageNumbers: [],
  });

  const hydratedKeyRef = useRef<string | null>(
    currentUserId ? `${currentUserId}:${assignmentId}` : null,
  );

  useEffect(() => {
    if (!currentUserId || !assignmentId) return;
    const key = `${currentUserId}:${assignmentId}`;
    if (hydratedKeyRef.current === key) return;
    hydratedKeyRef.current = key;
    const cached = getStudentAssignmentDraft(currentUserId, assignmentId);
    if (cached) {
      setDraftFiles(cached.files);
      setNote(cached.note);
      setNoteExpanded(Boolean(cached.note.trim()));
      setScannedOriginals(cached.scannedOriginals);
      setFailedScans(cached.failedScans);
      setResubmitExpanded(cached.resubmitExpanded);
    } else {
      setDraftFiles([]);
      setNote('');
      setNoteExpanded(false);
      setScannedOriginals(new Map());
      setFailedScans(new Map());
      setResubmitExpanded(false);
    }
  }, [currentUserId, assignmentId]);

  useEffect(() => {
    if (!currentUserId || !assignmentId) return;
    const key = `${currentUserId}:${assignmentId}`;
    if (hydratedKeyRef.current !== key) return;
    setStudentAssignmentDraft(currentUserId, assignmentId, {
      files: draftFiles,
      note,
      scannedOriginals,
      failedScans,
      resubmitExpanded,
    });
  }, [currentUserId, assignmentId, draftFiles, note, scannedOriginals, failedScans, resubmitExpanded]);

  // #132 移动端软键盘高度缩减监听：弹出输入法时自动退让底部固定阶段栏，防止遮挡输入区
  useEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    if (!vv) return;
    const checkViewport = () => {
      const heightShrink = window.innerHeight - vv.height;
      setSoftKeyboardOpen(heightShrink > 120);
    };
    checkViewport();
    vv.addEventListener('resize', checkViewport);
    return () => {
      vv.removeEventListener('resize', checkViewport);
    };
  }, []);

  const handleScanStatusChange = useCallback((next: StudentScanStatus) => {
    setScanStatus((prev) =>
      prev.scanning === next.scanning &&
      prev.completed === next.completed &&
      prev.total === next.total &&
      prev.failedCount === next.failedCount &&
      prev.failedPageNumbers.join(',') === next.failedPageNumbers.join(',')
        ? prev
        : next,
    );
  }, []);

  const commitValidatedFiles = (validated: Array<{ file: File; mime: AllowedMime }>) => {
    const accepted: File[] = [];
    let totalBytes = draftFiles.reduce((sum, f) => sum + f.size, 0);
    for (const { file, mime } of validated) {
      if (file.size === 0) {
        setFormError(`文件「${file.name || '未命名文件'}」为空`);
        return;
      }
      const isCompressible =
        mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp';
      const maxRawBytes = isCompressible
        ? SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES
        : getSingleFileLimitBytes(mime);
      if (file.size > maxRawBytes) {
        setFormError(
          `文件「${file.name || '未命名文件'}」超过 ${formatLimitMb(maxRawBytes)} MB 单文件限制`,
        );
        return;
      }
      if (!isCompressible && totalBytes + file.size > MAX_SUBMISSION_BYTES) {
        setFormError(
          `所选文件总大小超过 ${formatLimitMb(MAX_SUBMISSION_BYTES)} MB 限制，请压缩或拆分后上传`,
        );
        return;
      }
      totalBytes += file.size;
      accepted.push(file);
    }

    setDraftFiles((prev) => {
      if (prev.length + accepted.length > MAX_STUDENT_FILES) {
        setFormError(`单次提交最多支持 ${MAX_STUDENT_FILES} 个文件`);
        return prev;
      }
      return [...prev, ...accepted];
    });
  };

  const appendFiles = (incoming: FileList | null) => {
    if (!incoming || incoming.length === 0) return;
    setFormError(null);
    const selected = Array.from(incoming);
    const syncResolved = selected.map((file) => ({ file, mime: resolveAllowedMime(file) }));
    if (syncResolved.every((item) => item.mime !== null)) {
      commitValidatedFiles(syncResolved as Array<{ file: File; mime: AllowedMime }>);
      return;
    }
    void (async () => {
      const resolved: Array<{ file: File; mime: AllowedMime }> = [];
      for (const item of syncResolved) {
        const mime = item.mime ?? (await resolveAllowedMimeAsync(item.file));
        if (!mime) {
          setFormError(
            `不支持的文件格式「${item.file.name || '未命名文件'}」，仅支持 PDF、JPG、PNG、WebP、HEIC`,
          );
          return;
        }
        resolved.push({ file: item.file, mime });
      }
      commitValidatedFiles(resolved);
    })();
  };

  const moveDraftFile = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= draftFiles.length) return;
    setDraftFiles((prev) => {
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      copy.splice(target, 0, item);
      return copy;
    });
  };

  const removeDraftFile = (index: number) => {
    setDraftFiles((prev) => prev.filter((_, idx) => idx !== index));
    setFormError(null);
  };

  const fileSummary = useMemo(() => formatSelectedFilesSummary(draftFiles), [draftFiles]);
  const isNoteVisible = noteExpanded || Boolean(note.trim());
  const isStageBarRetreated = noteFocused || softKeyboardOpen;

  return {
    cameraInputRef, albumInputRef, pdfInputRef, noteTextareaRef, scanAbortRef,
    draftFiles, setDraftFiles, appendFiles, moveDraftFile, removeDraftFile, fileSummary,
    scannedOriginals, setScannedOriginals, failedScans, setFailedScans,
    scanStatus, handleScanStatusChange, formError, setFormError,
    note, setNote, noteFocused, setNoteFocused, setNoteExpanded, isNoteVisible,
    resubmitExpanded, setResubmitExpanded, isStageBarRetreated,
  };
}
