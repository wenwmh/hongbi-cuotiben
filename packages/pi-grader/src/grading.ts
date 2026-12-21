import {
  answerRegionSource,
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
import { comparePaperQuestionNos, parseHierarchicalQuestionNo } from './paper.js';
import { composeGradingPrompt } from './prompts.js';
import type { GradingStandardPartItem } from './prompts.js';
import {
  applyAnswerRegionGuardrails,
  isTwoColumnPageLayout,
  synthesizeClampedAnchorRegion,
} from './regionGuardrails.js';
import type { FallbackNeighborBounds } from './regionGuardrails.js';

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
  /** Optional wall-clock budget (ms) for Stage 2 vector synthesis; remaining figures keep high-res crops once exhausted. */
  stage2BudgetMs?: number;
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
  source: answerRegionSource.optional(),
  warning: z.string().max(400).optional(),
});
export type AnswerRegion = z.output<typeof answerRegionSchema>;

// 逐元素宽容解析：单条脏元素绝不清零整组 answer_regions，在 gradeWindow 中逐条夹紧/校验/丢弃越界页
const lenientAnswerRegionsSchema = z.array(z.unknown()).optional().default([]).catch([]);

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
    partNo: (p.partNo ?? p.part_no ?? '').trim(),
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
  page: z.number().int().optional(),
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
  // 0 表示显式传入了非法值，区别于允许继承题目页的空值。
  figure_page: z.number().int().nullish().catch(0),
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

        // 2b. 复合大题 part_results 编号唯一、分值范围、小问 step_scores 与合分一致性校验
        const standard = matchStandard(r.question_no, standards);
        if (r.part_results.length > 0) {
          let partSum = 0;
          let allScored = true;
          const seenPartNos = new Set<string>();
          const stdPartById = new Map(
            (standard?.parts ?? []).filter((sp) => sp.id).map((sp) => [sp.id!, sp]),
          );
          const stdPartByNorm = new Map(
            (standard?.parts ?? []).map((sp) => [normalizeQuestionNo(sp.partNo), sp]),
          );

          r.part_results.forEach((pr, pIdx) => {
            if (!pr.partNo) {
              ctx.addIssue({
                code: 'custom',
                path: ['results', idx, 'part_results', pIdx, 'partNo'],
                message: `第 ${r.question_no} 题第 ${pIdx + 1} 个小问缺少 partNo，请明确填写如 "(1)" 后重新提交`,
              });
            } else {
              const normPartNo = normalizeQuestionNo(pr.partNo);
              if (seenPartNos.has(normPartNo)) {
                ctx.addIssue({
                  code: 'custom',
                  path: ['results', idx, 'part_results', pIdx, 'partNo'],
                  message: `第 ${r.question_no} 题小问 ${pr.partNo} 重复提交，请去重后重新提交`,
                });
              } else {
                seenPartNos.add(normPartNo);
              }
            }
            if (
              pr.maxScore < 0 ||
              pr.maxScore > MAX_SCORE_LIMIT ||
              (pr.score !== null && (pr.score < 0 || pr.score > pr.maxScore || pr.score > MAX_SCORE_LIMIT))
            ) {
              ctx.addIssue({
                code: 'custom',
                path: ['results', idx, 'part_results', pIdx],
                message: `第 ${r.question_no} 题小问 ${pr.partNo || pIdx + 1} 得分(${pr.score})不在合法范围 [0, ${pr.maxScore}] 内`,
              });
            }
            if (pr.stepScores.length > 0 && pr.score !== null) {
              const pStepSum = pr.stepScores.reduce((s, item) => s + item.score, 0);
              if (Math.abs(pStepSum - pr.score) > 0.01) {
                ctx.addIssue({
                  code: 'custom',
                  path: ['results', idx, 'part_results', pIdx, 'stepScores'],
                  message: `第 ${r.question_no} 题小问 ${pr.partNo} 过程分合计(${Number(pStepSum.toFixed(2))})与小问得分(${pr.score})不一致`,
                });
              }
            }
            // 若该小问在标准卷中带有 rubric，校验 pr.stepScores 覆盖与满分一致
            const stdPart =
              (pr.partId ? stdPartById.get(pr.partId) : undefined) ??
              (pr.partNo ? stdPartByNorm.get(normalizeQuestionNo(pr.partNo)) : undefined);
            if (stdPart?.rubric?.length) {
              const isPartUnscoredReview =
                pr.score === null && pr.verdict === 'review' && pr.stepScores.length === 0;
              if (!isPartUnscoredReview) {
                const partRubricMatch = matchStepScoresToRubric(
                  `${r.question_no}${pr.partNo}`,
                  pr.stepScores,
                  stdPart.rubric,
                );
                pr.stepScores = partRubricMatch.stepScores;
                for (const msg of partRubricMatch.errors) {
                  ctx.addIssue({
                    code: 'custom',
                    path: ['results', idx, 'part_results', pIdx, 'stepScores'],
                    message: msg,
                  });
                }
              }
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

function normalizeSelectedOption(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let cleaned = stripNul(raw)
    .normalize('NFKC')
    .trim()
    .toUpperCase()
    .replace(/^(?:选择?|选项|答案)\s*[:：]?\s*/u, '')
    .replace(/^[（([.\s]+|[)）\].\s]+$/gu, '')
    .trim();
  if (!cleaned) return null;
  // 若仅由 A-F 选项字母与分隔符（、,，/+\s）构成，提取标准无分隔字母串（如 "A、C" -> "AC"，"选B" -> "B"）
  if (/^[A-F](?:[\s、,，/+]+[A-F])*$/u.test(cleaned)) {
    const letters = cleaned.match(/[A-F]/gu) ?? [];
    const uniq = [...new Set(letters)];
    return uniq.join('') || null;
  }
  return cleaned;
}

function clampSlightlyOutOfBoundsBbox(rawBbox: unknown): FigureBbox | null {
  if (!Array.isArray(rawBbox) || rawBbox.length !== 4) return null;
  const nums: number[] = [];
  for (const v of rawBbox) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    if (v < -5 || v > 1005) return null;
    nums.push(Math.max(0, Math.min(1000, v)));
  }
  const [x1, y1, x2, y2] = nums;
  if (x2 <= x1 + 10 || y2 <= y1 + 10) return null;
  const parsed = figureBbox.safeParse([x1, y1, x2, y2]);
  return parsed.success ? parsed.data : null;
}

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
    // 保留既有判分与复核的页码默认值，但多页缺页码时不能据此定位或取图。
    const reportedPage = r.page ?? 1;
    const pageValid = allowedSet.has(reportedPage);
    const safePage = pageValid ? reportedPage : allowedPages[0];
    const locationPage = r.page ?? (allowedPages.length === 1 ? safePage : null);
    const canLocate = locationPage === safePage;
    const invalidExtraPages = r.pages.filter((p) => !allowedSet.has(p));

    // 解析二维作答区域（含原图辅助线）：逐元素容错清洗、轻微越界夹紧，严禁把越界页码篡改贴到 safePage
    const parsedRegions: AnswerRegion[] = [];
    const seenRegionKeys = new Set<string>();
    const invalidRegionPages: number[] = [];
    for (const rawItem of r.answer_regions.slice(0, 24)) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
      const rawReg = rawItem as { page?: unknown; bbox?: unknown; kind?: unknown };
      const clampedBox = clampSlightlyOutOfBoundsBbox(rawReg.bbox);
      if (!clampedBox) continue;

      let regPage: number;
      if (rawReg.page === undefined || rawReg.page === null) {
        if (!canLocate) continue;
        regPage = safePage;
      } else if (typeof rawReg.page === 'number' && Number.isInteger(rawReg.page)) {
        if (!allowedSet.has(rawReg.page)) {
          invalidRegionPages.push(rawReg.page);
          continue;
        }
        regPage = rawReg.page;
      } else {
        continue;
      }

      const regKind: AnswerRegionKind =
        rawReg.kind === 'annotated_figure' ? 'annotated_figure' : 'work';
      const dedupKey = `${regPage}:${clampedBox.join(',')}:${regKind}`;
      if (seenRegionKeys.has(dedupKey)) continue;
      seenRegionKeys.add(dedupKey);
      parsedRegions.push({ page: regPage, bbox: clampedBox, kind: regKind });
    }

    const allInvalidExtraPages = [...invalidExtraPages, ...invalidRegionPages];
    const droppedPages = [...new Set([...(pageValid ? [] : [reportedPage]), ...allInvalidExtraPages])];
    const hasInvalidExtraPages = allInvalidExtraPages.length > 0;
    const hasIncompletePages = droppedPages.length > 0;
    const validExtraPages = r.pages.filter((p) => allowedSet.has(p));

    let resolvedAnchorY: number | null = canLocate ? (r.anchor_y ?? null) : null;
    if (parsedRegions.length > 0 && resolvedAnchorY === null && pageValid) {
      const primary = parsedRegions.find((rg) => rg.page === safePage);
      if (primary) {
        const midY = (primary.bbox[1] + primary.bbox[3]) / 2;
        resolvedAnchorY = Math.round(midY * 10) / 10;
      }
    }

    const regionPages = parsedRegions.map((rg) => rg.page);
    const normalizedPages = [...new Set([safePage, ...validExtraPages, ...regionPages])].sort(
      (a, b) => a - b,
    );
    const selectedOption = normalizeSelectedOption(r.selected_option);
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
    const resolvedFigurePage = r.figure_page ?? locationPage;
    const resolvedFigureBbox: FigureBbox | null =
      !hasStandards && !standard && (finalVerdict !== 'correct' || needsReview) &&
      resolvedFigurePage !== null && allowedSet.has(resolvedFigurePage)
        ? (r.figure_bbox ?? null)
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
        !pageValid ? `模型标注页码(${reportedPage})超出范围，已暂定第 ${safePage} 页，请核对` : '',
        hasInvalidExtraPages
          ? `模型标注跨页页码(${[...new Set(allInvalidExtraPages)].join(',')})超出范围，已过滤，请核对`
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

  // 第二遍：基于不可变显式框快照与回退题中点离线合成对称紧凑回退框（顺序无关，且双栏页不跨栏夹扁）
  const explicitWorkByPage = new Map<number, Array<{ rowIdx: number; bbox: FigureBbox }>>();
  const fallbackAnchorsByPage = new Map<number, Array<{ rowIdx: number; anchorY: number }>>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.answerRegions.length > 0) {
      for (const rg of row.answerRegions) {
        if (rg.kind === 'annotated_figure') continue;
        const list = explicitWorkByPage.get(rg.page) ?? [];
        list.push({ rowIdx: i, bbox: rg.bbox });
        explicitWorkByPage.set(rg.page, list);
      }
    } else if (row.anchorY !== null && Number.isFinite(row.anchorY)) {
      const list = fallbackAnchorsByPage.get(row.page) ?? [];
      list.push({ rowIdx: i, anchorY: row.anchorY });
      fallbackAnchorsByPage.set(row.page, list);
    }
  }

  const pendingFallbacks: Array<{ rowIdx: number; region: AnswerRegion }> = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.answerRegions.length > 0 || row.anchorY === null || !Number.isFinite(row.anchorY)) {
      continue;
    }
    const pageExplicit = explicitWorkByPage.get(row.page) ?? [];
    const twoColumn = isTwoColumnPageLayout(pageExplicit.map((e) => e.bbox));
    const neighbors: FallbackNeighborBounds[] = [];

    for (const exp of pageExplicit) {
      if (exp.rowIdx === i) continue;
      // 双栏页中单栏窄框可能位于对侧栏位，避免跨栏夹扁回退框
      if (twoColumn && exp.bbox[2] - exp.bbox[0] < 550) continue;
      neighbors.push({ topY: exp.bbox[1], bottomY: exp.bbox[3] });
    }

    if (!twoColumn) {
      for (const fb of fallbackAnchorsByPage.get(row.page) ?? []) {
        if (fb.rowIdx === i) continue;
        const mid = (row.anchorY + fb.anchorY) / 2;
        if (fb.anchorY > row.anchorY) {
          neighbors.push({ topY: mid });
        } else if (fb.anchorY < row.anchorY) {
          neighbors.push({ topY: fb.anchorY, bottomY: mid });
        }
      }
    }

    const isCompactObjective =
      Boolean(row.selectedOption) ||
      ((row.studentSteps?.length ?? 0) === 0 &&
        (row.partResults?.length ?? 0) === 0 &&
        row.maxScore <= 5);
    pendingFallbacks.push({
      rowIdx: i,
      region: synthesizeClampedAnchorRegion({
        page: row.page,
        anchorY: row.anchorY,
        isCompactObjective,
        neighbors,
      }),
    });
  }

  for (const { rowIdx, region } of pendingFallbacks) {
    rows[rowIdx].answerRegions.push(region);
  }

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
  /** 同页/跨页坐标异常护栏告警（只作定位待确认提示，绝不改变得分） */
  positionWarning?: string;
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
  const explicitPages = new Set(
    combined.filter((reg) => reg.source !== 'anchor_fallback').map((reg) => reg.page),
  );
  const seen = new Set<string>();
  const out: AnswerRegion[] = [];
  for (const reg of combined) {
    // 若同页已存在模型显式作答框，丢弃低置信度 anchor_fallback 避免叠框污染
    if (reg.source === 'anchor_fallback' && explicitPages.has(reg.page)) continue;
    const key = `${reg.page}:${reg.bbox.join(',')}:${reg.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(reg);
  }
  return out;
}

function havePartResultsDisagreement(
  a: readonly GradedPartResult[],
  b: readonly GradedPartResult[],
): boolean {
  if (!a.length && !b.length) return false;
  if (a.length !== b.length) return true;
  const mapB = new Map(b.map((p) => [normalizeQuestionNo(p.partNo), p]));
  for (const pa of a) {
    const pb = mapB.get(normalizeQuestionNo(pa.partNo));
    if (!pb) return true;
    if (
      pa.score !== pb.score ||
      pa.verdict !== pb.verdict ||
      Math.abs(pa.maxScore - pb.maxScore) > 0.001 ||
      haveStepScoreDisagreement(pa.stepScores, pb.stepScores)
    ) {
      return true;
    }
  }
  return false;
}

function partEvidenceScore(pr: GradedPartResult): number {
  return (
    pr.studentSteps.length * 10 +
    pr.stepScores.length * 10 +
    (pr.studentAnswerLatex.trim().length > 0 ? 5 : 0) +
    (pr.comment.trim().length > 0 ? 2 : 0) +
    (pr.score !== null ? 3 : 0)
  );
}

function mergePartResults(
  existing?: readonly GradedPartResult[],
  incoming?: readonly GradedPartResult[],
  preferIncomingOnTie = false,
): GradedPartResult[] | undefined {
  if (!existing?.length && !incoming?.length) return undefined;
  if (!existing?.length) return [...incoming!].sort((a, b) => comparePaperQuestionNos(a.partNo, b.partNo));
  if (!incoming?.length) return [...existing].sort((a, b) => comparePaperQuestionNos(a.partNo, b.partNo));

  const byKey = new Map<string, GradedPartResult>();
  for (const pr of existing) {
    byKey.set(normalizeQuestionNo(pr.partNo), pr);
  }
  for (const pr of incoming) {
    const k = normalizeQuestionNo(pr.partNo);
    const prev = byKey.get(k);
    if (!prev) {
      byKey.set(k, pr);
    } else {
      const evPrev = partEvidenceScore(prev);
      const evIn = partEvidenceScore(pr);
      const pickIn = evIn > evPrev || (evIn === evPrev && preferIncomingOnTie);
      const chosen = pickIn ? pr : prev;
      const other = pickIn ? prev : pr;
      byKey.set(k, {
        ...chosen,
        partId: chosen.partId ?? other.partId,
        studentAnswerLatex: chosen.studentAnswerLatex || other.studentAnswerLatex,
        studentSteps: chosen.studentSteps.length >= other.studentSteps.length ? chosen.studentSteps : other.studentSteps,
        stepScores: chosen.stepScores.length >= other.stepScores.length ? chosen.stepScores : other.stepScores,
      });
    }
  }
  return [...byKey.values()].sort((a, b) => comparePaperQuestionNos(a.partNo, b.partNo));
}

function mergeDuplicateQuestion(existing: GradedQuestion, incoming: GradedQuestion): GradedQuestion {
  const existingPages = existing.pages?.length ? existing.pages : [existing.page];
  const incomingPages = incoming.pages?.length ? incoming.pages : [incoming.page];
  const existingPageSet = new Set(existingPages);
  const addedPages = incomingPages.filter((p) => !existingPageSet.has(p));
  const mergedPages = [...new Set([...existingPages, ...incomingPages])].sort((a, b) => a - b);
  const hasPartDisagreement = havePartResultsDisagreement(
    existing.partResults ?? [],
    incoming.partResults ?? [],
  );
  const hasDisagreement =
    existing.score !== incoming.score ||
    existing.verdict !== incoming.verdict ||
    haveStepScoreDisagreement(existing.stepScores ?? [], incoming.stepScores ?? []) ||
    hasPartDisagreement;
  const mergedMeta = mergeAiMetaCalls(existing.aiMeta, incoming.aiMeta);
  const eitherNeedsReview = existing.status === 'needs_review' || incoming.status === 'needs_review';
  const mergedRegions = mergeAnswerRegions(existing.answerRegions, incoming.answerRegions);

  const stepCompleteness = (row: GradedQuestion) =>
    (row.studentSteps?.length ?? 0) + (row.stepScores?.length ?? 0) + (row.partResults?.length ?? 0) * 2;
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
    const pickIn =
      incomingPages.length > existingPages.length ||
      (incomingPages.length === existingPages.length && incomingStepsCount > existingStepsCount);
    const preferred = pickIn ? incoming : existing;
    const mergedParts = mergePartResults(existing.partResults, incoming.partResults, pickIn);
    return {
      ...preferred,
      pages: mergedPages,
      ...(mergedRegions ? { answerRegions: mergedRegions } : {}),
      selectedOption: preferred.selectedOption ?? existing.selectedOption ?? incoming.selectedOption ?? null,
      ...(mergedParts ? { partResults: mergedParts } : {}),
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
  const mergedParts = mergePartResults(existing.partResults, incoming.partResults, pickIncoming);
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

  // 若两窗分别包含了不同小问（如窗1含 (1)、窗2含 (2)），合并后按合并小问重算总分与判定
  let finalScore = chosen.score;
  let finalVerdict = chosen.verdict;
  if (
    mergedParts &&
    mergedParts.length > (chosen.partResults?.length ?? 0) &&
    mergedParts.every((p) => p.score !== null)
  ) {
    const sum = Number(mergedParts.reduce((s, p) => s + (p.score ?? 0), 0).toFixed(2));
    if (sum <= chosen.maxScore + 0.01) {
      finalScore = Math.min(chosen.maxScore, sum);
      if (mergedParts.every((p) => p.verdict === 'correct')) finalVerdict = 'correct';
      else if (mergedParts.every((p) => p.verdict === 'blank')) finalVerdict = 'blank';
      else if (mergedParts.every((p) => p.verdict === 'wrong')) finalVerdict = 'wrong';
      else finalVerdict = finalScore > 0 ? 'partial' : 'wrong';
    }
  }

  return {
    ...chosen,
    score: finalScore,
    verdict: finalVerdict,
    // 并集超容量时显式记录完整证据并降级待核，保留可持久化的判分依据页，并持久化 pageOverflowed + 全部被截断页码防止后续窗口误清除
    pages: finalPages,
    ...(mergedRegions ? { answerRegions: mergedRegions } : {}),
    selectedOption: chosen.selectedOption ?? existing.selectedOption ?? incoming.selectedOption ?? null,
    ...(mergedParts ? { partResults: mergedParts } : {}),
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

  if (q?.parts?.length) {
    if (!next.partResults?.length) {
      const note = `本题为复合大题（共 ${q.parts.length} 个小问），但模型未返回各小问明细，请人工核对`;
      next = {
        ...next,
        status: 'needs_review',
        comment: next.comment.includes(note)
          ? next.comment
          : [next.comment, note].filter(Boolean).join('\n'),
      };
    } else {
      const partById = new Map(q.parts.filter((p) => p.id).map((p) => [p.id!, p]));
      const partByNorm = new Map(q.parts.map((p) => [normalizeQuestionNo(p.partNo), p]));
      const matchedStdKeys = new Set<string>();
      const issues: string[] = [];
      const normalizedParts: GradedPartResult[] = [];

      for (const pr of next.partResults) {
        const stdPart =
          (pr.partId ? partById.get(pr.partId) : undefined) ??
          partByNorm.get(normalizeQuestionNo(pr.partNo));
        if (!stdPart) {
          issues.push(`存在标准卷未定义的幽灵小问 ${pr.partNo || '(空)'}`);
          normalizedParts.push(pr);
          continue;
        }
        const stdKey = normalizeQuestionNo(stdPart.partNo);
        if (matchedStdKeys.has(stdKey)) {
          issues.push(`小问 ${stdPart.partNo} 重复提交`);
          normalizedParts.push(pr);
          continue;
        }
        matchedStdKeys.add(stdKey);

        if (Math.abs(pr.maxScore - stdPart.maxScore) > 0.001) {
          issues.push(`小问 ${stdPart.partNo} 满分(${pr.maxScore})与标准分值(${stdPart.maxScore})不一致`);
        } else if (pr.score !== null && (pr.score < 0 || pr.score > stdPart.maxScore)) {
          issues.push(`小问 ${stdPart.partNo} 得分(${pr.score})超出标准满分(${stdPart.maxScore})`);
        }

        let updatedStepScores = pr.stepScores;
        if (stdPart.rubric?.length) {
          const isUnscoredPartReview =
            pr.score === null && pr.verdict === 'review' && pr.stepScores.length === 0;
          if (!isUnscoredPartReview) {
            const pRubricMatch = matchStepScoresToRubric(
              `${next.questionNo}${stdPart.partNo}`,
              pr.stepScores,
              stdPart.rubric,
            );
            if (pRubricMatch.errors.length > 0) {
              issues.push(pRubricMatch.errors[0]);
            } else {
              updatedStepScores = pRubricMatch.stepScores;
            }
          }
        }

        normalizedParts.push({
          ...pr,
          ...(stdPart.id ? { partId: stdPart.id } : {}),
          partNo: stdPart.partNo,
          stepScores: updatedStepScores,
        });
      }

      const missingStdParts = q.parts.filter(
        (sp) => !matchedStdKeys.has(normalizeQuestionNo(sp.partNo)),
      );
      if (missingStdParts.length > 0) {
        issues.push(`遗漏标准小问：${missingStdParts.map((p) => p.partNo).join('、')}`);
      }

      next = { ...next, partResults: normalizedParts };
      if (issues.length > 0) {
        const note = `复合小问评分与标准不一致（${issues[0]}），请人工核对`;
        next = {
          ...next,
          status: 'needs_review',
          comment: next.comment.includes(note)
            ? next.comment
            : [next.comment, note].filter(Boolean).join('\n'),
        };
      }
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

function foldFlatRowsIntoCompositeParent(
  std: Standard,
  childRows: readonly GradedQuestion[],
): GradedQuestion {
  const sorted = [...childRows].sort((a, b) => comparePaperQuestionNos(a.questionNo, b.questionNo));
  const stdParts = std.parts ?? [];
  const stdPartByNorm = new Map(stdParts.map((p) => [normalizeQuestionNo(p.partNo), p]));

  const partResults: GradedPartResult[] = sorted.map((row, idx) => {
    const parsed = parseHierarchicalQuestionNo(row.questionNo);
    const subNo = parsed.subLabel ?? `(${idx + 1})`;
    const stdPart = stdPartByNorm.get(normalizeQuestionNo(subNo));
    return {
      ...(stdPart?.id ? { partId: stdPart.id } : {}),
      partNo: stdPart?.partNo ?? subNo,
      verdict: row.verdict,
      score: row.score,
      maxScore: row.maxScore,
      studentAnswerLatex: row.studentAnswerLatex,
      studentSteps: row.studentSteps ?? [],
      stepScores: row.stepScores ?? [],
      errorTag: row.errorTag ?? null,
      comment: row.comment,
    };
  });

  const mergedPages = [
    ...new Set(sorted.flatMap((r) => (r.pages?.length ? r.pages : [r.page]))),
  ].sort((a, b) => a - b);
  let mergedRegions: AnswerRegion[] | undefined;
  let mergedMeta: QuestionResult['aiMeta'] = null;
  for (const r of sorted) {
    mergedRegions = mergeAnswerRegions(mergedRegions, r.answerRegions);
    mergedMeta = mergeAiMetaCalls(mergedMeta, r.aiMeta);
  }

  const coveredNorms = new Set(partResults.map((p) => normalizeQuestionNo(p.partNo)));
  const missingParts = stdParts.filter((sp) => !coveredNorms.has(normalizeQuestionNo(sp.partNo)));
  const allScored = partResults.every((p) => p.score !== null);
  const rawSum = Number(partResults.reduce((s, p) => s + (p.score ?? 0), 0).toFixed(2));
  const hasMissing = missingParts.length > 0;
  const anyReview = sorted.some((r) => r.status === 'needs_review' || r.verdict === 'review');

  const finalScore = !hasMissing && allScored ? rawSum : null;
  let finalVerdict: QuestionResult['verdict'];
  if (hasMissing || !allScored) {
    finalVerdict = 'review';
  } else if (partResults.every((p) => p.verdict === 'correct')) {
    finalVerdict = 'correct';
  } else if (partResults.every((p) => p.verdict === 'blank')) {
    finalVerdict = 'blank';
  } else if (partResults.every((p) => p.verdict === 'wrong')) {
    finalVerdict = 'wrong';
  } else {
    finalVerdict = rawSum >= std.maxScore - 0.001 ? 'correct' : rawSum > 0 ? 'partial' : 'wrong';
  }

  const first = sorted[0];
  const primaryPage = mergedPages[0] ?? first.page;
  const combinedComment = [
    ...sorted.map((r, idx) =>
      r.comment.trim() ? `${partResults[idx].partNo} ${r.comment.trim()}` : '',
    ),
    hasMissing
      ? `模型按扁平小问返回并已自动折叠归并，但遗漏小问 ${missingParts.map((p) => p.partNo).join('、')}，请人工核对`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  const firstErrorTag =
    finalVerdict === 'correct'
      ? null
      : (sorted.find((r) => r.errorTag)?.errorTag ?? null);

  return {
    aiMeta: mergedMeta,
    questionNo: std.no,
    page: primaryPage,
    pages: mergedPages,
    anchorY: sorted.find((row) => row.page === primaryPage && row.anchorY !== null)?.anchorY ?? null,
    ...(mergedRegions ? { answerRegions: mergedRegions } : {}),
    selectedOption: null,
    partResults,
    verdict: finalVerdict,
    score: finalScore,
    maxScore: std.maxScore,
    status: hasMissing || anyReview || finalScore === null ? 'needs_review' : 'ok',
    studentAnswerLatex: sorted
      .map((r, idx) => (r.studentAnswerLatex.trim() ? `${partResults[idx].partNo} ${r.studentAnswerLatex.trim()}` : ''))
      .filter(Boolean)
      .join('\n'),
    studentSteps: sorted.flatMap((r) => r.studentSteps ?? []),
    stepScores: [],
    stepScoresOverridden: false,
    errorTag: firstErrorTag,
    comment: combinedComment,
    wrongExcerptLatex: null,
    ...(sorted.some((r) => r.hasIncompletePages)
      ? {
          hasIncompletePages: true,
          droppedPages: [...new Set(sorted.flatMap((r) => r.droppedPages ?? []))],
        }
      : {}),
  };
}

function alignCompositeAndFlatGrades(
  merged: Map<string, GradedQuestion>,
  standards: readonly Standard[],
): Map<string, GradedQuestion> {
  if (!standards.length || merged.size === 0) return merged;

  const working = new Map(merged);
  const compositeStds = standards.filter((s) => s.parts && s.parts.length > 0);

  // 方向 1：标准题为复合母题（如 "21" 含 parts），模型仍按旧习惯返回扁平 "21(1)" / "21(2)" -> 自动折叠归并到母题
  for (const std of compositeStds) {
    const hasDirectParent = [...working.values()].some(
      (row) => matchStandard(row.questionNo, [std]) !== undefined,
    );
    if (hasDirectParent) continue;

    const childKeys: string[] = [];
    const childRows: GradedQuestion[] = [];
    for (const [k, row] of working) {
      if (matchStandard(row.questionNo, standards)) continue;
      const parsed = parseHierarchicalQuestionNo(row.questionNo);
      if (parsed.subLabel !== null && matchStandard(parsed.parentNo, [std])) {
        childKeys.push(k);
        childRows.push(row);
      }
    }
    if (childRows.length > 0) {
      for (const k of childKeys) working.delete(k);
      const folded = foldFlatRowsIntoCompositeParent(std, childRows);
      const parentKey = normalizeQuestionNo(std.no);
      const existing = working.get(parentKey);
      working.set(parentKey, existing ? mergeDuplicateQuestion(existing, folded) : folded);
    }
  }

  // 方向 2：标准题为历史扁平 "21(1)" / "21(2)"，模型按新契约返回了单条 "21" + partResults -> 自动拆回对应扁平标准题
  for (const [k, row] of [...working]) {
    if (!row.partResults?.length) continue;
    if (matchStandard(row.questionNo, standards)) continue;

    const unfoldedPairs: Array<{ std: Standard; pr: GradedPartResult }> = [];
    for (const pr of row.partResults) {
      const childNo = `${row.questionNo}${pr.partNo}`;
      const matched = matchStandard(childNo, standards);
      if (matched) unfoldedPairs.push({ std: matched, pr });
    }
    if (unfoldedPairs.length === 0) continue;

    working.delete(k);
    unfoldedPairs.forEach(({ std, pr }, idx) => {
      const childRow: GradedQuestion = {
        aiMeta: idx === 0 ? row.aiMeta : null,
        questionNo: std.no,
        page: row.page,
        pages: row.pages,
        anchorY: row.anchorY,
        ...(row.answerRegions ? { answerRegions: row.answerRegions } : {}),
        selectedOption: null,
        verdict: pr.verdict,
        score: pr.score,
        maxScore: pr.maxScore > 0 ? pr.maxScore : std.maxScore,
        status: row.status === 'needs_review' || pr.verdict === 'review' || pr.score === null ? 'needs_review' : 'ok',
        studentAnswerLatex: pr.studentAnswerLatex,
        studentSteps: pr.studentSteps,
        stepScores: pr.stepScores,
        stepScoresOverridden: false,
        errorTag: pr.errorTag,
        comment: pr.comment || row.comment,
        wrongExcerptLatex: null,
      };
      const childKey = normalizeQuestionNo(std.no);
      const existing = working.get(childKey);
      working.set(childKey, existing ? mergeDuplicateQuestion(existing, childRow) : childRow);
    });
  }

  return working;
}

export function reconcileGrades(merged: Map<string, GradedQuestion>, standards: readonly Standard[] = []) {
  // 合并前先完成复合母题 <-> 扁平小问双向自适应对齐，再对标准题号做精确与去“第/题”规范化匹配
  const aligned = alignCompositeAndFlatGrades(merged, standards);
  const normalizedMerged = new Map<string, GradedQuestion>();
  for (const [, row] of aligned) {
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
  return applyAnswerRegionGuardrails(rows);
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
  const parsedTarget = parseHierarchicalQuestionNo(target.questionNo);
  const directStandard = matchStandard(target.questionNo, input.questions);
  // 若目标为扁平小问 "21(1)" 而标准卷为复合母题 "21" 含 parts，提取对应标准小问作为有效标准
  let derivedPartStandard: Standard | undefined;
  if (!directStandard && parsedTarget.subLabel !== null) {
    const parentStd = matchStandard(parsedTarget.parentNo, input.questions);
    const matchedPart = parentStd?.parts?.find(
      (p) => normalizeQuestionNo(p.partNo) === normalizeQuestionNo(parsedTarget.subLabel!),
    );
    if (matchedPart) {
      derivedPartStandard = {
        no: target.questionNo,
        maxScore: matchedPart.maxScore,
        ...(matchedPart.rubric?.length ? { rubric: matchedPart.rubric } : {}),
      };
    }
  }
  const standard = directStandard ?? derivedPartStandard;
  const effectiveStandard =
    standard ??
    (target.expectedMaxScore !== undefined
      ? { no: target.questionNo, maxScore: target.expectedMaxScore }
      : undefined);

  // 仅接受题号精确匹配，或在不与标准卷任何其他题冲突的前提下接受去“第/题”规范化匹配，
  // 同时兼容：目标为复合母题 "21" 而模型返回扁平 "21(1)/21(2)"，或目标为 "21(1)" 而模型返回母题 "21" + partResults
  const allowBareMatch =
    targetBare.length > 0 &&
    !(input.questions ?? []).some(
      (q) => normalizeQuestionNo(q.no) !== targetKey && stripQuestionDecor(q.no) === targetBare,
    );
  const pickTarget = (rows: GradedQuestion[]): GradedQuestion | undefined => {
    const direct =
      rows.find((r) => normalizeQuestionNo(r.questionNo) === targetKey) ??
      (allowBareMatch
        ? rows.find((r) => stripQuestionDecor(r.questionNo) === targetBare)
        : undefined);
    if (direct) return direct;

    // 1. 目标是扁平小问 "21(1)"，模型返回了复合母题 "21" + partResults -> 抽出目标小问
    if (parsedTarget.subLabel !== null) {
      const targetSubKey = normalizeQuestionNo(parsedTarget.subLabel);
      const parentRow = rows.find(
        (r) =>
          r.partResults?.length &&
          (normalizeQuestionNo(r.questionNo) === parsedTarget.normalizedParentNo ||
            stripQuestionDecor(r.questionNo) === stripQuestionDecor(parsedTarget.parentNo)),
      );
      const matchedPr = parentRow?.partResults?.find(
        (pr) => normalizeQuestionNo(pr.partNo) === targetSubKey,
      );
      if (parentRow && matchedPr) {
        return {
          ...parentRow,
          questionNo: target.questionNo,
          partResults: undefined,
          verdict: matchedPr.verdict,
          score: matchedPr.score,
          maxScore: matchedPr.maxScore > 0 ? matchedPr.maxScore : (effectiveStandard?.maxScore ?? parentRow.maxScore),
          studentAnswerLatex: matchedPr.studentAnswerLatex,
          studentSteps: matchedPr.studentSteps,
          stepScores: matchedPr.stepScores,
          errorTag: matchedPr.errorTag,
          comment: matchedPr.comment || parentRow.comment,
          status:
            parentRow.status === 'needs_review' || matchedPr.verdict === 'review' || matchedPr.score === null
              ? 'needs_review'
              : 'ok',
        };
      }
    }

    // 2. 目标是复合母题 "21"（含 parts），模型返回了扁平 "21(1)" / "21(2)" -> 自动折叠为复合母题
    if (directStandard?.parts?.length) {
      const childRows = rows.filter((r) => {
        const parsed = parseHierarchicalQuestionNo(r.questionNo);
        return parsed.subLabel !== null && matchStandard(parsed.parentNo, [directStandard]) !== undefined;
      });
      if (childRows.length > 0) {
        return foldFlatRowsIntoCompositeParent(directStandard, childRows);
      }
    }
    return undefined;
  };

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
