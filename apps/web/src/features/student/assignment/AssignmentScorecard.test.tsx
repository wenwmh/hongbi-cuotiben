import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { StudentAssignmentDetailPage } from '../StudentAssignmentDetailPage';

afterEach(() => vi.unstubAllGlobals());

// @invariant HB-INV-AUTHZ
it('无分值作业只展示答对题数与判定，关闭答案时屏蔽评语、小问和采分步骤中的解法', async () => {
  const result = {
    id: 'r1', questionNo: '1', verdict: 'partial', score: 0, maxScore: 0,
    stemLatex: '求面积', optionsJson: [], studentAnswerLatex: '',
    comment: '未公开的评语', answerLatex: '未公开的答案', analysisLatex: '', rubric: [],
    stepScores: [{ step: '未公开的步骤', score: 0, maxScore: 0 }],
    parts: [{
      id: 'p1', partNo: '（1）', maxScore: 0, stemLatex: '先求边长',
      answerLatex: '未公开的小问答案', analysisLatex: '', structuredOptions: [],
    }],
    partResults: [{
      partId: 'p1', partNo: '（1）', verdict: 'wrong', score: 0, maxScore: 0,
      comment: '未公开的小问评语',
    }],
  };
  vi.stubGlobal('fetch', async (input: string) => {
    const { pathname } = new URL(input, 'http://localhost');
    if (pathname === '/api/me') return Response.json({ id: 's', role: 'student', prefs: {} });
    if (pathname === '/api/student/assignments/a1') {
      return Response.json({
        id: 'a1', title: '几何练习', state: 'returned', attachments: [], canSubmit: false,
        feedback: {
          totalScore: 0, maxScore: 0, showAnswers: false, pageCount: 0, teacherNote: '',
          results: [result, { ...result, id: 'r2', questionNo: '2', verdict: 'correct' }],
        },
      });
    }
    return Response.json([]);
  });
  const { container } = render(
    <AppProviders>
      <MemoryRouter initialEntries={['/student/assignments/a1']}>
        <Routes>
          <Route path="/student/assignments/:assignmentId" element={<StudentAssignmentDetailPage />} />
        </Routes>
      </MemoryRouter>
    </AppProviders>,
  );

  expect(await screen.findByText('答对题数')).toBeVisible();
  expect(container).toHaveTextContent('答对 1 题');
  expect(screen.getByText('部分正确')).toBeVisible();
  expect(container).toHaveTextContent('先求边长');
  expect(container).not.toHaveTextContent(/未公开的|满分|0\s*\/\s*0|0分/);
  expect(screen.getByRole('link', { name: /开始本次订正/ })).toHaveAttribute(
    'href', '/student/mistakes?assignmentId=a1&queue=r1',
  );
});
