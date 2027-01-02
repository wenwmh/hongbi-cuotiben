import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RouterProvider } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import type { MistakeView, PaperDetail, Topic } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listBatches: vi.fn(),
  getBatch: vi.fn(),
  getBatchStats: vi.fn(),
  getSubmission: vi.fn(),
  listClasses: vi.fn(),
  listClassStudents: vi.fn(),
  listPapers: vi.fn(),
  listPoolQuestions: vi.fn(),
  getPaper: vi.fn(),
  listProviders: vi.fn(),
  listPromptTemplates: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
  searchMistakes: vi.fn(),
  searchQuestions: vi.fn(),
  recognizeQuestion: vi.fn(),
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

vi.mock('@/lib/assignmentsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/assignmentsApi')>();
  return {
    ...actual,
    assignmentsApi: { ...actual.assignmentsApi, listAssignments: async () => [] },
  };
});

const sampleTeacher = {
  id: 'u1',
  username: 'teacher_li',
  role: 'teacher' as const,
  disabled: false,
  prefs: { locale: 'zh-CN' },
  createdAt: '2026-04-01T00:00:00Z',
};

const sampleClasses = [
  { id: 'c1', ownerId: 'u1', name: '八年级 1 班', code: 'AB1234', createdAt: '2026-04-01T00:00:00Z' },
  { id: 'c2', ownerId: 'u1', name: '八年级 2 班', code: 'CD5678', createdAt: '2026-04-02T00:00:00Z' },
];

const sampleBatches = [
  {
    id: 'b1',
    ownerId: 'u1',
    title: '期中数学班级阅卷',
    classId: 'c1',
    paperId: 'p1',
    providerId: null,
    referenceText: '',
    referenceFiles: [],
    instructions: '',
    published: false,
    showAnswers: false,
    createdAt: '2026-04-02T00:00:00Z',
    counts: { total: 2, running: 0, done: 2, failed: 0, needsReview: 1 },
  },
  {
    id: 'b2',
    ownerId: 'u1',
    title: '随堂自由直批',
    classId: null,
    paperId: null,
    providerId: null,
    referenceText: '',
    referenceFiles: [],
    instructions: '',
    published: false,
    showAnswers: false,
    createdAt: '2026-04-01T00:00:00Z',
    counts: { total: 1, running: 0, done: 1, failed: 0, needsReview: 0 },
  },
];

const sampleBatchDetail = {
  id: 'b1',
  ownerId: 'u1',
  title: '期中数学班级阅卷',
  classId: 'c1',
  paperId: 'p1',
  providerId: null,
  referenceText: '',
  referenceFiles: [],
  instructions: '',
  published: false,
  showAnswers: false,
  createdAt: '2026-04-02T00:00:00Z',
  paper: { id: 'p1', title: '八年级期中试卷', subject: '数学', status: 'done' as const },
  submissions: [
    {
      id: 's1',
      batchId: 'b1',
      studentId: null,
      label: '张三',
      sourceFiles: [{ key: 'k1', mime: 'application/pdf' as const, name: 'zhangsan.pdf', bytes: 1024 }],
      pageCount: 3,
      status: 'done' as const,
      progressText: '',
      error: null,
      totalScore: 8,
      maxScore: 18,
      needsReviewCount: 1,
      exportKey: null,
      createdAt: '2026-04-02T00:00:00Z',
      updatedAt: '2026-04-02T00:00:00Z',
    },
  ],
};

const sampleSubmissionDetail = {
  ...sampleBatchDetail.submissions[0],
  results: [
    {
      id: 'r1',
      submissionId: 's1',
      paperQuestionId: null,
      orderIndex: 0,
      questionNo: '14',
      page: 1,
      pages: [1],
      anchorY: 220,
      verdict: 'review' as const,
      score: 4,
      maxScore: 6,
      status: 'needs_review' as const,
      studentAnswerLatex: '$x=2$',
      studentSteps: [],
      stepScores: [],
      stepScoresOverridden: false,
      errorTag: null,
      comment: '字迹较浅待确认',
      wrongExcerptLatex: null,
      teacherOverridden: false,
      aiMeta: null,
      updatedAt: '2026-04-02T00:00:00Z',
      paperQuestion: null,
    },
    {
      id: 'r2',
      submissionId: 's1',
      paperQuestionId: null,
      orderIndex: 1,
      questionNo: '15',
      page: 2,
      pages: [2],
      anchorY: 500,
      verdict: 'wrong' as const,
      score: 0,
      maxScore: 6,
      status: 'ok' as const,
      studentAnswerLatex: '$(2,3)$',
      studentSteps: [],
      stepScores: [],
      stepScoresOverridden: false,
      errorTag: 'calculation' as const,
      comment: '符号错误',
      wrongExcerptLatex: null,
      teacherOverridden: false,
      aiMeta: null,
      updatedAt: '2026-04-02T00:00:00Z',
      paperQuestion: null,
    },
    {
      id: 'r3',
      submissionId: 's1',
      paperQuestionId: null,
      orderIndex: 2,
      questionNo: '16',
      page: 3,
      pages: [3],
      anchorY: 300,
      verdict: 'correct' as const,
      score: 6,
      maxScore: 6,
      status: 'ok' as const,
      studentAnswerLatex: '$\\sqrt{2}$',
      studentSteps: [],
      stepScores: [],
      stepScoresOverridden: false,
      errorTag: null,
      comment: '完全正确',
      wrongExcerptLatex: null,
      teacherOverridden: false,
      aiMeta: null,
      updatedAt: '2026-04-02T00:00:00Z',
      paperQuestion: null,
    },
  ],
};

const samplePaper: PaperDetail = {
  id: 'p1',
  ownerId: 'u1',
  title: '八年级期中试卷',
  subject: '数学',
  sourceKind: 'library',
  promptTemplateId: null,
  status: 'done',
  progressText: '',
  error: null,
  sourceFiles: [{ key: 'p1-src', mime: 'application/pdf', name: 'midterm.pdf', bytes: 2048 }],
  answerFiles: [],
  pageCount: 2,
  fullLatex: '\\section*{八年级期中试卷}',
  createdAt: '2026-04-01T00:00:00Z',
  updatedAt: '2026-04-01T00:00:00Z',
  questions: [
    {
      id: 'q1',
      paperId: 'p1',
      ownerId: 'u1',
      orderIndex: 0,
      no: '1',
      kind: 'choice',
      maxScore: 3,
      stemLatex: '化简 $\\sqrt{9}$ 的值是',
      optionsJson: ['A. 3', 'B. -3'],
      answerLatex: 'A',
      analysisLatex: '算术平方根非负',
      figureSvg: null,
      figureTikz: null,
      figureCaption: null,
      figureImageKey: null,
      figureMode: 'auto',
      knowledgePoints: ['二次根式'],
      rubric: [],
      normalizedText: '',
      embedding: null,
      embeddingSpace: '',
      createdAt: '2026-04-01T00:00:00Z',
      updatedAt: '2026-04-01T00:00:00Z',
    },
    {
      id: 'q2',
      paperId: 'p1',
      ownerId: 'u1',
      orderIndex: 1,
      no: '2',
      kind: 'written',
      maxScore: 6,
      stemLatex: '求抛物线 $y = x^2 - 2x + 3$ 的顶点坐标。',
      optionsJson: [],
      answerLatex: '$(1, 2)$',
      analysisLatex: '配方求解',
      figureSvg: null,
      figureTikz: null,
      figureCaption: null,
      figureImageKey: null,
      figureMode: 'auto',
      knowledgePoints: ['二次函数'],
      rubric: [],
      normalizedText: '',
      embedding: null,
      embeddingSpace: '',
      createdAt: '2026-04-01T00:00:00Z',
      updatedAt: '2026-04-01T00:00:00Z',
    },
  ],
};

const sampleTopics: Topic[] = [
  { id: 't1', ownerId: 'u1', title: '二次函数', createdAt: '2026-04-01T00:00:00Z' },
  { id: 't2', ownerId: 'u1', title: '几何证明', createdAt: '2026-04-01T00:00:00Z' },
];

const sampleMistakes: MistakeView[] = [
  {
    id: 'm1',
    ownerId: 'u1',
    questionResultId: 'r2',
    paperQuestionId: null,
    title: '二次函数顶点配方易错题（长标题防窄屏竖条挤压测试）',
    stemLatex: '已知抛物线 $y = x^2 - 2x + 3$，求顶点坐标。',
    studentWrongLatex: '$(2, 3)$',
    analysisLatex: '配方得 $y = (x-1)^2 + 2$。',
    figureSvg: null,
    figureImageKey: 'mistakes/m1/crop.png',
    figureMode: 'image',
    topicIds: ['t1'],
    favorite: true,
    mastered: false,
    corrections: [],
    similarItems: [],
    normalizedText: '',
    embedding: null,
    embeddingSpace: '',
    createdAt: '2026-04-01T08:00:00Z',
    updatedAt: '2026-04-01T08:00:00Z',
    source: {
      batchId: 'b1',
      batchTitle: '期中数学班级阅卷',
      submissionId: 's1',
      submissionLabel: '张三',
      questionResultId: 'r2',
      questionNo: '15',
      page: 2,
    },
  },
  {
    id: 'm2',
    ownerId: 'u1',
    questionResultId: null,
    paperQuestionId: null,
    title: '勾股定理综合应用',
    stemLatex: '在直角三角形中，$a=3, b=4$，求斜边 $c$。',
    studentWrongLatex: '$c=6$',
    analysisLatex: '$c = \\sqrt{3^2+4^2} = 5$。',
    figureSvg: null,
    figureImageKey: null,
    figureMode: 'auto',
    topicIds: ['t2'],
    favorite: false,
    mastered: true,
    corrections: [],
    similarItems: [],
    normalizedText: '',
    embedding: null,
    embeddingSpace: '',
    createdAt: '2026-04-01T09:00:00Z',
    updatedAt: '2026-04-01T09:00:00Z',
    source: null,
  },
];

function renderApp(initialEntries: string[]) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createAppRouter(initialEntries);
  const view = render(
    <AppProviders client={client}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return { ...view, router };
}

describe('PR-C：跨页 URL SearchParams 上下文保留与半屏/窄屏自适应工作台', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.listBatches.mockResolvedValue(sampleBatches);
    mockApi.getBatch.mockResolvedValue(sampleBatchDetail);
    mockApi.getBatchStats.mockResolvedValue([]);
    mockApi.getSubmission.mockResolvedValue(sampleSubmissionDetail);
    mockApi.listClasses.mockResolvedValue(sampleClasses);
    mockApi.listClassStudents.mockResolvedValue([
      { id: 'stu1', username: 'zhang_san', role: 'student', disabled: false, prefs: { locale: 'zh-CN' }, createdAt: '2026-04-01T00:00:00Z' },
    ]);
    mockApi.listPapers.mockResolvedValue([samplePaper]);
    mockApi.listPoolQuestions.mockResolvedValue({ items: [], total: 0 });
    mockApi.getPaper.mockResolvedValue(samplePaper);
    mockApi.listProviders.mockResolvedValue([{ id: 'prov1', ownerId: 'u1', name: 'OpenAI', shared: true }]);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.listTopics.mockResolvedValue(sampleTopics);
    mockApi.listMistakes.mockResolvedValue(sampleMistakes);
    mockApi.searchMistakes.mockResolvedValue(sampleMistakes);
    mockApi.searchQuestions.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('照片只识别一次，编辑后重搜保留班级且识别文本不写入 URL', async () => {
    mockApi.recognizeQuestion.mockResolvedValueOnce({
      question: { title: '函数练习', stemLatex: 'x²', knowledgePoints: ['函数'] },
    });
    const page = renderApp(['/papers?tab=search&classId=c1']);
    const file = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'formula.png', { type: 'image/png' });
    fireEvent.change(await screen.findByLabelText('上传拍照搜题图片'), { target: { files: [file] } });
    const input = await screen.findByDisplayValue('函数练习 x² 函数');
    expect(mockApi.recognizeQuestion).toHaveBeenCalledWith(expect.objectContaining({ checkDuplicates: false }));
    fireEvent.change(input, { target: { value: 'x²+1' } });
    fireEvent.click(screen.getByRole('button', { name: '检索题库' }));
    await waitFor(() => expect(mockApi.searchQuestions).toHaveBeenCalledTimes(2));
    expect(mockApi.searchQuestions).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'x²+1' }));
    expect(mockApi.recognizeQuestion).toHaveBeenCalledOnce();
    expect(Object.fromEntries(new URLSearchParams(page.router.state.location.search))).toEqual({
      tab: 'search', classId: 'c1',
    });
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.change(input, { target: { value: '手动搜索' } });
    await waitFor(() => expect(new URLSearchParams(page.router.state.location.search).get('q')).toBe('手动搜索'));
  });

  it('BatchesPage：mode/status/q 同步 URL（replace 零污染历史栈）、默认省略、非法值回退且不误删 paperId 以外参数', async () => {
    const first = renderApp(['/batches']);
    expect(await screen.findByRole('link', { name: '期中数学班级阅卷' })).toBeInTheDocument();
    expect(screen.getByText('随堂自由直批')).toBeInTheDocument();
    expect(first.router.state.historyAction).toBe('POP');

    fireEvent.click(screen.getByRole('button', { name: /待复核 1/ }));
    await waitFor(() => expect(first.router.state.location.search).toBe('?status=review'));
    expect(first.router.state.historyAction).toBe('REPLACE');
    expect(screen.queryByText('随堂自由直批')).toBeNull();

    const searchInput = screen.getByPlaceholderText('搜索作业或班级');
    fireEvent.change(searchInput, { target: { value: '期中' } });
    fireEvent.click(screen.getByRole('button', { name: /在线作业 0/ }));
    await waitFor(() => {
      const sp = new URLSearchParams(first.router.state.location.search);
      expect(sp.get('mode')).toBe('assignment');
      expect(sp.get('q')).toBe('期中');
      expect(sp.has('status')).toBe(false);
    });
    expect(first.router.state.historyAction).toBe('REPLACE');
    expect(screen.queryByRole('article')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '清空搜索' }));
    expect(searchInput).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: /全部批次 2/ }));
    await waitFor(() => expect(first.router.state.location.search).toBe(''));
    first.unmount();

    for (const mode of ['free', 'upload']) {
      const legacy = renderApp(['/batches?mode=' + mode]);
      expect(await screen.findByText('随堂自由直批')).toBeInTheDocument();
      if (mode === 'free') expect(screen.queryByRole('link', { name: '期中数学班级阅卷' })).toBeNull();
      const all = screen.getByRole('button', { name: /全部批次 2/ });
      expect(all).toHaveAttribute('aria-pressed', 'false');
      fireEvent.click(all);
      await waitFor(() => expect(legacy.router.state.location.search).toBe(''));
      expect(all).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getAllByRole('article')).toHaveLength(2);
      legacy.unmount();
    }

    // 重载恢复：直接携带 ?mode=upload&status=review&q=期中
    const reloaded = renderApp(['/batches?mode=upload&status=review&q=%E6%9C%9F%E4%B8%AD']);
    expect(await screen.findByRole('link', { name: '期中数学班级阅卷' })).toBeInTheDocument();
    expect(screen.queryByText('随堂自由直批')).toBeNull();
    expect(screen.getByRole('button', { name: /待复核 1/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByPlaceholderText('搜索作业或班级')).toHaveValue('期中');
    reloaded.unmount();

    // 非法参数安全回退默认，且 paperId 预填消费时仅删除 paperId 不误删 mode
    const invalid = renderApp(['/batches?mode=illegal&status=bogus']);
    expect(await screen.findByRole('link', { name: '期中数学班级阅卷' })).toBeInTheDocument();
    expect(screen.getByText('随堂自由直批')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /全部批次 2/ })).toHaveAttribute('aria-pressed', 'true');
    invalid.unmount();

    const withPaperId = renderApp(['/batches?paperId=p1&mode=upload']);
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    await waitFor(() => {
      expect(withPaperId.router.state.location.search).toBe('?mode=upload');
    });
  });

  // @invariant HB-INV-BATCH-TABS
  it('BatchDetailPage：activeTab 同步 ?tab=stats（默认 submissions 省略），重载恢复且非法值回退', async () => {
    const first = renderApp(['/batches/b1']);
    expect(await screen.findByText('期中数学班级阅卷')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /逐题分析与讲评/ }));
    await waitFor(() => {
      expect(first.router.state.location.search).toBe('?tab=stats');
    });
    expect(first.router.state.historyAction).toBe('REPLACE');

    fireEvent.click(screen.getByRole('button', { name: /答卷与成绩/ }));
    await waitFor(() => {
      expect(first.router.state.location.search).toBe('');
    });
    first.unmount();

    // 重载恢复 stats
    const reloaded = renderApp(['/batches/b1?tab=stats']);
    expect(await screen.findByRole('button', { name: /逐题分析与讲评/ })).toHaveAttribute('aria-pressed', 'true');
    reloaded.unmount();

    // 非法 tab 安全回退 submissions
    const invalid = renderApp(['/batches/b1?tab=matrix']);
    expect(await screen.findByRole('button', { name: /答卷与成绩/ })).toHaveAttribute('aria-pressed', 'true');
  });

  it('SubmissionGradePage：?filter=needs_review|lost 同步与重载恢复，与 ?resultId=&page= 深链完全共存', async () => {
    // 1. 普通进入并切换筛选
    const first = renderApp(['/batches/b1/submissions/s1']);
    expect(await screen.findByText('第 14 题')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: '整卷列表' }));
    expect(screen.getByText('第 15 题')).toBeInTheDocument();
    expect(screen.getByText('第 16 题')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /存疑（1）/ }));
    await waitFor(() => {
      expect(first.router.state.location.search).toBe('?filter=needs_review');
    });
    expect(first.router.state.historyAction).toBe('REPLACE');
    expect(screen.getByText('第 14 题')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText('第 15 题')).toBeNull();
    });

    fireEvent.click(screen.getByRole('button', { name: /失分（1）/ }));
    await waitFor(() => {
      expect(first.router.state.location.search).toBe('?filter=lost');
    });
    expect(await screen.findByText('第 15 题')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText('第 16 题')).toBeNull();
    });

    fireEvent.click(screen.getByRole('button', { name: /全部（3）/ }));
    await waitFor(() => {
      expect(first.router.state.location.search).toBe('');
    });
    first.unmount();

    // 2. 重载 ?filter=lost 与非法 ?filter=bad
    const reloadedLost = renderApp(['/batches/b1/submissions/s1?filter=lost']);
    expect(await screen.findByText('第 15 题')).toBeInTheDocument();
    expect(screen.queryByText('第 14 题')).toBeNull();
    expect(screen.queryByText('第 16 题')).toBeNull();
    reloadedLost.unmount();

    const invalidFilter = renderApp(['/batches/b1/submissions/s1?filter=invalid_val']);
    expect(await screen.findByText('第 14 题')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: '整卷列表' }));
    expect(screen.getByText('第 15 题')).toBeInTheDocument();
    expect(screen.getByText('第 16 题')).toBeInTheDocument();
    invalidFilter.unmount();

    // 3. 与 PR #18 ?resultId=r2&page=2 深链共存：深链进入切回 all 使 r2 可见且保留 resultId/page；随后切 filter 也不误删 resultId/page
    const deepLinked = renderApp(['/batches/b1/submissions/s1?resultId=r2&page=2&filter=needs_review']);
    expect(await screen.findByText('第 15 题')).toBeInTheDocument();
    expect(await screen.findByAltText('原卷第 2 页')).toBeInTheDocument();
    await waitFor(() => {
      const sp = new URLSearchParams(deepLinked.router.state.location.search);
      expect(sp.get('resultId')).toBe('r2');
      expect(sp.get('page')).toBe('2');
      expect(sp.get('filter')).toBeNull();
    });

    fireEvent.click(screen.getByRole('button', { name: /存疑（1）/ }));
    await waitFor(() => {
      const sp = new URLSearchParams(deepLinked.router.state.location.search);
      expect(sp.get('resultId')).toBe('r2');
      expect(sp.get('page')).toBe('2');
      expect(sp.get('filter')).toBe('needs_review');
    });
    expect(screen.getByText('第 14 题')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText('第 15 题')).toBeNull();
    });
  });

  it.each([
    ['/batches/b1', '关联结构化试卷'],
    ['/batches/b1/submissions/s1', '关联题库试卷'],
  ])('%s 无可关联试卷时可直接前往试卷库上传', async (path, trigger) => {
    mockApi.getBatch.mockResolvedValue({ ...sampleBatchDetail, paperId: null, paper: null });
    mockApi.getSubmission.mockResolvedValue({ ...sampleSubmissionDetail, answerSheetWarning: '缺少原题题干' });
    mockApi.listPapers.mockResolvedValue([]);
    const { router } = renderApp([path]);

    if (path === '/batches/b1') {
      const moreBtn = await screen.findByRole('button', { name: '更多批次操作' });
      fireEvent.keyDown(moreBtn, { key: 'Enter' });
      fireEvent.click(await screen.findByRole('menuitem', { name: trigger }));
    } else {
      fireEvent.click(await screen.findByRole('button', { name: trigger }));
    }
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.click(await dialog.findByRole('button', { name: '前往试卷库' }));

    expect(await screen.findByRole('button', { name: '上传第一份试卷' })).toBeEnabled();
    expect(router.state.location).toMatchObject({ pathname: '/papers', search: '?tab=papers' });
    expect(router.state.historyAction).toBe('PUSH');
  });

  it('PapersPage：tab 与搜索词 q 同步 URL、单一混合搜索、重载恢复且非法 tab 安全回退', async () => {
    const first = renderApp(['/papers?tab=papers']);
    expect(await screen.findByText('八年级期中试卷')).toBeInTheDocument();

    // 已彻底移除三档工程搜索模式切换器
    expect(screen.queryByRole('group', { name: /检索模式/ })).toBeNull();
    expect(screen.queryByText(/本地免配置向量/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '题干/图片查重' }));
    await waitFor(() => {
      expect(first.router.state.location.search).toBe('?tab=search');
    });
    expect(first.router.state.historyAction).toBe('REPLACE');

    const input = screen.getByPlaceholderText('搜索题干、公式片段或考点…');
    fireEvent.change(input, { target: { value: '二次根式' } });
    await waitFor(() => {
      const sp = new URLSearchParams(first.router.state.location.search);
      expect(sp.get('tab')).toBe('search');
      expect(sp.get('q')).toBe('二次根式');
    });

    // 单一混合搜索提交直连 mode='hybrid'，展示命中程度且重新搜索重置焦点至第 1 题
    mockApi.searchQuestions
      .mockResolvedValueOnce([
        {
          id: 'pq-hit-1',
          paperId: 'p1',
          ownerId: 'u1',
          orderIndex: 0,
          no: '8',
          kind: 'written',
          maxScore: 6,
          stemLatex: '化简二次根式 $\\sqrt{12}$',
          optionsJson: [],
          answerLatex: '$2\\sqrt{3}$',
          analysisLatex: '',
          figureSvg: null,
          figureTikz: null,
          figureCaption: null,
          figureImageKey: null,
          figureMode: 'auto',
          knowledgePoints: ['二次根式'],
          rubric: [],
          normalizedText: '',
          embedding: null,
          embeddingSpace: '',
          createdAt: '2026-04-01T00:00:00Z',
          updatedAt: '2026-04-01T00:00:00Z',
          matchMeta: { score: 94, tier: 'exact', label: '精准命中', channels: ['keyword'], matchedTerms: ['二次根式'] },
        },
        {
          id: 'pq-hit-2',
          paperId: 'p1',
          ownerId: 'u1',
          orderIndex: 1,
          no: '9',
          kind: 'written',
          maxScore: 6,
          stemLatex: '计算 $\\sqrt{18} - \\sqrt{8}$',
          optionsJson: [],
          answerLatex: '$\\sqrt{2}$',
          analysisLatex: '',
          figureSvg: null,
          figureTikz: null,
          figureCaption: null,
          figureImageKey: null,
          figureMode: 'auto',
          knowledgePoints: ['二次根式'],
          rubric: [],
          normalizedText: '',
          embedding: null,
          embeddingSpace: '',
          createdAt: '2026-04-01T00:00:00Z',
          updatedAt: '2026-04-01T00:00:00Z',
          matchMeta: { score: 78, tier: 'high', label: '高度相关', channels: ['semantic'], matchedTerms: [] },
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'pq-hit-1',
          paperId: 'p1',
          ownerId: 'u1',
          orderIndex: 0,
          no: '8',
          kind: 'written',
          maxScore: 6,
          stemLatex: '化简二次根式 $\\sqrt{12}$',
          optionsJson: [],
          answerLatex: '$2\\sqrt{3}$',
          analysisLatex: '',
          figureSvg: null,
          figureTikz: null,
          figureCaption: null,
          figureImageKey: null,
          figureMode: 'auto',
          knowledgePoints: ['二次根式'],
          rubric: [],
          normalizedText: '',
          embedding: null,
          embeddingSpace: '',
          createdAt: '2026-04-01T00:00:00Z',
          updatedAt: '2026-04-01T00:00:00Z',
          matchMeta: { score: 94, tier: 'exact', label: '精准命中', channels: ['keyword'], matchedTerms: ['二次根式'] },
        },
      ]);
    fireEvent.click(screen.getByRole('button', { name: '检索题库' }));
    expect(await screen.findByText('精准命中 94%')).toBeInTheDocument();
    expect(mockApi.searchQuestions).toHaveBeenCalledWith(
      expect.objectContaining({ q: '二次根式', mode: 'hybrid' }),
    );
    const secondCard = document.querySelector('[data-question-id="pq-hit-2"]') as HTMLElement;
    fireEvent.click(secondCard);
    expect(secondCard).toHaveAttribute('data-focused', 'true');
    // 语义化选中按钮（非 <article tabIndex=0>），且内部「打开原卷」按钮键盘 Enter 不被容器 preventDefault 劫持
    expect(secondCard.tagName).toBe('LI');
    expect(secondCard).not.toHaveAttribute('tabindex');
    const selectBtn = within(secondCard).getByRole('button', { name: '选中第 9 题' });
    expect(selectBtn).toHaveAttribute('aria-current', 'true');
    const openOriginBtn = within(secondCard).getByRole('button', { name: /打开原卷/ });
    const enterNotPrevented = fireEvent.keyDown(openOriginBtn, { key: 'Enter' });
    expect(enterNotPrevented).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '检索题库' }));
    await waitFor(() => {
      const firstCard = document.querySelector('[data-question-id="pq-hit-1"]') as HTMLElement;
      expect(firstCard).toHaveAttribute('data-focused', 'true');
    });
    first.unmount();

    // 重载恢复 tab=search 与 q，且挂载时自动触发一次混合检索（不留空屏）
    mockApi.searchQuestions.mockClear();
    mockApi.searchQuestions.mockResolvedValueOnce([
      {
        id: 'pq-hit-reload',
        paperId: 'p1',
        ownerId: 'u1',
        orderIndex: 0,
        no: '8',
        kind: 'written',
        maxScore: 6,
        stemLatex: '化简二次根式 $\\sqrt{12}$',
        optionsJson: [],
        answerLatex: '$2\\sqrt{3}$',
        analysisLatex: '',
        figureSvg: null,
        figureTikz: null,
        figureCaption: null,
        figureImageKey: null,
        figureMode: 'auto',
        knowledgePoints: ['二次根式'],
        rubric: [],
        normalizedText: '',
        embedding: null,
        embeddingSpace: '',
        createdAt: '2026-04-01T00:00:00Z',
        updatedAt: '2026-04-01T00:00:00Z',
        matchMeta: { score: 92, tier: 'exact', label: '精准命中', channels: ['keyword'], matchedTerms: ['二次根式'] },
      },
    ]);
    const reloaded = renderApp(['/papers?tab=search&q=%E4%BA%8C%E6%AC%A1%E6%A0%B9%E5%BC%8F']);
    expect(await screen.findByPlaceholderText('搜索题干、公式片段或考点…')).toHaveValue('二次根式');
    expect(screen.getByRole('heading', { name: '试卷查重' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '试卷' })).toHaveAttribute('aria-current', 'page');
    await waitFor(() => {
      expect(mockApi.searchQuestions).toHaveBeenCalledWith(
        expect.objectContaining({ q: '二次根式', mode: 'hybrid' }),
      );
    });
    expect(await screen.findByText('精准命中 92%')).toBeInTheDocument();
    expect(mockApi.searchQuestions).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '返回试卷' }));
    expect(await screen.findByRole('heading', { name: '试卷' })).toBeInTheDocument();
    expect(await screen.findByText('八年级期中试卷')).toBeInTheDocument();
    expect(new URLSearchParams(reloaded.router.state.location.search).get('tab')).toBe('papers');
    expect(reloaded.router.state.historyAction).toBe('REPLACE');

    fireEvent.click(screen.getByRole('button', { name: '题干/图片查重' }));
    expect(await screen.findByRole('heading', { name: '试卷查重' })).toBeInTheDocument();
    const params = new URLSearchParams(reloaded.router.state.location.search);
    expect(params.get('tab')).toBe('search');
    expect(params.get('q')).toBe('二次根式');
    expect(await screen.findByText('精准命中 92%')).toBeInTheDocument();
    expect(mockApi.searchQuestions).toHaveBeenCalledTimes(1);
    reloaded.unmount();

    // 非法 tab 回退题库
    const invalid = renderApp(['/papers?tab=bogus']);
    expect(await screen.findByRole('heading', { name: '题库' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '题库' })).toHaveAttribute('aria-current', 'page');
    invalid.unmount();
  });

  it('MistakesPage：URL 筛选参数读写/回退/重载恢复，以及窄屏列表/详情切换交互', async () => {
    const first = renderApp(['/mistakes']);
    expect(await screen.findByRole('heading', { name: sampleMistakes[0].title })).toBeInTheDocument();

    // 窄屏初始为 list 视图，点击错题切入 detail 并提供「返回错题列表」按钮
    const rootEl = document.querySelector('[data-narrow-pane]');
    expect(rootEl).toHaveAttribute('data-narrow-pane', 'list');
    expect(document.querySelector('[data-slot="mistakes-detail-pane"]')?.className).toContain('hidden lg:block');

    const list = screen.getByRole('list', { name: '错题列表' });
    fireEvent.click(within(list).getByRole('button', { name: sampleMistakes[1].title }));
    expect(rootEl).toHaveAttribute('data-narrow-pane', 'detail');
    expect(document.querySelector('[data-slot="mistakes-list-pane"]')?.className).toContain('hidden lg:flex');
    expect(document.querySelector('[data-slot="mistakes-detail-pane"]')?.className).toContain('block');

    fireEvent.click(screen.getByRole('button', { name: '返回错题列表' }));
    expect(rootEl).toHaveAttribute('data-narrow-pane', 'list');

    // URL 参数同步：sort + fav + topic + q（已移除学生个人刷题 mastered 控件与工程 mode 切换）
    expect(screen.queryByRole('button', { name: '待攻克' })).toBeNull();
    expect(screen.queryByRole('button', { name: /智能语义/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '最新归集' }));
    fireEvent.click(screen.getByRole('button', { name: '★ 收藏' }));
    fireEvent.click(screen.getByRole('button', { name: '二次函数' }));
    await waitFor(() => {
      const sp = new URLSearchParams(first.router.state.location.search);
      expect(sp.get('sort')).toBe('latest');
      expect(sp.get('fav')).toBe('1');
      expect(sp.get('topic')).toBe('t1');
    });
    expect(first.router.state.historyAction).toBe('REPLACE');

    // @invariant HB-INV-SHIFTLEFT-CONTRACTS
    // 点击「全部专题」仅清空 topic，保留 fav 与 sort（修复误清收藏筛选）
    fireEvent.click(screen.getByRole('button', { name: '全部专题' }));
    await waitFor(() => {
      const sp = new URLSearchParams(first.router.state.location.search);
      expect(sp.get('topic')).toBeNull();
      expect(sp.get('fav')).toBe('1');
      expect(sp.get('sort')).toBe('latest');
    });

    // 单一混合搜索提交写入 q
    fireEvent.change(screen.getByPlaceholderText('搜索题干、公式片段或考点…'), { target: { value: '抛物线' } });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    await waitFor(() => {
      const sp = new URLSearchParams(first.router.state.location.search);
      expect(sp.get('q')).toBe('抛物线');
    });
    first.unmount();

    // 重载恢复全套筛选条件并统一走混合检索 searchMistakes
    mockApi.searchMistakes.mockClear();
    mockApi.searchMistakes.mockResolvedValueOnce(sampleMistakes);
    const reloaded = renderApp(['/mistakes?sort=latest&fav=1&topic=t1&q=%E6%8A%9B%E7%89%A9%E7%BA%BF']);
    expect(await screen.findByRole('button', { name: '最新归集' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByPlaceholderText('搜索题干、公式片段或考点…')).toHaveValue('抛物线');
    await waitFor(() => {
      expect(mockApi.searchMistakes).toHaveBeenCalledWith(
        expect.objectContaining({
          q: '抛物线',
          mode: 'hybrid',
          topicId: 't1',
          favorite: true,
        }),
      );
    });
    reloaded.unmount();

    // 非法参数安全回退默认，且不存在的 topicId 加载完毕后自动清理
    const invalid = renderApp(['/mistakes?sort=invalid&fav=yes&topic=ghost_topic']);
    expect(await screen.findByRole('button', { name: '高频优先' })).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => {
      const sp = new URLSearchParams(invalid.router.state.location.search);
      expect(sp.get('topic')).toBeNull();
    });
  });

  it('PaperEditorPage：窄屏「原卷对照 / 题目编辑」分段切换可用，且题单按钮具备 aria-current 语义', async () => {
    renderApp(['/papers/p1']);
    expect(await screen.findByText('八年级期中试卷')).toBeInTheDocument();

    const switcher = document.querySelector('[data-slot="paper-narrow-switcher"]');
    expect(switcher).not.toBeNull();
    expect(switcher?.className).toContain('lg:hidden');

    const rootEl = document.querySelector('[data-narrow-pane]');
    expect(rootEl).toHaveAttribute('data-narrow-pane', 'editor');

    // 题单按钮 aria-current 语义
    const q1Btn = screen.getByRole('button', { name: /第 1 题/ });
    const q2Btn = screen.getByRole('button', { name: /第 2 题/ });
    expect(q1Btn).toHaveAttribute('aria-current', 'true');
    expect(q2Btn).not.toHaveAttribute('aria-current');

    fireEvent.click(q2Btn);
    await waitFor(() => {
      expect(q2Btn).toHaveAttribute('aria-current', 'true');
      expect(q1Btn).not.toHaveAttribute('aria-current');
    });

    // 窄屏切到「原卷对照」后，通过 Group 精准控制外层 [data-panel] 显隐，不留 34%/66% 空白分栏
    const splitGroup = document.querySelector('[data-slot="paper-split-group"]');
    expect(splitGroup?.className).toContain('max-lg:[&>#paper-viewer]:!hidden');

    fireEvent.click(screen.getByRole('button', { name: /原卷对照/ }));
    expect(rootEl).toHaveAttribute('data-narrow-pane', 'viewer');
    expect(splitGroup?.className).toContain('max-lg:[&>#paper-editor]:!hidden');
    expect(splitGroup?.className).toContain('max-lg:[&>#paper-viewer]:!flex');

    // 切回「题目编辑」
    fireEvent.click(screen.getByRole('button', { name: '题目编辑' }));
    expect(rootEl).toHaveAttribute('data-narrow-pane', 'editor');
    expect(splitGroup?.className).toContain('max-lg:[&>#paper-viewer]:!hidden');
    expect(splitGroup?.className).toContain('max-lg:[&>#paper-editor]:!flex');
  });

  it('ClassesPage：移除孤立左侧栏，采用水平班级切换标签栏且具备 aria-current 语义与 URL 同步', async () => {
    const view = renderApp(['/classes']);
    expect(await screen.findByRole('heading', { name: '八年级 1 班' })).toBeInTheDocument();

    // 不再存在孤立的左侧 <aside>
    expect(document.querySelector('aside')).toBeNull();
    const switcher = document.querySelector('[data-slot="class-switcher-bar"]') as HTMLElement;
    expect(switcher).not.toBeNull();

    const class1Btn = within(switcher).getByRole('button', { name: /八年级 1 班/ });
    const class2Btn = within(switcher).getByRole('button', { name: /八年级 2 班/ });
    expect(class1Btn).toHaveAttribute('aria-current', 'true');
    expect(class2Btn).not.toHaveAttribute('aria-current');

    // 点击班级 2 切换激活标签与 URL 参数
    fireEvent.click(class2Btn);
    await waitFor(() => {
      expect(class2Btn).toHaveAttribute('aria-current', 'true');
      expect(class1Btn).not.toHaveAttribute('aria-current');
      expect(screen.getByRole('heading', { name: '八年级 2 班' })).toBeInTheDocument();
      expect(view.router.state.location.search).toBe('?classId=c2');
    });
  });
});
