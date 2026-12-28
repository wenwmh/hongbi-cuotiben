import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Workbook } from 'exceljs';
import { afterEach, expect, it, vi } from 'vitest';
import { PasswordReceipt } from '@/features/auth/TemporaryPassword';
import { requestJson } from '@/lib/api';
import { OnboardButton } from './OnboardDialog';

vi.mock('@/lib/api', () => ({ requestJson: vi.fn() }));

const active = { id: 'one', name: '一班', code: '000001', createdAt: '', ownerId: 'teacher' };
const other = { ...active, id: 'two', name: '二班', code: '000002' };
const request = vi.mocked(requestJson);
const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

afterEach(() => {
  request.mockReset();
  vi.restoreAllMocks();
  if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
  else Reflect.deleteProperty(navigator, 'clipboard');
});

function openDialog() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <OnboardButton active={active} classes={[active, other]} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: '批量开户' }));
  return screen.getByLabelText('选择 Excel 或 CSV 文件');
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

const firstReceipt = '一班\t李禾\t00123\t01234567';
const bothReceipts = firstReceipt + '\n二班\t周安\t00719\t87654321';
const copyLabel = '复制成功账号及密码';
const retryLabel = '仅重试失败行（1）';

function click(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
}

async function submitRoster(count: number) {
  click('预览开户');
  fireEvent.click(await screen.findByRole('button', { name: `确认开户（${count}）` }));
  await screen.findByRole('dialog', { name: '开户结果' });
}

async function mixedResult() {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  request.mockResolvedValueOnce([{ username: '00123', status: 'new' }])
    .mockResolvedValueOnce([{ username: '00719', status: 'new' }])
    .mockResolvedValueOnce([{ username: '00123', status: 'created', temporaryPassword: '01234567' }])
    .mockRejectedValueOnce(new Error('offline'));
  openDialog();
  fireEvent.change(screen.getByLabelText('粘贴花名册'), {
    target: { value: '李禾,00123,一班\n周安,00719,二班,12345678' },
  });
  await submitRoster(2);
  expect(screen.getByText('01234567')).toBeVisible();
  expect(screen.getByText(/请求失败/)).toBeVisible();
  return writeText;
}

function mockSuccessfulRetry() {
  request.mockResolvedValueOnce([{ username: '00719', status: 'new' }])
    .mockResolvedValueOnce([{ username: '00719', status: 'created', temporaryPassword: '87654321' }]);
}

it('keeps receipts protected throughout retry and distributes both classes after submitting only failed rows', async () => {
  const writeText = await mixedResult();
  click(retryLabel);
  expect(screen.getByLabelText('粘贴花名册')).toHaveValue('周安,00719,000002');
  expect(screen.getByText('01234567')).toHaveClass('select-all', 'whitespace-pre');
  expect(screen.getByRole('button', { name: copyLabel })).toBeEnabled();
  expect(screen.getByRole('button', { name: '完成分发' })).toBeEnabled();
  tryDismiss();

  mockSuccessfulRetry();
  click('预览开户');
  await screen.findByRole('button', { name: '确认开户（1）' });
  expect(screen.getByText('01234567')).toBeVisible();
  expect(screen.getByRole('button', { name: copyLabel })).toBeEnabled();
  tryDismiss();
  click('确认开户（1）');
  expect(await screen.findByText('87654321')).toBeVisible();
  expect(screen.getByText('01234567')).toBeVisible();
  expect(screen.getByText('一班 · 成功 1 人，失败 0 人')).toBeVisible();
  expect(screen.getByText('二班 · 成功 1 人，失败 0 人')).toBeVisible();
  expect(screen.queryByText(/仅重试失败行/)).toBeNull();
  expect(request.mock.calls.slice(4).map(([path, init]) => [path, JSON.parse(String(init?.body))])).toEqual(
    [true, false].map(preview => ['/classes/two/students/onboard', {
      preview, students: [{ username: '00719', displayName: '周安' }],
    }]),
  );
  click(copyLabel);
  await screen.findByText('已复制');
  expect(writeText.mock.calls).toEqual([[bothReceipts]]);
});

it('allows manual copy and clipboard retry, then resets copied when a new receipt arrives', async () => {
  const writeText = await mixedResult();
  writeText.mockRejectedValueOnce(new Error('Permission denied'));
  click(copyLabel);
  const error = await screen.findByText('复制失败，请选中表格内容手动复制');
  expect(screen.getByText('01234567')).toHaveClass('select-all', 'whitespace-pre');
  click(copyLabel);
  await screen.findByText('已复制');
  expect(error).not.toBeInTheDocument();
  expect(writeText.mock.calls).toEqual([[firstReceipt], [firstReceipt]]);
  click(retryLabel);
  expect(screen.getByText('已复制')).toBeVisible();
  mockSuccessfulRetry();
  await submitRoster(1);
  expect(screen.queryByText('已复制')).toBeNull();
  click(copyLabel);
  await screen.findByText('已复制');
  expect(writeText).toHaveBeenLastCalledWith(bothReceipts);
});

it('retains the original receipt after another failure and forgets it on explicit close without storage writes', async () => {
  const storage = vi.spyOn(Storage.prototype, 'setItem');
  const writeText = await mixedResult();
  click(retryLabel);
  request.mockResolvedValueOnce([{ username: '00719', status: 'new' }])
    .mockRejectedValueOnce(new Error('offline'));
  await submitRoster(1);
  tryDismiss();
  expect(screen.getByText('一班 · 成功 1 人，失败 0 人')).toBeVisible();
  expect(screen.getByText('二班 · 成功 0 人，失败 1 人')).toBeVisible();
  expect(screen.getByText('01234567')).toBeVisible();
  click(copyLabel);
  await screen.findByText('已复制');
  expect(writeText).toHaveBeenCalledWith(firstReceipt);
  click('完成分发');
  expect(screen.queryByRole('dialog')).toBeNull();
  click('批量开户');
  expect(screen.getByLabelText('粘贴花名册')).toHaveValue('');
  expect(screen.queryByText('01234567')).toBeNull();
  expect(screen.queryByText(/已复制|复制成功账号及密码|完成分发/)).toBeNull();
  expect(JSON.stringify(storage.mock.calls)).not.toMatch(/01234567|12345678/);
  expect(JSON.stringify([localStorage, sessionStorage])).not.toMatch(/01234567|12345678/);
});

it('can distribute from the retry editor or abandon a failed preview after manual copy', async () => {
  const writeText = await mixedResult();
  click(retryLabel);
  click(copyLabel);
  await screen.findByText('已复制');
  expect(writeText).toHaveBeenCalledWith(firstReceipt);
  request.mockRejectedValueOnce(new Error('offline'));
  click('预览开户');
  expect(await screen.findByRole('button', { name: '确认开户（0）' })).toBeDisabled();
  tryDismiss();
  writeText.mockRejectedValueOnce(new Error('Permission denied'));
  click('已复制');
  await screen.findByText('复制失败，请选中表格内容手动复制');
  expect(screen.getByText('01234567')).toHaveClass('select-all', 'whitespace-pre');
  click('完成分发');
  expect(screen.queryByRole('dialog')).toBeNull();
  click('批量开户');
  expect(screen.queryByText('01234567')).toBeNull();
});

it('skips previously created logins pasted back into the retry and existing accounts from preview', async () => {
  const writeText = await mixedResult();
  click(retryLabel);
  fireEvent.change(screen.getByLabelText('粘贴花名册'), {
    target: { value: '李禾,00123,一班\n周安,00719,二班\n小林,00999,二班' },
  });
  request.mockResolvedValueOnce([{ username: '00719', status: 'new' }, { username: '00999', status: 'existing' }])
    .mockResolvedValueOnce([{ username: '00719', status: 'created', temporaryPassword: '87654321' }]);
  await submitRoster(1);
  expect(request).toHaveBeenCalledTimes(6);
  expect(request.mock.calls[4][0]).toBe('/classes/two/students/onboard');
  expect(JSON.parse(String(request.mock.calls[5][1]?.body)).students).toEqual([{ username: '00719', displayName: '周安' }]);
  expect(screen.getByText('已有账号')).toBeVisible();
  expect(screen.getByText('一班 · 成功 1 人，失败 0 人')).toBeVisible();
  expect(screen.getByText('二班 · 成功 1 人，失败 1 人')).toBeVisible();
  click(copyLabel);
  await screen.findByText('已复制');
  expect(writeText).toHaveBeenCalledWith(bothReceipts);
});

it.each([
  ['王五,00123,二班', '已有账号', '二班 · 成功 1 人，失败 1 人', '王五,00123,000002'],
  ['李禾,00123,二班', '已有账号', '二班 · 成功 1 人，失败 1 人', '李禾,00123,000002'],
  ['李禾,00123,三班', '班级不存在或无权限', '三班 · 成功 0 人，失败 1 人', '李禾,00123,三班'],
  ['李禾,00123,一班\n王五,00123,二班', '重名冲突', '二班 · 成功 1 人，失败 1 人', '王五,00123,000002'],
])('keeps conflicting retry rows visible without resubmitting or replacing receipts: %s', async (input, status, summary, retry) => {
  const writeText = await mixedResult();
  click(retryLabel);
  fireEvent.change(screen.getByLabelText('粘贴花名册'), { target: { value: input + '\n周安,00719,二班' } });
  mockSuccessfulRetry();
  click('预览开户');
  await screen.findByRole('button', { name: '确认开户（1）' });
  expect(screen.getByText(status)).toBeVisible();
  if (status === '已有账号') expect(screen.getByText(/本次已为「李禾」（一班）创建此账号/)).toBeVisible();
  click('确认开户（1）');
  expect(await screen.findByText(summary)).toBeVisible();
  expect(screen.getByText(status)).toBeVisible();
  expect(screen.getByText('一班 · 成功 1 人，失败 0 人')).toBeVisible();
  expect(request).toHaveBeenCalledTimes(6);
  for (const [, init] of request.mock.calls.slice(4)) {
    expect(JSON.parse(String(init?.body)).students).toEqual([{ username: '00719', displayName: '周安' }]);
  }
  click(copyLabel);
  await screen.findByText('已复制');
  expect(writeText).toHaveBeenCalledWith(bothReceipts);
  click(retryLabel);
  expect(screen.getByLabelText('粘贴花名册')).toHaveValue(retry);
});

it('allows dismissal without a distribution warning when every creation failed', async () => {
  request.mockResolvedValueOnce([{ username: '00123', status: 'new' }]).mockRejectedValueOnce(new Error('offline'));
  openDialog();
  fireEvent.change(screen.getByLabelText('粘贴花名册'), { target: { value: '李禾,00123,一班' } });
  await submitRoster(1);
  expect(screen.queryByText(/完成分发|清除所有回执/)).toBeNull();
  expect(screen.getByText('关闭')).toBeVisible();
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('shows clipboard progress only on the copy button and ignores repeat clicks', async () => {
  const writeText = await mixedResult();
  click(retryLabel);
  let finishCopy!: () => void;
  writeText.mockReturnValueOnce(new Promise<void>(resolve => { finishCopy = resolve; }));
  const copyButton = screen.getByRole('button', { name: copyLabel });
  const previewButton = screen.getByRole('button', { name: '预览开户' });
  fireEvent.click(copyButton);
  fireEvent.click(copyButton);
  expect(writeText).toHaveBeenCalledOnce();
  expect(copyButton).toHaveAttribute('aria-busy', 'true');
  expect(previewButton).not.toHaveAttribute('aria-busy');
  mockSuccessfulRetry();
  click('预览开户');
  const confirm = await screen.findByRole('button', { name: '确认开户（1）' });
  expect(confirm).not.toHaveAttribute('aria-busy');
  fireEvent.click(confirm);
  await screen.findByText('87654321');
  await act(async () => { finishCopy(); });
  expect(screen.queryByText('已复制')).toBeNull();
  click(copyLabel);
  await screen.findByText('已复制');
  expect(writeText.mock.calls).toEqual([[firstReceipt], [bothReceipts]]);
});
