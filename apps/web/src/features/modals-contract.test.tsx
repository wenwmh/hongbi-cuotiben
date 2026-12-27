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

  it('BatchDetailPage：共享草稿标准弹窗无双层滚动条、固定底栏、行内校验聚焦、防重提与 500 保留草稿重试', async () => {
    const pendingSave = deferred<unknown>();
    mockApi.getBatch.mockResolvedValue({
      id: 'b-draft',
      ownerId: 'u1',
      title: '八年级期中定锚批次',
      classId: null,
      paperId: null,
      paper: null,
      providerId: null,
      promptTemplateId: null,
      highRes: true,
      solveBeforeGrade: true,
      recheckMode: 'smart',
      instructions: '',
      referenceText: '',
      referenceFiles: [],
      published: false,
      showAnswers: false,
      aiSummary: null,
      draftStandard: {
        status: 'ready',
        sourceSubmissionId: 's1',
        sourceLabel: '张三',
        model: 'gpt-5',
        error: null,
        updatedAt: '2026-04-03T01:00:00.000Z',
        questions: [
          {
            no: '19',
            kind: 'written',
            maxScore: 8,
            stemLatex: '解方程 $x^2-5x+6=0$',
            answerLatex: '$x_1=2, x_2=3$',
            analysisLatex: '十字相乘分解',
            rubric: [{ id: 'r-1', step: '因式分解', points: 4, rule: '' }],
          },
        ],
      },
      submissions: [],
      createdAt: '2026-04-03T00:00:00.000Z',
    });
    mockApi.updateBatchDraftStandard
      .mockReturnValueOnce(pendingSave.promise)
      .mockResolvedValueOnce({ status: 'ready' });

    renderAt('/batches/b-draft');
    fireEvent.click(await screen.findByRole('button', { name: /查看 \/ 编辑草稿标准/ }));
    const dialog = await screen.findByRole('dialog');

    // 1. 固定底栏存在，且内部不存在 max-h-[65vh] 或嵌套 overflow-y-auto
    const footer = dialog.querySelector('[data-slot="dialog-footer"]') as HTMLElement;
    expect(footer).not.toBeNull();
    expect(within(footer).getByRole('button', { name: '保存草稿标准' })).toBeInTheDocument();
    const form = dialog.querySelector('#batch-draft-standard-form') as HTMLElement;
    expect(form).not.toBeNull();
    expect(form.className).not.toContain('max-h-[65vh]');
    expect(form.className).not.toContain('overflow-y-auto');
    expect(form.querySelector('.overflow-y-auto')).toBeNull();

    // 2. 清空满分触发字段级行内报错并自动聚焦首个错误字段
    const maxInput = within(dialog).getByLabelText('草稿题 1 满分') as HTMLInputElement;
    fireEvent.change(maxInput, { target: { value: '' } });
    fireEvent.click(within(footer).getByRole('button', { name: '保存草稿标准' }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/满分不能为空/);
    expect(maxInput).toHaveAttribute('aria-invalid', 'true');
    await waitFor(() => expect(document.activeElement).toBe(maxInput));
    expect(mockApi.updateBatchDraftStandard).not.toHaveBeenCalled();

    // 3. 修改草稿后同帧双击：仅发 1 次请求，且 pending 期间 Esc 无法误关
    fireEvent.change(maxInput, { target: { value: '10' } });
    const answerInput = within(dialog).getByLabelText('草稿题 1 标准答案') as HTMLTextAreaElement;
    fireEvent.change(answerInput, { target: { value: '$x=2$ 或 $x=3$（教师修订）' } });
    const saveBtn = within(footer).getByRole('button', { name: '保存草稿标准' });
    fireEvent.click(saveBtn);
    fireEvent.click(saveBtn);
    await waitFor(() => expect(mockApi.updateBatchDraftStandard).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockApi.updateBatchDraftStandard).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // 4. 服务端 500 报错常驻底栏 DialogActionBar，草稿不丢失，原地重试成功
    await act(async () => {
      pendingSave.reject(new Error('草稿版本冲突，请重试'));
      await pendingSave.promise.catch(() => {});
    });
    expect(within(footer).getByRole('alert')).toHaveTextContent('草稿版本冲突，请重试');
    expect(answerInput.value).toBe('$x=2$ 或 $x=3$（教师修订）');

    fireEvent.click(within(footer).getByRole('button', { name: '保存草稿标准' }));
    await waitFor(() => expect(mockApi.updateBatchDraftStandard).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('MistakesPage：单条删除错题与删除专题统一走 ConfirmDialog（alertdialog），失败常驻行内报错', async () => {
    mockApi.listTopics.mockResolvedValue([
      { id: 't1', ownerId: 'u1', title: '二次函数', createdAt: '2026-04-01T00:00:00.000Z' },
    ]);
    mockApi.listMistakes.mockResolvedValue([
      {
        id: 'm1',
        ownerId: 'u1',
        title: '二次函数顶点公式易错题',
        stemLatex: '求 $y=x^2-4x+3$ 顶点',
        studentWrongLatex: '$(2, 1)$',
        analysisLatex: '配方符号错误',
        figureSvg: null,
        topicIds: ['t1'],
        favorite: false,
        mastered: false,
        paperQuestionId: null,
        corrections: [],
        similarItems: [],
        createdAt: '2026-04-02T00:00:00.000Z',
        updatedAt: '2026-04-02T00:00:00.000Z',
      },
    ]);
    mockApi.deleteMistake
      .mockRejectedValueOnce(new Error('删除失败：服务繁忙'))
      .mockResolvedValueOnce(undefined);
    mockApi.deleteTopic.mockResolvedValueOnce(undefined);

    renderAt('/mistakes');
    expect((await screen.findAllByText('二次函数顶点公式易错题')).length).toBeGreaterThan(0);

    // 1. 删除单条错题 -> 必须弹出 alertdialog（ConfirmDialog）而非普通 dialog
    fireEvent.click(screen.getByRole('button', { name: '删除错题' }));
    const mistakeAlert = await screen.findByRole('alertdialog');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(within(mistakeAlert).getByText(/确认永久删除错题/)).toBeInTheDocument();

    // 首次删除失败，错误保留在 ConfirmDialog 内，再点可重试成功
    fireEvent.click(within(mistakeAlert).getByRole('button', { name: '确认删除' }));
    expect(await within(mistakeAlert).findByRole('alert')).toHaveTextContent('删除失败：服务繁忙');
    fireEvent.click(within(mistakeAlert).getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(mockApi.deleteMistake).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());

    // 2. 删除专题 -> 未选中态不渲染隐形删除按钮；选中专题后清晰呈现可见删除按钮并走 alertdialog
    expect(screen.queryByRole('button', { name: '删除专题 二次函数' })).toBeNull();
    const listPane = document.querySelector('[data-slot="mistakes-list-pane"]') as HTMLElement;
    fireEvent.click(within(listPane).getByRole('button', { name: '二次函数' }));
    fireEvent.click(screen.getByRole('button', { name: '删除专题 二次函数' }));
    const topicAlert = await screen.findByRole('alertdialog');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(within(topicAlert).getByText(/确认删除专题「二次函数」/)).toBeInTheDocument();
    fireEvent.click(within(topicAlert).getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(mockApi.deleteTopic).toHaveBeenCalledWith('t1'));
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

  it('SubmissionGradePage：顶栏对齐「6 秒可撤销」且补漏题弹窗具备行内校验聚焦与同帧防重提', async () => {
    const pendingAdd = deferred<unknown>();
    mockApi.getBatch.mockResolvedValue({
      id: 'b1',
      ownerId: 'u1',
      title: '期中数学批改',
      classId: null,
      paperId: null,
      paper: null,
      providerId: null,
      promptTemplateId: null,
      highRes: false,
      solveBeforeGrade: false,
      recheckMode: 'off',
      instructions: '',
      referenceText: '',
      referenceFiles: [],
      published: false,
      showAnswers: false,
      aiSummary: null,
      draftStandard: null,
      submissions: [{ id: 's1', label: '张三', status: 'done', needsReviewCount: 0 }],
      createdAt: '2026-04-01T00:00:00.000Z',
    });
    mockApi.getSubmission.mockResolvedValue({
      id: 's1',
      batchId: 'b1',
      label: '张三',
      studentId: null,
      status: 'done',
      pageCount: 2,
      totalScore: 5,
      maxScore: 5,
      error: null,
      errorDiagnostic: null,
      results: [
        {
          id: 'r1',
          questionNo: '1',
          page: 1,
          pages: [1],
          verdict: 'correct',
          status: 'ok',
          score: 5,
          maxScore: 5,
          comment: '正确',
          studentAnswerLatex: 'A',
          studentSteps: [],
          stepScores: [],
          stepScoresOverridden: false,
          teacherOverridden: false,
          errorTags: [],
          recheck: null,
          aiMeta: null,
          paperQuestion: null,
        },
      ],
      createdAt: '2026-04-01T00:00:00.000Z',
    });
    mockApi.createQuestionResult
      .mockReturnValueOnce(pendingAdd.promise)
      .mockResolvedValueOnce({ id: 'r2', questionNo: '21', page: 1 });

    renderAt('/batches/b1/submissions/s1');
    expect(await screen.findByText('第 1 题')).toBeInTheDocument();
    // 顶栏净化为极简一行文档条，快捷键提示收纳在 ? 弹窗且对齐「6 秒可撤销」
    expect(screen.queryByText(/点「满分/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '快捷键速查' }));
    const helpDialog = await screen.findByRole('dialog');
    expect(within(helpDialog).getAllByText(/支持 6 秒撤销/).length).toBeGreaterThanOrEqual(2);
    expect(within(helpDialog).queryByText(/3 秒/)).toBeNull();
    fireEvent.keyDown(helpDialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: '补漏题' }));
    const dialog = await screen.findByRole('dialog');
    const footer = dialog.querySelector('[data-slot="dialog-footer"]') as HTMLElement;
    expect(footer).not.toBeNull();

    // 空题号提交 -> 行内报错 + 自动聚焦题号框
    fireEvent.click(within(footer).getByRole('button', { name: /补录/ }));
    const noInput = within(dialog).getByLabelText(/题号/) as HTMLInputElement;
    expect(within(dialog).getByRole('alert')).toHaveTextContent('请填写题号');
    expect(noInput).toHaveAttribute('aria-invalid', 'true');
    await waitFor(() => expect(document.activeElement).toBe(noInput));

    // 填写后同帧双击仅提交一次
    fireEvent.change(noInput, { target: { value: '21' } });
    const submitBtn = within(footer).getByRole('button', { name: /补录/ });
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);
    await waitFor(() => expect(mockApi.createQuestionResult).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockApi.createQuestionResult).toHaveBeenCalledTimes(1);

    await act(async () => {
      pendingAdd.reject(new Error('题号 21 已存在'));
      await pendingAdd.promise.catch(() => {});
    });
    expect(within(footer).getByRole('alert')).toHaveTextContent('题号 21 已存在');
    expect(noInput.value).toBe('21');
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

  it('BatchesPage：首屏零外露工程胶囊，新建弹窗折叠高级策略文案与教师语言保持一致', async () => {
    renderAt('/batches');
    expect(await screen.findByRole('heading', { name: '作业与阅卷' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '调整口径 / 高清' })).toBeNull();
    expect(screen.queryByText(/2400px/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '新建作业 / 阅卷' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /本次批改 ·/ }));
    expect(within(dialog).getByRole('checkbox', { name: '高清原卷识别' })).toBeChecked();
    expect(within(dialog).getByRole('checkbox', { name: '先独立求解，再统一评分' })).toBeChecked();
    expect(within(dialog).getByRole('checkbox', { name: '高分题与存疑题自动复核' })).toBeChecked();
  });
});
