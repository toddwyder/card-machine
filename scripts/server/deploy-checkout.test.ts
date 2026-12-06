import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const cli = join(import.meta.dirname, 'deploy-checkout.ts');

function gitIn(root: string): (args: string[]) => string {
  return args => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

// The deploy runs with no user identity and no global config at all, which is the environment the
// stash has to work in: git falls back to a `git stash <git@stash>` identity of its own.
const DEPLOY_ENV = {
  PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
  HOME: process.env.HOME ?? '/home/ubuntu',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
};

// A checkout shaped like the live one: sitting on an older commit with hand edits to a file the
// merged commit also changes, plus a new file the deploy has never seen.
function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'deploy-checkout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = gitIn(root);
  git(['init', '--quiet']);
  git(['config', 'user.name', 'guard-test']);
  git(['config', 'user.email', 'guard-test@localhost']);
  writeFileSync(join(root, 'unit.service'), 'shipped\n');
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'first']);
  const older = git(['rev-parse', 'HEAD']);
  writeFileSync(join(root, 'unit.service'), 'shipped, changed by the merge\n');
  git(['commit', '--quiet', '-am', 'second']);
  const merged = git(['rev-parse', 'HEAD']);
  git(['checkout', '--quiet', '-b', 'slice', older]);
  writeFileSync(join(root, 'unit.service'), 'edited by hand\n');
  writeFileSync(join(root, 'new-file.ts'), 'hand-written\n');
  const run = () => spawnSync(process.execPath, [cli, '--sha', merged], { cwd: root, encoding: 'utf8', timeout: 20000, env: DEPLOY_ENV });
  return { root, git, older, merged, run };
}

test('a checkout holding work is moved to the merged commit and the work is saved, not deleted', t => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.git(['rev-parse', 'HEAD']), f.merged);
  assert.equal(f.git(['status', '--porcelain']), '');
  assert.ok(result.stdout.includes('::warning::'), result.stdout);
  // Named exactly, both the edit the merge would have overwritten and the file it never knew about:
  // a listing that mangles a path is a listing nobody can recover work from.
  assert.ok(result.stdout.includes('unit.service, new-file.ts'), result.stdout);
  const stash = f.git(['stash', 'list']);
  assert.ok(stash.includes(`deploy ${f.merged}: work displaced by the deploy`), stash);
  // Recoverable: back on the older commit, the stash puts both the edit and the new file back.
  f.git(['checkout', '--quiet', f.older]);
  f.git(['stash', 'pop']);
  assert.equal(readFileSync(join(f.root, 'unit.service'), 'utf8'), 'edited by hand\n');
  assert.equal(readFileSync(join(f.root, 'new-file.ts'), 'utf8'), 'hand-written\n');
});

test('a clean checkout moves without leaving a stash behind', t => {
  const f = fixture(t);
  f.git(['restore', '.']);
  rmSync(join(f.root, 'new-file.ts'));
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.git(['rev-parse', 'HEAD']), f.merged);
  assert.equal(f.git(['stash', 'list']), '');
  assert.equal(result.stdout.includes('::warning::'), false, result.stdout);
});

test('a commit that is not in the checkout is refused instead of reporting success', t => {
  const f = fixture(t);
  const result = spawnSync(process.execPath, [cli, '--sha', 'a'.repeat(40)], { cwd: f.root, encoding: 'utf8', timeout: 20000, env: DEPLOY_ENV });
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes('a'.repeat(40)), result.stderr);
  assert.equal(f.git(['rev-parse', 'HEAD']), f.older);
});

test('the sha is required', t => {
  const f = fixture(t);
  const result = spawnSync(process.execPath, [cli], { cwd: f.root, encoding: 'utf8', timeout: 20000, env: DEPLOY_ENV });
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes('--sha'), result.stderr);
});
