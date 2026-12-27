import { describe, expect, it, vi } from 'vitest';
import type { ClassStudentMistakeItem, PaperQuestion, StudentMistakeView } from '@hongbi/schema';
import type { BatchQuestionStat } from '@/lib/api';
import { studentApi } from '@/lib/studentApi';
import { groupAttempts, reviewRange, summarize } from './assessment';
import { lookupHistory, resolveCorrections } from './useCorrectionSources';

describe('班级讲评与历史窗口', () => {
  it('按有效题次加权，排除未判和复核中样本', () => {
    const rows = [[5, 4, null], [2]].map((scores, i) => ({
      questionNo: String(i + 1),
      count: scores.length,
      samples: scores.map((score, j) => ({
        submissionId: String(j),
        status: score === null ? 'review' : 'ok',
        score,
        maxScore: 5,
      })),
    })) as BatchQuestionStat[];
    const paper = ['1', '2'].map((no) => ({ no, knowledgePoints: ['圆', '圆'] })) as PaperQuestion[];
    const report = summarize(rows, paper);
    expect(report).toMatchObject({ students: 2, count: 3, missed: 2 });
    expect(report.topics.get('圆')).toEqual({ count: 3, missed: 2 });
  });
  it('按上海日期与来源取交集，再按标准题合并，重复 ID 只算一次', () => {
    const rows = ['2026-09-30T16:00:00Z', '2026-11-10T16:00:00Z', '2026-12-31T15:59:59Z'].map(
      (createdAt, i) => ({
        createdAt,
        questionId: 'common',
        questionResultId: String(i),
        batchTitle: i === 1 ? '出门考' : '周练',
      }),
    ) as ClassStudentMistakeItem[];
    const range = (name: string) => reviewRange(2026, name, '', '');
    expect(groupAttempts([...rows, rows[1]], range('第四季度'), '全部')[0][1]).toHaveLength(3);
    expect(groupAttempts(rows, range('期中复习'), '出门考')).toHaveLength(0);
    expect(groupAttempts(rows, range('期末复习'), '出门考')[0][1]).toEqual([rows[1]]);
    expect(groupAttempts(rows, ['2026-12-31', '2026-12-31'], '作业')[0][1]).toEqual([rows[2]]);
  });
});

describe('#156 合并后的历史来源', () => {
  it('按授权查询还原旧结果，保留混合队列顺序并共享最新订正状态', async () => {
    const merged = {
      id: 'm',
      source: { questionResultId: 'qrB' },
      mastered: true,
      corrections: [],
    } as unknown as StudentMistakeView;
    const other = { ...merged, id: 'n', source: { ...merged.source!, questionResultId: 'qrC' } };
    const lookup = vi
      .spyOn(studentApi, 'listMyMistakes')
      .mockImplementation(async (p) => (p?.questionResultId === 'qrA' ? [merged] : []));
    try {
      const ids = ['qrA', 'qrC', 'qrB', 'missing'];
      const rows = [other, merged];
      const aliases = await lookupHistory(
        resolveCorrections(rows, ids).missing,
        new AbortController().signal,
      );
      expect(lookup).toHaveBeenCalledTimes(2);
      const result = resolveCorrections(rows, ids, aliases);
      expect(result.queue).toEqual([merged, other]);
      expect(result.complete).toEqual(new Set(['qrA', 'qrB', 'qrC']));
      expect(result.missing).toEqual(['missing']);
      expect(resolveCorrections(rows, ['missing'], aliases).queue).toEqual([]);
      expect(resolveCorrections([other], ids, aliases).queue).toEqual([other]);
    } finally {
      lookup.mockRestore();
    }
  });
});
