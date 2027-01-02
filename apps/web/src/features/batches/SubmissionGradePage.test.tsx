import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  api, deferred, type Detail, expectTarget, makeSubmission, open, openSameQuestionReview, resetGradeMocks,
} from './grader/testing/submissionFixture';
import { ApiError } from '@/lib/api';
import {
  checkDisabledLessonReason, checkLessonDraftOnReopen, checkLessonScope,
  checkPendingLessonExport, replaceLessonFigures, retryLessonLookup,
} from './grader/testing/lessonExportScenarios';
import { undoAfterLiveUpdate, undoAfterRevisit, undoConcurrentScores } from './grader/testing/undoScenarios';

describe('SubmissionGradePage 慢网连续审卷', () => {
  beforeEach(resetGradeMocks);

  // @regression HB-REG-REAL-E2E-20261229
  it('默认只展开一道题，切题保护草稿，区域工具与整卷列表按需展开', async () => {
    open([makeSubmission('a', 2, 16)], '');
    const score = await screen.findByLabelText('第 1 题得分');
    expect(document.querySelectorAll('[data-score-input]')).toHaveLength(1);
    const tools = screen.getByText('原题、作答区域与更多操作');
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
  ])('选中题卡四页讲评按班级 %s 和学生 %s 读取迁移题，未绑定时跳过全库请求', checkLessonScope);

  it('迁移题读取失败可重试，成功前不会误报空列表', retryLessonLookup);

  it.each([
    [{ score: null }, /尚未定分/],
    [{ status: 'ok', verdict: 'partial', partResults: [{ score: null, verdict: 'review' }] }, /尚未定分/],
    [{ score: 0 }, /待复核/],
    [{ status: 'ok', verdict: 'partial', partResults: [{ score: 0, verdict: 'review' }] }, /待复核/],
  ] as const)('四页入口禁用时直接读出原因 %j', checkDisabledLessonReason);

  it('每次打开四页菜单都重新检查整卷草稿，已定零分可打印', checkLessonDraftOnReopen);

  it('同数量替图重新排版，沿用原题图清空选文件，原题更新关闭预览', replaceLessonFigures);

  it.each(['undo', 'deleteRegion'])('%s 完成前拦截当前题的四页导出', checkPendingLessonExport);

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

  it('SSE 详情先移除存疑题，后到的 PATCH 仍登记本题撤销，不能撤销前一题', undoAfterLiveUpdate);

  it.each(['手动输入', '快捷键', '已有更新操作'])('A → B → A 后才收到回复，只撤销 A 最近一次有效改分：%s', undoAfterRevisit);

  it.each([true, false])('并发改分按操作顺序撤销；后一次成功=%s', undoConcurrentScores);

  it('旧题保存成功仍更新该题，但不得拉回已手动切走的选中项、页或焦点', async () => {
    const a = makeSubmission('a', 3);
    const patch = deferred<Detail['results'][number]>();
    api.patchResult.mockReturnValueOnce(patch.promise);
    open([a]);
    fireEvent.click(await screen.findByRole('button', { name: '整卷列表' }));
    const input = await screen.findByLabelText('第 1 题得分');
    input.focus();
    fireEvent.change(input, { target: { value: '3' } });
    fireEvent.keyDown(input, { key: 'ArrowDown', altKey: true });
    fireEvent.keyDown(screen.getByLabelText('第 2 题得分'), { key: 'ArrowDown', altKey: true });
    await waitFor(() => expect(api.patchResult).toHaveBeenCalledTimes(1));
    Object.assign(a.results[0], { score: 3, status: 'ok', verdict: 'partial' });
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
    openSameQuestionReview();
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

  // @regression HB-REG-REAL-E2E-20261229
  it('单卷审阅存疑题：不混显绿色正确徽标，置顶多方案候选卡片于手动打分框之前并支持一键点选定案', async () => {
    const sub = makeSubmission('a', 1, 1);
    Object.assign(sub.results[0], {
      questionNo: '2(2)', score: 2, maxScore: 2, verdict: 'correct', status: 'needs_review',
      comment: '结论m=1、n=0与参考答案一致，但闭区间包含关系推导不严密。',
      reviewCandidates: [
        { key: 'primary', label: '宽口径认可，按满分计', reading: 'm=1, n=0', outcome: 'correct', earnedScore: 2, rationale: '认可现有推导与正确结论，按满分给分。' },
        { key: 'alternate_2', label: '扣过程推导分，保留结论分', reading: 'm=1, n=0', outcome: 'partial', earnedScore: 1, rationale: '结论正确给 1 分；区间推导不严密扣 1 分。' },
        { key: 'alternate_3', label: '推导依据不足，不给分', reading: 'm=1, n=0', outcome: 'wrong', earnedScore: 0, rationale: '核心推导依据不成立，不给分。' },
      ],
    });
    api.resolveRecheck.mockResolvedValue({ ...sub.results[0], status: 'ok', verdict: 'partial', score: 1, teacherOverridden: true, reviewCandidates: [] });
    open([sub]);

    const card = (await screen.findByText('AI 暂拟 2/2 分')).closest<HTMLElement>('[data-result-card="expanded"]')!;
    expect(within(card).queryByText('✓ 正确')).toBeNull();
    const candidateBox = card.querySelector('[data-slot="review-candidate-cards"]')!;
    const scoreInput = within(card).getByLabelText('第 2(2) 题得分');
    // DOM 视觉顺序：多方案候选卡片必须位于手动打分输入框之前
    expect(candidateBox.compareDocumentPosition(scoreInput) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(within(card).getByRole('button', { name: /扣过程推导分，保留结论分/ }));
    await waitFor(() => expect(api.resolveRecheck).toHaveBeenCalledWith('a0', {
      candidateKey: 'alternate_2', expectedUpdatedAt: '2026-01-01T00:00:00Z',
    }));
  });
});
