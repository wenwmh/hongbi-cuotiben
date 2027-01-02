import type { QueryClient } from '@tanstack/react-query';
import { ApiError } from '@/lib/api';
import { invalidateBatchAndAssignmentCaches } from '../review/gradeCache';

export const ANOMALY_CONFLICT_MESSAGE =
  '题号异常已更新或已被处理，已自动刷新最新异常列表，请重新核对原卷后再确认。';

export const ANOMALY_VERSION_MISSING_MESSAGE =
  '当前异常版本已过期，已自动刷新数据，请重新核对原卷后再确认。';

export function isAnomalyConflictError(err: unknown): boolean {
  if (err instanceof ApiError) return err.status === 409;
  return (
    typeof err === 'object' &&
    err !== null &&
    'status' in err &&
    (err as { status?: unknown }).status === 409
  );
}

export async function refreshBatchAnomalies(
  queryClient: QueryClient,
  batchId: string,
  submissionId: string,
): Promise<void> {
  invalidateBatchAndAssignmentCaches(queryClient, batchId);
  void queryClient.invalidateQueries({ queryKey: ['submission', submissionId] });
  void queryClient.invalidateQueries({ queryKey: ['batch', batchId, 'report'] });
  await Promise.allSettled([
    queryClient.refetchQueries({ queryKey: ['batch', batchId] }),
    queryClient.refetchQueries({ queryKey: ['submission', submissionId] }),
    queryClient.refetchQueries({ queryKey: ['batch', batchId, 'report'] }),
  ]);
}
