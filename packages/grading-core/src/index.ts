import type { Submission } from '@hongbi/schema';
import type { StorageAdapter } from './storage.js';

export * from './security.js';
export * from './storage.js';
export * from './py.js';
export * from './latex.js';
export * from './export.js';

export const pageKey = (
  type: 'paper' | 'submission',
  id: string,
  page: number,
  resolution: 'full' | 'preview',
) => `pages/${type}/${id}/p-${page}-${resolution}.jpg`;

export async function removeSubmissionPages(
  storage: StorageAdapter,
  sub: Pick<Submission, 'id' | 'renderedPageSetId' | 'pageCount'>,
) {
  const setId = sub.renderedPageSetId ?? sub.id;
  for (let page = 1; page <= sub.pageCount; page++) {
    for (const resolution of ['preview', 'full'] as const) {
      await storage.delete(pageKey('submission', setId, page, resolution));
    }
  }
}
