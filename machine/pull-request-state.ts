// GitHub's own record of where a pull request stands: whether it merged, and what the verifier's
// verdict check run concluded on its head commit. A run decides Shipping's outcome from this and
// never from the stage's reply: JUL-432 ended on its own sentence "No rebase needed", and a reply
// claiming a merge GitHub never saw must not end a card either.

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

// A hung `gh` would hold the run at the Shipping boundary, so it gets the minute `makeWorktree`
// gives a fetch. gh colourises its JSON when the environment forces colour, whatever the pipe,
// and escape codes would read a real pull request as null: FORCE_COLOR and CLICOLOR_FORCE win over
// NO_COLOR, so all three are set here rather than left to whatever started the run.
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

const PASSING = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const FAILING = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);

// The verdict check run is a check run or a status context, so its name is under `name` or
// `context` and its result under `conclusion` or `state`.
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
