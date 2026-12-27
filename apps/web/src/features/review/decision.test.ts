import { describe, expect, it } from 'vitest';
import type { Submission } from '@hongbi/schema';
import { studentProgress } from '../desk/DeskFocus';
import { adjustedPatch, category, pauseState, type ReviewResult } from './decision';
import { draftReducer, initialDraft, visibleActions } from './draft';

const item = {
  score: 3, maxScore: 4, verdict: 'partial', status: 'needs_review',
  recheck: { status: 'pending', score: 4, verdict: 'correct' },
  stepScores: [{ step: '配方', score: 2, maxScore: 2 }, { step: '取值', score: 1, maxScore: 2 }],
} as ReviewResult;

describe('人工裁决', () => {
  it('收起时只接受 Y/N，候选只暴露真实可见的 1–3，非目标页禁用', () => {
    const draft = initialDraft(item, 2);
    expect(visibleActions(item, draft, true).map((a) => a.key)).toEqual(['y', 'n']);
    const open = draftReducer(draft, { mode: 'alternatives' });
    expect(visibleActions(item, open, true).map((a) => a.key)).toEqual(['1', '2']);
    expect(visibleActions(item, open, false)).toEqual([]);
  });

  it('按服务端候选键裁决，空候选禁止本地猜分，暂停状态按快照恢复', () => {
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
    expect(visibleActions({ ...enriched, reviewCandidates: [] }, draft, true)).toEqual([]);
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
