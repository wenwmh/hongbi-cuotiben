import { describe, expect, it, vi } from 'vitest';
import type { ClassStudentMistakeItem, PaperQuestion, StudentMistakeView } from '@hongbi/schema';
import type { BatchQuestionStat } from '@/lib/api';
import { studentApi } from '@/lib/studentApi';
import { groupAttempts, historyRows, masteryBySubmission, reviewRange, summarize } from './assessment';
import { lookupHistory, resolveCorrections } from './useCorrectionSources';

describe('班级讲评与历史窗口', () => {
  // @regression HB-REG-REAL-E2E-20261229
  it('按已定案掌握度统计无分值题，半对、空白和错误计入待巩固', () => {
    const stats = ['correct', 'partial', 'wrong', 'blank', 'review'].map(verdict => ({
      samples: [
        { submissionId: 'a', status: 'ok', maxScore: 0, score: 0, verdict },
        { submissionId: 'b', status: 'needs_review', maxScore: 0, score: 0, verdict },
      ],
    })) as BatchQuestionStat[];
    expect(summarize(stats, [])).toMatchObject({ count: 4, missed: 3, students: 1 });
    expect([...masteryBySubmission(stats)]).toEqual([['a', 0.25]]);
  });

  // @regression HB-REG-REAL-E2E-20261229
  it('四季连续覆盖全年，春秋期中和期末共用边界', () => {
    const range = (name: string) => reviewRange(2026, name, '', '');
    const boundaries = ['2026-01-01', '2026-04-01', '2026-07-01', '2026-10-01', '2027-01-01'];
    for (const [i, digit] of [...'一二三四'].entries()) {
      expect(range('第' + digit + '季度')).toEqual(boundaries.slice(i, i + 2));
    }
    expect(range('春季期中')).toEqual(['2026-04-01', '2026-05-11']);
    expect(range('春季期末')).toEqual(['2026-05-11', '2026-07-01']);
    expect(range('秋季期中')).toEqual(range('期中复习'));
    expect(range('秋季期末')).toEqual(range('期末复习'));
  });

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
  it('校历按测评日左闭右开，来源优先读取结构化字段，缺失日期不使用上传时间', () => {
    const rows = ['2026-10-01', '2026-11-11', '2026-12-31', '2027-01-01', null].map((assessmentDate, i) => ({
      assessmentDate,
      createdAt: '2026-12-01T10:00:00Z',
      questionId: 'common',
      questionResultId: String(i),
      batchTitle: '周练',
      assessmentSource: i === 1 ? 'exit_ticket' : 'homework',
    })) as unknown as Parameters<typeof groupAttempts>[0];
    const range = (name: string) => reviewRange(2026, name, '', '');
    expect(groupAttempts([...rows, rows[1]], range('第四季度'), '全部')[0][1]).toHaveLength(3);
    expect(groupAttempts(rows, range('期中复习'), '出门考')).toHaveLength(0);
    expect(groupAttempts(rows, range('期末复习'), '出门考')[0][1]).toEqual([rows[1]]);
    expect(groupAttempts(rows, ['2026-12-31', '2027-01-01'], '作业')[0][1]).toEqual([rows[2]]);
    expect(groupAttempts(rows, ['', ''], '全部')[0][1].at(-1)).toEqual(rows[4]);
  });

  it('展开历史 attempts，按同题同版本去重并保留每次的来源和日期', () => {
    const attempt = {
      questionId: 'q',
      questionVersion: 'v1',
      batchTitle: '出门考',
      batchId: 'b',
      source: 'homework',
      questionResultId: 'a',
      assessmentDate: '2026-10-01',
    };
    const items = [
      {
        attempts: [
          attempt,
          attempt,
          { ...attempt, questionResultId: 'b' },
          { ...attempt, questionResultId: 'c', questionVersion: 'v2' },
        ],
      },
    ] as unknown as ClassStudentMistakeItem[];
    const rows = historyRows(items, []);
    expect(groupAttempts(rows, [], '作业').map(([, list]) => list.length)).toEqual([2, 1]);
    expect(groupAttempts(rows, [], '出门考')).toHaveLength(0);
  });
});

describe('#156 合并后的历史来源', () => {
  it('按授权查询还原旧结果，保留混合队列顺序并共享最新订正状态', async () => {
    const merged = {
      id: 'm',
      source: { questionResultId: 'qrB' },
      mastered: true,
      corrections: [],
      attempts: [],
      optionsJson: [],
      topics: [],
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
      expect(resolveCorrections([], ['qrA'], aliases).queue).toEqual([merged]);
      const withHistory = {
        ...merged,
        attempts: [
          {
            questionResultId: 'qrA',
            questionId: 'q',
            questionVersion: 'v1',
            questionNo: '1',
            batchId: 'b',
            batchTitle: '周练',
            classId: 'c',
            assignmentId: 'A',
            submissionId: 's',
            assessmentDate: null,
            source: 'homework' as const,
            topics: [],
            studentAnswerLatex: '2',
            verdict: 'wrong' as const,
            score: 0,
            maxScore: 3,
            teacherOverridden: false,
            recheckStatus: null,
            decisions: [],
          },
        ],
      };
      const direct = resolveCorrections([withHistory], ['qrA', 'qrB']);
      expect(direct.queue).toEqual([withHistory]);
      expect(direct.complete).toEqual(new Set(['qrA', 'qrB']));
      expect(direct.missing).toEqual([]);
    } finally {
      lookup.mockRestore();
    }
  });
});
