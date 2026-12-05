#!/usr/bin/env node
// The Gemini seat's runner. It lives on Todd's laptop (bertha), because Google refuses the
// server's location and because Antigravity's sign-in must never leave the laptop.
//
// One small listener, one job at a time, one fresh folder per job, one unmodified `agy` turn.
// Every tool is denied for the turn, the folder is deleted afterwards, and the runner answers
// only a caller that Tailscale's own `whois` names as this server. Nothing retries here: the
// caller gets the reply or a `busy` answer and asks again on its own schedule.
//
// Run it with: node --experimental-strip-types scripts/gemini-runner/run.ts --config <file>

import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface RunnerConfig {
  /** The laptop's own Tailscale address. The listener binds this and nothing else. */
  listenHost: string;
  port: number;
  /** The Antigravity CLI binary. */
  agyPath: string;
  /** Where a job's folder is made. The folder is deleted after the job. */
  jobRoot: string;
  /** Tailscale logins allowed to ask. One: this server's owner. */
  allowedLogins: string[];
  /** Tailscale node names or addresses allowed to ask. One: this server. */
  allowedNodes: string[];
  /** How long one `agy` turn may take before it is killed. */
  timeoutMs: number;
}

export interface Caller {
  login: string;
  node: string;
}

export interface AgyJobResult {
  reply: string;
  /** The model `agy` itself reported in its init event. */
  reportedModel: string | null;
  /** How many tools `agy` offered the turn, kept so a report can show the deny file was read. */
  toolCount: number | null;
  exitStatus: number;
  /** True when the turn did not finish: a failed status, a non-zero exit, an empty reply, or no run. */
  failed: boolean;
  error: string;
  /** True when the session settings file held exactly the deny-every-tool settings. */
  settingsDenyAll: boolean;
  /** True when the job folder was gone after the turn. */
  jobFolderRemoved: boolean;
}

export interface RunnerDeps {
  whois: (address: string) => Promise<Caller | null>;
  runJob: (job: { model: string; bundle: string }) => Promise<AgyJobResult>;
  now: () => Date;
}

const DENY_EVERY_TOOL = { permissions: { allow: [], deny: ['*', '*(*)'] } };

/** A seat's bundle is a prompt, not a file: two million characters is already far past any of them. */
export const MAX_BODY_CHARS = 2_000_000;

export function readRunnerConfig(path: string): RunnerConfig {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<RunnerConfig>;
  for (const key of ['listenHost', 'agyPath', 'jobRoot'] as const) {
    if (typeof raw[key] !== 'string' || raw[key].length === 0) {
      throw new Error(`Runner config needs a non-empty "${key}".`);
    }
  }
  if (typeof raw.port !== 'number' || raw.port <= 0) throw new Error('Runner config needs a "port".');
  if (!Array.isArray(raw.allowedLogins) || raw.allowedLogins.length === 0) {
    throw new Error('Runner config needs "allowedLogins".');
  }
  if (!Array.isArray(raw.allowedNodes) || raw.allowedNodes.length === 0) {
    throw new Error('Runner config needs "allowedNodes".');
  }
  // A turn with no bound could hold the one seat forever; zero means "use the default", not "wait".
  const timeoutMs = typeof raw.timeoutMs === 'number' && raw.timeoutMs > 0 ? raw.timeoutMs : 600_000;
  return { ...(raw as RunnerConfig), timeoutMs };
}

/** The session-only settings that deny every Antigravity tool. `agy` refuses any unknown key. */
export function denyEveryToolSettings(): typeof DENY_EVERY_TOOL {
  return DENY_EVERY_TOOL;
}

/** The turn `agy` runs: one text message, no tools, no prompt of its own. */
export function bundleLine(bundle: string): string {
  return `${JSON.stringify({
    event: 'user',
    message: { role: 'user', content: [{ type: 'text', text: bundle }] },
  })}\n`;
}

export function agyArguments(model: string, settingsPath: string): string[] {
  return [
    '--model',
    model,
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--settings',
    settingsPath,
    '--print=',
  ];
}

export interface ParsedAgyStream {
  reportedModel: string | null;
  toolCount: number | null;
  reply: string;
  failed: boolean;
  error: string;
}

/** Read `agy`'s stream-json: the init event reports the model and tool list, the result the reply. */
export function parseAgyStream(text: string): ParsedAgyStream {
  let reportedModel: string | null = null;
  let toolCount: number | null = null;
  let reply = '';
  let failed = false;
  let error = '';
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof event !== 'object' || event === null) continue;
    const record = event as {
      event?: unknown;
      init?: { model?: unknown; tools?: unknown };
      result?: { status?: unknown; response?: unknown; error?: unknown };
    };
    if (record.event === 'init' && record.init) {
      if (typeof record.init.model === 'string') reportedModel = record.init.model;
      if (Array.isArray(record.init.tools)) toolCount = record.init.tools.length;
      continue;
    }
    if (record.event === 'result' && record.result) {
      if (typeof record.result.response === 'string') reply = record.result.response;
      if (typeof record.result.status === 'string' && record.result.status !== 'SUCCESS') failed = true;
      if (typeof record.result.error === 'string') error = record.result.error;
    }
  }
  return { reportedModel, toolCount, reply, failed, error };
}

export function callerAllowed(config: RunnerConfig, caller: Caller | null): boolean {
  if (!caller) return false;
  return config.allowedLogins.includes(caller.login) && config.allowedNodes.includes(caller.node);
}

/** `tailscale whois --json` names the login and node behind one Tailscale address. */
export function callerFromWhois(json: string): Caller | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  const record = parsed as { User?: { LoginName?: unknown }; Node?: { Name?: unknown; ComputedName?: unknown } };
  const login = typeof record.User?.LoginName === 'string' ? record.User.LoginName : '';
  const node = typeof record.Node?.Name === 'string'
    ? record.Node.Name
    : typeof record.Node?.ComputedName === 'string'
      ? record.Node.ComputedName
      : '';
  if (!login || !node) return null;
  return { login, node };
}

/** A socket address without its port, which is what `whois` takes. */
export function addressWithoutPort(address: string): string {
  const bracketed = address.lastIndexOf(']:');
  if (address.startsWith('[') && bracketed > 0) return address.slice(1, bracketed);
  // A bare IPv6 address is all colons and no port: stripping the last group would be wrong.
  const colons = address.split(':').length - 1;
  if (colons > 1) return address;
  const colon = address.lastIndexOf(':');
  if (colon <= 0) return address;
  return address.slice(0, colon);
}

export interface AskBody {
  seat: string;
  model: string;
  bundle: string;
}

function needString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`"${name}" must be a non-empty string.`);
  return value;
}

export function readAskBody(raw: unknown): AskBody {
  const record = raw as Record<string, unknown> | null;
  if (typeof record !== 'object' || record === null) throw new Error('The request body must be an object.');
  return {
    seat: needString(record.seat, 'seat'),
    model: needString(record.model, 'model'),
    bundle: needString(record.bundle, 'bundle'),
  };
}

/**
 * The runner's request handling, kept free of the socket so a test can call it directly.
 * One job at a time: a second request while `agy` is busy is answered `busy`, never queued.
 */
export function createRunner(config: RunnerConfig, deps: RunnerDeps): {
  /** Who is asking. The socket asks this before it reads a byte of the body. */
  caller: (address: string | undefined) => Promise<Caller | null>;
  ask: (caller: Caller | null, raw: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
} {
  let busy = false;
  return {
    caller: async address => (address ? deps.whois(addressWithoutPort(address)) : null),
    ask: async (caller, raw) => {
      if (!callerAllowed(config, caller)) {
        return { status: 403, body: { status: 'refused', error: 'caller is not this server' } };
      }
      let body: AskBody;
      try {
        body = readAskBody(raw);
      } catch (error) {
        return { status: 400, body: { status: 'bad-request', error: String((error as Error).message) } };
      }
      if (busy) return { status: 429, body: { status: 'busy', seat: body.seat } };
      busy = true;
      const started = deps.now().getTime();
      try {
        const job = await deps.runJob({ model: body.model, bundle: body.bundle });
        const tookMs = deps.now().getTime() - started;
        // A folder left behind is a route problem, not an answer problem: it is said out loud here
        // and judged by the laptop check, and the seat still gets the reply. The runner does not
        // sweep leftovers at startup, because it cannot tell its own from another job's.
        if (!job.jobFolderRemoved) {
          console.warn(`the job folder was left behind after a turn on ${job.reportedModel ?? 'no model'}`);
        }
        if (job.failed) {
          return {
            status: 502,
            body: {
              status: 'error',
              seat: body.seat,
              model: job.reportedModel,
              exitStatus: job.exitStatus,
              error: job.error,
              jobFolderRemoved: job.jobFolderRemoved,
              tookMs,
            },
          };
        }
        return {
          status: 200,
          body: {
            status: 'answered',
            seat: body.seat,
            model: job.reportedModel,
            reply: job.reply,
            exitStatus: job.exitStatus,
            toolCount: job.toolCount,
            settingsDenyAll: job.settingsDenyAll,
            jobFolderRemoved: job.jobFolderRemoved,
            tookMs,
          },
        };
      } finally {
        busy = false;
      }
    },
  };
}

/** Run one `agy` turn in a fresh folder, delete the folder, and report what `agy` said. */
export async function runAgyJob(
  config: RunnerConfig,
  job: { model: string; bundle: string },
): Promise<AgyJobResult> {
  const folder = join(config.jobRoot, `job-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`);
  const settingsPath = join(folder, 'settings.json');
  const denySettings = denyEveryToolSettings();
  let jobFolderRemoved = false;
  let outcome: Omit<AgyJobResult, 'jobFolderRemoved'> | undefined;
  try {
    // The folder is made inside the try so a failed write still reaches the cleanup below.
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(settingsPath, JSON.stringify(denySettings), { mode: 0o600 });
    // Windows ignores the mode above; reading the file back is what proves the turn got the deny file.
    // A read that throws is the same answer as a read that differs: the file is not there as written.
    let settingsDenyAll = false;
    try {
      settingsDenyAll = readFileSync(settingsPath, 'utf8') === JSON.stringify(denySettings);
    } catch {
      settingsDenyAll = false;
    }
    const run = await new Promise<{ output: string; exitStatus: number; spawnError: string }>(resolvePromise => {
      // A turn whose deny file did not survive the write would run every tool, so it never starts.
      if (!settingsDenyAll) {
        resolvePromise({
          output: '',
          exitStatus: 1,
          spawnError: 'the deny-every-tool settings file did not read back as written',
        });
        return;
      }
      const child = spawn(config.agyPath, agyArguments(job.model, settingsPath), {
        cwd: folder,
        // Node's own timeout ends the direct child. The group signal below reaches whatever the
        // turn started, so a grandchild holding the pipes cannot keep this job busy forever.
        timeout: config.timeoutMs,
        killSignal: 'SIGKILL',
        stdio: ['pipe', 'pipe', 'pipe'],
        // A detached child is its own process group, which is what lets the group signal reach
        // every process the turn started. On Windows there is no group signal, so only the child dies.
        detached: process.platform !== 'win32',
      });
      let stdout = '';
      let stderr = '';
      let spawnError = '';
      const finish = (code: number | null): void => {
        resolvePromise({
          output: stdout.length > 0 ? `${stdout}\n${stderr}` : stderr,
          exitStatus: typeof code === 'number' ? code : 1,
          spawnError,
        });
      };
      const endTurn = (): void => {
        try {
          if (process.platform === 'win32' || child.pid === undefined) child.kill('SIGKILL');
          else process.kill(-child.pid, 'SIGKILL');
        } catch {
          // Already gone: `close` carries the exit status.
        }
      };
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', (error: Error) => {
        spawnError = String(error.message);
      });
      // Node raises this signal itself when its timeout starts the kill, so the deadline needs no
      // timer of its own: this is the one place that ends the turn's whole process group.
      child.on('exit', (_code: number | null, signal: string | null) => {
        if (signal === 'SIGKILL') {
          spawnError = spawnError || `agy ran past ${Math.round(config.timeoutMs / 1000)} seconds and was stopped`;
          endTurn();
        }
      });
      child.on('close', finish);
      child.stdin?.write(bundleLine(job.bundle));
      child.stdin?.end();
    });
    const parsed = parseAgyStream(run.output);
    // A killed or crashed turn can leave an init event, no result, and a zero-length reply. That is
    // not an answer, so an empty reply or a non-zero exit counts as a failed turn.
    const empty = parsed.reply.trim().length === 0;
    const failed = parsed.failed || run.spawnError.length > 0 || run.exitStatus !== 0 || empty;
    const error =
      run.spawnError ||
      parsed.error ||
      (parsed.failed
        ? 'agy reported a failed turn'
        : empty
          ? 'agy finished without a reply'
          : run.exitStatus !== 0
            ? `agy exited ${run.exitStatus}`
            : '');
    outcome = {
      reply: parsed.reply,
      reportedModel: parsed.reportedModel,
      toolCount: parsed.toolCount,
      exitStatus: run.exitStatus,
      failed,
      error,
      settingsDenyAll,
    };
  } finally {
    try {
      rmSync(folder, { recursive: true, force: true });
    } catch {
      // A locked folder on Windows is reported as not removed rather than hidden.
    }
    jobFolderRemoved = !existsSync(folder);
  }
  if (!outcome) throw new Error('The agy job ended without an outcome.');
  return { ...outcome, jobFolderRemoved };
}

function whois(address: string): Promise<Caller | null> {
  return new Promise(resolvePromise => {
    execFile('tailscale', ['whois', '--json', address], { timeout: 10_000 }, (error, stdout) => {
      if (error) {
        resolvePromise(null);
        return;
      }
      resolvePromise(callerFromWhois(stdout));
    });
  });
}

export async function startGeminiRunner(
  config: RunnerConfig,
  overrides: Partial<RunnerDeps> = {},
): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const runner = createRunner(config, {
    whois,
    runJob: job => runAgyJob(config, job),
    now: () => new Date(),
    ...overrides,
  });
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const respond = (status: number, body: unknown): void => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if ((req.url ?? '/') !== '/ask') {
      respond(404, { status: 'not-found' });
      return;
    }
    if (req.method !== 'POST') {
      respond(405, { status: 'method-not-allowed' });
      return;
    }
    const address = req.socket.remoteAddress;
    // Who is asking is settled before a byte of the body is buffered or parsed.
    runner.caller(address).then(caller => {
      if (!callerAllowed(config, caller)) {
        respond(403, { status: 'refused', error: 'caller is not this server' });
        req.resume();
        return;
      }
      let raw = '';
      let oversized = false;
      req.on('data', (chunk: Buffer) => {
        if (oversized) return;
        if (raw.length + chunk.length > MAX_BODY_CHARS) {
          oversized = true;
          return;
        }
        raw += chunk.toString('utf8');
      });
      req.on('end', () => {
        if (oversized) {
          respond(413, { status: 'too-large', error: 'the body is larger than a bundle can be' });
          return;
        }
        let body: unknown;
        try {
          body = JSON.parse(raw);
        } catch {
          respond(400, { status: 'bad-request', error: 'the body is not JSON' });
          return;
        }
        runner.ask(caller, body).then(
          answer => respond(answer.status, answer.body),
          error => respond(500, { status: 'error', error: String((error as Error).message) }),
        );
      });
    }, error => respond(500, { status: 'error', error: String((error as Error).message) }));
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(config.port, config.listenHost, () => resolvePromise());
  });
  const bound = server.address();
  const port = bound && typeof bound === 'object' ? bound.port : config.port;
  return {
    url: `http://${config.listenHost}:${port}`,
    close: async () => new Promise<void>(resolvePromise => server.close(() => resolvePromise())),
  };
}

function configPathFromArgv(argv: string[]): string {
  const flag = argv.indexOf('--config');
  const value = flag >= 0 ? argv[flag + 1] : undefined;
  if (!value) throw new Error('Pass --config <path> naming the runner config.');
  return value;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config = readRunnerConfig(configPathFromArgv(process.argv));
  const started = await startGeminiRunner(config);
  console.log(`gemini runner listening on ${started.url}`);
  const shutdown = (): void => {
    void started.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
