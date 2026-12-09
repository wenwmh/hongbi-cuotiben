import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  assignmentAttachmentUrl: (id: string, index: number) => `/api/v2/assignments/${id}/attachments/${index}`,
  myAssignmentFileUrl: (id: string, index: number) => `/api/v2/student/assignments/${id}/files/${index}`,
  myAssignmentPageUrl: (id: string, page: number, resolution: 'preview' | 'full' = 'preview') =>
    `/api/v2/student/assignments/${id}/pages/${page}?resolution=${resolution}`,
  myAssignmentPdfUrl: (id: string, mode: 'compact' | 'detailed' = 'compact') =>
    `/api/v2/student/assignments/${id}/export.pdf?mode=${mode}`,
  myCorrectionImageUrl: (id: string, index: number) =>
    `/api/v2/student/mistakes/${id}/corrections/${index}/image`,
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { ...actual.api, ...mockApi },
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

const sampleAssignments: StudentAssignmentListItem[] = [
  {
    id: 'asgn-todo',
    classId: 'cls-1',
    className: '高一（2）班数学',
    title: '二次函数专题练习（一）',
    description: '请写出完整配方步骤并拍照上传',
    dueAt: '2026-12-20T14:00:00.000Z',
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
    id: 'asgn-pending',
    classId: 'cls-1',
    className: '高一（2）班数学',
    title: '三角函数诱导公式周测',
    description: '',
    dueAt: '2026-12-18T14:00:00.000Z',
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
  dueAt: '2026-12-20T14:00:00.000Z',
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
          { step: '讨论最高次项系数', score: 0, maxScore: 5, note: '遗漏 m != 0' },
        ],
        errorTag: 'case_miss',
        stemLatex: '已知方程 $mx^2 + 2x - 1 = 0$ 有两个不相等实根，求 $m$ 的取值范围。',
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

describe('学生端 H5 完整闭环测试', () => {
  beforeEach(() => {
    vi.clearAllMocks();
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
    fireEvent.change(screen.getByLabelText('登录密码（至少 12 位）'), {
      target: { value: 'student-secure-1234' },
    });
    fireEvent.change(screen.getByLabelText('确认密码'), {
      target: { value: 'student-secure-1234' },
    });

    // 填 3 位不完整班级码应阻止提交并给出提示
    fireEvent.change(screen.getByLabelText('班级码（选填，6 位数字）'), { target: { value: '123' } });
    fireEvent.click(screen.getByRole('button', { name: '创建学生账号' }));
    expect(
      await screen.findByText('请填写完整的 6 位数字班级码，或留空稍后再加'),
    ).toBeInTheDocument();
    expect(mockStudentApi.registerStudent).not.toHaveBeenCalled();

    // 清空班级码后可直接创建学生账号
    fireEvent.change(screen.getByLabelText('班级码（选填，6 位数字）'), { target: { value: '' } });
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
    const codeInput = screen.getByLabelText('班级码（选填，6 位数字）') as HTMLInputElement;
    expect(codeInput.value).toBe('123456');

    // 先验证少于 12 位密码被前端拦截
    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'lin_xiao' } });
    fireEvent.change(screen.getByLabelText('登录密码（至少 12 位）'), { target: { value: 'short123' } });
    fireEvent.change(screen.getByLabelText('确认密码'), { target: { value: 'short123' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并加入班级' }));
    expect(await screen.findByText('登录密码至少需要 12 位字符')).toBeInTheDocument();
    expect(mockStudentApi.registerStudent).not.toHaveBeenCalled();

    // 填写合法 12 位密码并提交注册
    fireEvent.change(screen.getByLabelText('登录密码（至少 12 位）'), {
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

  it('作业列表 3 态分段筛选（待完成 / 待发还 / 已发还）及空班级进班引导', async () => {
    renderAt('/student/assignments');

    // 默认在「待完成」
    expect(await screen.findByText('二次函数专题练习（一）')).toBeInTheDocument();
    expect(screen.queryByText('期中模拟卷（A 卷）')).toBeNull();

    // 切到「待发还」
    fireEvent.click(screen.getByRole('button', { name: /待发还/ }));
    expect(await screen.findByText('三角函数诱导公式周测')).toBeInTheDocument();
    expect(screen.queryByText('二次函数专题练习（一）')).toBeNull();

    // 切到「已发还」并显示分数印章
    fireEvent.click(screen.getByRole('button', { name: /已发还/ }));
    expect(await screen.findByText('期中模拟卷（A 卷）')).toBeInTheDocument();
    expect(screen.getByText('88')).toBeInTheDocument();

    // 无任何班级时可在作业页就地输入 6 位班级码直接加入
    mockStudentApi.listMyClasses.mockResolvedValueOnce([]);
    mockStudentApi.listMyAssignments.mockResolvedValueOnce([]);
    mockStudentApi.joinClass.mockResolvedValueOnce({
      joined: true,
      alreadyMember: false,
      class: { id: 'cls-1', name: '高一（2）班数学', code: '123456' },
    });
    const emptyView = renderAt('/student/assignments');
    const quickInput = await emptyView.findByPlaceholderText('输入 6 位数字班级码');
    fireEvent.change(quickInput, { target: { value: '123456' } });
    fireEvent.click(emptyView.getByRole('button', { name: '加入班级' }));
    await waitFor(() => {
      expect(mockStudentApi.joinClass).toHaveBeenCalledWith('123456');
    });
  });

  it('作业详情支持多图拍照提交与 revision>=1 原地展开改交', async () => {
    mockStudentApi.submitMyAssignment.mockResolvedValueOnce({
      id: 'asub-new',
      assignmentId: 'asgn-todo',
      revision: 1,
      state: 'submitted',
      note: '请老师指正第 2 题',
      submittedAt: '2026-04-06T09:00:00.000Z',
      files: [{ index: 0, name: 'photo1.jpg', mime: 'image/jpeg', bytes: 12 }],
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
    expect(await screen.findByRole('button', { name: '重新提交（第 2 次）' })).toBeInTheDocument();
  });

  it('已发还反馈视图：展示成绩单、PDF 下载、仅错题筛选，并严格遵守 showAnswers 开关', async () => {
    // showAnswers = false：禁止渲染参考答案折叠块并提示暂未公开
    mockStudentApi.getMyAssignment.mockResolvedValueOnce(sampleReturnedDetail);
    mockStudentApi.downloadMyAssignmentPdf.mockResolvedValueOnce(undefined);

    const hiddenView = renderAt('/student/assignments/asgn-returned');
    expect(await hiddenView.findByText('批改成绩单')).toBeInTheDocument();
    expect(screen.getByText('88')).toBeInTheDocument();
    expect(screen.getByText('本次作业暂未公开参考答案')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '查看参考答案与解析' })).toBeNull();

    // 筛选「仅错题与扣分」
    fireEvent.click(screen.getByRole('button', { name: /仅错题与扣分/ }));
    expect(screen.queryByText('第 1 题')).toBeNull();
    expect(screen.getByText('第 14 题')).toBeInTheDocument();

    // 下载红笔批注 PDF
    fireEvent.click(screen.getByRole('button', { name: '下载红笔批注 PDF' }));
    await waitFor(() => {
      expect(mockStudentApi.downloadMyAssignmentPdf).toHaveBeenCalledWith(
        'asgn-returned',
        '期中模拟卷（A 卷）',
        'compact',
      );
    });
    hiddenView.unmount();

    // showAnswers = true：渲染参考答案折叠块并可展开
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
    const toggleBtn = await screen.findByRole('button', { name: '查看参考答案与解析' });
    fireEvent.click(toggleBtn);
    expect(await screen.findByText(/二次方程要求首项系数非零/)).toBeInTheDocument();
  });

  it('个人错题本：支持筛选/收藏/已掌握切换以及文字+拍照订正与时间轴展示', async () => {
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

    renderAt('/student/mistakes');
    expect(
      await screen.findByRole('heading', { name: '含参一元二次方程根的讨论' }),
    ).toBeInTheDocument();

    // 点击筛选胶囊「待订正」
    fireEvent.click(screen.getByRole('button', { name: '待订正' }));
    await waitFor(() => {
      expect(mockStudentApi.listMyMistakes).toHaveBeenCalledWith({ corrected: false });
    });

    // 点开错题详情并切换收藏与已掌握
    fireEvent.click((await screen.findAllByText('含参一元二次方程根的讨论'))[0]);
    fireEvent.click(await screen.findByRole('button', { name: '收藏此错题' }));
    await waitFor(() => {
      expect(mockStudentApi.patchMyMistake).toHaveBeenCalledWith('mis-1', { favorite: true });
    });

    fireEvent.click(screen.getByRole('button', { name: '标为已掌握' }));
    await waitFor(() => {
      expect(mockStudentApi.patchMyMistake).toHaveBeenCalledWith('mis-1', { mastered: true });
    });

    // 填写文字订正 + 上传订正照片 + 反思笔记
    fireEvent.change(screen.getByLabelText('订正答案与解题思路'), {
      target: { value: '同时满足 m != 0 和 4 + 4m > 0' },
    });
    const corrImg = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'corr.png', {
      type: 'image/png',
    });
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

    // 订正历程展示照片缩略图
    const corrPhoto = await screen.findByAltText('第 1 次订正照片');
    expect(corrPhoto).toHaveAttribute('src', '/api/v2/student/mistakes/mis-1/corrections/0/image');
  });

  it('我的页面：展示多班列表、6 位班级码进班、ConfirmDialog 自主退班以及 12 位密码修改校验', async () => {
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
