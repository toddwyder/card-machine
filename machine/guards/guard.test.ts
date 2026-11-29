// The guards on the machine workflow folder. Each plant is a file that a change could add;
// the test proves the stock oxlint and dependency-cruiser settings catch it and name the rule.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const FIXTURES = join(REPO_ROOT, 'machine/guards/fixtures');
const DEPCRUISE = join(REPO_ROOT, 'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs');
const CRUISE_CONFIG = join(REPO_ROOT, '.dependency-cruiser.mjs');
const OXLINT = join(REPO_ROOT, 'node_modules/oxlint/bin/oxlint');
const LINT_CONFIG = join(REPO_ROOT, '.oxlintrc.json');
const FRAMEWORK_PLUGIN = join(REPO_ROOT, 'scripts/oxlint-framework-plugin.ts');

type Diagnostic = { code: string; message: string; filename: string };
type LintResult = { status: number | null; diagnostics: Diagnostic[]; report: string };

const scaffold = (): string => mkdtempSync(join(tmpdir(), 'flow-guard-lint-'));

const withScaffold = (run: (root: string) => void): void => {
  const root = scaffold();
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

// oxlint reads the flow rules from the repository's own config, so the plants are graded by the
// settings that ship. The plugin path is absolute because the scaffold sits outside the repository.
const writeLintConfig = (root: string): void => {
  const config = JSON.parse(readFileSync(LINT_CONFIG, 'utf8')) as Record<string, unknown>;
  writeFileSync(join(root, 'oxlint.json'), JSON.stringify({ ...config, jsPlugins: [FRAMEWORK_PLUGIN] }));
};

// A folder with no lintable file makes oxlint print a sentence instead of the JSON report.
const claimedDiagnostics = (stdout: string): Diagnostic[] => {
  if (!stdout.trimStart().startsWith('{')) return [];
  return (JSON.parse(stdout) as { diagnostics: Diagnostic[] }).diagnostics;
};

const lint = (root: string): LintResult => {
  writeLintConfig(root);
  const result = spawnSync(process.execPath, [OXLINT, '--config', 'oxlint.json', '--format', 'json', 'machine/flow'], {
    cwd: root,
    encoding: 'utf8',
  });
  const report = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const diagnostics = claimedDiagnostics(result.stdout ?? '');
  return { status: result.status, diagnostics, report };
};

// oxlint reports a rule as plugin(rule). The stock eslint plugin keeps the bare name that the
// guard has always named; a local plugin is written the way the config writes it.
const ruleOf = (code: string): string => {
  const matched = code.match(/^([^(]+)\((.*)\)$/);
  if (!matched) return code;
  const [, plugin, rule] = matched;
  return plugin === 'eslint' ? rule : `${plugin}/${rule}`;
};

const hitsOf = (result: LintResult, rule: string): Diagnostic[] =>
  result.diagnostics.filter((diagnostic) => ruleOf(diagnostic.code) === rule);

const lintFixture = (kind: string): LintResult => {
  const root = scaffold();
  try {
    cpSync(join(FIXTURES, 'eslint', kind), root, { recursive: true });
    return lint(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const plant = (text: string): LintResult => {
  const root = scaffold();
  try {
    mkdirSync(join(root, 'machine/flow'), { recursive: true });
    writeFileSync(join(root, 'machine/flow/plant.mjs'), text);
    return lint(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const cruise = (cwd: string): { status: number | null; report: string } => {
  const result = spawnSync(process.execPath, [DEPCRUISE, '--config', CRUISE_CONFIG, 'machine/flow', 'machine/flow/run.mjs'], {
    cwd,
    encoding: 'utf8',
  });
  return { status: result.status, report: `${result.stdout ?? ''}${result.stderr ?? ''}` };
};

const cruiseFixture = (kind: string): { status: number | null; report: string } => cruise(join(FIXTURES, 'depcruise', kind));

test('a plain timer fails the folder guard and names no-restricted-globals', () => {
  const result = lintFixture('timer');
  const hits = hitsOf(result, 'no-restricted-globals');
  assert.equal(hits.length, 1, 'the plant fails once');
  assert.match(hits[0].message, /setTimeout/);
});

test('a timer scheduled through setImmediate fails the folder guard too', () => {
  const result = lintFixture('set-immediate');
  const hits = hitsOf(result, 'no-restricted-globals');
  assert.equal(hits.length, 1, 'the plant fails once');
  assert.match(hits[0].message, /setImmediate/);
});

test('a retry loop controlled by a variable fails the folder guard and names the no-loops rule', () => {
  const result = lintFixture('variable-loop');
  const hits = hitsOf(result, 'framework/no-loops');
  assert.equal(hits.length, 1, 'the plant fails once');
  assert.match(hits[0].message, /while loops/);
});

test('a clock aliased into a variable still fails the folder guard', () => {
  const result = lintFixture('aliased-clock');
  const hits = hitsOf(result, 'no-restricted-globals');
  assert.equal(hits.length, 1, 'the plant fails once');
  assert.match(hits[0].message, /setTimeout/);
});

test('a comment that switches a guard off fails the folder guard unless it names a rule and a reason', () => {
  const undescribed = hitsOf(plant('/* eslint-disable max-lines */\nexport const plant = true;\n'), 'framework/described-disables');
  assert.equal(undescribed.length, 1, 'the unnamed plant fails once');
  assert.match(undescribed[0].message, /description/);

  const described = plant('/* eslint-disable max-lines -- the plant stays under the limit */\nexport const plant = true;\n');
  assert.deepEqual(described.diagnostics, [], 'a described disable is allowed');
});

test('a hand-built progress file fails the folder guard and names no-restricted-imports', () => {
  const result = lintFixture('file-write');
  const hits = hitsOf(result, 'no-restricted-imports');
  assert.equal(hits.length, 1, 'the plant fails once');
  assert.match(hits[0].message, /writeFileSync/);
});

test('the clean plant passes the folder guard with no message', () => {
  const result = lintFixture('clean');
  assert.deepEqual(result.diagnostics, []);
});

test('the folder guard covers the flow definitions and leaves the runner files alone', () => {
  const plantText = 'setTimeout(() => {}, 0);\n';
  const root = scaffold();
  try {
    mkdirSync(join(root, 'machine/flow'), { recursive: true });
    const files = ['workflow', 'steps', 'agents', 'schema', 'mastra', 'run', 'start', 'scratch', 'workflow.test'];
    for (const file of files) writeFileSync(join(root, `machine/flow/${file}.mjs`), plantText);
    const flagged = lint(root).diagnostics.map((diagnostic) => diagnostic.filename).sort();
    assert.deepEqual(flagged, [
      'machine/flow/agents.mjs',
      'machine/flow/mastra.mjs',
      'machine/flow/schema.mjs',
      'machine/flow/steps.mjs',
      'machine/flow/workflow.mjs',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a missing or empty workflow folder fails the oxlint step', () => {
  withScaffold((root) => {
    for (const folder of [join(root, 'machine/flow'), '']) {
      if (folder) mkdirSync(folder, { recursive: true });
      const result = lint(root);
      assert.notEqual(result.status, 0, `the folder ${folder ? 'empty of code' : 'missing'} cannot pass`);
    }
  });
});

test('a piece that reaches an old stage fails the dependency check and names flow-reaches-no-old-stage', () => {
  const result = cruiseFixture('old-stage');
  assert.notEqual(result.status, 0);
  const hits = result.report.match(/flow-reaches-no-old-stage/g) ?? [];
  assert.equal(hits.length, 1, 'the plant fails once');
  assert.match(result.report, /machine\/merge\/gate\.mjs/);
});

test('a library outside the allowed set fails the dependency check and names flow-imports-only-allowed-packages', () => {
  const result = cruiseFixture('disallowed-package');
  assert.notEqual(result.status, 0);
  const hits = result.report.match(/flow-imports-only-allowed-packages/g) ?? [];
  assert.equal(hits.length, 1, 'the plant fails once');
  assert.match(result.report, /node_modules\/next/);
});

test('a piece the entry cannot reach fails the dependency check and names flow-piece-reachable-from-entry', () => {
  const result = cruiseFixture('unreachable');
  assert.notEqual(result.status, 0);
  const hits = result.report.match(/flow-piece-reachable-from-entry/g) ?? [];
  assert.equal(hits.length, 1, 'the plant fails once');
  assert.match(result.report, /machine\/flow\/orphan\.mjs/);
});

test('the clean tree passes the dependency check', () => {
  const root = mkdtempSync(join(tmpdir(), 'flow-guard-clean-'));
  try {
    cpSync(join(FIXTURES, 'depcruise', 'clean'), root, { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture', private: true, type: 'module', dependencies: { zod: '*' } }));
    const result = cruise(root);
    assert.equal(result.status, 0, result.report);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a missing entry or an empty workflow folder fails the dependency check', () => {
  for (const [label, files] of [
    ['without the entry', { 'machine/flow/piece.mjs': 'export const piece = true;\n' }],
    ['empty of code', { 'machine/flow': null }],
  ] as [string, Record<string, string | null>][]) {
    const root = mkdtempSync(join(tmpdir(), 'flow-guard-cruise-'));
    try {
      for (const [path, text] of Object.entries(files)) {
        if (text === null) mkdirSync(join(root, path), { recursive: true });
        else {
          mkdirSync(join(root, 'machine/flow'), { recursive: true });
          writeFileSync(join(root, path), text);
        }
      }
      const result = cruise(root);
      assert.notEqual(result.status, 0, `${label} cannot pass`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('the stock ChatGPT subscription provider passes the dependency check', () => {
  const result = cruiseFixture('codex-provider');
  assert.equal(result.status, 0, result.report);
});

test('the subscription provider exception keeps the rest of Mastra Code forbidden', () => {
  for (const kind of ['code-sdk-root', 'code-sdk-auth']) {
    const result = cruiseFixture(kind);
    assert.notEqual(result.status, 0, result.report);
    assert.match(result.report, /flow-denies-mastra-code-sdk/);
  }
});

test('an imported npm package absent from package.json fails the dependency check and names no-non-package-json', () => {
  const root = mkdtempSync(join(tmpdir(), 'flow-guard-non-pkg-'));
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture', private: true, type: 'module' }));
    mkdirSync(join(root, 'app'), { recursive: true });
    mkdirSync(join(root, 'node_modules/undeclared-pkg'), { recursive: true });
    writeFileSync(
      join(root, 'node_modules/undeclared-pkg/package.json'),
      JSON.stringify({ name: 'undeclared-pkg', version: '1.0.0', main: 'index.js' }),
    );
    writeFileSync(join(root, 'node_modules/undeclared-pkg/index.js'), 'export const x = 1;\n');
    writeFileSync(join(root, 'app/sample.mjs'), "import 'undeclared-pkg';\n");
    const result = spawnSync(process.execPath, [DEPCRUISE, '--config', CRUISE_CONFIG, 'app'], {
      cwd: root,
      encoding: 'utf8',
    });
    const report = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    assert.notEqual(result.status, 0, report);
    assert.match(report, /no-non-package-json/);
    assert.match(report, /undeclared-pkg/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
