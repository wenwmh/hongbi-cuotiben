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
