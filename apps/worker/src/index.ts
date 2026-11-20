import type { Repositories } from '@hongbi/db';
import type { Dispatcher } from './workflow.js';
import { now } from './results.js';
export * from './workflow.js';
export * from './runtime.js';
export * from './transport.js';
export * from './results.js';
export * from './vectors.js';

export async function recoverQueuedJobs(db: Repositories, dispatcher: Dispatcher) {
  for (const s of await db.list('submissions', { status: 'queued' }))
    await dispatcher.enqueue({ type: 'grade_submission', id: s.id });
  for (const p of await db.list('papers', { status: 'queued' }))
    await dispatcher.enqueue({ type: 'extract_paper', id: p.id });
  for (const r of await db.list('questionResults', { status: 'regrading' })) {
    const retry = await db.transaction(async (tx) => {
      const s = await tx.lock('submissions', r.submissionId),
        live = await tx.lock('questionResults', r.id);
      if (live?.status !== 'regrading') return false;
      if (s?.status === 'done') return true;
      await tx.put('questionResults', { ...live, status: 'needs_review', updatedAt: now() });
      if (s) {
        const rows = await tx.list('questionResults', { submissionId: s.id, status: 'needs_review' });
        await tx.put('submissions', { ...s, needsReviewCount: rows.length, updatedAt: now() });
      }
      return false;
    });
    if (retry) await dispatcher.enqueue({ type: 'regrade_question', id: r.id });
  }
}
