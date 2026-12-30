import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BatchDetail, SubmissionDetail } from '@hongbi/schema';
import { api } from '@/lib/api';
import { useBatchAssignment } from '../batches/useBatchAssignment';
import { requiresReview } from '../batches/CompactReviewEvidence';
import { category, type ReviewResult } from './decision';

export interface Task {
  submission: SubmissionDetail;
  result: ReviewResult;
  kind: ReturnType<typeof category>;
}

export function useReviewSnapshot(batchId: string, student: boolean) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['batch', batchId], queryFn: () => api.getBatch(batchId),
    refetchInterval: ({ state }) => state.data?.reportGate?.blockers.some((b) => b.reviewState === 'regrading') ? 2500 : false,
  });
  const batch = query.data?.id === batchId ? query.data : undefined;
  const papers = batch?.submissions ?? [];
  const pending = papers.filter((paper) => paper.status === 'done' && paper.needsReviewCount > 0);
  const snapshots = useQueries({
    queries: pending.map(({ id }) => ({
      queryKey: ['submission', id],
      queryFn: () => api.getSubmission(id),
      refetchInterval: (query: { state: { data?: SubmissionDetail } }) =>
        query.state.data?.results.some((row) => row.status === 'regrading') ? 2500 : false,
      retry: false,
    })),
  });
  const tasks: Task[] = [];
  for (const [index, snapshot] of snapshots.entries()) {
    const submission = snapshot.data;
    if (!submission || submission.id !== pending[index].id || submission.batchId !== batchId ||
      submission.status !== 'done' || snapshot.isError) continue;
    for (const result of submission.results) {
      if (result.submissionId === submission.id && requiresReview(result) && result.status !== 'regrading') {
        tasks.push({ submission, result, kind: category(result) });
      }
    }
  }
  const compare = new Intl.Collator('zh-CN', { numeric: true });
  tasks.sort((a, b) => {
    const byPerson = compare.compare(a.submission.label, b.submission.label)
      || compare.compare(a.submission.id, b.submission.id);
    const byQuestion = compare.compare(a.result.questionNo, b.result.questionNo);
    return student ? byPerson || a.result.orderIndex - b.result.orderIndex : byQuestion || byPerson;
  });
  const count = papers.reduce((sum, paper) => sum + paper.needsReviewCount, 0);
  const loading = query.isPending || snapshots.some((snapshot) => snapshot.isPending);
  const failed = query.isError || snapshots.some((snapshot) => snapshot.isError);
  const running = papers.some((paper) => paper.status === 'grading' || paper.status === 'queued');
  function refresh() {
    void query.refetch();
    for (const paper of pending) void client.invalidateQueries({ queryKey: ['submission', paper.id] });
  }
  return { batch, tasks, count: Math.max(count, tasks.length), loading, failed, running, refresh };
}

export function useCanUndo(batch: BatchDetail | undefined, submissionId?: string) {
  const me = useQuery({ queryKey: ['me'], queryFn: api.me, staleTime: 60000 });
  const { assignmentDetail, isUploadBatch, errorQuery } = useBatchAssignment(batch?.id, me.data, batch?.classId);
  const target = batch?.submissions.find((paper) => paper.id === submissionId);
  if (!target || batch?.published || errorQuery) return false;
  if ('returnedAt' in target && target.returnedAt) return false;
  if (isUploadBatch) return true;
  const row = assignmentDetail?.roster.find((entry) =>
    entry.submissionId === submissionId || (!entry.submissionId && entry.studentId === target.studentId));
  return Boolean(row && row.state !== 'returned' && !row.returnedAt);
}
