import { normalizeQuestionNo, type BatchDetail, type PaperQuestion } from '@hongbi/schema';
import { api, ApiError, type BatchFeedSummary, requestJson } from '@/lib/api';
import { summarize } from './assessment';

type Blocker = {
  submissionId: string;
  resultId: string;
  questionNo: string;
  reviewState: string;
  label: string;
};
type Gate = { canGenerate: boolean; blockers: Blocker[] };
type Stat = {
  applicableCount: number;
  affectedStudents: number;
  errorCount: number;
  fullScoreRate: number;
  errorRate: number;
};
type ReportPayload = {
  reportGate: Gate;
  questions: (Stat & { questionNo: string })[];
  topics: (Stat & { topic: string })[];
};

export function selectReportBatch(batches: BatchFeedSummary[], choice: string | null) {
  return batches.find((batch) => batch.id === choice) ??
    batches.find(({ counts: { total, done, needsReview, running, failed } }) =>
      total > 0 && done === total && needsReview === 0 && running === 0 && failed === 0
    ) ??
    batches.find(({ counts }) => counts.done > 0) ??
    batches.find(({ counts }) => counts.total > 0) ??
    batches[0];
}

export function isReportRisk({ missed, count }: { missed: number; count: number }) {
  return count > 0 && missed / count >= 0.3;
}

export const blockerLabels: Record<string, string> = {
  pending: '待裁决',
  deferred: '暂挂',
  retake_requested: '待补拍',
  missing_result: '缺题',
  empty: '暂无可讲评的答卷',
  regrading: '重新批改中',
  failed: '批改失败',
  grading: '批改中',
  running: '批改中',
  queued: '排队中',
};

export function blockerPath(batchId: string, item: Blocker) {
  const base = '/batches/' + encodeURIComponent(batchId);
  if (!item.submissionId) return base;
  const path = base + '/submissions/' + encodeURIComponent(item.submissionId);
  return item.resultId ? path + '?resultId=' + encodeURIComponent(item.resultId) : path;
}

export async function loadReport(id: string, signal: AbortSignal) {
  let report: ReportPayload;
  try {
    report = await requestJson<ReportPayload>('/batches/' + encodeURIComponent(id) + '/report', { signal });
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    if (error.status === 404) return { stats: await api.getBatchStats(id) };
    if (error.status !== 409) throw error;
    const payload = error.data as Partial<ReportPayload & Gate> | undefined;
    return { blockers: payload?.reportGate?.blockers ?? payload?.blockers ?? [] };
  }
  if (!report.reportGate.canGenerate) return { blockers: report.reportGate.blockers };
  // The report counts applicable submissions per question. Distinct people require the batch roster.
  const detail: BatchDetail & { reportGate?: Gate } = await api.getBatch(id);
  if (detail.reportGate?.canGenerate === false) return { blockers: detail.reportGate.blockers };
  const students = new Set(detail.submissions.map((s) => s.studentId ?? 'submission:' + s.id)).size;
  return { report, students };
}

// Match historical labels such as 第１８题 and 18. without collapsing 18.1 into 18.
export function reportNumber(label: string) {
  const normalized = normalizeQuestionNo(label);
  return normalized.replace(/[.。、]+$/u, '').replace(/^第|题$/gu, '') || normalized;
}

export function reportSummary(
  result: Awaited<ReturnType<typeof loadReport>> | undefined,
  questions: PaperQuestion[],
) {
  if (!result?.report) {
    const legacy = summarize(result?.stats ?? [], questions);
    return { ...legacy, rows: legacy.rows.map((row) => ({ ...row, affected: row.missed })) };
  }
  const tags = new Map(questions.map((item) => [reportNumber(item.no), item.knowledgePoints]));
  const rows = result.report.questions.map((q) => ({
    no: reportNumber(q.questionNo),
    count: q.applicableCount,
    missed: q.errorCount,
    affected: q.affectedStudents,
    tags: tags.get(reportNumber(q.questionNo)) ?? [],
    truncated: false,
  }));
  const topics = new Map(
    result.report.topics.map((t) => [t.topic, { count: t.applicableCount, missed: t.errorCount }]),
  );
  return {
    students: result.students,
    rows,
    topics,
    count: rows.reduce((sum, q) => sum + q.count, 0),
    missed: rows.reduce((sum, q) => sum + q.missed, 0),
  };
}
