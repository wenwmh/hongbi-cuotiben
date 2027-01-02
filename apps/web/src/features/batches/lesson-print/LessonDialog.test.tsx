import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { questionResult } from '@hongbi/schema';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import LessonDialog from './LessonDialog';

vi.mock('./scan', () => ({ loadScan: async () => ({
  url: 'scan.png', width: 800, height: 1000, polygons: [], slice: false,
}) }));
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
it('四页讲评使用选中的原卷页，版面就绪后可调用浏览器打印', async () => {
  const print = vi.spyOn(window, 'print').mockImplementation(() => {});
  dialog();
  const combo = screen.getByRole('combobox');
  fireEvent.pointerDown(combo, { button: 0, ctrlKey: false });
  fireEvent.click(combo);
  fireEvent.click(await screen.findByRole('option', { name: '第 2 页' }));
  const button = screen.getByRole('button', { name: '打印 / 另存为 PDF' });
  await waitFor(() => expect(button).toBeEnabled());
  expect(document.querySelectorAll('.lp-page')).toHaveLength(4);
  expect(screen.getByText('原卷第 2 页')).toBeInTheDocument();
  fireEvent.click(button);
  expect(print).toHaveBeenCalledOnce();
});

// @regression HB-REG-REAL-E2E-20261229
it('有未保存改动时阻止讲评打印并提示保存', async () => {
  const print = vi.spyOn(window, 'print').mockImplementation(() => {});
  dialog(() => true);
  const button = screen.getByRole('button', { name: '打印 / 另存为 PDF' });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  expect(print).not.toHaveBeenCalled();
  expect(await screen.findByRole('alert')).toHaveTextContent('请先保存');
});
