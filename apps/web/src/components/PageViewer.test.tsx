import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/controls';
import {
  PageViewer,
  computeAnchorFocusOffset,
  computeFittedPageSize,
  layoutPageAnchors,
  type PageAnchorItem,
  type PageViewerProps,
} from './PageViewer';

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
  it('A → B → A 的旧解码不能揭开新纸面；当前图解码失败可重试', async () => {
    let finish!: () => void;
    const delayed = new Promise<void>((resolve) => { finish = resolve; });
    const { rerenderWith } = renderViewer({ anchor: { y: 120, label: '第 1 题' } });
    const first = screen.getByAltText('原卷第 1 页') as HTMLImageElement;
    first.decode = () => delayed;
    loadImageWithNaturalSize(first, 210, 297);
    expect(first).toHaveClass('opacity-0');
    rerenderWith({ page: 2, imageUrl: '/page-2.png' });
    rerenderWith({ page: 1, imageUrl: '/page-1.png' });
    const current = screen.getByAltText('原卷第 1 页') as HTMLImageElement;
    expect(current).not.toBe(first);
    await act(async () => finish());
    expect(screen.getByText('正在加载第 1 页…')).toBeInTheDocument();
    expect(screen.queryByTestId('page-anchor')).toBeNull();
    current.decode = () => Promise.reject(new Error('decode failed'));
    fireEvent.load(current);
    fireEvent.click(await screen.findByText('重新加载'));
    const retry = screen.getByAltText('原卷第 1 页') as HTMLImageElement;
    expect(retry.src).toContain('r=1');
    retry.decode = () => Promise.resolve();
    fireEvent.load(retry);
    await screen.findByTestId('page-anchor');
    expect(retry).toHaveClass('opacity-100', 'motion-safe:duration-150');
  });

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
    const progress = document.querySelector('.hb-indeterminate');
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
    expect(document.querySelector('.hb-indeterminate')).toBeNull();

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

describe('PageViewer 智能跟焦、多题双向锚点与相邻页预加载', () => {
  it('computeAnchorFocusOffset 在未放大或缺少尺寸时归零，放大态精准定位至舒适阅读区并严守边界 clamp', () => {
    // 1. scale <= 1.02 或缺少尺寸/锚点均返回 { x: 0, y: 0 }
    expect(
      computeAnchorFocusOffset({
        stageSize: { width: 800, height: 600 },
        fittedSize: { width: 420, height: 600 },
        scale: 1,
        rotation: 0,
        anchorY: 750,
      }),
    ).toEqual({ x: 0, y: 0 });
    expect(
      computeAnchorFocusOffset({
        stageSize: null,
        fittedSize: { width: 420, height: 600 },
        scale: 1.6,
        rotation: 0,
        anchorY: 500,
      }),
    ).toEqual({ x: 0, y: 0 });
    expect(
      computeAnchorFocusOffset({
        stageSize: { width: 800, height: 600 },
        fittedSize: { width: 420, height: 600 },
        scale: 1.6,
        rotation: 0,
        anchorY: null,
      }),
    ).toEqual({ x: 0, y: 0 });

    // 2. 0° 放大 1.6×：舞台高 600，缩放后页高 960，允许平移范围 [-180, 180]
    // anchorY=500（页中）应定位到距顶 40%（距舞台中心 -60px）
    expect(
      computeAnchorFocusOffset({
        stageSize: { width: 800, height: 600 },
        fittedSize: { width: 420, height: 600 },
        scale: 1.6,
        rotation: 0,
        anchorY: 500,
      }),
    ).toEqual({ x: 0, y: -60 });

    // anchorY=80（顶部附近）向下平移并 clamp 到 +180，防止顶部露黑边
    expect(
      computeAnchorFocusOffset({
        stageSize: { width: 800, height: 600 },
        fittedSize: { width: 420, height: 600 },
        scale: 1.6,
        rotation: 0,
        anchorY: 80,
      }),
    ).toEqual({ x: 0, y: 180 });

    // anchorY=950（底部附近）向上平移并 clamp 到 -180，防止底部露黑边
    expect(
      computeAnchorFocusOffset({
        stageSize: { width: 800, height: 600 },
        fittedSize: { width: 420, height: 600 },
        scale: 1.6,
        rotation: 0,
        anchorY: 950,
      }),
    ).toEqual({ x: 0, y: -180 });

    // 3. 90° 旋转时沿水平轴映射并 clamp
    const rot90 = computeAnchorFocusOffset({
      stageSize: { width: 500, height: 600 },
      fittedSize: { width: 400, height: 500 },
      scale: 1.6,
      rotation: 90,
      anchorY: 100,
    });
    expect(rot90?.y).toBe(0);
    expect(rot90?.x).toBeLessThanOrEqual(150);
    expect(rot90?.x).toBeGreaterThanOrEqual(-150);
  });

  it('layoutPageAnchors 对相近锚点做轻量视觉错峰且不修改原始数据', () => {
    const raw: PageAnchorItem[] = [
      { id: 'q1', y: 300, label: '第 1 题', selected: true },
      { id: 'q2', y: 310, label: '第 2 题' },
      { id: 'q3', y: 320, label: '第 3 题' },
    ];
    const laidOut = layoutPageAnchors(raw, 45);
    expect(raw.map((a) => a.y)).toEqual([300, 310, 320]);
    expect(laidOut[1].displayY - laidOut[0].displayY).toBeGreaterThanOrEqual(45);
    expect(laidOut[2].displayY - laidOut[1].displayY).toBeGreaterThanOrEqual(45);
  });

  it('放大态下切题与锁定缩放切页加载后自动平滑平移对准 anchorY，且定位当前题按钮支持放大对准与二次点击复位', () => {
    let resizeCallback: ResizeObserverCallback | null = null;
    window.ResizeObserver = class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    };

    const { rerenderWith } = renderViewer({
      anchor: { y: 820, label: '第 8 题' },
      focusAnchorSeq: 1,
    });
    const img1 = screen.getByAltText('原卷第 1 页');
    loadImageWithNaturalSize(img1, 1000, 1400);
    act(() => {
      resizeCallback?.(
        [{ contentRect: { width: 800, height: 600 } as DOMRectReadOnly } as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    });

    // 1. 点击「定位当前题」按钮：100% 时自动放大至 155% 并平滑对准 anchorY=820
    const locateBtn = screen.getByRole('button', { name: '定位当前题' });
    fireEvent.click(locateBtn);
    expect(screen.getByText('155%')).toBeInTheDocument();
    const layer = screen.getByTestId('page-transform-layer');
    expect(layer.style.transform).toContain('scale(1.55)');
    expect(layer.style.transform).toContain('translate3d(0px, -165px, 0)');
    expect(layer.style.transition).toContain('transform');

    // 2. 同页切换到上方题目（anchorY=120）：放大态自动平滑平移至顶部边界 +165px
    rerenderWith({ anchor: { y: 120, label: '第 2 题' }, focusAnchorSeq: 2 });
    expect(layer.style.transform).toContain('translate3d(0px, 165px, 0)');

    // 3. 再次点击「定位当前题」：已对准时复位回 100% / (0, 0)
    fireEvent.click(screen.getByRole('button', { name: '定位当前题' }));
    expect(screen.getByText('100%')).toBeInTheDocument();
    expect(layer.style.transform).toBe('translate3d(0px, 0px, 0) scale(1) rotate(0deg)');

    // 4. 开启锁定缩放 + 放大至 155% 后切到第 2 页：首帧归零，新图 onLoad 后自动平滑对准第 2 页 anchorY=880
    fireEvent.click(screen.getByRole('button', { name: '锁定缩放' }));
    fireEvent.click(screen.getByRole('button', { name: '定位当前题' }));
    expect(screen.getByText('155%')).toBeInTheDocument();

    rerenderWith({
      imageUrl: '/page-2.png',
      page: 2,
      anchor: { y: 880, label: '第 15 题' },
      focusAnchorSeq: 3,
    });
    const page2Layer = screen.getByTestId('page-transform-layer');
    expect(page2Layer.style.transform).toBe('translate3d(0px, 0px, 0) scale(1.55) rotate(0deg)');
    expect(page2Layer.style.transition).toBe('none');

    const img2 = screen.getByAltText('原卷第 2 页');
    loadImageWithNaturalSize(img2, 1000, 1400);
    expect(page2Layer.style.transform).toBe('translate3d(0px, -165px, 0) scale(1.55) rotate(0deg)');
    expect(page2Layer.style.transition).toContain('transform');
  });

  it('pageAnchors 渲染多题锚点并支持点击反选且不触发拖拽或双击缩放', () => {
    const onSelectAnchor = vi.fn();
    renderViewer({
      anchor: { y: 200, label: '第 1 题' },
      pageAnchors: [
        { id: 'r1', y: 200, label: '第 1 题', selected: true, tone: 'correct' },
        { id: 'r2', y: 215, label: '第 2 题', selected: false, tone: 'review' },
        { id: 'r3', y: 650, label: '第 3 题', selected: false, tone: 'wrong' },
      ],
      onSelectAnchor,
    });
    const img = screen.getByAltText('原卷第 1 页');
    loadImageWithNaturalSize(img, 1000, 1400);

    const selectedAnchor = screen.getByTestId('page-anchor');
    const siblingAnchor = screen.getByTestId('page-anchor-r2');
    expect(selectedAnchor).toHaveAttribute('data-selected', 'true');
    // r1 与 r2 纵坐标仅差 15，渲染时自动错峰防止遮挡
    const top1 = parseFloat(selectedAnchor.style.top);
    const top2 = parseFloat(siblingAnchor.style.top);
    expect(top2 - top1).toBeGreaterThanOrEqual(4.5);

    const btn2 = screen.getByRole('button', { name: '定位到第 2 题' });
    fireEvent.pointerDown(btn2);
    fireEvent.click(btn2);
    fireEvent.doubleClick(btn2);
    expect(onSelectAnchor).toHaveBeenCalledTimes(1);
    expect(onSelectAnchor).toHaveBeenCalledWith('r2');
    // 双击锚点不应触发画布双击放大
    expect(screen.getByText('100%')).toBeInTheDocument();
  });

  it('preloadUrls 静默预加载相邻页原图并对重复 URL 去重', () => {
    const createdSrcs: string[] = [];
    const OriginalImage = window.Image;
    class MockImage {
      decoding = '';
      private _src = '';
      get src() {
        return this._src;
      }
      set src(v: string) {
        this._src = v;
        createdSrcs.push(v);
      }
    }
    window.Image = MockImage as unknown as typeof Image;
    try {
      const { rerenderWith } = renderViewer({
        preloadUrls: ['/page-2.png', '/page-2.png'],
      });
      expect(createdSrcs).toEqual(['/page-2.png']);

      rerenderWith({
        page: 2,
        imageUrl: '/page-2.png',
        preloadUrls: ['/page-1.png', '/page-3.png', '/page-2.png'],
      });
      expect(createdSrcs).toEqual(['/page-2.png', '/page-1.png', '/page-3.png']);
    } finally {
      window.Image = OriginalImage;
    }
  });
});
