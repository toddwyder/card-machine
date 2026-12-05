// The durable Root host: the one agent in a card run that may not write code.
//
// Root runs as card-root with its own LibSQLStore and a durable agent. It has no shell, no
// filesystem write, no environment reader and no merge tool. Every side effect goes through the
// MCP tools served by run-tools.ts as card-machine, which deduplicates on the tool call id. A
// recovered run therefore resumes its own turn without starting a second owner or publishing a
// second verdict.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agent } from '@mastra/core/agent';
import { createDurableAgent } from '@mastra/core/agent/durable';
import { createScorer } from '@mastra/core/evals';
import { Mastra } from '@mastra/core/mastra';
import { SignalProvider, type SignalSubscription, type SignalProviderTarget } from '@mastra/core/signals';
import { TaskSignalProvider } from '@mastra/core/signals';
import { createTool } from '@mastra/core/tools';
import { LibSQLStore } from '@mastra/libsql';
import { MCPClient } from '@mastra/mcp';
import { Memory } from '@mastra/memory';
import { resolveModel } from '@mastra/code-sdk/agents/model';
import { z } from 'zod';
import { assertSettingsUnchanged } from './agent-host.ts';
import { probeUnit } from './unit-runner.ts';
import { RUN_TOOLS_SERVER_NAME, unixSocketFetch } from './run-tools.ts';

export const ROOT_AUDIT_CRON = '0 * * * *';
export const ROOT_AUDIT_NAME = 'root-hourly-audit';
export const ROOT_AUDIT_PROMPT =
  'Hourly audit: re-read autopilot-full.md. Check every owner and lane by its real side effects. Signal owners whose trail or head is missing, replace stuck agents, and post ketchup only if something changed. If nothing changed, stay quiet.';

export interface RootHostConfig {
  runId: string;
  agentId: string;
  /** The judgment-and-prose line from the pstack models file. */
  model: string;
  runDirectory: string;
  settingsPath: string;
  settingsSha256: string;
  promptPath: string;
  socketPath: string;
  pstackFile: string;
  holdPath: string;
  ownerEventsPath: string;
  auditCron?: string;
  maxSteps?: number;
}

export function readRootHostConfig(path: string): RootHostConfig {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<RootHostConfig>;
  for (const key of [
    'runId',
    'agentId',
    'model',
    'runDirectory',
    'settingsPath',
    'settingsSha256',
    'promptPath',
    'socketPath',
    'pstackFile',
    'holdPath',
    'ownerEventsPath',
  ] as const) {
    if (typeof raw[key] !== 'string' || raw[key].length === 0) {
      throw new Error(`Root host config needs a non-empty "${key}".`);
    }
  }
  return raw as RootHostConfig;
}

export interface RootProgress {
  /** Work that has not settled and has not been given up on. */
  live: boolean;
  /** Every piece of work is merged, parked at an operator gate, or stopped by an operator. */
  settled: boolean;
}

/** The one thread this run's Root always uses, so a restart resumes instead of starting over. */
export function rootThreadId(runId: string): string {
  return `root-${runId}`;
}

interface AuditSchedule {
  id: string;
  cron?: string;
}

/** The slice of Mastra's schedule service the audit uses; store states it reads and writes. */
export interface AuditSchedules {
  list(filter: { agentId: string; name: string }): Promise<AuditSchedule[]>;
  create(input: {
    agentId: string;
    cron: string;
    prompt: string;
    threadId: string;
    resourceId: string;
    ifIdle: { behavior: 'wake' };
    name: string;
  }): Promise<AuditSchedule>;
  update(id: string, patch: { cron: string }): Promise<unknown>;
}

/**
 * Keep one audit row per run. Boot and `manage_audit_schedule` both go through this, so a restart
 * finds the row it already made instead of adding a second one.
 */
export async function ensureAuditSchedule(
  schedules: AuditSchedules,
  input: { agentId: string; cron: string; prompt: string; threadId: string; resourceId: string },
): Promise<string> {
  const existing = await schedules.list({ agentId: input.agentId, name: ROOT_AUDIT_NAME });
  if (existing.length > 0) {
    if (existing[0].cron !== input.cron) await schedules.update(existing[0].id, { cron: input.cron });
    return existing[0].id;
  }
  const created = await schedules.create({
    agentId: input.agentId,
    cron: input.cron,
    prompt: input.prompt,
    threadId: input.threadId,
    resourceId: input.resourceId,
    ifIdle: { behavior: 'wake' },
    name: ROOT_AUDIT_NAME,
  });
  return created.id;
}

/**
 * Only tools that opt into background execution get a static executor. A proxy tool needs the
 * forwarded Mastra tool-call id, which a cross-process executor never receives, so proxies stay in
 * the foreground and the ledger's reservation row is what makes them crash-safe.
 */
export function backgroundToolEntries<T extends { background?: { enabled?: boolean } }>(
  tools: Record<string, T>,
): Array<[string, T]> {
  return Object.entries(tools).filter(([, tool]) => tool.background?.enabled === true);
}

/**
 * The standing goal's deterministic score. A live run is deliberately 0.5, which halts the goal
 * loop without completing it, so Root never declares victory while an owner is still working.
 */
export function rootGoalScore(progress: RootProgress): number {
  if (progress.live) return 0.5;
  if (progress.settled) return 1;
  return 0;
}

interface UnitsRow {
  unit?: unknown;
  action?: unknown;
}

interface TrailRow {
  entry?: unknown;
}

const SETTLED_STATUSES = ['merged', 'awaiting-operator', 'stopped'];

/** Read the run's records and decide how close the standing goal is to done. */
export function measureProgress(
  runDirectory: string,
  isLive: (unit: string) => boolean = () => true,
): RootProgress {
  let settled = false;
  const trailPath = join(runDirectory, 'trail.jsonl');
  if (existsSync(trailPath)) {
    for (const line of readFileSync(trailPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as TrailRow;
        if (typeof row.entry !== 'object' || row.entry === null) continue;
        const status = (row.entry as Record<string, unknown>).status;
        if (typeof status === 'string' && SETTLED_STATUSES.includes(status)) settled = true;
      } catch {
        // An unreadable row is not a settled card.
      }
    }
  }
  const latest = new Map<string, string>();
  const unitsPath = join(runDirectory, 'units.jsonl');
  if (existsSync(unitsPath)) {
    for (const line of readFileSync(unitsPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as UnitsRow;
        if (typeof row.unit !== 'string' || typeof row.action !== 'string') continue;
        latest.set(row.unit, row.action);
      } catch {
        // Ignore a torn trailing line while another writer appends.
      }
    }
  }
  let live = false;
  for (const [unit, action] of latest) {
    // A unit that finished normally leaves its last row at `started`; only its real state says
    // whether the work is still live, so the host asks probeUnit rather than trusting the row.
    if (action === 'started' && isLive(unit)) live = true;
  }
  return { live, settled };
}

function proxySpecs() {
  return [
    {
      name: 'read_pstack_file',
      description: 'Read the pstack models file. This is the only file Root may read directly.',
      schema: z.object({ path: z.string() }),
    },
    {
      name: 'read_run_store',
      description: 'Read one of this run’s records: trail, decisions, units, owner-events or countersigns.',
      schema: z.object({ name: z.enum(['trail', 'decisions', 'units', 'owner-events', 'countersigns']) }),
    },
    {
      name: 'append_root_trail',
      description: 'Append one entry to the run trail. Root cannot edit or remove earlier entries.',
      schema: z.object({ entry: z.record(z.string(), z.unknown()) }),
    },
    {
      name: 'record_countersign',
      description: 'Record Root’s countersign for one piece of an owner’s work.',
      schema: z.object({
        work: z.string(),
        verdict: z.enum(['approved', 'refused']),
        notes: z.string().optional(),
      }),
    },
    {
      name: 'read_github_pr',
      description: 'Read a pull request’s state and head from GitHub. Root cannot mutate it.',
      schema: z.object({ repo: z.string(), number: z.number().int().positive() }),
    },
    {
      name: 'spawn_owner',
      description: 'Start one isolated owner unit with a brief. The same call twice starts exactly one owner.',
      schema: z.object({ brief: z.string(), suffix: z.string().optional() }),
    },
    {
      name: 'spawn_verifier_lane',
      description: 'Start one verifier lane (gates, live, diff-audit) for the head being judged.',
      schema: z.object({
        lane: z.enum(['gates', 'live', 'diff-audit']),
        headSha: z.string(),
        brief: z.string(),
      }),
    },
    {
      name: 'signal_owner',
      description: 'Send a message to this run’s owners through the owner-events record.',
      schema: z.object({ message: z.string(), unit: z.string().optional() }),
    },
    {
      name: 'probe_agent',
      description: 'Probe one unit by its real side effects: systemd state, state database, decisions and head.',
      schema: z.object({ unit: z.string() }),
    },
    {
      name: 'stop_agent',
      description: 'Stop one unit belonging to this run. It cannot stop anything else.',
      schema: z.object({ unit: z.string() }),
    },
    {
      name: 'publish_verdict',
      description: 'Ask the verdict gate to publish a verdict. The gate decides; Root cannot force a pass.',
      schema: z.object({ input: z.record(z.string(), z.unknown()) }),
    },
    {
      name: 'post_ketchup',
      description: 'Post a short status comment to the card’s Linear issue and the run trail.',
      schema: z.object({ message: z.string(), issueId: z.string().optional() }),
    },
    {
      name: 'ask_gemini_seat',
      description:
        'Ask a text-only seat. It reads text and answers text: every tool, file and terminal request is refused by the machine, and only its own traffic leaves through the relay on Todd’s laptop. Answers `waiting` with a retry time when that relay is away; no other model ever answers instead.',
      schema: z.object({ seat: z.string(), bundle: z.string(), issueId: z.string().optional() }),
    },
  ] as const;
}

/** The id is added on our side and never asked of the model. */
export function withForwardedId(input: Record<string, unknown>, toolCallId: string): Record<string, unknown> {
  return { ...input, toolCallId };
}

type ServerTool = { execute?: (input: unknown, context?: unknown) => unknown };

/** Wrap the MCP-discovered tools so every call carries the outer Mastra tool-call id. */
export function proxyTools(serverTools: Record<string, ServerTool>): Record<string, ReturnType<typeof createTool>> {
  const tools: Record<string, ReturnType<typeof createTool>> = {};
  for (const spec of proxySpecs()) {
    tools[spec.name] = createTool({
      id: spec.name,
      description: spec.description,
      inputSchema: spec.schema,
      execute: async (input, context) => {
        const serverTool = serverTools[spec.name];
        if (!serverTool?.execute) throw new Error(`run-tools did not expose ${spec.name}.`);
        const toolCallId = context?.agent?.toolCallId;
        if (!toolCallId) throw new Error(`${spec.name} needs a tool-call id to deduplicate on.`);
        return serverTool.execute(withForwardedId(input as Record<string, unknown>, toolCallId), context);
      },
    });
  }
  return tools;
}

/**
 * One signal provider over the hold file and owner events. `poll()` is run by the framework's
 * single polling loop; the host owns no timer.
 */
export class RootSignals extends SignalProvider<'card-root-signals'> {
  readonly id = 'card-root-signals' as const;
  readonly pollInterval = 2_000;
  private target: SignalProviderTarget | null = null;
  private holdSeen = false;
  private eventsRead = 0;
  private readonly config: RootHostConfig;
  private readonly onHold: () => Promise<void>;

  constructor(config: RootHostConfig, onHold: () => Promise<void>) {
    super();
    this.config = config;
    this.onHold = onHold;
  }

  watch(target: SignalProviderTarget): void {
    this.target = target;
    this.subscribe({ threadId: target.threadId, resourceId: target.resourceId }, `card-run:${this.config.runId}`);
  }

  async poll(_subscriptions: SignalSubscription[]): Promise<void> {
    if (!this.target) return;
    const hold = this.readHold();
    if (hold && !this.holdSeen) {
      this.holdSeen = true;
      await this.onHold();
      await this.notify(
        {
          source: 'card-root-signals',
          kind: 'hold',
          summary: `Hold: ${hold}`,
          payload: { reason: hold },
        },
        this.target,
      );
      return;
    }
    for (const event of this.readOwnerEvents()) {
      await this.notify(
        {
          source: 'card-root-signals',
          kind: 'owner-event',
          summary: event.summary,
          payload: event.payload,
        },
        this.target,
      );
    }
  }

  private readHold(): string | null {
    try {
      return readFileSync(this.config.holdPath, 'utf8').trim() || 'hold';
    } catch {
      return null;
    }
  }

  private readOwnerEvents(): { summary: string; payload: Record<string, unknown> }[] {
    let text: string;
    try {
      text = readFileSync(this.config.ownerEventsPath, 'utf8');
    } catch {
      return [];
    }
    const lines = text.split('\n');
    const fresh = lines.slice(this.eventsRead);
    this.eventsRead = lines.length;
    const events: { summary: string; payload: Record<string, unknown> }[] = [];
    for (const line of fresh) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as { summary?: string; payload?: Record<string, unknown> };
        events.push({ summary: parsed.summary ?? 'Owner event', payload: parsed.payload ?? {} });
      } catch {
        events.push({ summary: 'Owner event', payload: {} });
      }
    }
    return events;
  }
}

export const ROOT_INSTRUCTIONS = [
  'You are Root for one card run. You decide what happens next; you never write code and never merge.',
  'You have no shell, no arbitrary filesystem tool, no environment reader and no repository write tool.',
  'When code must change, use spawn_owner with a complete brief. Do not restate more than one owner at a time unless you are running verifier lanes.',
  'Read the run with read_run_store. Record decisions with append_root_trail and countersigns with record_countersign.',
  'When an owner reports code-ready, open a swarm: spawn the gates, live and diff-audit verifier lanes in one turn, then publish_verdict. The gate, not you, decides whether it may reach GitHub.',
  'A verdict is only a pass when the gate says so. On a blocking finding, spawn a fresh owner with the findings and the same branch.',
  'Text-only seats run here, as card-seat, with every tool, file and terminal request refused; only their own traffic leaves through the relay on Todd’s laptop. Ask them with ask_gemini_seat. When one answers waiting, say so and ask again on the schedule it returns; never give that seat another model’s answer.',
  'The run is done only when every piece is merged, parked at an operator gate, or stopped by an operator. Never say you are standing by while work is live.',
  'Arm the hourly audit with manage_audit_schedule while delegated work remains, and disarm it when the run settles.',
].join('\n');

export interface RootDeps {
  resolveModel?: typeof resolveModel;
  now?: () => Date;
  probeUnit?: typeof probeUnit;
}

export interface RootThreadStore {
  getThreadById(input: { threadId: string }): Promise<{ id: string } | null>;
  createThread(input: { threadId: string; resourceId: string; title: string }): Promise<{ id: string }>;
  recall(input: { threadId: string; perPage: number }): Promise<{ messages: unknown[] }>;
}

export interface OpenedRootThread {
  thread: { id: string };
  created: boolean;
  hasMessages: boolean;
}

/** One thread per run, reused across restarts, with whether it already holds a turn. */
export async function openRootThread(
  memory: RootThreadStore,
  input: { runId: string; resourceId: string },
): Promise<OpenedRootThread> {
  const threadId = rootThreadId(input.runId);
  const existing = await memory.getThreadById({ threadId });
  const thread =
    existing ??
    (await memory.createThread({
      threadId,
      resourceId: input.resourceId,
      title: `Run ${input.runId}`,
    }));
  const hasMessages =
    existing !== null && (await memory.recall({ threadId: thread.id, perPage: 1 })).messages.length > 0;
  return { thread, created: existing === null, hasMessages };
}

/** A run's first turn opens the prompt; a restart resumes instead, unless the first turn left none. */
export function needsOpeningPrompt(input: { hasMessages: boolean; recovered: number }): boolean {
  return !input.hasMessages && input.recovered === 0;
}

export interface RootRun {
  mastra: Mastra;
  threadId: string;
  stop: () => Promise<void>;
}

export async function startRoot(config: RootHostConfig, deps: RootDeps = {}): Promise<RootRun> {
  process.env.MASTRA_APP_DATA_DIR = dirname(config.settingsPath);
  process.env.MASTRACODE_SIGNALS_SOCKET_ROOT = join(
    tmpdir(),
    `mc-${createHash('sha256').update(config.agentId).digest('hex').slice(0, 12)}`,
  );
  mkdirSync(process.env.MASTRACODE_SIGNALS_SOCKET_ROOT, { recursive: true, mode: 0o700 });
  assertSettingsUnchanged(config.settingsPath, config.settingsSha256);

  const stateDirectory = join(config.runDirectory, 'agents', config.agentId);
  mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
  const storage = new LibSQLStore({ id: `root-${config.runId}`, url: `file:${join(stateDirectory, 'state.db')}` });
  const memory = new Memory({ storage });

  const client = new MCPClient({
    servers: {
      [RUN_TOOLS_SERVER_NAME]: {
        url: new URL('http://localhost/mcp'),
        fetch: unixSocketFetch(config.socketPath),
      },
    },
  });
  const toolsets = await client.listToolsets();
  const serverTools = (toolsets[RUN_TOOLS_SERVER_NAME] ?? {}) as Record<string, ServerTool>;

  const scores = createScorer({
    id: 'root-standing-goal',
    name: 'Root standing goal',
    description: 'Done only when every piece of the card is merged, parked at an operator gate, or stopped.',
  }).generateScore(({ run }) => {
    const progress = measureProgress(config.runDirectory, unit =>
      (deps.probeUnit ?? probeUnit)({ unit, runDirectory: config.runDirectory }).active,
    );
    const value = rootGoalScore(progress);
    void run;
    return value;
  });

  let mastraRef: Mastra | null = null;
  let auditThread = { threadId: '', resourceId: config.agentId };
  const auditCron = config.auditCron ?? ROOT_AUDIT_CRON;
  const scheduleTool = createTool({
    id: 'manage_audit_schedule',
    description: 'Arm or disarm Root’s hourly audit of the owners and lanes. The run’s own thread is used.',
    inputSchema: z.object({
      action: z.enum(['arm', 'disarm']),
      scheduleId: z.string().optional(),
    }),
    execute: async input => {
      if (!mastraRef) throw new Error('The audit schedule is only available once Root is running.');
      if (input.action === 'arm') {
        const scheduleId = await ensureAuditSchedule(mastraRef.schedules, {
          agentId: config.agentId,
          cron: auditCron,
          prompt: ROOT_AUDIT_PROMPT,
          threadId: auditThread.threadId,
          resourceId: auditThread.resourceId,
        });
        return { armed: true, scheduleId, cron: auditCron };
      }
      if (!input.scheduleId) throw new Error('Disarming the audit needs its scheduleId.');
      await mastraRef.schedules.delete(input.scheduleId);
      return { armed: false, scheduleId: input.scheduleId };
    },
    background: { enabled: true, maxRetries: 2 },
  });

  const model = (deps.resolveModel ?? resolveModel)(config.model);
  const rootTools = { ...proxyTools(serverTools), manage_audit_schedule: scheduleTool };
  const baseAgent = new Agent({
    id: config.agentId,
    name: `Card root ${config.runId}`,
    instructions: ROOT_INSTRUCTIONS,
    model,
    memory,
    tools: rootTools,
    signals: [new TaskSignalProvider()],
    goal: {
      judge: config.model,
      scorer: scores,
      maxRuns: 200,
    },
    defaultOptions: { maxSteps: config.maxSteps ?? 24 },
  });

  const opened = await openRootThread(memory, { runId: config.runId, resourceId: config.agentId });
  const thread = opened.thread;
  auditThread = { threadId: thread.id, resourceId: config.agentId };
  await baseAgent.setObjective(
    `Run the card in the prompt to done: every change merged, parked at a recorded operator gate, or stopped by an operator.`,
    { threadId: thread.id, resourceId: config.agentId },
  );

  const agent = createDurableAgent({ agent: baseAgent, id: config.agentId });

  const mastra = new Mastra({
    agents: { [config.agentId]: agent },
    storage,
    logger: false,
    recovery: { durableAgents: 'auto' },
    backgroundTasks: {
      enabled: true,
      defaultRetries: {
        maxRetries: 2,
        retryDelayMs: 1_000,
        backoffMultiplier: 2,
        maxRetryDelayMs: 30_000,
      },
    },
  });
  mastraRef = mastra;

  // Mastra only auto-registers static executors for tools mounted on Mastra itself, not for agent
  // tools. Register the tools that opted into background execution by name, so a background task
  // picked up by a restarted worker can dispatch them; otherwise a crash leaves it with no executor.
  for (const [name, tool] of backgroundToolEntries(rootTools)) {
    const execute = tool.execute as (args: unknown, context?: { abortSignal?: AbortSignal }) => unknown;
    mastra.backgroundTaskManager?.registerStaticExecutor(name, {
      execute: async (args, options) =>
        execute(args, {
          toolCallId: '',
          messages: [],
          abortSignal: options?.abortSignal,
        } as never),
    });
  }

  await ensureAuditSchedule(mastra.schedules, {
    agentId: config.agentId,
    cron: auditCron,
    prompt: ROOT_AUDIT_PROMPT,
    threadId: thread.id,
    resourceId: config.agentId,
  });

  const controller = new AbortController();
  let finished = false;
  let finish: () => void = () => {};
  const stopped = new Promise<void>(resolve => {
    finish = () => {
      if (finished) return;
      finished = true;
      resolve();
    };
  });

  // Register before the stream starts, so a kill during Root's turn still aborts it and runs cleanup.
  const onSignal = () => {
    controller.abort();
    finish();
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);

  const signal = new RootSignals(config, async () => {
    controller.abort();
    finish();
  });
  signal.watch({ threadId: thread.id, resourceId: config.agentId });
  await signal.startPolling();

  await mastra.startWorkers();
  const recovered = await mastra.recoverAllDurableAgents();

  // A restart resumes the persisted turn (or the recovered background work). Only a run's first
  // boot opens the prompt; replaying it on the same thread would duplicate its tool calls. A thread
  // with no messages means the first boot died before anything was persisted, so it still opens it.
  if (needsOpeningPrompt({ hasMessages: opened.hasMessages, recovered: recovered.recovered })) {
    const prompt = readFileSync(config.promptPath, 'utf8');
    const streamed = await agent.stream(prompt, {
      memory: { thread: thread.id, resource: config.agentId },
      abortSignal: controller.signal,
    });
    try {
      await streamed.output.text;
    } catch (error) {
      if (!finished) throw error;
    } finally {
      streamed.cleanup();
    }
  }

  const stop = async () => {
    finish();
  };

  await stopped;

  signal.stopPolling();
  await client.disconnect();
  await mastra.shutdown();
  process.off('SIGTERM', onSignal);
  process.off('SIGINT', onSignal);
  return { mastra, threadId: thread.id, stop };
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
    console.error('Usage: node machine/root-host.ts --config <root-host-config.json>');
    process.exit(1);
  }
  const config = readRootHostConfig(path);
  await startRoot(config);
}
