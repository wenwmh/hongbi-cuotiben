import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(resolve(process.cwd(), 'src/styles/globals.css'), 'utf8');

function keyframesBetween(start: string, end: string): string {
  const from = css.indexOf(`@keyframes ${start}`);
  const to = css.indexOf(`@keyframes ${end}`);
  expect(from).toBeGreaterThanOrEqual(0);
  expect(to).toBeGreaterThan(from);
  return css.slice(from, to);
}

describe('弹层定位与动效契约', () => {
  it('Dialog 与 Command 动画不得再次平移已由 Tailwind translate 居中的元素', () => {
    for (const [start, end] of [
      ['tiji-dialog-in', 'tiji-dialog-out'],
      ['tiji-dialog-out', 'tiji-command-in'],
      ['tiji-command-in', 'tiji-command-out'],
      ['tiji-command-out', 'tiji-sheet-right-in'],
    ]) {
      expect(keyframesBetween(start, end)).not.toMatch(/translate(?:X|Y|3d)?\s*\(|translate\s*:/);
    }
  });

  it('菜单缩放使用各 Radix 组件提供的方向感知 transform-origin', () => {
    expect(css).toContain('transform-origin: var(--tiji-pop-origin, center)');
    expect(css).toContain(".tiji-pop-in[data-state='delayed-open']");
    expect(css).toContain(".tiji-pop-in[data-state='instant-open']");
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('进度条流光与分数高亮过渡均在 prefers-reduced-motion 下严格关闭', () => {
    expect(css).toContain('@keyframes tiji-progress-shimmer');
    expect(css).toContain('.tiji-progress-shimmer::after');
    expect(css).toContain('@keyframes tiji-score-flash');
    const reducedIdx = css.indexOf('@media (prefers-reduced-motion: reduce)');
    expect(reducedIdx).toBeGreaterThan(0);
    const reducedBlock = css.slice(reducedIdx);
    expect(reducedBlock).toContain('.tiji-progress-shimmer::after');
    expect(reducedBlock).toContain('.tiji-score-flash');
  });
});
