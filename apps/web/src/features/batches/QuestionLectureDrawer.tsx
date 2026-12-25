import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import type { ErrorTag } from '@hongbi/schema';
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Eye,
  EyeOff,
  FileImage,
  Presentation,
  UserCheck,
  UserX,
} from 'lucide-react';
import { api } from '@/lib/api';
import type { EnrichedBatchStatSample } from '@/lib/batchReviewApi';
import type { BatchRemediation } from './BatchDetailPage';
import { ERROR_TAG_META, formatPercent, formatScore, VERDICT_META } from '@/lib/format';
import { isEditableShortcutTarget } from '@/lib/shortcuts';
import { MathText } from '@/components/MathText';
import { SvgFigure } from '@/components/SvgFigure';
import { Badge, Button } from '@/components/ui/primitives';
import { Sheet, SheetContent } from '@/components/ui/sheet';

function anonymousStudentName(index: number): string {
  let n = index;
  let letters = '';
  do {
    letters = String.fromCharCode(65 + (n % 26)) + letters;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return `同学 ${letters}`;
}

function errorRatePillClass(rate: number, active: boolean): string {
  if (active) {
    return 'border-[var(--brand)] bg-[var(--brand)] text-white shadow-xs';
  }
  if (rate >= 0.5) {
    return 'border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] text-[var(--verdict-wrong)] hover:border-[var(--verdict-wrong)]';
  }
  if (rate >= 0.2) {
    return 'border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] text-[var(--verdict-review)] hover:border-[var(--verdict-review)]';
  }
  return 'border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] text-[var(--verdict-correct)] hover:border-[var(--verdict-correct)]';
}

function StudentSampleCard({
  batchId,
  sample,
  displayName,
  active,
  onSelect,
}: {
  batchId: string;
  sample: EnrichedBatchStatSample;
  displayName: string;
  active: boolean;
  onSelect: () => void;
}) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewError, setPreviewError] = useState(false);
  const [stepsExpanded, setStepsExpanded] = useState(false);
  const vm = VERDICT_META[sample.verdict as keyof typeof VERDICT_META] ?? VERDICT_META.review;
  const tagMeta = sample.errorTag ? ERROR_TAG_META[sample.errorTag] : null;
  const pageNum = sample.page && sample.page >= 1 ? sample.page : 1;
  const subUrl = `/batches/${encodeURIComponent(batchId)}/submissions/${encodeURIComponent(sample.submissionId)}?${new URLSearchParams(
    {
      ...(sample.resultId ? { resultId: sample.resultId } : {}),
      page: String(pageNum),
    },
  ).toString()}`;

  return (
    <div
      onClick={onSelect}
      className={`rounded-[6px] border p-3 transition-colors space-y-2 ${
        active
          ? 'border-[var(--brand)] bg-[var(--bg-surface)] ring-1 ring-[var(--brand)]/20'
          : 'border-[var(--border-default)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <span className="font-medium text-sm text-[var(--ink-primary)] truncate">{displayName}</span>
          <Badge tone={vm.tone}>
            {vm.symbol} {formatScore(sample.score)} / {formatScore(sample.maxScore)}
          </Badge>
          {tagMeta && <Badge tone={tagMeta.tone}>{tagMeta.label}</Badge>}
          {sample.teacherOverridden && <Badge tone="neutral">教师复核</Badge>}
        </div>
        <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            aria-expanded={previewOpen}
            onClick={() => {
              setPreviewError(false);
              setPreviewOpen((v) => !v);
            }}
            className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] text-[var(--ink-secondary)] hover:border-[var(--brand-border)] hover:text-[var(--brand)] cursor-pointer"
          >
            <FileImage className="h-3 w-3" />
            {previewOpen ? '收起原卷' : `原卷 P${pageNum}`}
          </button>
          <Link
            to={subUrl}
            className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--brand)] hover:border-[var(--brand)] hover:bg-[var(--brand-tint)]"
          >
            核对原卷
            <ExternalLink className="h-3 w-3" />
          </Link>
        </div>
      </div>

      <div className="rounded-[4px] border border-[var(--border-default)]/75 bg-[var(--bg-subtle)]/65 px-2.5 py-2 text-xs">
        <span className="mr-1.5 text-[11px] font-medium text-[var(--ink-muted)]">学生作答：</span>
        {sample.studentAnswerLatex ? (
          <MathText text={sample.studentAnswerLatex} />
        ) : (
          <span className="text-[var(--ink-muted)]">（未识别到文本答语，请查看原卷或过程）</span>
        )}
      </div>

      {sample.studentSteps && sample.studentSteps.length > 0 && (
        <div onClick={(e) => e.stopPropagation()} className="text-xs">
          <button
            type="button"
            aria-expanded={stepsExpanded}
            onClick={() => setStepsExpanded((v) => !v)}
            className="text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--brand)] cursor-pointer"
          >
            {stepsExpanded ? '收起' : '展开'}手写步骤（{sample.studentSteps.length} 步）
          </button>
          {stepsExpanded && (
            <ol className="mt-1 space-y-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/40 p-2 text-[11px]">
              {sample.studentSteps.map((step, idx) => (
                <li key={idx} className="flex items-start gap-1.5">
                  <span className="font-mono-data text-[10px] text-[var(--ink-muted)]">{idx + 1}.</span>
                  <div className="min-w-0 flex-1">
                    <MathText text={step} />
                  </div>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}

      {sample.stepScores && sample.stepScores.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {sample.stepScores.map((st, idx) => {
            const lost = st.score < st.maxScore;
            return (
              <span
                key={st.stepId ?? `${st.step}-${idx}`}
                className={`rounded-[3px] border px-1.5 py-0.5 font-mono-data text-[10.5px] ${
                  lost
                    ? 'border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)]/70 text-[var(--verdict-wrong)]'
                    : 'border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)]/60 text-[var(--verdict-correct)]'
                }`}
              >
                {st.step} {formatScore(st.score)}/{formatScore(st.maxScore)}
              </span>
            );
          })}
        </div>
      )}

      {sample.comment && (
        <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">
          <span className="font-medium text-[var(--ink-muted)]">评语：</span>
          <MathText text={sample.comment} />
        </p>
      )}

      {previewOpen && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="overflow-hidden rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)]"
        >
          {previewError ? (
            <div className="p-4 text-center text-[11px] text-[var(--ink-muted)]">
              原卷第 {pageNum} 页缩略图暂不可用，请点击右上角「核对原卷」查看。
            </div>
          ) : (
            <img
              src={api.submissionPageUrl(sample.submissionId, pageNum, 'preview')}
              alt={`${displayName}原卷第 ${pageNum} 页`}
              loading="lazy"
              onError={() => setPreviewError(true)}
              className="max-h-72 w-full object-contain bg-[var(--bg-stage)]/5"
            />
          )}
        </div>
      )}
    </div>
  );
}

export function QuestionLectureDrawer({
  open,
  onOpenChange,
  batchId,
  batchTitle,
  remediation,
  initialQuestionKey,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  batchId: string;
  batchTitle: string;
  remediation: BatchRemediation;
  initialQuestionKey?: string | null;
}) {
  const { ranked: sortedStats, keys, open: confirming } = remediation;

  const [activeIndex, setActiveIndex] = useState(0);
  const [anonymous, setAnonymous] = useState(false);
  const [showAnswer, setShowAnswer] = useState(false);
  const [sampleScope, setSampleScope] = useState<'wrong' | 'all'>('wrong');
  const [selectedErrorTag, setSelectedErrorTag] = useState<ErrorTag | 'all'>('all');
  const [focusedSampleIdx, setFocusedSampleIdx] = useState(0);

  // 打开抽屉或外部指定初始题号时定位到对应题
  useEffect(() => {
    if (!open || sortedStats.length === 0) return;
    if (initialQuestionKey) {
      const hitIdx = sortedStats.findIndex(
        (row) => row.key === initialQuestionKey,
      );
      setActiveIndex(hitIdx >= 0 ? hitIdx : 0);
    } else {
      setActiveIndex(0);
    }
    setShowAnswer(false);
    setSelectedErrorTag('all');
    setFocusedSampleIdx(0);
  }, [open, initialQuestionKey, sortedStats]);

  const currentStat = sortedStats[Math.min(activeIndex, Math.max(0, sortedStats.length - 1))] ?? null;
  const selected = currentStat && keys.includes(currentStat.key);

  // 切题时重置答案开关、错因筛选与焦点样本
  const selectQuestionIndex = (idx: number) => {
    if (idx < 0 || idx >= sortedStats.length) return;
    setActiveIndex(idx);
    setShowAnswer(false);
    setSelectedErrorTag('all');
    setFocusedSampleIdx(0);
  };

  // 支持键盘 ← / → 快速切题
  useEffect(() => {
    if (!open || confirming || sortedStats.length <= 1) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableShortcutTarget(e.target) || isEditableShortcutTarget(document.activeElement)) return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setActiveIndex((prev) => {
          const next = Math.max(0, prev - 1);
          if (next !== prev) {
            setShowAnswer(false);
            setSelectedErrorTag('all');
            setFocusedSampleIdx(0);
          }
          return next;
        });
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setActiveIndex((prev) => {
          const next = Math.min(sortedStats.length - 1, prev + 1);
          if (next !== prev) {
            setShowAnswer(false);
            setSelectedErrorTag('all');
            setFocusedSampleIdx(0);
          }
          return next;
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, confirming, sortedStats.length]);

  const allSamples = currentStat?.samples ?? [];
  const wrongSamples = useMemo(
    () => allSamples.filter((sp) => sp.verdict !== 'correct'),
    [allSamples],
  );

  // 若当前题全班全对，自动切到「全部学生」避免空列表困惑
  const effectiveScope: 'wrong' | 'all' =
    sampleScope === 'wrong' && wrongSamples.length === 0 ? 'all' : sampleScope;

  const availableErrorTags = useMemo(() => {
    const counts = new Map<ErrorTag, number>();
    for (const sp of allSamples) {
      if (sp.errorTag && ERROR_TAG_META[sp.errorTag]) {
        counts.set(sp.errorTag, (counts.get(sp.errorTag) ?? 0) + 1);
      }
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [allSamples]);

  const filteredSamples = useMemo(() => {
    const base = effectiveScope === 'wrong' ? wrongSamples : allSamples;
    if (selectedErrorTag === 'all') return base;
    return base.filter((sp) => sp.errorTag === selectedErrorTag);
  }, [effectiveScope, wrongSamples, allSamples, selectedErrorTag]);

  // 为每份样本分配稳定的匿名编号（按当前题样本顺序）
  const anonNameBySampleKey = useMemo(() => {
    const map = new Map<string, string>();
    allSamples.forEach((sp, idx) => {
      const k = sp.resultId ?? `${sp.submissionId}-${idx}`;
      map.set(k, anonymousStudentName(idx));
    });
    return map;
  }, [allSamples]);

  const safeFocusIdx = Math.min(focusedSampleIdx, Math.max(0, filteredSamples.length - 1));
  const sortedErrorTagStats = useMemo(() => {
    if (!currentStat?.errorTagCounts) return [];
    return (Object.entries(currentStat.errorTagCounts) as Array<[ErrorTag, number]>)
      .filter(([tag, cnt]) => Boolean(ERROR_TAG_META[tag]) && typeof cnt === 'number' && cnt > 0)
      .sort((a, b) => b[1] - a[1]);
  }, [currentStat]);

  const sortedStepStats = useMemo(
    () => [...(currentStat?.stepStats ?? [])].sort((a, b) => b.lossRate - a.lossRate),
    [currentStat],
  );

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        className="teacher-assessment"
        widthClass="max-w-5xl"
        title={`课堂讲评模式 · ${batchTitle}`}
        description={
          currentStat
            ? `按失分率从高到低排题（${activeIndex + 1} / ${sortedStats.length}），支持键盘 ← / → 快速切题`
            : '暂无可讲评题目'
        }
        headerRight={
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              aria-pressed={anonymous}
              onClick={() => setAnonymous((v) => !v)}
              className={`inline-flex h-7 items-center gap-1 rounded-[4px] border px-1.5 sm:px-2 text-[11px] sm:text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
                anonymous
                  ? 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand)]'
                  : 'border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--ink-secondary)] hover:border-[var(--border-strong)]'
              }`}
            >
              {anonymous ? <UserX className="h-3.5 w-3.5 shrink-0" /> : <UserCheck className="h-3.5 w-3.5 shrink-0" />}
              课堂匿名模式
            </button>
            <button
              type="button"
              aria-pressed={showAnswer}
              onClick={() => setShowAnswer((v) => !v)}
              className={`inline-flex h-7 items-center gap-1 rounded-[4px] border px-1.5 sm:px-2 text-[11px] sm:text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
                showAnswer
                  ? 'border-[var(--verdict-correct)] bg-[var(--verdict-correct-tint)] text-[var(--verdict-correct)]'
                  : 'border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--ink-secondary)] hover:border-[var(--border-strong)]'
              }`}
            >
              {showAnswer ? <Eye className="h-3.5 w-3.5 shrink-0" /> : <EyeOff className="h-3.5 w-3.5 shrink-0" />}
              {showAnswer ? '隐藏答案' : '显示答案'}
            </button>
            {currentStat && remediation.missed.includes(currentStat) && (
              <Button
                size="sm"
                variant="secondary"
                aria-pressed={selected}
                onClick={() => remediation.toggle(currentStat.key)}
              >
                {selected ? `已加入二练（共 ${keys.length} 题）` : '加入二练'}
              </Button>
            )}
            {keys.length > 0 && (
              <Button size="sm" variant="ghost" onClick={remediation.confirm}>
                确认二练题单（{keys.length}）
              </Button>
            )}
          </div>
        }
      >
        {!currentStat ? (
          <div className="flex flex-col items-center justify-center py-16 px-6 text-center text-xs text-[var(--ink-muted)]">
            <Presentation className="h-8 w-8 mb-2 opacity-40" />
            <p>当前批次尚无已出分的题目统计数据，请等待答卷批改完成。</p>
          </div>
        ) : (
          <div className="flex flex-col">
            {/* 顶部题号导航条（按失分率从高到低） */}
            <div className="border-b border-[var(--border-default)] bg-[var(--bg-subtle)]/70 px-4 py-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto pb-0.5">
                  {sortedStats.map((row, idx) => {
                    const key = row.key;
                    const active = idx === activeIndex;
                    return (
                      <button
                        key={key}
                        type="button"
                        aria-current={active ? 'step' : undefined}
                        onClick={() => selectQuestionIndex(idx)}
                        className={`inline-flex shrink-0 items-center gap-1 rounded-[4px] border px-2 py-1 font-mono-data text-xs font-medium transition-colors cursor-pointer ${errorRatePillClass(
                          row.errorRate,
                          active,
                        )}`}
                      >
                        <span>第 {row.questionNo} 题</span>
                        <span className={active ? 'opacity-90' : 'opacity-80'}>
                          {Math.round(row.errorRate * 100)}%
                        </span>
                      </button>
                    );
                  })}
                </div>
                {sortedStats.length > 1 && (
                  <div className="hidden shrink-0 items-center gap-1 sm:flex">
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-label="上一题"
                      disabled={activeIndex <= 0}
                      onClick={() => selectQuestionIndex(activeIndex - 1)}
                      className="h-7 px-2"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-label="下一题"
                      disabled={activeIndex >= sortedStats.length - 1}
                      onClick={() => selectQuestionIndex(activeIndex + 1)}
                      className="h-7 px-2"
                    >
                      <ChevronRight className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                )}
              </div>
            </div>

            {/* 主体双栏（桌面左右分栏，移动端自动上下排布） */}
            <div className="grid grid-cols-1 gap-4 p-4 sm:p-5 lg:grid-cols-12">
              {/* 左栏：本题原题、参考答案与全班得分统计 */}
              <div className="space-y-3 lg:col-span-5">
                <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-3.5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="font-display text-base font-bold text-[var(--ink-primary)]">
                      第 {currentStat.questionNo} 题
                    </h3>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone={currentStat.errorRate >= 0.5 ? 'wrong' : currentStat.errorRate >= 0.2 ? 'review' : 'correct'}>
                        失分率 {formatPercent(currentStat.errorRate)}
                      </Badge>
                      <span className="font-mono-data text-xs text-[var(--ink-secondary)]">
                        均分 {formatScore(currentStat.averageScore)}
                        {currentStat.maxScore != null ? ` / ${formatScore(currentStat.maxScore)}` : ''}
                      </span>
                    </div>
                  </div>

                  {/* 原题题干 + SVG 配图 */}
                  <div className="space-y-1.5">
                    <p className="text-[11px] font-semibold text-[var(--ink-secondary)]">原题题干</p>
                    <div className="rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/70 p-3 text-sm leading-relaxed text-[var(--ink-primary)] space-y-2.5">
                      <div>
                        {currentStat.stemLatex ? (
                          <MathText text={currentStat.stemLatex} />
                        ) : (
                          <span className="text-xs text-[var(--ink-muted)]">
                            本题尚未关联结构化题干，可对照右侧学生原卷页投屏讲解。
                          </span>
                        )}
                      </div>
                      {currentStat.figureSvg && (
                        <div className="block">
                          <SvgFigure svg={currentStat.figureSvg} className="w-full" />
                        </div>
                      )}
                    </div>
                  </div>

                  {/* 参考答案（课堂投屏默认折叠隐藏，一键亮出） */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-[11px] font-semibold text-[var(--ink-secondary)]">参考答案</p>
                      <button
                        type="button"
                        onClick={() => setShowAnswer((v) => !v)}
                        className="text-[11px] font-medium text-[var(--brand)] hover:underline cursor-pointer"
                      >
                        {showAnswer ? '收起答案' : '亮出参考答案'}
                      </button>
                    </div>
                    {showAnswer ? (
                      <div className="rounded-[4px] border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)]/45 p-3 text-sm leading-relaxed text-[var(--ink-primary)]">
                        {currentStat.referenceAnswerLatex ? (
                          <MathText text={currentStat.referenceAnswerLatex} />
                        ) : (
                          <span className="text-xs text-[var(--ink-muted)]">本题暂未录入参考答案。</span>
                        )}
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setShowAnswer(true)}
                        className="flex w-full items-center justify-center gap-1.5 rounded-[4px] border border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)]/50 px-3 py-3 text-xs text-[var(--ink-muted)] hover:border-[var(--brand)] hover:text-[var(--brand)] cursor-pointer"
                      >
                        <Eye className="h-3.5 w-3.5" />
                        课堂思考中（点击显示参考答案）
                      </button>
                    )}
                  </div>
                </div>

                {/* 全班得分率 & 错因分布 */}
                <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-3.5 space-y-3 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-[var(--ink-primary)]">全班作答概况</span>
                    <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
                      失分 {currentStat.wrongCount ?? wrongSamples.length} / {currentStat.count} 人
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-[3px] bg-[var(--bg-subtle)]">
                    <div
                      className="h-full rounded-[3px] bg-[var(--verdict-wrong)] transition-all duration-300"
                      style={{ width: `${Math.min(100, Math.round(currentStat.errorRate * 100))}%` }}
                    />
                  </div>
                  {sortedErrorTagStats.length > 0 && (
                    <div className="space-y-1.5">
                      <p className="text-[11px] font-medium text-[var(--ink-secondary)]">错因分布</p>
                      <div className="flex flex-wrap gap-1.5">
                        {sortedErrorTagStats.map(([tag, cnt]) => {
                          const tm = ERROR_TAG_META[tag];
                          return (
                            <Badge key={tag} tone={tm.tone}>
                              {tm.label} ×{cnt}
                            </Badge>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  {sortedStepStats.length > 0 && (
                    <div className="space-y-1.5 border-t border-[var(--border-default)]/70 pt-2.5">
                      <p className="text-[11px] font-medium text-[var(--ink-secondary)]">高频失分采分点</p>
                      <ul className="space-y-1.5">
                        {sortedStepStats.map((st, idx) => (
                          <li key={idx} className="flex items-center justify-between gap-2 text-[11px]">
                            <div className="min-w-0 flex-1 text-[var(--ink-primary)]">
                              <MathText text={st.step} />
                            </div>
                            <span className="shrink-0 font-mono-data text-[var(--verdict-wrong)]">
                              失分 {formatPercent(st.lossRate)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              </div>

              {/* 右栏：全班典型错答翻阅 */}
              <div className="space-y-3 lg:col-span-7">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/60 px-3 py-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      aria-pressed={effectiveScope === 'wrong'}
                      disabled={wrongSamples.length === 0}
                      onClick={() => {
                        setSampleScope('wrong');
                        setFocusedSampleIdx(0);
                      }}
                      className={`rounded-[4px] border px-2 py-1 text-xs font-medium transition-colors cursor-pointer disabled:opacity-40 ${
                        effectiveScope === 'wrong'
                          ? 'border-[var(--brand)] bg-[var(--brand)] text-white'
                          : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)]'
                      }`}
                    >
                      仅看失分学生（{wrongSamples.length}）
                    </button>
                    <button
                      type="button"
                      aria-pressed={effectiveScope === 'all'}
                      onClick={() => {
                        setSampleScope('all');
                        setFocusedSampleIdx(0);
                      }}
                      className={`rounded-[4px] border px-2 py-1 text-xs font-medium transition-colors cursor-pointer ${
                        effectiveScope === 'all'
                          ? 'border-[var(--brand)] bg-[var(--brand)] text-white'
                          : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)]'
                      }`}
                    >
                      全部学生（{allSamples.length}）
                    </button>
                  </div>

                  {filteredSamples.length > 1 && (
                    <div className="flex items-center gap-1">
                      <Button
                        size="sm"
                        variant="secondary"
                        aria-label="上一份学生作答"
                        disabled={safeFocusIdx <= 0}
                        onClick={() => setFocusedSampleIdx((i) => Math.max(0, i - 1))}
                        className="h-6 px-1.5"
                      >
                        <ChevronLeft className="h-3.5 w-3.5" />
                      </Button>
                      <span className="font-mono-data text-[11px] text-[var(--ink-secondary)] px-1">
                        {safeFocusIdx + 1} / {filteredSamples.length}
                      </span>
                      <Button
                        size="sm"
                        variant="secondary"
                        aria-label="下一份学生作答"
                        disabled={safeFocusIdx >= filteredSamples.length - 1}
                        onClick={() =>
                          setFocusedSampleIdx((i) => Math.min(filteredSamples.length - 1, i + 1))
                        }
                        className="h-6 px-1.5"
                      >
                        <ChevronRight className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  )}
                </div>

                {availableErrorTags.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-[var(--ink-muted)]">按错因筛选：</span>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedErrorTag('all');
                        setFocusedSampleIdx(0);
                      }}
                      className={`rounded-[3px] border px-2 py-0.5 text-[11px] cursor-pointer ${
                        selectedErrorTag === 'all'
                          ? 'border-[var(--brand)] bg-[var(--brand-tint)] font-medium text-[var(--brand)]'
                          : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)]'
                      }`}
                    >
                      全部
                    </button>
                    {availableErrorTags.map(([tag, cnt]) => (
                      <button
                        key={tag}
                        type="button"
                        onClick={() => {
                          setSelectedErrorTag(tag);
                          setFocusedSampleIdx(0);
                        }}
                        className={`rounded-[3px] border px-2 py-0.5 text-[11px] cursor-pointer ${
                          selectedErrorTag === tag
                            ? 'border-[var(--brand)] bg-[var(--brand-tint)] font-medium text-[var(--brand)]'
                            : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)]'
                        }`}
                      >
                        {ERROR_TAG_META[tag].label}（{cnt}）
                      </button>
                    ))}
                  </div>
                )}

                {filteredSamples.length === 0 ? (
                  <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] py-12 text-center text-xs text-[var(--ink-muted)]">
                    当前筛选条件下暂无学生作答样本。
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {/* 横向学生快切胶囊条 */}
                    {filteredSamples.length > 1 && (
                      <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
                        {filteredSamples.map((sp, idx) => {
                          const key = sp.resultId ?? `${sp.submissionId}-${idx}`;
                          const name = anonymous ? (anonNameBySampleKey.get(key) ?? anonymousStudentName(idx)) : sp.label;
                          const isCurrent = idx === safeFocusIdx;
                          return (
                            <button
                              key={key}
                              type="button"
                              onClick={() => setFocusedSampleIdx(idx)}
                              className={`shrink-0 rounded-[4px] border px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                                isCurrent
                                  ? 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand)]'
                                  : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--border-strong)]'
                              }`}
                            >
                              {name} · {formatScore(sp.score)}/{formatScore(sp.maxScore)}
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {/* 学生作答卡片列表（焦点项置顶高亮，支持逐一翻阅） */}
                    {filteredSamples.map((sp, idx) => {
                      const key = sp.resultId ?? `${sp.submissionId}-${idx}`;
                      const name = anonymous ? (anonNameBySampleKey.get(key) ?? anonymousStudentName(idx)) : sp.label;
                      return (
                        <StudentSampleCard
                          key={key}
                          batchId={batchId}
                          sample={sp}
                          displayName={name}
                          active={idx === safeFocusIdx}
                          onSelect={() => setFocusedSampleIdx(idx)}
                        />
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}
