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

const PLACEHOLDER_STEM_PATTERNS = new Set([
  '待补全',
  '题干待补全',
  '（Word 试卷内容）',
  '(Word 试卷内容)',
]);
const RE_BARE_PLACEHOLDER_STEM = /^第\s*[^\s]{1,32}\s*题$/;
const PLACEHOLDER_STEM_MARKERS = [
  '待补全',
  '自由直批占位',
  '纯答题卡占位',
  '可在试卷校对台补全原题干',
  '待补充原题干',
] as const;
const UNVERIFIED_ANALYSIS_MARKERS = ['冲突待核', '未经数值沙箱验证'] as const;

function isPlaceholderStem(stem?: string | null, partNo?: string | null): boolean {
  const trimmed = (stem ?? '').trim();
  if (!trimmed || PLACEHOLDER_STEM_PATTERNS.has(trimmed) || RE_BARE_PLACEHOLDER_STEM.test(trimmed)) {
    return true;
  }
  if (partNo?.trim() && trimmed === partNo.trim()) return true;
  return PLACEHOLDER_STEM_MARKERS.some((marker) => trimmed.includes(marker));
}

function hasWarningMarker(text?: string | null): boolean {
  return Boolean(text && UNVERIFIED_ANALYSIS_MARKERS.some((marker) => text.includes(marker)));
}

export function hasMissingVectorFigure(recQ?: RecognizedQuestion | null): boolean {
  if (!recQ) return false;
  const stemVector = isMathVectorFigureKind(recQ.figureKind);
  if (stemVector && !recQ.figureSvg?.trim()) return true;
  if (stemVector && recQ.structuredOptions?.some((o) => Boolean(o.figureImageKey) && !o.figureSvg?.trim())) {
    return true;
  }
  return Boolean(
    recQ.parts?.some((p) => {
      const partVector = stemVector || isMathVectorFigureKind(p.figureKind);
      if (!partVector) return false;
      if (!p.figureSvg?.trim() && isMathVectorFigureKind(p.figureKind)) return true;
      return Boolean(p.structuredOptions?.some((o) => Boolean(o.figureImageKey) && !o.figureSvg?.trim()));
    }),
  );
}

function solutionState(recQ: RecognizedQuestion | undefined, answerLatex: string, analysisLatex: string) {
  const trimmedAnswer = answerLatex.trim();
  const trimmedAnalysis = analysisLatex.trim();
  const hasTopSolution = Boolean(trimmedAnswer || trimmedAnalysis);
  const hasPartSolution = Boolean(
    recQ?.parts?.some((p) => p.answerLatex?.trim() || p.analysisLatex?.trim()),
  );
  const answerEdited = Boolean(recQ) && trimmedAnswer !== (recQ?.answerLatex ?? '').trim();
  const analysisEdited = Boolean(recQ) && trimmedAnalysis !== (recQ?.analysisLatex ?? '').trim();
  return {
    hasAnySolution: hasTopSolution || hasPartSolution,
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
  const { hasAnySolution, hasPartSolution, solutionEdited } = solutionState(recQ, answerLatex, analysisLatex);
  return hasAnySolution && (hasPartSolution || !solutionEdited);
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
    if (hasAnySolution && (Boolean(answerConfirmed) || (solutionEdited && !hasPartSolution))) {
      return 'teacher';
    }
    if (!hasAnySolution) return 'none';
    return 'ai_generated';
  }
  if (source === 'official' || source === 'teacher') {
    if (solutionEdited && hasAnySolution) return 'teacher';
    if (solutionEdited && !hasAnySolution) return 'none';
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
  options?: {
    stemLatex?: string;
    optionLayout?: PaperQuestion['optionLayout'];
    hasValidStemFigure?: boolean;
    hasValidSvg?: boolean;
  },
): boolean {
  const hasPartAnalysis = Boolean(recQ?.parts?.some((p) => p.analysisLatex?.trim()));
  const solutionReady =
    resolvedAnswerSource === 'teacher' ||
    resolvedAnswerSource === 'official' ||
    (resolvedAnswerSource === 'none' && !analysisLatex.trim() && !hasPartAnalysis);
  if (!solutionReady || hasMissingVectorFigure(recQ)) return false;

  if (isPlaceholderStem(options?.stemLatex ?? recQ?.stemLatex ?? '')) return false;
  if (recQ?.parts?.some((p) => isPlaceholderStem(p.stemLatex, p.partNo))) return false;
  if (hasWarningMarker(analysisLatex) || recQ?.parts?.some((p) => hasWarningMarker(p.analysisLatex))) {
    return false;
  }
  if ((options?.optionLayout ?? recQ?.optionLayout) === 'in_stem_figure') {
    const hasStemSvg = options?.hasValidSvg ?? Boolean(recQ?.figureSvg?.trim());
    const hasStemImg = Boolean(options?.hasValidStemFigure);
    if (!hasStemSvg && !hasStemImg) return false;
  }
  return true;
}
