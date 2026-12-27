import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RouterProvider } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import type { PromptTemplateView, Provider, User } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  updatePrefs: vi.fn(),
  updatePassword: vi.fn(),
  listProviders: vi.fn(),
  listPromptTemplates: vi.fn(),
  listBatches: vi.fn(),
  listClasses: vi.fn(),
  listPapers: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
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

const BASE_TEACHER: User = {
  id: 'u-teacher',
  username: 'teacher_wang',
  role: 'teacher',
  disabled: false,
  prefs: {
    locale: 'zh-CN',
    providerId: 'p-1',
    embeddingMode: 'auto',
    defaultHighRes: false,
    defaultSolveBeforeGrade: false,
    defaultRecheckMode: 'off',
  },
  createdAt: '2026-04-01T00:00:00.000Z',
};

const ADMIN_USER: User = {
  ...BASE_TEACHER,
  id: 'u-admin',
  username: 'sys_admin',
  role: 'admin',
};

const PROVIDER_ONE: Provider = {
  id: 'p-1',
  ownerId: 'u-teacher',
  name: '主阅卷 GPT-5',
  api: 'openai-responses',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-5',
  thinking: 'medium',
  embeddingModel: 'text-embedding-3-small',
  shared: true,
  inputCost: 1.25,
  outputCost: 10,
  hasApiKey: true,
  createdAt: '2026-04-01T00:00:00.000Z',
};

const SAMPLE_TEMPLATES: PromptTemplateView[] = [
  {
    id: 'builtin-grade-strict',
    ownerId: null,
    scope: 'grade',
    name: '中高考严格过程版',
    description: '严审过程完整性与分类讨论。',
    body: '按中高考正式阅卷口径逐行核查关键推导步骤。',
    builtin: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'builtin-extract-fidelity',
    ownerId: null,
    scope: 'extract_paper',
    name: '高保真试卷提取版',
    description: '高保真还原题干公式与矢量配图。',
    body: '逐字逐式转录题干并生成矢量 SVG。',
    builtin: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

function setViewportWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', {
    writable: true,
    configurable: true,
    value: width,
  });
  window.dispatchEvent(new Event('resize'));
}

function renderSettings(path = '/settings') {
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

describe('教师端教学偏好瘦身回归套件', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setViewportWidth(1440);
    mockApi.me.mockResolvedValue(BASE_TEACHER);
    mockApi.listProviders.mockResolvedValue([PROVIDER_ONE]);
    mockApi.listPromptTemplates.mockResolvedValue(SAMPLE_TEMPLATES);
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.listTopics.mockResolvedValue([]);
    mockApi.listMistakes.mockResolvedValue([]);
    mockApi.updatePrefs.mockImplementation(async (patch) => ({
      ...BASE_TEACHER,
      prefs: { ...BASE_TEACHER.prefs, ...patch },
    }));
  });

  afterEach(() => {
    cleanup();
    setViewportWidth(1440);
  });

  it('单页案头：保留三档预设、细项开关、批改要求，改密移至账号菜单，彻底移除 AI 引擎接入与向量检索工程项', async () => {
    renderSettings('/settings');

    expect(await screen.findByRole('heading', { name: '教学偏好' })).toBeInTheDocument();
    expect(await screen.findByText('AI 阅卷服务已就绪 · 由学校管理员统一接入与维护')).toBeInTheDocument();

    // AI 引擎接入、场景模型分流与向量检索工程开关全部不再出现
    expect(screen.queryByRole('button', { name: /接入 AI 引擎/ })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'AI 引擎' })).toBeNull();
    expect(screen.queryByLabelText('检索匹配方式')).toBeNull();
    expect(screen.queryByLabelText('外接向量模型通道')).toBeNull();
    expect(screen.queryByLabelText('整卷阅卷默认模型')).toBeNull();

    // 教学偏好主体仍在：三档预设 + 三个细项开关 + 批改要求
    expect(screen.getByRole('button', { name: /轻快作业/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /标准均衡/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /大考严谨/ })).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: '高清原卷识别' })).toBeInTheDocument();
    expect(
      screen.getByRole('switch', { name: '无参考答案时先独立解题定标准' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: '高分题与存疑题二次独立复核' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: '批改要求' })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('button', { name: /账号菜单/ }), { key: 'Enter' });
    const preferences = await screen.findByRole('menuitem', { name: '教学偏好' });
    expect(preferences).toBeVisible();
    fireEvent.keyDown(preferences, { key: 'Escape' });
    expect(screen.queryByText(/Prompt|账号安全|输出契约/)).toBeNull();
    expect(screen.queryByLabelText(/当前密码/)).toBeNull();

    // 普通教师看不到管理后台配置入口
    expect(screen.queryByRole('link', { name: /前往管理后台配置 AI 引擎/ })).toBeNull();
  });

  it('未配置全校引擎（或管理员仅看见他人历史私有引擎）时给出未接入提示；管理员额外看到前往 /admin/engines 的入口', async () => {
    mockApi.me.mockResolvedValue(ADMIN_USER);
    // 列表虽非空，但仅有其他教师遗留的 shared: false 私有引擎 -> 绝不能误报「已就绪」
    mockApi.listProviders.mockResolvedValue([
      {
        ...PROVIDER_ONE,
        id: 'p-other-priv',
        ownerId: 'u-other-teacher',
        shared: false,
      },
    ]);
    renderSettings('/settings');

    expect(
      await screen.findByText('当前尚未配置全校 AI 引擎，请联系管理员在管理后台接入'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/AI 阅卷服务已就绪/)).toBeNull();
    const adminLink = screen.getByRole('link', { name: /前往管理后台配置 AI 引擎/ });
    expect(adminLink).toHaveAttribute('href', '/admin/engines');
  });

  it('3 档批改策略预设与 3 个精细开关双向同步，支持自定义组合徽章提示', async () => {
    let currentTeacher: User = {
      ...BASE_TEACHER,
      prefs: {
        ...BASE_TEACHER.prefs,
        defaultHighRes: false,
        defaultSolveBeforeGrade: false,
        defaultRecheckMode: 'off',
      },
    };
    mockApi.me.mockImplementation(async () => currentTeacher);
    mockApi.updatePrefs.mockImplementation(async (patch) => {
      currentTeacher = {
        ...currentTeacher,
        prefs: { ...currentTeacher.prefs, ...patch },
      };
      return currentTeacher;
    });

    renderSettings('/settings');

    const lightPreset = await screen.findByRole('button', { name: /轻快作业/ });
    const balancedPreset = screen.getByRole('button', { name: /标准均衡/ });
    const rigorousPreset = screen.getByRole('button', { name: /大考严谨/ });

    expect(lightPreset).toHaveAttribute('aria-pressed', 'true');
    expect(balancedPreset).toHaveAttribute('aria-pressed', 'false');
    expect(rigorousPreset).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByText('当前为自定义组合')).toBeNull();

    // 点击「大考严谨」一次性保存三项偏好，下方 3 个精细开关同步全部开启
    fireEvent.click(rigorousPreset);
    await waitFor(() => {
      expect(mockApi.updatePrefs).toHaveBeenLastCalledWith({
        defaultHighRes: true,
        defaultSolveBeforeGrade: true,
        defaultRecheckMode: 'smart',
      });
    });
    await waitFor(() => {
      expect(rigorousPreset).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByRole('switch', { name: '高清原卷识别' })).toHaveAttribute(
        'data-state',
        'checked',
      );
      expect(screen.getByRole('switch', { name: '无参考答案时先独立解题定标准' })).toHaveAttribute(
        'data-state',
        'checked',
      );
      expect(screen.getByRole('switch', { name: '高分题与存疑题二次独立复核' })).toHaveAttribute(
        'data-state',
        'checked',
      );
    });

    // 单独关闭「自动复核」后，三项变为非预设组合 -> 顶部展示「当前为自定义组合」中性徽章
    fireEvent.click(screen.getByRole('switch', { name: '高分题与存疑题二次独立复核' }));
    await waitFor(() => {
      expect(mockApi.updatePrefs).toHaveBeenLastCalledWith({ defaultRecheckMode: 'off' });
    });
    expect(await screen.findByText('当前为自定义组合')).toBeInTheDocument();
    expect(lightPreset).toHaveAttribute('aria-pressed', 'false');
    expect(balancedPreset).toHaveAttribute('aria-pressed', 'false');
    expect(rigorousPreset).toHaveAttribute('aria-pressed', 'false');

    // 再点回「标准均衡」 -> 三项切回 (true, false, off)，自定义徽章消失
    fireEvent.click(balancedPreset);
    await waitFor(() => {
      expect(mockApi.updatePrefs).toHaveBeenLastCalledWith({
        defaultHighRes: true,
        defaultSolveBeforeGrade: false,
        defaultRecheckMode: 'off',
      });
    });
    await waitFor(() => {
      expect(balancedPreset).toHaveAttribute('aria-pressed', 'true');
      expect(screen.queryByText('当前为自定义组合')).toBeNull();
    });
  });

  it('修改密码表单保持 12 位下限、两次一致校验、同帧防重提交锁与 pending 输入禁用，成功后清空', async () => {
    let resolvePwd!: (val: { ok: boolean }) => void;
    mockApi.updatePassword.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePwd = resolve;
        }),
    );
    renderSettings('/batches');
    const account = await screen.findByRole('button', { name: /账号菜单/ });
    fireEvent.keyDown(account, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '修改密码' }));
    const oldPwd = await screen.findByLabelText(/当前密码/);
    const newPwd = screen.getByLabelText(/新密码（至少 12 位）/);
    const confirmPwd = screen.getByLabelText(/确认新密码/);
    const submitPwd = screen.getByRole('button', { name: '确认修改' });

    // 短于 12 位必须拦截
    fireEvent.change(oldPwd, { target: { value: 'OldPassword1234' } });
    fireEvent.change(newPwd, { target: { value: 'short12345' } });
    fireEvent.change(confirmPwd, { target: { value: 'short12345' } });
    fireEvent.click(submitPwd);
    expect(await screen.findByText('新密码长度至少需要 12 位')).toBeInTheDocument();
    expect(mockApi.updatePassword).not.toHaveBeenCalled();

    // 两次输入不一致必须拦截
    fireEvent.change(newPwd, { target: { value: 'NewStrongPass2026!' } });
    fireEvent.change(confirmPwd, { target: { value: 'DifferentPass2026!' } });
    fireEvent.click(submitPwd);
    expect(mockApi.updatePassword).not.toHaveBeenCalled();

    // 合法 12+ 位密码同帧连续两次提交：useSubmitLock 必须拦截第二次请求，pending 期间禁用密码框
    fireEvent.change(confirmPwd, { target: { value: 'NewStrongPass2026!' } });
    const form = (submitPwd as HTMLButtonElement).form!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => {
      expect(mockApi.updatePassword).toHaveBeenCalledTimes(1);
      expect(mockApi.updatePassword).toHaveBeenCalledWith({
        oldPassword: 'OldPassword1234',
        newPassword: 'NewStrongPass2026!',
      });
    });
    expect(oldPwd).toBeDisabled();
    expect(newPwd).toBeDisabled();
    expect(confirmPwd).toBeDisabled();

    resolvePwd({ ok: true });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(account).toHaveFocus());
    fireEvent.keyDown(account, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '修改密码' }));
    expect(await screen.findByLabelText(/当前密码/)).toHaveValue('');
    expect(screen.getByLabelText(/新密码（至少 12 位）/)).toHaveValue('');
    expect(screen.getByLabelText(/确认新密码/)).toHaveValue('');
  });

  it('保存失败保留原默认，重试同一设置，并过滤其他教师的个人要求', async () => {
    mockApi.listPromptTemplates.mockResolvedValue([
      ...SAMPLE_TEMPLATES,
      { ...SAMPLE_TEMPLATES[0], id: 'other', builtin: false, ownerId: 'other', name: '别人的要求' },
    ]);
    mockApi.updatePrefs.mockRejectedValueOnce(new Error('网络中断'));
    renderSettings('/settings?section=prompts');
    expect(await screen.findByText('当前默认')).toBeInTheDocument();
    expect(screen.queryByText('别人的要求')).toBeNull();
    const hd = screen.getByRole('switch', { name: '高清原卷识别' });
    fireEvent.click(hd);
    const retry = await screen.findByRole('button', { name: '重试' });
    expect(hd).not.toBeChecked();
    fireEvent.click(retry);
    await waitFor(() => expect(hd).toBeChecked());
    expect(mockApi.updatePrefs).toHaveBeenCalledTimes(2);
  });
});
