import { type RefObject, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, ImagePlus, Lightbulb, Sparkles, X } from 'lucide-react';
import { ApiError } from '@/lib/api';
import { studentApi, type StudentMistakeHintResponse } from '@/lib/studentApi';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import {
  prepareSingleQuestionPhoto,
  SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES,
  UPLOAD_COMPRESS_THRESHOLD_BYTES,
} from '@/lib/files';
import {
  resolveCorrectionImageMime,
  resolveCorrectionImageMimeAsync,
} from '@/lib/mistakesApi';
import { Button, Input, cn } from '@/components/ui/primitives';
import { MathText } from '@/components/MathText';

export const STUDENT_HINT_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
export const STUDENT_HINT_MAX_STEPS = 5;

const PROGRESSIVE_STAGE_LABELS = ['1 · 审题切入', '2 · 关键突破', '3 · 思路落地'] as const;

export interface StudentHintBottomSheetProps {
  mistakeId: string;
  questionRef: RefObject<HTMLElement | null>;
}

/**
 * 苏格拉底渐进启发抽屉：
 * - 手机竖屏（<768px）：下半屏 <=44dvh 限高底抽屉（max-h-[44dvh] rounded-t-[8px] overflow-y-auto），
 *   石白纸面、无全屏黑遮罩，确保上半屏题干与几何配图始终可见，支持单手拇指 1→2→3+ 级渐进解锁；
 * - 桌面宽屏（>=768px）：在单页纸内联展开展示，结构清爽不拥挤；
 * - 100% 保留 #123 / R2-P1-2 稳定性防线：MIME 校验、4 MiB 压缩上限、remainingQuota、429 降级与 5 步上限。
 */
export function StudentHintBottomSheet({ mistakeId, questionRef }: StudentHintBottomSheetProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const hintImageInputRef = useRef<HTMLInputElement>(null);
  const hintAbortRef = useRef<AbortController | null>(null);

  const [open, setOpen] = useState(false);
  const [hintDraftText, setHintDraftText] = useState('');
  const [hintDraftImage, setHintDraftImage] = useState<File | null>(null);
  const [hintSteps, setHintSteps] = useState<StudentMistakeHintResponse[]>([]);
  const [hintError, setHintError] = useState<string | null>(null);
  const [hintLoading, setHintLoading] = useState(false);
  const [remainingHintQuota, setRemainingHintQuota] = useState<number | null>(null);

  useEffect(() => {
    return () => {
      hintAbortRef.current?.abort();
      hintAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    // 手机端从订正区打开抽屉时，将原题滚回顶部，留出下半屏给提示。
    if (window.matchMedia?.('(max-width: 767px)').matches) {
      questionRef.current?.scrollIntoView?.({ block: 'start' });
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    const trigger = triggerRef.current;
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (trigger?.isConnected && window.matchMedia?.('(max-width: 767px)').matches) {
        trigger.scrollIntoView?.({ block: 'center' });
      }
    };
  }, [open, questionRef]);

  const hintLimitReached = hintSteps.length >= STUDENT_HINT_MAX_STEPS;

  const handleSelectHintImage = (file: File | undefined) => {
    if (!file) return;
    setHintError(null);
    if (file.size === 0) {
      setHintError('所选草稿图为空文件');
      return;
    }
    if (file.size > SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES) {
      setHintError('草稿图超过 30 MB 上限，请先裁剪后重试');
      return;
    }
    const syncMime = resolveCorrectionImageMime(file);
    if (syncMime) {
      setHintDraftImage(file);
      return;
    }
    void resolveCorrectionImageMimeAsync(file).then((asyncMime) => {
      if (!asyncMime) {
        setHintError('草稿图仅支持 JPEG、PNG 或 WebP 格式');
        return;
      }
      setHintDraftImage(file);
    });
  };

  const handleRequestHint = async () => {
    if (hintLoading || hintLimitReached) return;
    const startedEpoch = getSessionEpoch();
    setHintError(null);
    hintAbortRef.current?.abort();
    const controller = new AbortController();
    hintAbortRef.current = controller;
    setHintLoading(true);
    try {
      const nextStep = Math.min(STUDENT_HINT_MAX_STEPS, hintSteps.length + 1);
      const draftImage = hintDraftImage
        ? await prepareSingleQuestionPhoto(hintDraftImage, {
            maxBytes: STUDENT_HINT_IMAGE_MAX_BYTES,
            compressOverBytes: UPLOAD_COMPRESS_THRESHOLD_BYTES,
          })
        : undefined;
      if (controller.signal.aborted || getSessionEpoch() !== startedEpoch) return;
      const res = await studentApi.getMyMistakeHint(
        mistakeId,
        {
          step: nextStep,
          ...(hintDraftText.trim() ? { studentDraft: hintDraftText.trim() } : {}),
          ...(draftImage
            ? { draftImageBase64: draftImage.data, draftImageMime: draftImage.mime }
            : {}),
        },
        { signal: controller.signal },
      );
      if (controller.signal.aborted || getSessionEpoch() !== startedEpoch) return;
      setHintSteps((prev) => [...prev, res]);
      if (res.remainingQuota !== undefined && res.remainingQuota !== null) {
        setRemainingHintQuota(res.remainingQuota);
      }
    } catch (err) {
      if (
        controller.signal.aborted ||
        getSessionEpoch() !== startedEpoch ||
        err instanceof StaleSessionError ||
        (err as { name?: string })?.name === 'AbortError'
      ) {
        return;
      }
      if (err instanceof ApiError) {
        if (err.status === 429) {
          setHintError(
            err.message || '今日启发提示额度已用完，请稍后再试，你仍可直接完成下方订正。',
          );
        } else if (err.status === 403) {
          setHintError(
            err.message || '当前账号暂未开通启发提示功能，你仍可直接完成下方订正。',
          );
        } else {
          setHintError(err.message || '启发辅导服务暂时不可用，不影响下方常规订正提交。');
        }
      } else {
        setHintError(
          (err as Error).message || '启发辅导服务暂时不可用，不影响下方常规订正提交。',
        );
      }
    } finally {
      if (hintAbortRef.current === controller) {
        hintAbortRef.current = null;
        setHintLoading(false);
      }
    }
  };

  return (
    <div
      data-slot="student-hint-panel"
      className="mb-4 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          ref={triggerRef}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="inline-flex min-h-[44px] items-center gap-1.5 text-xs font-medium text-[var(--brand-ink)] hover:text-[var(--brand)] sm:min-h-[34px] cursor-pointer"
        >
          <Lightbulb className="h-3.5 w-3.5 text-[var(--ink-primary)]" />
          <span>卡住了，给我一点提示</span>
          {hintSteps.length > 0 && (
            <span className="font-mono-data text-[12px] text-[var(--ink-muted)]">
              （已获取 {hintSteps.length}/{STUDENT_HINT_MAX_STEPS} 步）
            </span>
          )}
          {open ? (
            <ChevronUp className="h-3.5 w-3.5" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5" />
          )}
        </button>

        {remainingHintQuota !== null && (
          <span className="font-mono-data text-[12px] text-[var(--ink-muted)]">
            剩余提示次数：{remainingHintQuota}
          </span>
        )}
      </div>

      {open && (
        <div
          role="region"
          aria-label="分步启发提示抽屉"
          data-slot="student-hint-bottom-sheet"
          className={cn(
            // 手机竖屏（<768px）：下半屏 <=44dvh 限高底抽屉，顶角严格封顶 8px，无全屏黑遮罩以免遮挡题干与配图
            'max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:z-40 max-md:max-h-[44dvh] max-md:overflow-y-auto max-md:overscroll-contain max-md:rounded-t-[8px] max-md:border-x max-md:border-t max-md:border-[var(--border-strong)] max-md:bg-[var(--bg-surface)] max-md:px-4 max-md:pb-[calc(1rem+env(safe-area-inset-bottom))] max-md:pt-2 max-md:shadow-[var(--shadow-popover)]',
            // 桌面宽屏（>=768px）：单页纸内联清晰展开
            'md:mt-2.5 md:rounded-[6px] md:border md:border-[var(--border-default)] md:bg-[var(--bg-surface)] md:p-3.5',
          )}
        >
          {/* 手机端顶部微拖拽手柄与紧凑顶栏（单手可收起，不遮上半屏题干） */}
          <div className="mb-2 flex flex-col gap-1.5 border-b border-[var(--border-default)] pb-2 md:hidden">
            <div className="flex justify-center">
              <span
                aria-hidden="true"
                className="h-1 w-9 rounded-[3px] bg-[var(--border-strong)]"
              />
            </div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <Lightbulb className="h-3.5 w-3.5 shrink-0 text-[var(--ink-primary)]" />
                <span className="truncate text-xs font-semibold text-[var(--ink-primary)]">
                  苏格拉底分步启发
                </span>
                {remainingHintQuota !== null && (
                  <span className="font-mono-data shrink-0 rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[12px] text-[var(--ink-muted)]">
                    余 {remainingHintQuota} 次
                  </span>
                )}
              </div>
              <button
                type="button"
                aria-label="收起启发提示"
                onClick={() => setOpen(false)}
                className="inline-flex min-h-[44px] min-w-[44px] -my-2 -mr-1.5 items-center justify-center rounded-[4px] text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="space-y-2.5 text-xs">
            {/* 1 → 2 → 3 级渐进进度标尺 */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div
                aria-label="启发提示渐进阶段"
                className="flex flex-wrap items-center gap-1.5"
              >
                {PROGRESSIVE_STAGE_LABELS.map((stageLabel, idx) => {
                  const unlocked = hintSteps.length > idx;
                  const isNext = hintSteps.length === idx && !hintLimitReached;
                  return (
                    <span
                      key={stageLabel}
                      data-unlocked={unlocked ? 'true' : 'false'}
                      className={cn(
                        'inline-flex items-center rounded-[3px] border px-1.5 py-0.5 font-mono-data text-[12px]',
                        unlocked
                          ? 'border-[var(--brand-border)] bg-[var(--brand-tint)] font-semibold text-[var(--brand-ink)]'
                          : isNext
                            ? 'border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--ink-primary)]'
                            : 'border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--ink-muted)]',
                      )}
                    >
                      {stageLabel}
                    </span>
                  );
                })}
                {hintSteps.length > 3 && (
                  <span className="font-mono-data rounded-[3px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-1.5 py-0.5 text-[12px] font-semibold text-[var(--brand-ink)]">
                    进阶第 {hintSteps.length} 步
                  </span>
                )}
              </div>
              <span className="hidden font-mono-data text-[12px] text-[var(--ink-muted)] md:inline">
                {hintSteps.length}/{STUDENT_HINT_MAX_STEPS} 步
              </span>
            </div>

            <p className="text-[12px] leading-relaxed text-[var(--ink-secondary)]">
              按步骤给你启发式思路提示，不直接泄露完整答案；可简要写下当前卡点或附一张草稿照片（最多{' '}
              {STUDENT_HINT_MAX_STEPS} 步）。
            </p>

            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                aria-label="当前思路或卡点"
                disabled={hintLoading || hintLimitReached}
                maxLength={4000}
                value={hintDraftText}
                onChange={(e) => setHintDraftText(e.target.value)}
                placeholder="选填：写下你目前的思路或卡在哪一步…"
                className="min-h-[44px] flex-1 rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] text-xs sm:h-9 sm:min-h-[36px]"
              />
              <input
                ref={hintImageInputRef}
                type="file"
                accept="image/*"
                aria-label="上传启发提示草稿图"
                className="hidden"
                onChange={(e) => {
                  handleSelectHintImage(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={hintLoading || hintLimitReached}
                  onClick={() => hintImageInputRef.current?.click()}
                  className="min-h-[44px] rounded-[4px] px-3 text-xs sm:min-h-[36px]"
                >
                  <ImagePlus className="h-3.5 w-3.5" />
                  {hintDraftImage ? '已附草稿图' : '附草稿图'}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="brand"
                  loading={hintLoading}
                  disabled={hintLoading || hintLimitReached}
                  onClick={() => void handleRequestHint()}
                  className="min-h-[44px] flex-1 rounded-[4px] bg-[var(--action-primary)] px-3 text-xs text-white hover:bg-[var(--action-primary-hover)] sm:flex-none"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  {hintLimitReached
                    ? `已获取全部 ${STUDENT_HINT_MAX_STEPS} 步提示`
                    : hintSteps.length === 0
                      ? '给我一步提示'
                      : '再给一步提示'}
                </Button>
              </div>
            </div>

            {hintLimitReached && (
              <p className="text-[12px] text-[var(--ink-muted)]">
                已获取全部 {STUDENT_HINT_MAX_STEPS} 步提示，请先尝试在下方作答。
              </p>
            )}

            {hintDraftImage && (
              <div className="flex items-center justify-between gap-2 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[12px] text-[var(--ink-secondary)]">
                <span className="truncate">草稿图：{hintDraftImage.name}</span>
                <button
                  type="button"
                  aria-label="移除启发提示草稿图"
                  onClick={() => setHintDraftImage(null)}
                  className="inline-flex min-h-[32px] min-w-[32px] items-center justify-center rounded-[3px] text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {hintError && (
              <div
                role="alert"
                data-slot="student-hint-error"
                className="rounded-[4px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-2.5 py-2 text-[12px] text-[var(--ink-primary)]"
              >
                {hintError}
              </div>
            )}

            {hintSteps.length > 0 && (
              <ol className="space-y-2">
                {hintSteps.map((item, idx) => (
                  <li
                    key={`${item.step}-${idx}`}
                    data-slot="student-hint-step"
                    className="space-y-1 rounded-[4px] border border-[var(--brand-border)]/75 bg-[var(--bg-subtle)] px-3 py-2"
                  >
                    <div className="font-mono-data text-[12px] font-semibold text-[var(--brand-ink)]">
                      第 {item.step || idx + 1} 步启发提示
                    </div>
                    <div className="leading-relaxed text-[var(--ink-primary)]">
                      <MathText className="font-editorial-serif" text={item.hint} />
                    </div>
                    {item.nextStepHint && (
                      <p className="text-[12px] text-[var(--ink-muted)]">
                        下一步思考方向：{item.nextStepHint}
                      </p>
                    )}
                  </li>
                ))}
              </ol>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
