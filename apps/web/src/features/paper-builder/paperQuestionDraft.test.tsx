import { paperDetail, paperQuestion, questionPart, type PaperQuestion } from '@hongbi/schema';
import { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { api } from '@/lib/api';
import { PaperEditorPage } from '../papers/PaperEditorPage';
import { computeQuestionConflictDiffs } from '../papers/paperQuestionDraft';

vi.mock('@/lib/sse', () => ({ usePaperEvents: () => ({ connection: 'connected' }) }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const timestamps = { createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:01:00Z' };
const question = paperQuestion.parse({
  id: 'item', questionId: 'pool', paperId: 'paper', ownerId: 'owner', orderIndex: 0,
  no: '1', stemLatex: '求值', maxScore: 8, answerLatex: '42', answerSource: 'ai_generated', ...timestamps,
});
const part = questionPart.parse({
  id: 'p1', partNo: '(1)', kind: 'choice', optionsJson: ['A. 一\n二', 'B. 三'],
  figureKind: 'geometry', stemLatex: ' 选一项 ', answerLatex: 'A', maxScore: 3,
});
const emptyRow = { id: 'r1', step: '', points: 0, rule: '' };

function openEditor(overrides: Partial<PaperQuestion> = {}, pageCount = 0) {
  const item = { ...question, ...overrides };
  const paper = paperDetail.parse({
    id: item.paperId, ownerId: item.ownerId, title: '校对测试', status: 'done', pageCount, ...timestamps,
    subject: '物理', questions: [],
  });
  paper.questions = [item]; // 历史数据可包含当前 schema 已不接受的空行。
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [{ id: 'pool', subject: ' 数学 ' }] })));
  client.setQueryData(['paper', paper.id], paper);
  client.setQueryData(['me'], { id: 'owner', role: 'teacher' });
  client.setQueryData(['prompt-templates', 'extract_paper'], []);
  vi.spyOn(api, 'getPaper').mockImplementation(async () => paper);
  const update = vi.spyOn(api, 'updatePaperQuestion').mockImplementation(async (_, patch) => {
    const saved = { ...item, ...patch, updatedAt: '2026-12-01T00:02:00Z' } as PaperQuestion;
    paper.questions = [saved];
    return saved;
  });
  render(
    <MemoryRouter initialEntries={['/papers/paper']}>
      <AppProviders client={client}>
        <Routes><Route path="/papers/:paperId" element={<PaperEditorPage />} /></Routes>
      </AppProviders>
    </MemoryRouter>,
  );
  return { client, paper, update, stem: screen.getByLabelText(/题干内容（支持公式）/) };
}

const button = (name: string) => screen.getByRole('button', { name });
const change = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });

async function saveAndExpectPatch(update: ReturnType<typeof openEditor>['update'], patch: Partial<PaperQuestion>) {
  fireEvent.click(button('保存本题'));
  await waitFor(() => expect(update).toHaveBeenCalledWith('item', { ...patch, expectedUpdatedAt: question.updatedAt }));
}

// @regression HB-REG-REAL-E2E-20261229
it('高级公式和配图默认收起，源码与题干双向共用同一份保存草稿', async () => {
  const { stem, update } = openEditor();
  const summary = screen.getByText('高级公式源码与配图参数');
  expect(summary.closest('[data-arch-scope]')).toBeNull();
  expect(summary.closest('details')).not.toHaveAttribute('open');
  expect(screen.queryByLabelText('题干 LaTeX 源码')).toBeNull();
  change(stem, '求 $x$');
  fireEvent.click(summary);
  const source = await screen.findByLabelText('题干 LaTeX 源码');
  expect(source.closest('[data-arch-scope="advanced-drawer"]')).toBeTruthy();
  expect(source).toHaveValue('求 $x$');
  change(source, '求 $x^2$');
  fireEvent.click(summary);
  expect(stem).toHaveValue('求 $x^2$');
  await saveAndExpectPatch(update, { stemLatex: '求 $x^2$' });
});

it('原题的空采分点、顿号知识点、换行选项和旧校验错误均不锁换题，保存仅提交修改的字段', async () => {
  const { update, stem, client } = openEditor({
    kind: 'choice', knowledgePoints: ['函数、方程'], optionsJson: ['A. 一\n二', 'B. 三'],
    rubric: [emptyRow, { ...emptyRow, id: 'r2', rule: '旧规则' }],
  });
  const swap = button('换一题');
  expect(swap).toBeEnabled();
  expect(screen.getByText(/第 2 条采分点的步骤描述不能为空/)).toBeVisible();
  expect(fireEvent(window, new Event('beforeunload', { cancelable: true }))).toBe(true);
  change(stem, '新题干');
  expect(swap).toBeDisabled();
  expect(swap).toHaveAccessibleDescription('请先保存修改再换题');
  expect(screen.getByText('请先保存修改再换题')).toBeVisible();
  expect(fireEvent(window, new Event('beforeunload', { cancelable: true }))).toBe(false);
  change(stem, question.stemLatex);
  expect(swap).toBeEnabled();
  client.setQueryData(['taxonomy', '数学'], ['函数', '图像'].map(name => ({
    id: name, name, parentId: null, subject: '数学', sortOrder: 0, questionCount: 0,
  })));
  fireEvent.click(await screen.findByRole('button', { name: '移除 函数、方程' }));
  fireEvent.click(button('选考点'));
  for (const name of ['函数', '图像']) fireEvent.click(button(name));
  await saveAndExpectPatch(update, { knowledgePoints: ['函数', '图像'] });
  await waitFor(() => expect(swap).toBeEnabled());
});

it('已有空采分点首次打开干净，新增无效采分点拦截离页和保存，恢复原值后可换题', async () => {
  const { update } = openEditor({ rubric: [emptyRow] });
  expect(button('换一题')).toBeEnabled();
  change(screen.getByLabelText('采分点 1 判分细则'), '新规则');
  expect(button('换一题')).toBeDisabled();
  fireEvent.click(button('保存本题'));
  await waitFor(() => expect(button('保存本题')).toBeEnabled());
  expect(update).not.toHaveBeenCalled();
  change(screen.getByLabelText('采分点 1 判分细则'), '');
  expect(button('换一题')).toBeEnabled();
});

it('原有小问校验错误保留提示，修改选项后只提交选项，新增无效输入仍拦截', async () => {
  const { update } = openEditor({
    kind: 'choice', knowledgePoints: ['函数、图像'], parts: [{ ...part, stemLatex: '' }],
    optionsJson: ['A. 原选项'], rubric: [emptyRow],
  });
  expect(button('换一题')).toBeEnabled();
  change(screen.getByLabelText(/选项（每行一个/), 'A. 甲\nB. 乙');
  await saveAndExpectPatch(update, { optionsJson: ['A. 甲', 'B. 乙'] });
  await waitFor(() => expect(button('换一题')).toBeEnabled());
  change(screen.getByLabelText('小问 (1) 分值'), '');
  expect(button('换一题')).toBeDisabled();
  expect(fireEvent(window, new Event('beforeunload', { cancelable: true }))).toBe(false);
});

it('复合题初始分值差异不判脏，编辑小问保留可选字段、原文和母题分值', async () => {
  const { update } = openEditor({ parts: [part] });
  expect(button('换一题')).toBeEnabled();
  change(screen.getByLabelText('小问 (1) 参考答案'), 'B');
  expect(button('换一题')).toBeDisabled();
  await saveAndExpectPatch(update, { parts: [{ ...part, answerLatex: 'B' }] });
});

it('小问字段顺序不同不产生冲突差异', () => {
  const base = { ...question, parts: [part] };
  const { figureKind, ...rest } = part;
  const reordered = { ...base, parts: [{ figureKind, ...rest }] };
  const diffs = computeQuestionConflictDiffs(base, {
    ...base, parts: [part], optionLayout: 'auto', figureMode: 'auto', rubric: [],
    isGraphicChoiceMode: false, editedFigureFields: new Set(),
  }, reordered);
  expect(diffs).toEqual([]);
});

it('首屏原图失败收起原卷并展开预览，重试失败可翻页，恢复后才允许对原页框选', async () => {
  const matchMedia = window.matchMedia;
  vi.stubGlobal('matchMedia', (q: string) => ({ ...matchMedia(q), matches: q === '(min-width: 1024px)' }));
  vi.stubGlobal('innerWidth', 1366);
  const { stem } = openEditor({ kind: 'choice', parts: [{ ...part, figureKind: 'illustration' }] }, 2);
  expect(screen.getByText('实时预览与配图重绘').parentElement).not.toHaveAttribute('open');
  change(stem, '草稿');
  fireEvent.error(screen.getByAltText('原卷第 1 页'));
  expect(document.getElementById('paper-viewer')).toBeNull();
  expect(screen.getByText(/原卷第 1 页加载失败/)).toBeVisible();
  expect(screen.getByLabelText(/题干内容（支持公式）/)).toHaveValue('草稿');
  expect(button('从原卷框选配图')).toBeVisible();
  expect(button('从原卷框选配图')).toBeDisabled();
  expect(button('框选选项 A 配图')).toBeDisabled();
  expect(button('框选小问 (1) 选项 A 配图')).toBeDisabled();
  fireEvent.click(button('重试原卷'));
  fireEvent.error(screen.getByAltText('原卷第 1 页'));
  fireEvent.click(button('下一页'));
  expect(button('框选选项 A 配图')).toBeDisabled();
  fireEvent.load(screen.getByAltText('原卷第 2 页'));
  expect(button('框选选项 A 配图')).toBeEnabled();
  fireEvent.click(button('上一页'));
  expect(button('框选选项 A 配图')).toBeDisabled();
  fireEvent.load(screen.getByAltText('原卷第 1 页'));
  expect(button('框选选项 A 配图')).toBeEnabled();
  expect(screen.queryByText(/暂时无法框选/)).toBeNull();
});

it('慢保存期间锁定编辑与写操作，拒绝重复请求和输入，失败保留草稿并解锁', async () => {
  const { update, stem } = openEditor();
  let rejectSave!: (error: Error) => void;
  update.mockImplementationOnce(() => new Promise((_, reject) => { rejectSave = reject; }));
  change(stem, '本次输入');
  const save = button('保存本题');
  save.focus();
  fireEvent.click(save);
  await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
  expect(screen.getByLabelText('本题编辑与预览')).toHaveAttribute('aria-busy', 'true');
  expect(stem).toBeDisabled();
  expect(button('拆小问')).toBeDisabled();
  expect(button('AI 矢量重绘')).toBeDisabled();
  expect(screen.getByLabelText(/知识点标签/)).toBeDisabled();
  change(stem, '请求中的输入');
  expect(stem).toHaveValue('本次输入');
  fireEvent.click(save);
  expect(update).toHaveBeenCalledTimes(1);
  await act(async () => rejectSave(new Error('保存失败')));
  await waitFor(() => expect(stem).toBeEnabled());
  expect(stem).toHaveValue('本次输入');
  expect(save).toHaveFocus();
  expect(button('换一题')).toBeDisabled();
});

it('慢保存成功前拦截连续点击和输入，保存并继续复用同一请求，成功后可编辑', async () => {
  const { update, stem, paper } = openEditor();
  let resolveSave!: (item: PaperQuestion) => void;
  update.mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve; }));
  change(stem, '提交内容');
  fireEvent.click(button('保存本题'));
  await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
  change(stem, '并发输入');
  expect(stem).toHaveValue('提交内容');
  fireEvent.click(button('整卷源码'));
  fireEvent.click(button('保存并继续'));
  const saved = { ...question, stemLatex: '提交内容', updatedAt: '2026-12-03T00:00:00Z' };
  paper.questions = [saved];
  await act(async () => resolveSave(saved));
  const dialog = await screen.findByRole('dialog', { name: /整卷 LaTeX/ });
  expect(update).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(dialog, { key: 'Escape' });
  await waitFor(() => expect(stem).toBeEnabled());
  expect(stem).toHaveValue('提交内容');
  expect(button('换一题')).toBeEnabled();
  change(stem, '下一次修改');
  expect(stem).toHaveValue('下一次修改');
  expect(button('换一题')).toBeDisabled();
});

it('拆小问支持取消、保存并继续，按保存响应预填，未识别第二问只有占位且禁止空白提交', async () => {
  const { update, stem } = openEditor();
  const split = vi.spyOn(api, 'splitPaperQuestion').mockResolvedValue([]);
  change(stem, '编辑后');
  fireEvent.click(button('拆小问'));
  fireEvent.click(button('留在当前题'));
  expect(stem).toHaveValue('编辑后');
  expect(screen.queryByText(/原地拆题/)).toBeNull();
  update.mockResolvedValueOnce({ ...question, stemLatex: '服务端保存后', updatedAt: '2026-12-02T00:00:00Z' });
  fireEvent.click(button('拆小问'));
  fireEvent.click(button('保存并继续'));
  const dialog = await screen.findByRole('dialog', { name: /原地拆题/ });
  const first = within(dialog).getByDisplayValue('服务端保存后');
  expect(first).toBeVisible();
  const second = screen.getByPlaceholderText('请补充第 (2) 问内容');
  expect(second).toHaveValue('');
  change(second, '  ');
  fireEvent.click(button('确认拆分为 2 题'));
  expect(await screen.findByText('请填写小问题干')).toBeVisible();
  expect(split).not.toHaveBeenCalled();
  change(second, '下一问');
  fireEvent.click(button('确认拆分为 2 题'));
  await waitFor(() => expect(split).toHaveBeenCalledWith('item', { parts: [
    { no: '1(1)', maxScore: 4, answerLatex: '42', stemLatex: '服务端保存后' },
    { no: '1(2)', maxScore: 4, answerLatex: '', stemLatex: '下一问' },
  ] }));
});

it('拆题前保存失败留在编辑器，放弃后使用后台刷新的最新快照', async () => {
  const { update, stem, client, paper } = openEditor();
  change(stem, '本地修改');
  update.mockRejectedValueOnce(new Error('保存出错'));
  fireEvent.click(button('拆小问'));
  fireEvent.click(button('保存并继续'));
  await screen.findByText('保存出错');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(stem).toHaveValue('本地修改');
  const remote = { ...question, no: '8', stemLatex: '远端题干 （2）第二问', updatedAt: '2026-12-02T00:00:00Z' };
  client.setQueryData(['paper', paper.id], { ...paper, questions: [remote] });
  await screen.findByRole('button', { name: /第 8 题/ });
  fireEvent.click(button('拆小问'));
  fireEvent.click(button('放弃修改'));
  const dialog = await screen.findByRole('dialog', { name: /原地拆题/ });
  expect(within(dialog).getByDisplayValue('远端题干')).toBeVisible();
  expect(within(dialog).getByDisplayValue('（2）第二问')).toBeVisible();
});

// @regression HB-REG-REAL-E2E-20261229
it('数理题干、独立选项和图形选项均引导矢量重绘，展示原卷异常提示', () => {
  openEditor({
    kind: 'choice', figureKind: 'geometry', optionsJson: ['A. 甲', 'B. 乙'],
    parts: [{ ...part, figureKind: 'illustration' }], diagramSpec: { source_anomaly: '红笔改字' },
  }, 2);
  expect(screen.getByText(/原卷待核对：红笔改字/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /框选|重框/ })).toBeNull();
  fireEvent.click(button('选项已在配图中'));
  expect(screen.queryByRole('button', { name: /框选|重框/ })).toBeNull();
  fireEvent.click(button('AI 矢量重绘'));
  expect(screen.getByRole('dialog', { name: /AI 矢量重绘/ })).toBeInTheDocument();
});

// @regression HB-REG-REAL-E2E-20261229
it('插画母题保留重裁入口且独立保护数理小问', () => {
  openEditor({ kind: 'choice', figureKind: 'illustration', parts: [part] }, 2);
  expect(button('从原卷框选配图')).toBeEnabled();
  expect(button('框选选项 A 配图')).toBeEnabled();
  expect(screen.queryByRole('button', { name: /框选小问/ })).toBeNull();
  expect(screen.queryByText(/小问 .*分选项独立配图/)).toBeNull();
});
