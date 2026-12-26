import { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { api, ApiError } from '@/lib/api';
import { BatchDetailPage } from './BatchDetailPage';

function image(path: string): File {
  const file = new File([new Uint8Array([0xff, 0xd8, 0xff])], path.split('/').at(-1)!, {
    type: 'image/jpeg',
  });
  Object.defineProperty(file, 'webkitRelativePath', { value: path });
  return file;
}

function renderBatch(students = [
  { id: 's1', username: '小明' },
  { id: 's2', username: '刘梓涵' },
]) {
  const batch = {
    id: 'batch-zip',
    title: '周六全班作业',
    ownerId: 'teacher',
    createdAt: '2026-12-26T00:00:00Z',
    paperId: null,
    classId: 'class-1',
    referenceText: '',
    referenceFiles: [],
    draftStandard: null,
    submissions: [],
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path === '/api/me') {
      return Response.json({ id: 'teacher', username: '张老师', role: 'teacher', prefs: {} });
    }
    if (path === '/api/classes') return Response.json([{ id: 'class-1', name: '周六班' }]);
    if (path === '/api/batches/batch-zip') return Response.json(batch);
    if (path === '/api/classes/class-1/students') {
      return Response.json(students);
    }
    return Response.json([]);
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <AppProviders client={client}>
      <MemoryRouter initialEntries={['/batches/batch-zip']}>
        <Routes>
          <Route path="/batches/:batchId" element={<BatchDetailPage />} />
          <Route path="/batches" element={<div>批次列表</div>} />
        </Routes>
      </MemoryRouter>
    </AppProviders>,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('BatchDetailPage ZIP / 文件夹多页导入确认', () => {
  it('同名扫描件显示批次和完整路径，并分别绑定两名学生', async () => {
    renderBatch(['alice', 'bob'].map((username) => ({ id: username, username })));
    const input = await screen.findByLabelText('选择全班答卷文件夹');
    const paths = ['作业/alice/扫描件/1.jpg', '作业/bob/扫描件/1.jpg'];
    fireEvent.change(input, { target: { files: paths.map((path) => image(path)) } });
    const modal = within(await screen.findByRole('dialog', { name: /确认上传并自动批改/ }));
    for (const student of ['alice', 'bob']) {
      expect(modal.getByText(new RegExp(`第[0-9]+批 · 作业/${student}/扫描件/1.jpg`))).toBeVisible();
      expect(modal.getByLabelText(`答卷 ${student} 绑定学生`)).toHaveTextContent(student);
    }
  });

  it('按父目录聚合多页、显示摘要与页数，并把近形姓名高亮为待确认', async () => {
    renderBatch();
    await screen.findByText('周六全班作业');
    const folderInput = await screen.findByLabelText('选择全班答卷文件夹');
    fireEvent.change(folderInput, {
      target: {
        files: [
          image('周六10点作业/小明/2.jpg'),
          image('周六10点作业/小明/1.jpg'),
          image('周六10点作业/刘子涵/1.jpg'),
        ],
      },
    });
    const dialog = await screen.findByRole('dialog', { name: /确认上传并自动批改/ });
    const modal = within(dialog);
    const summary = dialog.querySelector('[data-slot="class-answer-import-summary"]');
    expect(summary).toHaveTextContent('总输入页数3');
    expect(summary).toHaveTextContent('已聚合份数2');
    expect(summary).toHaveTextContent('已匹配人数1');
    expect(summary).toHaveTextContent('待确认归属1');
    expect(modal.getByText('2 页')).toBeInTheDocument();
    expect(modal.getByText('歧义高亮 · 待老师手动确认')).toBeInTheDocument();
    expect(modal.getByText(/同音近形候选：刘梓涵/)).toBeInTheDocument();
    expect(modal.getByLabelText('答卷 刘子涵 绑定学生')).toHaveValue('');
    expect(modal.getByRole('button', { name: /确认上传并自动批改/ })).toBeDisabled();
    fireEvent.click(modal.getByText('展开页序 / 删页'));
    expect(modal.getAllByText(/周六10点作业.*小明.*1.jpg/).length).toBeGreaterThanOrEqual(1);
    expect(modal.getAllByText(/周六10点作业.*小明.*2.jpg/).length).toBeGreaterThanOrEqual(1);
  });

  it('41 页整组完整保留并阻断提交，不静默截断成 40 页', async () => {
    renderBatch();
    await screen.findByText('周六全班作业');
    const folderInput = await screen.findByLabelText('选择全班答卷文件夹');
    const files = Array.from({ length: 41 }, (_, index) =>
      image(`周六作业/小明/${String(index + 1).padStart(2, '0')}.jpg`),
    );
    fireEvent.change(folderInput, { target: { files } });
    const dialog = await screen.findByRole('dialog', { name: /确认上传并自动批改/ });
    const modal = within(dialog);
    await waitFor(() => expect(modal.getByText('41 页')).toBeInTheDocument());
    expect(modal.getByText(/共 41 页，超过单份答卷 40 页上限；文件已完整保留，未截断/)).toBeInTheDocument();
    expect(modal.getByRole('button', { name: /确认上传并自动批改/ })).toBeDisabled();
  });

  it('两组并入后若超过 40 页，重新阻断该行而不是放行上传', async () => {
    renderBatch();
    await screen.findByText('周六全班作业');
    const folderInput = await screen.findByLabelText('选择全班答卷文件夹');
    const smaller = Array.from({ length: 25 }, (_, index) =>
      image(`周六作业/小明/${String(index + 1).padStart(2, '0')}.jpg`),
    );
    const larger = Array.from({ length: 25 }, (_, index) =>
      image(`周六作业/刘梓涵/${String(index + 1).padStart(2, '0')}.jpg`),
    );
    fireEvent.change(folderInput, { target: { files: [...smaller, ...larger] } });
    const dialog = await screen.findByRole('dialog', { name: /确认上传并自动批改（2 份答卷）/ });
    const modal = within(dialog);
    const mergeTrigger = modal.getAllByRole('button', { name: '并入其他答卷' })[0];
    await userEvent.setup().click(mergeTrigger);
    const menu = document.querySelector<HTMLElement>('[role="menu"]');
    expect(menu).not.toBeNull();
    fireEvent.click(within(menu!).getByText(/小明/));

    expect(modal.getByText('50 页')).toBeInTheDocument();
    expect(modal.getByText(/单次上传最多包含 40 个文件/)).toBeInTheDocument();
    expect(modal.getByRole('button', { name: /确认上传并自动批改/ })).toBeDisabled();
  });

  it('旧单卷上传 41 张仍完整保留并阻断，不静默截断', async () => {
    renderBatch();
    await screen.findByText('周六全班作业');
    await screen.findByLabelText('选择全班答卷文件夹');
    const singleInput = document.querySelectorAll('input[type="file"]')[0] as HTMLInputElement;
    const files = Array.from({ length: 41 }, (_, index) =>
      new File([new Uint8Array([0xff, 0xd8, 0xff])], `小明_${index + 1}.jpg`, {
        type: 'image/jpeg',
      }),
    );
    fireEvent.change(singleInput, { target: { files } });
    const dialog = await screen.findByRole('dialog', { name: /确认上传并自动批改/ });
    const modal = within(dialog);
    await waitFor(() => expect(modal.getByText('41 页')).toBeInTheDocument());
    expect(modal.getByText(/单次上传最多包含 40 个文件/)).toBeInTheDocument();
    expect(modal.getByText(/已合并为 1 份多页整卷（共 41 个文件）/)).toBeInTheDocument();
    expect(modal.getByRole('button', { name: /确认上传并自动批改/ })).toBeDisabled();
  });

  it('提交成功后启动批改失败会冻结整组载荷与 requestId，重试按原对象安全重放', async () => {
    const createSpy = vi
      .spyOn(api, 'createSubmission')
      .mockResolvedValueOnce({ id: 'sub-created', status: 'failed' } as never)
      .mockResolvedValueOnce({ id: 'sub-created', status: 'queued' } as never);
    const runSpy = vi
      .spyOn(api, 'runSubmission')
      .mockRejectedValueOnce(new ApiError(400, '启动批改失败'));
    renderBatch();
    await screen.findByText('周六全班作业');
    const folderInput = await screen.findByLabelText('选择全班答卷文件夹');
    fireEvent.change(folderInput, {
      target: {
        files: [
          image('周六作业/小明/1.jpg'),
          image('周六作业/小明/2.jpg'),
        ],
      },
    });
    const dialog = await screen.findByRole('dialog', { name: /确认上传并自动批改/ });
    fireEvent.click(within(dialog).getByRole('button', { name: /确认上传并自动批改/ }));
    await waitFor(() => expect(runSpy).toHaveBeenCalledWith('sub-created', undefined, expect.anything()));

    const retryAgain = await screen.findByRole('button', { name: /重试失败项（1）/ });
    await waitFor(() => expect(retryAgain).not.toBeDisabled());
    fireEvent.click(retryAgain);
    const retryDialog = await screen.findByRole('dialog', { name: /确认上传并自动批改/ });
    const retryModal = within(retryDialog);
    expect(retryModal.getByText('已锁定重试')).toBeInTheDocument();
    expect(retryModal.getByLabelText('答卷 小明 绑定学生')).toBeDisabled();
    fireEvent.click(retryModal.getByRole('button', { name: /确认上传并自动批改/ }));
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(2));
    expect(createSpy.mock.calls[1][1]).toBe(createSpy.mock.calls[0][1]);
    expect(createSpy.mock.calls[1][1].files).toBe(createSpy.mock.calls[0][1].files);
    expect(runSpy).toHaveBeenCalledTimes(1);
  });

  it('取消上传后，在途行锁定学生与页序并原样重放，尚未派发的行可以编辑', async () => {
    const students = ['Alice', 'Bob', 'Carol', 'David'].map((username) => ({ id: username, username }));
    const createSpy = vi.spyOn(api, 'createSubmission').mockImplementation(
      (_batchId, _payload, options) => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new DOMException('已取消', 'AbortError')));
      }),
    );
    renderBatch(students);
    const folderInput = await screen.findByLabelText('选择全班答卷文件夹');
    const files = students.flatMap(({ username }) =>
      [image(`作业/${username}/1.jpg`), image(`作业/${username}/2.jpg`)],
    );
    fireEvent.change(folderInput, { target: { files } });
    fireEvent.click(await screen.findByRole('button', { name: /确认上传并自动批改/ }));
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(3));
    const original = createSpy.mock.calls.map(([, body]) => body);
    expect(original.map((body) => body.studentId).sort()).toEqual(['Alice', 'Bob', 'Carol']);
    fireEvent.click(screen.getByRole('button', { name: '取消上传' }));
    fireEvent.click(await screen.findByRole('button', { name: '重试失败项（4）' }));

    const modal = within(await screen.findByRole('dialog', { name: /确认上传并自动批改/ }));
    expect(modal.getAllByText('已锁定重试')).toHaveLength(3);
    expect(modal.getByLabelText('答卷 Alice 绑定学生')).toBeDisabled();
    expect(modal.getAllByRole('textbox')[0]).toBeDisabled();
    expect(modal.getByLabelText('第 Alice 卷第 1 页下移')).toBeDisabled();
    expect(modal.getByLabelText('删除第 Alice 卷第 1 页')).toBeDisabled();
    expect(modal.getByLabelText('答卷 David 绑定学生')).toBeEnabled();
    const move = modal.getByLabelText('第 David 卷第 1 页下移');
    expect(move).toBeEnabled();
    fireEvent.click(move);

    createSpy.mockResolvedValue({ id: 'replayed', status: 'queued' } as never);
    fireEvent.click(modal.getByRole('button', { name: /确认上传并自动批改/ }));
    await screen.findByText(/已上传 4 份答卷/);
    const replayed = createSpy.mock.calls.slice(3).map(([, body]) => body);
    expect(replayed).toHaveLength(4);
    for (const body of original) {
      expect(body.requestId).toBeTruthy();
      expect(replayed.find((next) => next.requestId === body.requestId)).toBe(body);
    }
    const queued = replayed.find((body) => body.studentId === 'David');
    expect(queued?.files.map((file) => file.name)).toEqual(['2.jpg', '1.jpg']);
  });

  it.each([
    new ApiError(503, '服务暂不可用'),
    new Error('网络中断'),
  ])('首次结果未知（%s）冻结后，重放被 400 拒收也不能解锁改绑', async (error) => {
    const createSpy = vi
      .spyOn(api, 'createSubmission')
      .mockRejectedValueOnce(error)
      .mockRejectedValueOnce(new ApiError(400, '重放校验失败'))
      .mockResolvedValueOnce({ id: 'sub-replayed', status: 'queued' } as never);
    renderBatch();
    await screen.findByText('周六全班作业');
    const folderInput = await screen.findByLabelText('选择全班答卷文件夹');
    fireEvent.change(folderInput, {
      target: {
        files: [image('周六作业/小明/1.jpg')],
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: /确认上传并自动批改/ }));
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    await screen.findByText(error.message);

    fireEvent.click(await screen.findByRole('button', { name: /重试失败项（1）/ }));
    fireEvent.click(await screen.findByRole('button', { name: /确认上传并自动批改/ }));
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(2));
    await screen.findByText('重放校验失败');

    const retryAgain = await screen.findByRole('button', { name: /重试失败项（1）/ });
    await waitFor(() => expect(retryAgain).not.toBeDisabled());
    fireEvent.click(retryAgain);
    const dialog = await screen.findByRole('dialog', { name: /确认上传并自动批改/ });
    expect(within(dialog).getByText('已锁定重试')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('答卷 小明 绑定学生')).toBeDisabled();
    fireEvent.click(within(dialog).getByRole('button', { name: /确认上传并自动批改/ }));
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(3));
    expect(new Set(createSpy.mock.calls.map(([, body]) => body.requestId)).size).toBe(1);
    expect(createSpy.mock.calls[2][1]).toBe(createSpy.mock.calls[0][1]);
  });

  it('班级导入确认后以受控并发同时派发多份答卷，而不是逐份串行', async () => {
    const resolvers: Array<(value: never) => void> = [];
    const createSpy = vi.spyOn(api, 'createSubmission').mockImplementation(
      () => new Promise((resolve) => {
        resolvers.push(resolve as (value: never) => void);
      }),
    );
    renderBatch();
    await screen.findByText('周六全班作业');
    const folderInput = await screen.findByLabelText('选择全班答卷文件夹');
    fireEvent.change(folderInput, {
      target: {
        files: [
          image('周六作业/小明/1.jpg'),
          image('周六作业/刘梓涵/1.jpg'),
        ],
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: /确认上传并自动批改/ }));
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(2));
    expect(resolvers).toHaveLength(2);
    await act(async () => {
      resolvers.forEach((resolve, index) =>
        resolve({ id: `sub-${index + 1}`, status: 'queued' } as never),
      );
    });
    await screen.findByText(/已上传 2 份答卷/);
  });
});
