// GitHub App identity for card runs: todd-card-machine[bot] (6003075) for PRs, comments, and
// merges, and todd-card-verifier (6003704) exclusively for Shipping verdict check runs.
//
// Private keys enter only through process memory (resolved by op run from 1Password) and are
// scrubbed from process.env before any agent session or sandbox starts.

import { mkdirSync } from 'node:fs';
import { githubApi as rawGithubApi, signAppJwt } from '../scripts/julia-runner-app.mjs';

const githubApi = rawGithubApi as (
  path: string,
  options: { token: string; method?: string; body?: unknown; fetchImpl?: typeof fetch },
) => Promise<unknown>;

export const MACHINE_APP_ID = 6003075;
export const VERIFIER_APP_ID = 6003704;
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

export type AppCredentials = {
  appId: number;
  privateKeyPem: string;
};

export type CardGitHubCredentials = {
  machine: AppCredentials;
  verifier: AppCredentials;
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
