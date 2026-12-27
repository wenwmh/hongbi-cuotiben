import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '@/lib/api';
import { Report } from './Report';
import { loadReport, reportSummary } from './reportData';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const reportGate = {
  canGenerate: false,
  blockers: ['pending', 'deferred', 'retake_requested', 'missing_result'].map((reviewState, i) => ({
    reviewState,
    submissionId: 's' + i,
    resultId: i === 3 ? '' : 'r' + i,
    label: '答卷' + i,
    questionNo: String(i + 1),
  })),
};

it.each([409, 200])('报告门禁 %i 展示逐项深链，禁止用旧统计绕过', async (status) => {
  vi.spyOn(api, 'listBatchSummaries').mockResolvedValue([
    { id: 'b', title: '周练', counts: { done: 0 } },
  ] as Awaited<ReturnType<typeof api.listBatchSummaries>>);
  const stats = vi.spyOn(api, 'getBatchStats');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ reportGate }, { status })),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <Report />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText('待裁决')).toBeVisible();
  expect(screen.getByText('暂挂').closest('a')).toHaveAttribute(
    'href',
    '/batches/b/submissions/s1?resultId=r1',
  );
  expect(screen.getByText('待补拍')).toBeVisible();
  expect(screen.getByText('缺题').closest('a')).toHaveAttribute('href', '/batches/b/submissions/s3');
  expect(screen.getByRole('button', { name: '打印讲评单' })).toBeDisabled();
  expect(stats).not.toHaveBeenCalled();
});

it('报告只在 404 回退，错误不展示旧数据', async () => {
  const stats = vi.spyOn(api, 'getBatchStats').mockResolvedValue([]);
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({}, { status: 404 }))
    .mockResolvedValueOnce(Response.json({}, { status: 500 }));
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  expect(await loadReport('b', signal)).toEqual({ stats: [] });
  await expect(loadReport('b', signal)).rejects.toMatchObject({ status: 500 });
  expect(stats).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith('/api/batches/b/report', expect.anything());
});

it('直接使用报告分母与去重人数，批次重新出现阻塞时关闭报告', async () => {
  const stat = {
    applicableCount: 3,
    affectedStudents: 1,
    errorCount: 2,
    fullScoreRate: 1 / 3,
    errorRate: 2 / 3,
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        reportGate: { canGenerate: true, blockers: [] },
        questions: [{ ...stat, questionNo: '第１８题' }],
        topics: [{ ...stat, topic: '圆' }],
      }),
    ),
  );
  const get = vi.spyOn(api, 'getBatch').mockResolvedValue({
    submissions: [{ studentId: 'a' }, { studentId: 'a' }, { studentId: 'b' }],
  } as Awaited<ReturnType<typeof api.getBatch>>);
  const signal = new AbortController().signal;
  const data = reportSummary(await loadReport('b', signal), [
    { no: '18.1', knowledgePoints: ['小问'] },
    { no: '18.', knowledgePoints: ['圆'] },
  ] as Parameters<typeof reportSummary>[1]);
  expect(data).toMatchObject({
    students: 2,
    count: 3,
    missed: 2,
    rows: [{ no: '18', affected: 1, tags: ['圆'] }],
  });
  expect(data.topics.get('圆')).toEqual({ count: 3, missed: 2 });
  get.mockResolvedValue({ reportGate } as unknown as Awaited<ReturnType<typeof api.getBatch>>);
  expect((await loadReport('b', signal)).blockers).toEqual(reportGate.blockers);
});
