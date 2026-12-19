import { describe, expect, it } from 'vitest';
import { extractResultPositionWarning } from '@hongbi/schema';
import { composeGradingPrompt } from './prompts.js';
import { gradeSubmission } from './grading.js';
import {
  applyAnswerRegionGuardrails,
  areRegionsInSameColumn,
  auditSubmissionAnswerRegions,
  synthesizeClampedAnchorRegion,
} from './regionGuardrails.js';
import type { AuditableQuestionRegions } from './regionGuardrails.js';

describe('Issue #63 prompt hard constraints', () => {
  it('enforces system page index, [x1,y1,x2,y2] bbox order with question number coverage, and red/black ink conflict rule', () => {
    const prompt = composeGradingPrompt();
    // 1. 系统页序铁律（禁印刷页码）
    expect(prompt).toContain('学生原卷第 N 页');
    expect(prompt).toContain('严禁读取或抄录卷面页眉/页脚的印刷页码');
    // 2. 坐标格式与先定题界再框笔迹
    expect(prompt).toContain('[x1, y1, x2, y2]');
    expect(prompt).toContain('严禁颠倒为 [y1, x1, y2, x2]');
    expect(prompt).toContain('本题题号');
    expect(prompt).toContain('对应横线上的手写答案');
    expect(prompt).toContain('严禁向下漂移至下一题题干');
    // 3. 红黑笔冲突口径
    expect(prompt).toContain('红黑笔作答冲突规则');
    expect(prompt).toContain('严禁静默以红笔订正覆盖原始作答');
    expect(prompt).toContain('needs_review 设为 true');
    expect(prompt).toContain('黑笔原答');
    expect(prompt).toContain('红笔订正');
  });
});

describe('anchor_y fallback synthesis (no downward skew + neighbor clamping)', () => {
  it('generates symmetric compact window centered at anchorY without -35/+85 downward bias', () => {
    const reg = synthesizeClampedAnchorRegion({
      page: 2,
      anchorY: 300,
      isCompactObjective: true,
    });
    expect(reg.page).toBe(2);
    expect(reg.kind).toBe('work');
    expect(reg.source).toBe('anchor_fallback');
    const [, y1, , y2] = reg.bbox;
    expect(y1).toBe(264);
    expect(y2).toBe(336);
    expect((y1 + y2) / 2).toBe(300);
    expect(y2 - 300).toBe(300 - y1);
  });

  it('clamps fallback lower bound strictly above the next question top boundary on the same page', () => {
    const reg = synthesizeClampedAnchorRegion({
      page: 3,
      anchorY: 260,
      isCompactObjective: true,
      neighbors: [
        { topY: 160, bottomY: 225 },
        { topY: 285, bottomY: 345 },
      ],
    });
    const [, y1, , y2] = reg.bbox;
    expect(y2).toBeLessThan(285);
    expect(y1).toBeGreaterThanOrEqual(229);
    expect(y2 - y1).toBeGreaterThanOrEqual(24);
  });

  it('integrates neighbor clamping in gradeSubmission when Q12 falls back to anchor_y above Q13', async () => {
    const rows = await gradeSubmission({
      pages: [{ page: 3, data: 'aW1n' }],
      ask: async () => ({
        results: [
          {
            question_no: '12',
            page: 3,
            anchor_y: 260,
            verdict: 'correct',
            score: 3,
            max_score: 3,
            student_answer_latex: '100^\\circ',
            comment: '正确',
          },
          {
            question_no: '13',
            page: 3,
            anchor_y: 315,
            answer_regions: [{ page: 3, bbox: [40, 285, 960, 345], kind: 'work' }],
            verdict: 'correct',
            score: 3,
            max_score: 3,
            student_answer_latex: '5',
            comment: '正确',
          },
        ],
      }),
    });
    const q12 = rows.find((r) => r.questionNo === '12')!;
    const q13 = rows.find((r) => r.questionNo === '13')!;
    expect(q12.answerRegions).toHaveLength(1);
    expect(q12.answerRegions![0].source).toBe('anchor_fallback');
    expect(q12.answerRegions![0].bbox[3]).toBeLessThan(q13.answerRegions![0].bbox[1]);
    expect(extractResultPositionWarning(q12)).toContain('估算生成');
    // 评分原封不动
    expect(q12.score).toBe(3);
    expect(q12.verdict).toBe('correct');
  });
});

describe('auditSubmissionAnswerRegions & applyAnswerRegionGuardrails', () => {
  it('detects Issue #63 consecutive fill-in-the-blank overlap/shift (Q12->Q13, Q13->Q14) while preserving scores', () => {
    const rows: AuditableQuestionRegions[] = [
      {
        questionNo: '11',
        page: 3,
        pages: [3],
        anchorY: 160,
        answerRegions: [{ page: 3, bbox: [40, 120, 960, 200] as [number, number, number, number], kind: 'work' as const }],
        verdict: 'correct' as const,
        score: 3,
        maxScore: 3,
        status: 'ok' as const,
      },
      {
        // Q12 读对 100° 但框落进 Q13
        questionNo: '12',
        page: 3,
        pages: [3],
        anchorY: 360,
        answerRegions: [{ page: 3, bbox: [40, 320, 960, 400] as [number, number, number, number], kind: 'work' as const }],
        verdict: 'correct' as const,
        score: 3,
        maxScore: 3,
        status: 'ok' as const,
      },
      {
        // Q13 实际框与 Q12 高度重叠
        questionNo: '13',
        page: 3,
        pages: [3],
        anchorY: 365,
        answerRegions: [{ page: 3, bbox: [40, 325, 960, 405] as [number, number, number, number], kind: 'work' as const }],
        verdict: 'wrong' as const,
        score: 0,
        maxScore: 3,
        status: 'ok' as const,
      },
      {
        questionNo: '14',
        page: 3,
        pages: [3],
        anchorY: 480,
        answerRegions: [{ page: 3, bbox: [40, 440, 960, 520] as [number, number, number, number], kind: 'work' as const }],
        verdict: 'correct' as const,
        score: 3,
        maxScore: 3,
        status: 'ok' as const,
      },
    ];

    const findings = auditSubmissionAnswerRegions(rows);
    expect(findings.has('11')).toBe(false);
    expect(findings.has('14')).toBe(false);
    expect(findings.get('12')?.some((f) => f.code === 'overlap_same_page')).toBe(true);
    expect(findings.get('13')?.some((f) => f.code === 'overlap_same_page')).toBe(true);

    const audited = applyAnswerRegionGuardrails(rows);
    const q12 = audited.find((r) => r.questionNo === '12')!;
    const q13 = audited.find((r) => r.questionNo === '13')!;
    expect(q12.positionWarning).toContain('重叠');
    expect(q12.answerRegions?.[0].warning).toContain('重叠');
    // 严禁篡改原评分与对错状态
    expect(q12.score).toBe(3);
    expect(q12.verdict).toBe('correct');
    expect(q12.status).toBe('ok');
    expect(q13.score).toBe(0);
    expect(q13.verdict).toBe('wrong');
  });

  it('detects same-column vertical order inversion (Q12 below Q13)', () => {
    const rows = [
      {
        questionNo: '12',
        page: 2,
        pages: [2],
        anchorY: 500,
        answerRegions: [{ page: 2, bbox: [60, 460, 920, 540] as [number, number, number, number], kind: 'work' as const }],
        verdict: 'correct' as const,
        score: 3,
        maxScore: 3,
        status: 'ok' as const,
      },
      {
        questionNo: '13',
        page: 2,
        pages: [2],
        anchorY: 340,
        answerRegions: [{ page: 2, bbox: [60, 300, 920, 380] as [number, number, number, number], kind: 'work' as const }],
        verdict: 'correct' as const,
        score: 3,
        maxScore: 3,
        status: 'ok' as const,
      },
    ];

    const findings = auditSubmissionAnswerRegions(rows);
    expect(findings.get('12')?.some((f) => f.code === 'order_inversion_same_column')).toBe(true);
    expect(findings.get('13')?.some((f) => f.code === 'order_inversion_same_column')).toBe(true);
  });

  it('produces ZERO false positives on standard two-column math exam layouts (top-right Q5-Q8 vs bottom-left Q1-Q4)', () => {
    expect(areRegionsInSameColumn([40, 720, 470, 840], [530, 100, 960, 220])).toBe(false);

    const twoColRows = [
      // Left column Q1..Q4
      { questionNo: '1', page: 1, pages: [1], answerRegions: [{ page: 1, bbox: [40, 100, 470, 220] as [number, number, number, number], kind: 'work' as const }] },
      { questionNo: '2', page: 1, pages: [1], answerRegions: [{ page: 1, bbox: [40, 280, 470, 400] as [number, number, number, number], kind: 'work' as const }] },
      { questionNo: '3', page: 1, pages: [1], answerRegions: [{ page: 1, bbox: [40, 480, 470, 620] as [number, number, number, number], kind: 'work' as const }] },
      { questionNo: '4', page: 1, pages: [1], answerRegions: [{ page: 1, bbox: [40, 700, 470, 860] as [number, number, number, number], kind: 'work' as const }] },
      // Right column Q5..Q8 (Y restarts at top of page!)
      { questionNo: '5', page: 1, pages: [1], answerRegions: [{ page: 1, bbox: [530, 100, 960, 220] as [number, number, number, number], kind: 'work' as const }] },
      { questionNo: '6', page: 1, pages: [1], answerRegions: [{ page: 1, bbox: [530, 280, 960, 400] as [number, number, number, number], kind: 'work' as const }] },
      { questionNo: '7', page: 1, pages: [1], answerRegions: [{ page: 1, bbox: [530, 480, 960, 620] as [number, number, number, number], kind: 'work' as const }] },
      { questionNo: '8', page: 1, pages: [1], answerRegions: [{ page: 1, bbox: [530, 700, 960, 860] as [number, number, number, number], kind: 'work' as const }] },
    ];

    const findings = auditSubmissionAnswerRegions(twoColRows);
    expect(findings.size).toBe(0);
  });

  it('detects tiny fragment boxes and crowded anchor_fallback regions, while exempting same-parent subquestions', () => {
    const rows = [
      // 极小碎片框
      {
        questionNo: '10',
        page: 1,
        pages: [1],
        answerRegions: [{ page: 1, bbox: [500, 120, 535, 145] as [number, number, number, number], kind: 'work' as const }],
      },
      // 同页多题回退框紧邻挤占
      {
        questionNo: '11',
        page: 2,
        pages: [2],
        answerRegions: [{ page: 2, bbox: [40, 200, 960, 272] as [number, number, number, number], kind: 'work' as const, source: 'anchor_fallback' as const }],
      },
      {
        questionNo: '12',
        page: 2,
        pages: [2],
        answerRegions: [{ page: 2, bbox: [40, 276, 960, 348] as [number, number, number, number], kind: 'work' as const, source: 'anchor_fallback' as const }],
      },
      // 同母题扁平小问共享公共作答框：不误报
      {
        questionNo: '19(1)',
        page: 3,
        pages: [3],
        answerRegions: [{ page: 3, bbox: [50, 150, 920, 480] as [number, number, number, number], kind: 'work' as const }],
      },
      {
        questionNo: '19(2)',
        page: 3,
        pages: [3],
        answerRegions: [{ page: 3, bbox: [50, 150, 920, 480] as [number, number, number, number], kind: 'work' as const }],
      },
    ];

    const findings = auditSubmissionAnswerRegions(rows);
    expect(findings.get('10')?.some((f) => f.code === 'tiny_fragment')).toBe(true);
    expect(findings.get('11')?.some((f) => f.code === 'fallback_crowded')).toBe(true);
    expect(findings.get('12')?.some((f) => f.code === 'fallback_crowded')).toBe(true);
    expect(findings.has('19(1)')).toBe(false);
    expect(findings.has('19(2)')).toBe(false);
  });

  it('detects isolated cross-page page-number inversion (Q17=P4, Q18=P2, Q19=P4) while ignoring legitimate multi-page continuation', () => {
    const rows = [
      { questionNo: '17', page: 4, pages: [4], answerRegions: [{ page: 4, bbox: [40, 100, 960, 260] as [number, number, number, number], kind: 'work' as const }] },
      { questionNo: '18', page: 2, pages: [2], answerRegions: [{ page: 2, bbox: [40, 500, 960, 680] as [number, number, number, number], kind: 'work' as const }] },
      { questionNo: '19', page: 4, pages: [4], answerRegions: [{ page: 4, bbox: [40, 320, 960, 520] as [number, number, number, number], kind: 'work' as const }] },
      // Q20 正常跨页续答（P4 + P5），不应误报
      {
        questionNo: '20',
        page: 4,
        pages: [4, 5],
        answerRegions: [
          { page: 4, bbox: [40, 600, 960, 920] as [number, number, number, number], kind: 'work' as const },
          { page: 5, bbox: [40, 80, 960, 400] as [number, number, number, number], kind: 'work' as const },
        ],
      },
      { questionNo: '21', page: 5, pages: [5], answerRegions: [{ page: 5, bbox: [40, 460, 960, 820] as [number, number, number, number], kind: 'work' as const }] },
    ];

    const findings = auditSubmissionAnswerRegions(rows);
    expect(findings.get('18')?.some((f) => f.code === 'cross_page_jump')).toBe(true);
    expect(findings.has('17')).toBe(false);
    expect(findings.has('19')).toBe(false);
    expect(findings.has('20')).toBe(false);
    expect(findings.has('21')).toBe(false);
  });

  it('prevents dual-column false positives with anchor_fallback boxes, wide cross-midline boxes, and cross-column multi-box continuations (P1-5 & P2-5a)', async () => {
    // 1. 左栏微越中缝宽框 vs 右栏窄框：判定异栏
    expect(areRegionsInSameColumn([40, 700, 620, 840], [530, 100, 720, 180])).toBe(false);

    // 2. 双栏卷左栏底端 Q4 走回退框、右栏顶端 Q5 为窄框：零误报倒序
    const fallbackTwoCol = [
      {
        questionNo: '4',
        page: 1,
        pages: [1],
        answerRegions: [
          {
            page: 1,
            bbox: [40, 714, 960, 786] as [number, number, number, number],
            kind: 'work' as const,
            source: 'anchor_fallback' as const,
          },
        ],
      },
      {
        questionNo: '5',
        page: 1,
        pages: [1],
        answerRegions: [
          {
            page: 1,
            bbox: [530, 100, 960, 220] as [number, number, number, number],
            kind: 'work' as const,
          },
        ],
      },
    ];
    expect(auditSubmissionAnswerRegions(fallbackTwoCol).size).toBe(0);

    // 3. 双栏页中 Q2 回退框不被右栏 Q6 跨栏夹扁
    const gradedTwoCol = await gradeSubmission({
      pages: [{ page: 1, data: 'aW1n' }],
      ask: async () => ({
        results: [
          {
            question_no: '1',
            page: 1,
            answer_regions: [{ page: 1, bbox: [40, 80, 470, 200], kind: 'work' }],
            verdict: 'correct',
            score: 3,
            max_score: 3,
          },
          {
            question_no: '2',
            page: 1,
            anchor_y: 300,
            verdict: 'correct',
            score: 3,
            max_score: 3,
          },
          {
            question_no: '5',
            page: 1,
            answer_regions: [{ page: 1, bbox: [530, 180, 960, 285], kind: 'work' }],
            verdict: 'correct',
            score: 3,
            max_score: 3,
          },
          {
            question_no: '6',
            page: 1,
            answer_regions: [{ page: 1, bbox: [530, 315, 960, 430], kind: 'work' }],
            verdict: 'correct',
            score: 3,
            max_score: 3,
          },
        ],
      }),
    });
    const q2 = gradedTwoCol.find((r) => r.questionNo === '2')!;
    expect(q2.answerRegions![0].bbox).toEqual([40, 264, 960, 336]);
    expect(q2.positionWarning).toBeUndefined();

    // 4. 同页跨栏多框续写（Q4 从左栏底延续到右栏顶）不因盲目 union 误报倒序
    const crossColContinuation = [
      { questionNo: '3', page: 1, pages: [1], answerRegions: [{ page: 1, bbox: [40, 480, 470, 620] as [number, number, number, number], kind: 'work' as const }] },
      {
        questionNo: '4',
        page: 1,
        pages: [1],
        answerRegions: [
          { page: 1, bbox: [40, 700, 470, 880] as [number, number, number, number], kind: 'work' as const },
          { page: 1, bbox: [530, 80, 960, 200] as [number, number, number, number], kind: 'work' as const },
        ],
      },
      { questionNo: '5', page: 1, pages: [1], answerRegions: [{ page: 1, bbox: [530, 260, 960, 400] as [number, number, number, number], kind: 'work' as const }] },
    ];
    expect(auditSubmissionAnswerRegions(crossColContinuation).size).toBe(0);
  });

  it('produces identical order-independent non-overlapping fallback bboxes regardless of model output order (P1-6)', async () => {
    const q12Raw = {
      question_no: '12',
      page: 2,
      anchor_y: 260,
      verdict: 'correct' as const,
      score: 3,
      max_score: 3,
    };
    const q13Raw = {
      question_no: '13',
      page: 2,
      anchor_y: 300,
      verdict: 'correct' as const,
      score: 3,
      max_score: 3,
    };

    const forward = await gradeSubmission({
      pages: [{ page: 2, data: 'aW1n' }],
      ask: async () => ({ results: [q12Raw, q13Raw] }),
    });
    const reverse = await gradeSubmission({
      pages: [{ page: 2, data: 'aW1n' }],
      ask: async () => ({ results: [q13Raw, q12Raw] }),
    });

    const f12 = forward.find((r) => r.questionNo === '12')!.answerRegions![0].bbox;
    const f13 = forward.find((r) => r.questionNo === '13')!.answerRegions![0].bbox;
    const r12 = reverse.find((r) => r.questionNo === '12')!.answerRegions![0].bbox;
    const r13 = reverse.find((r) => r.questionNo === '13')!.answerRegions![0].bbox;

    expect(r12).toEqual(f12);
    expect(r13).toEqual(f13);
    expect(f12[3]).toBeLessThan(f13[1]);
  });

  it('handles trailing punctuation & pure Chinese question numbers, non-finite anchorY, and tight fill-in clamping (P2-1 & P2-4)', () => {
    // 1. 尾随标点题号 "12." / "13." 倒序检出
    const punctuated = [
      { questionNo: '12.', page: 1, pages: [1], answerRegions: [{ page: 1, bbox: [60, 460, 920, 540] as [number, number, number, number], kind: 'work' as const }] },
      { questionNo: '13.', page: 1, pages: [1], answerRegions: [{ page: 1, bbox: [60, 300, 920, 380] as [number, number, number, number], kind: 'work' as const }] },
    ];
    expect(auditSubmissionAnswerRegions(punctuated).get('12.')?.some((f) => f.code === 'order_inversion_same_column')).toBe(true);

    // 2. 纯中文大题号 "一" / "二" 倒序检出
    const chinese = [
      { questionNo: '一', page: 1, pages: [1], answerRegions: [{ page: 1, bbox: [60, 500, 920, 600] as [number, number, number, number], kind: 'work' as const }] },
      { questionNo: '二', page: 1, pages: [1], answerRegions: [{ page: 1, bbox: [60, 200, 920, 300] as [number, number, number, number], kind: 'work' as const }] },
    ];
    expect(auditSubmissionAnswerRegions(chinese).get('一')?.some((f) => f.code === 'order_inversion_same_column')).toBe(true);

    // 3. NaN anchorY 防御 + 紧邻填空行（topY = anchorY + 8）夹紧
    const safeNan = synthesizeClampedAnchorRegion({
      page: 1,
      anchorY: Number.NaN,
      isCompactObjective: true,
    });
    expect(safeNan.bbox.every((n) => Number.isFinite(n))).toBe(true);
    expect(safeNan.bbox[3] - safeNan.bbox[1]).toBeGreaterThan(10);

    const tightClamped = synthesizeClampedAnchorRegion({
      page: 1,
      anchorY: 260,
      isCompactObjective: true,
      neighbors: [{ topY: 268, bottomY: 320 }],
    });
    expect(tightClamped.bbox[3]).toBeLessThan(268);
    expect(tightClamped.bbox[3] - tightClamped.bbox[1]).toBeGreaterThanOrEqual(16);
  });
});
