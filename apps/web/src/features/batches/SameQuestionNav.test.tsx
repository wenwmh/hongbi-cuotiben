import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { BatchQuestionStat } from '@/lib/api';
import {
  buildSameQuestionEntries,
  findSameQuestionNeighbors,
  SameQuestionNav,
} from './SameQuestionNav';

const siblingSubs = [
  { id: 'sub-1', label: '张三' },
  { id: 'sub-2', label: '李四' },
  { id: 'sub-3', label: '王五' },
];

const stats: BatchQuestionStat[] = [
  {
    questionNo: '12',
    paperQuestionId: 'pq-12',
    count: 3,
    averageScore: 3,
    maxScore: 5,
    errorRate: 0.67,
    samples: [
      {
        resultId: 'r-3-12',
        submissionId: 'sub-3',
        label: '王五',
        score: 0,
        maxScore: 5,
        verdict: 'wrong',
        status: 'needs_review',
        studentAnswerLatex: 'x=1',
        comment: '错误',
        page: 2,
        answerRegions: [{ page: 3, bbox: [100, 100, 500, 400], kind: 'work' }],
      },
      {
        resultId: 'r-1-12',
        submissionId: 'sub-1',
        label: '张三',
        score: 5,
        maxScore: 5,
        verdict: 'correct',
        status: 'ok',
        studentAnswerLatex: 'x=2',
        comment: '正确',
        page: 2,
      },
      {
        resultId: 'r-2-12',
        submissionId: 'sub-2',
        label: '李四',
        score: 2,
        maxScore: 5,
        verdict: 'partial',
        status: 'ok',
        studentAnswerLatex: 'x=2?',
        comment: '漏步',
        page: 2,
      },
    ],
  },
];

describe('SameQuestionNav 同题跨卷连续复核', () => {
  it('按批次学生顺序对齐同题样本，并优先提取 answerRegions 目标页避免闪 P1', () => {
    const entries = buildSameQuestionEntries(
      stats,
      { questionNo: '12', paperQuestionId: 'pq-12' },
      siblingSubs,
    );
    expect(entries.map((e) => e.submissionId)).toEqual(['sub-1', 'sub-2', 'sub-3']);
    expect(entries[2].page).toBe(3);
    expect(entries[0].page).toBe(2);
  });

  it('支持全部与仅看存疑/失分两种模式，且当前学生改判为满分后仍能跳往前后最近存疑学生', () => {
    const entries = buildSameQuestionEntries(
      stats,
      { questionNo: '12', paperQuestionId: 'pq-12' },
      siblingSubs,
    );
    // 张三（满分）切到「仅存疑/失分」时，下一位应直接跳到李四（partial）
    const fromCorrect = findSameQuestionNeighbors(entries, 'sub-1', 'issues');
    expect(fromCorrect.issueCount).toBe(2);
    expect(fromCorrect.prev).toBeNull();
    expect(fromCorrect.next?.submissionId).toBe('sub-2');

    // 从李四继续下一位 -> 王五（needs_review）
    const fromPartial = findSameQuestionNeighbors(entries, 'sub-2', 'issues');
    expect(fromPartial.currentIndex).toBe(0);
    expect(fromPartial.next?.submissionId).toBe('sub-3');
  });

  it('渲染同题连阅导航条，支持范围切换与上一位/下一位跳转回调', () => {
    const entries = buildSameQuestionEntries(
      stats,
      { questionNo: '12', paperQuestionId: 'pq-12' },
      siblingSubs,
    );
    const onScopeChange = vi.fn();
    const onJump = vi.fn();
    const start = vi.fn();

    render(
      <SameQuestionNav
        questionNo="12"
        entries={entries}
        currentSubmissionId="sub-2"
        scope="all"
        onScopeChange={onScopeChange}
        onStartSpeedGrading={start}
        onJump={onJump}
      />,
    );

    expect(screen.getByText(/同题连阅 · 第 12 题/)).toBeInTheDocument();
    expect(screen.getByText('2/3 位')).toBeInTheDocument();

    const prevBtn = screen.getByRole('button', { name: '上一位学生同题' });
    const nextBtn = screen.getByRole('button', { name: '下一位学生同题' });
    const allBtn = screen.getByRole('button', { name: /全部 3/ });
    const issueBtn = screen.getByRole('button', { name: /存疑\/失分 2/ });
    for (const btn of [prevBtn, nextBtn, allBtn, issueBtn]) {
      expect(btn.className).toContain('max-sm:min-h-[40px]');
    }

    fireEvent.click(screen.getByRole('button', { name: '同题快判' }));
    expect(start).toHaveBeenCalledOnce();
    fireEvent.click(prevBtn);
    expect(onJump).toHaveBeenCalledWith(expect.objectContaining({ submissionId: 'sub-1', resultId: 'r-1-12' }));

    fireEvent.click(nextBtn);
    expect(onJump).toHaveBeenCalledWith(expect.objectContaining({ submissionId: 'sub-3', resultId: 'r-3-12', page: 3 }));

    fireEvent.click(issueBtn);
    expect(onScopeChange).toHaveBeenCalledWith('issues');
  });

  it('合并同批次中已绑定与未绑定试卷的同题号统计桶，确保所有学生均可连续复核', () => {
    const mixedStats: BatchQuestionStat[] = [
      {
        questionNo: '1',
        paperQuestionId: 'pq-1',
        count: 1,
        averageScore: 2,
        maxScore: 5,
        errorRate: 1,
        samples: [
          {
            resultId: 'r-1',
            submissionId: 'sub-1',
            label: '张三',
            score: 2,
            maxScore: 5,
            verdict: 'wrong',
            status: 'needs_review',
            studentAnswerLatex: 'x=1',
            comment: '错',
            page: 1,
          },
        ],
      },
      {
        questionNo: '１',
        paperQuestionId: null,
        count: 1,
        averageScore: 5,
        maxScore: 5,
        errorRate: 0,
        samples: [
          {
            resultId: 'r-2',
            submissionId: 'sub-2',
            label: '李四',
            score: 5,
            maxScore: 5,
            verdict: 'correct',
            status: 'ok',
            studentAnswerLatex: 'x=2',
            comment: '对',
            page: 1,
          },
        ],
      },
    ];
    const entries = buildSameQuestionEntries(
      mixedStats,
      { questionNo: '1', paperQuestionId: 'pq-1' },
      siblingSubs,
    );
    expect(entries.map((e) => e.submissionId)).toEqual(['sub-1', 'sub-2']);
  });

  it('不将同题号但绑定了不同 paperQuestionId 的另一题混入同一连阅序列', () => {
    const splitSectionStats: BatchQuestionStat[] = [
      {
        questionNo: '1',
        paperQuestionId: 'pq-partA-1',
        count: 1,
        averageScore: 2,
        maxScore: 5,
        errorRate: 1,
        samples: [
          {
            resultId: 'r-A1',
            submissionId: 'sub-1',
            label: '张三',
            score: 2,
            maxScore: 5,
            verdict: 'wrong',
            status: 'needs_review',
            studentAnswerLatex: 'A',
            comment: '错',
            page: 1,
          },
        ],
      },
      {
        questionNo: '1',
        paperQuestionId: 'pq-partB-1',
        count: 1,
        averageScore: 4,
        maxScore: 5,
        errorRate: 0,
        samples: [
          {
            resultId: 'r-B1',
            submissionId: 'sub-2',
            label: '李四',
            score: 4,
            maxScore: 5,
            verdict: 'partial',
            status: 'ok',
            studentAnswerLatex: 'B',
            comment: '二卷第1题',
            page: 2,
          },
        ],
      },
      {
        questionNo: '1',
        paperQuestionId: null,
        count: 1,
        averageScore: 5,
        maxScore: 5,
        errorRate: 0,
        samples: [
          {
            resultId: 'r-unbound-1',
            submissionId: 'sub-3',
            label: '王五',
            score: 5,
            maxScore: 5,
            verdict: 'correct',
            status: 'ok',
            studentAnswerLatex: 'C',
            comment: '历史未绑定',
            page: 1,
          },
        ],
      },
    ];
    const entries = buildSameQuestionEntries(
      splitSectionStats,
      { questionNo: '1', paperQuestionId: 'pq-partA-1' },
      siblingSubs,
    );
    expect(entries.map((e) => e.submissionId)).toEqual(['sub-1', 'sub-3']);
  });
});

it('只有一份答卷时隐藏同题快判', () => {
  const entries = buildSameQuestionEntries(stats, { questionNo: '12' }, siblingSubs).slice(0, 1);
  render(<SameQuestionNav entries={entries} questionNo="12" currentSubmissionId={entries[0].submissionId}
    scope="all" onScopeChange={vi.fn()} onJump={vi.fn()} onStartSpeedGrading={vi.fn()} />);
  expect(screen.queryByText('同题快判')).toBeNull();
});
