import { StrictMode } from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RouterProvider, MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';
import { ApiError } from '@/lib/api';
import { TooltipProvider } from '@/components/ui/controls';
import { FileThumbStrip } from '@/components/FileThumbStrip';
import { BatchesPage } from '@/features/batches/BatchesPage';
import { BatchLayout } from '@/features/batches/BatchLayout';
import { SubmissionGradePage } from '@/features/batches/SubmissionGradePage';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
  listBatches: vi.fn(),
  createBatch: vi.fn(),
  getBatch: vi.fn(),
  getBatchStats: vi.fn(),
  listClasses: vi.fn(),
  listProviders: vi.fn(),
  getModelCatalog: vi.fn(),
  discoverModels: vi.fn(),
  listPromptTemplates: vi.fn(),
  listClassStudents: vi.fn(),
  addClassStudents: vi.fn(),
  createSubmission: vi.fn(),
  runSubmission: vi.fn(),
  getSubmission: vi.fn(),
  patchResult: vi.fn(),
  getLastUndoToken: vi.fn(() => null),
  undoResult: vi.fn(),
  regradeResult: vi.fn(),
  splitResult: vi.fn(),
  mergeResults: vi.fn(),
  createQuestionResult: vi.fn(),
  deleteResult: vi.fn(),
  sortPages: vi.fn(),
  updatePassword: vi.fn(),
  updatePrefs: vi.fn(),
  listPapers: vi.fn(),
  listPoolQuestions: vi.fn().mockResolvedValue({ items: [], total: 0 }),
  getPaper: vi.fn(),
  updatePaperQuestion: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
  searchMistakes: vi.fn(),
  updateMistake: vi.fn(),
  bulkMistakes: vi.fn(),
  indexMistake: vi.fn(),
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

const mockAdminApi = vi.hoisted(() => ({
  getOverview: vi.fn(),
  listClasses: vi.fn(),
  listEngines: vi.fn(),
  syncModelCatalog: vi.fn(),
  syncEnginesPricing: vi.fn(),
}));

const mockAssignmentsApi = vi.hoisted(() => ({
  listAssignments: vi.fn(),
}));

vi.mock('@/lib/assignmentsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/assignmentsApi')>();
  return {
    ...actual,
    assignmentsApi: { ...actual.assignmentsApi, ...mockAssignmentsApi },
  };
});

vi.mock('@/lib/adminApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/adminApi')>();
  return {
    ...actual,
    ...mockAdminApi,
    adminApi: { ...actual.adminApi, ...mockAdminApi },
  };
});

function renderAt(path: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createAppRouter([path]);
  return render(
    <AppProviders client={client}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
}

const sampleTeacher = {
  id: 'u1',
  username: 'teacher_li',
  role: 'teacher' as const,
  disabled: false,
  prefs: { locale: 'zh-CN' },
  createdAt: '2026-04-01T00:00:00Z',
};

const sampleBatchDetail = {
  id: 'b1',
  ownerId: 'u1',
  title: '期中数学直批任务',
  classId: null,
  paperId: 'p1',
  providerId: null,
  referenceText: '',
  referenceFiles: [],
  instructions: '',
  published: false,
  showAnswers: false,
  createdAt: '2026-04-01T00:00:00Z',
  paper: { id: 'p1', title: '八年级期中卷', subject: '数学', status: 'done' as const },
  submissions: [
    {
      id: 's1',
      batchId: 'b1',
      studentId: null,
      label: '张三',
      sourceFiles: [{ key: 'k1', mime: 'application/pdf' as const, name: 'zhangsan.pdf', bytes: 1024 }],
      pageCount: 2,
      status: 'done' as const,
      progressText: '',
      error: null,
      totalScore: 4,
      maxScore: 6,
      needsReviewCount: 1,
      exportKey: null,
      createdAt: '2026-04-01T00:00:00Z',
      updatedAt: '2026-04-01T00:00:00Z',
    },
  ],
};

const sampleSubmissionDetail = {
  ...sampleBatchDetail.submissions[0],
  results: [
    {
      id: 'r1',
      submissionId: 's1',
      paperQuestionId: 'pq1',
      orderIndex: 0,
      questionNo: '14',
      page: 1,
      pages: [1],
      anchorY: 320,
      verdict: 'review' as const,
      score: 4,
      maxScore: 6,
      status: 'needs_review' as const,
      studentAnswerLatex: '$x = 2$',
      studentSteps: [],
      stepScores: [],
      stepScoresOverridden: false,
      errorTag: null,
      comment: '字迹略浅需确认',
      wrongExcerptLatex: null,
      teacherOverridden: false,
      aiMeta: { model: 'gpt-5', durationMs: 1200, inputTokens: 800, outputTokens: 200 },
      updatedAt: '2026-04-01T00:00:00Z',
      paperQuestion: {
        id: 'pq1',
        paperId: 'p1',
        ownerId: 'u1',
        orderIndex: 0,
        no: '14',
        kind: 'written' as const,
        maxScore: 6,
        stemLatex: '计算 $\\sqrt{4}$ 的值',
        optionsJson: [],
        answerLatex: '2',
        analysisLatex: '算术平方根非负',
        figureSvg: null,
        figureTikz: null,
        figureCaption: null,
        knowledgePoints: ['二次根式'],
        normalizedText: '',
        embedding: null,
        createdAt: '2026-04-01T00:00:00Z',
        updatedAt: '2026-04-01T00:00:00Z',
      },
    },
  ],
};

describe('工作台端到端交互测试', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.listProviders.mockResolvedValue([]);
    mockApi.getModelCatalog.mockResolvedValue({
      source: 'models_dev',
      sourceUrl: 'https://models.dev/api.json',
      updatedAt: '2026-04-10T08:00:00.000Z',
      modelCount: 0,
      fallbackUsed: false,
      entries: [],
    });
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.getBatch.mockResolvedValue(sampleBatchDetail);
    mockApi.getBatchStats.mockResolvedValue([]);
    mockAssignmentsApi.listAssignments.mockResolvedValue([]);
    mockApi.getSubmission.mockResolvedValue(sampleSubmissionDetail);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.listTopics.mockResolvedValue([]);
  });

  it('登录页支持学生登录后进入学生端，且密码错误 401 不触发“登录已失效”', async () => {
    mockApi.me.mockRejectedValueOnce(new ApiError(401, '请登录'));
    mockApi.login.mockRejectedValueOnce(new ApiError(401, '用户名或密码错误', true));

    renderAt('/login');
    fireEvent.change(await screen.findByLabelText('用户名'), { target: { value: 'teacher_li' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'wrong-pass-123' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));

    expect(await screen.findByText('用户名或密码错误')).toBeInTheDocument();
    expect(screen.queryByText(/登录已失效/)).toBeNull();

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as typeof fetch;
    try {
      const sampleStudent = {
        id: 'stu-login-1',
        username: 'student_01',
        role: 'student' as const,
        disabled: false,
        prefs: { locale: 'zh-CN' },
        createdAt: '2026-04-01T00:00:00Z',
      };
      mockApi.me.mockResolvedValue(sampleStudent);
      mockApi.login.mockResolvedValueOnce(sampleStudent);

      fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'student_01' } });
      fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'student-pass-1234' } });
      fireEvent.click(screen.getByRole('button', { name: '登录' }));

      expect(await screen.findByRole('heading', { name: '我的作业' })).toBeInTheDocument();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('双栏秒改核对台：1 键标为满分即时调用 PATCH /results/:id，单题重批冻结目标 resultId', async () => {
    mockApi.patchResult.mockResolvedValueOnce({
      ...sampleSubmissionDetail.results[0],
      verdict: 'correct',
      score: 6,
      status: 'ok',
      teacherOverridden: true,
    });
    mockApi.regradeResult.mockResolvedValueOnce({
      ...sampleSubmissionDetail.results[0],
      status: 'regrading',
    });

    renderAt('/batches/b1/submissions/s1');
    expect(await screen.findByText('第 14 题')).toBeInTheDocument();

    // verdict 为 review 时不显示“确认无误”直接消待核按钮，引导先定分
    expect(screen.queryByRole('button', { name: '确认无误' })).toBeNull();

    // 1 键点击满分，无需填写任何 evidence 或 BlindReadLock
    fireEvent.click(screen.getByRole('button', { name: /满分/ }));
    await waitFor(() => {
      expect(mockApi.patchResult).toHaveBeenCalledWith('r1', { verdict: 'correct', score: 6 });
    });

    // 主按钮一键直点立即触发无 body 单题重批，不弹确认框
    fireEvent.click(screen.getByRole('button', { name: /AI 重批此题/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => {
      expect(mockApi.regradeResult).toHaveBeenCalledWith('r1');
    });
  });

  it('新建任务：固定 Footer 提交、空标题聚焦行内错误，服务端失败保留弹窗与输入', async () => {
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.createBatch.mockRejectedValue(new ApiError(500, '服务端暂时不可用'));
    renderAt('/batches');

    fireEvent.click(await screen.findByRole('button', { name: '新建作业' }));
    const dialog = await screen.findByRole('dialog');
    const submit = within(dialog).getByRole('button', { name: '创建并进入阅卷' });
    expect(submit).toHaveAttribute('form', 'create-batch-form');
    expect(dialog.querySelector('form#create-batch-form')).not.toBeNull();

    fireEvent.click(submit);
    expect(await within(dialog).findByText('请填写任务标题')).toBeInTheDocument();
    expect(mockApi.createBatch).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(document.getElementById('create-batch-title')));

    fireEvent.change(screen.getByLabelText(/任务标题/), { target: { value: '八年级数学周测' } });
    fireEvent.click(submit);
    const serverError = await within(dialog).findByText('服务端暂时不可用');
    expect(serverError.closest('[data-slot="dialog-footer"]')).not.toBeNull();
    expect(screen.getByLabelText(/任务标题/)).toHaveValue('八年级数学周测');
    expect(screen.getByRole('dialog')).toBe(dialog);
  });

  it('新建任务在同一帧连续 submit 也只创建一个批次', async () => {
    let rejectCreate!: (reason?: unknown) => void;
    mockApi.createBatch.mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejectCreate = reject;
        }),
    );
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    renderAt('/batches');
    fireEvent.click(await screen.findByRole('button', { name: '新建作业' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/任务标题/), { target: { value: '同帧防重复任务' } });
    const form = dialog.querySelector('form#create-batch-form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(mockApi.createBatch).toHaveBeenCalledTimes(1));
    rejectCreate(new Error('测试中止'));
    expect(await within(dialog).findByText('测试中止')).toBeInTheDocument();
  });

  it('阅卷快捷键在 Radix 菜单打开时绝不后台改分', async () => {
    renderAt('/batches/b1/submissions/s1');
    expect(await screen.findByText('第 14 题')).toBeInTheDocument();
    const exportButton = screen.getByRole('button', { name: /批注 PDF/ });
    fireEvent.keyDown(exportButton, { key: 'Enter' });
    expect(await screen.findByRole('menu')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'c' });
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    fireEvent.keyDown(window, { key: 'w' });
    // onMutate 会异步 cancelQueries：必须等最终请求落定，不能只靠按 C 后的瞬时断言。
    await waitFor(() => expect(mockApi.patchResult).toHaveBeenCalledTimes(1));
    expect(mockApi.patchResult).toHaveBeenCalledWith('r1', { verdict: 'wrong', score: 0 });
  });

  it('双题键盘流：首尾边界鼠标往返不留脏锁、真实焦点盲改 W/C/]/[ 可用、下拉隔离与得分框内 Alt+↓ 同步焦点保存新题', async () => {
    const second = {
      ...sampleSubmissionDetail.results[0],
      id: 'r2',
      questionNo: '15',
      page: 2,
      pages: [2],
      status: 'ok' as const,
      verdict: 'correct' as const,
      score: 6,
    };
    const sub2Summary = {
      ...sampleBatchDetail.submissions[0],
      id: 's2',
      label: '李四',
      needsReviewCount: 0,
    };
    const sub1Detail = {
      ...sampleSubmissionDetail,
      results: [sampleSubmissionDetail.results[0], second],
    };
    const sub2Detail = {
      ...sub2Summary,
      results: [{ ...second, id: 'r-s2-1', submissionId: 's2', questionNo: '1', page: 1, pages: [1] }],
    };
    mockApi.getBatch.mockResolvedValue({
      ...sampleBatchDetail,
      submissions: [sampleBatchDetail.submissions[0], sub2Summary],
    });
    mockApi.getSubmission.mockImplementation(async (subId: string) =>
      subId === 's2' ? sub2Detail : sub1Detail,
    );
    mockApi.patchResult
      .mockResolvedValueOnce({ ...second, verdict: 'wrong', score: 0 })
      .mockResolvedValueOnce({ ...second, verdict: 'correct', score: 6 })
      .mockResolvedValueOnce({ ...second, verdict: 'partial', score: 3 });

    const activeTarget = () => document.activeElement ?? document.body;

    render(
      <MemoryRouter initialEntries={['/batches/b1/submissions/s1']}>
        <AppProviders client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <Routes>
            <Route path="/batches/:batchId" element={<BatchLayout />}>
              <Route path="submissions/:submissionId" element={<SubmissionGradePage />} />
            </Route>
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: '整卷列表' }));
    const scoreInput14 = await screen.findByLabelText('第 14 题得分');
    const scoreInput15 = screen.getByLabelText('第 15 题得分');

    // (a1) 首题边界（得分框按 Alt+↑）失焦后经鼠标切走再切回，绝不残留脏锁抢焦点
    scoreInput14.focus();
    fireEvent.keyDown(scoreInput14, { key: 'ArrowUp', altKey: true });
    scoreInput14.blur();
    fireEvent.click(screen.getByText('第 15 题'));
    expect(await screen.findByAltText('原卷第 2 页')).toBeInTheDocument();
    fireEvent.click(screen.getByText('第 14 题'));
    expect(await screen.findByAltText('原卷第 1 页')).toBeInTheDocument();
    expect(scoreInput14).not.toHaveFocus();

    // (a2) 末题边界（得分框按 Alt+↓）失焦后经鼠标切走再切回，同样绝不残留脏锁抢焦点
    fireEvent.click(screen.getByText('第 15 题'));
    expect(await screen.findByAltText('原卷第 2 页')).toBeInTheDocument();
    scoreInput15.focus();
    fireEvent.keyDown(scoreInput15, { key: 'ArrowDown', altKey: true });
    scoreInput15.blur();
    fireEvent.click(screen.getByText('第 14 题'));
    expect(await screen.findByAltText('原卷第 1 页')).toBeInTheDocument();
    fireEvent.click(screen.getByText('第 15 题'));
    expect(await screen.findByAltText('原卷第 2 页')).toBeInTheDocument();
    expect(scoreInput15).not.toHaveFocus();

    // 回到首题非输入态，验证真实焦点下的 Alt+↓ + W / C / ] / [ 完整盲改流
    fireEvent.click(screen.getByText('第 14 题'));
    expect(await screen.findByAltText('原卷第 1 页')).toBeInTheDocument();
    fireEvent.keyDown(activeTarget(), { key: 'ArrowDown', altKey: true });
    expect(await screen.findByAltText('原卷第 2 页')).toBeInTheDocument();
    expect(scoreInput15).not.toHaveFocus();

    fireEvent.keyDown(activeTarget(), { key: 'w' });
    await waitFor(() =>
      expect(mockApi.patchResult).toHaveBeenNthCalledWith(1, 'r2', { verdict: 'wrong', score: 0 }),
    );
    fireEvent.keyDown(activeTarget(), { key: 'c' });
    await waitFor(() =>
      expect(mockApi.patchResult).toHaveBeenNthCalledWith(2, 'r2', { verdict: 'correct', score: 6 }),
    );

    // 真实焦点下按 ] 切到下一份答卷（李四），再按 [ 切回张三
    fireEvent.keyDown(activeTarget(), { key: ']' });
    expect(await screen.findByText('李四')).toBeInTheDocument();
    fireEvent.keyDown(activeTarget(), { key: '[' });
    expect(await screen.findByText('张三')).toBeInTheDocument();
    const scoreInput14Again = await screen.findByLabelText('第 14 题得分');
    const scoreInput15Again = screen.getByLabelText('第 15 题得分');
    expect(await screen.findByAltText('原卷第 1 页')).toBeInTheDocument();

    // (c) 焦点在「错因标签」下拉触发器（role="combobox"）时按 Alt+↓ 交给下拉控件，不切到第 15 题
    const errorTagSelect = screen.getAllByRole('combobox', { name: '错因标签' })[0];
    errorTagSelect.focus();
    fireEvent.keyDown(errorTagSelect, { key: 'ArrowDown', altKey: true });
    expect(screen.getByAltText('原卷第 1 页')).toBeInTheDocument();
    if (screen.queryByRole('listbox')) {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    }

    // (b) 焦点在得分框内：单键 c/w 不触发改分；Alt+↓ 切到第 15 题并同步聚焦新题得分框，Enter 只保存 r2
    scoreInput14Again.focus();
    fireEvent.keyDown(scoreInput14Again, { key: 'c' });
    fireEvent.keyDown(scoreInput14Again, { key: 'w' });
    fireEvent.keyDown(scoreInput14Again, { key: 'ArrowDown', altKey: true });
    expect(await screen.findByAltText('原卷第 2 页')).toBeInTheDocument();
    await waitFor(() => expect(scoreInput15Again).toHaveFocus());
    fireEvent.change(scoreInput15Again, { target: { value: '3' } });
    fireEvent.keyDown(scoreInput15Again, { key: 'Enter' });
    await waitFor(() =>
      expect(mockApi.patchResult).toHaveBeenNthCalledWith(3, 'r2', { score: 3 }),
    );
    expect(mockApi.patchResult).toHaveBeenCalledTimes(3);
    expect(mockApi.patchResult).not.toHaveBeenCalledWith('r1', expect.anything());
  });

  it('命令面板不会叠开在其它模态框上，且可用 Ctrl+K 自行关闭', async () => {
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    renderAt('/batches');
    fireEvent.click(await screen.findByRole('button', { name: '新建作业' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(screen.queryByPlaceholderText(/输入页面或命令/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(await screen.findByPlaceholderText(/输入页面或命令/)).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    await waitFor(() => expect(screen.queryByPlaceholderText(/输入页面或命令/)).toBeNull());
  });

  it('三端壳层分野：管理员端侧栏折叠/展开焦点衔接，教师端轻顶栏（含试卷库与错题视图切换）与审卷/校题 100% 全屏无壳态', async () => {
    const previousWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
    try {
      // 1. 管理员端唯一保留 228px 可折叠左侧栏，手动折叠与展开后焦点落到新按钮
      mockApi.me.mockResolvedValue({ ...sampleTeacher, role: 'admin', username: 'sys_admin' });
      mockAdminApi.getOverview.mockResolvedValue({
        users: { total: 3, admins: 1, teachers: 1, students: 1, active: 3, disabled: 0 },
        engines: { total: 1, shared: 1, private: 0, byKind: { 'openai-responses': 1 } },
        teaching: { classes: 1, papers: 1, batches: 1, assignments: 0, submissions: 2, mistakes: 1 },
        usage: { totalTokens: 1000, estimatedCostUsd: 0.01 },
        brand: { name: '唯智学鉴工坊', mark: '唯', slogan: '错题有章法，学习更轻松', subtitle: '' },
      });
      mockAdminApi.listEngines.mockResolvedValue([]);
      mockAdminApi.listClasses.mockResolvedValue([]);
      const adminView = renderAt('/admin/overview');
      const collapse = await screen.findByRole('button', { name: '折叠侧边栏' });
      expect(screen.getByRole('complementary')).toBeInTheDocument();
      fireEvent.click(collapse);
      const expand = await screen.findByRole('button', { name: '展开侧边栏' });
      await waitFor(() => expect(expand).toHaveFocus());
      expect(screen.getByRole('button', { name: '进入教学视图' })).toBeInTheDocument();
      fireEvent.click(expand);
      const collapseAgain = await screen.findByRole('button', { name: '折叠侧边栏' });
      await waitFor(() => expect(collapseAgain).toHaveFocus());
      adminView.unmount();

      // 2. 教师端案头态：废除左侧栏，仅题库和试卷共享二级切换
      mockApi.me.mockResolvedValue(sampleTeacher);
      mockApi.listBatches.mockResolvedValue([]);
      mockApi.listClasses.mockResolvedValue([]);
      mockApi.listPapers.mockResolvedValue([]);
      mockApi.listMistakes.mockResolvedValue([]);
      const deskView = renderAt('/papers');
      expect(await screen.findByRole('navigation', { name: '教师端主导航' })).toBeInTheDocument();
      expect(screen.queryByRole('complementary')).toBeNull();
      expect(screen.queryByRole('button', { name: '折叠侧边栏' })).toBeNull();
      expect(document.querySelector('[data-slot="teacher-desk-bar"]')).not.toBeNull();
      expect(screen.getByRole('link', { name: '题库与组卷' })).toHaveAttribute('aria-current', 'page');
      expect(screen.getByRole('link', { name: '题库' })).toHaveAttribute('aria-current', 'page');
      fireEvent.click(screen.getByRole('link', { name: '试卷' }));
      expect(await screen.findByRole('heading', { name: '试卷' })).toBeInTheDocument();
      expect(screen.getByRole('link', { name: '试卷' })).toHaveAttribute('aria-current', 'page');
      const library = screen.getByRole('navigation', { name: '题库与试卷子导航' });
      expect(within(library).getAllByRole('link').map((link) => link.textContent)).toEqual(['题库', '试卷']);
      const nav = within(screen.getByRole('navigation', { name: '教师端主导航' }));
      const report = nav.getByRole('link', { name: '讲评报告' });
      const history = nav.getByRole('link', { name: '历史错题本' });
      expect(report).toHaveAttribute('href', '/mistakes?view=report');
      expect(history).toHaveAttribute('href', '/mistakes?view=history');
      fireEvent.click(report);
      await waitFor(() => expect(report).toHaveAttribute('aria-current', 'page'));
      expect(history).not.toHaveAttribute('aria-current');
      expect(library).not.toBeInTheDocument();
      fireEvent.click(history);
      await waitFor(() => expect(history).toHaveAttribute('aria-current', 'page'));
      expect(report).not.toHaveAttribute('aria-current');
      expect(screen.queryByRole('navigation', { name: '题库与试卷子导航' })).toBeNull();
      expect(screen.getByRole('button', { name: '快捷跳转' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '快捷键速查' })).toBeInTheDocument();
      deskView.unmount();

      // 3. 教师端双栏审卷与试卷校对页：单一 JSX 树进出 100% 全屏无壳专注态时绝不卸载 BatchLayout 重连 EventSource
      const origEventSource = globalThis.EventSource;
      const createdStreams: Array<{ url: string; closed: boolean }> = [];
      class MockEventSource {
        url: string;
        closed = false;
        onopen: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor(url: string) {
          this.url = url;
          createdStreams.push(this);
        }
        addEventListener() {}
        removeEventListener() {}
        close() {
          this.closed = true;
        }
      }
      globalThis.EventSource = MockEventSource as unknown as typeof EventSource;
      try {
        const sseClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const sseRouter = createAppRouter(['/batches/b1']);
        const sseView = render(
          <AppProviders client={sseClient}>
            <RouterProvider router={sseRouter} />
          </AppProviders>,
        );
        expect(await screen.findByText('期中数学直批任务')).toBeInTheDocument();
        expect(document.querySelector('[data-slot="teacher-desk-bar"]')).not.toBeNull();
        expect(createdStreams).toHaveLength(1);
        expect(createdStreams[0].closed).toBe(false);

        // 进入双栏审卷全屏无壳态：顶栏消失，命令面板仍可唤起，且 BatchLayout 未卸载（EventSource 仍仅 1 条未断开）
        await act(async () => {
          await sseRouter.navigate('/batches/b1/submissions/s1');
        });
        expect(await screen.findByText('第 14 题')).toBeInTheDocument();
        expect(document.querySelector('[data-slot="teacher-desk-bar"]')).toBeNull();
        expect(screen.queryByRole('navigation', { name: '教师端主导航' })).toBeNull();
        expect(createdStreams).toHaveLength(1);
        expect(createdStreams[0].closed).toBe(false);

        fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
        expect(await screen.findByPlaceholderText(/输入页面或命令/)).toBeInTheDocument();
        fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
        await waitFor(() => expect(screen.queryByPlaceholderText(/输入页面或命令/)).toBeNull());

        // 返回批次详情案头态：顶栏恢复，BatchLayout 依旧未卸载重连
        await act(async () => {
          await sseRouter.navigate('/batches/b1');
        });
        expect(await screen.findByText('期中数学直批任务')).toBeInTheDocument();
        expect(document.querySelector('[data-slot="teacher-desk-bar"]')).not.toBeNull();
        expect(createdStreams).toHaveLength(1);
        expect(createdStreams[0].closed).toBe(false);
        sseView.unmount();
      } finally {
        globalThis.EventSource = origEventSource;
      }

      mockApi.getPaper.mockResolvedValueOnce({
        id: 'p-focus',
        ownerId: 'u1',
        title: '全屏校题专注卷',
        subject: '数学',
        sourceFiles: [{ key: 'k', mime: 'application/pdf', name: 'exam.pdf', bytes: 100 }],
        answerFiles: [],
        pageCount: 1,
        status: 'done',
        progressText: '',
        error: null,
        fullLatex: '\\documentclass{article}',
        createdAt: '2026-04-01T00:00:00Z',
        updatedAt: '2026-04-01T00:00:00Z',
        questions: [],
      });
      const paperFocusView = renderAt('/papers/p-focus');
      expect(await screen.findByText('全屏校题专注卷')).toBeInTheDocument();
      expect(document.querySelector('[data-slot="teacher-desk-bar"]')).toBeNull();
      paperFocusView.unmount();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
    }
  });

  it('双栏核对台：跨批次 URL 不匹配时明确阻断显示，不渲染错误上下文', async () => {
    mockApi.getSubmission.mockResolvedValueOnce({
      ...sampleSubmissionDetail,
      batchId: 'other_batch',
    });

    renderAt('/batches/b1/submissions/s1');
    expect(await screen.findByText('答卷不属于当前阅卷任务')).toBeInTheDocument();
  });

  it('独立试卷 LaTeX 校对台：渲染重绘 SVG 与 LaTeX 并保存单题修改', async () => {
    mockApi.getPaper.mockResolvedValue({
      id: 'p1',
      ownerId: 'u1',
      title: '八年级期中卷',
      subject: '数学',
      sourceFiles: [{ key: 'k', mime: 'application/pdf', name: 'exam.pdf', bytes: 100 }],
      answerFiles: [],
      pageCount: 1,
      status: 'done',
      progressText: '',
      error: null,
      fullLatex: '\\documentclass{article}',
      createdAt: '2026-04-01T00:00:00Z',
      updatedAt: '2026-04-01T00:00:00Z',
      questions: [
        {
          ...sampleSubmissionDetail.results[0].paperQuestion!,
          figureSvg: '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="30"/></svg>',
        },
      ],
    });
    mockApi.updatePaperQuestion.mockResolvedValueOnce(sampleSubmissionDetail.results[0].paperQuestion);

    renderAt('/papers/p1');
    expect(await screen.findByText('八年级期中卷')).toBeInTheDocument();
    expect(document.querySelector('svg circle')).not.toBeNull();

    // 修改题号与满分后再保存，验证仅提交脏字段与乐观锁时间戳
    fireEvent.change(screen.getByLabelText('题号'), { target: { value: '15' } });
    fireEvent.change(screen.getByLabelText('满分'), { target: { value: '8' } });
    fireEvent.click(screen.getByRole('button', { name: '保存本题' }));
    await waitFor(() => {
      expect(mockApi.updatePaperQuestion).toHaveBeenCalledWith(
        'pq1',
        expect.objectContaining({ no: '15', maxScore: 8 }),
      );
    });
  });

  it('错题本：正文编辑中点击收藏不覆写草稿，支持向量索引匹配 Top-3 原题一键归并', async () => {
    const m1 = {
      id: 'm1',
      ownerId: 'u1',
      questionResultId: null,
      paperQuestionId: null,
      title: '二次根式易错题',
      stemLatex: '化简 $\\sqrt{a^2}$',
      studentWrongLatex: '$a$',
      analysisLatex: '忘记加绝对值',
      figureSvg: null,
      topicIds: [],
      favorite: false,
      corrections: [],
      normalizedText: '',
      embedding: null,
      createdAt: '2026-04-01T00:00:00Z',
      updatedAt: '2026-04-01T00:00:00Z',
    };
    const m2 = { ...m1, id: 'm2', title: '另一道错题', stemLatex: '$x + 1$' };
    mockApi.listMistakes.mockResolvedValue([m1, m2]);
    mockApi.updateMistake.mockResolvedValue({ ...m1, favorite: true });
    mockApi.indexMistake.mockResolvedValueOnce({
      mistake: m1,
      candidates: [sampleSubmissionDetail.results[0].paperQuestion!],
    });

    renderAt('/mistakes');
    expect(await screen.findByRole('heading', { name: '二次根式易错题' })).toBeInTheDocument();
    const list = screen.getByRole('list', { name: '错题列表' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    const m1Button = within(items[0]).getByRole('button', { name: '二次根式易错题' });
    expect(m1Button).toHaveAttribute('aria-current', 'true');
    expect(m1Button).not.toHaveAttribute('aria-pressed');
    expect(m1Button).toHaveClass('focus-visible:ring-2');
    expect(m1Button.querySelector('div, p')).toBeNull();
    expect(m1Button.querySelector('.line-clamp-2')).not.toHaveClass('block');
    // 直接点击 li 的 padding/空白区域也应选中，而不是只有文字按钮可点。
    fireEvent.click(items[1]);
    expect(await screen.findByRole('heading', { name: '另一道错题' })).toBeInTheDocument();
    fireEvent.click(m1Button);
    expect(await screen.findByRole('heading', { name: '二次根式易错题' })).toBeInTheDocument();

    // 进入编辑并修改标题，随后点“收藏”——编辑框草稿必须保留不被关闭
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const titleInput = screen.getByLabelText('编辑错题标题') as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: '我的未保存新标题' } });
    fireEvent.click(screen.getByRole('button', { name: '收藏' }));

    await waitFor(() => {
      expect(mockApi.updateMistake).toHaveBeenCalledWith('m1', { favorite: true });
    });
    expect((screen.getByLabelText('编辑错题标题') as HTMLInputElement).value).toBe('我的未保存新标题');

    // 查相似题库原题并展示相似原题候选（直接消费 PaperQuestion[] 真实契约，零工程词）
    fireEvent.click(screen.getByRole('button', { name: /查相似题库原题/ }));
    expect(await screen.findByText(/相似 #1/)).toBeInTheDocument();
  });

  it('FileThumbStrip 在 StrictMode 下成对创建与撤销 ObjectURL 且渲染有效图片地址', () => {
    const created: string[] = [];
    const revoked: string[] = [];
    let seq = 1;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => {
      const u = `blob:test-${seq++}`;
      created.push(u);
      return u;
    });
    URL.revokeObjectURL = vi.fn((u: string) => {
      revoked.push(u);
    });
    try {
      const f1 = new File([new Uint8Array([137, 80, 78, 71])], 'p1.png', { type: 'image/png' });
      const f2 = new File([new Uint8Array([137, 80, 78, 71])], 'p2.png', { type: 'image/png' });
      const { rerender, unmount } = render(
        <StrictMode>
          <TooltipProvider>
            <FileThumbStrip files={[f1, f2]} onMove={() => {}} />
          </TooltipProvider>
        </StrictMode>,
      );
      const img = screen.getByAltText('第 1 页') as HTMLImageElement;
      expect(img.src).toMatch(/^blob:test-/);
      // 当前显示中的 URL 绝不能在已撤销列表中
      expect(revoked).not.toContain(img.src);
      const createdBeforeReorder = created.length;
      // 纯重排 [f1, f2] -> [f2, f1] 绝不重新创建或撤销 ObjectURL，实现真正零闪烁
      rerender(
        <StrictMode>
          <TooltipProvider>
            <FileThumbStrip files={[f2, f1]} onMove={() => {}} />
          </TooltipProvider>
        </StrictMode>,
      );
      expect(created.length).toBe(createdBeforeReorder);
      unmount();
      // 卸载后所有创建的 URL 100% 配对释放
      expect(revoked).toEqual(created);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it('班级模式强制合卷发现不同学生文件名时必须冲突阻断，不自动绑定到首文件学生', async () => {
    mockApi.getBatch.mockResolvedValue({
      ...sampleBatchDetail,
      classId: 'cls1',
      submissions: [],
    });
    mockApi.listClassStudents.mockResolvedValue([
      { id: 'stu_a', username: 'alice', role: 'student', disabled: false, prefs: { locale: 'zh-CN' }, createdAt: '2026-04-01T00:00:00Z' },
      { id: 'stu_b', username: 'bob', role: 'student', disabled: false, prefs: { locale: 'zh-CN' }, createdAt: '2026-04-01T00:00:00Z' },
    ]);

    const { container } = renderAt('/batches/b1');
    expect(await screen.findByText('期中数学直批任务')).toBeInTheDocument();
    await waitFor(() => expect(mockApi.listClassStudents).toHaveBeenCalledWith('cls1'));

    const inputs = container.querySelectorAll('input[type="file"]');
    const singleInput = inputs[0] as HTMLInputElement;
    const fAlice = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'alice.jpg', { type: 'image/jpeg' });
    const fBob = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'bob.jpg', { type: 'image/jpeg' });
    fireEvent.change(singleInput, { target: { files: [fAlice, fBob] } });

    expect(await screen.findByText(/包含不同学生的文件（alice、bob）/)).toBeInTheDocument();
    const confirmBtn = screen.getByRole('button', { name: /确认上传并自动批改/ }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
  });

  it('首次上传明确拒收后经合并-调序-拆分-剔除 A-仅重传 B 成功，失败池精确保留 A 且不残留 B', async () => {
    mockApi.getBatch.mockResolvedValue({
      ...sampleBatchDetail,
      classId: null,
      submissions: [],
    });
    // 第一轮 A、B 均失败；第二轮仅上传 B 成功
    mockApi.createSubmission
      .mockRejectedValueOnce(new ApiError(422, '答卷 A 校验失败'))
      .mockRejectedValueOnce(new ApiError(422, '答卷 B 校验失败'))
      .mockResolvedValueOnce(sampleBatchDetail.submissions[0]);

    const { container } = renderAt('/batches/b1');
    expect(await screen.findByText('期中数学直批任务')).toBeInTheDocument();

    const inputs = container.querySelectorAll('input[type="file"]');
    const multiInput = inputs[1] as HTMLInputElement;
    const fA = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'paperA.jpg', { type: 'image/jpeg' });
    const fB = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'paperB.jpg', { type: 'image/jpeg' });
    fireEvent.change(multiInput, { target: { files: [fA, fB] } });

    // 第一轮提交 A 和 B，双双失败
    fireEvent.click(await screen.findByRole('button', { name: /确认上传并自动批改（2 份）/ }));
    expect(await screen.findByRole('button', { name: /重试失败项（2）/ })).toBeInTheDocument();

    // 重试 -> 合并 -> 调序 (B 在前, A 在后) -> 拆分 -> 移除 A -> 仅提交 B 成功
    fireEvent.click(screen.getByRole('button', { name: /重试失败项（2）/ }));
    fireEvent.click(await screen.findByRole('button', { name: '合并为 1 份整卷' }));
    const moveRightBtns = await screen.findAllByRole('button', { name: '往后移一页' });
    fireEvent.click(moveRightBtns[0]); // 把第 1 页 A 移到后面 -> [B, A]
    fireEvent.click(screen.getByRole('button', { name: '逐文件拆分' }));
    const removeBtns = screen.getAllByRole('button', { name: '移除' });
    fireEvent.click(removeBtns[1]); // 移除第 2 行（paperA.jpg）
    fireEvent.click(screen.getByRole('button', { name: /确认上传并自动批改（1 份）/ }));

    await waitFor(() => {
      expect(mockApi.createSubmission).toHaveBeenCalledTimes(3);
      expect(mockApi.createSubmission.mock.calls[2][1].label).toBe('paperB');
    });
    // 剩余失败池必须只剩 1 份且是 paperA
    const retryRemainingBtn = await screen.findByRole('button', { name: /重试失败项（1）/ });
    fireEvent.click(retryRemainingBtn);
    expect((await screen.findAllByText('paperA.jpg')).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText('paperB.jpg')).not.toBeInTheDocument();
  });

  it('快速整卷直批第二步失败后重试若 getBatch 遇临时 500 异常，保留旧 batchId 且绝不新建空批次', async () => {
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.listProviders.mockResolvedValue([]);
    mockApi.getModelCatalog.mockResolvedValue({
      source: 'models_dev',
      sourceUrl: 'https://models.dev/api.json',
      updatedAt: '2026-04-10T08:00:00.000Z',
      modelCount: 0,
      fallbackUsed: false,
      entries: [],
    });
    mockApi.createBatch.mockResolvedValueOnce({ ...sampleBatchDetail, id: 'b-quick-1', classId: null });
    mockApi.createSubmission
      .mockRejectedValueOnce(new ApiError(503, '队列暂不可用'))
      .mockResolvedValueOnce({ ...sampleBatchDetail.submissions[0], id: 's-quick-1', batchId: 'b-quick-1' });
    // 第一次重试 getBatch 临时 500；第二次重试查到 failed 答卷但 runSubmission 报 404（绝不能误清空 batchId 重建空批！）；第三次恢复返回空列表提交成功
    mockApi.getBatch
      .mockRejectedValueOnce(new ApiError(500, '网络瞬断'))
      .mockImplementationOnce(async () => ({
        ...sampleBatchDetail,
        id: 'b-quick-1',
        classId: null,
        submissions: [
          {
            ...sampleBatchDetail.submissions[0],
            requestId: mockApi.createSubmission.mock.calls[0][1].requestId,
            id: 's-gone',
            label: sampleBatchDetail.title,
            status: 'failed',
          },
        ],
      }))
      .mockResolvedValueOnce({ ...sampleBatchDetail, id: 'b-quick-1', classId: null, submissions: [] });
    mockApi.runSubmission.mockRejectedValueOnce(new ApiError(404, '答卷已被删除'));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <MemoryRouter initialEntries={['/batches']}>
        <AppProviders client={client}>
          <BatchesPage />
        </AppProviders>
      </MemoryRouter>,
    );
    expect(await screen.findByLabelText('选择整套试卷文件')).toBeInTheDocument();

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const f1 = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'exam.jpg', { type: 'image/jpeg' });
    fireEvent.change(fileInput, { target: { files: [f1] } });

    const submitBtn = await screen.findByRole('button', { name: /立即整卷批改/ });
    fireEvent.change(screen.getByPlaceholderText('例如：八年级数学期中卷'), {
      target: { value: sampleBatchDetail.title },
    });
    // 第 1 次点击：createBatch 成功，createSubmission 503 失败
    fireEvent.click(submitBtn);
    await waitFor(() => expect(mockApi.createBatch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockApi.createSubmission).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(submitBtn).not.toBeDisabled());

    expect(mockApi.createBatch.mock.calls[0][0].requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(mockApi.createSubmission.mock.calls[0][1].requestId).toMatch(/^[0-9a-f-]{36}$/);

    // 第 2 次点击（重试）：getBatch 500 临时错误 -> 绝不能调用 createBatch 新建空批次
    fireEvent.click(submitBtn);
    await waitFor(() => expect(mockApi.getBatch).toHaveBeenCalledWith('b-quick-1'));
    await waitFor(() => expect(submitBtn).not.toBeDisabled());
    expect(mockApi.createBatch).toHaveBeenCalledTimes(1);

    // 第 3 次点击（重试）：getBatch 命中失败答卷但 runSubmission 报 404 -> 仍保留 b-quick-1，绝不重建批次
    fireEvent.click(submitBtn);
    await waitFor(() => expect(mockApi.runSubmission).toHaveBeenCalledWith('s-gone'));
    await waitFor(() => expect(submitBtn).not.toBeDisabled());
    expect(mockApi.createBatch).toHaveBeenCalledTimes(1);

    // 第 4 次点击（恢复重试）：复用 b-quick-1 提交成功，全程 createBatch 仍只调了 1 次
    fireEvent.click(submitBtn);
    await waitFor(() => expect(mockApi.createSubmission).toHaveBeenCalledTimes(2));
    expect(mockApi.createBatch).toHaveBeenCalledTimes(1);
    expect(mockApi.createSubmission.mock.calls[1][0]).toBe('b-quick-1');
  });

  it('FileThumbStrip 挂载即默认自动按自然页序排好，并支持 AI 智能排页序与一键撤销排序', async () => {
    const f3 = new File([new Uint8Array([0xff, 0xd8, 0xff])], '试卷_第3页.jpg', { type: 'image/jpeg' });
    const f1 = new File([new Uint8Array([0xff, 0xd8, 0xff])], '试卷_第1页.jpg', { type: 'image/jpeg' });
    const f2 = new File([new Uint8Array([0xff, 0xd8, 0xff])], '试卷_第2页.jpg', { type: 'image/jpeg' });
    mockApi.sortPages.mockResolvedValueOnce({
      order: [1, 2, 0],
      pages: [
        { index: 1, suggestedOrder: 1, pageLabel: '首页', questionRange: '1-8题', rotationDeg: 0, confidence: 0.95, reason: '卷头' },
        { index: 2, suggestedOrder: 2, pageLabel: '第2页', questionRange: '9-15题', rotationDeg: 0, confidence: 0.9, reason: '题号连续' },
        { index: 0, suggestedOrder: 3, pageLabel: '第3页', questionRange: '16-22题', rotationDeg: 0, confidence: 0.9, reason: '尾页' },
      ],
      note: '已按卷头与题号重排',
    });

    const onReorder = vi.fn();
    render(
      <AppProviders>
        <FileThumbStrip files={[f3, f1, f2]} onMove={vi.fn()} onReorder={onReorder} />
      </AppProviders>,
    );

    // 不再显示手动「自然页序整理」按钮，挂载即默认自动按自然页序排好
    expect(screen.queryByRole('button', { name: /自然页序整理/ })).toBeNull();
    await waitFor(() => expect(onReorder).toHaveBeenCalledWith([1, 2, 0]));
    expect(screen.getByText(/已自动理顺页序/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /撤销/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /AI 智能排页序/ }));
    await waitFor(() => expect(mockApi.sortPages).toHaveBeenCalledTimes(1));
    expect(onReorder).toHaveBeenLastCalledWith([1, 2, 0]);
    expect(await screen.findByRole('button', { name: /撤销/ })).toBeInTheDocument();
  });

  it('双栏工作台 5 态闭环：支持直播进度态渲染、题卡原地拆小问与设置页主流服务商一键预设', async () => {
    // 1. LIVE_GRADING 实时直播态
    mockApi.getSubmission.mockResolvedValueOnce({
      ...sampleSubmissionDetail,
      status: 'grading',
      progressText: '正在调用 SymPy 验证第 19 题等价性',
      results: [],
    });
    const liveView = renderAt('/batches/b1/submissions/s1');
    expect(await screen.findByText(/AI 正在整卷直批中/)).toBeInTheDocument();
    expect(screen.getByText(/正在调用 SymPy 验证第 19 题等价性/)).toBeInTheDocument();
    liveView.unmount();

    // 2. 题卡原地拆小问
    mockApi.getSubmission.mockResolvedValue(sampleSubmissionDetail);
    mockApi.splitResult.mockResolvedValueOnce([
      { ...sampleSubmissionDetail.results[0], id: 'r1', questionNo: '14(1)', maxScore: 3 },
      { ...sampleSubmissionDetail.results[0], id: 'r2', questionNo: '14(2)', maxScore: 3 },
    ]);
    const splitView = renderAt('/batches/b1/submissions/s1');
    expect(await screen.findByText('第 14 题')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /拆小问/ }));
    expect(await screen.findByText(/原地拆题 · 第 14 题/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /确认拆分（2 题）/ }));
    await waitFor(() => expect(mockApi.splitResult).toHaveBeenCalledTimes(1));
    splitView.unmount();

    // 3. 管理员端 AI 引擎：分组服务商预设（不硬塞过时模型）& 行内校验联动
    mockApi.updatePassword.mockResolvedValueOnce({ ok: true });
    mockApi.me.mockResolvedValue({ ...sampleTeacher, role: 'admin', username: 'sys_admin' });
    mockAdminApi.listEngines.mockResolvedValue([]);
    renderAt('/admin/engines');
    expect(await screen.findByRole('heading', { name: 'AI 引擎中心' })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /接入 AI 引擎/ }));
    const providerDialog = await screen.findByRole('dialog');
    fireEvent.click(within(providerDialog).getByRole('button', { name: '接入引擎' }));
    expect(await within(providerDialog).findByText('请填写批改模型标识')).toBeInTheDocument();
    await userEvent.setup().click(
      within(providerDialog).getByRole('combobox', { name: /接入方式 \/ 服务商预设/ }),
    );
    await userEvent.setup().click(await screen.findByRole('option', { name: 'DeepSeek 官方' }));
    expect((screen.getByPlaceholderText('https://api.openai.com/v1') as HTMLInputElement).value).toBe(
      'https://api.deepseek.com',
    );
    // 预设清除名称与服务地址错误，但不塞入旧模型 ID，保留批改模型与访问密钥必填提示
    expect(document.getElementById('engine-form-base-url')).not.toHaveAttribute('aria-invalid', 'true');
    expect(document.getElementById('engine-form-model')).toHaveAttribute('aria-invalid', 'true');
    expect(document.getElementById('engine-form-api-key')).toHaveAttribute('aria-invalid', 'true');
    expect(within(providerDialog).getByText('新增引擎时访问密钥为必填项')).toBeInTheDocument();
  });

  it('双栏工作台防误操作：筛选后绝不隔题合并也不改判隐藏题、regrading 未完不显示已核清、同 callId 不重复计 Token', async () => {
    const sharedMeta = {
      callId: 'call-same-window',
      model: 'gpt-5',
      durationMs: 1200,
      inputTokens: 800,
      outputTokens: 200,
      costUsd: 0.02,
    };
    mockApi.getSubmission.mockResolvedValue({
      ...sampleSubmissionDetail,
      needsReviewCount: 0,
      results: [
        {
          ...sampleSubmissionDetail.results[0],
          id: 'r-1',
          orderIndex: 0,
          questionNo: '1',
          verdict: 'wrong' as const,
          score: 0,
          maxScore: 5,
          status: 'ok' as const,
          aiMeta: sharedMeta,
        },
        {
          ...sampleSubmissionDetail.results[0],
          id: 'r-2',
          orderIndex: 1,
          questionNo: '2',
          verdict: 'correct' as const,
          score: 5,
          maxScore: 5,
          status: 'ok' as const,
          aiMeta: sharedMeta,
        },
        {
          ...sampleSubmissionDetail.results[0],
          id: 'r-3',
          orderIndex: 2,
          questionNo: '3',
          verdict: 'wrong' as const,
          score: 0,
          maxScore: 5,
          status: 'regrading' as const,
          aiMeta: sharedMeta,
        },
      ],
    });

    renderAt('/batches/b1/submissions/s1');
    expect(await screen.findByText('第 1 题')).toBeInTheDocument();

    // P1 #4: 虽然 needsReviewCount === 0，但有 1 题仍在 regrading，绝不显示「本卷已核清」
    expect(screen.queryByText('本卷已核清')).toBeNull();
    expect(screen.getByText('1 题重批中')).toBeInTheDocument();

    // PR 2: 教师全屏校样审卷页彻底撤除 Token 数量、耗时与美元账单胶囊
    expect(screen.queryByText(/\btok\b/i)).toBeNull();
    expect(screen.queryByText(/\$0\./)).toBeNull();

    // P1 #3: 切到「失分」仅可见第 1、3 题（第 2 题隐藏），第 1 题绝不可出现把第 1 和第 3 题隔题合并的「合下题」按钮
    fireEvent.click(screen.getByRole('button', { name: /失分/ }));
    await waitFor(() => expect(screen.queryByText('第 2 题')).toBeNull());
    expect(screen.queryByRole('button', { name: /合下题/ })).toBeNull();
  });

  it('第二轮反例回归：跨批次错误页禁用 C/W 快捷键、班级首屏延迟加载后再粘贴不绕过学生绑定、错题本批量删除仅删可见项且需二次确认', async () => {
    // 1. batchMismatch 错误页下按 C/W 绝不触发 patchResult
    mockApi.getSubmission.mockResolvedValueOnce({
      ...sampleSubmissionDetail,
      batchId: 'other_batch',
    });
    const mismatchView = renderAt('/batches/b1/submissions/s1');
    expect(await screen.findByText('答卷不属于当前阅卷任务')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'c' });
    fireEvent.keyDown(window, { key: 'w' });
    expect(mockApi.patchResult).not.toHaveBeenCalled();
    mismatchView.unmount();

    // 2. 班级模式冷启动（batch 与名册异步返回后）首次粘贴截图：必须保持未决状态，绝不默认 confirmedUnbound: true 放行提交
    mockApi.getBatch.mockResolvedValueOnce({
      ...sampleBatchDetail,
      id: 'b-cls',
      classId: 'c1',
      submissions: [],
    });
    mockApi.listClassStudents.mockResolvedValueOnce([
      { id: 'stu1', username: 'zhang_san', role: 'student', disabled: false, prefs: { locale: 'zh-CN' }, createdAt: '2026-04-01T00:00:00Z' },
    ]);
    const clsView = renderAt('/batches/b-cls');
    expect(await screen.findByText(/期中数学直批任务/)).toBeInTheDocument();
    await waitFor(() => expect(mockApi.listClassStudents).toHaveBeenCalledWith('c1'));
    // 等名册渲染稳定后再粘贴截图：验证绝不按冷启动自由批改放行 confirmedUnbound: true
    await new Promise((r) => setTimeout(r, 20));
    const pasteFile = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'unknown.jpg', { type: 'image/jpeg' });
    const pasteEv = new Event('paste', { bubbles: true, cancelable: true }) as unknown as ClipboardEvent;
    Object.defineProperty(pasteEv, 'clipboardData', {
      value: { items: [{ kind: 'file', getAsFile: () => pasteFile }] },
    });
    window.dispatchEvent(pasteEv);
    const confirmBtn = await screen.findByRole('button', { name: /确认上传并自动批改/ });
    expect(confirmBtn).toBeDisabled();
    clsView.unmount();

    // 3. 错题本勾选两条后切换筛选隐藏其一：批量操作只针对可见已选的 1 道且删除需二次确认
    const m1 = {
      id: 'm1',
      ownerId: 'u1',
      questionResultId: null,
      paperQuestionId: null,
      title: '错题一',
      stemLatex: 'x+1=2',
      studentWrongLatex: '0',
      analysisLatex: '',
      figureSvg: null,
      topicIds: [],
      favorite: false,
      mastered: false,
      corrections: [],
      similarItems: [],
      normalizedText: 'x+1=2',
      embedding: null,
      embeddingSpace: '',
      createdAt: '2026-04-01T00:00:00Z',
      updatedAt: '2026-04-01T00:00:00Z',
    };
    const m2 = { ...m1, id: 'm2', title: '错题二', stemLatex: '$x + 2 = 5$', favorite: false };
    const m1Fav = { ...m1, favorite: true };
    mockApi.listMistakes.mockImplementation(async (params?: { favorite?: boolean }) => {
      if (params?.favorite === true) return [m1Fav];
      return [m1Fav, m2];
    });
    mockApi.bulkMistakes.mockResolvedValueOnce({ updated: 1 });

    renderAt('/mistakes');
    expect(await screen.findByLabelText('选择错题 错题一')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('选择错题 错题一'));
    fireEvent.click(screen.getByLabelText('选择错题 错题二'));
    expect(screen.getByText('已选 2 道')).toBeInTheDocument();

    // 切到「★ 收藏」隐藏 m2 -> 已选自动收敛为 1 道，批量删除需二次确认且只传 ['m1']
    fireEvent.click(screen.getByRole('button', { name: '★ 收藏' }));
    await waitFor(() => expect(screen.getByText('已选 1 道')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    expect(mockApi.bulkMistakes).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: /确认永久删除（1 道）/ }));
    await waitFor(() => expect(mockApi.bulkMistakes).toHaveBeenCalledWith({ ids: ['m1'], action: 'delete' }));

    // 验证 #9 普通打印不裁剪：未打开练习卷抽屉时无 hb-printing-worksheet/Portal；错题详情末行及其所有带限高/裁剪类的祖先均带 .print-flow（打印时解除限高与 overflow）
    expect(document.body.classList.contains('hb-printing-worksheet')).toBe(false);
    expect(document.body.querySelector('.print-only-worksheet')).toBeNull();
    const detailHeading = await screen.findByRole('heading', { name: '错题一' });
    expect(detailHeading.closest('.no-print')).toBeNull();
    let cur: HTMLElement | null = detailHeading.parentElement;
    let checkedFlowAncestors = 0;
    while (cur && cur !== document.body) {
      const cls = cur.className || '';
      if (typeof cls === 'string' && /\b(h-screen|h-full|overflow-hidden|overflow-y-auto)\b/.test(cls)) {
        expect(cls).toContain('print-flow');
        checkedFlowAncestors++;
      }
      cur = cur.parentElement;
    }
    expect(checkedFlowAncestors).toBeGreaterThanOrEqual(5);

    // 验证 #10 单一混合搜索第二次查询挂起加载中时，渲染行数为 0，批量栏立即隐藏且练习卷入口禁用，绝不打开 0 题练习卷或误删上次结果
    const deferred: { resolve?: (rows: (typeof m1)[]) => void } = {};
    mockApi.searchMistakes
      .mockResolvedValueOnce([m1Fav])
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            deferred.resolve = resolve;
          }),
      );
    const searchInput = screen.getByPlaceholderText('搜索题干、公式片段或考点…');
    fireEvent.change(searchInput, { target: { value: '方程' } });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    fireEvent.click(await screen.findByLabelText('选择错题 错题一'));
    expect(screen.getByText('已选 1 道')).toBeInTheDocument();
    expect(screen.getByTitle('生成可打印错题练习卷')).not.toBeDisabled();

    // 发起第二次检索进入加载态 -> 列表隐藏，批量栏同步消失且练习卷入口禁用
    fireEvent.change(searchInput, { target: { value: '二次函数' } });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    await waitFor(() => expect(screen.queryByText(/已选 1 道/)).toBeNull());
    expect(screen.getByTitle('生成可打印错题练习卷')).toBeDisabled();
    deferred.resolve?.([]);
  });

  it('Kimi 复验回归：手动改分 pending 不回跳、失败不丢输入可重试、Enter 后 blur 不重复提交；班级批量录入逗号分隔与去重一致', async () => {
    // 1. 手动改分：输入 4.5 -> Enter（挂起 pending）-> 值保持 4.5 不回跳 -> blur 不重复发请求 -> 首次失败仍保留 4.5 -> 再次 blur 不提交，显式 Enter 重试成功
    const deferredPatch: { reject?: (err: Error) => void } = {};
    mockApi.getSubmission.mockResolvedValue({
      ...sampleSubmissionDetail,
      results: [{ ...sampleSubmissionDetail.results[0], score: 2, verdict: 'partial', status: 'ok' }],
    });
    mockApi.patchResult
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            deferredPatch.reject = reject;
          }),
      )
      .mockResolvedValueOnce({
        ...sampleSubmissionDetail.results[0],
        score: 4.5,
        verdict: 'partial',
        status: 'ok',
      });

    const gradeView = renderAt('/batches/b1/submissions/s1');
    const scoreInput = (await screen.findByLabelText('第 14 题得分')) as HTMLInputElement;
    expect(scoreInput.value).toBe('2');

    fireEvent.change(scoreInput, { target: { value: '4.5' } });
    fireEvent.keyDown(scoreInput, { key: 'Enter' });
    await waitFor(() => expect(mockApi.patchResult).toHaveBeenCalledTimes(1));
    // pending 期间绝不回跳成旧值 2
    expect(scoreInput.value).toBe('4.5');
    // pending 期间失焦绝不重复提交
    fireEvent.blur(scoreInput);
    expect(mockApi.patchResult).toHaveBeenCalledTimes(1);

    // 失败后保留草稿，点击其他控件引发失焦不应重发旧分数。
    deferredPatch.reject?.(new Error('网络瞬断'));
    await waitFor(() => expect(scoreInput).not.toBeDisabled());
    expect(scoreInput.value).toBe('4.5');
    fireEvent.blur(scoreInput);
    expect(mockApi.patchResult).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(scoreInput, { key: 'Enter' });
    await waitFor(() => expect(mockApi.patchResult).toHaveBeenCalledTimes(2));
    expect(mockApi.patchResult).toHaveBeenLastCalledWith('r1', { score: 4.5 });
    gradeView.unmount();

    // 2. 班级批量录入：逗号分隔 + 重复项，预览与提交完全一致且提交已去重数组
    mockApi.listClasses.mockResolvedValue([
      { id: 'c1', ownerId: 'u1', name: '八年级 1 班', code: '123456', createdAt: '2026-04-01T00:00:00Z' },
    ]);
    mockApi.listClassStudents.mockResolvedValue([]);
    mockApi.addClassStudents.mockResolvedValueOnce([
      { id: 's1', username: 'zhang_san', role: 'student', disabled: false, prefs: { locale: 'zh-CN' }, createdAt: '2026-04-01T00:00:00Z' },
      { id: 's2', username: 'li_si', role: 'student', disabled: false, prefs: { locale: 'zh-CN' }, createdAt: '2026-04-01T00:00:00Z' },
    ]);
    renderAt('/classes');
    fireEvent.click(await screen.findByRole('button', { name: /批量录入学生/ }));
    const textarea = await screen.findByPlaceholderText(/zhang_san/);
    fireEvent.change(textarea, { target: { value: 'zhang_san, li_si，zhang_san' } });
    expect(screen.getByText('有效 2 人')).toBeInTheDocument();
    expect(screen.getByText('去重 1 行')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /确认录入（2 人）/ }));
    await waitFor(() =>
      expect(mockApi.addClassStudents).toHaveBeenCalledWith('c1', {
        students: [{ username: 'zhang_san' }, { username: 'li_si' }],
      }),
    );
  });

  it('快速直批建批响应丢失后复用同一个请求编号找回批次', async () => {
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.listProviders.mockResolvedValue([]);
    mockApi.getModelCatalog.mockResolvedValue({
      source: 'models_dev',
      sourceUrl: 'https://models.dev/api.json',
      updatedAt: '2026-04-10T08:00:00.000Z',
      modelCount: 0,
      fallbackUsed: false,
      entries: [],
    });
    mockApi.createBatch
      .mockRejectedValueOnce(new ApiError(503, '响应丢失'))
      .mockResolvedValueOnce({ ...sampleBatchDetail, id: 'recovered-batch', classId: null });
    mockApi.createSubmission.mockResolvedValueOnce({
      ...sampleBatchDetail.submissions[0],
      id: 'recovered-sub',
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <MemoryRouter initialEntries={['/batches']}>
        <AppProviders client={client}>
          <BatchesPage />
        </AppProviders>
      </MemoryRouter>,
    );
    expect(await screen.findByLabelText('选择整套试卷文件')).toBeInTheDocument();
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File([new Uint8Array([255, 216, 255])], 'exam.jpg', { type: 'image/jpeg' })] },
    });
    const submit = await screen.findByRole('button', { name: /立即整卷批改/ });
    fireEvent.click(submit);
    await waitFor(() => expect(mockApi.createBatch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(submit).not.toBeDisabled());
    fireEvent.click(submit);
    await waitFor(() => expect(mockApi.createSubmission).toHaveBeenCalledOnce());
    expect(mockApi.createBatch).toHaveBeenCalledTimes(2);
    expect(mockApi.createBatch.mock.calls[0][0]).toEqual(mockApi.createBatch.mock.calls[1][0]);
    expect(mockApi.createSubmission.mock.calls[0][0]).toBe('recovered-batch');
  });

  it('快速直批因标题超长 400 被拒后缩短标题重试会发送新标题，且确认按钮按文件数显示，HTTP 环境无 randomUUID 时可降级生成 UUID', async () => {
    const origRandomUUID = crypto.randomUUID;
    Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: undefined });
    try {
      mockApi.listBatches.mockResolvedValue([]);
      mockApi.listClasses.mockResolvedValue([]);
      mockApi.listPapers.mockResolvedValue([]);
      mockApi.listProviders.mockResolvedValue([]);
    mockApi.getModelCatalog.mockResolvedValue({
      source: 'models_dev',
      sourceUrl: 'https://models.dev/api.json',
      updatedAt: '2026-04-10T08:00:00.000Z',
      modelCount: 0,
      fallbackUsed: false,
      entries: [],
    });
      mockApi.createBatch
        .mockRejectedValueOnce(new ApiError(400, '标题不能超过 200 字'))
        .mockResolvedValueOnce({ ...sampleBatchDetail, id: 'b-short', title: '缩短后的标题', classId: null });
      mockApi.createSubmission.mockResolvedValueOnce({
        ...sampleBatchDetail.submissions[0],
        id: 's-short',
        status: 'queued',
      });

      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const { container } = render(
        <MemoryRouter initialEntries={['/batches']}>
          <AppProviders client={client}>
            <BatchesPage />
          </AppProviders>
        </MemoryRouter>,
      );
      expect(await screen.findByLabelText('选择整套试卷文件')).toBeInTheDocument();
      const input = container.querySelector('input[type="file"]') as HTMLInputElement;
      fireEvent.change(input, {
        target: {
          files: [
            new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], 'multi.pdf', { type: 'application/pdf' }),
          ],
        },
      });

      const titleInput = await screen.findByPlaceholderText('例如：八年级数学期中卷');
      const submitBtn = screen.getByRole('button', { name: '立即整卷批改（1 个文件）' });
      fireEvent.change(titleInput, { target: { value: '超'.repeat(210) } });
      fireEvent.click(submitBtn);
      await waitFor(() => expect(mockApi.createBatch).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(submitBtn).not.toBeDisabled());
      expect(mockApi.createBatch.mock.calls[0][0].requestId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );

      fireEvent.change(titleInput, { target: { value: '缩短后的标题' } });
      fireEvent.click(submitBtn);
      await waitFor(() => expect(mockApi.createBatch).toHaveBeenCalledTimes(2));
      expect(mockApi.createBatch.mock.calls[1][0].title).toBe('缩短后的标题');
      await waitFor(() => expect(mockApi.createSubmission).toHaveBeenCalledTimes(1));
    } finally {
      Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: origRandomUUID });
    }
  });

  it('班级答卷入队失败后重试失败项，不会把同一 requestId 的已有答卷误判为重复冲突', async () => {
    const classBatch = {
      ...sampleBatchDetail,
      id: 'b-class-retry',
      classId: 'c1',
      submissions: [] as typeof sampleBatchDetail.submissions,
    };
    let capturedReqId = '';
    mockApi.getBatch.mockImplementation(async () => ({
      ...classBatch,
      submissions: capturedReqId
        ? [
            {
              ...sampleBatchDetail.submissions[0],
              id: 's-alice',
              batchId: classBatch.id,
              studentId: 'stu-alice',
              label: 'alice',
              requestId: capturedReqId,
              status: 'failed',
            },
          ]
        : [],
    }));
    mockApi.listClassStudents.mockResolvedValue([
      {
        id: 'stu-alice',
        username: 'alice',
        role: 'student',
        disabled: false,
        prefs: { locale: 'zh-CN' },
        createdAt: '2026-04-01T00:00:00Z',
      },
    ]);
    mockApi.createSubmission
      .mockImplementationOnce(async (_bid, payload) => {
        capturedReqId = payload.requestId ?? '';
        throw new ApiError(503, '队列不可用，请重试');
      })
      .mockResolvedValueOnce({
        ...sampleBatchDetail.submissions[0],
        id: 's-alice',
        studentId: 'stu-alice',
        label: 'alice',
        status: 'queued',
      });

    const { container } = renderAt('/batches/b-class-retry');
    expect(await screen.findByText('期中数学直批任务')).toBeInTheDocument();
    await waitFor(() => expect(mockApi.listClassStudents).toHaveBeenCalledWith('c1'));
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, {
      target: { files: [new File([new Uint8Array([0xff, 0xd8, 0xff])], 'alice.jpg', { type: 'image/jpeg' })] },
    });

    const confirmBtn = await screen.findByRole('button', { name: /确认上传并自动批改/ });
    expect(confirmBtn).not.toBeDisabled();
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(mockApi.createSubmission).toHaveBeenCalledTimes(1));

    const retryBtn = await screen.findByRole('button', { name: /重试失败项/ });
    fireEvent.click(retryBtn);
    const retryConfirm = await screen.findByRole('button', { name: /确认上传并自动批改/ });
    expect(retryConfirm).not.toBeDisabled();
    expect(screen.queryByText('该学生重复或已有答卷')).toBeNull();
    fireEvent.click(retryConfirm);
    await waitFor(() => expect(mockApi.createSubmission).toHaveBeenCalledTimes(2));
  });
});
