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

async function pickMulti(triggerName: string, optionLabel: string) {
  fireEvent.click(screen.getByRole('button', { name: triggerName }));
  fireEvent.click(await screen.findByRole('checkbox', { name: optionLabel }));
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
}

async function pickSelect(label: string, optionName: string) {
  const trigger = screen.getByRole('combobox', { name: label });
  fireEvent.keyDown(trigger, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('option', { name: optionName }));
}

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
  await pickMulti('来源筛选', '阶段考试');
  fireEvent.click(screen.getByText('全选当前范围'));
  fireEvent.click(screen.getByRole('button', { name: /A4 二刷卷预览 \/ 打印（1 题）/ }));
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
it('全班导出在左名册栏独立于个人勾选，个人导出合并 Word 与排版包菜单', async () => {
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
  await pickMulti('来源筛选', '出门考');
  fireEvent.click(screen.getByRole('button', { name: /打包全班二刷卷 ZIP/ }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.any(Blob), '一班-全部时间-出门考-二刷卷.zip'));
  fireEvent.keyDown(screen.getByRole('button', { name: '导出文件' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: '导出无答案 Word (.docx)' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.any(Blob), '小明 · 错题二刷练习卷.docx'));
});

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
it('支持左名册深链、多选来源筛选、无日期错题跳过提示与待复核诊断空态', async () => {
  const today = new Date().toISOString().slice(0, 10);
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
            assessmentSource: 'homework', assessmentDate: today, stemLatex: '平时作业题',
            submissionId: 'sub1', verdict: 'wrong', score: 0, maxScore: 5,
          },
          {
            questionId: 'q2', questionResultId: 'r2', questionNo: '2', batchId: 'b2', batchTitle: '周五出门测',
            assessmentSource: null, assessmentDate: today, stemLatex: '出门测错题',
            submissionId: 'sub2', verdict: 'wrong', score: 0, maxScore: 5,
          },
          {
            questionId: 'q3', questionResultId: 'r3', questionNo: '3', batchId: 'b3', batchTitle: '期中大考',
            assessmentSource: 'exam', assessmentDate: today, stemLatex: '期中大考题',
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
  expect(await screen.findByRole('heading', { name: '林悦' })).toBeVisible();
  expect(await screen.findByText(/共 4 道错题/)).toBeVisible();
  expect(screen.queryByText(/同题同版本/)).toBeNull();
  expect(screen.queryByText(/缺少来源时/)).toBeNull();

  await pickMulti('来源筛选', '平时作业');
  await pickMulti('来源筛选', '出门考');
  expect(screen.getByText('平时作业题')).toBeVisible();
  expect(screen.getByText('出门测错题')).toBeVisible();
  expect(screen.getByText('待补日期题')).toBeVisible();
  expect(screen.queryByText('期中大考题')).toBeNull();

  await pickSelect('时间范围', '近 30 天');
  expect(screen.getByText('平时作业题')).toBeVisible();
  expect(screen.queryByText('待补日期题')).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('另有 1 道未标日期错题未计入当前时间窗');

  fireEvent.click(screen.getByRole('button', { name: '含未标日期错题' }));
  expect(screen.getByText('待补日期题')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '仅看已标日期' }));
  expect(screen.queryByText('待补日期题')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '切回全部时间' }));
  expect(screen.getByText('待补日期题')).toBeVisible();
});

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
it('零错题态隐藏禁用导出按钮，若本班存在待复核批次则展示诊断与前往复核入口', async () => {
  vi.stubGlobal('fetch', async (input: string) => {
    if (input === '/api/classes') return Response.json([{ id: 'c1', name: '周五晚上初三思维班' }]);
    if (input === '/api/classes/c1/students') return Response.json([{ id: 's1', username: '林悦' }]);
    if (input === '/api/classes/c1/students/s1/mistakes') return Response.json({ items: [] });
    if (input === '/api/batches/summary') {
      return Response.json([{ id: 'b-rev', classId: 'c1', title: '试批卷', counts: { total: 20, running: 0, done: 0, failed: 0, needsReview: 10 } }]);
    }
    return Response.json([]);
  });
  render(<AppProviders><MemoryRouter initialEntries={['/mistakes?view=history&classId=c1']}><History /></MemoryRouter></AppProviders>);
  expect(await screen.findByText('本班有 10 份待复核测评尚未定案')).toBeVisible();
  expect(screen.getByRole('link', { name: /前往复核/ })).toHaveAttribute('href', '/batches/b-rev/review');
  expect(screen.queryByRole('button', { name: /A4 二刷卷预览/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /导出文件/ })).toBeNull();
});
