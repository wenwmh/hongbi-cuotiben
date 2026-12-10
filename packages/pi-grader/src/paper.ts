import { allocateUniqueIds, figureBbox, normalizeQuestionNo, questionInput, z } from '@hongbi/schema';
import type { FigureBbox } from '@hongbi/schema';
import { normalizeLatexForSearch, sanitizeSvg } from '@hongbi/grading-core';
import { deadline } from './client.js';
import { windows } from './grading.js';
import type { EngineInput } from './grading.js';
import { composeExtractPrompt } from './prompts.js';

export type ExtractedQuestion = z.output<typeof questionInput>;

const extractedRubricItem = z.object({
  id: z.string().optional(),
  step: z
    .string()
    .trim()
    .min(1)
    .max(400)
    .refine((s) => !s.includes('\u0000'), '不允许包含 NUL 字符'),
  points: z.number().nonnegative().max(100000),
  rule: z
    .string()
    .max(1000)
    .refine((s) => !s.includes('\u0000'), '不允许包含 NUL 字符')
    .default(''),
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

const extractedQuestionSchema = questionInput.extend({
  rubric: z.array(extractedRubricItem).max(30).default([]),
  figure_bbox: lenientFigureBbox,
  figure_page: z.number().int().nullish().catch(null),
});

// 宽容解析：自动剥离模型附带的多余元信息字段，并对缺失/重复的 rubric.id 自动补齐，不因单题小瑕疵作废整份试卷
const extractedSchema = z.object({
  questions: z.array(extractedQuestionSchema).min(1).max(500),
});

function normalizeRubric(items: z.output<typeof extractedRubricItem>[]): ExtractedQuestion['rubric'] {
  const allocated = allocateUniqueIds(items.map((item) => item.id));
  return items.map((item, idx) => ({
    id: allocated[idx],
    step: item.step,
    points: item.points,
    rule: item.rule,
  }));
}

export interface ExtractedQuestionFigureMeta {
  figureBbox?: FigureBbox | null;
  figurePage?: number | null;
}

export function prepareQuestion(q: ExtractedQuestion, figureMeta?: ExtractedQuestionFigureMeta) {
  return {
    ...q,
    figureSvg: sanitizeSvg(q.figureSvg),
    normalizedText: normalizeLatexForSearch([q.stemLatex, ...q.optionsJson].join(' '), q.knowledgePoints),
    ...(figureMeta?.figureBbox
      ? {
          figureBbox: figureMeta.figureBbox,
          figurePage: figureMeta.figurePage ?? null,
        }
      : {}),
  };
}

export async function extractPaper(input: EngineInput) {
  const rows = new Map<string, ReturnType<typeof prepareQuestion>>();
  const shape = z.toJSONSchema(extractedSchema, { io: 'input' });

  const system = composeExtractPrompt({ templateBody: input.promptBody });

  for (const pages of windows(input.pages)) {
    const signal = deadline(input.signal);
    signal.throwIfAborted();
    const rangeLabel = `第 ${pages[0].page}–${pages.at(-1)!.page} 页`;
    await input.progress?.(`正在提取${rangeLabel}`);
    const raw = await input.ask({
      system,
      shape,
      validate: (payload) => extractedSchema.parse(payload),
      pages,
      references: input.references ?? [],
      imageDetail: 'high',
      signal,
      onMeta: input.onMeta,
      onProgress: (text) => input.progress?.(`${rangeLabel} · ${text}`),
    });
    const allowedPages = new Set(pages.map((p) => p.page));
    for (const rawQ of extractedSchema.parse(raw).questions) {
      const q = questionInput.parse({
        ...rawQ,
        rubric: normalizeRubric(rawQ.rubric),
      });
      const key = normalizeQuestionNo(q.no);
      const resolvedBbox = rawQ.figure_bbox ?? null;
      const resolvedPage = resolvedBbox
        ? rawQ.figure_page != null && allowedPages.has(rawQ.figure_page)
          ? rawQ.figure_page
          : pages[0].page
        : null;
      if (!rows.has(key)) {
        rows.set(
          key,
          prepareQuestion(q, resolvedBbox ? { figureBbox: resolvedBbox, figurePage: resolvedPage } : undefined),
        );
      }
    }
  }
  return [...rows.values()];
}

const texText = (s: string) =>
  s.replace(/[\\{}%$#&_~^]/g, (c) =>
    c === '\\'
      ? '\\textbackslash{}'
      : c === '~'
        ? '\\textasciitilde{}'
        : c === '^'
          ? '\\textasciicircum{}'
          : '\\' + c,
  );

export function paperTex(title: string, questions: readonly ExtractedQuestion[]) {
  const body = questions.flatMap((q) =>
    [
      `\\paragraph{${texText(q.no)}} ${q.stemLatex}`,
      ...q.optionsJson.map((o) => '\\par ' + o),
      q.figureTikz,
      q.figureCaption && '\\par ' + texText(q.figureCaption),
      q.answerLatex && '\\par 答案：' + q.answerLatex,
      q.analysisLatex && '\\par 解析：' + q.analysisLatex,
    ].filter(Boolean),
  );
  return [
    '% Compile with XeLaTeX',
    '\\documentclass{article}',
    '\\usepackage[UTF8]{ctex}',
    '\\usepackage{amsmath,amssymb,tikz}',
    '\\begin{document}',
    `\\section*{${texText(title)}}`,
    ...body,
    '\\end{document}',
    '',
  ].join('\n\n');
}

export function paperMarkdown(title: string, questions: readonly ExtractedQuestion[]) {
  return [
    '# ' + title,
    ...questions.flatMap((q) =>
      [
        '## ' + q.no,
        q.stemLatex,
        ...q.optionsJson,
        q.figureSvg,
        q.figureCaption,
        q.answerLatex && '答案：' + q.answerLatex,
        q.analysisLatex && '解析：' + q.analysisLatex,
      ].filter(Boolean),
    ),
    '',
  ].join('\n\n');
}
