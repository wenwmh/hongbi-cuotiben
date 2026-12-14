import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import type { Paper, PaperDetail, SubmissionDetail } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { PapersPage } from '@/features/papers/PapersPage';
import { PaperEditorPage } from '@/features/papers/PaperEditorPage';
import { SubmissionGradePage } from '@/features/batches/SubmissionGradePage';
import { BatchLayout } from '@/features/batches/BatchLayout';
import {
  TaskProgressPanel,
  formatElapsedClock,
  inferTaskProgress,
} from '@/components/TaskProgressPanel';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listPapers: vi.fn(),
  createPaper: vi.fn(),
  getPaper: vi.fn(),
  runPaper: vi.fn(),
  deletePaper: vi.fn(),
  listPromptTemplates: vi.fn(),
  getBatch: vi.fn(),
  getBatchStats: vi.fn(),
  getSubmission: vi.fn(),
  listBatches: vi.fn(),
  listClasses: vi.fn(),
  listProviders: vi.fn(),
  paperPageUrl: (id: string, page: number) => `/api/papers/${id}/pages/${page}`,
  submissionPageUrl: (id: string, page: number) => `/api/submissions/${id}/pages/${page}`,
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { ...actual.api, ...mockApi },
  };
});

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  readonly listeners = new Map<string, Array<(ev: MessageEvent) => void>>();
  onerror: ((ev: Event) => void) | null = null;
  closed = false;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: (ev: MessageEvent) => void) {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }

  emit(type: string, data: unknown) {
    const ev = { data: JSON.stringify(data) } as MessageEvent;
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  close() {
    this.closed = true;
  }
}

const sampleTeacher = {
  id: 'u1',
  username: 'teacher_chen',
  role: 'teacher' as const,
  disabled: false,
  prefs: { locale: 'zh-CN' },
  createdAt: '2026-12-08T10:00:00Z',
};

const nowIso = () => new Date().toISOString();

function makePaper(overrides: Partial<Paper> = {}): Paper {
  const ts = nowIso();
  return {
    id: 'p1',
    ownerId: 'u1',
    title: '八年级数学期中空白卷',
    subject: '数学',
    sourceKind: 'library',
    promptTemplateId: null,
    sourceFiles: [{ key: 'k1', mime: 'application/pdf', name: 'midterm.pdf', bytes: 2048 }],
    answerFiles: [],
    status: 'done',
    fullLatex: '',
    pageCount: 4,
    progressText: '提取完成',
    error: null,
    createdAt: ts,
    updatedAt: ts,
    ...overrides,
  };
}

function makeBatchDetail(subStatus: 'queued' | 'grading' | 'done' = 'grading', pageCount = 3) {
  const ts = nowIso();
  return {
    id: 'b1',
    ownerId: 'u1',
    title: '八年级 1 班周测',
    classId: null,
    paperId: null,
    providerId: null,
    promptTemplateId: null,
    highRes: false,
    solveBeforeGrade: false,
    recheckMode: 'off' as const,
    draftStandard: null,
    referenceText: '',
    referenceFiles: [],
    instructions: '',
    published: false,
    showAnswers: false,
    aiSummary: null,
    createdAt: ts,
    paper: null,
    submissions: [
      {
        id: 's1',
        batchId: 'b1',
        studentId: null,
        label: '李明 · 周测卷',
        sourceFiles: [{ key: 's1-k1', mime: 'image/jpeg' as const, name: 'p1.jpg', bytes: 4096 }],
        status: subStatus,
        pageCount,
        progressText: '正在批改第 1-3 页 · 正在用 SymPy 核验数学等价性',
        error: null,
        totalScore: null,
        maxScore: null,
        needsReviewCount: 0,
        exportKey: null,
        exportDetailedKey: null,
        answerSheetWarning: null,
        createdAt: ts,
        updatedAt: ts,
      },
    ],
  };
}

describe('TaskProgressPanel 阶段推断与计时器契约', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('extract 与 grade 各 4 阶段关键词推断准确且运行中永不为 0% 或 100%', () => {
    const extQueued = inferTaskProgress({ mode: 'extract', status: 'queued', pageCount: 0 });
    expect(extQueued.activeStepIndex).toBe(0);
    expect(extQueued.percent).toBeGreaterThan(0);
    expect(extQueued.percent).toBeLessThan(20);

    const extRender = inferTaskProgress({
      mode: 'extract',
      status: 'extracting',
      progressText: '正在渲染原卷',
      pageCount: 0,
    });
    expect(extRender.activeStepIndex).toBe(0);

    const extAi = inferTaskProgress({
      mode: 'extract',
      status: 'extracting',
      progressText: '正在提取第 1-2 页',
      pageCount: 4,
    });
    expect(extAi.activeStepIndex).toBe(1);
    expect(extAi.percent).toBeGreaterThan(extRender.percent);

    const extSvg = inferTaskProgress({
      mode: 'extract',
      status: 'extracting',
      progressText: '第 1-4 页 · 正在校验并提交结构化结果…',
      pageCount: 4,
    });
    expect(extSvg.activeStepIndex).toBe(2);
    expect(extSvg.percent).toBeGreaterThan(extAi.percent);

    const extFinalize = inferTaskProgress({
      mode: 'extract',
      status: 'extracting',
      progressText: '正在整理题单并生成整卷 LaTeX',
      pageCount: 4,
    });
    expect(extFinalize.activeStepIndex).toBe(3);
    expect(extFinalize.percent).toBeLessThan(100);

    const gradeRender = inferTaskProgress({
      mode: 'grade',
      status: 'grading',
      progressText: '正在渲染原卷',
      pageCount: 0,
    });
    expect(gradeRender.activeStepIndex).toBe(0);

    const gradeAnchor = inferTaskProgress({
      mode: 'grade',
      status: 'grading',
      progressText: '正在独立求解生成批次共享标准',
      pageCount: 3,
    });
    expect(gradeAnchor.activeStepIndex).toBe(1);

    const gradeChecking = inferTaskProgress({
      mode: 'grade',
      status: 'grading',
      progressText: '正在批改第 1-3 页 · 正在用 SymPy 核验数学等价性',
      pageCount: 3,
    });
    expect(gradeChecking.activeStepIndex).toBe(2);

    const gradeRecheck = inferTaskProgress({
      mode: 'grade',
      status: 'grading',
      progressText: '正在独立挑刺复核第 19 题（1/2）',
      pageCount: 3,
    });
    expect(gradeRecheck.activeStepIndex).toBe(3);
    expect(gradeRecheck.percent).toBeLessThan(100);

    expect(formatElapsedClock(0)).toBe('00:00');
    expect(formatElapsedClock(65)).toBe('01:05');
    expect(formatElapsedClock(3661)).toBe('01:01:01');
  });

  it('实时计时器按秒更新并在组件卸载时清理 clearInterval', () => {
    vi.useFakeTimers();
    const baseNow = new Date('2026-12-08T12:00:00Z').getTime();
    vi.setSystemTime(baseNow);
    const clearSpy = vi.spyOn(window, 'clearInterval');

    const startedAt = new Date(baseNow - 65_000).toISOString();
    const { unmount } = render(
      <AppProviders>
        <TaskProgressPanel
          mode="extract"
          status="extracting"
          progressText="正在提取第 1-2 页"
          pageCount={4}
          startedAt={startedAt}
        />
      </AppProviders>,
    );

    expect(screen.getByText('01:05')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByText('01:08')).toBeInTheDocument();

    const callsBeforeUnmount = clearSpy.mock.calls.length;
    unmount();
    expect(clearSpy.mock.calls.length).toBeGreaterThan(callsBeforeUnmount);
  });
});

describe('试卷提取与阅卷进度可视化交互契约', () => {
  const originalEventSource = globalThis.EventSource;

  beforeEach(() => {
    vi.clearAllMocks();
    FakeEventSource.instances = [];
    // @ts-expect-error test mock
    globalThis.EventSource = FakeEventSource;
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listProviders.mockResolvedValue([]);
  });

  afterEach(() => {
    globalThis.EventSource = originalEventSource;
  });

  it('上传空白试卷后停留在 /papers 不自动跳转，卡片立即展示运行进度且不再含 pgvector 黑话', async () => {
    const created = makePaper({
      id: 'p-created',
      title: '九年级几何专题空白卷',
      status: 'queued',
      pageCount: 0,
      progressText: '排队等待提取…',
    });
    mockApi.listPapers.mockResolvedValueOnce([]).mockResolvedValue([created]);
    mockApi.createPaper.mockResolvedValueOnce(created);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter initialEntries={['/papers?tab=papers']}>
        <AppProviders client={client}>
          <Routes>
            <Route path="/papers" element={<PapersPage />} />
            <Route path="/papers/:paperId" element={<div>paper-editor-page</div>} />
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole('heading', { name: '试卷库' }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/pgvector/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '提取新试卷' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByPlaceholderText(/2026 春八年级下/), {
      target: { value: '九年级几何专题空白卷' },
    });
    const fileInput = dialog.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, {
      target: {
        files: [new File([new Uint8Array([137, 80, 78, 71])], 'blank.png', { type: 'image/png' })],
      },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '上传并开始提取 LaTeX' }));

    await waitFor(() => expect(mockApi.createPaper).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // 必须留在 /papers 列表页，不跳转至 /papers/:id
    expect(screen.queryByText('paper-editor-page')).toBeNull();
    const titleLink = await screen.findByRole('link', { name: '九年级几何专题空白卷' });
    const card = titleLink.closest('div.group') as HTMLElement;
    expect(card).not.toBeNull();
    expect(within(card).getByRole('progressbar')).toBeInTheDocument();
    expect(within(card).getByText('查看进度')).toBeInTheDocument();
  });

  it('/papers 列表运行态进度条与 extracting → done 状态迁移完成通知（首屏加载不误弹）', async () => {
    const runningPaper = makePaper({
      id: 'p-run',
      title: '期中函数真题卷',
      status: 'extracting',
      pageCount: 4,
      progressText: '正在提取第 1-2 页',
    });
    const donePaper = makePaper({
      id: 'p-done-initial',
      title: '已就绪历史卷',
      status: 'done',
      pageCount: 2,
      progressText: '提取完成',
    });
    mockApi.listPapers.mockResolvedValueOnce([runningPaper, donePaper]);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter initialEntries={['/papers?tab=papers']}>
        <AppProviders client={client}>
          <Routes>
            <Route path="/papers" element={<PapersPage />} />
            <Route path="/papers/:paperId" element={<div>paper-editor-page</div>} />
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );

    const runningLink = await screen.findByRole('link', { name: '期中函数真题卷' });
    const runningCard = runningLink.closest('div.group') as HTMLElement;
    expect(within(runningCard).getByText('正在提取第 1-2 页')).toBeInTheDocument();
    expect(within(runningCard).getByRole('progressbar')).toBeInTheDocument();
    expect(within(runningCard).getByText('查看进度')).toBeInTheDocument();
    const doneLink = screen.getByRole('link', { name: '已就绪历史卷' });
    const doneCard = doneLink.closest('div.group') as HTMLElement;
    expect(within(doneCard).getByText('校对')).toBeInTheDocument();

    // 首屏加载不应误弹任何完成通知
    expect(screen.queryByText(/提取完成，可立即进入校对/)).toBeNull();

    // 模拟轮询刷新后状态从 extracting 变为 done
    mockApi.listPapers.mockResolvedValueOnce([
      { ...runningPaper, status: 'done', progressText: '提取完成' },
      donePaper,
    ]);
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['papers'] });
    });

    expect(await screen.findByText(/试卷「期中函数真题卷」提取完成/)).toBeInTheDocument();
  });

  it('/papers/:id 提取中：pageCount > 0 展示左原卷 PageViewer + 右 4 阶段进度面板，SSE 上报页数可实时解锁左原卷', async () => {
    const extractingNoPages: PaperDetail = {
      ...makePaper({
        id: 'p-live',
        title: '八年级物理力学卷',
        status: 'extracting',
        pageCount: 0,
        progressText: '正在渲染原卷',
      }),
      questions: [],
    };
    mockApi.getPaper.mockResolvedValue(extractingNoPages);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData<Paper[]>(['papers'], [extractingNoPages]);

    render(
      <MemoryRouter initialEntries={['/papers/p-live']}>
        <AppProviders client={client}>
          <Routes>
            <Route path="/papers" element={<div>papers-list-page</div>} />
            <Route path="/papers/:paperId" element={<PaperEditorPage />} />
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );

    // 初始 pageCount === 0：居中展示 4 阶段进度面板，无 PageViewer
    expect(await screen.findByText('正在提取试卷并生成电子题库')).toBeInTheDocument();
    const stepsList = screen.getByRole('list', { name: '处理阶段' });
    expect(within(stepsList).getByText('渲染原卷页图')).toBeInTheDocument();
    expect(within(stepsList).getByText('AI 识图拆题')).toBeInTheDocument();
    expect(within(stepsList).getByText('整理公式与矢量配图')).toBeInTheDocument();
    expect(within(stepsList).getByText('入库与预览就绪')).toBeInTheDocument();
    expect(document.querySelector('[data-slot="paper-extracting-centered"]')).not.toBeNull();

    // SSE 推送渲染完成并携带 pageCount: 3 -> 立刻切换为左原卷 + 右进度双栏，并同步更新 ['papers'] 缓存
    const es = FakeEventSource.instances.find((inst) => inst.url.includes('/papers/p-live/events'));
    expect(es).toBeDefined();
    act(() => {
      es!.emit('progress', {
        type: 'paper',
        paperId: 'p-live',
        status: 'extracting',
        progressText: '原卷渲染完成（共 3 页），准备 AI 提取',
        pageCount: 3,
      });
    });

    await waitFor(() => {
      expect(document.querySelector('[data-slot="paper-extracting-split"]')).not.toBeNull();
    });
    expect(screen.getByAltText('原卷第 1 页')).toHaveAttribute('src', '/api/papers/p-live/pages/1');
    const panel = document.querySelector('[data-slot="task-progress-panel"]') as HTMLElement;
    expect(panel).not.toBeNull();
    expect(within(panel).getByText(/原卷渲染完成（共 3 页）/)).toBeInTheDocument();
    const cachedList = client.getQueryData<Paper[]>(['papers']);
    expect(cachedList?.[0]?.pageCount).toBe(3);

    // 点击「返回列表，后台继续处理」回到 /papers
    fireEvent.click(screen.getByRole('button', { name: /返回列表，后台继续处理/ }));
    expect(await screen.findByText('papers-list-page')).toBeInTheDocument();
  });

  it('/batches/:id/submissions/:sid 批改中展示左原卷 PageViewer + 右 4 阶段进度面板与返回批次入口', async () => {
    const batchDetail = makeBatchDetail('grading', 3);
    const subDetail: SubmissionDetail = {
      ...batchDetail.submissions[0],
      results: [],
    };
    mockApi.getBatch.mockResolvedValue(batchDetail);
    mockApi.getSubmission.mockResolvedValue(subDetail);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter initialEntries={['/batches/b1/submissions/s1']}>
        <AppProviders client={client}>
          <Routes>
            <Route path="/batches/:batchId" element={<BatchLayout />}>
              <Route index element={<div>batch-detail-page</div>} />
              <Route path="submissions/:submissionId" element={<SubmissionGradePage />} />
            </Route>
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );

    expect(await screen.findByText('AI 正在整卷直批中')).toBeInTheDocument();
    expect(screen.getByAltText('原卷第 1 页')).toHaveAttribute('src', '/api/submissions/s1/pages/1');
    const gradeStepsList = screen.getByRole('list', { name: '处理阶段' });
    expect(within(gradeStepsList).getByText('渲染答卷页图')).toBeInTheDocument();
    expect(within(gradeStepsList).getByText('准备标准答案与定锚')).toBeInTheDocument();
    expect(within(gradeStepsList).getByText('逐题批改与验算')).toBeInTheDocument();
    expect(within(gradeStepsList).getByText('汇总成绩与同步错题')).toBeInTheDocument();
    expect(screen.getByText(/正在批改第 1-3 页 · 正在用 SymPy 核验数学等价性/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /返回批次详情，后台继续批改/ }));
    expect(await screen.findByText('batch-detail-page')).toBeInTheDocument();
  });
});
