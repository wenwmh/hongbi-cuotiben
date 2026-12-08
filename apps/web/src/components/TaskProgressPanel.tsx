import { useEffect, useMemo, useRef, useState } from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import { ArrowLeft, Check, Clock, FileStack, Sparkles } from 'lucide-react';
import { Badge, Button, Card } from '@/components/ui/primitives';
import { EASE_EDITORIAL } from '@/components/ui/motion';
import { cn } from '@/components/ui/utils';

export type TaskProgressMode = 'extract' | 'grade';
export type TaskProgressStatus = 'queued' | 'extracting' | 'grading' | 'done' | 'failed';

export interface TaskProgressStep {
  title: string;
  detail: string;
}

export const TASK_PROGRESS_STEPS: Record<TaskProgressMode, readonly TaskProgressStep[]> = {
  extract: [
    { title: '渲染原卷页图', detail: '解析 PDF / 扫描照片，生成高清阅读页' },
    { title: 'AI 识图拆题', detail: '逐页识别题号、题干、选项与分值' },
    { title: '整理公式与矢量配图', detail: '规范化 LaTeX 公式并重绘清晰矢量图' },
    { title: '入库与预览就绪', detail: '整理题单、生成整卷 LaTeX 并写入题库' },
  ],
  grade: [
    { title: '渲染答卷页图', detail: '解析学生答卷照片或 PDF 为高清阅卷页' },
    { title: '准备标准答案与定锚', detail: '对齐试卷题单、参考答案或独立求解定锚' },
    { title: '逐题批改与验算', detail: '识别手写步骤、核验推理与计算得分' },
    { title: '汇总成绩与同步错题', detail: '复核存疑高风险题、汇总总分并同步错题' },
  ],
};

export interface InferredTaskProgress {
  activeStepIndex: 0 | 1 | 2 | 3;
  percent: number;
  stageCeiling: number;
  stageLabel: string;
  steps: readonly TaskProgressStep[];
}

function parsePageWindowRatio(text: string, pageCount: number): number | null {
  if (pageCount <= 0) return null;
  const match = text.match(/第\s*(\d+)(?:\s*[-–~]\s*(\d+))?\s*页/);
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : start;
  if (!Number.isFinite(end) || end <= 0) return null;
  return Math.min(1, Math.max(0.1, end / pageCount));
}

function parseFractionRatio(text: string): number | null {
  const match = text.match(/[（(]\s*(\d+)\s*\/\s*(\d+)\s*[)）]/);
  if (!match) return null;
  const cur = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isFinite(cur) || !Number.isFinite(total) || total <= 0) return null;
  return Math.min(1, Math.max(0, cur / total));
}

/**
 * 根据任务模式、状态、已渲染页数与实时步骤文案稳健推断当前阶段与平滑进度百分比。
 * 约束：运行中永不卡死在 0%，也永不假装 100%（上限 94%）。
 */
export function inferTaskProgress({
  mode,
  status,
  progressText,
  pageCount = 0,
}: {
  mode: TaskProgressMode;
  status: TaskProgressStatus;
  progressText?: string | null;
  pageCount?: number;
}): InferredTaskProgress {
  const steps = TASK_PROGRESS_STEPS[mode];
  const text = (progressText ?? '').trim();

  if (status === 'done') {
    return {
      activeStepIndex: 3,
      percent: 100,
      stageCeiling: 100,
      stageLabel: steps[3].title,
      steps,
    };
  }

  if (status === 'queued') {
    return {
      activeStepIndex: 0,
      percent: 8,
      stageCeiling: 16,
      stageLabel: steps[0].title,
      steps,
    };
  }

  if (mode === 'extract') {
    if (/整理题单|整卷\s*LaTeX|入库|写入|提取完成/i.test(text)) {
      return {
        activeStepIndex: 3,
        percent: 90,
        stageCeiling: 94,
        stageLabel: steps[3].title,
        steps,
      };
    }
    if (/提交结构化结果|汇总提交|矢量|配图|SVG|TikZ|整理公式|重绘/i.test(text)) {
      return {
        activeStepIndex: 2,
        percent: 76,
        stageCeiling: 86,
        stageLabel: steps[2].title,
        steps,
      };
    }
    if (
      /正在提取|准备\s*AI\s*提取|渲染完成|放大查看|工具调用|SymPy|识图|拆题/i.test(text) ||
      pageCount > 0
    ) {
      const ratio = parsePageWindowRatio(text, pageCount);
      let percent = 34;
      if (ratio !== null) {
        percent = Math.round(38 + ratio * 28); // 38..66
      } else if (/正在提取|放大查看|工具调用|SymPy/i.test(text)) {
        percent = 48;
      } else if (/渲染完成|准备\s*AI\s*提取/i.test(text)) {
        percent = 32;
      }
      return {
        activeStepIndex: 1,
        percent,
        stageCeiling: 70,
        stageLabel: steps[1].title,
        steps,
      };
    }
    return {
      activeStepIndex: 0,
      percent: 18,
      stageCeiling: 28,
      stageLabel: steps[0].title,
      steps,
    };
  }

  // mode === 'grade'
  if (/挑刺复核|汇总|批改完成|同步错题|提交结构化结果|汇总提交/i.test(text)) {
    const frac = parseFractionRatio(text);
    const percent = frac !== null ? Math.round(82 + frac * 11) : /挑刺复核/.test(text) ? 85 : 88;
    return {
      activeStepIndex: 3,
      percent: Math.min(94, percent),
      stageCeiling: 94,
      stageLabel: steps[3].title,
      steps,
    };
  }
  if (/正在批改|SymPy|放大查看|核验|验算|工具调用/i.test(text)) {
    const ratio = parsePageWindowRatio(text, pageCount);
    let percent = 58;
    if (ratio !== null) {
      percent = Math.round(52 + ratio * 26); // 52..78
    } else if (/SymPy|核验|验算|放大查看/i.test(text)) {
      percent = 68;
    }
    return {
      activeStepIndex: 2,
      percent,
      stageCeiling: 80,
      stageLabel: steps[2].title,
      steps,
    };
  }
  if (/独立求解|定锚|共享标准|参考答案|标准答案|等待同批首卷/i.test(text) || pageCount > 0) {
    const percent = /定锚.*·/.test(text)
      ? 44
      : /独立求解|定锚|共享标准|等待同批首卷/.test(text)
        ? 38
        : 32;
    return {
      activeStepIndex: 1,
      percent,
      stageCeiling: 48,
      stageLabel: steps[1].title,
      steps,
    };
  }
  return {
    activeStepIndex: 0,
    percent: 16,
    stageCeiling: 28,
    stageLabel: steps[0].title,
    steps,
  };
}

export function formatElapsedClock(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

const MAX_PLAUSIBLE_ELAPSED_MS = 12 * 60 * 60 * 1000;

/**
 * 选取合理的任务开始时间：新建不久的任务优先 createdAt（避免每步更新 updatedAt 导致计时归零）；
 * 历史任务重试时 createdAt 过旧则采用 updatedAt。
 */
export function resolveTaskStartedAt(
  createdAt?: string | null,
  updatedAt?: string | null,
  nowMs = Date.now(),
): string | null {
  const cMs = createdAt ? Date.parse(createdAt) : Number.NaN;
  const uMs = updatedAt ? Date.parse(updatedAt) : Number.NaN;
  if (Number.isFinite(cMs) && nowMs - cMs >= -60_000 && nowMs - cMs < 2 * 60 * 60 * 1000) {
    return createdAt ?? null;
  }
  if (Number.isFinite(uMs) && nowMs - uMs >= -60_000 && nowMs - uMs < MAX_PLAUSIBLE_ELAPSED_MS) {
    return updatedAt ?? null;
  }
  return createdAt ?? updatedAt ?? null;
}

export function useElapsedSeconds(startedAt: string | null | undefined, active: boolean): number {
  const mountAnchorRef = useRef<number>(Date.now());
  const lockedAnchorRef = useRef<number | null>(null);

  const computeAnchorMs = (raw?: string | null): number => {
    const now = Date.now();
    if (raw) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) {
        const diff = now - parsed;
        if (diff >= -60_000 && diff < MAX_PLAUSIBLE_ELAPSED_MS) {
          return parsed;
        }
      }
    }
    return mountAnchorRef.current;
  };

  if (lockedAnchorRef.current === null) {
    lockedAnchorRef.current = computeAnchorMs(startedAt);
  } else if (startedAt) {
    const nextCandidate = computeAnchorMs(startedAt);
    // 仅当收到更早的有效锚点时向前修正，绝不因为进度推送刷新 updatedAt 而让计时倒退回 00:00
    if (nextCandidate < lockedAnchorRef.current && Date.now() - nextCandidate < MAX_PLAUSIBLE_ELAPSED_MS) {
      lockedAnchorRef.current = nextCandidate;
    }
  }

  const [elapsedSeconds, setElapsedSeconds] = useState<number>(() =>
    Math.max(0, Math.floor((Date.now() - (lockedAnchorRef.current ?? Date.now())) / 1000)),
  );

  useEffect(() => {
    const update = () => {
      const anchor = lockedAnchorRef.current ?? mountAnchorRef.current;
      setElapsedSeconds(Math.max(0, Math.floor((Date.now() - anchor) / 1000)));
    };
    update();
    if (!active) return;
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [active, startedAt]);

  return elapsedSeconds;
}

export interface TaskProgressPanelProps {
  mode: TaskProgressMode;
  status: TaskProgressStatus;
  progressText?: string | null;
  pageCount?: number;
  startedAt?: string | null;
  title?: string;
  subtitle?: string;
  backLabel?: string;
  onBack?: () => void;
  className?: string;
}

export function TaskProgressPanel({
  mode,
  status,
  progressText,
  pageCount = 0,
  startedAt,
  title,
  subtitle,
  backLabel = '返回列表，后台继续处理',
  onBack,
  className,
}: TaskProgressPanelProps) {
  const reducedMotion = useReducedMotion();
  const isRunning = status === 'queued' || status === 'extracting' || status === 'grading';
  const elapsedSeconds = useElapsedSeconds(startedAt, isRunning);

  const inferred = useMemo(
    () => inferTaskProgress({ mode, status, progressText, pageCount }),
    [mode, status, progressText, pageCount],
  );

  // 单调平滑推进：在当前阶段内随时间极其克制地缓步前移，严格不超过阶段上限与 94%
  const highWaterRef = useRef<{ mode: TaskProgressMode; percent: number }>({
    mode,
    percent: inferred.percent,
  });
  if (highWaterRef.current.mode !== mode || (status === 'queued' && highWaterRef.current.percent > 20)) {
    highWaterRef.current = { mode, percent: inferred.percent };
  }
  const gentleCreep = isRunning ? Math.min(5, Math.floor(elapsedSeconds / 8)) : 0;
  const candidatePercent = isRunning
    ? Math.min(inferred.stageCeiling, 94, inferred.percent + gentleCreep)
    : inferred.percent;
  const displayPercent = Math.max(highWaterRef.current.percent, candidatePercent);
  highWaterRef.current.percent = displayPercent;

  const heading =
    title ??
    (mode === 'extract'
      ? status === 'queued'
        ? '试卷已入队，等待后台引擎启动…'
        : '正在提取试卷并生成电子题库'
      : status === 'queued'
        ? '答卷已入队，等待后台引擎启动…'
        : 'AI 正在整卷直批中');

  const subHeading =
    subtitle ??
    (mode === 'extract'
      ? pageCount > 0
        ? `已渲染 ${pageCount} 页原卷，可先在左侧翻页核对清晰度与页序；提取完成后自动进入校对台。`
        : '系统正在解析上传文件并渲染原卷页图，完成后将立即可预览原卷。'
      : pageCount > 0
        ? `已渲染 ${pageCount} 页答卷，可先在左侧翻阅原图；批改完成后右侧将自动呈现全部得分卡。`
        : '系统正在渲染答卷页图，渲染完成后左侧将立即展示高清原卷。');

  const liveStepText =
    (progressText ?? '').trim() ||
    (mode === 'extract'
      ? status === 'queued'
        ? '排队等待处理，通常几秒内自动开始…'
        : '正在分析原卷版面与题目结构…'
      : status === 'queued'
        ? '排队等待阅卷引擎启动…'
        : '正在准备整卷多模态阅卷上下文…');

  return (
    <Card
      data-slot="task-progress-panel"
      data-mode={mode}
      className={cn(
        'w-full max-w-xl border-[var(--border-default)] bg-[var(--bg-surface)] p-5 shadow-2xs space-y-4',
        className,
      )}
    >
      {/* 头部：状态徽章 + 标题 + 实时耗时与进度百分比 */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="info" pulse={isRunning}>
              <Sparkles className="h-3 w-3" />
              {mode === 'extract'
                ? status === 'queued'
                  ? '排队提取'
                  : '正在提取'
                : status === 'queued'
                  ? '排队批改'
                  : '批改中'}
            </Badge>
            {pageCount > 0 && (
              <Badge tone="neutral">
                <FileStack className="h-3 w-3" />
                已就绪 {pageCount} 页
              </Badge>
            )}
          </div>
          <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">{heading}</h2>
          <p className="text-xs leading-relaxed text-[var(--ink-muted)]">{subHeading}</p>
        </div>

        <div className="flex shrink-0 flex-col items-end gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2.5 py-1.5">
          <span
            data-slot="task-elapsed-clock"
            className="inline-flex items-center gap-1 font-mono-data text-xs font-semibold text-[var(--ink-primary)]"
          >
            <Clock className="h-3 w-3 text-[var(--verdict-info)]" />
            {formatElapsedClock(elapsedSeconds)}
          </span>
          <span
            data-slot="task-progress-percent"
            className="font-mono-data text-[11px] font-medium text-[var(--verdict-info)]"
          >
            {displayPercent}%
          </span>
        </div>
      </div>

      {/* 纸墨质感主进度条（带受 prefers-reduced-motion 约束的流光） */}
      <div className="space-y-1.5">
        <div
          role="progressbar"
          aria-label={heading}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={displayPercent}
          className="h-2 w-full overflow-hidden rounded-full bg-[var(--bg-subtle)] ring-1 ring-inset ring-[var(--border-default)]"
        >
          <motion.div
            initial={false}
            animate={{ width: `${displayPercent}%` }}
            transition={reducedMotion ? { duration: 0 } : { duration: 0.35, ease: EASE_EDITORIAL }}
            className={cn(
              'h-full rounded-full bg-[var(--verdict-info)]',
              isRunning && 'tiji-progress-shimmer',
            )}
          />
        </div>
        <div className="flex items-center justify-between text-[11px] text-[var(--ink-muted)]">
          <span>
            当前阶段：<strong className="font-medium text-[var(--ink-secondary)]">{inferred.stageLabel}</strong>
          </span>
          <span className="font-mono-data">
            步骤 {inferred.activeStepIndex + 1} / {inferred.steps.length}
          </span>
        </div>
      </div>

      {/* 4 阶段清晰步骤轨道 */}
      <ol aria-label="处理阶段" className="space-y-2">
        {inferred.steps.map((step, index) => {
          const isCompleted = status === 'done' || index < inferred.activeStepIndex;
          const isCurrent = status !== 'done' && index === inferred.activeStepIndex;
          return (
            <li
              key={step.title}
              data-step-state={isCompleted ? 'done' : isCurrent ? 'active' : 'pending'}
              className={cn(
                'flex items-start gap-2.5 rounded-lg border px-3 py-2 transition-colors duration-150',
                isCurrent
                  ? 'border-[var(--verdict-info-border)] bg-[var(--verdict-info-tint)]/55'
                  : isCompleted
                    ? 'border-[var(--verdict-correct-border)]/65 bg-[var(--verdict-correct-tint)]/35'
                    : 'border-transparent bg-[var(--bg-subtle)]/55',
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border font-mono-data text-[10px] font-semibold',
                  isCompleted
                    ? 'border-[var(--verdict-correct)] bg-[var(--verdict-correct)] text-white'
                    : isCurrent
                      ? 'border-[var(--verdict-info)] bg-[var(--bg-surface)] text-[var(--verdict-info)]'
                      : 'border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--ink-muted)]',
                )}
              >
                {isCompleted ? (
                  <Check className="h-3 w-3 stroke-[2.5]" />
                ) : isCurrent ? (
                  <span
                    className={cn(
                      'h-2 w-2 rounded-full bg-[var(--verdict-info)]',
                      !reducedMotion && 'animate-pulse',
                    )}
                  />
                ) : (
                  index + 1
                )}
              </span>
              <div className="min-w-0 flex-1">
                <p
                  className={cn(
                    'text-xs font-medium leading-snug',
                    isCompleted
                      ? 'text-[var(--verdict-correct)]'
                      : isCurrent
                        ? 'text-[var(--ink-primary)]'
                        : 'text-[var(--ink-muted)]',
                  )}
                >
                  {step.title}
                </p>
                <p className="mt-0.5 text-[11px] leading-snug text-[var(--ink-muted)]">{step.detail}</p>
              </div>
            </li>
          );
        })}
      </ol>

      {/* 实时活体步骤文案卡片 */}
      <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2.5 text-xs">
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--ink-secondary)]">
          <span
            aria-hidden="true"
            className={cn(
              'h-1.5 w-1.5 rounded-full bg-[var(--verdict-info)]',
              isRunning && !reducedMotion && 'animate-pulse',
            )}
          />
          <span>当前实时动态</span>
        </div>
        <p className="mt-1 break-words text-xs font-medium leading-relaxed text-[var(--ink-primary)]">
          {liveStepText}
        </p>
      </div>

      {/* 次按钮：返回列表，后台继续处理 */}
      {onBack && (
        <div className="flex items-center justify-end border-t border-[var(--border-default)] pt-3">
          <Button size="sm" variant="secondary" onClick={onBack}>
            <ArrowLeft className="h-3.5 w-3.5" />
            {backLabel}
          </Button>
        </div>
      )}
    </Card>
  );
}

/** 列表卡片 / 表格行专用的紧凑型纸墨进度条 + 实时耗时与阶段文案 */
export function CompactTaskProgress({
  mode,
  status,
  progressText,
  pageCount = 0,
  startedAt,
  showElapsed = true,
  className,
}: {
  mode: TaskProgressMode;
  status: TaskProgressStatus;
  progressText?: string | null;
  pageCount?: number;
  startedAt?: string | null;
  showElapsed?: boolean;
  className?: string;
}) {
  const isRunning = status === 'queued' || status === 'extracting' || status === 'grading';
  const elapsedSeconds = useElapsedSeconds(startedAt, isRunning && showElapsed);
  const inferred = useMemo(
    () => inferTaskProgress({ mode, status, progressText, pageCount }),
    [mode, status, progressText, pageCount],
  );
  const gentleCreep = isRunning ? Math.min(5, Math.floor(elapsedSeconds / 10)) : 0;
  const percent = isRunning
    ? Math.min(inferred.stageCeiling, 94, inferred.percent + gentleCreep)
    : inferred.percent;

  const caption =
    (progressText ?? '').trim() ||
    (status === 'queued' ? '排队等待处理…' : `${inferred.stageLabel}中…`);

  return (
    <div data-slot="compact-task-progress" className={cn('space-y-1.5', className)}>
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <span className="min-w-0 truncate font-medium text-[var(--verdict-info)]" title={caption}>
          {caption}
        </span>
        <span className="shrink-0 font-mono-data text-[10.5px] text-[var(--ink-muted)]">
          {showElapsed ? `${formatElapsedClock(elapsedSeconds)} · ` : ''}
          {percent}%
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={caption}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--verdict-info-tint)] ring-1 ring-inset ring-[var(--verdict-info-border)]/70"
      >
        <div
          className={cn(
            'h-full rounded-full bg-[var(--verdict-info)] transition-[width] duration-300 ease-[var(--ease-editorial)]',
            isRunning && 'tiji-progress-shimmer',
          )}
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}
