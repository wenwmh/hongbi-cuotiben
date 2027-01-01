import type { BatchQuestionStat, BatchQuestionStatSample } from '@/lib/api';
import type { ClassStudentMistakeItem, PaperQuestion } from '@hongbi/schema';

export function percentage(n: number, total: number) {
  return total ? ((100 * n) / total).toFixed(1).replace(/\.0$/, '') + '%' : '—';
}

function settledSamples(stat: BatchQuestionStat) {
  const unique = new Map<string, BatchQuestionStatSample>();
  for (const sample of stat.samples ?? []) {
    if (sample.status && sample.status !== 'ok') continue;
    if (sample.score == null || sample.verdict === 'review' || sample.maxScore < 0) continue;
    if (sample.maxScore === 0 && !['correct', 'partial', 'wrong', 'blank'].includes(sample.verdict)) continue;
    unique.set(sample.submissionId, sample);
  }
  return [...unique.values()];
}

function mastered(sample: BatchQuestionStatSample) {
  return sample.maxScore === 0 ? sample.verdict === 'correct' : sample.score! >= sample.maxScore;
}

export function masteryBySubmission(stats: readonly BatchQuestionStat[]) {
  const totals = new Map<string, { correct: number; count: number }>();
  for (const row of stats) {
    for (const sample of settledSamples(row)) {
      if (sample.maxScore !== 0) continue;
      const total = totals.get(sample.submissionId) ?? { correct: 0, count: 0 };
      total.count++;
      if (mastered(sample)) total.correct++;
      totals.set(sample.submissionId, total);
    }
  }
  return new Map([...totals].map(([id, total]) => [id, total.correct / total.count]));
}

export function summarize(stats: BatchQuestionStat[], questions: PaperQuestion[]) {
  const students = new Set<string>();
  const topics = new Map<string, { count: number; missed: number }>();
  const rows = stats.map((stat) => {
    const question =
      questions.find((q) => q.id === stat.paperQuestionId) ?? questions.find((q) => q.no === stat.questionNo);
    const graded = settledSamples(stat);
    graded.forEach((s) => students.add(s.submissionId));
    const count = graded.length;
    const missed = graded.filter((s) => !mastered(s)).length;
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
  paperId?: string | null;
  assessmentDate?: string | null;
  assessmentSource?: AssessmentSource | null;
  questionVersion?: string;
  topics?: string[];
  answerLatex?: string;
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

export function historyPaperIds(rows: HistoryRow[], batches: { id: string; paperId?: string | null }[]) {
  const ids = new Set(rows.map(row => row.batchId));
  return [...new Set(batches.flatMap(batch => batch.paperId && ids.has(batch.id) ? [batch.paperId] : []))];
}

export function historyTopics(row: HistoryRow, tags: ReadonlyMap<string, string[]>) {
  return row.topics ?? tags.get(row.paperQuestionId ?? '') ?? tags.get(row.questionId ?? '') ?? [];
}

export function sourceOf(title: string, source?: AssessmentSource | null) {
  if (source === 'exit_ticket') return '出门考';
  if (source === 'homework') return '作业';
  if (source === 'exam') return '考试';
  if (/出门考|出门测|出口测|随堂测/.test(title)) return '出门考';
  return /考试|期中|期末|月考|统考|模拟考|阶段测/.test(title) ? '考试' : '作业';
}

export function matchesSource(actual: string, filter: string) {
  if (filter === '全部') return true;
  if (filter === '作业+出门考') return actual === '作业' || actual === '出门考';
  return actual === filter;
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
        paperId: batch?.paperId,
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

export const reviewPeriods = [
  '全部时间', '第一季度', '第二季度', '第三季度', '第四季度',
  '春季期中', '春季期末', '秋季期中', '秋季期末', '自定义日期',
];

export function reviewRange(year: number, period: string, from: string, to: string) {
  switch (period) {
    case '第一季度':
      return [year + '-01-01', year + '-04-01'];
    case '第二季度':
      return [year + '-04-01', year + '-07-01'];
    case '第三季度':
      return [year + '-07-01', year + '-10-01'];
    case '第四季度':
      return [year + '-10-01', year + 1 + '-01-01'];
    case '春季期中':
      return [year + '-04-01', year + '-05-11'];
    case '春季期末':
      return [year + '-05-11', year + '-07-01'];
    case '秋季期中':
    case '期中复习':
      return [year + '-10-01', year + '-11-11'];
    case '秋季期末':
    case '期末复习':
      return [year + '-11-11', year + 1 + '-01-01'];
    case '自定义日期':
      return [from, to];
    default:
      return ['', ''];
  }
}

export function groupAttempts(items: HistoryRow[], [from, to]: string[], source: string, includeUndated = false) {
  const groups = new Map<string, HistoryRow[]>();
  const seen = new Set<string>();
  const sorted = [...items].sort((a, b) => (b.assessmentDate ?? '').localeCompare(a.assessmentDate ?? ''));
  for (const item of sorted) {
    const day = item.assessmentDate;
    if ((from || to) && ((!day && !includeUndated) || (day && ((from && day < from) || (to && day >= to))))) continue;
    if (!matchesSource(sourceOf(item.batchTitle, item.assessmentSource), source)) continue;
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

export function countUndatedMistakes(items: HistoryRow[], [from, to]: string[], source: string) {
  if (!from && !to) return 0;
  const datedKeys = new Set(groupAttempts(items, [from, to], source).map(([key]) => key));
  return groupAttempts(items.filter((item) => !item.assessmentDate), ['', ''], source)
    .filter(([key]) => !datedKeys.has(key)).length;
}
