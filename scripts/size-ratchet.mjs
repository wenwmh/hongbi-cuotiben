import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { productionFiles } from './source-files.mjs';

// Count physical lines including a final unterminated line. CRLF counts once.
function lineCount(source) {
  if (!source) return 0;
  const lines = source.split(/\r\n?|\n/);
  return lines.at(-1) === '' ? lines.length - 1 : lines.length;
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: { 'update-shrunk': { type: 'boolean' }, base: { type: 'string' } },
  });
  const filename = '.size-ratchet.json';
  const limits = { tsx: 300, ts: 300, go: 450, py: 450 };
  const baseline = JSON.parse(readFileSync(filename, 'utf8'));
  const next = {};
  const errors = [];

  // A PR must also fit the actual base tree, even if it edits its own JSON ceilings.
  const base = values.base && git('rev-parse', '--verify', '--end-of-options', values.base + '^{commit}').trim();
  const previousPaths = base && new Set(git('ls-tree', '-rz', '--name-only', base).split('\0'));

  for (const [path, count] of Object.entries(baseline)) {
    if (!Number.isSafeInteger(count) || count <= 0) errors.push(path + ': invalid baseline');
  }

  for (const { path, source } of productionFiles('apps/web', 'packages', 'backend-go', 'services')) {
    const limit = limits[path.split('.').pop()];
    if (!limit) continue;
    const count = lineCount(source);
    if (count <= limit) continue;
    let ceiling = baseline[path] ?? limit;
    if (base) {
      const previous = previousPaths.has(path) ? lineCount(git('show', base + ':' + path)) : 0;
      ceiling = Math.min(ceiling, Math.max(limit, previous));
    }
    if (count > ceiling) errors.push(path + ': ' + count + ' lines > ' + ceiling + ' allowed');
    next[path] = count;
  }

  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else {
    // Only prune and lower existing entries after the entire tree passes.
    if (values['update-shrunk']) writeFileSync(filename, JSON.stringify(next, null, 2) + '\n');
    console.log('Size ratchet passed (' + Object.keys(next).length + ' legacy files above limit).');
  }
}
