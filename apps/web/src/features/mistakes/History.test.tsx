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

// @regression HB-REG-REAL-E2E-20261229
it('支持班级与学生深链、作业+出门考组合筛选及无日期错题跳过提示', async () => {
  const year = new Date().getFullYear();
  vi.stubGlobal('fetch', async (input: string) => {
    if (input === '/api/classes') return Response.json([{ id: 'c1', name: '一班' }, { id: 'c2', name: '二班' }]);
    if (input === '/api/classes/c2/students') {
      return Response.json([{ id: 's1', username: '甲' }, { id: 's2', username: '林悦' }]);
    }
    if (input === '/api/classes/c2/students/s2/mistakes') {
      return Response.json({
        items: [
          {
            questionId: 'q1', questionResultId: 'r1', questionNo: '1', batchId: 'b1', batchTitle: '周二作业',
            assessmentSource: 'homework', assessmentDate: `${year}-02-01`, stemLatex: '平时作业题',
            submissionId: 'sub1', verdict: 'wrong', score: 0, maxScore: 5,
          },
          {
            questionId: 'q2', questionResultId: 'r2', questionNo: '2', batchId: 'b2', batchTitle: '周五出门测',
            assessmentSource: null, assessmentDate: `${year}-03-01`, stemLatex: '出门测错题',
            submissionId: 'sub2', verdict: 'wrong', score: 0, maxScore: 5,
          },
          {
            questionId: 'q3', questionResultId: 'r3', questionNo: '3', batchId: 'b3', batchTitle: '期中大考',
            assessmentSource: 'exam', assessmentDate: `${year}-03-15`, stemLatex: '期中大考题',
            submissionId: 'sub3', verdict: 'wrong', score: 0, maxScore: 5,
          },
          {
            questionId: 'q4', questionResultId: 'r4', questionNo: '4', batchId: 'b4', batchTitle: '历史随堂测',
            assessmentSource: null, assessmentDate: null, stemLatex: '待补日期题',
            submissionId: 'sub4', verdict: 'wrong', score: 0, maxScore: 5,
          },
        ],
      });
    }
    return Response.json([]);
  });
  render(
    <AppProviders>
      <MemoryRouter initialEntries={['/mistakes?view=history&classId=c2&studentId=s2']}>
        <History />
      </MemoryRouter>
    </AppProviders>,
  );
  expect(await screen.findByRole('heading', { name: /林悦.*4 题/ })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '作业+出门考' }));
  expect(screen.getByText('平时作业题')).toBeVisible();
  expect(screen.getByText('出门测错题')).toBeVisible();
  expect(screen.getByText('待补日期题')).toBeVisible();
  expect(screen.queryByText('期中大考题')).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: '第一季度' }));
  expect(screen.getByText('平时作业题')).toBeVisible();
  expect(screen.getByText('出门测错题')).toBeVisible();
  expect(screen.queryByText('待补日期题')).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent(
    '另有 1 道未填测评日期的历史错题未计入当前校历窗口，切回「全部时间」可一并查看或导出',
  );

  fireEvent.click(screen.getByRole('button', { name: '切回「全部时间」' }));
  expect(screen.getByText('待补日期题')).toBeVisible();
  expect(screen.queryByRole('status')).toBeNull();
});

// @regression HB-REG-CARBON-WAVE3-20270101
it('教师端历史错题本支持一键纳入当前校历窗口下的无日期错题并可切回仅看已标日期', async () => {
  const year = new Date().getFullYear();
  vi.stubGlobal('fetch', async (input: string) => {
    if (input === '/api/classes') return Response.json([{ id: 'c1', name: '一班' }]);
    if (input === '/api/classes/c1/students') return Response.json([{ id: 's1', username: '林悦' }]);
    if (input === '/api/classes/c1/students/s1/mistakes') {
      return Response.json({
        items: [
          {
            questionId: 'q1', questionResultId: 'r1', questionNo: '1', batchId: 'b1', batchTitle: '平时小测',
            assessmentSource: 'exit_ticket', assessmentDate: `${year}-02-10`, stemLatex: '已标日期出门考',
            submissionId: 'sub1', verdict: 'wrong', score: 0, maxScore: 5,
          },
          {
            questionId: 'q2', questionResultId: 'r2', questionNo: '2', batchId: 'b2', batchTitle: '常规作业',
            assessmentSource: 'exit_ticket', assessmentDate: null, stemLatex: '无日期出门考',
            submissionId: 'sub2', verdict: 'wrong', score: 0, maxScore: 5,
          },
        ],
      });
    }
    return Response.json([]);
  });
  render(<AppProviders><MemoryRouter><History /></MemoryRouter></AppProviders>);
  expect(await screen.findByText('无日期出门考')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '出门考' }));
  fireEvent.click(screen.getByRole('button', { name: '第一季度' }));
  expect(screen.getByText('已标日期出门考')).toBeVisible();
  expect(screen.queryByText('无日期出门考')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '一并纳入这 1 道无日期错题' }));
  expect(screen.getByText('无日期出门考')).toBeVisible();
  expect(screen.getByRole('status')).toHaveTextContent('已一并纳入 1 道未填测评日期的历史错题');
  fireEvent.click(screen.getByRole('button', { name: '仅看已标日期' }));
  expect(screen.queryByText('无日期出门考')).toBeNull();
});
