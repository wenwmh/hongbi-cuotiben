import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RouterProvider } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import {
  DEFAULT_BRAND_CONFIG,
  type AdminEngineSummary,
  type ModelCatalogSnapshot,
  type User,
} from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';
import { EngineFormModal } from '@/components/EngineFormModal';

const mockApi = vi.hoisted(() => ({
  brand: vi.fn(),
  me: vi.fn(),
  listProviders: vi.fn(),
  createProvider: vi.fn(),
  updateProvider: vi.fn(),
  deleteProvider: vi.fn(),
  testProvider: vi.fn(),
  getModelCatalog: vi.fn(),
  getModelCapabilities: vi.fn(),
  discoverModels: vi.fn(),
  listPromptTemplates: vi.fn(),
  listBatches: vi.fn(),
  listClasses: vi.fn(),
  listPapers: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
  updatePrefs: vi.fn(),
}));

const mockAdminApi = vi.hoisted(() => ({
  getOverview: vi.fn(),
  listClasses: vi.fn(),
  listEngines: vi.fn(),
  syncModelCatalog: vi.fn(),
  syncEnginesPricing: vi.fn(),
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { ...actual.api, ...mockApi },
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

const basePrefs: User['prefs'] = {
  locale: 'zh-CN',
  embeddingMode: 'auto',
  defaultHighRes: false,
  defaultSolveBeforeGrade: false,
  defaultRecheckMode: 'off',
};

const adminUser: User = {
  id: 'u-admin',
  username: 'sys_admin',
  role: 'admin',
  disabled: false,
  prefs: basePrefs,
  createdAt: '2026-04-01T00:00:00.000Z',
};

const teacherUser: User = {
  id: 'u-teacher',
  username: 'teacher_zhou',
  role: 'teacher',
  disabled: false,
  prefs: basePrefs,
  createdAt: '2026-04-02T00:00:00.000Z',
};

const sampleCatalog: ModelCatalogSnapshot = {
  source: 'models_dev',
  sourceUrl: 'https://models.dev/api.json',
  updatedAt: '2026-04-12T06:30:00.000Z',
  modelCount: 3,
  fallbackUsed: false,
  entries: [
    {
      id: 'gpt-5',
      name: 'GPT-5',
      provider: 'openai',
      inputCost: 1.25,
      outputCost: 10,
      cacheReadCost: 0.125,
      supportsVision: true,
      supportsReasoning: true,
      source: 'models.dev',
    },
    {
      id: 'claude-sonnet-4-6',
      name: 'Claude Sonnet 4.6',
      provider: 'anthropic',
      inputCost: 3,
      outputCost: 15,
      supportsVision: true,
      supportsReasoning: true,
      source: 'models.dev',
    },
    {
      id: 'deepseek-chat',
      name: 'DeepSeek Chat',
      provider: 'deepseek',
      inputCost: 0.27,
      outputCost: 1.1,
      supportsVision: false,
      supportsReasoning: false,
      source: 'models.dev',
    },
  ],
};

const sampleEngines: AdminEngineSummary[] = [
  {
    id: 'eng-1',
    ownerId: 'u-admin',
    ownerUsername: 'sys_admin',
    name: '全校主阅卷引擎',
    api: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-5',
    thinking: 'medium',
    embeddingModel: null,
    shared: true,
    inputCost: 0,
    outputCost: 0,
    hasApiKey: true,
    createdAt: '2026-04-01T08:00:00.000Z',
  },
];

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

async function selectRadixOption(trigger: HTMLElement, optionText: RegExp | string) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(trigger);
  const option = await screen.findByRole('option', { name: optionText });
  fireEvent.click(option);
}

describe('AI 引擎弹窗重构、模型发现、计费倍率折算与定价目录同步套件', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 });
    mockApi.brand.mockResolvedValue(DEFAULT_BRAND_CONFIG);
    mockApi.me.mockResolvedValue(adminUser);
    mockApi.listProviders.mockResolvedValue([]);
    mockApi.getModelCatalog.mockResolvedValue(sampleCatalog);
    mockApi.getModelCapabilities.mockResolvedValue({ supportsMax: false, supportedLevels: [], restrictedTasks: [] });
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.listTopics.mockResolvedValue([]);
    mockApi.listMistakes.mockResolvedValue([]);
    mockAdminApi.listEngines.mockResolvedValue(sampleEngines);
  });

  afterEach(() => {
    cleanup();
  });

  it('管理员端分组预设下拉仅填协议/地址/默认名而不硬塞旧模型 ID，且可见本机 Ollama 预设', async () => {
    renderAt('/admin/engines');

    fireEvent.click(await screen.findByRole('button', { name: /接入 AI 引擎/ }));
    const dialog = await screen.findByRole('dialog');
    const presetSelect = within(dialog).getByRole('combobox', { name: /接入方式 \/ 服务商预设/ });

    // 管理员端可见本机 Ollama 分组
    const user = userEvent.setup();
    await user.click(presetSelect);
    expect(await screen.findByRole('option', { name: '本机 Ollama' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: '自定义中转站（OpenAI Chat）' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Anthropic Claude' })).toBeInTheDocument();

    // 选择 Anthropic Claude：只填充名称/协议/地址，批改模型保持空白
    await user.click(screen.getByRole('option', { name: 'Anthropic Claude' }));
    expect((within(dialog).getByLabelText(/显示名称/) as HTMLInputElement).value).toBe('Anthropic Claude');
    expect((within(dialog).getByLabelText(/服务地址/) as HTMLInputElement).value).toBe('https://api.anthropic.com');
    expect((within(dialog).getByLabelText(/批改模型/) as HTMLInputElement).value).toBe('');

    // 默认折叠高级选项，保持主表单极简
    expect(within(dialog).getByRole('button', { name: /高级选项：向量模型与计费覆写/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(within(dialog).queryByLabelText(/输入单价/)).toBeNull();
  });

  it('编辑 max 时按当前协议、地址和模型验证能力，切换到未知模型后须手动选择其他档位', async () => {
    const engine = { ...sampleEngines[0], model: 'gpt-5.6-sol', thinking: 'max' };
    mockAdminApi.listEngines.mockResolvedValue([engine]);
    mockApi.getModelCapabilities.mockResolvedValueOnce({ supportsMax: true, supportedLevels: ['max'], restrictedTasks: ['low', 'medium'] });
    mockApi.updateProvider.mockResolvedValueOnce({ ...engine, model: 'unknown', thinking: 'high' });
    renderAt('/admin/engines');
    fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
    const save = screen.getByRole('button', { name: '保存修改' });
    const thinking = screen.getByRole('combobox', { name: '推理强度' });
    expect(thinking).toHaveTextContent('最高（max）');
    await waitFor(() => expect(save).toBeEnabled());
    expect(await screen.findByText(/连通性测试、试卷排序和单题提取/)).toBeInTheDocument();
    expect(screen.getByText(/因模型缺少对应低档位而受限/)).toBeInTheDocument();
    expect(mockApi.getModelCapabilities).toHaveBeenCalledWith({
      api: engine.api, baseUrl: engine.baseUrl, model: engine.model,
    });
    fireEvent.change(screen.getByLabelText(/批改模型/), { target: { value: 'unknown' } });
    expect(save).toBeDisabled();
    expect(await screen.findByText(/当前模型与接口未确认支持 max/)).toBeInTheDocument();
    expect(thinking).toHaveTextContent('最高（max）');
    await selectRadixOption(thinking, /^高（high/);
    fireEvent.click(save);
    await waitFor(() => expect(mockApi.updateProvider).toHaveBeenCalledWith('eng-1', { model: 'unknown', thinking: 'high' }));
  });

  it('能力核验失败可原地重试，保留编辑输入并区分不支持状态', async () => {
    const engine = { ...sampleEngines[0], model: 'gpt-5.6-sol', thinking: 'max' };
    let finishRetry: ((value: { supportsMax: boolean; supportedLevels: string[]; restrictedTasks: ('low' | 'medium')[] }) => void) | undefined;
    mockAdminApi.listEngines.mockResolvedValue([engine]);
    mockApi.getModelCapabilities
      .mockRejectedValueOnce(new Error('HTTP 503'))
      .mockImplementationOnce(() => new Promise((resolve) => { finishRetry = resolve; }));
    renderAt('/admin/engines');
    fireEvent.click(await screen.findByRole('button', { name: '编辑' }));

    const name = await screen.findByLabelText(/显示名称/) as HTMLInputElement;
    fireEvent.change(name, { target: { value: '保留的名称' } });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('能力核验失败'));
    expect(screen.getByRole('button', { name: '重新核验' })).toBeInTheDocument();

    const retry = screen.getByRole('button', { name: '重新核验' });
    expect(retry).toHaveAttribute('type', 'button');
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(await screen.findByText('正在重新核验当前模型能力…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '正在重新核验…' })).toBeDisabled();
    expect(mockApi.getModelCapabilities).toHaveBeenCalledTimes(2);
    finishRetry?.({ supportsMax: true, supportedLevels: ['low', 'max'], restrictedTasks: ['medium'] });
    expect(mockApi.getModelCapabilities).toHaveBeenLastCalledWith({
      api: engine.api, baseUrl: engine.baseUrl, model: engine.model,
    });
    await waitFor(() => expect(screen.getByRole('button', { name: '保存修改' })).toBeEnabled());
    expect(name.value).toBe('保留的名称');
    expect((screen.getByLabelText(/批改模型/) as HTMLInputElement).value).toBe(engine.model);
    expect(mockApi.updateProvider).not.toHaveBeenCalled();
  });

  it('点击「获取模型」搜索选择模型、自动回填目录定价，并在高级选项按 0.2× 倍率实时折算与点选向量模型', async () => {
    mockApi.discoverModels.mockResolvedValueOnce({
      source: 'upstream',
      models: [
        {
          id: 'gpt-5',
          name: 'GPT-5',
          ownedBy: 'openai',
          isEmbedding: false,
          supportsVision: true,
          supportsReasoning: true,
          inputCost: 1.25,
          outputCost: 10,
          priceSource: 'models.dev',
          priceMatched: true,
        },
        {
          id: 'claude-sonnet-4-6',
          name: 'Claude Sonnet 4.6',
          ownedBy: 'anthropic',
          isEmbedding: false,
          supportsVision: true,
          supportsReasoning: true,
          inputCost: 3,
          outputCost: 15,
          priceSource: 'models.dev',
          priceMatched: true,
        },
        {
          id: 'BAAI/bge-m3',
          name: 'BGE M3',
          ownedBy: 'baai',
          isEmbedding: true,
          priceMatched: false,
        },
      ],
    });
    mockApi.createProvider.mockResolvedValueOnce({
      ...sampleEngines[0],
      id: 'eng-relay',
      name: '自建中转站',
      model: 'claude-sonnet-4-6',
      embeddingModel: 'BAAI/bge-m3',
      inputCost: 0.6,
      outputCost: 3,
    });

    renderAt('/admin/engines');
    fireEvent.click(await screen.findByRole('button', { name: '接入 AI 引擎' }));
    const dialog = await screen.findByRole('dialog');

    fireEvent.change(within(dialog).getByLabelText(/显示名称/), {
      target: { value: '自建中转站' },
    });
    fireEvent.change(within(dialog).getByLabelText(/服务地址/), {
      target: { value: 'https://relay.example.com/v1' },
    });
    fireEvent.change(within(dialog).getByPlaceholderText('sk-...'), {
      target: { value: 'sk-relay-token-001' },
    });

    // 点击「获取模型」
    fireEvent.click(within(dialog).getByRole('button', { name: '获取模型' }));
    await waitFor(() => {
      expect(mockApi.discoverModels).toHaveBeenCalledWith({
        api: 'openai-completions',
        baseUrl: 'https://relay.example.com/v1',
        apiKey: 'sk-relay-token-001',
      });
    });

    const panel = await within(dialog).findByTestId('discovered-models-panel');
    expect(within(panel).getByText('gpt-5')).toBeInTheDocument();
    expect(within(panel).getByText('claude-sonnet-4-6')).toBeInTheDocument();
    expect(within(panel).getAllByText('视觉').length).toBeGreaterThanOrEqual(2);
    expect(within(panel).getByText('$3 / $15')).toBeInTheDocument();

    // 搜索过滤并选中 claude-sonnet-4-6
    fireEvent.change(within(panel).getByLabelText('筛选模型列表'), {
      target: { value: 'claude' },
    });
    expect(within(panel).queryByText('gpt-5')).toBeNull();
    fireEvent.click(within(panel).getByRole('button', { name: /claude-sonnet-4-6/ }));

    expect((within(dialog).getByLabelText(/批改模型/) as HTMLInputElement).value).toBe('claude-sonnet-4-6');
    expect(within(dialog).getByTestId('model-pricing-hint')).toHaveTextContent('$3 / $15');

    // 展开高级选项：一键点选已发现的向量模型 BAAI/bge-m3，并点选 0.2× 计费倍率即时折算为 0.6 / 3
    fireEvent.click(within(dialog).getByRole('button', { name: /高级选项：向量模型与计费覆写/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'BAAI/bge-m3' }));
    expect((within(dialog).getByLabelText(/向量模型/) as HTMLInputElement).value).toBe('BAAI/bge-m3');

    fireEvent.click(within(dialog).getByRole('button', { name: '0.2×' }));
    expect((within(dialog).getByLabelText(/输入单价/) as HTMLInputElement).value).toBe('0.6');
    expect((within(dialog).getByLabelText(/输出单价/) as HTMLInputElement).value).toBe('3');
    expect(within(dialog).getByTestId('model-pricing-hint')).toHaveTextContent('0.2× 折算为');

    // 提交接入引擎
    fireEvent.click(within(dialog).getByRole('button', { name: '接入引擎' }));
    await waitFor(() => {
      expect(mockApi.createProvider).toHaveBeenCalledWith(
        expect.objectContaining({
          name: '自建中转站',
          baseUrl: 'https://relay.example.com/v1',
          model: 'claude-sonnet-4-6',
          embeddingModel: 'BAAI/bge-m3',
          inputCost: 0.6,
          outputCost: 3,
          shared: true,
        }),
      );
    });
  });

  it('管理员端「模型定价目录」工具条支持自定义 JSON 来源同步与一键批量刷新引擎单价', async () => {
    mockAdminApi.syncModelCatalog.mockResolvedValueOnce({
      source: 'custom',
      sourceUrl: 'https://relay.example.com/api/pricing',
      updatedAt: '2026-04-12T08:00:00.000Z',
      modelCount: 42,
      fallbackUsed: false,
    });
    mockAdminApi.syncEnginesPricing.mockResolvedValueOnce({
      checked: 1,
      updated: 1,
      unmatched: [],
    });

    renderAt('/admin/engines');
    const bar = await screen.findByTestId('pricing-catalog-bar');
    expect(await within(bar).findByText('收录 3 个模型')).toBeInTheDocument();
    expect(within(bar).getByText(/来源 models\.dev/)).toBeInTheDocument();

    // 1. 打开配置来源 -> 选自定义 JSON 地址 -> 保存并同步
    fireEvent.click(within(bar).getByRole('button', { name: '配置来源' }));
    const sourceSelect = within(bar).getByRole('combobox', { name: '定价目录来源' });
    await selectRadixOption(sourceSelect, /自定义 JSON 地址/);

    const customUrlInput = await within(bar).findByLabelText('自定义 JSON 地址');
    fireEvent.change(customUrlInput, {
      target: { value: 'https://relay.example.com/api/pricing' },
    });
    fireEvent.click(within(bar).getByRole('button', { name: '保存并同步' }));

    await waitFor(() => {
      expect(mockAdminApi.syncModelCatalog).toHaveBeenCalledWith({
        source: 'custom',
        customUrl: 'https://relay.example.com/api/pricing',
      });
    });

    // 2. 点击「刷新引擎单价」 -> 「仅补全单价为 0 的引擎」
    fireEvent.click(within(bar).getByRole('button', { name: '刷新引擎单价' }));
    fireEvent.click(within(bar).getByRole('button', { name: '仅补全单价为 0 的引擎' }));

    await waitFor(() => {
      expect(mockAdminApi.syncEnginesPricing).toHaveBeenCalledWith({ onlyZeroCost: true });
    });
  });

  it('编辑已有引擎仅提交最小 updateProvider diff（不误覆盖加密密钥），手输模型 ID 自动命中本地目录回填单价，且非管理员隐藏本机 Ollama', async () => {
    mockApi.updateProvider.mockResolvedValueOnce({
      ...sampleEngines[0],
      name: '全校主阅卷引擎 v2',
    });

    const adminView = renderAt('/admin/engines');

    // ① 点击已有引擎「编辑」并仅改显示名称后点「保存修改」 -> updateProvider 仅含变更字段，绝不附带空 apiKey
    const editBtn = await screen.findByRole('button', { name: '编辑' });
    fireEvent.click(editBtn);
    const editDialog = await screen.findByRole('dialog');
    const editNameInput = within(editDialog).getByLabelText(/显示名称/) as HTMLInputElement;
    expect(editNameInput.value).toBe('全校主阅卷引擎');
    fireEvent.change(editNameInput, { target: { value: '全校主阅卷引擎 v2' } });
    fireEvent.click(within(editDialog).getByRole('button', { name: '保存修改' }));

    await waitFor(() => {
      expect(mockApi.updateProvider).toHaveBeenCalledTimes(1);
      expect(mockApi.updateProvider).toHaveBeenCalledWith('eng-1', {
        name: '全校主阅卷引擎 v2',
      });
    });
    expect('apiKey' in (mockApi.updateProvider.mock.calls[0][1] as Record<string, unknown>)).toBe(
      false,
    );

    // ② 新建模式下直接手输模型 ID `deepseek-chat` -> 自动命中本地定价目录并回填单价 0.27 / 1.1
    fireEvent.click(screen.getByRole('button', { name: '接入 AI 引擎' }));
    const createDialog = await screen.findByRole('dialog');
    await waitFor(() => expect(mockApi.getModelCatalog).toHaveBeenCalled());
    fireEvent.change(within(createDialog).getByLabelText(/批改模型/), {
      target: { value: 'deepseek-chat' },
    });
    await waitFor(() => {
      expect(within(createDialog).getByTestId('model-pricing-hint')).toHaveTextContent(
        '$0.27 / $1.1',
      );
    });
    fireEvent.click(
      within(createDialog).getByRole('button', { name: /高级选项：向量模型与计费覆写/ }),
    );
    expect((within(createDialog).getByLabelText(/输入单价/) as HTMLInputElement).value).toBe(
      '0.27',
    );
    expect((within(createDialog).getByLabelText(/输出单价/) as HTMLInputElement).value).toBe('1.1');
    adminView.unmount();

    // ③ 单独渲染 EngineFormModal 传 isAdmin={false}（普通教师上下文）时隐藏 adminOnly 本机 Ollama 选项
    mockApi.me.mockResolvedValue(teacherUser);
    const teacherClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <AppProviders client={teacherClient}>
        <EngineFormModal
          open
          onOpenChange={vi.fn()}
          editingEngine={null}
          isAdmin={false}
        />
      </AppProviders>,
    );
    const nonAdminDialog = await screen.findByRole('dialog');
    const nonAdminPresetSelect = within(nonAdminDialog).getByRole('combobox', {
      name: /接入方式 \/ 服务商预设/,
    });
    await userEvent.setup().click(nonAdminPresetSelect);
    expect(screen.queryByRole('option', { name: '本机 Ollama' })).toBeNull();
    expect(screen.getByRole('option', { name: 'Anthropic Claude' })).toBeInTheDocument();
  });
});
