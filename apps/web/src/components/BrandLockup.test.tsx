import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { DEFAULT_BRAND_CONFIG } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { BrandLockup, type BrandLockupProps } from './BrandLockup';

const mockApi = vi.hoisted(() => ({
  brand: vi.fn(),
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { ...actual.api, ...mockApi },
  };
});

function renderLockup(props: BrandLockupProps = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <AppProviders client={client}>
      <BrandLockup {...props} />
    </AppProviders>,
  );
}

describe('BrandLockup 共享品牌锁组件', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.brand.mockResolvedValue(DEFAULT_BRAND_CONFIG);
  });

  afterEach(() => {
    cleanup();
  });

  it('默认渲染运行期品牌方章与主标题，默认不展示口号', () => {
    renderLockup();
    expect(screen.getByText('唯')).toHaveClass('bg-[var(--brand-seal)]');
    expect(screen.getByText('唯智学鉴工坊')).toBeInTheDocument();
    expect(screen.queryByText('错题有章法，学习更轻松')).toBeNull();
  });

  it.each(['sm', 'md', 'lg'] as const)('%s 尺寸以 12px 展示品牌口号', (size) => {
    renderLockup({ showSlogan: true, size });
    expect(screen.getByText('唯智学鉴工坊')).toBeInTheDocument();
    expect(screen.getByText('错题有章法，学习更轻松')).toHaveClass('text-[12px]');
  });

  it.each(['sm', 'md', 'lg'] as const)('%s 尺寸的 12px 角色微章优先于口号', (size) => {
    renderLockup({ roleLabel: '管理员端', showSlogan: true, size });
    expect(screen.getByText('唯智学鉴工坊')).toBeInTheDocument();
    expect(screen.getByText('管理员端').parentElement).toHaveClass('text-[12px]');
    expect(screen.queryByText('错题有章法，学习更轻松')).toBeNull();
  });

  it('折叠态仅展示朱砂方章并通过 aria-label 保留完整可读名称', () => {
    renderLockup({ roleLabel: '教师端', collapsed: true });
    expect(screen.getByText('唯')).toHaveClass('bg-[var(--brand-seal)]');
    expect(screen.getByLabelText('唯智学鉴工坊 · 教师端')).toBeInTheDocument();
    expect(screen.queryByText('唯智学鉴工坊')).toBeNull();
    expect(screen.queryByText('教师端')).toBeNull();
  });

  it('支持动态读取服务端自定义品牌配置', async () => {
    mockApi.brand.mockResolvedValueOnce({
      name: '青瓷数理书院',
      mark: '瓷',
      slogan: '研墨明理，温故知新',
      subtitle: '青瓷研墨工作台',
    });

    renderLockup({ showSlogan: true });

    await waitFor(() => {
      expect(screen.getByText('青瓷数理书院')).toBeInTheDocument();
    });
    expect(screen.getByText('瓷')).toBeInTheDocument();
    expect(screen.getByText('研墨明理，温故知新')).toBeInTheDocument();
  });
});
