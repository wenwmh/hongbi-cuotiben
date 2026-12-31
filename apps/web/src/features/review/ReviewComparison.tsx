import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { PartResult, QuestionResult, StepScoreItem } from '@hongbi/schema';
import { MathText } from '@/components/MathText';
import { retryIncompleteRechecks } from '@/lib/reviewStateApi';
import { masteryLabels, technicalReason, type Point } from './decision';

type Mark = { key: string; label: string; value: string; note: string };

function marks(steps: StepScoreItem[] = [], parts: PartResult[] = []) {
  const stepMarks = (items: StepScoreItem[], prefix = ''): Mark[] =>
    items.map((s) => ({
      key: prefix + (s.stepId || s.step),
      label: prefix + s.step,
      value: s.score + '/' + s.maxScore,
      note: s.note,
    }));
  return [
    ...stepMarks(steps),
    ...parts.flatMap((p) => [
      {
        key: p.partId || p.partNo,
        label: p.partNo,
        value: p.maxScore ? (p.score ?? '待定') + '/' + p.maxScore : masteryLabels[p.verdict],
        note: [p.studentAnswerLatex, p.comment].filter(Boolean).join(' · '),
      },
      ...stepMarks(p.stepScores ?? [], p.partNo + ' · '),
    ]),
  ];
}

function DualPassMarksTable({ item }: { item: QuestionResult }) {
  const primary = marks(item.stepScores, item.partResults);
  const blind = marks(item.recheck?.stepScores, item.recheckPartResults ?? []);
  const rows = [...primary, ...blind.filter((b) => !primary.some((p) => p.key === b.key))];
  if (!rows.length) return null;
  return (
    <table className="review-marks-table mt-2.5 w-full text-left text-xs">
      <thead>
        <tr>
          <th className="w-[42%]">采分点</th>
          <th className="w-[29%]">初审</th>
          <th className="w-[29%]">独立复核</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, i) => (
          <tr key={i} className="border-t border-[var(--border-default)] align-top">
            <th className="py-2 pr-2 font-medium text-[var(--ink-primary)]">
              <MathText text={row.label} />
            </th>
            {[primary, blind].map((side, index) => {
              const mark = side.find((s) => s.key === row.key);
              return (
                <td key={index} className="break-words py-2 pr-1.5">
                  <span className="block font-mono font-semibold text-[var(--ink-primary)]">{mark?.value ?? '—'}</span>
                  {mark?.note && (
                    <span className="mt-0.5 block text-[var(--ink-secondary)]">
                      <MathText text={mark.note} />
                    </span>
                  )}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function IntentSummaryBlock({ text }: { text?: string }) {
  const raw = text?.trim();
  if (!raw) return null;
  const isStepTranscript = raw.startsWith('学生的解题过程：');
  const stripped = raw.replace(/^学生的解题过程：\s*/, '');
  const lines = stripped
    .split(/\n+|(?<=[。；;])\s*(?=\(\d|\d+[.、]|又\s*∵|∵|∴)/)
    .map((s) => s.replace(/^[；;\s]+|[；;\s]+$/g, '').trim())
    .filter(Boolean);
  const showAsNumberedSteps = isStepTranscript || (lines.length >= 3 && !/^学生/.test(stripped));
  if (!showAsNumberedSteps) {
    if (stripped.length <= 180) {
      return (
        <div className="review-intent-inline">
          <span className="review-field-label">解题思路</span>
          <div className="text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">
            <MathText text={stripped} />
          </div>
        </div>
      );
    }
    return (
      <details className="review-fold">
        <summary>
          <span>解题思路概括</span>
          <small>展开</small>
        </summary>
        <div className="mt-2 text-xs leading-relaxed text-[var(--ink-secondary)]">
          <MathText text={stripped} />
        </div>
      </details>
    );
  }
  return (
    <details className="review-fold">
      <summary>
        <span>学生手写过程摘录（共 {lines.length} 步）</span>
        <small>展开</small>
      </summary>
      <ol className="mt-2 space-y-1 pl-4 text-xs leading-relaxed text-[var(--ink-secondary)] list-decimal">
        {lines.map((line, idx) => (
          <li key={idx}>
            <MathText text={line} />
          </li>
        ))}
      </ol>
    </details>
  );
}

export function RetryRecheck({ item, disabled }: { item: QuestionResult; disabled: boolean }) {
  const client = useQueryClient();
  const retry = useMutation({
    mutationFn: retryIncompleteRechecks,
    onSettled: (_, __, id) =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['submission', id] }),
        client.invalidateQueries({ queryKey: ['batch'] }),
      ]),
  });
  const retryable =
    item.recheckStatus === 'failed' ||
    ['budget_exceeded', 'provider_unavailable', 'timeout', 'rate_limited'].includes(item.recheckReason ?? '');
  if (!retryable || item.teacherOverridden || item.status !== 'needs_review') return null;
  return (
    <div className="review-retry-bar my-1">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <small className="text-xs text-[var(--ink-secondary)]">补跑本卷未完成的独立复核</small>
        <button
          type="button"
          disabled={disabled || retry.isPending}
          className="desk-primary"
          onClick={() => retry.mutate(item.submissionId)}
        >
          {retry.isPending ? '正在提交…' : '一键补复核'}
        </button>
      </div>
      {retry.isError && <p role="alert" className="mt-1 text-xs text-[var(--verdict-wrong)]">{retry.error.message}</p>}
      {retry.data && (
        <p role="status" className="mt-1 text-xs text-[var(--ink-secondary)]">
          {retry.data.queued ? '已提交 ' + retry.data.queued + ' 题' : '暂无可补复核的题目'}
        </p>
      )}
    </div>
  );
}

const PASSIVE_RECHECK_CODES = new Set(['recheck_mode_off', 'not_requested']);

export function ReviewComparison({
  item,
  basis,
  showStepBasis = false,
  hideCompositeParts = false,
}: {
  item: QuestionResult;
  basis?: readonly Point[];
  showStepBasis?: boolean;
  hideCompositeParts?: boolean;
}) {
  const blind = item.recheck;
  const hasBlind = Boolean(blind);
  const rawCode = item.recheckReason ?? (!blind ? item.recheckStatus : undefined);
  const explanation = rawCode && !PASSIVE_RECHECK_CODES.has(rawCode) ? technicalReason(rawCode) : '';
  const reading = item.primaryReading || item.studentAnswerLatex;
  const parts = hideCompositeParts ? [] : (item.partResults ?? []);
  const mastery = item.maxScore === 0;

  return (
    <div className="review-evidence-stack">
      {explanation && <p className="review-reason">{explanation}</p>}

      {hasBlind ? (
        <>
          <div className="review-compare">
            {[
              { title: 'AI 初审', grade: item, text: reading },
              { title: '独立复核', grade: blind, text: item.recheckReading },
            ].map(({ title, grade, text }) => (
              <div key={title} className="review-compare-col">
                <span className="review-field-label">{title}</span>
                <b className="review-compare-score">
                  {mastery
                    ? masteryLabels[grade?.verdict ?? 'review']
                    : grade?.score == null
                      ? '待定'
                      : grade.score + ' 分'}
                </b>
                <span className="review-field-label">识别到的学生作答</span>
                <div className="review-field-value">
                  <MathText text={text} emptyFallback="未确认读数" />
                </div>
                {grade?.comment && (
                  <>
                    <span className="review-field-label">判分依据</span>
                    <div className="review-field-value">
                      <MathText text={grade.comment} />
                    </div>
                  </>
                )}
              </div>
            ))}
          </div>
          {Boolean(blind?.issues?.length) && (
            <ul className="review-issues-list">
              {blind?.issues.map((issue, i) => (
                <li key={i}>
                  <MathText text={issue} />
                </li>
              ))}
            </ul>
          )}
          <DualPassMarksTable item={item} />
        </>
      ) : (
        <div className="review-single-evidence">
          <div className="review-single-head">
            <span className="review-field-label">AI 初审参考</span>
            <span className="font-mono text-xs text-[var(--ink-secondary)]">
              {mastery
                ? masteryLabels[item.verdict]
                : item.score == null
                  ? '待人工赋分'
                  : `暂拟 ${item.score} / ${item.maxScore} 分`}
            </span>
          </div>
          <div className="review-field-value">
            <MathText text={reading} emptyFallback="未识别到明确作答" />
          </div>
          {item.comment?.trim() && (
            <div className="mt-1.5 text-xs leading-relaxed text-[var(--ink-secondary)]">
              <MathText text={item.comment} />
            </div>
          )}
          {parts.length > 0 && (
            <div className="mt-2 space-y-1 border-t border-[var(--border-default)] pt-2">
              {parts.map((p) => (
                <div key={p.partId || p.partNo} className="text-xs leading-relaxed text-[var(--ink-secondary)]">
                  <span className="mr-1.5 font-mono font-semibold text-[var(--ink-primary)]">{p.partNo}</span>
                  <span className="mr-1.5 font-mono text-[var(--ink-muted)]">
                    {p.maxScore ? `${p.score ?? '—'}/${p.maxScore}` : masteryLabels[p.verdict]}
                  </span>
                  {p.comment?.trim() && <MathText text={p.comment} />}
                </div>
              ))}
            </div>
          )}
          {showStepBasis && !mastery && !(item.partResults?.length) && (
            basis && basis.length > 0 ? (
              <div className="mt-2 space-y-1 border-t border-[var(--border-default)] pt-2">
                {basis.map((point, index) => (
                  <div key={index} className="review-point">
                    <MathText text={point.label} />
                    <i />
                    <span>{point.score ?? '—'} / {point.max} 分</span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="mt-2 border-t border-[var(--border-default)] pt-2 text-xs text-[var(--ink-muted)]">
                暂无分步依据 · 整题 {item.maxScore} 分
              </p>
            )
          )}
        </div>
      )}

      <IntentSummaryBlock text={item.intentSummary} />
    </div>
  );
}
