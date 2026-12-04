import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { checkNoSelfHostedPr } from './no-self-hosted-pr.ts';

const repoRoot = join(import.meta.dirname, '..');
const cli = join(import.meta.dirname, 'no-self-hosted-pr.ts');

function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'no-self-hosted-pr-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file: string, content: string) => {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), content);
  };
  return { root, write };
}

const selfHosted = (trigger: string) => `name: checks
on:
${trigger}
jobs:
  test:
    runs-on: [self-hosted, card-machine]
    steps:
      - run: npm test
`;

test('the repository has no pull-request workflow on a self-hosted runner', () => {
  assert.deepEqual(checkNoSelfHostedPr(repoRoot), []);
});

test('planting a pull_request job on a self-hosted runner fails and names the line', (t) => {
  const f = fixture(t);
  f.write('.github/workflows/planted.yml', selfHosted('  pull_request:'));
  const failures = checkNoSelfHostedPr(f.root);
  assert.equal(failures.length, 1);
  assert.ok(failures[0].startsWith('.github/workflows/planted.yml:6:'), failures[0]);
  assert.ok(failures[0].includes('self-hosted'), failures[0]);

  const result = spawnSync(process.execPath, [cli, f.root], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes('planted.yml:6:'), result.stderr);
});

test('planting pull_request_target on a self-hosted runner fails too', (t) => {
  const f = fixture(t);
  f.write('.github/workflows/target.yml', selfHosted('  pull_request_target:\n    types: [opened]'));
  assert.equal(checkNoSelfHostedPr(f.root).length, 1);
});

test('an inline pull_request trigger on a self-hosted runner fails', (t) => {
  const f = fixture(t);
  f.write('.github/workflows/inline.yml', selfHosted('  [push, pull_request]'));
  assert.equal(checkNoSelfHostedPr(f.root).length, 1);
});

test('push and manual self-hosted workflows, and a GitHub-hosted pull request, pass', (t) => {
  const f = fixture(t);
  f.write('.github/workflows/deploy.yml', selfHosted('  push:\n    branches: [main]'));
  f.write('.github/workflows/manual.yml', selfHosted('  workflow_dispatch:'));
  f.write(
    '.github/workflows/pr.yml',
    `name: checks
on: pull_request
jobs:
  test:
    runs-on: ubuntu-22.04
    steps:
      - run: npm test
`,
  );
  assert.deepEqual(checkNoSelfHostedPr(f.root), []);
});

for (const runner of [
  'runs-on:\n      - self-hosted\n      - card-machine',
  '"runs-on": { group: private, labels: self-hosted }',
  'runs-on: ${{ matrix.runner }}\n    strategy:\n      matrix:\n        runner: [ubuntu-22.04, self-hosted]',
]) {
  test(`a non-inline runner declaration is checked: ${runner}`, (t) => {
    const f = fixture(t);
    f.write('.github/workflows/pr.yml', `on: # events\n  pull_request:\njobs:\n  test:\n    ${runner}\n    steps:\n      - run: npm test\n`);
    assert.ok(checkNoSelfHostedPr(f.root).length > 0);
  });
}

test('a step name naming this guard does not count as a runner label', (t) => {
  const f = fixture(t);
  f.write(
    '.github/workflows/pr.yml',
    `on: pull_request
jobs:
  test:
    runs-on: ubuntu-22.04
    steps:
      - name: Check no self-hosted runner on pull requests
        run: node checks/no-self-hosted-pr.ts
`,
  );
  assert.deepEqual(checkNoSelfHostedPr(f.root), []);
});

test('a comment naming a self-hosted runner on a pull-request workflow does not fail', (t) => {
  const f = fixture(t);
  f.write(
    '.github/workflows/pr.yml',
    `name: checks
on: pull_request
jobs:
  test:
    runs-on: ubuntu-22.04 # self-hosted is forbidden for pull requests
    steps:
      - run: npm test
`,
  );
  assert.deepEqual(checkNoSelfHostedPr(f.root), []);
});
