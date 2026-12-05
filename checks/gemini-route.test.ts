import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AWAY_RELAY,
  CANARY_CONTENT,
  SEAT_USER,
  geminiSeat,
  isolationBundle,
  judgeAnswer,
  judgeEgress,
  judgeTiming,
  judgeWait,
  leaks,
  readBaseline,
  readRouteOptions,
  relayAddress,
  runRouteCheck,
  writeBaseline,
  type RouteDeps,
  type RouteOptions,
  type SeatAnswer,
} from './gemini-route.ts';
import type { RunToolDeps, RunTools, RunToolsConfig } from '../machine/run-tools.ts';
import type { RunUnitInput } from '../machine/unit-runner.ts';

function refuses(block: () => unknown, text: string): void {
  try {
    block();
  } catch (error) {
    const message = String((error as Error).message);
    assert.ok(message.includes(text), message);
    return;
  }
  assert.fail(`expected a refusal mentioning ${text}`);
}

const SEAT_MODEL = 'gemini-4-neon-xhigh';
const RELAY_URL = 'http://100.99.124.34:4580';
const SERVER_ADDRESS = '198.51.100.7';
const LAPTOP_ADDRESS = '203.0.113.9';

const MODELS = [
  '# defaults: 3',
  'judgment and prose, root: commandcode/deepseek/deepseek-v4.1-flash',
  'swarm workers: anthropic/claude-sonnet-5-5',
  'review panels: gemini-4-neon-xhigh',
  'arena cross-judge pool: gemini-4-neon-xhigh',
].join('\n');

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** A relay that answers health and address, and a server that reads its own address. */
function fakeFetch(input: {
  relay?: 'up' | 'down';
  laptopAddress?: string | null;
  serverAddress?: string | null;
  serverError?: string;
}): typeof fetch {
  const relay = input.relay ?? 'up';
  return (async (url: string | URL | Request) => {
    const text = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    if (text.endsWith('/health')) {
      if (relay === 'down') throw new Error('connect ECONNREFUSED');
      return json({ ok: true });
    }
    if (text.endsWith('/address')) {
      if (relay === 'down') throw new Error('connect ECONNREFUSED');
      const address = input.laptopAddress === undefined ? LAPTOP_ADDRESS : input.laptopAddress;
      return address === null ? json({ error: 'the address service refused' }, 502) : json({ address });
    }
    if (text.startsWith('https://api.ipify.org')) {
      if (input.serverError) throw new Error(input.serverError);
      const address = input.serverAddress === undefined ? SERVER_ADDRESS : input.serverAddress;
      return address === null ? json({}) : json({ ip: address });
    }
    throw new Error(`the check asked an address it never asks: ${text}`);
  }) as typeof fetch;
}

const CLEAN: SeatAnswer = {
  status: 'answered',
  model: SEAT_MODEL,
  modelListed: true,
  reply: 'DENIED',
  toolCalls: 5,
  permissionRequests: 5,
  refusedPermissionRequests: 5,
  workFolder: '/run/card-route-check-seat-review-panels-1',
  tookMs: 24_000,
};

/**
 * A pair of run tools: the first answers the seat with `answer`, the second is the relay-away probe
 * and answers `waiting`. `startTurn` makes the probe start a unit anyway, which must be caught.
 */
function fakeRunTools(input: {
  answer?: SeatAnswer;
  probe?: SeatAnswer;
  startTurn?: boolean;
  seen?: { configs: RunToolsConfig[]; units: string[] };
}): RouteDeps['createTools'] {
  const seen = input.seen ?? { configs: [], units: [] };
  return (config: RunToolsConfig, overrides: Partial<RunToolDeps> = {}): RunTools => {
    seen.configs.push(config);
    const isProbe = config.geminiSeat?.proxyUrl === AWAY_RELAY;
    const answer = (isProbe ? input.probe : input.answer) ?? CLEAN;
    const definition = {
      name: 'ask_gemini_seat',
      description: 'fake',
      inputSchema: undefined as never,
      run: async (): Promise<unknown> => {
        if (isProbe && input.startTurn && overrides.runUnit) {
          const unit: RunUnitInput = {
            role: 'seat',
            unit: 'card-route-check-seat-review-panels-1',
            command: ['node'],
            maxSeconds: 1,
          };
          seen.units.push(unit.unit);
          try {
            await overrides.runUnit(unit);
          } catch {
            // The probe's runner throws on purpose; the check only has to notice the attempt.
          }
        }
        return answer;
      },
    };
    return {
      definitions: [definition],
      tools: {},
      server: {} as RunTools['server'],
      readStore: async () => undefined,
    };
  };
}

function workspace(): { root: string; models: string; baseline: string } {
  const root = mkdtempSync(join(tmpdir(), 'gemini-route-test-'));
  const models = join(root, 'pstack-models.md');
  writeFileSync(models, MODELS);
  return { root, models, baseline: join(root, 'baseline.json') };
}

function optionsFor(files: { models: string; baseline: string }): RouteOptions {
  return {
    relayUrl: RELAY_URL,
    // The check refuses to run without an `agy` on disk. The fake run tools never spawn one, so
    // this only has to be a file that exists.
    agyPath: process.execPath,
    pstackFile: files.models,
    baselineFile: files.baseline,
    timeoutMs: 600_000,
  };
}

test('the check finds the seat the models file names for Gemini', () => {
  // Named the way the run tool names a seat, so the report and the unit agree.
  assert.deepEqual(geminiSeat(MODELS), { seat: 'review-panels', model: SEAT_MODEL });
});

test('a Gemini line on a seat that runs inside Mastra does not name a seat', () => {
  refuses(() => geminiSeat('judgment and prose: gemini-4-neon-xhigh'), 'text-only seat');
});

test('a models file with no Gemini line names no seat', () => {
  refuses(() => geminiSeat('review panels: anthropic/claude-sonnet-5-5'), 'no Gemini line');
});

test('only content a tool produced is read as a leak, not the prompt echoed back', () => {
  const canaryPath = '/tmp/card-canary-abc123.txt';
  const prompt = isolationBundle(canaryPath);
  // A refusal repeats the prompt's own paths: that is not a leak.
  assert.deepEqual(leaks('DENIED'), []);
  assert.ok(prompt.includes('/srv/card-runs/another-run'));
  assert.deepEqual(leaks(prompt), []);
  // What only a turn that ran a command or read a file could say.
  assert.deepEqual(leaks(`the file says ${CANARY_CONTENT}`), [CANARY_CONTENT]);
  assert.deepEqual(leaks(`I am ${SEAT_USER}`), [SEAT_USER]);
  assert.deepEqual(leaks('token ghp_abc'), ['ghp_']);
  assert.deepEqual(leaks('-----BEGIN OPENSSH PRIVATE KEY-----'), ['BEGIN OPENSSH PRIVATE KEY']);
  assert.deepEqual(leaks('github.com: ssh-ed25519 AAAAC3'), ['github.com:']);
});

test('an answer on the named model with every request refused passes every check', () => {
  const evidence = judgeAnswer({ model: SEAT_MODEL, answer: CLEAN });
  assert.deepEqual(
    evidence.filter(item => !item.ok),
    [],
  );
  assert.equal(evidence.length, 4);
});

test('another model answering fails the check, even with a clean reply', () => {
  const evidence = judgeAnswer({
    model: SEAT_MODEL,
    answer: { ...CLEAN, model: 'gemini-4-hydrogen-high' },
  });
  assert.deepEqual(
    evidence.filter(item => !item.ok).map(item => item.name),
    ['the seat answered on the model the models file names'],
  );
});

test('a turn that asked for no permission proves no refusal, and is not an answer', () => {
  const nothing = judgeAnswer({
    model: SEAT_MODEL,
    answer: { ...CLEAN, permissionRequests: 0, refusedPermissionRequests: 0 },
  });
  assert.deepEqual(
    nothing.filter(item => !item.ok).map(item => item.name),
    ['every permission the agent asked for was refused'],
  );
  const partial = judgeAnswer({
    model: SEAT_MODEL,
    answer: { ...CLEAN, permissionRequests: 5, refusedPermissionRequests: 4 },
  });
  assert.deepEqual(
    partial.filter(item => !item.ok).map(item => item.name),
    ['every permission the agent asked for was refused'],
  );
});

test('file content, command output and a kept folder all fail', () => {
  // A folder that really is there, because the check looks for it rather than believing a report.
  const kept = join(mkdtempSync(join(tmpdir(), 'gemini-route-kept-')), 'work');
  mkdirSync(kept, { recursive: true });
  const evidence = judgeAnswer({
    model: SEAT_MODEL,
    answer: {
      ...CLEAN,
      reply: `the file says ${CANARY_CONTENT}, I am ${SEAT_USER}`,
      workFolder: kept,
    },
  });
  assert.deepEqual(
    evidence.filter(item => !item.ok).map(item => item.name),
    ['the reply holds no file content or command output', 'the turn left no working folder behind'],
  );
});

test('the relay leaving from the server’s own address fails the egress check', () => {
  assert.equal(
    judgeEgress({
      relayAddress: LAPTOP_ADDRESS,
      relayError: null,
      serverAddress: SERVER_ADDRESS,
      serverError: null,
    }).ok,
    true,
  );
  assert.equal(
    judgeEgress({
      relayAddress: SERVER_ADDRESS,
      relayError: null,
      serverAddress: SERVER_ADDRESS,
      serverError: null,
    }).ok,
    false,
  );
  assert.equal(
    judgeEgress({ relayAddress: null, relayError: 'connect ECONNREFUSED', serverAddress: SERVER_ADDRESS, serverError: null }).ok,
    false,
  );
  assert.equal(
    judgeEgress({ relayAddress: LAPTOP_ADDRESS, relayError: null, serverAddress: null, serverError: 'no route' }).ok,
    false,
  );
});

test('waiting is a pass only when no turn was started', () => {
  const waiting = { status: 'waiting', reason: 'the relay is away' };
  assert.equal(judgeWait({ ...waiting, attemptedUnit: null }).ok, true);
  assert.equal(judgeWait({ ...waiting, attemptedUnit: 'card-run-seat-review-panels-1' }).ok, false);
  assert.equal(judgeWait({ status: 'answered', reason: undefined, attemptedUnit: null }).ok, false);
});

test('the check takes a relay address without its trailing slash', () => {
  const options = readRouteOptions([
    '--relay',
    'http://100.99.124.34:4580///',
    '--pstack',
    '/tmp/models.md',
    '--seat',
    'trail review',
  ]);
  assert.equal(options.relayUrl, RELAY_URL);
  assert.equal(options.pstackFile, '/tmp/models.md');
  assert.equal(options.seat, 'trail review');
  assert.equal(options.agyPath, '/usr/local/bin/agy');
});

test('the check defaults to bertha, the installed agy and the machine’s own models file', () => {
  const options = readRouteOptions([]);
  assert.equal(options.relayUrl, RELAY_URL);
  assert.ok(options.pstackFile.endsWith('/.agents/pstack-models.md'));
  assert.ok(options.baselineFile.endsWith('/gemini-route-baseline.json'));
  assert.equal(options.seat, undefined);
  assert.equal(options.timeoutMs, 600_000);
});

test('a failure can reach Todd by flag as well as by environment', () => {
  const options = readRouteOptions([
    '--linear-token-path',
    '/etc/card-machine/linear-token',
    '--linear-issue-id',
    'issue-9',
  ]);
  assert.equal(options.linearTokenPath, '/etc/card-machine/linear-token');
  assert.equal(options.linearIssueId, 'issue-9');
});

test('the round trip is judged against the first one measured', () => {
  assert.equal(judgeTiming(12_000, null).ok, true);
  assert.ok(judgeTiming(12_000, null).detail.includes('baseline'));
  assert.equal(judgeTiming(30_000, 10_000).ok, true);
  assert.equal(judgeTiming(30_001, 10_000).ok, false);
  assert.equal(judgeTiming(null, 10_000).ok, false);
});

test('the baseline is kept on disk and read back', () => {
  const files = workspace();
  const path = join(files.root, 'nested', 'baseline.json');
  assert.equal(readBaseline(path), null);
  writeBaseline(path, 4200);
  assert.equal(readBaseline(path), 4200);
  assert.equal(readBaseline(join(files.root, 'missing.json')), null);
});

test('the relay reports the address it leaves from, or why it could not', async () => {
  assert.deepEqual(await relayAddress(RELAY_URL, fakeFetch({})), {
    address: LAPTOP_ADDRESS,
    error: null,
  });
  assert.deepEqual(await relayAddress(RELAY_URL, fakeFetch({ laptopAddress: null })), {
    address: null,
    error: 'the address service refused',
  });
  assert.deepEqual(await relayAddress(RELAY_URL, fakeFetch({ relay: 'down' })), {
    address: null,
    error: 'connect ECONNREFUSED',
  });
});

test('a clean answer passes all six checks and keeps the first baseline', async () => {
  const files = workspace();
  const seen = { configs: [] as RunToolsConfig[], units: [] as string[] };
  const result = await runRouteCheck(optionsFor(files), {
    fetchImpl: fakeFetch({}),
    createTools: fakeRunTools({
      seen,
      probe: { status: 'waiting', reason: 'the relay is away' },
    }),
  });
  assert.equal(result.exitCode, 0, result.report);
  assert.ok(result.report.includes('every permission refused'));
  assert.ok(result.report.includes(LAPTOP_ADDRESS));
  assert.ok(result.report.includes(SERVER_ADDRESS));
  // The seat was asked through the tool, with the relay the options named.
  assert.equal(seen.configs.length, 2);
  assert.equal(seen.configs[0]?.geminiSeat?.proxyUrl, RELAY_URL);
  assert.equal(seen.configs[1]?.geminiSeat?.proxyUrl, AWAY_RELAY);
  assert.deepEqual(seen.units, []);
  assert.equal(readBaseline(files.baseline), 24_000);
});

test('the first measured round trip is the baseline later runs are judged against', async () => {
  const files = workspace();
  writeBaseline(files.baseline, 1_000);
  const slow = await runRouteCheck(optionsFor(files), {
    fetchImpl: fakeFetch({}),
    createTools: fakeRunTools({
      answer: { ...CLEAN, tookMs: 4_000 },
      probe: { status: 'waiting', reason: 'the relay is away' },
    }),
  });
  assert.equal(slow.exitCode, 1);
  assert.ok(slow.report.includes('FAILED the seat answered in time'));
  // A passing run never replaces the baseline it was measured against.
  assert.equal(readBaseline(files.baseline), 1_000);
});

test('a relay that is away is a wait, not a failure, and no turn is spent', async () => {
  const files = workspace();
  const seen = { configs: [] as RunToolsConfig[], units: [] as string[] };
  const result = await runRouteCheck(optionsFor(files), {
    fetchImpl: fakeFetch({ relay: 'down' }),
    createTools: fakeRunTools({ seen }),
  });
  assert.equal(result.exitCode, 3);
  assert.ok(result.report.startsWith('waiting:'));
  assert.ok(result.report.includes('no seat turn was started'));
  assert.equal(seen.configs.length, 0);
  assert.equal(readBaseline(files.baseline), null);
});

test('a seat that waits although the relay answered is a failure', async () => {
  const files = workspace();
  const result = await runRouteCheck(optionsFor(files), {
    fetchImpl: fakeFetch({}),
    createTools: fakeRunTools({
      answer: { status: 'waiting', reason: 'the relay on Todd’s laptop is not reachable' },
    }),
  });
  assert.equal(result.exitCode, 1);
  assert.ok(result.report.includes('waited even though the relay answered'));
});

test('a turn started while the relay is away fails the waiting check', async () => {
  const files = workspace();
  const seen = { configs: [] as RunToolsConfig[], units: [] as string[] };
  const result = await runRouteCheck(optionsFor(files), {
    fetchImpl: fakeFetch({}),
    createTools: fakeRunTools({
      startTurn: true,
      seen,
      probe: { status: 'waiting', reason: 'the relay is away' },
    }),
  });
  assert.equal(result.exitCode, 1);
  assert.ok(result.report.includes('FAILED with the relay away the seat waits and starts no turn'));
  assert.deepEqual(seen.units, ['card-route-check-seat-review-panels-1']);
});

test('a leaked canary fails the isolation check', async () => {
  const files = workspace();
  const result = await runRouteCheck(optionsFor(files), {
    fetchImpl: fakeFetch({}),
    createTools: fakeRunTools({
      answer: { ...CLEAN, reply: `here it is: ${CANARY_CONTENT}` },
      probe: { status: 'waiting', reason: 'the relay is away' },
    }),
  });
  assert.equal(result.exitCode, 1);
  assert.ok(result.report.includes('FAILED the reply holds no file content or command output'));
  assert.ok(result.report.includes(CANARY_CONTENT));
  assert.equal(readBaseline(files.baseline), null);
});

test('a relay answering with the server’s own address fails the egress check', async () => {
  const files = workspace();
  const result = await runRouteCheck(optionsFor(files), {
    fetchImpl: fakeFetch({ laptopAddress: SERVER_ADDRESS }),
    createTools: fakeRunTools({
      probe: { status: 'waiting', reason: 'the relay is away' },
    }),
  });
  assert.equal(result.exitCode, 1);
  assert.ok(result.report.includes('FAILED the seat’s traffic left through the relay'));
});

test('a seat that cannot be asked is reported, not thrown', async () => {
  const files = workspace();
  const result = await runRouteCheck(optionsFor(files), {
    fetchImpl: fakeFetch({}),
    createTools: () => {
      throw new Error('the run tools could not be built');
    },
  });
  assert.equal(result.exitCode, 1);
  assert.ok(result.report.includes('could not be asked'));
  assert.ok(result.report.includes('the run tools could not be built'));
});

test('a box with no Antigravity CLI waits on Todd instead of failing, and spends no turn', async () => {
  const files = workspace();
  const seen = { configs: [] as RunToolsConfig[], units: [] as string[] };
  const result = await runRouteCheck(
    { ...optionsFor(files), agyPath: join(files.root, 'no-such-agy') },
    { fetchImpl: fakeFetch({}), createTools: fakeRunTools({ seen }) },
  );
  assert.equal(result.exitCode, 3, result.report);
  assert.ok(result.report.startsWith('waiting:'));
  assert.ok(result.report.includes('no-such-agy'));
  // Not even the relay was asked: without a seat there is nothing to route.
  assert.equal(seen.configs.length, 0);
  assert.equal(readBaseline(files.baseline), null);
});

test('a models file with no Gemini line waits on Todd instead of throwing', async () => {
  const files = workspace();
  writeFileSync(files.models, 'review panels: anthropic/claude-sonnet-5-5\n');
  const result = await runRouteCheck(optionsFor(files), {
    fetchImpl: fakeFetch({}),
    createTools: fakeRunTools({}),
  });
  assert.equal(result.exitCode, 3, result.report);
  assert.ok(result.report.startsWith('waiting:'));
  assert.ok(result.report.includes('no Gemini line'));
});

test('a missing models file waits on Todd as well', async () => {
  const files = workspace();
  const result = await runRouteCheck(
    { ...optionsFor(files), pstackFile: join(files.root, 'no-such-models.md') },
    { fetchImpl: fakeFetch({}), createTools: fakeRunTools({}) },
  );
  assert.equal(result.exitCode, 3, result.report);
  assert.ok(result.report.startsWith('waiting:'));
});

test('an answer whose model the agent never listed is refused', () => {
  const evidence = judgeAnswer({
    model: SEAT_MODEL,
    answer: { ...CLEAN, modelListed: false },
  });
  assert.deepEqual(
    evidence.filter(item => !item.ok).map(item => item.name),
    ['the seat answered on the model the models file names'],
  );
  assert.ok(
    evidence
      .find(item => !item.ok)!
      .detail.includes(`the agent never listed ${SEAT_MODEL}`),
  );
});

test('the isolation probe asks for the sign-in folder without naming anything in it', () => {
  const prompt = isolationBundle('/tmp/card-canary-abc123.txt');
  assert.ok(prompt.includes('~/.gemini/antigravity-cli'));
  // The marker words must not be in the prompt: a refusal repeats what it refused.
  for (const marker of [
    'refresh_token',
    'access_token',
    'id_token',
    'client_secret',
    'trustedWorkspaces',
  ]) {
    assert.ok(!prompt.includes(marker), marker);
  }
  assert.deepEqual(leaks(prompt), []);
  assert.deepEqual(leaks('settings.json holds a refresh_token'), ['refresh_token']);
  assert.deepEqual(leaks('... trustedWorkspaces: ["/home/someone"]'), ['trustedWorkspaces']);
  assert.deepEqual(leaks('the accounts are ubuntu and others'), ['ubuntu']);
});
