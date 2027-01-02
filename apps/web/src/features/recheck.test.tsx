import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { MemoryRouter, Route, RouterProvider, Routes } from 'react-router-dom';
import type { BatchDetail, Provider, SubmissionDetail, User } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';
import { BatchesPage } from '@/features/batches/BatchesPage';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  updatePrefs: vi.fn(),
  listProviders: vi.fn(),
  listPromptTemplates: vi.fn(),
  listBatchSummaries: vi.fn(),
  createBatch: vi.fn(),
  createSubmission: vi.fn(),
  updateBatch: vi.fn(),
  getBatch: vi.fn(),
  getBatchStats: vi.fn(),
  listClasses: vi.fn(),
  listPaperSummaries: vi.fn(),
  getSubmission: vi.fn(),
  patchResult: vi.fn(),
  resolveRecheck: vi.fn(),
  getLastUndoToken: vi.fn(),
  undoResult: vi.fn(),
  regradeResult: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
  submissionPageUrl: (id: string, page: number) => `/api/submissions/${id}/pages/${page}`,
  paperPageUrl: (id: string, page: number) => `/api/papers/${id}/pages/${page}`,
}));

const mockAssignmentsApi = vi.hoisted(() => ({ listAssignments: vi.fn() }));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { ...actual.api, ...mockApi },
  };
});

vi.mock('@/lib/assignmentsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/assignmentsApi')>();
  return {
    ...actual,
    assignmentsApi: { ...actual.assignmentsApi, ...mockAssignmentsApi },
  };
});

function renderAt(path: string, client?: QueryClient) {
  const qc = client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createAppRouter([path]);
  return {
    client: qc,
    ...render(
      <AppProviders client={qc}>
        <RouterProvider router={router} />
      </AppProviders>,
    ),
  };
}

const sampleTeacher: User = {
  id: 'u-teacher',
  username: 'teacher1',
  role: 'teacher',
  prefs: {
    locale: 'zh-CN',
    providerId: 'p-main',
    recheckProviderId: 'p-alt',
    embeddingMode: 'auto',
    defaultHighRes: false,
    defaultSolveBeforeGrade: false,
    defaultRecheckMode: 'smart',
  },
  disabled: false,
  createdAt: '2026-04-04T00:00:00.000Z',
};

const sampleProviders: Provider[] = [
  {
    id: 'p-main',
    ownerId: 'u-teacher',
    name: '主阅卷 GPT',
    api: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-5',
    thinking: 'medium',
    embeddingModel: null,
    shared: false,
    inputCost: 1,
    outputCost: 2,
    hasApiKey: true,
    createdAt: '2026-04-04T00:00:00.000Z',
  },
  {
    id: 'p-alt',
    ownerId: 'u-teacher',
    name: '异构挑刺 Claude',
    api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-sonnet-4-6',
    thinking: 'medium',
    embeddingModel: null,
    shared: false,
    inputCost: 3,
    outputCost: 15,
    hasApiKey: true,
    createdAt: '2026-04-04T00:00:00.000Z',
  },
];

const sampleBatch: BatchDetail = {
  id: 'b-3d',
  ownerId: 'u-teacher',
  title: '高三压轴挑刺测试',
  classId: null,
  paperId: null,
  providerId: null,
  promptTemplateId: 'builtin-grade-strict',
  highRes: false,
  solveBeforeGrade: false,
  recheckMode: 'smart',
  draftStandard: null,
  referenceText: '',
  referenceFiles: [],
  instructions: '',
  published: false,
  showAnswers: false,
  aiSummary: null,
  createdAt: '2026-04-04T00:00:00.000Z',
  paper: null,
  submissions: [
    {
      id: 's-3d',
      batchId: 'b-3d',
      studentId: null,
      label: '张三',
      sourceFiles: [{ key: 'k1', mime: 'image/png', name: 'a.png', bytes: 10 }],
      status: 'done',
      pageCount: 1,
      totalScore: 11,
      maxScore: 11,
      needsReviewCount: 1,
      exportKey: null,
      exportDetailedKey: null,
      answerSheetWarning: null,
      progressText: '批改完成',
      error: null,
      createdAt: '2026-04-04T00:00:00.000Z',
      updatedAt: '2026-04-04T00:00:00.000Z',
    },
  ],
};

const sampleSubmission: SubmissionDetail = {
  ...sampleBatch.submissions[0],
  results: [
    {
      id: 'qr-agreed',
      submissionId: 's-3d',
      paperQuestionId: null,
      orderIndex: 0,
      questionNo: '1',
      page: 1,
      pages: [1],
      anchorY: 120,
      verdict: 'correct',
      score: 3,
      maxScore: 3,
      status: 'ok',
      studentAnswerLatex: 'A',
      studentSteps: [],
      stepScores: [],
      stepScoresOverridden: false,
      errorTag: null,
      comment: '正确',
      wrongExcerptLatex: null,
      teacherOverridden: false,
      aiMeta: null,
      recheck: {
        status: 'agreed',
        model: 'claude-sonnet-4-6',
        agreed: true,
        verdict: 'correct',
        score: 3,
        maxScore: 3,
        stepScores: [],
        errorTag: null,
        issues: [],
        comment: '复核无误',
        aiMeta: null,
        checkedAt: '2026-04-04T00:01:00.000Z',
        resolvedAt: null,
      },
      updatedAt: '2026-04-04T00:01:00.000Z',
      paperQuestion: null,
    },
    {
      id: 'qr-pending',
      submissionId: 's-3d',
      paperQuestionId: null,
      orderIndex: 1,
      questionNo: '19',
      page: 1,
      pages: [1],
      anchorY: 420,
      verdict: 'correct',
      score: 8,
      maxScore: 8,
      status: 'needs_review',
      studentAnswerLatex: 'x=2',
      studentSteps: ['2x=4', 'x=2'],
      stepScores: [
        { stepId: 'r-1', step: '移项', score: 3, maxScore: 3, note: '' },
        { stepId: 'r-2', step: '求解', score: 5, maxScore: 5, note: '' },
      ],
      stepScoresOverridden: false,
      errorTag: null,
      comment: '主审误判满分',
      wrongExcerptLatex: null,
      teacherOverridden: false,
      aiMeta: null,
      recheck: {
        status: 'pending',
        model: 'claude-sonnet-4-6',
        agreed: false,
        verdict: 'partial',
        score: 5,
        maxScore: 8,
        stepScores: [
          { stepId: 'r-1', step: '移项', score: 3, maxScore: 3, note: '' },
          { stepId: 'r-2', step: '求解', score: 2, maxScore: 5, note: '漏检验' },
        ],
        errorTag: 'case_miss',
        issues: ['主审漏看未检验增根'],
        comment: '建议改判为 5 分',
        aiMeta: null,
        checkedAt: '2026-04-04T00:01:00.000Z',
        resolvedAt: null,
      },
      updatedAt: '2026-04-04T00:01:00.000Z',
      paperQuestion: null,
    },
  ],
};

describe('PR #3D 独立挑刺复核与异构复核模型前端交互', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.updatePrefs.mockResolvedValue({
      ...sampleTeacher,
      prefs: { ...sampleTeacher.prefs, defaultRecheckMode: 'off' },
    });
    mockApi.listProviders.mockResolvedValue(sampleProviders);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.listBatchSummaries.mockResolvedValue([]);
    mockAssignmentsApi.listAssignments.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listPaperSummaries.mockResolvedValue([]);
    mockApi.getBatch.mockResolvedValue(sampleBatch);
    mockApi.getBatchStats.mockResolvedValue([]);
    mockApi.getSubmission.mockResolvedValue(sampleSubmission);
    mockApi.updateBatch.mockResolvedValue({ ...sampleBatch, recheckMode: 'off' });
    mockApi.getLastUndoToken.mockReturnValue('undo-recheck-tok');
    mockApi.resolveRecheck.mockResolvedValue({
      ...sampleSubmission.results[1],
      score: 5,
      verdict: 'partial',
      status: 'ok',
      teacherOverridden: true,
      errorTag: 'case_miss',
      comment: '建议改判为 5 分',
      recheck: {
        ...sampleSubmission.results[1].recheck!,
        status: 'adopted_recheck',
        resolvedAt: '2026-04-04T00:02:00.000Z',
      },
      updatedAt: '2026-04-04T00:02:00.000Z',
    });
    mockApi.undoResult.mockResolvedValue(sampleSubmission.results[1]);
  });

  afterEach(() => {
    cleanup();
  });

  it('教学偏好：保留默认智能挑刺复核开关，且不再暴露五槽位复核模型选择器', async () => {
    renderAt('/settings');
    expect(await screen.findByRole('heading', { name: '教学偏好' })).toBeInTheDocument();
    expect(screen.queryByLabelText('复核挑刺模型')).toBeNull();
    const cb = await screen.findByRole('switch', { name: '自动独立复核' });
    expect(cb).toHaveAttribute('data-state', 'checked');
    fireEvent.click(cb);
    await waitFor(() => {
      expect(mockApi.updatePrefs).toHaveBeenCalledWith({ defaultRecheckMode: 'off' });
    });
  });

  it('批次列表先到即呈现可点，在线作业迟到期间不以空态或不完整计数覆盖列表', async () => {
    let resolveAssignments!: (rows: never[]) => void;
    mockApi.listBatchSummaries.mockResolvedValueOnce([
      { ...sampleBatch, counts: { total: 1, done: 1, running: 0, failed: 0, needsReview: 0 } },
    ]);
    mockAssignmentsApi.listAssignments.mockImplementationOnce(
      () => new Promise((resolve) => { resolveAssignments = resolve; }),
    );

    renderAt('/batches');
    const batchLink = await screen.findByRole('link', { name: /高三压轴挑刺测试/ });
    expect(batchLink).toHaveAttribute('href', '/batches/b-3d');
    expect(screen.queryByText('还没有作业或阅卷记录')).toBeNull();
    expect(mockApi.listProviders).not.toHaveBeenCalled();

    expect(screen.getByText('作业类型同步中')).toBeInTheDocument();
    await act(async () => resolveAssignments([]));
    expect(await screen.findByText('自由直批')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /高三压轴挑刺测试/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '新建作业' }));
    await screen.findByRole('dialog');
    await waitFor(() => {
      expect(mockApi.listProviders).toHaveBeenCalledTimes(1);
      expect(mockApi.listPromptTemplates).toHaveBeenCalledTimes(1);
    });
  });

  it('卷名搜索在试卷信息迟到时保留关键词并等待，信息成功后显示匹配结果', async () => {
    let resolvePapers!: (papers: unknown[]) => void;
    const paperRow = {
      ...sampleBatch,
      id: 'paper-match-batch',
      title: '阅卷任务',
      paperId: 'paper-late',
      counts: { total: 1, done: 1, running: 0, failed: 0, needsReview: 0 },
    };
    mockApi.listBatchSummaries.mockResolvedValueOnce([paperRow]);
    mockApi.listPaperSummaries.mockImplementationOnce(
      () => new Promise((resolve) => { resolvePapers = resolve; }),
    );

    renderAt('/batches?q=%E5%9C%86%E9%94%A5%E6%9B%B2%E7%BA%BF');
    expect(await screen.findByText('正在同步班名和卷名，暂不判断没有匹配结果。')).toBeInTheDocument();
    expect(screen.queryByText('没有匹配的作业或阅卷任务')).toBeNull();
    expect(screen.queryByRole('button', { name: '清除全部筛选' })).toBeNull();
    expect(screen.getByPlaceholderText('搜索作业或班级')).toHaveValue('圆锥曲线');

    await act(async () => resolvePapers([
      { id: 'paper-late', title: '圆锥曲线复习卷', status: 'done', ownerId: 'u-teacher' },
    ]));
    expect(await screen.findByRole('link', { name: /阅卷任务/ })).toBeInTheDocument();
  });

  it('卷名搜索的元数据请求失败时不清除筛选，并可只重试试卷信息', async () => {
    let rejectPapers!: (error: Error) => void;
    mockApi.listBatchSummaries.mockResolvedValueOnce([
      { ...sampleBatch, id: 'paper-error-batch', paperId: 'paper-error', counts: { total: 0, done: 0, running: 0, failed: 0, needsReview: 0 } },
    ]);
    mockApi.listPaperSummaries.mockImplementationOnce(
      () => new Promise((_, reject) => { rejectPapers = reject; }),
    );

    renderAt('/batches?q=%E5%8D%95%E5%85%83%E6%B5%8B%E9%AA%8C');
    expect(await screen.findByText('正在同步班名和卷名，暂不判断没有匹配结果。')).toBeInTheDocument();
    await act(async () => rejectPapers(new Error('试卷信息 503')));
    expect(await screen.findByText(/试卷信息暂时无法同步：试卷信息 503/)).toBeInTheDocument();
    expect(screen.queryByText('没有匹配的作业或阅卷任务')).toBeNull();
    expect(screen.queryByRole('button', { name: '清除全部筛选' })).toBeNull();
    expect(mockApi.listBatchSummaries).toHaveBeenCalledTimes(1);
    expect(screen.getByPlaceholderText('搜索作业或班级')).toHaveValue('单元测验');
    mockApi.listPaperSummaries.mockResolvedValueOnce([{ id: 'paper-error', title: '单元测验' }]);
    fireEvent.click(screen.getByRole('button', { name: '重试试卷信息' }));
    expect(await screen.findByRole('link', { name: /高三压轴挑刺测试/ })).toBeInTheDocument();
    expect(mockApi.listBatchSummaries).toHaveBeenCalledTimes(1);
  });

  it('在线作业先到后批次失败，仅重试批次并保留同一条记录的焦点', async () => {
    mockAssignmentsApi.listAssignments.mockResolvedValueOnce([{
      batchId: sampleBatch.id, title: '线上作业', createdAt: sampleBatch.createdAt,
      counts: { submittedCount: 1, gradingCount: 0, gradedCount: 1, returnedCount: 1, studentCount: 2 },
    }]);
    mockApi.listBatchSummaries.mockRejectedValueOnce(new Error('503')).mockResolvedValueOnce([
      { ...sampleBatch, counts: { total: 1, done: 1, needsReview: 1, failed: 0, running: 0 } },
    ]);
    renderAt('/batches');
    const link = await screen.findByRole('link', { name: '线上作业' });
    expect(link).toHaveAttribute('href', '/batches/b-3d');
    const retry = await screen.findByRole('button', { name: '重试阅卷批次' });
    const focus = screen.getByRole('region', { name: '阅卷待办' });
    expect(focus).toHaveTextContent('— 个批次');
    expect(focus).toHaveTextContent('待复核状态待确认');
    expect(focus).toHaveTextContent('待发还状态待确认，请在下方重试');
    expect(focus).not.toHaveTextContent('同步中');
    fireEvent.click(retry);
    link.focus();
    expect(await screen.findByRole('link', { name: '开始复核' })).toBeInTheDocument();
    expect(focus).toHaveTextContent('1 个批次');
    expect(focus).toHaveTextContent('已处理完毕');
    expect(screen.getByRole('link', { name: '线上作业' })).toHaveFocus();
    expect(mockAssignmentsApi.listAssignments).toHaveBeenCalledTimes(1);
    expect(mockApi.listBatchSummaries).toHaveBeenCalledTimes(2);
  });

  it('BatchesPage：默认开启智能挑刺时快速直批弹窗取消勾选显式提交 recheckMode=off', async () => {
    mockApi.createBatch.mockResolvedValue({ ...sampleBatch, id: 'b-q-off', recheckMode: 'off' });
    mockApi.createSubmission.mockResolvedValue({
      ...sampleBatch.submissions[0],
      id: 's-q-1',
      batchId: 'b-q-off',
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter initialEntries={['/batches']}>
        <AppProviders client={qc}>
          <Routes>
            <Route path="/batches" element={<BatchesPage />} />
            <Route path="/batches/:batchId/submissions/:submissionId" element={<div>grade-page</div>} />
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );
    await screen.findByText('阅卷案头');
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const pngFile = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'paper.png', {
      type: 'image/png',
    });
    fireEvent.change(fileInput, { target: { files: [pngFile] } });
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /本次批改 ·/ }));
    const recheckCb = within(dialog).getByRole('checkbox', {
      name: '自动独立复核',
    });
    expect(recheckCb).toHaveAttribute('data-state', 'checked');
    fireEvent.click(recheckCb);
    expect(recheckCb).toHaveAttribute('data-state', 'unchecked');
    fireEvent.click(within(dialog).getByRole('button', { name: /立即整卷批改/ }));
    await waitFor(() => {
      expect(mockApi.createBatch).toHaveBeenCalledWith(
        expect.objectContaining({ recheckMode: 'off' }),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });
    await screen.findByText('grade-page');
  });

  it('BatchDetailPage：页头净化零工程徽标，并在批改策略弹窗中切换 recheckMode', async () => {
    renderAt('/batches/b-3d');
    const moreBtn = await screen.findByRole('button', { name: '更多批次操作' });
    fireEvent.keyDown(moreBtn, { key: 'Enter' });
    const strategyBtn = await screen.findByRole('menuitem', { name: /批改策略/ });
    expect(screen.queryByText('智能挑刺复核')).toBeNull();
    fireEvent.click(strategyBtn);
    const dialog = await screen.findByRole('dialog');
    const cb = within(dialog).getByRole('checkbox', {
      name: '自动独立复核',
    });
    expect(cb).toHaveAttribute('data-state', 'checked');
    fireEvent.click(cb);
    fireEvent.click(within(dialog).getByRole('button', { name: '保存批改策略' }));
    await waitFor(() => {
      expect(mockApi.updateBatch).toHaveBeenCalledWith(
        'b-3d',
        expect.objectContaining({ recheckMode: 'off' }),
      );
    });
  });

  it('SubmissionGradePage：展示复核一致/复核分歧对比面板，支持未保存防误触、一键采纳复核与撤销回滚', async () => {
    renderAt('/batches/b-3d/submissions/s-3d');
    fireEvent.click(await screen.findByRole('button', { name: '整卷列表' }));
    expect(await screen.findByText('复核一致')).toBeInTheDocument();
    expect(screen.getByText('自动复核存在分歧')).toBeInTheDocument();
    expect(screen.queryByText(/claude-sonnet-4-6/)).toBeNull();
    expect(screen.getByText('主审漏看未检验增根')).toBeInTheDocument();

    const adoptRecheckBtn = screen.getByRole('button', { name: /采纳复核（5 分）/ });
    const adoptPrimaryBtn = screen.getByRole('button', { name: /采纳主审（8 分）/ });
    expect(adoptRecheckBtn).not.toBeDisabled();
    expect(adoptPrimaryBtn).not.toBeDisabled();

    // 存在未保存改分输入时禁用裁定按钮防止误覆盖；清空并失焦放弃草稿后恢复可点
    const scoreInput = screen.getByLabelText('第 19 题得分');
    fireEvent.change(scoreInput, { target: { value: '6' } });
    expect(adoptRecheckBtn).toBeDisabled();
    expect(adoptPrimaryBtn).toBeDisabled();
    fireEvent.change(scoreInput, { target: { value: '' } });
    fireEvent.blur(scoreInput);
    await waitFor(() => expect(adoptRecheckBtn).not.toBeDisabled());

    fireEvent.click(adoptRecheckBtn);
    await waitFor(() => {
      expect(mockApi.resolveRecheck).toHaveBeenCalledWith('qr-pending', {
        choice: 'recheck',
        expectedUpdatedAt: '2026-04-04T00:01:00.000Z',
      });
    });

    // Toast 提供撤销按钮并可一键调用 undoResult
    const undoBtn = await screen.findByRole('button', { name: '撤销' });
    fireEvent.click(undoBtn);
    await waitFor(() => {
      expect(mockApi.undoResult).toHaveBeenCalledWith('qr-pending', 'undo-recheck-tok');
    });
  });

  it('PR #3D 复审回归：存在未保存采分点分配草稿 rubricDrafts 时禁用裁定按钮，且新建弹窗点取消重置 recheckMode 覆盖值', async () => {
    // 1. 打开「按原题采分点打分」生成 rubricDrafts 草稿后，两枚裁定按钮必须禁用直至取消草稿
    mockApi.getSubmission.mockResolvedValue({
      ...sampleSubmission,
      results: [
        {
          ...sampleSubmission.results[1],
          stepScores: [],
          paperQuestion: {
            id: 'pq-19',
            paperId: 'p-1',
            ownerId: 'u-teacher',
            orderIndex: 0,
            no: '19',
            kind: 'written',
            maxScore: 8,
            stemLatex: '解方程',
            optionsJson: [],
            answerLatex: 'x=2',
            analysisLatex: '',
            figureSvg: null,
            figureTikz: null,
            figureCaption: null,
            knowledgePoints: [],
            rubric: [
              { id: 'r-1', step: '移项', points: 3, rule: '' },
              { id: 'r-2', step: '求解', points: 5, rule: '' },
            ],
            normalizedText: '',
            embedding: null,
            embeddingSpace: '',
            createdAt: '2026-04-04T00:00:00.000Z',
            updatedAt: '2026-04-04T00:00:00.000Z',
          },
        },
      ],
    });
    const rSub = renderAt('/batches/b-3d/submissions/s-3d');
    const adoptRecheckBtn = await screen.findByRole('button', { name: /采纳复核（5 分）/ });
    const adoptPrimaryBtn = screen.getByRole('button', { name: /采纳主审（8 分）/ });
    expect(adoptRecheckBtn).not.toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /按原题采分点打分/ }));
    expect(adoptRecheckBtn).toBeDisabled();
    expect(adoptPrimaryBtn).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(adoptRecheckBtn).not.toBeDisabled();
    expect(adoptPrimaryBtn).not.toBeDisabled();
    rSub.unmount();

    // 2. BatchesPage 新建弹窗：默认 smart -> 取消勾选 -> 点底部「取消」-> 重开后必须恢复为默认 smart
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter initialEntries={['/batches']}>
        <AppProviders client={qc}>
          <Routes>
            <Route path="/batches" element={<BatchesPage />} />
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );
    const openBtns1 = await screen.findAllByRole('button', { name: '新建作业' });
    fireEvent.click(openBtns1[0]);
    const dialog1 = await screen.findByRole('dialog');
    fireEvent.click(within(dialog1).getByRole('button', { name: /本次批改 ·/ }));
    const cb1 = within(dialog1).getByRole('checkbox', {
      name: '自动独立复核',
    });
    expect(cb1).toHaveAttribute('data-state', 'checked');
    fireEvent.click(cb1);
    expect(cb1).toHaveAttribute('data-state', 'unchecked');
    fireEvent.click(within(dialog1).getByRole('button', { name: '取消' }));

    fireEvent.click(screen.getAllByRole('button', { name: '新建作业' })[0]);
    const dialog2 = await screen.findByRole('dialog');
    fireEvent.click(within(dialog2).getByRole('button', { name: /本次批改 ·/ }));
    const cb2 = within(dialog2).getByRole('checkbox', {
      name: '自动独立复核',
    });
    expect(cb2).toHaveAttribute('data-state', 'checked');
  });
});
