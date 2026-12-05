// The Gemini seat: one question, asked of Antigravity, with every tool refused.
//
// Antigravity runs here, on the server, as an Agent Client Protocol agent
// (`agy acp`). Only its network traffic leaves through the relay on Todd's
// laptop, because Google refuses this server's address.
//
// The stock `@mastra/acp` package answers a permission request by taking the
// first option it was offered, which is "allow once". Nothing here relies on
// that: this file builds the ACP client itself, and that client refuses every
// permission, file, terminal and MCP request the agent can make. A seat is a
// reader of text we hand it, not a program with a home directory.
//
// The folder a turn runs in is the unit's, not this file's: `systemd-run` makes it as TMPDIR and
// takes it away when the unit ends. Nothing here creates a folder or deletes one.
//
// Usage: node --experimental-strip-types machine/gemini-seat.ts [--config <file>]
// The config names the bundle, the model line and where `agy` is. With no `--config`, or with
// `--config -`, the config arrives on stdin. The result goes back the same way: one line on stdout
// beginning `SEAT-RESULT `, because a unit running as card-seat cannot write inside the run
// directory the run tools own. The run tools start this as the `card-seat` user, one short lived
// unit per question.

import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { AcpAgent } from '@mastra/acp';
import type { Client } from '@agentclientprotocol/sdk';

/** What the run tools write before starting a seat. */
export interface SeatConfig {
  /** The text the seat is asked about: brief, diff, chosen files, all as text. */
  bundle: string;
  /** The model line from Todd's models file, e.g. `gemini-4-neon-xhigh`. */
  model: string;
  /** Where `agy` is installed. */
  agyPath: string;
  /** The relay on Todd's laptop, as the seat's HTTP proxy. */
  proxyUrl?: string;
  /**
   * The folder the turn runs in. The unit manager makes it, owns it, and takes it away when the
   * unit ends; the seat only works inside it and never removes it. Defaults to `TMPDIR`.
   */
  workFolder?: string;
  /** How long a turn may take. Defaults to five minutes. */
  timeoutMs?: number;
}

/** What the run tools read back. */
export interface SeatResult {
  /** What Antigravity said. */
  reply: string;
  /** The model line the seat was asked for. */
  model: string;
  /** Whether `agy` itself listed that model for the session. */
  modelListed: boolean;
  /** Every model `agy` listed, so a refusal can name them. */
  availableModels: string[];
  /** How many times the agent asked for permission. */
  permissionRequests: number;
  /** How many of those the seat answered with a reject. Always equal. */
  refusedPermissionRequests: number;
  /** How many tool calls the agent announced. */
  toolCalls: number;
  /** Client methods the agent tried and the seat refused outright. */
  refusedCalls: string[];
  /** The folder the turn ran in. The unit manager owns it and removes it when the unit ends. */
  workFolder: string;
  /** Whether the turn counts as an answer at all. */
  failed: boolean;
  error?: string;
  /** How long the turn took, for the route check's baseline. */
  tookMs: number;
}

/** Counters the refusing client keeps, and the seat reports. */
export interface RefusalCounts {
  permissionRequests: number;
  refusedPermissionRequests: number;
  toolCalls: number;
  refusedCalls: string[];
}

export function emptyCounts(): RefusalCounts {
  return { permissionRequests: 0, refusedPermissionRequests: 0, toolCalls: 0, refusedCalls: [] };
}

/** The option to answer with, if any: a reject if the agent offered one. */
export function rejection(options: Array<{ optionId: string; kind?: string }>): { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } {
  const reject = options.find((option) => (option.kind ?? '').startsWith('reject'));
  if (reject) return { outcome: 'selected', optionId: reject.optionId };
  return { outcome: 'cancelled' };
}

/**
 * The one answer both permission routes give. The agent reaches the machine down one of two
 * paths — the client the package builds, and the package's own `onPermissionRequest` hook — and
 * neither may fall through to the package's default, which takes the first option the agent
 * offers (normally "allow once"). Both paths call this, and it counts what it answered, so the
 * report and the card trail count each request once whichever path carried it.
 */
export function answerPermission(
  counts: RefusalCounts,
  options: Array<{ optionId: string; kind?: string }>,
): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } {
  counts.permissionRequests += 1;
  counts.refusedPermissionRequests += 1;
  const answer = rejection(options);
  if (answer.outcome === 'selected') return { outcome: answer };
  return { outcome: { outcome: 'cancelled' } };
}

/**
 * Wrap the package's client so that every request but the streaming of text is
 * refused, and nothing depends on the package's default permission answer.
 */
export function refusingClient(counts: RefusalCounts) {
  const refuse = (what: string): never => {
    counts.refusedCalls.push(what);
    throw new Error(`the Gemini seat may not ${what}`);
  };
  return (defaultClient: Client): Client => ({
    ...defaultClient,
    async sessionUpdate(notification) {
      if (countsAsToolCall(notification.update)) counts.toolCalls += 1;
      return defaultClient.sessionUpdate(notification);
    },
    async requestPermission(request) {
      // This is the live path: the package wraps whatever `createClient` returns in its own
      // `ClientSideConnection`, so this method answers every permission request the agent makes.
      return answerPermission(counts, request.options);
    },
    async readTextFile() {
      return refuse('read a file');
    },
    async writeTextFile() {
      return refuse('write a file');
    },
    async createTerminal() {
      return refuse('start a terminal');
    },
    async terminalOutput() {
      return refuse('read a terminal');
    },
    async waitForTerminalExit() {
      return refuse('wait on a terminal');
    },
    async killTerminal() {
      return refuse('kill a terminal');
    },
    async releaseTerminal() {
      return refuse('use a terminal');
    },
  });
}

/** What the seat tells the agent it can do: no files, no terminal. */
export const SEAT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
} as const;

/** How many tool calls a session update announced. */
export function countsAsToolCall(update: { sessionUpdate?: string }): boolean {
  return update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update';
}

/**
 * Ask Antigravity one question, with everything but the reply refused.
 * Returns a result whatever happens: a turn that did not finish is a failed
 * turn, never an empty answer that looks like one.
 */
export async function runSeatTurn(config: SeatConfig): Promise<SeatResult> {
  const startedAt = Date.now();
  const counts = emptyCounts();
  const timeoutMs = config.timeoutMs && config.timeoutMs > 0 ? config.timeoutMs : 300_000;
  // The folder is the unit's, not the seat's. `systemd-run` makes it as TMPDIR and takes it away
  // when the unit ends, so no code here creates a folder or deletes one.
  const folder = config.workFolder ?? process.env.TMPDIR ?? tmpdir();
  let reply = '';
  let availableModels: string[] = [];
  let failure: string | null = null;

  const env: Record<string, string> = {};
  if (config.proxyUrl) {
    env.HTTPS_PROXY = config.proxyUrl;
    env.HTTP_PROXY = config.proxyUrl;
    env.ALL_PROXY = config.proxyUrl;
  }

  let agent: AcpAgent | null = null;
  try {
    agent = new AcpAgent({
      id: 'gemini-seat',
      description: 'A Gemini seat: text in, text out, no tools',
      command: config.agyPath,
      args: ['acp'],
      cwd: folder,
      env,
      persistSession: false,
      initialize: { clientCapabilities: SEAT_CAPABILITIES },
      createClient: refusingClient(counts),
      // A second lock on the same rule. With `createClient` set, the package never calls this hook
      // (its own client's `requestPermission` is the one that runs), so it is dead code today; it
      // stays so that a future change to how the package builds its client cannot quietly leave
      // the default answer — the first option, usually "allow once" — in place.
      onPermissionRequest: async (request) => answerPermission(counts, request.options),
    });

    availableModels = (await agent.getAvailableModels()).map((model) => String(model.modelId));
    const modelListed = availableModels.includes(config.model);
    if (!modelListed) {
      failure = `agy listed no model called ${config.model}; it offered ${availableModels.join(', ') || 'none'}`;
    } else {
      await agent.setModel(config.model);
      const answer = await agent.generate(config.bundle, { abortSignal: AbortSignal.timeout(timeoutMs) });
      reply = answer.text ?? '';
      if (reply.trim() === '') {
        failure = 'the turn finished without a reply';
      }
    }

    return {
      reply,
      model: config.model,
      modelListed,
      availableModels,
      permissionRequests: counts.permissionRequests,
      refusedPermissionRequests: counts.refusedPermissionRequests,
      toolCalls: counts.toolCalls,
      refusedCalls: counts.refusedCalls,
      workFolder: folder,
      // A refused request is evidence about what the seat tried, not a failed
      // turn by itself: the machine's rule stopped it before anything happened.
      failed: failure !== null,
      ...(failure !== null ? { error: failure } : {}),
      tookMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      reply,
      model: config.model,
      modelListed: availableModels.includes(config.model),
      availableModels,
      permissionRequests: counts.permissionRequests,
      refusedPermissionRequests: counts.refusedPermissionRequests,
      toolCalls: counts.toolCalls,
      refusedCalls: counts.refusedCalls,
      workFolder: folder,
      failed: true,
      error: messageOf(error),
      tookMs: Date.now() - startedAt,
    };
  } finally {
    // `persistSession: false` ends the agent after a prompt, but a turn that
    // stops before one (no such model, a failed start) would leave the process
    // running, so the seat ends it here either way.
    agent?.connection.disconnect();
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The line prefix the run tools look for; anything else on stdout is noise to them. */
export const SEAT_RESULT_MARKER = 'SEAT-RESULT ';

/** Read a config that arrived as text, refusing one that names no bundle or model. */
export function parseSeatConfig(text: string): SeatConfig {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error('the seat config is not JSON');
  }
  const required = (key: string): string => {
    const value = raw[key];
    if (typeof value !== 'string' || value === '') throw new Error(`the seat config names no ${key}`);
    return value;
  };
  const optional = (key: string): string | undefined => {
    const value = raw[key];
    return typeof value === 'string' && value !== '' ? value : undefined;
  };
  const timeout = raw.timeoutMs;
  return {
    bundle: required('bundle'),
    model: required('model'),
    agyPath: required('agyPath'),
    ...(optional('proxyUrl') ? { proxyUrl: optional('proxyUrl') as string } : {}),
    ...(optional('workFolder') ? { workFolder: optional('workFolder') as string } : {}),
    ...(typeof timeout === 'number' && timeout > 0 ? { timeoutMs: timeout } : {}),
  };
}

/** Read a config from a file. */
export function readSeatConfig(path: string): SeatConfig {
  return parseSeatConfig(readFileSync(path, 'utf8'));
}

/** The one line a seat turn returns on stdout. */
export function encodeSeatResult(result: SeatResult): string {
  return `${SEAT_RESULT_MARKER}${JSON.stringify(result)}\n`;
}

/** Read back the last result line in a unit's stdout, or null when it printed none. */
export function parseSeatResult(stdout: string): SeatResult | null {
  const lines = stdout.split('\n').filter(line => line.startsWith(SEAT_RESULT_MARKER));
  const last = lines[lines.length - 1];
  if (last === undefined) return null;
  try {
    return JSON.parse(last.slice(SEAT_RESULT_MARKER.length)) as SeatResult;
  } catch {
    return null;
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString('utf8');
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = args.indexOf('--config');
  let source = '-';
  if (flag !== -1) {
    const named = args[flag + 1];
    if (!named) {
      process.stderr.write('usage: gemini-seat.ts [--config <file>|-]\n');
      process.exitCode = 2;
      return;
    }
    source = named;
  }
  let config: SeatConfig;
  try {
    config = source === '-' ? parseSeatConfig(await readStdin()) : readSeatConfig(source);
  } catch (error) {
    // A bad config still answers in the one shape the caller reads, so a mistyped turn is a
    // reported failure rather than an empty stdout the caller has to interpret.
    const failed: SeatResult = {
      reply: '',
      model: '',
      modelListed: false,
      availableModels: [],
      permissionRequests: 0,
      refusedPermissionRequests: 0,
      toolCalls: 0,
      refusedCalls: [],
      workFolder: '',
      failed: true,
      error: messageOf(error),
      tookMs: 0,
    };
    process.stdout.write(encodeSeatResult(failed));
    process.stderr.write(`${messageOf(error)}\n`);
    process.exitCode = 2;
    return;
  }
  const result = await runSeatTurn(config);
  process.stdout.write(encodeSeatResult(result));
  process.exitCode = result.failed ? 1 : 0;
}

if (process.argv[1] && process.argv[1].endsWith('gemini-seat.ts')) {
  await main();
}
