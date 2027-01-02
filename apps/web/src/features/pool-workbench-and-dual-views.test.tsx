import { bumpSessionEpoch } from '@/lib/sessionChanges';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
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
import {
  AnswerSlicePreview,
  CompositeQuestionView,
  normalizeDisplayChoiceOptions,
} from '@/components/CompositeQuestionView';
import { PageViewer } from '@/components/PageViewer';
import { RedrawFigureModal } from '@/components/RedrawFigureModal';
import { AssemblePaperModal } from '@/components/AssemblePaperModal';
import {
  computeOptionDistribution,
  computePartBreakdown,
  normalizeChoiceOptionKey,
  OptionDistributionStrip,
} from '@/features/batches/BatchDiagnosticCanvas';
import { PapersPage } from '@/features/papers/PapersPage';
import { PaperEditorPage } from '@/features/papers/PaperEditorPage';
import { PoolPhotoCaptureDialog } from '@/features/papers/QuestionPoolWorkbench';
import { BatchLayout } from '@/features/batches/BatchLayout';
import { BatchDetailPage } from '@/features/batches/BatchDetailPage';
import { SubmissionGradePage } from '@/features/batches/SubmissionGradePage';
import { MistakesPage } from '@/features/mistakes/MistakesPage';
import { StudentMistakesPage } from '@/features/student/StudentMistakesPage';
import { StudentAssignmentDetailPage } from '@/features/student/StudentAssignmentDetailPage';
import type { EnrichedMistakeView } from '@/lib/api';
import type { EnrichedStudentMistakeView } from '@/lib/studentApi';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listPapers: vi.fn(),
  deletePaper: vi.fn(),
  getPaper: vi.fn(),
  addPaperQuestion: vi.fn(),
  updatePaperQuestion: vi.fn(),
  mergePaperQuestions: vi.fn(),
  recognizeQuestion: vi.fn(),
  listPromptTemplates: vi.fn(),
  listPoolQuestions: vi.fn(),
  getPoolQuestion: vi.fn(),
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
  resultSliceUrl: vi.fn((rid: string, opts?: { cacheBust?: string | null }) =>
    `/api/results/${rid}/slice${opts?.cacheBust ? `?v=${encodeURIComponent(opts.cacheBust)}` : ''}`,
  ),
  getLastUndoToken: vi.fn(() => null),
}));

const mockStudentApi = vi.hoisted(() => ({
  listMyMistakes: vi.fn(),
  getMyAssignment: vi.fn(),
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
    let livePoolItems = [structuredClone(samplePoolGeometry), structuredClone(samplePoolGraphicChoice)];
    mockApi.listPoolQuestions.mockImplementation(async () => ({
      items: structuredClone(livePoolItems),
      total: livePoolItems.length,
    }));
    mockApi.verifyPoolQuestion.mockImplementation(async (id: string) => {
      const found = livePoolItems.find((item) => item.id === id) ?? samplePoolGeometry;
      const verified = { ...found, poolStatus: 'verified' as const, answerSource: 'teacher' as const };
      livePoolItems = livePoolItems.map((item) => (item.id === id ? verified : item));
      return structuredClone(verified);
    });
    mockApi.assemblePaper.mockResolvedValue({
      paper: assembledPaper,
      questions: sampleCompositePaperDetail.questions,
    });
    let liveCompositePaper = structuredClone(sampleCompositePaperDetail);
    mockApi.getPaper.mockImplementation(async () => structuredClone(liveCompositePaper));
    mockApi.updatePaperQuestion.mockImplementation(async (qid: string, body: Record<string, unknown>) => {
      const idx = liveCompositePaper.questions.findIndex((q) => q.id === qid);
      const orig = idx >= 0 ? liveCompositePaper.questions[idx] : liveCompositePaper.questions[0];
      const next = { ...orig, ...body };
      if (idx >= 0) {
        liveCompositePaper = {
          ...liveCompositePaper,
          questions: liveCompositePaper.questions.map((q) => (q.id === qid ? next : q)),
        };
      }
      return next;
    });
    mockApi.updatePoolQuestion.mockResolvedValue({
      question: { ...samplePoolGeometry, id: 'pool-q-21-fork' },
      forked: true,
      sourceQuestionId: 'pool-q-21',
    });
    mockApi.redrawPaperQuestionFigure.mockImplementation(async (_paperId: string, qid: string) => {
      const orig = liveCompositePaper.questions.find((q) => q.id === qid) ?? liveCompositePaper.questions[0];
      const next = {
        ...orig,
        figureSvg: redrawnSvg,
        figureKind: 'geometry' as const,
        figureMode: 'svg' as const,
      };
      liveCompositePaper = {
        ...liveCompositePaper,
        questions: liveCompositePaper.questions.map((q) => (q.id === qid ? next : q)),
      };
      return next;
    });
  });

  afterEach(() => {
    cleanup();
    sessionStorage.removeItem('hongbi:question-basket:' + sampleTeacher.id);
  });

  it('QuestionFigure：数理图（geometry）仅展示矢量 SVG，缺图待审；实景插图（illustration）默认原图', () => {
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

    expect(screen.queryByRole('button', { name: '原图' })).toBeNull();
    rerender(<QuestionFigure figureKind="geometry" mode="image" imageUrl="/legacy-crop.jpg" />);
    expect(screen.getByRole('status')).toHaveTextContent('矢量图缺失');
    expect(document.querySelector('img')).toBeNull();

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

  it('单题删除在历史快速往返时立即失效，重新确认只提交一次', async () => {
    const q = { ...samplePoolGeometry, usageCount: 0 };
    mockApi.listPoolQuestions.mockResolvedValue({ items: [q], total: 1 });
    mockApi.deletePoolQuestion.mockResolvedValue(undefined);
    renderWithProviders(<PapersPage />, ['/papers']);
    const openMoreDelete = async () => {
      const menuBtn = await screen.findByRole('button', { name: '第 1 题更多操作' });
      fireEvent.keyDown(menuBtn, { key: 'Enter' });
      fireEvent.click(await screen.findByRole('menuitem', { name: '删除题目' }));
      return menuBtn;
    };
    const trigger = await openMoreDelete();
    const stale = screen.getByRole('button', { name: '确认删除 1 道题' });
    stale.focus();
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
      window.dispatchEvent(new PopStateEvent('popstate'));
      stale.click();
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(mockApi.deletePoolQuestion).not.toHaveBeenCalled();

    await openMoreDelete();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(trigger).toHaveFocus());
    await openMoreDelete();
    const confirm = screen.getByRole('button', { name: '确认删除 1 道题' });
    act(() => {
      confirm.click();
      confirm.click();
    });
    await waitFor(() => expect(mockApi.deletePoolQuestion.mock.calls).toEqual([[q.id, q.updatedAt]]));
  });

  it('旧数据缺少版本时重新读取并要求再确认，保留原始时区与时间精度', async () => {
    const q = { ...samplePoolGeometry, usageCount: 0, updatedAt: '2026-04-05T08:00:00.123456+08:00' };
    mockApi.listPoolQuestions.mockResolvedValueOnce({ items: [{ ...q, updatedAt: undefined }], total: 1 })
      .mockResolvedValue({ items: [q], total: 1 });
    renderWithProviders(<PapersPage />, ['/papers']);
    fireEvent.keyDown(await screen.findByRole('button', { name: '第 1 题更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除题目' }));
    await screen.findByText(/缺少更新时间/);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(mockApi.deletePoolQuestion).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('button', { name: '第 1 题更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除题目' }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除 1 道题' }));
    await waitFor(() => expect(mockApi.deletePoolQuestion.mock.calls).toEqual([[q.id, q.updatedAt]]));
  });

  it('等效路由和筛选变化撤销旧确认，同一勾选保留', async () => {
    let navigate: ReturnType<typeof useNavigate>;
    function Pool() {
      navigate = useNavigate();
      return <PapersPage />;
    }
    const q = { ...samplePoolGeometry, usageCount: 0 };
    mockApi.listPoolQuestions.mockResolvedValue({ items: [q], total: 1 });
    renderWithProviders(<Pool />, ['/papers?tab=pool', '/papers']);
    const button = (name: string) => screen.getByRole('button', { name });
    const basketLabel = '勾选第 1 题';
    fireEvent.click(await screen.findByRole('checkbox', { name: basketLabel }));
    const trigger = button('删除（1）');
    const filter = button('待确认');
    fireEvent.click(trigger);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(trigger).toHaveFocus());
    fireEvent.click(trigger);
    await act(() => navigate(-1));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(trigger).toBeEnabled();
    fireEvent.click(button('批量入库（1）'));
    await act(() => navigate('/papers?tab=pool', { replace: true }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    fireEvent.click(trigger);
    const stale = button('确认删除 1 道题');
    act(() => {
      filter.click();
      stale.click();
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(await screen.findByRole('checkbox', { name: basketLabel })).toBeChecked();
    expect(button('删除（1）')).toBeEnabled();
    expect(mockApi.deletePoolQuestion).not.toHaveBeenCalled();
    expect(mockApi.verifyPoolQuestion).not.toHaveBeenCalled();
  });

  it('试卷删除也在导航时撤销，取消后回焦试卷行', async () => {
    renderWithProviders(<PapersPage />, ['/papers?tab=papers']);
    const trigger = await screen.findByRole('button', { name: `删除试卷 ${assembledPaper.title}` });
    fireEvent.click(trigger);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(trigger).toHaveFocus());
    fireEvent.click(trigger);
    const stale = screen.getByRole('button', { name: '确认永久删除' });
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
      stale.click();
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(mockApi.deletePaper).not.toHaveBeenCalled();
  });

  it('批量删卷核对筛选范围，首项成功立即更新，慢项失败仅重试该卷', async () => {
    let papers = [
      { ...assembledPaper, id: 'one', title: '甲卷' },
      { ...assembledPaper, id: 'two', title: '乙卷' },
      { ...assembledPaper, id: 'draft', title: '丙卷', sourceKind: 'draft' },
      { ...assembledPaper, id: 'busy', title: '丁卷', status: 'extracting' },
    ];
    mockApi.listPapers.mockImplementation(async () => papers);
    let fail!: (e: Error) => void;
    const slow = new Promise<void>((_, reject) => { fail = reject; });
    let first = true;
    mockApi.deletePaper.mockImplementation(async (id: string) => {
      if (id === 'two' && first) {
        first = false;
        return slow;
      }
      papers = papers.filter((p) => p.id !== id);
    });
    renderWithProviders(<PapersPage />, ['/papers?tab=papers']);
    const button = (name: string) => screen.getByRole('button', { name });
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择试卷 丙卷' }));
    fireEvent.click(button('正式试卷 (3)'));
    expect(screen.getByRole('checkbox', { name: '选择试卷 丁卷' })).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: '全选当前列表' }));
    fireEvent.click(button('删除试卷（2）'));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('题库原题和其他试卷保留');
    expect(dialog).toHaveTextContent('甲卷');
    expect(dialog).toHaveTextContent('乙卷');
    expect(dialog).not.toHaveTextContent(/丙卷|丁卷/);
    const confirm = button('确认永久删除');
    act(() => { confirm.click(); confirm.click(); });
    await screen.findByText(/已完成 1\/2/);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByText('甲卷')).toBeNull();
    expect(button('草稿卷 (1)')).toBeEnabled();
    fail(new Error('暂时无法删卷'));
    fireEvent.click(await screen.findByRole('button', { name: '重试删除' }));
    fireEvent.click(button('确认永久删除'));
    await waitFor(() => expect(screen.queryByText('乙卷')).toBeNull());
    expect(mockApi.deletePaper.mock.calls).toEqual(['one', 'two', 'two'].map((id) => [id, assembledPaper.updatedAt]));
  });

  // @invariant HB-INV-SHIFTLEFT-CONTRACTS
  it('题库默认展示全部状态（严禁默认隐藏未审题），筛选弹层可叠加待确认和待补全', async () => {
    const rows = [
      samplePoolGraphicChoice,
      { ...samplePoolGeometry, stemLatex: '求线段长度' },
      { ...samplePoolGeometry, id: 'missing', poolStatus: 'incomplete', stemLatex: '补充题干' },
    ];
    mockApi.listPoolQuestions.mockImplementation(async ({ poolStatus }) => {
      const items = rows.filter((q) => poolStatus === 'all' || q.poolStatus === poolStatus);
      return { items, total: items.length };
    });
    renderWithProviders(<PapersPage />, ['/papers']);
    const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
    await screen.findByText('共 3 题');
    expect(screen.getByRole('button', { name: '全部状态' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: '更多筛选' }));
    fireEvent.keyDown(await screen.findByRole('combobox', { name: '题型' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('option', { name: '解答' }));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    click('待确认');
    expect(await screen.findByText('求线段长度')).toBeInTheDocument();
    expect(screen.queryByText('补充题干')).toBeNull();
    click('待补全');
    expect(await screen.findByText('补充题干')).toBeInTheDocument();
    expect(screen.queryByText('求线段长度')).toBeNull();
    click('全部状态');
    await screen.findByText('共 2 题');
    expect(mockApi.listPoolQuestions).toHaveBeenLastCalledWith(expect.objectContaining({ poolStatus: 'all' }));
  });

  it('默认勾选仅操作当前结果，保留删除失败项，跳过引用并同步组卷篮', async () => {
    let rows = [
      { ...samplePoolGeometry, id: 'protected', usageCount: 1 },
      { ...samplePoolGraphicChoice, id: 'first', usageCount: 0 },
      { ...samplePoolGeometry, id: 'second', usageCount: 0 },
    ];
    mockApi.listPoolQuestions.mockImplementation(async ({ poolStatus }) => {
      const items = rows.filter((q) => poolStatus === 'all' || q.poolStatus === poolStatus);
      return { items, total: items.length };
    });
    let retry = false;
    mockApi.deletePoolQuestion.mockImplementation(async (id: string) => {
      if (id === 'second' && !retry) throw new Error('临时失败');
      rows = rows.filter((q) => q.id !== id);
    });
    renderWithProviders(<PapersPage />, ['/papers']);
    const button = (name: string) => screen.getByRole('button', { name });
    const checkbox = (name: string) => screen.getByRole('checkbox', { name });
    await screen.findByText('共 3 题');
    expect(button('全部状态')).toHaveAttribute('aria-pressed', 'true');
    expect(mockApi.listPoolQuestions).toHaveBeenNthCalledWith(1, expect.objectContaining({ poolStatus: 'all' }));
    fireEvent.click(checkbox('勾选第 1 题'));
    expect(button('删除（1）')).toBeEnabled();
    fireEvent.click(checkbox('勾选第 3 题'), { shiftKey: true });
    expect(button('批量入库（2）')).toBeEnabled();
    expect(button('删除（3）')).toBeEnabled();
    fireEvent.click(button('已入库'));
    await screen.findByText('共 1 题');
    expect(button('删除（1）')).toBeEnabled();
    fireEvent.click(button('删除（1）'));
    expect(screen.getByRole('alertdialog')).toHaveTextContent(/本页第 1 题/);
    fireEvent.click(button('取消'));
    fireEvent.click(button('全部状态'));
    await screen.findByText('共 3 题');
    expect(checkbox('全选本页')).toBeChecked();
    fireEvent.click(button('删除（3）'));
    const confirmTwo = await screen.findByRole('button', { name: '确认删除 2 道题' });
    expect(screen.getByRole('alertdialog')).toHaveTextContent(/关联历史答卷\/在用作业 1 题（自动跳过保护）/);
    expect(mockApi.deletePoolQuestion).not.toHaveBeenCalled();
    fireEvent.click(confirmTwo);
    expect(await screen.findByText('临时失败')).toBeInTheDocument();
    expect(mockApi.deletePoolQuestion.mock.calls).toEqual([
      ['first', samplePoolGraphicChoice.updatedAt], ['second', samplePoolGeometry.updatedAt],
    ]);
    retry = true;
    await waitFor(() => expect(button('删除（2）')).toBeEnabled());
    fireEvent.click(button('重试删除'));
    fireEvent.click(button('确认删除 1 道题'));
    await screen.findByText('共 1 题');
    expect(mockApi.deletePoolQuestion.mock.calls).toEqual([
      ['first', samplePoolGraphicChoice.updatedAt], ['second', samplePoolGeometry.updatedAt], ['second', samplePoolGeometry.updatedAt],
    ]);
    expect(screen.getByText('已选 1 题 · 合计 6 分')).toBeInTheDocument();
  });

  it('批量入库只提交本页待确认项，跨页保留勾选，失败原地重试', async () => {
    const rows = [
      samplePoolGeometry,
      samplePoolGraphicChoice,
      { ...samplePoolGeometry, id: 'missing', poolStatus: 'incomplete' },
      { ...samplePoolGeometry, id: 'retry' },
    ];
    mockApi.listPoolQuestions.mockImplementation(async ({ offset }) => ({
      items: offset ? [{ ...samplePoolGeometry, id: 'other' }] : rows,
      total: 51,
    }));
    mockApi.verifyPoolQuestion
      .mockResolvedValueOnce({ ...samplePoolGeometry, poolStatus: 'verified' })
      .mockRejectedValueOnce(new Error('未能入库'))
      .mockResolvedValueOnce({ ...samplePoolGeometry, id: 'retry', poolStatus: 'verified' });
    renderWithProviders(<PapersPage />, ['/papers']);
    const button = (name: string) => screen.getByRole('button', { name });
    await screen.findByText('共 51 题');
    expect(button('全部状态')).toHaveAttribute('aria-pressed', 'true');
    await screen.findByText('全选本页（4 题）');
    expect(mockApi.listPoolQuestions).toHaveBeenCalledWith(expect.objectContaining({ poolStatus: 'all' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '勾选第 3 题' }));
    expect(button('一键组卷')).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: '全选本页' }));
    fireEvent.click(button('下一页'));
    await screen.findByText('全选本页（1 题）');
    expect(button('批量入库（0）')).toBeDisabled();
    expect(button('删除（0）')).toBeDisabled();
    expect(button('一键组卷')).toBeEnabled();
    expect(screen.getByText(/可组卷 1 题/)).toBeInTheDocument();
    fireEvent.click(button('上一页'));
    await screen.findByText('全选本页（4 题）');
    expect(screen.getByRole('checkbox', { name: '全选本页' })).toBeChecked();
    fireEvent.click(button('批量入库（2）'));
    expect(mockApi.verifyPoolQuestion).not.toHaveBeenCalled();
    fireEvent.click(button('确认入库'));
    expect(await screen.findByText('未能入库')).toBeInTheDocument();
    fireEvent.click(button('重试入库'));
    await waitFor(() => expect(mockApi.verifyPoolQuestion).toHaveBeenCalledTimes(3));
    expect(mockApi.verifyPoolQuestion.mock.calls).toEqual([['pool-q-21'], ['retry'], ['retry']]);
  });

  // @invariant HB-INV-SHIFTLEFT-CONTRACTS
  it('题库工作台支持审定配图确认入库、勾选多题组卷并按需打开试卷', async () => {
    renderWithProviders(
      <Routes>
        <Route path="/papers" element={<PapersPage />} />
        <Route path="/papers/:paperId" element={<div data-testid="assembled-paper-page">已跳转新卷</div>} />
      </Routes>,
      ['/papers?tab=pool'],
    );

    mockApi.getPoolQuestion.mockResolvedValue({ ...samplePoolGeometry, papers: [] });
    const moreMenu = await screen.findByRole('button', { name: '第 1 题更多操作' });
    fireEvent.keyDown(moreMenu, { key: 'Enter' });
    expect(await screen.findByRole('menuitem', { name: /引用来源（2 次）/ })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

    // 待审矢量图主按钮「审定配图」-> 确认入库
    fireEvent.click(screen.getByRole('button', { name: '审定配图' }));
    fireEvent.click(await screen.findByRole('button', { name: /核对无误，确认入库/ }));
    await waitFor(() => {
      expect(mockApi.verifyPoolQuestion).toHaveBeenCalledWith('pool-q-21');
    });

    // 勾选两道题 -> 底部组卷条显示 2 题 合计 9 分
    fireEvent.click(screen.getByRole('checkbox', { name: '勾选第 1 题' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '勾选第 2 题' }));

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
    const edit = await screen.findByRole('button', { name: '编辑试卷' });
    expect(screen.queryByTestId('assembled-paper-page')).toBeNull();
    fireEvent.click(edit);
    expect(await screen.findByTestId('assembled-paper-page')).toBeInTheDocument();
  });

  it('重绘退出：题池重复提交只发一次，旧成功不关下一题，下一题失败可原地重试', async () => {
    let finish!: (value: PoolQuestionView) => void;
    let fail!: (reason: Error) => void;
    mockApi.redrawPoolQuestionFigure
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
      .mockResolvedValueOnce(samplePoolGraphicChoice);
    renderWithProviders(<PapersPage />, ['/papers?tab=pool']);
    const openPoolRedraw = async (idx: number) => {
      const btn = await screen.findByRole('button', { name: `第 ${idx + 1} 题更多操作` });
      fireEvent.keyDown(btn, { key: 'Enter' });
      fireEvent.click(await screen.findByRole('menuitem', { name: /AI 矢量重绘/ }));
      return btn;
    };
    await openPoolRedraw(0);
    const form = screen.getByLabelText(/微调说明/).closest('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(mockApi.redrawPoolQuestionFigure).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/停止等待不代表取消后台重绘/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /停止等待/ }));
    expect(mockApi.redrawPoolQuestionFigure.mock.calls[0][2].signal.aborted).toBe(true);

    await openPoolRedraw(1);
    fireEvent.change(screen.getByLabelText(/微调说明/), { target: { value: '  保留图例  ' } });
    fireEvent.click(screen.getByRole('button', { name: '开始矢量重绘' }));
    await act(async () => { finish(samplePoolGeometry); });
    expect(screen.queryByText(/AI 矢量重绘完成/)).toBeNull();
    expect(screen.getByLabelText(/微调说明/)).toHaveValue('  保留图例  ');
    expect(screen.getByRole('button', { name: /重绘中/ })).toBeDisabled();
    expect(mockApi.redrawPoolQuestionFigure.mock.calls[1][2].signal.aborted).toBe(false);
    await act(async () => { fail(new Error('本次重绘超时')); });
    expect(screen.getByRole('alert')).toHaveTextContent('本次重绘超时');
    fireEvent.click(screen.getByRole('button', { name: '重试重绘' }));
    await waitFor(() => expect(screen.queryByLabelText(/微调说明/)).toBeNull());
    expect(mockApi.redrawPoolQuestionFigure).toHaveBeenLastCalledWith(
      samplePoolGraphicChoice.id,
      { figureKind: 'geometry', instructions: '保留图例' },
      { signal: expect.any(AbortSignal) },
    );
  });

  it.each([1366, 1440, 1600])('校对台 %i px 自适应布局，窄轨展开并记住布局', async (width) => {
    const original = window.matchMedia;
    vi.stubGlobal('innerWidth', width);
    vi.stubGlobal('matchMedia', (query: string) => ({ ...original(query), matches: query === '(min-width: 1024px)' }));
    try {
      renderWithProviders(
        <Routes><Route path="/papers/:paperId" element={<PaperEditorPage />} /></Routes>,
        ['/papers/paper-comp-1'],
      );
      await screen.findByRole('button', { name: '布置作业' });
      if (width === 1600) {
        expect(screen.queryByLabelText('题号速览')).toBeNull();
        fireEvent.click(screen.getByText('专注两列'));
      }
      expect(screen.getByLabelText('题号速览')).toHaveClass('w-[48px]');
      const outline = screen.getByLabelText('试卷题目树状大纲');
      expect(outline).toHaveClass('hidden');
      fireEvent.click(screen.getByLabelText('展开大纲'));
      expect(outline).not.toHaveClass('hidden');
      const summary = screen.getByText('实时预览与配图重绘');
      expect(summary.parentElement).not.toHaveAttribute('open');
      fireEvent.click(summary);
      await waitFor(() => expect(summary.parentElement).toHaveAttribute('open'));
      fireEvent.click(screen.getByText('展开大纲/预览四栏'));
      expect(screen.queryByLabelText('题号速览')).toBeNull();
      expect(localStorage.getItem('hb-paper-editor-layout')).toBe('full');
    } finally {
      vi.unstubAllGlobals();
      useWorkbenchStore.setState({ paperLayout: undefined });
      localStorage.removeItem('hb-paper-editor-layout');
    }
  });

  it('后台配图跨题完成，只更新原题并提示', async () => {
    let finish!: (value: PaperDetail['questions'][number]) => void;
    mockApi.redrawPaperQuestionFigure.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    renderWithProviders(
      <Routes><Route path="/papers/:paperId" element={<PaperEditorPage />} /></Routes>,
      ['/papers/paper-comp-1'],
    );
    fireEvent.click(await screen.findByRole('button', { name: /AI 矢量重绘/ }));
    fireEvent.click(screen.getByRole('button', { name: /开始矢量重绘/ }));
    fireEvent.click(screen.getByText('转入后台继续'));
    expect(mockApi.redrawPaperQuestionFigure.mock.calls[0][3].signal.aborted).toBe(false);
    expect(screen.getByText(/配图重绘中/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /第 2 题/ }));
    const updated = structuredClone(sampleCompositePaperDetail);
    updated.questions[0].figureSvg = redrawnSvg;
    mockApi.getPaper.mockResolvedValue(updated);
    await act(async () => finish(updated.questions[0]));
    expect(await screen.findByText(/第 21 题 AI 矢量重绘完成/)).toBeInTheDocument();
    expect(screen.queryByText(/配图重绘中/)).toBeNull();
    expect(screen.getByLabelText(/SVG 矢量源码/)).not.toHaveValue(redrawnSvg);
    fireEvent.click(screen.getByRole('button', { name: /^第 21 题/ }));
    await waitFor(() => expect(screen.getByLabelText(/SVG 矢量源码/)).toHaveValue(redrawnSvg));
  });

  it.each(['切换账号', '离页'])('后台重绘在%s时中止，丢弃迟到结果', async (action) => {
    let finish!: (value: PaperDetail['questions'][number]) => void;
    mockApi.redrawPaperQuestionFigure.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const view = renderWithProviders(
      <Routes><Route path="/papers/:paperId" element={<PaperEditorPage />} /></Routes>,
      ['/papers/paper-comp-1'],
    );
    fireEvent.click(await screen.findByRole('button', { name: /AI 矢量重绘/ }));
    fireEvent.click(screen.getByRole('button', { name: /开始矢量重绘/ }));
    fireEvent.click(screen.getByText('转入后台继续'));
    if (action === '切换账号') act(() => { bumpSessionEpoch(); });
    else view.unmount();
    expect(mockApi.redrawPaperQuestionFigure.mock.calls[0][3].signal.aborted).toBe(true);
    await act(async () => finish({ ...sampleCompositePaperDetail.questions[0], figureSvg: redrawnSvg }));
    if (action === '切换账号') {
      expect(screen.getByLabelText(/SVG 矢量源码/)).not.toHaveValue(redrawnSvg);
      expect(screen.queryByText(/配图重绘中/)).toBeNull();
    }
    expect(mockApi.getPaper).toHaveBeenCalledOnce();
  });

  it('重绘退出：Esc 转入后台，失败提示不影响下一题', async () => {
    let fail!: (err: Error) => void;
    mockApi.redrawPaperQuestionFigure.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    renderWithProviders(
      <Routes><Route path="/papers/:paperId" element={<PaperEditorPage />} /></Routes>,
      ['/papers/paper-comp-1'],
    );
    fireEvent.click(await screen.findByRole('button', { name: /AI 矢量重绘/ }));
    fireEvent.click(screen.getByRole('button', { name: /开始矢量重绘/ }));
    await waitFor(() => expect(mockApi.redrawPaperQuestionFigure).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByLabelText(/微调说明/)).toBeNull());
    expect(mockApi.redrawPaperQuestionFigure.mock.calls[0][3].signal.aborted).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /第 2 题/ }));
    fireEvent.click(await screen.findByRole('button', { name: /AI 矢量重绘/ }));
    await act(async () => { fail(new Error('上一题错误')); });
    expect(screen.queryByText('上一题错误')).toBeNull();
    expect(await screen.findByText(/后台配图重绘失败/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /开始矢量重绘/ })).toBeEnabled();
  });

  it.each(['题池', '校题'])('重绘回焦：%s 等待可中止，中止和成功都回原按钮', async (entry) => {
    const pool = entry === '题池';
    const redraw = pool ? mockApi.redrawPoolQuestionFigure : mockApi.redrawPaperQuestionFigure;
    redraw.mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValueOnce(pool ? samplePoolGraphicChoice : sampleCompositePaperDetail.questions[0]);
    if (pool) renderWithProviders(<PapersPage />, ['/papers?tab=pool']);
    else renderWithProviders(
      <Routes><Route path="/papers/:paperId" element={<PaperEditorPage />} /></Routes>,
      ['/papers/paper-comp-1'],
    );
    const trigger = pool
      ? await screen.findByRole('button', { name: '第 2 题更多操作' })
      : (await screen.findAllByRole('button', { name: /AI 矢量重绘/ }))[0];
    for (const stop of [true, false]) {
      trigger.focus();
      if (pool) {
        fireEvent.keyDown(trigger, { key: 'Enter' });
        fireEvent.click(await screen.findByRole('menuitem', { name: /AI 矢量重绘/ }));
      } else {
        fireEvent.click(trigger);
      }
      const submit = screen.getByRole('button', { name: '开始矢量重绘' });
      submit.focus();
      fireEvent.click(submit);
      if (stop) {
        expect(screen.getByRole('button', { name: /停止等待/ })).toHaveFocus();
        fireEvent.click(screen.getByRole('button', { name: /停止等待/ }));
      }
      await waitFor(() => expect(trigger).toHaveFocus());
    }
  });

  it('共享题停止等待后只改文字不回写旧图，显式编辑和清空仍发送', async () => {
    let finish!: (question: PaperDetail['questions'][number]) => void;
    mockApi.redrawPaperQuestionFigure.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    renderWithProviders(
      <Routes><Route path="/papers/:paperId" element={<PaperEditorPage />} /></Routes>,
      ['/papers/paper-comp-1'],
    );
    fireEvent.click(await screen.findByRole('button', { name: /AI 矢量重绘/ }));
    fireEvent.click(screen.getByRole('button', { name: '开始矢量重绘' }));
    fireEvent.click(screen.getByRole('button', { name: /停止等待/ }));
    await act(async () => { finish({ ...sampleCompositePaperDetail.questions[0], figureSvg: redrawnSvg }); });
    const save = async (count: number) => {
      const button = screen.getByRole('button', { name: '保存本题' });
      fireEvent.click(button);
      await waitFor(() => expect(mockApi.updatePaperQuestion).toHaveBeenCalledTimes(count));
      await waitFor(() => expect(button).toBeEnabled());
      return mockApi.updatePaperQuestion.mock.calls[count - 1][1];
    };
    fireEvent.change(screen.getByLabelText(/母题公共题干内容/), { target: { value: '仅改题干' } });
    const textOnly = await save(1);
    expect(textOnly.stemLatex).toBe('仅改题干');
    expect(Object.keys(textOnly).filter((field) => field.startsWith('figure'))).toEqual([]);
    fireEvent.change(screen.getByLabelText(/SVG 矢量源码/), { target: { value: redrawnSvg } });
    expect(await save(2)).toMatchObject({ figureSvg: redrawnSvg });
    fireEvent.change(screen.getByLabelText(/SVG 矢量源码/), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText(/图注（可选）/), { target: { value: '' } });
    expect(await save(3)).toMatchObject({ figureSvg: null, figureCaption: null });
  });

  it('PaperEditorPage：支持复合小问自动汇总分值、AI 拟答显式确认、图形选项无空壳、AI 矢量重绘与独立变式题分支', async () => {
    renderWithProviders(
      <Routes>
        <Route path="/papers/:paperId" element={<PaperEditorPage />} />
      </Routes>,
      ['/papers/paper-comp-1'],
    );

    // 左侧大纲展示复合题的 2 问与 (1)/(2) 锚点
    expect(await screen.findByText('2问')).toBeInTheDocument();
    expect(screen.getByText('AI 拟答 · 待确认')).toBeInTheDocument();

    // 修改第 (2) 问分值 3 -> 5，母题总分自动变为 8
    const part2ScoreInput = screen.getByLabelText('小问 (2) 分值');
    fireEvent.change(part2ScoreInput, { target: { value: '5' } });
    expect(screen.getByLabelText(/母题总分/)).toHaveValue('8');

    // 普通保存本题：仅提交脏字段 parts[]、maxScore: 8 与 expectedUpdatedAt，不静默把 AI 拟答改成 teacher
    fireEvent.click(screen.getByRole('button', { name: '保存本题' }));
    await waitFor(() => {
      expect(mockApi.updatePaperQuestion).toHaveBeenCalledWith(
        'pq-21',
        expect.objectContaining({
          maxScore: 8,
          parts: expect.arrayContaining([
            expect.objectContaining({ partNo: '(1)', maxScore: 3 }),
            expect.objectContaining({ partNo: '(2)', maxScore: 5 }),
          ]),
        }),
      );
    });
    expect(mockApi.updatePaperQuestion.mock.calls.at(-1)?.[1]).not.toHaveProperty('answerSource');

    // 显式点击「确认参考答案」后才将 answerSource 置为 teacher
    fireEvent.click(screen.getByRole('button', { name: /确认参考答案/ }));
    fireEvent.click(await screen.findByRole('button', { name: /确认设为教师审定答案/ }));
    await waitFor(() => {
      expect(mockApi.updatePaperQuestion).toHaveBeenCalledWith(
        'pq-21',
        expect.objectContaining({
          answerSource: 'teacher',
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
      }, { signal: expect.any(AbortSignal) });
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
          answerLatex: 'B',
          answerSource: 'teacher',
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

    const partToggle = await screen.findByRole('button', { name: /分小问判分明细/ });
    expect(partToggle).toHaveAttribute('aria-expanded', 'false');
    expect(partToggle).toHaveTextContent('3/3');
    expect(partToggle).toHaveTextContent('1/3');
    fireEvent.click(partToggle);
    expect(partToggle).toHaveAttribute('aria-expanded', 'true');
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
    fireEvent.click(within(screen.getByRole('list', { name: '错题目录' })).getByRole('button'));
    expect(screen.getByAltText(/我的原卷作答与辅助线切片/)).toHaveAttribute('src', '/api/results/res-21/slice');
    expect(document.querySelector('[data-slot="composite-parts-list"]')).toBeInTheDocument();
  });

  it('回归 [4B P0-1 & 4A P2-1]：AnswerSlicePreview 随 src 变化自动重置 failed 状态；全角与空格分隔选项前缀精准去重', () => {
    const onRecrop = vi.fn();
    const { rerender } = renderWithProviders(
      <AnswerSlicePreview src="/api/results/r1/slice?v=old" onRecrop={onRecrop} />,
    );
    const img = screen.getByRole('img', { name: '原卷作答与辅助线切片' });
    fireEvent.error(img);
    expect(screen.getByText('暂未切出原卷手写切片')).toBeInTheDocument();

    // 重框成功后 src 携带新 cache-buster，必须自动清除 failed 状态重新渲染切片图
    rerender(
      <MemoryRouter>
        <AppProviders client={new QueryClient()}>
          <AnswerSlicePreview src="/api/results/r1/slice?v=new-slice-key" onRecrop={onRecrop} />
        </AppProviders>
      </MemoryRouter>,
    );
    const refreshedImg = screen.getByRole('img', { name: '原卷作答与辅助线切片' });
    expect(refreshedImg).toHaveAttribute('src', '/api/results/r1/slice?v=new-slice-key');

    // 全角 Ａ-Ｈ、空格分隔与双重前缀剥离
    const normalized = normalizeDisplayChoiceOptions({
      optionsJson: ['Ａ．$x=1$', 'B $x=2$', 'C. Ｃ．$x=3$'],
    });
    expect(normalized.options.map((o) => `${o.key}:${o.contentLatex}`)).toEqual([
      'A:$x=1$',
      'B:$x=2$',
      'C:$x=3$',
    ]);
  });

  it('回归 [4A P0-1/P0-2 & 4B P0-2/P0-3/P1-2]：编辑文字选项实时预览解冻、切题型清旧选项、无嵌套 button、isDirty 捕获小问编辑与 fork_variant 同步更新 questionId', async () => {
    const paperWithTextChoice: PaperDetail = {
      ...sampleCompositePaperDetail,
      questions: [
        sampleCompositePaperDetail.questions[0],
        {
          ...sampleCompositePaperDetail.questions[1],
          id: 'pq-choice-text',
          questionId: 'pool-q-choice-text',
          no: '3',
          kind: 'choice',
          optionLayout: 'auto',
          figureImageKey: null,
          figureSvg: null,
          optionsJson: ['A. 旧选项甲', 'B. 旧选项乙'],
          structuredOptions: [
            { key: 'A', contentLatex: '旧选项甲', figureSvg: null, figureImageKey: null },
            { key: 'B', contentLatex: '旧选项乙', figureSvg: null, figureImageKey: null },
          ],
          answerLatex: 'A',
        },
      ],
    };
    mockApi.getPoolQuestion.mockImplementation(async (id: string) => ({ ...samplePoolGeometry, id }));
    // 首次返回原卷，后续后台 refetch 挂起模拟弱网延迟，以此验证 setQueryData 同步刷新 questionId
    mockApi.getPaper
      .mockResolvedValueOnce(paperWithTextChoice)
      .mockImplementation(() => new Promise(() => {}));
    mockApi.updatePoolQuestion
      .mockResolvedValueOnce({
        question: { ...samplePoolGeometry, id: 'pool-q-21-fork-1' },
        forked: true,
        sourceQuestionId: 'pool-q-21',
      })
      .mockResolvedValueOnce({
        question: { ...samplePoolGeometry, id: 'pool-q-21-fork-2' },
        forked: true,
        sourceQuestionId: 'pool-q-21-fork-1',
      });

    renderWithProviders(
      <Routes>
        <Route path="/papers/:paperId" element={<PaperEditorPage />} />
      </Routes>,
      ['/papers/paper-comp-1'],
    );

    expect(await screen.findByText('2问')).toBeInTheDocument();

    // 1. HTML5/WAI-ARIA 核验：大纲区绝不允许 <button> 内部嵌套 <button> 或 [role="button"]
    const outlineTree = document.getElementById('paper-outline-tree-list');
    expect(outlineTree).toBeInTheDocument();
    expect(outlineTree?.querySelector('button button, button [role="button"]')).toBeNull();

    // 2. 连续两次「另存为本卷独立变式题」：第二次必须使用第一次返回的新 questionId（pool-q-21-fork-1）
    const openForkMenuAndClick = async () => {
      const moreBtn = screen.getByRole('button', { name: '更多保存方式' });
      fireEvent.pointerDown(moreBtn, { button: 0, ctrlKey: false, pointerType: 'mouse' });
      fireEvent.keyDown(moreBtn, { key: 'Enter' });
      const forkItem = await screen.findByRole('menuitem', { name: /另存为本卷独立变式题/ });
      fireEvent.click(forkItem);
    };

    await openForkMenuAndClick();
    await waitFor(() => {
      expect(mockApi.updatePoolQuestion).toHaveBeenNthCalledWith(
        1,
        'pool-q-21',
        expect.objectContaining({ editMode: 'fork_variant', rebindPaperItemId: 'pq-21', expectedUpdatedAt: samplePoolGeometry.updatedAt }),
      );
    });

    await openForkMenuAndClick();
    await waitFor(() => {
      expect(mockApi.updatePoolQuestion).toHaveBeenNthCalledWith(
        2,
        'pool-q-21-fork-1',
        expect.objectContaining({ editMode: 'fork_variant', rebindPaperItemId: 'pq-21', expectedUpdatedAt: samplePoolGeometry.updatedAt }),
      );
    });

    // 3. 修改复合小问第 (1) 问的题干（不改分值），点击「合下题」必须因 isDirty 为 true 先自动保存再弹出合并窗
    const part1StemInput = screen.getByLabelText('小问 (1) 题干');
    fireEvent.change(part1StemInput, { target: { value: '求证：$AD \\perp BC$ 且平分 $\\angle BAC$。' } });
    fireEvent.click(screen.getByRole('button', { name: /合下题/ }));
    await waitFor(() => {
      expect(mockApi.updatePaperQuestion).toHaveBeenCalledWith(
        'pq-21',
        expect.objectContaining({
          parts: expect.arrayContaining([
            expect.objectContaining({ stemLatex: '求证：$AD \\perp BC$ 且平分 $\\angle BAC$。' }),
          ]),
        }),
      );
    });
    // 关闭合并弹窗
    const cancelMerge = await screen.findByRole('button', { name: '取消' });
    fireEvent.click(cancelMerge);

    // 4. 切到文字选择题：编辑选项文本框时右栏预览必须立即刷新，切换为填空题后彻底清除选项
    fireEvent.click(screen.getByRole('button', { name: /第 3 题/ }));
    const optionsTextarea = await screen.findByLabelText(/选项（每行一个/);
    fireEvent.change(optionsTextarea, { target: { value: 'A. 实时更新选项甲\nB. 实时更新选项乙' } });
    expect(await screen.findByText('实时更新选项甲')).toBeInTheDocument();

    const kindTrigger = screen.getByRole('combobox', { name: '题型' });
    fireEvent.pointerDown(kindTrigger, { button: 0, ctrlKey: false });
    fireEvent.click(kindTrigger);
    fireEvent.click(await screen.findByRole('option', { name: '填空题' }));
    expect(document.querySelector('[data-slot="choice-options-list"]')).toBeNull();
  });

  it('回归 [4B P1-3 & P1-5]：BatchDiagnosticCanvas 清洗 LaTeX 壳与多选归桶、小问统计跳过 null 并归一化编号；PageViewer 越界框防溢出与跨页兜底', async () => {
    expect(normalizeChoiceOptionKey('\\boxed{B}')).toBe('B');
    expect(normalizeChoiceOptionKey('\\text{A}')).toBe('A');
    expect(normalizeChoiceOptionKey('选 A（因为 $AB=CD$）')).toBe('A');
    expect(normalizeChoiceOptionKey('A, C')).toBe('AC');
    expect(normalizeChoiceOptionKey('CA')).toBe('AC');

    const dist = computeOptionDistribution({
      samples: [
        { submissionId: 's1', label: '甲', score: 3, maxScore: 3, verdict: 'correct', studentAnswerLatex: 'A, C', comment: '', selectedOption: 'A, C' },
        { submissionId: 's2', label: '乙', score: 3, maxScore: 3, verdict: 'correct', studentAnswerLatex: 'CA', comment: '', selectedOption: 'CA' },
        { submissionId: 's3', label: '丙', score: 0, maxScore: 3, verdict: 'wrong', studentAnswerLatex: 'A、C', comment: '', selectedOption: 'A、C' },
        { submissionId: 's4', label: '丁', score: 0, maxScore: 3, verdict: 'wrong', studentAnswerLatex: 'B', comment: '', selectedOption: 'B' },
      ],
    });
    expect(dist).toEqual([
      { option: 'AC', count: 3, rate: 0.75 },
      { option: 'B', count: 1, rate: 0.25 },
    ]);

    const { unmount } = renderWithProviders(
      <OptionDistributionStrip entries={dist} correctOption={'$\\boxed{\\mathrm{A, C}}$'} />,
    );
    expect(screen.getByText('AC ✓')).toBeInTheDocument();
    unmount();

    // computePartBreakdown 跳过 score: null 待定分并按全/半角统一聚合
    const partsBreakdown = computePartBreakdown({
      samples: [
        {
          submissionId: 's1',
          label: '甲',
          score: 3,
          maxScore: 6,
          verdict: 'partial',
          studentAnswerLatex: '',
          comment: '',
          partResults: [
            { partId: 'p1', partNo: '(1)', verdict: 'correct', score: 3, maxScore: 3, studentAnswerLatex: '', studentSteps: [], stepScores: [], errorTag: null, comment: '' },
            { partId: 'p2', partNo: '(2)', verdict: 'review', score: null, maxScore: 3, studentAnswerLatex: '', studentSteps: [], stepScores: [], errorTag: null, comment: '' },
          ],
        },
        {
          submissionId: 's2',
          label: '乙',
          score: 1,
          maxScore: 6,
          verdict: 'partial',
          studentAnswerLatex: '',
          comment: '',
          partResults: [
            { partId: 'p1', partNo: '（1）', verdict: 'partial', score: 1, maxScore: 3, studentAnswerLatex: '', studentSteps: [], stepScores: [], errorTag: null, comment: '' },
          ],
        },
      ],
    });
    expect(partsBreakdown).toHaveLength(1);
    expect(partsBreakdown[0]).toMatchObject({ avgScore: 2, maxScore: 3, count: 2 });

    // PageViewer 越界框先 clamp 再算宽高，NaN 与跨页框自动过滤
    renderWithProviders(
      <PageViewer
        documentKey="sub-clamp"
        imageUrl="/api/submissions/sub-clamp/pages/1"
        page={1}
        totalPages={2}
        onPageChange={vi.fn()}
        onSelectAnchor={vi.fn()}
        answerRegions={[
          { id: 'overflow', page: 1, bbox: [800, 100, 1200, 900], label: '第 1 题' },
          { id: 'other-page', page: 2, bbox: [100, 100, 500, 500], label: '第 2 题' },
          { id: 'nan-region', page: 1, bbox: [Number.NaN, 100, 500, 500], label: '坏框' },
        ]}
      />,
    );
    fireEvent.load(screen.getByRole('img', { name: '原卷第 1 页' }));
    const clampedBtn = await screen.findByRole('button', { name: '定位到第 1 题作答区' });
    expect(clampedBtn.style.left).toBe('80%');
    expect(clampedBtn.style.width).toBe('20%');
    expect(screen.queryByRole('button', { name: '定位到第 2 题作答区' })).toBeNull();
    expect(screen.queryByRole('button', { name: '定位到坏框作答区' })).toBeNull();
  });

  it('回归 [4A P1-4/P1-5 & 4B P0-4/P1-4 & 3B P1-6]：重绘键盘漫游、组卷含题号无障碍、拍照入库防 409 且透传矢量/小问、学生纯小问参考答案与切片防缓存', async () => {
    // 1. RedrawFigureModal Roving tabIndex + 方向键循环切换
    const redrawView = renderWithProviders(
      <RedrawFigureModal open targetId="q" onOpenChange={vi.fn()} initialFigureKind="geometry" onSubmit={vi.fn()} onSuccess={vi.fn()} />,
    );
    const geoRadio = screen.getByRole('radio', { name: /几何图形/ });
    const fnRadio = screen.getByRole('radio', { name: /函数图像/ });
    expect(geoRadio).toHaveAttribute('tabindex', '0');
    expect(fnRadio).toHaveAttribute('tabindex', '-1');
    fireEvent.keyDown(geoRadio, { key: 'ArrowRight' });
    expect(fnRadio).toHaveAttribute('aria-checked', 'true');
    expect(fnRadio).toHaveAttribute('tabindex', '0');
    redrawView.unmount();

    // 2. AssemblePaperModal 含题号无障碍标签
    const assembleView = renderWithProviders(
      <AssemblePaperModal
        open
        onOpenChange={vi.fn()}
        items={[
          { questionId: 'q-a', stemLatex: '题 A', defaultMaxScore: 5 },
          { questionId: 'q-b', stemLatex: '题 B', defaultMaxScore: 6 },
        ]}
        onAssembled={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: '上移第 2 题' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '下移第 1 题' })).toBeInTheDocument();
    assembleView.unmount();

    // 3. PoolPhotoCaptureDialog：识别回填矢量图/小问 + 勾选加卷自动推算未冲突题号 + 409 仍刷新题池
    mockApi.recognizeQuestion.mockResolvedValue({
      question: {
        title: '勾股定理综合题',
        no: '21',
        kind: 'written',
        maxScore: 6,
        stemLatex: '如图，在 $\\triangle ABC$ 中求证。',
        optionsJson: [],
        optionLayout: 'auto',
        parts: samplePoolGeometry.parts,
        answerLatex: '见小问',
        analysisLatex: '见解析',
        answerSource: 'ai_generated',
        knowledgePoints: ['勾股定理'],
        figure_bbox: null,
        figureCaption: '图 21',
        figureKind: 'geometry',
        figureSvg: geoSvg,
        figureMode: 'svg',
      },
      croppedFigure: null,
      similarPaperQuestions: [],
      similarMistakes: [],
    });
    const confirmed = { ...samplePoolGeometry, poolStatus: 'verified', answerLatex: '见小问', analysisLatex: '见解析' };
    mockApi.createPoolQuestion.mockResolvedValue({
      question: confirmed,
      questionVersion: 'a'.repeat(64),
      reused: false,
    });
    mockApi.addPaperQuestion.mockRejectedValueOnce(new Error('题号重复'));
    const onCreated = vi.fn();

    const poolCaptureView = renderWithProviders(
      <PoolPhotoCaptureDialog
        open
        onOpenChange={vi.fn()}
        papers={[{ ...assembledPaper, id: 'paper-comp-1', title: '八年级期中试卷' }]}
        onCreated={onCreated}
      />,
    );

    const fileInput = screen.getByLabelText('选择单题图片入库');
    const mockFile = new File(['fake-jpg'], 'q.jpg', { type: 'image/jpeg' });
    fireEvent.change(fileInput, { target: { files: [mockFile] } });
    await waitFor(() => {
      expect(mockApi.recognizeQuestion).toHaveBeenCalled();
    });

    // 打开「同时加入现有试卷」并选定已含第 21 题的试卷 -> 自动推荐第 22 题
    fireEvent.click(screen.getByText(/同时加入现有试卷/));
    const paperSelectTrigger = await screen.findByRole('combobox', { name: '选择目标试卷' });
    fireEvent.pointerDown(paperSelectTrigger, { button: 0, ctrlKey: false });
    fireEvent.click(paperSelectTrigger);
    fireEvent.click(await screen.findByRole('option', { name: '八年级期中试卷' }));
    const paperNoInput = await screen.findByLabelText('加入试卷题号');
    await waitFor(() => {
      expect(paperNoInput).toHaveValue('22');
    });

    fireEvent.click(screen.getByRole('button', { name: '存入题库并加入试卷' }));
    await waitFor(() => {
      expect(mockApi.createPoolQuestion).toHaveBeenCalledWith(
        expect.objectContaining({
          figureSvg: geoSvg,
          figureKind: 'geometry',
          parts: samplePoolGeometry.parts,
        }),
      );
      expect(mockApi.addPaperQuestion).toHaveBeenCalledWith(
        'paper-comp-1',
        expect.objectContaining({
          no: '22',
          questionId: confirmed.id,
          questionVersion: 'a'.repeat(64),
          maxScore: 6,
        }),
      );
    });
    // 第二步加卷报错时仍必须先回调 onCreated 刷新题池并明确提示
    expect(onCreated).toHaveBeenCalledWith(confirmed, false);
    expect(await screen.findByText(/加入《八年级期中试卷》结果未知/)).toBeInTheDocument();
    poolCaptureView.unmount();

    // 4. StudentAssignmentDetailPage：纯小问参考答案（母题 answerLatex 为空）仍显示「查看参考答案」，且切片带 cache-buster
    mockStudentApi.getMyAssignment.mockResolvedValue({
      id: 'assign-1',
      classId: 'c1',
      className: '八年二班',
      title: '几何专项练习',
      description: '',
      dueAt: null,
      allowResubmit: false,
      status: 'closed',
      createdAt: '2026-04-06T00:00:00.000Z',
      updatedAt: '2026-04-06T00:00:00.000Z',
      attachments: [],
      state: 'returned',
      canSubmit: false,
      submission: {
        id: 'asub-1',
        revision: 1,
        state: 'returned',
        note: '',
        submittedAt: '2026-04-06T00:00:00.000Z',
        files: [],
      },
      feedback: {
        totalScore: 4,
        maxScore: 6,
        teacherNote: null,
        returnedAt: '2026-04-06T00:00:00.000Z',
        pageCount: 1,
        showAnswers: true,
        results: [
          {
            id: 'res-part-only',
            questionNo: '21',
            page: 1,
            pages: [1],
            anchorY: 200,
            verdict: 'partial',
            score: 4,
            maxScore: 6,
            errorTag: 'calculation',
            comment: '第二问漏除 2',
            studentAnswerLatex: '',
            stepScores: [],
            stemLatex: samplePoolGeometry.stemLatex,
            optionsJson: [],
            answerLatex: '',
            analysisLatex: '',
            figureSvg: geoSvg,
            rubric: [],
            parts: samplePoolGeometry.parts,
            answerSliceKey: 'results/res-part-only/slice-v2.webp',
          },
        ],
      },
    });

    renderWithProviders(
      <Routes>
        <Route path="/student/assignments/:assignmentId" element={<StudentAssignmentDetailPage />} />
      </Routes>,
      ['/student/assignments/assign-1'],
    );

    const viewAnswerBtn = await screen.findByRole('button', { name: /查看参考答案/ });
    expect(viewAnswerBtn).toBeInTheDocument();
    const sliceImg = screen.getByAltText(/原卷作答与辅助线切片/);
    expect(sliceImg).toHaveAttribute(
      'src',
      '/api/results/res-part-only/slice?v=results%2Fres-part-only%2Fslice-v2.webp',
    );
  });

  // @regression HB-REG-CARBON-WAVE3-20270101
  it('题库拍照录题：AI 拟答未勾选确认时不传 poolStatus: verified 并支持 candidate 入库加卷；按照片独立保存勾选确认且缺矢量图跳过自动加卷', async () => {
    const aiRec = (no: string, stem: string, extra?: Record<string, unknown>) => ({
      question: {
        title: `AI 题 ${no}`,
        no,
        kind: 'written' as const,
        maxScore: 6,
        stemLatex: stem,
        optionsJson: [],
        optionLayout: 'auto' as const,
        parts: [],
        answerLatex: '答案甲',
        analysisLatex: 'AI 解析过程',
        answerSource: 'ai_generated' as const,
        knowledgePoints: ['勾股定理'],
        figure_bbox: null,
        figureCaption: null,
        figureKind: 'none' as const,
        figureSvg: null,
        figureMode: 'auto' as const,
        ...extra,
      },
      croppedFigure: null,
      similarPaperQuestions: [],
      similarMistakes: [],
    });

    mockApi.recognizeQuestion
      .mockResolvedValueOnce(aiRec('21', '题干一：AI 拟答默认待审'))
      .mockResolvedValueOnce(aiRec('2', '题干二：勾选确认后直入正式库'))
      .mockResolvedValueOnce(aiRec('21', '题干三：缺矢量图禁止直入正式库', { figureKind: 'geometry', figureSvg: null }));

    const ver = 'b'.repeat(64);
    mockApi.createPoolQuestion
      .mockResolvedValueOnce({
        question: { ...samplePoolGeometry, id: 'pool-cand-1', poolStatus: 'candidate', answerLatex: '答案甲', analysisLatex: 'AI 解析过程', parts: [] },
        questionVersion: ver,
        reused: false,
      })
      .mockResolvedValueOnce({
        question: { ...samplePoolGeometry, id: 'pool-ver-2', poolStatus: 'verified', answerLatex: '答案甲', analysisLatex: 'AI 解析过程', parts: [] },
        questionVersion: ver,
        reused: false,
      })
      .mockResolvedValueOnce({
        question: { ...samplePoolGeometry, id: 'pool-inc-3', poolStatus: 'incomplete', answerLatex: '答案甲', analysisLatex: 'AI 解析过程', figureSvg: null, parts: [] },
        questionVersion: ver,
        reused: false,
      });
    mockApi.addPaperQuestion.mockResolvedValueOnce({
      ...sampleCompositePaperDetail.questions[0],
      id: 'added-cand-1',
      paperId: 'paper-comp-1',
      questionId: 'pool-cand-1',
      no: '22',
      answerLatex: '答案甲',
      analysisLatex: 'AI 解析过程',
      parts: [],
    });

    const onCreated = vi.fn();
    renderWithProviders(
      <PoolPhotoCaptureDialog
        open
        onOpenChange={vi.fn()}
        papers={[{ ...assembledPaper, id: 'paper-comp-1', title: '八年级期中试卷' }]}
        onCreated={onCreated}
      />,
    );

    const fileInput = screen.getByLabelText('选择单题图片入库');
    fireEvent.change(fileInput, {
      target: {
        files: [
          new File(['1'], 'ai1.jpg', { type: 'image/jpeg' }),
          new File(['2'], 'ai2.jpg', { type: 'image/jpeg' }),
          new File(['3'], 'ai3.jpg', { type: 'image/jpeg' }),
        ],
      },
    });
    await screen.findByDisplayValue('题干一：AI 拟答默认待审');

    // 第 1 张：默认未勾选确认，切换去第 2 张勾选后切回第 1 张仍为未勾选
    const confirmLabel = '已人工核对参考答案与解析（直接入正式题库）';
    expect(screen.getByRole('checkbox', { name: confirmLabel })).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: /2\. ai2\.jpg/ }));
    await screen.findByDisplayValue('题干二：勾选确认后直入正式库');
    fireEvent.click(screen.getByRole('checkbox', { name: confirmLabel }));
    expect(screen.getByRole('checkbox', { name: confirmLabel })).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: /1\. ai1\.jpg/ }));
    await screen.findByDisplayValue('题干一：AI 拟答默认待审');
    expect(screen.getByRole('checkbox', { name: confirmLabel })).not.toBeChecked();

    // 第 1 张勾选加卷后直接提交：不得传 poolStatus: 'verified'，后端返 candidate 正常成功并继续加卷
    fireEvent.click(screen.getByText(/同时加入现有试卷/));
    const trigger1 = await screen.findByRole('combobox', { name: '选择目标试卷' });
    fireEvent.pointerDown(trigger1, { button: 0, ctrlKey: false });
    fireEvent.click(trigger1);
    fireEvent.click(await screen.findByRole('option', { name: '八年级期中试卷' }));
    await waitFor(() => expect(screen.getByLabelText('加入试卷题号')).toHaveValue('22'));
    fireEvent.click(screen.getByRole('button', { name: '存入题库并加入试卷' }));

    await waitFor(() => expect(mockApi.createPoolQuestion).toHaveBeenCalledTimes(1));
    expect(mockApi.createPoolQuestion.mock.calls[0][0]).not.toHaveProperty('poolStatus');
    expect(mockApi.createPoolQuestion.mock.calls[0][0]).toMatchObject({ answerSource: 'ai_generated' });
    await waitFor(() => expect(mockApi.addPaperQuestion).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/已存入待审题库（确认答案\/配图后转入正式库）/)).toBeInTheDocument();

    // 第 2 张：此前已勾选确认，直接发送 answerSource: 'teacher' 且 poolStatus: 'verified'
    fireEvent.click(screen.getByRole('button', { name: /2\. ai2\.jpg/ }));
    await screen.findByDisplayValue('题干二：勾选确认后直入正式库');
    expect(screen.getByRole('checkbox', { name: confirmLabel })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: '存入题库' }));
    await waitFor(() => expect(mockApi.createPoolQuestion).toHaveBeenCalledTimes(2));
    expect(mockApi.createPoolQuestion.mock.calls[1][0]).toMatchObject({
      answerSource: 'teacher',
      poolStatus: 'verified',
    });

    // 第 3 张：即使勾选核对答案，数理矢量图缺 figureSvg 也不得传 poolStatus: 'verified'；且勾选加卷时跳过 addPaperQuestion 并提示重绘
    fireEvent.click(screen.getByRole('button', { name: /3\. ai3\.jpg/ }));
    await screen.findByDisplayValue('题干三：缺矢量图禁止直入正式库');
    fireEvent.click(screen.getByRole('checkbox', { name: confirmLabel }));
    fireEvent.click(screen.getByText(/同时加入现有试卷/));
    const trigger3 = await screen.findByRole('combobox', { name: '选择目标试卷' });
    fireEvent.pointerDown(trigger3, { button: 0, ctrlKey: false });
    fireEvent.click(trigger3);
    fireEvent.click(await screen.findByRole('option', { name: '八年级期中试卷' }));
    await waitFor(() => expect(screen.getByLabelText('加入试卷题号')).toHaveValue('22'));
    fireEvent.click(screen.getByRole('button', { name: '存入题库并加入试卷' }));
    await waitFor(() => expect(mockApi.createPoolQuestion).toHaveBeenCalledTimes(3));
    expect(mockApi.createPoolQuestion.mock.calls[2][0]).not.toHaveProperty('poolStatus');
    expect(mockApi.createPoolQuestion.mock.calls[2][0]).toMatchObject({ answerSource: 'teacher' });
    expect(mockApi.addPaperQuestion).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/请先在题库完成配图重绘后再加入《八年级期中试卷》/)).toBeInTheDocument();
  });

  // @regression HB-REG-CARBON-WAVE3-20270101
  it('校对台拍照加题：证明题仅修改解析或勾选确认时置 answerSource 为 teacher，未确认保留 ai_generated', async () => {
    mockApi.recognizeQuestion.mockResolvedValue({
      question: {
        title: '证明题',
        no: '22',
        kind: 'written',
        maxScore: 8,
        stemLatex: '求证 $AB=CD$。',
        optionsJson: [],
        optionLayout: 'auto',
        parts: [],
        answerLatex: '',
        analysisLatex: 'AI 证明过程',
        answerSource: 'ai_generated',
        knowledgePoints: [],
        figure_bbox: null,
        figureCaption: null,
        figureKind: 'none',
        figureSvg: null,
        figureMode: 'auto',
      },
      croppedFigure: null,
      similarPaperQuestions: [],
      similarMistakes: [],
    });
    mockApi.addPaperQuestion.mockResolvedValue({
      ...sampleCompositePaperDetail.questions[0],
      id: 'pq-proof-new',
      no: '22',
    });

    renderWithProviders(
      <Routes>
        <Route path="/papers/:paperId" element={<PaperEditorPage />} />
      </Routes>,
      ['/papers/paper-comp-1'],
    );

    const photoFile = new File(['proof'], 'proof.jpg', { type: 'image/jpeg' });
    // 1. 未确认、未改解析 -> 保留 ai_generated
    fireEvent.click((await screen.findAllByRole('button', { name: /拍照录题/ }))[0]);
    const dialog1 = await screen.findByRole('dialog');
    fireEvent.change(dialog1.querySelector('input[type="file"][accept^="image/"]')!, { target: { files: [photoFile] } });
    await screen.findByDisplayValue('AI 证明过程');
    fireEvent.click(screen.getByRole('button', { name: '加入当前试卷' }));
    await waitFor(() => expect(mockApi.addPaperQuestion).toHaveBeenCalledTimes(1));
    expect(mockApi.addPaperQuestion.mock.calls[0][1]).toMatchObject({ answerSource: 'ai_generated' });

    // 2. 亲手修改解析且非空 -> 设置 teacher
    fireEvent.click(screen.getAllByRole('button', { name: /拍照录题/ })[0]);
    const dialog2 = await screen.findByRole('dialog');
    fireEvent.change(dialog2.querySelector('input[type="file"][accept^="image/"]')!, { target: { files: [photoFile] } });
    const analysisBox = await screen.findByDisplayValue('AI 证明过程');
    fireEvent.change(analysisBox, { target: { value: '教师修订后的证明过程' } });
    fireEvent.click(screen.getByRole('button', { name: '加入当前试卷' }));
    await waitFor(() => expect(mockApi.addPaperQuestion).toHaveBeenCalledTimes(2));
    expect(mockApi.addPaperQuestion.mock.calls[1][1]).toMatchObject({
      answerSource: 'teacher',
      analysisLatex: '教师修订后的证明过程',
    });

    // 3. 不改文本但勾选核对确认框 -> 设置 teacher
    fireEvent.click(screen.getAllByRole('button', { name: /拍照录题/ })[0]);
    const dialog3 = await screen.findByRole('dialog');
    fireEvent.change(dialog3.querySelector('input[type="file"][accept^="image/"]')!, { target: { files: [photoFile] } });
    await screen.findByDisplayValue('AI 证明过程');
    fireEvent.click(screen.getByRole('checkbox', { name: '已人工核对参考答案与解析（直接入正式题库）' }));
    fireEvent.click(screen.getByRole('button', { name: '加入当前试卷' }));
    await waitFor(() => expect(mockApi.addPaperQuestion).toHaveBeenCalledTimes(3));
    expect(mockApi.addPaperQuestion.mock.calls[2][1]).toMatchObject({ answerSource: 'teacher' });
  });
});
