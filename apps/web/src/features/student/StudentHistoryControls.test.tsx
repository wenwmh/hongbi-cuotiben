import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { StudentMistakesPage } from './StudentMistakesPage';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// @regression HB-REG-REAL-E2E-20261229
it('学生二刷下载沿用列表的来源与测评日，选取当前结果，不附错解', async () => {
  const dates: string[] = [];
  const exported = vi.fn();
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const { pathname, searchParams } = new URL(input, 'http://localhost');
    if (pathname === '/api/me') return Response.json({ id: 's', role: 'student', prefs: {} });
    if (pathname === '/api/student/mistakes/export') {
      exported(init.method, JSON.parse(String(init.body)));
      return new Response('worksheet', { headers: { 'Content-Type': 'text/html' } });
    }
    if (pathname === '/api/student/mistakes') {
      dates.push(searchParams.get('from') ?? '');
      return Response.json([{
        id: searchParams.has('from') ? 'spring' : 'all', title: '计算', stemLatex: '求和',
        studentWrongLatex: '', analysisLatex: '', correctionCount: 0, corrections: [],
        createdAt: '2026-04-03T00:00:00Z', updatedAt: '2026-04-03T00:00:00Z',
      }]);
    }
    return Response.json([]);
  });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:worksheet');
    static revokeObjectURL = vi.fn();
  });
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const { unmount } = render(<AppProviders><MemoryRouter initialEntries={['/student/mistakes?source=exam']}>
    <StudentMistakesPage />
  </MemoryRouter></AppProviders>);
  const year = new Date().getFullYear();
  await screen.findByRole('list', { name: '错题目录' });
  fireEvent.change(screen.getByLabelText('复习时间'), { target: { value: '春季期中' } });
  await waitFor(() => expect(dates).toContain(year + '-04-01'));
  fireEvent.click(await screen.findByRole('button', { name: /导出 A4 二刷卷 · 1 题/ }));
  await waitFor(() => expect(click).toHaveBeenCalledOnce());
  expect(exported).toHaveBeenCalledWith('POST', {
    from: year + '-04-01', to: year + '-05-11', window: 'midterm', source: 'exam', mistakeIds: ['spring'],
    format: 'html', includeAnswers: false, includeAnalysis: false, includeStudentWrong: false,
  });
  fireEvent.click(screen.getByLabelText('附已开放的答案与解析'));
  fireEvent.click(screen.getByRole('button', { name: '打印 / 另存为 PDF' }));
  expect(await screen.findByTitle('二刷练习卷')).toHaveAttribute('src', 'blob:worksheet');
  expect(exported).toHaveBeenLastCalledWith('POST', expect.objectContaining({
    includeAnswers: true, includeAnalysis: true, includeStudentWrong: false,
  }));
  expect(click).toHaveBeenCalledOnce();
  unmount();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:worksheet');
});

// @regression HB-REG-REAL-E2E-20261229
it('学生端测评来源支持作业+出门考，切换季度与来源互相保留筛选并联动导出', async () => {
  const queries: string[] = [];
  const exported = vi.fn();
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const { pathname, search } = new URL(input, 'http://localhost');
    if (pathname === '/api/me') return Response.json({ id: 's', role: 'student', prefs: {} });
    if (pathname === '/api/student/mistakes/export') {
      exported(JSON.parse(String(init.body)));
      return new Response('worksheet', { headers: { 'Content-Type': 'text/html' } });
    }
    if (pathname === '/api/student/mistakes') {
      queries.push(search);
      return Response.json([{
        id: 'm1', title: '日常错题', stemLatex: '解方程',
        studentWrongLatex: '', analysisLatex: '', correctionCount: 0, corrections: [],
        createdAt: '2026-02-03T00:00:00Z', updatedAt: '2026-02-03T00:00:00Z',
      }]);
    }
    return Response.json([]);
  });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:daily');
    static revokeObjectURL = vi.fn();
  });
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  render(<AppProviders><MemoryRouter initialEntries={['/student/mistakes']}>
    <StudentMistakesPage />
  </MemoryRouter></AppProviders>);
  const year = new Date().getFullYear();
  await screen.findByRole('list', { name: '错题目录' });

  const sourceSelect = screen.getByLabelText('测评来源');
  const periodSelect = screen.getByLabelText('复习时间');

  fireEvent.change(sourceSelect, { target: { value: 'daily' } });
  await waitFor(() => expect(queries).toContain('?source=daily'));

  fireEvent.change(periodSelect, { target: { value: '第一季度' } });
  await waitFor(() => expect(queries).toContain(`?source=daily&window=quarter&from=${year}-01-01&to=${year}-04-01`));

  fireEvent.click(await screen.findByRole('button', { name: /导出 A4 二刷卷 · 1 题/ }));
  await waitFor(() => expect(click).toHaveBeenCalledOnce());
  expect(exported).toHaveBeenLastCalledWith({
    source: 'daily', window: 'quarter', from: `${year}-01-01`, to: `${year}-04-01`,
    mistakeIds: ['m1'], format: 'html', includeAnswers: false, includeAnalysis: false, includeStudentWrong: false,
  });

  fireEvent.change(periodSelect, { target: { value: '全部时间' } });
  expect(sourceSelect).toHaveValue('daily');
  expect(screen.queryByText(/当前范围/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /导出 A4 二刷卷 · 1 题/ }));
  await waitFor(() => expect(click).toHaveBeenCalledTimes(2));
  expect(exported).toHaveBeenLastCalledWith({
    source: 'daily',
    mistakeIds: ['m1'], format: 'html', includeAnswers: false, includeAnalysis: false, includeStudentWrong: false,
  });

  fireEvent.change(periodSelect, { target: { value: '第二季度' } });
  await waitFor(() => expect(queries.at(-1)).toBe(`?source=daily&window=quarter&from=${year}-04-01&to=${year}-07-01`));
  fireEvent.change(sourceSelect, { target: { value: '' } });
  await waitFor(() => expect(queries.at(-1)).toBe(`?window=quarter&from=${year}-04-01&to=${year}-07-01`));
});

// @regression HB-REG-CARBON-WAVE3-20270101
it('学生端选择校历窗口时提示早期无日期错题，勾选「含早期未标日期错题」透传 includeUndated 并联动导出', async () => {
  const queries: string[] = [];
  const exported = vi.fn();
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const { pathname, search, searchParams } = new URL(input, 'http://localhost');
    if (pathname === '/api/me') return Response.json({ id: 's', role: 'student', prefs: {} });
    if (pathname === '/api/student/mistakes/export') {
      exported(JSON.parse(String(init.body)));
      return new Response('worksheet', { headers: { 'Content-Type': 'text/html' } });
    }
    if (pathname === '/api/student/mistakes') {
      queries.push(search);
      if (searchParams.has('from') && searchParams.get('includeUndated') !== 'true') {
        return Response.json([]);
      }
      return Response.json([{
        id: 'undated-1', title: '早期错题', stemLatex: '解不等式',
        studentWrongLatex: '', analysisLatex: '', correctionCount: 0, corrections: [],
        createdAt: '2026-01-02T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z',
      }]);
    }
    return Response.json([]);
  });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:undated');
    static revokeObjectURL = vi.fn();
  });
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  render(<AppProviders><MemoryRouter initialEntries={['/student/mistakes']}>
    <StudentMistakesPage />
  </MemoryRouter></AppProviders>);
  const year = new Date().getFullYear();
  await screen.findByRole('list', { name: '错题目录' });
  expect(screen.queryByLabelText('含早期未标日期错题')).toBeNull();

  fireEvent.change(screen.getByLabelText('复习时间'), { target: { value: '第一季度' } });
  expect(await screen.findByText(/当前校历窗口暂无已标日期错题/)).toBeVisible();
  const includeToggle = screen.getByLabelText('含早期未标日期错题');
  expect(includeToggle).not.toBeChecked();

  fireEvent.click(includeToggle);
  await waitFor(() => expect(queries).toContain(`?window=quarter&from=${year}-01-01&to=${year}-04-01&includeUndated=true`));
  expect(screen.queryByText(/当前校历窗口暂无已标日期错题/)).toBeNull();

  fireEvent.change(screen.getByLabelText('测评来源'), { target: { value: 'exit_ticket' } });
  await waitFor(() => expect(queries.at(-1)).toBe(`?source=exit_ticket&window=quarter&from=${year}-01-01&to=${year}-04-01&includeUndated=true`));

  fireEvent.click(await screen.findByRole('button', { name: /导出 A4 二刷卷 · 1 题/ }));
  await waitFor(() => expect(click).toHaveBeenCalledOnce());
  expect(exported).toHaveBeenLastCalledWith({
    source: 'exit_ticket', window: 'quarter', from: `${year}-01-01`, to: `${year}-04-01`, includeUndated: true,
    mistakeIds: ['undated-1'], format: 'html', includeAnswers: false, includeAnalysis: false, includeStudentWrong: false,
  });

  fireEvent.click(includeToggle);
  await waitFor(() => expect(queries.at(-1)).toBe(`?source=exit_ticket&window=quarter&from=${year}-01-01&to=${year}-04-01`));
  fireEvent.click(await screen.findByRole('button', { name: '切回「全部时间」' }));
  await waitFor(() => expect(queries.at(-1)).toBe('?source=exit_ticket'));
  expect(screen.queryByLabelText('含早期未标日期错题')).toBeNull();
});
