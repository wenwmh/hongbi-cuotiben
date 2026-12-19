import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { MotionConfig } from 'framer-motion';
import { QueryClient, QueryClientProvider, QueryCache, MutationCache } from '@tanstack/react-query';
import { ApiError, clearUndoTokens, setUnauthorizedHandler } from '@/lib/api';
import { setPaperExportUnauthorizedHandler } from '@/lib/paperExportApi';
import { resetQueryClientForSession, StaleSessionError, watchSessionChanges } from '@/lib/sessionChanges';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { ToastProvider, useToast } from '@/components/ui/primitives';
import { TooltipProvider } from '@/components/ui/controls';
import { PoolPhotoSession } from '@/features/papers/PoolPhotoSession';

export { useToast };

let globalToastPush: ((message: string, tone?: 'info' | 'success' | 'error') => void) | null = null;
let lastAuthNoticeAt = 0;

function clearTransientSessionState() {
  clearUndoTokens();
  useWorkbenchStore.getState().resetSessionTransientUi();
}

function handleUnauthorized(queryClient: QueryClient, isMeQuery: boolean) {
  const hadSession = Boolean(queryClient.getQueryData(['me']));
  if (isMeQuery && !hadSession) {
    queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
    return;
  }
  if (queryClient.getQueryData(['me']) !== null) {
    resetQueryClientForSession(queryClient, null, clearTransientSessionState);
  }
  if (hadSession || !isMeQuery) {
    if (Date.now() - lastAuthNoticeAt > 3000) {
      lastAuthNoticeAt = Date.now();
      globalToastPush?.('登录已失效，请重新登录', 'error');
    }
  }
}

export function createAppQueryClient() {
  const queryClient = new QueryClient({
    queryCache: new QueryCache({
      onError: (err, query) => {
        if (err instanceof ApiError && err.status === 401 && !err.isAuthAttempt) {
          handleUnauthorized(queryClient, query.queryKey[0] === 'me');
        }
      },
    }),
    mutationCache: new MutationCache({
      onError: (err) => {
        // 登录密码错误产生的 401 不应触发“会话已失效”提示
        if (err instanceof ApiError && err.status === 401 && !err.isAuthAttempt) {
          handleUnauthorized(queryClient, false);
        }
      },
    }),
    defaultOptions: {
      queries: {
        retry: (failureCount, err) => {
          if (err instanceof StaleSessionError) return false;
          if (err instanceof ApiError && err.status < 500) return false;
          return failureCount < 1;
        },
        refetchOnWindowFocus: false,
        staleTime: 10_000,
      },
    },
  });
  return queryClient;
}

function AuthBridge({ queryClient, children }: { queryClient: QueryClient; children: ReactNode }) {
  const { push } = useToast();
  globalToastPush = push;
  useEffect(() => watchSessionChanges(), []);
  useEffect(() => {
    const onUnauthorized = () => handleUnauthorized(queryClient, false);
    setUnauthorizedHandler(onUnauthorized);
    setPaperExportUnauthorizedHandler(onUnauthorized);
    return () => {
      setUnauthorizedHandler(null);
      setPaperExportUnauthorizedHandler(null);
    };
  }, [queryClient]);
  return <>{children}</>;
}

export function AppProviders({
  children,
  client,
}: {
  children: ReactNode;
  client?: QueryClient;
}) {
  const [queryClient] = useState(() => client ?? createAppQueryClient());

  return (
    <MotionConfig reducedMotion="user">
      <QueryClientProvider client={queryClient}>
        <TooltipProvider delayDuration={260}>
          <ToastProvider>
            <AuthBridge queryClient={queryClient}>
              <PoolPhotoSession>{children}</PoolPhotoSession>
            </AuthBridge>
          </ToastProvider>
        </TooltipProvider>
      </QueryClientProvider>
    </MotionConfig>
  );
}
