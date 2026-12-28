import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { preflight } from './preflight';

it('remeasures wide formulas and clears the leader when a replacement scan has no polygon', async () => {
  const root = document.createElement('div');
  root.innerHTML = '<section class="lp-page"><div class="lp-content"></div></section>'.repeat(4);
  root.querySelector('.lp-content')!.innerHTML = `
    <div class="lp-original">
      <div class="lp-scan"><svg><polygon /></svg></div>
      <aside><h2>失分定位</h2><span class="katex"></span></aside>
    </div>`;
  document.body.append(root);
  const note = root.querySelector('aside')!;
  const formula = note.querySelector<HTMLElement>('.katex')!;
  const fonts = Object.getOwnPropertyDescriptor(document, 'fonts');
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } });
  try {
    vi.spyOn(note.querySelector('h2')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(120, 0));
    Object.defineProperty(note, 'clientWidth', { value: 100 });
    let width = 140;
    Object.defineProperty(formula, 'offsetWidth', {
      get: () => formula.classList.contains('lp-wide') ? 100 : width,
    });
    await preflight(root);
    expect(formula).toHaveClass('lp-wide');
    expect(note.style.getPropertyValue('--leader')).toBe('120px');
    root.querySelector('polygon')!.remove();
    width = 40;
    await preflight(root);
    expect(formula).not.toHaveClass('lp-wide');
    expect(note.style.getPropertyValue('--leader')).toBe('');
    const css = readFileSync('src/features/batches/lesson-print/sections.css', 'utf8');
    expect(css).toContain('width: var(--leader, 0)');
  } finally {
    if (fonts) Object.defineProperty(document, 'fonts', fonts);
    else Reflect.deleteProperty(document, 'fonts');
    root.remove();
  }
});
