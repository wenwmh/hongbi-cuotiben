import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { GenerationCoverage, PaperQuestionView } from '@hongbi/schema';
import { api, type PoolQuestionDetailResponse } from '@/lib/api';
import { searchApi } from '@/lib/searchApi';
import { GenerationPanel } from './admin/GenerationPanel';
import { PaperBuilder } from './paper-builder/PaperBuilder';
import { DraftSwap } from './paper-builder/DraftSwap';
import type { QuestionEditor } from './paper-builder/useQuestionEditor';
import { PhotoComparison } from './papers/PhotoComparison';
import { initialDraft, type PoolPhotoItem } from './papers/PoolPhotoSession';
import { SearchEvidence } from './papers/SearchEvidence';

afterEach(() => vi.restoreAllMocks());

function harness() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function wrapper({ children }: React.PropsWithChildren) {
    return (
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/papers?classId=class1']}>{children}</MemoryRouter>
      </QueryClientProvider>
    );
  }
  return { client, wrapper };
}

function question(id: string) {
  return {
    id, stemLatex: id === 'a' ? '原题文本' : '候选题面' + id,
    poolStatus: id === 'pending' ? 'candidate' : 'verified',
    kind: 'written', subject: '数学', defaultMaxScore: id === 'a' ? 6 : 8,
    parts: [], structuredOptions: [], optionsJson: [], rubric: [], papers: [],
    knowledgePoints: [id === 'other' ? '概率' : '函数'],
  } as unknown as PoolQuestionDetailResponse;
}

function mockSuggestions() {
  vi.spyOn(api, 'getPoolQuestion').mockImplementation(async (id) => question(id));
  return vi.spyOn(searchApi, 'search').mockResolvedValue({
    queryId: 'trace', scope: 'pool', total: 4, hasMore: false, degraded: true, reason: '已按题干和公式搜索',
    items: ['a', 'b', 'other', 'pending'].map((id) => ({
      id, stemLatex: question(id).stemLatex, occurrences: [], channels: ['fts'], evidence: ['考点匹配'],
    })),
  });
}

it('组卷换题排除已选、待审和不同主考点的题，保留题号与分值并可撤销', async () => {
  const search = mockSuggestions();
  const { wrapper } = harness();
  render(<PaperBuilder initial={[question('a')]} back={vi.fn()} />, { wrapper });
  fireEvent.click(screen.getByRole('button', { name: /换一题/ }));
  const confirm = await screen.findByRole('button', { name: '确认替换' });
  expect(search).toHaveBeenCalledWith(expect.objectContaining({
    scope: 'pool', intent: 'variant', input: { questionId: 'a' }, exclude: ['a'], classId: 'class1',
  }), expect.anything());
  expect(screen.getByText('已按题干和公式搜索')).toBeInTheDocument();
  fireEvent.click(confirm);
  const preview = within(screen.getByRole('article'));
  expect(preview.getByText('候选题面b')).toBeInTheDocument();
  expect(preview.getByText(/1.（6 分）/)).toBeInTheDocument();
  fireEvent.click(preview.getByRole('button', { name: '撤销换题' }));
  expect(within(screen.getByRole('article')).getByText('原题文本')).toBeInTheDocument();
});

it('换题跳过前八条过期待审项和并发删除的候选，原题和候选共用取消信号', async () => {
  const { wrapper } = harness();
  const ids = [...Array.from({ length: 8 }, (_, i) => 'stale' + i), 'deleted', 'ninth'];
  const details = vi.spyOn(api, 'getPoolQuestion').mockImplementation(async id => {
    if (id === 'deleted') throw new Error('题目已删除');
    const row = question(id);
    if (id.startsWith('stale')) row.pendingVector = true;
    return row;
  });
  vi.spyOn(searchApi, 'search').mockImplementation(async ({ limit }) => ({
    queryId: 'trace', scope: 'pool', total: ids.length, hasMore: false, degraded: false, reason: '',
    items: ids.slice(0, limit).map(id => ({
      id, stemLatex: id, occurrences: [], channels: ['fts'], evidence: [],
    })),
  }));
  render(<PaperBuilder initial={[question('a')]} back={vi.fn()} />, { wrapper });
  fireEvent.click(screen.getByRole('button', { name: /换一题/ }));
  expect(await screen.findByText('候选题面ninth')).toBeInTheDocument();
  expect(screen.getAllByRole('button', { name: '确认替换' })).toHaveLength(1);
  const signal = details.mock.calls.find(([id]) => id === 'deleted')?.[1];
  expect(signal).toBeInstanceOf(AbortSignal);
  expect(details).toHaveBeenCalledWith('a', signal);
  expect(details).toHaveBeenCalledWith('ninth', signal);
});

it('校题时保护未保存的编辑，换题限定当前卷，撤销使用该次换题令牌', async () => {
  const search = mockSuggestions();
  const replace = vi.spyOn(searchApi, 'replace').mockResolvedValue({
    previousQuestionId: 'a', questionId: 'b', undoToken: 'undo1',
  });
  const { wrapper, client } = harness();
  const editor = (questionId: string, isDirty = false) => ({
    queryClient: client, question: { id: 'slot', no: '2', maxScore: 6, questionId },
    paperId: 'paper', isDirty, saveMutation: {}, forkVariantMutation: {},
  }) as unknown as QuestionEditor;
  const view = render(<DraftSwap editor={editor('a', true)} />, { wrapper });
  expect(screen.getByRole('button', { name: '换一题' })).toBeDisabled();
  view.rerender(<DraftSwap editor={editor('a')} />);
  fireEvent.click(screen.getByRole('button', { name: '换一题' }));
  fireEvent.click(await screen.findByRole('button', { name: '确认替换' }));
  await waitFor(() => expect(replace).toHaveBeenCalledWith('paper', 'slot', {
    expectedQuestionId: 'a', questionId: 'b',
  }));
  expect(search).toHaveBeenCalledWith(expect.objectContaining({ excludePaperId: 'paper' }), expect.anything());
  view.rerender(<DraftSwap editor={editor('b')} />);
  fireEvent.click(await screen.findByRole('button', { name: '撤销换题' }));
  await waitFor(() => expect(replace).toHaveBeenLastCalledWith('paper', 'slot', {
    expectedQuestionId: 'b', questionId: 'a', undoToken: 'undo1',
  }));
});

it('回填未全量时禁止切读，已就绪后只切换选中的代并刷新', async () => {
  const { wrapper } = harness();
  const change = vi.spyOn(searchApi, 'generation').mockResolvedValue([]);
  const refresh = vi.fn(async () => undefined);
  const row: GenerationCoverage = {
    ownerId: 'owner', corpus: 'questions', role: 'building', generationId: 'new',
    space: 'lexical_hash:v3:1536', total: 2, ready: 1, failed: 0, missing: 1, reason: '',
  };
  const view = render(<GenerationPanel rows={[row]} refresh={refresh} />, { wrapper });
  fireEvent.click(screen.getByText(/按账号查看/));
  expect(screen.getByText(/50.0%（1\/2）/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '切换读取' })).toBeDisabled();
  view.rerender(<GenerationPanel rows={[{ ...row, missing: 0, ready: 2 }]} refresh={refresh} />);
  fireEvent.click(screen.getByRole('button', { name: '切换读取' }));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(change.mock.calls[0][0]).toMatchObject({
    action: 'activate', ownerId: 'owner', corpus: 'questions', generationId: 'new',
  });
});

it('从当前读取代发起回填时省略旧代编号', async () => {
  const { wrapper } = harness();
  const change = vi.spyOn(searchApi, 'generation').mockResolvedValue([]);
  const row: GenerationCoverage = {
    ownerId: 'owner', corpus: 'questions', role: 'active', generationId: 'old',
    space: 'lexical_hash:v3:1536', total: 2, ready: 2, failed: 0, missing: 0, reason: '',
  };
  render(<GenerationPanel rows={[row]} refresh={vi.fn()} />, { wrapper });
  fireEvent.click(screen.getByText(/按账号查看/));
  fireEvent.click(screen.getByRole('button', { name: '本地字面增强回填' }));
  await waitFor(() => expect(change).toHaveBeenCalledOnce());
  expect(change.mock.calls[0][0]).toMatchObject({ action: 'build', profile: 'hash', generationId: undefined });
});

it('检索命中显示证据与其他卷入口，过滤已删除试卷和当前题位', () => {
  const open = vi.fn();
  const question = {
    id: 'a', matchMeta: { tier: 'high', reason: '公式或目标匹配' },
    occurrences: ['a', 'b', 'c'].map(id => ({ itemId: id, paperId: 'p' + id, title: '卷' + id, no: '2' })),
  } as PaperQuestionView;
  render(<SearchEvidence question={question} deleted={new Set(['pc'])} open={open} />);
  expect(screen.getByText('公式或目标匹配')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button'));
  expect(open).toHaveBeenCalledWith(question.occurrences?.[1]);
});

it('拍照批次只列出同题干冲突并允许保留独立解法', async () => {
  const edit = vi.fn();
  const active: PoolPhotoItem = {
    id: 'a', name: 'A', status: 'ready', previewUrl: '',
    draft: { ...initialDraft(), stemLatex: 'x²', answerLatex: '1' },
  };
  const items = [active, { ...active, id: 'b', draft: { ...initialDraft(), stemLatex: 'x^2', answerLatex: '2' } },
    { ...active, id: 'c', draft: { ...initialDraft(), stemLatex: 'x^3' } }];
  render(<PhotoComparison active={active} items={items} edit={edit} />);
  fireEvent.click(screen.getByText(/本批 1 道/));
  expect(await screen.findByText('第 2 张 · 答案不同')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('checkbox', { name: '将这份草稿存为独立题版' }));
  expect(edit).toHaveBeenCalledWith({ keepSeparate: true });
});
