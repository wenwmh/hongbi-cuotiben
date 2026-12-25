import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { AppProviders } from '@/app/providers';
import { ApiError } from '@/lib/api';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listBatchSummaries: vi.fn(),
  listClasses: vi.fn(),
  listPaperSummaries: vi.fn(),
  listProviders: vi.fn(),
  listPromptTemplates: vi.fn(),
  deleteBatch: vi.fn(),
}));

const mockAssignmentsApi = vi.hoisted(() => ({
  listAssignments: vi.fn(),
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

vi.mock('@/lib/assignmentsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/assignmentsApi')>();
  return {
    ...actual,
    assignmentsApi: {
      ...actual.assignmentsApi,
      ...mockAssignmentsApi,
    },
  };
});

import { BatchesPage } from './BatchesPage';

const TEACHER = {
  id: 'u-teacher',
  username: 'teacher_a',
  role: 'teacher' as const,
  prefs: {},
  createdAt: '2026-04-01T00:00:00Z',
};

const EMPTY_BATCH = {
  id: 'b-empty',
  ownerId: 'u-teacher',
  classId: null,
  paperId: null,
  providerId: null,
  promptTemplateId: null,
  title: '测试空批次',
  highRes: false,
  solveBeforeGrade: false,
  recheckMode: 'off' as const,
  published: false,
  showAnswers: false,
  createdAt: '2026-04-10T08:00:00Z',
  counts: { total: 0, done: 0, running: 0, failed: 0, needsReview: 0 },
};

const FAILED_BATCH = {
  id: 'b-failed',
  ownerId: 'u-teacher',
  classId: null,
  paperId: null,
  providerId: null,
  promptTemplateId: null,
  title: '失败测试批次',
  highRes: false,
  solveBeforeGrade: false,
  recheckMode: 'off' as const,
  published: false,
  showAnswers: false,
  createdAt: '2026-04-10T09:00:00Z',
  counts: { total: 2, done: 0, running: 0, failed: 2, needsReview: 0 },
};

const OPEN_ASGN_BATCH = {
  id: 'b-open-asgn',
  ownerId: 'u-teacher',
  classId: 'c1',
  paperId: null,
  providerId: null,
  promptTemplateId: null,
  title: '第 4 周在线作业',
  highRes: false,
  solveBeforeGrade: false,
  recheckMode: 'off' as const,
  published: false,
  showAnswers: false,
  createdAt: '2026-04-10T10:00:00Z',
  counts: { total: 1, done: 0, running: 0, failed: 0, needsReview: 0 },
};

const OPEN_ASGN = {
  id: 'asgn-open',
  ownerId: 'u-teacher',
  classId: 'c1',
  className: '八年级 3 班',
  batchId: 'b-open-asgn',
  paperId: null,
  title: '第 4 周在线作业',
  description: '',
  dueAt: null,
  allowResubmit: true,
  status: 'open' as const,
  createdAt: '2026-04-10T10:00:00Z',
  updatedAt: '2026-04-10T10:00:00Z',
  counts: {
    studentCount: 30,
    submittedCount: 5,
    gradingCount: 0,
    gradedCount: 0,
    needsReviewCount: 0,
    returnedCount: 0,
  },
};

function renderBatches(initialUrl = '/batches') {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      { path: '/batches', element: <BatchesPage /> },
      { path: '/batches/:id', element: <div>批次详情页</div> },
    ],
    { initialEntries: [initialUrl] },
  );
  render(
    <AppProviders client={qc}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return { router, qc };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.me.mockResolvedValue(TEACHER);
  mockApi.listBatchSummaries.mockResolvedValue([EMPTY_BATCH, FAILED_BATCH, OPEN_ASGN_BATCH]);
  mockAssignmentsApi.listAssignments.mockResolvedValue([OPEN_ASGN]);
  mockApi.listClasses.mockResolvedValue([
    { id: 'c1', ownerId: 'u-teacher', name: '八年级 3 班', code: '382914', createdAt: '2026-04-01T00:00:00Z' },
  ]);
  mockApi.listPaperSummaries.mockResolvedValue([]);
  mockApi.listProviders.mockResolvedValue([]);
  mockApi.listPromptTemplates.mockResolvedValue([]);
  mockApi.deleteBatch.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
});

describe('BatchesPage 单条删除与统一批量删除管理', () => {
  it('单条删除空批次：不误触跳转、明确说明影响、取消/Esc 精确恢复焦点，确认后即时移除', async () => {
    const { router } = renderBatches();
    const deleteBtn = await screen.findByRole('button', { name: '删除任务 测试空批次' });

    fireEvent.click(deleteBtn);
    expect(router.state.location.pathname).toBe('/batches');

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/确认永久删除「测试空批次」/)).toBeInTheDocument();
    expect(within(dialog).getByText(/答卷原图、逐题批改记录/)).toBeInTheDocument();
    expect(within(dialog).getByText(/已发还给学生的该次作业记录/)).toBeInTheDocument();
    expect(dialog.textContent).not.toContain('接口');

    // Esc / 取消关闭后恢复焦点至原删除触发按钮
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(deleteBtn));

    // 重新打开并确认删除
    let deleted = false;
    mockApi.deleteBatch.mockImplementation(async () => {
      deleted = true;
    });
    mockApi.listBatchSummaries.mockImplementation(async () =>
      deleted ? [FAILED_BATCH, OPEN_ASGN_BATCH] : [EMPTY_BATCH, FAILED_BATCH, OPEN_ASGN_BATCH],
    );

    fireEvent.click(deleteBtn);
    const dialog2 = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog2).getByRole('button', { name: '确认永久删除' }));

    await waitFor(() => expect(mockApi.deleteBatch).toHaveBeenCalledWith('b-empty'));
    await waitFor(() => expect(screen.queryByRole('link', { name: '测试空批次' })).toBeNull());
    expect(screen.getByText(/删除任务 · 已完成 1\/1 · 成功 1 · 失败 0/)).toBeInTheDocument();
  });

  it('批量删除：409 部分失败保留失败项与原因并支持一键重试，跨筛选绝不误删不可见项', async () => {
    const remainingBatches = new Set(['b-empty', 'b-failed', 'b-open-asgn']);
    let openAssignmentBlocked = true;

    mockApi.listBatchSummaries.mockImplementation(async () =>
      [EMPTY_BATCH, FAILED_BATCH, OPEN_ASGN_BATCH].filter((b) => remainingBatches.has(b.id)),
    );
    mockAssignmentsApi.listAssignments.mockImplementation(async () =>
      remainingBatches.has('b-open-asgn') ? [OPEN_ASGN] : [],
    );
    mockApi.deleteBatch.mockImplementation(async (id: string) => {
      if (id === 'b-open-asgn' && openAssignmentBlocked) {
        throw new ApiError(409, '该批次关联的在线作业正在收卷中，请先关闭作业后再删除');
      }
      remainingBatches.delete(id);
    });

    renderBatches();
    expect(await screen.findByText('测试空批次')).toBeInTheDocument();

    // 全选当前列表（3 项）
    const selectAll = screen.getByRole('checkbox', { name: '全选当前列表' });
    fireEvent.click(selectAll);
    expect(screen.getByText(/已选/)).toHaveTextContent('已选 3 项');

    // 切筛选「有失败」-> 自动清空跨筛选已选项，绝不误删不可见项
    fireEvent.change(screen.getByPlaceholderText(/搜索作业、阅卷任务/), { target: { value: '失败测试' } });
    await waitFor(() => expect(screen.queryByRole('group', { name: '批量操作' })).toBeNull());
    await waitFor(() => expect(screen.getByText(/已选/)).toHaveTextContent('已选 0 项'));
    expect(selectAll).toHaveAttribute('data-state', 'unchecked');
    expect(screen.queryByText('测试空批次')).toBeNull();

    // 清空搜索回到全量并选中 2 项（失败测试批次 + 开放中在线作业）
    fireEvent.click(screen.getByRole('button', { name: '清空搜索' }));
    expect(await screen.findByText('测试空批次')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: '选择任务 失败测试批次' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '选择任务 第 4 周在线作业' }));
    expect(screen.getByRole('checkbox', { name: '全选当前列表' })).toHaveAttribute('data-state', 'indeterminate');

    // 批量删除：失败测试批次成功移除，开放中作业返回 409 并保留失败提示与重试入口
    fireEvent.click(screen.getByRole('button', { name: '批量删除（2）' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/确认永久删除选中的 2 项/)).toBeInTheDocument();
    expect(within(dialog).getByText(/1 项仍处于开放收卷或批改进行中/)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: '确认永久删除（2 项）' }));

    await waitFor(() =>
      expect(screen.getByText(/删除任务 · 已完成 2\/2 · 成功 1 · 失败 1/)).toBeInTheDocument(),
    );
    expect(screen.queryByRole('link', { name: '失败测试批次' })).toBeNull();
    expect(screen.getByText(/该批次关联的在线作业正在收卷中/)).toBeInTheDocument();
    // 失败项仍保持勾选状态，方便重试
    expect(screen.getByRole('checkbox', { name: '选择任务 第 4 周在线作业' })).toHaveAttribute('data-state', 'checked');

    // 模拟教师关闭作业后点击「重试失败项（1）」
    openAssignmentBlocked = false;
    fireEvent.click(screen.getByRole('button', { name: '重试失败项（1）' }));

    await waitFor(() =>
      expect(screen.getByText(/删除任务 · 已完成 1\/1 · 成功 1 · 失败 0/)).toBeInTheDocument(),
    );
    await waitFor(() => expect(screen.queryByRole('link', { name: '第 4 周在线作业' })).toBeNull());
  });

  it('删除进行中点击禁用单删按钮绝不穿透跳转详情页；全失败时弹出错误 Toast 且成功时移除单条详情缓存', async () => {
    let resolveDelete!: () => void;
    const pendingDelete = new Promise<void>((resolve) => {
      resolveDelete = resolve;
    });
    mockApi.deleteBatch.mockImplementationOnce(() => pendingDelete);

    const { router, qc } = renderBatches();
    qc.setQueryData(['batch', 'b-empty'], { id: 'b-empty', title: '测试空批次' });

    const deleteBtn = await screen.findByRole('button', { name: '删除任务 测试空批次' });
    fireEvent.click(deleteBtn);
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '确认永久删除' }));

    await waitFor(() => expect(deleteBtn).toBeDisabled());
    expect(document.activeElement).not.toBe(document.body);

    // 删除进行中点击被禁用按钮的外层容器不会穿透到 stretched-link 跳转详情页
    fireEvent.click(deleteBtn.parentElement!);
    expect(router.state.location.pathname).toBe('/batches');

    resolveDelete();
    await waitFor(() =>
      expect(screen.getByText(/删除任务 · 已完成 1\/1 · 成功 1 · 失败 0/)).toBeInTheDocument(),
    );
    expect(qc.getQueryData(['batch', 'b-empty'])).toBeUndefined();

    // 单项全部失败时必须弹出 error Toast
    mockApi.deleteBatch.mockRejectedValueOnce(
      new ApiError(409, '该批次关联的在线作业仍有待批改的学生提交，请先处理后再删除'),
    );
    const openDeleteBtn = screen.getByRole('button', { name: '删除任务 第 4 周在线作业' });
    fireEvent.click(openDeleteBtn);
    const dialog2 = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog2).getByRole('button', { name: '确认永久删除' }));

    await waitFor(() =>
      expect(screen.getByText('1 项未删除，可在列表中查看原因并重试')).toBeInTheDocument(),
    );
  });
});
