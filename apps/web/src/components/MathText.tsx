import React, { useMemo } from 'react';
import katex from 'katex';
import { cn } from './ui/primitives';

export type MathSegment =
  | { type: 'text'; value: string }
  | { type: 'inline'; value: string }
  | { type: 'block'; value: string };

const MAX_TOTAL_CHARS = 20_000;
const MAX_SINGLE_FORMULA_CHARS = 1_200;
const MAX_FORMULAS_PER_BLOCK = 120;
const MAX_CACHE_ENTRIES = 500;
const MAX_SUMMARY_DEPTH = 8;

const katexCache = new Map<string, string | null>();

/** 明确允许触发裸 LaTeX 解析的数学命令白名单（排除危险/非数学命令与普通路径反斜杠） */
const ALLOWED_BARE_LATEX_COMMANDS = new Set([
  // 分式、根式与组合
  'frac',
  'dfrac',
  'tfrac',
  'cfrac',
  'sqrt',
  'binom',
  'dbinom',
  'tbinom',
  // 几何、向量与修饰符
  'angle',
  'measuredangle',
  'sphericalangle',
  'triangle',
  'bigtriangleup',
  'odot',
  'perp',
  'parallel',
  'cong',
  'sim',
  'simeq',
  'propto',
  'vec',
  'overrightarrow',
  'overleftarrow',
  'overleftrightarrow',
  'overline',
  'underline',
  'widehat',
  'widetilde',
  'hat',
  'bar',
  'tilde',
  'dot',
  'ddot',
  'circ',
  'degree',
  // 大型运算符与微积分
  'sum',
  'prod',
  'coprod',
  'int',
  'iint',
  'iiint',
  'oint',
  'lim',
  'limsup',
  'liminf',
  'max',
  'min',
  'sup',
  'inf',
  'arg',
  'det',
  'dim',
  'gcd',
  'lcm',
  'deg',
  'partial',
  'nabla',
  'infty',
  'to',
  'rightarrow',
  'leftarrow',
  'leftrightarrow',
  'Rightarrow',
  'Leftarrow',
  'Leftrightarrow',
  'iff',
  'implies',
  'mapsto',
  'longmapsto',
  // 算术、关系、集合与逻辑
  'cdot',
  'cdots',
  'ldots',
  'vdots',
  'ddots',
  'times',
  'div',
  'pm',
  'mp',
  'ast',
  'star',
  'oplus',
  'otimes',
  'leq',
  'le',
  'geq',
  'ge',
  'neq',
  'ne',
  'approx',
  'equiv',
  'll',
  'gg',
  'subset',
  'supset',
  'subseteq',
  'supseteq',
  'subsetneq',
  'supsetneq',
  'in',
  'notin',
  'ni',
  'cup',
  'cap',
  'bigcup',
  'bigcap',
  'setminus',
  'emptyset',
  'varnothing',
  'forall',
  'exists',
  'nexists',
  'neg',
  'lnot',
  'land',
  'lor',
  'wedge',
  'vee',
  'because',
  'therefore',
  'mid',
  'nmid',
  'mod',
  'bmod',
  'pmod',
  'not',
  // 希腊字母
  'alpha',
  'beta',
  'gamma',
  'delta',
  'epsilon',
  'varepsilon',
  'zeta',
  'eta',
  'theta',
  'vartheta',
  'iota',
  'kappa',
  'lambda',
  'mu',
  'nu',
  'xi',
  'pi',
  'varpi',
  'rho',
  'varrho',
  'sigma',
  'varsigma',
  'tau',
  'upsilon',
  'phi',
  'varphi',
  'chi',
  'psi',
  'omega',
  'Gamma',
  'Delta',
  'Theta',
  'Lambda',
  'Xi',
  'Pi',
  'Sigma',
  'Upsilon',
  'Phi',
  'Psi',
  'Omega',
  // 初等函数
  'sin',
  'cos',
  'tan',
  'cot',
  'sec',
  'csc',
  'arcsin',
  'arccos',
  'arctan',
  'sinh',
  'cosh',
  'tanh',
  'coth',
  'log',
  'ln',
  'lg',
  'exp',
  // 定界符与数学字体样式
  'left',
  'right',
  'bigl',
  'bigr',
  'Bigl',
  'Bigr',
  'biggl',
  'biggr',
  'lvert',
  'rvert',
  'lVert',
  'rVert',
  'lfloor',
  'rfloor',
  'lceil',
  'rceil',
  'langle',
  'rangle',
  'mathbb',
  'mathbf',
  'mathrm',
  'mathcal',
  'mathfrak',
  'mathsf',
  'mathtt',
  'boldsymbol',
  'bm',
  'operatorname',
  'substack',
  'stackrel',
  'overset',
  'underset',
  'boxed',
  'cancel',
  'quad',
  'qquad',
]);

const ALLOWED_MATH_ENVIRONMENTS = new Set([
  'cases',
  'dcases',
  'rcases',
  'aligned',
  'align',
  'align*',
  'gathered',
  'gather',
  'gather*',
  'equation',
  'equation*',
  'split',
  'array',
  'matrix',
  'pmatrix',
  'bmatrix',
  'Bmatrix',
  'vmatrix',
  'Vmatrix',
  'smallmatrix',
  'subarray',
]);

const DELIMITER_SIZING_COMMANDS = new Set([
  'left',
  'right',
  'bigl',
  'bigr',
  'Bigl',
  'Bigr',
  'biggl',
  'biggr',
]);

const MATH_DIFFERENTIALS = new Set(['dx', 'dy', 'dz', 'dt', 'du', 'dv', 'dr', 'ds']);

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiUpper(code: number): boolean {
  return code >= 65 && code <= 90;
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

/** 线性扫描平衡大括号 `{...}`，返回右括号后一位索引；未闭合返回 -1 */
function scanBalancedBraces(input: string, openIndex: number): number {
  if (input[openIndex] !== '{') return -1;
  let depth = 1;
  let i = openIndex + 1;
  while (i < input.length) {
    const ch = input[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

/** 线性扫描单行可选方括号参数 `[...]`（用于 `\sqrt[3]{8}`） */
function scanOptionalBracket(input: string, openIndex: number): number {
  if (input[openIndex] !== '[') return -1;
  let depth = 1;
  let i = openIndex + 1;
  while (i < input.length) {
    const ch = input[i];
    if (ch === '\n' || ch === '\r') return -1;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

/** 线性扫描允许的数学环境 `\begin{env}...\end{env}` */
function scanMathEnvironment(input: string, start: number): { end: number; envName: string } | null {
  if (!input.startsWith('\\begin{', start)) return null;
  const nameEnd = input.indexOf('}', start + 7);
  if (nameEnd === -1) return null;
  const envName = input.slice(start + 7, nameEnd);
  if (!ALLOWED_MATH_ENVIRONMENTS.has(envName)) return null;

  let depth = 1;
  let i = nameEnd + 1;
  while (i < input.length) {
    if (input[i] === '\\') {
      if (input.startsWith('\\begin{', i)) {
        const innerEnd = input.indexOf('}', i + 7);
        if (innerEnd === -1) return null;
        depth += 1;
        i = innerEnd + 1;
        continue;
      }
      if (input.startsWith('\\end{', i)) {
        const closeEnd = input.indexOf('}', i + 5);
        if (closeEnd === -1) return null;
        depth -= 1;
        if (depth === 0) {
          const closeName = input.slice(i + 5, closeEnd);
          return closeName === envName ? { end: closeEnd + 1, envName } : null;
        }
        i = closeEnd + 1;
        continue;
      }
      i += 2;
      continue;
    }
    i += 1;
  }
  return null;
}

function containsExplicitLatexCommand(slice: string): boolean {
  let i = 0;
  while (i < slice.length) {
    if (slice[i] === '\\') {
      if (slice.startsWith('\\begin{', i)) {
        const nameEnd = slice.indexOf('}', i + 7);
        if (nameEnd !== -1 && ALLOWED_MATH_ENVIRONMENTS.has(slice.slice(i + 7, nameEnd))) {
          return true;
        }
      }
      let j = i + 1;
      while (j < slice.length && isAsciiLetter(slice.charCodeAt(j))) j += 1;
      if (j > i + 1) {
        const cmd = slice.slice(i + 1, j);
        if (ALLOWED_BARE_LATEX_COMMANDS.has(cmd)) return true;
        i = j;
        continue;
      }
      i += 2;
      continue;
    }
    i += 1;
  }
  return false;
}

/** 线性快速预检：是否存在白名单 LaTeX 命令、数学环境或顶层 `\text{...}` */
function hasBareLatexTrigger(input: string): boolean {
  if (!input || input.indexOf('\\') === -1) return false;
  let i = 0;
  while (i < input.length) {
    if (input[i] === '\\') {
      if (input.startsWith('\\begin{', i)) {
        const nameEnd = input.indexOf('}', i + 7);
        if (nameEnd !== -1 && ALLOWED_MATH_ENVIRONMENTS.has(input.slice(i + 7, nameEnd))) {
          return true;
        }
      }
      if (input.startsWith('\\text{', i) && scanBalancedBraces(input, i + 5) !== -1) {
        return true;
      }
      let j = i + 1;
      while (j < input.length && isAsciiLetter(input.charCodeAt(j))) j += 1;
      if (j > i + 1) {
        const cmd = input.slice(i + 1, j);
        if (ALLOWED_BARE_LATEX_COMMANDS.has(cmd)) return true;
        i = j;
        continue;
      }
      i += 2;
      continue;
    }
    i += 1;
  }
  return false;
}

type BareTokenKind =
  | 'math_env'
  | 'math_cmd'
  | 'math_sym'
  | 'math_attach'
  | 'math_atom'
  | 'math_op'
  | 'math_delim'
  | 'math_comma'
  | 'math_brace'
  | 'space'
  | 'newline'
  | 'latex_text'
  | 'prose_word'
  | 'other';

interface BareToken {
  kind: BareTokenKind;
  start: number;
  end: number;
  isExplicitMath?: boolean;
  textInner?: string;
}

/** 将不含定界符的纯文本块线性词法切分为数学/自然语言 token，严格 O(n) 零回溯 */
function tokenizeBareText(input: string): BareToken[] {
  const tokens: BareToken[] = [];
  const len = input.length;
  let i = 0;

  while (i < len) {
    const ch = input[i];
    const code = input.charCodeAt(i);

    if (ch === '\\') {
      // 1. 数学环境 \begin{...}...\end{...}
      const env = scanMathEnvironment(input, i);
      if (env) {
        tokens.push({ kind: 'math_env', start: i, end: env.end, isExplicitMath: true });
        i = env.end;
        continue;
      }

      // 2. 顶层 \text{...}
      if (input.startsWith('\\text{', i)) {
        const close = scanBalancedBraces(input, i + 5);
        if (close !== -1) {
          tokens.push({
            kind: 'latex_text',
            start: i,
            end: close,
            textInner: input.slice(i + 6, close - 1),
          });
          i = close;
          continue;
        }
        tokens.push({ kind: 'other', start: i, end: i + 5 });
        i += 5;
        continue;
      }

      // 3. 控制序列 \cmd
      let j = i + 1;
      while (j < len && isAsciiLetter(input.charCodeAt(j))) j += 1;
      if (j > i + 1) {
        const cmd = input.slice(i + 1, j);
        if (ALLOWED_BARE_LATEX_COMMANDS.has(cmd)) {
          let pos = j;
          let malformed = false;

          if (DELIMITER_SIZING_COMMANDS.has(cmd)) {
            let peek = pos;
            while (peek < len && input[peek] === ' ') peek += 1;
            if (peek < len) {
              if (input[peek] === '\\') {
                let dEnd = peek + 1;
                if (dEnd < len && isAsciiLetter(input.charCodeAt(dEnd))) {
                  while (dEnd < len && isAsciiLetter(input.charCodeAt(dEnd))) dEnd += 1;
                  pos = dEnd;
                } else if (dEnd < len) {
                  pos = dEnd + 1;
                }
              } else if ('()[]|/.<>'.includes(input[peek])) {
                pos = peek + 1;
              }
            }
          } else {
            if (cmd === 'sqrt' && pos < len && input[pos] === '[') {
              const optEnd = scanOptionalBracket(input, pos);
              if (optEnd !== -1) pos = optEnd;
              else malformed = true;
            }
            while (!malformed && pos < len) {
              let peek = pos;
              while (peek < len && input[peek] === ' ') peek += 1;
              if (peek < len && input[peek] === '{') {
                const close = scanBalancedBraces(input, peek);
                if (close === -1) {
                  malformed = true;
                  break;
                }
                pos = close;
              } else {
                break;
              }
            }
          }

          if (malformed) {
            tokens.push({ kind: 'other', start: i, end: j });
            i = j;
          } else {
            tokens.push({ kind: 'math_cmd', start: i, end: pos, isExplicitMath: true });
            i = pos;
          }
          continue;
        }
        tokens.push({ kind: 'other', start: i, end: j });
        i = j;
        continue;
      }

      // 4. 转义符号 \{ \} \, \; \: \! \% \\ \␣
      if (i + 1 < len && '{},;:!%\\ '.includes(input[i + 1])) {
        tokens.push({ kind: 'math_sym', start: i, end: i + 2 });
        i += 2;
        continue;
      }

      tokens.push({ kind: 'other', start: i, end: i + 1 });
      i += 1;
      continue;
    }

    if (ch === '\n' || ch === '\r') {
      tokens.push({ kind: 'newline', start: i, end: i + 1 });
      i += 1;
      continue;
    }

    if (ch === ' ' || ch === '\t') {
      let j = i + 1;
      while (j < len && (input[j] === ' ' || input[j] === '\t')) j += 1;
      tokens.push({ kind: 'space', start: i, end: j });
      i = j;
      continue;
    }

    if (ch === '^' || ch === '_') {
      const next = i + 1;
      if (next < len && input[next] === '{') {
        const close = scanBalancedBraces(input, next);
        if (close !== -1) {
          const inner = input.slice(next + 1, close - 1);
          tokens.push({
            kind: 'math_attach',
            start: i,
            end: close,
            isExplicitMath: containsExplicitLatexCommand(inner),
          });
          i = close;
          continue;
        }
      } else if (next < len && input[next] === '\\') {
        let j = next + 1;
        while (j < len && isAsciiLetter(input.charCodeAt(j))) j += 1;
        const cmd = input.slice(next + 1, j);
        if (j > next + 1 && ALLOWED_BARE_LATEX_COMMANDS.has(cmd)) {
          let pos = j;
          while (pos < len && input[pos] === '{') {
            const close = scanBalancedBraces(input, pos);
            if (close === -1) break;
            pos = close;
          }
          tokens.push({ kind: 'math_attach', start: i, end: pos, isExplicitMath: true });
          i = pos;
          continue;
        }
      } else if (next < len) {
        const nc = input.charCodeAt(next);
        if (isAsciiLetter(nc) || isAsciiDigit(nc) || "+-'".includes(input[next])) {
          tokens.push({ kind: 'math_attach', start: i, end: next + 1 });
          i = next + 1;
          continue;
        }
      }
      tokens.push({ kind: 'other', start: i, end: i + 1 });
      i += 1;
      continue;
    }

    if (isAsciiDigit(code)) {
      let j = i + 1;
      while (j < len && isAsciiDigit(input.charCodeAt(j))) j += 1;
      if (j + 1 < len && input[j] === '.' && isAsciiDigit(input.charCodeAt(j + 1))) {
        j += 2;
        while (j < len && isAsciiDigit(input.charCodeAt(j))) j += 1;
      }
      tokens.push({ kind: 'math_atom', start: i, end: j });
      i = j;
      continue;
    }

    if (isAsciiLetter(code)) {
      // 整段跳过 URL（http:// 或 https://），避免与数学片段粘连
      if (input.startsWith('http://', i) || input.startsWith('https://', i)) {
        let j = i + 7;
        while (j < len && !/[\s\u4e00-\u9fff，。；：！？（）【】《》]/.test(input[j])) j += 1;
        tokens.push({ kind: 'other', start: i, end: j });
        i = j;
        continue;
      }

      let j = i + 1;
      while (j < len && isAsciiLetter(input.charCodeAt(j))) j += 1;

      // 识别 snake_case 标识符（如 user_id、score_max），避免拆裂下划线并入裸公式
      let isSnakeIdent = false;
      while (
        j + 2 < len &&
        input[j] === '_' &&
        isAsciiLetter(input.charCodeAt(j + 1)) &&
        isAsciiLetter(input.charCodeAt(j + 2))
      ) {
        isSnakeIdent = true;
        j += 1;
        while (j < len && (isAsciiLetter(input.charCodeAt(j)) || isAsciiDigit(input.charCodeAt(j)))) {
          j += 1;
        }
      }

      if (isSnakeIdent) {
        tokens.push({ kind: 'prose_word', start: i, end: j });
        i = j;
        continue;
      }

      const word = input.slice(i, j);
      let allUpper = true;
      for (let k = i; k < j; k += 1) {
        if (!isAsciiUpper(input.charCodeAt(k))) {
          allUpper = false;
          break;
        }
      }
      if (word.length === 1 || (allUpper && word.length <= 4) || MATH_DIFFERENTIALS.has(word)) {
        tokens.push({ kind: 'math_atom', start: i, end: j });
      } else {
        tokens.push({ kind: 'prose_word', start: i, end: j });
      }
      i = j;
      continue;
    }

    // 防止把 HTML 标签（如 <img src=...>, </div>）当作小于号并入数学片段
    if (ch === '<') {
      if (
        i + 1 < len &&
        (input[i + 1] === '/' ||
          input[i + 1] === '!' ||
          (i + 2 < len && isAsciiLetter(input.charCodeAt(i + 1)) && isAsciiLetter(input.charCodeAt(i + 2))))
      ) {
        tokens.push({ kind: 'other', start: i, end: i + 1 });
        i += 1;
        continue;
      }
      tokens.push({ kind: 'math_op', start: i, end: i + 1 });
      i += 1;
      continue;
    }

    if (ch === ',') {
      tokens.push({ kind: 'math_comma', start: i, end: i + 1 });
      i += 1;
      continue;
    }

    if (ch === '(' || ch === ')' || ch === '[' || ch === ']') {
      tokens.push({ kind: 'math_delim', start: i, end: i + 1 });
      i += 1;
      continue;
    }

    if (ch === '{' || ch === '}') {
      tokens.push({ kind: 'math_brace', start: i, end: i + 1 });
      i += 1;
      continue;
    }

    if ("+-*/=>|:'!".includes(ch)) {
      tokens.push({ kind: 'math_op', start: i, end: i + 1 });
      i += 1;
      continue;
    }

    // 中文字符、标点及其它非数学字符归为硬边界
    let j = i + 1;
    while (j < len) {
      const nc = input.charCodeAt(j);
      const nch = input[j];
      if (
        nch === '\\' ||
        nch === '\n' ||
        nch === '\r' ||
        nch === ' ' ||
        nch === '\t' ||
        nch === '^' ||
        nch === '_' ||
        nch === ',' ||
        nch === '(' ||
        nch === ')' ||
        nch === '[' ||
        nch === ']' ||
        nch === '{' ||
        nch === '}' ||
        "+-*/=<>|:'!".includes(nch) ||
        isAsciiDigit(nc) ||
        isAsciiLetter(nc)
      ) {
        break;
      }
      j += 1;
    }
    tokens.push({ kind: 'other', start: i, end: j });
    i = j;
  }

  return tokens;
}

function isMathCandidateToken(kind: BareTokenKind): boolean {
  return (
    kind === 'math_env' ||
    kind === 'math_cmd' ||
    kind === 'math_sym' ||
    kind === 'math_attach' ||
    kind === 'math_atom' ||
    kind === 'math_op' ||
    kind === 'math_delim' ||
    kind === 'math_comma' ||
    kind === 'math_brace' ||
    kind === 'space'
  );
}

/** 裁剪数学候选片段首尾空白、逗号、冒号及未配对括号（同时兼容半开区间 `(a, b]`） */
function trimMathRunBounds(
  input: string,
  tokens: BareToken[],
  runStart: number,
  runEnd: number,
): [number, number] {
  let left = runStart;
  let right = runEnd;

  const isEdgeTrimToken = (tok: BareToken): boolean => {
    if (tok.kind === 'space' || tok.kind === 'math_comma') return true;
    if (tok.kind === 'math_op' && input[tok.start] === ':') return true;
    return false;
  };

  let changed = true;
  while (changed && left <= right) {
    changed = false;
    while (left <= right && isEdgeTrimToken(tokens[left])) {
      left += 1;
      changed = true;
    }
    while (left <= right && isEdgeTrimToken(tokens[right])) {
      right -= 1;
      changed = true;
    }
    if (left > right) break;

    // 检查括号深度，仅修剪边界上无法配对的多余开/闭括号
    let depth = 0;
    let minDepth = 0;
    for (let k = left; k <= right; k += 1) {
      if (tokens[k].kind === 'math_delim') {
        const ch = input[tokens[k].start];
        if (ch === '(' || ch === '[') depth += 1;
        else depth -= 1;
        if (depth < minDepth) minDepth = depth;
      }
    }

    if (minDepth < 0 && tokens[right].kind === 'math_delim') {
      const ch = input[tokens[right].start];
      if (ch === ')' || ch === ']') {
        right -= 1;
        changed = true;
        continue;
      }
    }
    if (minDepth < 0 && tokens[left].kind === 'math_delim') {
      const ch = input[tokens[left].start];
      if (ch === ')' || ch === ']') {
        left += 1;
        changed = true;
        continue;
      }
    }
    if (depth > 0 && tokens[left].kind === 'math_delim') {
      const ch = input[tokens[left].start];
      if (ch === '(' || ch === '[') {
        left += 1;
        changed = true;
        continue;
      }
    }
    if (depth > 0 && tokens[right].kind === 'math_delim') {
      const ch = input[tokens[right].start];
      if (ch === '(' || ch === '[') {
        right -= 1;
        changed = true;
        continue;
      }
    }
  }

  return [left, right];
}

function pushMergedText(out: MathSegment[], text: string) {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.type === 'text') {
    last.value += text;
  } else {
    out.push({ type: 'text', value: text });
  }
}

/** 仅对纯文本块中明确包含白名单 LaTeX 命令/环境的片段做安全切分，中文与普通英文保留为 React 文本节点 */
function parseBareLatexChunk(
  chunk: string,
  remainingBudget: number,
): { segments: MathSegment[]; usedFormulas: number } {
  if (!chunk || remainingBudget <= 0 || !hasBareLatexTrigger(chunk)) {
    return { segments: chunk ? [{ type: 'text', value: chunk }] : [], usedFormulas: 0 };
  }

  const tokens = tokenizeBareText(chunk);
  const out: MathSegment[] = [];
  let usedFormulas = 0;
  let idx = 0;

  while (idx < tokens.length) {
    const tok = tokens[idx];

    if (tok.kind === 'latex_text') {
      pushMergedText(out, tok.textInner ?? '');
      idx += 1;
      continue;
    }

    if (!isMathCandidateToken(tok.kind)) {
      pushMergedText(out, chunk.slice(tok.start, tok.end));
      idx += 1;
      continue;
    }

    // 收集连续可构成数学表达式的区间
    const runStart = idx;
    while (idx < tokens.length && isMathCandidateToken(tokens[idx].kind)) {
      idx += 1;
    }
    const runEnd = idx - 1;
    const precededByLatexText = runStart > 0 && tokens[runStart - 1].kind === 'latex_text';
    const followedByLatexText = idx < tokens.length && tokens[idx].kind === 'latex_text';

    const [trimStart, trimEnd] = trimMathRunBounds(chunk, tokens, runStart, runEnd);
    let hasExplicit = false;
    let hasRelationOrAttach = false;
    if (trimStart <= trimEnd) {
      for (let k = trimStart; k <= trimEnd; k += 1) {
        const t = tokens[k];
        if (t.isExplicitMath) hasExplicit = true;
        if (t.kind === 'math_attach') hasRelationOrAttach = true;
        if (t.kind === 'math_op' && '=<>+-*/'.includes(chunk[t.start])) {
          hasRelationOrAttach = true;
        }
      }
    }

    const shouldTryMath =
      trimStart <= trimEnd &&
      usedFormulas < remainingBudget &&
      (hasExplicit || ((precededByLatexText || followedByLatexText) && hasRelationOrAttach));

    if (!shouldTryMath) {
      pushMergedText(out, chunk.slice(tokens[runStart].start, tokens[runEnd].end));
      continue;
    }

    const candidateText = chunk.slice(tokens[trimStart].start, tokens[trimEnd].end);
    const rendered = renderKatexSafe(candidateText, false);
    if (!rendered) {
      // 畸形裸 LaTeX 优雅回退为原样纯文本
      pushMergedText(out, chunk.slice(tokens[runStart].start, tokens[runEnd].end));
      continue;
    }

    // 保留候选区段前的原始文本/空格（若紧跟已带尾随空格的 \text{...}，避免重复叠加语法空格）
    if (trimStart > runStart) {
      const leading = chunk.slice(tokens[runStart].start, tokens[trimStart].start);
      const prevInner = precededByLatexText ? (tokens[runStart - 1].textInner ?? '') : '';
      const skipDuplicateLeadingSpace =
        precededByLatexText && /^[ \t]+$/.test(leading) && /\s$/.test(prevInner);
      if (!skipDuplicateLeadingSpace) {
        pushMergedText(out, leading);
      }
    }

    out.push({ type: 'inline', value: candidateText });
    usedFormulas += 1;

    // 保留候选区段后的原始文本/空格（若紧随中文标点开头的 \text{，略去语法分隔空格）
    if (trimEnd < runEnd) {
      const trailing = chunk.slice(tokens[trimEnd].end, tokens[runEnd].end);
      const nextInner = followedByLatexText ? (tokens[idx].textInner ?? '') : '';
      const skipSyntaxSpace =
        followedByLatexText &&
        /^[ \t]+$/.test(trailing) &&
        /^[，。；：！？、）\s]/.test(nextInner);
      if (!skipSyntaxSpace) {
        pushMergedText(out, trailing);
      }
    }
  }

  return { segments: out, usedFormulas };
}

// 旧题把换行保存成了字面量 \n。仅处理定界公式以外的正文，跳过裸公式环境、
// 命令参数和成对反斜杠；紧跟英文字母时只认明确的选项前缀，避免拆开 \neq 等命令。
function restoreProseLineBreaks(text: string): string {
  if (!text.includes('\\n')) return text;
  const lineBreak = /(?:\\r)?\\n(?=[^a-zA-Z]|[A-H](?:[.．、:：)）]|\s)|$)/y;
  let result = '';
  let cursor = 0;
  for (let i = 0; i < text.length;) {
    if (text[i] !== '\\') {
      i++;
      continue;
    }
    const environment = scanMathEnvironment(text, i);
    if (environment) {
      i = environment.end;
      continue;
    }
    lineBreak.lastIndex = i;
    const looksLikeWindowsPathSegment =
      text[i + 2] === '\\' &&
      isAsciiLetter(text.charCodeAt(i + 3)) &&
      (text[i + 4] === '.' || text[i + 4] === '\\');
    if (!looksLikeWindowsPathSegment && lineBreak.test(text)) {
      result += text.slice(cursor, i) + '\n';
      cursor = i = lineBreak.lastIndex;
      continue;
    }
    if (!isAsciiLetter(text.charCodeAt(i + 1))) {
      i += 2;
      continue;
    }
    i++;
    while (isAsciiLetter(text.charCodeAt(i))) i++;
    while (text[i] === ' ' || text[i] === '\t') i++;
    while (text[i] === '{') {
      const end = scanBalancedBraces(text, i);
      if (end === -1) break;
      i = end;
    }
  }
  return result + text.slice(cursor);
}

/** 将含 $$...$$、$...$、\[...\]、\(...\) 以及（默认开启的）明确白名单裸 LaTeX 文本安全切分为纯文本与公式片段 */
export function parseMathSegments(
  input: string,
  options?: { allowBareLatex?: boolean },
): MathSegment[] {
  if (!input) return [];
  if (input.length > MAX_TOTAL_CHARS) {
    return [{ type: 'text', value: input }];
  }
  const allowBareLatex = options?.allowBareLatex ?? true;
  const pattern = /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$(?:\\.|[^$\\\n])+\$)/g;
  const out: MathSegment[] = [];
  let cursor = 0;
  let formulaCount = 0;

  const appendPlainChunk = (plain: string) => {
    if (!plain) return;
    plain = restoreProseLineBreaks(plain);
    if (!allowBareLatex || formulaCount >= MAX_FORMULAS_PER_BLOCK) {
      pushMergedText(out, plain);
      return;
    }
    const bare = parseBareLatexChunk(plain, MAX_FORMULAS_PER_BLOCK - formulaCount);
    formulaCount += bare.usedFormulas;
    for (const seg of bare.segments) {
      if (seg.type === 'text') pushMergedText(out, seg.value);
      else out.push(seg);
    }
  };

  for (const match of input.matchAll(pattern)) {
    const idx = match.index ?? 0;
    if (idx > cursor) {
      appendPlainChunk(input.slice(cursor, idx));
    }
    const token = match[0];
    if (formulaCount >= MAX_FORMULAS_PER_BLOCK) {
      pushMergedText(out, token);
      cursor = idx + token.length;
      continue;
    }
    formulaCount += 1;
    if (token.startsWith('$$') && token.endsWith('$$')) {
      out.push({ type: 'block', value: token.slice(2, -2).trim() });
    } else if (token.startsWith('\\[') && token.endsWith('\\]')) {
      out.push({ type: 'block', value: token.slice(2, -2).trim() });
    } else if (token.startsWith('\\(') && token.endsWith('\\)')) {
      out.push({ type: 'inline', value: token.slice(2, -2).trim() });
    } else {
      out.push({ type: 'inline', value: token.slice(1, -1).trim() });
    }
    cursor = idx + token.length;
  }

  if (cursor < input.length) {
    appendPlainChunk(input.slice(cursor));
  }
  return out;
}

function renderKatexSafe(tex: string, displayMode: boolean): string | null {
  if (!tex || tex.length > MAX_SINGLE_FORMULA_CHARS) return null;
  const key = (displayMode ? 'B:' : 'I:') + tex;
  if (katexCache.has(key)) {
    const cached = katexCache.get(key) ?? null;
    katexCache.delete(key);
    katexCache.set(key, cached);
    return cached;
  }
  let html: string | null = null;
  try {
    html = katex.renderToString(tex, {
      displayMode,
      throwOnError: true,
      strict: false,
      trust: false,
      maxExpand: 200,
      maxSize: 12,
    });
  } catch {
    html = null;
  }
  if (katexCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = katexCache.keys().next().value;
    if (oldest !== undefined) katexCache.delete(oldest);
  }
  katexCache.set(key, html);
  return html;
}

const SUMMARY_SYMBOL_MAP: Record<string, string> = {
  times: '×',
  div: '÷',
  cdot: '·',
  cdots: '…',
  ldots: '…',
  pm: '±',
  mp: '∓',
  leq: '≤',
  le: '≤',
  geq: '≥',
  ge: '≥',
  neq: '≠',
  ne: '≠',
  approx: '≈',
  equiv: '≡',
  sim: '~',
  simeq: '≃',
  cong: '≅',
  propto: '∝',
  angle: '∠',
  measuredangle: '∠',
  triangle: '△',
  bigtriangleup: '△',
  odot: '⊙',
  perp: '⊥',
  parallel: '∥',
  circ: '°',
  degree: '°',
  infty: '∞',
  partial: '∂',
  nabla: '∇',
  sum: '∑',
  prod: '∏',
  int: '∫',
  to: '→',
  rightarrow: '→',
  leftarrow: '←',
  leftrightarrow: '↔',
  Rightarrow: '⇒',
  implies: '⇒',
  Leftarrow: '⇐',
  Leftrightarrow: '⇔',
  iff: '⇔',
  in: '∈',
  notin: '∉',
  subset: '⊂',
  subseteq: '⊆',
  supset: '⊃',
  supseteq: '⊇',
  cup: '∪',
  cap: '∩',
  emptyset: '∅',
  varnothing: '∅',
  forall: '∀',
  exists: '∃',
  because: '∵',
  therefore: '∴',
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  epsilon: 'ε',
  varepsilon: 'ε',
  zeta: 'ζ',
  eta: 'η',
  theta: 'θ',
  vartheta: 'θ',
  iota: 'ι',
  kappa: 'κ',
  lambda: 'λ',
  mu: 'μ',
  nu: 'ν',
  xi: 'ξ',
  pi: 'π',
  varpi: 'π',
  rho: 'ρ',
  sigma: 'σ',
  tau: 'τ',
  upsilon: 'υ',
  phi: 'φ',
  varphi: 'φ',
  chi: 'χ',
  psi: 'ψ',
  omega: 'ω',
  Gamma: 'Γ',
  Delta: 'Δ',
  Theta: 'Θ',
  Lambda: 'Λ',
  Xi: 'Ξ',
  Pi: 'Π',
  Sigma: 'Σ',
  Phi: 'Φ',
  Psi: 'Ψ',
  Omega: 'Ω',
};

const SUMMARY_UNWRAP_COMMANDS = new Set([
  'text',
  'textrm',
  'textbf',
  'textit',
  'mathrm',
  'mathbf',
  'mathbb',
  'mathcal',
  'mathfrak',
  'mathsf',
  'mathtt',
  'boldsymbol',
  'bm',
  'operatorname',
  'overline',
  'underline',
  'vec',
  'overrightarrow',
  'overleftarrow',
  'widehat',
  'widetilde',
  'hat',
  'bar',
  'tilde',
  'boxed',
]);

const SUMMARY_PLAIN_FUNCTIONS = new Set([
  'sin',
  'cos',
  'tan',
  'cot',
  'sec',
  'csc',
  'arcsin',
  'arccos',
  'arctan',
  'sinh',
  'cosh',
  'tanh',
  'log',
  'ln',
  'lg',
  'exp',
  'lim',
  'max',
  'min',
  'sup',
  'inf',
  'gcd',
  'lcm',
  'mod',
]);

const SUPERSCRIPT_MAP: Record<string, string> = {
  '0': '⁰',
  '1': '¹',
  '2': '²',
  '3': '³',
  '4': '⁴',
  '5': '⁵',
  '6': '⁶',
  '7': '⁷',
  '8': '⁸',
  '9': '⁹',
  '+': '⁺',
  '-': '⁻',
  '(': '⁽',
  ')': '⁾',
  n: 'ⁿ',
  i: 'ⁱ',
};

const SUBSCRIPT_MAP: Record<string, string> = {
  '0': '₀',
  '1': '₁',
  '2': '₂',
  '3': '₃',
  '4': '₄',
  '5': '₅',
  '6': '₆',
  '7': '₇',
  '8': '₈',
  '9': '₉',
  '+': '₊',
  '-': '₋',
  '(': '₍',
  ')': '₎',
  a: 'ₐ',
  e: 'ₑ',
  i: 'ᵢ',
  j: 'ⱼ',
  k: 'ₖ',
  m: 'ₘ',
  n: 'ₙ',
  x: 'ₓ',
};

function mapChars(str: string, table: Record<string, string>): string | null {
  if (!str) return null;
  let out = '';
  for (const ch of str) {
    const mapped = table[ch];
    if (!mapped) return null;
    out += mapped;
  }
  return out;
}

function needsFractionParens(expr: string): boolean {
  const s = expr.trim();
  if (!s) return false;
  let depth = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (depth === 0 && ' +-=×÷/,:;'.includes(ch)) {
      return true;
    }
  }
  return false;
}

function formatSummaryFragment(input: string, inMathMode: boolean, depth = 0): string {
  if (!input || depth > MAX_SUMMARY_DEPTH) return input;
  let out = '';
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i];

    if (!inMathMode && (input.startsWith('http://', i) || input.startsWith('https://', i))) {
      let j = i + 7;
      while (j < len && !/[\s\u4e00-\u9fff，。；：！？（）【】《》]/.test(input[j])) j += 1;
      out += input.slice(i, j);
      i = j;
      continue;
    }

    if (ch === '\\') {
      // 环境 \begin{...}...\end{...}
      const env = scanMathEnvironment(input, i);
      if (env) {
        const innerStart = input.indexOf('}', i + 7) + 1;
        const innerEnd = input.lastIndexOf('\\end{', env.end);
        const body = input.slice(innerStart, innerEnd);
        const formattedBody = formatSummaryFragment(body, true, depth + 1)
          .replace(/\s*&\s*/g, ' ')
          .trim();
        out += env.envName.includes('cases') ? `{ ${formattedBody} }` : formattedBody;
        i = env.end;
        continue;
      }

      // 换行 \\
      if (i + 1 < len && input[i + 1] === '\\') {
        out = out.replace(/[,，;； \t]+$/, '') + '; ';
        i += 2;
        continue;
      }

      // 转义符号
      if (i + 1 < len && '{},;:!%&_# '.includes(input[i + 1])) {
        const nextCh = input[i + 1];
        if (',;:! '.includes(nextCh)) out += ' ';
        else out += nextCh;
        i += 2;
        continue;
      }

      // 控制序列 \cmd
      let j = i + 1;
      while (j < len && isAsciiLetter(input.charCodeAt(j))) j += 1;
      if (j > i + 1) {
        const cmd = input.slice(i + 1, j);

        // 分式（兼容 \frac{a}{b} 与 \frac32 / \frac{a}2 等简写）
        if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac' || cmd === 'cfrac') {
          const readArg = (start: number): { raw: string; end: number } | null => {
            let p = start;
            while (p < len && input[p] === ' ') p += 1;
            if (p >= len) return null;
            const braceEnd = scanBalancedBraces(input, p);
            if (braceEnd !== -1) {
              return { raw: input.slice(p + 1, braceEnd - 1), end: braceEnd };
            }
            const code = input.charCodeAt(p);
            if (isAsciiDigit(code) || isAsciiLetter(code)) {
              return { raw: input[p], end: p + 1 };
            }
            return null;
          };
          const arg1 = readArg(j);
          const arg2 = arg1 ? readArg(arg1.end) : null;
          if (arg1 && arg2) {
            const num = formatSummaryFragment(arg1.raw, true, depth + 1).trim();
            const den = formatSummaryFragment(arg2.raw, true, depth + 1).trim();
            const numStr = needsFractionParens(num) ? `(${num})` : num;
            const denStr = needsFractionParens(den) ? `(${den})` : den;
            out += `${numStr}/${denStr}`;
            i = arg2.end;
            continue;
          }
        }

        // 根式（兼容 \sqrt{x} 与 \sqrt 2 等简写）
        if (cmd === 'sqrt') {
          let pos = j;
          let rootIdx = '';
          if (pos < len && input[pos] === '[') {
            const optEnd = scanOptionalBracket(input, pos);
            if (optEnd !== -1) {
              rootIdx = formatSummaryFragment(input.slice(pos + 1, optEnd - 1), true, depth + 1).trim();
              pos = optEnd;
            }
          }
          while (pos < len && input[pos] === ' ') pos += 1;
          const endBrace = scanBalancedBraces(input, pos);
          if (endBrace !== -1) {
            const inner = formatSummaryFragment(input.slice(pos + 1, endBrace - 1), true, depth + 1).trim();
            if (rootIdx === '3') out += `∛(${inner})`;
            else if (rootIdx) out += `${rootIdx}√(${inner})`;
            else out += `√(${inner})`;
            i = endBrace;
            continue;
          }
          if (pos < len && (isAsciiDigit(input.charCodeAt(pos)) || isAsciiLetter(input.charCodeAt(pos)))) {
            const inner = input[pos];
            if (rootIdx === '3') out += `∛${inner}`;
            else if (rootIdx) out += `${rootIdx}√${inner}`;
            else out += `√${inner}`;
            i = pos + 1;
            continue;
          }
        }

        // 剥离包裹型命令（\text{...}、\overline{...} 等）
        if (SUMMARY_UNWRAP_COMMANDS.has(cmd)) {
          let pos = j;
          while (pos < len && input[pos] === ' ') pos += 1;
          const endBrace = scanBalancedBraces(input, pos);
          if (endBrace !== -1) {
            const inner = input.slice(pos + 1, endBrace - 1);
            out += cmd === 'text' || cmd === 'textrm' || cmd === 'textbf' || cmd === 'textit'
              ? inner
              : formatSummaryFragment(inner, true, depth + 1);
            i = endBrace;
            continue;
          }
        }

        // 尺寸定界符命令（\left( -> (）
        if (DELIMITER_SIZING_COMMANDS.has(cmd)) {
          let pos = j;
          while (pos < len && input[pos] === ' ') pos += 1;
          if (pos < len && input[pos] === '.') {
            i = pos + 1;
            continue;
          }
          i = pos;
          continue;
        }

        if (cmd === 'quad' || cmd === 'qquad') {
          out += ' ';
          i = j;
          continue;
        }

        if (cmd in SUMMARY_SYMBOL_MAP) {
          out += SUMMARY_SYMBOL_MAP[cmd];
          // 对 \triangle ABC、\angle A、\odot O 紧跟大写字母的语法分隔空格做紧凑排版
          if (
            (cmd === 'triangle' || cmd === 'bigtriangleup' || cmd === 'angle' || cmd === 'measuredangle' || cmd === 'odot') &&
            j + 1 < len &&
            input[j] === ' ' &&
            isAsciiUpper(input.charCodeAt(j + 1))
          ) {
            i = j + 1;
          } else {
            i = j;
          }
          continue;
        }

        if (SUMMARY_PLAIN_FUNCTIONS.has(cmd)) {
          out += cmd;
          i = j;
          continue;
        }

        // 未命中已知摘要命令：原样保留，避免破坏普通路径或文本
        out += input.slice(i, j);
        i = j;
        continue;
      }

      out += ch;
      i += 1;
      continue;
    }

    // 上标处理（^\circ / ^{...} / ^2 等）
    if (ch === '^' && i + 1 < len) {
      if (input.startsWith('\\circ', i + 1)) {
        out += '°';
        i += 6;
        continue;
      }
      if (input.startsWith('\\degree', i + 1)) {
        out += '°';
        i += 8;
        continue;
      }
      if (input[i + 1] === '{') {
        const endBrace = scanBalancedBraces(input, i + 1);
        if (endBrace !== -1) {
          const innerRaw = input.slice(i + 2, endBrace - 1).trim();
          if (innerRaw === '\\circ' || innerRaw === '\\degree') {
            out += '°';
          } else {
            const inner = formatSummaryFragment(innerRaw, true, depth + 1).trim();
            const sup = mapChars(inner, SUPERSCRIPT_MAP);
            out += sup ?? `^(${inner})`;
          }
          i = endBrace;
          continue;
        }
      } else {
        const nextCh = input[i + 1];
        if (nextCh in SUPERSCRIPT_MAP && (inMathMode || isAsciiDigit(nextCh.charCodeAt(0)))) {
          out += SUPERSCRIPT_MAP[nextCh];
          i += 2;
          continue;
        }
      }
    }

    // 下标处理（避免误伤 user_id 等普通蛇形命名：仅在数学定界符内或后接大括号/数字时转换）
    if (ch === '_' && i + 1 < len) {
      if (input[i + 1] === '{') {
        const endBrace = scanBalancedBraces(input, i + 1);
        if (endBrace !== -1) {
          const inner = formatSummaryFragment(input.slice(i + 2, endBrace - 1), true, depth + 1).trim();
          const sub = mapChars(inner, SUBSCRIPT_MAP);
          out += sub ?? `_${inner}`;
          i = endBrace;
          continue;
        }
      } else if (inMathMode && input[i + 1] in SUBSCRIPT_MAP) {
        out += SUBSCRIPT_MAP[input[i + 1]];
        i += 2;
        continue;
      } else if (!inMathMode && isAsciiDigit(input.charCodeAt(i + 1))) {
        const prevCode = i > 0 ? input.charCodeAt(i - 1) : 0;
        if (isAsciiLetter(prevCode)) {
          out += SUBSCRIPT_MAP[input[i + 1]];
          i += 2;
          continue;
        }
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * 轻量纯函数：将含 `$...$` / `\(...\)` / `\[...\]` / 裸 LaTeX 的题干转为可读 Unicode 摘要。
 * 专用于错题左栏等大列表预览，零 KaTeX DOM、零缓存抖动，完美适配 `line-clamp-2`。
 */
export function formatMathSummaryText(raw: string | null | undefined): string {
  if (!raw) return '';
  const source = raw.length > MAX_TOTAL_CHARS ? raw.slice(0, MAX_TOTAL_CHARS) : raw;
  const pattern = /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$(?:\\.|[^$\\\n])+\$)/g;

  let result = '';
  let cursor = 0;

  for (const match of source.matchAll(pattern)) {
    const idx = match.index ?? 0;
    if (idx > cursor) {
      result += formatSummaryFragment(restoreProseLineBreaks(source.slice(cursor, idx)), false, 0);
    }
    const token = match[0];
    const inner =
      (token.startsWith('$$') && token.endsWith('$$')) ||
      (token.startsWith('\\[') && token.endsWith('\\]')) ||
      (token.startsWith('\\(') && token.endsWith('\\)'))
        ? token.slice(2, -2)
        : token.slice(1, -1);
    result += formatSummaryFragment(inner.trim(), true, 0);
    cursor = idx + token.length;
  }

  if (cursor < source.length) {
    result += formatSummaryFragment(restoreProseLineBreaks(source.slice(cursor)), false, 0);
  }

  return result.replace(/\s+/g, ' ').trim();
}

export function MathText({
  text,
  className,
  emptyFallback = '—',
  allowBareLatex = true,
}: {
  text: string | null | undefined;
  className?: string;
  emptyFallback?: string;
  allowBareLatex?: boolean;
}) {
  const segments = useMemo(
    () => parseMathSegments(text ?? '', { allowBareLatex }),
    [text, allowBareLatex],
  );

  if (!text || !text.trim()) {
    return <span className={cn('text-[var(--ink-muted)]', className)}>{emptyFallback}</span>;
  }

  return (
    <span className={cn('math-text whitespace-pre-wrap', className)}>
      {segments.map((seg, i) => {
        if (seg.type === 'text') {
          return <React.Fragment key={i}>{seg.value}</React.Fragment>;
        }
        const html = renderKatexSafe(seg.value, seg.type === 'block');
        if (!html) {
          return (
            <code
              key={i}
              className="rounded bg-[var(--bg-subtle)] px-1 py-0.5 font-mono-data text-[12px] text-[var(--ink-secondary)]"
            >
              {seg.type === 'block' ? `$$${seg.value}$$` : `$${seg.value}$`}
            </code>
          );
        }
        if (seg.type === 'block') {
          return <span key={i} className="block" dangerouslySetInnerHTML={{ __html: html }} />;
        }
        return <span key={i} dangerouslySetInnerHTML={{ __html: html }} />;
      })}
    </span>
  );
}
