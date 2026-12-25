import { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { setUnauthorizedHandler } from '@/lib/api';
import { studentApi } from '@/lib/studentApi';
import { bumpSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import { StudentProfilePage } from './StudentProfilePage';

const fetchMock = vi.fn();
const leave = vi.fn();
const list = vi.fn();
const zip = '先打包下载全部成绩单（ZIP）';
const endpoint = '/api/student/classes/c%2F1/feedback-archive.zip';
const returned = { classId: 'c/1', state: 'returned', returnedAt: '2026-12-25T12:00:00Z' };
const file = () => new Response(new Blob(['zip']), {
  headers: { 'Content-Disposition': 'attachment; filename="math-results.zip"' },
});

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:archive');
    static revokeObjectURL = vi.fn();
  });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  vi.spyOn(studentApi, 'leaveClass').mockImplementation(leave);
  vi.spyOn(studentApi, 'listMyAssignments').mockImplementation(list);
  list.mockResolvedValue([returned, returned, { ...returned, classId: 'c2' }, { ...returned, state: 'submitted' }]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['me'], { id: 'student', username: '同学', role: 'student', createdAt: '2026-12-25' });
  client.setQueryData(['student', 'classes', 'student'], [{ id: 'c/1', name: '数学班', joinedAt: '2026-12-25' }]);
  const view = render(<MemoryRouter><AppProviders client={client}><StudentProfilePage /></AppProviders></MemoryRouter>);
  fireEvent.click(await screen.findByText('退出班级'));
  await screen.findByRole('alertdialog');
  return view;
}

it('仅统计本班已发还成绩单，打包完成后可取消退出', async () => {
  let finish!: () => void;
  fetchMock.mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve(file()); }));
  await open();
  await screen.findByText('该班当前有 2 份已发还成绩单');
  fireEvent.click(screen.getByText(zip));
  await screen.findByText('正在打包下载…');
  expect(fetchMock).toHaveBeenCalledWith(endpoint, expect.objectContaining({ credentials: 'include' }));
  expect(screen.getByRole('button', { name: '确认退出' })).toBeDisabled();
  finish();
  await screen.findByText('已下载 2 份成绩单压缩包');
  expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByText('取消'));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(screen.getByText('数学班')).toBeVisible();
  expect(leave).not.toHaveBeenCalled();
});

it('透传打包失败原因，重试成功后仍需主动确认退出', async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ error: '成绩单生成失败' }, { status: 409 })).mockResolvedValueOnce(file());
  await open();
  fireEvent.click(await screen.findByText(zip));
  await screen.findByText(/成绩单生成失败.*重试/);
  expect(leave).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(zip));
  await screen.findByText('已下载 2 份成绩单压缩包');
  expect(leave).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('确认退出'));
  await waitFor(() => expect(leave).toHaveBeenCalledWith('c/1'));
});

it('撤回发布的作业即使仍处于 returned 也不计入归档', async () => {
  list.mockResolvedValueOnce([returned, { ...returned, returnedAt: null }]);
  await open();
  expect(await screen.findByText('该班当前有 1 份已发还成绩单')).toBeVisible();
  expect(screen.queryByText(/前往对应作业/)).toBeNull();
  for (const label of ['取消', '确认退出']) {
    expect(screen.getByRole('button', { name: label })).toHaveClass('max-sm:min-h-[44px]');
  }
});

it('超过上限时展示实际总数并只回执最近 50 份', async () => {
  list.mockResolvedValueOnce(Array.from({ length: 53 }, () => returned));
  fetchMock.mockResolvedValueOnce(file());
  await open();
  await screen.findByText('该班当前有 53 份已发还成绩单（单次最多打包最近 50 份）');
  const download = screen.getByRole('button', { name: '打包下载最近 50 份成绩单（ZIP）' });
  expect(download).toHaveClass('min-h-[44px]');
  fireEvent.click(download);
  await screen.findByText('已下载 50 份成绩单压缩包');
});

it.each(['取消下载', '取消', '卸载'])('%s 中断正在读取的 ZIP，迟到的数据不会触发下载', async (action) => {
  const response = file();
  let finish!: (blob: Blob) => void;
  const read = vi.spyOn(response, 'blob').mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  fetchMock.mockResolvedValueOnce(response);
  const view = await open();
  fireEvent.click(await screen.findByText(zip));
  await waitFor(() => expect(read).toHaveBeenCalledOnce());
  const signal = fetchMock.mock.calls[0][1].signal;
  expect(screen.getByRole('button', { name: '确认退出' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '取消' })).toBeEnabled();
  if (action === '卸载') view.unmount();
  else fireEvent.click(screen.getByText(action));
  expect(signal.aborted).toBe(true);
  await act(async () => finish(new Blob(['late'])));
  expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
  expect(screen.queryByText(/下载失败/)).toBeNull();
  expect(leave).not.toHaveBeenCalled();
  if (action === '取消下载') {
    expect(await screen.findByRole('button', { name: zip })).toBeEnabled();
    expect(screen.getByRole('button', { name: '确认退出' })).toBeEnabled();
    fetchMock.mockResolvedValueOnce(file());
    fireEvent.click(screen.getByText(zip));
    await screen.findByText('已下载 2 份成绩单压缩包');
  } else {
    expect(screen.queryByRole('alertdialog')).toBeNull();
  }
});

it('无成绩单时隐藏下载', async () => {
  list.mockResolvedValueOnce([]);
  await open();
  await screen.findByText('该班目前暂无已发还的历史成绩单');
  expect(screen.queryByText(zip)).toBeNull();
});

it('compact 模式保留服务端文件名，切换会话后阻止旧文件落地', async () => {
  fetchMock.mockResolvedValueOnce(file());
  await expect(studentApi.downloadClassFeedbackArchive('c/1', { mode: 'compact' }))
    .resolves.toEqual({ filename: 'math-results.zip' });
  expect(fetchMock).toHaveBeenCalledWith(endpoint + '?mode=compact', expect.anything());
  const response = file();
  vi.spyOn(response, 'blob').mockImplementation(async () => {
    bumpSessionEpoch();
    return new Blob(['old']);
  });
  fetchMock.mockResolvedValueOnce(response);
  await expect(studentApi.downloadClassFeedbackArchive('c/1')).rejects.toBeInstanceOf(StaleSessionError);
  expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce();
});

it('401 通知登录失效并透传中文原因', async () => {
  const unauthorized = vi.fn();
  setUnauthorizedHandler(unauthorized);
  try {
    fetchMock.mockResolvedValueOnce(Response.json({ error: '请重新登录' }, { status: 401 }));
    await expect(studentApi.downloadClassFeedbackArchive('c/1')).rejects.toThrow('请重新登录');
    expect(unauthorized).toHaveBeenCalledOnce();
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
  } finally {
    setUnauthorizedHandler(null);
  }
});
