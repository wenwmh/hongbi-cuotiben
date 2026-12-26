import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RouterProvider } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import { AppProviders, } from '@/app/providers';
import { createAppRouter } from '@/app/router';
import { ApiError } from '@/lib/api';
import type { AssignmentDetailView, AssignmentSummaryView } from '@/lib/assignmentsApi';
import { bumpSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listClasses: vi.fn(),
  createClass: vi.fn(),
  listClassStudents: vi.fn(),
  getClassStudentMistakes: vi.fn(),
  addClassStudents: vi.fn(),
  listPapers: vi.fn(),
  listProviders: vi.fn(),
  listPromptTemplates: vi.fn(),
  listBatches: vi.fn(),
  getBatch: vi.fn(),
  getBatchStats: vi.fn(),
  getSubmission: vi.fn(),
  patchResult: vi.fn(),
}));

const mockAssignmentsApi = vi.hoisted(() => ({
  listAssignments: vi.fn(),
  getAssignment: vi.fn(),
  createAssignment: vi.fn(),
  updateAssignment: vi.fn(),
  deleteAssignment: vi.fn(),
  gradeAssignment: vi.fn(),
  returnAssignment: vi.fn(),
  removeClassStudent: vi.fn(),
  assignmentAttachmentUrl: (assignmentId: string, index: number) =>
    `/api/assignments/${encodeURIComponent(assignmentId)}/attachments/${index}`,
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

vi.mock('@/lib/assignmentsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/assignmentsApi')>();
  return {
    ...actual,
    assignmentsApi: { ...actual.assignmentsApi, ...mockAssignmentsApi },
  };
});

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderAt(path: string, client?: QueryClient) {
  const queryClient =
    client ??
    new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  const router = createAppRouter([path]);
  const view = render(
    <AppProviders client={queryClient}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return { ...view, router, client: queryClient };
}

const TEACHER = {
  id: 'u1',
  username: 'teacher_chen',
  role: 'teacher' as const,
  disabled: false,
  prefs: {
    locale: 'zh-CN',
    defaultHighRes: true,
    defaultSolveBeforeGrade: false,
    defaultRecheckMode: 'smart' as const,
  },
  createdAt: '2026-04-01T00:00:00.000Z',
};

const CLASSES = [
  { id: 'c1', ownerId: 'u1', name: '八年级 3 班', code: '382914', createdAt: '2026-04-01T00:00:00.000Z' },
  { id: 'c2', ownerId: 'u1', name: '八年级 4 班', code: '904512', createdAt: '2026-04-02T00:00:00.000Z' },
];

const STUDENTS = [
  {
    id: 'stu1',
    username: 'chen_ming',
    role: 'student' as const,
    disabled: false,
    prefs: { locale: 'zh-CN' },
    createdAt: '2026-04-01T08:00:00.000Z',
  },
  {
    id: 'stu2',
    username: 'lin_yue',
    role: 'student' as const,
    disabled: false,
    prefs: { locale: 'zh-CN' },
    createdAt: '2026-04-01T08:10:00.000Z',
  },
  {
    id: 'stu3',
    username: 'wang_hao',
    role: 'student' as const,
    disabled: false,
    prefs: { locale: 'zh-CN' },
    createdAt: '2026-04-01T08:20:00.000Z',
  },
];

const PAPERS = [
  {
    id: 'p1',
    ownerId: 'u1',
    title: '二次函数单元测试卷',
    subject: '数学',
    promptTemplateId: null,
    sourceFiles: [{ key: 'k-p1', mime: 'application/pdf' as const, name: 'paper.pdf', bytes: 2048 }],
    answerFiles: [],
    status: 'done' as const,
    fullLatex: '',
    pageCount: 2,
    progressText: '',
    error: null,
    createdAt: '2026-04-01T00:00:00.000Z',
    updatedAt: '2026-04-01T00:00:00.000Z',
  },
];

const SAMPLE_SUMMARY: AssignmentSummaryView = {
  id: 'a1',
  ownerId: 'u1',
  classId: 'c1',
  batchId: 'b-asgn-1',
  title: '第 3 周周末作业 · 二次函数图像与性质',
  description: '完成讲义 1–12 题，解答题须保留配方法与画图过程。',
  attachments: [
    { key: 'att/1.pdf', mime: 'application/pdf', name: '周末作业题面.pdf', bytes: 184320 },
  ],
  dueAt: '2026-12-20T12:00:00.000Z',
  allowResubmit: true,
  status: 'open',
  createdAt: '2026-04-03T01:00:00.000Z',
  updatedAt: '2026-04-03T01:00:00.000Z',
  className: '八年级 3 班',
  paperId: 'p1',
  showAnswers: false,
  counts: {
    studentCount: 6,
    submittedCount: 5,
    gradingCount: 1,
    gradedCount: 3,
    needsReviewCount: 1,
    returnedCount: 1,
  },
};

const SAMPLE_DETAIL: AssignmentDetailView = {
  id: 'a1',
  ownerId: 'u1',
  classId: 'c1',
  batchId: 'b-asgn-1',
  title: '第 3 周周末作业 · 二次函数图像与性质',
  description: '完成讲义 1–12 题，解答题须保留配方法与画图过程。',
  attachments: [
    { key: 'att/1.pdf', mime: 'application/pdf', name: '周末作业题面.pdf', bytes: 184320 },
  ],
  dueAt: '2026-12-20T12:00:00.000Z',
  allowResubmit: true,
  status: 'open',
  createdAt: '2026-04-03T01:00:00.000Z',
  updatedAt: '2026-04-03T01:00:00.000Z',
  className: '八年级 3 班',
  showAnswers: false,
  batch: {
    id: 'b-asgn-1',
    title: '第 3 周周末作业 · 二次函数图像与性质',
    paperId: 'p1',
    providerId: null,
    promptTemplateId: null,
    highRes: true,
    solveBeforeGrade: false,
    recheckMode: 'smart',
    published: false,
    showAnswers: false,
    referenceText: '',
    instructions: '',
  },
  counts: {
    studentCount: 6,
    submittedCount: 5,
    gradingCount: 1,
    gradedCount: 3,
    needsReviewCount: 1,
    returnedCount: 1,
  },
  roster: [
    {
      studentId: 'stu-not-sub',
      username: 'zhao_lei',
      state: 'not_submitted',
      revision: 0,
      fileCount: 0,
      note: '',
      submittedAt: null,
      returnedAt: null,
      teacherNote: '',
      submissionId: null,
      submissionStatus: null,
      totalScore: null,
      maxScore: null,
      needsReviewCount: 0,
      submissionError: null,
    },
    {
      studentId: 'stu-submitted',
      username: 'chen_ming',
      state: 'submitted',
      revision: 2,
      fileCount: 3,
      note: '重拍了第 2 页',
      submittedAt: '2026-04-03T02:10:00.000Z',
      returnedAt: null,
      teacherNote: '',
      submissionId: null,
      submissionStatus: null,
      totalScore: null,
      maxScore: null,
      needsReviewCount: 0,
      submissionError: null,
    },
    {
      studentId: 'stu-grading',
      username: 'sun_qi',
      state: 'grading',
      revision: 1,
      fileCount: 2,
      note: '',
      submittedAt: '2026-04-03T02:15:00.000Z',
      returnedAt: null,
      teacherNote: '',
      submissionId: 'sub-grading',
      submissionStatus: 'grading',
      totalScore: null,
      maxScore: null,
      needsReviewCount: 0,
      submissionError: null,
    },
    {
      studentId: 'stu-review',
      username: 'lin_yue',
      state: 'graded',
      revision: 1,
      fileCount: 2,
      note: '',
      submittedAt: '2026-04-03T02:20:00.000Z',
      returnedAt: null,
      teacherNote: '',
      submissionId: 'sub-review',
      submissionStatus: 'done',
      totalScore: 84,
      maxScore: 100,
      needsReviewCount: 2,
      submissionError: null,
    },
    {
      studentId: 'stu-ready',
      username: 'wang_hao',
      state: 'graded',
      revision: 1,
      fileCount: 2,
      note: '',
      submittedAt: '2026-04-03T02:25:00.000Z',
      returnedAt: null,
      teacherNote: '',
      submissionId: 'sub-ready',
      submissionStatus: 'done',
      totalScore: 95,
      maxScore: 100,
      needsReviewCount: 0,
      submissionError: null,
    },
    {
      studentId: 'stu-returned',
      username: 'zhou_xin',
      state: 'returned',
      revision: 1,
      fileCount: 2,
      note: '',
      submittedAt: '2026-04-03T02:30:00.000Z',
      returnedAt: '2026-04-03T04:00:00.000Z',
      teacherNote: '步骤工整，继续保持',
      submissionId: 'sub-returned',
      submissionStatus: 'done',
      totalScore: 98,
      maxScore: 100,
      needsReviewCount: 0,
      submissionError: null,
    },
  ],
};

const SAMPLE_BATCH_SUMMARY = {
  id: 'b-asgn-1',
  ownerId: 'u1',
  classId: 'c1',
  paperId: 'p1',
  providerId: null,
  promptTemplateId: null,
  highRes: true,
  solveBeforeGrade: false,
  recheckMode: 'smart' as const,
  title: '第 3 周周末作业 · 二次函数图像与性质',
  referenceText: '',
  referenceFiles: [],
  instructions: '',
  published: false,
  showAnswers: false,
  summaryReport: '',
  summaryStatus: 'idle' as const,
  summaryError: null,
  draftStandard: null,
  createdAt: '2026-04-03T01:00:00.000Z',
  counts: { total: 4, done: 3, running: 1, failed: 0, needsReview: 2 },
};

const SAMPLE_BATCH_DETAIL = {
  ...SAMPLE_BATCH_SUMMARY,
  paper: PAPERS[0],
  submissions: [
    {
      id: 'sub-grading',
      batchId: 'b-asgn-1',
      ownerId: 'u1',
      studentId: 'stu-grading',
      requestId: 'req-g',
      sourceRevision: null,
      label: 'sun_qi',
      sourceFiles: [],
      pageCount: 2,
      status: 'grading' as const,
      progressText: '正在批改第 1 页',
      totalScore: null,
      maxScore: null,
      needsReviewCount: 0,
      error: null,
      createdAt: '2026-04-03T02:15:00.000Z',
      updatedAt: '2026-04-03T02:15:00.000Z',
    },
    {
      id: 'sub-review',
      batchId: 'b-asgn-1',
      ownerId: 'u1',
      studentId: 'stu-review',
      requestId: 'req-r',
      sourceRevision: null,
      label: 'lin_yue',
      sourceFiles: [],
      pageCount: 2,
      status: 'done' as const,
      progressText: '',
      totalScore: 84,
      maxScore: 100,
      needsReviewCount: 2,
      error: null,
      createdAt: '2026-04-03T02:20:00.000Z',
      updatedAt: '2026-04-03T02:20:00.000Z',
    },
    {
      id: 'sub-ready',
      batchId: 'b-asgn-1',
      ownerId: 'u1',
      studentId: 'stu-ready',
      requestId: 'req-ok',
      sourceRevision: null,
      label: 'wang_hao',
      sourceFiles: [],
      pageCount: 2,
      status: 'done' as const,
      progressText: '',
      totalScore: 95,
      maxScore: 100,
      needsReviewCount: 0,
      error: null,
      createdAt: '2026-04-03T02:25:00.000Z',
      updatedAt: '2026-04-03T02:25:00.000Z',
    },
    {
      id: 'sub-returned',
      batchId: 'b-asgn-1',
      ownerId: 'u1',
      studentId: 'stu-returned',
      requestId: 'req-ret',
      sourceRevision: null,
      label: 'zhou_xin',
      sourceFiles: [],
      pageCount: 2,
      status: 'done' as const,
      progressText: '',
      totalScore: 98,
      maxScore: 100,
      needsReviewCount: 0,
      error: null,
      createdAt: '2026-04-03T02:30:00.000Z',
      updatedAt: '2026-04-03T02:30:00.000Z',
    },
  ],
};

const SAMPLE_BATCH_STATS = [
  {
    questionNo: '12',
    paperQuestionId: 'pq-12',
    stemLatex: '求抛物线 y=x^2-4x+3 的顶点坐标',
    count: 3,
    wrongCount: 2,
    errorRate: 0.67,
    averageScore: 5.5,
    maxScore: 10,
    errorTagCounts: { calculation: 2 },
    samples: [
      {
        resultId: 'res-rev-12',
        submissionId: 'sub-review',
        label: 'lin_yue',
        score: 4,
        maxScore: 10,
        verdict: 'review' as const,
        status: 'needs_review' as const,
        page: 2,
      },
      {
        resultId: 'res-ok-12',
        submissionId: 'sub-ready',
        label: 'wang_hao',
        score: 8,
        maxScore: 10,
        verdict: 'partial' as const,
        status: 'ok' as const,
        page: 2,
      },
      {
        resultId: 'res-ret-12',
        submissionId: 'sub-returned',
        label: 'zhou_xin',
        score: 10,
        maxScore: 10,
        verdict: 'correct' as const,
        status: 'ok' as const,
        page: 2,
      },
    ],
  },
];

describe('PR 2：「作业与阅卷」大合流、净化班级花名册、诊断台与跨卷连续裁定', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue(TEACHER);
    mockApi.listClasses.mockResolvedValue(CLASSES);
    mockApi.listClassStudents.mockResolvedValue(STUDENTS);
    mockApi.getClassStudentMistakes.mockResolvedValue({
      classId: 'c1',
      className: '八年级 3 班',
      studentId: 'stu2',
      studentUsername: 'lin_yue',
      summary: {
        totalCount: 2,
        returnedCount: 1,
        correctedCount: 1,
        pendingCount: 1,
        masteredCount: 1,
      },
      items: [
        {
          questionResultId: 'qr-lin-1',
          teacherMistakeId: 'tm-1',
          paperQuestionId: 'pq-12',
          title: '二次函数顶点配方',
          questionNo: '12',
          page: 2,
          verdict: 'wrong',
          errorTag: 'calculation',
          stemLatex: '求抛物线 $y = x^2 - 4x + 3$ 的顶点坐标。',
          studentWrongLatex: '写成 $(-2, -1)$',
          analysisLatex: '配方得 $y = (x-2)^2 - 1$，顶点为 $(2, -1)$。',
          comment: '横坐标符号相反',
          figureSvg: null,
          figureMode: 'auto',
          hasFigureImage: false,
          figureImageUrl: null,
          batchId: 'b-asgn-1',
          batchTitle: '第 3 周周末作业 · 二次函数图像与性质',
          submissionId: 'sub-review',
          score: 4,
          maxScore: 10,
          createdAt: '2026-04-03T03:00:00.000Z',
          returned: true,
          studentCorrected: true,
          studentMastered: true,
          correctionCount: 1,
          latestCorrectionAt: '2026-04-03T06:00:00.000Z',
          latestCorrectionAnswer: '$(2, -1)$',
          latestCorrectionNote: '配方注意括号内减号',
          latestCorrectionHasImage: false,
          latestAiVerdict: 'correct',
          latestAiSummary: '顶点坐标订正完全正确。',
        },
        {
          questionResultId: 'qr-lin-2',
          teacherMistakeId: 'tm-2',
          paperQuestionId: null,
          title: '含参一元二次方程根的讨论',
          questionNo: '15',
          page: 3,
          verdict: 'partial',
          errorTag: 'concept',
          stemLatex: '方程 $mx^2 + 2x - 1 = 0$ 有两个不等实根，求 $m$ 范围。',
          studentWrongLatex: '$m > -1$',
          analysisLatex: '需满足 $m \\ne 0$ 且 $\\Delta > 0$。',
          comment: '漏写首项系数非零',
          figureSvg: null,
          figureMode: 'auto',
          hasFigureImage: false,
          figureImageUrl: null,
          batchId: 'b-asgn-1',
          batchTitle: '第 3 周周末作业 · 二次函数图像与性质',
          submissionId: 'sub-review',
          score: 3,
          maxScore: 6,
          createdAt: '2026-04-03T03:05:00.000Z',
          returned: false,
          studentCorrected: false,
          studentMastered: false,
          correctionCount: 0,
          latestCorrectionAt: null,
          latestCorrectionAnswer: null,
          latestCorrectionNote: null,
          latestCorrectionHasImage: false,
          latestAiVerdict: null,
          latestAiSummary: null,
        },
      ],
    });
    mockApi.listPapers.mockResolvedValue(PAPERS);
    mockApi.listProviders.mockResolvedValue([
      {
        id: 'prov1',
        ownerId: 'u1',
        name: 'GPT-5 阅卷',
        api: 'openai-responses',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-5',
        thinking: 'medium',
        embeddingModel: null,
        shared: true,
        inputCost: 0,
        outputCost: 0,
        hasApiKey: true,
        createdAt: '2026-04-01T00:00:00.000Z',
      },
    ]);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.listBatches.mockResolvedValue([SAMPLE_BATCH_SUMMARY]);
    mockApi.getBatch.mockResolvedValue(SAMPLE_BATCH_DETAIL);
    mockApi.getBatchStats.mockResolvedValue(SAMPLE_BATCH_STATS);
    mockAssignmentsApi.listAssignments.mockResolvedValue([SAMPLE_SUMMARY]);
    mockAssignmentsApi.getAssignment.mockResolvedValue(SAMPLE_DETAIL);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('净化后的 ClassesPage：纯粹展示 6 位班级码分享条 + 学生花名册 + 移出学生 ConfirmDialog，并提供跳往合流工作台入口', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    mockAssignmentsApi.removeClassStudent
      .mockRejectedValueOnce(new ApiError(500, '网络抖动，移出失败'))
      .mockResolvedValueOnce(undefined);

    const { router } = renderAt('/classes');
    expect(await screen.findByRole('heading', { name: '八年级 3 班' })).toBeInTheDocument();
    expect(screen.getByText('发到班级群，新生注册或老生登录均可自助加入本班')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /批量录入学生/ })).toBeInTheDocument();

    // 已彻底移除旧版「班级作业 / 学生花名册」双轨嵌套 Tab
    expect(screen.queryByRole('button', { name: /班级作业/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /发布班级作业/ })).toBeNull();

    // 快捷跳转入口指向合流后的 /batches?classId=c1
    const viewBatchesLink = screen.getByRole('link', { name: /查看本班作业与阅卷/ });
    expect(viewBatchesLink).toHaveAttribute('href', '/batches?classId=c1');

    fireEvent.click(screen.getByRole('button', { name: '复制班级码' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('382914'));

    fireEvent.click(screen.getByRole('button', { name: '复制班级邀请链接' }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/join?code=382914`),
    );

    // 首屏直接呈现花名册，支持移出学生（ConfirmDialog 失败常驻重试、成功关闭）
    expect(await screen.findByText('lin_yue')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '移出班级 lin_yue' }));
    const alertDialog = await screen.findByRole('alertdialog');
    expect(within(alertDialog).getByText(/确认将「lin_yue」移出班级/)).toBeInTheDocument();

    fireEvent.click(within(alertDialog).getByRole('button', { name: '确认移出' }));
    expect(await within(alertDialog).findByRole('alert')).toHaveTextContent('网络抖动，移出失败');

    fireEvent.click(within(alertDialog).getByRole('button', { name: '确认移出' }));
    await waitFor(() =>
      expect(mockAssignmentsApi.removeClassStudent).toHaveBeenCalledWith('c1', 'stu2'),
    );
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());

    vi.stubGlobal('fetch', async () => Response.json({
      assessments: [], terms: [], classes: [{ id: 'c1', name: '一班' }],
    }));
    try {
      fireEvent.click(screen.getByRole('button', { name: /给本班布置作业/ }));
      expect(await screen.findByLabelText('班级')).toHaveValue('c1');
      expect(router.state.location.pathname).toBe('/assessments');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('PR 3 ClassesPage：花名册按学生穿透查看个人错题与订正档案抽屉、跳原答卷/错题池与专属巩固卷打印预览', async () => {
    renderAt('/classes');
    expect(await screen.findByText('lin_yue')).toBeInTheDocument();

    // 点击学生行「查看错题档案」滑出右侧 Sheet 抽屉
    fireEvent.click(screen.getByRole('button', { name: '查看错题档案 lin_yue' }));
    await waitFor(() => {
      expect(mockApi.getClassStudentMistakes).toHaveBeenCalledWith('c1', 'stu2');
    });

    const sheet = await screen.findByRole('dialog');
    expect(within(sheet).getByText('lin_yue · 错题与订正档案')).toBeInTheDocument();
    // 顶部汇总统计
    const summaryBar = sheet.querySelector('[data-slot="student-mistake-summary"]') as HTMLElement;
    expect(summaryBar).not.toBeNull();
    expect(summaryBar).toHaveTextContent('累计错题');
    expect(summaryBar).toHaveTextContent('2');
    expect(summaryBar).toHaveTextContent('已订正');
    expect(summaryBar).toHaveTextContent('待订正');

    // 逐题展示原题、错误作答、测评深链与学生端订正/AI复批状态
    expect(within(sheet).getByText('学生已掌握')).toBeInTheDocument();
    expect(within(sheet).getByText('✓ 订正正确')).toBeInTheDocument();
    expect(within(sheet).getByText('未发还学生')).toBeInTheDocument();
    expect(within(sheet).getByText(/顶点坐标订正完全正确/)).toBeInTheDocument();

    const subLinks = within(sheet).getAllByRole('link', { name: /第 3 周周末作业/ });
    expect(subLinks[0]).toHaveAttribute(
      'href',
      '/batches/b-asgn-1/submissions/sub-review?resultId=qr-lin-1&page=2',
    );

    // 快捷联动至高频错题 /mistakes?classId=c1&studentId=stu2
    const poolLink = within(sheet).getByRole('link', { name: /在高频错题查看/ });
    expect(poolLink).toHaveAttribute('href', '/mistakes?classId=c1&studentId=stu2');

    // 切换专属错题巩固卷打印预览，并支持 Esc 关闭抽屉
    fireEvent.click(within(sheet).getByRole('button', { name: /打印错题巩固卷/ }));
    expect(await within(sheet).findByText(/八年级 3 班 · lin_yue 专属错题巩固卷/)).toBeInTheDocument();
    expect(within(sheet).getByRole('button', { name: /打印 \/ 存为 PDF/ })).toBeInTheDocument();

    fireEvent.keyDown(sheet, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('assignmentsApi 客户端会话隔离与错误处理契约', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('使用 credentials: include 发起请求、解析 ApiError、处理 204，并在会话 epoch 变化后丢弃过期响应', async () => {
    const actualMod = await vi.importActual<typeof import('@/lib/assignmentsApi')>('@/lib/assignmentsApi');

    expect(actualMod.assignmentsApi.assignmentAttachmentUrl('asgn/1', 2)).toBe(
      '/api/assignments/asgn%2F1/attachments/2',
    );

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // 1. 204 DELETE
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(actualMod.assignmentsApi.removeClassStudent('c1', 'stu1')).resolves.toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/classes/c1/students/stu1',
      expect.objectContaining({ method: 'DELETE', credentials: 'include' }),
    );

    // 2. 非 2xx JSON 错误映射为 ApiError
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: '班级不存在' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expect(actualMod.assignmentsApi.listAssignments('ghost')).rejects.toMatchObject({
      name: 'ApiError',
      status: 404,
      message: '班级不存在',
    });

    // 3. 请求在途时会话切换 -> 抛出 StaleSessionError
    const pendingFetch = deferred<Response>();
    fetchSpy.mockReturnValueOnce(pendingFetch.promise);
    const reqPromise = actualMod.assignmentsApi.listAssignments('c1');
    bumpSessionEpoch();
    pendingFetch.resolve(
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expect(reqPromise).rejects.toBeInstanceOf(StaleSessionError);
  });
});
