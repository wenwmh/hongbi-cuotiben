import { normalizeQuestionNo } from './index.js';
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

const STAGE_DIRECTION_PATTERNS: readonly RegExp[] = [
  /[（(]\s*(?:图中|如图|下图|上图)\s*(?:给出了?|所示|展示了?|画出了?|包含)\s*(?:[A-Ha-h](?:\s*[,，、/与和\s]\s*[A-Ha-h]){1,7}|四幅|四个|各选项|选项)[^）)]*[）)]\s*[。.]?\s*$/u,
  /[（(]\s*(?:选项见图|选项如图|各选项(?:均)?在图中(?:给出)?|四个选项(?:均)?(?:在图中|如图|为图))[^）)]*[）)]\s*[。.]?\s*$/u,
];

/**
 * 剥离题干末尾模型擅自添加的看图旁白（如“（图中给出 A、B、C、D 四个图形）”），保留正常题目条件。
 */
export function stripStemStageDirection(stemLatex: string): string {
  let out = stemLatex.trim();
  let changed = true;
  while (changed) {
    changed = false;
    for (const pattern of STAGE_DIRECTION_PATTERNS) {
      const next = out.replace(pattern, '').trim();
      if (next !== out) {
        out = next;
        changed = true;
      }
    }
  }
  return out;
}

function parseRawOption(raw: string, index: number): StructuredOption {
  const trimmed = raw.trim();
  const fallbackKey = String.fromCharCode(65 + (index % 26));

  // Bare option letter: "A", "B", "C", "D"
  const bareMatch = trimmed.match(/^\s*([A-Za-z])\s*$/u);
  if (bareMatch) {
    return {
      key: bareMatch[1].toUpperCase(),
      contentLatex: '',
      figureSvg: null,
      figureImageKey: null,
    };
  }

  // Punctuated option prefix: "A. ...", "A、...", "(A) ...", "（A）...", "A) ...", "A：..."
  const punctMatch = trimmed.match(
    /^\s*(?:[（(]\s*([A-Za-z])\s*[）)]|([A-Za-z])\s*[.．、:：)）])\s*(.*)$/su,
  );
  if (punctMatch) {
    const key = (punctMatch[1] ?? punctMatch[2] ?? fallbackKey).toUpperCase();
    const contentLatex = (punctMatch[3] ?? '').trim();
    return {
      key,
      contentLatex,
      figureSvg: null,
      figureImageKey: null,
    };
  }

  // Space-separated expected option letter, avoiding stripping math expressions like "A + B = 3"
  const spaceMatch = trimmed.match(/^\s*([A-Za-z])\s+(.+)$/su);
  if (spaceMatch) {
    const letter = spaceMatch[1].toUpperCase();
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

export interface NormalizeChoiceOptionsInput {
  kind: string;
  stemLatex: string;
  optionsJson?: readonly string[];
  structuredOptions?: readonly StructuredOption[];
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
 * - 图形选择题的纯空壳字母（如 ['A','B','C','D']）规整为 optionLayout='in_stem_figure' 且 optionsJson=[]；
 * - 普通文字/公式选项双向同步 structuredOptions 与 optionsJson；
 * - 同步剥离题干末尾的看图旁白。
 */
export function normalizeChoiceOptions(input: NormalizeChoiceOptionsInput): NormalizedChoiceOptions {
  const stemLatex = stripStemStageDirection(input.stemLatex) || input.stemLatex.trim();
  const rawOptionsJson = (input.optionsJson ?? []).map((s) => s.trim()).filter((s) => s.length > 0);
  const rawStructured = (input.structuredOptions ?? []).map((opt, idx) => ({
    key: opt.key.trim() || String.fromCharCode(65 + (idx % 26)),
    contentLatex: (opt.contentLatex ?? '').trim(),
    figureSvg: opt.figureSvg ?? null,
    figureImageKey: opt.figureImageKey ?? null,
  }));

  if (input.kind !== 'choice') {
    const structuredOptions = rawStructured;
    const optionsJson =
      rawOptionsJson.length > 0
        ? rawOptionsJson
        : structuredOptions.map((o) => (o.contentLatex ? `${o.key}. ${o.contentLatex}` : `${o.key}.`));
    return {
      stemLatex,
      optionsJson,
      structuredOptions,
      optionLayout: input.optionLayout ?? 'auto',
    };
  }

  const parsedFromJson = rawOptionsJson.map((raw, idx) => parseRawOption(raw, idx));
  const baseStructured: StructuredOption[] =
    rawStructured.length > 0 ? rawStructured : parsedFromJson;

  const isShellOnly =
    baseStructured.length > 0 &&
    baseStructured.every((o) => !o.contentLatex.trim() && !o.figureSvg && !o.figureImageKey);

  const isInStemFigure =
    input.optionLayout === 'in_stem_figure' || (isShellOnly && Boolean(input.hasFigure));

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

  return {
    stemLatex,
    optionsJson: syncedOptionsJson,
    structuredOptions: baseStructured,
    optionLayout: input.optionLayout ?? 'auto',
  };
}

/**
 * 面向精确指纹的规范化：
 * - NFKC 归一化、压缩空白、等价 LaTeX 命令统一；
 * - 严格保留所有数字、小数点、正负号、不等号与否定词，防止变式题误合并。
 */
function normalizeTextForFingerprint(raw: string): string {
  const cleaned = stripStemStageDirection(raw)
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

export interface ComputeQuestionFingerprintInput {
  kind: string;
  stemLatex: string;
  structuredOptions?: readonly StructuredOption[];
  optionsJson?: readonly string[];
  parts?: readonly Pick<QuestionPart, 'partNo' | 'stemLatex'>[];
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
      : (input.optionsJson ?? [])
          .map((raw) => raw.trim())
          .filter(Boolean)
          .map((raw, idx) => parseRawOption(raw, idx));

  const normOptions = structured.map((opt) => {
    const key = opt.key.trim().toUpperCase();
    const content = normalizeTextForFingerprint(opt.contentLatex ?? '');
    const figMarker = opt.figureImageKey || opt.figureSvg ? '#fig' : '';
    return `${key}:${content}${figMarker}`;
  });

  const normParts = (input.parts ?? []).map((p) => {
    const partNo = normalizeQuestionNo(p.partNo);
    const stem = normalizeTextForFingerprint(p.stemLatex);
    return `${partNo}:${stem}`;
  });

  const canonical = JSON.stringify({
    v: 1,
    kind,
    stem: normStem,
    options: normOptions,
    parts: normParts,
  });

  return `sha256:${sha256Hex(canonical)}`;
}
