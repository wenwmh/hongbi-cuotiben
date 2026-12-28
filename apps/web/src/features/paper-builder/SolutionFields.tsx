import { Check, AlertTriangle, X } from 'lucide-react';
import { Button, Input, Textarea } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';

import { SOLID_FOCUS_RING } from './editorFocus';
import { savePartAnswersNotice } from './questionFields';
import type { QuestionEditor } from './useQuestionEditor';

export function SolutionFields({ editor }: { editor: QuestionEditor }) {
  const {
    question, baseQuestion, answerLatex, setAnswerLatex, analysisLatex, setAnalysisLatex, kpText,
    setKpText, partDrafts, setConfirmAnswerOpen, reverifyNotice, setReverifyNotice, saveMutation,
    confirmAnswerMutation, answerRows, partAnswersDirty,
  } = editor;
  const hasAnswer = Boolean(answerLatex.trim() || partDrafts.some((p) => p.answerLatex.trim()));
  const hasSavedPartAnswer = (baseQuestion.parts ?? []).some((part) => Boolean(part.answerLatex?.trim()));
  const showConfirmation = baseQuestion.answerSource === 'ai_generated' ||
    ((!baseQuestion.answerSource || baseQuestion.answerSource === 'none') && (hasAnswer || hasSavedPartAnswer));
  return (
    <>
      <div>
        <div className="mb-1 flex flex-wrap items-center justify-between gap-1.5">
          <label htmlFor={`q-${question.id}-answer`} className="block text-[11px] text-[var(--ink-secondary)]">
            参考答案 LaTeX
          </label>
          <div className="flex flex-wrap items-center gap-1.5">
            {baseQuestion.answerSource === 'ai_generated' && (
              <span
                data-slot="ai-answer-source-badge"
                className="inline-flex items-center rounded-[3px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--brand-ink)]"
              >
                AI 拟答 · 待确认
              </span>
            )}
            {showConfirmation && partAnswersDirty && (
              <span role="status" className="text-xs text-[var(--verdict-review)]">{savePartAnswersNotice}</span>
            )}
            {showConfirmation && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={
                  confirmAnswerMutation.isPending ||
                  saveMutation.isPending ||
                  partAnswersDirty || !hasAnswer
                }
                onClick={() => setConfirmAnswerOpen(true)}
                className={cn('sm:h-6 max-sm:min-h-[40px] px-2 text-[11px]', SOLID_FOCUS_RING)}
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
            className="mb-1.5 flex items-center justify-between gap-2 rounded-[4px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-2.5 py-1.5 text-[11px] text-[var(--ink-primary)]"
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
          className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
        />
      </div>

      <div>
        <label htmlFor={`q-${question.id}-analysis`} className="mb-1 block text-[11px] text-[var(--ink-secondary)]">
          解析 LaTeX
        </label>
        <Textarea
          id={`q-${question.id}-analysis`}
          rows={3}
          value={analysisLatex}
          onChange={(e) => setAnalysisLatex(e.target.value)}
          className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
        />
      </div>

      <div>
        <label htmlFor={`q-${question.id}-kp`} className="mb-1 block text-[11px] text-[var(--ink-secondary)]">
          知识点标签（逗号分隔）
        </label>
        <Input
          id={`q-${question.id}-kp`}
          value={kpText}
          onChange={(e) => setKpText(e.target.value)}
          placeholder="二次根式, 因式分解, 勾股定理"
          className={cn('sm:h-8 max-sm:min-h-[40px] sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
        />
      </div>

    </>
  );
}
