import { useMemo, useRef } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import type { BatchDetail } from '@hongbi/schema';
import { api } from '@/lib/api';
import { reportGate } from '../../review/BatchReport';
import { useBatchAssignment } from '../useBatchAssignment';
import { parseEnumParam, patchSearchParams } from '@/lib/urlState';
import { useBatchStream } from '../BatchLayout';
import { computeAssignmentRosterStats, useOnlineAssignmentActions } from '../BatchOnlineAssignmentSection';
import { useBatchRemediation } from '../../desk/useBatchRemediation';

export type BatchDetailTab = 'submissions' | 'matrix' | 'stats';
const BATCH_DETAIL_TABS: readonly BatchDetailTab[] = ['submissions', 'matrix', 'stats'];

export function useBatchDetail() {
  const { batchId } = useParams<{ batchId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const { connection } = useBatchStream();
  const activeTab = parseEnumParam(searchParams.get('tab'), BATCH_DETAIL_TABS, 'submissions');
  const setActiveTab = (next: BatchDetailTab) => {
    patchSearchParams(setSearchParams, { tab: next === 'submissions' ? null : next });
  };
  const activeBatchIdRef = useRef<string | undefined>(batchId);
  activeBatchIdRef.current = batchId;
  const meQuery = useQuery({ queryKey: ['me'], queryFn: api.me });

  const batchQuery = useQuery({
    queryKey: ['batch', batchId],
    queryFn: () => api.getBatch(batchId!),
    enabled: Boolean(batchId),
  });

  const statsQuery = useQuery({
    queryKey: ['batch', batchId, 'stats'],
    queryFn: () => api.getBatchStats(batchId!),
    enabled: Boolean(batchId),
  });

  const remediation = useBatchRemediation(batchId, statsQuery.data);
  const association = useBatchAssignment(batchId, meQuery.data, batchQuery.data?.classId);
  const { assignmentDetail, isUploadBatch, errorQuery } = association;
  const assignmentReady = isUploadBatch || Boolean(assignmentDetail);
  const assignmentActions = useOnlineAssignmentActions({ detail: assignmentDetail });

  const batch = batchQuery.data;
  const gate = reportGate(batch);
  const submissions = batch?.submissions ?? [];

  const summary = useMemo(() => {
    const total = submissions.length;
    const running = submissions.filter((s) => s.status === 'queued' || s.status === 'grading').length;
    const done = submissions.filter((s) => s.status === 'done').length;
    const failed = submissions.filter((s) => s.status === 'failed').length;
    const needsReview = submissions.reduce((sum, s) => sum + s.needsReviewCount, 0);
    return { total, running, done, failed, needsReview };
  }, [submissions]);

  const assignmentRosterStats = assignmentDetail
    ? computeAssignmentRosterStats(assignmentDetail.roster)
    : null;

  return {
    batchId, connection, activeTab, setActiveTab, activeBatchIdRef, meQuery, batchQuery,
    statsQuery, remediation, association, assignmentDetail, isUploadBatch, errorQuery,
    assignmentReady, assignmentActions, batch, gate, submissions, summary,
    assignmentRosterStats,
  };
}

export type LoadedBatch = ReturnType<typeof useBatchDetail> & { batch: BatchDetail };
