import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { checkNoJuliaReach } from './check-no-julia-reach.ts';

const repoRoot = join(import.meta.dirname, '..');

test('repository has no reach into Julia repository', () => {
  assert.deepEqual(checkNoJuliaReach(repoRoot), []);
});

test('planted reach into Julia repository fails and names the reach', t => {
  const dir = mkdtempSync(join(tmpdir(), 'no-julia-reach-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const rel of [
    'machine/planted.mjs',
    'dashboard/lib/planted.mjs',
    'scripts/planted.test.mjs',
  ]) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), `import { read } from '../../${'julia'}-next/lib/recipes.js';\n`);
  }

  const failures = checkNoJuliaReach(dir);
  assert.match(failures.join('\n'), /machine\/planted\.mjs:1:/);
  assert.match(failures.join('\n'), /dashboard\/lib\/planted\.mjs:1:/);
  assert.match(failures.join('\n'), /scripts\/planted\.test\.mjs:1:/);
  assert.match(failures.join('\n'), new RegExp(`${'julia'}-next`));
});

test('a sibling import inside the dashboard is not a reach', t => {
  const dir = mkdtempSync(join(tmpdir(), 'no-julia-reach-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'dashboard/app/api/run-view'), { recursive: true });
  writeFileSync(
    join(dir, 'dashboard/app/api/run-view/route.js'),
    "import { read } from '../../../lib/run-view-server.mjs';\n",
  );
  writeFileSync(join(dir, 'dashboard/app/page.jsx'), "import { read } from '../lib/run-view-server.mjs';\n");

  assert.deepEqual(checkNoJuliaReach(dir), []);
});

test('a sibling import that climbs past the repository root fails', t => {
  const dir = mkdtempSync(join(tmpdir(), 'no-julia-reach-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'lib'), { recursive: true });
  writeFileSync(join(dir, 'lib/planted.mjs'), "import { read } from '../../lib/recipes.js';\n");

  const failures = checkNoJuliaReach(dir);
  assert.match(failures.join('\n'), /lib\/planted\.mjs:1: relative import past the repository root/);
});

test('a file of this repository called julia-something is not a reach', t => {
  const dir = mkdtempSync(join(tmpdir(), 'no-julia-reach-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'scripts/server'), { recursive: true });
  writeFileSync(join(dir, 'scripts/julia-runner-app.mjs'), 'export const sign = 1;\n');
  writeFileSync(
    join(dir, 'scripts/server/minter.ts'),
    "import { sign } from '../julia-runner-app.mjs';\n",
  );

  assert.deepEqual(checkNoJuliaReach(dir), []);
});

test('a relative import to a julia-named path that is not in this checkout still fails', t => {
  const dir = mkdtempSync(join(tmpdir(), 'no-julia-reach-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'scripts/server'), { recursive: true });
  writeFileSync(
    join(dir, 'scripts/server/minter.ts'),
    "import { sign } from '../julia-runner-app.mjs';\n",
  );

  const failures = checkNoJuliaReach(dir);
  assert.ok(
    failures.join('\n').includes('scripts/server/minter.ts:1: julia-next local checkout path'),
    failures.join('\n'),
  );
});
