import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RouterProvider } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import { AppProviders, createAppQueryClient } from '@/app/providers';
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
    const username = 'roster_12345678-1234-1234-1234-123456789abc';
    mockApi.listClassStudents.mockResolvedValue([
      ...STUDENTS, { ...STUDENTS[0], id: 'internal', username, displayName: '小明', allowPasswordReset: true },
    ]);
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
    expect(screen.getByRole('button', { name: /录入学生名单/ })).toBeVisible();
    fireEvent.click(screen.getByText('开放学生端登录（可选）'));
    const row = (await screen.findByText('小明')).closest('tr')!;
    expect(row).toHaveTextContent('未开通登录账号');
    expect(row.outerHTML).not.toContain(username);
    expect(within(row).queryByRole('button', { name: '重置临时密码' })).toBeNull();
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

    // 点击「给本班布置作业」自动跳转到 /batches 并唤起预选本班的「发布班级在线作业」弹窗
    fireEvent.click(screen.getByRole('button', { name: /给本班布置作业/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/batches'));
    const createDialog = await screen.findByRole('dialog');
    expect(within(createDialog).getByRole('button', { name: '发布班级在线作业' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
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

    // 快捷联动至高频错题与个人历史错题本
    const historyLink = within(sheet).getByRole('link', { name: /个人历史错题本/ });
    expect(historyLink).toHaveAttribute('href', '/mistakes?view=history&classId=c1&studentId=stu2');
    const poolLink = within(sheet).getByRole('link', { name: /在高频错题查看/ });
    expect(poolLink).toHaveAttribute('href', '/mistakes?classId=c1&studentId=stu2');

    // 切换专属错题巩固卷打印预览（默认留白不印原错解，按需可开启附原错解记录），并支持 Esc 关闭抽屉
    fireEvent.click(within(sheet).getByRole('button', { name: /打印错题巩固卷/ }));
    expect(await within(sheet).findByText(/八年级 3 班 · lin_yue 专属错题巩固卷/)).toBeInTheDocument();
    expect(within(sheet).getByRole('button', { name: /打印 \/ 存为 PDF/ })).toBeInTheDocument();
    const previewBody = sheet.querySelector('[data-slot="worksheet-preview-body"]')!;
    expect(previewBody.textContent).not.toContain('写成');
    const wrongToggle = within(sheet).getByLabelText('附原错解记录');
    expect(wrongToggle).not.toBeChecked();
    fireEvent.click(wrongToggle);
    expect(previewBody.textContent).toContain('原错解');
    expect(previewBody.textContent).toContain('写成');

    fireEvent.keyDown(sheet, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  // @regression HB-REG-CARBON-WAVE3-20270101
  it('花名册错题档案抽屉导出时透传「附原错解记录」includeStudentWrong 参数', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response('zip-bytes', { headers: { 'Content-Type': 'application/zip' } }),
    );
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:student-export');
    URL.revokeObjectURL = vi.fn();
    try {
      renderAt('/classes');
      expect(await screen.findByText('lin_yue')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '查看错题档案 lin_yue' }));
      const sheet = await screen.findByRole('dialog');
      await within(sheet).findByText('学生已掌握');
      fireEvent.click(within(sheet).getByRole('button', { name: /打印错题巩固卷/ }));
      await within(sheet).findByText(/八年级 3 班 · lin_yue 专属错题巩固卷/);

      const triggerExport = async () => {
        const exportBtn = within(sheet).getByRole('button', { name: '导出' });
        fireEvent.keyDown(exportBtn, { key: 'Enter' });
        fireEvent.click(await screen.findByRole('menuitem', { name: '导出排版文件与配图 (.zip)' }));
        await waitFor(() => expect(clickSpy).toHaveBeenCalled());
      };

      await triggerExport();
      const firstCall = fetchSpy.mock.calls.find(([url]) => url === '/api/exports/worksheet');
      expect(JSON.parse(String(firstCall?.[1]?.body))).toMatchObject({ includeStudentWrong: false });

      fetchSpy.mockClear();
      clickSpy.mockClear();
      fireEvent.click(within(sheet).getByLabelText('附原错解记录'));
      await triggerExport();
      const secondCall = fetchSpy.mock.calls.find(([url]) => url === '/api/exports/worksheet');
      expect(JSON.parse(String(secondCall?.[1]?.body))).toMatchObject({ includeStudentWrong: true });
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      fetchSpy.mockRestore();
      clickSpy.mockRestore();
    }
  });

  it('合流列表页 BatchesPage：按 batchId 自动合并去重、零工程药丸，空引擎横条按普通教师与管理员分流引导', async () => {
    window.localStorage.removeItem('hb.hideSetupBanner');
    mockApi.listProviders.mockResolvedValue([]);

    // 1. 普通教师：引导联系学校管理员，绝不出现死链 /settings 或诱导填 API Key
    const teacherView = renderAt('/batches');
    expect(await screen.findByRole('heading', { name: '阅卷案头' })).toBeInTheDocument();
    expect(mockApi.listProviders).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '新建作业' }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(
      await screen.findByText('当前尚未接入全校 AI 阅卷引擎，请联系学校管理员在管理后台配置'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/API Key/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /前往管理后台接入 AI 引擎/ })).toBeNull();

    // 2. listBatches 与 listAssignments 同时返回 batchId='b-asgn-1' 时自动合并为唯一一行，且不挂任何工程胶囊
    const ledger = document.querySelector('[data-slot="assessment-ledger"]') as HTMLElement;
    expect(ledger).not.toBeNull();
    const rows = ledger.querySelectorAll('[data-slot="assessment-ledger-row"]');
    expect(rows).toHaveLength(1);
    const links = within(ledger).getAllByRole('link');
    expect(links).toHaveLength(2);
    expect(links[1]).toHaveAttribute('href', '/batches/b-asgn-1/review');
    expect(links[0]).toHaveAttribute('href', '/batches/b-asgn-1');
    expect(links[0]).toHaveTextContent('第 3 周周末作业 · 二次函数图像与性质');
    expect(rows[0]).toHaveTextContent('在线作业');
    expect(rows[0]).toHaveTextContent('已交 5 / 6');
    expect(screen.queryByText(/2400px/)).toBeNull();
    expect(screen.queryByText(/智能挑刺复核/)).toBeNull();
    teacherView.unmount();

    // 3. 管理员：提供「前往管理后台接入 AI 引擎 →」按钮直达 /admin/engines
    mockApi.me.mockResolvedValue({ ...TEACHER, role: 'admin' as const, username: 'admin_root' });
    const adminView = renderAt('/batches');
    fireEvent.click(await screen.findByRole('button', { name: '新建作业' }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    const adminBtn = await screen.findByRole('button', { name: /前往管理后台接入 AI 引擎/ });
    expect(adminBtn).toBeInTheDocument();
    adminView.unmount();
  });

  it('统一新建弹窗「发布班级在线作业」模式：行内校验聚焦、同帧防重提、500 保留草稿重试，成功后直达 /batches/:batchId', async () => {
    const pendingCreate = deferred<AssignmentDetailView>();
    const createdDetail: AssignmentDetailView = {
      ...SAMPLE_DETAIL,
      id: 'a-created',
      batchId: 'b-created',
      title: '一元二次方程巩固练习',
      description: '请写出完整解题步骤',
      showAnswers: true,
      allowResubmit: false,
      batch: { ...SAMPLE_DETAIL.batch, id: 'b-created', title: '一元二次方程巩固练习' },
    };
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.getBatch.mockResolvedValue({
      ...SAMPLE_BATCH_DETAIL,
      id: 'b-created',
      title: '一元二次方程巩固练习',
    });
    mockAssignmentsApi.listAssignments.mockResolvedValue([
      { ...SAMPLE_SUMMARY, id: 'a-created', batchId: 'b-created', title: '一元二次方程巩固练习' },
    ]);
    mockAssignmentsApi.createAssignment
      .mockReturnValueOnce(pendingCreate.promise)
      .mockResolvedValueOnce(createdDetail);
    mockAssignmentsApi.getAssignment.mockResolvedValue(createdDetail);

    const { router } = renderAt('/batches?create=assignment&classId=c1');
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('combobox', { name: '目标班级' });
    const footer = dialog.querySelector('[data-slot="dialog-footer"]') as HTMLElement;
    expect(footer).not.toBeNull();

    // 1. 空标题提交 -> 行内报错 + 聚焦
    fireEvent.click(within(footer).getByRole('button', { name: '发布班级作业' }));
    const titleInput = within(dialog).getByLabelText(/作业标题/) as HTMLInputElement;
    expect(within(dialog).getByRole('alert')).toHaveTextContent('请填写作业标题');
    expect(titleInput).toHaveAttribute('aria-invalid', 'true');
    await waitFor(() => expect(document.activeElement).toBe(titleInput));
    expect(mockAssignmentsApi.createAssignment).not.toHaveBeenCalled();

    // 2. 填写完整表单（含要求、两个开关、可折叠高级批改策略）
    fireEvent.change(titleInput, { target: { value: '一元二次方程巩固练习' } });
    fireEvent.change(within(dialog).getByLabelText(/作业要求与说明/), {
      target: { value: '请写出完整解题步骤' },
    });

    const allowResubmitSwitch = within(dialog).getByLabelText('允许送批前改交');
    const showAnswersSwitch = within(dialog).getByLabelText('发还时向学生公开参考答案与解析');
    expect(allowResubmitSwitch).toHaveAttribute('aria-checked', 'true');
    expect(showAnswersSwitch).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(allowResubmitSwitch);
    fireEvent.click(showAnswersSwitch);

    fireEvent.click(within(dialog).getByRole('button', { name: /本次批改 ·/ }));
    fireEvent.change(within(dialog).getByLabelText(/补充批改要求/), {
      target: { value: '漏写验根扣 2 分' },
    });

    // 3. 同帧双击仅发 1 次请求，pending 期间 Esc 不关闭
    const submitBtn = within(footer).getByRole('button', { name: '发布班级作业' });
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);
    await waitFor(() => expect(mockAssignmentsApi.createAssignment).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockAssignmentsApi.createAssignment).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // 4. 服务端 500 报错常驻底栏且保留草稿，原地重试成功并导航至 /batches/b-created
    await act(async () => {
      pendingCreate.reject(new ApiError(500, '保存作业失败，请稍后重试'));
      await pendingCreate.promise.catch(() => {});
    });
    expect(within(footer).getByRole('alert')).toHaveTextContent('保存作业失败，请稍后重试');
    expect(titleInput.value).toBe('一元二次方程巩固练习');

    fireEvent.click(within(footer).getByRole('button', { name: '发布班级作业' }));
    await waitFor(() => expect(mockAssignmentsApi.createAssignment).toHaveBeenCalledTimes(2));
    expect(mockAssignmentsApi.createAssignment).toHaveBeenLastCalledWith(
      expect.objectContaining({
        classId: 'c1',
        title: '一元二次方程巩固练习',
        description: '请写出完整解题步骤',
        allowResubmit: false,
        showAnswers: true,
        instructions: '漏写验根扣 2 分',
        attachments: [],
      }),
    );

    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/batches/b-created');
      expect(screen.getByRole('heading', { name: '一元二次方程巩固练习' })).toBeInTheDocument();
    });
  });

  // @invariant HB-INV-BATCH-TABS
  it('BatchDetailPage 在线作业诊断与收发闭环：分诊横条、一人一点分数分布、批次视图切换、送批与拦截发还、控制条操作', async () => {
    mockAssignmentsApi.gradeAssignment
      .mockResolvedValueOnce({
        queuedIds: ['stu-submitted'],
        skipped: [{ studentId: 'stu-not-sub', reason: '该学生尚未提交作业' }],
      })
      .mockResolvedValueOnce({ queuedIds: ['stu-submitted'], skipped: [] });

    mockAssignmentsApi.returnAssignment
      .mockResolvedValueOnce({
        returnedIds: ['stu-ready'],
        skipped: [
          {
            studentId: 'stu-review',
            reason: '仍有 2 道存疑题未核对，请先核清后再发还',
          },
        ],
      })
      .mockResolvedValueOnce({ returnedIds: ['stu-ready'], skipped: [] })
      .mockResolvedValueOnce({ returnedIds: ['stu-returned'], skipped: [] });

    mockAssignmentsApi.updateAssignment
      .mockResolvedValueOnce({ ...SAMPLE_DETAIL, status: 'closed' })
      .mockResolvedValueOnce({ ...SAMPLE_DETAIL, status: 'closed', showAnswers: true });
    mockAssignmentsApi.deleteAssignment.mockResolvedValueOnce(undefined);

    const { router } = renderAt('/batches/b-asgn-1');
    expect(await screen.findByRole('heading', { name: SAMPLE_DETAIL.title })).toBeInTheDocument();
    expect(await screen.findByText('周末作业题面.pdf')).toBeInTheDocument();

    // 1. 待裁定分诊横条 + 分数分布点阵（3 名已完成学生 = 3 颗圆点）
    const triage = document.querySelector('[data-slot="batch-triage-callout"]') as HTMLElement;
    expect(triage).not.toBeNull();
    expect(triage).toHaveTextContent('1 份答卷共 2 处存疑待你裁定');
    expect(within(triage).getByRole('button', { name: /开始连续裁定/ })).toBeInTheDocument();

    const dots = document.querySelectorAll('[data-slot="student-score-dot"]');
    expect(dots).toHaveLength(3);

    const tabs = within(screen.getByRole('group', { name: '批次视图切换' }));
    expect(tabs.getAllByRole('button')).toHaveLength(2);
    fireEvent.click(tabs.getByRole('button', { name: /逐题分析与讲评/ }));
    expect(tabs.getByRole('button', { name: /逐题分析与讲评/ })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(tabs.getByRole('button', { name: /答卷与成绩/ }));

    // 3. 在线作业收交名册各状态行与跳转链接
    const reviewRow = (await waitFor(() =>
      document.querySelector('[data-student-id="stu-review"]'),
    )) as HTMLElement;
    expect(reviewRow).not.toBeNull();
    expect(within(reviewRow).getByText('待核 2 题')).toBeInTheDocument();
    expect(within(reviewRow).getByText('请先核清存疑题')).toBeInTheDocument();
    expect(within(reviewRow).getByRole('button', { name: /发还/ })).toBeDisabled();
    expect(within(reviewRow).getByRole('link', { name: '去核对' })).toHaveAttribute(
      'href',
      '/batches/b-asgn-1/submissions/sub-review?filter=review',
    );

    const submittedRow = document.querySelector('[data-student-id="stu-submitted"]') as HTMLElement;
    expect(within(submittedRow).getByText('改交 v2')).toBeInTheDocument();
    expect(within(submittedRow).getByText('3 份文件')).toBeInTheDocument();

    const gradingRow = document.querySelector('[data-student-id="stu-grading"]') as HTMLElement;
    expect(within(gradingRow).getByRole('link', { name: '查看进度' })).toHaveAttribute(
      'href',
      '/batches/b-asgn-1/submissions/sub-grading',
    );

    const readyRow = document.querySelector('[data-student-id="stu-ready"]') as HTMLElement;
    expect(within(readyRow).getByRole('button', { name: '发还' })).not.toBeDisabled();
    const returnedRow = document.querySelector('[data-student-id="stu-returned"]') as HTMLElement;

    // 4. 批量送批 & 单人送批
    fireEvent.click(screen.getByRole('button', { name: /送批新交答卷（1）/ }));
    await waitFor(() => expect(mockAssignmentsApi.gradeAssignment).toHaveBeenCalledWith('a1'));
    expect(await screen.findByRole('status')).toHaveTextContent('zhao_lei：该学生尚未提交作业');

    fireEvent.click(within(submittedRow).getByRole('button', { name: '送批' }));
    await waitFor(() =>
      expect(mockAssignmentsApi.gradeAssignment).toHaveBeenCalledWith('a1', {
        studentIds: ['stu-submitted'],
      }),
    );

    // 5. 批量发还确认弹窗（附统一评语 + 存疑拦截跳过明细）+ 单人发还 / 更新发还
    fireEvent.click(screen.getByRole('button', { name: /发还已核清答卷给学生（1）/ }));
    const returnDialog = await screen.findByRole('dialog');
    expect(within(returnDialog).getByText(/含存疑题或未批完的答卷会自动拦截跳过/)).toBeInTheDocument();
    fireEvent.change(within(returnDialog).getByLabelText(/统一发还评语/), {
      target: { value: '请重点复习顶点坐标配方' },
    });
    fireEvent.click(within(returnDialog).getByRole('button', { name: /确认发还（1 份）/ }));
    await waitFor(() =>
      expect(mockAssignmentsApi.returnAssignment).toHaveBeenCalledWith('a1', {
        teacherNote: '请重点复习顶点坐标配方',
      }),
    );
    expect(await screen.findByRole('status')).toHaveTextContent(
      'lin_yue：仍有 2 道存疑题未核对，请先核清后再发还',
    );

    fireEvent.click(within(readyRow).getByRole('button', { name: '发还' }));
    await waitFor(() =>
      expect(mockAssignmentsApi.returnAssignment).toHaveBeenCalledWith('a1', {
        studentIds: ['stu-ready'],
      }),
    );

    fireEvent.click(within(returnedRow).getByRole('button', { name: '更新发还' }));
    await waitFor(() =>
      expect(mockAssignmentsApi.returnAssignment).toHaveBeenCalledWith('a1', {
        studentIds: ['stu-returned'],
      }),
    );

    // 6. 状态筛选：仅看「待裁定」只保留 lin_yue
    const filterGroup = screen.getByRole('group', { name: '按交付状态筛选' });
    fireEvent.click(within(filterGroup).getByRole('button', { name: /待裁定/ }));
    expect(document.querySelector('[data-student-id="stu-review"]')).not.toBeNull();
    expect(document.querySelector('[data-student-id="stu-ready"]')).toBeNull();

    // 7. 控制条：停止收交、公开答案开关、删除作业走 ConfirmDialog 并返回 /batches
    fireEvent.click(screen.getByRole('button', { name: '停止收交' }));
    await waitFor(() =>
      expect(mockAssignmentsApi.updateAssignment).toHaveBeenCalledWith('a1', { status: 'closed' }),
    );

    fireEvent.click(screen.getByLabelText('发还时公开答案'));
    await waitFor(() =>
      expect(mockAssignmentsApi.updateAssignment).toHaveBeenCalledWith('a1', { showAnswers: true }),
    );

    fireEvent.click(screen.getByRole('button', { name: '删除作业' }));
    const confirmDialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(mockAssignmentsApi.deleteAssignment).toHaveBeenCalledWith('a1'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/batches'));
  });

  it('SubmissionGradePage 校样边批台：?filter=review 跨卷连续裁定流，本卷最后一题核清后一键直达下一份待裁定答卷', async () => {
    const batchWithTwoReviews = {
      ...SAMPLE_BATCH_DETAIL,
      submissions: [
        { ...SAMPLE_BATCH_DETAIL.submissions[1], id: 'sub-review-1', label: 'lin_yue', needsReviewCount: 1 },
        { ...SAMPLE_BATCH_DETAIL.submissions[2], id: 'sub-review-2', label: 'chen_hao', needsReviewCount: 1 },
      ],
    };
    const sub1Initial = {
      ...batchWithTwoReviews.submissions[0],
      results: [
        {
          id: 'r-ok',
          submissionId: 'sub-review-1',
          paperQuestionId: null,
          orderIndex: 0,
          questionNo: '1',
          page: 1,
          pages: [1],
          studentAnswer: 'A',
          studentSteps: [],
          stepScores: [],
          stepScoresOverridden: false,
          errorTag: null,
          recheck: null,
          verdict: 'correct' as const,
          score: 5,
          maxScore: 5,
          comment: '',
          confidence: 0.98,
          status: 'ok' as const,
          teacherOverridden: false,
          mistakeId: null,
          aiMeta: { provider: 'gpt-5', tokens: 1200, durationMs: 4200, costUsd: 0.02, callId: 'c1' },
          paperQuestion: null,
          updatedAt: '2026-04-03T02:20:00.000Z',
        },
        {
          id: 'r-rev',
          submissionId: 'sub-review-1',
          paperQuestionId: null,
          orderIndex: 1,
          questionNo: '12',
          page: 1,
          pages: [1],
          studentAnswer: '(2, -1)',
          studentSteps: [],
          stepScores: [],
          stepScoresOverridden: false,
          errorTag: null,
          recheck: null,
          verdict: 'review' as const,
          score: null,
          maxScore: 10,
          comment: '字迹涂改请教师确认',
          confidence: 0.55,
          status: 'needs_review' as const,
          teacherOverridden: false,
          mistakeId: null,
          aiMeta: { provider: 'gpt-5', tokens: 1200, durationMs: 4200, costUsd: 0.02, callId: 'c1' },
          paperQuestion: null,
          updatedAt: '2026-04-03T02:20:00.000Z',
        },
      ],
    };
    const sub2Detail = {
      ...batchWithTwoReviews.submissions[1],
      results: [
        {
          ...sub1Initial.results[1],
          id: 'r-rev-2',
          submissionId: 'sub-review-2',
          questionNo: '15',
        },
      ],
    };

    let sub1Resolved = false;
    mockApi.getBatch.mockImplementation(async () =>
      sub1Resolved
        ? {
            ...batchWithTwoReviews,
            submissions: [
              { ...batchWithTwoReviews.submissions[0], needsReviewCount: 0, totalScore: 94 },
              batchWithTwoReviews.submissions[1],
            ],
          }
        : batchWithTwoReviews,
    );
    mockApi.getSubmission.mockImplementation(async (subId: string) => {
      if (subId === 'sub-review-2') return sub2Detail;
      return sub1Resolved
        ? {
            ...sub1Initial,
            needsReviewCount: 0,
            totalScore: 94,
            results: [
              sub1Initial.results[0],
              {
                ...sub1Initial.results[1],
                verdict: 'correct' as const,
                score: 10,
                status: 'ok' as const,
                teacherOverridden: true,
              },
            ],
          }
        : sub1Initial;
    });
    mockApi.patchResult.mockImplementation(async () => {
      sub1Resolved = true;
      return {
        ...sub1Initial.results[1],
        verdict: 'correct' as const,
        score: 10,
        status: 'ok' as const,
        teacherOverridden: true,
      };
    });

    const { router } = renderAt('/batches/b-asgn-1/submissions/sub-review-1?filter=review');
    expect(await screen.findByText('第 12 题')).toBeInTheDocument();
    // ?filter=review 仅展示待裁定题，且顶栏绝不泄露 Token/美元账单
    expect(screen.queryByText('第 1 题')).toBeNull();
    expect(screen.queryByText(/\btok\b/i)).toBeNull();

    // 判完本卷唯一待裁定题 -> 展现「本卷存疑已全部核清」跨卷连续裁定面板
    fireEvent.click(screen.getByRole('button', { name: /满分/ }));
    await waitFor(() =>
      expect(mockApi.patchResult).toHaveBeenCalledWith('r-rev', { verdict: 'correct', score: 10 }),
    );
    expect(await screen.findByText('本卷存疑已全部核清')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /继续裁定：chen_hao/ }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/batches/b-asgn-1/submissions/sub-review-2');
      expect(new URLSearchParams(router.state.location.search).get('filter')).toBe('review');
    });
    expect(await screen.findByText('第 15 题')).toBeInTheDocument();
  });

  it('生产同款 QueryClient（staleTime: 10s, refetchOnWindowFocus: false）：从在线作业诊断台进卷核清最后一道存疑后返回，立即刷新可发还计数与发还按钮，且未知 errorTag 安全回退不渲染空粉框', async () => {
    let resolved = false;

    const initialBatchDetail = {
      ...SAMPLE_BATCH_DETAIL,
      counts: { total: 3, done: 3, running: 0, failed: 0, needsReview: 1 },
      submissions: [
        { ...SAMPLE_BATCH_DETAIL.submissions[1], needsReviewCount: 1 },
        SAMPLE_BATCH_DETAIL.submissions[2],
        SAMPLE_BATCH_DETAIL.submissions[3],
      ],
    };
    const resolvedBatchDetail = {
      ...initialBatchDetail,
      counts: { total: 3, done: 3, running: 0, failed: 0, needsReview: 0 },
      submissions: [
        { ...SAMPLE_BATCH_DETAIL.submissions[1], needsReviewCount: 0, totalScore: 94 },
        SAMPLE_BATCH_DETAIL.submissions[2],
        SAMPLE_BATCH_DETAIL.submissions[3],
      ],
    };

    const initialAssignmentDetail: AssignmentDetailView = {
      ...SAMPLE_DETAIL,
      counts: {
        studentCount: 6,
        submittedCount: 4,
        gradingCount: 0,
        gradedCount: 3,
        needsReviewCount: 1,
        returnedCount: 1,
      },
      roster: SAMPLE_DETAIL.roster.map((r) =>
        r.studentId === 'stu-grading'
          ? { ...r, state: 'not_submitted' as const, submissionId: null, submissionStatus: null, fileCount: 0, revision: 0 }
          : r.studentId === 'stu-review'
            ? { ...r, needsReviewCount: 1 }
            : r,
      ),
    };
    const resolvedAssignmentDetail: AssignmentDetailView = {
      ...initialAssignmentDetail,
      counts: {
        ...initialAssignmentDetail.counts,
        needsReviewCount: 0,
      },
      roster: initialAssignmentDetail.roster.map((r) =>
        r.studentId === 'stu-review'
          ? { ...r, needsReviewCount: 0, totalScore: 94 }
          : r,
      ),
    };

    const subReviewInitial = {
      ...initialBatchDetail.submissions[0],
      results: [
        {
          id: 'res-rev-only',
          submissionId: 'sub-review',
          paperQuestionId: null,
          orderIndex: 0,
          questionNo: '12',
          page: 1,
          pages: [1],
          anchorY: 320,
          studentAnswerLatex: '(2, -1)',
          studentSteps: [],
          stepScores: [],
          stepScoresOverridden: false,
          // 模拟遗留未知错因标签，验证回退为「未标注」中性框而非空白粉框
          errorTag: 'step_omitted' as unknown as null,
          recheck: null,
          verdict: 'review' as const,
          score: 4,
          maxScore: 10,
          comment: '字迹涂改待确认',
          wrongExcerptLatex: null,
          status: 'needs_review' as const,
          teacherOverridden: false,
          aiMeta: null,
          paperQuestion: null,
          updatedAt: '2026-04-03T02:20:00.000Z',
        },
      ],
    };

    mockApi.getBatch.mockImplementation(async () => (resolved ? resolvedBatchDetail : initialBatchDetail));
    mockAssignmentsApi.listAssignments.mockImplementation(async () => [
      {
        ...SAMPLE_SUMMARY,
        counts: resolved ? resolvedAssignmentDetail.counts : initialAssignmentDetail.counts,
      },
    ]);
    mockAssignmentsApi.getAssignment.mockImplementation(async () =>
      resolved ? resolvedAssignmentDetail : initialAssignmentDetail,
    );
    mockApi.getSubmission.mockImplementation(async () =>
      resolved
        ? {
            ...subReviewInitial,
            needsReviewCount: 0,
            totalScore: 94,
            results: [
              {
                ...subReviewInitial.results[0],
                verdict: 'correct' as const,
                score: 10,
                status: 'ok' as const,
                errorTag: null,
                teacherOverridden: true,
              },
            ],
          }
        : subReviewInitial,
    );
    mockApi.patchResult.mockImplementation(async () => {
      resolved = true;
      return {
        ...subReviewInitial.results[0],
        verdict: 'correct' as const,
        score: 10,
        status: 'ok' as const,
        errorTag: null,
        teacherOverridden: true,
        updatedAt: '2026-04-03T02:22:00.000Z',
      };
    });

    const prodClient = createAppQueryClient();
    const { router } = renderAt('/batches/b-asgn-1', prodClient);

    // 初始在诊断台：activeGrading=false，仅 wang_hao 1 份可发还
    expect(await screen.findByRole('button', { name: /发还已核清答卷给学生（1）/ })).toBeInTheDocument();

    // 从名册点击「去核对」进入审卷台
    const reviewRow = document.querySelector('[data-student-id="stu-review"]') as HTMLElement;
    fireEvent.click(within(reviewRow).getByRole('link', { name: '去核对' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/batches/b-asgn-1/submissions/sub-review'));

    expect(await screen.findByText('第 12 题')).toBeInTheDocument();
    // 未知 errorTag 回退展示「未标注」，绝不出现空白粉红边框触发器
    const errorTagSelect = screen.getByRole('combobox', { name: '错因标签' });
    expect(errorTagSelect).toHaveTextContent('未标注');
    expect(errorTagSelect.className).not.toContain('verdict-wrong-border');

    // 判满分核清最后一道存疑题（全班其余答卷均已 done -> 提示全班所有存疑已全部核清）
    fireEvent.click(screen.getByRole('button', { name: /满分/ }));
    await waitFor(() => expect(mockApi.patchResult).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/全班所有存疑题目已全部核清/)).toBeInTheDocument();

    // 10s staleTime 窗口内立即点击「返回批次诊断台」，无需手刷即可看到可发还变为 2 且一键发还出现
    fireEvent.click(screen.getByRole('button', { name: /返回批次诊断台/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/batches/b-asgn-1'));

    expect(await screen.findByRole('button', { name: /发还已核清答卷给学生（2）/ })).not.toBeDisabled();
    const triage = document.querySelector('[data-slot="batch-triage-callout"]') as HTMLElement;
    expect(triage).not.toBeNull();
    expect(within(triage).getByRole('button', { name: /一键发还学生/ })).toBeInTheDocument();
  });

  it('BatchesPage 回归：未送批在线作业（submittedCount > 0, gradedCount = 0, batch.total = 0）绝不误判为已完成，且管理员跨教师班级布置作业按班级归属教师过滤试卷', async () => {
    const ungradedSummary: AssignmentSummaryView = {
      ...SAMPLE_SUMMARY,
      id: 'a-ungraded',
      batchId: 'b-ungraded',
      title: '未送批周末在线作业',
      counts: {
        studentCount: 5,
        submittedCount: 3,
        gradingCount: 0,
        gradedCount: 0,
        needsReviewCount: 0,
        returnedCount: 0,
      },
    };
    const ungradedBatch = {
      ...SAMPLE_BATCH_SUMMARY,
      id: 'b-ungraded',
      title: '未送批周末在线作业',
      counts: { total: 0, done: 0, running: 0, failed: 0, needsReview: 0 },
    };

    mockApi.me.mockResolvedValue({ ...TEACHER, role: 'admin' as const, username: 'admin_root' });
    mockApi.listClasses.mockResolvedValue([
      ...CLASSES,
      { id: 'c-other', ownerId: 'u-other', name: '九年级 1 班（李老师）', code: '771122', createdAt: '2026-04-03T00:00:00.000Z' },
    ]);
    mockApi.listPapers.mockResolvedValue([
      ...PAPERS,
      {
        ...PAPERS[0],
        id: 'p-other',
        ownerId: 'u-other',
        title: '李老师专属压轴测试卷',
      },
    ]);
    mockApi.listBatches.mockResolvedValue([ungradedBatch]);
    mockAssignmentsApi.listAssignments.mockResolvedValue([ungradedSummary]);

    const prodClient = createAppQueryClient();
    renderAt('/batches', prodClient);

    const row = await screen.findByText('未送批周末在线作业');
    const rowEl = row.closest('[data-slot="assessment-ledger-row"]') as HTMLElement;
    expect(rowEl).not.toBeNull();
    expect(rowEl).toHaveTextContent('已交 3 / 5');
    expect(rowEl).not.toHaveTextContent('已完成');

    // 切到「已完成」筛选：未送批在线作业绝不可混入已完成列表
    fireEvent.click(screen.getByRole('combobox', { name: '批阅状态' }));
    fireEvent.click(await screen.findByRole('option', { name: '已完成' }));
    await waitFor(() => {
      expect(document.querySelectorAll('[data-slot="assessment-ledger-row"]')).toHaveLength(0);
    });
    fireEvent.click(screen.getByRole('combobox', { name: '批阅状态' }));
    fireEvent.click(await screen.findByRole('option', { name: /全部/ }));
    expect(await screen.findByText('未送批周末在线作业')).toBeInTheDocument();

    // 管理员打开新建弹窗 -> 切到「发布班级在线作业」 -> 可选其他教师的班级并匹配对应教师试卷
    fireEvent.click(screen.getByRole('button', { name: /新建/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '发布班级在线作业' }));

    const classSelect = within(dialog).getByRole('combobox', { name: /目标班级/ });
    fireEvent.click(classSelect);
    fireEvent.click(await screen.findByRole('option', { name: /九年级 1 班（李老师）/ }));

    const paperSelect = within(dialog).getByRole('combobox', { name: '关联题库试卷' });
    fireEvent.click(paperSelect);
    expect(await screen.findByRole('option', { name: /李老师专属压轴测试卷/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /二次函数单元测试卷/ })).toBeNull();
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
