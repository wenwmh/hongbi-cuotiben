import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { MemoryRouter, } from 'react-router-dom';
import type { BatchDetail, Paper, PaperDetail, SubmissionDetail, User } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { QuestionFigure } from '@/components/QuestionFigure';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listPapers: vi.fn(),
  getPaper: vi.fn(),
  updatePaper: vi.fn(),
  updatePaperQuestion: vi.fn(),
  deletePaper: vi.fn(),
  runPaper: vi.fn(),
  listPromptTemplates: vi.fn(),
  getBatch: vi.fn(),
  getSubmission: vi.fn(),
  linkBatchPaper: vi.fn(),
  promoteBatchPaper: vi.fn(),
  paperPageUrl: vi.fn((pid: string, page: number) => `/api/papers/${pid}/pages/${page}`),
  paperQuestionFigureUrl: vi.fn((pid: string, qid: string) => `/api/papers/${pid}/questions/${qid}/figure`),
  mistakeFigureUrl: vi.fn((mid: string) => `/api/mistakes/${mid}/figure`),
  submissionPageUrl: vi.fn((sid: string, page: number) => `/api/submissions/${sid}/pages/${page}`),
  submissionPdfUrl: vi.fn((sid: string) => `/api/submissions/${sid}/export.pdf`),
  getLastUndoToken: vi.fn(() => null),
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
  useBatchEvents: vi.fn(() => ({ connection: 'connected' })),
  usePaperEvents: vi.fn(() => ({ connection: 'connected' })),
}));

const sampleTeacher: User = {
  id: 'u1',
  username: 'teacher1',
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

const sampleSvg = '<svg viewBox="0 0 120 80"><polygon points="10,70 110,70 60,10" fill="none" stroke="#18181B"/></svg>';

const sampleDraftPaper: Paper = {
  id: 'p-draft-1',
  ownerId: 'u1',
  title: '高二数学周测 · 草稿卷',
  subject: '数学',
  sourceKind: 'draft',
  promptTemplateId: null,
  sourceFiles: [{ key: 'k1', mime: 'image/png', name: 'exam.png', bytes: 1024 }],
  answerFiles: [],
  status: 'done',
  fullLatex: '',
  pageCount: 1,
  progressText: '已存为待入库草稿卷',
  error: null,
  createdAt: '2026-04-02T00:00:00.000Z',
  updatedAt: '2026-04-02T00:00:00.000Z',
};

const sampleLibraryPaper: Paper = {
  ...sampleDraftPaper,
  id: 'p-lib-1',
  title: '高二期中正式试卷',
  sourceKind: 'library',
  createdAt: '2026-04-01T00:00:00.000Z',
};

const samplePaperDetail: PaperDetail = {
  ...sampleDraftPaper,
  questions: [
    {
      id: 'pq-1',
      paperId: 'p-draft-1',
      ownerId: 'u1',
      orderIndex: 0,
      no: '14',
      kind: 'written',
      maxScore: 8,
      stemLatex: '如图，求 $\\triangle ABC$ 的面积。',
      optionsJson: [],
      answerLatex: '$30$',
      analysisLatex: '由勾股定理得高为 5',
      figureSvg: sampleSvg,
      figureTikz: null,
      figureCaption: '图 14',
      figureImageKey: 'papers/p-draft-1/figures/14.jpg',
      figureMode: 'auto',
      knowledgePoints: ['勾股定理'],
      rubric: [],
      normalizedText: '',
      embedding: null,
      embeddingSpace: '',
      createdAt: '2026-04-02T00:00:00.000Z',
      updatedAt: '2026-04-02T00:00:00.000Z',
    },
  ],
};

const sampleWarnedBatch: BatchDetail = {
  id: 'b-ans',
  ownerId: 'u1',
  title: '高二数学纯答题卡批次',
  classId: null,
  paperId: null,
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
  createdAt: '2026-04-03T00:00:00.000Z',
  paper: null,
  submissions: [
    {
      id: 's-ans',
      batchId: 'b-ans',
      studentId: null,
      label: '陈小明',
      sourceFiles: [{ key: 'k1', mime: 'image/png', name: 'card.png', bytes: 2048 }],
      status: 'done',
      pageCount: 1,
      totalScore: 4,
      maxScore: 8,
      needsReviewCount: 1,
      exportKey: null,
      exportDetailedKey: null,
      answerSheetWarning: '检测到上传答卷为纯答题卡，缺少原题题干与图形条件，建议关联题库试卷后重批',
      progressText: '批改完成',
      error: null,
      createdAt: '2026-04-03T00:00:00.000Z',
      updatedAt: '2026-04-03T00:00:00.000Z',
    },
  ],
};

const sampleWarnedSub: SubmissionDetail = {
  ...sampleWarnedBatch.submissions[0],
  results: [
    {
      id: 'qr-ans-1',
      submissionId: 's-ans',
      paperQuestionId: null,
      orderIndex: 0,
      questionNo: '14',
      page: 1,
      pages: [1],
      anchorY: 320,
      verdict: 'partial',
      score: 4,
      maxScore: 8,
      status: 'needs_review',
      studentAnswerLatex: 'x = 2',
      studentSteps: [],
      stepScores: [],
      stepScoresOverridden: false,
      errorTag: 'reading',
      comment: '缺少原题条件，请人工核对',
      wrongExcerptLatex: null,
      teacherOverridden: false,
      aiMeta: null,
      recheck: null,
      updatedAt: '2026-04-03T00:00:00.000Z',
      paperQuestion: null,
    },
  ],
};

function wrap(ui: React.ReactNode, initialEntries = ['/']) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <AppProviders client={client}>{ui}</AppProviders>
    </MemoryRouter>,
  );
}

describe('一期收口：QuestionFigure + 纯答题卡横幅 + 沉淀进题库弹窗 + 草稿卷转正', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.listPapers.mockResolvedValue([sampleDraftPaper, sampleLibraryPaper]);
    mockApi.getPaper.mockResolvedValue(samplePaperDetail);
    mockApi.updatePaper.mockResolvedValue({ ...sampleDraftPaper, sourceKind: 'library' });
    mockApi.updatePaperQuestion.mockResolvedValue({ ...samplePaperDetail.questions[0], figureMode: 'svg' });
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.getBatch.mockResolvedValue(sampleWarnedBatch);
    mockApi.getSubmission.mockResolvedValue(sampleWarnedSub);
    mockApi.linkBatchPaper.mockResolvedValue({ batch: { ...sampleWarnedBatch, paperId: 'p-lib-1' }, matched: 1 });
    mockApi.promoteBatchPaper.mockResolvedValue({
      paper: { ...sampleLibraryPaper, status: 'queued' },
      questionCount: 0,
      batch: { ...sampleWarnedBatch, paperId: 'p-lib-1' },
      matched: 0,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('QuestionFigure：auto 模式优先原图、支持原图/矢量切换、图片失败自动回退矢量', () => {
    const onModeChange = vi.fn();
    const { rerender } = wrap(
      <QuestionFigure
        imageUrl="/api/mistakes/m1/figure"
        svg={sampleSvg}
        mode="auto"
        caption="几何配图"
        onModeChange={onModeChange}
      />,
    );

    const img = screen.getByRole('img', { name: '几何配图' });
    expect(img).toHaveAttribute('src', '/api/mistakes/m1/figure');

    // 点击「矢量」触发持久化回调
    fireEvent.click(screen.getByRole('button', { name: '矢量' }));
    expect(onModeChange).toHaveBeenCalledWith('svg');

    // 原图加载失败时自动回退至 SVG
    fireEvent.error(img);
    expect(screen.queryByRole('img', { name: '几何配图' })).not.toBeInTheDocument();
    expect(document.querySelector('[data-slot="question-figure"] svg')).toBeInTheDocument();

    // 显式 svg 模式渲染矢量，不渲染 img
    rerender(
      <MemoryRouter>
        <AppProviders client={new QueryClient()}>
          <QuestionFigure
            imageUrl="/api/mistakes/m2/figure"
            svg={sampleSvg}
            mode="svg"
            onModeChange={onModeChange}
          />
        </AppProviders>
      </MemoryRouter>,
    );
    expect(document.querySelector('[data-slot="question-figure"]')).toHaveAttribute('data-figure-kind', 'svg');
  });
});
