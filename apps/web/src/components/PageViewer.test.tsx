import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/controls';
import { PageViewer } from './PageViewer';

function renderViewer() {
  const onPageChange = vi.fn();
  const view = render(
    <TooltipProvider>
      <PageViewer
        documentKey="submission-1"
        imageUrl="/page-1.png"
        page={1}
        totalPages={2}
        onPageChange={onPageChange}
      />
    </TooltipProvider>,
  );
  return { ...view, onPageChange };
}

describe('PageViewer 切页首帧状态', () => {
  it('新页面提交绘制前即重置缩放、旋转与偏移，不沿用上一页视图', () => {
    const { rerender } = renderViewer();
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
    const pointer = (type: string, clientX: number, clientY: number) => {
      const event = new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY });
      Object.defineProperty(event, 'pointerId', { value: 1 });
      fireEvent(stage, event);
    };
    pointer('pointerdown', 100, 100);
    expect(stage.className).toContain('cursor-grabbing');
    pointer('pointermove', 112, 118);
    expect(transformed.style.transform).toContain('translate3d(12px, 18px');

    rerender(
      <TooltipProvider>
        <PageViewer
          documentKey="submission-1"
          imageUrl="/page-2.png"
          page={2}
          totalPages={2}
          onPageChange={vi.fn()}
        />
      </TooltipProvider>,
    );

    const nextImg = screen.getByAltText('原卷第 2 页');
    const resetTransform = 'translate3d(0px, 0px, 0) scale(1) rotate(0deg)';
    expect(nextImg.parentElement!.style.transform).toBe(resetTransform);
    expect(nextImg.parentElement!.style.transition).toBe('none');
    expect(stage.className).not.toContain('cursor-grabbing');
    // 模拟仍按住指针切页：旧 dragOrigin 已失效，后续移动不得把旧偏移写回新页。
    pointer('pointermove', 120, 124);
    expect(nextImg.parentElement!.style.transform).toBe(resetTransform);
    const progress = document.querySelector('.tiji-indeterminate');
    expect(progress?.parentElement?.className).toContain('overflow-hidden');
  });

  it('复位必须发生在 layout 阶段；防止回退为绘制后的 passive effect', () => {
    // RTL 的 rerender 会主动冲刷 passive effects，单靠最终 DOM 无法区分两种 effect。
    // 因而额外固定这一时序契约；上面的行为用例同时覆盖缩放、旋转和非零拖动偏移。
    const source = readFileSync(resolve(process.cwd(), 'src/components/PageViewer.tsx'), 'utf8');
    expect(source).toMatch(/useLayoutEffect\(\(\) => \{[\s\S]*?setScale\(1\)/);
    expect(source).not.toContain('useEffect(');
  });
});
