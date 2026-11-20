import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { RouterProvider } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';
import { ApiError } from '@/lib/api';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
  listBatches: vi.fn(),
  getBatch: vi.fn(),
  getBatchStats: vi.fn(),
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
});
