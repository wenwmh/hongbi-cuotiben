import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import type { BatchDetail, PoolQuestionView, SubmissionDetail } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { formatMathSummaryText, MathText } from '@/components/MathText';
import { buildCompactJudgmentModel } from '@/features/batches/CompactReviewEvidence';
import { SubmissionGradePage } from '@/features/batches/SubmissionGradePage';
import { bumpSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import { Bank } from '../bank/Bank';
import { cleanQuestionPreviewText, QuestionDeleteDialog } from './QuestionDeleteDialog';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listClasses: vi.fn(),
  listPoolQuestions: vi.fn(),
  getPoolQuestion: vi.fn(),
  verifyPoolQuestion: vi.fn(),
  deletePoolQuestion: vi.fn(),
  getBatch: vi.fn(),
  getSubmission: vi.fn(),
  getBatchStats: vi.fn(),
  listPapers: vi.fn(),
  listPromptTemplates: vi.fn(),
  patchResult: vi.fn(),
  getLastUndoToken: vi.fn(),
}));

const mockDeleteApi = vi.hoisted(() => ({
  previewDelete: vi.fn(),
  deletePoolQuestion: vi.fn(),
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { ...actual.api, ...mockApi },
  };
});

vi.mock('@/lib/questionDeleteApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/questionDeleteApi')>();
  return {
    ...actual,
    questionDeleteApi: mockDeleteApi,
  };
});

function makePoolQ(overrides: Partial<PoolQuestionView> & { id: string }): PoolQuestionView {
  return {
    ownerId: 'u-t1',
    poolStatus: 'verified',
    subject: '数学',
    kind: 'choice',
    defaultMaxScore: 3,
    stemLatex: '默认题干',
    optionsJson: [],
    structuredOptions: [],
    optionLayout: 'auto',
    parts: [],
    answerLatex: 'C',
    analysisLatex: '',
    answerSource: 'teacher',
    figureKind: 'none',
    diagramSpec: null,
    figureSvg: null,
    figureTikz: null,
    figureCaption: null,
    figureImageKey: null,
    figureMode: 'auto',
    knowledgePoints: ['圆的性质'],
    rubric: [],
    contentFingerprint: overrides.id,
    variantOfId: null,
    usageCount: 1,
    normalizedText: '',
    embedding: null,
    embeddingSpace: '',
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    ...overrides,
  };
}

function renderWithClient(ui: React.ReactElement, initialEntries: string[] = ['/'], customClient?: QueryClient) {
  const qc = customClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    qc,
    ...render(
      <MemoryRouter initialEntries={initialEntries}>
        <AppProviders client={qc}>{ui}</AppProviders>
      </MemoryRouter>,
    ),
  };
}

describe('审卷台精减紧凑化 + 客观题收拢原题与切片 + 题库卡片降噪与分桶删题', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockApi.me.mockResolvedValue({ id: 'u-t1', username: 'teacher', role: 'teacher', prefs: {} });
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.getBatchStats.mockResolvedValue([]);
    mockApi.getLastUndoToken.mockReturnValue(null);
  });

  afterEach(() => {
    cleanup();
  });

  it('cleanQuestionPreviewText 彻底净化裸 LaTeX（\\odot、\\frac32、\\triangle、\\angle）并单行截断', () => {
    const cleaned1 = cleanQuestionPreviewText(
      String.raw`如图，已知AB是\odot O的直径，点C在\odot O上，\angle COB=2\angle PCB，\triangle ABC为等腰三角形。`,
      40,
    );
    expect(cleaned1).toContain('⊙O');
    expect(cleaned1).toContain('∠COB');
    expect(cleaned1).not.toMatch(/\\odot|\\angle|\\triangle/);
    expect(cleaned1.length).toBeLessThanOrEqual(41);

    const cleaned2 = cleanQuestionPreviewText(
      String.raw`光线经过点B(3,\frac32)，则OP的长度为\sqrt2。`,
      40,
    );
    expect(cleaned2).toContain('3/2');
    expect(cleaned2).toContain('√2');
    expect(cleaned2).not.toMatch(/\\frac|\\sqrt/);
  });

  it('审卷台问题 1 & 2：大题消除焦点/评语复读且默认收拢分小问与原题；选择题/填空题无论对错默认收起原题与切片', async () => {
    const batch: BatchDetail = {
      id: 'b-compact',
      ownerId: 'u-t1',
      title: '八年级数学周测',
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
      createdAt: '2026-12-16T00:00:00.000Z',
      paper: null,
      submissions: [
        {
          id: 'sub-c1',
          batchId: 'b-compact',
          studentId: null,
          label: '王同学',
          sourceFiles: [{ key: 'p1', mime: 'image/png', name: 'p1.png', bytes: 1024 }],
          pageCount: 4,
          status: 'done',
          progressText: '',
          error: null,
          totalScore: 5,
          maxScore: 12,
          needsReviewCount: 1,
          exportKey: null,
          exportDetailedKey: null,
          answerSheetWarning: null,
          createdAt: '2026-12-16T00:00:00.000Z',
          updatedAt: '2026-12-16T00:00:00.000Z',
        },
      ],
    };

    const sub: SubmissionDetail = {
      ...batch.submissions[0],
      results: [
        // 第 19 题：大题 + 待裁定焦点 + partResults + 切片 + 原题
        {
          id: 'res-19',
          submissionId: 'sub-c1',
          paperQuestionId: 'pq-19',
          orderIndex: 0,
          questionNo: '19',
          page: 4,
          pages: [4],
          anchorY: 320,
          selectedOption: null,
          answerRegions: [{ page: 4, bbox: [100, 100, 700, 500], kind: 'annotated_figure' }],
          answerSliceKey: 'slice-19',
          partResults: [
            {
              partId: 'p1',
              partNo: '(1)',
              verdict: 'partial',
              score: 1,
              maxScore: 2,
              studentAnswerLatex: 'PA = PB',
              studentSteps: [],
              stepScores: [],
              errorTag: null,
              comment: '请保留作图圆弧痕迹。',
            },
            {
              partId: 'p2',
              partNo: '(2)',
              verdict: 'correct',
              score: 4,
              maxScore: 4,
              studentAnswerLatex: 'CP = \\frac{1}{3}AC',
              studentSteps: [],
              stepScores: [],
              errorTag: null,
              comment: '证明思路清晰。',
            },
          ],
          verdict: 'partial',
          score: 5,
          maxScore: 6,
          status: 'needs_review',
          studentAnswerLatex: '(1) PA=PB (2) CP=\\frac{1}{3}AC',
          studentSteps: ['步骤 1', '步骤 2'],
          stepScores: [],
          stepScoresOverridden: false,
          errorTag: 'reading',
          comment: '点P的位置和证明思路正确。放大后仅见等长标记，未看清作AB垂直平分线的圆弧，请复核原卷是否留有浅色作图痕迹。',
          wrongExcerptLatex: null,
          teacherOverridden: false,
          aiMeta: null,
          recheck: null,
          updatedAt: '2026-12-16T00:00:00.000Z',
          paperQuestion: {
            id: 'pq-19',
            paperId: 'paper-1',
            ownerId: 'u-t1',
            orderIndex: 0,
            no: '19',
            kind: 'written',
            maxScore: 6,
            stemLatex: '如图，在Rt\\triangle ABC中，\\angle A=30^\\circ，\\angle C=90^\\circ。',
            optionsJson: [],
            structuredOptions: [],
            optionLayout: 'auto',
            parts: [],
            answerLatex: '',
            analysisLatex: '',
            answerSource: 'none',
            figureKind: 'geometry',
            diagramSpec: null,
            figureSvg: null,
            figureTikz: null,
            figureCaption: null,
            figureImageKey: null,
            figureMode: 'auto',
            knowledgePoints: [],
            rubric: [],
            normalizedText: '',
            embedding: null,
            embeddingSpace: '',
            createdAt: '2026-12-16T00:00:00.000Z',
            updatedAt: '2026-12-16T00:00:00.000Z',
          },
        },
        // 第 6 题：错选 D 的选择题（无参考答案且 paperQuestion.kind 被标成 written 仍可通过题干选项+单字母作答识别！）
        {
          id: 'res-6',
          submissionId: 'sub-c1',
          paperQuestionId: 'pq-6',
          orderIndex: 1,
          questionNo: '6',
          page: 1,
          pages: [1],
          anchorY: 160,
          selectedOption: null,
          answerRegions: [{ page: 1, bbox: [120, 120, 320, 220], kind: 'work' }],
          answerSliceKey: 'slice-6',
          partResults: [],
          verdict: 'wrong',
          score: 0,
          maxScore: 3,
          status: 'ok',
          studentAnswerLatex: 'D',
          studentSteps: [],
          stepScores: [],
          stepScoresOverridden: false,
          errorTag: 'concept',
          comment: '应选C。等腰三角形的“三线合一”指顶角平分线、底边上的中线和底边上的高重合。',
          wrongExcerptLatex: null,
          teacherOverridden: false,
          aiMeta: null,
          recheck: null,
          updatedAt: '2026-12-16T00:00:00.000Z',
          paperQuestion: {
            id: 'pq-6',
            paperId: 'paper-1',
            ownerId: 'u-t1',
            orderIndex: 1,
            no: '6',
            kind: 'written',
            maxScore: 3,
            stemLatex: '6. (3分) 下列说法错误的是 ( )\nA. 有一个角是60°的等腰三角形是等边三角形\nB. 两角相等则对边相等\nC. 三线合一\nD. 三角相等是等边三角形',
            optionsJson: [],
            structuredOptions: [],
            optionLayout: 'auto',
            parts: [],
            answerLatex: '',
            analysisLatex: '',
            answerSource: 'none',
            figureKind: 'none',
            diagramSpec: null,
            figureSvg: null,
            figureTikz: null,
            figureCaption: null,
            figureImageKey: null,
            figureMode: 'auto',
            knowledgePoints: [],
            rubric: [],
            normalizedText: '',
            embedding: null,
            embeddingSpace: '',
            createdAt: '2026-12-16T00:00:00.000Z',
            updatedAt: '2026-12-16T00:00:00.000Z',
          },
        },
        // 第 11 题：错答填空题 -> 同样默认隐藏原题与切片
        {
          id: 'res-11',
          submissionId: 'sub-c1',
          paperQuestionId: 'pq-11',
          orderIndex: 2,
          questionNo: '11',
          page: 2,
          pages: [2],
          anchorY: 180,
          selectedOption: null,
          answerRegions: [{ page: 2, bbox: [120, 120, 320, 220], kind: 'work' }],
          answerSliceKey: 'slice-11',
          partResults: [],
          verdict: 'wrong',
          score: 0,
          maxScore: 3,
          status: 'ok',
          studentAnswerLatex: '4',
          studentSteps: [],
          stepScores: [],
          stepScoresOverridden: false,
          errorTag: 'calculation',
          comment: '正确答案应为 6。',
          wrongExcerptLatex: null,
          teacherOverridden: false,
          aiMeta: null,
          recheck: null,
          updatedAt: '2026-12-16T00:00:00.000Z',
          paperQuestion: {
            id: 'pq-11',
            paperId: 'paper-1',
            ownerId: 'u-t1',
            orderIndex: 2,
            no: '11',
            kind: 'fill',
            maxScore: 3,
            stemLatex: '已知 $2x=12$，则 $x=$ ____。',
            optionsJson: [],
            structuredOptions: [],
            optionLayout: 'auto',
            parts: [],
            answerLatex: '6',
            analysisLatex: '',
            answerSource: 'teacher',
            figureKind: 'none',
            diagramSpec: null,
            figureSvg: null,
            figureTikz: null,
            figureCaption: null,
            figureImageKey: null,
            figureMode: 'auto',
            knowledgePoints: [],
            rubric: [],
            normalizedText: '',
            embedding: null,
            embeddingSpace: '',
            createdAt: '2026-12-16T00:00:00.000Z',
            updatedAt: '2026-12-16T00:00:00.000Z',
          },
        },
      ],
    };

    mockApi.getBatch.mockResolvedValue(batch);
    mockApi.getSubmission.mockResolvedValue(sub);

    renderWithClient(
      <Routes>
        <Route path="/batches/:batchId/submissions/:submissionId" element={<SubmissionGradePage />} />
      </Routes>,
      ['/batches/b-compact/submissions/sub-c1'],
    );

    fireEvent.click(await screen.findByRole('button', { name: '整卷列表' }));
    const card19 = await waitFor(() => {
      const el = document.querySelector('[data-result-card="expanded"][data-result-id="res-19"]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });

    // 1. 第 19 题：单一焦点/评语区，绝不上下重复打印两遍同一句
    const focusMatches = card19.textContent?.match(/点P的位置和证明思路正确/g) ?? [];
    expect(focusMatches).toHaveLength(1);
    expect(within(card19).queryByText('AI 批改评语')).toBeNull();
    expect(within(card19).getByText('待裁定焦点')).toBeInTheDocument();

    // 2. 第 19 题：分小问默认收拢为单行得分胶囊条，点开才见详细评语
    const partToggle = within(card19).getByRole('button', { name: /分小问判分明细/ });
    expect(partToggle).toHaveAttribute('aria-expanded', 'false');
    expect(partToggle).toHaveTextContent('1/2');
    expect(partToggle).toHaveTextContent('4/4');
    expect(within(card19).queryByText('请保留作图圆弧痕迹。')).toBeNull();
    fireEvent.click(partToggle);
    expect(within(card19).getByText('请保留作图圆弧痕迹。')).toBeInTheDocument();

    // 3. 第 19 题：大题保留原卷切片，原题默认收拢为单行「展开」
    expect(within(card19).getByText('学生原卷作答与辅助线切片')).toBeInTheDocument();
    const stemToggle19 = within(card19).getByRole('button', { name: /原题.*展开/ });
    expect(stemToggle19).toHaveAttribute('aria-expanded', 'false');

    // 4. 第 6 题（错选 D）：默认不铺开原题和原卷切片，仅保留轻按钮
    const card6 = document.querySelector('[data-result-card="expanded"][data-result-id="res-6"]') as HTMLElement;
    expect(card6).toBeTruthy();
    expect(within(card6).queryByText(/下列说法错误的是/)).toBeNull();
    expect(within(card6).queryByAltText(/学生原卷/)).toBeNull();
    const showStem6 = within(card6).getByRole('button', { name: '查看原题' });
    const showSlice6 = within(card6).getByRole('button', { name: '查看原卷切片' });
    fireEvent.click(showStem6);
    expect(within(card6).getByText(/下列说法错误的是/)).toBeInTheDocument();
    fireEvent.click(showSlice6);
    expect(within(card6).getByAltText(/学生原卷/)).toHaveAttribute('src', '/api/results/res-6/slice?v=slice-6');

    // 5. 第 11 题（错答填空）：同样默认收起原题与原卷切片
    const card11 = document.querySelector('[data-result-card="expanded"][data-result-id="res-11"]') as HTMLElement;
    expect(card11).toBeTruthy();
    expect(within(card11).queryByAltText(/学生原卷/)).toBeNull();
    expect(within(card11).getByRole('button', { name: '查看原题' })).toBeInTheDocument();
    expect(within(card11).getByRole('button', { name: '查看原卷切片' })).toBeInTheDocument();
  });

  it('题库问题 3 & 4：卡片降噪移除两行刷屏提示，支持全选引用题联动删除闲置卷、净化 LaTeX 明细，且全锁定时不显示灰化红框按钮', async () => {
    const qDirect = makePoolQ({
      id: 'q-direct',
      usageCount: 0,
      stemLatex: String.raw`求 \odot O 中 \frac32 弦对应的圆心角`,
      figureSvg: '<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="8"/></svg>',
      figureKind: 'geometry',
    });
    const qIdle = makePoolQ({
      id: 'q-idle',
      usageCount: 1,
      stemLatex: String.raw`如图，\triangle ABC 内接于 \odot O，求 \angle A`,
      figureSvg: '<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="8"/></svg>',
      figureKind: 'geometry',
    });
    const qBlocked = makePoolQ({
      id: 'q-blocked',
      usageCount: 1,
      stemLatex: String.raw`已知直线 l 与 \odot O 相切于点 A`,
    });

    let liveRows = [qDirect, qIdle, qBlocked];
    mockApi.listPoolQuestions.mockImplementation(async () => ({
      items: liveRows,
      total: liveRows.length,
    }));
    mockApi.getPoolQuestion.mockResolvedValue({
      ...qIdle,
      papers: [{ paperId: 'p-idle', title: '八年级练习卷', no: '3', maxScore: 3 }],
    });
    mockDeleteApi.previewDelete.mockResolvedValue({
      items: [
        { id: 'q-direct', category: 'direct', usageCount: 0, reason: null, papers: [] },
        {
          id: 'q-idle',
          category: 'detachable',
          usageCount: 1,
          reason: null,
          papers: [{ paperId: 'p-idle', title: '八年级练习卷', no: '3', idle: true, blockReason: null }],
        },
        {
          id: 'q-blocked',
          category: 'blocked',
          usageCount: 1,
          reason: '已有历史批改记录',
          papers: [{ paperId: 'p-used', title: '期中统考卷', no: '5', idle: false, blockReason: '关联试卷《期中统考卷》已有历史答卷' }],
        },
      ],
      summary: { total: 3, direct: 1, detachable: 1, blocked: 1 },
    });
    mockDeleteApi.deletePoolQuestion.mockImplementation(async (id: string) => {
      liveRows = liveRows.filter((r) => r.id !== id);
    });

    renderWithClient(<Bank papers={[]} initialQuery="" upload={vi.fn()} />);

    // 1. 卡片降噪：刷屏提示彻底消失，引用来源收敛进更多操作菜单
    await screen.findByText('共 3 题');
    expect(screen.queryByText(/须先从相关试卷移除才能删题/)).toBeNull();
    expect(screen.queryByText(/重绘会更新题库配图，关联错题和历史答卷中的配图也可能变化/)).toBeNull();

    fireEvent.keyDown(screen.getByRole('button', { name: '第 2 题更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /引用来源（1 次）/ }));
    expect(await screen.findByRole('link', { name: /《八年级练习卷》· 第 3 题/ })).toBeInTheDocument();

    // 每张卡（含 usageCount > 0）的更多操作菜单中均有删除题目入口
    expect(screen.getByRole('button', { name: '第 1 题更多操作' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '第 2 题更多操作' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '第 3 题更多操作' })).toBeEnabled();

    // 2. 全选 3 题 -> 顶部删除按钮为「删除（3）」且可用
    fireEvent.click(screen.getByRole('checkbox', { name: '全选本页' }));
    const bulkDelBtn = screen.getByRole('button', { name: '删除（3）' });
    expect(bulkDelBtn).toBeEnabled();
    fireEvent.click(bulkDelBtn);

    const dialog = await screen.findByRole('alertdialog');
    expect(await within(dialog).findByText('可直接删除 1 题')).toBeInTheDocument();
    expect(within(dialog).getByText('仅被闲置试卷引用 1 题')).toBeInTheDocument();
    expect(within(dialog).getByText(/关联历史答卷\/在用作业 1 题/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '确认删除 1 道题' })).toBeInTheDocument();

    // 展开题目明细，验证零裸 LaTeX 泄漏
    fireEvent.click(within(dialog).getByRole('button', { name: /查看题目明细（3 题）/ }));
    const detailList = dialog.querySelector('[data-slot="delete-detail-list"]') as HTMLElement;
    expect(detailList.textContent).toContain('⊙O');
    expect(detailList.textContent).toContain('3/2');
    expect(detailList.textContent).not.toMatch(/\\odot|\\frac32|\\triangle|\\angle/);

    // 勾选「同时从闲置试卷移出并删除」-> 主按钮实时变为「确认删除 2 道题」
    fireEvent.click(within(dialog).getByRole('checkbox'));
    const confirmTwo = within(dialog).getByRole('button', { name: '确认删除 2 道题' });
    fireEvent.click(confirmTwo);

    await waitFor(() => {
      expect(mockDeleteApi.deletePoolQuestion).toHaveBeenCalledTimes(2);
    });
    expect(mockDeleteApi.deletePoolQuestion).toHaveBeenCalledWith('q-direct', qDirect.updatedAt, false);
    expect(mockDeleteApi.deletePoolQuestion).toHaveBeenCalledWith('q-idle', qIdle.updatedAt, true);

    // 3. 单独点击被历史记录锁定的第 1 题（此时列表只剩 q-blocked）-> 弹窗显示「暂无法直接删除所选题目」与「知道了」，绝无红框确认删除按钮
    mockDeleteApi.previewDelete.mockResolvedValueOnce({
      items: [
        {
          id: 'q-blocked',
          category: 'blocked',
          usageCount: 1,
          reason: '已有历史批改记录',
          papers: [],
        },
      ],
      summary: { total: 1, direct: 0, detachable: 0, blocked: 1 },
    });
    await screen.findByText('共 1 题');
    fireEvent.keyDown(screen.getByRole('button', { name: '第 1 题更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除题目' }));
    const blockedDialog = await screen.findByRole('alertdialog');
    expect(await within(blockedDialog).findByText('暂无法直接删除所选题目')).toBeInTheDocument();
    expect(within(blockedDialog).getByRole('button', { name: '知道了' })).toBeInTheDocument();
    expect(within(blockedDialog).queryByRole('button', { name: /确认删除/ })).toBeNull();
  });

  it('P1-1 & P1-2：首帧不闪现删除按钮、遗漏 ID 保守归入受保护、切号 sessionEpoch/StaleSessionError 静默丢弃', async () => {
    const qUsed = makePoolQ({ id: 'q-used', usageCount: 2, stemLatex: '被历史答卷锁定题' });
    const qOmittedDirect = makePoolQ({ id: 'q-omitted-zero', usageCount: 0, stemLatex: '服务端遗漏题 A' });
    const qOmittedUsed = makePoolQ({ id: 'q-omitted-used', usageCount: 1, stemLatex: '服务端遗漏题 B' });

    // 1. 首帧挂起检查：绝不露出红色「确认删除」按钮
    let resolvePreview!: (value: unknown) => void;
    let rejectPreview!: (err: unknown) => void;
    let capturedSignal: AbortSignal | undefined;
    mockDeleteApi.previewDelete.mockImplementationOnce(
      (_ids: string[], opts?: { signal?: AbortSignal }) => {
        capturedSignal = opts?.signal;
        return new Promise((resolve, reject) => {
          resolvePreview = resolve;
          rejectPreview = reject;
        });
      },
    );

    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    const { rerender } = render(
      <QuestionDeleteDialog
        open={true}
        rows={[qUsed]}
        allPageItems={[qUsed]}
        busySkipped={[]}
        inBasketIds={new Set()}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );

    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText('正在检查 1 道题的引用状态…')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: /确认删除/ })).toBeNull();

    // 2. P1-1：在途触发 bumpSessionEpoch + StaleSessionError -> 静默丢弃，绝不落降级错误文案
    bumpSessionEpoch();
    rejectPreview(new StaleSessionError());
    await waitFor(() => {
      expect(mockDeleteApi.previewDelete).toHaveBeenCalledTimes(1);
    });
    expect(within(dialog).queryByText(/引用状态检查暂时不可用/)).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /确认删除/ })).toBeNull();
    expect(capturedSignal?.aborted).toBe(false);

    // 3. P1-2：服务端响应遗漏 ID（即便前端 usageCount 为 0 或 >0）-> 全部保守归入 blocked，绝不划为 direct
    mockDeleteApi.previewDelete.mockResolvedValueOnce({
      items: [],
      summary: { total: 0, direct: 0, detachable: 0, blocked: 0 },
    });
    rerender(
      <QuestionDeleteDialog
        open={true}
        rows={[qOmittedDirect, qOmittedUsed]}
        allPageItems={[qOmittedDirect, qOmittedUsed]}
        busySkipped={[]}
        inBasketIds={new Set()}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );

    expect(await within(dialog).findByText('暂无法直接删除所选题目')).toBeInTheDocument();
    expect(within(dialog).getByText(/关联历史答卷\/在用作业 2 题/)).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: /确认删除/ })).toBeNull();
    // 展开明细确认两条均为受保护状态而非「直接删除」
    fireEvent.click(within(dialog).getByRole('button', { name: /查看题目明细（2 题）/ }));
    const list = dialog.querySelector('[data-slot="delete-detail-list"]') as HTMLElement;
    expect(list.textContent).not.toContain('直接删除');
    expect(list.textContent).toContain('状态未确认，已跳过保护');
    expect(list.textContent).toContain('试卷引用 1 次');

    // 避免 TS unused warning
    expect(typeof resolvePreview).toBe('function');
  });

  it('P2-1..4：\\odot/\\frac32/\\right. 渲染净化、无「本页第 0 题」、recheckPending 教师改评可见、筛选取消中止与 detachUnused 缓存失效', async () => {
    // 1. P2-1：MathText 裸 LaTeX 渲染 \odot O 与 formatMathSummaryText 清洗 \odot / \frac32 / \sqrt2 + \right. 无残留句点
    expect(formatMathSummaryText(String.raw`已知 AB 是 \odot O 的直径，比为 \frac32，长为 \sqrt2`)).toBe(
      '已知 AB 是 ⊙O 的直径，比为 3/2，长为 √2',
    );
    expect(cleanQuestionPreviewText(String.raw`\left.\frac32\right. 半径`, 30)).toBe('3/2 半径');
    const { container: mathContainer, unmount: unmountMath } = render(
      <MathText text={String.raw`如图，已知 AB 是 \odot O 的直径`} />,
    );
    const katexHtml = mathContainer.querySelector('.katex-html');
    expect(katexHtml).not.toBeNull();
    expect(katexHtml?.textContent).toContain('⊙');
    expect(katexHtml?.textContent).not.toContain('\\odot');
    unmountMath();

    // 2. P2-2：单题直删时若列表刷新移除了该题，绝不渲染「本页第 0 题」
    const qOrphan = makePoolQ({ id: 'q-orphan', usageCount: 0, stemLatex: '求 $x+1=2$' });
    const { unmount: unmountSingle } = render(
      <QuestionDeleteDialog
        open={true}
        rows={[qOrphan]}
        allPageItems={[]}
        busySkipped={[]}
        inBasketIds={new Set()}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );
    const singleDialog = screen.getByRole('alertdialog');
    expect(singleDialog.textContent).not.toContain('本页第 0 题');
    expect(singleDialog.textContent).toContain('求 x+1=2');
    unmountSingle();

    // 3. P2-3：recheckPending + teacherOverridden 时直接展示「教师评语：」而非隐藏为「主审评语：」
    const overriddenModel = buildCompactJudgmentModel({
      needsReview: true,
      triageFocusSummary: '复核提示分数分歧',
      sanitizedComment: '老师核实后按步骤给 4 分',
      recheckPending: true,
      teacherOverridden: true,
    });
    expect(overriddenModel.collapsible).toBe(false);
    expect(overriddenModel.leadText).toContain('教师评语：老师核实后按步骤给 4 分');
    expect(overriddenModel.leadText).not.toContain('主审评语：');

    // 4. P2-4：在途 previewDelete 切换筛选时中止 AbortSignal + detachUnused=true 触发完整缓存失效
    const qIdle = makePoolQ({ id: 'q-cache-idle', usageCount: 1, stemLatex: '联动缓存测试题' });
    mockApi.listPoolQuestions.mockResolvedValue({ items: [qIdle], total: 1 });
    let pendingSignal: AbortSignal | undefined;
    mockDeleteApi.previewDelete.mockImplementationOnce(
      (_ids: string[], opts?: { signal?: AbortSignal }) => {
        pendingSignal = opts?.signal;
        return new Promise(() => {});
      },
    );

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderWithClient(<Bank papers={[]} initialQuery="" upload={vi.fn()} />, ['/'], qc);

    await screen.findByText('共 1 题');
    fireEvent.keyDown(screen.getByRole('button', { name: '第 1 题更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除题目' }));
    await screen.findByRole('alertdialog');
    expect(pendingSignal?.aborted).toBe(false);

    // 取消弹窗应立即中止在途 previewDelete
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(pendingSignal?.aborted).toBe(true);

    // 再次打开并勾选联动删闲置卷 -> 确认 refreshSharedQuestion 失效全部关联缓存键
    mockDeleteApi.previewDelete.mockResolvedValueOnce({
      items: [
        {
          id: 'q-cache-idle',
          category: 'detachable',
          usageCount: 1,
          reason: null,
          papers: [{ paperId: 'p-1', title: '闲置卷', no: '1', idle: true, blockReason: null }],
        },
      ],
      summary: { total: 1, direct: 0, detachable: 1, blocked: 0 },
    });
    mockDeleteApi.deletePoolQuestion.mockResolvedValueOnce(undefined);

    fireEvent.keyDown(screen.getByRole('button', { name: '第 1 题更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除题目' }));
    const detachDialog = await screen.findByRole('alertdialog');
    await within(detachDialog).findByText('仅被闲置试卷引用 1 题');
    fireEvent.click(within(detachDialog).getByRole('checkbox'));
    fireEvent.click(within(detachDialog).getByRole('button', { name: '确认删除 1 道题' }));

    await waitFor(() => {
      expect(mockDeleteApi.deletePoolQuestion).toHaveBeenCalledWith('q-cache-idle', qIdle.updatedAt, true);
    });
    await waitFor(() => {
      const keys = invalidateSpy.mock.calls.map((c) => JSON.stringify((c[0] as { queryKey?: unknown })?.queryKey));
      expect(keys).toContain(JSON.stringify(['papers']));
      expect(keys).toContain(JSON.stringify(['paper']));
      expect(keys).toContain(JSON.stringify(['pool-questions']));
      expect(keys).toContain(JSON.stringify(['question-references']));
    });
  });
});
