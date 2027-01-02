import { normalizeQuestionNo, type PaperQuestion, type PoolQuestionView } from '@hongbi/schema';
import { ApiError, type RecognizeQuestionResponse } from '@/lib/api';
import { isMathVectorFigureKind } from '@/lib/format';

type RecognizedQuestion = RecognizeQuestionResponse['question'];

export function isRejected(error: unknown) {
  return error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408;
}

export function describeSolution(question: PoolQuestionView) {
  return `当前题库答案「${question.answerLatex || '空'}」，解析「${question.analysisLatex || '空'}」。`;
}

export function computeNextAvailablePaperNo(
  existingQuestions: readonly PaperQuestion[],
  preferred?: string | null,
): string {
  const used = new Set(existingQuestions.map((q) => normalizeQuestionNo(q.no)));
  const trimmed = preferred?.trim();
  if (trimmed && !used.has(normalizeQuestionNo(trimmed))) {
    return trimmed;
  }
  let maxNum = 0;
  for (const q of existingQuestions) {
    const m = q.no.trim().match(/^(\d+)/);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  let candidate = Math.max(1, maxNum + 1);
  while (used.has(normalizeQuestionNo(String(candidate)))) {
    candidate += 1;
  }
  return String(candidate);
}

export function hasMissingVectorFigure(recQ?: RecognizedQuestion | null): boolean {
  if (!recQ) return false;
  if (isMathVectorFigureKind(recQ.figureKind) && !recQ.figureSvg?.trim()) return true;
  return Boolean(recQ.parts?.some((p) => isMathVectorFigureKind(p.figureKind) && !p.figureSvg?.trim()));
}

function solutionState(recQ: RecognizedQuestion | undefined, answerLatex: string, analysisLatex: string) {
  const trimmedAnswer = answerLatex.trim();
  const trimmedAnalysis = analysisLatex.trim();
  const hasAnySolution = Boolean(trimmedAnswer || trimmedAnalysis);
  const hasPartSolution = Boolean(
    recQ?.parts?.some((p) => p.answerLatex?.trim() || p.analysisLatex?.trim()),
  );
  const answerEdited = Boolean(recQ) && trimmedAnswer !== (recQ?.answerLatex ?? '').trim();
  const analysisEdited = Boolean(recQ) && trimmedAnalysis !== (recQ?.analysisLatex ?? '').trim();
  return {
    hasAnySolution,
    hasPartSolution,
    solutionEdited: answerEdited || analysisEdited,
  };
}

export function needsAiAnswerConfirmation(
  recQ: RecognizedQuestion | undefined,
  answerLatex: string,
  analysisLatex: string,
): boolean {
  if (recQ?.answerSource !== 'ai_generated') return false;
  const { hasAnySolution, solutionEdited } = solutionState(recQ, answerLatex, analysisLatex);
  return hasAnySolution && !solutionEdited;
}

export function resolvePhotoAnswerSource(
  recQ: RecognizedQuestion | undefined,
  answerLatex: string,
  analysisLatex: string,
  answerConfirmed?: boolean,
  omitWhenUnset = false,
): PaperQuestion['answerSource'] {
  const { hasAnySolution, hasPartSolution, solutionEdited } = solutionState(recQ, answerLatex, analysisLatex);
  const source = recQ?.answerSource;

  if (source === 'ai_generated') {
    if (hasAnySolution && (Boolean(answerConfirmed) || solutionEdited)) return 'teacher';
    if (!hasAnySolution && !hasPartSolution) return 'none';
    return 'ai_generated';
  }
  if (source === 'official' || source === 'teacher') {
    if (solutionEdited && hasAnySolution) return 'teacher';
    if (solutionEdited && !hasAnySolution && !hasPartSolution) return 'none';
    return source;
  }
  if (omitWhenUnset) {
    return solutionEdited && hasAnySolution ? 'teacher' : undefined;
  }
  return hasAnySolution ? 'teacher' : (source ?? 'none');
}

export function canAutoVerifyPhotoQuestion(
  resolvedAnswerSource: PaperQuestion['answerSource'],
  analysisLatex: string,
  recQ?: RecognizedQuestion | null,
): boolean {
  const solutionReady =
    resolvedAnswerSource === 'teacher' ||
    resolvedAnswerSource === 'official' ||
    (resolvedAnswerSource === 'none' && !analysisLatex.trim());
  return solutionReady && !hasMissingVectorFigure(recQ);
}
