import { randomUUID } from 'node:crypto';
import { isUnlocatedMissedResult } from '@hongbi/pi-grader';
import { csv, PDF_BYTES, zip } from '@hongbi/grading-core';
import type { SummaryItem, SummarySheet, SummaryStep } from '@hongbi/grading-core';
import type { Workflow } from '@hongbi/worker';
import { byOrder } from '@hongbi/worker';
import type { Batch, ErrorTag, QuestionResult, Submission } from '@hongbi/schema';
import { exists, requireState } from './context.js';

export type ExportPdfMode = 'compact' | 'detailed';

const VERDICT_SYMBOL: Record<QuestionResult['verdict'], string> = {
  correct: '✓',
  partial: '△',
  wrong: '×',
  blank: '×',
  review: '?',
};

const ERROR_TAG_LABEL: Record<ErrorTag, string> = {
  calculation: '计算错误',
  concept: '概念/公式错误',
  reading: '审题偏差',
  case_miss: '漏讨论/漏解',
  strategy: '思路受阻',
  blank: '未作答',
  other: '其他问题',
};

const LATEX_SYMBOLS: Array<[RegExp, string]> = [
  [/\\leqslant(?![a-zA-Z])/g, '≤'],
  [/\\leq(?![a-zA-Z])/g, '≤'],
  [/\\le(?![a-zA-Z])/g, '≤'],
  [/\\geqslant(?![a-zA-Z])/g, '≥'],
  [/\\geq(?![a-zA-Z])/g, '≥'],
  [/\\ge(?![a-zA-Z])/g, '≥'],
  [/\\neq(?![a-zA-Z])/g, '≠'],
  [/\\ne(?![a-zA-Z])/g, '≠'],
  [/\\approx(?![a-zA-Z])/g, '≈'],
  [/\\times(?![a-zA-Z])/g, '×'],
  [/\\cdot(?![a-zA-Z])/g, '·'],
  [/\\div(?![a-zA-Z])/g, '÷'],
  [/\\pm(?![a-zA-Z])/g, '±'],
  [/\\infty(?![a-zA-Z])/g, '∞'],
  [/\\pi(?![a-zA-Z])/g, 'π'],
  [/\\alpha(?![a-zA-Z])/g, 'α'],
  [/\\beta(?![a-zA-Z])/g, 'β'],
  [/\\gamma(?![a-zA-Z])/g, 'γ'],
  [/\\theta(?![a-zA-Z])/g, 'θ'],
  [/\\lambda(?![a-zA-Z])/g, 'λ'],
  [/\\Delta(?![a-zA-Z])/g, 'Δ'],
  [/\\angle(?![a-zA-Z])/g, '∠'],
  [/\\triangle(?![a-zA-Z])/g, '△'],
  [/\\perp(?![a-zA-Z])/g, '⊥'],
  [/\\parallel(?![a-zA-Z])/g, '∥'],
  [/\\circ(?![a-zA-Z])/g, '°'],
  [/\\degree(?![a-zA-Z])/g, '°'],
  [/\\Rightarrow(?![a-zA-Z])/g, '⇒'],
  [/\\implies(?![a-zA-Z])/g, '⇒'],
  [/\\rightarrow(?![a-zA-Z])/g, '→'],
  [/\\to(?![a-zA-Z])/g, '→'],
  [/\\in(?![a-zA-Z])/g, '∈'],
  [/\\cup(?![a-zA-Z])/g, '∪'],
  [/\\cap(?![a-zA-Z])/g, '∩'],
  [/\\subseteq(?![a-zA-Z])/g, '⊆'],
  [/\\subset(?![a-zA-Z])/g, '⊂'],
  [/\\emptyset(?![a-zA-Z])/g, '∅'],
  [/\\varnothing(?![a-zA-Z])/g, '∅'],
  [/\\because(?![a-zA-Z])/g, '∵'],
  [/\\therefore(?![a-zA-Z])/g, '∴'],
  [/\\cong(?![a-zA-Z])/g, '≅'],
  [/\\sim(?![a-zA-Z])/g, '∼'],
  [/\\sum(?![a-zA-Z])/g, '∑'],
  [/\\int(?![a-zA-Z])/g, '∫'],
  [/\\ldots(?![a-zA-Z])/g, '…'],
  [/\\cdots(?![a-zA-Z])/g, '…'],
  [/\\dots(?![a-zA-Z])/g, '…'],
];

function toWellFormedString(text: string): string {
  return text.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    '\uFFFD',
  );
}

function truncateCodePoints(text: string, maxChars: number, ellipsis = false): string {
  const clean = toWellFormedString(text);
  const cps = [...clean];
  if (cps.length <= maxChars) return clean;
  return ellipsis ? cps.slice(0, maxChars - 1).join('') + '…' : cps.slice(0, maxChars).join('');
}

function readBalancedGroup(src: string, start: number, open = '{', close = '}'): [string, number] | null {
  if (src[start] !== open) return null;
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    if (src[i] === '\\' && i + 1 < src.length) {
      i++;
      continue;
    }
    if (src[i] === open) depth++;
    else if (src[i] === close) {
      depth--;
      if (depth === 0) return [src.slice(start + 1, i), i + 1];
    }
  }
  return null;
}

function isSimpleToken(s: string): boolean {
  const t = s.trim();
  return /^[a-zA-Z0-9.π√²³]+$/.test(t) || (/^\([^()]+\)$/.test(t) && t.length > 2);
}

function wrapIfNeeded(expr: string, isDenominator: boolean): string {
  const t = expr.trim();
  if (!t) return '';
  if (isSimpleToken(t)) {
    // Denominators like 2x should be parenthesized when preceded by /
    if (isDenominator && /[0-9][a-zA-Zπ√]|[a-zA-Z][a-zA-Z]/.test(t)) return `(${t})`;
    return t;
  }
  return `(${t})`;
}

function expandLatexCommands(input: string): string {
  let out = '';
  let i = 0;
  while (i < input.length) {
    if (input[i] !== '\\') {
      out += input[i++];
      continue;
    }
    const rest = input.slice(i);
    // \frac, \dfrac, \tfrac
    const fracMatch = /^\\(?:d|t)?frac(?![a-zA-Z])\s*/.exec(rest);
    if (fracMatch) {
      const p1 = i + fracMatch[0].length;
      const numGrp = readBalancedGroup(input, p1);
      if (numGrp) {
        let p2 = numGrp[1];
        while (p2 < input.length && /\s/.test(input[p2])) p2++;
        const denGrp = readBalancedGroup(input, p2);
        if (denGrp) {
          const num = expandLatexCommands(numGrp[0]).trim();
          const den = expandLatexCommands(denGrp[0]).trim();
          out += `${wrapIfNeeded(num, false)}/${wrapIfNeeded(den, true)}`;
          i = denGrp[1];
          continue;
        }
      }
    }
    // \sqrt[n]{x} or \sqrt{x}
    const sqrtMatch = /^\\sqrt(?![a-zA-Z])\s*/.exec(rest);
    if (sqrtMatch) {
      let p = i + sqrtMatch[0].length;
      let rootIdx = '';
      if (input[p] === '[') {
        const idxGrp = readBalancedGroup(input, p, '[', ']');
        if (idxGrp) {
          rootIdx = expandLatexCommands(idxGrp[0]).trim();
          p = idxGrp[1];
          while (p < input.length && /\s/.test(input[p])) p++;
        }
      }
      const bodyGrp = readBalancedGroup(input, p);
      if (bodyGrp) {
        const body = expandLatexCommands(bodyGrp[0]).trim();
        const simple = /^[a-zA-Z0-9]$/.test(body);
        const formatted = simple ? `√${body}` : `√(${body})`;
        out += rootIdx ? `${rootIdx}${formatted}` : formatted;
        i = bodyGrp[1];
        continue;
      }
    }
    // Text/font wrappers: \text{...}, \mathrm{...}, \mathbf{...}, \operatorname{...}, \textbf{...}
    const textMatch = /^\\(?:text|textbf|mathrm|mathbf|mathit|operatorname|boldsymbol)(?![a-zA-Z])\s*/.exec(rest);
    if (textMatch) {
      const p = i + textMatch[0].length;
      const grp = readBalancedGroup(input, p);
      if (grp) {
        out += expandLatexCommands(grp[0]);
        i = grp[1];
        continue;
      }
    }
    out += input[i++];
  }
  return out;
}

/**
 * 将含原始 LaTeX 的批改评语清洗为适合 PDF 静态排版阅读的清晰数学文本。
 */
export function formatReadableMath(text: string): string {
  let s = toWellFormedString(text).replace(/\r\n?/g, '\n');
  // Preserve explicit escaped braces \{ \} as temporary markers
  const LBRACE = '\uE001';
  const RBRACE = '\uE002';
  s = s.replace(/\\\{/g, LBRACE).replace(/\\\}/g, RBRACE);
  // Remove layout/sizing directives and environment wrappers
  s = s
    .replace(/\\(?:begin|end)\{[^}]*\}/g, ' ')
    .replace(/\\\\(?:\s*\[[^\]]*\])?/g, '；')
    .replace(/\\(?:left|right|big|Big|bigg|Bigg|displaystyle|textstyle|limits)(?![a-zA-Z])/g, '')
    .replace(/\\(?:quad|qquad|enspace)(?![a-zA-Z])/g, ' ')
    .replace(/\\[,;:!]/g, '');
  // Expand \frac, \sqrt, \text wrappers recursively
  s = expandLatexCommands(s);
  // Strip math delimiters $$ ... $$, $ ... $, \( ... \), \[ ... \]
  s = s
    .replace(/\\\(|\\\)|\\\[|\\\]/g, '')
    .replace(/\$\$/g, '')
    .replace(/\$([^$\n]+)\$/g, '$1');
  // Replace common LaTeX symbols with CJK-font-verified Unicode glyphs
  for (const [re, rep] of LATEX_SYMBOLS) {
    s = s.replace(re, rep);
  }
  // Convert ^2 / ^3 (verified supported in PyMuPDF CJK font) and clean braced scripts
  s = s
    .replace(/\^\{\s*2\s*\}/g, '²')
    .replace(/\^\{\s*3\s*\}/g, '³')
    .replace(/\^2(?![0-9])/g, '²')
    .replace(/\^3(?![0-9])/g, '³')
    .replace(/\^\{([^{}]+)\}/g, (_, inner: string) => {
      const t = inner.trim();
      return /^[a-zA-Z0-9]$/.test(t) ? `^${t}` : `^(${t})`;
    })
    .replace(/_\{([^{}]+)\}/g, (_, inner: string) => `_${inner.trim()}`);
  // Remove remaining LaTeX grouping braces, then restore escaped set braces
  s = s.replace(/[{}]/g, '').replaceAll(LBRACE, '{').replaceAll(RBRACE, '}');
  // Tidy whitespace while preserving intentional line breaks
  return s
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line, idx, arr) => line.length > 0 || (idx > 0 && idx < arr.length - 1))
    .join('\n')
    .trim();
}

function formatBadgeText(r: QuestionResult): string {
  const head = `${VERDICT_SYMBOL[r.verdict]} ${r.questionNo}：${r.score ?? '待核'}/${r.maxScore}`;
  return truncateCodePoints(head, 150);
}

function buildSummarySheet(sub: Submission, results: QuestionResult[]): SummarySheet {
  let correct = 0;
  let partial = 0;
  let wrongOrBlank = 0;
  let review = 0;
  for (const r of results) {
    if (r.verdict === 'correct') correct++;
    else if (r.verdict === 'partial') partial++;
    else if (r.verdict === 'review') review++;
    else wrongOrBlank++;
  }
  const statsParts = [
    `共 ${results.length} 题`,
    `全对 ${correct}`,
    `部分得分 ${partial}`,
    `错/未答 ${wrongOrBlank}`,
  ];
  if (review > 0) statsParts.push(`待复核 ${review}`);

  const items: SummaryItem[] = results.slice(0, 300).map((r) => {
    const lostSteps: SummaryStep[] = r.stepScoresOverridden
      ? []
      : r.stepScores
          .filter((s) => s.score < s.maxScore)
          .slice(0, 30)
          .map((s) => {
            const cleanStep = truncateCodePoints(formatReadableMath(s.step) || s.step, 200, true);
            const cleanNote = formatReadableMath(s.note ?? '');
            return {
              step: cleanStep,
              score: s.score,
              maxScore: s.maxScore,
              ...(cleanNote ? { note: truncateCodePoints(cleanNote, 600, true) } : {}),
            };
          });
    const cleanComment = formatReadableMath(r.comment ?? '');
    return {
      questionNo: truncateCodePoints(r.questionNo, 60),
      ...(isUnlocatedMissedResult(r) ? {} : { page: r.page }),
      verdict: r.verdict,
      scoreText: `${r.score ?? '待核'}/${r.maxScore}`,
      ...(r.errorTag ? { errorTag: ERROR_TAG_LABEL[r.errorTag] } : {}),
      ...(cleanComment ? { comment: truncateCodePoints(cleanComment, 2000, true) } : {}),
      ...(lostSteps.length > 0 ? { lostSteps } : {}),
    };
  });

  const subtitle = truncateCodePoints(toWellFormedString(sub.label || '').trim(), 160, true);
  return {
    title: '批改评语单',
    ...(subtitle ? { subtitle } : {}),
    totalText: `总分：${sub.totalScore ?? '待核'}/${sub.maxScore ?? '—'}`,
    statsText: statsParts.join(' · '),
    items,
  };
}

export async function exportPdf(workflow: Workflow, id: string, mode: ExportPdfMode = 'compact') {
  const { db, storage, py } = workflow.deps;
  const cacheField = mode === 'detailed' ? 'exportDetailedKey' : 'exportKey';
  const { sub, results } = await db.transaction(async (tx) => {
    const sub = exists(await tx.lock('submissions', id));
    requireState(sub.status === 'done', '批改尚未完成');
    return { sub, results: (await tx.list('questionResults', { submissionId: id })).sort(byOrder) };
  });
  const cachedKey = sub[cacheField];
  const cachePrefix = `exports/${id}/v3/`;
  if (cachedKey && cachedKey.startsWith(cachePrefix)) {
    let cached: Buffer;
    try {
      cached = await storage.get(cachedKey);
    } catch (e) {
      // A concurrent edit may have retired this exact PDF after the snapshot.
      requireState((await db.get('submissions', id))?.[cacheField] === cachedKey, '答卷已更新，请重新导出');
      throw e;
    }
    // 成功读到旧字节也不代表仍可返回：缓存读取期间改分会清空该模式的缓存键
    const stillCurrent = await db.transaction(async (tx) => {
      const live = await tx.lock('submissions', id);
      if (!live || live.status !== 'done' || live.updatedAt !== sub.updatedAt || live[cacheField] !== cachedKey) {
        return false;
      }
      const current = (await tx.list('questionResults', { submissionId: id })).sort(byOrder);
      return JSON.stringify(current) === JSON.stringify(results);
    });
    requireState(stillCurrent, '答卷已更新，请重新导出');
    return cached;
  }
  const summarySheet = mode === 'detailed' ? buildSummarySheet(sub, results) : undefined;
  const documents: Buffer[] = [];
  let offset = 0,
    annotatedBytes = 0;
  for (let fileIdx = 0; fileIdx < sub.sourceFiles.length; fileIdx++) {
    const file = sub.sourceFiles[fileIdx];
    const isLastFile = fileIdx === sub.sourceFiles.length - 1;
    const input = await storage.get(file.key),
      pages = sub.sourceFiles.length === 1 ? sub.pageCount : await py.pageCount(input, file.mime);
    const marks = results
      .filter((r) => !isUnlocatedMissedResult(r) && r.page > offset && r.page <= offset + pages)
      .map((r) => ({
        page: r.page - offset,
        anchorY: r.anchorY ?? undefined,
        text: formatBadgeText(r),
      }));
    documents.push(
      await py.annotate(
        input,
        file.mime,
        marks,
        offset === 0 ? `总分：${sub.totalScore ?? '待核'}/${sub.maxScore ?? '—'}` : undefined,
        isLastFile ? summarySheet : undefined,
      ),
    );
    annotatedBytes += documents.at(-1)!.length;
    requireState(annotatedBytes <= PDF_BYTES, '批注 PDF 超出大小限制');
    offset += pages;
  }
  const output = documents.length === 1 ? documents[0] : await py.merge(documents);
  const key = `${cachePrefix}${mode}-${randomUUID()}.pdf`;
  await storage.put(key, output);
  let outcome: 'saved' | 'concurrent_same_version' | 'stale';
  try {
    outcome = await db.transaction(async (tx) => {
      const live = await tx.lock('submissions', id);
      if (!live || live.updatedAt !== sub.updatedAt || live.status !== 'done') return 'stale' as const;
      // Two changes may share the same millisecond. Never cache or return a stale score sheet.
      const current = (await tx.list('questionResults', { submissionId: id })).sort(byOrder);
      if (JSON.stringify(current) !== JSON.stringify(results)) return 'stale' as const;
      if (live[cacheField] !== cachedKey) return 'concurrent_same_version' as const;
      await tx.put('submissions', { ...live, [cacheField]: key });
      return 'saved' as const;
    });
  } catch (err) {
    await storage.delete(key).catch(() => {});
    throw err;
  }
  if (outcome === 'saved' && cachedKey) await storage.delete(cachedKey).catch(() => {});
  if (outcome !== 'saved') {
    await storage.delete(key).catch(() => {});
  }
  requireState(outcome !== 'stale', '答卷已更新，请重新导出');
  return output;
}

export async function exportBatch(
  workflow: Workflow,
  b: Batch,
  format: 'csv' | 'zip',
  mode: ExportPdfMode = 'compact',
) {
  const subs = await workflow.deps.db.list('submissions', { batchId: b.id });
  const summary = csv([
    ['答卷', '状态', '总分', '满分', '存疑数'],
    ...subs.map((s) => [s.label, s.status, s.totalScore, s.maxScore, s.needsReviewCount]),
  ]);
  if (format === 'csv') return summary;
  const entries: Record<string, Buffer> = { 'grades.csv': Buffer.from(summary) };
  let size = 0;
  for (const s of subs.filter((s: Submission) => s.status === 'done')) {
    const pdf = await exportPdf(workflow, s.id, mode);
    size += pdf.length;
    requireState(size < 128_000_000, '批量导出超出大小限制，请分卷下载');
    entries[s.id + '.pdf'] = pdf;
  }
  return zip(entries);
}
