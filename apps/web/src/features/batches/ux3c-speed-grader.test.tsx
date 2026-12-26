import { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { ApiError } from '@/lib/api';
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
  // CollapseMotion 测量高度时会还原滚动位置，jsdom 未实现 scrollTo。
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  api.me.mockResolvedValue({ id: 'teacher', role: 'teacher', prefs: {} });
  api.listPromptTemplates.mockResolvedValue([]);
  api.getBatch.mockResolvedValue({ id: 'batch', title: '数学', submissions });
  api.getBatchStats.mockResolvedValue([{ questionNo: '8', samples: submissions.map(({ label, results }) => ({
    ...results[0], label, resultId: results[0].id,
  })) }]);
  api.getSubmission.mockImplementation(async (id) => submissions.find((sub) => sub.id === id));
});

afterEach(() => vi.restoreAllMocks());

async function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter([
    { path: '/batches/:batchId/submissions/:submissionId', element: <SubmissionGradePage /> },
  ], { initialEntries: ['/batches/batch/submissions/s0'] });
  render(<AppProviders client={client}><RouterProvider router={router} /></AppProviders>);
  await screen.findByLabelText('第 8 题得分');
  expect(screen.queryByLabelText('同题学生胶片带')).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: '同题快判' }));
  return { client, router };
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

it.each([new Error('保存超时'), new ApiError(503, '服务暂不可用')])('保存失败保留草稿和版本，原地重试后跳过筛选外学生 %s', async (failure) => {
  api.patchResult.mockRejectedValueOnce(failure).mockResolvedValueOnce(saved);
  await open();
  fireEvent.click(button('仅存疑与失分'));
  fireEvent.click(button('满分'));
  key(' ');
  await screen.findByText(/保存失败/);
  expect(api.getSubmission).toHaveBeenCalledOnce();
  expect(screen.getByLabelText('本题得分')).toHaveValue(5);
  fireEvent.click(button('重试保存'));
  expect(api.patchResult).toHaveBeenNthCalledWith(2, 'r0', { score: 5, expectedUpdatedAt: saved.updatedAt });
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

const primary = [
  { stepId: 'a', step: '列式', score: 1, maxScore: 2, note: '' },
  { stepId: 'b', step: '求解', score: 1, maxScore: 3, note: '' },
];
const suggestion = [{ ...primary[1], score: 3 }, { ...primary[0], score: 2 }];
const row = {
  ...submissions[0].results[0], stepScores: primary,
  recheck: { status: 'pending', stepScores: suggestion, issues: [], comment: '', verdict: 'correct', score: 5, maxScore: 5 },
};

it('多处分歧按采分点裁定，全部选完才提交带版本的合并分数', async () => {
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

const v2 = '2026-12-25T00:01:00Z';
const v3 = '2026-12-25T00:02:00Z';
const conflict = new ApiError(409, '该题刚刚已在其他页面被修改，请刷新核对后再保存');
const latest = { ...saved, score: 4, verdict: 'partial', updatedAt: v2, comment: '补计过程分' };
const adopt = '采用服务器最新结果';
const overwrite = '确认复核并覆盖保存';
const server = () => screen.getByRole('region', { name: '服务器最新裁定' });
const draft = () => screen.getByRole('region', { name: '本地待保存草稿' });

function editScore() {
  const input = screen.getByLabelText('本题得分');
  fireEvent.change(input, { target: { value: '3.5' } });
  return input;
}

// 另一标签页写入会同时改变 GET 和 PATCH 版本检查的依据。
function versionedSubmission() {
  let current = submissions[0].results[0];
  api.getSubmission.mockImplementation(async (id) => id === 's0'
    ? { ...submissions[0], results: [current] } : submissions.find((sub) => sub.id === id));
  api.patchResult.mockImplementation(async (_, patch) => {
    if (patch.expectedUpdatedAt !== current.updatedAt) throw conflict;
    current = { ...current, ...patch, status: 'ok', updatedAt: '2026-12-25T00:03:00Z' };
    return current;
  });
  return (next: typeof current) => { current = next; };
}

it('409 自动刷新并对照分数、状态和评语，锁住快捷键和切生，采用最新后从 V2 继续编辑', async () => {
  const write = versionedSubmission();
  const { client } = await open();
  fireEvent.click(button('仅存疑与失分'));
  const input = editScore();
  write(latest);
  fireEvent.click(button('确认并下一位'));
  await screen.findByRole('button', { name: adopt });
  expect(api.getSubmission).toHaveBeenCalledTimes(2);
  expect(client.getQueryData(['submission', 's0'])).toMatchObject({ results: [latest] });
  expect(server()).toHaveTextContent('4 / 5 分');
  expect(server()).toHaveTextContent('已定分 · 部分分');
  expect(server()).toHaveTextContent('补计过程分');
  expect(draft()).toHaveTextContent('3.5 / 5 分');
  expect(input).toHaveValue(3.5);
  expect(button(/甲/)).toHaveTextContent('4/5');
  expect(button('仅存疑与失分')).toHaveAttribute('aria-pressed', 'true');
  expect(screen.queryByRole('button', { name: '重试保存' })).toBeNull();
  expect(screen.queryByRole('button', { name: '还原' })).toBeNull();
  for (const k of ['Enter', ' ', '5', 'ArrowRight']) key(k);
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.click(button('按生精审'));
  expect(button(/甲/)).toHaveAttribute('aria-current', 'true');
  expect(input).toHaveValue(3.5);
  expect(api.patchResult).toHaveBeenCalledOnce();
  expect(api.patchResult).toHaveBeenCalledWith('r0', { score: 3.5, expectedUpdatedAt: saved.updatedAt });

  fireEvent.click(button(adopt));
  expect(input).toHaveValue(4);
  expect(api.patchResult).toHaveBeenCalledOnce();
  fireEvent.click(button('零分'));
  fireEvent.click(button('还原'));
  expect(input).toHaveValue(4);
  editScore();
  fireEvent.click(button('确认并下一位'));
  expect(api.patchResult).toHaveBeenLastCalledWith('r0', { score: 3.5, expectedUpdatedAt: v2 });
  await waitFor(() => expect(button(/丙/)).toHaveAttribute('aria-current', 'true'));
});

it('连续两次 409 分别核对 V2、V3，筛选中满分仍留在当前人，显式覆盖成功才前进', async () => {
  const write = versionedSubmission();
  await open();
  fireEvent.click(button('仅存疑与失分'));
  editScore();
  write(latest);
  key('Enter');
  await screen.findByRole('button', { name: overwrite });
  write({ ...saved, updatedAt: v3, comment: '已核满分' });
  fireEvent.click(button(overwrite));
  await screen.findByText('已核满分');
  expect(api.patchResult).toHaveBeenNthCalledWith(2, 'r0', { score: 3.5, expectedUpdatedAt: v2 });
  expect(api.getSubmission).toHaveBeenCalledTimes(3);
  expect(button(/甲/)).toHaveAttribute('aria-current', 'true');
  expect(button(/甲/)).toHaveTextContent('5/5');
  expect(draft()).toHaveTextContent('3.5 / 5 分');
  key('Enter');
  expect(api.patchResult).toHaveBeenCalledTimes(2);
  fireEvent.click(button(overwrite));
  expect(api.patchResult).toHaveBeenNthCalledWith(3, 'r0', { score: 3.5, expectedUpdatedAt: v3 });
  await waitFor(() => expect(button(/丙/)).toHaveAttribute('aria-current', 'true'));
  expect(button('确认并下一位')).toBeEnabled();
  expect(screen.queryByRole('button', { name: overwrite })).toBeNull();
});

it.each(['读取失败', '重批中'])('409 后%s时可放弃草稿，恢复筛选和切生且不重复写入', async (reason) => {
  await open();
  api.patchResult.mockRejectedValueOnce(conflict);
  if (reason === '读取失败') api.getSubmission.mockRejectedValueOnce(new Error('读取超时'));
  else api.getSubmission.mockResolvedValueOnce({ ...submissions[0], status: 'grading' });
  editScore();
  fireEvent.click(button('确认并下一位'));
  await screen.findByText(/读取最新裁定失败/);
  expect(button('刷新最新裁定')).toBeEnabled();
  expect(screen.queryByRole('button', { name: adopt })).toBeNull();
  expect(screen.queryByRole('button', { name: overwrite })).toBeNull();
  expect(draft()).toHaveTextContent('3.5 / 5 分');
  fireEvent.click(button('放弃草稿'));
  expect(screen.queryByRole('region', { name: '本地待保存草稿' })).toBeNull();
  fireEvent.click(button('仅存疑与失分'));
  expect(strip().getAllByRole('button')).toHaveLength(2);
  fireEvent.click(button(/丙/));
  await waitFor(() => expect(screen.getByLabelText('本题得分')).toHaveValue(0));
  expect(button(/丙/)).toHaveAttribute('aria-current', 'true');
  expect(api.patchResult).toHaveBeenCalledOnce();
});

it('刷新失败或返回其他学生时只重试读取，保留原草稿和焦点，恢复后显式以 V2 覆盖', async () => {
  const write = versionedSubmission();
  await open();
  const input = editScore();
  write(latest);
  api.getSubmission.mockRejectedValueOnce(new Error('读取超时')).mockResolvedValueOnce(submissions[1]);
  fireEvent.keyDown(input, { key: 'Enter' });
  await screen.findByText(/读取最新裁定失败/);
  expect(document.activeElement).toContainElement(draft());
  expect(input).toHaveValue(3.5);
  expect(screen.queryByRole('button', { name: adopt })).toBeNull();
  fireEvent.click(button('刷新最新裁定'));
  await waitFor(() => expect(button('刷新最新裁定')).toBeEnabled());
  expect(input).toHaveValue(3.5);
  expect(screen.queryByRole('button', { name: overwrite })).toBeNull();
  key('Enter');
  fireEvent.click(button('刷新最新裁定'));
  await screen.findByRole('button', { name: overwrite });
  expect(api.patchResult).toHaveBeenCalledOnce();
  fireEvent.click(button(overwrite));
  expect(api.patchResult).toHaveBeenLastCalledWith('r0', { score: 3.5, expectedUpdatedAt: v2 });
  await screen.findByText('B');
});

it.each(['primary', 'recheck'])('复核冲突保留 %s 选择，显式核对后继续走 resolveRecheck', async (choice) => {
  api.getSubmission.mockResolvedValueOnce({ ...submissions[0], results: [row] })
    .mockResolvedValueOnce({ ...submissions[0], results: [{ ...row, updatedAt: v2, comment: '复核说明已更新' }] });
  api.resolveRecheck.mockRejectedValueOnce(conflict).mockResolvedValueOnce(saved);
  await open();
  fireEvent.click(button(choice === 'primary' ? /采纳主审/ : /采纳复核（/));
  await screen.findByRole('button', { name: overwrite });
  expect(server()).toHaveTextContent('复核待裁定');
  expect(draft()).toHaveTextContent(choice === 'primary' ? '采纳主审' : '采纳复核');
  expect(draft()).toHaveTextContent(choice === 'primary' ? '2 / 5 分' : '5 / 5 分');
  key('Enter');
  expect(api.resolveRecheck).toHaveBeenCalledOnce();
  expect(api.resolveRecheck).toHaveBeenCalledWith('r0', { choice, expectedUpdatedAt: row.updatedAt });
  fireEvent.click(button(overwrite));
  await screen.findByText('B');
  expect(api.resolveRecheck).toHaveBeenLastCalledWith('r0', { choice, expectedUpdatedAt: v2 });
  expect(api.patchResult).not.toHaveBeenCalled();
});

it('复核已由他人裁定时展示原选择与新状态，采用后清除旧 resolveRecheck 意图', async () => {
  const resolved = { ...latest, recheck: { ...row.recheck, status: 'adopted_primary' } };
  api.getSubmission.mockResolvedValueOnce({ ...submissions[0], results: [row] })
    .mockResolvedValueOnce({ ...submissions[0], results: [resolved] });
  api.resolveRecheck.mockRejectedValueOnce(conflict);
  api.patchResult.mockResolvedValueOnce(saved);
  await open();
  fireEvent.click(button(/采纳复核（/));
  await screen.findByText(/这次复核已结束/);
  expect(server()).toHaveTextContent('已采纳主审');
  expect(draft()).toHaveTextContent('采纳复核');
  expect(screen.queryByRole('button', { name: overwrite })).toBeNull();
  fireEvent.click(button(adopt));
  expect(screen.getByLabelText('本题得分')).toHaveValue(4);
  fireEvent.click(button('确认并下一位'));
  await screen.findByText('B');
  expect(api.resolveRecheck).toHaveBeenCalledOnce();
  expect(api.patchResult).toHaveBeenCalledWith('r0', { status: 'ok', expectedUpdatedAt: v2 });
});

it('新版 rubric 与采分点变化后展示合并草稿，采用最新后需重新裁定，禁止重放旧分歧', async () => {
  const updated = {
    ...row, updatedAt: v2, draftQuestion: { rubric: [{ id: 'c', step: '验算', points: 2, rule: '须代回原式' }] },
    stepScores: [{ ...primary[0], stepId: 'c', step: '验算' }, primary[1]],
    recheck: { ...row.recheck, stepScores: [suggestion[0], { ...suggestion[1], stepId: 'c', step: '验算' }] },
  };
  api.getSubmission.mockResolvedValueOnce({ ...submissions[0], results: [row] })
    .mockResolvedValueOnce({ ...submissions[0], results: [updated] });
  api.patchResult.mockRejectedValueOnce(conflict);
  api.resolveRecheck.mockResolvedValueOnce(saved);
  await open();
  fireEvent.click(button(/保留主审 1 . 2/));
  fireEvent.click(button(/采纳复核 3 . 3/));
  key('Enter');
  await screen.findByText(/采分点或评分规则已变更/);
  expect(server()).toHaveTextContent('须代回原式');
  expect(draft()).toHaveTextContent('4 / 5 分');
  expect(draft()).toHaveTextContent('列式');
  expect(draft()).toHaveTextContent('求解 3/3');
  expect(screen.queryByRole('button', { name: overwrite })).toBeNull();
  key('Enter');
  fireEvent.click(button(adopt));
  expect(button(/保留主审 1 . 2/)).toHaveAttribute('aria-pressed', 'false');
  fireEvent.click(button(/采纳复核（/));
  await screen.findByText('B');
  expect(api.patchResult).toHaveBeenCalledOnce();
  expect(api.resolveRecheck).toHaveBeenCalledWith('r0', { choice: 'recheck', expectedUpdatedAt: v2 });
});

it('草稿冻结 V1，后台更新不能解除冲突，覆盖只绑定核对面板当前显示的版本', async () => {
  const write = versionedSubmission();
  const { client } = await open();
  editScore();
  write(latest);
  await act(async () => { await client.refetchQueries({ queryKey: ['submission', 's0'] }); });
  key('Enter');
  await screen.findByRole('button', { name: overwrite });
  expect(api.patchResult).toHaveBeenCalledWith('r0', { score: 3.5, expectedUpdatedAt: saved.updatedAt });
  write({ ...latest, score: 3, updatedAt: v3, comment: '核对期间又有更新' });
  await act(async () => { await client.refetchQueries({ queryKey: ['submission', 's0'] }); });
  await screen.findByText('核对期间又有更新');
  expect(button(/甲/)).toHaveTextContent('3/5');
  expect(draft()).toHaveTextContent('3.5 / 5 分');
  key('Enter');
  expect(api.patchResult).toHaveBeenCalledOnce();
  fireEvent.click(button(overwrite));
  expect(api.patchResult).toHaveBeenLastCalledWith('r0', { score: 3.5, expectedUpdatedAt: v3 });
  await screen.findByText('B');
});

it('409 后读取到同一版本时禁止复用旧版本覆盖，手动刷新到新版本后才开放', async () => {
  api.patchResult.mockRejectedValueOnce(conflict);
  await open();
  editScore();
  key('Enter');
  await screen.findByText(conflict.message);
  expect(screen.queryByRole('button', { name: overwrite })).toBeNull();
  api.getSubmission.mockResolvedValueOnce({ ...submissions[0], results: [latest] });
  fireEvent.click(button('刷新最新裁定'));
  await screen.findByRole('button', { name: overwrite });
  expect(api.patchResult).toHaveBeenCalledOnce();
  expect(server()).toHaveTextContent('4 / 5 分');
});

it('确认放弃草稿切生后，迟到的冲突刷新不会污染新学生或锁住操作', async () => {
  const { router } = await open();
  let finish!: () => void;
  api.getSubmission.mockReturnValueOnce(new Promise((resolve) => {
    finish = () => resolve({ ...submissions[0], results: [latest] });
  }));
  api.patchResult.mockRejectedValueOnce(conflict);
  editScore();
  key('Enter');
  await screen.findByText(/正在读取最新裁定/);
  await act(async () => { await router.navigate('/batches/batch/submissions/s1'); });
  fireEvent.click(await screen.findByRole('button', { name: '放弃改动并跳转' }));
  await screen.findByText('B');
  await act(async () => finish());
  expect(button(/乙/)).toHaveAttribute('aria-current', 'true');
  expect(screen.getByLabelText('本题得分')).toHaveValue(5);
  expect(button('确认并下一位')).toBeEnabled();
  expect(screen.queryByText('补计过程分')).toBeNull();
});

it('同卷深链切题需确认放弃冲突草稿，切题后清除原题的快捷键和覆盖操作', async () => {
  const another = { ...saved, id: 'other', questionNo: '9', orderIndex: 1, score: 1 };
  api.getSubmission.mockResolvedValueOnce({ ...submissions[0], results: [submissions[0].results[0], another] })
    .mockResolvedValueOnce({ ...submissions[0], results: [latest, another] });
  api.patchResult.mockRejectedValueOnce(conflict);
  const { router } = await open();
  editScore();
  key('Enter');
  await screen.findByRole('button', { name: overwrite });
  await act(async () => { await router.navigate('/batches/batch/submissions/s0?resultId=other'); });
  fireEvent.click(await screen.findByRole('button', { name: '放弃改动并跳转' }));
  expect(await screen.findByLabelText('第 9 题得分')).toHaveValue('1');
  expect(screen.queryByRole('button', { name: overwrite })).toBeNull();
  expect(screen.queryByLabelText('同题学生胶片带')).toBeNull();
  expect(api.patchResult).toHaveBeenCalledOnce();
});

it('复核仍待裁定但建议内容已变更时，不能用原选择直接接受新建议', async () => {
  const revised = { ...row, updatedAt: v2, recheck: { ...row.recheck, score: 4, comment: '扣除一步' } };
  api.getSubmission.mockResolvedValueOnce({ ...submissions[0], results: [row] })
    .mockResolvedValueOnce({ ...submissions[0], results: [revised] });
  api.resolveRecheck.mockRejectedValueOnce(conflict);
  await open();
  fireEvent.click(button(/采纳复核（/));
  await screen.findByText(/复核建议已变更/);
  expect(server()).toHaveTextContent('扣除一步');
  expect(draft()).toHaveTextContent('5 / 5 分');
  expect(screen.queryByRole('button', { name: overwrite })).toBeNull();
  key('Enter');
  expect(api.resolveRecheck).toHaveBeenCalledOnce();
});

it('仅评语更新时可核对并保存原采分点组合，覆盖超时后仍绑定已核对的 V2', async () => {
  api.getSubmission.mockResolvedValueOnce({ ...submissions[0], results: [row] })
    .mockResolvedValueOnce({ ...submissions[0], results: [{ ...row, updatedAt: v2, comment: '核对列式' }] });
  api.patchResult.mockRejectedValueOnce(conflict).mockRejectedValueOnce(new Error('保存超时'))
    .mockResolvedValueOnce({ ...saved, score: 4, verdict: 'partial' });
  await open();
  fireEvent.click(button(/保留主审 1 . 2/));
  fireEvent.click(button(/采纳复核 3 . 3/));
  key('Enter');
  fireEvent.click(await screen.findByRole('button', { name: overwrite }));
  await screen.findByText(/保存超时/);
  key('Enter');
  expect(api.patchResult).toHaveBeenCalledTimes(2);
  expect(api.getSubmission).toHaveBeenCalledTimes(2);
  expect(draft()).toHaveTextContent('4 / 5 分');
  fireEvent.click(button(overwrite));
  await screen.findByText('B');
  const payload = { expectedUpdatedAt: v2, stepScores: [primary[0], suggestion[0]] };
  expect(api.patchResult).toHaveBeenNthCalledWith(2, 'r0', payload);
  expect(api.patchResult).toHaveBeenNthCalledWith(3, 'r0', payload);
});
