// Every deletion the disk check makes is recorded in one log kept between runs, outside every folder
// the check cleans. One line says when it happened, what was removed, how big it was, when anything
// inside it last changed, and what it belonged to. The same line goes to stdout so it lands in that
// run's journal, and the file keeps only the most recent lines.
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export const DELETION_LOG_PATH = join(homedir(), '.local', 'state', 'julia-disk-check', 'deletions.log');
export const DELETION_LOG_MAX_LINES = 2000;

export type Deletion = {
  path: string;
  sizeMb?: number;
  lastChangedMs?: number | null;
  owner?: string;
};

type LogOptions = { logPath?: string; now?: number; maxLines?: number };

const iso = (time: number | null | undefined): string | null => (time == null ? null : new Date(time).toISOString());

export function deletionLine(deletion: Deletion, { now = Date.now() }: { now?: number } = {}): string {
  return JSON.stringify({
    at: iso(now),
    path: deletion.path,
    sizeMb: Math.round(deletion.sizeMb ?? 0),
    lastChanged: iso(deletion.lastChangedMs),
    owner: deletion.owner ?? 'unknown',
  });
}

// The owner of a folder: the repository its worktree points at, or the card folder it is named for.
// Anything that cannot be identified is recorded as unknown rather than guessed.
export function folderOwner(path: string): string {
  try {
    const gitFile = join(path, '.git');
    if (statSync(gitFile).isFile()) {
      const match = readFileSync(gitFile, 'utf8').match(/^gitdir:\s*(.+)$/m);
      const repo = match?.[1].split('/.git/')[0];
      if (repo) return basename(repo);
    }
  } catch {
    // Not a git worktree, or the file could not be read.
  }
  const name = basename(path);
  const card = name.match(/^card-(.+?)-\d+$/);
  return card ? card[1] : 'unknown';
}

function trim(logPath: string, maxLines: number): void {
  let text: string;
  try {
    text = readFileSync(logPath, 'utf8');
  } catch {
    return;
  }
  const lines = text.split('\n').filter(Boolean);
  if (lines.length <= maxLines) return;
  writeFileSync(logPath, `${lines.slice(-maxLines).join('\n')}\n`);
}

export function logDeletion(deletion: Deletion, { logPath = DELETION_LOG_PATH, now = Date.now(), maxLines = DELETION_LOG_MAX_LINES }: LogOptions = {}): string {
  const line = deletionLine(deletion, { now });
  mkdirSync(dirname(logPath), { recursive: true });
  appendFileSync(logPath, `${line}\n`);
  trim(logPath, maxLines);
  console.log(line);
  return line;
}
