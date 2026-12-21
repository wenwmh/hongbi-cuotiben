import { createHash } from 'node:crypto';
import { listIn } from '@hongbi/db';
import type { Repositories } from '@hongbi/db';
import {
  LoginLimiter,
  sanitizeSvg,
  zip,
  type StorageAdapter,
  type ZipEntryValue,
} from '@hongbi/grading-core';
import {
  formatExportPartNo,
  paperMarkdown,
  paperTex,
  rasterizeSvgToPng,
  transcodeRasterForLatex,
  type ExportResolvedOption,
  type ExportResolvedPartFigures,
  type ExportResolvedQuestionFigures,
  type ExportableQuestion,
} from '@hongbi/pi-grader';
import {
  id,
  normalizeQuestionNo,
  z,
  type DraftStandardQuestion,
  type FigureKind,
  type Mistake,
  type MistakeFigureMode,
  type OptionLayout,
  type Paper,
  type PaperQuestion,
  type PoolQuestion,
  type QuestionPart,
  type SpatialRegion,
  type SpatialVerificationStatus,
  type StructuredOption,
} from '@hongbi/schema';
import { historicalMistake, isAutoDraftPaper, matchingSlot, withHistoricalIds } from '@hongbi/worker';
import type { Context } from './context.js';
import {
  bad,
  contentDispositionAttachment,
  exists,
  HttpError,
  prefix,
  requireState,
} from './context.js';

export function createExportRateLimiter(maxPerMinute = 40) {
  const limiter = new LoginLimiter(maxPerMinute, 60_000);
  return (userId: string) => {
    if (!limiter.take(`export:${userId}`)) {
      throw new HttpError(429, '导出请求过于频繁，请稍后重试');
    }
  };
}

const MAX_FIGURE_BYTES = 5_000_000;
const MAX_BUNDLE_BYTES = 128_000_000;

type RasterMime = 'image/png' | 'image/jpeg' | 'image/webp';
type RasterExt = 'png' | 'jpg' | 'webp';

const RASTER_EXT_BY_MIME: Record<RasterMime, RasterExt> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

const MATH_VECTOR_KINDS = new Set<FigureKind>([
  'geometry',
  'function_plot',
  'chart',
  'circuit',
]);

// 强指代图词：明确指向卷面中存在的具体图形（即使文字选项完整，无图仍算缺图）
const STRONG_STEM_FIGURE_CUE_RE =
  /(?:如图|如图所示|下图|上图|右图|左图|见图|见上图|见下图|图中)/u;

// 弱选项指代词：仅当选择题缺少实质文字选项且未关联配图时提示缺图，不对含完整文字选项的纯文字概念题误报
const CHOICE_GRAPHIC_CUE_RE =
  /(?:四个图形|下列图形|以下图形|四个图案|下列图案|四个图标|下列图标|以下图标|图标)/u;

interface LoadedRaster {
  mime: RasterMime;
  ext: RasterExt;
  buffer: Buffer;
  sha8: string;
}

export interface PaperExportPreflightIssue {
  paperQuestionId: string;
  questionId: string | null;
  no: string;
  orderIndex: number;
  reason: string;
  target: 'stem' | 'option' | 'part' | 'part_option';
  optionKey?: string;
  partId?: string;
  partNo?: string;
  warningCode?:
    | 'page_mismatch_warning'
    | 'overlap_warning'
    | 'clipped_warning'
    | 'rejected'
    | 'tikz_quality_warning';
}

const TIKZ_MATH_FORBIDDEN_RE = /[\u2460-\u2473\u4e00-\u9fff]/u;

function stripTikzComments(src: string): string {
  return src
    .split(/\r?\n/)
    .map((line) => {
      let i = 0;
      while (i < line.length) {
        const ch = line[i];
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === '%') {
          return line.slice(0, i);
        }
        i += 1;
      }
      return line;
    })
    .join('\n');
}

/**
 * Scans comment-stripped TikZ source for real paired inline math segments (`$...$` and `\(...\)`)
 * within a single brace/statement scope, respecting `\\` and `\$` escapes so adjacent nodes like
 * `\node {$A$}; \node {时间(s)}; \node {$B$};` never cross-pair across statements.
 */
function hasChineseOrCircledInTikzMath(clean: string): boolean {
  let braceDepth = 0;
  let inMath: null | 'dollar' | 'paren' = null;
  let mathStartDepth = 0;
  let mathBuf = '';

  for (let i = 0; i < clean.length; ) {
    const ch = clean[i];
    if (ch === '\\') {
      const next = clean[i + 1];
      if (next === '(' && !inMath) {
        inMath = 'paren';
        mathStartDepth = braceDepth;
        mathBuf = '';
        i += 2;
        continue;
      }
      if (next === ')' && inMath === 'paren') {
        if (TIKZ_MATH_FORBIDDEN_RE.test(mathBuf)) return true;
        inMath = null;
        mathBuf = '';
        i += 2;
        continue;
      }
      if (next !== undefined) {
        if (inMath) mathBuf += ch + next;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (ch === '{') {
      braceDepth += 1;
      if (inMath) mathBuf += ch;
      i += 1;
      continue;
    }

    if (ch === '}') {
      if (inMath && braceDepth === mathStartDepth) {
        inMath = null;
        mathBuf = '';
      }
      braceDepth = Math.max(0, braceDepth - 1);
      if (inMath) mathBuf += ch;
      i += 1;
      continue;
    }

    if (ch === ';' || ch === '\n') {
      inMath = null;
      mathBuf = '';
      i += 1;
      continue;
    }

    if (ch === '$') {
      const isDouble = clean[i + 1] === '$';
      if (!inMath) {
        inMath = 'dollar';
        mathStartDepth = braceDepth;
        mathBuf = '';
      } else if (inMath === 'dollar') {
        if (TIKZ_MATH_FORBIDDEN_RE.test(mathBuf)) return true;
        inMath = null;
        mathBuf = '';
      }
      i += isDouble ? 2 : 1;
      continue;
    }

    if (inMath) mathBuf += ch;
    i += 1;
  }

  return false;
}

/**
 * Strips the text-label brace block `{...}` of TikZ `\node` / `node` commands while preserving
 * `at (x,y)` and drawing coordinates so numeric labels like `$A(0, 120)$` are not mistaken for
 * unnormalized physical drawing coordinates.
 */
function stripTikzNodeLabelBraces(clean: string): string {
  const out: string[] = [];
  let i = 0;
  const n = clean.length;

  const isIdentChar = (c: string | undefined) => Boolean(c && /[A-Za-z]/.test(c));

  while (i < n) {
    // Match `\node` or standalone path `node`
    let matchedNodeLen = 0;
    if (clean.startsWith('\\node', i) && !isIdentChar(clean[i + 5])) {
      matchedNodeLen = 5;
    } else if (
      clean.startsWith('node', i) &&
      !isIdentChar(clean[i + 4]) &&
      (i === 0 || !isIdentChar(clean[i - 1])) &&
      clean[i - 1] !== '\\'
    ) {
      matchedNodeLen = 4;
    }

    if (matchedNodeLen === 0) {
      out.push(clean[i]);
      i += 1;
      continue;
    }

    out.push(clean.slice(i, i + matchedNodeLen));
    i += matchedNodeLen;

    // Advance past whitespace, `[...]`, `(...)`, `at (...)` until the label `{...}` or `;`
    while (i < n) {
      const ch = clean[i];
      if (ch === ';') break;
      if (ch === '{') {
        // Consume balanced `{...}` and emit empty `{}`
        let depth = 0;
        while (i < n) {
          if (clean[i] === '\\' && i + 1 < n) {
            i += 2;
            continue;
          }
          if (clean[i] === '{') depth += 1;
          else if (clean[i] === '}') {
            depth -= 1;
            if (depth <= 0) {
              i += 1;
              break;
            }
          }
          i += 1;
        }
        out.push('{}');
        break;
      }
      if (ch === '[') {
        let depth = 0;
        const start = i;
        while (i < n) {
          if (clean[i] === '\\' && i + 1 < n) {
            i += 2;
            continue;
          }
          if (clean[i] === '[') depth += 1;
          else if (clean[i] === ']') {
            depth -= 1;
            if (depth <= 0) {
              i += 1;
              break;
            }
          }
          i += 1;
        }
        out.push(clean.slice(start, i));
        continue;
      }
      out.push(ch);
      i += 1;
    }
  }

  return out.join('');
}

export function inspectTikzQualityIssue(tikz: string): string | null {
  const trimmed = tikz.trim();
  if (!trimmed) return null;
  const clean = stripTikzComments(trimmed);
  if (clean.includes('\\begin{tikzpicture}') && !clean.includes('\\end{tikzpicture}')) {
    return '矢量 TikZ 结构不完整（缺少 \\end{tikzpicture}），建议重绘或改用高清原图导出';
  }
  const arcCount = (clean.match(/\barc\s*\(/g) ?? []).length;
  const hasNode = /\\node\b|\bnode\s*(?:\[|\(|\{)/.test(clean);
  const hasPieWedge = /\\fill(?:draw)?\b/.test(clean) && /--\s*cycle\b/.test(clean);
  if (arcCount >= 2 && hasPieWedge && !hasNode) {
    return '矢量 TikZ 扇形图缺少组别/百分比文字标签，建议核对或改用高清原图导出';
  }
  if (hasChineseOrCircledInTikzMath(clean)) {
    return '矢量 TikZ 数学模式内包含中文或带圈数字，XeLaTeX 导出可能缺字';
  }
  const hasDownscale = /(?:x|y)?scale\s*=\s*0?\.\d+/i.test(clean);
  if (!hasDownscale) {
    const geomOnly = stripTikzNodeLabelBraces(clean);
    const coordRe = /\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)/g;
    let m: RegExpExecArray | null;
    while ((m = coordRe.exec(geomOnly)) !== null) {
      const x = Math.abs(Number(m[1]));
      const y = Math.abs(Number(m[2]));
      if ((Number.isFinite(x) && x > 100) || (Number.isFinite(y) && y > 100)) {
        return '矢量 TikZ 包含未归一化超大坐标，存在 XeLaTeX 编译尺寸溢出风险';
      }
    }
  }
  return null;
}

function formatSpatialWarningReason(status: SpatialVerificationStatus, note: string): string {
  const detail = note.trim();
  if (status === 'page_mismatch_warning') {
    return detail ? `原图疑似错页（${detail}）` : '原图疑似错页，请核对原卷页码并重框';
  }
  if (status === 'overlap_warning') {
    return detail ? `原图裁框疑似重叠（${detail}）` : '原图裁框疑似与同页他题重叠，请核对并重框';
  }
  if (status === 'clipped_warning') {
    return detail ? `原图边缘疑似裁切不全（${detail}）` : '原图边缘疑似裁切不全，请核对并重框';
  }
  return detail ? `原图空间校验未通过（${detail}）` : '原图空间校验未通过，请重新框选';
}

const SPATIAL_WARNING_STATUSES = new Set<SpatialVerificationStatus>([
  'page_mismatch_warning',
  'overlap_warning',
  'clipped_warning',
  'rejected',
]);

export interface PaperExportPreflightResult {
  paperId: string;
  title: string;
  questionCount: number;
  hasRasterFigures: boolean;
  hasAnyFigures: boolean;
  rasterFigureCount: number;
  vectorFigureCount: number;
  recommendedTexFormat: 'tex_zip' | 'tex';
  recommendedMdFormat: 'md_zip' | 'md';
  missingCount: number;
  issues: PaperExportPreflightIssue[];
}

export interface ExportablePaperItem extends ExportableQuestion {
  id: string;
  figureImageKey?: string | null;
}

function detectRasterMime(buf: Buffer | undefined | null): RasterMime | null {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > MAX_FIGURE_BYTES) return null;
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

function sanitizeAsciiFigureSegment(raw: string, fallback = 'fig'): string {
  const cleaned = raw
    .normalize('NFKC')
    .replace(/\.\.+/g, '_')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 28);
  return cleaned || fallback;
}

function assertSafeZipFigurePath(relPath: string): string {
  if (
    !relPath.startsWith('figures/') ||
    relPath.includes('..') ||
    relPath.includes('\\') ||
    relPath.includes('\0') ||
    !/^figures\/[A-Za-z0-9_.-]+$/.test(relPath)
  ) {
    throw new Error(`Unsafe figure path rejected: ${relPath}`);
  }
  return relPath;
}

function allocateFigurePath(
  entries: Record<string, Buffer>,
  base: string,
  ext: 'png' | 'jpg' | 'webp' | 'svg',
): string {
  const first = assertSafeZipFigurePath(`figures/${base}.${ext}`);
  if (!(first in entries)) return first;
  let seq = 2;
  while (assertSafeZipFigurePath(`figures/${base}_${seq}.${ext}`) in entries) {
    seq += 1;
  }
  return assertSafeZipFigurePath(`figures/${base}_${seq}.${ext}`);
}

function orderStructuredOptions(opts: readonly StructuredOption[]): StructuredOption[] {
  if (opts.length <= 1) return [...opts];
  const allSingleAscii = opts.every((o) => /^[A-H]$/i.test(o.key.trim()));
  if (!allSingleAscii) return [...opts];
  return [...opts].sort((a, b) =>
    a.key.trim().toUpperCase().localeCompare(b.key.trim().toUpperCase()),
  );
}

function createRasterLoader(storage: StorageAdapter) {
  const cache = new Map<string, Promise<LoadedRaster | null>>();
  return (key: string | null | undefined): Promise<LoadedRaster | null> => {
    const trimmed = key?.trim();
    if (!trimmed) return Promise.resolve(null);
    const cached = cache.get(trimmed);
    if (cached) return cached;
    const pending = (async (): Promise<LoadedRaster | null> => {
      try {
        const buf = await storage.get(trimmed, MAX_FIGURE_BYTES);
        const mime = detectRasterMime(buf);
        if (!mime) return null;
        return {
          mime,
          ext: RASTER_EXT_BY_MIME[mime],
          buffer: buf,
          sha8: createHash('sha256').update(buf).digest('hex').slice(0, 8),
        };
      } catch {
        return null;
      }
    })();
    cache.set(trimmed, pending);
    return pending;
  };
}

/**
 * 判断选项组是否应统一优先回退使用原卷裁剪图：
 * - 教师明确选择原图（figureMode === 'image'）；
 * - figureMode === 'auto' 且 figureKind === 'illustration'（与主图策略保持一致）；或
 * - 图形选项未重绘 / 重绘不完整（例如 4 个图形选项仅有部分有有效 SVG）。
 */
function shouldPreferOriginalForOptions(
  opts: readonly StructuredOption[],
  figureMode: MistakeFigureMode,
  figureKind: FigureKind = 'none',
): boolean {
  if (figureMode === 'image') return true;
  if (figureMode === 'auto' && figureKind === 'illustration') return true;
  const figBearing = opts.filter(
    (o) => Boolean(o.figureImageKey?.trim()) || Boolean(sanitizeSvg(o.figureSvg)),
  );
  if (figBearing.length === 0) return false;
  const allHaveValidSvg = figBearing.every((o) => Boolean(sanitizeSvg(o.figureSvg)));
  if (!allHaveValidSvg) return true;
  const anyPureOptMissingSvg = opts.some(
    (o) => !o.contentLatex.trim() && !sanitizeSvg(o.figureSvg),
  );
  return anyPureOptMissingSvg;
}

export async function buildExportBundle(opts: {
  storage: StorageAdapter;
  title: string;
  subtitle?: string;
  questions: readonly ExportablePaperItem[];
  format: 'tex_zip' | 'md_zip';
  entryFilename: 'paper.tex' | 'paper.md' | 'worksheet.tex' | 'worksheet.md';
  showAnswers: boolean;
  includeAnswerSpace?: boolean;
  studentWrongByKey?: ReadonlyMap<string, string>;
}): Promise<{ zipBuffer: Buffer; figureCount: number; sourceText: string }> {
  const { storage, title, subtitle, questions, format, entryFilename, showAnswers } = opts;
  const isLatex = format === 'tex_zip';
  const loadRaster = createRasterLoader(storage);

  const figureEntries: Record<string, Buffer> = {};
  const figurePathByDedup = new Map<string, string>();
  let totalFigureBytes = 0;

  const registerAsset = (
    dedupKey: string,
    label: string,
    ext: 'png' | 'jpg' | 'webp' | 'svg',
    buf: Buffer,
  ): string => {
    const existing = figurePathByDedup.get(dedupKey);
    if (existing) return existing;
    totalFigureBytes += buf.length;
    requireState(totalFigureBytes < MAX_BUNDLE_BYTES, '导出配图总大小超出限制，请分卷导出');
    const sha8 = createHash('sha256').update(buf).digest('hex').slice(0, 8);
    const safeLabel = sanitizeAsciiFigureSegment(label, 'fig');
    const relPath = allocateFigurePath(figureEntries, `${safeLabel}_${sha8}`, ext);
    figureEntries[relPath] = buf;
    figurePathByDedup.set(dedupKey, relPath);
    return relPath;
  };

  const registerRasterKey = async (
    imageKey: string | null | undefined,
    label: string,
  ): Promise<string | null> => {
    const trimmed = imageKey?.trim();
    if (!trimmed) return null;
    const raster = await loadRaster(trimmed);
    if (!raster) return null;
    if (isLatex) {
      const dedupKey = `tex_img:${trimmed}`;
      const existing = figurePathByDedup.get(dedupKey);
      if (existing) return existing;
      try {
        const transcoded = await transcodeRasterForLatex(raster.buffer);
        return registerAsset(dedupKey, label, transcoded.ext, transcoded.buffer);
      } catch {
        // 若转码异常且原图本身不是 PNG/JPG，放弃损坏图避免 XeLaTeX 编译报错
        if (raster.ext === 'png' || raster.ext === 'jpg') {
          return registerAsset(dedupKey, label, raster.ext, raster.buffer);
        }
        return null;
      }
    }
    return registerAsset(`md_img:${trimmed}`, label, raster.ext, raster.buffer);
  };

  const registerSvg = async (rawSvg: string | null | undefined, label: string): Promise<string | null> => {
    const cleanSvg = sanitizeSvg(rawSvg);
    if (!cleanSvg) return null;
    const svgHash = createHash('sha256').update(cleanSvg, 'utf8').digest('hex');
    if (isLatex) {
      const dedupKey = `tex_svg:${svgHash}`;
      const existing = figurePathByDedup.get(dedupKey);
      if (existing) return existing;
      try {
        const pngBuf = await rasterizeSvgToPng(cleanSvg);
        return registerAsset(dedupKey, label, 'png', pngBuf);
      } catch {
        return null;
      }
    }
    return registerAsset(`md_svg:${svgHash}`, label, 'svg', Buffer.from(cleanSvg, 'utf8'));
  };

  const resolveOptionGroup = async (
    qLabel: string,
    layout: OptionLayout | undefined,
    rawOpts: readonly StructuredOption[] | undefined,
    figureMode: MistakeFigureMode,
    figureKind: FigureKind = 'none',
  ): Promise<ExportResolvedOption[] | undefined> => {
    if (layout === 'in_stem_figure' || !rawOpts || rawOpts.length === 0) return undefined;
    const ordered = orderStructuredOptions(rawOpts);
    const anyOptionHasFig = ordered.some(
      (o) => Boolean(o.figureImageKey?.trim()) || Boolean(sanitizeSvg(o.figureSvg)),
    );
    if (!anyOptionHasFig) return undefined;

    const preferOriginal = shouldPreferOriginalForOptions(ordered, figureMode, figureKind);
    const resolved: ExportResolvedOption[] = [];
    for (const opt of ordered) {
      const optKey = opt.key.trim().toUpperCase();
      const optLabel = `${qLabel}_opt${sanitizeAsciiFigureSegment(optKey, 'X')}`;
      let figurePath: string | null = null;
      if (preferOriginal) {
        figurePath =
          (await registerRasterKey(opt.figureImageKey, optLabel)) ??
          (await registerSvg(opt.figureSvg, optLabel));
      } else {
        figurePath =
          (await registerSvg(opt.figureSvg, optLabel)) ??
          (await registerRasterKey(opt.figureImageKey, optLabel));
      }
      resolved.push({
        key: optKey,
        contentLatex: opt.contentLatex.trim(),
        figurePath,
      });
    }
    return resolved;
  };

  const resolvedFigures = new Map<string, ExportResolvedQuestionFigures>();

  for (let idx = 0; idx < questions.length; idx++) {
    const q = questions[idx];
    const qKey = q.id || `index:${idx}`;
    const qLabel = `q${sanitizeAsciiFigureSegment(normalizeQuestionNo(q.no) || String(idx + 1), String(idx + 1))}`;
    const figureMode: MistakeFigureMode = q.figureMode ?? 'auto';
    const figureKind: FigureKind = q.figureKind ?? 'none';
    const isMathVector = MATH_VECTOR_KINDS.has(figureKind);
    const cleanTikz = q.figureTikz?.trim() || null;
    const cleanSvg = sanitizeSvg(q.figureSvg);

    let mainFigurePath: string | null = null;
    let mainFigureTikz: string | null = null;

    if (isLatex) {
      if (figureMode === 'image') {
        mainFigurePath = await registerRasterKey(q.figureImageKey, qLabel);
        if (!mainFigurePath) {
          if (cleanTikz) mainFigureTikz = cleanTikz;
          else mainFigurePath = await registerSvg(cleanSvg, qLabel);
        }
      } else if (figureMode === 'svg' || (figureMode === 'auto' && isMathVector && (cleanTikz || cleanSvg))) {
        if (cleanTikz) {
          mainFigureTikz = cleanTikz;
        } else {
          mainFigurePath =
            (await registerSvg(cleanSvg, qLabel)) ??
            (await registerRasterKey(q.figureImageKey, qLabel));
        }
      } else {
        mainFigurePath = await registerRasterKey(q.figureImageKey, qLabel);
        if (!mainFigurePath) {
          if (cleanTikz) mainFigureTikz = cleanTikz;
          else mainFigurePath = await registerSvg(cleanSvg, qLabel);
        }
      }
    } else {
      if (figureMode === 'svg' || (figureMode === 'auto' && isMathVector && cleanSvg)) {
        mainFigurePath =
          (await registerSvg(cleanSvg, qLabel)) ??
          (await registerRasterKey(q.figureImageKey, qLabel));
      } else {
        mainFigurePath =
          (await registerRasterKey(q.figureImageKey, qLabel)) ??
          (await registerSvg(cleanSvg, qLabel));
      }
    }

    const resolvedOpts = await resolveOptionGroup(
      qLabel,
      q.optionLayout,
      q.structuredOptions,
      figureMode,
      figureKind,
    );

    const partsById = new Map<string, ExportResolvedPartFigures>();
    const parts = q.parts ?? [];
    for (let pIdx = 0; pIdx < parts.length; pIdx++) {
      const part = parts[pIdx];
      const partLabel = `${qLabel}_p${pIdx + 1}`;
      let partFigurePath: string | null = null;
      if (figureMode === 'image') {
        partFigurePath =
          (await registerRasterKey(part.figureImageKey, partLabel)) ??
          (await registerSvg(part.figureSvg, partLabel));
      } else if (figureMode === 'svg' || (figureMode === 'auto' && isMathVector && sanitizeSvg(part.figureSvg))) {
        partFigurePath =
          (await registerSvg(part.figureSvg, partLabel)) ??
          (await registerRasterKey(part.figureImageKey, partLabel));
      } else {
        partFigurePath =
          (await registerRasterKey(part.figureImageKey, partLabel)) ??
          (await registerSvg(part.figureSvg, partLabel));
      }
      const partOpts = await resolveOptionGroup(
        partLabel,
        part.optionLayout,
        part.structuredOptions,
        figureMode,
        figureKind,
      );
      if (partFigurePath || partOpts) {
        partsById.set(part.id || `part:${pIdx}`, {
          figurePath: partFigurePath,
          options: partOpts,
        });
      }
    }

    resolvedFigures.set(qKey, {
      figurePath: mainFigurePath,
      figureTikz: mainFigureTikz,
      options: resolvedOpts,
      partsById: partsById.size > 0 ? partsById : undefined,
    });
  }

  const renderOpts = {
    showAnswers,
    includeGraphicx: isLatex,
    includeAnswerSpace: opts.includeAnswerSpace ?? true,
    includePartScores: entryFilename === 'paper.tex' || entryFilename === 'paper.md',
    subtitle,
    resolvedFigures,
    studentWrongByKey: opts.studentWrongByKey,
  };
  const sourceText = isLatex
    ? paperTex(title, questions, renderOpts)
    : paperMarkdown(title, questions, renderOpts);

  const sourceBuf = Buffer.from(sourceText, 'utf8');
  let totalBytes = sourceBuf.length;
  const entries: Record<string, ZipEntryValue> = {
    [entryFilename]: sourceBuf,
  };
  for (const [figPath, figBuf] of Object.entries(figureEntries)) {
    assertSafeZipFigurePath(figPath);
    totalBytes += figBuf.length;
    requireState(totalBytes < MAX_BUNDLE_BYTES, '导出压缩包超出大小限制，请分卷导出');
    entries[figPath] = figPath.endsWith('.svg') ? figBuf : [figBuf, { level: 0 }];
  }

  return {
    zipBuffer: zip(entries, { level: 6 }),
    figureCount: Object.keys(figureEntries).length,
    sourceText,
  };
}

export async function inspectPaperExportPreflight(
  storage: StorageAdapter,
  paper: Pick<Paper, 'id' | 'title'>,
  questions: readonly Omit<PaperQuestion, 'embedding'>[],
  opts?: {
    db?: Repositories;
    spatialRegions?: readonly SpatialRegion[];
  },
): Promise<PaperExportPreflightResult> {
  const loadRaster = createRasterLoader(storage);
  const issues: PaperExportPreflightIssue[] = [];
  let rasterFigureCount = 0;
  let vectorFigureCount = 0;
  let hasNonTikzVectorForTex = false;

  const targetIds = [
    ...new Set(
      questions.flatMap((q) => [q.id, q.questionId].filter((v): v is string => Boolean(v))),
    ),
  ];
  const paperPageIds = opts?.db
    ? new Set(
        (await opts.db.list('documentPages', { ownerType: 'paper', ownerId: paper.id })).map(
          (dp) => dp.id,
        ),
      )
    : null;
  const rawSpatialRegions =
    opts?.spatialRegions ??
    (opts?.db && targetIds.length > 0
      ? await listIn(opts.db, 'spatialRegions', 'targetId', targetIds)
      : []);
  const spatialRegions = paperPageIds
    ? rawSpatialRegions.filter((reg) => paperPageIds.has(reg.documentPageId))
    : rawSpatialRegions;
  const regionsByTargetId = new Map<string, SpatialRegion[]>();
  for (const reg of spatialRegions) {
    const arr = regionsByTargetId.get(reg.targetId) ?? [];
    arr.push(reg);
    regionsByTargetId.set(reg.targetId, arr);
  }
  const findWarningRegion = (
    q: Omit<PaperQuestion, 'embedding'>,
    targetType: SpatialRegion['targetType'],
    subKeys: readonly string[],
    currentImageKey: string | null | undefined,
  ): SpatialRegion | undefined => {
    if (!currentImageKey) return undefined;
    const slotRegions = regionsByTargetId.get(q.id) ?? [];
    const legacyPoolRegions =
      q.questionId && q.questionId !== q.id ? (regionsByTargetId.get(q.questionId) ?? []) : [];
    const candidates = [...slotRegions, ...legacyPoolRegions];
    const keySet = new Set(subKeys);
    return candidates
      .filter(
        (r) =>
          r.targetType === targetType &&
          keySet.has(r.subKey) &&
          SPATIAL_WARNING_STATUSES.has(r.verificationStatus) &&
          (!r.cropImageKey || r.cropImageKey === currentImageKey),
      )
      .sort((a, b) => {
        const aSlot = a.targetId === q.id ? 1 : 0;
        const bSlot = b.targetId === q.id ? 1 : 0;
        if (aSlot !== bSlot) return bSlot - aSlot;
        return b.updatedAt.localeCompare(a.updatedAt);
      })[0];
  };

  for (const q of questions) {
    const mainRaster = q.figureImageKey ? await loadRaster(q.figureImageKey) : null;
    const hasMainRaster = Boolean(mainRaster);
    const hasMainSvg = Boolean(sanitizeSvg(q.figureSvg));
    const hasMainTikz = Boolean(q.figureTikz?.trim());
    const hasMainVector = hasMainSvg || hasMainTikz;
    const hasAnyMainFigure = hasMainRaster || hasMainVector;

    if (hasMainRaster) rasterFigureCount += 1;
    else if (hasMainVector) {
      vectorFigureCount += 1;
      if (!hasMainTikz && hasMainSvg) hasNonTikzVectorForTex = true;
    }

    const orderedOpts = orderStructuredOptions(q.structuredOptions ?? []);
    const optPresence: Array<{
      opt: StructuredOption;
      hasRaster: boolean;
      hasSvg: boolean;
    }> = [];
    for (const opt of orderedOpts) {
      const optRaster = opt.figureImageKey ? await loadRaster(opt.figureImageKey) : null;
      const optSvg = Boolean(sanitizeSvg(opt.figureSvg));
      if (optRaster) rasterFigureCount += 1;
      else if (optSvg) {
        vectorFigureCount += 1;
        hasNonTikzVectorForTex = true;
      }
      optPresence.push({ opt, hasRaster: Boolean(optRaster), hasSvg: optSvg });
    }

    const anyOptHasFigure = optPresence.some((x) => x.hasRaster || x.hasSvg);
    const allOptsHaveFigure =
      optPresence.length >= 2 && optPresence.every((x) => x.hasRaster || x.hasSvg);
    const anyOptDeclaredImageKey = orderedOpts.some((o) => Boolean(o.figureImageKey?.trim()));
    const hasSubstantiveTextOptions =
      orderedOpts.some((o) => o.contentLatex.trim().length > 0) ||
      q.optionsJson.some((o) => o.trim().replace(/^[A-Ha-h][.、．:：\s)]*$/, '').length > 0);
    const isGraphicChoiceWithoutStem =
      q.kind === 'choice' &&
      q.optionLayout !== 'in_stem_figure' &&
      (anyOptHasFigure ||
        anyOptDeclaredImageKey ||
        (orderedOpts.length >= 2 &&
          orderedOpts.every((o) => !o.contentLatex.trim())));

    // 1) 检查分选项独立配图缺失（如 A-D 缺任一项，或 figureImageKey 文件丢失）
    if (isGraphicChoiceWithoutStem) {
      for (const { opt, hasRaster, hasSvg } of optPresence) {
        if (!hasRaster && !hasSvg) {
          const isKeyBroken = Boolean(opt.figureImageKey?.trim());
          const optNeedsFigure =
            isKeyBroken ||
            !opt.contentLatex.trim() ||
            anyOptHasFigure;
          if (optNeedsFigure) {
            issues.push({
              paperQuestionId: q.id,
              questionId: q.questionId ?? null,
              no: q.no,
              orderIndex: q.orderIndex,
              reason: isKeyBroken
                ? `选项 ${opt.key.trim().toUpperCase()} 原图文件缺失`
                : `缺少选项 ${opt.key.trim().toUpperCase()} 配图`,
              target: 'option',
              optionKey: opt.key.trim().toUpperCase(),
            });
          }
        }
      }
    }

    // 2) 检查题干主图缺失
    if (q.optionLayout === 'in_stem_figure') {
      if (!hasAnyMainFigure) {
        issues.push({
          paperQuestionId: q.id,
          questionId: q.questionId ?? null,
          no: q.no,
          orderIndex: q.orderIndex,
          reason: '缺少题干原图（四个图形选项内嵌于题干配图）',
          target: 'stem',
        });
      }
    } else if (q.figureImageKey?.trim() && !hasMainRaster && !hasMainVector) {
      issues.push({
        paperQuestionId: q.id,
        questionId: q.questionId ?? null,
        no: q.no,
        orderIndex: q.orderIndex,
        reason: '题干原图文件缺失且无可用矢量图',
        target: 'stem',
      });
    } else {
      const hasStrongStemCue = STRONG_STEM_FIGURE_CUE_RE.test(q.stemLatex);
      // 强指代图词（如图/下图/右图等）或母题显式带 diagramSpec 时，即使选项已有配图仍要求题干主图；
      // 弱概念词不对含完整文字选项的纯文字题误报
      const expectsStemFigure =
        hasStrongStemCue ||
        Boolean(q.diagramSpec) ||
        (q.figureKind !== 'none' && !isGraphicChoiceWithoutStem) ||
        (q.kind === 'choice' &&
          CHOICE_GRAPHIC_CUE_RE.test(q.stemLatex) &&
          !hasSubstantiveTextOptions &&
          !allOptsHaveFigure &&
          !anyOptHasFigure &&
          !isGraphicChoiceWithoutStem);
      if (expectsStemFigure && !hasAnyMainFigure) {
        issues.push({
          paperQuestionId: q.id,
          questionId: q.questionId ?? null,
          no: q.no,
          orderIndex: q.orderIndex,
          reason: '缺少题干原图',
          target: 'stem',
        });
      }
    }

    // 2b) 检查题干原图空间溯源告警（错页/重叠/裁切不全）与 TikZ 质量门禁
    const usesTikzForTex =
      hasMainTikz &&
      !(q.figureMode === 'image' && hasMainRaster) &&
      (q.figureMode === 'svg' || MATH_VECTOR_KINDS.has(q.figureKind ?? 'none') || !hasMainRaster);
    const usesMainVector =
      !(q.figureMode === 'image' && hasMainRaster) &&
      (usesTikzForTex ||
        (hasMainSvg &&
          (q.figureMode === 'svg' || MATH_VECTOR_KINDS.has(q.figureKind ?? 'none') || !hasMainRaster)));
    const stemWarnRegion =
      hasMainRaster && !usesMainVector
        ? findWarningRegion(q, 'question_stem_figure', [''], q.figureImageKey)
        : undefined;
    if (stemWarnRegion && SPATIAL_WARNING_STATUSES.has(stemWarnRegion.verificationStatus)) {
      issues.push({
        paperQuestionId: q.id,
        questionId: q.questionId ?? null,
        no: q.no,
        orderIndex: q.orderIndex,
        reason: formatSpatialWarningReason(
          stemWarnRegion.verificationStatus,
          stemWarnRegion.verificationNote,
        ),
        target: 'stem',
        warningCode: stemWarnRegion.verificationStatus as PaperExportPreflightIssue['warningCode'],
      });
    }
    if (usesTikzForTex && q.figureTikz) {
      const tikzIssue = inspectTikzQualityIssue(q.figureTikz);
      if (tikzIssue) {
        issues.push({
          paperQuestionId: q.id,
          questionId: q.questionId ?? null,
          no: q.no,
          orderIndex: q.orderIndex,
          reason: tikzIssue,
          target: 'stem',
          warningCode: 'tikz_quality_warning',
        });
      }
    }

    // 2c) 检查分选项原图空间溯源告警（仅在导出实际使用该选项光栅原图时告警）
    const preferOriginalOpts = shouldPreferOriginalForOptions(
      orderedOpts,
      q.figureMode ?? 'auto',
      q.figureKind ?? 'none',
    );
    for (const { opt, hasRaster, hasSvg } of optPresence) {
      if (!hasRaster || (!preferOriginalOpts && hasSvg)) continue;
      const normKey = opt.key.trim().toUpperCase();
      const optWarnRegion = findWarningRegion(q, 'option_figure', [normKey], opt.figureImageKey);
      if (optWarnRegion && SPATIAL_WARNING_STATUSES.has(optWarnRegion.verificationStatus)) {
        issues.push({
          paperQuestionId: q.id,
          questionId: q.questionId ?? null,
          no: q.no,
          orderIndex: q.orderIndex,
          reason: `选项 ${normKey} ${formatSpatialWarningReason(
            optWarnRegion.verificationStatus,
            optWarnRegion.verificationNote,
          )}`,
          target: 'option',
          optionKey: normKey,
          warningCode: optWarnRegion.verificationStatus as PaperExportPreflightIssue['warningCode'],
        });
      }
    }

    // 3) 检查复合题 parts[] 小问配图与小问分选项配图
    for (const part of q.parts ?? []) {
      const partLabel = formatExportPartNo(part.partNo);
      const partRaster = part.figureImageKey ? await loadRaster(part.figureImageKey) : null;
      const hasPartRaster = Boolean(partRaster);
      const hasPartSvg = Boolean(sanitizeSvg(part.figureSvg));
      const hasPartFig = hasPartRaster || hasPartSvg;
      if (hasPartRaster) rasterFigureCount += 1;
      else if (hasPartSvg) {
        vectorFigureCount += 1;
        hasNonTikzVectorForTex = true;
      }

      const partOpts = orderStructuredOptions(part.structuredOptions ?? []);
      const partOptPresence: Array<{
        opt: StructuredOption;
        hasRaster: boolean;
        hasSvg: boolean;
      }> = [];
      for (const opt of partOpts) {
        const optRaster = opt.figureImageKey ? await loadRaster(opt.figureImageKey) : null;
        const optSvg = Boolean(sanitizeSvg(opt.figureSvg));
        if (optRaster) rasterFigureCount += 1;
        else if (optSvg) {
          vectorFigureCount += 1;
          hasNonTikzVectorForTex = true;
        }
        partOptPresence.push({ opt, hasRaster: Boolean(optRaster), hasSvg: optSvg });
      }
      const partAnyOptFig = partOptPresence.some((x) => x.hasRaster || x.hasSvg);
      const partAllOptFig =
        partOptPresence.length >= 2 && partOptPresence.every((x) => x.hasRaster || x.hasSvg);

      if (
        part.optionLayout !== 'in_stem_figure' &&
        (partAnyOptFig ||
          partOpts.some((o) => Boolean(o.figureImageKey?.trim())) ||
          (part.kind === 'choice' && partOpts.length >= 2 && partOpts.every((o) => !o.contentLatex.trim())))
      ) {
        for (const { opt, hasRaster, hasSvg } of partOptPresence) {
          if (!hasRaster && !hasSvg) {
            issues.push({
              paperQuestionId: q.id,
              questionId: q.questionId ?? null,
              no: q.no,
              orderIndex: q.orderIndex,
              reason: `${partLabel} 缺少选项 ${opt.key.trim().toUpperCase()} 配图`,
              target: 'part_option',
              optionKey: opt.key.trim().toUpperCase(),
              partId: part.id,
              partNo: part.partNo,
            });
          }
        }
      }

      if (part.optionLayout === 'in_stem_figure') {
        if (!hasPartFig) {
          issues.push({
            paperQuestionId: q.id,
            questionId: q.questionId ?? null,
            no: q.no,
            orderIndex: q.orderIndex,
            reason: `${partLabel} 缺少配图（该小问选项内嵌于小问配图）`,
            target: 'part',
            partId: part.id,
            partNo: part.partNo,
          });
        }
      } else if (part.figureImageKey?.trim() && !hasPartFig) {
        issues.push({
          paperQuestionId: q.id,
          questionId: q.questionId ?? null,
          no: q.no,
          orderIndex: q.orderIndex,
          reason: `${partLabel} 原图文件缺失`,
          target: 'part',
          partId: part.id,
          partNo: part.partNo,
        });
      } else if (
        STRONG_STEM_FIGURE_CUE_RE.test(part.stemLatex) &&
        !partAllOptFig &&
        !hasPartFig &&
        !hasAnyMainFigure
      ) {
        issues.push({
          paperQuestionId: q.id,
          questionId: q.questionId ?? null,
          no: q.no,
          orderIndex: q.orderIndex,
          reason: `${partLabel} 缺少配图`,
          target: 'part',
          partId: part.id,
          partNo: part.partNo,
        });
      }
      const usesPartVector =
        hasPartSvg &&
        !(q.figureMode === 'image' && hasPartRaster) &&
        (q.figureMode === 'svg' || MATH_VECTOR_KINDS.has(q.figureKind ?? 'none') || !hasPartRaster);
      if (hasPartRaster && !usesPartVector) {
        const partWarnRegion = findWarningRegion(
          q,
          'part_figure',
          [part.id, normalizeQuestionNo(part.partNo)],
          part.figureImageKey,
        );
        if (partWarnRegion && SPATIAL_WARNING_STATUSES.has(partWarnRegion.verificationStatus)) {
          issues.push({
            paperQuestionId: q.id,
            questionId: q.questionId ?? null,
            no: q.no,
            orderIndex: q.orderIndex,
            reason: `${partLabel} ${formatSpatialWarningReason(
              partWarnRegion.verificationStatus,
              partWarnRegion.verificationNote,
            )}`,
            target: 'part',
            partId: part.id,
            partNo: part.partNo,
            warningCode: partWarnRegion.verificationStatus as PaperExportPreflightIssue['warningCode'],
          });
        }
      }

      const preferOriginalPartOpts = shouldPreferOriginalForOptions(
        partOpts,
        q.figureMode ?? 'auto',
        q.figureKind ?? 'none',
      );
      for (const { opt, hasRaster, hasSvg } of partOptPresence) {
        if (!hasRaster || (!preferOriginalPartOpts && hasSvg)) continue;
        const normKey = opt.key.trim().toUpperCase();
        const partOptWarnRegion = findWarningRegion(
          q,
          'part_option_figure',
          [`${part.id}:${normKey}`],
          opt.figureImageKey,
        );
        if (partOptWarnRegion && SPATIAL_WARNING_STATUSES.has(partOptWarnRegion.verificationStatus)) {
          issues.push({
            paperQuestionId: q.id,
            questionId: q.questionId ?? null,
            no: q.no,
            orderIndex: q.orderIndex,
            reason: `${partLabel} 选项 ${normKey} ${formatSpatialWarningReason(
              partOptWarnRegion.verificationStatus,
              partOptWarnRegion.verificationNote,
            )}`,
            target: 'part_option',
            optionKey: normKey,
            partId: part.id,
            partNo: part.partNo,
            warningCode: partOptWarnRegion.verificationStatus as PaperExportPreflightIssue['warningCode'],
          });
        }
      }
    }
  }

  const hasRasterFigures = rasterFigureCount > 0;
  const hasAnyFigures = rasterFigureCount > 0 || vectorFigureCount > 0;

  return {
    paperId: paper.id,
    title: paper.title,
    questionCount: questions.length,
    hasRasterFigures,
    hasAnyFigures,
    rasterFigureCount,
    vectorFigureCount,
    recommendedTexFormat: hasRasterFigures || hasNonTikzVectorForTex ? 'tex_zip' : 'tex',
    recommendedMdFormat: hasAnyFigures ? 'md_zip' : 'md',
    missingCount: issues.length,
    issues,
  };
}

export function stripPaperAnswersForJson(
  questions: readonly Omit<PaperQuestion, 'embedding'>[],
): Omit<PaperQuestion, 'embedding'>[] {
  return questions.map((q) => ({
    ...q,
    answerLatex: '',
    analysisLatex: '',
    answerSource: 'none',
    rubric: [],
    parts: (q.parts ?? []).map((p) => ({
      ...p,
      answerLatex: '',
      analysisLatex: '',
      rubric: [],
    })),
  }));
}

function sanitizePartsForWorksheet(
  parts: readonly QuestionPart[],
  includeAnswers: boolean,
): QuestionPart[] {
  if (includeAnswers) return [...parts];
  return parts.map((p) => ({
    ...p,
    answerLatex: '',
    analysisLatex: '',
    rubric: [],
  }));
}

const worksheetExportBody = z
  .strictObject({
    title: z.string().trim().min(1).max(160).default('错题巩固练习卷'),
    format: z.enum(['tex_zip', 'md_zip', 'tex', 'md']).default('tex_zip'),
    includeAnswers: z.boolean().default(true),
    mistakeIds: z.array(id).max(200).optional(),
    questionResultIds: z.array(id).max(200).optional(),
    questionIds: z.array(id).max(200).optional(),
  })
  .refine(
    (v) => {
      const provided = [
        Boolean(v.mistakeIds && v.mistakeIds.length > 0),
        Boolean(v.questionResultIds && v.questionResultIds.length > 0),
        Boolean(v.questionIds && v.questionIds.length > 0),
      ].filter(Boolean).length;
      return provided === 1;
    },
    '请提供且仅提供一种非空题目来源（mistakeIds / questionResultIds / questionIds）',
  );

export function paperExportRoutes(ctx: Context) {
  const { app, teacher, own, workflow } = ctx;
  const { db, storage } = workflow.deps;
  const limitExport = createExportRateLimiter();

  app.post(
    prefix + '/exports/worksheet',
    { schema: { body: worksheetExportBody } },
    async (req, reply) => {
      const a = await teacher(req);
      limitExport(a.id);
      const { title, format, includeAnswers, mistakeIds, questionResultIds, questionIds } = req.body;

      const exportItems: ExportablePaperItem[] = [];
      const studentWrongByKey = new Map<string, string>();

      if (mistakeIds && mistakeIds.length > 0) {
        const uniqueIds = [...new Set(mistakeIds)];
        const fetched = await listIn(db, 'mistakes', 'id', uniqueIds, {}, { lite: true });
        const byId = new Map(fetched.map((m) => [m.id, m]));

        const orderedMistakes: Mistake[] = [];
        for (const mid of mistakeIds) {
          const m = exists(byId.get(mid));
          own(a, m.ownerId);
          orderedMistakes.push(m);
        }

        const pqIds = [...new Set(orderedMistakes.map((m) => m.paperQuestionId).filter((v): v is string => Boolean(v)))];
        const qIds = [...new Set(orderedMistakes.map((m) => m.questionId).filter((v): v is string => Boolean(v)))];
        const [pqs, poolQs] = await Promise.all([
          pqIds.length > 0 ? listIn(db, 'paperQuestions', 'id', pqIds, {}, { lite: true }) : Promise.resolve([]),
          qIds.length > 0 ? listIn(db, 'questions', 'id', qIds, {}, { lite: true }) : Promise.resolve([]),
        ]);
        const pqById = new Map(pqs.map((pq) => [pq.id, pq]));
        const poolQById = new Map(poolQs.map((q) => [q.id, q]));

        orderedMistakes.forEach((m, idx) => {
          const rawPq = m.paperQuestionId ? pqById.get(m.paperQuestionId) : undefined;
          const ownedPq = rawPq && rawPq.ownerId === m.ownerId ? rawPq : undefined;
          const safePq = matchingSlot(m.questionId, ownedPq);
          const poolQ = m.questionId ? poolQById.get(m.questionId) : undefined;
          const safePoolQ = poolQ && poolQ.ownerId === m.ownerId ? poolQ : undefined;
          const itemKey = `m:${m.id}:${idx}`;
          const stemLatex = m.stemLatex.trim() || safePq?.stemLatex?.trim() || safePoolQ?.stemLatex?.trim() || '';
          const rawParts: QuestionPart[] = safePq?.parts?.length
            ? safePq.parts
            : (safePoolQ?.parts ?? []);
          const structuredOptions: StructuredOption[] = safePq?.structuredOptions?.length
            ? safePq.structuredOptions
            : (safePoolQ?.structuredOptions ?? []);
          const optionsJson = safePq?.optionsJson?.length
            ? safePq.optionsJson
            : (safePoolQ?.optionsJson ?? []);
          const optionLayout: OptionLayout =
            safePq?.optionLayout && safePq.optionLayout !== 'auto'
              ? safePq.optionLayout
              : (safePoolQ?.optionLayout ?? safePq?.optionLayout ?? 'auto');

          if (includeAnswers && m.studentWrongLatex.trim()) {
            studentWrongByKey.set(itemKey, m.studentWrongLatex.trim());
          }
          exportItems.push({
            id: itemKey,
            no: String(idx + 1),
            kind: safePq?.kind ?? safePoolQ?.kind ?? 'written',
            maxScore: safePq?.maxScore ?? safePoolQ?.defaultMaxScore ?? 5,
            stemLatex,
            optionsJson,
            structuredOptions,
            optionLayout,
            parts: sanitizePartsForWorksheet(rawParts, includeAnswers),
            answerLatex: includeAnswers
              ? (safePq?.answerLatex?.trim() || safePoolQ?.answerLatex?.trim() || '')
              : '',
            analysisLatex: includeAnswers
              ? (m.analysisLatex.trim() || safePq?.analysisLatex?.trim() || safePoolQ?.analysisLatex?.trim() || '')
              : '',
            answerSource: includeAnswers ? (safePq?.answerSource ?? safePoolQ?.answerSource ?? 'none') : 'none',
            figureKind: safePq?.figureKind ?? safePoolQ?.figureKind ?? 'none',
            diagramSpec: safePq?.diagramSpec ?? safePoolQ?.diagramSpec ?? null,
            figureSvg: m.figureSvg ?? safePq?.figureSvg ?? safePoolQ?.figureSvg ?? null,
            figureTikz: safePq?.figureTikz ?? safePoolQ?.figureTikz ?? null,
            figureCaption: safePq?.figureCaption ?? safePoolQ?.figureCaption ?? null,
            figureImageKey: m.figureImageKey ?? safePq?.figureImageKey ?? safePoolQ?.figureImageKey ?? null,
            figureMode: m.figureMode ?? safePq?.figureMode ?? safePoolQ?.figureMode ?? 'auto',
            knowledgePoints: safePq?.knowledgePoints ?? safePoolQ?.knowledgePoints ?? [],
            rubric: includeAnswers ? (safePq?.rubric ?? safePoolQ?.rubric ?? []) : [],
          });
        });
      } else if (questionResultIds && questionResultIds.length > 0) {
        const uniqueQrIds = [...new Set(questionResultIds)];
        const rawQrs = await listIn(db, 'questionResults', 'id', uniqueQrIds);
        const hydratedQrs = await withHistoricalIds(db, rawQrs);
        const qrById = new Map(hydratedQrs.map((r) => [r.id, r]));

        const subIds = [...new Set(hydratedQrs.map((r) => r.submissionId))];
        const subs = subIds.length > 0 ? await listIn(db, 'submissions', 'id', subIds) : [];
        const subById = new Map(subs.map((s) => [s.id, s]));

        const batchIds = [...new Set(subs.map((s) => s.batchId))];
        const batches = batchIds.length > 0 ? await listIn(db, 'batches', 'id', batchIds) : [];
        const batchById = new Map(batches.map((b) => [b.id, b]));

        const paperIds = [...new Set(batches.map((b) => b.paperId).filter((v): v is string => Boolean(v)))];
        const papers = paperIds.length > 0 ? await listIn(db, 'papers', 'id', paperIds) : [];
        const paperById = new Map(papers.map((p) => [p.id, p]));

        // 先严格校验全部请求 ID 的归属权限（防 IDOR）
        const orderedAuthorized = questionResultIds.map((qrid) => {
          const r = exists(qrById.get(qrid));
          const sub = exists(subById.get(r.submissionId));
          const batch = exists(batchById.get(sub.batchId));
          own(a, batch.ownerId);
          return { r, sub, batch };
        });

        const pqIds = new Set<string>();
        const poolQIds = new Set<string>();
        const ownerIds = new Set<string>();
        for (const { r, batch } of orderedAuthorized) {
          ownerIds.add(batch.ownerId);
          const slotId = r.paperQuestionId ?? r.paperItemId;
          if (slotId) pqIds.add(slotId);
          if (r.questionId) poolQIds.add(r.questionId);
        }

        const pqs =
          pqIds.size > 0
            ? await listIn(db, 'paperQuestions', 'id', [...pqIds], {}, { lite: true })
            : [];
        const pqById = new Map(pqs.map((pq) => [pq.id, pq]));
        for (const pq of pqs) {
          if (pq.questionId) poolQIds.add(pq.questionId);
        }

        // 按请求的 questionResultIds 与关联 poolQIds 精确过滤查询，禁止按 ownerId 全表扫描
        const [rawMistakesByQr, rawMistakesByQ] = await Promise.all([
          uniqueQrIds.length > 0
            ? listIn(db, 'mistakes', 'questionResultId', uniqueQrIds, {}, { lite: true })
            : Promise.resolve([]),
          poolQIds.size > 0
            ? listIn(db, 'mistakes', 'questionId', [...poolQIds], {}, { lite: true })
            : Promise.resolve([]),
        ]);
        const seenMistakeIds = new Set<string>();
        const rawMistakes: Mistake[] = [];
        for (const m of [...rawMistakesByQr, ...rawMistakesByQ]) {
          if (!ownerIds.has(m.ownerId) || seenMistakeIds.has(m.id)) continue;
          seenMistakeIds.add(m.id);
          rawMistakes.push(m);
        }

        const mistakeByOwnerAndQr = new Map<string, Mistake>();
        const mistakeByOwnerAndQid = new Map<string, Mistake>();
        for (const m of rawMistakes) {
          if (m.questionId) poolQIds.add(m.questionId);
          if (m.questionResultId) {
            const k = `${m.ownerId}::${m.questionResultId}`;
            if (!mistakeByOwnerAndQr.has(k)) mistakeByOwnerAndQr.set(k, m);
          }
          for (const rid of m.historyResultIds ?? []) {
            const k = `${m.ownerId}::${rid}`;
            if (!mistakeByOwnerAndQr.has(k)) mistakeByOwnerAndQr.set(k, m);
          }
          if (m.questionId) {
            const k = `${m.ownerId}::${m.questionId}`;
            if (!mistakeByOwnerAndQid.has(k)) mistakeByOwnerAndQid.set(k, m);
          }
        }
        const poolQs =
          poolQIds.size > 0
            ? await listIn(db, 'questions', 'id', [...poolQIds], {}, { lite: true })
            : [];
        const poolQById = new Map(poolQs.map((q) => [q.id, q]));

        orderedAuthorized.forEach(({ r, batch }, idx) => {
          const slotId = r.paperQuestionId ?? r.paperItemId;
          const rawSlot = slotId ? pqById.get(slotId) : undefined;
          const slot = rawSlot && rawSlot.ownerId === batch.ownerId ? rawSlot : undefined;
          const stored = mistakeByOwnerAndQr.get(`${batch.ownerId}::${r.id}`);
          const resolvedQid = r.questionId ?? stored?.questionId ?? slot?.questionId ?? null;
          const pq = matchingSlot(resolvedQid, slot) ?? null;
          const rawPoolQ = resolvedQid ? poolQById.get(resolvedQid) : undefined;
          const poolQ = rawPoolQ && rawPoolQ.ownerId === batch.ownerId ? rawPoolQ : null;
          const linkedMistake = stored
            ? historicalMistake(stored, r, slot, poolQ ?? undefined)
            : (resolvedQid ? (mistakeByOwnerAndQid.get(`${batch.ownerId}::${resolvedQid}`) ?? null) : null);

          const boundPaper = batch.paperId ? paperById.get(batch.paperId) : null;
          const hasFormalPaper = Boolean(batch.paperId && !isAutoDraftPaper(boundPaper));
          const dqMap = new Map<string, DraftStandardQuestion>(
            (batch.draftStandard?.questions ?? []).map((q) => [normalizeQuestionNo(q.no), q]),
          );
          const dq =
            !hasFormalPaper && ((!resolvedQid && !slotId) || Boolean(pq))
              ? (dqMap.get(normalizeQuestionNo(r.questionNo)) ?? null)
              : null;

          const itemKey = `qr:${r.id}:${idx}`;
          const stemLatex =
            pq?.stemLatex?.trim() ||
            poolQ?.stemLatex?.trim() ||
            linkedMistake?.stemLatex?.trim() ||
            r.wrongExcerptLatex?.trim() ||
            dq?.stemLatex?.trim() ||
            '';
          const rawParts = pq?.parts?.length ? pq.parts : (poolQ?.parts ?? []);
          const structuredOptions = pq?.structuredOptions?.length
            ? pq.structuredOptions
            : (poolQ?.structuredOptions ?? []);
          const optionsJson = pq?.optionsJson?.length ? pq.optionsJson : (poolQ?.optionsJson ?? []);
          const optionLayout: OptionLayout =
            pq?.optionLayout && pq.optionLayout !== 'auto'
              ? pq.optionLayout
              : (poolQ?.optionLayout ?? pq?.optionLayout ?? 'auto');
          // 严格取自当前学生本次答卷的 studentAnswerLatex，严禁回退到教师聚合错题行导致跨生错解串味
          const studentWrong = r.studentAnswerLatex?.trim() || '';

          if (includeAnswers && studentWrong) {
            studentWrongByKey.set(itemKey, studentWrong);
          }

          exportItems.push({
            id: itemKey,
            no: String(idx + 1),
            kind: pq?.kind ?? poolQ?.kind ?? 'written',
            maxScore: r.maxScore,
            stemLatex,
            optionsJson,
            structuredOptions,
            optionLayout,
            parts: sanitizePartsForWorksheet(rawParts, includeAnswers),
            answerLatex: includeAnswers
              ? (pq?.answerLatex?.trim() || poolQ?.answerLatex?.trim() || dq?.answerLatex?.trim() || '')
              : '',
            analysisLatex: includeAnswers
              ? (pq?.analysisLatex?.trim() ||
                  poolQ?.analysisLatex?.trim() ||
                  linkedMistake?.analysisLatex?.trim() ||
                  dq?.analysisLatex?.trim() ||
                  '')
              : '',
            answerSource: includeAnswers ? (pq?.answerSource ?? poolQ?.answerSource ?? 'none') : 'none',
            figureKind: pq?.figureKind ?? poolQ?.figureKind ?? 'none',
            diagramSpec: pq?.diagramSpec ?? poolQ?.diagramSpec ?? null,
            figureSvg: pq?.figureSvg ?? poolQ?.figureSvg ?? linkedMistake?.figureSvg ?? null,
            figureTikz: pq?.figureTikz ?? poolQ?.figureTikz ?? null,
            figureCaption: pq?.figureCaption ?? poolQ?.figureCaption ?? null,
            figureImageKey:
              pq?.figureImageKey ?? poolQ?.figureImageKey ?? linkedMistake?.figureImageKey ?? null,
            figureMode: pq?.figureMode ?? poolQ?.figureMode ?? linkedMistake?.figureMode ?? 'auto',
            knowledgePoints: pq?.knowledgePoints ?? poolQ?.knowledgePoints ?? [],
            rubric: includeAnswers ? (pq?.rubric ?? poolQ?.rubric ?? dq?.rubric ?? []) : [],
          });
        });
      } else if (questionIds && questionIds.length > 0) {
        const uniqueQids = [...new Set(questionIds)];
        const fetched = await listIn(db, 'questions', 'id', uniqueQids, {}, { lite: true });
        const byId = new Map(fetched.map((q) => [q.id, q]));

        questionIds.forEach((qid, idx) => {
          const q: PoolQuestion = exists(byId.get(qid));
          own(a, q.ownerId);
          exportItems.push({
            id: `q:${q.id}:${idx}`,
            no: String(idx + 1),
            kind: q.kind,
            maxScore: q.defaultMaxScore,
            stemLatex: q.stemLatex,
            optionsJson: q.optionsJson,
            structuredOptions: q.structuredOptions,
            optionLayout: q.optionLayout,
            parts: sanitizePartsForWorksheet(q.parts, includeAnswers),
            answerLatex: includeAnswers ? q.answerLatex : '',
            analysisLatex: includeAnswers ? q.analysisLatex : '',
            answerSource: includeAnswers ? q.answerSource : 'none',
            figureKind: q.figureKind,
            diagramSpec: q.diagramSpec,
            figureSvg: q.figureSvg,
            figureTikz: q.figureTikz,
            figureCaption: q.figureCaption,
            figureImageKey: q.figureImageKey,
            figureMode: q.figureMode,
            knowledgePoints: q.knowledgePoints,
            rubric: includeAnswers ? q.rubric : [],
          });
        });
      } else {
        bad('请提供需要导出的题目');
      }

      const subtitle = `共 ${exportItems.length} 题 · 姓名：____________ · 日期：____________`;

      if (format === 'tex_zip' || format === 'md_zip') {
        const isTex = format === 'tex_zip';
        const { zipBuffer } = await buildExportBundle({
          storage,
          title,
          subtitle,
          questions: exportItems,
          format,
          entryFilename: isTex ? 'worksheet.tex' : 'worksheet.md',
          showAnswers: includeAnswers,
          includeAnswerSpace: true,
          studentWrongByKey,
        });
        const suffix = isTex ? 'latex' : 'markdown';
        reply.header(
          'Content-Disposition',
          contentDispositionAttachment(`${title}-${suffix}.zip`, `worksheet-${suffix}.zip`),
        );
        return reply.type('application/zip').send(zipBuffer);
      }

      const text =
        format === 'tex'
          ? paperTex(title, exportItems, {
              showAnswers: includeAnswers,
              includeAnswerSpace: true,
              subtitle,
              studentWrongByKey,
            })
          : paperMarkdown(title, exportItems, {
              showAnswers: includeAnswers,
              includeAnswerSpace: true,
              subtitle,
              studentWrongByKey,
            });
      reply.header(
        'Content-Disposition',
        contentDispositionAttachment(`${title}.${format}`, `worksheet.${format}`),
      );
      return reply.type('text/plain; charset=utf-8').send(text);
    },
  );
}
