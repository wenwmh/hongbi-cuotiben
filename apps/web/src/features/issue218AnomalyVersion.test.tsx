import { describe, expect, it, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Submission } from '@hongbi/schema';
import { toast } from 'sonner';
import { ApiError } from '@/lib/api';
import * as internalGradingApi from '@/lib/internalGradingApi';
import { GradeNotices } from './batches/grader/GradeNotices';
import { BatchAnomaliesBanner } from './batches/detail/BatchAnomaliesBanner';
import { ReportBlockers } from './review/BatchReport';
import type { GradeWorkspaceModel } from './batches/SubmissionGradePage';

function makeSubmission(overrides: Partial<Submission> = {}): Submission {
  return {
    id: 'sub-218',
    batchId: 'batch-218',
    studentId: null,
    label: '王同学',
    sourceFiles: [{ key: 'uploads/p1.jpg', name: 'p1.jpg', mime: 'image/jpeg', bytes: 128 }],
    pageCount: 1,
    status: 'done',
    progressText: '',
    error: null,
    totalScore: 5,
    maxScore: 5,
    needsReviewCount: 1,
    exportKey: null,
    exportDetailedKey: null,
    answerSheetWarning: '检出越界题号 99（异常 A）',
    gradingAnomalies: [{ kind: 'unknown_question_no', questionNo: '99', detail: '越界题号 A' }],
    gradingAnomaliesVersion: 'ver-a',
    createdAt: '2027-01-02T00:00:00.000Z',
    updatedAt: '2027-01-02T00:00:00.000Z',
    ...overrides,
  };
}

function makeGradeModel(
  qc: QueryClient,
  submission: Submission,
  subRefetch = vi.fn().mockResolvedValue({}),
  batchRefetch = vi.fn().mockResolvedValue({}),
): GradeWorkspaceModel {
  return {
    isLiveGrading: false,
    isVerifiedClear: false,
    submission,
    route: {
      narrowPane: 'cards',
      setNarrowPane: vi.fn(),
      queryClient: qc,
    },
    dialogs: {
      setLinkPaperOpen: vi.fn(),
      setLinkPaperId: vi.fn(),
      setLinkPaperFormError: vi.fn(),
    },
    data: {
      batchQuery: { isPending: false, error: null, refetch: batchRefetch },
      batch: { id: submission.batchId, paperId: 'paper-1', duplicatePages: { groups: [] } },
      isCurrentSubmission: true,
      results: [],
      subQuery: { refetch: subRefetch },
    },
    selection: { safePage: 1 },
  } as unknown as GradeWorkspaceModel;
}

describe('Issue #218: version-bound anomaly dismissal & 409 refresh without auto-replay', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // @regression HB-REG-ISSUE-218-ANOMALY-VER
  it('GradeNotices: 409 refreshes submission/batch, prompts re-verification, never auto-replays, then confirms new version B', async () => {
    const subRefetch = vi.fn().mockResolvedValue({});
    const batchRefetch = vi.fn().mockResolvedValue({});
    const toastErr = vi.spyOn(toast, 'error').mockImplementation(() => '');
    const toastOk = vi.spyOn(toast, 'success').mockImplementation(() => '');
    const claimSpy = vi
      .spyOn(internalGradingApi, 'claimSubmission')
      .mockRejectedValueOnce(new ApiError(409, '该答卷的题号异常已更新或已被处理，请刷新后重新核对'))
      .mockResolvedValueOnce(makeSubmission({ gradingAnomalies: [], gradingAnomaliesVersion: null, needsReviewCount: 0 }));

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const subA = makeSubmission();
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <GradeNotices model={makeGradeModel(qc, subA, subRefetch, batchRefetch)} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /已核对原卷，确认忽略异常/ }));

    await waitFor(() => {
      expect(claimSpy).toHaveBeenCalledTimes(1);
      expect(claimSpy).toHaveBeenCalledWith('sub-218', {
        dismissAnomalies: true,
        expectedAnomaliesVersion: 'ver-a',
      });
      expect(subRefetch).toHaveBeenCalledTimes(1);
      expect(batchRefetch).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/请重新核对原卷后再确认/)).toBeInTheDocument();
      expect(toastErr).toHaveBeenCalled();
    });

    // Must NEVER auto-replay the stale confirmation!
    expect(claimSpy).toHaveBeenCalledTimes(1);

    // Simulate refreshed data carrying same-count Anomaly B with new version ver-b.
    const subB = makeSubmission({
      answerSheetWarning: '检出重复题号 1（异常 B）',
      gradingAnomalies: [{ kind: 'duplicate_question_no', questionNo: '1', detail: '重复题号 B' }],
      gradingAnomaliesVersion: 'ver-b',
    });
    rerender(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <GradeNotices model={makeGradeModel(qc, subB, subRefetch, batchRefetch)} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.getByText(/异常 B/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /已核对原卷，确认忽略异常/ }));

    await waitFor(() => {
      expect(claimSpy).toHaveBeenCalledTimes(2);
      expect(claimSpy).toHaveBeenNthCalledWith(2, 'sub-218', {
        dismissAnomalies: true,
        expectedAnomaliesVersion: 'ver-b',
      });
      expect(toastOk).toHaveBeenCalled();
    });
  });

  // @regression HB-REG-ISSUE-218-ANOMALY-VER
  it('GradeNotices: deduplicates rapid double-clicks and recovers after request failure', async () => {
    let rejectFirst!: (err: Error) => void;
    const claimSpy = vi
      .spyOn(internalGradingApi, 'claimSubmission')
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockResolvedValueOnce(makeSubmission({ gradingAnomalies: [], gradingAnomaliesVersion: null }));
    vi.spyOn(toast, 'error').mockImplementation(() => '');
    vi.spyOn(toast, 'success').mockImplementation(() => '');

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <GradeNotices model={makeGradeModel(qc, makeSubmission())} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const btn = screen.getByRole('button', { name: /已核对原卷，确认忽略异常/ });
    // Two synchronous clicks in the same tick -> only 1 in-flight request!
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(claimSpy).toHaveBeenCalledTimes(1);

    // Reject first request with network error -> button recovers cleanly for explicit retry.
    rejectFirst(new ApiError(500, '服务暂时不可用'));
    await waitFor(() => {
      expect(btn).not.toBeDisabled();
    });

    fireEvent.click(btn);
    await waitFor(() => {
      expect(claimSpy).toHaveBeenCalledTimes(2);
    });
  });

  // @regression HB-REG-ISSUE-218-ANOMALY-VER
  it('BatchAnomaliesBanner: 409 refreshes batch/submission queries, prompts re-verification without auto-replay, then confirms B', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const refetchSpy = vi.spyOn(qc, 'refetchQueries').mockResolvedValue(undefined);
    const toastErr = vi.spyOn(toast, 'error').mockImplementation(() => '');
    const toastOk = vi.spyOn(toast, 'success').mockImplementation(() => '');
    const claimSpy = vi
      .spyOn(internalGradingApi, 'claimSubmission')
      .mockRejectedValueOnce(new ApiError(409, '版本冲突'))
      .mockResolvedValueOnce(makeSubmission({ gradingAnomalies: [], gradingAnomaliesVersion: null }));

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <BatchAnomaliesBanner batchId="batch-218" submissions={[makeSubmission()]} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /已核对原卷，忽略异常/ }));

    await waitFor(() => {
      expect(claimSpy).toHaveBeenCalledTimes(1);
      expect(claimSpy).toHaveBeenCalledWith('sub-218', {
        dismissAnomalies: true,
        expectedAnomaliesVersion: 'ver-a',
      });
      expect(refetchSpy).toHaveBeenCalledWith({ queryKey: ['batch', 'batch-218'] });
      expect(refetchSpy).toHaveBeenCalledWith({ queryKey: ['submission', 'sub-218'] });
      expect(screen.getByText(/请重新核对原卷后再确认/)).toBeInTheDocument();
      expect(toastErr).toHaveBeenCalled();
    });
    expect(claimSpy).toHaveBeenCalledTimes(1);

    rerender(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <BatchAnomaliesBanner
            batchId="batch-218"
            submissions={[
              makeSubmission({
                answerSheetWarning: '检出重复题号 1（异常 B）',
                gradingAnomalies: [{ kind: 'duplicate_question_no', questionNo: '1', detail: '重复题号 B' }],
                gradingAnomaliesVersion: 'ver-b',
              }),
            ]}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /已核对原卷，忽略异常/ }));
    await waitFor(() => {
      expect(claimSpy).toHaveBeenCalledTimes(2);
      expect(claimSpy).toHaveBeenNthCalledWith(2, 'sub-218', {
        dismissAnomalies: true,
        expectedAnomaliesVersion: 'ver-b',
      });
      expect(toastOk).toHaveBeenCalled();
    });
  });

  // @regression HB-REG-ISSUE-218-ANOMALY-VER
  it('ReportBlockers: sends expectedAnomaliesVersion, refreshes on 409 without auto-replay, and confirms refreshed version', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const refetchSpy = vi.spyOn(qc, 'refetchQueries').mockResolvedValue(undefined);
    vi.spyOn(toast, 'error').mockImplementation(() => '');
    const toastOk = vi.spyOn(toast, 'success').mockImplementation(() => '');
    const claimSpy = vi
      .spyOn(internalGradingApi, 'claimSubmission')
      .mockRejectedValueOnce(new ApiError(409, '异常版本已过期'))
      .mockResolvedValueOnce(makeSubmission({ gradingAnomalies: [], gradingAnomaliesVersion: null }));

    const gateA = {
      canGenerate: false,
      blockers: [
        {
          submissionId: 'sub-218',
          label: '王同学',
          questionNo: '',
          reviewState: 'anomaly_pending',
          reason: '存在越界或重复题号异常待核实',
          gradingAnomaliesVersion: 'ver-a',
        },
      ],
    };

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <ReportBlockers batchId="batch-218" gate={gateA} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /已核对原卷，忽略异常/ }));
    await waitFor(() => {
      expect(claimSpy).toHaveBeenCalledTimes(1);
      expect(claimSpy).toHaveBeenCalledWith('sub-218', {
        dismissAnomalies: true,
        expectedAnomaliesVersion: 'ver-a',
      });
      expect(refetchSpy).toHaveBeenCalledWith({ queryKey: ['batch', 'batch-218'] });
      expect(screen.getByText(/请重新核对原卷后再确认/)).toBeInTheDocument();
    });
    expect(claimSpy).toHaveBeenCalledTimes(1);

    const gateB = {
      canGenerate: false,
      blockers: [{ ...gateA.blockers[0], gradingAnomaliesVersion: 'ver-b' }],
    };
    rerender(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <ReportBlockers batchId="batch-218" gate={gateB} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /已核对原卷，忽略异常/ }));
    await waitFor(() => {
      expect(claimSpy).toHaveBeenCalledTimes(2);
      expect(claimSpy).toHaveBeenNthCalledWith(2, 'sub-218', {
        dismissAnomalies: true,
        expectedAnomaliesVersion: 'ver-b',
      });
      expect(toastOk).toHaveBeenCalled();
    });
  });

  // @regression HB-REG-ISSUE-218-ANOMALY-VER
  it('GradeNotices: isolates in-flight loading and conflict notice across submission switch and invalidates original targetSubId', async () => {
    let rejectSubA!: (err: Error) => void;
    const claimSpy = vi.spyOn(internalGradingApi, 'claimSubmission').mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectSubA = reject;
        }),
    );
    const toastErr = vi.spyOn(toast, 'error').mockImplementation(() => '');

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const subRefetchA = vi.fn().mockResolvedValue({});
    const subRefetchB = vi.fn().mockResolvedValue({});
    const batchRefetch = vi.fn().mockResolvedValue({});

    const subA = makeSubmission({ id: 'sub-A', label: '甲同学', gradingAnomaliesVersion: 'ver-A' });
    const subB = makeSubmission({
      id: 'sub-B',
      label: '乙同学',
      answerSheetWarning: '检出越界题号 88（乙卷）',
      gradingAnomalies: [{ kind: 'unknown_question_no', questionNo: '88', detail: '乙卷越界' }],
      gradingAnomaliesVersion: 'ver-B',
    });

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <GradeNotices model={makeGradeModel(qc, subA, subRefetchA, batchRefetch)} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // Trigger dismiss on sub-A (stays in-flight).
    fireEvent.click(screen.getByRole('button', { name: /已核对原卷，确认忽略异常/ }));
    expect(claimSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /已核对原卷，确认忽略异常/ })).toBeDisabled();

    // Switch to sub-B while sub-A is still in-flight -> sub-B must NOT inherit loading or conflict state!
    rerender(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <GradeNotices model={makeGradeModel(qc, subB, subRefetchB, batchRefetch)} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByRole('button', { name: /已核对原卷，确认忽略异常/ })).not.toBeDisabled();
    expect(screen.queryByText(/请重新核对原卷后再确认/)).not.toBeInTheDocument();

    // Now sub-A rejects with stale 409 -> MUST invalidate original targetSubId ('sub-A'), must NOT show conflict on sub-B, and must NOT refetch sub-B's subQuery.
    rejectSubA(new ApiError(409, '该答卷的题号异常已更新或已被处理，请刷新后重新核对'));
    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['submission', 'sub-A'] });
      expect(batchRefetch).toHaveBeenCalledTimes(1);
      expect(toastErr).toHaveBeenCalled();
    });
    expect(subRefetchB).not.toHaveBeenCalled();
    expect(screen.queryByText(/请重新核对原卷后再确认/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /已核对原卷，确认忽略异常/ })).not.toBeDisabled();

    // Switching back to sub-A shows sub-A's conflict notice cleanly and its button is unlocked.
    rerender(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <GradeNotices model={makeGradeModel(qc, subA, subRefetchA, batchRefetch)} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByText(/请重新核对原卷后再确认/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /已核对原卷，确认忽略异常/ })).not.toBeDisabled();
  });

  // @regression HB-REG-ISSUE-218-ANOMALY-VER
  it('preserves real backend error message for non-version 409 (e.g. grading in progress / terminal guard) without auto-replay', async () => {
    const backendMsg = '答卷尚未完成批改，暂不能确认忽略异常';
    const toastErr = vi.spyOn(toast, 'error').mockImplementation(() => '');
    const claimSpy = vi
      .spyOn(internalGradingApi, 'claimSubmission')
      .mockRejectedValueOnce(new ApiError(409, backendMsg))
      .mockRejectedValueOnce(new ApiError(409, '当前批次已发布成绩，请先撤回发布后再操作'))
      .mockRejectedValueOnce(new ApiError(409, backendMsg));

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const refetchSpy = vi.spyOn(qc, 'refetchQueries').mockResolvedValue(undefined);
    const subRefetch = vi.fn().mockResolvedValue({});
    const batchRefetch = vi.fn().mockResolvedValue({});

    // 1. GradeNotices
    const { unmount: unmountGrade } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <GradeNotices model={makeGradeModel(qc, makeSubmission(), subRefetch, batchRefetch)} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /已核对原卷，确认忽略异常/ }));
    await waitFor(() => {
      expect(screen.getByText(backendMsg)).toBeInTheDocument();
      expect(toastErr).toHaveBeenCalledWith(backendMsg);
      expect(subRefetch).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByText(/已自动刷新最新异常列表/)).not.toBeInTheDocument();
    expect(claimSpy).toHaveBeenCalledTimes(1);
    unmountGrade();

    // 2. BatchAnomaliesBanner
    const terminalMsg = '当前批次已发布成绩，请先撤回发布后再操作';
    const { unmount: unmountBanner } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <BatchAnomaliesBanner batchId="batch-218" submissions={[makeSubmission()]} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /已核对原卷，忽略异常/ }));
    await waitFor(() => {
      expect(screen.getByText(terminalMsg)).toBeInTheDocument();
      expect(toastErr).toHaveBeenCalledWith(terminalMsg);
      expect(refetchSpy).toHaveBeenCalledWith({ queryKey: ['batch', 'batch-218'] });
    });
    expect(screen.queryByText(/已自动刷新最新异常列表/)).not.toBeInTheDocument();
    expect(claimSpy).toHaveBeenCalledTimes(2);
    unmountBanner();

    // 3. ReportBlockers
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <ReportBlockers
            batchId="batch-218"
            gate={{
              canGenerate: false,
              blockers: [
                {
                  submissionId: 'sub-218',
                  label: '王同学',
                  questionNo: '',
                  reviewState: 'anomaly_pending',
                  reason: '存在越界或重复题号异常待核实',
                  gradingAnomaliesVersion: 'ver-a',
                },
              ],
            }}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /已核对原卷，忽略异常/ }));
    await waitFor(() => {
      expect(screen.getByText(backendMsg)).toBeInTheDocument();
      expect(toastErr).toHaveBeenCalledWith(backendMsg);
    });
    expect(screen.queryByText(/已自动刷新最新异常列表/)).not.toBeInTheDocument();
    expect(claimSpy).toHaveBeenCalledTimes(3);
  });
});
