import { taxonomyNode, type BatchTaxonomyInput, type TaxonomyNode } from '@hongbi/schema';
import { ApiError, isWeChatBrowser, requestJson, triggerBlobDownload, WECHAT_DOWNLOAD_GUIDE } from './api';
import { getSessionAbortSignal, StaleSessionError } from './sessionChanges';

type NodeFields = Pick<TaxonomyNode, 'name' | 'parentId' | 'sortOrder'>;

export const taxonomyApi = {
  async list(subject?: string, signal?: AbortSignal) {
    const query = subject === undefined ? '' : '?' + new URLSearchParams({ subject });
    const rows = await requestJson<unknown>('/taxonomy' + query, { signal });
    if (!Array.isArray(rows)) throw new Error('考点列表格式有误，请重试');
    return rows.flatMap(row => {
      const result = taxonomyNode.safeParse(row);
      return result.success ? [result.data] : [];
    });
  },
  create(input: Omit<NodeFields, 'sortOrder'> & { subject: string; sortOrder?: number }) {
    return requestJson<TaxonomyNode>('/taxonomy', { method: 'POST', body: JSON.stringify(input) });
  },
  update(id: string, input: Partial<NodeFields>) {
    return requestJson<TaxonomyNode>('/taxonomy/' + encodeURIComponent(id), {
      method: 'PATCH', body: JSON.stringify(input),
    });
  },
  remove(id: string) {
    return requestJson<void>('/taxonomy/' + encodeURIComponent(id), { method: 'DELETE' });
  },
  prune(subject?: string) {
    return requestJson<{ deleted: number }>('/taxonomy/prune', {
      method: 'POST',
      body: JSON.stringify(subject === undefined ? {} : { subject }),
    });
  },
  batch(input: BatchTaxonomyInput) {
    return requestJson<{ count: number }>('/questions/batch-taxonomy', {
      method: 'POST', body: JSON.stringify(input),
    });
  },
};

export async function exportQuestionArchive(questionIds: string[]) {
  if (isWeChatBrowser()) throw new ApiError(0, WECHAT_DOWNLOAD_GUIDE);
  const signal = getSessionAbortSignal();
  let archive: Response | undefined;
  await requestJson('/questions/archive/export', {
    method: 'POST',
    body: JSON.stringify({ questionIds }),
    onResponse: (response) => { archive = response; },
  });
  if (!archive?.headers.get('content-type')?.includes('application/zip')) {
    throw new Error('未收到题库归档包，请重试');
  }
  const blob = await archive.blob();
  if (signal.aborted) throw new StaleSessionError();
  triggerBlobDownload(blob, '题库归档包.zip');
}

export function importQuestionArchive(file: File) {
  return requestJson<{ questionIds: string[]; incomplete: number }>('/questions/archive/import', {
    method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: file,
  });
}
