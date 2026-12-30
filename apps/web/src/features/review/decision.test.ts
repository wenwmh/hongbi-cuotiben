import { describe, expect, it } from 'vitest';
import type { Submission } from '@hongbi/schema';
import { studentProgress } from '../desk/studentProgress';
import { adjustedPatch, category, pauseState, points, type ReviewResult } from './decision';
import { draftReducer, initialDraft, visibleActions } from './draft';

const item = {
  score: 3, maxScore: 4, verdict: 'partial', status: 'needs_review',
  recheck: { status: 'pending', score: 4, verdict: 'correct' },
  stepScores: [{ step: '配方', score: 2, maxScore: 2 }, { step: '取值', score: 1, maxScore: 2 }],
} as ReviewResult;

describe('人工裁决', () => {
  // @regression HB-REG-REAL-E2E-20261229
  it('无分值确认提交原判，混合计分调整保留零分值小问的错误和错因', () => {
    const task = { ...item, recheck: null, maxScore: 0, score: 0, verdict: 'wrong' as const };
    const draft = initialDraft(task, 1);
    expect(visibleActions(task, draft, true)[0]).toMatchObject({
      key: 'y', decision: { patch: { score: 0, verdict: 'wrong', status: 'ok' } },
    });
    const manual = visibleActions(task, { ...draft, mode: 'manual' }, true);
    expect(manual.find(action => action.label === '未作答')?.decision).toMatchObject({
      patch: { score: 0, verdict: 'blank' },
    });
    const mixed = { ...item, partResults: [
      { partNo: '①', maxScore: 0, score: 0, verdict: 'wrong', errorTag: 'concept' },
      { partNo: '②', maxScore: 4, score: 3, verdict: 'partial' },
    ] } as ReviewResult;
    expect(adjustedPatch(mixed, ['0', '4'])).toMatchObject({
      partResults: [{ verdict: 'wrong', errorTag: 'concept' }, { verdict: 'correct' }],
    });
  });

  it('整套校验兜底规则，异常行不能使逐项回写错位', () => {
    const valid = { id: 'a', step: '取值', points: 4, rule: '' };
    const zero = { id: 'b', step: '验算', points: 0, rule: '' };
    const task = { ...item, stepScores: [], partResults: [],
      draftQuestion: { no: '1', maxScore: 4, answerLatex: '', keySteps: [], rubric: [valid, zero] } };
    expect(points(task).map(point => point.max)).toEqual([4, 0]);
    expect(adjustedPatch(task, ['0', '0'])).toMatchObject({
      score: 0, stepScores: [{ stepId: 'a', score: 0 }, { stepId: 'b', score: 0 }],
    });
    for (const rubric of [
      [], [zero], [{ ...valid, points: 3 }], [{ ...valid, points: NaN }], [{ ...valid, points: -1 }],
      [valid, { ...zero, step: '  ' }], [valid, { ...zero, id: '' }], [valid, { ...zero, id: 'a' }],
    ]) {
      const invalid = { ...task, draftQuestion: { ...task.draftQuestion, rubric } };
      expect(points(invalid)).toEqual([]);
      expect(adjustedPatch(invalid, rubric.map(() => '0'))).toBeNull();
    }
    const recorded = { ...task, stepScores: [{ step: '验算', maxScore: 0, score: 0, note: '' }] };
    expect(points(recorded)).toMatchObject([{ label: '验算', max: 0, score: 0 }]);
  });

  it('收起时只接受 Y/N，候选只暴露真实可见的 1–3，非目标页禁用', () => {
    const draft = initialDraft(item, 2);
    expect(visibleActions(item, draft, true).map((a) => a.key)).toEqual(['y', 'n']);
    expect(visibleActions(item, draft, true)[0].label).toBe('确认 3 分');
    expect(visibleActions({ ...item, score: null }, draft, true).map(a => a.label)).toEqual(['查看可用判法']);
    const open = draftReducer(draft, { mode: 'alternatives' });
    expect(visibleActions(item, open, true).map((a) => a.key)).toEqual(['1', '2']);
    expect(visibleActions(item, open, false)).toEqual([]);
  });

  // @regression HB-REG-REAL-E2E-20261229
  it('按服务端候选键裁决，空候选保留独立复核，暂停状态按快照恢复', () => {
    const keys = ['primary', 'alternate', 'alternate_2', 'alternate_3'] as const;
    const enriched: ReviewResult = { ...item, reviewReasonCode: 'stroke_annotation',
      reviewCandidates: keys.map((key) => ({ key, label: '判法', reading: 'x=1',
        earnedScore: 3, outcome: 'partial', rationale: '笔迹' })) };
    const draft = initialDraft(enriched, 2);
    const open = draftReducer(draft, { mode: 'alternatives' });
    expect(visibleActions(enriched, draft, true)[0].decision).toEqual({ candidateKey: 'primary' });
    expect(visibleActions(enriched, open, true).map((a) => [a.key, a.decision])).toEqual([
      ['1', { candidateKey: 'alternate' }], ['2', { candidateKey: 'alternate_2' }],
      ['3', { candidateKey: 'alternate_3' }],
    ]);
    const fallback = { ...enriched, reviewCandidates: [] };
    expect(visibleActions(fallback, open, true)).toMatchObject([
      { label: '采纳独立复核 · 4 分', decision: { choice: 'recheck' } },
    ]);
    expect(visibleActions({ ...fallback, recheck: null }, open, true)).toEqual([]);
    expect(category(enriched)).toBe('涂改与辅助线');
    expect(pauseState({ ...enriched, reviewState: 'deferred' })).toBe('暂挂');
    expect(pauseState({ ...enriched, reviewState: 'retake_requested' })).toBe('待补拍');
  });

  it('调整时禁止初审或候选覆盖，拒绝空值、越界和非法步进', () => {
    const draft = { ...initialDraft(item, 2), mode: 'adjust' as const };
    expect(visibleActions(item, draft, true).map((a) => a.key)).toEqual(['']);
    for (const value of ['', '-1', '1.25', '3']) expect(adjustedPatch(item, ['2', value])).toBeNull();
    expect(adjustedPatch({ ...item, maxScore: 0 }, ['0', '0'])).toBeNull();
    expect(adjustedPatch(item, ['2', '1.5'])).toMatchObject({ score: 3.5 });
  });

  it('同时写入复合题各小问、采分点和母题合计', () => {
    const composite = { ...item, maxScore: 6, partResults: [
      { partNo: '①', score: 3, maxScore: 4, stepScores: item.stepScores },
      { partNo: '②', score: null, maxScore: 2, stepScores: [] },
    ] } as ReviewResult;
    expect(category(composite)).toBe('复合多小问');
    const manual = draftReducer(initialDraft(composite, 1), {
      mode: 'manual', values: ['2', '1.25', '2'], score: '5.25',
    });
    expect(visibleActions(composite, manual, true)[0].decision).toMatchObject({ patch: { score: 5.25 } });
    expect(visibleActions(composite, { ...manual, score: '5' }, true)).toEqual([]);
    expect(adjustedPatch(composite, ['2', '1.5', '2'])).toMatchObject({
      score: 5.5, partResults: [{ score: 3.5, verdict: 'partial' }, { score: 2, verdict: 'correct' }],
    });
  });

  it('学生去重，按卷累加裁决项，未绑定卷各自计数', () => {
    const papers = ['s', 's', null, null].map((studentId, i) => ({
      id: String(i), studentId, status: 'done', needsReviewCount: i < 2 ? i + 1 : 0,
    })) as Submission[];
    expect(studentProgress(papers).map((person) => person.count)).toEqual([3, 0, 0]);
  });
});
