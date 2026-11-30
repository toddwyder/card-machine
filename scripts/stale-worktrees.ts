#!/usr/bin/env node
// A card run's worktree is removed by the run itself when it ends clean, and kept when it has changes
// for a person to read (machine/card-run.ts, dropWorktree). Nothing removed the ones that were kept,
// so julia-scratch accumulated multi-gigabyte worktrees long after their cards closed. This sweeps
// the ones nobody has touched for a week. The daily check only sweeps while no card is running.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { folderOwner, logDeletion } from './deletion-log.ts';
import { inUseReason, lastChangedMs, processUsesPath } from './in-use.ts';
import { scratchDir } from './scratch-dir.mjs';

export const SCRATCH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type Run = (command: string, args: string[]) => string;

export type StaleWorktree = { path: string; repo: string; name: string; sizeMb: number; lastChangedMs: number };

function defaultRun(command: string, args: string[]): string {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 });
}

// A scratch worktree records the repository it belongs to in its `.git` file. A folder without one
// is a leftover that the worktree command no longer knows about, and it is removed as a plain folder.
function owningRepo(path: string): string | null {
  let text: string;
  try {
    text = readFileSync(join(path, '.git'), 'utf8').trim();
  } catch {
    return null;
  }
  const match = text.match(/^gitdir:\s*(.+)$/m);
  if (!match) return null;
  const marker = match[1].indexOf('/.git/worktrees/');
  return marker === -1 ? null : match[1].slice(0, marker);
}

function dirSizeMb(path: string, run: Run): number {
  try {
    return Math.round(Number(run('du', ['-sm', path]).split('\t')[0]) || 0);
  } catch {
    return 0;
  }
}

export function findStaleWorktrees({
  now = Date.now(),
  root = scratchDir,
  maxAgeMs = SCRATCH_MAX_AGE_MS,
  run = defaultRun,
}: { now?: number; root?: string; maxAgeMs?: number; run?: Run } = {}): StaleWorktree[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const stale: StaleWorktree[] = [];
  for (const name of names) {
    if (!name.startsWith('card-')) continue;
    const path = join(root, name);
    let stats;
    try {
      stats = statSync(path);
    } catch {
      continue;
    }
    if (!stats.isDirectory()) continue;
    // The folder's own mtime says nothing about edits inside it, so the newest change anywhere
    // inside decides, and a process working in the folder keeps it whatever its age.
    const changed = lastChangedMs(path);
    if (changed === null) continue;
    if (inUseReason({ lastChangedMs: changed, processUses: processUsesPath(path) }, { now })) continue;
    if (now - changed <= maxAgeMs) continue;
    const repo = owningRepo(path);
    if (repo && !existsSync(repo)) continue;
    stale.push({ path, name, repo: repo ?? '', sizeMb: dirSizeMb(path, run), lastChangedMs: changed });
  }
  return stale;
}

export function removeStaleWorktrees(
  worktrees: StaleWorktree[],
  run: Run = defaultRun,
  { logPath, now }: { logPath?: string; now?: number } = {},
): { removed: string[]; failed: string[] } {
  const removed: string[] = [];
  const failed: string[] = [];
  const prune = new Set<string>();
  for (const worktree of worktrees) {
    // Read the owner while the folder is still there; afterwards there is nothing to read.
    const owner = worktree.repo ? basename(worktree.repo) : folderOwner(worktree.path);
    let done = false;
    if (worktree.repo) {
      try {
        run('git', ['-C', worktree.repo, 'worktree', 'remove', '--force', worktree.path]);
        prune.add(worktree.repo);
        done = true;
      } catch {
        // The worktree command refuses when its bookkeeping is already gone; the folder is still there.
      }
    }
    if (!done) {
      try {
        rmSync(worktree.path, { recursive: true, force: true });
        if (worktree.repo) prune.add(worktree.repo);
        done = true;
      } catch {
        failed.push(`${worktree.name} (left in place)`);
      }
    }
    if (done) {
      logDeletion(
        { path: worktree.path, sizeMb: worktree.sizeMb, lastChangedMs: worktree.lastChangedMs, owner },
        { logPath, now },
      );
      removed.push(`${worktree.name} ${worktree.sizeMb} MB`);
    }
  }
  for (const repo of prune) {
    try {
      run('git', ['-C', repo, 'worktree', 'prune']);
    } catch {
      // A repository that will not prune still lost the worktree folder above.
    }
  }
  return { removed, failed };
}

if (import.meta.url === pathToFileURL(String(process.argv[1])).href) {
  const stale = findStaleWorktrees();
  if (stale.length === 0) {
    console.log('No scratch worktree older than a week.');
  } else {
    const { removed, failed } = removeStaleWorktrees(stale);
    console.log(`Removed ${removed.length} scratch worktree(s): ${removed.join(', ') || 'none'}.`);
    if (failed.length > 0) console.log(`Could not remove: ${failed.join(', ')}.`);
  }
}
