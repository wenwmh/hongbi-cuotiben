import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { MistakeHintResult, MistakeView } from '@hongbi/schema';
import {
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ImagePlus,
  Lightbulb,
  RotateCcw,
  Send,
  Sparkles,
  X,
} from 'lucide-react';
import { MathText } from '@/components/MathText';
import { SvgFigure } from '@/components/SvgFigure';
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

/** 将任意浏览器可读图片缩放至最长边 ≤1600px 并铺白底转为标准 JPEG，确保透明截图不黑底且与后端视觉接口一致 */
export async function normalizeImageToJpeg(file: File): Promise<HintImageAttachment> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(`无法读取图片「${file.name || '粘贴图片'}」`));
      el.src = objectUrl;
    });
    const maxEdge = 1600;
    const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const width = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
    const height = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器画布不可用，无法处理图片');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
    const base64 = dataUrl.replace(/^data:image\/jpeg;base64,/i, '');
    if (!base64) throw new Error('图片编码失败');
    return {
      id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name: file.name || '草稿截图.jpg',
      dataUrl,
      base64,
    };
  } finally {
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
  onReset: () => void;
  onApplyToCorrection: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [stemExpandedMobile, setStemExpandedMobile] = useState(true);
  const [revealAnalysis, setRevealAnalysis] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [previewImageUrl, setPreviewImageUrl] = useState<string | null>(null);

  // 新消息到达时自动平滑滚动到底部
  useEffect(() => {
    if (!open) return;
    const el = scrollRef.current;
    if (!el) return;
    const id = window.requestAnimationFrame(() => {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    });
    return () => window.cancelAnimationFrame(id);
  }, [open, turns.length, pending]);

  // Esc 关闭大图预览或关闭全屏互动，并防止底层滚动
  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (previewImageUrl) setPreviewImageUrl(null);
      else onClose();
    };
    window.addEventListener('keydown', onKey);
    const focusTimer = window.setTimeout(() => textareaRef.current?.focus(), 80);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKey);
      window.clearTimeout(focusTimer);
    };
  }, [open, onClose, previewImageUrl]);

  if (!open || typeof document === 'undefined') return null;

  const hasAiTurn = turns.some((t) => t.role === 'tutor' && t.aiGenerated);
  const canSubmit = (Boolean(input.trim()) || images.length > 0) && !pending;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`${mistake.title} 防泄题互动辅导`}
      className="no-print fixed inset-0 z-50 flex flex-col bg-[var(--bg-canvas)] text-[var(--ink-primary)]"
    >
      {/* 顶部栏 */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3 sm:px-6">
        <div className="flex min-w-0 items-center gap-3">
          <Button size="sm" variant="ghost" onClick={onClose} aria-label="返回错题本">
            <ArrowLeft className="h-4 w-4" />
            <span>返回</span>
          </Button>
          <div className="h-4 w-px bg-[var(--border-default)]" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate font-display text-base font-semibold text-[var(--ink-primary)]">
                {mistake.title} · 防泄题互动辅导
              </h2>
              <Badge tone={hasAiTurn ? 'info' : 'review'}>
                <Sparkles className="mr-0.5 inline h-2.5 w-2.5" />
                {hasAiTurn ? 'AI 写一步·点一步' : '苏格拉底启发'}
              </Badge>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {guidanceCount < 3 && !isSolved && (
            <Button size="sm" variant="secondary" disabled={pending} onClick={onRequestHint}>
              <Lightbulb className="h-3.5 w-3.5 text-[var(--verdict-review)]" />
              再给一点提示（{guidanceCount}/3）
            </Button>
          )}
          {turns.length > 0 && (
            <Button
              size="sm"
              variant="ghost"
              disabled={pending}
              onClick={() => {
                setRevealAnalysis(false);
                setPreviewImageUrl(null);
                onReset();
              }}
              title="清空对话并重新开始"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              重来
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={onClose} aria-label="关闭全屏互动">
            <X className="h-4 w-4" />
          </Button>
        </div>
      </header>

      {/* 主体：桌面双栏（左题干参考 + 右 AI 对话），窄屏可折叠题干 + 完整对话 */}
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        {/* 左侧/顶部：原题对照区 */}
        <aside className="shrink-0 border-b border-[var(--border-default)] bg-[var(--bg-surface)] lg:flex lg:w-[390px] xl:w-[440px] lg:flex-col lg:border-r lg:border-b-0">
          <div className="flex items-center justify-between border-b border-[var(--border-default)]/70 px-4 py-2.5 lg:py-3">
            <span className="text-xs font-semibold text-[var(--ink-secondary)]">原题对照</span>
            <button
              type="button"
              onClick={() => setStemExpandedMobile((v) => !v)}
              className="inline-flex items-center gap-1 text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] lg:hidden cursor-pointer"
            >
              {stemExpandedMobile ? (
                <>
                  收起题干 <ChevronUp className="h-3.5 w-3.5" />
                </>
              ) : (
                <>
                  展开题干 <ChevronDown className="h-3.5 w-3.5" />
                </>
              )}
            </button>
          </div>

          <div
            className={`${
              stemExpandedMobile ? 'block' : 'hidden'
            } max-h-56 overflow-y-auto p-4 space-y-3 lg:block lg:max-h-none lg:flex-1`}
          >
            <div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-subtle)] p-4 text-sm leading-relaxed">
              <MathText text={mistake.stemLatex} allowBareLatex />
              {mistake.figureSvg && (
                <div className="mt-3">
                  <SvgFigure svg={mistake.figureSvg} />
                </div>
              )}
            </div>

            {mistake.studentWrongLatex && (
              <div className="rounded-xl border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)]/55 p-3 text-xs space-y-1">
                <p className="font-semibold text-[var(--verdict-wrong)]">原卷错解</p>
                <MathText text={mistake.studentWrongLatex} allowBareLatex />
              </div>
            )}

            {mistake.analysisLatex && (
              <div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-canvas)]/70 p-3 text-xs space-y-1.5">
                <button
                  type="button"
                  onClick={() => setRevealAnalysis((v) => !v)}
                  className="flex w-full items-center justify-between font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <span>原解析与评语（防泄题，默认折叠）</span>
                  {revealAnalysis ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                </button>
                {revealAnalysis && (
                  <div className="pt-1 leading-relaxed text-[var(--ink-primary)]">
                    <MathText text={mistake.analysisLatex} allowBareLatex />
                  </div>
                )}
              </div>
            )}
          </div>
        </aside>

        {/* 右侧：类 AI 聊天主区域 */}
        <section className="flex min-h-0 flex-1 flex-col bg-[var(--bg-canvas)]">
          <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-6 sm:px-8">
            <div className="mx-auto max-w-2xl space-y-5">
              {turns.length === 0 && !pending && (
                <div className="rounded-2xl border border-dashed border-[var(--border-strong)] bg-[var(--bg-surface)]/80 p-8 text-center space-y-3">
                  <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-[var(--verdict-review-tint)] text-[var(--verdict-review)]">
                    <Lightbulb className="h-5 w-5" />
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
                    <Button size="sm" variant="brand" onClick={onRequestHint}>
                      <Sparkles className="h-3.5 w-3.5" />
                      先给我第 1 级破题提示
                    </Button>
                  </div>
                </div>
              )}

              {turns.map((turn) => {
                if (turn.role === 'student') {
                  return (
                    <div key={turn.id} className="flex justify-end">
                      <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-[var(--ink-primary)] px-4 py-3 text-sm leading-relaxed text-white shadow-xs space-y-2">
                        {turn.images && turn.images.length > 0 && (
                          <div className="flex flex-wrap gap-2">
                            {turn.images.map((img) => (
                              <button
                                key={img.id}
                                type="button"
                                onClick={() => setPreviewImageUrl(img.dataUrl)}
                                className="overflow-hidden rounded-lg border border-white/20 bg-white cursor-zoom-in"
                                title="点击放大查看草稿图"
                              >
                                <img
                                  src={img.dataUrl}
                                  alt={img.name}
                                  className="max-h-48 max-w-[240px] object-contain"
                                />
                              </button>
                            ))}
                          </div>
                        )}
                        {turn.text && (
                          <MathText text={turn.text} allowBareLatex className="text-white" />
                        )}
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
                  <div key={turn.id} className="flex items-start gap-3">
                    <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] text-[var(--verdict-review)]">
                      <Lightbulb className="h-4 w-4" />
                    </div>
                    <div className="min-w-0 flex-1 rounded-2xl rounded-tl-sm border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3.5 shadow-2xs space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-[var(--verdict-review)]">
                          {turn.fromAttempt
                            ? '导师点拨'
                            : HINT_LEVEL_LABEL[turn.level] ?? `第 ${turn.level} 级提示`}
                        </span>
                        {statusBadge}
                      </div>
                      <div className="text-sm leading-relaxed text-[var(--ink-primary)]">
                        <MathText text={turn.text} allowBareLatex />
                      </div>
                      {turn.stepStatus === 'solved' && (
                        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border-default)] pt-2.5">
                          <Button size="sm" variant="brand" onClick={onApplyToCorrection}>
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            将我的步骤填入订正框并返回
                          </Button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}

              {pending && (
                <div className="flex items-start gap-3">
                  <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] text-[var(--verdict-review)]">
                    <Lightbulb className="h-4 w-4" />
                  </div>
                  <div className="inline-flex items-center gap-2 rounded-2xl rounded-tl-sm border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3 text-xs text-[var(--ink-muted)] shadow-2xs">
                    <Spinner className="h-3.5 w-3.5" />
                    <span>导师正在查看你的草稿与步骤…</span>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* 底部悬浮式聊天输入框（支持上传 / 粘贴 / 拖拽草稿图片） */}
          <div className="shrink-0 border-t border-[var(--border-default)] bg-[var(--bg-surface)]/95 px-4 py-3 sm:px-8 sm:py-4">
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
                  const dropped = Array.from(e.dataTransfer.files).filter((f) => f.type.startsWith('image/'));
                  if (dropped.length > 0) void onAddImageFiles(dropped);
                }}
                className={`rounded-2xl border bg-white p-2.5 shadow-xs transition-all ${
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
                        <img
                          src={img.dataUrl}
                          alt={img.name}
                          onClick={() => setPreviewImageUrl(img.dataUrl)}
                          className="h-full w-full object-cover cursor-zoom-in"
                        />
                        <button
                          type="button"
                          aria-label={`移除图片 ${img.name}`}
                          onClick={() => onRemoveImage(img.id)}
                          className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-black/70 text-white hover:bg-black cursor-pointer"
                        >
                          <X className="h-2.5 w-2.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <Textarea
                  ref={textareaRef}
                  rows={2}
                  maxLength={4000}
                  value={input}
                  onChange={(e) => onInputChange(e.target.value)}
                  onPaste={(e) => {
                    const pastedImages = Array.from(e.clipboardData?.items ?? [])
                      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
                      .map((item) => item.getAsFile())
                      .filter((f): f is File => Boolean(f));
                    if (pastedImages.length > 0) {
                      e.preventDefault();
                      void onAddImageFiles(pastedImages);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      if (canSubmit) onSubmitAttempt();
                    }
                  }}
                  placeholder={
                    latestNextPrompt
                      ? `${latestNextPrompt}（可直接粘贴/上传手写图，Enter 发送）`
                      : '写下你这一步的思路，或直接粘贴 / 上传手写草稿图（Enter 发送）…'
                  }
                  className="min-h-[54px] w-full resize-none border-0 bg-transparent px-1.5 py-1 text-sm shadow-none focus-visible:ring-0"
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
                      <ImagePlus className="h-3.5 w-3.5" />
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
                  <Button
                    size="sm"
                    variant="brand"
                    disabled={!canSubmit}
                    loading={pending && turns.at(-1)?.role === 'student'}
                    onClick={onSubmitAttempt}
                  >
                    <Send className="h-3.5 w-3.5" />
                    检查这一步
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </section>
      </div>

      {/* 草稿图片点击放大预览 */}
      {previewImageUrl && (
        <div
          onClick={() => setPreviewImageUrl(null)}
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/75 p-6 cursor-zoom-out"
        >
          <img
            src={previewImageUrl}
            alt="草稿放大预览"
            className="max-h-full max-w-full rounded-xl bg-white object-contain shadow-2xl"
          />
        </div>
      )}
    </div>,
    document.body,
  );
}
