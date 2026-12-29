import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, RouterProvider } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import { DEFAULT_BRAND_CONFIG, type PaperDetail, type User } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';
import { ApiError } from '@/lib/api';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { PaperEditorPage } from '@/features/papers/PaperEditorPage';

const mockApi = vi.hoisted(() => ({
  brand: vi.fn(),
  me: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
  listBatches: vi.fn(),
  listClasses: vi.fn(),
  listProviders: vi.fn(),
  getModelCatalog: vi.fn(),
  listPromptTemplates: vi.fn(),
  listPapers: vi.fn(),
  getPaper: vi.fn(),
  indexPaper: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
  updatePrefs: vi.fn(),
  paperPageUrl: (id: string, page: number) => `/api/papers/${id}/pages/${page}`,
}));

const mockStudentApi = vi.hoisted(() => ({
  registerStudent: vi.fn(),
  listMyClasses: vi.fn(),
  listMyAssignments: vi.fn(),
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

vi.mock('@/lib/studentApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/studentApi')>();
  return {
    ...actual,
    studentApi: { ...actual.studentApi, ...mockStudentApi },
  };
});

const mockAdminApi = vi.hoisted(() => ({
  getOverview: vi.fn(),
  listClasses: vi.fn(),
  listEngines: vi.fn(),
  syncModelCatalog: vi.fn(),
  syncEnginesPricing: vi.fn(),
}));

vi.mock('@/lib/adminApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/adminApi')>();
  return {
    ...actual,
    ...mockAdminApi,
    adminApi: { ...actual.adminApi, ...mockAdminApi },
  };
});

const teacherUser: User = {
  id: 'u-teacher-1',
  username: 'teacher_zhao',
  role: 'teacher',
  disabled: false,
  prefs: {
    locale: 'zh-CN',
    embeddingMode: 'auto',
    defaultHighRes: false,
    defaultSolveBeforeGrade: false,
    defaultRecheckMode: 'off',
  },
  createdAt: '2026-04-01T00:00:00.000Z',
};

const adminUser: User = {
  id: 'u-admin-1',
  username: 'sys_admin',
  role: 'admin',
  disabled: false,
  prefs: {
    locale: 'zh-CN',
    embeddingMode: 'auto',
    defaultHighRes: false,
    defaultSolveBeforeGrade: false,
    defaultRecheckMode: 'off',
  },
  createdAt: '2026-04-01T00:00:00.000Z',
};

const studentUser: User = {
  id: 'u-stu-1',
  username: 'stu_ming',
  role: 'student',
  disabled: false,
  prefs: {
    locale: 'zh-CN',
    embeddingMode: 'auto',
    defaultHighRes: false,
    defaultSolveBeforeGrade: false,
    defaultRecheckMode: 'off',
  },
  createdAt: '2026-04-01T00:00:00.000Z',
};

const samplePaperDetail: PaperDetail = {
  id: 'paper-1',
  ownerId: 'u-teacher-1',
  title: '九年级数学阶段测',
  subject: '数学',
  sourceKind: 'library',
  promptTemplateId: null,
  sourceFiles: [{ key: 'k1', mime: 'application/pdf', name: 'exam.pdf', bytes: 2048 }],
  answerFiles: [],
  status: 'done',
  fullLatex: '\\section*{九年级数学阶段测}',
  pageCount: 2,
  progressText: '提取完成',
  error: null,
  createdAt: '2026-04-01T00:00:00.000Z',
  updatedAt: '2026-04-01T00:00:00.000Z',
  questions: [
    {
      id: 'pq-1',
      paperId: 'paper-1',
      ownerId: 'u-teacher-1',
      orderIndex: 0,
      no: '1',
      kind: 'written',
      maxScore: 5,
      stemLatex: '求方程 $x^2 - 4 = 0$ 的解。',
      optionsJson: [],
      answerLatex: '$x = \\pm 2$',
      analysisLatex: '移项开方得 $x = \\pm 2$',
      figureSvg: null,
      figureTikz: null,
      figureCaption: null,
      figureImageKey: null,
      figureMode: 'auto',
      knowledgePoints: ['一元二次方程'],
      rubric: [],
      normalizedText: 'x^2-4=0',
      embedding: null,
      embeddingSpace: '',
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
    },
  ],
};

function renderRouterAt(path: string) {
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

function mockElementBox(el: HTMLElement, box: { left: number; width: number; top: number; height: number }) {
  Object.defineProperty(el, 'offsetLeft', { configurable: true, value: box.left });
  Object.defineProperty(el, 'offsetWidth', { configurable: true, value: box.width });
  Object.defineProperty(el, 'offsetTop', { configurable: true, value: box.top });
  Object.defineProperty(el, 'offsetHeight', { configurable: true, value: box.height });
}

describe('品牌解耦、统一极简登录、滑块轨迹与向量静默 UX 套件', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 });
    mockApi.brand.mockResolvedValue(DEFAULT_BRAND_CONFIG);
    mockApi.me.mockResolvedValue(teacherUser);
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listProviders.mockResolvedValue([]);
    mockApi.getModelCatalog.mockResolvedValue({
      source: 'models_dev',
      sourceUrl: 'https://models.dev/api.json',
      updatedAt: '2026-04-10T08:00:00.000Z',
      modelCount: 10,
      fallbackUsed: false,
      entries: [],
    });
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.getPaper.mockResolvedValue(samplePaperDetail);
    mockApi.indexPaper.mockResolvedValue({ queued: true });
    mockApi.listTopics.mockResolvedValue([]);
    mockApi.listMistakes.mockResolvedValue([]);
    mockStudentApi.listMyClasses.mockResolvedValue([]);
    mockStudentApi.listMyAssignments.mockResolvedValue([]);
    mockStudentApi.listMyMistakes.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
  });

  it('SegmentedControl 滑块仅沿容器内水平轴平移：首帧无动画、切项仅过渡 transform/width、父容器增高不漂移且尊重 reduced-motion', () => {
    const origMatchMedia = window.matchMedia;
    const origResizeObserver = globalThis.ResizeObserver;
    let reducedMotion = false;
    const roCallbacks: Array<() => void> = [];
    class MockResizeObserver {
      private cb: () => void;
      constructor(cb: ResizeObserverCallback) {
        this.cb = () => cb([], this as unknown as ResizeObserver);
        roCallbacks.push(this.cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' ? reducedMotion : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;

    try {
      const options = [
        { value: 'a' as const, label: '选项一' },
        { value: 'b' as const, label: '选项二（较宽）' },
      ];
      let current: 'a' | 'b' = 'a';
      const { container, rerender } = render(
        <div style={{ paddingTop: '20px' }}>
          <SegmentedControl
            aria-label="测试分段"
            value={current}
            onValueChange={(v) => {
              current = v;
            }}
            options={options}
          />
        </div>,
      );

      const buttons = screen.getAllByRole('button');
      mockElementBox(buttons[0], { left: 2, width: 72, top: 2, height: 28 });
      mockElementBox(buttons[1], { left: 76, width: 118, top: 2, height: 28 });

      // 触发 ResizeObserver 首次测量：必须定位准确且无过渡动画
      act(() => {
        for (const cb of roCallbacks) cb();
      });
      const indicator = container.querySelector('[data-slot="segmented-indicator"]') as HTMLElement;
      expect(indicator).not.toBeNull();
      expect(indicator.dataset.ready).toBe('true');
      expect(indicator.dataset.animated).toBe('false');
      expect(indicator.style.transform).toBe('translateX(2px)');
      expect(indicator.style.width).toBe('72px');
      expect(indicator.style.top).toBe('2px');
      expect(indicator.style.transitionProperty).toBe('none');

      // 切换选项同时父卡片高度剧烈变化：滑块只做水平 transform/width 过渡，Y 坐标保持容器内 2px
      current = 'b';
      rerender(
        <div style={{ paddingTop: '340px', minHeight: '900px' }}>
          <SegmentedControl
            aria-label="测试分段"
            value={current}
            onValueChange={(v) => {
              current = v;
            }}
            options={options}
          />
        </div>,
      );
      expect(indicator.dataset.animated).toBe('true');
      expect(indicator.style.transform).toBe('translateX(76px)');
      expect(indicator.style.width).toBe('118px');
      expect(indicator.style.top).toBe('2px');
      expect(indicator.style.transitionProperty).toBe('transform, width');

      // 开启 prefers-reduced-motion 后切回选项一：跳过动画
      reducedMotion = true;
      current = 'a';
      rerender(
        <div style={{ paddingTop: '40px' }}>
          <SegmentedControl
            aria-label="测试分段"
            value={current}
            onValueChange={(v) => {
              current = v;
            }}
            options={options}
          />
        </div>,
      );
      expect(indicator.dataset.animated).toBe('false');
      expect(indicator.style.transitionProperty).toBe('none');
      expect(indicator.style.transform).toBe('translateX(2px)');
    } finally {
      window.matchMedia = origMatchMedia;
      globalThis.ResizeObserver = origResizeObserver;
    }
  });

  it.each([
    ['/vnext/library', '/papers'],
    ['/bank', '/papers'],
    ['/vnext/assessments/old', '/batches'],
    ['/vnext/mistakes', '/mistakes'],
    ['/vnext/unknown', '/batches'],
  ])('旧链接 %s 替换为可用入口，保留完整品牌名', async (from, to) => {
    const { router } = renderRouterAt(from);
    expect(await screen.findByText(DEFAULT_BRAND_CONFIG.name)).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(to);
    expect(router.state.historyAction).toBe('REPLACE');
    if (to === '/papers') {
      expect(screen.getByRole('link', { name: '题库与组卷' })).toHaveAttribute('aria-current', 'page');
      expect(screen.getByRole('navigation', { name: '题库与试卷子导航' })).toBeInTheDocument();
    }
  });

  it('学生旧错题链接直达学生错题页', async () => {
    mockApi.me.mockResolvedValue(studentUser);
    const { router } = renderRouterAt('/vnext/student/mistakes');
    await waitFor(() => expect(mockStudentApi.listMyMistakes).toHaveBeenCalled());
    expect(router.state.location.pathname).toBe('/student/mistakes');
    expect(router.state.historyAction).toBe('REPLACE');
  });

  it('瑞士活版极简登录页：清除冗余与 AI 味文案、展示新品牌与模块索引、支持登录与无班注册原地切换及自定义品牌同步标题', async () => {
    mockApi.me.mockRejectedValue(new ApiError(401, '请登录'));
    const view1 = renderRouterAt('/login');

    // 首屏无双 Tab SegmentedControl，默认显示统一品牌、瑞士活版主宣言与 01..04 模块索引
    expect(await screen.findByRole('heading', { name: '登录' })).toBeInTheDocument();
    expect(screen.getAllByText('唯智学鉴工坊').length).toBeGreaterThan(0);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('错题有章法，学习更轻松');
    expect(screen.getByText('整卷阅卷')).toBeInTheDocument();
    expect(screen.getByText('01 / 账号入口')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: '登录或学生注册切换' })).toBeNull();

    // 确认已彻底移除冗余副标题、AI 味介绍段落、3 条模板化 bullet 与底层 Cookie 工程噪音
    expect(screen.queryByText('老师、管理员与学生共用同一入口，登录后自动进入对应空间')).toBeNull();
    expect(screen.queryByText(/支持教师开展整卷阅卷/)).toBeNull();
    expect(screen.queryByText(/整卷直批与可核验采分点/)).toBeNull();
    expect(screen.queryByText(/试卷结构化 LaTeX 提取/)).toBeNull();
    expect(screen.queryByText(/自动归集个人错题本/)).toBeNull();
    expect(screen.queryByText(/HttpOnly \+ SameSite=Strict/)).toBeNull();

    await waitFor(() => {
      expect(document.title).toBe('唯智学鉴工坊 — 错题有章法，学习更轻松');
    });

    // 点击底部轻量切换入口进入学生注册，再点击「返回登录」切回
    fireEvent.click(screen.getByRole('button', { name: /注册学生账号/ }));
    expect(await screen.findByRole('heading', { name: '注册学生账号' })).toBeInTheDocument();
    expect(screen.getByLabelText(/班级码/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '创建学生账号' })).toBeInTheDocument();
    expect(screen.getByText('02 / 学生注册')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /返回登录/ }));
    expect(await screen.findByRole('heading', { name: '登录' })).toBeInTheDocument();
    expect(screen.getByText('01 / 账号入口')).toBeInTheDocument();
    view1.unmount();

    // 自定义 /api/brand 覆盖品牌名、印章与 Slogan，同时 URL ?code=654321 自动切入注册态并预填
    mockApi.brand.mockResolvedValueOnce({
      name: '星河数理书院',
      mark: '星',
      slogan: '精练每一道好题',
      subtitle: '自定义副标题展示',
    });
    const view2 = renderRouterAt('/login?code=654321');
    expect(await screen.findByRole('heading', { name: '注册学生账号' })).toBeInTheDocument();
    expect(screen.getByText('已填入班级码 654321，注册后将自动加入班级')).toBeInTheDocument();
    expect((screen.getByLabelText(/班级码/) as HTMLInputElement).value).toBe('654321');
    expect(screen.getByRole('button', { name: '注册并加入班级' })).toBeInTheDocument();
    expect((await screen.findAllByText('星河数理书院')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('星').length).toBeGreaterThan(0);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('精练每一道好题');
    await waitFor(() => {
      expect(document.title).toBe('星河数理书院 — 精练每一道好题');
    });
    view2.unmount();

    // 教师端 AppShell 与学生端 StudentShell 均动态读取品牌
    mockApi.brand.mockResolvedValue({
      name: '知行学社',
      mark: '知',
      slogan: '以错为镜，笃学致远',
      subtitle: '教学与错题空间',
    });
    mockApi.me.mockResolvedValueOnce(teacherUser);
    const teacherView = renderRouterAt('/batches');
    expect(await screen.findByText('知行学社')).toBeInTheDocument();
    expect(screen.getByText('知')).toBeInTheDocument();
    teacherView.unmount();

    mockApi.me.mockResolvedValueOnce(studentUser);
    const studentView = renderRouterAt('/student/assignments');
    expect((await screen.findAllByText('知行学社')).length).toBeGreaterThan(0);
    studentView.unmount();
  });

  it('PaperEditorPage 顶栏移除独立「建立向量索引」按钮，收纳进「导出 / 更多」菜单并可触发重建检索索引', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter initialEntries={['/papers/paper-1']}>
        <AppProviders client={client}>
          <Routes>
            <Route path="/papers/:paperId" element={<PaperEditorPage />} />
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );

    expect(await screen.findByText('九年级数学阶段测')).toBeInTheDocument();
    // 顶栏不再有独立的「建立向量索引」主按钮
    expect(screen.queryByRole('button', { name: /建立向量索引/ })).toBeNull();

    // 打开「导出 / 更多」下拉菜单，找到「重建检索索引」与静默索引说明
    const moreBtn = screen.getByRole('button', { name: /导出 \/ 更多/ });
    fireEvent.keyDown(moreBtn, { key: 'Enter' });

    const rebuildItem = await screen.findByRole('menuitem', { name: /重建检索索引/ });
    expect(rebuildItem).toHaveTextContent('系统已自动建立检索索引，题库变更后可按需手动刷新');
    fireEvent.click(rebuildItem);

    await waitFor(() => {
      expect(mockApi.indexPaper).toHaveBeenCalledWith('paper-1', true);
    });
  });

  it('管理员端 AdminEnginesPage 提供分组「模力方舟」预设（不硬塞过时模型 ID），教师端教学偏好不再暴露引擎接入', async () => {
    mockApi.me.mockResolvedValue(adminUser);
    mockAdminApi.listEngines.mockResolvedValue([]);
    renderRouterAt('/admin/engines');

    // 打开接入引擎弹窗并从分组下拉选择「模力方舟」预设
    fireEvent.click(await screen.findByRole('button', { name: '接入 AI 引擎' }));
    const presetSelect = await screen.findByRole('combobox', { name: /接入方式 \/ 服务商预设/ });
    await userEvent.setup().click(presetSelect);
    await userEvent.setup().click(await screen.findByRole('option', { name: '模力方舟' }));

    expect((screen.getByLabelText(/Base URL/) as HTMLInputElement).value).toBe('https://ai.gitee.com/v1');
    expect((screen.getByLabelText(/批改模型/) as HTMLInputElement).value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
  });
});
