import { normalizeQuestionNo } from './questionNo.js';
import type { OptionLayout, QuestionPart, StructuredOption } from './index.js';

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const textEncoder = new TextEncoder();

/**
 * Pure TypeScript FIPS 180-4 SHA-256 (works identically in Browser/Vite and Node.js).
 */
export function sha256Hex(input: string): string {
  const bytes = textEncoder.encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = (((bytes.length + 9 + 63) >> 6) << 6);
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;

  const view = new DataView(buf.buffer);
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hi, false);
  view.setUint32(paddedLen - 4, lo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15];
      const w2 = w[i - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, '0')).join('');
}

const TRAILING_PAREN_RE = /[（(]([^（）()]{2,80})[）)]\s*[。.]?\s*$/u;
const STAGE_DIRECTION_FORBIDDEN_CHARS_RE = /[0-9=$\\<>+\-×÷°%℃Ωπ≈≤≥≠]/u;
const STAGE_DIRECTION_FORBIDDEN_WORDS_RE =
  /(?:其中|已知|若|且|当|取|满足|边长|阻值|电阻|温度|长度|面积|体积|质量|速度|半径|直径|角度|共线|平行|垂直|相切|相等|均为|分别为|溶解度|曲线|正方形|三角形|逆时针|顺时针|保留|单位)/u;
const PURE_STAGE_DIRECTION_PATTERNS: readonly RegExp[] = [
  /^(?:图中|如图|下图|上图)\s*(?:给出了?|所示|展示了?|画出了?|包含|为|是)\s*(?:(?:[A-H](?:\s*[,，、/与和]\s*[A-H]){1,7}\s*)?(?:(?:四|三|两|各)?(?:幅|个|张|组))?\s*(?:选项)?(?:圆形|几何|函数|电路|统计|平面|立体)?\s*(?:图形|图像|图案|示意图|电路图|三视图|选项图|图片|图|选项)|(?:各)?选项(?:图形|图像|图)?)\s*[。.]?$/u,
  /^(?:选项见图|选项如图(?:所示)?|(?:各|四个|四幅|三个|三幅)?选项(?:图形|图像)?(?:均)?(?:在图中(?:给出)?|如图(?:所示)?|见图|为图(?:形|像)?))\s*[。.]?$/u,
];

function isPureStageDirectionClause(inner: string): boolean {
  const trimmed = inner.trim();
  if (!trimmed) return false;
  if (STAGE_DIRECTION_FORBIDDEN_CHARS_RE.test(trimmed)) return false;
  if (STAGE_DIRECTION_FORBIDDEN_WORDS_RE.test(trimmed)) return false;
  return PURE_STAGE_DIRECTION_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * 剥离题干末尾模型擅自添加的纯看图旁白（如“（图中给出 A、B、C、D 四个图形）”），
 * 严格保留一切含数值、符号、几何或物理条件的正常括号内容。
 */
export function stripStemStageDirection(stemLatex: string): string {
  let out = stemLatex.trim();
  while (true) {
    const match = out.match(TRAILING_PAREN_RE);
    if (!match || !isPureStageDirectionClause(match[1])) break;
    const next = out.slice(0, match.index).trim();
    if (!next || next === out) break;
    out = next;
  }
  return out;
}

function isSequentialUppercaseBareGroup(rawList: readonly string[]): boolean {
  if (rawList.length < 2) return false;
  return rawList.every((raw, idx) => {
    const expected = String.fromCharCode(65 + (idx % 26));
    const trimmed = raw.trim();
    return /^[A-Z]$/u.test(trimmed) && trimmed === expected;
  });
}

function parseSingleRawOption(raw: string, index: number): StructuredOption {
  const trimmed = raw.trim();
  const fallbackKey = String.fromCharCode(65 + (index % 26));

  // Parenthesized uppercase option prefix aligned with expected index: "(A) ...", "（B）..."
  // Exclude parenthesized math expressions like "(A)+1", "(A)^2"
  const parenMatch = trimmed.match(/^\s*[（(]\s*([A-Z])\s*[）)]\s*(.*)$/su);
  if (parenMatch) {
    const letter = parenMatch[1];
    const rest = (parenMatch[2] ?? '').trim();
    if (letter === fallbackKey && !/^[+\-=*/×÷^_]/u.test(rest)) {
      return {
        key: letter,
        contentLatex: rest,
        figureSvg: null,
        figureImageKey: null,
      };
    }
  }

  // Punctuated uppercase option prefix aligned with expected index: "A. ...", "B、...", "C) ...", "D: ..."
  const punctMatch = trimmed.match(/^\s*([A-Z])(\s*)([.．、:：)）])(\s*)(.*)$/su);
  if (punctMatch) {
    const letter = punctMatch[1];
    const sep = punctMatch[3];
    const afterSepSpace = punctMatch[4];
    const rest = (punctMatch[5] ?? '').trim();
    if (letter === fallbackKey) {
      let reject = false;
      // Reject point pairs / letter lists like "A、B" or "A、B、C"
      if (sep === '、' && /^[A-Z](?:\s*[,，、]\s*[A-Z])*$/u.test(rest)) {
        reject = true;
      }
      // Reject ratios like "A:B=1:2" or "A:B" without space after colon
      if (
        (sep === ':' || sep === '：') &&
        !afterSepSpace &&
        (/^[A-Za-z0-9\\($].*[:：=]/u.test(rest) || /^[A-Z]$/u.test(rest))
      ) {
        reject = true;
      }
      // Reject expressions like "A)+1"
      if ((sep === ')' || sep === '）') && /^[+\-=*/×÷^_]/u.test(rest)) {
        reject = true;
      }
      if (!reject) {
        return {
          key: letter,
          contentLatex: rest,
          figureSvg: null,
          figureImageKey: null,
        };
      }
    }
  }

  // Space-separated uppercase option prefix aligned with expected index, excluding math expressions like "A + B = 3"
  const spaceMatch = trimmed.match(/^\s*([A-Z])\s+(.+)$/su);
  if (spaceMatch) {
    const letter = spaceMatch[1];
    const rest = spaceMatch[2].trim();
    if (letter === fallbackKey && !/^[+\-=*/×÷<>≤≥≠^_]/u.test(rest)) {
      return {
        key: letter,
        contentLatex: rest,
        figureSvg: null,
        figureImageKey: null,
      };
    }
  }

  return {
    key: fallbackKey,
    contentLatex: trimmed,
    figureSvg: null,
    figureImageKey: null,
  };
}

function parseRawOptionsList(
  rawList: readonly string[],
  opts: { allowBareShell: boolean },
): StructuredOption[] {
  if (opts.allowBareShell && isSequentialUppercaseBareGroup(rawList)) {
    return rawList.map((raw) => ({
      key: raw.trim(),
      contentLatex: '',
      figureSvg: null,
      figureImageKey: null,
    }));
  }
  return rawList.map((raw, idx) => parseSingleRawOption(raw, idx));
}

const SHELL_OPTION_CONTENT_RE =
  /^(?:|见图|见上图|见下图|如图|如图所示|图中(?:选项)?[A-F]?|选项\s*[A-F]?|图\s*[A-F]?|[（(]?\s*见图\s*[)）]?)$/iu;

function hasValidInlineSvg(raw: string | null | undefined): boolean {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.length > 100_000) return false;
  if (!/^<svg(?:\s[^>]*)?>[\s\S]*<\/svg>$/i.test(trimmed)) return false;
  if (/<script\b|javascript\s*:|on[a-z]+\s*=/i.test(trimmed)) return false;
  return true;
}

export interface NormalizeChoiceOptionCandidate {
  key: string;
  contentLatex?: string;
  figureSvg?: string | null;
  figureImageKey?: string | null;
  figureBbox?: readonly [number, number, number, number] | null;
  figure_bbox?: readonly [number, number, number, number] | null;
  diagramSpec?: Record<string, unknown> | null;
}

export interface NormalizeChoiceOptionsInput {
  kind: string;
  stemLatex: string;
  optionsJson?: readonly string[];
  structuredOptions?: readonly NormalizeChoiceOptionCandidate[];
  optionLayout?: OptionLayout;
  hasFigure?: boolean;
}

export interface NormalizedChoiceOptions {
  stemLatex: string;
  optionsJson: string[];
  structuredOptions: StructuredOption[];
  optionLayout: OptionLayout;
}

/**
 * 规整选择题选项：
 * - 仅在选择题且含配图时剥离题干末尾的纯看图旁白；
 * - 图形选择题的纯空壳字母（如 ['A','B','C','D']）规整为 optionLayout='in_stem_figure' 且 optionsJson=[]；
 * - 若选项自身携带 figureSvg / figureImageKey / figureBbox / diagramSpec，绝不塌缩为 in_stem_figure；
 * - 普通文字/公式选项双向同步 structuredOptions 与 optionsJson；
 * - 非选择题统一清空两类选项字段，防止字段分叉。
 */
export function normalizeChoiceOptions(input: NormalizeChoiceOptionsInput): NormalizedChoiceOptions {
  const rawStructuredInput = input.structuredOptions ?? [];
  const hasOptionFigure = rawStructuredInput.some(
    (opt) =>
      hasValidInlineSvg(opt.figureSvg) ||
      Boolean(opt.figureImageKey?.trim()) ||
      Boolean(opt.figureBbox) ||
      Boolean(opt.figure_bbox) ||
      Boolean(opt.diagramSpec),
  );
  const shouldStripStage = input.kind === 'choice' && (Boolean(input.hasFigure) || hasOptionFigure);
  const stemLatex = shouldStripStage
    ? stripStemStageDirection(input.stemLatex) || input.stemLatex.trim()
    : input.stemLatex.trim();

  if (input.kind !== 'choice') {
    return {
      stemLatex,
      optionsJson: [],
      structuredOptions: [],
      optionLayout: 'auto',
    };
  }

  const rawOptionsJson = (input.optionsJson ?? []).map((s) => s.trim()).filter((s) => s.length > 0);
  const rawStructured = rawStructuredInput.map((opt, idx) => ({
    key: (opt.key.trim() || String.fromCharCode(65 + (idx % 26))).toUpperCase(),
    contentLatex: (opt.contentLatex ?? '').trim(),
    figureSvg: hasValidInlineSvg(opt.figureSvg) ? opt.figureSvg!.trim() : null,
    figureImageKey: opt.figureImageKey?.trim() ? opt.figureImageKey : null,
  }));

  const allowBareShell =
    Boolean(input.hasFigure) || hasOptionFigure || input.optionLayout === 'in_stem_figure';
  const parsedFromJson = parseRawOptionsList(rawOptionsJson, { allowBareShell });
  const baseStructured: StructuredOption[] =
    rawStructured.length > 0 ? rawStructured : parsedFromJson;

  const hasRealContent =
    hasOptionFigure ||
    baseStructured.some(
      (o) =>
        (o.contentLatex.trim().length > 0 &&
          !(
            (Boolean(input.hasFigure) || input.optionLayout === 'in_stem_figure') &&
            SHELL_OPTION_CONTENT_RE.test(o.contentLatex.trim())
          )) ||
        hasValidInlineSvg(o.figureSvg) ||
        Boolean(o.figureImageKey?.trim()),
    );
  const isShellOnly = baseStructured.length > 0 && !hasRealContent;

  const isInStemFigure =
    !hasOptionFigure &&
    ((input.optionLayout === 'in_stem_figure' && !hasRealContent) ||
      (isShellOnly && Boolean(input.hasFigure)));

  if (isInStemFigure) {
    const shellStructured = baseStructured.map((o) => ({
      key: o.key.toUpperCase(),
      contentLatex: '',
      figureSvg: null,
      figureImageKey: null,
    }));
    return {
      stemLatex,
      optionsJson: [],
      structuredOptions: shellStructured,
      optionLayout: 'in_stem_figure',
    };
  }

  const syncedOptionsJson = baseStructured.map((o) =>
    o.contentLatex ? `${o.key}. ${o.contentLatex}` : `${o.key}.`,
  );

  const defaultOptionFigureLayout: OptionLayout =
    baseStructured.length > 0 &&
    baseStructured.length <= 4 &&
    baseStructured.every((o) => o.contentLatex.length <= 12)
      ? 'inline-4'
      : 'grid-2';

  const resolvedLayout: OptionLayout =
    input.optionLayout && input.optionLayout !== 'in_stem_figure'
      ? input.optionLayout
      : hasOptionFigure
        ? defaultOptionFigureLayout
        : input.optionLayout === 'in_stem_figure'
          ? 'list'
          : 'auto';

  return {
    stemLatex,
    optionsJson: syncedOptionsJson,
    structuredOptions: baseStructured,
    optionLayout: resolvedLayout,
  };
}

const SUPERSCRIPT_MAP: Record<string, string> = {
  '⁰': '0',
  '¹': '1',
  '²': '2',
  '³': '3',
  '⁴': '4',
  '⁵': '5',
  '⁶': '6',
  '⁷': '7',
  '⁸': '8',
  '⁹': '9',
  '⁺': '+',
  '⁻': '-',
  '⁼': '=',
  '⁽': '(',
  '⁾': ')',
  'ⁿ': 'n',
  'ⁱ': 'i',
};

const SUBSCRIPT_MAP: Record<string, string> = {
  '₀': '0',
  '₁': '1',
  '₂': '2',
  '₃': '3',
  '₄': '4',
  '₅': '5',
  '₆': '6',
  '₇': '7',
  '₈': '8',
  '₉': '9',
  '₊': '+',
  '₋': '-',
  '₌': '=',
  '₍': '(',
  '₎': ')',
  'ₐ': 'a',
  'ₑ': 'e',
  'ₒ': 'o',
  'ₓ': 'x',
  'ₕ': 'h',
  'ₖ': 'k',
  'ₗ': 'l',
  'ₘ': 'm',
  'ₙ': 'n',
  'ₚ': 'p',
  'ₛ': 's',
  'ₜ': 't',
};

function expandUnicodeScripts(raw: string): string {
  return raw
    .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿⁱ]+/gu, (run) => {
      let mapped = '';
      for (const ch of run) mapped += SUPERSCRIPT_MAP[ch] ?? ch;
      return `^{${mapped}}`;
    })
    .replace(/[₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₒₓₕₖₗₘₙₚₛₜ]+/gu, (run) => {
      let mapped = '';
      for (const ch of run) mapped += SUBSCRIPT_MAP[ch] ?? ch;
      return `_{${mapped}}`;
    });
}

/**
 * 面向精确指纹的规范化：
 * - 先显式展开 Unicode 上下标（防止 NFKC 将 x²/x₂/x2/x⁻²/x-2 拍平碰撞）；
 * - NFKC 归一化、压缩空白、等价 LaTeX 命令统一；
 * - 严格保留所有数字、小数点、正负号、不等号与否定词，防止变式题误合并。
 */
function normalizeTextForFingerprint(raw: string): string {
  const cleaned = expandUnicodeScripts(stripStemStageDirection(raw))
    .normalize('NFKC')
    // 统一数学等价符号（保留语义区别：≤ vs <、≥ vs >、≠ vs =、+ vs -）
    .replace(/[−﹣－]/gu, '-')
    .replace(/[＋]/gu, '+')
    .replace(/×/gu, '\\times ')
    .replace(/÷/gu, '\\div ')
    .replace(/≤|\\leqslant\b|\\leq\b/gu, '\\le ')
    .replace(/≥|\\geqslant\b|\\geq\b/gu, '\\ge ')
    .replace(/≠|\\ne\b/gu, '\\neq ')
    // 剥离纯排版分隔符，不影响数值与符号
    .replace(/\\\(|\\\)|\\\[|\\\]|\$/gu, ' ')
    .replace(/\\(?:left|right|big|Big|bigg|Bigg)\b/gu, ' ')
    .replace(/\\(?:quad|qquad|enspace|thinspace|,|;|:|!)/gu, ' ')
    // 统一中文句号与空白
    .replace(/。/gu, '.')
    .replace(/\s+/gu, ' ')
    .trim();

  return (
    cleaned
      // 去除运算符、括号与标点两侧的冗余空白（保留 \command 后的字母间隔）
      .replace(/\s*([+\-=<>()[\]{},.;:?!^_])\s*/gu, '$1')
      // 去除汉字两侧的冗余空格
      .replace(/([\u4e00-\u9fff])\s+/gu, '$1')
      .replace(/\s+([\u4e00-\u9fff])/gu, '$1')
      .replace(/\s+/gu, ' ')
      .trim()
  );
}

function fingerprintOptionList(options: readonly StructuredOption[]): string[] {
  return options.map((opt) => {
    const key = opt.key.trim().toUpperCase();
    const content = normalizeTextForFingerprint(opt.contentLatex ?? '');
    const svgSig = opt.figureSvg?.trim() ? `#svg:${sha256Hex(opt.figureSvg.trim())}` : '';
    const imgSig = opt.figureImageKey?.trim() ? '#img' : '';
    return `${key}:${content}${svgSig}${imgSig}`;
  });
}

export type FingerprintPartInput = Pick<QuestionPart, 'partNo' | 'stemLatex'> &
  Partial<Pick<QuestionPart, 'kind' | 'structuredOptions' | 'figureSvg' | 'figureImageKey'>>;

export interface ComputeQuestionFingerprintInput {
  kind: string;
  stemLatex: string;
  structuredOptions?: readonly StructuredOption[];
  optionsJson?: readonly string[];
  parts?: readonly FingerprintPartInput[];
}

/**
 * 计算题目的确定性精确内容指纹（纯 TS SHA-256，前后端完全一致）。
 */
export function computeQuestionFingerprint(input: ComputeQuestionFingerprintInput): string {
  const kind = input.kind.trim().toLowerCase() || 'written';
  const normStem = normalizeTextForFingerprint(input.stemLatex);

  const structured =
    input.structuredOptions && input.structuredOptions.length > 0
      ? input.structuredOptions
      : parseRawOptionsList(
          (input.optionsJson ?? []).map((raw) => raw.trim()).filter(Boolean),
          { allowBareShell: false },
        );

  const normOptions = fingerprintOptionList(structured);

  const normParts = (input.parts ?? []).map((p) => {
    const partNo = normalizeQuestionNo(p.partNo);
    const partKind = (p.kind ?? 'written').trim().toLowerCase() || 'written';
    const stem = normalizeTextForFingerprint(p.stemLatex);
    const partOpts = fingerprintOptionList(p.structuredOptions ?? []);
    const svgSig = p.figureSvg?.trim() ? `#svg:${sha256Hex(p.figureSvg.trim())}` : '';
    const imgSig = p.figureImageKey?.trim() ? '#img' : '';
    return {
      no: partNo,
      kind: partKind,
      stem,
      options: partOpts,
      fig: `${svgSig}${imgSig}`,
    };
  });

  const canonical = JSON.stringify({
    v: 2,
    kind,
    stem: normStem,
    options: normOptions,
    parts: normParts,
  });

  return `sha256:${sha256Hex(canonical)}`;
}
