import { QueryClient } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { SubmissionGradePage } from './SubmissionGradePage';

const api = vi.hoisted(() => ({
  me: vi.fn(), getBatch: vi.fn(), getSubmission: vi.fn(), getBatchStats: vi.fn(),
  patchResult: vi.fn(), listPromptTemplates: vi.fn(), listPapers: vi.fn(),
}));
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return { ...actual, api: { ...actual.api, ...api } };
});

const make = (id: string, questionNo: string, orderIndex: number) => ({
  id, submissionId: 's1', questionNo, orderIndex, page: orderIndex + 1, pages: [orderIndex + 1],
  anchorY: 100, score: 0, maxScore: 3, status: 'needs_review', verdict: 'review',
  comment: '', studentSteps: [], teacherOverridden: false, updatedAt: '2026-01-01T00:00:00Z',
  paperQuestion: null, stepScores: [{ stepId: `step-${id}`, step: '列式', note: '', score: 0, maxScore: 3 }],
});

beforeEach(() => {
  vi.resetAllMocks();
  api.me.mockResolvedValue({ id: 'teacher', role: 'teacher', prefs: {} });
  api.getBatchStats.mockResolvedValue([]);
  api.listPapers.mockResolvedValue([]);
  api.listPromptTemplates.mockResolvedValue([]);
});

it.each([
  ['c', { verdict: 'correct', score: 3 }],
  ['w', { verdict: 'wrong', score: 0 }],
] as const)('聚焦第二题过程分并展开后按 %s，只对焦点当前题发一次 PATCH', async (key, body) => {
  const user = userEvent.setup();
  const r1 = make('r1', '1', 0);
  const r2 = make('r2', '2', 1);
  const submission = {
    id: 's1', batchId: 'b1', label: '匿名样卷', status: 'done', pageCount: 2,
    sourceFiles: [], totalScore: 0, maxScore: 6, needsReviewCount: 2, results: [r1, r2],
  };
  api.getBatch.mockResolvedValue({
    id: 'b1', title: '匿名测试', ownerId: 'teacher',
    submissions: [{ ...submission, results: undefined }],
  });
  api.getSubmission.mockResolvedValue(structuredClone(submission));
  api.patchResult.mockImplementation(async (id: string, patch: Record<string, unknown>) => ({
    ...(id === 'r1' ? r1 : r2), ...patch, status: 'ok', updatedAt: '2026-01-02T00:00:00Z',
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter initialEntries={['/batches/b1/submissions/s1?resultId=r1']}>
      <AppProviders client={client}>
        <Routes>
          <Route path="/batches/:batchId/submissions/:submissionId" element={<SubmissionGradePage />} />
        </Routes>
      </AppProviders>
    </MemoryRouter>,
  );

  await user.click(await screen.findByRole('button', { name: '整卷列表' }));
  await screen.findByLabelText('第 2 题得分');
  await waitFor(() => expect(document.querySelector('[data-result-id="r1"][aria-current="true"]')).toBeTruthy());
  const processTrigger = screen.getAllByRole('button', { name: /过程分/ })
    .find((button) => button.closest('[data-result-id="r2"]'))!;
  processTrigger.focus();
  await waitFor(() => expect(document.querySelector('[data-result-id="r2"][aria-current="true"]')).toBeTruthy());
  await user.keyboard('{Enter}');
  expect(processTrigger).toHaveAttribute('aria-expanded', 'true');
  expect(processTrigger).toHaveFocus();
  expect(document.querySelector('[data-result-id="r2"][aria-current="true"]')).toBeTruthy();
  fireEvent.keyDown(window, { key });

  await waitFor(() => expect(api.patchResult).toHaveBeenCalledTimes(1));
  expect(api.patchResult).toHaveBeenCalledWith('r2', body);
  expect(api.patchResult.mock.calls).toHaveLength(1);
});

it('过程分按钮仅按 Enter 或 Space 展开时不提交评分', async () => {
  const user = userEvent.setup();
  const r1 = make('r1', '1', 0);
  const r2 = make('r2', '2', 1);
  const submission = {
    id: 's1', batchId: 'b1', label: '匿名样卷', status: 'done', pageCount: 2,
    sourceFiles: [], totalScore: 0, maxScore: 6, needsReviewCount: 2, results: [r1, r2],
  };
  api.getBatch.mockResolvedValue({
    id: 'b1', title: '匿名测试', ownerId: 'teacher',
    submissions: [{ ...submission, results: undefined }],
  });
  api.getSubmission.mockResolvedValue(structuredClone(submission));
  render(
    <MemoryRouter initialEntries={['/batches/b1/submissions/s1?resultId=r1']}>
      <AppProviders client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Routes>
          <Route path="/batches/:batchId/submissions/:submissionId" element={<SubmissionGradePage />} />
        </Routes>
      </AppProviders>
    </MemoryRouter>,
  );

  await user.click(await screen.findByRole('button', { name: '整卷列表' }));
  await screen.findByLabelText('第 2 题得分');
  const trigger = screen.getAllByRole('button', { name: /过程分/ })
    .find((button) => button.closest('[data-result-id="r2"]'))!;
  trigger.focus();
  await user.keyboard('{Enter}');
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  expect(trigger).toHaveFocus();
  expect(document.querySelector('[data-result-id="r2"][aria-current="true"]')).toBeTruthy();

  await user.keyboard(' ');
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  expect(trigger).toHaveFocus();
  expect(api.patchResult).not.toHaveBeenCalled();
});

it('离题期间失败的步骤分重试成功后收起无草稿旧明细，焦点留在当前题', async () => {
  const user = userEvent.setup();
  const r1 = make('r1', '1', 0);
  const r2 = make('r2', '2', 1);
  const r3 = {
    ...make('r3', '3', 2),
    status: 'ok',
    score: 3.5,
    maxScore: 8,
    stepScores: [
      { stepId: 's3a', step: '整理条件', score: 2, maxScore: 4 },
      { stepId: 's3b', step: '求出结果', score: 1.5, maxScore: 4 },
    ],
  };
  const submission = {
    id: 's1', batchId: 'b1', label: '匿名样卷', status: 'done', pageCount: 3,
    sourceFiles: [], totalScore: 3.5, maxScore: 14, needsReviewCount: 2, results: [r1, r2, r3],
  };
  api.getBatch.mockResolvedValue({
    id: 'b1', title: '匿名测试', ownerId: 'teacher',
    submissions: [{ ...submission, results: undefined }],
  });
  api.getSubmission.mockResolvedValue(structuredClone(submission));
  let resolveRetry!: (result: typeof r3) => void;
  api.patchResult.mockRejectedValueOnce(new Error('匿名模拟 503'))
    .mockReturnValueOnce(new Promise<typeof r3>((resolve) => { resolveRetry = resolve; }));
  render(
    <MemoryRouter initialEntries={['/batches/b1/submissions/s1?filter=all&resultId=r3']}>
      <AppProviders client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Routes>
          <Route path="/batches/:batchId/submissions/:submissionId" element={<SubmissionGradePage />} />
        </Routes>
      </AppProviders>
    </MemoryRouter>,
  );

  await user.click(await screen.findByRole('button', { name: '整卷列表' }));
  const processTrigger = (await screen.findAllByRole('button', { name: /过程分/ }))
    .find((button) => button.closest('[data-result-id="r3"]'))!;
  await user.click(processTrigger);
  const score = await screen.findByLabelText('第 3 题步骤 1 得分');
  fireEvent.change(score, { target: { value: '1.5' } });
  score.focus();
  fireEvent.keyDown(score, { key: 'Enter' });
  await screen.findByRole('button', { name: '重试保存' });
  expect(api.patchResult).toHaveBeenCalledTimes(1);

  fireEvent.keyDown(window, { key: 'ArrowUp', altKey: true });
  await waitFor(() => expect(document.querySelector('[data-result-id="r2"][aria-current="true"]')).toBeTruthy());
  fireEvent.keyDown(window, { key: 'ArrowDown', altKey: true });
  await waitFor(() => expect(document.querySelector('[data-result-id="r3"][aria-current="true"]')).toBeTruthy());

  const retry = screen.getByRole('button', { name: '重试保存' });
  retry.focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(api.patchResult).toHaveBeenCalledTimes(2));
  fireEvent.keyDown(window, { key: 'ArrowUp', altKey: true });
  await waitFor(() => expect(document.querySelector('[data-result-id="r2"][aria-current="true"]')).toBeTruthy());
  resolveRetry({ ...r3, score: 3.5, stepScores: [
    { stepId: 's3a', step: '整理条件', score: 1.5, maxScore: 4 },
    { stepId: 's3b', step: '求出结果', score: 2, maxScore: 4 },
  ], updatedAt: '2026-01-02T00:00:00Z' });

  await waitFor(() => {
    const trigger = [...document.querySelectorAll<HTMLButtonElement>('[data-result-id="r3"] button[aria-expanded]')]
      .find((button) => button.textContent?.includes('过程分'));
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });
  expect(document.querySelector('[data-result-id="r2"][aria-current="true"]')).toBeTruthy();
  expect(api.patchResult.mock.calls).toEqual([
    ['r3', { stepScoreUpdate: { stepId: 's3a', score: 1.5 } }],
    ['r3', { stepScoreUpdate: { stepId: 's3a', score: 1.5 } }],
  ]);
});
