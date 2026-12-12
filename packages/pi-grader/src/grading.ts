import {
  errorTag,
  figureBbox,
  id,
  normalizeQuestionNo,
  questionNo,
  STUDENT_STEPS_MAX_TOTAL_CHARS,
  verdict,
  z,
} from '@hongbi/schema';
import type {
  CalibrationExample,
  ErrorTag,
  FigureBbox,
  PaperQuestion,
  QuestionRecheck,
  QuestionResult,
  RubricItem,
  StepScoreItem,
} from '@hongbi/schema';
import type { ToolContext } from '@hongbi/grading-mcp';
import { deadline, isOutputTruncatedError } from './client.js';
import type { AskModel, PageImage } from './client.js';
import type { CropReferenceImageFn, RenderDiagramFn } from './diagram.js';
import { composeGradingPrompt } from './prompts.js';
import type { GradingStandardPartItem } from './prompts.js';

export interface EngineInput {
  ask: AskModel;
  pages: PageImage[];
  references?: PageImage[];
  promptBody?: string;
  signal?: AbortSignal;
  progress?: (text: string) => Promise<void>;
  onMeta?: (meta: NonNullable<QuestionResult['aiMeta']>) => void;
  renderDiagram?: RenderDiagramFn;
  cropReferenceImage?: CropReferenceImageFn;
}

export interface GradingInput extends EngineInput {
  questions?: (Pick<PaperQuestion, 'no' | 'maxScore' | 'stemLatex' | 'answerLatex' | 'analysisLatex'> & {
    rubric?: PaperQuestion['rubric'];
    parts?: readonly GradingStandardPartItem[];
  })[];
  calibrationExamples?: readonly CalibrationExample[];
  referenceText?: string;
  instructions?: string;
  highRes?: boolean;
  tools?: ToolContext;
  onAnswerSheetDetected?: (notice: string) => void;
}

export interface WindowOptions {
  highRes?: boolean;
  maxSingle?: number;
  windowSize?: number;
  stride?: number;
}

const isPositiveInt = (n: number) => Number.isInteger(n) && n >= 1;

export function windows<T>(pages: readonly T[], opts?: WindowOptions): T[][] {
  if (!pages.length || pages.length > 200) throw new Error('原卷页数不合法');
  const maxSingle = opts?.maxSingle ?? (opts?.highRes ? 4 : 8);
  const windowSize = opts?.windowSize ?? (opts?.highRes ? 4 : 6);
  const stride = opts?.stride ?? (opts?.highRes ? 3 : 5);
  if (!isPositiveInt(maxSingle) || !isPositiveInt(windowSize) || !isPositiveInt(stride)) {
    throw new Error('滑窗参数必须为正整数');
  }
  if (stride > windowSize) {
    throw new Error('滑窗步长不得大于窗口大小');
  }
  if (pages.length <= maxSingle) return [[...pages]];
  const result: T[][] = [];
  for (let i = 0; i < pages.length; i += stride) {
    result.push(pages.slice(i, i + windowSize));
    if (i + windowSize >= pages.length) break;
  }
  return result;
}

const MAX_SCORE_LIMIT = 100000;
const STUDENT_STEP_MAX_CHARS = 4000;
const REGRADE_SINGLE_MAX_PAGES = 6;
const REGRADE_SINGLE_MAX_BYTES = 20_000_000;
const CROSS_WINDOW_REVIEW_NOTE = '跨页窗口检测到续页或判分分歧，请核对完整作答或一键重批';

const stripNul = (s: string) => s.replace(/\u0000/g, '');
const normalizeRubricStep = (step: string) =>
  step.normalize('NFKC').replace(/\s+/gu, '').trim().toLowerCase();

const aiStepScoreSchema = z.object({
  stepId: id.optional(),
  step: z.string().trim().min(1).max(400),
  score: z.number().finite(),
  maxScore: z.number().finite(),
  note: z.string().max(1000).optional().default(''),
});

const lenientFigureBbox = z
  .array(z.number())
  .nullish()
  .catch(null)
  .transform((val): FigureBbox | null => {
    if (!Array.isArray(val)) return null;
    const parsed = figureBbox.safeParse(val);
    return parsed.success ? parsed.data : null;
  });

export const answerRegionKindSchema = z.enum(['work', 'annotated_figure']);
export type AnswerRegionKind = z.output<typeof answerRegionKindSchema>;

export const answerRegionSchema = z.object({
  page: z.number().int().min(1).max(200),
  bbox: figureBbox,
  kind: answerRegionKindSchema.default('work'),
});
export type AnswerRegion = z.output<typeof answerRegionSchema>;

const rawAnswerRegionSchema = z.object({
  page: z.number().int().optional(),
  bbox: z.array(z.number()).optional(),
  kind: z.string().optional(),
});

const lenientAnswerRegionsSchema = z
  .array(rawAnswerRegionSchema)
  .max(24)
  .optional()
  .default([])
  .catch([]);

const rawPartResultSchema = z
  .object({
    partId: z.string().trim().min(1).max(128).optional(),
    part_id: z.string().trim().min(1).max(128).optional(),
    partNo: z.string().trim().min(1).max(32).optional(),
    part_no: z.string().trim().min(1).max(32).optional(),
    verdict,
    score: z.number().finite().nullable(),
    maxScore: z.number().finite().optional(),
    max_score: z.number().finite().optional(),
    studentAnswerLatex: z.string().max(100000).optional(),
    student_answer_latex: z.string().max(100000).optional(),
    studentSteps: z.array(z.string().max(100000)).max(30).optional(),
    student_steps: z.array(z.string().max(100000)).max(30).optional(),
    stepScores: z.array(aiStepScoreSchema).max(20).optional(),
    step_scores: z.array(aiStepScoreSchema).max(20).optional(),
    errorTag: errorTag.nullish(),
    error_tag: errorTag.nullish(),
    comment: z.string().max(4000).optional().default(''),
  })
  .transform((p) => ({
    ...(p.partId ?? p.part_id ? { partId: p.partId ?? p.part_id } : {}),
    partNo: (p.partNo ?? p.part_no ?? '(1)').trim(),
    verdict: p.verdict,
    score: p.score,
    maxScore: p.maxScore ?? p.max_score ?? 0,
    studentAnswerLatex: stripNul(p.studentAnswerLatex ?? p.student_answer_latex ?? ''),
    studentSteps: (p.studentSteps ?? p.student_steps ?? [])
      .map((s) => stripNul(s).trim())
      .filter(Boolean),
    stepScores: (p.stepScores ?? p.step_scores ?? []).map((s) => ({
      ...(s.stepId ? { stepId: s.stepId } : {}),
      step: stripNul(s.step).trim(),
      score: s.score,
      maxScore: s.maxScore,
      note: stripNul(s.note ?? '').trim(),
    })),
    errorTag: p.verdict === 'correct' ? null : (p.errorTag ?? p.error_tag ?? null),
    comment: stripNul(p.comment ?? ''),
  }));

export interface GradedPartResult {
  partId?: string;
  partNo: string;
  verdict: QuestionResult['verdict'];
  score: number | null;
  maxScore: number;
  studentAnswerLatex: string;
  studentSteps: string[];
  stepScores: StepScoreItem[];
  errorTag: ErrorTag | null;
  comment: string;
}

// 宽容 Schema：自动剥离模型顺手输出的多余字段；page/pages 接受任意整数，在窗口校验处统一夹紧到合法范围
const rowSchema = z.object({
  question_no: questionNo,
  page: z.number().int().optional().default(1),
  pages: z.array(z.number().int()).max(40).optional().default([]),
  anchor_y: z.number().min(0).max(1000).nullish(),
  answer_regions: lenientAnswerRegionsSchema,
  selected_option: z.string().max(32).nullish().catch(null),
  part_results: z.array(rawPartResultSchema).max(20).optional().default([]),
  verdict,
  score: z.number().finite().nullable(),
  max_score: z.number().finite(),
  needs_review: z.boolean().optional().default(false),
  student_answer_latex: z.string().max(100000).optional().default(''),
  student_steps: z.array(z.string().max(100000)).max(60).optional().default([]),
  step_scores: z.array(aiStepScoreSchema).max(30).optional().default([]),
  error_tag: errorTag.nullish(),
  comment: z.string().max(12000).optional().default(''),
  wrong_excerpt_latex: z.string().max(100000).nullish(),
  figure_bbox: lenientFigureBbox,
  figure_page: z.number().int().nullish().catch(null),
});

interface RubricMatchResult {
  errors: string[];
  stepScores: StepScoreItem[];
}

function matchStepScoresToRubric(
  questionNoRaw: string,
  stepScores: readonly StepScoreItem[],
  rubric: readonly RubricItem[],
): RubricMatchResult {
  if (!rubric.length) return { errors: [], stepScores: [...stepScores] };
  if (!stepScores.length) {
    return {
      errors: [
        `第 ${questionNoRaw} 题存在标准采分点（共 ${rubric.length} 步），必须逐项提交 step_scores（未得分步骤请填 score: 0，不可省略）`,
      ],
      stepScores: [],
    };
  }
  const byId = new Map(rubric.map((item) => [item.id, item]));
  const byStep = new Map<string, RubricItem[]>();
  for (const item of rubric) {
    const key = normalizeRubricStep(item.step);
    const list = byStep.get(key) ?? [];
    list.push(item);
    byStep.set(key, list);
  }
  const matchedRubricIds = new Set<string>();
  const errors: string[] = [];
  const normalizedScores: StepScoreItem[] = [];
  for (const s of stepScores) {
    let target: RubricItem | undefined;
    if (s.stepId) {
      target = byId.get(s.stepId);
      if (!target) {
        errors.push(
          `第 ${questionNoRaw} 题采分点 stepId「${s.stepId}」（${s.step}）不在标准 rubric 中，禁止新增幽灵采分点`,
        );
        normalizedScores.push(s);
        continue;
      }
      if (normalizeRubricStep(s.step) !== normalizeRubricStep(target.step)) {
        errors.push(
          `第 ${questionNoRaw} 题采分点 stepId「${target.id}」与步骤名称「${s.step}」冲突，标准名称应为「${target.step}」，请修正后重新提交`,
        );
      }
      if (matchedRubricIds.has(target.id)) {
        errors.push(`第 ${questionNoRaw} 题标准采分点「${target.id}: ${target.step}」重复提交`);
        normalizedScores.push(s);
        continue;
      }
    } else {
      const candidates = byStep.get(normalizeRubricStep(s.step));
      if (!candidates?.length) {
        errors.push(
          `第 ${questionNoRaw} 题步骤「${s.step}」未匹配到标准 rubric 的任何采分点，请按标准 stepId 与名称提交`,
        );
        normalizedScores.push(s);
        continue;
      }
      if (candidates.length > 1) {
        errors.push(
          `第 ${questionNoRaw} 题标准 rubric 存在多个同名步骤「${s.step}」，请明确提交对应 stepId（${candidates.map((c) => c.id).join('、')}）后重新提交`,
        );
        normalizedScores.push(s);
        continue;
      }
      target = candidates[0];
      if (matchedRubricIds.has(target.id)) {
        errors.push(`第 ${questionNoRaw} 题步骤「${s.step}」与标准采分点重复提交`);
        normalizedScores.push(s);
        continue;
      }
    }
    matchedRubricIds.add(target.id);
    // ID 优先校验名称；仅按文本唯一命中的行回填标准 stepId 与标准名称，避免班级统计分桶漂移
    normalizedScores.push({ ...s, stepId: target.id, step: target.step });
    if (Math.abs(s.maxScore - target.points) > 0.001) {
      errors.push(
        `第 ${questionNoRaw} 题采分点「${target.id}: ${target.step}」满分(${s.maxScore})与标准分值(${target.points})不一致，请修正 maxScore 为 ${target.points}`,
      );
    }
  }
  const missing = rubric.filter((item) => !matchedRubricIds.has(item.id));
  if (missing.length > 0) {
    errors.push(
      `第 ${questionNoRaw} 题遗漏标准采分点：${missing.map((m) => `${m.id}(${m.step})`).join('、')}；未得分步骤须填写 score: 0，不可省略`,
    );
  }
  return { errors, stepScores: normalizedScores };
}

const gradesSchema = (minResults: number, standards?: readonly Standard[]) =>
  z
    .object({
      results: z.array(rowSchema).min(minResults).max(500),
      answer_sheet_without_stems: z.boolean().optional().default(false),
      answer_sheet_notice: z.string().max(400).optional().default(''),
    })
    .superRefine((data, ctx) => {
      data.results.forEach((r, idx) => {
        // 1. 清洗并校验 student_steps（单条 <= 4000，逐题总字符 <= 24000）
        let studentStepsChars = 0;
        r.student_steps.forEach((rawStep, stepIdx) => {
          const clean = stripNul(rawStep).trim();
          if (clean.length > STUDENT_STEP_MAX_CHARS) {
            ctx.addIssue({
              code: 'custom',
              path: ['results', idx, 'student_steps', stepIdx],
              message: `第 ${r.question_no} 题第 ${stepIdx + 1} 条学生步骤(${clean.length} 字)超过 ${STUDENT_STEP_MAX_CHARS} 字上限，请精简后重新提交`,
            });
          }
          studentStepsChars += clean.length;
        });
        if (studentStepsChars > STUDENT_STEPS_MAX_TOTAL_CHARS) {
          ctx.addIssue({
            code: 'custom',
            path: ['results', idx, 'student_steps'],
            message: `第 ${r.question_no} 题学生步骤总字数(${studentStepsChars})超过 ${STUDENT_STEPS_MAX_TOTAL_CHARS} 字上限，请精简后重新提交`,
          });
        }

        // 2. 清洗并校验 step_scores（去 NUL、非空步骤名、合法分数范围、唯一 stepId、总分一致）
        const seenStepIds = new Set<string>();
        let sum = 0;
        const cleanedStepScores: StepScoreItem[] = [];
        r.step_scores.forEach((s, stepIdx) => {
          const cleanStep = stripNul(s.step).trim();
          const cleanNote = stripNul(s.note ?? '').trim();
          if (!cleanStep) {
            ctx.addIssue({
              code: 'custom',
              path: ['results', idx, 'step_scores', stepIdx, 'step'],
              message: `第 ${r.question_no} 题第 ${stepIdx + 1} 个采分点名称为空，请填写有效步骤名后重新提交`,
            });
          } else if (cleanStep.length > 400) {
            ctx.addIssue({
              code: 'custom',
              path: ['results', idx, 'step_scores', stepIdx, 'step'],
              message: `第 ${r.question_no} 题第 ${stepIdx + 1} 个采分点名称超过 400 字上限`,
            });
          }
          if (cleanNote.length > 1000) {
            ctx.addIssue({
              code: 'custom',
              path: ['results', idx, 'step_scores', stepIdx, 'note'],
              message: `第 ${r.question_no} 题第 ${stepIdx + 1} 个采分点备注超过 1000 字上限`,
            });
          }
          if (
            s.maxScore < 0 ||
            s.maxScore > MAX_SCORE_LIMIT ||
            s.score < 0 ||
            s.score > s.maxScore ||
            s.score > MAX_SCORE_LIMIT
          ) {
            ctx.addIssue({
              code: 'custom',
              path: ['results', idx, 'step_scores', stepIdx],
              message: `第 ${r.question_no} 题第 ${stepIdx + 1} 个采分点「${cleanStep || stepIdx + 1}」得分(${s.score})不在合法范围 [0, ${s.maxScore}]（且上限 ${MAX_SCORE_LIMIT}）内，请修正后重新提交`,
            });
          }
          if (s.stepId) {
            if (seenStepIds.has(s.stepId)) {
              ctx.addIssue({
                code: 'custom',
                path: ['results', idx, 'step_scores', stepIdx, 'stepId'],
                message: `第 ${r.question_no} 题采分点 stepId「${s.stepId}」重复，请去重后重新提交`,
              });
            } else {
              seenStepIds.add(s.stepId);
            }
          }
          sum += s.score;
          cleanedStepScores.push({
            ...(s.stepId ? { stepId: s.stepId } : {}),
            step: cleanStep,
            score: s.score,
            maxScore: s.maxScore,
            note: cleanNote,
          });
        });

        if (r.step_scores.length > 0 && r.score !== null && Math.abs(sum - r.score) > 0.01) {
          ctx.addIssue({
            code: 'custom',
            path: ['results', idx, 'step_scores'],
            message: `第 ${r.question_no} 题过程分合计(${Number(sum.toFixed(2))})与总分(${r.score})不一致，请确保各步 score 之和等于本题 score 后重新提交`,
          });
        }

        // 2b. 复合大题 part_results 分值范围与合分一致性校验
        if (r.part_results.length > 0) {
          let partSum = 0;
          let allScored = true;
          r.part_results.forEach((pr, pIdx) => {
            if (
              pr.maxScore < 0 ||
              pr.maxScore > MAX_SCORE_LIMIT ||
              (pr.score !== null && (pr.score < 0 || pr.score > pr.maxScore || pr.score > MAX_SCORE_LIMIT))
            ) {
              ctx.addIssue({
                code: 'custom',
                path: ['results', idx, 'part_results', pIdx],
                message: `第 ${r.question_no} 题小问 ${pr.partNo} 得分(${pr.score})不在合法范围 [0, ${pr.maxScore}] 内`,
              });
            }
            if (pr.score === null) {
              allScored = false;
            } else {
              partSum += pr.score;
            }
          });
          if (allScored && r.score !== null && Math.abs(partSum - r.score) > 0.01) {
            ctx.addIssue({
              code: 'custom',
              path: ['results', idx, 'part_results'],
              message: `第 ${r.question_no} 题各小问得分合计(${Number(partSum.toFixed(2))})与母题总分(${r.score})不一致，请修正后重新提交`,
            });
          }
        }

        // 3. 标准题带有非空 rubric 时，严格校验采分点覆盖与步骤满分一致
        const standard = matchStandard(r.question_no, standards);
        if (standard?.rubric?.length) {
          const isUnscoredReview =
            r.score === null && r.verdict === 'review' && r.step_scores.length === 0;
          if (!isUnscoredReview) {
            const rubricMatch = matchStepScoresToRubric(
              r.question_no,
              cleanedStepScores,
              standard.rubric,
            );
            r.step_scores = rubricMatch.stepScores;
            for (const msg of rubricMatch.errors) {
              ctx.addIssue({
                code: 'custom',
                path: ['results', idx, 'step_scores'],
                message: msg,
              });
            }
          }
        }
      });
    });

const stripQuestionDecor = (no: string) =>
  normalizeQuestionNo(no).replace(/^第|题$/g, '');

/** 先按标准题号精确匹配，再对全局唯一命中应用去“第/题”规范化匹配 */
function matchStandard<T extends Pick<PaperQuestion, 'no'>>(
  questionNoRaw: string,
  standards: readonly T[] | undefined,
): T | undefined {
  if (!standards?.length) return undefined;
  const exactKey = normalizeQuestionNo(questionNoRaw);
  const exact = standards.find((q) => normalizeQuestionNo(q.no) === exactKey);
  if (exact) return exact;
  const bare = stripQuestionDecor(questionNoRaw);
  if (!bare) return undefined;
  const hits = standards.filter((q) => stripQuestionDecor(q.no) === bare);
  return hits.length === 1 ? hits[0] : undefined;
}

/** 单题重批时仅筛选匹配目标题号的标准题（精确命中 > 同大题小问 > 父题），严禁把整卷无关题干与解析塞进上下文 */
function selectStandardsForOnly<T extends Pick<PaperQuestion, 'no'>>(
  only: string,
  standards: readonly T[] | undefined,
): T[] | undefined {
  if (!standards?.length) return undefined;
  const exact = matchStandard(only, standards);
  if (exact) return [exact];
  const bare = stripQuestionDecor(only);
  if (!bare) return undefined;
  const escapedBare = bare.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const subPattern = new RegExp(`^${escapedBare}(?=[(\\[.\\-_、])`, 'u');
  const children = standards.filter((q) => subPattern.test(stripQuestionDecor(q.no)));
  if (children.length > 0) return children;
  const parentBare = bare.replace(/(?:\([^)]*\)|\[[^\]]*\]|[.-]\d+)$/u, '');
  if (parentBare && parentBare !== bare) {
    const parent = matchStandard(parentBare, standards);
    if (parent) return [parent];
  }
  return undefined;
}

async function gradeWindow(
  input: GradingInput,
  pages: PageImage[],
  signal: AbortSignal,
  only?: string,
  scanning = false,
  expectedMaxScore?: number,
) {
  const scopedQuestions = only ? selectStandardsForOnly(only, input.questions) : input.questions;
  const standards = scopedQuestions?.map(
    ({ no, maxScore, stemLatex, answerLatex, analysisLatex, rubric, parts }) => ({
      no,
      maxScore,
      stemLatex,
      answerLatex,
      analysisLatex,
      ...(rubric?.length ? { rubric } : {}),
      ...(parts?.length ? { parts } : {}),
    }),
  );
  const matchedOnlyStandard = only ? matchStandard(only, scopedQuestions) : undefined;
  const hasTextAnswerForOnly = Boolean(matchedOnlyStandard?.answerLatex?.trim());
  const effectiveReferences = hasTextAnswerForOnly ? [] : (input.references ?? []);
  const prompt = composeGradingPrompt({
    templateBody: input.promptBody,
    instructions: input.instructions,
    standards,
    calibrationExamples: input.calibrationExamples,
    referenceText: input.referenceText,
    only,
    scanning,
    expectedMaxScore,
  });

  const allowedPages = pages.map((p) => p.page);
  const allowedSet = new Set(allowedPages);
  const ctx = input.tools;
  const tools = ctx
    ? {
        py: ctx.py,
        readPage: (pageNum: number, s?: AbortSignal) => {
          if (!allowedSet.has(pageNum)) throw new Error('超出当前批改页范围');
          return ctx.readPage(pageNum, s);
        },
      }
    : undefined;

  const rangeLabel = `第 ${pages[0].page}–${pages.at(-1)!.page} 页`;
  await input.progress?.(`正在批改${rangeLabel}`);
  let meta: QuestionResult['aiMeta'] = null;
  const allowEmpty = scanning || !only;
  const schema = gradesSchema(allowEmpty ? 0 : 1, standards);
  const raw = await input.ask({
    system: prompt,
    pages,
    references: effectiveReferences,
    tools,
    imageDetail: 'high',
    maxCropCalls: only ? 2 : 6,
    ...(only ? { maxTurns: 8 } : {}),
    signal,
    onMeta: (m) => {
      meta = m;
      input.onMeta?.(m);
    },
    onProgress: (text) => input.progress?.(`${rangeLabel} · ${text}`),
    shape: z.toJSONSchema(schema, { io: 'input' }),
    validate: (payload) => schema.parse(payload),
  });
  signal.throwIfAborted();

  const { results, answer_sheet_without_stems, answer_sheet_notice } = schema.parse(raw);
  const hasStandards = Boolean(standards?.length);
  if (answer_sheet_without_stems && !hasStandards) {
    const notice =
      stripNul(answer_sheet_notice).trim() ||
      '检测到上传图片疑似为纯答题卡或纯答题纸，缺少原题题干与图形条件，建议先关联题库试卷后再重新批改。';
    input.onAnswerSheetDetected?.(notice);
  }
  const rows = results.map((r) => {
    const pageValid = allowedSet.has(r.page);
    const safePage = pageValid ? r.page : allowedPages[0];
    const invalidExtraPages = r.pages.filter((p) => !allowedSet.has(p));
    const droppedPages = [...new Set([...(pageValid ? [] : [r.page]), ...invalidExtraPages])];
    const hasInvalidExtraPages = invalidExtraPages.length > 0;
    const hasIncompletePages = droppedPages.length > 0;
    const validExtraPages = r.pages.filter((p) => allowedSet.has(p));

    // 解析二维作答区域（含原图辅助线），并实现与 anchorY 的双向兼容
    const parsedRegions: AnswerRegion[] = [];
    const seenRegionKeys = new Set<string>();
    for (const rawReg of r.answer_regions) {
      const boxParsed = figureBbox.safeParse(rawReg.bbox);
      if (!boxParsed.success) continue;
      const regPage =
        rawReg.page !== undefined && allowedSet.has(rawReg.page) ? rawReg.page : safePage;
      const regKind: AnswerRegionKind =
        rawReg.kind === 'annotated_figure' ? 'annotated_figure' : 'work';
      const dedupKey = `${regPage}:${boxParsed.data.join(',')}:${regKind}`;
      if (seenRegionKeys.has(dedupKey)) continue;
      seenRegionKeys.add(dedupKey);
      parsedRegions.push({ page: regPage, bbox: boxParsed.data, kind: regKind });
    }

    let resolvedAnchorY: number | null = pageValid ? (r.anchor_y ?? null) : null;
    if (parsedRegions.length === 0 && resolvedAnchorY !== null) {
      const y1 = Math.max(0, Math.min(940, Math.round(resolvedAnchorY - 35)));
      const y2 = Math.min(1000, Math.max(y1 + 40, Math.round(resolvedAnchorY + 85)));
      parsedRegions.push({ page: safePage, bbox: [40, y1, 960, y2], kind: 'work' });
    } else if (parsedRegions.length > 0 && resolvedAnchorY === null && pageValid) {
      const primary = parsedRegions.find((rg) => rg.page === safePage) ?? parsedRegions[0];
      const midY = (primary.bbox[1] + primary.bbox[3]) / 2;
      resolvedAnchorY = Math.max(0, Math.min(1000, Math.round(midY * 10) / 10));
    }

    const regionPages = parsedRegions.map((rg) => rg.page);
    const normalizedPages = [...new Set([safePage, ...validExtraPages, ...regionPages])].sort(
      (a, b) => a - b,
    );
    const rawSelected = r.selected_option?.trim().toUpperCase() || null;
    const selectedOption = rawSelected
      ? rawSelected.replace(/^[（([.\s]+|[)）\].\s]+$/g, '') || null
      : null;
    const partResults: GradedPartResult[] = r.part_results;
    const standard = matchStandard(r.question_no, standards);
    const badFreeScore =
      !standard &&
      (r.max_score < 0 ||
        r.max_score > MAX_SCORE_LIMIT ||
        (r.score !== null && (r.score < 0 || r.score > r.max_score || r.score > MAX_SCORE_LIMIT)));

    const needsReview =
      r.needs_review ||
      r.verdict === 'review' ||
      r.score === null ||
      !pageValid ||
      hasInvalidExtraPages ||
      badFreeScore;
    const finalVerdict = badFreeScore ? ('review' as const) : r.verdict;
    const finalScore = badFreeScore ? null : r.score;
    const finalMaxScore = badFreeScore
      ? Math.min(MAX_SCORE_LIMIT, Math.max(0, r.max_score))
      : r.max_score;
    const finalErrorTag = finalVerdict === 'correct' ? null : (r.error_tag ?? null);
    const studentSteps = r.student_steps.map((s) => stripNul(s).trim()).filter(Boolean);
    const stepScores = r.step_scores.map((s) => ({
      ...(s.stepId ? { stepId: s.stepId } : {}),
      step: stripNul(s.step).trim(),
      score: s.score,
      maxScore: s.maxScore,
      note: stripNul(s.note ?? '').trim(),
    }));

    const rawExcerpt = r.wrong_excerpt_latex?.trim() || null;
    // 绑卷 SSOT：已绑定标准卷时严禁重复抄写题干或裁图，统一从题库取题干与配图
    const excerpt =
      !hasStandards && !standard && (finalVerdict !== 'correct' || needsReview)
        ? rawExcerpt || (r.comment.trim() || r.student_answer_latex.trim() || `第 ${r.question_no} 题`)
        : null;
    const resolvedFigureBbox: FigureBbox | null =
      !hasStandards && !standard && (finalVerdict !== 'correct' || needsReview)
        ? (r.figure_bbox ?? null)
        : null;
    const resolvedFigurePage: number | null = resolvedFigureBbox
      ? r.figure_page != null && allowedSet.has(r.figure_page)
        ? r.figure_page
        : safePage
      : null;

    // 保留模型原始题号，交由 reconcileGrades 按写入时最新标准卷统一归并
    return {
      aiMeta: meta as QuestionResult['aiMeta'],
      questionNo: r.question_no,
      page: safePage,
      pages: normalizedPages,
      anchorY: resolvedAnchorY,
      answerRegions: parsedRegions,
      selectedOption,
      ...(partResults.length > 0 ? { partResults } : {}),
      verdict: finalVerdict,
      score: finalScore,
      maxScore: finalMaxScore,
      status: needsReview ? ('needs_review' as const) : ('ok' as const),
      studentAnswerLatex: stripNul(r.student_answer_latex),
      studentSteps,
      stepScores,
      stepScoresOverridden: false,
      errorTag: finalErrorTag,
      comment: [
        stripNul(r.comment),
        !pageValid ? `模型标注页码(${r.page})超出范围，已暂定第 ${safePage} 页，请核对` : '',
        hasInvalidExtraPages
          ? `模型标注跨页页码(${[...new Set(invalidExtraPages)].join(',')})超出范围，已过滤，请核对`
          : '',
        badFreeScore ? `模型得分(${r.score}/${r.max_score})异常，请人工核对` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      wrongExcerptLatex: excerpt ? stripNul(excerpt) : null,
      ...(resolvedFigureBbox ? { figureBbox: resolvedFigureBbox, figurePage: resolvedFigurePage } : {}),
      ...(hasIncompletePages ? { hasIncompletePages: true, droppedPages } : {}),
    };
  });
  return { rows, meta };
}

export interface GradedQuestion {
  aiMeta: QuestionResult['aiMeta'];
  questionNo: string;
  page: number;
  pages?: number[];
  anchorY: number | null;
  answerRegions?: AnswerRegion[];
  selectedOption?: string | null;
  partResults?: GradedPartResult[];
  verdict: QuestionResult['verdict'];
  score: number | null;
  maxScore: number;
  status: 'ok' | 'needs_review';
  studentAnswerLatex: string;
  studentSteps?: string[];
  stepScores?: StepScoreItem[];
  stepScoresOverridden?: boolean;
  errorTag?: ErrorTag | null;
  comment: string;
  wrongExcerptLatex: string | null;
  figureBbox?: FigureBbox | null;
  figurePage?: number | null;
  recheck?: QuestionRecheck | null;
  /** 非持久化内部标记：主审曾报告越界/溢出被截断页码，复核阶段须据此跳过防残页误判 */
  hasIncompletePages?: boolean;
  pageOverflowed?: boolean;
  droppedPages?: number[];
}

function haveStepScoreDisagreement(a: readonly StepScoreItem[], b: readonly StepScoreItem[]): boolean {
  if (a.length !== b.length) return true;
  if (!a.length) return false;
  const remaining = [...b];
  for (const left of a) {
    const index = remaining.findIndex((right) =>
      left.stepId && right.stepId
        ? left.stepId === right.stepId
        : normalizeRubricStep(left.step) === normalizeRubricStep(right.step),
    );
    if (index < 0) return true;
    const [right] = remaining.splice(index, 1);
    if (
      normalizeRubricStep(left.step) !== normalizeRubricStep(right.step) ||
      Math.abs(left.score - right.score) > 0.001 ||
      Math.abs(left.maxScore - right.maxScore) > 0.001
    ) {
      return true;
    }
  }
  return false;
}

function mergeAnswerRegions(
  a?: readonly AnswerRegion[],
  b?: readonly AnswerRegion[],
): AnswerRegion[] | undefined {
  const combined = [...(a ?? []), ...(b ?? [])];
  if (!combined.length) return undefined;
  const seen = new Set<string>();
  const out: AnswerRegion[] = [];
  for (const reg of combined) {
    const key = `${reg.page}:${reg.bbox.join(',')}:${reg.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(reg);
  }
  return out;
}

function mergeDuplicateQuestion(existing: GradedQuestion, incoming: GradedQuestion): GradedQuestion {
  const existingPages = existing.pages?.length ? existing.pages : [existing.page];
  const incomingPages = incoming.pages?.length ? incoming.pages : [incoming.page];
  const existingPageSet = new Set(existingPages);
  const addedPages = incomingPages.filter((p) => !existingPageSet.has(p));
  const mergedPages = [...new Set([...existingPages, ...incomingPages])].sort((a, b) => a - b);
  const hasDisagreement =
    existing.score !== incoming.score ||
    existing.verdict !== incoming.verdict ||
    haveStepScoreDisagreement(existing.stepScores ?? [], incoming.stepScores ?? []);
  const mergedMeta = mergeAiMetaCalls(existing.aiMeta, incoming.aiMeta);
  const eitherNeedsReview = existing.status === 'needs_review' || incoming.status === 'needs_review';

  const stepCompleteness = (row: GradedQuestion) =>
    (row.studentSteps?.length ?? 0) + (row.stepScores?.length ?? 0);
  const existingStepsCount = stepCompleteness(existing);
  const incomingStepsCount = stepCompleteness(incoming);

  const stickyOverflow = Boolean(existing.pageOverflowed || incoming.pageOverflowed);
  const mergedSet = new Set(mergedPages);
  const remainingDropped = [
    ...new Set([...(existing.droppedPages ?? []), ...(incoming.droppedPages ?? [])]),
  ].filter((p) => !mergedSet.has(p));
  const mergedIncomplete =
    stickyOverflow ||
    remainingDropped.length > 0 ||
    (Boolean(existing.hasIncompletePages) && !existing.droppedPages?.length) ||
    (Boolean(incoming.hasIncompletePages) && !incoming.droppedPages?.length);

  if (addedPages.length === 0 && !hasDisagreement && !eitherNeedsReview) {
    // 同页、同分、同判定也保留抄录与步骤证据更完整的一方，且无需多余降级复核
    const preferred =
      incomingPages.length > existingPages.length ||
      (incomingPages.length === existingPages.length && incomingStepsCount > existingStepsCount)
        ? incoming
        : existing;
    return {
      ...preferred,
      pages: mergedPages,
      ...(mergeAnswerRegions(existing.answerRegions, incoming.answerRegions)
        ? { answerRegions: mergeAnswerRegions(existing.answerRegions, incoming.answerRegions) }
        : {}),
      selectedOption: preferred.selectedOption ?? existing.selectedOption ?? incoming.selectedOption ?? null,
      ...(preferred.partResults?.length
        ? { partResults: preferred.partResults }
        : existing.partResults?.length
          ? { partResults: existing.partResults }
          : incoming.partResults?.length
            ? { partResults: incoming.partResults }
            : {}),
      aiMeta: mergedMeta,
      ...(preferred.figureBbox
        ? { figureBbox: preferred.figureBbox, figurePage: preferred.figurePage }
        : existing.figureBbox
          ? { figureBbox: existing.figureBbox, figurePage: existing.figurePage }
          : incoming.figureBbox
            ? { figureBbox: incoming.figureBbox, figurePage: incoming.figurePage }
            : {}),
      hasIncompletePages: mergedIncomplete || undefined,
      pageOverflowed: stickyOverflow || undefined,
      droppedPages: remainingDropped.length > 0 ? remainingDropped : undefined,
    };
  }

  // 优先保留跨页证据与步骤更完整的窗口；仅在同等完整度时倾向带复核标记或较后窗口，绝不让单页残缺片段覆盖更完整解答
  const pickIncoming =
    incomingPages.length > existingPages.length ||
    (incomingPages.length === existingPages.length &&
      (incomingStepsCount > existingStepsCount ||
        (incomingStepsCount === existingStepsCount &&
          (incoming.status === 'needs_review' || existing.status !== 'needs_review'))));
  const chosen = pickIncoming ? incoming : existing;
  const chosenPages = chosen.pages?.length ? chosen.pages : [chosen.page];
  const pageOverflow = mergedPages.length > 40;
  const finalPages = pageOverflow ? chosenPages : mergedPages;
  const finalPageSet = new Set(finalPages);
  const finalDropped = [
    ...new Set([
      ...remainingDropped,
      ...(pageOverflow ? mergedPages.filter((p) => !finalPageSet.has(p)) : []),
    ]),
  ].filter((p) => !finalPageSet.has(p));
  const finalOverflowed = stickyOverflow || pageOverflow;
  const commentParts = [chosen.comment];
  if (hasDisagreement || addedPages.length > 0) commentParts.push(CROSS_WINDOW_REVIEW_NOTE);
  if (pageOverflow) {
    commentParts.push(
      `跨窗页码并集超过 40 页上限，已仅保留当前判分依据页并转人工复核；完整页码证据：${mergedPages.join(',')}`,
    );
  }
  if (!hasDisagreement && addedPages.length === 0 && eitherNeedsReview) {
    commentParts.push('不同批改窗口至少一方要求人工复核，请核对本题的判分与步骤依据');
  }
  const comment = [...new Set(commentParts.filter(Boolean))].join('\n');

  return {
    ...chosen,
    // 并集超容量时显式记录完整证据并降级待核，保留可持久化的判分依据页，并持久化 pageOverflowed + 全部被截断页码防止后续窗口误清除
    pages: finalPages,
    ...(mergeAnswerRegions(existing.answerRegions, incoming.answerRegions)
      ? { answerRegions: mergeAnswerRegions(existing.answerRegions, incoming.answerRegions) }
      : {}),
    selectedOption: chosen.selectedOption ?? existing.selectedOption ?? incoming.selectedOption ?? null,
    ...(chosen.partResults?.length
      ? { partResults: chosen.partResults }
      : existing.partResults?.length
        ? { partResults: existing.partResults }
        : incoming.partResults?.length
          ? { partResults: incoming.partResults }
          : {}),
    status: 'needs_review',
    comment,
    aiMeta: mergedMeta,
    ...(chosen.figureBbox
      ? { figureBbox: chosen.figureBbox, figurePage: chosen.figurePage }
      : existing.figureBbox
        ? { figureBbox: existing.figureBbox, figurePage: existing.figurePage }
        : incoming.figureBbox
          ? { figureBbox: incoming.figureBbox, figurePage: incoming.figurePage }
          : {}),
    hasIncompletePages: finalOverflowed || finalDropped.length > 0 || mergedIncomplete || undefined,
    pageOverflowed: finalOverflowed || undefined,
    droppedPages: finalDropped.length > 0 ? finalDropped : undefined,
  };
}

export async function gradeWindows(input: GradingInput) {
  const unique = new Map<string, GradedQuestion>();
  const windowMetas: NonNullable<QuestionResult['aiMeta']>[] = [];
  const queue: PageImage[][] = windows(input.pages, { highRes: input.highRes });
  while (queue.length > 0) {
    const pages = queue.shift()!;
    const signal = deadline(input.signal);
    signal.throwIfAborted();
    try {
      const { rows, meta } = await gradeWindow(input, pages, signal);
      if (meta) windowMetas.push(meta);
      for (const r of rows) {
        const key = normalizeQuestionNo(r.questionNo);
        const existing = unique.get(key);
        if (!existing) {
          unique.set(key, r);
        } else {
          unique.set(key, mergeDuplicateQuestion(existing, r));
        }
      }
    } catch (err) {
      if (pages.length > 1 && isOutputTruncatedError(err)) {
        const mid = Math.ceil(pages.length / 2);
        const rangeLabel = `第 ${pages[0].page}–${pages.at(-1)!.page} 页`;
        await input.progress?.(`${rangeLabel} 输出达到长度上限，自动拆分为两段重试`);
        queue.unshift(pages.slice(0, mid), pages.slice(mid));
        continue;
      }
      throw err;
    }
  }
  if (!input.questions?.length && unique.size === 0) {
    throw new Error('未在原卷中识别到可批改的题目，请检查是否为空白页或纯答题卡');
  }
  // 后续滑窗若只返回空结果或未挂入任何题目的调用，将其窗口调用用量挂载到首题 aiMeta.extraCalls，确保整卷多窗口耗时/Token/费用零丢失
  if (windowMetas.length > 0 && unique.size > 0) {
    const attachedObjects = new Set<NonNullable<QuestionResult['aiMeta']>>();
    const attachedIds = new Set<string>();
    for (const row of unique.values()) {
      if (row.aiMeta) {
        attachedObjects.add(row.aiMeta);
        if (row.aiMeta.callId) attachedIds.add(row.aiMeta.callId);
        for (const ex of row.aiMeta.extraCalls ?? []) attachedIds.add(ex.callId);
      }
    }
    const orphanCalls = windowMetas
      .filter((m) => !attachedObjects.has(m) && (!m.callId || !attachedIds.has(m.callId)))
      .map((m, idx) => ({
        callId: m.callId ?? `win-extra-${idx}-${m.durationMs}-${m.inputTokens}-${m.outputTokens}`,
        durationMs: m.durationMs,
        inputTokens: m.inputTokens,
        ...(m.cachedInputTokens !== undefined ? { cachedInputTokens: m.cachedInputTokens } : {}),
        outputTokens: m.outputTokens,
        ...(m.costUsd !== undefined ? { costUsd: m.costUsd } : {}),
      }));
    if (orphanCalls.length > 0) {
      for (const [k, row] of unique) {
        if (row.aiMeta) {
          unique.set(k, {
            ...row,
            aiMeta: {
              ...row.aiMeta,
              extraCalls: [...(row.aiMeta.extraCalls ?? []), ...orphanCalls],
            },
          });
          break;
        }
      }
    }
  }
  return unique;
}

type Standard = Pick<PaperQuestion, 'no' | 'maxScore'> & {
  rubric?: PaperQuestion['rubric'];
  parts?: readonly GradingStandardPartItem[];
};

export function checkStandard(row: GradedQuestion, q?: Standard): GradedQuestion {
  let next = row;
  if (
    q &&
    (next.maxScore !== q.maxScore ||
      (next.score !== null && (next.score < 0 || next.score > q.maxScore)))
  ) {
    const note = `AI 返回 ${next.score ?? '待核'}/${next.maxScore}，与标准满分 ${q.maxScore} 不符，请人工核对`;
    next = {
      ...next,
      maxScore: q.maxScore,
      score: null,
      verdict: 'review',
      status: 'needs_review',
      comment: [next.comment, note].filter(Boolean).join('\n'),
    };
  } else if (
    next.maxScore < 0 ||
    next.maxScore > MAX_SCORE_LIMIT ||
    (next.score !== null &&
      (next.score < 0 || next.score > next.maxScore || next.score > MAX_SCORE_LIMIT))
  ) {
    next = {
      ...next,
      maxScore: Math.min(MAX_SCORE_LIMIT, Math.max(0, next.maxScore)),
      score: null,
      verdict: 'review',
      status: 'needs_review',
      comment: [next.comment, `得分(${next.score}/${next.maxScore})异常，请人工核对`]
        .filter(Boolean)
        .join('\n'),
    };
  }

  if (q?.rubric?.length) {
    const rubricMatch = matchStepScoresToRubric(next.questionNo, next.stepScores ?? [], q.rubric);
    if (rubricMatch.errors.length > 0) {
      const note = `过程采分点与最新标准 rubric 不一致（${rubricMatch.errors[0]}），已保留步骤证据，请人工核对`;
      next = {
        ...next,
        status: 'needs_review',
        comment: next.comment.includes(note)
          ? next.comment
          : [next.comment, note].filter(Boolean).join('\n'),
      };
    } else {
      next = { ...next, stepScores: rubricMatch.stepScores };
    }
  }

  if (q?.parts?.length && next.partResults?.length) {
    const partByNorm = new Map(q.parts.map((p) => [normalizeQuestionNo(p.partNo), p]));
    let partMismatch: string | null = null;
    for (const pr of next.partResults) {
      const stdPart = partByNorm.get(normalizeQuestionNo(pr.partNo));
      if (stdPart && Math.abs(pr.maxScore - stdPart.maxScore) > 0.001) {
        partMismatch = `小问 ${pr.partNo} 满分(${pr.maxScore})与标准分值(${stdPart.maxScore})不一致`;
        break;
      }
      if (stdPart && pr.score !== null && (pr.score < 0 || pr.score > stdPart.maxScore)) {
        partMismatch = `小问 ${pr.partNo} 得分(${pr.score})超出标准满分(${stdPart.maxScore})`;
        break;
      }
    }
    if (partMismatch) {
      const note = `复合小问评分与标准不一致（${partMismatch}），请人工核对`;
      next = {
        ...next,
        status: 'needs_review',
        comment: next.comment.includes(note)
          ? next.comment
          : [next.comment, note].filter(Boolean).join('\n'),
      };
    }
  }

  return next;
}

export function mergeAiMetaCalls(
  target: QuestionResult['aiMeta'],
  incoming: QuestionResult['aiMeta'],
): QuestionResult['aiMeta'] {
  if (!incoming) return target;
  if (!target) return incoming;
  const seen = new Set<string>();
  const keyOf = (m: { callId?: string; durationMs: number; inputTokens: number; outputTokens: number }) =>
    m.callId ?? `legacy:${m.durationMs}:${m.inputTokens}:${m.outputTokens}`;
  seen.add(keyOf(target));
  for (const ex of target.extraCalls ?? []) seen.add(ex.callId);

  const incomingCalls = [
    {
      callId: incoming.callId ?? `merged-${incoming.durationMs}-${incoming.inputTokens}-${incoming.outputTokens}`,
      durationMs: incoming.durationMs,
      inputTokens: incoming.inputTokens,
      ...(incoming.cachedInputTokens !== undefined ? { cachedInputTokens: incoming.cachedInputTokens } : {}),
      outputTokens: incoming.outputTokens,
      ...(incoming.costUsd !== undefined ? { costUsd: incoming.costUsd } : {}),
    },
    ...(incoming.extraCalls ?? []),
  ];
  const extras = [...(target.extraCalls ?? [])];
  for (const c of incomingCalls) {
    if (seen.has(c.callId)) continue;
    seen.add(c.callId);
    extras.push(c);
  }
  return extras.length > (target.extraCalls?.length ?? 0) ? { ...target, extraCalls: extras } : target;
}

export function reconcileGrades(merged: Map<string, GradedQuestion>, standards: readonly Standard[] = []) {
  // 合并前先对标准题号做精确匹配，再做全局唯一去“第/题”规范化匹配；若两窗异名同题（如 "6" 与 "第6题"）被二次归并，合并页码、校验续页/分歧并保留其 aiMeta 用量
  const normalizedMerged = new Map<string, GradedQuestion>();
  for (const [, row] of merged) {
    const std = matchStandard(row.questionNo, standards);
    const canonicalNo = std ? std.no : row.questionNo;
    const key = normalizeQuestionNo(canonicalNo);
    const existing = normalizedMerged.get(key);
    const canonicalRow = std ? { ...row, questionNo: std.no } : row;
    if (!existing) {
      normalizedMerged.set(key, canonicalRow);
    } else {
      normalizedMerged.set(key, mergeDuplicateQuestion(existing, canonicalRow));
    }
  }

  const byNo = new Map(standards.map((q) => [normalizeQuestionNo(q.no), q]));
  const rows = [...normalizedMerged].map(([no, row]) => checkStandard(row, byNo.get(no)));
  for (const [no, q] of byNo) {
    if (normalizedMerged.has(no)) continue;
    rows.push({
      questionNo: q.no,
      maxScore: q.maxScore,
      score: null,
      verdict: 'review',
      status: 'needs_review',
      comment: 'AI 漏判本题，请人工核对',
      page: 1,
      pages: [],
      anchorY: null,
      studentAnswerLatex: '',
      studentSteps: [],
      stepScores: [],
      stepScoresOverridden: false,
      errorTag: null,
      wrongExcerptLatex: null,
      aiMeta: null,
    });
  }
  return rows;
}

export async function gradeSubmission(input: GradingInput) {
  return reconcileGrades(await gradeWindows(input), input.questions);
}

export function isUnlocatedMissedResult(
  row: Pick<
    QuestionResult,
    'aiMeta' | 'teacherOverridden' | 'anchorY' | 'score' | 'verdict' | 'pages' | 'comment'
  >,
): boolean {
  if (row.pages.length === 0) return true;
  return (
    row.aiMeta === null &&
    !row.teacherOverridden &&
    row.anchorY === null &&
    row.score === null &&
    row.verdict === 'review' &&
    row.pages.length === 1 &&
    row.pages[0] === 1 &&
    row.comment.includes('AI 漏判本题')
  );
}

function attachWindowMetasToRow(
  row: GradedQuestion,
  windowMetas: readonly NonNullable<QuestionResult['aiMeta']>[],
): GradedQuestion {
  let acc = row.aiMeta;
  for (const m of windowMetas) {
    acc = mergeAiMetaCalls(acc, m);
  }
  return acc === row.aiMeta ? row : { ...row, aiMeta: acc };
}

export interface RegradeTarget {
  questionNo: string;
  page: number;
  pages?: number[];
  pageKnown?: boolean;
  pageCount?: number;
  expectedMaxScore?: number;
  loadPages?: (pageNums: number[], signal?: AbortSignal) => Promise<PageImage[]>;
}

function assertRegradeChunkBytes(chunk: readonly PageImage[]) {
  const approxRawBytes = chunk.reduce((sum, p) => sum + Math.ceil((p.data.length * 3) / 4), 0);
  if (approxRawBytes > REGRADE_SINGLE_MAX_BYTES) {
    throw new Error('单题重批单次加载原卷图片超出 20MB 安全上限，已转人工复核');
  }
}

export async function regradeSingleQuestion(input: GradingInput, target: RegradeTarget) {
  const targetKey = normalizeQuestionNo(target.questionNo);
  const targetBare = stripQuestionDecor(target.questionNo);
  const standard = matchStandard(target.questionNo, input.questions);
  const effectiveStandard =
    standard ??
    (target.expectedMaxScore !== undefined
      ? { no: target.questionNo, maxScore: target.expectedMaxScore }
      : undefined);

  // 仅接受题号精确匹配，或在不与标准卷任何其他题冲突的前提下接受去“第/题”规范化匹配
  const allowBareMatch =
    targetBare.length > 0 &&
    !(input.questions ?? []).some(
      (q) => normalizeQuestionNo(q.no) !== targetKey && stripQuestionDecor(q.no) === targetBare,
    );
  const pickTarget = (rows: GradedQuestion[]) =>
    rows.find((r) => normalizeQuestionNo(r.questionNo) === targetKey) ??
    (allowBareMatch
      ? rows.find((r) => stripQuestionDecor(r.questionNo) === targetBare)
      : undefined);

  const loadChunk = async (pageNums: number[], signal: AbortSignal): Promise<PageImage[]> => {
    if (target.loadPages && input.pages.length === 0) {
      return target.loadPages(pageNums, signal);
    }
    if (target.loadPages && target.pageKnown === false) {
      return target.loadPages(pageNums, signal);
    }
    const numSet = new Set(pageNums);
    return input.pages.filter((p) => numSet.has(p.page)).sort((a, b) => a.page - b.page);
  };

  if (target.pageKnown === false) {
    const allPageNums =
      target.loadPages && target.pageCount !== undefined
        ? Array.from({ length: target.pageCount }, (_, i) => i + 1)
        : input.pages.map((p) => p.page);
    const scanWindows = windows(allPageNums, { highRes: input.highRes });
    const windowMetas: NonNullable<QuestionResult['aiMeta']>[] = [];
    let bestHit: GradedQuestion | undefined;

    for (let idx = 0; idx < scanWindows.length; idx++) {
      const pageNums = scanWindows[idx];
      const signal = deadline(input.signal);
      signal.throwIfAborted();
      const chunk = await loadChunk(pageNums, signal);
      if (!chunk.length) continue;
      assertRegradeChunkBytes(chunk);
      const { rows, meta } = await gradeWindow(
        input,
        chunk,
        signal,
        target.questionNo,
        true,
        effectiveStandard?.maxScore,
      );
      if (meta) windowMetas.push(meta);
      const hit = pickTarget(rows);
      if (hit) {
        const normalizedHit = { ...hit, questionNo: target.questionNo };
        bestHit = bestHit ? mergeDuplicateQuestion(bestHit, normalizedHit) : normalizedHit;
        const nextWindow = scanWindows[idx + 1];
        if (!nextWindow) break;
        const nextSet = new Set(nextWindow);
        const currentLast = pageNums[pageNums.length - 1];
        const hitPages = normalizedHit.pages?.length ? normalizedHit.pages : [normalizedHit.page];
        // 若命中页触及当前窗右边界或与下一滑窗重叠，继续扫描相邻窗并归并，避免跨窗边界只拿到半份作答
        const touchesNextBoundary = hitPages.some((p) => nextSet.has(p) || p >= currentLast);
        if (!touchesNextBoundary) break;
      } else if (bestHit) {
        // 前窗触边后相邻窗未见续答，停止后续无关页扫描
        break;
      }
    }
    if (!bestHit) throw new Error('模型未在原卷中找到对应题号');
    return checkStandard(attachWindowMetasToRow(bestHit, windowMetas), effectiveStandard);
  }

  // 已知跨页：仅针对每个已知页扩展局部邻页 [p-1, p, p+1]（绝不盲目展开遥远两页之间的全部无关页）
  const maxPage =
    target.pageCount ??
    (input.pages.length ? Math.max(...input.pages.map((p) => p.page)) : undefined);
  const clampPage = (p: number) =>
    maxPage !== undefined ? Math.min(maxPage, Math.max(1, p)) : Math.max(1, p);
  const knownPages = [target.page, ...(target.pages ?? [])].filter(
    (p) => Number.isInteger(p) && p >= 1 && (maxPage === undefined || p <= maxPage),
  );
  const baseKnown = knownPages.length ? [...new Set(knownPages)] : [clampPage(target.page)];
  const expandedSet = new Set<number>();
  for (const p of baseKnown) {
    for (const neighbor of [p - 1, p, p + 1]) {
      if (neighbor >= 1 && (maxPage === undefined || neighbor <= maxPage)) {
        expandedSet.add(neighbor);
      }
    }
  }
  const targetPageNums = [...expandedSet].sort((a, b) => a - b);
  if (!targetPageNums.length) throw new Error('原卷页不存在');

  const pageChunks =
    targetPageNums.length > REGRADE_SINGLE_MAX_PAGES
      ? windows(targetPageNums, { highRes: true })
      : [targetPageNums];
  const isMultiWindow = pageChunks.length > 1;
  const windowMetas: NonNullable<QuestionResult['aiMeta']>[] = [];

  let loadedAny = false;
  let bestHit: GradedQuestion | undefined;
  for (const pageNums of pageChunks) {
    const signal = deadline(input.signal);
    signal.throwIfAborted();
    const chunk = await loadChunk(pageNums, signal);
    if (!chunk.length) continue;
    loadedAny = true;
    assertRegradeChunkBytes(chunk);
    const { rows, meta } = await gradeWindow(
      input,
      chunk,
      signal,
      target.questionNo,
      isMultiWindow,
      effectiveStandard?.maxScore,
    );
    if (meta) windowMetas.push(meta);
    const hit = pickTarget(rows);
    if (hit) {
      const normalizedHit = { ...hit, questionNo: target.questionNo };
      bestHit = bestHit ? mergeDuplicateQuestion(bestHit, normalizedHit) : normalizedHit;
    }
  }
  if (!loadedAny) throw new Error('原卷页不存在');
  if (!bestHit) throw new Error('模型重批未返回目标题号');
  return checkStandard(attachWindowMetasToRow(bestHit, windowMetas), effectiveStandard);
}
