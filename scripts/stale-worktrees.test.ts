import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SCRATCH_MAX_AGE_MS, findStaleWorktrees, removeStaleWorktrees } from './stale-worktrees.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', ...args], { cwd, encoding: 'utf8' });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'stale-worktrees-'));
  const repo = join(root, 'repo');
  const scratch = join(root, 'julia-scratch');
  mkdirSync(repo, { recursive: true });
  mkdirSync(scratch, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  execFileSync('sh', ['-c', 'echo x > file'], { cwd: repo });
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'seed');
  const stale = join(scratch, 'card-jul-1-100');
  const fresh = join(scratch, 'card-jul-2-200');
  git(repo, 'worktree', 'add', '--detach', stale, 'main');
  git(repo, 'worktree', 'add', '--detach', fresh, 'main');
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  utimesSync(stale, old, old);
  return { root, repo, scratch, stale, fresh, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('a card worktree nobody has touched for a week is found and removed', () => {
  const { repo, scratch, stale, fresh, cleanup } = fixture();
  try {
    const found = findStaleWorktrees({ root: scratch, maxAgeMs: SCRATCH_MAX_AGE_MS });
    assert.deepEqual(found.map(worktree => worktree.name), ['card-jul-1-100']);
    assert.equal(found[0].repo, repo);

    const { removed, failed } = removeStaleWorktrees(found);
    assert.deepEqual(failed, []);
    assert.equal(removed.length, 1);
    assert.equal(existsSync(stale), false, 'the stale worktree is gone');

    const listed = git(repo, 'worktree', 'list', '--porcelain');
    assert.equal(listed.includes(stale), false, 'git no longer lists it');
    assert.equal(existsSync(fresh), true, 'this week’s worktree is left alone');
  } finally {
    cleanup();
  }
});

test('a worktree touched this week is kept', () => {
  const { scratch, stale, cleanup } = fixture();
  try {
    const now = new Date();
    utimesSync(stale, now, now);
    assert.deepEqual(findStaleWorktrees({ root: scratch }), []);
  } finally {
    cleanup();
  }
});
