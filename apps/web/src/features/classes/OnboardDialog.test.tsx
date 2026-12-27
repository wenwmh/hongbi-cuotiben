import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { Workbook } from 'exceljs';
import { expect, it, vi } from 'vitest';
import { PasswordReceipt } from '@/features/auth/TemporaryPassword';
import { requestJson } from '@/lib/api';
import { OnboardButton } from './OnboardDialog';

vi.mock('@/lib/api', () => ({ requestJson: vi.fn() }));

const active = { id: 'one', name: '一班', code: '000001', createdAt: '', ownerId: 'teacher' };

function openDialog() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <OnboardButton active={active} classes={[active]} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: '批量开户' }));
  return screen.getByLabelText('导入 Excel 或 CSV');
}

function tryDismiss() {
  const dialog = screen.getByRole('dialog');
  expect(screen.queryByRole('button', { name: '关闭' })).toBeNull();
  fireEvent.keyDown(dialog, { key: 'Escape' });
  fireEvent.pointerDown(document.body, { button: 0, pointerType: 'mouse' });
  expect(dialog).toBeInTheDocument();
}

it('shows the specific spreadsheet error and allows editing a file preview before distribution', async () => {
  const input = openDialog();
  const book = new Workbook();
  const sheet = book.addWorksheet();
  sheet.addRow(['李禾', -719]);
  const file = Object.assign(new File([], '一班.xlsx'), { arrayBuffer: () => book.xlsx.writeBuffer() });
  fireEvent.change(input, { target: { files: [file] } });
  expect(await screen.findByText('学号或密码不能为负数')).toBeVisible();

  sheet.getCell('B1').value = 719;
  sheet.getCell('B1').numFmt = '000000;@';
  sheet.getCell('A1').value = '李\t禾';
  fireEvent.change(input, { target: { files: [file] } });
  await screen.findByText(/一班.xlsx 已读取/);
  fireEvent.click(screen.getByRole('button', { name: '预览开户' }));
  expect(await screen.findByText('错误')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '返回修改' }));
  const editor = screen.getByLabelText('粘贴花名册');
  expect(editor).toHaveValue('"李\t禾"\t000719');
  fireEvent.change(editor, { target: { value: '李禾, 000719, 一班, 01234567 ' } });
  const request = vi.mocked(requestJson);
  request.mockResolvedValueOnce([{ username: '000719', status: 'new' }])
    .mockResolvedValueOnce([{ username: '000719', status: 'created', temporaryPassword: '01234567' }]);
  fireEvent.click(screen.getByRole('button', { name: '预览开户' }));
  fireEvent.click(await screen.findByRole('button', { name: '确认开户（1）' }));
  expect(await screen.findByText('01234567')).toHaveClass('whitespace-pre');
  expect(request.mock.calls[0][1]?.body).not.toContain('01234567');
  expect(request.mock.calls[1][1]?.body).toContain('"password":"01234567"');
  tryDismiss();
  fireEvent.click(screen.getByRole('button', { name: '完成分发' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps the single-student password receipt open until explicit distribution', () => {
  const close = vi.fn();
  render(<PasswordReceipt username="00123" password="01234567" close={close} />);
  tryDismiss();
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '完成分发' }));
  expect(close).toHaveBeenCalledOnce();
});
