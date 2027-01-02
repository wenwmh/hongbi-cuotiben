import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AppProviders } from '@/app/providers';
import { ErrorDiagnosticPanel } from '@/components/ErrorDiagnosticPanel';
import { BatchLayout } from './batches/BatchLayout';
import { BatchDetailPage } from './batches/BatchDetailPage';
import { SubmissionGradePage } from './batches/SubmissionGradePage';
import { PapersPage } from './papers/PapersPage';
import { PaperEditorPage } from './papers/PaperEditorPage';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  getBatch: vi.fn(),
  getBatchStats: vi.fn(),
  getSubmission: vi.fn(),
  listPromptTemplates: vi.fn(),
  listClassStudents: vi.fn(),
  listPapers: vi.fn(),
  getPaper: vi.fn(),
  runPaper: vi.fn(),
  createSubmission: vi.fn(),
  runSubmission: vi.fn(),
  updateBatch: vi.fn(),
  submissionPageUrl: (id: string, page: number) => `/api/submissions/${id}/pages/${page}`,
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { ...actual.api, ...mockApi },
  };
});

function renderAt(path: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <AppProviders client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/batches/:batchId" element={<BatchLayout />}>
            <Route index element={<BatchDetailPage />} />
            <Route path="submissions/:submissionId" element={<SubmissionGradePage />} />
          </Route>
        </Routes>
      </MemoryRouter>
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

const tlsRawErrorWithSecret =
  '连接模型接口失败：Connection error.: Client network socket disconnected before secure TLS connection was established (ECONNRESET) at https://gw.example.test/v1/chat/completions?api_key=leakQuerySecret99 Authorization: Bearer sk-live-secret998877';

const baseBatch = {
  id: 'b1',
  ownerId: 'u1',
  title: '高二数学周测',
  classId: null,
  paperId: null,
  providerId: null,
  promptTemplateId: null,
  highRes: false,
  solveBeforeGrade: true,
  recheckMode: 'off' as const,
  draftStandard: {
    status: 'ready' as const,
    sourceSubmissionId: 's-tls',
    solvingToken: null,
    solvingOwner: null,
    solvingStartedAt: null,
    generatedAt: '2026-04-01T00:00:00Z',
    updatedAt: '2026-04-01T00:00:00Z',
    error: null,
    questions: [
      {
        no: '1',
        kind: 'written' as const,
        maxScore: 5,
        stemLatex: '解方程 $2x=4$',
        answerLatex: '$x=2$',
        analysisLatex: '两边同除以 2',
        rubric: [],
      },
    ],
  },
  referenceText: '',
  referenceFiles: [],
  instructions: '',
  published: false,
  showAnswers: false,
  aiSummary: null,
  createdAt: '2026-04-01T00:00:00Z',
  paper: null,
  submissions: [
    {
      id: 's-tls',
      batchId: 'b1',
      studentId: null,
      label: '张三-6页整卷',
      sourceFiles: [{ key: 'k1', mime: 'application/pdf' as const, name: 'zhangsan.pdf', bytes: 2048 }],
      pageCount: 6,
      status: 'failed' as const,
      progressText: '',
      error: tlsRawErrorWithSecret,
      totalScore: null,
      maxScore: null,
      needsReviewCount: 0,
      exportKey: null,
      exportDetailedKey: null,
      createdAt: '2026-04-01T00:00:00Z',
      updatedAt: '2026-04-01T00:00:00Z',
    },
    {
      id: 's-timeout',
      batchId: 'b1',
      studentId: null,
      label: '李四-超时卷',
      sourceFiles: [{ key: 'k2', mime: 'application/pdf' as const, name: 'lisi.pdf', bytes: 1024 }],
      pageCount: 2,
      status: 'failed' as const,
      progressText: '',
      error: 'The operation was aborted due to timeout',
      totalScore: null,
      maxScore: null,
      needsReviewCount: 0,
      exportKey: null,
      exportDetailedKey: null,
      createdAt: '2026-04-01T00:00:00Z',
      updatedAt: '2026-04-01T00:00:00Z',
    },
    {
      id: 's-auth',
      batchId: 'b1',
      studentId: null,
      label: '王五-鉴权失败',
      sourceFiles: [{ key: 'k3', mime: 'application/pdf' as const, name: 'wangwu.pdf', bytes: 1024 }],
      pageCount: 1,
      status: 'failed' as const,
      progressText: '',
      error: '鉴权失败，请检查模型 API Key 与权限（HTTP 401）',
      totalScore: null,
      maxScore: null,
      needsReviewCount: 0,
      exportKey: null,
      exportDetailedKey: null,
      createdAt: '2026-04-01T00:00:00Z',
      updatedAt: '2026-04-01T00:00:00Z',
    },
    {
      id: 's-rate',
      batchId: 'b1',
      studentId: null,
      label: '赵六-限流卷',
      sourceFiles: [{ key: 'k4', mime: 'application/pdf' as const, name: 'zhaoliu.pdf', bytes: 1024 }],
      pageCount: 1,
      status: 'failed' as const,
      progressText: '',
      error: '上游接口触发限流（HTTP 429），请稍后重试',
      totalScore: null,
      maxScore: null,
      needsReviewCount: 0,
      exportKey: null,
      exportDetailedKey: null,
      createdAt: '2026-04-01T00:00:00Z',
      updatedAt: '2026-04-01T00:00:00Z',
    },
  ],
};

function dispatchImagePaste(target: EventTarget, filename = 'shot.png') {
  const file = new File([new Uint8Array([137, 80, 78, 71])], filename, { type: 'image/png' });
  const ev = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(ev, 'clipboardData', {
    value: { items: [{ kind: 'file', getAsFile: () => file }] },
  });
  target.dispatchEvent(ev);
  return ev;
}

describe('Issue #3 失败诊断闭环与批次详情粘贴守卫', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    toast.dismiss();
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.getBatch.mockResolvedValue(baseBatch);
    mockApi.getBatchStats.mockResolvedValue([]);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.runPaper.mockResolvedValue({ id: 'p-failed', status: 'queued', error: null });
    mockApi.runSubmission.mockResolvedValue({ ...baseBatch.submissions[0], status: 'queued', error: null });
    mockApi.getSubmission.mockResolvedValue({
      ...baseBatch.submissions[0],
      results: [],
    });
  });

  afterEach(() => {
    toast.dismiss();
    vi.restoreAllMocks();
  });

  it('批次详情失败答卷行：区分错误分类徽标、展开完整脱敏详情、一键复制、支持进入详情页并保留重试', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    renderAt('/batches/b1');
    expect(await screen.findByText('张三-6页整卷')).toBeInTheDocument();

    // 4 种错误分类徽标清晰区分
    expect(screen.getByText('连接模型接口失败')).toBeInTheDocument();
    expect(screen.getByText('请求或批改超时')).toBeInTheDocument();
    expect(screen.getByText('鉴权或权限失败')).toBeInTheDocument();
    expect(screen.getByText('限流或额度不足')).toBeInTheDocument();

    const tlsRow = screen.getByText('张三-6页整卷').closest('tr')!;
    // 不依赖 title 截断，先展开完整脱敏详情
    const expandBtn = within(tlsRow).getByRole('button', { name: /展开详情/ });
    expect(expandBtn).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(expandBtn);

    const detailEl = within(tlsRow).getByTestId('diagnostic-error-detail');
    expect(detailEl.textContent).toContain(
      'Client network socket disconnected before secure TLS connection was established',
    );
    expect(detailEl.textContent).not.toContain('leakQuerySecret99');
    expect(detailEl.textContent).not.toContain('sk-live-secret998877');
    expect(detailEl.textContent).toContain('[REDACTED]');

    // 一键复制脱敏诊断信息并展示已复制反馈
    fireEvent.click(within(tlsRow).getByRole('button', { name: /复制诊断/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copiedText = writeText.mock.calls[0][0] as string;
    expect(copiedText).toContain('答卷：张三-6页整卷');
    expect(copiedText).toContain('错误分类：连接模型接口失败');
    expect(copiedText).toContain(
      'Client network socket disconnected before secure TLS connection was established',
    );
    expect(copiedText).not.toContain('sk-live-secret998877');
    expect(copiedText).not.toContain('leakQuerySecret99');
    expect(await within(tlsRow).findByRole('button', { name: /已复制/ })).toBeInTheDocument();

    // 收起详情正常
    fireEvent.click(within(tlsRow).getByRole('button', { name: /收起详情/ }));
    expect(within(tlsRow).queryByTestId('diagnostic-error-detail')).toBeNull();

    // 保留原地重试入口
    fireEvent.click(within(tlsRow).getByRole('button', { name: /重试/ }));
    await waitFor(() => expect(mockApi.runSubmission).toHaveBeenCalledWith('s-tls'));

    // 放开失败答卷进入详情页入口，跳转至 SubmissionGradePage 并呈现同一套诊断卡片
    fireEvent.click(within(tlsRow).getByRole('button', { name: '查看详情' }));
    expect(await screen.findByText('本卷批改未能完成')).toBeInTheDocument();
    expect(screen.getByText('连接模型接口失败')).toBeInTheDocument();
    const cardDetail = screen.getByTestId('diagnostic-error-detail');
    expect(cardDetail.textContent).toContain(
      'Client network socket disconnected before secure TLS connection was established',
    );
    expect(cardDetail.textContent).not.toContain('sk-live-secret998877');

    // 详情页支持一键复制脱敏诊断与一键重试
    fireEvent.click(screen.getByRole('button', { name: /复制脱敏诊断信息/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: /一键重新批改本卷/ }));
    await waitFor(() => expect(mockApi.runSubmission).toHaveBeenCalledTimes(2));
  });

  it('批次详情全局粘贴守卫：弹窗打开、上传中或焦点位于文本输入控件时绝不误触或篡改上传弹窗，正常主视图可粘贴触发', async () => {
    renderAt('/batches/b1');
    expect(await screen.findByText('高二数学周测')).toBeInTheDocument();

    // 1. 打开「批改策略」弹窗时粘贴图片：绝不弹出上传核对弹窗，不 preventDefault
    const moreBtn = screen.getByRole('button', { name: '更多批次操作' });
    fireEvent.keyDown(moreBtn, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /批改策略/ }));
    expect(await screen.findByText('调整本批批改策略')).toBeInTheDocument();
    const strategyPaste = dispatchImagePaste(window, 'in-strategy.png');
    expect(strategyPaste.defaultPrevented).toBe(false);
    expect(screen.queryByText(/确认上传并自动批改/)).toBeNull();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // 2. 打开「草稿标准」弹窗时粘贴图片：同样忽略
    fireEvent.click(screen.getByRole('button', { name: /查看 \/ 编辑草稿标准/ }));
    expect(await screen.findByText('查看与编辑批次共享草稿标准')).toBeInTheDocument();
    const draftPaste = dispatchImagePaste(window, 'in-draft.png');
    expect(draftPaste.defaultPrevented).toBe(false);
    expect(screen.queryByText(/确认上传并自动批改/)).toBeNull();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // 3. 焦点在文本输入控件（input / contenteditable）时粘贴：不干扰输入也不触发上传弹窗
    const externalInput = document.createElement('input');
    externalInput.type = 'text';
    document.body.appendChild(externalInput);
    try {
      externalInput.focus();
      const inputPaste = dispatchImagePaste(externalInput, 'in-input.png');
      expect(inputPaste.defaultPrevented).toBe(false);
      expect(screen.queryByText(/确认上传并自动批改/)).toBeNull();
    } finally {
      document.body.removeChild(externalInput);
    }

    const editableDiv = document.createElement('div');
    editableDiv.setAttribute('contenteditable', 'true');
    editableDiv.tabIndex = 0;
    document.body.appendChild(editableDiv);
    try {
      editableDiv.focus();
      const cePaste = dispatchImagePaste(editableDiv, 'in-ce.png');
      expect(cePaste.defaultPrevented).toBe(false);
      expect(screen.queryByText(/确认上传并自动批改/)).toBeNull();
    } finally {
      document.body.removeChild(editableDiv);
    }

    // 4. 正常主视图（无打开弹窗、非上传态、无表单输入焦点）：粘贴截图触发待上传核对弹窗
    (document.activeElement as HTMLElement | null)?.blur?.();
    const mainPaste = dispatchImagePaste(window, 'page-1.png');
    expect(mainPaste.defaultPrevented).toBe(true);
    const confirmDialog = await screen.findByRole('dialog');
    expect(within(confirmDialog).getByText(/确认上传并自动批改（1 份答卷）/)).toBeInTheDocument();
    expect(within(confirmDialog).getAllByText('page-1.png').length).toBeGreaterThanOrEqual(1);

    // 5. 上传核对弹窗已打开时再次粘贴图片：绝不篡改/覆写当前待上传清单
    const whileConfirmOpenPaste = dispatchImagePaste(window, 'tamper-page-2.png');
    expect(whileConfirmOpenPaste.defaultPrevented).toBe(false);
    expect(within(confirmDialog).queryByText('tamper-page-2.png')).toBeNull();
    expect(within(confirmDialog).getByText(/确认上传并自动批改（1 份答卷）/)).toBeInTheDocument();

    // 6. 上传提交流程中（uploading=true）：粘贴图片直接忽略
    let resolveUpload!: (v: unknown) => void;
    mockApi.createSubmission.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUpload = resolve;
        }),
    );
    fireEvent.click(within(confirmDialog).getByRole('button', { name: /确认上传并自动批改/ }));
    await waitFor(() => expect(mockApi.createSubmission).toHaveBeenCalledTimes(1));
    const whileUploadingPaste = dispatchImagePaste(window, 'while-uploading.png');
    expect(whileUploadingPaste.defaultPrevented).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();

    resolveUpload({ ...baseBatch.submissions[0], id: 's-new', status: 'queued', error: null });
    await waitFor(() => expect(screen.queryByText(/正在上传并自动启动批改/)).toBeNull());
  });

  it('ErrorDiagnosticPanel card 模式：默认展开、自定义标题、展开收起与复制成功/降级失败提示', async () => {
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Permission denied'));
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const origExecCommand = document.execCommand;
    Object.defineProperty(document, 'execCommand', {
      value: vi.fn().mockReturnValue(false),
      configurable: true,
    });

    try {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <AppProviders client={client}>
          <ErrorDiagnosticPanel
            variant="card"
            title="试卷提取未能完成"
            submissionLabel="期中压轴测试卷"
            error="上游接口触发限流（HTTP 429），Authorization: Bearer sk-live-secret998877"
          />
        </AppProviders>,
      );

      // 默认展开（defaultExpanded=true），展示自定义标题、HTTP 429 与分类徽标、阶段及脱敏详情
      expect(screen.getByText('试卷提取未能完成')).toBeInTheDocument();
      expect(screen.getByText('限流或额度不足')).toBeInTheDocument();
      expect(screen.getByText('HTTP 429')).toBeInTheDocument();
      expect(screen.getByText('失败阶段：限流与配额检查')).toBeInTheDocument();
      const detailPre = screen.getByTestId('diagnostic-error-detail');
      expect(detailPre.textContent).toContain('HTTP 429');
      expect(detailPre.textContent).not.toContain('sk-live-secret998877');
      expect(detailPre.textContent).toContain('[REDACTED]');

      // 收起与重新展开详情
      fireEvent.click(screen.getByRole('button', { name: /收起脱敏错误详情/ }));
      expect(screen.queryByTestId('diagnostic-error-detail')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /展开完整脱敏详情/ }));
      expect(screen.getByTestId('diagnostic-error-detail')).toBeInTheDocument();

      // 第一次复制成功：展示「已复制诊断」与成功 toast
      fireEvent.click(screen.getByRole('button', { name: /复制脱敏诊断信息/ }));
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
      expect(await screen.findByRole('button', { name: /已复制诊断/ })).toBeInTheDocument();
      expect(await screen.findByText('已复制脱敏诊断信息')).toBeInTheDocument();

      // 第二次复制失败（Clipboard API 抛错且 execCommand 返回 false）：优雅降级弹出失败提示且不抛未捕获异常
      fireEvent.click(screen.getByRole('button', { name: /已复制诊断|复制脱敏诊断信息/ }));
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
      expect(await screen.findByText('复制失败，请展开详情后手动复制')).toBeInTheDocument();
    } finally {
      Object.defineProperty(document, 'execCommand', {
        value: origExecCommand,
        configurable: true,
      });
    }
  });

  it('PapersPage 失败试卷卡片：挂载诊断面板且不截断、展开/复制绝不误触跳转详情页，并保留重试按钮', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    mockApi.listPapers.mockResolvedValue([
      {
        id: 'p-tls',
        ownerId: 'u1',
        title: '高一数学月考空白卷',
        subject: '数学',
        promptTemplateId: null,
        sourceFiles: [{ key: 'p1', mime: 'application/pdf', name: 'exam.pdf', bytes: 2048 }],
        answerFiles: [],
        pageCount: 4,
        status: 'failed',
        progressText: '',
        error: tlsRawErrorWithSecret,
        createdAt: '2026-04-02T00:00:00Z',
        updatedAt: '2026-04-02T00:00:00Z',
      },
    ]);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <AppProviders client={client}>
        <MemoryRouter initialEntries={['/papers?tab=papers']}>
          <Routes>
            <Route path="/papers" element={<PapersPage />} />
            <Route path="/papers/:paperId" element={<div data-testid="paper-detail-marker">detail</div>} />
          </Routes>
        </MemoryRouter>
      </AppProviders>,
    );

    const titleLink = await screen.findByRole('link', { name: '高一数学月考空白卷' });
    const card = titleLink.closest('div.group') as HTMLElement;
    expect(card).not.toBeNull();

    // 展示分类徽标，且无旧版 line-clamp-2 裸截断错误段落
    expect(within(card).getByText('连接模型接口失败')).toBeInTheDocument();
    expect(card.querySelector('.line-clamp-2')).toBeNull();

    // 点击「展开详情」：展示完整脱敏详情且停留在 /papers（不触发导航）
    const expandBtn = within(card).getByRole('button', { name: /展开详情/ });
    fireEvent.click(expandBtn);
    expect(screen.queryByTestId('paper-detail-marker')).toBeNull();
    const detailEl = within(card).getByTestId('diagnostic-error-detail');
    expect(detailEl.textContent).toContain(
      'Client network socket disconnected before secure TLS connection was established',
    );
    expect(detailEl.textContent).not.toContain('sk-live-secret998877');
    expect(detailEl.textContent).not.toContain('leakQuerySecret99');

    // 点击「复制诊断」：复制脱敏信息且绝不误触导航
    fireEvent.click(within(card).getByRole('button', { name: /复制诊断/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('paper-detail-marker')).toBeNull();
    expect(writeText.mock.calls[0][0]).toContain('高一数学月考空白卷');
    expect(writeText.mock.calls[0][0]).not.toContain('sk-live-secret998877');

    // 点击「重试」按钮正常触发 api.runPaper
    fireEvent.click(within(card).getByRole('button', { name: /重试/ }));
    await waitFor(() => expect(mockApi.runPaper).toHaveBeenCalledWith('p-tls'));
    expect(screen.queryByTestId('paper-detail-marker')).toBeNull();
  });

  it('PaperEditorPage 提取失败态：渲染诊断卡片、脱敏详情，支持重新提取与返回试卷库', async () => {
    mockApi.getPaper.mockResolvedValue({
      id: 'p-failed',
      ownerId: 'u1',
      title: '九年级物理力学卷',
      subject: '物理',
      promptTemplateId: null,
      sourceFiles: [{ key: 'p2', mime: 'application/pdf', name: 'physics.pdf', bytes: 1024 }],
      answerFiles: [],
      pageCount: 2,
      status: 'failed',
      progressText: '',
      error: tlsRawErrorWithSecret,
      createdAt: '2026-04-02T00:00:00Z',
      updatedAt: '2026-04-02T00:00:00Z',
      questions: [],
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <AppProviders client={client}>
        <MemoryRouter initialEntries={['/papers/p-failed']}>
          <Routes>
            <Route path="/papers" element={<div data-testid="papers-list-marker">papers-list</div>} />
            <Route path="/papers/:paperId" element={<PaperEditorPage />} />
          </Routes>
        </MemoryRouter>
      </AppProviders>,
    );

    expect(await screen.findByText('试卷提取未能完成')).toBeInTheDocument();
    expect(screen.getByText('连接模型接口失败')).toBeInTheDocument();
    const detail = screen.getByTestId('diagnostic-error-detail');
    expect(detail.textContent).toContain(
      'Client network socket disconnected before secure TLS connection was established',
    );
    expect(detail.textContent).not.toContain('sk-live-secret998877');
    expect(detail.textContent).not.toContain('leakQuerySecret99');

    // 点击「重新提取」触发 api.runPaper
    fireEvent.click(screen.getByRole('button', { name: '重新提取' }));
    await waitFor(() => expect(mockApi.runPaper).toHaveBeenCalledWith('p-failed'));

    // 点击「返回试卷」跳转回 /papers
    fireEvent.click(screen.getByRole('button', { name: '返回试卷' }));
    expect(await screen.findByTestId('papers-list-marker')).toBeInTheDocument();
  });

  it('BatchDetailPage 批次共享标准 draftStandard 定锚失败：展示 ErrorDiagnosticPanel 分类徽标并支持展开与复制脱敏详情', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    mockApi.getBatch.mockResolvedValue({
      ...baseBatch,
      submissions: [],
      draftStandard: {
        status: 'failed' as const,
        sourceSubmissionId: 's-1',
        solvingToken: null,
        solvingOwner: null,
        solvingStartedAt: null,
        generatedAt: null,
        updatedAt: '2026-04-02T00:00:00Z',
        error: 'The operation was aborted due to timeout while calling https://gw.example.test?api_key=draftSecret88',
        questions: [],
      },
    });

    renderAt('/batches/b1');
    expect(await screen.findByText('本批共享参考答案与评分标准')).toBeInTheDocument();
    expect(screen.getByText('定锚失败')).toBeInTheDocument();

    const inlinePanel = screen.getByTestId('inline-error-diagnostic');
    expect(within(inlinePanel).getByText('请求或批改超时')).toBeInTheDocument();

    fireEvent.click(within(inlinePanel).getByRole('button', { name: /展开详情/ }));
    const detailEl = within(inlinePanel).getByTestId('diagnostic-error-detail');
    expect(detailEl.textContent).toContain('The operation was aborted due to timeout');
    expect(detailEl.textContent).not.toContain('draftSecret88');
    expect(detailEl.textContent).toContain('[REDACTED]');

    fireEvent.click(within(inlinePanel).getByRole('button', { name: /复制诊断/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0][0]).toContain('高二数学周测 · 共享标准');
    expect(writeText.mock.calls[0][0]).toContain('错误分类：请求或批改超时');
    expect(writeText.mock.calls[0][0]).not.toContain('draftSecret88');
  });
});
