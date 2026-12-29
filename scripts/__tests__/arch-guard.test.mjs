import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspect } from '../arch-guard.mjs';

const page = 'apps/web/src/features/teacher/Page.tsx';
const student = 'apps/web/src/features/student/Home.tsx';
const tokens = 'apps/web/src/styles/tokens.css';
const css = 'apps/web/src/styles/globals.css';
const ledger = '.size-ratchet.json';
const fontLedger = '.arch-guard-ratchet.json';

function fixture(t, baseline = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hongbi-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let cwd = root;
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.BASE_REV;
  function git(...args) {
    return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  }
  function write(path, value) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), value);
  }
  function run(script, status, ...args) {
    const path = fileURLToPath(new URL('../' + script + '.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [path, ...args], { cwd, env, encoding: 'utf8' });
    assert.equal(result.status, status, result.stdout + result.stderr);
    return result.stderr;
  }
  git('init', '-q');
  git('config', 'user.name', 'Guard');
  git('config', 'user.email', 'guard@example.org');
  write(ledger, JSON.stringify(baseline));
  write(fontLedger, '{}');
  return {
    git, write, run,
    shallowCheckout() {
      git('clone', '-q', '--no-local', '--depth=2', '.', 'checkout');
      cwd = join(root, 'checkout');
    },
    read: () => JSON.parse(readFileSync(join(cwd, ledger), 'utf8')),
    size: (...args) => run('size-ratchet', ...args),
  };
}

test('warm background utilities, including variants, opacity and composed classes', () => {
  for (const palette of ['amber', 'yellow', 'orange', 'stone', 'red', 'rose']) {
    const value = 'bg-' + palette + '-50';
    const errors = inspect(page, '\n<div className={cn("hover:!' + value + '/60")} />');
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes(page + ':2: ' + value));
  }
  assert.equal(inspect(css, '.paper { @apply bg-stone-100; }').length, 1);
});

test('background hex in JSX, style objects, CSS and transparent layers', () => {
  for (const source of [
    '<div className="bg-[#FAF7F0]/60" />',
    '<div style={{ backgroundColor: "#FBF9F4" }} />',
    'const style = {background: ok ? "#ffe" : "var(--bg-surface)"}',
    'const style = {"background-color": "#fdfbf780"}',
  ]) {
    assert.equal(inspect(page, source).length, 1, source);
  }
  assert.equal(inspect(css, '.paper { background: linear-gradient(#fff, #fedc); }').length, 1);
  assert.equal(inspect(css, '.paper { background-color: #f4effa; }').length, 1);
});

test('stone surfaces allow neutral opaque colors and forward aliases', () => {
  const css = [
    '--bg-sidebar: var( --bg-subtle ); --bg-subtle: var(--paper); --paper: #F1F1EF;',
    '--bg-canvas: #F7F7F6; --bg-surface: #FFFFFF; --bg-hover: #ECECE9;',
  ].join('\n');
  assert.deepEqual(inspect(tokens, ':root {' + css + '}'), []);
  for (const color of ['#F6F5F4', '#fff', '#F1F1EF', '#F7F7F6']) {
    assert.deepEqual(inspect(page, '<div className="bg-[' + color + ']" />'), []);
  }
});

test('surface neutrality limits red and blue drift equally in both directions', () => {
  for (const color of ['#F4F5F6', '#F6F5F4']) {
    assert.deepEqual(inspect(tokens, ':root { --bg-canvas: ' + color + '; }'), []);
  }
  for (const color of ['#F4F5F7', '#F7F5F4', '#F4F6F8', '#F8F6F4']) {
    assert.equal(inspect(tokens, ':root { --bg-canvas: ' + color + '; }').length, 1, color);
  }
});

test('every declaration of a surface alias must be valid regardless of scope or order', () => {
  for (const value of ['#FAF5E8', '#F4F5F7', '#fff8', 'var(--unknown)', 'var(--paper)', 'var(--alias)']) {
    const source = ':root { --paper: ' + value + '; --bg-canvas: var(--paper); --alias: var(--paper); }';
    const valid = '.other { --paper: #FFFFFF; }';
    assert.equal(inspect(tokens, source + valid).length, 1, value);
    assert.equal(inspect(tokens, valid + source).length, 1, value);
  }
  const nested = ':root { --bg-sidebar: var(--paper); --paper: var(--base); --base: #fff; }';
  assert.equal(inspect(tokens, nested + '.a { --base: #FAF5E8; } .b { --base: #fff; }').length, 1);
  assert.deepEqual(inspect(tokens, nested + '.a { --paper: var(--alt); --alt: var(--base); --base: #F7F7F6; }'), []);
});

test('surface aliases cannot hide warm, saturated, transparent, missing or cyclic values', () => {
  for (const name of ['canvas', 'sidebar', 'subtle', 'hover', 'surface']) {
    for (const value of ['#FAF5E8', '#FDF6E3', '#fffaf9', '#F6F8FB', '#f7f4f6', '#f6f8f5',
      '#fff8', 'var(--missing)', 'var(--alias)', 'var(--bg-' + name + ')']) {
      const css = ':root { --alias: ' + value + '; --bg-' + name + ': var(--alias); }';
      assert.equal(inspect(tokens, css).filter(error => error.includes('应解析为不透明中性底色')).length, 1, css);
    }
  }
  assert.equal(inspect(tokens, ':root { --bg-hover: #ecece9; --bg-canvas: var(--bg-hover); }').length, 1);
  assert.equal(inspect(css, 'body { background: #fffaf9; }').length, 1);
});

test('canvas tokens enforce all channels independently from legal marking colors', () => {
  assert.deepEqual(inspect(tokens, ':root { --bg-stage: #11151C; --bg-surface: #fff; --verdict-wrong-bg: #FDF3F2; --verdict-review-bg: #FAF4EF; }'), []);
  for (const value of ['#FAF7F0', '#f4effa', '#f0faff80', 'var(--verdict-review)']) {
    assert.equal(inspect(tokens, ':root { --bg-canvas: ' + value + '; }').length, 1);
  }
  assert.deepEqual(inspect(page, [
    '<section className="bg-[var(--bg-surface)] text-orange-600 border-red-400">',
    '<span className="bg-[var(--verdict-review)]" style={{background: "var(--verdict-wrong)"}} />',
    '<svg><path fill="#faf7f0" stroke="#A83A2A" /></svg>',
    '</section>',
  ].join('\n')), []);
  assert.deepEqual(inspect(css, '/* background: #ffa */ .mark { color: #faf7f0; }'), []);
});

test('tokens.css checks ordinary backgrounds while allowing verdict declarations and correct colors', () => {
  const source = [
    ':root { --verdict-wrong-bg: #FDF3F2; --verdict-review-bg: #FAF4EF; }',
    '.correct { background-color: #1E6B4B; background: #EFF6F2; }',
    'body { background: #FAF7F0; }',
  ].join('\n');
  const errors = inspect(tokens, source);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /tokens\.css:3: .*#faf7f0/);
  assert.deepEqual(inspect(page, '<div className="bg-[#1e6b4b]" style={{background: "#eff6f2"}} />'), []);
});

test('daily user copy includes JSX, attributes, helper strings and template text', () => {
  for (const path of [page, student, 'apps/web/src/features/auth/Login.tsx']) {
    for (const copy of ['独立题池', '已入池', '未入池', 'Prompt 模板', 'Token 账单', '模型 ID', '像素分辨率']) {
      assert.equal(inspect(path, '<div>' + copy + '</div>').length, 1, copy);
    }
    assert.equal(inspect(path, '<button title="Prompt模板" />').length, 1);
  }
  assert.equal(inspect('apps/web/src/lib/labels.ts', 'export const label = "未入池"').length, 1);
  assert.equal(inspect(page, 'const label = \x60状态：已入池\x60').length, 1);
});

test('teacher settings and similarly named engine pages enforce daily copy rules', () => {
  for (const path of ['features/settings/SettingsPage', 'features/settings/Rules', 'EngineStatus', 'StudentAdminister']) {
    const file = 'apps/web/src/' + path + '.tsx';
    const errors = inspect(file, '\n<span>Token 账单</span>');
    assert.equal(errors.length, 1, file);
    assert.ok(errors[0].startsWith(file + ':2:'));
    assert.match(errors[0], /Token 账单/);
  }
});

test('technical UI exceptions apply only to copy, not colors', () => {
  for (const path of ['features/admin/Bills', 'AdminShell', 'components/EngineFormModal']) {
    const errors = inspect('apps/web/src/' + path + '.tsx', '<span className="bg-orange-200">Token 账单</span>');
    assert.equal(errors.length, 1);
    assert.match(errors[0], /bg-orange/);
  }
});

test('math components and formula fields exempt copy but still check nested styles', () => {
  const source = [
    'const formula = <MathText className="bg-amber-50" text="已入池" />;',
    'const item = { stemLatex: <span style={{backgroundColor: "#FBF9F4"}}>未入池</span> };',
    '<MathText style={{background: "#FAF7F0"}}>Token 账单</MathText>;',
  ].join('\n');
  const errors = inspect(page, source);
  assert.equal(errors.length, 3);
  assert.match(errors[0], /:1: .*bg-amber-50/);
  assert.match(errors[1], /:2: .*#fbf9f4/);
  assert.match(errors[2], /:3: .*#faf7f0/);
});

test('ES module imports without a CLI entry point do not run guards', () => {
  for (const script of ['arch-guard', 'size-ratchet']) {
    const url = new URL('../' + script + '.mjs', import.meta.url);
    const output = execFileSync(process.execPath, [
      '--input-type=module', '--eval', 'await import(' + JSON.stringify(url.href) + ')',
    ], { encoding: 'utf8' });
    assert.equal(output, '');
  }
});

test('comments, math content and raw problem fields do not suppress adjacent UI', () => {
  const source = [
    '// 未入池 bg-orange-200',
    'const item = { stemLatex: "独立题池" };',
    '<div>{/* 已入池 */}<MathText text="Token 账单" /><span>$已入池$</span>',
    '<button>独立题池</button></div>',
  ].join('\n');
  const errors = inspect(page, source);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /:4: .*独立题池/);
});

test('legacy colors are blocked in utilities, CSS, style objects and SVG attributes', () => {
  for (const color of ['#16324F', '#0f253b', '#F6F8FB', '#f7f9fc', '#eaF0f7', '#1d4ed8', '#f1f5fa', '#486b90']) {
    const [error] = inspect(page, '\n<div className="focus:ring-[' + color + ']" />');
    assert.ok(error.includes(':2: 旧冷蓝色 ' + color));
  }
  assert.match(inspect(css, '/* #16324f */ .x { border: 1px solid #486b90; }')[0], /#486b90/);
  assert.match(inspect('apps/web/src/lib/style.ts', 'const style = {color: "#16324f80"}')[0], /#16324f80/);
  assert.equal(inspect(page, '<svg><path stroke="#16324f" fill="#f6f8fb" /></svg>').length, 2);
  assert.equal(inspect('apps/web/src/components/ScanDocumentModal.tsx', '<i className="bg-[#C93B2B]" />').length, 1);
});

test('comments and math content are ignored while adjacent UI and math component styles stay guarded', () => {
  const source = [
    '// #16324f text-[8px]',
    'const question = { stemLatex: "#f7f9fc" };',
    'const hint = "$#f6f8fb$";',
    '<div>{/* #16324F */}<MathText text="#486b90" className="text-[#16324f]" />',
    '<span style={{color: "#1d4ed8"}} /></div>',
  ].join('\n');
  const errors = inspect(page, source);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /:4: .*#16324f/);
  assert.match(errors[1], /:5: .*#1d4ed8/);
  assert.deepEqual(inspect(css, '/* #16324f font-size: 9px */ .ok { color: var(--ink-primary) }'), []);
});

test('file inputs require an explicit hidden attribute or unconditional hiding class', () => {
  for (const source of [
    '<input type="file" />', '<Input type={"file"}></Input>', '<input type="FILE" hidden={false} />',
    '<input type="file" className="overflow-hidden sm:hidden not-sr-only" />',
    '<Input type="file" className={cn(active && "hidden")} />',
  ]) {
    assert.match(inspect(page, source)[0], /请用隐藏 .*sr-only.*中文.*按钮/, source);
  }
  for (const source of [
    '<input hidden type="file" />', '<Input type="file" hidden={true} />',
    '<Input className="absolute sr-only" type="file" />', '<input type="file" className={"hidden"} />',
    '<input type="file" className={cn("sr-only", extra)} />', '<input type="text" />', '<Uploader type="file" />',
  ]) assert.deepEqual(inspect(page, source), [], source);
});

test('sub-12px sizes count occurrences per file, including fractional sizes and multiple classes per line', () => {
  const source = 'const sizes = "text-[0px] md:text-[10.5px]";\nconst extra = "text-[11.5px]";';
  assert.deepEqual(inspect(page, source, 3), []);
  assert.deepEqual(inspect(page, source, 4), []);
  assert.match(inspect(page, source, 2)[0], /:2: .*共 3 处，上限 2.*text-\[12px\].*--type-meta-size.*arch-guard-ratchet/);
  assert.match(inspect('apps/web/src/style.ts', source)[0], /上限 0/);
  assert.match(inspect(css, '.a {font-size: 11.99px} .b {font-size:.5px!important}')[0], /共 2 处，上限 0/);
  assert.deepEqual(inspect(css, '.ok {font-size: 12px; --font-size: 9px}'), []);
  assert.deepEqual(inspect(student, '<div className="text-[12px] text-[12.5px] w-[9px]" />'), []);
});

test('font ledger cannot grant new allowances or restore reduced or cleared sizes in a PR', t => {
  const { git, write, run } = fixture(t);
  const small = '<div className="text-[11px]" />';
  write(page, small);
  write(student, '<div />');
  write(fontLedger, JSON.stringify({ [page]: 2, [student]: 1 }));
  git('add', '.');
  git('commit', '-qm', 'base with stale ceilings');
  run('arch-guard', 0, '--base', 'HEAD');
  write(page, '<>' + small + small + '</>');
  write(student, small);
  write(css, '.new {font-size:10px}');
  assert.match(run('arch-guard', 1), /globals.css:1: .*上限 0/);
  write(fontLedger, JSON.stringify({ [page]: 3, [student]: 1, [css]: 1 }));
  const errors = run('arch-guard', 1, '--base', 'HEAD');
  assert.match(errors, /Page.tsx:1: .*上限 1/);
  assert.match(errors, /Home.tsx:1: .*上限 0/);
  assert.match(errors, /globals.css:1: .*上限 0/);
});

test('each brand mark requires the seal background, independently of hover and role dots', () => {
  for (const path of ['apps/web/src/components/BrandLockup.tsx', 'apps/web/src/features/admin/AdminShell.tsx']) {
    const valid = '<span className={cn("bg-[var(--brand-seal)]", styles.mark)}>{brand.mark}</span>';
    const dot = '<span className="bg-[var(--brand)]" />';
    assert.deepEqual(inspect(path, '<>' + valid + dot + '</>'), []);
    for (const classes of ['bg-[var(--brand)] hover:bg-[var(--brand-seal)]', 'bg-[var(--brand-seal)] hover:bg-[var(--brand)]', '']) {
      const invalid = '<IconButton className="' + classes + '">{brand.mark}</IconButton>';
      assert.match(inspect(path, '<>' + valid + invalid + '</>')[0], /品牌方章.*--brand-seal/);
    }
    assert.match(inspect(path, '// bg-[var(--brand-seal)]')[0], /--brand-seal/);
  }
});

test('both CLI guards skip tests and generated outputs and see unstaged additions', t => {
  const { write, run, size } = fixture(t);
  for (const path of [
    'apps/web/src/Panel.test.tsx', 'apps/web/src/Panel.spec.ts', 'apps/web/src/__tests__/Page.tsx',
    'apps/web/src/generated/View.tsx', 'apps/web/src/api.gen.ts', 'apps/web/dist/app.ts',
    'backend-go/internal/store/sqlcgen/db.go', 'backend-go/internal/store/db_test.go',
    'services/py-tools/test_app.py', 'services/py-tools/tests/sample.py',
  ]) write(path, 'const sample = "bg-yellow-50 未入池";\n'.repeat(501));
  write('backend-go/internal/store/generated.go', '// Code generated by tool. DO NOT EDIT.\n' + '\n'.repeat(500));
  run('arch-guard', 0);
  size(0);
  write(page, '<p className="bg-amber-200">已入池</p>');
  const errors = run('arch-guard', 1);
  assert.match(errors, /bg-amber-200/);
  assert.match(errors, /已入池/);
});

test('production boundaries include CRLF and an unterminated last line', t => {
  const { write, size } = fixture(t);
  const limits = {
    [page]: 300, 'apps/web/src/service.ts': 300, 'packages/schema/src/demo.ts': 300,
    'backend-go/internal/store/db.go': 450, 'services/py-tools/worker.py': 450,
  };
  for (const [path, limit] of Object.entries(limits)) write(path, 'x\r\n'.repeat(limit));
  size(0);
  for (const [path, limit] of Object.entries(limits)) write(path, 'x\n'.repeat(limit) + 'x');
  const errors = size(1);
  for (const path of Object.keys(limits)) assert.ok(errors.includes(path), errors);
  write(page, 'x\n'.repeat(350));
  assert.match(size(1, '--update-shrunk'), /350 lines > 300/);
});

test('one extra legacy line fails, shrinking prunes and never loosens another cap', t => {
  const baseline = { [page]: 350, [student]: 390 };
  const { write, read, size } = fixture(t, baseline);
  write(page, 'x\n'.repeat(350));
  write(student, 'x\n'.repeat(300));
  size(0);
  assert.deepEqual(read(), baseline);
  write(page, 'x\n'.repeat(351));
  assert.match(size(1, '--update-shrunk'), /351 lines > 350/);
  assert.deepEqual(read(), baseline);
  write(page, 'x\n'.repeat(349));
  size(0, '--update-shrunk');
  assert.deepEqual(read(), { [page]: 349 });
  write(page, 'x\n'.repeat(350));
  assert.match(size(1), /350 lines > 349/);
  write(page, 'x\n'.repeat(299));
  size(0, '--update-shrunk');
  assert.deepEqual(read(), {});
});

test('a PR cannot grant itself a higher or new ceiling by editing the ledger', t => {
  const { write, git, size } = fixture(t, { [page]: 350 });
  write(page, 'x\n'.repeat(350));
  git('add', '.');
  git('commit', '-qm', 'base');
  write(ledger, JSON.stringify({ [page]: 351, [student]: 350 }));
  write(page, 'x\n'.repeat(351));
  write(student, 'x\n'.repeat(350));
  const errors = size(1, '--base', 'HEAD');
  assert.match(errors, /351 lines > 350/);
  assert.match(errors, /350 lines > 300/);
});

test('depth-two checkout compares against the merge first parent after the base advances', t => {
  const { git, write, shallowCheckout, size } = fixture(t, { [page]: 350 });
  write(page, 'x\n'.repeat(350));
  git('add', '.');
  git('commit', '-qm', 'original base');
  const stale = git('rev-parse', 'HEAD');
  git('branch', 'topic');
  write(page, 'x\n'.repeat(349));
  git('commit', '-qam', 'base shrinks');
  const current = git('rev-parse', 'HEAD');
  git('switch', '-q', 'topic');
  git('commit', '--allow-empty', '-qm', 'topic change');
  git('switch', '-q', '-');
  git('merge', '--no-ff', '-qm', 'synthetic PR merge', 'topic');
  shallowCheckout();
  assert.equal(git('rev-parse', 'HEAD^1'), current);
  assert.equal(git('rev-list', 'HEAD').includes(stale), false);
  size(0, '--base', 'HEAD');
  size(0, '--base', 'HEAD^1');
  write(page, 'x\n'.repeat(350));
  assert.match(size(1, '--base', 'HEAD^1'), /350 lines > 349/);
});

const teacher = 'apps/web/src/features/batches/BatchesPage.tsx';

// @regression HB-REG-REAL-E2E-20261229
test('teacher source terms only apply to displayed JSX values', () => {
  const source = [
    'type Rubric = { stemLatex: string; figureSvg: string }; // LaTeX',
    'const field = "Rubric";',
    '<input name="rubric" data-type="LaTeX" value={item.stemLatex}',
    '  title={field === "Rubric" ? "细则" : item["TikZ"]} onClick={() => send("SceneGraph")} />;',
    '<p>{/* SVG 源码 */}{item.rubric}</p>',
  ].join('\n');
  assert.deepEqual(inspect(teacher, source), []);
  assert.equal(inspect(teacher, '<Select options={[{value:"rubric", label:"Rubric"}]} />').length, 1);
  for (const path of ['batches/BatchesPage', 'batches/SubmissionGradePage', 'batches/desk/Row',
    'batches/grader/Tools', 'papers/PaperEditorPage', 'papers/editor/Panel', 'paper-builder/QuestionToolbar']) {
    const file = 'apps/web/src/features/' + path + '.tsx';
    assert.match(inspect(file, '<>\n  LaTeX 源码</>')[0], /:2: .*LaTeX/);
    for (const attr of ['label', 'title', 'aria-label', 'description', 'placeholder', 'helperText']) {
      assert.equal(inspect(file, '<Field ' + attr + '="Rubric" />').length, 1);
    }
    assert.equal(inspect(file, '<p title={ok ? "TikZ" : "SceneGraph"}>{ok && `SVG 源码 ${id}`}</p>').length, 3);
  }
});

// @regression HB-REG-REAL-E2E-20261229
test('advanced disclosure is subtree-local and still enforces design tokens', () => {
  const source = '<details data-arch-scope="advanced-drawer"><p title="Rubric">LaTeX</p></details>';
  assert.deepEqual(inspect(teacher, source), []);
  assert.equal(inspect(teacher, '<>' + source + '<b>LaTeX</b></>').length, 1);
  assert.equal(inspect(teacher, source.replace('<p ', '<p className="bg-orange-50" ')).length, 1);
  for (const path of ['papers/editor/advanced/Source', 'admin/Panel', 'settings/Engine']) {
    assert.deepEqual(inspect('apps/web/src/features/' + path + '.tsx', '<p>LaTeX</p>'), []);
  }
});
