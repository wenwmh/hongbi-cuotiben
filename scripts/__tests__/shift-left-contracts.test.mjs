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
      // Ignore local ref cache writes like quickCreatedStrategyRef.current = { promptTemplateId: createdBatch.promptTemplateId ... }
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

test('Frontend pool assembly gates unverified questions and batch remediation filters settled samples', () => {
  let sawVerifiedPoolAssemblyGate = false;
  let sawSettledRemediationFilter = false;

  for (const { path, source } of productionFiles('apps/web/src')) {
    if (
      path === 'apps/web/src/features/bank/catalog.ts' &&
      source.includes('isAssemblablePoolQuestion') &&
      source.includes("q.poolStatus !== 'verified'") &&
      source.includes('冲突待核') &&
      source.includes('未经数值沙箱验证')
    ) {
      sawVerifiedPoolAssemblyGate = true;
    }
    if (path === 'apps/web/src/features/batches/batchRemediationHelpers.ts') {
      if (source.includes('s.settled !== false') && source.includes('canAssembleRemediationQuestion')) {
        sawSettledRemediationFilter = true;
      }
    }
  }

  assert.equal(
    sawVerifiedPoolAssemblyGate,
    true,
    "apps/web/src/features/bank must enforce poolStatus === 'verified' for paper assembly",
  );
  assert.equal(
    sawSettledRemediationFilter,
    true,
    'BatchRemediationModal.tsx must reject unsettled samples (s.settled === false)',
  );
});
