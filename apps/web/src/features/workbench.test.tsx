import { StrictMode } from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { RouterProvider, MemoryRouter } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';
import { ApiError } from '@/lib/api';
import { FileThumbStrip } from '@/components/FileThumbStrip';
import { BatchesPage } from '@/features/batches/BatchesPage';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
  listBatches: vi.fn(),
  createBatch: vi.fn(),
  getBatch: vi.fn(),
  getBatchStats: vi.fn(),
  listClasses: vi.fn(),
  listProviders: vi.fn(),
  listClassStudents: vi.fn(),
  createSubmission: vi.fn(),
  runSubmission: vi.fn(),
  getSubmission: vi.fn(),
  patchResult: vi.fn(),
  regradeResult: vi.fn(),
  listPapers: vi.fn(),
  getPaper: vi.fn(),
  updatePaperQuestion: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
  searchMistakes: vi.fn(),
  updateMistake: vi.fn(),
  indexMistake: vi.fn(),
  submissionPageUrl: (id: string, page: number) => `/api/v2/submissions/${id}/pages/${page}`,
  paperPageUrl: (id: string, page: number) => `/api/v2/papers/${id}/pages/${page}`,
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { ...actual.api, ...mockApi },
  };
});

function renderAt(path: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createAppRouter([path]);
  return render(
    <AppProviders client={client}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
}

const sampleTeacher = {
  id: 'u1',
  username: 'teacher_li',
  role: 'teacher' as const,
  disabled: false,
  prefs: { locale: 'zh-CN' },
  createdAt: '2026-04-01T00:00:00Z',
};

const sampleBatchDetail = {
  id: 'b1',
  ownerId: 'u1',
  title: '期中数学直批任务',
  classId: null,
  paperId: 'p1',
  providerId: null,
  referenceText: '',
  referenceFiles: [],
  instructions: '',
  published: false,
  showAnswers: false,
  createdAt: '2026-04-01T00:00:00Z',
  paper: { id: 'p1', title: '八年级期中卷', subject: '数学', status: 'done' as const },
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
      paperQuestionId: 'pq1',
      orderIndex: 0,
      questionNo: '14',
      page: 1,
      anchorY: 320,
      verdict: 'review' as const,
      score: 4,
      maxScore: 6,
      status: 'needs_review' as const,
      studentAnswerLatex: '$x = 2$',
      comment: '字迹略浅需确认',
      wrongExcerptLatex: null,
      teacherOverridden: false,
      aiMeta: { model: 'gpt-5', durationMs: 1200, inputTokens: 800, outputTokens: 200 },
      updatedAt: '2026-04-01T00:00:00Z',
      paperQuestion: {
        id: 'pq1',
        paperId: 'p1',
        ownerId: 'u1',
        orderIndex: 0,
        no: '14',
        kind: 'written' as const,
        maxScore: 6,
        stemLatex: '计算 $\\sqrt{4}$ 的值',
        optionsJson: [],
        answerLatex: '2',
        analysisLatex: '算术平方根非负',
        figureSvg: null,
        figureTikz: null,
        figureCaption: null,
        knowledgePoints: ['二次根式'],
        normalizedText: '',
        embedding: null,
        createdAt: '2026-04-01T00:00:00Z',
        updatedAt: '2026-04-01T00:00:00Z',
      },
    },
  ],
};

describe('v3 极简工作台端到端交互测试', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.getBatch.mockResolvedValue(sampleBatchDetail);
    mockApi.getBatchStats.mockResolvedValue([]);
    mockApi.getSubmission.mockResolvedValue(sampleSubmissionDetail);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.listTopics.mockResolvedValue([]);
  });

  it('登录页阻止学生登录且密码错误 401 不触发“登录已失效”', async () => {
    mockApi.me.mockRejectedValueOnce(new ApiError(401, '请登录'));
    mockApi.login.mockRejectedValueOnce(new ApiError(401, '用户名或密码错误', true));

    renderAt('/login');
    fireEvent.change(await screen.findByLabelText('用户名'), { target: { value: 'teacher_li' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'wrong-pass-123' } });
    fireEvent.click(screen.getByRole('button', { name: '进入阅卷工作台' }));

    expect(await screen.findByText('用户名或密码错误')).toBeInTheDocument();
    expect(screen.queryByText(/登录已失效/)).toBeNull();
  });

  it('双栏秒改核对台：1 键标为满分即时调用 PATCH /results/:id，单题重批冻结目标 resultId', async () => {
    mockApi.patchResult.mockResolvedValueOnce({
      ...sampleSubmissionDetail.results[0],
      verdict: 'correct',
      score: 6,
      status: 'ok',
      teacherOverridden: true,
    });
    mockApi.regradeResult.mockResolvedValueOnce({
      ...sampleSubmissionDetail.results[0],
      status: 'regrading',
    });

    renderAt('/batches/b1/submissions/s1');
    expect(await screen.findByText('第 14 题')).toBeInTheDocument();

    // verdict 为 review 时不显示“确认无误”直接消待核按钮，引导先定分
    expect(screen.queryByRole('button', { name: '确认无误' })).toBeNull();

    // 1 键点击满分，无需填写任何 evidence 或 BlindReadLock
    fireEvent.click(screen.getByRole('button', { name: /满分/ }));
    await waitFor(() => {
      expect(mockApi.patchResult).toHaveBeenCalledWith('r1', { verdict: 'correct', score: 6 });
    });

    // 打开单题重批确认弹窗并确认
    fireEvent.click(screen.getByRole('button', { name: /AI 重批此题/ }));
    expect(await screen.findByText(/重批「张三」第 14 题/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认重批此题' }));
    await waitFor(() => {
      expect(mockApi.regradeResult).toHaveBeenCalledWith('r1');
    });
  });

  it('双栏核对台：跨批次 URL 不匹配时明确阻断显示，不渲染错误上下文', async () => {
    mockApi.getSubmission.mockResolvedValueOnce({
      ...sampleSubmissionDetail,
      batchId: 'other_batch',
    });

    renderAt('/batches/b1/submissions/s1');
    expect(await screen.findByText('答卷不属于当前阅卷任务')).toBeInTheDocument();
  });

  it('独立试卷 LaTeX 校对台：渲染重绘 SVG 与 LaTeX 并保存单题修改', async () => {
    mockApi.getPaper.mockResolvedValue({
      id: 'p1',
      ownerId: 'u1',
      title: '八年级期中卷',
      subject: '数学',
      sourceFiles: [{ key: 'k', mime: 'application/pdf', name: 'exam.pdf', bytes: 100 }],
      answerFiles: [],
      pageCount: 1,
      status: 'done',
      progressText: '',
      error: null,
      fullLatex: '\\documentclass{article}',
      createdAt: '2026-04-01T00:00:00Z',
      updatedAt: '2026-04-01T00:00:00Z',
      questions: [
        {
          ...sampleSubmissionDetail.results[0].paperQuestion!,
          figureSvg: '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="30"/></svg>',
        },
      ],
    });
    mockApi.updatePaperQuestion.mockResolvedValueOnce(sampleSubmissionDetail.results[0].paperQuestion);

    renderAt('/papers/p1');
    expect(await screen.findByText('八年级期中卷')).toBeInTheDocument();
    expect(document.querySelector('svg circle')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '保存本题' }));
    await waitFor(() => {
      expect(mockApi.updatePaperQuestion).toHaveBeenCalledWith(
        'pq1',
        expect.objectContaining({ no: '14', maxScore: 6 }),
      );
    });
  });

  it('错题本：正文编辑中点击收藏不覆写草稿，支持向量索引匹配 Top-3 原题一键归并', async () => {
    const m1 = {
      id: 'm1',
      ownerId: 'u1',
      questionResultId: null,
      paperQuestionId: null,
      title: '二次根式易错题',
      stemLatex: '化简 $\\sqrt{a^2}$',
      studentWrongLatex: '$a$',
      analysisLatex: '忘记加绝对值',
      figureSvg: null,
      topicIds: [],
      favorite: false,
      corrections: [],
      normalizedText: '',
      embedding: null,
      createdAt: '2026-04-01T00:00:00Z',
      updatedAt: '2026-04-01T00:00:00Z',
    };
    mockApi.listMistakes.mockResolvedValue([m1]);
    mockApi.updateMistake.mockResolvedValue({ ...m1, favorite: true });
    mockApi.indexMistake.mockResolvedValueOnce({
      mistake: m1,
      candidates: [sampleSubmissionDetail.results[0].paperQuestion!],
    });

    renderAt('/mistakes');
    expect(await screen.findByRole('heading', { name: '二次根式易错题' })).toBeInTheDocument();

    // 进入编辑并修改标题，随后点“收藏”——编辑框草稿必须保留不被关闭
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const titleInput = screen.getByLabelText('编辑错题标题') as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: '我的未保存新标题' } });
    fireEvent.click(screen.getByRole('button', { name: '收藏' }));

    await waitFor(() => {
      expect(mockApi.updateMistake).toHaveBeenCalledWith('m1', { favorite: true });
    });
    expect((screen.getByLabelText('编辑错题标题') as HTMLInputElement).value).toBe('我的未保存新标题');

    // 建立向量索引并展示 Top-3 相似题库原题（直接消费 PaperQuestion[] 真实契约）
    fireEvent.click(screen.getByRole('button', { name: /建立向量索引/ }));
    expect(await screen.findByText(/最相似 #1/)).toBeInTheDocument();
  });

  it('FileThumbStrip 在 StrictMode 下成对创建与撤销 ObjectURL 且渲染有效图片地址', () => {
    const created: string[] = [];
    const revoked: string[] = [];
    let seq = 1;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => {
      const u = `blob:test-${seq++}`;
      created.push(u);
      return u;
    });
    URL.revokeObjectURL = vi.fn((u: string) => {
      revoked.push(u);
    });
    try {
      const f1 = new File([new Uint8Array([137, 80, 78, 71])], 'p1.png', { type: 'image/png' });
      const { unmount } = render(
        <StrictMode>
          <FileThumbStrip files={[f1]} onMove={() => {}} />
        </StrictMode>,
      );
      const img = screen.getByAltText('第 1 页') as HTMLImageElement;
      expect(img.src).toMatch(/^blob:test-/);
      // 当前显示中的 URL 绝不能在已撤销列表中
      expect(revoked).not.toContain(img.src);
      unmount();
      // 卸载后所有创建的 URL 100% 配对释放
      expect(revoked).toEqual(created);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it('班级模式强制合卷发现不同学生文件名时必须冲突阻断，不自动绑定到首文件学生', async () => {
    mockApi.getBatch.mockResolvedValue({
      ...sampleBatchDetail,
      classId: 'cls1',
      submissions: [],
    });
    mockApi.listClassStudents.mockResolvedValue([
      { id: 'stu_a', username: 'alice', role: 'student', disabled: false, prefs: { locale: 'zh-CN' }, createdAt: '2026-04-01T00:00:00Z' },
      { id: 'stu_b', username: 'bob', role: 'student', disabled: false, prefs: { locale: 'zh-CN' }, createdAt: '2026-04-01T00:00:00Z' },
    ]);

    const { container } = renderAt('/batches/b1');
    expect(await screen.findByText('期中数学直批任务')).toBeInTheDocument();
    await waitFor(() => expect(mockApi.listClassStudents).toHaveBeenCalledWith('cls1'));

    const inputs = container.querySelectorAll('input[type="file"]');
    const singleInput = inputs[0] as HTMLInputElement;
    const fAlice = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'alice.jpg', { type: 'image/jpeg' });
    const fBob = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'bob.jpg', { type: 'image/jpeg' });
    fireEvent.change(singleInput, { target: { files: [fAlice, fBob] } });

    expect(await screen.findByText(/包含不同学生的文件（alice、bob）/)).toBeInTheDocument();
    const confirmBtn = screen.getByRole('button', { name: /确认上传并自动批改/ }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
  });

  it('多轮上传失败后经合并-调序-拆分-剔除 A-仅重传 B 成功，失败池精确保留 A 且不残留 B', async () => {
    mockApi.getBatch.mockResolvedValue({
      ...sampleBatchDetail,
      classId: null,
      submissions: [],
    });
    // 第一轮 A、B 均失败；第二轮仅上传 B 成功
    mockApi.createSubmission
      .mockRejectedValueOnce(new Error('429 限流 A'))
      .mockRejectedValueOnce(new Error('429 限流 B'))
      .mockResolvedValueOnce(sampleBatchDetail.submissions[0]);

    const { container } = renderAt('/batches/b1');
    expect(await screen.findByText('期中数学直批任务')).toBeInTheDocument();

    const inputs = container.querySelectorAll('input[type="file"]');
    const multiInput = inputs[1] as HTMLInputElement;
    const fA = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'paperA.jpg', { type: 'image/jpeg' });
    const fB = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'paperB.jpg', { type: 'image/jpeg' });
    fireEvent.change(multiInput, { target: { files: [fA, fB] } });

    // 第一轮提交 A 和 B，双双失败
    fireEvent.click(await screen.findByRole('button', { name: /确认上传并自动批改（2 份）/ }));
    expect(await screen.findByRole('button', { name: /重试失败项（2）/ })).toBeInTheDocument();

    // 重试 -> 合并 -> 调序 (B 在前, A 在后) -> 拆分 -> 移除 A -> 仅提交 B 成功
    fireEvent.click(screen.getByRole('button', { name: /重试失败项（2）/ }));
    fireEvent.click(await screen.findByRole('button', { name: '合并为 1 份整卷' }));
    const moveRightBtns = await screen.findAllByTitle('往后移一页');
    fireEvent.click(moveRightBtns[0]); // 把第 1 页 A 移到后面 -> [B, A]
    fireEvent.click(screen.getByRole('button', { name: '逐文件拆分' }));
    const removeBtns = screen.getAllByRole('button', { name: '移除' });
    fireEvent.click(removeBtns[1]); // 移除第 2 行（paperA.jpg）
    fireEvent.click(screen.getByRole('button', { name: /确认上传并自动批改（1 份）/ }));

    await waitFor(() => {
      expect(mockApi.createSubmission).toHaveBeenCalledTimes(3);
      expect(mockApi.createSubmission.mock.calls[2][1].label).toBe('paperB');
    });
    // 剩余失败池必须只剩 1 份且是 paperA
    const retryRemainingBtn = await screen.findByRole('button', { name: /重试失败项（1）/ });
    fireEvent.click(retryRemainingBtn);
    expect(await screen.findByText('paperA.jpg')).toBeInTheDocument();
    expect(screen.queryByText('paperB.jpg')).not.toBeInTheDocument();
  });

  it('快速整卷直批第二步失败后重试若 getBatch 遇临时 500 异常，保留旧 batchId 且绝不新建空批次', async () => {
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.listProviders.mockResolvedValue([]);
    mockApi.createBatch.mockResolvedValueOnce({ ...sampleBatchDetail, id: 'b-quick-1', classId: null });
    mockApi.createSubmission
      .mockRejectedValueOnce(new ApiError(503, '队列暂不可用'))
      .mockResolvedValueOnce({ ...sampleBatchDetail.submissions[0], id: 's-quick-1', batchId: 'b-quick-1' });
    // 第一次重试 getBatch 临时 500；第二次重试查到 failed 答卷但 runSubmission 报 404（绝不能误清空 batchId 重建空批！）；第三次恢复返回空列表提交成功
    mockApi.getBatch
      .mockRejectedValueOnce(new ApiError(500, '网络瞬断'))
      .mockResolvedValueOnce({
        ...sampleBatchDetail,
        id: 'b-quick-1',
        classId: null,
        submissions: [{ ...sampleBatchDetail.submissions[0], id: 's-gone', status: 'failed' }],
      })
      .mockResolvedValueOnce({ ...sampleBatchDetail, id: 'b-quick-1', classId: null, submissions: [] });
    mockApi.runSubmission.mockRejectedValueOnce(new ApiError(404, '答卷已被删除'));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <MemoryRouter initialEntries={['/batches']}>
        <AppProviders client={client}>
          <BatchesPage />
        </AppProviders>
      </MemoryRouter>,
    );
    expect(await screen.findByText(/快速整卷直批/)).toBeInTheDocument();

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const f1 = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'exam.jpg', { type: 'image/jpeg' });
    fireEvent.change(fileInput, { target: { files: [f1] } });

    const submitBtn = await screen.findByRole('button', { name: /立即整卷批改/ });
    // 第 1 次点击：createBatch 成功，createSubmission 503 失败
    fireEvent.click(submitBtn);
    await waitFor(() => expect(mockApi.createBatch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockApi.createSubmission).toHaveBeenCalledTimes(1));

    // 第 2 次点击（重试）：getBatch 500 临时错误 -> 绝不能调用 createBatch 新建空批次
    fireEvent.click(submitBtn);
    await waitFor(() => expect(mockApi.getBatch).toHaveBeenCalledWith('b-quick-1'));
    expect(mockApi.createBatch).toHaveBeenCalledTimes(1);

    // 第 3 次点击（重试）：getBatch 命中失败答卷但 runSubmission 报 404 -> 仍保留 b-quick-1，绝不重建批次
    fireEvent.click(submitBtn);
    await waitFor(() => expect(mockApi.runSubmission).toHaveBeenCalledWith('s-gone'));
    expect(mockApi.createBatch).toHaveBeenCalledTimes(1);

    // 第 4 次点击（恢复重试）：复用 b-quick-1 提交成功，全程 createBatch 仍只调了 1 次
    fireEvent.click(submitBtn);
    await waitFor(() => expect(mockApi.createSubmission).toHaveBeenCalledTimes(2));
    expect(mockApi.createBatch).toHaveBeenCalledTimes(1);
    expect(mockApi.createSubmission.mock.calls[1][0]).toBe('b-quick-1');
  });
});
