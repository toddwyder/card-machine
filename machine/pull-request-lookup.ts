// Which pull request a card continues. Linear's attachments are the source of truth: a card that
// already has an open pull request runs on that pull request, with nothing in the card's text
// naming it. GitHub on the worktree branch is the fallback only, because Linear's GitHub webhook
// can lag a pull request opened seconds ago.
//
// Read through the Linear SDK and `gh` directly. The old machine's hand-rolled GraphQL client and
// branch-state module are gone; this file keeps only the lookup the new run needs.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PULL_REQUEST_HOST = 'github.com';
const PULL_REQUEST_SCHEME = 'https:';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// `https://github.com/<owner>/<repo>/pull/<digits>` and nothing else. Read by splitting the URL's
// path, so a query string, a trailing slash or a page after the number all fail to count.
function isPullRequestUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== PULL_REQUEST_SCHEME || parsed.hostname !== PULL_REQUEST_HOST || parsed.search || parsed.hash) return false;
  const [, owner, repo, pull, number, ...rest] = parsed.pathname.split('/');
  return Boolean(owner) && Boolean(repo) && pull === 'pull'
    && number !== undefined && number !== '' && [...number].every(digit => digit >= '0' && digit <= '9')
    && rest.length === 0;
}

// Linear writes an attachment's metadata either as an object or as the JSON text it stores.
// Anything this cannot read is not an open pull request.
function attachmentStatus(metadata: unknown): string | null {
  if (typeof metadata === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(metadata);
    } catch {
      return null;
    }
    return isRecord(parsed) && typeof parsed.status === 'string' ? parsed.status : null;
  }
  return isRecord(metadata) && typeof metadata.status === 'string' ? metadata.status : null;
}

// Pure: takes Linear's attachment nodes as `unknown` and returns the open pull requests on the
// card, deduplicated in the order Linear listed them. Every attachment it cannot read as an open
// GitHub pull request is left out rather than guessed at.
export function openPullRequestUrls(attachments: unknown): string[] {
  if (!Array.isArray(attachments)) return [];
  const urls: string[] = [];
  for (const node of attachments) {
    if (!isRecord(node) || node.sourceType !== 'github') continue;
    const url = typeof node.url === 'string' ? node.url : '';
    if (!isPullRequestUrl(url)) continue;
    if (attachmentStatus(node.metadata) !== 'open') continue;
    if (!urls.includes(url)) urls.push(url);
  }
  return urls;
}

// The pieces of a Linear issue this lookup reads. Narrow on purpose, so a test can hand in a
// reply-shaped object without a Linear client.
export type CardIssue = {
  identifier?: unknown;
  attachments: (variables?: { first?: number }) => Promise<{
    nodes?: unknown;
    pageInfo?: { hasNextPage?: unknown };
  }>;
};

export type LinearIssueClient = {
  issue: (identifier: string) => Promise<CardIssue>;
};

export type CreateLinearClient = (apiKey: string) => LinearIssueClient | Promise<LinearIssueClient>;

// The SDK is loaded only when the default path runs, so a caller that injects its own client (and
// every test that exercises the pure pieces) does not need the package at import time.
async function createLinearClient(apiKey: string): Promise<LinearIssueClient> {
  const { LinearClient } = await import('@linear/sdk');
  return new LinearClient({ apiKey });
}

export async function cardOpenPullRequests(
  identifier: string,
  {
    apiKey = process.env.LINEAR_API_KEY,
    createClient = createLinearClient,
  }: { apiKey?: string; createClient?: CreateLinearClient } = {},
): Promise<string[]> {
  if (!apiKey) {
    throw new Error('Linear API key is required (set LINEAR_API_KEY).');
  }
  const client = await createClient(apiKey);
  const issue = await client.issue(identifier);
  if (issue.identifier !== identifier) {
    throw new Error(`Linear returned card ${String(issue.identifier)} when asked for ${identifier}.`);
  }
  const attachments = await issue.attachments({ first: 100 });
  const nodes = attachments?.nodes;
  const pageInfo = attachments?.pageInfo;
  if (!isRecord(pageInfo) || !Array.isArray(nodes)) {
    throw new Error(`Linear's reply for ${identifier} carries no attachment list, so its pull requests cannot be read.`);
  }
  if (pageInfo.hasNextPage) {
    throw new Error(`${identifier} has more attachments than one Linear page holds, so its pull request list cannot be trusted.`);
  }
  if (pageInfo.hasNextPage !== false) {
    throw new Error(`${identifier} has an unreadable attachment pagination state, so its pull request list cannot be trusted.`);
  }
  return openPullRequestUrls(nodes);
}

type RunGh = (args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv }) => Promise<string>;
type RunGit = (args: string[], options: { cwd?: string }) => Promise<string>;

function plainOutput(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = { ...env, NO_COLOR: '1' };
  delete cleaned.FORCE_COLOR;
  delete cleaned.CLICOLOR_FORCE;
  return cleaned;
}

function errorSummary(error: unknown): string {
  if (isRecord(error)) {
    const stderr = error.stderr;
    if (typeof stderr === 'string' && stderr.trim()) return stderr.trim();
    const message = error.message;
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

// Finds the pull request from GitHub using only the exact branch checked out in this run's
// worktree. Never matches card identifiers by text in branch names, and throws on GitHub errors
// so a failed lookup is recorded separately from "no pull request exists".
export async function findPullRequestOnBranch({
  worktreePath,
  env = process.env,
  runGit = defaultRunGit,
  runGh = defaultRunGh,
}: {
  worktreePath?: string;
  env?: NodeJS.ProcessEnv;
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
    raw = await runGh(['pr', 'list', '--head', branch, '--state', 'open', '--limit', '100', '--json', 'url,headRefName'], { cwd: worktreePath, env });
  } catch (error) {
    throw new Error(`GitHub pull request lookup failed: ${errorSummary(error)}`);
  }

  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch (error) {
    throw new Error(`GitHub pull request lookup returned invalid JSON: ${errorSummary(error)}`);
  }
  if (!Array.isArray(entries)) throw new Error('GitHub pull request lookup returned no pull request list.');
  if (entries.length >= 100) throw new Error('GitHub pull request lookup may be truncated; refusing to pick a pull request.');

  const matches = new Set<string>();
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.headRefName !== 'string' || typeof entry.url !== 'string' || !isPullRequestUrl(entry.url)) {
      throw new Error('GitHub pull request lookup returned an invalid pull request entry.');
    }
    if (entry.headRefName === branch) matches.add(entry.url);
  }
  if (matches.size > 1) {
    throw new Error(`Branch ${branch} has ${matches.size} open pull requests; the machine will not pick one.`);
  }
  return [...matches][0] ?? null;
}

export async function findCardsPullRequest({
  identifier,
  worktreePath,
  githubEnv,
  openPullRequests = cardOpenPullRequests,
  findOnBranch = findPullRequestOnBranch,
}: {
  identifier: string;
  worktreePath: string;
  githubEnv?: NodeJS.ProcessEnv;
  openPullRequests?: typeof cardOpenPullRequests;
  findOnBranch?: typeof findPullRequestOnBranch;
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
