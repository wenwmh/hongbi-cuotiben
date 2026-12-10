import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  BookMarked,
  Camera,
  CheckCheck,
  CheckCircle2,
  ChevronRight,
  Clock,
  ImagePlus,
  Search,
  Send,
  Sparkles,
  Star,
  X,
} from 'lucide-react';
import type { StudentMistakeView } from '@hongbi/schema';
import { studentApi } from '@/lib/studentApi';
import {
  prepareSingleQuestionPhoto,
  SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES,
  UPLOAD_COMPRESS_THRESHOLD_BYTES,
} from '@/lib/files';
import { formatDateTime } from '@/lib/format';
import {
  getReviewReminder,
  matchTierBadgeClass,
  MISTAKE_IMAGE_MAX_BYTES,
  mistakesApi,
  resolveCorrectionImageMime,
  resolveCorrectionImageMimeAsync,
  reviewVerdictMeta,
  splitHighlightSegments,
} from '@/lib/mistakesApi';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { Badge, Button, Card, EmptyState, FormError, Input, Spinner, Textarea, cn } from '@/components/ui/primitives';
import { formatMathSummaryText, MathText } from '@/components/MathText';
import { QuestionFigure } from '@/components/QuestionFigure';
import { SafeImage } from '@/components/SafeImage';
import { useToast } from '@/app/providers';
import { formatFileSize, StudentImageLightbox, type LightboxImageItem } from './studentUi';

type MistakeFilter = 'all' | 'uncorrected' | 'corrected' | 'favorite';

function renderHighlighted(text: string, terms?: readonly string[]) {
  const segments = splitHighlightSegments(text, terms);
  if (segments.length === 1 && !segments[0].hit) return text;
  return segments.map((seg, i) =>
    seg.hit ? (
      <mark
        key={i}
        className="rounded-[2px] bg-[#DBEAFE] px-0.5 text-[var(--ink-primary)]"
      >
        {seg.text}
      </mark>
    ) : (
      <span key={i}>{seg.text}</span>
    ),
  );
}

const FILTER_OPTIONS: Array<{ value: MistakeFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'uncorrected', label: '待订正' },
  { value: 'corrected', label: '已订正' },
  { value: 'favorite', label: '收藏' },
];

export function StudentMistakesPage() {
  const queryClient = useQueryClient();
  const { push } = useToast();

  const [filter, setFilter] = useState<MistakeFilter>('all');
  const [searchInput, setSearchInput] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [pinnedDetail, setPinnedDetail] = useState<StudentMistakeView | null>(null);
  const [imageSearchState, setImageSearchState] = useState<{
    extractedQuery: string;
    extractedSummary: string;
    items: StudentMistakeView[];
  } | null>(null);
  const imageSearchInputRef = useRef<HTMLInputElement>(null);
  const listTopRef = useRef<HTMLDivElement>(null);

  const resetFocus = () => {
    setSelectedId(null);
    setPinnedDetail(null);
    if (listTopRef.current) {
      listTopRef.current.scrollTop = 0;
    }
  };

  const queryParams = useMemo(() => {
    return {
      ...(filter === 'favorite' ? { favorite: true } : {}),
      ...(filter === 'uncorrected' ? { corrected: false } : {}),
      ...(filter === 'corrected' ? { corrected: true } : {}),
      ...(searchInput.trim() ? { q: searchInput.trim() } : {}),
    };
  }, [filter, searchInput]);

  const mistakesQuery = useQuery({
    queryKey: ['student', 'mistakes', queryParams],
    queryFn: () => studentApi.listMyMistakes(queryParams),
  });

  const imageSearchMutation = useMutation({
    mutationFn: async (file: File) => {
      const prepared = await prepareSingleQuestionPhoto(file, {
        maxBytes: MISTAKE_IMAGE_MAX_BYTES,
        compressOverBytes: UPLOAD_COMPRESS_THRESHOLD_BYTES,
      });
      return mistakesApi.searchStudentMistakesByImage({
        imageData: prepared.data,
        imageMime: prepared.mime,
        limit: 20,
      });
    },
    onSuccess: (res) => {
      setImageSearchState(res);
      resetFocus();
      push(
        res.items.length > 0
          ? `已识别题目，找到 ${res.items.length} 道同类错题`
          : '已识别题目，暂未在错题本中找到高度匹配的同类题',
        res.items.length > 0 ? 'success' : 'info',
      );
    },
    onError: (err) => {
      push((err as Error).message || '拍照找同类错题失败，请重试', 'error');
    },
  });

  const mistakes = imageSearchState ? imageSearchState.items : (mistakesQuery.data ?? []);

  const activeMistake = useMemo(() => {
    if (selectedId) {
      if (pinnedDetail && pinnedDetail.id === selectedId) {
        return pinnedDetail;
      }
      const hit = mistakes.find((m) => m.id === selectedId);
      if (hit) return hit;
    }
    if (pinnedDetail && mobileDetailOpen) {
      return pinnedDetail;
    }
    if (mistakes.length === 0) return null;
    return mistakes[0];
  }, [mistakes, selectedId, pinnedDetail, mobileDetailOpen]);

  useEffect(() => {
    if (mobileDetailOpen && !activeMistake) {
      setMobileDetailOpen(false);
    }
  }, [mobileDetailOpen, activeMistake]);

  const patchMutation = useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: { favorite?: boolean; mastered?: boolean } }) =>
      studentApi.patchMyMistake(id, patch),
    onSuccess: (updated) => {
      setPinnedDetail((cur) => (cur?.id === updated.id || selectedId === updated.id ? updated : cur));
      setImageSearchState((prev) =>
        prev
          ? {
              ...prev,
              items: prev.items.map((m) => (m.id === updated.id ? { ...updated, matchMeta: m.matchMeta } : m)),
            }
          : prev,
      );
      queryClient.setQueryData<StudentMistakeView[]>(['student', 'mistakes', queryParams], (prev) =>
        prev ? prev.map((m) => (m.id === updated.id ? { ...updated, matchMeta: m.matchMeta } : m)) : prev,
      );
      void queryClient.invalidateQueries({ queryKey: ['student', 'mistakes'] });
    },
    onError: (err) => {
      push(`操作失败：${(err as Error).message}`, 'error');
    },
  });

  const openMistake = (id: string) => {
    setSelectedId(id);
    setPinnedDetail(null);
    setMobileDetailOpen(true);
  };

  return (
    <div className="space-y-4">
      <div className={cn(mobileDetailOpen && 'hidden lg:block')}>
        <h1 className="font-display text-xl font-semibold tracking-tight text-[var(--ink-primary)]">
          个人错题本
        </h1>
        <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
          老师发还的错题会自动沉淀在此，支持文字与拍照订正并沉淀订正历程
        </p>
      </div>

      {/* 手机/平板进入全屏详情时隐藏顶部搜索筛选栏，桌面端常驻 */}
      <div className={cn('space-y-2.5', mobileDetailOpen && 'hidden lg:block')}>
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ink-muted)]" />
            <Input
              aria-label="搜索错题"
              value={searchInput}
              onChange={(e) => {
                setSearchInput(e.target.value);
                setImageSearchState(null);
                resetFocus();
              }}
              placeholder="搜索题干、错题标题或关键词…"
              className="h-10 rounded-[4px] pl-9 pr-9"
            />
            {searchInput && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => {
                  setSearchInput('');
                  setImageSearchState(null);
                  resetFocus();
                }}
                className="absolute right-2 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:bg-black/5 hover:text-[var(--ink-primary)] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
          <input
            ref={imageSearchInputRef}
            type="file"
            accept="image/*"
            aria-label="拍照找同类错题文件选择"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) imageSearchMutation.mutate(file);
              e.target.value = '';
            }}
          />
          <Button
            type="button"
            variant="secondary"
            aria-label="拍照找同类错题"
            title="拍下题目照片，在错题本中找同类错题"
            loading={imageSearchMutation.isPending}
            disabled={imageSearchMutation.isPending}
            onClick={() => imageSearchInputRef.current?.click()}
            className="h-10 shrink-0 rounded-[4px] px-3"
          >
            <Camera className="h-4 w-4 text-[var(--brand)]" />
            <span className="text-xs font-medium">拍照搜题</span>
          </Button>
        </div>

        {imageSearchState && (
          <div className="flex items-start justify-between gap-2 rounded-[6px] border border-[var(--brand)]/25 bg-[var(--brand-tint)]/65 px-3 py-2 text-xs">
            <div className="min-w-0 flex-1 text-[var(--ink-primary)]">
              <span className="font-semibold text-[var(--brand)]">拍照识别：</span>
              <span>「{imageSearchState.extractedSummary}」</span>
              <span className="ml-1 font-mono-data text-[var(--ink-secondary)]">
                · 命中 {imageSearchState.items.length} 道同类错题
              </span>
            </div>
            <button
              type="button"
              aria-label="清除拍照找同类错题结果"
              onClick={() => {
                setImageSearchState(null);
                resetFocus();
              }}
              className="shrink-0 rounded-[4px] p-0.5 text-[var(--ink-muted)] hover:bg-black/5 hover:text-[var(--ink-primary)] cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="错题筛选">
          {FILTER_OPTIONS.map((opt) => {
            const active = filter === opt.value && !imageSearchState;
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setFilter(opt.value);
                  setImageSearchState(null);
                  resetFocus();
                }}
                className={cn(
                  'inline-flex h-9 items-center rounded-full border px-3.5 text-xs font-medium transition-colors cursor-pointer',
                  active
                    ? 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand)]'
                    : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--border-strong)]',
                )}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      {mistakesQuery.isLoading || imageSearchMutation.isPending ? (
        <div className="flex items-center justify-center py-16 text-sm text-[var(--ink-secondary)]">
          <Spinner className="mr-2" />
          {imageSearchMutation.isPending ? '正在识别题目并检索同类错题…' : '正在加载错题本…'}
        </div>
      ) : mistakesQuery.isError && !imageSearchState ? (
        <Card className="p-6 text-center">
          <p className="text-sm text-[var(--verdict-wrong)]">
            加载错题失败：{(mistakesQuery.error as Error).message}
          </p>
          <Button
            variant="secondary"
            size="sm"
            className="mt-3"
            onClick={() => void mistakesQuery.refetch()}
          >
            重试
          </Button>
        </Card>
      ) : mistakes.length === 0 ? (
        <EmptyState
          icon={<BookMarked className="h-9 w-9 text-[var(--ink-muted)]" />}
          title={
            imageSearchState || searchInput.trim() || filter !== 'all'
              ? '没有符合条件的错题'
              : '错题本还是空的'
          }
          description={
            imageSearchState
              ? '已识别题目，但在你的错题本中未找到高度匹配的同类题，可清除拍照结果查看全部错题。'
              : searchInput.trim() || filter !== 'all'
                ? '试试切换其他筛选胶囊或清空搜索关键词。'
                : '老师批改并发还作业后，错题与扣分题会自动收入这里，方便随时拍照订正。'
          }
          action={
            imageSearchState || searchInput.trim() || filter !== 'all' ? (
              <Button
                variant="secondary"
                onClick={() => {
                  setFilter('all');
                  setSearchInput('');
                  setImageSearchState(null);
                  resetFocus();
                }}
              >
                查看全部错题
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="lg:grid lg:grid-cols-[340px_minmax(0,1fr)] lg:items-start lg:gap-4">
          {/* 左侧 / 手机端错题列表 */}
          <div
            ref={listTopRef}
            className={cn(
              'space-y-2.5 rounded-[6px] bg-[var(--bg-canvas)]/70 p-2',
              mobileDetailOpen && 'hidden lg:block',
            )}
          >
            {mistakes.map((m) => {
              const isSelected = activeMistake?.id === m.id;
              const reviewReminder = getReviewReminder(m);
              const matchedTerms = m.matchMeta?.matchedTerms;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => openMistake(m.id)}
                  className={cn(
                    'relative w-full overflow-hidden rounded-[6px] border p-3.5 text-left shadow-2xs transition-[border-color,box-shadow,transform] duration-150 active:scale-[0.99] cursor-pointer',
                    isSelected
                      ? 'border-[var(--brand)] bg-[var(--brand-tint)]/45'
                      : 'border-[var(--border-default)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]',
                  )}
                >
                  {isSelected && (
                    <span
                      aria-hidden="true"
                      className="absolute inset-y-0 left-0 w-[3px] bg-[var(--brand)]"
                    />
                  )}
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {m.matchMeta && (
                          <span
                            className={cn(
                              'inline-flex items-center rounded-[3px] border px-1.5 py-0.5 font-mono-data text-[10px] font-medium leading-none',
                              matchTierBadgeClass(m.matchMeta.tier),
                            )}
                          >
                            {m.matchMeta.label} {m.matchMeta.score}%
                          </span>
                        )}
                        {m.corrected ? (
                          <Badge tone="correct">已订正 {m.correctionCount} 次</Badge>
                        ) : (
                          <Badge tone="wrong">待订正</Badge>
                        )}
                        {m.mastered && <Badge tone="info">已掌握</Badge>}
                        {reviewReminder && (
                          <span className="inline-flex items-center gap-0.5 rounded-[3px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)]/80 px-1.5 py-0.5 text-[10px] font-medium text-[var(--verdict-review)]">
                            <Clock className="h-2.5 w-2.5" aria-hidden="true" />
                            {reviewReminder.label}
                          </span>
                        )}
                        {m.favorite && (
                          <Star
                            className="h-3.5 w-3.5 fill-amber-500 text-amber-500"
                            aria-label="已收藏"
                          />
                        )}
                      </div>

                      <p className="line-clamp-2 font-display text-sm font-semibold leading-snug text-[var(--ink-primary)]">
                        {renderHighlighted(m.title, matchedTerms)}
                      </p>

                      <p className="line-clamp-2 text-[11px] leading-relaxed text-[var(--ink-secondary)]">
                        {renderHighlighted(formatMathSummaryText(m.stemLatex), matchedTerms)}
                      </p>

                      {m.source && (
                        <p className="truncate text-[11px] text-[var(--ink-muted)]">
                          {[
                            m.source.className,
                            m.source.assignmentTitle,
                            m.source.questionNo ? `第 ${m.source.questionNo} 题` : '',
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </p>
                      )}
                    </div>
                    <ChevronRight className="mt-1 h-4 w-4 shrink-0 text-[var(--ink-muted)] lg:hidden" />
                  </div>
                </button>
              );
            })}
          </div>

          {/* 右侧 / 手机端全屏错题详情 */}
          {activeMistake && (
            <div className={cn(!mobileDetailOpen && 'hidden lg:block')}>
              <MistakeDetailPanel
                key={activeMistake.id}
                mistake={activeMistake}
                onBack={() => {
                  setMobileDetailOpen(false);
                  setPinnedDetail(null);
                }}
                onToggleFavorite={() =>
                  patchMutation.mutate({
                    id: activeMistake.id,
                    patch: { favorite: !activeMistake.favorite },
                  })
                }
                onToggleMastered={() =>
                  patchMutation.mutate({
                    id: activeMistake.id,
                    patch: { mastered: !activeMistake.mastered },
                  })
                }
                patching={patchMutation.isPending}
                onCorrected={(updated) => {
                  setPinnedDetail(updated);
                  setImageSearchState((prev) =>
                    prev
                      ? {
                          ...prev,
                          items: prev.items.map((m) =>
                            m.id === updated.id ? { ...updated, matchMeta: m.matchMeta } : m,
                          ),
                        }
                      : prev,
                  );
                  queryClient.setQueryData<StudentMistakeView[]>(
                    ['student', 'mistakes', queryParams],
                    (prev) =>
                      prev
                        ? prev.map((m) => (m.id === updated.id ? { ...updated, matchMeta: m.matchMeta } : m))
                        : prev,
                  );
                  void queryClient.invalidateQueries({ queryKey: ['student', 'mistakes'] });
                }}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function MistakeDetailPanel({
  mistake,
  onBack,
  onToggleFavorite,
  onToggleMastered,
  patching,
  onCorrected,
}: {
  mistake: StudentMistakeView;
  onBack: () => void;
  onToggleFavorite: () => void;
  onToggleMastered: () => void;
  patching: boolean;
  onCorrected: (updated: StudentMistakeView) => void;
}) {
  const { push } = useToast();
  const submitLock = useSubmitLock();
  const recheckLock = useSubmitLock();
  const cameraRef = useRef<HTMLInputElement>(null);
  const albumRef = useRef<HTMLInputElement>(null);

  const [answer, setAnswer] = useState('');
  const [note, setNote] = useState('');
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imagePreviewUrl, setImagePreviewUrl] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [checkingIndex, setCheckingIndex] = useState<number | null>(null);

  const [lightboxItems, setLightboxItems] = useState<LightboxImageItem[]>([]);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  useEffect(() => {
    return () => {
      if (imagePreviewUrl && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(imagePreviewUrl);
      }
    };
  }, [imagePreviewUrl]);

  const clearSelectedImage = () => {
    if (imagePreviewUrl && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(imagePreviewUrl);
    }
    setImageFile(null);
    setImagePreviewUrl(null);
  };

  const applySelectedImage = (file: File) => {
    if (file.size === 0) {
      setFormError('所选图片为空文件');
      return;
    }
    if (file.size > SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES) {
      setFormError('订正照片超过 30 MB 上限，请先裁剪后重试');
      return;
    }
    if (imagePreviewUrl && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(imagePreviewUrl);
    }
    setImageFile(file);
    if (typeof URL.createObjectURL === 'function') {
      setImagePreviewUrl(URL.createObjectURL(file));
    } else {
      setImagePreviewUrl(null);
    }
  };

  const handleSelectImage = (file: File | undefined) => {
    if (!file) return;
    setFormError(null);
    const syncMime = resolveCorrectionImageMime(file);
    if (syncMime) {
      applySelectedImage(file);
      return;
    }
    void resolveCorrectionImageMimeAsync(file).then((asyncMime) => {
      if (!asyncMime) {
        setFormError('订正照片仅支持 JPEG、PNG 或 WebP 格式');
        return;
      }
      applySelectedImage(file);
    });
  };

  const correctionMutation = useMutation({
    mutationFn: async () => {
      const trimmedAnswer = answer.trim();
      const trimmedNote = note.trim();
      if (!trimmedAnswer && !imageFile) {
        throw new Error('请填写订正答案或拍摄上传订正照片');
      }
      const imagePayload = imageFile
        ? await prepareSingleQuestionPhoto(imageFile, {
            maxBytes: MISTAKE_IMAGE_MAX_BYTES,
            compressOverBytes: UPLOAD_COMPRESS_THRESHOLD_BYTES,
          })
        : undefined;
      return studentApi.addMyMistakeCorrection(mistake.id, {
        answer: trimmedAnswer,
        ...(trimmedNote ? { note: trimmedNote } : {}),
        ...(imagePayload ? { image: imagePayload } : {}),
      });
    },
    onSuccess: (updated) => {
      setAnswer('');
      setNote('');
      clearSelectedImage();
      setFormError(null);
      onCorrected(updated);
      push('订正记录已保存', 'success');
    },
    onError: (err) => {
      setFormError((err as Error).message || '保存订正失败，请重试');
    },
    onSettled: () => {
      submitLock.release();
    },
  });

  const submitAndCheckMutation = useMutation({
    mutationFn: async () => {
      const trimmedAnswer = answer.trim();
      const trimmedNote = note.trim();
      if (!trimmedAnswer && !imageFile) {
        throw new Error('请填写订正答案或拍摄上传订正照片');
      }
      const prepared = imageFile
        ? await prepareSingleQuestionPhoto(imageFile, {
            maxBytes: MISTAKE_IMAGE_MAX_BYTES,
            compressOverBytes: UPLOAD_COMPRESS_THRESHOLD_BYTES,
          })
        : undefined;
      return mistakesApi.checkStudentMistakeCorrection(mistake.id, {
        answer: trimmedAnswer || undefined,
        ...(trimmedNote ? { note: trimmedNote } : {}),
        ...(prepared ? { imageData: prepared.data, imageMime: prepared.mime } : {}),
        saveCorrection: true,
      });
    },
    onSuccess: (res) => {
      setAnswer('');
      setNote('');
      clearSelectedImage();
      setFormError(null);
      onCorrected(res.mistake);
      const verdictLabel = reviewVerdictMeta(res.review.verdict).label;
      push(`AI 检查完成：${verdictLabel}`, res.review.verdict === 'correct' ? 'success' : 'info');
    },
    onError: (err) => {
      setFormError((err as Error).message || 'AI 检查订正失败，请重试');
    },
    onSettled: () => {
      submitLock.release();
    },
  });

  const recheckExistingMutation = useMutation({
    mutationFn: (index: number) =>
      mistakesApi.checkStudentMistakeCorrection(mistake.id, { correctionIndex: index }),
    onMutate: (index) => {
      setCheckingIndex(index);
    },
    onSuccess: (res) => {
      onCorrected(res.mistake);
      const verdictLabel = reviewVerdictMeta(res.review.verdict).label;
      push(`AI 复批完成：${verdictLabel}`, res.review.verdict === 'correct' ? 'success' : 'info');
    },
    onError: (err) => {
      push((err as Error).message || 'AI 复批失败，请重试', 'error');
    },
    onSettled: () => {
      setCheckingIndex(null);
      recheckLock.release();
    },
  });

  const triggerRecheckExisting = (index: number) => {
    recheckLock.trigger(() => recheckExistingMutation.mutate(index));
  };

  const handleSubmitCorrection = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!answer.trim() && !imageFile) {
      setFormError('请填写订正答案或拍摄上传订正照片');
      return;
    }
    submitLock.trigger(() => correctionMutation.mutate());
  };

  const handleSubmitAndAiCheck = () => {
    setFormError(null);
    if (!answer.trim() && !imageFile) {
      setFormError('请填写订正答案或拍摄上传订正照片');
      return;
    }
    submitLock.trigger(() => submitAndCheckMutation.mutate());
  };

  const allowShowAnswers = mistake.source ? mistake.source.showAnswers : true;
  const hasVisibleAnalysis = allowShowAnswers && Boolean(mistake.analysisLatex.trim());
  const reversedCorrections = useMemo(
    () => [...mistake.corrections].reverse(),
    [mistake.corrections],
  );
  const isSubmitting =
    submitLock.locked || correctionMutation.isPending || submitAndCheckMutation.isPending;

  return (
    <div className="space-y-4">
      {/* 手机/平板全屏详情返回栏 */}
      <div className="flex items-center justify-between lg:hidden">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex h-10 items-center gap-1.5 rounded-[4px] px-2 text-sm font-medium text-[var(--ink-secondary)] hover:bg-black/5 hover:text-[var(--ink-primary)] cursor-pointer"
        >
          <ArrowLeft className="h-4 w-4" />
          返回错题列表
        </button>
      </div>

      {/* 错题主体卡片 */}
      <Card className="p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1.5">
            {mistake.source && (
              <div className="flex flex-wrap items-center gap-1.5">
                {mistake.source.className && <Badge tone="neutral">{mistake.source.className}</Badge>}
                {mistake.source.assignmentTitle && (
                  <Badge tone="neutral">{mistake.source.assignmentTitle}</Badge>
                )}
                {mistake.source.questionNo && (
                  <Badge tone="brand">第 {mistake.source.questionNo} 题</Badge>
                )}
              </div>
            )}
            <h2 className="font-display text-base font-semibold leading-snug text-[var(--ink-primary)] sm:text-lg">
              {mistake.title}
            </h2>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={patching}
              aria-label={mistake.favorite ? '取消收藏此错题' : '收藏此错题'}
              aria-pressed={mistake.favorite}
              onClick={onToggleFavorite}
              className={cn(
                'h-9 rounded-[4px] px-3',
                mistake.favorite && 'border-amber-300 bg-amber-50 text-amber-700',
              )}
            >
              <Star className={cn('h-3.5 w-3.5', mistake.favorite && 'fill-amber-500 text-amber-500')} />
              {mistake.favorite ? '已收藏' : '收藏'}
            </Button>

            <Button
              variant="secondary"
              size="sm"
              disabled={patching}
              aria-pressed={mistake.mastered}
              onClick={onToggleMastered}
              className={cn(
                'h-9 rounded-[4px] px-3',
                mistake.mastered &&
                  'border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] text-[var(--verdict-correct)]',
              )}
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              {mistake.mastered ? '已掌握' : '标为已掌握'}
            </Button>
          </div>
        </div>

        {/* 原题题干与配图 */}
        <div className="mt-4 space-y-3 border-t border-[var(--border-default)] pt-4">
          <div>
            <p className="text-[11px] font-medium text-[var(--ink-muted)]">原题题干</p>
            <div className="mt-1.5 text-sm text-[var(--ink-primary)]">
              <MathText text={mistake.stemLatex} />
            </div>
          </div>

          {(mistake.hasFigureImage || mistake.figureSvg) && (
            <QuestionFigure
              imageUrl={mistake.hasFigureImage ? studentApi.myMistakeFigureUrl(mistake.id) : null}
              svg={mistake.figureSvg}
              mode={mistake.figureMode ?? 'auto'}
              className="w-full"
            />
          )}

          {/* 当时错解 */}
          {mistake.studentWrongLatex && (
            <div className="rounded-[4px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)]/65 px-3.5 py-2.5">
              <p className="text-[11px] font-medium text-[var(--verdict-wrong)]">当时错解</p>
              <div className="mt-1 text-sm text-[var(--ink-primary)]">
                <MathText text={mistake.studentWrongLatex} />
              </div>
            </div>
          )}

          {/* 参考解析（严格尊重作业 showAnswers 设置） */}
          {hasVisibleAnalysis ? (
            <div className="rounded-[4px] border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)]/60 px-3.5 py-2.5">
              <p className="text-[11px] font-medium text-[var(--verdict-correct)]">参考解析</p>
              <div className="mt-1 text-sm text-[var(--ink-primary)]">
                <MathText text={mistake.analysisLatex} />
              </div>
            </div>
          ) : mistake.source && !mistake.source.showAnswers ? (
            <p className="rounded-lg bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--ink-muted)]">
              本次作业暂未公开参考解析
            </p>
          ) : null}
        </div>
      </Card>

      {/* 拍照 + 文字订正表单 */}
      <Card className="p-4 sm:p-5">
        <form onSubmit={handleSubmitCorrection} className="space-y-3.5">
          <div>
            <h3 className="font-display text-sm font-semibold text-[var(--ink-primary)]">
              记录新一次订正
            </h3>
            <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
              可输入文字订正思路，或直接拍下手写订正过程（JPEG / PNG / WebP，≤ 8 MB）
            </p>
          </div>

          <div>
            <label
              htmlFor={`corr-answer-${mistake.id}`}
              className="mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]"
            >
              订正答案与解题思路
            </label>
            <Textarea
              id={`corr-answer-${mistake.id}`}
              rows={3}
              disabled={isSubmitting}
              value={answer}
              onChange={(e) => {
                setAnswer(e.target.value);
                if (formError) setFormError(null);
              }}
              placeholder="写下正确的推导步骤或最终答案…"
              className="text-sm"
            />
          </div>

          <input
            ref={cameraRef}
            type="file"
            accept="image/*"
            capture="environment"
            aria-label="拍订正照片"
            className="hidden"
            onChange={(e) => {
              void handleSelectImage(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
          <input
            ref={albumRef}
            type="file"
            accept="image/*"
            aria-label="选择订正照片"
            className="hidden"
            onChange={(e) => {
              void handleSelectImage(e.target.files?.[0]);
              e.target.value = '';
            }}
          />

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              disabled={isSubmitting}
              onClick={() => cameraRef.current?.click()}
              className="h-10 rounded-[4px]"
            >
              <Camera className="h-4 w-4 text-[var(--brand)]" />
              拍订正照片
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={isSubmitting}
              onClick={() => albumRef.current?.click()}
              className="h-10 rounded-[4px]"
            >
              <ImagePlus className="h-4 w-4 text-[var(--ink-secondary)]" />
              从相册选图
            </Button>
          </div>

          {imageFile && (
            <div className="relative inline-flex max-w-full items-center gap-3 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-2.5 pr-10">
              {imagePreviewUrl ? (
                <img
                  src={imagePreviewUrl}
                  alt="待上传订正照片预览"
                  className="h-16 w-16 shrink-0 rounded-lg object-cover border border-[var(--border-default)]"
                />
              ) : (
                <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-canvas)] text-[var(--ink-muted)]">
                  <Camera className="h-5 w-5" />
                </div>
              )}
              <div className="min-w-0">
                <p className="truncate text-xs font-medium text-[var(--ink-primary)]">{imageFile.name}</p>
                <p className="font-mono-data text-[11px] text-[var(--ink-muted)]">
                  {formatFileSize(imageFile.size)}
                </p>
              </div>
              <button
                type="button"
                aria-label="清除订正照片"
                disabled={isSubmitting}
                onClick={clearSelectedImage}
                className="absolute right-2 top-2 inline-flex h-7 w-7 items-center justify-center rounded-full bg-black/10 text-[var(--ink-secondary)] hover:bg-[var(--brand)] hover:text-white cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          <div>
            <label
              htmlFor={`corr-note-${mistake.id}`}
              className="mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]"
            >
              反思笔记（选填）
            </label>
            <Input
              id={`corr-note-${mistake.id}`}
              disabled={isSubmitting}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="例如：之前忘记检验分母不为零"
              className="h-10 rounded-[4px]"
            />
          </div>

          <FormError>{formError}</FormError>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Button
              type="submit"
              variant="secondary"
              size="lg"
              loading={correctionMutation.isPending}
              disabled={isSubmitting}
              className="h-10 w-full rounded-[4px] text-sm font-medium"
            >
              <Send className="h-4 w-4" />
              提交本次订正
            </Button>
            <Button
              type="button"
              variant="brand"
              size="lg"
              loading={submitAndCheckMutation.isPending}
              disabled={isSubmitting}
              onClick={handleSubmitAndAiCheck}
              className="h-10 w-full rounded-[4px] text-sm font-semibold"
            >
              <Sparkles className="h-4 w-4" />
              AI 检查订正
            </Button>
          </div>
        </form>
      </Card>

      {/* 订正历程时间轴（倒序：最新在前） */}
      <Card className="p-4 sm:p-5">
        <div className="flex items-center justify-between">
          <h3 className="font-display text-sm font-semibold text-[var(--ink-primary)]">
            订正历程
          </h3>
          <span className="font-mono-data text-xs text-[var(--ink-muted)]">
            共 {mistake.corrections.length} 次
          </span>
        </div>

        {reversedCorrections.length === 0 ? (
          <p className="mt-3 text-xs text-[var(--ink-muted)]">
            还没有订正记录，完成上方文字或拍照订正后会在这里留下学习轨迹。
          </p>
        ) : (
          <ol className="mt-4 space-y-4 border-l-2 border-[var(--border-default)] pl-4">
            {reversedCorrections.map((corr) => {
              const imgUrl = corr.hasImage
                ? studentApi.myCorrectionImageUrl(mistake.id, corr.index)
                : null;
              const verdictUi = corr.aiReview ? reviewVerdictMeta(corr.aiReview.verdict) : null;
              return (
                <li key={`${corr.index}-${corr.createdAt}`} className="relative space-y-2">
                  <span
                    className="absolute -left-[21px] top-1 h-2.5 w-2.5 rounded-full border-2 border-[var(--bg-surface)] bg-[var(--brand)]"
                    aria-hidden="true"
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--ink-muted)]">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone="neutral">第 {corr.index + 1} 次订正</Badge>
                      <span className="inline-flex items-center gap-1">
                        <Clock className="h-3 w-3" />
                        {formatDateTime(corr.createdAt)}
                      </span>
                    </div>
                    {!corr.aiReview && (
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        className="h-7 rounded-[4px] px-2.5 text-[11px]"
                        loading={checkingIndex === corr.index}
                        disabled={checkingIndex !== null || recheckLock.locked}
                        onClick={() => triggerRecheckExisting(corr.index)}
                      >
                        <Sparkles className="h-3 w-3 text-[var(--brand)]" />
                        AI 复批
                      </Button>
                    )}
                  </div>

                  {corr.answer && (
                    <div className="rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2 text-sm text-[var(--ink-primary)]">
                      <MathText text={corr.answer} />
                    </div>
                  )}

                  {corr.note && (
                    <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">
                      反思笔记：{corr.note}
                    </p>
                  )}

                  {imgUrl && (
                    <div
                      onClick={() => {
                        setLightboxItems([
                          {
                            url: imgUrl,
                            title: `第 ${corr.index + 1} 次订正照片`,
                          },
                        ]);
                        setLightboxOpen(true);
                      }}
                      className="group inline-block overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-canvas)] cursor-zoom-in"
                    >
                      <SafeImage
                        src={imgUrl}
                        alt={`第 ${corr.index + 1} 次订正照片`}
                        compact
                        fallbackLabel="订正照片加载失败"
                        fallbackClassName="min-w-[160px] rounded-none border-0"
                        className="max-h-48 w-auto max-w-full object-contain transition-transform duration-150 group-hover:scale-[1.02]"
                      />
                    </div>
                  )}

                  {corr.aiReview && verdictUi && (
                    <div className={cn('rounded-[6px] border p-3 text-xs space-y-2', verdictUi.cardClass)}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={cn(
                              'inline-flex items-center rounded-[3px] border px-1.5 py-0.5 text-[11px] font-semibold',
                              verdictUi.badgeClass,
                            )}
                          >
                            {verdictUi.label}
                          </span>
                          <span className="font-mono-data text-[10px] text-[var(--ink-muted)]">
                            AI 复批 · {formatDateTime(corr.aiReview.checkedAt)}
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          {corr.aiReview.suggestMastered && !mistake.mastered && (
                            <Button
                              type="button"
                              size="sm"
                              variant="brand"
                              disabled={patching}
                              className="h-7 rounded-[4px] px-2.5 text-[11px]"
                              onClick={onToggleMastered}
                            >
                              <CheckCheck className="h-3 w-3" />
                              一键标为已掌握
                            </Button>
                          )}
                          <button
                            type="button"
                            disabled={checkingIndex !== null || recheckLock.locked}
                            onClick={() => triggerRecheckExisting(corr.index)}
                            className="text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer disabled:opacity-50"
                          >
                            {checkingIndex === corr.index ? '复批中…' : '重新复批'}
                          </button>
                        </div>
                      </div>

                      <div className="leading-relaxed text-[var(--ink-primary)]">
                        <MathText text={corr.aiReview.summary} />
                      </div>

                      {corr.aiReview.missingPoints.length > 0 && (
                        <div className="space-y-1">
                          <p className="text-[11px] font-medium text-[var(--ink-secondary)]">
                            待完善要点：
                          </p>
                          <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-[var(--ink-secondary)]">
                            {corr.aiReview.missingPoints.map((pt, ptIdx) => (
                              <li key={ptIdx}>
                                <MathText text={pt} />
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </Card>

      <StudentImageLightbox
        items={lightboxItems}
        initialIndex={0}
        open={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
      />
    </div>
  );
}
