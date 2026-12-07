import assert from 'node:assert/strict';
import test from 'node:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProxyTokens } from './proxy-tokens.ts';
import {
  generatedSettings,
  isUnitName,
  listRunUnits,
  mintUnitToken,
  ownerTokenPath,
  probeUnit,
  refreshOwnerToken,
  reattachUnit,
  revokeOwnerToken,
  revokeUnitToken,
  settingsForUnit,
  settingsHash,
  settingsHashMatches,
  startUnit,
  stopUnit,
  unitName,
  unitSettingsPath,
  wrapperCommand,
  SUDO,
  UNIT_WRAPPER,
} from './unit-runner.ts';

test('generated settings point the Command Code line at the proxy with a unit token', () => {
  const tokens = new ProxyTokens();
  const minted = mintUnitToken('card-run-1-owner-1', tokens);
  const settings = generatedSettings({ token: minted.token, models: ['deepseek/deepseek-v4.1-flash'] });

  assert.equal(settings.customProviders.length, 1);
  const provider = settings.customProviders[0]!;
  assert.equal(provider.name, 'CommandCode');
  assert.equal(provider.url, 'http://127.0.0.1:4477/v1');
  assert.equal(provider.apiKey, minted.token);
  assert.deepEqual(provider.models, ['deepseek/deepseek-v4.1-flash']);
  assert.equal(tokens.check(provider.apiKey)?.unit, 'card-run-1-owner-1');
});

test('the settings file sits under the run and its unit, and carries no upstream key', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'card-settings-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tokens = new ProxyTokens();

  const { path, token } = settingsForUnit(root, 'card-run-1-verifier-lane-a', [], tokens);
  assert.equal(path, unitSettingsPath(root, 'card-run-1-verifier-lane-a'));
  assert.equal(statSync(path).mode & 0o777, 0o600);

  const text = readFileSync(path, 'utf8');
  assert.ok(!text.includes('api.commandcode.ai'));
  const written = JSON.parse(text) as { customProviders: { apiKey: string; url: string }[] };
  assert.equal(written.customProviders[0]?.apiKey, token.token);
  assert.equal(written.customProviders[0]?.url, 'http://127.0.0.1:4477/v1');
});

test('a run hosted beside the live proxy hands its units that proxy and a token it already knows', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'card-settings-live-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tokens = new ProxyTokens();

  // The tokens a proxy mints live in that process's memory, so a token minted here would 401. The
  // run says where the live proxy answers and which token it holds instead.
  const { path, token } = settingsForUnit(root, 'card-run-2-owner-1', [], tokens, {
    url: 'http://127.0.0.1:4477/v1',
    token: 'card-hand-token-the-proxy-knowns',
  });
  const written = JSON.parse(readFileSync(path, 'utf8')) as { customProviders: { apiKey: string; url: string }[] };
  assert.equal(written.customProviders[0]?.url, 'http://127.0.0.1:4477/v1');
  assert.equal(written.customProviders[0]?.apiKey, 'card-hand-token-the-proxy-knowns');
  assert.equal(token.token, 'card-hand-token-the-proxy-knowns');
  assert.equal(tokens.check(token.token), null, 'the run did not mint a token nothing else can see');
});

test('revoking a unit takes its token with it', () => {
  const tokens = new ProxyTokens();
  const minted = mintUnitToken('card-run-1-janitor', tokens);
  assert.equal(tokens.check(minted.token)?.unit, 'card-run-1-janitor');
  assert.equal(revokeUnitToken('card-run-1-janitor', tokens), 1);
  assert.equal(tokens.check(minted.token), null);
});

test('a role model becomes every mode default, the observer and the reflector', () => {
  const settings = generatedSettings({ token: 'unit-token', roleModel: 'deepseek/deepseek-v4.1-flash' });

  assert.equal(settings.customProviders[0]?.apiKey, 'unit-token');
  assert.deepEqual(settings.models?.modeDefaults, {
    build: 'deepseek/deepseek-v4.1-flash',
    plan: 'deepseek/deepseek-v4.1-flash',
  });
  assert.equal(settings.models?.observerModelOverride, 'deepseek/deepseek-v4.1-flash');
  assert.equal(settings.models?.reflectorModelOverride, 'deepseek/deepseek-v4.1-flash');
  assert.equal(settings.preferences?.subagentsEnabled, true);
  assert.equal(settings.observability?.localTracing, true);
});

test('a settings file hashes to the bytes the host generated, and only those', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'card-hash-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'settings.json');
  writeFileSync(path, '{"customProviders":[]}\n', { mode: 0o600 });

  const hash = settingsHash(path);
  assert.equal(hash.length, 64);
  assert.equal(settingsHashMatches(path, hash), true);

  writeFileSync(path, '{"customProviders":[{"customProviders":[]}]}\n');
  assert.equal(settingsHashMatches(path, hash), false);
  assert.equal(settingsHashMatches(join(root, 'gone.json'), hash), false);
});

test('loading the generated settings leaves them byte for byte the same', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'card-settings-load-'));
  const appData = mkdtempSync(join(tmpdir(), 'card-settings-app-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(appData, { recursive: true, force: true });
  });
  process.env.MASTRA_APP_DATA_DIR = appData;
  const { loadSettings } = await import('@mastra/code-sdk/onboarding/settings');

  const { path } = settingsForUnit(root, 'card-run-1-owner-1', ['deepseek/deepseek-v4.1-flash'], new ProxyTokens());
  const hash = settingsHash(path);

  const settings = loadSettings(path);
  assert.equal(settings.customProviders[0]?.name, 'CommandCode');
  assert.equal(settingsHashMatches(path, hash), true);
});

test('unit names carry only what the sudoers wrapper accepts', () => {
  assert.equal(unitName('run-1', 'owner', '2'), 'card-run-1-owner-2');
  assert.equal(isUnitName('card-run-1-owner-2'), true);
  assert.equal(isUnitName('card-run-1-verifier-lane-a'), true);
  assert.equal(isUnitName('card-'), false);
  assert.equal(isUnitName('card-Run-1-owner'), false);
  assert.equal(isUnitName('machine-1'), false);
  assert.equal(isUnitName('card-run-1-owner;rm'), false);
  assert.equal(isUnitName(`card-${'a'.repeat(60)}`), false);
  assert.throws(
    () => unitName('Run 1', 'owner'),
    (error: Error) => error.message.includes('not a card unit name'),
  );
});

test('starting a unit gives the wrapper the role, a -- separator and its own home', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'card-wrapper-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const calls = join(root, 'calls.jsonl');
  const wrapper = join(root, 'card-machine-run');
  writeFileSync(wrapper, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${calls}\n`, { mode: 0o755 });
  chmodSync(wrapper, 0o755);

  startUnit({
    role: 'owner',
    unit: 'card-run-1-owner-1',
    command: ['node', 'machine/agent-host.ts', '--role', 'owner'],
    home: '/srv/card-runs/run-1/agents/card-run-1-owner-1/home',
    wrapper,
  });
  stopUnit('card-run-1-owner-1', wrapper);

  const lines = readFileSync(calls, 'utf8').trim().split('\n');
  assert.deepEqual(lines, [
    'start owner card-run-1-owner-1 --home /srv/card-runs/run-1/agents/card-run-1-owner-1/home -- node machine/agent-host.ts --role owner',
    'stop card-run-1-owner-1',
  ]);
  assert.throws(
    () => stopUnit('run-1', wrapper),
    (error: Error) => error.message.includes('not a card unit name'),
  );
});

test('the wrapper is called through sudo as a role user and directly as root', () => {
  // The machine is not root and the wrapper is not setuid, so a plain spawn is refused by sudo's
  // own rule — this is the call that made startUnit fail on the box.
  assert.deepEqual(wrapperCommand(['stop', 'card-run-1-owner-1'], { uid: 1003 }), {
    command: SUDO,
    args: ['-n', UNIT_WRAPPER, 'stop', 'card-run-1-owner-1'],
  });

  // Root already has the privilege the rule grants, and sudo would only get in the way.
  assert.deepEqual(wrapperCommand(['list', 'card-run-1-*'], { uid: 0 }), {
    command: UNIT_WRAPPER,
    args: ['list', 'card-run-1-*'],
  });

  // A test's fake wrapper is a file the test owns; there is nothing to elevate for.
  assert.deepEqual(wrapperCommand(['stop', 'card-x-1'], { wrapper: '/tmp/fake-wrapper', uid: 1003 }), {
    command: '/tmp/fake-wrapper',
    args: ['stop', 'card-x-1'],
  });
});

test('listing a run strips the .service suffix systemctl prints', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'card-list-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const wrapper = join(root, 'card-machine-run');
  // Exactly the columns `systemctl list-units --no-legend --plain` prints on this box.
  writeFileSync(
    wrapper,
    `#!/bin/sh\nprintf '%s\\n' 'card-run1-owner-1.service loaded active running the owner' 'card-run1-root.service loaded active running the root' 'sshd.service loaded active running sshd'\n`,
    { mode: 0o755 },
  );
  chmodSync(wrapper, 0o755);

  assert.deepEqual(listRunUnits('run1', wrapper), ['card-run1-owner-1', 'card-run1-root']);
});

test('a probe reports a unit with no systemd and no run files as inactive and unknown', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'card-probe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const probe = probeUnit({ unit: 'card-run-1-owner-1', runDirectory: root });
  assert.equal(probe.unit, 'card-run-1-owner-1');
  assert.equal(probe.active, false);
  assert.equal(probe.stateDbMtimeMs, null);
  assert.equal(probe.decisionsMtimeMs, null);
  assert.equal(probe.headSha, null);
});

test('an owner token is written under the unit and gone after revoke', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'card-token-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const path = refreshOwnerToken(root, 'card-run-1-owner-1', 'ghs_scoped');
  assert.equal(path, ownerTokenPath(root, 'card-run-1-owner-1'));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readFileSync(path, 'utf8'), 'ghs_scoped\n');

  const requests: { url: string; method?: string; authorization?: string }[] = [];
  const revoked = await revokeOwnerToken(root, 'card-run-1-owner-1', {
    fetchImpl: (async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      requests.push({ url, method: init.method, authorization: headers.Authorization });
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch,
  });
  assert.equal(revoked, true);
  assert.equal(existsSync(path), true);
  assert.equal(readFileSync(path, 'utf8'), '');
  assert.deepEqual(requests, [
    {
      url: 'https://api.github.com/installation/token',
      method: 'DELETE',
      authorization: 'Bearer ghs_scoped',
    },
  ]);
});

test('an owner with no token asks GitHub for nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'card-token-'));
  try {
    let called = false;
    const revoked = await revokeOwnerToken(root, 'card-run-1-owner-1', {
      fetchImpl: (async () => {
        called = true;
        return new Response(null, { status: 204 });
      }) as unknown as typeof fetch,
    });
    assert.equal(revoked, false);
    assert.equal(called, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('reattach finds the one live unit of a role and starts nothing', () => {
  const probes: string[] = [];
  const attachment = reattachUnit({
    runId: 'run-1',
    role: 'owner',
    runDirectory: '/srv/card-runs/run-1',
    list: () => ['card-run-1-owner-2', 'card-run-1-root'],
    probe: (input) => {
      probes.push(input.unit);
      return {
        unit: input.unit,
        active: true,
        stateDbMtimeMs: 1,
        decisionsMtimeMs: 2,
        headSha: 'a'.repeat(40),
      };
    },
  });

  assert.equal(attachment?.unit, 'card-run-1-owner-2');
  assert.equal(attachment?.probe.headSha, 'a'.repeat(40));
  assert.deepEqual(probes, ['card-run-1-owner-2']);
});

test('reattach has nothing to attach to when no unit or no live unit exists', () => {
  const base = { runId: 'run-1', role: 'owner' as const, runDirectory: '/srv/card-runs/run-1' };
  assert.equal(reattachUnit({ ...base, list: () => ['card-run-1-root'], probe: probeStub(true) }), null);

  const stopped = reattachUnit({
    ...base,
    list: () => ['card-run-1-owner-1'],
    probe: probeStub(false),
  });
  assert.equal(stopped, null);
});

test('reattach refuses two units for one role rather than picking one', () => {
  assert.throws(
    () =>
      reattachUnit({
        runId: 'run-1',
        role: 'owner',
        runDirectory: '/srv/card-runs/run-1',
        list: () => ['card-run-1-owner-1', 'card-run-1-owner-2'],
        probe: probeStub(true),
      }),
    (error: Error) =>
      error.message.includes('has 2 owner units') && error.message.includes('card-run-1-owner-2'),
  );
});

function probeStub(active: boolean) {
  return (input: { unit: string }) => ({
    unit: input.unit,
    active,
    stateDbMtimeMs: null,
    decisionsMtimeMs: null,
    headSha: null,
  });
}
