import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { InternalRoster } from './InternalRoster';

afterEach(() => vi.unstubAllGlobals());

// @invariant HB-INV-CLASSROOM-IMPORT
it('内部名单仅提交姓名，保留重名行供修正，完成后直接回到名册', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json([{ status: 'created' }, { status: 'existing', reason: '本班已有同名学生' }]))
    .mockResolvedValueOnce(Response.json([{ status: 'created' }]));
  vi.stubGlobal('fetch', fetch);
  render(<AppProviders><InternalRoster classId="class1" name="一班" /></AppProviders>);
  fireEvent.click(screen.getByRole('button', { name: /录入学生名单/ }));
  fireEvent.change(screen.getByLabelText('学生姓名'), { target: { value: '小李\n\n 小明 ' } });
  fireEvent.click(screen.getByRole('button', { name: '录入 2 人' }));
  await screen.findByText(/小明 · 本班已有同名学生/);
  const [path, options] = fetch.mock.calls[0];
  expect(path).toBe('/api/classes/class1/students/onboard');
  expect(JSON.parse(options.body)).toEqual({
    internal: true, preview: false, students: [{ displayName: '小李' }, { displayName: '小明' }],
  });
  const input = screen.getByLabelText('学生姓名');
  expect(input).toHaveValue('小明');
  fireEvent.change(input, { target: { value: '小明 02' } });
  fireEvent.click(screen.getByRole('button', { name: '录入 1 人' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});
