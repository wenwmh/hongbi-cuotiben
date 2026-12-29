import { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { ApiError } from '@/lib/api';
import { gradingRegionApi } from '@/lib/gradingRegionApi';
import { BatchDetailPage } from './BatchDetailPage';
import { SubmissionGradePage } from './SubmissionGradePage';

const api = vi.hoisted(() => ({
  me: vi.fn(), getBatch: vi.fn(), getSubmission: vi.fn(), patchResult: vi.fn(),
  getLastUndoToken: vi.fn(), undoResult: vi.fn(), listMistakes: vi.fn(),
  listPromptTemplates: vi.fn(), getBatchStats: vi.fn(), listPapers: vi.fn(),
}));
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return { ...actual, api: { ...actual.api, ...api } };
});

function makeSubmission(id: string, firstPage: number, count = 3) {
  const results = Array.from({ length: count }, (_, i) => ({
    id: id + i, submissionId: id, questionNo: String(i + 1), orderIndex: i,
    page: firstPage + i, pages: [firstPage + i], anchorY: 280,
    score: 1, maxScore: 5, status: 'needs_review', verdict: 'review',
    comment: '请核对移项', studentSteps: [], teacherOverridden: false,
    updatedAt: '2026-01-01T00:00:00Z', paperQuestion: null,
  }));
  return {
    id, label: '样卷 ' + id, batchId: 'demo', status: 'done', pageCount: firstPage + count,
    sourceFiles: [], totalScore: count, maxScore: count * 5, needsReviewCount: count, results,
  };
}

type Detail = ReturnType<typeof makeSubmission>;
function open(subs: Detail[], search = '?filter=review', classId?: string) {
  api.getBatch.mockImplementation(async () => ({
    id: 'demo', title: '演示任务', classId, ownerId: 'demo', referenceText: '', referenceFiles: [], instructions: '',
    submissions: subs.map(({ results: _, ...summary }) => summary),
  }));
  api.getSubmission.mockImplementation(async (id: string) => structuredClone(subs.find((s) => s.id === id)));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter initialEntries={['/batches/demo/submissions/a' + search]}>
      <AppProviders client={client}>
        <Routes>
          <Route path="/batches/:batchId" element={<BatchDetailPage />} />
          <Route path="/batches/:batchId/submissions/:submissionId" element={<SubmissionGradePage />} />
        </Routes>
      </AppProviders>
    </MemoryRouter>,
  );
  return client;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function expectTarget(id: string, page: number) {
  expect(document.querySelector('article[aria-current=true]')).toHaveAttribute('data-result-id', id);
  expect(screen.getByAltText(`原卷第 ${page} 页`)).toHaveAttribute('src',
    `/api/submissions/${id[0]}/pages/${page}?resolution=full`);
}

async function lessonItem() {
  fireEvent.keyDown(await screen.findByLabelText('导出批注 PDF'), { key: 'Enter' });
  return screen.findByRole('menuitem', { name: /四页讲评与复练/ });
}

const cardLesson = () => screen.findByRole('button', { name: '单题讲评 PDF' });

describe('SubmissionGradePage 慢网连续审卷', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.me.mockResolvedValue({ id: 'demo', role: 'teacher', prefs: { locale: 'zh-CN' } });
    api.listPromptTemplates.mockResolvedValue([]);
    api.getBatchStats.mockResolvedValue([]);
    api.listPapers.mockResolvedValue([]);
    api.getLastUndoToken.mockImplementation((id: string) => 'undo-' + id);
    api.undoResult.mockImplementation(async (id: string) => makeSubmission('a', 2).results[Number(id.slice(1))]);
  });

  // @regression HB-REG-REAL-E2E-20261229
  it('默认只展开一道题，切题保护草稿，区域工具与整卷列表按需展开', async () => {
    open([makeSubmission('a', 2, 16)], '');
    const score = await screen.findByLabelText('第 1 题得分');
    expect(document.querySelectorAll('[data-score-input]')).toHaveLength(1);
    const tools = screen.getByText('区域与重批');
    expect(tools.closest('details')).not.toHaveAttribute('open');
    fireEvent.click(tools);
    expect(tools.closest('details')).toHaveAttribute('open');
    fireEvent.change(score, { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: '下一题' }));
    fireEvent.click(await screen.findByRole('button', { name: '留在本题' }));
    expectTarget('a0', 2);
    fireEvent.click(screen.getByRole('button', { name: '下一题' }));
    fireEvent.click(await screen.findByRole('button', { name: '放弃改动并切换' }));
    await waitFor(() => expectTarget('a1', 3));
    expect(document.querySelectorAll('[data-score-input]')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '上一题' }));
    expectTarget('a0', 2);
    fireEvent.click(screen.getByRole('button', { name: '整卷列表' }));
    expect(document.querySelectorAll('[data-score-input]')).toHaveLength(16);
    fireEvent.click(screen.getByRole('button', { name: '逐题核分' }));
    expect(document.querySelectorAll('[data-score-input]')).toHaveLength(1);
  });

  it.each([
    ['class-1', 'student-1'], ['class-1', undefined], [undefined, undefined],
  ])('选中题卡四页讲评按班级 %s 和学生 %s 读取迁移题，未绑定时跳过全库请求', async (classId, studentId) => {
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
  });

  it('迁移题读取失败可重试，成功前不会误报空列表', async () => {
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
  });

  it.each([
    [{ score: null }, /尚未定分/],
    [{ status: 'ok', verdict: 'partial', partResults: [{ score: null, verdict: 'review' }] }, /尚未定分/],
    [{ score: 0 }, /待复核/],
    [{ status: 'ok', verdict: 'partial', partResults: [{ score: 0, verdict: 'review' }] }, /待复核/],
  ] as const)('四页入口禁用时直接读出原因 %j', async (changes, reason) => {
    const a = makeSubmission('a', 1, 1);
    Object.assign(a.results[0], changes);
    open([a], '');
    for (const entry of [await cardLesson(), await lessonItem()]) {
      expect(entry).toHaveAttribute('aria-disabled', 'true');
      expect(entry).toHaveAccessibleDescription(reason);
    }
  });

  it('每次打开四页菜单都重新检查整卷草稿，已定零分可打印', async () => {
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
  });

  it('同数量替图重新排版，沿用原题图清空选文件，原题更新关闭预览', async () => {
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
  });

  it.each(['undo', 'deleteRegion'])('%s 完成前拦截当前题的四页导出', async (operation) => {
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
  });

  it('首个挂载的 img 直达深链，图未加载也能连切十题；旧卷迟到不串题、不卸载外壳', async () => {
    const b = makeSubmission('b', 4);
    const c = makeSubmission('c', 6);
    const first = deferred<Detail>();
    const pending = deferred<Detail>();
    const srcs: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.target instanceof HTMLImageElement) {
          if (record.oldValue) srcs.push(record.oldValue);
          srcs.push(record.target.src);
        }
        for (const node of record.addedNodes) {
          if (node instanceof HTMLImageElement) srcs.push(node.src);
          else if (node instanceof Element) node.querySelectorAll('img').forEach((img) => srcs.push(img.src));
        }
      }
    });
    observer.observe(document.body, { childList: true, attributes: true, attributeOldValue: true, attributeFilter: ['src'], subtree: true });
    try {
      open([makeSubmission('a', 2, 12), b, c], '?resultId=a1&page=1');
      await screen.findByLabelText('第 2 题得分');
      expect(screen.queryByLabelText('第 1 题得分')).toBeNull();
      await waitFor(() => expectTarget('a1', 3));
      // src 在挂载前写入，不仅检查最终 DOM；独立检查首次挂载及后续 src 的变更。
      expect(srcs[0]).toContain('/submissions/a/pages/3?');
      expect(srcs.every((url) => !url.includes('/pages/1?'))).toBe(true);
      const shell = document.querySelector('[data-slot="grade-split-group"]');
      for (let i = 2; i < 12; i++) {
        fireEvent.keyDown(window, { key: 'ArrowDown', altKey: true });
        expectTarget('a' + i, i + 2);
      }
      api.getSubmission.mockReturnValueOnce(first.promise).mockReturnValueOnce(pending.promise);
      fireEvent.keyDown(window, { key: ']' });
      await screen.findByText('样卷 b');
      expect(screen.queryByAltText(/原卷第/)).toBeNull();
      expect(screen.queryByLabelText(/第 1 题得分/)).toBeNull();
      fireEvent.keyDown(window, { key: 'c' });
      expect(api.patchResult).not.toHaveBeenCalled();
      fireEvent.keyDown(window, { key: ']' });
      await screen.findByText('样卷 c');
      await act(async () => pending.resolve(c));
      await screen.findByLabelText('第 1 题得分');
      await act(async () => first.resolve(b));
      expectTarget('c0', 6);
      expect(document.querySelector('[data-slot="grade-split-group"]')).toBe(shell);
    } finally {
      observer.disconnect();
    }
  });

  it('从输入框切到正在保存的题，Enter 不得改写原输入框所在题', async () => {
    const user = userEvent.setup();
    const a = makeSubmission('a', 2);
    const pending = deferred<Detail['results'][number]>();
    api.patchResult.mockReturnValueOnce(pending.promise);
    open([a], '');
    const input = await screen.findByLabelText('第 1 题得分');
    await user.keyboard('c');
    await waitFor(() => expect(input).toBeDisabled());
    fireEvent.keyDown(window, { key: 'ArrowDown', altKey: true });
    const second = screen.getByLabelText('第 2 题得分');
    second.focus();
    fireEvent.keyDown(second, { key: 'ArrowUp', altKey: true });
    expectTarget('a0', 2);
    await user.keyboard('{Control>}a{/Control}3{Enter}');
    expect(api.patchResult.mock.calls).toEqual([['a0', { verdict: 'correct', score: 5 }]]);
    expect(document.querySelector('article[aria-current=true]')).toHaveFocus();
    await act(async () => pending.resolve({ ...a.results[0], score: 5, status: 'ok' }));
  });

  it.each(['0分', '下一份答卷'])('500 后点击%s：真实鼠标失焦不重发旧 4 分', async (action) => {
    const user = userEvent.setup();
    const a = makeSubmission('a', 2);
    api.patchResult.mockRejectedValueOnce(new ApiError(500, '失败'))
      .mockResolvedValue({ ...a.results[0], score: 0, status: 'ok' });
    open([a, makeSubmission('b', 3)], '');
    const input = await screen.findByLabelText('第 1 题得分');
    input.focus();
    fireEvent.change(input, { target: { value: '4' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await screen.findByText('重试保存');
    expect(input).toHaveFocus();
    const wrong = action === '0分';
    const button = wrong ? screen.getAllByText('0分')[0] : screen.getByLabelText(action);
    await user.pointer({ target: button, keys: '[MouseLeft>]' });
    expect(input).not.toHaveFocus();
    await user.pointer('[/MouseLeft]');
    expect(api.patchResult.mock.calls).toEqual(wrong
      ? [['a0', { score: 4 }], ['a0', { score: 0, verdict: 'wrong' }]]
      : [['a0', { score: 4 }]]);
  });

  it('SSE 详情先移除存疑题，后到的 PATCH 仍登记本题撤销，不能撤销前一题', async () => {
    const a = makeSubmission('a', 2);
    const client = open([a]);
    for (const [i, score] of [4, 3].entries()) {
      const input = await screen.findByLabelText(`第 ${i + 1} 题得分`);
      const pending = deferred<Detail['results'][number]>();
      api.patchResult.mockReturnValueOnce(pending.promise);
      fireEvent.change(input, { target: { value: String(score) } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(api.patchResult).toHaveBeenCalledTimes(i + 1));
      Object.assign(a.results[i], { score, status: 'ok' });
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
  });

  it.each(['手动输入', '快捷键', '已有更新操作'])('A → B → A 后才收到回复，只撤销 A 最近一次有效改分：%s', async (mode) => {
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
  });

  it.each([true, false])('并发改分按操作顺序撤销；后一次成功=%s', async (success) => {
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
  });

  it('旧题保存成功仍更新该题，但不得拉回已手动切走的选中项、页或焦点', async () => {
    const a = makeSubmission('a', 3);
    const patch = deferred<Detail['results'][number]>();
    api.patchResult.mockReturnValueOnce(patch.promise);
    open([a]);
    const input = await screen.findByLabelText('第 1 题得分');
    input.focus();
    fireEvent.change(input, { target: { value: '3' } });
    fireEvent.keyDown(input, { key: 'ArrowDown', altKey: true });
    fireEvent.keyDown(screen.getByLabelText('第 2 题得分'), { key: 'ArrowDown', altKey: true });
    await waitFor(() => expect(api.patchResult).toHaveBeenCalledTimes(1));
    Object.assign(a.results[0], { score: 3, status: 'ok' });
    a.totalScore = 5;
    a.needsReviewCount = 2;
    await act(async () => patch.resolve(a.results[0]));
    await screen.findByText('2 题待裁');
    expectTarget('a2', 5);
    expect(screen.getByLabelText('第 3 题得分')).toHaveFocus();
  });

  it('500 不报成功、不丢草稿，重试后诊断台和再次进入的分数及存疑计数一致', async () => {
    const a = makeSubmission('a', 2);
    api.patchResult.mockRejectedValueOnce(new ApiError(500, '模拟保存失败')).mockImplementationOnce(async () => {
      a.totalScore = 6;
      a.needsReviewCount = 2;
      return Object.assign(a.results[0], { score: 4, status: 'ok', verdict: 'partial', teacherOverridden: true });
    });
    open([a]);
    const input = await screen.findByLabelText('第 1 题得分');
    const previousSuccesses = screen.queryAllByText(/已保存|得分已改为 4 分/).length;
    input.focus();
    fireEvent.change(input, { target: { value: '4' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    const retry = await screen.findByText('重试保存');
    expect(input).toHaveValue('4');
    expect(input).toHaveFocus();
    const successes = screen.queryAllByText(/已保存|得分已改为 4 分/);
    expect(successes).toHaveLength(previousSuccesses);
    expect(screen.getByText('3 题待裁')).toBeInTheDocument();
    expect(screen.getByText('3 / 15 分')).toBeInTheDocument();
    fireEvent.click(retry);
    await screen.findByText('2 题待裁');
    expect(api.patchResult.mock.calls).toEqual([['a0', { score: 4 }], ['a0', { score: 4 }]]);
    expectTarget('a1', 3);
    fireEvent.click(screen.getByLabelText('返回批次'));
    const row = (await screen.findByText('去确认改分')).closest('tr')!;
    expect(row).toHaveTextContent('2 题待裁定');
    expect(row).toHaveTextContent('6 / 15');
    fireEvent.click(within(row).getByText('去确认改分'));
    await screen.findByLabelText('第 2 题得分');
    expect(screen.getByText('6 / 15 分')).toBeInTheDocument();
    expect(screen.getByText('2 题待裁')).toBeInTheDocument();
    expectTarget('a1', 3);
    fireEvent.click(screen.getByText('全部（3）'));
    fireEvent.click(await screen.findByRole('button', { name: '整卷列表' }));
    fireEvent.click(await screen.findByRole('button', { name: /展开第 1 题.*4 \/ 5 分/ }));
    expect(await screen.findByLabelText('第 1 题得分')).toHaveValue('4');
  });

  it('Alt+←/→ 在输入框与评语域内完全禁用，且非编辑态首尾边界仍阻止浏览器默认后退并拦截脏草稿切待核卷', async () => {
    const a = makeSubmission('a', 2);
    const b = makeSubmission('b', 4);
    api.getBatchStats.mockResolvedValue([
      {
        questionNo: '1',
        paperQuestionId: null,
        count: 2,
        averageScore: 1,
        maxScore: 5,
        errorRate: 1,
        samples: [
          {
            resultId: 'a0',
            submissionId: 'a',
            label: '样卷 a',
            score: 1,
            maxScore: 5,
            verdict: 'review',
            status: 'needs_review',
            studentAnswerLatex: 'x=1',
            comment: '请核对移项',
            page: 2,
          },
          {
            resultId: 'b0',
            submissionId: 'b',
            label: '样卷 b',
            score: 1,
            maxScore: 5,
            verdict: 'review',
            status: 'needs_review',
            studentAnswerLatex: 'x=2',
            comment: '请核对移项',
            page: 4,
          },
        ],
      },
    ]);

    open([a, b], '?filter=review');
    const scoreInput = await screen.findByLabelText('第 1 题得分');
    await screen.findByText(/同题连阅 · 第 1 题/);

    // 1. 焦点在得分 <input> 内：Alt+ArrowRight 不切卷且不 preventDefault（不冲突 macOS 按词移动光标）
    scoreInput.focus();
    const inInputEvent = new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true, cancelable: true });
    scoreInput.dispatchEvent(inInputEvent);
    expect(inInputEvent.defaultPrevented).toBe(false);
    expectTarget('a0', 2);

    // 2. 失焦到非编辑态：处于第 1 位学生（prev === null）按 Alt+ArrowLeft，必须 preventDefault 防浏览器后退
    scoreInput.blur();
    const boundaryEvent = new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true });
    act(() => {
      window.dispatchEvent(boundaryEvent);
    });
    expect(boundaryEvent.defaultPrevented).toBe(true);
    expectTarget('a0', 2);

    // 3. 修改得分产生未保存草稿后点击顶栏「下一份待核卷」，必须触发脏草稿保护确认框而非静默丢失草稿
    fireEvent.change(scoreInput, { target: { value: '3' } });
    const nextReviewBtn = within(screen.getByRole('banner')).getByRole('button', { name: /下一份待核卷|下一待核/ });
    fireEvent.click(nextReviewBtn);
    expect(await screen.findByText('当前有未保存的改分或评语')).toBeInTheDocument();
    expectTarget('a0', 2);

    // 选择留在此卷仍停留在样卷 a；再次点击并确认放弃改动则跳往样卷 b
    fireEvent.click(screen.getByRole('button', { name: '留在此卷' }));
    expectTarget('a0', 2);
    fireEvent.click(nextReviewBtn);
    expect(await screen.findByText('当前有未保存的改分或评语')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '放弃改动并跳转' }));
    await waitFor(() => expectTarget('b0', 4));

    // 4. 切到样卷 b（干净状态）后，非编辑态按 Alt+ArrowLeft 跳回样卷 a
    const jumpBackEvent = new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true });
    act(() => {
      window.dispatchEvent(jumpBackEvent);
    });
    expect(jumpBackEvent.defaultPrevented).toBe(true);
    await waitFor(() => expectTarget('a0', 2));
  });
});
