import type { BatchQuestionStat } from '@/lib/api';
import type { ClassStudentMistakeItem, PaperQuestion } from '@hongbi/schema';

export function percentage(n: number, total: number) {
  return total ? ((100 * n) / total).toFixed(1).replace(/\.0$/, '') + '%' : '—';
}

export function summarize(stats: BatchQuestionStat[], questions: PaperQuestion[]) {
  const students = new Set<string>();
  const topics = new Map<string, { count: number; missed: number }>();
  const rows = stats.map((stat) => {
    const question =
      questions.find((q) => q.id === stat.paperQuestionId) ?? questions.find((q) => q.no === stat.questionNo);
    const samples = (stat.samples ?? []).filter(
      (s) => s.score != null && s.maxScore > 0 && (!s.status || s.status === 'ok'),
    );
    const bySubmission = new Map(samples.map((s) => [s.submissionId, s]));
    const graded = [...bySubmission.values()];
    graded.forEach((s) => students.add(s.submissionId));
    const count = graded.length;
    const missed = graded.filter((s) => s.score! < s.maxScore).length;
    const tags = [...new Set(question?.knowledgePoints ?? [])];
    for (const tag of tags) {
      const sums = topics.get(tag) ?? { count: 0, missed: 0 };
      sums.count += count;
      sums.missed += missed;
      topics.set(tag, sums);
    }
    return {
      no: stat.questionNo,
      tags,
      count,
      missed,
      questionId: question?.questionId,
      truncated: (stat.samples?.length ?? 0) < stat.count,
    };
  });
  const count = rows.reduce((sum, r) => sum + r.count, 0);
  const missed = rows.reduce((sum, r) => sum + r.missed, 0);
  return { rows, topics, count, missed, students: students.size };
}

export type AssessmentSource = 'homework' | 'exit_ticket' | 'exam';
type Metadata = {
  assessmentDate?: string | null;
  assessmentSource?: AssessmentSource | null;
  questionVersion?: string;
  topics?: string[];
};
type Attempt = Metadata &
  Pick<
    ClassStudentMistakeItem,
    | 'questionResultId'
    | 'questionId'
    | 'questionNo'
    | 'batchId'
    | 'batchTitle'
    | 'submissionId'
    | 'score'
    | 'maxScore'
  > & { source?: AssessmentSource | null };
type HistoryItem = Omit<ClassStudentMistakeItem, 'attempts'> & Metadata & { attempts?: Attempt[] };
export type HistoryRow = Omit<HistoryItem, 'attempts'>;

export function sourceOf(title: string, source?: AssessmentSource | null) {
  if (source === 'exit_ticket') return '出门考';
  if (source === 'homework') return '作业';
  if (source === 'exam') return '考试';
  return /出门考|出口测/.test(title) ? '出门考' : '作业';
}

export function historyRows(items: HistoryItem[], batches: ({ id: string } & Metadata)[]): HistoryRow[] {
  const metadata = new Map(batches.map((b) => [b.id, b]));
  return items.flatMap(({ attempts, ...item }) => {
    const records: Attempt[] = attempts?.length ? attempts : [item];
    return records.map((attempt) => {
      const batch = metadata.get(attempt.batchId);
      return {
        ...item,
        ...attempt,
        assessmentDate:
          attempt.assessmentDate ??
          batch?.assessmentDate ??
          (item.batchId === attempt.batchId ? item.assessmentDate : null),
        assessmentSource:
          attempt.assessmentSource ??
          attempt.source ??
          batch?.assessmentSource ??
          (item.batchId === attempt.batchId ? item.assessmentSource : null),
      };
    });
  });
}

export function reviewRange(year: number, period: string, from: string, to: string) {
  switch (period) {
    case '第四季度':
      return [year + '-10-01', year + 1 + '-01-01'];
    case '期中复习':
      return [year + '-10-01', year + '-11-11'];
    case '期末复习':
      return [year + '-11-11', year + 1 + '-01-01'];
    case '自定义日期':
      return [from, to];
    default:
      return ['', ''];
  }
}

export function groupAttempts(items: HistoryRow[], [from, to]: string[], source: string) {
  const groups = new Map<string, HistoryRow[]>();
  const seen = new Set<string>();
  const sorted = [...items].sort((a, b) => (b.assessmentDate ?? '').localeCompare(a.assessmentDate ?? ''));
  for (const item of sorted) {
    const day = item.assessmentDate;
    if ((from || to) && (!day || (from && day < from) || (to && day >= to))) continue;
    if (source !== '全部' && sourceOf(item.batchTitle, item.assessmentSource) !== source) continue;
    if (seen.has(item.questionResultId)) continue;
    seen.add(item.questionResultId);
    const id = item.questionId || item.teacherMistakeId || item.paperQuestionId || item.questionResultId;
    const key = JSON.stringify([id, item.questionVersion ?? '']);
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }
  return [...groups.entries()];
}
