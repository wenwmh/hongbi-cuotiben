import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, RouterProvider } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';
import type { PromptScope, PromptTemplateView } from '@/lib/api';
import { BatchesPage } from '@/features/batches/BatchesPage';
import { PapersPage } from '@/features/papers/PapersPage';
import { PaperEditorPage } from '@/features/papers/PaperEditorPage';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  updatePrefs: vi.fn(),
  listProviders: vi.fn(),
  listPromptTemplates: vi.fn(),
  createPromptTemplate: vi.fn(),
  updatePromptTemplate: vi.fn(),
  deletePromptTemplate: vi.fn(),
  clonePromptTemplate: vi.fn(),
  previewPromptTemplate: vi.fn(),
  listBatches: vi.fn(),
  createBatch: vi.fn(),
  updateBatch: vi.fn(),
  createSubmission: vi.fn(),
  runSubmission: vi.fn(),
  getBatch: vi.fn(),
  getBatchStats: vi.fn(),
  listClasses: vi.fn(),
  listPapers: vi.fn(),
  createPaper: vi.fn(),
  sortPages: vi.fn(),
  getPaper: vi.fn(),
  updatePaper: vi.fn(),
  runPaper: vi.fn(),
  getSubmission: vi.fn(),
  regradeResult: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
  submissionPageUrl: (id: string, page: number) => `/api/submissions/${id}/pages/${page}`,
  paperPageUrl: (id: string, page: number) => `/api/papers/${id}/pages/${page}`,
}));

const mockAssignmentsApi = vi.hoisted(() => ({
  listAssignments: vi.fn(),
  createAssignment: vi.fn(),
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

function renderAt(path: string, client?: QueryClient) {
  const qc =
    client ??
    new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  const router = createAppRouter([path]);
  return {
    client: qc,
    ...render(
      <AppProviders client={qc}>
        <RouterProvider router={router} />
      </AppProviders>,
    ),
  };
}

const BUILTIN_STRICT: PromptTemplateView = {
  id: 'builtin-grade-strict',
  ownerId: null,
  scope: 'grade',
  name: '中高考严格过程版',
  description: '严审过程完整性与分类讨论。',
  body: '按中高考正式阅卷口径逐行核查关键推导步骤。',
  builtin: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const BUILTIN_HOMEWORK: PromptTemplateView = {
  id: 'builtin-grade-homework',
  ownerId: null,
  scope: 'grade',
  name: '常规作业版',
  description: '日常作业快速定位关键错因。',
  body: '聚焦核心思路与关键错因，给出友好短评。',
  builtin: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const CUSTOM_GRADE: PromptTemplateView = {
  id: 'custom-grade-1',
  ownerId: 'u1',
  scope: 'grade',
  name: '初二几何严格版',
  description: '辅助线与定理依据必写。',
  body: '几何证明每步必须写明定理依据，跳步扣 1 分。',
  builtin: false,
  createdAt: '2026-04-02T00:00:00.000Z',
  updatedAt: '2026-04-02T00:00:00.000Z',
};

const BUILTIN_EXTRACT: PromptTemplateView = {
  id: 'builtin-extract-fidelity',
  ownerId: null,
  scope: 'extract_paper',
  name: '高保真试卷提取版',
  description: '100% 忠实原卷公式与矢量配图。',
  body: '逐字逐式转录题干并生成矢量 SVG/TikZ。',
  builtin: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const CUSTOM_EXTRACT: PromptTemplateView = {
  id: 'custom-extract-1',
  ownerId: 'u1',
  scope: 'extract_paper',
  name: '物理压轴题提取版',
  description: '特别保留受力分析图矢量标注。',
  body: '完整保留物理量符号与矢量受力图标注。',
  builtin: false,
  createdAt: '2026-04-02T00:00:00.000Z',
  updatedAt: '2026-04-02T00:00:00.000Z',
};

const ALL_TEMPLATES: PromptTemplateView[] = [
  BUILTIN_STRICT,
  BUILTIN_HOMEWORK,
  CUSTOM_GRADE,
  BUILTIN_EXTRACT,
  CUSTOM_EXTRACT,
];

const sampleTeacher = {
  id: 'u1',
  username: 'teacher_li',
  role: 'teacher' as const,
  disabled: false,
  prefs: {
    locale: 'zh-CN',
    embeddingMode: 'auto' as const,
    defaultHighRes: false,
  },
  createdAt: '2026-04-01T00:00:00Z',
};

const sampleBatchDetail = {
  id: 'b1',
  ownerId: 'u1',
  title: '期中数学直批任务',
  classId: null,
  paperId: null,
  providerId: null,
  promptTemplateId: 'custom-grade-1',
  highRes: true,
  referenceText: '',
  referenceFiles: [],
  instructions: '第 19 题过程不全最多给一半',
  published: false,
  showAnswers: false,
  aiSummary: null,
  createdAt: '2026-04-01T00:00:00Z',
  paper: null,
  submissions: [
    {
      id: 's1',
      batchId: 'b1',
      studentId: null,
      label: '张三',
      sourceFiles: [{ key: 'k1', mime: 'application/pdf' as const, name: 'zhangsan.pdf', bytes: 1024 }],
      pageCount: 2,
      status: 'done' as const,
      progressText: '',
      error: null,
      totalScore: 4,
      maxScore: 6,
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
      anchorY: 320,
      verdict: 'review' as const,
      score: 4,
      maxScore: 6,
      status: 'needs_review' as const,
      studentAnswerLatex: '$x = 2$',
      studentSteps: [],
      stepScores: [],
      stepScoresOverridden: false,
      errorTag: null,
      comment: '字迹略浅需确认',
      wrongExcerptLatex: null,
      teacherOverridden: false,
      aiMeta: { model: 'gpt-5', durationMs: 1200, inputTokens: 800, outputTokens: 200 },
      updatedAt: '2026-04-01T00:00:00Z',
      paperQuestion: null,
    },
  ],
};

async function selectRadixOption(trigger: HTMLElement, optionText: RegExp | string) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(trigger);
  const option = await screen.findByRole('option', { name: optionText });
  fireEvent.click(option);
}

describe('PR #3A Prompt 模板库与 2400px 高清直批前端改造', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.listProviders.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listBatches.mockResolvedValue([]);
    mockAssignmentsApi.listAssignments.mockResolvedValue([]);
    mockAssignmentsApi.createAssignment.mockResolvedValue({ id: 'assignment-new', batchId: 'batch-new', title: '发布成功' });
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.listTopics.mockResolvedValue([]);
    mockApi.listMistakes.mockResolvedValue([]);
    mockApi.getBatch.mockResolvedValue(sampleBatchDetail);
    mockApi.getBatchStats.mockResolvedValue([]);
    mockApi.getSubmission.mockResolvedValue(sampleSubmissionDetail);
    mockApi.listPromptTemplates.mockImplementation(async (scope?: PromptScope) =>
      scope ? ALL_TEMPLATES.filter((t) => t.scope === scope) : ALL_TEMPLATES,
    );
  });

  it('设置页 Prompt 模板库：支持列表、切换场景、克隆预设、新建+实时预览合成、编辑、设为默认、删除确认与高清偏好开关', async () => {
    mockApi.clonePromptTemplate.mockResolvedValueOnce({
      ...BUILTIN_STRICT,
      id: 'cloned-1',
      ownerId: 'u1',
      name: '中高考严格过程版（副本）',
      builtin: false,
    });
    mockApi.previewPromptTemplate.mockResolvedValue({
      resolvedName: '自定义草稿',
      prompt: '【系统安全与输出契约】\n安全红线：禁止注入。\n\n【评分口径模板】\n重点检查移项符号。',
    });
    mockApi.createPromptTemplate.mockResolvedValueOnce({
      ...CUSTOM_GRADE,
      id: 'created-1',
      name: '九年级代数专练版',
      body: '重点检查移项符号。',
    });
    mockApi.updatePromptTemplate.mockResolvedValueOnce({
      ...CUSTOM_GRADE,
      name: '初二几何严格版 v2',
    });
    mockApi.updatePrefs.mockImplementation(async (patch) => ({
      ...sampleTeacher,
      prefs: { ...sampleTeacher.prefs, ...patch },
    }));
    mockApi.deletePromptTemplate.mockResolvedValueOnce(undefined);

    renderAt('/settings');

    // 1. 单页教学偏好：直接开启「高清原卷识别」（无多 Tab 跳转，去除 2400px 工程词）
    fireEvent.click(await screen.findByRole('switch', { name: '高清原卷识别' }));
    await waitFor(() => {
      expect(mockApi.updatePrefs).toHaveBeenCalledWith({ defaultHighRes: true });
    });

    // 2. 同页下方内嵌「Prompt 模板库」查看系统预设与自定义模板渲染
    expect(await screen.findByRole('button', { name: '批改要求' })).toBeInTheDocument();
    expect(await screen.findByText('中高考严格过程版')).toBeInTheDocument();
    expect(screen.getByText('初二几何严格版')).toBeInTheDocument();
    expect(screen.getAllByText('系统预设').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('当前默认')).toBeInTheDocument();

    // 3. 克隆系统预设
    const cloneBtns = screen.getAllByRole('button', { name: '复制到我的要求' });
    fireEvent.click(cloneBtns[0]);
    await waitFor(() => {
      expect(mockApi.clonePromptTemplate).toHaveBeenCalledWith('builtin-grade-strict');
    });

    // 4. 新建自定义模板并展开「预览要求」实时调用 preview 接口
    fireEvent.click(screen.getByRole('button', { name: '新建要求' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/要求名称/), {
      target: { value: '九年级代数专练版' },
    });
    fireEvent.change(within(dialog).getByLabelText(/具体要求/), {
      target: { value: '重点检查移项符号。' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /预览要求/ }));
    await waitFor(() => {
      expect(mockApi.previewPromptTemplate).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'grade',
          body: '重点检查移项符号。',
        }),
      );
    });
    expect(await within(dialog).findByText('重点检查移项符号。', { selector: 'p' })).toBeInTheDocument();
    expect(within(dialog).queryByText(/系统安全|输出契约|提示词/)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: '保存要求' }));
    await waitFor(() => {
      expect(mockApi.createPromptTemplate).toHaveBeenCalledWith({
        scope: 'grade',
        name: '九年级代数专练版',
        description: '',
        body: '重点检查移项符号。',
      });
    });

    // 5. 编辑自定义模板
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const editDialog = await screen.findByRole('dialog');
    fireEvent.change(within(editDialog).getByLabelText(/要求名称/), {
      target: { value: '初二几何严格版 v2' },
    });
    fireEvent.click(within(editDialog).getByRole('button', { name: '保存要求' }));
    await waitFor(() => {
      expect(mockApi.updatePromptTemplate).toHaveBeenCalledWith(
        'custom-grade-1',
        expect.objectContaining({ name: '初二几何严格版 v2' }),
      );
    });

    // 6. 设为默认
    const setDefaultBtns = screen.getAllByRole('button', { name: '设为默认' });
    fireEvent.click(setDefaultBtns[0]);
    await waitFor(() => {
      expect(mockApi.updatePrefs).toHaveBeenCalledWith({ defaultGradePromptId: 'builtin-grade-homework' });
    });

    // 7. 删除自定义模板走 ConfirmDialog 二次确认
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    expect(mockApi.deletePromptTemplate).not.toHaveBeenCalled();
    const confirmAlert = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirmAlert).getByRole('button', { name: '确认删除' }));
    await waitFor(() => {
      expect(mockApi.deletePromptTemplate).toHaveBeenCalledWith('custom-grade-1');
    });

    // 8. 切换到「试卷提取」分段查看提取模板
    fireEvent.click(screen.getByRole('button', { name: '试卷提取' }));
    expect(await screen.findByText('高保真试卷提取版')).toBeInTheDocument();
    expect(screen.getByText('物理压轴题提取版')).toBeInTheDocument();
  });

  it('阅卷台新建批次：预选用户默认模板与高清设置，提交携带 promptTemplateId 与 highRes', async () => {
    mockApi.me.mockResolvedValue({
      ...sampleTeacher,
      prefs: {
        ...sampleTeacher.prefs,
        defaultGradePromptId: 'custom-grade-1',
        defaultHighRes: true,
      },
    });
    mockApi.createBatch.mockResolvedValueOnce({
      ...sampleBatchDetail,
      id: 'b-new',
      title: '九年级物理月考',
      promptTemplateId: 'builtin-grade-homework',
      highRes: false,
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter initialEntries={['/batches']}>
        <AppProviders client={client}>
          <Routes>
            <Route path="/batches" element={<BatchesPage />} />
            <Route path="/batches/:batchId" element={<div>batch-detail</div>} />
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { name: '阅卷案头' })).toBeInTheDocument();
    // 首屏彻底净化，不再外露口径、2400px 等工程胶囊与复选框阵
    expect(screen.queryByText('初二几何严格版')).toBeNull();
    expect(screen.queryByText('2400px 高清直批')).toBeNull();
    expect(screen.queryByRole('button', { name: '调整口径 / 高清' })).toBeNull();

    // 打开统一新建弹窗并展开高级批改策略，验证预选默认模板与高清勾选，切换后提交
    fireEvent.click(screen.getByRole('button', { name: '新建作业' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /本次批改 ·/ }));
    const highResCheckbox = within(dialog).getByRole('checkbox', { name: '高清原卷识别' });
    expect(highResCheckbox).toBeChecked();
    expect(within(dialog).getByRole('combobox', { name: '批改要求' })).toHaveTextContent(
      '初二几何严格版',
    );

    fireEvent.change(within(dialog).getByPlaceholderText(/八年级 3 班/), {
      target: { value: '九年级物理月考' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '查看教学偏好' }));
    const choices = await screen.findByRole('dialog', { name: '本次批改要求' });
    fireEvent.click(within(choices).getAllByRole('button', { name: '本次使用' })[0]);
    await waitFor(() => expect(choices).not.toBeInTheDocument());
    expect(within(dialog).getByPlaceholderText(/八年级 3 班/)).toHaveValue('九年级物理月考');
    expect(within(dialog).getByRole('combobox', { name: '批改要求' })).toHaveTextContent('中高考严格过程版');
    expect(mockApi.updatePrefs).not.toHaveBeenCalled();
    await selectRadixOption(
      within(dialog).getByRole('combobox', { name: '批改要求' }),
      /常规作业版/,
    );
    fireEvent.click(highResCheckbox); // 取消勾选 -> false

    fireEvent.click(within(dialog).getByRole('button', { name: '创建并进入阅卷' }));
    await waitFor(() => {
      expect(mockApi.createBatch).toHaveBeenCalledWith(
        expect.objectContaining({
          title: '九年级物理月考',
          promptTemplateId: 'builtin-grade-homework',
          highRes: false,
        }),
      );
    });
    const createdArg = mockApi.createBatch.mock.calls[0]?.[0] as Record<string, unknown>;
    expect('recheckMode' in createdArg).toBe(false);
    expect('solveBeforeGrade' in createdArg).toBe(false);
  });

  it('管理员切换他人班级再回教师传卷，显示和提交的默认要求都属于自己', async () => {
    mockApi.me.mockResolvedValue({
      ...sampleTeacher,
      role: 'admin',
      prefs: { ...sampleTeacher.prefs, defaultGradePromptId: CUSTOM_GRADE.id },
    });
    mockApi.listClasses.mockResolvedValue([{ id: 'class-other', name: '示例班', ownerId: 'other', code: '01' }]);
    mockApi.createBatch.mockRejectedValueOnce(new Error('模拟提交失败'));
    renderAt('/batches?create=assignment');
    const dialog = within(await screen.findByRole('dialog'));
    await dialog.findByRole('combobox', { name: /目标班级/ });
    fireEvent.click(await dialog.findByRole('button', { name: /本次批改 · 沿用任课教师的批改要求/ }));
    expect(await dialog.findByRole('button', { name: '查看教学偏好' })).toBeInTheDocument();
    fireEvent.click(dialog.getByRole('button', { name: '查看教学偏好' }));
    const choices = await screen.findByRole('dialog', { name: '本次批改要求' });
    expect(within(choices).queryByText(/初二几何严格版/)).toBeNull();
    fireEvent.click(within(choices).getByRole('button', { name: '返回填写' }));
    await waitFor(() => expect(choices).not.toBeInTheDocument());
    fireEvent.click(dialog.getByRole('button', { name: '教师传卷批改' }));
    expect(await dialog.findByRole('button', { name: /本次批改 · 初二几何严格版/ })).toBeInTheDocument();
    fireEvent.change(dialog.getByPlaceholderText(/八年级 3 班/), { target: { value: '周练' } });
    fireEvent.click(dialog.getByRole('button', { name: '创建并进入阅卷' }));
    await waitFor(() => expect(mockApi.createBatch).toHaveBeenCalledWith(
      expect.objectContaining({ title: '周练' }),
    ));
    expect('promptTemplateId' in (mockApi.createBatch.mock.calls[0][0] as Record<string, unknown>)).toBe(false);
  });

  it('代教师发布沿用任课教师要求时省略模板字段，失败后保留显式严格版并可重试', async () => {
    mockApi.me.mockResolvedValue({ ...sampleTeacher, id: 'admin-1', role: 'admin' });
    mockApi.listClasses.mockResolvedValue([
      { id: 'class-teacher-b', name: '教师乙班', ownerId: 'teacher-b', code: 'B01' },
    ]);
    mockAssignmentsApi.createAssignment
      .mockRejectedValueOnce(new Error('模拟暂时失败'))
      .mockRejectedValueOnce(new Error('严格模板提交暂时失败'))
      .mockResolvedValueOnce({ id: 'assignment-retry', batchId: 'batch-retry', title: '代发布作业' });

    const { client } = renderAt('/batches?create=assignment');
    const dialog = within(await screen.findByRole('dialog'));
    const classSelect = await dialog.findByRole('combobox', { name: '目标班级' });
    await waitFor(() => expect(classSelect).toHaveTextContent('教师乙班'));
    expect(dialog.getByRole('button', { name: /本次批改 · 沿用任课教师的批改要求/ })).toBeInTheDocument();
    fireEvent.click(dialog.getByRole('button', { name: /本次批改 ·/ }));
    expect(dialog.getByRole('combobox', { name: '批改要求' })).toHaveTextContent('沿用任课教师的批改要求');

    fireEvent.change(dialog.getByPlaceholderText(/八年级数学/), { target: { value: '代发布作业' } });
    fireEvent.click(dialog.getByRole('button', { name: '发布班级作业' }));
    await waitFor(() => expect(mockAssignmentsApi.createAssignment).toHaveBeenCalledTimes(1));
    const payload = mockAssignmentsApi.createAssignment.mock.calls[0][0];
    expect(payload).not.toHaveProperty('promptTemplateId');
    expect(payload).not.toHaveProperty('recheckMode');
    expect(payload).not.toHaveProperty('highRes');
    expect(payload).not.toHaveProperty('solveBeforeGrade');
    expect(await dialog.findByText('模拟暂时失败')).toBeInTheDocument();

    await selectRadixOption(dialog.getByRole('combobox', { name: '批改要求' }), /中高考严格过程版/);
    mockApi.listPromptTemplates.mockRejectedValueOnce(new Error('模板请求暂时失败'));
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['prompt-templates', 'grade'] });
    });
    expect(dialog.getByRole('combobox', { name: '批改要求' })).toHaveTextContent('中高考严格过程版');
    await waitFor(() => expect(mockApi.listPromptTemplates).toHaveBeenCalledTimes(2));
    fireEvent.click(dialog.getByRole('button', { name: '发布班级作业' }));
    await waitFor(() => expect(mockAssignmentsApi.createAssignment).toHaveBeenCalledTimes(2));
    expect(mockAssignmentsApi.createAssignment.mock.calls[1][0]).toMatchObject({
      classId: 'class-teacher-b',
      promptTemplateId: BUILTIN_STRICT.id,
    });
    expect(await dialog.findByText('严格模板提交暂时失败')).toBeInTheDocument();
    fireEvent.click(dialog.getByRole('button', { name: '发布班级作业' }));
    await waitFor(() => expect(mockAssignmentsApi.createAssignment).toHaveBeenCalledTimes(3));
    expect(mockAssignmentsApi.createAssignment.mock.calls[2][0]).toMatchObject({
      classId: 'class-teacher-b',
      promptTemplateId: BUILTIN_STRICT.id,
    });
  });

  it('取消代教师创建后新表单恢复沿用状态，切换教师归属清除旧选择且严格版不标记为默认', async () => {
    mockApi.me.mockResolvedValue({ ...sampleTeacher, id: 'admin-1', role: 'admin' });
    mockApi.listClasses.mockResolvedValue([
      { id: 'class-teacher-b', name: '教师乙班', ownerId: 'teacher-b', code: 'B01' },
      { id: 'class-teacher-c', name: '教师丙班', ownerId: 'teacher-c', code: 'C01' },
    ]);

    renderAt('/batches?create=assignment');
    let dialog = within(await screen.findByRole('dialog'));
    await dialog.findByRole('combobox', { name: '目标班级' });
    fireEvent.click(dialog.getByRole('button', { name: /本次批改 ·/ }));
    await selectRadixOption(dialog.getByRole('combobox', { name: '批改要求' }), /中高考严格过程版/);
    expect(dialog.getByRole('button', { name: /本次批改 · 中高考严格过程版/ })).toBeInTheDocument();

    fireEvent.click(dialog.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getAllByRole('button', { name: '新建作业' })[0]);
    dialog = within(await screen.findByRole('dialog'));
    fireEvent.click(dialog.getByRole('button', { name: '发布班级在线作业' }));
    await dialog.findByRole('combobox', { name: '目标班级' });
    fireEvent.click(dialog.getByRole('button', { name: /本次批改 ·/ }));
    expect(dialog.getByRole('button', { name: /本次批改 · 沿用任课教师的批改要求/ })).toBeInTheDocument();

    await selectRadixOption(dialog.getByRole('combobox', { name: '批改要求' }), /中高考严格过程版/);
    await selectRadixOption(dialog.getByRole('combobox', { name: '目标班级' }), /教师丙班/);
    await waitFor(() => expect(dialog.getByRole('button', { name: /本次批改 · 沿用任课教师的批改要求/ })).toBeInTheDocument());
    const promptSelect = dialog.getByRole('combobox', { name: '批改要求' });
    expect(promptSelect).toHaveTextContent('沿用任课教师的批改要求');
    fireEvent.pointerDown(promptSelect, { button: 0, ctrlKey: false });
    fireEvent.click(promptSelect);
    expect(await screen.findByRole('option', { name: '中高考严格过程版（系统预设）' })).toBeInTheDocument();
  });

  it('批次详情页：顶部展示模板与 2400px 高清徽标，支持「批改策略」弹窗调用 PATCH /batches/:id', async () => {
    mockApi.getBatch.mockResolvedValueOnce({ ...sampleBatchDetail, recheckMode: 'off' });
    mockApi.updateBatch.mockResolvedValueOnce({
      ...sampleBatchDetail,
      recheckMode: 'smart',
      promptTemplateId: 'builtin-grade-homework',
      highRes: false,
      instructions: '计算结果等价即给满分',
    });

    renderAt('/batches/b1');
    const strategyBtn = await screen.findByRole('button', { name: '批改策略' });
    // 页头不再外露口径与 2400px 工程胶囊，全部收纳进「批改策略」弹窗
    expect(screen.queryByText('口径：初二几何严格版')).toBeNull();
    expect(screen.queryByText('2400px 高清')).toBeNull();

    fireEvent.click(strategyBtn);
    const dialog = await screen.findByRole('dialog');
    await selectRadixOption(
      within(dialog).getByRole('combobox', { name: '批改口径模板' }),
      /常规作业版/,
    );
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '高清原卷识别' }));
    const recheck = within(dialog).getByRole('checkbox', { name: '自动独立复核' });
    expect(recheck).not.toBeChecked();
    fireEvent.click(recheck);
    fireEvent.change(within(dialog).getByLabelText(/批次附加阅卷口径/), {
      target: { value: '计算结果等价即给满分' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存批改策略' }));

    await waitFor(() => {
      expect(mockApi.updateBatch).toHaveBeenCalledWith('b1', {
        assessmentSource: 'exam',
        assessmentDate: '2026-04-01',
        recheckMode: 'smart',
        promptTemplateId: 'builtin-grade-homework',
        highRes: false,
        instructions: '计算结果等价即给满分',
      });
    });
  });

  it('双栏批改台：主按钮「AI 重批此题」一键直点单参调用 regradeResult(id)；下拉菜单「带补充口径 / 换模板重批…」走弹窗提交覆盖参数与显式系统默认 null', async () => {
    mockApi.regradeResult.mockResolvedValue({
      ...sampleSubmissionDetail.results[0],
      status: 'regrading',
    });

    renderAt('/batches/b1/submissions/s1');
    expect(await screen.findByText('第 14 题')).toBeInTheDocument();

    // 1. 单击主按钮「AI 重批此题」立即单参调用 regradeResult('r1')，不弹确认框
    fireEvent.click(screen.getByRole('button', { name: /AI 重批此题/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => {
      expect(mockApi.regradeResult).toHaveBeenCalledTimes(1);
      expect(mockApi.regradeResult).toHaveBeenLastCalledWith('r1');
    });

    // 2. 点击旁附 DropdownMenu -> 「带补充口径 / 换模板重批…」打开弹窗提交覆盖参数
    const moreBtn = screen.getByRole('button', { name: '第 14 题更多重批选项' });
    await waitFor(() => expect(moreBtn).not.toBeDisabled());
    fireEvent.keyDown(moreBtn, { key: 'Enter' });
    const customMenuItem = await screen.findByRole('menuitem', { name: /带补充口径 \/ 换模板重批/ });
    fireEvent.click(customMenuItem);

    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/本次单题临时补充口径/), {
      target: { value: '本题重点核查第二步移项符号' },
    });
    await selectRadixOption(
      within(dialog).getByRole('combobox', { name: '单题重批口径模板' }),
      /常规作业版/,
    );
    fireEvent.click(within(dialog).getByRole('button', { name: '确认重批此题' }));

    await waitFor(() => {
      expect(mockApi.regradeResult).toHaveBeenCalledTimes(2);
      expect(mockApi.regradeResult).toHaveBeenLastCalledWith('r1', {
        instructions: '本题重点核查第二步移项符号',
        promptTemplateId: 'builtin-grade-homework',
      });
    });

    // 3. 再次通过下拉菜单打开弹窗，选择「恢复系统默认」显式传 promptTemplateId: null
    await waitFor(() => expect(moreBtn).not.toBeDisabled());
    fireEvent.keyDown(moreBtn, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /带补充口径 \/ 换模板重批/ }));
    const dialog2 = await screen.findByRole('dialog');
    await selectRadixOption(
      within(dialog2).getByRole('combobox', { name: '单题重批口径模板' }),
      /恢复系统默认/,
    );
    fireEvent.click(within(dialog2).getByRole('button', { name: '确认重批此题' }));
    await waitFor(() => {
      expect(mockApi.regradeResult).toHaveBeenCalledTimes(3);
      expect(mockApi.regradeResult).toHaveBeenLastCalledWith('r1', {
        promptTemplateId: null,
      });
    });
  });

  it('试卷库新建与校对台：新建试卷携带提取模板，校对台支持切换提取模板调用 PATCH /papers/:id', async () => {
    mockApi.me.mockResolvedValue({
      ...sampleTeacher,
      prefs: {
        ...sampleTeacher.prefs,
        defaultExtractPromptId: 'custom-extract-1',
      },
    });
    mockApi.createPaper.mockResolvedValueOnce({
      id: 'p-new',
      ownerId: 'u1',
      title: '高一物理期末卷',
      subject: '物理',
      promptTemplateId: 'custom-extract-1',
      sourceFiles: [{ key: 'k', mime: 'image/png', name: 'p1.png', bytes: 16 }],
      answerFiles: [],
      status: 'queued',
      fullLatex: '',
      pageCount: 0,
      progressText: '',
      error: null,
      createdAt: '2026-04-02T00:00:00Z',
      updatedAt: '2026-04-02T00:00:00Z',
    });
    mockApi.getPaper.mockResolvedValue({
      id: 'p-new',
      ownerId: 'u1',
      title: '高一物理期末卷',
      subject: '物理',
      promptTemplateId: 'custom-extract-1',
      sourceFiles: [{ key: 'k', mime: 'image/png', name: 'p1.png', bytes: 16 }],
      answerFiles: [],
      status: 'done',
      fullLatex: '',
      pageCount: 1,
      progressText: '',
      error: null,
      createdAt: '2026-04-02T00:00:00Z',
      updatedAt: '2026-04-02T00:00:00Z',
      questions: [],
    });
    mockApi.updatePaper.mockResolvedValueOnce({
      id: 'p-new',
      ownerId: 'u1',
      title: '高一物理期末卷',
      subject: '物理',
      promptTemplateId: 'builtin-extract-fidelity',
      sourceFiles: [{ key: 'k', mime: 'image/png', name: 'p1.png', bytes: 16 }],
      answerFiles: [],
      status: 'done',
      fullLatex: '',
      pageCount: 1,
      progressText: '',
      error: null,
      createdAt: '2026-04-02T00:00:00Z',
      updatedAt: '2026-04-02T00:00:00Z',
    });

    const client1 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const papersView = render(
      <MemoryRouter initialEntries={['/papers?tab=papers']}>
        <AppProviders client={client1}>
          <Routes>
            <Route path="/papers" element={<PapersPage />} />
            <Route path="/papers/:paperId" element={<div>paper-editor</div>} />
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: '提取新试卷' }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => {
      expect(within(dialog).getByRole('combobox', { name: '试卷提取要求' })).toHaveTextContent(
        /物理压轴题提取版/,
      );
    });
    fireEvent.change(within(dialog).getByPlaceholderText(/2026 春八年级下/), {
      target: { value: '高一物理期末卷' },
    });
    const fileInput = dialog.querySelector('input[type="file"]') as HTMLInputElement;
    const png = new File([new Uint8Array([137, 80, 78, 71])], 'p1.png', { type: 'image/png' });
    fireEvent.change(fileInput, { target: { files: [png] } });

    fireEvent.click(within(dialog).getByRole('button', { name: '上传并开始提取' }));
    await waitFor(() => {
      expect(mockApi.createPaper).toHaveBeenCalledWith(
        expect.objectContaining({
          title: '高一物理期末卷',
        }),
        expect.objectContaining({
          signal: expect.any(AbortSignal),
          onProgress: expect.any(Function),
        }),
      );
    });
    expect('promptTemplateId' in (mockApi.createPaper.mock.calls[0][0] as Record<string, unknown>)).toBe(false);
    papersView.unmount();

    // 试卷校对台切换提取模板
    const client2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter initialEntries={['/papers/p-new']}>
        <AppProviders client={client2}>
          <Routes>
            <Route path="/papers/:paperId" element={<PaperEditorPage />} />
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );
    expect(await screen.findByText('高一物理期末卷')).toBeInTheDocument();
    await selectRadixOption(
      screen.getByRole('combobox', { name: '试卷提取口径模板' }),
      /高保真试卷提取版/,
    );
    await waitFor(() => {
      expect(mockApi.updatePaper).toHaveBeenCalledWith('p-new', {
        promptTemplateId: 'builtin-extract-fidelity',
      });
    });
  });

  it('试卷上传 pending 期间拒绝重复 submit 与追加粘贴页面', async () => {
    let rejectCreate!: (reason?: unknown) => void;
    mockApi.createPaper.mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejectCreate = reject;
        }),
    );
    render(
      <MemoryRouter initialEntries={['/papers?tab=papers']}>
        <AppProviders client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <Routes>
            <Route path="/papers" element={<PapersPage />} />
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: '提取新试卷' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByPlaceholderText(/2026 春八年级下/), {
      target: { value: ' pending 防重复卷' },
    });
    const fileInput = dialog.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, {
      target: {
        files: [new File([new Uint8Array([137, 80, 78, 71])], 'page-1.png', { type: 'image/png' })],
      },
    });
    const form = dialog.querySelector('form#create-paper-form')!;
    // 不等待按钮重绘：同一帧连续两次 submit 必须被同步锁拦截。
    fireEvent.submit(form);
    fireEvent.submit(form);
    const beforePasteHtml = dialog.innerHTML;
    const pasteFile = new File([new Uint8Array([137, 80, 78, 71])], 'page-2.png', { type: 'image/png' });
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: { items: [{ kind: 'file', getAsFile: () => pasteFile }] },
    });
    window.dispatchEvent(pasteEvent);
    expect(dialog.innerHTML).toBe(beforePasteHtml);
    await waitFor(() => expect(mockApi.createPaper).toHaveBeenCalledTimes(1));
    expect(within(dialog).getByRole('button', { name: '上传并开始提取' })).toBeDisabled();
    // 必须等 React 提交后核对文件列表：同步 HTML 比较无法捕获随后发生的粘贴更新。
    expect(within(dialog).getByText('page-1.png')).toBeInTheDocument();
    expect(within(dialog).queryByText('page-2.png')).toBeNull();
    expect(within(dialog).queryByText(/已从剪贴板追加/)).toBeNull();

    rejectCreate(new Error('测试中止'));
    expect(await within(dialog).findByText('测试中止')).toBeInTheDocument();
  });

  it('试卷卡片子操作不触发 stretched Link，且不重复提供同路径校对按钮', async () => {
    const paper = {
      id: 'p-card',
      ownerId: 'u1',
      title: '八年级数学卡片卷',
      subject: '数学',
      sourceFiles: [{ key: 'k', mime: 'application/pdf' as const, name: 'paper.pdf', bytes: 128 }],
      answerFiles: [],
      status: 'done' as const,
      fullLatex: '',
      pageCount: 1,
      progressText: '',
      error: null,
      createdAt: '2026-04-02T00:00:00Z',
      updatedAt: '2026-04-02T00:00:00Z',
    };
    mockApi.listPapers.mockResolvedValue([paper]);
    render(
      <MemoryRouter initialEntries={['/papers?tab=papers']}>
        <AppProviders client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <Routes>
            <Route path="/papers" element={<PapersPage />} />
            <Route path="/papers/:paperId" element={<div>paper-editor</div>} />
            <Route path="/batches" element={<div>batches-page</div>} />
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );
    const titleLink = await screen.findByRole('link', { name: paper.title });
    expect(titleLink).toHaveClass('focus-visible:outline-none');
    expect(screen.queryByRole('button', { name: '校对' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: `删除试卷 ${paper.title}` }));
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    expect(screen.queryByText('paper-editor')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: /去阅卷/ }));
    expect(await screen.findByText('batches-page')).toBeInTheDocument();
    expect(screen.queryByText('paper-editor')).toBeNull();
  });

  it('回归 1：删除自定义模板同时失效 [' + "'batch'" + '] 与 [' + "'paper'" + '] 单条详情缓存', async () => {
    mockApi.deletePromptTemplate.mockResolvedValueOnce(undefined);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    renderAt('/settings?section=prompts', qc);
    expect(await screen.findByText('初二几何严格版')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    const confirmAlert = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirmAlert).getByRole('button', { name: '确认删除' }));

    await waitFor(() => {
      expect(mockApi.deletePromptTemplate).toHaveBeenCalledWith('custom-grade-1');
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['batch'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['paper'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['batches'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['papers'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['me'] });
  });

  it('回归 2：管理员查看他人批次时不出现管理员私有模板选项', async () => {
    const adminPrivateGrade: PromptTemplateView = {
      id: 'admin-private-grade',
      ownerId: 'admin-1',
      scope: 'grade',
      name: '管理员私密模板',
      description: '仅管理员本人可用',
      body: '管理员私有批改口径。',
      builtin: false,
      createdAt: '2026-04-02T00:00:00.000Z',
      updatedAt: '2026-04-02T00:00:00.000Z',
    };
    mockApi.me.mockResolvedValue({
      ...sampleTeacher,
      id: 'admin-1',
      username: 'admin',
      role: 'admin' as const,
      prefs: { ...sampleTeacher.prefs, defaultGradePromptId: 'admin-private-grade' },
    });
    mockApi.listPromptTemplates.mockResolvedValue([BUILTIN_STRICT, BUILTIN_HOMEWORK, adminPrivateGrade]);
    mockApi.getBatch.mockResolvedValue({
      ...sampleBatchDetail,
      ownerId: 'teacher-other',
      promptTemplateId: 'teacher-other-custom',
    });

    renderAt('/batches/b1');
    expect(await screen.findByText('期中数学直批任务')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '批改策略' }));
    const dialog = await screen.findByRole('dialog');
    const trigger = within(dialog).getByRole('combobox', { name: '批改口径模板' });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);

    expect(await screen.findByRole('option', { name: /中高考严格过程版/ })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /常规作业版/ })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: '当前自定义模板' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /管理员私密模板/ })).toBeNull();
  });

  const photo = (name: string) => new File([name], name + '.png', { type: 'image/png' });
  const reordered = { order: [1, 0], pages: [], note: '' };
  function delayedSort(order = reordered.order) {
    let finish!: (value: typeof reordered) => void;
    const pending = new Promise<typeof reordered>((resolve) => { finish = resolve; });
    mockApi.sortPages.mockReturnValueOnce(pending);
    return () => act(async () => { finish({ ...reordered, order }); });
  }

  async function openQuickSort(files = [photo('back'), photo('front')]) {
    mockApi.createBatch.mockResolvedValueOnce({ id: 'quick' });
    mockApi.createSubmission.mockResolvedValueOnce({ id: 'submission' });
    const { container } = renderQuickGrade();
    fireEvent.change(container.querySelector('input[type=file]')!, { target: { files } });
    return (await screen.findByRole('dialog')).querySelector('form')!;
  }

  it('页序提交：原卷立即双击，等排序完成再提交一次，答案保持独立', async () => {
    const finish = delayedSort();
    mockApi.createPaper.mockRejectedValueOnce(new Error('保留表单'));
    renderAt('/papers?tab=papers');
    fireEvent.click(await screen.findByRole('button', { name: '提取新试卷' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByPlaceholderText(/2026 春八年级下/), { target: { value: '测试卷' } });
    const [source, answer] = dialog.querySelectorAll('input[type=file]');
    fireEvent.change(answer, { target: { files: [photo('answer')] } });
    fireEvent.change(source, { target: { files: [photo('back'), photo('front')] } });
    fireEvent.submit(dialog.querySelector('form')!);
    fireEvent.submit(dialog.querySelector('form')!);
    await waitFor(() => expect(mockApi.sortPages).toHaveBeenCalledTimes(1));
    expect(mockApi.createPaper).not.toHaveBeenCalled();
    await finish();
    await waitFor(() => expect(mockApi.createPaper).toHaveBeenCalledTimes(1));
    const { sourceFiles, answerFiles } = mockApi.createPaper.mock.calls[0][0];
    expect(sourceFiles.map((f: File) => f.name)).toEqual(['front.png', 'back.png']);
    expect(answerFiles.map((f: File) => f.name)).toEqual(['answer.png']);
  });

  it('页序提交：直批等待时删页、追加，旧响应不能提前提交或复活删页', async () => {
    const old = delayedSort();
    const current = delayedSort([2, 0, 1]);
    const form = await openQuickSort([photo('back'), photo('removed'), photo('front')]);
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(mockApi.sortPages).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByLabelText('移除第 2 页'));
    fireEvent.drop(screen.getByLabelText('选择整套试卷文件'), { dataTransfer: { files: [photo('append')] } });
    await waitFor(() => expect(mockApi.sortPages).toHaveBeenCalledTimes(2));
    await old();
    expect(mockApi.createBatch).not.toHaveBeenCalled();
    await current();
    expect(await screen.findByText('grade-page')).toBeInTheDocument();
    expect(mockApi.createBatch).toHaveBeenCalledTimes(1);
    expect(mockApi.createSubmission).toHaveBeenCalledTimes(1);
    expect(mockApi.createSubmission.mock.calls[0][1].files.map((f: File) => f.name))
      .toEqual(['append.png', 'back.png', 'front.png']);
  });

  it('页序提交：手调优先于显式 AI，追加后不重排，迟到结果无效', async () => {
    const finish = delayedSort([2, 1, 0]);
    const form = await openQuickSort([photo('1'), photo('2'), photo('3')]);
    fireEvent.click(screen.getByRole('button', { name: /AI 智能排页序/ }));
    await waitFor(() => expect(mockApi.sortPages).toHaveBeenCalledTimes(1));
    const move = screen.getAllByLabelText('往后移一页')[0];
    expect(move).toBeEnabled();
    fireEvent.click(move);
    fireEvent.drop(screen.getByLabelText('选择整套试卷文件'), { dataTransfer: { files: [photo('4')] } });
    await finish();
    fireEvent.submit(form);
    expect(await screen.findByText('grade-page')).toBeInTheDocument();
    expect(mockApi.createSubmission.mock.calls[0][1].files.map((f: File) => f.name))
      .toEqual(['2.png', '1.png', '3.png', '4.png']);
  });

  it('页序提交：失败不抢交，重试成功只延续一次提交', async () => {
    mockApi.sortPages.mockRejectedValueOnce(new Error('网络中断')).mockResolvedValueOnce(reordered);
    const form = await openQuickSort();
    fireEvent.submit(form);
    const retry = await screen.findByRole('button', { name: /重试排页/ });
    expect(mockApi.createBatch).not.toHaveBeenCalled();
    fireEvent.click(retry);
    expect(await screen.findByText('grade-page')).toBeInTheDocument();
    expect(mockApi.sortPages).toHaveBeenCalledTimes(2);
    expect(mockApi.createSubmission).toHaveBeenCalledTimes(1);
    expect(mockApi.createSubmission.mock.calls[0][1].files[0].name).toBe('front.png');
  });

  it('页序提交：等待中手动调整立即采用手动页序，迟到响应不重提', async () => {
    const finish = delayedSort([2, 1, 0]);
    const form = await openQuickSort([photo('middle'), photo('front'), photo('back')]);
    fireEvent.submit(form);
    await waitFor(() => expect(mockApi.sortPages).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getAllByLabelText('往前移一页')[1]);
    expect(await screen.findByText('grade-page')).toBeInTheDocument();
    await finish();
    expect(mockApi.createSubmission).toHaveBeenCalledTimes(1);
    expect(mockApi.createSubmission.mock.calls[0][1].files.map((f: File) => f.name))
      .toEqual(['front.png', 'middle.png', 'back.png']);
  });

  it('页序提交：等待时关闭即可撤回提交意图，再开不受旧响应影响', async () => {
    const finish = delayedSort();
    const form = await openQuickSort();
    fireEvent.submit(form);
    await waitFor(() => expect(mockApi.sortPages).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.change(screen.getByLabelText('选择整套试卷文件'), { target: { files: [photo('next')] } });
    await finish();
    expect(mockApi.createBatch).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /立即整卷批改/ })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: /立即整卷批改/ }));
    expect(await screen.findByText('grade-page')).toBeInTheDocument();
    expect(mockApi.createSubmission.mock.calls[0][1].files[0].name).toBe('next.png');
  });

  function renderQuickGrade() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <MemoryRouter initialEntries={['/batches']}>
        <AppProviders client={client}>
          <Routes>
            <Route path="/batches" element={<BatchesPage />} />
            <Route path="/batches/:batchId/submissions/:submissionId" element={<div>grade-page</div>} />
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );
  }

  it('回归 4：快速直批失败重试修改策略后会先调 updateBatch 再上传，关闭后清空 quickInstructions 且说明文案随高清开关切换', async () => {
    mockApi.listProviders.mockResolvedValue([
      { id: 'new-model', ownerId: 'u1', name: '备用模型', model: 'alternate' },
    ]);
    mockApi.createBatch.mockResolvedValueOnce({
      ...sampleBatchDetail,
      id: 'b-quick-retry',
      promptTemplateId: 'builtin-grade-strict',
      highRes: false,
      instructions: '初次口径',
    });
    mockApi.createSubmission
      .mockRejectedValueOnce(new Error('上传临时失败'))
      .mockResolvedValueOnce({
        ...sampleBatchDetail.submissions[0],
        id: 's-quick-retry',
        batchId: 'b-quick-retry',
      });
    mockApi.getBatch.mockResolvedValueOnce({
      ...sampleBatchDetail,
      id: 'b-quick-retry',
      promptTemplateId: 'builtin-grade-strict',
      highRes: false,
      instructions: '初次口径',
      submissions: [],
    });
    mockApi.updateBatch.mockResolvedValueOnce({
      ...sampleBatchDetail,
      id: 'b-quick-retry',
      promptTemplateId: 'builtin-grade-homework',
      highRes: true,
      instructions: '修改后的口径',
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <MemoryRouter initialEntries={['/batches']}>
        <AppProviders client={client}>
          <Routes>
            <Route path="/batches" element={<BatchesPage />} />
            <Route path="/batches/:batchId/submissions/:submissionId" element={<div>grade-page</div>} />
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );
    expect(await screen.findByLabelText('选择整套试卷文件')).toBeInTheDocument();

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const f1 = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'exam.jpg', { type: 'image/jpeg' });
    fireEvent.change(fileInput, { target: { files: [f1] } });

    const dialog = await screen.findByRole('dialog');

    const instructionsInput = within(dialog).getByPlaceholderText(/请重点检查几何证明过程/) as HTMLInputElement;
    fireEvent.change(instructionsInput, { target: { value: '初次口径' } });

    // 取消后重新打开：quickInstructions 必须清空
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    fireEvent.change(fileInput, { target: { files: [f1] } });
    const dialogReopened = await screen.findByRole('dialog');
    const instructionsInput2 = within(dialogReopened).getByPlaceholderText(
      /请重点检查几何证明过程/,
    ) as HTMLInputElement;
    expect(instructionsInput2.value).toBe('');

    // 第 1 次提交：建批成功但上传答卷失败
    const titleInput = within(dialogReopened).getByPlaceholderText('例如：八年级数学期中卷');
    fireEvent.change(titleInput, { target: { value: sampleBatchDetail.title } });
    fireEvent.change(instructionsInput2, { target: { value: '初次口径' } });
    fireEvent.click(within(dialogReopened).getByRole('button', { name: /立即整卷批改/ }));
    await waitFor(() => expect(mockApi.createBatch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockApi.createSubmission).toHaveBeenCalledTimes(1));
    expect(await within(dialogReopened).findByRole('alert')).toHaveTextContent('上传临时失败');

    // 修改策略（展开折叠区、换模板、勾选高清、改补充口径、改卷名与模型）
    fireEvent.click(within(dialogReopened).getByRole('button', { name: /本次批改 ·/ }));
    await selectRadixOption(
      within(dialogReopened).getByRole('combobox', { name: '弹窗批改要求' }),
      /常规作业版/,
    );
    fireEvent.click(within(dialogReopened).getByRole('checkbox', { name: '高清原卷识别' }));
    fireEvent.change(instructionsInput2, { target: { value: '修改后的口径' } });
    fireEvent.change(titleInput, { target: { value: '更正卷名' } });
    await selectRadixOption(within(dialogReopened).getByRole('combobox', { name: '批改模型' }), /备用模型/);

    // 第 2 次提交（重试）：先 updateBatch 再 createSubmission，不重复 createBatch
    fireEvent.click(within(dialogReopened).getByRole('button', { name: /立即整卷批改/ }));
    await waitFor(() => expect(mockApi.updateBatch).toHaveBeenCalledTimes(1));
    expect(mockApi.updateBatch).toHaveBeenCalledWith('b-quick-retry', {
      title: '更正卷名',
      providerId: 'new-model',
      promptTemplateId: 'builtin-grade-homework',
      highRes: true,
      instructions: '修改后的口径',
    });
    await waitFor(() => expect(mockApi.createSubmission).toHaveBeenCalledTimes(2));
    expect(mockApi.createSubmission).toHaveBeenLastCalledWith(
      'b-quick-retry',
      expect.objectContaining({
        label: '更正卷名',
      }),
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        onProgress: expect.any(Function),
      }),
    );
    expect(mockApi.createBatch).toHaveBeenCalledTimes(1);
    expect(mockApi.updateBatch.mock.invocationCallOrder[0]).toBeLessThan(
      mockApi.createSubmission.mock.invocationCallOrder[1],
    );
  });

  it('整卷入队失败后删页重试，使用调整后的文件重跑原答卷', async () => {
    const original = {
      ...sampleBatchDetail.submissions[0],
      label: sampleBatchDetail.title,
      status: 'failed',
      pageCount: 0,
    };
    const batch = {
      ...sampleBatchDetail,
      promptTemplateId: 'builtin-grade-strict',
      highRes: false,
      instructions: '',
      submissions: [original],
    };
    mockApi.createBatch.mockResolvedValueOnce(batch);
    const other = { ...original, id: 'another-submission', requestId: crypto.randomUUID() };
    mockApi.getBatch.mockImplementation(async () => ({
      ...batch,
      submissions: [
        other,
        {
          ...original,
          requestId: mockApi.createSubmission.mock.calls[0][1].requestId,
          sourceRevision: mockApi.runSubmission.mock.calls[0]?.[1]?.sourceRevision ?? null,
          status: mockApi.runSubmission.mock.calls.length ? 'grading' : 'failed',
        },
      ],
    }));
    mockApi.createSubmission.mockRejectedValueOnce(new Error('队列不可用，请重试'));
    mockApi.runSubmission.mockRejectedValueOnce(new Error('换页已保存但响应丢失'));

    const { container } = renderQuickGrade();
    mockApi.sortPages.mockResolvedValueOnce({ order: [0, 1], pages: [], note: '' });
    const first = new File(['first'], 'first.png', { type: 'image/png' });
    const second = new File(['second'], 'second.png', { type: 'image/png' });
    fireEvent.change(container.querySelector('input[type=file]')!, { target: { files: [first, second] } });
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.change(dialog.getByPlaceholderText('例如：八年级数学期中卷'), {
      target: { value: sampleBatchDetail.title },
    });
    const submit = dialog.getByRole('button', { name: /立即整卷批改/ });
    fireEvent.click(submit);
    expect(await dialog.findByRole('alert')).toHaveTextContent('队列不可用，请重试');
    fireEvent.click(dialog.getAllByRole('button', { name: /移除/ })[1]);
    fireEvent.click(submit);
    expect(await dialog.findByRole('alert')).toHaveTextContent('换页已保存但响应丢失');
    fireEvent.click(submit);
    expect(await screen.findByText('grade-page')).toBeInTheDocument();
    expect(mockApi.runSubmission).toHaveBeenCalledTimes(1);
    expect(mockApi.createSubmission).toHaveBeenCalledTimes(1);
    expect(mockApi.runSubmission).toHaveBeenCalledWith(
      original.id,
      {
        sourceRevision: expect.any(String),
        files: [
          expect.objectContaining({
            name: 'first.png',
            mime: 'image/png',
            bytes: 5,
            file: expect.any(File),
          }),
        ],
      },
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        onProgress: expect.any(Function),
      }),
    );
  });

  it('整卷粘贴仅追加通过校验的文件并报告实际数量', async () => {
    renderQuickGrade();
    const empty = new File([], 'empty.png', { type: 'image/png' });
    const valid = new File(['image'], 'valid.png', { type: 'image/png' });
    const paste = (...files: File[]) =>
      fireEvent.paste(window, {
        clipboardData: { items: files.map((file) => ({ kind: 'file', getAsFile: () => file })) },
      });
    paste(empty);
    expect(await screen.findByText(/文件「empty.png」为空/)).toBeInTheDocument();
    expect(screen.queryByText(/已从剪贴板读取/)).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();

    paste(valid);
    const dialog = within(await screen.findByRole('dialog'));
    paste(empty, new File(['second'], 'second.png', { type: 'image/png' }));
    expect(await screen.findByText('已从剪贴板追加 1 页截图')).toBeInTheDocument();
    expect(dialog.getByRole('heading', { name: /共 2 个文件/ })).toBeInTheDocument();
  });

  it('编辑旧副本时隐藏工具名，预览和保存提交同一份完整正文', async () => {
    const original = '模糊时调用 crop_and_zoom 放大核实。';
    const body = original + '先看学生作答。';
    mockApi.listPromptTemplates.mockResolvedValueOnce([{ ...CUSTOM_GRADE, body: original }]);
    mockApi.previewPromptTemplate.mockResolvedValueOnce({
      resolvedName: CUSTOM_GRADE.name,
      prompt: `系统契约\n\n【评分口径模板】\n${body}`,
    });
    mockApi.updatePromptTemplate.mockResolvedValueOnce({ ...CUSTOM_GRADE, body });
    renderAt('/settings');
    fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
    const dialog = within(await screen.findByRole('dialog'));
    const input = dialog.getByLabelText(/具体要求/);
    expect(input).toHaveValue('模糊时放大核实。');
    const visible = '模糊时放大核实。先看学生作答。';
    fireEvent.change(input, { target: { value: visible + '  ' } });
    fireEvent.click(dialog.getByRole('button', { name: /预览要求/ }));
    expect(await dialog.findByText(visible, { selector: 'p' })).toBeInTheDocument();
    expect(mockApi.previewPromptTemplate).toHaveBeenCalledWith({
      scope: 'grade',
      templateId: CUSTOM_GRADE.id,
      body,
    });
    fireEvent.click(dialog.getByRole('button', { name: '保存要求' }));
    await waitFor(() =>
      expect(mockApi.updatePromptTemplate).toHaveBeenCalledWith(CUSTOM_GRADE.id, expect.objectContaining({ body })),
    );
  });

  it('回归 5：编辑弹窗空正文不触发预览、未保存草稿关闭弹二次确认、Esc 关闭后焦点回到触发按钮', async () => {
    renderAt('/settings?section=prompts');
    expect(await screen.findByRole('button', { name: '批改要求' })).toBeInTheDocument();

    // 1. 新建弹窗：记录触发按钮焦点，空正文展开预览不发请求
    const createBtn = screen.getByRole('button', { name: '新建要求' });
    createBtn.focus();
    fireEvent.click(createBtn);
    const dialog = await screen.findByRole('dialog');

    fireEvent.click(within(dialog).getByRole('button', { name: /预览要求/ }));
    expect(await within(dialog).findByText('填写具体要求后即可预览')).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 250));
    expect(mockApi.previewPromptTemplate).not.toHaveBeenCalled();

    // 未输入内容直接按 Esc 关闭 -> 立即关闭且焦点回到「新建要求」按钮
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(createBtn));

    // 2. 再次打开并输入草稿 -> 点取消弹出未保存二次确认；点「继续编辑」保留草稿，点「放弃修改」后关闭
    createBtn.focus();
    fireEvent.click(createBtn);
    const dialog2 = await screen.findByRole('dialog');
    fireEvent.change(within(dialog2).getByLabelText(/要求名称/), {
      target: { value: '未保存草稿' },
    });
    fireEvent.click(within(dialog2).getByRole('button', { name: '取消' }));
    const discardAlert = await screen.findByRole('alertdialog');
    expect(within(discardAlert).getByText('放弃未保存的要求？')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { hidden: true })).toBeInTheDocument();

    fireEvent.click(within(discardAlert).getByRole('button', { name: '继续编辑' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect((within(screen.getByRole('dialog')).getByLabelText(/要求名称/) as HTMLInputElement).value).toBe(
      '未保存草稿',
    );

    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
    const discardAlert2 = await screen.findByRole('alertdialog');
    fireEvent.click(within(discardAlert2).getByRole('button', { name: '放弃修改' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { hidden: true })).toBeNull());
  });

  it('回归 7：模板列表加载失败显示重试提示、保留占位不留空白选择器，且未改下拉时提交省略 promptTemplateId', async () => {
    mockApi.me.mockResolvedValue({
      ...sampleTeacher,
      prefs: {
        ...sampleTeacher.prefs,
        defaultGradePromptId: 'custom-grade-1',
        defaultExtractPromptId: 'custom-extract-1',
      },
    });
    mockApi.listPromptTemplates.mockReset();
    mockApi.listPromptTemplates.mockRejectedValueOnce(new Error('模板服务暂不可用'));
    mockApi.createBatch.mockResolvedValueOnce({
      ...sampleBatchDetail,
      id: 'b-fallback',
      title: '加载失败容错批次',
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const firstView = render(
      <MemoryRouter initialEntries={['/batches']}>
        <AppProviders client={client}>
          <Routes>
            <Route path="/batches" element={<BatchesPage />} />
            <Route path="/batches/:batchId" element={<div>batch-detail</div>} />
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );

    expect(await screen.findByRole('heading', { name: '阅卷案头' })).toBeInTheDocument();

    // 打开统一新建弹窗并展开高级策略：选择器显示占位文案而非空白，且有「重试」按钮
    fireEvent.click(screen.getByRole('button', { name: '新建作业' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /本次批改 ·/ }));
    const selectTrigger = within(dialog).getByRole('combobox', { name: '批改要求' });
    expect(selectTrigger).toHaveTextContent('自定义模板列表加载失败');
    expect(within(dialog).getByRole('button', { name: '重试' })).toBeInTheDocument();

    // 未显式改动模板下拉直接提交 -> 省略 promptTemplateId 字段交由服务端解析默认偏好
    fireEvent.change(within(dialog).getByPlaceholderText(/八年级 3 班/), {
      target: { value: '加载失败容错批次' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '创建并进入阅卷' }));
    await waitFor(() => expect(mockApi.createBatch).toHaveBeenCalledTimes(1));
    const submittedPayload = mockApi.createBatch.mock.calls[0][0] as Record<string, unknown>;
    expect('promptTemplateId' in submittedPayload).toBe(false);
    firstView.unmount();

    // 验证点击弹窗高级策略内「重试」会重新拉取模板列表并恢复显示默认要求名称
    const clientRetry = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockApi.listPromptTemplates
      .mockRejectedValueOnce(new Error('模板服务暂不可用'))
      .mockResolvedValueOnce([BUILTIN_STRICT, BUILTIN_HOMEWORK, CUSTOM_GRADE]);
    const retryView = render(
      <MemoryRouter initialEntries={['/batches']}>
        <AppProviders client={clientRetry}>
          <Routes>
            <Route path="/batches" element={<BatchesPage />} />
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );
    fireEvent.click(await retryView.findByRole('button', { name: '新建作业' }));
    const retryDialog = await retryView.findByRole('dialog');
    fireEvent.click(within(retryDialog).getByRole('button', { name: /本次批改 ·/ }));
    const retryBtn = await within(retryDialog).findByRole('button', { name: '重试' });
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(within(retryDialog).getByRole('combobox', { name: '批改要求' })).toHaveTextContent(
        '初二几何严格版',
      );
    });
  });

  it('回归 8：试卷点击重新提取返回 queued 后即使后续 GET 延迟，提取模板下拉仍立刻保持锁定', async () => {
    const paperFixture = {
      id: 'p1',
      ownerId: 'u1',
      title: '八年级期末卷',
      subject: '数学',
      promptTemplateId: 'custom-extract-1',
      sourceFiles: [{ key: 'k', mime: 'image/png' as const, name: 'p1.png', bytes: 16 }],
      answerFiles: [],
      status: 'done' as 'queued' | 'extracting' | 'done' | 'failed',
      fullLatex: '',
      pageCount: 1,
      progressText: '',
      error: null,
      createdAt: '2026-04-02T00:00:00Z',
      updatedAt: '2026-04-02T00:00:00Z',
      questions: [],
    };
    let resolveDelayedGet: ((v: typeof paperFixture) => void) | undefined;
    mockApi.getPaper
      .mockResolvedValueOnce(paperFixture)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveDelayedGet = resolve;
          }),
      );
    mockApi.runPaper.mockResolvedValueOnce({
      ...paperFixture,
      status: 'queued',
      progressText: '',
      error: null,
    });

    renderAt('/papers/p1');
    expect(await screen.findByText('八年级期末卷')).toBeInTheDocument();

    const tplSelect = screen.getByRole('combobox', { name: '试卷提取口径模板' });
    expect(tplSelect).not.toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: '重新提取整卷' }));
    await waitFor(() => expect(mockApi.runPaper).toHaveBeenCalledWith('p1'));

    // 即使第二次 getPaper 仍未返回，缓存已同步切入 queued，提取模板选择器必须保持禁用
    await waitFor(() => expect(tplSelect).toBeDisabled());
    resolveDelayedGet?.({ ...paperFixture, status: 'queued' });
  });

  it('回归 9：设置页内嵌模板库在加载失败时展示错误与重试入口', async () => {
    mockApi.listPromptTemplates.mockRejectedValue(new Error('网络中断'));

    renderAt('/settings');
    expect(await screen.findByRole('button', { name: '批改要求' })).toBeInTheDocument();
    expect(await screen.findByText('暂时无法读取要求')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument();
  });

  it('回归 10：自定义模板长表单固定底部操作栏、行内无障碍报错与首个错误聚焦、单层滚动、同帧双提交锁、pending 防误关、500 重试及再打开清理', async () => {
    mockApi.previewPromptTemplate.mockResolvedValue({
      resolvedName: '未分隔回退预览',
      prompt: '纯文本长提示词回退预览内容\n'.repeat(20),
    });

    let rejectFirstSave!: (err: unknown) => void;
    mockApi.createPromptTemplate
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectFirstSave = reject;
          }),
      )
      .mockResolvedValueOnce({
        ...CUSTOM_GRADE,
        id: 'created-retry-ok',
        name: '高二解析几何严判版',
        description: '圆锥曲线过程分',
        body: '联立判别式与韦达定理分步给分。',
      });

    renderAt('/settings?section=prompts');
    expect(await screen.findByRole('button', { name: '批改要求' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '新建要求' }));
    const dialog = await screen.findByRole('dialog');
    const footer = dialog.querySelector('[data-slot="dialog-footer"]') as HTMLElement;
    expect(footer).not.toBeNull();
    expect(within(footer).getByRole('button', { name: '取消' })).toBeInTheDocument();
    expect(within(footer).getByRole('button', { name: '保存要求' })).toBeInTheDocument();

    // 1. 空提交：名称与正文均显示行内错误、绑定 aria-invalid / aria-describedby，并自动聚焦首个错误字段（名称）
    const nameInput = within(dialog).getByLabelText(/要求名称/) as HTMLInputElement;
    const descInput = within(dialog).getByLabelText(/适用说明/) as HTMLInputElement;
    const bodyInput = within(dialog).getByLabelText(/具体要求/) as HTMLTextAreaElement;

    fireEvent.click(within(footer).getByRole('button', { name: '保存要求' }));
    expect(await within(dialog).findByText('请填写要求名称')).toBeInTheDocument();
    expect(within(dialog).getByText('请填写具体要求')).toBeInTheDocument();
    expect(nameInput).toHaveAttribute('aria-invalid', 'true');
    expect(nameInput).toHaveAttribute('aria-describedby', 'prompt-template-name-desc');
    expect(bodyInput).toHaveAttribute('aria-invalid', 'true');
    expect(bodyInput).toHaveAttribute('aria-describedby', 'prompt-template-body-desc');
    await waitFor(() => expect(document.activeElement).toBe(nameInput));
    expect(mockApi.createPromptTemplate).not.toHaveBeenCalled();

    // 输入名称后立即清除名称错误；再次提交应聚焦剩余错误的口径正文字段，同时验证超长简介拦截
    fireEvent.change(nameInput, { target: { value: '高二解析几何严判版' } });
    expect(within(dialog).queryByText('请填写要求名称')).toBeNull();
    expect(nameInput).not.toHaveAttribute('aria-invalid');

    fireEvent.change(descInput, { target: { value: '简'.repeat(1001) } });
    fireEvent.click(within(footer).getByRole('button', { name: '保存要求' }));
    expect(await within(dialog).findByText('适用说明不能超过 1000 字')).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(descInput));

    fireEvent.change(descInput, { target: { value: '圆锥曲线过程分' } });
    expect(within(dialog).queryByText('适用说明不能超过 1000 字')).toBeNull();
    fireEvent.click(within(footer).getByRole('button', { name: '保存要求' }));
    await waitFor(() => expect(document.activeElement).toBe(bodyInput));

    // 2. IME 输入与全局快捷键隔离：弹窗内合成态或按 ? / Ctrl+K 不得打开快捷键帮助或叠开命令面板
    fireEvent.keyDown(bodyInput, { key: '?', isComposing: true });
    fireEvent.keyDown(bodyInput, { key: '?' });
    fireEvent.keyDown(bodyInput, { key: 'k', ctrlKey: true });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.queryByText('工作台快捷键速查')).toBeNull();

    // 3. 填入正文并展开回退预览：确认弹窗内部只有 ModalDialog 主体这一层 overflow-y-auto，无嵌套内层滚动框
    fireEvent.change(bodyInput, { target: { value: '联立判别式与韦达定理分步给分。' } });
    expect(within(dialog).queryByText('请填写具体要求')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: /预览要求/ }));
    expect(await within(dialog).findByText(bodyInput.value, { selector: 'p' })).toBeInTheDocument();
    expect(within(dialog).queryByText(/纯文本长提示词回退预览内容/)).toBeNull();
    expect(dialog.querySelectorAll('.overflow-y-auto')).toHaveLength(1);

    // 4. 同帧连续两次 submit + 同帧 Escape：同步 ref 锁必须拦截第二次提交与未重绘前的 Esc 误触，且 pending 期间隐藏右上角关闭按钮、禁用取消
    const form = dialog.querySelector('form#prompt-template-editor-form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(mockApi.createPromptTemplate).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(within(footer).getByRole('button', { name: '取消' })).toBeDisabled();
      expect(within(footer).getByRole('button', { name: '保存要求' })).toBeDisabled();
    });
    expect(within(dialog).queryByRole('button', { name: '关闭' })).toBeNull();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // 5. 服务端 500 失败：错误固定显示在底部 DialogActionBar 内，草稿完整保留，且解锁后可直接重试成功
    rejectFirstSave(new Error('模板存储服务繁忙（HTTP 500）'));
    expect(await within(footer).findByRole('alert')).toHaveTextContent('模板存储服务繁忙（HTTP 500）');
    expect(nameInput.value).toBe('高二解析几何严判版');
    expect(descInput.value).toBe('圆锥曲线过程分');
    expect(bodyInput.value).toBe('联立判别式与韦达定理分步给分。');

    fireEvent.click(within(footer).getByRole('button', { name: '保存要求' }));
    await waitFor(() => expect(mockApi.createPromptTemplate).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // 6. 再次打开编辑/新建弹窗：先前残留的表单错误与字段错误均已清空
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const editDialog = await screen.findByRole('dialog');
    expect(within(editDialog).queryByRole('alert')).toBeNull();
    fireEvent.keyDown(editDialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});
