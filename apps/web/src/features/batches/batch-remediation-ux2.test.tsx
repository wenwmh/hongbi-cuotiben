import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AppProviders } from '@/app/providers';
import * as apiModule from '@/lib/api';
import { BatchDetailPage } from './BatchDetailPage';

const batchTitle = '九年级几何周测';
const rates = [0.3, 0, 0.8, 0.2, 0.7, 0.9, 0.6];

function renderBatch({
  linked = false, missing = 0, noSample = 0, extraSamples = false, mixedSamples = false, settledFlagSamples = false,
} = {}) {
  const stats = rates.map((errorRate, index) => {
    const no = index + 1;
    return {
      questionNo: String(no),
      paperQuestionId: linked ? `slot-${no}` : null,
      count: 10, errorRate, wrongCount: Math.round(errorRate * 10), averageScore: 2, maxScore: 5,
      stemLatex: `原题题干${no}`, referenceAnswerLatex: `标准答案${no}`,
      samples: [{
        resultId: no === noSample ? ' ' : `result-${no}`,
        submissionId: 'sub-1', label: '小林', verdict: 'wrong', score: 0, maxScore: 5,
        status: 'ok' as string | undefined,
        settled: undefined as boolean | undefined,
        studentAnswerLatex: '学生错解', comment: '',
      }] as Array<{
        resultId: string; submissionId: string; label: string; verdict: string;
        score: number | null; maxScore: number; status?: string; settled?: boolean; studentAnswerLatex: string; comment: string;
      }>,
    };
  });
  if (extraSamples) {
    const samples = stats[5].samples;
    samples.push(
      { ...samples[0], submissionId: 'sub-2', resultId: ' result-6b ' },
      { ...samples[0], submissionId: 'sub-3', resultId: 'result-6c' },
    );
  }
  if (mixedSamples) {
    stats[5].samples = [
      { resultId: 'result-6-review', submissionId: 'sub-1', label: '甲', status: 'needs_review', score: null, maxScore: 5, verdict: 'review', studentAnswerLatex: '', comment: '' },
      { resultId: 'result-6-ok', submissionId: 'sub-2', label: '乙', status: 'ok', score: 5, maxScore: 5, verdict: 'correct', studentAnswerLatex: '正解', comment: '' },
      { resultId: 'result-6-wrong', submissionId: 'sub-3', label: '丙', status: 'ok', score: 0, maxScore: 5, verdict: 'wrong', studentAnswerLatex: '错解', comment: '' },
    ];
    // 全为未核清样本时必须跳过并提示先完成复核
    stats[2].samples = [
      { resultId: 'result-3-review', submissionId: 'sub-1', label: '甲', status: 'needs_review', score: null, maxScore: 5, verdict: 'review', studentAnswerLatex: '', comment: '' },
    ];
    // 仅有满分已核清样本时可安全回退到该已核清样本
    stats[4].samples = [
      { resultId: 'result-5-ok', submissionId: 'sub-2', label: '乙', status: 'ok', score: 5, maxScore: 5, verdict: 'correct', studentAnswerLatex: '正解', comment: '' },
    ];
  }
  if (settledFlagSamples) {
    stats[5].samples = [
      { resultId: 'result-6-anomaly', submissionId: 'sub-1', label: '异常卷甲', status: 'ok', score: 0, maxScore: 5, verdict: 'wrong', settled: false, studentAnswerLatex: '异常错解', comment: '' },
      { resultId: 'result-6-settled', submissionId: 'sub-2', label: '正常卷乙', status: 'ok', score: 0, maxScore: 5, verdict: 'wrong', settled: true, studentAnswerLatex: '真实错解', comment: '' },
    ];
    stats[2].samples = [
      { resultId: 'result-3-anomaly', submissionId: 'sub-1', label: '异常卷甲', status: 'ok', score: 0, maxScore: 5, verdict: 'wrong', settled: false, studentAnswerLatex: '异常错解', comment: '' },
    ];
  }
  const batch = {
    id: 'batch-1', title: batchTitle, ownerId: 'teacher', createdAt: '2026-12-25T00:00:00Z',
    paperId: linked ? 'original' : null, classId: linked ? 'class-1' : null,
    referenceText: '', referenceFiles: [], draftStandard: null,
    submissions: [1, 2, 3].map((n) => ({
      id: `sub-${n}`, label: `学生${n}`, sourceFiles: [], status: 'done',
      totalScore: 20, maxScore: 35, needsReviewCount: 0,
    })),
  };
  const questions = stats.map((row) => ({
    id: row.paperQuestionId, paperId: 'original', no: row.questionNo,
    questionId: Number(row.questionNo) === missing ? null : `pool-${row.questionNo}`,
    maxScore: 5, stemLatex: row.stemLatex, answerLatex: row.referenceAnswerLatex,
    analysisLatex: '几何解析', optionsJson: ['选项甲', '选项乙'],
  }));
  const download = vi.spyOn(apiModule, 'triggerBlobDownload').mockImplementation(() => {});
  const print = vi.spyOn(window, 'print').mockImplementation(() => {});
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
    switch (path) {
      case '/api/me': return Response.json({ id: 'teacher', role: 'teacher', prefs: {} });
      case '/api/classes': return Response.json([{ id: 'class-1', name: '九年级一班' }]);
      case '/api/batches/batch-1': return Response.json(batch);
      case '/api/batches/batch-1/stats': return Response.json(stats);
      case '/api/papers/original': return Response.json({ subject: '数学', questions });
      case '/api/papers/assemble': {
        const data = JSON.parse(String(init?.body));
        return Response.json({
          paper: { id: 'new-paper', title: data.title },
          questions: data.items.map(({ questionId }: { questionId: string }) =>
            questions.find((q) => q.questionId === questionId)),
        });
      }
      case '/api/exports/worksheet': return new Response('练习卷');
      default: return Response.json([]);
    }
  });
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <AppProviders client={client}>
      <MemoryRouter initialEntries={['/batches/batch-1']}>
        <Routes><Route path="/batches/:batchId" element={<BatchDetailPage />} /></Routes>
      </MemoryRouter>
    </AppProviders>,
  );
  const writes = () => fetchMock.mock.calls
    .filter(([, init]) => init?.method && init.method !== 'GET')
    .map(([path, init]) => ({ path, method: init?.method, body: JSON.parse(String(init?.body)) }));
  return { fetchMock, writes, print, download };
}

async function openConfirmation() {
  fireEvent.click(await screen.findByRole('button', { name: '本次高频错题生成二练' }));
  return within(await screen.findByRole('dialog', { name: '确认二练题单' }));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('从本批次讲评生成二次练习', () => {
  it('诊断按失分率预选前五，排除全对题，允许修改预选数量和单独勾选', async () => {
    const { writes } = renderBatch();
    const boxes = await screen.findAllByRole('checkbox', { name: /二练选入/ });
    expect(boxes.map((box) => box.getAttribute('aria-label'))).toEqual(
      [6, 3, 5, 7, 1, 4].map((n) => `二练选入第 ${n} 题`),
    );
    boxes.slice(0, 5).forEach((box) => expect(box).toBeChecked());
    expect(boxes[5]).not.toBeChecked();
    fireEvent.keyDown(screen.getByLabelText('二练预选数量'), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: '前 2 题' }));
    expect(boxes[2]).not.toBeChecked();
    fireEvent.click(boxes[5]);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '去确认二练（已选 3 题）' }));
    const modal = within(screen.getByRole('dialog'));
    expect(modal.getAllByRole('listitem')).toHaveLength(3);
    fireEvent.click(modal.getByText('恢复失分率前 2 题'));
    expect(modal.getAllByRole('listitem')).toHaveLength(2);
    expect(modal.queryByText('原题题干4')).toBeNull();
    expect(writes()).toEqual([]);
  });

  it('从行内打开讲评，随讲随收和返回确认层均保留课堂匿名、隐藏答案与当前题号', async () => {
    const { writes } = renderBatch();
    fireEvent.click(await screen.findByRole('button', { name: /讲评第 4 题/ }));
    const drawer = within(await screen.findByRole('dialog'));
    const click = (name: string) => fireEvent.click(drawer.getByRole('button', { name }));
    click('课堂匿名模式');
    click('加入二练');
    click('已加入二练（共 6 题）');
    click('加入二练');
    click('确认二练题单（6）');
    const modal = within(await screen.findByRole('dialog', { name: '确认二练题单' }));
    expect(modal.getAllByRole('listitem')).toHaveLength(6);
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    fireEvent.click(modal.getByRole('button', { name: '关闭' }));
    expect(drawer.getByRole('heading', { name: '第 4 题' })).toBeInTheDocument();
    expect(drawer.getByRole('button', { name: '课堂匿名模式' })).toHaveAttribute('aria-pressed', 'true');
    expect(drawer.getByRole('button', { name: '显示答案' })).toHaveAttribute('aria-pressed', 'false');
    expect(drawer.queryByText('小林')).toBeNull();
    expect(drawer.queryByText('标准答案4')).toBeNull();
    expect(writes()).toEqual([]);
  });

  it('映射正式卷题目，按调整后的顺序组卷，生成后可打印、导出、校对和进入布置表单', async () => {
    const { fetchMock, writes, print, download } = renderBatch({ linked: true });
    const modal = await openConfirmation();
    expect(await modal.findByText(`${batchTitle} · 九年级一班`)).toBeVisible();
    expect(modal.queryByText(/批次编号|batch-1|class-1/)).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith('/api/papers/original', expect.anything());
    expect(modal.getByLabelText('练习卷名称')).toHaveValue(`${batchTitle} · 二次巩固练习`);
    fireEvent.change(modal.getByLabelText('练习卷名称'), { target: { value: '相似三角形二练' } });
    fireEvent.click(modal.getByRole('button', { name: '下移第 6 题' }));
    fireEvent.click(modal.getByRole('button', { name: '删除第 7 题' }));
    expect(writes()).toEqual([]);
    fireEvent.click(modal.getByRole('button', { name: '生成巩固练习卷' }));
    expect(await modal.findByRole('link', { name: '直接布置为班级作业' })).toHaveAttribute(
      'href', '/batches?paperId=new-paper&create=assignment&classId=class-1',
    );
    expect(modal.getByRole('link', { name: '去校对与微调' })).toHaveAttribute('href', '/papers/new-paper');
    expect(writes()).toEqual([{
      path: '/api/papers/assemble', method: 'POST',
      body: {
        subject: '数学', title: '相似三角形二练',
        items: [3, 6, 5, 1].map((no, index) => ({ questionId: `pool-${no}`, no: String(index + 1), maxScore: 5 })),
      },
    }]);
    fireEvent.click(modal.getByRole('button', { name: '打印无答案练习卷' }));
    expect(print).toHaveBeenCalledOnce();
    const sheet = document.querySelector('.print-only-worksheet')!;
    expect(sheet).toHaveTextContent('选项甲');
    expect(sheet).not.toHaveTextContent('标准答案');
    fireEvent.click(modal.getByRole('button', { name: '导出无答案练习卷' }));
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalledWith('/api/papers/new-paper/export?format=md_zip&showAnswers=false',
      expect.objectContaining({ method: 'GET' }));
    fireEvent.click(modal.getByLabelText('附卷末答案与解析'));
    expect(sheet.querySelector('[data-slot="worksheet-answers-section"]')).toHaveTextContent('几何解析');
    expect(sheet.querySelector('[data-slot="worksheet-questions-section"]')).not.toHaveTextContent('标准答案');
    expect(writes()).toHaveLength(1);
  });

  it('班级名无法解析时副标题仅显示批次标题', async () => {
    vi.spyOn(apiModule.api, 'listClasses').mockResolvedValue([]);
    renderBatch({ linked: true });
    const modal = await openConfirmation();
    expect(modal.getByText(batchTitle)).toBeVisible();
    expect(modal.queryByText(/批次编号|batch-1|class-1/)).toBeNull();
  });

  it('首个样本缺少记录时选用同题后续的首个有效样本', async () => {
    const { writes, download } = renderBatch({ noSample: 6, extraSamples: true });
    const modal = await openConfirmation();
    expect(modal.queryByText(/缺少可用批改记录/)).toBeNull();
    fireEvent.click(modal.getByRole('button', { name: '导出无答案练习卷' }));
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    expect(writes()[0].body.questionResultIds).toEqual(['result-6b', 'result-3', 'result-5', 'result-7', 'result-1']);
  });

  it.each([
    [true, 400, '题号「2」重复', '题号「2」重复'],
    [false, 409, '配图资源缺失，请重新上传', '配图资源缺失，请重新上传'],
    [false, 500, '内部错误', '导出失败，请检查网络后重试。'],
    [false, 404, '', '导出失败，请检查网络后重试。'],
  ] as const)('组卷或导出只透传明确的中文业务提示（关联卷 %s，状态 %i）', async (linked, status, error, message) => {
    const { fetchMock } = renderBatch({ linked });
    const modal = await openConfirmation();
    const submit = await modal.findByRole('button', { name: linked ? '生成巩固练习卷' : '导出无答案练习卷' });
    await waitFor(() => expect(submit).toBeEnabled());
    fetchMock.mockResolvedValueOnce(Response.json({ error }, { status }));
    fireEvent.click(submit);
    expect(await modal.findByRole('alert')).toHaveTextContent(message);
    expect(submit).toBeEnabled();
  });

  it('自由直批跳过无效记录，按题单顺序导出，默认无答案且不附学生错解', async () => {
    const { writes, download } = renderBatch({ noSample: 3 });
    const modal = await openConfirmation();
    expect(modal.getByText(/缺少可用批改记录/)).toBeInTheDocument();
    fireEvent.click(modal.getByRole('button', { name: '删除第 5 题' }));
    fireEvent.click(modal.getByRole('button', { name: '上移第 1 题' }));
    expect(writes()).toEqual([]);
    fireEvent.click(modal.getByRole('button', { name: '导出无答案练习卷' }));
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    expect(writes()).toEqual([{
      path: '/api/exports/worksheet', method: 'POST',
      body: {
        title: `${batchTitle} · 二次巩固练习`, format: 'md_zip', includeAnswers: false,
        includeStudentWrong: false, questionResultIds: ['result-6', 'result-1', 'result-7'],
      },
    }]);
    fireEvent.keyDown(modal.getByLabelText('导出格式'), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'LaTeX 压缩包' }));
    fireEvent.click(modal.getByLabelText('附卷末答案与解析'));
    fireEvent.click(modal.getByRole('button', { name: '导出含答案练习卷' }));
    await waitFor(() => expect(download).toHaveBeenCalledTimes(2));
    expect(writes()[1].body).toMatchObject({ format: 'tex_zip', includeAnswers: true, includeStudentWrong: false });
    expect(document.querySelector('.print-only-worksheet')).not.toHaveTextContent('学生错解');
    fireEvent.click(modal.getByRole('button', { name: '关闭' }));
    expect(document.body).not.toHaveClass('hb-printing-worksheet');
  });

  it('缺题库关联时标记原题并整单回退导出，删掉缺失项后可组卷，清空后禁止提交', async () => {
    const { writes, download } = renderBatch({ linked: true, missing: 3 });
    const modal = await openConfirmation();
    expect((await modal.findByText(/原卷中未找到/)).closest('li')).toHaveTextContent('第 3 题');
    fireEvent.click(modal.getByRole('button', { name: '导出无答案练习卷' }));
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    expect(writes()[0].body.questionResultIds).toEqual([6, 3, 5, 7, 1].map((n) => `result-${n}`));
    fireEvent.click(modal.getByRole('button', { name: '删除第 3 题' }));
    expect(modal.getByRole('button', { name: '生成巩固练习卷' })).toBeEnabled();
    modal.getAllByRole('button', { name: /^删除第/ }).forEach((button) => fireEvent.click(button));
    expect(modal.getByRole('button', { name: '生成巩固练习卷' })).toBeDisabled();
    expect(writes().map((w) => w.path)).toEqual(['/api/exports/worksheet']);
  });

  // @regression HB-REG-CARBON-WAVE3-20270101
  it('二练样本严格过滤未核清记录并优先选取已核清失分样本，全部未核清时提示先复核', async () => {
    const { writes, download } = renderBatch({ mixedSamples: true });
    const modal = await openConfirmation();
    expect(modal.getByText(/样本尚未核清，请先完成复核/)).toBeInTheDocument();
    fireEvent.click(modal.getByRole('button', { name: '导出无答案练习卷' }));
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    expect(writes()[0].body.questionResultIds).toEqual(['result-6-wrong', 'result-5-ok', 'result-7', 'result-1']);
    expect(writes()[0].body.questionResultIds).not.toContain('result-6-review');
    expect(writes()[0].body.questionResultIds).not.toContain('result-6-ok');
    expect(writes()[0].body.questionResultIds).not.toContain('result-3-review');
  });

  // @regression HB-REG-CARBON-WAVE3-20270101
  it('优先尊重后端 sample.settled=false 标记，跳过异常卷样本并命中下一个 settled=true 样本', async () => {
    const { writes, download } = renderBatch({ settledFlagSamples: true });
    const modal = await openConfirmation();
    expect(modal.getByText(/样本尚未核清，请先完成复核/)).toBeInTheDocument();
    fireEvent.click(modal.getByRole('button', { name: '导出无答案练习卷' }));
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    expect(writes()[0].body.questionResultIds).toEqual(['result-6-settled', 'result-5', 'result-7', 'result-1']);
    expect(writes()[0].body.questionResultIds).not.toContain('result-6-anomaly');
    expect(writes()[0].body.questionResultIds).not.toContain('result-3-anomaly');
  });
});
