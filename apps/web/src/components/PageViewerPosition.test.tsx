import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { TooltipProvider } from './ui/controls';
import { PageViewer, computeAnchorFocusOffset, computeFittedPageSize, visibleRegionBox } from './PageViewer';

it.each([0, 90, 180, 270])('旋转 %i° 时，右栏框的四个角在各倍率下均落入可视区', (rotation) => {
  const stageSize = { width: 400, height: 600 };
  const fittedSize = computeFittedPageSize(stageSize, { width: 1000, height: 1500 }, rotation)!;
  const radians = rotation * Math.PI / 180;
  for (const scale of [1, 1.55, 2]) {
    const offset = computeAnchorFocusOffset({
      stageSize, fittedSize, rotation, scale, bbox: [800, 600, 950, 740], anchorY: 50,
    })!;
    for (const x of [0.8, 0.95]) {
      for (const y of [0.6, 0.74]) {
        const dx = (x - 0.5) * fittedSize.width * scale;
        const dy = (y - 0.5) * fittedSize.height * scale;
        expect(Math.abs(offset.x + dx * Math.cos(radians) - dy * Math.sin(radians))).toBeLessThanOrEqual(200);
        expect(Math.abs(offset.y + dx * Math.sin(radians) + dy * Math.cos(radians))).toBeLessThanOrEqual(300);
      }
    }
  }
});

it('完全越界或退化框不参与定位，部分越界的框与绘制共用裁切坐标', () => {
  expect(visibleRegionBox([1001, 500, 1200, 720])).toBeNull();
  expect(visibleRegionBox([300, 500, 300, 720])).toBeNull();
  expect(visibleRegionBox([850, 500, 1200, 720])).toEqual([850, 500, 1000, 720]);
});

it('滚轮缩放后刷新同一框保留手动视口，改选同题同高度的另一框恢复跟焦', () => {
  const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
  const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  const view = (x: number) => (
    <TooltipProvider>
      <PageViewer
        imageUrl="/synthetic.png" page={1} totalPages={1} onPageChange={vi.fn()}
        answerRegions={[{ id: 'q', label: '1', selected: true, bbox: [x, 600, x + 150, 740] }]}
      />
    </TooltipProvider>
  );
  try {
    const { rerender } = render(view(800));
    const image = screen.getByAltText('原卷第 1 页');
    Object.defineProperties(image, { naturalWidth: { value: 1000 }, naturalHeight: { value: 1500 } });
    fireEvent.load(image);
    fireEvent.click(screen.getByLabelText('定位当前题'));
    const layer = screen.getByTestId('page-transform-layer');
    expect(layer.style.transform).toContain('translate3d(-110px, -165px');
    fireEvent.wheel(layer.parentElement!, { deltaY: -100, clientX: 25, clientY: 50 });
    const manual = layer.style.transform;
    expect(manual).toContain('scale(1.736)');
    expect(manual).not.toContain('translate3d(-147.2px');
    rerender(view(800));
    expect(layer.style.transform).toBe(manual);
    rerender(view(50));
    expect(layer.style.transform).toContain('translate3d(147.2px');
  } finally {
    width.mockRestore();
    height.mockRestore();
  }
});
