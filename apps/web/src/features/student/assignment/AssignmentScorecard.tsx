import { Link } from 'react-router-dom';
import { BookMarked, CheckCircle2, Lock } from 'lucide-react';
import type { StudentAssignmentDetailView } from '@hongbi/schema';
import { cn } from '@/components/ui/primitives';
import { ContentSoftSwap } from '@/components/ui/motion';
import type { Scorecard } from './useScorecard';
import type { OpenLightbox } from './AssignmentSpec';
import { ScorecardTools } from './ScorecardTools';
import { FeedbackQuestionProofRow } from './FeedbackQuestionProofRow';

export function AssignmentScorecard({ detail, scorecard, openLightbox, assignmentSpec }: {
  detail: StudentAssignmentDetailView;
  scorecard: Scorecard;
  openLightbox: OpenLightbox;
  assignmentSpec: React.ReactNode;
}) {
  const {
    feedback, feedbackSummary, sources, correctionPlan, visibleResults,
    questionFilter, setUserQuestionFilter, masteryOnly,
  } = scorecard;
  if (!feedback) return null;
  const correctionQueueHref =
    correctionPlan.queueIds.length > 0
      ? `/student/mistakes?assignmentId=${encodeURIComponent(detail.id)}&queue=${encodeURIComponent(correctionPlan.queueIds.join(','))}`
      : `/student/mistakes?assignmentId=${encodeURIComponent(detail.id)}`;

  return (
    <div>
      {/* 首屏 3 秒读懂区：老师寄语 + 失分概览 + 唯一主行动「开始本次订正」 + showAnswers=false 温和锁态 */}
      <section className="space-y-3.5 border-b border-[var(--border-default)] py-4">
        {feedback.teacherNote && (
          <div className="border-l-2 border-[var(--verdict-wrong)]/60 pl-3.5">
            <p className="text-[12px] font-medium tracking-[0.12em] text-[var(--ink-muted)]">
              老师寄语
            </p>
            <p className="mt-1 whitespace-pre-wrap font-sans text-[16px] leading-[1.75] text-[var(--ink-primary)]">
              {feedback.teacherNote}
            </p>
          </div>
        )}

        {/* 失分概览与订正入口 */}
        {feedbackSummary.wrongOrPartial > 0 ? (
          <div
            data-slot="scorecard-loss-overview"
            className="flex flex-col gap-3 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-4"
          >
            <div className="min-w-0 space-y-0.5">
              <p className="text-[13.5px] leading-relaxed text-[var(--ink-primary)] tabular-nums">
                <span>共 {feedbackSummary.total} 题 · </span>
                <span>{masteryOnly ? '答对' : '满分'} {feedbackSummary.correct} 题 · </span>
                <strong className="font-semibold text-[var(--verdict-wrong)]">
                  需理解与订正 {feedbackSummary.wrongOrPartial} 题：{correctionPlan.wrongQuestionNosLabel}
                </strong>
              </p>
              <p className="text-xs text-[var(--ink-muted)]">
                {correctionPlan.allCorrected
                  ? '本次作业已提交全部订正，可随时回看解题思路'
                  : '先看下方批改结果，再逐题重做'}
              </p>
              <p className="text-xs text-[var(--ink-muted)]">
                同题多次出错，共用当前订正状态。
                {sources.error && <button className="min-h-[44px]" onClick={() => void sources.retry()}>未能加载历史作答，重试</button>}
              </p>
            </div>

            <Link
              data-slot="start-assignment-correction-cta"
              to={correctionQueueHref}
              className="no-print inline-flex min-h-[44px] shrink-0 items-center justify-center gap-2 rounded-[4px] bg-[var(--action-primary)] px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[var(--action-primary-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-link)]/40"
            >
              <BookMarked className="h-4 w-4" />
              <span>
                {correctionPlan.allCorrected
                  ? '回顾本次订正'
                  : `开始本次订正（${correctionPlan.pendingCount > 0 ? correctionPlan.pendingCount : feedbackSummary.wrongOrPartial} 题）`}
              </span>
            </Link>
          </div>
        ) : (
          <div
            data-slot="full-marks-banner"
            className="flex items-center gap-2.5 rounded-[6px] border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] px-4 py-3 text-xs text-[var(--verdict-correct)]"
          >
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span className="font-medium tabular-nums">
              共 {feedbackSummary.total} 题 · {masteryOnly ? '全部答对' : '全卷满分'}，本次作业无需订正
            </span>
          </div>
        )}

        {/* #133 showAnswers=false 时说明答案开放状态 */}
        {!feedback.showAnswers && (
          <div
            data-slot="answers-locked-gentle-notice"
            className="flex items-start gap-2.5 rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-2.5"
          >
            <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ink-primary)]" />
            <div className="space-y-0.5 text-xs leading-relaxed">
              <p className="font-semibold text-[var(--brand-ink)]">
                本次作业暂未公开参考答案
              </p>
              <p className="text-[var(--ink-secondary)]">
                老师暂未公开标准解析，不影响先独立重做与获取分步启发。
              </p>
            </div>
          </div>
        )}
      </section>

      {/* 逐题批阅明细（默认聚焦失分题，满分题收拢在「查看全部（N 题）」次级切签） */}
      <section className="pt-4">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3">
          <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
            逐题批阅明细
          </h2>

          <div
            role="group"
            aria-label="筛选题目反馈"
            className="no-print inline-flex items-center gap-3 text-xs"
          >
            <button
              type="button"
              aria-pressed={questionFilter === 'wrong'}
              onClick={() => setUserQuestionFilter('wrong')}
              className={cn(
                'inline-flex min-h-[44px] sm:min-h-[34px] items-center border-b-2 py-1.5 font-medium tabular-nums transition-colors cursor-pointer',
                questionFilter === 'wrong'
                  ? 'border-[var(--verdict-wrong)] text-[var(--verdict-wrong)] font-semibold'
                  : 'border-transparent text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
              )}
            >
              {masteryOnly ? '仅看需订正的题' : '仅错题与扣分'} ({feedbackSummary.wrongOrPartial})
            </button>
            <button
              type="button"
              aria-pressed={questionFilter === 'all'}
              onClick={() => setUserQuestionFilter('all')}
              className={cn(
                'inline-flex min-h-[44px] sm:min-h-[34px] items-center border-b-2 py-1.5 font-medium tabular-nums transition-colors cursor-pointer',
                questionFilter === 'all'
                  ? 'border-[var(--action-primary)] text-[var(--brand-ink)] font-semibold'
                  : 'border-transparent text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
              )}
            >
              查看全部（{feedbackSummary.total} 题）
            </button>
          </div>
        </div>

        <ContentSoftSwap swapKey={questionFilter}>
          {visibleResults.length === 0 ? (
            <div className="border-t border-[var(--border-default)] py-10 text-center">
              <CheckCircle2 className="mx-auto h-6 w-6 text-[var(--verdict-correct)]" />
              <p className="mt-2 font-display text-sm font-medium text-[var(--ink-primary)]">
                {masteryOnly ? '本次作业全部答对，无需订正' : '本次作业全部满分，没有错题或扣分项'}
              </p>
            </div>
          ) : (
            <div className="divide-y divide-[var(--border-default)] border-t border-[var(--border-default)]">
              {visibleResults.map((item) => (
                <FeedbackQuestionProofRow
                  key={item.id}
                  item={item}
                  showAnswers={feedback.showAnswers}
                />
              ))}
            </div>
          )}
        </ContentSoftSwap>
      </section>

      <ScorecardTools
        detail={detail}
        feedback={feedback}
        openLightbox={openLightbox}
        assignmentSpec={assignmentSpec}
        masteryOnly={masteryOnly}
      />
    </div>
  );
}
