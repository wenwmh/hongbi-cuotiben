import { QueryClient } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaperDetail, PaperQuestion } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { ApiError } from '@/lib/api';
import { PageViewer } from '@/components/PageViewer';
import { PaperEditorPage } from './PaperEditorPage';
import { SubmissionGradePage } from '@/features/batches/SubmissionGradePage';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  getPaper: vi.fn(),
  updatePaperQuestion: vi.fn(),
  listPromptTemplates: vi.fn(),
  runPaper: vi.fn(),
  getBatch: vi.fn(),
  getSubmission: vi.fn(),
  patchResult: vi.fn(),
  getLastUndoToken: vi.fn(),
  getBatchStats: vi.fn(),
  listPapers: vi.fn(),
}));

const mockExportApi = vi.hoisted(() => ({
  preflightPaperExport: vi.fn(),
  downloadPaperExport: vi.fn(),
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@hongbi/schema') extends never ? never : typeof import('@/lib/api')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      ...mockApi,
    },
  };
});

vi.mock('@/lib/paperExportApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/paperExportApi')>();
  return {
    ...actual,
    paperExportApi: {
      ...actual.paperExportApi,
      ...mockExportApi,
    },
  };
});

vi.mock('@/lib/sse', () => ({
  usePaperEvents: () => ({ connection: 'connected' as const }),
  useBatchEvents: () => ({ connection: 'connected' as const }),
}));

function makeQuestion(overrides: Partial<PaperQuestion> = {}): PaperQuestion {
  return {
    id: 'pq-1',
    paperId: 'p-1',
    ownerId: 'u-1',
    questionId: 'pool-1',
    orderIndex: 0,
    no: '1',
    kind: 'written',
    maxScore: 10,
    stemLatex: '解方程 $x^2 - 4 = 0$。',
    optionsJson: [],
    structuredOptions: [],
    optionLayout: 'auto',
    parts: [],
    answerLatex: '$x = \\pm 2$',
    analysisLatex: '移项开平方。',
    answerSource: 'ai_generated',
    figureKind: 'none',
    diagramSpec: null,
    figureSvg: null,
    figureTikz: null,
    figureCaption: null,
    figureImageKey: null,
    figureMode: 'auto',
    knowledgePoints: ['一元二次方程'],
    rubric: [],
    normalizedText: '解方程 x^2 - 4 = 0',
    embedding: null,
    embeddingSpace: '',
    createdAt: '2026-04-01T00:00:00.000Z',
    updatedAt: '2026-04-01T01:00:00.000Z',
    ...overrides,
  };
}

function makePaper(overrides: Partial<PaperDetail> = {}): PaperDetail {
  return {
    id: 'p-1',
    ownerId: 'u-1',
    title: '期中测试卷',
    subject: '数学',
    sourceKind: 'library',
    status: 'done',
    pageCount: 2,
    progressText: '',
    error: null,
    sourceFiles: [{ key: 'papers/p-1/source-0.pdf', name: 'paper.pdf', mime: 'application/pdf', bytes: 102400 }],
    answerFiles: [],
    promptTemplateId: null,
    fullLatex: '\\section{期中测试卷}',
    createdAt: '2026-04-01T00:00:00.000Z',
    updatedAt: '2026-04-01T01:00:00.000Z',
    questions: [
      makeQuestion({ id: 'pq-1', no: '1', orderIndex: 0 }),
      makeQuestion({
        id: 'pq-2',
        no: '2',
        orderIndex: 1,
        stemLatex: '求函数 $y=x^2$ 的最小值。',
        answerLatex: '$0$',
        answerSource: 'official',
        updatedAt: '2026-04-01T01:05:00.000Z',
      }),
    ],
    ...overrides,
  };
}

function renderPaperEditor(initialPath = '/papers/p-1') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <AppProviders client={client}>
        <Routes>
          <Route path="/papers/:paperId" element={<PaperEditorPage />} />
          <Route path="/papers" element={<div>试卷列表页</div>} />
          <Route path="/batches" element={<div>批改列表页</div>} />
        </Routes>
      </AppProviders>
    </MemoryRouter>,
  );
}

describe('Group A: 试卷校对与核分台稳定性修复 (#115, #116, #117, #126)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockApi.me.mockResolvedValue({
      id: 'u-1',
      username: 'teacher1',
      role: 'teacher',
      prefs: { locale: 'zh-CN' },
    });
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.getBatchStats.mockResolvedValue([]);
    mockApi.getLastUndoToken.mockReturnValue(null);
    mockExportApi.preflightPaperExport.mockResolvedValue({
      paperId: 'p-1',
      totalQuestions: 2,
      missingCount: 0,
      issues: [],
      recommendedTexFormat: 'tex',
      recommendedMdFormat: 'md',
    });
    mockExportApi.downloadPaperExport.mockResolvedValue(undefined);
  });

  it('#115 PaperEditorPage：未保存草稿拦截切题、返回列表、导出，支持保存并继续 / 放弃修改 / 留在当前题', async () => {
    const paper = makePaper();
    mockApi.getPaper.mockResolvedValue(paper);
    mockApi.updatePaperQuestion.mockImplementation(async (qid: string, patch: Partial<PaperQuestion>) => {
      const target = paper.questions.find((q) => q.id === qid)!;
      return { ...target, ...patch, updatedAt: '2026-04-01T02:00:00.000Z' };
    });

    renderPaperEditor();
    const stemInput = (await screen.findByLabelText(/题干 LaTeX 源码/)) as HTMLTextAreaElement;
    fireEvent.change(stemInput, { target: { value: '解方程 $x^2 - 9 = 0$。' } });

    // 1. 切题触发保护弹窗 -> 留在当前题保留草稿
    fireEvent.click(screen.getByRole('button', { name: /第 2 题/ }));
    const switchDialog = await screen.findByRole('dialog');
    expect(within(switchDialog).getByText('当前题目有未保存的修改')).toBeInTheDocument();
    fireEvent.click(within(switchDialog).getByRole('button', { name: '留在当前题' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((screen.getByLabelText(/题干 LaTeX 源码/) as HTMLTextAreaElement).value).toBe('解方程 $x^2 - 9 = 0$。');

    // 2. 点击返回试卷触发保护弹窗 -> 留在当前题
    fireEvent.click(screen.getByRole('link', { name: '返回试卷' }));
    const leaveDialog = await screen.findByRole('dialog');
    expect(within(leaveDialog).getByText('当前题目有未保存的修改')).toBeInTheDocument();
    fireEvent.click(within(leaveDialog).getByRole('button', { name: '留在当前题' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // 3. 切题选择「保存并继续」：先调用保存，再切到第 2 题
    fireEvent.click(screen.getByRole('button', { name: /第 2 题/ }));
    const saveAndContinueDialog = await screen.findByRole('dialog');
    fireEvent.click(within(saveAndContinueDialog).getByRole('button', { name: /保存并继续/ }));
    await waitFor(() => {
      expect(mockApi.updatePaperQuestion).toHaveBeenCalledWith(
        'pq-1',
        expect.objectContaining({
          stemLatex: '解方程 $x^2 - 9 = 0$。',
          expectedUpdatedAt: '2026-04-01T01:00:00.000Z',
        }),
      );
    });
    expect(await screen.findByDisplayValue(/求函数/)).toBeInTheDocument();

    // 4. 在第 2 题做未保存改动后触发导出（从整卷 LaTeX 弹窗触发导出）-> 拦截导出并弹出确认框
    const stem2 = (await screen.findByLabelText(/题干 LaTeX 源码/)) as HTMLTextAreaElement;
    fireEvent.change(stem2, { target: { value: '求函数 $y=x^2+1$ 的最小值。' } });
    fireEvent.click(screen.getByRole('button', { name: /整卷 LaTeX/ }));
    const fullLatexDialog = await screen.findByRole('dialog');
    fireEvent.click(within(fullLatexDialog).getByRole('button', { name: /导出 LaTeX/ }));
    const exportGuardDialog = await screen.findByRole('dialog');
    expect(within(exportGuardDialog).getByText(/直接导出将使用服务器旧版本/)).toBeInTheDocument();
    expect(mockExportApi.preflightPaperExport).not.toHaveBeenCalled();

    // 点击「放弃修改」后继续导出
    fireEvent.click(within(exportGuardDialog).getByRole('button', { name: '放弃修改' }));
    await waitFor(() => expect(mockExportApi.preflightPaperExport).toHaveBeenCalledWith('p-1', expect.anything()));
  });

  it('#116 PaperEditorPage：仅提交脏字段与 expectedUpdatedAt，遇到 412 冲突不清空本地草稿并支持加载远端或覆盖提交', async () => {
    const paper = makePaper();
    mockApi.getPaper.mockResolvedValue(paper);

    const remoteQ = makeQuestion({
      id: 'pq-1',
      stemLatex: '解方程 $x^2 - 16 = 0$（远端修订）。',
      answerLatex: '$x = \\pm 4$',
      updatedAt: '2026-04-01T03:00:00.000Z',
    });

    mockApi.updatePaperQuestion.mockRejectedValueOnce(
      new ApiError(412, '试卷题目已发生变化，请刷新后重试', false, {
        question: remoteQ,
      }),
    );

    renderPaperEditor();
    const stemInput = (await screen.findByLabelText(/题干 LaTeX 源码/)) as HTMLTextAreaElement;
    fireEvent.change(stemInput, { target: { value: '解方程 $x^2 - 25 = 0$（本地草稿）。' } });

    fireEvent.click(screen.getByRole('button', { name: '保存本题' }));

    // 首次提交只包含脏字段 stemLatex + expectedUpdatedAt（绝不携带未修改的 answerLatex / no / rubric）
    await waitFor(() => {
      expect(mockApi.updatePaperQuestion).toHaveBeenCalledTimes(1);
    });
    const firstPayload = mockApi.updatePaperQuestion.mock.calls[0][1];
    expect(firstPayload).toEqual({
      stemLatex: '解方程 $x^2 - 25 = 0$（本地草稿）。',
      expectedUpdatedAt: '2026-04-01T01:00:00.000Z',
    });

    // 弹出并发冲突对话框，且本地输入框草稿完好保留
    const conflictDialog = await screen.findByRole('dialog');
    expect(within(conflictDialog).getByText('检测到并发编辑冲突')).toBeInTheDocument();
    expect(within(conflictDialog).getByText(/远端修订/)).toBeInTheDocument();
    expect(within(conflictDialog).getByText(/x\^2 - 25 = 0/)).toBeInTheDocument();
    expect(stemInput.value).toBe('解方程 $x^2 - 25 = 0$（本地草稿）。');

    // 选择「以本地草稿覆盖提交」：自动携带最新远端 expectedUpdatedAt 重试
    mockApi.updatePaperQuestion.mockResolvedValueOnce({
      ...remoteQ,
      stemLatex: '解方程 $x^2 - 25 = 0$（本地草稿）。',
      updatedAt: '2026-04-01T03:05:00.000Z',
    });
    fireEvent.click(within(conflictDialog).getByRole('button', { name: /以本地草稿覆盖提交/ }));
    await waitFor(() => {
      expect(mockApi.updatePaperQuestion).toHaveBeenCalledTimes(2);
    });
    expect(mockApi.updatePaperQuestion.mock.calls[1][1]).toEqual(
      expect.objectContaining({
        stemLatex: '解方程 $x^2 - 25 = 0$（本地草稿）。',
        expectedUpdatedAt: '2026-04-01T03:00:00.000Z',
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('#117 PaperEditorPage：普通保存不静默把 ai_generated 改成 teacher，独立「确认参考答案」按钮显式确认', async () => {
    let paper = makePaper();
    mockApi.getPaper.mockImplementation(async () => structuredClone(paper));
    mockApi.updatePaperQuestion.mockImplementation(async (qid: string, patch: Partial<PaperQuestion>) => {
      const target = paper.questions.find((q) => q.id === qid)!;
      const updated = { ...target, ...patch, updatedAt: '2026-04-01T02:00:00.000Z' };
      paper = {
        ...paper,
        questions: paper.questions.map((q) => (q.id === qid ? updated : q)),
      };
      return updated;
    });

    renderPaperEditor();
    expect(await screen.findByText('AI 拟答 · 待确认')).toBeInTheDocument();

    // 修改题干并点击普通「保存本题」
    fireEvent.change(screen.getByLabelText(/题干 LaTeX 源码/), {
      target: { value: '解方程 $x^2 - 4 = 0$（补充：在实数范围内）。' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存本题' }));

    await waitFor(() => expect(mockApi.updatePaperQuestion).toHaveBeenCalledTimes(1));
    // 普通保存不包含 answerSource
    expect(mockApi.updatePaperQuestion.mock.calls[0][1]).not.toHaveProperty('answerSource');
    // 展示提醒核对参考答案的提示条
    expect(await screen.findByText(/请核对参考答案与解析/)).toBeInTheDocument();

    // 点击独立「确认参考答案」按钮，展示预览弹窗并确认后才提交 answerSource: 'teacher'
    fireEvent.click(screen.getByRole('button', { name: /确认参考答案/ }));
    const confirmDialog = await screen.findByRole('dialog');
    expect(within(confirmDialog).getByText(/确认第 1 题参考答案/)).toBeInTheDocument();
    fireEvent.click(within(confirmDialog).getByRole('button', { name: /确认设为教师审定答案/ }));

    await waitFor(() => expect(mockApi.updatePaperQuestion).toHaveBeenCalledTimes(2));
    expect(mockApi.updatePaperQuestion.mock.calls[1][1]).toEqual(
      expect.objectContaining({
        answerSource: 'teacher',
        expectedUpdatedAt: '2026-04-01T02:00:00.000Z',
      }),
    );
  });

  it('#126 PaperEditorPage & PageViewer：纯题库组卷无原卷隐藏黑面板且窄屏不虚报 1 页；有源文件但 0 页显示渲染失败指引', async () => {
    // 1. 纯题库组卷（done + pageCount=0 + sourceFiles=[]）
    mockApi.getPaper.mockResolvedValueOnce(
      makePaper({
        id: 'p-assembled',
        title: '题库自组期中卷',
        status: 'done',
        pageCount: 0,
        sourceFiles: [],
      }),
    );
    const firstRender = renderPaperEditor('/papers/p-assembled');
    expect(await screen.findByText('题库自组期中卷')).toBeInTheDocument();
    expect(document.querySelector('[data-slot="paper-narrow-switcher"]')).toBeNull();
    expect(document.querySelector('#paper-viewer')).toBeNull();
    expect(screen.queryByText(/原卷对照（1 页）/)).toBeNull();
    expect(screen.queryByRole('button', { name: /收起原卷|展开原卷/ })).toBeNull();
    firstRender.unmount();

    // 2. 有源文件但渲染后 pageCount=0（渲染失败态）
    mockApi.getPaper.mockResolvedValueOnce(
      makePaper({
        id: 'p-render-fail',
        title: '损坏 PDF 试卷',
        status: 'done',
        pageCount: 0,
        sourceFiles: [{ key: 'papers/p-render-fail/source-0.pdf', name: 'broken.pdf', mime: 'application/pdf', bytes: 1234 }],
      }),
    );
    const secondRender = renderPaperEditor('/papers/p-render-fail');
    expect(await screen.findByText('损坏 PDF 试卷')).toBeInTheDocument();
    expect(screen.queryByText(/原卷对照（1 页）/)).toBeNull();
    expect(screen.getByText('原卷对照（渲染失败）')).toBeInTheDocument();
    expect(screen.getByText('原卷页面渲染失败')).toBeInTheDocument();
    secondRender.unmount();

    // 3. PageViewer 本身 totalPages=0 时展示 0 / 0 且不虚报 1
    const pvClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <AppProviders client={pvClient}>
        <PageViewer
          documentKey="pv-empty"
          imageUrl={null}
          page={1}
          totalPages={0}
          onPageChange={vi.fn()}
          emptyState="waiting"
        />
      </AppProviders>,
    );
    expect(screen.getByText('0 / 0')).toBeInTheDocument();
    expect(screen.getByText(/等待后台渲染完成/)).toBeInTheDocument();
  });

  it('#115 SubmissionGradePage：未保存草稿保护返回批次链接、切换筛选标签与浏览器离页', async () => {
    const sub = {
      id: 'sub-1',
      label: '张三',
      batchId: 'b-1',
      status: 'done',
      pageCount: 1,
      sourceFiles: [],
      totalScore: 6,
      maxScore: 10,
      needsReviewCount: 1,
      results: [
        {
          id: 'res-1',
          submissionId: 'sub-1',
          questionNo: '1',
          orderIndex: 0,
          page: 1,
          pages: [1],
          anchorY: 200,
          score: 6,
          maxScore: 10,
          status: 'needs_review',
          verdict: 'partial',
          comment: '缺少步骤二',
          studentSteps: [],
          teacherOverridden: false,
          updatedAt: '2026-04-01T00:00:00.000Z',
          paperQuestion: null,
        },
      ],
    };
    mockApi.getBatch.mockResolvedValue({
      id: 'b-1',
      title: '测试批次',
      ownerId: 'u-1',
      referenceText: '',
      referenceFiles: [],
      instructions: '',
      submissions: [{ ...sub, results: undefined }],
    });
    mockApi.getSubmission.mockResolvedValue(sub);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter initialEntries={['/batches/b-1/submissions/sub-1?filter=all']}>
        <AppProviders client={client}>
          <Routes>
            <Route path="/batches/:batchId" element={<div>批次详情页</div>} />
            <Route path="/batches/:batchId/submissions/:submissionId" element={<SubmissionGradePage />} />
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );

    const scoreInput = await screen.findByLabelText('第 1 题得分');
    fireEvent.change(scoreInput, { target: { value: '8' } });

    // 1. 触发 beforeunload 时阻止直接离页
    const unloadEvent = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unloadEvent);
    expect(unloadEvent.defaultPrevented).toBe(true);

    // 2. 点击筛选 tab（如「存疑」）弹出未保存确认框，取消则停留在原筛选
    fireEvent.click(screen.getByRole('button', { name: /存疑（1）/ }));
    const filterDialog = await screen.findByRole('alertdialog');
    expect(within(filterDialog).getByText(/切换筛选标签可能会隐藏当前正在编辑的题目/)).toBeInTheDocument();
    fireEvent.click(within(filterDialog).getByRole('button', { name: '留在此处' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    // 3. 点击顶栏「返回批次」链接也被未保存保护拦截
    fireEvent.click(screen.getByRole('link', { name: '返回批次' }));
    const leaveDialog = await screen.findByRole('alertdialog');
    expect(within(leaveDialog).getByText('当前有未保存的改分或评语')).toBeInTheDocument();
    fireEvent.click(within(leaveDialog).getByRole('button', { name: '放弃改动并跳转' }));
    expect(await screen.findByText('批次详情页')).toBeInTheDocument();
  });
});
