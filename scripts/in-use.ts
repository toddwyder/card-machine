// One rule decides whether a folder is in use, for the nightly leftovers cleanup and the weekly
// stale-worktree sweep alike: any file anywhere inside changed within the last day, or a running
// process has its working directory or an open file inside it.
//
// A folder's own modification time only changes when a direct entry is added, removed or renamed,
// so editing src/a.ts leaves it alone. Reading that number alone let cleanup delete worktrees that
// someone had been editing for days.
import { readdirSync, readlinkSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

export const IN_USE_WINDOW_MS = 24 * 60 * 60 * 1000;

export type InUseFacts = {
  // Newest modification time of the folder or anything inside it; absent when it could not be read.
  lastChangedMs?: number | null;
  // Whether a running process has this folder as its working directory or an open file inside it;
  // absent when the processes could not be read.
  processUses?: boolean | null;
};

export type InUseOptions = { now?: number; windowMs?: number };

// The answer names why the folder is in use, or null when it may be removed. Facts that could not
// be read count as in use: a folder that cannot be inspected must never be deleted on a guess.
export function inUseReason(facts: InUseFacts, { now = Date.now(), windowMs = IN_USE_WINDOW_MS }: InUseOptions = {}): string | null {
  if (facts.processUses === true) return 'A running process is working in it';
  if (facts.processUses == null) return 'Could not tell whether a process is using it';
  if (facts.lastChangedMs == null) return 'Could not read when anything inside last changed';
  if (now - facts.lastChangedMs < windowMs) return 'Something inside changed in the last day';
  return null;
}

export function isInUse(facts: InUseFacts, options: InUseOptions = {}): boolean {
  return inUseReason(facts, options) !== null;
}

function newestBelow(path: string): number | null {
  let newest: number | null = null;
  const seen = (time: number) => {
    if (newest === null || time > newest) newest = time;
  };
  const visit = (current: string) => {
    let stats;
    try {
      stats = statSync(current);
    } catch {
      return;
    }
    seen(stats.mtimeMs);
    if (!stats.isDirectory()) return;
    let names: string[];
    try {
      names = readdirSync(current);
    } catch {
      return;
    }
    for (const name of names) visit(join(current, name));
  };
  visit(path);
  return newest;
}

// The newest modification time of the folder itself and every file and directory under it.
// Symlinks are read with stat, matching how a person editing through one would see the target.
export function lastChangedMs(path: string): number | null {
  return newestBelow(path);
}

function under(target: string, parent: string): boolean {
  return target === parent || target.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
}

function processReadable(pid: string): boolean {
  try {
    return statSync(`/proc/${pid}`).isDirectory();
  } catch {
    return false;
  }
}

// Whether any running process has this folder as its working directory or has an open file inside
// it. Returns null when /proc cannot be read at all, which callers treat as "in use".
export function processUsesPath(path: string): boolean | null {
  const root = resolve(path);
  let pids: string[];
  try {
    pids = readdirSync('/proc').filter(name => /^\d+$/.test(name));
  } catch {
    return null;
  }
  let readable = 0;
  for (const pid of pids) {
    if (!processReadable(pid)) continue;
    readable += 1;
    try {
      if (under(resolve(readlinkSync(`/proc/${pid}/cwd`)), root)) return true;
    } catch {
      // A process without a readable working directory may still hold files open.
    }
    let fds: string[];
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        if (under(resolve(readlinkSync(`/proc/${pid}/fd/${fd}`)), root)) return true;
      } catch {
        // Descriptors vanish between listing and reading; that is not a failure to inspect.
      }
    }
  }
  return readable === 0 ? null : false;
}

// The real inspection of a folder on this machine. A path that does not exist here is kept: it may
// belong to another machine, and this check cannot tell whether someone is working in it.
export function folderInUse(path: string, options: InUseOptions = {}): string | null {
  const changed = lastChangedMs(path);
  if (changed === null) return 'Could not read the folder';
  return inUseReason({ lastChangedMs: changed, processUses: processUsesPath(path) }, options);
}
