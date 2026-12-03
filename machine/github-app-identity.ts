// GitHub App identity for card runs: todd-card-machine[bot] (6003075) for PRs, comments, and
// merges, and todd-card-verifier (6003704) exclusively for Shipping verdict check runs.
//
// Private keys enter only through process memory (resolved by op run from 1Password) and are
// scrubbed from process.env before any agent session or sandbox starts.

import { mkdirSync } from 'node:fs';
import { createTool } from '@mastra/core/tools';
import { jsonSchema } from 'ai';
import { githubApi as rawGithubApi, signAppJwt } from '../scripts/julia-runner-app.mjs';

const githubApi = rawGithubApi as (
  path: string,
  options: { token: string; method?: string; body?: unknown; fetchImpl?: typeof fetch },
) => Promise<unknown>;

export const MACHINE_APP_ID = 6003075;
export const VERIFIER_APP_ID = 6003704;
export const VERDICT_CHECK_NAME = 'card-verifier/verdict';
export const MACHINE_BOT_NAME = 'todd-card-machine[bot]';
export const MACHINE_BOT_EMAIL = '363372105+todd-card-machine[bot]@users.noreply.github.com';

// Build, Babysit, and Shipping receive a todd-card-machine token with checks:read only, so any
// direct attempt to POST a check run returns 403 from GitHub.
export const MACHINE_TOKEN_PERMISSIONS = Object.freeze({
  contents: 'write',
  issues: 'write',
  pull_requests: 'write',
  checks: 'read',
  metadata: 'read',
});

export const VERIFIER_TOKEN_PERMISSIONS = Object.freeze({
  checks: 'write',
  pull_requests: 'write',
  contents: 'read',
  metadata: 'read',
});

export type AppCredentials = {
  appId: number;
  privateKeyPem: string;
};

export type CardGitHubCredentials = {
  machine: AppCredentials;
  verifier: AppCredentials;
};

export type VerdictValue = 'PASS' | 'PASS+NOTES' | 'FAIL';
export type VerdictConclusion = 'success' | 'failure';

export type VerdictArtifact = {
  feature: string;
  artifact: string;
};

export type PostVerdictInput = {
  repo: string;
  card: string;
  headSha: string;
  verdict: VerdictValue;
  summary: string;
  artifacts: VerdictArtifact[];
  details?: string;
};

export type PostVerdictResult = {
  checkRunId: number;
  htmlUrl: string;
  appId: number;
  appSlug: string;
  name: string;
  headSha: string;
  conclusion: VerdictConclusion;
};

const SECRET_ENV_KEYS = new Set([
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_VERIFIER_PRIVATE_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'OP_SERVICE_ACCOUNT_TOKEN',
]);

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid GitHub App ID: ${raw}`);
  }
  return parsed;
}

// Read both App private keys into process memory and immediately scrub all private keys and
// 1Password variables from env so no child process, hook, or agent sandbox can read them.
export function extractAndScrubGitHubCredentials(env: NodeJS.ProcessEnv = process.env): CardGitHubCredentials {
  const machineKey = env.GITHUB_APP_PRIVATE_KEY?.trim() || '';
  const verifierKey = env.GITHUB_VERIFIER_PRIVATE_KEY?.trim() || '';
  const machineAppId = parsePositiveInt(env.GITHUB_APP_ID, MACHINE_APP_ID);
  const verifierAppId = parsePositiveInt(env.GITHUB_VERIFIER_APP_ID, VERIFIER_APP_ID);

  for (const key of Object.keys(env)) {
    if (key.startsWith('OP_') || SECRET_ENV_KEYS.has(key)) {
      delete env[key];
    }
  }

  const missing: string[] = [];
  if (!machineKey) missing.push('GITHUB_APP_PRIVATE_KEY');
  if (!verifierKey) missing.push('GITHUB_VERIFIER_PRIVATE_KEY');
  if (missing.length === 1) {
    throw new Error(`Missing required GitHub App key: ${missing[0]}.`);
  }
  if (missing.length > 1) {
    throw new Error(`Missing required GitHub App keys: ${missing.join(', ')}.`);
  }
  return {
    machine: { appId: machineAppId, privateKeyPem: machineKey },
    verifier: { appId: verifierAppId, privateKeyPem: verifierKey },
  };
}

// Build the sanitized environment for a card-run sandbox: strips 1Password/key vars, isolates gh
// from ~/.config/gh so it never falls back to a personal token, and configures git identity and
// credential lookup through GH_TOKEN.
export function buildSandboxGitHubEnv({
  baseEnv = process.env,
  token,
  ghConfigDir,
}: {
  baseEnv?: NodeJS.ProcessEnv;
  token?: string;
  ghConfigDir?: string;
}): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key.startsWith('OP_') || SECRET_ENV_KEYS.has(key)) continue;
    cleaned[key] = value;
  }
  if (!token) return cleaned;
  if (ghConfigDir) {
    mkdirSync(ghConfigDir, { recursive: true });
    cleaned.GH_CONFIG_DIR = ghConfigDir;
  }
  cleaned.GH_TOKEN = token;
  cleaned.GIT_TERMINAL_PROMPT = '0';
  cleaned.GIT_AUTHOR_NAME = MACHINE_BOT_NAME;
  cleaned.GIT_AUTHOR_EMAIL = MACHINE_BOT_EMAIL;
  cleaned.GIT_COMMITTER_NAME = MACHINE_BOT_NAME;
  cleaned.GIT_COMMITTER_EMAIL = MACHINE_BOT_EMAIL;
  cleaned.GIT_CONFIG_COUNT = '2';
  cleaned.GIT_CONFIG_KEY_0 = 'credential.https://github.com.helper';
  cleaned.GIT_CONFIG_VALUE_0 = '';
  cleaned.GIT_CONFIG_KEY_1 = 'credential.https://github.com.helper';
  cleaned.GIT_CONFIG_VALUE_1 = '!/usr/bin/gh auth git-credential';
  return cleaned;
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA_RE = /^[0-9a-f]{40}$/i;

export function buildVerdictCheckPayload(input: PostVerdictInput): {
  repo: string;
  body: {
    name: string;
    head_sha: string;
    status: 'completed';
    conclusion: VerdictConclusion;
    output: { title: string; summary: string; text?: string };
  };
} {
  const repo = input.repo.trim();
  if (!REPO_RE.test(repo)) throw new Error(`Invalid repository slug: ${input.repo}`);
  const headSha = input.headSha.trim().toLowerCase();
  if (!SHA_RE.test(headSha)) throw new Error(`Invalid 40-character headSha: ${input.headSha}`);
  if (input.verdict !== 'PASS' && input.verdict !== 'PASS+NOTES' && input.verdict !== 'FAIL') {
    throw new Error(`Invalid verdict: ${String(input.verdict)}`);
  }
  const card = input.card?.trim();
  if (!card) throw new Error('Verdict card must name the card the verifier judged against.');
  const summary = input.summary.trim();
  if (!summary) throw new Error('Verdict summary must not be empty.');
  if (!Array.isArray(input.artifacts) || input.artifacts.length === 0) {
    throw new Error('Verdict artifacts must include at least one exercised feature and its observed artifact.');
  }
  const normalizedArtifacts: VerdictArtifact[] = [];
  for (const entry of input.artifacts) {
    const feature = typeof entry?.feature === 'string' ? entry.feature.trim() : '';
    const artifact = typeof entry?.artifact === 'string' ? entry.artifact.trim() : '';
    if (!feature || !artifact) {
      throw new Error('Every verdict artifact must include a non-empty feature name and observed artifact.');
    }
    normalizedArtifacts.push({ feature, artifact });
  }
  const conclusion: VerdictConclusion = input.verdict === 'FAIL' ? 'failure' : 'success';
  const cardLine = `Card: ${card}`;
  const artifactSection = [
    '## Artifacts',
    ...normalizedArtifacts.map(a => `- **${a.feature}**: ${a.artifact}`),
  ].join('\n');
  const details = input.details?.trim();
  const text = details ? `${cardLine}\n\n${artifactSection}\n\n${details}` : `${cardLine}\n\n${artifactSection}`;
  return {
    repo,
    body: {
      name: VERDICT_CHECK_NAME,
      head_sha: headSha,
      status: 'completed',
      conclusion,
      output: {
        title: input.verdict,
        summary,
        text,
      },
    },
  };
}

export async function mintInstallationToken({
  credentials,
  permissions,
  repositories,
  owner = 'toddwyder',
  fetchImpl = fetch,
}: {
  credentials: AppCredentials;
  permissions: Record<string, string>;
  repositories?: string[];
  owner?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ token: string; expiresAt: string; installationId: number }> {
  const jwt = signAppJwt({ appId: credentials.appId, privateKeyPem: credentials.privateKeyPem });
  const installations = (await githubApi('/app/installations', { token: jwt, fetchImpl })) as Array<{
    id: number;
    account?: { login?: string };
  }>;
  const installation =
    installations.find(inst => inst.account?.login?.toLowerCase() === owner.toLowerCase()) ??
    installations[0];
  if (!installation?.id) {
    throw new Error(`No GitHub App installation found for app ${credentials.appId}.`);
  }
  const body: Record<string, unknown> = { permissions };
  if (repositories?.length) body.repositories = repositories;
  const result = (await githubApi(`/app/installations/${installation.id}/access_tokens`, {
    token: jwt,
    method: 'POST',
    body,
    fetchImpl,
  })) as { token: string; expires_at: string };
  return { token: result.token, expiresAt: result.expires_at, installationId: installation.id };
}

export async function postVerdictCheckRun({
  credentials,
  input,
  fetchImpl = fetch,
}: {
  credentials: AppCredentials;
  input: PostVerdictInput;
  fetchImpl?: typeof fetch;
}): Promise<PostVerdictResult> {
  const { repo, body } = buildVerdictCheckPayload(input);
  const [owner, repoName] = repo.split('/');
  const { token } = await mintInstallationToken({
    credentials,
    permissions: VERIFIER_TOKEN_PERMISSIONS,
    repositories: [repoName],
    owner,
    fetchImpl,
  });
  const data = (await githubApi(`/repos/${repo}/check-runs`, {
    token,
    method: 'POST',
    body,
    fetchImpl,
  })) as {
    id: number;
    html_url: string;
    name: string;
    head_sha: string;
    conclusion: VerdictConclusion;
    app?: { id?: number; slug?: string };
  };
  return {
    checkRunId: data.id,
    htmlUrl: data.html_url,
    appId: data.app?.id ?? credentials.appId,
    appSlug: data.app?.slug ?? 'todd-card-verifier',
    name: data.name,
    headSha: data.head_sha,
    conclusion: data.conclusion,
  };
}

// Attached exclusively to the Shipping stage's verifier subagent. Build, Babysit, and the
// Shipping parent session never receive this tool or the verifier private key.
export function createVerifierVerdictTool(credentials: AppCredentials) {
  return createTool({
    id: 'post_verdict_check',
    description:
      'Post the Shipping verdict check run (card-verifier/verdict) as todd-card-verifier on a pull request head SHA. Only the independent Shipping verifier has this tool.',
    inputSchema: jsonSchema<PostVerdictInput>({
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repository in owner/name form, e.g. toddwyder/card-machine' },
        card: { type: 'string', description: 'The Linear card identifier the verifier judged against, e.g. JUL-441' },
        headSha: { type: 'string', description: '40-character commit SHA of the pull request head being verified' },
        verdict: { type: 'string', enum: ['PASS', 'PASS+NOTES', 'FAIL'] },
        summary: { type: 'string', description: 'Concise verdict summary with the key proof results' },
        artifacts: {
          type: 'array',
          minItems: 1,
          description: 'Verifier-observed artifact for every touched feature from the repository verify skill feature map (record, GitHub state, screen, or server state — never tests alone).',
          items: {
            type: 'object',
            properties: {
              feature: { type: 'string', description: 'Feature name from the project verify skill feature map' },
              artifact: { type: 'string', description: 'Concrete observed artifact proving the feature (record, GitHub state/URL, screen, or server state)' },
            },
            required: ['feature', 'artifact'],
          },
        },
        details: { type: 'string', description: 'Optional detailed verification notes or failure findings' },
      },
      required: ['repo', 'card', 'headSha', 'verdict', 'summary', 'artifacts'],
    }),
    execute: async (input) => postVerdictCheckRun({ credentials, input }),
  });
}
