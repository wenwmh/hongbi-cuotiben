import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { Badge, Button, EmptyState, Field, FormError, Input } from './primitives';

it('小按钮为 h-8，按钮和徽标均以 12px 显示', () => {
  render(
    <>
      <Button size="sm">重试</Button>
      <Badge>待核对</Badge>
    </>,
  );
  expect(screen.getByRole('button', { name: '重试' })).toHaveClass('h-8', 'text-[12px]');
  expect(screen.getByText('待核对')).toHaveClass('text-[12px]');
});

it('表单标签、提示、错误与空态说明均以 12px 显示', () => {
  render(
    <>
      <Field label="名称" hint="请输入名称"><Input /></Field>
      <Field label="班级" error="请选择班级"><Input /></Field>
      <FormError>提交失败</FormError>
      <EmptyState title="暂无数据" description="请重试" />
    </>,
  );
  for (const text of ['名称', '请输入名称', '请选择班级', '提交失败', '请重试']) {
    expect(screen.getByText(text)).toHaveClass('text-[12px]');
  }
});
