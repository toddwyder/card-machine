// Reads a pull request's state and verdict check from GitHub, and looks up Build's pull request
// from GitHub by the exact branch checked out in this run's worktree. A card run decides from
// GitHub's record rather than from prose or text matching in branch names.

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

function errorSummary(error: unknown): string {
  if (error && typeof error === 'object') {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === 'string' && stderr.trim()) return stderr.trim();
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message.trim();
  }
  return String(error);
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
}): Promise<PullRequestState> {
  let raw: string;
  try {
    raw = await runGh(['pr', 'view', prUrl, '--json', 'state,mergedAt,headRefOid,statusCheckRollup'], { cwd, env });
  } catch (error) {
    throw new Error(`GitHub pull request state lookup failed: ${errorSummary(error)}`);
  }
  let view: Record<string, unknown>;
  try {
    view = JSON.parse(raw) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`GitHub pull request state lookup returned invalid JSON: ${errorSummary(error)}`);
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

// Finds Build's pull request from GitHub using only the exact branch checked out in this run's
// worktree. Never matches card identifiers by text in branch names, and throws on GitHub errors
// so a failed lookup is recorded separately from "no pull request exists".
export async function findBuildPullRequest({
  worktreePath,
  env = process.env,
  cwd = worktreePath,
  runGit = defaultRunGit,
  runGh = defaultRunGh,
}: {
  worktreePath?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  runGit?: RunGit;
  runGh?: RunGh;
}): Promise<string | null> {
  if (!worktreePath) return null;

  let branch: string;
  try {
    branch = (await runGit(['branch', '--show-current'], { cwd: worktreePath })).trim();
  } catch (error) {
    throw new Error(`Could not read checkout branch for pull request lookup: ${errorSummary(error)}`);
  }
  if (!branch || branch === 'main' || branch === 'HEAD') return null;

  let raw: string;
  try {
    raw = await runGh(['pr', 'list', '--head', branch, '--state', 'open', '--json', 'url,headRefName'], { cwd, env });
  } catch (error) {
    throw new Error(`GitHub pull request lookup failed: ${errorSummary(error)}`);
  }

  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch (error) {
    throw new Error(`GitHub pull request lookup returned invalid JSON: ${errorSummary(error)}`);
  }
  if (!Array.isArray(entries)) return null;

  for (const entry of entries as PrListEntry[]) {
    const head = typeof entry?.headRefName === 'string' ? entry.headRefName : '';
    const url = typeof entry?.url === 'string' ? entry.url.trim() : '';
    if (url && head === branch) return url;
  }
  return null;
}
