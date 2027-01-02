import { ChevronLeft, ChevronRight, Layers } from 'lucide-react';
import { canonicalQuestionSlotNo } from '@hongbi/schema';
import type { BatchQuestionStat, BatchQuestionStatSample } from '@/lib/api';
import { formatQuestionHeading, formatScore } from '@/lib/format';
import { cn } from '@/components/ui/primitives';

export type SameQuestionScope = 'all' | 'issues';

export interface SameQuestionEntry {
  submissionId: string;
  resultId: string;
  label: string;
  score: number | null;
  maxScore: number;
  verdict: string;
  status: string;
  studentAnswerLatex?: string | null;
  confirmed?: boolean;
  page: number | null;
}

export function isSameQuestionIssue(entry: Pick<SameQuestionEntry, 'status' | 'verdict'>): boolean {
  return (
    entry.status === 'needs_review' ||
    entry.status === 'regrading' ||
    entry.verdict === 'review' ||
    entry.verdict === 'wrong' ||
    entry.verdict === 'partial' ||
    entry.verdict === 'blank'
  );
}

function resolveSamplePage(sample: BatchQuestionStatSample & { page?: number | null }): number | null {
  const regionPage = sample.answerRegions?.find((r) => Number.isInteger(r.page) && r.page >= 1)?.page;
  if (regionPage) return regionPage;
  if (typeof sample.page === 'number' && Number.isInteger(sample.page) && sample.page >= 1) {
    return sample.page;
  }
  return null;
}

export function buildSameQuestionEntries(
  stats: readonly BatchQuestionStat[] | undefined,
  currentQuestion: {
    questionNo: string;
    paperQuestionId?: string | null;
  } | null | undefined,
  siblingSubmissions: ReadonlyArray<{ id: string; label: string }>,
): SameQuestionEntry[] {
  if (!stats?.length || !currentQuestion) return [];
  const normNo = canonicalQuestionSlotNo(currentQuestion.questionNo);
  const byPaperQuestion = currentQuestion.paperQuestionId
    ? stats.filter((s) => s.paperQuestionId && s.paperQuestionId === currentQuestion.paperQuestionId)
    : [];
  const byNormalizedNo = stats.filter((s) => canonicalQuestionSlotNo(s.questionNo) === normNo);
  // 优先精确匹配 paperQuestionId，同时合入同批次同题号的历史/未绑定桶（如中途关联试卷前的答卷，不混入其他已绑定题目）
  const matchedStats = byPaperQuestion.length > 0
    ? [...byPaperQuestion, ...byNormalizedNo.filter((s) => !s.paperQuestionId && !byPaperQuestion.includes(s))]
    : byNormalizedNo;

  if (!matchedStats.length) return [];

  const orderIndexBySubId = new Map<string, number>();
  siblingSubmissions.forEach((s, idx) => orderIndexBySubId.set(s.id, idx));

  const seenSubs = new Set<string>();
  const entries: Array<SameQuestionEntry & { _order: number }> = [];
  for (const stat of matchedStats) {
    for (const sample of stat.samples ?? []) {
      const ext = sample as BatchQuestionStatSample & { page?: number | null; studentAnswerLatex?: string | null };
      if (!ext.resultId || !ext.submissionId || seenSubs.has(ext.submissionId)) continue;
      seenSubs.add(ext.submissionId);
      entries.push({
        submissionId: ext.submissionId,
        resultId: ext.resultId,
        label: ext.label,
        score: ext.score,
        maxScore: ext.maxScore,
        verdict: ext.verdict,
        status: ext.status ?? 'ok',
        studentAnswerLatex: ext.studentAnswerLatex ?? null,
        confirmed: ext.teacherOverridden && (!ext.status || ext.status === 'ok') && ext.verdict !== 'review',
        page: resolveSamplePage(ext),
        _order: orderIndexBySubId.get(ext.submissionId) ?? Number.MAX_SAFE_INTEGER,
      });
    }
  }

  entries.sort((a, b) => a._order - b._order || a.label.localeCompare(b.label, 'zh-CN'));
  return entries.map(({ _order: _unused, ...rest }) => rest);
}

export function findSameQuestionNeighbors(
  entries: readonly SameQuestionEntry[],
  currentSubmissionId: string,
  scope: SameQuestionScope,
): {
  activeList: SameQuestionEntry[];
  currentIndex: number;
  prev: SameQuestionEntry | null;
  next: SameQuestionEntry | null;
  issueCount: number;
} {
  const issueCount = entries.filter(isSameQuestionIssue).length;
  const activeList = scope === 'issues' ? entries.filter(isSameQuestionIssue) : [...entries];
  const currentInActive = activeList.findIndex((e) => e.submissionId === currentSubmissionId);

  if (currentInActive >= 0) {
    return {
      activeList,
      currentIndex: currentInActive,
      prev: currentInActive > 0 ? activeList[currentInActive - 1] : null,
      next: currentInActive < activeList.length - 1 ? activeList[currentInActive + 1] : null,
      issueCount,
    };
  }

  // 当前学生已被改判为满分/无异议，但仍处于“仅存疑/失分”筛选时：按整批顺序找到其前后最近的存疑/失分学生
  const fullIdx = entries.findIndex((e) => e.submissionId === currentSubmissionId);
  if (fullIdx < 0) {
    return {
      activeList,
      currentIndex: -1,
      prev: null,
      next: activeList[0] ?? null,
      issueCount,
    };
  }
  let prev: SameQuestionEntry | null = null;
  for (let i = fullIdx - 1; i >= 0; i--) {
    if (scope === 'all' || isSameQuestionIssue(entries[i])) {
      prev = entries[i];
      break;
    }
  }
  let next: SameQuestionEntry | null = null;
  for (let i = fullIdx + 1; i < entries.length; i++) {
    if (scope === 'all' || isSameQuestionIssue(entries[i])) {
      next = entries[i];
      break;
    }
  }
  return {
    activeList,
    currentIndex: -1,
    prev,
    next,
    issueCount,
  };
}

export function SameQuestionNav({
  questionNo,
  entries,
  currentSubmissionId,
  scope,
  onScopeChange,
  onJump,
  onStartSpeedGrading,
  disabled = false,
}: {
  questionNo: string;
  entries: readonly SameQuestionEntry[];
  currentSubmissionId: string;
  scope: SameQuestionScope;
  onScopeChange: (scope: SameQuestionScope) => void;
  onStartSpeedGrading?: () => void;
  onJump: (entry: SameQuestionEntry) => void;
  disabled?: boolean;
}) {
  if (entries.length <= 1) return null;

  const { activeList, currentIndex, prev, next, issueCount } = findSameQuestionNeighbors(
    entries,
    currentSubmissionId,
    scope,
  );

  const heading = formatQuestionHeading(questionNo);

  return (
    <div
      data-slot="same-question-nav"
      aria-label="同题跨卷连续复核"
      title={`同题连阅 · ${heading}`}
      className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/75 px-2.5 py-1 text-xs"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <Layers className="h-3.5 w-3.5 shrink-0 text-[var(--brand)]" aria-hidden="true" />
        <span className="truncate font-medium text-[var(--ink-primary)]">
          同题连阅 · {heading}
        </span>
        <span className="font-mono-data shrink-0 text-[10.5px] tabular-nums text-[var(--ink-muted)]">
          {currentIndex >= 0
            ? `${currentIndex + 1}/${activeList.length} 位`
            : scope === 'issues'
              ? `余 ${activeList.length} 位存疑/失分`
              : `${entries.length} 位`}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {onStartSpeedGrading && entries.some((entry) => entry.submissionId === currentSubmissionId) && (
          <button
            type="button"
            disabled={disabled}
            className="cursor-pointer rounded-[4px] border border-[var(--border-strong)] bg-white px-2 py-1 font-medium text-[var(--brand)] transition-colors duration-150 hover:bg-[var(--bg-subtle)] max-sm:min-h-10"
            onClick={onStartSpeedGrading}
          >
            同题快判
          </button>
        )}
        <div
          role="group"
          aria-label="同题跨卷范围"
          className="inline-flex items-center rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-0.5"
        >
          <button
            type="button"
            aria-pressed={scope === 'all'}
            onClick={() => onScopeChange('all')}
            className={cn(
              'inline-flex items-center justify-center rounded-[2px] px-1.5 py-0.5 max-sm:min-h-[40px] max-sm:px-2.5 text-[10.5px] font-medium transition-colors cursor-pointer',
              scope === 'all'
                ? 'bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
            )}
          >
            全部 {entries.length}
          </button>
          <button
            type="button"
            aria-pressed={scope === 'issues'}
            onClick={() => onScopeChange('issues')}
            className={cn(
              'inline-flex items-center justify-center rounded-[2px] px-1.5 py-0.5 max-sm:min-h-[40px] max-sm:px-2.5 text-[10.5px] font-medium transition-colors cursor-pointer',
              scope === 'issues'
                ? 'bg-[var(--verdict-wrong-tint)] text-[var(--verdict-wrong)]'
                : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
            )}
          >
            存疑/失分 {issueCount}
          </button>
        </div>

        <div className="inline-flex items-center rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-surface)]">
          <button
            type="button"
            disabled={disabled || !prev}
            onClick={() => prev && onJump(prev)}
            aria-label="上一位学生同题"
            title={
              prev
                ? `上一位同题：${prev.label}（${formatScore(prev.score)}/${formatScore(prev.maxScore)} 分） [Alt+←]`
                : '已是当前范围第一位学生 [Alt+←]'
            }
            className="inline-flex h-6 max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:justify-center items-center gap-0.5 px-1.5 text-[11px] font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] disabled:opacity-35 cursor-pointer"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">上一位</span>
          </button>
          <span aria-hidden="true" className="h-3.5 w-px bg-[var(--border-default)]" />
          <button
            type="button"
            disabled={disabled || !next}
            onClick={() => next && onJump(next)}
            aria-label="下一位学生同题"
            title={
              next
                ? `下一位同题：${next.label}（${formatScore(next.score)}/${formatScore(next.maxScore)} 分） [Alt+→]`
                : '已是当前范围最后一位学生 [Alt+→]'
            }
            className="inline-flex h-6 max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:justify-center items-center gap-0.5 px-1.5 text-[11px] font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] disabled:opacity-35 cursor-pointer"
          >
            <span className="hidden sm:inline">下一位</span>
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}
