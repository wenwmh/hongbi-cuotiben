import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { ...actual.api, ...mockApi },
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

const PROVIDER_TWO: Provider = {
  id: 'p-2',
  ownerId: 'u-teacher',
  name: '复核 Claude',
  api: 'anthropic-messages',
  baseUrl: 'https://api.anthropic.com',
  model: 'claude-sonnet-4-6',
  thinking: 'high',
  embeddingModel: null,
  shared: false,
  inputCost: 3,
  outputCost: 15,
  hasApiKey: true,
  createdAt: '2026-04-02T00:00:00.000Z',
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

async function selectRadixOption(trigger: HTMLElement, optionText: RegExp | string) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(trigger);
  const option = await screen.findByRole('option', { name: optionText });
  fireEvent.click(option);
}

describe('SettingsPage UX 信息架构重构回归套件', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setViewportWidth(1440);
    mockApi.me.mockResolvedValue(BASE_TEACHER);
    mockApi.listProviders.mockResolvedValue([PROVIDER_ONE]);
    mockApi.getModelCatalog.mockResolvedValue({
      source: 'models_dev',
      sourceUrl: 'https://models.dev/api.json',
      updatedAt: '2026-04-10T08:00:00.000Z',
      modelCount: 2,
      fallbackUsed: false,
      entries: [
        {
          id: 'deepseek-chat',
          name: 'DeepSeek Chat',
          provider: 'deepseek',
          inputCost: 0.27,
          outputCost: 1.1,
          source: 'models.dev',
        },
        {
          id: 'gpt-5',
          name: 'GPT-5',
          provider: 'openai',
          inputCost: 1.25,
          outputCost: 10,
          supportsVision: true,
          source: 'models.dev',
        },
      ],
    });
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

  it('4 分区切换与 URL ?section= 状态持久化，支持非法值回退与窄屏顶部切换', async () => {
    const { router, unmount } = renderSettings('/settings?section=unknown');

    // 非法 section 回退到默认 models 分区
    expect(await screen.findByRole('heading', { name: 'AI 引擎' })).toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: '设置分区导航' })).toBeInTheDocument();

    // 切换到批改与提取偏好 -> URL 同步 ?section=grading
    fireEvent.click(screen.getByRole('button', { name: /批改与提取偏好/ }));
    expect(await screen.findByRole('heading', { name: '批改策略预设' })).toBeInTheDocument();
    expect(router.state.location.search).toBe('?section=grading');

    // 通过「管理模板库」快捷入口跳转到 prompts 分区
    fireEvent.click(screen.getByRole('button', { name: /管理模板库/ }));
    expect(await screen.findByRole('heading', { name: 'Prompt 模板库' })).toBeInTheDocument();
    expect(router.state.location.search).toBe('?section=prompts');

    // 切换到检索与账号安全 -> URL 同步 ?section=advanced
    fireEvent.click(screen.getByRole('button', { name: /检索与账号安全/ }));
    expect(await screen.findByRole('heading', { name: '题库与错题检索设置' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '修改登录密码' })).toBeInTheDocument();
    expect(router.state.location.search).toBe('?section=advanced');

    // 切回默认 models 分区 -> 移除默认 section 参数保持 URL 简洁
    fireEvent.click(screen.getByRole('button', { name: /AI 引擎/ }));
    expect(await screen.findByRole('heading', { name: 'AI 引擎' })).toBeInTheDocument();
    expect(router.state.location.search).toBe('');

    // 窄屏（900px < 1024px）切换为顶部 SegmentedControl 导航，左侧栏卸载
    act(() => setViewportWidth(900));
    expect(screen.queryByRole('complementary', { name: '设置分区导航' })).toBeNull();
    const narrowBar = screen.getByRole('group', { name: '设置分区切换' });
    fireEvent.click(within(narrowBar).getByRole('button', { name: '检索与安全' }));
    expect(await screen.findByRole('heading', { name: '修改登录密码' })).toBeInTheDocument();
    expect(router.state.location.search).toBe('?section=advanced');
    unmount();

    // 深链直达 ?section=prompts 刷新不丢失分区
    renderSettings('/settings?section=prompts');
    expect(await screen.findByRole('heading', { name: 'Prompt 模板库' })).toBeInTheDocument();
  });

  it('单引擎使用通栏主卡且默认收起场景分流；多引擎或已配分流项自动展开 2x2 场景分流网格', async () => {
    // 1. 单引擎：通栏主卡 + 场景分流默认收起为摘要条，可手动展开/收起
    const firstView = renderSettings('/settings');
    expect(await screen.findByTestId('provider-hero-card')).toBeInTheDocument();
    expect(
      screen.getByText(/当前默认引擎将自动用于整卷阅卷、试卷提取与辅助工具/),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText('整卷阅卷默认模型')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /查看分流项/ }));
    expect(screen.getByLabelText('整卷阅卷默认模型')).toBeInTheDocument();
    expect(screen.getByLabelText('试卷提取默认模型')).toBeInTheDocument();
    expect(screen.getByLabelText('复核挑刺模型')).toBeInTheDocument();
    expect(screen.getByLabelText('辅助工具模型')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /收起/ }));
    expect(screen.queryByLabelText('整卷阅卷默认模型')).toBeNull();
    firstView.unmount();

    // 2. 双接口：切换为 2 列卡片网格，且自动展开 2x2 场景分流网格
    mockApi.listProviders.mockResolvedValue([PROVIDER_ONE, PROVIDER_TWO]);
    const secondView = renderSettings('/settings');
    expect(await screen.findByText('复核 Claude')).toBeInTheDocument();
    expect(screen.queryByTestId('provider-hero-card')).toBeNull();
    expect(screen.getByLabelText('整卷阅卷默认模型')).toBeInTheDocument();
    expect(screen.getByLabelText('试卷提取默认模型')).toBeInTheDocument();
    expect(screen.getByLabelText('复核挑刺模型')).toBeInTheDocument();
    expect(screen.getByLabelText('辅助工具模型')).toBeInTheDocument();
    secondView.unmount();

    // 3. 单接口但用户已显式配置了分流项（如 helperProviderId）：仍自动展开
    mockApi.listProviders.mockResolvedValue([PROVIDER_ONE]);
    mockApi.me.mockResolvedValue({
      ...BASE_TEACHER,
      prefs: { ...BASE_TEACHER.prefs, helperProviderId: 'p-1' },
    });
    renderSettings('/settings');
    expect(await screen.findByLabelText('辅助工具模型')).toBeInTheDocument();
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

    renderSettings('/settings?section=grading');

    // 初始命中「轻快作业」预设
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
      expect(screen.getByRole('switch', { name: /高清读图（2400px/ })).toHaveAttribute('data-state', 'checked');
      expect(screen.getByRole('switch', { name: '无参考答案时先独立解题再统一评分' })).toHaveAttribute(
        'data-state',
        'checked',
      );
      expect(screen.getByRole('switch', { name: '自动复核高分解答题与存疑题' })).toHaveAttribute(
        'data-state',
        'checked',
      );
    });

    // 单独关闭「自动复核」后，三项变为非预设组合 -> 顶部展示「当前为自定义组合」中性徽章
    fireEvent.click(screen.getByRole('switch', { name: '自动复核高分解答题与存疑题' }));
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

  it('AI 引擎 CRUD、连通测试、检索设置与修改密码表单回归（严格保持 12 位密码下限）', async () => {
    mockApi.createProvider.mockResolvedValueOnce({
      ...PROVIDER_TWO,
      id: 'p-new',
      name: 'DeepSeek 官方',
    });
    mockApi.updateProvider.mockResolvedValueOnce({
      ...PROVIDER_ONE,
      name: '主阅卷 GPT-5 旗舰',
    });
    mockApi.testProvider.mockResolvedValueOnce({ ok: true });
    mockApi.deleteProvider.mockResolvedValueOnce(undefined);
    mockApi.updatePassword.mockResolvedValueOnce({ ok: true });

    renderSettings('/settings');

    // 1. 连通测试
    fireEvent.click(await screen.findByRole('button', { name: '连通测试' }));
    await waitFor(() => expect(mockApi.testProvider).toHaveBeenCalledWith('p-1'));
    expect(await screen.findByText(/连通正常/)).toBeInTheDocument();

    // 2. 接入引擎（使用分组下拉选择 DeepSeek 预设 + 填模型与访问密钥）
    fireEvent.click(screen.getByRole('button', { name: /接入 AI 引擎/ }));
    const createDialog = await screen.findByRole('dialog');
    fireEvent.change(within(createDialog).getByLabelText(/接入方式 \/ 服务商预设/), {
      target: { value: 'deepseek' },
    });
    expect((within(createDialog).getByLabelText(/批改模型/) as HTMLInputElement).value).toBe('');
    fireEvent.change(within(createDialog).getByPlaceholderText('sk-...'), {
      target: { value: 'sk-test-deepseek-key' },
    });
    fireEvent.change(within(createDialog).getByLabelText(/批改模型/), {
      target: { value: 'deepseek-chat' },
    });
    fireEvent.click(within(createDialog).getByRole('button', { name: '接入引擎' }));
    await waitFor(() => {
      expect(mockApi.createProvider).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'DeepSeek 官方',
          baseUrl: 'https://api.deepseek.com',
          model: 'deepseek-chat',
          apiKey: 'sk-test-deepseek-key',
          inputCost: 0.27,
          outputCost: 1.1,
        }),
      );
    });

    // 3. 编辑现有接口
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const editDialog = await screen.findByRole('dialog');
    fireEvent.change(within(editDialog).getByLabelText(/显示名称/), {
      target: { value: '主阅卷 GPT-5 旗舰' },
    });
    fireEvent.click(within(editDialog).getByRole('button', { name: '保存修改' }));
    await waitFor(() => {
      expect(mockApi.updateProvider).toHaveBeenCalledWith('p-1', {
        name: '主阅卷 GPT-5 旗舰',
      });
    });

    // 4. 删除接口走二次确认 ConfirmDialog
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    const confirmDialog = await screen.findByRole('alertdialog');
    expect(mockApi.deleteProvider).not.toHaveBeenCalled();
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(mockApi.deleteProvider).toHaveBeenCalledWith('p-1'));

    // 5. 切到「检索与账号安全」：验证检索模式保存 + 修改密码严格 12 位校验与提交
    fireEvent.click(screen.getByRole('button', { name: /检索与账号安全/ }));
    const modeSelect = await screen.findByRole('combobox', { name: '检索匹配方式' });
    await selectRadixOption(modeSelect, /仅使用内置语义检索/);
    await waitFor(() => {
      expect(mockApi.updatePrefs).toHaveBeenCalledWith({ embeddingMode: 'local' });
    });

    const oldPwd = screen.getByLabelText(/原密码/);
    const newPwd = screen.getByLabelText(/新密码（至少 12 位）/);
    const confirmPwd = screen.getByLabelText(/确认新密码/);
    const submitPwd = screen.getByRole('button', { name: '更新我的密码' });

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

    // 合法 12+ 位密码提交成功并清空表单
    fireEvent.change(confirmPwd, { target: { value: 'NewStrongPass2026!' } });
    fireEvent.click(submitPwd);
    await waitFor(() => {
      expect(mockApi.updatePassword).toHaveBeenCalledWith({
        oldPassword: 'OldPassword1234',
        newPassword: 'NewStrongPass2026!',
      });
    });
    await waitFor(() => {
      expect((oldPwd as HTMLInputElement).value).toBe('');
      expect((newPwd as HTMLInputElement).value).toBe('');
      expect((confirmPwd as HTMLInputElement).value).toBe('');
    });
  });
});
