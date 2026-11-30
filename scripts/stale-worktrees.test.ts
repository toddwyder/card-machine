import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SCRATCH_MAX_AGE_MS, findStaleWorktrees, removeStaleWorktrees } from './stale-worktrees.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', ...args], { cwd, encoding: 'utf8' });

// Every folder and file in the worktree is aged, because the folder's own time no longer decides.
function backdateTree(path: string, when: Date): void {
  utimesSync(path, when, when);
  if (!statSync(path).isDirectory()) return;
  for (const name of readdirSync(path)) backdateTree(join(path, name), when);
}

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
  backdateTree(stale, old);
  return { root, repo, scratch, stale, fresh, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('a card worktree nobody has touched for a week is found and removed', () => {
  const { root, repo, scratch, stale, fresh, cleanup } = fixture();
  try {
    const found = findStaleWorktrees({ root: scratch, maxAgeMs: SCRATCH_MAX_AGE_MS });
    assert.deepEqual(found.map(worktree => worktree.name), ['card-jul-1-100']);
    assert.equal(found[0].repo, repo);

    const { removed, failed } = removeStaleWorktrees(found, undefined, { logPath: join(root, 'deletions.log') });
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

test('a worktree edited two levels down today is kept though its folder is eight days old', () => {
  const { scratch, stale, cleanup } = fixture();
  try {
    const deep = join(stale, 'src', 'nested');
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, 'a.ts'), 'export const a = 1;\n');
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(join(deep, 'a.ts'), old, old);
    utimesSync(deep, old, old);
    utimesSync(join(stale, 'src'), old, old);
    utimesSync(stale, old, old);

    assert.deepEqual(findStaleWorktrees({ root: scratch }).map(worktree => worktree.name), ['card-jul-1-100'], 'nothing edited since is stale');

    writeFileSync(join(deep, 'a.ts'), 'export const a = 2;\n');
    utimesSync(deep, old, old);
    utimesSync(stale, old, old);
    assert.deepEqual(findStaleWorktrees({ root: scratch }), [], 'an edit deep inside keeps the worktree');
  } finally {
    cleanup();
  }
});

test('removing a stale worktree writes its path, size, last change and owner to the deletion log', () => {
  const { root, scratch, cleanup } = fixture();
  const logPath = join(root, 'deletions.log');
  try {
    const found = findStaleWorktrees({ root: scratch });
    assert.equal(found.length, 1);

    removeStaleWorktrees(found, undefined, { logPath });
    const lines = readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
    assert.equal(lines.length, 1, `one line per deletion, got ${lines.join(' | ')}`);
    const line = JSON.parse(lines[0]);
    assert.equal(line.path, found[0].path);
    assert.equal(line.owner, 'repo');
    assert.ok(line.sizeMb >= 0);
    assert.ok(Date.parse(line.at) > 0);
    assert.ok(Date.parse(line.lastChanged) <= Date.now() - 7 * 24 * 60 * 60 * 1000);
  } finally {
    cleanup();
  }
});
