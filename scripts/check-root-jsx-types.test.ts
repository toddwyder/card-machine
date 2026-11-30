import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkRootJsxTypes } from './check-root-jsx-types.ts';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CHECK_SCRIPT = join(REPO_ROOT, 'scripts/check-root-jsx-types.ts');

function fixture(tsconfig: unknown, manifest: unknown, name: string): string {
  const root = mkdtempSync(join(tmpdir(), `root-jsx-types-${name}-`));
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify(tsconfig));
  writeFileSync(join(root, 'package.json'), JSON.stringify(manifest));
  return root;
}

test('a program with no JSX needs no React types', () => {
  const root = fixture({ include: ['scripts/thing.ts'] }, { devDependencies: {} }, 'no-jsx');
  try {
    assert.deepEqual(checkRootJsxTypes(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('planting a JSX file in the root program without React types fails the check', () => {
  const root = fixture(
    { include: ['scripts/thing.ts', 'dashboard/app/run-view.tsx'] },
    { devDependencies: { '@types/node': '24.10.1' } },
    'plant',
  );
  try {
    const failures = checkRootJsxTypes(root);
    assert.equal(failures.length, 2);
    assert.match(failures[0], /@types\/react is missing/);
    assert.match(failures[0], /dashboard\/app\/run-view\.tsx/);
    assert.match(failures[0], /devDependencies/);
    assert.match(failures[1], /@types\/react-dom is missing/);

    const result = spawnSync(process.execPath, [CHECK_SCRIPT], { cwd: root, encoding: 'utf8' });
    assert.notEqual(result.status, 0, 'JSX without React types in the root install must fail');
    assert.match(result.stderr, /@types\/react is missing/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the types may sit in dependencies, but both must be there', () => {
  const both = fixture(
    { include: ['app/page.tsx'] },
    { dependencies: { '@types/react': '^19.3.3', '@types/react-dom': '^19.3.0' } },
    'both',
  );
  const one = fixture(
    { include: ['app/page.tsx'] },
    { devDependencies: { '@types/react': '^19.3.3' } },
    'one',
  );
  try {
    assert.deepEqual(checkRootJsxTypes(both), []);
    assert.deepEqual(
      checkRootJsxTypes(one).map(failure => failure.match(/@types\/react-dom/) !== null),
      [true],
    );
  } finally {
    rmSync(both, { recursive: true, force: true });
    rmSync(one, { recursive: true, force: true });
  }
});

test('the repository root passes with the JSX its program carries', () => {
  assert.deepEqual(checkRootJsxTypes(REPO_ROOT), []);
});
