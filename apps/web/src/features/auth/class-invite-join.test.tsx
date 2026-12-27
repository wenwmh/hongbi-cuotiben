import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RouterProvider } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';
import { ApiError } from '@/lib/api';
import { resolvePostAuthPath } from '@/lib/authRouting';
import { RecoverableErrorCard } from '@/components/ui/recoverable-error';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  login: vi.fn(),
  updatePassword: vi.fn(),
  logout: vi.fn(),
  listClasses: vi.fn(),
  listBatches: vi.fn(),
  listPapers: vi.fn(),
  listProviders: vi.fn(),
  listPromptTemplates: vi.fn(),
  getAdminOverview: vi.fn(),
}));

const mockStudentApi = vi.hoisted(() => ({
  registerStudent: vi.fn(),
  activateStudent: vi.fn(),
  joinClass: vi.fn(),
  listMyClasses: vi.fn(),
  listMyAssignments: vi.fn(),
  listMyMistakes: vi.fn(),
}));

const mockAssignmentsApi = vi.hoisted(() => ({
  listAssignments: vi.fn(),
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
      ...mockAssignmentsApi,
    },
  };
});

const STUDENT_USER = {
  id: 'stu-1',
  username: 'lin_xiao',
  role: 'student' as const,
  disabled: false,
  prefs: { locale: 'zh-CN' },
  createdAt: '2026-04-01T00:00:00.000Z',
};

const TEACHER_USER = {
  id: 't-1',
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

const ADMIN_USER = {
  id: 'adm-1',
  username: 'admin_root',
  role: 'admin' as const,
  disabled: false,
  prefs: { locale: 'zh-CN' },
  createdAt: '2026-04-01T00:00:00.000Z',
};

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

describe('#135 统一班级邀请链接（/join）与 #138 可恢复错误卡', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockRejectedValue(new ApiError(401, '未登录'));
    mockApi.logout.mockResolvedValue(undefined);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.listProviders.mockResolvedValue([]);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.getAdminOverview.mockResolvedValue({
      users: { total: 10, teachers: 2, students: 7, admins: 1, disabled: 0 },
      classes: { total: 2 },
      batches: { total: 3 },
      submissions: { total: 5 },
      engines: { total: 1, shared: 1, active: 1 },
      usage: { totalTokens: 0, estimatedCostUsd: 0 },
    });
    mockAssignmentsApi.listAssignments.mockResolvedValue([]);
    mockStudentApi.listMyClasses.mockResolvedValue([]);
    mockStudentApi.listMyAssignments.mockResolvedValue([]);
    mockStudentApi.listMyMistakes.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('防开放重定向：resolvePostAuthPath 放行学生 /join（含合法 code），严拒 //evil.com 等绕过', () => {
    expect(resolvePostAuthPath('student', '/join')).toBe('/join');
    expect(resolvePostAuthPath('student', '/join?code=382914')).toBe('/join?code=382914');
    expect(resolvePostAuthPath('student', '/join?code=382914&extra=1#hash')).toBe('/join?code=382914');
    expect(resolvePostAuthPath('student', '/student/assignments/asgn-1')).toBe('/student/assignments/asgn-1');

    // 开放重定向与越权路径全部拦截回学生默认首页
    expect(resolvePostAuthPath('student', '//evil.com')).toBe('/student/assignments');
    expect(resolvePostAuthPath('student', '///evil.com/join?code=382914')).toBe('/student/assignments');
    expect(resolvePostAuthPath('student', 'https://evil.com/join?code=382914')).toBe('/student/assignments');
    expect(resolvePostAuthPath('student', '/\\evil.com')).toBe('/student/assignments');
    expect(resolvePostAuthPath('student', '/join//evil.com')).toBe('/student/assignments');
    expect(resolvePostAuthPath('student', '/join/../../batches')).toBe('/student/assignments');
    expect(resolvePostAuthPath('student', 'javascript:alert(1)')).toBe('/student/assignments');
    expect(resolvePostAuthPath('student', '/batches')).toBe('/student/assignments');
    expect(resolvePostAuthPath('student', '/admin/overview')).toBe('/student/assignments');
  });

  it('访问者 1（已登录学生）：展示确认入班卡片，精准处理成功加入、已在班级中、无效码原地修正及网络重试', async () => {
    mockApi.me.mockResolvedValue(STUDENT_USER);
    mockStudentApi.joinClass
      .mockRejectedValueOnce(new ApiError(404, '未找到对应班级，请核对班级码'))
      .mockRejectedValueOnce(new ApiError(500, '服务暂时繁忙'))
      .mockResolvedValueOnce({
        joined: true,
        alreadyMember: false,
        class: { id: 'c1', name: '八年级 3 班', code: '382914' },
      });

    const { router } = renderAt('/join?code=999999');

    expect(await screen.findByRole('heading', { name: '确认加入该班级' })).toBeInTheDocument();
    // 严守 #121 与显式确认：仅挂载不自动调用 joinClass
    expect(mockStudentApi.joinClass).not.toHaveBeenCalled();

    const codeInput = screen.getByLabelText(/6 位班级码/) as HTMLInputElement;
    expect(codeInput.value).toBe('999999');

    // 1. 班级码无效（404）-> 展示可恢复错误卡且允许原地修改重输
    fireEvent.click(screen.getByRole('button', { name: '确认加入该班级' }));
    expect(await screen.findByText('班级码无效或已失效')).toBeInTheDocument();
    expect(screen.getByText('未找到对应班级，请核对班级码')).toBeInTheDocument();

    // 2. 原地修正为正确 6 位码，遇 500 展示重试按钮
    fireEvent.change(codeInput, { target: { value: '382914' } });
    fireEvent.click(screen.getByRole('button', { name: '确认加入该班级' }));
    expect(await screen.findByText('暂时未能完成加入，请重试')).toBeInTheDocument();

    // 3. 点击重试成功加入，展示接口返回的真实班名 + 一键进入作业首页
    fireEvent.click(screen.getByRole('button', { name: '重新确认加入' }));
    expect(await screen.findByRole('heading', { name: '已成功加入「八年级 3 班」' })).toBeInTheDocument();
    expect(mockStudentApi.joinClass).toHaveBeenLastCalledWith('382914');

    fireEvent.click(screen.getByRole('button', { name: '进入作业首页' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/student/assignments'));
  });

  it('访问者 1（已登录学生 · 已在班级中）：清晰友好提示不报错红屏，支持直接进入作业', async () => {
    mockApi.me.mockResolvedValue(STUDENT_USER);
    mockStudentApi.joinClass.mockResolvedValueOnce({
      joined: false,
      alreadyMember: true,
      class: { id: 'c1', name: '八年级 3 班', code: '382914' },
    });

    const { router } = renderAt('/join?code=382914');
    fireEvent.click(await screen.findByRole('button', { name: '确认加入该班级' }));

    expect(await screen.findByRole('heading', { name: '你已在「八年级 3 班」中' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '进入作业首页' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/student/assignments'));
  });

  it('访问者 2（已登录教师 / 管理员）：严禁误触发学生入班，支持退出留码切换学生账号及返回工作台', async () => {
    mockApi.me.mockResolvedValue(TEACHER_USER);
    const { router } = renderAt('/join?code=382914');

    expect(
      await screen.findByText(/当前登录为教师\/管理员账号，请切换学生本人账号后再使用此邀请链接/),
    ).toBeInTheDocument();
    expect(mockStudentApi.joinClass).not.toHaveBeenCalled();

    // 点击「退出并切换学生账号（保留本邀请码）」：登出后留在 /join?code=382914 且邀请码不丢
    fireEvent.click(screen.getByRole('button', { name: /退出并切换学生账号（保留本邀请码）/ }));
    await waitFor(() => expect(mockApi.logout).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/已保留班级码 382914/)).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/join');
    expect(router.state.location.search).toBe('?code=382914');

    // 管理员点击「返回工作台」回到 /admin/overview
    mockApi.me.mockResolvedValue(ADMIN_USER);
    const adminView = renderAt('/join?code=382914');
    expect(await adminView.findByText(/管理员账号 · admin_root/)).toBeInTheDocument();
    fireEvent.click(adminView.getByRole('button', { name: '返回工作台' }));
    await waitFor(() => expect(adminView.router.state.location.pathname).toBe('/admin/overview'));
    expect(mockStudentApi.joinClass).not.toHaveBeenCalled();
  });

  it('访问者 3（未登录老生）：同页登录失败保留邀请码，登录成功后自动衔接确认入班页', async () => {
    mockApi.login
      .mockRejectedValueOnce(new ApiError(401, '用户名或密码错误', true))
      .mockResolvedValueOnce(STUDENT_USER);
    mockStudentApi.joinClass.mockResolvedValueOnce({
      joined: true,
      alreadyMember: false,
      class: { id: 'c1', name: '八年级 3 班', code: '382914' },
    });

    const { router } = renderAt('/join?code=382914');
    fireEvent.click(await screen.findByRole('tab', { name: /已有账号，登录并加入/ }));
    expect(screen.getByText(/已保留班级码 382914/)).toBeInTheDocument();

    // 首次登录失败：保留邀请码并展示可恢复提示
    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'lin_xiao' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'wrong-pass' } });
    fireEvent.click(screen.getByRole('button', { name: '登录并加入班级' }));
    expect(await screen.findByText('用户名或密码错误')).toBeInTheDocument();
    expect(router.state.location.search).toBe('?code=382914');

    // 更正密码登录成功 -> 直接进入已登录学生确认入班卡片并保留 382914
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'correct-pass-1234' } });
    fireEvent.click(screen.getByRole('button', { name: '登录并加入班级' }));

    expect(await screen.findByRole('heading', { name: '确认加入该班级' })).toBeInTheDocument();
    expect((screen.getByLabelText(/6 位班级码/) as HTMLInputElement).value).toBe('382914');
    expect(router.state.location.pathname).toBe('/join');

    fireEvent.click(screen.getByRole('button', { name: '确认加入该班级' }));
    expect(await screen.findByRole('heading', { name: '已成功加入「八年级 3 班」' })).toBeInTheDocument();
  });

  it('临时密码登录后先改密，再使用原邀请链接的前导零班级码确认入班', async () => {
    const user = { ...STUDENT_USER, username: '00123' };
    mockApi.login.mockResolvedValueOnce({ ...user, mustChangePassword: true });
    mockApi.updatePassword.mockImplementationOnce(async () => {
      mockApi.me.mockResolvedValue(user);
    });
    mockStudentApi.joinClass.mockResolvedValueOnce({
      joined: true, alreadyMember: false, class: { id: 'c1', name: '一班', code: '001234' },
    });
    const { router } = renderAt('/join?code=001234');
    fireEvent.click(await screen.findByRole('tab', { name: /已有账号，登录并加入/ }));
    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: user.username } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: '01234567' } });
    fireEvent.click(screen.getByRole('button', { name: '登录并加入班级' }));

    expect(await screen.findByRole('heading', { name: '首次登录，请设置正式密码' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '确认加入该班级' })).toBeNull();
    fireEvent.change(screen.getByLabelText('临时密码'), { target: { value: '01234567' } });
    fireEvent.change(screen.getByLabelText(/正式密码（/), { target: { value: 'StudentPass2026!' } });
    fireEvent.change(screen.getByLabelText('确认正式密码'), { target: { value: 'StudentPass2026!' } });
    fireEvent.click(screen.getByRole('button', { name: '保存并继续' }));

    expect(await screen.findByLabelText(/6 位班级码/)).toHaveValue('001234');
    expect(mockApi.updatePassword).toHaveBeenCalledWith({ oldPassword: '01234567', newPassword: 'StudentPass2026!' });
    expect(router.state.location).toMatchObject({ pathname: '/join', search: '?code=001234' });
    expect(mockStudentApi.joinClass).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '确认加入该班级' }));
    expect(await screen.findByRole('heading', { name: '已成功加入「一班」' })).toBeVisible();
    expect(mockStudentApi.joinClass).toHaveBeenCalledWith('001234');
  });

  it('访问者 3（标准 /login?next=/join?code= 路径）：登录页展示留码提示并经 resolvePostAuthPath 回到 /join', async () => {
    mockApi.login.mockResolvedValueOnce(STUDENT_USER);
    const { router } = renderAt('/login?next=%2Fjoin%3Fcode%3D382914');

    expect(await screen.findByText(/登录后将自动回到加入班级确认页（班级码 382914）/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'lin_xiao' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'student-pass-1234' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/join');
      expect(router.state.location.search).toBe('?code=382914');
    });
    expect(await screen.findByRole('heading', { name: '确认加入该班级' })).toBeInTheDocument();
  });

  it('注册页修改邀请码后，登录提示和确认入班页均使用新码', async () => {
    mockApi.login.mockResolvedValueOnce(STUDENT_USER);
    const { router } = renderAt('/login?next=%2Fjoin%3Fcode%3D382914');
    fireEvent.click(await screen.findByRole('button', { name: /注册学生账号/ }));
    const code = await screen.findByLabelText(/班级码/);
    expect(code).toHaveValue('382914');
    fireEvent.change(code, { target: { value: '999888' } });
    fireEvent.click(screen.getByRole('button', { name: /返回登录/ }));

    await waitFor(() => {
      expect(screen.getByText(/登录后将自动回到加入班级确认页（班级码 999888）/)).toBeVisible();
    });
    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'lin_xiao' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'student-pass-1234' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByRole('heading', { name: '确认加入该班级' })).toBeInTheDocument();
    expect(router.state.location.search).toBe('?code=999888');
    expect(screen.getByLabelText(/6 位班级码/)).toHaveValue('999888');
    expect(mockStudentApi.joinClass).not.toHaveBeenCalled();
  });

  it('访问者 4（未登录新生）：预填 6 位码一步注册入班；遇重名冲突一键切至登录并保留邀请码与用户名', async () => {
    mockStudentApi.registerStudent
      .mockRejectedValueOnce(new ApiError(409, '该用户名已存在', true))
      .mockResolvedValueOnce({
        user: STUDENT_USER,
        joinedClass: { id: 'c1', name: '八年级 3 班', code: '382914' },
      });

    const view1 = renderAt('/join?code=382914');
    expect(await screen.findByText('已填入班级码 382914，注册后将自动加入班级')).toBeInTheDocument();
    expect((screen.getByLabelText(/班级码/) as HTMLInputElement).value).toBe('382914');
    // 严守 #121：匿名访问绝不调用班级查询/加入接口
    expect(mockStudentApi.joinClass).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'lin_xiao' } });
    fireEvent.change(screen.getByLabelText(/登录密码/), { target: { value: 'student-secure-1234' } });
    fireEvent.change(screen.getByLabelText('确认密码'), { target: { value: 'student-secure-1234' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并加入班级' }));

    // 409 重名冲突 -> 清晰引导一键切至登录并保留用户名与邀请码
    expect(await screen.findByText('该用户名已被注册')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '改用已有账号登录并加入' }));
    expect(await screen.findByText(/已保留班级码 382914/)).toBeInTheDocument();
    expect((screen.getByLabelText('用户名') as HTMLInputElement).value).toBe('lin_xiao');
    view1.unmount();

    // 全新用户名注册成功直达作业首页
    const view2 = renderAt('/join?code=382914');
    fireEvent.change(await screen.findByLabelText('用户名'), { target: { value: 'new_stu_01' } });
    fireEvent.change(screen.getByLabelText(/登录密码/), { target: { value: 'student-secure-1234' } });
    fireEvent.change(screen.getByLabelText('确认密码'), { target: { value: 'student-secure-1234' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并加入班级' }));

    await waitFor(() => {
      expect(mockStudentApi.registerStudent).toHaveBeenLastCalledWith({
        username: 'new_stu_01',
        password: 'student-secure-1234',
        classCode: '382914',
      });
    });
    await waitFor(() => expect(view2.router.state.location.pathname).toBe('/student/assignments'));
  });

  it('向后兼容历史链接：/login?mode=register&code= 与 /login?code= 无缝转发至 /join，且已登录学生不被踢回首页', async () => {
    mockApi.me.mockResolvedValue(STUDENT_USER);

    const legacyRegister = renderAt('/login?mode=register&code=382914');
    await waitFor(() => {
      expect(legacyRegister.router.state.location.pathname).toBe('/join');
      expect(legacyRegister.router.state.location.search).toBe('?code=382914');
    });
    expect(await screen.findByRole('heading', { name: '确认加入该班级' })).toBeInTheDocument();
    legacyRegister.unmount();

    const legacyShort = renderAt('/login?code=904512');
    await waitFor(() => {
      expect(legacyShort.router.state.location.pathname).toBe('/join');
      expect(legacyShort.router.state.location.search).toBe('?code=904512');
    });
    expect((await screen.findByLabelText(/6 位班级码/) as HTMLInputElement).value).toBe('904512');
  });

  it('#118 无回归：/login?mode=activate&username=&code= 绝不被转发到 /join，未登录与已登录均可激活', async () => {
    mockApi.me.mockResolvedValue(TEACHER_USER);
    mockStudentApi.activateStudent.mockResolvedValueOnce({ user: STUDENT_USER });

    const { router } = renderAt('/login?mode=activate&username=stu_chen&code=ACT-123456');
    expect(await screen.findByRole('heading', { name: '激活学生账号' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/login');
    expect(screen.getByLabelText('学生用户名')).toHaveValue('stu_chen');
    expect(screen.getByLabelText(/激活码/)).toHaveValue('ACT-123456');
    expect(await screen.findByText(/当前浏览器已登录账号/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/设置登录密码/), { target: { value: 'StrongPass1234!' } });
    fireEvent.change(screen.getByLabelText('确认密码'), { target: { value: 'StrongPass1234!' } });
    fireEvent.click(screen.getByRole('button', { name: /设密并激活进入作业中心/ }));

    await waitFor(() => expect(router.state.location.pathname).toBe('/student/assignments'));
  });

  it('#138 RecoverableErrorCard：冷瓷纯白纸面 + 2px 朱砂左线 + <=6px 圆角 + >=44px 触控热区', () => {
    const onRetry = vi.fn();
    const onSecondary = vi.fn();
    render(
      <RecoverableErrorCard
        title="照片上传中断"
        description="已选的 3 张答卷照片已为你保留，网络恢复后可直接重传。"
        detail="连接超时，请检查 Wi-Fi 或移动网络"
        onRetry={onRetry}
        retryLabel="重新上传"
        secondaryAction={{ label: '返回检查照片', onClick: onSecondary }}
      />,
    );

    const card = screen.getByRole('alert');
    expect(card).toHaveClass('bg-[var(--bg-surface)]', 'border-l-2', 'border-l-[var(--verdict-wrong)]', 'rounded-[6px]');
    expect(screen.getByText('照片上传中断')).toBeInTheDocument();
    expect(screen.getByText('连接超时，请检查 Wi-Fi 或移动网络')).toBeInTheDocument();

    const retryBtn = screen.getByRole('button', { name: '重新上传' });
    const secondaryBtn = screen.getByRole('button', { name: '返回检查照片' });
    expect(retryBtn).toHaveClass('min-h-[44px]');
    expect(secondaryBtn).toHaveClass('min-h-[44px]');

    fireEvent.click(retryBtn);
    fireEvent.click(secondaryBtn);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onSecondary).toHaveBeenCalledTimes(1);
  });
});
