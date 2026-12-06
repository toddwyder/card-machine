import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/deploy-mission-control.yml', import.meta.url), 'utf8');
const opening = "node --input-type=module <<'NODE'\n";
const closing = '\n          NODE';
const openingAt = workflow.indexOf(opening);
assert.ok(openingAt >= 0, 'the workflow must verify the served build');
const closingAt = workflow.indexOf(closing, openingAt + opening.length);
assert.ok(closingAt >= 0, 'the verification block must end');
const verification = workflow.slice(openingAt + opening.length, closingAt)
  .split('\n')
  .map(line => (line.startsWith('          ') ? line.slice(10) : line))
  .join('\n');

function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'deploy-verification-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'dashboard/.next'), { recursive: true });
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'dashboard/.next/BUILD_ID'), 'new-build');
  writeFileSync(join(root, 'bin/systemctl'), '#!/bin/sh\nprintf "123\\n"\n');
  chmodSync(join(root, 'bin/systemctl'), 0o755);
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=guard-test', '-c', 'user.email=guard-test@localhost', 'commit', '--quiet', '--allow-empty', '-m', 'fixture'], { cwd: root });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  writeFileSync(join(root, 'verify.mjs'), verification);
  writeFileSync(join(root, 'preload.mjs'), `import timers from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';
timers.setTimeout = async () => {};
syncBuiltinESMExports();
globalThis.fetch = async () => new Response('0:' + JSON.stringify({ b: process.env.TEST_SERVED_BUILD }) + '\\n', {
  status: 200, headers: { 'content-type': process.env.TEST_CONTENT_TYPE ?? 'text/x-component' },
});
`);
  const run = (overrides: Record<string, string> = {}) => spawnSync(process.execPath, ['--import', join(root, 'preload.mjs'), join(root, 'verify.mjs')], {
    cwd: root,
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, DEPLOY_HEAD: head, DEPLOY_PREVIOUS: 'previous', TEST_SERVED_BUILD: 'new-build', ...overrides },
  });
  return { root, run, head };
}

test('deployment records the commit only when HTTP serves the built identity', t => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const record = JSON.parse(readFileSync(join(f.root, '.artifacts/mission-control-build.json'), 'utf8'));
  assert.equal(record.commit, f.head);
  assert.equal(record.buildId, 'new-build');
  assert.equal(record.pid, 123);
});

test('HTTP 200 from an older build never records a successful deployment', t => {
  const f = fixture(t);
  const result = f.run({ TEST_SERVED_BUILD: 'old-build' });
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes('Expected build new-build; served old-build'), result.stderr);
  assert.equal(existsSync(join(f.root, '.artifacts/mission-control-build.json')), false);
});

test('HTTP 200 without the RSC content type is not deployment evidence', t => {
  const f = fixture(t);
  const result = f.run({ TEST_CONTENT_TYPE: 'text/html' });
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes('without an RSC payload'), result.stderr);
  assert.equal(existsSync(join(f.root, '.artifacts/mission-control-build.json')), false);
});

test('a moved checkout cannot be recorded under the triggering commit', t => {
  const f = fixture(t);
  const result = f.run({ DEPLOY_HEAD: 'a'.repeat(40) });
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes('Checkout moved'), result.stderr);
  assert.equal(existsSync(join(f.root, '.artifacts/mission-control-build.json')), false);
});

test('the self-hosted deploy runs only on main and selects the triggering SHA', () => {
  assert.ok(workflow.includes("if: github.ref == 'refs/heads/main'"), 'the deploy runs on main');
  // The move is a tested module rather than two lines of shell: it has to save a dirty checkout's
  // work instead of failing, and `scripts/server/deploy-checkout.test.ts` proves that on a fixture.
  // The module is read out of the commit being deployed, never run from the working tree: the step
  // that moves the checkout cannot live in the tree it is moving. Running it from the tree failed
  // the deploy of the very commit that introduced it (run 47614043455, "Cannot find module
  // /home/ubuntu/card-machine/scripts/server/deploy-checkout.ts").
  assert.ok(workflow.includes('git show "$GITHUB_SHA:scripts/server/deploy-checkout.ts" > "$mover"'), 'the deploy reads the mover from the triggering commit');
  assert.ok(workflow.includes('node "$mover" --sha "$GITHUB_SHA"'), 'the deploy moves the checkout to the triggering commit');
  assert.ok(!workflow.includes('node scripts/server/deploy-checkout.ts'), 'the deploy never runs the mover out of the tree it is about to move');
  assert.ok(workflow.includes('git -c credential.helper= -c http.extraHeader= fetch'), 'the deploy fetches without credentials');
  assert.ok(!workflow.includes('pull_request'), 'the deploy never runs for a pull request');
});
