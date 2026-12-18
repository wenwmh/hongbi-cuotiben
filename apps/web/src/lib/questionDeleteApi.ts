import { api, requestJson } from './api';

export type QuestionDeleteCategory = 'direct' | 'detachable' | 'blocked';

export interface QuestionDeletePreviewPaperRef {
  paperId: string;
  title: string;
  no: string;
  idle: boolean;
  blockReason: string | null;
}

export interface QuestionDeletePreviewItem {
  id: string;
  category: QuestionDeleteCategory;
  usageCount: number;
  reason: string | null;
  papers: QuestionDeletePreviewPaperRef[];
}

export interface QuestionDeletePreviewResponse {
  items: QuestionDeletePreviewItem[];
  summary: {
    total: number;
    direct: number;
    detachable: number;
    blocked: number;
  };
}

export const questionDeleteApi = {
  previewDelete: (questionIds: readonly string[], options?: { signal?: AbortSignal }) =>
    requestJson<QuestionDeletePreviewResponse>('/questions/delete-preview', {
      method: 'POST',
      body: JSON.stringify({ questionIds: [...questionIds] }),
      signal: options?.signal,
    }),

  deletePoolQuestion: (id: string, expectedUpdatedAt: string, detachUnused = false) => {
    if (!detachUnused) {
      return api.deletePoolQuestion(id, expectedUpdatedAt);
    }
    const qs = new URLSearchParams({ expectedUpdatedAt, detachUnused: 'true' });
    return requestJson<void>(`/questions/${encodeURIComponent(id)}?${qs.toString()}`, {
      method: 'DELETE',
    });
  },
};
