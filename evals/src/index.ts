import { normalizeQuestionNo, questionResult, verdict, z } from '@hongbi/schema';
import type { GradedQuestion } from '@hongbi/pi-grader';
const local = z.string().regex(/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)?$/);
export const split = z.enum(['dev', 'holdout']);
export const manifest = z
  .object({
    version: z.string().min(1),
    dataset_kind: z.enum(['synthetic', 'real']).default('synthetic'),
    exams: z
      .array(z.object({ id: local, submissions: z.array(z.object({ id: local, split })).min(1) }))
      .min(1),
  })
  .refine(
    (m) =>
      new Set(m.exams.map((e) => e.id)).size === m.exams.length &&
      m.exams.every((e) => new Set(e.submissions.map((s) => s.id)).size === e.submissions.length),
  );
const truth = z
  .object({
    no: z.string().min(1),
    verdict_truth: verdict.exclude(['review']),
    earned_truth: z.number().nonnegative(),
    max_score: z.number().positive(),
    student_answer_truth: z.string(),
    must_review: z.boolean(),
  })
  .refine((t) => t.earned_truth <= t.max_score);
export const groundTruth = z
  .object({ submission_id: local, split, questions: z.array(truth).min(1) })
  .refine((t) => new Set(t.questions.map((q) => normalizeQuestionNo(q.no))).size === t.questions.length);
export type Truth = z.output<typeof groundTruth>;
export const prediction = questionResult
  .pick({
    aiMeta: true,
    questionNo: true,
    page: true,
    pages: true,
    anchorY: true,
    verdict: true,
    score: true,
    maxScore: true,
    studentAnswerLatex: true,
    studentSteps: true,
    stepScores: true,
    stepScoresOverridden: true,
    errorTag: true,
    comment: true,
    wrongExcerptLatex: true,
    recheck: true,
  })
  .extend({
    status: z.enum(['ok', 'needs_review']),
    primaryStatus: z.enum(['ok', 'needs_review']).optional(),
  });
export type EvalPrediction = GradedQuestion & { primaryStatus?: 'ok' | 'needs_review' };
export interface Sample {
  truth: Truth;
  predictions: EvalPrediction[];
  durationMs: number;
}
export interface EvalMetrics {
  questionRecall: number | null;
  extra: number;
  duplicate: number;
  transcriptAccuracy: number | null;
  coverage: number | null;
  selectiveAccuracy: number | null;
  exactScoreAccuracy: number | null;
  scoreMae: number | null;
  mustReviewRecall: number | null;
  stepChainCoverage: number | null;
  recheckTriggered: number;
  recheckDisagreed: number;
  recheckCaughtErrors: number;
  recheckFlaggedMustReview: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  avgDurationMs: number | null;
}
export function evaluate(samples: Sample[]) {
  let count = 0,
    matched = 0,
    extra = 0,
    duplicate = 0,
    graded = 0,
    correct = 0,
    exactScore = 0,
    error = 0,
    reads = 0,
    needed = 0,
    flagged = 0,
    stepCovered = 0,
    recheckTriggered = 0,
    recheckDisagreed = 0,
    recheckCaughtErrors = 0,
    recheckFlaggedMustReview = 0,
    totalInputTokens = 0,
    totalOutputTokens = 0,
    totalCostUsd = 0,
    totalDurationMs = 0;
  const seenCalls = new Set<string>();
  const outcome: Record<string, 'ok' | 'bad'> = {};
  for (const s of samples) {
    totalDurationMs += s.durationMs;
    const rows = new Map<string, EvalPrediction>(),
      expected = new Set(s.truth.questions.map((q) => normalizeQuestionNo(q.no)));
    for (const p of s.predictions) {
      const key = normalizeQuestionNo(p.questionNo);
      if (rows.has(key)) duplicate++;
      else rows.set(key, p);
      if (!expected.has(key)) extra++;
      if (p.aiMeta) {
        const entries = [
          {
            key: p.aiMeta.callId
              ? `id:${p.aiMeta.callId}`
              : `legacy:${s.truth.submission_id}:${p.aiMeta.model}:${p.aiMeta.durationMs}:${p.aiMeta.inputTokens}:${p.aiMeta.outputTokens}`,
            inputTokens: p.aiMeta.inputTokens,
            outputTokens: p.aiMeta.outputTokens,
            costUsd: p.aiMeta.costUsd ?? 0,
          },
          ...(p.aiMeta.extraCalls ?? []).map((ex) => ({
            key: `id:${ex.callId}`,
            inputTokens: ex.inputTokens,
            outputTokens: ex.outputTokens,
            costUsd: ex.costUsd ?? 0,
          })),
        ];
        for (const e of entries) {
          if (seenCalls.has(e.key)) continue;
          seenCalls.add(e.key);
          totalInputTokens += e.inputTokens;
          totalOutputTokens += e.outputTokens;
          totalCostUsd += e.costUsd;
        }
      }
    }
    for (const q of s.truth.questions) {
      const p = rows.get(normalizeQuestionNo(q.no));
      count++;
      if (q.must_review) needed++;
      if (p) {
        matched++;
        if ((p.studentSteps?.length ?? 0) > 0 || (p.stepScores?.length ?? 0) > 0) stepCovered++;
        if (p.recheck) {
          recheckTriggered++;
          if (!p.recheck.agreed) {
            recheckDisagreed++;
            // 主审给出了非空确定判分但实际失准，且复核建议命中真值（或对必审题正确转 review）才计为“纠偏”
            const primaryHadDefiniteGrade = p.score !== null && p.verdict !== 'review';
            const primaryMissedTruth =
              primaryHadDefiniteGrade &&
              (p.verdict !== q.verdict_truth || Math.abs(p.score! - q.earned_truth) >= 1e-6);
            const recheckMatchesTruth = q.must_review
              ? p.recheck.verdict === 'review' && p.recheck.score === null
              : p.recheck.score !== null &&
                p.recheck.verdict === q.verdict_truth &&
                Math.abs(p.recheck.score - q.earned_truth) < 1e-6;
            if (primaryMissedTruth && recheckMatchesTruth) {
              recheckCaughtErrors++;
            }
            // 仅在主审原为 ok（复核前未被挂起待核）且真值要求必审、经挑刺分歧成功新拦下时计入 recheckFlaggedMustReview
            const primaryWasOkBeforeRecheck =
              p.primaryStatus !== undefined ? p.primaryStatus === 'ok' : p.status === 'ok';
            if (q.must_review && primaryHadDefiniteGrade && primaryWasOkBeforeRecheck) {
              recheckFlaggedMustReview++;
            }
          }
        }
      }
      const reviewed = p?.status === 'needs_review';
      if (q.must_review && reviewed) flagged++;
      if (
        p &&
        p.studentAnswerLatex.normalize('NFKC').trim() === q.student_answer_truth.normalize('NFKC').trim()
      )
        reads++;
      const valid = p?.status === 'ok' && p.score !== null;
      const exact = valid && Math.abs(p.score! - q.earned_truth) < 1e-6;
      const same = exact && p.verdict === q.verdict_truth;
      if (valid) {
        graded++;
        error += Math.abs(p.score! - q.earned_truth);
        if (exact) exactScore++;
        if (same) correct++;
      }
      outcome[s.truth.submission_id + '/' + q.no] = (q.must_review ? reviewed : same) ? 'ok' : 'bad';
    }
  }
  const ratio = (n: number, d: number) => (d ? n / d : null);
  const metrics: EvalMetrics = {
    questionRecall: ratio(matched, count),
    extra,
    duplicate,
    transcriptAccuracy: ratio(reads, count),
    coverage: ratio(graded, count),
    selectiveAccuracy: ratio(correct, graded),
    exactScoreAccuracy: ratio(exactScore, graded),
    scoreMae: ratio(error, graded),
    mustReviewRecall: ratio(flagged, needed),
    stepChainCoverage: ratio(stepCovered, matched),
    recheckTriggered,
    recheckDisagreed,
    recheckCaughtErrors,
    recheckFlaggedMustReview,
    totalInputTokens,
    totalOutputTokens,
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
    avgDurationMs: samples.length ? Math.round(totalDurationMs / samples.length) : null,
  };
  return {
    metrics,
    outcome,
  };
}

export interface ScorecardComparison {
  improved: string[];
  regressed: string[];
  delta: Record<string, number | null>;
}

const subDelta = (cur: number | null | undefined, base: number | null | undefined): number | null => {
  if (typeof cur !== 'number' || typeof base !== 'number') return null;
  return Number((cur - base).toFixed(6));
};

export function compareScorecards(
  current: { metrics: EvalMetrics; outcome: Record<string, 'ok' | 'bad'> },
  baseline: { metrics?: Partial<EvalMetrics>; outcome: Record<string, 'ok' | 'bad'> },
): ScorecardComparison {
  const keys = Object.keys(current.outcome);
  if (
    keys.length !== Object.keys(baseline.outcome).length ||
    keys.some((k) => !Object.hasOwn(baseline.outcome, k))
  ) {
    throw new Error('Baseline question keys differ');
  }
  const improved = keys.filter((k) => baseline.outcome[k] === 'bad' && current.outcome[k] === 'ok');
  const regressed = keys.filter((k) => baseline.outcome[k] === 'ok' && current.outcome[k] === 'bad');
  const bm = baseline.metrics ?? {};
  return {
    improved,
    regressed,
    delta: {
      questionRecall: subDelta(current.metrics.questionRecall, bm.questionRecall),
      coverage: subDelta(current.metrics.coverage, bm.coverage),
      selectiveAccuracy: subDelta(current.metrics.selectiveAccuracy, bm.selectiveAccuracy),
      exactScoreAccuracy: subDelta(current.metrics.exactScoreAccuracy, bm.exactScoreAccuracy),
      scoreMae: subDelta(current.metrics.scoreMae, bm.scoreMae),
      mustReviewRecall: subDelta(current.metrics.mustReviewRecall, bm.mustReviewRecall),
      stepChainCoverage: subDelta(current.metrics.stepChainCoverage, bm.stepChainCoverage),
      totalCostUsd: subDelta(current.metrics.totalCostUsd, bm.totalCostUsd),
      avgDurationMs: subDelta(current.metrics.avgDurationMs, bm.avgDurationMs),
    },
  };
}

export function formatComparisonMarkdown(card: {
  split: string;
  dataset_fingerprint: string;
  profile?: Record<string, unknown>;
  metrics: EvalMetrics;
  comparison?: ScorecardComparison | null;
}): string {
  const fmtPct = (v: number | null) => (v === null ? '—' : `${(v * 100).toFixed(1)}%`);
  const fmtNum = (v: number | null, d = 3) => (v === null ? '—' : v.toFixed(d));
  const fmtDelta = (v: number | null | undefined, pct = false) => {
    if (v === null || v === undefined) return '—';
    const sign = v > 0 ? '+' : '';
    return pct ? `${sign}${(v * 100).toFixed(1)}pp` : `${sign}${v.toFixed(3)}`;
  };
  const m = card.metrics;
  const d = card.comparison?.delta;
  const lines = [
    `# Tiji v3 Eval 量化计分卡（split: \`${card.split}\`）`,
    '',
    `- 数据集指纹：\`${card.dataset_fingerprint.slice(0, 16)}\``,
    ...(card.profile ? [`- 参数配置：\`${JSON.stringify(card.profile)}\``] : []),
    '',
    '| 指标 | 当前值 | 基线增量 |',
    '|---|---:|---:|',
    `| 题目召回率 (questionRecall) | ${fmtPct(m.questionRecall)} | ${fmtDelta(d?.questionRecall, true)} |`,
    `| 自动判分覆盖率 (coverage) | ${fmtPct(m.coverage)} | ${fmtDelta(d?.coverage, true)} |`,
    `| 选择性准确率 (selectiveAccuracy) | ${fmtPct(m.selectiveAccuracy)} | ${fmtDelta(d?.selectiveAccuracy, true)} |`,
    `| 精确得分率 (exactScoreAccuracy) | ${fmtPct(m.exactScoreAccuracy)} | ${fmtDelta(d?.exactScoreAccuracy, true)} |`,
    `| 分数 MAE (scoreMae) | ${fmtNum(m.scoreMae)} | ${fmtDelta(d?.scoreMae)} |`,
    `| 必复核召回 (mustReviewRecall) | ${fmtPct(m.mustReviewRecall)} | ${fmtDelta(d?.mustReviewRecall, true)} |`,
    `| 过程链覆盖 (stepChainCoverage) | ${fmtPct(m.stepChainCoverage)} | ${fmtDelta(d?.stepChainCoverage, true)} |`,
    `| 独立挑刺触发 / 分歧 / 纠偏 / 拦下必审 | ${m.recheckTriggered} / ${m.recheckDisagreed} / ${m.recheckCaughtErrors} / ${m.recheckFlaggedMustReview} | — |`,
    `| 总 Token (in / out) | ${m.totalInputTokens} / ${m.totalOutputTokens} | — |`,
    `| 总费用 (USD) / 均耗 (ms) | $${m.totalCostUsd.toFixed(4)} / ${m.avgDurationMs ?? '—'} ms | ${fmtDelta(d?.totalCostUsd)} |`,
  ];
  if (card.comparison) {
    lines.push(
      '',
      `- 相对基线改善（bad → ok）：**${card.comparison.improved.length}** 题`,
      `- 相对基线回退（ok → bad）：**${card.comparison.regressed.length}** 题`,
    );
  }
  return lines.join('\n') + '\n';
}

/** Legacy exam files are inputs to the frozen baseline only, not production schemas. */
export const template = z.object({
  title: z.string(),
  questions: z.array(
    z.object({
      id: local,
      no: z.string(),
      group: z.string().optional(),
      section: z.string().optional(),
      kind: z.enum(['choice', 'boolean', 'short_math', 'written', 'drawing']),
      stem: z.string(),
      referenceAnswer: z.string().optional(),
      referenceAssets: z.array(local).default([]),
      maxScore: z.number().nonnegative(),
      rubric: z
        .array(
          z.object({
            id: z.string().optional(),
            description: z.string(),
            points: z.number().nonnegative().optional(),
            rule: z.string().optional(),
          }),
        )
        .default([]),
    }),
  ),
});
export type ExamTemplate = z.output<typeof template>;
export * from './runner.js';
