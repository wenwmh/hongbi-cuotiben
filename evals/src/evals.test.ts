import { expect, it } from 'vitest';
import {
  compareScorecards,
  evalProfileSchema,
  evaluate,
  formatComparisonMarkdown,
  groundTruth,
  manifest,
  runLiveEvalSubmission,
} from './index.js';
import { runV1 } from './v1.js';
import { gradeSubmission } from '@hongbi/pi-grader';
it('maps the frozen v1 reader and scorer to the same prediction contract', async () => {
  const q = {
    id: 'q1',
    no: '1',
    kind: 'choice' as const,
    stem: 'Synthetic',
    referenceAnswer: 'B',
    referenceAssets: [],
    maxScore: 2,
    rubric: [{ description: 'answer' }],
  };
  const rows = await runV1([q], [{ mimeType: 'image/jpeg', data: 'aW1n' }], async (name) =>
    name === 'scan:1'
      ? { head: 'new', readable: true, questions: [{ n: '1', b: [0, 0, 1000, 1000] }] }
      : {
          answers: [
            {
              id: 'q1',
              no: '1',
              student_answer: 'B',
              answer_kind: 'text',
              legibility: 'clear',
              source: 'student_work',
              answer_page: 1,
              answer_box: [10, 10, 100, 100],
              ambiguities: [],
              checked_pages: [1],
            },
          ],
        },
  );
  expect(rows).toMatchObject([
    { questionNo: '1', score: 2, status: 'ok', verdict: 'correct', studentAnswerLatex: 'B' },
  ]);
});
it('scores direct whole-document results and tracks missed questions/review recall without gold in the model context', async () => {
  const truth = groundTruth.parse({
    submission_id: 'fixture',
    split: 'dev',
    questions: [
      {
        no: '１',
        verdict_truth: 'partial',
        earned_truth: 2,
        max_score: 4,
        student_answer_truth: '1',
        must_review: false,
      },
      {
        no: '2',
        verdict_truth: 'wrong',
        earned_truth: 0,
        max_score: 4,
        student_answer_truth: '?',
        must_review: true,
      },
    ],
  });
  const predictions = await gradeSubmission({
    pages: [{ page: 1, data: 'aW1n' }],
    ask: async (r) => {
      expect(r.system).not.toContain('earned_truth');
      return {
        results: [
          {
            question_no: '1',
            page: 1,
            verdict: 'partial',
            score: 2,
            max_score: 4,
            needs_review: false,
            comment: 'test',
            student_answer_latex: '1',
            wrong_excerpt_latex: '$x$',
          },
        ],
      };
    },
  });
  expect(evaluate([{ truth, predictions, durationMs: 10 }])).toMatchObject({
    metrics: { questionRecall: 0.5, scoreMae: 0, coverage: 0.5, selectiveAccuracy: 1, mustReviewRecall: 0 },
    outcome: { 'fixture/１': 'ok', 'fixture/2': 'bad' },
  });
  expect(manifest.safeParse({ version: 'test', exams: [{ id: '../bad', submissions: [] }] }).success).toBe(
    false,
  );
});

it('PR #3D evals: supports all 4 protocols + thinking, PR #3A–3D live runner flags, heterogeneous recheck & scorecard delta comparison', async () => {
  // 1. 四大协议（openai-completions / openai-responses / anthropic-messages / google-generative-ai）+ thinking + PR #3 全参数校验
  for (const api of [
    'openai-completions',
    'openai-responses',
    'anthropic-messages',
    'google-generative-ai',
  ] as const) {
    const parsed = evalProfileSchema.parse({
      mode: 'live',
      pyUrl: 'http://127.0.0.1:8001',
      baseUrl: 'https://api.example.com/v1',
      model: 'demo-model',
      api,
      thinking: 'high',
      apiKeyEnv: 'EVAL_API_KEY',
      inputCost: 1,
      outputCost: 2,
      highRes: true,
      promptTemplateId: 'builtin-grade-strict',
      useRubric: true,
      solveBeforeGrade: true,
      ignoreTemplate: true,
      recheckMode: 'smart',
      recheckModel: {
        baseUrl: 'https://alt.example.com/v1',
        model: 'alt-checker',
        api: 'anthropic-messages',
        thinking: 'medium',
        apiKeyEnv: 'ALT_KEY',
        inputCost: 3,
        outputCost: 15,
      },
    });
    expect(parsed.mode).toBe('live');
    if (parsed.mode === 'live') {
      expect(parsed.api).toBe(api);
      expect(parsed.thinking).toBe('high');
      expect(parsed.recheckMode).toBe('smart');
    }
  }

  // 2. 端到端 PR #3A–3D 评测流水线：highRes(full图) + solveBeforeGrade 共享定锚 + 异构模型挑刺纠偏 + 计分卡对比
  let solveCalls = 0;
  let primarySeenFull = false;
  let recheckCalls = 0;
  const ran = await runLiveEvalSubmission({
    highRes: true,
    solveBeforeGrade: true,
    ignoreTemplate: true,
    recheckMode: 'smart',
    recheckModelName: 'claude-alt',
    previewPages: [{ page: 1, data: 'UFJFVklFVw==' }],
    fullPages: [{ page: 1, data: 'RlVMTA==' }],
    ask: async (req) => {
      if (req.pages[0]?.data === 'RlVMTA==') primarySeenFull = true;
      if (req.system.includes('独立求解原则')) {
        solveCalls += 1;
        req.onMeta?.({ model: 'gpt-main', callId: 'eval-solve-1', durationMs: 50, inputTokens: 100, outputTokens: 50, costUsd: 0.001 });
        return {
          questions: [
            {
              no: '19',
              kind: 'written',
              maxScore: 6,
              stemLatex: '解方程 $2x+1=5$',
              answerLatex: '$x=2$',
              analysisLatex: '移项求解',
              rubric: [
                { id: 'r-1', step: '移项', points: 2, rule: '' },
                { id: 'r-2', step: '求解', points: 4, rule: '' },
              ],
            },
          ],
        };
      }
      req.onMeta?.({ model: 'gpt-main', callId: 'eval-grade-1', durationMs: 80, inputTokens: 200, outputTokens: 80, costUsd: 0.002 });
      return {
        results: [
          {
            question_no: '19',
            page: 1,
            pages: [1],
            verdict: 'correct',
            score: 6,
            max_score: 6,
            student_answer_latex: 'x=2',
            student_steps: ['2x=4', 'x=2'],
            step_scores: [
              { stepId: 'r-1', step: '移项', score: 2, maxScore: 2, note: '' },
              { stepId: 'r-2', step: '求解', score: 4, maxScore: 4, note: '' },
            ],
            comment: '主审误给满分',
          },
        ],
      };
    },
    recheckAsk: async (req) => {
      recheckCalls += 1;
      req.onMeta?.({ model: 'claude-alt', callId: 'eval-rc-1', durationMs: 60, inputTokens: 150, outputTokens: 60, costUsd: 0.003 });
      return {
        agreed: false,
        verdict: 'partial',
        score: 4,
        max_score: 6,
        step_scores: [
          { stepId: 'r-1', step: '移项', score: 2, maxScore: 2, note: '' },
          { stepId: 'r-2', step: '求解', score: 2, maxScore: 4, note: '漏检验' },
        ],
        error_tag: 'case_miss',
        issues: ['主审漏看未检验'],
        comment: '应扣 2 分',
      };
    },
  });
  expect(primarySeenFull).toBe(true);
  expect(solveCalls).toBe(1);
  expect(recheckCalls).toBe(1);
  expect(ran.anchorQuestions).toHaveLength(1);
  expect(ran.predictions[0]).toMatchObject({
    status: 'needs_review',
    recheck: {
      status: 'pending',
      agreed: false,
      model: 'claude-alt',
      score: 4,
    },
  });

  // 3. 计分卡统计与基线对比（含 Markdown 报告）
  const truth = groundTruth.parse({
    submission_id: 's1',
    split: 'dev',
    questions: [
      {
        no: '19',
        verdict_truth: 'partial',
        earned_truth: 4,
        max_score: 6,
        student_answer_truth: 'x=2',
        must_review: true,
      },
    ],
  });
  const current = evaluate([{ truth, predictions: ran.predictions, durationMs: 190 }]);
  expect(current.metrics).toMatchObject({
    mustReviewRecall: 1,
    stepChainCoverage: 1,
    recheckTriggered: 1,
    recheckDisagreed: 1,
    recheckCaughtErrors: 1,
    totalInputTokens: 350,
    totalOutputTokens: 140,
    totalCostUsd: 0.005,
  });
  expect(current.outcome).toEqual({ 's1/19': 'ok' });

  const baseline = {
    metrics: { ...current.metrics, mustReviewRecall: 0, totalCostUsd: 0.002 },
    outcome: { 's1/19': 'bad' as const },
  };
  const cmp = compareScorecards(current, baseline);
  expect(cmp.improved).toEqual(['s1/19']);
  expect(cmp.regressed).toEqual([]);
  expect(cmp.delta.mustReviewRecall).toBe(1);

  const md = formatComparisonMarkdown({
    split: 'dev',
    dataset_fingerprint: 'abcdef1234567890abcdef',
    profile: { highRes: true, recheckMode: 'smart' },
    metrics: current.metrics,
    comparison: cmp,
  });
  expect(md).toContain('Tiji v3 Eval 量化计分卡');
  expect(md).toContain('独立挑刺触发 / 分歧 / 纠偏 | 1 / 1 / 1');
});
