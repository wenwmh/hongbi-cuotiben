import { pgFromEnv } from '@hongbi/db';
import { PyToolsClient, storageFromEnv, SecretBox } from '@hongbi/grading-core';
import { BullDispatcher, bullWorker, modelFor, recoverQueuedJobs, RedisEvents, Workflow } from './index.js';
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
  await recoverQueuedJobs(db, recovery);
} finally {
  await recovery.close();
}
const worker = bullWorker(REDIS_URL, workflow);
worker.on('error', () => console.error('Worker connection or processing error'));
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, async () => {
    await worker.close();
    events.close();
    if ('close' in storage) storage.close();
    await db.close();
  });
