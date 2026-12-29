import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, vi } from 'vitest';
import { api, makeSubmission, open } from './submissionFixture';
import { gradingRegionApi } from '@/lib/gradingRegionApi';

async function lessonItem() {
  fireEvent.keyDown(await screen.findByLabelText('导出批注 PDF'), { key: 'Enter' });
  return screen.findByRole('menuitem', { name: /四页讲评与复练/ });
}

const cardLesson = () => screen.findByRole('button', { name: '单题讲评 PDF' });

export async function checkLessonScope(classId: string | undefined, studentId: string | undefined) {
  const a = makeSubmission('a', 1, 2);
  Object.assign(a.results[1], { status: 'ok', verdict: 'partial', mistakeId: 'mistake' });
  Object.assign(a, { studentId });
  api.listMistakes.mockResolvedValue([]);
  const client = open([a], '?resultId=a1', classId);
  fireEvent.click(await cardLesson());
  await screen.findByText(/暂无迁移题/);
  if (classId || studentId) expect(api.listMistakes).toHaveBeenCalledWith({ classId, studentId });
  else expect(api.listMistakes).not.toHaveBeenCalled();
  await act(async () => { await client.invalidateQueries({ queryKey: ['batch', 'demo'] }); });
  await waitFor(() => expect(screen.queryByText(/暂无迁移题/)).toBeNull());
}

export async function retryLessonLookup() {
  const a = makeSubmission('a', 1, 1);
  Object.assign(a.results[0], { status: 'ok', verdict: 'partial', mistakeId: 'mistake' });
  api.listMistakes.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([
    { id: 'mistake', similarItems: [{ stemLatex: '求三角形面积' }] },
  ]);
  open([a], '', 'class');
  fireEvent.click(await lessonItem());
  expect(await screen.findByText(/迁移题读取失败/)).toBeVisible();
  expect(screen.queryByText(/暂无迁移题/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByRole('option', { name: '求三角形面积' })).toBeInTheDocument();
  expect(screen.queryByText(/迁移题读取失败/)).toBeNull();
  expect(api.listMistakes).toHaveBeenCalledTimes(2);
}

export async function checkDisabledLessonReason(changes: object, reason: RegExp) {
  const a = makeSubmission('a', 1, 1);
  Object.assign(a.results[0], changes);
  open([a], '');
  for (const entry of [await cardLesson(), await lessonItem()]) {
    expect(entry).toHaveAttribute('aria-disabled', 'true');
    expect(entry).toHaveAccessibleDescription(reason);
  }
}

export async function checkLessonDraftOnReopen() {
  const a = makeSubmission('a', 1, 1);
  Object.assign(a.results[0], { status: 'ok', verdict: 'wrong', score: 0 });
  open([a], '');
  const input = await screen.findByLabelText('第 1 题得分');
  fireEvent.change(input, { target: { value: '3' } });
  expect(await cardLesson()).toHaveAccessibleDescription(/未保存的改动/);
  const blocked = await lessonItem();
  expect(blocked).toHaveAttribute('aria-disabled', 'true');
  expect(blocked).toHaveAccessibleDescription(/未保存的改动/);
  fireEvent.keyDown(blocked, { key: 'Escape' });
  fireEvent.change(input, { target: { value: '0' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(await lessonItem()).not.toHaveAttribute('aria-disabled', 'true');
}

export async function replaceLessonFigures() {
  const a = makeSubmission('a', 1, 1);
  const paperQuestion = { id: 'q', stemLatex: '解方程', updatedAt: '2026-01-01T00:00:00Z' };
  Object.assign(a.results[0], { status: 'ok', verdict: 'partial', paperQuestion });
  const client = open([a], '');
  fireEvent.click(await lessonItem());
  const input = await screen.findByLabelText<HTMLInputElement>(/第 3 页讲解图/);
  expect(input).toHaveClass('sr-only');
  expect(input).toHaveAccessibleDescription(/SVG，最多 2 张，每张 ≤ 500 KB/);
  expect(screen.getByRole('button', { name: '打印 / 另存为 PDF' })).toHaveClass('bg-[var(--action-primary)]');
  const user = userEvent.setup();
  for (const label of ['第一版', '第二版']) {
    const previous = document.querySelector('.lp-book');
    const file = new File([], label + '.svg', { type: 'image/svg+xml' });
    file.text = async () => '<svg><text>' + label + '</text></svg>';
    await user.upload(input, file);
    expect(screen.getByText(file.name)).toBeVisible();
    await waitFor(() => expect(document.querySelector('.lp-explain')).toHaveTextContent(label));
    expect(document.querySelector('.lp-book')).not.toBe(previous);
  }
  expect(input.files).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '沿用原题图' }));
  expect(input.files).toHaveLength(0);
  expect(screen.queryByText('第二版.svg')).toBeNull();
  expect(document.querySelector('.lp-explain')).not.toHaveTextContent('第二版');
  paperQuestion.updatedAt = '2026-01-02T00:00:00Z';
  await act(async () => { await client.invalidateQueries({ queryKey: ['submission', 'a'] }); });
  await waitFor(() => expect(document.querySelector('.lp-book')).toBeNull());
}

export async function checkPendingLessonExport(operation: string) {
  const a = makeSubmission('a', 1, 1);
  Object.assign(a.results[0], {
    status: 'ok', verdict: 'partial', answerSliceKey: 'crop.webp',
    answerRegions: [100, 300].map(y => ({ page: 1, kind: 'work', bbox: [50,y,900,y+100] })),
  });
  const client = open([a], '');
  await screen.findByLabelText('第 1 题得分');
  const remove = vi.spyOn(gradingRegionApi, 'deleteAnswerRegion').mockReturnValue(new Promise(() => {}));
  try {
    if (operation === 'undo') {
      api.patchResult.mockResolvedValue({ ...a.results[0], score: 5, verdict: 'correct' });
      api.undoResult.mockReturnValue(new Promise(() => {}));
      fireEvent.keyDown(window, { key: 'c' });
      await waitFor(() => expect(api.patchResult).toHaveBeenCalled());
      await waitFor(() => expect(client.isMutating()).toBe(0));
      fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
      await waitFor(() => expect(api.undoResult).toHaveBeenCalled());
    } else {
      fireEvent.click(screen.getByLabelText('删除区域 1'));
      fireEvent.click(screen.getByLabelText('确认删除区域 1'));
      expect(remove).toHaveBeenCalled();
    }
    const item = await lessonItem();
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveAccessibleDescription(/正在处理当前题/);
    expect(screen.queryByRole('dialog')).toBeNull();
  } finally {
    remove.mockRestore();
  }
}
