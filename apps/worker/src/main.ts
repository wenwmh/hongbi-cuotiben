import { pgFromEnv } from '@hongbi/db';
import { PyToolsClient, storageFromEnv, SecretBox } from '@hongbi/grading-core';
import {
  BullDispatcher,
  bullWorker,
  modelFor,
  reclaimStaleJobs,
  recoverQueuedJobs,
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
// Replay the existing deduplication keys without requesting a rerun of an already active job.
const recovery = new BullDispatcher(REDIS_URL, { keepLastIfActive: false });
try {
  await recoverQueuedJobs(db, recovery, {
    events,
    isJobActive: (job) => recovery.isJobActive(job),
  });
} finally {
  await recovery.close();
}
const worker = bullWorker(REDIS_URL, workflow);
worker.on('error', () => console.error('Worker connection or processing error'));
const STALE_SWEEP_INTERVAL_MS = 2 * 60_000;
const sweepTimer = setInterval(() => {
  void reclaimStaleJobs(db, { events }).catch((err) => {
    console.error('Stale job lease sweep failed:', err instanceof Error ? err.message : err);
  });
}, STALE_SWEEP_INTERVAL_MS);
sweepTimer.unref();
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, async () => {
    clearInterval(sweepTimer);
    await worker.close();
    events.close();
    if ('close' in storage) storage.close();
    await db.close();
  });
