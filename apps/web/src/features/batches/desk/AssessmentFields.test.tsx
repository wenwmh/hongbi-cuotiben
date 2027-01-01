import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { AssessmentFields, inferSource, schoolDay, useAssessmentFields } from './AssessmentFields';

// @regression HB-REG-REAL-E2E-20261229
it('以北京时间切日，出门考优先，手选来源和实际日期优先于后续改名', async () => {
  expect(schoolDay(new Date('2026-12-31T16:00:00Z'))).toBe('2027-01-01');
  expect(inferSource('单元阶段测')).toBe('exam');
  expect(inferSource('周五晚上初三思维班出门测')).toBe('exit_ticket');
  expect(inferSource('数学随堂测')).toBe('exit_ticket');
  expect(inferSource('几何出口测')).toBe('exit_ticket');
  expect(inferSource('期中出门测')).toBe('exit_ticket');
  function Form({ title }: { title: string }) {
    const fields = useAssessmentFields(title);
    return <AssessmentFields fields={fields} disabled={false} />;
  }
  const { rerender } = render(<Form title="周练" />);
  const select = screen.getByRole('combobox', { name: '测评类型' });
  expect(select).toHaveTextContent('平时作业');
  rerender(<Form title="期中出门考" />);
  expect(select).toHaveTextContent('出门考');
  fireEvent.keyDown(select, { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: '阶段考试' }));
  fireEvent.change(screen.getByLabelText('测评日期'), { target: { value: '2026-10-01' } });
  rerender(<Form title="出门考补测" />);
  expect(select).toHaveTextContent('阶段考试');
  expect(screen.getByLabelText('测评日期')).toHaveValue('2026-10-01');
});
