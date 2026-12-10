import { useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  BookMarked,
  CalendarClock,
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
  RefreshCw,
  Upload,
} from 'lucide-react';
import type { StudentAssignmentDetailView } from '@hongbi/schema';

type StudentAssignmentFeedbackResult = NonNullable<
  StudentAssignmentDetailView['feedback']
>['results'][number];
import { studentApi, type StudentPdfMode } from '@/lib/studentApi';
import {
  MAX_SINGLE_FILE_BYTES,
  prepareUploadPayloads,
  resolveAllowedMime,
  resolveAllowedMimeAsync,
  SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES,
} from '@/lib/files';
import {
  formatDateTime,
  formatScore,
  getErrorTagMeta,
  getVerdictMeta,
} from '@/lib/format';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { Badge, Button, Card, FormError, Spinner, Textarea, cn } from '@/components/ui/primitives';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { MathText } from '@/components/MathText';
import { SafeImage } from '@/components/SafeImage';
import { SvgFigure } from '@/components/SvgFigure';
import { useToast } from '@/app/providers';
import {
  formatDueBadge,
  formatFileSize,
  getStudentAssignmentStateMeta,
  StudentImageLightbox,
  StudentUploadThumbList,
  type LightboxImageItem,
} from './studentUi';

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

  const [draftFiles, setDraftFiles] = useState<File[]>([]);
  const [note, setNote] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [resubmitExpanded, setResubmitExpanded] = useState(false);
  const [uploadStage, setUploadStage] = useState<
    | { phase: 'compressing'; done: number; total: number }
    | { phase: 'uploading'; percent: number }
    | null
  >(null);

  const [questionFilter, setQuestionFilter] = useState<QuestionFilter>('all');
  const [paperViewerOpen, setPaperViewerOpen] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [pdfDownloading, setPdfDownloading] = useState<StudentPdfMode | null>(null);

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

  const submitMutation = useMutation({
    mutationFn: async () => {
      if (draftFiles.length === 0) {
        throw new Error('请先拍照或选择作业图片 / PDF');
      }
      if (draftFiles.length > MAX_STUDENT_FILES) {
        throw new Error(`单次提交最多包含 ${MAX_STUDENT_FILES} 个文件`);
      }
      setUploadStage({ phase: 'compressing', done: 0, total: draftFiles.length });
      const payloads = await prepareUploadPayloads(draftFiles, {
        maxFiles: MAX_STUDENT_FILES,
        onProgress: (done, total) => setUploadStage({ phase: 'compressing', done, total }),
      });
      setUploadStage({ phase: 'uploading', percent: 0 });
      return studentApi.submitMyAssignment(
        assignmentId,
        {
          files: payloads,
          note: note.trim(),
        },
        {
          onUploadProgress: (percent) => setUploadStage({ phase: 'uploading', percent }),
        },
      );
    },
    onSuccess: (res) => {
      setDraftFiles([]);
      setNote('');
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
      setFormError((err as Error).message || '提交失败，请重试');
    },
    onSettled: () => {
      setUploadStage(null);
      submitLock.release();
    },
  });

  const openLightbox = (items: LightboxImageItem[], startIndex = 0) => {
    setLightboxItems(items);
    setLightboxIndex(startIndex);
    setLightboxOpen(true);
  };

  const commitValidatedFiles = (validated: Array<{ file: File; mime: string }>) => {
    const accepted: File[] = [];
    for (const { file, mime } of validated) {
      if (file.size === 0) {
        setFormError(`文件「${file.name || '未命名文件'}」为空`);
        return;
      }
      const isCompressible =
        mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp';
      const maxRawBytes = isCompressible
        ? SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES
        : MAX_SINGLE_FILE_BYTES;
      if (file.size > maxRawBytes) {
        setFormError(
          `文件「${file.name || '未命名文件'}」超过 ${Math.round(maxRawBytes / (1024 * 1024))} MB 单文件限制`,
        );
        return;
      }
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
      commitValidatedFiles(syncResolved as Array<{ file: File; mime: string }>);
      return;
    }
    void (async () => {
      const resolved: Array<{ file: File; mime: string }> = [];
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

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (draftFiles.length === 0) {
      setFormError('请先拍照或选择至少一张作业图片 / PDF');
      return;
    }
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

  const detail = detailQuery.data;
  const feedback = detail?.feedback ?? null;

  const feedbackSummary = useMemo(() => {
    if (!feedback) return { total: 0, correct: 0, wrongOrPartial: 0 };
    let correct = 0;
    let wrongOrPartial = 0;
    for (const r of feedback.results) {
      if (r.verdict === 'correct' && (r.score === null || r.score >= r.maxScore)) {
        correct += 1;
      } else {
        wrongOrPartial += 1;
      }
    }
    return { total: feedback.results.length, correct, wrongOrPartial };
  }, [feedback]);

  const visibleResults = useMemo(() => {
    if (!feedback) return [];
    if (questionFilter === 'all') return feedback.results;
    return feedback.results.filter(
      (r) => r.verdict !== 'correct' || (r.score !== null && r.score < r.maxScore),
    );
  }, [feedback, questionFilter]);

  if (detailQuery.isLoading) {
    return (
      <div className="flex items-center justify-center py-20 text-sm text-[var(--ink-secondary)]">
        <Spinner className="mr-2" />
        正在加载作业详情…
      </div>
    );
  }

  if (detailQuery.isError || !detail) {
    return (
      <Card className="p-6 text-center">
        <p className="text-sm text-[var(--verdict-wrong)]">
          无法加载作业详情：{(detailQuery.error as Error | undefined)?.message || '作业不存在'}
        </p>
        <div className="mt-4 flex justify-center gap-2">
          <Button variant="secondary" onClick={() => navigate('/student/assignments')}>
            返回作业列表
          </Button>
          <Button variant="primary" onClick={() => void detailQuery.refetch()}>
            重试
          </Button>
        </div>
      </Card>
    );
  }

  const stateMeta = getStudentAssignmentStateMeta(detail.state);
  const dueMeta = formatDueBadge(detail.dueAt, detail.state);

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
  const isSubmitting = submitLock.locked || submitMutation.isPending;

  return (
    <div className="space-y-4">
      {/* 桌面/平板顶部返回条 */}
      <div className="hidden md:flex md:items-center md:justify-between">
        <Link
          to="/student/assignments"
          className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
        >
          <ArrowLeft className="h-4 w-4" />
          返回我的作业
        </Link>
      </div>

      {/* 作业基本信息头部卡片 */}
      <Card className="p-4 sm:p-5">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone="neutral">{detail.className}</Badge>
          <Badge tone={stateMeta.tone} pulse={stateMeta.pulse}>
            {stateMeta.label}
          </Badge>
          {detail.status === 'closed' && <Badge tone="neutral">已截止关闭</Badge>}
        </div>

        <h1 className="mt-2.5 font-display text-lg font-semibold leading-snug text-[var(--ink-primary)] sm:text-xl">
          {detail.title}
        </h1>

        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--ink-muted)]">
          {dueMeta && (
            <span
              className={cn(
                'inline-flex items-center gap-1',
                dueMeta.tone === 'wrong' && 'font-medium text-[var(--verdict-wrong)]',
                dueMeta.tone === 'review' && 'font-medium text-[var(--verdict-review)]',
              )}
            >
              <CalendarClock className="h-3.5 w-3.5" />
              {dueMeta.label}
            </span>
          )}
          <span>{detail.allowResubmit ? '批改前允许修改重交' : '仅限提交一次'}</span>
        </div>

        {/* 老师布置说明与附件 */}
        {(detail.description || detail.attachments.length > 0) && (
          <div className="mt-4 space-y-3 border-t border-[var(--border-default)] pt-3.5">
            {detail.description && (
              <div>
                <p className="text-[11px] font-medium text-[var(--ink-muted)]">老师作业说明</p>
                <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed text-[var(--ink-primary)]">
                  {detail.description}
                </p>
              </div>
            )}

            {detail.attachments.length > 0 && (
              <div>
                <p className="mb-2 text-[11px] font-medium text-[var(--ink-muted)]">
                  作业附件（{detail.attachments.length}）
                </p>
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                  {detail.attachments.map((att) => {
                    const url = studentApi.assignmentAttachmentUrl(detail.id, att.index);
                    const isImage = att.mime.startsWith('image/');
                    if (isImage) {
                      const imgIdx = attachmentImageItems.findIndex((x) => x.url === url);
                      return (
                        <div
                          key={att.index}
                          className="group overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] text-left transition-colors hover:border-[var(--brand)]"
                        >
                          <div
                            onClick={() => openLightbox(attachmentImageItems, Math.max(0, imgIdx))}
                            className="aspect-[4/3] w-full overflow-hidden bg-[var(--bg-canvas)] cursor-zoom-in"
                          >
                            <SafeImage
                              src={url}
                              alt={att.name}
                              compact
                              fallbackLabel="附件加载失败"
                              fallbackClassName="h-full w-full rounded-none border-0"
                              className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                            />
                          </div>
                          <button
                            type="button"
                            onClick={() => openLightbox(attachmentImageItems, Math.max(0, imgIdx))}
                            className="block w-full px-2.5 py-1.5 text-left cursor-pointer"
                          >
                            <p className="truncate text-[11px] font-medium text-[var(--ink-primary)]">
                              {att.name}
                            </p>
                            <p className="font-mono-data text-[10px] text-[var(--ink-muted)]">
                              {formatFileSize(att.bytes)} · 点击查看大图
                            </p>
                          </button>
                        </div>
                      );
                    }
                    return (
                      <a
                        key={att.index}
                        href={url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex items-center gap-2.5 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 hover:border-[var(--brand)]"
                      >
                        <FileText className="h-6 w-6 shrink-0 text-[var(--brand)]" />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-xs font-medium text-[var(--ink-primary)]">{att.name}</p>
                          <p className="font-mono-data text-[10px] text-[var(--ink-muted)]">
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
        )}
      </Card>

      {/* ==================== 状态分支 1：可提交 / 改交 ==================== */}
      {detail.canSubmit && (
        <div className="space-y-4">
          {isResubmitMode && detail.submission && (
            <Card className="p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="font-display text-sm font-semibold text-[var(--ink-primary)]">
                    当前已交答卷（第 {detail.submission.revision} 次提交）
                  </h2>
                  <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                    交卷时间：{formatDateTime(detail.submission.submittedAt)}
                  </p>
                </div>
                <Button
                  variant={resubmitExpanded ? 'ghost' : 'secondary'}
                  size="sm"
                  onClick={() => {
                    setResubmitExpanded((v) => !v);
                    setFormError(null);
                  }}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  {resubmitExpanded ? '收起改交表单' : '重新上传并改交'}
                </Button>
              </div>

              {detail.submission.note && (
                <p className="mt-2.5 rounded-lg bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--ink-secondary)]">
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
                      <div
                        key={f.index}
                        className="overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] text-left"
                      >
                        <div
                          onClick={() => openLightbox(submittedImageItems, Math.max(0, imgIdx))}
                          className="aspect-[4/3] w-full bg-[var(--bg-canvas)] cursor-zoom-in"
                        >
                          <SafeImage
                            src={url}
                            alt={f.name}
                            compact
                            fallbackLabel="原卷加载失败"
                            fallbackClassName="h-full w-full rounded-none border-0"
                            className="h-full w-full object-cover"
                          />
                        </div>
                        <button
                          type="button"
                          onClick={() => openLightbox(submittedImageItems, Math.max(0, imgIdx))}
                          className="block w-full truncate px-2 py-1.5 text-left text-[11px] text-[var(--ink-secondary)] cursor-pointer"
                        >
                          {f.name}
                        </button>
                      </div>
                    );
                  }
                  return (
                    <a
                      key={f.index}
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-center gap-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-2.5 text-xs text-[var(--ink-primary)]"
                    >
                      <FileText className="h-5 w-5 shrink-0 text-[var(--brand)]" />
                      <span className="truncate">{f.name}</span>
                    </a>
                  );
                })}
              </div>
            </Card>
          )}

          {showUploadForm && (
            <Card className="p-4 sm:p-5">
              <form onSubmit={handleSubmit} className="space-y-4">
                <div>
                  <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
                    {isResubmitMode
                      ? `重新提交答卷（第 ${(detail.submission?.revision ?? 0) + 1} 次）`
                      : '拍照交作业'}
                  </h2>
                  <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                    请保持纸面平整、光线充足，支持连续拍摄多页或上传 PDF（最多 20 个文件）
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

                {/* 专为手机与微信打磨的独立入口按钮：拍照 + 相册选图 + 上传 PDF */}
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => cameraInputRef.current?.click()}
                    className="flex min-h-[76px] flex-col items-center justify-center gap-1.5 rounded-[6px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-3 py-3 text-[var(--brand-ink)] transition-[transform,background-color] active:scale-[0.97] hover:bg-[var(--brand)]/10 disabled:opacity-50 cursor-pointer"
                  >
                    <Camera className="h-5 w-5 text-[var(--brand)]" />
                    <span className="text-sm font-semibold">拍照上传</span>
                    <span className="text-[11px] text-[var(--brand-ink)]/75">调用后置相机</span>
                  </button>

                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => albumInputRef.current?.click()}
                    className="flex min-h-[76px] flex-col items-center justify-center gap-1.5 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-3 text-[var(--ink-primary)] transition-[transform,background-color] active:scale-[0.97] hover:bg-[var(--bg-canvas)] disabled:opacity-50 cursor-pointer"
                  >
                    <ImagePlus className="h-5 w-5 text-[var(--ink-secondary)]" />
                    <span className="text-sm font-semibold">相册选图</span>
                    <span className="text-[11px] text-[var(--ink-muted)]">支持多选自动压缩</span>
                  </button>

                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => pdfInputRef.current?.click()}
                    className="col-span-2 flex min-h-[48px] items-center justify-center gap-2 rounded-[6px] border border-dashed border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-2.5 text-[var(--ink-primary)] transition-[transform,background-color] active:scale-[0.98] hover:border-[var(--brand)] hover:bg-[var(--bg-subtle)] disabled:opacity-50 cursor-pointer sm:col-span-1 sm:min-h-[76px] sm:flex-col sm:gap-1.5 sm:py-3"
                  >
                    <FileText className="h-5 w-5 shrink-0 text-[var(--brand)]" />
                    <span className="text-sm font-semibold">上传 PDF</span>
                    <span className="text-[11px] text-[var(--ink-muted)]">单文件 ≤ 20 MB</span>
                  </button>
                </div>

                <StudentUploadThumbList
                  files={draftFiles}
                  onMove={moveDraftFile}
                  onRemove={removeDraftFile}
                  disabled={isSubmitting}
                />

                <div>
                  <label
                    htmlFor="student-submit-note"
                    className="mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]"
                  >
                    给老师留言（选填）
                  </label>
                  <Textarea
                    id="student-submit-note"
                    rows={2}
                    maxLength={1000}
                    disabled={isSubmitting}
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="例如：第 14 题的第二问写了两种解法，请老师指正"
                    className="text-sm"
                  />
                </div>

                <FormError>{formError}</FormError>

                {uploadStage && (
                  <div
                    data-slot="student-upload-progress"
                    className="space-y-1.5 rounded-[6px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/60 px-3.5 py-2.5"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs font-medium text-[var(--brand-ink)]">
                      <span>
                        {uploadStage.phase === 'compressing'
                          ? `正在处理图片（${uploadStage.done}/${uploadStage.total}）…`
                          : `正在上传 ${uploadStage.percent}%`}
                      </span>
                      <span className="font-mono-data text-[11px]">
                        {uploadStage.phase === 'compressing'
                          ? `${Math.round((uploadStage.done / Math.max(1, uploadStage.total)) * 100)}%`
                          : `${uploadStage.percent}%`}
                      </span>
                    </div>
                    <div
                      role="progressbar"
                      aria-label="作业上传进度"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={
                        uploadStage.phase === 'compressing'
                          ? Math.round((uploadStage.done / Math.max(1, uploadStage.total)) * 100)
                          : uploadStage.percent
                      }
                      className="h-1.5 w-full overflow-hidden rounded-full bg-white/80 ring-1 ring-inset ring-[var(--brand-border)]"
                    >
                      <div
                        className="h-full rounded-full bg-[var(--brand)] transition-[width] duration-150"
                        style={{
                          width: `${
                            uploadStage.phase === 'compressing'
                              ? Math.max(8, Math.round((uploadStage.done / Math.max(1, uploadStage.total)) * 100))
                              : Math.max(4, uploadStage.percent)
                          }%`,
                        }}
                      />
                    </div>
                  </div>
                )}

                <Button
                  type="submit"
                  variant="brand"
                  size="lg"
                  loading={isSubmitting}
                  disabled={isSubmitting}
                  className="h-11 w-full rounded-[4px] text-sm font-semibold"
                >
                  <Upload className="h-4 w-4" />
                  {uploadStage
                    ? uploadStage.phase === 'compressing'
                      ? '正在处理图片…'
                      : `正在上传 ${uploadStage.percent}%`
                    : isResubmitMode
                      ? `重新提交（第 ${(detail.submission?.revision ?? 0) + 1} 次）`
                      : '提交作业'}
                </Button>
              </form>
            </Card>
          )}
        </div>
      )}

      {/* ==================== 状态分支 2：等待批改/发还 或 未交已截止 ==================== */}
      {!detail.canSubmit && detail.state !== 'returned' && (
        <Card className="p-4 sm:p-5">
          {detail.state === 'not_submitted' ? (
            <div className="flex items-start gap-3 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-4">
              <Lock className="mt-0.5 h-5 w-5 shrink-0 text-[var(--ink-muted)]" />
              <div>
                <p className="text-sm font-semibold text-[var(--ink-primary)]">该作业已截止关闭</p>
                <p className="mt-1 text-xs text-[var(--ink-secondary)]">
                  当前作业未提交且已关闭通道。如需补交，请联系任课老师重新开放作业。
                </p>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3 rounded-[6px] border border-[var(--verdict-info-border)] bg-[var(--verdict-info-tint)] p-4">
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <Clock3 className="mt-0.5 h-5 w-5 shrink-0 text-[var(--verdict-info)]" />
                  <div>
                    <p className="text-sm font-semibold text-[var(--verdict-info)]">
                      {detail.state === 'submitted'
                        ? '已提交，等待老师送批'
                        : detail.state === 'grading'
                          ? '老师正在批改中'
                          : '批改已完成，等待老师核对发还'}
                    </p>
                    <p className="mt-1 text-xs text-[var(--ink-secondary)]">
                      {detail.submission
                        ? `第 ${detail.submission.revision} 次提交 · 交卷时间 ${formatDateTime(detail.submission.submittedAt)}。页面每 10 秒自动检查发还进度，老师发还后即可查看得分与红笔批注。`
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
                  className="shrink-0 rounded-[4px]"
                >
                  <RefreshCw className={cn('h-3.5 w-3.5', detailQuery.isFetching && 'animate-spin')} />
                  刷新状态
                </Button>
              </div>

              {detail.submission && (
                <div className="space-y-2.5">
                  <p className="text-xs font-medium text-[var(--ink-secondary)]">
                    我已提交的原卷（{detail.submission.files.length} 个文件）
                  </p>
                  {detail.submission.note && (
                    <p className="rounded-lg bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--ink-secondary)]">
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
                          <div
                            key={f.index}
                            className="overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] text-left"
                          >
                            <div
                              onClick={() => openLightbox(submittedImageItems, Math.max(0, imgIdx))}
                              className="aspect-[4/3] w-full bg-[var(--bg-canvas)] cursor-zoom-in"
                            >
                              <SafeImage
                                src={url}
                                alt={f.name}
                                compact
                                fallbackLabel="原卷加载失败"
                                fallbackClassName="h-full w-full rounded-none border-0"
                                className="h-full w-full object-cover"
                              />
                            </div>
                            <button
                              type="button"
                              onClick={() => openLightbox(submittedImageItems, Math.max(0, imgIdx))}
                              className="block w-full truncate px-2 py-1.5 text-left text-[11px] text-[var(--ink-secondary)] cursor-pointer"
                            >
                              {f.name}
                            </button>
                          </div>
                        );
                      }
                      return (
                        <a
                          key={f.index}
                          href={url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-center gap-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-2.5 text-xs text-[var(--ink-primary)]"
                        >
                          <FileText className="h-5 w-5 shrink-0 text-[var(--brand)]" />
                          <span className="truncate">{f.name}</span>
                        </a>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </Card>
      )}

      {/* ==================== 状态分支 3：已发还反馈视图 ==================== */}
      {detail.state === 'returned' && feedback && (
        <div className="space-y-4">
          {/* 青瓷批改成绩单主卡片（总得分印章使用克制朱红，与钴青蓝主色拉开层次） */}
          <Card className="overflow-hidden border-[var(--brand-border)]/80">
            <div className="bg-gradient-to-br from-[var(--brand-tint)]/75 via-[var(--bg-surface)] to-[var(--bg-surface)] p-4 sm:p-5">
              <div className="flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-[var(--brand-ink)]">批改成绩单</p>
                  <p className="mt-1 text-xs text-[var(--ink-muted)]">
                    发还时间：{formatDateTime(feedback.returnedAt)}
                  </p>
                  <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs">
                    <Badge tone="correct">满分 {feedbackSummary.correct} 题</Badge>
                    {feedbackSummary.wrongOrPartial > 0 && (
                      <Badge tone="wrong">扣分/错题 {feedbackSummary.wrongOrPartial} 题</Badge>
                    )}
                  </div>
                </div>

                {/* 克制朱红得分印章 */}
                <div className="flex shrink-0 flex-col items-center justify-center rounded-[4px] border-2 border-[var(--verdict-wrong)]/75 bg-[var(--verdict-wrong-tint)]/70 px-4 py-2.5 text-center shadow-2xs">
                  <div className="flex items-baseline gap-1">
                    <span className="font-mono-data text-3xl font-bold leading-none text-[var(--verdict-wrong)]">
                      {formatScore(feedback.totalScore)}
                    </span>
                    {feedback.maxScore !== null && (
                      <span className="font-mono-data text-sm font-medium text-[var(--verdict-wrong)]/75">
                        / {formatScore(feedback.maxScore)}
                      </span>
                    )}
                  </div>
                  <span className="mt-1 text-[10px] font-medium tracking-wider text-[var(--verdict-wrong)]/85">
                    总得分
                  </span>
                </div>
              </div>

              {feedback.teacherNote && (
                <div className="mt-4 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)]/90 px-3.5 py-2.5">
                  <p className="text-[11px] font-medium text-[var(--ink-muted)]">老师总评</p>
                  <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed text-[var(--ink-primary)]">
                    {feedback.teacherNote}
                  </p>
                </div>
              )}

              {/* 两枚主操作按钮：下载红笔批注 PDF（精简/含讲评）+ 查看我的错题 */}
              <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="flex gap-2">
                  <Button
                    variant="brand"
                    size="lg"
                    loading={pdfDownloading === 'compact'}
                    disabled={pdfDownloading !== null}
                    onClick={() => void handleDownloadPdf('compact')}
                    className="h-10 flex-1 rounded-[4px] text-xs sm:text-sm"
                  >
                    <Download className="h-4 w-4" />
                    下载红笔批注 PDF
                  </Button>
                  <Button
                    variant="secondary"
                    size="lg"
                    loading={pdfDownloading === 'detailed'}
                    disabled={pdfDownloading !== null}
                    onClick={() => void handleDownloadPdf('detailed')}
                    title="下载附带逐题讲评的详细红笔批注 PDF"
                    className="h-10 shrink-0 rounded-[4px] px-3 text-xs"
                  >
                    含讲评版
                  </Button>
                </div>

                <Button
                  variant="secondary"
                  size="lg"
                  onClick={() => navigate('/student/mistakes')}
                  className="h-10 w-full rounded-[4px] text-xs sm:text-sm"
                >
                  <BookMarked className="h-4 w-4 text-[var(--brand)]" />
                  查看我的错题
                </Button>
              </div>
            </div>
          </Card>

          {/* 原卷翻页对照区（折叠式，不挤占手机小屏） */}
          {feedback.pageCount > 0 && (
            <Card className="overflow-hidden">
              <button
                type="button"
                aria-expanded={paperViewerOpen}
                onClick={() => setPaperViewerOpen((v) => !v)}
                className="flex w-full items-center justify-between px-4 py-3.5 text-left hover:bg-[var(--bg-subtle)] cursor-pointer sm:px-5"
              >
                <div>
                  <p className="font-display text-sm font-semibold text-[var(--ink-primary)]">
                    原卷翻页对照
                  </p>
                  <p className="text-xs text-[var(--ink-muted)]">
                    共 {feedback.pageCount} 页 · 点击展开查看清晰答卷原图
                  </p>
                </div>
                <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--bg-subtle)] text-[var(--ink-secondary)]">
                  {paperViewerOpen ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                </span>
              </button>

              {paperViewerOpen && (
                <div className="border-t border-[var(--border-default)] bg-[var(--bg-subtle)]/70 p-4">
                  <div className="flex items-center justify-between gap-2 pb-3">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={currentPage <= 1}
                      onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                    >
                      <ChevronLeft className="h-4 w-4" />
                      上一页
                    </Button>
                    <span className="font-mono-data text-xs font-medium text-[var(--ink-secondary)]">
                      第 {currentPage} / {feedback.pageCount} 页
                    </span>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={currentPage >= feedback.pageCount}
                      onClick={() => setCurrentPage((p) => Math.min(feedback.pageCount, p + 1))}
                    >
                      下一页
                      <ChevronRight className="h-4 w-4" />
                    </Button>
                  </div>

                  <div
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
                    className="block w-full overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-white cursor-zoom-in"
                  >
                    <SafeImage
                      src={studentApi.myAssignmentPageUrl(detail.id, currentPage, 'preview')}
                      alt={`答卷原卷 第 ${currentPage} 页`}
                      fallbackLabel={`第 ${currentPage} 页原卷加载失败`}
                      fallbackClassName="min-h-[220px] rounded-none border-0"
                      className="mx-auto max-h-[420px] w-full object-contain"
                    />
                  </div>
                  <p className="mt-2 text-center text-[11px] text-[var(--ink-muted)]">
                    轻触图片可全屏放大查看高清原卷
                  </p>
                </div>
              )}
            </Card>
          )}

          {/* 逐题反馈卡片流 */}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
                逐题批改反馈
              </h2>
              <SegmentedControl<QuestionFilter>
                aria-label="筛选题目反馈"
                size="sm"
                value={questionFilter}
                onValueChange={setQuestionFilter}
                options={[
                  { value: 'all', label: `全部 (${feedbackSummary.total})` },
                  { value: 'wrong', label: `仅错题与扣分 (${feedbackSummary.wrongOrPartial})` },
                ]}
              />
            </div>

            {!feedback.showAnswers && (
              <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-2.5 text-xs text-[var(--ink-muted)]">
                本次作业暂未公开参考答案
              </div>
            )}

            {visibleResults.length === 0 ? (
              <Card className="p-6 text-center">
                <CheckCircle2 className="mx-auto h-7 w-7 text-[var(--verdict-correct)]" />
                <p className="mt-2 text-sm font-medium text-[var(--ink-primary)]">
                  太棒了，本次作业没有错题或扣分项！
                </p>
              </Card>
            ) : (
              visibleResults.map((item) => (
                <FeedbackQuestionCard
                  key={item.id}
                  item={item}
                  showAnswers={feedback.showAnswers}
                />
              ))
            )}
          </div>
        </div>
      )}

      <StudentImageLightbox
        items={lightboxItems}
        initialIndex={lightboxIndex}
        open={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
      />
    </div>
  );
}

function FeedbackQuestionCard({
  item,
  showAnswers,
}: {
  item: StudentAssignmentFeedbackResult;
  showAnswers: boolean;
}) {
  const [answerOpen, setAnswerOpen] = useState(false);
  const verdictMeta = getVerdictMeta(item.verdict);
  const errorTagMeta = getErrorTagMeta(item.errorTag);
  const hasReferenceContent =
    showAnswers &&
    (Boolean(item.answerLatex.trim()) ||
      Boolean(item.analysisLatex.trim()) ||
      item.rubric.length > 0);

  return (
    <Card className="p-4 sm:p-5">
      {/* 顶栏：题号 + 裁决徽章 + 错因标签 + 得分 */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-display text-sm font-semibold text-[var(--ink-primary)]">
            第 {item.questionNo} 题
          </span>
          <Badge tone={verdictMeta.tone}>
            <span aria-hidden="true">{verdictMeta.symbol}</span>
            {verdictMeta.label}
          </Badge>
          {errorTagMeta && <Badge tone={errorTagMeta.tone}>{errorTagMeta.label}</Badge>}
        </div>

        <span
          className={cn(
            'font-mono-data shrink-0 text-sm font-bold',
            verdictMeta.tone === 'correct'
              ? 'text-[var(--verdict-correct)]'
              : verdictMeta.tone === 'wrong'
                ? 'text-[var(--verdict-wrong)]'
                : 'text-[var(--verdict-review)]',
          )}
        >
          {formatScore(item.score)} / {formatScore(item.maxScore)}
        </span>
      </div>

      {/* 题干与选项、配图 */}
      {item.stemLatex && (
        <div className="mt-3 text-sm text-[var(--ink-primary)]">
          <MathText text={item.stemLatex} />
          {item.optionsJson.length > 0 && (
            <div className="mt-2 space-y-1 pl-1 text-xs text-[var(--ink-secondary)]">
              {item.optionsJson.map((opt, idx) => (
                <div key={idx}>
                  <MathText text={opt} />
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {item.figureSvg && (
        <div className="mt-3">
          <SvgFigure svg={item.figureSvg} className="w-full" />
        </div>
      )}

      {/* 我的作答 */}
      {item.studentAnswerLatex && (
        <div className="mt-3 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2.5">
          <p className="text-[11px] font-medium text-[var(--ink-muted)]">我的作答</p>
          <div className="mt-1 text-sm text-[var(--ink-primary)]">
            <MathText text={item.studentAnswerLatex} />
          </div>
        </div>
      )}

      {/* 老师评语 */}
      {item.comment && (
        <div className="mt-2.5 rounded-[4px] border border-[var(--brand-border)]/70 bg-[var(--brand-tint)]/55 px-3 py-2.5">
          <p className="text-[11px] font-medium text-[var(--brand)]">老师评语</p>
          <div className="mt-1 text-sm text-[var(--ink-primary)]">
            <MathText text={item.comment} />
          </div>
        </div>
      )}

      {/* 步骤采分明细 */}
      {item.stepScores.length > 0 && (
        <div className="mt-3 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-3">
          <p className="mb-2 text-[11px] font-medium text-[var(--ink-muted)]">步骤采分明细</p>
          <ul className="space-y-1.5">
            {item.stepScores.map((st, idx) => (
              <li
                key={st.stepId ?? `${st.step}-${idx}`}
                className="flex items-start justify-between gap-2 text-xs"
              >
                <div className="min-w-0 flex-1 text-[var(--ink-secondary)]">
                  <MathText text={st.step} />
                  {st.note && (
                    <span className="ml-1.5 text-[11px] text-[var(--ink-muted)]">（{st.note}）</span>
                  )}
                </div>
                <span className="font-mono-data shrink-0 font-semibold text-[var(--ink-primary)]">
                  {formatScore(st.score)} / {formatScore(st.maxScore)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* 严格按 showAnswers 控制参考答案与解析 */}
      {hasReferenceContent && (
        <div className="mt-3 border-t border-[var(--border-default)] pt-2.5">
          <button
            type="button"
            aria-expanded={answerOpen}
            onClick={() => setAnswerOpen((v) => !v)}
            className="inline-flex h-9 items-center gap-1.5 text-xs font-medium text-[var(--verdict-info)] hover:underline cursor-pointer"
          >
            {answerOpen ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
            {answerOpen ? '收起参考答案与解析' : '查看参考答案与解析'}
          </button>

          {answerOpen && (
            <div className="mt-2 space-y-2.5 rounded-[4px] border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)]/60 p-3 text-sm">
              {item.answerLatex && (
                <div>
                  <p className="text-[11px] font-medium text-[var(--verdict-correct)]">参考答案</p>
                  <div className="mt-0.5 text-[var(--ink-primary)]">
                    <MathText text={item.answerLatex} />
                  </div>
                </div>
              )}
              {item.analysisLatex && (
                <div>
                  <p className="text-[11px] font-medium text-[var(--verdict-correct)]">详细解析</p>
                  <div className="mt-0.5 text-[var(--ink-primary)]">
                    <MathText text={item.analysisLatex} />
                  </div>
                </div>
              )}
              {item.rubric.length > 0 && (
                <div>
                  <p className="text-[11px] font-medium text-[var(--verdict-correct)]">评分要点</p>
                  <ul className="mt-1 space-y-1 text-xs text-[var(--ink-secondary)]">
                    {item.rubric.map((rb, idx) => (
                      <li key={rb.id ?? idx} className="flex justify-between gap-2">
                        <span>
                          <MathText text={rb.step} />
                        </span>
                        <span className="font-mono-data shrink-0 font-medium">
                          {formatScore(rb.points)} 分
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
