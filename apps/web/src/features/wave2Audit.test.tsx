import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BatchAnomaliesBanner } from './batches/detail/BatchAnomaliesBanner';
import { blockerLabels, reportNumber } from './mistakes/reportData';
import * as internalGradingApi from '@/lib/internalGradingApi';

describe('Wave-2 grading_anomalies UI dismissal & report blocker accounting', () => {
  // @regression HB-REG-CARBON-WAVE2-20270101
  it('renders BatchAnomaliesBanner and calls PATCH /api/submissions/:id { dismissAnomalies: true }', async () => {
    const claimSpy = vi
      .spyOn(internalGradingApi, 'claimSubmission')
      .mockResolvedValue({} as Awaited<ReturnType<typeof internalGradingApi.claimSubmission>>);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <BatchAnomaliesBanner
            batchId="batch-anom-1"
            submissions={[
              {
                id: 'sub-anom-1',
                batchId: 'batch-anom-1',
                studentId: null,
                label: '李四',
                sourceFiles: [{ key: 'uploads/p1.jpg', name: 'p1.jpg', mime: 'image/jpeg', bytes: 128 }],
                pageCount: 1,
                status: 'done',
                progressText: '',
                error: null,
                totalScore: 10,
                maxScore: 10,
                needsReviewCount: 1,
                exportKey: null,
                exportDetailedKey: null,
                answerSheetWarning: '检出越界题号 99',
                gradingAnomalies: [
                  { kind: 'unknown_question_no', questionNo: '99', detail: '越界题号' },
                ],
                gradingAnomaliesVersion: 'ver-wave2-1',
                createdAt: '2027-01-01T00:00:00.000Z',
                updatedAt: '2027-01-01T00:00:00.000Z',
              },
            ]}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.getByText(/检出越界题号 99/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /已核对原卷，忽略异常/ }));
    await waitFor(() => {
      expect(claimSpy).toHaveBeenCalledWith('sub-anom-1', {
        dismissAnomalies: true,
        expectedAnomaliesVersion: 'ver-wave2-1',
      });
    });
    claimSpy.mockRestore();
  });

  // @regression HB-REG-CARBON-WAVE2-20270101
  it('maps anomaly_pending blocker label and aligns reportNumber via canonicalQuestionSlotNo', () => {
    expect(blockerLabels.anomaly_pending).toBe('越界或重号异常');
    expect(reportNumber('第18题.')).toBe('18');
    expect(reportNumber('1A')).toBe('1a');
    expect(reportNumber('1、2')).toBe('1.2');
    expect(reportNumber('18.1')).not.toBe('18');
  });
});
