import { useQuery } from '@tanstack/react-query';
import { useLocation } from 'react-router-dom';
import { api } from '@/lib/api';
import { parseIdParam } from '@/lib/urlState';

export function withClassId(path: string, classId: string | null) {
  if (!classId) return path;
  return path + (path.includes('?') ? '&' : '?') + 'classId=' + encodeURIComponent(classId);
}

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
  const remaining = batches.isSuccess
    ? pending.reduce((sum, batch) => sum + batch.counts.needsReview, 0)
    : null;
  const view = params.get('view');
  const mistakes = pathname === '/mistakes';
  const review = pathname === '/batches' && params.get('status') === 'review';
  const reviewPath = pending.length ? '/batches/' + pending[0].id + '/review' : '/batches?status=review';
  return {
    classes: classes.data ?? [],
    classId,
    items: [
      { to: withClassId('/batches', classId), label: '作业与阅卷', active: pathname.startsWith('/batches') && !review },
      { to: withClassId(reviewPath, classId), label: '人工复核台', active: review, remaining },
      { to: withClassId('/papers', classId), label: '题库与组卷', active: pathname.startsWith('/papers') },
      { to: withClassId('/mistakes?view=report', classId), label: '讲评报告', active: mistakes && view === 'report' },
      { to: withClassId('/mistakes?view=history', classId), label: '历史错题本', active: mistakes && (!view || view === 'history') },
    ],
  };
}
