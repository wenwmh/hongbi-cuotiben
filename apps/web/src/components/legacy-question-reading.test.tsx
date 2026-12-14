import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { CompositeQuestionView, normalizeDisplayChoiceOptions } from './CompositeQuestionView';
import { formatMathSummaryText, MathText, parseMathSegments } from './MathText';

describe('旧题阅读', () => {
  it('旧选项数组的换行前缀不重复显示编号', () => {
    const optionsJson = [String.raw`\nA. $\nu$`, String.raw`\r\nB. $\nabla f$`];
    expect(normalizeDisplayChoiceOptions({ optionsJson }).options).toEqual([
      { key: 'A', contentLatex: String.raw`$\nu$` },
      { key: 'B', contentLatex: String.raw`$\nabla f$` },
    ]);
  });

  it('还原旧版 DOCX 题干内选项与混合换行，保留配图可访问说明', () => {
    const stem = String.raw`1. 解方程 $2x=6$。\nA. 1\r\nB. 2` + '\nC. 3' + String.raw`\nD. 4`;
    const { container } = render(
      <CompositeQuestionView stemLatex={stem} figureCaption="方程示意图" figureImageUrl="/figure" />,
    );
    expect(container.querySelector('.math-text')?.textContent).toContain('。\nA. 1\nB. 2\nC. 3\nD. 4');
    expect(formatMathSummaryText(stem)).toBe('1. 解方程 2x=6。 A. 1 B. 2 C. 3 D. 4');
    expect(screen.getByAltText('方程示意图')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '放大查看配图：方程示意图' })).toBeInTheDocument();
    expect(screen.queryByText('方程示意图')).toBeNull();
  });

  it('正文分段与带定界符、裸命令、矩阵行分隔符交错', () => {
    const matrix = String.raw`\begin{pmatrix}m&1\\n&2\end{pmatrix}`;
    const text = String.raw`若 $x \neq 0$，则\nA. \nabla f\nB．\nu \notin A\nC、${matrix}`;
    const { container } = render(<MathText text={text} />);
    const formulas = Array.from(container.querySelectorAll('annotation'), (el) => el.textContent);
    expect(formulas).toEqual([String.raw`x \neq 0`, String.raw`\nabla f`, String.raw`\nu \notin A`, matrix]);
    expect(container.textContent).toContain('，则\nA. ');
    expect(container.textContent).toContain('\nB．');
    expect(container.textContent).toContain('\nC、');
  });

  it('保护双反斜杠、路径、命令参数和显式数学上下文', () => {
    const plain = String.raw`C:\notes\new.txt \\nA. \newcommand{\n}{x}`;
    expect(parseMathSegments(plain)).toEqual([{ type: 'text', value: plain }]);
    const formula = String.raw`\text{\nA.} + \nu`;
    expect(parseMathSegments(String.raw`题\n\[${formula}\]`)).toEqual([
      { type: 'text', value: '题\n' }, { type: 'block', value: formula },
    ]);
    expect(parseMathSegments(String.raw`甲\n乙\n\n丙`, { allowBareLatex: false })).toEqual([
      { type: 'text', value: '甲\n乙\n\n丙' },
    ]);
  });
});
