import { listStudentMistakes } from '@/lib/mistakesApi';
import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { StudentAssignmentDetailView } from '@hongbi/schema';
import { useCorrectionSources } from '../../mistakes/useCorrectionSources';
import { feedbackMode, needsCorrection } from './feedback';

type QuestionFilter = 'all' | 'wrong';

export function useScorecard(
  currentUserId: string | null,
  assignmentId: string,
  detail: StudentAssignmentDetailView | undefined,
) {
  // #133 有失分题时默认聚焦 wrong，满分时默认 all；用户手动切签后保持用户选择
  const [userQuestionFilter, setUserQuestionFilter] = useState<QuestionFilter | null>(null);
  useEffect(() => {
    setUserQuestionFilter(null);
  }, [assignmentId]);

  const feedback = detail?.state === 'returned' ? detail.feedback : null;
  const wrongResults = useMemo(() => feedback?.results.filter(needsCorrection) ?? [], [feedback]);

  const feedbackSummary = useMemo(() => {
    if (!feedback) return { total: 0, correct: 0, wrongOrPartial: 0 };
    const total = feedback.results.length;
    const wrongOrPartial = wrongResults.length;
    return { total, correct: total - wrongOrPartial, wrongOrPartial };
  }, [feedback, wrongResults]);

  const mistakesForScorecardQuery = useQuery({
    queryKey: ['student', 'mistakes', 'scorecard', currentUserId, assignmentId],
    queryFn: () => listStudentMistakes(),
    enabled: Boolean(detail?.state === 'returned' && feedback && wrongResults.length > 0),
    staleTime: 30_000,
  });

  const sources = useCorrectionSources(
    currentUserId, mistakesForScorecardQuery.data, wrongResults.map(result => result.id),
  );
  const correctionPlan = useMemo(() => {
    const allWrongIds = wrongResults.map((r) => r.id);
    if (allWrongIds.length === 0) {
      return {
        pendingCount: 0,
        allCorrected: false,
        queueIds: [] as string[],
        wrongQuestionNosLabel: '',
      };
    }

    const pendingWrongIds = allWrongIds.filter((id) => !sources.complete.has(id));
    const allCorrected = pendingWrongIds.length === 0;
    const queueIds = pendingWrongIds.length > 0 ? pendingWrongIds : allWrongIds;

    const previewNos = wrongResults.slice(0, 8).map((r) => r.questionNo);
    const wrongQuestionNosLabel =
      wrongResults.length > 8
        ? `第 ${previewNos.join('、')} 等 ${wrongResults.length} 题`
        : `第 ${previewNos.join('、')} 题`;

    return {
      pendingCount: pendingWrongIds.length,
      allCorrected,
      queueIds,
      wrongQuestionNosLabel,
    };
  }, [wrongResults, sources.complete]);

  const questionFilter: QuestionFilter =
    userQuestionFilter ?? (feedbackSummary.wrongOrPartial > 0 ? 'wrong' : 'all');

  const visibleResults = useMemo(() => {
    if (!feedback) return [];
    if (questionFilter === 'all') return feedback.results;
    return wrongResults;
  }, [feedback, questionFilter, wrongResults]);

  return {
    feedback, feedbackSummary, sources, correctionPlan, visibleResults,
    questionFilter, setUserQuestionFilter,
    masteryOnly: Boolean(feedback && feedbackMode(feedback) === 'mastery_only'),
  };
}

export type Scorecard = ReturnType<typeof useScorecard>;
