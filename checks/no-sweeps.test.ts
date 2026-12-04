import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { checkNoSweeps } from './no-sweeps.ts';

const repoRoot = join(import.meta.dirname, '..');
const cli = join(import.meta.dirname, 'no-sweeps.ts');

function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'no-sweeps-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file: string, content: string) => {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), content);
  };
  return { root, write };
}

const deploy = `name: deploy
on:
  push:
    branches: [main]
jobs:
  deploy:
    runs-on: [self-hosted, card-machine]
    steps:
      - run: npm ci --include=dev
      - run: systemctl --user restart card-machine-run-view.service
`;

test('the repository has no sweeping machine code or workflow step', () => {
  assert.deepEqual(checkNoSweeps(repoRoot), []);
});

test('a restart and this run\'s own unit or directory are allowed', t => {
  const f = fixture(t);
  f.write('.github/workflows/deploy.yml', deploy);
  f.write('machine/own-run.ts', `import { rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
execFileSync('systemctl', ['--user', 'stop', \`card-\${runId}-owner-1\`]);
rmSync(\`/home/ubuntu/.local/state/julia-scratch/card-\${runId}/evidence\`, { recursive: true, force: true });
`);
  assert.deepEqual(checkNoSweeps(f.root), []);
});

test('planted kills, unit stops and deletions in machine code fail and name their lines', t => {
  const f = fixture(t);
  f.write('machine/planted-sweep.ts', `import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
process.kill(pid, 'SIGKILL');
rmSync('/home/ubuntu/card-machine/.artifacts/run-view', { recursive: true, force: true });
execFileSync('systemctl', ['--user', 'stop', 'card-machine-mastra.service']);
`);
  const failures = checkNoSweeps(f.root);
  const text = failures.join('\n');
  assert.equal(failures.length, 3, text);
  assert.ok(text.includes('machine/planted-sweep.ts:3: code kills a process'), text);
  assert.ok(text.includes('machine/planted-sweep.ts:4: code deletes outside'), text);
  assert.ok(text.includes('machine/planted-sweep.ts:5: code stops a unit outside'), text);

  const result = spawnSync(process.execPath, [cli, f.root], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes('planted-sweep.ts:3:'), result.stderr);
});

test('a workflow that stops the runner or sweeps a server folder fails', t => {
  const f = fixture(t);
  f.write('.github/workflows/deploy.yml', `${deploy}      - run: systemctl --user stop github-actions-runner.service
      - run: rm -rf /home/ubuntu/julia-scratch/old-run
`);
  const failures = checkNoSweeps(f.root);
  const text = failures.join('\n');
  assert.equal(failures.length, 2, text);
  assert.ok(text.includes('deploy.yml:11: code stops a unit outside'), text);
  assert.ok(text.includes('deploy.yml:12: code deletes outside'), text);
});

for (const source of [
  "process.kill(\n  pid,\n  'SIGKILL'\n);",
  "rmSync(\n  '/home/ubuntu/card-machine',\n  { recursive: true }\n);",
  "execFileSync('systemctl', [\n  '--user',\n  'stop',\n  'github-actions-runner.service',\n]);",
  "process.kill(pid, 0); process.kill(pid, 'SIGKILL');",
  "rmSync('/home/ubuntu/card-machine'); rmSync(`/home/ubuntu/.local/state/julia-scratch/${runId}/evidence`);",
  "execFileSync('systemctl', ['stop', `card-${runId}-owner`, 'github-actions-runner.service']);",
  "import { rmSync as remove } from 'node:fs';\nremove('/home/ubuntu/card-machine');",
  "await rm('/home/ubuntu/card-machine', { recursive: true });",
  "execSync('systemctl --user stop github-actions-runner.service');",
  "spawnSync('kill', [pid]);",
  "execFileSync('systemctl', ['stop', `card-${runId}-owner`, outsideUnit]);",
  "rmSync(`/home/ubuntu/.local/state/julia-scratch/card-${runId}/..`, { recursive: true });",
]) {
  test(`destructive operations cannot hide behind line breaks or a safe neighbor: ${source}`, t => {
    const f = fixture(t);
    f.write('machine/planted.ts', source);
    assert.ok(checkNoSweeps(f.root).length > 0);
  });
}

test('a workflow cannot delete a path just by omitting rm flags', t => {
  const f = fixture(t);
  f.write('.github/workflows/deploy.yml', `${deploy}      - run: rm /home/ubuntu/important\n`);
  assert.ok(checkNoSweeps(f.root).length > 0);
});

test('a probe that sends signal zero and a comment about killing do not fail', t => {
  const f = fixture(t);
  f.write('machine/probe.ts', `// The old machine killed the runner here.
process.kill(pid, 0);
`);
  assert.deepEqual(checkNoSweeps(f.root), []);
});
