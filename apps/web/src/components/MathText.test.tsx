import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { formatMathSummaryText, MathText, parseMathSegments } from './MathText';

describe('MathText 公式解析、安全裸 LaTeX 与摘要格式化', () => {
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

  it('不执行 XSS 脚本且禁用 KaTeX \\href 链接注入（含裸 LaTeX 混排场景）', () => {
    const { container } = render(
      <MathText text={'<img src=x onerror=alert(1)> $\\href{javascript:alert(1)}{x}$'} />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toContain('<img src=x onerror=alert(1)>');

    const mixed = render(
      <MathText text={'<img src=x onerror=alert(1)> \\frac{1}{2} \\href{javascript:alert(1)}{click}'} />,
    );
    expect(mixed.container.querySelector('img')).toBeNull();
    expect(mixed.container.querySelector('a')).toBeNull();
    expect(mixed.container.querySelectorAll('.katex')).toHaveLength(1);
    expect(mixed.container.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('超长输入安全降级为纯文本而不阻塞渲染', () => {
    const huge = '$x$'.repeat(8000);
    const segs = parseMathSegments(huge);
    expect(segs).toEqual([{ type: 'text', value: huge }]);
  });

  it('非法定界符 LaTeX 语法优雅降级为原始源码而不崩溃', () => {
    const { container } = render(<MathText text={'测试 $\\frac{1$ 结束'} />);
    expect(container.textContent).toContain('$\\frac{1$');
    expect(container.textContent).toContain('结束');
  });

  it('普通含 =/_/ ^ 的 ASCII 文本、标识符、URL 与路径绝不误触发 KaTeX 且完整保留空格', () => {
    const plainCases = [
      'Let x = 2 and find y.',
      'user_id = 123',
      'https://a.test/?k=1&v=2',
      'score_max = 10',
      'C:\\Users\\admin\\file.txt',
      'ratio_a^2 = b_max + 1',
    ];
    for (const sample of plainCases) {
      expect(parseMathSegments(sample)).toEqual([{ type: 'text', value: sample }]);
      const { container, unmount } = render(<MathText text={sample} />);
      expect(container.querySelectorAll('.katex')).toHaveLength(0);
      expect(container.textContent).toBe(sample);
      unmount();
    }
  });

  it('旧题换行恢复跳过带空格的 LaTeX 参数并保留 Windows 路径', () => {
    const spacedTextArgument = String.raw`\text {\nA.}`;
    const windowsPath = String.raw`C:\n\a.txt`;

    expect(parseMathSegments(spacedTextArgument)).toEqual([
      { type: 'text', value: spacedTextArgument },
    ]);
    expect(parseMathSegments(windowsPath)).toEqual([{ type: 'text', value: windowsPath }]);
  });

  it('明确白名单裸 LaTeX 命令、数学环境与含 \\text{...} 均正确渲染为 KaTeX', () => {
    const frac = render(<MathText text={'\\dfrac{x+1}{2} = 3'} />);
    expect(frac.container.querySelectorAll('.katex')).toHaveLength(1);
    frac.unmount();

    const casesEnv = render(
      <MathText text={'\\begin{cases} x + y = 5 \\\\ 2x - y = 1 \\end{cases}'} />,
    );
    expect(casesEnv.container.querySelectorAll('.katex')).toHaveLength(1);
    casesEnv.unmount();

    const casesWithInnerText = render(
      <MathText
        text={'f(x) = \\begin{cases} x^2, & \\text{当 } x \\ge 0 \\\\ -x, & \\text{当 } x < 0 \\end{cases}'}
      />,
    );
    expect(casesWithInnerText.container.querySelectorAll('.katex')).toHaveLength(1);
    casesWithInnerText.unmount();

    const withTextSegs = parseMathSegments('\\dfrac{x+1}{2} = 3 \\text{，所以 } x = 5');
    expect(withTextSegs).toEqual([
      { type: 'inline', value: '\\dfrac{x+1}{2} = 3' },
      { type: 'text', value: '，所以 ' },
      { type: 'inline', value: 'x = 5' },
    ]);
    const withText = render(<MathText text={'\\dfrac{x+1}{2} = 3 \\text{，所以 } x = 5'} />);
    expect(withText.container.querySelectorAll('.katex')).toHaveLength(2);
    const rootSpan = withText.container.querySelector('.math-text')!;
    const directText = Array.from(rootSpan.childNodes)
      .filter((n) => n.nodeType === Node.TEXT_NODE)
      .map((n) => n.textContent)
      .join('');
    expect(directText).toBe('，所以 ');
  });

  it('中文与裸 LaTeX 无 \\text{} 混排时，仅数学片段进 KaTeX，中文留在普通文本节点以支持窄屏自然折行', () => {
    const sample1 = '已知 \\dfrac{x+1}{2} = 3，求 x 的值。';
    expect(parseMathSegments(sample1)).toEqual([
      { type: 'text', value: '已知 ' },
      { type: 'inline', value: '\\dfrac{x+1}{2} = 3' },
      { type: 'text', value: '，求 x 的值。' },
    ]);
    const r1 = render(<MathText text={sample1} />);
    expect(r1.container.querySelectorAll('.katex')).toHaveLength(1);
    const r1Root = r1.container.querySelector('.math-text')!;
    const r1DirectText = Array.from(r1Root.childNodes)
      .filter((n) => n.nodeType === Node.TEXT_NODE)
      .map((n) => n.textContent)
      .join('');
    expect(r1DirectText).toBe('已知 ，求 x 的值。');
    expect(r1.container.querySelector('.katex')?.textContent).not.toContain('已知');
    expect(r1.container.querySelector('.katex')?.textContent).not.toContain('求');
    r1.unmount();

    const sample2 = '如图，\\triangle ABC 中 \\angle A = 60^\\circ，求 BC。';
    expect(parseMathSegments(sample2)).toEqual([
      { type: 'text', value: '如图，' },
      { type: 'inline', value: '\\triangle ABC' },
      { type: 'text', value: ' 中 ' },
      { type: 'inline', value: '\\angle A = 60^\\circ' },
      { type: 'text', value: '，求 BC。' },
    ]);
    const r2 = render(<MathText text={sample2} />);
    expect(r2.container.querySelectorAll('.katex')).toHaveLength(2);
    const r2DirectText = Array.from(r2.container.querySelector('.math-text')!.childNodes)
      .filter((n) => n.nodeType === Node.TEXT_NODE)
      .map((n) => n.textContent)
      .join('');
    expect(r2DirectText).toBe('如图， 中 ，求 BC。');
    r2.unmount();
  });

  it('英文句子混排、半开区间、微分与括号包裹裸 LaTeX 边界精准切分', () => {
    expect(parseMathSegments('Find the value of \\frac{x+1}{2} = 3 when x is positive.')).toEqual([
      { type: 'text', value: 'Find the value of ' },
      { type: 'inline', value: '\\frac{x+1}{2} = 3' },
      { type: 'text', value: ' when x is positive.' },
    ]);

    expect(parseMathSegments('已知 $a = 1$，求 \\dfrac{a+1}{2} 的值。')).toEqual([
      { type: 'text', value: '已知 ' },
      { type: 'inline', value: 'a = 1' },
      { type: 'text', value: '，求 ' },
      { type: 'inline', value: '\\dfrac{a+1}{2}' },
      { type: 'text', value: ' 的值。' },
    ]);

    expect(parseMathSegments('(已知 \\dfrac{x+1}{2} = 3)')).toEqual([
      { type: 'text', value: '(已知 ' },
      { type: 'inline', value: '\\dfrac{x+1}{2} = 3' },
      { type: 'text', value: ')' },
    ]);

    expect(parseMathSegments('x \\in (-\\infty, 0] \\cup [1, +\\infty)')).toEqual([
      { type: 'inline', value: 'x \\in (-\\infty, 0] \\cup [1, +\\infty)' },
    ]);

    expect(parseMathSegments('\\int_0^1 x^2 \\, dx = \\frac{1}{3}')).toEqual([
      { type: 'inline', value: '\\int_0^1 x^2 \\, dx = \\frac{1}{3}' },
    ]);
  });

  it('畸形裸 LaTeX 优雅回退为原样纯文本而不崩溃、不产生伪 $ 包裹', () => {
    const malformedCases = [
      '测试 \\frac{1 结束',
      '\\frac{1}',
      '\\begin{cases} x = 1',
      '已知 \\sqrt{ 结束',
    ];
    for (const sample of malformedCases) {
      const { container, unmount } = render(<MathText text={sample} />);
      expect(container.querySelectorAll('.katex')).toHaveLength(0);
      expect(container.querySelector('code')).toBeNull();
      expect(container.textContent).toBe(sample);
      unmount();
    }
  });

  it('allowBareLatex={false} 显式关闭开关生效，仅渲染带定界符公式', () => {
    const { container } = render(
      <MathText text={'已知 $a = 1$，求 \\dfrac{x+1}{2} = 3'} allowBareLatex={false} />,
    );
    expect(container.querySelectorAll('.katex')).toHaveLength(1);
    expect(container.textContent).toContain('\\dfrac{x+1}{2} = 3');
  });

  it('formatMathSummaryText 剥离定界符并将常见数学命令转为干净可读 Unicode 摘要', () => {
    expect(formatMathSummaryText('$x^2 + 3x + 4 = 0$')).toBe('x² + 3x + 4 = 0');
    expect(formatMathSummaryText('已知 \\dfrac{x+1}{2} = 3，求 x 的值。')).toBe(
      '已知 (x+1)/2 = 3，求 x 的值。',
    );
    expect(formatMathSummaryText('如图，$\\triangle ABC$ 中 $\\angle B = 60^\\circ$。')).toBe(
      '如图，△ABC 中 ∠B = 60°。',
    );
    expect(
      formatMathSummaryText(
        '计算 $\\sqrt{x+1} \\times \\pi \\div 2 \\pm 1 \\leq 10 \\geq 0 \\neq \\infty$',
      ),
    ).toBe('计算 √(x+1) × π ÷ 2 ± 1 ≤ 10 ≥ 0 ≠ ∞');
    expect(formatMathSummaryText('\\text{原式} = \\frac{1}{2} + \\frac{a^3}{b}')).toBe(
      '原式 = 1/2 + a³/b',
    );
    expect(formatMathSummaryText('\\begin{cases} x + y = 5 \\\\ 2x - y = 1 \\end{cases}')).toBe(
      '{ x + y = 5; 2x - y = 1 }',
    );
    expect(formatMathSummaryText('user_id = 123 https://a.test/?k=1&v=2')).toBe(
      'user_id = 123 https://a.test/?k=1&v=2',
    );
    expect(formatMathSummaryText('')).toBe('');
    expect(formatMathSummaryText(null)).toBe('');
  });
});
