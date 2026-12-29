import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { type EnrichedStudentAssignmentFeedbackResult } from '@/lib/studentApi';
import { api } from '@/lib/api';
import { formatScore, getVerdictMeta } from '@/lib/format';
import { cn } from '@/components/ui/primitives';
import { CollapseMotion } from '@/components/ui/motion';
import { MathText } from '@/components/MathText';
import { AnswerSlicePreview, CompositeQuestionView } from '@/components/CompositeQuestionView';
import { masteryLabel, needsCorrection, type FeedbackResult } from './feedback';
import { QuestionScore } from './QuestionScore';

export function FeedbackQuestionProofRow({
  item,
  showAnswers,
}: {
  item: FeedbackResult;
  showAnswers: boolean;
}) {
  const [answerOpen, setAnswerOpen] = useState(false);
  const answerTriggerRef = useRef<HTMLButtonElement>(null);
  const enrichedItem = item as EnrichedStudentAssignmentFeedbackResult;
  const isWrongOrPartial = needsCorrection(item);
  const hasReferenceContent =
    showAnswers &&
    (Boolean(item.answerLatex.trim()) ||
      Boolean(item.analysisLatex.trim()) ||
      item.rubric.length > 0 ||
      Boolean(enrichedItem.parts?.some((p) => p.answerLatex.trim() || p.analysisLatex.trim())));
  const resolvedSliceUrl =
    enrichedItem.answerSliceUrl ??
    (enrichedItem.answerSliceKey || (enrichedItem.answerRegions && enrichedItem.answerRegions.length > 0)
      ? api.resultSliceUrl(item.id, {
          cacheBust:
            enrichedItem.answerSliceKey ||
            (enrichedItem as { updatedAt?: string }).updatedAt,
        })
      : null);

  return (
    <div className="print-item py-5 first:pt-4 last:pb-1">
      <QuestionScore item={item} />

      {/* 原题题干、矢量配图、智能选项与复合小问（16px 舒适阅读正文） */}
      {(item.stemLatex || item.figureSvg || item.figureImageUrl || (enrichedItem.parts && enrichedItem.parts.length > 0)) && (
        <div className="mt-2.5">
          <CompositeQuestionView
            questionId={(item as { questionId?: string | null }).questionId ?? null}
            stemLatex={item.stemLatex}
            stemClassName="max-w-full overflow-x-auto font-editorial-serif text-[16px] leading-[1.8] text-[var(--ink-primary)]"
            contentClassName="font-editorial-serif text-[16px] leading-[1.8] text-[var(--ink-primary)]"
            figureSvg={item.figureSvg}
            figureImageUrl={item.figureImageUrl}
            figureKind={enrichedItem.figureKind}
            figureClassName="w-full rounded-none border-0 bg-transparent p-0"
            structuredOptions={enrichedItem.structuredOptions}
            optionsJson={item.optionsJson}
            optionLayout={enrichedItem.optionLayout}
            parts={enrichedItem.parts}
            showPartAnswers={showAnswers && answerOpen}
            hideZeroPartScores
          />
        </div>
      )}

      {/* 复合大题分小问得分明细 */}
      {enrichedItem.partResults && enrichedItem.partResults.length > 0 && (
        <ul
          data-slot="student-part-results"
          className="mt-3 divide-y divide-[var(--border-default)]/70 border-t border-dashed border-[var(--border-default)] pt-2 text-xs"
        >
          {enrichedItem.partResults.map((pr, idx) => {
            const pm = getVerdictMeta(pr.verdict);
            return (
              <li
                key={pr.partId ?? `${pr.partNo}-${idx}`}
                className="flex flex-wrap items-baseline justify-between gap-2 py-1.5"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span className="font-mono-data font-semibold text-[var(--brand-ink)]">
                      {pr.partNo}
                    </span>
                    <span
                      className={cn(
                        'text-[12px] font-medium',
                        pm.tone === 'correct'
                          ? 'text-[var(--verdict-correct)]'
                          : pm.tone === 'wrong'
                            ? 'text-[var(--verdict-wrong)]'
                            : 'text-[var(--verdict-review)]',
                      )}
                    >
                      {pm.symbol} {pr.maxScore === 0 ? masteryLabel(pr.verdict) : pm.label}
                    </span>
                  </div>
                  {showAnswers && pr.comment && (
                    <div className="text-[12px] text-[var(--ink-secondary)]">
                      <MathText className="font-editorial-serif" text={pr.comment} />
                    </div>
                  )}
                </div>
                {pr.maxScore > 0 && (
                  <span className="shrink-0 font-mono-data tabular-nums font-semibold text-[var(--ink-primary)]">
                    {formatScore(pr.score)} / {formatScore(pr.maxScore)}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {/* 我的作答（左竖线排印 + 原卷手写/辅助线切片） */}
      {(item.studentAnswerLatex || resolvedSliceUrl) && (
        <div
          className={cn(
            'mt-3 space-y-2.5 border-l-2 pl-3.5',
            isWrongOrPartial
              ? 'border-[var(--verdict-wrong-border)]'
              : 'border-[var(--border-strong)]',
          )}
        >
          {item.studentAnswerLatex && (
            <div>
              <p className="text-[12px] tracking-[0.1em] text-[var(--ink-muted)]">我的作答</p>
              <div className="mt-0.5 max-w-full overflow-x-auto font-editorial-serif text-[15px] leading-[1.85] text-[var(--ink-primary)]">
                <MathText text={item.studentAnswerLatex} />
              </div>
            </div>
          )}
          {resolvedSliceUrl && (
            <AnswerSlicePreview
              src={resolvedSliceUrl}
              label="原卷作答与辅助线切片"
              compact
            />
          )}
        </div>
      )}

      {/* 批改评语（错题浅朱砂点破，满分安静行文） */}
      {showAnswers && item.comment &&
        (isWrongOrPartial ? (
          <div className="mt-2.5 max-w-full overflow-x-auto rounded-[3px] bg-[var(--verdict-wrong-tint)] px-3.5 py-2 text-[14px] leading-[1.75] text-[var(--ink-primary)]">
            <span className="mr-2 font-medium text-[var(--verdict-wrong)]">批改评语</span>
            <MathText className="font-editorial-serif" text={item.comment} />
          </div>
        ) : (
          <div className="mt-2 max-w-full overflow-x-auto text-xs leading-relaxed text-[var(--ink-secondary)]">
            <span className="mr-1.5 font-medium text-[var(--verdict-correct)]">批改评语：</span>
            <MathText className="font-editorial-serif" text={item.comment} />
          </div>
        ))}

      {/* 步骤采分明细 */}
      {showAnswers && item.stepScores.length > 0 && (
        <ul className="mt-3 space-y-1 border-t border-dashed border-[var(--border-default)] pt-2.5 text-xs">
          {item.stepScores.map((st, idx) => {
            const lostPoints = st.score < st.maxScore;
            return (
              <li
                key={st.stepId ?? `${st.step}-${idx}`}
                className="flex items-baseline justify-between gap-3"
              >
                <div className="min-w-0 max-w-full flex-1 overflow-x-auto text-[var(--ink-secondary)]">
                  <MathText className="font-editorial-serif" text={st.step} />
                  {st.note && (
                    <span
                      className={cn(
                        'ml-1.5 text-[12px]',
                        lostPoints ? 'text-[var(--verdict-wrong)]' : 'text-[var(--ink-muted)]',
                      )}
                    >
                      （<MathText className="font-editorial-serif" text={st.note} />）
                    </span>
                  )}
                </div>
                {item.maxScore > 0 && (
                  <span
                    className={cn(
                      'font-mono-data tabular-nums shrink-0',
                      lostPoints
                        ? 'font-semibold text-[var(--verdict-wrong)]'
                        : 'text-[var(--ink-secondary)]',
                    )}
                  >
                    {st.score > 0 ? `+${formatScore(st.score)}` : '0'} / {formatScore(st.maxScore)}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {/* 底行：参考答案折叠（严格受 showAnswers 控制） + 单题错题联动入口 */}
      {(hasReferenceContent || isWrongOrPartial) && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 pt-1">
          {hasReferenceContent ? (
            <button
              ref={answerTriggerRef}
              type="button"
              aria-expanded={answerOpen}
              onClick={() => setAnswerOpen((v) => !v)}
              className="inline-flex min-h-[44px] sm:min-h-[34px] items-center gap-1 py-1.5 text-xs font-medium text-[var(--brand-ink)] hover:underline cursor-pointer"
            >
              {answerOpen ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
              {answerOpen ? '收起参考答案与解析' : '查看参考答案与解析'}
            </button>
          ) : (
            <span />
          )}

          {isWrongOrPartial && (
            <Link
              to={`/student/mistakes?questionResultId=${encodeURIComponent(item.id)}`}
              className="no-print inline-flex min-h-[44px] sm:min-h-[34px] items-center gap-1 py-1.5 text-xs font-medium text-[var(--verdict-wrong)] transition-colors hover:text-[var(--brand-ink)] hover:underline"
            >
              <span>去错题本订正</span>
              <span aria-hidden="true">→</span>
            </Link>
          )}
        </div>
      )}

      <CollapseMotion open={hasReferenceContent && answerOpen} triggerRef={answerTriggerRef}>
        <div className="mt-2.5 space-y-2 border-l-2 border-[var(--verdict-correct-border)] pl-3.5 text-[14.5px] leading-[1.85]">
          {item.answerLatex && (
            <div>
              <p className="text-[12px] font-medium tracking-[0.08em] text-[var(--verdict-correct)]">
                参考答案
              </p>
              <div className="mt-0.5 max-w-full overflow-x-auto font-editorial-serif text-[var(--ink-primary)]">
                <MathText text={item.answerLatex} />
              </div>
            </div>
          )}
          {item.analysisLatex && (
            <div>
              <p className="text-[12px] font-medium tracking-[0.08em] text-[var(--verdict-correct)]">
                详细解析
              </p>
              <div className="mt-0.5 max-w-full overflow-x-auto font-editorial-serif text-[var(--ink-primary)]">
                <MathText text={item.analysisLatex} />
              </div>
            </div>
          )}
          {item.rubric.length > 0 && (
            <div>
              <p className="text-[12px] font-medium tracking-[0.08em] text-[var(--verdict-correct)]">
                评分要点
              </p>
              <ul className="mt-1 space-y-1 text-xs text-[var(--ink-secondary)]">
                {item.rubric.map((rb, idx) => (
                  <li key={rb.id ?? idx} className="flex justify-between gap-2">
                    <span className="min-w-0 max-w-full flex-1 overflow-x-auto">
                      <MathText className="font-editorial-serif" text={rb.step} />
                    </span>
                    {item.maxScore > 0 && (
                      <span className="font-mono-data tabular-nums shrink-0 font-medium">
                        {formatScore(rb.points)} 分
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </CollapseMotion>
    </div>
  );
}
