import { normalizeQuestionNo, questionInput, z } from '@hongbi/schema';
import { normalizeLatexForSearch, sanitizeSvg } from '@hongbi/grading-core';
import { deadline } from './client.js';
import { windows } from './grading.js';
import type { EngineInput } from './grading.js';

export type ExtractedQuestion = z.output<typeof questionInput>;

// 宽容解析：自动剥离模型附带的多余元信息字段，不因单题多吐字段作废整份试卷
const extractedSchema = z.object({
  questions: z.array(questionInput).min(1).max(500),
});

export function prepareQuestion(q: ExtractedQuestion) {
  return {
    ...q,
    figureSvg: sanitizeSvg(q.figureSvg),
    normalizedText: normalizeLatexForSearch([q.stemLatex, ...q.optionsJson].join(' '), q.knowledgePoints),
  };
}

export async function extractPaper(input: EngineInput) {
  const rows = new Map<string, ReturnType<typeof prepareQuestion>>();
  const shape = z.toJSONSchema(extractedSchema, { io: 'input' });

  for (const pages of windows(input.pages)) {
    const signal = deadline(input.signal);
    signal.throwIfAborted();
    const rangeLabel = `第 ${pages[0].page}–${pages.at(-1)!.page} 页`;
    await input.progress?.(`正在提取${rangeLabel}`);
    const raw = await input.ask({
      system:
        '高保真逐题转录原卷而非概括。保留 LaTeX 数学环境、层级题号（如 19(1)）、全部选项、分值与知识点，若有参考答案则一并录入 answerLatex 与 analysisLatex。遇到几何图、函数图像、坐标系或表格时，请重新生成完整干净、标签清晰、无乱码、带 viewBox 的内联 SVG（figureSvg）与对应 tikzpicture（figureTikz），禁止嵌入位图或外链；无图题配图字段设为 null。',
      shape,
      validate: (payload) => extractedSchema.parse(payload),
      pages,
      references: input.references ?? [],
      signal,
      onProgress: (text) => input.progress?.(`${rangeLabel} · ${text}`),
    });
    for (const q of extractedSchema.parse(raw).questions) {
      const key = normalizeQuestionNo(q.no);
      if (!rows.has(key)) rows.set(key, prepareQuestion(q));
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
