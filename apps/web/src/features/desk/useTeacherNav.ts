import { useQueries, useQuery } from '@tanstack/react-query';
import { useLocation } from 'react-router-dom';
import { api } from '@/lib/api';
import { parseIdParam } from '@/lib/urlState';

export function useTeacherNav(user: Awaited<ReturnType<typeof api.me>> | undefined, fullscreen: boolean) {
  const { pathname, search } = useLocation();
  const params = new URLSearchParams(search);
  const classId = parseIdParam(params.get('classId'));
  const viewer = { userId: user?.id, role: user?.role };
  const enabled = Boolean(user) && !fullscreen;
  const classes = useQuery({
    queryKey: ['classes', viewer], queryFn: api.listClasses, enabled, staleTime: 30000,
  });
  const batches = useQuery({
    queryKey: ['batches', 'summary', viewer], queryFn: api.listBatchSummaries, enabled, staleTime: 15000,
  });
  const pending = (batches.data ?? []).filter((batch) =>
    batch.counts.needsReview && (!classId || batch.classId === classId));
  // Older summaries count papers, not open decisions. Share detail snapshots with the desk.
  const snapshots = useQueries({
    queries: enabled ? pending.map(({ id }) => ({
      queryKey: ['batch', id], queryFn: () => api.getBatch(id), staleTime: 15000, retry: false,
    })) : [],
  });
  const remaining = batches.isSuccess && snapshots.every((snapshot) => snapshot.data?.submissions)
    ? snapshots.reduce((sum, snapshot) => sum + (snapshot.data?.submissions.reduce(
      (n, submission) => n + submission.needsReviewCount, 0) ?? 0), 0)
    : null;
  const scope = classId ? '?classId=' + encodeURIComponent(classId) : '';
  const report = params.get('view') === 'reports' || params.get('tab') === 'stats';
  const review = params.get('status') === 'review';
  const desk = '/batches' + scope;
  const filter = (suffix: string) => desk + (scope ? '&' : '?') + suffix;
  return {
    classes: classes.data ?? [],
    classId,
    items: [
      { to: desk, label: '作业与阅卷', active: pathname.startsWith('/batches') && !report && !review },
      { to: pending.length ? '/batches/' + pending[0].id + '/review' : filter('status=review'),
        label: '人工复核台', active: review, remaining },
      { to: '/papers', label: '题库与组卷', active: pathname.startsWith('/papers') },
      { to: filter('view=reports'), label: '讲评报告', active: report },
      { to: '/mistakes', label: '历史错题本', active: pathname.startsWith('/mistakes') },
    ],
  };
}
