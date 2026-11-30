import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { cardHooks, cardSkillPaths, cardWorkspace, installCardHooks, makeWorktree, REPO_ROOT } from './card-run.ts';
import { scratchDir } from '../scripts/scratch-dir.mjs';
import { HookManager } from '@mastra/code-sdk/hooks/manager';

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

function skill(root: string, folder: string, name: string): void {
  write(root, join(folder, name, 'SKILL.md'), `---\nname: ${name}\ndescription: fixture\n---\nbody\n`);
}

// A checkout carrying its own copy of pstack must not be what the run reads: shared skills come
// from home, and only the checkout's own skills stay local.
test('a card run reads shared skills from home, never the checkout copy', async t => {
  const root = mkdtempSync(join(scratchDir, 'card-run-skills-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const repo = join(root, 'worktree');
  skill(home, '.agents/skills', 'poteto-mode');
  skill(home, '.claude/skills', 'home-only');
  skill(repo, '.agents/skills', 'poteto-mode');
  skill(repo, '.agents/skills', 'verify-local');
  skill(repo, '.mastracode/skills', 'repo-only');

  const paths = cardSkillPaths({ repo, homeRoot: home });
  assert.ok(paths.includes(join(home, '.agents/skills')));
  assert.ok(paths.includes(join(repo, '.agents/skills', 'verify-local')));
  assert.ok(paths.includes(join(repo, '.mastracode/skills', 'repo-only')));
  assert.ok(!paths.includes(join(repo, '.agents/skills', 'poteto-mode')));

  const listed = (await cardWorkspace({ repo, homeRoot: home }).skills?.list()) ?? [];
  const byName = new Map(listed.map(entry => [entry.name, entry.path]));
  assert.equal(byName.get('poteto-mode'), join(home, '.agents/skills', 'poteto-mode'));
  assert.equal(byName.get('home-only'), join(home, '.claude/skills', 'home-only'));
  assert.equal(byName.get('verify-local'), join(repo, '.agents/skills', 'verify-local'));
  assert.equal(byName.get('repo-only'), join(repo, '.mastracode/skills/repo-only'));
});

// Whichever project's checkout the run works in, its session must load card-machine's hooks, and
// the commands must name this repository absolutely so they work from that checkout.
test('a card run always gets card-machine hooks, whichever checkout it works in', t => {
  const root = mkdtempSync(join(scratchDir, 'card-run-hooks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktree = join(root, 'julia-next-worktree');
  mkdirSync(worktree, { recursive: true });

  const hooks = cardHooks();
  assert.equal((hooks.PreToolUse as Array<{ command: string }>)[0].command, `node ${join(REPO_ROOT, 'machine/record-a-step.ts')}`);
  assert.equal((hooks.PostToolUse as Array<{ command: string }>)[0].command, `node ${join(REPO_ROOT, 'machine/record-an-action.ts')}`);

  const restore = installCardHooks(worktree);
  const loaded = new HookManager(worktree, 'test-session', '.mastracode', join(root, 'home')).getConfig();
  assert.equal((loaded.PreToolUse as Array<{ command: string }>)[0].command, `node ${join(REPO_ROOT, 'machine/record-a-step.ts')}`);
  assert.equal((loaded.PostToolUse as Array<{ command: string }>)[0].command, `node ${join(REPO_ROOT, 'machine/record-an-action.ts')}`);

  restore();
  assert.ok(!existsSync(join(worktree, '.mastracode')));
});
