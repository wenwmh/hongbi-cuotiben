import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { api, ApiError } from '@/lib/api';
import type { QuestionForm } from './useQuestionForm';
import { useQuestionSave } from './useQuestionSave';

afterEach(() => vi.restoreAllMocks());

it('创建变式使用原题版本，避免误用较新的试卷行时间，412 后保留编辑快照', async () => {
  const original = { id: 'pool', updatedAt: '2026-10-01T00:00:00Z' };
  const question = {
    id: 'paper-item',
    questionId: 'pool',
    no: '1',
    answerLatex: '',
    updatedAt: '2026-10-02T00:00:00Z',
  };
  vi.spyOn(api, 'getPoolQuestion').mockResolvedValue(
    original as Awaited<ReturnType<typeof api.getPoolQuestion>>,
  );
  const patch = vi.spyOn(api, 'updatePoolQuestion').mockRejectedValue(new ApiError(412, 'stale'));
  const client = new QueryClient();
  const push = vi.fn();
  const applySavedQuestion = vi.fn();
  const form = {
    question,
    push,
    applySavedQuestion,
    queryClient: client,
    baseQuestionRef: { current: question },
    buildNormalizedDraft: () => ({ no: '1', answerLatex: '', editedFigureFields: new Set() }),
  } as unknown as QuestionForm;
  const hook = renderHook(() => useQuestionSave(form), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  await act(async () => {
    await expect(hook.result.current.forkVariantMutation.mutateAsync()).rejects.toMatchObject({
      status: 412,
    });
  });
  expect(patch).toHaveBeenCalledWith(
    'pool',
    expect.objectContaining({
      expectedUpdatedAt: original.updatedAt,
      editMode: 'fork_variant',
      rebindPaperItemId: 'paper-item',
    }),
  );
  expect(push).toHaveBeenCalledWith(expect.stringContaining('保留本地草稿'), 'error');
  expect(applySavedQuestion).not.toHaveBeenCalled();
  expect(form.baseQuestionRef.current).toBe(question);
});
