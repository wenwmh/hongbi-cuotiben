import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Select } from './primitives';
import { RadixSelect } from './select';

describe('Select / RadixSelect 未命中非空 value 安全回退', () => {
  it('命中已知选项（含空字符串选项）时渲染对应 label', () => {
    const onValueChange = vi.fn();
    const { rerender } = render(
      <RadixSelect
        aria-label="错因标签"
        value="calculation"
        onValueChange={onValueChange}
        placeholder="错因标签"
        options={[
          { value: '', label: '未标注' },
          { value: 'calculation', label: '计算失误' },
          { value: 'concept', label: '概念混淆' },
        ]}
      />,
    );

    const trigger = screen.getByRole('combobox', { name: '错因标签' });
    expect(trigger).toHaveTextContent('计算失误');
    expect(trigger).not.toHaveAttribute('data-placeholder');

    rerender(
      <RadixSelect
        aria-label="错因标签"
        value=""
        onValueChange={onValueChange}
        placeholder="错因标签"
        options={[
          { value: '', label: '未标注' },
          { value: 'calculation', label: '计算失误' },
        ]}
      />,
    );
    expect(screen.getByRole('combobox', { name: '错因标签' })).toHaveTextContent('未标注');
  });

  it('传入未命中 options 的非空遗留/未知 value 时回退显示 placeholder 而非空白触发框', () => {
    render(
      <Select aria-label="错因选择" value="step_omitted" placeholder="错因标签" onChange={() => {}}>
        <option value="">未标注</option>
        <option value="calculation">计算失误</option>
        <option value="case_miss">漏解/分类不全</option>
      </Select>,
    );

    const trigger = screen.getByRole('combobox', { name: '错因选择' });
    expect(trigger).toHaveTextContent('错因标签');
    expect(trigger).toHaveAttribute('data-placeholder');
  });
});
