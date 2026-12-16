import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { AppProviders } from '@/app/providers';
import { ApiError } from '@/lib/api';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listClasses: vi.fn(),
  listClassStudents: vi.fn(),
  getClassStudentMistakes: vi.fn(),
}));

const mockAssignmentsApi = vi.hoisted(() => ({
  removeClassStudent: vi.fn(),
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

import { ClassesPage } from './ClassesPage';

const STUDENTS = [
  { id: 'stu-1', username: 'chen_mo', role: 'student' as const, prefs: {}, createdAt: '2026-04-01T08:00:00Z' },
  { id: 'stu-2', username: 'lin_yue', role: 'student' as const, prefs: {}, createdAt: '2026-04-02T08:00:00Z' },
  { id: 'stu-3', username: 'zhao_xin', role: 'student' as const, prefs: {}, createdAt: '2026-04-03T08:00:00Z' },
];

function renderClasses(initialUrl = '/classes') {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createMemoryRouter([{ path: '/classes', element: <ClassesPage /> }], {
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
    id: 'u-teacher',
    username: 'teacher_a',
    role: 'teacher',
    prefs: {},
    createdAt: '2026-04-01T00:00:00Z',
  });
  mockApi.listClasses.mockResolvedValue([
    { id: 'c1', ownerId: 'u-teacher', name: '八年级 3 班', code: '382914', createdAt: '2026-04-01T00:00:00Z' },
  ]);
  mockApi.listClassStudents.mockResolvedValue(STUDENTS);
  mockAssignmentsApi.removeClassStudent.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
});

describe('ClassesPage 花名册批量移出学生管理', () => {
  it('支持多选/半选、跨筛选自动清空、影响确认、取消恢复焦点、部分失败保留与一键重试', async () => {
    const remaining = new Set(['stu-1', 'stu-2', 'stu-3']);
    let failLinYue = true;

    mockApi.listClassStudents.mockImplementation(async () =>
      STUDENTS.filter((s) => remaining.has(s.id)),
    );
    mockAssignmentsApi.removeClassStudent.mockImplementation(async (_classId: string, studentId: string) => {
      if (studentId === 'stu-2' && failLinYue) {
        throw new ApiError(500, '网络抖动，移出 lin_yue 失败');
      }
      remaining.delete(studentId);
    });

    renderClasses();
    expect(await screen.findByText('chen_mo')).toBeInTheDocument();

    // 全选后输入筛选词 -> 自动清空跨筛选已选项
    const selectAll = screen.getByRole('checkbox', { name: '全选当前花名册' });
    fireEvent.click(selectAll);
    expect(screen.getByRole('button', { name: '批量移出班级（3）' })).toBeInTheDocument();

    const searchInput = screen.getByLabelText('筛选班级学生');
    fireEvent.change(searchInput, { target: { value: 'chen' } });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '批量移出班级' })).toBeDisabled(),
    );

    // 清空筛选，勾选 2 名学生 -> 半选 indeterminate
    fireEvent.change(searchInput, { target: { value: '' } });
    expect(await screen.findByText('lin_yue')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: '选择学生 chen_mo' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '选择学生 lin_yue' }));
    expect(selectAll).toHaveAttribute('data-state', 'indeterminate');

    // 打开批量移出确认弹窗，核对影响文案；取消后恢复焦点至触发按钮
    const bulkRemoveBtn = screen.getByRole('button', { name: '批量移出班级（2）' });
    fireEvent.click(bulkRemoveBtn);
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('确认将选中的 2 名学生移出「八年级 3 班」？')).toBeInTheDocument();
    expect(
      within(dialog).getByText(/移出后该生不再收到本班新作业，其历史已交答卷与个人错题记录不受影响/),
    ).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(bulkRemoveBtn));

    // 确认移出：chen_mo 即时移出，lin_yue 失败保留原因与选中状态，一键重试成功
    fireEvent.click(bulkRemoveBtn);
    const dialog2 = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog2).getByRole('button', { name: '确认移出（2 人）' }));

    await waitFor(() =>
      expect(screen.getByText(/移出班级 · 已完成 2\/2 · 成功 1 · 失败 1/)).toBeInTheDocument(),
    );
    expect(screen.getByText(/网络抖动，移出 lin_yue 失败/)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: '选择学生 chen_mo' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: '选择学生 lin_yue' })).toHaveAttribute(
      'data-state',
      'checked',
    );

    failLinYue = false;
    fireEvent.click(screen.getByRole('button', { name: '重试失败项（1）' }));
    await waitFor(() =>
      expect(screen.getByText(/移出班级 · 已完成 1\/1 · 成功 1 · 失败 0/)).toBeInTheDocument(),
    );
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: '选择学生 lin_yue' })).toBeNull());
    expect(screen.getByText('zhao_xin')).toBeInTheDocument();
  });

  it('切班加载期彻底隔离旧班花名册并自动关闭单人移出弹窗，杜绝跨班误移出', async () => {
    const classAStudents = [
      { id: 'stu-a1', username: 'alice_a', role: 'student' as const, prefs: {}, createdAt: '2026-04-01T08:00:00Z' },
    ];
    const classBStudents = [
      { id: 'stu-b1', username: 'bob_b', role: 'student' as const, prefs: {}, createdAt: '2026-04-02T08:00:00Z' },
    ];
    let resolveClassB!: (rows: typeof classBStudents) => void;
    const classBPending = new Promise<typeof classBStudents>((resolve) => {
      resolveClassB = resolve;
    });

    mockApi.listClasses.mockResolvedValue([
      { id: 'c-a', ownerId: 'u-teacher', name: '八年级 1 班', code: '111111', createdAt: '2026-04-01T00:00:00Z' },
      { id: 'c-b', ownerId: 'u-teacher', name: '八年级 2 班', code: '222222', createdAt: '2026-04-02T00:00:00Z' },
    ]);
    mockApi.listClassStudents.mockImplementation(async (classId: string) => {
      if (classId === 'c-a') return classAStudents;
      return classBPending;
    });

    const { router } = renderClasses('/classes?classId=c-a');
    expect(await screen.findByText('alice_a')).toBeInTheDocument();

    // 在 A 班勾选并打开单人移出弹窗（标题展示班级名）
    fireEvent.click(screen.getByRole('checkbox', { name: '选择学生 alice_a' }));
    expect(screen.getByRole('button', { name: '批量移出班级（1）' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '移出班级 alice_a' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('确认将「alice_a」移出班级「八年级 1 班」？')).toBeInTheDocument();

    // 路由切往 B 班（模拟浏览器前进/后退或切班），此时 B 班花名册请求尚未返回
    await router.navigate('/classes?classId=c-b');

    // 单人弹窗必须立即关闭，且不展示任何 A 班学生占位数据或 A 班批量计数
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.queryByText('alice_a')).toBeNull();
    expect(screen.queryByRole('checkbox', { name: '选择学生 alice_a' })).toBeNull();
    expect(screen.queryByRole('button', { name: /批量移出班级/ })).toBeNull();
    expect(mockAssignmentsApi.removeClassStudent).not.toHaveBeenCalled();

    // B 班数据返回后，仅呈现 B 班花名册且已选为 0
    resolveClassB(classBStudents);
    expect(await screen.findByText('bob_b')).toBeInTheDocument();
    expect(screen.queryByText('alice_a')).toBeNull();
    expect(screen.getByRole('button', { name: '批量移出班级' })).toBeDisabled();
  });

  it('全部失败时弹出错误提示，且确认移出后焦点归还至进度条而非 document.body', async () => {
    mockAssignmentsApi.removeClassStudent.mockRejectedValue(new ApiError(500, '服务暂时不可用'));

    renderClasses();
    expect(await screen.findByText('chen_mo')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('checkbox', { name: '选择学生 chen_mo' }));
    fireEvent.click(screen.getByRole('button', { name: '批量移出班级（1）' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '确认移出（1 人）' }));

    await waitFor(() =>
      expect(screen.getByText(/移出班级 · 已完成 1\/1 · 成功 0 · 失败 1/)).toBeInTheDocument(),
    );
    expect(screen.getByText('1 名学生移出失败，可查看原因并重试')).toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
  });
});
