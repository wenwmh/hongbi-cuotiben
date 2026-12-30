import { useEffect, useMemo, useState } from 'react';
import { useBatchManagement, type BatchManageRow } from '../useBatchManagement';
import { formatAssessmentDisplayTitle, type UnifiedAssessmentRow } from '../../desk/useDeskSnapshot';
import type { useDeskContext } from './useDeskContext';

function assessmentMeta(row: UnifiedAssessmentRow, now: number, complete: boolean) {
  const bc = row.batch?.counts;
  const ac = row.assignment?.counts;
  const runningCount = Math.max(bc?.running ?? 0, ac?.gradingCount ?? 0);
  const reviewCount = Math.max(bc?.needsReview ?? 0, ac?.needsReviewCount ?? 0);
  const failedCount = bc?.failed ?? 0;
  const doneCount = Math.max(bc?.done ?? 0, ac?.gradedCount ?? 0);
  const ungradedCount = ac ? Math.max(0, ac.submittedCount - ac.gradedCount - ac.gradingCount) : 0;
  const done = complete && !runningCount && !reviewCount && !failedCount &&
    (ac ? ac.submittedCount > 0 && !ungradedCount && (!bc || bc.done === bc.total)
      : Boolean(bc && bc.total > 0 && bc.done === bc.total));

  // 线上作业按已核清且未发还的答卷计数，教师传卷需整批完成后才能发布。
  const returnableCount = ac
    ? Math.max(0, ac.gradedCount - ac.returnedCount - (ac.needsReviewCount ?? 0))
    : done && row.classId && !row.batch?.published ? doneCount : 0;
  const timeLeft = row.assignment?.dueAt ? Date.parse(row.assignment.dueAt) - now : 0;
  const dueSoon = row.assignment?.status === 'open' && timeLeft > 0 && timeLeft <= 86_400_000
    && row.assignment.counts.studentCount > row.assignment.counts.submittedCount;
  return {
    review: reviewCount > 0, reviewCount, runningCount, failedCount, done, doneCount,
    ungradedCount, returnableCount, dueSoon,
  };
}

export function useAssessmentLedger(route: ReturnType<typeof useDeskContext>) {
  const {
    searchParams, search, filterClassId, modeFilter, statusFilter, batchesQuery,
    assignmentsQuery, classesQuery, papersQuery, unifiedRows,
  } = route;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const classMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of classesQuery.data ?? []) map.set(c.id, c.name);
    return map;
  }, [classesQuery.data]);

  const paperMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const batch of batchesQuery.data ?? []) {
      if (batch.paperId && batch.paperTitle) map.set(batch.paperId, batch.paperTitle);
    }
    for (const p of papersQuery.data ?? []) map.set(p.id, p.title);
    return map;
  }, [batchesQuery.data, papersQuery.data]);

  const listSourcesComplete = batchesQuery.isSuccess && assignmentsQuery.isSuccess;
  const listSourcesError = batchesQuery.isError || assignmentsQuery.isError;
  // 顶栏班级约束整个案头，搜索和状态仅筛选台账，翻批时保留完整队列。
  const scoped = useMemo(() => unifiedRows
    .filter(row => !filterClassId || row.classId === filterClassId)
    .map(row => ({
      row,
      meta: assessmentMeta(row, now, listSourcesComplete),
      displayTitle: formatAssessmentDisplayTitle(row.title, row.createdAt),
      className: classMap.get(row.classId ?? '') ?? row.assignment?.className,
      paperName: paperMap.get(row.paperId ?? ''),
    })), [unifiedRows, filterClassId, now, listSourcesComplete, classMap, paperMap]);
  const queue = scoped.filter(item => item.meta.review);
  const ready = scoped.filter(item => item.meta.returnableCount > 0);
  const onlineCount = scoped.filter(item => item.row.assignment).length;

  const items = useMemo(() => {
    const q = search.trim().toLowerCase();
    return scoped.filter(({ row, meta, displayTitle, className, paperName }) => {
      if (modeFilter === 'assignment' && !row.assignment) return false;
      if ((modeFilter === 'upload' || modeFilter === 'free') && !assignmentsQuery.isSuccess) return false;
      if (modeFilter === 'upload' && row.assignment) return false;
      if (modeFilter === 'free' && (row.assignment || row.classId)) return false;

      if (statusFilter === 'running' && !meta.runningCount) return false;
      if (statusFilter === 'review' && !meta.review) return false;
      if (statusFilter === 'failed' && !meta.failedCount) return false;
      if (statusFilter === 'done' && !meta.done) return false;

      return !q || [row.title, displayTitle, className, paperName, row.assignment?.description]
        .some(value => value?.toLowerCase().includes(q));
    });
  }, [scoped, assignmentsQuery.isSuccess, modeFilter, statusFilter, search]);

  const hasActiveFilter =
    Boolean(search) || Boolean(filterClassId) || modeFilter !== 'all' || statusFilter !== 'all';
  const searchMetadataPending = Boolean(search) && (classesQuery.isPending || papersQuery.isPending);
  const searchMetadataFailed = Boolean(search) && (classesQuery.isError || papersQuery.isError);
  const resultsComplete = listSourcesComplete && !searchMetadataPending && !searchMetadataFailed;

  const reports = searchParams.get('view') === 'reports';
  const manageRows = useMemo<BatchManageRow[]>(() => {
    return items.map(({ row, meta, displayTitle, className, paperName }) => {
      const bc = row.batch?.counts;
      const ac = row.assignment?.counts;
      return {
        batchId: row.batchId,
        displayTitle,
        createdAt: row.createdAt,
        className: className ?? null,
        paperName: paperName ?? null,
        isOnlineAssignment: Boolean(row.assignment),
        isOpenAssignment: row.assignment?.status === 'open',
        runningCount: meta.runningCount,
        failedCount: meta.failedCount,
        doneCount: bc?.done ?? ac?.gradedCount ?? 0,
        totalCount: bc?.total ?? ac?.submittedCount ?? 0,
        submittedCount: ac?.submittedCount ?? 0,
        returnedCount: ac?.returnedCount ?? 0,
      };
    });
  }, [items]);

  const manageRowById = useMemo(
    () => new Map(manageRows.map((item) => [item.batchId, item])),
    [manageRows],
  );

  const batchManagement = useBatchManagement(
    manageRows,
    `${modeFilter}|${filterClassId}|${statusFilter}|${search.trim()}`,
  );

  return {
    manageRowById, hasActiveFilter, searchMetadataPending, resultsComplete, listSourcesComplete, listSourcesError,
    items, reports, queue, ready, total: scoped.length, onlineCount, batchManagement,
  };
}
