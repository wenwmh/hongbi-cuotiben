import { QueryClient } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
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

const choice = {
  id: 'r1', questionNo: '1', submissionId: 'sample', page: 1, orderIndex: 0,
  status: 'ok', verdict: 'wrong', studentAnswerLatex: '', selectedOption: 'B',
  score: 0, maxScore: 3, comment: '正确选项为 C。', answerSliceKey: 'ink',
  paperQuestion: { kind: 'choice', stemLatex: String.raw`解方程 $2x=6$。\nA. 1\nB. 2\nC. 3`, answerLatex: 'C' },
};

function open(results: object[]) {
  const summary = { id: 'sample', batchId: 'demo', label: '样卷', status: 'done', pageCount: 1, sourceFiles: [] };
  api.getBatch.mockResolvedValue({ id: 'demo', title: '数学', submissions: [summary] });
  api.getSubmission.mockImplementation(async () => structuredClone({ ...summary, results }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter initialEntries={['/batches/demo/submissions/sample?resultId=r1']}>
      <AppProviders client={client}>
        <Routes>
          <Route path="/batches/:batchId/submissions/:submissionId" element={<SubmissionGradePage />} />
        </Routes>
      </AppProviders>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  api.me.mockResolvedValue({ id: 'demo', role: 'teacher', prefs: {} });
  api.getBatchStats.mockResolvedValue([]);
  api.listPapers.mockResolvedValue([]);
  api.listPromptTemplates.mockResolvedValue([]);
});

it('清晰错选只显示作答，按需加载切片并保留重框；涂改题直接展示疑点和原卷', async () => {
  const user = userEvent.setup();
  open([choice, { ...choice, id: 'r2', questionNo: '2', orderIndex: 1, status: 'needs_review', comment: 'B 处有涂改' }]);
  await user.click(await screen.findByRole('button', { name: '整卷列表' }));
  const clear = within((await screen.findByText('第 1 题')).closest('article')!);
  const review = within(screen.getByText('第 2 题').closest('article')!);
  expect(clear.getByText('B')).toBeVisible();
  expect(clear.queryByAltText(/学生原卷/)).toBeNull();
  expect(review.getByText('B 处有涂改')).toBeVisible();
  expect(review.getByAltText(/学生原卷/)).toHaveAttribute('src', '/api/results/r2/slice?v=ink');
  const toggle = clear.getByRole('button', { name: '查看原卷切片' });
  toggle.focus();
  await user.keyboard('{Enter}');
  expect(clear.getByAltText(/学生原卷/)).toHaveAttribute('src', '/api/results/r1/slice?v=ink');
  expect(clear.getByRole('button', { name: '重框切片' })).toBeInTheDocument();
});

it('仅有过程时直接展示第一步，不重复单步抄录', async () => {
  open([{ ...choice, paperQuestion: null, selectedOption: null, studentSteps: ['移项得 2x=6'] }]);
  expect(await screen.findByText('移项得 2x=6')).toBeVisible();
  expect(screen.queryByRole('button', { name: /AI 抄录/ })).toBeNull();
});

it('过程分默认收起，同义备注只读一次，失败后切换和失焦均保留输入，显式重试单步保存', async () => {
  const user = userEvent.setup();
  const row = {
    ...choice, paperQuestion: null, selectedOption: null, studentAnswerLatex: 'x=2',
    stepScores: [{ stepId: 's', step: '代入检验', note: '代入检验。', score: 0, maxScore: 3 }],
  };
  api.patchResult.mockRejectedValueOnce(new Error('保存失败')).mockImplementationOnce(async () => {
    row.stepScores[0].score = row.score = 1.5;
    return structuredClone(row);
  });
  open([row]);
  const toggle = await screen.findByRole('button', { name: /过程分/ });
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByLabelText('第 1 题步骤 1 得分')).toBeNull();
  toggle.focus();
  await user.keyboard(' ');
  expect(screen.getByText(/代入检验/)).toBeInTheDocument();
  const input = screen.getByLabelText('第 1 题步骤 1 得分');
  await user.clear(input);
  await user.keyboard('1.5');
  expect(input).toHaveValue('1.5');
  await user.keyboard('{Enter}');
  await waitFor(() => expect(api.patchResult).toHaveBeenCalledTimes(1));
  await screen.findByRole('button', { name: '重试保存' });
  expect(input).toHaveFocus();
  toggle.focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(input).not.toBeInTheDocument());
  expect(toggle).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(screen.getByLabelText('第 1 题步骤 1 得分')).toHaveValue('1.5');
  expect(api.patchResult).toHaveBeenCalledTimes(1);
  screen.getByRole('button', { name: '重试保存' }).focus();
  await user.keyboard('{Enter}');
  await screen.findByText('合计 1.5 / 3 分');
  expect(api.patchResult).toHaveBeenCalledTimes(2);
  expect(api.patchResult).toHaveBeenLastCalledWith('r1', { stepScoreUpdate: { stepId: 's', score: 1.5 } });
  expect(screen.getByLabelText('第 1 题步骤 1 得分')).toHaveFocus();
});
