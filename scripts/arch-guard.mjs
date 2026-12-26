import ts from 'typescript';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { productionFiles } from './source-files.mjs';

const warmClass = /\bbg-(?:amber|yellow|orange|stone|rose|red)-[\w-]*/g;
const hex = /#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})(?![\da-f])/gi;
const jargon = /独立题池|已入池|未入池|Prompt\s*模板|Token\s*(?:账单|用量|消耗)|模型\s*ID\b|像素分辨率/gi;
const technicalPages = /\/(?:features\/admin\/|Admin[A-Z]|EngineFormModal\.)/;
const mathFiles = /\/(?:math|latex|katex)\/|\/(?:MathText|MathFormula|KaTeX)\.tsx?$/i;
const mathContent = /^(?:stem|stemLatex|latex|formula|math|questionText|answerLatex|solutionLatex)$/i;
const inlineMath = /\$\$[\s\S]*?\$\$|\$[^$\n]+\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g;
const verdictColors = new Set(['#fdf3f2', '#faf4ef', '#a83a2a', '#9a4d18', '#1e6b4b', '#eff6f2']);

function cold(color) {
  const rgb = color.length <= 5
    ? color.slice(1, 4).split('').map(digit => digit + digit)
    : color.slice(1, 7).match(/../g);
  const [red, green, blue] = rgb.map(channel => Number.parseInt(channel, 16));
  return red <= green && green <= blue;
}

function mask(value) {
  return value.replace(/[^\n]/g, ' ');
}

export function inspect(path, source) {
  const errors = [];
  const checkCopy = !technicalPages.test(path) && !mathFiles.test(path);
  function report(offset, message) {
    const line = source.slice(0, offset).split('\n').length;
    errors.push(path + ':' + line + ': ' + message);
  }

  function checkBackground(value, offset) {
    for (const match of value.matchAll(hex)) {
      const color = match[0].toLowerCase();
      if (cold(color) || verdictColors.has(color)) continue;
      // Existing invalid-corner marker in the scan overlay.
      if (path === 'apps/web/src/components/ScanDocumentModal.tsx' && color === '#c93b2b') continue;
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

  if (path.endsWith('.css')) {
    const css = source.replace(/\/\*[\s\S]*?\*\//g, mask);
    // Canvas tokens must be independently verifiable. Verdict and ink tokens
    // are separate palettes, including the deliberate red and review tints.
    for (const match of css.matchAll(/(--bg-[\w-]+)\s*:\s*([^;}]+)/g)) {
      const value = match[2].trim();
      if (!/^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(value) || !cold(value)) {
        report(match.index, match[1] + ' 应为不透明冷瓷底色 (R <= G <= B)');
      }
    }
    checkStyles(css, 0);
    return errors;
  }

  // Inspect JSX and literals, never comments, identifiers or regular expressions.
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
  function visit(node, background = false, skipCopy = false) {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const element = ts.isJsxElement(node) ? node.openingElement : node;
      skipCopy ||= /^(?:MathText|KaTeX|Formula|MathJax)$/.test(element.tagName.getText(file));
    }
    if (ts.isPropertyAssignment(node) || ts.isJsxAttribute(node) || ts.isVariableDeclaration(node)) {
      const key = node.name.getText(file).replace(/['"]/g, '');
      skipCopy ||= mathContent.test(key);
      background = /^(?:background|backgroundColor|background-color)$/.test(key);
    }
    const jsx = ts.isJsxText(node);
    if (jsx || ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      const offset = jsx ? node.pos : node.getStart(file) + 1;
      if (!jsx) checkStyles(node.text, offset);
      if (background) checkBackground(node.text, offset);
      if (checkCopy && !skipCopy) {
        const text = node.text.replace(inlineMath, mask);
        for (const match of text.matchAll(jargon)) {
          report(offset + match.index, '日常界面请使用教学用语，移除「' + match[0] + '」');
        }
      }
    }
    ts.forEachChild(node, child => visit(child, background, skipCopy));
  }
  visit(file);
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errors = [];
  for (const { path, source } of productionFiles('apps/web/src')) {
    errors.push(...inspect(path, source));
  }
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('DESIGN.md background and UI copy checks passed.');
  }
}
