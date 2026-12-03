// Start one card, and read back the run it began.
//
// Start does what stock pstack does: it opens one Mastra Code session and tells it to follow
// pstack on the card. The session runs in a process of its own (see machine/card-run.ts), so a restart of
// mission control does not end the card with it. This module's job is to decide when Start may
// begin a card, to launch that process, and to read the record it writes back for the Run view.

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildLibSQLStore } from '@mastra/code-sdk/utils/storage-factory';

import type { RunAction, StepReport, Task } from './run-view.ts';
import { ensureServerRoom } from '../../scripts/disk-check.ts';
import { readCardStageModels } from './model-settings.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '..', '..');

// Where every project's checkout sits, one folder per repo name. A card runs in the checkout of
// the repo its project's Repo label names; card-machine's own checkout is only ever the thing that
// runs the card, never the thing a card edits.
export const REPOS_ROOT = process.env.CARD_REPOS_ROOT ?? '/home/ubuntu';

export const SESSION_DIR = process.env.RUN_VIEW_SESSION_DIR ?? join(REPO_ROOT, '.artifacts', 'run-view');

const RECORD = 'run.json';
const PAYLOAD = 'run-payload.json';
const STATE = 'state.db';
// What the run itself says about the step it is on and the work it did, appended one line at a
// time into the run's own folder.
export const STEPS = 'steps.jsonl';
export const ACTIONS = 'actions.jsonl';

// A record still counts as a live run only while the process running it keeps saying so. The
// session writes a beat into the record every couple of seconds; a beat that has stopped means
// the process that held the session is gone, so the run ended without leaving a result.
export const BEAT_MS = 2_000;
const LIVE_WITHIN_MS = 30_000;

// A record as it sits on disk. Start writes it and the card process keeps it current, so a
// record read back is a JSON object whose fields are checked at the edge where they are used.
export type CardRecord = {
  card?: unknown;
  title?: unknown;
  startedAt?: unknown;
  endedAt?: unknown;
  status?: unknown;
  playbook?: unknown;
  go?: unknown;
  failure?: unknown;
  worktree?: unknown;
  repo?: unknown;
  threadId?: unknown;
  tokens?: unknown;
  lastActivityAt?: unknown;
  heartbeatAt?: unknown;
};

export type RunFailure = { check: string; detail?: string };

// The check every launch that never comes up fails on: the unit was queued, then the process that
// was meant to run the card was gone before it could write a record of its own.
export const START_CHECK = 'Start the card session';

export const isLive = (record: CardRecord, now: number = Date.now()): boolean => !record.endedAt && now - Number(record.heartbeatAt ?? 0) < LIVE_WITHIN_MS;

export const RUNS_DIR = 'runs';
export const runIdOf = (card: string, startedAt: number): string => `${card.toLowerCase()}-${startedAt}`;
export const runsDir = (dir: string = SESSION_DIR): string => join(dir, RUNS_DIR);
export const runRecordPath = (dir: string, runId: string): string => join(runsDir(dir), `${runId}.json`);
export const recordPath = (dir: string = SESSION_DIR): string => join(dir, RECORD);

export function readRunnerCommit(repo: string = REPO_ROOT): string | null {
  try {
    const sha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    }).trim();
    return sha || null;
  } catch {
    return null;
  }
}
const payloadPath = (dir: string = SESSION_DIR): string => join(dir, PAYLOAD);
const statePath = (dir: string = SESSION_DIR): string => join(dir, STATE);

// The transient unit Start launches for a card. It is derived rather than stored, so a record
// left behind by a process that died can still be traced back to the unit that held it.
export const unitName = (card: string, startedAt: number): string => `card-run-${card.toLowerCase()}-${startedAt}`;

const execFileAsync = promisify(execFile);

// Both `systemctl --user` and `journalctl --user` find the user's manager through the runtime
// directory, which the mission control service does not inherit. A non-zero exit still speaks
// (`is-active` exits 3 and prints `inactive`), so its stdout is kept; a command that could not be
// run at all has nothing to say and is null, which callers must not read as an answer.
async function userCommand(command: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(command, args, { env: launcherEnv(), maxBuffer: 1_048_576, timeout: 5_000 });
    return stdout;
  } catch (error) {
    // execFile fills stdout with an empty string even when the command never ran (ENOENT), so an
    // empty answer is no answer: the caller must not read it as `inactive` and fail a live Start.
    const stdout = (error as { stdout?: unknown }).stdout;
    return typeof stdout === 'string' && stdout.trim() ? stdout : null;
  }
}

/**
 * Whether the transient unit that runs a card is still alive. When systemd cannot be asked at all,
 * this says alive: a broken tool must not fail a Start that may be running fine. The heartbeat's
 * 30 s rule still catches a run that really died.
 */
export async function unitIsActive(unit: string): Promise<boolean> {
  const state = await userCommand('systemctl', ['--user', 'is-active', unit]);
  if (state === null) return true;
  return ['active', 'activating', 'reloading'].includes(state.trim());
}

const SPECIFIC_CAUSE = /cannot find|syntaxerror|error:|exception|not found/i;
const GENERAL_CAUSE = /failed|exited with/i;

/**
 * The line in a dead unit's journal that says why it died, or null when the journal has none.
 * The unit is collected after it exits, so this is the only place its reason survives.
 */
export async function unitCause(unit: string): Promise<string | null> {
  const text = await userCommand('journalctl', ['--user', '-u', unit, '--no-pager', '-n', '60', '-o', 'cat']);
  if (text === null) return null;
  const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
  const line = lines.find(entry => SPECIFIC_CAUSE.test(entry))
    ?? [...lines].reverse().find(entry => GENERAL_CAUSE.test(entry));
  return line ? line.replace(/\s+/g, ' ').slice(0, 240) : null;
}

// A unit that is already gone keeps the same reason, so the Run view can ask on every poll
// without spawning journalctl each time. Only the last few records can be on screen. A journal
// with no cause yet is not remembered: journald can still be flushing the unit that just died.
const causes = new Map<string, string>();
async function causeOnce(unit: string): Promise<string | null> {
  const known = causes.get(unit);
  if (known) return known;
  const cause = await unitCause(unit);
  if (!cause) return null;
  causes.set(unit, cause);
  if (causes.size > 4) causes.delete(String(causes.keys().next().value));
  return cause;
}

export async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/** One appended record per line, oldest first. A file that is not there yet is an empty record. */
export async function readLines(file: string): Promise<unknown[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').filter(line => line.trim()).map(line => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  }).filter(line => line !== null);
}

export const stepsPath = (dir: string = SESSION_DIR): string => join(dir, STEPS);
export const actionsPath = (dir: string = SESSION_DIR): string => join(dir, ACTIONS);

export async function writeRecord(dir: string, record: unknown): Promise<void> {
  await mkdir(dir, { recursive: true });
  const serialized = `${JSON.stringify(record, null, 2)}\n`;
  await writeFile(recordPath(dir), serialized);
  if (record && typeof record === 'object') {
    const rec = record as Record<string, unknown>;
    const explicitId = typeof rec.runId === 'string' && rec.runId.trim() ? rec.runId.trim() : null;
    const derivedId = typeof rec.card === 'string' && Number.isFinite(Number(rec.startedAt))
      ? runIdOf(rec.card, Number(rec.startedAt))
      : null;
    const runId = explicitId ?? derivedId;
    if (runId) {
      await mkdir(runsDir(dir), { recursive: true });
      await writeFile(runRecordPath(dir, runId), serialized);
    }
  }
}

export async function listRunRecords(dir: string = SESSION_DIR): Promise<CardRecord[]> {
  let names: string[];
  try {
    names = await readdir(runsDir(dir));
  } catch {
    return [];
  }
  const records: CardRecord[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    const parsed = await readJson(join(runsDir(dir), name));
    if (parsed && typeof parsed === 'object') records.push(parsed as CardRecord);
  }
  records.sort((a, b) => Number(a.startedAt ?? 0) - Number(b.startedAt ?? 0));
  return records;
}

// The to-do list is stock Mastra thread state, read through the store the session writes it
// with. It lives in the session's own file, so this opens that file for the read and closes it
// again; a store that cannot answer is treated as no list at all rather than a broken screen.
export async function readThreadTasks(threadId: unknown, dir: string = SESSION_DIR): Promise<unknown[] | null> {
  const file = statePath(dir);
  if (typeof threadId !== 'string' || !threadId || !existsSync(file)) return null;
  const storage = buildLibSQLStore({ id: 'run-view-thread-state', url: `file:${file}` });
  try {
    const store = await storage.getStore('threadState');
    const value = await store?.getState({ threadId, type: 'task' });
    return Array.isArray(value) ? value : null;
  } catch {
    return null;
  } finally {
    await storage.close().catch(() => {});
  }
}

export type CardSession = {
  card: string;
  title: unknown;
  startedAt: number;
  endedAt: number | null;
  status: string;
  playbook: string | null;
  go: unknown;
  failure: RunFailure | null;
  worktree: string | null;
  threadId: string | null;
  tasks: Task[] | null;
  // The run's own step reports and the actions it took, read from the lines its hooks appended.
  reports: StepReport[];
  actions: RunAction[];
  tokens: number;
  lastActivityAt: number | null;
};

/** The last run Start began, with the session's to-do list read back. */
export async function readCardSession({ dir = SESSION_DIR, cause = causeOnce }: {
  dir?: string;
  cause?: (unit: string) => Promise<string | null>;
} = {}): Promise<CardSession | null> {
  const record = await readJson(recordPath(dir)) as CardRecord | null;
  if (!record || typeof record.card !== 'string') return null;
  const running = isLive(record);
  // A record left behind by a process that is gone is a run that ended without a result. The
  // reason is not in the record (the process died before writing it), so it is read back from the
  // unit's journal instead of showing the operator only that something ended.
  const unread = !record.endedAt && !running;
  const shown: CardRecord = unread ? { ...record, status: 'unknown', endedAt: record.startedAt } : record;
  const written = (shown.failure as RunFailure | null | undefined) ?? null;
  const reason = unread && !written && typeof shown.card === 'string' && Number.isFinite(Number(shown.startedAt))
    ? await cause(unitName(String(shown.card), Number(shown.startedAt)))
    : null;
  return {
    card: String(shown.card),
    title: shown.title,
    startedAt: Number(shown.startedAt),
    endedAt: Number.isFinite(Number(shown.endedAt)) && shown.endedAt !== null ? Number(shown.endedAt) : null,
    status: String(shown.status ?? ''),
    // The playbook Start began the run on, and the operator's go. The Run view names the stage
    // from these rather than waiting for the session's first to-do item.
    playbook: typeof shown.playbook === 'string' ? shown.playbook : null,
    go: shown.go ?? null,
    // The check the run stopped on, written by the card process when it ends. A run whose process
    // vanished before it could write one carries the journal's reason instead.
    failure: written ?? (reason ? { check: START_CHECK, detail: reason } : null),
    worktree: typeof shown.worktree === 'string' ? shown.worktree : null,
    threadId: typeof shown.threadId === 'string' ? shown.threadId : null,
    tasks: await readThreadTasks(shown.threadId, dir) as Task[] | null,
    reports: (await readLines(stepsPath(dir))) as StepReport[],
    actions: (await readLines(actionsPath(dir))) as RunAction[],
    tokens: Number.isFinite(Number(shown.tokens)) ? Number(shown.tokens) : 0,
    lastActivityAt: Number.isFinite(Number(shown.lastActivityAt)) && shown.lastActivityAt !== null ? Number(shown.lastActivityAt) : null,
  };
}

export async function isRunning({ dir = SESSION_DIR }: { dir?: string } = {}): Promise<boolean> {
  const record = await readJson(recordPath(dir)) as CardRecord | null;
  return Boolean(record && isLive(record));
}

/**
 * The command that runs one card outside mission control. A session started as a child of the
 * mission control service dies with that service, because a service restart kills its whole
 * cgroup. A transient unit of its own does not, and `systemd-run` returns as soon as the unit is
 * up, so Start answers before the session has finished booting. The keys the session needs are
 * supplied by the launcher the machine already uses, because `systemd-run --user` does not pass
 * the caller's environment on.
 */
export function detachedCommand({ unit, payload, machineRepo = REPO_ROOT }: { unit: string; payload: string; machineRepo?: string }): { command: string; cwd: string; args: string[] } {
  return {
    command: 'systemd-run',
    cwd: machineRepo,
    args: [
      '--user',
      `--unit=${unit}`,
      '--collect',
      '--slice=card.slice',
      `--property=WorkingDirectory=${machineRepo}`,
      process.execPath,
      join(machineRepo, 'scripts', 'julia-agents.ts'),
      '--',
      process.execPath,
      join(machineRepo, 'machine', 'card-run.ts'),
      '--payload',
      payload,
    ],
  };
}

// `systemd-run --user` finds the user's manager through the runtime directory, and the mission
// control service is started with no XDG_RUNTIME_DIR of its own, so the launcher passes one on.
// Without it the launch fails with "Failed to connect to bus: No medium found".
export function launcherEnv(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...environment,
    XDG_RUNTIME_DIR: environment.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid!()}`,
  };
}

// A child left in the caller's process group is killed with the caller. Detaching puts it in a
// process group of its own, and unref lets the caller exit without waiting for it.
export function launchDetached({ command, args, cwd }: { command: string; args: string[]; cwd: string }): Promise<void> {
  return new Promise<void>((started, failed) => {
    const child = spawn(command, args, { cwd, detached: true, stdio: ['ignore', 'ignore', 'pipe'], env: launcherEnv() });
    let detail = '';
    child.stderr?.on('data', (chunk: Buffer) => { detail = `${detail}${chunk}`.slice(0, 500); });
    child.once('error', failed);
    child.once('exit', code => (code === 0
      ? started()
      : failed(new Error(`Could not start a card session: ${detail.trim() || `exit ${code}`}`))));
    child.unref();
  });
}

// `systemd-run` succeeds once the unit is queued, which is not the same as the session coming up:
// a launch target that does not exist kills the process on its first import and systemd still
// reports a clean start. The command names the programs it runs, so Start checks they are there
// before it promises a run.
export function missingLaunchFiles({ args, cwd }: { args: string[]; cwd: string }): string[] {
  return [...new Set(args.filter(arg => /\.(mjs|js|ts)$/.test(arg)).map(arg => resolve(cwd, arg)))]
    .filter(file => !existsSync(file));
}

const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

/**
 * Wait out the start of a launched unit and reject if it is already gone. A session that dies
 * while it boots would otherwise leave Start's first record frozen, which the Run view can only
 * read as "ended without a result" after the heartbeat goes quiet.
 */
export async function confirmLaunched(
  unit: string,
  { settleMs = 3_000, pollMs = 250, active = unitIsActive, cause = unitCause }: {
    settleMs?: number;
    pollMs?: number;
    active?: (unit: string) => Promise<boolean>;
    cause?: (unit: string) => Promise<string | null>;
  } = {},
): Promise<void> {
  const until = Date.now() + settleMs;
  for (;;) {
    if (!(await active(unit))) {
      const why = await cause(unit);
      throw new Error(`The card session did not stay up.${why ? ` ${why}` : ''}`);
    }
    if (Date.now() >= until) return;
    await sleep(pollMs);
  }
}

export type StartableCard = {
  identifier: string;
  title: string;
  description?: string;
  url?: string;
  // The repo name from the card's project Repo label, and the project it came from so a refusal
  // can say which one carried no label.
  repo?: string | null;
  project?: string | null;
  // The one open pull request Linear attaches to the card. The run continues it instead of
  // opening a second one.
  pullRequest?: string | null;
};

export type StartOptions = {
  model?: string;
  modelsFile?: string;
  now?: number;
  dir?: string;
  machineRepo?: string;
  reposRoot?: string;
  launch?: (launch: { command: string; args: string[]; cwd: string }) => Promise<void>;
  confirm?: (unit: string) => Promise<void>;
  checkResources?: () => Promise<{ ok: boolean; problems: string[] }>;
};

// A card runs in one folder under the repos root, named by its Repo label. A label that is not a
// plain folder name is refused rather than allowed to walk somewhere else.
export function cardRepoPath(label: string, root: string = REPOS_ROOT): string | null {
  const plain = basename(label) === label && label !== '.' && label !== '..' && !label.startsWith('.');
  return plain && label.trim() ? join(root, label) : null;
}

/** Begin one card. Rejects while a run is live, because the Run view shows one run at a time. */
export async function startCard(card: StartableCard, { model, modelsFile, now = Date.now(), dir = SESSION_DIR, machineRepo = REPO_ROOT, reposRoot = REPOS_ROOT, launch = launchDetached, confirm = confirmLaunched, checkResources = ensureServerRoom }: StartOptions = {}) {
  if (await isRunning({ dir })) throw Object.assign(new Error('A card is already running.'), { status: 409 });
  // Which repo the card runs in is settled here, once, before anything is launched: the card's
  // project names it with the one label from the Repo group. A card nothing can route is refused
  // by name rather than run in the wrong checkout.
  if (!card.repo) {
    throw Object.assign(new Error(card.project
      ? `Card ${card.identifier} cannot run: its project ${card.project} carries no Repo label, so Start cannot tell which repo it runs in.`
      : `Card ${card.identifier} cannot run: it has no project, so Start cannot tell which repo it runs in.`), { status: 422 });
  }
  const repo = cardRepoPath(card.repo, reposRoot);
  if (!repo) {
    throw Object.assign(new Error(`Card ${card.identifier} cannot run: its Repo label "${card.repo}" is not the name of a checkout folder.`), { status: 422 });
  }
  const startedAt = now;
  const runId = runIdOf(card.identifier, startedAt);
  // The machine's own commit, which is what ran the card, read from the checkout that runs it and
  // never from the repo the card edits.
  const runnerCommit = readRunnerCommit(machineRepo);
  // The press is the operator's go, so the record carries it from the first frame. Stock
  // Autopilot-full runs a card as one queue: Start begins it, and the run owns the rest.
  const go = { by: 'operator', via: 'Start', at: startedAt };
  const record = {
    runId, runnerCommit, prUrl: null, testedHead: null,
    card: card.identifier, title: card.title, startedAt, endedAt: null, status: 'running',
    playbook: 'autopilot-full', go, worktree: null, failure: null, repo,
    threadId: null, tokens: 0, lastActivityAt: startedAt, heartbeatAt: startedAt,
  };
  let resolvedModel = model;
  if (resolvedModel === undefined || modelsFile !== undefined) {
    try {
      const stageModels = readCardStageModels(modelsFile);
      resolvedModel = resolvedModel ?? stageModels.build;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await writeRecord(dir, { ...record, status: 'stopped', endedAt: startedAt, failure: { check: START_CHECK, detail } });
      throw Object.assign(new Error(detail), { status: 400 });
    }
  }
  const room = await checkResources();
  if (!room.ok) {
    const detail = room.problems.length ? room.problems.join(' ') : 'Not enough disk space or memory to start a card.';
    await writeRecord(dir, { ...record, status: 'stopped', endedAt: startedAt, failure: { check: START_CHECK, detail } });
    throw Object.assign(new Error(detail), { status: 503 });
  }
  const unit = unitName(card.identifier, startedAt);
  const command = detachedCommand({ unit, payload: payloadPath(dir), machineRepo });
  const missing = missingLaunchFiles(command);
  if (missing.length) {
    // The record still goes down, so the press that could not run has a reason on the Run view
    // rather than leaving the previous run's result in place.
    const detail = `Start could not find ${missing.join(', ')} to launch, so nothing ran.`;
    await writeRecord(dir, { ...record, status: 'stopped', endedAt: startedAt, failure: { check: START_CHECK, detail } });
    throw Object.assign(new Error(detail), { status: 500 });
  }
  // The record is written before the launch, so a second press is refused while the session boots.
  await writeRecord(dir, record);
  const payload = payloadPath(dir);
  await writeFile(payload, `${JSON.stringify({ runId, runnerCommit, card, model: resolvedModel, ...(modelsFile ? { modelsFile } : {}), sessionDir: dir, repo, startedAt, go }, null, 2)}\n`);

  try {
    await launch(command);
    await confirm(unit);
  } catch (error) {
    // A card process that died after writing its own end has a more precise reason than anything
    // Start can see. Only Start's untouched record is replaced.
    const latest = await readJson(recordPath(dir)) as CardRecord | null;
    const stillStart = latest && latest.startedAt === startedAt && !latest.endedAt;
    if (stillStart) {
      const message = error instanceof Error ? error.message.replace(/\s+/g, ' ').trim() : String(error);
      await writeRecord(dir, {
        ...record,
        status: 'stopped',
        endedAt: Date.now(),
        failure: { check: START_CHECK, detail: message.slice(0, 300) },
      });
    }
    throw error;
  }
  return { runId, runnerCommit, card: card.identifier, title: card.title, startedAt };
}
