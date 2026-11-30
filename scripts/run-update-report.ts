#!/usr/bin/env node
// Runs the update report for every repository whose update pull requests reach Todd:
// home (Julia's skills), card-machine (mission control) and julia-next (the recipe app).
// scripts/update-report.mjs holds the report itself; this file decides which repositories
// and which GitHub token each one needs.

import { execFileSync } from 'node:child_process';

import { fetchAnthropicReleases } from './anthropic-releases.mjs';
import { getInstallationToken, githubApi, runnerConfigDir } from './julia-runner-app.mjs';
import {
  DEFAULT_OWNER,
  isUpdatePr,
  processAnthropicRelease,
  processPullRequest,
  readState,
  stateFilePath,
} from './update-report.mjs';

export const WATCHED_REPOS = ['home', 'card-machine', 'julia-next'];

// Julia Runner, the GitHub App that writes the reports, is installed on these repositories only.
// Home belongs to Todd's personal account, where the app is not installed, so its reports are
// written with his own signed-in gh token on this server.
// The Julia Runner app installation can comment on julia-next only; its card-machine installation
// reads pull requests but cannot write issue comments (403), so those reports go out as Todd.
const APP_TOKEN_REPOS = new Set(['julia-next']);

export const LOOKBACK_HOURS = 24;

// The report itself lives in an unturned JavaScript module, so these aliases name the options it
// accepts; the module's own inferred types leave out the token and state it reads.
type GitHubApi = (
  path: string,
  options: { token: string; method?: string; body?: unknown; fetchImpl?: typeof fetch },
) => Promise<any>;

interface ProcessPullRequestOptions {
  owner?: string;
  repo?: string;
  token: string;
  state: { reports: Record<string, any> };
  statePath: string;
  configDir: string;
  fetchImpl?: typeof fetch;
  dryRun?: boolean;
}

interface ProcessAnthropicReleaseOptions {
  owner?: string;
  repo?: string;
  state: { reports: Record<string, any> };
  statePath: string;
  configDir: string;
  fetchImpl?: typeof fetch;
  dryRun?: boolean;
}

type PullRequest = {
  number: number;
  merged_at?: string | null;
  updated_at?: string;
  [key: string]: unknown;
};

type ReleaseFetcher = (options: { githubToken: string }) => Promise<Array<{ id: string; publishedAt?: string }>>;

interface ReportOptions {
  owner?: string;
  lookbackHours?: number;
  dryRun?: boolean;
  configDir?: string;
  statePath?: string;
  fetchImpl?: typeof fetch;
  installationToken?: string;
  ghToken?: string;
  releaseFetcher?: ReleaseFetcher;
}

export function tokenForRepo(repo: string, installationToken: string, ghToken: string): string {
  return APP_TOKEN_REPOS.has(repo) ? installationToken : ghToken;
}

function readGhToken(): string {
  return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();
}

export async function runAllUpdateReports({
  owner = DEFAULT_OWNER,
  lookbackHours = LOOKBACK_HOURS,
  dryRun = false,
  configDir = runnerConfigDir(),
  statePath = stateFilePath(),
  fetchImpl = fetch,
  installationToken,
  ghToken,
  releaseFetcher = fetchAnthropicReleases as unknown as ReleaseFetcher,
}: ReportOptions = {}) {
  const api = githubApi as unknown as GitHubApi;
  const reportPullRequest = processPullRequest as unknown as (pr: PullRequest, options: ProcessPullRequestOptions) => Promise<any>;
  const reportRelease = processAnthropicRelease as unknown as (item: { id: string }, options: ProcessAnthropicReleaseOptions) => Promise<any>;
  const appToken = installationToken ?? await getInstallationToken({ configDir, fetchImpl });
  const userToken = ghToken ?? readGhToken();
  const state = readState(statePath);
  const cutoff = Date.now() - lookbackHours * 60 * 60 * 1000;
  const results: unknown[] = [];

  for (const repo of WATCHED_REPOS) {
    const token = tokenForRepo(repo, appToken, userToken);
    let pulls: PullRequest[];
    try {
      pulls = await api(`/repos/${owner}/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=20`, { token, fetchImpl });
    } catch (error) {
      results.push({ repo, status: 'error', error: error instanceof Error ? error.message : String(error) });
      continue;
    }
    const candidates = pulls.filter(pr => {
      if (!isUpdatePr(pr)) return false;
      const updatedMs = Date.parse(pr.merged_at ?? pr.updated_at ?? '');
      return Number.isFinite(updatedMs) && updatedMs >= cutoff;
    });
    for (const pr of candidates) {
      try {
        results.push({ repo, ...await reportPullRequest(pr, { owner, repo, token, state, statePath, configDir, fetchImpl, dryRun }) });
      } catch (error) {
        results.push({ repo, prNumber: pr.number, status: 'error', error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  const releases = await releaseFetcher({ githubToken: appToken });
  const recent = releases.filter(item => {
    const ms = item.publishedAt ? Date.parse(item.publishedAt) : NaN;
    return Number.isFinite(ms) && ms >= cutoff;
  });
  for (const item of recent) {
    try {
      results.push(await reportRelease(item, { owner, repo: 'julia-next', state, statePath, configDir, fetchImpl, dryRun }));
    } catch (error) {
      results.push({ anthropicId: item.id, status: 'error', error: error instanceof Error ? error.message : String(error) });
    }
  }

  return results;
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  const dryRun = process.argv.includes('--dry-run');
  const results = await runAllUpdateReports({ dryRun });
  console.log(JSON.stringify(results, null, 2));
}
