import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { prefs, type User } from '@hongbi/schema';
import { api } from '@/lib/api';
import { FirstPasswordPage, firstPasswordExitPath } from './FirstPasswordPage';

const student: User = {
  id: 's1', username: 'student', role: 'student', prefs: prefs.parse({}),
  disabled: false, mustChangePassword: true, createdAt: '2026-01-01T00:00:00Z',
};

afterEach(() => vi.restoreAllMocks());

it('首次改密可分别显隐三项，校验通过后保存并刷新用户', async () => {
  const cache = new QueryClient();
  const invalidate = vi.spyOn(cache, 'invalidateQueries');
  const update = vi.spyOn(api, 'updatePassword').mockResolvedValue({ ok: true });
  render(<QueryClientProvider client={cache}><FirstPasswordPage user={student} /></QueryClientProvider>);
  const save = screen.getByRole('button', { name: '保存并继续' });
  expect(save).toHaveClass('bg-[var(--action-primary)]');
  const old = screen.getByLabelText('临时密码');
  const next = screen.getByLabelText('正式密码（12–256 位）');
  const confirm = screen.getByLabelText('确认正式密码');
  for (const [input, label] of [[old, '临时密码'], [next, '正式密码'], [confirm, '确认正式密码']] as const) {
    expect(input).toHaveAttribute('type', 'password');
    fireEvent.click(screen.getByRole('button', { name: '显示' + label }));
    expect(input).toHaveAttribute('type', 'text');
    expect([old, next, confirm].filter(field => field.getAttribute('type') === 'text')).toEqual([input]);
    fireEvent.click(screen.getByRole('button', { name: '隐藏' + label }));
    expect(input).toHaveAttribute('type', 'password');
  }
  const newPassword = 'student-test-password';
  fireEvent.change(old, { target: { value: '01234567' } });
  fireEvent.change(next, { target: { value: newPassword } });
  fireEvent.change(confirm, { target: { value: 'mismatch' } });
  fireEvent.click(save);
  expect(await screen.findByRole('alert')).toHaveTextContent('两次输入的正式密码不一致');
  expect(update).not.toHaveBeenCalled();
  fireEvent.change(confirm, { target: { value: newPassword } });
  fireEvent.click(save);
  await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['me'] }));
  expect(update).toHaveBeenCalledExactlyOnceWith({ oldPassword: '01234567', newPassword });
});

// @regression HB-REG-REAL-E2E-20261229
it('首次改密退出保留班级码或站内登录去向', () => {
  expect(firstPasswordExitPath({ pathname: '/join', search: '?code=382914' })).toBe('/join?code=382914');
  expect(firstPasswordExitPath({ pathname: '/batches', search: '?code=382914' })).toBe('/join?code=382914');
  expect(firstPasswordExitPath({ pathname: '/batches', search: '?next=%2Fpapers%3Ftab%3Dbuilder' }))
    .toBe('/login?next=%2Fpapers%3Ftab%3Dbuilder');
  expect(firstPasswordExitPath({ pathname: '/batches', search: '?next=//example.org' })).toBe('/login');
});
