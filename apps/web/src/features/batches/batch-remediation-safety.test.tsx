import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AppProviders } from '@/app/providers';
import * as apiModule from '@/lib/api';
import { BatchDetailPage } from './BatchDetailPage';

function renderUnsafeBatch({
  paperSourceKind = 'library',
  linked = true,
  draftStandard = null as Record<string, unknown> | null,
  questionOverrides = {} as Record<string, Record<string, unknown>>,
} = {}) {
  const stats = [
    {
      questionNo: '1',
      paperQuestionId: linked ? 'slot-1' : null,
      count: 10, errorRate: 0.8, wrongCount: 8, averageScore: 1, maxScore: 5,
      stemLatex: '已知函数 $f(x)=x^2$', referenceAnswerLatex: '草稿答案不应泄漏',
      samples: [{
        resultId: 'res-1', submissionId: 'sub-1', label: '甲', verdict: 'wrong',
        score: 0, maxScore: 5, status: 'ok', settled: true, studentAnswerLatex: '错解', comment: '',
      }],
    },
  ];
  const batch = {
    id: 'batch-safe', title: '防泄漏二练测验', ownerId: 'teacher', createdAt: '2026-12-25T00:00:00Z',
    paperId: linked ? 'paper-1' : null, classId: 'class-1',
    referenceText: '', referenceFiles: [], draftStandard,
    submissions: [{ id: 'sub-1', label: '学生1', sourceFiles: [], status: 'done', totalScore: 1, maxScore: 5, needsReviewCount: 0 }],
  };
  const questions = [{
    id: 'slot-1', paperId: 'paper-1', no: '1', questionId: 'pool-1',
    poolStatus: 'verified', answerSource: 'teacher', maxScore: 5,
    stemLatex: '已知函数 $f(x)=x^2$', answerLatex: '标准答案秘密', analysisLatex: '核定解析秘密',
    optionsJson: [], parts: [], ...questionOverrides['slot-1'],
  }];
  const download = vi.spyOn(apiModule, 'triggerBlobDownload').mockImplementation(() => {});
  vi.spyOn(window, 'print').mockImplementation(() => {});
  const fetchMock = vi.fn(async (path: string, _init?: RequestInit) => {
    switch (path) {
      case '/api/me': return Response.json({ id: 'teacher', role: 'teacher', prefs: {} });
      case '/api/classes': return Response.json([{ id: 'class-1', name: '一班' }]);
      case '/api/batches/batch-safe': return Response.json(batch);
      case '/api/batches/batch-safe/stats': return Response.json(stats);
      case '/api/papers/paper-1': return Response.json({ subject: '数学', sourceKind: paperSourceKind, questions });
      case '/api/exports/worksheet': return new Response('ok');
      default: return Response.json([]);
    }
  });
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <AppProviders client={client}>
      <MemoryRouter initialEntries={['/batches/batch-safe']}>
        <Routes><Route path="/batches/:batchId" element={<BatchDetailPage />} /></Routes>
      </MemoryRouter>
    </AppProviders>,
  );
  const writes = () => fetchMock.mock.calls
    .filter(([, init]) => init?.method && init.method !== 'GET')
    .map(([path, init]) => ({ path, body: JSON.parse(String(init?.body)) }));
  return { writes, download };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('二练弹窗防泄漏与草稿/待审回退', () => {
  // @regression HB-REG-CARBON-WAVE3-20270101
  it.each([
    ['草稿卷', 'draft', {}, /未转正草稿/],
    ['待审 AI 答案', 'library', { poolStatus: 'candidate', answerSource: 'ai_generated' }, /尚未经教师核定/],
    ['顶层解析含冲突待核', 'library', { analysisLatex: '结论 [多窗口答案冲突待核]' }, /冲突或未经验证/],
    ['子问解析含未经数值沙箱验证', 'library', { parts: [{ id: 'p1', partNo: '(1)', kind: 'written', maxScore: 5, stemLatex: '求最值', answerLatex: '子问秘密', analysisLatex: '[未经数值沙箱验证]' }] }, /冲突或未经验证/],
    ['缺数理矢量图且未审', 'library', { poolStatus: 'incomplete', answerSource: 'none', figureKind: 'geometry', figureSvg: null }, /配图尚未完备/],
  ] as const)('关联卷含%s时禁止组卷并回退导出，且打印预览不泄漏答案解析', async (_, sourceKind, overrides, hint) => {
    const { writes, download } = renderUnsafeBatch({
      paperSourceKind: sourceKind,
      questionOverrides: { 'slot-1': overrides },
    });
    fireEvent.click(await screen.findByRole('button', { name: '本次高频错题生成二练' }));
    const modal = within(await screen.findByRole('dialog', { name: '确认二练题单' }));
    expect(await modal.findAllByText(hint)).not.toHaveLength(0);
    fireEvent.click(modal.getByLabelText('附卷末答案与解析'));
    const sheet = document.querySelector('.print-only-worksheet')!;
    expect(sheet).not.toHaveTextContent('标准答案秘密');
    expect(sheet).not.toHaveTextContent('核定解析秘密');
    expect(sheet).not.toHaveTextContent('子问秘密');
    expect(sheet).not.toHaveTextContent('冲突待核');
    expect(sheet).not.toHaveTextContent('未经数值沙箱验证');
    fireEvent.click(modal.getByRole('button', { name: '导出含答案练习卷' }));
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    expect(writes()[0].path).toBe('/api/exports/worksheet');
  });

  // @regression HB-REG-CARBON-WAVE3-20270101
  it('无正式卷自由直批存在 draftStandard 时浏览器打印预览不输出未经审定答案或解析', async () => {
    renderUnsafeBatch({
      linked: false,
      draftStandard: {
        questions: [{
          no: '1', kind: 'written', maxScore: 5, stemLatex: '已知函数 $f(x)=x^2$',
          answerLatex: '草稿标准答案ABC', analysisLatex: '草稿解析 [冲突待核]',
        }],
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: '本次高频错题生成二练' }));
    const modal = within(await screen.findByRole('dialog', { name: '确认二练题单' }));
    fireEvent.click(modal.getByLabelText('附卷末答案与解析'));
    const sheet = document.querySelector('.print-only-worksheet')!;
    expect(sheet).not.toHaveTextContent('草稿标准答案ABC');
    expect(sheet).not.toHaveTextContent('草稿答案不应泄漏');
    expect(sheet).not.toHaveTextContent('草稿解析');
    expect(sheet).not.toHaveTextContent('冲突待核');
  });
});
