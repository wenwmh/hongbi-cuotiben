import { QueryClient } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { vi } from 'vitest';
import { PageViewer } from '@/components/PageViewer';
import { AppProviders } from '@/app/providers';
import { SubmissionGradePage } from '../../SubmissionGradePage';

const api = vi.hoisted(() => ({
  me: vi.fn(), getBatch: vi.fn(), getSubmission: vi.fn(), listPromptTemplates: vi.fn(),
  resolveRecheck: vi.fn(), patchResult: vi.fn(), getLastUndoToken: vi.fn(), undoResult: vi.fn(),
}));
export { api };

vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof import('@/lib/api')>();
  return { ...actual, api: { ...actual.api, ...api } };
});

export const steps = [
  { stepId: 'a', step: '列出等式', score: 2, maxScore: 2, note: '' },
  { stepId: 'b', step: '消去分母', score: 1, maxScore: 2, note: '' },
  { stepId: 'c', step: '代回检验', score: 0, maxScore: 2, note: '' },
];
export const first = {
  id: 'r1', submissionId: 'sample', questionNo: '18', orderIndex: 0, page: 3, pages: [3],
  status: 'needs_review', score: 3, maxScore: 6, verdict: 'partial', stepScores: steps,
  studentAnswerLatex: 'x=5', comment: '请核对等式', updatedAt: '2026-12-25T00:00:00Z',
  wrongExcerptLatex: '求下列分式方程的解。',
};
export const recheck = {
  status: 'pending', verdict: 'partial', score: 4, maxScore: 6, issues: ['请核对约分'], comment: '',
  stepScores: [steps[2], { ...steps[1], score: 2 }, steps[0]],
};
const second = {
  ...first, id: 'r2', questionNo: '19', orderIndex: 1, page: 4, pages: [4], stepScores: [],
};

export function openGrade(row: object, search = '') {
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

export function resetRecheckMocks() {
  vi.resetAllMocks();
  api.me.mockResolvedValue({ id: 'teacher', role: 'teacher', prefs: {} });
  api.listPromptTemplates.mockResolvedValue([]);
}

export function renderPendingViewer() {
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
  return { container, rerender, viewer };
}
