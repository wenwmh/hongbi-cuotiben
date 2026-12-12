import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type {
  BatchDetail,
  Paper,
  PaperDetail,
  PoolQuestionView,
  SubmissionDetail,
  User,
} from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { QuestionFigure } from '@/components/QuestionFigure';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';
import { PageViewer } from '@/components/PageViewer';
import { PapersPage } from '@/features/papers/PapersPage';
import { PaperEditorPage } from '@/features/papers/PaperEditorPage';
import { BatchLayout } from '@/features/batches/BatchLayout';
import { BatchDetailPage } from '@/features/batches/BatchDetailPage';
import { SubmissionGradePage } from '@/features/batches/SubmissionGradePage';
import { MistakesPage } from '@/features/mistakes/MistakesPage';
import { StudentMistakesPage } from '@/features/student/StudentMistakesPage';
import type { EnrichedMistakeView } from '@/lib/api';
import type { EnrichedStudentMistakeView } from '@/lib/studentApi';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listPapers: vi.fn(),
  getPaper: vi.fn(),
  updatePaperQuestion: vi.fn(),
  listPromptTemplates: vi.fn(),
  listPoolQuestions: vi.fn(),
  verifyPoolQuestion: vi.fn(),
  createPoolQuestion: vi.fn(),
  updatePoolQuestion: vi.fn(),
  deletePoolQuestion: vi.fn(),
  assemblePaper: vi.fn(),
  redrawPoolQuestionFigure: vi.fn(),
  redrawPaperQuestionFigure: vi.fn(),
  recropResultSlice: vi.fn(),
  getBatch: vi.fn(),
  getBatchStats: vi.fn(),
  getSubmission: vi.fn(),
  listClasses: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
  paperPageUrl: vi.fn((pid: string, page: number) => `/api/papers/${pid}/pages/${page}`),
  paperQuestionFigureUrl: vi.fn((pid: string, qid: string) => `/api/papers/${pid}/questions/${qid}/figure`),
  poolQuestionFigureUrl: vi.fn((qid: string) => `/api/questions/${qid}/figure`),
  mistakeFigureUrl: vi.fn((mid: string) => `/api/mistakes/${mid}/figure`),
  submissionPageUrl: vi.fn((sid: string, page: number) => `/api/submissions/${sid}/pages/${page}`),
  submissionPdfUrl: vi.fn((sid: string) => `/api/submissions/${sid}/export.pdf`),
  resultSliceUrl: vi.fn((rid: string) => `/api/results/${rid}/slice`),
  getLastUndoToken: vi.fn(() => null),
}));

const mockStudentApi = vi.hoisted(() => ({
  listMyMistakes: vi.fn(),
  patchMyMistake: vi.fn(),
  addMyMistakeCorrection: vi.fn(),
  myMistakeFigureUrl: vi.fn((id: string) => `/api/student/mistakes/${id}/figure`),
  myCorrectionImageUrl: vi.fn((id: string, idx: number) => `/api/student/mistakes/${id}/corrections/${idx}/image`),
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

vi.mock('@/lib/studentApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/studentApi')>();
  return {
    ...actual,
    studentApi: {
      ...actual.studentApi,
      ...mockStudentApi,
    },
  };
});

vi.mock('@/lib/assignmentsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/assignmentsApi')>();
  return {
    ...actual,
    assignmentsApi: {
      ...actual.assignmentsApi,
      listAssignments: vi.fn().mockResolvedValue([]),
      getAssignment: vi.fn().mockResolvedValue(null),
    },
  };
});

vi.mock('@/lib/sse', () => ({
  connectSse: vi.fn(() => ({ close: vi.fn() })),
  useBatchEvents: vi.fn(() => ({ connection: 'connected' })),
  usePaperEvents: vi.fn(() => ({ connection: 'connected' })),
}));

const geoSvg =
  '<svg viewBox="0 0 240 160"><polygon points="30,130 210,130 120,25" fill="none" stroke="#16324F" stroke-width="2"/><text x="116" y="20">A</text></svg>';

const redrawnSvg =
  '<svg viewBox="0 0 240 160"><rect x="40" y="30" width="160" height="100" fill="none" stroke="#16324F" stroke-width="2"/><text x="110" y="85">REDRAWN</text></svg>';

const sampleTeacher: User = {
  id: 'u-t1',
  username: 'math_teacher',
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

const samplePoolGeometry: PoolQuestionView = {
  id: 'pool-q-21',
  ownerId: 'u-t1',
  poolStatus: 'candidate',
  subject: '数学',
  kind: 'written',
  defaultMaxScore: 6,
  stemLatex: '如图，在 $\\triangle ABC$ 中，$AB = AC$，点 $D$ 是 $BC$ 中点。',
  optionsJson: [],
  structuredOptions: [],
  optionLayout: 'auto',
  parts: [
    {
      id: 'part-1',
      partNo: '(1)',
      kind: 'written',
      maxScore: 3,
      stemLatex: '求证：$AD \\perp BC$。',
      structuredOptions: [],
      optionLayout: 'auto',
      answerLatex: '由三线合一得 $AD \\perp BC$',
      analysisLatex: '',
      rubric: [],
      figureSvg: null,
      figureImageKey: null,
    },
    {
      id: 'part-2',
      partNo: '(2)',
      kind: 'written',
      maxScore: 3,
      stemLatex: '若 $AB = 5, BC = 6$，求 $AD$ 的长。',
      structuredOptions: [],
      optionLayout: 'auto',
      answerLatex: '$AD = 4$',
      analysisLatex: '',
      rubric: [],
      figureSvg: null,
      figureImageKey: null,
    },
  ],
  answerLatex: '(1) 见证明；(2) 4',
  analysisLatex: '利用等腰三角形三线合一与勾股定理。',
  answerSource: 'ai_generated',
  figureKind: 'geometry',
  diagramSpec: null,
  figureSvg: geoSvg,
  figureTikz: null,
  figureCaption: '图 21',
  figureImageKey: 'questions/pool-q-21/orig.jpg',
  figureMode: 'auto',
  knowledgePoints: ['等腰三角形', '勾股定理'],
  rubric: [],
  contentFingerprint: 'fp-21',
  variantOfId: null,
  usageCount: 2,
  normalizedText: '',
  embedding: null,
  embeddingSpace: '',
  createdAt: '2026-04-05T00:00:00.000Z',
  updatedAt: '2026-04-05T00:00:00.000Z',
};

const samplePoolGraphicChoice: PoolQuestionView = {
  id: 'pool-q-2',
  ownerId: 'u-t1',
  poolStatus: 'verified',
  subject: '数学',
  kind: 'choice',
  defaultMaxScore: 3,
  stemLatex: '下列二十四节气标识图案中，是轴对称图形的是（ ）',
  optionsJson: [],
  structuredOptions: [],
  optionLayout: 'in_stem_figure',
  parts: [],
  answerLatex: 'C',
  analysisLatex: '观察对称轴可知选 C。',
  answerSource: 'official',
  figureKind: 'illustration',
  diagramSpec: null,
  figureSvg: null,
  figureTikz: null,
  figureCaption: '二十四节气选项图',
  figureImageKey: 'questions/pool-q-2/solar-terms.jpg',
  figureMode: 'auto',
  knowledgePoints: ['轴对称图形'],
  rubric: [],
  contentFingerprint: 'fp-2',
  variantOfId: null,
  usageCount: 1,
  normalizedText: '',
  embedding: null,
  embeddingSpace: '',
  createdAt: '2026-04-05T00:00:00.000Z',
  updatedAt: '2026-04-05T00:00:00.000Z',
};

const assembledPaper: Paper = {
  id: 'paper-assembled-1',
  ownerId: 'u-t1',
  title: '八年级数学巩固卷',
  subject: '数学',
  sourceKind: 'library',
  promptTemplateId: null,
  sourceFiles: [],
  answerFiles: [],
  status: 'done',
  pageCount: 0,
  progressText: '已从题池组卷',
  error: null,
  fullLatex: '',
  createdAt: '2026-04-06T00:00:00.000Z',
  updatedAt: '2026-04-06T00:00:00.000Z',
};

const sampleCompositePaperDetail: PaperDetail = {
  ...assembledPaper,
  id: 'paper-comp-1',
  title: '八年级期中试卷',
  pageCount: 1,
  questions: [
    {
      id: 'pq-21',
      paperId: 'paper-comp-1',
      questionId: 'pool-q-21',
      ownerId: 'u-t1',
      orderIndex: 0,
      no: '21',
      kind: 'written',
      maxScore: 6,
      stemLatex: samplePoolGeometry.stemLatex,
      optionsJson: [],
      structuredOptions: [],
      optionLayout: 'auto',
      parts: samplePoolGeometry.parts,
      answerLatex: samplePoolGeometry.answerLatex,
      analysisLatex: samplePoolGeometry.analysisLatex,
      answerSource: 'ai_generated',
      figureKind: 'geometry',
      diagramSpec: null,
      figureSvg: geoSvg,
      figureTikz: null,
      figureCaption: '图 21',
      figureImageKey: 'papers/paper-comp-1/figures/21.jpg',
      figureMode: 'auto',
      knowledgePoints: ['等腰三角形', '勾股定理'],
      rubric: [],
      normalizedText: '',
      embedding: null,
      embeddingSpace: '',
      createdAt: '2026-04-06T00:00:00.000Z',
      updatedAt: '2026-04-06T00:00:00.000Z',
    },
    {
      id: 'pq-2',
      paperId: 'paper-comp-1',
      questionId: 'pool-q-2',
      ownerId: 'u-t1',
      orderIndex: 1,
      no: '2',
      kind: 'choice',
      maxScore: 3,
      stemLatex: samplePoolGraphicChoice.stemLatex,
      optionsJson: [],
      structuredOptions: [],
      optionLayout: 'in_stem_figure',
      parts: [],
      answerLatex: 'C',
      analysisLatex: '选 C',
      answerSource: 'official',
      figureKind: 'illustration',
      diagramSpec: null,
      figureSvg: null,
      figureTikz: null,
      figureCaption: '二十四节气选项图',
      figureImageKey: 'papers/paper-comp-1/figures/2.jpg',
      figureMode: 'auto',
      knowledgePoints: ['轴对称图形'],
      rubric: [],
      normalizedText: '',
      embedding: null,
      embeddingSpace: '',
      createdAt: '2026-04-06T00:00:00.000Z',
      updatedAt: '2026-04-06T00:00:00.000Z',
    },
  ],
};

function renderWithProviders(ui: React.ReactNode, initialEntries = ['/']) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <AppProviders client={client}>{ui}</AppProviders>
    </MemoryRouter>,
  );
}

describe('Item #67 PR 4/4：独立题池组卷、复合题/图形选项/矢量重绘与双端切片闭环', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.listPapers.mockResolvedValue([assembledPaper]);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listTopics.mockResolvedValue([]);
    mockApi.listPoolQuestions.mockResolvedValue({
      items: [samplePoolGeometry, samplePoolGraphicChoice],
      total: 2,
    });
    mockApi.verifyPoolQuestion.mockResolvedValue({
      ...samplePoolGeometry,
      poolStatus: 'verified',
    });
    mockApi.assemblePaper.mockResolvedValue({
      paper: assembledPaper,
      questions: sampleCompositePaperDetail.questions,
    });
    mockApi.getPaper.mockResolvedValue(sampleCompositePaperDetail);
    mockApi.updatePaperQuestion.mockImplementation(async (qid: string, body: Record<string, unknown>) => {
      const orig = sampleCompositePaperDetail.questions.find((q) => q.id === qid) ?? sampleCompositePaperDetail.questions[0];
      return { ...orig, ...body };
    });
    mockApi.updatePoolQuestion.mockResolvedValue({
      question: { ...samplePoolGeometry, id: 'pool-q-21-fork' },
      forked: true,
      sourceQuestionId: 'pool-q-21',
    });
    mockApi.redrawPaperQuestionFigure.mockResolvedValue({
      ...sampleCompositePaperDetail.questions[0],
      figureSvg: redrawnSvg,
      figureKind: 'geometry',
      figureMode: 'svg',
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('QuestionFigure：数理图（geometry）在 auto 模式下默认优先高清矢量 SVG 且可随时切换原图；实景插图（illustration）默认原图', () => {
    const { rerender } = renderWithProviders(
      <QuestionFigure
        imageUrl="/api/questions/pool-q-21/figure"
        svg={geoSvg}
        mode="auto"
        figureKind="geometry"
        caption="几何矢量图"
      />,
    );

    const figBox = document.querySelector('[data-slot="question-figure"]');
    expect(figBox).toHaveAttribute('data-figure-kind', 'svg');
    expect(figBox?.querySelector('svg')).toBeInTheDocument();

    // 即使未传 onModeChange 也可点击「原图」拨片随时核对原卷原图
    fireEvent.click(screen.getByRole('button', { name: '原图' }));
    expect(document.querySelector('[data-slot="question-figure"]')).toHaveAttribute('data-figure-kind', 'image');
    expect(screen.getByRole('img', { name: '几何矢量图' })).toBeInTheDocument();

    // illustration 类型在 auto 模式下默认走原图
    rerender(
      <MemoryRouter>
        <AppProviders client={new QueryClient()}>
          <QuestionFigure
            imageUrl="/api/questions/pool-q-2/figure"
            svg={geoSvg}
            mode="auto"
            figureKind="illustration"
            caption="节气插图"
          />
        </AppProviders>
      </MemoryRouter>,
    );
    expect(document.querySelector('[data-slot="question-figure"]')).toHaveAttribute('data-figure-kind', 'image');
  });

  it('CompositeQuestionView：图形选择题（in_stem_figure 与空壳选项）绝不在图下方重复渲染空壳 A/B/C/D；复合题清晰分层呈现 (1)/(2)', () => {
    const { rerender } = renderWithProviders(
      <CompositeQuestionView
        stemLatex={samplePoolGraphicChoice.stemLatex}
        figureImageUrl="/api/questions/pool-q-2/figure"
        figureKind="illustration"
        optionLayout="in_stem_figure"
        optionsJson={['A.', 'B.', 'C.', 'D.']}
      />,
    );

    expect(document.querySelector('[data-slot="choice-options-list"]')).toBeNull();

    // 即使 optionLayout 为 auto，只要有配图且全部为空壳选项也不渲染
    rerender(
      <MemoryRouter>
        <AppProviders client={new QueryClient()}>
          <CompositeQuestionView
            stemLatex={samplePoolGraphicChoice.stemLatex}
            figureImageUrl="/api/questions/pool-q-2/figure"
            optionLayout="auto"
            optionsJson={['A.', 'B.', 'C.', 'D.']}
          />
        </AppProviders>
      </MemoryRouter>,
    );
    expect(document.querySelector('[data-slot="choice-options-list"]')).toBeNull();

    // 复合大题渲染母题 + (1)/(2) 小问
    rerender(
      <MemoryRouter>
        <AppProviders client={new QueryClient()}>
          <CompositeQuestionView
            stemLatex={samplePoolGeometry.stemLatex}
            figureSvg={geoSvg}
            figureKind="geometry"
            parts={samplePoolGeometry.parts}
            showPartAnswers
          />
        </AppProviders>
      </MemoryRouter>,
    );
    const partsEl = document.querySelector('[data-slot="composite-parts-list"]');
    expect(partsEl).toBeInTheDocument();
    expect(within(partsEl as HTMLElement).getByText('(1)')).toBeInTheDocument();
    expect(within(partsEl as HTMLElement).getByText('(2)')).toBeInTheDocument();
    expect(within(partsEl as HTMLElement).getAllByText('3分')).toHaveLength(2);
  });

  it('PapersPage 独立题池工作台：支持候选入池确认、勾选多题浮现普鲁士蓝组卷栏并调用 POST /api/papers/assemble 零拷贝组卷', async () => {
    renderWithProviders(
      <Routes>
        <Route path="/papers" element={<PapersPage />} />
        <Route path="/papers/:paperId" element={<div data-testid="assembled-paper-page">已跳转新卷</div>} />
      </Routes>,
      ['/papers?tab=pool'],
    );

    expect(await screen.findByText(/已被 2 份试卷引用/)).toBeInTheDocument();

    // 候选状态一键确认入池
    fireEvent.click(screen.getByRole('button', { name: /确认入池/ }));
    await waitFor(() => {
      expect(mockApi.verifyPoolQuestion).toHaveBeenCalledWith('pool-q-21');
    });

    // 勾选两道题 -> 底部组卷条显示 2 题 合计 9 分
    fireEvent.click(screen.getByRole('checkbox', { name: '勾选题目加入组卷篮 pool-q-21' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '勾选题目加入组卷篮 pool-q-2' }));

    const bar = await screen.findByText(/已选 2 题 · 合计 9 分/);
    expect(bar).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /一键组卷/ }));
    const titleInput = await screen.findByLabelText(/新试卷名称/);
    fireEvent.change(titleInput, { target: { value: '八年级几何专项巩固卷' } });
    fireEvent.click(screen.getByRole('button', { name: /生成标准试卷/ }));

    await waitFor(() => {
      expect(mockApi.assemblePaper).toHaveBeenCalledWith(
        expect.objectContaining({
          title: '八年级几何专项巩固卷',
          items: [
            expect.objectContaining({ questionId: 'pool-q-21', no: '1', maxScore: 6 }),
            expect.objectContaining({ questionId: 'pool-q-2', no: '2', maxScore: 3 }),
          ],
        }),
      );
    });
    expect(await screen.findByTestId('assembled-paper-page')).toBeInTheDocument();
  });

  it('PaperEditorPage：支持复合小问自动汇总分值、AI 拟答保存即确认、图形选项无空壳、AI 矢量重绘与独立变式题分支', async () => {
    renderWithProviders(
      <Routes>
        <Route path="/papers/:paperId" element={<PaperEditorPage />} />
      </Routes>,
      ['/papers/paper-comp-1'],
    );

    // 左侧大纲展示复合题的 2 问与 (1)/(2) 锚点
    expect(await screen.findByText('2问')).toBeInTheDocument();
    expect(screen.getByText('AI 拟答 · 保存即确认')).toBeInTheDocument();

    // 修改第 (2) 问分值 3 -> 5，母题总分自动变为 8
    const part2ScoreInput = screen.getByLabelText('小问 (2) 分值');
    fireEvent.change(part2ScoreInput, { target: { value: '5' } });
    expect(screen.getByLabelText(/母题总分/)).toHaveValue('8');

    // 保存本题：提交 parts[]、maxScore: 8 与 answerSource: 'teacher'
    fireEvent.click(screen.getByRole('button', { name: '保存本题' }));
    await waitFor(() => {
      expect(mockApi.updatePaperQuestion).toHaveBeenCalledWith(
        'pq-21',
        expect.objectContaining({
          maxScore: 8,
          answerSource: 'teacher',
          parts: expect.arrayContaining([
            expect.objectContaining({ partNo: '(1)', maxScore: 3 }),
            expect.objectContaining({ partNo: '(2)', maxScore: 5 }),
          ]),
        }),
      );
    });

    // AI 矢量重绘
    fireEvent.click(screen.getByRole('button', { name: /AI 矢量重绘/ }));
    const instInput = await screen.findByLabelText(/微调说明/);
    fireEvent.change(instInput, { target: { value: '标出中点 D 与垂足符号' } });
    fireEvent.click(screen.getByRole('button', { name: /开始矢量重绘/ }));
    await waitFor(() => {
      expect(mockApi.redrawPaperQuestionFigure).toHaveBeenCalledWith('paper-comp-1', 'pq-21', {
        figureKind: 'geometry',
        instructions: '标出中点 D 与垂足符号',
      });
    });

    // 切换到第 2 题（图形选择题）：右栏绝无空壳选项，且可点选 A/B/C/D 标准答案键
    fireEvent.click(screen.getByRole('button', { name: /第 2 题/ }));
    expect(await screen.findByText(/图形选项已直接包含在配图中/)).toBeInTheDocument();
    expect(document.querySelector('[data-slot="choice-options-list"]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'B' }));
    fireEvent.click(screen.getByRole('button', { name: '保存本题' }));
    await waitFor(() => {
      expect(mockApi.updatePaperQuestion).toHaveBeenCalledWith(
        'pq-2',
        expect.objectContaining({
          optionLayout: 'in_stem_figure',
          optionsJson: [],
          structuredOptions: [],
          answerLatex: 'B',
        }),
      );
    });
  });

  it('PageViewer 2D 框选 + SubmissionGradePage 分小问判分与作答切片重框 + BatchDetailPage 选项选率分布', async () => {
    const onSelectAnchor = vi.fn();
    const { unmount } = renderWithProviders(
      <PageViewer
        documentKey="sub-2d-1"
        imageUrl="/api/submissions/sub-2d-1/pages/1"
        page={1}
        totalPages={1}
        onPageChange={vi.fn()}
        onSelectAnchor={onSelectAnchor}
        answerRegions={[
          {
            id: 'res-21',
            regionIndex: 0,
            bbox: [100, 200, 820, 620],
            label: '第 21 题',
            kind: 'annotated_figure',
            selected: true,
          },
        ]}
      />,
    );

    const img = screen.getByRole('img', { name: '原卷第 1 页' });
    fireEvent.load(img);
    const regionBtn = await screen.findByRole('button', { name: '定位到第 21 题作答区' });
    fireEvent.click(regionBtn);
    expect(onSelectAnchor).toHaveBeenCalledWith('res-21');
    unmount();

    // SubmissionGradePage 展示分小问判分明细与学生原卷作答切片
    const sampleBatch: BatchDetail = {
      id: 'b-1',
      ownerId: 'u-t1',
      title: '八年级期中阅卷',
      classId: null,
      paperId: 'paper-comp-1',
      providerId: null,
      promptTemplateId: null,
      highRes: false,
      solveBeforeGrade: false,
      recheckMode: 'off',
      draftStandard: null,
      referenceText: '',
      referenceFiles: [],
      instructions: '',
      published: false,
      showAnswers: false,
      aiSummary: null,
      createdAt: '2026-04-06T00:00:00.000Z',
      paper: { id: 'paper-comp-1', title: '八年级期中试卷', subject: '数学', status: 'done' },
      submissions: [
        {
          id: 'sub-1',
          batchId: 'b-1',
          studentId: null,
          label: '林小羽',
          sourceFiles: [{ key: 'k1', mime: 'image/png', name: 'p1.png', bytes: 2048 }],
          status: 'done',
          totalScore: 4,
          maxScore: 6,
          needsReviewCount: 0,
          exportKey: null,
          exportDetailedKey: null,
          answerSheetWarning: null,
          pageCount: 1,
          progressText: '已完成',
          error: null,
          createdAt: '2026-04-06T00:00:00.000Z',
          updatedAt: '2026-04-06T00:00:00.000Z',
        },
      ],
    };
    const sampleSub: SubmissionDetail = {
      ...sampleBatch.submissions[0],
      results: [
        {
          id: 'res-21',
          submissionId: 'sub-1',
          paperQuestionId: 'pq-21',
          questionId: 'pool-q-21',
          paperItemId: 'pq-21',
          orderIndex: 0,
          questionNo: '21',
          page: 1,
          pages: [1],
          anchorY: 410,
          selectedOption: null,
          answerRegions: [{ page: 1, bbox: [120, 220, 860, 650], kind: 'annotated_figure' }],
          answerSliceKey: 'results/res-21/slice.webp',
          partResults: [
            {
              partId: 'part-1',
              partNo: '(1)',
              verdict: 'correct',
              score: 3,
              maxScore: 3,
              studentAnswerLatex: '证得 $AD \\perp BC$',
              studentSteps: [],
              stepScores: [],
              errorTag: null,
              comment: '证明规范完整',
            },
            {
              partId: 'part-2',
              partNo: '(2)',
              verdict: 'partial',
              score: 1,
              maxScore: 3,
              studentAnswerLatex: '$AD = \\sqrt{5^2 - 6^2}$',
              studentSteps: [],
              stepScores: [],
              errorTag: 'calculation',
              comment: '未取 BC 的一半导致勾股定理代入错误',
            },
          ],
          verdict: 'partial',
          score: 4,
          maxScore: 6,
          status: 'ok',
          studentAnswerLatex: '(1) 证毕；(2) 计算有误',
          studentSteps: [],
          stepScores: [],
          stepScoresOverridden: false,
          errorTag: 'calculation',
          comment: '第二问漏除 2',
          wrongExcerptLatex: null,
          teacherOverridden: false,
          aiMeta: null,
          recheck: null,
          updatedAt: '2026-04-06T00:00:00.000Z',
          paperQuestion: sampleCompositePaperDetail.questions[0],
        },
      ],
    };

    mockApi.getBatch.mockResolvedValue(sampleBatch);
    mockApi.getSubmission.mockResolvedValue(sampleSub);
    mockApi.getBatchStats.mockResolvedValue([
      {
        questionNo: '2',
        paperQuestionId: 'pq-2',
        kind: 'choice',
        count: 4,
        averageScore: 1.5,
        maxScore: 3,
        errorRate: 0.5,
        samples: [
          { submissionId: 's1', label: '甲', score: 3, maxScore: 3, verdict: 'correct', studentAnswerLatex: 'C', comment: '', selectedOption: 'C' },
          { submissionId: 's2', label: '乙', score: 3, maxScore: 3, verdict: 'correct', studentAnswerLatex: 'C', comment: '', selectedOption: 'C' },
          { submissionId: 's3', label: '丙', score: 0, maxScore: 3, verdict: 'wrong', studentAnswerLatex: 'B', comment: '', selectedOption: 'B' },
          { submissionId: 's4', label: '丁', score: 0, maxScore: 3, verdict: 'wrong', studentAnswerLatex: 'A', comment: '', selectedOption: 'A' },
        ],
      },
      {
        questionNo: '21',
        paperQuestionId: 'pq-21',
        kind: 'written',
        count: 1,
        averageScore: 4,
        maxScore: 6,
        errorRate: 1,
        samples: [
          {
            submissionId: 'sub-1',
            label: '林小羽',
            score: 4,
            maxScore: 6,
            verdict: 'partial',
            studentAnswerLatex: '',
            comment: '',
            partResults: sampleSub.results[0].partResults,
          },
        ],
      },
    ]);

    const subView = renderWithProviders(
      <Routes>
        <Route path="/batches/:batchId" element={<BatchLayout />}>
          <Route path="submissions/:submissionId" element={<SubmissionGradePage />} />
        </Route>
      </Routes>,
      ['/batches/b-1/submissions/sub-1'],
    );

    expect(await screen.findByText('分小问判分明细')).toBeInTheDocument();
    expect(screen.getByText('3 / 3 分')).toBeInTheDocument();
    expect(screen.getByText('1 / 3 分')).toBeInTheDocument();
    expect(screen.getByText('学生原卷作答与辅助线切片')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /重框切片/ })).toBeInTheDocument();
    subView.unmount();

    // BatchDetailPage 展示选择题 A/B/C/D 选率分布条与复合大题小问失分拆解
    renderWithProviders(
      <Routes>
        <Route path="/batches/:batchId" element={<BatchLayout />}>
          <Route index element={<BatchDetailPage />} />
        </Route>
      </Routes>,
      ['/batches/b-1?tab=stats'],
    );

    expect(await screen.findByText('第 2 题全班选项选率分布')).toBeInTheDocument();
    expect(screen.getByText('50% (2人)')).toBeInTheDocument();
    expect(screen.getByText('第 21 题复合大题分小问失分拆解')).toBeInTheDocument();
    expect(screen.getByText('小问 (2)')).toBeInTheDocument();
  });

  it('教师 MistakesPage 与学生 StudentMistakesPage：展示累计错次、原卷辅助线切片并支持教师错题池一键零拷贝组卷', async () => {
    const teacherMistake: EnrichedMistakeView = {
      id: 'm-geo-1',
      ownerId: 'u-t1',
      questionResultId: 'res-21',
      paperQuestionId: 'pq-21',
      questionId: 'pool-q-21',
      attemptCount: 3,
      historyResultIds: ['res-1', 'res-2', 'res-21'],
      title: '等腰三角形三线合一与勾股计算',
      stemLatex: samplePoolGeometry.stemLatex,
      studentWrongLatex: '第二问误将 $BC=6$ 直接代入勾股定理',
      analysisLatex: samplePoolGeometry.analysisLatex,
      figureSvg: geoSvg,
      figureImageKey: null,
      figureMode: 'auto',
      figureKind: 'geometry',
      parts: samplePoolGeometry.parts,
      answerSliceUrl: '/api/results/res-21/slice',
      topicIds: [],
      favorite: false,
      mastered: false,
      corrections: [],
      similarItems: [],
      normalizedText: '',
      embedding: null,
      embeddingSpace: '',
      createdAt: '2026-04-06T00:00:00.000Z',
      updatedAt: '2026-04-06T00:00:00.000Z',
      source: {
        batchId: 'b-1',
        batchTitle: '八年级期中阅卷',
        submissionId: 'sub-1',
        submissionLabel: '林小羽',
        questionResultId: 'res-21',
        questionNo: '21',
        page: 1,
      },
    };
    mockApi.listMistakes.mockResolvedValue([teacherMistake]);

    const teacherView = renderWithProviders(
      <Routes>
        <Route path="/mistakes" element={<MistakesPage />} />
        <Route path="/papers/:paperId" element={<div data-testid="from-mistakes-assembled">已组巩固卷</div>} />
      </Routes>,
      ['/mistakes'],
    );

    expect((await screen.findAllByText('累计错 3 次')).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByAltText(/原卷作答与辅助线切片/)).toHaveAttribute('src', '/api/results/res-21/slice');

    // 勾选高频错题 -> 一键组卷调用 POST /api/papers/assemble
    fireEvent.click(screen.getByRole('checkbox', { name: /选择错题 等腰三角形三线合一与勾股计算/ }));
    fireEvent.click(await screen.findByRole('button', { name: /一键组卷/ }));
    fireEvent.click(await screen.findByRole('button', { name: /生成标准试卷/ }));

    await waitFor(() => {
      expect(mockApi.assemblePaper).toHaveBeenCalledWith(
        expect.objectContaining({
          items: [expect.objectContaining({ questionId: 'pool-q-21' })],
        }),
      );
    });
    teacherView.unmount();

    // 学生端个人错题本：展示累计错 2 次、复合小问与我的原卷作答辅助线切片
    const studentMistake: EnrichedStudentMistakeView = {
      id: 'sm-21',
      title: '等腰三角形综合大题',
      stemLatex: samplePoolGeometry.stemLatex,
      studentWrongLatex: '误用全长 $BC$ 计算高',
      analysisLatex: '先取 $BD = 3$，再用勾股定理得 $AD = 4$。',
      figureSvg: geoSvg,
      hasFigureImage: false,
      figureMode: 'auto',
      figureKind: 'geometry',
      parts: samplePoolGeometry.parts,
      attemptCount: 2,
      answerSliceUrl: '/api/results/res-21/slice',
      favorite: false,
      mastered: false,
      correctionCount: 0,
      corrected: false,
      corrections: [],
      source: {
        classId: 'c1',
        className: '八年二班',
        assignmentId: 'a1',
        assignmentTitle: '期中压轴专练',
        questionResultId: 'res-21',
        questionNo: '21',
        page: 1,
        showAnswers: true,
      },
      createdAt: '2026-04-06T00:00:00.000Z',
      updatedAt: '2026-04-06T00:00:00.000Z',
    };
    mockStudentApi.listMyMistakes.mockResolvedValue([studentMistake]);

    renderWithProviders(
      <Routes>
        <Route path="/student/mistakes" element={<StudentMistakesPage />} />
      </Routes>,
      ['/student/mistakes'],
    );

    expect((await screen.findAllByText('累计错 2 次')).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByAltText(/我的原卷作答与辅助线切片/)).toHaveAttribute('src', '/api/results/res-21/slice');
    expect(document.querySelector('[data-slot="composite-parts-list"]')).toBeInTheDocument();
  });
});
