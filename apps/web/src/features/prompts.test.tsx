import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { RouterProvider } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';
import type { PromptScope, PromptTemplateView } from '@/lib/api';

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
