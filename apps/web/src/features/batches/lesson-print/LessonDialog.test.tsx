import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { questionResult } from '@hongbi/schema';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import * as api from '@/lib/api';
import LessonDialog from './LessonDialog';

vi.mock('./scan', () => ({ loadScan: async () => null }));
vi.mock('./preflight', () => ({ preflight: async () => undefined }));
vi.mock('@/lib/brand', () => ({ useBrand: () => ({ name: '示例学校' }) }));

afterEach(() => vi.restoreAllMocks());

function dialog(dirty = () => false) {
  const result = questionResult.parse({
    id: 'r1', submissionId: 's1', questionNo: '17', orderIndex: 1, page: 1, pages: [1, 2],
    score: 0, maxScore: 0, status: 'ok', verdict: 'wrong', updatedAt: '2026-12-29T00:00:00Z',
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <LessonDialog source={{ student: '张梓玥', batch: '几何', result: { ...result, paperQuestion: null }, page: 1, pageCount: 2 }}
        dirty={dirty} close={() => {}} />
    </QueryClientProvider>,
  );
}

// @regression HB-REG-REAL-E2E-20261229
it('下载排版 PDF 使用本题与选中的原卷页，并保留浏览器打印', async () => {
  const download = vi.spyOn(api, 'downloadEndpoint').mockResolvedValue(undefined);
  const print = vi.spyOn(window, 'print').mockImplementation(() => {});
  dialog();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '2' } });
  fireEvent.click(screen.getByRole('button', { name: '下载排版 PDF' }));
  expect(download).toHaveBeenCalledWith(
    '/submissions/s1/export.pdf?mode=lesson&resultId=r1&page=2',
    expect.stringContaining('张梓玥'),
  );
  const button = screen.getByRole('button', { name: '打印 / 另存为 PDF' });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  expect(print).toHaveBeenCalledOnce();
});

// @regression HB-REG-REAL-E2E-20261229
it('阻止未保存的讲评下载并反馈排版失败', async () => {
  const download = vi.spyOn(api, 'downloadEndpoint').mockRejectedValue(new Error('讲评单排版失败'));
  let dirty = true;
  dialog(() => dirty);
  const button = screen.getByRole('button', { name: '下载排版 PDF' });
  fireEvent.click(button);
  expect(download).not.toHaveBeenCalled();
  expect(await screen.findByRole('alert')).toHaveTextContent('请先保存');
  dirty = false;
  fireEvent.click(button);
  expect(await screen.findByText('讲评单排版失败')).toBeVisible();
  expect(button).toBeEnabled();
});
