import { useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ImagePlus, ShieldCheck, Sparkles, X } from 'lucide-react';
import type { HomeworkHintResult, StudentAssignment } from '@hongbi/schema';
import { MathText } from '@/components/MathText';
import { Badge, Button, ModalDialog, Textarea } from '@/components/ui/primitives';
import { api } from '@/lib/api';

export interface HintTarget {
  revisionId: string;
  questionNo?: string;
  scoreText?: string;
  feedbackText?: string;
}

interface DialogueTurn {
  role: 'student' | 'tutor';
  text: string;
  level?: 1 | 2 | 3;
  stepStatus?: HomeworkHintResult['stepStatus'];
  nextPrompt?: string;
  aiGenerated?: boolean;
  imageCount?: number;
}

const LEVEL_META: Array<{ level: 1 | 2 | 3; label: string; desc: string }> = [
  { level: 1, label: '1 级 · 轻度启发', desc: '指明已知条件与切入方向' },
  { level: 2, label: '2 级 · 思路搭桥', desc: '点拨核心定理或变形策略' },
  { level: 3, label: '3 级 · 步骤纠偏', desc: '定位当前卡点，不直接给答案' },
];

const STATUS_BADGE: Record<HomeworkHintResult['stepStatus'], { label: string; tone: 'neutral' | 'correct' | 'review' }> = {
  guidance: { label: '思路引导', tone: 'neutral' },
  on_track: { label: '思路正确，继续推进', tone: 'correct' },
  needs_fix: { label: '发现卡点，需修正', tone: 'review' },
  solved: { label: '独立订正完成', tone: 'correct' },
};

const MAX_DRAFT_IMAGES = 3;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('读取草稿图片失败'));
    reader.readAsDataURL(file);
  });
}

export function HomeworkHintDialog({
  assignment,
  target,
  close,
}: {
  assignment: StudentAssignment;
  target: HintTarget;
  close: () => void;
}) {
  const [level, setLevel] = useState<1 | 2 | 3>(1);
  const [attempt, setAttempt] = useState('');
  const [draftImages, setDraftImages] = useState<Array<{ name: string; dataUrl: string }>>([]);
  const [imageError, setImageError] = useState('');
  const [turns, setTurns] = useState<DialogueTurn[]>([]);
  const [quota, setQuota] = useState<{ remaining: number; limit: number } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const ask = useMutation({
    mutationFn: async (reqLevel: 1 | 2 | 3) => {
      const trimmedAttempt = attempt.trim();
      const previousHints = turns.filter((t) => t.role === 'tutor').map((t) => t.text).slice(-8);
      const history = turns.slice(-16).map((t) => ({ role: t.role, text: t.text }));
      const images = draftImages.map((img) => img.dataUrl);
      const res = await api.getHomeworkHint(assignment.id, {
        revisionId: target.revisionId,
        ...(target.questionNo ? { questionNo: target.questionNo } : {}),
        level: reqLevel,
        previousHints,
        ...(trimmedAttempt ? { studentAttempt: trimmedAttempt } : {}),
        studentImages: images,
        history,
      });
      return { res, trimmedAttempt, imageCount: images.length, reqLevel };
    },
    onSuccess: ({ res, trimmedAttempt, imageCount, reqLevel }) => {
      setTurns((prev) => [
        ...prev,
        ...(trimmedAttempt || imageCount > 0
          ? [
              {
                role: 'student' as const,
                text: trimmedAttempt || `（已上传 ${imageCount} 张草稿图请检查思路）`,
                imageCount,
              },
            ]
          : []),
        {
          role: 'tutor' as const,
          text: res.hint,
          level: res.level as 1 | 2 | 3,
          stepStatus: res.stepStatus,
          nextPrompt: res.nextPrompt,
          aiGenerated: res.aiGenerated,
        },
      ]);
      setQuota({ remaining: res.remainingQuota, limit: res.dailyLimit });
      setAttempt('');
      setDraftImages([]);
      setImageError('');
      setLevel(reqLevel);
    },
  });

  async function handleSelectImages(fileList: FileList | null) {
    if (!fileList?.length) return;
    setImageError('');
    const next = [...draftImages];
    for (const file of Array.from(fileList)) {
      if (next.length >= MAX_DRAFT_IMAGES) {
        setImageError(`最多上传 ${MAX_DRAFT_IMAGES} 张草稿图片`);
        break;
      }
      if (!ALLOWED_IMAGE_MIMES.has(file.type)) {
        setImageError('仅支持 JPG、PNG、WebP 格式的草稿图');
        continue;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        setImageError(`图片「${file.name}」超过 4 MB 限制`);
        continue;
      }
      try {
        const dataUrl = await fileToDataUrl(file);
        next.push({ name: file.name, dataUrl });
      } catch (err) {
        setImageError((err as Error).message);
      }
    }
    setDraftImages(next);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  const subtitle = [
    assignment.title,
    target.questionNo ? `第 ${target.questionNo} 题` : '整体订正',
    target.scoreText ? `得分 ${target.scoreText}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <ModalDialog
      open
      onClose={close}
      preventClose={ask.isPending}
      title="AI 防泄题订正引导"
      description={subtitle}
      widthClass="max-w-2xl"
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--ink-secondary)]">
          <span className="inline-flex items-center gap-1.5">
            <ShieldCheck size={14} className="text-[var(--verdict-correct)]" />
            发还后防泄题模式：只做逐级思路启发与草稿检查，不直接给最终答案
          </span>
          {quota && (
            <Badge tone={quota.remaining > 0 ? 'neutral' : 'review'}>
              今日剩余 {quota.remaining} / {quota.limit} 次
            </Badge>
          )}
        </div>

        {target.feedbackText && (
          <div className="rounded-md border border-[var(--border-default)] px-3 py-2 text-xs">
            <p className="mb-1 font-medium text-[var(--ink-secondary)]">老师发还反馈</p>
            <div className="break-words text-sm text-[var(--ink-primary)]">
              <MathText text={target.feedbackText} />
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3" role="radiogroup" aria-label="提示层级">
          {LEVEL_META.map((item) => {
            const active = level === item.level;
            return (
              <button
                key={item.level}
                type="button"
                disabled={ask.isPending}
                onClick={() => setLevel(item.level)}
                className={`rounded-md border px-3 py-2 text-left transition ${
                  active
                    ? 'border-[var(--accent)] bg-[var(--accent-soft,rgba(220,38,38,0.06))]'
                    : 'border-[var(--border-default)] hover:bg-[var(--bg-subtle)]'
                }`}
              >
                <p className="text-xs font-semibold text-[var(--ink-primary)]">{item.label}</p>
                <p className="mt-0.5 text-[11px] text-[var(--ink-secondary)]">{item.desc}</p>
              </button>
            );
          })}
        </div>

        {turns.length > 0 && (
          <div className="max-h-72 space-y-2.5 overflow-y-auto rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] p-3">
            {turns.map((turn, idx) =>
              turn.role === 'student' ? (
                <div key={idx} className="ml-8 rounded-md bg-[var(--bg-subtle)] px-3 py-2 text-sm">
                  <p className="text-[11px] font-medium text-[var(--ink-secondary)]">
                    我的思路{turn.imageCount ? `（附 ${turn.imageCount} 张草稿图）` : ''}
                  </p>
                  <p className="mt-1 whitespace-pre-wrap break-words">{turn.text}</p>
                </div>
              ) : (
                <div key={idx} className="mr-4 space-y-1.5 rounded-md border border-[var(--border-default)] bg-white px-3 py-2.5 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--ink-primary)]">
                      <Sparkles size={13} />第 {turn.level ?? 1} 级引导
                    </span>
                    {turn.stepStatus && (
                      <Badge tone={STATUS_BADGE[turn.stepStatus].tone}>{STATUS_BADGE[turn.stepStatus].label}</Badge>
                    )}
                    {turn.aiGenerated === false && (
                      <span className="text-[11px] text-[var(--ink-muted)]">通用启发（老师未配置辅助模型）</span>
                    )}
                  </div>
                  <div className="break-words leading-relaxed">
                    <MathText text={turn.text} />
                  </div>
                  {turn.nextPrompt && (
                    <div className="border-t border-[var(--border-default)] pt-1.5 text-xs text-[var(--ink-secondary)]">
                      下一步试试：<MathText text={turn.nextPrompt} />
                    </div>
                  )}
                </div>
              ),
            )}
          </div>
        )}

        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            ask.mutate(level);
          }}
        >
          <Textarea
            rows={3}
            maxLength={4000}
            disabled={ask.isPending}
            placeholder="可选：写下你现在的变形步骤、思路或卡住的地方，AI 会针对这一步检查并引导（直接点击下方按钮也可先获取思路提示）"
            value={attempt}
            onChange={(e) => setAttempt(e.target.value)}
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
                multiple
                className="hidden"
                aria-label="上传订正草稿图"
                onChange={(e) => void handleSelectImages(e.target.files)}
              />
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={ask.isPending || draftImages.length >= MAX_DRAFT_IMAGES}
                onClick={() => fileInputRef.current?.click()}
              >
                <ImagePlus size={14} />
                附草稿图（{draftImages.length}/{MAX_DRAFT_IMAGES}）
              </Button>
              {draftImages.map((img, i) => (
                <span
                  key={`${img.name}-${i}`}
                  className="inline-flex items-center gap-1 rounded border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2 py-0.5 text-xs"
                >
                  <span className="max-w-[120px] truncate">{img.name}</span>
                  <button
                    type="button"
                    aria-label={`移除 ${img.name}`}
                    onClick={() => setDraftImages((prev) => prev.filter((_, idx) => idx !== i))}
                  >
                    <X size={12} />
                  </button>
                </span>
              ))}
            </div>

            <div className="flex items-center gap-2">
              {turns.length > 0 && level < 3 && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={ask.isPending}
                  onClick={() => ask.mutate((level + 1) as 2 | 3)}
                >
                  更进一步（第 {level + 1} 级）
                </Button>
              )}
              <Button type="submit" size="sm" loading={ask.isPending}>
                <Sparkles size={14} />
                {attempt.trim() || draftImages.length > 0 ? `检查思路（第 ${level} 级）` : `获取第 ${level} 级提示`}
              </Button>
            </div>
          </div>

          {imageError && (
            <p role="alert" className="text-xs text-[var(--verdict-wrong)]">
              {imageError}
            </p>
          )}
          {ask.error && (
            <p role="alert" className="text-sm text-[var(--verdict-wrong)]">
              {ask.error.message}
            </p>
          )}
        </form>
      </div>
    </ModalDialog>
  );
}
