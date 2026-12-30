import type { Submission } from '@hongbi/schema';

export function studentProgress(submissions: Submission[]) {
  const groups = new Map<string, Submission[]>();
  for (const submission of submissions) {
    const key = submission.studentId ? 'student:' + submission.studentId : 'paper:' + submission.id;
    const group = groups.get(key) ?? [];
    group.push(submission);
    groups.set(key, group);
  }
  return Array.from(groups, ([key, papers]) => {
    const count = papers.reduce((sum, item) => sum + item.needsReviewCount, 0);
    // 每人只占一格，状态和跳转目标使用同一份优先处理的答卷。
    const review = papers.find((item) => item.needsReviewCount > 0);
    const failed = papers.find((item) => item.status === 'failed');
    const target = review ?? failed ?? papers.find((item) => item.status !== 'done') ?? papers[0];
    const state = review ? 'pending' : failed ? 'failed' : target.status === 'done' ? 'complete' : 'processing';
    return { key, label: target.label, submissionId: target.id, count, state };
  });
}
