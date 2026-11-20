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
