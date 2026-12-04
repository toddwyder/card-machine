// The guard that keeps every code file reached from a live entry point. Each plant is a file a
// change could add; the test proves dependency-cruiser's own settings catch it and name the rule.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const FIXTURES = join(REPO_ROOT, 'machine/guards/fixtures/reach');
const DEPCRUISE = join(REPO_ROOT, 'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs');
const CRUISE_CONFIG = join(REPO_ROOT, '.dependency-cruiser.ts');

const PLANT_PACKAGE = JSON.stringify({ name: 'plant', private: true, type: 'module' });

const cruise = (cwd: string): { status: number | null; report: string } => {
  const result = spawnSync(process.execPath, [DEPCRUISE, '--config', CRUISE_CONFIG, '.'], { cwd, encoding: 'utf8' });
  return { status: result.status, report: `${result.stdout ?? ''}${result.stderr ?? ''}` };
};

const inScaffold = (files: Record<string, string>, run: (root: string) => void): void => {
  const root = mkdtempSync(join(tmpdir(), 'reach-guard-'));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    writeFileSync(join(root, 'package.json'), PLANT_PACKAGE);
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const cruiseFixture = (kind: string): { status: number | null; report: string } => {
  const root = mkdtempSync(join(tmpdir(), `reach-guard-${kind}-`));
  try {
    cpSync(join(FIXTURES, kind), root, { recursive: true });
    writeFileSync(join(root, 'package.json'), PLANT_PACKAGE);
    return cruise(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test('a code file nothing reaches fails the guard and is named', () => {
  const result = cruiseFixture('orphan');
  assert.notEqual(result.status, 0);
  const hits = result.report.match(/no-code-outside-a-live-entry-point/g) ?? [];
  assert.equal(hits.length, 1, 'the plant fails once');
  assert.match(result.report, /scripts\/orphan\.ts/);
});

test('a file an entry point imports passes the guard', () => {
  const result = cruiseFixture('clean');
  assert.equal(result.status, 0, result.report);
});

test('a file the entry reaches through a second file passes the guard', () => {
  inScaffold(
    {
      'dashboard/app/api/start/route.ts': "import './runner/turn.mjs';\n",
      'dashboard/app/api/start/runner/turn.mjs': "import './record.mjs';\n",
      'dashboard/app/api/start/runner/record.mjs': 'export const record = true;\n',
    },
    (root) => {
      const result = cruise(root);
      assert.equal(result.status, 0, result.report);
    },
  );
});

test('an imported npm package absent from package.json fails the guard and names no-non-package-json', () => {
  inScaffold(
    {
      'node_modules/undeclared-pkg/package.json': JSON.stringify({ name: 'undeclared-pkg', version: '1.0.0', main: 'index.js' }),
      'node_modules/undeclared-pkg/index.js': 'export const x = 1;\n',
      'dashboard/app/api/start/route.ts': "import 'undeclared-pkg';\n",
    },
    (root) => {
      const result = cruise(root);
      assert.notEqual(result.status, 0, result.report);
      assert.match(result.report, /no-non-package-json/);
      assert.match(result.report, /undeclared-pkg/);
    },
  );
});
