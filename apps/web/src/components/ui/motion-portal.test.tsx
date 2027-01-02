import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RouterProvider } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';

const question = {
  id: 'local', kind: 'written', stemLatex: '示例题', defaultMaxScore: 5,
  poolStatus: 'verified', usageCount: 0, parts: [], tags: [], knowledgePoints: [], rubric: [],
  figureKind: 'geometry', figureMode: 'svg',
  figureSvg: '<svg viewBox="0 0 40 40"><circle cx="20" cy="20" r="7"/></svg>',
  updatedAt: '2026-12-14T10:00:00.000Z',
};

function interceptRequests() {
  const writes: string[] = [];
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const path = input.split('?')[0];
    if (init?.method && init.method !== 'GET') {
      writes.push(`${init.method} ${path}`);
      return init.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json(question);
    }
    if (path === '/api/me') return Response.json({ id: 'local', role: 'teacher', username: 'local', prefs: {} });
    if (path === '/api/questions') return Response.json({ items: [question], total: 1 });
    if (path === '/api/brand') return Response.json({});
    return Response.json([]);
  });
  return writes;
}

afterEach(() => vi.unstubAllGlobals());

const actions = [
  ['删除题目', 'alertdialog', '确认删除 1 道题', 'DELETE /api/questions/local'],
  ['AI 矢量重绘', 'dialog', '开始矢量重绘', 'POST /api/questions/local/redraw-figure'],
] as const;

describe.each(actions)('ContentSoftSwap：题池 %s', (trigger, role, submit, expected) => {
  it.each(['Enter', 'click'])('后退即销毁旧 Portal，前进不复活；仅重开后允许 %s 提交', async (action) => {
    const writes = interceptRequests();
    const user = userEvent.setup();
    const router = createAppRouter(['/papers?tab=papers']);
    const { container } = render(<AppProviders><RouterProvider router={router} /></AppProviders>);
    await user.click(await screen.findByRole('link', { name: '题库' }));

    async function open() {
      const button = await screen.findByRole('button', { name: '第 1 题更多操作' });
      await user.click(button);
      await user.click(await screen.findByRole('menuitem', { name: trigger }));
      const portal = screen.getByRole(role);
      expect(container).not.toContainElement(portal);
      const target = within(portal).getByRole('button', { name: submit });
      if (role === 'alertdialog') await user.tab();
      else target.focus();
      expect(target).toHaveFocus();
      return { button, portal, target };
    }

    const old = await open();
    await act(() => router.navigate(-1));
    expect(router.state.location.search).toBe('?tab=papers');
    expect(screen.getByText('还没有电子试卷')).toBeInTheDocument();
    expect(old.portal).not.toBeInTheDocument();
    expect(old.target).not.toHaveFocus();
    expect(document.body.style.pointerEvents).not.toBe('none');
    // JSDOM 没有坐标命中测试；重放原按钮点击，确保旧节点也不能发起请求。
    if (action === 'Enter') await user.keyboard('{Enter}');
    else await user.click(old.target);
    expect(writes).toEqual([]);

    await act(() => router.navigate(1));
    expect(screen.queryByRole(role)).toBeNull();
    const current = await open();
    if (action === 'Enter') await user.keyboard('{Enter}');
    else await user.click(current.target);
    await waitFor(() => expect(current.portal).not.toBeInTheDocument());
    expect(writes).toEqual([expected]);
    if (role === 'dialog') await waitFor(() => expect(current.button).toHaveFocus());
  });
});
