import type { ReviewCandidate } from '@hongbi/schema';
import { useQueryClient } from '@tanstack/react-query';
import { appendQuickCommentPhrase } from '../batches/QuickCommentChips';
import { formatScore, sanitizeGradingDisplayText } from '@/lib/format';
import { requiresReview, type ReviewChoice } from '../batches/CompactReviewEvidence';
import { useToast } from '@/app/providers';
import { masteryPart, type Mastery } from './decision';
import { isResultSaving, type GradeCardProps } from './gradeCard';
import type { GradeDraft } from './useGradeDraft';
import type { GradeWrites } from './useGradeWrites';
import type { GradeEvidence } from './useGradeEvidence';

export function useGradeActions(card: GradeCardProps, draft: GradeDraft, writes: GradeWrites, evidence: GradeEvidence) {
  const { item, selected, advance, onSelect, onAfterReview } = card;
  const {
    scoreInput, setScoreInput, scoreDirty, setScoreDirty, saveOnBlur, scoreRef, returnFocus, commentInput,
    setCommentInput, commentDirty, setCommentDirty, setCommentEditing, commentTextareaRef, review,
    hasUnsavedEdits,
  } = draft;
  const { patchMutation, resolveRecheckMutation, saving, deciding, busy } = writes;
  const { questionTitle } = evidence;
  const queryClient = useQueryClient();
  const { push } = useToast();

  const quickGrade = (verdict: Mastery, score: number, label: string) => {
    if (busy || isResultSaving(queryClient, item.submissionId, item.id)) return;
    const mastery = item.maxScore === 0;
    const parts = mastery && item.partResults?.length
      ? item.partResults.map(part => masteryPart(part, verdict)) : undefined;
    saveOnBlur.current = false;
    if (!selected) onSelect();
    patchMutation.mutate({
      targetSubmissionId: item.submissionId,
      targetResultId: item.id,
      questionNo: item.questionNo,
      body: mastery ? { verdict, score: 0, partResults: parts, expectedUpdatedAt: item.updatedAt } : { verdict, score },
      allowUndo: true,
      wasNeedsReview: requiresReview(item),
      label: `${questionTitle}已标为${label}`,
    });
  };

  const commitScore = () => {
    if (!item.maxScore || !scoreDirty || busy || isResultSaving(queryClient, item.submissionId, item.id)) return;
    const raw = scoreInput.trim();
    if (!raw) {
      setScoreDirty(false);
      setScoreInput(item.score !== null ? String(item.score) : '');
      return;
    }
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0 || num > item.maxScore) {
      push(`得分必须在 0 到 ${item.maxScore} 之间`, 'error');
      return;
    }
    if (num === item.score && item.status === 'ok') {
      setScoreDirty(false);
      return;
    }
    saveOnBlur.current = false;
    returnFocus.current = document.activeElement === scoreRef.current;
    patchMutation.mutate({
      targetSubmissionId: item.submissionId,
      targetResultId: item.id,
      questionNo: item.questionNo,
      body: { score: num },
      allowUndo: true,
      wasNeedsReview: requiresReview(item),
      label: `${questionTitle}得分已改为 ${formatScore(num)} 分`,
    });
  };

  const commitComment = () => {
    if (!commentDirty || busy) return;
    patchMutation.mutate({
      targetSubmissionId: item.submissionId,
      targetResultId: item.id,
      questionNo: item.questionNo,
      body: { comment: commentInput },
    });
  };

  const commentLabel = item.teacherOverridden || commentDirty ? '教师评语' : 'AI 批改评语';
  const openCommentEditor = () => {
    if (busy) return;
    if (!commentDirty && !item.teacherOverridden) {
      setCommentInput(sanitizeGradingDisplayText(item.comment));
    }
    setCommentEditing(true);
    window.setTimeout(() => {
      const el = commentTextareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    }, 0);
  };
  const handlePickQuickPhrase = (phrase: string) => {
    if (busy) return;
    const next = appendQuickCommentPhrase(commentInput, phrase);
    setCommentInput(next);
    setCommentDirty(true);
    setCommentEditing(true);
    window.setTimeout(() => commentTextareaRef.current?.focus(), 0);
  };

  const pendingReview = item.recheck?.status === 'pending';
  const alreadyConfirmed = item.status === 'ok' && item.teacherOverridden && !pendingReview && !review.differences.length;
  const needsScore = item.score === null || (pendingReview && item.verdict === 'review');
  const canConfirm = !saving && !hasUnsavedEdits && (!alreadyConfirmed || advance) &&
    (!deciding || review.count === review.differences.length);
  const confirm = (whole?: ReviewChoice | ReviewCandidate) => {
    if (!canConfirm || isResultSaving(queryClient, item.submissionId, item.id)) return;
    if (!whole && !deciding && needsScore) {
      if (item.maxScore === 0) push('请先选择本题的掌握情况', 'info');
      else scoreRef.current?.focus();
      return;
    }
    const write = {
      targetResultId: item.id,
      targetSubmissionId: item.submissionId,
      questionNo: item.questionNo,
      wasNeedsReview: advance || requiresReview(item),
    };
    if (typeof whole === 'object') {
      resolveRecheckMutation.mutate({ ...write, selection: { candidateKey: whole.key }, expectedUpdatedAt: item.updatedAt });
      return;
    }
    const decision = review.decision(whole ?? (deciding ? undefined : 'primary'));
    if (typeof decision === 'string') {
      resolveRecheckMutation.mutate({ ...write, selection: { choice: decision }, expectedUpdatedAt: item.updatedAt });
    } else if (alreadyConfirmed) {
      onAfterReview(item.id, item.submissionId, true);
    } else {
      patchMutation.mutate({ ...write, body: decision, allowUndo: true, includeDisputes: true, label: `${questionTitle}已确认` });
    }
  };

  return {
    quickGrade, commitScore, commitComment, commentLabel, openCommentEditor, handlePickQuickPhrase,
    pendingReview, needsScore, canConfirm, confirm,
  };
}

export type GradeActions = ReturnType<typeof useGradeActions>;
