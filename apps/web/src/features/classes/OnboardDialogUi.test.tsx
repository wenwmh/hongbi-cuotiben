import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { requestJson } from '@/lib/api';
import { OnboardButton } from './OnboardDialog';

vi.mock('@/lib/api', () => ({ requestJson: vi.fn() }));

function openDialog() {
  const active = { id: 'one', name: '一班', code: '000001', createdAt: '', ownerId: 'teacher' };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <OnboardButton active={active} classes={[active]} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: '批量开户' }));
  const dialog = within(screen.getByRole('dialog'));
  async function primary(name: string) {
    const action = await dialog.findByRole('button', { name });
    const primaryButtons = dialog.getAllByRole('button').filter(button =>
      button.classList.contains('bg-[var(--action-primary)]'));
    expect(primaryButtons).toEqual([action]);
    return action;
  }

  return { dialog, primary };
}

it('中文文件选择支持清除和重选，录入、预览、回执各有唯一主操作', async () => {
  const { dialog, primary } = openDialog();
  const file = Object.assign(new File([], '名单.csv'), { text: async () => '李禾,00123' });
  const input = dialog.getByLabelText('选择 Excel 或 CSV 文件');
  expect(input).toHaveClass('sr-only');
  expect(input.closest('label')).toHaveClass('relative', 'focus-within:ring-[var(--accent-link)]');
  expect(input).toHaveAttribute('accept', '.xlsx,.csv');
  expect(input).toHaveAccessibleDescription(/5 MB/);
  fireEvent.change(input, { target: { files: [file] } });
  expect(input).toBeDisabled();
  expect(await dialog.findByText(/名单.csv 已读取/)).toBeVisible();
  fireEvent.click(dialog.getByRole('button', { name: '清除文件' }));
  expect(dialog.getByLabelText('粘贴花名册')).toHaveValue('');
  fireEvent.change(input, { target: { files: [file] } });
  await dialog.findByText(/名单.csv 已读取/);
  vi.mocked(requestJson).mockResolvedValueOnce([{ username: '00123', status: 'new' }])
    .mockResolvedValueOnce([{ username: '00123', status: 'created', temporaryPassword: '01234567' }]);
  fireEvent.click(await primary('预览开户'));
  fireEvent.click(await primary('确认开户（1）'));
  await primary('复制成功账号及密码');
});

it('开户全部失败时以重试为唯一主操作，返回后可再次预览', async () => {
  const { dialog, primary } = openDialog();
  fireEvent.change(dialog.getByLabelText('粘贴花名册'), { target: { value: '李禾,00123' } });
  vi.mocked(requestJson).mockResolvedValueOnce([{ username: '00123', status: 'new' }])
    .mockRejectedValueOnce(new Error('offline'));
  fireEvent.click(await primary('预览开户'));
  fireEvent.click(await primary('确认开户（1）'));
  fireEvent.click(await primary('仅重试失败行（1）'));
  await primary('预览开户');
  expect(dialog.getByLabelText('粘贴花名册')).toHaveValue('李禾,00123,000001');
});
