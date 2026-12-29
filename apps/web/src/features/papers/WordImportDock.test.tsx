import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { DOCX_MIME, type PaperDetail, type User } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { bumpSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import { RedrawFigureModal } from '@/components/RedrawFigureModal';
import { PapersPage } from './PapersPage';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listPapers: vi.fn(),
  importDocxPaper: vi.fn(),
  listPromptTemplates: vi.fn(),
  listPoolQuestions: vi.fn(),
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

vi.mock('@/lib/sse', () => ({
  connectSse: vi.fn(() => ({ close: vi.fn() })),
  usePaperEvents: vi.fn(() => ({ connection: 'connected' })),
}));

const teacher: User = {
  id: 'u-docx',
  username: 'teacher_word',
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

const importedPaper: PaperDetail = {
  id: 'p-word-99',
  ownerId: 'u-docx',
  title: '期中 Word 模拟卷',
  subject: '数学',
  sourceKind: 'library',
  promptTemplateId: null,
  sourceFiles: [{ key: 'k1', mime: DOCX_MIME, name: '期中 Word 模拟卷.docx', bytes: 1024 }],
  answerFiles: [],
  status: 'done',
  fullLatex: '',
  pageCount: 0,
  progressText: 'Word 导入完成',
  error: null,
  createdAt: '2026-04-02T00:00:00.000Z',
  updatedAt: '2026-04-02T00:00:00.000Z',
  questions: [],
};

describe('Word (.docx) 非锁窗后台导入与取消/重试闭环', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue(teacher);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.listPoolQuestions.mockResolvedValue({ items: [], total: 0 });
  });

  afterEach(() => {
    cleanup();
  });

  it('提交 Word 导入后立即收起弹窗不锁页，可取消中止请求并保留原文件一键重试，完成后提示前往校题而不强跳', async () => {
    let resolveSecond!: (v: unknown) => void;
    let firstSignal: AbortSignal | undefined;
    mockApi.importDocxPaper
      .mockImplementationOnce((payload: { signal?: AbortSignal }) => {
        firstSignal = payload.signal;
        return new Promise(() => {});
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <AppProviders client={client}>
        <MemoryRouter initialEntries={['/papers?tab=papers']}>
          <Routes>
            <Route path="/papers" element={<PapersPage />} />
            <Route path="/papers/:id" element={<div data-testid="landed-editor">校题页</div>} />
          </Routes>
        </MemoryRouter>
      </AppProviders>,
    );

    fireEvent.click(await screen.findByRole('button', { name: /提取新试卷/ }));
    const fileInput = document.querySelector('input[type="file"][multiple]') as HTMLInputElement;
    const docx = new File(['PK\x03\x04test'], '期中 Word 模拟卷.docx', { type: DOCX_MIME });
    fireEvent.change(fileInput, { target: { files: [docx] } });

    await waitFor(() => expect(screen.getByText('Word (.docx) 原生直导试卷')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: '一键解析并导入题库' }));

    // 1. 立即收起弹窗，老师可继续浏览页面；顶部出现柔和进度条
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText(/正在后台导入「期中 Word 模拟卷」/)).toBeInTheDocument();
    await waitFor(() => expect(mockApi.importDocxPaper).toHaveBeenCalledTimes(1));
    expect(firstSignal?.aborted).toBe(false);

    // 2. 取消导入：真实中止 AbortSignal，并保留原文件提供一键重试（含 360px 触控热区）
    const cancelBtn = screen.getByRole('button', { name: '取消导入' });
    expect(cancelBtn.className).toContain('max-sm:min-h-[40px]');
    fireEvent.click(cancelBtn);
    expect(firstSignal?.aborted).toBe(true);
    expect(await screen.findByText(/已取消导入「期中 Word 模拟卷」/)).toBeInTheDocument();
    const dismissBtn = screen.getByRole('button', { name: '收起 Word 导入提示' });
    expect(dismissBtn.className).toContain('max-sm:min-h-[40px]');
    expect(dismissBtn.className).toContain('max-sm:min-w-[40px]');

    // 3. 一键重试无需重选文件
    fireEvent.click(screen.getByRole('button', { name: '一键重试' }));
    await waitFor(() => expect(mockApi.importDocxPaper).toHaveBeenCalledTimes(2));

    await act(async () => {
      resolveSecond({
        paper: importedPaper,
        questions: [],
        stats: {
          questionCount: 8,
          mathCount: 4,
          imageCount: 1,
          skippedUnsupportedImages: 0,
          mode: 'ai',
          notice: null,
        },
      });
    });

    // 4. 导入完成提示前往校题，绝不强行跳离当前页面
    expect(await screen.findByText(/已导入完成/)).toBeInTheDocument();
    expect(screen.queryByTestId('landed-editor')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /前往校题/ }));
    expect(await screen.findByTestId('landed-editor')).toBeInTheDocument();
  });

  it('会话切换（bumpSessionEpoch / StaleSessionError）时静默丢弃 Word 导入响应，零脏 Toast、零缓存污染', async () => {
    let rejectInFlight!: (err: unknown) => void;
    mockApi.importDocxPaper.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectInFlight = reject;
        }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <AppProviders client={client}>
        <MemoryRouter initialEntries={['/papers?tab=papers']}>
          <Routes>
            <Route path="/papers" element={<PapersPage />} />
          </Routes>
        </MemoryRouter>
      </AppProviders>,
    );

    fireEvent.click(await screen.findByRole('button', { name: /提取新试卷/ }));
    const fileInput = document.querySelector('input[type="file"][multiple]') as HTMLInputElement;
    const docx = new File(['PK\x03\x04session'], '切号隔离测试.docx', { type: DOCX_MIME });
    fireEvent.change(fileInput, { target: { files: [docx] } });

    await waitFor(() => expect(screen.getByText('Word (.docx) 原生直导试卷')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: '一键解析并导入题库' }));
    await waitFor(() => expect(mockApi.importDocxPaper).toHaveBeenCalledTimes(1));

    // 模拟退登/切号触发会话纪元递增 + requestJson 抛出 StaleSessionError
    await act(async () => {
      bumpSessionEpoch();
      rejectInFlight(new StaleSessionError());
    });

    // 绝不弹出「Word 导入失败」脏 Toast，绝不写入新会话 ['papers'] 缓存
    expect(screen.queryByText(/Word 导入失败/)).toBeNull();
    expect(screen.queryByText(/会话已切换/)).toBeNull();
    expect(client.getQueryData(['papers'])).toEqual([]);
  });

  it('离开 PapersPage 卸载组件时立即中止在途 Word 导入请求（signal.aborted === true）且不写缓存', async () => {
    let observedSignal: AbortSignal | undefined;
    let resolveLate!: (v: unknown) => void;
    mockApi.importDocxPaper.mockImplementationOnce((payload: { signal?: AbortSignal }) => {
      observedSignal = payload.signal;
      return new Promise((resolve) => {
        resolveLate = resolve;
      });
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const { unmount } = render(
      <AppProviders client={client}>
        <MemoryRouter initialEntries={['/papers?tab=papers']}>
          <Routes>
            <Route path="/papers" element={<PapersPage />} />
          </Routes>
        </MemoryRouter>
      </AppProviders>,
    );

    fireEvent.click(await screen.findByRole('button', { name: /提取新试卷/ }));
    const fileInput = document.querySelector('input[type="file"][multiple]') as HTMLInputElement;
    const docx = new File(['PK\x03\x04unmount'], '离页中止测试.docx', { type: DOCX_MIME });
    fireEvent.change(fileInput, { target: { files: [docx] } });

    await waitFor(() => expect(screen.getByText('Word (.docx) 原生直导试卷')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: '一键解析并导入题库' }));
    await waitFor(() => expect(mockApi.importDocxPaper).toHaveBeenCalledTimes(1));
    expect(observedSignal?.aborted).toBe(false);

    unmount();
    expect(observedSignal?.aborted).toBe(true);

    await act(async () => {
      resolveLate({
        paper: importedPaper,
        questions: [],
        stats: { questionCount: 1, mathCount: 0, imageCount: 0, skippedUnsupportedImages: 0, mode: 'local', notice: null },
      });
    });
    expect(client.getQueryData(['papers'])).toEqual([]);
  });

  it('重绘支持转入后台时，四个操作在受限宽度内可换行并保留加载文案', () => {
    render(
      <RedrawFigureModal
        open
        targetId="q-23"
        onOpenChange={vi.fn()}
        onBackgroundStart={vi.fn()}
        onSubmit={() => new Promise(() => {})}
        onSuccess={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '开始矢量重绘' }));

    // jsdom 不计算几何尺寸。桌面横排时，内层按钮组曾因 shrink-0 超出底栏，右对齐裁掉了「停」。
    const stop = screen.getByRole('button', { name: '停止等待并取消重绘' });
    const actions = stop.parentElement;
    expect(actions).toHaveClass('min-w-0', 'max-w-full', 'flex-wrap');
    expect(actions).not.toHaveClass('shrink-0');
    expect(actions).toContainElement(screen.getByRole('button', { name: '转入后台继续' }));
    expect(actions).toContainElement(screen.getByRole('button', { name: '仅中止并改说明' }));
    const loading = screen.getByRole('button', { name: '重绘中…', busy: true });
    expect(actions).toContainElement(loading);
    expect(loading).toBeDisabled();
    expect(screen.getByText('重绘中…').closest('.invisible')).toBeNull();
  });

  it('RedrawFigureModal 点击「仅中止并改说明」后中止请求并将焦点自动移交至微调说明输入框', async () => {
    let observedSignal: AbortSignal | undefined;
    const onSubmit = vi.fn((_id: string, _input: unknown, signal: AbortSignal) => {
      observedSignal = signal;
      return new Promise(() => {});
    });

    render(
      <RedrawFigureModal
        open
        targetId="q-redraw-focus"
        onOpenChange={vi.fn()}
        initialFigureKind="geometry"
        onSubmit={onSubmit}
        onSuccess={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /开始矢量重绘/ }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(observedSignal?.aborted).toBe(false);

    const abortStayBtn = await screen.findByRole('button', { name: '仅中止并改说明' });
    fireEvent.click(abortStayBtn);
    expect(observedSignal?.aborted).toBe(true);

    const textarea = document.getElementById('redraw-figure-instructions') as HTMLTextAreaElement;
    expect(textarea).toBeInstanceOf(HTMLTextAreaElement);
    await waitFor(() => expect(textarea).toHaveFocus());
  });
});
