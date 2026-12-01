// Loads Julia keys from a protected local file (mode 0600 in a 0700 folder owned by the
// running user) and trades the Linear OAuth client pair for a short-lived token.
// 1Password is read only when `--refresh` rewrites that file.
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { runWithSignalForwarding } from './process-group.mjs';
import { scratchDir } from './scratch-dir.mjs';

export const agentsKeysPath = '/home/ubuntu/.config/julia-agents/keys.json';
export const agentsTokenPath = '/home/ubuntu/.config/julia-agents/service-account-token';

const selfPath = fileURLToPath(import.meta.url);
const defaultReferencesPath = fileURLToPath(new URL('./julia-agents.env', import.meta.url));
const tokenScript = fileURLToPath(new URL('./linear-token.mjs', import.meta.url));
const LINEAR_FIELDS = ['LINEAR_CLIENT_ID', 'LINEAR_CLIENT_SECRET', 'LINEAR_OAUTH_SCOPE'] as const;

export type SpawnOptions = {
  env: NodeJS.ProcessEnv;
  stdio: 'inherit';
  timeout: undefined;
};

export type SpawnCallResult = {
  status: number | null;
  signal?: NodeJS.Signals | null;
  error?: Error;
};

export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => SpawnCallResult;

export type RunOptions = {
  keysPath?: string;
  referencesPath?: string;
  environment?: NodeJS.ProcessEnv;
  spawn?: SpawnFn;
};

export type RefreshOptions = {
  tokenPath?: string;
  keysPath?: string;
  referencesPath?: string;
  environment?: NodeJS.ProcessEnv;
  spawn?: SpawnFn;
};

export function readExpectedKeyNames(referencesPath: string = defaultReferencesPath): string[] {
  const names: string[] = [];
  for (const rawLine of readFileSync(referencesPath, 'utf8').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) throw new Error('Invalid reference line');
    const name = line.slice(0, eq).trim();
    if (!name) throw new Error('Empty reference key');
    names.push(name);
  }
  if (!names.length) throw new Error('No keys listed');
  return names;
}

function currentUid(): number {
  if (typeof process.getuid !== 'function') throw new Error('POSIX uid unavailable');
  return process.getuid();
}

function assertProtectedDirectory(dirPath: string): void {
  const directory = statSync(dirPath);
  if (!directory.isDirectory() || directory.uid !== currentUid() || (directory.mode & 0o777) !== 0o700) {
    throw new Error('Directory permissions invalid');
  }
}

function assertProtectedFile(filePath: string): void {
  assertProtectedDirectory(dirname(filePath));
  const file = statSync(filePath);
  if (!file.isFile() || file.uid !== currentUid() || (file.mode & 0o777) !== 0o600) {
    throw new Error('File permissions invalid');
  }
}

function scrubEnvironment(environment: NodeJS.ProcessEnv, keyNames: readonly string[]): NodeJS.ProcessEnv {
  const stripped = new Set<string>(['LINEAR_API_KEY', ...keyNames]);
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) continue;
    if (key.startsWith('OP_') || stripped.has(key) || value.startsWith('op://')) continue;
    clean[key] = value;
  }
  return clean;
}

function readKeysFile(keysPath: string, requiredKeys: readonly string[]): Record<string, string> {
  assertProtectedFile(keysPath);
  const raw = readFileSync(keysPath, 'utf8').trim();
  if (!raw) throw new Error('Keys file empty');
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Keys file must be a JSON object');
  }
  const record = parsed as Record<string, unknown>;
  const loaded: Record<string, string> = {};
  for (const key of requiredKeys) {
    const value = record[key];
    if (typeof value !== 'string' || !value || value.startsWith('op://')) {
      throw new Error(`Missing or invalid key: ${key}`);
    }
    loaded[key] = value;
  }
  return loaded;
}

function prepareAgentsInvocation(
  argv: string[],
  { keysPath = agentsKeysPath, referencesPath = defaultReferencesPath, environment = process.env }: RunOptions = {},
): { command: string; args: string[]; options: SpawnOptions } {
  if (!Array.isArray(argv)) throw new Error('Invalid argv');
  let args = argv;
  const linearOnly = args[0] === '--linear';
  if (linearOnly) args = args.slice(1);
  if (args[0] === '--') args = args.slice(1);
  if (!args.length || args.some(s => typeof s !== 'string' || !s)) throw new Error('Missing command');

  const expectedKeys = readExpectedKeyNames(referencesPath);
  const requiredKeys: readonly string[] = linearOnly ? LINEAR_FIELDS : expectedKeys;
  const loadedKeys = readKeysFile(keysPath, requiredKeys);

  const env = scrubEnvironment(environment, expectedKeys);
  mkdirSync(scratchDir, { recursive: true });
  Object.assign(env, { TMPDIR: scratchDir }, loadedKeys);

  return {
    command: process.execPath,
    args: [tokenScript, '--', ...args],
    options: { env, stdio: 'inherit', timeout: undefined },
  };
}

function prepareRefreshInvocation({
  tokenPath = agentsTokenPath,
  keysPath = agentsKeysPath,
  referencesPath = defaultReferencesPath,
  environment = process.env,
}: RefreshOptions = {}): { command: string; args: string[]; options: SpawnOptions } {
  assertProtectedFile(tokenPath);
  assertProtectedDirectory(dirname(keysPath));
  const token = readFileSync(tokenPath, 'utf8').trim();
  if (!token) throw new Error('Empty service account token');

  const expectedKeys = readExpectedKeyNames(referencesPath);
  const env = scrubEnvironment(environment, expectedKeys);
  mkdirSync(scratchDir, { recursive: true });
  Object.assign(env, {
    TMPDIR: scratchDir,
    OP_SERVICE_ACCOUNT_TOKEN: token,
    OP_BIOMETRIC_UNLOCK_ENABLED: 'false',
    OP_CACHE: 'false',
  });

  return {
    command: 'op',
    args: ['run', '--env-file', referencesPath, '--', process.execPath, selfPath, '--write-keys-from-env', keysPath],
    options: { env, stdio: 'inherit', timeout: undefined },
  };
}

export function writeKeysFromEnv({
  keysPath = agentsKeysPath,
  referencesPath = defaultReferencesPath,
  environment = process.env,
}: {
  keysPath?: string;
  referencesPath?: string;
  environment?: NodeJS.ProcessEnv;
} = {}): number {
  let tmpPath: string | undefined;
  try {
    assertProtectedDirectory(dirname(keysPath));
    const expectedKeys = readExpectedKeyNames(referencesPath);
    const entries: Record<string, string> = {};
    for (const key of expectedKeys) {
      const value = environment[key];
      if (typeof value !== 'string' || !value || value.startsWith('op://')) {
        throw new Error(`Missing or invalid key: ${key}`);
      }
      entries[key] = value;
    }
    tmpPath = join(dirname(keysPath), `.keys.tmp.${process.pid}.${Date.now()}`);
    writeFileSync(tmpPath, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, keysPath);
    tmpPath = undefined;
    return 0;
  } catch {
    if (tmpPath) rmSync(tmpPath, { force: true });
    console.error('provider unavailable');
    return 1;
  }
}

export function runAgentsCommand(
  argv: string[],
  { keysPath = agentsKeysPath, referencesPath = defaultReferencesPath, environment = process.env, spawn = spawnSync }: RunOptions = {},
): number {
  try {
    const { command, args, options } = prepareAgentsInvocation(argv, { keysPath, referencesPath, environment });
    const child = spawn(command, args, options);
    if (child.error) throw new Error('Spawn failed');
    return child.status ?? 1;
  } catch {
    console.error('provider unavailable');
    return 1;
  }
}

export async function runAgentsCommandAsync(
  argv: string[],
  { keysPath = agentsKeysPath, referencesPath = defaultReferencesPath, environment = process.env }: RunOptions = {},
): Promise<number> {
  try {
    const { command, args, options } = prepareAgentsInvocation(argv, { keysPath, referencesPath, environment });
    const child = (await runWithSignalForwarding(command, args, options)) as SpawnCallResult;
    if (child.error) throw new Error('Spawn failed');
    return child.status ?? 1;
  } catch {
    console.error('provider unavailable');
    return 1;
  }
}

export function refreshAgentsKeys({
  tokenPath = agentsTokenPath,
  keysPath = agentsKeysPath,
  referencesPath = defaultReferencesPath,
  environment = process.env,
  spawn = spawnSync,
}: RefreshOptions = {}): number {
  try {
    const { command, args, options } = prepareRefreshInvocation({ tokenPath, keysPath, referencesPath, environment });
    const child = spawn(command, args, options);
    if (child.error) throw new Error('Spawn failed');
    return child.status ?? 1;
  } catch {
    console.error('provider unavailable');
    return 1;
  }
}

export async function refreshAgentsKeysAsync({
  tokenPath = agentsTokenPath,
  keysPath = agentsKeysPath,
  referencesPath = defaultReferencesPath,
  environment = process.env,
}: RefreshOptions = {}): Promise<number> {
  try {
    const { command, args, options } = prepareRefreshInvocation({ tokenPath, keysPath, referencesPath, environment });
    const child = (await runWithSignalForwarding(command, args, options)) as SpawnCallResult;
    if (child.error) throw new Error('Spawn failed');
    return child.status ?? 1;
  } catch {
    console.error('provider unavailable');
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === selfPath) {
  const args = process.argv.slice(2);
  if (args[0] === '--refresh' && args.length === 1) {
    process.exitCode = await refreshAgentsKeysAsync();
  } else if (args[0] === '--write-keys-from-env' && args.length === 2 && args[1]) {
    process.exitCode = writeKeysFromEnv({ keysPath: args[1] });
  } else {
    if (args[0] === '--') args.shift();
    process.exitCode = await runAgentsCommandAsync(args);
  }
}
