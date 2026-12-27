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

export function sourceOf(title: string) {
  return /出门考|出口测/.test(title) ? '出门考' : '作业';
}

export function reviewRange(year: number, period: string, from: string, to: string) {
  switch (period) {
    case '第四季度':
      return [year + '-10-01', year + '-12-31'];
    case '期中复习':
      return [year + '-10-01', year + '-11-10'];
    case '期末复习':
      return [year + '-11-11', year + '-12-31'];
    case '自定义日期':
      return [from, to];
    default:
      return ['', ''];
  }
}

export function groupAttempts(items: ClassStudentMistakeItem[], range: string[], source: string) {
  const groups = new Map<string, ClassStudentMistakeItem[]>();
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });
  for (const item of [...items].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))) {
    const day = date.format(new Date(item.createdAt));
    if ((range[0] && day < range[0]) || (range[1] && day > range[1])) continue;
    if (source !== '全部' && sourceOf(item.batchTitle) !== source) continue;
    const key = item.questionId || item.teacherMistakeId || item.paperQuestionId || item.questionResultId;
    const list = groups.get(key) ?? [];
    if (!list.some((other) => other.questionResultId === item.questionResultId)) list.push(item);
    groups.set(key, list);
  }
  return [...groups.entries()];
}
