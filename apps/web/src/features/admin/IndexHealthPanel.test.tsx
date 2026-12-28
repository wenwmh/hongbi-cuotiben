import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { adminApi } from '@/lib/adminApi';
import { IndexHealthPanel } from './IndexHealthPanel';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('按语义目标计算覆盖率，重试失败项后重新读取进度', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const health = vi.spyOn(adminApi, 'searchIndex').mockResolvedValueOnce({
    basicAvailable: true, semanticTotal: 4, semanticReady: 2, pending: 1, failed: 1,
    failures: [{ reason: '模型限流（429）', retryable: true, count: 1 }],
  }).mockResolvedValue({
    basicAvailable: true, semanticTotal: 4, semanticReady: 3, pending: 1, failed: 0,
    failures: [],
  });
  const retry = vi.spyOn(adminApi, 'retryIndex').mockResolvedValue({ queued: 1 });
  render(<QueryClientProvider client={client}><IndexHealthPanel /></QueryClientProvider>);
  expect(await screen.findByText(/50\.0%/)).toBeInTheDocument();
  expect(screen.getByText(/模型限流/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '一键补齐并重试失败项' }));
  expect(await screen.findByText(/75\.0%/)).toBeInTheDocument();
  expect(retry).toHaveBeenCalledOnce();
  expect(health).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('button', { name: '一键补齐' })).toBeInTheDocument();
});

it.each([
  { pending: 317, failed: 0, label: '一键补齐' },
  { pending: 0, failed: 5, label: '重试失败项' },
])('仅有待补齐或失败记录时可执行 $label', async ({ pending, failed, label }) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const total = pending + failed;
  const report = { basicAvailable: true, semanticTotal: total, semanticReady: 0, pending, failed, failures: [] };
  vi.spyOn(adminApi, 'searchIndex').mockResolvedValueOnce(report).mockResolvedValue({
    ...report, semanticReady: total, pending: 0, failed: 0,
  });
  const retry = vi.spyOn(adminApi, 'retryIndex').mockResolvedValue({ queued: total });
  render(<QueryClientProvider client={client}><IndexHealthPanel /></QueryClientProvider>);
  fireEvent.click(await screen.findByRole('button', { name: label }));
  expect(await screen.findByText(/100\.0%/)).toBeInTheDocument();
  expect(retry).toHaveBeenCalledOnce();
  expect(screen.queryByRole('button', { name: label })).toBeNull();
});
