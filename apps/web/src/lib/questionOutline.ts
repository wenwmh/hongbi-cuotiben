import { normalizeQuestionNo } from '@hongbi/schema';

export interface ParsedQuestionNo {
  raw: string;
  /** 父大题号（如 "18"、"20"）；独立单题为去修饰后的自身题号（如 "1"） */
  parentNo: string;
  /** 归一化父题号，用于同组匹配 */
  normalizedParentNo: string;
  /** 子问紧凑标签（如 "(1)"、"(2)"）；独立单题为 null */
  subLabel: string | null;
  /** 子问正整数序号（如 1, 2, 3）；非数字子问或独立单题为 null */
  subIndex: number | null;
}

export interface OutlineQuestionItem {
  id: string;
  no: string;
  maxScore: number;
  kind?: 'choice' | 'boolean' | 'fill' | 'written';
  optionsJson?: readonly string[];
  optionsCount?: number;
}

export interface OutlineSingleNode<Q extends OutlineQuestionItem = OutlineQuestionItem> {
  kind: 'single';
  key: string;
  question: Q;
  index: number;
  displayNo: string;
}

export interface OutlineGroupChild<Q extends OutlineQuestionItem = OutlineQuestionItem> {
  question: Q;
  index: number;
  subLabel: string;
  subIndex: number | null;
}

export interface OutlineGroupNode<Q extends OutlineQuestionItem = OutlineQuestionItem> {
  kind: 'group';
  key: string;
  parentNo: string;
  normalizedParentNo: string;
  children: OutlineGroupChild<Q>[];
  /** 当前组内各小问分值累加小计（如 6+6+6=18） */
  subtotalScore: number;
  /** 若组内各小问分值完全相等，则为该共同分值（如 6）；不同分则为 null */
  uniformScore: number | null;
  /** >= 2 道连续小问同分且单问 >= 4 分时标记为疑似重复赋入大题总分 */
  suspectedRepeatedScore: boolean;
  /** 命中疑似重复赋分时推荐的原卷共享大题总分 */
  suggestedSharedScore: number | null;
  /** 紧凑范围描述，如 "20(1)–(3)" */
  rangeLabel: string;
}

export type OutlineNode<Q extends OutlineQuestionItem = OutlineQuestionItem> =
  | OutlineSingleNode<Q>
  | OutlineGroupNode<Q>;

export interface QuestionOutlineSummary<Q extends OutlineQuestionItem = OutlineQuestionItem> {
  nodes: OutlineNode<Q>[];
  /** 当前各条目账面累加总分 */
  totalScore: number;
  /** 将疑似重复赋分父组按共享总分折算后的校准总分 */
  calibratedTotalScore: number;
  /** 大题数（独立单题 + 复合大题父组） */
  parentGroupCount: number;
  /** 总小问/条目数 */
  questionCount: number;
  /** 复合大题父组数 */
  compositeGroupCount: number;
  /** 命中疑似重复赋分的父组数 */
  suspectedGroupCount: number;
}

export interface MergeAnalysisResult<Q extends OutlineQuestionItem & { stemLatex: string }> {
  picked: Q[];
  areContiguous: boolean;
  inferredTargetNo: string;
  sumScore: number;
  uniformScore: number | null;
  suspectedRepeatedScore: boolean;
  recommendedMaxScore: number;
  dedupPreviewStem: string;
  rawConcatStem: string;
  hasSharedStemDedup: boolean;
}

const ROMAN_SUB_INDEX: Record<string, number> = {
  i: 1,
  ii: 2,
  iii: 3,
  iv: 4,
  v: 5,
  vi: 6,
  vii: 7,
  viii: 8,
  ix: 9,
  x: 10,
  xi: 11,
  xii: 12,
};

const CN_DIGIT: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

function parseChineseNumber(raw: string): number | null {
  if (!raw || !/^[零〇一二三四五六七八九十百]+$/u.test(raw)) return null;
  if (!raw.includes('十') && !raw.includes('百')) {
    let val = 0;
    for (const ch of raw) {
      if (!(ch in CN_DIGIT)) return null;
      val = val * 10 + CN_DIGIT[ch];
    }
    return val;
  }
  let total = 0;
  let current = 0;
  let hasCurrent = false;
  for (const ch of raw) {
    if (ch in CN_DIGIT) {
      current = CN_DIGIT[ch];
      hasCurrent = true;
    } else if (ch === '百') {
      total += (hasCurrent ? current : 1) * 100;
      current = 0;
      hasCurrent = false;
    } else if (ch === '十') {
      total += (hasCurrent ? current : 1) * 10;
      current = 0;
      hasCurrent = false;
    } else {
      return null;
    }
  }
  if (hasCurrent) total += current;
  return total;
}

function roundScore(value: number): number {
  return Math.round(value * 100) / 100;
}

function isChoiceOrBooleanQuestion(q: OutlineQuestionItem): boolean {
  if (q.kind === 'choice' || q.kind === 'boolean') return true;
  const optCount = q.optionsCount ?? q.optionsJson?.length ?? 0;
  return optCount > 0;
}

function normalizeWidthPreservingCircled(raw: string): string {
  let out = '';
  for (const ch of raw) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0xff10 && cp <= 0xff19) {
      out += String.fromCodePoint(cp - 0xff10 + 0x30);
    } else if (cp >= 0xff21 && cp <= 0xff3a) {
      out += String.fromCodePoint(cp - 0xff21 + 0x41);
    } else if (cp >= 0xff41 && cp <= 0xff5a) {
      out += String.fromCodePoint(cp - 0xff41 + 0x61);
    } else if (cp >= 0x2474 && cp <= 0x2487) {
      out += `(${cp - 0x2474 + 1})`;
    } else if (cp >= 0x2488 && cp <= 0x249b) {
      out += `.${cp - 0x2488 + 1}`;
    } else if (ch === '\u3000') {
      out += ' ';
    } else {
      out += ch;
    }
  }
  return out;
}

function parseSubTokenIndex(token: string): { subIndex: number | null; normalizedNumeric: boolean } {
  if (/^\d+$/.test(token)) {
    const n = Number(token);
    return { subIndex: n >= 1 ? n : null, normalizedNumeric: n >= 1 };
  }
  const cp = token.codePointAt(0) ?? 0;
  if ([...token].length === 1 && cp >= 0x2460 && cp <= 0x2473) {
    return { subIndex: cp - 0x2460 + 1, normalizedNumeric: true };
  }
  if ([...token].length === 1 && cp >= 0x2160 && cp <= 0x216b) {
    return { subIndex: cp - 0x2160 + 1, normalizedNumeric: false };
  }
  if ([...token].length === 1 && cp >= 0x2170 && cp <= 0x217b) {
    return { subIndex: cp - 0x2170 + 1, normalizedNumeric: false };
  }
  const lower = token.toLowerCase();
  if (lower in ROMAN_SUB_INDEX && (token.length > 1 || /^[IVX]+$/.test(token) || lower === 'i')) {
    return { subIndex: ROMAN_SUB_INDEX[lower], normalizedNumeric: false };
  }
  const cn = parseChineseNumber(token);
  if (cn !== null && cn >= 1) {
    return { subIndex: cn, normalizedNumeric: false };
  }
  return { subIndex: null, normalizedNumeric: false };
}

/**
 * 解析常见 K12 层级题号（支持 18(1)、18（1）、18-1、18.1、18①、第 20(2) 题 等）：
 * - 小问返回 `{ parentNo: '18', subLabel: '(1)', subIndex: 1 }`
 * - 独立单题（含中文大题分节前缀 `一、1`..`一、8`）返回 `{ subLabel: null, subIndex: null }`
 */
export function parseHierarchicalQuestionNo(rawNo: string): ParsedQuestionNo {
  const trimmed = rawNo.trim();
  const stripped = normalizeWidthPreservingCircled(trimmed)
    .replace(/^第\s*/u, '')
    .replace(/\s*题$/u, '')
    .trim();
  const baseFallback = stripped || trimmed;

  const sectionQuestionMatch = stripped.match(
    /^([零〇一二三四五六七八九十百]+\s*、\s*\d+)\s*(.*)$/u,
  );
  let parentNo: string;
  let rest: string;
  if (sectionQuestionMatch) {
    const sectionQuestionNo = sectionQuestionMatch[1].replace(/\s+/gu, '');
    const afterSectionQ = sectionQuestionMatch[2].trim();
    if (!afterSectionQ) {
      return {
        raw: trimmed,
        parentNo: sectionQuestionNo,
        normalizedParentNo: normalizeQuestionNo(sectionQuestionNo),
        subLabel: null,
        subIndex: null,
      };
    }
    parentNo = sectionQuestionNo;
    rest = afterSectionQ;
  } else {
    const mainMatch = stripped.match(/^(\d+|[零〇一二三四五六七八九十百]+)\s*(.+)$/u);
    if (!mainMatch) {
      return {
        raw: trimmed,
        parentNo: baseFallback,
        normalizedParentNo: normalizeQuestionNo(baseFallback),
        subLabel: null,
        subIndex: null,
      };
    }
    parentNo = mainMatch[1];
    rest = mainMatch[2].trim();
  }

  let token: string | null = null;
  let tail = '';

  const bracketMatch = rest.match(
    /^[（([【]\s*([0-9]+|[①-⑳]|[Ⅰ-Ⅻⅰ-ⅻ]|[ivxIVX]+|[a-zA-Z]|[零〇一二三四五六七八九十百]+)\s*[)）\]】](.*)$/u,
  );
  if (bracketMatch) {
    token = bracketMatch[1];
    tail = bracketMatch[2] ?? '';
  } else {
    const sepMatch = rest.match(
      /^[-._、/]\s*([0-9]+|[①-⑳]|[Ⅰ-Ⅻⅰ-ⅻ]|[ivxIVX]+|[a-zA-Z])(.*)$/u,
    );
    if (sepMatch) {
      token = sepMatch[1];
      tail = sepMatch[2] ?? '';
    } else {
      const circledMatch = rest.match(/^([①-⑳])(.*)$/u);
      if (circledMatch) {
        token = circledMatch[1];
        tail = circledMatch[2] ?? '';
      } else {
        const letterMatch = rest.match(/^([a-fA-F])$/u);
        if (letterMatch) {
          token = letterMatch[1];
          tail = '';
        }
      }
    }
  }

  if (!token) {
    return {
      raw: trimmed,
      parentNo: baseFallback,
      normalizedParentNo: normalizeQuestionNo(baseFallback),
      subLabel: null,
      subIndex: null,
    };
  }

  const { subIndex, normalizedNumeric } = parseSubTokenIndex(token);
  const cleanTail = tail.trim();
  const headLabel = normalizedNumeric && subIndex !== null ? `(${subIndex})` : `(${token})`;
  return {
    raw: trimmed,
    parentNo,
    normalizedParentNo: normalizeQuestionNo(parentNo),
    subLabel: cleanTail ? `${headLabel}${cleanTail}` : headLabel,
    subIndex: cleanTail ? null : subIndex,
  };
}

/** 构建有序大纲树（独立单题节点 + 连续同父题号 >= 2 问的复合大题父组节点）并统计全卷总分与疑似重复赋分 */
export function buildQuestionOutline<Q extends OutlineQuestionItem>(
  questions: readonly Q[],
): QuestionOutlineSummary<Q> {
  const nodes: OutlineNode<Q>[] = [];
  let totalScore = 0;
  let calibratedTotalScore = 0;
  let compositeGroupCount = 0;
  let suspectedGroupCount = 0;

  let i = 0;
  while (i < questions.length) {
    const current = questions[i];
    const parsed = parseHierarchicalQuestionNo(current.no);

    if (parsed.subLabel !== null && parsed.normalizedParentNo) {
      let j = i + 1;
      const childParsed: ParsedQuestionNo[] = [parsed];
      while (j < questions.length) {
        const nextParsed = parseHierarchicalQuestionNo(questions[j].no);
        if (
          nextParsed.subLabel !== null &&
          nextParsed.normalizedParentNo === parsed.normalizedParentNo
        ) {
          childParsed.push(nextParsed);
          j += 1;
        } else {
          break;
        }
      }

      if (j - i >= 2) {
        const children: OutlineGroupChild<Q>[] = [];
        for (let k = i; k < j; k++) {
          children.push({
            question: questions[k],
            index: k,
            subLabel: childParsed[k - i].subLabel!,
            subIndex: childParsed[k - i].subIndex,
          });
        }
        const subtotalScore = roundScore(
          children.reduce((acc, child) => acc + child.question.maxScore, 0),
        );
        const firstScore = children[0].question.maxScore;
        const allSameScore = children.every(
          (child) => Math.abs(child.question.maxScore - firstScore) < 1e-6,
        );
        const uniformScore = allSameScore ? roundScore(firstScore) : null;
        const hasChoiceOrBoolean = children.some((child) => isChoiceOrBooleanQuestion(child.question));
        const suspectedRepeatedScore =
          !hasChoiceOrBoolean && uniformScore !== null && uniformScore >= 4;
        const suggestedSharedScore = suspectedRepeatedScore ? uniformScore : null;
        const firstSub = children[0].subLabel;
        const lastSub = children[children.length - 1].subLabel;

        compositeGroupCount += 1;
        if (suspectedRepeatedScore) suspectedGroupCount += 1;
        totalScore += subtotalScore;
        calibratedTotalScore +=
          suspectedRepeatedScore && suggestedSharedScore !== null
            ? suggestedSharedScore
            : subtotalScore;

        nodes.push({
          kind: 'group',
          key: `group-${parsed.normalizedParentNo}-${children[0].question.id}`,
          parentNo: parsed.parentNo,
          normalizedParentNo: parsed.normalizedParentNo,
          children,
          subtotalScore,
          uniformScore,
          suspectedRepeatedScore,
          suggestedSharedScore,
          rangeLabel: `${parsed.parentNo}${firstSub}–${lastSub}`,
        });
        i = j;
        continue;
      }
    }

    totalScore += current.maxScore;
    calibratedTotalScore += current.maxScore;
    nodes.push({
      kind: 'single',
      key: `single-${current.id}`,
      question: current,
      index: i,
      displayNo:
        current.no
          .trim()
          .replace(/^第\s*/u, '')
          .replace(/\s*题$/u, '')
          .trim() || current.no,
    });
    i += 1;
  }

  return {
    nodes,
    totalScore: roundScore(totalScore),
    calibratedTotalScore: roundScore(calibratedTotalScore),
    parentGroupCount: nodes.length,
    questionCount: questions.length,
    compositeGroupCount,
    suspectedGroupCount,
  };
}

export function inferMergedQuestionNo(
  pickedNos: readonly string[],
  remainingNos: readonly string[] = [],
): string {
  if (pickedNos.length === 0) return '1';
  const fallback = pickedNos[0].trim() || '1';
  if (pickedNos.length < 2) return fallback;

  const parsedPicked = pickedNos.map(parseHierarchicalQuestionNo);
  const firstParentNorm = parsedPicked[0].normalizedParentNo;
  const allSameParentSub =
    Boolean(firstParentNorm) &&
    parsedPicked.every((p) => p.subLabel !== null && p.normalizedParentNo === firstParentNorm);
  if (!allSameParentSub) return fallback;

  const hasResidualOrConflict = remainingNos.some((remNo) => {
    const parsedRem = parseHierarchicalQuestionNo(remNo);
    const bareNorm = normalizeQuestionNo(remNo.trim().replace(/^第\s*/u, '').replace(/\s*题$/u, ''));
    return bareNorm === firstParentNorm || parsedRem.normalizedParentNo === firstParentNorm;
  });

  return hasResidualOrConflict ? fallback : parsedPicked[0].parentNo;
}

const LEADING_SUB_MARKER_RE =
  /^(?:[（([【]\s*(?:\d+|[①-⑳]|[Ⅰ-Ⅻⅰ-ⅻ]|[ivxIVX]+|[a-zA-Z]|[一二三四五六七八九十]+)\s*[)）\]】]|[①-⑳]|第\s*[（(]?\s*(?:\d+|[一二三四五六七八九十]+)\s*[)）]?\s*问|\d+\s*(?:[)）]|[、．]|\.(?!\d)))/u;

const LEADING_FIRST_SUB_MARKER_RE =
  /^(?:[（([【]\s*(?:1|①|Ⅰ|ⅰ|i|I|一|a|A)\s*[)）\]】]|①|第\s*[（(]?\s*(?:1|一)\s*[)）]?\s*问|1\s*(?:[)）]|[、．]|\.(?!\d)))/u;

const FIRST_SUB_FORBIDDEN_SUFFIX_RE =
  /^(?:所示|可知|可得|得|[，,、。；：？！;:?!)）\]】=+\-*/])/u;

const FIRST_SUB_FORBIDDEN_PREFIX_RE =
  /(?:如图|图|表|条件|式|命题|步骤|材料|结论|方程|不等式|[a-zA-Z0-9])[ \t]*$/u;

export function startsWithSubquestionMarker(text: string): boolean {
  return LEADING_SUB_MARKER_RE.test(text.trimStart());
}

function hasBalancedMathDelimiters(text: string): boolean {
  let inInlineMath = false;
  let inDisplayMath = false;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let envDepth = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      const beginMatch = text.slice(i).match(/^\\begin\s*\{[^}]+\}/);
      if (beginMatch) {
        envDepth += 1;
        i += beginMatch[0].length - 1;
        continue;
      }
      const endMatch = text.slice(i).match(/^\\end\s*\{[^}]+\}/);
      if (endMatch) {
        envDepth = Math.max(0, envDepth - 1);
        i += endMatch[0].length - 1;
        continue;
      }
      const next = text[i + 1];
      if (next === '(') parenDepth += 1;
      else if (next === ')') parenDepth = Math.max(0, parenDepth - 1);
      else if (next === '[') bracketDepth += 1;
      else if (next === ']') bracketDepth = Math.max(0, bracketDepth - 1);
      i += 1;
      continue;
    }
    if (ch === '$') {
      if (text[i + 1] === '$' && !inInlineMath) {
        inDisplayMath = !inDisplayMath;
        i += 1;
      } else if (!inDisplayMath) {
        inInlineMath = !inInlineMath;
      }
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
    } else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
    }
  }

  return (
    !inInlineMath &&
    !inDisplayMath &&
    parenDepth === 0 &&
    bracketDepth === 0 &&
    braceDepth === 0 &&
    envDepth === 0
  );
}

function isValidFirstSubMarkerAt(stem: string, offset: number): boolean {
  if (offset <= 0 || offset >= stem.length) return false;
  const slice = stem.slice(offset);
  const match = LEADING_FIRST_SUB_MARKER_RE.exec(slice);
  if (!match) return false;

  const afterMarker = slice.slice(match[0].length).trimStart();
  if (!afterMarker || FIRST_SUB_FORBIDDEN_SUFFIX_RE.test(afterMarker)) {
    return false;
  }

  const before = stem.slice(0, offset);
  if (FIRST_SUB_FORBIDDEN_PREFIX_RE.test(before)) {
    return false;
  }

  if (/\n[ \t]*$/u.test(before)) {
    return true;
  }
  if (/[。；：？！;:?!][ \t]*$/u.test(before)) {
    return true;
  }
  if (/(?<!\d)\.[ \t]+$/u.test(before)) {
    return true;
  }
  return false;
}

function hasLaterFirstSubMarker(stem: string, fromOffset: number): boolean {
  for (let idx = fromOffset + 1; idx < stem.length; idx++) {
    if (isValidFirstSubMarkerAt(stem, idx) && hasBalancedMathDelimiters(stem.slice(0, idx))) {
      return true;
    }
  }
  return false;
}

function normalizeStemMatchChar(ch: string): string {
  switch (ch) {
    case '，':
      return ',';
    case '：':
      return ':';
    case '；':
      return ';';
    case '（':
      return '(';
    case '）':
      return ')';
    case '？':
      return '?';
    case '！':
      return '!';
    default:
      return ch;
  }
}

function isSentenceBoundaryChar(rawChar: string, text: string, index: number): boolean {
  if ('。；：？！;:?!'.includes(rawChar)) return true;
  if (rawChar === '.') {
    const prev = index > 0 ? text[index - 1] : '';
    const next = index + 1 < text.length ? text[index + 1] : '';
    if (/\d/.test(prev) && /\d/.test(next)) return false;
    return next === '' || /\s/.test(next);
  }
  return false;
}

interface StemCutCandidate {
  positions: number[];
  kind: 'newline' | 'punct' | 'submarker';
}

function findSharedStemCut(
  stems: readonly string[],
  areSiblingSubquestions: boolean,
): StemCutCandidate | null {
  const k = stems.length;
  const pos = new Array<number>(k).fill(0);
  const candidates: StemCutCandidate[] = [];

  while (pos.every((p, idx) => p < stems[idx].length)) {
    if (
      pos[0] > 0 &&
      isValidFirstSubMarkerAt(stems[0], pos[0]) &&
      hasBalancedMathDelimiters(stems[0].slice(0, pos[0])) &&
      pos.every((p, idx) => stems[idx].slice(p).trim().length > 0)
    ) {
      candidates.push({ positions: [...pos], kind: 'submarker' });
      if (!hasLaterFirstSubMarker(stems[0], pos[0])) {
        break;
      }
    }

    if (pos.every((p, idx) => /\s/.test(stems[idx][p]))) {
      let allHadNewline = true;
      for (let i = 0; i < k; i++) {
        let sawNl = false;
        while (pos[i] < stems[i].length && /\s/.test(stems[i][pos[i]])) {
          if (stems[i][pos[i]] === '\n') sawNl = true;
          pos[i] += 1;
        }
        if (!sawNl) allHadNewline = false;
      }
      if (
        pos.every((p, idx) => p < stems[idx].length) &&
        hasBalancedMathDelimiters(stems[0].slice(0, pos[0]))
      ) {
        if (allHadNewline) {
          candidates.push({ positions: [...pos], kind: 'newline' });
        } else if (stems.every((s, idx) => startsWithSubquestionMarker(s.slice(pos[idx])))) {
          candidates.push({ positions: [...pos], kind: 'submarker' });
        }
      }
      continue;
    }

    const c0 = normalizeStemMatchChar(stems[0][pos[0]]);
    if (!pos.every((p, idx) => normalizeStemMatchChar(stems[idx][p]) === c0)) {
      break;
    }

    const boundaryHere = isSentenceBoundaryChar(stems[0][pos[0]], stems[0], pos[0]);
    for (let i = 0; i < k; i++) pos[i] += 1;

    if (boundaryHere) {
      const afterWs = pos.map((p, idx) => {
        let cur = p;
        while (cur < stems[idx].length && /\s/.test(stems[idx][cur])) cur += 1;
        return cur;
      });
      if (
        afterWs.every((p, idx) => p < stems[idx].length) &&
        hasBalancedMathDelimiters(stems[0].slice(0, afterWs[0]))
      ) {
        candidates.push({ positions: afterWs, kind: 'punct' });
      }
    }
  }

  for (let idx = candidates.length - 1; idx >= 0; idx--) {
    const cand = candidates[idx];
    const prefix = stems[0].slice(0, cand.positions[0]).trim();
    const compactLen = prefix.replace(/\s+/g, '').length;
    if (!prefix) continue;
    if (areSiblingSubquestions) {
      if (compactLen >= 5) return cand;
    } else if (
      compactLen >= 16 &&
      (cand.kind === 'newline' ||
        stems.every((s, i) => startsWithSubquestionMarker(s.slice(cand.positions[i]))))
    ) {
      return cand;
    }
  }
  return null;
}

function stripLeadingCopiedText(target: string, prior: string): string {
  const cleanPrior = prior.trim();
  const cleanTarget = target.trim();
  if (!cleanPrior || !cleanTarget) return cleanTarget;

  let ti = 0;
  let pi = 0;
  while (pi < cleanPrior.length && ti < cleanTarget.length) {
    if (/\s/.test(cleanPrior[pi]) && /\s/.test(cleanTarget[ti])) {
      while (pi < cleanPrior.length && /\s/.test(cleanPrior[pi])) pi += 1;
      while (ti < cleanTarget.length && /\s/.test(cleanTarget[ti])) ti += 1;
      continue;
    }
    if (normalizeStemMatchChar(cleanPrior[pi]) !== normalizeStemMatchChar(cleanTarget[ti])) {
      return cleanTarget;
    }
    pi += 1;
    ti += 1;
  }
  if (pi < cleanPrior.length) return cleanTarget;
  const remainder = cleanTarget.slice(ti).trim();
  if (!remainder || !hasBalancedMathDelimiters(cleanTarget.slice(0, ti))) {
    return cleanTarget;
  }
  return remainder;
}

/** 前端实时预览合并去重题干（与后端 pi-grader mergeQuestionStemsSmart 保持同一确定性切分语义） */
export function mergeQuestionStemsSmart(
  items: ReadonlyArray<{ no: string; stemLatex: string }>,
): string {
  const cleaned = items
    .map((item) => ({
      no: item.no,
      stem: item.stemLatex.replace(/\r\n?/g, '\n').trim(),
    }))
    .filter((item) => item.stem.length > 0);

  if (cleaned.length === 0) return '';
  if (cleaned.length === 1) return cleaned[0].stem;

  const compactFirst = cleaned[0].stem.replace(/\s+/g, ' ');
  if (cleaned.every((item) => item.stem.replace(/\s+/g, ' ') === compactFirst)) {
    return cleaned[0].stem;
  }

  const parsedNos = cleaned.map((item) => parseHierarchicalQuestionNo(item.no));
  const firstParent = parsedNos[0].normalizedParentNo;
  const areSiblingSubquestions =
    Boolean(firstParent) &&
    parsedNos.every((p) => p.subLabel !== null && p.normalizedParentNo === firstParent);

  const stems = cleaned.map((item) => item.stem);
  const cut = findSharedStemCut(stems, areSiblingSubquestions);

  let sharedStem: string | null = null;
  let tails: string[];

  if (cut) {
    sharedStem = stems[0].slice(0, cut.positions[0]).trim();
    tails = stems.map((s, idx) => s.slice(cut.positions[idx]).trim());
  } else {
    tails = [...stems];
  }

  if (sharedStem !== null || areSiblingSubquestions) {
    const origTails = [...tails];
    for (let i = 1; i < tails.length; i++) {
      for (let j = 0; j < i; j++) {
        let next = stripLeadingCopiedText(tails[i], origTails[j]);
        if (next === tails[i] && tails[j] !== origTails[j]) {
          next = stripLeadingCopiedText(tails[i], tails[j]);
        }
        if (next !== tails[i]) {
          tails[i] = next;
        }
      }
    }

    const formattedSubquestions = tails
      .map((tail, idx) => {
        const t = tail.trim();
        if (!t) return '';
        if (startsWithSubquestionMarker(t)) return t;
        const subNum = parsedNos[idx].subIndex ?? idx + 1;
        return `（${subNum}）${t}`;
      })
      .filter(Boolean);

    return [sharedStem, ...formattedSubquestions].filter(Boolean).join('\n');
  }

  return stems.join('\n\n');
}

/** 汇总计算 2..N 道题智能合并的推荐题号、分值策略与题干去重预览 */
export function analyzeQuestionsMerge<Q extends OutlineQuestionItem & { stemLatex: string }>(
  picked: readonly Q[],
  allQuestions: readonly Q[],
): MergeAnalysisResult<Q> {
  const idSet = new Set(picked.map((q) => q.id));
  const indices: number[] = [];
  const orderedPicked: Q[] = [];
  const remainingNos: string[] = [];

  allQuestions.forEach((q, idx) => {
    if (idSet.has(q.id)) {
      indices.push(idx);
      orderedPicked.push(q);
    } else {
      remainingNos.push(q.no);
    }
  });

  const effectivePicked = orderedPicked.length === picked.length ? orderedPicked : [...picked];
  const areContiguous =
    effectivePicked.length >= 2 &&
    indices.length === effectivePicked.length &&
    indices.every((idx, i) => i === 0 || idx === indices[i - 1] + 1);

  const inferredTargetNo = inferMergedQuestionNo(
    effectivePicked.map((q) => q.no),
    remainingNos,
  );
  const sumScore = roundScore(effectivePicked.reduce((acc, q) => acc + q.maxScore, 0));
  const firstScore = effectivePicked[0]?.maxScore ?? 0;
  const allSameScore =
    effectivePicked.length >= 2 &&
    effectivePicked.every((q) => Math.abs(q.maxScore - firstScore) < 1e-6);
  const uniformScore = allSameScore && firstScore > 0 ? roundScore(firstScore) : null;
  const hasChoiceOrBoolean = effectivePicked.some((q) => isChoiceOrBooleanQuestion(q));
  const suspectedRepeatedScore =
    !hasChoiceOrBoolean && uniformScore !== null && uniformScore >= 4;
  const recommendedMaxScore =
    suspectedRepeatedScore && uniformScore !== null ? uniformScore : sumScore;

  const rawConcatStem = effectivePicked
    .map((q) => q.stemLatex.replace(/\r\n?/g, '\n').trim())
    .filter(Boolean)
    .join('\n\n');
  const dedupPreviewStem = mergeQuestionStemsSmart(effectivePicked);
  const hasSharedStemDedup = dedupPreviewStem !== rawConcatStem;

  return {
    picked: effectivePicked,
    areContiguous,
    inferredTargetNo,
    sumScore,
    uniformScore,
    suspectedRepeatedScore,
    recommendedMaxScore,
    dedupPreviewStem,
    rawConcatStem,
    hasSharedStemDedup,
  };
}

function hasNaturalOrderToken(rawNo: string): boolean {
  const s = normalizeWidthPreservingCircled(rawNo.trim())
    .replace(/^[第\s(（【[]+/u, '')
    .trim();
  return /^(?:\d+|[零〇一二三四五六七八九十百]+|[①-⑳]|[Ⅰ-Ⅻⅰ-ⅻ]|[ivxIVX]+(?=$|[^a-zA-Z]))/u.test(s);
}

function preprocessQuestionNoForSort(raw: string): string {
  let out = '';
  for (const ch of raw) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0x2460 && cp <= 0x2473) {
      out += `(${cp - 0x2460 + 1})`;
    } else if (cp >= 0x2474 && cp <= 0x2487) {
      out += `(${cp - 0x2474 + 1})`;
    } else if (cp >= 0x2488 && cp <= 0x249b) {
      out += `.${cp - 0x2488 + 1}`;
    } else if (cp >= 0x2160 && cp <= 0x216b) {
      out += `(${cp - 0x2160 + 1})`;
    } else if (cp >= 0x2170 && cp <= 0x217b) {
      out += `(${cp - 0x2170 + 1})`;
    } else {
      out += ch;
    }
  }
  return out.normalize('NFKC').replace(/^[第\s]+|[题\s]+$/gu, '');
}

function questionSortKey(raw: string): Array<number | string> {
  const s = preprocessQuestionNoForSort(raw);
  const parts = s.match(/\d+|[零〇一二三四五六七八九十百]+|[ivxIVX]+|[a-zA-Z]+/gu) ?? [s];
  return parts.map((p) => {
    if (/^\d+$/.test(p)) return Number(p);
    const cn = parseChineseNumber(p);
    if (cn !== null) return cn;
    const lower = p.toLowerCase();
    if (lower in ROMAN_SUB_INDEX) return ROMAN_SUB_INDEX[lower];
    return lower;
  });
}

export function naturalQuestionCompareClient(a: string, b: string): number {
  const ka = questionSortKey(a);
  const kb = questionSortKey(b);
  const len = Math.max(ka.length, kb.length);
  for (let i = 0; i < len; i++) {
    const va = ka[i];
    const vb = kb[i];
    if (va === undefined) return -1;
    if (vb === undefined) return 1;
    if (typeof va === 'number' && typeof vb === 'number') {
      if (va !== vb) return va - vb;
    } else {
      const cmp = String(va).localeCompare(String(vb), 'zh-CN', { numeric: true });
      if (cmp !== 0) return cmp;
    }
  }
  return a.localeCompare(b, 'zh-CN');
}

/** 检测整卷题单是否均可解析自然题号且当前顺序存在乱序 */
export function isOutOfNaturalOrder(questions: ReadonlyArray<{ no: string }>): boolean {
  if (questions.length <= 1) return false;
  if (!questions.every((q) => hasNaturalOrderToken(q.no))) return false;
  for (let i = 1; i < questions.length; i++) {
    if (naturalQuestionCompareClient(questions[i - 1].no, questions[i].no) > 0) {
      return true;
    }
  }
  return false;
}
