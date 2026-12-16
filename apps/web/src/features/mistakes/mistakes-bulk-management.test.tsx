import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { AppProviders } from '@/app/providers';
import { ApiError } from '@/lib/api';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listClasses: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
  mistakeOverview: vi.fn(),
  bulkMistakes: vi.fn(),
  deleteMistake: vi.fn(),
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

import { MistakesPage } from './MistakesPage';

const M1 = {
  id: 'm-1',
  ownerId: 'u1',
  title: '二次函数顶点错题',
  stemLatex: '求 $y=x^2-2x+3$ 顶点',
  studentWrongLatex: '$(2,3)$',
  analysisLatex: '配方得 $(x-1)^2+2$',
  figureSvg: null,
  topicIds: [],
  favorite: true,
  mastered: false,
  corrections: [],
  similarItems: [],
  normalizedText: 'y=x^2-2x+3',
  embedding: null,
  embeddingSpace: '',
  createdAt: '2026-04-10T08:00:00Z',
  updatedAt: '2026-04-10T08:00:00Z',
};

const M2 = {
  ...M1,
  id: 'm-2',
  title: '勾股定理应用错题',
  stemLatex: '直角边 $3,4$ 求斜边',
  favorite: false,
  createdAt: '2026-04-10T09:00:00Z',
};

function renderMistakes(initialUrl = '/mistakes') {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createMemoryRouter([{ path: '/mistakes', element: <MistakesPage /> }], {
    initialEntries: [initialUrl],
  });
  render(
    <AppProviders client={qc}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return { router, qc };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.me.mockResolvedValue({
    id: 'u1',
    username: 'teacher_a',
    role: 'teacher',
    prefs: {},
    createdAt: '2026-04-01T00:00:00Z',
  });
  mockApi.listClasses.mockResolvedValue([]);
  mockApi.listTopics.mockResolvedValue([]);
  mockApi.listMistakes.mockResolvedValue([M1, M2]);
  mockApi.mistakeOverview.mockResolvedValue({ total: 2, highFrequency: 0, students: [] });
  mockApi.bulkMistakes.mockResolvedValue({ updated: 1 });
});

afterEach(() => {
  cleanup();
});

describe('MistakesPage 统一桌面版心、文案净化与逐项批量删除重试', () => {
  it('对齐 max-w-[1120px] 版心、清除「错题池」旧文案，并支持部分失败保留与一键重试及取消焦点恢复', async () => {
    const remaining = new Set(['m-1', 'm-2']);
    let failSecond = true;

    mockApi.listMistakes.mockImplementation(async () =>
      [M1, M2].filter((m) => remaining.has(m.id)),
    );
    mockApi.bulkMistakes.mockImplementation(async ({ ids }: { ids: string[] }) => {
      if (ids.includes('m-2') && failSecond) {
        throw new ApiError(500, '网络波动，暂时未能删除该题');
      }
      for (const id of ids) remaining.delete(id);
      return { updated: ids.length };
    });

    renderMistakes();
    expect(await screen.findByRole('heading', { name: '班级高频错题' })).toBeInTheDocument();
    expect(screen.getByLabelText('搜索高频错题')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('错题池');

    const desk = document.querySelector('[data-slot="mistakes-centered-desk"]') as HTMLElement;
    expect(desk).not.toBeNull();
    expect(desk.className).toContain('max-w-[1120px]');

    // 单选 -> 全选框呈 indeterminate 状态
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择错题 二次函数顶点错题' }));
    expect(screen.getByRole('checkbox', { name: '全选当前列表' })).toHaveAttribute(
      'data-state',
      'indeterminate',
    );

    // 勾选第二道 -> 打开删除确认，取消后焦点精准恢复至删除按钮
    fireEvent.click(screen.getByRole('checkbox', { name: '选择错题 勾股定理应用错题' }));
    const deleteBtn = screen.getByRole('button', { name: '删除' });
    fireEvent.click(deleteBtn);

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('确认永久删除当前选中的 2 道错题？')).toBeInTheDocument();
    expect(within(dialog).getByText('二次函数顶点错题')).toBeInTheDocument();
    expect(within(dialog).getByText('勾股定理应用错题')).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(deleteBtn));

    // 再次确认：m-1 成功移除，m-2 失败保留原因并支持一键重试
    fireEvent.click(deleteBtn);
    const dialog2 = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog2).getByRole('button', { name: '确认永久删除（2 道）' }));

    await waitFor(() =>
      expect(screen.getByText(/删除错题 · 已完成 2\/2 · 成功 1 · 失败 1/)).toBeInTheDocument(),
    );
    expect(screen.getByText(/网络波动，暂时未能删除该题/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: '选择错题 勾股定理应用错题' })).toHaveAttribute(
      'data-state',
      'checked',
    );

    failSecond = false;
    fireEvent.click(screen.getByRole('button', { name: '重试失败项（1）' }));
    await waitFor(() =>
      expect(screen.getByText(/删除错题 · 已完成 1\/1 · 成功 1 · 失败 0/)).toBeInTheDocument(),
    );
    await waitFor(() =>
      expect(screen.getByText('暂无高频错题记录，批改错题会自动归集至此。')).toBeInTheDocument(),
    );
  });

  it('筛选范围放宽（单生→全班）自动清空勾选防止静默膨胀误删其他学生记录', async () => {
    const sharedQ = {
      questionId: 'q-shared',
      title: '共性二次函数题',
      stemLatex: '求 $y=x^2-4x+1$ 最小值',
      normalizedText: 'y=x^2-4x+1',
    };
    const mStuA = {
      ...M1,
      ...sharedQ,
      id: 'm-stu-a',
      studentId: 'stu-a',
      source: {
        batchId: 'b1',
        batchTitle: '月考',
        submissionId: 'sub-a',
        submissionLabel: '小明',
        classId: 'c1',
        className: '八年级 3 班',
        studentId: 'stu-a',
        studentName: '小明',
      },
    };
    const mStuB = {
      ...M1,
      ...sharedQ,
      id: 'm-stu-b',
      studentId: 'stu-b',
      source: {
        batchId: 'b1',
        batchTitle: '月考',
        submissionId: 'sub-b',
        submissionLabel: '小红',
        classId: 'c1',
        className: '八年级 3 班',
        studentId: 'stu-b',
        studentName: '小红',
      },
    };

    mockApi.listClasses.mockResolvedValue([
      { id: 'c1', ownerId: 'u1', name: '八年级 3 班', code: '382914', createdAt: '2026-04-01T00:00:00Z' },
    ]);
    mockApi.listMistakes.mockImplementation(async (params?: { studentId?: string }) =>
      params?.studentId === 'stu-a' ? [mStuA] : [mStuA, mStuB],
    );
    mockApi.mistakeOverview.mockResolvedValue({
      total: 2,
      highFrequency: 1,
      students: [
        { id: 'stu-a', name: '小明', count: 1 },
        { id: 'stu-b', name: '小红', count: 1 },
      ],
    });

    renderMistakes('/mistakes?classId=c1&studentId=stu-a');
    const cbA = await screen.findByRole('checkbox', { name: '选择错题 共性二次函数题' });
    fireEvent.click(cbA);
    expect(screen.getByText('已选 1 道')).toBeInTheDocument();

    // 点击「查看全班」放宽筛选范围 -> 必须立即清空勾选，绝不把 m-stu-b 静默纳入删除范围
    fireEvent.click(screen.getByRole('button', { name: '查看全班' }));
    await waitFor(() => expect(screen.queryByText('已选 1 道')).toBeNull());
    const cbAll = await screen.findByRole('checkbox', { name: '选择错题 共性二次函数题' });
    expect(cbAll).toHaveAttribute('data-state', 'unchecked');
    expect(mockApi.bulkMistakes).not.toHaveBeenCalled();
  });

  it('批删进行中禁用行复选框、详情单删、全选条与组卷按钮，且超 200 条记录自动分片提交', async () => {
    // 构造 205 条同题共性错题记录，验证按 <=200 分片提交且删除中状态锁住并发操作
    const bigClusterMembers = Array.from({ length: 205 }, (_, idx) => ({
      ...M1,
      id: `m-big-${idx + 1}`,
      questionId: 'q-big',
      title: '全年级高频压轴题',
      normalizedText: 'big-cluster-question',
    }));

    const calls: string[][] = [];
    let resolveFirstChunk!: (res: { updated: number }) => void;
    const firstChunkPromise = new Promise<{ updated: number }>((resolve) => {
      resolveFirstChunk = resolve;
    });

    mockApi.listMistakes.mockResolvedValue(bigClusterMembers);
    mockApi.bulkMistakes.mockImplementation(async ({ ids }: { ids: string[] }) => {
      calls.push(ids);
      if (calls.length === 1) return firstChunkPromise;
      return { updated: ids.length };
    });

    renderMistakes();
    const rowCheckbox = await screen.findByRole('checkbox', { name: '选择错题 全年级高频压轴题' });
    fireEvent.click(rowCheckbox);
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '确认永久删除（1 道）' }));

    // 首片请求挂起期间：行复选框、详情单删、一键组卷、出练习卷、全选框全部禁用
    await waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0].length).toBe(200);
    expect(screen.getByRole('checkbox', { name: '选择错题 全年级高频压轴题' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '删除错题' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '一键组卷' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '出练习卷' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: '全选当前列表' })).toBeDisabled();
    expect(document.activeElement).not.toBe(document.body);

    // 放行首片后自动发第二片（5 条），累计完成 205 条
    resolveFirstChunk({ updated: 200 });
    await waitFor(() =>
      expect(screen.getByText(/删除错题 · 已完成 1\/1 · 成功 1 · 失败 0/)).toBeInTheDocument(),
    );
    expect(calls.length).toBe(2);
    expect(calls[1].length).toBe(5);
    expect(calls.every((chunk) => chunk.length <= 200)).toBe(true);
  });
});
