// The isolated agent host: one stock code-sdk controller per run unit.
//
// A run starts units (root, owner, verifier lanes, janitor) as separate Unix users. Each unit
// runs this file with a config written by the run. The host's own `cwd` is an empty directory
// outside the checkout, so a PR's `.env`, plugins and hooks are never read. The checkout is only
// bound into the Workspace sandbox: shell commands, LSP and the checkout's MCP servers all run
// through bwrap, with network on, a per-unit HOME, and only the clone, scratch and (for an owner)
// the gh config writable.
//
// The generated settings file is verified against the hash the run recorded before launch, so a
// unit cannot change its model, its provider, or its tracing once the run has decided them.

import { createHash, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootLocalAgentController } from '@mastra/code-sdk';
import { resolveModel } from '@mastra/code-sdk/agents/model';
import { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { SignalProvider, type SignalSubscription, type SignalProviderTarget } from '@mastra/core/signals';
import { LocalFilesystem, LocalSandbox, Workspace } from '@mastra/core/workspace';
import { z } from 'zod';
import { revokeOwnerToken } from './unit-runner.ts';

export type HostRole = 'owner' | 'verifier';

export interface HostConfig {
  runId: string;
  agentId: string;
  role: HostRole;
  lane?: string;
  /** The one model this unit may call: its role model from the pstack models file. */
  model: string;
  clonePath: string;
  runDirectory: string;
  hostCwd: string;
  sandboxHome: string;
  settingsPath: string;
  settingsSha256: string;
  dependenciesPath: string;
  /** Where the run reads this unit's first-turn prompt. */
  promptPath: string;
  transcriptPath: string;
  resultPath: string;
  /** Holds the human's request to stop and go read-only. */
  holdPath: string;
  /** The root writes owner events here; an owner's host reads them. */
  ownerEventsPath: string;
  /** Read-only binds shared with every unit: the shared skills and rules. */
  readOnlyPaths?: string[];
  /** The checkout's MCP servers, each spawned through the same bwrap as the shell. */
  mcpServers?: { name: string; command: string }[];
  maxSteps?: number;
}

export const SHARED_READ_ONLY_PATHS = ['/home/ubuntu/home/AGENTS.md', '/home/ubuntu/home/.agents'];

export function readHostConfig(path: string): HostConfig {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<HostConfig>;
  const required: (keyof HostConfig)[] = [
    'runId',
    'agentId',
    'role',
    'model',
    'clonePath',
    'runDirectory',
    'hostCwd',
    'sandboxHome',
    'settingsPath',
    'settingsSha256',
    'dependenciesPath',
    'promptPath',
    'transcriptPath',
    'resultPath',
    'holdPath',
    'ownerEventsPath',
  ];
  for (const key of required) {
    const value = parsed[key];
    if (typeof value !== 'string' || value === '') throw new Error(`The host config has no ${key}.`);
  }
  if (parsed.role !== 'owner' && parsed.role !== 'verifier') {
    throw new Error('A host is an owner or a verifier lane; nothing else.');
  }
  return parsed as HostConfig;
}

/** The helpers a unit may start: fixed ids, fixed model, no forks. */
export function pinnedHelperIds(role: HostRole): string[] {
  if (role === 'verifier') return ['explore', 'plan'];
  return ['poteto-agent', 'explore', 'plan', 'execute'];
}

/** The `subagent` tool's input, with the two fields it must see only to refuse. */
export function pinnedSubagentInputSchema(ids: string[]) {
  return z.object({
    agentType: z.enum(ids as [string, ...string[]]),
    task: z.string(),
    run_in_background: z.boolean().optional(),
    forked: z.boolean().optional(),
    modelId: z.string().optional(),
  });
}

/** A helper that asks to fork or to change its model is refused, not quietly corrected. */
export function subagentOverrideError(input: { forked?: boolean; modelId?: string }): { error: string } | null {
  if (input.forked === undefined && input.modelId === undefined) return null;
  return { error: 'REJECTED: forked and modelId overrides forbidden' };
}

export function fileHash(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** Refuse to launch unless the settings file is the exact one the run generated. */
export function assertSettingsUnchanged(path: string, expected: string): void {
  if (!existsSync(path)) throw new Error(`The generated settings are missing at ${path}.`);
  const actual = fileHash(path);
  const wanted = Buffer.from(expected, 'hex');
  const found = Buffer.from(actual, 'hex');
  if (wanted.length !== found.length || !timingSafeEqual(wanted, found)) {
    throw new Error(`The generated settings at ${path} changed after the run wrote them.`);
  }
}

export interface SandboxPolicy {
  workingDirectory: string;
  isolation: 'bwrap';
  nativeSandbox: {
    allowNetwork: boolean;
    readOnlyPaths: string[];
    readWritePaths: string[];
  };
  env: Record<string, string>;
}

/** What the unit's shell may see: the clone, its own scratch, shared read-only skills. */
export function sandboxPolicy(config: HostConfig): SandboxPolicy {
  const readWritePaths = [config.clonePath, config.sandboxHome];
  if (config.role === 'owner') {
    const gh = join(config.sandboxHome, '.config', 'gh');
    mkdirSync(gh, { recursive: true, mode: 0o700 });
    readWritePaths.push(gh);
  }
  return {
    workingDirectory: config.clonePath,
    isolation: 'bwrap',
    nativeSandbox: {
      allowNetwork: true,
      readOnlyPaths: [config.dependenciesPath, ...(config.readOnlyPaths ?? []), ...SHARED_READ_ONLY_PATHS],
      readWritePaths,
    },
    env: {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: config.sandboxHome,
      TERM: 'dumb',
    },
  };
}

export function buildSandbox(config: HostConfig, policy = sandboxPolicy(config)): LocalSandbox {
  return new LocalSandbox({
    workingDirectory: policy.workingDirectory,
    isolation: policy.isolation,
    nativeSandbox: policy.nativeSandbox,
    env: { ...policy.env, NODE_ENV: 'production' },
  });
}

export function buildWorkspace(config: HostConfig, sandbox = buildSandbox(config)): Workspace {
  return new Workspace({
    // The shared skills live outside the checkout; the file tools may read them (the Unix user
    // cannot write there), so a unit can read the rules it is told to read.
    filesystem: new LocalFilesystem({
      basePath: config.clonePath,
      contained: true,
      allowedPaths: [...SHARED_READ_ONLY_PATHS],
    }),
    sandbox,
    lsp: false,
  });
}

/** The checkout's MCP servers must spawn inside the same bwrap the shell uses. */
/** The one method an MCP wrap needs, so a test can stand in for a real sandbox. */
export interface IsolationWrapper {
  wrapCommandForIsolation(command: string): { command: string; args: string[] };
}

export function mcpServersInsideSandbox(sandbox: IsolationWrapper, command: string, policy: SandboxPolicy) {
  const words = command.split(' ').filter((word) => word !== '');
  const executable = words[0];
  if (!executable) throw new Error('An MCP server needs a command.');
  const wrapped = sandbox.wrapCommandForIsolation(`${executable} ${words.slice(1).join(' ')}`);
  return { command: wrapped.command, args: wrapped.args, env: policy.env };
}

/** Appends a line to a run file, outside every sandbox bind. */
export function appendTrail(path: string, entry: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
}

export interface LaneResult {
  lane: string | null;
  headSha: string;
  status: 'PASS' | 'FAIL' | 'BLOCKED';
  artifacts: string[];
  findings: { kind: string; detail: string }[];
  method: string;
}

const laneResultSchema = z.object({
  lane: z.string().nullable(),
  headSha: z.string(),
  status: z.enum(['PASS', 'FAIL', 'BLOCKED']),
  artifacts: z.array(z.string()),
  findings: z.array(z.object({ kind: z.string(), detail: z.string() })),
  method: z.string(),
});

/** Writes the verifier lane's structured result where the verdict code reads it. */
export function writeLaneResult(path: string, result: LaneResult): string {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
  return path;
}

/** The host tools: a trail line, a transcript read, and the lane's structured answer. */
export function hostTools(config: HostConfig, transcript: () => string) {
  return {
    append_trail: createTool({
      id: 'append_trail',
      description: 'Append one line to this run’s trail. Use it for what you decided and why.',
      inputSchema: z.object({ note: z.string() }),
      execute: async ({ note }) => {
        appendTrail(join(config.runDirectory, 'trail.jsonl'), {
          agent: config.agentId,
          run: config.runId,
          role: config.role,
          note,
        });
        return { appended: true };
      },
    }),
    read_transcript: createTool({
      id: 'read_transcript',
      description: 'Read this unit’s transcript so far, newest last.',
      inputSchema: z.object({}),
      execute: async () => ({ transcript: transcript() }),
    }),
    report_lane: createTool({
      id: 'report_lane',
      description: 'Report the verifier lane result: status, head, artifacts, findings, method.',
      inputSchema: laneResultSchema,
      execute: async (result) => {
        if (config.role !== 'verifier') return { error: 'Only a verifier lane reports a lane result.' };
        writeLaneResult(config.resultPath, result as LaneResult);
        return { written: config.resultPath };
      },
    }),
  };
}

/**
 * One signal provider over two files: the hold file, and the events a root appends for an owner.
 *
 * `poll()` is called by the framework's single polling loop; no timer of ours exists.
 */
export class HostSignals extends SignalProvider<'card-host-signals'> {
  readonly id = 'card-host-signals' as const;
  readonly pollInterval = 2_000;
  private target: SignalProviderTarget | null = null;
  private holdSeen = false;
  private eventsRead = 0;
  private readonly config: HostConfig;
  private onHold: () => Promise<void>;

  constructor(config: HostConfig, onHold: () => Promise<void>) {
    super();
    this.config = config;
    this.onHold = onHold;
  }

  /** The session's own thread, once it exists. */
  watch(target: SignalProviderTarget): void {
    this.target = target;
    // Polling only runs while the provider has a subscription, so the thread
    // that receives the hold and the owner events subscribes to its own run.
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
          source: 'card-host-signals',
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
          source: 'card-host-signals',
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
      // The file's presence is the request; a touch with no text still holds the turn.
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

/** Hold stops the turn and leaves the unit read-only; the run then decides what happens next. */
export async function applyHold(session: {
  abort?: (options?: { keepParked?: boolean }) => void;
  mode?: { switch?: (input: { modeId: string }) => Promise<void> };
}): Promise<void> {
  session.abort?.({ keepParked: false });
  await session.mode?.switch?.({ modeId: 'hold' });
}

export function modesFor(config: HostConfig) {
  const hold = {
    id: 'hold',
    name: 'Held',
    instructions: 'A human asked this run to hold. Read and answer; change nothing.',
    // The mode's instructions ask for no change; this makes it true, by taking every tool away.
    availableTools: [] as string[],
    defaultModelId: config.model,
  };
  if (config.role === 'verifier') {
    return [
      {
        id: 'verify',
        name: 'Verify',
        instructions: 'Verify the change at the pushed head. Read-only: never edit the checkout.',
        defaultModelId: config.model,
        metadata: { default: true },
      },
      hold,
    ];
  }
  return [
    {
      id: 'build',
      name: 'Build',
      instructions: 'Do the card’s work in this checkout and report what you actually ran.',
      defaultModelId: config.model,
      metadata: { default: true },
    },
    hold,
  ];
}

function instructionsFor(config: HostConfig): string {
  const lines = [
    'You are a run unit on the card machine.',
    `Run ${config.runId}, unit ${config.agentId}, role ${config.role}.`,
    'Read /home/ubuntu/home/AGENTS.md and the skills it names before anything else.',
    'Run commands through the workspace shell, never outside it.',
    `Your model is ${config.model}. Do not try to change it or to fork a helper onto another model.`,
  ];
  if (config.role === 'owner') {
    lines.push('You are the only writer. Leave the checkout clean and report the branch and head you pushed.');
  } else {
    lines.push('You are read-only. Judge the pushed head and call report_lane with your result.');
  }
  return lines.join('\n');
}

/** The slice of a session the host uses, so the host does not depend on the controller's generics. */
export interface HostSession {
  thread: { getId(): string };
  mode: { setDefault(input: { modeId: string }): void; switch(input: { modeId: string }): Promise<void> };
  om: {
    observer: { switchModel(input: { modelId: string }): Promise<void> };
    reflector: { switchModel(input: { modelId: string }): Promise<void> };
  };
  sendMessage(input: { content: string; untilIdle: boolean }): Promise<unknown>;
  abort(options?: { keepParked?: boolean }): void;
}

/** The seams a test replaces; a real run builds both from the config. */
export interface HostDeps {
  boot?: typeof bootLocalAgentController;
  sandbox?: LocalSandbox;
  workspace?: Workspace;
}

export async function runHost(config: HostConfig, deps: HostDeps = {}): Promise<void> {
  assertSettingsUnchanged(config.settingsPath, config.settingsSha256);
  // The SDK resolves models from its own app-data settings, not from `settingsPath`, so point that
  // at the unit's generated file; otherwise a unit would fall back to whatever its Unix user has.
  process.env.MASTRA_APP_DATA_DIR = dirname(config.settingsPath);
  // Every unit gets its own socket root: the SDK's default `/tmp/mc` belongs to another user and
  // a unit must not read the other units' signal sockets anyway.
  const socketRoot = join(tmpdir(), `mc-${createHash('sha256').update(config.agentId).digest('hex').slice(0, 12)}`);
  mkdirSync(socketRoot, { recursive: true, mode: 0o700 });
  process.env.MASTRACODE_SIGNALS_SOCKET_ROOT = socketRoot;
  // The sandbox binds these two directories, so they have to exist before it starts.
  mkdirSync(config.hostCwd, { recursive: true, mode: 0o700 });
  mkdirSync(config.sandboxHome, { recursive: true, mode: 0o700 });
  const policy = sandboxPolicy(config);
  const sandbox = deps.sandbox ?? buildSandbox(config, policy);
  const workspace = deps.workspace ?? buildWorkspace(config, sandbox);
  const pendingHelpers: Promise<unknown>[] = [];
  let session: HostSession | null = null;

  const runShell = async (command: string) => {
    if (!sandbox.executeCommand) throw new Error('The sandbox cannot run commands.');
    return sandbox.executeCommand('sh', ['-c', command]);
  };

  const helperTools = {
    execute_command: createTool({
      id: 'execute_command',
      description: 'Run a command inside the isolated checkout sandbox.',
      inputSchema: z.object({ command: z.string() }),
      execute: async ({ command }) => runShell(command),
    }),
  };

  const ids = pinnedHelperIds(config.role);
  const definitions = ids.map((id) => ({
    id,
    name: id,
    description: `Pinned helper ${id}.`,
    instructions: 'Do the one task you were given with execute_command. Report actual output. Never delegate.',
    defaultModelId: config.model,
    maxSteps: config.maxSteps ?? 6,
    tools: helperTools,
  }));
  const helpers: Record<string, Agent> = {};
  for (const definition of definitions) {
    helpers[definition.id] = new Agent({
      id: definition.id,
      name: definition.name,
      instructions: definition.instructions,
      model: resolveModel(config.model),
      tools: definition.tools,
    });
  }

  const subagent = createTool({
    id: 'subagent',
    description: 'Run a pinned helper. Model and fork overrides are forbidden.',
    inputSchema: pinnedSubagentInputSchema(ids),
    execute: async (input, context) => {
      const refused = subagentOverrideError(input);
      if (refused) return refused;
      const helper = helpers[input.agentType];
      if (!helper) return { error: `No helper ${input.agentType}.` };
      const run = async () => {
        const output = await helper.stream(input.task, {
          maxSteps: config.maxSteps ?? 6,
          tracingContext: context?.tracingContext,
        });
        const result = await output.getFullOutput();
        return { text: result.text };
      };
      if (input.run_in_background) {
        pendingHelpers.push(run());
        return { started: true, agentType: input.agentType };
      }
      return run();
    },
  });

  const transcriptPath = config.transcriptPath;
  const tools = {
    ...helperTools,
    subagent,
    ...hostTools(config, () => (existsSync(transcriptPath) ? readFileSync(transcriptPath, 'utf8') : '')),
  };

  const mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> = {};
  for (const server of config.mcpServers ?? []) {
    const wrapped = mcpServersInsideSandbox(sandbox, server.command, policy);
    mcpServers[server.name] = { command: wrapped.command, args: wrapped.args, env: wrapped.env };
  }

  const boot = await (deps.boot ?? bootLocalAgentController)({
    cwd: config.hostCwd,
    homeDir: dirname(config.settingsPath),
    settingsPath: config.settingsPath,
    knowledge: false,
    disableHooks: true,
    disableGithubSignals: true,
    mcpServers,
    disableBuiltinTools: ['subagent', 'ask_user', 'submit_plan'],
    extraTools: tools,
    subagents: definitions,
    modes: modesFor(config) as never,
    initialState: { modelId: config.model, yolo: true },
    hostInstructions: instructionsFor(config),
    workspace,
  });

  const controller = boot.controller;
  const mastra = controller.getMastra();
  for (const helper of Object.values(helpers)) mastra?.addAgent(helper);

  const signals = new HostSignals(config, async () => {
    await applyHold(session ?? {});
    // A held owner cannot spend the token it already holds: GitHub is told to drop it here, so the
    // unit's next push is refused by GitHub rather than by an instruction the unit could ignore.
    if (config.role === 'owner') await revokeOwnerToken(config.runDirectory, config.agentId);
  });
  signals.connect(boot.codeAgent);

  await boot.mcpManager?.init();
  session = (await controller.createSession({
    resourceId: config.agentId,
    createInitialThread: true,
  })) as unknown as HostSession;
  const live: HostSession = session;
  // Observational memory would otherwise let a span through on another model, so pin both of its
  // roles to the unit's one model through the public session API.
  await live.om.observer.switchModel({ modelId: config.model });
  await live.om.reflector.switchModel({ modelId: config.model });
  signals.watch({ threadId: live.thread.getId(), resourceId: config.agentId });
  signals.startPolling();
  live.mode.setDefault({ modeId: config.role === 'verifier' ? 'verify' : 'build' });

  try {
    await live.sendMessage({ content: readFileSync(config.promptPath, 'utf8'), untilIdle: true });
    await Promise.all(pendingHelpers);
    // The SDK names a thread fire and forget after the stream ends, so a host
    // that exits with the turn would leave it unnamed. Name it here, with the
    // same pinned model the settings give title generation.
    try {
      const thread = await controller.queryThreadById({ threadId: live.thread.getId() });
      if (thread && !thread.title) await controller.generateThreadTitle({ threadId: live.thread.getId() });
    } catch (error) {
      console.error('Thread title failed:', (error as Error).message);
    }
  } finally {
    // The trace and the transcript are the run's evidence; write them even when the turn threw.
    try {
      const messages = await controller.queryThreadMessages({
        threadId: session?.thread.getId() ?? '',
        perPage: 200,
        page: 0,
      });
      mkdirSync(dirname(config.transcriptPath), { recursive: true, mode: 0o700 });
      writeFileSync(config.transcriptPath, `${JSON.stringify(messages, null, 2)}\n`, { mode: 0o600 });
    } catch (error) {
      console.error('Transcript failed:', (error as Error).message);
    }
    try {
      await boot.observability?.flush();
    } catch (error) {
      console.error('Trace flush failed:', (error as Error).message);
    }
    signals.stopPolling();
    boot.stopNotificationDispatch?.();
    await boot.releaseThreadClaims?.();
    boot.threadScheduler?.stop();
    await boot.mcpManager?.disconnect();
    await controller.getMastra()?.shutdown();
  }
}

function argument(argv: string[], flag: string): string | null {
  const index = argv.indexOf(flag);
  if (index === -1) return null;
  return argv[index + 1] ?? null;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const configPath = argument(process.argv, '--config');
  if (!configPath) {
    console.error(`usage: ${basename(process.argv[1])} --role owner|verifier --config <host-config.json>`);
    process.exit(2);
  }
  const config = readHostConfig(configPath);
  const role = argument(process.argv, '--role');
  if (role !== config.role) {
    console.error(`The config says ${config.role}; refusing to run as ${role ?? 'nothing'}.`);
    process.exit(2);
  }
  runHost(config).catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exit(1);
  });
}
