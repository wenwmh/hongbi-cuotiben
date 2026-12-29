import ts from 'typescript';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { productionFiles } from './source-files.mjs';

const warmClass = /\bbg-(?:amber|yellow|orange|stone|rose|red)-[\w-]*/g;
const hex = /#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})(?![\da-f])/gi;
const legacyColor = /#(?:16324f|0f253b|f6f8fb|f7f9fc|eaf0f7|1d4ed8|f1f5fa|486b90)(?:[\da-f]{2})?(?![\da-f])/gi;
const fontSize = /\btext-\[(\d*\.?\d+)px\]|(?<![\w-])font-size\s*:\s*(\d*\.?\d+)px\b/gi;
const ledger = '.arch-guard-ratchet.json';
const sealFiles = new Set(['apps/web/src/components/BrandLockup.tsx', 'apps/web/src/features/admin/AdminShell.tsx']);
const jargon = /独立题池|已入池|未入池|Prompt\s*模板|Token\s*(?:账单|用量|消耗)|模型\s*ID\b|像素分辨率/gi;
const teacherScreens = /\/features\/(?:batches\/(?:(?:BatchesPage|SubmissionGradePage|TeacherTaskActionBar|TeacherAttentionSummary)\.tsx$|(?:desk|grader)\/)|papers\/(?:PaperEditorPage\.tsx$|editor\/)|paper-builder\/)/;
const sourceTerms = /\b(?:LaTeX|Rubric|TikZ|SceneGraph)\b|\bSVG\s*(?:矢量)?源码/gi;
const displayProps = new Set([
  'label', 'title', 'placeholder', 'aria-label', 'aria-description', 'alt', 'description',
  'helperText', 'children', 'text', 'tooltip', 'hint', 'message', 'emptyStemFallback',
  'subtitle', 'backLabel', 'cancelLabel', 'confirmLabel', 'options',
]);
const technicalPages = /\/(?:features\/admin\/|Admin[A-Z]|EngineFormModal\.)/;
const mathFiles = /\/(?:math|latex|katex)\/|\/(?:MathText|MathFormula|KaTeX)\.tsx?$/i;
const mathContent = /^(?:stem|stemLatex|latex|formula|math|questionText|answerLatex|solutionLatex)$/i;
const inlineMath = /\$\$[\s\S]*?\$\$|\$[^$\n]+\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g;
const verdictColors = new Set(['#fdf3f2', '#faf4ef', '#a83a2a', '#9a4d18', '#1e6b4b', '#eff6f2']);

const neutralSurfaces = new Set(['--bg-canvas', '--bg-subtle', '--bg-hover', '--bg-surface', '--bg-sidebar']);

function allowedColor(color, neutralOnly = false) {
  const rgb = color.length <= 5
    ? color.slice(1, 4).split('').map(digit => digit + digit)
    : color.slice(1, 7).match(/../g);
  const [red, green, blue] = rgb.map(channel => Number.parseInt(channel, 16));
  const neutral = Math.abs(red - blue) <= 2 && Math.abs(red - green) <= 2 && Math.abs(green - blue) <= 2;
  return neutral || (!neutralOnly && red <= green && green <= blue);
}

function validSurface(surface, value, tokens) {
  const resolving = new Set([surface]);
  const verified = new Set();
  function valid(candidate) {
    if (/^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(candidate)) {
      // §2.2 allows this three-step tint only on the hover surface.
      if (surface === '--bg-hover' && candidate.toLowerCase() === '#ecece9') return true;
      return allowedColor(candidate, neutralSurfaces.has(surface));
    }
    const name = /^var\(\s*(--[\w-]+)\s*\)$/.exec(candidate)?.[1];
    if (!name || resolving.has(name) || !tokens.has(name)) return false;
    if (verified.has(name)) return true;
    resolving.add(name);
    const allowed = tokens.get(name).every(valid);
    resolving.delete(name);
    if (allowed) verified.add(name);
    return allowed;
  }
  return valid(value);
}

function mask(value) {
  return value.replace(/[^\n]/g, ' ');
}

function attribute(element, name) {
  const attr = element.attributes.properties.find(prop => ts.isJsxAttribute(prop) && prop.name.text === name);
  if (!attr) return;
  if (!attr.initializer) return true;
  return ts.isJsxExpression(attr.initializer) ? attr.initializer.expression : attr.initializer;
}

// Only unconditional class tokens count. A responsive or conditional 'hidden' can still expose the input.
function classes(value) {
  if (!value || value === true) return [];
  if (ts.isStringLiteralLike(value)) return value.text.split(/\s+/);
  if (ts.isTemplateExpression(value)) {
    return [value.head.text, ...value.templateSpans.map(span => span.literal.text)].join('#').split(/\s+/);
  }
  if (ts.isCallExpression(value) && ts.isIdentifier(value.expression) && /^(cn|clsx|classNames)$/.test(value.expression.text)) {
    return value.arguments.flatMap(classes);
  }
  return [];
}

function exposedFileInput(element) {
  const type = attribute(element, 'type');
  if (!type || !ts.isStringLiteralLike(type) || type.text.toLowerCase() !== 'file') return false;
  const hidden = attribute(element, 'hidden');
  if (hidden === true || hidden?.kind === ts.SyntaxKind.TrueKeyword) return false;
  return !classes(attribute(element, 'className')).some(name => name === 'sr-only' || name === 'hidden');
}

function rendersMark(child) {
  const value = ts.isJsxExpression(child) && child.expression;
  return value && ts.isPropertyAccessExpression(value) && value.name.text === 'mark' &&
    ts.isIdentifier(value.expression) && value.expression.text === 'brand';
}

// Follow only values that reach the rendered text, never conditions, property keys or callbacks.
function renderedStrings(value, check) {
  if (!value) return;
  if (ts.isStringLiteralLike(value) || ts.isJsxText(value)) {
    check(value);
  } else if (ts.isJsxExpression(value) || ts.isParenthesizedExpression(value) || ts.isAsExpression(value)) {
    renderedStrings(value.expression, check);
  } else if (ts.isArrayLiteralExpression(value)) {
    for (const option of value.elements) renderedStrings(option, check);
  } else if (ts.isObjectLiteralExpression(value)) {
    for (const prop of value.properties) {
      if (ts.isPropertyAssignment(prop) && displayProps.has(prop.name.text)) {
        renderedStrings(prop.initializer, check);
      }
    }
  } else if (ts.isTemplateExpression(value)) {
    check(value.head);
    for (const span of value.templateSpans) {
      renderedStrings(span.expression, check);
      check(span.literal);
    }
  } else if (ts.isConditionalExpression(value)) {
    renderedStrings(value.whenTrue, check);
    renderedStrings(value.whenFalse, check);
  } else if (ts.isBinaryExpression(value)) {
    const op = value.operatorToken.kind;
    if ([ts.SyntaxKind.PlusToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(op)) {
      renderedStrings(value.left, check);
      renderedStrings(value.right, check);
    } else if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      renderedStrings(value.right, check);
    }
  }
}

function scan(path, source, limit) {
  const errors = [];
  const smallText = [];
  const checkCopy = !technicalPages.test(path) && !mathFiles.test(path);
  function report(offset, message) {
    const line = source.slice(0, offset).split('\n').length;
    errors.push(path + ':' + line + ': ' + message);
  }

  function checkBackground(value, offset) {
    for (const match of value.matchAll(hex)) {
      const color = match[0].toLowerCase();
      if (allowedColor(color) || verdictColors.has(color)) continue;
      report(offset + match.index, '暖色背景 ' + color + '，请使用 DESIGN.md 语义令牌');
    }
  }

  function checkStyles(text, offset) {
    for (const match of text.matchAll(warmClass)) {
      report(offset + match.index, match[0] + ' 请改用 bg-[var(--bg-*)] 或 --verdict-*');
    }
    const backgrounds = /\bbg-\[([^\]]+)\]|(?:^|[\s{;])background(?:-color)?\s*:\s*([^;}]+)/gi;
    for (const match of text.matchAll(backgrounds)) {
      const value = match[1] ?? match[2];
      checkBackground(value, offset + match.index + match[0].indexOf(value));
    }
  }

  function checkDesign(text, offset) {
    for (const match of text.matchAll(legacyColor)) {
      report(offset + match.index, '旧冷蓝色 ' + match[0] + '，请使用 tokens.css 语义令牌');
    }
    for (const match of text.matchAll(fontSize)) {
      if (Number(match[1] ?? match[2]) < 12) smallText.push(offset + match.index);
    }
  }

  function finish() {
    if (smallText.length > limit) {
      report(smallText[limit], '小于 12px 的字号共 ' + smallText.length + ' 处，上限 ' + limit +
        '。请使用 text-[12px] 或 var(--type-meta-size) 及以上字号，若已减少存量数量可同步下调 ' + ledger);
    }
    return { errors, count: smallText.length };
  }

  if (path.endsWith('.css')) {
    const css = source.replace(/\/\*[\s\S]*?\*\//g, mask);
    const declarations = [...css.matchAll(/(--[\w-]+)\s*:\s*([^;{}]*)/g)];
    // A declaration in another selector cannot override an unsafe alias for all scopes.
    const tokens = new Map();
    for (const [, name, value] of declarations) {
      if (!tokens.has(name)) tokens.set(name, []);
      tokens.get(name).push(value.trim());
    }
    for (const match of declarations) {
      const [, name, value] = match;
      if (!name.startsWith('--bg-')) continue;
      if (!validSurface(name, value.trim(), tokens)) {
        report(match.index, name + ' 应解析为不透明中性底色，请检查色差、未知变量或循环引用');
      }
    }
    checkStyles(css, 0);
    checkDesign(css, 0);
    return finish();
  }

  // Inspect JSX and literals, never comments, identifiers or regular expressions.
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
  let foundSeal = false;
  const guardTeacher = teacherScreens.test(path) && !technicalPages.test(path) && !path.includes('/advanced/');
  function checkTeacherText(node) {
    const offset = ts.isJsxText(node) ? node.pos : node.getStart(file) + 1;
    for (const match of node.text.matchAll(sourceTerms)) {
      report(offset + match.index, '教师界面请使用教学用语，将「' + match[0] + '」移入高级抽屉');
    }
  }
  function visit(node, background = false, skipCopy = false, formula = false, advanced = false) {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const element = ts.isJsxElement(node) ? node.openingElement : node;
      const tag = element.tagName.getText(file);
      const scope = attribute(element, 'data-arch-scope');
      advanced ||= scope?.text === 'advanced-drawer' && ts.isStringLiteralLike(scope);
      if (guardTeacher && !advanced) {
        for (const prop of element.attributes.properties) {
          if (ts.isJsxAttribute(prop) && displayProps.has(prop.name.text)) {
            renderedStrings(prop.initializer, checkTeacherText);
          }
        }
      }
      formula = /^(?:MathText|KaTeX|Formula|MathJax)$/.test(tag);
      skipCopy ||= formula;
      if ((tag === 'input' || tag === 'Input') && exposedFileInput(element)) {
        report(element.getStart(file), '请用隐藏 <input type="file" className="sr-only"> 搭配中文 <label> 或按钮触发，避免暴露浏览器原生英文文件框');
      }
      if (sealFiles.has(path) && ts.isJsxElement(node) && node.children.some(rendersMark)) {
        foundSeal = true;
        const tokens = classes(attribute(element, 'className'));
        if (!tokens.includes('bg-[var(--brand-seal)]') || tokens.some(name => name.endsWith('bg-[var(--brand)]'))) {
          report(element.getStart(file), '品牌方章背景必须使用 bg-[var(--brand-seal)]');
        }
      }
    }
    if (ts.isPropertyAssignment(node) || ts.isJsxAttribute(node) || ts.isVariableDeclaration(node)) {
      const key = node.name.getText(file).replace(/['"]/g, '');
      skipCopy ||= mathContent.test(key);
      formula = mathContent.test(key) || (formula && !/^(?:className|style|fill|stroke|color|background|backgroundColor)$/.test(key));
      background = /^(?:background|backgroundColor|background-color)$/.test(key);
    }
    const jsx = ts.isJsxText(node);
    if (jsx || ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      const offset = jsx ? node.pos : node.getStart(file) + 1;
      if (!jsx) checkStyles(node.text, offset);
      if (background) checkBackground(node.text, offset);
      const text = node.text.replace(inlineMath, mask);
      if (!jsx && !formula) checkDesign(text, offset);
      if (checkCopy && !skipCopy) {
        for (const match of text.matchAll(jargon)) {
          report(offset + match.index, '日常界面请使用教学用语，移除「' + match[0] + '」');
        }
      }
    }
    if (guardTeacher && !advanced && (ts.isJsxElement(node) || ts.isJsxFragment(node))) {
      for (const child of node.children) renderedStrings(child, checkTeacherText);
    }
    ts.forEachChild(node, child => visit(child, background, skipCopy, formula, advanced));
  }
  visit(file);
  if (sealFiles.has(path) && !foundSeal) report(0, '缺少使用 var(--brand-seal) 的品牌方章 brand.mark');
  return finish();
}

export function inspect(path, source, limit = 0) {
  return scan(path, source, limit).errors;
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

function fontLimits(revision) {
  const limits = JSON.parse(readFileSync(ledger, 'utf8'));
  const base = revision && git('rev-parse', '--verify', '--end-of-options', revision + '^{commit}').trim();
  const paths = base && new Set(git('ls-tree', '-rz', '--name-only', base, 'apps/web/src').split('\0'));
  for (const [path, limit] of Object.entries(limits)) {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error(ledger + ' 无效上限：' + path);
    // Compare with the actual base tree even if a PR raises the ledger or a previous reduction wasn't recorded.
    if (base) {
      const previous = paths.has(path) ? scan(path, git('show', base + ':' + path), Infinity).count : 0;
      limits[path] = Math.min(limit, previous);
    }
  }
  return limits;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { base: { type: 'string' } } });
  const limits = fontLimits(values.base ?? process.env.BASE_REV);
  const errors = [];
  for (const { path, source } of productionFiles('apps/web/src')) {
    if (/\.(?:tsx?|css)$/.test(path)) errors.push(...inspect(path, source, limits[path] ?? 0));
  }
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('DESIGN.md and UX checks passed.');
  }
}
