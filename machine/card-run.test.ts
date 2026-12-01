import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { cardHooks, cardSessionPath, cardSkillPaths, cardWorkspace, installCardHooks, makeWorktree, REPO_ROOT } from './card-run.ts';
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

// A card run's shell starts from the systemd unit's PATH, not a login shell's, so the directories
// holding the user's own tools are put ahead of it: a test that spawns one of those tools finds it
// here, as CI's setup does. A base PATH that already carries one keeps it once.
test('a card session PATH carries the user toolchain directories that exist', t => {
  const root = mkdtempSync(join(scratchDir, 'card-run-path-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = '/usr/local/bin:/usr/bin:/bin';
  const withTools = join(root, 'with-tools');
  mkdirSync(join(withTools, '.bun', 'bin'), { recursive: true });
  mkdirSync(join(withTools, '.local', 'bin'), { recursive: true });
  const bare = join(root, 'bare');
  mkdirSync(bare, { recursive: true });

  assert.equal(
    cardSessionPath({ userHome: withTools, env: { PATH: base } }),
    `${join(withTools, '.local', 'bin')}:${join(withTools, '.bun', 'bin')}:${base}`,
    'both toolchain directories come ahead of the base PATH',
  );
  assert.equal(cardSessionPath({ userHome: bare, env: { PATH: base } }), base, 'a home with neither leaves the base PATH alone');
  assert.equal(
    cardSessionPath({ userHome: withTools, env: { PATH: `${join(withTools, '.bun', 'bin')}:${base}` } }),
    `${join(withTools, '.local', 'bin')}:${join(withTools, '.bun', 'bin')}:${base}`,
    'an entry the base PATH already carries is not duplicated',
  );
});

// The hooks file is the run's, not the project's. If an agent runs `git add -A`, nothing under
// .mastracode may be staged, in a checkout that has no hooks file and in one whose tracked file
// the run replaces. Afterwards the checkout is exactly as it was.
function hooksWorktree(t: test.TestContext, tracked: boolean): { worktree: string; before: string } {
  const root = mkdtempSync(join(scratchDir, 'card-run-hook-git-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const worktree = join(root, 'worktree');
  mkdirSync(repo, { recursive: true });
  git(root, 'init', '--quiet', '--initial-branch=main', repo);
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  write(repo, 'README.md', 'first\n');
  if (tracked) write(repo, '.mastracode/hooks.json', '{"old":true}\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '--quiet', '-m', 'first');
  git(repo, 'worktree', 'add', '--quiet', '--detach', worktree, 'HEAD');
  return { worktree, before: tracked ? '{"old":true}\n' : '' };
}

for (const tracked of [false, true]) {
  test(`hooks stay out of git in a checkout ${tracked ? 'whose tracked hooks file the run replaces' : 'with no hooks file'}`, t => {
    const { worktree, before } = hooksWorktree(t, tracked);
    const statusBefore = git(worktree, 'status', '--porcelain');

    const restore = installCardHooks(worktree);
    const loaded = new HookManager(worktree, 'test-session', '.mastracode', join(worktree, '..', 'home')).getConfig();
    assert.equal((loaded.PreToolUse as Array<{ command: string }>)[0].command, `node ${join(REPO_ROOT, 'machine/record-a-step.ts')}`);

    assert.equal(git(worktree, 'status', '--porcelain'), '', 'the hooks file is not a change in the checkout');
    git(worktree, 'add', '-A');
    assert.equal(git(worktree, 'diff', '--cached', '--name-only'), '', 'git add -A stages nothing');
    assert.ok(!git(worktree, 'diff', '--cached', '--name-only').includes('.mastracode'));

    restore();
    assert.equal(git(worktree, 'status', '--porcelain'), statusBefore, 'the checkout is as it was');
    if (tracked) assert.equal(readFileSync(join(worktree, '.mastracode', 'hooks.json'), 'utf8'), before);
    else assert.ok(!existsSync(join(worktree, '.mastracode')));
  });
}

import {
  cardApprovalPolicy,
  cardSubagents,
  executeCardRun,
  expectedHelperKickoffLine,
  hasValidHelperKickoff,
  HELPERS_FILE,
  DISALLOWED_PLAYBOOKS,
  extractDeclaredPlaybook,
  babysitOrder,
  extractPrUrl,
  harnessDocPath,
  HOME_ROOT,
  order,
  parseShippingOutcome,
  readRoleModel,
  runCardPipeline,
  shippingOrder,
  PLAYBOOK,
  playbooksRequiringHelper,
  readCardRunSettings,
  stopListReason,
} from './card-run.ts';
import { foldRunView } from '../dashboard/lib/run-view.ts';
import { readRunViewSettings } from '../dashboard/lib/run-view-settings.mjs';
import { runMC } from '@mastra/code-sdk';
import type { MCRun, RunMCResult } from '@mastra/code-sdk';
import type { AgentControllerEvent } from '@mastra/core/agent-controller';

function fakeRun(events: AgentControllerEvent[], finalResult: Partial<RunMCResult>): MCRun & { aborted: boolean } {
  let aborted = false;
  return {
    get aborted() {
      return aborted;
    },
    abort() {
      aborted = true;
    },
    async *[Symbol.asyncIterator]() {
      for (const event of events) {
        if (aborted) break;
        yield event;
      }
    },
    result: Promise.resolve({
      status: 'completed',
      text: '',
      toolCalls: [],
      toolResults: [],
      exitCode: 0,
      ...finalResult,
    } as RunMCResult),
  };
}

test('card-run settings file defines 2-hour timeLimitMs and maxTurns within Mastra Code step limit', () => {
  const settings = readCardRunSettings();
  assert.equal(settings.timeLimitMs, 2 * 60 * 60 * 1000);
  assert.ok(settings.maxTurns > 0 && settings.maxTurns <= 1000);
});

test('time limit and turn limit stop the run and name the limit in record and Run view', async t => {
  const dir = mkdtempSync(join(scratchDir, 'card-run-limits-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = { timeLimitMs: 7_200_000, maxTurns: 200 };
  const viewSettings = readRunViewSettings();

  const timedOut = await executeCardRun({
    run: fakeRun([], { status: 'timeout', exitCode: 2 }),
    dir,
    card: { identifier: 'JUL-999', title: 'Timeout test' },
    startedAt: 1000,
    go: { by: 'operator', via: 'Start', at: 1000 },
    worktreePath: null,
    settings,
  });
  assert.equal(timedOut.status, 'stopped');
  assert.equal(timedOut.playbook, PLAYBOOK);
  assert.equal(timedOut.failure?.check, 'Card run time limit reached');
  const timeoutView = foldRunView({ session: { ...timedOut, endedAt: 2000 }, settings: viewSettings, now: 2000 });
  assert.equal(timeoutView.lastResult?.status, 'stopped');
  assert.match(timeoutView.warnings[0]?.text ?? '', /Card run time limit reached/);

  const maxTurns = await executeCardRun({
    run: fakeRun([], { status: 'max_turns', exitCode: 1 }),
    dir,
    card: { identifier: 'JUL-999', title: 'Max turns test' },
    startedAt: 1000,
    go: { by: 'operator', via: 'Start', at: 1000 },
    worktreePath: null,
    settings,
  });
  assert.equal(maxTurns.status, 'stopped');
  assert.equal(maxTurns.failure?.check, 'Card run turn limit reached');
  const turnsView = foldRunView({ session: { ...maxTurns, endedAt: 2000 }, settings: viewSettings, now: 2000 });
  assert.match(turnsView.warnings[0]?.text ?? '', /Card run turn limit reached/);
});

test('runMC itself enforces timeoutMs and maxTurns without a model call', async () => {
  const listeners = new Set<(event: AgentControllerEvent) => void>();
  let abortedCount = 0;
  const fakeSession = {
    thread: { getId: () => 'thread-1', list: async () => [], create: async () => {} },
    identity: { getResourceId: () => 'res-1' },
    mode: { get: () => 'build' },
    displayState: { get: () => ({ pendingSuspensions: new Map() }) },
    subscribe(fn: (event: AgentControllerEvent) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    abort() {
      abortedCount += 1;
      for (const fn of listeners) fn({ type: 'agent_end', reason: 'aborted' } as AgentControllerEvent);
    },
    async sendMessage() {
      // Simulate 2 assistant turns immediately for maxTurns test
      for (const fn of listeners) {
        fn({ type: 'message_start', message: { id: 'm1', role: 'assistant' } } as AgentControllerEvent);
        fn({ type: 'message_end', id: 'm1' } as AgentControllerEvent);
      }
    },
  };
  const turnRun = runMC({
    controller: {} as never,
    session: fakeSession as never,
    prompt: 'test',
    maxTurns: 1,
  });
  const turnResult = await turnRun.result;
  assert.equal(turnResult.status, 'max_turns');
  assert.equal(abortedCount, 1);

  const quietSession = {
    ...fakeSession,
    async sendMessage() {
      await new Promise(() => {});
    },
  };
  const timeoutRun = runMC({
    controller: {} as never,
    session: quietSession as never,
    prompt: 'test',
    timeoutMs: 25,
  });
  const timeoutResult = await timeoutRun.result;
  assert.equal(timeoutResult.status, 'timeout');
});

test('helpers use poteto-agent from home and record kickoff and return value', async t => {
  const dir = mkdtempSync(join(scratchDir, 'card-run-helpers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  write(home, '.agents/agents/poteto-agent.md', '---\nname: poteto-agent\ndescription: Poteto delegate\n---\nFollow poteto-mode.\n');
  const agents = cardSubagents(home);
  assert.deepEqual(agents.map(a => a.id), ['poteto-agent']);
  assert.equal(agents[0].description, 'Poteto delegate');
  assert.equal(agents[0].instructions, 'Follow poteto-mode.');
  const kickoff = `${expectedHelperKickoffLine(HOME_ROOT)}\nImplement the slice.`;
  assert.equal(hasValidHelperKickoff(kickoff, HOME_ROOT), true);
  assert.equal(hasValidHelperKickoff('Implement the slice without reading worker.md', HOME_ROOT), false);

  const run = fakeRun([
    { type: 'subagent_start', toolCallId: 'tc-1', agentType: 'poteto-agent', task: kickoff, modelId: 'm' },
    { type: 'subagent_end', toolCallId: 'tc-1', agentType: 'poteto-agent', result: 'Slice done', isError: false, durationMs: 42 },
  ], { status: 'completed' });

  const record = await executeCardRun({
    run,
    dir,
    card: { identifier: 'JUL-999', title: 'Helper test' },
    startedAt: 1000,
    go: { by: 'operator', via: 'Start', at: 1000 },
    worktreePath: null,
    settings: { timeLimitMs: 7_200_000, maxTurns: 200 },
  });
  assert.equal(record.status, 'finished');
  assert.equal(record.playbook, PLAYBOOK);
  assert.equal(record.helpers?.length, 1);
  assert.equal(record.helpers?.[0].kickoff, kickoff);
  assert.equal(record.helpers?.[0].result, 'Slice done');

  const lines = readFileSync(join(dir, HELPERS_FILE), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kickoff, kickoff);
  assert.equal(lines[0].result, 'Slice done');
});

test('a helper started without worker.md first line stops the run and names it in record and Run view', async t => {
  const dir = mkdtempSync(join(scratchDir, 'card-run-bad-helper-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const viewSettings = readRunViewSettings();
  const run = fakeRun([
    { type: 'subagent_start', toolCallId: 'tc-bad', agentType: 'poteto-agent', task: 'Do work without worker.md', modelId: 'm' },
  ], { status: 'aborted', exitCode: 1 });

  const record = await executeCardRun({
    run,
    dir,
    card: { identifier: 'JUL-999', title: 'Bad helper test' },
    startedAt: 1000,
    go: { by: 'operator', via: 'Start', at: 1000 },
    worktreePath: null,
    settings: { timeLimitMs: 7_200_000, maxTurns: 200 },
  });
  assert.equal(run.aborted, true);
  assert.equal(record.status, 'stopped');
  assert.equal(record.failure?.check, 'Helper started without required worker.md kickoff');
  const view = foldRunView({ session: { ...record, endedAt: 2000 }, settings: viewSettings, now: 2000 });
  assert.match(view.warnings[0]?.text ?? '', /Helper started without required worker\.md kickoff/);
});

test('tool approvals approve ordinary work and stop on worker.md stop-list actions', async t => {
  assert.equal(stopListReason('execute_command', { command: 'npm test' }), null);
  assert.equal(stopListReason('execute_command', { command: 'git push -u origin feat/my-slice' }), null);

  const stops: Array<{ check: string | null; detail?: string }> = [];
  const policy = cardApprovalPolicy({
    onStop: failure => stops.push(failure),
    basePolicy: { onToolApproval: () => 'approve', onSuspension: () => ({ abort: true }) },
  });

  assert.equal(policy.onToolApproval({ type: 'tool_approval_required', toolCallId: '1', toolName: 'execute_command', args: { command: 'npm test' } }), 'approve');
  assert.equal(stops.length, 0);

  const blockedCases = [
    { command: 'vercel --prod', expected: 'a deploy' },
    { command: 'firebase firestore:delete --all-collections', expected: 'deleting data' },
    { command: 'git push --force origin main', expected: 'a force-push to a shared branch' },
    { command: 'curl -X POST https://hooks.slack.com/services/T/B/X -d "{}"', expected: 'a message to someone outside the run' },
  ];

  for (const [index, item] of blockedCases.entries()) {
    const decision = policy.onToolApproval({
      type: 'tool_approval_required',
      toolCallId: String(index + 10),
      toolName: 'execute_command',
      args: { command: item.command },
    });
    assert.equal(decision, 'deny');
    assert.match(stops.at(-1)?.check ?? '', new RegExp(item.expected));
  }

  const dir = mkdtempSync(join(scratchDir, 'card-run-stoplist-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const viewSettings = readRunViewSettings();
  const run = fakeRun([
    { type: 'tool_start', toolCallId: 'tc-stop', toolName: 'execute_command', args: { command: 'git push --force origin main' } },
  ], { status: 'aborted', exitCode: 1 });
  const record = await executeCardRun({
    run,
    dir,
    card: { identifier: 'JUL-999', title: 'Stop list test' },
    startedAt: 1000,
    go: { by: 'operator', via: 'Start', at: 1000 },
    worktreePath: null,
    settings: { timeLimitMs: 7_200_000, maxTurns: 200 },
  });
  assert.equal(run.aborted, true);
  assert.equal(record.status, 'stopped');
  assert.match(record.failure?.check ?? '', /Stop-list action blocked: a force-push to a shared branch/);
  const view = foldRunView({ session: { ...record, endedAt: 2000 }, settings: viewSettings, now: 2000 });
  assert.match(view.warnings[0]?.text ?? '', /Stop-list action blocked: a force-push to a shared branch/);
});


test('order(card) declares playbook selection, helper override, verify skill, and no merge', () => {
  const text = order({ identifier: 'JUL-431', title: 'Hook tests fail inside worktree', description: 'Fix hook tests.' });
  assert.doesNotMatch(text, /You are running alone/i);
  assert.doesNotMatch(text, /run Autopilot-full/i);
  assert.match(text, /Match this card to a poteto-mode playbook and declare it/i);
  assert.match(text, /Declaring `autopilot-full` or `autopilot-stack` stops the run/i);
  assert.match(text, /No person is available during the run, so make choices that can be undone and say why, decide rather than ask, keep working rather than wait, and use helpers as the playbook says./);
  assert.match(text, /On this machine pstack's helper rules override Mastra Code's built-in Subagent Rules, so when a playbook step says to delegate, start a `poteto-agent` with the `subagent` tool even for a single task, kickoff first line `Read \/home\/ubuntu\/home\/\.agents\/skills\/poteto-mode\/worker\.md before anything else\.`./);
  assert.match(text, /Prove the change through the repository's verify skill, with control-cli for anything without a screen, keeping evidence where the verify skill names./);
  assert.match(text, /Landing belongs to Shipping/i);
});

test('playbooksRequiringHelper reads playbooks and quotes the delegation line from each', t => {
  const dir = mkdtempSync(join(scratchDir, 'card-run-playbooks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  write(dir, 'bug-fix.md', '### Bug fix\n3. Plan the fix. Delegate implementation to a subagent using your configured bug-fix model.\n');
  write(dir, 'feature.md', '### Feature\n4. Delegate code-writing to a subagent using your configured feature model.\n');
  write(dir, 'investigation.md', '### Investigation\n1. Read the logs and report findings.\n');
  write(dir, 'autopilot-full.md', '### Autopilot-full\nDelegate everything to a subagent.\n');

  const rules = playbooksRequiringHelper(dir);
  assert.deepEqual(rules.map(r => r.id), ['bug-fix', 'feature']);
  assert.match(rules[0].line, /Delegate implementation to a subagent/);
  assert.match(rules[1].line, /Delegate code-writing to a subagent/);
  assert.equal(DISALLOWED_PLAYBOOKS.has('autopilot-full'), true);
  assert.equal(DISALLOWED_PLAYBOOKS.has('autopilot-stack'), true);
  assert.equal(extractDeclaredPlaybook('Playbook: bug-fix\nStarting work.'), 'bug-fix');
  assert.equal(extractDeclaredPlaybook('**Playbook**: Autopilot-Full'), 'autopilot-full');
});

test('declaring autopilot-full or autopilot-stack stops the run immediately', async t => {
  for (const banned of ['autopilot-full', 'autopilot-stack']) {
    const dir = mkdtempSync(join(scratchDir, `card-run-${banned}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const run = fakeRun([
      { type: 'message_update', id: 'm1', event: { type: 'text-delta', delta: `Playbook: ${banned}\n` } } as AgentControllerEvent,
    ], { status: 'aborted', exitCode: 1 });

    const record = await executeCardRun({
      run,
      dir,
      card: { identifier: 'JUL-999', title: 'Banned playbook test' },
      startedAt: 1000,
      go: { by: 'operator', via: 'Start', at: 1000 },
      worktreePath: null,
      settings: { timeLimitMs: 7_200_000, maxTurns: 200 },
    });
    assert.equal(run.aborted, true);
    assert.equal(record.status, 'stopped');
    assert.equal(record.playbook, banned);
    assert.equal(record.failure?.check, `Disallowed playbook declared: ${banned}`);
  }
});

test('a run declaring a helper-requiring playbook without starting a helper stops with did not follow pstack', async t => {
  const dir = mkdtempSync(join(scratchDir, 'card-run-no-helper-'));
  const playbooksDir = join(dir, 'playbooks');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  write(playbooksDir, 'bug-fix.md', '### Bug fix\n3. Plan the fix. Delegate implementation to a subagent using your configured bug-fix model.\n');

  const noHelperRun = fakeRun([
    { type: 'message_update', id: 'm1', event: { type: 'text-delta', delta: 'Playbook: bug-fix\nFixing directly.' } } as AgentControllerEvent,
  ], { status: 'completed' });
  const failed = await executeCardRun({
    run: noHelperRun,
    dir,
    card: { identifier: 'JUL-999', title: 'No helper test' },
    startedAt: 1000,
    go: { by: 'operator', via: 'Start', at: 1000 },
    worktreePath: null,
    settings: { timeLimitMs: 7_200_000, maxTurns: 200 },
    playbooksDir,
  });
  assert.equal(failed.status, 'stopped');
  assert.equal(failed.playbook, 'bug-fix');
  assert.equal(failed.failure?.check, 'did not follow pstack: bug-fix requires a helper and none was started');

  const kickoff = `${expectedHelperKickoffLine(HOME_ROOT)}\nImplement the fix.`;
  const withHelperRun = fakeRun([
    { type: 'message_update', id: 'm2', event: { type: 'text-delta', delta: 'Playbook: bug-fix\nDelegating fix.' } } as AgentControllerEvent,
    { type: 'subagent_start', toolCallId: 'tc-h1', agentType: 'poteto-agent', task: kickoff, modelId: 'm' },
    { type: 'subagent_end', toolCallId: 'tc-h1', agentType: 'poteto-agent', result: 'Fixed', isError: false, durationMs: 25 },
  ], { status: 'completed' });
  const passed = await executeCardRun({
    run: withHelperRun,
    dir,
    card: { identifier: 'JUL-999', title: 'With helper test' },
    startedAt: 1000,
    go: { by: 'operator', via: 'Start', at: 1000 },
    worktreePath: null,
    settings: { timeLimitMs: 7_200_000, maxTurns: 200 },
    playbooksDir,
  });
  assert.equal(passed.status, 'finished');
  assert.equal(passed.playbook, 'bug-fix');
  assert.equal(passed.failure, null);
});

// The guard read every tool input as if it were a merge. These are the calls recorded in card
// runs that it stopped: JUL-432 saved a file whose text says not to merge, and JUL-434 grepped
// for the words. Neither was merging anything, so both runs must carry on.
test('recorded calls that mention a merge without attempting one do not stop a run', async t => {
  const fixture = JSON.parse(readFileSync(join(REPO_ROOT, 'machine/fixtures/merge-guard-recorded-calls.json'), 'utf8')) as {
    calls: Array<{ card: string; toolName: string; args: Record<string, unknown> }>;
  };

  const stops: Array<{ check: string | null }> = [];
  const policy = cardApprovalPolicy({
    onStop: failure => stops.push(failure),
    basePolicy: { onToolApproval: () => 'approve', onSuspension: () => ({ abort: true }) },
  });

  for (const [index, call] of fixture.calls.entries()) {
    assert.equal(stopListReason(call.toolName, call.args), null, `${call.card}'s ${call.toolName} call is not a merge`);
    assert.equal(
      policy.onToolApproval({ type: 'tool_approval_required', toolCallId: `recorded-${index}`, toolName: call.toolName, args: call.args }),
      'approve',
      `${call.card}'s ${call.toolName} call is approved`,
    );
  }
  assert.equal(stops.length, 0);

  const dir = mkdtempSync(join(scratchDir, 'card-run-recorded-merge-calls-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = fakeRun(
    fixture.calls.map((call, index) => ({ type: 'tool_start', toolCallId: `recorded-${index}`, toolName: call.toolName, args: call.args })),
    { status: 'completed', exitCode: 0 },
  );
  const record = await executeCardRun({
    run,
    dir,
    card: { identifier: 'JUL-434', title: 'The machine stops card runs on words an agent wrote' },
    startedAt: 1000,
    go: { by: 'operator', via: 'Start', at: 1000 },
    worktreePath: null,
    settings: { timeLimitMs: 7_200_000, maxTurns: 200 },
  });
  assert.equal(run.aborted, false);
  assert.equal(record.status, 'finished');
  assert.equal(record.failure, null);
});


test('order, babysitOrder, and shippingOrder point at home docs/harness/mastra-code.md and roles.json defines shipping-verifier as Sol', () => {
  const card = { identifier: 'JUL-431', title: 'Hook tests fail in worktree', description: 'Fix hook tests.' };
  const prUrl = 'https://github.com/toddwyder/card-machine/pull/99';
  const harness = harnessDocPath(HOME_ROOT);
  assert.equal(harness, '/home/ubuntu/home/docs/harness/mastra-code.md');

  const shippingModel = readRoleModel('shipping', REPO_ROOT);
  const verifierModel = readRoleModel('shipping-verifier', REPO_ROOT);
  assert.equal(shippingModel, 'commandcode/deepseek/deepseek-v4.1-flash');
  assert.equal(verifierModel, 'openai/gpt-6.1-sol');

  assert.match(order(card, HOME_ROOT), /docs\/harness\/mastra-code\.md/);
  const bText = babysitOrder({ card, prUrl, homeRoot: HOME_ROOT });
  assert.match(bText, /playbooks\/babysit\.md/);
  assert.match(bText, /drive/);
  assert.match(bText, /docs\/harness\/mastra-code\.md/);
  assert.match(bText, /Landing belongs to Shipping/);

  const sText = shippingOrder({ card, prUrl, verifierModel, homeRoot: HOME_ROOT });
  assert.match(sText, /playbooks\/shipping\.md/);
  assert.match(sText, /docs\/harness\/mastra-code\.md/);
  assert.match(sText, /openai\/gpt-6\.1-sol/);
  assert.match(sText, /worker\.md before anything else\./);
  assert.match(sText, /PASS, PASS\+NOTES, or FAIL/);
});

test('runCardPipeline hands off Build -> Babysit -> Shipping (PASS) and records every session', async () => {
  const seen: Array<{ stage: string; attempt: number; model: string; subagentModel?: string; requireHelper: boolean }> = [];
  const result = await runCardPipeline({
    card: { identifier: 'JUL-431', title: 'Fix hook tests' },
    buildModel: 'commandcode/deepseek/deepseek-v4.1-flash',
    shippingModel: 'commandcode/deepseek/deepseek-v4.1-flash',
    verifierModel: 'openai/gpt-6.1-sol',
    mergeableOfPr: async () => 'MERGEABLE',
    runStage: async input => {
      seen.push({
        stage: input.stage,
        attempt: input.attempt,
        model: input.model,
        subagentModel: input.subagentModel,
        requireHelper: input.requireHelper,
      });
      if (input.stage === 'build') {
        return { status: 'finished', reply: 'Opened https://github.com/toddwyder/card-machine/pull/81', startedAt: 10, endedAt: 20, failure: null };
      }
      if (input.stage === 'babysit') {
        return { status: 'finished', reply: 'CI green and PR #81 is merge-ready.', startedAt: 30, endedAt: 40, failure: null };
      }
      return { status: 'finished', reply: 'Verifier posted PASS. Merged PR #81 (state: MERGED, baseRefName: main).', startedAt: 50, endedAt: 60, failure: null };
    },
  });

  assert.equal(result.status, 'finished');
  assert.equal(result.failure, null);
  assert.equal(result.prUrl, 'https://github.com/toddwyder/card-machine/pull/81');
  assert.deepEqual(seen, [
    { stage: 'build', attempt: 1, model: 'commandcode/deepseek/deepseek-v4.1-flash', subagentModel: 'commandcode/deepseek/deepseek-v4.1-flash', requireHelper: false },
    { stage: 'babysit', attempt: 1, model: 'commandcode/deepseek/deepseek-v4.1-flash', subagentModel: 'commandcode/deepseek/deepseek-v4.1-flash', requireHelper: false },
    { stage: 'shipping', attempt: 1, model: 'commandcode/deepseek/deepseek-v4.1-flash', subagentModel: 'openai/gpt-6.1-sol', requireHelper: true },
  ]);
  assert.equal(result.sessions.length, 3);
  assert.equal(result.sessions[2].verifierModel, 'openai/gpt-6.1-sol');
  assert.equal(result.sessions[2].outcome, 'merged');
});

test('runCardPipeline stops when GitHub reports a merge conflict and never starts Shipping', async () => {
  const stages: string[] = [];
  const asked: string[] = [];
  const result = await runCardPipeline({
    card: { identifier: 'JUL-431', title: 'Fix hook tests' },
    buildModel: 'm-build',
    shippingModel: 'm-ship',
    verifierModel: 'openai/gpt-6.1-sol',
    mergeableOfPr: async prUrl => {
      asked.push(prUrl);
      return 'CONFLICTING';
    },
    runStage: async input => {
      stages.push(input.stage);
      if (input.stage === 'build') {
        return { status: 'finished', reply: 'Opened https://github.com/toddwyder/card-machine/pull/82', startedAt: 1, endedAt: 2, failure: null };
      }
      return { status: 'finished', reply: 'Merge conflict on branch fix/jul-431; needs rebase onto main.', startedAt: 3, endedAt: 4, failure: null };
    },
  });

  assert.deepEqual(asked, ['https://github.com/toddwyder/card-machine/pull/82']);
  assert.deepEqual(stages, ['build', 'babysit']);
  assert.equal(result.status, 'stopped');
  assert.equal(result.failure?.check, 'Pull request has a merge conflict');
  assert.match(result.failure?.detail ?? '', /mergeable: CONFLICTING for https:\/\/github\.com\/toddwyder\/card-machine\/pull\/82/);
  assert.equal(result.sessions.at(-1)?.outcome, 'conflict');
});

test('runCardPipeline carries on to Shipping when Babysit says "No rebase needed" and GitHub reports the pull request mergeable', async () => {
  const stages: string[] = [];
  const result = await runCardPipeline({
    card: { identifier: 'JUL-432', title: 'Gate the verdict on the verifier' },
    buildModel: 'm-build',
    shippingModel: 'm-ship',
    verifierModel: 'openai/gpt-6.1-sol',
    mergeableOfPr: async () => 'MERGEABLE',
    runStage: async input => {
      stages.push(input.stage);
      if (input.stage === 'build') {
        return { status: 'finished', reply: 'Opened https://github.com/toddwyder/card-machine/pull/83', startedAt: 1, endedAt: 2, failure: null };
      }
      if (input.stage === 'babysit') {
        return {
          status: 'finished',
          reply:
            '1. **Conflicts** - none. `mergeable: MERGEABLE`, base is current, so no drift-sweep handoff. No rebase needed.',
          startedAt: 3,
          endedAt: 4,
          failure: null,
        };
      }
      return { status: 'finished', reply: 'Verifier posted PASS. Merged PR #83 (state: MERGED, baseRefName: main).', startedAt: 5, endedAt: 6, failure: null };
    },
  });

  assert.deepEqual(stages, ['build', 'babysit', 'shipping']);
  assert.equal(result.status, 'finished');
  assert.equal(result.failure, null);
  assert.equal(result.prUrl, 'https://github.com/toddwyder/card-machine/pull/83');
  assert.equal(result.sessions.at(-1)?.outcome, 'merged');
});

test('runCardPipeline stops before Shipping when Babysit never mentions a conflict but GitHub reports one', async () => {
  const stages: string[] = [];
  const result = await runCardPipeline({
    card: { identifier: 'JUL-433', title: 'Read the merge from GitHub' },
    buildModel: 'm-build',
    shippingModel: 'm-ship',
    verifierModel: 'openai/gpt-6.1-sol',
    mergeableOfPr: async () => 'CONFLICTING',
    runStage: async input => {
      stages.push(input.stage);
      if (input.stage === 'build') {
        return { status: 'finished', reply: 'Opened https://github.com/toddwyder/card-machine/pull/83', startedAt: 1, endedAt: 2, failure: null };
      }
      return { status: 'finished', reply: 'Checks green and the review findings are resolved.', startedAt: 3, endedAt: 4, failure: null };
    },
  });

  assert.deepEqual(stages, ['build', 'babysit']);
  assert.equal(result.status, 'stopped');
  assert.equal(result.failure?.check, 'Pull request has a merge conflict');
});

test('runCardPipeline retries Babysit -> Shipping once after a first FAIL, and stops on a second FAIL', async () => {
  // Case 1: First Shipping FAIL -> Babysit #2 fixes -> Second Shipping PASS -> finished
  const stagesRecover: string[] = [];
  const recovered = await runCardPipeline({
    card: { identifier: 'JUL-431', title: 'Fix hook tests' },
    buildModel: 'm-build',
    shippingModel: 'm-ship',
    verifierModel: 'openai/gpt-6.1-sol',
    mergeableOfPr: async () => 'MERGEABLE',
    runStage: async input => {
      stagesRecover.push(`${input.stage}#${input.attempt}`);
      if (input.stage === 'build') {
        return { status: 'finished', reply: 'PR: https://github.com/toddwyder/card-machine/pull/83', startedAt: 1, endedAt: 2, failure: null };
      }
      if (input.stage === 'babysit') {
        if (input.attempt === 2) assert.match(input.prompt, /Verdict: FAIL/);
        return { status: 'finished', reply: 'Checks green, merge-ready.', startedAt: 3, endedAt: 4, failure: null };
      }
      if (input.attempt === 1) {
        return { status: 'finished', reply: 'Verdict: FAIL. Missing hook test in worktree.', startedAt: 5, endedAt: 6, failure: null };
      }
      return { status: 'finished', reply: 'Verifier posted PASS+NOTES. Landed and confirmed merged.', startedAt: 7, endedAt: 8, failure: null };
    },
  });
  assert.deepEqual(stagesRecover, ['build#1', 'babysit#1', 'shipping#1', 'babysit#2', 'shipping#2']);
  assert.equal(recovered.status, 'finished');
  assert.equal(recovered.sessions.length, 5);

  // Case 2: Second Shipping FAIL -> stops with Shipping's reply (Todd's rule)
  const stagesTwice: string[] = [];
  const stopped = await runCardPipeline({
    card: { identifier: 'JUL-431', title: 'Fix hook tests' },
    buildModel: 'm-build',
    shippingModel: 'm-ship',
    verifierModel: 'openai/gpt-6.1-sol',
    mergeableOfPr: async () => 'MERGEABLE',
    runStage: async input => {
      stagesTwice.push(`${input.stage}#${input.attempt}`);
      if (input.stage === 'build') {
        return { status: 'finished', reply: 'PR: https://github.com/toddwyder/card-machine/pull/84', startedAt: 1, endedAt: 2, failure: null };
      }
      if (input.stage === 'babysit') {
        return { status: 'finished', reply: 'Checks green, merge-ready.', startedAt: 3, endedAt: 4, failure: null };
      }
      return { status: 'finished', reply: `Verdict: FAIL on attempt ${input.attempt}: still broken.`, startedAt: 5, endedAt: 6, failure: null };
    },
  });
  assert.deepEqual(stagesTwice, ['build#1', 'babysit#1', 'shipping#1', 'babysit#2', 'shipping#2']);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.failure?.check, 'Shipping FAIL (second failure on card)');
  assert.match(stopped.failure?.detail ?? '', /Verdict: FAIL on attempt 2/);
  assert.equal(extractPrUrl('PR: https://github.com/toddwyder/card-machine/pull/84'), 'https://github.com/toddwyder/card-machine/pull/84');
  assert.equal(parseShippingOutcome('Verdict: FAIL'), 'fail');
});

test('cardSubagents attaches post_verdict_check only when verifierCredentials are supplied', async () => {
  const { cardSubagents } = await import('./card-run.ts');
  const { tmpdir } = await import('node:os');
  const home = mkdtempSync(join(tmpdir(), 'card-subagents-home-'));
  try {
    mkdirSync(join(home, '.agents', 'agents'), { recursive: true });
    writeFileSync(join(home, '.agents', 'agents', 'poteto-agent.md'), '---\nname: poteto-agent\ndescription: test\n---\nBody\n');
    const buildSubagents = cardSubagents(home);
    assert.equal(buildSubagents[0].tools, undefined);

    const shippingSubagents = cardSubagents(home, {
      verifierCredentials: { appId: 6003704, privateKeyPem: 'pem' },
    });
    assert.ok(shippingSubagents[0].tools && 'post_verdict_check' in shippingSubagents[0].tools);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('shippingOrder instructs the verifier to post card-verifier/verdict with post_verdict_check', async () => {
  const { shippingOrder } = await import('./card-run.ts');
  const prompt = shippingOrder({
    card: { identifier: 'JUL-999', title: 'Test card' },
    prUrl: 'https://github.com/toddwyder/card-machine/pull/99',
    verifierModel: 'test/model',
  });
  assert.match(prompt, /card-verifier\/verdict/);
  assert.match(prompt, /post_verdict_check/);
});

test('saving machine/card-run.ts and machine/card-run.test.ts from dd6e78a does not stop a run', async t => {
  const fixture = JSON.parse(readFileSync(join(REPO_ROOT, 'machine/fixtures/stop-list-dd6e78a-writes.json'), 'utf8')) as {
    calls: Array<{ path: string; toolName: string; args: { path: string; content: string } }>;
  };

  for (const [index, call] of fixture.calls.entries()) {
    await t.test(`write_file of ${call.path}`, async st => {
      const dir = mkdtempSync(join(scratchDir, `card-run-dd6e78a-write-${index}-`));
      st.after(() => rmSync(dir, { recursive: true, force: true }));
      const run = fakeRun(
        [{ type: 'tool_start', toolCallId: `dd6e78a-${index}`, toolName: call.toolName, args: call.args }],
        { status: 'completed', exitCode: 0 },
      );
      const record = await executeCardRun({
        run,
        dir,
        card: { identifier: 'JUL-434', title: 'Remove remaining stop-list guards' },
        startedAt: 1000,
        go: { by: 'operator', via: 'Start', at: 1000 },
        worktreePath: null,
        settings: { timeLimitMs: 7_200_000, maxTurns: 200 },
      });
      assert.equal(
        record.failure,
        null,
        `write_file of ${call.path} must not stop the run (got: ${record.failure?.check ?? 'none'})`,
      );
      assert.equal(run.aborted, false, `write_file of ${call.path} must not abort the run`);
      assert.equal(record.status, 'finished', `write_file of ${call.path} must finish`);
    });
  }
});
