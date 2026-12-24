import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { BatchDetail, Paper, PaperDetail, ProgressEvent, Submission, SubmissionDetail } from '@hongbi/schema';
import { api, ApiError } from './api';

export type SseConnectionState = 'idle' | 'connected' | 'reconnecting';

const BACKOFF_MS = [1000, 2000, 5000, 10000];
const RECONNECT_WARNING_MS = 10_000;
export const SSE_WATCHDOG_MS = 35_000;

function useSseChannel(
  url: string | null,
  handlers: {
    onSnapshot: (data: unknown, wasReconnect: boolean) => void;
    onProgress: (ev: ProgressEvent) => void;
    onRecover?: () => void;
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
    let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    let hasConnectedOnce = false;

    const clearRetry = () => {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const clearWarning = () => {
      if (warningTimer) {
        clearTimeout(warningTimer);
        warningTimer = null;
      }
    };

    const clearWatchdog = () => {
      if (watchdogTimer) {
        clearTimeout(watchdogTimer);
        watchdogTimer = null;
      }
    };

    const handleDisconnect = (es: EventSource) => {
      if (source !== es) return;
      clearWatchdog();
      es.close();
      source = null;
      if (closed) return;
      if (!warningTimer) {
        warningTimer = setTimeout(() => {
          if (!closed) setConnection('reconnecting');
        }, RECONNECT_WARNING_MS);
      }
      const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
      attempt += 1;
      const schedule = () => {
        if (!closed) {
          clearRetry();
          retryTimer = setTimeout(connect, delay);
        }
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

    const resetWatchdog = (es: EventSource) => {
      clearWatchdog();
      if (closed) return;
      watchdogTimer = setTimeout(() => {
        if (closed || source !== es) return;
        handleDisconnect(es);
      }, SSE_WATCHDOG_MS);
    };

    const connect = () => {
      if (closed) return;
      clearRetry();
      clearWatchdog();
      source?.close();
      const es = new EventSource(url, { withCredentials: true });
      source = es;
      resetWatchdog(es);

      const markAlive = () => {
        attempt = 0;
        clearWarning();
        setConnection('connected');
        resetWatchdog(es);
      };

      es.addEventListener('snapshot', (ev) => {
        const wasReconnect = hasConnectedOnce;
        hasConnectedOnce = true;
        markAlive();
        try {
          handlers.onSnapshot(JSON.parse((ev as MessageEvent).data), wasReconnect);
        } catch {
          // ignore malformed snapshot
        }
      });

      es.addEventListener('progress', (ev) => {
        markAlive();
        try {
          handlers.onProgress(JSON.parse((ev as MessageEvent).data) as ProgressEvent);
        } catch {
          // ignore malformed progress
        }
      });

      es.addEventListener('heartbeat', () => {
        markAlive();
      });

      es.addEventListener('message', () => {
        markAlive();
      });

      es.onerror = () => {
        handleDisconnect(es);
      };
    };

    const reconnectAndSync = () => {
      if (closed) return;
      attempt = 0;
      clearRetry();
      clearWatchdog();
      source?.close();
      source = null;
      handlers.onRecover?.();
      connect();
    };

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        reconnectAndSync();
      }
    };

    const handleOnline = () => {
      reconnectAndSync();
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnline);
    }

    connect();

    return () => {
      closed = true;
      source?.close();
      source = null;
      clearRetry();
      clearWarning();
      clearWatchdog();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, queryClient]);

  return { connection };
}

/** 若目标查询已有在途请求（如首屏 GET 尚未返回），先取消旧请求再触发新拉取，彻底消除旧响应覆盖新状态的竞态 */
function refreshQuery(queryClient: ReturnType<typeof useQueryClient>, queryKey: readonly unknown[]) {
  if (queryClient.isFetching({ queryKey }) > 0) {
    void queryClient
      .cancelQueries({ queryKey })
      .then(() => queryClient.invalidateQueries({ queryKey }));
  } else {
    void queryClient.invalidateQueries({ queryKey });
  }
}

/** 订阅批次实时事件（/api/batches/:id/events） */
export function useBatchEvents(batchId: string | undefined) {
  const queryClient = useQueryClient();
  return useSseChannel(batchId ? `/api/batches/${encodeURIComponent(batchId)}/events` : null, {
    onSnapshot: (raw, wasReconnect) => {
      if (!batchId || !Array.isArray(raw)) return;
      const subs = raw as Submission[];
      const batchKey = ['batch', batchId];
      const prevBatch = queryClient.getQueryData<BatchDetail>(batchKey);
      const prevMap = new Map((prevBatch?.submissions ?? []).map((s) => [s.id, s]));

      queryClient.setQueryData<BatchDetail>(batchKey, (prev) =>
        prev ? { ...prev, submissions: subs } : prev,
      );

      if (wasReconnect || (!prevBatch && queryClient.isFetching({ queryKey: batchKey }) > 0)) {
        refreshQuery(queryClient, batchKey);
      }

      let anyChangedOrTerminal = wasReconnect;
      for (const s of subs) {
        const oldSummary = prevMap.get(s.id);
        const detailKey = ['submission', s.id];
        const cachedDetail = queryClient.getQueryData<SubmissionDetail>(detailKey);
        const terminal = s.status === 'done' || s.status === 'failed';
        const summaryChanged =
          !oldSummary || oldSummary.status !== s.status || oldSummary.updatedAt !== s.updatedAt;
        const detailChanged =
          Boolean(cachedDetail) &&
          (cachedDetail!.status !== s.status || cachedDetail!.updatedAt !== s.updatedAt);
        if (wasReconnect || terminal || summaryChanged || detailChanged) {
          anyChangedOrTerminal = true;
          refreshQuery(queryClient, detailKey);
        }
      }
      if (anyChangedOrTerminal) {
        refreshQuery(queryClient, ['batch', batchId, 'stats']);
        refreshQuery(queryClient, ['batches']);
        refreshQuery(queryClient, ['assignment']);
        refreshQuery(queryClient, ['assignments']);
      }
    },
    onProgress: (ev) => {
      if (!batchId) return;
      const batchKey = ['batch', batchId];
      if (ev.type === 'submission') {
        const subKey = ['submission', ev.submissionId];
        queryClient.setQueryData<BatchDetail>(batchKey, (prev) => {
          if (!prev) return prev;
          const exists = prev.submissions.some((s) => s.id === ev.submissionId);
          if (!exists) {
            refreshQuery(queryClient, batchKey);
            return prev;
          }
          return {
            ...prev,
            submissions: prev.submissions.map((s) =>
              s.id === ev.submissionId
                ? {
                    ...s,
                    status: ev.status,
                    progressText: ev.progressText,
                    ...(ev.pageCount !== undefined ? { pageCount: ev.pageCount } : {}),
                  }
                : s,
            ),
          };
        });
        queryClient.setQueryData<SubmissionDetail>(subKey, (prev) =>
          prev
            ? {
                ...prev,
                status: ev.status,
                progressText: ev.progressText,
                ...(ev.pageCount !== undefined ? { pageCount: ev.pageCount } : {}),
              }
            : prev,
        );
        if (ev.status === 'done' || ev.status === 'failed') {
          refreshQuery(queryClient, batchKey);
          refreshQuery(queryClient, ['batch', batchId, 'stats']);
          refreshQuery(queryClient, ['batches']);
          refreshQuery(queryClient, ['assignment']);
          refreshQuery(queryClient, ['assignments']);
          refreshQuery(queryClient, subKey);
        } else {
          if (queryClient.isFetching({ queryKey: batchKey }) > 0) refreshQuery(queryClient, batchKey);
          if (queryClient.isFetching({ queryKey: subKey }) > 0) refreshQuery(queryClient, subKey);
        }
      } else if (ev.type === 'result') {
        refreshQuery(queryClient, ['submission', ev.submissionId]);
        refreshQuery(queryClient, batchKey);
        refreshQuery(queryClient, ['batch', batchId, 'stats']);
        refreshQuery(queryClient, ['batches']);
        refreshQuery(queryClient, ['assignment']);
        refreshQuery(queryClient, ['assignments']);
      } else if (ev.type === 'batch_draft') {
        refreshQuery(queryClient, batchKey);
        refreshQuery(queryClient, ['batches']);
        refreshQuery(queryClient, ['assignment']);
        refreshQuery(queryClient, ['assignments']);
      }
    },
    onRecover: () => {
      if (!batchId) return;
      refreshQuery(queryClient, ['batch', batchId]);
      refreshQuery(queryClient, ['batch', batchId, 'stats']);
      refreshQuery(queryClient, ['batches']);
      refreshQuery(queryClient, ['assignment']);
      refreshQuery(queryClient, ['assignments']);
      refreshQuery(queryClient, ['submission']);
    },
  });
}

/** 订阅试卷提取实时事件（/api/papers/:id/events） */
export function usePaperEvents(paperId: string | undefined) {
  const queryClient = useQueryClient();
  return useSseChannel(paperId ? `/api/papers/${encodeURIComponent(paperId)}/events` : null, {
    onSnapshot: (raw, wasReconnect) => {
      if (!paperId || !raw || typeof raw !== 'object') return;
      const snap = raw as Paper;
      const paperKey = ['paper', paperId];
      const prev = queryClient.getQueryData<PaperDetail>(paperKey);
      const terminal = snap.status === 'done' || snap.status === 'failed';
      const needsRefresh =
        wasReconnect ||
        !prev ||
        terminal ||
        prev.status !== snap.status ||
        prev.updatedAt !== snap.updatedAt;

      queryClient.setQueryData<PaperDetail>(paperKey, (cur) =>
        cur ? { ...cur, ...snap, fullLatex: snap.fullLatex || cur.fullLatex } : cur,
      );
      queryClient.setQueryData<Paper[]>(['papers'], (list) =>
        list?.map((p) => (p.id === paperId ? { ...p, ...snap } : p)),
      );
      if (needsRefresh) {
        refreshQuery(queryClient, paperKey);
        refreshQuery(queryClient, ['papers']);
      }
    },
    onProgress: (ev) => {
      if (!paperId || ev.type !== 'paper') return;
      const paperKey = ['paper', paperId];
      const pagePatch = ev.pageCount !== undefined ? { pageCount: ev.pageCount } : {};
      queryClient.setQueryData<PaperDetail>(paperKey, (prev) =>
        prev ? { ...prev, status: ev.status, progressText: ev.progressText, ...pagePatch } : prev,
      );
      queryClient.setQueryData<Paper[]>(['papers'], (list) =>
        list?.map((p) =>
          p.id === paperId
            ? { ...p, status: ev.status, progressText: ev.progressText, ...pagePatch }
            : p,
        ),
      );
      if (ev.status === 'done' || ev.status === 'failed') {
        refreshQuery(queryClient, paperKey);
        refreshQuery(queryClient, ['papers']);
      } else if (queryClient.isFetching({ queryKey: paperKey }) > 0) {
        refreshQuery(queryClient, paperKey);
      }
    },
    onRecover: () => {
      if (!paperId) return;
      refreshQuery(queryClient, ['paper', paperId]);
      refreshQuery(queryClient, ['papers']);
    },
  });
}
