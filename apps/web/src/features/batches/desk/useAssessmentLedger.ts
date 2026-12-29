import { useLayoutEffect, useMemo } from 'react';
import { useDeskFocus } from '../../desk/DeskFocus';
import { useAssessmentRows } from '../TeacherAttentionSummary';
import { useBatchManagement, type BatchManageRow } from '../useBatchManagement';
import { formatAssessmentDisplayTitle } from '../../desk/useDeskSnapshot';
import type { useDeskContext } from './useDeskContext';
import type { useGradingOptions } from './useGradingOptions';

export function useAssessmentLedger(
  route: ReturnType<typeof useDeskContext>,
  options: ReturnType<typeof useGradingOptions>,
) {
  const {
    searchParams, search, filterClassId, modeFilter, statusFilter, focusedLink, batchesQuery,
    assignmentsQuery, classesQuery, papersQuery, unifiedRows,
  } = route;
  const { assignmentClasses } = options;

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
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return unifiedRows.filter((row) => {
      if (filterClassId && row.classId !== filterClassId) return false;
      if (modeFilter === 'assignment' && !row.assignment) return false;
      if ((modeFilter === 'upload' || modeFilter === 'free') && !assignmentsQuery.isSuccess) return false;
      if (modeFilter === 'upload' && row.assignment) return false;
      if (modeFilter === 'free' && (row.assignment || row.classId)) return false;

      const bc = row.batch?.counts;
      const ac = row.assignment?.counts;
      const runningCount = Math.max(bc?.running ?? 0, ac?.gradingCount ?? 0);
      const reviewCount = Math.max(bc?.needsReview ?? 0, ac?.needsReviewCount ?? 0);
      const failedCount = bc?.failed ?? 0;
      const isDone =
        row.assignment && ac
          ? ac.submittedCount > 0 &&
            ac.gradingCount === 0 &&
            ac.gradedCount >= ac.submittedCount &&
            reviewCount === 0 &&
            failedCount === 0 &&
            (!bc || bc.done === bc.total)
          : Boolean(bc && bc.total > 0 && bc.done === bc.total && failedCount === 0 && reviewCount === 0);

      if (statusFilter === 'running' && runningCount === 0) return false;
      if (statusFilter === 'review' && reviewCount === 0) return false;
      if (statusFilter === 'failed' && failedCount === 0) return false;
      if (statusFilter === 'done' && (!listSourcesComplete || !isDone)) return false;

      if (q) {
        const displayTitle = formatAssessmentDisplayTitle(row.title, row.createdAt);
        const clsName =
          (row.classId ? classMap.get(row.classId) : null) ?? row.assignment?.className ?? '';
        const pName = row.paperId ? (paperMap.get(row.paperId) ?? '') : '';
        const desc = row.assignment?.description ?? '';
        return (
          row.title.toLowerCase().includes(q) ||
          displayTitle.toLowerCase().includes(q) ||
          clsName.toLowerCase().includes(q) ||
          pName.toLowerCase().includes(q) ||
          desc.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [unifiedRows, assignmentsQuery.isSuccess, listSourcesComplete, filterClassId, modeFilter, statusFilter, search, classMap, paperMap]);

  const classFilterOptions = useMemo(() => {
    const base = [{ value: '', label: '全部班级' }];
    const seen = new Set<string>();
    for (const c of assignmentClasses) {
      seen.add(c.id);
      base.push({ value: c.id, label: c.name });
    }
    if (filterClassId && !seen.has(filterClassId)) {
      base.push({ value: filterClassId, label: classMap.get(filterClassId) ?? '当前班级' });
    }
    return base;
  }, [assignmentClasses, filterClassId, classMap]);

  const hasActiveFilter =
    Boolean(search) || Boolean(filterClassId) || modeFilter !== 'all' || statusFilter !== 'all';
  const searchMetadataPending = Boolean(search) && (classesQuery.isPending || papersQuery.isPending);
  const searchMetadataFailed = Boolean(search) && (classesQuery.isError || papersQuery.isError);
  const resultsComplete = listSourcesComplete && !searchMetadataPending && !searchMetadataFailed;

  const items = useAssessmentRows(filtered);
  const reports = searchParams.get('view') === 'reports';
  const candidate = items.find(({ meta }) => meta.review) ?? items.find(({meta}) => meta.runningCount) ?? items[0];
  const focus = useDeskFocus(reports ? undefined : candidate?.row);
  const attentionRows = items.filter(({ meta }) => meta.needsAttention);
  const recentRows = items.filter(({ meta }) => !meta.needsAttention);

  const manageRows = useMemo<BatchManageRow[]>(() => {
    return items.map(({ row, meta }) => {
      const bc = row.batch?.counts;
      const ac = row.assignment?.counts;
      return {
        batchId: row.batchId,
        displayTitle: formatAssessmentDisplayTitle(row.title, row.createdAt),
        createdAt: row.createdAt,
        className:
          (row.classId ? classMap.get(row.classId) : null) ?? row.assignment?.className ?? null,
        paperName: row.paperId ? (paperMap.get(row.paperId) ?? null) : null,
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
  }, [items, classMap, paperMap]);

  const manageRowById = useMemo(
    () => new Map(manageRows.map((item) => [item.batchId, item])),
    [manageRows],
  );

  const batchManagement = useBatchManagement(
    manageRows,
    `${modeFilter}|${filterClassId}|${statusFilter}|${search.trim()}`,
  );

  // 迟到的收卷信息可能使同一批次跨组移动，React 会重新挂载它的链接。
  useLayoutEffect(() => {
    const previous = focusedLink.current;
    if (!previous || previous.isConnected || document.activeElement !== document.body) return;
    focusedLink.current = null;
    document.getElementById(previous.id)?.focus();
  }, [items]);

  return {
    classMap, paperMap, manageRowById, filtered, classFilterOptions, hasActiveFilter, searchMetadataPending, resultsComplete,
    items, reports, focus, attentionRows, recentRows, batchManagement,
  };
}
