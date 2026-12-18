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

    // Review 1B P0-3 adversarial regression cases: must NEVER strip real math/physics conditions
    const review1bCases = [
      '求电路总电阻（图中给出了 A、B 两个电阻的阻值分别为 $R_A=2\\Omega, R_B=4\\Omega$）。',
      '计算阴影部分面积（如图给出 A、B、C 三点共线且 $AB=6, BC=4$）。',
      '求面积（图中给出四个正方形边长均为 $2\\text{cm}$）。',
      '比较溶解度（下图展示了 A、B 两种固体的溶解度曲线，其中 $t_1=20^\\circ\\text{C}$）。',
      '选出正确选项（选项见图，且取 $g=10\\text{m/s}^2$）。',
    ];
    for (const c of review1bCases) {
      expect(stripStemStageDirection(c)).toBe(c);
    }

    // Pure visual stage directions without math conditions are still stripped
    expect(
      stripStemStageDirection('下列图形中，是轴对称图形的是（ ）（图中给出 A、B、C、D 四幅圆形图案。）'),
    ).toBe('下列图形中，是轴对称图形的是（ ）');
    expect(stripStemStageDirection('请选择正确图像（各选项图形如图所示）')).toBe('请选择正确图像');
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

  it('preserves unprefixed variables, bare letters without figures, ratios, point pairs, and parenthesized expressions (Review 1B P0-1)', () => {
    // Unprefixed variables without figure
    const vars = normalizeChoiceOptions({
      kind: 'choice',
      stemLatex: '下列哪个未知数系数最大？',
      optionsJson: ['x', 'y', 'z', 'w'],
      hasFigure: false,
    });
    expect(vars.optionLayout).toBe('auto');
    expect(vars.optionsJson).toEqual(['A. x', 'B. y', 'C. z', 'D. w']);

    // Unprefixed point/segment letters WITH figure must NOT collapse to in_stem_figure
    const points = normalizeChoiceOptions({
      kind: 'choice',
      stemLatex: '如图，哪个点在圆上？',
      optionsJson: ['P', 'Q', 'R', 'S'],
      hasFigure: true,
    });
    expect(points.optionLayout).toBe('auto');
    expect(points.optionsJson).toEqual(['A. P', 'B. Q', 'C. R', 'D. S']);

    const lowerVarsWithFig = normalizeChoiceOptions({
      kind: 'choice',
      stemLatex: '如图，哪条线段最短？',
      optionsJson: ['a', 'b', 'c', 'd'],
      hasFigure: true,
    });
    expect(lowerVarsWithFig.optionLayout).toBe('auto');
    expect(lowerVarsWithFig.optionsJson).toEqual(['A. a', 'B. b', 'C. c', 'D. d']);

    // Bare A/B/C/D without figure (e.g. physics unit symbols) must be preserved
    const bareNoFig = normalizeChoiceOptions({
      kind: 'choice',
      stemLatex: '电流单位安培的符号是',
      optionsJson: ['A', 'B', 'C', 'D'],
      hasFigure: false,
    });
    expect(bareNoFig.optionLayout).toBe('auto');
    expect(bareNoFig.optionsJson).toEqual(['A. A', 'B. B', 'C. C', 'D. D']);

    // Ratios
    const ratios = normalizeChoiceOptions({
      kind: 'choice',
      stemLatex: '下列比例正确的是',
      optionsJson: ['x:y=1:2', 'x:y=2:1', 'a:b=3:4', 'm:n=1:1'],
    });
    expect(ratios.optionsJson).toEqual(['A. x:y=1:2', 'B. x:y=2:1', 'C. a:b=3:4', 'D. m:n=1:1']);

    const upperRatios = normalizeChoiceOptions({
      kind: 'choice',
      stemLatex: '下列线段比正确的是',
      optionsJson: ['A:B=1:2', 'B:C=2:1', 'C:D=3:4', 'D:A=1:1'],
    });
    expect(upperRatios.optionsJson).toEqual([
      'A. A:B=1:2',
      'B. B:C=2:1',
      'C. C:D=3:4',
      'D. D:A=1:1',
    ]);

    // Point pairs
    const pointPairs = normalizeChoiceOptions({
      kind: 'choice',
      stemLatex: '哪两点共线？',
      optionsJson: ['A、B', 'B、C', 'C、D', 'A、D'],
    });
    expect(pointPairs.optionsJson).toEqual(['A. A、B', 'B. B、C', 'C. C、D', 'D. A、D']);

    // Parenthesized math expressions
    const parens = normalizeChoiceOptions({
      kind: 'choice',
      stemLatex: '化简结果为',
      optionsJson: ['(x)+1', '(y)-1', '(a)+b', '(c)-d'],
    });
    expect(parens.optionsJson).toEqual(['A. (x)+1', 'B. (y)-1', 'C. (a)+b', 'D. (c)-d']);

    const upperParens = normalizeChoiceOptions({
      kind: 'choice',
      stemLatex: '矩阵表达式为',
      optionsJson: ['(A)+1', '(B)-1', '(C)+2', '(D)-2'],
    });
    expect(upperParens.optionsJson).toEqual(['A. (A)+1', 'B. (B)-1', 'C. (C)+2', 'D. (D)-2']);

    // Non-choice clears both option arrays cleanly and does not strip stage directions
    const written = normalizeChoiceOptions({
      kind: 'written',
      stemLatex: '解答题（选项见图）',
      optionsJson: ['A. 1'],
      structuredOptions: [{ key: 'A', contentLatex: '1', figureSvg: null, figureImageKey: null }],
      hasFigure: true,
    });
    expect(written.stemLatex).toBe('解答题（选项见图）');
    expect(written.optionsJson).toEqual([]);
    expect(written.structuredOptions).toEqual([]);
    expect(written.optionLayout).toBe('auto');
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

    // Unicode superscript / subscript must NEVER collide after NFKC (Review 1B P0-5)
    const fpSup = computeQuestionFingerprint({ kind: 'written', stemLatex: '求 x² + 1 的最小值' });
    const fpSub = computeQuestionFingerprint({ kind: 'written', stemLatex: '求 x₂ + 1 的最小值' });
    const fpPlain = computeQuestionFingerprint({ kind: 'written', stemLatex: '求 x2 + 1 的最小值' });
    expect(new Set([fpSup, fpSub, fpPlain]).size).toBe(3);

    expect(
      computeQuestionFingerprint({ kind: 'written', stemLatex: '计算 2³ 的值' }),
    ).not.toBe(computeQuestionFingerprint({ kind: 'written', stemLatex: '计算 23 的值' }));

    expect(
      computeQuestionFingerprint({ kind: 'written', stemLatex: '化简 x⁻²' }),
    ).not.toBe(computeQuestionFingerprint({ kind: 'written', stemLatex: '化简 x-2' }));

    // Composite part kind, structuredOptions, and figureSvg affect fingerprint
    const compOptA = computeQuestionFingerprint({
      kind: 'written',
      stemLatex: '复合题母题',
      parts: [
        {
          partNo: '(1)',
          kind: 'choice',
          stemLatex: '请选择',
          structuredOptions: [{ key: 'A', contentLatex: '$x>0$', figureSvg: null, figureImageKey: null }],
        },
      ],
    });
    const compOptB = computeQuestionFingerprint({
      kind: 'written',
      stemLatex: '复合题母题',
      parts: [
        {
          partNo: '(1)',
          kind: 'choice',
          stemLatex: '请选择',
          structuredOptions: [{ key: 'A', contentLatex: '$x<0$', figureSvg: null, figureImageKey: null }],
        },
      ],
    });
    expect(compOptA).not.toBe(compOptB);

    const optSvgA = computeQuestionFingerprint({
      kind: 'choice',
      stemLatex: '选图形',
      structuredOptions: [{ key: 'A', contentLatex: '', figureSvg: '<svg><circle r="5"/></svg>', figureImageKey: null }],
    });
    const optSvgB = computeQuestionFingerprint({
      kind: 'choice',
      stemLatex: '选图形',
      structuredOptions: [{ key: 'A', contentLatex: '', figureSvg: '<svg><rect width="5" height="5"/></svg>', figureImageKey: null }],
    });
    expect(optSvgA).not.toBe(optSvgB);

    // [Backend P1-2] Raster option figureImageKey uses stable '#img' marker (ignoring random UUIDs)
    const optImg1 = computeQuestionFingerprint({
      kind: 'choice',
      stemLatex: '下列图标中是中心对称图形的是（ ）',
      structuredOptions: [
        { key: 'A', contentLatex: 'DeepSeek', figureSvg: null, figureImageKey: 'questions/q1/figures/opt-A-uuid1.jpg' },
        { key: 'B', contentLatex: 'ChatGPT', figureSvg: null, figureImageKey: 'questions/q1/figures/opt-B-uuid1.jpg' },
      ],
    });
    const optImg2 = computeQuestionFingerprint({
      kind: 'choice',
      stemLatex: '下列图标中是中心对称图形的是（ ）',
      structuredOptions: [
        { key: 'A', contentLatex: 'DeepSeek', figureSvg: null, figureImageKey: 'questions/q2/figures/opt-A-uuid2.jpg' },
        { key: 'B', contentLatex: 'ChatGPT', figureSvg: null, figureImageKey: 'questions/q2/figures/opt-B-uuid2.jpg' },
      ],
    });
    const optNoImg = computeQuestionFingerprint({
      kind: 'choice',
      stemLatex: '下列图标中是中心对称图形的是（ ）',
      structuredOptions: [
        { key: 'A', contentLatex: 'DeepSeek', figureSvg: null, figureImageKey: null },
        { key: 'B', contentLatex: 'ChatGPT', figureSvg: null, figureImageKey: null },
      ],
    });
    expect(optImg1).toBe(optImg2);
    expect(optImg1).not.toBe(optNoImg);
  });

  it('aligns normalizeChoiceOptions with pi-grader across 6 canonical edge cases (Backend P2-1)', () => {
    // 1. Pure figure options with in_stem_figure -> inline-4
    const pureFig = normalizeChoiceOptions({
      kind: 'choice',
      stemLatex: '选出轴对称图形',
      optionLayout: 'in_stem_figure',
      hasFigure: true,
      structuredOptions: [
        { key: 'a', contentLatex: '', figure_bbox: [10, 10, 100, 100] },
        { key: 'b', contentLatex: '', figure_bbox: [110, 10, 200, 100] },
      ],
    });
    expect(pureFig.optionLayout).toBe('inline-4');
    expect(pureFig.structuredOptions.map((o) => o.key)).toEqual(['A', 'B']);

    // 2. Long text + figure with in_stem_figure -> grid-2 (while explicit auto preserves auto)
    const longFig = normalizeChoiceOptions({
      kind: 'choice',
      stemLatex: '选出正确图像',
      optionLayout: 'in_stem_figure',
      structuredOptions: [
        { key: 'A', contentLatex: '这是一段很长的选项描述文字超过十二个字符', figureImageKey: 'questions/q1/figures/opt-A.jpg' },
        { key: 'B', contentLatex: '短', figureImageKey: 'questions/q1/figures/opt-B.jpg' },
      ],
    });
    expect(longFig.optionLayout).toBe('grid-2');

    // 3. Shell Chinese labels ('见图'/'如图') + stem figure -> in_stem_figure
    const shellCn = normalizeChoiceOptions({
      kind: 'choice',
      stemLatex: '选图',
      hasFigure: true,
      structuredOptions: [
        { key: 'A', contentLatex: '见图' },
        { key: 'B', contentLatex: '如图' },
      ],
    });
    expect(shellCn.optionLayout).toBe('in_stem_figure');
    expect(shellCn.optionsJson).toEqual([]);

    // 4. False in_stem_figure with real text -> list
    const falseInStem = normalizeChoiceOptions({
      kind: 'choice',
      stemLatex: '选数值',
      optionLayout: 'in_stem_figure',
      optionsJson: ['A. 1', 'B. 2'],
      hasFigure: true,
    });
    expect(falseInStem.optionLayout).toBe('list');

    // 5. Invalid <script> SVG rejected and does not count as option figure
    const badSvg = normalizeChoiceOptions({
      kind: 'choice',
      stemLatex: '选图',
      hasFigure: true,
      structuredOptions: [
        { key: 'a', contentLatex: '', figureSvg: '<script>alert(1)</script>' },
        { key: 'b', contentLatex: '', figureSvg: null },
      ],
    });
    expect(badSvg.optionLayout).toBe('in_stem_figure');
    expect(badSvg.structuredOptions[0].figureSvg).toBeNull();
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
    expect(
      updatePoolQuestionInput.safeParse({
        editMode: 'errata',
        rebindPaperItemId: 'pi-1',
        stemLatex: '不允许 errata 带 rebindPaperItemId',
      }).success,
    ).toBe(false);
    expect(
      updatePoolQuestionInput.safeParse({
        editMode: 'fork_variant',
        rebindPaperItemId: 'pi-1',
        stemLatex: '允许 fork_variant 带 rebindPaperItemId',
      }).success,
    ).toBe(true);
    expect(updatePoolQuestionInput.parse({ stemLatex: '新题干' }).editMode).toBe('errata');
    expect(
      assemblePaperInput.parse({
        title: '组卷',
        items: [{ questionId: 'q-1' }],
      }).items,
    ).toHaveLength(1);
  });

  it('never collapses options carrying figureBbox / figureImageKey / figureSvg into in_stem_figure', () => {
    // Pure graphic options (empty contentLatex) with figureBbox must stay independent options
    const withBbox = normalizeChoiceOptions({
      kind: 'choice',
      stemLatex: '下列四个图形中，是中心对称图形的是（ ）',
      optionLayout: 'in_stem_figure',
      hasFigure: true,
      structuredOptions: [
        { key: 'A', contentLatex: '', figureBbox: [50, 200, 220, 380] },
        { key: 'B', contentLatex: '', figureBbox: [260, 200, 440, 380] },
        { key: 'C', contentLatex: '', figureBbox: [490, 200, 670, 380] },
        { key: 'D', contentLatex: '', figureBbox: [720, 200, 910, 380] },
      ],
    });
    expect(withBbox.optionLayout).toBe('inline-4');
    expect(withBbox.structuredOptions).toHaveLength(4);
    expect(withBbox.optionsJson).toEqual(['A.', 'B.', 'C.', 'D.']);

    // Short icon labels (DeepSeek / ChatGPT / 文心一言 / 夸克) with figureImageKey keep inline-4
    const withIconKeys = normalizeChoiceOptions({
      kind: 'choice',
      stemLatex: '以下是四款常用的人工智能大模型的图标，其文字上方的图案是中心对称图形的是（ ）',
      optionLayout: 'inline-4',
      hasFigure: false,
      structuredOptions: [
        { key: 'A', contentLatex: 'DeepSeek', figureImageKey: 'questions/q1/figures/opt-A.jpg' },
        { key: 'B', contentLatex: 'ChatGPT', figureImageKey: 'questions/q1/figures/opt-B.jpg' },
        { key: 'C', contentLatex: '文心一言', figureImageKey: 'questions/q1/figures/opt-C.jpg' },
        { key: 'D', contentLatex: '夸克', figureImageKey: 'questions/q1/figures/opt-D.jpg' },
      ],
    });
    expect(withIconKeys.optionLayout).toBe('inline-4');
    expect(withIconKeys.structuredOptions.map((o) => o.figureImageKey)).toEqual([
      'questions/q1/figures/opt-A.jpg',
      'questions/q1/figures/opt-B.jpg',
      'questions/q1/figures/opt-C.jpg',
      'questions/q1/figures/opt-D.jpg',
    ]);
    expect(withIconKeys.optionsJson).toEqual(['A. DeepSeek', 'B. ChatGPT', 'C. 文心一言', 'D. 夸克']);
  });
});
