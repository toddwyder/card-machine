// The typed tools Root may call, served over an MCP socket owned by card-machine.
//
// Root runs as card-root and deliberately has no shell, filesystem write, environment or merge
// tool. Everything with a side effect goes through this file, which runs as card-machine and is
// the only writer of a run's trail, countersigns and host configs. Every tool is deduplicated on
// the forwarded Mastra tool-call id plus a domain key, so a recovered durable run that re-issues a
// tool call gets the first result instead of a second owner or a second verdict.

import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpRequest } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MCPServer } from '@mastra/mcp';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import {
  probeUnit,
  settingsForUnit,
  settingsHash,
  startUnit,
  stopUnit,
  runUnit,
  unitName,
} from './unit-runner.ts';
import { proxyTokens } from './proxy-tokens.ts';
import { parseSeatResult } from './gemini-seat.ts';
import {
  decideVerdict,
  publishVerdict,
  type VerdictInput,
} from './verdict.ts';
import { providerOf, readRoleModel, TEXT_ONLY_ROLES } from './models.ts';
import type { AppCredentials } from './github-app-identity.ts';

export const RUN_TOOLS_SERVER_NAME = 'run-tools';
export const DEFAULT_SOCKET_NAME = 'run-tools.sock';

export interface ModelLines {
  root: string;
  owner: string;
  verifier: string;
}

export interface RunToolsConfig {
  runId: string;
  /** The root agent's id, used as the caller identity the verdict gate checks. */
  rootAgentId: string;
  runDirectory: string;
  clonePath: string;
  dependenciesPath: string;
  /** The generated settings directory every unit reads; its custom provider is the loopback proxy. */
  settingsDirectory: string;
  models: ModelLines;
  /** Absolute path of the read-only pstack models file Root may inspect. */
  pstackFile: string;
  /** Repos Root may read pull requests from. */
  repos: string[];
  socketPath: string;
  hostCommand?: string[];
  /**
   * Where the model route answers, when this server is not the proxy that owns the tokens.
   *
   * A unit's settings normally carry a token minted here, and today's proxy would not know it: the
   * tokens live in the proxy's memory. When a run is hosted beside the live proxy, this names that
   * proxy and a token it already holds, so its units reach the running service rather than expecting
   * a copy of it.
   */
  liveProxy?: { url: string; tokenFile: string };
  /** Optional path to a Linear token, used by post_ketchup. */
  linearTokenPath?: string;
  /** Optional path to the verifier app's private key, used by publish_verdict. */
  verifierKeyPath?: string;
  /**
   * How this run reaches Gemini: the `agy` binary, and the relay on Todd's laptop the seat's own
   * traffic leaves through. Absent when the run has no Gemini seat to ask; a seat call then refuses
   * rather than reaching for a model.
   */
  geminiSeat?: {
    agyPath: string;
    proxyUrl: string;
    timeoutMs?: number;
  };
}

export interface RunToolDeps {
  startUnit: typeof startUnit;
  stopUnit: typeof stopUnit;
  probeUnit: typeof probeUnit;
  runUnit: typeof runUnit;
  publish: typeof publishVerdict;
  fetchImpl: typeof fetch;
  now: () => Date;
}

const defaultDeps: RunToolDeps = {
  startUnit,
  stopUnit,
  probeUnit,
  runUnit,
  publish: publishVerdict,
  fetchImpl: fetch,
  now: () => new Date(),
};

export interface RunToolDefinition {
  name: string;
  description: string;
  inputSchema: z.ZodTypeAny;
  run: (input: Record<string, unknown>) => Promise<unknown> | unknown;
}

export interface RunTools {
  definitions: RunToolDefinition[];
  tools: Record<string, ReturnType<typeof createTool>>;
  server: MCPServer;
  readStore: (name: string) => Promise<unknown>;
}

const STORE_FILES: Record<string, string> = {
  trail: 'trail.jsonl',
  decisions: 'decisions.tsv',
  units: 'units.jsonl',
  'owner-events': 'owner-events.jsonl',
  countersigns: 'countersigns.jsonl',
};

function needString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== 'string' || value.length === 0) throw new Error(`"${key}" must be a non-empty string.`);
  return value;
}

function needObject(input: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = input[key];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`"${key}" must be an object.`);
  }
  return value as Record<string, unknown>;
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

function readJsonLines(path: string): unknown[] {
  const rows: unknown[] = [];
  for (const line of readText(path).split('\n')) {
    if (line.trim().length === 0) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      rows.push({ unreadable: line });
    }
  }
  return rows;
}

/**
 * Whether this run already started this exact unit. A recovered durable turn can re-issue a tool
 * call with a fresh Mastra call id, so the ledger key alone cannot see that it is the same start;
 * the unit's own start row can.
 */
export function unitWasStarted(runDirectory: string, unit: string): boolean {
  const rows = readJsonLines(join(runDirectory, 'units.jsonl'));
  return rows.some(row => {
    if (typeof row !== 'object' || row === null) return false;
    const record = row as Record<string, unknown>;
    return record.unit === unit && (record.action === 'started' || record.action === 'restarted');
  });
}

export const GEMINI_RETRY_BASE_MS = 60_000;
export const GEMINI_RETRY_MAX_MS = 15 * 60_000;
/** Root hears about a waiting seat on the first failure, then once an hour. */
export const GEMINI_NOTICE_EVERY_MS = 60 * 60_000;
/** A seat turn is one model call, with the agent stopped well after the seat's own timeout. */
export const GEMINI_SEAT_TIMEOUT_MS = 10 * 60_000;
/** How long the relay on Todd's laptop gets to answer before it counts as away. */
export const GEMINI_RELAY_PROBE_MS = 5_000;

/**
 * The wait before asking a Gemini seat again: one minute, doubling, capped at fifteen, with no
 * limit on attempts. It is only a number: the caller decides when to ask again, so this file
 * holds no timer.
 */
export function geminiRetryDelayMs(attempt: number): number {
  const safe = Math.max(1, Math.floor(attempt));
  return Math.min(GEMINI_RETRY_BASE_MS * 2 ** (safe - 1), GEMINI_RETRY_MAX_MS);
}

/** What makes two questions the same question: an answer is reused for identical text. */
export function geminiBundleKey(bundle: string): string {
  return createHash('sha256').update(bundle).digest('hex');
}

function normalizeSeat(seat: string): string {
  return seat.trim().toLowerCase().replaceAll('_', '-').replaceAll(' ', '-');
}

/** The text-only seats, keyed the way the models file keys them. */
export function geminiSeatRoles(): string[] {
  return TEXT_ONLY_ROLES.map(normalizeSeat);
}

function seatSlug(seat: string): string {
  const allowed = 'abcdefghijklmnopqrstuvwxyz0123456789-';
  let slug = '';
  for (const char of normalizeSeat(seat)) {
    if (allowed.includes(char)) slug += char;
    else if (char === ' ') slug += '-';
  }
  return slug || 'seat';
}

export function geminiSeatStatePath(runDirectory: string, seat: string): string {
  return join(runDirectory, 'agents', 'seat', `${seatSlug(seat)}.json`);
}

/**
 * The unit one seat question runs in. It carries the seat and the turn so two questions asked a
 * moment apart never share a unit name; `--collect` removes it when the turn ends.
 */
export function seatUnitName(runId: string, seat: string, turn: number): string {
  const suffix = `${seatSlug(seat)}-${Math.max(1, Math.floor(turn))}`;
  return unitName(runId, 'seat', suffix.slice(0, 24));
}

/** Where the relay's health answer lives, from the proxy address the seat was given. */
export function relayHealthUrl(proxyUrl: string): string {
  const parsed = new URL(proxyUrl);
  return `${parsed.protocol}//${parsed.host}/health`;
}

/** Why the relay could not be reached, or null when it answered. */
export async function relayAway(fetchImpl: typeof fetch, proxyUrl: string): Promise<string | null> {
  try {
    const response = await fetchImpl(relayHealthUrl(proxyUrl), {
      signal: AbortSignal.timeout(GEMINI_RELAY_PROBE_MS),
    });
    await response.body?.cancel();
    if (response.ok) return null;
    return `it answered ${response.status}`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export interface GeminiSeatState {
  seat: string;
  model: string;
  attempts: number;
  firstFailureAt?: string;
  nextAttemptAt?: string;
  lastNoticeAt?: string;
  /** Answers by bundle key: the same question is never paid for twice. */
  answers: Record<string, unknown>;
  /** How many turns this seat has taken, so each one gets a unit name of its own. */
  turns?: number;
}

export function readGeminiSeatState(path: string, seat: string, model: string): GeminiSeatState {
  const fresh: GeminiSeatState = { seat, model, attempts: 0, answers: {} };
  const text = readText(path);
  if (text.trim().length === 0) return fresh;
  try {
    const parsed = JSON.parse(text) as Partial<GeminiSeatState>;
    return {
      seat,
      // The model the answer belongs to: the one on file, not today's line. They differ only
      // when Todd changed the seat's line, and then the old answers must not be handed out.
      model: typeof parsed.model === 'string' && parsed.model.length > 0 ? parsed.model : model,
      attempts: typeof parsed.attempts === 'number' ? parsed.attempts : 0,
      firstFailureAt: typeof parsed.firstFailureAt === 'string' ? parsed.firstFailureAt : undefined,
      nextAttemptAt: typeof parsed.nextAttemptAt === 'string' ? parsed.nextAttemptAt : undefined,
      lastNoticeAt: typeof parsed.lastNoticeAt === 'string' ? parsed.lastNoticeAt : undefined,
      answers: typeof parsed.answers === 'object' && parsed.answers !== null ? parsed.answers : {},
      ...(typeof parsed.turns === 'number' ? { turns: parsed.turns } : {}),
    };
  } catch {
    return fresh;
  }
}

export function writeGeminiSeatState(path: string, state: GeminiSeatState): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(state, null, 2), { mode: 0o600 });
}

/** The card comment and Root's event say the same thing, in plain words. */
export function geminiWaitNotice(
  seat: string,
  since: string,
  reason: string,
  nextRetryMs: number,
): string {
  const minutes = Math.max(1, Math.round(nextRetryMs / 60_000));
  // Nothing here runs on a timer: the audit cycle Root already has is what comes back to this seat.
  // So the notice says when the seat will answer again if asked, never that a retry is scheduled.
  return `The ${seat} seat is waiting for bertha since ${since}: ${reason}. It will not answer before ${minutes} minute${minutes === 1 ? '' : 's'} have passed, and Root should ask again then; no other model answers in its place.`;
}

export function loadRunToolsConfig(path: string): RunToolsConfig {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<RunToolsConfig>;
  for (const key of [
    'runId',
    'rootAgentId',
    'runDirectory',
    'clonePath',
    'dependenciesPath',
    'settingsDirectory',
    'pstackFile',
    'socketPath',
  ] as const) {
    if (typeof raw[key] !== 'string' || raw[key].length === 0) {
      throw new Error(`Run tools config needs a non-empty "${key}".`);
    }
  }
  if (!Array.isArray(raw.models) && (typeof raw.models !== 'object' || raw.models === null)) {
    throw new Error('Run tools config needs a "models" object.');
  }
  for (const key of ['root', 'owner', 'verifier'] as const) {
    const value = (raw.models as ModelLines)[key];
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`Run tools config needs models.${key}.`);
    }
  }
  if (!Array.isArray(raw.repos) || raw.repos.some(repo => typeof repo !== 'string' || repo.length === 0)) {
    throw new Error('Run tools config needs a "repos" array of repository slugs.');
  }
  return raw as RunToolsConfig;
}

/** The dedupe table: append-only JSONL so a restart replays every completed tool result. */
export class ToolLedger {
  private readonly results = new Map<string, unknown>();
  private readonly pending = new Set<string>();
  private readonly path: string;

  constructor(runDirectory: string) {
    this.path = join(runDirectory, 'agents', 'run-tools.jsonl');
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    for (const row of readJsonLines(this.path)) {
      if (typeof row !== 'object' || row === null) continue;
      const record = row as { key?: unknown; result?: unknown; pending?: unknown };
      if (typeof record.key !== 'string') continue;
      if (record.pending === true) {
        this.pending.add(record.key);
        continue;
      }
      this.pending.delete(record.key);
      this.results.set(record.key, record.result);
    }
  }

  key(toolCallId: string, domainKey: string): string {
    return `${toolCallId}\u0000${domainKey}`;
  }

  get(key: string): { found: boolean; result: unknown } {
    if (!this.results.has(key)) return { found: false, result: undefined };
    return { found: true, result: this.results.get(key) };
  }

  /** True when a previous process reserved this call but died before it recorded a result. */
  isPending(key: string): boolean {
    return this.pending.has(key);
  }

  reserve(key: string): void {
    this.pending.add(key);
    appendFileSync(this.path, `${JSON.stringify({ key, pending: true })}\n`, { mode: 0o600 });
  }

  remember(key: string, result: unknown): void {
    this.results.set(key, result);
    this.pending.delete(key);
    appendFileSync(this.path, `${JSON.stringify({ key, result })}\n`, { mode: 0o600 });
  }
}

function appendJsonLine(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, `${JSON.stringify(value)}\n`, { mode: 0o600 });
}

function isInside(path: string, directory: string): boolean {
  const root = directory.endsWith('/') ? directory : `${directory}/`;
  return path === directory || path.startsWith(root);
}

/** The host script beside this one. A started unit has no working directory, so the path is absolute. */
const HOST_SCRIPT = fileURLToPath(new URL('./agent-host.ts', import.meta.url));

/** The seat script beside this one, for the same reason: the clone is the card's repo, not this one. */
const SEAT_SCRIPT = fileURLToPath(new URL('./gemini-seat.ts', import.meta.url));

function commandFor(config: RunToolsConfig, role: 'root' | 'owner' | 'verifier', configPath: string): string[] {
  if (config.hostCommand && config.hostCommand.length > 0) return [...config.hostCommand, role, configPath];
  return ['node', '--experimental-strip-types', HOST_SCRIPT, '--role', role, '--config', configPath];
}

function hostConfigPath(config: RunToolsConfig, unit: string): string {
  return join(config.runDirectory, 'agents', unit, 'host-config.json');
}

function writeHostConfig(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(value, null, 2), { mode: 0o600 });
}

export function createRunTools(
  config: RunToolsConfig,
  overrides: Partial<RunToolDeps> = {},
): RunTools {
  const deps: RunToolDeps = { ...defaultDeps, ...overrides };
  const ledger = new ToolLedger(config.runDirectory);
  // A run hosted beside the live proxy hands its units the operator's own token, read once here: the
  // proxy already knows that token, and one minted in this process is one it has never seen.
  const liveProxy = ((): { url?: string; token?: string } => {
    if (!config.liveProxy) return {};
    const token = readFileSync(config.liveProxy.tokenFile, 'utf8').trim();
    if (token.length === 0) {
      throw new Error(`the live proxy token file is empty: ${config.liveProxy.tokenFile}`);
    }
    return { url: config.liveProxy.url, token };
  })();

  const once = async <T>(
    input: Record<string, unknown>,
    domainKey: string,
    action: () => Promise<T> | T,
    onPending?: () => Promise<T | undefined> | T | undefined,
  ): Promise<T> => {
    const toolCallId = needString(input, 'toolCallId');
    const key = ledger.key(toolCallId, domainKey);
    const existing = ledger.get(key);
    if (existing.found) return existing.result as T;
    if (ledger.isPending(key)) {
      // A previous process died after reserving this call. Let the tool decide whether its side
      // effect already happened before running it again; a start that is already live is not.
      const recovered = onPending ? await onPending() : undefined;
      if (recovered !== undefined) {
        ledger.remember(key, recovered);
        return recovered;
      }
    }
    ledger.reserve(key);
    const result = await action();
    ledger.remember(key, result);
    return result;
  };

  const spawn = async (
    input: Record<string, unknown>,
    role: 'owner' | 'verifier',
    suffix: string,
    lane?: string,
  ): Promise<unknown> => {
    const brief = needString(input, 'brief');
    const unit = unitName(config.runId, role, suffix);
    const domainKey = `${role}:${unit}`;
    return once(input, domainKey, () => {
      // A recovered turn can re-issue this start under a new Mastra call id. The unit's own start
      // row plus a live probe is what proves it already happened.
      if (
        unitWasStarted(config.runDirectory, unit) &&
        deps.probeUnit({ unit, runDirectory: config.runDirectory }).active
      ) {
        return { unit, role, lane: lane ?? null, started: true, recovered: true };
      }
      const settings = settingsForUnit(
        config.runDirectory,
        unit,
        [config.models[role]],
        proxyTokens,
        liveProxy,
      );
      const promptPath = join(config.runDirectory, 'agents', unit, 'prompt.txt');
      const transcriptPath = join(config.runDirectory, 'agents', unit, 'transcript.json');
      const resultPath = join(config.runDirectory, 'agents', unit, 'result.json');
      const hostCwd = join(config.runDirectory, 'agents', unit, 'cwd');
      const sandboxHome = join(config.runDirectory, 'agents', unit, 'home');
      for (const directory of [hostCwd, sandboxHome]) mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(promptPath, brief, { mode: 0o600 });
      const hostConfig = {
        runId: config.runId,
        agentId: unit,
        role,
        lane,
        model: config.models[role],
        clonePath: config.clonePath,
        runDirectory: config.runDirectory,
        hostCwd,
        sandboxHome,
        settingsPath: settings.path,
        settingsSha256: settingsHash(settings.path),
        dependenciesPath: config.dependenciesPath,
        promptPath,
        transcriptPath,
        resultPath,
        holdPath: join(config.runDirectory, 'hold.json'),
        ownerEventsPath: join(config.runDirectory, 'owner-events.jsonl'),
      };
      const path = hostConfigPath(config, unit);
      writeHostConfig(path, hostConfig);
      deps.startUnit({
        role,
        unit,
        command: commandFor(config, role, path),
        home: sandboxHome,
      });
      appendJsonLine(join(config.runDirectory, 'units.jsonl'), {
        at: deps.now().toISOString(),
        unit,
        role,
        lane: lane ?? null,
        action: 'started',
      });
      return { unit, role, lane: lane ?? null, started: true };
    }, () => {
      const probe = deps.probeUnit({ unit, runDirectory: config.runDirectory });
      if (!probe.active) return undefined;
      // The previous process died before it wrote the unit's start row. Write it now: the scorer
      // reads it to know a unit is live, and the replay guard will look for it next time.
      appendJsonLine(join(config.runDirectory, 'units.jsonl'), {
        at: deps.now().toISOString(),
        unit,
        role,
        lane: lane ?? null,
        action: 'started',
        recovered: true,
      });
      return { unit, role, lane: lane ?? null, started: true, recovered: true };
    });
  };

  const postLinearComment = async (issueId: string | undefined, body: string): Promise<boolean> => {
    if (!config.linearTokenPath || typeof issueId !== 'string' || issueId.length === 0) return false;
    const token = readText(config.linearTokenPath).trim();
    if (token.length === 0) return false;
    const response = await deps.fetchImpl('https://api.linear.app/graphql', {
      method: 'POST',
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: 'mutation Comment($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body: $body }) { success } }',
        variables: { issueId, body },
      }),
    });
    return response.ok;
  };

  /**
   * Ask a text-only seat. The seat runs here as card-seat with every tool refused, and only its
   * own traffic leaves through the relay on Todd's laptop. The answer is never replaced by another
   * model: when the relay is away the caller gets `waiting` and the numbers it needs to ask again.
   */
  const askSeat = async (input: Record<string, unknown>): Promise<unknown> => {
    const seatName = needString(input, 'seat');
    const bundle = needString(input, 'bundle');
    const seatRole = seatName.trim().toLowerCase().replaceAll('_', '-').replaceAll(' ', '-');
    if (!geminiSeatRoles().includes(seatRole)) {
      throw new Error(
        `"${seatName}" is not a text-only seat. Gemini may hold ${TEXT_ONLY_ROLES.join(', ')} and no others.`,
      );
    }
    const model = readRoleModel(seatRole, config.pstackFile);
    if (providerOf(model)?.gemini !== true) {
      throw new Error(
        `The ${seatName} seat's line names ${model}, not a Gemini model, and no other model answers in its place.`,
      );
    }
    if (!config.geminiSeat) {
      throw new Error('This run has no route to Gemini, so no seat can be asked.');
    }
    const seatConfig = config.geminiSeat;

    const statePath = geminiSeatStatePath(config.runDirectory, seatRole);
    const state = readGeminiSeatState(statePath, seatRole, model);
    // An answer belongs to the line it was given to. When Todd changes the seat's line, the old
    // answers and the old wait are dropped: the new line may not be the unreachable one, and a
    // stored answer must never be handed out under a different model's name.
    const sameLine = state.model === model;
    const answers = sameLine ? state.answers : {};
    const key = geminiBundleKey(bundle);
    const cached = answers[key];
    if (cached !== undefined) return cached;

    const now = deps.now();
    const dueAt = state.nextAttemptAt === undefined ? 0 : Date.parse(state.nextAttemptAt);
    if (sameLine && dueAt > now.getTime()) {
      return {
        status: 'waiting',
        seat: seatName,
        since: state.firstFailureAt ?? now.toISOString(),
        nextRetryMs: Math.max(0, dueAt - now.getTime()),
        nextRetryAt: state.nextAttemptAt,
      };
    }

    let reason: string | undefined;
    // The number of the turn this ask takes, so the next ask never reuses a unit name.
    let lastTurn = typeof state.turns === 'number' ? state.turns : 0;
    // The relay is on Todd's laptop, so it can be away. Probing it first means an absent laptop
    // costs a second rather than a whole seat turn, and the run keeps every other tool it has.
    const away = await relayAway(deps.fetchImpl, seatConfig.proxyUrl);
    if (away !== null) {
      reason = `the relay on Todd's laptop is not reachable (${away}), so the turn was not started`;
    } else {
      const turn = typeof state.turns === 'number' ? state.turns + 1 : 1;
      lastTurn = turn;
      const unit = seatUnitName(config.runId, seatRole, turn);
      const timeoutMs =
        seatConfig.timeoutMs && seatConfig.timeoutMs > 0 ? seatConfig.timeoutMs : GEMINI_SEAT_TIMEOUT_MS;
      const seatInput = JSON.stringify({
        bundle,
        model,
        agyPath: seatConfig.agyPath,
        proxyUrl: seatConfig.proxyUrl,
        timeoutMs: timeoutMs - 10_000 > 0 ? timeoutMs - 10_000 : timeoutMs,
      });
      let finished: Awaited<ReturnType<typeof runUnit>>;
      try {
        finished = await deps.runUnit({
          role: 'seat',
          unit,
          command: [process.execPath, '--experimental-strip-types', SEAT_SCRIPT],
          input: seatInput,
          maxSeconds: Math.ceil(timeoutMs / 1000) + 20,
        });
      } catch (error) {
        finished = {
          unit,
          status: null,
          stdout: '',
          stderr: error instanceof Error ? error.message : String(error),
          timedOut: false,
        };
      }
      // A hard cap stops the systemd unit itself, which ends the process group; the run tool only
      // reports it. The turn counter still moves on, so the next ask gets a fresh unit name.
      writeGeminiSeatState(statePath, {
        seat: seatRole,
        model,
        attempts: sameLine ? state.attempts : 0,
        ...(sameLine && state.firstFailureAt !== undefined ? { firstFailureAt: state.firstFailureAt } : {}),
        ...(state.nextAttemptAt !== undefined ? { nextAttemptAt: state.nextAttemptAt } : {}),
        ...(state.lastNoticeAt !== undefined ? { lastNoticeAt: state.lastNoticeAt } : {}),
        answers,
        turns: turn,
      });
      const result = parseSeatResult(finished.stdout);
      if (finished.timedOut) {
        reason = `the seat's turn ran past ${Math.round(timeoutMs / 1000)} seconds and was stopped`;
      } else if (result === null) {
        const detail = finished.stderr.trim().split('\n').slice(-1)[0] ?? '';
        reason = `the seat's turn printed no result${detail ? ` (${detail})` : ''}`;
      } else if (result.failed) {
        reason = `the seat's turn failed: ${result.error ?? 'no reason given'}`;
      } else if (result.model !== model || result.modelListed !== true) {
        reason = `the seat answered on ${result.model || 'no model'} instead of ${model}, so the answer is refused`;
      } else if (result.permissionRequests !== result.refusedPermissionRequests) {
        reason = 'the seat could not refuse every permission the agent asked for, so the answer is refused';
      } else if (result.reply.trim().length === 0) {
        reason = 'the seat finished without a reply';
      } else {
        const answer = {
          status: 'answered',
          seat: seatName,
          model,
          modelListed: result.modelListed,
          reply: result.reply,
          toolCalls: result.toolCalls,
          refusedCalls: result.refusedCalls,
          permissionRequests: result.permissionRequests,
          refusedPermissionRequests: result.refusedPermissionRequests,
          workFolder: result.workFolder,
          tookMs: result.tookMs,
          askedAt: now.toISOString(),
        };
        writeGeminiSeatState(statePath, {
          seat: seatRole,
          model,
          attempts: 0,
          answers: { ...answers, [key]: answer },
          turns: turn,
        });
        return answer;
      }
    }

    const attempts = (sameLine ? state.attempts : 0) + 1;
    const retryMs = geminiRetryDelayMs(attempts);
    const firstFailureAt = sameLine ? (state.firstFailureAt ?? now.toISOString()) : now.toISOString();
    const noticeAt = sameLine && state.lastNoticeAt !== undefined ? Date.parse(state.lastNoticeAt) : 0;
    const noticeDue = now.getTime() - noticeAt >= GEMINI_NOTICE_EVERY_MS;
    const nextRetryAt = new Date(now.getTime() + retryMs).toISOString();
    writeGeminiSeatState(statePath, {
      seat: seatRole,
      model,
      attempts,
      firstFailureAt,
      nextAttemptAt: nextRetryAt,
      lastNoticeAt: noticeDue ? now.toISOString() : state.lastNoticeAt,
      answers,
      ...(lastTurn > 0 ? { turns: lastTurn } : {}),
    });
    if (noticeDue) {
      // Root's signals read the owner events file, so a wait reaches Root without a timer.
      appendJsonLine(join(config.runDirectory, 'owner-events.jsonl'), {
        at: now.toISOString(),
        from: 'gemini-seat',
        kind: 'waiting',
        seat: seatName,
        since: firstFailureAt,
        reason,
      });
      // A card comment that cannot be posted must not turn a wait into a thrown tool call: the
      // seat has already recorded the wait and Root can still see it in the owner events.
      try {
        await postLinearComment(
          typeof input.issueId === 'string' ? input.issueId : undefined,
          geminiWaitNotice(seatName, firstFailureAt, reason ?? 'the relay is away', retryMs),
        );
      } catch {
        // The wait itself stands; the card comment is a courtesy.
      }
    }
    return {
      status: 'waiting',
      seat: seatName,
      since: firstFailureAt,
      reason,
      nextRetryMs: retryMs,
      nextRetryAt,
    };
  };

  const definitions: RunToolDefinition[] = [
    {
      name: 'read_pstack_file',
      description: 'Read the pstack models file. This is the only file Root may read directly.',
      inputSchema: z.object({ toolCallId: z.string(), path: z.string() }),
      run: input => {
        const path = needString(input, 'path');
        if (path !== config.pstackFile) throw new Error('Root may only read the pstack models file.');
        return { path, text: readFileSync(path, 'utf8') };
      },
    },
    {
      name: 'read_run_store',
      description: 'Read one of this run’s records: trail, decisions, units, owner-events or countersigns.',
      inputSchema: z.object({
        toolCallId: z.string(),
        name: z.enum(['trail', 'decisions', 'units', 'owner-events', 'countersigns']),
      }),
      run: input => {
        const name = needString(input, 'name');
        const file = STORE_FILES[name];
        if (!file) throw new Error(`"${name}" is not a run record.`);
        const path = join(config.runDirectory, file);
        if (!isInside(path, config.runDirectory)) throw new Error('That record is outside the run.');
        return { name, path, rows: readJsonLines(path) };
      },
    },
    {
      name: 'append_root_trail',
      description: 'Append one entry to the run trail. Root cannot edit or remove earlier entries.',
      inputSchema: z.object({ toolCallId: z.string(), entry: z.record(z.string(), z.unknown()) }),
      run: input =>
        once(input, `trail:${createHash('sha256').update(JSON.stringify(input.entry)).digest('hex')}`, () => {
          const entry = needObject(input, 'entry');
          const row = { at: deps.now().toISOString(), actor: config.rootAgentId, entry };
          appendJsonLine(join(config.runDirectory, 'trail.jsonl'), row);
          return { appended: true, row };
        }),
    },
    {
      name: 'record_countersign',
      description: 'Record Root’s countersign for one piece of an owner’s work.',
      inputSchema: z.object({
        toolCallId: z.string(),
        work: z.string(),
        verdict: z.enum(['approved', 'refused']),
        notes: z.string().optional(),
      }),
      run: input => {
        const work = needString(input, 'work');
        return once(input, `countersign:${work}`, () => {
          const row = {
            at: deps.now().toISOString(),
            work,
            verdict: needString(input, 'verdict'),
            notes: typeof input.notes === 'string' ? input.notes : '',
            actor: config.rootAgentId,
          };
          appendJsonLine(join(config.runDirectory, 'countersigns.jsonl'), row);
          return { recorded: true, row };
        });
      },
    },
    {
      name: 'read_github_pr',
      description: 'Read a pull request’s state and head from GitHub. Root cannot mutate it.',
      inputSchema: z.object({
        toolCallId: z.string(),
        repo: z.string(),
        number: z.number().int().positive(),
      }),
      run: async input => {
        const repo = needString(input, 'repo');
        if (!config.repos.includes(repo)) throw new Error(`"${repo}" is not a repository this machine manages.`);
        const number = input.number;
        if (typeof number !== 'number' || !Number.isInteger(number) || number < 1) {
          throw new Error('"number" must be a positive pull request number.');
        }
        const response = await deps.fetchImpl(`https://api.github.com/repos/toddwyder/${repo}/pulls/${number}`, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'card-machine-run-tools' },
        });
        if (!response.ok) throw new Error(`GitHub returned ${response.status} for ${repo}#${number}.`);
        const body = (await response.json()) as Record<string, unknown>;
        return {
          repo,
          number,
          state: body.state,
          draft: body.draft,
          headSha: (body.head as Record<string, unknown> | undefined)?.sha,
          baseRef: (body.base as Record<string, unknown> | undefined)?.ref,
          htmlUrl: body.html_url,
          mergeableState: body.mergeable_state,
        };
      },
    },
    {
      name: 'spawn_owner',
      description: 'Start one isolated owner unit with a brief. The same call twice starts exactly one owner.',
      inputSchema: z.object({ toolCallId: z.string(), brief: z.string(), suffix: z.string().optional() }),
      run: input => {
        const suffix = typeof input.suffix === 'string' && input.suffix.length > 0 ? input.suffix : '1';
        return spawn(input, 'owner', suffix);
      },
    },
    {
      name: 'spawn_verifier_lane',
      description: 'Start one verifier lane (gates, live, diff-audit) for the head being judged.',
      inputSchema: z.object({
        toolCallId: z.string(),
        lane: z.enum(['gates', 'live', 'diff-audit']),
        headSha: z.string(),
        brief: z.string(),
      }),
      run: input => {
        const lane = needString(input, 'lane');
        return spawn(input, 'verifier', `${lane}-${needString(input, 'headSha').slice(0, 8)}`, lane);
      },
    },
    {
      name: 'signal_owner',
      description: 'Send a message to this run’s owners through the owner-events record.',
      inputSchema: z.object({ toolCallId: z.string(), message: z.string(), unit: z.string().optional() }),
      run: input => {
        const message = needString(input, 'message');
        return once(input, `signal:${message}`, () => {
          const unit = typeof input.unit === 'string' ? input.unit : null;
          const row = { at: deps.now().toISOString(), from: config.rootAgentId, unit, message };
          appendJsonLine(join(config.runDirectory, 'owner-events.jsonl'), row);
          return { signalled: true, row };
        });
      },
    },
    {
      name: 'probe_agent',
      description: 'Probe one unit by its real side effects: systemd state, state database, decisions and head.',
      inputSchema: z.object({ toolCallId: z.string(), unit: z.string() }),
      run: input => {
        const unit = needString(input, 'unit');
        if (!unit.startsWith(`card-${config.runId}-`)) throw new Error('That unit is not part of this run.');
        return deps.probeUnit({ unit, runDirectory: config.runDirectory, checkoutPath: config.clonePath });
      },
    },
    {
      name: 'stop_agent',
      description: 'Stop one unit belonging to this run. It cannot stop anything else.',
      inputSchema: z.object({ toolCallId: z.string(), unit: z.string() }),
      run: input =>
        once(input, `stop:${needString(input, 'unit')}`, () => {
          const unit = needString(input, 'unit');
          if (!unit.startsWith(`card-${config.runId}-`)) throw new Error('That unit is not part of this run.');
          deps.stopUnit(unit);
          appendJsonLine(join(config.runDirectory, 'units.jsonl'), {
            at: deps.now().toISOString(),
            unit,
            action: 'stopped',
          });
          return { unit, stopped: true };
        }),
    },
    {
      name: 'publish_verdict',
      description: 'Ask the verdict gate to publish a verdict. The gate decides; Root cannot force a pass.',
      inputSchema: z.object({ toolCallId: z.string(), input: z.record(z.string(), z.unknown()) }),
      run: input => {
        const verdictInput = needObject(input, 'input') as unknown as VerdictInput;
        const work = `${verdictInput.pr?.repo ?? ''}#${verdictInput.pr?.number ?? ''}@${verdictInput.headSha ?? ''}`;
        return once(input, `verdict:${work}`, async () => {
          const decision = decideVerdict(verdictInput);
          let credentials: AppCredentials | undefined;
          if (config.verifierKeyPath && existsSync(config.verifierKeyPath)) {
            credentials = {
              appId: 6003704,
              privateKeyPem: readFileSync(config.verifierKeyPath, 'utf8'),
            };
          }
          const result = await deps.publish({
            decision,
            input: verdictInput,
            credentials,
            fetchImpl: deps.fetchImpl,
          });
          return { decision, ...result };
        });
      },
    },
    {
      name: 'post_ketchup',
      description: 'Post a short status comment to the card’s Linear issue and the run trail.',
      inputSchema: z.object({
        toolCallId: z.string(),
        message: z.string(),
        issueId: z.string().optional(),
      }),
      run: input => {
        const message = needString(input, 'message');
        return once(input, `ketchup:${message}`, async () => {
          appendJsonLine(join(config.runDirectory, 'trail.jsonl'), {
            at: deps.now().toISOString(),
            actor: config.rootAgentId,
            entry: { ketchup: message },
          });
          const posted = await postLinearComment(
            typeof input.issueId === 'string' ? input.issueId : undefined,
            message,
          );
          return { posted, message };
        });
      },
    },
    {
      name: 'ask_gemini_seat',
      description:
        'Ask a text-only Gemini seat. The seat runs here on the server with every tool refused, and only its own traffic leaves through the relay on Todd’s laptop. Answers with `waiting` and a retry time when that relay is away; no other model ever answers instead.',
      inputSchema: z.object({
        toolCallId: z.string(),
        seat: z.string(),
        bundle: z.string(),
        issueId: z.string().optional(),
      }),
      run: askSeat,
    },
  ];

  const tools: RunTools['tools'] = {};
  for (const definition of definitions) {
    tools[definition.name] = createTool({
      id: definition.name,
      description: definition.description,
      inputSchema: definition.inputSchema,
      execute: async inputData => definition.run(inputData as Record<string, unknown>),
    });
  }

  return {
    definitions,
    tools,
    server: new MCPServer({
      id: RUN_TOOLS_SERVER_NAME,
      name: RUN_TOOLS_SERVER_NAME,
      version: '1.0.0',
      instructions: 'Typed tools for a card run’s Root. Every call carries the forwarded toolCallId.',
      tools,
    }),
    readStore: async name => definitions.find(definition => definition.name === 'read_run_store')!.run({
      toolCallId: `read:${name}`,
      name,
    }),
  };
}

/** Start the run-tools MCP server on a Unix socket only card-root can open. */
export async function startRunToolsServer(
  config: RunToolsConfig,
  overrides: Partial<RunToolDeps> = {},
): Promise<{ close: () => Promise<void> }> {
  const runTools = createRunTools(config, overrides);
  mkdirSync(dirname(config.socketPath), { recursive: true, mode: 0o750 });
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    void runTools.server.startHTTP({
      url: new URL(`http://localhost${req.url ?? '/mcp'}`),
      httpPath: '/mcp',
      req,
      res,
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.socketPath, () => resolve());
  });
  // The socket is for the root user's group only; the mode is not guaranteed by listen().
  chmodSync(config.socketPath, 0o660);
  return {
    close: async () => {
      await runTools.server.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

/** A fetch implementation that talks to the MCP server over its Unix socket. */
export function unixSocketFetch(socketPath: string): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const body = init?.body;
    const response = await new Promise<{ status: number; headers: Record<string, string | string[]>; body: Buffer }>(
      (resolve, reject) => {
        const request = httpRequest(
          {
            socketPath,
            path: `${parsed.pathname}${parsed.search}`,
            method: init?.method ?? 'GET',
            headers,
          },
          reply => {
            const chunks: Buffer[] = [];
            reply.on('data', chunk => chunks.push(Buffer.from(chunk)));
            reply.on('end', () =>
              resolve({ status: reply.statusCode ?? 500, headers: reply.headers as Record<string, string | string[]>, body: Buffer.concat(chunks) }),
            );
          },
        );
        request.on('error', reject);
        if (body !== undefined && body !== null) {
          if (typeof body === 'string') request.write(body);
          else if (body instanceof Uint8Array) request.write(body);
          else reject(new Error('The MCP unix-socket fetch only accepts text or byte request bodies.'));
        }
        request.end();
      },
    );
    const responseHeaders = new Headers();
    for (const [key, value] of Object.entries(response.headers)) {
      if (typeof value === 'string') responseHeaders.set(key, value);
      else for (const item of value) responseHeaders.append(key, item);
    }
    return new Response(new Uint8Array(response.body), { status: response.status, headers: responseHeaders });
  }) as typeof fetch;
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return fileURLToPath(import.meta.url) === entry;
}

if (isMain()) {
  const index = process.argv.indexOf('--config');
  const path = index === -1 ? '' : process.argv[index + 1];
  if (!path) {
    console.error('Usage: node machine/run-tools.ts --config <run-tools-config.json>');
    process.exit(1);
  }
  const config = loadRunToolsConfig(path);
  const started = await startRunToolsServer(config);
  const stop = async () => {
    await started.close();
    process.exit(0);
  };
  process.once('SIGTERM', () => void stop());
  process.once('SIGINT', () => void stop());
}
