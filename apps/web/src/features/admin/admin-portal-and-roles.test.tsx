import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RouterProvider } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import {
  DEFAULT_BRAND_CONFIG,
  type AdminClassSummary,
  type AdminEngineSummary,
  type AdminOverview,
  type Provider,
  type User,
} from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';
import { ApiError, confirmDuplicateRun } from '@/lib/api';
import { useWorkbenchStore } from '@/lib/workbenchStore';

const mockApi = vi.hoisted(() => ({
  brand: vi.fn(),
  me: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
  updatePassword: vi.fn(),
  updatePrefs: vi.fn(),
  listUsers: vi.fn(),
  createUser: vi.fn(),
  updateUser: vi.fn(),
  listProviders: vi.fn(),
  createProvider: vi.fn(),
  updateProvider: vi.fn(),
  deleteProvider: vi.fn(),
  testProvider: vi.fn(),
  getModelCatalog: vi.fn(),
  discoverModels: vi.fn(),
  listPromptTemplates: vi.fn(),
  listBatches: vi.fn(),
  listClasses: vi.fn(),
  listPapers: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
}));

const mockAdminApi = vi.hoisted(() => ({
  getOverview: vi.fn(),
  listClasses: vi.fn(),
  listEngines: vi.fn(),
  syncModelCatalog: vi.fn(),
  syncEnginesPricing: vi.fn(),
}));

const mockStudentApi = vi.hoisted(() => ({
  listMyClasses: vi.fn(),
  listMyAssignments: vi.fn(),
  getMyAssignment: vi.fn(),
  listMyMistakes: vi.fn(),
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

vi.mock('@/lib/adminApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/adminApi')>();
  return {
    ...actual,
    ...mockAdminApi,
    adminApi: { ...actual.adminApi, ...mockAdminApi },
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

const adminUser: User = {
  id: 'u-admin-1',
  username: 'sys_admin',
  role: 'admin',
  disabled: false,
  prefs: basePrefs,
  createdAt: '2026-04-01T08:00:00.000Z',
};

const teacherUser: User = {
  id: 'u-teacher-1',
  username: 'teacher_lin',
  role: 'teacher',
  disabled: false,
  prefs: basePrefs,
  createdAt: '2026-04-02T08:00:00.000Z',
};

const studentUser: User = {
  id: 'u-student-1',
  username: 'stu_chen',
  role: 'student',
  disabled: false,
  prefs: basePrefs,
  createdAt: '2026-04-03T08:00:00.000Z',
};

const sampleOverview: AdminOverview = {
  users: { total: 42, admins: 2, teachers: 8, students: 32, active: 41, disabled: 1 },
  engines: {
    total: 3,
    shared: 2,
    private: 1,
    byKind: { 'openai-responses': 1, 'openai-completions': 2 },
  },
  teaching: { classes: 6, papers: 18, batches: 24, assignments: 15, submissions: 320, mistakes: 145 },
  usage: { totalTokens: 1_250_000, estimatedCostUsd: 4.321 },
  brand: DEFAULT_BRAND_CONFIG,
};

const sampleAdminEngines: AdminEngineSummary[] = [
  {
    id: 'eng-shared-1',
    ownerId: 'u-admin-1',
    ownerUsername: 'sys_admin',
    name: '全校主批改 GPT-5',
    api: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-5',
    thinking: 'medium',
    embeddingModel: 'text-embedding-3-small',
    shared: true,
    inputCost: 1.25,
    outputCost: 10,
    hasApiKey: true,
    createdAt: '2026-04-01T09:00:00.000Z',
  },
  {
    id: 'eng-priv-1',
    ownerId: 'u-teacher-1',
    ownerUsername: 'teacher_lin',
    name: '林老师私有 DeepSeek',
    api: 'openai-completions',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    thinking: 'off',
    embeddingModel: null,
    shared: false,
    inputCost: 0.27,
    outputCost: 1.1,
    hasApiKey: true,
    createdAt: '2026-04-02T09:00:00.000Z',
  },
];

const sampleAdminClasses: AdminClassSummary[] = [
  {
    id: 'cls-1',
    name: '高一（1）班数学',
    code: '112233',
    ownerId: 'u-teacher-1',
    ownerUsername: 'teacher_lin',
    studentCount: 38,
    assignmentCount: 6,
    submittedCount: 200,
    returnedCount: 160,
    createdAt: '2026-04-01T10:00:00.000Z',
  },
  {
    id: 'cls-2',
    name: '高二（3）班物理',
    code: '667788',
    ownerId: 'u-teacher-2',
    ownerUsername: 'teacher_zhou',
    studentCount: 41,
    assignmentCount: 4,
    submittedCount: 120,
    returnedCount: 120,
    createdAt: '2026-04-02T10:00:00.000Z',
  },
];

function setViewportWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: width });
  window.dispatchEvent(new Event('resize'));
}

function renderAt(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createAppRouter([path]);
  const view = render(
    <AppProviders client={client}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return { ...view, router, client };
}

describe('独立管理员端、严格三角色路由分流与品牌视觉统一测试', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setViewportWidth(1440);
    mockApi.brand.mockResolvedValue(DEFAULT_BRAND_CONFIG);
    mockApi.me.mockResolvedValue(adminUser);
    mockApi.logout.mockResolvedValue(undefined);
    mockApi.updatePassword.mockResolvedValue({ ok: true });
    mockApi.listUsers.mockResolvedValue([
      { ...adminUser, stats: { batches: 0, submissions: 0, mistakes: 0, totalTokens: 0, estimatedCostUsd: 0 } },
      { ...teacherUser, stats: { batches: 5, submissions: 40, mistakes: 12, totalTokens: 50000, estimatedCostUsd: 0.45 } },
      { ...studentUser, stats: { batches: 0, submissions: 6, mistakes: 8, totalTokens: 0, estimatedCostUsd: 0 } },
    ]);
    mockApi.listProviders.mockResolvedValue([]);
    mockApi.getModelCatalog.mockResolvedValue({
      source: 'models_dev',
      sourceUrl: 'https://models.dev/api.json',
      updatedAt: '2026-04-10T08:00:00.000Z',
      modelCount: 120,
      fallbackUsed: false,
      entries: [],
    });
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.listTopics.mockResolvedValue([]);
    mockApi.listMistakes.mockResolvedValue([]);

    mockAdminApi.getOverview.mockResolvedValue(sampleOverview);
    mockAdminApi.listEngines.mockResolvedValue(sampleAdminEngines);
    mockAdminApi.listClasses.mockResolvedValue(sampleAdminClasses);

    mockStudentApi.listMyClasses.mockResolvedValue([]);
    mockStudentApi.listMyAssignments.mockResolvedValue([]);
    mockStudentApi.listMyMistakes.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    useWorkbenchStore.getState().setSidebarCollapsed(false);
    setViewportWidth(1440);
  });

  // @regression HB-REG-REAL-E2E-20261229
  it.each([
    { user: teacherUser, path: '/batches' },
    { user: adminUser, path: '/admin/overview' },
  ])('临时密码访问 $path 先进入改密页', async ({ user, path }) => {
    mockApi.me.mockResolvedValue({ ...user, mustChangePassword: true });
    const view = renderAt(path);
    expect(await screen.findByRole('heading', { name: '首次登录，请设置正式密码' })).toBeVisible();
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(view.router.state.location.pathname).toBe(path);
  });

  it('三角色登录后默认分流与跨端 next 防护（admin→/admin/overview, teacher→/batches, student→/student/assignments）', async () => {
    // 1. 管理员登录：默认落点 /admin/overview
    mockApi.me.mockRejectedValueOnce(new ApiError(401, '请登录'));
    mockApi.login.mockResolvedValueOnce(adminUser);
    const adminLogin = renderAt('/login');
    fireEvent.change(await screen.findByLabelText('用户名'), { target: { value: 'sys_admin' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'admin-pass-1234' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    await waitFor(() => {
      expect(adminLogin.router.state.location.pathname).toBe('/admin/overview');
    });
    adminLogin.unmount();

    // 2. 管理员已登录访问 /login?next=/admin/engines 放行；访问 /login?next=/student/assignments 回到 /admin/overview
    mockApi.me.mockResolvedValue(adminUser);
    const adminNextAllowed = renderAt('/login?next=%2Fadmin%2Fengines');
    await waitFor(() => {
      expect(adminNextAllowed.router.state.location.pathname).toBe('/admin/engines');
    });
    adminNextAllowed.unmount();

    const adminNextStudent = renderAt('/login?next=%2Fstudent%2Fassignments');
    await waitFor(() => {
      expect(adminNextStudent.router.state.location.pathname).toBe('/admin/overview');
    });
    adminNextStudent.unmount();

    // 3. 教师登录携带 ?next=/admin/users 自动拦截并回落 /batches
    mockApi.me.mockRejectedValueOnce(new ApiError(401, '请登录'));
    mockApi.login.mockResolvedValueOnce(teacherUser);
    const teacherLogin = renderAt('/login?next=%2Fadmin%2Fusers');
    fireEvent.change(await screen.findByLabelText('用户名'), { target: { value: 'teacher_lin' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'teacher-pass-1234' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    await waitFor(() => {
      expect(teacherLogin.router.state.location.pathname).toBe('/batches');
    });
    teacherLogin.unmount();

    // 4. 学生登录携带 ?next=/admin/overview 自动拦截并锁定在 /student/assignments
    mockApi.me.mockRejectedValueOnce(new ApiError(401, '请登录'));
    mockApi.login.mockResolvedValueOnce(studentUser);
    const studentLogin = renderAt('/login?next=%2Fadmin%2Foverview');
    fireEvent.change(await screen.findByLabelText('用户名'), { target: { value: 'stu_chen' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'student-pass-1234' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    await waitFor(() => {
      expect(studentLogin.router.state.location.pathname).toBe('/student/assignments');
    });
    studentLogin.unmount();
  });

  it('三角色路由双向隔离 + 管理员按需切入教师工作台并返回管理后台', async () => {
    // 1. 教师访问 /admin/overview 和 /admin/engines 回落 /batches
    mockApi.me.mockResolvedValue(teacherUser);
    const teacherBlocked = renderAt('/admin/overview');
    await waitFor(() => {
      expect(teacherBlocked.router.state.location.pathname).toBe('/batches');
    });
    // 教师端显示教学导航；教学偏好收纳进账号下拉菜单
    expect(await screen.findByRole('navigation', { name: '教师端主导航' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '作业与阅卷' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '题库与组卷' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '切换班级' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '用户与配额' })).toBeNull();

    const accountTrigger = screen.getByRole('button', { name: /账号菜单 teacher_lin/ });
    fireEvent.keyDown(accountTrigger, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '教学偏好' }));
    await waitFor(() => {
      expect(teacherBlocked.router.state.location.pathname).toBe('/settings');
    });
    teacherBlocked.unmount();

    // 2. 学生访问 /admin/classes 回落 /student/assignments
    mockApi.me.mockResolvedValue(studentUser);
    const studentBlocked = renderAt('/admin/classes');
    await waitFor(() => {
      expect(studentBlocked.router.state.location.pathname).toBe('/student/assignments');
    });
    studentBlocked.unmount();

    // 3. 未登录访问 /admin/classes 跳登录并保留 next
    mockApi.me.mockRejectedValueOnce(new ApiError(401, '请登录'));
    const guestRedirect = renderAt('/admin/classes');
    await waitFor(() => {
      expect(guestRedirect.router.state.location.pathname).toBe('/login');
      expect(guestRedirect.router.state.location.search).toContain('next=%2Fadmin%2Fclasses');
    });
    guestRedirect.unmount();

    // 4. 管理员访问根路径 / 落到 /admin/overview；可点击「进入教学视图」进入 /batches 再切回管理后台
    mockApi.me.mockResolvedValue(adminUser);
    const adminFlow = renderAt('/');
    await waitFor(() => {
      expect(adminFlow.router.state.location.pathname).toBe('/admin/overview');
    });
    expect(await screen.findByText('管理员端')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '进入教学视图' }));
    await waitFor(() => {
      expect(adminFlow.router.state.location.pathname).toBe('/batches');
    });
    expect(await screen.findByRole('button', { name: '管理后台' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '用户与配额' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '管理后台' }));
    await waitFor(() => {
      expect(adminFlow.router.state.location.pathname).toBe('/admin/overview');
    });
    adminFlow.unmount();
  });

  // @regression HB-REG-REAL-E2E-20261229
  it('取消重复卷确认时保留冲突信息，提示和错误均隐藏接口参数', async () => {
    const message = '跨学生重复原卷：学生甲、学生乙。确认共用并继续批改？';
    const conflict = new ApiError(409, message + '（allowDuplicates=true）');
    const send = vi.fn().mockRejectedValueOnce(conflict);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      await expect(confirmDuplicateRun('/run', send)).rejects.toBe(conflict);
      expect(confirm).toHaveBeenCalledWith(message);
      expect(conflict.message).toBe(message);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      confirm.mockRestore();
    }
  });

  // @regression HB-REG-REAL-E2E-20261229
  it('管理台展示分阶段缓存和未定价模型，学生配额取自独立账本', async () => {
    mockAdminApi.getOverview.mockResolvedValueOnce({
      ...sampleOverview,
      usage: { totalTokens: 530, estimatedCostUsd: 0, hasUnpriced: true },
      usageByStage: {
        recheck: { totalTokens: 530, cachedInputTokens: 407, uncachedTokens: 123, estimatedCostUsd: 0,
          hasUnpriced: true, unpricedModels: ['critic-model'] },
      },
    });
    const overview = renderAt('/admin/overview');
    const row = await screen.findByRole('row', { name: /独立复核/ });
    for (const text of ['530', '407', '123', '未定价', 'critic-model']) {
      expect(within(row).getByText(text)).toBeInTheDocument();
    }
    expect(screen.queryByText(/\$0\.00/)).not.toBeInTheDocument();
    overview.unmount();
    mockApi.listUsers.mockResolvedValueOnce([{ ...studentUser, stats: {
      batches: 0, submissions: 1, mistakes: 0, totalTokens: 71, estimatedCostUsd: 0,
      quota: { todayRequests: 2, todayTokens: 83, totalRequests: 11, totalTokens: 799 },
    } }]);
    renderAt('/admin/users');
    expect(await screen.findByText('今日（UTC） 2 次 · 83 tok')).toBeInTheDocument();
    expect(screen.getByText('累计 11 次 · 799 tok')).toBeInTheDocument();
  });

  it('AdminOverviewPage：展示 4 张 KPI 卡片、共享 AI 引擎速览与活跃班级速览', async () => {
    renderAt('/admin/overview');

    expect(await screen.findByRole('heading', { name: '站点总览' })).toBeInTheDocument();
    expect(await screen.findByText('42')).toBeInTheDocument();
    expect(screen.getByText('管理员 2')).toBeInTheDocument();
    expect(screen.getByText('教师 8')).toBeInTheDocument();
    expect(screen.getByText('学生 32')).toBeInTheDocument();
    expect(screen.getByText('全校共享 2')).toBeInTheDocument();
    expect(screen.getByText('320')).toBeInTheDocument();
    expect(screen.getByText('1.25M')).toBeInTheDocument();
    expect(screen.getByText(/\$4\.3210/)).toBeInTheDocument();

    // 双栏速览数据
    expect(await screen.findByText('全校主批改 GPT-5')).toBeInTheDocument();
    expect(screen.getByText('高一（1）班数学')).toBeInTheDocument();
    expect(screen.getByText('已发还 160/200')).toBeInTheDocument();
  });

  it('AdminEnginesPage：新建默认全校共享 + Ollama 预设、连通测速、切换共享与 ConfirmDialog 删除', async () => {
    mockApi.createProvider.mockResolvedValueOnce({
      ...sampleAdminEngines[0],
      id: 'eng-ollama',
      name: '本机 Ollama（仅管理员）',
      shared: true,
    });
    mockApi.updateProvider.mockResolvedValueOnce({
      ...sampleAdminEngines[1],
      shared: true,
    });
    mockApi.testProvider.mockResolvedValueOnce({ ok: true });
    mockApi.deleteProvider.mockResolvedValueOnce(undefined);

    renderAt('/admin/engines');
    expect(await screen.findByText('全校主批改 GPT-5')).toBeInTheDocument();
    expect(screen.getByText('林老师私有 DeepSeek')).toBeInTheDocument();
    expect(screen.getAllByText('sys_admin').length).toBeGreaterThanOrEqual(2);

    // 1. 新建 AI 引擎：默认勾选全校共享，且包含管理员专属本机 Ollama 分组预设
    fireEvent.click(screen.getByRole('button', { name: '接入 AI 引擎' }));
    const dialog = await screen.findByRole('dialog');
    const sharedCheckbox = within(dialog).getByRole('checkbox');
    expect(sharedCheckbox).toHaveAttribute('data-state', 'checked');

    const user = userEvent.setup();
    await user.click(within(dialog).getByRole('combobox', { name: /接入方式 \/ 服务商预设/ }));
    await user.click(await screen.findByRole('option', { name: '本机 Ollama' }));
    expect((within(dialog).getByLabelText(/批改模型/) as HTMLInputElement).value).toBe('');
    fireEvent.change(within(dialog).getByPlaceholderText('sk-...'), {
      target: { value: 'ollama-local-key' },
    });
    fireEvent.change(within(dialog).getByLabelText(/批改模型/), {
      target: { value: 'qwen2.5vl:7b' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '接入引擎' }));

    await waitFor(() => {
      expect(mockApi.createProvider).toHaveBeenCalledWith(
        expect.objectContaining({
          name: '本机 Ollama',
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'qwen2.5vl:7b',
          apiKey: 'ollama-local-key',
          shared: true,
        }),
      );
    });

    // 2. 连通性测试（附带 verifyVision: true 视觉验证）
    const testBtns = screen.getAllByRole('button', { name: '连通测试' });
    fireEvent.click(testBtns[0]);
    await waitFor(() =>
      expect(mockApi.testProvider).toHaveBeenCalledWith('eng-shared-1', { verifyVision: true }),
    );
    expect(await screen.findByText(/连通正常/)).toBeInTheDocument();

    // 3. 一键切换全校共享
    const togglePrivate = screen.getByRole('switch', { name: '切换 林老师私有 DeepSeek 全校共享' });
    fireEvent.click(togglePrivate);
    await waitFor(() => {
      expect(mockApi.updateProvider).toHaveBeenCalledWith('eng-priv-1', { shared: true });
    });

    // 4. 删除走二次确认 ConfirmDialog
    const deleteBtns = screen.getAllByRole('button', { name: '删除' });
    fireEvent.click(deleteBtns[0]);
    const alertDialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(alertDialog).getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(mockApi.deleteProvider).toHaveBeenCalledWith('eng-shared-1'));
  });

  it('AdminUsersPage：支持角色筛选、用户名搜索与停用确认弹窗', async () => {
    mockApi.updateUser.mockResolvedValueOnce({ ...teacherUser, disabled: true });

    renderAt('/admin/users');
    expect(await screen.findByText('teacher_lin')).toBeInTheDocument();
    expect(screen.getByText('stu_chen')).toBeInTheDocument();

    // 角色筛选：只看教师
    fireEvent.click(screen.getByRole('button', { name: /教师 \(1\)/ }));
    expect(screen.getByText('teacher_lin')).toBeInTheDocument();
    expect(screen.queryByText('stu_chen')).toBeNull();

    // 切回全部 + 搜索用户名
    fireEvent.click(screen.getByRole('button', { name: /全部 \(3\)/ }));
    fireEvent.change(screen.getByLabelText('搜索用户名'), { target: { value: 'stu_' } });
    expect(screen.getByText('stu_chen')).toBeInTheDocument();
    expect(screen.queryByText('teacher_lin')).toBeNull();

    // 清空搜索并停用 teacher_lin
    fireEvent.click(screen.getByRole('button', { name: '清空用户名搜索' }));
    const disableBtns = screen.getAllByRole('button', { name: '停用' });
    // 第 1 行 sys_admin 的停用按钮 disabled，第 2 行 teacher_lin 可点
    fireEvent.click(disableBtns[1]);
    const confirm = await screen.findByRole('alertdialog');
    expect(within(confirm).getByText(/确认停用账号「teacher_lin」/)).toBeInTheDocument();
    fireEvent.click(within(confirm).getByRole('button', { name: '确认变更' }));
    await waitFor(() => {
      expect(mockApi.updateUser).toHaveBeenCalledWith('u-teacher-1', { disabled: true });
    });
  });

  it('AdminClassesPage：全站班级只读巡检支持按班级名、6 位班级码与授课教师过滤', async () => {
    renderAt('/admin/classes');

    expect(await screen.findByText('高一（1）班数学')).toBeInTheDocument();
    expect(screen.getByText('高二（3）班物理')).toBeInTheDocument();
    expect(screen.getByText('112233')).toBeInTheDocument();
    expect(screen.getByText('80%')).toBeInTheDocument();
    expect(screen.getByText('100%')).toBeInTheDocument();

    const searchInput = screen.getByLabelText('搜索班级');
    // 按 6 位班级码过滤
    fireEvent.change(searchInput, { target: { value: '667788' } });
    expect(screen.queryByText('高一（1）班数学')).toBeNull();
    expect(screen.getByText('高二（3）班物理')).toBeInTheDocument();

    // 按授课教师过滤
    fireEvent.change(searchInput, { target: { value: 'teacher_lin' } });
    expect(screen.getByText('高一（1）班数学')).toBeInTheDocument();
    expect(screen.queryByText('高二（3）班物理')).toBeNull();
  });

  it('总览空态只保留页头主操作，折叠侧栏显示朱砂章', async () => {
    mockAdminApi.listEngines.mockResolvedValue([]);
    renderAt('/admin/overview');
    await screen.findByText('尚未接入 AI 引擎');
    const [primary, secondary] = screen.getAllByRole('button', { name: '接入 AI 引擎' });
    expect(primary).toHaveClass('bg-[var(--action-primary)]');
    expect(secondary).toHaveClass('bg-[var(--bg-surface)]');
    fireEvent.click(screen.getByRole('button', { name: '折叠侧边栏' }));
    const seal = screen.getByRole('button', { name: '展开侧边栏' });
    expect(seal).toHaveClass('bg-[var(--brand-seal)]', 'focus-visible:ring-[var(--accent-link)]');
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    fireEvent.click(await screen.findByText('系统与安全 · 品牌预览与管理员密码'));
    await screen.findByRole('heading', { name: '系统与安全' });
  });

  it('系统与安全的导航、运行期品牌预览、密码显隐及 12 位校验', async () => {
    mockApi.brand.mockResolvedValue({ ...DEFAULT_BRAND_CONFIG, name: '青瓷教研中心', mark: '青', slogan: '以学促教，精评细改' });
    renderAt('/admin/system');
    await screen.findByRole('heading', { name: '系统与安全' });
    expect(screen.getByRole('link', { name: '系统与安全' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('heading', { name: '运行期品牌预览' })).toBeInTheDocument();
    expect((await screen.findAllByText('青瓷教研中心')).length).toBeGreaterThan(0);
    expect(screen.getByText('青', { selector: 'dd' })).toHaveClass('text-[var(--brand-seal)]');
    expect(screen.getAllByText('以学促教，精评细改').length).toBeGreaterThan(0);
    expect(screen.getByText('三角色权限隔离策略')).toBeInTheDocument();

    const old = screen.getByLabelText(/^原密码/);
    const next = screen.getByLabelText(/^新密码（至少 12 位）/);
    const confirm = screen.getByLabelText(/^确认新密码/);
    for (const [label, field] of Object.entries({ 原密码: old, 新密码: next, 确认新密码: confirm })) {
      const toggle = screen.getByRole('button', { name: '显示' + label });
      expect(toggle).toHaveAttribute('type', 'button');
      fireEvent.click(toggle);
      expect([old, next, confirm].filter((input) => input.getAttribute('type') === 'text')).toEqual([field]);
      fireEvent.click(toggle);
      expect(field).toHaveAttribute('type', 'password');
    }
    const submit = screen.getByRole('button', { name: '更新管理员密码' });
    fireEvent.change(next, { target: { value: 'short88' } });
    fireEvent.click(submit);
    expect(await screen.findByText('新密码长度至少需要 12 位')).toBeInTheDocument();
    expect(mockApi.updatePassword).not.toHaveBeenCalled();
    const oldPassword = 'OldAdminPass1234';
    const newPassword = 'NewAdminStrong2026!';
    act(() => {
      fireEvent.change(old, { target: { value: oldPassword } });
      for (const field of [next, confirm]) fireEvent.change(field, { target: { value: newPassword } });
    });
    expect(old).toHaveValue(oldPassword);
    for (const field of [next, confirm]) expect(field).toHaveValue(newPassword);
    fireEvent.click(screen.getByRole('button', { name: '显示新密码' }));
    expect(next).toHaveAttribute('type', 'text');
    fireEvent.click(submit);
    await waitFor(() => expect(next).toHaveAttribute('type', 'password'));
    expect(mockApi.updatePassword).toHaveBeenCalledWith({ oldPassword, newPassword });
  });

  it('教师端「教学偏好」检测到全校共享 AI 引擎时展示开箱即用提示条', async () => {
    const schoolSharedProvider: Provider = {
      id: 'p-school-1',
      ownerId: 'u-admin-1',
      name: '全校主批改 GPT-5',
      api: 'openai-responses',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5',
      thinking: 'medium',
      embeddingModel: null,
      shared: true,
      inputCost: 1.25,
      outputCost: 10,
      hasApiKey: true,
      createdAt: '2026-04-01T00:00:00.000Z',
    };
    mockApi.me.mockResolvedValue(teacherUser);
    mockApi.listProviders.mockResolvedValue([schoolSharedProvider]);

    renderAt('/settings');
    expect(await screen.findByRole('heading', { name: '教学偏好' })).toBeInTheDocument();
    expect(
      await screen.findByText('AI 阅卷服务已就绪 · 由学校管理员统一接入与维护'),
    ).toBeInTheDocument();
    // 教师端不再出现引擎接入按钮
    expect(screen.queryByRole('button', { name: /接入 AI 引擎/ })).toBeNull();
  });

  it('学生端 StudentShell 单一响应式树：无左侧栏，桌面轻顶栏与手机安全区顶栏+底栏均带 no-print，窗口缩放/打印不卸载 <Outlet />', async () => {
    mockApi.me.mockResolvedValue(studentUser);
    setViewportWidth(1440);
    const view = renderAt('/student/assignments');

    // 1. 桌面顶栏（hidden md:block no-print）：无 228px 左侧栏，含 BrandLockup("学生空间") + 中部 2 项导航 + 右侧班级与账号/退出登录
    expect(await screen.findByText('学生空间')).toBeInTheDocument();
    expect(screen.queryByRole('complementary')).toBeNull();
    const desktopBar = document.querySelector('[data-slot="student-desktop-bar"]') as HTMLElement;
    expect(desktopBar).not.toBeNull();
    expect(desktopBar.className).toContain('hidden');
    expect(desktopBar.className).toContain('md:block');
    expect(desktopBar.className).toContain('no-print');
    expect(within(desktopBar).getByText('唯智学鉴工坊')).toBeInTheDocument();
    const desktopNav = within(desktopBar).getByRole('navigation', { name: '学生端主导航' });
    expect(within(desktopNav).getByRole('link', { name: '我的作业' })).toBeInTheDocument();
    expect(within(desktopNav).getByRole('link', { name: '个人错题本' })).toBeInTheDocument();
    expect(within(desktopBar).getByRole('link', { name: '班级与账号' })).toHaveAttribute(
      'href',
      '/student/profile',
    );

    // 2. 手机顶栏与底栏（md:hidden no-print）：顶栏安全区 padding 在外层、内层独立 h-12 防 iOS 刘海屏坍缩
    const mobileBar = document.querySelector('[data-slot="student-mobile-bar"]') as HTMLElement;
    expect(mobileBar).not.toBeNull();
    expect(mobileBar.className).toContain('md:hidden');
    expect(mobileBar.className).toContain('no-print');
    expect(mobileBar.className).toContain('pt-[env(safe-area-inset-top)]');
    expect(mobileBar.className).not.toContain('h-12');
    expect(mobileBar.querySelector('.h-12')).not.toBeNull();
    expect(within(mobileBar).getByText('唯智学鉴工坊')).toBeInTheDocument();

    const mobileNav = screen.getByRole('navigation', { name: '底部导航' });
    expect(mobileNav.className).toContain('md:hidden');
    expect(mobileNav.className).toContain('no-print');
    expect(within(mobileNav).getByRole('link', { name: '作业' })).toBeInTheDocument();
    expect(within(mobileNav).getByRole('link', { name: '错题本' })).toBeInTheDocument();
    expect(within(mobileNav).getByRole('link', { name: '我的' })).toBeInTheDocument();

    // 3. 根容器与唯一共享 <main> 均带 print-flow，且缩放到 A4 打印版心（688px）或手机（390px）绝不卸载 <Outlet />
    const mainEl = document.querySelector('main') as HTMLElement;
    expect(mainEl.className).toContain('print-flow');
    const headingBeforeResize = await screen.findByRole('heading', { name: '我的作业' });
    act(() => setViewportWidth(688));
    act(() => setViewportWidth(390));
    expect(screen.getByRole('heading', { name: '我的作业' })).toBe(headingBeforeResize);
    view.unmount();
  });
});
