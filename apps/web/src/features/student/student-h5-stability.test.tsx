
import { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StudentAssignmentDetailView, StudentMistakeView, User } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { bumpSessionEpoch } from '@/lib/sessionChanges';
import { StudentShell } from './StudentShell';
import { StudentAssignmentsPage } from './StudentAssignmentsPage';
import { StudentAssignmentDetailPage } from './StudentAssignmentDetailPage';
import { StudentProfilePage } from './StudentProfilePage';
import {
  clearAllStudentDrafts,
  getStudentAssignmentDraft,
  setStudentAssignmentDraft,
} from './studentDraftCache';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  logout: vi.fn(),
  scanImage: vi.fn(),
}));

const mockStudentApi = vi.hoisted(() => ({
  listMyClasses: vi.fn(),
  leaveClass: vi.fn(),
  listMyAssignments: vi.fn(),
  getMyAssignment: vi.fn(),
  submitMyAssignment: vi.fn(),
  listMyMistakes: vi.fn(),
  patchMyMistake: vi.fn(),
  addMyMistakeCorrection: vi.fn(),
  getMyMistakeHint: vi.fn(),
  downloadMyAssignmentPdf: vi.fn(),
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
    },
  };
});

vi.mock('@/lib/studentApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/studentApi')>();
  return {
    ...actual,
    studentApi: {
      ...actual.studentApi,
      ...mockStudentApi,
    },
  };
});

vi.mock('@/lib/mistakesApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/mistakesApi')>();
  return {
    ...actual,
    mistakesApi: {
      ...actual.mistakesApi,
      ...mockMistakesApi,
    },
  };
});

vi.mock('@/lib/files', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/files')>();
  return {
    ...actual,
    prepareImageForScan: vi.fn(async () => 'ZmFrZS1pbWFnZQ=='),
    prepareSingleQuestionPhoto: vi.fn(async () => ({
      data: 'ZmFrZS1waG90bw==',
      mime: 'image/jpeg' as const,
    })),
  };
});

vi.mock('@/lib/multipartUpload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/multipartUpload')>();
  return {
    ...actual,
    prepareMultipartFiles: vi.fn(async (files: File[]) =>
      files.map((f) => ({ name: f.name, mime: 'image/jpeg', file: f })),
    ),
  };
});

const defaultPrefs: User['prefs'] = {
  locale: 'zh-CN',
  embeddingMode: 'auto',
  defaultHighRes: true,
  defaultSolveBeforeGrade: false,
  defaultRecheckMode: 'off',
};

const studentA: User = {
  id: 'stu-a',
  username: 'stu_alice',
  role: 'student',
  disabled: false,
  prefs: defaultPrefs,
  createdAt: '2026-04-01T00:00:00.000Z',
};

function makeOpenAssignment(overrides: Partial<StudentAssignmentDetailView> = {}): StudentAssignmentDetailView {
  return {
    id: 'asgn-1',
    classId: 'cls-1',
    className: '高一（1）班',
    title: '二次函数周末作业',
    description: '请写出完整步骤。',
    dueAt: '2020-01-01T12:00:00.000Z', // 已逾期
    allowResubmit: true,
    status: 'open',
    createdAt: '2026-04-01T00:00:00.000Z',
    updatedAt: '2026-04-01T00:00:00.000Z',
    attachments: [],
    state: 'not_submitted',
    canSubmit: true,
    allowLate: true,
    submission: null,
    feedback: null,
    ...overrides,
  };
}

function makeMistake(id: string, title: string, overrides: Partial<StudentMistakeView> = {}): StudentMistakeView {
  return {
    id,
    title,
    questionId: null,
    stemLatex: `题目 ${title}：$x^2 - 1 = 0$`,
    studentWrongLatex: '$x = 1$',
    analysisLatex: '遗漏负根 $x = -1$。',
    figureSvg: null,
    figureMode: 'auto',
    hasFigureImage: false,
    favorite: false,
    mastered: false,
    corrected: false,
    correctionCount: 0,
    corrections: [],
    source: {
      classId: 'cls-1',
      assignmentId: 'asgn-1',
      assignmentTitle: '周测卷',
      className: '高一（1）班',
      questionNo: '12',
      questionResultId: `qr-${id}`,
      page: 1,
      showAnswers: true,
    },
    createdAt: '2026-04-01T00:00:00.000Z',
    updatedAt: '2026-04-01T00:00:00.000Z',
    ...overrides,
  };
}

function renderStudentApp(initialPath: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter(
    [
      {
        path: '/student',
        element: <StudentShell />,
        children: [
          { path: 'assignments', element: <div>学生作业列表</div> },
          { path: 'assignments/:assignmentId', element: <StudentAssignmentDetailPage /> },
          { path: 'mistakes', element: <h1>个人错题本</h1> },
          { path: 'profile', element: <StudentProfilePage /> },
        ],
      },
      { path: '/login', element: <div>登录页</div> },
    ],
    { initialEntries: [initialPath] },
  );
  const view = render(
    <AppProviders client={client}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return { ...view, router, client };
}

describe('Group C: 学生端 H5 防丢草稿、扫描互锁、启发辅导、竞态与防误导 (#127, #122, #123, #124, #125, #109, #136, #137)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearAllStudentDrafts();
    mockApi.me.mockResolvedValue(studentA);
    mockStudentApi.listMyClasses.mockResolvedValue([
      {
        id: 'cls-1',
        name: '高一（1）班',
        code: '123456',
        teacherUsername: 'teacher_lin',
        joinedAt: '2026-04-01T00:00:00.000Z',
      },
    ]);
    mockStudentApi.listMyMistakes.mockResolvedValue([
      makeMistake('m-1', '错题 A：二次方程漏根'),
      makeMistake('m-2', '错题 B：三角恒等变换'),
    ]);
  });

  afterEach(() => {
    clearAllStudentDrafts();
  });

  it('#127 & #109 StudentAssignmentDetailPage：未提交照片排序与留言跨底部导航无损恢复、登出/切账号即清、已逾期可补交与迟交标识', async () => {
    mockStudentApi.getMyAssignment.mockResolvedValue(makeOpenAssignment());

    const app = renderStudentApp('/student/assignments/asgn-1');
    // #109 已逾期但 canSubmit=true 时清晰提示「已逾期 · 仍可补交（将标为迟交）」
    expect(await screen.findByText(/已逾期 · 仍可补交（将标为迟交）/)).toBeInTheDocument();

    const file1 = new File(['page1'], 'p1.jpg', { type: 'image/jpeg' });
    const file2 = new File(['page2'], 'p2.jpg', { type: 'image/jpeg' });
    const albumInput = screen.getByLabelText('相册选图文件选择') as HTMLInputElement;
    fireEvent.change(albumInput, { target: { files: [file1, file2] } });
    expect(await screen.findByText('p1.jpg')).toBeInTheDocument();
    expect(screen.getByText('p2.jpg')).toBeInTheDocument();

    // 调整页序：将第 2 页前移
    fireEvent.click(screen.getByRole('button', { name: '将第 2 页前移' }));
    fireEvent.change(screen.getByLabelText('给老师留言（选填）'), {
      target: { value: '第 2 题写了两种解法' },
    });

    // 通过导航切到错题本再切回作业详情：照片、顺序（p2 在前 p1 在后）与留言必须无损恢复
    await act(async () => {
      await app.router.navigate('/student/mistakes');
    });
    expect(await screen.findByRole('heading', { name: '个人错题本' })).toBeInTheDocument();

    await act(async () => {
      await app.router.navigate('/student/assignments/asgn-1');
    });
    expect(await screen.findByDisplayValue('第 2 题写了两种解法')).toBeInTheDocument();
    const cards = Array.from(document.querySelectorAll('[data-slot="upload-thumb-card"]'));
    expect(cards).toHaveLength(2);
    expect(cards[0].textContent).toContain('p2.jpg');
    expect(cards[1].textContent).toContain('p1.jpg');

    // 模拟退出登录/切账号（bumpSessionEpoch）：草稿立即失效清空，绝不跨账号泄露
    bumpSessionEpoch();
    app.unmount();

    const app2 = renderStudentApp('/student/assignments/asgn-1');
    expect(await screen.findByLabelText('给老师留言（选填）')).toHaveValue('');
    expect(document.querySelectorAll('[data-slot="upload-thumb-card"]')).toHaveLength(0);
    app2.unmount();

    // #109 已提交带 isLate=true 时展示明确「迟交」标识
    mockStudentApi.getMyAssignment.mockResolvedValueOnce(
      makeOpenAssignment({
        state: 'submitted',
        canSubmit: false,
        submission: {
          id: 'sub-late-1',
          revision: 1,
          state: 'submitted',
          note: '',
          submittedAt: '2026-04-02T00:00:00.000Z',
          isLate: true,
          files: [],
        },
      }),
    );
    renderStudentApp('/student/assignments/asgn-1');
    expect(await screen.findByText('迟交')).toBeInTheDocument();
  });

  it('#122 StudentAssignmentDetailPage + studentUi：扫描净底与提交互锁 + 单页失败精准标出并支持「仅重试此页」', async () => {
    mockStudentApi.getMyAssignment.mockResolvedValue(makeOpenAssignment());

    let resolveFirstScan!: (val: { data: string; width: number; height: number; mode: 'shadow_clean'; deskewed: boolean; corners: null }) => void;
    let rejectSecondScan!: (err: Error) => void;
    mockApi.scanImage
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstScan = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectSecondScan = reject;
          }),
      )
      .mockResolvedValueOnce({
        data: 'c2Nhbm5lZC1wMg==',
        width: 800,
        height: 1000,
        mode: 'shadow_clean',
        deskewed: true,
        corners: null,
      });

    renderStudentApp('/student/assignments/asgn-1');
    await screen.findByText('二次函数周末作业');

    const file1 = new File(['p1'], 'page1.jpg', { type: 'image/jpeg' });
    const file2 = new File(['p2'], 'page2.jpg', { type: 'image/jpeg' });
    fireEvent.change(screen.getByLabelText('相册选图文件选择'), {
      target: { files: [file1, file2] },
    });

    // 触发一键扫描净底：扫描期间普通「提交作业」按钮禁用并展示处理进度，且选图按钮也同步禁用防止数组漂移
    fireEvent.click(await screen.findByRole('button', { name: /一键扫描净底/ }));
    const scanningSubmitBtn = await screen.findByRole('button', { name: /扫描处理中 0\/2/ });
    expect(scanningSubmitBtn).toBeDisabled();
    expect(screen.getByRole('button', { name: /拍照/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /相册选图/ })).toBeDisabled();

    // 第 1 页成功，第 2 页失败
    await act(async () => {
      resolveFirstScan({
        data: 'c2Nhbm5lZC1wMQ==',
        width: 800,
        height: 1000,
        mode: 'shadow_clean',
        deskewed: true,
        corners: null,
      });
    });
    await waitFor(() => expect(mockApi.scanImage).toHaveBeenCalledTimes(2));
    await act(async () => {
      rejectSecondScan(new Error('边缘检测超时'));
    });

    // 第 1 页保留「已扫描」，第 2 页精准标出「扫描失败」与「仅重试此页」，且提交不会悄悄放行
    expect(await screen.findByText('扫描失败')).toBeInTheDocument();
    expect(screen.getByText(/第 2 页扫描净底失败/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '提交作业' }));
    const confirmRawDialog = await screen.findByRole('alertdialog');
    expect(within(confirmRawDialog).getByText(/部分页面扫描净底失败/)).toBeInTheDocument();
    expect(mockStudentApi.submitMyAssignment).not.toHaveBeenCalled();
    fireEvent.click(within(confirmRawDialog).getByRole('button', { name: '返回重试扫描' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    // 点击「仅重试此页」：只重试第 2 页（总计第 3 次 scanImage），第 1 页不重扫
    fireEvent.click(screen.getByRole('button', { name: '仅重试第 2 页扫描' }));
    await waitFor(() => expect(mockApi.scanImage).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.queryByText('扫描失败')).toBeNull());
    expect(screen.getAllByText('已扫描')).toHaveLength(2);
  });

  it('#137 StudentProfilePage：退出班级确认弹窗明确告知历史作业与成绩单将无法查看及个人错题本保留', async () => {
    renderStudentApp('/student/profile');
    expect(await screen.findByText('高一（1）班')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '退出班级' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/退出后将无法再查看该班级的历史作业与成绩单/)).toBeInTheDocument();
    expect(within(dialog).getByText(/可先下载成绩单，大文件将分批打包/)).toBeInTheDocument();
    expect(within(dialog).getByText(/个人错题本的错题与订正记录仍会保留/)).toBeInTheDocument();
  });

  it('回归 R1-P1-2：bumpSessionEpoch 立即同步清空全部学生内存草稿缓存', () => {
    const f = new File(['abc'], 'ans.jpg', { type: 'image/jpeg' });
    setStudentAssignmentDraft('u-stu-1', 'asgn-1', {
      files: [f],
      note: '草稿',
      scannedOriginals: new Map(),
      failedScans: new Map(),
      resubmitExpanded: false,
    });
    expect(getStudentAssignmentDraft('u-stu-1', 'asgn-1')?.files).toHaveLength(1);

    bumpSessionEpoch();
    expect(getStudentAssignmentDraft('u-stu-1', 'asgn-1')).toBeNull();
  });

  it('回归 R2-P1-4：StudentAssignmentsPage 列表页对齐逾期补交/截止与迟交标识', async () => {
    const overdueOpen = {
      id: 'asgn-open',
      classId: 'cls-1',
      className: '高一（1）班',
      title: '逾期可补交作业',
      dueAt: '2020-01-01T00:00:00.000Z',
      status: 'open' as const,
      allowLate: true,
      showAnswers: true,
      state: 'not_submitted' as const,
      attachmentCount: 0,
      fileCount: 0,
      totalScore: null,
      maxScore: null,
      returnedAt: null,
      teacherNote: null,
      isLate: false,
      createdAt: '2020-01-01T00:00:00.000Z',
    };
    const overdueClosed = {
      id: 'asgn-closed',
      classId: 'cls-1',
      className: '高一（1）班',
      title: '逾期不可补交作业',
      dueAt: '2020-01-01T00:00:00.000Z',
      status: 'open' as const,
      allowLate: false,
      showAnswers: true,
      state: 'not_submitted' as const,
      attachmentCount: 0,
      fileCount: 0,
      totalScore: null,
      maxScore: null,
      returnedAt: null,
      teacherNote: null,
      isLate: false,
      createdAt: '2020-01-01T00:00:00.000Z',
    };
    const submittedLate = {
      id: 'asgn-late',
      classId: 'cls-1',
      className: '高一（1）班',
      title: '已迟交作业',
      dueAt: '2020-01-01T00:00:00.000Z',
      status: 'open' as const,
      allowLate: true,
      showAnswers: true,
      state: 'returned' as const,
      attachmentCount: 0,
      fileCount: 1,
      totalScore: 88,
      maxScore: 100,
      returnedAt: '2020-01-03T00:00:00.000Z',
      teacherNote: null,
      isLate: true,
      createdAt: '2020-01-01T00:00:00.000Z',
    };
    mockStudentApi.listMyAssignments.mockResolvedValue([overdueOpen, overdueClosed, submittedLate]);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createMemoryRouter(
      [{ path: '/student/assignments', element: <StudentAssignmentsPage /> }],
      { initialEntries: ['/student/assignments'] },
    );
    render(
      <AppProviders client={client}>
        <RouterProvider router={router} />
      </AppProviders>,
    );

    expect(await screen.findByText(/已逾期 · 仍可补交（将标为迟交）/)).toBeInTheDocument();
    expect(screen.getByText('已截止')).toBeInTheDocument();
    expect(screen.getByText('去交卷')).toBeInTheDocument();
    expect(screen.getByText('查看详情')).toBeInTheDocument();

    // 切到「已发还」标签查看迟交标识
    fireEvent.click(screen.getByRole('button', { name: /已发还/ }));
    expect(await screen.findByText('已迟交作业')).toBeInTheDocument();
    expect(screen.getByText('迟交')).toBeInTheDocument();
  });
});
