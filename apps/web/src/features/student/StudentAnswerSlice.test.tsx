import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { StudentAnswerSlice } from './StudentAnswerSlice';
import { StudentMistakesPage } from './StudentMistakesPage';

const slice = '/api/results/r1/slice';
const label = /我的原卷作答与辅助线切片/;

afterEach(() => vi.unstubAllGlobals());

function openBook(path = '/student/mistakes') {
  const original = window.matchMedia;
  const desktop = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', (query: string) => query === '(min-width: 48rem)' ? desktop : original(query));
  vi.stubGlobal('fetch', async (input: string) => {
    const { pathname } = new URL(input, 'http://localhost');
    if (pathname === '/api/me') return Response.json({ id: 's1', role: 'student', prefs: {} });
    if (pathname === '/api/student/mistakes') return Response.json([{
      id: 'm1', title: '三角形面积', stemLatex: '求面积', studentWrongLatex: '', analysisLatex: '',
      answerSliceUrl: slice, favorite: false, mastered: false, corrected: false,
      correctionCount: 0, corrections: [], source: { questionResultId: 'r1', questionNo: '1' },
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    }]);
    return Response.json([]);
  });
  render(
    <AppProviders>
      <MemoryRouter initialEntries={[path]}><StudentMistakesPage /></MemoryRouter>
    </AppProviders>,
  );
  return (isMobile: boolean) => act(() => {
    desktop.matches = !isMobile;
    desktop.dispatchEvent(new Event('change'));
  });
}

it('手机目录不挂载切片，打开详情后加载失败可重试，返回目录和桌面切换跟随可见性', async () => {
  const setMobile = openBook();
  const list = await screen.findByRole('list', { name: '错题目录' });
  expect(screen.queryByAltText(label)).toBeNull();
  fireEvent.click(within(list).getByRole('button', { name: /三角形面积/ }));
  fireEvent.error(await screen.findByAltText(label));
  expect(screen.getByText('作答切片加载失败')).toBeVisible();
  const retry = screen.getByRole('button', { name: '重新加载' });
  expect(retry.parentElement?.closest('button')).toBeNull();
  fireEvent.click(retry);
  expect(screen.getByAltText(label)).toHaveAttribute('src', slice + '?_retry=1');
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '返回错题目录' }));
  expect(screen.queryByAltText(label)).toBeNull();
  setMobile(false);
  expect(screen.getByAltText(label)).toHaveAttribute('src', slice);
  setMobile(true);
  expect(screen.queryByAltText(label)).toBeNull();
});

it('移动端作业专注队列直接展示作答切片', async () => {
  openBook('/student/mistakes?assignmentId=a1&queue=r1');
  expect(await screen.findByAltText(label)).toHaveAttribute('src', slice);
});

it('缺少 matchMedia 时仍可查看作答切片', () => {
  vi.stubGlobal('matchMedia', undefined);
  render(<StudentAnswerSlice src={slice} hiddenOnMobile />);
  expect(screen.getByAltText(label)).toHaveAttribute('src', slice);
});

it('旧版媒体查询通过 addListener 跟随宽度变化，卸载时移除同一监听器', () => {
  const desktop = {
    matches: false,
    addListener: vi.fn<(listener: () => void) => void>(),
    removeListener: vi.fn(),
  };
  const matchMedia = vi.fn(() => desktop);
  vi.stubGlobal('matchMedia', matchMedia);
  const { unmount } = render(<StudentAnswerSlice src={slice} hiddenOnMobile />);
  expect(matchMedia).toHaveBeenCalledWith('(min-width: 48rem)');
  expect(screen.queryByAltText(label)).toBeNull();
  const [update] = desktop.addListener.mock.calls[0];
  desktop.matches = true;
  act(update);
  expect(screen.getByAltText(label)).toHaveAttribute('src', slice);
  unmount();
  expect(desktop.removeListener).toHaveBeenCalledExactlyOnceWith(update);
});
