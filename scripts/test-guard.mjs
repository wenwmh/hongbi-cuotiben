import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ledger = '.test-legacy-ratchet.json';
const testPath = /(?:\.test\.tsx?|_test\.(?:go|py)|(?:^|\/)test_[^/]*\.py)$/;

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

function readPolicy() {
  const policy = JSON.parse(readFileSync('.test-policy.json', 'utf8'));
  if (policy.schemaVersion !== 1 || policy.policyVersion !== '1.0.0' || !Array.isArray(policy.entries)) {
    throw new Error('Invalid .test-policy.json version or entries');
  }
  const ids = new Map();
  for (const entry of policy.entries) {
    const { id, kind, origin } = entry;
    const validOrigin = (kind === 'regression' && ['prod', 'real_e2e'].includes(origin))
      || (kind === 'invariant' && origin === 'core_contract');
    const facts = [id, entry.ref, entry.repro, entry.expected];
    if (!validOrigin || !facts.every(value => typeof value === 'string' && value.trim())
        || !/^HB-[A-Z0-9]+(?:-[A-Z0-9]+)*$/.test(id) || ids.has(id)) {
      throw new Error('Invalid or duplicate test policy entry: ' + id);
    }
    ids.set(id, kind);
  }
  return ids;
}

function tokenPattern(path) {
  if (path.endsWith('.py')) {
    return /#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g;
  }
  if (path.endsWith('.go')) {
    // A backslash never escapes the closing backtick of a Go raw string.
    return /\/\/[^\n]*|\/\*[\s\S]*?\*\/|`[^`]*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g;
  }
  return /\/\/[^\n]*|\/\*[\s\S]*?\*\/|`(?:\\[\s\S]|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g;
}

// Keep offsets stable. Storage paths need string literals, declarations need
// masked code, and only comments may supply annotations.
function tokenize(path, source) {
  const commentPrefix = path.endsWith('.py') ? '#' : '/';
  const lines = source.split('\n');
  const starts = [0];
  for (const line of lines) starts.push(starts.at(-1) + line.length + 1);
  const notes = lines.map(() => '');
  let line = 0;
  const code = source.replace(tokenPattern(path), (token, offset) => {
    const comment = token.startsWith(commentPrefix);
    if (comment) {
      while (starts[line + 1] <= offset) line++;
      for (const [index, part] of token.split('\n').entries()) {
        const row = line + index;
        const column = index === 0 ? offset - starts[line] : 0;
        notes[row] += part + ' ';
        lines[row] = lines[row].slice(0, column) + ' '.repeat(part.length) + lines[row].slice(column + part.length);
      }
    }
    return token.replace(/[^\n]/g, comment ? ' ' : '~');
  });
  return { code, lines, starts, notes };
}

function close(code, start, left, right) {
  let depth = 0;
  for (let i = start; i < code.length; i++) {
    if (code[i] === left) depth++;
    if (code[i] === right && --depth === 0) return i;
  }
  return code.length;
}

function pythonNotes(lines, notes, line, above) {
  // A pytest parameter table can span several lines between the tag and def.
  let text = above(line);
  while (line > 0) {
    let first = line;
    while (first && notes[first - 1] && !lines[first - 1].trim()) first--;
    if (!first) break;
    let depth = 0;
    do {
      first--;
      for (const char of lines[first]) {
        if (char === ')') depth++;
        if (char === '(') depth--;
      }
    } while (depth > 0 && first > 0);
    if (!/^\s*@/.test(lines[first])) break;
    line = first;
    text = above(line) + text;
  }
  return text;
}

function* declarations(path, code, source) {
  if (path.endsWith('.go')) {
    for (const match of code.matchAll(/\bfunc\s+(Test(?![a-z])[\p{L}\p{N}_]*)\s*\(/gu)) {
      if (match[1] === 'TestMain' && /^\s*\w+\s+\*testing\.M\s*\)/.test(code.slice(match.index + match[0].length))) continue;
      const body = code.indexOf('{', match.index);
      yield { start: match.index, end: close(code, body, '{', '}'), name: match[1] };
    }
  } else if (path.endsWith('.py')) {
    for (const match of code.matchAll(/^([ \t]*)(?:async\s+)?def\s+(test_[\p{L}\p{N}_]*)\s*\(/gmu)) {
      const paramsEnd = close(code, match.index + match[0].length - 1, '(', ')');
      const signatureEnd = code.indexOf('\n', paramsEnd);
      const next = new RegExp('^[ \\t]{0,' + match[1].length + '}\\S', 'gm');
      next.lastIndex = signatureEnd < 0 ? code.length : signatureEnd + 1;
      const end = (next.exec(code)?.index ?? code.length) - 1;
      yield { start: match.index, end, name: match[2] };
    }
  } else {
    // Count each parameterized declaration once, including declarations inside describe().
    // [\s~]* covers masked tagged tables, including embedded newlines.
    const call = /(?<![\w$.])(?:it|test)(?:\s*\.\s*(?:each|for|only|skip|todo|concurrent|sequential|fails|skipIf|runIf))*(?:\s*<[^;()]+>)?[\s~]*\(/g;
    for (const match of code.matchAll(call)) {
      let open = match.index + match[0].length - 1;
      let end = close(code, open, '(', ')');
      if (/\b(each|for|skipIf|runIf)\b/.test(match[0])) {
        const args = /^\s*\(/.exec(code.slice(end + 1));
        if (args) {
          open = end + args[0].length;
          end = close(code, open, '(', ')');
        }
      }
      const title = /^\s*(~+)/.exec(code.slice(open + 1));
      const name = title ? source.slice(open + 1, open + 1 + title[0].length).trim().slice(1, -1) : match[0].trim();
      yield { start: match.index, end, name };
    }
  }
}

export function inspect(path, source) {
  const { code, lines, starts, notes } = tokenize(path, source);
  const masked = code.split('\n');
  const nodes = [];
  let line = 0;
  function above(index) {
    let text = '';
    for (let i = index - 1; i >= 0 && notes[i] && !masked[i].trim(); i--) {
      text = notes[i] + '\n' + text;
    }
    return text;
  }
  for (const node of declarations(path, code, source)) {
    while (starts[line + 1] <= node.start) line++;
    // A comment block can only authorize the first declaration on a line.
    let note = '';
    if (!code.slice(starts[line], node.start).trim()) {
      note = path.endsWith('.py') ? pythonNotes(masked, notes, line, above) : above(line);
    }
    const tags = [...note.matchAll(/(?<!\w)@(regression|invariant)\b(?:[ \t]+([A-Z0-9-]+)(?=$|\s|[,:;.(，：；。（]|\*\/))?/g)];
    nodes.push({ ...node, line, note, tags });
  }
  const unannotated = nodes.filter(node => !node.tags.length);
  const violations = [];
  let current = 0;
  for (let i = 0; i < lines.length; i++) {
    const legacy = lines[i].includes('pages/submission/');
    const layout = /\.\s*toHaveClass\b/.test(masked[i]);
    if (!legacy && !layout) continue;
    while (nodes[current + 1]?.start < starts[i + 1]) current++;
    const node = nodes[current];
    const inNode = node && node.start < starts[i + 1] && node.end >= starts[i];
    const exemptions = [above(i), notes[i], inNode ? node.note : ''].join('\n');
    if (legacy && !/@legacy-compat(?![\w-])/.test(exemptions)) {
      violations.push({ line: i, message: 'use submissions/<id>/pages/page-… or explain @legacy-compat' });
    }
    if (layout && !/@layout-safety(?![\w-])/.test(exemptions)) {
      violations.push({ line: i, message: 'avoid .toHaveClass() or explain @layout-safety' });
    }
  }
  return { nodes, unannotated, violations };
}

// Ask Git for exact added line ranges only when a changed file contains a suspect line.
function addedLines(base, path) {
  const patch = git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--text', '-U0', base, '--', path);
  const added = new Set();
  for (const match of patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const first = Number(match[1]) - 1;
    for (let i = 0; i < Number(match[2] ?? 1); i++) added.add(first + i);
  }
  return added;
}

function main() {
  const { values } = parseArgs({ options: { base: { type: 'string' }, 'update-ratchet': { type: 'boolean' } } });
  const revision = values.base ?? process.env.BASE_REV ?? 'HEAD';
  const base = git('rev-parse', '--verify', '--end-of-options', revision + '^{commit}').trim();
  const policy = readPolicy();
  const limits = JSON.parse(readFileSync(ledger, 'utf8'));
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) throw new Error('Invalid ' + ledger);
  const original = new Set(git('ls-tree', '-rz', '--name-only', base).split('\0'));
  const previous = original.has(ledger) ? JSON.parse(git('show', base + ':' + ledger)) : null;
  const changed = new Set(git('diff', '--no-renames', '--name-only', '-z', base, '--').split('\0'));
  const paths = new Set(git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0'));
  const errors = [];
  const next = {};

  for (const [path, entry] of Object.entries(limits)) {
    const count = entry?.unannotatedCount;
    const allowed = previous ? previous[path] && count <= previous[path].unannotatedCount : original.has(path);
    if (!allowed || !testPath.test(path) || !Number.isSafeInteger(count) || count < 0) {
      errors.push(path + ': invalid, new or raised ratchet entry');
    }
  }

  let scanned = 0;
  for (const path of [...paths].filter(path => testPath.test(path)).sort()) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile()) {
      errors.push(path + ': test must be a regular file');
      continue;
    }
    scanned++;
    const result = inspect(path, readFileSync(path, 'utf8'));
    const report = (line, message) => errors.push(path + ':' + (line + 1) + ': ' + message);
    for (const node of result.nodes) {
      for (const [, kind, id] of node.tags) {
        if (policy.get(id) !== kind) report(node.line, 'unknown or mismatched @' + kind + ' ' + (id ?? ''));
      }
    }

    const exists = original.has(path);
    const modified = !exists || changed.has(path);
    const limit = limits[path]?.unannotatedCount ?? 0;
    const count = result.unannotated.length;
    if (count > limit) errors.push(path + ': unannotatedCount ' + count + ' > ' + limit);
    if (limits[path]) next[path] = { unannotatedCount: count };
    if (!modified && previous) continue;

    // Clamp to actual base nodes, even after an unrecorded reduction or an equal-count swap.
    let before = result.unannotated;
    if (modified) before = exists ? inspect(path, git('show', base + ':' + path)).unannotated : [];
    if (!previous && limit > before.length) errors.push(path + ': initial ratchet exceeds base count');
    if (!modified) continue;
    const remaining = new Map();
    for (const { name } of before) remaining.set(name, (remaining.get(name) ?? 0) + 1);
    for (const { name, line } of result.unannotated) {
      if (remaining.get(name)) remaining.set(name, remaining.get(name) - 1);
      else report(line, 'new test requires @regression <ID> or @invariant <ID>');
    }
    if (!result.violations.length) continue;
    const added = exists ? addedLines(base, path) : null;
    for (const { line, message } of result.violations) {
      if (!added || added.has(line)) report(line, message);
    }
  }

  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
    return;
  }
  if (values['update-ratchet']) writeFileSync(ledger, JSON.stringify(next, null, 2) + '\n');
  console.log('Test guard passed (' + scanned + ' test files).');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
