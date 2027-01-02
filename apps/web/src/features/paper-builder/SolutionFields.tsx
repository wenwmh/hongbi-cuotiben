import { useTaxonomySubjects } from '../bank/taxonomy';
import { TaxonomyPicker } from '../bank/TaxonomyPicker';
import type { PaperDetail } from '@hongbi/schema';
import { Check, AlertTriangle, X } from 'lucide-react';
import { Button, Textarea } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { isMathVectorFigureKind } from '@/lib/format';

import { SOLID_FOCUS_RING } from './editorFocus';
import { hasSolutionText, savePartAnswersNotice } from './questionFields';
import type { QuestionEditor } from './useQuestionEditor';

export function SolutionFields({ editor }: { editor: QuestionEditor }) {
  const {
    paperId, queryClient, question, baseQuestion, answerLatex, setAnswerLatex, analysisLatex, setAnalysisLatex,
    knowledgePoints, setKnowledgePoints, partDrafts, setConfirmAnswerOpen, reverifyNotice, setReverifyNotice,
    saveMutation, confirmAnswerMutation, answerRows, partAnswersDirty,
  } = editor;
  const poolId = baseQuestion.questionId;
  const subjects = useTaxonomySubjects(poolId ? [poolId] : []);
  const subject = poolId ? subjects.data?.[0] : editor.subject.trim();
  const hasConfirmableSolution = hasSolutionText(answerLatex, analysisLatex, partDrafts);
  const hasSavedSolution = hasSolutionText(baseQuestion.answerLatex, baseQuestion.analysisLatex, baseQuestion.parts);
  const isAnswerConfirmed = baseQuestion.answerSource === 'teacher' || baseQuestion.answerSource === 'official';
  const solutionDirty =
    answerLatex.trim() !== baseQuestion.answerLatex.trim() ||
    analysisLatex.trim() !== baseQuestion.analysisLatex.trim() ||
    partAnswersDirty;
  const hasPendingPoolStatus = Boolean(baseQuestion.poolStatus && baseQuestion.poolStatus !== 'verified');
  const showConfirmation =
    baseQuestion.answerSource === 'ai_generated' ||
    ((!isAnswerConfirmed || (hasPendingPoolStatus && solutionDirty)) &&
      (hasConfirmableSolution || hasSavedSolution));
  const showConfirmedPendingNotice = isAnswerConfirmed && !solutionDirty && hasPendingPoolStatus;
  const isMissingFigure =
    baseQuestion.poolStatus === 'incomplete' ||
    (isMathVectorFigureKind(baseQuestion.figureKind) && !baseQuestion.figureSvg?.trim()) ||
    Boolean(baseQuestion.parts?.some((p) => isMathVectorFigureKind(p.figureKind) && !p.figureSvg?.trim()));
  const isDraftPaper = queryClient.getQueryData<PaperDetail>(['paper', paperId])?.sourceKind === 'draft';
  const confirmedPendingText =
    isMissingFigure && !isDraftPaper
      ? '答案已审定 · 完成配图重绘/审校后自动入正式题库'
      : '答案已审定（待试卷转正或配图审校后入正式库）';
  return (
    <>
      <div>
        <div className="mb-1 flex flex-wrap items-center justify-between gap-1.5">
          <label htmlFor={`q-${question.id}-answer`} className="block text-[12px] text-[var(--ink-secondary)]">
            参考答案
          </label>
          <div className="flex flex-wrap items-center gap-1.5">
            {baseQuestion.answerSource === 'ai_generated' && (
              <span
                data-slot="ai-answer-source-badge"
                className="inline-flex items-center rounded-[3px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--brand-ink)]"
              >
                AI 拟答 · 待确认
              </span>
            )}
            {showConfirmation && partAnswersDirty && (
              <span role="status" className="text-xs text-[var(--verdict-review)]">{savePartAnswersNotice}</span>
            )}
            {showConfirmedPendingNotice && (
              <span
                role="status"
                data-slot="answer-confirmed-pending-badge"
                className="inline-flex items-center gap-1 rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[12px] text-[var(--ink-secondary)]"
              >
                <Check className="h-3 w-3 shrink-0 text-[var(--verdict-correct)]" />
                {confirmedPendingText}
              </span>
            )}
            {showConfirmation && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={
                  confirmAnswerMutation.isPending ||
                  saveMutation.isPending ||
                  partAnswersDirty || !hasConfirmableSolution
                }
                onClick={() => setConfirmAnswerOpen(true)}
                className={cn('sm:h-6 max-sm:min-h-[40px] px-2 text-[12px]', SOLID_FOCUS_RING)}
              >
                <Check className="h-3 w-3 text-[var(--verdict-correct)]" />
                确认参考答案
              </Button>
            )}
          </div>
        </div>
        {reverifyNotice && (
          <div
            role="status"
            data-slot="answer-reverify-notice"
            className="mb-1.5 flex items-center justify-between gap-2 rounded-[4px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-2.5 py-1.5 text-[12px] text-[var(--ink-primary)]"
          >
            <span className="inline-flex items-center gap-1.5">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--verdict-review)]" />
              {reverifyNotice}
            </span>
            <button
              type="button"
              aria-label="关闭核对提醒"
              onClick={() => setReverifyNotice(null)}
              className="shrink-0 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}
        <Textarea
          id={`q-${question.id}-answer`}
          rows={answerRows}
          value={answerLatex}
          onChange={(e) => setAnswerLatex(e.target.value)}
          className={cn('text-[16px] leading-relaxed', SOLID_FOCUS_RING)}
        />
      </div>

      <div>
        <label htmlFor={`q-${question.id}-analysis`} className="mb-1 block text-[12px] text-[var(--ink-secondary)]">
          解题解析
        </label>
        <Textarea
          id={`q-${question.id}-analysis`}
          rows={3}
          value={analysisLatex}
          onChange={(e) => setAnalysisLatex(e.target.value)}
          className={cn('text-[16px] leading-relaxed', SOLID_FOCUS_RING)}
        />
      </div>

      {subjects.isError ? (
        <Button type="button" variant="secondary" onClick={() => void subjects.refetch()}>题目学科读取失败，重试</Button>
      ) : subject === undefined ? (
        <p role="status" className="text-sm">正在核对题目学科…</p>
      ) : (
        <TaxonomyPicker key={subject} subject={subject} value={knowledgePoints} onChange={setKnowledgePoints} />
      )}
    </>
  );
}
