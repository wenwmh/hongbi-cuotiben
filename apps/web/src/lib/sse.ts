import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { BatchDetail, Paper, PaperDetail, ProgressEvent, Submission, SubmissionDetail } from '@hongbi/schema';
import { api, ApiError } from './api';

export type SseConnectionState = 'idle' | 'connected' | 'reconnecting';

const BACKOFF_MS = [1000, 2000, 5000, 10000];
const RECONNECT_WARNING_MS = 10_000;

function useSseChannel(
  url: string | null,
  handlers: {
    onSnapshot: (data: unknown, wasReconnect: boolean) => void;
    onProgress: (ev: ProgressEvent) => void;
  },
) {
  const queryClient = useQueryClient();
  const [connection, setConnection] = useState<SseConnectionState>('idle');

  useEffect(() => {
    if (!url || typeof EventSource === 'undefined') {
      setConnection('idle');
      return;
    }

    let closed = false;
    let source: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let warningTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    let hasConnectedOnce = false;

    const clearWarning = () => {
      if (warningTimer) {
        clearTimeout(warningTimer);
        warningTimer = null;
      }
    };

    const connect = () => {
      if (closed) return;
      source?.close();
      const es = new EventSource(url, { withCredentials: true });
      source = es;

      es.addEventListener('snapshot', (ev) => {
        const wasReconnect = hasConnectedOnce;
        hasConnectedOnce = true;
        attempt = 0;
        clearWarning();
        setConnection('connected');
        try {
          handlers.onSnapshot(JSON.parse((ev as MessageEvent).data), wasReconnect);
        } catch {
          // ignore malformed snapshot
        }
      });

      es.addEventListener('progress', (ev) => {
        attempt = 0;
        clearWarning();
        setConnection('connected');
        try {
          handlers.onProgress(JSON.parse((ev as MessageEvent).data) as ProgressEvent);
        } catch {
          // ignore malformed progress
        }
      });

      es.onerror = () => {
        es.close();
        if (closed) return;
        if (!warningTimer) {
          warningTimer = setTimeout(() => {
            if (!closed) setConnection('reconnecting');
          }, RECONNECT_WARNING_MS);
        }
        const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
        attempt += 1;
        const schedule = () => {
          if (!closed) retryTimer = setTimeout(connect, delay);
        };
        if (attempt >= 2) {
          void api
            .me()
            .then(() => schedule())
            .catch((err) => {
              if (closed) return;
              if (err instanceof ApiError && err.status === 401) {
                void queryClient.invalidateQueries({ queryKey: ['me'] });
                return;
              }
              schedule();
            });
        } else {
          schedule();
        }
      };
    };

    connect();

    return () => {
      closed = true;
      source?.close();
      if (retryTimer) clearTimeout(retryTimer);
      clearWarning();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, queryClient]);

  return { connection };
}

/** 订阅批次实时事件（/api/v2/batches/:id/events） */
export function useBatchEvents(batchId: string | undefined) {
  const queryClient = useQueryClient();
  return useSseChannel(batchId ? `/api/v2/batches/${encodeURIComponent(batchId)}/events` : null, {
    onSnapshot: (raw, wasReconnect) => {
      if (!batchId || !Array.isArray(raw)) return;
      const subs = raw as Submission[];
      const prevBatch = queryClient.getQueryData<BatchDetail>(['batch', batchId]);
      const prevMap = new Map((prevBatch?.submissions ?? []).map((s) => [s.id, s]));

      queryClient.setQueryData<BatchDetail>(['batch', batchId], (prev) =>
        prev ? { ...prev, submissions: subs } : prev,
      );

      // 首次快照与详情缓存不一致或已到终态时，刷新受影响的答卷详情（避免批次已 done 但详情仍停在 grading）
      let anyChangedOrTerminal = wasReconnect;
      for (const s of subs) {
        const oldSummary = prevMap.get(s.id);
        const cachedDetail = queryClient.getQueryData<SubmissionDetail>(['submission', s.id]);
        const terminal = s.status === 'done' || s.status === 'failed';
        const summaryChanged =
          !oldSummary || oldSummary.status !== s.status || oldSummary.updatedAt !== s.updatedAt;
        const detailChanged =
          Boolean(cachedDetail) &&
          (cachedDetail!.status !== s.status || cachedDetail!.updatedAt !== s.updatedAt);
        if (wasReconnect || terminal || summaryChanged || detailChanged) {
          anyChangedOrTerminal = true;
          void queryClient.invalidateQueries({ queryKey: ['submission', s.id] });
        }
      }
      if (anyChangedOrTerminal) {
        void queryClient.invalidateQueries({ queryKey: ['batch', batchId, 'stats'] });
        void queryClient.invalidateQueries({ queryKey: ['batches'] });
      }
      if (wasReconnect) {
        void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      }
    },
    onProgress: (ev) => {
      if (!batchId) return;
      if (ev.type === 'submission') {
        queryClient.setQueryData<BatchDetail>(['batch', batchId], (prev) => {
          if (!prev) return prev;
          const exists = prev.submissions.some((s) => s.id === ev.submissionId);
          if (!exists) {
            void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
            return prev;
          }
          return {
            ...prev,
            submissions: prev.submissions.map((s) =>
              s.id === ev.submissionId ? { ...s, status: ev.status, progressText: ev.progressText } : s,
            ),
          };
        });
        if (ev.status === 'done' || ev.status === 'failed') {
          void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
          void queryClient.invalidateQueries({ queryKey: ['batch', batchId, 'stats'] });
          void queryClient.invalidateQueries({ queryKey: ['batches'] });
          void queryClient.invalidateQueries({ queryKey: ['submission', ev.submissionId] });
        }
      } else if (ev.type === 'result') {
        void queryClient.invalidateQueries({ queryKey: ['submission', ev.submissionId] });
        void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
        void queryClient.invalidateQueries({ queryKey: ['batch', batchId, 'stats'] });
        void queryClient.invalidateQueries({ queryKey: ['batches'] });
      }
    },
  });
}

/** 订阅试卷提取实时事件（/api/v2/papers/:id/events） */
export function usePaperEvents(paperId: string | undefined) {
  const queryClient = useQueryClient();
  return useSseChannel(paperId ? `/api/v2/papers/${encodeURIComponent(paperId)}/events` : null, {
    onSnapshot: (raw, wasReconnect) => {
      if (!paperId || !raw || typeof raw !== 'object') return;
      const snap = raw as Paper;
      const prev = queryClient.getQueryData<PaperDetail>(['paper', paperId]);
      const terminal = snap.status === 'done' || snap.status === 'failed';
      const needsRefresh =
        wasReconnect ||
        !prev ||
        terminal ||
        prev.status !== snap.status ||
        prev.updatedAt !== snap.updatedAt;

      queryClient.setQueryData<PaperDetail>(['paper', paperId], (cur) =>
        cur ? { ...cur, ...snap } : cur,
      );
      if (needsRefresh) {
        void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
        void queryClient.invalidateQueries({ queryKey: ['papers'] });
      }
    },
    onProgress: (ev) => {
      if (!paperId || ev.type !== 'paper') return;
      queryClient.setQueryData<PaperDetail>(['paper', paperId], (prev) =>
        prev ? { ...prev, status: ev.status, progressText: ev.progressText } : prev,
      );
      if (ev.status === 'done' || ev.status === 'failed') {
        void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
        void queryClient.invalidateQueries({ queryKey: ['papers'] });
      }
    },
  });
}
