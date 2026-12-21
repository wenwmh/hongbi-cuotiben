import { pgFromEnv } from '@hongbi/db';
import { PyToolsClient, storageFromEnv, SecretBox } from '@hongbi/grading-core';
import {
  bootstrapWorkerRecovery,
  BullDispatcher,
  bullWorker,
  modelFor,
  RedisEvents,
  Workflow,
} from './index.js';
const { REDIS_URL, KEY_ENCRYPTION_KEY } = process.env;
if (!REDIS_URL || !KEY_ENCRYPTION_KEY) throw new Error('REDIS_URL and KEY_ENCRYPTION_KEY are required');
const db = pgFromEnv(),
  storage = storageFromEnv(),
  box = new SecretBox(KEY_ENCRYPTION_KEY),
  events = new RedisEvents(REDIS_URL);
const workflow = new Workflow({
  db,
  storage,
  events,
  py: new PyToolsClient(process.env.PY_TOOLS_URL ?? 'http://127.0.0.1:8010'),
  resolveModel: (owner, pid, purpose) => modelFor(db, box, owner, pid, purpose),
});
// Start BullMQ consumers first so stalled-job detection runs before recovery probes active jobs,
// and keep the probe dispatcher alive for periodic stale-lease sweeps.
const worker = bullWorker(REDIS_URL, workflow);
worker.on('error', () => console.error('Worker connection or processing error'));
const recovery = new BullDispatcher(REDIS_URL, { keepLastIfActive: false });

let recoveryHandle: Awaited<ReturnType<typeof bootstrapWorkerRecovery>> | null = null;
let shutdownPromise: Promise<void> | null = null;
let bootstrapPromise: Promise<void> | null = null;

const shutdown = () => {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    if (bootstrapPromise) {
      await bootstrapPromise.catch(() => {});
    }
    if (recoveryHandle) {
      await recoveryHandle.stop();
    }
    await worker.close();
    await recovery.close();
    events.close();
    if ('close' in storage) storage.close();
    await db.close();
  })();
  return shutdownPromise;
};

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    void shutdown();
  });
}

bootstrapPromise = bootstrapWorkerRecovery({
  db,
  dispatcher: recovery,
  events,
  waitWorkerReady: () => worker.waitUntilReady(),
}).then(async (handle) => {
  recoveryHandle = handle;
  if (shutdownPromise) {
    await handle.stop();
  }
});
await bootstrapPromise;
