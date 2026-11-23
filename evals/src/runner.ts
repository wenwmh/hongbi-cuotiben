import {
  allocateUniqueIds,
  normalizeQuestionNo,
  recheckMode,
  thinkingLevel,
  z,
} from '@hongbi/schema';
import type { DraftStandardQuestion, RecheckMode, RubricItem } from '@hongbi/schema';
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
import type { ExamTemplate } from './index.js';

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

export async function runLiveEvalSubmission(input: EvalLiveSubmissionInput): Promise<{
  predictions: GradedQuestion[];
  anchorQuestions?: DraftStandardQuestion[];
}> {
  const resolvedPromptBody =
    input.promptBody?.trim() ||
    (input.promptTemplateId ? getBuiltinPromptTemplate(input.promptTemplateId)?.body : undefined);
  const pages = input.highRes ? input.fullPages : input.previewPages;
  const tplQs = input.ignoreTemplate ? [] : (input.templateQuestions ?? []);

  let anchorQuestions = input.cachedAnchor;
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
    }
    activeStandards = anchorQuestions.map((q) => ({
      ...q,
      rubric: input.useRubric === false ? [] : q.rubric,
    }));
  }

  const graded = await gradeSubmission({
    ask: input.ask,
    pages,
    references: input.references ?? [],
    questions: activeStandards,
    promptBody: resolvedPromptBody,
    instructions: input.instructions,
    highRes: input.highRes,
    tools: input.tools,
  });

  if (input.recheckMode === 'smart' && graded.length > 0) {
    const stdMap = new Map(activeStandards.map((q) => [normalizeQuestionNo(q.no), q]));
    const targets = selectRecheckCandidates(
      graded.filter((r) => !isUnlocatedMissedResult({ ...r, pages: r.pages ?? [], teacherOverridden: false })),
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
      try {
        const rc = await recheckSingleQuestion({
          ask: recheckAsk,
          modelName: input.recheckModelName,
          pages: span,
          references: input.references ?? [],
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
        row.recheck = rc;
        if (rc.status === 'pending') row.status = 'needs_review';
        if (rc.aiMeta) {
          const rcCall = {
            callId:
              rc.aiMeta.callId ??
              `eval-rc-${key}-${rc.aiMeta.durationMs}-${rc.aiMeta.inputTokens}-${rc.aiMeta.outputTokens}`,
            durationMs: rc.aiMeta.durationMs,
            inputTokens: rc.aiMeta.inputTokens,
            outputTokens: rc.aiMeta.outputTokens,
            ...(rc.aiMeta.costUsd !== undefined ? { costUsd: rc.aiMeta.costUsd } : {}),
          };
          row.aiMeta = row.aiMeta
            ? { ...row.aiMeta, extraCalls: [...(row.aiMeta.extraCalls ?? []), rcCall] }
            : rc.aiMeta;
        }
      } catch {
        // 单题复核容错隔离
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
