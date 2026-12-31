import { QueryClient } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { expect, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { BatchDetailPage } from '../../BatchDetailPage';
import { SubmissionGradePage } from '../../SubmissionGradePage';

const api = vi.hoisted(() => ({
  me: vi.fn(), getBatch: vi.fn(), getSubmission: vi.fn(), patchResult: vi.fn(), resolveRecheck: vi.fn(),
  getLastUndoToken: vi.fn(), undoResult: vi.fn(), listMistakes: vi.fn(),
  listPromptTemplates: vi.fn(), getBatchStats: vi.fn(), listPapers: vi.fn(),
}));
export { api };

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return { ...actual, api: { ...actual.api, ...api } };
});

export function makeSubmission(id: string, firstPage: number, count = 3) {
  const results = Array.from({ length: count }, (_, i) => ({
    id: id + i, submissionId: id, questionNo: String(i + 1), orderIndex: i,
    page: firstPage + i, pages: [firstPage + i], anchorY: 280,
    score: 1, maxScore: 5, status: 'needs_review', verdict: 'review',
    comment: '请核对移项', studentSteps: [], teacherOverridden: false,
    updatedAt: '2026-01-01T00:00:00Z', paperQuestion: null,
  }));
  return {
    id, label: '样卷 ' + id, batchId: 'demo', status: 'done', pageCount: firstPage + count,
    sourceFiles: [], totalScore: count, maxScore: count * 5, needsReviewCount: count, results,
  };
}

export type Detail = ReturnType<typeof makeSubmission>;
export function open(subs: Detail[], search = '?filter=review', classId?: string) {
  api.getBatch.mockImplementation(async () => ({
    id: 'demo', title: '演示任务', classId, ownerId: 'demo', referenceText: '', referenceFiles: [], instructions: '',
    submissions: subs.map(({ results: _, ...summary }) => summary),
  }));
  api.getSubmission.mockImplementation(async (id: string) => structuredClone(subs.find((s) => s.id === id)));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter initialEntries={['/batches/demo/submissions/a' + search]}>
      <AppProviders client={client}>
        <Routes>
          <Route path="/batches/:batchId" element={<BatchDetailPage />} />
          <Route path="/batches/:batchId/submissions/:submissionId" element={<SubmissionGradePage />} />
        </Routes>
      </AppProviders>
    </MemoryRouter>,
  );
  return client;
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

export function expectTarget(id: string, page: number) {
  expect(document.querySelector('article[aria-current=true]')).toHaveAttribute('data-result-id', id);
  expect(screen.getByAltText(`原卷第 ${page} 页`)).toHaveAttribute('src',
    `/api/submissions/${id[0]}/pages/${page}?resolution=full`);
}

export function resetGradeMocks() {
  vi.resetAllMocks();
  api.me.mockResolvedValue({ id: 'demo', role: 'teacher', prefs: { locale: 'zh-CN' } });
  api.listPromptTemplates.mockResolvedValue([]);
  api.getBatchStats.mockResolvedValue([]);
  api.listPapers.mockResolvedValue([]);
  api.getLastUndoToken.mockImplementation((id: string) => 'undo-' + id);
  api.undoResult.mockImplementation(async (id: string) => makeSubmission('a', 2).results[Number(id.slice(1))]);
}

export function openSameQuestionReview() {
  const submissions = [makeSubmission('a', 2), makeSubmission('b', 4)];
  api.getBatchStats.mockResolvedValue([{
    questionNo: '1',
    paperQuestionId: null,
    count: submissions.length,
    averageScore: 1,
    maxScore: 5,
    errorRate: 1,
    samples: submissions.map(({ label, results }, index) => {
      const { id, submissionId, score, maxScore, verdict, status, comment, page } = results[0];
      return {
        resultId: id, submissionId, label, score, maxScore, verdict, status,
        studentAnswerLatex: `x=${index + 1}`, comment, page,
      };
    }),
  }]);
  open(submissions, '?filter=review');
}
