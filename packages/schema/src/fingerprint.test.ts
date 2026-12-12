import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  alignCompositeMaxScore,
  assemblePaperInput,
  computeQuestionFingerprint,
  createPoolQuestionInput,
  diagramSpec,
  mistake,
  normalizeChoiceOptions,
  paper,
  paperItem,
  paperQuestion,
  poolQuestion,
  questionFields,
  questionInput,
  questionResult,
  scalePartScores,
  sha256Hex,
  stripStemStageDirection,
  updatePoolQuestionInput,
} from './index.js';

describe('sha256Hex pure-TS implementation', () => {
  it('matches Node crypto sha256 across empty, ASCII, CJK, and multi-block inputs', () => {
    const samples = [
      '',
      'abc',
      '已知 $x^2 - 3x + 2 = 0$，求所有实数根。',
      'A'.repeat(55),
      'A'.repeat(56),
      'A'.repeat(64),
      '数学几何图形选择题'.repeat(40),
    ];
    for (const s of samples) {
      const expected = createHash('sha256').update(s, 'utf8').digest('hex');
      expect(sha256Hex(s)).toBe(expected);
    }
  });
});

describe('stripStemStageDirection', () => {
  it('strips hallucinated visual stage directions at end of stem', () => {
    expect(stripStemStageDirection('下列图形中，是轴对称图形的是（ ）（图中给出 A、B、C、D 四个图形）')).toBe(
      '下列图形中，是轴对称图形的是（ ）',
    );
    expect(stripStemStageDirection('下列选项正确的是 (图中给出 A, B, C, D 四个电路图)')).toBe(
      '下列选项正确的是',
    );
    expect(stripStemStageDirection('观察下列图像，符合条件的是（如图给出四幅函数图像）。')).toBe(
      '观察下列图像，符合条件的是',
    );
    expect(stripStemStageDirection('判断哪一个三视图正确（选项见图）')).toBe('判断哪一个三视图正确');
  });

  it('preserves legitimate mathematical conditions in parentheses', () => {
    const cond1 = '在 $\\triangle ABC$ 中（如图，已知 $AB=AC$），求 $\\angle B$。';
    expect(stripStemStageDirection(cond1)).toBe(cond1);

    const cond2 = '已知四边形 $ABCD$（其中 A、B、C、D 按逆时针排列）';
    expect(stripStemStageDirection(cond2)).toBe(cond2);

    const cond3 = '若 $x > 0$（结果保留两位小数）';
    expect(stripStemStageDirection(cond3)).toBe(cond3);
  });
});

describe('normalizeChoiceOptions', () => {
  it('normalizes shell letters with figure to in_stem_figure and clears optionsJson', () => {
    const res1 = normalizeChoiceOptions({
      kind: 'choice',
      stemLatex: '下列图形中是中心对称图形的是（ ）（图中给出 A、B、C、D 四个图形）',
      optionsJson: ['A', 'B', 'C', 'D'],
      hasFigure: true,
    });
    expect(res1.stemLatex).toBe('下列图形中是中心对称图形的是（ ）');
    expect(res1.optionLayout).toBe('in_stem_figure');
    expect(res1.optionsJson).toEqual([]);
    expect(res1.structuredOptions).toEqual([
      { key: 'A', contentLatex: '', figureSvg: null, figureImageKey: null },
      { key: 'B', contentLatex: '', figureSvg: null, figureImageKey: null },
      { key: 'C', contentLatex: '', figureSvg: null, figureImageKey: null },
      { key: 'D', contentLatex: '', figureSvg: null, figureImageKey: null },
    ]);

    const res2 = normalizeChoiceOptions({
      kind: 'choice',
      stemLatex: '选择正确图像',
      optionsJson: ['A.', 'B.', 'C.', 'D.'],
      optionLayout: 'in_stem_figure',
    });
    expect(res2.optionLayout).toBe('in_stem_figure');
    expect(res2.optionsJson).toEqual([]);
    expect(res2.structuredOptions.map((o) => o.key)).toEqual(['A', 'B', 'C', 'D']);
  });

  it('bidirectionally syncs structuredOptions and optionsJson for text/formula choices', () => {
    const fromJson = normalizeChoiceOptions({
      kind: 'choice',
      stemLatex: '方程 $x^2=4$ 的解为',
      optionsJson: ['A. $x=2$', 'B、$x=-2$', '（C）$x=\\pm 2$', 'D: 无解'],
    });
    expect(fromJson.optionLayout).toBe('auto');
    expect(fromJson.structuredOptions).toEqual([
      { key: 'A', contentLatex: '$x=2$', figureSvg: null, figureImageKey: null },
      { key: 'B', contentLatex: '$x=-2$', figureSvg: null, figureImageKey: null },
      { key: 'C', contentLatex: '$x=\\pm 2$', figureSvg: null, figureImageKey: null },
      { key: 'D', contentLatex: '无解', figureSvg: null, figureImageKey: null },
    ]);
    expect(fromJson.optionsJson).toEqual(['A. $x=2$', 'B. $x=-2$', 'C. $x=\\pm 2$', 'D. 无解']);

    const fromStructured = normalizeChoiceOptions({
      kind: 'choice',
      stemLatex: '求值',
      structuredOptions: [
        { key: 'A', contentLatex: '1', figureSvg: null, figureImageKey: null },
        { key: 'B', contentLatex: '2', figureSvg: null, figureImageKey: null },
      ],
    });
    expect(fromStructured.optionsJson).toEqual(['A. 1', 'B. 2']);
  });
});

describe('computeQuestionFingerprint', () => {
  it('produces identical fingerprints for equivalent formatting, whitespace, and option representations', () => {
    const fp1 = computeQuestionFingerprint({
      kind: 'choice',
      stemLatex: '已知 $x + 1 \\leqslant 3$，求 $x$ 的取值范围。',
      optionsJson: ['A. $x \\leq 2$', 'B. $x \\geq 2$'],
    });
    const fp2 = computeQuestionFingerprint({
      kind: 'choice',
      stemLatex: '已知 x+1 ≤ 3, 求 x 的取值范围.',
      structuredOptions: [
        { key: 'A', contentLatex: 'x \\le 2', figureSvg: null, figureImageKey: null },
        { key: 'B', contentLatex: 'x \\ge 2', figureSvg: null, figureImageKey: null },
      ],
    });
    expect(fp1).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(fp1).toBe(fp2);
  });

  it('distinguishes variants that change numbers, decimals, signs, inequalities, or negation', () => {
    const base = computeQuestionFingerprint({
      kind: 'written',
      stemLatex: '解不等式 $2x + 1.5 \\le 5$。',
    });
    // Change digit
    expect(
      computeQuestionFingerprint({ kind: 'written', stemLatex: '解不等式 $3x + 1.5 \\le 5$。' }),
    ).not.toBe(base);
    // Change decimal
    expect(
      computeQuestionFingerprint({ kind: 'written', stemLatex: '解不等式 $2x + 1.6 \\le 5$。' }),
    ).not.toBe(base);
    // Change sign + to -
    expect(
      computeQuestionFingerprint({ kind: 'written', stemLatex: '解不等式 $2x - 1.5 \\le 5$。' }),
    ).not.toBe(base);
    // Change inequality \le to <
    expect(
      computeQuestionFingerprint({ kind: 'written', stemLatex: '解不等式 $2x + 1.5 < 5$。' }),
    ).not.toBe(base);
    // Change inequality \le to \ge
    expect(
      computeQuestionFingerprint({ kind: 'written', stemLatex: '解不等式 $2x + 1.5 \\ge 5$。' }),
    ).not.toBe(base);

    // Negation words must produce distinct fingerprints
    const negA = computeQuestionFingerprint({
      kind: 'choice',
      stemLatex: '下列图形不是轴对称图形的是（ ）',
    });
    const negB = computeQuestionFingerprint({
      kind: 'choice',
      stemLatex: '下列图形是轴对称图形的是（ ）',
    });
    expect(negA).not.toBe(negB);

    const setIn = computeQuestionFingerprint({ kind: 'fill', stemLatex: '若 $x \\in A$ 且 $x \\neq 0$' });
    const setNotIn = computeQuestionFingerprint({ kind: 'fill', stemLatex: '若 $x \\notin A$ 且 $x \\neq 0$' });
    expect(setIn).not.toBe(setNotIn);

    // Composite parts differences
    const partsA = computeQuestionFingerprint({
      kind: 'written',
      stemLatex: '已知函数 $f(x)=x^2$',
      parts: [
        { partNo: '(1)', stemLatex: '求 $f(1)$' },
        { partNo: '(2)', stemLatex: '求 $f(2)$' },
      ],
    });
    const partsB = computeQuestionFingerprint({
      kind: 'written',
      stemLatex: '已知函数 $f(x)=x^2$',
      parts: [
        { partNo: '(1)', stemLatex: '求 $f(1)$' },
        { partNo: '(2)', stemLatex: '求 $f(3)$' },
      ],
    });
    expect(partsA).not.toBe(partsB);
  });
});

describe('PR1 domain schemas & backward compatibility', () => {
  const at = '2026-04-12T00:00:00.000Z';

  it('validates poolQuestion, paperItem, composite parts uniqueness, and score helpers', () => {
    const pq = poolQuestion.parse({
      id: 'q-1',
      ownerId: 'u-1',
      stemLatex: '已知二次函数 $y=x^2-2x$',
      defaultMaxScore: 10,
      parts: [
        { id: 'p-1', partNo: '(1)', maxScore: 4, stemLatex: '求顶点坐标' },
        { id: 'p-2', partNo: '(2)', maxScore: 6, stemLatex: '求与 x 轴交点' },
      ],
      createdAt: at,
      updatedAt: at,
    });
    expect(pq.poolStatus).toBe('verified');
    expect(pq.parts).toHaveLength(2);
    expect(alignCompositeMaxScore(pq.parts, pq.defaultMaxScore)).toBe(10);
    expect(scalePartScores(pq.parts, 15)).toEqual({ 'p-1': 6, 'p-2': 9 });

    // Duplicate part ID rejected
    expect(
      poolQuestion.safeParse({
        id: 'q-dup-id',
        ownerId: 'u-1',
        stemLatex: '母题',
        parts: [
          { id: 'p-1', partNo: '(1)', maxScore: 4, stemLatex: '小问1' },
          { id: 'p-1', partNo: '(2)', maxScore: 6, stemLatex: '小问2' },
        ],
        createdAt: at,
        updatedAt: at,
      }).success,
    ).toBe(false);

    // Duplicate normalized partNo rejected (e.g., ① vs (1))
    expect(
      poolQuestion.safeParse({
        id: 'q-dup-no',
        ownerId: 'u-1',
        stemLatex: '母题',
        parts: [
          { id: 'p-1', partNo: '①', maxScore: 4, stemLatex: '小问1' },
          { id: 'p-2', partNo: '(1)', maxScore: 6, stemLatex: '小问2' },
        ],
        createdAt: at,
        updatedAt: at,
      }).success,
    ).toBe(false);

    const pi = paperItem.parse({
      id: 'pi-1',
      paperId: 'paper-1',
      questionId: 'q-1',
      ownerId: 'u-1',
      orderIndex: 0,
      no: '21',
      maxScore: 12,
      createdAt: at,
      updatedAt: at,
    });
    expect(pi.partScoresOverride).toBeNull();
    expect(pi.rubricOverride).toBeNull();

    // Oversized diagramSpec rejected
    expect(diagramSpec.safeParse({ blob: 'x'.repeat(33_000) }).success).toBe(false);

    // Assembled paper can have empty sourceFiles
    const assembledPaper = paper.parse({
      id: 'paper-asm',
      ownerId: 'u-1',
      title: '零拷贝组卷',
      sourceFiles: [],
      status: 'done',
      createdAt: at,
      updatedAt: at,
    });
    expect(assembledPaper.sourceFiles).toEqual([]);
  });

  it('keeps existing entities and partial patches 100% backward compatible', () => {
    // questionFields.partial().strict() must NOT inject defaults for omitted fields
    const patch = questionFields.partial().strict().parse({ stemLatex: '新题干' });
    expect(patch).toEqual({ stemLatex: '新题干' });

    const qi = questionInput.parse({ no: '1', stemLatex: '解方程' });
    expect(qi.structuredOptions).toEqual([]);
    expect(qi.optionLayout).toBe('auto');
    expect(qi.parts).toEqual([]);
    expect(qi.answerSource).toBe('none');
    expect(qi.figureKind).toBe('none');
    expect(qi.diagramSpec).toBeNull();

    const pq = paperQuestion.parse({
      id: 'pq-1',
      paperId: 'p-1',
      ownerId: 'u-1',
      orderIndex: 0,
      no: '1',
      stemLatex: '解方程',
      createdAt: at,
      updatedAt: at,
    });
    expect(pq.questionId).toBeNull();
    expect(pq.parts).toEqual([]);

    const qr = questionResult.parse({
      id: 'qr-1',
      submissionId: 's-1',
      orderIndex: 0,
      questionNo: '1',
      verdict: 'wrong',
      score: 0,
      maxScore: 5,
      status: 'ok',
      updatedAt: at,
    });
    expect(qr.questionId).toBeNull();
    expect(qr.paperItemId).toBeNull();
    expect(qr.selectedOption).toBeNull();
    expect(qr.answerRegions).toEqual([]);
    expect(qr.answerSliceKey).toBeNull();
    expect(qr.partResults).toEqual([]);

    const m = mistake.parse({
      id: 'm-1',
      ownerId: 'u-1',
      title: '错题',
      stemLatex: '题干',
      createdAt: at,
      updatedAt: at,
    });
    expect(m.questionId).toBeNull();
    expect(m.attemptCount).toBe(1);
    expect(m.historyResultIds).toEqual([]);

    expect(createPoolQuestionInput.parse({ stemLatex: '题干' }).poolStatus).toBe('verified');
    expect(updatePoolQuestionInput.safeParse({ editMode: 'errata' }).success).toBe(false);
    expect(updatePoolQuestionInput.parse({ stemLatex: '新题干' }).editMode).toBe('errata');
    expect(
      assemblePaperInput.parse({
        title: '组卷',
        items: [{ questionId: 'q-1' }],
      }).items,
    ).toHaveLength(1);
  });
});
