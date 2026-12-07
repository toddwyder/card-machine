// Undo a merge, as a pull request that goes through the same rules as any other change.
//
// Reject does not rewrite the branch. It asks GitHub for a revert of the merged pull request, so
// the undo arrives as a PR with its own head, its own verdict and its own deploy. When GitHub
// will not produce one, the caller stops the run and tells Todd rather than editing history.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  MACHINE_APP_ID,
  MACHINE_TOKEN_PERMISSIONS,
  mintInstallationToken,
  type AppCredentials,
} from './github-app-identity.ts';

export interface RevertInput {
  repo: string;
  mergeSha: string;
  /** The merged pull request's URL, when the run recorded one. */
  mergePullRequest: string;
}

export interface RevertResult {
  pullRequest: string;
}

/** The machine's own GitHub App key: a systemd credential first, the environment second. */
export function machineAppCredentials(environment = process.env): AppCredentials {
  let pem = environment.GITHUB_APP_PRIVATE_KEY?.trim() ?? '';
  const directory = environment.CREDENTIALS_DIRECTORY;
  if (pem === '' && directory) {
    try {
      pem = readFileSync(join(directory, 'github-app-key'), 'utf8').trim();
    } catch {
      // Fall through to the refusal below.
    }
  }
  if (pem === '') {
    throw new Error('The GitHub App key is missing: no github-app-key credential and no GITHUB_APP_PRIVATE_KEY.');
  }
  const appId = Number(environment.GITHUB_APP_ID ?? MACHINE_APP_ID);
  return { appId: Number.isInteger(appId) ? appId : MACHINE_APP_ID, privateKeyPem: pem };
}

function pullNumber(url: string): number | null {
  const marker = '/pull/';
  const at = url.indexOf(marker);
  if (at === -1) return null;
  const digits = url.slice(at + marker.length);
  if (digits === '' || digits.includes('/')) return null;
  const number = Number(digits);
  return Number.isInteger(number) && number > 0 ? number : null;
}

async function github(
  path: string,
  options: { token: string; fetchImpl: typeof fetch; method?: string; body?: unknown; baseUrl?: string },
): Promise<{ status: number; body: unknown }> {
  const response = await options.fetchImpl(`${options.baseUrl ?? 'https://api.github.com'}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${options.token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'card-machine',
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text === '' ? null : JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

/**
 * Revert one merged pull request. Returns the new pull request's URL; throws with the reason when
 * GitHub refuses, so the run stops with Todd told rather than pretending the undo happened.
 */
export async function revertMerge(
  input: RevertInput,
  options: { credentials?: AppCredentials; fetchImpl?: typeof fetch; baseUrl?: string } = {},
): Promise<RevertResult> {
  const credentials = options.credentials ?? machineAppCredentials();
  const fetchImpl = options.fetchImpl ?? fetch;
  const token = (
    await mintInstallationToken({
      credentials,
      permissions: { ...MACHINE_TOKEN_PERMISSIONS },
      repositories: [input.repo],
      fetchImpl,
    })
  ).token;
  return revertWithToken(input, { token, fetchImpl, baseUrl: options.baseUrl });
}

/** The revert itself, once a token is in hand; separate so its decisions are testable. */
export async function revertWithToken(
  input: RevertInput,
  options: { token: string; fetchImpl?: typeof fetch; baseUrl?: string } = { token: '' },
): Promise<RevertResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl ?? 'https://api.github.com';
  const token = options.token;

  // The merged PR for this commit: GitHub answers with the pull requests the commit belongs to.
  const associated = await github(`/repos/toddwyder/${input.repo}/commits/${input.mergeSha}/pulls`, {
    token,
    fetchImpl,
    baseUrl,
  });
  let nodeId = '';
  if (associated.status === 200 && Array.isArray(associated.body)) {
    for (const entry of associated.body as { merged_at?: string | null; node_id?: string }[]) {
      if (entry.merged_at && entry.node_id) {
        nodeId = entry.node_id;
        break;
      }
    }
  }

  if (nodeId === '') {
    const number = pullNumber(input.mergePullRequest);
    if (number !== null) {
      const pull = await github(`/repos/toddwyder/${input.repo}/pulls/${number}`, { token, fetchImpl, baseUrl });
      if (pull.status === 200) nodeId = String((pull.body as { node_id?: string }).node_id ?? '');
    }
  }

  if (nodeId === '') {
    throw new Error(`The revert could not be made: GitHub knows no merged pull request for ${input.mergeSha} in ${input.repo}.`);
  }

  const graph = await github('', {
    token,
    fetchImpl,
    baseUrl: `${baseUrl}/graphql`,
    method: 'POST',
    body: {
      query: `mutation ($pull: ID!) { revertPullRequest(input: { pullRequestId: $pull }) { pullRequest { number url } } }`,
      variables: { pull: nodeId },
    },
  });
  const payload = graph.body as {
    data?: { revertPullRequest?: { pullRequest?: { url?: string } } };
    errors?: { message?: string }[];
  };
  const url = payload?.data?.revertPullRequest?.pullRequest?.url ?? '';
  if (graph.status !== 200 || url === '') {
    const reason = payload?.errors?.[0]?.message ?? `GitHub answered ${graph.status}`;
    throw new Error(`The revert could not be made: ${reason}`);
  }
  return { pullRequest: url };
}
