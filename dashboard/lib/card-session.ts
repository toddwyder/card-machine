// Start one card, and read back the run it began.
//
// Start does what stock pstack does: it opens one Mastra Code session and tells it to follow
// pstack on the card. The session runs in a process of its own (see machine/card-run.ts), so a restart of
// mission control does not end the card with it. This module's job is to decide when Start may
// begin a card, to launch that process, and to read the record it writes back for the Run view.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLibSQLStore } from '@mastra/code-sdk/utils/storage-factory';

import type { Task } from './run-view.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '..', '..');

export const SESSION_DIR = process.env.RUN_VIEW_SESSION_DIR ?? join(REPO_ROOT, '.artifacts', 'run-view');

const RECORD = 'run.json';
const PAYLOAD = 'run-payload.json';
const STATE = 'state.db';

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
  threadId?: unknown;
  tokens?: unknown;
  lastActivityAt?: unknown;
  heartbeatAt?: unknown;
};

export type RunFailure = { check: string };

export const isLive = (record: CardRecord, now: number = Date.now()): boolean => !record.endedAt && now - Number(record.heartbeatAt ?? 0) < LIVE_WITHIN_MS;

export const recordPath = (dir: string = SESSION_DIR): string => join(dir, RECORD);
const payloadPath = (dir: string = SESSION_DIR): string => join(dir, PAYLOAD);
const statePath = (dir: string = SESSION_DIR): string => join(dir, STATE);

export async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

export async function writeRecord(dir: string, record: unknown): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(recordPath(dir), `${JSON.stringify(record, null, 2)}\n`);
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
  tokens: number;
  lastActivityAt: number | null;
};

/** The last run Start began, with the session's to-do list read back. */
export async function readCardSession({ dir = SESSION_DIR }: { dir?: string } = {}): Promise<CardSession | null> {
  const record = await readJson(recordPath(dir)) as CardRecord | null;
  if (!record || typeof record.card !== 'string') return null;
  const running = isLive(record);
  // A record left behind by a process that is gone is a run that ended without a result.
  const unread = !record.endedAt && !running;
  const shown: CardRecord = unread ? { ...record, status: 'unknown', endedAt: record.startedAt } : record;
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
    // The check the run stopped on, written by the card process when it ends.
    failure: (shown.failure as RunFailure | null | undefined) ?? null,
    worktree: typeof shown.worktree === 'string' ? shown.worktree : null,
    threadId: typeof shown.threadId === 'string' ? shown.threadId : null,
    tasks: await readThreadTasks(shown.threadId, dir) as Task[] | null,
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
export function detachedCommand({ unit, payload, repo = REPO_ROOT }: { unit: string; payload: string; repo?: string }): { command: string; cwd: string; args: string[] } {
  return {
    command: 'systemd-run',
    cwd: repo,
    args: [
      '--user',
      `--unit=${unit}`,
      '--collect',
      '--slice=card.slice',
      `--property=WorkingDirectory=${repo}`,
      process.execPath,
      join(repo, 'scripts', 'julia-agents.mjs'),
      '--',
      process.execPath,
      join(repo, 'machine', 'card-run.ts'),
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

export type StartableCard = { identifier: string; title: string; description?: string; url?: string };

export type StartOptions = {
  model: string;
  now?: number;
  dir?: string;
  repo?: string;
  launch?: (launch: { command: string; args: string[]; cwd: string }) => Promise<void>;
};

/** Begin one card. Rejects while a run is live, because the Run view shows one run at a time. */
export async function startCard(card: StartableCard, { model, now = Date.now(), dir = SESSION_DIR, repo = REPO_ROOT, launch = launchDetached }: StartOptions) {
  if (await isRunning({ dir })) throw Object.assign(new Error('A card is already running.'), { status: 409 });
  const startedAt = now;
  // The press is the operator's go, so the record carries it from the first frame. Stock
  // Autopilot-full runs a card as one queue: Start begins it, and the run owns the rest.
  const go = { by: 'operator', via: 'Start', at: startedAt };
  const record = {
    card: card.identifier, title: card.title, startedAt, endedAt: null, status: 'running',
    playbook: 'autopilot-full', go, worktree: null, failure: null,
    threadId: null, tokens: 0, lastActivityAt: startedAt, heartbeatAt: startedAt,
  };
  // The record is written before the launch, so a second press is refused while the session boots.
  await writeRecord(dir, record);
  const payload = payloadPath(dir);
  await writeFile(payload, `${JSON.stringify({ card, model, sessionDir: dir, repo, startedAt, go }, null, 2)}\n`);

  try {
    await launch(detachedCommand({ unit: `card-run-${card.identifier.toLowerCase()}-${startedAt}`, payload }));
  } catch (error) {
    await writeRecord(dir, { ...record, status: 'stopped', endedAt: Date.now() });
    throw error;
  }
  return { card: card.identifier, title: card.title, startedAt };
}
