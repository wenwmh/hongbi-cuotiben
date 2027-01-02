import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { AppProviders } from '@/app/providers';
import { api } from '@/lib/api';
import { History } from './History';

afterEach(() => vi.restoreAllMocks());

function mockHistoryPaper(paper: Record<string, unknown>) {
  vi.spyOn(api, 'listClasses').mockResolvedValue([{ id: 'c1', ownerId: 't1', name: '一班', code: '123456', createdAt: '2026-12-01T00:00:00Z' }]);
  vi.spyOn(api, 'listClassStudents').mockResolvedValue([{
    id: 's1', username: '001', displayName: '小林', role: 'student', disabled: false,
    prefs: { locale: 'zh-CN', embeddingMode: 'local', defaultHighRes: false, defaultSolveBeforeGrade: false, defaultRecheckMode: 'smart' },
    createdAt: '2026-12-01T00:00:00Z',
  }]);
  vi.spyOn(api, 'listBatchSummaries').mockResolvedValue([{ id: 'b1', paperId: 'p1', classId: 'c1', title: '周测', createdAt: '2026-12-01T00:00:00Z' }] as never);
  vi.spyOn(api, 'getClassStudentMistakes').mockResolvedValue({
    items: [{
      questionResultId: 'qr1', batchId: 'b1', batchTitle: '周测', submissionId: 'sub1',
      questionId: 'pool-1', paperQuestionId: 'pq-1', questionNo: '1', score: 0, maxScore: 5,
      verdict: 'wrong', stemLatex: '解方程 $x+1=2$', studentWrongLatex: 'x=3',
      assessmentDate: '2026-12-01', assessmentSource: 'exam',
    }],
  } as never);
  vi.spyOn(api, 'getPaper').mockResolvedValue(paper as never);
  render(
    <AppProviders client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter><History /></MemoryRouter>
    </AppProviders>,
  );
}

describe('个人历史二刷卷防泄漏答案过滤', () => {
  // @regression HB-REG-CARBON-WAVE3-20270101
  it.each([
    ['草稿卷', 'draft', { poolStatus: 'verified', answerSource: 'teacher', answerLatex: '草稿泄漏答案' }],
    ['ai_generated 未审答案', 'library', { poolStatus: 'candidate', answerSource: 'ai_generated', answerLatex: 'AI未审答案' }],
    ['candidate 非教师核定答案', 'library', { poolStatus: 'candidate', answerSource: 'none', answerLatex: '待审泄漏答案' }],
    ['解析含冲突待核', 'library', { poolStatus: 'verified', answerSource: 'teacher', analysisLatex: '[冲突待核]', answerLatex: '冲突泄漏答案' }],
    ['子问含未经数值沙箱验证', 'library', { poolStatus: 'verified', answerSource: 'official', parts: [{ id: 'p1', partNo: '(1)', kind: 'written', maxScore: 5, stemLatex: '求解', answerLatex: 'x=1', analysisLatex: '[未经数值沙箱验证]' }], answerLatex: '未验算泄漏答案' }],
  ] as const)('跳过注入%s的参考答案到打印卷', async (_, sourceKind, qOverride) => {
    mockHistoryPaper({
      id: 'p1', sourceKind,
      questions: [{ id: 'pq-1', questionId: 'pool-1', knowledgePoints: ['方程'], ...qOverride }],
    });
    const cb = await screen.findByRole('checkbox', { name: '选入二刷卷第 1 题' });
    fireEvent.click(cb);
    fireEvent.click(screen.getByRole('button', { name: /A4 二刷卷预览/ }));
    fireEvent.click(screen.getByLabelText(/附参考答案与解析页/));
    const sheet = document.querySelector('.print-only-worksheet')!;
    expect(sheet).not.toHaveTextContent(qOverride.answerLatex);
  });

  // @regression HB-REG-CARBON-WAVE3-20270101
  it('正常已核定正式卷题目仍向二刷打印卷注入参考答案', async () => {
    mockHistoryPaper({
      id: 'p1', sourceKind: 'library',
      questions: [{
        id: 'pq-1', questionId: 'pool-1', poolStatus: 'verified',
        answerSource: 'official', answerLatex: 'x=1', analysisLatex: '移项即可', knowledgePoints: ['方程'],
      }],
    });
    const cb = await screen.findByRole('checkbox', { name: '选入二刷卷第 1 题' });
    fireEvent.click(cb);
    fireEvent.click(screen.getByRole('button', { name: /A4 二刷卷预览/ }));
    fireEvent.click(screen.getByLabelText(/附参考答案与解析页/));
    expect(document.querySelector('.print-only-worksheet')).toHaveTextContent('x=1');
  });
});
