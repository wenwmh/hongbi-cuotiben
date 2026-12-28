import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api, type BatchFeedSummary } from '@/lib/api';
import { Report } from './Report';
import { blockerLabels, isReportRisk, loadReport, reportSummary, selectReportBatch } from './reportData';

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

function batch(id: string, counts: Partial<BatchFeedSummary['counts']> = {}): BatchFeedSummary {
  return {
    id, title: id, ownerId: 'owner', classId: null, paperId: null, paperTitle: null,
    status: 'ready', published: false, createdAt: '2026-12-01T00:00:00Z',
    counts: { total: 0, done: 0, running: 0, needsReview: 0, failed: 0, ...counts },
  };
}

function renderReport(client: QueryClient, path = '/') {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Report />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

it('优先使用显式批次，否则按可讲评、已完成、有卷、空批次逐级回退并保留摘要顺序', () => {
  const empty = batch('empty');
  const busy = batch('busy', { total: 2, running: 2 });
  const partial = batch('partial', { total: 2, done: 1 });
  const ready = batch('ready', { total: 2, done: 2 });
  const batches = [empty, busy, partial];
  expect(selectReportBatch([], null)).toBeUndefined();
  expect(selectReportBatch([empty], null)).toBe(empty);
  expect(selectReportBatch([empty, busy], null)).toBe(busy);
  expect(selectReportBatch(batches, null)).toBe(partial);
  for (const field of ['needsReview', 'failed', 'running']) {
    const blocked = batch('blocked', { total: 2, done: 2, [field]: 1 });
    const choices = [...batches, blocked, ready, batch('later', ready.counts)];
    expect(selectReportBatch(choices, null)).toBe(ready);
    expect(selectReportBatch(choices, 'unknown')).toBe(ready);
    expect(selectReportBatch(choices, empty.id)).toBe(empty);
  }
});

it('指定空批次时跳过报告请求，重新检查摘要收到答卷后显示批改中', async () => {
  const ready = batch('ready', { total: 1, done: 1 });
  const feed = vi.spyOn(api, 'listBatchSummaries')
    .mockResolvedValueOnce([ready, batch('empty')])
    .mockResolvedValue([ready, batch('empty', { total: 1, running: 1 })]);
  const fetch = vi.fn(async () => Response.json({
    blockers: [{ ...reportGate.blockers[0], reviewState: 'grading' }],
  }, { status: 409 }));
  vi.stubGlobal('fetch', fetch);
  renderReport(new QueryClient(), '/?batchId=empty');
  expect(await screen.findByText('尚未收到答卷')).toBeVisible();
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '重新检查' }));
  expect(await screen.findByText('批改中')).toBeVisible();
  expect(blockerLabels.running).toBe('批改中');
  expect(feed).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/batches/empty/report', expect.anything());
});

it('班级讲评独立缓存包装结果，并在三张图统一标记 30% 风险', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  const rawKey = ['batch', 'ready', 'report'];
  const raw = { questions: [], topics: [], reportGate: { canGenerate: true, blockers: [] } };
  client.setQueryData(rawKey, raw);
  vi.spyOn(api, 'listBatchSummaries').mockResolvedValue([batch('empty'), batch('ready', { total: 10, done: 10 })]);
  vi.spyOn(api, 'getBatch').mockResolvedValue({ submissions: [] } as unknown as Awaited<ReturnType<typeof api.getBatch>>);
  const stat = { applicableCount: 10, affectedStudents: 3, errorCount: 3, errorRate: 0.3, fullScoreRate: 0.7 };
  const report = { ...raw, questions: [{ ...stat, questionNo: '1' }], topics: [{ ...stat, topic: '圆' }] };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(report)));
  const { container } = renderReport(client);
  expect(await screen.findByText('逐题满分率')).toBeVisible();
  expect(container.querySelectorAll('[data-risk="true"]')).toHaveLength(3);
  expect(isReportRisk({ missed: 2, count: 10 })).toBe(false);
  expect(isReportRisk({ missed: 0, count: 0 })).toBe(false);
  expect(client.getQueryData(rawKey)).toEqual(raw);
  expect(client.getQueryData([...rawKey, 'class-view'])).toEqual({ report, students: 0 });
  await client.invalidateQueries({ queryKey: rawKey, refetchType: 'none' });
  expect(client.getQueryState([...rawKey, 'class-view'])?.isInvalidated).toBe(true);
});

it.each([409, 200])('报告门禁 %i 展示逐项深链，禁止用旧统计绕过', async (status) => {
  vi.spyOn(api, 'listBatchSummaries').mockResolvedValue([
    { id: 'b', title: '周练', counts: { done: 0 } },
  ] as Awaited<ReturnType<typeof api.listBatchSummaries>>);
  const stats = vi.spyOn(api, 'getBatchStats');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ reportGate }, { status })),
  );
  renderReport(new QueryClient());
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
