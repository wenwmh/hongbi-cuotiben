import { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';
import { FileThumbStrip } from '@/components/FileThumbStrip';
import { PageViewer } from '@/components/PageViewer';
import { QuestionFigure } from '@/components/QuestionFigure';
import { ApiError } from '@/lib/api';
import { SubmissionGradePage } from './SubmissionGradePage';

const api = vi.hoisted(() => ({
  me: vi.fn(), getBatch: vi.fn(), getSubmission: vi.fn(), listPromptTemplates: vi.fn(),
  resolveRecheck: vi.fn(), patchResult: vi.fn(), getLastUndoToken: vi.fn(), undoResult: vi.fn(),
}));
vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof import('@/lib/api')>();
  return { ...actual, api: { ...actual.api, ...api } };
});

const steps = [
  { stepId: 'a', step: '列出等式', score: 2, maxScore: 2, note: '' },
  { stepId: 'b', step: '消去分母', score: 1, maxScore: 2, note: '' },
  { stepId: 'c', step: '代回检验', score: 0, maxScore: 2, note: '' },
];
const first = {
  id: 'r1', submissionId: 'sample', questionNo: '18', orderIndex: 0, page: 3, pages: [3],
  status: 'needs_review', score: 3, maxScore: 6, verdict: 'partial', stepScores: steps,
  studentAnswerLatex: 'x=5', comment: '请核对等式', updatedAt: '2026-12-25T00:00:00Z',
  wrongExcerptLatex: '求下列分式方程的解。',
};
const recheck = {
  status: 'pending', verdict: 'partial', score: 4, maxScore: 6, issues: ['请核对约分'], comment: '',
  stepScores: [steps[2], { ...steps[1], score: 2 }, steps[0]],
};
const second = {
  ...first, id: 'r2', questionNo: '19', orderIndex: 1, page: 4, pages: [4], stepScores: [],
};

function openGrade(row: object, search = '') {
  const summary = {
    id: 'sample', batchId: 'demo', label: '演示样卷', status: 'done', pageCount: 5,
    totalScore: 6, maxScore: 12, needsReviewCount: 2, sourceFiles: [],
  };
  api.getBatch.mockResolvedValue({ id: 'demo', title: '数学', submissions: [summary] });
  api.getSubmission.mockImplementation(async () => structuredClone({ ...summary, results: [row, second] }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter initialEntries={['/batches/demo/submissions/sample' + search]}>
      <AppProviders client={client}>
        <Routes>
          <Route path="/batches/:batchId/submissions/:submissionId" element={<SubmissionGradePage />} />
        </Routes>
      </AppProviders>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  api.me.mockResolvedValue({ id: 'teacher', role: 'teacher', prefs: {} });
  api.listPromptTemplates.mockResolvedValue([]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('复核步骤按 ID 配对，仅浮出扣分有分歧的一步，整题裁定带版本并继续下一待核', async () => {
  const row = { ...first, recheck };
  api.resolveRecheck.mockImplementation(async () => {
    Object.assign(row, { status: 'ok', score: 4, recheck: { ...recheck, status: 'adopted_recheck' } });
    return row;
  });
  openGrade(row);
  await screen.findByText('自动复核存在分歧');
  const lines = document.querySelectorAll('[data-slot="review-difference"]');
  expect(lines).toHaveLength(1);
  expect(lines[0]).toHaveTextContent('第 2 步');
  expect(lines[0]).toHaveTextContent('消去分母');
  expect(lines[0]).toHaveTextContent('主审 1 / 2 分');
  expect(lines[0]).toHaveTextContent('复核 2 / 2 分');
  expect(screen.queryByText('列出等式')).toBeNull();
  expect(screen.queryByText('代回检验')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '采纳复核（4 分）' }));
  await waitFor(() => expect(api.resolveRecheck).toHaveBeenCalledWith('r1', {
    choice: 'recheck', expectedUpdatedAt: first.updatedAt,
  }));
  await screen.findByLabelText('第 19 题得分');
  fireEvent.click(screen.getByRole('button', { name: '整卷列表' }));
  await screen.findByRole('button', { name: /展开第 18 题/ });
  expect(screen.getByAltText('原卷第 4 页')).toBeInTheDocument();
});

it('底部确认保留主审，使用整题裁定版本并阻止重复提交', async () => {
  api.resolveRecheck.mockResolvedValue({ ...first, status: 'ok', recheck: { ...recheck, status: 'adopted_primary' } });
  openGrade({ ...first, recheck });
  const action = await screen.findByRole('button', { name: '确认本题并下一待核' });
  fireEvent.click(action);
  fireEvent.click(action);
  await waitFor(() => expect(api.resolveRecheck).toHaveBeenCalledWith('r1', {
    choice: 'primary', expectedUpdatedAt: first.updatedAt,
  }));
  expect(api.resolveRecheck).toHaveBeenCalledTimes(1);
  expect(api.patchResult).not.toHaveBeenCalled();
});

it('多处分歧分步选择，单次提交保留无争议步骤，未确认时保护草稿', async () => {
  const row = { ...first, recheck: { ...recheck, stepScores: [steps[0], { ...steps[1], score: 2 }, { ...steps[2], score: 1 }] } };
  api.patchResult.mockResolvedValue({ ...first, status: 'ok', score: 4 });
  openGrade(row);
  const action = await screen.findByRole('button', { name: '确认本题并下一待核' });
  const lines = document.querySelectorAll<HTMLElement>('[data-slot="review-difference"]');
  fireEvent.click(within(lines[0]).getByRole('button', { name: /采纳复核/ }));
  expect(action).toBeDisabled();
  fireEvent.keyDown(window, { key: 'j' });
  fireEvent.click(await screen.findByRole('button', { name: '留在本题' }));
  expect(screen.getByAltText('原卷第 3 页')).toBeInTheDocument();
  expect(within(lines[0]).getByRole('button', { name: /采纳复核/ })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByRole('link', { name: '返回批次' }));
  expect(await screen.findByText('当前有未保存的改分或评语')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '留在此卷' }));
  fireEvent.click(within(lines[1]).getByRole('button', { name: /保留主审/ }));
  expect(api.patchResult).not.toHaveBeenCalled();
  fireEvent.click(action);
  await waitFor(() => expect(api.patchResult).toHaveBeenCalledWith('r1', {
    expectedUpdatedAt: first.updatedAt,
    stepScores: [steps[0], { ...steps[1], score: 2 }, steps[2]],
  }));
  expect(api.patchResult).toHaveBeenCalledTimes(1);
});

it('复核额外步骤列在复核说明里，不参与逐步裁定', async () => {
  const extra = { stepId: 'd', step: '说明增根的取舍', score: 0, maxScore: 1, note: '' };
  openGrade({ ...first, recheck: { ...recheck, stepScores: [...recheck.stepScores, extra], issues: [] } });
  const summary = await screen.findByText('复核说明');
  fireEvent.click(summary);
  const details = summary.closest('details')!;
  expect(details).toHaveTextContent('说明增根的取舍');
  expect(details).toHaveTextContent('0 / 1 分');
  expect(details).not.toHaveTextContent('列出等式');
  expect(document.querySelectorAll('[data-slot="review-difference"]')).toHaveLength(1);
});

it('小问混合采纳后只清除满分小问的错因，保留未配对复核步骤供查阅', async () => {
  const part = { partId: 'p1', partNo: '(1)', score: 1, maxScore: 2, verdict: 'partial',
    errorTag: 'calculation', stepScores: [steps[1]], comment: '' };
  const other = { ...part, partId: 'p2', partNo: '(2)', stepScores: [{ ...steps[1] }] };
  const fullStep = { ...steps[1], score: 2 };
  const extra = { ...steps[2], step: '补充说明' };
  openGrade({ ...first, stepScores: [], partResults: [part, other], recheckPartResults: [
    { ...part, stepScores: [fullStep, extra] }, { ...other, stepScores: [fullStep] },
  ] });
  api.patchResult.mockResolvedValue({ ...first, status: 'ok', teacherOverridden: true });
  fireEvent.click(await screen.findByText('复核说明'));
  expect(screen.getByText(/补充说明/)).toHaveTextContent('(1) · 补充说明');
  const lines = document.querySelectorAll<HTMLElement>('[data-slot="review-difference"]');
  expect(lines).toHaveLength(2);
  fireEvent.click(within(lines[0]).getByRole('button', { name: /采纳复核/ }));
  fireEvent.click(within(lines[1]).getByRole('button', { name: /保留主审/ }));
  fireEvent.click(screen.getByRole('button', { name: '确认本题并下一待核' }));
  await waitFor(() => expect(api.patchResult).toHaveBeenCalledWith('r1', {
    expectedUpdatedAt: first.updatedAt,
    partResults: [{ ...part, score: 2, verdict: 'correct', errorTag: null, stepScores: [fullStep] }, other],
  }));
});

it('复合题即使仅附小问复核结果，也只浮出不同的小问', async () => {
  const part = { partId: 'p1', partNo: '(1)', score: 1, maxScore: 3, verdict: 'partial', comment: '第一问过程' };
  const other = { ...part, partId: 'p2', partNo: '(2)', score: 2, comment: '第二问过程' };
  openGrade({ ...first, stepScores: [], partResults: [part, other], recheckPartResults: [{ ...other, score: 1 }, part] });
  await screen.findByText('小问 (2)');
  expect(document.querySelectorAll('[data-slot="review-difference"]')).toHaveLength(1);
  expect(screen.queryByText('第一问过程')).toBeNull();
  fireEvent.keyDown(window, { key: 'r' });
  expect(screen.getByText('第一问过程')).toBeInTheDocument();
  api.patchResult.mockResolvedValue({ ...first, status: 'ok', teacherOverridden: true });
  fireEvent.click(screen.getByRole('button', { name: '采纳复核建议' }));
  await waitFor(() => expect(api.patchResult).toHaveBeenCalledWith('r1', {
    expectedUpdatedAt: first.updatedAt, partResults: [part, { ...other, score: 1 }],
  }));
});

it('满分、部分、零分三色可扫读，R 和点击共用展开状态，确认行独立于滚动题单', async () => {
  openGrade(first);
  const toggle = await screen.findByRole('button', { name: /过程分.*3 步/ });
  const anchor = document.querySelector('[data-slot="grade-confirm-anchor"]')!;
  const scroll = document.querySelector('[data-slot="grade-cards-scroll"]')!;
  const action = screen.getByRole('button', { name: '确认本题并下一待核' });
  expect(scroll.nextElementSibling).toBe(anchor);
  expect(anchor).toHaveClass('shrink-0');
  expect(anchor).toContainElement(action);
  expect(scroll).toHaveClass('min-h-0', 'overflow-y-auto');
  expect(within(screen.getByRole('banner')).getByText('已核 0/2')).toHaveClass('tabular-nums');
  const bars = within(toggle).getAllByRole('img');
  ['#236B46', '#B4690E', '#A83A2A'].forEach((color, i) => expect(bars[i]).toHaveStyle({ backgroundColor: color }));
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  fireEvent.keyDown(window, { key: 'R' });
  expect(screen.getByLabelText('第 18 题步骤 1 得分')).toBeInTheDocument();
  fireEvent.click(screen.getAllByRole('button', { name: /识别原题.*展开/ })[0]);
  expect(screen.getByRole('button', { name: '确认本题并下一待核' })).toBe(action);
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(anchor).toContainElement(action);
  fireEvent.keyDown(window, { key: 'j' });
  expect(screen.getByAltText('原卷第 4 页')).toBeInTheDocument();
  fireEvent.keyDown(window, { key: 'k' });
  expect(screen.getByAltText('原卷第 3 页')).toBeInTheDocument();
});

it('没有 ariaExpanded 反射属性时 R 仍能统一过程分与小问的展开状态', async () => {
  const part = { partId: 'p1', partNo: '(1)', score: 1, maxScore: 3, verdict: 'partial', comment: '' };
  openGrade({ ...first, partResults: [part] });
  const process = await screen.findByRole('button', { name: /过程分.*3 步/ });
  const parts = document.querySelector<HTMLButtonElement>('[data-slot="part-score-toggle"]')!;
  for (const toggle of [process, parts]) Object.defineProperty(toggle, 'ariaExpanded', { value: undefined });
  fireEvent.click(process);
  expect(process).toHaveAttribute('aria-expanded', 'true');
  expect(parts).toHaveAttribute('aria-expanded', 'false');
  fireEvent.keyDown(window, { key: 'R' });
  expect(process).toHaveAttribute('aria-expanded', 'false');
  expect(parts).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(parts);
  fireEvent.keyDown(window, { key: 'r' });
  expect(process).toHaveAttribute('aria-expanded', 'true');
  expect(parts).toHaveAttribute('aria-expanded', 'true');
});

it('确认保留主审时使用版本校验，409 留在原题，未保存的改分禁止确认和切卷', async () => {
  api.patchResult.mockRejectedValue(new ApiError(409, '本题已被其他老师修改'));
  openGrade(first);
  const action = await screen.findByRole('button', { name: '确认本题并下一待核' });
  fireEvent.click(action);
  await screen.findByText('本题已被其他老师修改');
  expect(api.patchResult).toHaveBeenCalledWith('r1', { status: 'ok', expectedUpdatedAt: first.updatedAt });
  expect(screen.getByAltText('原卷第 3 页')).toBeInTheDocument();
  const score = screen.getByLabelText('第 18 题得分');
  fireEvent.change(score, { target: { value: '2' } });
  expect(action).toBeDisabled();
  fireEvent.click(screen.getByRole('link', { name: '返回批次' }));
  fireEvent.click(await screen.findByRole('button', { name: '留在此卷' }));
  expect(score).toHaveValue('2');
});

it('清晰客观题按需查看笔迹', async () => {
  openGrade({ ...first, status: 'ok', stepScores: [], selectedOption: 'B', studentAnswerLatex: 'B',
    comment: '正确选项为 A', answerSliceKey: 'clear' });
  fireEvent.click(await screen.findByRole('button', { name: /切换到第 18 题/ }));
  fireEvent.click(screen.getByText('区域与重批'));
  expect(await screen.findByText('按需查看原卷笔迹 ▸')).toBeVisible();
  expect(screen.queryByAltText(/学生原卷/)).toBeNull();
  fireEvent.click(screen.getByText('按需查看原卷笔迹 ▸'));
  expect(screen.getByAltText(/学生原卷/)).toBeInTheDocument();
});

it('涂改客观题直接展示笔迹和提示', async () => {
  openGrade({ ...first, stepScores: [], selectedOption: 'B', studentAnswerLatex: 'B',
    comment: '涂改后选 B', answerSliceKey: 'ink' });
  expect(await screen.findByText('正常涂改不扣分')).toBeVisible();
  expect(screen.getByAltText(/学生原卷/)).toBeVisible();
});

it('切图不插入 P1，快速解码免骨架，连续切换和重试从 120ms 重新计时', () => {
  vi.useFakeTimers();
  function viewer(page: number, documentPending = false) {
    return (
      <AppProviders client={client}>
        <PageViewer documentKey="sample" documentPending={documentPending} imageUrl={`/pages/${page}`}
          page={page} totalPages={8} onPageChange={vi.fn()} />
      </AppProviders>
    );
  }
  const client = new QueryClient();
  const { container, rerender } = render(viewer(1, true));
  const skeleton = () => container.querySelector('[data-slot="page-paper-skeleton"]');
  const tick = (ms: number) => act(() => vi.advanceTimersByTime(ms));
  expect(container.querySelector('img')).toBeNull();
  rerender(viewer(3));
  tick(119);
  expect(skeleton()).toBeNull();
  fireEvent.load(screen.getByAltText('原卷第 3 页'));
  tick(160);
  expect(skeleton()).toBeNull();
  const previousImage = screen.getByAltText('原卷第 3 页');
  rerender(viewer(4));
  tick(70);
  rerender(viewer(3));
  tick(160);
  expect(screen.getByAltText('原卷第 3 页')).toBe(previousImage);
  expect(previousImage).toHaveClass('opacity-100');
  expect(skeleton()).toBeNull();
  rerender(viewer(5));
  expect(previousImage).toHaveAttribute('aria-hidden', 'true');
  tick(80);
  rerender(viewer(6));
  tick(119);
  expect(skeleton()).toBeNull();
  tick(1);
  expect(skeleton()).toBeVisible();
  expect(previousImage).not.toBeInTheDocument();
  expect(screen.queryByAltText('原卷第 1 页')).toBeNull();
  fireEvent.error(screen.getByAltText('原卷第 6 页'));
  fireEvent.click(screen.getByText('重新加载'));
  expect(skeleton()).toBeNull();
  const image = screen.getByAltText('原卷第 6 页');
  fireEvent.load(image);
  expect(image).toHaveClass('opacity-100', 'motion-safe:duration-150');
  rerender(viewer(1, true));
  expect(container.querySelector('img')).toBeNull();
  tick(120);
  expect(skeleton()).toBeVisible();
});

it('题卡和放大预览仅保留配图无障碍名称，四幅独立选图仍为网格', async () => {
  const caption = '截面与底边的关系';
  const svg = '<svg viewBox="0 0 30 30"><circle cx="15" cy="15" r="12"/></svg>';
  const { container } = render(
    <AppProviders client={new QueryClient()}>
      <CompositeQuestionView stemLatex="选择正确图形" figureImageUrl="/figure" figureCaption={caption}
        optionLayout="list" structuredOptions={['A', 'B', 'C', 'D'].map((key) => ({
          key, contentLatex: '', figureSvg: svg, figureImageKey: null,
        }))} />
      <QuestionFigure svg={svg} caption="三角形示意图" />
    </AppProviders>,
  );
  expect(container.querySelector('[data-slot="choice-options-list"]')).toHaveClass('grid-cols-2');
  expect(screen.getByAltText(caption)).toBeInTheDocument();
  expect(screen.queryByText('三角形示意图')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: `放大查看配图：${caption}` }));
  expect(within(await screen.findByRole('dialog')).getByAltText(caption)).toBeInTheDocument();
  expect(screen.queryByText(caption)).toBeNull();
});

it.each([1, 2])('第 %i 页缩略图即时切换全图，重排跟随原文件且复用同一张图', (page) => {
  const create = vi.fn((file: File) => 'blob:' + file.name);
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL(file: Blob | MediaSource) { return create(file as File); }
  });
  const files = ['1.jpg', '2.jpg'].map((name) => new File(['sample'], name, { type: 'image/jpeg' }));
  const client = new QueryClient();
  const strip = (list: File[]) => (
    <AppProviders client={client}>
      <FileThumbStrip files={list} onMove={vi.fn()} />
    </AppProviders>
  );
  const { rerender } = render(strip(files));
  const preview = screen.getByRole('button', { name: `查看第 ${page} 页全图` });
  preview.focus();
  fireEvent.click(preview);
  rerender(strip([...files].reverse()));
  expect(preview).toHaveAttribute('aria-pressed', 'true');
  expect(preview).toHaveAccessibleName(`查看第 ${3 - page} 页全图`);
  expect(preview).toHaveFocus();
  expect(create).toHaveBeenCalledTimes(2);
});
