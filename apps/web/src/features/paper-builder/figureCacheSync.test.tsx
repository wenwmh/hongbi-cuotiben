import { afterEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { paperQuestion, type PaperDetail } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { api } from '@/lib/api';
import { FigureDialogs } from './FigureDialogs';
import { useQuestionEditor } from './useQuestionEditor';

vi.mock('@/components/RedrawFigureModal', () => ({
  RedrawFigureModal: ({
    open,
    onSuccess,
  }: {
    open: boolean;
    onSuccess: (updated: PaperDetail['questions'][number]) => void;
  }) =>
    open ? (
      <button
        type="button"
        onClick={() =>
          onSuccess(
            paperQuestion.parse({
              id: 'pq-1',
              paperId: 'paper-1',
              questionId: 'pool-1',
              ownerId: 'u1',
              orderIndex: 0,
              no: '1',
              stemLatex: '求角度',
              figureKind: 'geometry',
              figureSvg: '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>',
              figureMode: 'svg',
              poolStatus: 'verified',
              createdAt: '2026-12-01T00:00:00Z',
              updatedAt: '2026-12-02T00:00:00Z',
            }),
          )
        }
      >
        模拟重绘返回
      </button>
    ) : null,
}));

vi.mock('@/components/FigureRecropModal', () => ({
  FigureRecropModal: ({
    open,
    customSave,
    onSaved,
  }: {
    open: boolean;
    customSave?: unknown;
    onSaved?: (updated: PaperDetail['questions'][number]) => void;
  }) =>
    open && !customSave && onSaved ? (
      <button
        type="button"
        onClick={() =>
          onSaved(
            paperQuestion.parse({
              id: 'pq-1',
              paperId: 'paper-1',
              questionId: 'pool-1',
              ownerId: 'u1',
              orderIndex: 0,
              no: '1',
              stemLatex: '求角度',
              figureImageKey: 'papers/paper-1/figures/new.jpg',
              figureMode: 'image',
              createdAt: '2026-12-01T00:00:00Z',
              updatedAt: '2026-12-03T00:00:00Z',
            }),
          )
        }
      >
        模拟重裁返回
      </button>
    ) : null,
}));

afterEach(() => vi.restoreAllMocks());

function Harness({ initial }: { initial: PaperDetail['questions'][number] }) {
  const editor = useQuestionEditor({
    question: initial,
    paperId: initial.paperId,
    focusLayout: false,
    pageCount: 2,
    currentPage: 1,
    nextQuestion: null,
    redraws: { pending: [], start: vi.fn() },
    onDeleted: vi.fn(),
    onStaleReload: vi.fn(),
    onSelectQuestion: vi.fn(),
    onRequestMerge: vi.fn(),
  });
  return (
    <>
      <span data-testid="base-pool-status">{editor.baseQuestion.poolStatus ?? 'none'}</span>
      <span data-testid="base-source-page">{editor.baseQuestion.sourcePage ?? 'none'}</span>
      <button type="button" onClick={() => editor.setRedrawOpen(true)}>
        打开重绘
      </button>
      <button type="button" onClick={() => editor.setRecropOpen(true)}>
        打开重裁
      </button>
      <button type="button" onClick={() => editor.clearStemFigureMutation.mutate()}>
        模拟清除题干图
      </button>
      <FigureDialogs editor={editor} />
    </>
  );
}

// @regression HB-REG-CARBON-WAVE3-20270101
it('重绘同步 poolStatus，重裁与清除配图保留已有 sourcePage 与 poolStatus', async () => {
  const initial = paperQuestion.parse({
    id: 'pq-1',
    paperId: 'paper-1',
    questionId: 'pool-1',
    ownerId: 'u1',
    orderIndex: 0,
    no: '1',
    stemLatex: '求角度',
    figureKind: 'geometry',
    figureSvg: null,
    figureMode: 'auto',
    poolStatus: 'incomplete',
    sourcePage: 2,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData<PaperDetail>(['paper', 'paper-1'], {
    id: 'paper-1',
    ownerId: 'u1',
    title: '测试卷',
    subject: '数学',
    sourceKind: 'library',
    promptTemplateId: null,
    sourceFiles: [],
    answerFiles: [],
    status: 'done',
    fullLatex: '',
    pageCount: 2,
    progressText: '',
    error: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    questions: [initial],
  });
  vi.spyOn(api, 'clearPaperQuestionStemFigure').mockResolvedValueOnce(
    paperQuestion.parse({
      ...initial,
      figureImageKey: null,
      figureSvg: null,
      sourcePage: undefined,
      poolStatus: undefined,
      updatedAt: '2026-12-04T00:00:00Z',
    }),
  );

  render(
    <AppProviders client={client}>
      <Harness initial={initial} />
    </AppProviders>,
  );

  // 1. 重绘返回 poolStatus: 'verified' 且缺 sourcePage -> 同步 poolStatus，保留 sourcePage=2
  fireEvent.click(screen.getByRole('button', { name: '打开重绘' }));
  fireEvent.click(await screen.findByRole('button', { name: '模拟重绘返回' }));
  await waitFor(() => {
    expect(screen.getByTestId('base-pool-status')).toHaveTextContent('verified');
  });
  expect(client.getQueryData<PaperDetail>(['paper', 'paper-1'])?.questions[0]).toMatchObject({
    poolStatus: 'verified',
    sourcePage: 2,
  });

  // 2. 重裁响应未携带 poolStatus / sourcePage -> 合并保留既有值，不抹为 undefined
  fireEvent.click(screen.getByRole('button', { name: '打开重裁' }));
  fireEvent.click(await screen.findByRole('button', { name: '模拟重裁返回' }));
  await waitFor(() => {
    expect(client.getQueryData<PaperDetail>(['paper', 'paper-1'])?.questions[0]).toMatchObject({
      figureImageKey: 'papers/paper-1/figures/new.jpg',
      poolStatus: 'verified',
      sourcePage: 2,
    });
  });

  // 3. 清除题干图响应未携带 poolStatus / sourcePage -> 同样保留既有值
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '模拟清除题干图' }));
  });
  await waitFor(() => {
    expect(client.getQueryData<PaperDetail>(['paper', 'paper-1'])?.questions[0]).toMatchObject({
      figureImageKey: null,
      poolStatus: 'verified',
      sourcePage: 2,
    });
  });
  expect(screen.getByTestId('base-pool-status')).toHaveTextContent('verified');
  expect(screen.getByTestId('base-source-page')).toHaveTextContent('2');
});
