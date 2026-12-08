import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import type { MistakeView } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { BatchLayout } from '@/features/batches/BatchLayout';
import { SubmissionGradePage } from '@/features/batches/SubmissionGradePage';
import { buildMistakeSourceHref, buildWorksheetTex, hasMistakeFigure, MistakesPage } from '@/features/mistakes/MistakesPage';

const reducedMotionState = vi.hoisted(() => ({ value: false }));

vi.mock('framer-motion', async (importOriginal) => {
  const actual = await importOriginal<typeof import('framer-motion')>();
  return {
    ...actual,
    useReducedMotion: () => reducedMotionState.value,
  };
});

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
  searchMistakes: vi.fn(),
  updateMistake: vi.fn(),
  bulkMistakes: vi.fn(),
  indexMistake: vi.fn(),
  getBatch: vi.fn(),
  getBatchStats: vi.fn(),
  getSubmission: vi.fn(),
  listPromptTemplates: vi.fn(),
  submissionPageUrl: (id: string, page: number) => `/api/v2/submissions/${id}/pages/${page}`,
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { ...actual.api, ...mockApi },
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

const baseMistake: MistakeView = {
  id: 'm1',
  ownerId: 'u1',
  questionResultId: 'r2',
  paperQuestionId: null,
  title: '二次函数配图错题（figureImageKey）',
  stemLatex: '已知抛物线 $y = x^2 - 2x + 3$，求顶点坐标。',
  studentWrongLatex: '$(2, 3)$',
  analysisLatex: '配方得 $y = (x-1)^2 + 2$，顶点 $(1,2)$。',
  figureSvg: null,
  figureImageKey: 'mistakes/m1/figure-crop.jpg',
  figureMode: 'image',
  topicIds: [],
  favorite: false,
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
    batchTitle: '期中数学直批任务',
    submissionId: 's1',
    submissionLabel: '张三',
    questionResultId: 'r2',
    questionNo: '15',
    page: 2,
  },
};

const svgMistake: MistakeView = {
  ...baseMistake,
  id: 'm2',
  questionResultId: 'r1',
  title: '几何辅助线错题（figureSvg）',
  stemLatex: '如图，$\\triangle ABC$ 中 $AB=AC$。',
  figureSvg: '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>',
  figureImageKey: null,
  figureMode: 'svg',
  source: {
    batchId: 'b1',
    batchTitle: '期中数学直批任务',
    submissionId: 's1',
    submissionLabel: '张三',
    questionResultId: 'r1',
    questionNo: '14',
    page: 1,
  },
};

const manualMistake: MistakeView = {
  ...baseMistake,
  id: 'm3',
  questionResultId: null,
  title: '手动录入无图错题',
  stemLatex: '解方程 $2x + 1 = 5$。',
  figureSvg: null,
  figureImageKey: null,
  figureMode: 'auto',
  source: null,
};

const sampleBatchDetail = {
  id: 'b1',
  ownerId: 'u1',
  title: '期中数学直批任务',
  classId: null,
  paperId: null,
  providerId: null,
  referenceText: '',
  referenceFiles: [],
  instructions: '',
  published: false,
  showAnswers: false,
  createdAt: '2026-04-01T00:00:00Z',
  paper: null,
  submissions: [
    {
      id: 's1',
      batchId: 'b1',
      studentId: null,
      label: '张三',
      sourceFiles: [{ key: 'k1', mime: 'application/pdf' as const, name: 'zhangsan.pdf', bytes: 1024 }],
      pageCount: 4,
      status: 'done' as const,
      progressText: '',
      error: null,
      totalScore: 6,
      maxScore: 12,
      needsReviewCount: 1,
      exportKey: null,
      createdAt: '2026-04-01T00:00:00Z',
      updatedAt: '2026-04-01T00:00:00Z',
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
      anchorY: 260,
      verdict: 'review' as const,
      score: 4,
      maxScore: 6,
      status: 'needs_review' as const,
      studentAnswerLatex: '$x=2$',
      studentSteps: [],
      stepScores: [],
      stepScoresOverridden: false,
      errorTag: null,
      comment: '待人工核查',
      wrongExcerptLatex: null,
      teacherOverridden: false,
      aiMeta: null,
      updatedAt: '2026-04-01T00:00:00Z',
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
      anchorY: 540,
      verdict: 'wrong' as const,
      score: 2,
      maxScore: 6,
      status: 'ok' as const,
      studentAnswerLatex: '$(2,3)$',
      studentSteps: [],
      stepScores: [],
      stepScoresOverridden: false,
      errorTag: 'calculation' as const,
      comment: '顶点横坐标符号错',
      wrongExcerptLatex: null,
      teacherOverridden: false,
      aiMeta: null,
      updatedAt: '2026-04-01T00:00:00Z',
      paperQuestion: null,
    },
  ],
};

function renderRoutes(initialEntry: string, strict = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const tree = (
    <MemoryRouter initialEntries={[initialEntry]}>
      <AppProviders client={client}>
        <Routes>
          <Route path="/mistakes" element={<MistakesPage />} />
          <Route path="/batches/:batchId" element={<BatchLayout />}>
            <Route path="submissions/:submissionId" element={<SubmissionGradePage />} />
          </Route>
        </Routes>
      </AppProviders>
    </MemoryRouter>
  );
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree);
}

describe('PR #8 拆包 2：错题来源追踪、含图角标、全选、ctex 导出与原答卷深链', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    reducedMotionState.value = false;
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.listTopics.mockResolvedValue([]);
    mockApi.listMistakes.mockResolvedValue([baseMistake, svgMistake, manualMistake]);
    mockApi.getBatch.mockResolvedValue(sampleBatchDetail);
    mockApi.getBatchStats.mockResolvedValue([]);
    mockApi.getSubmission.mockResolvedValue(sampleSubmissionDetail);
    mockApi.listPromptTemplates.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('保留无障碍列表语义、不非法嵌套 div/p 于 button，兼容 figureImageKey 与 figureSvg 含图角标，并支持全选/取消全选', async () => {
    renderRoutes('/mistakes');

    expect(await screen.findByRole('heading', { name: baseMistake.title })).toBeInTheDocument();

    // 1. 列表无障碍结构保持 <ul aria-label="错题列表"><li><button aria-current aria-labelledby>
    const list = screen.getByRole('list', { name: '错题列表' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(3);

    for (const item of items) {
      const btn = within(item).getByRole('button');
      expect(btn.querySelector('div, p')).toBeNull();
    }

    // 2. figureImageKey 与 figureSvg 均渲染「含图」角标，无图错题不显示
    expect(within(items[0]).getByText('含图')).toBeInTheDocument();
    expect(within(items[1]).getByText('含图')).toBeInTheDocument();
    expect(within(items[2]).queryByText('含图')).toBeNull();
    expect(hasMistakeFigure(baseMistake)).toBe(true);
    expect(hasMistakeFigure(svgMistake)).toBe(true);
    expect(hasMistakeFigure(manualMistake)).toBe(false);

    // 详情头部也对 figureImageKey 显示「含配图」角标
    expect(screen.getByText('含配图')).toBeInTheDocument();

    // 3. 来源行与「查看原答卷」深链
    expect(within(items[0]).getByText('来源：期中数学直批任务 · 张三 · P2')).toBeInTheDocument();
    expect(within(items[2]).queryByText(/^来源：/)).toBeNull();

    const sourceLink = screen.getByRole('link', { name: /查看原答卷/ });
    expect(sourceLink).toHaveAttribute('href', '/batches/b1/submissions/s1?resultId=r2&page=2');
    expect(buildMistakeSourceHref(baseMistake)).toBe('/batches/b1/submissions/s1?resultId=r2&page=2');
    expect(buildMistakeSourceHref(manualMistake)).toBeNull();

    // 切到手动录入错题：不显示「含配图」也不显示「查看原答卷」
    fireEvent.click(within(items[2]).getByRole('button', { name: manualMistake.title }));
    expect(await screen.findByRole('heading', { name: manualMistake.title })).toBeInTheDocument();
    expect(screen.queryByText('含配图')).toBeNull();
    expect(screen.queryByRole('link', { name: /查看原答卷/ })).toBeNull();

    // 4. 全选 / 清空已选交互
    const selectAll = screen.getByRole('checkbox', { name: '全选当前列表' });
    fireEvent.click(selectAll);
    expect(screen.getByText('已选 3 道')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '清空已选（3）' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '清空已选（3）' }));
    expect(screen.queryByText('已选 3 道')).toBeNull();
    expect(selectAll).toHaveAttribute('aria-checked', 'false');

    // 再次全选后点击全选框取消全选
    fireEvent.click(selectAll);
    expect(screen.getByText('已选 3 道')).toBeInTheDocument();
    fireEvent.click(selectAll);
    expect(screen.queryByText('已选 3 道')).toBeNull();
  });

  it('LaTeX (.tex) 练习卷导出包含 \\usepackage[UTF8]{ctex} 中文支持', () => {
    const texPractice = buildWorksheetTex([baseMistake], false);
    const texWithAnswers = buildWorksheetTex([baseMistake], true);
    expect(texPractice).toContain('\\documentclass[11pt]{article}\n\\usepackage[UTF8]{ctex}\n');
    expect(texWithAnswers).toContain('\\usepackage[UTF8]{ctex}');
    expect(texWithAnswers).toContain('原错解');
  });

  it('点击「查看原答卷」跳入 SubmissionGradePage 精准定位目标题卡与页码，且合并去重只滚动一次', async () => {
    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});

    renderRoutes('/mistakes');
    const sourceLink = await screen.findByRole('link', { name: /查看原答卷/ });
    fireEvent.click(sourceLink);

    expect(await screen.findByText('第 15 题')).toBeInTheDocument();
    expect(await screen.findByAltText('原卷第 2 页')).toBeInTheDocument();

    await waitFor(() => {
      expect(scrollSpy).toHaveBeenCalledTimes(1);
    });
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' });
  });

  it('原答卷深链滚动尊重 prefers-reduced-motion，并在卸载前清理定时器', async () => {
    reducedMotionState.value = true;
    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});

    // 1. 启用 prefers-reduced-motion 时使用 behavior: 'auto'
    const firstRender = renderRoutes('/batches/b1/submissions/s1?resultId=r2&page=2');
    expect(await screen.findByAltText('原卷第 2 页')).toBeInTheDocument();
    await waitFor(() => {
      expect(scrollSpy).toHaveBeenCalledTimes(1);
    });
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'center', behavior: 'auto' });
    firstRender.unmount();

    // 2. 在 60ms 延迟滚动触发前卸载组件：定时器被 clearTimeout 清理，绝不回调 scrollIntoView
    scrollSpy.mockClear();
    const clearTimeoutSpy = vi.spyOn(window, 'clearTimeout');
    const secondRender = renderRoutes('/batches/b1/submissions/s1?resultId=r2&page=2');
    expect(await screen.findByAltText('原卷第 2 页')).toBeInTheDocument();
    // 卸载前尚未触发 60ms 延迟滚动
    expect(scrollSpy).not.toHaveBeenCalled();
    secondRender.unmount();
    expect(clearTimeoutSpy).toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(scrollSpy).not.toHaveBeenCalled();
  });

  it('原答卷深链 ?resultId=失效ID&page=3 在 StrictMode 下自动回退应用 page=3，不提前 return 丢弃页码', async () => {
    renderRoutes('/batches/b1/submissions/s1?resultId=deleted-after-regrade&page=3', true);

    expect(await screen.findByText('第 14 题')).toBeInTheDocument();
    expect(await screen.findByAltText('原卷第 3 页')).toBeInTheDocument();
  });

  it('PR #8 拆包 3：左栏摘要渲染干净 Unicode 预览且零 KaTeX 膨胀，右栏详情与练习卷完整渲染裸 LaTeX 且中文可折行', async () => {
    const bareLatexMistake: MistakeView = {
      ...manualMistake,
      id: 'm-bare',
      title: '中文混排裸 LaTeX 错题',
      stemLatex: '已知 \\dfrac{x+1}{2} = 3，如图 \\triangle ABC 中 \\angle A = 60^\\circ，求 x 的值。',
      studentWrongLatex: 'x = \\dfrac{5}{2}',
      analysisLatex: '去分母得 x + 1 = 6，故 \\dfrac{x+1}{2} = 3 的解为 x = 5。',
      corrections: [
        {
          answer: '解得 x = 5，且 \\angle A = 60^\\circ',
          note: '注意去分母每一项都要乘 2',
          createdAt: '2026-04-02T09:00:00Z',
        },
      ],
      similarItems: [
        {
          stemLatex: '若 \\dfrac{2x-1}{3} = 5，求 x。',
          answerLatex: 'x = 8',
          analysisLatex: '两边同乘 3 得 2x - 1 = 15，解得 x = 8。',
          createdAt: '2026-04-02T10:00:00Z',
        },
      ],
    };
    mockApi.listMistakes.mockResolvedValue([bareLatexMistake, baseMistake, svgMistake]);

    renderRoutes('/mistakes');

    expect(await screen.findByRole('heading', { name: bareLatexMistake.title })).toBeInTheDocument();

    // 1. 左栏列表摘要干净可读（无裸 $ 与 \dfrac 源码），且零 .katex DOM 节点
    const list = screen.getByRole('list', { name: '错题列表' });
    expect(list.querySelectorAll('.katex')).toHaveLength(0);
    expect(list.textContent).toContain('已知 (x+1)/2 = 3，如图 △ABC 中 ∠A = 60°，求 x 的值。');
    expect(list.textContent).toContain('已知抛物线 y = x² - 2x + 3，求顶点坐标。');
    expect(list.textContent).toContain('如图，△ABC 中 AB=AC。');
    expect(list.textContent).not.toContain('\\dfrac');
    expect(list.textContent).not.toContain('$y =');

    // 2. 右栏详情对题干、原卷错解、解析、订正历程与变式题全部渲染 KaTeX，且中文留在 .katex 之外
    const detailPane = document.querySelector('[data-slot="mistakes-detail-pane"]') as HTMLElement;
    expect(detailPane).toBeTruthy();
    const katexNodes = detailPane.querySelectorAll('.katex');
    expect(katexNodes.length).toBeGreaterThanOrEqual(6);
    for (const node of katexNodes) {
      expect(node.textContent).not.toContain('已知');
      expect(node.textContent).not.toContain('如图');
    }

    // 3. 打印练习卷抽屉同步渲染裸 LaTeX
    fireEvent.click(screen.getByTitle('生成可打印错题练习卷'));
    const sheet = await screen.findByRole('dialog');
    expect(sheet.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(5);
  });
});
