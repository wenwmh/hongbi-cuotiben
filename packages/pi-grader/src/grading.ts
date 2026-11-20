import { normalizeQuestionNo, questionNo, verdict, z } from '@hongbi/schema';
import type { PaperQuestion, QuestionResult } from '@hongbi/schema';
import type { ToolContext } from '@hongbi/grading-mcp';
import { deadline } from './client.js';
import type { AskModel, PageImage } from './client.js';

export interface EngineInput {
  ask: AskModel;
  pages: PageImage[];
  references?: PageImage[];
  signal?: AbortSignal;
  progress?: (text: string) => Promise<void>;
}

export interface GradingInput extends EngineInput {
  questions?: Pick<PaperQuestion, 'no' | 'maxScore' | 'stemLatex' | 'answerLatex' | 'analysisLatex'>[];
  referenceText?: string;
  instructions?: string;
  tools?: ToolContext;
}

export function windows<T>(pages: readonly T[]): T[][] {
  if (!pages.length || pages.length > 200) throw new Error('原卷页数不合法');
  if (pages.length <= 8) return [[...pages]];
  const result: T[][] = [];
  for (let i = 0; i < pages.length; i += 5) {
    result.push(pages.slice(i, i + 6));
    if (i + 6 >= pages.length) break;
  }
  return result;
}

// 宽容 Schema：自动剥离模型顺手输出的多余字段（如 confidence/reasoning），不因额外字段炸毁整卷
const rowSchema = z.object({
  question_no: questionNo,
  page: z.number().int().min(1).max(200).optional().default(1),
  anchor_y: z.number().min(0).max(1000).nullish(),
  verdict,
  score: z.number().finite().nullable(),
  max_score: z.number().finite(),
  needs_review: z.boolean().optional().default(false),
  student_answer_latex: z.string().max(100000).optional().default(''),
  comment: z.string().max(12000).optional().default(''),
  wrong_excerpt_latex: z.string().max(100000).nullish(),
});

const gradesSchema = (minResults: number) =>
  z.object({ results: z.array(rowSchema).min(minResults).max(500) });

const stripQuestionDecor = (no: string) =>
  normalizeQuestionNo(no).replace(/^第|题$/g, '');

async function gradeWindow(input: GradingInput, pages: PageImage[], signal: AbortSignal, only?: string) {
  const standards = input.questions?.map(({ no, maxScore, stemLatex, answerLatex, analysisLatex }) => ({
    no,
    maxScore,
    stemLatex,
    answerLatex,
    analysisLatex,
  }));
  const prompt = [
    only ? `只重批第 ${only} 题，提交该题的批改结果。` : '逐题批改本段原卷，保留题号层级（如 19(1)）。',
    '按标准评分；无参考答案时自行求解。字迹模糊或不确定时可将 needs_review 设为 true。',
    '遇到模糊小字可按需调用 crop_and_zoom；复杂公式或计算可调用 verify_math / run_python_math 核验。',
    '错题、空白、部分分或存疑题请尽量在 wrong_excerpt_latex 摘录原题题干 LaTeX。page 填原卷绝对页码，anchor_y 填 0–1000 纵坐标。',
    JSON.stringify({ standards, instructions: input.instructions, referenceText: input.referenceText }),
  ].join('\n');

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

  await input.progress?.(`正在批改第 ${pages[0].page}–${pages.at(-1)!.page} 页`);
  let meta: QuestionResult['aiMeta'] = null;
  const schema = gradesSchema(standards?.length && !only ? 0 : 1);
  const raw = await input.ask({
    system: prompt,
    pages,
    references: input.references ?? [],
    tools,
    signal,
    onMeta: (m) => {
      meta = m;
    },
    shape: z.toJSONSchema(schema, { io: 'input' }),
    validate: (payload) => schema.parse(payload),
  });
  signal.throwIfAborted();

  const { results } = schema.parse(raw);
  return results.map((r) => {
    // 若模型填的页码略偏出窗口范围，温和夹紧到有效页并标记待核，不炸整卷
    const pageValid = allowedSet.has(r.page);
    const safePage = pageValid ? r.page : allowedPages[0];
    const standard = standards?.find(
      (q) => normalizeQuestionNo(q.no) === normalizeQuestionNo(r.question_no),
    );
    const badFreeScore =
      !standard && (r.max_score < 0 || (r.score !== null && (r.score < 0 || r.score > r.max_score)));

    const needsReview = r.needs_review || r.verdict === 'review' || r.score === null || !pageValid || badFreeScore;
    const finalVerdict = badFreeScore ? ('review' as const) : r.verdict;
    const finalScore = badFreeScore ? null : r.score;
    const finalMaxScore = badFreeScore ? Math.max(0, r.max_score) : r.max_score;

    // 自由批改错题漏填摘录时优雅兜底，绝不作废整卷
    const rawExcerpt = r.wrong_excerpt_latex?.trim() || null;
    const excerpt =
      finalVerdict !== 'correct' || needsReview
        ? rawExcerpt || (!standard ? r.comment.trim() || r.student_answer_latex.trim() || `第 ${r.question_no} 题` : null)
        : null;

    return {
      aiMeta: meta as QuestionResult['aiMeta'],
      questionNo: r.question_no,
      page: safePage,
      anchorY: r.anchor_y ?? null,
      verdict: finalVerdict,
      score: finalScore,
      maxScore: finalMaxScore,
      status: needsReview ? ('needs_review' as const) : ('ok' as const),
      studentAnswerLatex: r.student_answer_latex,
      comment: [
        r.comment,
        !pageValid ? `模型标注页码(${r.page})超出范围，已暂定第 ${safePage} 页，请核对` : '',
        badFreeScore ? `模型得分(${r.score}/${r.max_score})异常，请人工核对` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      wrongExcerptLatex: excerpt,
    };
  });
}

export type GradedQuestion = Awaited<ReturnType<typeof gradeWindow>>[number];

export async function gradeWindows(input: GradingInput) {
  const unique = new Map<string, GradedQuestion>();
  const signal = deadline(input.signal);
  for (const pages of windows(input.pages)) {
    signal.throwIfAborted();
    for (const r of await gradeWindow(input, pages, signal)) {
      const key = normalizeQuestionNo(r.questionNo);
      if (!unique.has(key)) unique.set(key, r);
    }
  }
  return unique;
}

type Standard = Pick<PaperQuestion, 'no' | 'maxScore'>;

export function checkStandard(row: GradedQuestion, q?: Standard): GradedQuestion {
  if (
    q &&
    (row.maxScore !== q.maxScore || (row.score !== null && (row.score < 0 || row.score > q.maxScore)))
  ) {
    const note = `AI 返回 ${row.score ?? '待核'}/${row.maxScore}，与标准满分 ${q.maxScore} 不符，请人工核对`;
    return {
      ...row,
      maxScore: q.maxScore,
      score: null,
      verdict: 'review',
      status: 'needs_review',
      comment: [row.comment, note].filter(Boolean).join('\n'),
    };
  }
  if (row.maxScore < 0 || (row.score !== null && (row.score < 0 || row.score > row.maxScore))) {
    return {
      ...row,
      maxScore: Math.max(0, row.maxScore),
      score: null,
      verdict: 'review',
      status: 'needs_review',
      comment: [row.comment, `得分(${row.score}/${row.maxScore})异常，请人工核对`].filter(Boolean).join('\n'),
    };
  }
  return row;
}

export function reconcileGrades(merged: Map<string, GradedQuestion>, standards: readonly Standard[] = []) {
  const byNo = new Map(standards.map((q) => [normalizeQuestionNo(q.no), q]));
  const rows = [...merged].map(([no, row]) => checkStandard(row, byNo.get(no)));
  for (const [no, q] of byNo) {
    if (merged.has(no)) continue;
    rows.push({
      questionNo: q.no,
      maxScore: q.maxScore,
      score: null,
      verdict: 'review',
      status: 'needs_review',
      comment: 'AI 漏判本题，请人工核对',
      page: 1,
      anchorY: null,
      studentAnswerLatex: '',
      wrongExcerptLatex: null,
      aiMeta: null,
    });
  }
  return rows;
}

export async function gradeSubmission(input: GradingInput) {
  return reconcileGrades(await gradeWindows(input), input.questions);
}

export async function regradeSingleQuestion(
  input: GradingInput,
  target: { questionNo: string; page: number; pageKnown?: boolean },
) {
  const signal = deadline(input.signal);
  const targetKey = normalizeQuestionNo(target.questionNo);
  const targetBare = stripQuestionDecor(target.questionNo);
  const standard = input.questions?.find((q) => normalizeQuestionNo(q.no) === targetKey);

  const pickTarget = (rows: GradedQuestion[]) =>
    rows.find((r) => normalizeQuestionNo(r.questionNo) === targetKey) ??
    rows.find((r) => stripQuestionDecor(r.questionNo) === targetBare) ??
    (rows.length === 1 ? rows[0] : undefined);

  if (target.pageKnown === false) {
    for (const chunk of windows(input.pages)) {
      signal.throwIfAborted();
      const rows = await gradeWindow(input, chunk, signal, target.questionNo);
      const hit = pickTarget(rows);
      if (hit) return checkStandard({ ...hit, questionNo: target.questionNo }, standard);
    }
    throw new Error('模型未在原卷中找到对应题号');
  }

  const pages = input.pages.filter((p) => Math.abs(p.page - target.page) <= 1);
  if (!pages.length) throw new Error('原卷页不存在');
  const rows = await gradeWindow(input, pages, signal, target.questionNo);
  const hit = pickTarget(rows);
  if (!hit) throw new Error('模型重批未返回目标题号');
  return checkStandard({ ...hit, questionNo: target.questionNo }, standard);
}
