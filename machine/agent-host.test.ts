import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HostSignals,
  SHARED_READ_ONLY_PATHS,
  appendTrail,
  applyHold,
  assertSettingsUnchanged,
  fileHash,
  mcpServersInsideSandbox,
  modesFor,
  pinnedHelperIds,
  pinnedSubagentInputSchema,
  readHostConfig,
  runHost,
  sandboxPolicy,
  subagentOverrideError,
  writeLaneResult,
  type HostConfig,
} from './agent-host.ts';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'card-host-'));
}

function configFor(root: string, overrides: Partial<HostConfig> = {}): HostConfig {
  return {
    runId: 'run-1',
    agentId: 'card-run-1-owner-1',
    role: 'owner',
    model: 'deepseek/deepseek-v4.1-flash',
    clonePath: join(root, 'clone'),
    runDirectory: join(root, 'run'),
    hostCwd: join(root, 'host-cwd'),
    sandboxHome: join(root, 'home'),
    settingsPath: join(root, 'settings.json'),
    settingsSha256: 'a'.repeat(64),
    dependenciesPath: join(root, 'node_modules'),
    promptPath: join(root, 'prompt.md'),
    transcriptPath: join(root, 'transcript.json'),
    resultPath: join(root, 'result.json'),
    holdPath: join(root, 'hold'),
    ownerEventsPath: join(root, 'owner-events.jsonl'),
    ...overrides,
  };
}

test('the host config must name every path, and the role must be owner or verifier', (t) => {
  const root = tempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'host.json');
  writeFileSync(path, JSON.stringify(configFor(root)));
  assert.equal(readHostConfig(path).role, 'owner');

  writeFileSync(path, JSON.stringify({ ...configFor(root), model: '' }));
  assert.throws(() => readHostConfig(path), (error: Error) => error.message.includes('has no model'));

  writeFileSync(path, JSON.stringify({ ...configFor(root), role: 'janitor' }));
  assert.throws(() => readHostConfig(path), (error: Error) => error.message.includes('owner or a verifier lane'));
});

test('each role gets fixed helpers: no free-forks', () => {
  assert.deepEqual(pinnedHelperIds('verifier'), ['explore', 'plan']);
  assert.deepEqual(pinnedHelperIds('owner'), ['poteto-agent', 'explore', 'plan', 'execute']);
});

test('the subagent input sees forked and modelId only to refuse them', () => {
  const schema = pinnedSubagentInputSchema(['explore']);
  assert.equal(subagentOverrideError(schema.parse({ agentType: 'explore', task: 'look' })), null);
  assert.equal(subagentOverrideError(schema.parse({ agentType: 'explore', task: 'look', run_in_background: true })), null);
  assert.deepEqual(subagentOverrideError({ forked: true }), {
    error: 'REJECTED: forked and modelId overrides forbidden',
  });
  assert.deepEqual(subagentOverrideError({ modelId: 'openai/gpt-6.1-sol' }), {
    error: 'REJECTED: forked and modelId overrides forbidden',
  });
});

test('launch refuses a settings file that changed after the run wrote it', (t) => {
  const root = tempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'settings.json');
  writeFileSync(path, '{"customProviders":[]}\n');
  const digest = fileHash(path);
  assert.equal(digest.length, 64);
  assertSettingsUnchanged(path, digest);

  writeFileSync(path, '{"customProviders":[{"name":"Other"}]}\n');
  assert.throws(() => assertSettingsUnchanged(path, digest), (error: Error) =>
    error.message.includes('changed after the run wrote them'));

  rmSync(path);
  assert.throws(() => assertSettingsUnchanged(path, digest), (error: Error) =>
    error.message.includes('settings are missing'));
});

test('the sandbox sees the clone, its own scratch and shared skills, and only an owner may write gh', (t) => {
  const root = tempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const owner = configFor(root);
  const ownerPolicy = sandboxPolicy(owner);
  assert.equal(ownerPolicy.isolation, 'bwrap');
  assert.equal(ownerPolicy.nativeSandbox.allowNetwork, true);
  assert.equal(ownerPolicy.workingDirectory, owner.clonePath);
  assert.equal(ownerPolicy.env.HOME, owner.sandboxHome);
  assert.deepEqual(ownerPolicy.nativeSandbox.readWritePaths.slice(0, 2), [owner.clonePath, owner.sandboxHome]);
  assert.equal(ownerPolicy.nativeSandbox.readWritePaths.length, 3);
  for (const shared of SHARED_READ_ONLY_PATHS) {
    assert.equal(ownerPolicy.nativeSandbox.readOnlyPaths.includes(shared), true);
  }

  const verifier = configFor(root, { role: 'verifier' });
  const verifierPolicy = sandboxPolicy(verifier);
  assert.equal(verifierPolicy.nativeSandbox.readWritePaths.length, 2);
});

test('a checkout MCP server is wrapped by the same sandbox as the shell', (t) => {
  const root = tempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = configFor(root);
  const seen: string[] = [];
  const sandbox = {
    wrapCommandForIsolation(command: string) {
      seen.push(command);
      return { command: 'bwrap', args: ['--dev-bind', '/', '/', 'sh', '-c', command] };
    },
  };
  const server = mcpServersInsideSandbox(sandbox, 'npx e2e mcp --config config.mjs', sandboxPolicy(config));
  assert.deepEqual(seen, ['npx e2e mcp --config config.mjs']);
  assert.equal(server.command, 'bwrap');
  assert.equal(server.args.includes('npx e2e mcp --config config.mjs'), true);
  assert.equal(server.env.HOME, config.sandboxHome);
});

test('the trail appends one line per note, and a lane result is written where the verdict reads it', (t) => {
  const root = tempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = configFor(root);
  appendTrail(join(config.runDirectory, 'trail.jsonl'), { agent: 'a', run: 'r', role: 'owner', note: 'one' });
  appendTrail(join(config.runDirectory, 'trail.jsonl'), { agent: 'a', run: 'r', role: 'owner', note: 'two' });
  const trail = readFileSync(join(config.runDirectory, 'trail.jsonl'), 'utf8').trim().split('\n');
  assert.equal(trail.length, 2);
  assert.equal(JSON.parse(trail[1]!).note, 'two');

  writeLaneResult(config.resultPath, {
    lane: 'correctness',
    headSha: 'b'.repeat(40),
    status: 'PASS',
    artifacts: ['report.md'],
    findings: [],
    method: 'ran the suite at the head',
  });
  const written = JSON.parse(readFileSync(config.resultPath, 'utf8'));
  assert.equal(written.status, 'PASS');
  assert.equal(written.headSha, 'b'.repeat(40));
});

test('hold aborts the turn, switches to read-only, and is delivered once', async (t) => {
  const root = tempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = configFor(root);
  let holds = 0;
  const session = {
    thread: { getId: () => 'thread-1' },
    mode: { setDefault: () => {}, switch: async () => {} },
    sendMessage: async () => {},
    abort: () => {},
  };
  const signals = new HostSignals(config, async () => {
    holds += 1;
  });
  const seen: string[] = [];
  signals.connect({
    sendNotificationSignal: async (input: { summary: string }) => {
      seen.push(input.summary);
    },
  } as never);
  signals.watch({ threadId: 'thread-1', resourceId: 'card-run-1-owner-1' });

  await signals.poll([]);
  assert.equal(holds, 0);

  writeFileSync(config.holdPath, 'stop and look\n');
  await signals.poll([]);
  await signals.poll([]);
  assert.equal(holds, 1);
  assert.deepEqual(seen, ['Hold: stop and look']);

  writeFileSync(
    config.ownerEventsPath,
    `${JSON.stringify({ summary: 'head moved', payload: { sha: 'c'.repeat(40) } })}\n`,
  );
  await signals.poll([]);
  await signals.poll([]);
  assert.deepEqual(seen, ['Hold: stop and look', 'head moved']);

  let aborted = 0;
  let mode = '';
  await applyHold({
    abort: () => {
      aborted += 1;
    },
    mode: {
      switch: async (input) => {
        mode = input.modeId;
      },
    },
  });
  assert.equal(aborted, 1);
  assert.equal(mode, 'hold');
  assert.equal(existsSync(config.holdPath), true);
  void session;
});

test('the hold mode takes every tool away, so a held unit cannot write', () => {
  const modes = modesFor(configFor('/tmp/hold-modes')) as { id: string; availableTools?: string[] }[];
  const hold = modes.find((mode) => mode.id === 'hold');
  const verify = modes.find((mode) => mode.id === 'verify');
  assert.deepEqual(hold?.availableTools, []);
  assert.equal(verify?.availableTools, undefined);
});

test('runHost pins observational memory, sends the prompt, names the thread, and keeps its evidence', async (t) => {
  const root = tempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const settingsPath = join(root, 'settings.json');
  writeFileSync(settingsPath, '{"customProviders":[]}\n');
  const config = configFor(root, {
    role: 'verifier',
    settingsPath,
    settingsSha256: fileHash(settingsPath),
    promptPath: join(root, 'prompt.md'),
    transcriptPath: join(root, 'store', 'transcript.json'),
  });
  writeFileSync(config.promptPath, 'Judge the pushed head.\n');

  const calls: string[] = [];
  const session = {
    thread: { getId: () => 'thread-1' },
    mode: {
      setDefault: (input: { modeId: string }) => {
        calls.push(`mode:${input.modeId}`);
      },
      switch: async (input: { modeId: string }) => {
        calls.push(`switch:${input.modeId}`);
      },
    },
    om: {
      observer: {
        switchModel: async (input: { modelId: string }) => {
          calls.push(`observer:${input.modelId}`);
        },
      },
      reflector: {
        switchModel: async (input: { modelId: string }) => {
          calls.push(`reflector:${input.modelId}`);
        },
      },
    },
    sendMessage: async (input: { content: string }) => {
      calls.push(`send:${input.content.trim()}`);
    },
    abort: () => {
      calls.push('abort');
    },
  };
  const controller = {
    getMastra: () => ({
      addAgent: () => undefined,
      shutdown: async () => {
        calls.push('shutdown');
      },
    }),
    createSession: async () => {
      calls.push('session');
      return session;
    },
    queryThreadById: async () => ({ id: 'thread-1', title: '' }),
    generateThreadTitle: async () => {
      calls.push('title');
    },
    queryThreadMessages: async () => {
      calls.push('messages');
      return { messages: [{ role: 'assistant' }], total: 1, page: 0, perPage: 200, hasMore: false };
    },
  };
  const sandbox = {
    executeCommand: async () => ({ success: true, exitCode: 0, stdout: '', stderr: '' }),
    wrapCommandForIsolation: (command: string) => ({ command: 'bwrap', args: [command] }),
  };
  const boot = async () => {
    calls.push('boot');
    return {
      controller,
      codeAgent: { sendNotificationSignal: async () => undefined },
      observability: {
        flush: async () => {
          calls.push('flush');
        },
      },
      stopNotificationDispatch: () => {
        calls.push('stop-dispatch');
      },
      releaseThreadClaims: async () => {
        calls.push('release-claims');
      },
      threadScheduler: { stop: () => calls.push('scheduler-stop') },
      mcpManager: undefined,
    } as never;
  };

  await runHost(config, { boot: boot as never, sandbox: sandbox as never, workspace: {} as never });

  assert.equal(calls[0], 'boot');
  assert.equal(calls.includes('session'), true);
  assert.equal(calls.indexOf('session') < calls.indexOf(`observer:${config.model}`), true);
  assert.equal(calls.includes(`observer:${config.model}`), true);
  assert.equal(calls.includes(`reflector:${config.model}`), true);
  assert.equal(calls.includes('mode:verify'), true);
  assert.equal(calls.includes('send:Judge the pushed head.'), true);
  assert.equal(calls.includes('title'), true);
  assert.equal(calls.includes('messages'), true);
  assert.equal(calls.indexOf('flush') < calls.indexOf('shutdown'), true);
  assert.equal(calls.indexOf('stop-dispatch') < calls.indexOf('shutdown'), true);
  const transcript = JSON.parse(readFileSync(config.transcriptPath, 'utf8'));
  assert.equal(transcript.total, 1);
});

test('a turn that throws still writes its transcript and flushes its trace', async (t) => {
  const root = tempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const settingsPath = join(root, 'settings.json');
  writeFileSync(settingsPath, '{"customProviders":[]}\n');
  const config = configFor(root, {
    role: 'verifier',
    settingsPath,
    settingsSha256: fileHash(settingsPath),
    promptPath: join(root, 'prompt.md'),
    transcriptPath: join(root, 'store', 'transcript.json'),
  });
  writeFileSync(config.promptPath, 'Judge the pushed head.\n');

  const calls: string[] = [];
  const session = {
    thread: { getId: () => 'thread-1' },
    mode: { setDefault: () => undefined, switch: async () => undefined },
    om: {
      observer: { switchModel: async () => undefined },
      reflector: { switchModel: async () => undefined },
    },
    sendMessage: async () => {
      throw new Error('the provider dropped the turn');
    },
    abort: () => undefined,
  };
  const controller = {
    getMastra: () => ({
      addAgent: () => undefined,
      shutdown: async () => {
        calls.push('shutdown');
      },
    }),
    createSession: async () => session,
    queryThreadById: async () => ({ id: 'thread-1', title: 'a name' }),
    generateThreadTitle: async () => undefined,
    queryThreadMessages: async () => ({ messages: [{ role: 'assistant' }], total: 1 }),
  };
  const boot = async () =>
    ({
      controller,
      codeAgent: { sendNotificationSignal: async () => undefined },
      observability: {
        flush: async () => {
          calls.push('flush');
        },
      },
      stopNotificationDispatch: () => calls.push('stop-dispatch'),
      releaseThreadClaims: async () => undefined,
      threadScheduler: { stop: () => undefined },
      mcpManager: undefined,
    }) as never;

  await assert.rejects(
    runHost(config, { boot: boot as never, sandbox: {} as never, workspace: {} as never }),
    (error: Error) => error.message.includes('provider dropped the turn'),
  );
  assert.equal(calls.includes('flush'), true);
  assert.equal(calls.includes('stop-dispatch'), true);
  assert.equal(calls.includes('shutdown'), true);
  const transcript = JSON.parse(readFileSync(config.transcriptPath, 'utf8'));
  assert.equal(transcript.total, 1);
});
