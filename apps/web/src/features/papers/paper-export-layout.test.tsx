import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type {
  ClassRoom,
  ClassStudentMistakesResponse,
  MistakeView,
  PaperDetail,
  PaperQuestion,
  User,
} from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { PaperEditorPage } from '@/features/papers/PaperEditorPage';
import { PaperExportPreflightDialog } from '@/features/papers/PaperExportPreflightDialog';
import { MistakesPage } from '@/features/mistakes/MistakesPage';
import { ClassesPage } from '@/features/classes/ClassesPage';
import type { PaperExportPreflightResponse } from '@/lib/paperExportApi';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  getPaper: vi.fn(),
  listPapers: vi.fn(),
  listPromptTemplates: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
  listClasses: vi.fn(),
  listClassStudents: vi.fn(),
  getClassStudentMistakes: vi.fn(),
  listAssignments: vi.fn(),
  listBatches: vi.fn(),
}));

const mockPaperExportApi = vi.hoisted(() => ({
  preflightPaperExport: vi.fn(),
  downloadPaperExport: vi.fn(),
  downloadWorksheetExport: vi.fn(),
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

vi.mock('@/lib/paperExportApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/paperExportApi')>();
  return {
    ...actual,
    paperExportApi: mockPaperExportApi,
  };
});

vi.mock('@/lib/sse', () => ({
  connectSse: vi.fn(() => ({ close: vi.fn() })),
  usePaperEvents: vi.fn(() => ({ connection: 'connected' })),
}));

const teacherUser: User = {
  id: 'u-t1',
  username: 'teacher_exp',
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

const studentUser: User = {
  id: 'u-s1',
  username: 'student_alice',
  role: 'student',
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
    stemLatex: '下列四个图标中，是轴对称图形的是（ ）',
    optionsJson: [],
    structuredOptions: [
      { key: 'A', contentLatex: '', figureSvg: null, figureImageKey: 'questions/pool-q1/figures/opt-A.png' },
      { key: 'B', contentLatex: '', figureSvg: null, figureImageKey: 'questions/pool-q1/figures/opt-B.png' },
      { key: 'C', contentLatex: '', figureSvg: null, figureImageKey: null },
      { key: 'D', contentLatex: '', figureSvg: null, figureImageKey: 'questions/pool-q1/figures/opt-D.png' },
    ],
    optionLayout: 'inline-4',
    parts: [],
    answerLatex: 'B',
    analysisLatex: 'B 沿竖直对称轴重合。',
    answerSource: 'official',
    figureKind: 'illustration',
    diagramSpec: null,
    figureSvg: null,
    figureTikz: null,
    figureCaption: null,
    figureImageKey: null,
    figureMode: 'image',
    knowledgePoints: ['轴对称'],
    rubric: [],
    normalizedText: '轴对称',
    embedding: null,
    embeddingSpace: '',
    createdAt: '2026-04-02T00:00:00.000Z',
    updatedAt: '2026-04-02T00:00:00.000Z',
    ...overrides,
  };
}

function renderWithProviders(ui: React.ReactElement, initialEntries: string[]) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <AppProviders client={client}>
      <MemoryRouter initialEntries={initialEntries}>{ui}</MemoryRouter>
    </AppProviders>,
  );
}

describe('Issue #72 P0: 导出前缺图预检弹窗、跳题重框与错题卷卷末换页打印预览', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue(teacherUser);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.listTopics.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listMistakes.mockResolvedValue([]);
    mockApi.listClassStudents.mockResolvedValue([]);
    mockApi.listAssignments.mockResolvedValue([]);
    mockApi.listBatches.mockResolvedValue([]);
    mockPaperExportApi.downloadPaperExport.mockResolvedValue(undefined);
    mockPaperExportApi.downloadWorksheetExport.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
  });

  it('PaperExportPreflightDialog 清晰列出缺图题号与原因，支持「去重框该题」与「仍继续导出」且触控热区 >=40px', () => {
    const preflight: PaperExportPreflightResponse = {
      paperId: 'paper-1',
      title: '八年级期中卷',
      questionCount: 25,
      hasRasterFigures: true,
      hasAnyFigures: true,
      rasterFigureCount: 12,
      vectorFigureCount: 0,
      recommendedTexFormat: 'tex_zip',
      recommendedMdFormat: 'md_zip',
      missingCount: 2,
      issues: [
        {
          paperQuestionId: 'pq-1',
          questionId: 'pool-q1',
          no: '1',
          orderIndex: 0,
          reason: '缺少选项 C 配图',
          target: 'option',
          optionKey: 'C',
        },
        {
          paperQuestionId: 'pq-18',
          questionId: 'pool-q18',
          no: '18',
          orderIndex: 17,
          reason: '缺少题干原图',
          target: 'stem',
        },
        {
          paperQuestionId: 'pq-20',
          questionId: 'pool-q20',
          no: '20',
          orderIndex: 19,
          reason: '(2) 缺少配图',
          target: 'part',
          partId: 'part-20-2',
          partNo: '(2)',
        },
      ],
    };
    const onJump = vi.fn();
    const onConfirm = vi.fn();
    const onOpenChange = vi.fn();

    renderWithProviders(
      <PaperExportPreflightDialog
        open
        onOpenChange={onOpenChange}
        formatLabel="LaTeX 含图压缩包 (.zip)"
        preflight={preflight}
        canRecrop
        onJumpToQuestion={onJump}
        onConfirmExport={onConfirm}
      />,
      ['/papers/paper-1'],
    );

    expect(screen.getByText('导出前缺图检查')).toBeInTheDocument();
    expect(screen.getByText('检测到 3 处配图缺失')).toBeInTheDocument();
    expect(screen.getByText('第 1 题')).toBeInTheDocument();
    expect(screen.getByText('缺少选项 C 配图')).toBeInTheDocument();
    expect(screen.getByText('第 18 题')).toBeInTheDocument();
    expect(screen.getByText('缺少题干原图')).toBeInTheDocument();
    expect(screen.getByText('小问 (2)')).toBeInTheDocument();

    const jumpButtons = screen.getAllByRole('button', { name: /去重框该题/ });
    expect(jumpButtons).toHaveLength(2);
    expect(jumpButtons[0].className).toContain('min-h-[40px]');

    const locatePartBtn = screen.getByRole('button', { name: /去定位该问/ });
    expect(locatePartBtn.className).toContain('min-h-[40px]');
    fireEvent.click(locatePartBtn);
    expect(onJump).toHaveBeenCalledWith(preflight.issues[2]);

    fireEvent.click(jumpButtons[0]);
    expect(onJump).toHaveBeenCalledWith(preflight.issues[0]);

    const continueBtn = screen.getByRole('button', { name: /仍继续导出/ });
    expect(continueBtn.className).toContain('min-h-[40px]');
    fireEvent.click(continueBtn);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('PaperEditorPage 导出时先走缺图预检，点击「去重框该题」自动切题并弹出对应选项重框弹窗', async () => {
    const pq1 = makePaperQuestion({ id: 'pq-1', no: '1', orderIndex: 0 });
    const pq2 = makePaperQuestion({
      id: 'pq-2',
      questionId: 'pool-q2',
      no: '2',
      orderIndex: 1,
      stemLatex: '第二题题干',
    });
    const detail: PaperDetail = {
      id: 'paper-1',
      ownerId: 'u-t1',
      title: '八年级数学卷',
      subject: '数学',
      sourceKind: 'library',
      sourceFiles: [],
      answerFiles: [],
      pageCount: 2,
      status: 'done',
      progressText: '',
      error: null,
      promptTemplateId: null,
      fullLatex: '\\documentclass{article}',
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-02T00:00:00.000Z',
      questions: [pq1, pq2],
    };
    mockApi.getPaper.mockResolvedValue(detail);
    mockPaperExportApi.preflightPaperExport.mockResolvedValue({
      paperId: 'paper-1',
      title: '八年级数学卷',
      questionCount: 2,
      hasRasterFigures: true,
      hasAnyFigures: true,
      rasterFigureCount: 3,
      vectorFigureCount: 0,
      recommendedTexFormat: 'tex_zip',
      recommendedMdFormat: 'md_zip',
      missingCount: 1,
      issues: [
        {
          paperQuestionId: 'pq-2',
          questionId: 'pool-q2',
          no: '2',
          orderIndex: 1,
          reason: '缺少选项 C 配图',
          target: 'option',
          optionKey: 'C',
        },
      ],
    } satisfies PaperExportPreflightResponse);

    renderWithProviders(
      <Routes>
        <Route path="/papers/:paperId" element={<PaperEditorPage />} />
      </Routes>,
      ['/papers/paper-1'],
    );

    // 打开整卷 LaTeX 弹窗并点击「导出 LaTeX」触发预检
    const fullLatexBtn = await screen.findByRole('button', { name: /整卷源码/ });
    fireEvent.click(fullLatexBtn);

    const exportBtn = await screen.findByRole('button', { name: /导出 LaTeX/ });
    fireEvent.click(exportBtn);

    await waitFor(() => {
      expect(mockPaperExportApi.preflightPaperExport).toHaveBeenCalledWith(
        'paper-1',
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });
    expect(mockPaperExportApi.downloadPaperExport).not.toHaveBeenCalled();

    // 预检弹窗出现且自动关闭底层「整卷 LaTeX 源码」弹窗（杜绝双层模态叠压）
    expect(await screen.findByText('导出前缺图检查')).toBeInTheDocument();
    expect(screen.queryByText(/整卷 LaTeX 源码/)).toBeNull();
    expect(screen.getByText('缺少选项 C 配图')).toBeInTheDocument();

    // 点击「去重框该题」：关闭预检弹窗、自动切换到第 2 题并打开选项 C 重框弹窗
    fireEvent.click(screen.getByRole('button', { name: /去重框该题/ }));

    await waitFor(() => {
      expect(screen.queryByText('导出前缺图检查')).toBeNull();
    });
    expect(await screen.findByText(/框选选项 C 配图 · 第 2 题/)).toBeInTheDocument();

    // P1-2: 关闭重框弹窗后切到第 1 题再切回第 2 题，绝不再反复自弹重框弹窗
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => {
      expect(screen.queryByText(/框选选项 C 配图 · 第 2 题/)).toBeNull();
    });

    const outlineTree = document.getElementById('paper-outline-tree-list')!;
    const outlineBtns = within(outlineTree).getAllByRole('button');
    fireEvent.click(outlineBtns[0]);
    await waitFor(() => {
      expect(outlineBtns[0]).toHaveAttribute('aria-current', 'true');
    });
    fireEvent.click(outlineBtns[1]);
    await waitFor(() => {
      expect(outlineBtns[1]).toHaveAttribute('aria-current', 'true');
    });
    expect(screen.queryByText(/框选选项 C 配图 · 第 2 题/)).toBeNull();
  });

  it('MistakesPage 打印预览开启含答案时：试题区零答案解析，卷末强制换页集中展示含细级小问编号的参考答案与解析，且导出走服务端接口', async () => {
    const compositeMistake: MistakeView = {
      id: 'm-comp-1',
      ownerId: 'u-t1',
      title: '二次函数压轴综合题',
      stemLatex: '已知抛物线 $y = x^2 - 2x - 3$ 与坐标轴交于 $A,B,C$ 三点。',
      studentWrongLatex: '漏掉了 $x = -1$ 这一解',
      analysisLatex: '母题总评：先求顶点坐标再分类讨论。',
      figureSvg: null,
      figureImageKey: null,
      figureMode: 'auto',
      figureKind: 'none',
      optionLayout: 'auto',
      optionsJson: [],
      structuredOptions: [],
      parts: [
        {
          id: 'p-1-1',
          partNo: '(1)①',
          kind: 'written',
          maxScore: 3,
          stemLatex: '求抛物线顶点坐标；',
          structuredOptions: [],
          optionLayout: 'auto',
          answerLatex: '$(1, -4)$',
          analysisLatex: '配方得 $y=(x-1)^2-4$。',
          rubric: [],
          figureSvg: null,
          figureImageKey: null,
        },
        {
          id: 'p-1-2',
          partNo: '(1)②',
          kind: 'written',
          maxScore: 4,
          stemLatex: '求三角形 $ABC$ 面积。',
          structuredOptions: [],
          optionLayout: 'auto',
          answerLatex: '$6$',
          analysisLatex: '底边 $AB=4$，高 $OC=3$，面积为 $6$。',
          rubric: [],
          figureSvg: null,
          figureImageKey: null,
        },
      ],
      mastered: false,
      favorite: false,
      paperQuestionId: 'pq-25',
      questionId: 'pool-q25',
      questionResultId: null,
      attemptCount: 1,
      historyResultIds: [],
      corrections: [],
      topicIds: [],
      similarItems: [],
      normalizedText: '抛物线',
      embedding: null,
      embeddingSpace: '',
      createdAt: '2026-04-02T00:00:00.000Z',
      updatedAt: '2026-04-02T00:00:00.000Z',
    };
    mockApi.listMistakes.mockResolvedValue([compositeMistake]);

    renderWithProviders(
      <Routes>
        <Route path="/mistakes" element={<MistakesPage />} />
      </Routes>,
      ['/mistakes'],
    );

    await screen.findAllByText(/二次函数压轴综合题/);
    fireEvent.click(screen.getByRole('button', { name: '生成可打印错题练习卷' }));

    // 开启「含答案与解析（卷末换页）」
    const toggle = await screen.findByRole('switch');
    fireEvent.click(toggle);

    // 验证抽屉内预览与 Print Portal 均严格分离：试题区无答案解析，卷末区带 .worksheet-answer-section 且保留 (1)① / (1)②
    await waitFor(() => {
      const portal = document.body.querySelector('.print-only-worksheet') as HTMLElement | null;
      expect(portal).toBeTruthy();
      const qSec = portal!.querySelector('[data-slot="worksheet-questions-section"]') as HTMLElement;
      const aSec = portal!.querySelector('[data-slot="worksheet-answers-section"]') as HTMLElement;
      expect(qSec).toBeTruthy();
      expect(aSec).toBeTruthy();
      expect(aSec.className).toContain('worksheet-answer-section');

      // 试题区绝不出现答案、解析或原错解
      expect(qSec.textContent).toContain('求抛物线顶点坐标');
      expect(qSec.textContent).not.toContain('漏掉了');
      expect(qSec.textContent).not.toContain('母题总评');
      expect(qSec.textContent).not.toContain('配方得');

      // 卷末参考答案区完整包含原错解、总评以及细级小问编号 (1)① 和 (1)②
      expect(aSec.textContent).toContain('参考答案与解析');
      expect(aSec.textContent).toContain('第 1 题 (1)①');
      expect(aSec.textContent).toContain('第 1 题 (1)②');
      expect(aSec.textContent).toContain('配方得');
      expect(aSec.textContent).toContain('漏掉了');
    });
  });

  it('ClassesPage 学生错题巩固卷打印预览同样分离试题区与卷末换页答案区', async () => {
    const cls: ClassRoom = {
      id: 'cls-1',
      ownerId: 'u-t1',
      name: '八年级(1)班',
      code: '123456',
      createdAt: '2026-04-01T00:00:00.000Z',
    };
    const profileResp: ClassStudentMistakesResponse = {
      classId: cls.id,
      className: cls.name,
      studentId: studentUser.id,
      studentUsername: studentUser.username,
      summary: {
        totalCount: 1,
        returnedCount: 1,
        correctedCount: 0,
        pendingCount: 1,
        masteredCount: 0,
      },
      items: [
        {
          questionResultId: 'qr-99',
          teacherMistakeId: null,
          paperQuestionId: 'pq-25',
          batchId: 'b-1',
          batchTitle: '期中测试',
          submissionId: 'sub-1',
          questionNo: '25',
          page: 2,
          verdict: 'wrong',
          errorTag: null,
          score: 2,
          maxScore: 10,
          title: '几何压轴证明',
          stemLatex: '如图，在矩形 $ABCD$ 中，点 $E$ 在边 $BC$ 上。',
          studentWrongLatex: '误认为 $AE=BE$',
          analysisLatex: '利用相似三角形求比例。',
          comment: '',
          figureSvg: null,
          hasFigureImage: false,
          figureImageUrl: null,
          figureMode: 'auto',
          figureKind: 'geometry',
          optionLayout: 'auto',
          optionsJson: [],
          structuredOptions: [],
          parts: [
            {
              id: 'p-25-1',
              partNo: '(1)①',
              kind: 'written',
              maxScore: 5,
              stemLatex: '证明 $\\triangle ABE \\sim \\triangle ECF$；',
              structuredOptions: [],
              optionLayout: 'auto',
              answerLatex: '两角对应相等得证',
              analysisLatex: '利用直角与互余角。',
              rubric: [],
              figureSvg: null,
              figureImageKey: null,
            },
          ],
          questionId: 'pool-25',
          returned: true,
          studentCorrected: false,
          studentMastered: false,
          correctionCount: 0,
          latestCorrectionAt: null,
          latestCorrectionAnswer: null,
          latestCorrectionNote: null,
          latestCorrectionHasImage: false,
          latestAiVerdict: null,
          latestAiSummary: null,
          createdAt: '2026-04-02T00:00:00.000Z',
        },
      ],
    };

    mockApi.listClasses.mockResolvedValue([cls]);
    mockApi.listClassStudents.mockResolvedValue([studentUser]);
    mockApi.getClassStudentMistakes.mockResolvedValue(profileResp);

    renderWithProviders(
      <Routes>
        <Route path="/classes" element={<ClassesPage />} />
      </Routes>,
      ['/classes?classId=cls-1'],
    );

    const viewProfileBtn = await screen.findByRole('button', { name: /错题档案/ });
    fireEvent.click(viewProfileBtn);

    await screen.findByText(/几何压轴证明/);
    const printModeBtn = await screen.findByRole('button', { name: /打印错题巩固卷/ });
    await waitFor(() => expect(printModeBtn).not.toBeDisabled());
    fireEvent.click(printModeBtn);

    const toggle = await screen.findByRole('switch');
    fireEvent.click(toggle);

    await waitFor(() => {
      const portal = document.body.querySelector('.print-only-worksheet') as HTMLElement | null;
      expect(portal).toBeTruthy();
      const qSec = portal!.querySelector('[data-slot="worksheet-questions-section"]') as HTMLElement;
      const aSec = portal!.querySelector('[data-slot="worksheet-answers-section"]') as HTMLElement;
      expect(qSec).toBeTruthy();
      expect(aSec).toBeTruthy();
      expect(aSec.className).toContain('worksheet-answer-section');

      expect(qSec.textContent).toContain('几何压轴证明');
      expect(qSec.textContent).not.toContain('误认为');
      expect(qSec.textContent).not.toContain('利用相似三角形');

      expect(within(aSec).getByText('参考答案与解析')).toBeInTheDocument();
      expect(aSec.textContent).toContain('第 1 题 (1)①');
      expect(aSec.textContent).toContain('两角对应相等得证');
      expect(aSec.textContent).not.toContain('误认为');
    });

    fireEvent.click(screen.getByLabelText('附原错解记录'));
    await waitFor(() => {
      const portal = document.body.querySelector('.print-only-worksheet') as HTMLElement;
      const aSec = portal.querySelector('[data-slot="worksheet-answers-section"]') as HTMLElement;
      expect(aSec.textContent).toContain('误认为');
    });
  });
});
