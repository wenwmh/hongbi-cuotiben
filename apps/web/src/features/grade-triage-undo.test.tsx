import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RouterProvider } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import type { BatchDetail, QuestionResult, SubmissionDetail, User } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  getBatch: vi.fn(),
  getBatchStats: vi.fn(),
  getSubmission: vi.fn(),
  listPromptTemplates: vi.fn(),
  patchResult: vi.fn(),
  resolveRecheck: vi.fn(),
  getLastUndoToken: vi.fn(),
  undoResult: vi.fn(),
  submissionPageUrl: (id: string, page: number) => `/api/submissions/${id}/pages/${page}`,
  paperPageUrl: (id: string, page: number) => `/api/papers/${id}/pages/${page}`,
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { ...actual.api, ...mockApi },
  };
});

const sampleTeacher: User = {
  id: 'u-teacher',
  username: 'teacher_zhao',
  role: 'teacher',
  prefs: {
    locale: 'zh-CN',
    embeddingMode: 'auto',
    defaultHighRes: false,
    defaultSolveBeforeGrade: false,
    defaultRecheckMode: 'off',
  },
  disabled: false,
  createdAt: '2026-04-05T00:00:00.000Z',
};

function makeResult(overrides: Partial<SubmissionDetail['results'][number]>): SubmissionDetail['results'][number] {
  return {
    id: 'r-base',
    submissionId: 's1',
    paperQuestionId: null,
    orderIndex: 0,
    questionNo: '1',
    page: 1,
    pages: [1],
    anchorY: 160,
    verdict: 'correct',
    score: 5,
    maxScore: 5,
    status: 'ok',
    studentAnswerLatex: 'A',
    studentSteps: [],
    stepScores: [],
    stepScoresOverridden: false,
    errorTag: null,
    comment: '作答准确',
    wrongExcerptLatex: null,
    teacherOverridden: false,
    aiMeta: null,
    recheck: null,
    updatedAt: '2026-04-05T00:00:00.000Z',
    paperQuestion: null,
    ...overrides,
  };
}

const sampleBatch: BatchDetail = {
  id: 'b1',
  ownerId: 'u-teacher',
  title: '九年级函数小测',
  classId: null,
  paperId: null,
  providerId: null,
  promptTemplateId: null,
  highRes: false,
  solveBeforeGrade: false,
  recheckMode: 'smart',
  draftStandard: null,
  referenceText: '',
  referenceFiles: [],
  instructions: '',
  published: false,
  showAnswers: false,
  aiSummary: null,
  createdAt: '2026-04-05T00:00:00.000Z',
  paper: null,
  submissions: [
    {
      id: 's1',
      batchId: 'b1',
      studentId: null,
      label: '李华',
      sourceFiles: [{ key: 'k1', mime: 'application/pdf', name: 'lihua.pdf', bytes: 2048 }],
      status: 'done',
      pageCount: 3,
      totalScore: 15,
      maxScore: 30,
      needsReviewCount: 1,
      exportKey: null,
      exportDetailedKey: null,
      answerSheetWarning: null,
      progressText: '批改完成',
      error: null,
      createdAt: '2026-04-05T00:00:00.000Z',
      updatedAt: '2026-04-05T00:00:00.000Z',
    },
    {
      id: 's2',
      batchId: 'b1',
      studentId: null,
      label: '王明',
      sourceFiles: [{ key: 'k2', mime: 'application/pdf', name: 'wangming.pdf', bytes: 2048 }],
      status: 'done',
      pageCount: 2,
      totalScore: 10,
      maxScore: 10,
      needsReviewCount: 0,
      exportKey: null,
      exportDetailedKey: null,
      answerSheetWarning: null,
      progressText: '批改完成',
      error: null,
      createdAt: '2026-04-05T00:00:00.000Z',
      updatedAt: '2026-04-05T00:00:00.000Z',
    },
  ],
};

function buildSubmissionS1(): SubmissionDetail {
  return {
    ...sampleBatch.submissions[0],
    results: [
      makeResult({
        id: 'r1',
        orderIndex: 0,
        questionNo: '1',
        page: 1,
        pages: [1],
        verdict: 'correct',
        score: 5,
        maxScore: 5,
        status: 'ok',
        comment: '第1题正确',
      }),
      makeResult({
        id: 'r2',
        orderIndex: 1,
        questionNo: '2',
        page: 1,
        pages: [1],
        verdict: 'review',
        score: 3,
        maxScore: 5,
        status: 'needs_review',
        comment: '字迹较浅，需人工核定',
      }),
      makeResult({
        id: 'r3',
        orderIndex: 2,
        questionNo: '3',
        page: 2,
        pages: [2],
        verdict: 'wrong',
        score: 0,
        maxScore: 5,
        status: 'ok',
        comment: '符号看错',
      }),
      makeResult({
        id: 'r4',
        orderIndex: 3,
        questionNo: '4',
        page: 2,
        pages: [2],
        verdict: 'partial',
        score: 4,
        maxScore: 10,
        status: 'ok',
        comment: '主审给 4 分',
        recheck: {
          status: 'pending',
          model: 'claude-sonnet-4-6',
          agreed: false,
          verdict: 'partial',
          score: 6,
          maxScore: 10,
          stepScores: [],
          errorTag: null,
          issues: ['第二步等价变形应给步骤分'],
          comment: '建议调整为 6 分',
          aiMeta: null,
          checkedAt: '2026-04-05T00:01:00.000Z',
          resolvedAt: null,
        },
      }),
      makeResult({
        id: 'r5',
        orderIndex: 4,
        questionNo: '5',
        page: 3,
        pages: [3],
        verdict: 'correct',
        score: 3,
        maxScore: 5,
        status: 'ok',
        comment: '第5题已定分',
      }),
    ],
  };
}

function buildSubmissionS2(): SubmissionDetail {
  return {
    ...sampleBatch.submissions[1],
    results: [
      makeResult({
        id: 'r2-1',
        submissionId: 's2',
        orderIndex: 0,
        questionNo: '1',
        page: 1,
        pages: [1],
        verdict: 'correct',
        score: 10,
        maxScore: 10,
        status: 'ok',
        comment: '王明第1题满分',
      }),
    ],
  };
}

function renderGradePage(path = '/batches/b1/submissions/s1') {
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

describe('PR-D：双栏批改台紧凑已核题模式与 Ctrl/⌘+Z 安全撤销', () => {
  let currentS1: SubmissionDetail;
  let currentS2: SubmissionDetail;

  beforeEach(() => {
    vi.clearAllMocks();
    currentS1 = buildSubmissionS1();
    currentS2 = buildSubmissionS2();
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.getBatch.mockResolvedValue(sampleBatch);
    mockApi.getBatchStats.mockResolvedValue([]);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.getSubmission.mockImplementation(async (id: string) =>
      id === 's2' ? structuredClone(currentS2) : structuredClone(currentS1),
    );
    mockApi.getLastUndoToken.mockReturnValue(null);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('开启「紧凑已核题」后自动折叠非选中已定分无异议题，保留选中/存疑/复核分歧展开，支持点击与 Alt+↓ 展开及关闭恢复', async () => {
    renderGradePage();

    fireEvent.click(await screen.findByRole('button', { name: '整卷列表' }));
    // 整卷列表默认关闭紧凑模式，全部 5 题完整展开（初始选中第一道存疑题 r2）
    expect(await screen.findByText('第 1 题')).toBeInTheDocument();
    const toggleBtn = screen.getByRole('button', { name: '紧凑已核题' });
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'false');
    expect(document.querySelectorAll('[data-compact-row="true"]').length).toBe(0);
    expect(screen.getByLabelText('第 1 题得分')).toBeInTheDocument();
    expect(screen.getByLabelText('第 3 题得分')).toBeInTheDocument();

    // 开启「紧凑已核题」
    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'true');

    // r1（已定分正确）、r3（已定分错误）、r5（已定分）折叠为单行摘要条
    const compactR1 = document.querySelector('[data-compact-row="true"][data-result-id="r1"]') as HTMLElement;
    const compactR3 = document.querySelector('[data-compact-row="true"][data-result-id="r3"]') as HTMLElement;
    const compactR5 = document.querySelector('[data-compact-row="true"][data-result-id="r5"]') as HTMLElement;
    expect(compactR1).toBeTruthy();
    expect(compactR3).toBeTruthy();
    expect(compactR5).toBeTruthy();
    expect(within(compactR1).getByText('第 1 题')).toBeInTheDocument();
    expect(within(compactR1).getByText('P1')).toBeInTheDocument();
    expect(within(compactR1).getByText(/✓\s*正确/)).toBeInTheDocument();
    expect(within(compactR1).getByText('5 / 5')).toBeInTheDocument();
    expect(within(compactR1).getByText('展开')).toBeInTheDocument();
    expect(within(compactR3).getByText(/×\s*错误/)).toBeInTheDocument();
    expect(within(compactR3).getByText('0 / 5')).toBeInTheDocument();
    expect(screen.queryByLabelText('第 1 题得分')).toBeNull();
    expect(screen.queryByLabelText('第 3 题得分')).toBeNull();

    // r2（当前选中 + needs_review 存疑）与 r4（独立挑刺复核待裁定分歧）始终保持展开
    expect(document.querySelector('[data-result-card="expanded"][data-result-id="r2"]')).toBeTruthy();
    expect(document.querySelector('[data-result-card="expanded"][data-result-id="r4"]')).toBeTruthy();
    expect(screen.getByText('自动复核存在分歧')).toBeInTheDocument();

    // 点击紧凑行 r3：立即选中并展开完整题卡，同步切到第 2 页；r2 因仍是 needs_review 依然保持展开
    fireEvent.click(compactR3);
    expect(await screen.findByLabelText('第 3 题得分')).toBeInTheDocument();
    expect(document.querySelector('[data-compact-row="true"][data-result-id="r3"]')).toBeNull();
    expect(document.querySelector('[data-result-card="expanded"][data-result-id="r2"]')).toBeTruthy();
    expect(await screen.findByAltText('原卷第 2 页')).toBeInTheDocument();

    // 按 Alt+↓ 切到 r4（展开），再按 Alt+↓ 切到 r5（原折叠行立即自动展开，且 r3 回到单行紧凑态，切到第 3 页）
    fireEvent.keyDown(window, { key: 'ArrowDown', altKey: true });
    fireEvent.keyDown(window, { key: 'ArrowDown', altKey: true });
    expect(await screen.findByLabelText('第 5 题得分')).toBeInTheDocument();
    expect(document.querySelector('[data-compact-row="true"][data-result-id="r5"]')).toBeNull();
    expect(document.querySelector('[data-compact-row="true"][data-result-id="r3"]')).toBeTruthy();
    expect(await screen.findByAltText('原卷第 3 页')).toBeInTheDocument();

    // 关闭「紧凑已核题」：全部题卡恢复完整展开
    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'false');
    expect(document.querySelectorAll('[data-compact-row="true"]').length).toBe(0);
    expect(screen.getByLabelText('第 1 题得分')).toBeInTheDocument();
    expect(screen.getByLabelText('第 3 题得分')).toBeInTheDocument();
    expect(screen.getByLabelText('第 5 题得分')).toBeInTheDocument();
  });

  it('非输入态按 C 或点击 0 分后按 Ctrl+Z / Meta+Z 撤销恢复并消费记录，连按两次绝不重复提交', async () => {
    renderGradePage();
    expect(await screen.findByLabelText('第 2 题得分')).toHaveValue('3');

    // 1. 按快捷键 C 将当前选中的第 2 题判满分
    const originalR2 = structuredClone(currentS1.results[1]);
    const patchedR2: QuestionResult = {
      ...originalR2,
      verdict: 'correct',
      score: 5,
      status: 'ok',
      teacherOverridden: true,
      updatedAt: '2026-04-05T00:02:00.000Z',
    };
    mockApi.patchResult.mockImplementationOnce(async () => {
      currentS1.results[1] = { ...patchedR2, paperQuestion: null };
      currentS1.needsReviewCount = 0;
      currentS1.totalScore = 17;
      return patchedR2;
    });
    mockApi.getLastUndoToken.mockReturnValueOnce('undo-tok-c');

    fireEvent.keyDown(window, { key: 'c' });
    await waitFor(() => {
      expect(mockApi.patchResult).toHaveBeenCalledWith('r2', { verdict: 'correct', score: 5 });
    });
    await waitFor(() => {
      expect(screen.getByLabelText('第 2 题得分')).toHaveValue('5');
    });

    // 连按两次 Ctrl+Z（故意延迟第一次 undoResult 以验证同步 ref 锁）
    let resolveUndo!: (row: QuestionResult) => void;
    mockApi.undoResult.mockImplementationOnce(
      () =>
        new Promise<QuestionResult>((resolve) => {
          resolveUndo = resolve;
        }),
    );

    const firstUndoEvent = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, cancelable: true });
    window.dispatchEvent(firstUndoEvent);
    expect(firstUndoEvent.defaultPrevented).toBe(true);

    // 同步紧接着第二次按 Ctrl+Z：不得重复提交，也不拦截默认行为
    const secondUndoEvent = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, cancelable: true });
    window.dispatchEvent(secondUndoEvent);
    expect(secondUndoEvent.defaultPrevented).toBe(false);

    await waitFor(() => {
      expect(mockApi.undoResult).toHaveBeenCalledTimes(1);
      expect(mockApi.undoResult).toHaveBeenCalledWith('r2', 'undo-tok-c');
    });

    // 服务端返回恢复结果
    currentS1.results[1] = structuredClone(originalR2);
    currentS1.needsReviewCount = 1;
    currentS1.totalScore = 15;
    resolveUndo(originalR2);

    await waitFor(() => {
      expect(screen.getByLabelText('第 2 题得分')).toHaveValue('3');
    });
    expect(await screen.findByText('已撤销第 2 题改判')).toBeInTheDocument();

    // 撤销已消费后再按 Ctrl+Z：直接放行且不再调用接口
    const afterConsumedEvent = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, cancelable: true });
    window.dispatchEvent(afterConsumedEvent);
    expect(afterConsumedEvent.defaultPrevented).toBe(false);
    expect(mockApi.undoResult).toHaveBeenCalledTimes(1);

    // 2. 点击按钮「0分」改判第 1 题，再用 Meta+Z 撤销
    const originalR1 = structuredClone(currentS1.results[0]);
    const patchedR1: QuestionResult = {
      ...originalR1,
      verdict: 'wrong',
      score: 0,
      teacherOverridden: true,
      updatedAt: '2026-04-05T00:03:00.000Z',
    };
    mockApi.patchResult.mockImplementationOnce(async () => {
      currentS1.results[0] = { ...patchedR1, paperQuestion: null };
      return patchedR1;
    });
    mockApi.getLastUndoToken.mockReturnValueOnce('undo-tok-meta');
    mockApi.undoResult.mockImplementationOnce(async () => {
      currentS1.results[0] = structuredClone(originalR1);
      return originalR1;
    });

    fireEvent.click(screen.getByRole('button', { name: /切换到第 1 题/ }));
    const cardR1 = document.querySelector('[data-result-card="expanded"][data-result-id="r1"]') as HTMLElement;
    fireEvent.click(within(cardR1).getByRole('button', { name: '0分' }));
    await waitFor(() => {
      expect(screen.getByLabelText('第 1 题得分')).toHaveValue('0');
    });

    // 确保焦点不在输入框（点击按钮后焦点在 button 上）
    const metaUndoEvent = new KeyboardEvent('keydown', { key: 'z', metaKey: true, cancelable: true });
    window.dispatchEvent(metaUndoEvent);
    expect(metaUndoEvent.defaultPrevented).toBe(true);

    await waitFor(() => {
      expect(mockApi.undoResult).toHaveBeenCalledTimes(2);
      expect(mockApi.undoResult).toHaveBeenLastCalledWith('r1', 'undo-tok-meta');
    });
    await waitFor(() => {
      expect(screen.getByLabelText('第 1 题得分')).toHaveValue('5');
    });
  });

  it('原生撤销保护回归：焦点在得分输入框/评语框、弹窗/快捷键帮助打开或按 Ctrl+Shift+Z 时绝不拦截且不调用 undoResult', async () => {
    renderGradePage();
    expect(await screen.findByLabelText('第 2 题得分')).toHaveValue('3');

    // 先产生一条有效可撤销改判记录
    const originalR2 = structuredClone(currentS1.results[1]);
    const patchedR2: QuestionResult = {
      ...originalR2,
      verdict: 'correct',
      score: 5,
      status: 'ok',
      teacherOverridden: true,
      updatedAt: '2026-04-05T00:04:00.000Z',
    };
    mockApi.patchResult.mockImplementationOnce(async () => {
      currentS1.results[1] = { ...patchedR2, paperQuestion: null };
      return patchedR2;
    });
    mockApi.getLastUndoToken.mockReturnValueOnce('undo-tok-guard');

    fireEvent.keyDown(window, { key: 'c' });
    await waitFor(() => {
      expect(screen.getByLabelText('第 2 题得分')).toHaveValue('5');
    });

    // 1. 焦点在得分 <input>：Ctrl+Z 与 Meta+Z 均必须放行原生撤销
    const scoreInput = screen.getByLabelText('第 2 题得分') as HTMLInputElement;
    scoreInput.focus();
    const scoreCtrlZ = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });
    scoreInput.dispatchEvent(scoreCtrlZ);
    expect(scoreCtrlZ.defaultPrevented).toBe(false);

    const scoreMetaZ = new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true, cancelable: true });
    scoreInput.dispatchEvent(scoreMetaZ);
    expect(scoreMetaZ.defaultPrevented).toBe(false);

    // 即使事件直接派发在 window 上，document.activeElement 仍为 <input>，必须放行
    const winWhileInputFocused = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, cancelable: true });
    window.dispatchEvent(winWhileInputFocused);
    expect(winWhileInputFocused.defaultPrevented).toBe(false);

    // 2. 焦点在评语 <textarea>：Ctrl+Z 与 Meta+Z 均必须放行原生撤销
    const cardR2 = document.querySelector('[data-result-card="expanded"][data-result-id="r2"]') as HTMLElement;
    fireEvent.click(within(cardR2).getByRole('button', { name: '编辑评语' }));
    const commentTextarea = within(cardR2).getByPlaceholderText(/批改评语/) as HTMLTextAreaElement;
    commentTextarea.focus();
    const commentCtrlZ = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });
    commentTextarea.dispatchEvent(commentCtrlZ);
    expect(commentCtrlZ.defaultPrevented).toBe(false);

    const commentMetaZ = new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true, cancelable: true });
    commentTextarea.dispatchEvent(commentMetaZ);
    expect(commentMetaZ.defaultPrevented).toBe(false);

    // 失焦回到非输入态
    commentTextarea.blur();

    // 3. Ctrl+Shift+Z / Meta+Shift+Z（重做）绝不触发撤销
    const redoCtrl = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, cancelable: true });
    window.dispatchEvent(redoCtrl);
    expect(redoCtrl.defaultPrevented).toBe(false);

    const redoMeta = new KeyboardEvent('keydown', { key: 'z', metaKey: true, shiftKey: true, cancelable: true });
    window.dispatchEvent(redoMeta);
    expect(redoMeta.defaultPrevented).toBe(false);

    // 4. 打开快捷键帮助弹窗（ShortcutsHelpDialog）：展示 Ctrl/⌘+Z 说明，且按 Ctrl+Z 绝不触发改判撤销
    fireEvent.click(screen.getAllByRole('button', { name: '快捷键速查' })[0]);
    expect(await screen.findByText('工作台快捷键速查')).toBeInTheDocument();
    expect(screen.getByText('Ctrl / ⌘ + Z')).toBeInTheDocument();
    expect(screen.getByText(/撤销最近一次改判（输入框内保留原生撤销）/)).toBeInTheDocument();

    const dialogCtrlZ = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, cancelable: true });
    window.dispatchEvent(dialogCtrlZ);
    expect(dialogCtrlZ.defaultPrevented).toBe(false);

    // 关闭快捷键帮助后打开「补漏题」弹窗：按 Meta+Z 同样绝不触发改判撤销
    fireEvent.click(screen.getByRole('button', { name: '知道了' }));
    await waitFor(() => {
      expect(screen.queryByText('工作台快捷键速查')).toBeNull();
    });

    fireEvent.click(screen.getByRole('button', { name: '补漏题' }));
    expect(await screen.findByText('原地补录漏题')).toBeInTheDocument();
    const modalMetaZ = new KeyboardEvent('keydown', { key: 'z', metaKey: true, cancelable: true });
    window.dispatchEvent(modalMetaZ);
    expect(modalMetaZ.defaultPrevented).toBe(false);

    expect(mockApi.undoResult).not.toHaveBeenCalled();

    // 关闭补漏题弹窗后，原撤销记录依然完好，此时非输入态按 Ctrl+Z 可正常撤销
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => {
      expect(screen.queryByText('原地补录漏题')).toBeNull();
    });
    mockApi.undoResult.mockResolvedValueOnce(originalR2);
    const validUndo = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, cancelable: true });
    window.dispatchEvent(validUndo);
    expect(validUndo.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(mockApi.undoResult).toHaveBeenCalledTimes(1);
      expect(mockApi.undoResult).toHaveBeenCalledWith('r2', 'undo-tok-guard');
    });
  });

  it('切换答卷时自动清空过期撤销记录，且撤销接口报错时提示错误而不误坏当前得分', async () => {
    renderGradePage();
    expect(await screen.findByLabelText('第 2 题得分')).toHaveValue('3');

    // 先在 s1 改判并令撤销接口返回失败
    const patchedR2: QuestionResult = {
      ...currentS1.results[1],
      verdict: 'correct',
      score: 5,
      status: 'ok',
      teacherOverridden: true,
      updatedAt: '2026-04-05T00:05:00.000Z',
    };
    mockApi.patchResult.mockImplementationOnce(async () => {
      currentS1.results[1] = { ...patchedR2, paperQuestion: null };
      return patchedR2;
    });
    mockApi.getLastUndoToken.mockReturnValueOnce('undo-tok-fail');
    mockApi.undoResult.mockRejectedValueOnce(new Error('撤销令牌已过期'));

    fireEvent.keyDown(window, { key: 'c' });
    await waitFor(() => {
      expect(screen.getByLabelText('第 2 题得分')).toHaveValue('5');
    });

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, cancelable: true }));
    expect(await screen.findByText('撤销令牌已过期')).toBeInTheDocument();
    // 失败后保持当前得分 5 不被误改
    expect(screen.getByLabelText('第 2 题得分')).toHaveValue('5');

    // 再次改判产生新撤销令牌后，切换到下一份答卷 s2：旧答卷撤销记录必须自动清空
    const patchedR1: QuestionResult = {
      ...currentS1.results[0],
      verdict: 'wrong',
      score: 0,
      teacherOverridden: true,
      updatedAt: '2026-04-05T00:06:00.000Z',
    };
    mockApi.patchResult.mockImplementationOnce(async () => {
      currentS1.results[0] = { ...patchedR1, paperQuestion: null };
      return patchedR1;
    });
    mockApi.getLastUndoToken.mockReturnValueOnce('undo-tok-stale-s1');

    fireEvent.click(screen.getByRole('button', { name: /切换到第 1 题/ }));
    const cardR1 = document.querySelector('[data-result-card="expanded"][data-result-id="r1"]') as HTMLElement;
    fireEvent.click(within(cardR1).getByRole('button', { name: '0分' }));
    await waitFor(() => {
      expect(screen.getByLabelText('第 1 题得分')).toHaveValue('0');
    });

    // 切换到下一份答卷 s2（王明）
    fireEvent.click(screen.getByRole('button', { name: '下一份答卷' }));
    expect(await screen.findByText('王明')).toBeInTheDocument();

    const staleUndoEvent = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, cancelable: true });
    window.dispatchEvent(staleUndoEvent);
    expect(staleUndoEvent.defaultPrevented).toBe(false);
    expect(mockApi.undoResult).toHaveBeenCalledTimes(1);
  });
});
