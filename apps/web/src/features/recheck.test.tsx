import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { RouterProvider, } from 'react-router-dom';
import type { BatchDetail, Provider, SubmissionDetail, User } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';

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
    const cb = await screen.findByRole('switch', { name: '高分题与存疑题二次独立复核' });
    expect(cb).toHaveAttribute('data-state', 'checked');
    fireEvent.click(cb);
    await waitFor(() => {
      expect(mockApi.updatePrefs).toHaveBeenCalledWith({ defaultRecheckMode: 'off' });
    });
  });
});
