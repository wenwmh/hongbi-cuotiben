import { normalizeQuestionNo, questionNo, verdict, z } from '@hongbi/schema';
import type { PaperQuestion, QuestionResult } from '@hongbi/schema';
import type { ToolContext } from '@hongbi/grading-mcp';
import { deadline } from './client.js';
import type { AskModel, PageImage } from './client.js';
import { composeGradingPrompt } from './prompts.js';

export interface EngineInput {
  ask: AskModel;
  pages: PageImage[];
  references?: PageImage[];
  promptBody?: string;
  signal?: AbortSignal;
  progress?: (text: string) => Promise<void>;
}

export interface GradingInput extends EngineInput {
  questions?: Pick<PaperQuestion, 'no' | 'maxScore' | 'stemLatex' | 'answerLatex' | 'analysisLatex'>[];
  referenceText?: string;
  instructions?: string;
  highRes?: boolean;
  tools?: ToolContext;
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

// 宽容 Schema：自动剥离模型顺手输出的多余字段；page 接受任意整数，在窗口校验处统一夹紧到合法范围
const rowSchema = z.object({
  question_no: questionNo,
  page: z.number().int().optional().default(1),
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

async function gradeWindow(
  input: GradingInput,
  pages: PageImage[],
  signal: AbortSignal,
  only?: string,
  scanning = false,
  expectedMaxScore?: number,
) {
  const standards = input.questions?.map(({ no, maxScore, stemLatex, answerLatex, analysisLatex }) => ({
    no,
    maxScore,
    stemLatex,
    answerLatex,
    analysisLatex,
  }));
  const prompt = composeGradingPrompt({
    templateBody: input.promptBody,
    instructions: input.instructions,
    standards,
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
  const allowEmpty = scanning || Boolean(standards?.length && !only);
  const schema = gradesSchema(allowEmpty ? 0 : 1);
  const raw = await input.ask({
    system: prompt,
    pages,
    references: input.references ?? [],
    tools,
    signal,
    onMeta: (m) => {
      meta = m;
    },
    onProgress: (text) => input.progress?.(`${rangeLabel} · ${text}`),
    shape: z.toJSONSchema(schema, { io: 'input' }),
    validate: (payload) => schema.parse(payload),
  });
  signal.throwIfAborted();

  const { results } = schema.parse(raw);
  const rows = results.map((r) => {
    const pageValid = allowedSet.has(r.page);
    const safePage = pageValid ? r.page : allowedPages[0];
    const standard = matchStandard(r.question_no, standards);
    const badFreeScore =
      !standard && (r.max_score < 0 || (r.score !== null && (r.score < 0 || r.score > r.max_score)));

    const needsReview = r.needs_review || r.verdict === 'review' || r.score === null || !pageValid || badFreeScore;
    const finalVerdict = badFreeScore ? ('review' as const) : r.verdict;
    const finalScore = badFreeScore ? null : r.score;
    const finalMaxScore = badFreeScore ? Math.max(0, r.max_score) : r.max_score;

    const rawExcerpt = r.wrong_excerpt_latex?.trim() || null;
    const excerpt =
      finalVerdict !== 'correct' || needsReview
        ? rawExcerpt || (!standard ? r.comment.trim() || r.student_answer_latex.trim() || `第 ${r.question_no} 题` : null)
        : null;

    // 保留模型原始题号，交由 reconcileGrades 按写入时最新标准卷统一归并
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
  return { rows, meta };
}

export type GradedQuestion = Awaited<ReturnType<typeof gradeWindow>>['rows'][number];

export async function gradeWindows(input: GradingInput) {
  const unique = new Map<string, GradedQuestion>();
  const windowMetas: NonNullable<QuestionResult['aiMeta']>[] = [];
  for (const pages of windows(input.pages, { highRes: input.highRes })) {
    const signal = deadline(input.signal);
    signal.throwIfAborted();
    const { rows, meta } = await gradeWindow(input, pages, signal);
    if (meta) windowMetas.push(meta);
    for (const r of rows) {
      const key = normalizeQuestionNo(r.questionNo);
      if (!unique.has(key)) unique.set(key, r);
    }
  }
  // 后续滑窗若只返回已被前窗占位的重叠题，将其窗口调用用量挂载到首题 aiMeta.extraCalls，确保整卷多窗口耗时/Token/费用零丢失
  if (windowMetas.length > 0 && unique.size > 0) {
    const attachedObjects = new Set<NonNullable<QuestionResult['aiMeta']>>();
    const attachedIds = new Set<string>();
    for (const row of unique.values()) {
      if (row.aiMeta) {
        attachedObjects.add(row.aiMeta);
        if (row.aiMeta.callId) attachedIds.add(row.aiMeta.callId);
      }
    }
    const orphanCalls = windowMetas
      .filter((m) => !attachedObjects.has(m) && (!m.callId || !attachedIds.has(m.callId)))
      .map((m, idx) => ({
        callId: m.callId ?? `win-extra-${idx}-${m.durationMs}-${m.inputTokens}-${m.outputTokens}`,
        durationMs: m.durationMs,
        inputTokens: m.inputTokens,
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

function mergeAiMetaCalls(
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
  // 合并前先对标准题号做精确匹配，再做全局唯一去“第/题”规范化匹配；若两窗异名同题（如 "6" 与 "第6题"）被二次归并，合并保留其 aiMeta 用量不漏计
  const normalizedMerged = new Map<string, GradedQuestion>();
  for (const [, row] of merged) {
    const std = matchStandard(row.questionNo, standards);
    const canonicalNo = std ? std.no : row.questionNo;
    const key = normalizeQuestionNo(canonicalNo);
    const existing = normalizedMerged.get(key);
    if (!existing) {
      normalizedMerged.set(key, std ? { ...row, questionNo: std.no } : row);
    } else if (row.aiMeta) {
      normalizedMerged.set(key, {
        ...existing,
        aiMeta: mergeAiMetaCalls(existing.aiMeta, row.aiMeta),
      });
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

export interface RegradeTarget {
  questionNo: string;
  page: number;
  pageKnown?: boolean;
  pageCount?: number;
  expectedMaxScore?: number;
  loadPages?: (pageNums: number[], signal?: AbortSignal) => Promise<PageImage[]>;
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

  if (target.pageKnown === false) {
    if (target.loadPages) {
      const allPageNums =
        target.pageCount !== undefined
          ? Array.from({ length: target.pageCount }, (_, i) => i + 1)
          : input.pages.map((p) => p.page);
      for (const pageNums of windows(allPageNums, { highRes: input.highRes })) {
        const signal = deadline(input.signal);
        signal.throwIfAborted();
        const chunk = await target.loadPages(pageNums, signal);
        if (!chunk.length) continue;
        const { rows } = await gradeWindow(
          input,
          chunk,
          signal,
          target.questionNo,
          true,
          effectiveStandard?.maxScore,
        );
        const hit = pickTarget(rows);
        if (hit) return checkStandard({ ...hit, questionNo: target.questionNo }, effectiveStandard);
      }
      throw new Error('模型未在原卷中找到对应题号');
    }

    for (const chunk of windows(input.pages, { highRes: input.highRes })) {
      const signal = deadline(input.signal);
      signal.throwIfAborted();
      const { rows } = await gradeWindow(input, chunk, signal, target.questionNo, true, effectiveStandard?.maxScore);
      const hit = pickTarget(rows);
      if (hit) return checkStandard({ ...hit, questionNo: target.questionNo }, effectiveStandard);
    }
    throw new Error('模型未在原卷中找到对应题号');
  }

  const signal = deadline(input.signal);
  signal.throwIfAborted();
  let pages: PageImage[];
  if (target.loadPages && input.pages.length === 0) {
    const maxPage = target.pageCount ?? Math.max(target.page, 1);
    const startPage = Math.max(1, target.page - 1);
    const endPage = Math.min(maxPage, target.page + 1);
    const pageNums: number[] = [];
    for (let n = startPage; n <= endPage; n++) pageNums.push(n);
    if (!pageNums.length) throw new Error('原卷页不存在');
    pages = await target.loadPages(pageNums, signal);
  } else {
    pages = input.pages.filter((p) => Math.abs(p.page - target.page) <= 1);
  }
  if (!pages.length) throw new Error('原卷页不存在');
  const { rows } = await gradeWindow(input, pages, signal, target.questionNo, false, effectiveStandard?.maxScore);
  const hit = pickTarget(rows);
  if (!hit) throw new Error('模型重批未返回目标题号');
  return checkStandard({ ...hit, questionNo: target.questionNo }, effectiveStandard);
}
