import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { MistakeView, PaperDetail, PaperQuestion, User } from '@hongbi/schema';
import { StaleSessionError } from '@/lib/sessionChanges';
import { AppProviders } from '@/app/providers';
import { PaperEditorPage } from '@/features/papers/PaperEditorPage';
import { MistakesPage } from '@/features/mistakes/MistakesPage';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  getPaper: vi.fn(),
  listPapers: vi.fn(),
  listPromptTemplates: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
  listClasses: vi.fn(),
  clearPaperQuestionOptionFigure: vi.fn(),
  clearPaperQuestionStemFigure: vi.fn(),
  recropPaperQuestionOptionFigure: vi.fn(),
  recognizeQuestion: vi.fn(),
  addPaperQuestion: vi.fn(),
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
  usePaperEvents: vi.fn(() => ({ connection: 'connected' })),
}));

const teacherUser: User = {
  id: 'u-t1',
  username: 'teacher_opt',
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

function makePaperQuestion(overrides: Partial<PaperQuestion> = {}): PaperQuestion {
  return {
    id: 'pq-1',
    paperId: 'paper-1',
    questionId: 'pool-q1',
    ownerId: 'u-t1',
    orderIndex: 0,
    no: '1',
    kind: 'choice',
    maxScore: 3,
    stemLatex: '下列图标中是中心对称图形的是（ ）',
    optionsJson: ['A. DeepSeek', 'B. ChatGPT', 'C. 文心一言', 'D. 夸克'],
    structuredOptions: [
      { key: 'A', contentLatex: 'DeepSeek', figureSvg: null, figureImageKey: 'questions/pool-q1/figures/opt-A.jpg' },
      { key: 'B', contentLatex: 'ChatGPT', figureSvg: null, figureImageKey: 'questions/pool-q1/figures/opt-B.jpg' },
      { key: 'C', contentLatex: '文心一言', figureSvg: null, figureImageKey: 'questions/pool-q1/figures/opt-C.jpg' },
      { key: 'D', contentLatex: '夸克', figureSvg: null, figureImageKey: 'questions/pool-q1/figures/opt-D.jpg' },
    ],
    optionLayout: 'grid-2',
    parts: [],
    answerLatex: 'B',
    analysisLatex: '',
    answerSource: 'official',
    figureKind: 'illustration',
    diagramSpec: null,
    figureSvg: null,
    figureTikz: null,
    figureCaption: null,
    figureImageKey: 'papers/paper-1/figures/legacy-4icons.jpg',
    figureMode: 'image',
    knowledgePoints: ['中心对称'],
    rubric: [],
    normalizedText: '中心对称图形',
    embedding: null,
    embeddingSpace: '',
    createdAt: '2026-04-02T00:00:00.000Z',
    updatedAt: '2026-04-02T00:00:00.000Z',
    ...overrides,
  };
}

function makePaperDetail(questions: PaperQuestion[]): PaperDetail {
  return {
    id: 'paper-1',
    ownerId: 'u-t1',
    title: '初三图形选择题测试卷',
    subject: '数学',
    sourceKind: 'library',
    promptTemplateId: null,
    sourceFiles: [],
    answerFiles: [],
    status: 'done',
    fullLatex: '',
    pageCount: 1,
    progressText: '提取完成',
    error: null,
    createdAt: '2026-04-02T00:00:00.000Z',
    updatedAt: '2026-04-02T00:00:00.000Z',
    questions,
  };
}

function renderWithProviders(ui: React.ReactNode, initialEntries: string[]) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <AppProviders client={qc}>
      <MemoryRouter initialEntries={initialEntries}>{ui}</MemoryRouter>
    </AppProviders>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.me.mockResolvedValue(teacherUser);
  mockApi.listPromptTemplates.mockResolvedValue([]);
  mockApi.listTopics.mockResolvedValue([]);
  mockApi.listClasses.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
});

describe('PR-2 frontend polish regressions (P0-2, P1-1, P1-2, P1-3, P1-4, P2-1)', () => {
  it('preserves dirty optionsText & optionLayout on option figure clear, removes legacy stem figure via banner, and guards StaleSessionError & concurrent clicks', async () => {
    const q1 = makePaperQuestion();
    let currentPaper = makePaperDetail([q1]);
    mockApi.getPaper.mockImplementation(async () => currentPaper);

    // 1. Hold clear promise so we can assert concurrent button disabling (P1-3)
    let resolveClear!: (val: PaperQuestion) => void;
    mockApi.clearPaperQuestionOptionFigure.mockImplementationOnce(
      () =>
        new Promise<PaperQuestion>((resolve) => {
          resolveClear = resolve;
        }),
    );

    const { container } = renderWithProviders(
      <Routes>
        <Route path="/papers/:paperId" element={<PaperEditorPage />} />
      </Routes>,
      ['/papers/paper-1'],
    );

    const optionsArea = (await screen.findByLabelText(/选项（每行一个/)) as HTMLTextAreaElement;
    expect(optionsArea.rows).toBe(4);

    // P1-1: Legacy stem figure + per-option figures shows cleanup banner
    const banner = container.querySelector('[data-slot="stem-figure-cleanup-banner"]');
    expect(banner).toBeTruthy();

    // P0-2: Edit optionsText and switch layout to 4列 WITHOUT saving
    fireEvent.change(optionsArea, {
      target: { value: 'A. DeepSeek-R1\nB. ChatGPT\nC. 文心一言\nD. 夸克' },
    });
    const layout4Btn = screen.getByRole('button', { name: '4列' });
    fireEvent.click(layout4Btn);
    expect(layout4Btn.getAttribute('aria-pressed')).toBe('true');

    // Click clear on option A -> while pending, option B clear & recrop buttons MUST be disabled (P1-3)
    const clearABtn = screen.getByRole('button', { name: '清除选项 A 配图' });
    const clearBBtn = screen.getByRole('button', { name: '清除选项 B 配图' });
    fireEvent.click(clearABtn);
    await waitFor(() => {
      expect((clearBBtn as HTMLButtonElement).disabled).toBe(true);
    });

    // Resolve clear A with server's old optionsJson & grid-2 layout
    const afterClearA = makePaperQuestion({
      updatedAt: '2026-04-02T00:01:00.000Z',
      structuredOptions: (q1.structuredOptions ?? []).map((o) =>
        o.key === 'A' ? { ...o, figureImageKey: null } : o,
      ),
    });
    currentPaper = makePaperDetail([afterClearA]);
    resolveClear(afterClearA);

    await waitFor(() => {
      expect(screen.getByText(/已清除第 1 题选项 A 配图/)).toBeTruthy();
    });
    // P0-2: Local dirty edits MUST NOT be overwritten!
    expect(optionsArea.value).toContain('DeepSeek-R1');
    expect(screen.getByRole('button', { name: '4列' }).getAttribute('aria-pressed')).toBe('true');

    // P1-1: Click '移除旧题干整图' calls clearPaperQuestionStemFigure with updated expectedUpdatedAt
    const afterClearStem = makePaperQuestion({
      figureImageKey: null,
      figureSvg: null,
      figureKind: 'none',
      updatedAt: '2026-04-02T00:02:00.000Z',
    });
    currentPaper = makePaperDetail([afterClearStem]);
    mockApi.clearPaperQuestionStemFigure.mockResolvedValueOnce(afterClearStem);
    fireEvent.click(screen.getByRole('button', { name: /移除旧题干整图/ }));
    await waitFor(() => {
      expect(mockApi.clearPaperQuestionStemFigure).toHaveBeenCalledWith('paper-1', 'pq-1', {
        expectedUpdatedAt: '2026-04-02T00:01:00.000Z',
      });
    });
    await waitFor(() => {
      expect(container.querySelector('[data-slot="stem-figure-cleanup-banner"]')).toBeNull();
    });

    // P1-3: StaleSessionError on option clear must be silently ignored (zero error toast)
    mockApi.clearPaperQuestionOptionFigure.mockRejectedValueOnce(new StaleSessionError());
    fireEvent.click(screen.getByRole('button', { name: '清除选项 B 配图' }));
    await waitFor(() => {
      expect(mockApi.clearPaperQuestionOptionFigure).toHaveBeenCalledTimes(2);
    });
    expect(screen.queryByText(/清除选项配图失败/)).toBeNull();
  });

  it('renders composite part option-figure editor and forwards partId on clear (Frontend P1-2)', async () => {
    const compQ = makePaperQuestion({
      id: 'pq-comp',
      no: '21',
      kind: 'written',
      optionsJson: [],
      structuredOptions: [],
      figureImageKey: null,
      parts: [
        {
          id: 'p-1',
          partNo: '(1)',
          kind: 'choice',
          maxScore: 4,
          stemLatex: '选出正确图像',
          optionLayout: 'grid-2',
          structuredOptions: [
            { key: 'A', contentLatex: '图A', figureSvg: null, figureImageKey: 'questions/pool-q1/figures/p1-opt-A.jpg' },
            { key: 'B', contentLatex: '图B', figureSvg: null, figureImageKey: null },
          ],
          answerLatex: 'A',
          analysisLatex: '',
          rubric: [],
          figureSvg: null,
          figureImageKey: null,
        },
      ],
    });
    mockApi.getPaper.mockResolvedValue(makePaperDetail([compQ]));
    mockApi.clearPaperQuestionOptionFigure.mockResolvedValueOnce({
      ...compQ,
      updatedAt: '2026-04-02T00:05:00.000Z',
      parts: [
        {
          ...compQ.parts![0],
          structuredOptions: [
            { key: 'A', contentLatex: '图A', figureSvg: null, figureImageKey: null },
            { key: 'B', contentLatex: '图B', figureSvg: null, figureImageKey: null },
          ],
        },
      ],
    });

    const { container } = renderWithProviders(
      <Routes>
        <Route path="/papers/:paperId" element={<PaperEditorPage />} />
      </Routes>,
      ['/papers/paper-1'],
    );

    const partEditor = await waitFor(() => {
      const el = container.querySelector('[data-slot="part-option-figures-editor"]');
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    const clearPartABtn = within(partEditor).getByRole('button', { name: '清除小问 (1) 选项 A 配图' });
    fireEvent.click(clearPartABtn);

    await waitFor(() => {
      expect(mockApi.clearPaperQuestionOptionFigure).toHaveBeenCalledWith('paper-1', 'pq-comp', 'A', {
        partId: 'p-1',
        expectedUpdatedAt: compQ.updatedAt,
      });
    });
  });

  it('renders 4 per-option figure images in MistakesPage worksheet print preview & print portal (Frontend P2-1)', async () => {
    const mistakeWithOpts: MistakeView = {
      id: 'm-1',
      ownerId: 'u-t1',
      title: '人工智能图标中心对称判定',
      stemLatex: '下列四款图标中是中心对称图形的是（ ）',
      studentWrongLatex: 'A',
      analysisLatex: 'B 是中心对称图形',
      questionId: 'pool-q2',
      paperQuestionId: 'pq-1',
      questionResultId: null,
      figureSvg: null,
      figureImageKey: null,
      figureMode: 'auto',
      figureKind: 'none',
      optionLayout: 'inline-4',
      optionsJson: ['A. DeepSeek', 'B. ChatGPT', 'C. 文心一言', 'D. 夸克'],
      structuredOptions: [
        { key: 'A', contentLatex: 'DeepSeek', figureSvg: null, figureImageKey: 'questions/pool-q1/figures/opt-A.jpg' },
        { key: 'B', contentLatex: 'ChatGPT', figureSvg: null, figureImageKey: 'questions/pool-q1/figures/opt-B.jpg' },
        { key: 'C', contentLatex: '文心一言', figureSvg: null, figureImageKey: 'questions/pool-q1/figures/opt-C.jpg' },
        { key: 'D', contentLatex: '夸克', figureSvg: null, figureImageKey: 'questions/pool-q1/figures/opt-D.jpg' },
      ],
      parts: [],
      mastered: false,
      favorite: false,
      attemptCount: 2,
      corrections: [],
      topicIds: [],
      similarItems: [],
      normalizedText: '中心对称',
      embedding: null,
      embeddingSpace: '',
      createdAt: '2026-04-02T00:00:00.000Z',
      updatedAt: '2026-04-02T00:00:00.000Z',
    };
    mockApi.listMistakes.mockResolvedValue([mistakeWithOpts]);

    renderWithProviders(
      <Routes>
        <Route path="/mistakes" element={<MistakesPage />} />
      </Routes>,
      ['/mistakes'],
    );

    await screen.findAllByText(/下列四款图标中是中心对称图形的是/);
    const printBtn = screen.getByRole('button', { name: '生成可打印错题练习卷' });
    fireEvent.click(printBtn);

    await waitFor(() => {
      const portal = document.body.querySelector('.print-only-worksheet');
      expect(portal).toBeTruthy();
      const portalImgs = Array.from(portal!.querySelectorAll('img'));
      expect(portalImgs).toHaveLength(4);
      // P0-1: Variant questionId pool-q2 overrides storage key prefix pool-q1!
      expect(portalImgs[0].getAttribute('src')).toContain('/api/questions/pool-q2/options/A/figure');
      expect(portalImgs[3].getAttribute('src')).toContain('/api/questions/pool-q2/options/D/figure');
    });
  });
});
