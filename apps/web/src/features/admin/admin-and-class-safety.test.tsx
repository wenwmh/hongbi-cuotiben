import { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminEngineSummary, ClassRoom, Provider, User } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { ApiError } from '@/lib/api';
import { AdminEnginesPage } from './AdminEnginesPage';
import { AdminUsersPage } from './AdminUsersPage';
import { ClassesPage } from '@/features/classes/ClassesPage';
import { LoginPage } from '@/features/auth/LoginPage';
import { SettingsPage } from '@/features/settings/SettingsPage';
import { routes } from '@/app/router';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listUsers: vi.fn(),
  updateUser: vi.fn(),
  listProviders: vi.fn(),
  updateProvider: vi.fn(),
  testProvider: vi.fn(),
  getModelCatalog: vi.fn(),
  getModelCapabilities: vi.fn(),
  listPromptTemplates: vi.fn(),
  listClasses: vi.fn(),
  listClassStudents: vi.fn(),
  addClassStudents: vi.fn(),
  refreshClassCode: vi.fn(),
}));

const mockAdminApi = vi.hoisted(() => ({
  listEngines: vi.fn(),
}));

const mockStudentApi = vi.hoisted(() => ({
  registerStudent: vi.fn(),
  activateStudent: vi.fn(),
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

vi.mock('@/lib/adminApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/adminApi')>();
  return {
    ...actual,
    adminApi: {
      ...actual.adminApi,
      ...mockAdminApi,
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

vi.mock('@/lib/assignmentsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/assignmentsApi')>();
  return {
    ...actual,
    assignmentsApi: {
      ...actual.assignmentsApi,
      listAssignments: vi.fn().mockResolvedValue([]),
      removeClassStudent: vi.fn(),
    },
  };
});

function renderAt(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter(
    [
      { path: '/login', element: <LoginPage /> },
      { path: '/classes', element: <ClassesPage /> },
      { path: '/admin/users', element: <AdminUsersPage /> },
      { path: '/admin/engines', element: <AdminEnginesPage /> },
      { path: '/settings', element: <SettingsPage /> },
      { path: '/student/assignments', element: <div>学生作业主页</div> },
    ],
    { initialEntries: [path] },
  );
  const view = render(
    <AppProviders client={client}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return { ...view, router, client };
}

const defaultPrefs: User['prefs'] = {
  locale: 'zh-CN',
  embeddingMode: 'auto',
  defaultHighRes: true,
  defaultSolveBeforeGrade: false,
  defaultRecheckMode: 'off',
};

const adminUser: User = {
  id: 'u-admin',
  username: 'admin_root',
  role: 'admin',
  disabled: false,
  prefs: defaultPrefs,
  createdAt: '2026-04-01T00:00:00.000Z',
};

const teacherUser: User = {
  id: 'u-teacher',
  username: 'teacher_lin',
  role: 'teacher',
  disabled: false,
  prefs: defaultPrefs,
  createdAt: '2026-04-01T00:00:00.000Z',
};

const studentUser: User = {
  id: 'u-student',
  username: 'stu_chen',
  role: 'student',
  disabled: false,
  prefs: defaultPrefs,
  createdAt: '2026-04-01T00:00:00.000Z',
};

const sampleClass: ClassRoom = {
  id: 'cls-1',
  ownerId: 'u-teacher',
  name: '高一（3）班',
  code: '654321',
  createdAt: '2026-04-01T00:00:00.000Z',
};

describe('Group B: 班级安全闭环、引擎视觉探测与管理员角色确认 (#118, #119, #120, #121)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockApi.me.mockResolvedValue(adminUser);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.getModelCatalog.mockResolvedValue({
      source: 'models_dev',
      updatedAt: '2026-04-01T00:00:00.000Z',
      modelCount: 0,
      fallbackUsed: false,
      entries: [],
    });
    mockApi.getModelCapabilities.mockResolvedValue({
      supportsMax: false,
      supportedLevels: ['off', 'low', 'medium', 'high'],
      restrictedTasks: [],
    });
  });

  it('取消 A 班录入后切到 B 班，名单为空且只能提交 B 班新名单', async () => {
    mockApi.me.mockResolvedValue(teacherUser);
    mockApi.listClasses.mockResolvedValue([sampleClass, { ...sampleClass, id: 'cls-2', name: '高一（4）班' }]);
    mockApi.listClassStudents.mockResolvedValue([]);
    mockApi.addClassStudents.mockResolvedValue([]);
    renderAt('/classes');
    fireEvent.click(await screen.findByRole('button', { name: /批量录入学生/ }));
    fireEvent.change(screen.getByLabelText(/学生用户名列表/), { target: { value: 'student_a' } });
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getByRole('button', { name: /高一（4）班/ }));
    fireEvent.click(screen.getByRole('button', { name: /批量录入学生/ }));
    const input = screen.getByLabelText(/学生用户名列表/);
    expect(input).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: /确认录入（0 人）/ }));
    expect(mockApi.addClassStudents).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: 'student_b' } });
    fireEvent.click(screen.getByRole('button', { name: /确认录入（1 人）/ }));
    await waitFor(() => expect(mockApi.addClassStudents).toHaveBeenCalledExactlyOnceWith(
      'cls-2', { students: [{ username: 'student_b' }] },
    ));
  });

  it('录入中切班会关闭弹窗，迟到的激活码只刷新原班名册', async () => {
    mockApi.me.mockResolvedValue(teacherUser);
    mockApi.listClasses.mockResolvedValue([sampleClass, { ...sampleClass, id: 'cls-2', name: '高一（4）班' }]);
    mockApi.listClassStudents.mockResolvedValue([]);
    let finish!: (result: unknown) => void;
    mockApi.addClassStudents.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const { router, client } = renderAt('/classes');
    fireEvent.click(await screen.findByRole('button', { name: /批量录入学生/ }));
    fireEvent.change(screen.getByLabelText(/学生用户名列表/), { target: { value: 'student_a' } });
    fireEvent.click(screen.getByRole('button', { name: /确认录入（1 人）/ }));
    await waitFor(() => expect(mockApi.addClassStudents).toHaveBeenCalledWith(
      sampleClass.id, { students: [{ username: 'student_a' }] },
    ));
    await act(() => router.navigate('/classes?classId=cls-2'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /批量录入学生/ }));
    fireEvent.change(screen.getByLabelText(/学生用户名列表/), { target: { value: 'student_b' } });
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    await act(async () => finish({ activations: [{ username: 'student_a', activationCode: 'OLD-CODE' }] }));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['class', sampleClass.id, 'students'] });
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ['class', 'cls-2', 'students'] });
    expect(screen.getByLabelText(/学生用户名列表/)).toHaveValue('student_b');
    expect(screen.queryByText(/OLD-CODE/)).not.toBeInTheDocument();
  });

  it('#118 ClassesPage：批量导入清晰分类展示待激活激活码与链接、已有账号、已在班与失败', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    mockApi.me.mockResolvedValue(teacherUser);
    mockApi.listClasses.mockResolvedValue([sampleClass]);
    mockApi.listClassStudents.mockResolvedValue([]);
    mockApi.addClassStudents.mockResolvedValueOnce({
      activations: [
        {
          username: 'stu_new_01',
          activationCode: 'ACT-889900',
          expiresAt: '2026-04-08T00:00:00.000Z',
          activateUrlPath: '/login?mode=activate&username=stu_new_01&code=ACT-889900',
        },
      ],
      addedExisting: ['stu_exist_02'],
      alreadyInClass: ['stu_member_03'],
      failed: [{ username: 'stu_bad_04', reason: '账号已被停用' }],
    });

    const { unmount } = renderAt('/classes');
    fireEvent.click(await screen.findByRole('button', { name: /批量录入学生/ }));
    const textarea = await screen.findByLabelText(/学生用户名列表/);
    fireEvent.change(textarea, {
      target: { value: 'stu_new_01\nstu_exist_02\nstu_member_03\nstu_bad_04' },
    });
    fireEvent.click(screen.getByRole('button', { name: /确认录入（4 人）/ }));

    expect(await screen.findByText(/新建待激活（1 人）/)).toBeInTheDocument();
    expect(screen.getByText(/ACT-889900/)).toBeInTheDocument();
    expect(screen.getByText(/7 天内一次性有效/)).toBeInTheDocument();
    expect(screen.getByText(/已有账号直接入班（1 人）/)).toBeInTheDocument();
    expect(screen.getByText('stu_exist_02')).toBeInTheDocument();
    expect(screen.getByText(/已在班（1 人）/)).toBeInTheDocument();
    expect(screen.getByText('stu_member_03')).toBeInTheDocument();
    expect(screen.getByText(/导入失败（1 人）/)).toBeInTheDocument();
    expect(screen.getByText(/stu_bad_04：账号已被停用/)).toBeInTheDocument();

    vi.useFakeTimers();
    const schedule = vi.fn(window.setTimeout);
    const cancel = vi.fn(window.clearTimeout);
    vi.stubGlobal('setTimeout', schedule);
    vi.stubGlobal('clearTimeout', cancel);
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /复制激活码/ }));
        fireEvent.click(screen.getByRole('button', { name: /复制激活链接/ }));
      });
      expect(writeText).toHaveBeenCalledWith('ACT-889900');
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining('/login?mode=activate&username=stu_new_01&code=ACT-889900'),
      );
      const copyTimers = schedule.mock.calls.flatMap(([, delay], index) =>
        delay === 2000 ? [schedule.mock.results[index].value] : [],
      );
      expect(copyTimers).toHaveLength(2);
      cancel.mockClear();
      unmount();
      for (const timer of copyTimers) expect(cancel).toHaveBeenCalledWith(timer);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('#118 LoginPage：支持 ?mode=activate&username=&code= 预填、过期报错与激活直达学生作业主页', async () => {
    mockStudentApi.activateStudent
      .mockRejectedValueOnce(new ApiError(410, '激活码已过期或已使用', true))
      .mockResolvedValueOnce({ user: studentUser });

    renderAt('/login?mode=activate&username=stu_chen&code=ACT-123456');

    expect(await screen.findByRole('heading', { name: '激活学生账号' })).toBeInTheDocument();
    expect(screen.getByLabelText('学生用户名')).toHaveValue('stu_chen');
    expect(screen.getByLabelText(/激活码/)).toHaveValue('ACT-123456');

    fireEvent.change(screen.getByLabelText(/设置登录密码/), {
      target: { value: 'StrongPass1234!' },
    });
    fireEvent.change(screen.getByLabelText('确认密码'), {
      target: { value: 'StrongPass1234!' },
    });

    // 首次提交收到 410 过期提示
    fireEvent.click(screen.getByRole('button', { name: /设密并激活进入作业中心/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('激活码已过期或已使用');

    // 更换新激活码再次提交，成功直达学生作业主页
    fireEvent.change(screen.getByLabelText(/激活码/), { target: { value: 'ACT-FRESH99' } });
    fireEvent.click(screen.getByRole('button', { name: /设密并激活进入作业中心/ }));

    await waitFor(() => {
      expect(mockStudentApi.activateStudent).toHaveBeenLastCalledWith({
        username: 'stu_chen',
        activationCode: 'ACT-FRESH99',
        password: 'StrongPass1234!',
      });
    });
    expect(await screen.findByText('学生作业主页')).toBeInTheDocument();
  });

  it('#119 AdminEnginesPage & SettingsPage：区分文本连通、视觉读图验证与配置变更待重测', async () => {
    const engines: AdminEngineSummary[] = [
      {
        id: 'eng-1',
        ownerId: 'u-admin',
        ownerUsername: 'admin_root',
        name: '视觉主引擎',
        api: 'openai-completions',
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-4o',
        thinking: 'off',
        embeddingModel: null,
        shared: true,
        inputCost: 2.5,
        outputCost: 10,
        hasApiKey: true,
        createdAt: '2026-04-01T00:00:00.000Z',
        lastTestStatus: 'ok',
        visionVerified: true,
        probeStale: false,
      },
      {
        id: 'eng-2',
        ownerId: 'u-admin',
        ownerUsername: 'admin_root',
        name: '纯文本模型',
        api: 'openai-completions',
        baseUrl: 'https://api.example.com/v1',
        model: 'deepseek-chat',
        thinking: 'off',
        embeddingModel: null,
        shared: true,
        inputCost: 0.5,
        outputCost: 1,
        hasApiKey: true,
        createdAt: '2026-04-01T00:00:00.000Z',
        lastTestStatus: 'vision_failed',
        visionVerified: false,
        visionTestedAt: '2026-04-01T00:10:00.000Z',
        probeStale: false,
      },
      {
        id: 'eng-3',
        ownerId: 'u-admin',
        ownerUsername: 'admin_root',
        name: '新建未测模型',
        api: 'openai-completions',
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-4.1',
        thinking: 'off',
        embeddingModel: null,
        shared: true,
        inputCost: 1,
        outputCost: 4,
        hasApiKey: true,
        createdAt: '2026-04-01T00:00:00.000Z',
        lastTestStatus: null,
        visionVerified: false,
        lastTestedAt: null,
        visionTestedAt: null,
        probeStale: false,
      },
    ];
    mockAdminApi.listEngines.mockResolvedValue(engines);
    mockApi.testProvider
      .mockResolvedValueOnce({
        ok: true,
        textOk: true,
        visionOk: false,
        visionError: '模型不支持 image_url',
        testedAt: '2026-04-02T00:00:00.000Z',
        probeStale: false,
      })
      .mockRejectedValueOnce(new ApiError(502, '网关超时'));
    mockApi.updateProvider.mockResolvedValueOnce({
      ...engines[0],
      model: 'gpt-4.1-mini',
      probeStale: true,
    });

    const enginesView = renderAt('/admin/engines');
    expect(await screen.findByText('视觉读图已验证')).toBeInTheDocument();
    // vision_failed 引擎同时展示文本连通与未支持视觉；新建未测引擎展示中性「待测试」而非误亮红色「未支持视觉」
    expect(screen.getAllByText('文本连通')).toHaveLength(2);
    expect(screen.getAllByText('未支持视觉')).toHaveLength(1);
    expect(screen.getByText('待测试')).toBeInTheDocument();

    // 点击纯文本模型连通测试：传 { verifyVision: true }
    const testBtns = screen.getAllByRole('button', { name: '连通测试' });
    fireEvent.click(testBtns[1]);
    await waitFor(() =>
      expect(mockApi.testProvider).toHaveBeenCalledWith('eng-2', { verifyVision: true }),
    );
    expect((await screen.findAllByText(/模型不支持 image_url/)).length).toBeGreaterThan(0);

    // 点击新建未测模型测试但返回 502 失败：仅显示「连通失败」，不得误标「未支持视觉」
    fireEvent.click(testBtns[2]);
    expect(await screen.findByText('连通失败')).toBeInTheDocument();
    expect(screen.getAllByText('未支持视觉')).toHaveLength(1);

    // 编辑第一个引擎修改模型：弹窗展示待重测提醒，保存后卡片即时标为「配置已修改，需重新测试」
    const editBtns = screen.getAllByRole('button', { name: '编辑' });
    fireEvent.click(editBtns[0]);
    const modelInput = await screen.findByDisplayValue('gpt-4o');
    fireEvent.change(modelInput, { target: { value: 'gpt-4.1-mini' } });
    expect(screen.getByText(/保存后该引擎将标为「待重新测试」/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    expect(await screen.findByText('配置已修改，需重新测试')).toBeInTheDocument();
    enginesView.unmount();

    // SettingsPage：当仅有 vision_failed 引擎时，绝不误导老师称“已就绪”
    mockApi.listProviders.mockResolvedValueOnce([
      {
        ...engines[1],
        visionVerified: false,
        lastTestStatus: 'vision_failed',
        probeStale: false,
      } as Provider,
    ]);
    const settingsFail = renderAt('/settings');
    expect(await screen.findByText(/未通过视觉读图验证或连通异常/)).toBeInTheDocument();
    expect(screen.queryByText(/AI 阅卷服务已就绪/)).toBeNull();
    settingsFail.unmount();

    // SettingsPage：当仅有从未测试的引擎时，展示中性待首次测试提示而非误报异常
    mockApi.listProviders.mockResolvedValueOnce([engines[2] as Provider]);
    const settingsUntested = renderAt('/settings');
    expect(await screen.findByText(/待管理员完成首次连通与视觉读图测试/)).toBeInTheDocument();
    settingsUntested.unmount();

    // SettingsPage：当仅有配置变更待重测引擎时，提示待管理员重新测试
    mockApi.listProviders.mockResolvedValueOnce([
      { ...engines[0], probeStale: true } as Provider,
    ]);
    renderAt('/settings');
    expect(await screen.findByText(/AI 引擎配置已修改，需管理员重新测试验证/)).toBeInTheDocument();
  });

  it('#120 AdminUsersPage：全部有效角色变更均需展示影响并二次确认，取消绝不发 PATCH 且保持原角色', async () => {
    const users = [
      { ...adminUser, stats: { batches: 0, submissions: 0, mistakes: 0, totalTokens: 0, estimatedCostUsd: 0 } },
      { ...teacherUser, stats: { batches: 2, submissions: 10, mistakes: 3, totalTokens: 1000, estimatedCostUsd: 0.1 } },
      { ...studentUser, stats: { batches: 0, submissions: 0, mistakes: 5, totalTokens: 0, estimatedCostUsd: 0 } },
    ];
    mockApi.listUsers.mockResolvedValue(users);
    mockApi.updateUser.mockResolvedValueOnce({ ...teacherUser, role: 'student' });

    renderAt('/admin/users');
    const teacherRoleSelect = await screen.findByRole('combobox', { name: '账号 teacher_lin 角色' });
    expect(teacherRoleSelect).toHaveTextContent('教师');

    // 教师 -> 学生：必须弹确认框，展示降级影响与会话立即吊销
    fireEvent.click(teacherRoleSelect);
    fireEvent.click(await screen.findByRole('option', { name: '学生' }));
    const dialog1 = await screen.findByRole('alertdialog');
    expect(within(dialog1).getByText(/教师 → 学生/)).toBeInTheDocument();
    expect(within(dialog1).getByText(/登录会话将立即吊销/)).toBeInTheDocument();
    expect(within(dialog1).getByText(/既有班级、作业与试卷资源将保留/)).toBeInTheDocument();
    expect(mockApi.updateUser).not.toHaveBeenCalled();

    // 点击取消：恢复原值且绝不发 PATCH
    fireEvent.click(within(dialog1).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(teacherRoleSelect).toHaveTextContent('教师');
    expect(mockApi.updateUser).not.toHaveBeenCalled();

    // 再次选择并确认：发出 PATCH
    fireEvent.click(teacherRoleSelect);
    fireEvent.click(await screen.findByRole('option', { name: '学生' }));
    const dialog2 = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog2).getByRole('button', { name: '确认变更' }));
    await waitFor(() => {
      expect(mockApi.updateUser).toHaveBeenCalledWith('u-teacher', { role: 'student' });
    });

    // 学生 -> 教师：同样需要二次确认
    const stuSelect = screen.getByRole('combobox', { name: '账号 stu_chen 角色' });
    fireEvent.click(stuSelect);
    fireEvent.click(await screen.findByRole('option', { name: '教师' }));
    const dialog3 = await screen.findByRole('alertdialog');
    expect(within(dialog3).getByText(/学生 → 教师/)).toBeInTheDocument();
  });

  it('#121 ClassesPage：刷新班级码先弹影响确认说明，确认后调用 refresh-code 并即时更新展示', async () => {
    mockApi.me.mockResolvedValue(teacherUser);
    let liveClass = { ...sampleClass };
    mockApi.listClasses.mockImplementation(async () => [liveClass]);
    mockApi.listClassStudents.mockResolvedValue([]);
    mockApi.refreshClassCode.mockImplementationOnce(async () => {
      liveClass = { ...liveClass, code: '987654' };
      return { class: liveClass, joinCode: '987654' };
    });

    renderAt('/classes');
    expect(await screen.findByText('654321')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /刷新班级码/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/旧班级码（654321）与旧注册链接将立即失效/)).toBeInTheDocument();
    expect(within(dialog).getByText(/已加入学生及历史作业、成绩与错题记录不受影响/)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: '确认刷新班级码' }));
    await waitFor(() => expect(mockApi.refreshClassCode).toHaveBeenCalledWith('cls-1'));
    expect(await screen.findByText('987654')).toBeInTheDocument();
  });

  it('回归 R2-P1-1：已登录会话打开 /login?mode=activate 不被 PublicLoginRoute 静默跳走并展示切换提示', async () => {
    mockApi.me.mockResolvedValue(teacherUser);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createMemoryRouter(routes, {
      initialEntries: ['/login?mode=activate&username=stu_chen&code=ACT-999'],
    });
    render(
      <AppProviders client={client}>
        <RouterProvider router={router} />
      </AppProviders>,
    );

    expect(await screen.findByDisplayValue('stu_chen')).toBeInTheDocument();
    expect(screen.getByDisplayValue('ACT-999')).toBeInTheDocument();
    expect(await screen.findByText(/当前浏览器已登录账号/)).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/login');
  });

  it('回归 R2-P2-4：管理员角色变更遇 409 冲突时在确认弹窗内展示行内错误提示', async () => {
    const users = [
      { ...adminUser, stats: { batches: 0, submissions: 0, mistakes: 0, totalTokens: 0, estimatedCostUsd: 0 } },
      { ...teacherUser, stats: { batches: 0, submissions: 0, mistakes: 0, totalTokens: 0, estimatedCostUsd: 0 } },
    ];
    mockApi.me.mockResolvedValue(adminUser);
    mockApi.listUsers.mockResolvedValue(users);
    mockApi.updateUser.mockRejectedValueOnce(new ApiError(409, '不能降级系统最后一位管理员'));

    renderAt('/admin/users');
    const teacherSelect = await screen.findByRole('combobox', { name: '账号 teacher_lin 角色' });
    fireEvent.click(teacherSelect);
    fireEvent.click(await screen.findByRole('option', { name: '学生' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '确认变更' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('不能降级系统最后一位管理员');
  });
});
