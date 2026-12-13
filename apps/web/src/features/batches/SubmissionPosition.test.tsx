import { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { SubmissionGradePage } from './SubmissionGradePage';

const patchResult = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return { ...actual, api: { ...actual.api, patchResult } };
});

const right = { page: 7, bbox: [800, 600, 950, 740], kind: 'work' };
const left = { ...right, bbox: [50, 600, 200, 740] };
const row = {
  id: 'q1', submissionId: 's', questionNo: '1', orderIndex: 0, page: 6, pages: [6],
  anchorY: 670, answerRegions: [right, left], score: 1, maxScore: 5, status: 'needs_review',
  verdict: 'review', comment: '', studentSteps: [], teacherOverridden: false, paperQuestion: null,
};

function open(search: string) {
  const submission = {
    id: 's', batchId: 'b', label: '样卷', status: 'done', pageCount: 10, sourceFiles: [],
    totalScore: 2, maxScore: 10, needsReviewCount: 2,
  };
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(['batch', 'b'], {
    id: 'b', title: '演示', ownerId: 'demo', referenceText: '', referenceFiles: [], instructions: '',
    submissions: [submission],
  });
  client.setQueryData(['prompt-templates', 'grade'], []);
  client.setQueryData(['me'], { id: 'demo', role: 'teacher', prefs: {} });
  function update(first = row) {
    client.setQueryData(['submission', 's'], { ...submission, results: [first,
      { ...row, id: 'q2', questionNo: '2', orderIndex: 1, page: 9, pages: [9], answerRegions: [] },
    ] });
  }
  update();
  render(
    <MemoryRouter initialEntries={['/batches/b/submissions/s' + search]}>
      <AppProviders client={client}>
        <Routes>
          <Route path="/batches/:batchId/submissions/:submissionId" element={<SubmissionGradePage />} />
        </Routes>
      </AppProviders>
    </MemoryRouter>,
  );
  return update;
}

it('旧记录首帧直达作答页，同题同高度的第二框独立选中，重框跟随索引换页', async () => {
  const update = open('?resultId=q1');
  fireEvent.load(screen.getByAltText('原卷第 7 页'));
  const boxes = screen.getAllByRole('button', { name: '定位到第 1 题作答区' });
  expect(boxes[0]).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(boxes[1]);
  expect(boxes[0]).toHaveAttribute('aria-pressed', 'false');
  expect(boxes[1]).toHaveAttribute('aria-pressed', 'true');
  act(() => update({ ...row, page: 7, pages: [7, 8], answerRegions: [right, { ...left, page: 8 }] }));
  await screen.findByAltText('原卷第 8 页');
  fireEvent.keyDown(window, { altKey: true, key: 'ArrowDown' });
  expect(screen.getByAltText('原卷第 9 页')).toBeInTheDocument();
  act(() => update({ ...row, page: 8, pages: [8], answerRegions: [{ ...right, page: 8 }] }));
  await waitFor(() => expect(screen.queryByLabelText('第 1 题跳转到第 6 页')).toBeNull());
  expect(screen.getByAltText('原卷第 9 页')).toBeInTheDocument();
});

it('显式主页面不显示借来的锚点，翻页与深链无匹配题时禁用单键改判', () => {
  open('?resultId=q1&page=6');
  fireEvent.load(screen.getByAltText('原卷第 6 页'));
  expect(screen.queryByTestId('page-anchor')).toBeNull();
  expect(screen.queryByLabelText('定位当前题')).toBeNull();
  fireEvent.click(screen.getByLabelText('下一页'));
  expect(screen.getByAltText('原卷第 7 页')).toBeInTheDocument();
  fireEvent.click(screen.getByLabelText('下一页'));
  expect(screen.getByAltText('原卷第 8 页')).toBeInTheDocument();
  expect(document.querySelector('article[aria-current=true]')).toBeNull();
  fireEvent.keyDown(window, { key: 'w' });
  expect(patchResult).not.toHaveBeenCalled();
});

it('仅页码深链能匹配历史 pages 列表遗漏的区域页，手动指定页面优先于主页面', () => {
  open('?page=7');
  expect(screen.getByAltText('原卷第 7 页')).toBeInTheDocument();
  fireEvent.click(screen.getByLabelText('第 1 题跳转到第 6 页'));
  expect(screen.getByAltText('原卷第 6 页')).toBeInTheDocument();
});

it('空页深链不选中其他页面的存疑题', () => {
  open('?page=8');
  expect(screen.getByAltText('原卷第 8 页')).toBeInTheDocument();
  expect(document.querySelector('article[aria-current=true]')).toBeNull();
});
