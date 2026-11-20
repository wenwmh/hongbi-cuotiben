import { z } from 'zod';
export { z };
export const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const page = z.number().int().min(1).max(200);
const coord = z.number().min(0).max(1000);
export const bbox = z.tuple([coord, coord, coord, coord]).refine(([x, y, r, b]) => x < r && y < b);
const date = z.iso.datetime();
const count = z.number().int().nonnegative();
const score = z.number().nonnegative().max(100000);
const title = z.string().trim().min(1).max(200);
const latex = z.string().max(100000);
const empty = latex.default('');
const optionalId = id.nullable().default(null);
export const questionNo = z.string().trim().min(1).max(64);
export const normalizeQuestionNo = (no: string) => no.normalize('NFKC').replace(/\s+/gu, '');
export const role = z.enum(['admin', 'teacher', 'student']);
export const prefs = z.object({
  locale: z.string().min(1).max(16).default('zh-CN'),
  providerId: id.optional(),
});
export const prefsPatch = z.strictObject({
  locale: prefs.shape.locale.unwrap().optional(),
  providerId: id.nullable().optional(),
});
export const user = z.object({
  id,
  username: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9_.-]{3,64}$/),
  role,
  prefs,
  disabled: z.boolean().default(false),
  createdAt: date,
});
export const login = z.strictObject({ username: user.shape.username, password: z.string().min(1).max(256) });
export const newUser = login.extend({ password: z.string().min(12).max(256) });
export const account = user.extend({
  passwordHash: z.string(),
  authVersion: z.number().int().positive().default(1),
});
export const session = z.object({ id, userId: id, authVersion: account.shape.authVersion, expiresAt: date });
export const thinkingLevel = z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh']);
const providerFields = z.object({
  name: title,
  api: z.enum(['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai']),
  baseUrl: z.url(),
  model: title,
  thinking: thinkingLevel,
  embeddingModel: title.nullable(),
  shared: z.boolean(),
  inputCost: score,
  outputCost: score,
});
export const providerPatch = providerFields
  .extend({ apiKey: z.string().min(1).max(4096) })
  .partial()
  .strict();
export const providerInput = providerPatch.required().extend({
  api: providerFields.shape.api.default('openai-completions'),
  thinking: thinkingLevel.default('off'),
  embeddingModel: title.nullable().default(null),
  shared: z.boolean().default(false),
  inputCost: score.default(0),
  outputCost: score.default(0),
});
export const storedProvider = providerFields.extend({
  id,
  ownerId: id,
  thinking: thinkingLevel.default('off'),
  encryptedKey: z.string(),
  createdAt: date,
});
export const provider = storedProvider
  .omit({ encryptedKey: true })
  .extend({ hasApiKey: z.boolean().default(true) });
export const classRoom = z.object({
  id,
  ownerId: id,
  name: title,
  code: z.string().regex(/^\d{6}$/),
  createdAt: date,
});
export const membership = z.object({ id, classId: id, studentId: id, joinedAt: date });
export const sourceAsset = z.object({
  key: z.string().min(1),
  mime: z.enum(['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/heic']),
  name: title,
  bytes: count.positive(),
});
export const uploadFile = sourceAsset
  .pick({ mime: true, name: true })
  .extend({ data: z.base64().min(4).max(28_000_000) })
  .strict();
const sources = z.array(sourceAsset).min(1).max(40);
const optionalSources = z.array(sourceAsset).max(40).default([]);
const progress = {
  pageCount: count.max(200).default(0),
  progressText: z.string().default(''),
  error: z.string().nullable().default(null),
  createdAt: date,
  updatedAt: date,
};
export const paperStatus = z.enum(['queued', 'extracting', 'done', 'failed']);
export const submissionStatus = z.enum(['queued', 'grading', 'done', 'failed']);
export const resultStatus = z.enum(['ok', 'needs_review', 'regrading']);
export const verdict = z.enum(['correct', 'partial', 'wrong', 'blank', 'review']);
export const paper = z.object({
  id,
  ownerId: id,
  title,
  subject: empty,
  sourceFiles: sources,
  answerFiles: optionalSources,
  status: paperStatus.default('queued'),
  fullLatex: z.string().default(''),
  ...progress,
});
export const embedding = z
  .array(z.number().refine((n) => Number.isFinite(Math.fround(n))))
  .length(1536)
  .refine((v) => v.some((n) => Math.fround(n) !== 0));
const searchable = { normalizedText: z.string().default(''), embedding: embedding.nullable().default(null) };
export const questionFields = z.object({
  no: questionNo,
  kind: z.enum(['choice', 'boolean', 'fill', 'written']),
  maxScore: score,
  stemLatex: latex.min(1),
  optionsJson: z.array(latex).max(40),
  answerLatex: latex,
  analysisLatex: latex,
  figureSvg: latex.nullable(),
  figureTikz: latex.nullable(),
  figureCaption: latex.nullable(),
  knowledgePoints: z.array(title).max(100),
});
export const questionInput = questionFields.extend({
  kind: questionFields.shape.kind.default('written'),
  maxScore: score.default(5),
  optionsJson: questionFields.shape.optionsJson.default([]),
  answerLatex: empty,
  analysisLatex: empty,
  figureSvg: latex.nullable().default(null),
  figureTikz: latex.nullable().default(null),
  figureCaption: latex.nullable().default(null),
  knowledgePoints: questionFields.shape.knowledgePoints.default([]),
});
export const paperQuestion = questionInput.extend({
  id,
  paperId: id,
  ownerId: id,
  orderIndex: count,
  ...searchable,
  createdAt: date,
  updatedAt: date,
});
export const publishPatch = z.strictObject({
  published: z.boolean().optional(),
  showAnswers: z.boolean().optional(),
});
export const batch = z.object({
  id,
  ownerId: id,
  title,
  classId: optionalId,
  paperId: optionalId,
  providerId: optionalId,
  referenceText: empty,
  referenceFiles: optionalSources,
  instructions: empty,
  published: z.boolean().default(false),
  showAnswers: z.boolean().default(false),
  createdAt: date,
});
export const createPaper = paper
  .pick({ title: true, subject: true })
  .extend({
    sourceFiles: z.array(uploadFile).min(1).max(40),
    answerFiles: z.array(uploadFile).max(40).default([]),
  })
  .strict();
export const createBatch = batch
  .pick({
    title: true,
    classId: true,
    paperId: true,
    providerId: true,
    referenceText: true,
    instructions: true,
  })
  .extend({ referenceFiles: z.array(uploadFile).max(40).default([]) })
  .strict();
export const batchCounts = z.object({
  total: count,
  running: count,
  done: count,
  failed: count,
  needsReview: count,
});
export const batchSummary = batch.extend({ counts: batchCounts });
export const submission = z.object({
  id,
  batchId: id,
  studentId: optionalId,
  label: title,
  sourceFiles: sources,
  status: submissionStatus.default('queued'),
  totalScore: z.number().nullable().default(null),
  maxScore: z.number().nullable().default(null),
  needsReviewCount: count.default(0),
  exportKey: z.string().nullable().default(null),
  ...progress,
});
export const createSubmission = submission
  .pick({ label: true, studentId: true })
  .extend({ files: z.array(uploadFile).min(1).max(40) })
  .strict();
export type CreateSubmission = z.input<typeof createSubmission>;
export type CreatePaper = z.input<typeof createPaper>;
export type CreateBatch = z.input<typeof createBatch>;
export const aiMeta = z.object({
  model: z.string(),
  durationMs: count,
  inputTokens: count,
  outputTokens: count,
  costUsd: z.number().nonnegative().optional(),
  toolCalls: z.array(z.object({ tool: z.string(), summary: z.string(), durationMs: count })).optional(),
});
export const questionResult = z.object({
  id,
  submissionId: id,
  paperQuestionId: optionalId,
  orderIndex: count,
  questionNo,
  page: page.default(1),
  anchorY: coord.nullable().default(null),
  verdict,
  score: score.nullable(),
  maxScore: score,
  status: resultStatus,
  studentAnswerLatex: empty,
  comment: empty,
  wrongExcerptLatex: latex.nullable().default(null),
  teacherOverridden: z.boolean().default(false),
  aiMeta: aiMeta.nullable().default(null),
  updatedAt: date,
});
export const resultPatch = z
  .strictObject({
    score: score.optional(),
    verdict: verdict.optional(),
    comment: latex.optional(),
    status: resultStatus.exclude(['regrading']).optional(),
  })
  .refine((v) => Object.keys(v).length > 0);
export type ResultPatch = z.input<typeof resultPatch>;
export const topic = z.object({ id, ownerId: id, title, createdAt: date });
export const correction = z.object({ createdAt: date, answer: latex.min(1), note: latex.optional() });
export const mistakeFields = z.object({
  title,
  stemLatex: latex,
  studentWrongLatex: latex,
  analysisLatex: latex,
  figureSvg: latex.nullable(),
  topicIds: z.array(id).max(200),
  favorite: z.boolean(),
  paperQuestionId: id.nullable(),
});
export const mistake = mistakeFields.extend({
  id,
  ownerId: id,
  questionResultId: optionalId,
  paperQuestionId: optionalId,
  studentWrongLatex: empty,
  analysisLatex: empty,
  figureSvg: latex.nullable().default(null),
  topicIds: mistakeFields.shape.topicIds.default([]),
  favorite: z.boolean().default(false),
  corrections: z.array(correction).default([]),
  ...searchable,
  createdAt: date,
  updatedAt: date,
});
export const mistakeIndexResult = z.object({ mistake, candidates: z.array(paperQuestion) });
export const linkPaperResult = z.object({ batch, matched: count });
export type MistakeIndexResult = z.output<typeof mistakeIndexResult>;
export type LinkPaperResult = z.output<typeof linkPaperResult>;
export const entities = {
  users: account,
  sessions: session,
  providers: storedProvider,
  classes: classRoom,
  memberships: membership,
  papers: paper,
  paperQuestions: paperQuestion,
  batches: batch,
  submissions: submission,
  questionResults: questionResult,
  topics: topic,
  mistakes: mistake,
};
export type Entities = { [K in keyof typeof entities]: z.output<(typeof entities)[K]> };
export type EntityInput<K extends keyof Entities> = z.input<(typeof entities)[K]>;
export type Box = z.infer<typeof bbox>;
export type Paper = Entities['papers'];
export type PaperQuestion = Entities['paperQuestions'];
export type Batch = Entities['batches'];
export type Submission = Entities['submissions'];
export type QuestionResult = Entities['questionResults'];
export type Mistake = Entities['mistakes'];
export type User = z.output<typeof user>;
export type Provider = z.output<typeof provider>;
export type ClassRoom = z.output<typeof classRoom>;
export type Topic = z.output<typeof topic>;
export type BatchSummary = z.output<typeof batchSummary>;
export const paperDetail = paper.extend({ questions: z.array(paperQuestion) });
export const batchDetail = batch.extend({
  paper: paper.pick({ id: true, title: true, subject: true, status: true }).nullable(),
  submissions: z.array(submission),
});
export const submissionDetail = submission.extend({
  results: z.array(questionResult.extend({ paperQuestion: paperQuestion.nullable() })),
});
export type PaperDetail = z.output<typeof paperDetail>;
export type BatchDetail = z.output<typeof batchDetail>;
export type SubmissionDetail = z.output<typeof submissionDetail>;
export const progressEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('paper'), paperId: id, status: paperStatus, progressText: z.string() }),
  z.object({
    type: z.literal('submission'),
    batchId: id,
    submissionId: id,
    status: submissionStatus,
    progressText: z.string(),
  }),
  z.object({ type: z.literal('result'), batchId: id, submissionId: id, resultId: id, status: resultStatus }),
]);
export type ProgressEvent = z.infer<typeof progressEvent>;
export const mathInput = z.strictObject({
  student_latex: z.string().min(1).max(1200),
  reference_latex: z.string().min(1).max(1200),
  domain: z.enum(['real', 'complex']).optional(),
  variables: z
    .array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,23}$/))
    .max(8)
    .optional(),
});
export const mathOutput = z.object({
  equivalent: z.boolean().nullable(),
  simplified_student: z.string().default(''),
  simplified_reference: z.string().default(''),
  counterexample: z.record(z.string(), z.number()).optional(),
  error: z.string().optional(),
});
export const scriptOutput = z.object({
  stdout: z.string(),
  values: z.record(z.string(), z.string()),
  error: z.string().optional(),
});
export const toolInputs = {
  crop_and_zoom: z.strictObject({ page, bbox, scale: z.number().min(1).max(3).optional() }),
  verify_math: mathInput,
  run_python_math: z.strictObject({ script: z.string().min(1).max(8000) }),
};
