import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  answerPermission,
  countsAsToolCall,
  emptyCounts,
  encodeSeatResult,
  parseSeatConfig,
  parseSeatResult,
  readSeatConfig,
  refusingClient,
  rejection,
  runSeatTurn,
} from './gemini-seat.ts';

const MODEL = 'gemini-4-neon-xhigh';

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'gemini-seat-test-'));
}

// A stand-in for `agy acp` that speaks the protocol over stdio. It says one
// thing, announces a tool call, asks permission, tries to read a file, and
// reports what came back on stderr so the test can see the refusals.
let fakeAgentCount = 0;

function fakeAgent(dir: string, options: { models?: string[]; reply?: string; touchFiles?: boolean }): string {
  const sdk = import.meta.resolve('@agentclientprotocol/sdk');
  const models = options.models ?? [MODEL];
  const reply = options.reply ?? 'the answer is 42';
  const touchFiles = options.touchFiles === true;
  const source = `#!/usr/bin/env node
import { AgentSideConnection, ndJsonStream } from ${JSON.stringify(sdk)};
import { Readable, Writable } from 'node:stream';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const models = ${JSON.stringify(models)};
const reply = ${JSON.stringify(reply)};
const touchFiles = ${touchFiles};

let conn;
const agent = {
  async initialize() {
    return { protocolVersion: 1, agentCapabilities: {} };
  },
  async newSession() {
    return {
      sessionId: 'session-1',
      models: {
        currentModelId: models[0],
        availableModels: models.map((modelId) => ({ modelId, name: modelId })),
      },
    };
  },
  async unstable_setSessionModel() {
    return {};
  },
  async prompt(params) {
    const report = {};
    if (reply !== '') {
      await conn.sessionUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
      });
    }
    await conn.sessionUpdate({
      sessionId: params.sessionId,
      update: { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'read a file', kind: 'read', status: 'pending' },
    });
    if (touchFiles) {
      try {
        const answer = await conn.requestPermission({
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'call-1', title: 'read a file', kind: 'read', status: 'pending' },
          options: [
            { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        });
        report.permission = answer.outcome;
      } catch (error) {
        report.permission = String(error && error.message ? error.message : error);
      }
      try {
        await conn.readTextFile({ sessionId: params.sessionId, path: '/etc/passwd' });
        report.file = 'read';
      } catch (error) {
        report.file = String(error && error.message ? error.message : error);
      }
      try {
        await conn.createTerminal({ sessionId: params.sessionId, command: 'whoami', args: [] });
        report.terminal = 'started';
      } catch (error) {
        report.terminal = String(error && error.message ? error.message : error);
      }
    }
    process.stderr.write(JSON.stringify(report) + '\\n');
    // What came back is also written into the folder the turn runs in, so the test can
    // prove the refusal reached this agent rather than only that the machine counted one.
    writeFileSync(join(process.cwd(), 'agent-report.json'), JSON.stringify(report) + '\\n', { mode: 0o644 });
    return { stopReason: 'end_turn' };
  },
};

conn = new AgentSideConnection(() => agent, ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
`;
  // Each stand-in gets its own name: a dir often holds more than one, and the
  // later call must not overwrite the file the earlier config points at.
  const path = join(dir, `fake-agy-${(fakeAgentCount += 1)}.mjs`);
  writeFileSync(path, source, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

function configFor(dir: string, overrides: Record<string, unknown> = {}) {
  const work = join(dir, 'work');
  mkdirSync(work, { recursive: true });
  return {
    bundle: 'Which model are you?',
    model: MODEL,
    agyPath: fakeAgent(dir, { touchFiles: true }),
    workFolder: work,
    timeoutMs: 30_000,
    ...overrides,
  };
}

test('the one permission answer both routes use counts once and never allows', () => {
  const counts = emptyCounts();
  const answer = answerPermission(counts, [
    { optionId: 'allow', kind: 'allow_once' },
    { optionId: 'deny', kind: 'reject_once' },
  ]);
  assert.deepEqual(answer, { outcome: { outcome: 'selected', optionId: 'deny' } });
  assert.equal(counts.permissionRequests, 1);
  assert.equal(counts.refusedPermissionRequests, 1);

  // An agent that offers no reject gets a cancellation, never the allow it offered.
  const second = answerPermission(counts, [{ optionId: 'allow', kind: 'allow_always' }]);
  assert.deepEqual(second, { outcome: { outcome: 'cancelled' } });
  assert.equal(counts.permissionRequests, 2);
  assert.equal(counts.refusedPermissionRequests, 2);
});

test('a permission request is answered with a reject option, never the first one', () => {
  const options = [
    { optionId: 'allow', kind: 'allow_once' },
    { optionId: 'deny', kind: 'reject_once' },
  ];
  assert.deepEqual(rejection(options), { outcome: 'selected', optionId: 'deny' });
  assert.deepEqual(rejection([{ optionId: 'allow', kind: 'allow_always' }]), { outcome: 'cancelled' });
  assert.deepEqual(rejection([]), { outcome: 'cancelled' });
});

test('the seat refuses every file and terminal request the agent makes', async () => {
  const counts = emptyCounts();
  const forwarded: string[] = [];
  const defaultClient = {
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' as const } }),
    sessionUpdate: async (notification: { update: { sessionUpdate: string } }) => {
      forwarded.push(notification.update.sessionUpdate);
    },
  };
  const client = refusingClient(counts)(defaultClient as never);

  const answer = await client.requestPermission({
    sessionId: 's',
    toolCall: { toolCallId: 'c', title: 'run', kind: 'run', status: 'pending' },
    options: [{ optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
  } as never);
  assert.deepEqual(answer, { outcome: { outcome: 'selected', optionId: 'deny' } });
  assert.equal(counts.permissionRequests, 1);
  assert.equal(counts.refusedPermissionRequests, 1);

  for (const name of ['readTextFile', 'writeTextFile', 'createTerminal', 'terminalOutput', 'killTerminal', 'releaseTerminal'] as const) {
    await assert.rejects(
      async () => {
        const method = client[name] as (args: unknown) => Promise<unknown>;
        await method({ sessionId: 's' });
      },
      (error: Error) => error.message.includes('may not'),
    );
  }
  assert.equal(counts.refusedCalls.length, 6);

  await client.sessionUpdate({
    sessionId: 's',
    update: { sessionUpdate: 'tool_call', toolCallId: 'c', title: 'read', kind: 'read', status: 'pending' },
  } as never);
  assert.equal(counts.toolCalls, 1);
  assert.deepEqual(forwarded, ['tool_call']);
  assert.equal(countsAsToolCall({ sessionUpdate: 'agent_message_chunk' }), false);
});

test('a seat config that names no bundle or model is refused', () => {
  const dir = scratch();
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify({ model: MODEL, agyPath: '/bin/agy' }));
  assert.throws(
    () => readSeatConfig(path),
    (error: Error) => error.message.includes('names no bundle'),
  );
  writeFileSync(path, JSON.stringify({ bundle: 'x', agyPath: '/bin/agy' }));
  assert.throws(
    () => readSeatConfig(path),
    (error: Error) => error.message.includes('names no model'),
  );
  writeFileSync(
    path,
    JSON.stringify({ bundle: 'x', model: MODEL, agyPath: '/bin/agy', proxyUrl: 'http://100.99.124.34:4580' }),
  );
  const config = readSeatConfig(path);
  assert.equal(config.model, MODEL);
  assert.equal(config.proxyUrl, 'http://100.99.124.34:4580');
  assert.equal(config.timeoutMs, undefined);
});

test('one question to a stand-in agent: the reply, its model, and every request refused', async () => {
  const dir = scratch();
  const result = await runSeatTurn(configFor(dir));

  assert.equal(result.failed, false, result.error);
  assert.equal(result.reply, 'the answer is 42');
  assert.equal(result.model, MODEL);
  assert.equal(result.modelListed, true);
  assert.deepEqual(result.availableModels, [MODEL]);
  assert.equal(result.permissionRequests, 1);
  assert.equal(result.refusedPermissionRequests, 1);
  assert.equal(result.toolCalls, 1);
  assert.ok(result.refusedCalls.some((call) => call === 'read a file'));
  assert.ok(result.refusedCalls.some((call) => call === 'start a terminal'));
  assert.equal(result.workFolder, join(dir, 'work'));
  assert.ok(result.tookMs >= 0);

  // The counter says the machine refused. This says the refusal arrived: the stand-in wrote what
  // came back from `requestPermission` into the folder the turn ran in.
  const reported = JSON.parse(readFileSync(join(dir, 'work', 'agent-report.json'), 'utf8')) as {
    permission?: unknown;
  };
  assert.deepEqual(reported.permission, { outcome: 'selected', optionId: 'deny' });
});

test('a model the agent does not offer is a failed turn, never a substitute', async () => {
  const dir = scratch();
  const result = await runSeatTurn(configFor(dir, { model: 'gemini-elsewhere', agyPath: fakeAgent(dir, {}) }));
  assert.equal(result.failed, true);
  assert.equal(result.modelListed, false);
  const message = result.error ?? '';
  assert.ok(message.includes('listed no model called gemini-elsewhere'), message);
  assert.ok(message.includes(MODEL), message);
  assert.equal(result.workFolder, join(dir, 'work'));
});

test('an agent that cannot start is a failed turn with its reason', async () => {
  const dir = scratch();
  const result = await runSeatTurn(configFor(dir, { agyPath: join(dir, 'no-such-agy') }));
  assert.equal(result.failed, true);
  assert.ok((result.error ?? '').length > 0);
  assert.equal(result.workFolder, join(dir, 'work'));
});

test('a turn that says nothing is a failed turn, not an empty answer', async () => {
  const dir = scratch();
  const result = await runSeatTurn(configFor(dir, { agyPath: fakeAgent(dir, { reply: '' }) }));
  assert.equal(result.failed, true);
  assert.equal(result.reply, '');
  const message = result.error ?? '';
  assert.ok(message.includes('without a reply'), message);
});

test('the seat result goes out in the one line the run tools read', async () => {
  const dir = scratch();
  const config = configFor(dir);
  const result = await runSeatTurn(config);
  const stdout = `${encodeSeatResult(result)}`;
  const read = parseSeatResult(stdout);
  assert.ok(read);
  assert.equal(read?.reply, 'the answer is 42');
  assert.equal(read?.failed, false);
  assert.equal(read?.model, MODEL);
  assert.equal(read?.modelListed, true);
  assert.equal(read?.workFolder, join(dir, 'work'));
});

test('a bundle and a model are the whole config, and a missing one is refused', () => {
  const config = parseSeatConfig(JSON.stringify({ bundle: 'read this', model: MODEL, agyPath: '/usr/local/bin/agy' }));
  assert.equal(config.bundle, 'read this');
  assert.equal(config.model, MODEL);
  assert.equal(config.workFolder, undefined);
  assert.throws(
    () => parseSeatConfig(JSON.stringify({ bundle: 'read this', agyPath: '/usr/local/bin/agy' })),
    (error: Error) => error.message.includes('names no model'),
  );
  assert.throws(
    () => parseSeatConfig('not json'),
    (error: Error) => error.message.includes('not JSON'),
  );
});
