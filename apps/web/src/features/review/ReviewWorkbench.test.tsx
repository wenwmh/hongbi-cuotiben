import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api';
import { ReviewWorkbench } from './ReviewWorkbench';
import { retryIncompleteRechecks } from '@/lib/reviewStateApi';

const api = vi.hoisted(() => ({
  generateBatchSummary: vi.fn(), listClasses: vi.fn(), getBatch: vi.fn(), getSubmission: vi.fn(), me: vi.fn(),
  patchResult: vi.fn(), resolveRecheck: vi.fn(), getLastUndoToken: vi.fn(), undoResult: vi.fn(),
}));
const assignmentsApi = vi.hoisted(() => ({ listAssignments: vi.fn(), getAssignment: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api')>();
  return { ...original, api: { ...original.api, ...api } };
});
vi.mock('@/lib/reviewStateApi', () => ({ retryIncompleteRechecks: vi.fn() }));
vi.mock('@/lib/assignmentsApi', () => ({ assignmentsApi }));

function paper(number: number, overrides = {}) {
  const id = 's' + number;
  return {
    id, label: '学生' + number, batchId: 'b', pageCount: 1, status: 'done', needsReviewCount: 1,
    results: [{
      id: 'r' + number, submissionId: id, questionNo: String(number), orderIndex: number, page: 1,
      status: 'needs_review', score: 2, maxScore: 4, verdict: 'partial', updatedAt: 'v1',
      comment: '读数分歧', stepScores: [{ step: '推导', maxScore: 4, score: 2 }], ...overrides,
    }],
  };
}
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const fill = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const warning = '后台快照已更新，请核对最新分数后重新确认';

async function openReview(overrides = {}, classId: string | null = null, loading = false) {
  const submissions = [paper(1, overrides), paper(2)];
  if (loading) submissions[0].pageCount = 4;
  const batch = { id: 'b', classId, submissions, published: false };
  api.getBatch.mockResolvedValue(batch);
  api.getSubmission.mockImplementation(async (id: string) => submissions.find((item) => item.id === id));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter([
    { path: '/batches/b/review', element: <ReviewWorkbench batchId="b" /> },
    { path: '*', element: <div>已离开</div> },
  ], { initialEntries: ['/batches/b/review'] });
  render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>);
  const image = await screen.findByAltText(/学生1 · 原卷/);
  if (loading) return { client, router, submissions, batch };
  fireEvent.load(image);
  await waitFor(() => expect(button(/手动判分/)).toBeEnabled());
  return { client, router, submissions, batch };
}

beforeEach(() => {
  vi.resetAllMocks();
  api.listClasses.mockResolvedValue([{ id: 'class', name: '三班' }]);
  api.me.mockResolvedValue({ id: 'teacher', role: 'teacher' });
  assignmentsApi.listAssignments.mockResolvedValue([]);
});

describe('复核队列与判分面板', () => {
  // @regression HB-REG-REAL-E2E-20261229
  it('无分值题 Y 保留明确初审，M 可直接选择半对', async () => {
    await openReview({ score: 0, maxScore: 0, verdict: 'wrong', stepScores: [] });
    expect(button(/确认：✕ 错误 Y/)).toBeEnabled();
    fireEvent.keyDown(window, { key: 'm' });
    expect(screen.queryByRole('spinbutton')).toBeNull();
    fill('评语', '检查单位');
    api.patchResult.mockReturnValue(new Promise(() => {}));
    click('△ 半对');
    await waitFor(() => expect(api.patchResult).toHaveBeenCalledWith('r1', {
      score: 0, verdict: 'partial', comment: '检查单位', expectedUpdatedAt: 'v1',
    }));
  });

  // @regression HB-REG-REAL-E2E-20261229
  it('掌握度复核保留已定案小问，待核小问必须显式裁决', async () => {
    await openReview({ score: null, maxScore: 0, verdict: 'review', stepScores: [], partResults: [
      { partNo: '①', score: 0, maxScore: 0, verdict: 'wrong' },
      { partNo: '②', score: null, maxScore: 0, verdict: 'review' },
    ] });
    click(/手动判分/);
    expect(screen.queryByText('提交各小问判定')).toBeNull();
    const partSelect = screen.getByRole('combobox', { name: '② 掌握情况' });
    fireEvent.pointerDown(partSelect, { button: 0, ctrlKey: false });
    fireEvent.click(partSelect);
    fireEvent.click(await screen.findByRole('option', { name: /正确/ }));
    api.patchResult.mockReturnValue(new Promise(() => {}));
    click('提交各小问判定');
    await waitFor(() => expect(api.patchResult).toHaveBeenCalledWith('r1', expect.objectContaining({
      score: 0, partResults: [
        expect.objectContaining({ verdict: 'wrong', score: 0 }), expect.objectContaining({ verdict: 'correct', score: 0 }),
      ],
    })));
  });

  it.each(['当 P 在边上时', '，当 P 在边上时'])('参考答案与解析分段，去除开头的分隔逗号：%s', async (analysisLatex) => {
    await openReview({ draftQuestion: { stemLatex: '选择正确的结论', answerLatex: 'B', analysisLatex } });
    click(/原题与参考答案/);
    const answer = screen.getByText('参考答案').parentElement!;
    const analysis = screen.getByText('解析').parentElement!;
    expect(answer).toHaveTextContent(/^参考答案B$/);
    expect(answer.nextElementSibling).toBe(analysis);
    expect(analysis).toHaveTextContent(/^解析当 P 在边上时$/);
  });

  it('空规则只提供整题改分，初审零分明确显示在确认键上', async () => {
    await openReview({ score: 0, maxScore: 5, verdict: 'wrong', stepScores: [], partResults: [],
      paperQuestion: { rubric: [{ id: '', step: '', points: 0 }] } });
    expect(screen.getByText('暂无分步依据 · 整题 5 分')).toBeVisible();
    expect(screen.queryByText('逐项调分')).toBeNull();
    expect(screen.queryByText(/— \/ 0 分/)).toBeNull();
    expect(button('是，给 0 分 Y')).toBeEnabled();
    click(/手动判分/);
    fill(/手填得分/, '2.5');
    expect(button('提交手动判分')).toBeEnabled();
    expect(screen.getAllByRole('spinbutton')).toHaveLength(1);
  });

  it('Y 键提交按钮明示的初审分值', async () => {
    await openReview({ score: 1.5 });
    expect(button('是，给 1.5 分 Y')).toBeEnabled();
    api.patchResult.mockReturnValue(new Promise(() => {}));
    fireEvent.keyDown(window, { key: 'y' });
    await waitFor(() => expect(api.patchResult).toHaveBeenCalledWith('r1', expect.objectContaining({ score: 1.5 })));
  });

  it('题项、筛选、模式、离开链接和刷新均保护手填草稿，明确放弃后同题切模式清空输入', async () => {
    const { router } = await openReview();
    click(/手动判分/);
    fill(/手填得分/, '3.25');
    fill('评语', '保留推导');
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    for (const target of [
      button(/Q2/), button(/^读数分歧/), button('按学生整卷'),
      screen.getByText('返回案头'), screen.getByText('整卷精修'),
    ]) {
      fireEvent.click(target);
      expect(await screen.findByRole('alertdialog')).toHaveTextContent('未保存');
      click('继续编辑');
      expect(screen.getByLabelText('评语')).toHaveValue('保留推导');
      expect(screen.getByLabelText(/手填得分/)).toHaveValue(3.25);
      expect(router.state.location.search).toBe('');
    }
    click('按学生整卷');
    click('放弃草稿并离开');
    await waitFor(() => expect(router.state.location.search).toContain('mode=student'));
    expect(screen.queryByLabelText('评语')).toBeNull();
    expect(api.patchResult).not.toHaveBeenCalled();
  });

  it('更新版本保留逐项分与评语，核对后使用新版时间戳并无拦截切到下一题', async () => {
    const { client, submissions, router } = await openReview();
    click('逐项调分');
    fill('推导', '3.5');
    fill('评语', '推导完整');
    const latest = paper(1, { score: 1, updatedAt: 'v2' });
    act(() => { client.setQueryData(['submission', 's1'], latest); });
    expect(await screen.findByText(warning)).toBeVisible();
    expect(screen.getByText(/最新得分为 1/)).toBeVisible();
    expect(screen.getByLabelText('推导')).toHaveValue(3.5);
    expect(screen.getByLabelText('评语')).toHaveValue('推导完整');
    expect(screen.queryByText(/按调整分提交/)).toBeNull();
    click('已核对，保留草稿');
    const updated = { ...latest.results[0], score: 3.5, status: 'ok', updatedAt: 'v3' };
    api.patchResult.mockImplementation(async () => {
      submissions[0] = { ...latest, results: [updated], needsReviewCount: 0 };
      return updated;
    });
    click(/按调整分提交/);
    await waitFor(() => expect(router.state.location.search).toContain('resultId=r2'));
    expect(api.patchResult).toHaveBeenCalledWith('r1', expect.objectContaining({
      score: 3.5, comment: '推导完整', expectedUpdatedAt: 'v2',
    }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('409 后重新读取快照，保留手填得分并要求核对', async () => {
    const { submissions } = await openReview();
    api.patchResult.mockImplementation(async () => {
      submissions[0] = paper(1, { updatedAt: 'v2', score: 3 });
      throw new ApiError(409, 'conflict');
    });
    click(/手动判分/);
    fill(/手填得分/, '1.75');
    fill('评语', '核对单位');
    click('提交手动判分');
    expect(await screen.findByText(warning)).toBeVisible();
    await screen.findByText(/最新得分为 3/);
    expect(screen.queryByText('提交手动判分')).toBeNull();
    click('已核对，保留草稿');
    expect(screen.getByLabelText(/手填得分/)).toHaveValue(1.75);
    expect(screen.getByLabelText('评语')).toHaveValue('核对单位');
    expect(api.patchResult).toHaveBeenCalledOnce();
  });

  it('同名采分点身份变化时不能把旧分数套用到新点位', async () => {
    const { client } = await openReview();
    click('逐项调分');
    fill('推导', '2.5');
    const latest = paper(1, {
      updatedAt: 'v2', stepScores: [{ stepId: 'new', step: '推导', maxScore: 4, score: 1 }],
    });
    act(() => { client.setQueryData(['submission', 's1'], latest); });
    expect(await screen.findByText(/采分点已变化/)).toBeVisible();
    expect(screen.queryByText('已核对，保留草稿')).toBeNull();
    expect(screen.getByLabelText('推导')).toHaveValue(2.5);
    click('放弃草稿');
    click('逐项调分');
    expect(screen.getByLabelText('推导')).toHaveValue(1);
  });

  it('后台移出当前任务也保留草稿，不能把分数写到下一张卷', async () => {
    const { client, batch } = await openReview();
    click('逐项调分');
    fill('推导', '1.5');
    act(() => { client.setQueryData(['batch', 'b'], { ...batch, submissions: [] }); });
    expect(await screen.findByText(warning)).toBeVisible();
    expect(screen.getByLabelText('推导')).toHaveValue(1.5);
    expect(screen.queryByText(/按调整分提交/)).toBeNull();
    expect(screen.queryByText('已完成全部裁决')).toBeNull();
  });

  it('暂挂只归入全部和暂挂，点击撤销和 Z 都在确认后才回退', async () => {
    await openReview();
    click(/^暂挂 S/);
    fireEvent.load(await screen.findByAltText(/学生2 · 原卷/));
    expect(button(/^暂挂 1/)).toBeEnabled();
    expect(button(/^读数分歧 1/)).toBeEnabled();
    expect(button(/^全部 2/)).toBeEnabled();
    click('逐项调分');
    fill('推导', '2.5');
    fireEvent.keyDown(window, { key: 'z' });
    click('继续编辑');
    expect(screen.getByLabelText('推导')).toHaveValue(2.5);
    click(/^撤销/);
    click('放弃草稿并撤销');
    await screen.findByAltText(/学生1 · 原卷/);
    expect(button(/^暂挂 0/)).toBeDisabled();
    expect(button(/^读数分歧 2/)).toBeEnabled();
  });

  it('撤销跟随上一笔的学生返还状态，当前学生仍可编辑', async () => {
    const row = { submissionId: 's1', state: 'graded', returnedAt: null };
    const detail = { id: 'a', batchId: 'b', counts: { gradingCount: 0 }, roster: [row] };
    assignmentsApi.listAssignments.mockResolvedValue([detail]);
    assignmentsApi.getAssignment.mockResolvedValue(detail);
    const { client } = await openReview({}, 'class');
    click(/^暂挂 S/);
    await screen.findByAltText(/学生2 · 原卷/);
    await waitFor(() => expect(button(/^撤销/)).toBeEnabled());
    act(() => { client.setQueryData(['assignment', 'a'], {
      ...detail, roster: [{ ...row, state: 'returned', returnedAt: 'today' }],
    }); });
    await waitFor(() => expect(button(/^撤销/)).toBeDisabled());
    fireEvent.keyDown(window, { key: 'z' });
    expect(button(/^暂挂 1/)).toBeEnabled();
    expect(api.undoResult).not.toHaveBeenCalled();
  });

  it('复合题手动改小问自动合计，清空小问时禁止提交', async () => {
    await openReview({ partResults: [
      { partNo: '①', score: 1, maxScore: 2 }, { partNo: '②', score: 1, maxScore: 2 },
    ] });
    click(/手动判分/);
    fill('①', '1.25');
    fill('②', '1.5');
    expect(screen.getByLabelText(/手填得分/)).toHaveValue(2.75);
    expect(button('提交手动判分')).toBeEnabled();
    fill('①', '');
    expect(screen.getByLabelText(/手填得分/)).toHaveValue(null);
    expect(screen.queryByText('提交手动判分')).toBeNull();
  });

  it('四页卷首图失败只允许核对纸卷后手填，快捷键无法提交，审计来源与评语分开提交', async () => {
    await openReview({ answerRegions: [{ page: 1, bbox: [60, 80, 360, 280] }] }, 'class', true);
    const keys = () => {
      for (const key of ['y', 'n', '1', 'm']) fireEvent.keyDown(window, { key });
    };
    keys();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(button(/手动判分/)).toBeDisabled();
    fireEvent.error(screen.getByAltText(/学生1 · 原卷第 1 页/));
    keys();
    expect(screen.queryByLabelText(/手填得分/)).toBeNull();
    fireEvent.click(await screen.findByRole('checkbox', { name: /三班 · 学生1 · 第 1 页 · 第 1 题/ }));
    expect(screen.getByLabelText(/手填得分/)).toHaveValue(null);
    fill(/手填得分/, '3.25');
    fill('评语', '推导完整');
    keys();
    expect(api.patchResult).not.toHaveBeenCalled();
    api.patchResult.mockReturnValue(new Promise(() => {}));
    click('确认并提交纸质原卷手判');
    expect(api.patchResult).toHaveBeenCalledWith('r1', {
      score: 3.25, comment: '推导完整', reviewSource: 'paper_override', reviewPage: 1, expectedUpdatedAt: 'v1',
    });
  });

  it('翻页、重试及换生时清除纸卷确认，非目标页失败仍锁定', async () => {
    await openReview({}, null, true);
    const fail = () => fireEvent.error(screen.getByAltText(/· 原卷/));
    fail();
    fireEvent.click(screen.getByRole('checkbox'));
    click('第 2 页');
    expect(button('要求补拍')).toBeEnabled();
    expect(button(/^暂挂 S/)).toBeEnabled();
    fail();
    expect(screen.queryByRole('checkbox')).toBeNull();
    click('第 1 页');
    fail();
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    fireEvent.click(screen.getByRole('checkbox'));
    click('重试');
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByLabelText(/手填得分/)).toBeNull();
    fireEvent.load(screen.getByAltText(/学生1 · 原卷/));
    expect(screen.queryByText(/确认并提交纸质/)).toBeNull();
    expect(screen.queryByText('取消调整')).toBeNull();
    expect(button('是，给 2 分 Y')).toBeEnabled();
    fail();
    fireEvent.click(screen.getByRole('checkbox'));
    click(/Q2/);
    click('放弃草稿并离开');
    fireEvent.error(await screen.findByAltText(/学生2 · 原卷/));
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(api.patchResult).not.toHaveBeenCalled();
  });

  it('手判期间换绑学生时停用提交，丢弃旧草稿后重新确认', async () => {
    const { client, submissions } = await openReview({}, null, true);
    fireEvent.error(screen.getByAltText(/学生1 · 原卷/));
    fireEvent.click(screen.getByRole('checkbox'));
    fill(/手填得分/, '2.5');
    act(() => { client.setQueryData(['submission', 's1'], { ...submissions[0], studentId: 'new', label: '新学生' }); });
    await screen.findByText(/答卷归属或原卷已更新/);
    expect(screen.queryByText('确认并提交纸质原卷手判')).toBeNull();
    click('放弃草稿');
    fireEvent.error(await screen.findByAltText(/新学生 · 原卷/));
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(api.patchResult).not.toHaveBeenCalled();
  });

  it('纸卷手判重试又失败后可补拍、暂挂和直接切题', async () => {
    await openReview({}, null, true);
    fireEvent.error(screen.getByAltText(/学生1 · 原卷/));
    fireEvent.click(screen.getByRole('checkbox'));
    fill(/手填得分/, '2.5');
    click('重试');
    fireEvent.error(screen.getByAltText(/学生1 · 原卷/));
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(button('要求补拍')).toBeEnabled();
    expect(button(/^暂挂 S/)).toBeEnabled();
    click(/Q2/);
    await screen.findByAltText(/学生2 · 原卷/);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(api.patchResult).not.toHaveBeenCalled();
  });

  // @regression HB-REG-REAL-E2E-20261229
  it('两次读数、理由、思路和每条疑点同时可见', async () => {
    await openReview({ primaryReading: 'x=1', recheckReading: 'x=-1', reviewPrompt: '是否保留负号？',
      intentSummary: '移项后两边同除', comment: '初审认为符号有误',
      recheck: { status: 'pending', score: 4, verdict: 'correct', comment: '末行保留了负号',
        issues: ['符号有涂改', '端点未核实'], stepScores: [{ step: '推导', score: 4, maxScore: 4 }] } });
    for (const text of ['x=1', 'x=-1', '是否保留负号？', '移项后两边同除', '初审认为符号有误', '末行保留了负号', '符号有涂改', '端点未核实']) {
      expect(screen.getByText(text)).toBeVisible();
    }
    expect(screen.getByRole('table')).toHaveTextContent('4/4');
  });

  // @regression HB-REG-REAL-E2E-20261229
  it('超额题显示中文原因，点击补复核只提交当前答卷', async () => {
    vi.mocked(retryIncompleteRechecks).mockResolvedValue({ queued: 1 });
    await openReview({ recheckStatus: 'skipped', recheckReason: 'budget_exceeded' });
    expect(screen.getByText(/已达到单卷自动复核上限/)).toBeVisible();
    expect(screen.queryByText(/budget_exceeded/)).toBeNull();
    click('一键补复核');
    await waitFor(() => expect(vi.mocked(retryIncompleteRechecks).mock.calls[0][0]).toBe('s1'));
    expect(api.patchResult).not.toHaveBeenCalled();
  });

  // @regression HB-REG-REAL-E2E-20261229
  it('在途复核阻塞报告并提供直达题目的链接', async () => {
    const { client, batch } = await openReview();
    act(() => { client.setQueryData(['batch', 'b'], {
      ...batch, reportGate: { canGenerate: false, blockers: [
        { submissionId: 's1', resultId: 'r1', questionNo: '1', label: '学生1', reviewState: 'regrading', reason: '正在补复核' },
      ] }, submissions: batch.submissions.map((s) => ({ ...s, needsReviewCount: 0 })),
    }); });
    const link = await screen.findByRole('link', { name: /学生1.*正在补复核/ });
    expect(link).toHaveAttribute('href', '/batches/b/submissions/s1?resultId=r1');
    expect(api.generateBatchSummary).not.toHaveBeenCalled();
  });

  // @regression HB-REG-REAL-E2E-20261229
  it('最后一题保存且门禁打开后立即跳到分析报告', async () => {
    const { client, batch, router, submissions } = await openReview();
    const pending = { ...batch, reportGate: { canGenerate: false, blockers: [
      { submissionId: 's1', resultId: 'r1', questionNo: '1', label: '学生1', reviewState: 'pending' },
    ] }, submissions: [submissions[0]] };
    act(() => { client.setQueryData(['batch', 'b'], pending); });
    api.getBatch.mockResolvedValue({ ...pending, reportGate: { canGenerate: true, blockers: [] },
      submissions: [{ ...submissions[0], needsReviewCount: 0 }] });
    api.patchResult.mockResolvedValue({ ...submissions[0].results[0], status: 'ok', updatedAt: 'v2' });
    fireEvent.keyDown(window, { key: 'y' });
    await waitFor(() => expect(router.state.location.pathname + router.state.location.search).toBe('/batches/b?tab=stats'));
    expect(api.generateBatchSummary).not.toHaveBeenCalled();
  });

  // @invariant HB-INV-REVIEW-CANDIDATES
  it('多候选方案首屏直接平铺展示，不渲染空独立复核列且长解题步骤默认折叠', async () => {
    const longSteps = '学生的解题过程：\n' + Array.from({ length: 8 }, (_, i) => `(${i + 1}) 推导第 ${i + 1} 步结论成立。`).join('\n');
    await openReview({
      maxScore: 0,
      score: 0,
      verdict: 'partial',
      recheck: null,
      recheckStatus: 'not_requested',
      recheckReason: 'recheck_mode_off',
      reviewPrompt: '小问 (2)② 的掌握情况应判「正确」「半对」还是「错误」？',
      intentSummary: longSteps,
      answerRegions: [
        { page: 1, kind: 'work', bbox: [35, 430, 950, 965] },
        { page: 1, kind: 'annotated_figure', bbox: [155, 330, 650, 590] },
      ],
      partResults: [
        { partNo: '(1)', verdict: 'correct', score: 0, maxScore: 0, comment: '角度正确' },
        { partNo: '(2)①', verdict: 'correct', score: 0, maxScore: 0, comment: '全等正确' },
        { partNo: '(2)②', verdict: 'partial', score: 0, maxScore: 0, comment: '比例设值跳步' },
      ],
      reviewCandidates: [
        {
          key: 'primary', label: '采纳初审', reading: 'k', outcome: 'partial', earnedScore: 0, rationale: '',
          partScores: [
            { partNo: '(1)', verdict: 'correct', score: 0, maxScore: 0 },
            { partNo: '(2)①', verdict: 'correct', score: 0, maxScore: 0 },
            { partNo: '(2)②', verdict: 'partial', score: 0, maxScore: 0 },
          ],
        },
        {
          key: 'alternate_2', label: '小问 (2)②判正确', reading: 'k', outcome: 'correct', earnedScore: 0,
          rationale: '小问 (2)②按达标判对，其余已定小问保持原判。',
          partScores: [
            { partNo: '(1)', verdict: 'correct', score: 0, maxScore: 0 },
            { partNo: '(2)①', verdict: 'correct', score: 0, maxScore: 0 },
            { partNo: '(2)②', verdict: 'correct', score: 0, maxScore: 0 },
          ],
        },
        {
          key: 'alternate_3', label: '小问 (2)②判错误', reading: 'k', outcome: 'partial', earnedScore: 0,
          rationale: '小问 (2)②按依据不足不给分，其余已定小问保持原判。',
          partScores: [
            { partNo: '(1)', verdict: 'correct', score: 0, maxScore: 0 },
            { partNo: '(2)①', verdict: 'correct', score: 0, maxScore: 0 },
            { partNo: '(2)②', verdict: 'wrong', score: 0, maxScore: 0 },
          ],
        },
      ],
    });
    expect(button(/方案 A · 采纳初审/)).toBeEnabled();
    expect(button(/方案 B · 小问 \(2\)②判正确/)).toBeEnabled();
    expect(button(/方案 C · 小问 \(2\)②判错误/)).toBeEnabled();
    expect(screen.queryByText(/不是，查看其他判法/)).toBeNull();
    expect(screen.queryByText('未确认读数')).toBeNull();
    expect(screen.queryByText('本批次未开启独立复核')).toBeNull();
    expect(screen.queryByText('小问初审概览')).toBeNull();
    expect(screen.queryByText('原始笔迹切片')).toBeNull();
    expect(document.querySelectorAll('.review-box')).toHaveLength(1);
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByText(/学生手写过程摘录（共 8 步）/)).toBeVisible();
  });

  // @regression HB-REG-P0-HARNESS-20261231
  it('解答题长证明读数不塞进选项按钮，AI 第三人称思路概括不误标为共 1 步手写摘录', async () => {
    await openReview({
      maxScore: 0,
      score: 0,
      verdict: 'partial',
      reviewPrompt: '末行暂辨为相似符号，还需结合AG=GD才能完成全等证明',
      intentSummary: '学生先尝试设定相关线段长度并连接 DE，利用轴对称性质得到 DE=CE，再借助三角形相似将目标比值转化为已知比值，但相似关系及最后的比值替换有误。',
      reviewCandidates: [
        {
          key: 'primary', label: '按初审判半对', reading: '\\frac{CE}{DG}=\\frac{DG}{DP}=k',
          outcome: 'partial', earnedScore: 0, rationale: '中间相似一般不成立',
        },
        {
          key: 'alternate_2', label: '认可作答，判正确',
          reading: '设 DP=PG=2，则 CD=2k。连 DE，DE=CE。∴ CE/DG=k。',
          outcome: 'correct', earnedScore: 0, rationale: '核心推导依据与最终结论均成立，判为正确。',
        },
        {
          key: 'alternate_3', label: '推导依据不足，判错误',
          reading: '最后结果为 k，但相似关系的对应顶点确有写错。',
          outcome: 'wrong', earnedScore: 0, rationale: '关键推导依据不成立，判为错误。',
        },
      ],
    });
    expect(button(/方案 A · 按初审判半对/)).toBeEnabled();
    expect(button(/方案 B · 认可作答，判正确/)).toBeEnabled();
    expect(button(/方案 C · 推导依据不足，判错误/)).toBeEnabled();
    expect(screen.queryByText(/按读数「/)).toBeNull();
    expect(screen.queryByText(/识别分歧 · 请点选原卷真实写法/)).toBeNull();
    expect(screen.queryByText(/学生手写过程摘录（共 1 步）/)).toBeNull();
    expect(screen.getByText('解题思路')).toBeVisible();
  });

  // @invariant HB-INV-REVIEW-CANDIDATES
  it('手写识别读数分歧时高亮呈现各方案识别读数与引导提示，并保持 Y/1 快捷键与点击裁定', async () => {
    await openReview({
      score: 4,
      maxScore: 4,
      verdict: 'correct',
      reviewReasonCode: 'reading_diff',
      reviewCandidates: [
        { key: 'primary', label: '采纳初审', reading: 'x=-1', outcome: 'correct', earnedScore: 4, rationale: '读作负一与参考答案一致' },
        { key: 'alternate', label: '采纳独立复核', reading: 'x=1', outcome: 'wrong', earnedScore: 0, rationale: '读作正一漏负号' },
      ],
    });
    expect(screen.getByText('识别分歧 · 请点选原卷真实写法')).toBeVisible();
    const readingBlocks = document.querySelectorAll('[data-slot="candidate-reading-focus"]');
    expect(readingBlocks).toHaveLength(2);
    expect(readingBlocks[0]).toHaveTextContent(/识别读数.*「x=-1」/);
    expect(readingBlocks[1]).toHaveTextContent(/识别读数.*「x=1」/);

    expect(button(/方案 A · 采纳初审 · 4 \/ 4 分 Y/)).toBeEnabled();
    expect(button(/方案 B · 采纳独立复核 · 0 \/ 4 分 1/)).toBeEnabled();

    api.resolveRecheck.mockReturnValue(new Promise(() => {}));
    fireEvent.keyDown(window, { key: '1' });
    await waitFor(() => expect(api.resolveRecheck).toHaveBeenCalledWith('r1', {
      candidateKey: 'alternate',
      expectedUpdatedAt: 'v1',
    }));
  });
});
