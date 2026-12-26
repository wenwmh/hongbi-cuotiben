import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RouterProvider } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { useSubmitLock } from '@/lib/useSubmitLock';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listUsers: vi.fn(),
  createUser: vi.fn(),
  updateUser: vi.fn(),
  listProviders: vi.fn(),
  listPromptTemplates: vi.fn(),
  listBatches: vi.fn(),
  getBatch: vi.fn(),
  getBatchStats: vi.fn(),
  updateBatch: vi.fn(),
  updateBatchDraftStandard: vi.fn(),
  listClasses: vi.fn(),
  createClass: vi.fn(),
  listClassStudents: vi.fn(),
  addClassStudents: vi.fn(),
  listPapers: vi.fn(),
  getSubmission: vi.fn(),
  createQuestionResult: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
  deleteMistake: vi.fn(),
  deleteTopic: vi.fn(),
  createMistake: vi.fn(),
  submissionPageUrl: (id: string, page: number) => `/api/submissions/${id}/pages/${page}`,
  paperPageUrl: (id: string, page: number) => `/api/papers/${id}/pages/${page}`,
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

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const TEACHER_USER = {
  id: 'u1',
  username: 'teacher1',
  role: 'teacher' as const,
  disabled: false,
  prefs: {
    locale: 'zh-CN',
    defaultHighRes: true,
    defaultSolveBeforeGrade: true,
    defaultRecheckMode: 'smart' as const,
  },
  createdAt: '2026-04-01T00:00:00.000Z',
};

const ADMIN_USER = {
  id: 'u-admin',
  username: 'admin1',
  role: 'admin' as const,
  disabled: false,
  prefs: { locale: 'zh-CN' },
  createdAt: '2026-04-01T00:00:00.000Z',
};

describe('全站弹窗统一契约、useSubmitLock 与 ConfirmDialog 回归测试', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue(TEACHER_USER);
    mockApi.listProviders.mockResolvedValue([]);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.listTopics.mockResolvedValue([]);
    mockApi.listMistakes.mockResolvedValue([]);
    mockApi.listClassStudents.mockResolvedValue([]);
    mockApi.getBatchStats.mockResolvedValue([]);
  });

  it('useSubmitLock：同一帧连续点击只执行一次，异步 finally / 手动 release 后自动解锁', async () => {
    const firstCall = deferred<string>();
    const asyncSpy = vi.fn().mockReturnValueOnce(firstCall.promise).mockResolvedValueOnce('second-ok');
    const syncSpy = vi.fn();

    function Harness() {
      const asyncLock = useSubmitLock();
      const syncLock = useSubmitLock();
      return (
        <div>
          <span data-testid="async-state">{asyncLock.locked ? 'locked' : 'idle'}</span>
          <button type="button" onClick={() => void asyncLock.run(() => asyncSpy())}>
            async-submit
          </button>
          <span data-testid="sync-state">{syncLock.locked ? 'locked' : 'idle'}</span>
          <button type="button" onClick={() => syncLock.trigger(() => syncSpy())}>
            sync-submit
          </button>
          <button type="button" onClick={() => syncLock.release()}>
            sync-release
          </button>
        </div>
      );
    }

    render(<Harness />);

    // 同一帧内双击 async-submit，仅触发一次
    const asyncBtn = screen.getByRole('button', { name: 'async-submit' });
    fireEvent.click(asyncBtn);
    fireEvent.click(asyncBtn);
    expect(asyncSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('async-state')).toHaveTextContent('locked');

    await act(async () => {
      firstCall.resolve('ok');
      await firstCall.promise;
    });
    expect(screen.getByTestId('async-state')).toHaveTextContent('idle');

    // 解锁后可再次提交
    fireEvent.click(asyncBtn);
    await waitFor(() => expect(asyncSpy).toHaveBeenCalledTimes(2));

    // trigger 同帧双击拦截，release 后重新可用
    const syncBtn = screen.getByRole('button', { name: 'sync-submit' });
    fireEvent.click(syncBtn);
    fireEvent.click(syncBtn);
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('sync-state')).toHaveTextContent('locked');

    fireEvent.click(screen.getByRole('button', { name: 'sync-release' }));
    expect(screen.getByTestId('sync-state')).toHaveTextContent('idle');
    fireEvent.click(syncBtn);
    expect(syncSpy).toHaveBeenCalledTimes(2);
  });

  it('ConfirmDialog：具备固定头尾 + 独立内滚正文结构，loading 防 Esc 关闭且保留长错误提示', () => {
    const onConfirm = vi.fn();
    let currentOpen = true;
    const handleOpenChange = (next: boolean) => {
      currentOpen = next;
    };
    const renderConfirm = (loading: boolean, open = currentOpen) => (
      <ConfirmDialog
        open={open}
        onOpenChange={handleOpenChange}
        title="确认删除高危数据"
        description="此操作不可恢复。"
        confirmLabel="确认删除"
        loading={loading}
        error="服务端返回 500：数据库外键约束冲突，请稍后重试。"
        onConfirm={onConfirm}
      >
        <p>第一段长说明</p>
        <p>第二段长说明</p>
      </ConfirmDialog>
    );

    const { rerender } = render(renderConfirm(true));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.className).toContain('overflow-hidden');

    const header = dialog.querySelector('[data-slot="confirm-dialog-header"]') as HTMLElement;
    const body = dialog.querySelector('[data-slot="confirm-dialog-body"]') as HTMLElement;
    const footer = dialog.querySelector('[data-slot="confirm-dialog-footer"]') as HTMLElement;
    expect(header).not.toBeNull();
    expect(body).not.toBeNull();
    expect(footer).not.toBeNull();
    expect(header.className).toContain('shrink-0');
    expect(body.className).toContain('min-h-0');
    expect(body.className).toContain('flex-1');
    expect(body.className).toContain('overflow-y-auto');
    expect(body.className).toContain('overscroll-contain');
    expect(footer.className).toContain('shrink-0');

    // 错误提示常驻正文且具备 role="alert"
    expect(within(body).getByRole('alert')).toHaveTextContent('服务端返回 500');

    // loading 期间按 Esc 不会关闭对话框
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(currentOpen).toBe(true);
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();

    // 取消加载后按 Esc 可正常触发关闭
    rerender(renderConfirm(false, true));
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
    expect(currentOpen).toBe(false);
    rerender(renderConfirm(false, currentOpen));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('ClassesPage：新建班级与批量录入弹窗支持行内报错聚焦、同帧双击锁与 500 保留草稿重试', async () => {
    const pendingCreate = deferred<{ id: string; ownerId: string; name: string; code: string; createdAt: string }>();
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.createClass
      .mockReturnValueOnce(pendingCreate.promise)
      .mockResolvedValueOnce({
        id: 'c-new',
        ownerId: 'u1',
        name: '八年级 5 班',
        code: '654321',
        createdAt: '2026-04-03T00:00:00.000Z',
      });

    renderAt('/classes');
    fireEvent.click(await screen.findByRole('button', { name: '新建首个班级' }));
    const dialog = await screen.findByRole('dialog');
    const footer = dialog.querySelector('[data-slot="dialog-footer"]') as HTMLElement;
    expect(footer).not.toBeNull();

    // 空标题提交 -> 行内报错 + 聚焦输入框
    fireEvent.click(within(footer).getByRole('button', { name: '创建班级' }));
    const nameInput = within(dialog).getByLabelText(/班级名称/) as HTMLInputElement;
    expect(within(dialog).getByRole('alert')).toHaveTextContent('请填写班级名称');
    expect(nameInput).toHaveAttribute('aria-invalid', 'true');
    await waitFor(() => expect(document.activeElement).toBe(nameInput));

    // 填写后同帧双击 -> 仅发一次请求，失败后底栏报错并保留草稿
    fireEvent.change(nameInput, { target: { value: '八年级 5 班' } });
    const submitBtn = within(footer).getByRole('button', { name: '创建班级' });
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);
    await waitFor(() => expect(mockApi.createClass).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockApi.createClass).toHaveBeenCalledTimes(1);

    await act(async () => {
      pendingCreate.reject(new Error('班级名称已存在'));
      await pendingCreate.promise.catch(() => {});
    });
    expect(within(footer).getByRole('alert')).toHaveTextContent('班级名称已存在');
    expect(nameInput.value).toBe('八年级 5 班');

    fireEvent.click(within(footer).getByRole('button', { name: '创建班级' }));
    await waitFor(() => expect(mockApi.createClass).toHaveBeenCalledTimes(2));
  });

  it('SettingsPage 管理员模式：新建账号与重置密码弹窗具备行内字段报错聚焦、防重提与 500 错误常驻', async () => {
    mockApi.me.mockResolvedValue(ADMIN_USER);
    mockApi.listUsers.mockResolvedValue([
      ADMIN_USER,
      { ...TEACHER_USER, stats: { batches: 1, submissions: 2, mistakes: 3, totalTokens: 100, estimatedCostUsd: 0 } },
    ]);
    const pendingCreate = deferred<typeof TEACHER_USER>();
    mockApi.createUser.mockReturnValueOnce(pendingCreate.promise);
    mockApi.updateUser.mockRejectedValueOnce(new Error('密码策略拒绝'));

    renderAt('/admin/users');
    fireEvent.click(await screen.findByRole('button', { name: '新建账号' }));
    const createDialog = await screen.findByRole('dialog');
    const createFooter = createDialog.querySelector('[data-slot="dialog-footer"]') as HTMLElement;

    // 非法用户名 & 短密码 -> 行内字段级报错并聚焦首个错误字段（用户名）
    const usernameInput = within(createDialog).getByLabelText(/用户名/) as HTMLInputElement;
    const passwordInput = within(createDialog).getByLabelText(/初始密码/) as HTMLInputElement;
    fireEvent.change(usernameInput, { target: { value: 'a' } });
    fireEvent.change(passwordInput, { target: { value: 'short' } });
    fireEvent.click(within(createFooter).getByRole('button', { name: '创建账号' }));

    const alerts = within(createDialog).getAllByRole('alert');
    expect(alerts.length).toBe(2);
    expect(usernameInput).toHaveAttribute('aria-invalid', 'true');
    expect(passwordInput).toHaveAttribute('aria-invalid', 'true');
    await waitFor(() => expect(document.activeElement).toBe(usernameInput));

    // 修正后同帧双击仅提交一次，失败后错误常驻底栏且草稿保留
    fireEvent.change(usernameInput, { target: { value: 'teacher_new' } });
    fireEvent.change(passwordInput, { target: { value: 'StrongPass123456' } });
    const createSubmit = within(createFooter).getByRole('button', { name: '创建账号' });
    fireEvent.click(createSubmit);
    fireEvent.click(createSubmit);
    await waitFor(() => expect(mockApi.createUser).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockApi.createUser).toHaveBeenCalledTimes(1);

    await act(async () => {
      pendingCreate.reject(new Error('用户名已被占用'));
      await pendingCreate.promise.catch(() => {});
    });
    expect(within(createFooter).getByRole('alert')).toHaveTextContent('用户名已被占用');
    expect(usernameInput.value).toBe('teacher_new');

    fireEvent.click(within(createFooter).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    // 重置密码弹窗：短密码行内报错 + 聚焦，500 保留底栏错误
    const resetBtns = screen.getAllByRole('button', { name: '重置密码' });
    fireEvent.click(resetBtns[1]);
    const resetDialog = await screen.findByRole('dialog');
    const resetFooter = resetDialog.querySelector('[data-slot="dialog-footer"]') as HTMLElement;
    const resetInput = within(resetDialog).getByLabelText(/新密码/) as HTMLInputElement;
    fireEvent.change(resetInput, { target: { value: '123' } });
    fireEvent.click(within(resetFooter).getByRole('button', { name: '确认重置' }));
    expect(within(resetDialog).getByRole('alert')).toHaveTextContent('新密码长度必须为 12–256 位');
    await waitFor(() => expect(document.activeElement).toBe(resetInput));

    fireEvent.change(resetInput, { target: { value: 'ValidResetPass1234' } });
    fireEvent.click(within(resetFooter).getByRole('button', { name: '确认重置' }));
    expect(await within(resetFooter).findByRole('alert')).toHaveTextContent('密码策略拒绝');
  });
});
