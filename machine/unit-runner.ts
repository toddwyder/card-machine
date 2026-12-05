// What a run unit needs to reach a model, and nothing more.
//
// The only model route a unit has is the Command Code provider entry pointed at the loopback
// proxy and keyed with a token minted for that unit. The Command Code key itself never enters a
// settings file, an environment variable, or an agent's reach. This module also owns the unit's
// name, its generated settings and hash, the one wrapper that starts and stops it, and the probe
// that tells the run whether it is alive, moving and on the expected head.

import { createHash } from 'node:crypto';
import { spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { proxyTokens, type ProxyTokens, type UnitToken } from './proxy-tokens.ts';

export const PROXY_PROVIDER_NAME = 'CommandCode';
export const DEFAULT_PROXY_URL = 'http://127.0.0.1:4477/v1';
export const UNIT_WRAPPER = '/usr/local/sbin/card-machine-run';

// The SDK rewrites a settings file whose `preferences.previewLines` is not a number, which would
// break the hash taken when the run generated it, so write the SDK's own default here.
export const SDK_PREVIEW_LINES = 2;

export type UnitRole = 'root' | 'owner' | 'verifier' | 'janitor' | 'seat';

export interface ProviderEntry {
  name: string;
  url: string;
  apiKey: string;
  models: string[];
}

export type ModeDefaults = Record<string, string>;

export interface GeneratedSettings {
  customProviders: ProviderEntry[];
  models?: {
    modeDefaults: ModeDefaults;
    observerModelOverride?: string;
    reflectorModelOverride?: string;
  };
  preferences?: { subagentsEnabled: boolean; previewLines: number };
  observability?: { localTracing: boolean };
  initialState?: Record<string, unknown>;
}

export interface SettingsInput {
  token: string;
  proxyUrl?: string;
  models?: string[];
  /** The one role model: every mode, the observer and the reflector use it. */
  roleModel?: string;
  modes?: string[];
  /** Values the controller reads before a thread picks its own. */
  initialState?: Record<string, unknown>;
}

/** The settings a unit reads: one provider, the proxy, the unit's own token. */
export function generatedSettings(input: SettingsInput): GeneratedSettings {
  const settings: GeneratedSettings = {
    customProviders: [
      {
        name: PROXY_PROVIDER_NAME,
        url: input.proxyUrl ?? DEFAULT_PROXY_URL,
        apiKey: input.token,
        models: input.models ?? [],
      },
    ],
    preferences: { subagentsEnabled: true, previewLines: SDK_PREVIEW_LINES },
  };
  if (input.roleModel) {
    const modeDefaults: ModeDefaults = {};
    for (const mode of input.modes ?? ['build', 'plan']) modeDefaults[mode] = input.roleModel;
    settings.models = {
      modeDefaults,
      observerModelOverride: input.roleModel,
      reflectorModelOverride: input.roleModel,
    };
    settings.observability = { localTracing: true };
  }
  if (input.initialState) settings.initialState = input.initialState;
  return settings;
}

/** Writes the settings read-only-ish (`0600`) at `path`, creating its directory. */
export function writeGeneratedSettings(path: string, settings: GeneratedSettings): string {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  return path;
}

/** The SHA-256 of the exact bytes at `path`; the host checks this before it launches a unit. */
export function settingsHash(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** True only when the file is still the one the host generated, byte for byte. */
export function settingsHashMatches(path: string, expected: string): boolean {
  if (!existsSync(path)) return false;
  return settingsHash(path) === expected;
}

export function mintUnitToken(unit: string, tokens: ProxyTokens = proxyTokens, ttlMs?: number): UnitToken {
  return tokens.mint(unit, ttlMs);
}

export function revokeUnitToken(unit: string, tokens: ProxyTokens = proxyTokens): number {
  return tokens.revokeUnit(unit);
}

/** The settings path a unit's agent reads, under the run's own directory. */
export function unitSettingsPath(runDirectory: string, unit: string): string {
  return join(runDirectory, 'agents', unit, 'settings.json');
}

/** Mint a token for `unit`, write its settings, and hand back the path and the token. */
export function settingsForUnit(
  runDirectory: string,
  unit: string,
  models: string[] = [],
  tokens: ProxyTokens = proxyTokens,
): { path: string; token: UnitToken } {
  const token = mintUnitToken(unit, tokens);
  const path = writeGeneratedSettings(unitSettingsPath(runDirectory, unit), generatedSettings({ token: token.token, models }));
  return { path, token };
}

/** `<role> <card-unit>` as the one sudoers wrapper accepts it: `card-` then 6–60 safe characters. */
export function unitName(runId: string, role: UnitRole, suffix?: string): string {
  const name = suffix ? `card-${runId}-${role}-${suffix}` : `card-${runId}-${role}`;
  if (!isUnitName(name)) throw new Error(`"${name}" is not a card unit name.`);
  return name;
}

export function isUnitName(name: string): boolean {
  if (!name.startsWith('card-')) return false;
  if (name.length < 6 || name.length > 60) return false;
  for (const character of name.slice(5)) {
    if (character >= 'a' && character <= 'z') continue;
    if (character >= '0' && character <= '9') continue;
    if (character === '-') continue;
    return false;
  }
  return true;
}

export interface StartUnitInput {
  role: UnitRole;
  unit: string;
  command: string[];
  /** The unit's own HOME, outside every checkout. */
  home?: string;
  /** Extra environment for the wrapper's child. */
  env?: Record<string, string>;
  wrapper?: string;
}

function runWrapper(args: string[], wrapper = UNIT_WRAPPER): SpawnSyncReturns<string> {
  const result = spawnSync(wrapper, args, { encoding: 'utf8', env: process.env });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${wrapper} ${args.join(' ')} failed: ${(result.stderr || result.stdout || '').trim()}`);
  }
  return result;
}

/** Start one unit under its own Unix user through the machine's single sudoers rule. */
export function startUnit(input: StartUnitInput): void {
  if (!isUnitName(input.unit)) throw new Error(`"${input.unit}" is not a card unit name.`);
  if (input.command.length === 0) throw new Error('A unit needs a command.');
  const args = ['start', input.role, input.unit];
  if (input.home) args.push('--home', input.home);
  args.push('--', ...input.command);
  runWrapper(args, input.wrapper);
}

/** Stop only this run's unit; the wrapper refuses a name outside `card-*`. */
export function stopUnit(unit: string, wrapper = UNIT_WRAPPER): void {
  if (!isUnitName(unit)) throw new Error(`"${unit}" is not a card unit name.`);
  runWrapper(['stop', unit], wrapper);
}

export interface RunUnitInput {
  role: UnitRole;
  unit: string;
  command: string[];
  /** Text handed to the unit on stdin. */
  input?: string;
  /** Hard cap, enforced by systemd on the unit itself. */
  maxSeconds?: number;
  wrapper?: string;
}

export interface RunUnitResult {
  unit: string;
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Run one unit to completion and hand back what it printed.
 *
 * The wrapper's `run` action blocks on `systemd-run --wait --pipe`, so the caller gets the unit's
 * whole stdin/stdout exchange with no polling and no timer of our own. It is asynchronous on
 * purpose: a seat turn takes minutes, and blocking this process would stop every other tool call
 * in the run. The cap is the unit's own `RuntimeMaxSec`; the child's `timeout` is only a backstop
 * for a wrapper that is itself stuck.
 */
export function runUnit(input: RunUnitInput): Promise<RunUnitResult> {
  if (!isUnitName(input.unit)) throw new Error(`"${input.unit}" is not a card unit name.`);
  if (input.command.length === 0) throw new Error('A unit needs a command.');
  const wrapper = input.wrapper ?? UNIT_WRAPPER;
  const maxSeconds = input.maxSeconds && input.maxSeconds > 0 ? Math.floor(input.maxSeconds) : 600;
  const args = ['run', input.role, input.unit, '--max-seconds', String(maxSeconds), '--', ...input.command];
  return new Promise<RunUnitResult>((resolve, reject) => {
    const child = spawn(wrapper, args, {
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Over the unit's own cap, so the unit stops itself first and this only covers a stuck wrapper.
      timeout: (maxSeconds + 30) * 1000,
      killSignal: 'SIGKILL',
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    child.stdout.on('data', chunk => out.push(Buffer.from(chunk)));
    child.stderr.on('data', chunk => err.push(Buffer.from(chunk)));
    child.on('error', reject);
    child.on('close', status => {
      if (child.killed) timedOut = true;
      resolve({
        unit: input.unit,
        status,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        timedOut,
      });
    });
    // The wrapper relays this stdin to the unit; a command that reads nothing just ignores it.
    child.stdin.end(input.input ?? '');
  });
}

/** The first whitespace-separated word of a `systemctl` column line. */
function firstWord(line: string): string {
  const trimmed = line.trimStart();
  const end = trimmed.indexOf(' ');
  return end === -1 ? trimmed : trimmed.slice(0, end);
}

/** Units the machine currently knows for one run. */
export function listRunUnits(runId: string, wrapper = UNIT_WRAPPER): string[] {
  const result = runWrapper(['list', `card-${runId}-*`], wrapper);
  const units: string[] = [];
  for (const line of result.stdout.split('\n')) {
    const name = firstWord(line);
    if (name && isUnitName(name)) units.push(name);
  }
  return units;
}

export interface UnitProbe {
  unit: string;
  active: boolean;
  stateDbMtimeMs: number | null;
  decisionsMtimeMs: number | null;
  headSha: string | null;
}

function mtime(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

function readHead(checkoutPath: string): string | null {
  const result = spawnSync('git', ['-C', checkoutPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (result.status !== 0) return null;
  const head = result.stdout.trim();
  return head || null;
}

/** What the run needs to decide whether a unit is alive, moving, and at the head it was given. */
export function probeUnit(input: { unit: string; runDirectory: string; checkoutPath?: string }): UnitProbe {
  const state = spawnSync('systemctl', ['is-active', input.unit], { encoding: 'utf8' });
  return {
    unit: input.unit,
    active: state.stdout.trim() === 'active',
    stateDbMtimeMs: mtime(join(input.runDirectory, 'agents', input.unit, 'state.db')),
    decisionsMtimeMs: mtime(join(input.runDirectory, 'decisions.tsv')),
    headSha: input.checkoutPath ? readHead(input.checkoutPath) : null,
  };
}

export interface UnitAttachment {
  unit: string;
  probe: UnitProbe;
}

/**
 * Find the unit a role already has running in this run, after the host that started it restarted.
 * Starts nothing: no unit, or a unit that is no longer active, means there is nothing to attach to,
 * and two units for one role is a state the run must resolve before it does anything else.
 */
export function reattachUnit(input: {
  runId: string;
  role: UnitRole;
  runDirectory: string;
  checkoutPath?: string;
  list?: (runId: string) => string[];
  probe?: (input: { unit: string; runDirectory: string; checkoutPath?: string }) => UnitProbe;
}): UnitAttachment | null {
  const list = input.list ?? listRunUnits;
  const probe = input.probe ?? probeUnit;
  const prefix = `card-${input.runId}-${input.role}`;
  const matches = list(input.runId).filter((unit) => unit === prefix || unit.startsWith(`${prefix}-`));
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    throw new Error(`Run ${input.runId} has ${matches.length} ${input.role} units: ${matches.join(', ')}.`);
  }
  const found = probe({ unit: matches[0], runDirectory: input.runDirectory, checkoutPath: input.checkoutPath });
  return found.active ? { unit: found.unit, probe: found } : null;
}

/** A card-owner's scoped GitHub token lives in the unit's own directory, mode 0600. */export function ownerTokenPath(runDirectory: string, unit: string): string {
  return join(runDirectory, 'agents', unit, 'github-token');
}

export function refreshOwnerToken(runDirectory: string, unit: string, token: string): string {
  const path = ownerTokenPath(runDirectory, unit);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  return path;
}

/**
 * Hold revokes the token as well as stopping the unit: a stopped unit cannot spend it, and a
 * token GitHub no longer honours cannot push even if the file is read again.
 */
export async function revokeOwnerToken(
  runDirectory: string,
  unit: string,
  options: { apiBase?: string; fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  const path = ownerTokenPath(runDirectory, unit);
  let token = '';
  try {
    token = readFileSync(path, 'utf8').trim();
  } catch {
    return false;
  }
  if (!token) return false;
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(`${options.apiBase ?? 'https://api.github.com'}/installation/token`, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'card-machine',
    },
  });
  if (!response.ok && response.status !== 401) {
    throw new Error(`GitHub would not revoke the owner token: ${response.status}`);
  }
  writeFileSync(path, '', { mode: 0o600 });
  return true;
}
