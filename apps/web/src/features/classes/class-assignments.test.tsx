import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RouterProvider } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';
import { ApiError } from '@/lib/api';
import type { AssignmentDetailView, AssignmentSummaryView } from '@/lib/assignmentsApi';
import { bumpSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listClasses: vi.fn(),
  createClass: vi.fn(),
  listClassStudents: vi.fn(),
  addClassStudents: vi.fn(),
  listPapers: vi.fn(),
  listProviders: vi.fn(),
  listPromptTemplates: vi.fn(),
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
    `/api/v2/assignments/${encodeURIComponent(assignmentId)}/attachments/${index}`,
}));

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

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderAt(path: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createAppRouter([path]);
  const view = render(
    <AppProviders client={client}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return { ...view, router, client };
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

describe('教师端班级作业发布、收交看板、核对发还联动与移出学生', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue(TEACHER);
    mockApi.listClasses.mockResolvedValue(CLASSES);
    mockApi.listClassStudents.mockResolvedValue(STUDENTS);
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
    mockAssignmentsApi.listAssignments.mockResolvedValue([SAMPLE_SUMMARY]);
    mockAssignmentsApi.getAssignment.mockResolvedValue(SAMPLE_DETAIL);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('6 位班级码分享区：一键复制班级码与学生注册链接（预填 code），并保持「批量录入学生」常驻头部', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    renderAt('/classes');
    expect(await screen.findByRole('heading', { name: '八年级 3 班' })).toBeInTheDocument();
    expect(screen.getByText('发到班级群，学生凭码自助注册并加入本班')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /批量录入学生/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '复制班级码' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('382914'));

    fireEvent.click(screen.getByRole('button', { name: '复制学生注册链接' }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/login?mode=register&code=382914`),
    );
  });

  it('发布班级作业弹窗：行内校验聚焦、同帧防重提、500 保留草稿重试，提交成功后进入作业交付看板', async () => {
    const pendingCreate = deferred<AssignmentDetailView>();
    const createdDetail: AssignmentDetailView = {
      ...SAMPLE_DETAIL,
      id: 'a-created',
      title: '一元二次方程巩固练习',
      description: '请写出完整解题步骤',
      showAnswers: true,
      allowResubmit: false,
    };
    mockAssignmentsApi.listAssignments.mockResolvedValue([]);
    mockAssignmentsApi.createAssignment
      .mockReturnValueOnce(pendingCreate.promise)
      .mockResolvedValueOnce(createdDetail);
    mockAssignmentsApi.getAssignment.mockResolvedValue(createdDetail);

    const { router } = renderAt('/classes');
    fireEvent.click(await screen.findByRole('button', { name: '发布班级作业' }));
    const dialog = await screen.findByRole('dialog');
    const footer = dialog.querySelector('[data-slot="dialog-footer"]') as HTMLElement;
    expect(footer).not.toBeNull();

    // 1. 空标题提交 -> 行内报错 + 聚焦
    fireEvent.click(within(footer).getByRole('button', { name: '发布班级作业' }));
    const titleInput = within(dialog).getByLabelText(/作业标题/) as HTMLInputElement;
    expect(within(dialog).getByRole('alert')).toHaveTextContent('请填写作业标题');
    expect(titleInput).toHaveAttribute('aria-invalid', 'true');
    await waitFor(() => expect(document.activeElement).toBe(titleInput));
    expect(mockAssignmentsApi.createAssignment).not.toHaveBeenCalled();

    // 2. 填写完整表单（含要求、两个开关、可折叠批改口径区）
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

    // 展开批改口径折叠区
    fireEvent.click(within(dialog).getByRole('button', { name: /批改口径与模型设置/ }));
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

    // 4. 服务端 500 报错常驻底栏且保留草稿，原地重试成功并切入作业详情 URL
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
      const sp = new URLSearchParams(router.state.location.search);
      expect(sp.get('assignmentId')).toBe('a-created');
    });
    expect(await screen.findByRole('heading', { name: '一元二次方程巩固练习' })).toBeInTheDocument();
  });

  it('作业交付看板：全班状态矩阵筛选、批量/单人送批、存疑题拦截发还与跳过明细、核清后发还及跳转双栏秒改台', async () => {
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

    const { router } = renderAt('/classes');

    // 从作业列表点击进入交付看板
    const cardBtn = await screen.findByRole('button', { name: /第 3 周周末作业/ });
    expect(cardBtn).toHaveTextContent('已交 5 / 全班 6');
    expect(cardBtn).toHaveTextContent('待核对 1');
    fireEvent.click(cardBtn);

    await waitFor(() => {
      expect(new URLSearchParams(router.state.location.search).get('assignmentId')).toBe('a1');
    });
    expect(await screen.findByText('周末作业题面.pdf')).toBeInTheDocument();

    // 验证各状态行展示与双栏秒改台直达链接
    const reviewRow = document.querySelector('[data-student-id="stu-review"]') as HTMLElement;
    expect(reviewRow).not.toBeNull();
    expect(within(reviewRow).getByText('待核 2 题')).toBeInTheDocument();
    expect(within(reviewRow).getByText('请先核清存疑题')).toBeInTheDocument();
    expect(within(reviewRow).getByRole('button', { name: /发还/ })).toBeDisabled();
    const reviewLink = within(reviewRow).getByRole('link', { name: '去核对' });
    expect(reviewLink).toHaveAttribute('href', '/batches/b-asgn-1/submissions/sub-review');

    const submittedRow = document.querySelector('[data-student-id="stu-submitted"]') as HTMLElement;
    expect(within(submittedRow).getByText('改交 v2')).toBeInTheDocument();
    expect(within(submittedRow).getByText('3 份文件')).toBeInTheDocument();

    const gradingRow = document.querySelector('[data-student-id="stu-grading"]') as HTMLElement;
    expect(within(gradingRow).getByRole('link', { name: '查看进度' })).toHaveAttribute(
      'href',
      '/batches/b-asgn-1/submissions/sub-grading',
    );

    const readyRow = document.querySelector('[data-student-id="stu-ready"]') as HTMLElement;
    expect(within(readyRow).getByRole('link', { name: '去核对 / 改分' })).toHaveAttribute(
      'href',
      '/batches/b-asgn-1/submissions/sub-ready',
    );
    expect(within(readyRow).getByRole('button', { name: '发还' })).not.toBeDisabled();

    const returnedRow = document.querySelector('[data-student-id="stu-returned"]') as HTMLElement;
    expect(within(returnedRow).getByRole('link', { name: '去核对 / 改分' })).toHaveAttribute(
      'href',
      '/batches/b-asgn-1/submissions/sub-returned',
    );

    // 1. 批量送批 -> 展示跳过提示条
    fireEvent.click(screen.getByRole('button', { name: /批量送批已交作业（1）/ }));
    await waitFor(() => expect(mockAssignmentsApi.gradeAssignment).toHaveBeenCalledWith('a1'));
    const gradeFeedback = await screen.findByRole('status');
    expect(gradeFeedback).toHaveTextContent('zhao_lei：该学生尚未提交作业');

    // 2. 单人送批
    fireEvent.click(within(submittedRow).getByRole('button', { name: '送批' }));
    await waitFor(() =>
      expect(mockAssignmentsApi.gradeAssignment).toHaveBeenCalledWith('a1', {
        studentIds: ['stu-submitted'],
      }),
    );

    // 3. 批量发还确认弹窗（填写统一评语 + 跳过原因明细展示）
    fireEvent.click(screen.getByRole('button', { name: /批量发还已核清答卷（1）/ }));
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
    const returnFeedback = await screen.findByRole('status');
    expect(returnFeedback).toHaveTextContent('lin_yue：仍有 2 道存疑题未核对，请先核清后再发还');

    // 4. 核清行单人发还 & 已发还行更新发还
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

    // 5. 状态筛选：仅看「待核对」只留 lin_yue
    const filterGroup = screen.getByRole('group', { name: '按交付状态筛选' });
    fireEvent.click(within(filterGroup).getByRole('button', { name: /待核对/ }));
    expect(document.querySelector('[data-student-id="stu-review"]')).not.toBeNull();
    expect(document.querySelector('[data-student-id="stu-ready"]')).toBeNull();
    expect(document.querySelector('[data-student-id="stu-not-sub"]')).toBeNull();
  });

  it('作业控制条：切换收交状态、公开答案开关、删除作业走 ConfirmDialog', async () => {
    mockAssignmentsApi.updateAssignment
      .mockResolvedValueOnce({ ...SAMPLE_DETAIL, status: 'closed' })
      .mockResolvedValueOnce({ ...SAMPLE_DETAIL, status: 'closed', showAnswers: true });
    mockAssignmentsApi.deleteAssignment.mockResolvedValueOnce(undefined);

    const { router } = renderAt('/classes?classId=c1&assignmentId=a1');
    expect(await screen.findByRole('heading', { name: SAMPLE_DETAIL.title })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '停止收交' }));
    await waitFor(() =>
      expect(mockAssignmentsApi.updateAssignment).toHaveBeenCalledWith('a1', { status: 'closed' }),
    );

    fireEvent.click(screen.getByLabelText('发还时公开答案'));
    await waitFor(() =>
      expect(mockAssignmentsApi.updateAssignment).toHaveBeenCalledWith('a1', { showAnswers: true }),
    );

    // 删除走 ConfirmDialog (alertdialog)
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    const confirmDialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(mockAssignmentsApi.deleteAssignment).toHaveBeenCalledWith('a1'));
    await waitFor(() => {
      expect(new URLSearchParams(router.state.location.search).get('assignmentId')).toBeNull();
    });
  });

  it('学生花名册 Tab：切换同步 ?tab=roster，移出学生走 ConfirmDialog（失败常驻重试、成功刷新）', async () => {
    mockAssignmentsApi.removeClassStudent
      .mockRejectedValueOnce(new ApiError(500, '网络抖动，移出失败'))
      .mockResolvedValueOnce(undefined);

    const { router } = renderAt('/classes');
    expect(await screen.findByRole('heading', { name: '八年级 3 班' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /学生花名册/ }));
    await waitFor(() => {
      expect(new URLSearchParams(router.state.location.search).get('tab')).toBe('roster');
    });

    expect(await screen.findByText('lin_yue')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '移出班级 lin_yue' }));

    const alertDialog = await screen.findByRole('alertdialog');
    expect(within(alertDialog).getByText(/确认将「lin_yue」移出班级/)).toBeInTheDocument();

    // 首次失败错误常驻在 ConfirmDialog 内
    fireEvent.click(within(alertDialog).getByRole('button', { name: '确认移出' }));
    expect(await within(alertDialog).findByRole('alert')).toHaveTextContent('网络抖动，移出失败');

    // 原地重试成功
    fireEvent.click(within(alertDialog).getByRole('button', { name: '确认移出' }));
    await waitFor(() =>
      expect(mockAssignmentsApi.removeClassStudent).toHaveBeenCalledWith('c1', 'stu2'),
    );
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  });
});

describe('assignmentsApi 客户端会话隔离与错误处理契约', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('使用 credentials: include 发起请求、解析 ApiError、处理 204，并在会话 epoch 变化后丢弃过期响应', async () => {
    const actualMod = await vi.importActual<typeof import('@/lib/assignmentsApi')>('@/lib/assignmentsApi');

    expect(actualMod.assignmentsApi.assignmentAttachmentUrl('asgn/1', 2)).toBe(
      '/api/v2/assignments/asgn%2F1/attachments/2',
    );

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // 1. 204 DELETE
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(actualMod.assignmentsApi.removeClassStudent('c1', 'stu1')).resolves.toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/v2/classes/c1/students/stu1',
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
