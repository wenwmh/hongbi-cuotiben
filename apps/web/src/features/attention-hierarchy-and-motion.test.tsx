import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StudentQuestionMatrix } from './batches/BatchDiagnosticCanvas';
import { MemoryRouter, RouterProvider } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import type { BatchDetail, BatchSummary, SubmissionDetail, User } from '@hongbi/schema';
import type { EnrichedBatchQuestionStat } from '@/lib/batchReviewApi';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';
import { FileThumbStrip } from '@/components/FileThumbStrip';
import {
  formatQuestionHeading,
  isRedundantStemVsComment,
  sanitizeGradingDisplayText,
} from '@/features/batches/SubmissionGradePage';
import { formatAssessmentDisplayTitle } from '@/features/batches/BatchesPage';
import { hasDistinguishableNaturalOrder } from '@/lib/files';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listProviders: vi.fn(),
  listPromptTemplates: vi.fn(),
  listBatches: vi.fn(),
  getBatch: vi.fn(),
  getBatchStats: vi.fn(),
  getSubmission: vi.fn(),
  listClasses: vi.fn(),
  listClassStudents: vi.fn(),
  listPapers: vi.fn(),
  sortPages: vi.fn(),
  patchResult: vi.fn(),
  getLastUndoToken: vi.fn(),
  submissionPageUrl: (id: string, page: number) => `/api/submissions/${id}/pages/${page}`,
  paperPageUrl: (id: string, page: number) => `/api/papers/${id}/pages/${page}`,
}));

const mockAssignmentsApi = vi.hoisted(() => ({
  listAssignments: vi.fn(),
  getAssignment: vi.fn(),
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
    assignmentsApi: { ...actual.assignmentsApi, ...mockAssignmentsApi },
  };
});

const teacherUser: User = {
  id: 'u1',
  username: 'teacher_wang',
  role: 'teacher',
  disabled: false,
  prefs: {
    locale: 'zh-CN',
    embeddingMode: 'auto',
    defaultHighRes: false,
    defaultSolveBeforeGrade: true,
    defaultRecheckMode: 'off',
  },
  createdAt: '2026-12-01T08:00:00Z',
};

function renderRoute(initialEntries: string[]) {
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

function makeSub(
  id: string,
  label: string,
  score: number,
  maxScore: number,
  needsReviewCount = 0,
) {
  return {
    id,
    batchId: 'b1',
    studentId: null,
    label,
    sourceFiles: [{ key: `${id}-k1`, mime: 'image/jpeg' as const, name: `${id}.jpg`, bytes: 2048 }],
    pageCount: 2,
    status: 'done' as const,
    progressText: '',
    error: null,
    totalScore: score,
    maxScore,
    needsReviewCount,
    exportKey: null,
    exportDetailedKey: null,
    answerSheetWarning: null,
    createdAt: '2026-12-10T10:00:00Z',
    updatedAt: '2026-12-10T10:05:00Z',
  };
}

function makeBatch(submissions: BatchDetail['submissions'], title = '八年级几何周测'): BatchDetail {
  return {
    id: 'b1',
    ownerId: 'u1',
    title,
    classId: null,
    paperId: null,
    providerId: null,
    promptTemplateId: null,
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
    createdAt: '2026-12-10T10:00:00Z',
    paper: null,
    submissions,
  };
}

describe('Item #62 PR 1：注意力字号阶梯、局部层次动效、默认静默排页与 4 大核心页面精修', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue(teacherUser);
    mockApi.listProviders.mockResolvedValue([
      { id: 'prov1', ownerId: 'u1', name: 'OpenAI', model: 'gpt-5', shared: true },
    ]);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listClassStudents.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.getBatchStats.mockResolvedValue([]);
    mockApi.getLastUndoToken.mockReturnValue(null);
    mockAssignmentsApi.listAssignments.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('纯函数保护：题号防语病拼接、显示层字段名净化、原题与评语去重、空/标点标题兜底与自然序判断', () => {
    expect(formatQuestionHeading('题号未显示')).toBe('未标号题');
    expect(formatQuestionHeading('未知')).toBe('未标号题');
    expect(formatQuestionHeading('null')).toBe('未标号题');
    expect(formatQuestionHeading('')).toBe('未标号题');
    expect(formatQuestionHeading('12')).toBe('第 12 题');
    expect(formatQuestionHeading('第18(2)题')).toBe('第 18(2) 题');

    const rawLeak = 'max_score 暂填 0 表示原题分值未知，score 留空待复核，step_scores 为空且状态为 needs_review。';
    const cleaned = sanitizeGradingDisplayText(rawLeak);
    expect(cleaned).not.toMatch(/max_score|step_scores|needs_review|\bscore\b/i);
    expect(cleaned).toContain('满分暂填 0');
    expect(cleaned).toContain('得分留空待复核');
    expect(cleaned).toContain('步骤分');
    expect(cleaned).toContain('待复核');

    expect(isRedundantStemVsComment(rawLeak, rawLeak)).toBe(true);
    expect(isRedundantStemVsComment('解方程 $x^2-4=0$', '漏写负根 $x=-2$')).toBe(false);

    expect(formatAssessmentDisplayTitle(',', '2026-12-10T15:46:00Z')).toMatch(/^未命名批改 · /);
    expect(formatAssessmentDisplayTitle('  ， ', '2026-12-10T15:46:00Z')).toMatch(/^未命名批改 · /);
    expect(formatAssessmentDisplayTitle('期中数学', '2026-12-10T15:46:00Z')).toBe('期中数学');

    expect(
      hasDistinguishableNaturalOrder([{ name: '第3页.jpg' }, { name: '第1页.jpg' }]),
    ).toBe(true);
    expect(
      hasDistinguishableNaturalOrder([
        { name: 'mmexport171999111.jpg' },
        { name: 'mmexport171999222.jpg' },
      ]),
    ).toBe(false);
  });

  it('BatchLayout 翻卷（/batches/:id/submissions/s1 -> s2）绝不卸载重挂 SubmissionGradePage 顶栏骨架', async () => {
    const sub1 = makeSub('s1', '张三', 88, 100, 1);
    const sub2 = makeSub('s2', '李四', 95, 100, 0);
    mockApi.getBatch.mockResolvedValue(makeBatch([sub1, sub2]));

    const detail1: SubmissionDetail = {
      ...sub1,
      results: [
        {
          id: 'r1',
          submissionId: 's1',
          paperQuestionId: null,
          orderIndex: 0,
          questionNo: '1',
          page: 1,
          pages: [1],
          anchorY: 200,
          verdict: 'review',
          score: 4,
          maxScore: 6,
          status: 'needs_review',
          studentAnswerLatex: '$x=3$',
          studentSteps: [],
          stepScores: [],
          stepScoresOverridden: false,
          errorTag: null,
          comment: '待核对步骤',
          wrongExcerptLatex: null,
          teacherOverridden: false,
          aiMeta: null,
          recheck: null,
          updatedAt: '2026-12-10T10:05:00Z',
          paperQuestion: null,
        },
      ],
    };
    const detail2: SubmissionDetail = {
      ...sub2,
      results: [
        {
          id: 'r2',
          submissionId: 's2',
          paperQuestionId: null,
          orderIndex: 0,
          questionNo: '1',
          page: 1,
          pages: [1],
          anchorY: 240,
          verdict: 'correct',
          score: 6,
          maxScore: 6,
          status: 'ok',
          studentAnswerLatex: '$x=5$',
          studentSteps: [],
          stepScores: [],
          stepScoresOverridden: false,
          errorTag: null,
          comment: '完全正确',
          wrongExcerptLatex: null,
          teacherOverridden: false,
          aiMeta: null,
          recheck: null,
          updatedAt: '2026-12-10T10:05:00Z',
          paperQuestion: null,
        },
      ],
    };

    mockApi.getSubmission.mockImplementation(async (id: string) =>
      id === 's2' ? detail2 : detail1,
    );

    renderRoute(['/batches/b1/submissions/s1']);
    expect(await screen.findByRole('heading', { name: '张三' })).toBeInTheDocument();

    const docbarBefore = document.querySelector('[data-slot="proof-docbar"]');
    const splitGroupBefore = document.querySelector('[data-slot="grade-split-group"]');
    expect(docbarBefore).not.toBeNull();
    expect(splitGroupBefore).not.toBeNull();

    // 点击「下一份答卷」切换到 s2，顶栏与分栏容器 DOM 节点必须保持同一个实例（零卸载重浮）
    fireEvent.click(screen.getByRole('button', { name: '下一份答卷' }));
    expect(await screen.findByRole('heading', { name: '李四' })).toBeInTheDocument();
    expect(document.querySelector('[data-slot="proof-docbar"]')).toBe(docbarBefore);
    expect(document.querySelector('[data-slot="grade-split-group"]')).toBe(splitGroupBefore);
  });

  it('FileThumbStrip 传入乱序文件名挂载即默认自动排为 1,2,3 且支持撤销；无序号微信照片后台静默智能排页', async () => {
    const f3 = new File([new Uint8Array([0xff, 0xd8, 0xff])], '第3页.jpg', { type: 'image/jpeg' });
    const f1 = new File([new Uint8Array([0xff, 0xd8, 0xff])], '第1页.jpg', { type: 'image/jpeg' });
    const f2 = new File([new Uint8Array([0xff, 0xd8, 0xff])], '第2页.jpg', { type: 'image/jpeg' });

    function StatefulStrip({ initial, enableAiSort = true }: { initial: File[]; enableAiSort?: boolean }) {
      const [files, setFiles] = useState(initial);
      return (
        <div>
          <div data-testid="order-names">{files.map((f) => f.name).join(',')}</div>
          <FileThumbStrip
            files={files}
            enableAiSort={enableAiSort}
            onMove={(idx, delta) => {
              const target = idx + delta;
              if (target < 0 || target >= files.length) return;
              const next = [...files];
              [next[idx], next[target]] = [next[target], next[idx]];
              setFiles(next);
            }}
            onReorderFiles={setFiles}
          />
        </div>
      );
    }

    const firstView = render(
      <AppProviders>
        <StatefulStrip initial={[f3, f1, f2]} />
      </AppProviders>,
    );

    // 1. 挂载即自动排为 第1页,第2页,第3页，且不再出现手动「自然页序整理」按钮
    await waitFor(() => {
      expect(screen.getByTestId('order-names')).toHaveTextContent('第1页.jpg,第2页.jpg,第3页.jpg');
    });
    expect(screen.queryByRole('button', { name: /自然页序整理/ })).toBeNull();
    expect(screen.getByText('已自动理顺页序')).toBeInTheDocument();

    // 点击「撤销」恢复原始顺序，且不会被二次强制重排回去
    fireEvent.click(screen.getByRole('button', { name: /撤销/ }));
    await waitFor(() => {
      expect(screen.getByTestId('order-names')).toHaveTextContent('第3页.jpg,第1页.jpg,第2页.jpg');
    });
    expect(mockApi.sortPages).not.toHaveBeenCalled();
    firstView.unmount();

    // 2. 无自然序号的微信随机图片：自动在后台静默触发一次 AI 排页并平滑应用
    const wxA = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'mmexport1710001.jpg', { type: 'image/jpeg' });
    const wxB = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'mmexport1710002.jpg', { type: 'image/jpeg' });
    mockApi.sortPages.mockResolvedValueOnce({
      order: [1, 0],
      pages: [
        { index: 1, suggestedOrder: 1, pageLabel: '第1页', questionRange: '1-6题', rotationDeg: 0, confidence: 0.92, reason: '卷头' },
        { index: 0, suggestedOrder: 2, pageLabel: '第2页', questionRange: '7-12题', rotationDeg: 0, confidence: 0.9, reason: '尾页' },
      ],
      note: '已按卷头识别排序',
    });

    render(
      <AppProviders>
        <StatefulStrip initial={[wxA, wxB]} enableAiSort />
      </AppProviders>,
    );

    await waitFor(() => expect(mockApi.sortPages).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(screen.getByTestId('order-names')).toHaveTextContent('mmexport1710002.jpg,mmexport1710001.jpg');
    });
    expect(screen.getByText('已自动理顺页序')).toBeInTheDocument();
  });

  it('讲评报告阻塞时一并禁用 AI 总结全班，指出待处理题目', async () => {
    mockApi.getBatch.mockResolvedValueOnce({
      ...makeBatch([makeSub('s1', '学生甲', 90, 100, 1)]),
      reportGate: { canGenerate: false, blockers: [
        { submissionId: 's1', label: '学生甲', questionNo: '9', reviewState: 'deferred' },
      ] },
    });
    renderRoute(['/batches/b1?tab=stats']);
    expect(await screen.findByRole('button', { name: 'AI 总结全班' })).toBeDisabled();
    expect(screen.getByText(/请先核对 学生甲 第 9 题/)).toBeVisible();
    expect(screen.getByText(/请先处理讲评报告列出的 1 项/)).toBeVisible();
    expect(screen.queryByText(/点击右上角「AI 总结全班」/)).toBeNull();
  });

  it('BatchDetailPage：done===1 渲染聚焦单卷速览而非半屏点阵图；done>=3 严格过滤 0% 满分题且空题干不渲染操作提示词', async () => {
    const singleSub = makeSub('sub-solo', '整卷批改 · 12-11 20:09', 91.5, 96, 0);
    const statsWithZeroLoss: EnrichedBatchQuestionStat[] = [
      {
        questionNo: '6',
        paperQuestionId: null,
        count: 1,
        wrongCount: 1,
        averageScore: 0,
        maxScore: 3,
        errorRate: 1,
        errorTagCounts: { concept: 1 },
        stemLatex: '下列说法错误的是（ ）',
        referenceAnswerLatex: 'C',
        figureSvg: null,
        stepStats: [],
        samples: [
          {
            resultId: 'res-6',
            submissionId: 'sub-solo',
            label: singleSub.label,
            score: 0,
            maxScore: 3,
            verdict: 'wrong',
            status: 'ok',
            teacherOverridden: false,
            updatedAt: '2026-12-10T10:05:00Z',
            studentAnswerLatex: 'A',
            comment: '概念混淆',
            page: 1,
            anchorY: 120,
            errorTag: 'concept',
            studentSteps: [],
            stepScores: [],
          },
        ],
      },
      {
        questionNo: '18(2)',
        paperQuestionId: null,
        count: 1,
        wrongCount: 1,
        averageScore: 1.5,
        maxScore: 3,
        errorRate: 0.5,
        errorTagCounts: { calculation: 1 },
        stemLatex: '',
        referenceAnswerLatex: '$x > -4$',
        figureSvg: null,
        stepStats: [],
        samples: [],
      },
      {
        questionNo: '1',
        paperQuestionId: null,
        count: 1,
        wrongCount: 0,
        averageScore: 3,
        maxScore: 3,
        errorRate: 0,
        errorTagCounts: {},
        stemLatex: '',
        referenceAnswerLatex: 'A',
        figureSvg: null,
        stepStats: [],
        samples: [],
      },
    ];

    // 1. done === 1：渲染单卷聚焦面板，不渲染数轴点阵与 0% 满分题
    mockApi.getBatch.mockResolvedValueOnce(makeBatch([singleSub], '整卷批改 · 12-11 20:09'));
    mockApi.getBatchStats.mockResolvedValueOnce(statsWithZeroLoss);

    const soloView = renderRoute(['/batches/b1']);
    const focusPanel = await waitFor(() => {
      const el = document.querySelector('[data-slot="small-sample-focus-panel"]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(document.querySelector('[data-slot="student-dot-plot"]')).toBeNull();
    expect(within(focusPanel).getByText('91.5')).toBeInTheDocument();
    expect(within(focusPanel).getByRole('button', { name: /进入审卷 \/ 核对/ })).toBeInTheDocument();
    expect(within(focusPanel).getByText(/本卷失分题速览/)).toBeInTheDocument();
    expect(within(focusPanel).getByRole('link', { name: /#6/ })).toHaveAttribute(
      'href',
      '/batches/b1/submissions/sub-solo?resultId=res-6&page=1',
    );
    expect(within(focusPanel).queryByText(/#1\b/)).toBeNull();
    expect(screen.queryByText(/点击打开讲评对照/)).toBeNull();
    soloView.unmount();

    // 2. done === 3：展开全班分数分布点阵 + 最该讲的高频错题，严格剔除失分 0% 的 #1，且空题干 #18(2) 显示「第 18(2) 题」
    const multiBatch = makeBatch([
      makeSub('s1', '同学甲', 92, 100, 0),
      makeSub('s2', '同学乙', 78, 100, 1),
      makeSub('s3', '同学丙', 84, 100, 0),
    ]);
    mockApi.getBatch.mockResolvedValueOnce(multiBatch);
    mockApi.getBatchStats.mockResolvedValueOnce(statsWithZeroLoss);

    renderRoute(['/batches/b1']);
    const topMissedEl = await waitFor(() => {
      const el = document.querySelector('[data-slot="top-missed-questions"]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(document.querySelectorAll('[data-slot="student-score-dot"]')).toHaveLength(3);
    expect(within(topMissedEl).getByText('第 18(2) 题')).toBeInTheDocument();
    expect(within(topMissedEl).queryByText(/失分 0%/)).toBeNull();
    expect(within(topMissedEl).queryByText(/点击打开讲评对照/)).toBeNull();
    expect(within(topMissedEl).queryByText(/第 1 题/)).toBeNull();
  });

  // @regression HB-REG-REAL-E2E-20261229
  it('无分值矩阵只按已定案题计算掌握率，尚无定案题时显示横线', () => {
    const submissions = [makeSub('a', '甲', 0, 0), makeSub('b', '乙', 0, 0)];
    const stats = ['correct', 'partial', 'review'].map((verdict, index) => ({
      questionNo: String(index + 1), paperQuestionId: null, count: 1, averageScore: 0, maxScore: 0, errorRate: 0,
      samples: [{ submissionId: 'a', label: '甲', score: 0, maxScore: 0, verdict, studentAnswerLatex: '', comment: '' }],
    }));
    render(<MemoryRouter><StudentQuestionMatrix batchId="b1" submissions={submissions} stats={stats} /></MemoryRouter>);
    expect(screen.getByRole('columnheader', { name: '掌握率' })).toBeInTheDocument();
    expect(screen.getByRole('row', { name: /甲/ })).toHaveTextContent('50%');
    expect(screen.getByRole('row', { name: /乙/ })).toHaveTextContent('—');
  });

  it('SubmissionGradePage 右栏：未标号题保护、原题/评语自动去重、英文内部字段名净化、存疑焦点与作答对照排版', async () => {
    const sub = makeSub('s-raw', '整卷批改 · 12-10 15:56', 0, 0, 1);
    const duplicateText =
      '可见推导由 r^2=(ax)^2+(a-r)^2 得到 y=(x^2+1)/4，代数计算正确。本页未显示对应题号与完整题干。max_score 暂填 0 表示原题分值未知，score 留空待复核。';
    mockApi.getBatch.mockResolvedValueOnce(makeBatch([sub], '整卷批改 · 12-10 15:56'));
    mockApi.getSubmission.mockResolvedValueOnce({
      ...sub,
      results: [
        {
          id: 'res-unnumbered',
          submissionId: 's-raw',
          paperQuestionId: null,
          orderIndex: 0,
          questionNo: '题号未显示',
          page: 1,
          pages: [1],
          anchorY: 320,
          verdict: 'review',
          score: null,
          maxScore: 0,
          status: 'needs_review',
          studentAnswerLatex: '$y = \\frac{x^2+1}{4}$',
          studentSteps: ['步骤 1'],
          stepScores: [],
          stepScoresOverridden: false,
          errorTag: null,
          comment: duplicateText,
          wrongExcerptLatex: duplicateText,
          draftQuestion: { answerLatex: 'B' },
          teacherOverridden: false,
          aiMeta: null,
          recheck: null,
          updatedAt: '2026-12-10T15:56:00Z',
          paperQuestion: null,
        },
      ],
    });

    renderRoute(['/batches/b1/submissions/s-raw']);
    const card = (await screen.findByText('未标号题')).closest<HTMLElement>('[data-result-card="expanded"]')!;
    expect(card).toHaveAttribute('data-result-id', 'res-unnumbered');

    // 1. 题号保护：渲染「未标号题」，绝不出现「第 题号未显示 题」
    expect(within(card).getByText('未标号题')).toHaveClass('font-display');
    expect(document.body.textContent).not.toContain('第 题号未显示 题');

    // 2. 无分值题提供掌握度裁决与置顶存疑焦点
    for (const name of ['✓ 正确', '△ 半对', '✕ 错误', '未作答']) {
      expect(within(card).getByRole('button', { name })).toBeEnabled();
    }
    expect(card).not.toHaveTextContent('分值待定');
    expect(card.querySelector('[data-slot="needs-review-focus"]')).not.toBeNull();

    // 3. 原题与评语完全一致时自动去重隐藏「识别原题」块
    expect(card.querySelector('[data-slot="recognized-stem-block"]')).toBeNull();
    expect(within(card).queryByText('识别原题')).toBeNull();

    // 4. 自动净化 max_score / score 内部字段名
    const commentEl = card.querySelector('[data-slot="grading-comment-display"]') as HTMLElement;
    expect(commentEl).not.toBeNull();
    expect(commentEl.textContent).toContain('满分暂填 0');
    expect(commentEl.textContent).toContain('得分留空待复核');
    expect(commentEl.textContent).not.toMatch(/max_score|\bscore\b/i);

    for (const label of ['学生作答', '参考答案']) {
      const heading = within(card).getByText(label);
      expect(heading).toHaveClass('text-[12px]');
      expect(heading.parentElement?.nextElementSibling).toHaveClass('font-serif', 'text-[15px]', 'leading-relaxed');
    }
    expect(card.closest('[data-slot="grade-cards-scroll"]')).toHaveClass('pb-20', 'scroll-pb-20');
  });

  it('ClassesPage 无孤立左栏水平切换 + BatchesPage 居中案头、待处理置顶与孤立逗号标题兜底', async () => {
    const sampleBatches: BatchSummary[] = [
      {
        id: 'b-done',
        ownerId: 'u1',
        title: ',',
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
        createdAt: '2026-12-10T15:46:00Z',
        counts: { total: 1, running: 0, done: 1, failed: 0, needsReview: 0 },
      },
      {
        id: 'b-review',
        ownerId: 'u1',
        title: '八年级数学周测卷',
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
        createdAt: '2026-12-09T22:58:00Z',
        counts: { total: 1, running: 0, done: 1, failed: 0, needsReview: 2 },
      },
    ];
    mockApi.listBatches.mockResolvedValueOnce(sampleBatches);
    mockApi.getBatch.mockResolvedValueOnce({ ...makeBatch([]), id: 'b-review' });
    mockApi.listClasses.mockResolvedValue([
      { id: 'c1', ownerId: 'u1', name: '八年级 1 班', code: '762769', createdAt: '2026-12-09T19:58:00Z' },
      { id: 'c2', ownerId: 'u1', name: '八年级 2 班', code: '883412', createdAt: '2026-12-10T09:00:00Z' },
    ]);
    mockApi.listClassStudents.mockResolvedValue([
      { ...teacherUser, id: 'stu-1', username: 'ycyc', role: 'student' },
    ]);

    const batchesView = renderRoute(['/batches']);
    expect(await screen.findByText('八年级数学周测卷')).toBeInTheDocument();

    // 待处理置顶，近期记录在后，且孤立逗号标题优雅回退为「未命名批改 · ...」
    const attentionGroup = document.querySelector('[data-slot="assessment-attention-group"]') as HTMLElement;
    const recentGroup = document.querySelector('[data-slot="assessment-recent-group"]') as HTMLElement;
    expect(attentionGroup).not.toBeNull();
    expect(recentGroup).not.toBeNull();
    expect(within(attentionGroup).getByText('待处理（1）')).toBeInTheDocument();
    expect(within(attentionGroup).getByText('2 份待复核 →')).toBeInTheDocument();
    expect(within(recentGroup).getByText(/未命名批改 · /)).toBeInTheDocument();
    expect(within(recentGroup).queryByRole('link', { name: ',' })).toBeNull();
    batchesView.unmount();

    // ClassesPage：无 <aside>，水平切换栏 + 居中案头 + 唯一主按钮
    renderRoute(['/classes']);
    expect(await screen.findByRole('heading', { name: '八年级 1 班' })).toBeInTheDocument();
    expect(document.querySelector('aside')).toBeNull();
    expect(document.querySelector('[data-slot="classes-centered-desk"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="class-switcher-bar"]')).not.toBeNull();
    expect(screen.getByRole('button', { name: /给本班布置作业/ })).toBeInTheDocument();
  });

  it('回归 P0-1/P0-2：翻卷 s1 -> s2 保留 PageViewer 锁定缩放状态，且 s2 加载窗口内按 C/W 绝不误改 s1', async () => {
    const sub1 = makeSub('s1', '张三', 88, 100, 1);
    const sub2 = makeSub('s2', '李四', 95, 100, 0);
    mockApi.getBatch.mockResolvedValue(makeBatch([sub1, sub2]));

    const detail1: SubmissionDetail = {
      ...sub1,
      results: [
        {
          id: 'r1',
          submissionId: 's1',
          paperQuestionId: null,
          orderIndex: 0,
          questionNo: '1',
          page: 1,
          pages: [1],
          anchorY: 200,
          verdict: 'review',
          score: 4,
          maxScore: 6,
          status: 'needs_review',
          studentAnswerLatex: '$x=3$',
          studentSteps: [],
          stepScores: [],
          stepScoresOverridden: false,
          errorTag: null,
          comment: '待核对步骤',
          wrongExcerptLatex: null,
          teacherOverridden: false,
          aiMeta: null,
          recheck: null,
          updatedAt: '2026-12-10T10:05:00Z',
          paperQuestion: null,
        },
      ],
    };
    const detail2: SubmissionDetail = {
      ...sub2,
      results: [
        {
          id: 'r2',
          submissionId: 's2',
          paperQuestionId: null,
          orderIndex: 0,
          questionNo: '1',
          page: 1,
          pages: [1],
          anchorY: 240,
          verdict: 'correct',
          score: 6,
          maxScore: 6,
          status: 'ok',
          studentAnswerLatex: '$x=5$',
          studentSteps: [],
          stepScores: [],
          stepScoresOverridden: false,
          errorTag: null,
          comment: '完全正确',
          wrongExcerptLatex: null,
          teacherOverridden: false,
          aiMeta: null,
          recheck: null,
          updatedAt: '2026-12-10T10:05:00Z',
          paperQuestion: null,
        },
      ],
    };

    let resolveSub2!: (val: SubmissionDetail) => void;
    const sub2Promise = new Promise<SubmissionDetail>((resolve) => {
      resolveSub2 = resolve;
    });

    mockApi.getSubmission.mockImplementation((id: string) =>
      id === 's2' ? sub2Promise : Promise.resolve(detail1),
    );

    renderRoute(['/batches/b1/submissions/s1']);
    expect(await screen.findByRole('heading', { name: '张三' })).toBeInTheDocument();

    // 开启「锁定缩放」
    const lockBtn = screen.getByRole('button', { name: '锁定缩放' });
    expect(lockBtn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(lockBtn);
    expect(lockBtn).toHaveAttribute('aria-pressed', 'true');

    // 按 ] 切到 s2（此时 s2 仍在网络加载中，页面处于 keepPreviousData 窗口）
    fireEvent.keyDown(window, { key: ']' });
    await waitFor(() => expect(mockApi.getSubmission).toHaveBeenCalledWith('s2'));

    // 加载窗口内连按 C 与 W，绝不能误改 s1 的 r1
    fireEvent.keyDown(window, { key: 'c' });
    fireEvent.keyDown(window, { key: 'w' });
    expect(mockApi.patchResult).not.toHaveBeenCalled();

    // s2 返回后，PageViewer 未重挂，「锁定缩放」依然保持开启
    resolveSub2(detail2);
    expect(await screen.findByRole('heading', { name: '李四' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '锁定缩放' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '锁定缩放' })).toBe(lockBtn);
  });

  // @regression HB-REG-REAL-E2E-20261229
  it('无分值题按 C / P / W 分别提交正确、半对、错误，每次仅写入一次', async () => {
    const sub = makeSub('s-pending-max', '王五', 0, 0, 1);
    mockApi.getBatch.mockResolvedValue(makeBatch([sub], '随手直批'));
    const detail: SubmissionDetail = {
      ...sub,
      results: [{
        id: 'res-zero-max', submissionId: sub.id, paperQuestionId: null, orderIndex: 0, questionNo: '12',
        page: 1, pages: [1], anchorY: 200, verdict: 'review', score: null, maxScore: 0, status: 'needs_review',
        studentAnswerLatex: '$x=2$', studentSteps: [], stepScores: [], stepScoresOverridden: false,
        errorTag: null, comment: '', wrongExcerptLatex: null, teacherOverridden: false, aiMeta: null,
        recheck: null, updatedAt: sub.updatedAt, paperQuestion: null,
      }],
    };
    mockApi.getSubmission.mockImplementation(async () => detail);
    mockApi.patchResult.mockImplementation(async (_, patch) => {
      const result = { ...detail.results[0], ...patch, status: 'ok', teacherOverridden: true };
      detail.results = [result];
      return result;
    });

    renderRoute(['/batches/b1/submissions/s-pending-max']);
    const card = await waitFor(() => {
      const el = document.querySelector('[data-result-card="expanded"][data-result-id="res-zero-max"]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });

    expect(within(card).queryByRole('button', { name: '满分' })).toBeNull();
    expect(card).not.toHaveTextContent(/0\s*\/\s*0\s*分/);
    const keys = [['c', 'correct', '✓ 正确'], ['p', 'partial', '△ 半对'], ['w', 'wrong', '✕ 错误']];
    for (const [key, verdict, name] of keys) {
      fireEvent.keyDown(window, { key });
      await waitFor(() => expect(within(card).getByRole('button', { name })).toHaveAttribute('aria-pressed', 'true'));
      expect(mockApi.patchResult).toHaveBeenLastCalledWith('res-zero-max', expect.objectContaining({
        score: 0, verdict, expectedUpdatedAt: sub.updatedAt,
      }));
    }
    expect(mockApi.patchResult).toHaveBeenCalledTimes(3);
  });

  it('回归 P1-2 & P1-3：含 \\frac 数学题干不误隐藏，\\text{score}/z-score/英文句不被误改；待裁定题不计入正确', async () => {
    // 1. 含 \frac 的真实题干与含同类 \frac 的解析绝不误判为重复而隐藏
    expect(
      isRedundantStemVsComment(
        '计算 $\\frac{1}{2} + \\frac{1}{3} + \\frac{1}{6}$',
        '由 $\\frac{1}{2} + \\frac{1}{3} + \\frac{1}{6} = 1$，学生误算为 $\\frac{3}{11}$，扣 3 分。',
      ),
    ).toBe(false);
    expect(
      isRedundantStemVsComment(
        '已知 $\\frac{x}{a} + \\frac{y}{b} = 1$',
        '本题由 $\\frac{x}{a} + \\frac{y}{b} = 1$ 变形得 $bx + ay = ab$，移项漏负号。',
      ),
    ).toBe(false);

    // 2. \text{score}、z-score 与英文原句保持完整，仅中文语境内部字段名净化
    expect(sanitizeGradingDisplayText('$\\text{score} = \\frac{a+b}{2}$')).toBe(
      '$\\text{score} = \\frac{a+b}{2}$',
    );
    expect(sanitizeGradingDisplayText('计算标准分 z-score 的值')).toBe('计算标准分 z-score 的值');
    expect(sanitizeGradingDisplayText('What was Tom\'s score?')).toBe('What was Tom\'s score?');
    expect(sanitizeGradingDisplayText('原题分值未知，score 留空待复核')).toBe(
      '原题分值未知，得分留空待复核',
    );

    // 3. BatchDiagnosticCanvas：仅存在 needs_review（score: null, errorRate: 0）时不计入正确且不显示绿色「全部题目均无失分」
    const pendingSub = makeSub('sub-pending', '赵六', 0, 0, 1);
    const pendingStats: EnrichedBatchQuestionStat[] = [
      {
        questionNo: '题号未显示',
        paperQuestionId: null,
        count: 1,
        wrongCount: 0,
        averageScore: null,
        maxScore: 0,
        errorRate: 0,
        errorTagCounts: {},
        stemLatex: '',
        referenceAnswerLatex: '',
        figureSvg: null,
        stepStats: [],
        samples: [
          {
            resultId: 'res-p1',
            submissionId: 'sub-pending',
            label: pendingSub.label,
            score: null,
            maxScore: 0,
            verdict: 'review',
            status: 'needs_review',
            teacherOverridden: false,
            updatedAt: '2026-12-10T10:05:00Z',
            studentAnswerLatex: '$x=1$',
            comment: '待裁定',
            page: 1,
            anchorY: 120,
            errorTag: null,
            studentSteps: [],
            stepScores: [],
          },
        ],
      },
    ];
    mockApi.getBatch.mockResolvedValueOnce(makeBatch([pendingSub], '待裁定单卷'));
    mockApi.getBatchStats.mockResolvedValueOnce(pendingStats);

    renderRoute(['/batches/b1']);
    const focusPanel = await waitFor(() => {
      const el = document.querySelector('[data-slot="small-sample-focus-panel"]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(within(focusPanel).getByText('已判题目暂无失分，待裁定题确认后更新')).toBeInTheDocument();
    expect(within(focusPanel).queryByText(/全部题目均无失分/)).toBeNull();
    expect(focusPanel.textContent).toContain('正确 0 题');
  });
});
