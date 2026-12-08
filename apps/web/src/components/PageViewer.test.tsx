import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/controls';
import { PageViewer, computeFittedPageSize, type PageViewerProps } from './PageViewer';

function renderViewer(overrides: Partial<PageViewerProps> = {}) {
  const onPageChange = vi.fn();
  const props: PageViewerProps = {
    documentKey: 'submission-1',
    imageUrl: '/page-1.png',
    page: 1,
    totalPages: 3,
    onPageChange,
    ...overrides,
  };
  const view = render(
    <TooltipProvider>
      <PageViewer {...props} />
    </TooltipProvider>,
  );
  return {
    ...view,
    onPageChange,
    rerenderWith: (next: Partial<PageViewerProps>) =>
      view.rerender(
        <TooltipProvider>
          <PageViewer {...props} {...next} />
        </TooltipProvider>,
      ),
  };
}

function dispatchPointer(target: Element, type: string, clientX: number, clientY: number) {
  const event = new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY });
  Object.defineProperty(event, 'pointerId', { value: 1 });
  fireEvent(target, event);
}

function loadImageWithNaturalSize(img: HTMLElement, width: number, height: number) {
  Object.defineProperty(img, 'naturalWidth', { value: width, configurable: true });
  Object.defineProperty(img, 'naturalHeight', { value: height, configurable: true });
  fireEvent.load(img);
}

const originalResizeObserver = window.ResizeObserver;

afterEach(() => {
  window.ResizeObserver = originalResizeObserver;
});

describe('PageViewer 切页首帧状态与缩放锁定', () => {
  it('默认 zoomLocked=false：新页面提交绘制前即重置缩放、旋转与偏移，不沿用上一页视图', () => {
    const { rerenderWith } = renderViewer();
    const lockBtn = screen.getByRole('button', { name: '锁定缩放' });
    expect(lockBtn).toHaveAttribute('aria-pressed', 'false');
    expect(lockBtn).toHaveAttribute('title');

    const img = screen.getByAltText('原卷第 1 页');
    fireEvent.load(img);
    fireEvent.click(screen.getByRole('button', { name: '放大' }));
    fireEvent.click(screen.getByRole('button', { name: '顺时针旋转 90°' }));
    const transformed = img.parentElement!;
    expect(transformed.style.transform).toContain('scale(1.18)');
    expect(transformed.style.transform).toContain('rotate(90deg)');
    const stage = transformed.parentElement!;
    expect(stage.className).toContain('cursor-grab');
    stage.setPointerCapture = vi.fn();

    dispatchPointer(stage, 'pointerdown', 100, 100);
    expect(stage.className).toContain('cursor-grabbing');
    dispatchPointer(stage, 'pointermove', 112, 118);
    expect(transformed.style.transform).toContain('translate3d(12px, 18px');

    rerenderWith({ imageUrl: '/page-2.png', page: 2 });

    const nextImg = screen.getByAltText('原卷第 2 页');
    const resetTransform = 'translate3d(0px, 0px, 0) scale(1) rotate(0deg)';
    expect(nextImg.parentElement!.style.transform).toBe(resetTransform);
    expect(nextImg.parentElement!.style.transition).toBe('none');
    expect(stage.className).not.toContain('cursor-grabbing');
    // 模拟仍按住指针切页：旧 dragOrigin 已失效，后续移动不得把旧偏移写回新页。
    dispatchPointer(stage, 'pointermove', 120, 124);
    expect(nextImg.parentElement!.style.transform).toBe(resetTransform);
    const progress = document.querySelector('.tiji-indeterminate');
    expect(progress?.parentElement?.className).toContain('overflow-hidden');
  });

  it('开启锁定缩放后放大至 150% 并切页：保留缩放倍率，同时同步复位偏移、旋转与拖拽态', () => {
    const { rerenderWith } = renderViewer();
    const img = screen.getByAltText('原卷第 1 页');
    fireEvent.load(img);
    const transformed = screen.getByTestId('page-transform-layer');
    const stage = transformed.parentElement!;
    stage.setPointerCapture = vi.fn();

    // 开启「锁定缩放」不应触发切页复位或重新加载
    const lockBtn = screen.getByRole('button', { name: '锁定缩放' });
    fireEvent.click(lockBtn);
    expect(lockBtn).toHaveAttribute('aria-pressed', 'true');
    expect(document.querySelector('.tiji-indeterminate')).toBeNull();

    // 调整缩放至 150%（缩小一次到 0.85，再滚轮放大 5 次至 1.497 -> 150%）
    fireEvent.click(screen.getByRole('button', { name: '缩小' }));
    for (let i = 0; i < 5; i += 1) {
      fireEvent.wheel(stage, { deltaY: -100, ctrlKey: true });
    }
    expect(screen.getByText('150%')).toBeInTheDocument();

    // 旋转并拖拽偏移，且保持按住不松手的状态切页
    fireEvent.click(screen.getByRole('button', { name: '顺时针旋转 90°' }));
    dispatchPointer(stage, 'pointerdown', 100, 100);
    dispatchPointer(stage, 'pointermove', 145, 130);
    expect(transformed.style.transform).toContain('rotate(90deg)');
    expect(stage.className).toContain('cursor-grabbing');

    // 同一试卷内翻到第 2 页
    rerenderWith({ imageUrl: '/page-2.png', page: 2 });

    const page2Layer = screen.getByTestId('page-transform-layer');
    expect(screen.getByText('150%')).toBeInTheDocument();
    expect(lockBtn).toHaveAttribute('aria-pressed', 'true');
    expect(page2Layer.style.transform).toMatch(/^translate3d\(0px, 0px, 0\) scale\(1\.49\d?\) rotate\(0deg\)$/);
    expect(page2Layer.style.transition).toBe('none');
    expect(stage.className).not.toContain('cursor-grabbing');

    // 切页后旧拖拽残留移动不得写回偏移
    dispatchPointer(stage, 'pointermove', 190, 180);
    expect(page2Layer.style.transform).toContain('translate3d(0px, 0px, 0)');

    // 切换到另一份答卷（documentKey 变更）时，即使开启锁定也应复位为 100%
    rerenderWith({ documentKey: 'submission-2', imageUrl: '/sub2-page-1.png', page: 1 });
    expect(screen.getByText('100%')).toBeInTheDocument();
    expect(screen.getByTestId('page-transform-layer').style.transform).toBe(
      'translate3d(0px, 0px, 0) scale(1) rotate(0deg)',
    );
  });

  it('点击复位适配按钮将 scale 归 1、rotation 归 0、offset 归零，且保留锁定开关状态', () => {
    renderViewer();
    const img = screen.getByAltText('原卷第 1 页');
    fireEvent.load(img);
    const transformed = screen.getByTestId('page-transform-layer');
    const stage = transformed.parentElement!;
    stage.setPointerCapture = vi.fn();

    const lockBtn = screen.getByRole('button', { name: '锁定缩放' });
    fireEvent.click(lockBtn);
    fireEvent.click(screen.getByRole('button', { name: '放大' }));
    fireEvent.click(screen.getByRole('button', { name: '放大' }));
    fireEvent.click(screen.getByRole('button', { name: '顺时针旋转 90°' }));
    dispatchPointer(stage, 'pointerdown', 80, 80);
    dispatchPointer(stage, 'pointermove', 110, 120);
    dispatchPointer(stage, 'pointerup', 110, 120);

    fireEvent.click(screen.getByRole('button', { name: '复位适配' }));

    expect(screen.getByText('100%')).toBeInTheDocument();
    expect(transformed.style.transform).toBe('translate3d(0px, 0px, 0) scale(1) rotate(0deg)');
    expect(lockBtn).toHaveAttribute('aria-pressed', 'true');
  });

  it('复位必须发生在 layout 阶段；防止回退为绘制后的 passive effect', () => {
    // RTL 的 rerender 会主动冲刷 passive effects，单靠最终 DOM 无法区分两种 effect。
    // 因而额外固定这一时序契约；上面的行为用例同时覆盖缩放、旋转和非零拖动偏移。
    const source = readFileSync(resolve(process.cwd(), 'src/components/PageViewer.tsx'), 'utf8');
    expect(source).toMatch(/useLayoutEffect\(\(\) => \{[\s\S]*?setScale\(1\)/);
    expect(source).not.toContain('useEffect(');
  });
});

describe('PageViewer 旋转 90°/270° 自适应视口与题号锚点水平保持', () => {
  it('computeFittedPageSize 针对不同长宽比在 0°/90°/180°/270° 均完整贴合且不超界', () => {
    // 1. 横拍歪卷 (1600×900) 在竖窄舞台 (400×700)
    const landscapeInPortrait0 = computeFittedPageSize({ width: 400, height: 700 }, { width: 1600, height: 900 }, 0);
    expect(landscapeInPortrait0).toEqual({ width: 400, height: 225 });

    const landscapeInPortrait90 = computeFittedPageSize({ width: 400, height: 700 }, { width: 1600, height: 900 }, 90);
    expect(landscapeInPortrait90).toEqual({ width: 700, height: 393.75 });
    // 90° 旋转后视觉宽=height=393.75 <= 400，视觉高=width=700 <= 700
    expect(landscapeInPortrait90!.height).toBeLessThanOrEqual(400);
    expect(landscapeInPortrait90!.width).toBeLessThanOrEqual(700);

    // 2. 竖长试卷 (900×1600) 在竖容器 (400×700) 旋转 90°/270° 时自动缩小避免左右裁边
    const portraitInPortrait90 = computeFittedPageSize({ width: 400, height: 700 }, { width: 900, height: 1600 }, 90);
    expect(portraitInPortrait90).toEqual({ width: 225, height: 400 });
    expect(portraitInPortrait90!.height).toBeLessThanOrEqual(400);
    expect(portraitInPortrait90!.width).toBeLessThanOrEqual(700);

    const portraitInPortrait270 = computeFittedPageSize({ width: 400, height: 700 }, { width: 900, height: 1600 }, 270);
    expect(portraitInPortrait270).toEqual({ width: 225, height: 400 });

    // 3. 竖长试卷 (900×1600) 在横宽容器 (700×400) 旋转 90° 时放大填满宽屏不留巨幅黑边
    const portraitInLandscape90 = computeFittedPageSize({ width: 700, height: 400 }, { width: 900, height: 1600 }, 90);
    expect(portraitInLandscape90).toEqual({ width: 393.75, height: 700 });
    expect(portraitInLandscape90!.height).toBeLessThanOrEqual(700);
    expect(portraitInLandscape90!.width).toBeLessThanOrEqual(400);

    // 4. 180° 与 0° 基准尺寸一致
    expect(computeFittedPageSize({ width: 400, height: 700 }, { width: 1600, height: 900 }, 180)).toEqual(
      landscapeInPortrait0,
    );

    // 5. 异常/未就绪尺寸返回 null 安全降级
    expect(computeFittedPageSize(null, { width: 1600, height: 900 }, 90)).toBeNull();
    expect(computeFittedPageSize({ width: 0, height: 700 }, { width: 1600, height: 900 }, 90)).toBeNull();
    expect(computeFittedPageSize({ width: 400, height: 700 }, null, 90)).toBeNull();
  });

  it('在真实 ResizeObserver 尺寸变化与 0°/90°/180°/270° 旋转下更新贴合尺寸，并保持题号锚点反向旋转正向可读', () => {
    let resizeCallback: ResizeObserverCallback | null = null;
    window.ResizeObserver = class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    };

    renderViewer({ anchor: { y: 350, label: '第 12 题' } });
    const img = screen.getByAltText('原卷第 1 页');
    loadImageWithNaturalSize(img, 1600, 900);

    act(() => {
      resizeCallback?.(
        [{ contentRect: { width: 400, height: 700 } as DOMRectReadOnly } as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    });

    const layer = screen.getByTestId('page-transform-layer');
    const anchorEl = screen.getByTestId('page-anchor');
    const anchorBadge = screen.getByTestId('page-anchor-badge');

    // 锚点挂载于旋转后的图像变换层内，纵向位置按 y/10 定位
    expect(layer.contains(anchorEl)).toBe(true);
    expect(anchorEl.style.top).toBe('35%');
    expect(screen.getByText('第 12 题')).toBeInTheDocument();

    // 0°：400×225，锚点反向旋转 0deg
    expect(layer.style.width).toBe('400px');
    expect(layer.style.height).toBe('225px');
    expect(anchorBadge.style.transform).toBe('rotate(0deg)');

    const rotateBtn = screen.getByRole('button', { name: '顺时针旋转 90°' });

    // 90°：自身尺寸扩展为 700×393.75（旋转后视觉 393.75×700 贴合 400×700），锚点反向旋转 -90deg
    fireEvent.click(rotateBtn);
    expect(layer.style.width).toBe('700px');
    expect(layer.style.height).toBe('393.75px');
    expect(layer.style.transform).toContain('rotate(90deg)');
    expect(anchorBadge.style.transform).toBe('rotate(-90deg)');

    // 180°：回到 400×225，锚点反向旋转 -180deg
    fireEvent.click(rotateBtn);
    expect(layer.style.width).toBe('400px');
    expect(layer.style.height).toBe('225px');
    expect(layer.style.transform).toContain('rotate(180deg)');
    expect(anchorBadge.style.transform).toBe('rotate(-180deg)');

    // 270°：自身尺寸 700×393.75，锚点反向旋转 -270deg
    fireEvent.click(rotateBtn);
    expect(layer.style.width).toBe('700px');
    expect(layer.style.height).toBe('393.75px');
    expect(layer.style.transform).toContain('rotate(270deg)');
    expect(anchorBadge.style.transform).toBe('rotate(-270deg)');

    // 360° -> 0°：回到 400×225，锚点回到 rotate(0deg)
    fireEvent.click(rotateBtn);
    expect(layer.style.width).toBe('400px');
    expect(layer.style.height).toBe('225px');
    expect(layer.style.transform).toContain('rotate(0deg)');
    expect(anchorBadge.style.transform).toBe('rotate(0deg)');
  });

  it('无 ResizeObserver 环境下安全降级不报错', () => {
    // @ts-expect-error 模拟不支持 ResizeObserver 的环境
    window.ResizeObserver = undefined;

    renderViewer({ anchor: { y: 500, label: '第 5 题' } });
    const img = screen.getByAltText('原卷第 1 页');
    loadImageWithNaturalSize(img, 1200, 1600);

    fireEvent.click(screen.getByRole('button', { name: '顺时针旋转 90°' }));
    expect(screen.getByTestId('page-transform-layer').style.transform).toContain('rotate(90deg)');
    expect(screen.getByTestId('page-anchor-badge').style.transform).toBe('rotate(-90deg)');
  });
});
