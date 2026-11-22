import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from 'react-router-dom';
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
  submissionPageUrl: (id: string, page: number) => `/api/v2/submissions/${id}/pages/${page}`,
  paperPageUrl: (id: string, page: number) => `/api/v2/papers/${id}/pages/${page}`,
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
    embeddingMode: 'auto',
    defaultHighRes: false,
    defaultSolveBeforeGrade: true,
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
  draftStandard: {
    status: 'ready',
    sourceSubmissionId: 's-1',
    solvingToken: null,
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
    const cb = await screen.findByRole('checkbox', { name: '默认启用无参考答案先解后批定锚' });
    expect(cb).toHaveAttribute('data-state', 'checked');
    fireEvent.click(cb);
    await waitFor(() => {
      expect(mockApi.updatePrefs).toHaveBeenCalledWith({ defaultSolveBeforeGrade: false });
    });
  });

  it('BatchDetailPage：展示批次共享标准卡片、支持编辑草稿标准（携带乐观锁）、一键固化为正式试卷与同题少样本尺度校准', async () => {
    renderAt('/batches/b-3c');
    expect(await screen.findByText('批次共享标准（Solve-Before-Grade）')).toBeInTheDocument();
    expect(screen.getByText(/已定锚 · 1 题 · 共 6 分/)).toBeInTheDocument();

    // 1. 打开草稿标准编辑器，修改标准答案并保存（携带 expectedUpdatedAt）
    fireEvent.click(screen.getByRole('button', { name: /查看 \/ 编辑草稿标准/ }));
    const ansInput = await screen.findByLabelText('草稿题 1 标准答案');
    fireEvent.change(ansInput, { target: { value: '$x = 2$（已校对）' } });
    fireEvent.click(screen.getByRole('button', { name: '保存草稿标准' }));
    await waitFor(() => {
      expect(mockApi.updateBatchDraftStandard).toHaveBeenCalledWith(
        'b-3c',
        expect.objectContaining({
          expectedUpdatedAt: '2026-04-03T01:00:00.000Z',
          questions: [
            expect.objectContaining({
              no: '19',
              answerLatex: '$x = 2$（已校对）',
            }),
          ],
        }),
      );
    });

    // 2. 一键从草稿标准固化为正式试卷（fromDraft: true）
    fireEvent.click(screen.getByRole('button', { name: /一键固化为标准试卷/ }));
    await waitFor(() => {
      expect(mockApi.promoteBatchPaper).toHaveBeenCalledWith('b-3c', {
        fromDraft: true,
        title: '高二数学定锚测试 · 标准试卷',
      });
    });

    // 3. 切换至「逐题平均分与共性错题」Tab 触发同题尺度校准弹窗并提交
    fireEvent.click(screen.getByRole('button', { name: /逐题平均分与共性错题/ }));
    const calBtn = await screen.findByRole('button', { name: '第 19 题尺度校准' });
    fireEvent.click(calBtn);

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('张三')).toBeInTheDocument();
    fireEvent.change(within(dialog).getByPlaceholderText(/只扣漏写定义域/), {
      target: { value: '严格对齐张三的扣分标准' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '启动全班本题校准' }));
    await waitFor(() => {
      expect(mockApi.calibrateBatchQuestion).toHaveBeenCalledWith('b-3c', {
        questionNo: '19',
        exampleResultIds: ['qr-1'],
        instructions: '严格对齐张三的扣分标准',
        includeAlreadyOverridden: false,
      });
    });
  });

  it('SubmissionGradePage：人工确认过的题卡显示「以此题校准全班」，一键提交同题尺度校准', async () => {
    renderAt('/batches/b-3c/submissions/s-1');
    const btn = await screen.findByRole('button', { name: /以此题校准全班/ });
    fireEvent.click(btn);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/锚点判例：张三 · 第 19 题/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '确认校准全班本题' }));
    await waitFor(() => {
      expect(mockApi.calibrateBatchQuestion).toHaveBeenCalledWith('b-3c', {
        questionNo: '19',
        exampleResultIds: ['qr-1'],
        includeAlreadyOverridden: false,
      });
    });
  });
});
