import { useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { User } from '@hongbi/schema';
import { assignmentsApi } from '@/lib/assignmentsApi';

export function useBatchAssignment(batchId: string | undefined, me: User | null | undefined, classId: string | null | undefined) {
  const viewer = { userId: me?.id, role: me?.role };
  const list = useQuery({
    queryKey: ['assignments', 'batch', batchId, viewer],
    queryFn: async () => {
      const rows = await assignmentsApi.listAssignments(undefined, batchId);
      if (!Array.isArray(rows)) throw new Error('作业列表格式异常');
      return rows;
    },
    enabled: Boolean(batchId && me && classId !== null),
    // 旧列表可能早于刚创建的作业。缺少匹配时，等本次读取结束再开放传卷。
    staleTime: 0,
  });
  const match = list.data?.find((row) => row.batchId === batchId);
  const detail = useQuery({
    queryKey: ['assignment', match?.id],
    queryFn: async () => {
      const row = await assignmentsApi.getAssignment(match!.id);
      if (row?.id !== match?.id || row?.batchId !== batchId || !Array.isArray(row?.roster)) {
        throw new Error('作业名册与当前批次不匹配');
      }
      return row;
    },
    enabled: Boolean(match?.id),
    refetchInterval: ({ state: { data } }) => {
      if (!data) return false;
      const grading = data.counts.gradingCount > 0 ||
        data.roster.some((row) => row.state === 'grading' && row.submissionStatus !== 'failed');
      return grading ? 3000 : false;
    },
  });
  const confirmedUploadKeyRef = useRef<string | null>(null);
  const uploadScopeKey = batchId && me?.id ? `${me.id}:${batchId}` : null;
  if (match || list.isError || classId === null) {
    confirmedUploadKeyRef.current = null;
  } else if (uploadScopeKey && list.isSuccess && !list.isFetching) {
    confirmedUploadKeyRef.current = uploadScopeKey;
  }
  const assignmentDetail =
    detail.isSuccess && detail.data.batchId === batchId && Array.isArray(detail.data.roster)
      ? detail.data
      : null;
  const isUploadBatch = !match && (
    classId === null ||
    (list.isSuccess && (!list.isFetching || (uploadScopeKey !== null && confirmedUploadKeyRef.current === uploadScopeKey)))
  );
  const errorQuery = list.isError && classId !== null ? list : detail.isError ? detail : null;
  const description = match
    ? `${match.className || '班级'} · 在线收卷与阅卷`
    : isUploadBatch
      ? (classId ? '班级传卷批改' : '教师传卷批改')
      : errorQuery ? '作业类型待确认' : '正在确认作业类型…';

  function refresh() {
    if (classId !== null) void list.refetch();
    if (match) void detail.refetch();
  }

  return { assignmentDetail, isUploadBatch, errorQuery, description, refresh };
}
