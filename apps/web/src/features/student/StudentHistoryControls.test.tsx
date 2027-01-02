import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { StudentMistakesPage } from './StudentMistakesPage';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function pickSelect(label: string, name: string) {
  const trigger = screen.getByRole('combobox', { name: label });
  fireEvent.keyDown(trigger, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('option', { name }));
}

async function pickMulti(triggerName: string, optionLabel: string) {
  fireEvent.click(screen.getByRole('button', { name: triggerName }));
  fireEvent.click(await screen.findByRole('checkbox', { name: optionLabel }));
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
it('学生端首屏今日复习卡置于导出工具条之上，且 0 错题时隐藏禁用导出按钮', async () => {
  vi.stubGlobal('fetch', async (input: string) => {
    const { pathname } = new URL(input, 'http://localhost');
    if (pathname === '/api/me') return Response.json({ id: 's', role: 'student', prefs: {} });
    if (pathname === '/api/student/mistakes') {
      return Response.json([{
        id: 'm1', title: '计算', stemLatex: '求和',
        studentWrongLatex: '', analysisLatex: '', correctionCount: 0, corrections: [],
        createdAt: '2026-04-03T00:00:00Z', updatedAt: '2026-04-03T00:00:00Z',
      }]);
    }
    return Response.json([]);
  });
  render(<AppProviders><MemoryRouter initialEntries={['/student/mistakes']}><StudentMistakesPage /></MemoryRouter></AppProviders>);
  const todayCard = await screen.findByRole('region', { name: '今日建议复习' });
  const detailsToggle = screen.getByText('导出二刷卷与时间范围');
  expect(todayCard.compareDocumentPosition(detailsToggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(document.querySelectorAll('select')).toHaveLength(0);
});

// @regression HB-REG-REAL-E2E-20261229
it('学生二刷下载沿用列表的多选来源与时间范围，不附错解，支持无日期提示与恢复', async () => {
  const queries: string[] = [];
  const exported = vi.fn();
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const { pathname, search, searchParams } = new URL(input, 'http://localhost');
    if (pathname === '/api/me') return Response.json({ id: 's', role: 'student', prefs: {} });
    if (pathname === '/api/student/mistakes/export') {
      exported(init.method, JSON.parse(String(init.body)));
      return new Response('worksheet', { headers: { 'Content-Type': 'text/html' } });
    }
    if (pathname === '/api/student/mistakes') {
      queries.push(search);
      if (searchParams.has('from') && searchParams.get('includeUndated') !== 'true') return Response.json([]);
      return Response.json([{
        id: searchParams.has('from') ? 'window-item' : 'all', title: '计算', stemLatex: '求和',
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
  await screen.findByRole('list', { name: '错题目录' });
  fireEvent.click(screen.getByText('导出二刷卷与时间范围'));

  await pickSelect('复习时间', '近 90 天（本季）');
  await waitFor(() => expect(screen.getByText(/当前时间范围暂无已标日期错题/)).toBeVisible());
  // 0 错题时隐藏导出与打印按钮
  expect(screen.queryByRole('button', { name: /导出 A4 二刷卷/ })).toBeNull();
  expect(screen.queryByRole('button', { name: '打印 / 另存为 PDF' })).toBeNull();

  fireEvent.click(screen.getByRole('checkbox', { name: '含早期未标日期错题' }));
  await waitFor(() => expect(queries.some((q) => q.includes('includeUndated=true'))).toBe(true));
  fireEvent.click(await screen.findByRole('button', { name: /导出 A4 二刷卷 · 1 题/ }));
  await waitFor(() => expect(click).toHaveBeenCalledOnce());
  expect(exported).toHaveBeenCalledWith('POST', expect.objectContaining({
    source: 'exam', includeUndated: true, mistakeIds: ['window-item'], includeAnswers: false, includeStudentWrong: false,
  }));

  fireEvent.click(screen.getByLabelText('附已开放的答案与解析'));
  fireEvent.click(screen.getByRole('button', { name: '打印 / 另存为 PDF' }));
  expect(await screen.findByTitle('二刷练习卷')).toHaveAttribute('src', 'blob:worksheet');
  expect(exported).toHaveBeenLastCalledWith('POST', expect.objectContaining({
    includeAnswers: true, includeAnalysis: true, includeStudentWrong: false,
  }));
  unmount();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:worksheet');
});

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
it('学生端来源采用多选胶囊，勾选作业+出门考自动映射 daily 参数并支持清空', async () => {
  const queries: string[] = [];
  vi.stubGlobal('fetch', async (input: string) => {
    const { pathname, search } = new URL(input, 'http://localhost');
    if (pathname === '/api/me') return Response.json({ id: 's', role: 'student', prefs: {} });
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
  render(<AppProviders><MemoryRouter initialEntries={['/student/mistakes']}><StudentMistakesPage /></MemoryRouter></AppProviders>);
  await screen.findByRole('list', { name: '错题目录' });
  fireEvent.click(screen.getByText('导出二刷卷与时间范围'));
  await pickMulti('测评来源', '平时作业');
  await waitFor(() => expect(queries.at(-1)).toBe('?source=homework'));
  await pickMulti('测评来源', '出门考');
  await waitFor(() => expect(queries.at(-1)).toBe('?source=daily'));
  fireEvent.click(screen.getByRole('button', { name: '测评来源' }));
  fireEvent.click(await screen.findByRole('button', { name: '清空' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '测评来源' })).toHaveTextContent('来源'));
  expect(queries).toEqual(['', '?source=homework', '?source=daily']);
});
