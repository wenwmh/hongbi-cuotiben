import type { StudentAssignmentDetailView } from '@hongbi/schema';

export type AssignmentFeedback = NonNullable<StudentAssignmentDetailView['feedback']>;
export type FeedbackResult = AssignmentFeedback['results'][number];

export function masteryLabel(verdict: FeedbackResult['verdict']) {
  return {
    correct: '正确',
    partial: '部分正确',
    wrong: '错误',
    blank: '未作答',
    review: '待确认',
  }[verdict];
}

// 无分值题的得分和满分都为 0，按批改判定区分对错。
export function needsCorrection(item: FeedbackResult) {
  return item.verdict !== 'correct' || (item.score !== null && item.score < item.maxScore);
}

export function feedbackMode(feedback: AssignmentFeedback) {
  const unscored = feedback.results.length
    ? feedback.results.every(item => item.maxScore === 0)
    : feedback.maxScore === 0;
  return unscored ? 'mastery_only' : 'scored';
}
