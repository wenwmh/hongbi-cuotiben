import { pgFromEnv } from '@hongbi/db';
import { PyToolsClient, storageFromEnv, SecretBox } from '@hongbi/grading-core';
import { BullDispatcher, modelFor, RedisEvents, Workflow } from '@hongbi/worker';
import { bootstrapAdmin } from './bootstrap.js';
import { buildApi } from './index.js';
import { normalizePublicOrigin, parseTrustProxy } from './context.js';
const { REDIS_URL, KEY_ENCRYPTION_KEY, BOOTSTRAP_ADMIN_USERNAME, BOOTSTRAP_ADMIN_PASSWORD } = process.env;
if (!REDIS_URL || !KEY_ENCRYPTION_KEY) throw new Error('REDIS_URL and KEY_ENCRYPTION_KEY are required');
const publicOrigin = normalizePublicOrigin(process.env.PUBLIC_ORIGIN);
const secureCookie = process.env.COOKIE_SECURE !== 'false';
if (publicOrigin?.startsWith('https://') && !secureCookie) {
  console.warn(
    `[WARN] PUBLIC_ORIGIN uses https:// (${publicOrigin}) while COOKIE_SECURE=false — session cookies will be sent without the Secure flag!`,
  );
}
const db = pgFromEnv(),
  storage = storageFromEnv(),
  box = new SecretBox(KEY_ENCRYPTION_KEY),
  events = new RedisEvents(REDIS_URL),
  dispatcher = new BullDispatcher(REDIS_URL);
await bootstrapAdmin(db, BOOTSTRAP_ADMIN_USERNAME, BOOTSTRAP_ADMIN_PASSWORD);
const workflow = new Workflow({
  db,
  storage,
  events,
  py: new PyToolsClient(process.env.PY_TOOLS_URL ?? 'http://127.0.0.1:8010'),
  resolveModel: (owner, pid, purpose) => modelFor(db, box, owner, pid, purpose),
});
const app = await buildApi({
  workflow,
  dispatcher,
  box,
  secureCookie,
  origin: publicOrigin,
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  logger: true,
});
app.addHook('onClose', async () => {
  events.close();
  await dispatcher.close();
  if ('close' in storage) storage.close();
  await db.close();
});
await app.listen({ host: process.env.HOST ?? '127.0.0.1', port: Number(process.env.PORT ?? 8082) });
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => void app.close());
