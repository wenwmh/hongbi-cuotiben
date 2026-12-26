import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, } from 'react-router-dom';
import type { BatchDetail, SubmissionDetail, User } from '@hongbi/schema';
import type { BatchQuestionStat } from '@/lib/api';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';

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
  solveBatchAnchor: vi.fn(),
  updateBatchDraftStandard: vi.fn(),
  promoteBatchPaper: vi.fn(),
  calibrateBatchQuestion: vi.fn(),
  listClasses: vi.fn(),
  listPapers: vi.fn(),
  getSubmission: vi.fn(),
  patchResult: vi.fn(),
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
    api: {
      ...actual.api,
      ...mockApi,
      listBatchSummaries: mockApi.listBatches,
      listPaperSummaries: mockApi.listPapers,
    },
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
    embeddingMode: 'auto',
    defaultHighRes: false,
    defaultSolveBeforeGrade: true,
    defaultRecheckMode: 'off',
  },
  disabled: false,
  createdAt: '2026-04-03T00:00:00.000Z',
};

const sampleBatch: BatchDetail = {
  id: 'b-3c',
  ownerId: 'u-teacher',
  title: '高二数学定锚测试',
  classId: null,
  paperId: null,
  providerId: null,
  promptTemplateId: 'builtin-grade-strict',
  highRes: false,
  solveBeforeGrade: true,
  recheckMode: 'off',
  draftStandard: {
    status: 'ready',
    sourceSubmissionId: 's-1',
    solvingToken: null,
    solvingOwner: null,
    solvingStartedAt: null,
    generatedAt: '2026-04-03T01:00:00.000Z',
    updatedAt: '2026-04-03T01:00:00.000Z',
    error: null,
    questions: [
      {
        no: '19',
        kind: 'written',
        maxScore: 6,
        stemLatex: '解方程 $2x+1=5$',
        answerLatex: '$x=2$',
        analysisLatex: '移项求解',
        rubric: [{ id: 'r-1', step: '移项', points: 6, rule: '' }],
      },
    ],
  },
  referenceText: '',
  referenceFiles: [],
  instructions: '',
  published: false,
  showAnswers: false,
  aiSummary: null,
  createdAt: '2026-04-03T00:00:00.000Z',
  paper: null,
  submissions: [
    {
      id: 's-1',
      batchId: 'b-3c',
      studentId: null,
      label: '张三',
      sourceFiles: [{ key: 'k1', mime: 'image/png', name: 'a.png', bytes: 10 }],
      status: 'done',
      pageCount: 1,
      totalScore: 5,
      maxScore: 6,
      needsReviewCount: 0,
      exportKey: null,
      exportDetailedKey: null,
      answerSheetWarning: null,
      progressText: '批改完成',
      error: null,
      createdAt: '2026-04-03T00:00:00.000Z',
      updatedAt: '2026-04-03T00:00:00.000Z',
    },
    {
      id: 's-2',
      batchId: 'b-3c',
      studentId: null,
      label: '李四',
      sourceFiles: [{ key: 'k2', mime: 'image/png', name: 'b.png', bytes: 10 }],
      status: 'done',
      pageCount: 1,
      totalScore: 3,
      maxScore: 6,
      needsReviewCount: 0,
      exportKey: null,
      exportDetailedKey: null,
      answerSheetWarning: null,
      progressText: '批改完成',
      error: null,
      createdAt: '2026-04-03T00:00:00.000Z',
      updatedAt: '2026-04-03T00:00:00.000Z',
    },
  ],
};

const sampleStats: BatchQuestionStat[] = [
  {
    questionNo: '19',
    paperQuestionId: null,
    count: 2,
    averageScore: 4,
    maxScore: 6,
    errorRate: 1,
    errorTagCounts: { calculation: 1 },
    overriddenCount: 1,
    calibratableCount: 1,
    stepStats: [],
    samples: [
      {
        resultId: 'qr-1',
        submissionId: 's-1',
        label: '张三',
        score: 5,
        maxScore: 6,
        verdict: 'partial',
        status: 'ok',
        teacherOverridden: true,
        updatedAt: '2026-04-03T01:05:00.000Z',
        studentAnswerLatex: 'x=2',
        comment: '教师判例：过程略简仅扣 1 分',
      },
      {
        resultId: 'qr-2',
        submissionId: 's-2',
        label: '李四',
        score: 3,
        maxScore: 6,
        verdict: 'partial',
        status: 'ok',
        teacherOverridden: false,
        updatedAt: '2026-04-03T01:01:00.000Z',
        studentAnswerLatex: 'x=2',
        comment: 'AI 初判',
      },
    ],
  },
];

const sampleSubDetail: SubmissionDetail = {
  ...sampleBatch.submissions[0],
  results: [
    {
      id: 'qr-1',
      submissionId: 's-1',
      paperQuestionId: null,
      orderIndex: 0,
      questionNo: '19',
      page: 1,
      pages: [1],
      anchorY: 200,
      verdict: 'partial',
      score: 5,
      maxScore: 6,
      status: 'ok',
      studentAnswerLatex: 'x=2',
      studentSteps: ['2x=4', 'x=2'],
      stepScores: [{ stepId: 'r-1', step: '移项', score: 5, maxScore: 6, note: '' }],
      stepScoresOverridden: false,
      errorTag: 'other',
      comment: '教师判例：过程略简仅扣 1 分',
      wrongExcerptLatex: null,
      teacherOverridden: true,
      aiMeta: null,
      recheck: null,
      updatedAt: '2026-04-03T01:05:00.000Z',
      paperQuestion: null,
    },
  ],
};

describe('PR #3C Solve-Before-Grade 共享定锚与教师少样本尺度校准前端交互', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.updatePrefs.mockResolvedValue({ ...sampleTeacher, prefs: { ...sampleTeacher.prefs, defaultSolveBeforeGrade: false } });
    mockApi.listProviders.mockResolvedValue([]);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.getBatch.mockResolvedValue(sampleBatch);
    mockApi.getBatchStats.mockResolvedValue(sampleStats);
    mockApi.getSubmission.mockResolvedValue(sampleSubDetail);
    mockApi.updateBatchDraftStandard.mockResolvedValue(sampleBatch);
    mockApi.promoteBatchPaper.mockResolvedValue({
      paper: { id: 'p-new', title: '固化卷' },
      questionCount: 1,
      batch: { ...sampleBatch, paperId: 'p-new' },
      matched: 2,
    });
    mockApi.calibrateBatchQuestion.mockResolvedValue({
      queued: 1,
      exampleCount: 1,
      skippedOverridden: 0,
      skippedRegrading: 0,
      targetResultIds: ['qr-2'],
      exampleResultIds: ['qr-1'],
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('SettingsPage：支持切换默认启用独立求解定锚（defaultSolveBeforeGrade）', async () => {
    renderAt('/settings');
    const cb = await screen.findByRole('switch', { name: '无参考答案时先独立解题定标准' });
    expect(cb).toHaveAttribute('data-state', 'checked');
    fireEvent.click(cb);
    await waitFor(() => {
      expect(mockApi.updatePrefs).toHaveBeenCalledWith({ defaultSolveBeforeGrade: false });
    });
  });
});
