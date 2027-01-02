import { TaxonomyPicker } from '../bank/TaxonomyPicker';
import { needsAiAnswerConfirmation } from '../papers/poolPhotoHelpers';
import type { RecognizeQuestionResponse } from '@/lib/api';
import { Field, Textarea } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { SOLID_FOCUS_RING } from './editorFocus';

export function PaperPhotoSolutionFields({
  subject,
  recognized,
  answerLatex,
  setAnswerLatex,
  analysisLatex,
  setAnalysisLatex,
  answerConfirmed,
  setAnswerConfirmed,
  knowledgePoints,
  setKnowledgePoints,
}: {
  subject: string;
  recognized: RecognizeQuestionResponse;
  answerLatex: string;
  setAnswerLatex: (value: string) => void;
  analysisLatex: string;
  setAnalysisLatex: (value: string) => void;
  answerConfirmed: boolean;
  setAnswerConfirmed: (value: boolean) => void;
  knowledgePoints: string[];
  setKnowledgePoints: (value: string[]) => void;
}) {
  const showAiConfirm = needsAiAnswerConfirmation(recognized.question, answerLatex, analysisLatex);

  return (
    <>
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <Field label="参考答案">
          <Textarea
            rows={2}
            value={answerLatex}
            onChange={(e) => setAnswerLatex(e.target.value)}
            className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
          />
        </Field>
        <Field label="解题解析">
          <Textarea
            rows={2}
            value={analysisLatex}
            onChange={(e) => setAnalysisLatex(e.target.value)}
            className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
          />
        </Field>
      </div>

      {showAiConfirm && (
        <label className="flex cursor-pointer items-center gap-2 rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/60 px-3 py-2 text-xs text-[var(--ink-primary)]">
          <input
            type="checkbox"
            checked={answerConfirmed}
            onChange={(e) => setAnswerConfirmed(e.target.checked)}
            className="h-4 w-4 accent-[var(--brand)]"
          />
          <span>已人工核对参考答案与解析（直接入正式题库）</span>
        </label>
      )}

      <TaxonomyPicker key={subject} subject={subject} value={knowledgePoints} onChange={setKnowledgePoints} />
    </>
  );
}
