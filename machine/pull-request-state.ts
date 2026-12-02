// Reads a pull request's state and verdict check from GitHub, and looks up Build's pull request
// from GitHub by branch. A card run decides from GitHub's record rather than from prose a stage writes.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type Verdict = 'success' | 'failure';

export type PullRequestState = {
  merged: boolean;
  headSha: string | null;
  verdict: Verdict | null;
};

type RunGh = (args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv }) => Promise<string>;
type RunGit = (args: string[], options: { cwd?: string }) => Promise<string>;

function plainOutput(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = { ...env, NO_COLOR: '1' };
  delete cleaned.FORCE_COLOR;
  delete cleaned.CLICOLOR_FORCE;
  return cleaned;
}

async function defaultRunGh(args: string[], { cwd, env = process.env }: { cwd?: string; env?: NodeJS.ProcessEnv }): Promise<string> {
  const { stdout } = await execFileAsync('gh', args, { cwd, env: plainOutput(env), encoding: 'utf8', timeout: 60_000 });
  return stdout;
}

async function defaultRunGit(args: string[], { cwd }: { cwd?: string }): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8', timeout: 60_000 });
  return stdout;
}

const PASSING = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const FAILING = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);

function verdictOf(rollup: unknown, verdictCheck: string): Verdict | null {
  if (!Array.isArray(rollup)) return null;
  for (const entry of rollup as Array<Record<string, unknown>>) {
    const name = entry?.name ?? entry?.context;
    if (name !== verdictCheck) continue;
    const result = String(entry?.conclusion ?? entry?.state ?? '').toUpperCase();
    if (PASSING.has(result)) return 'success';
    if (FAILING.has(result)) return 'failure';
  }
  return null;
}

export async function readPullRequestState({
  prUrl,
  verdictCheck,
  env = process.env,
  cwd,
  runGh = defaultRunGh,
}: {
  prUrl: string;
  verdictCheck: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  runGh?: RunGh;
}): Promise<PullRequestState | null> {
  let view: Record<string, unknown>;
  try {
    view = JSON.parse(await runGh(['pr', 'view', prUrl, '--json', 'state,mergedAt,headRefOid,statusCheckRollup'], { cwd, env })) as Record<string, unknown>;
  } catch {
    return null;
  }
  const state = typeof view?.state === 'string' ? view.state.toUpperCase() : '';
  const headSha = typeof view?.headRefOid === 'string' ? view.headRefOid : null;
  return {
    merged: state === 'MERGED' || Boolean(view?.mergedAt),
    headSha,
    verdict: verdictOf(view?.statusCheckRollup, verdictCheck),
  };
}

type PrListEntry = { url?: unknown; headRefName?: unknown };

function firstUrl(entries: unknown): string | null {
  if (!Array.isArray(entries)) return null;
  for (const entry of entries as PrListEntry[]) {
    if (typeof entry?.url === 'string' && entry.url.trim()) return entry.url.trim();
  }
  return null;
}

// Finds Build's pull request from GitHub for the card's branch. Checks the worktree's checked-out
// branch first, then falls back to open pull requests whose branch name includes the card id.
export async function findBuildPullRequest({
  cardIdentifier,
  worktreePath,
  env = process.env,
  cwd = worktreePath,
  runGit = defaultRunGit,
  runGh = defaultRunGh,
}: {
  cardIdentifier: string;
  worktreePath?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  runGit?: RunGit;
  runGh?: RunGh;
}): Promise<string | null> {
  if (worktreePath) {
    try {
      const branch = (await runGit(['branch', '--show-current'], { cwd: worktreePath })).trim();
      if (branch && branch !== 'main' && branch !== 'HEAD') {
        const raw = await runGh(['pr', 'list', '--head', branch, '--state', 'open', '--json', 'url,headRefName'], { cwd, env });
        const match = firstUrl(JSON.parse(raw));
        if (match) return match;
      }
    } catch {}
  }

  try {
    const needle = cardIdentifier.trim().toLowerCase();
    if (!needle) return null;
    const raw = await runGh(['pr', 'list', '--state', 'open', '--json', 'url,headRefName'], { cwd, env });
    const entries = JSON.parse(raw);
    if (!Array.isArray(entries)) return null;
    for (const entry of entries as PrListEntry[]) {
      const head = typeof entry?.headRefName === 'string' ? entry.headRefName.toLowerCase() : '';
      const url = typeof entry?.url === 'string' ? entry.url.trim() : '';
      if (url && head.includes(needle)) return url;
    }
  } catch {}
  return null;
}
