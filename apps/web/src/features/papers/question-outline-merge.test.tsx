import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { DOCX_MIME, type PaperDetail, type PaperQuestion, type User } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { ApiError } from '@/lib/api';
import { PaperEditorPage } from '@/features/papers/PaperEditorPage';
import {
  analyzeQuestionsMerge,
  buildQuestionOutline,
  mergeQuestionStemsSmart,
  naturalQuestionCompareClient,
  parseHierarchicalQuestionNo,
} from '@/lib/questionOutline';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  getPaper: vi.fn(),
  listPromptTemplates: vi.fn(),
  mergePaperQuestions: vi.fn(),
  updatePaperQuestion: vi.fn(),
  deletePaperQuestion: vi.fn(),
  sortPaperQuestions: vi.fn(),
  paperPageUrl: vi.fn((pid: string, page: number) => `/api/papers/${pid}/pages/${page}`),
  paperQuestionFigureUrl: vi.fn((pid: string, qid: string) => `/api/papers/${pid}/questions/${qid}/figure`),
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

const sampleTeacher: User = {
  id: 'u-outline-1',
  username: 'teacher_outline',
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

function makeQuestion(
  orderIndex: number,
  no: string,
  maxScore: number,
  stemLatex: string,
  extra?: Partial<PaperQuestion>,
): PaperQuestion {
  return {
    id: `pq-${orderIndex + 1}`,
    paperId: 'paper-outline-1',
    ownerId: 'u-outline-1',
    orderIndex,
    no,
    kind: 'written',
    maxScore,
    stemLatex,
    optionsJson: [],
    answerLatex: `答案${no}`,
    analysisLatex: `解析${no}`,
    figureSvg: null,
    figureTikz: null,
    figureCaption: null,
    figureImageKey: null,
    figureMode: 'auto',
    knowledgePoints: ['几何综合'],
    rubric: [],
    normalizedText: stemLatex,
    embedding: null,
    embeddingSpace: '',
    createdAt: '2026-04-02T00:00:00.000Z',
    updatedAt: '2026-04-02T00:00:00.000Z',
    ...extra,
  };
}

const SHARED_STEM_20 =
  '如图，在菱形 $ABCD$ 中，对角线 $AC, BD$ 交于点 $O$，$AB = 5$，$AC = 6$。';

function buildSamplePaperQuestions(): PaperQuestion[] {
  return [
    makeQuestion(0, '1', 3, '计算 $(-2)^3$ 的值。', { kind: 'choice', optionsJson: ['A. -8', 'B. 8'] }),
    makeQuestion(1, '2', 3, '分解因式：$a^2 - 4 =$ ____。', { kind: 'fill' }),
    makeQuestion(2, '18(1)', 6, '解不等式组公共条件：已知关于 $x$ 的不等式组。\n（1）解不等式①；'),
    makeQuestion(3, '18(2)', 6, '解不等式组公共条件：已知关于 $x$ 的不等式组。\n（2）求整数解之和。'),
    makeQuestion(4, '20(1)', 6, `${SHARED_STEM_20}\n（1）求 $BD$ 的长；`),
    makeQuestion(5, '20(2)', 6, `${SHARED_STEM_20}\n（2）求菱形 $ABCD$ 的面积；`),
    makeQuestion(6, '20(3)', 6, `${SHARED_STEM_20}\n（3）若点 $E$ 为 $BC$ 中点，求 $OE$ 的长。`),
    makeQuestion(7, '23(1)', 12, '抛物线压轴公共题干：已知抛物线 $y = ax^2 + bx + 3$。\n（1）求解析式；'),
    makeQuestion(8, '23(2)', 12, '抛物线压轴公共题干：已知抛物线 $y = ax^2 + bx + 3$。\n（2）求最大面积。'),
  ];
}

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

describe('大题-小题树状大纲、疑似重复赋分检测与多选去重智能合题', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.sortPaperQuestions.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
  });

  it('questionOutline 纯函数：兼容多种 K12 小问题号写法、标记疑似重复大题分并精准去重公共大题干', () => {
    expect(parseHierarchicalQuestionNo('18(1)')).toMatchObject({ parentNo: '18', subLabel: '(1)' });
    expect(parseHierarchicalQuestionNo('18（2）')).toMatchObject({ parentNo: '18', subLabel: '(2)' });
    expect(parseHierarchicalQuestionNo('18-1')).toMatchObject({ parentNo: '18', subLabel: '(1)' });
    expect(parseHierarchicalQuestionNo('18.2')).toMatchObject({ parentNo: '18', subLabel: '(2)' });
    expect(parseHierarchicalQuestionNo('18①')).toMatchObject({ parentNo: '18', subLabel: '(1)' });

    const qs = buildSamplePaperQuestions();
    const outline = buildQuestionOutline(qs);
    // 2 道独立单题(1, 2) + 3 个复合父组(18, 20, 23) = 5 道大题 / 9 小问
    expect(outline.parentGroupCount).toBe(5);
    expect(outline.questionCount).toBe(9);
    expect(outline.compositeGroupCount).toBe(3);
    expect(outline.suspectedGroupCount).toBe(3);
    // 账面累加分：3+3 + (6+6) + (6+6+6) + (12+12) = 60；按共享分校准：3+3 + 6 + 6 + 12 = 30
    expect(outline.totalScore).toBe(60);
    expect(outline.calibratedTotalScore).toBe(30);

    const group20 = outline.nodes.find((n) => n.kind === 'group' && n.parentNo === '20');
    expect(group20).toBeDefined();
    if (group20?.kind === 'group') {
      expect(group20.subtotalScore).toBe(18);
      expect(group20.uniformScore).toBe(6);
      expect(group20.suspectedRepeatedScore).toBe(true);
      expect(group20.rangeLabel).toBe('20(1)–(3)');
    }

    const deduped = mergeQuestionStemsSmart(qs.slice(4, 7));
    expect(deduped.split('在菱形 $ABCD$ 中')).toHaveLength(2);
    expect(deduped).toContain('（1）求 $BD$ 的长；');
    expect(deduped).toContain('（2）求菱形 $ABCD$ 的面积；');
    expect(deduped).toContain('（3）若点 $E$ 为 $BC$ 中点，求 $OE$ 的长。');

    const analysis = analyzeQuestionsMerge(qs.slice(4, 7), qs);
    expect(analysis).toMatchObject({
      areContiguous: true,
      inferredTargetNo: '20',
      sumScore: 18,
      uniformScore: 6,
      suspectedRepeatedScore: true,
      recommendedMaxScore: 6,
      hasSharedStemDedup: true,
    });

    // 中文大题节号 一、1..一、8 选择题绝不误聚合成“第 一 题”或误判重复赋分
    const sectionChoices = Array.from({ length: 8 }, (_, idx) =>
      makeQuestion(idx, `一、${idx + 1}`, 5, `选择题 ${idx + 1}`, {
        kind: 'choice',
        optionsJson: ['A. 1', 'B. 2', 'C. 3', 'D. 4'],
      }),
    );
    const sectionOutline = buildQuestionOutline(sectionChoices);
    expect(sectionOutline.compositeGroupCount).toBe(0);
    expect(sectionOutline.suspectedGroupCount).toBe(0);
    expect(sectionOutline.parentGroupCount).toBe(8);
    expect(sectionOutline.calibratedTotalScore).toBe(40);

    // 即便子问带括号 16(1)..16(4)，只要是选择题/判断题也绝不误判为疑似重复分
    const clozeChoices = Array.from({ length: 4 }, (_, idx) =>
      makeQuestion(idx, `16(${idx + 1})`, 5, `完形第 ${idx + 1} 空`, {
        kind: 'choice',
        optionsJson: ['A', 'B', 'C', 'D'],
      }),
    );
    const clozeOutline = buildQuestionOutline(clozeChoices);
    expect(clozeOutline.compositeGroupCount).toBe(1);
    expect(clozeOutline.suspectedGroupCount).toBe(0);
    expect(analyzeQuestionsMerge(clozeChoices, clozeChoices).suspectedRepeatedScore).toBe(false);

    // 自然题号排序：带圈题号与复合中文数字
    expect(
      ['2', '10', '11', '1①', '12', '1②'].sort(naturalQuestionCompareClient),
    ).toEqual(['1①', '1②', '2', '10', '11', '12']);
    expect(
      ['一', '十', '二十', '十二', '十一'].sort(naturalQuestionCompareClient),
    ).toEqual(['一', '十', '十一', '十二', '二十']);

    // 行间公式 $$...$$ / \begin{cases} 与 "如图①所示" 去重不断裂
    const mathStem =
      '如图①所示，函数 $$f(a) = a^2 - 2a + 1$$ 与 $$g(x) = \\begin{cases} x, & x > 0 \\\\ -x, & x \\le 0 \\end{cases}$$。';
    expect(
      mergeQuestionStemsSmart([
        { no: '19(1)', stemLatex: `${mathStem}\n（1）求 $f(1)$；` },
        { no: '19(2)', stemLatex: `${mathStem}\n（2）求 $g(-2)$。` },
      ]),
    ).toBe(`${mathStem}\n（1）求 $f(1)$；\n（2）求 $g(-2)$。`);
  });

  it('PaperEditorPage：渲染全卷总分看板与父子缩进树，移除手动排序按钮，点击第 20 题父组「合题」默认预填 20 与共享 6 分并去重合并', async () => {
    let currentPaper: PaperDetail = {
      id: 'paper-outline-1',
      ownerId: 'u-outline-1',
      title: '九年级数学期中实拍卷',
      subject: '数学',
      sourceKind: 'library',
      promptTemplateId: null,
      sourceFiles: [{ key: 'k-docx', mime: DOCX_MIME, name: 'midterm.docx', bytes: 4096 }],
      answerFiles: [],
      status: 'done',
      fullLatex: '',
      pageCount: 0,
      progressText: '',
      error: null,
      createdAt: '2026-04-02T00:00:00.000Z',
      updatedAt: '2026-04-02T00:00:00.000Z',
      questions: buildSamplePaperQuestions(),
    };
    mockApi.getPaper.mockImplementation(async () => currentPaper);

    const mergedQ20: PaperQuestion = {
      ...currentPaper.questions[4],
      no: '20',
      maxScore: 6,
      stemLatex: mergeQuestionStemsSmart(currentPaper.questions.slice(4, 7)),
      answerLatex: '（1）答案20(1)\n（2）答案20(2)\n（3）答案20(3)',
    };
    mockApi.mergePaperQuestions.mockImplementation(async () => {
      currentPaper = {
        ...currentPaper,
        questions: [
          ...currentPaper.questions.slice(0, 4),
          mergedQ20,
          ...currentPaper.questions.slice(7),
        ].map((q, idx) => ({ ...q, orderIndex: idx })),
      };
      return mergedQ20;
    });

    render(
      <AppProviders client={makeQueryClient()}>
        <MemoryRouter initialEntries={['/papers/paper-outline-1']}>
          <Routes>
            <Route path="/papers/:paperId" element={<PaperEditorPage />} />
          </Routes>
        </MemoryRouter>
      </AppProviders>,
    );

    // 1. 顶部常驻整卷总分与题量看板，且已移除旧版手动「按自然题号自动排序」按钮
    expect(await screen.findByText('全卷总分 60 分')).toBeInTheDocument();
    expect(screen.getByText('共 5 大题 / 9 小问')).toBeInTheDocument();
    expect(screen.getByText(/疑似重复分 3 组（校准 30 分）/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '按自然题号自动排序' })).toBeNull();

    // 2. Gradescope 式父组 → 子问缩进树（子问直接简洁显示 (1)/(2)/(3)，父组显示琥珀 18分? 提示与一键合题）
    const group20El = document.querySelector('[data-slot="outline-parent-group"][data-parent-no="20"]') as HTMLElement;
    expect(group20El).not.toBeNull();
    expect(within(group20El).getByText('第 20 题')).toBeInTheDocument();
    expect(within(group20El).getByText('18分?')).toBeInTheDocument();
    expect(within(group20El).getByRole('button', { name: /^\(1\)/ })).toBeInTheDocument();
    expect(within(group20El).getByRole('button', { name: /^\(2\)/ })).toBeInTheDocument();
    expect(within(group20El).getByRole('button', { name: /^\(3\)/ })).toBeInTheDocument();
    expect(within(group20El).queryByText('第 20(1) 题')).toBeNull();

    // 支持点击父组头折叠 / 展开子问
    fireEvent.click(within(group20El).getByRole('button', { name: '第 20 题' }));
    expect(within(group20El).queryByRole('button', { name: /^\(1\)/ })).toBeNull();
    fireEvent.click(within(group20El).getByRole('button', { name: '第 20 题' }));
    expect(within(group20El).getByRole('button', { name: /^\(1\)/ })).toBeInTheDocument();

    // 3. 点击第 20 题父组「合题」打开升级版智能合并弹窗
    fireEvent.click(within(group20El).getByTitle('将 20(1)–(3) 合并为第 20 题'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('智能合并题目（共 3 题）')).toBeInTheDocument();

    const manifest = dialog.querySelector('[data-slot="merge-question-manifest"]') as HTMLElement;
    expect(manifest.textContent).toContain('20(1)');
    expect(manifest.textContent).toContain('20(2)');
    expect(manifest.textContent).toContain('20(3)');
    expect(manifest.textContent).toContain('第 20 题');

    // 自动预填父题号 20 + 默认推荐选中「按原卷大题共享总分：6 分」
    const noInput = within(dialog).getByLabelText(/合并后题号/) as HTMLInputElement;
    const scoreInput = within(dialog).getByLabelText(/合并后满分/) as HTMLInputElement;
    expect(noInput.value).toBe('20');
    expect(scoreInput.value).toBe('6');

    const sharedRadio = within(dialog).getByRole('radio', { name: /按原卷大题共享总分：6 分/ });
    const sumRadio = within(dialog).getByRole('radio', { name: /按各小问累加：18 分/ });
    expect(sharedRadio).toHaveAttribute('aria-checked', 'true');
    expect(sumRadio).toHaveAttribute('aria-checked', 'false');
    expect(within(dialog).getByText('已剥离重复大题干')).toBeInTheDocument();

    // 可切换至 18 分累加再切回 6 分共享后确认提交
    fireEvent.click(sumRadio);
    expect(scoreInput.value).toBe('18');
    fireEvent.click(sharedRadio);
    expect(scoreInput.value).toBe('6');

    fireEvent.click(within(dialog).getByRole('button', { name: '确认合并' }));
    await waitFor(() => {
      expect(mockApi.mergePaperQuestions).toHaveBeenCalledWith('paper-outline-1', {
        questionIds: ['pq-5', 'pq-6', 'pq-7'],
        no: '20',
        maxScore: 6,
        dedupSharedStem: true,
      });
    });

    // 合并完成后总分即时从 60 分回落至 48 分，第 20 题变为独立单题
    expect(await screen.findByText('全卷总分 48 分')).toBeInTheDocument();
    expect(screen.getByText('共 5 大题 / 7 小问')).toBeInTheDocument();
  });

  it('PaperEditorPage：支持 Shift+点击连选 3 题浮出批量合题操作条一次合并，且不连续选择友好提示', async () => {
    const questions = buildSamplePaperQuestions();
    const paper: PaperDetail = {
      id: 'paper-outline-1',
      ownerId: 'u-outline-1',
      title: '多选批量合题测试卷',
      subject: '数学',
      sourceKind: 'library',
      promptTemplateId: null,
      sourceFiles: [{ key: 'k-docx', mime: DOCX_MIME, name: 'batch.docx', bytes: 2048 }],
      answerFiles: [],
      status: 'done',
      fullLatex: '',
      pageCount: 0,
      progressText: '',
      error: null,
      createdAt: '2026-04-02T00:00:00.000Z',
      updatedAt: '2026-04-02T00:00:00.000Z',
      questions,
    };
    mockApi.getPaper.mockResolvedValue(paper);
    mockApi.mergePaperQuestions.mockResolvedValue({
      ...questions[4],
      no: '20',
      maxScore: 6,
      stemLatex: mergeQuestionStemsSmart(questions.slice(4, 7)),
    });

    render(
      <AppProviders client={makeQueryClient()}>
        <MemoryRouter initialEntries={['/papers/paper-outline-1']}>
          <Routes>
            <Route path="/papers/:paperId" element={<PaperEditorPage />} />
          </Routes>
        </MemoryRouter>
      </AppProviders>,
    );

    expect(await screen.findByText('全卷总分 60 分')).toBeInTheDocument();
    const group20El = document.querySelector('[data-slot="outline-parent-group"][data-parent-no="20"]') as HTMLElement;
    const sub20_1 = within(group20El).getByRole('button', { name: /^\(1\)/ });
    const sub20_3 = within(group20El).getByRole('button', { name: /^\(3\)/ });

    // 先点击 20(1) 设为锚点，再按住 Shift 点击 20(3) 连选闭区间 20(1)..20(3)
    fireEvent.click(sub20_1);
    fireEvent.click(sub20_3, { shiftKey: true });

    const mergeBatchBtn = await screen.findByRole('button', { name: /已选 3 题 · 合并为 1 题/ });
    expect(mergeBatchBtn).toBeInTheDocument();

    // 若再多选不相邻的第 1 题，底部浮条友好提示“请选择相邻连续的题目合并”
    fireEvent.click(screen.getByRole('button', { name: /第 1 题/ }));
    expect(await screen.findByText(/请选择相邻连续的题目合并/)).toBeInTheDocument();

    // 取消第 1 题勾选后恢复连续 3 题，点击浮条按钮一键进入智能合并弹窗提交
    fireEvent.click(screen.getByRole('button', { name: /第 1 题/ }));
    fireEvent.click(await screen.findByRole('button', { name: /已选 3 题 · 合并为 1 题/ }));

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '确认合并' }));

    await waitFor(() => {
      expect(mockApi.mergePaperQuestions).toHaveBeenCalledWith('paper-outline-1', {
        questionIds: ['pq-5', 'pq-6', 'pq-7'],
        no: '20',
        maxScore: 6,
        dedupSharedStem: true,
      });
    });
  });

  it('PaperEditorPage 回归：支持两位小数满分（如 4.8）提交、多选 aria-pressed 与父组半选 indeterminate、方向键切换分值方案、删除当前锚点题后 Shift+Click 连选及未保存修改自动保存后合题', async () => {
    let currentPaper: PaperDetail = {
      id: 'paper-outline-1',
      ownerId: 'u-outline-1',
      title: '无障碍与边界回归卷',
      subject: '数学',
      sourceKind: 'library',
      promptTemplateId: null,
      sourceFiles: [{ key: 'k-docx', mime: DOCX_MIME, name: 'a11y.docx', bytes: 2048 }],
      answerFiles: [],
      status: 'done',
      fullLatex: '',
      pageCount: 0,
      progressText: '',
      error: null,
      createdAt: '2026-04-02T00:00:00.000Z',
      updatedAt: '2026-04-02T00:00:00.000Z',
      questions: buildSamplePaperQuestions(),
    };
    mockApi.getPaper.mockImplementation(async () => currentPaper);
    mockApi.deletePaperQuestion.mockImplementation(async (qid: string) => {
      currentPaper = {
        ...currentPaper,
        questions: currentPaper.questions
          .filter((q) => q.id !== qid)
          .map((q, idx) => ({ ...q, orderIndex: idx })),
      };
    });
    mockApi.updatePaperQuestion.mockImplementation(async (qid: string, patch: Partial<PaperQuestion>) => {
      let updated!: PaperQuestion;
      currentPaper = {
        ...currentPaper,
        questions: currentPaper.questions.map((q) => {
          if (q.id !== qid) return q;
          updated = { ...q, ...patch };
          return updated;
        }),
      };
      return updated;
    });
    mockApi.mergePaperQuestions.mockImplementation(async (_pid: string, body: { maxScore: number; no: string }) => {
      const merged: PaperQuestion = {
        ...currentPaper.questions[1],
        no: body.no,
        maxScore: body.maxScore,
      };
      return merged;
    });

    render(
      <AppProviders client={makeQueryClient()}>
        <MemoryRouter initialEntries={['/papers/paper-outline-1']}>
          <Routes>
            <Route path="/papers/:paperId" element={<PaperEditorPage />} />
          </Routes>
        </MemoryRouter>
      </AppProviders>,
    );

    expect(await screen.findByText('全卷总分 60 分')).toBeInTheDocument();

    // 1. 开启多选：验证单题/子问 aria-pressed 与父组复选框半选 indeterminate (aria-checked="mixed")
    const multiBtn = screen.getByRole('button', { name: '多选' });
    fireEvent.click(multiBtn);
    expect(multiBtn).toHaveAttribute('aria-pressed', 'true');

    const q1Btn = screen.getByRole('button', { name: /第 1 题/ });
    expect(q1Btn).toHaveAttribute('aria-pressed', 'true');

    const group20El = document.querySelector('[data-slot="outline-parent-group"][data-parent-no="20"]') as HTMLElement;
    const group20Checkbox = within(group20El).getByRole('checkbox', { name: '全选第 20 题所有小问' });
    expect(group20Checkbox).toHaveAttribute('aria-checked', 'false');

    const sub20_1 = within(group20El).getByRole('button', { name: /^\(1\)/ });
    fireEvent.click(sub20_1);
    expect(sub20_1).toHaveAttribute('aria-pressed', 'true');
    // 仅选中 20(1) 时，第 20 题父组复选框处于半选 indeterminate 状态
    expect(group20Checkbox).toHaveAttribute('aria-checked', 'mixed');

    // 退出多选模式
    fireEvent.click(multiBtn);
    expect(multiBtn).toHaveAttribute('aria-pressed', 'false');

    // 2. 点击第 1 题设为锚点并删除第 1 题后，直接 Shift+Click 第 18(2) 题仍能自动回退锚点正常连选
    fireEvent.click(screen.getByRole('button', { name: /第 1 题/ }));
    fireEvent.click(screen.getByRole('button', { name: '从本卷移除本题' }));
    const confirmDialog = await screen.findByRole('alertdialog');
    expect(within(confirmDialog).getByText(/题库原题和其他试卷保留/)).toBeInTheDocument();
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认移除' }));
    await waitFor(() => {
      expect(mockApi.deletePaperQuestion).toHaveBeenCalledWith('pq-1', '2026-04-02T00:00:00.000Z');
    });
    expect(await screen.findByText('全卷总分 57 分')).toBeInTheDocument();

    const group18El = document.querySelector('[data-slot="outline-parent-group"][data-parent-no="18"]') as HTMLElement;
    const sub18_2 = within(group18El).getByRole('button', { name: /^\(2\)/ });
    // 删除 pq-1 后当前激活题自动落到第 2 题（pq-2），Shift+Click 18(2) 连选 [2, 18(1), 18(2)] 共 3 题
    fireEvent.click(sub18_2, { shiftKey: true });
    expect(await screen.findByRole('button', { name: /已选 3 题 · 合并为 1 题/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));

    // 3. 当前编辑题有未保存修改时点击「合题」，先自动保存当前题再打开弹窗，并支持方向键切换分值与 4.8 小数分提交
    fireEvent.click(within(group18El).getByRole('button', { name: /^\(1\)/ }));
    const stemInput = screen.getByLabelText(/题干 LaTeX 源码/) as HTMLTextAreaElement;
    fireEvent.change(stemInput, {
      target: { value: '解不等式组公共条件：已知关于 $x$ 的不等式组。\n（1）解不等式①（已修订）；' },
    });

    fireEvent.click(within(group18El).getByTitle('将 18(1)–(2) 合并为第 18 题'));
    await waitFor(() => {
      expect(mockApi.updatePaperQuestion).toHaveBeenCalledWith(
        'pq-3',
        expect.objectContaining({
          stemLatex: '解不等式组公共条件：已知关于 $x$ 的不等式组。\n（1）解不等式①（已修订）；',
        }),
      );
    });

    const mergeDialog = await screen.findByRole('dialog');
    expect(within(mergeDialog).getByText(/已修订/)).toBeInTheDocument();

    // 方向键切换 radiogroup 分值方案
    const sharedRadio = within(mergeDialog).getByRole('radio', { name: /按原卷大题共享总分：6 分/ });
    const sumRadio = within(mergeDialog).getByRole('radio', { name: /按各小问累加：12 分/ });
    const scoreInput = within(mergeDialog).getByLabelText(/合并后满分/) as HTMLInputElement;
    fireEvent.keyDown(sharedRadio, { key: 'ArrowRight' });
    expect(scoreInput.value).toBe('12');
    expect(sumRadio).toHaveAttribute('aria-checked', 'true');

    // 输入两位/一位非 0.5 倍数小数分 4.8，点击确认合并畅通无阻
    fireEvent.change(scoreInput, { target: { value: '4.8' } });
    fireEvent.click(within(mergeDialog).getByRole('button', { name: '确认合并' }));

    await waitFor(() => {
      expect(mockApi.mergePaperQuestions).toHaveBeenCalledWith('paper-outline-1', {
        questionIds: ['pq-3', 'pq-4'],
        no: '18',
        maxScore: 4.8,
        dedupSharedStem: true,
      });
    });
  });

  it('freezes expectedUpdatedAt on removal, refuses missing updatedAt, and closes + rebuilds editor form on 412 stale conflict', async () => {
    const baseQuestions = buildSamplePaperQuestions();
    const q1Old: PaperQuestion = {
      ...baseQuestions[0],
      stemLatex: '并发前旧题干',
      updatedAt: '2026-04-02T00:00:00.000Z',
    };
    const q1Fresh: PaperQuestion = {
      ...baseQuestions[0],
      stemLatex: '并发修订后的最新题干',
      updatedAt: '2026-04-02T00:05:00.000Z',
    };
    let currentPaper: PaperDetail = {
      id: 'paper-stale-1',
      ownerId: sampleTeacher.id,
      title: '412 版本冻结测试卷',
      subject: '数学',
      status: 'done',
      sourceKind: 'library',
      promptTemplateId: null,
      sourceFiles: [{ key: 'a.docx', name: 'a.docx', mime: DOCX_MIME, bytes: 100 }],
      answerFiles: [],
      fullLatex: '',
      pageCount: 0,
      progressText: '',
      error: null,
      createdAt: '2026-04-02T00:00:00.000Z',
      updatedAt: '2026-04-02T00:00:00.000Z',
      questions: [{ ...q1Old, updatedAt: '' }, baseQuestions[1]],
    };

    let fetchCount = 0;
    mockApi.getPaper.mockImplementation(async () => {
      fetchCount += 1;
      return currentPaper;
    });
    mockApi.deletePaperQuestion.mockImplementation(async (qid: string, expectedUpdatedAt: string) => {
      const live = currentPaper.questions.find((q) => q.id === qid);
      if (!live || live.updatedAt !== expectedUpdatedAt) {
        throw new ApiError(412, '题目已发生变化，请刷新后重新确认删除');
      }
      currentPaper = {
        ...currentPaper,
        questions: currentPaper.questions.filter((q) => q.id !== qid),
      };
    });

    const queryClient = makeQueryClient();
    render(
      <AppProviders client={queryClient}>
        <MemoryRouter initialEntries={['/papers/paper-stale-1']}>
          <Routes>
            <Route path="/papers/:paperId" element={<PaperEditorPage />} />
          </Routes>
        </MemoryRouter>
      </AppProviders>,
    );

    const stemBox = (await screen.findByLabelText(/题干 LaTeX 源码/)) as HTMLTextAreaElement;
    expect(stemBox.value).toBe('并发前旧题干');

    // 1. Missing updatedAt: must NOT open confirm dialog, instead triggers refetch & toast
    currentPaper = { ...currentPaper, questions: [q1Old, baseQuestions[1]] };
    const fetchBeforeMissing = fetchCount;
    fireEvent.click(screen.getByRole('button', { name: '从本卷移除本题' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(mockApi.deletePaperQuestion).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(fetchCount).toBeGreaterThan(fetchBeforeMissing);
      expect(
        queryClient.getQueryData<PaperDetail>(['paper', 'paper-stale-1'])?.questions[0]?.updatedAt,
      ).toBe(q1Old.updatedAt);
    });

    // 2. Open dialog with q1Old.updatedAt frozen, then simulate concurrent update on server before confirming
    fireEvent.click(screen.getByRole('button', { name: '从本卷移除本题' }));
    const dialog1 = await screen.findByRole('alertdialog');
    currentPaper = { ...currentPaper, questions: [q1Fresh, baseQuestions[1]] };

    fireEvent.click(within(dialog1).getByRole('button', { name: '确认移除' }));

    // Must send frozen old version, receive 412, close dialog, refetch paper, and rebuild editor with fresh stem
    await waitFor(() => {
      expect(mockApi.deletePaperQuestion).toHaveBeenCalledWith('pq-1', '2026-04-02T00:00:00.000Z');
    });
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    });
    await waitFor(() => {
      const rebuiltStemBox = screen.getByLabelText(/题干 LaTeX 源码/) as HTMLTextAreaElement;
      expect(rebuiltStemBox.value).toBe('并发修订后的最新题干');
    });

    // 3. Re-opening after seeing latest stem uses fresh version and succeeds
    fireEvent.click(screen.getByRole('button', { name: '从本卷移除本题' }));
    const dialog2 = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog2).getByRole('button', { name: '确认移除' }));
    await waitFor(() => {
      expect(mockApi.deletePaperQuestion).toHaveBeenCalledWith('pq-1', '2026-04-02T00:05:00.000Z');
    });
  });
});
