// GitHub's own record of whether a pull request can merge. A run decides from this, never from
// Babysit's reply: JUL-432 ended on "No rebase needed" matching a conflict pattern, while GitHub
// reported the pull request MERGEABLE.
//
// GitHub works mergeability out on its own time, so a read right after a push can answer UNKNOWN.
// The reader asks again a few times, then reports UNKNOWN and lets a stage see the real failure.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type Mergeable = 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';

type RunGh = (args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv }) => Promise<string>;

// A hung `gh` would hold the run at the Babysit boundary, so it gets the minute `makeWorktree`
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

export async function readPullRequestMergeable({
  prUrl,
  env = process.env,
  cwd,
  runGh = defaultRunGh,
  attempts = 4,
  waitMs = 1000,
}: {
  prUrl: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  runGh?: RunGh;
  attempts?: number;
  waitMs?: number;
}): Promise<Mergeable | null> {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let answer: unknown;
    try {
      answer = (JSON.parse(await runGh(['pr', 'view', prUrl, '--json', 'mergeable'], { cwd, env })) as { mergeable?: unknown }).mergeable;
    } catch {
      return null;
    }
    const mergeable = typeof answer === 'string' ? answer.toUpperCase() : '';
    if (mergeable === 'MERGEABLE' || mergeable === 'CONFLICTING') return mergeable;
    if (mergeable !== 'UNKNOWN') return null;
    if (attempt < attempts) await new Promise(done => setTimeout(done, waitMs));
  }
  return 'UNKNOWN';
}
