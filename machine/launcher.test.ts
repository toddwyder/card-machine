import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONTINUE_MESSAGE,
  SKILL_FILE,
  firstMessage,
  launcherPaths,
  prepareHome,
  prepareSettings,
  readCard,
  readEvent,
  readRunRecord,
  repoParts,
  sessionArgs,
  shouldResume,
  startRun,
  writeRunRecord,
  type Card,
  type LauncherPaths,
  type Session,
  type SessionRequest,
} from './launcher.ts';

const CARD: Card = {
  identifier: 'JUL-900',
  title: 'The runbook names the launcher',
  description: 'Point the two lines at machine/launcher.ts.\nKeep the rest.',
  url: 'https://linear.app/toddwyder/issue/JUL-900',
  repo: 'https://github.com/toddwyder/card-machine',
};

function says(part: string) {
  return (error: unknown) => error instanceof Error && error.message.includes(part);
}

function scratch(t: { after: (fn: () => void) => void }, name: string): string {
  const root = mkdtempSync(join(tmpdir(), `card-launcher-${name}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('the first message says where pstack lives, then carries the card as written', () => {
  assert.equal(
    firstMessage(CARD, '/srv/card-runs/jul-900/worktree'),
    [
      `Read ${SKILL_FILE} in full and follow it.`,
      '',
      'Card: JUL-900 — The runbook names the launcher',
      'https://linear.app/toddwyder/issue/JUL-900',
      '',
      'Repository: https://github.com/toddwyder/card-machine',
      'Worktree: /srv/card-runs/jul-900/worktree',
      '',
      'Point the two lines at machine/launcher.ts.',
      'Keep the rest.',
      '',
    ].join('\n'),
  );
});

test('the card URL names the owner and repository the token is scoped to', () => {
  assert.deepEqual(repoParts('https://github.com/toddwyder/card-machine'), { owner: 'toddwyder', name: 'card-machine' });
  assert.deepEqual(repoParts('https://github.com/toddwyder/card-machine.git'), { owner: 'toddwyder', name: 'card-machine' });
  assert.deepEqual(repoParts('toddwyder/card-machine'), { owner: 'toddwyder', name: 'card-machine' });
});

test('a card URL naming no owner and repository is refused, never guessed at', () => {
  assert.throws(() => repoParts('https://github.com/toddwyder'), says('names no owner and repository'));
  assert.throws(() => repoParts('card-machine'), says('names no owner and repository'));
  assert.throws(() => repoParts(''), says('names no owner and repository'));
});

test('a card file missing a field is refused, not guessed at', (t) => {
  const root = scratch(t, 'card');
  const path = join(root, 'card.json');
  writeFileSync(path, JSON.stringify({ identifier: 'JUL-900', title: 'x' }));
  assert.throws(() => readCard(path), says('is missing description, url, repo'));

  writeFileSync(path, 'not json');
  assert.throws(() => readCard(path), says('is not JSON'));

  assert.throws(() => readCard(join(root, 'absent.json')), says('needs a card at'));

  writeFileSync(path, JSON.stringify(CARD));
  assert.deepEqual(readCard(path), CARD);
});

test('the run record keeps the thread and the unit, readable only by its owner', (t) => {
  const root = scratch(t, 'record');
  const path = join(root, 'run.json');
  assert.equal(readRunRecord(path), null);

  writeRunRecord(path, { threadId: 'thread-1', unit: 'card-jul-900-owner' });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readRunRecord(path), { threadId: 'thread-1', unit: 'card-jul-900-owner' });

  writeFileSync(path, JSON.stringify({ threadId: '' }));
  assert.throws(() => readRunRecord(path), says('names no thread to resume'));
});

test('the home holds the stock lookup paths, with nothing disabled or replaced', (t) => {
  const root = scratch(t, 'home');
  const agents = join(root, 'shared-agents');
  const mastracode = join(root, 'operator-mastracode');
  mkdirSync(join(agents, 'skills'), { recursive: true });
  mkdirSync(join(mastracode, 'plugins'), { recursive: true });
  writeFileSync(join(mastracode, 'plugins', 'plugins.json'), '{"plugins":[]}\n');
  writeFileSync(join(mastracode, 'hooks.json'), '{"hooks":{}}\n');

  const home = join(root, 'home');
  prepareHome(home, { agentsDir: agents, mastracodeDir: mastracode });

  assert.ok(lstatSync(join(home, '.agents', 'skills')).isSymbolicLink());
  assert.equal(readlinkSync(join(home, '.agents', 'skills')), join(agents, 'skills'));
  assert.equal(readlinkSync(join(home, '.agents', 'agents')), join(agents, 'agents'));
  assert.equal(readFileSync(join(home, '.mastracode', 'plugins.json'), 'utf8'), '{"plugins":[]}\n');
  assert.equal(readFileSync(join(home, '.mastracode', 'hooks.json'), 'utf8'), '{"hooks":{}}\n');
});

test('the settings sit in the run folder where only the session reads them', (t) => {
  const root = scratch(t, 'settings');
  const source = join(root, 'operator-settings.json');
  writeFileSync(source, '{"preferences":{"subagentsEnabled":true}}\n');

  const appData = join(root, 'mastracode');
  const settings = prepareSettings(appData, source);
  assert.equal(settings, join(appData, 'settings.json'));
  assert.equal(statSync(appData).mode & 0o777, 0o700);
  assert.equal(statSync(settings).mode & 0o777, 0o600);
  assert.equal(readFileSync(settings, 'utf8'), '{"preferences":{"subagentsEnabled":true}}\n');
});

test('a resume names the saved thread, and only a resume does', () => {
  const first = sessionArgs({ threadId: null, prompt: 'start' });
  assert.deepEqual(first, ['-p', 'start', '--output', 'jsonl', '--permission-mode', 'auto']);
  const resume = sessionArgs({ threadId: 'thread-1', prompt: CONTINUE_MESSAGE });
  assert.deepEqual(resume, ['--thread', 'thread-1', '-p', CONTINUE_MESSAGE, '--output', 'jsonl', '--permission-mode', 'auto']);
});

test('the events the launcher reads are the thread it started and how the turn ended', () => {
  assert.deepEqual(readEvent('{"type":"thread_created","thread":{"id":"thread-1"}}'), { threadId: 'thread-1', completed: false });
  assert.deepEqual(readEvent('{"type":"result","status":"completed","threadId":"thread-1"}'), { threadId: 'thread-1', completed: true });
  assert.deepEqual(readEvent('{"type":"result","status":"error","threadId":"thread-1"}'), { threadId: 'thread-1', completed: false });
  assert.equal(readEvent('{"type":"tool_start"}'), null);
  assert.equal(readEvent('not json'), null);
  assert.equal(readEvent(''), null);
});

test('a turn that did not complete is continued once, never in a loop', () => {
  assert.equal(shouldResume({ threadId: 'thread-1', completed: false }, false), true);
  assert.equal(shouldResume({ threadId: 'thread-1', completed: true }, false), false);
  assert.equal(shouldResume({ threadId: null, completed: false }, false), false);
  assert.equal(shouldResume({ threadId: 'thread-1', completed: false }, true), false);
});

interface Recorded {
  requests: SessionRequest[];
}

function record(sessions: Recorded, reply: (request: SessionRequest) => { threadId: string | null; completed: boolean }): Session {
  return async request => {
    sessions.requests.push(request);
    const outcome = reply(request);
    if (outcome.threadId) request.onThread(outcome.threadId);
    return outcome;
  };
}

function runFixture(t: { after: (fn: () => void) => void }): { paths: LauncherPaths; sessions: Recorded } {
  const root = scratch(t, 'run');
  const runDir = join(root, 'jul-900');
  mkdirSync(runDir, { recursive: true });
  return { paths: launcherPaths(runDir), sessions: { requests: [] } };
}

test('the first run sends the card, saves the thread, and stops when the turn completes', async (t) => {
  const { paths, sessions } = runFixture(t);
  const result = await startRun(paths, CARD, {
    session: record(sessions, () => ({ threadId: 'thread-1', completed: true })),
    env: process.env,
  });

  assert.equal(sessions.requests.length, 1);
  assert.equal(sessions.requests[0]?.threadId, null);
  assert.equal(sessions.requests[0]?.prompt, firstMessage(CARD, paths.worktree));
  assert.deepEqual(readRunRecord(paths.runFile), { threadId: 'thread-1', unit: 'card-jul-900-owner' });
  assert.deepEqual(result, { record: { threadId: 'thread-1', unit: 'card-jul-900-owner' }, completed: true });
});

test('the thread is saved the moment it is named, so a kill loses nothing', async (t) => {
  const { paths, sessions } = runFixture(t);
  let savedDuringTheRun: unknown = null;
  const result = await startRun(paths, CARD, {
    session: async request => {
      request.onThread('thread-early');
      savedDuringTheRun = readRunRecord(paths.runFile);
      sessions.requests.push(request);
      return { threadId: 'thread-early', completed: true };
    },
    env: process.env,
  });

  assert.deepEqual(savedDuringTheRun, { threadId: 'thread-early', unit: 'card-jul-900-owner' });
  assert.equal(result.completed, true);
});

test('a turn that dies is continued on the same thread exactly once', async (t) => {
  const { paths, sessions } = runFixture(t);
  const result = await startRun(paths, CARD, {
    session: record(sessions, request => ({ threadId: 'thread-1', completed: request.threadId !== null })),
    env: process.env,
  });

  assert.equal(sessions.requests.length, 2);
  assert.equal(sessions.requests[1]?.threadId, 'thread-1');
  assert.equal(sessions.requests[1]?.prompt, CONTINUE_MESSAGE);
  assert.equal(result.completed, true);
});

test('running the launcher again continues the saved thread instead of starting a new one', async (t) => {
  const { paths, sessions } = runFixture(t);
  writeRunRecord(paths.runFile, { threadId: 'thread-1', unit: 'card-jul-900-owner' });

  const result = await startRun(paths, CARD, {
    session: record(sessions, request => ({ threadId: 'thread-1', completed: request.threadId !== null })),
    env: process.env,
  });

  assert.equal(sessions.requests.length, 1);
  assert.equal(sessions.requests[0]?.threadId, 'thread-1');
  assert.equal(sessions.requests[0]?.prompt, CONTINUE_MESSAGE);
  assert.equal(result.completed, true);
});

test('a resume that also dies stops there', async (t) => {
  const { paths, sessions } = runFixture(t);
  writeRunRecord(paths.runFile, { threadId: 'thread-1', unit: 'card-jul-900-owner' });

  const result = await startRun(paths, CARD, {
    session: record(sessions, () => ({ threadId: 'thread-1', completed: false })),
    env: process.env,
  });

  assert.equal(sessions.requests.length, 1);
  assert.equal(result.completed, false);
});

test('a session that never names a thread leaves nothing to resume, and says so', async (t) => {
  const { paths, sessions } = runFixture(t);
  await assert.rejects(
    startRun(paths, CARD, { session: record(sessions, () => ({ threadId: null, completed: false })), env: process.env }),
    says('ended before it named a thread'),
  );
  assert.equal(existsSync(paths.runFile), false);
});

test('a dry run names the folders it would use and starts nothing', (t) => {
  const root = realpathSync(scratch(t, 'dry'));
  const runDir = join(root, 'jul-900');
  const repo = join(root, 'empty-repo');
  mkdirSync(runDir);
  mkdirSync(repo);
  writeFileSync(join(runDir, 'card.json'), JSON.stringify(CARD));

  const launcher = fileURLToPath(new URL('./launcher.ts', import.meta.url));
  const checkout = fileURLToPath(new URL('..', import.meta.url));
  // Node's permission model is the proof that a dry run starts nothing: the launcher may read its own checkout and
  // nothing else, so a write, a child process, or a read of the App keys file throws and fails this test.
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ['--permission', `--allow-fs-read=${checkout}`, launcher, ...args], { cwd: root, encoding: 'utf8' });

  const result = run('--run-dir', 'jul-900', '--repo', repo, '--dry-run');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `dry run: nothing started\nrun folder: ${runDir}\nworktree: ${join(runDir, 'worktree')}\n`);

  for (const mistake of ['--dryrun', '--dry-run=true']) {
    assert.equal(run('--run-dir', 'jul-900', '--repo', repo, mistake).status, 2, mistake);
  }
  assert.equal(run('--run-dir', '--dry-run').status, 2, 'no folder named');
  assert.equal(run('--run-dir', 'jul-900', '--run-dir', 'jul-901', '--repo', repo, '--dry-run').status, 2, 'two folders named');

  assert.deepEqual(readdirSync(runDir), ['card.json']);
  assert.equal(readFileSync(join(runDir, 'card.json'), 'utf8'), JSON.stringify(CARD));
});
