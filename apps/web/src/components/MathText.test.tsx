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

  it('排版无定界符的不等式组、分式和下标', () => {
    const { container } = render(
      <MathText
        allowBareLatex
        text={String.raw`\text{解不等式组}\quad\begin{cases}2(x+1)>x-1,\\\dfrac{x+5}{2}>3x.\end{cases}\text{注意下标 }A_2.`}
      />,
    );
    expect(container.querySelector('.katex .mfrac')).not.toBeNull();
    expect(container.querySelector('.katex .msupsub')).not.toBeNull();
    expect(container.querySelector('.math-text')?.firstChild?.textContent).toBe('解不等式组');
    expect(container.querySelector('code')).toBeNull();
  });

  it('裸 LaTeX 的中文说明保持为可换行文本', () => {
    const { container } = render(
      <MathText allowBareLatex text={String.raw`\text{跳绳和毽子的总数量是 }54\text{，总费用不超过 }260\text{ 元。}`} />,
    );
    expect(container.querySelectorAll('.katex')).toHaveLength(2);
    expect(container.querySelector('.math-text')?.firstChild?.textContent).toBe('跳绳和毽子的总数量是 ');
  });

  it('普通说明、带定界符公式和无效文本仍按原方式处理', () => {
    const { container, rerender } = render(<MathText allowBareLatex text="按原卷作答。" />);
    expect(container.querySelector('.katex')).toBeNull();
    expect(container.textContent).toBe('按原卷作答。');
    rerender(<MathText allowBareLatex text={'设 $x_1=2$。'} />);
    expect(container.querySelector('.katex')).not.toBeNull();
    const malformed = String.raw`\frac{1`;
    rerender(<MathText allowBareLatex text={malformed} />);
    expect(container.textContent).toBe(malformed);
    expect(container.querySelector('.katex')).toBeNull();
  });
});
