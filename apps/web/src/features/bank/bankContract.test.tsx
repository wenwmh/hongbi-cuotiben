import { readFileSync } from 'node:fs';
import { URL as FileURL } from 'node:url';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { api, ApiError } from '@/lib/api';
import { bumpSessionEpoch } from '@/lib/sessionChanges';
import { replacements } from '../paper-builder/structure';
import { EditQuestion } from './Question';
import { classRate, difficulty, listQuestions, requiresReview, topicsOf, type BankQuestion } from './catalog';
import { useBasket } from './useBasket';

const q = {
  id: 'q1',
  updatedAt: '2026-12-01T00:00:00Z',
  stemLatex: '求面积',
  knowledgePoints: ['旧考点'],
  defaultMaxScore: 3,
  kind: 'written',
  poolStatus: 'verified',
  difficulty: 'hard',
  assessmentSource: 'exit_ticket',
  primaryTopic: '圆',
  secondaryTopics: ['相似'],
  pendingVector: false,
  classErrorRate: 0,
  assemblyCount: 0,
  optionsJson: [],
  answerLatex: '',
  analysisLatex: '',
} as unknown as BankQuestion;
const alt = { ...q, id: 'q2' };
const pending = { ...q, id: 'q3', pendingVector: true };
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

it('题库和讲评工作区复用石白纸面、墨色操作与朱砂风险令牌', () => {
  // 避免 Vite 把静态 new URL 表达式重写为浏览器资源地址。
  const workspace = readFileSync(new FileURL('./workspace.css', import.meta.url), 'utf8');
  const bank = readFileSync(new FileURL('./bank.css', import.meta.url), 'utf8');
  expect(workspace + bank).not.toMatch(/#[\da-f]{3,8}\b/i);
  render(<><style>{workspace}</style><main className="hb-work" /></>);
  const style = getComputedStyle(screen.getByRole('main'));
  const tokens = {
    navy: 'action-primary', ink: 'ink-primary', muted: 'ink-secondary', line: 'border-default',
    porcelain: 'bg-canvas', tint: 'bg-subtle', risk: 'verdict-wrong',
  };
  for (const [alias, token] of Object.entries(tokens)) {
    expect(style.getPropertyValue('--' + alias).trim()).toBe('var(--' + token + ')');
  }
});

it('按班请求题库，结构化标签、难度和零错误率优先于估算', async () => {
  const fetch = vi.fn(async () => Response.json({ items: [q], total: 1 }));
  vi.stubGlobal('fetch', fetch);
  await listQuestions({ classId: 'c', mode: 'hybrid', offset: 0 }, new AbortController().signal);
  expect(fetch).toHaveBeenCalledWith('/api/questions?classId=c&mode=hybrid&offset=0', expect.anything());
  expect(topicsOf(q)).toEqual(['圆', '相似']);
  expect(difficulty(q)).toBe('压轴');
  expect(classRate(q, { missed: 3, count: 4 })).toBe(0);
  expect(requiresReview(pending)).toBe(true);
});

it('换题先请求相似题，排除未审、待审和篮内题，仅 404 回退', async () => {
  const items = [q, alt, pending, { ...q, id: 'q4', poolStatus: 'candidate' as const }];
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ items }))
    .mockResolvedValueOnce(Response.json({}, { status: 404 }))
    .mockResolvedValueOnce(Response.json({}, { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  const local = vi.spyOn(api, 'listPoolQuestions').mockResolvedValue({ items, total: 4 });
  const signal = new AbortController().signal;
  expect(await replacements(q, ['q1', 'q5'], signal)).toEqual([alt]);
  expect(fetch).toHaveBeenCalledWith('/api/questions/q1/similar?excludeIds=q1%2Cq5', expect.anything());
  expect(local).not.toHaveBeenCalled();
  expect(await replacements(q, ['q1'], signal)).toEqual([alt]);
  await expect(replacements(q, ['q1'], signal)).rejects.toMatchObject({ status: 403 });
  expect(local).toHaveBeenCalledTimes(1);
});

it('试题篮只持久化 ID，刷新按最新题面恢复，切号与登出清空', () => {
  const incomplete: BankQuestion = { ...q, id: 'incomplete', poolStatus: 'incomplete' };
  const first = renderHook(() => useBasket('u1', [q, alt]));
  act(() =>
    first.result.current[1](
      new Map([
        [alt.id, alt],
        [incomplete.id, incomplete],
        [q.id, q],
      ]),
    ),
  );
  expect(first.result.current[0].has(incomplete.id)).toBe(true);
  first.unmount();
  expect(sessionStorage.getItem('hongbi:question-basket:u1')).toBe('["q2","q1"]');
  const next = renderHook(() => useBasket('u1', [
    { ...q, stemLatex: '新题面' },
    { ...alt, poolStatus: 'incomplete' },
  ]));
  expect([...next.result.current[0].values()].map((item) => item.stemLatex)).toEqual(['新题面']);
  next.unmount();
  const second = renderHook(() => useBasket('u2', [q]));
  expect(second.result.current[0].size).toBe(0);
  expect(sessionStorage.getItem('hongbi:question-basket:u1')).toBeNull();
  act(() => second.result.current[1](new Map([[q.id, q]])));
  second.unmount();
  bumpSessionEpoch();
  expect(sessionStorage.getItem('hongbi:question-basket:u2')).toBeNull();
});

it('后续分页尚未加载时刷新，已选题和首屏新增题都能恢复', () => {
  const key = 'hongbi:question-basket:u1';
  sessionStorage.setItem(key, JSON.stringify([alt.id]));
  const first = renderHook(() => useBasket('u1'));
  act(() => first.result.current[1](new Map([[q.id, q]])));
  first.unmount();
  const refreshed = renderHook(() => useBasket('u1', [q, alt]));
  expect([...refreshed.result.current[0].keys()]).toEqual([alt.id, q.id]);
});

it('校题 PATCH 绑定打开时的版本，412 后保留草稿', async () => {
  const patch = vi.spyOn(api, 'updatePoolQuestion').mockRejectedValue(new ApiError(412, 'stale'));
  const close = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <EditQuestion q={q} update={vi.fn()} close={close} />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByDisplayValue('求面积'), { target: { value: '保留这段草稿' } });
  fireEvent.click(screen.getByRole('button', { name: '保存题目' }));
  expect(await screen.findByText(/当前草稿已保留/)).toBeVisible();
  expect(screen.getByDisplayValue('保留这段草稿')).toBeVisible();
  expect(patch).toHaveBeenCalledWith('q1', expect.objectContaining({ expectedUpdatedAt: q.updatedAt }));
  expect(close).not.toHaveBeenCalled();
});
