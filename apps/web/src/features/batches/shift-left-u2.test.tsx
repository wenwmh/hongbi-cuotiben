import { QueryClient } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BatchDetail, Submission } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { StudentEntityPicker } from './detail/StudentEntityPicker';
import { UnclaimedSubmissionsBanner } from './detail/UnclaimedSubmissionsBanner';
import { DraftStandardPanel } from './detail/DraftStandardPanel';
import { ConsensusGroupBar } from './ConsensusGroupBar';
import { StudentRoster } from '../classes/workspace/StudentRoster';
import type { LoadedBatch } from './detail/useBatchDetail';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderWithClient(ui: React.ReactElement, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return {
    client,
    ...render(
      <AppProviders client={client}>
        <MemoryRouter>{ui}</MemoryRouter>
      </AppProviders>,
    ),
  };
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
describe('Wave 2-U2 entity lifecycle, anchor confirm, and consensus resolve UX', () => {
  // @invariant HB-INV-SHIFTLEFT-CONTRACTS
  it('StudentEntityPicker handles empty roster and detectedStudentName inline creation', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ id: 'sub-1', studentId: 'stu-new' }));
    vi.stubGlobal('fetch', fetchMock);
    const sub: Pick<Submission, 'id' | 'batchId' | 'studentId' | 'label' | 'detectedStudentName'> = {
      id: 'sub-1',
      batchId: 'b-1',
      studentId: null,
      label: 'S01',
      detectedStudentName: '丁晨曦',
    };
    renderWithClient(<StudentEntityPicker sub={sub} students={[]} classId="c-1" compact />);
    fireEvent.click(screen.getByRole('button', { name: 'S01 · 认领学生' }));
    const createBtn = await screen.findByRole('button', { name: /\+ 新建本班学生「丁晨曦」并归属/ });
    fireEvent.click(createBtn);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/submissions/sub-1',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ createStudentName: '丁晨曦' }) }),
      );
    });
  });

  // @invariant HB-INV-SHIFTLEFT-CONTRACTS
  it('StudentEntityPicker supports inline creation from typed search query', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ id: 'sub-2', studentId: 'stu-2' }));
    vi.stubGlobal('fetch', fetchMock);
    renderWithClient(
      <StudentEntityPicker
        sub={{ id: 'sub-2', batchId: 'b-1', studentId: null, label: 'S02', detectedStudentName: null }}
        students={[]}
        classId="c-1"
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'S02 · 认领学生' }));
    fireEvent.change(await screen.findByLabelText('搜索本班学生'), { target: { value: '林小禾' } });
    fireEvent.click(await screen.findByRole('button', { name: /\+ 新建本班学生「林小禾」并绑定此卷/ }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/submissions/sub-2',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ createStudentName: '林小禾' }) }),
      );
    });
  });

  // @invariant HB-INV-SHIFTLEFT-CONTRACTS
  it('UnclaimedSubmissionsBanner auto-claims and creates missing roster students', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ matched: 1, created: 1, skipped: 0 }));
    vi.stubGlobal('fetch', fetchMock);
    renderWithClient(
      <UnclaimedSubmissionsBanner
        batchId="b-1"
        classId="c-1"
        submissions={[
          { id: 's1', batchId: 'b-1', studentId: null, label: 'S01', detectedStudentName: '丁晨曦' } as Submission,
          { id: 's2', batchId: 'b-1', studentId: null, label: '王小明', detectedStudentName: null } as Submission,
        ]}
      />,
    );
    expect(screen.getByText(/检测到/)).toHaveTextContent('检测到 2 份答卷带有学生姓名尚未归属');
    fireEvent.click(screen.getByRole('button', { name: '自动匹配并补建花名册归属' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/batches/b-1/auto-claim-students',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ createMissing: true }) }),
      );
    });
  });

  // @invariant HB-INV-SHIFTLEFT-CONTRACTS
  it('DraftStandardPanel highlights needs_confirmation blockers and confirms standard', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ id: 'b-1', wokenSubmissions: 5, regradedCount: 0 }));
    vi.stubGlobal('fetch', fetchMock);
    const batch = {
      id: 'b-1',
      title: '初三几何',
      classId: 'c-1',
      paper: null,
      solveBeforeGrade: true,
      referenceText: '',
      referenceFiles: [],
      submissions: [],
      draftStandard: {
        status: 'needs_confirmation',
        updatedAt: '2027-01-02T00:00:00Z',
        anchorBlockers: [{ questionNo: '12', reason: 'AI 求解未通过验算' }],
        questions: [{ no: '12', kind: 'written', maxScore: 8, stemLatex: '如图', answerLatex: '2', analysisLatex: '', answerSource: 'ai_generated', teacherConfirmed: false, rubric: [] }],
      },
    } as unknown as BatchDetail;
    const detail = { batch, summary: { total: 0, running: 0, done: 0, failed: 0, needsReview: 0 } } as unknown as LoadedBatch;
    renderWithClient(
      <DraftStandardPanel
        detail={detail}
        papers={{ solveAnchorLock: { locked: false, trigger: (fn: () => void) => fn() }, promoteDraftLock: { locked: false, trigger: (fn: () => void) => fn() }, solveAnchorMutation: { isPending: false, mutate: vi.fn() }, promoteDraftPaperMutation: { isPending: false, mutate: vi.fn() } } as never}
        draft={{ openDraftEditor: vi.fn() } as never}
      />,
    );
    expect(screen.getByText(/第 12 题：AI 求解未通过验算/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认标答并继续批改' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/batches/b-1/confirm-draft-standard',
        expect.objectContaining({ method: 'POST' }),
      );
    });
  });

  // @invariant HB-INV-SHIFTLEFT-CONTRACTS
  it('ConsensusGroupBar clusters same-answer pending entries and resolves in one click', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ resolved: 2, affectedSubmissions: 2, results: [{ id: 'r1' }, { id: 'r2' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const onResolved = vi.fn();
    renderWithClient(
      <ConsensusGroupBar
        batchId="b-1"
        questionNo="8"
        entries={[
          { submissionId: 's1', resultId: 'r1', label: '甲', score: 4, maxScore: 4, verdict: 'review', status: 'needs_review', studentAnswerLatex: 'm=1, n=0', page: 1 },
          { submissionId: 's2', resultId: 'r2', label: '乙', score: 4, maxScore: 4, verdict: 'review', status: 'needs_review', studentAnswerLatex: '$m=1,n=0$', page: 1 },
        ]}
        defaultScore={4}
        maxScore={4}
        disabled={false}
        onResolved={onResolved}
      />,
    );
    expect(screen.getByRole('button', { name: /同答.*共 2 人待裁定/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '批量裁决本组 2 人（4 分）' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/batches/b-1/resolve-consensus-group',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ resultIds: ['r1', 'r2'], score: 4, verdict: 'correct' }),
        }),
      );
      expect(onResolved).toHaveBeenCalledWith(['r1', 'r2'], 4, 'correct');
    });
  });

  // @invariant HB-INV-SHIFTLEFT-CONTRACTS
  it('StudentRoster exposes account upgrade and merge actions for internal roster students', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ mergedSubmissions: 2, mergedMistakes: 3 }));
    vi.stubGlobal('fetch', fetchMock);
    const internalStu = {
      id: 'u-roster',
      username: 'roster_11111111-1111-1111-1111-111111111111',
      displayName: '丁晨曦',
      role: 'student' as const,
      disabled: false,
      createdAt: '2027-01-01T00:00:00Z',
    };
    const formalStu = {
      id: 'u-formal',
      username: 'dingcx01',
      displayName: '丁晨曦',
      role: 'student' as const,
      disabled: false,
      createdAt: '2027-01-02T00:00:00Z',
    };
    renderWithClient(
      <StudentRoster
        showLogin
        directory={{
          activeClass: { id: 'c-1', name: '初三1班', code: '123456', ownerId: 't-1', createdAt: '2027-01-01T00:00:00Z' },
          students: [internalStu, formalStu],
          knownCounts: { 'c-1': 2 },
          studentsQuery: { isLoading: false, isError: false, isSuccess: true, isPlaceholderData: false, refetch: vi.fn() },
        } as never}
        profile={{ setProfileStudent: vi.fn(), setPrintMode: vi.fn() } as never}
        roster={{
          studentSearch: '',
          setStudentSearch: vi.fn(),
          setRemovingStudent: vi.fn(),
          setRemoveStudentError: vi.fn(),
          removeStudentTriggerRef: { current: null },
          filteredStudents: [internalStu, formalStu],
          rosterBulk: {
            selectedIds: new Set(), busy: () => false, select: vi.fn(), toggleAll: vi.fn(),
            jobs: [], failedJobs: [], hasRunningJobs: false, available: [internalStu, formalStu],
            selected: [], clearSelection: vi.fn(), prepare: vi.fn(), retryFailed: vi.fn(), clearJobs: vi.fn(),
          },
        } as never}
      />,
    );
    expect(screen.getByRole('button', { name: '开通账号 丁晨曦' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '合并档案 丁晨曦' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认合并档案' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/classes/c-1/students/u-roster/merge',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ targetStudentId: 'u-formal' }) }),
      );
    });
  });
});
