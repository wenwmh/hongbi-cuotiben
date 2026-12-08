import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  BookMarked,
  Camera,
  CheckCircle2,
  ChevronRight,
  Clock,
  ImagePlus,
  Search,
  Send,
  Star,
  X,
} from 'lucide-react';
import type { StudentMistakeView } from '@hongbi/schema';
import { studentApi } from '@/lib/studentApi';
import { fileToBase64 } from '@/lib/files';
import { formatDateTime } from '@/lib/format';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { Badge, Button, Card, EmptyState, FormError, Input, Spinner, Textarea, cn } from '@/components/ui/primitives';
import { MathText } from '@/components/MathText';
import { SvgFigure } from '@/components/SvgFigure';
import { useToast } from '@/app/providers';
import { formatFileSize, StudentImageLightbox, type LightboxImageItem } from './studentUi';

type MistakeFilter = 'all' | 'uncorrected' | 'corrected' | 'favorite';
type CorrectionImageMime = 'image/jpeg' | 'image/png' | 'image/webp';

const CORRECTION_MAX_BYTES = 8 * 1024 * 1024;
const CORRECTION_EXT_MIME: Record<string, CorrectionImageMime> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

function resolveCorrectionMime(file: File): CorrectionImageMime | null {
  const raw = (file.type || '').trim().toLowerCase();
  if (raw === 'image/jpeg' || raw === 'image/png' || raw === 'image/webp') {
    return raw;
  }
  if (!raw || raw === 'application/octet-stream') {
    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
    return CORRECTION_EXT_MIME[ext] ?? null;
  }
  return null;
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

  const mistakes = mistakesQuery.data ?? [];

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
      queryClient.setQueryData<StudentMistakeView[]>(['student', 'mistakes', queryParams], (prev) =>
        prev ? prev.map((m) => (m.id === updated.id ? updated : m)) : prev,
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
      <div className={cn('sr-only md:not-sr-only', mobileDetailOpen && 'hidden lg:block')}>
        <h1 className="font-display text-xl font-semibold tracking-tight text-[var(--ink-primary)]">
          个人错题本
        </h1>
        <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
          老师发还的错题会自动沉淀在此，支持文字与拍照订正并沉淀订正历程
        </p>
      </div>

      {/* 手机/平板进入全屏详情时隐藏顶部搜索筛选栏，桌面端常驻 */}
      <div className={cn('space-y-2.5', mobileDetailOpen && 'hidden lg:block')}>
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ink-muted)]" />
          <Input
            aria-label="搜索错题"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="搜索题干、错题标题或关键词…"
            className="h-10 rounded-xl pl-9 pr-9"
          />
          {searchInput && (
            <button
              type="button"
              aria-label="清空搜索"
              onClick={() => setSearchInput('')}
              className="absolute right-2 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-black/5 hover:text-[var(--ink-primary)] cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="错题筛选">
          {FILTER_OPTIONS.map((opt) => {
            const active = filter === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={active}
                onClick={() => setFilter(opt.value)}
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

      {mistakesQuery.isLoading ? (
        <div className="flex items-center justify-center py-16 text-sm text-[var(--ink-secondary)]">
          <Spinner className="mr-2" />
          正在加载错题本…
        </div>
      ) : mistakesQuery.isError ? (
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
          title={searchInput.trim() || filter !== 'all' ? '没有符合条件的错题' : '错题本还是空的'}
          description={
            searchInput.trim() || filter !== 'all'
              ? '试试切换其他筛选胶囊或清空搜索关键词。'
              : '老师批改并发还作业后，错题与扣分题会自动收入这里，方便随时拍照订正。'
          }
          action={
            searchInput.trim() || filter !== 'all' ? (
              <Button
                variant="secondary"
                onClick={() => {
                  setFilter('all');
                  setSearchInput('');
                }}
              >
                查看全部错题
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="lg:grid lg:grid-cols-[320px_minmax(0,1fr)] lg:items-start lg:gap-4">
          {/* 左侧 / 手机端错题列表 */}
          <div className={cn('space-y-2.5', mobileDetailOpen && 'hidden lg:block')}>
            {mistakes.map((m) => {
              const isSelected = activeMistake?.id === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => openMistake(m.id)}
                  className={cn(
                    'w-full rounded-2xl border bg-[var(--bg-surface)] p-4 text-left transition-[border-color,box-shadow,transform] duration-150 active:scale-[0.99] cursor-pointer',
                    isSelected
                      ? 'border-[var(--brand)] ring-1 ring-[var(--brand)]/25'
                      : 'border-[var(--border-default)] hover:border-[var(--border-strong)]',
                  )}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {m.corrected ? (
                          <Badge tone="correct">已订正 {m.correctionCount} 次</Badge>
                        ) : (
                          <Badge tone="brand">待订正</Badge>
                        )}
                        {m.mastered && <Badge tone="info">已掌握</Badge>}
                        {m.favorite && (
                          <Star
                            className="h-3.5 w-3.5 fill-amber-500 text-amber-500"
                            aria-label="已收藏"
                          />
                        )}
                      </div>

                      <p className="line-clamp-2 font-display text-sm font-semibold leading-snug text-[var(--ink-primary)]">
                        {m.title}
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
                  queryClient.setQueryData<StudentMistakeView[]>(
                    ['student', 'mistakes', queryParams],
                    (prev) => (prev ? prev.map((m) => (m.id === updated.id ? updated : m)) : prev),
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
  const cameraRef = useRef<HTMLInputElement>(null);
  const albumRef = useRef<HTMLInputElement>(null);

  const [answer, setAnswer] = useState('');
  const [note, setNote] = useState('');
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imageMime, setImageMime] = useState<CorrectionImageMime | null>(null);
  const [imagePreviewUrl, setImagePreviewUrl] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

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
    setImageMime(null);
    setImagePreviewUrl(null);
  };

  const handleSelectImage = (file: File | undefined) => {
    if (!file) return;
    setFormError(null);
    const mime = resolveCorrectionMime(file);
    if (!mime) {
      setFormError('订正照片仅支持 JPEG、PNG 或 WebP 格式');
      return;
    }
    if (file.size === 0) {
      setFormError('所选图片为空文件');
      return;
    }
    if (file.size > CORRECTION_MAX_BYTES) {
      setFormError('订正照片不能超过 8 MB，请压缩后重试');
      return;
    }
    if (imagePreviewUrl && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(imagePreviewUrl);
    }
    setImageFile(file);
    setImageMime(mime);
    if (typeof URL.createObjectURL === 'function') {
      setImagePreviewUrl(URL.createObjectURL(file));
    } else {
      setImagePreviewUrl(null);
    }
  };

  const correctionMutation = useMutation({
    mutationFn: async () => {
      const trimmedAnswer = answer.trim();
      const trimmedNote = note.trim();
      if (!trimmedAnswer && !imageFile) {
        throw new Error('请填写订正答案或拍摄上传订正照片');
      }
      let imagePayload: { mime: CorrectionImageMime; data: string } | undefined;
      if (imageFile && imageMime) {
        imagePayload = {
          mime: imageMime,
          data: await fileToBase64(imageFile),
        };
      }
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

  const handleSubmitCorrection = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!answer.trim() && !imageFile) {
      setFormError('请填写订正答案或拍摄上传订正照片');
      return;
    }
    submitLock.trigger(() => correctionMutation.mutate());
  };

  const allowShowAnswers = mistake.source ? mistake.source.showAnswers : true;
  const hasVisibleAnalysis = allowShowAnswers && Boolean(mistake.analysisLatex.trim());
  const reversedCorrections = useMemo(
    () => [...mistake.corrections].reverse(),
    [mistake.corrections],
  );
  const isSubmitting = submitLock.locked || correctionMutation.isPending;

  return (
    <div className="space-y-4">
      {/* 手机/平板全屏详情返回栏 */}
      <div className="flex items-center justify-between lg:hidden">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex h-10 items-center gap-1.5 rounded-xl px-2 text-sm font-medium text-[var(--ink-secondary)] hover:bg-black/5 hover:text-[var(--ink-primary)] cursor-pointer"
        >
          <ArrowLeft className="h-4 w-4" />
          返回错题列表
        </button>
      </div>

      {/* 错题主体卡片 */}
      <Card className="rounded-2xl p-4 sm:p-5">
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
                'h-9 rounded-xl px-3',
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
                'h-9 rounded-xl px-3',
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

          {mistake.figureSvg && <SvgFigure svg={mistake.figureSvg} className="w-full" />}

          {/* 当时错解 */}
          {mistake.studentWrongLatex && (
            <div className="rounded-xl border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)]/65 px-3.5 py-2.5">
              <p className="text-[11px] font-medium text-[var(--verdict-wrong)]">当时错解</p>
              <div className="mt-1 text-sm text-[var(--ink-primary)]">
                <MathText text={mistake.studentWrongLatex} />
              </div>
            </div>
          )}

          {/* 参考解析（严格尊重作业 showAnswers 设置） */}
          {hasVisibleAnalysis ? (
            <div className="rounded-xl border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)]/60 px-3.5 py-2.5">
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
      <Card className="rounded-2xl p-4 sm:p-5">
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
            accept="image/jpeg,image/png,image/webp"
            capture="environment"
            aria-label="拍订正照片"
            className="hidden"
            onChange={(e) => {
              handleSelectImage(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
          <input
            ref={albumRef}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            aria-label="选择订正照片"
            className="hidden"
            onChange={(e) => {
              handleSelectImage(e.target.files?.[0]);
              e.target.value = '';
            }}
          />

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              disabled={isSubmitting}
              onClick={() => cameraRef.current?.click()}
              className="h-10 rounded-xl"
            >
              <Camera className="h-4 w-4 text-[var(--brand)]" />
              拍订正照片
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={isSubmitting}
              onClick={() => albumRef.current?.click()}
              className="h-10 rounded-xl"
            >
              <ImagePlus className="h-4 w-4 text-[var(--ink-secondary)]" />
              从相册选图
            </Button>
          </div>

          {imageFile && (
            <div className="relative inline-flex max-w-full items-center gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--bg-subtle)] p-2.5 pr-10">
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
              className="h-10 rounded-xl"
            />
          </div>

          <FormError>{formError}</FormError>

          <Button
            type="submit"
            variant="brand"
            size="lg"
            loading={isSubmitting}
            disabled={isSubmitting}
            className="h-11 w-full rounded-xl text-sm font-semibold"
          >
            <Send className="h-4 w-4" />
            提交本次订正
          </Button>
        </form>
      </Card>

      {/* 订正历程时间轴（倒序：最新在前） */}
      <Card className="rounded-2xl p-4 sm:p-5">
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
              return (
                <li key={`${corr.index}-${corr.createdAt}`} className="relative space-y-2">
                  <span
                    className="absolute -left-[21px] top-1 h-2.5 w-2.5 rounded-full border-2 border-[var(--bg-surface)] bg-[var(--brand)]"
                    aria-hidden="true"
                  />
                  <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--ink-muted)]">
                    <Badge tone="neutral">第 {corr.index + 1} 次订正</Badge>
                    <span className="inline-flex items-center gap-1">
                      <Clock className="h-3 w-3" />
                      {formatDateTime(corr.createdAt)}
                    </span>
                  </div>

                  {corr.answer && (
                    <div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2 text-sm text-[var(--ink-primary)]">
                      <MathText text={corr.answer} />
                    </div>
                  )}

                  {corr.note && (
                    <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">
                      反思笔记：{corr.note}
                    </p>
                  )}

                  {imgUrl && (
                    <button
                      type="button"
                      onClick={() => {
                        setLightboxItems([
                          {
                            url: imgUrl,
                            title: `第 ${corr.index + 1} 次订正照片`,
                          },
                        ]);
                        setLightboxOpen(true);
                      }}
                      className="group block overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-canvas)] cursor-zoom-in"
                    >
                      <img
                        src={imgUrl}
                        alt={`第 ${corr.index + 1} 次订正照片`}
                        className="max-h-48 w-auto max-w-full object-contain transition-transform duration-150 group-hover:scale-[1.02]"
                      />
                    </button>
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
