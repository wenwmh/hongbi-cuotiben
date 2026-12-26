import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';

const excludedDirectories = new Set([
  'sqlcgen', 'dist', 'build', 'coverage', 'vendor', 'node_modules', '.venv', 'generated', '__generated__',
  'test', 'tests', '__tests__', 'testdata', '__fixtures__',
]);

function isSource(path) {
  if (!/\.(?:tsx?|go|py|css)$/.test(path)) return false;
  if (path.split('/').some(part => excludedDirectories.has(part))) return false;
  if (/\.(?:gen|generated|pb)\.|\.d\.ts$/.test(path)) return false;
  if (/\.(?:test|spec)\.tsx?$|_test\.(?:go|py)$/.test(path)) return false;
  return !/\/(?:test_[^/]+|conftest)\.py$/.test(path);
}

// Include local additions before staging, but never follow symlinks or read ignored data.
export function* productionFiles(...roots) {
  const paths = execFileSync('git', [
    'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...roots,
  ], { encoding: 'utf8' });
  for (const path of paths.split('\0').sort()) {
    if (!isSource(path)) continue;
    if (!existsSync(path) || !lstatSync(path).isFile()) continue;
    const source = readFileSync(path, 'utf8');
    if (/^(?:\/\/|#) (?:Code generated .* DO NOT EDIT\.|@generated\b)/.test(source)) continue;
    yield { path, source };
  }
}
