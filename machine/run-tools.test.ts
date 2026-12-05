import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MCPClient } from '@mastra/mcp';
import {
  ToolLedger,
  createRunTools,
  geminiRetryDelayMs,
  startRunToolsServer,
  unixSocketFetch,
  type RunToolsConfig,
} from './run-tools.ts';
import {
  backgroundToolEntries,
  ensureAuditSchedule,
  measureProgress,
  needsOpeningPrompt,
  openRootThread,
  proxyTools,
  readRootHostConfig,
  rootGoalScore,
  rootThreadId,
  withForwardedId,
} from './root-host.ts';

function says(part: string) {
  return (error: unknown) => error instanceof Error && error.message.includes(part);
}

function tempRun(): { root: string; config: RunToolsConfig; pstack: string } {
  const root = mkdtempSync(join(tmpdir(), 'run-tools-'));
  const pstack = join(root, 'pstack-models.md');
  writeFileSync(pstack, 'judgment and prose: deepseek/deepseek-v4.1-flash\n', { mode: 0o600 });
  return {
    root,
    pstack,
    config: {
      runId: 'run-test',
      rootAgentId: 'card-run-test-root',
      runDirectory: root,
      clonePath: join(root, 'clone'),
      dependenciesPath: join(root, 'deps'),
      settingsDirectory: join(root, 'agents'),
      models: {
        root: 'deepseek/deepseek-v4.1-flash',
        owner: 'claude-sonnet-5-5',
        verifier: 'claude-sonnet-5-5',
      },
      pstackFile: pstack,
      repos: ['card-machine'],
      socketPath: join(root, 'run-tools.sock'),
      hostCommand: ['node', 'machine/agent-host.ts'],
    },
  };
}

function fakes() {
  const started: { role: string; unit: string }[] = [];
  const stopped: string[] = [];
  return {
    started,
    stopped,
    deps: {
      startUnit: ((call: { role: string; unit: string }) => {
        started.push({ role: call.role, unit: call.unit });
        return { started: true };
      }) as never,
      stopUnit: ((unit: string) => {
        stopped.push(unit);
      }) as never,
      probeUnit: ((input: { unit: string }) => ({
        unit: input.unit,
        active: true,
        stateDbMtimeMs: 1,
        decisionsMtimeMs: 2,
        headSha: 'a'.repeat(40),
      })) as never,
    },
  };
}

test('the same forwarded call id twice starts exactly one owner', async () => {
  const { config } = tempRun();
  const { started, deps } = fakes();
  const tools = createRunTools(config, deps);
  const first = await tools.definitions.find(t => t.name === 'spawn_owner')!.run({
    toolCallId: 'call-1',
    brief: 'Do the one-line card.',
  });
  const second = await tools.definitions.find(t => t.name === 'spawn_owner')!.run({
    toolCallId: 'call-1',
    brief: 'Do the one-line card.',
  });
  assert.equal(started.length, 1);
  assert.deepEqual(second, first);
  assert.deepEqual(first, { unit: 'card-run-test-owner-1', role: 'owner', lane: null, started: true });
  assert.equal(readFileSync(join(config.runDirectory, 'units.jsonl'), 'utf8').trim().split('\n').length, 1);
});

test('a restarted run-tools reads its ledger and does not start a second owner', async () => {
  const { config } = tempRun();
  const firstFakes = fakes();
  const first = createRunTools(config, firstFakes.deps);
  await first.definitions.find(t => t.name === 'spawn_owner')!.run({ toolCallId: 'call-9', brief: 'Card.' });

  const secondFakes = fakes();
  const second = createRunTools(config, secondFakes.deps);
  const replay = await second.definitions.find(t => t.name === 'spawn_owner')!.run({ toolCallId: 'call-9', brief: 'Card.' });

  assert.equal(firstFakes.started.length, 1);
  assert.equal(secondFakes.started.length, 0);
  assert.equal((replay as { unit: string }).unit, 'card-run-test-owner-1');
});

test('a call a dead run-tools reserved is not started twice when the owner is already live', async () => {
  const { config } = tempRun();
  // The first process reserved the call, started the unit, then died before recording a result.
  const ledger = new ToolLedger(config.runDirectory);
  ledger.reserve(ledger.key('call-6', 'owner:card-run-test-owner-1'));

  const { started, deps } = fakes();
  const tools = createRunTools(config, deps);
  const replay = await tools.definitions.find(t => t.name === 'spawn_owner')!.run({ toolCallId: 'call-6', brief: 'Card.' });

  assert.equal(started.length, 0);
  assert.deepEqual(replay, {
    unit: 'card-run-test-owner-1',
    role: 'owner',
    lane: null,
    started: true,
    recovered: true,
  });
  // The recovered process writes the start row the dead one never got to, so the scorer sees a live
  // owner instead of reporting the run as idle.
  const rows = readFileSync(join(config.runDirectory, 'units.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as { unit: string; action: string; recovered?: boolean });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].unit, 'card-run-test-owner-1');
  assert.equal(rows[0].action, 'started');
  assert.equal(rows[0].recovered, true);
  assert.equal(measureProgress(config.runDirectory).live, true);
});

test('a recovered turn that re-issues the same start under a new id does not start a second owner', async () => {
  const { config } = tempRun();
  const { started, deps } = fakes();
  const tools = createRunTools(config, deps);
  const spawn = tools.definitions.find(t => t.name === 'spawn_owner')!;
  const first = await spawn.run({ toolCallId: 'call-10', brief: 'Card.' });
  const replay = await spawn.run({ toolCallId: 'call-11', brief: 'Card.' });

  assert.equal(started.length, 1);
  assert.deepEqual(first, { unit: 'card-run-test-owner-1', role: 'owner', lane: null, started: true });
  assert.deepEqual(replay, {
    unit: 'card-run-test-owner-1',
    role: 'owner',
    lane: null,
    started: true,
    recovered: true,
  });
});

test('an MCP client over the run-tools socket starts one owner through the proxy', async () => {
  const { config } = tempRun();
  const { started, deps } = fakes();
  const server = await startRunToolsServer(config, deps);
  const client = new MCPClient({
    servers: {
      'run-tools': { url: new URL('http://localhost/mcp'), fetch: unixSocketFetch(config.socketPath) },
    },
  });
  try {
    const toolsets = await client.listToolsets();
    const tools = proxyTools((toolsets['run-tools'] ?? {}) as never);
    // card-root reaches this socket through its group, so the listener must set the mode itself.
    assert.equal(statSync(config.socketPath).mode & 0o777, 0o660);
    const first = await tools.spawn_owner.execute!({ brief: 'Card.' }, { agent: { toolCallId: 'call-7' } } as never);
    const second = await tools.spawn_owner.execute!({ brief: 'Card.' }, { agent: { toolCallId: 'call-7' } } as never);
    assert.equal(started.length, 1);
    assert.deepEqual(second, first);
  } finally {
    await client.disconnect();
    await server.close();
  }
});

test('one forwarded id starts one verifier lane, and a second lane is a second call', async () => {
  const { config } = tempRun();
  const { started, deps } = fakes();
  const tools = createRunTools(config, deps);
  const spawnLane = tools.definitions.find(t => t.name === 'spawn_verifier_lane')!;
  await spawnLane.run({ toolCallId: 'call-2', lane: 'gates', headSha: 'b'.repeat(40), brief: 'Run gates.' });
  await spawnLane.run({ toolCallId: 'call-2', lane: 'gates', headSha: 'b'.repeat(40), brief: 'Run gates.' });
  await spawnLane.run({ toolCallId: 'call-3', lane: 'live', headSha: 'b'.repeat(40), brief: 'Run live.' });
  assert.equal(started.length, 2);
  assert.deepEqual(
    started.map(entry => entry.unit),
    ['card-run-test-verifier-gates-bbbbbbbb', 'card-run-test-verifier-live-bbbbbbbb'],
  );
});

test('stop_agent refuses a unit that is not part of this run', async () => {
  const { config } = tempRun();
  const { stopped, deps } = fakes();
  const tools = createRunTools(config, deps);
  const stop = tools.definitions.find(t => t.name === 'stop_agent')!;
  await assert.rejects(async () => stop.run({ toolCallId: 'call-4', unit: 'card-other-run-owner-1' }), says('not part of this run'));
  await stop.run({ toolCallId: 'call-5', unit: 'card-run-test-owner-1' });
  assert.deepEqual(stopped, ['card-run-test-owner-1']);
});

test('read_pstack_file reads only the configured pstack file', async () => {
  const { config, pstack } = tempRun();
  const { deps } = fakes();
  const tools = createRunTools(config, deps);
  const read = tools.definitions.find(t => t.name === 'read_pstack_file')!;
  const result = (await read.run({ toolCallId: 'call-6', path: pstack })) as { text: string };
  assert.ok(result.text.includes('judgment and prose'));
  await assert.rejects(async () => read.run({ toolCallId: 'call-7', path: '/etc/passwd' }), says('only read the pstack'));
});

test('read_run_store maps names to fixed records', async () => {
  const { config } = tempRun();
  const { deps } = fakes();
  const tools = createRunTools(config, deps);
  const read = tools.definitions.find(t => t.name === 'read_run_store')!;
  const result = (await read.run({ toolCallId: 'call-8', name: 'trail' })) as { path: string };
  assert.equal(result.path, join(config.runDirectory, 'trail.jsonl'));
  await assert.rejects(async () => read.run({ toolCallId: 'call-8', name: '../etc/passwd' }), says('not a run record'));
});

test('read_github_pr is a read and only for a managed repository', async () => {
  const { config } = tempRun();
  const requested: string[] = [];
  const fetchImpl = (async (url: string) => {
    requested.push(url);
    return new Response(JSON.stringify({ state: 'open', draft: false, head: { sha: 'c'.repeat(40) }, base: { ref: 'main' } }), {
      status: 200,
    });
  }) as unknown as typeof fetch;
  const tools = createRunTools(config, { ...fakes().deps, fetchImpl });
  const read = tools.definitions.find(t => t.name === 'read_github_pr')!;
  const result = (await read.run({ toolCallId: 'call-10', repo: 'card-machine', number: 12 })) as { headSha: string };
  assert.equal(result.headSha, 'c'.repeat(40));
  assert.deepEqual(requested, ['https://api.github.com/repos/toddwyder/card-machine/pulls/12']);
  await assert.rejects(async () => read.run({ toolCallId: 'call-11', repo: 'someone-else', number: 12 }), says('not a repository'));
});

test('the ledger key joins the forwarded id and the domain key', () => {
  const { root } = tempRun();
  const ledger = new ToolLedger(root);
  const key = ledger.key('call-1', 'owner:card-run-test-owner-1');
  assert.ok(key.startsWith('call-1'));
  assert.ok(key.includes('owner:card-run-test-owner-1'));
  assert.notEqual(key, ledger.key('call-1', 'owner:card-run-test-owner-2'));
});

test('the proxy forwards the outer tool call id and never asks the model for it', async () => {
  const seen: Record<string, unknown>[] = [];
  const tools = proxyTools({
    spawn_owner: {
      execute: (input: unknown) => {
        seen.push(input as Record<string, unknown>);
        return { started: true };
      },
    },
  });
  const schema = tools.spawn_owner.inputSchema as { shape?: Record<string, unknown> };
  assert.equal(schema.shape?.toolCallId, undefined);
  await tools.spawn_owner.execute!({ brief: 'Card.' }, { agent: { toolCallId: 'call-42' } } as never);
  assert.deepEqual(seen, [{ brief: 'Card.', toolCallId: 'call-42' }]);
  assert.deepEqual(withForwardedId({ brief: 'Card.' }, 'call-43'), { brief: 'Card.', toolCallId: 'call-43' });
});

test('the scorer says 1 only when settled, 0.5 while work is live, 0 otherwise', () => {
  assert.equal(rootGoalScore({ live: true, settled: false }), 0.5);
  assert.equal(rootGoalScore({ live: false, settled: true }), 1);
  assert.equal(rootGoalScore({ live: false, settled: false }), 0);
  assert.equal(rootGoalScore({ live: true, settled: true }), 0.5);
});

test('measureProgress reads started and stopped units plus a settled trail row', () => {
  const { root } = tempRun();
  writeFileSync(
    join(root, 'units.jsonl'),
    `${JSON.stringify({ unit: 'card-run-test-owner-1', action: 'started' })}\n`,
  );
  assert.deepEqual(measureProgress(root), { live: true, settled: false });
  writeFileSync(join(root, 'trail.jsonl'), `${JSON.stringify({ entry: { status: 'merged' } })}\n`);
  assert.deepEqual(measureProgress(root), { live: true, settled: true });
  writeFileSync(
    join(root, 'units.jsonl'),
    `${JSON.stringify({ unit: 'card-run-test-owner-1', action: 'started' })}\n${JSON.stringify({
      unit: 'card-run-test-owner-1',
      action: 'stopped',
    })}\n`,
  );
  assert.deepEqual(measureProgress(root), { live: false, settled: true });
});

test('a root host config needs every path and the model line', () => {
  const { root, pstack } = tempRun();
  const path = join(root, 'root-host-config.json');
  const good = {
    runId: 'run-test',
    agentId: 'card-run-test-root',
    model: 'deepseek/deepseek-v4.1-flash',
    runDirectory: root,
    settingsPath: join(root, 'settings.json'),
    settingsSha256: 'a'.repeat(64),
    promptPath: join(root, 'prompt.txt'),
    socketPath: join(root, 'run-tools.sock'),
    pstackFile: pstack,
    holdPath: join(root, 'hold'),
    ownerEventsPath: join(root, 'owner-events.jsonl'),
  };
  writeFileSync(path, JSON.stringify(good));
  assert.equal(readRootHostConfig(path).agentId, 'card-run-test-root');
  writeFileSync(path, JSON.stringify({ ...good, model: '' }));
  assert.throws(() => readRootHostConfig(path), says('non-empty "model"'));
});

test('Root keeps one thread id and one audit row across restarts', async () => {
  const { root } = tempRun();
  assert.equal(rootThreadId('run-test'), rootThreadId('run-test'));
  assert.equal(rootThreadId('run-test'), 'root-run-test');
  assert.notEqual(rootThreadId('run-test'), rootThreadId('run-other'));

  const rows: Array<{ id: string; cron: string }> = [];
  const calls: string[] = [];
  const schedules = {
    list: async (filter: { agentId: string; name: string }) => {
      calls.push(`list:${filter.name}`);
      if (filter.name !== 'root-hourly-audit') return [];
      return rows.map(row => ({ ...row }));
    },
    create: async (input: { cron: string }) => {
      calls.push(`create:${input.cron}`);
      const row = { id: 'agent_root-hourly-audit', cron: input.cron };
      rows.push(row);
      return row;
    },
    update: async (id: string, patch: { cron: string }) => {
      calls.push(`update:${id}:${patch.cron}`);
      const row = rows.find(candidate => candidate.id === id);
      if (row) row.cron = patch.cron;
      return row;
    },
  };
  const audit = {
    agentId: 'card-run-test-root',
    cron: '0 * * * *',
    prompt: 'Hourly audit.',
    threadId: 'root-run-test',
    resourceId: 'card-run-test-root',
  };

  const first = await ensureAuditSchedule(schedules, audit);
  const second = await ensureAuditSchedule(schedules, audit);
  const third = await ensureAuditSchedule(schedules, { ...audit, cron: '* * * * *' });

  assert.equal(first, 'agent_root-hourly-audit');
  assert.equal(second, first);
  assert.equal(third, first);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cron, '* * * * *');
  assert.deepEqual(calls, [
    'list:root-hourly-audit',
    'create:0 * * * *',
    'list:root-hourly-audit',
    'list:root-hourly-audit',
    'update:agent_root-hourly-audit:* * * * *',
  ]);
  assert.ok(root.length > 0);
});

test('Root keeps one thread and opens the prompt only when there is no turn to resume', async () => {
  const threads = new Map<string, { id: string }>();
  const messages: unknown[] = [];
  const calls: string[] = [];
  const memory = {
    async getThreadById({ threadId }: { threadId: string }) {
      calls.push(`get:${threadId}`);
      return threads.get(threadId) ?? null;
    },
    async createThread({ threadId }: { threadId: string; resourceId: string; title: string }) {
      calls.push(`create:${threadId}`);
      const thread = { id: threadId };
      threads.set(threadId, thread);
      return thread;
    },
    async recall({ threadId }: { threadId: string; perPage: number }) {
      calls.push(`recall:${threadId}`);
      return { messages };
    },
  };

  const first = await openRootThread(memory, { runId: 'run-boot', resourceId: 'card-run-boot-root' });
  assert.equal(first.created, true);
  assert.equal(first.thread.id, 'root-run-boot');
  assert.equal(first.hasMessages, false);
  assert.equal(needsOpeningPrompt({ hasMessages: first.hasMessages, recovered: 0 }), true);

  // The first boot persisted a turn, so the restart reuses the thread and opens nothing.
  messages.push({ role: 'user' });
  const restart = await openRootThread(memory, { runId: 'run-boot', resourceId: 'card-run-boot-root' });
  assert.equal(restart.created, false);
  assert.equal(restart.thread.id, 'root-run-boot');
  assert.equal(restart.hasMessages, true);
  assert.equal(needsOpeningPrompt({ hasMessages: restart.hasMessages, recovered: 0 }), false);
  assert.equal(needsOpeningPrompt({ hasMessages: true, recovered: 2 }), false);

  // The first boot created the thread and died before any turn landed; the next boot opens it.
  messages.length = 0;
  const afterCrash = await openRootThread(memory, { runId: 'run-boot', resourceId: 'card-run-boot-root' });
  assert.equal(afterCrash.created, false);
  assert.equal(needsOpeningPrompt({ hasMessages: afterCrash.hasMessages, recovered: 0 }), true);

  assert.deepEqual(threads.size, 1);
  assert.deepEqual(calls, [
    'get:root-run-boot',
    'create:root-run-boot',
    'get:root-run-boot',
    'recall:root-run-boot',
    'get:root-run-boot',
    'recall:root-run-boot',
  ]);
});

test('a unit whose process has finished is not counted as live just because its row says started', () => {
  const { root } = tempRun();
  const units = join(root, 'units.jsonl');
  writeFileSync(units, `${JSON.stringify({ at: '2026-01-01T00:00:00.000Z', unit: 'card-run-test-owner-1', role: 'owner', lane: null, action: 'started' })}\n`);
  assert.equal(measureProgress(root).live, true);
  // A finished owner writes no terminal row, so the host asks the real unit state instead.
  assert.equal(measureProgress(root, () => false).live, false);
  assert.equal(measureProgress(root, () => false).settled, false);
});

test('only tools that opt into background execution get a static executor', () => {
  const proxy = { background: undefined, id: 'proxy' };
  const schedule = { background: { enabled: true }, id: 'schedule' };
  const foreground = { background: { enabled: false }, id: 'foreground' };
  assert.deepEqual(
    backgroundToolEntries({ proxy, schedule, foreground }).map(([name]) => name),
    ['schedule'],
  );
});

function geminiRun(): { root: string; config: RunToolsConfig; pstack: string } {
  const { root, config, pstack } = tempRun();
  writeFileSync(
    pstack,
    [
      'judgment and prose: deepseek/deepseek-v4.1-flash',
      'feature: deepseek/deepseek-v4.1-flash',
      'review panels: gemini-4-neon-xhigh',
      'arena cross-judge pool: commandcode/deepseek/deepseek-v4.1-flash',
      '',
    ].join('\n'),
  );
  return { root, pstack, config: { ...config, geminiRunnerUrl: 'http://100.99.124.34:4580/' } };
}

function answeringFetch(answers: { status: number; body: Record<string, unknown> }[]) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
    // The card's Linear comment is a second, separate request the seat makes on a failure.
    if (url.includes('api.linear.app')) {
      return new Response(JSON.stringify({ data: { commentCreate: { success: true } } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const next = answers.length > 1 ? answers.shift()! : answers[0];
    return new Response(JSON.stringify(next.body), {
      status: next.status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  return { calls, impl };
}

test('a seat that cannot be reached waits, and the wait grows without ever naming another model', async () => {
  const { root, config } = geminiRun();
  const token = join(root, 'linear-token');
  writeFileSync(token, 'lin-token\n', { mode: 0o600 });
  let clock = new Date('2026-12-05T10:00:00.000Z');
  const { calls, impl } = answeringFetch([{ status: 503, body: { status: 'error', error: 'bertha is asleep' } }]);
  const tools = createRunTools(
    { ...config, linearTokenPath: token },
    { ...fakes().deps, fetchImpl: impl, now: () => clock },
  );
  const ask = tools.definitions.find(t => t.name === 'ask_gemini_seat')!;

  const first = (await ask.run({
    toolCallId: 'call-1',
    seat: 'review panels',
    bundle: 'Judge this patch.',
    issueId: 'issue-1',
  })) as {
    status: string;
    seat: string;
    nextRetryMs: number;
    reason: string;
  };
  assert.equal(first.status, 'waiting');
  assert.equal(first.seat, 'review panels');
  assert.equal(first.reason, 'bertha is asleep');
  assert.equal(first.nextRetryMs, 60_000);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body, { seat: 'review-panels', model: 'gemini-4-neon-xhigh', bundle: 'Judge this patch.' });
  assert.equal(calls[0].url, 'http://100.99.124.34:4580/ask');
  assert.equal(calls[1].url, 'https://api.linear.app/graphql');
  assert.ok(JSON.stringify(calls[1].body.variables).includes('review panels seat is waiting for bertha'));

  // Root's signals read the owner events file, so the wait reaches Root with no timer at all.
  const events = readFileSync(join(root, 'owner-events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.length, 1, readFileSync(join(root, 'owner-events.jsonl'), 'utf8'));
  assert.equal(events[0].kind, 'waiting');
  assert.equal(events[0].seat, 'review panels');

  // Root asks again straight away: the answer is the same wait, and nothing is sent anywhere.
  const second = (await ask.run({ toolCallId: 'call-2', seat: 'review panels', bundle: 'Judge this patch.' })) as {
    status: string;
    nextRetryMs: number;
  };
  assert.equal(second.status, 'waiting');
  assert.ok(second.nextRetryMs > 0 && second.nextRetryMs <= 60_000);
  assert.equal(calls.length, 2);

  // An hour later the seat is asked again. It fails again, and the card hears about it once an
  // hour, not on every attempt.
  clock = new Date('2026-12-05T11:00:01.000Z');
  const third = (await ask.run({ toolCallId: 'call-9', seat: 'review panels', bundle: 'Judge this patch.', issueId: 'issue-1' })) as {
    nextRetryMs: number;
  };
  assert.equal(third.nextRetryMs, 120_000);
  assert.equal(calls.length, 4);
  const noticed = readFileSync(join(root, 'owner-events.jsonl'), 'utf8').trim().split('\n');
  assert.equal(noticed.length, 2);

  const state = JSON.parse(readFileSync(join(root, 'agents', 'gemini', 'review-panels.json'), 'utf8')) as {
    attempts: number;
    model: string;
  };
  assert.equal(state.attempts, 2);
  assert.equal(state.model, 'gemini-4-neon-xhigh');
});

test('the wait doubles to fifteen minutes and stops there', async () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 20].map(geminiRetryDelayMs),
    [60_000, 120_000, 240_000, 480_000, 900_000, 900_000, 900_000],
  );
});

test('a seat answer is kept, and an answer from another model is refused', async () => {
  const { root, config } = geminiRun();
  const { calls, impl } = answeringFetch([
    {
      status: 200,
      body: { status: 'answered', model: 'gemini-4-neon-xhigh', reply: 'pong', exitStatus: 0, toolCount: 59, settingsDenyAll: true },
    },
    { status: 200, body: { status: 'answered', model: 'gemini-4-hydrogen', reply: 'pong', exitStatus: 0, settingsDenyAll: true } },
  ]);
  const tools = createRunTools(config, { ...fakes().deps, fetchImpl: impl });
  const ask = tools.definitions.find(t => t.name === 'ask_gemini_seat')!;

  const answered = (await ask.run({ toolCallId: 'call-3', seat: 'review panels', bundle: 'Say pong.' })) as {
    status: string;
    reply: string;
    model: string;
  };
  assert.equal(answered.status, 'answered');
  assert.equal(answered.reply, 'pong');
  assert.equal(answered.model, 'gemini-4-neon-xhigh');

  // The same question under a new call id costs nothing and returns the first answer.
  const again = await ask.run({ toolCallId: 'call-4', seat: 'review panels', bundle: 'Say pong.' });
  assert.deepEqual(again, answered);
  assert.equal(calls.length, 1);

  // A turn whose reported model is not the seat's line is not an answer to this seat.
  const refused = (await ask.run({ toolCallId: 'call-5', seat: 'review panels', bundle: 'Say pong twice.' })) as {
    status: string;
    reason: string;
  };
  assert.equal(refused.status, 'waiting');
  assert.ok(refused.reason.includes('gemini-4-hydrogen'));
  assert.ok(readFileSync(join(root, 'agents', 'gemini', 'review-panels.json'), 'utf8').includes('gemini-4-neon-xhigh'));
});

test('a seat that is not text-only, or whose line is not Gemini, is refused before any request', async () => {
  const { config } = geminiRun();
  const { calls, impl } = answeringFetch([{ status: 200, body: {} }]);
  const tools = createRunTools(config, { ...fakes().deps, fetchImpl: impl });
  const ask = tools.definitions.find(t => t.name === 'ask_gemini_seat')!;

  await assert.rejects(
    async () => ask.run({ toolCallId: 'call-6', seat: 'feature', bundle: 'Write the code.' }),
    says('not a text-only seat'),
  );
  await assert.rejects(
    async () => ask.run({ toolCallId: 'call-7', seat: 'arena cross-judge pool', bundle: 'Judge this patch.' }),
    says('no other model answers in its place'),
  );
  // No runner address means no seat can be asked at all; it is a misconfiguration, not a wait.
  const silent = createRunTools({ ...config, geminiRunnerUrl: undefined }, { ...fakes().deps, fetchImpl: impl });
  await assert.rejects(
    async () => silent.definitions.find(t => t.name === 'ask_gemini_seat')!.run({
      toolCallId: 'call-8',
      seat: 'review panels',
      bundle: 'Judge this patch.',
    }),
    says('no Gemini runner address'),
  );
  assert.equal(calls.length, 0);
});

test('a turn that never finished, or cannot prove every tool was denied, is not an answer', async () => {
  const { root, config } = geminiRun();
  let clock = new Date('2026-12-05T10:00:00.000Z');
  const { calls, impl } = answeringFetch([
    { status: 200, body: { status: 'answered', model: 'gemini-4-neon-xhigh', reply: '', exitStatus: 1, settingsDenyAll: true } },
    { status: 200, body: { status: 'answered', model: 'gemini-4-neon-xhigh', reply: 'C:\\Users\\todd', exitStatus: 0, settingsDenyAll: false } },
    {
      status: 200,
      body: { status: 'answered', model: 'gemini-4-neon-xhigh', reply: 'pong', exitStatus: 0, toolCount: 59, settingsDenyAll: true, jobFolderRemoved: false },
    },
  ]);
  const tools = createRunTools(config, { ...fakes().deps, fetchImpl: impl, now: () => clock });
  const ask = tools.definitions.find(t => t.name === 'ask_gemini_seat')!;

  const killed = (await ask.run({ toolCallId: 'call-a', seat: 'review panels', bundle: 'Say pong.' })) as {
    status: string;
    reason: string;
  };
  assert.equal(killed.status, 'waiting');
  assert.ok(killed.reason.includes('did not finish'), killed.reason);

  // The killed turn is not remembered as an answer, so the same bundle is asked again later.
  clock = new Date('2026-12-05T12:00:00.000Z');
  const unproven = (await ask.run({ toolCallId: 'call-b', seat: 'review panels', bundle: 'Say pong.' })) as {
    status: string;
    reason: string;
  };
  assert.equal(unproven.status, 'waiting');
  assert.ok(unproven.reason.includes('every tool denied'), unproven.reason);

  clock = new Date('2026-12-05T13:00:00.000Z');
  const answered = (await ask.run({ toolCallId: 'call-c', seat: 'review panels', bundle: 'Say pong.' })) as {
    status: string;
    reply: string;
    jobFolderRemoved: boolean;
  };
  assert.equal(answered.status, 'answered');
  assert.equal(answered.reply, 'pong');
  // A kept job folder is a route fact Root can see; only the check judges it.
  assert.equal(answered.jobFolderRemoved, false);
  assert.equal(calls.length, 3);

  const state = JSON.parse(readFileSync(join(root, 'agents', 'gemini', 'review-panels.json'), 'utf8')) as {
    answers: Record<string, { reply: string }>;
  };
  assert.deepEqual(Object.values(state.answers).map(answer => answer.reply), ['pong']);
});

test('the answers belong to the line they were given to', async () => {
  const { root, config, pstack } = geminiRun();
  const { calls, impl } = answeringFetch([
    {
      status: 200,
      body: { status: 'answered', model: 'gemini-4-neon-xhigh', reply: 'from neon', exitStatus: 0, settingsDenyAll: true },
    },
    {
      status: 200,
      body: { status: 'answered', model: 'gemini-4-hydrogen', reply: 'from hydrogen', exitStatus: 0, settingsDenyAll: true },
    },
  ]);
  const tools = createRunTools(config, { ...fakes().deps, fetchImpl: impl });
  const ask = tools.definitions.find(t => t.name === 'ask_gemini_seat')!;

  const first = (await ask.run({ toolCallId: 'call-d', seat: 'review panels', bundle: 'Say pong.' })) as {
    reply: string;
  };
  assert.equal(first.reply, 'from neon');

  // Todd changes the seat's line. The old answer was given to the old line, so it is not handed out.
  writeFileSync(
    pstack,
    [
      'judgment and prose: deepseek/deepseek-v4.1-flash',
      'review panels: gemini-4-hydrogen',
      'arena cross-judge pool: commandcode/deepseek/deepseek-v4.1-flash',
      '',
    ].join('\n'),
  );
  const second = (await ask.run({ toolCallId: 'call-e', seat: 'review panels', bundle: 'Say pong.' })) as {
    model: string;
    reply: string;
  };
  assert.equal(second.model, 'gemini-4-hydrogen');
  assert.equal(second.reply, 'from hydrogen');
  assert.equal(calls.length, 2);

  const state = JSON.parse(readFileSync(join(root, 'agents', 'gemini', 'review-panels.json'), 'utf8')) as {
    model: string;
    answers: Record<string, { reply: string }>;
  };
  assert.equal(state.model, 'gemini-4-hydrogen');
  assert.deepEqual(Object.values(state.answers).map(answer => answer.reply), ['from hydrogen']);
});

test('a card comment that fails to post still leaves the wait standing', async () => {
  const { root, config } = geminiRun();
  const token = join(root, 'linear-token');
  writeFileSync(token, 'lin-token\n', { mode: 0o600 });
  const calls: string[] = [];
  // The runner is asleep and the card's comment endpoint is broken: the seat must still say waiting.
  const impl = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    if (url.includes('api.linear.app')) {
      return new Response('no', { status: 500 });
    }
    return new Response(JSON.stringify({ error: 'bertha is asleep' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  const tools = createRunTools(
    { ...config, linearTokenPath: token },
    { ...fakes().deps, fetchImpl: impl },
  );
  const ask = tools.definitions.find(t => t.name === 'ask_gemini_seat')!;
  const answer = (await ask.run({
    toolCallId: 'call-f',
    seat: 'review panels',
    bundle: 'Say pong.',
    issueId: 'issue-1',
  })) as { status: string; nextRetryMs: number };

  assert.equal(answer.status, 'waiting');
  assert.equal(answer.nextRetryMs, 60_000);
  assert.equal(calls.length, 2);
  const events = readFileSync(join(root, 'owner-events.jsonl'), 'utf8').trim().split('\n');
  assert.equal(events.length, 1);
  assert.equal((JSON.parse(events[0]) as { kind: string }).kind, 'waiting');
});
