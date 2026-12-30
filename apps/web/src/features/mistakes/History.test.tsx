import { Blob as NodeBlob } from 'node:buffer';
import * as downloads from '@/lib/api';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { History } from './History';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// @regression HB-REG-REAL-E2E-20261229
it('考试错题预览和打印仅含选题，答案页可选，收起后清理打印门户', async () => {
  vi.stubGlobal('fetch', async (input: string) => {
    if (input === '/api/batches/summary') return Response.json([{ id: 'b', paperId: 'p' }]);
    if (input === '/api/papers/p') return Response.json({
      id: 'p', questions: [{ id: 'pq', questionId: 'q0', answerLatex: '题库答案', knowledgePoints: [] }],
    });
    if (input === '/api/classes') return Response.json([{ id: 'c', name: '一班' }]);
    if (input.endsWith('/students')) return Response.json([{ id: 's', username: '示例' }]);
    if (input.endsWith('/mistakes')) return Response.json({
      items: ['exam', 'homework'].map((assessmentSource, i) => ({
        questionId: 'q' + i, questionResultId: 'r' + i, questionNo: String(i + 1), batchId: 'b', batchTitle: '测评',
        figureKind: 'illustration', figureImageUrl: i ? null : '/api/questions/q0/figure',
        title: '练习', assessmentSource, stemLatex: i ? '未选题干' : '所选题干', submissionId: 's',
        analysisLatex: '具体解析', studentWrongLatex: '原始错解', verdict: 'wrong', score: 0, maxScore: 0,
      })),
    });
    return Response.json([]);
  });
  vi.stubGlobal('print', vi.fn());
  render(<AppProviders><MemoryRouter><History /></MemoryRouter></AppProviders>);
  await screen.findByText('所选题干');
  expect(document.querySelector('img[src="/api/questions/q0/figure"]')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '考试' }));
  fireEvent.click(screen.getByText('全选当前范围'));
  fireEvent.click(screen.getByRole('button', { name: /A4 二刷卷预览 · 1 题/ }));
  const portal = document.querySelector('.print-only-worksheet')!;
  expect(portal).toHaveTextContent('所选题干');
  expect(portal).not.toHaveTextContent(/具体解析|未选题干|原始错解/);
  fireEvent.click(screen.getByLabelText('附参考答案与解析页'));
  expect(portal.querySelector('.worksheet-answer-section')).toHaveTextContent('具体解析');
  expect(await screen.findAllByText(/题库答案/)).toHaveLength(2);
  expect(portal.querySelector('[data-slot="worksheet-questions-section"]')).not.toHaveTextContent('具体解析');
  fireEvent.click(screen.getByText('打印 / 另存为 A4 PDF'));
  expect(window.print).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByText('返回选题'));
  // @layout-safety 残留打印模式会隐藏整个应用，导致退出预览后普通打印空白。
  expect(document.body).not.toHaveClass('hb-printing-worksheet');
  expect(document.querySelector('.print-only-worksheet')).toBeNull();
});

// @invariant HB-INV-AUTHZ
it('全班导出独立于个人勾选，单人 Word 按勾选导出', async () => {
  vi.stubGlobal('Blob', NodeBlob);
  const save = vi.spyOn(downloads, 'triggerBlobDownload').mockImplementation(() => {});
  vi.stubGlobal('fetch', async (input: string) => {
    if (input === '/api/classes') return Response.json([{ id: 'c', name: '一班' }]);
    if (input.endsWith('/students')) return Response.json([{ id: 's', username: '小明' }]);
    if (input.endsWith('/mistakes')) return Response.json({ items: [{
      questionResultId: 'r1', questionNo: '1', batchId: 'b', batchTitle: '出门考', stemLatex: '题干',
      assessmentSource: 'exit_ticket', maxScore: 5, score: 0, submissionId: 's1', verdict: 'wrong',
    }] });
    return Response.json([]);
  });
  render(<AppProviders><MemoryRouter><History /></MemoryRouter></AppProviders>);
  await screen.findByText('题干');
  fireEvent.click(screen.getByRole('button', { name: '出门考' }));
  expect(screen.getByRole('button', { name: /导出无答案 Word/ })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: /全班无答案二刷卷/ }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.any(Blob), '一班-全部时间-出门考-二刷卷.zip'));
  fireEvent.click(screen.getByText('全选当前范围'));
  fireEvent.click(screen.getByRole('button', { name: /导出无答案 Word/ }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.any(Blob), '小明 · 错题二刷练习卷.docx'));
});
