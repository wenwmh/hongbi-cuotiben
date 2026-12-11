import { useEffect, useRef, useState } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import type { MistakeHintResult, MistakeView } from '@hongbi/schema';
import {
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Image as ImageIcon,
  ImagePlus,
  Lightbulb,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { formatMathSummaryText, MathText } from '@/components/MathText';
import { QuestionFigure } from '@/components/QuestionFigure';
import { api } from '@/lib/api';
import { computeSafePhotoTargetSize, IOS_SAFARI_CANVAS_MAX_PIXELS } from '@/lib/files';
import { Badge, Button, Spinner, Textarea } from '@/components/ui/primitives';

export const MAX_HINT_IMAGES = 3;

export interface HintImageAttachment {
  id: string;
  name: string;
  dataUrl: string;
  base64: string;
}

export type HintTurn =
  | { id: string; role: 'student'; text: string; images?: HintImageAttachment[] }
  | {
      id: string;
      role: 'tutor';
      text: string;
      level: number;
      aiGenerated: boolean;
      stepStatus: MistakeHintResult['stepStatus'];
      nextPrompt: string;
      fromAttempt: boolean;
    };

export const HINT_LEVEL_LABEL: Record<number, string> = {
  1: '第 1 级 · 破题定向',
  2: '第 2 级 · 思路点拨',
  3: '第 3 级 · 临门一脚',
};

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/** 将任意浏览器可读图片缩放至最长边 ≤1280px 并铺白底转为标准 JPEG，确保透明截图不黑底且严格释放画布内存 */
export async function normalizeImageToJpeg(file: File): Promise<HintImageAttachment> {
  const objectUrl = URL.createObjectURL(file);
  const canvas = document.createElement('canvas');
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(`无法读取图片「${file.name || '粘贴图片'}」`));
      el.src = objectUrl;
    });
    const natW = img.naturalWidth || img.width;
    const natH = img.naturalHeight || img.height;
    if (!natW || !natH) {
      throw new Error(`无法读取图片尺寸「${file.name || '粘贴图片'}」`);
    }
    const { width, height } = computeSafePhotoTargetSize(
      natW,
      natH,
      1280,
      IOS_SAFARI_CANVAS_MAX_PIXELS,
    );
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器画布不可用，无法处理图片');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
    if (!dataUrl || !dataUrl.startsWith('data:image/jpeg;base64,')) {
      throw new Error('图片编码失败，请重试或换一张图片');
    }
    const base64 = dataUrl.slice('data:image/jpeg;base64,'.length);
    if (!base64) throw new Error('图片编码失败，请重试或换一张图片');
    return {
      id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name: file.name || '草稿截图.jpg',
      dataUrl,
      base64,
    };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    URL.revokeObjectURL(objectUrl);
  }
}

export function MistakeHintChatModal({
  open,
  onClose,
  mistake,
  turns,
  input,
  onInputChange,
  images,
  onAddImageFiles,
  onRemoveImage,
  pending,
  guidanceCount,
  isSolved,
  latestNextPrompt,
  onRequestHint,
  onSubmitAttempt,
  onStop,
  onReset,
  onApplyToCorrection,
}: {
  open: boolean;
  onClose: () => void;
  mistake: MistakeView;
  turns: HintTurn[];
  input: string;
  onInputChange: (val: string) => void;
  images: HintImageAttachment[];
  onAddImageFiles: (files: File[]) => void | Promise<void>;
  onRemoveImage: (id: string) => void;
  pending: boolean;
  guidanceCount: number;
  isSolved: boolean;
  latestNextPrompt: string;
  onRequestHint: () => void;
  onSubmitAttempt: () => void;
  onStop: () => void;
  onReset: () => void;
  onApplyToCorrection: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [stemExpandedMobile, setStemExpandedMobile] = useState(false);
  const [revealAnalysis, setRevealAnalysis] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [previewImage, setPreviewImage] = useState<{ url: string; name: string } | null>(null);

  // 关闭弹窗或切换错题时可靠复位防泄题折叠态与大图预览状态
  useEffect(() => {
    if (!open) {
      setRevealAnalysis(false);
      setPreviewImage(null);
      setDragActive(false);
      setStemExpandedMobile(false);
    }
  }, [open]);

  useEffect(() => {
    setRevealAnalysis(false);
    setPreviewImage(null);
    setDragActive(false);
    setStemExpandedMobile(false);
  }, [mistake.id]);

  // 新消息到达时自动滚动到底部（遵守 prefers-reduced-motion，绝不依赖 previewImage）
  useEffect(() => {
    if (!open) return;
    const el = scrollRef.current;
    if (!el) return;
    const id = window.requestAnimationFrame(() => {
      if (typeof el.scrollTo === 'function') {
        el.scrollTo({
          top: el.scrollHeight,
          behavior: prefersReducedMotion() ? 'auto' : 'smooth',
        });
      } else {
        el.scrollTop = el.scrollHeight;
      }
    });
    return () => window.cancelAnimationFrame(id);
  }, [open, turns.length, pending]);

  const hasAiTurn = turns.some((t) => t.role === 'tutor' && t.aiGenerated);
  const canSubmit = (Boolean(input.trim()) || images.length > 0) && !pending;

  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          setPreviewImage(null);
          onClose();
        }
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="no-print fixed inset-0 z-50 bg-black/45 backdrop-blur-[1px]" />
        <DialogPrimitive.Content
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            textareaRef.current?.focus();
          }}
          onEscapeKeyDown={(e) => {
            if (e.isComposing) {
              e.preventDefault();
              return;
            }
            if (previewImage) {
              e.preventDefault();
              setPreviewImage(null);
            }
          }}
          onInteractOutside={(e) => {
            if (previewImage) {
              e.preventDefault();
            }
          }}
          className="no-print fixed inset-0 z-50 flex flex-col overflow-x-hidden bg-[var(--bg-canvas)] text-[var(--ink-primary)] focus:outline-none"
        >
          <DialogPrimitive.Description className="sr-only">
            基于苏格拉底式引导的防泄题多模态数学辅导窗口，可输入步骤文字或附带手写草稿图片获得分步提示。
          </DialogPrimitive.Description>

          {/* 顶部栏 */}
          <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2.5 sm:gap-3 sm:px-6 sm:py-3">
            <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-3">
              <Button size="sm" variant="ghost" type="button" onClick={onClose} aria-label="返回错题本">
                <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                <span>返回</span>
              </Button>
              <div className="h-4 w-px shrink-0 bg-[var(--border-default)]" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                  <DialogPrimitive.Title className="truncate font-display text-sm font-semibold text-[var(--ink-primary)] sm:text-base">
                    {mistake.title} · 防泄题互动辅导
                  </DialogPrimitive.Title>
                  <Badge tone={hasAiTurn ? 'info' : 'review'}>
                    <Sparkles className="mr-0.5 inline h-2.5 w-2.5" aria-hidden="true" />
                    {hasAiTurn ? 'AI 写一步·点一步' : '苏格拉底启发'}
                  </Badge>
                </div>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
              {pending && (
                <Button
                  size="sm"
                  variant="secondary"
                  type="button"
                  onClick={onStop}
                  aria-label="停止生成"
                  className="text-[var(--verdict-wrong)]"
                >
                  <Square className="h-3 w-3 fill-current" aria-hidden="true" />
                  停止生成
                </Button>
              )}
              {guidanceCount < 3 && !isSolved && (
                <Button
                  size="sm"
                  variant="secondary"
                  type="button"
                  disabled={pending}
                  onClick={onRequestHint}
                >
                  <Lightbulb className="h-3.5 w-3.5 text-[var(--verdict-review)]" aria-hidden="true" />
                  <span className="hidden sm:inline">再给一点提示</span>
                  <span className="sm:hidden">提示</span>
                  <span>（{guidanceCount}/3）</span>
                </Button>
              )}
              {(turns.length > 0 || pending) && (
                <Button
                  size="sm"
                  variant="ghost"
                  type="button"
                  onClick={() => {
                    setRevealAnalysis(false);
                    setPreviewImage(null);
                    onReset();
                  }}
                  title="清空对话并重新开始"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  重来
                </Button>
              )}
              <Button size="sm" variant="ghost" type="button" onClick={onClose} aria-label="关闭全屏互动">
                <X className="h-4 w-4" aria-hidden="true" />
              </Button>
            </div>
          </header>

          {/* 主体：桌面双栏（左题干参考 + 右 AI 对话），窄屏默认折叠原题对照区 */}
          <div className="flex min-h-0 flex-1 flex-col overflow-x-hidden lg:flex-row">
            {/* 左侧/顶部：原题对照区 */}
            <aside
              aria-label="原题对照区"
              className="shrink-0 border-b border-[var(--border-default)] bg-[var(--bg-surface)] lg:flex lg:w-[390px] xl:w-[440px] lg:flex-col lg:border-r lg:border-b-0"
            >
              <div className="flex items-center justify-between border-b border-[var(--border-default)]/70 px-4 py-2 lg:py-3">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="text-xs font-semibold text-[var(--ink-secondary)]">原题对照</span>
                  {Boolean(mistake.figureSvg || mistake.figureImageKey) && (
                    <Badge tone="info">
                      <ImageIcon className="mr-0.5 inline h-2.5 w-2.5" aria-hidden="true" />
                      含配图
                    </Badge>
                  )}
                </div>
                <button
                  type="button"
                  aria-expanded={stemExpandedMobile}
                  aria-controls="hint-stem-reference-panel"
                  onClick={() => setStemExpandedMobile((v) => !v)}
                  className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] lg:hidden cursor-pointer"
                >
                  {stemExpandedMobile ? (
                    <>
                      收起原题对照 <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                    </>
                  ) : (
                    <>
                      展开原题对照 <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                    </>
                  )}
                </button>
              </div>

              <div
                id="hint-stem-reference-panel"
                data-mobile-expanded={stemExpandedMobile ? 'true' : 'false'}
                className={`${
                  stemExpandedMobile ? 'block' : 'hidden'
                } max-h-[34vh] overflow-y-auto p-3.5 space-y-3 sm:p-4 lg:block lg:max-h-none lg:flex-1`}
              >
                <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3.5 text-sm leading-relaxed break-words sm:p-4">
                  <MathText text={mistake.stemLatex} />
                  {(mistake.figureImageKey || mistake.figureSvg) && (
                    <div className="mt-3">
                      <QuestionFigure
                        imageUrl={
                          mistake.figureImageKey
                            ? api.mistakeFigureUrl(mistake.id, mistake.figureImageKey)
                            : null
                        }
                        svg={mistake.figureSvg}
                        mode={mistake.figureMode}
                        compact
                      />
                    </div>
                  )}
                </div>

                {mistake.studentWrongLatex && (
                  <div className="rounded-[6px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)]/55 p-3 text-xs space-y-1 break-words">
                    <p className="font-semibold text-[var(--verdict-wrong)]">原卷错解</p>
                    <MathText text={mistake.studentWrongLatex} />
                  </div>
                )}

                {mistake.analysisLatex && (
                  <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-canvas)]/70 p-3 text-xs space-y-1.5 break-words">
                    <button
                      type="button"
                      aria-expanded={revealAnalysis}
                      onClick={() => setRevealAnalysis((v) => !v)}
                      className="flex w-full items-center justify-between font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
                    >
                      <span>原解析与评语（防泄题，默认折叠）</span>
                      {revealAnalysis ? (
                        <ChevronUp className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      )}
                    </button>
                    {revealAnalysis && (
                      <div className="pt-1 leading-relaxed text-[var(--ink-primary)]">
                        <MathText text={mistake.analysisLatex} />
                      </div>
                    )}
                  </div>
                )}
              </div>
            </aside>

            {/* 右侧：类 AI 聊天主区域 */}
            <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--bg-canvas)]">
              <div
                ref={scrollRef}
                data-testid="hint-chat-scroll-region"
                className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-3 py-4 sm:px-8 sm:py-6"
              >
                <div className="mx-auto max-w-2xl space-y-4 sm:space-y-5">
                  {turns.length === 0 && !pending && (
                    <div className="rounded-[6px] border border-dashed border-[var(--border-strong)] bg-[var(--bg-surface)]/80 p-6 text-center space-y-3 sm:p-8">
                      <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-[var(--verdict-review-tint)] text-[var(--verdict-review)]">
                        <Lightbulb className="h-5 w-5" aria-hidden="true" />
                      </div>
                      <div className="space-y-1">
                        <p className="font-display text-base font-semibold text-[var(--ink-primary)]">
                          写下或拍一张你的第一步，我来一步步带你推出来
                        </p>
                        <p className="text-xs text-[var(--ink-muted)]">
                          符号不好打？可直接上传、粘贴（Cmd/Ctrl+V）或拖入手写草稿截图——全程绝不直接剧透答案。
                        </p>
                      </div>
                      <div className="pt-1">
                        <Button size="sm" variant="brand" type="button" onClick={onRequestHint}>
                          <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                          先给我第 1 级破题提示
                        </Button>
                      </div>
                    </div>
                  )}

                  {turns.map((turn) => {
                    if (turn.role === 'student') {
                      return (
                        <div key={turn.id} className="flex justify-end">
                          <div className="max-w-[88%] rounded-[6px] rounded-br-xs bg-[var(--ink-primary)] px-4 py-3 text-sm leading-relaxed text-white shadow-xs space-y-2 break-words sm:max-w-[85%]">
                            {turn.images && turn.images.length > 0 && (
                              <div className="flex flex-wrap gap-2">
                                {turn.images.map((img) => (
                                  <button
                                    key={img.id}
                                    type="button"
                                    aria-label={`放大查看草稿图 ${img.name}`}
                                    onClick={(e) => {
                                      previewTriggerRef.current = e.currentTarget;
                                      setPreviewImage({ url: img.dataUrl, name: img.name });
                                    }}
                                    className="overflow-hidden rounded-lg border border-white/20 bg-white cursor-zoom-in focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
                                    title="点击放大查看草稿图"
                                  >
                                    <img
                                      src={img.dataUrl}
                                      alt={img.name}
                                      className="max-h-48 max-w-[220px] object-contain sm:max-w-[240px]"
                                    />
                                  </button>
                                ))}
                              </div>
                            )}
                            {turn.text && <MathText text={turn.text} className="text-white" />}
                          </div>
                        </div>
                      );
                    }

                    const statusBadge =
                      turn.stepStatus === 'on_track' ? (
                        <Badge tone="correct">✓ 这一步对了</Badge>
                      ) : turn.stepStatus === 'needs_fix' ? (
                        <Badge tone="wrong">△ 这一步再检查下</Badge>
                      ) : turn.stepStatus === 'solved' ? (
                        <Badge tone="correct">已独立解出</Badge>
                      ) : null;

                    return (
                      <div key={turn.id} className="flex items-start gap-2.5 sm:gap-3">
                        <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] text-[var(--verdict-review)]">
                          <Lightbulb className="h-4 w-4" aria-hidden="true" />
                        </div>
                        <div className="min-w-0 flex-1 rounded-[6px] rounded-tl-xs border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3.5 shadow-2xs space-y-2 break-words">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-[var(--verdict-review)]">
                              {turn.fromAttempt
                                ? '导师点拨'
                                : HINT_LEVEL_LABEL[turn.level] ?? `第 ${turn.level} 级提示`}
                            </span>
                            {statusBadge}
                          </div>
                          <div className="text-sm leading-relaxed text-[var(--ink-primary)]">
                            <MathText text={turn.text} />
                          </div>
                          {turn.stepStatus === 'solved' && (
                            <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border-default)] pt-2.5">
                              <Button size="sm" variant="brand" type="button" onClick={onApplyToCorrection}>
                                <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                                将我的步骤填入订正框并返回
                              </Button>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}

                  {pending && (
                    <div className="flex items-start gap-2.5 sm:gap-3">
                      <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] text-[var(--verdict-review)]">
                        <Lightbulb className="h-4 w-4" aria-hidden="true" />
                      </div>
                      <div className="inline-flex flex-wrap items-center gap-2.5 rounded-[6px] rounded-tl-xs border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3 text-xs text-[var(--ink-muted)] shadow-2xs">
                        <Spinner className="h-3.5 w-3.5" />
                        <span>导师正在查看你的草稿与步骤…</span>
                        <button
                          type="button"
                          onClick={onStop}
                          className="font-medium text-[var(--verdict-wrong)] hover:underline cursor-pointer"
                        >
                          停止生成
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* 底部悬浮式聊天输入框（支持上传 / 粘贴 / 拖拽草稿图片） */}
              <div className="shrink-0 border-t border-[var(--border-default)] bg-[var(--bg-surface)]/95 px-3 py-2.5 sm:px-8 sm:py-4">
                <div className="mx-auto max-w-2xl space-y-2">
                  <div
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDragActive(true);
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                        setDragActive(false);
                      }
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDragActive(false);
                      const dropped = Array.from(e.dataTransfer.files);
                      if (dropped.length > 0) void onAddImageFiles(dropped);
                    }}
                    className={`rounded-[6px] border bg-white p-2.5 shadow-xs motion-safe:transition-all ${
                      dragActive
                        ? 'border-[var(--brand)] ring-2 ring-[var(--brand)]/25 bg-[var(--verdict-wrong-tint)]/20'
                        : 'border-[var(--border-strong)] focus-within:border-[var(--brand)] focus-within:ring-2 focus-within:ring-[var(--brand)]/15'
                    }`}
                  >
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/*"
                      multiple
                      className="hidden"
                      onChange={(e) => {
                        const picked = Array.from(e.target.files ?? []);
                        if (picked.length > 0) void onAddImageFiles(picked);
                        e.target.value = '';
                      }}
                    />

                    {images.length > 0 && (
                      <div className="mb-2 flex flex-wrap gap-2 px-1">
                        {images.map((img) => (
                          <div
                            key={img.id}
                            className="group relative h-16 w-16 overflow-hidden rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)]"
                          >
                            <button
                              type="button"
                              aria-label={`放大查看待发送草稿图 ${img.name}`}
                              onClick={(e) => {
                                previewTriggerRef.current = e.currentTarget;
                                setPreviewImage({ url: img.dataUrl, name: img.name });
                              }}
                              className="h-full w-full cursor-zoom-in focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]"
                            >
                              <img
                                src={img.dataUrl}
                                alt={img.name}
                                className="h-full w-full object-cover"
                              />
                            </button>
                            <button
                              type="button"
                              aria-label={`移除图片 ${img.name}`}
                              onClick={() => onRemoveImage(img.id)}
                              className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-black/70 text-white hover:bg-black cursor-pointer"
                            >
                              <X className="h-2.5 w-2.5" aria-hidden="true" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}

                    <Textarea
                      ref={textareaRef}
                      rows={2}
                      maxLength={4000}
                      aria-label="输入这一步的推导思路"
                      value={input}
                      onChange={(e) => onInputChange(e.target.value)}
                      onPaste={(e) => {
                        const pastedImages = Array.from(e.clipboardData?.items ?? [])
                          .filter(
                            (item) =>
                              item.kind === 'file' &&
                              (!item.type ||
                                item.type === 'application/octet-stream' ||
                                item.type.startsWith('image/')),
                          )
                          .map((item) => item.getAsFile())
                          .filter((f): f is File => Boolean(f));
                        if (pastedImages.length > 0) {
                          e.preventDefault();
                          void onAddImageFiles(pastedImages);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (
                          e.key === 'Enter' &&
                          !e.shiftKey &&
                          !e.nativeEvent.isComposing &&
                          e.keyCode !== 229
                        ) {
                          e.preventDefault();
                          if (canSubmit) onSubmitAttempt();
                        }
                      }}
                      placeholder={
                        latestNextPrompt
                          ? `${formatMathSummaryText(latestNextPrompt)}（可直接粘贴/上传手写图，Enter 发送）`
                          : '写下你这一步的思路，或直接粘贴 / 上传手写草稿图（Enter 发送）…'
                      }
                      className="min-h-[52px] w-full resize-none border-0 bg-transparent px-1.5 py-1 text-sm shadow-none focus-visible:ring-0"
                    />
                    <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-default)]/60 pt-2">
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--ink-muted)]">
                        <Button
                          size="sm"
                          variant="ghost"
                          type="button"
                          disabled={pending || images.length >= MAX_HINT_IMAGES}
                          onClick={() => fileInputRef.current?.click()}
                          title="上传手写草稿或截图（也支持直接粘贴或拖入）"
                          className="h-7 px-2 text-xs text-[var(--ink-secondary)]"
                        >
                          <ImagePlus className="h-3.5 w-3.5" aria-hidden="true" />
                          传图片{images.length > 0 ? ` (${images.length}/${MAX_HINT_IMAGES})` : ''}
                        </Button>
                        <span className="hidden sm:inline">支持粘贴 / 拖入手写图</span>
                        {guidanceCount < 3 && !isSolved && (
                          <button
                            type="button"
                            disabled={pending}
                            onClick={onRequestHint}
                            className="font-medium text-[var(--verdict-review)] hover:underline disabled:opacity-50 cursor-pointer"
                          >
                            卡住了？再给一点提示
                          </button>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        {pending ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            type="button"
                            onClick={onStop}
                            className="text-[var(--verdict-wrong)]"
                          >
                            <Square className="h-3 w-3 fill-current" aria-hidden="true" />
                            停止生成
                          </Button>
                        ) : (
                          <Button
                            size="sm"
                            variant="brand"
                            type="button"
                            disabled={!canSubmit}
                            onClick={onSubmitAttempt}
                          >
                            <Send className="h-3.5 w-3.5" aria-hidden="true" />
                            检查这一步
                          </Button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </section>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>

      {/* 草稿图片放大预览（嵌套 Radix Dialog：独立 role="dialog"、可见关闭按钮、Esc 先关预览且关闭后焦点自然归位） */}
      <DialogPrimitive.Root
        open={Boolean(previewImage)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setPreviewImage(null);
        }}
      >
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="no-print fixed inset-0 z-[60] bg-black/75 backdrop-blur-[1px]" />
          <DialogPrimitive.Content
            aria-label="草稿图片放大预览"
            onCloseAutoFocus={(e) => {
              const trigger = previewTriggerRef.current;
              if (trigger && trigger.isConnected) {
                e.preventDefault();
                trigger.focus();
                // 嵌套 Radix Dialog 在真实浏览器中可能于微任务/卸载后移除外层 inert，补一帧确保焦点稳落回缩略图按钮
                window.requestAnimationFrame(() => {
                  if (trigger.isConnected) trigger.focus();
                });
              }
            }}
            onEscapeKeyDown={(e) => {
              if (e.isComposing) {
                e.preventDefault();
                return;
              }
              e.stopPropagation();
            }}
            onClick={(e) => {
              if (e.target === e.currentTarget) setPreviewImage(null);
            }}
            className="no-print fixed inset-0 z-[61] flex items-center justify-center p-4 sm:p-8 focus:outline-none"
          >
            <DialogPrimitive.Title className="sr-only">草稿图片放大预览</DialogPrimitive.Title>
            <DialogPrimitive.Description className="sr-only">
              按 Esc 键或点击关闭大图预览按钮返回互动辅导窗口。
            </DialogPrimitive.Description>
            <div className="relative flex max-h-full max-w-full flex-col items-end gap-2">
              <Button
                size="sm"
                variant="secondary"
                type="button"
                aria-label="关闭大图预览"
                onClick={() => setPreviewImage(null)}
                className="bg-white/95 text-[var(--ink-primary)] shadow-md hover:bg-white"
              >
                <X className="h-4 w-4" aria-hidden="true" />
                关闭预览
              </Button>
              {previewImage && (
                <img
                  src={previewImage.url}
                  alt={previewImage.name || '草稿放大预览'}
                  className="max-h-[82vh] max-w-[90vw] rounded-[6px] bg-white object-contain shadow-2xl"
                />
              )}
            </div>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    </DialogPrimitive.Root>
  );
}
