import type { ReviewCandidate } from '@hongbi/schema';
import { describe, expect, it } from 'vitest';
import { pickPrimaryPageRegion, resolveStageFocusBoxes } from '../batches/resultPosition';
import {
  adjustedPatch, buildCandidateCardModel, category, pauseState, points, technicalReason, type ReviewResult,
} from './decision';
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

  // @invariant HB-INV-REVIEW-CANDIDATES
  it('默认平铺暴露全部候选方案（Y 与 1–3），非目标页禁用', () => {
    const draft = initialDraft(item, 2);
    expect(visibleActions(item, draft, true).map((a) => a.key)).toEqual(['y', '1', '2']);
    expect(visibleActions(item, draft, true)[0].label).toBe('是，给 3 分');
    expect(visibleActions({ ...item, score: null }, draft, true).map((a) => a.key)).toEqual(['1', '2']);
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
    expect(visibleActions(enriched, draft, true).map((a) => [a.key, a.decision])).toEqual([
      ['y', { candidateKey: 'primary' }],
      ['1', { candidateKey: 'alternate' }],
      ['2', { candidateKey: 'alternate_2' }],
      ['3', { candidateKey: 'alternate_3' }],
    ]);
    const open = draftReducer(draft, { mode: 'alternatives' });
    expect(visibleActions(enriched, open, true).map((a) => [a.key, a.decision])).toEqual([
      ['1', { candidateKey: 'alternate' }], ['2', { candidateKey: 'alternate_2' }],
      ['3', { candidateKey: 'alternate_3' }],
    ]);
    const fallback = { ...enriched, reviewCandidates: [] };
    expect(visibleActions(fallback, open, true).map((action) => action.decision)).toEqual([
      { choice: 'recheck' }, { patch: { score: 0 } },
    ]);
    expect(visibleActions({ ...fallback, recheck: null }, open, true).map((a) => a.decision))
      .toEqual([{ patch: { score: 4 } }, { patch: { score: 0 } }]);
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
});

// @regression HB-REG-REAL-E2E-20261229
it('复核执行原因转为中文，初审缺分时按首选方案保留读数与判分依据', () => {
  for (const code of ['recheck_mode_off', 'budget_exceeded', 'timeout', 'rate_limited', 'single_regrade', 'pages_unavailable', 'unknown_code']) {
    expect(technicalReason(code)).toMatch(/[一-龥]/);
    expect(technicalReason(code)).not.toContain(code);
  }
  const task: ReviewResult = { ...item, score: null, verdict: 'review', reviewCandidates: [
    { key: 'alternate', label: '独立复核', reading: 'x=-1', earnedScore: 4, outcome: 'correct', rationale: '过程正确' },
    { key: 'alternate_2', label: '部分给分', reading: 'x=1', earnedScore: 2, outcome: 'partial', rationale: '仅列式正确' },
  ] };
  const draft = initialDraft(task, 1);
  expect(visibleActions(task, draft, true)[0]).toMatchObject({ label: '是，按方案 A 给 4 分', decision: { candidateKey: 'alternate' } });
  const [alternative] = visibleActions(task, { ...draft, mode: 'alternatives' }, true);
  expect(alternative.label).toContain('x=1');
  expect(alternative.label).toContain('仅列式正确');
  expect(alternative.decision).toEqual({ candidateKey: 'alternate_2' });
});

// @regression HB-REG-REAL-E2E-20261229
it('原卷定位优先保留真实手写区，过滤重叠辅助图框、题干窄条与估算兜底框', () => {
  const zhang = resolveStageFocusBoxes({
    page: 1,
    pages: [1],
    anchorY: 178,
    answerRegions: [
      { page: 1, kind: 'work', bbox: [35, 430, 950, 965] },
      { page: 1, kind: 'annotated_figure', bbox: [155, 330, 650, 590] },
    ],
  }, 1, 1);
  expect(zhang.boxes).toEqual([[35, 430, 950, 965]]);

  const stemPlusWork = [
    { page: 1, kind: 'work' as const, bbox: [129, 526, 716, 547] as [number, number, number, number], regionIndex: 0 },
    { page: 1, kind: 'work' as const, bbox: [13, 755, 516, 981] as [number, number, number, number], regionIndex: 1 },
  ];
  expect(pickPrimaryPageRegion(stemPlusWork, 1)?.regionIndex).toBe(1);
  expect(resolveStageFocusBoxes({ page: 1, pages: [1], anchorY: 533, answerRegions: stemPlusWork }, 1, 1).boxes)
    .toEqual([[13, 755, 516, 981]]);

  const fallbackOnly = resolveStageFocusBoxes({
    page: 1,
    pages: [1],
    anchorY: 545,
    answerRegions: [{ page: 1, kind: 'work', source: 'anchor_fallback', bbox: [40, 493, 960, 597] }],
  }, 1, 1);
  expect(fallbackOnly.boxes).toEqual([]);
  expect(fallbackOnly.fallbackAnchorY).toBe(545);
});

// @invariant HB-INV-REVIEW-CANDIDATES
it('单一存疑小问候选卡直接展示对应小问结论并剥离模板套话与重复芯片', () => {
  const partBase = { studentAnswerLatex: '', studentSteps: [] as string[], stepScores: [], errorTag: null, comment: '' };
  const list: ReviewCandidate[] = [
    {
      key: 'primary', label: '小问 (2)② 保持半对', reading: 'k', outcome: 'partial', earnedScore: 0, rationale: '',
      partScores: [
        { ...partBase, partNo: '(1)', verdict: 'correct', score: 0, maxScore: 0 },
        { ...partBase, partNo: '(2)①', verdict: 'correct', score: 0, maxScore: 0 },
        { ...partBase, partNo: '(2)②', verdict: 'partial', score: 0, maxScore: 0 },
      ],
    },
    {
      key: 'alternate_2', label: '小问 (2)② 判正确', reading: 'k', outcome: 'correct', earnedScore: 0,
      rationale: '小问 (2)②按达标判对，其余已定小问保持原判。',
      partScores: [
        { ...partBase, partNo: '(1)', verdict: 'correct', score: 0, maxScore: 0 },
        { ...partBase, partNo: '(2)①', verdict: 'correct', score: 0, maxScore: 0 },
        { ...partBase, partNo: '(2)②', verdict: 'correct', score: 0, maxScore: 0 },
      ],
    },
    {
      key: 'alternate_3', label: '小问 (2)② 判错误', reading: 'k', outcome: 'partial', earnedScore: 0,
      rationale: '小问 (2)②按依据不足不给分，其余已定小问保持原判。',
      partScores: [
        { ...partBase, partNo: '(1)', verdict: 'correct', score: 0, maxScore: 0 },
        { ...partBase, partNo: '(2)①', verdict: 'correct', score: 0, maxScore: 0 },
        { ...partBase, partNo: '(2)②', verdict: 'wrong', score: 0, maxScore: 0 },
      ],
    },
  ];
  const models = list.map((opt, idx) => buildCandidateCardModel(opt, idx, 0, list));
  expect(models.map((m) => [m.scoreText, m.tone, m.chips.length, m.rationale])).toEqual([
    ['(2)② △ 半对', 'partial', 0, undefined],
    ['(2)② ✓ 正确', 'correct', 0, undefined],
    ['(2)② ✕ 错误', 'wrong', 0, undefined],
  ]);
});
