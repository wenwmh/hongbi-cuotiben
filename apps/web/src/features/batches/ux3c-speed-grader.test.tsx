import { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { SubmissionGradePage } from './SubmissionGradePage';

const api = vi.hoisted(() => ({
  me: vi.fn(), getBatch: vi.fn(), getSubmission: vi.fn(), listPromptTemplates: vi.fn(),
  getBatchStats: vi.fn(), patchResult: vi.fn(), resolveRecheck: vi.fn(),
}));
vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof import('@/lib/api')>();
  return { ...actual, api: { ...actual.api, ...api } };
});

const submissions = ['甲', '乙', '丙'].map((label, index) => {
  const id = 's' + index;
  const score = [2, 5, 0][index];
  return {
    id, label, batchId: 'batch', totalScore: score, maxScore: 5, pageCount: 3,
    status: 'done', needsReviewCount: index === 0 ? 1 : 0, sourceFiles: [],
    results: [{
      id: 'r' + index, submissionId: id, questionNo: '8', orderIndex: 0, page: 2, pages: [2],
      score, maxScore: 5, status: index === 0 ? 'needs_review' : 'ok',
      verdict: ['partial', 'correct', 'wrong'][index], studentAnswerLatex: ['x=2', 'B', 'x=0'][index],
      answerSliceKey: index === 0 ? 'slice' : null, comment: '', updatedAt: '2026-12-25T00:00:00Z',
    }],
  };
});
const saved = { ...submissions[0].results[0], score: 5, verdict: 'correct', status: 'ok', teacherOverridden: true };
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const strip = () => within(screen.getByRole('navigation', { name: '同题学生胶片带' }));
const key = (key: string) => fireEvent.keyDown(window, { key });

beforeEach(() => {
  vi.resetAllMocks();
  api.me.mockResolvedValue({ id: 'teacher', role: 'teacher', prefs: {} });
  api.listPromptTemplates.mockResolvedValue([]);
  api.getBatch.mockResolvedValue({ id: 'batch', title: '数学', submissions });
  api.getBatchStats.mockResolvedValue([{ questionNo: '8', samples: submissions.map(({ label, results }) => ({
    ...results[0], label, resultId: results[0].id,
  })) }]);
  api.getSubmission.mockImplementation(async (id) => submissions.find((sub) => sub.id === id));
});

async function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter([
    { path: '/batches/:batchId/submissions/:submissionId', element: <SubmissionGradePage /> },
  ], { initialEntries: ['/batches/batch/submissions/s0'] });
  render(<AppProviders client={client}><RouterProvider router={router} /></AppProviders>);
  await screen.findByLabelText('第 8 题得分');
  expect(screen.queryByLabelText('同题学生胶片带')).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: '同题快判' }));
}

it('按生默认，快判对照原卷、筛选与跳转，退出保留当前人和题', async () => {
  await open();
  expect(screen.getByAltText('原卷作答切片')).toBeVisible();
  fireEvent.click(button('对照原卷整页'));
  expect(screen.getByAltText('原卷第 2 页')).toBeVisible();
  fireEvent.click(button('仅存疑与失分'));
  expect(strip().getAllByRole('button')).toHaveLength(2);
  expect(strip().queryByText('乙')).toBeNull();
  fireEvent.click(button('全部'));
  fireEvent.click(strip().getByText('乙'));
  await screen.findByText('B');
  expect(button(/乙/)).toHaveAttribute('aria-current', 'true');
  key('ArrowRight');
  await waitFor(() => expect(screen.getByLabelText('本题得分')).toHaveValue(0));
  fireEvent.click(button('按生精审'));
  await waitFor(() => expect(screen.queryByLabelText('同题学生胶片带')).toBeNull());
  expect(screen.getByText('丙')).toBeVisible();
  expect(await screen.findByLabelText('第 8 题得分')).toHaveValue('0');
});

it('聚焦输入时禁用快键，改分草稿拦截切生，确认期间锁定，成功更新胶片与剩余数', async () => {
  let finish!: (value: typeof saved) => void;
  api.patchResult.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  await open();
  const input = screen.getByLabelText('本题得分');
  input.focus();
  for (const k of ['Enter', ' ', '4', 'ArrowRight']) key(k);
  expect(input).toHaveValue(2);
  expect(api.patchResult).not.toHaveBeenCalled();
  input.blur();
  key('5');
  fireEvent.click(button(/丙/));
  fireEvent.click(button('按生精审'));
  expect(screen.getByText('请先确认改分或还原草稿')).toBeVisible();
  expect(input).toHaveValue(5);
  expect(button(/甲/)).toHaveAttribute('aria-current', 'true');
  key('Enter');
  key(' ');
  fireEvent.click(button(/丙/));
  expect(api.patchResult).toHaveBeenCalledTimes(1);
  expect(api.patchResult).toHaveBeenCalledWith('r0', { score: 5, expectedUpdatedAt: saved.updatedAt });
  await act(async () => finish(saved));
  await screen.findByText('B');
  expect(button(/甲/)).toHaveTextContent('5/5');
  expect(screen.getByText('剩余 2 / 3 位')).toBeVisible();
  expect(button('确认并下一位')).toBeEnabled();
});

it('得分框输入小数后按 Enter 只确认一次并跳到下一位，输入法和空格不提交', async () => {
  api.patchResult.mockResolvedValueOnce({ ...saved, score: 3.5 });
  await open();
  const input = screen.getByLabelText('本题得分');
  input.focus();
  fireEvent.change(input, { target: { value: '3.5' } });
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  for (const key of [' ', '3', '.']) fireEvent.keyDown(input, { key });
  expect(api.patchResult).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: 'Enter' });
  await screen.findByText('B');
  expect(api.patchResult).toHaveBeenCalledOnce();
  expect(api.patchResult).toHaveBeenCalledWith('r0', { score: 3.5, expectedUpdatedAt: saved.updatedAt });
  expect(button(/乙/)).toHaveAttribute('aria-current', 'true');
});

it('空格保存失败保留草稿，原地重试后跳过筛选外学生', async () => {
  api.patchResult.mockRejectedValueOnce(new Error('保存超时')).mockResolvedValueOnce(saved);
  await open();
  fireEvent.click(button('仅存疑与失分'));
  fireEvent.click(button('满分'));
  key(' ');
  await screen.findByText(/保存超时/);
  expect(screen.getByLabelText('本题得分')).toHaveValue(5);
  fireEvent.click(button('重试保存'));
  await waitFor(() => expect(screen.getByLabelText('本题得分')).toHaveValue(0));
  expect(button(/丙/)).toHaveAttribute('aria-current', 'true');
  expect(strip().queryByText('甲')).toBeNull();
});

it('快速切生后较晚返回的旧卷不替换当前证据', async () => {
  await open();
  let finish!: () => void;
  api.getSubmission.mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve(submissions[1]); }));
  fireEvent.click(button(/乙/));
  await waitFor(() => expect(api.getSubmission).toHaveBeenCalledWith('s1'));
  fireEvent.click(button(/丙/));
  await waitFor(() => expect(screen.getByLabelText('本题得分')).toHaveValue(0));
  await act(async () => finish());
  expect(screen.queryByText('B')).toBeNull();
  expect(button(/丙/)).toHaveAttribute('aria-current', 'true');
});

it('多处分歧按采分点裁定，全部选完才提交带版本的合并分数', async () => {
  const primary = [
    { stepId: 'a', step: '列式', score: 1, maxScore: 2, note: '' },
    { stepId: 'b', step: '求解', score: 1, maxScore: 3, note: '' },
  ];
  const suggestion = [{ ...primary[1], score: 3 }, { ...primary[0], score: 2 }];
  const row = {
    ...submissions[0].results[0], stepScores: primary,
    recheck: { status: 'pending', stepScores: suggestion, issues: [], comment: '', verdict: 'correct', score: 5, maxScore: 5 },
  };
  api.getSubmission.mockResolvedValueOnce({ ...submissions[0], results: [row] });
  api.patchResult.mockResolvedValueOnce({ ...saved, score: 4, verdict: 'partial' });
  await open();
  fireEvent.click(button(/保留主审 1 . 2/));
  key('Enter');
  expect(api.patchResult).not.toHaveBeenCalled();
  fireEvent.click(button(/采纳复核 3 . 3/));
  key('Enter');
  await screen.findByText('B');
  expect(api.patchResult).toHaveBeenCalledWith('r0', {
    expectedUpdatedAt: row.updatedAt, stepScores: [primary[0], suggestion[0]],
  });
});
