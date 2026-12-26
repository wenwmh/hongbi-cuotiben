import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RouterProvider } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import type { MistakeView, PaperDetail, Topic } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';
import { Sheet, SheetContent } from '@/components/ui/sheet';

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

  it('SheetContent 关闭按钮命中区升级为 h-8 w-8（32px，与 DialogContent 一致）', () => {
    render(
      <Sheet open onOpenChange={() => {}}>
        <SheetContent title="测试抽屉">
          <div>内容</div>
        </SheetContent>
      </Sheet>,
    );
    const closeBtn = screen.getByRole('button', { name: '关闭抽屉' });
    expect(closeBtn.className).toContain('h-8');
    expect(closeBtn.className).toContain('w-8');
  });
});
