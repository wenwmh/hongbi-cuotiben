import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RouterProvider } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import type { BatchDetail, User } from '@hongbi/schema';
import type { EnrichedBatchQuestionStat, EnrichedSubmissionResult } from '@/lib/batchReviewApi';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listProviders: vi.fn(),
  listPromptTemplates: vi.fn(),
  listBatches: vi.fn(),
  getBatch: vi.fn(),
  getBatchStats: vi.fn(),
  downloadBatchExport: vi.fn(),
  listClasses: vi.fn(),
  listPapers: vi.fn(),
  getSubmission: vi.fn(),
  patchResult: vi.fn(),
  getLastUndoToken: vi.fn(),
  undoResult: vi.fn(),
  regradeResult: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
  submissionPageUrl: (id: string, page: number, resolution?: string) =>
    `/api/submissions/${id}/pages/${page}${resolution ? `?resolution=${resolution}` : ''}`,
  paperPageUrl: (id: string, page: number) => `/api/papers/${id}/pages/${page}`,
}));

const mockBatchReviewApi = vi.hoisted(() => ({
  mistakeWorksheetsZipUrl: (batchId: string) => `/api/batches/${batchId}/export-mistakes.zip`,
  downloadMistakeWorksheetsZip: vi.fn(),
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { ...actual.api, ...mockApi },
  };
});

vi.mock('@/lib/batchReviewApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/batchReviewApi')>();
  return {
    ...actual,
    batchReviewApi: mockBatchReviewApi,
  };
});

function renderAt(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createAppRouter([path]);
  return render(
    <AppProviders client={qc}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
}

const sampleTeacher: User = {
  id: 'u-t1',
  username: 'teacher_chen',
  role: 'teacher',
  prefs: {
    locale: 'zh-CN',
    embeddingMode: 'auto',
    defaultHighRes: false,
    defaultSolveBeforeGrade: true,
    defaultRecheckMode: 'off',
  },
  disabled: false,
  createdAt: '2026-04-06T00:00:00.000Z',
};

const sampleBatch: BatchDetail = {
  id: 'b-lect',
  ownerId: 'u-t1',
  title: '九年级二次函数期中评讲',
  classId: null,
  paperId: null,
  providerId: null,
  promptTemplateId: 'builtin-grade-strict',
  highRes: false,
  solveBeforeGrade: true,
  recheckMode: 'off',
  draftStandard: null,
  referenceText: '',
  referenceFiles: [],
  instructions: '',
  published: false,
  showAnswers: false,
  aiSummary: null,
  createdAt: '2026-04-06T00:00:00.000Z',
  paper: null,
  submissions: [
    {
      id: 'sub-1',
      batchId: 'b-lect',
      studentId: null,
      label: '张三',
      sourceFiles: [{ key: 'k1', mime: 'application/pdf', name: 'zs.pdf', bytes: 1024 }],
      pageCount: 2,
      status: 'done',
      progressText: '',
      error: null,
      totalScore: 8,
      maxScore: 14,
      needsReviewCount: 0,
      exportKey: null,
      exportDetailedKey: null,
      answerSheetWarning: null,
      createdAt: '2026-04-06T00:00:00.000Z',
      updatedAt: '2026-04-06T00:00:00.000Z',
    },
    {
      id: 'sub-2',
      batchId: 'b-lect',
      studentId: null,
      label: '李四',
      sourceFiles: [{ key: 'k2', mime: 'application/pdf', name: 'ls.pdf', bytes: 1024 }],
      pageCount: 2,
      status: 'done',
      progressText: '',
      error: null,
      totalScore: 14,
      maxScore: 14,
      needsReviewCount: 0,
      exportKey: null,
      exportDetailedKey: null,
      answerSheetWarning: null,
      createdAt: '2026-04-06T00:00:00.000Z',
      updatedAt: '2026-04-06T00:00:00.000Z',
    },
  ],
};

const enrichedResults: EnrichedSubmissionResult[] = [
  {
    id: 'res-14',
    submissionId: 'sub-1',
    paperQuestionId: null,
    orderIndex: 0,
    questionNo: '14',
    page: 2,
    pages: [2],
    anchorY: 280,
    verdict: 'partial',
    score: 3,
    maxScore: 8,
    status: 'ok',
    studentAnswerLatex: '$x = 2$',
    studentSteps: ['由方程移项得 $x^2 = 4$', '开方得 $x = 2$'],
    stepScores: [
      { stepId: 's-1', step: '移项整理', score: 3, maxScore: 3, note: '正确' },
      { stepId: 's-2', step: '写出两根', score: 0, maxScore: 5, note: '漏写负根' },
    ],
    stepScoresOverridden: false,
    errorTag: 'case_miss',
    comment: '漏掉 $x = -2$，注意平方根有两个值',
    wrongExcerptLatex: '解一元二次方程 $x^2 - 4 = 0$',
    teacherOverridden: false,
    aiMeta: {
      callId: 'call-whole-1',
      model: 'gpt-5',
      durationMs: 158_000,
      inputTokens: 4200,
      outputTokens: 900,
      costUsd: 0.04,
    },
    recheck: null,
    updatedAt: '2026-04-06T00:01:00.000Z',
    paperQuestion: null,
    draftQuestion: {
      no: '14',
      maxScore: 8,
      answerLatex: '$x_1 = 2, x_2 = -2$',
      keySteps: ['移项得 $x^2 = 4$（3 分）', '开方得两根 $x = \\pm 2$（5 分）'],
      rubric: [],
    },
    mistakeId: 'mistake-abc-14',
  },
  {
    id: 'res-15',
    submissionId: 'sub-1',
    paperQuestionId: null,
    orderIndex: 1,
    questionNo: '15',
    page: 2,
    pages: [2],
    anchorY: 620,
    verdict: 'correct',
    score: 6,
    maxScore: 6,
    status: 'ok',
    studentAnswerLatex: '$y = x^2 - 1$',
    studentSteps: [],
    stepScores: [],
    stepScoresOverridden: false,
    errorTag: null,
    comment: '解答规范准确',
    wrongExcerptLatex: null,
    teacherOverridden: false,
    aiMeta: {
      callId: 'call-regrade-15',
      model: 'claude-sonnet-4-6',
      durationMs: 4200,
      inputTokens: 1100,
      outputTokens: 320,
      costUsd: 0.01,
    },
    regradeOptions: { requestId: 'req-15' },
    recheck: null,
    updatedAt: '2026-04-06T00:02:00.000Z',
    paperQuestion: null,
    draftQuestion: null,
    mistakeId: null,
  },
  {
    id: 'res-16',
    submissionId: 'sub-1',
    paperQuestionId: null,
    orderIndex: 2,
    questionNo: '16',
    page: 1,
    pages: [1],
    anchorY: 120,
    verdict: 'correct',
    score: 5,
    maxScore: 5,
    status: 'ok',
    studentAnswerLatex: 'A',
    studentSteps: [],
    stepScores: [],
    stepScoresOverridden: false,
    errorTag: null,
    comment: '正确',
    wrongExcerptLatex: null,
    teacherOverridden: false,
    aiMeta: {
      callId: 'call-whole-1',
      model: 'gpt-5',
      durationMs: 158_000,
      inputTokens: 4200,
      outputTokens: 900,
      costUsd: 0.04,
    },
    recheck: null,
    updatedAt: '2026-04-06T00:01:00.000Z',
    paperQuestion: null,
    draftQuestion: null,
    mistakeId: null,
  },
];

const sampleLectureStats: EnrichedBatchQuestionStat[] = [
  {
    questionNo: '15',
    paperQuestionId: null,
    count: 2,
    wrongCount: 0,
    averageScore: 6,
    maxScore: 6,
    errorRate: 0,
    errorTagCounts: {},
    stemLatex: '写出顶点在 $(0,-1)$ 且开口向上的抛物线',
    referenceAnswerLatex: '$y = x^2 - 1$',
    figureSvg: null,
    stepStats: [],
    samples: [
      {
        resultId: 'res-15',
        submissionId: 'sub-1',
        label: '张三',
        score: 6,
        maxScore: 6,
        verdict: 'correct',
        status: 'ok',
        teacherOverridden: false,
        updatedAt: '2026-04-06T00:02:00.000Z',
        studentAnswerLatex: '$y = x^2 - 1$',
        comment: '完全正确',
        page: 2,
        anchorY: 620,
        errorTag: null,
        studentSteps: [],
        stepScores: [],
      },
    ],
  },
  {
    questionNo: '14',
    paperQuestionId: null,
    count: 2,
    wrongCount: 2,
    averageScore: 3,
    maxScore: 8,
    errorRate: 0.85,
    errorTagCounts: { case_miss: 1, calculation: 1 },
    stemLatex: '解方程 $x^2 - 4 = 0$',
    referenceAnswerLatex: '$x_1 = 2, x_2 = -2$',
    figureSvg: '<svg viewBox="0 0 40 40"><circle cx="20" cy="20" r="10"/></svg>',
    stepStats: [{ step: '写出两根', avgScore: 1, maxScore: 5, lossRate: 0.8, count: 2 }],
    samples: [
      {
        resultId: 'res-14',
        submissionId: 'sub-1',
        label: '张三',
        score: 3,
        maxScore: 8,
        verdict: 'partial',
        status: 'ok',
        teacherOverridden: false,
        updatedAt: '2026-04-06T00:01:00.000Z',
        studentAnswerLatex: '$x = 2$',
        comment: '漏负根',
        page: 2,
        anchorY: 280,
        errorTag: 'case_miss',
        studentSteps: ['移项 $x^2=4$', '得 $x=2$'],
        stepScores: [{ stepId: 's-2', step: '写出两根', score: 0, maxScore: 5, note: '漏负根' }],
      },
      {
        resultId: 'res-14-b',
        submissionId: 'sub-2',
        label: '李四',
        score: 0,
        maxScore: 8,
        verdict: 'wrong',
        status: 'ok',
        teacherOverridden: false,
        updatedAt: '2026-04-06T00:01:00.000Z',
        studentAnswerLatex: '$x = 4$',
        comment: '未开方',
        page: 1,
        anchorY: 220,
        errorTag: 'calculation',
        studentSteps: [],
        stepScores: [],
      },
    ],
  },
];

describe('阅卷结果卡深度重构、常用评语短语、课堂讲评模式与个人错题巩固卷导出', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.listProviders.mockResolvedValue([]);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.listTopics.mockResolvedValue([]);
    mockApi.listMistakes.mockResolvedValue([]);
    mockApi.getBatch.mockResolvedValue(sampleBatch);
    mockApi.getBatchStats.mockResolvedValue(sampleLectureStats);
    mockApi.getSubmission.mockResolvedValue({
      ...sampleBatch.submissions[0],
      results: enrichedResults,
    });
    mockApi.getLastUndoToken.mockReturnValue(null);
    mockApi.downloadBatchExport.mockResolvedValue(undefined);
    mockBatchReviewApi.downloadMistakeWorksheetsZip.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
  });

  it('SubmissionGradePage：重构题卡展示识别原题、定锚参考答案与参考步骤、区分整卷/单题 AI 元信息、直达错题本与常用评语短语编辑', async () => {
    mockApi.patchResult.mockImplementation(async (_id: string, body: Record<string, unknown>) => ({
      ...enrichedResults[0],
      comment: String(body.comment ?? enrichedResults[0].comment),
      teacherOverridden: true,
      updatedAt: '2026-04-06T00:05:00.000Z',
    }));

    renderAt('/batches/b-lect/submissions/sub-1');
    expect(await screen.findByText('第 14 题')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '整卷列表' }));
    const card14 = document.querySelector('[data-result-card="expanded"][data-result-id="res-14"]') as HTMLElement;
    const card15 = document.querySelector('[data-result-card="expanded"][data-result-id="res-15"]') as HTMLElement;
    expect(card14).toBeTruthy();
    expect(card15).toBeTruthy();

    // 1. 识别原题（告别「错题摘录」）、学生作答与定锚参考答案对照展示
    expect(within(card14).getByText('识别原题')).toBeInTheDocument();
    expect(within(card14).queryByText(/错题摘录/)).toBeNull();
    expect(within(card14).getByText('学生作答')).toBeInTheDocument();
    expect(within(card14).getByText('参考答案')).toBeInTheDocument();
    expect(within(card14).getByText('定锚标准')).toBeInTheDocument();

    // 展开定锚参考步骤
    const refStepsBtn = within(card14).getByRole('button', { name: /展开参考步骤（2 步）/ });
    fireEvent.click(refStepsBtn);
    expect(refStepsBtn).toHaveAttribute('aria-expanded', 'true');

    // 2. 失分题顶栏仅渲染 1 枚错因下拉胶囊，满分题隐藏
    expect(within(card14).getAllByRole('combobox', { name: '错因标签' })).toHaveLength(1);
    expect(within(card15).queryByRole('combobox', { name: '错因标签' })).toBeNull();

    // 3. 底栏明确区分「整卷批改」与「单题重批」（不向教师暴露底层原始模型 ID），且展示「已入错题本」直达链接
    expect(within(card14).getByText('整卷批改')).toBeInTheDocument();
    expect(within(card14).queryByText(/gpt-5/)).toBeNull();
    expect(within(card15).getByText('单题重批')).toBeInTheDocument();
    expect(within(card15).queryByText(/claude-sonnet-4-6/)).toBeNull();
    const mistakeLink = within(card14).getByRole('link', { name: /已入错题本/ });
    expect(mistakeLink).toHaveAttribute('href', '/mistakes?id=mistake-abc-14');

    // 4. 默认态显示 AI 批改评语阅读块；点击「编辑评语」展开常用评语短语芯片并支持自定义持久化与保存
    expect(within(card14).getByText('AI 批改评语')).toBeInTheDocument();
    expect(within(card14).queryByTestId('quick-comment-chips')).toBeNull();

    fireEvent.click(within(card14).getByRole('button', { name: '编辑评语' }));
    const chipsBox = within(card14).getByTestId('quick-comment-chips');
    expect(chipsBox).toBeInTheDocument();

    // 点内置常用短语一键追加
    fireEvent.click(within(chipsBox).getByRole('button', { name: '+ 未检验增根/定义域' }));
    const textarea = within(card14).getByPlaceholderText(/批改评语/) as HTMLTextAreaElement;
    expect(textarea.value).toContain('未检验增根/定义域');

    // 新增自定义短语并持久化到 localStorage，随后可删除
    fireEvent.click(within(chipsBox).getByRole('button', { name: /自定义/ }));
    const customInput = within(chipsBox).getByLabelText('自定义常用评语');
    fireEvent.change(customInput, { target: { value: '请用红笔订正' } });
    fireEvent.click(within(chipsBox).getByRole('button', { name: '添加' }));
    expect(within(chipsBox).getByRole('button', { name: '+ 请用红笔订正' })).toBeInTheDocument();
    expect(window.localStorage.getItem('hb.quickCommentPhrases.v1.u-t1')).toContain('请用红笔订正');

    fireEvent.click(within(chipsBox).getByRole('button', { name: '删除常用短语 请用红笔订正' }));
    expect(within(chipsBox).queryByRole('button', { name: '+ 请用红笔订正' })).toBeNull();

    // 保存评语触发 PATCH /results/:id
    fireEvent.click(within(card14).getByRole('button', { name: '保存评语' }));
    await waitFor(() => {
      expect(mockApi.patchResult).toHaveBeenCalledWith(
        'res-14',
        expect.objectContaining({
          comment: expect.stringContaining('未检验增根/定义域'),
        }),
      );
    });
  });

  it('BatchDetailPage：导出菜单支持批量导出个人错题巩固卷，课堂讲评模式支持按错率排题、键盘切题、隐藏答案与匿名模式', async () => {
    renderAt('/batches/b-lect');
    expect(await screen.findByText('九年级二次函数期中评讲')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: '二练选入第 14 题' })).toBeChecked();
    expect(screen.queryByRole('checkbox', { name: '二练选入第 15 题' })).toBeNull();

    // 1. 导出菜单包含「批量导出个人错题巩固卷 (.zip)」并调用新客户端方法
    const exportMenuBtn = screen.getByRole('button', { name: /导出成绩与批注/ });
    fireEvent.keyDown(exportMenuBtn, { key: 'Enter' });
    const mistakeZipItem = await screen.findByRole('menuitem', {
      name: /批量导出个人错题巩固卷 \(\.zip\)/,
    });
    expect(mistakeZipItem).toHaveAttribute('href', '/api/batches/b-lect/export-mistakes.zip');
    fireEvent.click(mistakeZipItem);
    await waitFor(() => {
      expect(mockBatchReviewApi.downloadMistakeWorksheetsZip).toHaveBeenCalledWith(
        'b-lect',
        '九年级二次函数期中评讲',
      );
    });

    // 2. 切到统计 Tab 并点击「进入课堂讲评模式」
    fireEvent.click(screen.getByRole('button', { name: /逐题平均分与共性错题/ }));
    const lectureBtn = await screen.findByRole('button', { name: /进入课堂讲评模式/ });
    fireEvent.click(lectureBtn);

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/课堂讲评模式 · 九年级二次函数期中评讲/)).toBeInTheDocument();

    // 默认按失分率降序优先选中第 14 题（85%）而非第 15 题（0%）
    expect(within(dialog).getByRole('heading', { name: '第 14 题' })).toBeInTheDocument();
    expect(within(dialog).getByText('张三')).toBeInTheDocument();
    expect(within(dialog).getByText('李四')).toBeInTheDocument();

    // 默认隐藏参考答案（课堂投屏先思考） -> 点击「显示答案」后亮出
    expect(within(dialog).getByText(/课堂思考中/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '显示答案' }));
    expect(within(dialog).queryByText(/课堂思考中/)).toBeNull();

    // 开启「课堂匿名模式」后隐藏真实姓名，显示「同学 A / 同学 B」
    fireEvent.click(within(dialog).getByRole('button', { name: '课堂匿名模式' }));
    expect(within(dialog).queryByText('张三')).toBeNull();
    expect(within(dialog).queryByText('李四')).toBeNull();
    expect(within(dialog).getByText('同学 A')).toBeInTheDocument();
    expect(within(dialog).getByText('同学 B')).toBeInTheDocument();

    // 少量答卷从速览预选失分题，取消与再次加入均保留老师当前的匿名与亮答状态。
    fireEvent.click(within(dialog).getByRole('button', { name: '已加入二练（共 1 题）' }));
    expect(within(dialog).queryByRole('button', { name: /确认二练题单/ })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: '加入二练' }));
    expect(within(dialog).getByRole('button', { name: '隐藏答案' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(dialog).getByRole('button', { name: '课堂匿名模式' })).toHaveAttribute('aria-pressed', 'true');

    // 按错因筛选「计算/符号笔误」仅保留同学 B（李四）
    fireEvent.click(within(dialog).getByRole('button', { name: /计算\/符号笔误（1）/ }));
    expect(within(dialog).queryByText('同学 A')).toBeNull();
    expect(within(dialog).getByText('同学 B')).toBeInTheDocument();

    // 展开内嵌原卷缩略预览
    fireEvent.click(within(dialog).getByRole('button', { name: '原卷 P1' }));
    expect(within(dialog).getByAltText('同学 B原卷第 1 页')).toHaveAttribute(
      'src',
      '/api/submissions/sub-2/pages/1?resolution=preview',
    );

    // 键盘 → 切换到下一题（第 15 题），← 切回第 14 题
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(await within(dialog).findByRole('heading', { name: '第 15 题' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(await within(dialog).findByRole('heading', { name: '第 14 题' })).toBeInTheDocument();
  });
});
