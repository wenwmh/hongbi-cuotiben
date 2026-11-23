import { randomUUID } from 'node:crypto';
import {
  allocateUniqueIds,
  normalizeQuestionNo,
  recheckMode,
  thinkingLevel,
  z,
} from '@hongbi/schema';
import type { DraftStandardQuestion, QuestionResult, RecheckMode, RubricItem } from '@hongbi/schema';
import {
  getBuiltinPromptTemplate,
  gradeSubmission,
  isUnlocatedMissedResult,
  recheckSingleQuestion,
  selectRecheckCandidates,
  solveBeforeGrade,
} from '@hongbi/pi-grader';
import type {
  AskModel,
  GradedQuestion,
  GradingInput,
  ModelApi,
  PageImage,
  RecheckStandard,
} from '@hongbi/pi-grader';
import type { EvalPrediction, ExamTemplate } from './index.js';

export const evalModelApi = z.enum([
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
]);

export const evalRecheckModelSchema = z.object({
  baseUrl: z.url(),
  model: z.string().min(1),
  api: evalModelApi.default('openai-completions'),
  thinking: thinkingLevel.default('off'),
  apiKeyEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
  inputCost: z.number().nonnegative().default(0),
  outputCost: z.number().nonnegative().default(0),
});

export const evalProfileSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('predictions'),
    path: z.string(),
    assetRoot: z.string().optional(),
    pyUrl: z.url().optional(),
    usdToCny: z.number().positive().optional(),
  }),
  z.object({
    mode: z.enum(['live', 'v1-baseline-v0']),
    synthetic: z.boolean().default(false),
    fixture: z.string().optional(),
    pyUrl: z.url(),
    baseUrl: z.url(),
    model: z.string().min(1),
    api: evalModelApi.default('openai-completions'),
    thinking: thinkingLevel.default('off'),
    apiKeyEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
    inputCost: z.number().nonnegative(),
    outputCost: z.number().nonnegative(),
    usdToCny: z.number().positive().optional(),
    // PR #3A–3D 全套可对照参数
    highRes: z.boolean().default(false),
    promptTemplateId: z.string().optional(),
    promptBody: z.string().optional(),
    instructions: z.string().optional(),
    useRubric: z.boolean().default(true),
    solveBeforeGrade: z.boolean().default(false),
    ignoreTemplate: z.boolean().default(false),
    recheckMode: recheckMode.default('off'),
    recheckModel: evalRecheckModelSchema.optional(),
  }),
]);
export type EvalProfile = z.output<typeof evalProfileSchema>;
export type LiveEvalProfile = Extract<EvalProfile, { mode: 'live' | 'v1-baseline-v0' }>;

export interface EvalLiveSubmissionInput {
  ask: AskModel;
  recheckAsk?: AskModel;
  recheckModelName?: string;
  previewPages: PageImage[];
  fullPages: PageImage[];
  references?: PageImage[];
  templateQuestions?: ExamTemplate['questions'];
  cachedAnchor?: DraftStandardQuestion[];
  highRes?: boolean;
  promptTemplateId?: string;
  promptBody?: string;
  instructions?: string;
  useRubric?: boolean;
  solveBeforeGrade?: boolean;
  ignoreTemplate?: boolean;
  recheckMode?: RecheckMode;
  tools?: GradingInput['tools'];
}

function mapTemplateRubric(q: ExamTemplate['questions'][number]): RubricItem[] {
  const withPts = q.rubric.filter(
    (r) => typeof r.points === 'number' && Number.isFinite(r.points) && r.description.trim().length > 0,
  );
  if (!withPts.length) return [];
  const ids = allocateUniqueIds(withPts.map((r) => r.id));
  return withPts.map((r, i) => ({
    id: ids[i],
    step: r.description.trim(),
    points: Math.round(r.points! * 100) / 100,
    rule: r.rule?.trim() ?? '',
  }));
}

function mapTemplateKind(kind: ExamTemplate['questions'][number]['kind']): 'choice' | 'boolean' | 'fill' | 'written' {
  if (kind === 'choice' || kind === 'boolean') return kind;
  if (kind === 'short_math') return 'fill';
  return 'written';
}

function appendExtraCalls(
  base: QuestionResult['aiMeta'],
  incoming: QuestionResult['aiMeta'],
): QuestionResult['aiMeta'] {
  if (!incoming) return base;
  const toExtra = (m: NonNullable<QuestionResult['aiMeta']>) => [
    {
      callId: m.callId ?? randomUUID(),
      durationMs: m.durationMs,
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      ...(m.costUsd !== undefined ? { costUsd: m.costUsd } : {}),
    },
    ...(m.extraCalls ?? []),
  ];
  if (!base) {
    return {
      ...incoming,
      callId: incoming.callId ?? randomUUID(),
    };
  }
  return {
    ...base,
    extraCalls: [...(base.extraCalls ?? []), ...toExtra(incoming)],
  };
}

export async function runLiveEvalSubmission(input: EvalLiveSubmissionInput): Promise<{
  predictions: EvalPrediction[];
  anchorQuestions?: DraftStandardQuestion[];
}> {
  let builtinBody: string | undefined;
  if (input.promptTemplateId !== undefined) {
    const tpl = getBuiltinPromptTemplate(input.promptTemplateId);
    if (!tpl || tpl.scope !== 'grade') {
      throw new Error(`Invalid grade promptTemplateId: ${input.promptTemplateId}`);
    }
    builtinBody = tpl.body;
  }
  const resolvedPromptBody = input.promptBody?.trim() || builtinBody;
  const pages = input.highRes ? input.fullPages : input.previewPages;
  const tplQs = input.ignoreTemplate ? [] : (input.templateQuestions ?? []);
  // ignoreTemplate=true 时同步屏蔽模板派生的参考图，保证无参考资料对照实验真实可信
  const effectiveReferences = input.ignoreTemplate ? [] : (input.references ?? []);

  let anchorQuestions = input.cachedAnchor;
  let solveMeta: QuestionResult['aiMeta'] = null;
  let activeStandards: RecheckStandard[] = tplQs.map((q) => ({
    no: q.no,
    kind: mapTemplateKind(q.kind),
    maxScore: q.maxScore,
    stemLatex: q.stem,
    answerLatex: q.referenceAnswer ?? '',
    analysisLatex: q.rubric.map((r) => r.description).join('；'),
    rubric: input.useRubric === false ? [] : mapTemplateRubric(q),
  }));

  if (activeStandards.length === 0 && input.solveBeforeGrade) {
    if (!anchorQuestions) {
      const solved = await solveBeforeGrade({
        ask: input.ask,
        pages,
        promptBody: resolvedPromptBody,
        instructions: input.instructions,
        highRes: input.highRes,
        tools: input.tools,
      });
      anchorQuestions = solved.questions;
      solveMeta = solved.meta;
    }
    activeStandards = anchorQuestions.map((q) => ({
      ...q,
      rubric: input.useRubric === false ? [] : q.rubric,
    }));
  }

  const graded: EvalPrediction[] = await gradeSubmission({
    ask: input.ask,
    pages,
    references: effectiveReferences,
    questions: activeStandards,
    promptBody: resolvedPromptBody,
    instructions: input.instructions,
    highRes: input.highRes,
    tools: input.tools,
  });

  // 仅在首次执行定锚时将定锚调用用量归集到首道预测题，确保评测成本完整且不重复计量
  if (solveMeta && graded.length > 0) {
    graded[0].aiMeta = appendExtraCalls(graded[0].aiMeta, solveMeta);
  }

  if (input.recheckMode === 'smart' && graded.length > 0) {
    const stdMap = new Map(activeStandards.map((q) => [normalizeQuestionNo(q.no), q]));
    const targets = selectRecheckCandidates(
      graded.filter(
        (r) =>
          !r.hasIncompletePages &&
          !isUnlocatedMissedResult({ ...r, pages: r.pages ?? [], teacherOverridden: false }),
      ),
      stdMap,
    );
    const fullByPage = new Map(input.fullPages.map((p) => [p.page, p]));
    const recheckAsk = input.recheckAsk ?? input.ask;
    for (const { row } of targets) {
      const key = normalizeQuestionNo(row.questionNo);
      const span = (row.pages?.length ? row.pages : [row.page])
        .map((n) => fullByPage.get(n))
        .filter((p): p is PageImage => Boolean(p));
      if (!span.length) continue;
      const trackedRecheckAsk: AskModel = async (req) =>
        recheckAsk({
          ...req,
          onMeta: (m) => {
            if (m) row.aiMeta = appendExtraCalls(row.aiMeta, m);
            req.onMeta?.(m);
          },
        });
      try {
        const rc = await recheckSingleQuestion({
          ask: trackedRecheckAsk,
          modelName: input.recheckModelName,
          pages: span,
          references: effectiveReferences,
          questionNo: row.questionNo,
          expectedMaxScore: row.maxScore,
          standard: stdMap.get(key) ?? null,
          primary: {
            questionNo: row.questionNo,
            verdict: row.verdict,
            score: row.score,
            maxScore: row.maxScore,
            status: row.status,
            studentAnswerLatex: row.studentAnswerLatex,
            studentSteps: row.studentSteps,
            stepScores: row.stepScores,
            errorTag: row.errorTag,
            comment: row.comment,
          },
          templateBody: resolvedPromptBody,
          instructions: input.instructions,
          tools: input.tools,
        });
        row.primaryStatus = row.status;
        row.recheck = rc;
        if (rc.status === 'pending') row.status = 'needs_review';
      } catch {
        // 单题复核容错隔离（onMeta 已提前计入 row.aiMeta.extraCalls）
      }
    }
  }

  return { predictions: graded, anchorQuestions };
}

export function buildEvalProfileSummary(config: EvalProfile): Record<string, unknown> {
  if (config.mode === 'predictions') {
    return { mode: 'predictions' };
  }
  return {
    mode: config.mode,
    api: config.api as ModelApi,
    model: config.model,
    thinking: config.thinking,
    highRes: config.highRes,
    promptTemplateId: config.promptTemplateId ?? null,
    useRubric: config.useRubric,
    solveBeforeGrade: config.solveBeforeGrade,
    ignoreTemplate: config.ignoreTemplate,
    recheckMode: config.recheckMode,
    recheckModel: config.recheckModel
      ? `${config.recheckModel.api}:${config.recheckModel.model}`
      : null,
  };
}
