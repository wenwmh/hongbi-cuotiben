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
      ['hb-dialog-in', 'hb-dialog-out'],
      ['hb-dialog-out', 'hb-command-in'],
      ['hb-command-in', 'hb-command-out'],
      ['hb-command-out', 'hb-sheet-right-in'],
    ]) {
      expect(keyframesBetween(start, end)).not.toMatch(/translate(?:X|Y|3d)?\s*\(|translate\s*:/);
    }
  });

  it('菜单缩放使用各 Radix 组件提供的方向感知 transform-origin', () => {
    expect(css).toContain('transform-origin: var(--hb-pop-origin, center)');
    expect(css).toContain(".hb-pop-in[data-state='delayed-open']");
    expect(css).toContain(".hb-pop-in[data-state='instant-open']");
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('关闭的 Radix 弹层不会截断紧接的指针操作', () => {
    for (const selector of [".hb-overlay-in[data-state='closed']", ".hb-dialog-in[data-state='closed']", ".hb-command-in[data-state='closed']", ".hb-sheet-right[data-state='closed']", ".hb-pop-in[data-state='closed']"]) {
      const start = css.indexOf(selector);
      expect(css.slice(start, css.indexOf('}', start))).toContain('pointer-events: none;');
    }
  });

  it('进度条流光与分数高亮过渡均在 prefers-reduced-motion 下严格关闭', () => {
    expect(css).toContain('@keyframes hb-progress-shimmer');
    expect(css).toContain('.hb-progress-shimmer::after');
    expect(css).toContain('@keyframes hb-score-flash');
    const reducedIdx = css.indexOf('@media (prefers-reduced-motion: reduce)');
    expect(reducedIdx).toBeGreaterThan(0);
    const reducedBlock = css.slice(reducedIdx);
    expect(reducedBlock).toContain('.hb-progress-shimmer::after');
    expect(reducedBlock).toContain('.hb-score-flash');
  });
});
