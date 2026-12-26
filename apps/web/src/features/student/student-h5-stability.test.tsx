import { StrictMode } from 'react';
import { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StudentAssignmentDetailView, StudentMistakeView, User } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { ApiError } from '@/lib/api';
import { prepareSingleQuestionPhoto } from '@/lib/files';
import { bumpSessionEpoch } from '@/lib/sessionChanges';
import { StudentShell } from './StudentShell';
import { StudentAssignmentsPage } from './StudentAssignmentsPage';
import { StudentAssignmentDetailPage } from './StudentAssignmentDetailPage';
import { StudentMistakesPage } from './StudentMistakesPage';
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
          { path: 'mistakes', element: <StudentMistakesPage /> },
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

  it('#123 StudentMistakesPage：错题详情支持订正前「卡住了，给我一点提示」分步启发辅导与 429 优雅降级', async () => {
    mockStudentApi.getMyMistakeHint
      .mockResolvedValueOnce({
        hint: '先移项观察方程 $x^2 = 1$，正负两个平方根都要考虑。',
        nextStepHint: '试着写出所有满足 $x^2=1$ 的实数解',
        step: 1,
        remainingQuota: 4,
      })
      .mockRejectedValueOnce(new ApiError(429, '今日启发提示次数已达上限'));

    renderStudentApp('/student/mistakes');
    expect(await screen.findByRole('heading', { name: '错题 A：二次方程漏根' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /卡住了，给我一点提示/ }));
    fireEvent.change(screen.getByLabelText('当前思路或卡点'), {
      target: { value: '只想到 x=1' },
    });
    fireEvent.click(screen.getByRole('button', { name: /给我一步提示/ }));

    await waitFor(() => {
      expect(mockStudentApi.getMyMistakeHint).toHaveBeenCalledWith(
        'm-1',
        expect.objectContaining({ step: 1, studentDraft: '只想到 x=1' }),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });
    expect(await screen.findByText(/第 1 步启发提示/)).toBeInTheDocument();
    expect(screen.getByText(/剩余提示次数：4/)).toBeInTheDocument();

    // 第 2 步触发 429 限额：展示降级提示且下方常规订正输入仍然可用
    fireEvent.click(screen.getByRole('button', { name: /再给一步提示/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('今日启发提示次数已达上限');
    expect(screen.getByLabelText('订正答案与解题思路')).not.toBeDisabled();
  });

  it('#124 StudentMistakesPage：切换错题无损保留订正草稿 + 异步 AI 复批完成不抢占当前正在看的另一道题', async () => {
    const m1 = makeMistake('m-1', '错题 A：二次方程漏根', {
      corrected: true,
      correctionCount: 1,
      corrections: [
        {
          index: 0,
          createdAt: '2026-04-01T01:00:00.000Z',
          answer: '$x=\\pm 1$',
          hasImage: false,
          imageMime: null,
          aiReview: null,
        },
      ],
    });
    const m2 = makeMistake('m-2', '错题 B：三角恒等变换');
    mockStudentApi.listMyMistakes.mockResolvedValue([m1, m2]);

    let resolveRecheck!: (val: { review: { verdict: 'correct'; summary: string; missingPoints: string[]; suggestMastered: boolean; checkedAt: string }; mistake: StudentMistakeView }) => void;
    mockMistakesApi.checkStudentMistakeCorrection.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRecheck = resolve;
        }),
    );

    renderStudentApp('/student/mistakes');
    expect(await screen.findByRole('heading', { name: '错题 A：二次方程漏根' })).toBeInTheDocument();

    // 在错题 A 填写未提交草稿
    fireEvent.change(screen.getByLabelText('订正答案与解题思路'), {
      target: { value: 'A 题未提交订正草稿' },
    });
    fireEvent.change(screen.getByLabelText('反思笔记（选填）'), {
      target: { value: '记得写正负号' },
    });

    // 在错题 A 发起异步 AI 复批，未返回前立即切到错题 B
    fireEvent.click(screen.getByRole('button', { name: /AI 复批/ }));
    fireEvent.click(screen.getByRole('button', { name: /错题 B：三角恒等变换/ }));
    expect(await screen.findByRole('heading', { name: '错题 B：三角恒等变换' })).toBeInTheDocument();

    // 错题 A 的 AI 复批此时完成：绝不强制切回错题 A，而是继续留在错题 B 并展示轻量非抢焦提示
    await act(async () => {
      resolveRecheck({
        review: {
          verdict: 'correct',
          summary: '订正完全正确',
          missingPoints: [],
          suggestMastered: true,
          checkedAt: '2026-04-01T02:00:00.000Z',
        },
        mistake: {
          ...m1,
          corrections: [
            {
              ...m1.corrections[0],
              aiReview: {
                verdict: 'correct',
                summary: '订正完全正确',
                missingPoints: [],
                suggestMastered: true,
                model: 'gpt-4o',
                checkedAt: '2026-04-01T02:00:00.000Z',
              },
            },
          ],
        },
      });
    });

    // 仍然停留在错题 B，没有抢焦点
    expect(screen.getByRole('heading', { name: '错题 B：三角恒等变换' })).toBeInTheDocument();
    const notice = await screen.findByText(/AI 复批已完成/);
    expect(notice).toBeInTheDocument();

    // 点击「查看该题」切回错题 A：不仅看到最新复批结果，之前写的订正草稿也完好恢复！
    fireEvent.click(screen.getByRole('button', { name: '查看该题' }));
    expect(await screen.findByRole('heading', { name: '错题 A：二次方程漏根' })).toBeInTheDocument();
    expect(screen.getByLabelText('订正答案与解题思路')).toHaveValue('A 题未提交订正草稿');
    expect(screen.getByLabelText('反思笔记（选填）')).toHaveValue('记得写正负号');
  });

  it.each(['关键词搜索', '作业订正队列'])('#125 拍照搜题迟到响应在切换到%s后被中断丢弃', async (destination) => {
    let capturedSignal: AbortSignal | undefined;
    let resolveLateImageSearch!: (val: {
      extractedQuery: string;
      extractedSummary: string;
      items: StudentMistakeView[];
    }) => void;
    mockMistakesApi.searchStudentMistakesByImage.mockImplementationOnce(
      (_body: unknown, opts?: { signal?: AbortSignal }) => {
        capturedSignal = opts?.signal;
        return new Promise((resolve) => {
          resolveLateImageSearch = resolve;
        });
      },
    );

    const app = renderStudentApp('/student/mistakes');
    expect(await screen.findByRole('heading', { name: '错题 A：二次方程漏根' })).toBeInTheDocument();

    // 发起拍照搜题（挂起中）
    const photoFile = new File(['img'], 'q.jpg', { type: 'image/jpeg' });
    fireEvent.change(screen.getByLabelText('拍照找同类错题文件选择'), {
      target: { files: [photoFile] },
    });
    expect(await screen.findByRole('button', { name: '取消搜题' })).toBeInTheDocument();
    await waitFor(() => expect(mockMistakesApi.searchStudentMistakesByImage).toHaveBeenCalledTimes(1));

    if (destination === '作业订正队列') {
      await act(async () => {
        await app.router.navigate('/student/mistakes?assignmentId=asgn-1&queue=qr-m-2,qr-m-1');
      });
      expect(await screen.findByText('本次作业订正队列（1 / 2）')).toBeInTheDocument();
    } else {
      fireEvent.change(screen.getByLabelText('搜索错题'), { target: { value: '三角' } });
    }
    expect(capturedSignal?.aborted).toBe(true);
    expect(screen.queryByRole('button', { name: '取消搜题' })).toBeNull();

    // 模拟迟到响应晚到：必须被丢弃，绝不覆盖当前检索模式，也不展示拍照识别结果条
    await act(async () => {
      resolveLateImageSearch({
        extractedQuery: '过期拍照题',
        extractedSummary: '过期拍照识别结果',
        items: [makeMistake('m-late', '迟到的错题')],
      });
    });

    expect(screen.queryByText(/过期拍照识别结果/)).toBeNull();
    if (destination === '作业订正队列') {
      expect(screen.getByRole('heading', { name: '错题 B：三角恒等变换' })).toBeInTheDocument();
      expect(screen.getByText('本次作业订正队列（1 / 2）')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '查看全部错题' }));
      expect(await screen.findByRole('list', { name: '错题目录' })).toBeInTheDocument();
      expect(screen.queryByText(/过期拍照识别结果/)).toBeNull();
    } else {
      expect(screen.getByLabelText('搜索错题')).toHaveValue('三角');
    }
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

  it('回归 R1-P1-3：React.StrictMode 下选择订正照片不触发 blob URL 提前吊销', async () => {
    const revokedUrls: string[] = [];
    let seq = 0;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => `blob:strict-${++seq}`);
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });

    try {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const router = createMemoryRouter(
        [{ path: '/student/mistakes', element: <StudentMistakesPage /> }],
        { initialEntries: ['/student/mistakes'] },
      );
      const view = render(
        <StrictMode>
          <AppProviders client={client}>
            <RouterProvider router={router} />
          </AppProviders>
        </StrictMode>,
      );

      expect(await screen.findByRole('heading', { name: '错题 A：二次方程漏根' })).toBeInTheDocument();
      const photo = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'corr.jpg', {
        type: 'image/jpeg',
      });
      fireEvent.change(screen.getByLabelText('选择订正照片'), { target: { files: [photo] } });

      const preview = (await screen.findByAltText('待上传订正照片预览')) as HTMLImageElement;
      expect(revokedUrls).not.toContain(preview.src);
      view.unmount();
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it('回归 R2-P1-2：学生启发提示校验草稿图 MIME、对齐 4 MiB 压缩上限并限制最多 5 步', async () => {
    mockStudentApi.getMyMistakeHint.mockImplementation(async (_id: string, body: { step?: number }) => ({
      hint: `第 ${body.step} 步思路提示`,
      step: body.step ?? 1,
      remainingQuota: 10 - (body.step ?? 1),
    }));

    renderStudentApp('/student/mistakes');
    expect(await screen.findByRole('heading', { name: '错题 A：二次方程漏根' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /卡住了，给我一点提示/ }));

    // 1. 拒绝非法格式草稿图
    const badFile = new File(['not an image'], 'doc.txt', { type: 'text/plain' });
    fireEvent.change(screen.getByLabelText('上传启发提示草稿图'), {
      target: { files: [badFile] },
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('草稿图仅支持 JPEG、PNG 或 WebP 格式');

    // 2. 上传合法草稿图后，压缩参数 maxBytes 严格为 4 MiB
    const validFile = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'draft.jpg', {
      type: 'image/jpeg',
    });
    fireEvent.change(screen.getByLabelText('上传启发提示草稿图'), {
      target: { files: [validFile] },
    });
    fireEvent.click(screen.getByRole('button', { name: /给我一步提示/ }));
    await waitFor(() => {
      expect(prepareSingleQuestionPhoto).toHaveBeenCalledWith(
        validFile,
        expect.objectContaining({ maxBytes: 4 * 1024 * 1024 }),
      );
    });

    // 3. 连续获取至第 5 步后禁用按钮并展示上限提示
    for (let s = 2; s <= 5; s++) {
      fireEvent.click(await screen.findByRole('button', { name: /再给一步提示/ }));
      expect(await screen.findByText(`第 ${s} 步思路提示`)).toBeInTheDocument();
    }
    const cappedBtn = screen.getByRole('button', { name: /已获取全部 5 步提示/ });
    expect(cappedBtn).toBeDisabled();
    expect(screen.getByText(/已获取全部 5 步提示，请先尝试在下方作答/)).toBeInTheDocument();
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

  it('回归 R1-P1-4：乱序到达的旧 AI 复批快照不覆写更新后的错题收藏与订正状态', async () => {
    const m1Initial = makeMistake('m-1', '错题 A：二次方程漏根', {
      corrected: true,
      correctionCount: 1,
      favorite: false,
      updatedAt: '2026-04-01T01:00:00.000Z',
      corrections: [
        {
          index: 0,
          createdAt: '2026-04-01T01:00:00.000Z',
          answer: '$x=\\pm 1$',
          hasImage: false,
          imageMime: null,
          aiReview: null,
        },
      ],
    });
    const m1FavoritedNewer = {
      ...m1Initial,
      favorite: true,
      updatedAt: '2026-04-01T03:00:00.000Z',
    };
    const m1StaleRecheck = {
      ...m1Initial,
      favorite: false,
      updatedAt: '2026-04-01T02:00:00.000Z',
    };

    mockStudentApi.listMyMistakes.mockResolvedValue([m1Initial]);
    mockStudentApi.patchMyMistake.mockResolvedValueOnce(m1FavoritedNewer);
    let resolveRecheck!: (val: {
      review: {
        verdict: 'correct';
        summary: string;
        missingPoints: string[];
        suggestMastered: boolean;
        checkedAt: string;
      };
      mistake: StudentMistakeView;
    }) => void;
    mockMistakesApi.checkStudentMistakeCorrection.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRecheck = resolve;
        }),
    );

    renderStudentApp('/student/mistakes');
    expect(await screen.findByRole('heading', { name: '错题 A：二次方程漏根' })).toBeInTheDocument();
    const article = screen.getByRole('article');

    // 1. 先触发 AI 复批（请求在途）
    fireEvent.click(within(article).getByRole('button', { name: /AI 复批/ }));
    // 2. 在途期间收藏该题（得到更新时间戳 03:00 的快照）
    fireEvent.click(within(article).getByRole('button', { name: '收藏此错题' }));
    await waitFor(() => expect(mockStudentApi.patchMyMistake).toHaveBeenCalledTimes(1));

    // 3. 乱序迟到的旧复批快照（02:00，favorite=false）到达：不得覆写 03:00 的 favorite=true
    mockStudentApi.listMyMistakes.mockResolvedValue([m1FavoritedNewer]);
    await act(async () => {
      resolveRecheck({
        review: {
          verdict: 'correct',
          summary: '订正正确',
          missingPoints: [],
          suggestMastered: false,
          checkedAt: '2026-04-01T02:00:00.000Z',
        },
        mistake: m1StaleRecheck,
      });
    });

    expect(within(article).getByRole('button', { name: '取消收藏此错题' })).toBeInTheDocument();
  });

  it('UX1-C 五态真掌握：上传错解不归零待复习、未通过复查自评掌握须二次确认、ai_passed 明确标注非教师确认', async () => {
    const wrongCorrected = makeMistake('m-wrong', '错题 W：传错图仍需完善', {
      corrected: true,
      mastered: false,
      correctionCount: 1,
      createdAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
      corrections: [
        {
          index: 0,
          createdAt: new Date(Date.now() - 3600 * 1000).toISOString(),
          answer: '明显错误的步骤',
          hasImage: true,
          imageMime: 'image/jpeg',
          aiReview: {
            verdict: 'wrong',
            summary: '公式套用错误，请重新推导。',
            missingPoints: ['遗漏首项系数不为零'],
            suggestMastered: false,
            model: 'mock',
            checkedAt: new Date(Date.now() - 1800 * 1000).toISOString(),
          },
        },
      ],
    });
    const aiPassed = makeMistake('m-pass', '错题 P：AI 复查通过', {
      corrected: true,
      mastered: false,
      correctionCount: 1,
      createdAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
      corrections: [
        {
          index: 0,
          createdAt: new Date(Date.now() - 3600 * 1000).toISOString(),
          answer: '$x = \\pm 1$',
          hasImage: false,
          imageMime: null,
          aiReview: {
            verdict: 'correct',
            summary: '推导严谨完整。',
            missingPoints: [],
            suggestMastered: true,
            model: 'mock',
            checkedAt: new Date(Date.now() - 1800 * 1000).toISOString(),
          },
        },
      ],
    });

    mockStudentApi.listMyMistakes.mockResolvedValue([wrongCorrected, aiPassed]);
    mockStudentApi.patchMyMistake.mockImplementation(async (id: string, patch: { mastered?: boolean }) => {
      const target = id === 'm-wrong' ? wrongCorrected : aiPassed;
      return { ...target, ...patch, updatedAt: new Date().toISOString() };
    });

    renderStudentApp('/student/mistakes');
    expect(await screen.findByRole('heading', { name: '错题 W：传错图仍需完善' })).toBeInTheDocument();

    // 即使 corrected=true，只要最新 verdict 非通过，归为 needs_revision 且待复习计数绝不归零
    const sheet = screen.getByRole('article');
    expect(sheet).toHaveAttribute('data-learning-state', 'needs_revision');
    expect(within(sheet).getByText('AI 复查仍需完善')).toBeInTheDocument();
    expect(document.querySelector('[data-slot="pending-review-count"]')).toHaveTextContent('1');

    // 切到「待复习」筛选仍保留该题
    fireEvent.click(screen.getByRole('button', { name: '待复习' }));
    const dirList = await screen.findByRole('list', { name: '错题目录' });
    expect(within(dirList).getByText('错题 W：传错图仍需完善')).toBeInTheDocument();

    // 未通过复查时点击「自评已掌握」绝不裸调掌握接口，必须先弹出二次确认提示
    fireEvent.click(within(screen.getByRole('article')).getByRole('button', { name: '自评已掌握' }));
    const confirmDialog = await screen.findByRole('alertdialog');
    expect(
      within(confirmDialog).getByText('尚未通过订正复查，确认先自评为已掌握吗？'),
    ).toBeInTheDocument();
    expect(mockStudentApi.patchMyMistake).not.toHaveBeenCalled();

    // 点取消仍不调用接口
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '先继续订正' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(mockStudentApi.patchMyMistake).not.toHaveBeenCalled();

    // 再次点击并明确确认后才调用掌握接口
    fireEvent.click(within(screen.getByRole('article')).getByRole('button', { name: '自评已掌握' }));
    const confirmDialog2 = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirmDialog2).getByRole('button', { name: '确认自评已掌握' }));
    await waitFor(() => {
      expect(mockStudentApi.patchMyMistake).toHaveBeenCalledWith('m-wrong', { mastered: true });
    });

    // 切回「全部」并打开 ai_passed 题：必须显式标注「AI 复查参考，非教师批改确认」，点「确认已掌握」直接生效
    fireEvent.click(screen.getByRole('button', { name: '全部' }));
    const allList = await screen.findByRole('list', { name: '错题目录' });
    fireEvent.click(within(allList).getByText('错题 P：AI 复查通过'));
    expect(await screen.findByRole('heading', { name: '错题 P：AI 复查通过' })).toBeInTheDocument();

    const passSheet = screen.getByRole('article');
    expect(passSheet).toHaveAttribute('data-learning-state', 'ai_passed');
    expect(within(passSheet).getByText('AI 复查参考，非教师批改确认')).toBeInTheDocument();

    fireEvent.click(within(passSheet).getByRole('button', { name: '确认已掌握' }));
    await waitFor(() => {
      expect(mockStudentApi.patchMyMistake).toHaveBeenCalledWith('m-pass', { mastered: true });
    });
  });

  it('UX1-C 今日复习队列：2 未订正 + 2 到期未掌握 + 2 已掌握 → 精准推荐前 4 道并支持跳过、下一题与退出', async () => {
    const sixDaysAgo = new Date(Date.now() - 6 * 86_400_000).toISOString();
    const fourDaysAgo = new Date(Date.now() - 4 * 86_400_000).toISOString();
    const oneHourAgo = new Date(Date.now() - 3600 * 1000).toISOString();

    const un1 = makeMistake('u-1', '未订正题 1', { createdAt: fourDaysAgo });
    const un2 = makeMistake('u-2', '未订正题 2', { createdAt: oneHourAgo });
    const due1 = makeMistake('d-1', '到期未掌握 1', {
      corrected: true,
      mastered: false,
      createdAt: sixDaysAgo,
      correctionCount: 1,
      corrections: [
        {
          index: 0,
          createdAt: sixDaysAgo,
          answer: 'ok',
          hasImage: false,
          imageMime: null,
          aiReview: {
            verdict: 'correct',
            summary: '正确',
            missingPoints: [],
            suggestMastered: true,
            model: 'mock',
            checkedAt: sixDaysAgo,
          },
        },
      ],
    });
    const due2 = makeMistake('d-2', '到期未掌握 2', {
      corrected: true,
      mastered: false,
      createdAt: fourDaysAgo,
      correctionCount: 1,
      corrections: [
        {
          index: 0,
          createdAt: fourDaysAgo,
          answer: '待查',
          hasImage: false,
          imageMime: null,
          aiReview: null,
        },
      ],
    });
    const mas1 = makeMistake('ms-1', '已掌握题 1', { mastered: true, createdAt: sixDaysAgo });
    const mas2 = makeMistake('ms-2', '已掌握题 2', { mastered: true, createdAt: sixDaysAgo });

    mockStudentApi.listMyMistakes.mockResolvedValue([mas1, due2, un2, mas2, due1, un1]);

    renderStudentApp('/student/mistakes');
    const reviewCard = await screen.findByLabelText('今日建议复习');
    expect(within(reviewCard).getByText('今天建议复习 4 道')).toBeInTheDocument();
    // 绝不做打卡/排行榜施压文案
    expect(reviewCard.textContent).not.toMatch(/连续打卡|排行榜/);

    // 点击唯一普鲁士蓝 CTA 进入专注模式
    fireEvent.click(within(reviewCard).getByRole('button', { name: '开始今日复习（4 道）' }));

    expect(await screen.findByText('第 1 / 4 题')).toBeInTheDocument();
    const focusBar = document.querySelector('[data-slot="today-review-focus-bar"]');
    expect(focusBar).not.toBeNull();
    expect(await screen.findByRole('heading', { name: '未订正题 1' })).toBeInTheDocument();

    // 跳过第 1 题 → 进入第 2 题（未订正题 2）
    fireEvent.click(screen.getByRole('button', { name: '跳过本题' }));
    expect(screen.getByText('第 2 / 4 题')).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: '未订正题 2' })).toBeInTheDocument();

    // 下一题 → 进入第 3 题（到期未掌握 1，6 天优先于 4 天）
    fireEvent.click(within(focusBar as HTMLElement).getByRole('button', { name: '下一题' }));
    expect(screen.getByText('第 3 / 4 题')).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: '到期未掌握 1' })).toBeInTheDocument();

    // 下一题 → 进入第 4 题（到期未掌握 2，绝不含已掌握题）
    fireEvent.click(within(focusBar as HTMLElement).getByRole('button', { name: '下一题' }));
    expect(screen.getByText('第 4 / 4 题')).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: '到期未掌握 2' })).toBeInTheDocument();

    // 退出队列回到全部错题
    fireEvent.click(screen.getByRole('button', { name: '退出队列回到全部错题' }));
    expect(await screen.findByRole('list', { name: '错题目录' })).toBeInTheDocument();
  });

  it('旧成绩条目在手机上直接打开对应错题', async () => {
    mockStudentApi.listMyMistakes.mockResolvedValue([
      makeMistake('other', '另一道题'),
      makeMistake('merged', '合并的题目', { historyResultIds: ['old-result'] }),
    ]);
    renderStudentApp('/student/mistakes?questionResultId=old-result');
    expect(await screen.findByRole('heading', { name: '合并的题目' })).toBeInTheDocument();
  });

  it('UX1-C 本次作业连续订正队列：解析 ?assignmentId=...&queue=...、展示返回成绩单、已订正项可翻看不阻挡继续下一题', async () => {
    const q1Passed = makeMistake('m-q1', '作业第 14 题（已通过）', {
      historyResultIds: ['qr-14'],
      corrected: true,
      correctionCount: 1,
      source: {
        classId: 'cls-1',
        assignmentId: 'asgn-88',
        assignmentTitle: '期中测试卷',
        className: '高一（1）班',
        questionNo: '14',
        questionResultId: 'new-14',
        page: 2,
        showAnswers: true,
      },
      corrections: [
        {
          index: 0,
          createdAt: '2026-04-10T10:00:00.000Z',
          answer: '已订正',
          hasImage: false,
          imageMime: null,
          aiReview: {
            verdict: 'correct',
            summary: '正确',
            missingPoints: [],
            suggestMastered: true,
            model: 'mock',
            checkedAt: '2026-04-10T10:01:00.000Z',
          },
        },
      ],
    });
    const q2Unattempted = makeMistake('m-q2', '作业第 18 题（未订正）', {
      source: {
        classId: 'cls-1',
        assignmentId: 'asgn-88',
        assignmentTitle: '期中测试卷',
        className: '高一（1）班',
        questionNo: '18',
        questionResultId: 'qr-18',
        page: 2,
        showAnswers: true,
      },
    });
    const otherMistake = makeMistake('m-other', '其他作业错题', {
      source: {
        classId: 'cls-1',
        assignmentId: 'asgn-other',
        assignmentTitle: '其他练习',
        className: '高一（1）班',
        questionNo: '3',
        questionResultId: 'qr-other',
        page: 1,
        showAnswers: true,
      },
    });

    mockStudentApi.listMyMistakes.mockResolvedValue([otherMistake, q2Unattempted, q1Passed]);

    const app = renderStudentApp('/student/mistakes?assignmentId=asgn-88&queue=qr-14,qr-18');
    expect(await screen.findByText('本次作业订正队列（1 / 2）')).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: '作业第 14 题（已通过）' })).toBeInTheDocument();

    const backLink = screen.getByRole('link', { name: /本次作业订正 · 返回成绩单/ });
    expect(backLink).toHaveAttribute('href', '/student/assignments/asgn-88');

    // 首题虽已通过，仍可翻看且不阻挡点击「下一题」进入第 2 题
    const queueBar = document.querySelector('[data-slot="assignment-queue-bar"]') as HTMLElement;
    fireEvent.click(within(queueBar).getByRole('button', { name: '下一题' }));
    expect(screen.getByText('本次作业订正队列（2 / 2）')).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: '作业第 18 题（未订正）' })).toBeInTheDocument();

    // 点击「查看全部错题」退出本次作业队列并清理 URL 参数
    fireEvent.click(within(queueBar).getByRole('button', { name: '查看全部错题' }));
    expect(await screen.findByRole('list', { name: '错题目录' })).toBeInTheDocument();
    await waitFor(() => {
      expect(app.router.state.location.search).toBe('');
    });
  });

  it('作业队列标明已跳过题，待 AI 复查计入已处理且使用中性蓝态', async () => {
    const pending = makeMistake('m-1', '待订正题');
    const submitted = makeMistake('m-2', '已交订正题', { corrected: true });
    mockStudentApi.listMyMistakes.mockResolvedValue([pending, submitted]);
    renderStudentApp('/student/mistakes?assignmentId=asgn-1&queue=qr-m-1,qr-m-2');
    expect(await screen.findByText('已处理 1 / 2 题')).toBeInTheDocument();
    const bar = within(document.querySelector<HTMLElement>('[data-slot="assignment-queue-bar"]')!);
    expect(bar.getByRole('button', { name: /待 AI 复查/ })).toHaveClass('bg-[var(--verdict-info-tint)]');
    fireEvent.click(bar.getByRole('button', { name: '跳过本题' }));
    expect(bar.getByText('已处理 1 / 2 题')).toBeInTheDocument();
    expect(bar.getByRole('button', { name: /待 AI 复查/ })).toHaveAttribute('aria-current', 'step');
    fireEvent.click(bar.getByRole('button', { name: /已跳过/ }));
    expect(screen.getByRole('heading', { name: pending.title })).toBeInTheDocument();
  });

  it('UX1-C StudentHintBottomSheet：渲染 <=44dvh 限高与 rounded-t-[8px] 顶角并支持 1→2→3 级渐进启发', async () => {
    mockStudentApi.getMyMistakeHint
      .mockResolvedValueOnce({ hint: '第一步：先移项整理方程。', step: 1, remainingQuota: 5 })
      .mockResolvedValueOnce({ hint: '第二步：注意正负两个平方根。', step: 2, remainingQuota: 4 })
      .mockResolvedValueOnce({ hint: '第三步：回代原方程验根。', step: 3, remainingQuota: 3 });

    renderStudentApp('/student/mistakes');
    expect(await screen.findByRole('heading', { name: '错题 A：二次方程漏根' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /卡住了，给我一点提示/ }));
    const sheet = screen.getByRole('region', { name: '分步启发提示抽屉' });
    expect(sheet.className).toContain('max-h-[44dvh]');
    expect(sheet.className).toContain('rounded-t-[8px]');
    expect(sheet.className).toContain('overflow-y-auto');
    expect(sheet.className).not.toMatch(/rounded-(xl|2xl|3xl)/);

    // 1 → 2 → 3 级渐进解锁
    fireEvent.click(within(sheet).getByRole('button', { name: /给我一步提示/ }));
    expect(await within(sheet).findByText('第一步：先移项整理方程。')).toBeInTheDocument();

    fireEvent.click(within(sheet).getByRole('button', { name: /再给一步提示/ }));
    expect(await within(sheet).findByText('第二步：注意正负两个平方根。')).toBeInTheDocument();

    fireEvent.click(within(sheet).getByRole('button', { name: /再给一步提示/ }));
    expect(await within(sheet).findByText('第三步：回代原方程验根。')).toBeInTheDocument();

    expect(screen.getByText(/剩余提示次数：3/)).toBeInTheDocument();

    // 收起启发抽屉
    fireEvent.click(within(sheet).getByRole('button', { name: '收起启发提示' }));
    expect(screen.queryByRole('region', { name: '分步启发提示抽屉' })).toBeNull();
  });
});
