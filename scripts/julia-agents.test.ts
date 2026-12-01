import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  readExpectedKeyNames,
  refreshAgentsKeys,
  runAgentsCommand,
  writeKeysFromEnv,
  type SpawnCallResult,
  type SpawnFn,
} from './julia-agents.ts';
import { scratchDir } from './scratch-dir.mjs';

const referencesPath = fileURLToPath(new URL('./julia-agents.env', import.meta.url));
const tokenScript = fileURLToPath(new URL('./linear-token.mjs', import.meta.url));
const agentsScript = fileURLToPath(new URL('./julia-agents.ts', import.meta.url));
const linearFields = ['LINEAR_CLIENT_ID', 'LINEAR_CLIENT_SECRET', 'LINEAR_OAUTH_SCOPE'];
const expectedKeys = readExpectedKeyNames(referencesPath);

type RecordedCall = {
  command: string;
  args: string[];
  options: { env: NodeJS.ProcessEnv; stdio: 'inherit'; timeout: undefined };
};

function sampleKeys(): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const key of expectedKeys) {
    entries[key] = key.includes('PRIVATE_KEY')
      ? `-----BEGIN RSA PRIVATE KEY-----\nline-for-${key}\n-----END RSA PRIVATE KEY-----`
      : `value-for-${key}`;
  }
  return entries;
}

function fixture(t: test.TestContext, result: SpawnCallResult = { status: 0 }) {
  mkdirSync(scratchDir, { recursive: true });
  const directory = mkdtempSync(join(scratchDir, 'wrapper-test-'));
  chmodSync(directory, 0o700);
  const keysPath = join(directory, 'keys.json');
  const tokenPath = join(directory, 'service-account-token');
  const keys = sampleKeys();
  writeFileSync(keysPath, JSON.stringify(keys), { mode: 0o600 });
  writeFileSync(tokenPath, 'offline-service-account-token\n', { mode: 0o600 });
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const calls: RecordedCall[] = [];
  const errors: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => errors.push(args.map(String).join(' ')));
  const spawn: SpawnFn = (command, args, options) => {
    calls.push({ command, args, options });
    return result;
  };
  const options = {
    keysPath,
    tokenPath,
    environment: { PATH: '/usr/bin' } as NodeJS.ProcessEnv,
    spawn,
  };
  return { directory, keysPath, tokenPath, keys, calls, errors, options };
}

test('full route reads protected keys file and launches linear-token without calling op', t => {
  const f = fixture(t);
  assert.equal(runAgentsCommand(['node', 'task.mjs'], f.options), 0);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].command, process.execPath);
  assert.deepEqual(f.calls[0].args, [tokenScript, '--', 'node', 'task.mjs']);
  assert.equal(f.calls[0].options.stdio, 'inherit');
  assert.equal(f.calls[0].options.env.OP_SERVICE_ACCOUNT_TOKEN, undefined);
  for (const key of expectedKeys) {
    assert.equal(f.calls[0].options.env[key], f.keys[key]);
  }
});

test('Linear scope loads only the three Linear OAuth settings without calling op', t => {
  const f = fixture(t);
  assert.equal(runAgentsCommand(['--linear', '--', 'node', 'scripts/linear-cli.mjs', 'get-issue', 'JUL-360'], f.options), 0);
  assert.equal(f.calls.length, 1);
  const { command, args, options } = f.calls[0];
  assert.equal(command, process.execPath);
  assert.deepEqual(args, [tokenScript, '--', 'node', 'scripts/linear-cli.mjs', 'get-issue', 'JUL-360']);
  for (const key of linearFields) {
    assert.equal(options.env[key], f.keys[key]);
  }
  assert.deepEqual(Object.keys(options.env).filter(key => key.startsWith('LINEAR_')).sort(), [...linearFields].sort());
  assert.equal(options.env.COMMANDCODE_API_KEY, undefined);
  assert.equal(options.env.SENTRY_AUTH_TOKEN, undefined);
  assert.equal(options.env.GITHUB_APP_PRIVATE_KEY, undefined);
});

test('both routes strip inherited authentication overrides and secret references', t => {
  const f = fixture(t);
  f.options.environment = {
    PATH: '/usr/bin',
    KEEP: 'ordinary',
    OP_SERVICE_ACCOUNT_TOKEN: 'override',
    OP_CONNECT_HOST: 'bad-host',
    OP_CONNECT_TOKEN: 'bad-token',
    OP_SESSION: 'bad-session',
    OP_CACHE: 'true',
    LINEAR_API_KEY: 'revoked',
    LINEAR_CLIENT_ID: 'override',
    LINEAR_CLIENT_SECRET: 'override',
    LINEAR_OAUTH_SCOPE: 'override',
    CMD_API_KEY: 'override',
    COMMANDCODE_API_KEY: 'override',
    SENTRY_AUTH_TOKEN: 'override',
    AXIOM_TOKEN: 'override',
    GITHUB_APP_PRIVATE_KEY: 'override',
    OTHER_SECRET: 'op://unrelated/item/field',
  };
  for (const prefix of [[], ['--linear', '--']]) {
    assert.equal(runAgentsCommand([...prefix, 'node', 'task.mjs'], f.options), 0);
    const env = f.calls.at(-1)!.options.env;
    assert.equal(env.KEEP, 'ordinary');
    for (const key of ['OP_SERVICE_ACCOUNT_TOKEN', 'OP_CONNECT_HOST', 'OP_CONNECT_TOKEN', 'OP_SESSION', 'LINEAR_API_KEY', 'OTHER_SECRET']) {
      assert.equal(env[key], undefined);
    }
    assert.equal(env.LINEAR_CLIENT_SECRET, f.keys.LINEAR_CLIENT_SECRET);
  }
});

test('literal argv and exit status survive the child route', t => {
  const f = fixture(t, { status: 23 });
  const argv = ['node', 'a script.mjs', '$(touch forbidden)', '; rm -rf /', '--linear'];
  assert.equal(runAgentsCommand(['--linear', '--', ...argv], f.options), 23);
  assert.deepEqual(f.calls.at(-1)!.args.slice(2), argv);
  assert.equal(f.calls.at(-1)!.command, process.execPath);
});

test('spawn errors are sanitized and never retried', t => {
  const f = fixture(t, { error: new Error('sensitive token'), status: null });
  assert.equal(runAgentsCommand(['--linear', '--', 'node', 'task.mjs'], f.options), 1);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.errors, ['provider unavailable']);
});

test('a signalled process fails instead of reporting success', t => {
  const f = fixture(t, { status: null, signal: 'SIGTERM' });
  assert.equal(runAgentsCommand(['node', 'task.mjs'], f.options), 1);
  assert.equal(f.calls.length, 1);
});

for (const [name, change] of [
  ['readable keys file', f => chmodSync(f.keysPath, 0o644)],
  ['accessible directory', f => chmodSync(f.directory, 0o755)],
  ['empty keys file', f => writeFileSync(f.keysPath, '  \n', { mode: 0o600 })],
  ['invalid JSON keys file', f => writeFileSync(f.keysPath, '{not json', { mode: 0o600 })],
  ['missing required key', f => {
    const partial = { ...f.keys };
    delete partial.LINEAR_CLIENT_SECRET;
    writeFileSync(f.keysPath, JSON.stringify(partial), { mode: 0o600 });
  }],
  ['unresolved op reference', f => {
    writeFileSync(f.keysPath, JSON.stringify({ ...f.keys, LINEAR_CLIENT_SECRET: 'op://vault/item/field' }), { mode: 0o600 });
  }],
  ['missing keys file', f => rmSync(f.keysPath)],
] as Array<[string, (f: ReturnType<typeof fixture>) => void]>) {
  test(`${name} refuses before any child call`, t => {
    const f = fixture(t);
    change(f);
    assert.equal(runAgentsCommand(['--linear', '--', 'node', 'task.mjs'], f.options), 1);
    assert.equal(f.calls.length, 0);
    assert.deepEqual(f.errors, ['provider unavailable']);
  });
}

test('missing commands and invalid arguments refuse without spawning a child', t => {
  const f = fixture(t);
  for (const argv of [[], ['--linear'], ['--linear', '--'], ['--'], ['--linear', '--', ''], ['node', null as unknown as string]]) {
    assert.equal(runAgentsCommand(argv, f.options), 1);
  }
  assert.equal(f.calls.length, 0);
  assert.ok(f.errors.every(error => error === 'provider unavailable'));
});

test('refresh command reads 1Password once and writes the protected keys file through this script', t => {
  const f = fixture(t);
  assert.equal(refreshAgentsKeys(f.options), 0);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].command, 'op');
  assert.deepEqual(f.calls[0].args, [
    'run',
    '--env-file',
    referencesPath,
    '--',
    process.execPath,
    agentsScript,
    '--write-keys-from-env',
    f.keysPath,
  ]);
  assert.equal(f.calls[0].options.env.OP_SERVICE_ACCOUNT_TOKEN, 'offline-service-account-token');
  assert.equal(f.calls[0].options.env.OP_CACHE, 'false');
  assert.equal(f.calls[0].options.env.OP_BIOMETRIC_UNLOCK_ENABLED, 'false');
});

test('refresh refuses bad service-account-token permissions without calling op', t => {
  const f = fixture(t);
  chmodSync(f.tokenPath, 0o644);
  assert.equal(refreshAgentsKeys(f.options), 1);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.errors, ['provider unavailable']);
});

test('writeKeysFromEnv writes exact expected keys with mode 0600 including multi-line PEM values', t => {
  const f = fixture(t);
  rmSync(f.keysPath);
  const status = writeKeysFromEnv({
    keysPath: f.keysPath,
    environment: { ...f.keys, UNRELATED_VAR: 'ignored' },
  });
  assert.equal(status, 0);
  assert.equal(statSync(f.keysPath).mode & 0o777, 0o600);
  const written = JSON.parse(readFileSync(f.keysPath, 'utf8')) as Record<string, string>;
  assert.deepEqual(Object.keys(written).sort(), [...expectedKeys].sort());
  assert.equal(written.GITHUB_APP_PRIVATE_KEY, f.keys.GITHUB_APP_PRIVATE_KEY);
  assert.equal(written.UNRELATED_VAR, undefined);
});

test('writeKeysFromEnv refuses missing or unresolved keys without replacing an existing keys file', t => {
  const f = fixture(t);
  const before = readFileSync(f.keysPath, 'utf8');
  const incomplete = { ...f.keys };
  delete incomplete.AXIOM_TOKEN;
  assert.equal(writeKeysFromEnv({ keysPath: f.keysPath, environment: incomplete }), 1);
  assert.equal(readFileSync(f.keysPath, 'utf8'), before);
  assert.equal(
    writeKeysFromEnv({ keysPath: f.keysPath, environment: { ...f.keys, AXIOM_TOKEN: 'op://vault/item/field' } }),
    1,
  );
  assert.equal(readFileSync(f.keysPath, 'utf8'), before);
});
