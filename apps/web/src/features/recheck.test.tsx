import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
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
  listBatches: vi.fn(),
  createBatch: vi.fn(),
  createSubmission: vi.fn(),
  updateBatch: vi.fn(),
  getBatch: vi.fn(),
  getBatchStats: vi.fn(),
  listClasses: vi.fn(),
  listPapers: vi.fn(),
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

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { ...actual.api, ...mockApi },
  };
});

function renderAt(path: string, client?: QueryClient) {
  const qc = client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createAppRouter([path]);
  return {
    client: qc,
    ...render(
      <QueryClientProvider client={qc}>
        <AppProviders>
          <RouterProvider router={router} />
        </AppProviders>
      </QueryClientProvider>,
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
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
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
    const cb = await screen.findByRole('switch', { name: '高分题与存疑题二次独立复核' });
    expect(cb).toHaveAttribute('data-state', 'checked');
    fireEvent.click(cb);
    await waitFor(() => {
      expect(mockApi.updatePrefs).toHaveBeenCalledWith({ defaultRecheckMode: 'off' });
    });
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
    await screen.findByText('作业与阅卷');
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const pngFile = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'paper.png', {
      type: 'image/png',
    });
    fireEvent.change(fileInput, { target: { files: [pngFile] } });
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /本次批改 ·/ }));
    const recheckCb = within(dialog).getByRole('checkbox', {
      name: '高分题与存疑题自动复核',
    });
    expect(recheckCb).toHaveAttribute('data-state', 'checked');
    fireEvent.click(recheckCb);
    expect(recheckCb).toHaveAttribute('data-state', 'unchecked');
    fireEvent.click(within(dialog).getByRole('button', { name: /立即整卷批改/ }));
    await waitFor(() => {
      expect(mockApi.createBatch).toHaveBeenCalledWith(
        expect.objectContaining({ recheckMode: 'off' }),
      );
    });
    await screen.findByText('grade-page');
  });

  it('BatchDetailPage：页头净化零工程徽标，并在批改策略弹窗中切换 recheckMode', async () => {
    renderAt('/batches/b-3d');
    const strategyBtn = await screen.findByRole('button', { name: /批改策略/ });
    expect(screen.queryByText('智能挑刺复核')).toBeNull();
    fireEvent.click(strategyBtn);
    const dialog = await screen.findByRole('dialog');
    const cb = within(dialog).getByRole('checkbox', {
      name: '高分题与存疑题自动复核',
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
    const openBtns1 = await screen.findAllByRole('button', { name: '新建作业 / 阅卷' });
    fireEvent.click(openBtns1[0]);
    const dialog1 = await screen.findByRole('dialog');
    fireEvent.click(within(dialog1).getByRole('button', { name: /本次批改 ·/ }));
    const cb1 = within(dialog1).getByRole('checkbox', {
      name: '高分题与存疑题自动复核',
    });
    expect(cb1).toHaveAttribute('data-state', 'checked');
    fireEvent.click(cb1);
    expect(cb1).toHaveAttribute('data-state', 'unchecked');
    fireEvent.click(within(dialog1).getByRole('button', { name: '取消' }));

    fireEvent.click(screen.getAllByRole('button', { name: '新建作业 / 阅卷' })[0]);
    const dialog2 = await screen.findByRole('dialog');
    fireEvent.click(within(dialog2).getByRole('button', { name: /本次批改 ·/ }));
    const cb2 = within(dialog2).getByRole('checkbox', {
      name: '高分题与存疑题自动复核',
    });
    expect(cb2).toHaveAttribute('data-state', 'checked');
  });
});
