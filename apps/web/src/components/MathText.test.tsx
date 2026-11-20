import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { MathText, parseMathSegments } from './MathText';

describe('MathText 公式解析、安全与资源防护', () => {
  it('正确切分纯文本、行内公式与块级公式', () => {
    const segs = parseMathSegments('解方程 $x^2 - 1 = 0$ 得到 $$x = \\pm 1$$。');
    expect(segs).toEqual([
      { type: 'text', value: '解方程 ' },
      { type: 'inline', value: 'x^2 - 1 = 0' },
      { type: 'text', value: ' 得到 ' },
      { type: 'block', value: 'x = \\pm 1' },
      { type: 'text', value: '。' },
    ]);
  });

  it('不执行 XSS 脚本且禁用 KaTeX \\href 链接注入', () => {
    const { container } = render(
      <MathText text={'<img src=x onerror=alert(1)> $\\href{javascript:alert(1)}{x}$'} />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('超长输入安全降级为纯文本而不阻塞渲染', () => {
    const huge = '$x$'.repeat(8000);
    const segs = parseMathSegments(huge);
    expect(segs).toEqual([{ type: 'text', value: huge }]);
  });

  it('非法 LaTeX 语法优雅降级为原始源码而不崩溃', () => {
    const { container } = render(<MathText text={'测试 $\\frac{1$ 结束'} />);
    expect(container.textContent).toContain('$\\frac{1$');
    expect(container.textContent).toContain('结束');
  });
});
