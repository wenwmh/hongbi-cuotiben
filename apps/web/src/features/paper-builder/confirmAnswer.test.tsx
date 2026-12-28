import { paperQuestion } from '@hongbi/schema';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { api } from '@/lib/api';
import { CompositeParts } from './CompositeParts';
import { hasUnsavedPartAnswers } from './questionFields';
import { SaveDialogs } from './SaveDialogs';
import { SolutionFields } from './SolutionFields';
import { useQuestionEditor } from './useQuestionEditor';

afterEach(() => vi.restoreAllMocks());

const part = { id: 'p-1', partNo: '(1)', answerLatex: '旧答案', stemLatex: '求值', maxScore: 5 };
const question = paperQuestion.parse({
  id: 'item', paperId: 'paper', ownerId: 'owner', orderIndex: 0, no: '1', stemLatex: '计算',
  answerSource: 'ai_generated', parts: [part],
  createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
});

it('按小问 ID 核对答案与编号，识别增删和替换，允许仅调整顺序', () => {
  const other = { ...part, id: 'p-2', partNo: '(2)', answerLatex: '另一个答案' };
  expect(hasUnsavedPartAnswers([other, part], [part, other])).toBe(false);
  expect(hasUnsavedPartAnswers([part], [part, other])).toBe(true);
  expect(hasUnsavedPartAnswers([part, other], [part])).toBe(true);
  expect(hasUnsavedPartAnswers([{ ...part, id: 'replacement' }], [part])).toBe(true);
  expect(hasUnsavedPartAnswers([{ ...part, partNo: '(2)' }], [part])).toBe(true);
});

function Editor({ current = question }: { current?: typeof question }) {
  const editor = useQuestionEditor({
    question: current, paperId: current.paperId, focusLayout: false, pageCount: 0, currentPage: 1,
    nextQuestion: null, redraws: { pending: [], start: vi.fn() },
    onDeleted: vi.fn(), onStaleReload: vi.fn(), onSelectQuestion: vi.fn(), onRequestMerge: vi.fn(),
  });
  return (
    <>
      <CompositeParts editor={editor} />
      <SolutionFields editor={editor} />
      <SaveDialogs editor={editor} />
      <button onClick={() => editor.saveMutation.mutate({})}>保存本题</button>
      <button onClick={() => editor.confirmAnswerMutation.mutate()}>直接调用审定请求</button>
      {editor.confirmAnswerMutation.isError && <span>审定被拦截</span>}
    </>
  );
}

it('预览中同步到新版本时关闭旧确认框，重新打开后展示最新小问答案', async () => {
  const { rerender } = render(<AppProviders><Editor /></AppProviders>);
  fireEvent.click(screen.getByRole('button', { name: '确认参考答案' }));
  expect(await screen.findByRole('dialog')).toHaveTextContent('旧答案');
  const remote = paperQuestion.parse({
    ...question, parts: [{ ...part, answerLatex: '远端答案' }], updatedAt: '2026-12-03T00:00:00Z',
  });
  rerender(<AppProviders><Editor current={remote} /></AppProviders>);
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: '确认参考答案' }));
  expect(await screen.findByRole('dialog')).toHaveTextContent('远端答案');
});

it('修改小问后入口和提交均拦截，保存后预览新答案并用新版本审定', async () => {
  const saved = paperQuestion.parse({
    ...question, parts: [{ ...part, answerLatex: '新答案' }], updatedAt: '2026-12-02T00:00:00Z',
  });
  const update = vi.spyOn(api, 'updatePaperQuestion')
    .mockResolvedValueOnce(saved)
    .mockResolvedValueOnce({ ...saved, answerSource: 'teacher' });
  render(<AppProviders><Editor /></AppProviders>);
  const confirm = screen.getByRole('button', { name: '确认参考答案' });
  fireEvent.change(screen.getByLabelText('小问 (1) 参考答案'), { target: { value: '新答案' } });
  expect(confirm).toBeDisabled();
  expect(screen.getByText('请先保存小问修改后再审定')).toBeVisible();
  fireEvent.click(screen.getByText('直接调用审定请求'));
  expect(await screen.findByText('审定被拦截')).toBeVisible();
  expect(update).not.toHaveBeenCalled();

  fireEvent.click(screen.getByText('保存本题'));
  await waitFor(() => expect(confirm).toBeEnabled());
  expect(update.mock.calls[0][1].parts).toEqual(saved.parts);
  expect(update.mock.calls[0][1]).not.toHaveProperty('answerSource');
  fireEvent.click(confirm);
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent('新答案');
  expect(dialog).not.toHaveTextContent('旧答案');
  fireEvent.click(within(dialog).getByRole('button', { name: '确认设为教师审定答案' }));
  await waitFor(() => expect(update).toHaveBeenNthCalledWith(2, question.id, {
    answerSource: 'teacher', expectedUpdatedAt: saved.updatedAt,
  }));
});
