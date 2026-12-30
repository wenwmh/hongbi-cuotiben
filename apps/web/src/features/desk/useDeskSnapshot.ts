import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type BatchFeedSummary } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { assignmentsApi, type AssignmentSummaryView } from '@/lib/assignmentsApi';

export interface UnifiedAssessmentRow {
  batchId: string;
  title: string;
  classId: string | null;
  paperId: string | null;
  createdAt: string;
  batch: BatchFeedSummary | null;
  assignment: AssignmentSummaryView | null;
}

/** 兜底清洗历史异常空标题或纯标点标题（如孤立逗号 `,`），避免列表裸露残缺字符 */
export function formatAssessmentDisplayTitle(rawTitle: string | null | undefined, createdAt: string): string {
  const trimmed = (rawTitle ?? '').trim().replace(/\s*（试批待复核）$/, '');
  const meaningful = trimmed.replace(/[\s,，.。、;:；：!！?？\-—_~·•]+/g, '');
  if (!meaningful) {
    return `未命名批改 · ${formatDateTime(createdAt)}`;
  }
  return trimmed;
}

export function useDeskSnapshot(me: Awaited<ReturnType<typeof api.me>> | undefined) {
  const viewer = { userId: me?.id, role: me?.role };
  const batchesQuery = useQuery({
    queryKey: ['batches', 'summary', viewer],
    queryFn: api.listBatchSummaries,
    enabled: Boolean(me),
    refetchInterval: (query) =>
      Array.isArray(query.state.data) && query.state.data.some((b) => b.counts.running > 0)
        ? 3000
        : false,
  });
  const assignmentsQuery = useQuery({
    queryKey: ['assignments', viewer],
    queryFn: () => assignmentsApi.listAssignments(),
    enabled: Boolean(me),
    refetchInterval: (query) =>
      Array.isArray(query.state.data) && query.state.data.some((a) => a.counts.gradingCount > 0)
        ? 3000
        : false,
  });
  const classesQuery = useQuery({ queryKey: ['classes', viewer], queryFn: api.listClasses, enabled: Boolean(me) });
  const papersQuery = useQuery({ queryKey: ['papers', 'summary', viewer], queryFn: () => api.listPaperSummaries(), enabled: Boolean(me) });
  // 合流去重：按 batch.id === assignment.batchId 合并为唯一的作业/阅卷流
  const unifiedRows = useMemo<UnifiedAssessmentRow[]>(() => {
    const batches = Array.isArray(batchesQuery.data) ? batchesQuery.data : [];
    const assignments = Array.isArray(assignmentsQuery.data) ? assignmentsQuery.data : [];
    const assignmentByBatchId = new Map<string, AssignmentSummaryView>();
    for (const a of assignments) {
      assignmentByBatchId.set(a.batchId, a);
    }

    const rows: UnifiedAssessmentRow[] = [];
    const seenBatchIds = new Set<string>();

    for (const b of batches) {
      if (seenBatchIds.has(b.id)) continue;
      seenBatchIds.add(b.id);
      const asgn = assignmentByBatchId.get(b.id) ?? null;
      rows.push({
        batchId: b.id,
        title: asgn?.title ?? b.title,
        classId: asgn?.classId ?? b.classId,
        paperId: asgn?.paperId ?? b.paperId,
        createdAt: asgn?.createdAt ?? b.createdAt,
        batch: b,
        assignment: asgn,
      });
    }

    for (const a of assignments) {
      if (seenBatchIds.has(a.batchId)) continue;
      seenBatchIds.add(a.batchId);
      rows.push({
        batchId: a.batchId,
        title: a.title,
        classId: a.classId,
        paperId: a.paperId,
        createdAt: a.createdAt,
        batch: null,
        assignment: a,
      });
    }

    return rows.sort((x, y) => y.createdAt.localeCompare(x.createdAt));
  }, [batchesQuery.data, assignmentsQuery.data]);

  return { batchesQuery, assignmentsQuery, classesQuery, papersQuery, unifiedRows };
}
