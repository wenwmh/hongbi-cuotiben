import { z } from 'zod';
import { normalizeQuestionNo } from './questionNo.js';
import { documentPage, spatialRegion } from './spatial.js';
export { z, normalizeQuestionNo };
export * from './mistakeCluster.js';
export * from './spatial.js';
export const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export function allocateUniqueIds(
  rawIds: readonly (string | undefined)[],
  fallbackPrefix = 'r-',
): string[] {
  const result: Array<string | null> = Array(rawIds.length).fill(null);
  const reserved = new Set<string>();
  // 第一遍：先预留所有原有合法且首次出现的 ID，避免自动生成/去重后缀抢占后方已有 ID
  for (let i = 0; i < rawIds.length; i++) {
    const trimmed = rawIds[i]?.trim() ?? '';
    if (trimmed && id.safeParse(trimmed).success && !reserved.has(trimmed)) {
      reserved.add(trimmed);
      result[i] = trimmed;
    }
  }
  // 第二遍：仅为缺失、非法或与前方重复的项分配未占用的新 ID（严格控 128 字符内）
  for (let i = 0; i < rawIds.length; i++) {
    if (result[i] !== null) continue;
    const trimmed = rawIds[i]?.trim() ?? '';
    const validBase = trimmed && id.safeParse(trimmed).success ? trimmed : '';
    let candidate: string;
    if (validBase) {
      let suffix = 2;
      do {
        const tag = `-${suffix++}`;
        candidate = `${validBase.slice(0, 128 - tag.length)}${tag}`;
      } while (reserved.has(candidate));
    } else {
      let seq = i + 1;
      do {
        candidate = `${fallbackPrefix}${seq++}`;
      } while (reserved.has(candidate));
    }
    reserved.add(candidate);
    result[i] = candidate;
  }
  return result as string[];
}
export const page = z.number().int().min(1).max(200);
const coord = z.number().min(0).max(1000);
export const bbox = z.tuple([coord, coord, coord, coord]).refine(([x, y, r, b]) => x < r && y < b);
export const figureBbox = z
  .tuple([
    z.number().min(0).max(1000),
    z.number().min(0).max(1000),
    z.number().min(0).max(1000),
    z.number().min(0).max(1000),
  ])
  .refine(([x1, y1, x2, y2]) => x2 > x1 + 10 && y2 > y1 + 10, '裁剪框宽高过小');
export type FigureBbox = z.output<typeof figureBbox>;
export const documentCornerPoint = z.tuple([z.number().min(0).max(1000), z.number().min(0).max(1000)]);
export const documentCorners = z.tuple([
  documentCornerPoint,
  documentCornerPoint,
  documentCornerPoint,
  documentCornerPoint,
]);
export type DocumentCorners = z.output<typeof documentCorners>;
export const scanImageMode = z.enum(['auto', 'shadow_clean', 'perspective_scan']);
export type ScanImageMode = z.output<typeof scanImageMode>;
export const detectCornersInput = z.strictObject({
  data: z.base64().min(4).max(20_000_000),
});
export type DetectCornersInput = z.input<typeof detectCornersInput>;
export const detectCornersOutput = z.object({
  corners: documentCorners,
  confident: z.boolean(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export type DetectCornersOutput = z.output<typeof detectCornersOutput>;
export const scanImageInput = z.strictObject({
  data: z.base64().min(4).max(20_000_000),
  mode: scanImageMode.default('shadow_clean'),
  corners: documentCorners.nullable().optional(),
  rotationDeg: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).default(0),
  deskew: z.boolean().default(true),
});
export type ScanImageInput = z.input<typeof scanImageInput>;
export const scanImageOutput = z.object({
  data: z.base64().min(4),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  appliedWarp: z.boolean(),
  confident: z.boolean(),
  corners: documentCorners,
});
export type ScanImageOutput = z.output<typeof scanImageOutput>;
export const recropPaperQuestionFigureInput = z.strictObject({
  page: z.number().int().min(1).max(200),
  bbox: figureBbox,
  cleanBackground: z.boolean().optional(),
});
export type RecropPaperQuestionFigureInput = z.input<typeof recropPaperQuestionFigureInput>;
export const recropPaperQuestionOptionFigureInput = z.strictObject({
  page: z.number().int().min(1).max(200),
  bbox: figureBbox,
  cleanBackground: z.boolean().optional(),
  partId: z.string().trim().min(1).max(128).optional(),
  clearStemFigure: z.boolean().optional(),
  expectedUpdatedAt: z.iso.datetime().optional(),
});
export type RecropPaperQuestionOptionFigureInput = z.input<
  typeof recropPaperQuestionOptionFigureInput
>;
export const redrawQuestionFigureInput = z.strictObject({
  figureKind: z.enum(['geometry', 'function_plot', 'chart', 'circuit']).optional(),
  instructions: z
    .string()
    .max(2000)
    .refine((s) => !s.includes('\u0000'), '不允许包含 NUL 字符')
    .optional(),
});
export type RedrawQuestionFigureInput = z.input<typeof redrawQuestionFigureInput>;
export const recropAnswerSliceInput = z.strictObject({
  page,
  bbox: figureBbox,
  regionIndex: z.number().int().min(0).max(23).optional(),
  expectedUpdatedAt: z.string().min(1).max(64).optional(),
});
export type RecropAnswerSliceInput = z.input<typeof recropAnswerSliceInput>;
const date = z.iso.datetime();
const count = z.number().int().nonnegative();
const score = z.number().nonnegative().max(100000);
const noNul = (s: string) => !s.includes('\u0000');
const safeText = (max: number) => z.string().max(max).refine(noNul, '不允许包含 NUL 字符');
const safeTrimmed = (min: number, max: number) =>
  z.string().trim().min(min).max(max).refine(noNul, '不允许包含 NUL 字符');
const title = safeTrimmed(1, 200);
const safeLatex = safeText(100000);
const latex = safeLatex;
const empty = latex.default('');
const optionalId = id.nullable().default(null);
export const questionNo = safeTrimmed(1, 64);
export const role = z.enum(['admin', 'teacher', 'student']);
export const brandConfig = z.object({
  name: safeTrimmed(1, 64),
  mark: safeTrimmed(1, 8),
  slogan: safeTrimmed(1, 120),
  subtitle: safeTrimmed(1, 160),
});
export type BrandConfig = z.output<typeof brandConfig>;
export const DEFAULT_BRAND_CONFIG: BrandConfig = {
  name: '唯智学鉴工坊',
  mark: '唯',
  slogan: '错题有章法，学习更轻松',
  subtitle: '智能整卷阅卷 · 电子题库 · 个人错题本',
};
export const embeddingMode = z.enum(['auto', 'local', 'provider', 'rerank', 'off']);
export const promptScope = z.enum(['grade', 'extract_paper']);
export const promptTemplate = z.object({
  id,
  ownerId: id,
  scope: promptScope,
  name: title,
  description: safeText(1000).default(''),
  body: safeTrimmed(1, 16000),
  createdAt: date,
  updatedAt: date,
});
export const promptTemplateView = promptTemplate.extend({
  ownerId: id.nullable(),
  builtin: z.boolean(),
});
export const promptTemplateInput = z.strictObject({
  scope: promptScope,
  name: title,
  description: safeText(1000).default(''),
  body: safeTrimmed(1, 16000),
});
export const promptTemplatePatch = z
  .strictObject({
    name: title.optional(),
    description: safeText(1000).optional(),
    body: safeTrimmed(1, 16000).optional(),
  })
  .refine((v) => Object.keys(v).length > 0);
export const promptTemplateCloneInput = z.strictObject({
  name: title.optional(),
});
export const promptPreviewInput = z.strictObject({
  scope: promptScope,
  templateId: id.nullable().optional(),
  body: safeText(16000).optional(),
  instructions: safeLatex.optional(),
});
export const recheckMode = z.enum(['off', 'smart']);
export const recheckResolution = z.enum(['pending', 'agreed', 'adopted_primary', 'adopted_recheck']);
export type RecheckMode = z.output<typeof recheckMode>;
export type RecheckResolution = z.output<typeof recheckResolution>;
export const prefs = z.object({
  locale: z.string().min(1).max(16).default('zh-CN'),
  providerId: id.optional(),
  paperProviderId: id.optional(),
  helperProviderId: id.optional(),
  recheckProviderId: id.optional(),
  embeddingMode: embeddingMode.default('auto'),
  embeddingProviderId: id.optional(),
  defaultGradePromptId: id.optional(),
  defaultExtractPromptId: id.optional(),
  defaultHighRes: z.boolean().default(false),
  defaultSolveBeforeGrade: z.boolean().default(false),
  defaultRecheckMode: recheckMode.default('off'),
});
export const prefsPatch = z.strictObject({
  locale: prefs.shape.locale.unwrap().optional(),
  providerId: id.nullable().optional(),
  paperProviderId: id.nullable().optional(),
  helperProviderId: id.nullable().optional(),
  recheckProviderId: id.nullable().optional(),
  embeddingMode: embeddingMode.optional(),
  embeddingProviderId: id.nullable().optional(),
  defaultGradePromptId: id.nullable().optional(),
  defaultExtractPromptId: id.nullable().optional(),
  defaultHighRes: z.boolean().optional(),
  defaultSolveBeforeGrade: z.boolean().optional(),
  defaultRecheckMode: recheckMode.optional(),
});
export const passwordPatch = z.strictObject({
  oldPassword: z.string().min(1).max(256),
  newPassword: z.string().min(12).max(256),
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
export const thinkingLevel = z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export const modelApi = z.enum([
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
]);
const providerFields = z.object({
  name: title,
  api: modelApi,
  baseUrl: z.url(),
  model: title,
  thinking: thinkingLevel,
  embeddingModel: title.nullable(),
  shared: z.boolean(),
  inputCost: score,
  outputCost: score,
});
export const modelCapabilityInput = providerFields.pick({ api: true, baseUrl: true, model: true }).strict();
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
  .extend({
    hasApiKey: z.boolean().default(true),
    lastTestStatus: z.enum(['ok', 'failed', 'vision_failed', 'untested']).nullable().optional(),
    lastTestedAt: z.string().nullable().optional(),
    visionVerified: z.boolean().nullable().optional(),
    visionTestedAt: z.string().nullable().optional(),
    probeStale: z.boolean().optional(),
  });
export const pricingCatalogSource = z.enum(['models_dev', 'openrouter', 'litellm', 'custom']);
export const modelCatalogEntry = z.object({
  id: z.string().min(1),
  name: z.string().default(''),
  provider: z.string().default(''),
  inputCost: score,
  outputCost: score,
  cacheReadCost: score.optional(),
  supportsVision: z.boolean().optional(),
  supportsReasoning: z.boolean().optional(),
  isEmbedding: z.boolean().optional(),
  contextWindow: count.optional(),
  source: z.string().default(''),
});
export const modelCatalogSnapshot = z.object({
  source: pricingCatalogSource,
  sourceUrl: z.string(),
  updatedAt: date,
  modelCount: count,
  fallbackUsed: z.boolean().default(false),
  entries: z.array(modelCatalogEntry),
});
export const syncModelCatalogInput = z.strictObject({
  source: pricingCatalogSource.default('models_dev'),
  customUrl: z.string().trim().url().max(1000).optional(),
});
export const discoverModelsInput = z.strictObject({
  api: modelApi,
  baseUrl: z.string().trim().url().max(1000),
  apiKey: z.string().trim().max(2000).optional(),
  providerId: id.optional(),
});
export const discoveredModel = z.object({
  id: z.string().min(1),
  name: z.string().default(''),
  ownedBy: z.string().optional(),
  isEmbedding: z.boolean().default(false),
  supportsVision: z.boolean().optional(),
  supportsReasoning: z.boolean().optional(),
  inputCost: score.optional(),
  outputCost: score.optional(),
  cacheReadCost: score.optional(),
  priceSource: z.string().optional(),
  priceMatched: z.boolean().default(false),
});
export const discoverModelsResponse = z.object({
  models: z.array(discoveredModel),
  source: z.enum(['upstream', 'catalog_fallback']),
  warning: z.string().optional(),
});
export const syncEnginesPricingInput = z.strictObject({
  onlyZeroCost: z.boolean().default(false),
});
export const syncEnginesPricingResponse = z.object({
  checked: count,
  updated: count,
  unmatched: z.array(z.string()),
});
export type ModelApi = z.output<typeof modelApi>;
export type PricingCatalogSource = z.output<typeof pricingCatalogSource>;
export type ModelCatalogEntry = z.output<typeof modelCatalogEntry>;
export type ModelCatalogSnapshot = z.output<typeof modelCatalogSnapshot>;
export type SyncModelCatalogInput = z.input<typeof syncModelCatalogInput>;
export type DiscoverModelsInput = z.input<typeof discoverModelsInput>;
export type DiscoveredModel = z.output<typeof discoveredModel>;
export type DiscoverModelsResponse = z.output<typeof discoverModelsResponse>;
export type SyncEnginesPricingInput = z.input<typeof syncEnginesPricingInput>;
export type SyncEnginesPricingResponse = z.output<typeof syncEnginesPricingResponse>;
export const classRoom = z.object({
  id,
  ownerId: id,
  name: title,
  code: z.string().regex(/^\d{6}$/),
  createdAt: date,
});
export const membership = z.object({ id, classId: id, studentId: id, joinedAt: date });
export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' as const;
export const sourceAsset = z.object({
  key: z.string().min(1),
  mime: z.enum(['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/heic']),
  name: title,
  bytes: count.positive(),
  orderConfirmed: z.boolean().optional(),
});
export const paperSourceAsset = z.object({
  key: z.string().min(1),
  mime: z.enum(['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/heic', DOCX_MIME]),
  name: title,
  bytes: count.positive(),
});
export type PaperSourceAsset = z.output<typeof paperSourceAsset>;
export const uploadFile = sourceAsset
  .pick({ mime: true, name: true })
  .extend({ data: z.base64().min(4).max(28_000_000) })
  .strict();
export const inlineFigureImageInput = z.strictObject({
  mime: z.enum(['image/jpeg', 'image/png', 'image/webp']),
  data: z.base64().min(4).max(8_000_000),
});
export type InlineFigureImageInput = z.input<typeof inlineFigureImageInput>;
export const docxFileUpload = z.strictObject({
  name: title,
  data: z.base64().min(4).max(20_000_000),
});
export type DocxFileUpload = z.input<typeof docxFileUpload>;
export const importDocxPaperInput = z.strictObject({
  title: title.optional(),
  subject: safeText(200).default(''),
  docx: docxFileUpload,
  answerDocx: docxFileUpload.nullable().optional(),
  useAi: z.boolean().default(true),
  promptTemplateId: id.nullable().optional(),
});
export type ImportDocxPaperInput = z.input<typeof importDocxPaperInput>;
export const recognizeQuestionInput = z.strictObject({
  image: inlineFigureImageInput,
  checkDuplicates: z.boolean().default(true),
});
export type RecognizeQuestionInput = z.input<typeof recognizeQuestionInput>;
const sources = z.array(sourceAsset).min(1).max(40);
const optionalSources = z.array(sourceAsset).max(40).default([]);
const optionalPaperSources = z.array(paperSourceAsset).max(40).default([]);
const progress = {
  pageCount: count.max(200).default(0),
  progressText: z.string().default(''),
  error: z.string().nullable().default(null),
  createdAt: date,
  updatedAt: date,
};
export const paperStatus = z.enum(['queued', 'extracting', 'done', 'failed']);
export const paperSourceKind = z.enum(['library', 'draft']);
export type PaperSourceKind = z.output<typeof paperSourceKind>;
export const mistakeFigureMode = z.enum(['auto', 'image', 'svg']);
export type MistakeFigureMode = z.output<typeof mistakeFigureMode>;
export const submissionStatus = z.enum(['queued', 'grading', 'done', 'failed']);
export const resultStatus = z.enum(['ok', 'needs_review', 'regrading']);
export const verdict = z.enum(['correct', 'partial', 'wrong', 'blank', 'review']);
export const errorTag = z.enum(['calculation', 'concept', 'reading', 'case_miss', 'strategy', 'blank', 'other']);
export const rubricItem = z.strictObject({
  id,
  step: safeTrimmed(1, 400),
  points: score,
  rule: safeText(1000).default(''),
});
export const rubricList = z
  .array(rubricItem)
  .max(30)
  .refine((items) => {
    const seen = new Set<string>();
    for (const item of items) {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
    }
    return true;
  }, '采分点 ID 不可重复');
export const stepScoreItem = z
  .strictObject({
    stepId: id.optional(),
    step: safeTrimmed(1, 400),
    score,
    maxScore: score,
    note: safeText(1000).default(''),
  })
  .refine((v) => v.score <= v.maxScore, '步骤得分不得大于步骤满分');
export const stepScoresList = z
  .array(stepScoreItem)
  .max(30)
  .refine((items) => {
    const seen = new Set<string>();
    for (const item of items) {
      if (!item.stepId) continue;
      if (seen.has(item.stepId)) return false;
      seen.add(item.stepId);
    }
    return true;
  }, '步骤分 stepId 不可重复');
export const STUDENT_STEPS_MAX_TOTAL_CHARS = 24_000;
export const studentStepsList = z
  .array(safeText(4000))
  .max(60)
  .refine(
    (steps) => steps.reduce((sum, s) => sum + s.length, 0) <= STUDENT_STEPS_MAX_TOTAL_CHARS,
    '学生步骤总字数不得超过 24000 字',
  );
export const paper = z.object({
  id,
  ownerId: id,
  title,
  subject: empty,
  sourceKind: paperSourceKind.default('library'),
  promptTemplateId: optionalId,
  sourceFiles: optionalPaperSources,
  answerFiles: optionalPaperSources,
  status: paperStatus.default('queued'),
  fullLatex: z.string().default(''),
  ...progress,
});
export const poolStatus = z.enum(['verified', 'candidate', 'incomplete']);
export const optionLayout = z.enum(['auto', 'inline-4', 'grid-2', 'list', 'in_stem_figure']);
export const answerSource = z.enum(['official', 'ai_generated', 'teacher', 'none']);
export const figureKind = z.enum(['none', 'geometry', 'function_plot', 'chart', 'circuit', 'illustration']);
export const structuredOption = z.strictObject({
  key: safeTrimmed(1, 16),
  contentLatex: latex.default(''),
  figureSvg: latex.nullable().default(null),
  figureImageKey: z.string().nullable().default(null),
});
export const questionPart = z.strictObject({
  id,
  partNo: questionNo,
  optionsJson: z.array(latex).max(40).optional(),
  figureKind: figureKind.optional(),
  kind: z.enum(['choice', 'boolean', 'fill', 'written']).default('written'),
  maxScore: score,
  stemLatex: latex.min(1),
  structuredOptions: z.array(structuredOption).max(20).default([]),
  optionLayout: optionLayout.default('auto'),
  answerLatex: empty,
  analysisLatex: empty,
  rubric: rubricList.default([]),
  figureSvg: latex.nullable().default(null),
  figureImageKey: z.string().nullable().default(null),
});
export const questionPartsList = z
  .array(questionPart)
  .max(20)
  .refine((items) => {
    const seenIds = new Set<string>();
    const seenNos = new Set<string>();
    for (const item of items) {
      if (seenIds.has(item.id)) return false;
      seenIds.add(item.id);
      const norm = normalizeQuestionNo(item.partNo);
      if (seenNos.has(norm)) return false;
      seenNos.add(norm);
    }
    return true;
  }, '小问 ID 或小问编号不可重复');
export function sumPartsMaxScore(parts: readonly Pick<z.output<typeof questionPart>, 'maxScore'>[]): number {
  return Math.round(parts.reduce((sum, p) => sum + p.maxScore, 0) * 100) / 100;
}
export function alignCompositeMaxScore(
  parts: readonly Pick<z.output<typeof questionPart>, 'maxScore'>[],
  fallbackMaxScore: number,
): number {
  return parts.length > 0 ? sumPartsMaxScore(parts) : fallbackMaxScore;
}
export function scalePartScores(
  parts: readonly Pick<z.output<typeof questionPart>, 'id' | 'maxScore'>[],
  targetMaxScore: number,
): Record<string, number> {
  const out: Record<string, number> = {};
  if (parts.length === 0) return out;
  const targetCents = Math.round(targetMaxScore * 100);
  const baseTotal = parts.reduce((sum, p) => sum + Math.max(0, p.maxScore), 0);
  let assignedCents = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (i === parts.length - 1) {
      out[part.id] = Math.max(0, targetCents - assignedCents) / 100;
    } else {
      const share =
        baseTotal > 0
          ? Math.round((targetCents * Math.max(0, part.maxScore)) / baseTotal)
          : Math.round(targetCents / parts.length);
      const clamped = Math.max(0, Math.min(targetCents - assignedCents, share));
      assignedCents += clamped;
      out[part.id] = clamped / 100;
    }
  }
  return out;
}
const diagramSpecNullable = z
  .record(z.string(), z.unknown())
  .refine((v) => JSON.stringify(v).length <= 32_000, '绘图规格过大')
  .nullable();
export const diagramSpec = diagramSpecNullable.default(null);
export const answerRegionSource = z.enum(['model', 'anchor_fallback', 'teacher']);
export type AnswerRegionSource = z.output<typeof answerRegionSource>;
export const answerRegion = z.strictObject({
  page,
  bbox: figureBbox,
  kind: z.enum(['work', 'annotated_figure']).default('work'),
  source: answerRegionSource.optional(),
  warning: safeText(400).optional(),
});
export const partResult = z.strictObject({
  partId: id.optional(),
  partNo: questionNo,
  verdict,
  score: score.nullable(),
  maxScore: score,
  studentAnswerLatex: empty,
  studentSteps: studentStepsList.default([]),
  stepScores: stepScoresList.default([]),
  errorTag: errorTag.nullable().default(null),
  comment: empty,
});
export const embedding = z
  .array(z.number().refine((n) => Number.isFinite(Math.fround(n))))
  .length(1536)
  .refine((v) => v.some((n) => Math.fround(n) !== 0));
const searchable = {
  normalizedText: z.string().default(''),
  embedding: embedding.nullable().default(null),
  embeddingSpace: z.string().default(''),
};
export const questionFields = z.object({
  no: questionNo,
  kind: z.enum(['choice', 'boolean', 'fill', 'written']),
  maxScore: score,
  stemLatex: latex.min(1),
  optionsJson: z.array(latex).max(40),
  structuredOptions: z.array(structuredOption).max(20),
  optionLayout,
  parts: questionPartsList,
  answerLatex: latex,
  analysisLatex: latex,
  answerSource,
  figureKind,
  diagramSpec: diagramSpecNullable,
  figureSvg: latex.nullable(),
  figureTikz: latex.nullable(),
  figureCaption: latex.nullable(),
  figureMode: mistakeFigureMode,
  knowledgePoints: z.array(title).max(100),
  rubric: rubricList,
});
function compatDefault<T extends z.ZodType>(
  schema: T,
  fallback: z.output<T> | (() => z.output<T>),
): z.ZodOptional<T> {
  return schema.default(fallback as never) as unknown as z.ZodOptional<T>;
}
export const questionInput = questionFields.extend({
  kind: questionFields.shape.kind.default('written'),
  maxScore: score.default(5),
  optionsJson: questionFields.shape.optionsJson.default([]),
  structuredOptions: compatDefault(z.array(structuredOption).max(20), () => []),
  optionLayout: compatDefault(optionLayout, 'auto'),
  parts: compatDefault(questionPartsList, () => []),
  answerLatex: empty,
  analysisLatex: empty,
  answerSource: compatDefault(answerSource, 'none'),
  figureKind: compatDefault(figureKind, 'none'),
  diagramSpec: compatDefault(diagramSpecNullable, null),
  figureSvg: latex.nullable().default(null),
  figureTikz: latex.nullable().default(null),
  figureCaption: latex.nullable().default(null),
  figureMode: mistakeFigureMode.default('auto'),
  knowledgePoints: questionFields.shape.knowledgePoints.default([]),
  rubric: rubricList.default([]),
});
export const difficulty = z.enum(['easy', 'medium', 'hard']);
export const assessmentSource = z.enum(['homework', 'exit_ticket', 'exam']);
const assessmentFields = {
  assessmentDate: z.iso.date().optional(),
  assessmentSource: assessmentSource.optional(),
};
const classificationFields = {
  primaryTopic: safeText(200).optional(),
  secondaryTopics: z.array(title).max(99).optional(),
  tags: z.array(title).max(100).optional(),
};
const classificationInput = {
  ...classificationFields,
  difficulty: difficulty.optional(),
  assessmentSource: assessmentSource.optional(),
  vectorReviewed: z.boolean().optional(),
};
export const poolQuestion = z.object({
  ...classificationFields,
  difficulty: difficulty.nullable().optional(),
  assessmentSource: assessmentSource.nullable().optional(),
  classErrorRate: z.number().min(0).max(1).nullable().optional(),
  classApplicableCount: count.optional(),
  assemblyCount: count.optional(),
  pendingVector: z.boolean().optional(),
  id,
  ownerId: id,
  poolStatus: poolStatus.default('verified'),
  subject: safeText(200).default(''),
  kind: z.enum(['choice', 'boolean', 'fill', 'written']).default('written'),
  defaultMaxScore: score.default(5),
  stemLatex: latex.min(1),
  optionsJson: z.array(latex).max(40).default([]),
  structuredOptions: z.array(structuredOption).max(20).default([]),
  optionLayout: optionLayout.default('auto'),
  parts: questionPartsList.default([]),
  answerLatex: empty,
  analysisLatex: empty,
  answerSource: answerSource.default('none'),
  figureKind: figureKind.default('none'),
  diagramSpec,
  figureSvg: latex.nullable().default(null),
  figureTikz: latex.nullable().default(null),
  figureCaption: latex.nullable().default(null),
  figureImageKey: z.string().nullable().default(null),
  figureMode: mistakeFigureMode.default('auto'),
  knowledgePoints: z.array(title).max(100).default([]),
  rubric: rubricList.default([]),
  contentFingerprint: z.string().max(128).default(''),
  variantOfId: optionalId,
  usageCount: count.default(0),
  ...searchable,
  createdAt: date,
  updatedAt: date,
});
export const similarQuestionQuery = z.strictObject({
  excludeIds: z.array(id).max(500).optional(),
  classId: id.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export const similarQuestionResponse = z.object({ items: z.array(poolQuestion), total: count });
export type SimilarQuestionQuery = z.input<typeof similarQuestionQuery>;
export type SimilarQuestionResponse = z.output<typeof similarQuestionResponse>;
export const poolQuestionReference = z.strictObject({
  questionId: id,
  questionVersion: z.string().regex(/^[a-f0-9]{64}$/),
});
export type PoolQuestionReference = z.infer<typeof poolQuestionReference>;

// Compare solutions separately from the stem fingerprint. Preserve case, math signs
// and internal whitespace, including in each ordered subquestion.
type Solution = Pick<PoolQuestion, 'answerLatex' | 'analysisLatex' | 'parts'>;
export function sameQuestionSolution(left: Solution, right: Solution) {
  const text = (value: string) => value.trim().replace(/\r\n?/g, '\n');
  const matches = (a: Omit<Solution, 'parts'>, b: Omit<Solution, 'parts'>) =>
    text(a.answerLatex) === text(b.answerLatex) && text(a.analysisLatex) === text(b.analysisLatex);
  return matches(left, right) && left.parts.length === right.parts.length &&
    left.parts.every((part, index) => matches(part, right.parts[index]));
}

export const paperItem = z.object({
  id,
  paperId: id,
  questionId: id,
  ownerId: id,
  orderIndex: count,
  no: questionNo,
  maxScore: score,
  partScoresOverride: z.record(z.string(), score).nullable().default(null),
  rubricOverride: rubricList.nullable().default(null),
  createdAt: date,
  updatedAt: date,
});
export const poolQuestionEditMode = z.enum(['errata', 'fork_variant']);
export const createPoolQuestionInput = z.strictObject({
  ...classificationInput,
  poolStatus: poolStatus.default('verified'),
  subject: safeText(200).default(''),
  kind: questionFields.shape.kind.default('written'),
  defaultMaxScore: score.optional(),
  stemLatex: latex.min(1),
  optionsJson: z.array(latex).max(40).default([]),
  structuredOptions: z.array(structuredOption).max(20).default([]),
  optionLayout: optionLayout.default('auto'),
  parts: questionPartsList.default([]),
  answerLatex: empty,
  analysisLatex: empty,
  answerSource: answerSource.default('none'),
  figureKind: figureKind.default('none'),
  diagramSpec,
  figureSvg: latex.nullable().default(null),
  figureTikz: latex.nullable().default(null),
  figureCaption: latex.nullable().default(null),
  figureMode: mistakeFigureMode.default('auto'),
  knowledgePoints: z.array(title).max(100).default([]),
  rubric: rubricList.default([]),
  variantOfId: id.nullable().optional(),
  inlineFigure: inlineFigureImageInput.nullable().optional(),
  deduplicate: z.boolean().default(false),
});
export const updatePoolQuestionInput = z
  .strictObject({
    ...classificationInput,
    expectedUpdatedAt: date.optional(),
    editMode: poolQuestionEditMode.default('errata'),
    rebindPaperItemId: id.optional(),
    poolStatus: poolStatus.optional(),
    subject: safeText(200).optional(),
    kind: questionFields.shape.kind.optional(),
    defaultMaxScore: score.optional(),
    stemLatex: latex.min(1).optional(),
    optionsJson: z.array(latex).max(40).optional(),
    structuredOptions: z.array(structuredOption).max(20).optional(),
    optionLayout: optionLayout.optional(),
    parts: questionPartsList.optional(),
    answerLatex: latex.optional(),
    analysisLatex: latex.optional(),
    answerSource: answerSource.optional(),
    figureKind: figureKind.optional(),
    diagramSpec: diagramSpecNullable.optional(),
    figureSvg: latex.nullable().optional(),
    figureTikz: latex.nullable().optional(),
    figureCaption: latex.nullable().optional(),
    figureMode: mistakeFigureMode.optional(),
    knowledgePoints: z.array(title).max(100).optional(),
    rubric: rubricList.optional(),
    inlineFigure: inlineFigureImageInput.nullable().optional(),
  })
  .refine(
    (v) => Object.keys(v).some((k) => k !== 'editMode' && k !== 'rebindPaperItemId' && k !== 'expectedUpdatedAt'),
    '请提供至少一项需要修改的字段',
  )
  .refine(
    (v) => !(v.editMode === 'errata' && v.rebindPaperItemId !== undefined),
    '原地勘误模式不支持指定重绑试卷槽位，请切换为 fork_variant 模式',
  );
export const assemblePaperItemInput = z.strictObject({
  questionId: id,
  no: questionNo.optional(),
  maxScore: score.optional(),
  partScoresOverride: z.record(z.string(), score).nullable().optional(),
});
export const assemblePaperInput = z.strictObject({
  title,
  subject: safeText(200).default(''),
  items: z.array(assemblePaperItemInput).min(1).max(200),
});
export const paperQuestion = questionInput.extend({
  id,
  paperId: id,
  questionId: compatDefault(id.nullable(), null),
  ownerId: id,
  orderIndex: count,
  figureImageKey: z.string().nullable().default(null),
  ...searchable,
  createdAt: date,
  updatedAt: date,
});
export const publishPatch = z.strictObject({
  published: z.boolean().optional(),
  showAnswers: z.boolean().optional(),
});
export const batchAiSummary = z.object({
  generatedAt: date,
  overview: z.string(),
  weakQuestions: z
    .array(
      z.object({
        questionNo: z.string(),
        errorRate: z.number().min(0).max(1).optional(),
        issue: z.string(),
        advice: z.string(),
      }),
    )
    .default([]),
  attentionStudents: z
    .array(
      z.object({
        label: z.string(),
        reason: z.string(),
      }),
    )
    .default([]),
  teachingAdvice: z.array(z.string()).default([]),
});
export type BatchAiSummary = z.output<typeof batchAiSummary>;
export const draftStandardQuestion = z.strictObject({
  no: questionNo,
  kind: z.enum(['choice', 'boolean', 'fill', 'written']).default('written'),
  maxScore: score,
  stemLatex: safeText(100000).default(''),
  answerLatex: safeText(100000).default(''),
  analysisLatex: safeText(100000).default(''),
  rubric: rubricList.default([]),
});
export const draftStandardQuestionsList = z
  .array(draftStandardQuestion)
  .max(500)
  .refine((items) => {
    const seen = new Set<string>();
    for (const item of items) {
      const k = normalizeQuestionNo(item.no);
      if (seen.has(k)) return false;
      seen.add(k);
    }
    return true;
  }, '草稿标准中存在重复题号');
export const draftStandardStatus = z.enum(['solving', 'ready', 'failed']);
export const draftStandard = z.strictObject({
  status: draftStandardStatus,
  sourceSubmissionId: optionalId,
  solvingToken: id.nullable().default(null),
  solvingOwner: z.enum(['inline', 'job']).nullable().default(null),
  solvingStartedAt: date.nullable().default(null),
  generatedAt: date.nullable().default(null),
  updatedAt: date,
  error: safeText(4000).nullable().default(null),
  questions: draftStandardQuestionsList.default([]),
});
export const draftStandardPatch = z.strictObject({
  questions: draftStandardQuestionsList.refine((arr) => arr.length >= 1, '草稿标准至少包含 1 道题目'),
  expectedUpdatedAt: z.string().min(1).max(64).nullable().optional(),
});
export const solveAnchorInput = z.strictObject({
  submissionId: id.optional(),
});
export const calibrationExample = z.strictObject({
  sourceResultId: id,
  studentLabel: safeText(200),
  score,
  maxScore: score,
  verdict,
  studentAnswerLatex: safeText(4000).default(''),
  studentSteps: z.array(safeText(1000)).max(20).default([]),
  stepScores: stepScoresList.default([]),
  stepScoresOverridden: z.boolean().default(false),
  errorTag: errorTag.nullable().default(null),
  comment: safeText(2000).default(''),
});
export const calibrateQuestionInput = z.strictObject({
  questionNo,
  exampleResultIds: z
    .array(id)
    .min(1)
    .max(3)
    .refine((ids) => new Set(ids).size === ids.length, '校准判例 ID 不可重复')
    .optional(),
  instructions: safeLatex.optional(),
  includeAlreadyOverridden: z.boolean().default(false),
});
export type DraftStandardQuestion = z.output<typeof draftStandardQuestion>;
export type DraftStandard = z.output<typeof draftStandard>;
export type DraftStandardPatch = z.input<typeof draftStandardPatch>;
export type SolveAnchorInput = z.input<typeof solveAnchorInput>;
export type CalibrationExample = z.output<typeof calibrationExample>;
export type CalibrateQuestionInput = z.input<typeof calibrateQuestionInput>;
export const batch = z.object({
  ...assessmentFields,
  id,
  ownerId: id,
  requestId: z.uuid().nullable().optional(),
  requestFingerprint: z.string().nullable().optional(),
  title,
  classId: optionalId,
  paperId: optionalId,
  providerId: optionalId,
  promptTemplateId: optionalId,
  highRes: z.boolean().default(false),
  solveBeforeGrade: z.boolean().default(false),
  recheckMode: recheckMode.default('off'),
  draftStandard: draftStandard.nullable().default(null),
  referenceText: empty,
  referenceFiles: optionalSources,
  instructions: empty,
  published: z.boolean().default(false),
  showAnswers: z.boolean().default(false),
  aiSummary: batchAiSummary.nullable().default(null),
  createdAt: date,
});
export const createPaper = paper
  .pick({ title: true, subject: true })
  .extend({
    promptTemplateId: id.nullable().optional(),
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
  .extend({
    ...assessmentFields,
    requestId: z.uuid().optional(),
    promptTemplateId: id.nullable().optional(),
    highRes: z.boolean().optional(),
    solveBeforeGrade: z.boolean().optional(),
    recheckMode: recheckMode.optional(),
    referenceFiles: z.array(uploadFile).max(40).default([]),
  })
  .strict();
export const paperPatch = z
  .strictObject({
    title: title.optional(),
    subject: safeText(200).optional(),
    sourceKind: paperSourceKind.optional(),
    promptTemplateId: id.nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0);
export const batchPatch = z
  .strictObject({
    ...assessmentFields,
    title: title.optional(),
    providerId: id.nullable().optional(),
    promptTemplateId: id.nullable().optional(),
    highRes: z.boolean().optional(),
    solveBeforeGrade: z.boolean().optional(),
    recheckMode: recheckMode.optional(),
    instructions: safeLatex.optional(),
  })
  .refine((v) => Object.keys(v).length > 0);
export const regradeInput = z
  .object({
    instructions: safeLatex.optional(),
    promptTemplateId: id.nullable().optional(),
  })
  .strict();
export const regradeOptions = regradeInput
  .extend({
    requestId: id.optional(),
    calibrationExamples: z.array(calibrationExample).max(3).optional(),
  })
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
  processingToken: z.uuid().nullable().optional(),
  gradingRunId: z.uuid().nullable().optional(),
  renderedPageSetId: z.uuid().nullable().optional(),
  sourceRevision: z.uuid().nullable().optional(),
  requestId: z.uuid().nullable().optional(),
  requestFingerprint: z.string().nullable().optional(),
  batchId: id,
  studentId: optionalId,
  label: title,
  sourceFiles: sources,
  status: submissionStatus.default('queued'),
  totalScore: z.number().nullable().default(null),
  maxScore: z.number().nullable().default(null),
  needsReviewCount: count.default(0),
  exportKey: z.string().nullable().default(null),
  exportDetailedKey: z.string().nullable().default(null),
  answerSheetWarning: z.string().nullable().default(null),
  ...progress,
});
export const createSubmission = submission
  .pick({ label: true, studentId: true })
  .extend({ requestId: z.uuid().optional(), files: z.array(uploadFile).min(1).max(40) })
  .strict();
export const retrySubmissionInput = createSubmission
  .pick({ label: true, files: true })
  .partial()
  .extend({ sourceRevision: z.uuid().optional() });
export type RetrySubmissionInput = z.input<typeof retrySubmissionInput>;
export type CreateSubmission = z.input<typeof createSubmission>;
export type CreatePaper = z.input<typeof createPaper>;
export type CreateBatch = z.input<typeof createBatch>;
export const aiCallUsage = z.object({
  callId: z.string(),
  durationMs: count,
  inputTokens: count,
  cachedInputTokens: count.optional(),
  outputTokens: count,
  costUsd: z.number().nonnegative().optional(),
});
export const aiMeta = z.object({
  callId: z.string().optional(),
  model: z.string(),
  durationMs: count,
  inputTokens: count,
  cachedInputTokens: count.optional(),
  outputTokens: count,
  costUsd: z.number().nonnegative().optional(),
  toolCalls: z.array(z.object({ tool: z.string(), summary: z.string(), durationMs: count })).optional(),
  extraCalls: z.array(aiCallUsage).optional(),
  positionWarning: safeText(400).optional(),
});
export const questionRecheck = z.strictObject({
  status: recheckResolution,
  model: safeText(200),
  agreed: z.boolean(),
  verdict,
  score: score.nullable(),
  maxScore: score,
  stepScores: stepScoresList.default([]),
  errorTag: errorTag.nullable().default(null),
  issues: z.array(safeText(500)).max(10).default([]),
  comment: safeText(4000).default(''),
  aiMeta: aiMeta.nullable().default(null),
  checkedAt: date,
  resolvedAt: date.nullable().default(null),
});
export const reviewState = z.enum(['pending', 'resolved', 'deferred', 'retake_requested']);
export const reviewReasonCode = z.enum(['reading_diff', 'step_score', 'composite_part', 'stroke_annotation', 'missing_page']);
export const reviewCandidate = z.object({
  key: z.enum(['primary', 'alternate', 'alternate_2', 'alternate_3']),
  label: title,
  reading: latex,
  outcome: verdict.exclude(['review']),
  earnedScore: score,
  rationale: safeText(500),
});
const reviewVersion = z.string().min(1).max(64);
export const resolveRecheckInput = z.union([
  z.strictObject({
    choice: z.enum(['primary', 'recheck', 'keep_primary', 'adopt_recheck']),
    expectedUpdatedAt: reviewVersion.optional(),
  }),
  z.strictObject({
    choice: z.literal('custom'),
    score,
    verdict: verdict.exclude(['review']).optional(),
    comment: latex.optional(),
    errorTag: errorTag.nullable().optional(),
    partResults: z.array(partResult).max(20).optional(),
    expectedUpdatedAt: reviewVersion.optional(),
  }),
  z.strictObject({ candidateKey: reviewCandidate.shape.key, expectedUpdatedAt: reviewVersion }),
  z.strictObject({ action: z.enum(['defer', 'request-retake', 'resume']), expectedUpdatedAt: reviewVersion }),
]);
export type ReviewCandidate = z.output<typeof reviewCandidate>;
export type QuestionRecheck = z.output<typeof questionRecheck>;
export type ResolveRecheckInput = z.input<typeof resolveRecheckInput>;
export const questionResult = z.object({
  reviewState: reviewState.optional(),
  reviewReasonCode: reviewReasonCode.optional(),
  reviewPrompt: z.string().optional(),
  primaryReading: latex.optional(),
  recheckReading: latex.optional(),
  reviewCandidates: z.array(reviewCandidate).max(4).optional(),
  id,
  submissionId: id,
  paperQuestionId: optionalId,
  questionId: compatDefault(id.nullable(), null),
  paperItemId: compatDefault(id.nullable(), null),
  orderIndex: count,
  questionNo,
  page: page.default(1),
  pages: z.array(page).max(40).default([]),
  anchorY: coord.nullable().default(null),
  selectedOption: compatDefault(safeText(64).nullable(), null),
  answerRegions: compatDefault(z.array(answerRegion).max(24), () => []),
  answerSliceKey: compatDefault(z.string().nullable(), null),
  partResults: compatDefault(z.array(partResult).max(20), () => []),
  verdict,
  score: score.nullable(),
  maxScore: score,
  status: resultStatus,
  studentAnswerLatex: empty,
  studentSteps: studentStepsList.default([]),
  stepScores: stepScoresList.default([]),
  stepScoresOverridden: z.boolean().default(false),
  errorTag: errorTag.nullable().default(null),
  comment: empty,
  wrongExcerptLatex: latex.nullable().default(null),
  teacherOverridden: z.boolean().default(false),
  aiMeta: aiMeta.nullable().default(null),
  regradeOptions: regradeOptions.nullable().optional(),
  recheck: questionRecheck.nullable().default(null),
  updatedAt: date,
});
export const stepScoreUpdate = z
  .strictObject({
    stepId: id.optional(),
    step: safeTrimmed(1, 400).optional(),
    score,
  })
  .refine((v) => Boolean(v.stepId || v.step), '必须提供 stepId 或步骤名称');
export const resultPatch = z
  .strictObject({
    score: score.optional(),
    verdict: verdict.optional(),
    comment: latex.optional(),
    status: resultStatus.exclude(['regrading']).optional(),
    stepScores: stepScoresList.optional(),
    stepScoreUpdate: stepScoreUpdate.optional(),
    partResults: z.array(partResult).max(20).optional(),
    partStepUpdate: z.strictObject({
      partId: id.optional(),
      partNo: questionNo.optional(),
      stepId: id,
      score: score.multipleOf(0.5),
    }).refine((v) => Boolean(v.partId || v.partNo)).optional(),
    expectedUpdatedAt: z.string().min(1).max(64).optional(),
    errorTag: errorTag.nullable().optional(),
    pages: z.array(page).max(40).optional(),
    studentSteps: studentStepsList.optional(),
  })
  .refine((v) => !v.partStepUpdate || (v.expectedUpdatedAt && v.score === undefined && !v.verdict && !v.status &&
    !v.partResults && !v.stepScores && !v.stepScoreUpdate), '单独提交小问采分点和版本')
  .refine((v) => !(v.stepScores !== undefined && v.stepScoreUpdate !== undefined), '不可同时提交整组与单步步骤分')
  .refine((v) => Object.keys(v).some((k) => k !== 'expectedUpdatedAt'), '请提供至少一项需要修改的字段');
export type ResultPatch = z.input<typeof resultPatch>;
export type StepScoreUpdate = z.output<typeof stepScoreUpdate>;
export const createQuestionResult = z.strictObject({
  questionNo,
  page: page.default(1),
  anchorY: coord.nullable().optional(),
  maxScore: score.default(5),
  score: score.nullable().optional(),
  verdict: verdict.optional(),
  studentAnswerLatex: latex.optional(),
  comment: latex.optional(),
  autoRegrade: z.boolean().default(false),
});
export const splitResultPart = z.strictObject({
  questionNo,
  maxScore: score,
  score: score.nullable().optional(),
  verdict: verdict.optional(),
  studentAnswerLatex: latex.optional(),
  comment: latex.optional(),
  page: page.optional(),
  anchorY: coord.nullable().optional(),
});
export const splitResultInput = z.strictObject({
  parts: z.array(splitResultPart).min(2).max(12),
  autoRegrade: z.boolean().default(false),
});
export const mergeResultsInput = z.strictObject({
  resultIds: z.array(id).min(2).max(12),
  questionNo: questionNo.optional(),
  maxScore: score.optional(),
});
export const splitPaperQuestionInput = z.strictObject({
  parts: z
    .array(
      z.strictObject({
        no: questionNo,
        kind: questionFields.shape.kind.optional(),
        maxScore: score,
        stemLatex: latex.min(1),
        optionsJson: z.array(latex).max(40).optional(),
        answerLatex: latex.optional(),
        analysisLatex: latex.optional(),
      }),
    )
    .min(2)
    .max(12),
});
export const mergePaperQuestionsInput = z.strictObject({
  questionIds: z.array(id).min(2).max(50),
  no: questionNo.optional(),
  maxScore: z.number().min(0).max(1000).optional(),
  dedupSharedStem: z.boolean().optional(),
});
export const promotePaperInput = z
  .strictObject({
    submissionId: id.optional(),
    fromDraft: z.boolean().optional(),
    title: title.optional(),
    subject: latex.max(200).optional(),
    extractWithAi: z.boolean().optional().default(false),
    sourceKind: paperSourceKind.optional().default('library'),
    overrideSourceFiles: z.array(uploadFile).max(40).optional(),
  })
  .refine(
    (v) => Boolean(v.submissionId || v.fromDraft || v.extractWithAi),
    '请指定源答卷、选择从草稿标准固化，或启用高保真提取入库',
  );
export const sortPagesInput = z.strictObject({
  pages: z
    .array(
      z.strictObject({
        index: count,
        name: title,
        mime: z.enum(['image/jpeg', 'image/png', 'image/webp']),
        data: z.base64().min(4).max(4_000_000),
      }),
    )
    .min(2)
    .max(20),
});
export const sortPagesOutput = z.object({
  order: z.array(count),
  pages: z.array(
    z.object({
      index: count,
      suggestedOrder: count,
      pageLabel: z.string().default(''),
      questionRange: z.string().default(''),
      rotationDeg: z.number().int().default(0),
      confidence: z.number().min(0).max(1).default(0.8),
      reason: z.string().default(''),
    }),
  ),
  note: z.string().default(''),
});
export type SortPagesOutput = z.output<typeof sortPagesOutput>;
export const topic = z.object({ id, ownerId: id, title, createdAt: date });
const correctionImageMime = z.enum(['image/jpeg', 'image/png', 'image/webp']);
export const correctionAiReview = z.object({
  verdict: z.enum(['correct', 'partial', 'wrong']),
  summary: safeText(2000),
  missingPoints: z.array(safeText(400)).max(6).default([]),
  suggestMastered: z.boolean().default(false),
  model: z.string().default(''),
  checkedAt: date,
});
export type CorrectionAiReview = z.output<typeof correctionAiReview>;
export const correction = z.object({
  createdAt: date,
  answer: empty,
  note: latex.optional(),
  imageKey: z.string().nullable().optional(),
  imageMime: z.string().nullable().optional(),
  aiReview: correctionAiReview.nullable().optional(),
});
export const teacherCorrectionInput = z
  .strictObject({
    answer: safeText(100000).default(''),
    note: latex.optional(),
    imageData: z.base64().min(4).max(12_000_000).optional(),
    imageMime: correctionImageMime.optional(),
  })
  .refine((v) => !v.imageData || Boolean(v.imageMime), '上传订正图片时必须提供图片类型')
  .refine((v) => !v.imageMime || Boolean(v.imageData), '提供图片类型时必须上传订正图片')
  .refine((v) => v.answer.trim().length > 0 || Boolean(v.imageData && v.imageMime), '请填写订正内容或上传订正图片');
export const similarItem = z.object({
  createdAt: date,
  stemLatex: latex,
  answerLatex: empty,
  analysisLatex: empty,
});
export type SimilarItem = z.output<typeof similarItem>;
export const mistakeFields = z.object({
  title,
  stemLatex: latex,
  studentWrongLatex: latex,
  analysisLatex: latex,
  figureSvg: latex.nullable(),
  figureMode: mistakeFigureMode,
  topicIds: z.array(id).max(200),
  favorite: z.boolean(),
  mastered: z.boolean(),
  paperQuestionId: id.nullable(),
});
export const mistake = mistakeFields.extend({
  id,
  ownerId: id,
  questionResultId: optionalId,
  paperQuestionId: optionalId,
  questionId: compatDefault(id.nullable(), null),
  attemptCount: compatDefault(count.positive(), 1),
  historyResultIds: compatDefault(z.array(id).max(100), () => []),
  studentWrongLatex: empty,
  analysisLatex: empty,
  figureSvg: latex.nullable().default(null),
  figureImageKey: z.string().nullable().default(null),
  figureMode: mistakeFigureMode.default('auto'),
  topicIds: mistakeFields.shape.topicIds.default([]),
  favorite: z.boolean().default(false),
  mastered: z.boolean().default(false),
  corrections: z.array(correction).default([]),
  similarItems: z.array(similarItem).default([]),
  ...searchable,
  createdAt: date,
  updatedAt: date,
});
export const mistakeSource = z.object({
  batchId: id.nullable().default(null),
  batchTitle: z.string().default(''),
  submissionId: id.nullable().default(null),
  submissionLabel: z.string().default(''),
  questionResultId: id.nullable().default(null),
  questionNo: z.string().default(''),
  page: z.number().int().min(1).nullable().default(null),
  classId: id.nullable().optional(),
  className: z.string().optional(),
  studentId: id.nullable().optional(),
});
export const mistakeMatchMeta = z.object({
  score: z.number().min(0).max(100),
  tier: z.enum(['exact', 'high', 'medium', 'low']),
  label: z.string().max(40),
  channels: z.array(z.enum(['keyword', 'semantic', 'ai_rerank', 'image'])).default([]),
  matchedTerms: z.array(z.string().max(60)).max(8).default([]),
  reason: z.string().max(300).optional(),
});
export type MistakeMatchMeta = z.output<typeof mistakeMatchMeta>;
export const poolQuestionView = poolQuestion.extend({
  hasEmbedding: z.boolean().optional(),
  matchMeta: mistakeMatchMeta.nullable().optional(),
});
export type PoolQuestionView = z.output<typeof poolQuestionView>;
export const paperQuestionView = paperQuestion.extend({
  hasEmbedding: z.boolean().optional(),
  matchMeta: mistakeMatchMeta.nullable().optional(),
});
export type PaperQuestionView = z.output<typeof paperQuestionView>;
export const mistakeView = mistake.extend({
  hasEmbedding: z.boolean().optional(),
  source: mistakeSource.nullable().optional(),
  matchMeta: mistakeMatchMeta.nullable().optional(),
  parts: questionPartsList.optional(),
  optionsJson: z.array(latex).max(20).optional(),
  structuredOptions: z.array(structuredOption).max(20).optional(),
  optionLayout: optionLayout.optional(),
  figureKind: figureKind.optional(),
  answerSource: answerSource.optional(),
  answerSliceUrl: z.string().nullable().optional(),
});
export const correctionCheckInput = z
  .strictObject({
    correctionIndex: z.number().int().min(0).optional(),
    answer: safeText(100000).optional(),
    note: safeText(4000).optional(),
    imageData: z.base64().min(4).max(12_000_000).optional(),
    imageMime: correctionImageMime.optional(),
    saveCorrection: z.boolean().default(true),
  })
  .refine((v) => !v.imageData || Boolean(v.imageMime), '上传订正图片时必须提供图片类型')
  .refine((v) => !v.imageMime || Boolean(v.imageData), '提供图片类型时必须上传订正图片')
  .refine(
    (v) =>
      v.correctionIndex !== undefined ||
      Boolean(v.answer && v.answer.trim().length > 0) ||
      Boolean(v.imageData && v.imageMime),
    '请指定待复批的订正记录，或提供订正答案/照片',
  );
export type CorrectionCheckInput = z.input<typeof correctionCheckInput>;
export const correctionCheckResult = z.object({
  review: correctionAiReview,
  mistake: mistakeView,
});
export type CorrectionCheckResult = z.output<typeof correctionCheckResult>;
export const mistakeImageSearchInput = z.strictObject({
  imageData: z.base64().min(4).max(12_000_000),
  imageMime: correctionImageMime,
  limit: z.number().int().min(1).max(40).default(20),
  classId: id.optional(),
  studentId: id.optional(),
  topicId: id.optional(),
  favorite: z.boolean().optional(),
});
export type MistakeImageSearchInput = z.input<typeof mistakeImageSearchInput>;
export const mistakeImageSearchResult = z.object({
  extractedQuery: z.string(),
  extractedSummary: z.string(),
  items: z.array(mistakeView),
});
export type MistakeImageSearchResult = z.output<typeof mistakeImageSearchResult>;
export const mistakeHintTurn = z.strictObject({
  role: z.enum(['student', 'tutor']),
  text: safeTrimmed(1, 4000),
});
export const mistakeHintImage = z
  .string()
  .trim()
  .min(16)
  .max(6_000_000)
  .refine(noNul, '不允许包含 NUL 字符')
  .refine(
    (s) =>
      !s.startsWith('data:') ||
      /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(s),
    '仅支持 JPEG / PNG / WebP 图片',
  );
export const mistakeHintStepStatus = z.enum(['guidance', 'on_track', 'needs_fix', 'solved']);
export const mistakeHintInput = z.strictObject({
  level: z.number().int().min(1).max(3).default(1),
  previousHints: z.array(safeTrimmed(1, 4000)).max(8).default([]),
  studentAttempt: safeText(4000).optional(),
  studentImages: z.array(mistakeHintImage).max(3).default([]),
  history: z.array(mistakeHintTurn).max(16).default([]),
});
export const mistakeHintResult = z.object({
  hint: safeTrimmed(1, 4000),
  level: z.number().int().min(1).max(3),
  aiGenerated: z.boolean(),
  stepStatus: mistakeHintStepStatus.default('guidance'),
  nextPrompt: safeText(200).trim().default(''),
});
export const mistakeBulkPatch = z.strictObject({
  ids: z.array(id).min(1).max(200),
  action: z.enum(['master', 'unmaster', 'favorite', 'unfavorite', 'add_topic', 'remove_topic', 'delete']),
  topicId: id.optional(),
});
export const mistakeIndexResult = z.object({
  mistake: mistakeView,
  candidates: z.array(paperQuestionView),
});
export const linkPaperResult = z.object({ batch, matched: count });
export type MistakeSource = z.output<typeof mistakeSource>;
export type MistakeView = z.output<typeof mistakeView>;
export type MistakeHintTurn = z.output<typeof mistakeHintTurn>;
export type MistakeHintStepStatus = z.output<typeof mistakeHintStepStatus>;
export type MistakeHintInput = z.input<typeof mistakeHintInput>;
export type MistakeHintResult = z.output<typeof mistakeHintResult>;
export type MistakeIndexResult = z.output<typeof mistakeIndexResult>;
export type LinkPaperResult = z.output<typeof linkPaperResult>;
export const classCode = z
  .string()
  .trim()
  .regex(/^\d{6}$/, '请输入 6 位数字班级码');
export const optionalClassCode = z
  .string()
  .trim()
  .refine((v) => v === '' || /^\d{6}$/.test(v), '请输入 6 位数字班级码')
  .transform((v) => (v === '' ? undefined : v))
  .optional();
export const registerStudentInput = z.strictObject({
  username: user.shape.username,
  password: z.string().min(12).max(256),
  classCode: optionalClassCode,
});
export const joinClassInput = z.strictObject({
  classCode,
});
export const assignmentStatus = z.enum(['open', 'closed']);
export const assignmentSubmissionState = z.enum(['submitted', 'grading', 'graded', 'returned']);
export const assignmentRosterState = z.enum([
  'not_submitted',
  'submitted',
  'grading',
  'graded',
  'returned',
]);
export const assignment = z.object({
  id,
  ownerId: id,
  classId: id,
  batchId: id,
  title,
  description: safeText(4000).default(''),
  attachments: z.array(sourceAsset).max(20).default([]),
  dueAt: date.nullable().default(null),
  allowResubmit: z.boolean().default(true),
  status: assignmentStatus.default('open'),
  createdAt: date,
  updatedAt: date,
});
export const assignmentSubmission = z.object({
  id,
  assignmentId: id,
  studentId: id,
  submissionId: optionalId,
  files: z.array(sourceAsset).max(20).default([]),
  note: safeText(1000).default(''),
  revision: z.number().int().positive().default(1),
  state: assignmentSubmissionState.default('submitted'),
  teacherNote: safeText(2000).default(''),
  submittedAt: date,
  returnedAt: date.nullable().default(null),
  updatedAt: date,
});
export const createAssignmentInput = z.strictObject({
  ...assessmentFields,
  includePaperQuestions: z.boolean().optional(),
  classId: id,
  title,
  description: safeText(4000).default(''),
  attachments: z.array(uploadFile).max(20).default([]),
  dueAt: date.nullable().optional(),
  allowResubmit: z.boolean().default(true),
  paperId: id.nullable().optional(),
  providerId: id.nullable().optional(),
  promptTemplateId: id.nullable().optional(),
  highRes: z.boolean().optional(),
  solveBeforeGrade: z.boolean().optional(),
  recheckMode: recheckMode.optional(),
  referenceText: empty,
  instructions: empty,
  showAnswers: z.boolean().default(false),
});
export const updateAssignmentInput = z
  .strictObject({
    title: title.optional(),
    description: safeText(4000).optional(),
    dueAt: date.nullable().optional(),
    allowResubmit: z.boolean().optional(),
    status: assignmentStatus.optional(),
    showAnswers: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, '请提供至少一项需要修改的字段');
export const gradeAssignmentInput = z.strictObject({
  studentIds: z.array(id).min(1).max(200).optional(),
});
export const returnAssignmentInput = z.strictObject({
  studentIds: z.array(id).min(1).max(200).optional(),
  teacherNote: safeText(2000).optional(),
});
export const studentSubmitAssignmentInput = z.strictObject({
  files: z.array(uploadFile).min(1).max(20),
  note: safeText(1000).default(''),
});
export const studentCorrectionImageInput = z.strictObject({
  mime: z.enum(['image/jpeg', 'image/png', 'image/webp']),
  data: z.base64().min(4).max(12_000_000),
});
export const studentCorrectionInput = z
  .strictObject({
    answer: safeText(100000).default(''),
    note: safeText(4000).optional(),
    image: studentCorrectionImageInput.optional(),
  })
  .refine((v) => v.answer.trim().length > 0 || Boolean(v.image), '请填写订正内容或上传订正图片');
export const studentMistakePatch = z
  .strictObject({
    favorite: z.boolean().optional(),
    mastered: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, '请提供至少一项需要修改的字段');
export const studentClassView = z.object({
  id,
  name: title,
  code: classRoom.shape.code,
  teacherUsername: z.string(),
  joinedAt: date,
});
export const assignmentCounts = z.object({
  studentCount: count,
  submittedCount: count,
  gradingCount: count,
  gradedCount: count,
  needsReviewCount: count,
  returnedCount: count,
});
export const assignmentBatchSummary = z.object({
  id,
  title,
  paperId: id.nullable(),
  providerId: id.nullable(),
  promptTemplateId: id.nullable(),
  highRes: z.boolean(),
  solveBeforeGrade: z.boolean(),
  recheckMode,
  published: z.boolean(),
  showAnswers: z.boolean(),
  referenceText: latex,
  instructions: latex,
});
export const assignmentSummaryView = assignment.extend({
  hasQuestionSnapshot: z.boolean().optional(),
  questionSnapshotCount: z.number().int().nonnegative().optional(),
  className: z.string(),
  paperId: id.nullable(),
  showAnswers: z.boolean(),
  counts: assignmentCounts,
});
export const assignmentRosterRow = z.object({
  studentId: id,
  username: z.string(),
  state: assignmentRosterState,
  revision: count,
  fileCount: count,
  note: z.string(),
  submittedAt: date.nullable(),
  returnedAt: date.nullable(),
  teacherNote: z.string(),
  submissionId: id.nullable(),
  submissionStatus: submissionStatus.nullable(),
  totalScore: z.number().nullable(),
  maxScore: z.number().nullable(),
  needsReviewCount: count,
  submissionError: z.string().nullable(),
});
export const assignmentDetailView = assignment.extend({
  hasQuestionSnapshot: z.boolean().optional(),
  questionSnapshotCount: z.number().int().nonnegative().optional(),
  className: z.string(),
  showAnswers: z.boolean(),
  batch: assignmentBatchSummary,
  counts: assignmentCounts,
  roster: z.array(assignmentRosterRow),
});
export const assignmentActionSkip = z.object({
  studentId: id,
  reason: z.string(),
});
export const gradeAssignmentResult = z.object({
  queuedIds: z.array(id),
  skipped: z.array(assignmentActionSkip),
});
export const returnAssignmentResult = z.object({
  returnedIds: z.array(id),
  skipped: z.array(assignmentActionSkip),
});
export const studentAssetMeta = z.object({
  index: count,
  name: title,
  mime: sourceAsset.shape.mime,
  bytes: count.positive(),
});
export const studentAssignmentListItem = z.object({
  id,
  classId: id,
  className: z.string(),
  title,
  description: z.string(),
  dueAt: date.nullable(),
  allowResubmit: z.boolean(),
  status: assignmentStatus,
  attachmentCount: count,
  createdAt: date,
  state: assignmentRosterState,
  revision: count,
  fileCount: count,
  submittedAt: date.nullable(),
  totalScore: z.number().nullable(),
  maxScore: z.number().nullable(),
  returnedAt: date.nullable(),
  teacherNote: z.string().nullable(),
  allowLate: z.boolean().optional(),
  isLate: z.boolean().optional(),
});
export const studentAssignmentFeedbackResult = z.object({
  id,
  questionId: id.nullable().optional(),
  questionNo,
  page,
  pages: z.array(page),
  anchorY: coord.nullable(),
  selectedOption: safeText(64).nullable().optional(),
  partResults: z.array(partResult).max(20).optional(),
  verdict,
  score: score.nullable(),
  maxScore: score,
  studentAnswerLatex: latex,
  comment: latex,
  stepScores: stepScoresList,
  errorTag: errorTag.nullable(),
  stemLatex: latex,
  optionsJson: z.array(latex),
  structuredOptions: z.array(structuredOption).max(20).optional(),
  optionLayout: optionLayout.optional(),
  parts: questionPartsList.optional(),
  figureKind: figureKind.optional(),
  answerSource: answerSource.optional(),
  figureSvg: latex.nullable(),
  figureImageUrl: z.string().nullable().optional(),
  answerLatex: latex,
  analysisLatex: latex,
  rubric: rubricList,
  answerSliceUrl: z.string().nullable().optional(),
});
export const studentAssignmentFeedback = z.object({
  totalScore: z.number().nullable(),
  maxScore: z.number().nullable(),
  teacherNote: z.string(),
  returnedAt: date.nullable(),
  pageCount: count,
  showAnswers: z.boolean(),
  results: z.array(studentAssignmentFeedbackResult),
});
const snapshotOption = z.strictObject({
  key: z.string(),
  label: z.string(),
  text: z.string(),
  figureSvg: z.string().nullable(),
  figureImageUrl: z.string().nullable(),
});
const snapshotBody = z.strictObject({
  no: z.string(),
  stemLatex: z.string(),
  optionsJson: z.array(z.string()),
  structuredOptions: z.array(snapshotOption),
  optionLayout,
  figureKind,
  figureSvg: z.string().nullable(),
  figureImageUrl: z.string().nullable(),
});
export const studentAssignmentQuestionPartSnapshot = snapshotBody.extend({ id });
export const studentAssignmentQuestionSnapshot = snapshotBody.extend({
  index: z.number().int().nonnegative(),
  orderIndex: z.number().int(),
  parts: z.array(studentAssignmentQuestionPartSnapshot),
});
export const studentAssignmentDetailView = z.object({
  questionSnapshot: z.array(studentAssignmentQuestionSnapshot).nullable().optional(),
  id,
  classId: id,
  className: z.string(),
  title,
  description: z.string(),
  dueAt: date.nullable(),
  allowResubmit: z.boolean(),
  status: assignmentStatus,
  createdAt: date,
  updatedAt: date,
  attachments: z.array(studentAssetMeta),
  state: assignmentRosterState,
  canSubmit: z.boolean(),
  allowLate: z.boolean().optional(),
  isLate: z.boolean().optional(),
  submission: z
    .object({
      id,
      revision: count.positive(),
      state: assignmentSubmissionState,
      note: z.string(),
      submittedAt: date,
      isLate: z.boolean().optional(),
      files: z.array(studentAssetMeta),
    })
    .nullable(),
  feedback: studentAssignmentFeedback.nullable(),
});
export const studentMistakeCorrectionView = z.object({
  index: count,
  createdAt: date,
  answer: latex,
  note: latex.optional(),
  hasImage: z.boolean(),
  imageMime: z.string().nullable(),
  aiReview: correctionAiReview.nullable().optional(),
});
export const studentMistakeSource = z.object({
  classId: id.nullable(),
  className: z.string(),
  assignmentId: id.nullable(),
  assignmentTitle: z.string(),
  questionResultId: id.nullable(),
  questionNo: z.string(),
  page: z.number().int().min(1).nullable(),
  showAnswers: z.boolean(),
});
export const mistakeHistoryQuery = z.strictObject({
  window: z.enum(['quarter', 'midterm', 'final', 'custom']).optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  source: z.enum(['all', 'homework', 'exit_ticket']).optional(),
  topic: title.optional(),
  mastery: z.enum(['all', 'mastered', 'unmastered']).optional(),
}).refine((v) => v.from || v.to ? Boolean(v.from && v.to && v.from < v.to) :
  !v.window || v.window === 'quarter', '请填写有效的校历起止日');
export const mistakeAttempt = z.object({
  questionResultId: id, questionId: id.nullable(), questionVersion: z.string(), questionNo,
  batchId: id, batchTitle: z.string(), classId: id.nullable(), assignmentId: id.nullable(), submissionId: id,
  assessmentDate: z.iso.date().nullable(), source: assessmentSource.nullable(), topics: z.array(z.string()),
  studentAnswerLatex: latex, verdict, score, maxScore: score, teacherOverridden: z.boolean(),
  recheckStatus: z.string().nullable(),
  decisions: z.array(z.object({ at: z.string(), action: z.string(), verdict, score: score.nullable() })),
});
export type MistakeHistoryQuery = z.input<typeof mistakeHistoryQuery>;
export type MistakeAttempt = z.output<typeof mistakeAttempt>;
export const studentMistakeView = z.object({
  attempts: z.array(mistakeAttempt).optional(),
  id,
  questionId: id.nullable().optional(),
  attemptCount: count.positive().optional(),
  title,
  stemLatex: latex,
  studentWrongLatex: latex,
  analysisLatex: latex,
  figureSvg: latex.nullable(),
  hasFigureImage: z.boolean().optional(),
  figureMode: mistakeFigureMode.optional(),
  parts: questionPartsList.optional(),
  optionsJson: z.array(latex).max(20).optional(),
  structuredOptions: z.array(structuredOption).max(20).optional(),
  optionLayout: optionLayout.optional(),
  figureKind: figureKind.optional(),
  answerSource: answerSource.optional(),
  answerSliceUrl: z.string().nullable().optional(),
  favorite: z.boolean(),
  mastered: z.boolean(),
  correctionCount: count,
  corrected: z.boolean(),
  corrections: z.array(studentMistakeCorrectionView),
  source: studentMistakeSource.nullable(),
  matchMeta: mistakeMatchMeta.nullable().optional(),
  createdAt: date,
  updatedAt: date,
});
export const classStudentMistakeItem = z.object({
  attempts: z.array(mistakeAttempt).optional(),
  questionResultId: id,
  questionId: id.nullable().optional(),
  attemptCount: count.positive().optional(),
  teacherMistakeId: id.nullable().default(null),
  paperQuestionId: id.nullable().default(null),
  title: z.string(),
  questionNo: z.string(),
  page: z.number().int().min(1).nullable().default(null),
  verdict,
  errorTag: errorTag.nullable().default(null),
  stemLatex: latex,
  studentWrongLatex: latex,
  analysisLatex: latex,
  comment: latex.default(''),
  figureSvg: latex.nullable().default(null),
  figureMode: mistakeFigureMode.default('auto'),
  hasFigureImage: z.boolean().default(false),
  figureImageUrl: z.string().nullable().default(null),
  parts: questionPartsList.optional(),
  optionsJson: z.array(latex).max(20).optional(),
  structuredOptions: z.array(structuredOption).max(20).optional(),
  optionLayout: optionLayout.optional(),
  figureKind: figureKind.optional(),
  answerSource: answerSource.optional(),
  answerSliceUrl: z.string().nullable().optional(),
  batchId: id,
  batchTitle: z.string(),
  submissionId: id,
  score: score.nullable(),
  maxScore: score,
  createdAt: date,
  returned: z.boolean(),
  studentCorrected: z.boolean(),
  studentMastered: z.boolean(),
  correctionCount: count,
  latestCorrectionAt: date.nullable().default(null),
  latestCorrectionAnswer: latex.nullable().default(null),
  latestCorrectionNote: latex.nullable().default(null),
  latestCorrectionHasImage: z.boolean().default(false),
  latestAiVerdict: z.enum(['correct', 'partial', 'wrong']).nullable().default(null),
  latestAiSummary: z.string().nullable().default(null),
});
export const classStudentMistakesResponse = z.object({
  classId: id,
  className: z.string(),
  studentId: id,
  studentUsername: z.string(),
  summary: z.object({
    totalCount: count,
    returnedCount: count,
    correctedCount: count,
    pendingCount: count,
    masteredCount: count,
  }),
  items: z.array(classStudentMistakeItem),
});
export type ClassStudentMistakeItem = z.output<typeof classStudentMistakeItem>;
export type ClassStudentMistakesResponse = z.output<typeof classStudentMistakesResponse>;
export const adminOverview = z.object({
  users: z.object({
    total: count,
    admins: count,
    teachers: count,
    students: count,
    active: count,
    disabled: count,
  }),
  engines: z.object({
    total: count,
    shared: count,
    private: count,
    byKind: z.record(z.string(), count),
  }),
  teaching: z.object({
    classes: count,
    papers: count,
    batches: count,
    assignments: count,
    submissions: count,
    mistakes: count,
  }),
  usage: z.object({
    totalTokens: count,
    estimatedCostUsd: z.number().nonnegative(),
  }),
  brand: brandConfig,
});
export const adminClassSummary = z.object({
  id,
  name: title,
  code: classRoom.shape.code,
  ownerId: id,
  ownerUsername: z.string().nullable(),
  studentCount: count,
  assignmentCount: count,
  submittedCount: count,
  returnedCount: count,
  createdAt: date,
});
export const adminEngineSummary = provider.extend({
  ownerUsername: z.string().nullable(),
});
export type AdminOverview = z.output<typeof adminOverview>;
export type AdminClassSummary = z.output<typeof adminClassSummary>;
export type AdminEngineSummary = z.output<typeof adminEngineSummary>;
export const entities = {
  users: account,
  sessions: session,
  providers: storedProvider,
  promptTemplates: promptTemplate,
  classes: classRoom,
  memberships: membership,
  questions: poolQuestion,
  papers: paper,
  paperItems: paperItem,
  paperQuestions: paperQuestion,
  batches: batch,
  submissions: submission,
  questionResults: questionResult,
  assignments: assignment,
  assignmentSubmissions: assignmentSubmission,
  topics: topic,
  mistakes: mistake,
  documentPages: documentPage,
  spatialRegions: spatialRegion,
};
export type Entities = { [K in keyof typeof entities]: z.output<(typeof entities)[K]> };
export type EntityInput<K extends keyof Entities> = z.input<(typeof entities)[K]>;
export type Box = z.infer<typeof bbox>;
export type ErrorTag = z.output<typeof errorTag>;
export type RubricItem = z.output<typeof rubricItem>;
export type StepScoreItem = z.output<typeof stepScoreItem>;
export type PoolStatus = z.output<typeof poolStatus>;
export type OptionLayout = z.output<typeof optionLayout>;
export type AnswerSource = z.output<typeof answerSource>;
export type FigureKind = z.output<typeof figureKind>;
export type StructuredOption = z.output<typeof structuredOption>;
export type QuestionPart = z.output<typeof questionPart>;
export type DiagramSpec = z.output<typeof diagramSpec>;
export const ANCHOR_FALLBACK_POSITION_WARNING =
  '当前作答切片由题位纵坐标估算生成，建议核对原卷或手动重框';

export function extractResultPositionWarning(
  result: {
    positionWarning?: string | null;
    aiMeta?: { positionWarning?: string | null } | null;
    answerRegions?: readonly { source?: AnswerRegionSource; warning?: string | null }[] | null;
  } | null | undefined,
): string | null {
  if (!result) return null;
  const direct = result.positionWarning?.trim();
  if (direct) return direct;
  const fromMeta = result.aiMeta?.positionWarning?.trim();
  if (fromMeta) return fromMeta;
  const regions = result.answerRegions ?? [];
  for (const reg of regions) {
    const w = reg?.warning?.trim();
    if (w) return w;
  }
  if (regions.length > 0 && regions.every((reg) => reg?.source === 'anchor_fallback')) {
    return ANCHOR_FALLBACK_POSITION_WARNING;
  }
  return null;
}

export type AnswerRegion = z.output<typeof answerRegion>;
export type PartResult = z.output<typeof partResult>;
export type PoolQuestion = Entities['questions'];
export type PaperItem = Entities['paperItems'];
export type PoolQuestionEditMode = z.output<typeof poolQuestionEditMode>;
export type CreatePoolQuestionInput = z.input<typeof createPoolQuestionInput>;
export type UpdatePoolQuestionInput = z.input<typeof updatePoolQuestionInput>;
export type AssemblePaperItemInput = z.input<typeof assemblePaperItemInput>;
export type AssemblePaperInput = z.input<typeof assemblePaperInput>;
export type PromptScope = z.output<typeof promptScope>;
export type PromptTemplate = Entities['promptTemplates'];
export type PromptTemplateView = z.output<typeof promptTemplateView>;
export type PromptTemplateInput = z.input<typeof promptTemplateInput>;
export type PromptTemplatePatch = z.input<typeof promptTemplatePatch>;
export type PromptTemplateCloneInput = z.input<typeof promptTemplateCloneInput>;
export type PromptPreviewInput = z.input<typeof promptPreviewInput>;
export type PaperPatch = z.input<typeof paperPatch>;
export type BatchPatch = z.input<typeof batchPatch>;
export type RegradeOptions = z.output<typeof regradeOptions>;
export type RegradeInput = z.input<typeof regradeInput>;
export type Paper = Entities['papers'];
export type PaperQuestion = Entities['paperQuestions'];
export type Batch = Entities['batches'];
export type Submission = Entities['submissions'];
export type QuestionResult = Entities['questionResults'];
export type Mistake = Entities['mistakes'];
export type Assignment = Entities['assignments'];
export type AssignmentSubmission = Entities['assignmentSubmissions'];
export type AssignmentStatus = z.output<typeof assignmentStatus>;
export type AssignmentSubmissionState = z.output<typeof assignmentSubmissionState>;
export type AssignmentRosterState = z.output<typeof assignmentRosterState>;
export type RegisterStudentInput = z.input<typeof registerStudentInput>;
export type JoinClassInput = z.input<typeof joinClassInput>;
export type CreateAssignmentInput = z.input<typeof createAssignmentInput>;
export type UpdateAssignmentInput = z.input<typeof updateAssignmentInput>;
export type GradeAssignmentInput = z.input<typeof gradeAssignmentInput>;
export type ReturnAssignmentInput = z.input<typeof returnAssignmentInput>;
export type StudentSubmitAssignmentInput = z.input<typeof studentSubmitAssignmentInput>;
export type StudentCorrectionInput = z.input<typeof studentCorrectionInput>;
export type StudentMistakePatch = z.input<typeof studentMistakePatch>;
export type StudentClassView = z.output<typeof studentClassView>;
export type AssignmentCounts = z.output<typeof assignmentCounts>;
export type AssignmentSummaryView = z.output<typeof assignmentSummaryView>;
export type AssignmentRosterRow = z.output<typeof assignmentRosterRow>;
export type AssignmentDetailView = z.output<typeof assignmentDetailView>;
export type GradeAssignmentResult = z.output<typeof gradeAssignmentResult>;
export type ReturnAssignmentResult = z.output<typeof returnAssignmentResult>;
export type StudentAssignmentListItem = z.output<typeof studentAssignmentListItem>;
export type StudentAssignmentQuestionPartSnapshot = z.output<typeof studentAssignmentQuestionPartSnapshot>;
export type StudentAssignmentQuestionSnapshot = z.output<typeof studentAssignmentQuestionSnapshot>;
export type StudentAssignmentDetailView = z.output<typeof studentAssignmentDetailView>;
export type StudentMistakeView = z.output<typeof studentMistakeView>;
export type User = z.output<typeof user>;
export type Provider = z.output<typeof provider>;
export type ClassRoom = z.output<typeof classRoom>;
export type Topic = z.output<typeof topic>;
export type BatchSummary = z.output<typeof batchSummary>;
export const paperDetail = paper.extend({ questions: z.array(paperQuestion) });
export const reportGate = z.object({
  canGenerate: z.boolean(),
  blockers: z.array(z.object({
    submissionId: z.string(), studentId: id.nullable(), label: z.string(),
    resultId: z.string(), questionNo: z.string(), reviewState: z.string(),
  })),
});
const reportStat = z.object({
  applicableCount: count, affectedStudents: count, errorCount: count,
  errorRate: z.number().min(0).max(1), fullScoreRate: z.number().min(0).max(1),
});
export const batchReport = z.object({
  reportGate,
  questions: z.array(reportStat.extend({ questionNo })),
  topics: z.array(reportStat.extend({ topic: z.string() })),
});
export type BatchReport = z.output<typeof batchReport>;
export type ReportGate = z.output<typeof reportGate>;
export const batchDetail = batch.extend({
  reportGate: reportGate.optional(),
  paper: paper
    .pick({ id: true, title: true, subject: true, status: true })
    .extend({ sourceKind: paperSourceKind.optional() })
    .nullable(),
  submissions: z.array(submission),
  duplicatePages: z
    .object({
      groups: z
        .array(
          z.object({
            id: z.string().min(1),
            kind: z.enum(['full_duplicate', 'partial_duplicate']),
            entries: z.array(
              z.object({
                submissionId: id,
                studentId: id,
                studentName: title,
                label: title,
                pageIndex: z.number().int().positive(),
                sha256Prefix: z.string().regex(/^[a-f0-9]{12}$/),
              }),
            ),
          }),
        )
        .default([]),
    })
    .optional(),
});
export const submissionDetail = submission.extend({
  results: z.array(questionResult.extend({
    paperQuestion: paperQuestion.extend({ fromPool: z.boolean().optional() }).nullable(),
  })),
});
export type PaperDetail = z.output<typeof paperDetail>;
export type BatchDetail = z.output<typeof batchDetail>;
export type SubmissionDetail = z.output<typeof submissionDetail>;
export const progressEvent = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('paper'),
    paperId: id,
    status: paperStatus,
    progressText: z.string(),
    pageCount: count.max(200).optional(),
  }),
  z.object({
    type: z.literal('submission'),
    batchId: id,
    submissionId: id,
    status: submissionStatus,
    progressText: z.string(),
    pageCount: count.max(200).optional(),
  }),
  z.object({ type: z.literal('result'), batchId: id, submissionId: id, resultId: id, status: resultStatus }),
  z.object({
    type: z.literal('batch_draft'),
    batchId: id,
    status: z.enum(['solving', 'ready', 'failed', 'cleared']),
    progressText: z.string(),
  }),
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
export const stepChainInput = z.strictObject({
  steps: z.array(safeText(1200).min(1)).min(2).max(20),
  domain: z.enum(['real', 'complex']).optional(),
  variables: z
    .array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,23}$/))
    .max(8)
    .optional(),
});
export const stepChainTransition = z.object({
  from_index: z.number().int().nonnegative(),
  to_index: z.number().int().positive(),
  equivalent: z.boolean().nullable(),
  counterexample: z.record(z.string(), z.number()).nullable().optional(),
  error: z.string().nullable().optional(),
});
export const stepChainOutput = z.object({
  all_equivalent: z.boolean().nullable(),
  first_error_index: z.number().int().positive().nullable(),
  transitions: z.array(stepChainTransition).default([]),
  error: z.string().nullable().optional(),
});
export type StepChainInput = z.input<typeof stepChainInput>;
export type StepChainOutput = z.output<typeof stepChainOutput>;
export const toolInputs = {
  crop_and_zoom: z.strictObject({ page, bbox, scale: z.number().min(1).max(3).optional() }),
  verify_math: mathInput,
  verify_step_chain: stepChainInput,
  run_python_math: z.strictObject({ script: z.string().min(1).max(8000) }),
};
export * from './diagnostics.js';
export * from './fingerprint.js';
