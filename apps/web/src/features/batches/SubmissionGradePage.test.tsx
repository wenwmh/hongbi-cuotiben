import { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { ApiError } from '@/lib/api';
import { BatchDetailPage } from './BatchDetailPage';
import { SubmissionGradePage } from './SubmissionGradePage';

const api = vi.hoisted(() => ({
  me: vi.fn(), getBatch: vi.fn(), getSubmission: vi.fn(), patchResult: vi.fn(),
  listPromptTemplates: vi.fn(), getBatchStats: vi.fn(), listPapers: vi.fn(),
}));
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return { ...actual, api: { ...actual.api, ...api } };
});

function makeSubmission(id: string, firstPage: number, count = 3) {
  const results = Array.from({ length: count }, (_, i) => ({
    id: id + i, submissionId: id, questionNo: String(i + 1), orderIndex: i,
    page: firstPage + i, pages: [firstPage + i], anchorY: 280,
    score: 1, maxScore: 5, status: 'needs_review', verdict: 'review',
    comment: '请核对移项', studentSteps: [], teacherOverridden: false,
    updatedAt: '2026-01-01T00:00:00Z', paperQuestion: null,
  }));
  return {
    id, label: '样卷 ' + id, batchId: 'demo', status: 'done', pageCount: firstPage + count,
    sourceFiles: [], totalScore: count, maxScore: count * 5, needsReviewCount: count, results,
  };
}

type Detail = ReturnType<typeof makeSubmission>;
function open(subs: Detail[], search = '?filter=review') {
  api.getBatch.mockImplementation(async () => ({
    id: 'demo', title: '演示任务', ownerId: 'demo', referenceText: '', referenceFiles: [], instructions: '',
    submissions: subs.map(({ results: _, ...summary }) => summary),
  }));
  api.getSubmission.mockImplementation(async (id: string) => structuredClone(subs.find((s) => s.id === id)));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter initialEntries={['/batches/demo/submissions/a' + search]}>
      <AppProviders client={client}>
        <Routes>
          <Route path="/batches/:batchId" element={<BatchDetailPage />} />
          <Route path="/batches/:batchId/submissions/:submissionId" element={<SubmissionGradePage />} />
        </Routes>
      </AppProviders>
    </MemoryRouter>,
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function expectTarget(id: string, page: number) {
  expect(document.querySelector('article[aria-current=true]')).toHaveAttribute('data-result-id', id);
  expect(screen.getByAltText(`原卷第 ${page} 页`)).toHaveAttribute('src',
    `/api/submissions/${id[0]}/pages/${page}?resolution=full`);
}

describe('SubmissionGradePage 慢网连续审卷', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.me.mockResolvedValue({ id: 'demo', role: 'teacher', prefs: { locale: 'zh-CN' } });
    api.listPromptTemplates.mockResolvedValue([]);
    api.getBatchStats.mockResolvedValue([]);
    api.listPapers.mockResolvedValue([]);
  });

  it('首个挂载的 img 直达深链，图未加载也能连切十题；旧卷迟到不串题、不卸载外壳', async () => {
    const b = makeSubmission('b', 4);
    const c = makeSubmission('c', 6);
    const first = deferred<Detail>();
    const pending = deferred<Detail>();
    const srcs: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.target instanceof HTMLImageElement) {
          if (record.oldValue) srcs.push(record.oldValue);
          srcs.push(record.target.src);
        }
        for (const node of record.addedNodes) {
          if (node instanceof HTMLImageElement) srcs.push(node.src);
          else if (node instanceof Element) node.querySelectorAll('img').forEach((img) => srcs.push(img.src));
        }
      }
    });
    observer.observe(document.body, { childList: true, attributes: true, attributeOldValue: true, attributeFilter: ['src'], subtree: true });
    try {
      open([makeSubmission('a', 2, 12), b, c], '?resultId=a1&page=1');
      await screen.findByLabelText('第 1 题得分');
      await waitFor(() => expectTarget('a1', 3));
      // src 在挂载前写入，不仅检查最终 DOM；独立检查首次挂载及后续 src 的变更。
      expect(srcs[0]).toContain('/submissions/a/pages/3?');
      expect(srcs.every((url) => !url.includes('/pages/1?'))).toBe(true);
      const shell = document.querySelector('[data-slot="grade-split-group"]');
      for (let i = 2; i < 12; i++) {
        fireEvent.keyDown(window, { key: 'ArrowDown', altKey: true });
        expectTarget('a' + i, i + 2);
      }
      api.getSubmission.mockReturnValueOnce(first.promise).mockReturnValueOnce(pending.promise);
      fireEvent.keyDown(window, { key: ']' });
      await screen.findByText('样卷 b');
      expect(screen.queryByAltText(/原卷第/)).toBeNull();
      expect(screen.queryByLabelText(/第 1 题得分/)).toBeNull();
      fireEvent.keyDown(window, { key: 'c' });
      expect(api.patchResult).not.toHaveBeenCalled();
      fireEvent.keyDown(window, { key: ']' });
      await screen.findByText('样卷 c');
      await act(async () => pending.resolve(c));
      await screen.findByLabelText('第 1 题得分');
      await act(async () => first.resolve(b));
      expectTarget('c0', 6);
      expect(document.querySelector('[data-slot="grade-split-group"]')).toBe(shell);
    } finally {
      observer.disconnect();
    }
  });

  it('旧题保存成功仍更新该题，但不得拉回已手动切走的选中项、页或焦点', async () => {
    const a = makeSubmission('a', 3);
    const patch = deferred<Detail['results'][number]>();
    api.patchResult.mockReturnValueOnce(patch.promise);
    open([a]);
    const input = await screen.findByLabelText('第 1 题得分');
    input.focus();
    fireEvent.change(input, { target: { value: '3' } });
    fireEvent.keyDown(input, { key: 'ArrowDown', altKey: true });
    fireEvent.keyDown(screen.getByLabelText('第 2 题得分'), { key: 'ArrowDown', altKey: true });
    await waitFor(() => expect(api.patchResult).toHaveBeenCalledTimes(1));
    Object.assign(a.results[0], { score: 3, status: 'ok' });
    a.totalScore = 5;
    a.needsReviewCount = 2;
    await act(async () => patch.resolve(a.results[0]));
    await screen.findByText('2 题待裁');
    expectTarget('a2', 5);
    expect(screen.getByLabelText('第 3 题得分')).toHaveFocus();
  });

  it('500 不报成功、不丢草稿，重试后诊断台和再次进入的分数及存疑计数一致', async () => {
    const a = makeSubmission('a', 2);
    api.patchResult.mockRejectedValueOnce(new ApiError(500, '模拟保存失败')).mockImplementationOnce(async () => {
      a.totalScore = 6;
      a.needsReviewCount = 2;
      return Object.assign(a.results[0], { score: 4, status: 'ok', verdict: 'partial', teacherOverridden: true });
    });
    open([a]);
    const input = await screen.findByLabelText('第 1 题得分');
    input.focus();
    fireEvent.change(input, { target: { value: '4' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    const retry = await screen.findByText('重试保存');
    expect(input).toHaveValue('4');
    expect(input).toHaveFocus();
    expect(screen.queryByText(/已保存|得分已改为 4 分/)).toBeNull();
    expect(screen.getByText('3 题待裁')).toBeInTheDocument();
    expect(screen.getByText('3 / 15 分')).toBeInTheDocument();
    fireEvent.click(retry);
    await screen.findByText('2 题待裁');
    expect(api.patchResult.mock.calls).toEqual([['a0', { score: 4 }], ['a0', { score: 4 }]]);
    expectTarget('a1', 3);
    fireEvent.click(screen.getByLabelText('返回批次'));
    const row = (await screen.findByText('去确认改分')).closest('tr')!;
    expect(row).toHaveTextContent('2 题待裁定');
    expect(row).toHaveTextContent('6 / 15');
    fireEvent.click(within(row).getByText('去确认改分'));
    await screen.findByLabelText('第 2 题得分');
    expect(screen.getByText('6 / 15 分')).toBeInTheDocument();
    expect(screen.getByText('2 题待裁')).toBeInTheDocument();
    expectTarget('a1', 3);
    fireEvent.click(screen.getByText('全部（3）'));
    expect(await screen.findByLabelText('第 1 题得分')).toHaveValue('4');
  });
});
