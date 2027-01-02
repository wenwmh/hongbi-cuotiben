import { paperQuestion, questionPart } from '@hongbi/schema';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { api } from '@/lib/api';
import { buildDirtyQuestionPatch } from '../papers/paperQuestionDraft';
import { CompositeParts } from './CompositeParts';
import { hasUnsavedPartAnswers } from './questionFields';
import { SaveDialogs } from './SaveDialogs';
import { SolutionFields } from './SolutionFields';
import { useQuestionEditor } from './useQuestionEditor';

afterEach(() => vi.restoreAllMocks());

const part = questionPart.parse({
  id: 'p-1', partNo: '(1)', answerLatex: '旧答案', stemLatex: '求值', maxScore: 5,
});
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

it('按采分点 ID 比对步骤、分值和规则，忽略字段顺序、首尾空白和纯排序调整', () => {
  const first = { id: 'r1', step: '列式', points: 2, rule: '写出公式' };
  const second = { id: 'r2', step: '计算', points: 3, rule: '' };
  const saved = { ...part, analysisLatex: '代入', rubric: [first, second] };
  const normalized = {
    ...part, analysisLatex: ' 代入 ',
    rubric: [second, { rule: ' 写出公式 ', points: 2, step: ' 列式 ', id: 'r1' }],
  };
  expect(hasUnsavedPartAnswers([normalized], [saved])).toBe(false);
  for (const change of [{ step: '代入' }, { points: 1 }, { rule: '写出依据' }, { id: 'r3' }]) {
    const draft = { ...saved, rubric: [{ ...first, ...change }, second] };
    expect(hasUnsavedPartAnswers([draft], [saved])).toBe(true);
  }
  expect(hasUnsavedPartAnswers([{ ...saved, rubric: [second] }], [saved])).toBe(true);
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

it('无答案时新增空白小问隐藏审定区，填写小问答案后提示先保存', () => {
  const empty = paperQuestion.parse({ ...question, parts: [], answerSource: 'none' });
  render(<AppProviders><Editor current={empty} /></AppProviders>);
  fireEvent.click(screen.getByRole('button', { name: '添加小问' }));
  expect(screen.queryByText('请先保存小问修改后再审定')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '确认参考答案' })).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('小问 (1) 参考答案'), { target: { value: '新答案' } });
  expect(screen.getByText('请先保存小问修改后再审定')).toBeVisible();
  expect(screen.getByRole('button', { name: '确认参考答案' })).toBeDisabled();
});

it('小问保存失败后保留草稿，入口和提交继续拦截审定', async () => {
  const update = vi.spyOn(api, 'updatePaperQuestion').mockRejectedValue(new Error('保存请求失败'));
  render(<AppProviders><Editor /></AppProviders>);
  const input = screen.getByLabelText('小问 (1) 参考答案');
  fireEvent.change(input, { target: { value: '新答案' } });
  fireEvent.click(screen.getByText('保存本题'));
  expect(await screen.findByText('保存请求失败')).toBeVisible();
  expect(input).toHaveValue('新答案');
  expect(screen.getByRole('button', { name: '确认参考答案' })).toBeDisabled();
  expect(screen.getByText('请先保存小问修改后再审定')).toBeVisible();
  fireEvent.click(screen.getByText('直接调用审定请求'));
  expect(await screen.findByText('审定被拦截')).toBeVisible();
  expect(update).toHaveBeenCalledTimes(1);
  expect(update.mock.calls[0][1]).not.toHaveProperty('answerSource');
});

it.each([
  { label: '参考答案', changes: { answerLatex: '新答案' } },
  { label: '解析', changes: { analysisLatex: '新解析' } },
])('仅修改小问$label 后入口和提交均拦截，保存后用新版本审定', async ({ label, changes }) => {
  const saved = paperQuestion.parse({
    ...question, parts: [{ ...part, ...changes }], updatedAt: '2026-12-02T00:00:00Z',
  });
  const update = vi.spyOn(api, 'updatePaperQuestion')
    .mockResolvedValueOnce(saved)
    .mockResolvedValueOnce({ ...saved, answerSource: 'teacher' });
  render(<AppProviders><Editor /></AppProviders>);
  const confirm = screen.getByRole('button', { name: '确认参考答案' });
  const value = changes.answerLatex ?? changes.analysisLatex;
  fireEvent.change(screen.getByLabelText(`小问 (1) ${label}`), { target: { value } });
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
  expect(dialog).toHaveTextContent(changes.answerLatex ?? part.answerLatex);
  if (changes.answerLatex) expect(dialog).not.toHaveTextContent('旧答案');
  fireEvent.click(within(dialog).getByRole('button', { name: '确认设为教师审定答案' }));
  await waitFor(() => expect(update).toHaveBeenNthCalledWith(2, question.id, {
    answerSource: 'teacher', expectedUpdatedAt: saved.updatedAt,
  }));
});

// @regression HB-REG-CARBON-WAVE3-20270101
it('纯证明/解答题仅有解析（无短答案）时可确认参考答案并预览解析', async () => {
  const proof = paperQuestion.parse({
    id: 'proof-1', paperId: 'paper', ownerId: 'owner', orderIndex: 0, no: '18',
    kind: 'written', stemLatex: '证明三角形全等', answerLatex: '', analysisLatex: '证明：由 SAS 得证。',
    answerSource: 'ai_generated', poolStatus: 'candidate', parts: [],
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
  });
  const update = vi.spyOn(api, 'updatePaperQuestion').mockResolvedValueOnce({
    ...proof, answerSource: 'teacher', poolStatus: 'verified', updatedAt: '2026-12-02T00:00:00Z',
  });
  render(<AppProviders><Editor current={proof} /></AppProviders>);
  const confirm = screen.getByRole('button', { name: /确认参考答案/ });
  expect(confirm).toBeEnabled();
  fireEvent.click(confirm);
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent('证明：由 SAS 得证。');
  fireEvent.click(within(dialog).getByRole('button', { name: '确认设为教师审定答案' }));
  await waitFor(() => expect(update).toHaveBeenCalledWith('proof-1', {
    answerSource: 'teacher', expectedUpdatedAt: proof.updatedAt,
  }));
  await waitFor(() => expect(screen.queryByRole('button', { name: /确认参考答案/ })).not.toBeInTheDocument());
});

// @regression HB-REG-CARBON-WAVE3-20270101
it('复合题仅子问含解析且 candidate+none，或已标 teacher 但未 verified 时均可点击确认', async () => {
  const subProofPart = questionPart.parse({
    id: 'p-proof', partNo: '(1)', answerLatex: '', analysisLatex: '证明：连接辅助线。', stemLatex: '求证', maxScore: 6,
  });
  const compProof = paperQuestion.parse({
    id: 'proof-2', paperId: 'paper', ownerId: 'owner', orderIndex: 0, no: '19',
    kind: 'written', stemLatex: '几何综合题', answerLatex: '', analysisLatex: '',
    answerSource: 'none', poolStatus: 'candidate', parts: [subProofPart],
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
  });
  const teacherUnverified = paperQuestion.parse({
    ...compProof, id: 'proof-3', answerSource: 'teacher', poolStatus: 'candidate',
  });
  const update = vi.spyOn(api, 'updatePaperQuestion').mockResolvedValueOnce({
    ...compProof, answerSource: 'teacher', poolStatus: 'verified', updatedAt: '2026-12-02T00:00:00Z',
  });
  const { rerender } = render(<AppProviders><Editor current={compProof} /></AppProviders>);
  const confirm = screen.getByRole('button', { name: /确认参考答案/ });
  expect(confirm).toBeEnabled();
  fireEvent.click(confirm);
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent('证明：连接辅助线。');
  fireEvent.click(within(dialog).getByRole('button', { name: '确认设为教师审定答案' }));
  await waitFor(() => expect(update).toHaveBeenCalledWith('proof-2', {
    answerSource: 'teacher', expectedUpdatedAt: compProof.updatedAt,
  }));

  rerender(<AppProviders><Editor key={teacherUnverified.id} current={teacherUnverified} /></AppProviders>);
  expect(screen.queryByRole('button', { name: /确认参考答案/ })).not.toBeInTheDocument();
  expect(await screen.findByText('答案已审定（待试卷转正或配图审校后入正式库）')).toBeInTheDocument();
});

// @regression HB-REG-CARBON-WAVE3-20270101
it('缺矢量图正式卷或草稿卷确认参考答案后隐藏重复按钮并给出待转正提示', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  const incompleteGeo = paperQuestion.parse({
    id: 'geo-inc-1', paperId: 'paper-formal', ownerId: 'owner', orderIndex: 0, no: '12',
    kind: 'written', stemLatex: '如图，求角度', answerLatex: '30°', analysisLatex: '由三角形内角和得 30°',
    answerSource: 'ai_generated', poolStatus: 'incomplete', figureKind: 'geometry', figureSvg: null,
    parts: [], createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
  });
  const update = vi.spyOn(api, 'updatePaperQuestion').mockResolvedValueOnce({
    ...incompleteGeo, answerSource: 'teacher', poolStatus: 'incomplete', updatedAt: '2026-12-02T00:00:00Z',
  });
  const formalClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  formalClient.setQueryData(['paper', 'paper-formal'], {
    id: 'paper-formal', sourceKind: 'library', questions: [incompleteGeo],
  });
  const { rerender } = render(
    <AppProviders client={formalClient}><Editor key="formal" current={incompleteGeo} /></AppProviders>,
  );
  fireEvent.click(screen.getByRole('button', { name: /确认参考答案/ }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: '确认设为教师审定答案' }));
  await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
  expect(await screen.findByText('已确认第 12 题参考答案（完成配图审校/试卷转正后入正式题库）')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /确认参考答案/ })).not.toBeInTheDocument();
  expect(screen.getByText('答案已审定 · 完成配图重绘/审校后自动入正式题库')).toBeInTheDocument();

  // 草稿卷即使非缺图，确认后同样展示草稿待转正说明而不重复常亮按钮
  const draftQ = paperQuestion.parse({
    ...incompleteGeo, id: 'draft-q-1', paperId: 'paper-draft', answerSource: 'teacher',
    poolStatus: 'candidate', figureKind: 'none', figureSvg: null,
  });
  const draftClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  draftClient.setQueryData(['paper', 'paper-draft'], {
    id: 'paper-draft', sourceKind: 'draft', questions: [draftQ],
  });
  rerender(<AppProviders client={draftClient}><Editor key="draft" current={draftQ} /></AppProviders>);
  expect(screen.queryByRole('button', { name: /确认参考答案/ })).not.toBeInTheDocument();
  expect(await screen.findByText('答案已审定（待试卷转正或配图审校后入正式库）')).toBeInTheDocument();

  // 教师在待审态修改答案文本后重新出现确认按钮
  fireEvent.change(screen.getByLabelText('参考答案'), { target: { value: '45°' } });
  expect(screen.getByRole('button', { name: /确认参考答案/ })).toBeEnabled();
});

// @regression HB-REG-CARBON-WAVE3-20270101
it('buildDirtyQuestionPatch 在解答题清空短答案但保留解析或子问解析时不误降级 answerSource', () => {
  const writtenBase = paperQuestion.parse({
    id: 'w-1', paperId: 'paper', ownerId: 'owner', orderIndex: 0, no: '20',
    kind: 'written', stemLatex: '证明题', answerLatex: '见证明', analysisLatex: '证明过程',
    answerSource: 'teacher', poolStatus: 'candidate', parts: [],
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
  });
  const draft = {
    no: '20', kind: 'written' as const, maxScore: 5, stemLatex: '证明题', optionsJson: [],
    isGraphicChoiceMode: false, optionLayout: 'auto' as const, parts: [],
    answerLatex: '', analysisLatex: '证明过程',
    figureSvg: null, figureTikz: null, figureCaption: null, figureMode: 'auto' as const,
    editedFigureFields: new Set<string>(), knowledgePoints: [], rubric: [],
  };
  expect(buildDirtyQuestionPatch(writtenBase, draft).patch.answerSource).toBeUndefined();
  const subAnalysisPart = questionPart.parse({
    id: 'p-a', partNo: '(1)', answerLatex: '', analysisLatex: '子问证明', stemLatex: '证明', maxScore: 5,
  });
  expect(buildDirtyQuestionPatch(writtenBase, { ...draft, analysisLatex: '', parts: [subAnalysisPart] }).patch.answerSource)
    .toBeUndefined();
  expect(buildDirtyQuestionPatch(writtenBase, { ...draft, analysisLatex: '' }).patch.answerSource).toBe('none');
});
