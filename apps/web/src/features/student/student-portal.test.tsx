import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RouterProvider } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import type {
  StudentAssignmentDetailView,
  StudentAssignmentListItem,
  StudentClassView,
  StudentMistakeView,
  User,
} from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';
import { ApiError } from '@/lib/api';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
  updatePassword: vi.fn(),
  listBatches: vi.fn(),
  listClasses: vi.fn(),
  listProviders: vi.fn(),
  listPromptTemplates: vi.fn(),
  listPapers: vi.fn(),
  listTopics: vi.fn(),
}));

const mockStudentApi = vi.hoisted(() => ({
  registerStudent: vi.fn(),
  listMyClasses: vi.fn(),
  joinClass: vi.fn(),
  leaveClass: vi.fn(),
  listMyAssignments: vi.fn(),
  getMyAssignment: vi.fn(),
  submitMyAssignment: vi.fn(),
  listMyMistakes: vi.fn(),
  getMyMistake: vi.fn(),
  patchMyMistake: vi.fn(),
  addMyMistakeCorrection: vi.fn(),
  downloadMyAssignmentPdf: vi.fn(),
  assignmentAttachmentUrl: (id: string, index: number) => `/api/assignments/${id}/attachments/${index}`,
  myAssignmentFileUrl: (id: string, index: number) => `/api/student/assignments/${id}/files/${index}`,
  myAssignmentPageUrl: (id: string, page: number, resolution: 'preview' | 'full' = 'preview') =>
    `/api/student/assignments/${id}/pages/${page}?resolution=${resolution}`,
  myAssignmentPdfUrl: (id: string, mode: 'compact' | 'detailed' = 'compact') =>
    `/api/student/assignments/${id}/export.pdf?mode=${mode}`,
  myCorrectionImageUrl: (id: string, index: number) =>
    `/api/student/mistakes/${id}/corrections/${index}/image`,
  myMistakeFigureUrl: (id: string) => `/api/student/mistakes/${id}/figure`,
}));

const mockMistakesApi = vi.hoisted(() => ({
  checkStudentMistakeCorrection: vi.fn(),
  searchStudentMistakesByImage: vi.fn(),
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

vi.mock('@/lib/studentApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/studentApi')>();
  return {
    ...actual,
    ...mockStudentApi,
    studentApi: { ...actual.studentApi, ...mockStudentApi },
  };
});

vi.mock('@/lib/mistakesApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/mistakesApi')>();
  return {
    ...actual,
    mistakesApi: { ...actual.mistakesApi, ...mockMistakesApi },
  };
});

const basePrefs: User['prefs'] = {
  locale: 'zh-CN',
  embeddingMode: 'auto',
  defaultHighRes: false,
  defaultSolveBeforeGrade: false,
  defaultRecheckMode: 'off',
};

const sampleStudent: User = {
  id: 'stu-1',
  username: 'lin_xiao',
  role: 'student',
  disabled: false,
  prefs: basePrefs,
  createdAt: '2026-04-01T08:00:00.000Z',
};

const sampleTeacher: User = {
  id: 'tea-1',
  username: 'teacher_wang',
  role: 'teacher',
  disabled: false,
  prefs: basePrefs,
  createdAt: '2026-04-01T08:00:00.000Z',
};

const sampleClasses: StudentClassView[] = [
  {
    id: 'cls-1',
    name: '高一（2）班数学',
    code: '123456',
    teacherUsername: 'teacher_wang',
    joinedAt: '2026-04-02T09:00:00.000Z',
  },
];

const FUTURE_DUE_AT_PRIMARY = new Date(Date.now() + 30 * 86_400_000).toISOString();
const FUTURE_DUE_AT_SECONDARY = new Date(Date.now() + 28 * 86_400_000).toISOString();

const sampleAssignments: StudentAssignmentListItem[] = [
  {
    id: 'asgn-todo',
    classId: 'cls-1',
    className: '高一（2）班数学',
    title: '二次函数专题练习（一）',
    description: '请写出完整配方步骤并拍照上传',
    dueAt: FUTURE_DUE_AT_PRIMARY,
    allowResubmit: true,
    status: 'open',
    attachmentCount: 1,
    createdAt: '2026-04-05T08:00:00.000Z',
    state: 'not_submitted',
    revision: 0,
    fileCount: 0,
    submittedAt: null,
    totalScore: null,
    maxScore: null,
    returnedAt: null,
    teacherNote: null,
  },
  {
    id: 'asgn-overdue',
    classId: 'cls-1',
    className: '高一（2）班数学',
    title: '集合与逻辑课后巩固',
    description: '',
    dueAt: '2026-01-10T14:00:00.000Z',
    allowResubmit: true,
    status: 'open',
    attachmentCount: 0,
    createdAt: '2026-01-08T08:00:00.000Z',
    state: 'not_submitted',
    revision: 0,
    fileCount: 0,
    submittedAt: null,
    totalScore: null,
    maxScore: null,
    returnedAt: null,
    teacherNote: null,
  },
  {
    id: 'asgn-pending',
    classId: 'cls-1',
    className: '高一（2）班数学',
    title: '三角函数诱导公式周测',
    description: '',
    dueAt: FUTURE_DUE_AT_SECONDARY,
    allowResubmit: false,
    status: 'open',
    attachmentCount: 0,
    createdAt: '2026-04-04T08:00:00.000Z',
    state: 'grading',
    revision: 1,
    fileCount: 2,
    submittedAt: '2026-04-04T12:00:00.000Z',
    totalScore: null,
    maxScore: null,
    returnedAt: null,
    teacherNote: null,
  },
  {
    id: 'asgn-returned',
    classId: 'cls-1',
    className: '高一（2）班数学',
    title: '期中模拟卷（A 卷）',
    description: '独立限时完成',
    dueAt: '2026-04-03T14:00:00.000Z',
    allowResubmit: false,
    status: 'closed',
    attachmentCount: 0,
    createdAt: '2026-04-01T08:00:00.000Z',
    state: 'returned',
    revision: 1,
    fileCount: 2,
    submittedAt: '2026-04-02T12:00:00.000Z',
    totalScore: 88,
    maxScore: 100,
    returnedAt: '2026-04-03T10:00:00.000Z',
    teacherNote: '整体规范，第 14 题注意定义域讨论。',
  },
];

const sampleSubmitDetail: StudentAssignmentDetailView = {
  id: 'asgn-todo',
  classId: 'cls-1',
  className: '高一（2）班数学',
  title: '二次函数专题练习（一）',
  description: '请写出完整配方步骤并拍照上传',
  dueAt: FUTURE_DUE_AT_PRIMARY,
  allowResubmit: true,
  status: 'open',
  createdAt: '2026-04-05T08:00:00.000Z',
  updatedAt: '2026-04-05T08:00:00.000Z',
  attachments: [
    { index: 0, name: '题目原图.jpg', mime: 'image/jpeg', bytes: 120_400 },
  ],
  state: 'not_submitted',
  canSubmit: true,
  submission: null,
  feedback: null,
};

const sampleReturnedDetail: StudentAssignmentDetailView = {
  id: 'asgn-returned',
  classId: 'cls-1',
  className: '高一（2）班数学',
  title: '期中模拟卷（A 卷）',
  description: '独立限时完成',
  dueAt: '2026-04-03T14:00:00.000Z',
  allowResubmit: false,
  status: 'closed',
  createdAt: '2026-04-01T08:00:00.000Z',
  updatedAt: '2026-04-03T10:00:00.000Z',
  attachments: [],
  state: 'returned',
  canSubmit: false,
  submission: {
    id: 'asub-1',
    revision: 1,
    state: 'returned',
    note: '已完成',
    submittedAt: '2026-04-02T12:00:00.000Z',
    files: [{ index: 0, name: 'page1.jpg', mime: 'image/jpeg', bytes: 204_800 }],
  },
  feedback: {
    totalScore: 88,
    maxScore: 100,
    teacherNote: '整体规范，第 14 题注意定义域讨论。',
    returnedAt: '2026-04-03T10:00:00.000Z',
    pageCount: 2,
    showAnswers: false,
    results: [
      {
        id: 'qr-1',
        questionNo: '1',
        page: 1,
        pages: [1],
        anchorY: 120,
        verdict: 'correct',
        score: 10,
        maxScore: 10,
        studentAnswerLatex: '$x = 3$',
        comment: '解答准确',
        stepScores: [],
        errorTag: null,
        stemLatex: '解方程 $2x - 6 = 0$',
        optionsJson: [],
        figureSvg: null,
        answerLatex: '',
        analysisLatex: '',
        rubric: [],
      },
      {
        id: 'qr-2',
        questionNo: '14',
        page: 2,
        pages: [2],
        anchorY: 420,
        verdict: 'partial',
        score: 4,
        maxScore: 10,
        studentAnswerLatex: '$\\Delta \\ge 0 \\Rightarrow m \\ge -1$',
        comment: '漏了二次项系数 $m \\ne 0$ 的限制',
        stepScores: [
          { step: '判别式非负列式', score: 4, maxScore: 5, note: '列式正确' },
          { step: '讨论最高次项系数', score: 0, maxScore: 5, note: '遗漏 $m \\ne 0$' },
        ],
        errorTag: 'case_miss',
        stemLatex: '已知方程 $mx^2 + 2x - 1 = 0$ 有两个不相等实根，求 $m$ 的取值范围。',
        optionsJson: [],
        figureSvg: null,
        answerLatex: '',
        analysisLatex: '',
        rubric: [],
      },
      {
        id: 'qr-3',
        questionNo: '18',
        page: 2,
        pages: [2],
        anchorY: 680,
        verdict: 'wrong',
        score: 0,
        maxScore: 8,
        studentAnswerLatex: '$a \\ge 2$',
        comment: '忽略了对称轴在区间右侧的单调递减分支',
        stepScores: [],
        errorTag: 'case_miss',
        stemLatex: '已知 $f(x)=x^2-4x+3$ 在 $[0,a]$ 上最小值为 $-1$，求 $a$ 的范围。',
        optionsJson: [],
        figureSvg: null,
        answerLatex: '',
        analysisLatex: '',
        rubric: [],
      },
    ],
  },
};

const sampleMistakes: StudentMistakeView[] = [
  {
    id: 'mis-1',
    title: '含参一元二次方程根的讨论',
    stemLatex: '已知方程 $mx^2 + 2x - 1 = 0$ 有两个不相等实根，求 $m$ 的取值范围。',
    studentWrongLatex: '直接解 $\\Delta > 0$ 得 $m > -1$',
    analysisLatex: '需同时满足 $m \\ne 0$ 且 $\\Delta = 4 + 4m > 0$，故 $m > -1$ 且 $m \\ne 0$。',
    figureSvg: null,
    favorite: false,
    mastered: false,
    correctionCount: 0,
    corrected: false,
    corrections: [],
    source: {
      classId: 'cls-1',
      className: '高一（2）班数学',
      assignmentId: 'asgn-returned',
      assignmentTitle: '期中模拟卷（A 卷）',
      questionResultId: 'qr-2',
      questionNo: '14',
      page: 2,
      showAnswers: true,
    },
    createdAt: '2026-04-03T10:00:00.000Z',
    updatedAt: '2026-04-03T10:00:00.000Z',
  },
  {
    id: 'mis-2',
    title: '二次函数闭区间最小值反求端点',
    stemLatex: '已知函数 $f(x) = x^2 - 4x + 3$ 在 $[0, a]$ 上最小值为 $-1$，求实数 $a$ 的范围。',
    studentWrongLatex: '只写了 $a \\ge 2$',
    analysisLatex: '需分 $a \\ge 2$ 与 $0 < a < 2$ 两段讨论，得 $a = 2 - \\sqrt{2}$ 或 $a \\ge 2$。',
    figureSvg: null,
    favorite: true,
    mastered: false,
    correctionCount: 0,
    corrected: false,
    corrections: [],
    source: {
      classId: 'cls-1',
      className: '高一（2）班数学',
      assignmentId: 'asgn-returned',
      assignmentTitle: '期中模拟卷（A 卷）',
      questionResultId: 'qr-3',
      questionNo: '18',
      page: 2,
      showAnswers: false,
    },
    createdAt: '2026-04-03T10:05:00.000Z',
    updatedAt: '2026-04-03T10:05:00.000Z',
  },
];

function renderAt(path: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createAppRouter([path]);
  const result = render(
    <AppProviders client={client}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return { ...result, router, client };
}

describe('学生端练习册与活页错题本完整闭环测试', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockApi.me.mockResolvedValue(sampleStudent);
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listProviders.mockResolvedValue([]);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.listTopics.mockResolvedValue([]);
    mockStudentApi.listMyClasses.mockResolvedValue(sampleClasses);
    mockStudentApi.listMyAssignments.mockResolvedValue(sampleAssignments);
    mockStudentApi.getMyAssignment.mockResolvedValue(sampleSubmitDetail);
    mockStudentApi.listMyMistakes.mockResolvedValue(sampleMistakes);
  });

  it('学生注册支持无班级码直接注册，以及 URL ?mode=register&code=123456 自动预填进班', async () => {
    // 1. 无班级码直接创建学生账号（并校验 1-5 位短班级码会被拦截）
    mockApi.me.mockRejectedValueOnce(new ApiError(401, '请登录'));
    mockStudentApi.registerStudent.mockResolvedValueOnce({
      user: sampleStudent,
      joinedClass: null,
    });

    const freeView = renderAt('/login?mode=register');
    expect(await screen.findByRole('heading', { name: '注册学生账号' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '创建学生账号' })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'lin_xiao' } });
    fireEvent.change(screen.getByLabelText(/登录密码/), {
      target: { value: 'student-secure-1234' },
    });
    fireEvent.change(screen.getByLabelText('确认密码'), {
      target: { value: 'student-secure-1234' },
    });

    // 填 3 位不完整班级码应阻止提交并给出提示
    fireEvent.change(screen.getByLabelText(/班级码/), { target: { value: '123' } });
    fireEvent.click(screen.getByRole('button', { name: '创建学生账号' }));
    expect(
      await screen.findByText('请填写完整的 6 位数字班级码，或留空稍后再加'),
    ).toBeInTheDocument();
    expect(mockStudentApi.registerStudent).not.toHaveBeenCalled();

    // 清空班级码后可直接创建学生账号
    fireEvent.change(screen.getByLabelText(/班级码/), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '创建学生账号' }));

    await waitFor(() => {
      expect(mockStudentApi.registerStudent).toHaveBeenCalledWith({
        username: 'lin_xiao',
        password: 'student-secure-1234',
      });
    });
    await waitFor(() => {
      expect(freeView.router.state.location.pathname).toBe('/student/assignments');
    });
    freeView.unmount();

    // 2. URL ?mode=register&code=123456 自动预填班级码并完成注册进班
    mockStudentApi.registerStudent.mockClear();
    mockApi.me.mockRejectedValueOnce(new ApiError(401, '请登录'));
    mockStudentApi.registerStudent.mockResolvedValueOnce({
      user: sampleStudent,
      joinedClass: { id: 'cls-1', name: '高一（2）班数学', code: '123456' },
    });

    const { router } = renderAt('/login?mode=register&code=123456');

    expect(
      await screen.findByText('已填入班级码 123456，注册后将自动加入班级'),
    ).toBeInTheDocument();
    const codeInput = screen.getByLabelText(/班级码/) as HTMLInputElement;
    expect(codeInput.value).toBe('123456');

    // 先验证少于 12 位密码被前端拦截
    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'lin_xiao' } });
    fireEvent.change(screen.getByLabelText(/登录密码/), { target: { value: 'short123' } });
    fireEvent.change(screen.getByLabelText('确认密码'), { target: { value: 'short123' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并加入班级' }));
    expect(await screen.findByText('登录密码至少需要 12 位字符')).toBeInTheDocument();
    expect(mockStudentApi.registerStudent).not.toHaveBeenCalled();

    // 填写合法 12 位密码并提交注册
    fireEvent.change(screen.getByLabelText(/登录密码/), {
      target: { value: 'student-secure-1234' },
    });
    fireEvent.change(screen.getByLabelText('确认密码'), {
      target: { value: 'student-secure-1234' },
    });
    fireEvent.click(screen.getByRole('button', { name: '注册并加入班级' }));

    await waitFor(() => {
      expect(mockStudentApi.registerStudent).toHaveBeenCalledWith({
        username: 'lin_xiao',
        password: 'student-secure-1234',
        classCode: '123456',
      });
    });

    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/student/assignments');
    });
  });

  it('学生与教师严格双向路由隔离（含未登录回跳与跨端 next 防护）', async () => {
    // 1. 学生访问教师端 /batches 自动重定向到 /student/assignments
    const studentView = renderAt('/batches');
    await waitFor(() => {
      expect(studentView.router.state.location.pathname).toBe('/student/assignments');
    });
    studentView.unmount();

    // 2. 教师访问学生端 /student/assignments 自动重定向到 /batches
    mockApi.me.mockResolvedValue(sampleTeacher);
    const teacherView = renderAt('/student/assignments');
    await waitFor(() => {
      expect(teacherView.router.state.location.pathname).toBe('/batches');
    });
    teacherView.unmount();

    // 3. 未登录访问 /student/assignments/asgn-todo 重定向到 /login?next=...
    mockApi.me.mockRejectedValue(new ApiError(401, '请登录'));
    const guestView = renderAt('/student/assignments/asgn-todo');
    await waitFor(() => {
      expect(guestView.router.state.location.pathname).toBe('/login');
      expect(guestView.router.state.location.search).toContain('next=%2Fstudent%2Fassignments%2Fasgn-todo');
    });
    guestView.unmount();
  });

  it('作业册单页列表：多班筛选条、四层分桶（首屏主任务 / 可补交 / 近期反馈 / 历史折叠）及无班内联进班', async () => {
    const listView = renderAt('/student/assignments');

    // 默认在「待交」四层首页：首屏主任务展示「去拍照交卷」，逾期开放补交展示「去交卷」，历史已发还默认归档折叠
    expect(await screen.findByText('二次函数专题练习（一）')).toBeInTheDocument();
    expect(screen.getByText('集合与逻辑课后巩固')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /去拍照交卷/ })).toHaveAttribute(
      'href',
      '/student/assignments/asgn-todo',
    );
    expect(screen.getByText('去交卷')).toBeInTheDocument();
    expect(screen.getByText(/已逾期/)).toBeInTheDocument();
    expect(screen.getByText('期中模拟卷（A 卷）')).not.toBeVisible();
    // #129 常驻无条件查询班级列表以渲染顶部多班切换条
    await waitFor(() => {
      expect(mockStudentApi.listMyClasses).toHaveBeenCalledTimes(1);
    });

    // 切到「待发还」
    fireEvent.click(screen.getByRole('button', { name: /待发还/ }));
    expect(await screen.findByText('三角函数诱导公式周测')).toBeInTheDocument();
    expect(screen.getByText('批改中')).toBeInTheDocument();
    expect(screen.queryByText('二次函数专题练习（一）')).toBeNull();

    // 切到「已发还」：展示落款风得分 88 / 100 与老师寄语
    fireEvent.click(screen.getByRole('button', { name: /已发还/ }));
    expect(await screen.findByText('期中模拟卷（A 卷）')).toBeInTheDocument();
    expect(document.querySelector('[data-slot="assignments-workbook-sheet"]')).not.toBeNull();
    expect(screen.getByText('88')).toBeInTheDocument();
    expect(screen.getByText('/ 100')).toBeInTheDocument();
    expect(screen.getByText(/第 14 题注意定义域讨论/)).toBeInTheDocument();
    listView.unmount();

    // 无任何班级时可在作业页就地输入 6 位班级码直接加入（并拦截不足 6 位的输入）
    mockStudentApi.listMyClasses.mockClear();
    mockStudentApi.listMyClasses.mockResolvedValueOnce([]);
    mockStudentApi.listMyAssignments.mockResolvedValueOnce([]);
    mockStudentApi.joinClass.mockResolvedValueOnce({
      joined: true,
      alreadyMember: false,
      class: { id: 'cls-1', name: '高一（2）班数学', code: '123456' },
    });
    const emptyView = renderAt('/student/assignments');
    const quickInput = await emptyView.findByPlaceholderText('输入 6 位数字班级码');
    expect(mockStudentApi.listMyClasses).toHaveBeenCalledTimes(1);
    fireEvent.change(quickInput, { target: { value: '12' } });
    fireEvent.click(emptyView.getByRole('button', { name: '加入班级' }));
    expect(await emptyView.findByText('请输入 6 位数字班级码')).toBeInTheDocument();
    expect(mockStudentApi.joinClass).not.toHaveBeenCalled();

    fireEvent.change(quickInput, { target: { value: '123456' } });
    fireEvent.click(emptyView.getByRole('button', { name: '加入班级' }));
    await waitFor(() => {
      expect(mockStudentApi.joinClass).toHaveBeenCalledWith('123456');
    });
  });

  it('学生作业有内容时即使班级查询未返回也直接保持列表可见可点，空目录班级迟到时只展示班级同步态', async () => {
    let resolvePendingClasses!: (classes: StudentClassView[]) => void;
    mockStudentApi.listMyAssignments.mockResolvedValueOnce([sampleAssignments[0]]);
    mockStudentApi.listMyClasses.mockImplementationOnce(
      () => new Promise((resolve) => { resolvePendingClasses = resolve; }),
    );

    const view = renderAt('/student/assignments');
    const cta = await screen.findByRole('link', { name: /去拍照交卷/ });
    expect(cta).toHaveAttribute('href', '/student/assignments/asgn-todo');
    expect(screen.getByText('二次函数专题练习（一）')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('输入 6 位数字班级码')).toBeNull();
    expect(screen.queryByText('正在同步班级信息…')).toBeNull();
    expect(mockStudentApi.listMyClasses).toHaveBeenCalledTimes(1);
    await act(async () => resolvePendingClasses(sampleClasses));
    view.unmount();

    let resolveClasses!: (classes: StudentClassView[]) => void;
    mockStudentApi.listMyAssignments.mockResolvedValueOnce([]);
    mockStudentApi.listMyClasses.mockImplementationOnce(
      () => new Promise((resolve) => { resolveClasses = resolve; }),
    );
    renderAt('/student/assignments');
    expect(await screen.findByText('正在同步班级信息…')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('输入 6 位数字班级码')).toBeNull();
    await act(async () => resolveClasses([]));
    expect(await screen.findByPlaceholderText('输入 6 位数字班级码')).toBeInTheDocument();
  });

  it('作业请求失败时计数保持未知，重试成功后保留筛选且不重复重拉已成功的班级查询', async () => {
    mockStudentApi.listMyAssignments.mockRejectedValueOnce(new ApiError(503, '作业暂不可用'));
    renderAt('/student/assignments');
    const retry = await screen.findByRole('button', { name: '重试作业列表' });
    expect(screen.getAllByText('—')).toHaveLength(3);
    await waitFor(() => {
      expect(mockStudentApi.listMyClasses).toHaveBeenCalledTimes(1);
    });
    fireEvent.click(screen.getByRole('button', { name: /已发还/ }));
    fireEvent.click(retry);
    expect(await screen.findByText('期中模拟卷（A 卷）')).toBeInTheDocument();
    expect(mockStudentApi.listMyClasses).toHaveBeenCalledTimes(1);
  });

  it('作业为空且班级信息缺失时暂缓入班与作业空态，单独重试后再判断', async () => {
    mockStudentApi.listMyAssignments.mockResolvedValueOnce([]);
    mockStudentApi.listMyClasses.mockRejectedValueOnce(new ApiError(503, '班级不可用')).mockResolvedValueOnce([]);
    renderAt('/student/assignments');
    const retry = await screen.findByRole('button', { name: '重试班级信息' });
    expect(screen.queryByText('暂无待完成作业')).toBeNull();
    expect(screen.queryByPlaceholderText('输入 6 位数字班级码')).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByPlaceholderText('输入 6 位数字班级码')).toBeInTheDocument();
    expect(mockStudentApi.listMyAssignments).toHaveBeenCalledTimes(1);
  });

  it('作业详情支持多图调序交卷、真实 XHR 上传进度条与 revision>=1 原地展开改交', async () => {
    let reportProgress: ((percent: number) => void) | undefined;
    let resolveSubmit: ((res: unknown) => void) | undefined;
    mockStudentApi.submitMyAssignment.mockImplementationOnce((_id, _body, options) => {
      reportProgress = options?.onUploadProgress;
      return new Promise((resolve) => {
        resolveSubmit = resolve;
      });
    });

    const firstView = renderAt('/student/assignments/asgn-todo');
    expect(await firstView.findByText('拍照交作业')).toBeInTheDocument();

    const file1 = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], 'photo1.jpg', {
      type: 'image/jpeg',
    });
    const file2 = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'photo2.png', {
      type: 'image/png',
    });

    fireEvent.change(screen.getByLabelText('拍照上传文件选择'), {
      target: { files: [file1, file2] },
    });
    expect(await screen.findByText('photo1.jpg')).toBeInTheDocument();
    expect(screen.getByText('photo2.png')).toBeInTheDocument();

    // 调整页序（将第 2 页前移）
    fireEvent.click(screen.getByLabelText('将第 2 页前移'));

    fireEvent.change(screen.getByLabelText('给老师留言（选填）'), {
      target: { value: '请老师指正第 2 题' },
    });
    fireEvent.click(screen.getByRole('button', { name: '提交作业' }));

    await waitFor(() => {
      expect(mockStudentApi.submitMyAssignment).toHaveBeenCalledTimes(1);
    });

    // 验证真实上传进度条渲染与更新
    act(() => {
      reportProgress?.(64);
    });
    const progressBar = await screen.findByRole('progressbar', { name: '作业上传进度' });
    expect(progressBar).toHaveAttribute('aria-valuenow', '64');
    expect(screen.getAllByText(/正在上传 64%/).length).toBeGreaterThan(0);

    await act(async () => {
      resolveSubmit?.({
        id: 'asub-new',
        assignmentId: 'asgn-todo',
        revision: 1,
        state: 'submitted',
        note: '请老师指正第 2 题',
        submittedAt: '2026-04-06T09:00:00.000Z',
        files: [{ index: 0, name: 'photo2.png', mime: 'image/png', bytes: 12 }],
      });
    });

    const [calledId, calledBody] = mockStudentApi.submitMyAssignment.mock.calls[0];
    expect(calledId).toBe('asgn-todo');
    expect(calledBody.note).toBe('请老师指正第 2 题');
    expect(calledBody.files).toHaveLength(2);
    // 已前移后 photo2 排在第 1 页
    expect(calledBody.files[0].name).toBe('photo2.png');
    firstView.unmount();

    // 已交过（revision = 1）且允许改交时，先展示当前已交文件再展开改交
    mockStudentApi.getMyAssignment.mockResolvedValueOnce({
      ...sampleSubmitDetail,
      state: 'submitted',
      canSubmit: true,
      submission: {
        id: 'asub-new',
        revision: 1,
        state: 'submitted',
        note: '初次提交',
        submittedAt: '2026-04-06T09:00:00.000Z',
        files: [{ index: 0, name: 'old-page.jpg', mime: 'image/jpeg', bytes: 8000 }],
      },
    });
    renderAt('/student/assignments/asgn-todo');
    expect(await screen.findByText('当前已交答卷（第 1 次提交）')).toBeInTheDocument();
    expect(screen.getByText('old-page.jpg')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重新上传并改交' }));
    expect(await screen.findByRole('button', { name: '拍照添加答卷' })).toBeInTheDocument();
    const resubmitFile = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], 'new-page.jpg', {
      type: 'image/jpeg',
    });
    fireEvent.change(screen.getByLabelText('拍照上传文件选择'), {
      target: { files: [resubmitFile] },
    });
    expect(await screen.findByRole('button', { name: '重新提交（第 2 次）' })).toBeInTheDocument();
  });

  it('已发还校样红笔批阅单：展示落款总分、默认聚焦失分题、逐题 +得分/0 分、PDF 下沉防泄题及「去错题本订正 →」深链直达', async ({ onTestFinished }) => {
    // motion 展开解析时会恢复滚动位置，jsdom 未实现 scrollTo。
    const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    onTestFinished(() => scroll.mockRestore());
    // 1. showAnswers = false：禁止渲染参考答案折叠块，默认聚焦失分题，展示温和锁态与错题联动入口
    mockStudentApi.getMyAssignment.mockResolvedValueOnce(sampleReturnedDetail);
    mockStudentApi.downloadMyAssignmentPdf.mockResolvedValue(undefined);

    const hiddenView = renderAt('/student/assignments/asgn-returned');
    expect(await hiddenView.findByText('批改成绩单')).toBeInTheDocument();
    expect(document.querySelector('[data-slot="proof-score-stamp"]')).not.toBeNull();
    expect(screen.getByText('88')).toBeInTheDocument();
    // #133 有失分题时默认聚焦「仅错题与扣分」：满分第 1 题默认收拢，首屏立即展示第 14、18 题
    expect(screen.queryByText('第 1 题')).toBeNull();
    expect(screen.getByText('第 14 题')).toBeInTheDocument();
    expect(screen.getByText('第 18 题')).toBeInTheDocument();
    const initialScoreSlots = Array.from(
      document.querySelectorAll('[data-slot="question-score"]'),
    ).map((el) => el.textContent?.replace(/\s+/g, ' ').trim());
    expect(initialScoreSlots).toEqual(['+4 / 10', '0 / 8']);
    expect(screen.getByText('本次作业暂未公开参考答案')).toBeInTheDocument();
    expect(
      screen.getByText('老师暂未公开标准解析，不影响先独立重做与获取分步启发。'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '查看参考答案与解析' })).toBeNull();

    // 切到「查看全部（3 题）」可展开含满分第 1 题在内的全卷明细，再切回「仅错题与扣分」重新聚焦
    fireEvent.click(screen.getByRole('button', { name: /查看全部（3 题）/ }));
    const allScoreSlots = Array.from(
      document.querySelectorAll('[data-slot="question-score"]'),
    ).map((el) => el.textContent?.replace(/\s+/g, ' ').trim());
    expect(allScoreSlots).toEqual(['+10 / 10', '+4 / 10', '0 / 8']);

    fireEvent.click(screen.getByRole('button', { name: /仅错题与扣分/ }));
    expect(screen.queryByText('第 1 题')).toBeNull();
    expect(screen.getByText('第 14 题')).toBeInTheDocument();
    expect(screen.getByText('第 18 题')).toBeInTheDocument();

    // 下载简版成绩单（showAnswers = false 时绝不渲染误导性的「含讲评版」按钮）
    expect(screen.queryByRole('button', { name: /含讲评版/ })).toBeNull();
    fireEvent.click(
      screen.getByRole('button', {
        name: /下载简版成绩单（仅含题号、得分与判定，教师未开放详细答案解析）/,
      }),
    );
    await waitFor(() => {
      expect(mockStudentApi.downloadMyAssignmentPdf).toHaveBeenCalledWith(
        'asgn-returned',
        '期中模拟卷（A 卷）',
        'compact',
      );
    });

    // 点击第 18 题（qr-3）的「去错题本订正 →」，自动跳转到错题本聚焦 mis-2 并一次性消费深链参数
    const mistakeLinks = screen.getAllByRole('link', { name: /去错题本订正/ });
    expect(mistakeLinks).toHaveLength(2);
    fireEvent.click(mistakeLinks[1]);
    await waitFor(() => {
      expect(hiddenView.router.state.location.pathname).toBe('/student/mistakes');
    });
    expect(
      await screen.findByRole('heading', { name: '二次函数闭区间最小值反求端点' }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(hiddenView.router.state.location.search).toBe('');
    });
    hiddenView.unmount();

    // 2. showAnswers = true：渲染参考答案折叠块并可展开，且步骤批注 st.note 支持 KaTeX 渲染
    mockStudentApi.getMyAssignment.mockResolvedValueOnce({
      ...sampleReturnedDetail,
      feedback: {
        ...sampleReturnedDetail.feedback!,
        showAnswers: true,
        results: [
          {
            ...sampleReturnedDetail.feedback!.results[1],
            answerLatex: '$m > -1$ 且 $m \\ne 0$',
            analysisLatex: '二次方程要求首项系数非零且判别式大于零。',
          },
        ],
      },
    });
    renderAt('/student/assignments/asgn-returned');
    expect(screen.queryByText('本次作业暂未公开参考答案')).toBeNull();
    expect(screen.queryByText('（遗漏 $m \\ne 0$）')).toBeNull();
    const toggleBtn = await screen.findByRole('button', { name: '查看参考答案与解析' });
    fireEvent.click(toggleBtn);
    const analysis = await screen.findByText(/二次方程要求首项系数非零/);
    expect(analysis).toBeInTheDocument();
    expect(analysis.closest('.font-editorial-serif')).toBeInTheDocument();
    expect(screen.getByText(/已知方程/).closest('.font-editorial-serif')).toBeInTheDocument();
    // showAnswers = true 时同时提供简版与详细含讲评版 PDF
    fireEvent.click(screen.getByRole('button', { name: /下载详细含讲评版 PDF/ }));
    await waitFor(() => {
      expect(mockStudentApi.downloadMyAssignmentPdf).toHaveBeenCalledWith(
        'asgn-returned',
        '期中模拟卷（A 卷）',
        'detailed',
      );
    });
  });

  it('活页索引错题本：搜索词与筛选切换严格调用 resetFocus 重置选中焦点，并严格遵守 showAnswers 防泄题与防偷看折叠', async () => {
    renderAt('/student/mistakes');

    // 初始聚焦第 1 道错题 mis-1（showAnswers=true 且未订正 -> 标准解析默认防偷看折叠）
    expect(
      await screen.findByRole('heading', { name: '含参一元二次方程根的讨论' }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/需同时满足/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '查看标准解析' }));
    expect(await screen.findByText(/需同时满足/)).toBeInTheDocument();
    expect(screen.getByText(/需同时满足/).closest('.font-editorial-serif')).toBeInTheDocument();
    expect(screen.getByLabelText('订正答案与解题思路')).toHaveClass('font-editorial-serif');

    // 手动点选左侧活页目录第 2 道错题 mis-2（showAnswers=false -> 严禁泄露解析，也不渲染查看解析按钮）
    const dirList = screen.getByRole('list', { name: '错题目录' });
    fireEvent.click(within(dirList).getByText('二次函数闭区间最小值反求端点'));
    expect(
      await screen.findByRole('heading', { name: '二次函数闭区间最小值反求端点' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/本次作业暂未公开参考解析/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '查看标准解析' })).toBeNull();
    expect(screen.queryByText(/两段讨论/)).toBeNull();

    // 1. 输入搜索词时必须调用 resetFocus 重置焦点回新列表第 1 题（mis-1），绝不残留 mis-2！
    fireEvent.change(screen.getByLabelText('搜索错题'), {
      target: { value: '方程' },
    });
    await waitFor(() => {
      expect(mockStudentApi.listMyMistakes).toHaveBeenCalledWith({ q: '方程' });
    });
    expect(
      await screen.findByRole('heading', { name: '含参一元二次方程根的讨论' }),
    ).toBeInTheDocument();

    // 2. 再次手动切到第 2 题 mis-2，然后切换筛选标签「待订正」，同样必须重置焦点回第 1 题（mis-1）！
    fireEvent.click(within(screen.getByRole('list', { name: '错题目录' })).getByText('二次函数闭区间最小值反求端点'));
    expect(
      await screen.findByRole('heading', { name: '二次函数闭区间最小值反求端点' }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '待订正' }));
    await waitFor(() => {
      expect(mockStudentApi.listMyMistakes).toHaveBeenCalledWith({
        corrected: false,
        q: '方程',
      });
    });
    expect(
      await screen.findByRole('heading', { name: '含参一元二次方程根的讨论' }),
    ).toBeInTheDocument();
  });

  it('从成绩单按失分题顺序进入队列，已订正题可继续翻页并返回原成绩单', async () => {
    const assignmentId = '期中 A+B';
    const resultId = 'qr-14&补题';
    const feedback = sampleReturnedDetail.feedback!;
    mockStudentApi.getMyAssignment.mockResolvedValue({
      ...sampleReturnedDetail,
      id: assignmentId,
      feedback: {
        ...feedback,
        results: feedback.results.map((r) => r.id === 'qr-2' ? { ...r, id: resultId } : r),
      },
    });
    const [first, second] = sampleMistakes.map((m) => ({
      ...m,
      source: {
        ...m.source!,
        assignmentId,
        questionResultId: m.id === 'mis-1' ? resultId : 'qr-3',
      },
    }));
    // 题库返回顺序与成绩单相反，进入错题本时第一题已在另一端提交订正。
    mockStudentApi.listMyMistakes
      .mockResolvedValueOnce([second, first])
      .mockResolvedValue([second, { ...first, corrected: true }]);

    const path = `/student/assignments/${encodeURIComponent(assignmentId)}`;
    const { router } = renderAt(path);
    fireEvent.click(await screen.findByRole('link', { name: '开始本次订正（2 题）' }));
    expect(await screen.findByRole('heading', { name: first.title })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/student/mistakes');
    const params = new URLSearchParams(router.state.location.search);
    expect(params.get('assignmentId')).toBe(assignmentId);
    expect(params.get('queue')).toBe(`${resultId},qr-3`);
    expect(screen.getByText('已处理 1 / 2 题')).toBeInTheDocument();
    const queueBar = document.querySelector<HTMLElement>('[data-slot="assignment-queue-bar"]')!;
    fireEvent.click(within(queueBar).getByRole('button', { name: '下一题' }));
    expect(await screen.findByRole('heading', { name: second.title })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: /返回成绩单/ }));
    expect(await screen.findByRole('link', { name: /开始本次订正/ })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(path);
    expect(router.state.location.search).toBe('');
    expect(mockStudentApi.getMyAssignment).toHaveBeenLastCalledWith(assignmentId);
  });

  it('单页错题订正与复批：支持收藏/掌握切换、拍照+文字订正、手写照片灯箱检视与 AI 复批', async () => {
    mockStudentApi.patchMyMistake
      .mockResolvedValueOnce({ ...sampleMistakes[0], favorite: true })
      .mockResolvedValueOnce({ ...sampleMistakes[0], favorite: true, mastered: true });

    const correctedMistake: StudentMistakeView = {
      ...sampleMistakes[0],
      favorite: true,
      mastered: true,
      correctionCount: 1,
      corrected: true,
      corrections: [
        {
          index: 0,
          createdAt: '2026-04-06T12:00:00.000Z',
          answer: '同时满足 m != 0 和 4 + 4m > 0',
          note: '牢记二次项系数非零',
          hasImage: true,
          imageMime: 'image/png',
        },
      ],
    };
    mockStudentApi.addMyMistakeCorrection.mockResolvedValueOnce(correctedMistake);

    const reviewedMistake: StudentMistakeView = {
      ...correctedMistake,
      mastered: false,
      corrections: [
        {
          ...correctedMistake.corrections[0],
          aiReview: {
            verdict: 'correct',
            summary: '分类严谨，首项系数限制已补齐。',
            missingPoints: [],
            suggestMastered: true,
            model: 'shared-v1',
            checkedAt: '2026-04-06T12:01:00.000Z',
          },
        },
      ],
    };
    mockMistakesApi.checkStudentMistakeCorrection.mockResolvedValueOnce({
      review: reviewedMistake.corrections[0].aiReview,
      mistake: reviewedMistake,
    });

    renderAt('/student/mistakes');
    expect(
      await screen.findByRole('heading', { name: '含参一元二次方程根的讨论' }),
    ).toBeInTheDocument();

    // 切换收藏与已掌握
    fireEvent.click(screen.getByRole('button', { name: '收藏此错题' }));
    await waitFor(() => {
      expect(mockStudentApi.patchMyMistake).toHaveBeenCalledWith('mis-1', { favorite: true });
    });

    fireEvent.click(screen.getByRole('button', { name: '自评已掌握' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(mockStudentApi.patchMyMistake).not.toHaveBeenCalledWith('mis-1', { mastered: true });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认自评已掌握' }));
    await waitFor(() => {
      expect(mockStudentApi.patchMyMistake).toHaveBeenCalledWith('mis-1', { mastered: true });
    });
    expect(await screen.findByRole('button', { name: '待继续攻克' })).toBeInTheDocument();

    // 填写文字订正 + 上传手写订正照片 + 反思笔记
    fireEvent.change(screen.getByLabelText('订正答案与解题思路'), {
      target: { value: '同时满足 m != 0 和 4 + 4m > 0' },
    });
    const corrImg = new File(
      [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
      'corr.png',
      { type: 'image/png' },
    );
    fireEvent.change(screen.getByLabelText('拍订正照片'), {
      target: { files: [corrImg] },
    });
    fireEvent.change(screen.getByLabelText('反思笔记（选填）'), {
      target: { value: '牢记二次项系数非零' },
    });
    fireEvent.click(screen.getByRole('button', { name: '提交本次订正' }));

    await waitFor(() => {
      expect(mockStudentApi.addMyMistakeCorrection).toHaveBeenCalledTimes(1);
    });
    const [mid, body] = mockStudentApi.addMyMistakeCorrection.mock.calls[0];
    expect(mid).toBe('mis-1');
    expect(body.answer).toBe('同时满足 m != 0 和 4 + 4m > 0');
    expect(body.note).toBe('牢记二次项系数非零');
    expect(body.image?.mime).toBe('image/png');
    expect(body.image?.data.length).toBeGreaterThan(0);

    // 订正记录缩略图为语义化 <button>，打开 StudentImageLightbox 自动聚焦关闭按钮、支持 Tab 焦点陷阱且关闭后恢复焦点
    const corrThumbBtn = await screen.findByRole('button', { name: '放大查看第 1 次订正照片' });
    const corrPhoto = within(corrThumbBtn).getByAltText('第 1 次订正照片');
    expect(corrPhoto).toHaveAttribute('src', '/api/student/mistakes/mis-1/corrections/0/image');
    corrThumbBtn.focus();
    expect(document.activeElement).toBe(corrThumbBtn);
    fireEvent.click(corrThumbBtn);

    const lightbox = await screen.findByRole('dialog', { name: '第 1 次订正照片' });
    const closeBtn = within(lightbox).getByRole('button', { name: '关闭大图预览' });
    const zoomBtn = within(lightbox).getByRole('button', { name: '放大图片' });
    expect(document.activeElement).toBe(closeBtn);

    // Tab 从末尾按钮回绕至首个按钮，Shift+Tab 从首个按钮回绕至末尾按钮
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(document.activeElement).toBe(zoomBtn);
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(closeBtn);

    fireEvent.click(zoomBtn);
    expect(within(lightbox).getByText('150%')).toBeInTheDocument();
    fireEvent.click(closeBtn);
    expect(screen.queryByRole('dialog', { name: '第 1 次订正照片' })).toBeNull();
    expect(document.activeElement).toBe(corrThumbBtn);

    // 对历史订正记录发起 AI 复批
    fireEvent.click(screen.getByRole('button', { name: 'AI 复批' }));
    await waitFor(() => {
      expect(mockMistakesApi.checkStudentMistakeCorrection).toHaveBeenCalledWith('mis-1', {
        correctionIndex: 0,
      });
    });
    expect(await screen.findByText('✓ 订正正确')).toBeInTheDocument();
    expect(screen.getByText(/分类严谨，首项系数限制已补齐/)).toBeInTheDocument();
  });

  it('回归 1：通过 ?questionResultId=qr-3 深链进入错题本后切到另一题并点击收藏/掌握，焦点保持在新题不跳回旧深链，未命中深链保留参数并显示提示', async () => {
    mockStudentApi.patchMyMistake
      .mockResolvedValueOnce({ ...sampleMistakes[0], favorite: true })
      .mockResolvedValueOnce({ ...sampleMistakes[0], favorite: true, mastered: true });

    const deepView = renderAt('/student/mistakes?questionResultId=qr-3');
    expect(
      await screen.findByRole('heading', { name: '二次函数闭区间最小值反求端点' }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(deepView.router.state.location.search).toBe('');
    });

    // 手动切到第 1 题 mis-1
    fireEvent.click(
      within(screen.getByRole('list', { name: '错题目录' })).getByText('含参一元二次方程根的讨论'),
    );
    expect(
      await screen.findByRole('heading', { name: '含参一元二次方程根的讨论' }),
    ).toBeInTheDocument();

    // 点击收藏与标为已掌握（触发 invalidateQueries 重拉列表），焦点绝不跳回 qr-3 (mis-2)
    fireEvent.click(screen.getByRole('button', { name: '收藏此错题' }));
    await waitFor(() => {
      expect(mockStudentApi.patchMyMistake).toHaveBeenCalledWith('mis-1', { favorite: true });
    });
    expect(
      screen.getByRole('heading', { name: '含参一元二次方程根的讨论' }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '自评已掌握' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(mockStudentApi.patchMyMistake).not.toHaveBeenCalledWith('mis-1', { mastered: true });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认自评已掌握' }));
    await waitFor(() => {
      expect(mockStudentApi.patchMyMistake).toHaveBeenCalledWith('mis-1', { mastered: true });
    });
    expect(
      screen.getByRole('heading', { name: '含参一元二次方程根的讨论' }),
    ).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: '待继续攻克' })).toBeInTheDocument();
    deepView.unmount();

    const missView = renderAt('/student/mistakes?questionResultId=qr-non-existent');
    expect(await screen.findByText(/未找到这道错题/)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: sampleMistakes[0].title })).toBeNull();
    expect(missView.router.state.location.search).toBe('?questionResultId=qr-non-existent');
  });

  it('#156 旧成绩单的完成态使用合并题当前订正记录，队列保留原结果 ID', async () => {
    mockStudentApi.getMyAssignment.mockResolvedValueOnce(sampleReturnedDetail);
    const rows = sampleMistakes.map(m => ({ ...m, mastered: true,
      source: { ...m.source!, questionResultId: 'new-' + m.source!.questionResultId } }));
    mockStudentApi.listMyMistakes.mockImplementation(async (p?: {questionResultId?: string}) =>
      p?.questionResultId ? rows.filter(m => m.source.questionResultId === 'new-' + p.questionResultId) : rows);
    renderAt('/student/assignments/asgn-returned');
    expect(await screen.findByRole('link', { name: '回顾本次订正' })).toHaveAttribute(
      'href', '/student/mistakes?assignmentId=asgn-returned&queue=qr-2%2Cqr-3',
    );
  });

  it('#156 旧成绩单的历史结果定位合并题，混合队列按首次出现排序', async () => {
    mockStudentApi.listMyMistakes.mockImplementation(async (p?: {questionResultId?: string}) =>
      p?.questionResultId === 'qr-old' ? [sampleMistakes[1]] : sampleMistakes);
    const view = renderAt('/student/mistakes?questionResultId=qr-old');
    expect(await screen.findByRole('heading', { name: sampleMistakes[1].title })).toBeVisible();
    view.unmount();
    renderAt('/student/mistakes?assignmentId=old&queue=qr-old,qr-2,qr-3');
    expect(await screen.findByText(/本次作业订正队列（1 \/ 2）/)).toBeVisible();
    expect(await screen.findByRole('heading', { name: sampleMistakes[1].title })).toBeVisible();
  });

  it('#156 空列表也按历史结果读取，消费深链后详情继续可见', async () => {
    mockStudentApi.listMyMistakes.mockImplementation(async (p?: { questionResultId?: string }) =>
      p?.questionResultId === 'qr-old' ? [sampleMistakes[1]] : []);
    renderAt('/student/mistakes?questionResultId=qr-old');
    expect(await screen.findByRole('heading', { name: sampleMistakes[1].title })).toBeVisible();
    expect(mockStudentApi.listMyMistakes).toHaveBeenCalledWith({ questionResultId: 'qr-old' });
    expect(screen.getByText('我的作答与批改点评')).toBeVisible();
  });

  it('回归 2：在「待订正」筛选下直接对默认首题（selectedId=null）提交 AI 检查订正，列表重拉移除该题后复批结果稳固驻留且不出现「第 0 题」', async () => {
    let uncorrectedFetchCount = 0;
    mockStudentApi.listMyMistakes.mockImplementation(async (params?: { corrected?: boolean }) => {
      if (params?.corrected === false) {
        uncorrectedFetchCount += 1;
        // 初次切入「待订正」返回 [mis-1, mis-2]；提交订正触发重拉后仅剩 [mis-2]
        return uncorrectedFetchCount === 1 ? sampleMistakes : [sampleMistakes[1]];
      }
      return sampleMistakes;
    });

    const checkedMistake: StudentMistakeView = {
      ...sampleMistakes[0],
      corrected: true,
      correctionCount: 1,
      corrections: [
        {
          index: 0,
          createdAt: '2026-04-07T09:30:00.000Z',
          answer: '$m > -1$ 且 $m \\ne 0$',
          hasImage: false,
          imageMime: null,
          aiReview: {
            verdict: 'correct',
            summary: '首项系数非零与判别式大于零双条件完备！',
            missingPoints: [],
            suggestMastered: true,
            model: 'shared-v1',
            checkedAt: '2026-04-07T09:30:05.000Z',
          },
        },
      ],
    };
    mockMistakesApi.checkStudentMistakeCorrection.mockResolvedValueOnce({
      review: checkedMistake.corrections[0].aiReview,
      mistake: checkedMistake,
    });

    renderAt('/student/mistakes');
    expect(
      await screen.findByRole('heading', { name: '含参一元二次方程根的讨论' }),
    ).toBeInTheDocument();

    // 切到「待订正」筛选（此时 selectedId 被 resetFocus 置为 null，右侧默认显示首题 mis-1）
    fireEvent.click(screen.getByRole('button', { name: '待订正' }));
    await waitFor(() => {
      expect(uncorrectedFetchCount).toBe(1);
    });
    expect(
      await screen.findByRole('heading', { name: '含参一元二次方程根的讨论' }),
    ).toBeInTheDocument();

    // 不点击左侧列表，直接对默认首题填写订正并点「AI 检查订正」
    fireEvent.change(screen.getByLabelText('订正答案与解题思路'), {
      target: { value: '$m > -1$ 且 $m \\ne 0$' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'AI 检查订正' }));

    // 等待重拉完成（此时列表已不含 mis-1）
    await waitFor(() => {
      expect(uncorrectedFetchCount).toBeGreaterThanOrEqual(2);
    });

    // 刚提交的错题书页与 AI 复批摘要必须稳固驻留，绝不被重拉抹掉，且不出现「第 0 题」
    expect(
      screen.getByRole('heading', { name: '含参一元二次方程根的讨论' }),
    ).toBeInTheDocument();
    expect(await screen.findByText('✓ 订正正确')).toBeInTheDocument();
    expect(screen.getByText(/首项系数非零与判别式大于零双条件完备/)).toBeInTheDocument();
    expect(screen.queryByText(/第\s*0\s*题/)).toBeNull();
    expect(screen.getByText('当前题已订正 · 本筛选剩余 1 题')).toBeInTheDocument();

    // 点击页脚「下一题」可顺畅跳至当前筛选剩余的首题 mis-2
    fireEvent.click(screen.getByRole('button', { name: '下一题' }));
    expect(
      await screen.findByRole('heading', { name: '二次函数闭区间最小值反求端点' }),
    ).toBeInTheDocument();
  });

  it('我的班级与账号页：展示多班名录、6 位班级码进班、ConfirmDialog 退班二次确认及 12 位密码修改', async () => {
    const multiClasses: StudentClassView[] = [
      ...sampleClasses,
      {
        id: 'cls-2',
        name: '高一（2）班物理',
        code: '654321',
        teacherUsername: 'teacher_li',
        joinedAt: '2026-04-03T09:00:00.000Z',
      },
    ];
    mockStudentApi.listMyClasses.mockResolvedValueOnce(multiClasses);
    mockStudentApi.joinClass.mockResolvedValueOnce({
      joined: true,
      alreadyMember: false,
      class: { id: 'cls-3', name: '高一（2）班化学', code: '888666' },
    });
    mockStudentApi.leaveClass.mockResolvedValueOnce({ ok: true });
    mockApi.updatePassword.mockResolvedValueOnce({ ok: true });

    renderAt('/student/profile');
    expect(await screen.findByText('高一（2）班数学')).toBeInTheDocument();
    expect(screen.getByText('高一（2）班物理')).toBeInTheDocument();

    // 点击「退出班级」弹出 ConfirmDialog 确认并调用 leaveClass
    const leaveButtons = screen.getAllByRole('button', { name: '退出班级' });
    expect(leaveButtons).toHaveLength(2);
    fireEvent.click(leaveButtons[0]);
    expect(await screen.findByText('退出「高一（2）班数学」？')).toBeInTheDocument();
    expect(
      screen.getByText(/个人错题本的错题与订正记录仍会保留/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认退出' }));
    await waitFor(() => {
      expect(mockStudentApi.leaveClass).toHaveBeenCalledWith('cls-1');
    });

    // 输入 6 位班级码加入新班（自动滤除非数字）
    fireEvent.change(screen.getByLabelText('加入新班级（输入 6 位数字班级码）'), {
      target: { value: '88a86b6699' },
    });
    expect((screen.getByLabelText('加入新班级（输入 6 位数字班级码）') as HTMLInputElement).value).toBe(
      '888666',
    );
    fireEvent.click(screen.getByRole('button', { name: '加入班级' }));

    await waitFor(() => {
      expect(mockStudentApi.joinClass).toHaveBeenCalledWith('888666');
    });
    expect((await screen.findAllByText('已成功加入「高一（2）班化学」')).length).toBeGreaterThan(0);

    // 修改密码校验 12 位下限
    fireEvent.change(screen.getByLabelText('当前密码'), { target: { value: 'old-password-1234' } });
    fireEvent.change(screen.getByLabelText('新密码（至少 12 位）'), { target: { value: 'short88' } });
    fireEvent.change(screen.getByLabelText('确认新密码'), { target: { value: 'short88' } });
    fireEvent.click(screen.getByRole('button', { name: '更新登录密码' }));
    expect(await screen.findByText('新密码至少需要 12 位字符')).toBeInTheDocument();
    expect(mockApi.updatePassword).not.toHaveBeenCalled();

    // 填写合法新密码并提交
    fireEvent.change(screen.getByLabelText('新密码（至少 12 位）'), {
      target: { value: 'new-strong-password-123' },
    });
    fireEvent.change(screen.getByLabelText('确认新密码'), {
      target: { value: 'new-strong-password-123' },
    });
    fireEvent.click(screen.getByRole('button', { name: '更新登录密码' }));

    await waitFor(() => {
      expect(mockApi.updatePassword).toHaveBeenCalledWith({
        oldPassword: 'old-password-1234',
        newPassword: 'new-strong-password-123',
      });
    });
  });
});
