// Which pull request a card's Build continues. Linear's attachments are the source of truth: a
// card that already has an open pull request runs on that pull request, from Build to merge, with
// nothing in the card's text naming it. GitHub on the worktree branch is the fallback only,
// because Linear's GitHub webhook can lag a pull request opened seconds ago.

import { cardOpenPullRequests } from '../scripts/linear-cli.ts';
import { findBuildPullRequest } from './pull-request-state.ts';

export async function findCardsPullRequest({
  identifier,
  worktreePath,
  githubEnv,
  openPullRequests = cardOpenPullRequests,
  findOnBranch = findBuildPullRequest,
}: {
  identifier: string;
  worktreePath: string;
  githubEnv?: NodeJS.ProcessEnv;
  openPullRequests?: typeof cardOpenPullRequests;
  findOnBranch?: typeof findBuildPullRequest;
}): Promise<string | null> {
  const open = await openPullRequests(identifier);
  if (open.length > 1) {
    throw new Error(`${identifier} has ${open.length} open pull requests attached in Linear (${open.join(', ')}); the machine will not pick one.`);
  }
  if (open.length === 1) return open[0] ?? null;
  // Linear's GitHub webhook can lag a pull request opened seconds ago, so the branch checked out
  // in the run's worktree is the fallback, not the source of truth.
  return await findOnBranch({ worktreePath, env: githubEnv });
}
