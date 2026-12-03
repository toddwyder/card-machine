#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, statfsSync } from 'node:fs';
import { freemem } from 'node:os';
import { pathToFileURL } from 'node:url';
import { DASHBOARD_CARD, TODD_PROFILE, sendCardAlert } from '../dashboard/lib/ping.ts';
import { cleanLeftovers, collectSnapshot } from './check-server-in-use.ts';
import { DELETION_LOG_PATH, deletionLine, folderOwner, logDeletion } from './deletion-log.ts';
import { DEFAULT_TARGET_GB, planReclaim, reclaimDisk, type ReclaimStep as PlannedStep } from './disk-reclaim.ts';
import { lastChangedMs } from './in-use.ts';
import { evaluateServerState, type Evaluation, type ServerSnapshot } from './server-in-use.ts';
import { findStaleWorktrees, removeStaleWorktrees, type StaleWorktree } from './stale-worktrees.ts';

type Folder = { bytes: number; path: string };

type Statfs = {
  bavail: number;
  bfree: number;
  blocks: number;
  bsize: number;
};

type ReclaimStep = { id: string; ran: boolean; freedMb: number };

type ReclaimResult = { freeBeforeBytes: number; freeAfterBytes: number; steps: ReclaimStep[] };

type ServerEvaluation = Evaluation & { cleanupError?: string };

type ResourceCheckResult = {
  alert: boolean;
  freeBytes: number;
  thresholdGb: number;
  targetGb: number;
  reclaimedMb: number;
  availableMemoryMb: number;
  minMemoryMb: number;
  problems?: string[];
  comment?: string | null;
};

type ResourceCheckOptions = {
  env?: NodeJS.ProcessEnv;
  // Cards to leave out of the active cards the check evaluates: the run making room for itself is
  // not a leftover, and it must not count as the card whose work blocks its own reclaim.
  ignoreCards?: string[];
  collect?: () => ServerSnapshot;
  clean?: (evaluation: Evaluation) => unknown;
  reclaim?: (options: { targetGb: number; statfs: () => Statfs }) => ReclaimResult;
  sweepWorktrees?: () => { removed: string[]; failed: string[] };
  statfs?: () => Statfs;
  readMemoryMb?: () => number;
  readLargestFolders?: () => Folder[];
  sendAlert?: (body: string) => Promise<{ comment?: string | null }>;
};

export const DEFAULT_MIN_FREE_MEMORY_MB = 1024;

// Available memory is what a card can still allocate, not what is free: the kernel keeps a lot of
// memory in cache that it gives back under pressure, so MemAvailable is the number that matters.
export function readAvailableMemoryMb() {
  try {
    const match = readFileSync('/proc/meminfo', 'utf8').match(/^MemAvailable:\s+(\d+)\s+kB$/m);
    if (match) return Math.round(Number(match[1]) / 1024);
  } catch {
    // A machine without /proc/meminfo falls back to the total free pages.
  }
  return Math.round(freemem() / (1024 * 1024));
}

function largestFolders(): Folder[] {
  let folders: string;
  try {
    folders = execFileSync('du', ['-x', '-B1', '--max-depth=2', '/'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (error) {
    const failure = error as { status?: number; stdout?: string };
    if (failure.status !== 1 || !failure.stdout) throw error;
    folders = failure.stdout;
  }
  return folders
    .trim()
    .split('\n')
    .map((line: string) => {
      const match = line.match(/^(\d+)\s+(.+)$/);
      return match && { bytes: Number(match[1]), path: match[2] };
    })
    .filter((folder): folder is Folder => folder !== null && folder.path !== '/')
    .sort((a: Folder, b: Folder) => b.bytes - a.bytes)
    .slice(0, 10);
}

export async function runDailyResourceCheck({
  env = process.env,
  ignoreCards = [],
  collect = () => collectSnapshot({ local: true }),
  clean = evaluation => cleanLeftovers(evaluation, { local: true }),
  // Every path reclaim removes is written to the deletion log before it goes.
  reclaim = options => reclaimDisk({ ...(options as unknown as Parameters<typeof reclaimDisk>[0]), log: entry => void logDeletion(entry) }),
  sweepWorktrees = () => removeStaleWorktrees(findStaleWorktrees()),
  statfs = () => statfsSync('/'),
  readMemoryMb = () => readAvailableMemoryMb(),
  readLargestFolders = largestFolders,
  sendAlert = body => {
    const notice = { body, card: DASHBOARD_CARD };
    return sendCardAlert(notice);
  },
}: ResourceCheckOptions = {}): Promise<ResourceCheckResult> {
  const thresholdGb = Number(env.JULIA_DISK_THRESHOLD_GB ?? 10);
  if (!Number.isFinite(thresholdGb) || thresholdGb <= 0) {
    throw new Error('JULIA_DISK_THRESHOLD_GB must be a positive number');
  }
  const targetGb = Number(env.JULIA_DISK_TARGET_GB ?? DEFAULT_TARGET_GB);
  if (!Number.isFinite(targetGb) || targetGb <= 0) {
    throw new Error('JULIA_DISK_TARGET_GB must be a positive number');
  }
  const minMemoryMb = Number(env.JULIA_MEMORY_THRESHOLD_MB ?? DEFAULT_MIN_FREE_MEMORY_MB);
  if (!Number.isFinite(minMemoryMb) || minMemoryMb <= 0) {
    throw new Error('JULIA_MEMORY_THRESHOLD_MB must be a positive number');
  }

  // A failed measurement is a problem to report, not a reason to end the run without an alert.
  // The ignored cards are dropped here, the one place the check collects, so its first read, its
  // re-read and its read after cleanup all see the same list.
  const safeCollect = (): ServerSnapshot => {
    try {
      const snapshot = collect();
      const activeCards = (snapshot.activeCards ?? []).filter(card => !ignoreCards.includes(card));
      return { ...snapshot, activeCards };
    } catch (error) {
      const detail = (error as { message?: string }).message ?? error;
      return {
        sessionKnown: false,
        sessionError: `the server check could not read the machine (${detail})`,
        activeCards: [],
        runs: [],
      };
    }
  };

  let before: ServerEvaluation = evaluateServerState(safeCollect());
  if (before.leftovers.length > 0 && before.sessionKnown) {
    // Ask the session record again the moment before deleting: a card may have started since the first read.
    const again: ServerEvaluation = evaluateServerState(safeCollect());
    const cardStarted = again.activeCards.some(card => !before.activeCards.includes(card));
    // An unreadable record, or a card starting, makes the second answer the one to trust.
    if (cardStarted || again.sessionKnown === false) before = again;
  }
  if (before.leftovers.length > 0) {
    try {
      clean(before);
    } catch (error) {
      before = { ...before, cleanupError: (error as { message?: string }).message ?? String(error) };
    }
  }
  // Reclaim is the step that removes caches, images and scratch space, so it acts on an answer taken
  // after the cleanup rather than one taken before it.
  const after: ServerEvaluation = before.sessionKnown === false ? before : evaluateServerState(safeCollect());

  // A running card's build is using the caches, images and scratch space, and an unreadable session
  // record cannot say whether one is running, so reclaim waits for a quiet, readable server.
  const quiet = after.sessionKnown !== false && after.activeCards.length === 0;
  // A kept card worktree is removed by its own run only when it has no changes; the ones kept for
  // reading are swept here once a week, and only while no card is running.
  const swept = quiet ? sweepWorktrees() : { removed: [], failed: [] };
  const reclaimed = quiet ? reclaim({ targetGb, statfs }) : { freeBeforeBytes: 0, freeAfterBytes: 0, steps: [] };
  const reclaimedMb = Math.round((reclaimed.freeAfterBytes - reclaimed.freeBeforeBytes) / 1_000_000);

  const disk = statfs();
  const freeBytes = Number(disk.bavail) * Number(disk.bsize);
  const diskShort = freeBytes < thresholdGb * 1_000_000_000;
  const availableMemoryMb = readMemoryMb();
  const memoryShort = availableMemoryMb < minMemoryMb;

  const problems: string[] = [];
  const gb = (bytes: number) => (bytes / 1_000_000_000).toFixed(1);
  if (diskShort) {
    const usedPercent = Math.round(
      (100 * (Number(disk.blocks) - Number(disk.bfree))) / (Number(disk.blocks) - Number(disk.bfree) + Number(disk.bavail)),
    );
    problems.push(`Disk: ${usedPercent}% used, ${gb(freeBytes)} GB available on / (threshold: ${thresholdGb} GB, target ${targetGb} GB).`);
    if (quiet) {
      problems.push(`Disk reclaim freed ${reclaimedMb} MB (target ${targetGb} GB): ${reclaimed.steps.filter(step => step.ran).map(step => `${step.id} ${step.freedMb} MB`).join(', ') || 'no steps ran'}.`);
    } else if (after.sessionKnown === false) {
      problems.push('Disk reclaim waited: the session record could not be read, so no build was assumed idle.');
    } else {
      problems.push(`Disk reclaim waited: a card is running (${after.activeCards.join(', ')}) and its build is using the machine.`);
    }
  }
  if (memoryShort) {
    problems.push(`Memory: ${availableMemoryMb} MB available (threshold: ${minMemoryMb} MB).`);
  }
  if (after.sessionKnown === false) {
    problems.push(`Session record unreadable (${after.sessionError ?? 'unknown error'}); active cards could not be verified.`);
  }
  if (before.cleanupError) {
    problems.push(`Cleanup stopped early (${before.cleanupError}); leftovers may remain.`);
  }
  if (swept.failed.length > 0) {
    problems.push(`Scratch worktrees could not be removed: ${swept.failed.join(', ')}.`);
  }
  if (after.leftovers.length > 0) {
    problems.push(`Leftovers remaining after cleanup (${after.leftovers.length}): ${after.leftovers.map(item => item.name).join(', ')}.`);
  }

  if (problems.length === 0) {
    return { alert: false, freeBytes, thresholdGb, targetGb, reclaimedMb, availableMemoryMb, minMemoryMb };
  }

  const lines = [
    `${TODD_PROFILE} Server resource check failed to recover alone:`,
    ...problems.map(p => `- ${p}`),
  ];
  if (diskShort) {
    lines.push('', 'Largest readable folders on the root filesystem:');
    for (const folder of readLargestFolders()) {
      lines.push(`- ${folder.path}: ${gb(folder.bytes)} GB`);
    }
  }
  const sent = await sendAlert(lines.join('\n'));
  return {
    alert: true,
    freeBytes,
    thresholdGb,
    targetGb,
    reclaimedMb,
    availableMemoryMb,
    minMemoryMb,
    problems,
    comment: sent.comment,
  };
}

// What the check would delete, and the log lines it would write, without deleting anything. Used to
// look at the rule that decides a folder is in use while the timer is off.
export function dryRunResourceCheck({
  collect = () => collectSnapshot({ local: true }),
  findWorktrees = ({ now }) => findStaleWorktrees({ now }),
  plan = ({ now }) => planReclaim({ now }),
  now = Date.now,
  logPath = DELETION_LOG_PATH,
}: {
  collect?: () => ServerSnapshot;
  findWorktrees?: (options: { now: number }) => StaleWorktree[];
  plan?: (options: { now: number }) => PlannedStep[];
  now?: () => number;
  logPath?: string;
} = {}) {
  const at = now();
  const evaluation = evaluateServerState(collect());
  const lines = [
    ...evaluation.leftovers.map(item =>
      deletionLine(
        {
          path: item.name,
          sizeMb: item.diskMb,
          lastChangedMs: lastChangedMs(item.name),
          owner: folderOwner(item.name),
        },
        { now: at },
      ),
    ),
    ...findWorktrees({ now: at }).map(worktree =>
      deletionLine(
        {
          path: worktree.path,
          sizeMb: worktree.sizeMb,
          lastChangedMs: worktree.lastChangedMs,
          owner: folderOwner(worktree.path),
        },
        { now: at },
      ),
    ),
    ...plan({ now: at }).map(step =>
      deletionLine({ path: step.what, sizeMb: step.sizeMb, owner: 'disk reclaim' }, { now: at }),
    ),
  ];
  return { logPath, lines };
}

export type ServerRoomResult = {
  ok: boolean;
  problems: string[];
  freeBytes: number;
  thresholdGb: number;
  availableMemoryMb: number;
  minMemoryMb: number;
  reclaimedMb: number;
};

// Reclaims space and cleans leftovers first, then reports whether the server has enough free disk
// and RAM to start a card. Does not post a Linear alert on its own; Start reports the refusal.
export async function ensureServerRoom(options: Omit<ResourceCheckOptions, 'sendAlert'> = {}): Promise<ServerRoomResult> {
  const result = await runDailyResourceCheck({
    ...options,
    sendAlert: async () => ({ comment: null }),
  });
  return {
    ok: !result.alert,
    problems: result.problems ?? [],
    freeBytes: result.freeBytes,
    thresholdGb: result.thresholdGb,
    availableMemoryMb: result.availableMemoryMb,
    minMemoryMb: result.minMemoryMb,
    reclaimedMb: result.reclaimedMb,
  };
}

// Runs the full server cleanup pass (leftovers, stale worktrees, disk reclaim) at the end of a card run.
export async function cleanWholeServer(options: Omit<ResourceCheckOptions, 'sendAlert'> = {}): Promise<ServerRoomResult> {
  return ensureServerRoom(options);
}

// The cards a caller asks the sweep to leave out of the cards it sees, one `--ignore-card` each. A
// card run passes its own identifier, because the run making room for itself is not a leftover.
export function ignoreCardsFrom(argv: string[]): string[] {
  const cards: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const next = argv[i + 1];
    if (argv[i] === '--ignore-card' && next) {
      cards.push(next);
      i += 1;
    }
  }
  return cards;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ignoreCards = ignoreCardsFrom(process.argv.slice(2));
  if (process.argv.includes('--dry-run')) {
    const planned = dryRunResourceCheck();
    console.log(`Deletion log: ${planned.logPath}`);
    if (planned.lines.length === 0) console.log('Nothing would be deleted.');
    for (const line of planned.lines) console.log(line);
  } else if (process.argv.includes('--room')) {
    // One line of JSON, so a caller in another process reads the result rather than parsing prose.
    // The exit code stays 0 whenever there is a result to report: the answer is in the JSON.
    console.log(JSON.stringify(await ensureServerRoom({ ignoreCards })));
  } else {
    const result = await runDailyResourceCheck({ ignoreCards });
    console.log(JSON.stringify(result));
  }
}
