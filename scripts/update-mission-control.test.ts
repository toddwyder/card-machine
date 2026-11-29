import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { scratchDir } from './scratch-dir.mjs';
import { RECORD, decideUpdate, reachable, releaseLock, runUpdate, stopEarly, type Runner } from './update-mission-control.ts';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

type Fixture = { root: string; seed: string; checkout: string; head: string };

// A real origin, a real clone: the update moves the checkout with real git, so only the parts that
// would install, build and restart — and the network behind them — are stood in for.
function fixture(t: { after: (fn: () => void) => void }): Fixture {
  const root = mkdtempSync(join(scratchDir, 'mission-control-update-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, 'origin.git');
  const seed = join(root, 'seed');
  const checkout = join(root, 'checkout');
  git(root, 'init', '--bare', '--initial-branch=main', origin);
  git(root, 'clone', origin, seed);
  git(seed, 'config', 'user.email', 'test@example.com');
  git(seed, 'config', 'user.name', 'Test');
  write(seed, 'package.json', '{ "name": "root", "private": true }\n');
  write(seed, 'package-lock.json', '{ "lockfileVersion": 3 }\n');
  write(seed, 'dashboard/package.json', '{ "name": "dashboard", "private": true }\n');
  write(seed, 'dashboard/package-lock.json', '{ "lockfileVersion": 3 }\n');
  write(seed, 'dashboard/app.txt', 'first\n');
  write(seed, 'graphify-out/graph.json', '{"nodes":[]}\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-m', 'first');
  git(seed, 'push', 'origin', 'main');
  git(root, 'clone', origin, checkout);
  return { root, seed, checkout, head: git(checkout, 'rev-parse', 'HEAD') };
}

function write(root: string, path: string, content: string): void {
  const file = join(root, path);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content);
}

function publish({ seed }: Fixture, path: string, content: string, message: string): string {
  write(seed, path, content);
  git(seed, 'add', '.');
  git(seed, 'commit', '-m', message);
  git(seed, 'push', 'origin', 'main');
  return git(seed, 'rev-parse', 'HEAD');
}

const quiet = () => {};

function stubbed(): { run: Runner; calls: string[] } {
  const calls: string[] = [];
  const run: Runner = async (command, args, cwd) => {
    calls.push(`${command} ${args.join(' ')} (${cwd})`);
    return '';
  };
  return { run, calls };
}

const alive = async () => true;

test('stops before the network while a card is live', () => {
  assert.deepEqual(stopEarly({ run: 'running', dirty: [] }), { action: 'skip', code: 'active-run', reason: 'running' });
  assert.deepEqual(stopEarly({ run: 'unreadable', dirty: [] }), { action: 'skip', code: 'active-run', reason: 'unreadable' });
  assert.equal(stopEarly({ run: 'finished', dirty: [] }), null);
  assert.equal(stopEarly({ run: null, dirty: [] }), null);
});

test('stops rather than discard work in the checkout, but not a regenerated graph', () => {
  assert.deepEqual(stopEarly({ run: 'stopped', dirty: ['dashboard/app.txt'] }), {
    action: 'skip',
    code: 'dirty-checkout',
    reason: 'dashboard/app.txt',
  });
  assert.equal(stopEarly({ run: 'stopped', dirty: ['graphify-out/graph.json'] }), null);
});

test('moves when main has a commit the checkout does not, and only rebuilds when it moved', () => {
  const behind = { run: null, head: 'a', target: 'b', built: null, dirty: [] };
  assert.deepEqual(decideUpdate(behind), { action: 'update', target: 'b', move: true });
  const same = { run: null, head: 'b', target: 'b', built: 'b', dirty: [] };
  assert.deepEqual(decideUpdate(same), { action: 'up-to-date', commit: 'b' });
  // On main but serving an older build: no move, still a build.
  const stale = { run: null, head: 'b', target: 'b', built: 'a', dirty: [] };
  assert.deepEqual(decideUpdate(stale), { action: 'update', target: 'b', move: false });
});

test('updates a checkout to main, builds the dashboard, restarts and records the build', async t => {
  const repo = fixture(t);
  const { run, calls } = stubbed();
  const target = publish(repo, 'dashboard/app.txt', 'second\n', 'second');

  const result = await runUpdate({ checkout: repo.checkout, run, reach: alive, log: quiet });

  assert.deepEqual(result, { action: 'updated', commit: target, previous: repo.head, moved: true });
  assert.equal(git(repo.checkout, 'rev-parse', 'HEAD'), target);
  assert.ok(calls.some(call => call.startsWith('npm run build') && call.includes('/dashboard)')));
  assert.ok(calls.some(call => call.startsWith('systemctl --user restart card-machine-run-view.service')));
  const record = JSON.parse(readFileSync(join(repo.checkout, RECORD), 'utf8'));
  assert.equal(record.commit, target);
  assert.equal(record.previous, repo.head);
});

test('a second run over the same main does nothing', async t => {
  const repo = fixture(t);
  const { run, calls } = stubbed();
  publish(repo, 'dashboard/app.txt', 'second\n', 'second');
  await runUpdate({ checkout: repo.checkout, run, reach: alive, log: quiet });
  calls.length = 0;

  const again = await runUpdate({ checkout: repo.checkout, run, reach: alive, log: quiet });
  assert.equal(again.action, 'up-to-date');
  assert.deepEqual(calls, []);
});

test('an update already in flight holds the others back', async t => {
  const repo = fixture(t);
  const { run } = stubbed();
  mkdirSync(join(repo.checkout, '.artifacts/mission-control-update.lock'), { recursive: true });

  const result = await runUpdate({ checkout: repo.checkout, run, reach: alive, log: quiet });
  assert.deepEqual(result, { action: 'skip', code: 'locked' });
});

test('leaves a checkout alone while its card is running', async t => {
  const repo = fixture(t);
  const { run } = stubbed();
  publish(repo, 'dashboard/app.txt', 'second\n', 'second');
  write(repo.checkout, '.artifacts/run-view/run.json', JSON.stringify({ status: 'running', heartbeatAt: Date.now() }));

  const result = await runUpdate({ checkout: repo.checkout, run, reach: alive, log: quiet });
  assert.deepEqual(result, { action: 'skip', code: 'active-run', reason: 'running' });
  assert.equal(git(repo.checkout, 'rev-parse', 'HEAD'), repo.head);
});

test('the regenerated graph does not block a move and is restored with it', async t => {
  const repo = fixture(t);
  const { run } = stubbed();
  // The git hooks rewrite this file after every commit, so it is dirty whenever an update runs.
  write(repo.checkout, 'graphify-out/graph.json', '{"nodes":["regenerated"],"version":2}\n');
  const target = publish(repo, 'dashboard/app.txt', 'second\n', 'second');

  const result = await runUpdate({ checkout: repo.checkout, run, reach: alive, log: quiet });
  assert.equal(result.action, 'updated');
  assert.equal(git(repo.checkout, 'rev-parse', 'HEAD'), target);
  assert.deepEqual(git(repo.checkout, 'status', '--porcelain', '--untracked-files=no'), '');
});

test('installs dependencies only where the lockfile changed', async t => {
  const repo = fixture(t);
  const { run, calls } = stubbed();
  publish(repo, 'dashboard/app.txt', 'second\n', 'second');
  const target = publish(repo, 'dashboard/package-lock.json', '{ "lockfileVersion": 3, "changed": true }\n', 'dashboard lockfile');

  const result = await runUpdate({ checkout: repo.checkout, run, reach: alive, log: quiet });
  assert.equal(result.action, 'updated');
  assert.equal(result.commit, target);
  const installs = calls.filter(call => call.startsWith('npm ci'));
  assert.equal(installs.length, 1);
  assert.match(installs[0], /--include=dev/);
  assert.ok(installs[0].endsWith('/dashboard)'));
});

test('a failed build is named and keeps the old build serving', async t => {
  const repo = fixture(t);
  publish(repo, 'dashboard/app.txt', 'second\n', 'second');
  const run: Runner = async (command, args) => {
    if (command === 'npm' && args[0] === 'run') throw new Error('next build exited 1');
    return '';
  };

  const result = await runUpdate({ checkout: repo.checkout, run, reach: alive, log: quiet });
  assert.equal(result.action, 'failed');
  assert.equal(result.phase, 'build');
  assert.match(result.reason, /exited 1/);
  assert.equal(existsSync(join(repo.checkout, RECORD)), false);
});

test('a service that does not answer after the restart fails the run', async t => {
  const repo = fixture(t);
  const { run } = stubbed();
  publish(repo, 'dashboard/app.txt', 'second\n', 'second');

  const result = await runUpdate({ checkout: repo.checkout, run, reach: async () => false, log: quiet, healthMs: 20 });
  assert.equal(result.action, 'failed');
  assert.equal(result.phase, 'health');
});

test('a card whose heartbeat stopped no longer holds the update back', async t => {
  const repo = fixture(t);
  const { run } = stubbed();
  // A killed or rebooted card leaves its record saying running with no heartbeat, so the status
  // string alone would block every update for good.
  write(repo.checkout, '.artifacts/run-view/run.json', JSON.stringify({ status: 'running', heartbeatAt: Date.now() - 60_000 }));
  const target = publish(repo, 'dashboard/app.txt', 'second\n', 'second');

  const result = await runUpdate({ checkout: repo.checkout, run, reach: alive, log: quiet });
  assert.equal(result.action, 'updated');
  assert.equal(git(repo.checkout, 'rev-parse', 'HEAD'), target);
});

test('a run takes over a stale lock, and a run that lost it deletes nothing', async t => {
  const repo = fixture(t);
  const lock = join(repo.checkout, '.artifacts/mission-control-update.lock');
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, 'owner'), 'the-run-that-took-over');

  // The run it replaced finishes late and must not remove the lock its successor now holds.
  releaseLock(repo.checkout, 'the-run-it-replaced');
  assert.equal(readFileSync(join(lock, 'owner'), 'utf8'), 'the-run-that-took-over');

  releaseLock(repo.checkout, 'the-run-that-took-over');
  assert.equal(existsSync(lock), false);
});

test('an untracked file where main has one stops the move and names it', async t => {
  const repo = fixture(t);
  const { run } = stubbed();
  write(repo.checkout, 'dashboard/new.txt', 'mine\n');
  publish(repo, 'dashboard/new.txt', 'theirs\n', 'add a file main has');

  const result = await runUpdate({ checkout: repo.checkout, run, reach: alive, log: quiet });
  assert.equal(result.action, 'skip');
  assert.equal(result.code, 'dirty-untracked');
  assert.match(result.reason ?? '', /new\.txt/);
  assert.equal(readFileSync(join(repo.checkout, 'dashboard/new.txt'), 'utf8'), 'mine\n');
});

test('a server that answers 404 is not a served page', async t => {
  // The route may be gone while the server is up, so only a real answer counts as served.
  const server = createServer((_request, answer) => answer.writeHead(404).end('missing'));
  t.after(() => server.close());
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  assert.equal(await reachable(`http://127.0.0.1:${port}/control`), false);
});
