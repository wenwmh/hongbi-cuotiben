import { createContext, useContext } from 'react';
import { Outlet, useParams } from 'react-router-dom';
import { useBatchEvents, type SseConnectionState } from '@/lib/sse';

interface BatchStreamCtxValue {
  connection: SseConnectionState;
}

const BatchStreamCtx = createContext<BatchStreamCtxValue>({ connection: 'idle' });

export function useBatchStream() {
  return useContext(BatchStreamCtx);
}

/** 挂在 /batches/:batchId 路由层，共享单一 SSE 连接至批次详情与单卷双栏核对台 */
export function BatchLayout() {
  const { batchId } = useParams<{ batchId: string }>();
  const stream = useBatchEvents(batchId);
  return (
    <BatchStreamCtx.Provider value={stream}>
      <Outlet />
    </BatchStreamCtx.Provider>
  );
}
