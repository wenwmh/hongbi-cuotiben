import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, RouterProvider, Routes } from 'react-router-dom';
import type { BatchDetail, SubmissionDetail, User } from '@hongbi/schema';
import type { BatchQuestionStat } from '@/lib/api';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';
import { BatchesPage } from '@/features/batches/BatchesPage';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  updatePrefs: vi.fn(),
  listProviders: vi.fn(),
  listPromptTemplates: vi.fn(),
  listBatches: vi.fn(),
  createBatch: vi.fn(),
  createSubmission: vi.fn(),
  updateBatch: vi.fn(),
  getBatch: vi.fn(),
  getBatchStats: vi.fn(),
  solveBatchAnchor: vi.fn(),
  updateBatchDraftStandard: vi.fn(),
  promoteBatchPaper: vi.fn(),
  calibrateBatchQuestion: vi.fn(),
  listClasses: vi.fn(),
  listPapers: vi.fn(),
  getSubmission: vi.fn(),
  patchResult: vi.fn(),
  getLastUndoToken: vi.fn(),
  undoResult: vi.fn(),
  regradeResult: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
  submissionPageUrl: (id: string, page: number) => `/api/submissions/${id}/pages/${page}`,
  paperPageUrl: (id: string, page: number) => `/api/papers/${id}/pages/${page}`,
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

function renderAt(path: string, client?: QueryClient) {
  const qc = client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createAppRouter([path]);
  return {
    client: qc,
    ...render(
      <QueryClientProvider client={qc}>
        <AppProviders>
          <RouterProvider router={router} />
        </AppProviders>
      </QueryClientProvider>,
    ),
  };
}

const sampleTeacher: User = {
  id: 'u-teacher',
  username: 'teacher1',
  role: 'teacher',
  prefs: {
    locale: 'zh-CN',
    embeddingMode: 'auto',
    defaultHighRes: false,
    defaultSolveBeforeGrade: true,
    defaultRecheckMode: 'off',
  },
  disabled: false,
  createdAt: '2026-04-03T00:00:00.000Z',
};

const sampleBatch: BatchDetail = {
  id: 'b-3c',
  ownerId: 'u-teacher',
  title: '高二数学定锚测试',
  classId: null,
  paperId: null,
  providerId: null,
  promptTemplateId: 'builtin-grade-strict',
  highRes: false,
  solveBeforeGrade: true,
  recheckMode: 'off',
  draftStandard: {
    status: 'ready',
    sourceSubmissionId: 's-1',
    solvingToken: null,
    solvingOwner: null,
    solvingStartedAt: null,
    generatedAt: '2026-04-03T01:00:00.000Z',
    updatedAt: '2026-04-03T01:00:00.000Z',
    error: null,
    questions: [
      {
        no: '19',
        kind: 'written',
        maxScore: 6,
        stemLatex: '解方程 $2x+1=5$',
        answerLatex: '$x=2$',
        analysisLatex: '移项求解',
        rubric: [{ id: 'r-1', step: '移项', points: 6, rule: '' }],
      },
    ],
  },
  referenceText: '',
  referenceFiles: [],
  instructions: '',
  published: false,
  showAnswers: false,
  aiSummary: null,
  createdAt: '2026-04-03T00:00:00.000Z',
  paper: null,
  submissions: [
    {
      id: 's-1',
      batchId: 'b-3c',
      studentId: null,
      label: '张三',
      sourceFiles: [{ key: 'k1', mime: 'image/png', name: 'a.png', bytes: 10 }],
      status: 'done',
      pageCount: 1,
      totalScore: 5,
      maxScore: 6,
      needsReviewCount: 0,
      exportKey: null,
      exportDetailedKey: null,
      answerSheetWarning: null,
      progressText: '批改完成',
      error: null,
      createdAt: '2026-04-03T00:00:00.000Z',
      updatedAt: '2026-04-03T00:00:00.000Z',
    },
    {
      id: 's-2',
      batchId: 'b-3c',
      studentId: null,
      label: '李四',
      sourceFiles: [{ key: 'k2', mime: 'image/png', name: 'b.png', bytes: 10 }],
      status: 'done',
      pageCount: 1,
      totalScore: 3,
      maxScore: 6,
      needsReviewCount: 0,
      exportKey: null,
      exportDetailedKey: null,
      answerSheetWarning: null,
      progressText: '批改完成',
      error: null,
      createdAt: '2026-04-03T00:00:00.000Z',
      updatedAt: '2026-04-03T00:00:00.000Z',
    },
  ],
};

const sampleStats: BatchQuestionStat[] = [
  {
    questionNo: '19',
    paperQuestionId: null,
    count: 2,
    averageScore: 4,
    maxScore: 6,
    errorRate: 1,
    errorTagCounts: { calculation: 1 },
    overriddenCount: 1,
    calibratableCount: 1,
    stepStats: [],
    samples: [
      {
        resultId: 'qr-1',
        submissionId: 's-1',
        label: '张三',
        score: 5,
        maxScore: 6,
        verdict: 'partial',
        status: 'ok',
        teacherOverridden: true,
        updatedAt: '2026-04-03T01:05:00.000Z',
        studentAnswerLatex: 'x=2',
        comment: '教师判例：过程略简仅扣 1 分',
      },
      {
        resultId: 'qr-2',
        submissionId: 's-2',
        label: '李四',
        score: 3,
        maxScore: 6,
        verdict: 'partial',
        status: 'ok',
        teacherOverridden: false,
        updatedAt: '2026-04-03T01:01:00.000Z',
        studentAnswerLatex: 'x=2',
        comment: 'AI 初判',
      },
    ],
  },
];

const sampleSubDetail: SubmissionDetail = {
  ...sampleBatch.submissions[0],
  results: [
    {
      id: 'qr-1',
      submissionId: 's-1',
      paperQuestionId: null,
      orderIndex: 0,
      questionNo: '19',
      page: 1,
      pages: [1],
      anchorY: 200,
      verdict: 'partial',
      score: 5,
      maxScore: 6,
      status: 'ok',
      studentAnswerLatex: 'x=2',
      studentSteps: ['2x=4', 'x=2'],
      stepScores: [{ stepId: 'r-1', step: '移项', score: 5, maxScore: 6, note: '' }],
      stepScoresOverridden: false,
      errorTag: 'other',
      comment: '教师判例：过程略简仅扣 1 分',
      wrongExcerptLatex: null,
      teacherOverridden: true,
      aiMeta: null,
      recheck: null,
      updatedAt: '2026-04-03T01:05:00.000Z',
      paperQuestion: null,
    },
  ],
};

describe('PR #3C Solve-Before-Grade 共享定锚与教师少样本尺度校准前端交互', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.updatePrefs.mockResolvedValue({ ...sampleTeacher, prefs: { ...sampleTeacher.prefs, defaultSolveBeforeGrade: false } });
    mockApi.listProviders.mockResolvedValue([]);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.getBatch.mockResolvedValue(sampleBatch);
    mockApi.getBatchStats.mockResolvedValue(sampleStats);
    mockApi.getSubmission.mockResolvedValue(sampleSubDetail);
    mockApi.updateBatchDraftStandard.mockResolvedValue(sampleBatch);
    mockApi.promoteBatchPaper.mockResolvedValue({
      paper: { id: 'p-new', title: '固化卷' },
      questionCount: 1,
      batch: { ...sampleBatch, paperId: 'p-new' },
      matched: 2,
    });
    mockApi.calibrateBatchQuestion.mockResolvedValue({
      queued: 1,
      exampleCount: 1,
      skippedOverridden: 0,
      skippedRegrading: 0,
      targetResultIds: ['qr-2'],
      exampleResultIds: ['qr-1'],
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('SettingsPage：支持切换默认启用独立求解定锚（defaultSolveBeforeGrade）', async () => {
    renderAt('/settings');
    const cb = await screen.findByRole('switch', { name: '无参考答案时先独立解题定标准' });
    expect(cb).toHaveAttribute('data-state', 'checked');
    fireEvent.click(cb);
    await waitFor(() => {
      expect(mockApi.updatePrefs).toHaveBeenCalledWith({ defaultSolveBeforeGrade: false });
    });
  });

  it('BatchDetailPage：展示批次共享标准卡片、支持编辑草稿标准（携带乐观锁）、一键固化为正式试卷与同题少样本尺度校准', async () => {
    renderAt('/batches/b-3c');
    expect(await screen.findByText('本批共享参考答案与评分标准')).toBeInTheDocument();
    expect(screen.getByText(/已定锚 · 1 题 · 共 6 分/)).toBeInTheDocument();

    // 1. 打开草稿标准编辑器，修改标准答案并保存（携带 expectedUpdatedAt）
    fireEvent.click(screen.getByRole('button', { name: /查看 \/ 编辑草稿标准/ }));
    const ansInput = await screen.findByLabelText('草稿题 1 标准答案');
    fireEvent.change(ansInput, { target: { value: '$x = 2$（已校对）' } });
    fireEvent.click(screen.getByRole('button', { name: '保存草稿标准' }));
    await waitFor(() => {
      expect(mockApi.updateBatchDraftStandard).toHaveBeenCalledWith(
        'b-3c',
        expect.objectContaining({
          expectedUpdatedAt: '2026-04-03T01:00:00.000Z',
          questions: [
            expect.objectContaining({
              no: '19',
              answerLatex: '$x = 2$（已校对）',
            }),
          ],
        }),
      );
    });

    // 2. 一键从草稿标准固化为正式试卷（fromDraft: true）
    fireEvent.click(screen.getByRole('button', { name: /一键固化为标准试卷/ }));
    await waitFor(() => {
      expect(mockApi.promoteBatchPaper).toHaveBeenCalledWith('b-3c', {
        fromDraft: true,
        title: '高二数学定锚测试 · 标准试卷',
      });
    });

    // 3. 切换至「逐题平均分与共性错题」Tab 触发同题尺度校准弹窗并提交
    fireEvent.click(screen.getByRole('button', { name: /逐题平均分与共性错题/ }));
    const calBtn = await screen.findByRole('button', { name: '第 19 题尺度校准' });
    fireEvent.click(calBtn);

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('张三')).toBeInTheDocument();
    fireEvent.change(within(dialog).getByPlaceholderText(/只扣漏写定义域/), {
      target: { value: '严格对齐张三的扣分标准' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '启动全班本题校准' }));
    await waitFor(() => {
      expect(mockApi.calibrateBatchQuestion).toHaveBeenCalledWith('b-3c', {
        questionNo: '19',
        exampleResultIds: ['qr-1'],
        instructions: '严格对齐张三的扣分标准',
        includeAlreadyOverridden: false,
      });
    });
  });

  it('SubmissionGradePage：人工确认过的题卡显示「以此题校准全班」，一键提交同题尺度校准', async () => {
    renderAt('/batches/b-3c/submissions/s-1');
    const btn = await screen.findByRole('button', { name: /以此题校准全班/ });
    fireEvent.click(btn);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/锚点判例：张三 · 第 19 题/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '确认校准全班本题' }));
    await waitFor(() => {
      expect(mockApi.calibrateBatchQuestion).toHaveBeenCalledWith('b-3c', {
        questionNo: '19',
        exampleResultIds: ['qr-1'],
        includeAlreadyOverridden: false,
      });
    });
  });

  it('PR #3C 复审回归：空满分拦截、采分点删后新增防重 ID、首次建草稿传 null 锁、覆盖人工计数预警、参考答案隐藏定锚卡、未保存禁校准与快速直批显式传 false', async () => {
    // 1. 批次草稿编辑器：删 r-1 后新增生成唯一 ID（不冲突 r-2）、空满分拦截、合计偏差提醒、勾选覆盖人工更新计数
    mockApi.getBatch.mockResolvedValue({
      ...sampleBatch,
      draftStandard: {
        ...sampleBatch.draftStandard!,
        questions: [
          {
            no: '19',
            kind: 'written',
            maxScore: 6,
            stemLatex: '解方程',
            answerLatex: '$x=2$',
            analysisLatex: '',
            rubric: [
              { id: 'r-1', step: '移项', points: 2, rule: '' },
              { id: 'r-2', step: '求解', points: 4, rule: '' },
            ],
          },
        ],
      },
    });
    mockApi.getBatchStats.mockResolvedValue([
      {
        ...sampleStats[0],
        overriddenCount: 1,
        overriddenTargetCount: 3,
        calibratableCount: 1,
      },
    ]);

    const { unmount } = renderAt('/batches/b-3c');
    fireEvent.click(await screen.findByRole('button', { name: /查看 \/ 编辑草稿标准/ }));
    const editorDialog = await screen.findByRole('dialog');

    // 清空满分不可静默保存为 0
    const maxInput = within(editorDialog).getByLabelText('草稿题 1 满分');
    fireEvent.change(maxInput, { target: { value: '' } });
    fireEvent.click(within(editorDialog).getByRole('button', { name: '保存草稿标准' }));
    expect(await screen.findByText(/满分不能为空/)).toBeInTheDocument();
    expect(mockApi.updateBatchDraftStandard).not.toHaveBeenCalled();

    // 恢复满分，删第 1 条采分点（剩 r-2），再点「+ 采分点」新增 1 条 -> ID 必须唯一不重名为 r-2
    fireEvent.change(maxInput, { target: { value: '6' } });
    fireEvent.click(within(editorDialog).getByLabelText('删除草稿题 1 采分点 1'));
    fireEvent.click(within(editorDialog).getByRole('button', { name: '采分点' }));
    fireEvent.change(within(editorDialog).getByLabelText('草稿题 1 采分点 2 描述'), {
      target: { value: '检验结论' },
    });
    // 分值合计 4+2=6；改第 2 条为 3 触发合计不等提醒
    fireEvent.change(within(editorDialog).getByLabelText('草稿题 1 采分点 2 分值'), {
      target: { value: '3' },
    });
    expect(within(editorDialog).getByText(/采分点分值合计 7 分，与本题满分 6 分不一致/)).toBeInTheDocument();
    fireEvent.change(within(editorDialog).getByLabelText('草稿题 1 采分点 2 分值'), {
      target: { value: '2' },
    });
    fireEvent.click(within(editorDialog).getByRole('button', { name: '保存草稿标准' }));
    await waitFor(() => {
      expect(mockApi.updateBatchDraftStandard).toHaveBeenCalledWith(
        'b-3c',
        expect.objectContaining({
          expectedUpdatedAt: '2026-04-03T01:00:00.000Z',
          questions: [
            expect.objectContaining({
              rubric: [
                expect.objectContaining({ id: 'r-2', step: '求解', points: 4 }),
                expect.objectContaining({ id: 'r-3', step: '检验结论', points: 2 }),
              ],
            }),
          ],
        }),
      );
    });

    // 校准弹窗：勾选「同时重批其他已人工改判」实时更新目标数并明示被覆盖人工份数
    fireEvent.click(screen.getByRole('button', { name: /逐题平均分与共性错题/ }));
    fireEvent.click(await screen.findByRole('button', { name: '第 19 题尺度校准' }));
    const calDialog = await screen.findByRole('dialog');
    expect(within(calDialog).getByText(/约\s*1\s*份|当前预计重批其余答卷/)).toBeInTheDocument();
    fireEvent.click(within(calDialog).getByRole('checkbox', { name: /同时重批其他已人工改判/ }));
    expect(within(calDialog).getByText(/含 2 份其他已人工改判成绩将被重批覆盖/)).toBeInTheDocument();
    unmount();

    // 2. 空草稿首次保存携带 expectedUpdatedAt: null；且附带参考答案的批次隐藏「待首卷自动定锚」状态卡
    mockApi.updateBatchDraftStandard.mockClear();
    mockApi.getBatch.mockResolvedValue({
      ...sampleBatch,
      draftStandard: null,
      referenceText: '',
      referenceFiles: [],
    });
    const rEmpty = renderAt('/batches/b-3c');
    fireEvent.click(await screen.findByRole('button', { name: /查看 \/ 编辑草稿标准/ }));
    fireEvent.click(await screen.findByRole('button', { name: '保存草稿标准' }));
    await waitFor(() => {
      expect(mockApi.updateBatchDraftStandard).toHaveBeenCalledWith(
        'b-3c',
        expect.objectContaining({ expectedUpdatedAt: null }),
      );
    });
    rEmpty.unmount();

    mockApi.getBatch.mockResolvedValue({
      ...sampleBatch,
      draftStandard: null,
      referenceText: '标准答案：选 A',
    });
    const rRef = renderAt('/batches/b-3c');
    await screen.findByText('高二数学定锚测试');
    expect(screen.queryByText('本批共享参考答案与评分标准')).not.toBeInTheDocument();
    rRef.unmount();

    // 3. SubmissionGradePage：勾选覆盖人工时动态更新说明与含 needs_review 的人工覆盖计数；且当前题卡存在未保存修改时禁用「以此题校准全班」
    mockApi.getBatch.mockResolvedValue(sampleBatch);
    mockApi.getBatchStats.mockResolvedValue([
      {
        ...sampleStats[0],
        overriddenCount: 1,
        overriddenTargetCount: 3,
        calibratableCount: 1,
      },
    ]);
    const rSub = renderAt('/batches/b-3c/submissions/s-1');
    const calSelfBtn = await screen.findByRole('button', { name: /以此题校准全班/ });
    expect(calSelfBtn).not.toBeDisabled();
    fireEvent.click(calSelfBtn);
    const subCalDialog = await screen.findByRole('dialog');
    expect(within(subCalDialog).getByText(/不覆盖已人工确认答卷/)).toBeInTheDocument();
    fireEvent.click(within(subCalDialog).getByRole('checkbox', { name: /同时重批其他已人工改判/ }));
    expect(within(subCalDialog).queryByText(/不覆盖已人工确认答卷/)).not.toBeInTheDocument();
    expect(await within(subCalDialog).findByText(/含 2 份其他已人工改判成绩将被重批覆盖/)).toBeInTheDocument();
    fireEvent.click(within(subCalDialog).getByRole('button', { name: '取消' }));
    const scoreInput = screen.getByLabelText('第 19 题得分');
    fireEvent.change(scoreInput, { target: { value: '4' } });
    expect(calSelfBtn).toBeDisabled();
    rSub.unmount();

    // 4. BatchesPage：默认偏好 defaultSolveBeforeGrade=true 时，快速直批弹窗中取消勾选必须显式提交 solveBeforeGrade: false
    mockApi.createBatch.mockResolvedValue({ ...sampleBatch, id: 'b-quick-off', solveBeforeGrade: false });
    mockApi.createSubmission.mockResolvedValue({
      ...sampleBatch.submissions[0],
      id: 's-quick-1',
      batchId: 'b-quick-off',
    });
    const qcBatches = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const rBatches = render(
      <MemoryRouter initialEntries={['/batches']}>
        <AppProviders client={qcBatches}>
          <Routes>
            <Route path="/batches" element={<BatchesPage />} />
            <Route path="/batches/:batchId/submissions/:submissionId" element={<div>grade-page</div>} />
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );
    await screen.findByText('作业与阅卷');
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const pngFile = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'paper.png', {
      type: 'image/png',
    });
    fireEvent.change(fileInput, { target: { files: [pngFile] } });
    const quickDialog = await screen.findByRole('dialog');
    fireEvent.click(within(quickDialog).getByRole('button', { name: /本次批改 ·/ }));
    const quickSolveCb = within(quickDialog).getByRole('checkbox', {
      name: '先独立求解，再统一评分',
    });
    expect(quickSolveCb).toHaveAttribute('data-state', 'checked');
    fireEvent.click(quickSolveCb);
    expect(quickSolveCb).toHaveAttribute('data-state', 'unchecked');
    fireEvent.click(within(quickDialog).getByRole('button', { name: /立即整卷批改/ }));
    await waitFor(() => {
      expect(mockApi.createBatch).toHaveBeenCalledWith(
        expect.objectContaining({
          solveBeforeGrade: false,
        }),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });
    await screen.findByText('grade-page');
    rBatches.unmount();
  });
});
