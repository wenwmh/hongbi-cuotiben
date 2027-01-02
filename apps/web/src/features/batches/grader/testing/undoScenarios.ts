import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { expect } from 'vitest';
import { api, deferred, type Detail, expectTarget, makeSubmission, open } from './submissionFixture';
import { ApiError } from '@/lib/api';

export async function undoAfterLiveUpdate() {
  const a = makeSubmission('a', 2);
  const client = open([a]);
  for (const [i, score] of [4, 3].entries()) {
    const input = await screen.findByLabelText(`第 ${i + 1} 题得分`);
    const pending = deferred<Detail['results'][number]>();
    api.patchResult.mockReturnValueOnce(pending.promise);
    fireEvent.change(input, { target: { value: String(score) } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.patchResult).toHaveBeenCalledTimes(i + 1));
    Object.assign(a.results[i], { score, status: 'ok', verdict: 'partial' });
    if (i === 1) {
      await act(async () => { await client.invalidateQueries({ queryKey: ['submission', 'a'] }); });
      await waitFor(() => expect(input).not.toBeInTheDocument());
    }
    await act(async () => pending.resolve(a.results[i]));
    await waitFor(() => expect(client.isMutating()).toBe(0));
  }
  expect(api.patchResult.mock.calls).toEqual([['a0', { score: 4 }], ['a1', { score: 3 }]]);
  fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
  await waitFor(() => expect(api.undoResult.mock.calls).toEqual([['a1', 'undo-a1']]));
}

export async function undoAfterRevisit(mode: string) {
  const a = makeSubmission('a', 2);
  const client = open([a, makeSubmission('b', 4)], '');
  const pending = deferred<Detail['results'][number]>();
  api.patchResult.mockReturnValueOnce(pending.promise);
  const input = await screen.findByLabelText('第 1 题得分');
  const manual = mode === '手动输入';
  const newer = mode === '已有更新操作';
  if (manual) {
    fireEvent.change(input, { target: { value: '4' } });
    fireEvent.keyDown(input, { key: 'Enter' });
  } else {
    fireEvent.keyDown(window, { key: 'c' });
  }
  const first = ['a0', manual ? { score: 4 } : { verdict: 'correct', score: 5 }];
  await waitFor(() => expect(api.patchResult.mock.calls).toEqual([first]));
  fireEvent.click(screen.getByLabelText('下一份答卷'));
  await waitFor(() => expectTarget('b0', 4));
  fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
  expect(api.undoResult).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText('上一份答卷'));
  await waitFor(() => expectTarget('a0', 2));
  if (newer) {
    api.patchResult.mockResolvedValueOnce({ ...a.results[1], status: 'ok', score: 0 });
    fireEvent.keyDown(window, { key: 'ArrowDown', altKey: true });
    fireEvent.keyDown(window, { key: 'w' });
    await waitFor(() => expect(api.patchResult.mock.calls).toEqual([first, ['a1', { verdict: 'wrong', score: 0 }]]));
    await waitFor(() => expect(client.isMutating()).toBe(1));
  }
  await act(async () => pending.resolve({ ...a.results[0], status: 'ok', score: manual ? 4 : 5 }));
  await waitFor(() => expect(client.isMutating()).toBe(0));
  fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
  const id = newer ? 'a1' : 'a0';
  await waitFor(() => expect(api.undoResult.mock.calls).toEqual([[id, 'undo-' + id]]));
}

export async function undoConcurrentScores(success: boolean) {
  const a = makeSubmission('a', 2);
  const client = open([a], '');
  const pending = deferred<Detail['results'][number]>();
  api.patchResult.mockReturnValueOnce(pending.promise);
  if (success) api.patchResult.mockResolvedValueOnce({ ...a.results[1], status: 'ok', score: 0 });
  else api.patchResult.mockRejectedValueOnce(new ApiError(500, '失败'));
  await screen.findByLabelText('第 1 题得分');
  fireEvent.keyDown(window, { key: 'c' });
  fireEvent.keyDown(window, { key: 'ArrowDown', altKey: true });
  fireEvent.keyDown(window, { key: 'w' });
  await waitFor(() => expect(api.patchResult.mock.calls).toEqual([
    ['a0', { verdict: 'correct', score: 5 }], ['a1', { verdict: 'wrong', score: 0 }],
  ]));
  await waitFor(() => expect(client.isMutating()).toBe(1));
  await act(async () => pending.resolve({ ...a.results[0], status: 'ok', score: 5 }));
  await waitFor(() => expect(client.isMutating()).toBe(0));
  fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
  const id = success ? 'a1' : 'a0';
  await waitFor(() => expect(api.undoResult.mock.calls).toEqual([[id, 'undo-' + id]]));
}
