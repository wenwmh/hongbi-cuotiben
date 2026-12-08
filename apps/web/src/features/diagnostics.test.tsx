import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import { AppProviders } from '@/app/providers';
import { BatchLayout } from './batches/BatchLayout';
import { BatchDetailPage } from './batches/BatchDetailPage';
import { SubmissionGradePage } from './batches/SubmissionGradePage';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  getBatch: vi.fn(),
  getBatchStats: vi.fn(),
  getSubmission: vi.fn(),
  listPromptTemplates: vi.fn(),
  listClassStudents: vi.fn(),
  listPapers: vi.fn(),
  createSubmission: vi.fn(),
  runSubmission: vi.fn(),
  updateBatch: vi.fn(),
  submissionPageUrl: (id: string, page: number) => `/api/v2/submissions/${id}/pages/${page}`,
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
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.getBatch.mockResolvedValue(baseBatch);
    mockApi.getBatchStats.mockResolvedValue([]);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.runSubmission.mockResolvedValue({ ...baseBatch.submissions[0], status: 'queued', error: null });
    mockApi.getSubmission.mockResolvedValue({
      ...baseBatch.submissions[0],
      results: [],
    });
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
    fireEvent.click(screen.getByRole('button', { name: /批改策略/ }));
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
    expect(within(confirmDialog).getByText('page-1.png')).toBeInTheDocument();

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
});
