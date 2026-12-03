import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  babysitOrder,
  cardSessionPath,
  cardSkillPaths,
  cardSubagents,
  cardWorkspace,
  executeCardRun,
  expectedHelperKickoffLine,
  harnessDocPath,
  HELPERS_FILE,
  HOME_ROOT,
  makeRoom,
  makeWorktree,
  order,
  readCardRunSettings,
  readStageModel,
  REPO_ROOT,
  runCardPipeline,
  shippingOrder,
  VERIFIER_SUBAGENT_ID,
  type SpawnChild,
} from './card-run.ts';
import type { PullRequestState } from './pull-request-state.ts';
import { foldRunView } from '../dashboard/lib/run-view.ts';
import { readRunViewSettings } from '../dashboard/lib/run-view-settings.mjs';
import { scratchDir } from '../scripts/scratch-dir.mjs';
import { runMC } from '@mastra/code-sdk';
import type { MCRun, RunMCResult } from '@mastra/code-sdk';
import type { AgentControllerEvent } from '@mastra/core/agent-controller';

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

// A run has one limit, the clock. A settings file written for the turn limit that no longer exists
// must still boot the run, and the card-run.json in the repository must carry only the time limit.
test('a card-run settings file carrying only timeLimitMs is accepted and maxTurns is ignored', t => {
  const dir = mkdtempSync(join(scratchDir, 'card-run-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const stock = readCardRunSettings();
  assert.deepEqual({ ...stock }, { timeLimitMs: 2 * 60 * 60 * 1000 });
  assert.equal('maxTurns' in stock, false, 'the settings type has no turn limit');

  writeFileSync(join(dir, 'only-time.json'), '{"timeLimitMs":5400000}\n');
  assert.deepEqual({ ...readCardRunSettings(join(dir, 'only-time.json')) }, { timeLimitMs: 5_400_000 });

  writeFileSync(join(dir, 'with-turns.json'), '{"timeLimitMs":5400000,"maxTurns":200}\n');
  const withTurns = readCardRunSettings(join(dir, 'with-turns.json'));
  assert.deepEqual({ ...withTurns }, { timeLimitMs: 5_400_000 });
  assert.equal('maxTurns' in withTurns, false, 'a leftover maxTurns is dropped, not read');

  writeFileSync(join(dir, 'no-limit.json'), '{"maxTurns":200}\n');
  assert.throws(() => readCardRunSettings(join(dir, 'no-limit.json')));
  writeFileSync(join(dir, 'zero.json'), '{"timeLimitMs":0}\n');
  assert.throws(() => readCardRunSettings(join(dir, 'zero.json')));
});

// A stage's model comes from the file pstack itself reads. A role the file never names, or one set
// to inherit-parent or auto, runs on the model Start chose for the card, and a stage never stops a
// card over a missing line: reading this file must not throw.
test('readStageModel reads the model pstack names for a role and throws for inherit-parent, auto, and a missing role', () => {
  const dir = mkdtempSync(join(tmpdir(), 'card-run-models-'));
  const file = join(dir, 'pstack-models.md');
  try {
    writeFileSync(file, [
      '# comment',
      'build: prov/build-model',
      'shipping: prov/shipping-model',
      'shipping-verifier: prov/verifier-model',
      'babysit: inherit-parent',
      'retro: auto',
    ].join('\n'));
    assert.equal(readStageModel('build', file), 'prov/build-model');
    assert.equal(readStageModel('shipping', file), 'prov/shipping-model');
    assert.equal(readStageModel('shipping-verifier', file), 'prov/verifier-model');
    assert.throws(() => readStageModel('babysit', file), (err: unknown) => {
      const msg = String((err as Error)?.message ?? err);
      return msg.includes('babysit') && msg.includes(file);
    });
    assert.throws(() => readStageModel('retro', file), (err: unknown) => {
      const msg = String((err as Error)?.message ?? err);
      return msg.includes('retro') && msg.includes(file);
    });
    assert.throws(() => readStageModel('missing-role', file), (err: unknown) => {
      const msg = String((err as Error)?.message ?? err);
      return msg.includes('missing-role') && msg.includes(file);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fakeRun(events: AgentControllerEvent[], finalResult: Partial<RunMCResult>): MCRun {
  return {
    abort() {},
    async *[Symbol.asyncIterator]() {
      for (const event of events) {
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

test('the time limit stops the run and names the limit in the record and the Run view', async t => {
  const dir = mkdtempSync(join(scratchDir, 'card-run-limits-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = { timeLimitMs: 7_200_000 };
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
  assert.equal(timedOut.playbook, '', 'a run that declared no playbook records none');
  assert.equal(timedOut.failure?.check, 'Card run time limit reached');
  const timeoutView = foldRunView({ session: { ...timedOut, endedAt: 2000 }, settings: viewSettings, now: 2000 });
  assert.equal(timeoutView.lastResult?.status, 'stopped');
  assert.ok((timeoutView.warnings[0]?.text ?? '').includes('Card run time limit reached'));
});

test('runMC itself enforces timeoutMs without a model call', async () => {
  const listeners = new Set<(event: AgentControllerEvent) => void>();
  const quietSession = {
    thread: { getId: () => 'thread-1', list: async () => [], create: async () => {} },
    identity: { getResourceId: () => 'res-1' },
    mode: { get: () => 'build' },
    displayState: { get: () => ({ pendingSuspensions: new Map() }) },
    subscribe(fn: (event: AgentControllerEvent) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    abort() {
      for (const fn of listeners) fn({ type: 'agent_end', reason: 'aborted' } as AgentControllerEvent);
    },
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
    settings: { timeLimitMs: 7_200_000 },
  });
  assert.equal(record.status, 'finished');
  assert.equal(record.playbook, '');
  assert.equal(record.helpers?.length, 1);
  assert.equal(record.helpers?.[0].kickoff, kickoff);
  assert.equal(record.helpers?.[0].result, 'Slice done');

  const lines = readFileSync(join(dir, HELPERS_FILE), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kickoff, kickoff);
  assert.equal(lines[0].result, 'Slice done');
});

// The kickoff line is a rule in the prompt, not a stop. A helper started without it is a mistake
// the operator reads on the Run view, and it must not take the card's work down with it.
test('a helper started with a kickoff that does not begin with the worker.md line no longer stops the run, and is still recorded', async t => {
  const dir = mkdtempSync(join(scratchDir, 'card-run-bad-helper-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const kickoff = 'Implement the slice without reading worker.md first.';
  const run = fakeRun([
    { type: 'subagent_start', toolCallId: 'tc-bad', agentType: 'poteto-agent', task: kickoff, modelId: 'm' },
    { type: 'subagent_end', toolCallId: 'tc-bad', agentType: 'poteto-agent', result: 'Slice done', isError: false, durationMs: 12 },
  ], { status: 'completed' });

  const record = await executeCardRun({
    run,
    dir,
    card: { identifier: 'JUL-999', title: 'Helper kickoff test' },
    startedAt: 1000,
    go: { by: 'operator', via: 'Start', at: 1000 },
    worktreePath: null,
    settings: { timeLimitMs: 7_200_000 },
  });
  assert.equal(record.status, 'finished');
  assert.equal(record.failure, null);
  assert.equal(record.helpers?.length, 1);
  assert.equal(record.helpers?.[0].kickoff, kickoff);
  const lines = readFileSync(join(dir, HELPERS_FILE), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines.length, 1, 'the helper is recorded whether or not it read worker.md');
});

// The to-do list is how the Run view draws the playbook, not a claim the run checks. A session that
// writes its own work items declares no playbook, and the card still runs to the end.
test('a to-do list whose items name no playbook step is not refused, and the run finishes', async t => {
  const dir = mkdtempSync(join(scratchDir, 'card-run-no-playbook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const viewSettings = readRunViewSettings();
  const run = fakeRun([
    {
      type: 'tool_start',
      toolCallId: 'todo-1',
      toolName: 'task_write',
      args: {
        tasks: [
          { content: 'Read the failing hook test', status: 'completed' },
          { content: 'Make the worktree tests honest about PATH', status: 'in_progress' },
        ],
      },
    },
  ], { status: 'completed' });

  const record = await executeCardRun({
    run,
    dir,
    card: { identifier: 'JUL-999', title: 'No playbook steps test' },
    startedAt: 1000,
    go: { by: 'operator', via: 'Start', at: 1000 },
    worktreePath: null,
    settings: { timeLimitMs: 7_200_000 },
  });
  assert.equal(record.status, 'finished');
  assert.equal(record.failure, null);
  assert.equal(record.playbook, '', 'no playbook is recorded when no step names one');
  const view = foldRunView({ session: { ...record, endedAt: 2000 }, settings: viewSettings, now: 2000 });
  assert.equal(view.lastResult?.status, 'finished');
});

test('order(card) sends the session to prove the change and stop at Opening a PR', () => {
  const text = order({ identifier: 'JUL-431', title: 'Hook tests fail inside worktree', description: 'Fix hook tests.' });
  assert.ok(!text.includes('You are running alone'));
  assert.ok(!text.includes('run Autopilot-full'));
  assert.ok(!text.includes('Playbook:'), 'the session picks its playbook, the prompt declares none');
  assert.ok(!text.includes('autopilot'));
  assert.ok(!text.includes('requires a helper'));
  assert.ok(text.includes('No person is available during the run, so make choices that can be undone and say why, decide rather than ask, keep working rather than wait, and use helpers as the playbook says.'));
  assert.ok(text.includes(expectedHelperKickoffLine(HOME_ROOT)));
  assert.ok(text.includes("git diff --name-only origin/main...HEAD"));
  assert.ok(text.includes("verify skill feature map"));
  assert.ok(text.includes("test results alone prove nothing"));
  assert.ok(text.includes(harnessDocPath(HOME_ROOT)));
  assert.ok(text.includes('End with `Opening a PR`'));
  assert.ok(text.includes('do not run `gh pr merge` or any GitHub merge API call'));
});

// JUL-439: a card that already carries an open pull request runs on it, so Build must continue
// that pull request rather than open a second one.
test('order(card) names the pull request the card already has open, and names none otherwise', () => {
  const prUrl = 'https://github.com/toddwyder/recipes/pull/744';
  const card = { identifier: 'JUL-438', title: 'Prove Julia with e2e on its preview', description: 'Fix the tests.' };
  const withPullRequest = order({ ...card, pullRequest: prUrl });
  assert.ok(withPullRequest.includes('already has an open pull request'));
  assert.ok(withPullRequest.includes(prUrl));
  assert.ok(withPullRequest.includes('instead of opening another'));
  assert.ok(withPullRequest.includes('put its address in your report'));
  for (const withoutPullRequest of [order(card), order({ ...card, pullRequest: null })]) {
    assert.ok(!withoutPullRequest.includes('pull request, https://github.com'));
    assert.ok(!withoutPullRequest.includes('already has an open pull request'));
  }
});

// The guard read every tool input as if it were a merge. These are the calls recorded in card
// runs that it stopped: JUL-432 saved a file whose text says not to merge, and JUL-434 grepped
// for the words. Neither was merging anything, so both runs must carry on.
test('recorded calls that mention a merge without attempting one do not stop a run', async t => {
  const fixture = JSON.parse(readFileSync(join(REPO_ROOT, 'machine/fixtures/merge-guard-recorded-calls.json'), 'utf8')) as {
    calls: Array<{ card: string; toolName: string; args: Record<string, unknown> }>;
  };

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
    settings: { timeLimitMs: 7_200_000 },
  });
  assert.equal(record.status, 'finished');
  assert.equal(record.failure, null);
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
        settings: { timeLimitMs: 7_200_000 },
      });
      assert.equal(
        record.failure,
        null,
        `write_file of ${call.path} must not stop the run (got: ${record.failure?.check ?? 'none'})`,
      );
      assert.equal(record.status, 'finished', `write_file of ${call.path} must finish`);
    });
  }
});

test('order, babysitOrder, and shippingOrder point at home docs/harness/mastra-code.md', () => {
  const card = { identifier: 'JUL-431', title: 'Hook tests fail in worktree', description: 'Fix hook tests.' };
  const prUrl = 'https://github.com/toddwyder/card-machine/pull/99';
  const harness = harnessDocPath(HOME_ROOT);
  assert.equal(harness, '/home/ubuntu/home/docs/harness/mastra-code.md');

  assert.ok(order(card, HOME_ROOT).includes('docs/harness/mastra-code.md'));
  const bText = babysitOrder({ card, prUrl, homeRoot: HOME_ROOT });
  assert.ok(bText.includes('playbooks/babysit.md'));
  assert.ok(bText.includes('drive'));
  assert.ok(bText.includes('docs/harness/mastra-code.md'));
  assert.ok(bText.includes('Landing belongs to Shipping'));

  const sText = shippingOrder({ card, prUrl, verifierModel: 'openai/gpt-6.1-sol', homeRoot: HOME_ROOT });
  assert.ok(sText.includes('playbooks/shipping.md'));
  assert.ok(sText.includes('docs/harness/mastra-code.md'));
  assert.ok(sText.includes('openai/gpt-6.1-sol'));
  assert.ok(sText.includes(expectedHelperKickoffLine(HOME_ROOT)));
  assert.ok(sText.includes('PASS, PASS+NOTES, or FAIL'));
});

test('runCardPipeline hands off Build -> Babysit -> Shipping (PASS) and records every session', async () => {
  const seen: Array<{ stage: string; attempt: number; model: string; subagentModel?: string }> = [];
  const result = await runCardPipeline({
    card: { identifier: 'JUL-431', title: 'Fix hook tests' },
    buildModel: 'commandcode/deepseek/deepseek-v4.1-flash',
    shippingModel: 'commandcode/deepseek/deepseek-v4.1-flash',
    verifierModel: 'openai/gpt-6.1-sol',
    pullRequestForBuild: async () => 'https://github.com/toddwyder/card-machine/pull/81',
    pullRequestStateOf: async () => ({ merged: true, headSha: 'sha-81', verdict: 'success' }),
    runStage: async input => {
      seen.push({
        stage: input.stage,
        attempt: input.attempt,
        model: input.model,
        subagentModel: input.subagentModel,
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
    { stage: 'build', attempt: 1, model: 'commandcode/deepseek/deepseek-v4.1-flash', subagentModel: 'commandcode/deepseek/deepseek-v4.1-flash' },
    { stage: 'babysit', attempt: 1, model: 'commandcode/deepseek/deepseek-v4.1-flash', subagentModel: 'commandcode/deepseek/deepseek-v4.1-flash' },
    { stage: 'shipping', attempt: 1, model: 'commandcode/deepseek/deepseek-v4.1-flash', subagentModel: 'commandcode/deepseek/deepseek-v4.1-flash' },
  ]);
  assert.equal(result.sessions.length, 3);
  assert.equal(result.sessions[2].verifierModel, 'openai/gpt-6.1-sol');
  assert.equal(result.sessions[2].outcome, 'merged');
});

type PipelineShape = { steps: string[]; sessions: string[]; status: string; failure: string | null };

// What the pipeline did, in the words the Run view reads: which stage ran on which attempt, how
// each recorded session ended, and the card's status and failure.
async function pipelineShape({ shippingReply, babysitReply, state }: { shippingReply: string; babysitReply: string; state: PullRequestState }): Promise<PipelineShape> {
  const steps: string[] = [];
  const result = await runCardPipeline({
    card: { identifier: 'JUL-432', title: 'Gate the verdict on the verifier' },
    buildModel: 'm-build',
    shippingModel: 'm-ship',
    verifierModel: 'm-verifier',
    pullRequestForBuild: async () => 'https://github.com/toddwyder/card-machine/pull/83',
    pullRequestStateOf: async () => state,
    runStage: async input => {
      steps.push(`${input.stage}#${input.attempt}`);
      if (input.stage === 'build') {
        return { status: 'finished', reply: 'Opened https://github.com/toddwyder/card-machine/pull/83', startedAt: 1, endedAt: 2, failure: null };
      }
      if (input.stage === 'babysit') {
        return { status: 'finished', reply: babysitReply, startedAt: 3, endedAt: 4, failure: null };
      }
      return { status: 'finished', reply: shippingReply, startedAt: 5, endedAt: 6, failure: null };
    },
  });
  return {
    steps,
    sessions: result.sessions.map(session => `${session.stage}#${session.attempt}:${session.outcome ?? 'no outcome'}`),
    status: result.status,
    failure: result.failure?.check ?? null,
  };
}

// GitHub's record of the pull request decides Shipping, never the words the stage wrote. JUL-432
// ended on its sentence "No rebase needed" and JUL-433 on a reply that never mentioned the conflict
// GitHub reported. Each card's recorded reply is run here beside its opposite: a merge that did not
// happen, a conflict that is not there, and a PASS the verdict check denies.
const RECORDED_AND_OPPOSITE_REPLIES = [
  {
    recorded: 'Verifier posted PASS. Merged PR #83 (state: MERGED, baseRefName: main).',
    opposite: 'Verifier posted FAIL and I did not merge. The branch has a merge conflict on main and needs a rebase.',
  },
  {
    recorded: 'Checks are green and the verifier posted PASS+NOTES. Landing is Shipping to do.',
    opposite: 'Merged PR #83 just now, baseRefName main, so the work is on trunk.',
  },
];

test('Shipping ends on GitHub state, not on the reply, for the recorded JUL-432 and JUL-433 replies and their opposites', async () => {
  // A FAIL verdict on GitHub: one retry, then the second failure stops the card.
  const failExpected: PipelineShape = {
    steps: ['build#1', 'babysit#1', 'shipping#1', 'babysit#2', 'shipping#2'],
    sessions: ['build#1:pr-opened', 'babysit#1:merge-ready', 'shipping#1:fail', 'babysit#2:merge-ready', 'shipping#2:fail'],
    status: 'stopped',
    failure: 'Shipping FAIL (second failure on card)',
  };
  for (const replies of RECORDED_AND_OPPOSITE_REPLIES) {
    for (const reply of [replies.recorded, replies.opposite]) {
      const shape = await pipelineShape({
        shippingReply: reply,
        babysitReply: replies.recorded,
        state: { merged: false, headSha: 'sha-83', verdict: 'failure' },
      });
      assert.deepEqual(shape, failExpected, `the FAIL verdict decides even though the reply says: ${reply}`);
    }
  }

  // A merge GitHub saw: the first Shipping session finishes the card, and the verdict never matters.
  const mergedExpected: PipelineShape = {
    steps: ['build#1', 'babysit#1', 'shipping#1'],
    sessions: ['build#1:pr-opened', 'babysit#1:merge-ready', 'shipping#1:merged'],
    status: 'finished',
    failure: null,
  };
  for (const replies of RECORDED_AND_OPPOSITE_REPLIES) {
    for (const reply of [replies.recorded, replies.opposite]) {
      const shape = await pipelineShape({
        shippingReply: reply,
        babysitReply: replies.recorded,
        state: { merged: true, headSha: 'sha-83', verdict: 'failure' },
      });
      assert.deepEqual(shape, mergedExpected, `the merge decides even though the reply says: ${reply}`);
    }
  }
});

// Babysit's report decides nothing. A pull request that really conflicts cannot merge, and Shipping
// reports that itself, so both wordings carry on to Shipping when GitHub says the PR is open.
test('Babysit saying "No rebase needed" and Babysit reporting a merge conflict both carry on to Shipping', async () => {
  const replies = [
    '1. **Conflicts** - none. `mergeable: MERGEABLE`, base is current, so no drift-sweep handoff. No rebase needed.',
    'Merge conflict on branch fix/jul-433; it needs a rebase onto main before this can land.',
  ];
  for (const babysitReply of replies) {
    const stages: string[] = [];
    const result = await runCardPipeline({
      card: { identifier: 'JUL-433', title: 'Read the merge from GitHub' },
      buildModel: 'm-build',
      shippingModel: 'm-ship',
      verifierModel: 'm-verifier',
      pullRequestForBuild: async () => 'https://github.com/toddwyder/card-machine/pull/84',
      pullRequestStateOf: async () => ({ merged: false, headSha: 'sha-84', verdict: null }),
      runStage: async input => {
        stages.push(`${input.stage}#${input.attempt}`);
        if (input.stage === 'build') {
          return { status: 'finished', reply: 'Opened https://github.com/toddwyder/card-machine/pull/84', startedAt: 1, endedAt: 2, failure: null };
        }
        return { status: 'finished', reply: babysitReply, startedAt: 3, endedAt: 4, failure: null };
      },
    });
    assert.deepEqual(stages, ['build#1', 'babysit#1', 'shipping#1'], `Babysit must not stop the run on: ${babysitReply}`);
    assert.equal(result.sessions.at(-1)?.stage, 'shipping');
    assert.equal(result.sessions.at(-1)?.outcome, 'unknown', 'an open pull request with no verdict is unknown, not a stop');
    assert.equal(result.status, 'stopped');
    assert.equal(result.failure?.check, 'Shipping ended without a merge or a FAIL verdict on GitHub');
  }
});

test('runCardPipeline retries Babysit -> Shipping once after a first FAIL, and stops on a second FAIL', async () => {
  // Case 1: first Shipping session meets a FAIL verdict, Babysit #2 fixes it, the merge finishes
  const stagesRecover: string[] = [];
  const verdictsInOrder = [{ merged: false, verdict: 'failure' }, { merged: true, verdict: 'success' }];
  const recovered = await runCardPipeline({
    card: { identifier: 'JUL-431', title: 'Fix hook tests' },
    buildModel: 'm-build',
    shippingModel: 'm-ship',
    verifierModel: 'openai/gpt-6.1-sol',
    pullRequestForBuild: async () => 'https://github.com/toddwyder/card-machine/pull/83',
    pullRequestStateOf: async () => {
      const state = verdictsInOrder.shift()!;
      return { merged: state.merged, headSha: 'sha-83', verdict: state.verdict as 'success' | 'failure' };
    },
    runStage: async input => {
      stagesRecover.push(`${input.stage}#${input.attempt}`);
      if (input.stage === 'build') {
        return { status: 'finished', reply: 'PR: https://github.com/toddwyder/card-machine/pull/83', startedAt: 1, endedAt: 2, failure: null };
      }
      if (input.stage === 'babysit') {
        if (input.attempt === 2) assert.ok(input.prompt.includes('Address this Shipping FAIL review finding'), 'the second Babysit is told what failed');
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
  assert.deepEqual(recovered.sessions.map(session => session.outcome), ['pr-opened', 'merge-ready', 'fail', 'merge-ready', 'merged']);

  // Case 2: the verdict check says FAIL twice, so the card stops on the second failure
  const stagesTwice: string[] = [];
  const stopped = await runCardPipeline({
    card: { identifier: 'JUL-431', title: 'Fix hook tests' },
    buildModel: 'm-build',
    shippingModel: 'm-ship',
    verifierModel: 'openai/gpt-6.1-sol',
    pullRequestForBuild: async () => 'https://github.com/toddwyder/card-machine/pull/84',
    pullRequestStateOf: async () => ({ merged: false, headSha: 'sha-84', verdict: 'failure' }),
    runStage: async input => {
      stagesTwice.push(`${input.stage}#${input.attempt}`);
      if (input.stage === 'build') {
        return { status: 'finished', reply: 'PR: https://github.com/toddwyder/card-machine/pull/84', startedAt: 1, endedAt: 2, failure: null };
      }
      if (input.stage === 'babysit') {
        return { status: 'finished', reply: 'Checks green, merge-ready.', startedAt: 3, endedAt: 4, failure: null };
      }
      return { status: 'finished', reply: `Verifier posted PASS on attempt ${input.attempt}.`, startedAt: 5, endedAt: 6, failure: null };
    },
  });
  assert.deepEqual(stagesTwice, ['build#1', 'babysit#1', 'shipping#1', 'babysit#2', 'shipping#2']);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.failure?.check, 'Shipping FAIL (second failure on card)');
  assert.deepEqual(stopped.sessions.map(session => session.outcome), ['pr-opened', 'merge-ready', 'fail', 'merge-ready', 'fail']);
});

test('cardSubagents gives post_verdict_check only to shipping-verifier, never to non-verifier poteto-agent', async () => {
  const { cardSubagents, VERIFIER_SUBAGENT_ID } = await import('./card-run.ts');
  const { tmpdir } = await import('node:os');
  const home = mkdtempSync(join(tmpdir(), 'card-subagents-home-'));
  try {
    mkdirSync(join(home, '.agents', 'agents'), { recursive: true });
    writeFileSync(join(home, '.agents', 'agents', 'poteto-agent.md'), '---\nname: poteto-agent\ndescription: test\n---\nBody\n');
    const buildSubagents = cardSubagents(home);
    assert.equal(buildSubagents.length, 1);
    assert.equal(buildSubagents[0].id, 'poteto-agent');
    assert.equal(buildSubagents[0].tools, undefined);

    const shippingSubagents = cardSubagents(home, {
      verifierCredentials: { appId: 6003704, privateKeyPem: 'pem' },
      verifierModel: 'openai/gpt-6.1-sol',
    });
    const poteto = shippingSubagents.find(a => a.id === 'poteto-agent');
    const verifier = shippingSubagents.find(a => a.id === VERIFIER_SUBAGENT_ID);
    assert.ok(poteto);
    assert.ok(verifier);
    assert.equal(poteto.tools, undefined, 'non-verifier Shipping helper must not hold post_verdict_check');
    assert.ok(verifier.tools && 'post_verdict_check' in verifier.tools, 'only shipping-verifier holds post_verdict_check');
    assert.equal(verifier.defaultModelId, 'openai/gpt-6.1-sol');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('JUL-434 recorded Build reply with no PR link still starts Babysit on PR 88 from GitHub', async () => {
  const jul434Reply = 'Done. PR #88 is open and all five CI checks pass.';
  const stages: string[] = [];
  let babysitPrUrl: string | null | undefined;
  const result = await runCardPipeline({
    card: { identifier: 'JUL-434', title: 'Card runs stop on the machine checks' },
    buildModel: 'm-build',
    babysitModel: 'm-babysit',
    shippingModel: 'm-ship',
    verifierModel: 'm-verifier',
    pullRequestForBuild: async () => 'https://github.com/toddwyder/card-machine/pull/88',
    pullRequestStateOf: async () => ({ merged: true, headSha: 'd06757f', verdict: 'success' }),
    runStage: async input => {
      stages.push(`${input.stage}#${input.attempt}`);
      if (input.stage === 'build') {
        return { status: 'finished', reply: jul434Reply, startedAt: 1, endedAt: 2, failure: null };
      }
      if (input.stage === 'babysit') babysitPrUrl = input.prUrl;
      return { status: 'finished', reply: 'Done.', startedAt: 3, endedAt: 4, failure: null };
    },
  });
  assert.equal(babysitPrUrl, 'https://github.com/toddwyder/card-machine/pull/88');
  assert.deepEqual(stages, ['build#1', 'babysit#1', 'shipping#1']);
  assert.equal(result.status, 'finished');
});

test('card-run process with one GitHub App key withheld ends immediately naming the missing key', async () => {
  const { execFileSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'card-run-missing-key-'));
  try {
    const payload = join(dir, 'payload.json');
    writeFileSync(payload, JSON.stringify({
      card: { identifier: 'TEST-0', title: 'Missing key test' },
      model: 'commandcode/deepseek/deepseek-v4.1-flash',
      sessionDir: dir,
      repo: REPO_ROOT,
      startedAt: Date.now(),
      go: { by: 'test' },
    }));
    const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_APP_PRIVATE_KEY: 'only-machine-key' };
    delete env.GITHUB_VERIFIER_PRIVATE_KEY;
    delete env.LINEAR_API_KEY;
    delete env.GITHUB_TOKEN;
    delete env.GH_TOKEN;
    let failed = false;
    try {
      execFileSync(process.execPath, [join(REPO_ROOT, 'machine', 'card-run.ts'), '--payload', payload], {
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      failed = true;
    }
    assert.equal(failed, true, 'process must exit non-zero when a key is withheld');
    const record = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
    assert.equal(record.status, 'stopped');
    assert.equal(record.failure.check.includes('GITHUB_VERIFIER_PRIVATE_KEY'), true);
    assert.equal(record.failure.check.includes('GITHUB_APP_PRIVATE_KEY'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('card-run process whose payload names no repo stops by name instead of running in this machine\'s own repo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'card-run-no-repo-'));
  try {
    const payload = join(dir, 'payload.json');
    writeFileSync(payload, JSON.stringify({
      card: { identifier: 'JUL-341', title: 'A recipes card' },
      model: 'commandcode/deepseek/deepseek-v4.1-flash',
      sessionDir: dir,
      startedAt: Date.now(),
      go: { by: 'test' },
    }));
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.LINEAR_API_KEY;
    let failed = false;
    try {
      execFileSync(process.execPath, [join(REPO_ROOT, 'machine', 'card-run.ts'), '--payload', payload], {
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      failed = true;
    }
    assert.equal(failed, true, 'a payload with no repo must stop the run');
    const record = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
    assert.equal(record.status, 'stopped');
    assert.equal(record.repo, null);
    assert.equal(record.worktree, null);
    assert.equal(record.failure.check, 'Start names the repo the card runs in');
    assert.equal(
      record.failure.detail.includes('no checkout to open'),
      true,
      'the record names why the run had nowhere to go',
    );
    assert.equal(
      existsSync(join(dir, 'observability.duckdb')),
      false,
      'the run stops before it opens a session',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finalizeCardRunCleanup removes planted leftovers at the end of a run', async () => {
  const { finalizeCardRunCleanup } = await import('./card-run.ts');
  const { existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const scratch = mkdtempSync(join(tmpdir(), 'card-run-cleanup-'));
  const planted = join(scratch, 'planted-leftover');
  mkdirSync(planted, { recursive: true });
  try {
    await finalizeCardRunCleanup(async () => {
      rmSync(planted, { recursive: true, force: true });
    });
    assert.equal(existsSync(planted), false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('shippingOrder instructs the verifier to post card-verifier/verdict with post_verdict_check', async () => {
  const { shippingOrder } = await import('./card-run.ts');
  const prompt = shippingOrder({
    card: { identifier: 'JUL-999', title: 'Test card' },
    prUrl: 'https://github.com/toddwyder/card-machine/pull/99',
    verifierModel: 'test/model',
  });
  assert.ok(prompt.includes('card-verifier/verdict'));
  assert.ok(prompt.includes('post_verdict_check'));
  assert.ok(prompt.includes('git diff --name-only origin/main...HEAD'));
  assert.ok(prompt.includes('verify skill feature map'));
  assert.ok(prompt.includes('refuses a verdict without artifacts'));
});

test('shippingOrder carries the card body and tells Shipping to hand the card itself to the verifier', () => {
  const description = 'Goal: every verdict names the card it judged. Constraint: do not merge on FAIL.';
  const prompt = shippingOrder({
    card: { identifier: 'JUL-441', title: 'Shipping judges the pull request against its card', description },
    prUrl: 'https://github.com/toddwyder/card-machine/pull/99',
    verifierModel: 'test/model',
  });
  assert.ok(
    prompt.includes(description),
    'without the body Shipping reads a title and nothing else, so the verdict judges the pull request against no goal or constraint',
  );
  assert.ok(
    prompt.includes('Hand the verifier the card itself'),
    'the verifier has to receive the card, not the pull request description that Build wrote over it',
  );
  assert.ok(prompt.includes("the card's goal and constraints"));
});

test('cardSubagents gives poteto-agent the helper model and shipping-verifier its own verifier model', () => {
  const home = mkdtempSync(join(tmpdir(), 'card-subagents-models-'));
  try {
    mkdirSync(join(home, '.agents', 'agents'), { recursive: true });
    writeFileSync(join(home, '.agents', 'agents', 'poteto-agent.md'), '---\nname: poteto-agent\ndescription: test\n---\nBody\n');
    const agents = cardSubagents(home, {
      helperModel: 'prov/helper-model',
      verifierCredentials: { appId: 6003704, privateKeyPem: 'pem' },
      verifierModel: 'prov/verifier-model',
    });
    const poteto = agents.find(agent => agent.id === 'poteto-agent');
    const verifier = agents.find(agent => agent.id === VERIFIER_SUBAGENT_ID);
    assert.equal(
      poteto?.defaultModelId,
      'prov/helper-model',
      'each definition carries its own model, because a global override returns first and the verifier would run on the builder model',
    );
    assert.equal(verifier?.defaultModelId, 'prov/verifier-model');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('replayed run with distinct stage lines records every session and helper start with its model from pstack-models.md', async () => {
  const { readCardStageModels, executeCardRun, VERIFIER_SUBAGENT_ID } = await import('./card-run.ts');
  const dir = mkdtempSync(join(tmpdir(), 'card-run-replay-models-'));
  const modelsFile = join(dir, 'pstack-models.md');
  writeFileSync(modelsFile, [
    'build: prov/distinct-build-model',
    'babysit: prov/distinct-babysit-model',
    'shipping: prov/distinct-shipping-model',
    'shipping-verifier: prov/distinct-verifier-model',
  ].join('\n') + '\n');
  try {
    const stageModels = readCardStageModels(modelsFile);
    let record: any = {
      card: 'JUL-434',
      title: 'Replay distinct stage models',
      startedAt: 1000,
      endedAt: null,
      status: 'running',
      playbook: '',
      go: { by: 'test' },
      worktree: null,
      failure: null,
      threadId: null,
      tokens: 0,
      lastActivityAt: 1000,
      heartbeatAt: 1000,
      helpers: [],
      sessions: [],
    };
    const makeReplayRun = (events: any[], finalText: string) => ({
      async *[Symbol.asyncIterator]() {
        for (const ev of events) yield ev;
      },
      result: Promise.resolve({ status: 'completed', text: finalText }),
    });

    const pipeline = await runCardPipeline({
      card: { identifier: 'JUL-434', title: 'Replay distinct stage models' },
      buildModel: stageModels.build,
      babysitModel: stageModels.babysit,
      shippingModel: stageModels.shipping,
      verifierModel: stageModels.verifier,
      pullRequestForBuild: async () => 'https://github.com/toddwyder/card-machine/pull/88',
      pullRequestStateOf: async () => ({ merged: true, headSha: '64a675e', verdict: 'success' }),
      onSessionRecorded: async entry => {
        record.sessions = [...record.sessions, entry];
      },
      runStage: async stageInput => {
        const events = stageInput.stage === 'shipping'
          ? [
              { type: 'subagent_start', toolCallId: 'ship-helper', agentType: 'poteto-agent', task: 'check pr' },
              { type: 'subagent_end', toolCallId: 'ship-helper', result: 'ok', isError: false, durationMs: 10 },
              { type: 'subagent_start', toolCallId: 'ship-verifier', agentType: VERIFIER_SUBAGENT_ID, task: 'verify pr' },
              { type: 'subagent_end', toolCallId: 'ship-verifier', result: 'PASS', isError: false, durationMs: 15 },
            ]
          : [
              { type: 'subagent_start', toolCallId: `${stageInput.stage}-helper`, agentType: 'poteto-agent', task: `work ${stageInput.stage}` },
              { type: 'subagent_end', toolCallId: `${stageInput.stage}-helper`, result: 'ok', isError: false, durationMs: 10 },
            ];
        const stageRec = await executeCardRun({
          run: makeReplayRun(events, `Done ${stageInput.stage}`) as any,
          dir,
          card: { identifier: 'JUL-434', title: 'Replay distinct stage models' },
          startedAt: 1000,
          go: { by: 'test' },
          worktreePath: null,
          settings: { timeLimitMs: 60_000 },
          initialRecord: { ...record, helpers: [...record.helpers] },
          defaultHelperModel: stageInput.subagentModel ?? stageInput.model,
          verifierModel: stageInput.stage === 'shipping' ? stageModels.verifier : undefined,
          onRecordUpdate: updated => { record = { ...updated, sessions: record.sessions }; },
        });
        return {
          status: stageRec.status,
          reply: stageRec.lastReply ?? '',
          startedAt: 1001,
          endedAt: 1002,
          failure: stageRec.failure,
          prUrl: stageInput.prUrl ?? null,
        };
      },
    });

    assert.equal(pipeline.status, 'finished');
    assert.deepEqual(
      pipeline.sessions.map(s => ({ stage: s.stage, model: s.model, verifierModel: s.verifierModel })),
      [
        { stage: 'build', model: 'prov/distinct-build-model', verifierModel: undefined },
        { stage: 'babysit', model: 'prov/distinct-babysit-model', verifierModel: undefined },
        { stage: 'shipping', model: 'prov/distinct-shipping-model', verifierModel: 'prov/distinct-verifier-model' },
      ],
    );
    assert.deepEqual(
      record.helpers.map((h: any) => ({ id: h.toolCallId, agentType: h.agentType, modelId: h.modelId })),
      [
        { id: 'build-helper', agentType: 'poteto-agent', modelId: 'prov/distinct-build-model' },
        { id: 'babysit-helper', agentType: 'poteto-agent', modelId: 'prov/distinct-babysit-model' },
        { id: 'ship-helper', agentType: 'poteto-agent', modelId: 'prov/distinct-shipping-model' },
        { id: 'ship-verifier', agentType: VERIFIER_SUBAGENT_ID, modelId: 'prov/distinct-verifier-model' },
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a stage that starts from a copy with an old heartbeat writes a fresh heartbeat', async () => {
  const { executeCardRun } = await import('./card-run.ts');
  const dir = mkdtempSync(join(tmpdir(), 'card-run-heartbeat-'));
  try {
    const written: any[] = [];
    const run = {
      async *[Symbol.asyncIterator]() {
        yield { type: 'subagent_start', toolCallId: 'helper', agentType: 'poteto-agent', task: 'work' };
        yield { type: 'subagent_end', toolCallId: 'helper', result: 'ok', isError: false, durationMs: 10 };
      },
    };
    const before = Date.now();
    await executeCardRun({
      run: run as any,
      dir,
      card: { identifier: 'JUL-440', title: 'Heartbeat from a stage copy' },
      startedAt: 1000,
      go: { by: 'test' },
      worktreePath: null,
      settings: { timeLimitMs: 60_000 },
      initialRecord: {
        card: 'JUL-440', title: 'Heartbeat from a stage copy', startedAt: 1000, endedAt: null,
        status: 'running', playbook: '', go: { by: 'test' }, worktree: null, failure: null,
        threadId: null, tokens: 0, lastActivityAt: 1000, heartbeatAt: 1000, helpers: [], sessions: [],
      } as any,
      writeRecordFn: async (_dir, record) => { written.push({ ...record }); },
    });
    assert.ok(written.length > 0, 'the stage wrote a record');
    for (const record of written) {
      assert.ok(record.heartbeatAt >= before, 'a written heartbeat is the moment of the write, not the stage copy');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runCardPipeline distinguishes a failed GitHub PR lookup from Build opening no PR', async () => {
  const result = await runCardPipeline({
    card: { identifier: 'JUL-434', title: 'Lookup error test' },
    buildModel: 'm/build',
    babysitModel: 'm/babysit',
    shippingModel: 'm/shipping',
    verifierModel: 'm/verifier',
    pullRequestForBuild: async () => {
      throw new Error('GitHub pull request lookup failed: HTTP 401: Bad credentials');
    },
    pullRequestStateOf: async () => ({ merged: false, headSha: null, verdict: null }),
    runStage: async () => ({ status: 'finished', reply: 'Opened PR.', startedAt: 1, endedAt: 2, failure: null }),
  });
  assert.equal(result.status, 'stopped');
  assert.equal(result.failure?.check, 'Look up Build pull request on GitHub');
  assert.equal(result.failure?.detail?.includes('HTTP 401: Bad credentials'), true);
  assert.notEqual(result.failure?.check, 'Build finished without opening a pull request');
  assert.equal(result.sessions[0]?.outcome, 'lookup-failed');
});

test('runCardPipeline records testedHead from GitHub pull request state', async () => {
  const sha = 'b'.repeat(40);
  const result = await runCardPipeline({
    card: { identifier: 'JUL-434', title: 'Tested head test' },
    buildModel: 'm/build',
    babysitModel: 'm/babysit',
    shippingModel: 'm/shipping',
    verifierModel: 'm/verifier',
    pullRequestForBuild: async () => 'https://github.com/toddwyder/card-machine/pull/88',
    pullRequestStateOf: async () => ({ merged: true, headSha: sha, verdict: 'success' }),
    runStage: async () => ({ status: 'finished', reply: 'Done.', startedAt: 1, endedAt: 2, failure: null }),
  });
  assert.equal(result.status, 'finished');
  assert.equal(result.prUrl, 'https://github.com/toddwyder/card-machine/pull/88');
  assert.equal(result.testedHead, sha);
  assert.equal(result.sessions.at(-1)?.headSha, sha);
});

type RoomStub = { ok: boolean; problems: string[]; freeBytes: number; thresholdGb: number; availableMemoryMb: number; minMemoryMb: number; reclaimedMb: number };
const roomFor = (ok: boolean, problems: string[] = []): RoomStub => ({ ok, problems, freeBytes: 0, thresholdGb: 10, availableMemoryMb: 4096, minMemoryMb: 1024, reclaimedMb: 0 });

test('a run with no room on the server stops on that failure, before any checkout is made', async () => {
  const asked: { ignoreCards: string[] }[] = [];
  const room = await makeRoom('JUL-440', async options => {
    asked.push(options);
    return roomFor(false, [
      'Disk: 97% used, 0.4 GB available on / (threshold: 10 GB, target 20 GB).',
      'Memory: 300 MB available (threshold: 1024 MB).',
    ]);
  });

  assert.deepEqual(asked, [{ ignoreCards: ['JUL-440'] }], 'the run leaves its own card out of the cards in the way, because it is not a leftover');
  assert.deepEqual(room, {
    ok: false,
    failure: {
      check: 'Room on the server to run a card',
      detail: 'Disk: 97% used, 0.4 GB available on / (threshold: 10 GB, target 20 GB). Memory: 300 MB available (threshold: 1024 MB).',
    },
  });
});

test('a run with room on the server carries on to its work', async () => {
  assert.deepEqual(await makeRoom('JUL-440', async () => roomFor(true)), { ok: true });
});

// A stand-in for the disk-check child: it answers the way a process answers, one event at a time,
// so the test can prove the room check asked another process rather than calling the sweep itself.
function fakeChild({ code = 0, stdout = '', stderr = '', error }: { code?: number | null; stdout?: string; stderr?: string; error?: Error }) {
  const stream = () => Object.assign(new EventEmitter(), { setEncoding: () => {} });
  const child = Object.assign(new EventEmitter(), { stdout: stream(), stderr: stream() });
  queueMicrotask(() => {
    if (error) {
      child.emit('error', error);
      return;
    }
    if (stdout) child.stdout.emit('data', stdout);
    if (stderr) child.stderr.emit('data', stderr);
    child.emit('close', code);
  });
  return child;
}

test('the room check runs as its own process, leaving the run beating while the sweep works', async () => {
  const spawned: { command: string; args: string[] }[] = [];
  const spawnChild = ((command: string, args: string[]) => {
    spawned.push({ command, args });
    return fakeChild({ stdout: JSON.stringify(roomFor(true)) });
  }) as unknown as SpawnChild;

  assert.deepEqual(await makeRoom('JUL-440', undefined, spawnChild), { ok: true });
  assert.equal(spawned.length, 1, 'the sweep ran in a child, not inside the run');
  const [call] = spawned;
  assert.ok(call, 'the child was started');
  assert.equal(call.command, process.execPath);
  assert.equal(call.args[0].endsWith(join('scripts', 'disk-check.ts')), true, 'the child is the disk check');
  assert.deepEqual(call.args.slice(1), ['--room', '--ignore-card', 'JUL-440'], 'the child sweeps for room and leaves this run out');
});

test('a room check that freed space still reads its answer, printed after what it deleted', async () => {
  // The 3 Dec 2026 run's answer came after two reclaims, each of which echoes its deletion-log line.
  const echoed = [
    '{"at":"2026-12-03T07:31:40.531Z","path":"Docker build cache","sizeMb":0,"lastChanged":null,"owner":"Docker"}',
    '{"at":"2026-12-03T07:31:40.590Z","path":"Docker dangling images","sizeMb":0,"lastChanged":null,"owner":"Docker"}',
  ].join('\n');
  const spawnChild = (() => fakeChild({ stdout: `${echoed}\n${JSON.stringify(roomFor(true))}\n` })) as unknown as SpawnChild;

  assert.deepEqual(await makeRoom('JUL-440', undefined, spawnChild), { ok: true });
});

test('a room check whose child dies reports the cause the child printed', async () => {
  const spawnChild = (() =>
    fakeChild({ code: 1, stderr: 'Error: ssh: connect to host ovh port 22: Connection timed out\n    at connect (net.js:1:1)' })) as unknown as SpawnChild;

  const room = await makeRoom('JUL-440', undefined, spawnChild);

  assert.equal(room.ok, false);
  assert.equal(room.failure.check, 'Room on the server to run a card');
  const detail = room.failure.detail ?? '';
  assert.ok(detail.includes('exited 1'), detail);
  assert.ok(detail.includes('connect to host ovh port 22: Connection timed out'), "the failure carries the child's own error");
});
