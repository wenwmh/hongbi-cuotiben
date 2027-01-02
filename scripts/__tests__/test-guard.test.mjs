import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspect } from '../test-guard.mjs';

const cli = fileURLToPath(new URL('../test-guard.mjs', import.meta.url));
const policy = readFileSync(new URL('../../.test-policy.json', import.meta.url), 'utf8');
const ledger = '.test-legacy-ratchet.json';
const invariant = '@invariant HB-INV-AUTHZ';
const regression = '@regression HB-REG-REAL-E2E-20261229';
const old = "it('old', () => {});\n";
const extra = "test('extra', () => {});\n";

function fixture(t, files = {}, baseline = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'hb-test-guard-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  delete env.BASE_REV;
  function write(path, source) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), source);
  }
  function git(...args) {
    return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  }
  function commit() {
    git('add', '.');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  }
  function run(expected, ...args) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8' });
    assert.equal(result.status, expected, result.stderr + result.stdout);
    return result.stderr;
  }
  git('init', '-q');
  git('config', 'user.name', 'Guard');
  git('config', 'user.email', 'guard@example.org');
  write('.test-policy.json', policy);
  write(ledger, JSON.stringify(baseline));
  for (const [path, source] of Object.entries(files)) write(path, source);
  env.BASE_REV = commit();
  return {
    write, run, commit,
    remove: path => rmSync(join(cwd, path)),
    read: path => readFileSync(join(cwd, path), 'utf8'),
  };
}

test('all new files including unstaged additions require a tag on every declaration', t => {
  const f = fixture(t);
  f.write('a.test.ts', '//' + invariant + '\n' + old + extra);
  f.write('dir/b.test.tsx', "describe('ui', () => { it.each([1])('row', () => {}); });");
  f.write('c_test.go', 'func TestNew(t *testing.T) {}');
  f.write('test_d.py', 'def test_new(): pass');
  const errors = f.run(1);
  for (const location of ['a.test.ts:3', 'dir/b.test.tsx:1', 'c_test.go:1', 'test_d.py:1']) {
    assert.ok(errors.includes(location), errors);
  }
});

test('registered tags work in Go, Python, TS and TSX, including parameterized tests', t => {
  const f = fixture(t);
  f.write('auth_test.go', '// ' + regression + '\nfunc TestAuth(t *testing.T) { t.Run("case", fn) }');
  f.write('test_auth.py', '# ' + invariant + '\n@pytest.mark.parametrize(\n  "x", [1]\n)\nasync def test_async(x): pass');
  f.write('a.test.ts', '/** ' + invariant + ' */\nit.each([1, 2])("row %i", () => {});');
  f.write('b.test.tsx', "describe('suite', () => {\n // " + regression + "\n test.each([{}])('case', () => {});\n});");
  f.run(0, '--update-ratchet');
  assert.deepEqual(JSON.parse(f.read(ledger)), {});
});

test('a Go raw string ending in a backslash cannot hide tests or old storage writes', t => {
  const f = fixture(t);
  f.write('raw_test.go', [
    'package sample',
    'var slash = `\\`',
    'func TestVisible(t *testing.T) { store.Put("pages/submission/x") }',
    'var sample = `func TestNotReal(t *testing.T) {}`',
  ].join('\n'));
  const errors = f.run(1);
  assert.match(errors, /raw_test.go:3: new test requires/);
  assert.match(errors, /raw_test.go:3: .*@legacy-compat/);
  assert.match(errors, /unannotatedCount 1 > 0/);
});

test('pytest discovers both filename suffixes and prefixes, including nested additions', t => {
  const f = fixture(t);
  f.write('nested/access_test.py', 'def test_access(): pass');
  assert.match(f.run(1), /nested\/access_test\.py:1: new test requires/);
  f.write('nested/access_test.py', '# ' + invariant + '\ndef test_access(): pass');
  f.run(0);
});

test('Vitest for and multiline tagged tables count once and preserve their test titles', () => {
  const source = [
    'const example = `escaped \\` it.for([1])("fake", fn)`;',
    "it.for([1])('first', fn);",
    "test.for([2])('second', fn);",
    "it.each`a | b\n1 | 2`('third', fn);",
    '// ' + invariant,
    "test.each`\n  a | b\n  1 | 2\n`('fourth', fn);",
  ].join('\n');
  const result = inspect('table.test.ts', source);
  assert.deepEqual(result.nodes.map(node => node.name), ['first', 'second', 'third', 'fourth']);
  assert.deepEqual(result.unannotated.map(node => node.name), ['first', 'second', 'third']);
});

test('Python decorator comments and wrapped signatures keep exceptions scoped to the function', t => {
  const f = fixture(t);
  const body = [
    '# ' + regression,
    '# @legacy-compat',
    '@pytest.mark.slow',
    '# table of historical object keys',
    '@pytest.mark.parametrize(',
    '    "value", [1],',
    ')',
    'def test_legacy(',
    '    value,',
    ') -> None:',
    '    store.put("pages/submission/x", value)',
  ].join('\n');
  f.write('test_legacy.py', body);
  f.run(0);
  f.write('test_legacy.py', body + '\nkey = "pages/submission/outside"');
  assert.match(f.run(1), /test_legacy\.py:12: .*@legacy-compat/);
});

test('trailing comments do not create storage violations or hide adjacent literals', () => {
  for (const [path, comment] of [['a_test.go', '//'], ['a.test.ts', '//'], ['test_a.py', '#']]) {
    const source = [
      'key = "submissions/a/pages/" ' + comment + ' replaces pages/submission/',
      'key = "pages/submission/x" ' + comment + ' old storage write',
    ].join('\n');
    assert.deepEqual(inspect(path, source).violations.map(v => v.line), [1]);
  }
  const block = 'const key = /* pages/submission/ */ "ok"; /* pages/submission/ */';
  assert.deepEqual(inspect('a.test.ts', block).violations, []);
});

test('punctuation and closing comment delimiters terminate IDs, invented suffixes fail', t => {
  const f = fixture(t);
  f.write('tag.test.ts', [
    '// ' + invariant + ': owner only',
    "it('colon', fn);",
    '/* ' + invariant + '*/',
    "it('block', fn);",
    '// ' + invariant + '（说明）',
    "it('note', fn);",
  ].join('\n'));
  f.run(0);
  f.write('tag.test.ts', '// ' + invariant + 'Extra\n' + old);
  assert.match(f.run(1), /unknown or mismatched/);
});

test('comments, strings, TestMain and subtests do not create test nodes or supply fake tags', () => {
  assert.equal(inspect('a_test.go', 'func TestMain(m *testing.M) {}\n/* func TestHidden() {} */\nfunc TestX(t *testing.T) { t.Run("x", fn) }').nodes.length, 1);
  assert.equal(inspect('test_a.py', '"""\ndef test_hidden(): pass\n"""\nclass TestSuite:\n    def test_real(self): pass').nodes.length, 1);
  const source = [
    "const fake = '// " + invariant + "';",
    "it('real', () => {});",
    "/* test('comment') */",
    "const sample = `test('string')`;",
    "const ok = /word/.test(value);",
    '// ' + invariant,
    '',
    "it('blank before', () => {});",
    '// ' + regression,
    "it('tagged', fn); test('untagged', fn);",
  ].join('\n');
  const result = inspect('a.test.ts', source);
  assert.equal(result.nodes.length, 4);
  assert.deepEqual(result.unannotated.map(node => node.name), ['real', 'blank before', 'untagged']);
});

test('unknown, missing and wrong-kind IDs fail even when the old file has spare capacity', t => {
  const f = fixture(t, { 'a.test.ts': old }, { 'a.test.ts': { unannotatedCount: 1 } });
  for (const tag of ['@regression HB-REG-INVENTED', '@invariant', '@regression HB-INV-AUTHZ']) {
    f.write('a.test.ts', '// ' + tag + '\n' + old);
    assert.match(f.run(1), /unknown or mismatched/);
  }
});

test('the policy rejects duplicate IDs, missing facts and inconsistent origins', t => {
  const f = fixture(t);
  const config = JSON.parse(policy);
  for (const change of [{}, { id: 'HB-INV-NEW', ref: ' ' }, { id: 'HB-INV-NEW', origin: 'prod' }]) {
    const entries = [...config.entries, { ...config.entries[0], ...change }];
    f.write('.test-policy.json', JSON.stringify({ ...config, entries }));
    assert.match(f.run(1), /Invalid or duplicate/);
  }
});

test('adding or swapping untagged tests in an existing file fails against the selected base', t => {
  const f = fixture(t, { 'a.test.ts': old }, { 'a.test.ts': { unannotatedCount: 1 } });
  f.write('a.test.ts', old + extra);
  f.commit();
  assert.match(f.run(1), /unannotatedCount 2 > 1/);
  f.write('a.test.ts', extra);
  assert.match(f.run(1), /new test requires/);
  f.write('a.test.ts', old + '// ' + invariant + '\n' + extra);
  f.run(0);
});

test('update only lowers and prunes, rejects manual increases and never writes on failure', t => {
  const f = fixture(t, { 'a.test.ts': old + extra, 'test_b.py': 'def test_b(): pass' }, {
    'a.test.ts': { unannotatedCount: 2 }, 'test_b.py': { unannotatedCount: 1 },
  });
  f.write('a.test.ts', old);
  f.write('test_b.py', 'def test_b(): pass\ndef test_c(): pass');
  const original = f.read(ledger);
  assert.match(f.run(1, '--update-ratchet'), /unannotatedCount 2 > 1/);
  assert.equal(f.read(ledger), original);
  f.write('test_b.py', '');
  f.run(0, '--update-ratchet');
  assert.deepEqual(JSON.parse(f.read(ledger)), {
    'a.test.ts': { unannotatedCount: 1 }, 'test_b.py': { unannotatedCount: 0 },
  });
  f.remove('test_b.py');
  f.run(0, '--update-ratchet');
  assert.deepEqual(JSON.parse(f.read(ledger)), { 'a.test.ts': { unannotatedCount: 1 } });
  f.write(ledger, JSON.stringify({ 'a.test.ts': { unannotatedCount: 3 } }));
  assert.match(f.run(1, '--update-ratchet'), /raised ratchet/);
  f.write('fresh.test.ts', extra);
  f.write(ledger, JSON.stringify({ 'fresh.test.ts': { unannotatedCount: 1 } }));
  assert.match(f.run(1), /new or raised ratchet/);
});

test('actual base count wins over a stale ceiling even if a previous deletion did not update it', t => {
  const f = fixture(t, { 'a.test.ts': old }, { 'a.test.ts': { unannotatedCount: 2 } });
  f.write('a.test.ts', old + extra);
  assert.match(f.run(1, '--update-ratchet'), /new test requires/);
});

test('only added lines are checked, even when an old assertion moves down', t => {
  const body = "it('old', () => {\n  expect(el).toHaveClass('old');\n});";
  const f = fixture(t, { 'a.test.ts': body }, { 'a.test.ts': { unannotatedCount: 1 } });
  f.write('a.test.ts', '// retained\n' + body);
  f.run(0);
  f.write('a.test.ts', body.replace("Class('old')", "Class('new')"));
  assert.match(f.run(1), /a\.test\.ts:2: .*@layout-safety/);
});

test('storage and layout exceptions must be explicit and scoped to the line or test', t => {
  const f = fixture(t);
  const go = 'func TestPage(t *testing.T) {\n  store.Put("pages/submission/x")\n}';
  const ts = "it('focus', () => {\n  expect(el).toHaveClass('ring');\n});";
  f.write('page_test.go', '// ' + regression + '\n' + go);
  f.write('a.test.ts', '// ' + invariant + '\n' + ts);
  const errors = f.run(1);
  assert.match(errors, /@legacy-compat/);
  assert.match(errors, /@layout-safety/);
  f.write('page_test.go', '// ' + regression + '\n// @legacy-compat\n' + go);
  f.write('a.test.ts', '// ' + invariant + '\n' + ts.replace('  expect', '  // @layout-safety\n  expect'));
  f.run(0);
  f.write('page_test.go', '// ' + regression + '\n// @legacy-compat\n' + go + '\nvar key = "pages/submission/old"');
  assert.match(f.run(1), /@legacy-compat/);
});
