import { QueryClient } from '@tanstack/react-query';
import { act, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '@/app/AppShell';
import { AppProviders } from '@/app/providers';
import { ApiError, type CreateSubmissionUploadInput } from '@/lib/api';
import { PapersPage } from '@/features/papers/PapersPage';
import { BatchesPage } from './BatchesPage';

configure({ asyncUtilTimeout: 5000 });

const api = vi.hoisted(() => ({
  getBatch: vi.fn(), getPaper: vi.fn(), me: vi.fn(), listBatchSummaries: vi.fn(), listClasses: vi.fn(), listClassStudents: vi.fn(),
  listPaperSummaries: vi.fn(), listPapers: vi.fn(), listPoolQuestions: vi.fn(),
  listProviders: vi.fn(), listPromptTemplates: vi.fn(), createBatch: vi.fn(), createSubmission: vi.fn(),
  getSubmission: vi.fn(), runSubmission: vi.fn(),
}));
const assignmentsApi = vi.hoisted(() => ({
  createAssignment: vi.fn(), listAssignments: vi.fn(), getAssignment: vi.fn(), gradeAssignment: vi.fn(), returnAssignment: vi.fn(),
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return { ...actual, api: { ...actual.api, ...api } };
});
vi.mock('@/lib/assignmentsApi', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/assignmentsApi')>(), assignmentsApi,
}));

function desk(url = '/batches', client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const router = createMemoryRouter([{
    element: <AppShell />,
    children: [
      { path: '/batches', element: <BatchesPage /> },
      { path: '/papers', element: <PapersPage /> },
      { path: '*', element: <div>目标页面</div> },
    ],
  }], { initialEntries: [url] });
  render(<AppProviders client={client}><RouterProvider router={router} /></AppProviders>);
  return router;
}

const createdAt = '2026-10-01T00:00:00Z';
function batch(id: string, counts = {}) {
  return { id, title: `测验 ${id}`, createdAt, classId: null, paperId: null,
    counts: { total: 1, done: 1, failed: 0, needsReview: 0, running: 0, ...counts } };
}
function assignment(id: string, counts = {}, dueInHours = 48) {
  return {
    id, batchId: `b-${id}`, title: `作业 ${id}`, className: '一班', classId: 'c1', status: 'open', createdAt,
    dueAt: new Date(Date.now() + dueInHours * 3600_000).toISOString(),
    counts: { studentCount: 3, submittedCount: 1, gradingCount: 0, gradedCount: 1, needsReviewCount: 0, returnedCount: 1, ...counts },
  };
}
const pdf = (name: string) => new File(['%PDF-1.4'], `${name}.pdf`, { type: 'application/pdf' });
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const drop = (...files: File[]) => fireEvent.drop(document.body, { dataTransfer: { files, types: ['Files'] } });

async function createClassAnswers(files: File[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = desk('/batches?classId=c1', client);
  await screen.findByText('暂无待复核答卷');
  drop(...files);
  const intent = await screen.findByRole('dialog', { name: /同一位学生的多页答卷/ });
  fireEvent.click(within(intent).getByRole('button', { name: '批全班答卷' }));
  fireEvent.change(await screen.findByLabelText(/任务标题/), { target: { value: '课堂小测' } });
  fireEvent.click(button('创建并核对答卷'));
  await screen.findByRole('dialog', { name: '确认全班答卷' });
  return { client, router };
}

async function openClassAnswers(files = [pdf('小明'), pdf('小红')]) {
  const context = await createClassAnswers(files);
  await waitFor(() => expect(button(`提交批改（${files.length} 份）`)).toBeEnabled());
  return context;
}

async function chooseStudent(number: number, name: string) {
  fireEvent.keyDown(binding(number), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name }));
}
const binding = (number: number) => screen.getByLabelText(`第 ${number} 份答卷对应学生`);

beforeEach(() => {
  vi.resetAllMocks();
  api.me.mockResolvedValue({ id: 'teacher', username: '张老师', role: 'teacher', prefs: {} });
  api.listClasses.mockResolvedValue(['一班', '二班'].map((name, index) => ({
    id: `c${index + 1}`, ownerId: 'teacher', name, code: `10000${index}`,
  })));
  api.listClassStudents.mockResolvedValue([{ id: 's1', username: '小明' }, { id: 's2', username: '小红' }]);
  api.listPaperSummaries.mockResolvedValue([{ id: 'p1', title: '几何测验', ownerId: 'teacher', status: 'done' }]);
  api.listProviders.mockResolvedValue([]);
  api.listPapers.mockResolvedValue([]);
  api.listPromptTemplates.mockResolvedValue([]);
  api.listBatchSummaries.mockResolvedValue([]);
  api.getBatch.mockImplementation(async (id) => ({ id, submissions: [] }));
  assignmentsApi.listAssignments.mockResolvedValue([]);
  api.createBatch.mockResolvedValue({ id: 'created', title: '课堂小测' });
  api.createSubmission.mockResolvedValue({ id: 'answer', status: 'queued' });
});

afterEach(() => vi.unstubAllGlobals());

describe('教师首页按教学任务创建', () => {
  it('顶栏仅汇总列表数据，切换与清除班级保留当前报告路径及筛选', async () => {
    api.listBatchSummaries.mockResolvedValue([
      { ...batch('first', { needsReview: 3 }), classId: 'c1' },
      { ...batch('second', { needsReview: 2 }), classId: 'c2' },
    ]);
    const router = desk('/mistakes?view=report&tab=stats&studentId=s1&batchId=b1&q=测验');
    await screen.findByRole('link', { name: '人工复核台 待复核答卷 5 份' });
    for (const [label, count] of [['二班', 2], ['全部班级', 5]] as const) {
      fireEvent.keyDown(button('切换班级'), { key: 'Enter' });
      fireEvent.click(await screen.findByRole('menuitem', { name: label }));
      const badge = `待复核答卷 ${count} 份`;
      const review = await screen.findByRole('link', { name: '人工复核台 ' + badge });
      expect(within(review).getByTitle(badge)).toHaveTextContent(String(count));
      expect(review).toHaveAttribute('href', label === '二班' ? '/batches/second/review?classId=c2' : '/batches/first/review');
      const location = router.state.location;
      expect(location.pathname).toBe('/mistakes');
      const params = new URLSearchParams(location.search);
      expect(params.get('classId')).toBe(label === '二班' ? 'c2' : null);
      expect([params.get('view'), params.get('tab'), params.get('q')]).toEqual(['report', 'stats', '测验']);
      expect(params.has('studentId')).toBe(false);
      expect(params.has('batchId')).toBe(false);
    }
    expect(api.getBatch).not.toHaveBeenCalled();
  });

  // @invariant HB-INV-DESK-QUEUE
  it('案头主导航透传班级，错题默认视图只激活历史错题本', async () => {
    const router = desk('/batches?classId=c1');
    await screen.findByRole('link', { name: '人工复核台 待复核答卷 0 份' });
    const nav = within(screen.getByRole('navigation', { name: '教师端主导航' }));
    expect(nav.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
      '/batches?classId=c1', '/batches?status=review&classId=c1', '/papers?classId=c1',
      '/mistakes?view=report&classId=c1', '/mistakes?view=history&classId=c1',
    ]);
    await act(() => router.navigate('/mistakes?classId=c1&tab=stats&status=review'));
    expect(nav.getByRole('link', { current: 'page' })).toHaveTextContent('历史错题本');
  });

  // @invariant HB-INV-DESK-QUEUE
  it('翻批覆盖全部待复核任务，保留班级上下文且只读取列表摘要', async () => {
    api.listBatchSummaries.mockResolvedValue([
      { ...batch('first', { total: 3, done: 3, needsReview: 3 }), classId: 'c1', title: '周测（试批待复核）' },
      { ...batch('second', { needsReview: 1 }), classId: 'c1' },
      { ...batch('excluded', { needsReview: 1 }), classId: 'c2' },
    ]);
    assignmentsApi.listAssignments.mockResolvedValue([assignment('online', { needsReviewCount: 1 })]);
    desk('/batches?classId=c1');
    await screen.findByText('3 个批次');
    const action = screen.getByRole('link', { name: '开始复核' });
    // @layout-safety 有待核任务时唯一实心主操作为开始复核。
    expect(action).toHaveClass('desk-primary');
    // @layout-safety 新建按钮退为描边，避免双主操作。
    expect(button('新建作业')).toHaveClass('desk-outline');
    expect(screen.getByRole('heading', { name: '周测' })).toBeVisible();
    expect(screen.getByText('一班 · 3 份已批阅 · 3 份待确认')).toBeVisible();
    for (const id of ['second', 'b-online', 'first']) {
      fireEvent.click(button('下一批'));
      expect(action).toHaveAttribute('href', `/batches/${id}/review?classId=c1`);
    }
    fireEvent.click(button('上一批'));
    expect(action).toHaveAttribute('href', '/batches/b-online/review?classId=c1');
    expect(api.getBatch).not.toHaveBeenCalled();
  });

  // @invariant HB-INV-DESK-QUEUE
  it('线下只列出已批完且未发布的班级任务，线上仅计已核清未发还的份数', async () => {
    api.listBatchSummaries.mockResolvedValue([
      { ...batch('ready'), classId: 'c1' },
      { ...batch('sent'), classId: 'c1', published: true },
      { ...batch('partial', { total: 2, running: 1 }), classId: 'c1' },
      batch('free'),
    ]);
    assignmentsApi.listAssignments.mockResolvedValue([assignment('online', {
      submittedCount: 4, gradedCount: 4, returnedCount: 1, needsReviewCount: 1,
    })]);
    desk();
    const outbox = within(screen.getByRole('region', { name: '待发还' }));
    expect(await outbox.findByRole('link', { name: /测验 ready 一班 · 1 份答卷/ })).toHaveAttribute('href', '/batches/ready');
    expect(outbox.getByRole('link', { name: /作业 online 一班 · 2 份答卷/ })).toHaveAttribute('href', '/batches/b-online');
    expect(outbox.getAllByRole('link')).toHaveLength(2);
    expect(screen.getByRole('link', { name: '开始复核' })).toHaveAttribute('href', '/batches/b-online/review');
  });

  it('三项动作直接打开对应表单或文件选择器', async () => {
    desk();
    await screen.findByText('还没有作业或阅卷记录');
    expect(screen.getByText('暂无待复核答卷')).toBeVisible();
    expect(screen.getByText('已处理完毕')).toBeVisible();
    fireEvent.dragEnter(document.body, { dataTransfer: { types: ['Files'] } });
    expect(screen.getByText('松开以添加答卷')).toBeVisible();
    fireEvent.dragLeave(document.body, { dataTransfer: { types: ['Files'] } });
    expect(screen.queryByText('松开以添加答卷')).toBeNull();
    // @layout-safety 没有待核任务时新建按钮恢复实心。
    expect(button('新建作业')).not.toHaveClass('desk-outline');
    expect(screen.queryByRole('group', { name: '教学任务' })).toBeNull();
    fireEvent.click(button('新建作业'));
    const tasks = screen.getByRole('group', { name: '教学任务' });
    expect(within(tasks).getAllByRole('button').map((item) => item.textContent))
      .toEqual(['批一份答卷', '批全班答卷', '布置作业']);
    const picker = vi.spyOn(screen.getByLabelText('选择整套试卷文件'), 'click');
    fireEvent.click(button('批一份答卷'));
    expect(picker).toHaveBeenCalledOnce();
    fireEvent.click(button('批全班答卷'));
    const dialog = await screen.findByRole('dialog', { name: '批全班答卷' });
    expect(within(dialog).getByLabelText(/任务标题/)).toBeInTheDocument();
    expect(within(dialog).queryByLabelText('选择收卷方式')).toBeNull();
    fireEvent.click(button('取消'));
    fireEvent.click(button('新建作业'));
    fireEvent.click(button('布置作业'));
    expect(await screen.findByRole('dialog', { name: '布置作业' })).toHaveTextContent('发布班级作业');
  });

  it('多文件先确认，再往返切换，按学生提交原始文件，第二份失败只重试第二份', async () => {
    const router = desk('/batches?classId=c1');
    await screen.findByText('暂无待复核答卷');
    const files = [pdf('小明'), pdf('小红')];
    drop(...files);
    const intent = await screen.findByRole('dialog', { name: /同一位学生的多页答卷/ });
    fireEvent.click(within(intent).getByRole('button', { name: '批全班答卷' }));
    expect(await screen.findByText('小明.pdf、小红.pdf')).toBeInTheDocument();
    fireEvent.click(button('改为批一份答卷'));
    expect(await screen.findByRole('dialog', { name: /批一份答卷/ })).toHaveTextContent('共 2 个文件');
    fireEvent.click(button('改为批全班答卷'));
    expect(api.createBatch).not.toHaveBeenCalled();
    expect(api.createSubmission).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/任务标题/), { target: { value: '课堂小测' } });
    fireEvent.click(button('创建并核对答卷'));
    await screen.findByRole('dialog', { name: '确认全班答卷' });
    expect(api.createBatch).toHaveBeenCalledWith(expect.objectContaining({ referenceFiles: [], classId: 'c1' }));
    api.createSubmission.mockResolvedValueOnce({ id: 'first', status: 'queued' }).mockRejectedValueOnce(new Error('连接中断'));
    fireEvent.click(await screen.findByRole('button', { name: '提交批改（2 份）' }));
    await screen.findByText('连接中断');
    fireEvent.click(button('提交批改（1 份）'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/batches/created'));
    expect(api.createBatch).toHaveBeenCalledOnce();
    const calls = api.createSubmission.mock.calls.map(([, payload]) => payload);
    expect(calls.map((payload) => payload.studentId)).toEqual(['s1', 's2', 's2']);
    expect(calls[0].files[0].file).toBe(files[0]);
    expect(calls[1].files[0].file).toBe(files[1]);
    expect(calls[2].requestId).toBe(calls[1].requestId);
  });

  it('首份已落库但暂停丢失响应，名单刷新后按原学生确认，再提交修改过的下一份', async () => {
    const files = [pdf('小明'), pdf('小红')];
    const saved = new Map<string, { fingerprint: string; id: string; studentId: string | null }>();
    let finishSecond!: () => void;
    api.createSubmission.mockImplementation(async (_, body: CreateSubmissionUploadInput, { signal }) => {
      const { requestId, studentId, label, files } = body;
      if (!requestId) throw new Error('缺少提交标识');
      const fingerprint = JSON.stringify({ studentId, label, files });
      const existing = saved.get(requestId);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new ApiError(409, '此次提交内容已变更，请重新发起上传');
        return { ...existing, status: 'queued' };
      }
      const entry = { fingerprint, id: `answer-${saved.size + 1}`, studentId: studentId ?? null };
      saved.set(requestId, entry);
      if (saved.size === 1) {
        await new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new ApiError(0, '上传已取消')), { once: true });
        });
      }
      await new Promise<void>((resolve) => { finishSecond = resolve; });
      return { ...entry, status: 'queued' };
    });
    const { client, router } = await openClassAnswers(files);
    client.setQueryData(['batch', 'created'], { submissions: [] });
    fireEvent.click(button('提交批改（2 份）'));
    await waitFor(() => expect(saved.size).toBe(1));
    expect(button('已提交 0/2')).toBeDisabled();
    expect(screen.queryByLabelText('第 1 份答卷对应学生')).toBeNull();
    expect(button('暂停上传')).toHaveClass('max-sm:min-h-[44px]');
    fireEvent.click(button('暂停上传'));
    await waitFor(() => expect(binding(2)).toBeEnabled());
    expect(screen.queryByLabelText('第 1 份答卷对应学生')).toBeNull();
    expect(screen.getByText(/待确认/)).toBeInTheDocument();
    expect(screen.queryByLabelText('第 1 份答卷文件名')).toBeNull();
    expect(screen.queryByLabelText('移除第 1 份答卷')).toBeNull();

    api.listClassStudents.mockResolvedValue([
      { id: 's3', username: '小明' }, { id: 's4', username: '小红' }, { id: 's5', username: '小林' },
    ]);
    await act(async () => { await client.invalidateQueries({ queryKey: ['class', 'c1', 'students'] }); });
    await waitFor(() => expect(binding(2)).toHaveTextContent('小红'));
    expect(screen.getByText('小明', { selector: 'span' })).toBeVisible();
    await chooseStudent(2, '小林');
    fireEvent.change(screen.getByLabelText('第 2 份答卷文件名'), { target: { value: '补交' } });
    expect(screen.queryByLabelText('第 1 份答卷对应学生')).toBeNull();
    fireEvent.click(button('提交批改（2 份）'));
    await screen.findByText(/answer-1/);
    expect(screen.getByText(/已提交.*小明/)).toBeInTheDocument();
    expect(screen.queryByLabelText('第 1 份答卷对应学生')).toBeNull();
    const [first, replay, next] = api.createSubmission.mock.calls.map(([, body]) => body);
    expect(first).toMatchObject({ requestId: expect.any(String), studentId: 's1', label: '小明' });
    expect(replay).toEqual(first);
    expect(replay.files).toBe(first.files);
    expect(replay.files[0].file).toBe(files[0]);
    expect(next).toMatchObject({ studentId: 's5', label: '补交', files: [{ name: '补交.pdf' }] });
    expect(next.requestId).not.toBe(first.requestId);
    await act(async () => finishSecond());
    await waitFor(() => expect(router.state.location.pathname).toBe('/batches/created'));
    expect([...saved.values()].map((entry) => entry.studentId)).toEqual(['s1', 's5']);
    expect(api.createSubmission).toHaveBeenCalledTimes(3);
    expect(client.getQueryState(['batch', 'created'])?.isInvalidated).toBe(true);
  });

  it('文件预处理完成前暂停，尚未发送的第一份仍可改名和移除', async () => {
    const { router } = await openClassAnswers();
    fireEvent.click(button('提交批改（2 份）'));
    fireEvent.click(button('暂停上传'));
    await waitFor(() => expect(binding(1)).toBeEnabled());
    expect(api.createSubmission).not.toHaveBeenCalled();
    expect(screen.getByLabelText('第 1 份答卷文件名')).toBeEnabled();
    fireEvent.click(button('移除第 1 份答卷'));
    expect(binding(1)).toHaveTextContent('小红');
    fireEvent.click(button('提交批改（1 份）'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/batches/created'));
    expect(api.createSubmission).toHaveBeenCalledOnce();
    expect(api.createSubmission.mock.calls[0][1]).toMatchObject({ studentId: 's2', label: '小红' });
  });

  it.each([400, 422])('首次明确拒收（%i）后可改绑并重新发起，移除未发送行不影响其他答卷', async (status) => {
    const { router } = await openClassAnswers();
    api.createSubmission.mockRejectedValueOnce(new ApiError(status, '数据校验失败'));
    fireEvent.click(button('提交批改（2 份）'));
    await screen.findByText('数据校验失败');
    expect(binding(1)).toBeEnabled();
    await chooseStudent(1, '小红');
    expect(button('提交批改（2 份）')).toBeDisabled();
    fireEvent.click(button('移除第 2 份答卷'));
    fireEvent.click(button('提交批改（1 份）'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/batches/created'));
    const calls = api.createSubmission.mock.calls.map(([, body]) => body);
    expect(calls.map((body) => body.studentId)).toEqual(['s1', 's2']);
    expect(calls[1].requestId).not.toBe(calls[0].requestId);
    expect(calls[1].files[0].file).toBe(calls[0].files[0].file);
  });

  it('待确认长姓名可换行，窄屏保留底部操作和移除按钮的触控空间', async () => {
    const name = '欧阳轩逸同学2026班';
    api.listClassStudents.mockResolvedValue([{ id: 's1', username: name }, { id: 's2', username: '小红' }]);
    api.createSubmission.mockRejectedValueOnce(new ApiError(503, '响应超时'));
    await openClassAnswers([pdf(name), pdf('小红')]);
    fireEvent.click(button('提交批改（2 份）'));
    const status = await screen.findByText('待确认 · 继续时按原信息核对');
    expect(status.parentElement).toHaveClass('flex-wrap');
    expect(status).not.toHaveClass('shrink-0');
    expect(screen.getByText(name, { selector: 'span' })).toHaveClass('break-all');
    expect(screen.queryByLabelText('第 1 份答卷对应学生')).toBeNull();
    expect(binding(2)).toBeEnabled();
    expect(button('移除第 2 份答卷')).toHaveClass('max-sm:min-h-[44px]', 'max-sm:min-w-[44px]');
    expect(button('进入阅卷核对，跳过剩余文件')).toHaveClass('max-sm:min-h-[44px]');
    expect(button('提交批改（2 份）')).toHaveClass('max-sm:min-h-[44px]');
  });

  it('超时、服务异常、冲突及重放校验失败都不能解锁最初结果未知的一份', async () => {
    const { router } = await openClassAnswers();
    for (const status of [408, 503, 409, 400]) {
      api.createSubmission.mockRejectedValueOnce(new ApiError(status, `上传异常 ${status}`));
      fireEvent.click(button('提交批改（2 份）'));
      await screen.findByText(`上传异常 ${status}`);
      expect(screen.queryByLabelText('第 1 份答卷对应学生')).toBeNull();
      expect(screen.getByText('小明', { selector: 'span' })).toBeVisible();
      expect(binding(2)).toBeEnabled();
    }
    await chooseStudent(2, '小明');
    expect(button('提交批改（2 份）')).toBeDisabled();
    fireEvent.click(button('移除第 2 份答卷'));
    fireEvent.click(button('提交批改（1 份）'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/batches/created'));
    expect(api.createSubmission).toHaveBeenCalledTimes(5);
    for (const [, body] of api.createSubmission.mock.calls) {
      expect(body).toBe(api.createSubmission.mock.calls[0][1]);
    }
  });

  it('上传中名单变化时暂停核对，已移出班级的手选学生必须重新选择', async () => {
    const { router, client } = await openClassAnswers();
    await chooseStudent(2, '不绑定学生');
    await chooseStudent(2, '小红');
    api.createSubmission.mockImplementationOnce(async () => {
      client.setQueryData(['class', 'c1', 'students'], [{ id: 's3', username: '小红' }]);
      return { id: 'first', status: 'queued', studentId: 's1' };
    });
    fireEvent.click(button('提交批改（2 份）'));
    await screen.findByText('学生名单已更新，请核对剩余答卷后继续。');
    expect(api.createSubmission).toHaveBeenCalledOnce();
    expect(screen.getByText(/已提交.*小明/)).toBeInTheDocument();
    expect(binding(2)).toHaveTextContent('选择学生');
    expect(button('提交批改（1 份）')).toBeDisabled();
    await chooseStudent(2, '小红');
    fireEvent.click(button('提交批改（1 份）'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/batches/created'));
    expect(api.createSubmission.mock.calls.map(([, body]) => body.studentId)).toEqual(['s1', 's3']);
  });

  it('已确认答卷启动批改时丢失响应，继续时核对原记录，避免重复送批', async () => {
    const { router } = await openClassAnswers();
    api.createSubmission.mockResolvedValueOnce({ id: 'existing', studentId: 's1', status: 'failed' });
    api.runSubmission.mockRejectedValueOnce(new ApiError(408, '批改请求超时'));
    api.getSubmission.mockResolvedValueOnce({ id: 'existing', status: 'done' });
    fireEvent.click(button('提交批改（2 份）'));
    await screen.findByText('批改请求超时');
    expect(screen.getByText(/已提交.*小明/)).toBeInTheDocument();
    expect(screen.queryByLabelText('第 1 份答卷对应学生')).toBeNull();
    fireEvent.click(button(/继续批改/));
    await waitFor(() => expect(router.state.location.pathname).toBe('/batches/created'));
    expect(api.getSubmission).toHaveBeenCalledWith('existing');
    expect(api.runSubmission).toHaveBeenCalledOnce();
    expect(api.createSubmission.mock.calls.map(([, body]) => body.studentId)).toEqual(['s1', 's2']);
  });

  it('单文件直接进单份，可切全班，取消后新拖入的多页合成一次提交', async () => {
    const router = desk();
    await screen.findByText('还没有作业或阅卷记录');
    drop(pdf('第一份'));
    fireEvent.click(await screen.findByRole('button', { name: '改为批全班答卷' }));
    expect(await screen.findByText('第一份.pdf')).toBeInTheDocument();
    fireEvent.click(button('取消'));
    const pages = [pdf('正面'), pdf('反面')];
    drop(...pages);
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '批一份答卷' }));
    fireEvent.click(await screen.findByRole('button', { name: /立即整卷批改/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/batches/created/submissions/answer'));
    expect(api.createSubmission).toHaveBeenCalledOnce();
    const files = api.createSubmission.mock.calls[0][1].files;
    expect(files).toHaveLength(2);
    expect(files[0].file).toBe(pages[0]);
    expect(files[1].file).toBe(pages[1]);
  });

  it.each([
    { count: 42, size: 100, limit: /40 页上限/ },
    { count: 4, size: 24 * 1024 * 1024, limit: /64 MB 上限/ },
  ])('单生 $count 页超限，删页后仍超限继续阻断，恢复合法后允许提交', async ({ count, size, limit }) => {
    const files = Array.from({ length: count }, (_, index) => {
      const file = pdf(`小明_${index + 1}`);
      Object.defineProperty(file, 'size', { value: size });
      return file;
    });
    const { router } = await createClassAnswers(files);
    expect(await screen.findByText(limit)).toHaveAttribute('role', 'alert');
    const submit = button('提交批改（1 份）');
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByText(/查看页序与删页/));
    fireEvent.click(screen.getByLabelText('删除第 1 份答卷第 1 页'));
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByLabelText('删除第 1 份答卷第 1 页'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() => expect(router.state.location.pathname).toBe('/batches/created'));
    expect(api.createSubmission.mock.calls[0][1].files).toHaveLength(count - 2);
  });

  it('全班超过单卷文件上限时保留每一份', async () => {
    desk();
    drop(...Array.from({ length: 41 }, (_, i) => pdf(`学生${i}`)));
    const intent = within(await screen.findByRole('dialog'));
    expect(intent.getByRole('button', { name: '批一份答卷' })).toBeDisabled();
    fireEvent.click(intent.getByRole('button', { name: '批全班答卷' }));
    expect(await screen.findByText(/学生答卷 · 41 个文件/)).toBeInTheDocument();
    expect(screen.getByText(/学生0.pdf、/)).toHaveTextContent('学生40.pdf');
  });

  it('学生预览拦截几何裁片、保留纯文本选项和独立选项图', async () => {
    api.getPaper.mockResolvedValue({
      id: 'p1', title: '几何测验', ownerId: 'teacher', status: 'done',
      questions: [{
        id: 'q1', paperId: 'p1', no: '1', orderIndex: 0, stemLatex: '观察图形',
        parts: [
          { id: 'a+1', partNo: '(1)', stemLatex: '判断形状', optionsJson: ['A. 矩形', 'B. 菱形'],
            figureKind: 'geometry', figureImageKey: 'parts/stem' },
          { id: 'b', partNo: '(2)', stemLatex: '选择图示', structuredOptions: [
            { key: 'A', contentLatex: '图甲', figureImageKey: 'parts/option' },
          ] },
        ],
      }],
    });
    desk('/batches?create=assignment&paperId=p1');
    await waitFor(() => expect(screen.getByLabelText(/作业标题/)).toHaveValue('几何测验'));
    fireEvent.click(button('预览学生视角'));
    const dialog = await screen.findByRole('dialog', { name: /学生视角/ });
    await within(dialog).findByText('判断形状');
    expect(dialog).toHaveTextContent('矩形');
    expect(dialog).toHaveTextContent('菱形');
    const images = Array.from(dialog.querySelectorAll('img'), (img) => img.getAttribute('src'));
    expect(images).not.toContain('/api/papers/p1/questions/q1/figure?partId=a%2B1&v=parts%2Fstem');
    expect(dialog).toHaveTextContent('矢量图缺失，待审');
    expect(images).toContain('/api/papers/p1/questions/q1/options/A/figure?partId=b&v=parts%2Foption');
  });

  it.each([true, false])('布置已校试卷，预览脱敏，发布 includePaperQuestions=%s', async (include) => {
    api.getPaper.mockResolvedValue({
      id: 'p1', title: '几何测验', ownerId: 'teacher', status: 'done',
      questions: [{
        no: '1', orderIndex: 1, stemLatex: '已知三角形', answerLatex: '保密答案', analysisLatex: '保密解析',
        parts: [{ id: 'a', partNo: '(1)', stemLatex: '求周长', answerLatex: '保密小问' }],
      }],
    });
    assignmentsApi.createAssignment.mockResolvedValue(assignment('created'));
    desk('/batches?create=assignment&paperId=p1');
    await waitFor(() => expect(screen.getByLabelText(/作业标题/)).toHaveValue('几何测验'));
    expect(screen.getByText('发给学生的题目内容')).toBeInTheDocument();
    expect(screen.getByText('AI 阅卷评分依据')).toBeInTheDocument();
    const toggle = screen.getByRole('switch', { name: /附带无答案/ });
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    if (!include) fireEvent.click(toggle);
    fireEvent.click(button('预览学生视角'));
    const preview = await screen.findByRole('dialog', { name: /学生视角/ });
    expect(preview).toHaveTextContent('批改前允许修改重交');
    if (include) {
      await within(preview).findByText('求周长');
      expect(preview).toHaveTextContent('标准答案与解析已隐藏');
      expect(preview).toHaveTextContent('已知三角形');
      expect(preview).not.toHaveTextContent('保密');
    } else {
      expect(preview).not.toHaveTextContent('已知三角形');
    }
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(await screen.findByRole('button', { name: '发布班级作业' }));
    await waitFor(() => expect(assignmentsApi.createAssignment).toHaveBeenCalledOnce());
    expect(assignmentsApi.createAssignment.mock.calls[0][0]).toMatchObject({
      paperId: 'p1', title: '几何测验', includePaperQuestions: include, attachments: [],
    });
  });

  it('校对台跳转时列表未含新卷，详情缓存仍可预填并发布', async () => {
    const client = new QueryClient();
    const paper = { id: 'fresh', ownerId: 'teacher', title: '刚校对的卷', status: 'done', questions: [] };
    client.setQueryData(['paper', paper.id], paper);
    api.getPaper.mockResolvedValue(paper);
    desk('/batches?create=assignment&paperId=fresh', client);
    await waitFor(() => expect(button('发布班级作业')).toBeEnabled());
    expect(screen.getByLabelText(/作业标题/)).toHaveValue(paper.title);
    expect(screen.getByRole('combobox', { name: '关联题库试卷' })).toHaveTextContent(paper.title);
  });

  it('保留试卷预填深链', async () => {
    const router = desk('/batches?paperId=p1');
    expect(await screen.findByDisplayValue('几何测验 · 阅卷')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: '关联结构化试卷' })).toHaveTextContent('几何测验');
    await waitFor(() => expect(router.state.location.search).toBe(''));
  });

  it('传卷深链等待旧缓存重拉命中新卷后再预填阅卷标题', async () => {
    const client = new QueryClient();
    client.setQueryData(['papers', 'summary', { userId: 'teacher', role: 'teacher' }], [
      { id: 'old', ownerId: 'teacher', title: '旧卷', status: 'done' },
    ]);
    let resolvePapers!: (rows: unknown[]) => void;
    api.listPaperSummaries.mockImplementationOnce(() => new Promise((resolve) => { resolvePapers = resolve; }));
    const router = desk('/batches?paperId=new-paper', client);
    await waitFor(() => expect(api.listPaperSummaries).toHaveBeenCalledOnce());
    expect(router.state.location.search).toBe('?paperId=new-paper');
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => resolvePapers([{ id: 'new-paper', ownerId: 'teacher', title: '几何二练', status: 'done' }]));
    expect(await screen.findByDisplayValue('几何二练 · 阅卷')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: '关联结构化试卷' })).toHaveTextContent('几何二练');
    expect(router.state.location.search).toBe('');
  });

  it('二次练习同时指定试卷和班级，卷名迟到后仍保留布置作业与已填标题', async () => {
    let resolvePapers!: (rows: unknown[]) => void;
    api.listPaperSummaries.mockImplementationOnce(() => new Promise((resolve) => { resolvePapers = resolve; }));
    const router = desk('/batches?paperId=new-paper&create=assignment&classId=c2');
    const title = await screen.findByLabelText(/作业标题/);
    fireEvent.change(title, { target: { value: '二次练习' } });
    expect(button('发布班级作业')).toBeDisabled();
    await act(async () => resolvePapers([{ id: 'new-paper', ownerId: 'teacher', title: '新练习卷', status: 'done' }]));
    await waitFor(() => expect(screen.getByRole('combobox', { name: '关联题库试卷' })).toHaveTextContent('新练习卷'));
    expect(screen.getByRole('combobox', { name: '目标班级' })).toHaveTextContent('二班');
    expect(button('发布班级在线作业')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText(/作业标题/)).toHaveValue('二次练习');
    expect(button('发布班级作业')).toBeEnabled();
    expect(router.state.location.search).toBe('?classId=c2');
  });

  it('保留班级布置作业深链和班级筛选', async () => {
    const router = desk('/batches?create=assignment&classId=c2');
    await waitFor(() => expect(screen.getByRole('combobox', { name: '目标班级' })).toHaveTextContent('二班'));
    expect(router.state.location.search).toBe('?classId=c2');
  });
});

describe('阅卷待办', () => {
  beforeEach(() => {
    const due = assignment('soon', {}, 24);
    const send = assignment('send', { gradedCount: 0, returnedCount: 0 });
    api.listBatchSummaries.mockResolvedValue([
      batch('review', { needsReview: 3 }), batch('run', { running: 2, done: 1, total: 3 }),
    ]);
    assignmentsApi.listAssignments.mockResolvedValue([
      due, send, assignment('ready', { returnedCount: 0 }), assignment('past', {}, -1),
      assignment('later', {}, 25), { ...assignment('closed', {}, 1), status: 'closed' },
      assignment('all', { studentCount: 1 }, 1),
    ]);
    assignmentsApi.getAssignment.mockImplementation(async (id) => id === 'send'
      ? { ...send, roster: [{ state: 'submitted', username: '甲' }] }
      : { ...due, roster: [
        { state: 'not_submitted', username: '小明' }, { state: 'returned', username: '小红' },
        { state: 'not_submitted', username: '小林' },
      ] });
  });

  // @regression HB-REG-REAL-E2E-20261229 待办数据到达后可从焦点与待发还栏直接进入处理区。
  it.each([['开始复核', '/batches/review/review'], ['作业 ready', '/batches/b-ready']])('%s 一键直达批次人工处理区', async (label, target) => {
    const router = desk();
    const summary = within(screen.getByRole('region', { name: '阅卷待办' }));
    await summary.findByText('1 个批次');
    expect(summary.getByRole('region', { name: '待发还' })).toHaveTextContent('作业 ready');
    expect(screen.getByRole('progressbar', { name: '测验 run' })).toHaveValue(1);
    fireEvent.click(summary.getByRole('link', { name: new RegExp(label) }));
    expect(router.state.location.pathname).toBe(target);
    expect(assignmentsApi.returnAssignment).not.toHaveBeenCalled();
  });

  // @invariant HB-INV-DESK-QUEUE
  it.each([
    { id: 'send', trigger: /1 份待送批/, action: /送批新交答卷/ },
    { id: 'soon', trigger: /查看临近截止未交名单/, action: /一键复制未交名单/ },
  ])('$id 待办消失再出现时保持收起，直到教师再次展开', async ({ id, trigger, action }) => {
    const client = new QueryClient();
    desk('/batches', client);
    fireEvent.click(await screen.findByRole('button', { name: trigger }));
    expect(await screen.findByRole('button', { name: action })).toBeVisible();
    const list = { queryKey: ['assignments'] };
    assignmentsApi.listAssignments.mockResolvedValueOnce([assignment(id)]);
    await act(async () => { await client.invalidateQueries(list); });
    await waitFor(() => expect(screen.queryByRole('button', { name: trigger })).toBeNull());
    expect(screen.queryByRole('button', { name: action })).toBeNull();
    await act(async () => { await client.invalidateQueries(list); });
    expect(await screen.findByRole('button', { name: trigger })).toHaveAttribute('aria-expanded', 'false');
    expect(assignmentsApi.getAssignment).toHaveBeenCalledTimes(1);
  });

  it('先核对送批范围，再通过原有送批接口提交', async () => {
    assignmentsApi.gradeAssignment.mockResolvedValue({ queuedIds: ['s1'], skipped: [] });
    desk();
    fireEvent.click(await screen.findByRole('button', { name: /1 份待送批/ }));
    const send = await screen.findByRole('button', { name: '送批新交答卷（1）' });
    expect(assignmentsApi.gradeAssignment).not.toHaveBeenCalled();
    fireEvent.click(send);
    await waitFor(() => expect(assignmentsApi.gradeAssignment).toHaveBeenCalledWith('send'));
  });

  it('仅按需读取临期作业，复制每行一个未交姓名', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    desk();
    const missing = await screen.findByRole('button', { name: /查看临近截止未交名单/ });
    expect(assignmentsApi.getAssignment).not.toHaveBeenCalled();
    fireEvent.click(missing);
    fireEvent.click(await screen.findByRole('button', { name: '一键复制未交名单' }));
    expect(assignmentsApi.getAssignment).toHaveBeenCalledWith('soon');
    expect(writeText).toHaveBeenCalledWith('小明\n小林');
    expect(assignmentsApi.gradeAssignment).not.toHaveBeenCalled();
    expect(assignmentsApi.returnAssignment).not.toHaveBeenCalled();
  });
});

describe('教师桌面版心与底部批量操作', () => {
  it.each(['/batches', '/classes', '/mistakes', '/papers'])('%s 顶栏与正文同宽', (url) => {
    api.listPoolQuestions.mockResolvedValue({ items: [], total: 0 });
    desk(url);
    const header = document.querySelector('[data-slot="teacher-desk-bar"]')!;
    expect(header.firstElementChild).toHaveClass('mx-auto', 'max-w-[1240px]');
  });

  it.each(['/papers/p1', '/batches/b1/submissions/s1'])('%s 专注页隐藏顶栏', (url) => {
    desk(url);
    expect(document.querySelector('[data-slot="teacher-desk-bar"]')).toBeNull();
  });

  it.each(['/batches', '/papers'])('%s 保留页首全选，选择后才浮出底栏，清除选择后消失', async (url) => {
    api.listBatchSummaries.mockResolvedValue([batch('one')]);
    api.listPoolQuestions.mockResolvedValue({ items: [{
      id: 'q1', defaultMaxScore: 5, usageCount: 0, kind: 'fill', stemLatex: '计算 2+3', poolStatus: 'candidate',
      parts: [], options: [], knowledgePoints: [], updatedAt: createdAt,
    }], total: 1 });
    desk(url);
    const papers = url === '/papers';
    const select = await screen.findByRole('checkbox', { name: papers ? '全选本页' : '全选当前列表' });
    await waitFor(() => expect(select).toBeEnabled());
    expect(screen.queryByRole('group', { name: '批量操作' })).toBeNull();
    fireEvent.click(select);
    const bar = await screen.findByRole('group', { name: '批量操作' });
    expect(bar).toHaveClass('fixed', 'bottom-5', 'rounded-[6px]', 'bg-[var(--action-ink)]');
    expect(bar).toHaveTextContent(papers ? '已选 1 题 · 合计 5 分' : '已选 1 项');
    expect(within(bar).getByRole('button', { name: papers ? '一键组卷' : '批量删除（1）' })).toBeEnabled();
    fireEvent.click(within(bar).getByRole('button', { name: papers ? '清空全部' : '取消选择' }));
    expect(select).not.toBeChecked();
    await waitFor(() => expect(bar).not.toBeInTheDocument());
  });
});
