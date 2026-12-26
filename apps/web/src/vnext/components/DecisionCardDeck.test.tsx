import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { VersionConflict } from '../api/client';
import { DecisionCardDeck } from './DecisionCardDeck';
import { toReviewCard, type ReviewCard } from './decisions';

const card: ReviewCard = {
  domain: 'extract_figure', card_id: 'drawing', expected_version: 3, subject: '图 1',
  question: '配图准确吗？', affirmative: 'approve_svg', pages: [],
  options: [
    { key: 'approve_svg', label: '核准矢量图' }, { key: 'redraw', label: '重新绘制' },
    { key: 'upload_svg', label: '上传新图' }, { key: 'defer', label: '暂挂' },
  ],
};
const next = { ...card, card_id: 'new', question: '第二幅准确吗？' };

function props() {
  return {
    cards: [card, next], loadPage: vi.fn(),
    onDecide: vi.fn(async () => {}), onConflict: vi.fn(async () => {}),
  };
}

it('双击与长按受保护，慢请求收到成功回执才前进', async () => {
  const p = props();
  let resolve = () => {};
  p.onDecide.mockReturnValueOnce(new Promise<void>(done => { resolve = done; }));
  render(<DecisionCardDeck {...p} />);
  const button = screen.getByRole('button', { name: /^是/ });
  fireEvent.click(button);
  fireEvent.click(button);
  fireEvent.keyDown(window, { key: 'Enter' });
  fireEvent.keyDown(window, { key: '2' });
  expect(p.onDecide).toHaveBeenCalledTimes(1);
  expect(screen.getByText(card.question)).toBeVisible();
  await act(async () => resolve());
  expect(screen.getByText(next.question)).toBeVisible();
  fireEvent.keyDown(window, { key: 'Enter', repeat: true });
  fireEvent.click(screen.getByRole('button', { name: /^是/ }), { detail: 2 });
  expect(p.onDecide).toHaveBeenCalledTimes(1);
});

it('输入、组合态、焦点变化、长按均不触发；切换版本后只提交新卡', async () => {
  const p = props();
  const { rerender } = render(<><input /><DecisionCardDeck {...p} /></>);
  const input = screen.getByRole('textbox');
  input.focus();
  fireEvent.keyDown(window, { key: 'Enter' });
  fireEvent.keyDown(input, { key: '1' });
  input.blur();
  fireEvent.blur(window);
  fireEvent.keyDown(window, { key: '1' });
  fireEvent.focus(window);
  fireEvent.compositionStart(document.body);
  fireEvent.keyDown(window, { key: '2' });
  fireEvent.compositionEnd(document.body);
  fireEvent.keyDown(window, { key: 'Enter', isComposing: true });
  fireEvent.keyDown(window, { key: '2', keyCode: 229 });
  fireEvent.keyDown(window, { key: '1', repeat: true });
  expect(p.onDecide).not.toHaveBeenCalled();
  rerender(<DecisionCardDeck {...p} cards={[{ ...next, expected_version: 9 }]} />);
  fireEvent.keyDown(window, { key: 'Enter' });
  await screen.findByText('本轮核对完成');
  expect(p.onDecide).toHaveBeenCalledWith({
    card_id: 'new', expected_version: 9, option_key: 'approve_svg', request_id: expect.any(String),
  });
});

it('展开候选后支持数字键与暂挂，发送限定选项', async () => {
  const p = props();
  render(<DecisionCardDeck {...p} />);
  fireEvent.click(screen.getByText('不是'));
  expect(screen.getByText('上传新图')).toBeVisible();
  fireEvent.keyDown(window, { key: '2' });
  await screen.findByText(next.question);
  expect(p.onDecide).toHaveBeenCalledWith(expect.objectContaining({ option_key: 'redraw' }));
  fireEvent.click(screen.getByText('暂挂'));
  await screen.findByText('本轮核对完成');
  expect(p.onDecide).toHaveBeenLastCalledWith(expect.objectContaining({ option_key: 'defer' }));
});

it('网络失败原地重试复用同一请求，冲突刷新后不自动裁决', async () => {
  const p = props();
  p.onDecide.mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new VersionConflict());
  render(<DecisionCardDeck {...p} />);
  fireEvent.keyDown(window, { key: 'Enter' });
  expect(await screen.findByRole('alert')).toHaveTextContent('请重试');
  fireEvent.keyDown(window, { key: 'Enter' });
  await waitFor(() => expect(p.onConflict).toHaveBeenCalledOnce());
  expect(p.onDecide.mock.calls[0]).toEqual(p.onDecide.mock.calls[1]);
  expect(screen.getByText(card.question)).toBeVisible();
  expect(screen.getByRole('alert')).toHaveTextContent('已更新');
});

it('认领、整份和局部重图、评分均采用真实选项和来源页', () => {
  const input = { card_id: 'c', expected_version: 1, state: 'pending', participant_id: 'p', page_ids: [] } as const;
  const roster = {
    input_revision: 1, collection_state: 'sealed', report_state: 'dirty',
    show_answers: false, leaves: [], cards: [],
    participants: [{ participant_id: 'p', pages: ['p1'], results: [] }],
  } satisfies Parameters<typeof toReviewCard>[1];
  for (const kind of ['claim','whole','partial','score'] as const) {
    const model = toReviewCard({ ...input, kind, page_ids: [], options: ['defer'] }, roster);
    expect(model.pages[0].id).toBe('p1');
    expect(model.options.map(o => o.key)).toEqual(['defer']);
    expect(model.domain).toBe(kind === 'score' ? 'review_result' : kind === 'claim' ? 'ingest_identity' : 'duplicate_pages');
  }
});

it('焦点在其他控件或展开候选时，回车不误提交默认项', () => {
  const p = props();
  render(<><button type="button">其他操作</button><DecisionCardDeck {...p} /></>);
  const other = screen.getByText('其他操作');
  other.focus();
  fireEvent.keyDown(window, { key: 'Enter' });
  fireEvent.keyDown(other, { key: '1' });
  other.blur();
  fireEvent.click(screen.getByText('不是'));
  fireEvent.keyDown(window, { key: 'Enter' });
  expect(p.onDecide).not.toHaveBeenCalled();
});

it('旧版提交在切卡后才返回，不推进新版或触发旧版刷新', async () => {
  const p = props();
  let reject = () => {};
  p.onDecide.mockReturnValueOnce(new Promise<void>((_, fail) => { reject = () => fail(new VersionConflict()); }));
  const { rerender } = render(<DecisionCardDeck {...p} />);
  fireEvent.keyDown(window, { key: 'Enter' });
  rerender(<DecisionCardDeck {...p} cards={[{ ...card, expected_version: 4 }, next]} />);
  await act(async () => reject());
  expect(p.onConflict).not.toHaveBeenCalled();
  expect(screen.getByText(card.question)).toBeVisible();
  fireEvent.keyDown(window, { key: 'Enter' });
  await screen.findByText(next.question);
  expect(p.onDecide).toHaveBeenLastCalledWith(expect.objectContaining({ expected_version: 4 }));
});

it('配图对照只加载当前证据，切卡撤销原卷地址', async () => {
  const p = props();
  const revoke = vi.fn();
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:page', revokeObjectURL: revoke });
  p.loadPage.mockResolvedValue(new Blob(['page']));
  p.cards[0] = {
    ...card, pages: [{ id: 'src', caption: '原卷第一页' }],
    proposed: { figures: [{ scope: 'stem', panel_index: 1, carrier: 'pending', figure_kind: 'geometry' }] },
  };
  try {
    render(<DecisionCardDeck {...p} />);
    expect(await screen.findByAltText('原卷第一页')).toHaveAttribute('src', 'blob:page');
    expect(screen.getByText('矢量配图待确认')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '放大原卷' }));
    expect(screen.getByRole('button', { name: '适应宽度' })).toBeVisible();
    fireEvent.click(screen.getByText('暂挂'));
    await screen.findByText(next.question);
    expect(p.loadPage).toHaveBeenCalledOnce();
    expect(revoke).toHaveBeenCalledWith('blob:page');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('冲突刷新失败时重置忙碌态，允许教师继续操作重试', async () => {
  const p = props();
  p.onDecide.mockRejectedValueOnce(new VersionConflict()).mockResolvedValueOnce(undefined);
  p.onConflict.mockRejectedValueOnce(new Error('network'));
  render(<DecisionCardDeck {...p} />);
  const yes = screen.getByRole('button', { name: /^是/ });
  fireEvent.click(yes);
  expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法更新');
  await waitFor(() => expect(yes).not.toBeDisabled());
  fireEvent.click(yes);
  await screen.findByText(next.question);
  expect(p.onDecide).toHaveBeenCalledTimes(2);
});
