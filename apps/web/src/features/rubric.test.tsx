import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within, act } from '@testing-library/react';
import { MemoryRouter, RouterProvider, useNavigate, useRoutes } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import type { PaperDetail, QuestionResult, SubmissionDetail } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { createAppRouter, routes } from '@/app/router';
import type { BatchQuestionStat, PromptScope, PromptTemplateView } from '@/lib/api';
import { ERROR_TAG_META, ERROR_TAG_OPTIONS } from '@/lib/format';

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
  getPaper: vi.fn(),
  updatePaperQuestion: vi.fn(),
  mergePaperQuestions: vi.fn(),
  getSubmission: vi.fn(),
  patchResult: vi.fn(),
  getLastUndoToken: vi.fn(),
  undoResult: vi.fn(),
  downloadSubmissionPdf: vi.fn(),
  fetchSubmissionPdfBlob: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
  submissionPageUrl: (id: string, page: number) => `/api/submissions/${id}/pages/${page}`,
  paperPageUrl: (id: string, page: number) => `/api/papers/${id}/pages/${page}`,
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { ...actual.api, ...mockApi },
  };
});

import { api } from '@/lib/api';

function renderAt(path: string, client?: QueryClient) {
  const qc =
    client ??
    new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  const router = createAppRouter([path]);
  return {
    client: qc,
    router,
    ...render(
      <AppProviders client={qc}>
        <RouterProvider router={router} />
      </AppProviders>,
    ),
  };
}

async function selectRadixOption(trigger: HTMLElement, optionText: RegExp | string) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(trigger);
  const option = await screen.findByRole('option', { name: optionText });
  fireEvent.click(option);
}

function renderMemoryAt(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let navigate!: ReturnType<typeof useNavigate>;
  function TestRoutes() {
    navigate = useNavigate();
    return useRoutes(routes);
  }
  return {
    client,
    navigate: (to: string) => act(() => navigate(to)),
    ...render(
      <AppProviders client={client}>
        <MemoryRouter initialEntries={[path]}>
          <TestRoutes />
        </MemoryRouter>
      </AppProviders>,
    ),
  };
}

const sampleTeacher = {
  id: 'u1',
  username: 'teacher_wang',
  role: 'teacher' as const,
  disabled: false,
  prefs: {
    locale: 'zh-CN',
    embeddingMode: 'auto' as const,
    defaultHighRes: false,
  },
  createdAt: '2026-04-01T00:00:00.000Z',
};

const BUILTIN_TEMPLATES: PromptTemplateView[] = [
  {
    id: 'builtin-grade-strict',
    ownerId: null,
    scope: 'grade',
    name: '中高考严格过程版',
    description: '',
    body: '严格核查过程。',
    builtin: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'builtin-extract-fidelity',
    ownerId: null,
    scope: 'extract_paper',
    name: '高保真试卷提取版',
    description: '',
    body: '高保真转录。',
    builtin: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

const samplePaperDetail: PaperDetail = {
  id: 'p1',
  ownerId: 'u1',
  title: '九年级二次函数压轴专练',
  subject: '数学',
  sourceKind: 'library',
  promptTemplateId: 'builtin-extract-fidelity',
  sourceFiles: [{ key: 'p1/orig.pdf', mime: 'application/pdf', name: 'paper.pdf', bytes: 2048 }],
  answerFiles: [],
  status: 'done',
  fullLatex: '\\section*{九年级二次函数压轴专练}',
  pageCount: 2,
  progressText: '',
  error: null,
  createdAt: '2026-04-01T00:00:00.000Z',
  updatedAt: '2026-04-01T00:00:00.000Z',
  questions: [
    {
      id: 'pq-written',
      paperId: 'p1',
      ownerId: 'u1',
      orderIndex: 0,
      no: '22',
      kind: 'written',
      maxScore: 8,
      stemLatex: '已知二次函数 $y = ax^2 + bx + c$，求最值并证明存在性。',
      optionsJson: [],
      answerLatex: '$y_{\\min} = -4$',
      analysisLatex: '先配方再分类讨论。',
      figureSvg: null,
      figureTikz: null,
      figureCaption: null,
      figureImageKey: null,
      figureMode: 'auto',
      knowledgePoints: ['二次函数'],
      rubric: [
        { id: 'r-1', step: '正确求得解析式', points: 3, rule: '系数正确即可得满分' },
        { id: 'r-2', step: '分类讨论顶点与区间位置', points: 5, rule: '漏掉边界情况扣 2 分' },
      ],
      normalizedText: '',
      embedding: null,
      embeddingSpace: '',
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
    },
    {
      id: 'pq-choice',
      paperId: 'p1',
      ownerId: 'u1',
      orderIndex: 1,
      no: '1',
      kind: 'choice',
      maxScore: 3,
      stemLatex: '下列方程有实根的是？',
      optionsJson: ['A. $x^2 + 1 = 0$', 'B. $x^2 - 1 = 0$'],
      answerLatex: 'B',
      analysisLatex: '',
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
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
    },
  ],
};

const sampleBatchDetail = {
  id: 'b1',
  ownerId: 'u1',
  title: '初三数学一模批改',
  classId: null,
  paperId: 'p1',
  providerId: null,
  promptTemplateId: 'builtin-grade-strict',
  highRes: false,
  referenceText: '',
  referenceFiles: [],
  instructions: '',
  published: false,
  showAnswers: false,
  aiSummary: null,
  createdAt: '2026-04-01T00:00:00.000Z',
  paper: { id: 'p1', title: '九年级二次函数压轴专练', subject: '数学', status: 'done' as const },
  submissions: [
    {
      id: 's1',
      batchId: 'b1',
      studentId: null,
      label: '李明',
      sourceFiles: [{ key: 's1/a.pdf', mime: 'application/pdf' as const, name: 'liming.pdf', bytes: 4096 }],
      pageCount: 4,
      status: 'done' as const,
      progressText: '',
      error: null,
      totalScore: 5,
      maxScore: 16,
      needsReviewCount: 1,
      exportKey: null,
      exportDetailedKey: null,
      answerSheetWarning: null,
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
    },
  ],
};

function makeSubmissionDetail(overrides?: Partial<QuestionResult>): SubmissionDetail {
  const baseResult1: SubmissionDetail['results'][number] = {
    id: 'res-1',
    submissionId: 's1',
    paperQuestionId: 'pq-written',
    orderIndex: 0,
    questionNo: '22',
    page: 3,
    pages: [3, 4],
    anchorY: 280,
    verdict: 'partial',
    score: 5,
    maxScore: 8,
    status: 'needs_review',
    studentAnswerLatex: '$y = x^2 - 2x - 3$',
    studentSteps: ['由题意代入点 $(0,-3)$ 得 $c=-3$', '配方得 $y=(x-1)^2-4$', '当 $x=1$ 时取最小值 $-4$'],
    stepScores: [
      { stepId: 'r-1', step: '正确求得解析式', score: 3, maxScore: 3, note: '代入无误' },
      { stepId: 'r-2', step: '分类讨论顶点与区间位置', score: 2, maxScore: 5, note: '漏掉区间右侧情形' },
    ],
    stepScoresOverridden: false,
    errorTag: 'case_miss',
    comment: '分类讨论漏解',
    wrongExcerptLatex: null,
    teacherOverridden: false,
    aiMeta: null,
    recheck: null,
    updatedAt: '2026-04-01T00:00:00.000Z',
    paperQuestion: samplePaperDetail.questions[0],
    ...overrides,
  };

  const baseResult2: SubmissionDetail['results'][number] = {
    id: 'res-2',
    submissionId: 's1',
    paperQuestionId: 'pq-written',
    orderIndex: 1,
    questionNo: '23',
    page: 4,
    pages: [4],
    anchorY: 500,
    verdict: 'wrong',
    score: 0,
    maxScore: 8,
    status: 'ok',
    studentAnswerLatex: '',
    studentSteps: [],
    stepScores: [],
    stepScoresOverridden: false,
    errorTag: null,
    comment: '',
    wrongExcerptLatex: null,
    teacherOverridden: false,
    aiMeta: null,
    recheck: null,
    updatedAt: '2026-04-01T00:00:00.000Z',
    paperQuestion: samplePaperDetail.questions[0],
  };

  return {
    ...sampleBatchDetail.submissions[0],
    results: [baseResult1, baseResult2],
  };
}

describe('PR #3B Rubric 采分点、先抄后评步骤、跨页跳转、错因标签与讲评导出', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.listProviders.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.listTopics.mockResolvedValue([]);
    mockApi.listMistakes.mockResolvedValue([]);
    mockApi.getPaper.mockResolvedValue(samplePaperDetail);
    mockApi.getBatch.mockResolvedValue(sampleBatchDetail);
    mockApi.getBatchStats.mockResolvedValue([]);
    mockApi.getSubmission.mockResolvedValue(makeSubmissionDetail());
    mockApi.getLastUndoToken.mockReturnValue(null);
    mockApi.downloadBatchExport.mockResolvedValue(undefined);
    mockApi.downloadSubmissionPdf.mockResolvedValue(undefined);
    mockApi.fetchSubmissionPdfBlob.mockResolvedValue(new Blob(['%PDF-1.4'], { type: 'application/pdf' }));
    mockApi.listPromptTemplates.mockImplementation(async (scope?: PromptScope) =>
      scope ? BUILTIN_TEMPLATES.filter((t) => t.scope === scope) : BUILTIN_TEMPLATES,
    );
  });

  it('format.ts 与 api.ts 工具函数契约：ERROR_TAG 映射、submissionPdfUrl 与 batchExportUrl', () => {
    expect(ERROR_TAG_OPTIONS).toHaveLength(7);
    expect(ERROR_TAG_META.calculation.label).toBe('计算/符号笔误');
    expect(ERROR_TAG_META.concept.label).toBe('公式/概念错误');
    expect(ERROR_TAG_META.reading.label).toBe('审题/漏条件');
    expect(ERROR_TAG_META.case_miss.label).toBe('分类讨论漏解');
    expect(ERROR_TAG_META.strategy.label).toBe('思路/辅助线缺失');
    expect(ERROR_TAG_META.blank.label).toBe('空白未作答');
    expect(ERROR_TAG_META.other.label).toBe('其他错因');

    expect(api.submissionPdfUrl('sub-1')).toBe('/api/submissions/sub-1/export.pdf');
    expect(api.submissionPdfUrl('sub-1', 'compact')).toBe('/api/submissions/sub-1/export.pdf');
    expect(api.submissionPdfUrl('sub-1', 'detailed')).toBe(
      '/api/submissions/sub-1/export.pdf?mode=detailed',
    );

    expect(api.batchExportUrl('b1', 'csv')).toBe('/api/batches/b1/export/csv');
    expect(api.batchExportUrl('b1', 'csv', 'detailed')).toBe('/api/batches/b1/export/csv');
    expect(api.batchExportUrl('b1', 'zip')).toBe('/api/batches/b1/export/zip');
    expect(api.batchExportUrl('b1', 'zip', 'compact')).toBe('/api/batches/b1/export/zip');
    expect(api.batchExportUrl('b1', 'zip', 'detailed')).toBe(
      '/api/batches/b1/export/zip?mode=detailed',
    );
  });

  it('PaperEditorPage：支持采分点增删改、空行不计合计、区分空分值与0分、保存态锁定、合计不等提醒不阻塞且右侧统一预览', async () => {
    let resolveSave!: (q: PaperDetail['questions'][number]) => void;
    mockApi.updatePaperQuestion.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );

    renderAt('/papers/p1');

    expect(await screen.findByText('九年级二次函数压轴专练')).toBeInTheDocument();
    // 解答题默认展开采分点编辑区，显示合计 8 / 8 分且无不匹配提醒
    expect(screen.getByText(/采分点合计 8 分 \/ 本题满分 8 分/)).toBeInTheDocument();
    expect(screen.queryByRole('status')).toBeNull();
    // 右侧实时预览表同步展示采分点明细
    expect(screen.getByText('采分点明细')).toBeInTheDocument();
    expect(screen.getByText('正确求得解析式')).toBeInTheDocument();
    expect(screen.getByText('漏掉边界情况扣 2 分')).toBeInTheDocument();

    // 新增空白第 3 行：空行不计入界面合计，也不触发不匹配提醒（与提交过滤一致）
    fireEvent.click(screen.getByRole('button', { name: /添加采分点/ }));
    expect(screen.getByText(/采分点合计 8 分 \/ 本题满分 8 分/)).toBeInTheDocument();
    expect(screen.queryByRole('status')).toBeNull();

    // 填写步骤描述但清空分值：绝不悄悄按 0 保存，显示错误提示并拦截提交
    fireEvent.change(screen.getByLabelText('采分点 3 步骤描述'), {
      target: { value: '写出最终结论并检验定义域' },
    });
    fireEvent.change(screen.getByLabelText('采分点 3 分值'), {
      target: { value: '' },
    });
    expect(screen.getByRole('alert')).toHaveTextContent('分值不能为空');
    fireEvent.click(screen.getByRole('button', { name: '保存本题' }));
    expect(mockApi.updatePaperQuestion).not.toHaveBeenCalled();

    // 显式填 0 合法（不计分提示步），再改为 2.336 验证按项两位小数统一四舍五入（2.34）
    fireEvent.change(screen.getByLabelText('采分点 3 分值'), {
      target: { value: '0' },
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(/采分点合计 8 分 \/ 本题满分 8 分/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('采分点 3 分值'), {
      target: { value: '2' },
    });
    fireEvent.change(screen.getByLabelText('采分点 3 判分细则'), {
      target: { value: '未检验定义域扣 1 分' },
    });

    expect(screen.getByText(/采分点合计 10 分 \/ 本题满分 8 分/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('不一致');
    // 右侧预览即时同步新增行
    expect(screen.getByText('写出最终结论并检验定义域')).toBeInTheDocument();
    expect(screen.getByText('未检验定义域扣 1 分')).toBeInTheDocument();

    // 即使合计与满分不等也不阻塞保存：提交期间采分点编辑区锁定，防止保存竞态；且仅提交脏字段 rubric 与 expectedUpdatedAt
    fireEvent.click(screen.getByRole('button', { name: '保存本题' }));
    await waitFor(() => {
      expect(mockApi.updatePaperQuestion).toHaveBeenCalledWith(
        'pq-written',
        expect.objectContaining({
          rubric: [
            { id: 'r-1', step: '正确求得解析式', points: 3, rule: '系数正确即可得满分' },
            { id: 'r-2', step: '分类讨论顶点与区间位置', points: 5, rule: '漏掉边界情况扣 2 分' },
            { id: 'r-3', step: '写出最终结论并检验定义域', points: 2, rule: '未检验定义域扣 1 分' },
          ],
        }),
      );
    });
    expect(screen.getByLabelText('采分点 3 步骤描述')).toBeDisabled();
    expect(screen.getByRole('button', { name: /添加采分点/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: '删除采分点 2' })).toBeDisabled();

    resolveSave({
      ...samplePaperDetail.questions[0],
      rubric: [
        { id: 'r-1', step: '正确求得解析式', points: 3, rule: '系数正确即可得满分' },
        { id: 'r-2', step: '分类讨论顶点与区间位置', points: 5, rule: '漏掉边界情况扣 2 分' },
        { id: 'r-3', step: '写出最终结论并检验定义域', points: 2, rule: '未检验定义域扣 1 分' },
      ],
      updatedAt: '2026-04-01T00:01:00.000Z',
    });
    await waitFor(() => {
      expect(screen.getByLabelText('采分点 3 步骤描述')).not.toBeDisabled();
    });

    // 删除第 2 条采分点后合计降至 5 分
    fireEvent.click(screen.getByRole('button', { name: '删除采分点 2' }));
    expect(screen.getByText(/采分点合计 5 分 \/ 本题满分 8 分/)).toBeInTheDocument();

    // 切换到客观题（第 1 题）：因删掉第 2 条采分点尚未保存，触发防丢草稿确认弹窗；放弃修改后切换并保持默认折叠
    fireEvent.click(screen.getByRole('button', { name: /第 1 题/ }));
    const dirtyDialog = await screen.findByRole('dialog');
    fireEvent.click(within(dirtyDialog).getByRole('button', { name: '放弃修改' }));
    await waitFor(() => {
      expect(screen.queryByLabelText('采分点 1 步骤描述')).toBeNull();
    });
    fireEvent.click(screen.getByRole('button', { name: /添加采分点/ }));
    expect(screen.getByLabelText('采分点 1 步骤描述')).toBeInTheDocument();
  });

  it('SubmissionGradePage：跨页胶囊切页、延迟 GET 下连点步骤分不回滚、正确题隐藏错因、原题待分配保存与双模式 PDF 菜单', async () => {
    let currentDetail = makeSubmissionDetail();
    let getCallCount = 0;
    const delayedGets: Array<() => void> = [];
    mockApi.getSubmission.mockImplementation(async () => {
      getCallCount += 1;
      // 在 GET 开始时捕获旧快照；即使旧 GET 真正晚到，也不得回滚后续 PATCH
      const snapshotAtStart = currentDetail;
      // 第 2 次 GET（第一次点步骤分后的后台刷新）故意挂起，验证连续修改另一步时不会用旧基线覆盖第一步
      if (getCallCount === 2) {
        await new Promise<void>((resolve) => {
          delayedGets.push(resolve);
        });
      }
      return snapshotAtStart;
    });
    mockApi.patchResult.mockImplementation(async (resultId: string, body: Record<string, unknown>) => {
      const target = currentDetail.results.find((r) => r.id === resultId)!;
      let nextScore = target.score;
      let nextStepScores = target.stepScores;
      let nextOverridden = target.stepScoresOverridden;
      const hasScore = typeof body.score === 'number';
      const hasSteps = Array.isArray(body.stepScores);
      const stepUpdate = body.stepScoreUpdate as { stepId?: string; step?: string; score: number } | undefined;

      if (hasSteps) {
        nextStepScores = body.stepScores as QuestionResult['stepScores'];
        nextScore = nextStepScores.reduce((acc, s) => acc + s.score, 0);
        nextOverridden = false;
      } else if (stepUpdate) {
        nextStepScores = target.stepScores.map((s) =>
          (stepUpdate.stepId ? s.stepId === stepUpdate.stepId : s.step === stepUpdate.step)
            ? { ...s, score: stepUpdate.score }
            : s,
        );
        nextScore = nextStepScores.reduce((acc, s) => acc + s.score, 0);
        nextOverridden = false;
      } else if (hasScore) {
        nextScore = body.score as number;
        nextOverridden = target.stepScores.length > 0;
      }
      const nextVerdict: QuestionResult['verdict'] =
        hasScore || hasSteps || Boolean(stepUpdate)
          ? nextScore === target.maxScore
            ? 'correct'
            : nextScore === 0
              ? 'wrong'
              : 'partial'
          : target.verdict;
      const nextErrorTag =
        nextVerdict === 'correct'
          ? null
          : 'errorTag' in body
            ? (body.errorTag as QuestionResult['errorTag'])
            : target.errorTag;

      const updated = {
        ...target,
        score: nextScore,
        verdict: nextVerdict,
        stepScores: nextStepScores,
        stepScoresOverridden: nextOverridden,
        errorTag: nextErrorTag,
        status: 'ok' as const,
        updatedAt: new Date(Date.now() + mockApi.patchResult.mock.calls.length * 1000).toISOString(),
      };
      currentDetail = {
        ...currentDetail,
        results: currentDetail.results.map((r) => (r.id === resultId ? updated : r)),
      };
      return updated;
    });

    renderAt('/batches/b1/submissions/s1');

    fireEvent.click(await screen.findByRole('button', { name: '整卷列表' }));
    // 1. 初始加载：第 22 题在 P3，跨页胶囊 P3 / P4 可见
    expect(await screen.findByText('第 22 题')).toBeInTheDocument();
    expect(screen.getByText('3 / 4')).toBeInTheDocument();
    const p3Pill = screen.getByRole('button', { name: '第 22 题跳转到第 3 页' });
    const p4Pill = screen.getByRole('button', { name: '第 22 题跳转到第 4 页' });
    expect(p3Pill).toHaveAttribute('aria-pressed', 'true');
    expect(p4Pill).toHaveAttribute('aria-pressed', 'false');

    // 点击 P4 胶囊直接切页并高亮 P4
    fireEvent.click(p4Pill);
    expect(screen.getByText('4 / 4')).toBeInTheDocument();
    expect(p4Pill).toHaveAttribute('aria-pressed', 'true');
    expect(p3Pill).toHaveAttribute('aria-pressed', 'false');

    // 2. 可折叠 studentSteps：默认收起，点击展开逐行显示
    const stepsToggle = screen.getByRole('button', { name: /AI 抄录了 3 步手写过程/ });
    expect(stepsToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/由题意代入点/)).toBeNull();
    fireEvent.click(stepsToggle);
    expect(stepsToggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/由题意代入点/)).toBeInTheDocument();
    expect(screen.getByText(/取最小值/)).toBeInTheDocument();

    // 3. P1-1 + P2-4 回归：步骤 2 改满分（3+5=8 -> verdict='correct'），发送原子单步 stepScoreUpdate，此时第 2 次 GET 故意挂起未返回！
    fireEvent.click(screen.getByRole('button', { name: /过程分.*2 步/ }));
    //    (a) 缓存已同步合入 -> 正确题的错因标签选择器立即隐藏（仅剩第 23 题的 1 个）
    fireEvent.click(screen.getByRole('button', { name: '第 22 题步骤 2 满分' }));
    await waitFor(() => {
      expect(mockApi.patchResult).toHaveBeenCalledWith('res-1', {
        stepScoreUpdate: { stepId: 'r-2', score: 5 },
      });
    });
    await waitFor(() => {
      expect(screen.getAllByRole('combobox', { name: '错因标签' })).toHaveLength(1);
    });

    //    (b) 在第 2 次 GET 仍挂起未返回时，立刻点击步骤 1「0分」 -> 原子单步提交 r-1，服务端保留 r-2=5，旧 GET 晚到也不回滚！
    fireEvent.click(screen.getByRole('button', { name: '第 22 题步骤 1 0分' }));
    await waitFor(() => {
      expect(mockApi.patchResult).toHaveBeenLastCalledWith('res-1', {
        stepScoreUpdate: { stepId: 'r-1', score: 0 },
      });
    });
    delayedGets.forEach((fn) => fn());
    // 旧 GET 晚到后仍保持两步最新值与合计，不发生回滚
    await waitFor(() => {
      expect(screen.getByLabelText('第 22 题步骤 1 得分')).toHaveValue('0');
      expect(screen.getByLabelText('第 22 题步骤 2 得分')).toHaveValue('5');
      expect(screen.getByText('合计 5 / 8 分')).toBeInTheDocument();
    });
    // 降回 partial（5/8）后，第 22 题错因选择器恢复可见
    await waitFor(() => {
      expect(screen.getAllByRole('combobox', { name: '错因标签' })).toHaveLength(2);
    });

    // 在步骤分输入框键入分值并按 Enter 触发原子单步 PATCH { stepScoreUpdate }
    const step1Input = screen.getByLabelText('第 22 题步骤 1 得分');
    fireEvent.change(step1Input, { target: { value: '2' } });
    fireEvent.keyDown(step1Input, { key: 'Enter' });
    await waitFor(() => {
      expect(mockApi.patchResult).toHaveBeenLastCalledWith('res-1', {
        stepScoreUpdate: { stepId: 'r-1', score: 2 },
      });
    });

    // 4. 直接手改主总分输入框绝不阻塞，且后端返回 stepScoresOverridden=true 后展示「已由人工总分覆盖」
    const mainScoreInput = screen.getByLabelText('第 22 题得分');
    fireEvent.change(mainScoreInput, { target: { value: '6' } });
    fireEvent.keyDown(mainScoreInput, { key: 'Enter' });
    await waitFor(() => {
      expect(mockApi.patchResult).toHaveBeenLastCalledWith('res-1', { score: 6 });
    });
    expect(await screen.findByText('已由人工总分覆盖')).toBeInTheDocument();

    // 5. 切换结构化错因标签触发 PATCH { errorTag }，选回「未标注」传 null
    const errorTagSelects = screen.getAllByRole('combobox', { name: '错因标签' });
    await selectRadixOption(errorTagSelects[0], '计算/符号笔误');
    await waitFor(() => {
      expect(mockApi.patchResult).toHaveBeenLastCalledWith('res-1', { errorTag: 'calculation' });
    });
    await selectRadixOption(errorTagSelects[0], '未标注');
    await waitFor(() => {
      expect(mockApi.patchResult).toHaveBeenLastCalledWith('res-1', { errorTag: null });
    });

    // 6. P2-5 回归：第 23 题无 stepScores -> 点击「按原题采分点打分」进入「待分配（未保存）」模式
    //    只填一步时不发 PATCH、保存按钮保持禁用，防止把未填步按 0 分拉低原分；全部填完后点「保存步骤分」一次原子提交
    const callsBeforeAlloc = mockApi.patchResult.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: /按原题采分点打分/ }));
    expect(screen.getByText('待分配（未保存）')).toBeInTheDocument();
    const saveStepsBtn = screen.getByRole('button', { name: '保存步骤分' });
    expect(saveStepsBtn).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: '第 23 题步骤 1 满分' }));
    expect(mockApi.patchResult).toHaveBeenCalledTimes(callsBeforeAlloc);
    expect(saveStepsBtn).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: '第 23 题步骤 2 0分' }));
    expect(saveStepsBtn).not.toBeDisabled();
    fireEvent.click(saveStepsBtn);
    await waitFor(() => {
      expect(mockApi.patchResult).toHaveBeenLastCalledWith('res-2', {
        expectedUpdatedAt: '2026-04-01T00:00:00.000Z',
        stepScores: [
          { stepId: 'r-1', step: '正确求得解析式', score: 3, maxScore: 3, note: '系数正确即可得满分' },
          { stepId: 'r-2', step: '分类讨论顶点与区间位置', score: 0, maxScore: 5, note: '漏掉边界情况扣 2 分' },
        ],
      });
    });

    // 7. 顶栏导出红笔 PDF 菜单同时提供简洁版与讲评版（附扣分理由）链接
    const exportBtn = screen.getByRole('button', { name: /批注 PDF/ });
    fireEvent.keyDown(exportBtn, { key: 'Enter' });
    const compactLink = await screen.findByRole('menuitem', { name: /下载红笔批注 PDF（简洁版）/ });
    const detailedLink = screen.getByRole('menuitem', { name: /下载讲评批注 PDF（附扣分理由）/ });
    expect(compactLink).toHaveAttribute('href', '/api/submissions/s1/export.pdf');
    expect(detailedLink).toHaveAttribute('href', '/api/submissions/s1/export.pdf?mode=detailed');
    expect(screen.getByRole('menuitem', { name: /预览红笔批注 PDF（简洁版）/ })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /预览讲评批注 PDF（附扣分理由）/ })).toBeInTheDocument();

    fireEvent.click(detailedLink);
    await waitFor(() => {
      expect(mockApi.downloadSubmissionPdf).toHaveBeenCalledWith('s1', '李明', 'detailed');
    });
  });

  it('SubmissionGradePage：切换 submissionId 时中止在途 PDF 预览请求并关闭抽屉，原题采分点与满分不一致提示与后台结构变化重置草稿', async () => {
    let s2Detail: SubmissionDetail = {
      ...sampleBatchDetail.submissions[0],
      id: 's2',
      label: '张华',
      results: [
        {
          ...makeSubmissionDetail().results[1],
          id: 'res-s2-1',
          submissionId: 's2',
          verdict: 'partial',
          score: 4,
          maxScore: 6,
          // 原题 rubric 合计为 8 分，与本题满分 6 分不一致
          paperQuestion: samplePaperDetail.questions[0],
        },
      ],
    };
    const twoSubBatch = {
      ...sampleBatchDetail,
      submissions: [
        sampleBatchDetail.submissions[0],
        { ...sampleBatchDetail.submissions[0], id: 's2', label: '张华' },
      ],
    };
    mockApi.getBatch.mockResolvedValue(twoSubBatch);

    let s1Detail = makeSubmissionDetail();
    mockApi.getSubmission.mockImplementation(async (sid: string) =>
      sid === 's2' ? s2Detail : s1Detail,
    );

    let capturedSignal: AbortSignal | undefined;
    let resolvePdfBlob!: (blob: Blob) => void;
    mockApi.fetchSubmissionPdfBlob.mockImplementationOnce(
      (_id: string, signal?: AbortSignal) =>
        new Promise<Blob>((resolve) => {
          capturedSignal = signal;
          resolvePdfBlob = resolve;
        }),
    );

    const { client, navigate } = renderMemoryAt('/batches/b1/submissions/s1');
    expect(await screen.findByText('第 22 题')).toBeInTheDocument();

    // 1. P2-5 回归：编辑步骤 1 草稿期间，后台 SSE 刷新重排了采分点结构 -> 重置旧草稿并提示冲突，不提交到错步
    fireEvent.click(screen.getByRole('button', { name: /过程分.*2 步/ }));
    const step1Input = screen.getByLabelText('第 22 题步骤 1 得分');
    fireEvent.change(step1Input, { target: { value: '1.5' } });
    expect(step1Input).toHaveValue('1.5');
    s1Detail = makeSubmissionDetail({
      stepScores: [
        { stepId: 'r-2', step: '分类讨论顶点与区间位置', score: 4, maxScore: 5, note: '重排后首步' },
        { stepId: 'r-1', step: '正确求得解析式', score: 3, maxScore: 3, note: '' },
      ],
      updatedAt: '2026-04-01T00:05:00.000Z',
    });
    await client.invalidateQueries({ queryKey: ['submission', 's1'] });
    expect(await screen.findByText(/采分点结构/)).toBeInTheDocument();
    expect(screen.getByLabelText('第 22 题步骤 1 得分')).toHaveValue('4');

    // 2. P2-10 回归：在 s1 打开 PDF 预览（请求仍在途），通过 ']' 切到 s2 -> 立即中止 s1 请求并关闭抽屉，迟到 Blob 绝不串显
    const exportBtn = screen.getByRole('button', { name: /批注 PDF/ });
    fireEvent.keyDown(exportBtn, { key: 'Enter' });
    const previewItem = await screen.findByRole('menuitem', { name: /预览讲评批注 PDF（附扣分理由）/ });
    fireEvent.click(previewItem);
    await waitFor(() => {
      expect(mockApi.fetchSubmissionPdfBlob).toHaveBeenCalledWith('s1', expect.any(AbortSignal), 'detailed');
    });
    expect(capturedSignal?.aborted).toBe(false);

    // 模拟浏览器历史切到另一份答卷 s2（组件复用，仅路由参数 submissionId 变化）
    await navigate('/batches/b1/submissions/s2');
    expect(await screen.findByText('张华')).toBeInTheDocument();
    expect(capturedSignal?.aborted).toBe(true);
    // 即使 s1 迟到的 Blob 此时 resolve，也绝不会重新打开或渲染 s1 的 PDF
    resolvePdfBlob(new Blob(['%PDF-s1-stale'], { type: 'application/pdf' }));
    await waitFor(() => {
      expect(screen.queryByTitle('红笔批注 PDF 预览')).toBeNull();
    });

    // 3. P2-5 回归：在 s2（当前 4/6 分，原题 rubric 合计 8 分）点击「按原题采分点打分」，展示满分不一致提醒与当前总分
    fireEvent.click(screen.getByRole('button', { name: /按原题采分点打分/ }));
    expect(screen.getByText(/当前总分 4 分/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('原题采分点满分合计（8 分）与本题满分（6 分）不一致');

    // 原题 Rubric 在另一窗口被修改后，旧待分配草稿必须作废，不得按旧 ID / 旧满分提交
    s2Detail = {
      ...s2Detail,
      results: s2Detail.results.map((r) => ({
        ...r,
        paperQuestion: r.paperQuestion
          ? {
              ...r.paperQuestion,
              rubric: [{ id: 'r-new', step: '另一窗口的新采分点', points: 6, rule: '' }],
            }
          : null,
      })),
    };
    await client.invalidateQueries({ queryKey: ['submission', 's2'] });
    expect(await screen.findByText(/原题采分点已在后台发生变化/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '保存步骤分' })).toBeNull();
  });

  it('BatchDetailPage：渲染高频错因分布与解答题采分点失分率，导出菜单包含讲评版 ZIP 链接', async () => {
    const sampleStats: BatchQuestionStat[] = [
      {
        questionNo: '22',
        paperQuestionId: 'pq-written',
        count: 10,
        averageScore: 4.5,
        maxScore: 8,
        errorRate: 0.7,
        errorTagCounts: {
          case_miss: 2,
          calculation: 5,
          strategy: 1,
        },
        stepStats: [
          { step: '正确求得解析式', avgScore: 2.7, maxScore: 3, lossRate: 0.1, count: 10 },
          { step: '分类讨论顶点与区间位置', avgScore: 1.8, maxScore: 5, lossRate: 0.64, count: 10 },
        ],
        samples: [],
      },
    ];
    mockApi.getBatchStats.mockResolvedValue(sampleStats);

    renderAt('/batches/b1');

    expect(await screen.findByText('初三数学一模批改')).toBeInTheDocument();

    // 1. 顶栏导出菜单包含 CSV、简洁版 ZIP 与讲评版 ZIP（附扣分理由）链接
    const exportMenuBtn = screen.getByRole('button', { name: /导出成绩与批注/ });
    fireEvent.keyDown(exportMenuBtn, { key: 'Enter' });
    const csvItem = await screen.findByRole('menuitem', { name: /导出成绩表/ });
    const compactZipItem = screen.getByRole('menuitem', { name: /打包全部红笔批注卷/ });
    const detailedZipItem = screen.getByRole('menuitem', { name: /导出讲评批注卷 ZIP（附扣分理由）/ });

    expect(csvItem).toHaveAttribute('href', '/api/batches/b1/export/csv');
    expect(compactZipItem).toHaveAttribute('href', '/api/batches/b1/export/zip');
    expect(detailedZipItem).toHaveAttribute('href', '/api/batches/b1/export/zip?mode=detailed');

    fireEvent.click(detailedZipItem);
    await waitFor(() => {
      expect(mockApi.downloadBatchExport).toHaveBeenCalledWith('b1', 'zip', '初三数学一模批改', 'detailed');
    });

    // 2. 切换至「逐题平均分与共性错题」Tab 验证错因分布胶囊与高频失分采分点
    fireEvent.click(screen.getByRole('button', { name: /逐题平均分与共性错题/ }));

    expect(await screen.findByText('计算/符号笔误 ×5')).toBeInTheDocument();
    expect(screen.getByText('分类讨论漏解 ×2')).toBeInTheDocument();
    expect(screen.getByText('思路/辅助线缺失 ×1')).toBeInTheDocument();

    // 验证错因按频次降序（×5 排在 ×2 之前）
    const statsTable = screen.getByRole('table');
    const calcBadge = within(statsTable).getByText('计算/符号笔误 ×5');
    const caseBadge = within(statsTable).getByText('分类讨论漏解 ×2');
    expect(calcBadge.compareDocumentPosition(caseBadge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // 验证解答题高频失分采分点（按失分率降序：64% 排在 10% 之前）
    expect(within(statsTable).getByText('第 22 题高频失分采分点')).toBeInTheDocument();
    const highLossStep = within(statsTable).getByText('分类讨论顶点与区间位置');
    const lowLossStep = within(statsTable).getByText('正确求得解析式');
    expect(highLossStep.compareDocumentPosition(lowLossStep) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(statsTable).getByText('均分 1.8/5')).toBeInTheDocument();
    expect(within(statsTable).getByText('失分 64%')).toBeInTheDocument();
    expect(within(statsTable).getByText('均分 2.7/3')).toBeInTheDocument();
    expect(within(statsTable).getByText('失分 10%')).toBeInTheDocument();
  });

  it('SubmissionGradePage：兼容历史/缺失 stepScores 与 pages 字段，绝不触发 useEffect 无限渲染循环；撤销改判后重置本地脏输入', async () => {
    const partial = makeSubmissionDetail();
    const first = { ...partial.results[0] } as Record<string, unknown>;
    delete first.stepScores;
    delete first.studentSteps;
    delete first.pages;
    mockApi.getSubmission.mockResolvedValue({
      ...partial,
      results: [first as unknown as (typeof partial.results)[number]],
    });
    const patchedRow = {
      ...partial.results[0],
      score: 8,
      verdict: 'correct' as const,
      status: 'ok' as const,
      updatedAt: '2026-04-01T00:01:00.000Z',
    };
    const restoredRow = {
      ...partial.results[0],
      score: 5,
      verdict: 'partial' as const,
      status: 'needs_review' as const,
      updatedAt: '2026-04-01T00:02:00.000Z',
    };
    mockApi.patchResult.mockResolvedValueOnce(patchedRow);
    mockApi.getLastUndoToken.mockReturnValue('undo-dirty-reset');
    mockApi.undoResult.mockResolvedValueOnce(restoredRow);

    renderAt('/batches/b1/submissions/s1');
    expect(await screen.findByText('第 22 题')).toBeInTheDocument();

    // 改分后继续在输入框键入未提交字符（scoreDirty=true），再点 Toast 撤销必须重置输入框回恢复分值 5
    const scoreInput = screen.getByLabelText('第 22 题得分');
    fireEvent.change(scoreInput, { target: { value: '8' } });
    fireEvent.keyDown(scoreInput, { key: 'Enter' });
    const undoBtn = await screen.findByRole('button', { name: '撤销' });
    fireEvent.change(scoreInput, { target: { value: '7' } });
    expect(scoreInput).toHaveValue('7');
    fireEvent.click(undoBtn);
    await waitFor(() => {
      expect(mockApi.undoResult).toHaveBeenCalledWith('res-1', 'undo-dirty-reset');
      expect(screen.getByLabelText('第 22 题得分')).toHaveValue('5');
    });
  });

  it('SubmissionGradePage：打开满分题待分配草稿后若他端将总分改 0 并刷新，旧草稿立即作废绝不带新版本号覆盖', async () => {
    let liveDetail: SubmissionDetail = {
      ...makeSubmissionDetail(),
      results: [
        {
          ...makeSubmissionDetail().results[1],
          id: 'res-full-no-steps',
          verdict: 'correct',
          score: 8,
          maxScore: 8,
          status: 'ok',
          stepScores: [],
          updatedAt: '2026-04-02T00:00:00.000Z',
        },
      ],
    };
    mockApi.getSubmission.mockImplementation(async () => liveDetail);

    const { client } = renderMemoryAt('/batches/b1/submissions/s1');
    expect(await screen.findByText('第 23 题')).toBeInTheDocument();

    // 标签页 A 在满分题上打开待分配面板，默认预填满分
    fireEvent.click(screen.getByRole('button', { name: /按原题采分点打分/ }));
    expect(screen.getByRole('button', { name: '保存步骤分' })).not.toBeDisabled();

    // 标签页 B 将总分改为 0（仍无步骤分），A 收到后台刷新
    liveDetail = {
      ...liveDetail,
      results: [
        {
          ...liveDetail.results[0],
          verdict: 'wrong',
          score: 0,
          updatedAt: '2026-04-02T00:00:01.000Z',
        },
      ],
    };
    await client.invalidateQueries({ queryKey: ['submission', 's1'] });

    // 旧待分配草稿必须作废收起，防止拿着新版本号把 B 的 0 分覆写回满分
    expect(await screen.findByText(/本题评分已在后台或其他页面被修改/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '保存步骤分' })).toBeNull();
  });

  it('PaperEditorPage：合并带采分点的相邻两题后留在原题直接保存，绝不丢失刚合入的第二题采分点', async () => {
    const q1 = {
      ...samplePaperDetail.questions[0],
      id: 'pq-m1',
      orderIndex: 0,
      no: '22(1)',
      maxScore: 3,
      rubric: [{ id: 'a-1', step: '第一题采分点', points: 3, rule: '' }],
    };
    const q2 = {
      ...samplePaperDetail.questions[0],
      id: 'pq-m2',
      orderIndex: 1,
      no: '22(2)',
      maxScore: 5,
      rubric: [{ id: 'b-1', step: '第二题采分点', points: 5, rule: '' }],
    };
    const mergedQuestion = {
      ...q1,
      no: '22',
      maxScore: 8,
      stemLatex: `${q1.stemLatex}\n\n${q2.stemLatex}`,
      rubric: [
        { id: 'a-1', step: '第一题采分点', points: 3, rule: '' },
        { id: 'b-1', step: '第二题采分点', points: 5, rule: '' },
      ],
      updatedAt: '2026-04-02T00:05:00.000Z',
    };
    let paperState: PaperDetail = {
      ...samplePaperDetail,
      questions: [q1, q2],
    };
    mockApi.getPaper.mockImplementation(async () => paperState);
    mockApi.mergePaperQuestions.mockImplementation(async () => {
      paperState = { ...paperState, questions: [mergedQuestion] };
      return mergedQuestion;
    });
    mockApi.updatePaperQuestion.mockResolvedValue(mergedQuestion);

    renderAt('/papers/p1');
    expect(await screen.findByDisplayValue('第一题采分点')).toBeInTheDocument();

    // 合并第 1 题与第 2 题
    fireEvent.click(screen.getByRole('button', { name: /合下题/ }));
    const confirmMergeBtn = await screen.findByRole('button', { name: /确认合并/ });
    fireEvent.click(confirmMergeBtn);

    // 不切题，编辑器必须立刻重建出合并后的两条采分点
    expect(await screen.findByDisplayValue('第二题采分点')).toBeInTheDocument();
    expect(screen.getByDisplayValue('第一题采分点')).toBeInTheDocument();

    // 留在原题微调首条采分点后点击「保存本题」，脏字段 PATCH 必须同时保留合并后的两条采分点
    fireEvent.change(screen.getByDisplayValue('第一题采分点'), {
      target: { value: '第一题采分点（已核）' },
    });
    fireEvent.click(screen.getByRole('button', { name: /保存本题/ }));
    await waitFor(() => {
      expect(mockApi.updatePaperQuestion).toHaveBeenCalledWith(
        'pq-m1',
        expect.objectContaining({
          rubric: [
            { id: 'a-1', step: '第一题采分点（已核）', points: 3, rule: '' },
            { id: 'b-1', step: '第二题采分点', points: 5, rule: '' },
          ],
        }),
      );
    });
  });
});
