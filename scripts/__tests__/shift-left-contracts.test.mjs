import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { productionFiles } from '../source-files.mjs';

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

test('AGENTS.md repo hygiene: zero tracked data/, .env secrets, or private keys', () => {
  const tracked = git('ls-files').split('\n').filter(Boolean);
  const forbidden = tracked.filter((p) => {
    if (p === '.env.example' || p.endsWith('/.env.example')) return false;
    return (
      p === 'data' ||
      p.startsWith('data/') ||
      /(?:^|\/)\.env(?:\.|$)/.test(p) ||
      /\.(?:pem|key|p12)$/i.test(p)
    );
  });
  assert.deepEqual(forbidden, [], `Forbidden tracked files detected: ${forbidden.join(', ')}`);
});

test('Shift-left hook & CI parity script exist and enforce all required gates', () => {
  assert.equal(existsSync('.githooks/pre-push'), true, 'missing .githooks/pre-push');
  assert.equal(existsSync('scripts/shift-left.sh'), true, 'missing scripts/shift-left.sh');
  const script = readFileSync('scripts/shift-left.sh', 'utf8');
  for (const requiredGate of [
    'scripts/test-guard.mjs',
    'scripts/size-ratchet.mjs',
    'scripts/arch-guard.mjs',
    'golangci-lint run ./...',
    'gofmt -l .',
    'sqlc diff -f',
    'uvx ruff@0.14.10 check services/py-tools',
    'go test -race -count=1',
    'uv run pytest',
    'pnpm --filter @hongbi/web build',
  ]) {
    assert.ok(script.includes(requiredGate), `scripts/shift-left.sh missing required CI gate: ${requiredGate}`);
  }
});

test('Frontend creation flows omit promptTemplateId unless an explicit per-flow override is active', () => {
  const creationFlowFiles = [
    'apps/web/src/features/batches/desk/useCreateAssessment.ts',
    'apps/web/src/features/batches/desk/useCreationActions.ts',
    'apps/web/src/features/batches/desk/useQuickGrading.ts',
    'apps/web/src/features/classes/AssignmentFormModal.tsx',
    'apps/web/src/features/papers/list/useVisualUpload.ts',
    'apps/web/src/features/papers/list/useWordImport.ts',
  ];

  for (const path of creationFlowFiles) {
    const source = readFileSync(path, 'utf8');
    const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    let guardedCount = 0;

    function unwrapParens(expr) {
      let cur = expr;
      while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
      return cur;
    }

    function visit(node, insideConditionalSpread = false) {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        node.left.getText(sf).includes('StrategyRef.current')
      ) {
        return;
      }
      if (ts.isSpreadAssignment(node) && ts.isConditionalExpression(unwrapParens(node.expression))) {
        visit(node.expression, true);
        return;
      }
      if (ts.isPropertyAssignment(node) && node.name.getText(sf) === 'promptTemplateId') {
        assert.equal(
          insideConditionalSpread,
          true,
          `${path}: promptTemplateId must be inside a conditional spread ...(hasOverride ? { promptTemplateId } : {}) so default teacher prefs are never clobbered by null`,
        );
        const valText = node.initializer.getText(sf);
        assert.equal(
          valText.includes('__global_default__') || valText.includes('GLOBAL_PROMPT_SENTINEL'),
          false,
          `${path}: promptTemplateId must never send raw GLOBAL_PROMPT_SENTINEL to backend`,
        );
        guardedCount++;
      }
      ts.forEachChild(node, (child) => visit(child, insideConditionalSpread));
    }

    visit(sf);
    assert.ok(guardedCount >= 1, `${path}: expected at least one guarded promptTemplateId spread`);
  }
});

test('Frontend pool assembly enforces readiness or verified gate and batch remediation filters settled samples', () => {
  let sawPoolAssemblyGate = false;
  let sawSettledRemediationFilter = false;

  for (const { path, source } of productionFiles('apps/web/src')) {
    if (path === 'apps/web/src/features/bank/catalog.ts' && source.includes('isAssemblablePoolQuestion')) {
      const usesReadiness = source.includes('readiness') && source.includes('canAssemble');
      const usesLegacy =
        source.includes("q.poolStatus !== 'verified'") &&
        source.includes('冲突待核') &&
        source.includes('未经数值沙箱验证');
      if (usesReadiness || usesLegacy) sawPoolAssemblyGate = true;
    }
    if (path === 'apps/web/src/features/batches/batchRemediationHelpers.ts') {
      if (source.includes('s.settled !== false') && source.includes('canAssembleRemediationQuestion')) {
        sawSettledRemediationFilter = true;
      }
    }
  }

  assert.equal(
    sawPoolAssemblyGate,
    true,
    'apps/web/src/features/bank must gate paper assembly via server readiness or verified status check',
  );
  assert.equal(
    sawSettledRemediationFilter,
    true,
    'BatchRemediationModal.tsx must reject unsettled samples (s.settled === false)',
  );
});

test('Backend core table write-owner ratchet: zero new writers of mistakes/questions and zero INSERT INTO mistakes in extract/figures/papers/pool', () => {
  const files = productionFiles('backend-go/internal').filter(
    ({ path }) => /\.(?:go|sql)$/.test(path) && !path.includes('/migrations/') && !path.includes('/sqlcgen/') && !path.endsWith('_test.go'),
  );
  const mistakesWriters = new Set();
  const questionsWriters = new Set();
  const forbiddenInsertOwners = new Set(['extract', 'figures', 'papers', 'pool']);
  const legacyMistakesUpdates = new Set();

  for (const { path, source } of files) {
    const pkg = path.replace('backend-go/internal/', '').split('/')[0];
    if (/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+mistakes\b/i.test(source)) {
      mistakesWriters.add(pkg);
      if (forbiddenInsertOwners.has(pkg)) {
        assert.equal(
          /\bINSERT\s+INTO\s+mistakes\b/i.test(source),
          false,
          `${path}: ${pkg} must not execute INSERT INTO mistakes directly (use mistakesync)`,
        );
        legacyMistakesUpdates.add(path);
      }
    }
    if (/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+questions\b/i.test(source)) {
      questionsWriters.add(pkg);
    }
  }

  const allowedMistakesWriters = new Set([
    'classroom', 'extract', 'figures', 'grader', 'grading', 'mistakes', 'mistakesync', 'papers', 'pool',
  ]);
  const allowedQuestionsWriters = new Set([
    'classroom', 'extract', 'figures', 'grader', 'grading', 'papers', 'pool',
  ]);
  const allowedLegacyMistakesUpdates = new Set([
    'backend-go/internal/extract/queries/papers_extract.sql',
    'backend-go/internal/figures/queries/figures_write.sql',
    'backend-go/internal/papers/queries/papers_write.sql',
    'backend-go/internal/pool/queries/questions_write.sql',
    'backend-go/internal/pool/queries/topics.sql',
  ]);

  const extraMistakes = [...mistakesWriters].filter((p) => !allowedMistakesWriters.has(p));
  const extraQuestions = [...questionsWriters].filter((p) => !allowedQuestionsWriters.has(p));
  const extraLegacyUpdates = [...legacyMistakesUpdates].filter((p) => !allowedLegacyMistakesUpdates.has(p));

  assert.deepEqual(extraMistakes, [], `New package(s) directly writing mistakes table: ${extraMistakes.join(', ')}`);
  assert.deepEqual(extraQuestions, [], `New package(s) directly writing questions table: ${extraQuestions.join(', ')}`);
  assert.deepEqual(extraLegacyUpdates, [], `New direct UPDATE mistakes in extract/figures/papers/pool: ${extraLegacyUpdates.join(', ')}`);
});

test('Shift-left v2 frontend AST guard: single-item DropdownMenuContent, hb-between/justify-between fragments, and UI jargon ratchet', () => {
  const tsxFiles = productionFiles('apps/web/src').filter(({ path }) => path.endsWith('.tsx'));
  const exportFrag = new Set();

  for (const { path, source } of tsxFiles) {
    const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    function collect(node) {
      if (ts.isFunctionDeclaration(node) && node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) && node.body) {
        for (const stmt of node.body.statements) {
          if (ts.isReturnStatement(stmt) && stmt.expression) {
            let expr = stmt.expression;
            while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
            if (ts.isJsxFragment(expr) && node.name) exportFrag.add(node.name.text);
          }
        }
      }
      ts.forEachChild(node, collect);
    }
    collect(sf);
  }

  // Legacy baselines strictly scoped to parallel U1-owned paths; U2 paths MUST be 0.
  const allowedSingleDropdownFiles = new Set([
    'apps/web/src/features/mistakes/WorksheetExportMenu.tsx',
  ]);
  const allowedBetweenCounts = new Map([
    ['apps/web/src/components/FileThumbStrip.tsx', 1],
    ['apps/web/src/features/auth/LoginPage.tsx', 2],
    ['apps/web/src/features/bank/BankResults.tsx', 1],
    ['apps/web/src/features/bank/Basket.tsx', 1],
    ['apps/web/src/features/batches/desk/UploadForm.tsx', 1],
    ['apps/web/src/features/mistakes/History.tsx', 2],
    ['apps/web/src/features/mistakes/Report.tsx', 1],
    ['apps/web/src/features/mistakes/workspace/NewMistakeDialog.tsx', 1],
    ['apps/web/src/features/paper-builder/PaperPhotoCaptureDialog.tsx', 1],
    ['apps/web/src/features/papers/PaperDeletion.tsx', 1],
    ['apps/web/src/features/papers/PoolPhotoUpload.tsx', 1],
    ['apps/web/src/features/papers/list/PaperHeader.tsx', 1],
    ['apps/web/src/features/papers/list/PaperList.tsx', 1],
    ['apps/web/src/features/papers/list/VisualFields.tsx', 2],
    ['apps/web/src/features/papers/list/WordFields.tsx', 2],
    ['apps/web/src/features/settings/RuleChoice.tsx', 1],
    ['apps/web/src/features/student/StudentShell.tsx', 1],
    ['apps/web/src/features/student/assignment/ScorecardTools.tsx', 1],
  ]);

  const jargonBlacklist = [
    '同题同版本合并计次',
    '缺少来源时按测评标题识别',
    '缺少难度与标签时按原分值估算',
    '接口仅返回部分样本',
    '录入学生名单（内部批改）',
    '今日（UTC）',
  ];
  const allowedJargonFiles = new Set([
    'apps/web/src/features/bank/Basket.tsx',
    'apps/web/src/features/mistakes/History.tsx',
    'apps/web/src/features/mistakes/Report.tsx',
  ]);

  const singleDropdownViolations = [];
  const betweenCounts = new Map();
  const jargonViolations = [];

  for (const { path, source } of tsxFiles) {
    for (const term of jargonBlacklist) {
      if (source.includes(term) && !allowedJargonFiles.has(path)) {
        jargonViolations.push(`${path}: forbidden UI jargon "${term}"`);
      }
    }
    if (path.includes('/papers/editor/') && source.includes('重建检索索引')) {
      if (path !== 'apps/web/src/features/papers/editor/PaperActions.tsx') {
        jargonViolations.push(`${path}: forbidden ops jargon "重建检索索引" in papers/editor`);
      }
    }

    const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    function visit(node) {
      if (ts.isJsxElement(node)) {
        const tag = node.openingElement.tagName.getText(sf);
        if (tag === 'DropdownMenuContent') {
          const items = node.children.filter(
            (c) =>
              (ts.isJsxElement(c) && c.openingElement.tagName.getText(sf) === 'DropdownMenuItem') ||
              (ts.isJsxSelfClosingElement(c) && c.tagName.getText(sf) === 'DropdownMenuItem'),
          );
          const hasMap = node.children.some(
            (c) => ts.isJsxExpression(c) && c.expression && /\.map\s*\(/.test(c.expression.getText(sf)),
          );
          const hasCond = node.children.some(
            (c) =>
              ts.isJsxExpression(c) &&
              c.expression &&
              (ts.isConditionalExpression(c.expression) ||
                (ts.isBinaryExpression(c.expression) &&
                  c.expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)),
          );
          if (items.length === 1 && !hasMap && !hasCond && !allowedSingleDropdownFiles.has(path)) {
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            singleDropdownViolations.push(`${path}:${line}`);
          }
        }

        const clsAttr = node.openingElement.attributes.properties.find(
          (p) => ts.isJsxAttribute(p) && p.name.text === 'className',
        );
        const clsText = clsAttr?.initializer ? clsAttr.initializer.getText(sf) : '';
        if (/\b(?:hb-between|justify-between)\b/.test(clsText)) {
          const meaningful = node.children.filter(
            (c) => !(ts.isJsxText(c) && !c.text.trim()) && !(ts.isJsxExpression(c) && !c.expression),
          );
          const hasFragChild = meaningful.some((c) => {
            if (ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c)) {
              const t = (ts.isJsxElement(c) ? c.openingElement : c).tagName.getText(sf);
              return exportFrag.has(t);
            }
            return false;
          });
          const staticElCount = meaningful.filter(
            (c) => ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c) || ts.isJsxFragment(c),
          ).length;
          if (hasFragChild || staticElCount > 2) {
            betweenCounts.set(path, (betweenCounts.get(path) ?? 0) + 1);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(sf);
  }

  assert.deepEqual(
    singleDropdownViolations,
    [],
    `Single-item DropdownMenuContent found (render a plain Button instead): ${singleDropdownViolations.join(', ')}`,
  );
  assert.deepEqual(jargonViolations, [], `UI jargon violations:\n${jargonViolations.join('\n')}`);

  const betweenRegressions = [];
  for (const [path, count] of betweenCounts) {
    const limit = allowedBetweenCounts.get(path) ?? 0;
    if (count > limit) betweenRegressions.push(`${path}: ${count} > ${limit}`);
  }
  assert.deepEqual(
    betweenRegressions,
    [],
    `hb-between/justify-between layout ratchet exceeded:\n${betweenRegressions.join('\n')}`,
  );
});
