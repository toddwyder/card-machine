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
  unitName,
} from './unit-runner.ts';
import {
  decideVerdict,
  publishVerdict,
  type VerdictInput,
} from './verdict.ts';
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
  /** Optional path to a Linear token, used by post_ketchup. */
  linearTokenPath?: string;
  /** Optional path to the verifier app's private key, used by publish_verdict. */
  verifierKeyPath?: string;
}

export interface RunToolDeps {
  startUnit: typeof startUnit;
  stopUnit: typeof stopUnit;
  probeUnit: typeof probeUnit;
  publish: typeof publishVerdict;
  fetchImpl: typeof fetch;
  now: () => Date;
}

const defaultDeps: RunToolDeps = {
  startUnit,
  stopUnit,
  probeUnit,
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

function commandFor(config: RunToolsConfig, role: 'root' | 'owner' | 'verifier', configPath: string): string[] {
  if (config.hostCommand && config.hostCommand.length > 0) return [...config.hostCommand, role, configPath];
  return ['node', '--experimental-strip-types', 'machine/agent-host.ts', '--role', role, '--config', configPath];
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
      const settings = settingsForUnit(config.runDirectory, unit, [config.models[role]]);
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
        holdPath: join(config.runDirectory, 'hold'),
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
          let posted = false;
          if (config.linearTokenPath && typeof input.issueId === 'string' && input.issueId.length > 0) {
            const token = readText(config.linearTokenPath).trim();
            if (token.length > 0) {
              const response = await deps.fetchImpl('https://api.linear.app/graphql', {
                method: 'POST',
                headers: { Authorization: token, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  query: 'mutation Comment($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body: $body }) { success } }',
                  variables: { issueId: input.issueId, body: message },
                }),
              });
              posted = response.ok;
            }
          }
          return { posted, message };
        });
      },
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
