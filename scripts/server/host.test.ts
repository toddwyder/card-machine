// What the one privileged tool on this box will and will not do.
//
// The point of these tests is the refusal, not the deploy: `deploy` builds and restarts live
// services, and a test cannot run it. Everything that decides whether `deploy` is even reachable is
// pure, and the refusals have to happen before systemctl is touched — a `restart sshd.service` that
// got as far as `systemctl restart` would be the whole hole this file closes.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { LIVE_UNITS, PROXY_UNIT, RUNUSER, VIEW_UNIT, exportTree, isCommitSha, isLiveUnit, releaseDirectory, USAGE } from './host.ts';

const cli = join(import.meta.dirname, 'host.ts');

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };

const git = (cwd: string, args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV }).trim();

function host(...args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, ['--experimental-strip-types', cli, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failed.status ?? -1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

// A directory name and two git arguments, so the shape is checked here and nowhere else.
test('a release is named by a full commit sha and by nothing else', () => {
  assert.equal(isCommitSha('b'.repeat(40)), true);
  assert.equal(isCommitSha('B'.repeat(40)), false, 'git prints lower case');
  assert.equal(isCommitSha('b'.repeat(39)), false);
  assert.equal(isCommitSha(`${'b'.repeat(39)}x`), false);
  assert.equal(isCommitSha(''), false);
  assert.equal(isCommitSha('refs/heads/main'), false);
  assert.equal(releaseDirectory('b'.repeat(40)), join('/srv/card-machine/releases', 'b'.repeat(40)));
  assert.throws(
    () => releaseDirectory('origin/main'),
    (error: Error) => error.message.includes('not a commit sha'),
  );
});

// Two names, both literals, both in the unit files this repository ships. A third is not this file's
// business even if it is a real unit.
test('the units this tool acts on are the two it ships, and no others', () => {
  assert.deepEqual(LIVE_UNITS, [PROXY_UNIT, VIEW_UNIT]);
  assert.equal(isLiveUnit('card-machine-mastra.service'), true);
  assert.equal(isLiveUnit('card-machine-run-view.service'), true);
  for (const foreign of ['sshd.service', 'actions.runner.toddwyder-card-machine.card-machine-vps.service', 'card-machine-mastra', '']) {
    assert.equal(isLiveUnit(foreign), false);
  }
});

test('restart refuses a unit outside the list before anything is restarted', () => {
  const result = host('restart', 'sshd.service');
  assert.equal(result.status, 64);
  assert.ok(result.stderr.includes('not a unit this file restarts'), result.stderr);
});

test('status refuses a unit outside the list, and a bare name for one inside it', () => {
  const foreign = host('status', 'sshd.service');
  assert.equal(foreign.status, 64);
  assert.ok(foreign.stderr.includes('not a unit this file reads'), foreign.stderr);

  // The names in the rule carry `.service`; `status card-machine-mastra` is a different string and is
  // refused rather than guessed at.
  const bare = host('status', 'card-machine-mastra');
  assert.equal(bare.status, 64);
});

test('a verb with no argument, or one with too many, is refused with the usage', () => {
  assert.equal(host('restart').status, 64);
  assert.equal(host('status').status, 64);
  assert.equal(host('deploy', 'extra').status, 64);
  const unknown = host('systemctl-stop-everything');
  assert.equal(unknown.status, 64);
  assert.ok(unknown.stderr.includes(USAGE.split('\n')[0]), 'a refusal says what the tool does do');
});

// The second live deploy built a whole release and then died on `spawn runuser ENOENT`: the smoke
// child is handed its own PATH, and `runuser` is in /usr/sbin, which that PATH does not carry. A name
// looked up in a PATH is a name this file does not control, so every external binary it runs is named
// by full path. This is the check that keeps it that way.
test('the uid switch is named by full path, not looked up in a PATH it hands its own child', () => {
  assert.ok(RUNUSER.startsWith('/'), `RUNUSER is a path, not a name: ${RUNUSER}`);
  accessSync(RUNUSER, constants.X_OK);

  const source = readFileSync(join(import.meta.dirname, 'host.ts'), 'utf8');
  const code = source
    .split('\n')
    .filter(line => !line.trimStart().startsWith('//'))
    .join('\n');
  assert.ok(!code.includes("'runuser'"), 'a bare `runuser` is resolved in whatever PATH the child is given');
});

// The first live deploy died in `git archive` with ENOBUFS: the tree was larger than the megabyte
// execFileSync keeps by default, and the release was never exported. The tree this file exports is
// whatever main is, so the test writes one bigger than that default and requires it intact.
test('a tree larger than the default pipe buffer is exported whole', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'card-host-export-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const work = join(root, 'work');
  git(root, ['init', '--quiet', work]);
  git(work, ['config', 'user.email', 'test@example.com']);
  git(work, ['config', 'user.name', 'test']);
  const large = Buffer.alloc(4 * 1024 * 1024, 'x');
  writeFileSync(join(work, 'machine.tar'), large);
  writeFileSync(join(work, 'README.md'), 'a small file beside it\n');
  git(work, ['add', '--all']);
  git(work, ['commit', '--quiet', '--message', 'the tree']);
  const sha = git(work, ['rev-parse', 'HEAD']);

  const mirror = join(root, 'mirror.git');
  execFileSync('git', ['clone', '--quiet', '--bare', work, mirror], { encoding: 'utf8', env: GIT_ENV });

  const release = join(root, 'release');
  exportTree(sha, release, mirror);

  assert.equal(statSync(join(release, 'machine.tar')).size, large.length);
  assert.equal(execFileSync('cat', [join(release, 'README.md')], { encoding: 'utf8' }), 'a small file beside it\n');
});
