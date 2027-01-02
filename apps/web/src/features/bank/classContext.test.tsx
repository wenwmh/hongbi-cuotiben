import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { AppShell } from '@/app/AppShell';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { paperExportApi } from '@/lib/paperExportApi';
import { AppProviders } from '@/app/providers';
import { MistakesPage } from '../mistakes/MistakesPage';
import { PapersPage } from '../papers/PapersPage';
import { pageSize } from './catalog';

const classes = [
  { id: 'a', name: '一班' },
  { id: 'b', name: '二班' },
  { id: 'empty', name: '三班' },
];
const batches = [
  { id: 'a1', classId: 'a', title: '一班周练', counts: { done: 1 } },
  { id: 'b1', classId: 'b', title: '二班周练', counts: { done: 1 } },
  { id: 'b2', classId: 'b', title: '二班月考', counts: { done: 1 } },
];
const reportRequests: string[] = [];

beforeEach(() => {
  reportRequests.length = 0;
  vi.stubGlobal('fetch', async (input: string) => {
    const { pathname, searchParams } = new URL(input, 'http://localhost');
    if (pathname === '/api/me') return Response.json({ id: 'teacher', role: 'teacher', prefs: {} });
    if (pathname === '/api/classes') return Response.json(classes);
    if (pathname === '/api/batches/summary') return Response.json(batches);
    if (pathname.endsWith('/report')) {
      reportRequests.push(pathname);
      return Response.json({ reportGate: { canGenerate: false, blockers: [] } }, { status: 409 });
    }
    if (pathname === '/api/questions') {
      const classId = searchParams.get('classId');
      const items = classId
        ? [
            {
              id: 'q',
              kind: 'fill',
              poolStatus: 'verified',
              stemLatex: '计算',
              knowledgePoints: [],
              defaultMaxScore: 3,
              usageCount: 0,
              classErrorRate: classId === 'empty' ? null : classId === 'a' ? 0.2 : 0.6,
              classApplicableCount: classId === 'empty' ? 0 : 5,
            },
          ]
        : [];
      const total = searchParams.get('q') === '多页' ? pageSize + 1 : items.length;
      return Response.json({ items, total });
    }
    if (pathname.endsWith('/students')) {
      const name = pathname.includes('/a/') ? '小明' : '小林';
      return Response.json([
        { id: name, username: name },
        { id: 'shared', username: '小雨' },
      ]);
    }
    if (pathname.endsWith('/mistakes')) {
      return Response.json({
        items: [
          {
            questionId: 'q',
            questionResultId: 'result',
            questionNo: '1',
            batchId: 'batch',
            batchTitle: '作业',
            submissionId: 's',
            stemLatex: '计算',
            kind: 'fill',
            topics: [pathname.includes('/a/') ? '圆' : '代数'],
          },
        ],
      });
    }
    return Response.json([]);
  });
});

afterEach(() => vi.unstubAllGlobals());

function openPage(url: string) {
  const router = createMemoryRouter(
    [
      { path: '/papers', element: <PapersPage /> },
      { path: '/mistakes', element: <MistakesPage /> },
    ],
    { initialEntries: [url] },
  );
  const page = render(
    <AppProviders>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return {
    ...page,
    router,
    params: () => new URLSearchParams(router.state.location.search),
    navigate: (next: string) =>
      act(async () => {
        await router.navigate(next);
      }),
  };
}

async function select(label: string, name: string) {
  const trigger = screen.getByRole('combobox', { name: label });
  fireEvent.keyDown(trigger, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('option', { name }));
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
it('题库统计跟随顶栏切班，移除重复班级下拉，切班保留检索条件，移除 classId 回到首班', async () => {
  const { params, navigate } = openPage('/papers?tab=pool&classId=b&q=计算');
  expect(await screen.findByText('60%')).toBeVisible();
  expect(screen.queryByRole('combobox', { name: '统计班级' })).toBeNull();
  await navigate('/papers?tab=pool&classId=a&q=计算');
  expect(await screen.findByText('20%')).toBeVisible();
  await navigate('/papers?tab=pool&classId=b&q=计算');
  expect(Object.fromEntries(params())).toEqual({ tab: 'pool', classId: 'b', q: '计算' });
  expect(await screen.findByText('60%')).toBeVisible();
  await navigate('/papers?tab=pool');
  expect(await screen.findByText('20%')).toBeVisible();
});

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
it('全部班级下点击「题干 / 图片查重 →」不会把统计用的首班写入 URL', async () => {
  const { params } = openPage('/papers?tab=pool');
  await screen.findByText('20%');
  expect(screen.queryByRole('link', { name: '试卷管理 →' })).toBeNull();
  fireEvent.click(screen.getByRole('link', { name: '题干 / 图片查重 →' }));
  expect(Object.fromEntries(params())).toEqual({ tab: 'search' });
});

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
it('二班题库往返查重与试卷管理时保留班级与统计数据', async () => {
  const { params, router } = openPage('/papers?tab=pool&classId=b');
  await screen.findByText('60%');
  fireEvent.click(await screen.findByRole('link', { name: /题干 \/ 图片查重/ }));
  await screen.findByRole('heading', { name: '试卷查重' });
  expect(Object.fromEntries(params())).toEqual({ tab: 'search', classId: 'b' });
  fireEvent.click(screen.getByRole('button', { name: '返回试卷' }));
  expect(Object.fromEntries(params())).toEqual({ tab: 'papers', classId: 'b' });
  await act(async () => {
    await router.navigate(-1);
    await router.navigate(-1);
  });
  expect(params().get('classId')).toBe('b');
  expect(await screen.findByText('60%')).toBeVisible();
});

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
it('零有效判分的题目仍可在筛选弹层启用隐藏，勾选时列表为批量操作留出空间', async () => {
  openPage('/papers?tab=pool&classId=empty');
  await screen.findByText('暂无已核分数据');
  fireEvent.click(screen.getByRole('button', { name: '更多筛选' }));
  const hide = await screen.findByRole('switch', { name: '隐藏已有判分的题' });
  await waitFor(() => expect(hide).toBeEnabled());
  fireEvent.click(hide);
  expect(hide).toBeChecked();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  const list = screen.getByRole('list', { name: '题库列表' });
  expect(within(list).getByText('暂无已核分数据')).toBeVisible();
  const checkbox = within(list).getByRole('checkbox');
  fireEvent.click(checkbox);
  expect(list).toHaveClass('pb-24', 'max-sm:pb-36');
  const bar = screen.getByRole('group', { name: '批量操作' });
  expect(bar).toHaveClass(
    '[&_button]:focus-visible:outline-solid!', '[&_button]:focus-visible:outline-white!',
    '[&_button]:focus-visible:outline-2!', '[&_button]:focus-visible:outline-offset-2!',
  );
  expect(within(bar).getByRole('button', { name: '一键组卷' }))
    .toHaveClass('bg-[var(--bg-surface)]', 'text-[var(--ink-primary)]');
  fireEvent.click(checkbox);
  expect(list).not.toHaveClass('pb-24');
});

it('多页题库将悬浮条留白置于翻页按钮之后', async () => {
  openPage('/papers?tab=pool&classId=a&q=多页');
  const next = await screen.findByRole('button', { name: '下一页' });
  const list = screen.getByRole('list', { name: '题库列表' });
  const checkbox = within(list).getByRole('checkbox');
  fireEvent.click(checkbox);
  expect(list).not.toHaveClass('pb-24');
  expect(next.parentElement).toHaveClass('pb-24', 'max-sm:pb-36');
  fireEvent.click(checkbox);
  expect(next.parentElement).not.toHaveClass('pb-24');
});

it('切学生更新当前链接，刷新和同班前进后退跟随链接并清除旧选择', async () => {
  const base = '/mistakes?view=history&classId=a';
  const page = openPage(base);
  await screen.findByRole('heading', { name: '小明' });
  expect(await screen.findByText(/共 1 道错题/)).toBeVisible();
  fireEvent.click(within(screen.getByRole('list', { name: '学生列表' })).getByRole('button', { name: /小雨/ }));
  expect(Object.fromEntries(page.params())).toEqual({ view: 'history', classId: 'a', studentId: 'shared' });
  const link = '/mistakes' + page.router.state.location.search;
  page.unmount();

  const { router, navigate } = openPage(link);
  expect(await screen.findByRole('heading', { name: '小雨' })).toBeVisible();
  await navigate(base);
  await screen.findByRole('heading', { name: '小明' });
  fireEvent.click(screen.getByRole('button', { name: '考点筛选' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: '圆' }));
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  fireEvent.click(await screen.findByRole('checkbox', { name: '选入二刷卷第 1 题' }));
  await act(async () => { await router.navigate(-1); });
  expect(await screen.findByRole('heading', { name: '小雨' })).toBeVisible();
  expect(screen.getByRole('button', { name: '考点筛选' })).toHaveTextContent('考点');
  expect(await screen.findByRole('checkbox', { name: '选入二刷卷第 1 题' })).not.toBeChecked();
  await act(async () => { await router.navigate(1); });
  expect(await screen.findByRole('heading', { name: '小明' })).toBeVisible();
});

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
it('历史错题保留初始学生深链，顶栏切班重置学生、勾选和考点', async () => {
  const { params, navigate } = openPage('/mistakes?view=history&classId=a&studentId=shared');
  expect(await screen.findByRole('heading', { name: '小雨' })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '考点筛选' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: '圆' }));
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  fireEvent.click(await screen.findByRole('checkbox', { name: '选入二刷卷第 1 题' }));
  await navigate('/mistakes?view=history&classId=b&studentId=shared');
  expect(await screen.findByRole('heading', { name: '小林' })).toBeVisible();
  expect(params().has('studentId')).toBe(false);
  expect(screen.getByRole('button', { name: '考点筛选' })).toHaveTextContent('考点');
  expect(await screen.findByRole('checkbox', { name: '选入二刷卷第 1 题' })).not.toBeChecked();
});

it('报告先按班级过滤再解析批次，空班不请求其他班报告', async () => {
  const { params, navigate } = openPage('/mistakes?view=report&classId=b&batchId=a1');
  await screen.findByRole('alert');
  expect(reportRequests).toEqual(['/api/batches/b1/report']);
  expect(screen.getByRole('combobox', { name: '讲评作业' })).toHaveTextContent('二班周练');
  await select('讲评作业', '二班月考');
  expect(params().get('batchId')).toBe('b2');
  await screen.findByRole('alert');
  await navigate('/mistakes?view=report&classId=a&batchId=b2');
  await screen.findByRole('alert');
  expect(screen.getByRole('combobox', { name: '讲评作业' })).toHaveTextContent('一班周练');
  await navigate('/mistakes?view=report&classId=empty&batchId=b2');
  expect(await screen.findByText('暂无已判分题次')).toBeVisible();
  expect(screen.queryByRole('combobox', { name: '讲评作业' })).toBeNull();
  expect(reportRequests).toEqual([
    '/api/batches/b1/report',
    '/api/batches/b2/report',
    '/api/batches/a1/report',
  ]);
});

it('案头录入试卷入口只消费一次 create=1，保留班级和页签，提交按钮无阴影', async () => {
  const { router, params, unmount } = openPage('/papers?tab=papers&classId=b&create=1');
  const dialog = await screen.findByRole('dialog', { name: /上传试卷/ });
  expect(Object.fromEntries(params())).toEqual({ tab: 'papers', classId: 'b' });
  expect(router.state.historyAction).toBe('REPLACE');
  const submit = within(dialog).getByRole('button', { name: /上传并开始提取/ });
  expect(submit).toHaveClass('shadow-none');
  expect(submit).not.toHaveClass('shadow-2xs');
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  unmount();
  const { navigate } = openPage('/papers' + router.state.location.search);
  await screen.findByRole('button', { name: '提取新试卷' });
  expect(screen.queryByRole('dialog')).toBeNull();
  await navigate('/papers?tab=papers&create=1');
  expect(await screen.findByRole('dialog', { name: /上传试卷/ })).toBeVisible();
});

// @regression HB-REG-REAL-E2E-20261229
it('待审目录跨状态筛选，打开解析时才加载题图详情', async () => {
  const fallback = globalThis.fetch;
  const row = {
    id: 'pending', poolStatus: 'candidate', kind: 'written', figureKind: 'geometry',
    stemLatex: '待核对图形', knowledgePoints: [], defaultMaxScore: 5, usageCount: 0,
    hasFigureSvg: true, pendingVector: true, paperIds: [], summary: true,
  };
  const detail = vi.fn(() => Response.json({ ...row, summary: false, analysisLatex: '面积解析', papers: [] }));
  vi.stubGlobal('fetch', async (input: string) => {
    const { pathname, searchParams } = new URL(input, 'http://localhost');
    if (pathname === '/api/questions/pending') return detail();
    if (pathname === '/api/questions') {
      const items = searchParams.get('poolStatus') === 'all' ? [row] : [];
      return Response.json({ items, total: items.length });
    }
    return fallback(input);
  });
  openPage('/papers?tab=pool&classId=b');
  const pending = await screen.findByRole('button', { name: /待审矢量图.*1/ });
  fireEvent.click(pending);
  expect(await screen.findByText('待核对图形')).toBeVisible();
  expect(screen.getByRole('button', { name: '全部状态' })).toHaveAttribute('aria-pressed', 'true');
  expect(detail).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '查看配图与解析' }));
  expect(await screen.findByText('面积解析')).toBeVisible();
  expect(detail).toHaveBeenCalledTimes(1);
});

// @regression HB-REG-REAL-E2E-20261229
it('试题篮跨页直达组卷，刷新恢复并支持后退、继续选题及会话清理', async () => {
  function open(url: string) {
    const router = createMemoryRouter([{
      element: <AppShell />,
      children: [
        { path: '/papers', element: <PapersPage /> },
        { path: '/papers/:paperId', element: <h1>试卷校题</h1> },
        { path: '/batches', element: <h1>教师案头</h1> },
      ],
    }], { initialEntries: [url] });
    const view = render(
      <AppProviders client={new QueryClient()}>
        <RouterProvider router={router} />
      </AppProviders>,
    );
    return { router, unmount: view.unmount };
  }

  const fallback = globalThis.fetch;
  const question = {
    id: 'q', kind: 'fill', poolStatus: 'verified', stemLatex: '计算', knowledgePoints: [],
    usageCount: 0, defaultMaxScore: 3, updatedAt: '2026-12-29T00:00:00Z',
  };
  const details = vi.fn(() => Response.json({ items: [question] }));
  vi.stubGlobal('fetch', async (input: string) => {
    const { pathname } = new URL(input, 'http://localhost');
    if (pathname === '/api/questions/details') return details();
    if (pathname === '/api/papers/assemble') return Response.json({ paper: { id: 'new-paper' } });
    if (pathname === '/api/papers/new-paper/export-preflight') {
      return Response.json({ missingCount: 0, recommendedTexFormat: 'tex_zip' });
    }
    if (pathname === '/api/questions') {
      return Response.json({ items: [{ ...question, summary: true }], total: 1 });
    }
    return fallback(input);
  });
  const page = open('/papers?classId=b');
  const selected = await screen.findByRole('checkbox', { name: '勾选第 1 题' });
  fireEvent.click(selected);
  const builder = screen.getByRole('link', { name: '组卷中心' });
  expect(builder).toHaveAttribute('href', '/papers?tab=builder&classId=b');
  fireEvent.click(screen.getByRole('button', { name: '进入组卷中心 →' }));
  expect(await screen.findByRole('article')).toHaveTextContent('计算');
  const download = vi.spyOn(paperExportApi, 'downloadPaperExport').mockResolvedValue(undefined);
  try {
    fireEvent.keyDown(screen.getByRole('button', { name: '导出试卷' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '导出排版文件 (.zip)' }));
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    expect(screen.getByRole('link', { name: '试题篮 1' })).toBeVisible();
  } finally {
    download.mockRestore();
  }
  expect(details).toHaveBeenCalledOnce();
  expect(builder).toHaveAttribute('aria-current', 'page');
  expect(page.router.state.historyAction).toBe('PUSH');
  await act(() => page.router.navigate(-1));
  expect(await screen.findByRole('checkbox', { name: '勾选第 1 题' })).toBeChecked();

  fireEvent.click(screen.getByRole('link', { name: '作业与阅卷' }));
  await screen.findByRole('heading', { name: '教师案头' });
  fireEvent.click(screen.getByRole('link', { name: '试题篮 1' }));
  expect(await screen.findByRole('article')).toHaveTextContent('计算');
  const url = page.router.state.location;
  expect(url.search).toBe('?tab=builder&classId=b');
  page.unmount();

  const refreshed = open(url.pathname + url.search);
  expect(await screen.findByRole('article')).toHaveTextContent('计算');
  fireEvent.click(screen.getByRole('button', { name: '返回题库继续选题' }));
  expect(refreshed.router.state.location.search).toBe('?classId=b');
  expect(await screen.findByRole('checkbox', { name: '勾选第 1 题' })).toBeChecked();
  act(() => useWorkbenchStore.getState().resetSessionTransientUi());
  expect(screen.queryByRole('link', { name: '试题篮 1' })).toBeNull();
  expect(screen.getByRole('checkbox', { name: '勾选第 1 题' })).not.toBeChecked();
  expect(sessionStorage.getItem('hongbi:question-basket:teacher')).toBeNull();

  for (const [action, heading, path] of [
    ['发布为班级作业 →', '教师案头', '/batches?create=assignment&paperId=new-paper&classId=b'],
    ['保存并校题', '试卷校题', '/papers/new-paper?classId=b'],
  ]) {
    await act(() => refreshed.router.navigate('/papers?classId=b'));
    fireEvent.click(await screen.findByRole('checkbox', { name: '勾选第 1 题' }));
    fireEvent.click(screen.getByRole('button', { name: '进入组卷中心 →' }));
    fireEvent.click(await screen.findByRole('button', { name: action }));
    await screen.findByRole('heading', { name: heading });
    const { pathname, search } = refreshed.router.state.location;
    expect(pathname + search).toBe(path);
    expect(screen.queryByRole('link', { name: '试题篮 1' })).toBeNull();
    expect(sessionStorage.getItem('hongbi:question-basket:teacher')).toBeNull();
  }
});
