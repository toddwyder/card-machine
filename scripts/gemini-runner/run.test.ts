import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  addressWithoutPort,
  agyArguments,
  bundleLine,
  callerAllowed,
  callerFromWhois,
  createRunner,
  denyEveryToolSettings,
  parseAgyStream,
  readAskBody,
  readRunnerConfig,
  runAgyJob,
  startGeminiRunner,
  MAX_BODY_CHARS,
  type AgyJobResult,
  type RunnerConfig,
  type RunnerDeps,
} from './run.ts';

function refuses(block: () => unknown, text: string): void {
  try {
    block();
  } catch (error) {
    assert.ok(String((error as Error).message).includes(text), String((error as Error).message));
    return;
  }
  assert.fail(`expected a refusal mentioning ${text}`);
}

function config(overrides: Partial<RunnerConfig> = {}): RunnerConfig {
  return {
    listenHost: '100.99.124.34',
    port: 4580,
    agyPath: 'C:/agy/agy.exe',
    jobRoot: 'C:/Temp/card-gemini',
    allowedLogins: ['toddwyder@gmail.com'],
    allowedNodes: ['ovh', 'ovh.tail91f394.ts.net'],
    timeoutMs: 600_000,
    ...overrides,
  };
}

function deps(overrides: Partial<RunnerDeps> = {}): RunnerDeps {
  return {
    whois: async () => ({ login: 'toddwyder@gmail.com', node: 'ovh' }),
    runJob: async () => ({
      reply: 'pong',
      reportedModel: 'gemini-4-neon-xhigh',
      toolCount: 59,
      exitStatus: 0,
      failed: false,
      error: '',
      settingsDenyAll: true,
      jobFolderRemoved: true,
    }),
    now: () => new Date('2026-12-05T10:00:00.000Z'),
    ...overrides,
  };
}

test('a runner config needs the laptop address, the agy path, a job root and a caller allow-list', () => {
  const root = mkdtempSync(join(tmpdir(), 'gemini-runner-'));
  const path = join(root, 'config.json');
  writeFileSync(path, JSON.stringify({ ...config(), allowedNodes: [] }));
  refuses(() => readRunnerConfig(path), 'allowedNodes');
  writeFileSync(path, JSON.stringify({ ...config(), listenHost: '' }));
  refuses(() => readRunnerConfig(path), 'listenHost');
  writeFileSync(path, JSON.stringify({ ...config(), timeoutMs: 0 }));
  const loaded = readRunnerConfig(path);
  assert.equal(loaded.port, 4580);
  assert.equal(loaded.timeoutMs, 600_000);
});

test('the job denies every tool and feeds the bundle as one user message', () => {
  assert.deepEqual(denyEveryToolSettings(), { permissions: { allow: [], deny: ['*', '*(*)'] } });
  assert.deepEqual(JSON.parse(bundleLine('Say pong.')), {
    event: 'user',
    message: { role: 'user', content: [{ type: 'text', text: 'Say pong.' }] },
  });
  const argv = agyArguments('gemini-4-neon-xhigh', '/tmp/job/settings.json');
  assert.deepEqual(argv.slice(0, 2), ['--model', 'gemini-4-neon-xhigh']);
  assert.ok(argv.includes('stream-json'));
  assert.ok(argv.includes('/tmp/job/settings.json'));
  // `--print=` carries its own value: a bare `--print` would swallow the next flag as a prompt.
  assert.equal(argv.at(-1), '--print=');
});

test('agy’s stream reports the model it actually used, its tool list and its reply', () => {
  const stream = [
    JSON.stringify({ event: 'init', init: { model: 'gemini-4-neon-xhigh', cwd: '/tmp', tools: ['run_command', 'write_to_file'] } }),
    JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'pong' } }),
    '',
  ].join('\n');
  assert.deepEqual(parseAgyStream(stream), {
    reportedModel: 'gemini-4-neon-xhigh',
    toolCount: 2,
    reply: 'pong',
    failed: false,
    error: '',
  });

  const failed = [
    JSON.stringify({ event: 'init', init: { model: 'gemini-4-neon-xhigh', tools: [] } }),
    JSON.stringify({ event: 'result', result: { status: 'ERROR', response: '', error: 'authentication failed' } }),
  ].join('\n');
  const parsed = parseAgyStream(failed);
  assert.equal(parsed.failed, true);
  assert.equal(parsed.error, 'authentication failed');
  assert.equal(parsed.toolCount, 0);

  // A stream with no init event names no model: that is not an answer from the asked-for seat.
  assert.equal(parseAgyStream('').reportedModel, null);
});

test('only the server reaches a Gemini seat', () => {
  const runner = config();
  assert.equal(callerAllowed(runner, { login: 'toddwyder@gmail.com', node: 'ovh' }), true);
  assert.equal(callerAllowed(runner, { login: 'toddwyder@gmail.com', node: 'pixel-8-pro' }), false);
  assert.equal(callerAllowed(runner, { login: 'someone@example.com', node: 'ovh' }), false);
  assert.equal(callerAllowed(runner, null), false);

  const whois = JSON.stringify({
    User: { LoginName: 'toddwyder@gmail.com' },
    Node: { Name: 'ovh.tail91f394.ts.net' },
  });
  assert.deepEqual(callerFromWhois(whois), { login: 'toddwyder@gmail.com', node: 'ovh.tail91f394.ts.net' });
  assert.equal(callerFromWhois('not json'), null);
  assert.equal(callerFromWhois(JSON.stringify({ User: {} })), null);
});

test('an address loses its port before tailscale whois sees it', () => {
  assert.equal(addressWithoutPort('100.119.112.9:51234'), '100.119.112.9');
  assert.equal(addressWithoutPort('[fd7a:115c:a1e0::7a01:7ccf]:51234'), 'fd7a:115c:a1e0::7a01:7ccf');
  assert.equal(addressWithoutPort('100.119.112.9'), '100.119.112.9');
  // A bare IPv6 address carries no port, so no group may be cut from it.
  assert.equal(addressWithoutPort('fd7a:115c:a1e0::7a01:7ccf'), 'fd7a:115c:a1e0::7a01:7ccf');
});

test('a request names its seat, its model and its bundle', () => {
  assert.deepEqual(readAskBody({ seat: 'review-panels', model: 'gemini-4-neon-xhigh', bundle: 'Say pong.' }), {
    seat: 'review-panels',
    model: 'gemini-4-neon-xhigh',
    bundle: 'Say pong.',
  });
  refuses(() => readAskBody({ seat: 'review-panels', model: 'gemini-4-neon-xhigh' }), 'bundle');
  refuses(() => readAskBody(null), 'object');
});

test('the runner refuses a caller Tailscale does not name as the server', async () => {
  const stranger = createRunner(config(), deps({
    whois: async () => ({ login: 'toddwyder@gmail.com', node: 'pixel-8-pro' }),
  }));
  const answer = await stranger.ask(await stranger.caller('100.74.187.102:5000'), {
    seat: 'review-panels',
    model: 'gemini-4-neon-xhigh',
    bundle: 'x',
  });
  assert.equal(answer.status, 403);
  assert.equal(answer.body.status, 'refused');

  // A request with no address at all is the same refusal.
  const anonymous = createRunner(config(), deps({ whois: async () => null }));
  const refused = await anonymous.ask(await anonymous.caller(undefined), {
    seat: 'review-panels',
    model: 'gemini-4-neon-xhigh',
    bundle: 'x',
  });
  assert.equal(refused.status, 403);
  // And a login that only half matches is refused too: the node must be this server.
  const half = createRunner(config(), deps({
    whois: async () => ({ login: 'someone@example.com', node: 'ovh' }),
  }));
  assert.equal((await half.ask(await half.caller('100.119.112.9:4000'), {})).status, 403);
});

test('the runner answers with the model agy named, and reports a failed turn as an error', async () => {
  let jobs = 0;
  const runner = createRunner(config(), deps({
    runJob: async () => {
      jobs += 1;
      return {
        reply: 'pong',
        reportedModel: 'gemini-4-neon-xhigh',
        toolCount: 59,
        exitStatus: 0,
        failed: false,
        error: '',
        settingsDenyAll: true,
        jobFolderRemoved: true,
      } as AgyJobResult;
    },
  }));
  const ok = await runner.ask(await runner.caller('100.119.112.9:4000'), {
    seat: 'review-panels',
    model: 'gemini-4-neon-xhigh',
    bundle: 'Say pong.',
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.model, 'gemini-4-neon-xhigh');
  assert.equal(ok.body.reply, 'pong');
  assert.equal(ok.body.settingsDenyAll, true);
  assert.equal(ok.body.jobFolderRemoved, true);

  const failing = createRunner(config(), deps({
    runJob: async () => ({
      reply: '',
      reportedModel: 'gemini-4-neon-xhigh',
      toolCount: 59,
      exitStatus: 1,
      failed: true,
      error: 'location is not supported',
      settingsDenyAll: true,
      jobFolderRemoved: true,
    }),
  }));
  const bad = await failing.ask(await failing.caller('100.119.112.9:4000'), {
    seat: 'review-panels',
    model: 'gemini-4-neon-xhigh',
    bundle: 'Say pong.',
  });
  assert.equal(bad.status, 502);
  assert.equal(bad.body.error, 'location is not supported');

  const malformed = await runner.ask(await runner.caller('100.119.112.9:4000'), { seat: 'review-panels' });
  assert.equal(malformed.status, 400);
  assert.equal(jobs, 1);

  // The deny and folder flags are what the job measured, never a constant the runner hopes for.
  const unproven = createRunner(config(), deps({
    runJob: async () => ({
      reply: 'pong',
      reportedModel: 'gemini-4-neon-xhigh',
      toolCount: 59,
      exitStatus: 0,
      failed: false,
      error: '',
      settingsDenyAll: false,
      jobFolderRemoved: false,
    }),
  }));
  const doubt = await unproven.ask(await unproven.caller('100.119.112.9:4000'), {
    seat: 'review-panels',
    model: 'gemini-4-neon-xhigh',
    bundle: 'Say pong.',
  });
  assert.equal(doubt.status, 200);
  assert.equal(doubt.body.settingsDenyAll, false);
  assert.equal(doubt.body.jobFolderRemoved, false);
});

test('one job at a time: a second request while agy works is told busy, never queued', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  let jobs = 0;
  const runner = createRunner(config(), deps({
    runJob: async () => {
      jobs += 1;
      await gate;
      return {
        reply: 'pong',
        reportedModel: 'gemini-4-neon-xhigh',
        toolCount: 59,
        exitStatus: 0,
        failed: false,
        error: '',
        settingsDenyAll: true,
        jobFolderRemoved: true,
      } as AgyJobResult;
    },
  }));
  const caller = await runner.caller('100.119.112.9:4000');
  const first = runner.ask(caller, { seat: 'review-panels', model: 'gemini-4-neon-xhigh', bundle: 'one' });
  const second = await runner.ask(caller, { seat: 'review panels', model: 'gemini-4-neon-xhigh', bundle: 'two' });
  assert.equal(second.status, 429);
  assert.equal(second.body.status, 'busy');
  release();
  assert.equal((await first).status, 200);
  assert.equal(jobs, 1);

  // Once the job finished, the next request is served.
  const third = await runner.ask(caller, { seat: 'review panels', model: 'gemini-4-neon-xhigh', bundle: 'three' });
  assert.equal(third.status, 200);
  assert.equal(jobs, 2);
});

test('one agy turn runs in its own folder with the deny file and leaves nothing behind', async () => {
  const jobRoot = mkdtempSync(join(tmpdir(), 'card-gemini-job-'));
  const script = join(jobRoot, 'answering-agy.sh');
  // Reports the settings file it was handed, then the stream agy would print. It reads the file
  // from its own working directory, so this also proves the turn ran in the fresh job folder.
  writeFileSync(
    script,
    `#!/bin/sh
cat > /dev/null
cat settings.json >&2
printf '%s\\n' '{"event":"init","init":{"model":"gemini-4-neon-xhigh","tools":["run_command","write_to_file"]}}'
printf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","response":"pong"}}'
`,
  );
  chmodSync(script, 0o755);

  const result = await runAgyJob({ ...config(), jobRoot, agyPath: script }, { model: 'gemini-4-neon-xhigh', bundle: 'Say pong.' });
  assert.equal(result.failed, false);
  assert.equal(result.reply, 'pong');
  assert.equal(result.reportedModel, 'gemini-4-neon-xhigh');
  assert.equal(result.toolCount, 2);
  assert.equal(result.exitStatus, 0);
  assert.equal(result.settingsDenyAll, true);
  assert.equal(result.jobFolderRemoved, true);
  assert.deepEqual(readdirSync(jobRoot), ['answering-agy.sh']);
});

test('a turn that dies after its init event is a failure, not an empty answer', async () => {
  const jobRoot = mkdtempSync(join(tmpdir(), 'card-gemini-job-'));
  const script = join(jobRoot, 'crashing-agy.sh');
  writeFileSync(
    script,
    `#!/bin/sh
cat > /dev/null
printf '%s\\n' '{"event":"init","init":{"model":"gemini-4-neon-xhigh","tools":[]}}'
exit 7
`,
  );
  chmodSync(script, 0o755);

  const result = await runAgyJob({ ...config(), jobRoot, agyPath: script }, { model: 'gemini-4-neon-xhigh', bundle: 'x' });
  assert.equal(result.failed, true);
  assert.equal(result.exitStatus, 7);
  assert.equal(result.reply, '');
  assert.equal(result.error, 'agy finished without a reply');
  assert.equal(result.jobFolderRemoved, true);
});

test('a binary that cannot start is reported, and the job folder is still removed', async () => {
  const jobRoot = mkdtempSync(join(tmpdir(), 'card-gemini-job-'));
  const result = await runAgyJob(
    { ...config(), jobRoot, agyPath: join(jobRoot, 'no-such-binary') },
    { model: 'm', bundle: 'x' },
  );
  assert.equal(result.failed, true);
  assert.equal(result.settingsDenyAll, true);
  assert.equal(result.jobFolderRemoved, true);
  assert.deepEqual(readdirSync(jobRoot), []);
});

test('the socket refuses a stranger before it reads a byte, and caps what a friend may send', async () => {
  let jobs = 0;
  const job = {
    reply: 'pong',
    reportedModel: 'gemini-4-neon-xhigh',
    toolCount: 1,
    exitStatus: 0,
    failed: false,
    error: '',
    settingsDenyAll: true,
    jobFolderRemoved: true,
  } as AgyJobResult;
  // The real listener on a loopback port: this is the gate and the cap as a caller meets them.
  const strangerRunner = await startGeminiRunner(
    { ...config(), listenHost: '127.0.0.1', port: 0 },
    {
      whois: async () => ({ login: 'toddwyder@gmail.com', node: 'pixel-8-pro' }),
      runJob: async () => {
        jobs += 1;
        return job;
      },
    },
  );
  try {
    // A body that is not even JSON still gets 403: the gate runs before the body is parsed.
    const refused = await fetch(`${strangerRunner.url}/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json at all',
    });
    assert.equal(refused.status, 403);
    assert.equal(((await refused.json()) as { status: string }).status, 'refused');
    assert.equal(jobs, 0);
  } finally {
    await strangerRunner.close();
  }

  const serverRunner = await startGeminiRunner(
    { ...config(), listenHost: '127.0.0.1', port: 0 },
    {
      whois: async () => ({ login: 'toddwyder@gmail.com', node: 'ovh' }),
      runJob: async () => {
        jobs += 1;
        return job;
      },
    },
  );
  try {
    const huge = await fetch(`${serverRunner.url}/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'x'.repeat(MAX_BODY_CHARS + 1),
    });
    assert.equal(huge.status, 413);
    assert.equal(jobs, 0);

    const answered = await fetch(`${serverRunner.url}/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seat: 'review-panels', model: 'gemini-4-neon-xhigh', bundle: 'Say pong.' }),
    });
    assert.equal(answered.status, 200);
    const body = (await answered.json()) as { status: string; reply: string; settingsDenyAll: boolean };
    assert.equal(body.status, 'answered');
    assert.equal(body.reply, 'pong');
    assert.equal(body.settingsDenyAll, true);
    assert.equal(jobs, 1);
  } finally {
    await serverRunner.close();
  }
});

test('a turn that leaves a process behind is ended, so the runner is free for the next seat', async () => {
  if (process.platform === 'win32') {
    return;
  }
  const scratch = mkdtempSync(join(tmpdir(), 'gemini-runner-'));
  const jobRoot = join(scratch, 'jobs');
  const slow = join(scratch, 'slow-agy.sh');
  // The stand-in forks a child that holds the pipes open and then sleeps, which is the shape that
  // keeps Node's own timeout from ever reaching `close`.
  writeFileSync(
    slow,
    [
      '#!/bin/sh',
      'cat > /dev/null',
      'sleep 30 &',
      'sleep 30',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  chmodSync(slow, 0o755);
  const started = Date.now();
  mkdirSync(jobRoot, { recursive: true });
  const result = await runAgyJob({ ...config({ jobRoot, agyPath: slow, timeoutMs: 700 }) }, {
    model: 'gemini-4-neon-xhigh',
    bundle: 'Say pong.',
  });
  const took = Date.now() - started;
  assert.equal(result.failed, true);
  assert.ok(String(result.error).includes('was stopped'), String(result.error));
  assert.ok(took < 10_000, `the turn took ${took} ms`);
  assert.deepEqual(readdirSync(jobRoot), [], 'the job folder is gone');
  assert.equal(result.jobFolderRemoved, true);
});
