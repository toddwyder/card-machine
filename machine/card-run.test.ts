import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { makeWorktree } from './card-run.ts';
import { scratchDir } from '../scripts/scratch-dir.mjs';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function write(root: string, path: string, content: string): void {
  const file = join(root, path);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content);
}

// A run starts from main as GitHub has it, not from whatever the server's own `main` was left on.
// The local clone here is deliberately behind its origin, which is the state a merge on GitHub
// leaves the server in when nothing pulls it.
test('a run worktrees the main origin has, not the stale one on the server', t => {
  const root = mkdtempSync(join(scratchDir, 'card-run-worktree-'));
  const startedAt = 1_700_000_000_000 + Math.floor(Math.random() * 1_000_000);
  const worktree = join(scratchDir, `card-jul-426-${startedAt}`);
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(worktree, { recursive: true, force: true });
  });
  const origin = join(root, 'origin.git');
  const seed = join(root, 'seed');
  const server = join(root, 'server');
  git(root, 'init', '--bare', '--initial-branch=main', origin);
  git(root, 'clone', origin, seed);
  git(seed, 'config', 'user.email', 'test@example.com');
  git(seed, 'config', 'user.name', 'Test');
  write(seed, 'README.md', 'first\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-m', 'first');
  git(seed, 'push', 'origin', 'main');
  git(root, 'clone', origin, server);

  write(seed, 'README.md', 'merged on GitHub\n');
  git(seed, 'commit', '-am', 'second');
  git(seed, 'push', 'origin', 'main');
  const merged = git(seed, 'rev-parse', 'HEAD');
  assert.notEqual(git(server, 'rev-parse', 'main'), merged);

  const made = makeWorktree({ repo: server, card: { identifier: 'JUL-426', title: 'Test' }, startedAt });

  assert.equal(made.base, merged);
  assert.equal(git(made.path, 'rev-parse', 'HEAD'), merged);
  assert.ok(existsSync(join(made.path, 'README.md')));
});
