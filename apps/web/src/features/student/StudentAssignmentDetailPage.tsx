import { listStudentMistakes } from '@/lib/mistakesApi';
import { StudentSnapshotQuestions } from './StudentSnapshotQuestions';
import { StudentStudyReviewModal } from './StudentStudyReviewModal';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  Link,
  UNSAFE_DataRouterContext,
  useBlocker,
  useNavigate,
  useParams,
} from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowLeft,
  BookMarked,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock3,
  Download,
  ExternalLink,
  FileText,
  ImagePlus,
  Lock,
  MessageSquarePlus,
  Paperclip,
  Plus,
  RefreshCw,
  Upload,
} from 'lucide-react';
import type { StudentAssignmentDetailView } from '@hongbi/schema';
import {
  studentApi,
  type EnrichedStudentAssignmentFeedbackResult,
  type StudentPdfMode,
} from '@/lib/studentApi';
import { api } from '@/lib/api';
import {
  formatLimitMb,
  getSingleFileLimitBytes,
  MAX_SUBMISSION_BYTES,
  resolveAllowedMime,
  resolveAllowedMimeAsync,
  SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES,
  UPLOAD_LIMIT_HINT,
} from '@/lib/files';
import type { AllowedMime } from '@/lib/files';
import { prepareMultipartFiles } from '@/lib/multipartUpload';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import {
  formatDateTime,
  formatScore,
  getErrorTagMeta,
  getVerdictMeta,
} from '@/lib/format';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { Button, FormError, Spinner, Textarea, cn } from '@/components/ui/primitives';
import { RecoverableErrorCard } from '@/components/ui/recoverable-error';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { CollapseMotion, ContentSoftSwap } from '@/components/ui/motion';
import { MathText } from '@/components/MathText';
import { SafeImage } from '@/components/SafeImage';
import { AnswerSlicePreview, CompositeQuestionView } from '@/components/CompositeQuestionView';
import { UploadProgressBanner } from '@/components/UploadProgressBanner';
import type { UploadProgressStage } from '@/components/UploadProgressBanner';
import { useToast } from '@/app/providers';
import { useCorrectionSources } from '../mistakes/useCorrectionSources';
import {
  formatDueBadge,
  formatFileSize,
  formatSelectedFilesSummary,
  getStudentAssignmentStateMeta,
  StudentImageLightbox,
  StudentUploadThumbList,
  type LightboxImageItem,
  type StudentScanStatus,
} from './studentUi';
import {
  clearStudentAssignmentDraft,
  getStudentAssignmentDraft,
  setStudentAssignmentDraft,
} from './studentDraftCache';

function UploadLeaveBlocker({
  active,
  onAbortUpload,
}: {
  active: boolean;
  onAbortUpload: () => void;
}) {
  const blocker = useBlocker(active);
  useEffect(() => {
    if (blocker.state === 'blocked' && !active) {
      blocker.proceed();
    }
  }, [blocker, active]);

  return (
    <ConfirmDialog
      open={blocker.state === 'blocked'}
      onOpenChange={(open) => {
        if (!open && blocker.state === 'blocked') blocker.reset();
      }}
      tone="primary"
      title="作业正在上传中，确认离开？"
      description="现在离开将中断本次上传，你已选择的照片与留言草稿仍会保留在本次会话中。"
      cancelLabel="继续等待上传"
      confirmLabel="中断上传并离开"
      onConfirm={() => {
        onAbortUpload();
        if (blocker.state === 'blocked') blocker.proceed();
      }}
    />
  );
}

type StudentAssignmentFeedbackResult = NonNullable<
  StudentAssignmentDetailView['feedback']
>['results'][number];

const MAX_STUDENT_FILES = 20;

type QuestionFilter = 'all' | 'wrong';

export function StudentAssignmentDetailPage() {
  const { assignmentId = '' } = useParams<{ assignmentId: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const submitLock = useSubmitLock();

  const cameraInputRef = useRef<HTMLInputElement>(null);
  const albumInputRef = useRef<HTMLInputElement>(null);
  const pdfInputRef = useRef<HTMLInputElement>(null);
  const noteTextareaRef = useRef<HTMLTextAreaElement>(null);
  const paperViewerTriggerRef = useRef<HTMLButtonElement>(null);
  const returnedSpecTriggerRef = useRef<HTMLButtonElement>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const scanAbortRef = useRef<AbortController | null>(null);
  const hasDataRouter = Boolean(useContext(UNSAFE_DataRouterContext));

  const meQuery = useQuery({
    queryKey: ['me'],
    queryFn: api.me,
    staleTime: 60_000,
    retry: false,
  });
  const currentUserId = meQuery.data?.id ?? null;

  const initialCachedDraft = useMemo(
    () => (currentUserId ? getStudentAssignmentDraft(currentUserId, assignmentId) : null),
    // 仅在初始化/切换作业时读缓存快照
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [assignmentId, currentUserId],
  );

  useEffect(() => () => {
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
  }, []);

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
  const [uploadStage, setUploadStage] = useState<UploadProgressStage | null>(null);
  const [scanStatus, setScanStatus] = useState<StudentScanStatus>({
    scanning: false,
    completed: 0,
    total: 0,
    failedCount: 0,
    failedPageNumbers: [],
  });
  const [rawSubmitConfirmMode, setRawSubmitConfirmMode] = useState<'scanning' | 'failed' | null>(null);
  const [pendingUploadLeaveTo, setPendingUploadLeaveTo] = useState<string | null>(null);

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

  // #133 有失分题时默认聚焦 wrong，满分时默认 all；用户手动切签后保持用户选择
  const [userQuestionFilter, setUserQuestionFilter] = useState<QuestionFilter | null>(null);
  const [paperViewerOpen, setPaperViewerOpen] = useState(false);
  const [returnedSpecOpen, setReturnedSpecOpen] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [pdfDownloading, setPdfDownloading] = useState<StudentPdfMode | null>(null);

  const [lightboxItems, setLightboxItems] = useState<LightboxImageItem[]>([]);
  const [lightboxIndex, setLightboxIndex] = useState(0);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  useEffect(() => {
    setUserQuestionFilter(null);
    setPaperViewerOpen(false);
    setReturnedSpecOpen(false);
    setCurrentPage(1);
  }, [assignmentId]);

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
  const feedback = detail?.feedback ?? null;

  const wrongResults = useMemo(() => {
    if (!feedback) return [];
    return feedback.results.filter(
      (r) => r.verdict !== 'correct' || (r.score !== null && r.score < r.maxScore),
    );
  }, [feedback]);

  const feedbackSummary = useMemo(() => {
    if (!feedback) return { total: 0, correct: 0, wrongOrPartial: 0 };
    const total = feedback.results.length;
    const wrongOrPartial = wrongResults.length;
    return { total, correct: total - wrongOrPartial, wrongOrPartial };
  }, [feedback, wrongResults]);

  const mistakesForScorecardQuery = useQuery({
    queryKey: ['student', 'mistakes', 'scorecard', currentUserId, assignmentId],
    queryFn: () => listStudentMistakes(),
    enabled: Boolean(detail?.state === 'returned' && feedback && wrongResults.length > 0),
    staleTime: 30_000,
  });

  const sources = useCorrectionSources(
    currentUserId, mistakesForScorecardQuery.data, wrongResults.map(result => result.id),
  );
  const correctionPlan = useMemo(() => {
    const allWrongIds = wrongResults.map((r) => r.id);
    if (allWrongIds.length === 0) {
      return {
        pendingCount: 0,
        allCorrected: false,
        queueIds: [] as string[],
        wrongQuestionNosLabel: '',
      };
    }

    const pendingWrongIds = allWrongIds.filter((id) => !sources.complete.has(id));
    const allCorrected = pendingWrongIds.length === 0;
    const queueIds = pendingWrongIds.length > 0 ? pendingWrongIds : allWrongIds;

    const previewNos = wrongResults.slice(0, 8).map((r) => r.questionNo);
    const wrongQuestionNosLabel =
      wrongResults.length > 8
        ? `第 ${previewNos.join('、')} 等 ${wrongResults.length} 题`
        : `第 ${previewNos.join('、')} 题`;

    return {
      pendingCount: pendingWrongIds.length,
      allCorrected,
      queueIds,
      wrongQuestionNosLabel,
    };
  }, [wrongResults, sources.complete]);

  const questionFilter: QuestionFilter =
    userQuestionFilter ?? (feedbackSummary.wrongOrPartial > 0 ? 'wrong' : 'all');

  const visibleResults = useMemo(() => {
    if (!feedback) return [];
    if (questionFilter === 'all') return feedback.results;
    return wrongResults;
  }, [feedback, questionFilter, wrongResults]);

  const submitMutation = useMutation({
    mutationFn: async () => {
      const startedEpoch = getSessionEpoch();
      if (draftFiles.length === 0) {
        throw new Error('请先拍照或选择作业图片 / PDF');
      }
      if (draftFiles.length > MAX_STUDENT_FILES) {
        throw new Error(`单次提交最多包含 ${MAX_STUDENT_FILES} 个文件`);
      }
      uploadAbortRef.current?.abort();
      const controller = new AbortController();
      uploadAbortRef.current = controller;
      setUploadStage({ phase: 'preparing', done: 0, total: draftFiles.length });
      const payloads = await prepareMultipartFiles(draftFiles, {
        maxFiles: MAX_STUDENT_FILES,
        signal: controller.signal,
        onProgress: (done, total) => setUploadStage({ phase: 'preparing', done, total }),
      });
      if (getSessionEpoch() !== startedEpoch) {
        throw new StaleSessionError();
      }
      if (controller.signal.aborted) {
        throw new Error('上传已取消');
      }
      setUploadStage({ phase: 'uploading', percent: 0 });
      const res = await studentApi.submitMyAssignment(
        assignmentId,
        {
          files: payloads,
          note: note.trim(),
        },
        {
          signal: controller.signal,
          onUploadProgress: (percent) => setUploadStage({ phase: 'uploading', percent }),
        },
      );
      if (getSessionEpoch() !== startedEpoch) {
        throw new StaleSessionError();
      }
      return res;
    },
    onSuccess: (res) => {
      if (currentUserId) {
        clearStudentAssignmentDraft(currentUserId, assignmentId);
      }
      setDraftFiles([]);
      setNote('');
      setNoteExpanded(false);
      setScannedOriginals(new Map());
      setFailedScans(new Map());
      setFormError(null);
      setResubmitExpanded(false);
      void queryClient.invalidateQueries({ queryKey: ['student', 'assignment', assignmentId] });
      void queryClient.invalidateQueries({ queryKey: ['student', 'assignments'] });
      push(
        res.revision > 1 ? `已更新为第 ${res.revision} 次提交` : '作业提交成功！',
        'success',
      );
    },
    onError: (err) => {
      if (err instanceof StaleSessionError) return;
      setFormError((err as Error).message || '提交失败，请重试');
    },
    onSettled: () => {
      uploadAbortRef.current = null;
      setUploadStage(null);
      submitLock.release();
    },
  });

  const openLightbox = (items: LightboxImageItem[], startIndex = 0) => {
    setLightboxItems(items);
    setLightboxIndex(startIndex);
    setLightboxOpen(true);
  };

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

  const triggerValidatedSubmit = () => {
    setFormError(null);
    if (draftFiles.length === 0) {
      setFormError('请先拍照或选择至少一张作业图片 / PDF');
      return;
    }
    if (scanStatus.scanning) {
      setRawSubmitConfirmMode('scanning');
      return;
    }
    if (scanStatus.failedCount > 0) {
      setRawSubmitConfirmMode('failed');
      return;
    }
    submitLock.trigger(() => submitMutation.mutate());
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    triggerValidatedSubmit();
  };

  const confirmRawSubmit = () => {
    setRawSubmitConfirmMode(null);
    scanAbortRef.current?.abort();
    scanAbortRef.current = null;
    if (draftFiles.length === 0) return;
    submitLock.trigger(() => submitMutation.mutate());
  };

  const handleDownloadPdf = async (mode: StudentPdfMode) => {
    if (!detailQuery.data || pdfDownloading) return;
    setPdfDownloading(mode);
    try {
      await studentApi.downloadMyAssignmentPdf(detailQuery.data.id, detailQuery.data.title, mode);
    } catch (err) {
      push(`下载红笔批注 PDF 失败：${(err as Error).message}`, 'error');
    } finally {
      setPdfDownloading(null);
    }
  };

  const fileSummary = useMemo(() => formatSelectedFilesSummary(draftFiles), [draftFiles]);
  const isSubmitting = submitLock.locked || submitMutation.isPending;
  const isNoteVisible = noteExpanded || Boolean(note.trim());
  const isStageBarRetreated = noteFocused || softKeyboardOpen;

  useEffect(() => {
    if (!isSubmitting) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isSubmitting]);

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

  const stateMeta = getStudentAssignmentStateMeta(detail.state);
  const dueMeta = formatDueBadge(detail.dueAt, detail.state, detail.canSubmit);
  const isReturnedWithFeedback = detail.state === 'returned' && Boolean(feedback);
  const isLateSubmission = Boolean(detail.submission?.isLate || detail.isLate);

  const attachmentImageItems: LightboxImageItem[] = detail.attachments
    .filter((att) => att.mime.startsWith('image/'))
    .map((att) => ({
      url: studentApi.assignmentAttachmentUrl(detail.id, att.index),
      title: att.name,
    }));

  const submittedImageItems: LightboxImageItem[] = (detail.submission?.files ?? [])
    .filter((f) => f.mime.startsWith('image/'))
    .map((f) => ({
      url: studentApi.myAssignmentFileUrl(detail.id, f.index),
      title: f.name,
    }));

  const isResubmitMode = Boolean(detail.submission && detail.submission.revision >= 1);
  const showUploadForm = detail.canSubmit && (!isResubmitMode || resubmitExpanded);
  const hasStageOneBar = showUploadForm && draftFiles.length > 0;
  const hasAssignmentSpec = Boolean(detail.description || detail.attachments.length > 0);

  const renderAssignmentSpecBlock = () => (
    <div className="space-y-3.5">
      {detail.description && (
        <div>
          <p className="text-[12px] font-medium tracking-[0.12em] text-[var(--ink-muted)]">
            作业要求
          </p>
          <p className="mt-1 whitespace-pre-wrap text-[15px] leading-relaxed text-[var(--ink-primary)]">
            {detail.description}
          </p>
        </div>
      )}

      {detail.attachments.length > 0 && (
        <div>
          <p className="mb-2 text-[12px] font-medium tracking-[0.12em] text-[var(--ink-muted)]">
            老师附件（{detail.attachments.length}）
          </p>
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
            {detail.attachments.map((att) => {
              const url = studentApi.assignmentAttachmentUrl(detail.id, att.index);
              const isImage = att.mime.startsWith('image/');
              if (isImage) {
                const imgIdx = attachmentImageItems.findIndex((x) => x.url === url);
                return (
                  <button
                    key={att.index}
                    type="button"
                    aria-label={`放大查看附件：${att.name}`}
                    onClick={() => openLightbox(attachmentImageItems, Math.max(0, imgIdx))}
                    className="group block overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] text-left transition-colors hover:border-[var(--border-active)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-link)] cursor-zoom-in"
                  >
                    <div className="aspect-[4/3] w-full overflow-hidden bg-[var(--bg-subtle)] p-1">
                      <SafeImage
                        src={url}
                        alt={att.name}
                        compact
                        fallbackLabel="附件加载失败"
                        fallbackClassName="h-full w-full rounded-none border-0"
                        className="h-full w-full object-contain transition-transform duration-200 group-hover:scale-[1.02]"
                      />
                    </div>
                    <div className="border-t border-[var(--border-default)] px-2.5 py-1.5">
                      <p className="truncate text-[12px] font-medium text-[var(--ink-primary)]">
                        {att.name}
                      </p>
                      <p className="font-mono-data tabular-nums text-[12px] text-[var(--ink-muted)]">
                        {formatFileSize(att.bytes)} · 点击放大
                      </p>
                    </div>
                  </button>
                );
              }
              return (
                <a
                  key={att.index}
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex min-h-[48px] items-center gap-2.5 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 transition-colors hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)]"
                >
                  <FileText className="h-5 w-5 shrink-0 text-[var(--ink-primary)]" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium text-[var(--ink-primary)]">
                      {att.name}
                    </p>
                    <p className="font-mono-data tabular-nums text-[12px] text-[var(--ink-muted)]">
                      {formatFileSize(att.bytes)}
                    </p>
                  </div>
                  <ExternalLink className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                </a>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );

  const correctionQueueHref =
    correctionPlan.queueIds.length > 0
      ? `/student/mistakes?assignmentId=${encodeURIComponent(detail.id)}&queue=${encodeURIComponent(correctionPlan.queueIds.join(','))}`
      : `/student/mistakes?assignmentId=${encodeURIComponent(detail.id)}`;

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
          className="inline-flex min-h-[36px] items-center gap-1.5 py-1 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)]"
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
        {/* ==================== 纸眉：作业标题与深墨大号 + 克制朱砂双线落款总分 ==================== */}
        <header className="flex items-start justify-between gap-4 sm:gap-8">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[var(--ink-muted)]">
              <span className="font-medium text-[var(--ink-secondary)]">{detail.className}</span>
              {isReturnedWithFeedback ? (
                <span className="font-medium tracking-[0.06em] text-[var(--brand-ink)]">
                  批改成绩单
                </span>
              ) : (
                <span className="text-[var(--brand-ink)]">{stateMeta.label}</span>
              )}
              {isLateSubmission && (
                <span
                  data-slot="late-submission-badge"
                  className="rounded-[3px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-1.5 py-0 text-[12px] font-medium text-[var(--verdict-review)]"
                >
                  迟交
                </span>
              )}
              {detail.status === 'closed' && !isReturnedWithFeedback && <span>已截止关闭</span>}
            </div>

            <h1 className="mt-1.5 font-display text-xl font-semibold leading-snug text-[var(--ink-primary)] sm:text-[24px]">
              {detail.title}
            </h1>

            {isReturnedWithFeedback && feedback ? (
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--ink-muted)]">
                {feedback.returnedAt && <span>发还于 {formatDateTime(feedback.returnedAt)}</span>}
              </div>
            ) : (
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--ink-muted)]">
                {dueMeta && (
                  <span
                    className={cn(
                      dueMeta.tone === 'wrong' && 'font-medium text-[var(--verdict-wrong)]',
                      dueMeta.tone === 'review' && 'font-medium text-[var(--verdict-review)]',
                    )}
                  >
                    {dueMeta.label}
                  </span>
                )}
                <span>{detail.allowResubmit ? '批改前允许修改重交' : '仅限提交一次'}</span>
              </div>
            )}
          </div>

          {/* #133 深墨大号 tabular-nums 总分 + 克制朱砂双线落款（不用刺眼大红字惩罚低分） */}
          {isReturnedWithFeedback && feedback && (
            <div data-slot="proof-score-stamp" className="shrink-0 text-right">
              <div className="flex items-baseline justify-end gap-1.5">
                <span className="font-mono-data tabular-nums text-[32px] font-semibold leading-none tracking-tight text-[var(--ink-primary)] sm:text-[38px]">
                  {formatScore(feedback.totalScore)}
                </span>
                {feedback.maxScore !== null && (
                  <span className="font-mono-data tabular-nums text-sm text-[var(--ink-muted)]">
                    {' / '}
                    {formatScore(feedback.maxScore)}
                  </span>
                )}
              </div>
              <div aria-hidden="true" className="ml-auto mt-2 w-16 space-y-[2px]">
                <div className="h-[1.5px] bg-[var(--verdict-wrong)]" />
                <div className="h-px bg-[var(--verdict-wrong)]/55" />
              </div>
              <p className="mt-1 text-[12px] tracking-[0.12em] text-[var(--ink-muted)]">
                卷面总分
              </p>
            </div>
          )}
        </header>

        <div aria-hidden="true" className="mt-4 border-t border-[var(--border-default)]" />

        {/* 未发还交卷态：老师作业说明与附件直接展开；已发还成绩单态下沉至次级工具栏避免抢占首屏 */}
        {hasAssignmentSpec && !isReturnedWithFeedback && (
          <section className="border-b border-[var(--border-default)] py-4">
            {renderAssignmentSpecBlock()}
          </section>
        )}

        {detail.state !== 'returned' && detail.questionSnapshot && detail.questionSnapshot.length > 0 && (
          <StudentSnapshotQuestions questions={detail.questionSnapshot} />
        )}

        {/* ==================== 状态分支 1：未提交 / 交卷与改交态（#132） ==================== */}
        {detail.canSubmit && (
          <div>
            {isResubmitMode && detail.submission && (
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

                <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                  {detail.submission.files.map((f) => {
                    const url = studentApi.myAssignmentFileUrl(detail.id, f.index);
                    const isImage = f.mime.startsWith('image/');
                    if (isImage) {
                      const imgIdx = submittedImageItems.findIndex((x) => x.url === url);
                      return (
                        <button
                          key={f.index}
                          type="button"
                          aria-label={`放大查看已交答卷：${f.name}`}
                          onClick={() => openLightbox(submittedImageItems, Math.max(0, imgIdx))}
                          className="group block overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] text-left transition-colors hover:border-[var(--border-active)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-link)] cursor-zoom-in"
                        >
                          <div className="aspect-[4/3] w-full bg-[var(--bg-subtle)] p-1">
                            <SafeImage
                              src={url}
                              alt={f.name}
                              compact
                              fallbackLabel="原卷加载失败"
                              fallbackClassName="h-full w-full rounded-none border-0"
                              className="h-full w-full object-contain"
                            />
                          </div>
                          <span className="block w-full truncate border-t border-[var(--border-default)] px-2.5 py-1.5 text-[12px] text-[var(--ink-secondary)]">
                            {f.name}
                          </span>
                        </button>
                      );
                    }
                    return (
                      <a
                        key={f.index}
                        href={url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex min-h-[44px] items-center gap-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-2.5 text-xs text-[var(--ink-primary)] hover:border-[var(--border-active)]"
                      >
                        <FileText className="h-4 w-4 shrink-0 text-[var(--ink-primary)]" />
                        <span className="truncate">{f.name}</span>
                      </a>
                    );
                  })}
                </div>
              </section>
            )}

            {showUploadForm && (
              <section className="pt-5">
                <form onSubmit={handleSubmit} className="space-y-4">
                  <div>
                    <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
                      {isResubmitMode
                        ? `重新提交答卷（第 ${(detail.submission?.revision ?? 0) + 1} 次）`
                        : '拍照交作业'}
                    </h2>
                    <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                      保持纸面平整、四角完整入镜，可连续拍摄多页或上传 PDF
                    </p>
                  </div>

                  {/* 隐藏文件选择控件：拍照 + 相册多选 + PDF（拆分 accept 兼容安卓微信相册多选） */}
                  <input
                    ref={cameraInputRef}
                    type="file"
                    accept="image/*"
                    capture="environment"
                    multiple
                    aria-label="拍照上传文件选择"
                    className="hidden"
                    onChange={(e) => {
                      void appendFiles(e.target.files);
                      e.target.value = '';
                    }}
                  />
                  <input
                    ref={albumInputRef}
                    type="file"
                    accept="image/*"
                    multiple
                    aria-label="相册选图文件选择"
                    className="hidden"
                    onChange={(e) => {
                      void appendFiles(e.target.files);
                      e.target.value = '';
                    }}
                  />
                  <input
                    ref={pdfInputRef}
                    type="file"
                    accept="application/pdf,.pdf"
                    multiple
                    aria-label="上传PDF文件选择"
                    className="hidden"
                    onChange={(e) => {
                      void appendFiles(e.target.files);
                      e.target.value = '';
                    }}
                  />

                  {draftFiles.length === 0 ? (
                    /* #132 阶段 0（0 个文件）：突出「拍照添加答卷」，相册和 PDF 作为次级入口 */
                    <div data-slot="submit-stage-zero" className="space-y-2.5">
                      <button
                        type="button"
                        disabled={isSubmitting || scanStatus.scanning}
                        onClick={() => cameraInputRef.current?.click()}
                        className="flex min-h-[54px] w-full items-center justify-center gap-2.5 rounded-[4px] bg-[var(--action-primary)] px-4 py-3 text-[15px] font-semibold text-white transition-colors hover:bg-[var(--action-primary-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-link)]/40 disabled:opacity-50 cursor-pointer"
                      >
                        <Camera className="h-5 w-5 shrink-0" />
                        <span>拍照添加答卷</span>
                      </button>

                      <div className="grid grid-cols-2 gap-2.5">
                        <button
                          type="button"
                          disabled={isSubmitting || scanStatus.scanning}
                          onClick={() => albumInputRef.current?.click()}
                          className="flex min-h-[44px] items-center justify-center gap-2 rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
                        >
                          <ImagePlus className="h-4 w-4 shrink-0 text-[var(--ink-secondary)]" />
                          <span>相册选图</span>
                        </button>

                        <button
                          type="button"
                          disabled={isSubmitting || scanStatus.scanning}
                          onClick={() => pdfInputRef.current?.click()}
                          className="flex min-h-[44px] items-center justify-center gap-1.5 rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
                        >
                          <FileText className="h-4 w-4 shrink-0 text-[var(--ink-primary)]" />
                          <span>上传 PDF</span>
                        </button>
                      </div>
                    </div>
                  ) : (
                    /* 阶段 1 顶部紧凑补传次级入口（主按钮与「+ 继续拍照」常驻底部阶段栏） */
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={isSubmitting || scanStatus.scanning}
                        onClick={() => albumInputRef.current?.click()}
                        className="inline-flex min-h-[44px] sm:min-h-[36px] items-center gap-1.5 rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
                      >
                        <ImagePlus className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                        <span>相册选图</span>
                      </button>
                      <button
                        type="button"
                        disabled={isSubmitting || scanStatus.scanning}
                        onClick={() => pdfInputRef.current?.click()}
                        className="inline-flex min-h-[44px] sm:min-h-[36px] items-center gap-1.5 rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
                      >
                        <FileText className="h-3.5 w-3.5 text-[var(--ink-primary)]" />
                        <span>上传 PDF</span>
                      </button>
                    </div>
                  )}

                  <p className="text-[12px] leading-relaxed text-[var(--ink-muted)]">
                    {UPLOAD_LIMIT_HINT}
                  </p>

                  <StudentUploadThumbList
                    files={draftFiles}
                    onMove={moveDraftFile}
                    onReplaceFiles={setDraftFiles}
                    onRemove={removeDraftFile}
                    disabled={isSubmitting}
                    scannedOriginals={scannedOriginals}
                    onScannedOriginalsChange={setScannedOriginals}
                    failedScans={failedScans}
                    onFailedScansChange={setFailedScans}
                    onScanStatusChange={handleScanStatusChange}
                    scanAbortRef={scanAbortRef}
                  />

                  {!scanStatus.scanning && scanStatus.failedCount > 0 && (
                    <div
                      role="alert"
                      data-slot="scan-failure-banner"
                      className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-3 py-2 text-xs text-[var(--verdict-wrong)]"
                    >
                      <span className="inline-flex items-center gap-1.5">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                        第 {scanStatus.failedPageNumbers.join('、')} 页扫描净底失败，请点击对应页「仅重试此页」，或确认后改用原图提交。
                      </span>
                    </div>
                  )}

                  {/* #132 默认折叠的可选留言（无内容时单行收拢，草稿已有留言时默认展开） */}
                  <div className="border-t border-[var(--border-default)] pt-2.5">
                    {!isNoteVisible && (
                      <button
                        type="button"
                        data-slot="expand-submit-note"
                        aria-expanded={false}
                        disabled={isSubmitting}
                        onClick={() => {
                          setNoteExpanded(true);
                          requestAnimationFrame(() => {
                            noteTextareaRef.current?.focus();
                          });
                        }}
                        className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[4px] px-1 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)] disabled:opacity-50 cursor-pointer"
                      >
                        <MessageSquarePlus className="h-3.5 w-3.5 text-[var(--ink-primary)]" />
                        <span>给老师留言（选填）</span>
                      </button>
                    )}

                    <div
                      data-slot="submit-note-panel"
                      className={
                        isNoteVisible
                          ? 'space-y-1.5'
                          : 'sr-only h-0 overflow-hidden pointer-events-none'
                      }
                    >
                      <div className="flex items-center justify-between gap-2">
                        <label
                          htmlFor="student-submit-note"
                          className="block text-xs font-medium text-[var(--ink-secondary)]"
                        >
                          给老师留言（选填）
                        </label>
                        {isNoteVisible && !note.trim() && (
                          <button
                            type="button"
                            onClick={() => {
                              setNoteFocused(false);
                              setNoteExpanded(false);
                            }}
                            className="inline-flex min-h-[32px] items-center px-1.5 text-[12px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                          >
                            收起
                          </button>
                        )}
                      </div>
                      <Textarea
                        ref={noteTextareaRef}
                        id="student-submit-note"
                        rows={2}
                        maxLength={1000}
                        tabIndex={isNoteVisible ? 0 : -1}
                        disabled={isSubmitting}
                        value={note}
                        onFocus={() => {
                          setNoteExpanded(true);
                          setNoteFocused(true);
                        }}
                        onBlur={() => setNoteFocused(false)}
                        onChange={(e) => {
                          setNote(e.target.value);
                          if (e.target.value) setNoteExpanded(true);
                        }}
                        placeholder="例如：第 14 题的第二问写了两种解法，请老师指正"
                        className="rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] text-[16px] sm:text-sm"
                      />
                    </div>
                  </div>

                  {/* #132 可恢复错误卡：上传失败完整保图并支持一键重试 */}
                  {formError &&
                    (draftFiles.length > 0 ? (
                      <RecoverableErrorCard
                        compact
                        title={formError}
                        description={
                          <>
                            已准备的文件（{fileSummary.text.replace(/^已备\s*/, '')}）
                            {note.trim() ? '与留言草稿' : ''}均完整保留，无需重新选图。
                          </>
                        }
                        secondaryAction={{
                          label: '一键重试提交',
                          disabled: isSubmitting || scanStatus.scanning,
                          onClick: triggerValidatedSubmit,
                        }}
                      />
                    ) : (
                      <FormError>{formError}</FormError>
                    ))}

                  <UploadProgressBanner
                    stage={uploadStage}
                    slot="student-upload-progress"
                    ariaLabel="作业上传进度"
                    onCancel={() => uploadAbortRef.current?.abort()}
                  />

                  {/* #132 阶段 1（>= 1 个文件）：吸附 StudentShell 底部导航上方的固定阶段行动栏，软键盘聚焦时自动退让 */}
                  {draftFiles.length > 0 && (
                    <div
                      data-slot="student-submit-stage-bar"
                      onMouseDown={(event) => {
                        // 按钮按下到点击之间保持留言框焦点，避免操作栏提前切回固定定位。
                        if (noteFocused && event.target instanceof Element && event.target.closest('button')) {
                          event.preventDefault();
                        }
                      }}
                      data-keyboard-retreated={isStageBarRetreated ? 'true' : 'false'}
                      className={cn(
                        'no-print transition-colors',
                        isStageBarRetreated
                          ? 'relative z-10 border-t border-[var(--border-default)] bg-[var(--bg-surface)] pt-3'
                          : 'fixed inset-x-0 bottom-[calc(63px+env(safe-area-inset-bottom))] z-20 border-y md:border-b-0 border-[var(--border-default)] bg-[var(--bg-surface)]/96 px-3.5 py-2.5 shadow-[var(--shadow-paper)] backdrop-blur-md md:sticky md:bottom-0 md:mx-0 md:px-0 md:py-3 md:shadow-none',
                      )}
                    >
                      <div className="mx-auto flex w-full max-w-4xl flex-wrap items-center justify-between gap-2.5">
                        <div className="min-w-0">
                          <p
                            data-slot="stage-bar-file-summary"
                            className="font-mono-data tabular-nums text-xs font-semibold text-[var(--ink-primary)]"
                          >
                            {fileSummary.text}
                          </p>
                          <p className="hidden text-[12px] text-[var(--ink-muted)] sm:block">
                            按缩略图排列顺序提交
                          </p>
                        </div>

                        <div className="flex flex-auto flex-wrap items-center justify-end gap-2 sm:flex-initial">
                          <button
                            type="button"
                            disabled={isSubmitting || scanStatus.scanning}
                            onClick={() => cameraInputRef.current?.click()}
                            className="inline-flex min-h-[44px] shrink-0 items-center justify-center gap-1 rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
                          >
                            <Plus className="h-3.5 w-3.5 text-[var(--ink-primary)]" />
                            <span>继续拍照</span>
                          </button>

                          {scanStatus.scanning && (
                            <Button
                              type="button"
                              variant="secondary"
                              size="lg"
                              disabled={isSubmitting}
                              onClick={() => setRawSubmitConfirmMode('scanning')}
                              className="min-h-[44px] shrink-0 rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs font-medium"
                            >
                              改用原图提交
                            </Button>
                          )}

                          <Button
                            type="submit"
                            variant="brand"
                            size="lg"
                            loading={isSubmitting}
                            disabled={isSubmitting || scanStatus.scanning}
                            className="min-h-[44px] flex-1 rounded-[4px] bg-[var(--action-primary)] px-4 text-sm font-semibold text-white hover:bg-[var(--action-primary-hover)] sm:flex-initial sm:min-w-[144px]"
                          >
                            <Upload className="h-4 w-4" />
                            {scanStatus.scanning
                              ? `扫描处理中 ${scanStatus.completed}/${scanStatus.total}`
                              : uploadStage
                                ? uploadStage.phase === 'preparing'
                                  ? '正在预处理文件…'
                                  : uploadStage.percent >= 100
                                    ? '文件已发送，正在保存…'
                                    : `正在上传 ${uploadStage.percent}%`
                                : isResubmitMode
                                  ? `重新提交（第 ${(detail.submission?.revision ?? 0) + 1} 次）`
                                  : '提交作业'}
                          </Button>
                        </div>
                      </div>
                    </div>
                  )}
                </form>
              </section>
            )}
          </div>
        )}

        {/* ==================== 状态分支 2：批改中 / 待发还 或 未交已截止 ==================== */}
        {!detail.canSubmit && detail.state !== 'returned' && (
          <section className="pt-5">
            {detail.state === 'not_submitted' ? (
              <div className="flex items-start gap-3 py-2">
                <Lock className="mt-0.5 h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
                <div>
                  <p className="font-display text-sm font-semibold text-[var(--ink-primary)]">
                    该作业已截止关闭
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-[var(--ink-secondary)]">
                    当前作业未提交且已关闭交卷通道。如需补交，请联系任课老师重新开放作业。
                  </p>
                </div>
              </div>
            ) : (
              <div className="space-y-5">
                <div className="flex flex-wrap items-start justify-between gap-4 rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-4 py-3.5">
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    <Clock3 className="mt-0.5 h-4 w-4 shrink-0 text-[var(--ink-primary)]" />
                    <div>
                      <p className="text-sm font-semibold text-[var(--brand-ink)]">
                        {detail.state === 'submitted'
                          ? '已交卷，等待老师送批'
                          : detail.state === 'grading'
                            ? '老师正在批改中'
                            : '批改已完成，等待老师核对发还'}
                      </p>
                      <p className="mt-1 text-xs leading-relaxed text-[var(--ink-secondary)]">
                        {detail.submission
                          ? `第 ${detail.submission.revision} 次提交 · 交卷时间 ${formatDateTime(detail.submission.submittedAt)}。页面每 10 秒自动检查发还进度，发还后即可查看得分与红笔批注。`
                          : '页面每 10 秒自动检查发还进度，老师核对发还后即可查看得分与红笔批注。'}
                      </p>
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={detailQuery.isFetching}
                    onClick={() => void detailQuery.refetch()}
                    className="min-h-[44px] sm:min-h-[34px] shrink-0 rounded-[4px]"
                  >
                    <RefreshCw
                      className={cn('h-3.5 w-3.5', detailQuery.isFetching && 'animate-spin')}
                    />
                    刷新状态
                  </Button>
                </div>

                {detail.submission && (
                  <div className="space-y-2.5 border-t border-[var(--border-default)] pt-4">
                    <p className="text-[12px] font-medium tracking-[0.12em] text-[var(--ink-muted)]">
                      我已提交的原卷（{detail.submission.files.length} 个文件）
                    </p>
                    {detail.submission.note && (
                      <p className="border-l border-[var(--border-default)] pl-3 text-xs text-[var(--ink-secondary)]">
                        我的留言：{detail.submission.note}
                      </p>
                    )}
                    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                      {detail.submission.files.map((f) => {
                        const url = studentApi.myAssignmentFileUrl(detail.id, f.index);
                        const isImage = f.mime.startsWith('image/');
                        if (isImage) {
                          const imgIdx = submittedImageItems.findIndex((x) => x.url === url);
                          return (
                            <button
                              key={f.index}
                              type="button"
                              aria-label={`放大查看已交原卷：${f.name}`}
                              onClick={() =>
                                openLightbox(submittedImageItems, Math.max(0, imgIdx))
                              }
                              className="group block overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] text-left transition-colors hover:border-[var(--border-active)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-link)] cursor-zoom-in"
                            >
                              <div className="aspect-[4/3] w-full bg-[var(--bg-subtle)] p-1">
                                <SafeImage
                                  src={url}
                                  alt={f.name}
                                  compact
                                  fallbackLabel="原卷加载失败"
                                  fallbackClassName="h-full w-full rounded-none border-0"
                                  className="h-full w-full object-contain"
                                />
                              </div>
                              <span className="block w-full truncate border-t border-[var(--border-default)] px-2.5 py-1.5 text-[12px] text-[var(--ink-secondary)]">
                                {f.name}
                              </span>
                            </button>
                          );
                        }
                        return (
                          <a
                            key={f.index}
                            href={url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="flex min-h-[44px] items-center gap-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-2.5 text-xs text-[var(--ink-primary)] hover:border-[var(--border-active)]"
                          >
                            <FileText className="h-4 w-4 shrink-0 text-[var(--ink-primary)]" />
                            <span className="truncate">{f.name}</span>
                          </a>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        {/* ==================== 状态分支 3：已发还成绩单（#133 聚焦失分理解与本次订正） ==================== */}
        {detail.state === 'returned' && feedback && (
          <div>
            {/* 首屏 3 秒读懂区：老师寄语 + 失分概览 + 唯一主行动「开始本次订正」 + showAnswers=false 温和锁态 */}
            <section className="space-y-3.5 border-b border-[var(--border-default)] py-4">
              {feedback.teacherNote && (
                <div className="border-l-2 border-[var(--verdict-wrong)]/60 pl-3.5">
                  <p className="text-[12px] font-medium tracking-[0.12em] text-[var(--ink-muted)]">
                    老师寄语
                  </p>
                  <p className="mt-1 whitespace-pre-wrap font-sans text-[16px] leading-[1.75] text-[var(--ink-primary)]">
                    {feedback.teacherNote}
                  </p>
                </div>
              )}

              {/* 失分概览与订正入口 */}
              {feedbackSummary.wrongOrPartial > 0 ? (
                <div
                  data-slot="scorecard-loss-overview"
                  className="flex flex-col gap-3 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-4"
                >
                  <div className="min-w-0 space-y-0.5">
                    <p className="text-[13.5px] leading-relaxed text-[var(--ink-primary)] tabular-nums">
                      <span>共 {feedbackSummary.total} 题 · </span>
                      <span>满分 {feedbackSummary.correct} 题 · </span>
                      <strong className="font-semibold text-[var(--verdict-wrong)]">
                        需理解与订正 {feedbackSummary.wrongOrPartial} 题：{correctionPlan.wrongQuestionNosLabel}
                      </strong>
                    </p>
                    <p className="text-xs text-[var(--ink-muted)]">
                      {correctionPlan.allCorrected
                        ? '本次作业失分题均已提交订正，可随时回看解题思路'
                        : '先看下方失分评语，再进入本次专属错题队列逐题完成重做'}
                    </p>
                    <p className="text-xs text-[var(--ink-muted)]">
                      同题多次出错，共用当前订正状态。
                      {sources.error && <button onClick={() => void sources.retry()}>历史来源读取失败，重试</button>}
                    </p>
                  </div>

                  <Link
                    data-slot="start-assignment-correction-cta"
                    to={correctionQueueHref}
                    className="no-print inline-flex min-h-[44px] shrink-0 items-center justify-center gap-2 rounded-[4px] bg-[var(--action-primary)] px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[var(--action-primary-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-link)]/40"
                  >
                    <BookMarked className="h-4 w-4" />
                    <span>
                      {correctionPlan.allCorrected
                        ? '回顾本次订正'
                        : `开始本次订正（${correctionPlan.pendingCount > 0 ? correctionPlan.pendingCount : feedbackSummary.wrongOrPartial} 题）`}
                    </span>
                  </Link>
                </div>
              ) : (
                <div
                  data-slot="full-marks-banner"
                  className="flex items-center gap-2.5 rounded-[6px] border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] px-4 py-3 text-xs text-[var(--verdict-correct)]"
                >
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span className="font-medium tabular-nums">
                    共 {feedbackSummary.total} 题 · 全卷满分，本次作业无需订正
                  </span>
                </div>
              )}

              {/* #133 showAnswers=false 时说明答案开放状态 */}
              {!feedback.showAnswers && (
                <div
                  data-slot="answers-locked-gentle-notice"
                  className="flex items-start gap-2.5 rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-2.5"
                >
                  <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ink-primary)]" />
                  <div className="space-y-0.5 text-xs leading-relaxed">
                    <p className="font-semibold text-[var(--brand-ink)]">
                      本次作业暂未公开参考答案
                    </p>
                    <p className="text-[var(--ink-secondary)]">
                      老师暂未公开标准解析，不影响先独立重做与获取分步启发。
                    </p>
                  </div>
                </div>
              )}
            </section>

            {/* 逐题批阅明细（默认聚焦失分题，满分题收拢在「查看全部（N 题）」次级切签） */}
            <section className="pt-4">
              <div className="flex flex-wrap items-center justify-between gap-3 pb-3">
                <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
                  逐题批阅明细
                </h2>

                <div
                  role="group"
                  aria-label="筛选题目反馈"
                  className="no-print inline-flex items-center gap-3 text-xs"
                >
                  <button
                    type="button"
                    aria-pressed={questionFilter === 'wrong'}
                    onClick={() => setUserQuestionFilter('wrong')}
                    className={cn(
                      'inline-flex min-h-[44px] sm:min-h-[34px] items-center border-b-2 py-1.5 font-medium tabular-nums transition-colors cursor-pointer',
                      questionFilter === 'wrong'
                        ? 'border-[var(--verdict-wrong)] text-[var(--verdict-wrong)] font-semibold'
                        : 'border-transparent text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
                    )}
                  >
                    仅错题与扣分 ({feedbackSummary.wrongOrPartial})
                  </button>
                  <button
                    type="button"
                    aria-pressed={questionFilter === 'all'}
                    onClick={() => setUserQuestionFilter('all')}
                    className={cn(
                      'inline-flex min-h-[44px] sm:min-h-[34px] items-center border-b-2 py-1.5 font-medium tabular-nums transition-colors cursor-pointer',
                      questionFilter === 'all'
                        ? 'border-[var(--action-primary)] text-[var(--brand-ink)] font-semibold'
                        : 'border-transparent text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
                    )}
                  >
                    查看全部（{feedbackSummary.total} 题）
                  </button>
                </div>
              </div>

              <ContentSoftSwap swapKey={questionFilter}>
                {visibleResults.length === 0 ? (
                  <div className="border-t border-[var(--border-default)] py-10 text-center">
                    <CheckCircle2 className="mx-auto h-6 w-6 text-[var(--verdict-correct)]" />
                    <p className="mt-2 font-display text-sm font-medium text-[var(--ink-primary)]">
                      本次作业全部满分，没有错题或扣分项
                    </p>
                  </div>
                ) : (
                  <div className="divide-y divide-[var(--border-default)] border-t border-[var(--border-default)]">
                    {visibleResults.map((item) => (
                      <FeedbackQuestionProofRow
                        key={item.id}
                        item={item}
                        showAnswers={feedback.showAnswers}
                      />
                    ))}
                  </div>
                )}
              </ContentSoftSwap>
            </section>

            {/* #133 次级工具栏下沉：PDF 下载（严格保留 #136 简版/详细版口径）、原卷翻页对照与作业附件，均采用低对比 secondary */}
            <section
              data-slot="scorecard-secondary-tools"
              className="no-print mt-5 space-y-3.5 border-t border-[var(--border-default)] pt-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <StudentStudyReviewModal key={detail.id} detail={detail} />
                  {feedback.showAnswers ? (
                    <>
                      <Button
                        variant="secondary"
                        size="md"
                        loading={pdfDownloading === 'compact'}
                        disabled={pdfDownloading !== null}
                        onClick={() => void handleDownloadPdf('compact')}
                        className="min-h-[44px] rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs sm:min-h-[38px]"
                      >
                        <Download className="h-3.5 w-3.5" />
                        下载简版成绩单
                      </Button>
                      <Button
                        variant="secondary"
                        size="md"
                        loading={pdfDownloading === 'detailed'}
                        disabled={pdfDownloading !== null}
                        onClick={() => void handleDownloadPdf('detailed')}
                        title="下载附带参考答案与逐题讲评的详细红笔批注 PDF"
                        className="min-h-[44px] rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs sm:min-h-[38px]"
                      >
                        下载详细含讲评版 PDF
                      </Button>
                    </>
                  ) : (
                    <Button
                      variant="secondary"
                      size="md"
                      loading={pdfDownloading === 'compact'}
                      disabled={pdfDownloading !== null}
                      onClick={() => void handleDownloadPdf('compact')}
                      className="h-auto min-h-[44px] max-w-full rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-2 text-left text-xs leading-snug whitespace-normal sm:min-h-[38px]"
                    >
                      <Download className="h-3.5 w-3.5 shrink-0" />
                      <span>下载简版成绩单（仅含题号、得分与判定，教师未开放详细答案解析）</span>
                    </Button>
                  )}

                  {feedback.pageCount > 0 && (
                    <Button
                      ref={paperViewerTriggerRef}
                      type="button"
                      variant="secondary"
                      size="md"
                      aria-expanded={paperViewerOpen}
                      onClick={() => setPaperViewerOpen((v) => !v)}
                      className="min-h-[44px] rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs sm:min-h-[38px]"
                    >
                      {paperViewerOpen ? (
                        <ChevronUp className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5" />
                      )}
                      原卷翻页对照（{feedback.pageCount} 页）
                    </Button>
                  )}

                  {hasAssignmentSpec && (
                    <Button
                      ref={returnedSpecTriggerRef}
                      type="button"
                      variant="secondary"
                      size="md"
                      aria-expanded={returnedSpecOpen}
                      onClick={() => setReturnedSpecOpen((v) => !v)}
                      className="min-h-[44px] rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs sm:min-h-[38px]"
                    >
                      <Paperclip className="h-3.5 w-3.5" />
                      作业要求与附件
                    </Button>
                  )}
                </div>

                <Link
                  to="/student/mistakes"
                  className="inline-flex min-h-[44px] items-center gap-1.5 py-1.5 text-xs font-medium text-[var(--brand-ink)] transition-colors hover:underline sm:min-h-[38px]"
                >
                  <BookMarked className="h-3.5 w-3.5 text-[var(--ink-primary)]" />
                  <span>查看全部错题本</span>
                  <span aria-hidden="true">→</span>
                </Link>
              </div>

              {hasAssignmentSpec && (
                <CollapseMotion open={returnedSpecOpen} triggerRef={returnedSpecTriggerRef}>
                  <div className="border-t border-[var(--border-default)] pt-4">
                    {renderAssignmentSpecBlock()}
                  </div>
                </CollapseMotion>
              )}

              {/* 内联展开原卷翻页对照 */}
              <CollapseMotion open={paperViewerOpen && feedback.pageCount > 0} triggerRef={paperViewerTriggerRef}>
                <div className="border-t border-[var(--border-default)] pt-4">
                  <div className="flex items-center justify-between gap-2 pb-3">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={currentPage <= 1}
                      onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                      className="min-h-[44px] sm:min-h-[34px] rounded-[4px]"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" />
                      上一页
                    </Button>
                    <span className="font-mono-data tabular-nums text-xs text-[var(--ink-secondary)]">
                      答卷原卷 · 第 {currentPage} / {feedback.pageCount} 页
                    </span>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={currentPage >= feedback.pageCount}
                      onClick={() => setCurrentPage((p) => Math.min(feedback.pageCount, p + 1))}
                      className="min-h-[44px] sm:min-h-[34px] rounded-[4px]"
                    >
                      下一页
                      <ChevronRight className="h-3.5 w-3.5" />
                    </Button>
                  </div>

                  <button
                    type="button"
                    aria-label={`全屏放大查看答卷原卷第 ${currentPage} 页`}
                    onClick={() => {
                      const pages: LightboxImageItem[] = Array.from(
                        { length: feedback.pageCount },
                        (_, idx) => ({
                          url: studentApi.myAssignmentPageUrl(detail.id, idx + 1, 'full'),
                          title: `答卷原卷 第 ${idx + 1} 页`,
                        }),
                      );
                      openLightbox(pages, currentPage - 1);
                    }}
                    className="block w-full overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-link)] cursor-zoom-in"
                  >
                    <SafeImage
                      src={studentApi.myAssignmentPageUrl(detail.id, currentPage, 'preview')}
                      alt={`答卷原卷 第 ${currentPage} 页`}
                      fallbackLabel={`第 ${currentPage} 页原卷加载失败`}
                      fallbackClassName="min-h-[220px] rounded-none border-0"
                      className="mx-auto max-h-[440px] w-full object-contain"
                    />
                  </button>
                  <p className="mt-1.5 text-center text-[12px] text-[var(--ink-muted)]">
                    点击答卷可全屏放大检视高清原卷
                  </p>
                </div>
              </CollapseMotion>
            </section>
          </div>
        )}
      </article>

      <StudentImageLightbox
        items={lightboxItems}
        initialIndex={lightboxIndex}
        open={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
      />

      {hasDataRouter && (
        <UploadLeaveBlocker
          active={isSubmitting}
          onAbortUpload={() => {
            uploadAbortRef.current?.abort();
            uploadAbortRef.current = null;
          }}
        />
      )}

      <ConfirmDialog
        open={Boolean(pendingUploadLeaveTo)}
        onOpenChange={(open) => {
          if (!open) setPendingUploadLeaveTo(null);
        }}
        tone="primary"
        title="作业正在上传中，确认离开？"
        description="现在离开将中断本次上传，你已选择的照片与留言草稿仍会保留在本次会话中。"
        cancelLabel="继续等待上传"
        confirmLabel="中断上传并离开"
        onConfirm={() => {
          const target = pendingUploadLeaveTo;
          setPendingUploadLeaveTo(null);
          uploadAbortRef.current?.abort();
          uploadAbortRef.current = null;
          if (target) navigate(target);
        }}
      />

      <ConfirmDialog
        open={rawSubmitConfirmMode !== null}
        onOpenChange={(open) => {
          if (!open) setRawSubmitConfirmMode(null);
        }}
        tone="primary"
        title={
          rawSubmitConfirmMode === 'scanning'
            ? '正在扫描净底，确认改用原图提交？'
            : '部分页面扫描净底失败，确认改用原图提交？'
        }
        description={
          rawSubmitConfirmMode === 'scanning'
            ? `当前仍有页面正在进行扫描净底（已完成 ${scanStatus.completed}/${scanStatus.total}）。选择「改用原图提交」将中止未完成的扫描，直接提交尚未净底的原图；已扫描成功的页面会保留。`
            : `第 ${scanStatus.failedPageNumbers.join('、')} 页扫描净底失败。建议先返回点击「仅重试此页」；若确认不需要净底，可直接改用原图提交（已扫描成功的页面会保留）。`
        }
        cancelLabel={rawSubmitConfirmMode === 'scanning' ? '继续等待扫描' : '返回重试扫描'}
        confirmLabel="改用原图提交"
        onConfirm={confirmRawSubmit}
      />
    </div>
  );
}

function FeedbackQuestionProofRow({
  item,
  showAnswers,
}: {
  item: StudentAssignmentFeedbackResult;
  showAnswers: boolean;
}) {
  const [answerOpen, setAnswerOpen] = useState(false);
  const answerTriggerRef = useRef<HTMLButtonElement>(null);
  const enrichedItem = item as EnrichedStudentAssignmentFeedbackResult;
  const verdictMeta = getVerdictMeta(item.verdict);
  const errorTagMeta = getErrorTagMeta(item.errorTag);
  const isWrongOrPartial =
    item.verdict !== 'correct' || (item.score !== null && item.score < item.maxScore);
  const hasReferenceContent =
    showAnswers &&
    (Boolean(item.answerLatex.trim()) ||
      Boolean(item.analysisLatex.trim()) ||
      item.rubric.length > 0 ||
      Boolean(enrichedItem.parts?.some((p) => p.answerLatex.trim() || p.analysisLatex.trim())));
  const resolvedSliceUrl =
    enrichedItem.answerSliceUrl ??
    (enrichedItem.answerSliceKey || (enrichedItem.answerRegions && enrichedItem.answerRegions.length > 0)
      ? api.resultSliceUrl(item.id, {
          cacheBust:
            enrichedItem.answerSliceKey ||
            (enrichedItem as { updatedAt?: string }).updatedAt,
        })
      : null);

  return (
    <div className="print-item py-5 first:pt-4 last:pb-1">
      {/* 顶行：题号 + 满分/错因标记 + 右对齐朱砂批阅得分（+6 / 0） */}
      <div className="flex items-baseline justify-between gap-3">
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
          <span className="font-display text-[16px] font-semibold text-[var(--ink-primary)]">
            第 {item.questionNo} 题
          </span>
          <span className="font-mono-data tabular-nums text-xs text-[var(--ink-muted)]">
            （满分 {formatScore(item.maxScore)} 分）
          </span>
          {isWrongOrPartial ? (
            <span className="text-xs font-medium text-[var(--verdict-wrong)]">
              {errorTagMeta ? errorTagMeta.label : verdictMeta.label}
            </span>
          ) : (
            <span className="text-xs text-[var(--verdict-correct)]">✓ {verdictMeta.label}</span>
          )}
        </div>

        <div data-slot="question-score" className="shrink-0 text-right">
          {item.score === null ? (
            <span className="font-mono-data tabular-nums text-xs text-[var(--ink-muted)]">
              — / {formatScore(item.maxScore)}
            </span>
          ) : item.score === 0 ? (
            <span className="inline-flex items-baseline gap-1">
              <span className="font-mono-data tabular-nums border-b border-[var(--verdict-wrong)]/70 pb-0.5 text-base font-semibold text-[var(--verdict-wrong)]">
                0
              </span>
              <span className="font-mono-data tabular-nums text-xs text-[var(--ink-muted)]">
                {' / '}
                {formatScore(item.maxScore)}
              </span>
            </span>
          ) : (
            <span className="inline-flex items-baseline gap-1">
              <span
                className={cn(
                  'font-mono-data tabular-nums text-base font-semibold',
                  isWrongOrPartial ? 'text-[var(--verdict-wrong)]' : 'text-[var(--verdict-correct)]',
                )}
              >
                +{formatScore(item.score)}
              </span>
              <span className="font-mono-data tabular-nums text-xs text-[var(--ink-muted)]">
                {' / '}
                {formatScore(item.maxScore)}
              </span>
            </span>
          )}
        </div>
      </div>

      {/* 原题题干、矢量配图、智能选项与复合小问（16px 舒适阅读正文） */}
      {(item.stemLatex || item.figureSvg || item.figureImageUrl || (enrichedItem.parts && enrichedItem.parts.length > 0)) && (
        <div className="mt-2.5">
          <CompositeQuestionView
            questionId={(item as { questionId?: string | null }).questionId ?? null}
            stemLatex={item.stemLatex}
            stemClassName="max-w-full overflow-x-auto font-editorial-serif text-[16px] leading-[1.8] text-[var(--ink-primary)]"
            contentClassName="font-editorial-serif text-[16px] leading-[1.8] text-[var(--ink-primary)]"
            figureSvg={item.figureSvg}
            figureImageUrl={item.figureImageUrl}
            figureKind={enrichedItem.figureKind}
            figureClassName="w-full rounded-none border-0 bg-transparent p-0"
            structuredOptions={enrichedItem.structuredOptions}
            optionsJson={item.optionsJson}
            optionLayout={enrichedItem.optionLayout}
            parts={enrichedItem.parts}
            showPartAnswers={showAnswers && answerOpen}
          />
        </div>
      )}

      {/* 复合大题分小问得分明细 */}
      {enrichedItem.partResults && enrichedItem.partResults.length > 0 && (
        <ul
          data-slot="student-part-results"
          className="mt-3 divide-y divide-[var(--border-default)]/70 border-t border-dashed border-[var(--border-default)] pt-2 text-xs"
        >
          {enrichedItem.partResults.map((pr, idx) => {
            const pm = getVerdictMeta(pr.verdict);
            return (
              <li
                key={pr.partId ?? `${pr.partNo}-${idx}`}
                className="flex flex-wrap items-baseline justify-between gap-2 py-1.5"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span className="font-mono-data font-semibold text-[var(--brand-ink)]">
                      {pr.partNo}
                    </span>
                    <span
                      className={cn(
                        'text-[12px] font-medium',
                        pm.tone === 'correct'
                          ? 'text-[var(--verdict-correct)]'
                          : pm.tone === 'wrong'
                            ? 'text-[var(--verdict-wrong)]'
                            : 'text-[var(--verdict-review)]',
                      )}
                    >
                      {pm.symbol} {pm.label}
                    </span>
                  </div>
                  {pr.comment && (
                    <div className="text-[12px] text-[var(--ink-secondary)]">
                      <MathText className="font-editorial-serif" text={pr.comment} />
                    </div>
                  )}
                </div>
                <span className="shrink-0 font-mono-data tabular-nums font-semibold text-[var(--ink-primary)]">
                  {formatScore(pr.score)} / {formatScore(pr.maxScore)}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {/* 我的作答（左竖线排印 + 原卷手写/辅助线切片） */}
      {(item.studentAnswerLatex || resolvedSliceUrl) && (
        <div
          className={cn(
            'mt-3 space-y-2.5 border-l-2 pl-3.5',
            isWrongOrPartial
              ? 'border-[var(--verdict-wrong-border)]'
              : 'border-[var(--border-strong)]',
          )}
        >
          {item.studentAnswerLatex && (
            <div>
              <p className="text-[12px] tracking-[0.1em] text-[var(--ink-muted)]">我的作答</p>
              <div className="mt-0.5 max-w-full overflow-x-auto font-editorial-serif text-[15px] leading-[1.85] text-[var(--ink-primary)]">
                <MathText text={item.studentAnswerLatex} />
              </div>
            </div>
          )}
          {resolvedSliceUrl && (
            <AnswerSlicePreview
              src={resolvedSliceUrl}
              label="原卷作答与辅助线切片"
              compact
            />
          )}
        </div>
      )}

      {/* 批改评语（错题浅朱砂点破，满分安静行文） */}
      {item.comment &&
        (isWrongOrPartial ? (
          <div className="mt-2.5 max-w-full overflow-x-auto rounded-[3px] bg-[var(--verdict-wrong-tint)] px-3.5 py-2 text-[14px] leading-[1.75] text-[var(--ink-primary)]">
            <span className="mr-2 font-medium text-[var(--verdict-wrong)]">批改评语</span>
            <MathText className="font-editorial-serif" text={item.comment} />
          </div>
        ) : (
          <div className="mt-2 max-w-full overflow-x-auto text-xs leading-relaxed text-[var(--ink-secondary)]">
            <span className="mr-1.5 font-medium text-[var(--verdict-correct)]">批改评语：</span>
            <MathText className="font-editorial-serif" text={item.comment} />
          </div>
        ))}

      {/* 步骤采分明细 */}
      {item.stepScores.length > 0 && (
        <ul className="mt-3 space-y-1 border-t border-dashed border-[var(--border-default)] pt-2.5 text-xs">
          {item.stepScores.map((st, idx) => {
            const lostPoints = st.score < st.maxScore;
            return (
              <li
                key={st.stepId ?? `${st.step}-${idx}`}
                className="flex items-baseline justify-between gap-3"
              >
                <div className="min-w-0 max-w-full flex-1 overflow-x-auto text-[var(--ink-secondary)]">
                  <MathText className="font-editorial-serif" text={st.step} />
                  {st.note && (
                    <span
                      className={cn(
                        'ml-1.5 text-[12px]',
                        lostPoints ? 'text-[var(--verdict-wrong)]' : 'text-[var(--ink-muted)]',
                      )}
                    >
                      （<MathText className="font-editorial-serif" text={st.note} />）
                    </span>
                  )}
                </div>
                <span
                  className={cn(
                    'font-mono-data tabular-nums shrink-0',
                    lostPoints
                      ? 'font-semibold text-[var(--verdict-wrong)]'
                      : 'text-[var(--ink-secondary)]',
                  )}
                >
                  {st.score > 0 ? `+${formatScore(st.score)}` : '0'} / {formatScore(st.maxScore)}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {/* 底行：参考答案折叠（严格受 showAnswers 控制） + 单题错题联动入口 */}
      {(hasReferenceContent || isWrongOrPartial) && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 pt-1">
          {hasReferenceContent ? (
            <button
              ref={answerTriggerRef}
              type="button"
              aria-expanded={answerOpen}
              onClick={() => setAnswerOpen((v) => !v)}
              className="inline-flex min-h-[44px] sm:min-h-[34px] items-center gap-1 py-1.5 text-xs font-medium text-[var(--brand-ink)] hover:underline cursor-pointer"
            >
              {answerOpen ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
              {answerOpen ? '收起参考答案与解析' : '查看参考答案与解析'}
            </button>
          ) : (
            <span />
          )}

          {isWrongOrPartial && (
            <Link
              to={`/student/mistakes?questionResultId=${encodeURIComponent(item.id)}`}
              className="no-print inline-flex min-h-[44px] sm:min-h-[34px] items-center gap-1 py-1.5 text-xs font-medium text-[var(--verdict-wrong)] transition-colors hover:text-[var(--brand-ink)] hover:underline"
            >
              <span>去错题本订正</span>
              <span aria-hidden="true">→</span>
            </Link>
          )}
        </div>
      )}

      <CollapseMotion open={hasReferenceContent && answerOpen} triggerRef={answerTriggerRef}>
        <div className="mt-2.5 space-y-2 border-l-2 border-[var(--verdict-correct-border)] pl-3.5 text-[14.5px] leading-[1.85]">
          {item.answerLatex && (
            <div>
              <p className="text-[12px] font-medium tracking-[0.08em] text-[var(--verdict-correct)]">
                参考答案
              </p>
              <div className="mt-0.5 max-w-full overflow-x-auto font-editorial-serif text-[var(--ink-primary)]">
                <MathText text={item.answerLatex} />
              </div>
            </div>
          )}
          {item.analysisLatex && (
            <div>
              <p className="text-[12px] font-medium tracking-[0.08em] text-[var(--verdict-correct)]">
                详细解析
              </p>
              <div className="mt-0.5 max-w-full overflow-x-auto font-editorial-serif text-[var(--ink-primary)]">
                <MathText text={item.analysisLatex} />
              </div>
            </div>
          )}
          {item.rubric.length > 0 && (
            <div>
              <p className="text-[12px] font-medium tracking-[0.08em] text-[var(--verdict-correct)]">
                评分要点
              </p>
              <ul className="mt-1 space-y-1 text-xs text-[var(--ink-secondary)]">
                {item.rubric.map((rb, idx) => (
                  <li key={rb.id ?? idx} className="flex justify-between gap-2">
                    <span className="min-w-0 max-w-full flex-1 overflow-x-auto">
                      <MathText className="font-editorial-serif" text={rb.step} />
                    </span>
                    <span className="font-mono-data tabular-nums shrink-0 font-medium">
                      {formatScore(rb.points)} 分
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </CollapseMotion>
    </div>
  );
}
